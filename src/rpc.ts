/**
 * One run of a subagent: a `pi --mode rpc` process that lives from its launch command, a prompt or a compaction,
 * until the run concludes. It reports events, child requests, and the run's end to its owner.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { getPackageDir } from "@earendil-works/pi-coding-agent";
import { CHILD_ENV, type Reply, type Request, TAG } from "./wire.ts";

const ABORT_WAIT_MS = 10_000;
const KILL_AFTER_MS = 5_000;
const TERM_WAIT_MS = 1_000;
const STDERR_CHARS = 2_000;
const DIALOGS = new Set(["select", "confirm", "input", "editor"]);

export type RunStatus = "settled" | "aborted" | "error";
/** Who aborted a run: the parent with stop, or the child itself, such as one of its extensions with ctx.abort(). */
export type AbortedBy = "main" | "extension";
/** The RPC command a run starts with. */
export type Launch = { type: "prompt"; message: string } | { type: "compact"; customInstructions?: string };
/**
 * A chained command, or a function that makes it once the step before it is over, such as a prompt that tells how a compaction went;
 * undefined ends the run there as aborted by the parent.
 */
export type Step = Launch | (() => Promise<Launch | undefined>);

export interface RunOwner {
	/** Every record the child writes, before the run's own bookkeeping. */
	onEvent(event: any): void;
	/** A child request. Resolves to the reply, or undefined for none. The signal aborts when the run concludes. */
	onRequest(request: Request, signal: AbortSignal): Promise<Reply | undefined>;
	/** The run concluded; called once. `abortedBy` is set for an aborted run. */
	onEnd(status: RunStatus, error: string | null, abortedBy?: AbortedBy): void;
}

export interface Run {
	/** Resolves once the process has exited. */
	readonly exited: Promise<void>;
	/** Ends the run as an error and kills the process. */
	fail(error: string): void;
	/**
	 * Aborts; kills the process if its run has not started, or does not conclude within 10 seconds.
	 * `atBoundary`: the child aborts its run itself at the safe point it reached, so no abort command is sent.
	 */
	stop(signal?: AbortSignal, atBoundary?: boolean): Promise<void>;
	/** Sends an RPC command and resolves to its response; a run that ends first, or an aborted `signal`, resolves it as failed. */
	command(record: object, signal?: AbortSignal): Promise<{ success: boolean; error?: string; data?: any }>;
	/** Commands the same process runs, in order, once its current run stops, instead of the run concluding; an abort from the parent cancels them. */
	chain(commands: Step[]): void;
	/** Ends the process whatever its state, for the end of the parent session. */
	shutdown(): Promise<void>;
}

const hex = () => randomBytes(4).toString("hex");

/** The promise's value, or undefined once `ms` pass or `signal` aborts. */
function within<T>(promise: Promise<T>, ms: number, signal?: AbortSignal) {
	return new Promise<T | undefined>((done) => {
		const settle = (value: T | undefined) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", cancel);
			done(value);
		};
		const cancel = () => settle(undefined);
		const timer = setTimeout(cancel, ms);
		if (signal?.aborted) return cancel();
		signal?.addEventListener("abort", cancel, { once: true });
		void promise.then(settle);
	});
}

/** Starts a child on `launch`; a compaction run ends with the compaction. */
export function startRun(options: { cwd: string; args: string[]; launch: Launch; owner: RunOwner }): Run {
	const { owner } = options;
	// The host's runtime and Pi package, so the child runs the same Pi build even when the host is an SDK app.
	// shortcut: a Bun-compiled Pi binary has no rpc-entry file; add a path for it if such hosts need subagents.
	const pkg = getPackageDir();
	const entry = join(pkg, JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).exports["./rpc-entry"].import);
	const child = spawn(process.execPath, [entry, ...options.args], {
		cwd: options.cwd,
		env: { ...process.env, [CHILD_ENV]: "1" },
		stdio: "pipe",
		windowsHide: true,
	});
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	let killAt = Infinity;
	const killTree = (grace = TERM_WAIT_MS) => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		if (process.platform === "win32" && child.pid) {
			spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", () => child.kill());
		} else {
			// shortcut: an unresponsive Pi may leave descendants; use OS isolation if hard cleanup guarantees are required.
			if (!killTimer) child.kill("SIGTERM");
			const deadline = Date.now() + grace;
			if (deadline >= killAt) return;
			killAt = deadline;
			clearTimeout(killTimer);
			killTimer = setTimeout(() => {
				if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			}, grace).unref();
		}
	};
	child.once("exit", () => clearTimeout(killTimer));
	/** The id of the command that started the current run: the launch, or a chained command. */
	let commandId = `run-${hex()}`;
	/** That command got its response. */
	let replied = false;
	let chained: Step[] = [];
	/** A chained command started the current step: the run stopped at its safe point and goes on in this process. */
	let inChain = false;
	/** A chained step function is making the next command. */
	let stepping = false;
	/** command() calls waiting for their responses, by id. */
	const awaiting = new Map<string, (response: { success: boolean; error?: string; data?: any }) => void>();
	let busy = false;
	/** Between compaction_start and compaction_end. */
	let compacting = false;
	/** Pi started the run (agent_start), or the compaction a compaction run asked for. */
	let begun = false;
	/** The launch prompt started a run whose agent_start has not arrived yet. */
	let gate = false;
	let probe: string | null = null;
	let lastStop: string | null = null;
	let lastError: string | null = null;
	/** Pi's agent_settled reported an abort, as with ctx.abort() from an extension of the child. */
	let settledAborted = false;
	/** The parent asked to stop; survives the child's own event resets. */
	let aborting = false;
	let finished = false;
	let stderr = "";
	const concluded = new AbortController();
	let markExited = () => {};
	const exited = new Promise<void>((done) => (markExited = done));

	const write = (record: object) => {
		if (child.stdin.writable) child.stdin.write(`${JSON.stringify(record)}\n`);
	};

	const finish = (status: RunStatus, error: string | null, abortedBy?: AbortedBy) => {
		if (finished) return;
		finished = true;
		concluded.abort();
		for (const done of awaiting.values()) done({ success: false, error: "the run ended" });
		awaiting.clear();
		if (process.platform === "win32") {
			child.stdin.end();
			setTimeout(killTree, KILL_AFTER_MS).unref();
		} else killTree(KILL_AFTER_MS);
		owner.onEnd(status, error, abortedBy);
	};

	const fail = (error: string) => {
		finish("error", error);
		killTree();
	};

	const send = (command: Launch) => {
		commandId = `run-${hex()}`;
		replied = false;
		write({ id: commandId, ...command });
	};

	// A stop during a tool can end with an assistant error, so the abort decides first.
	const conclude = () => {
		if (chained.length && !aborting) {
			// A chained compaction that failed ends the run; one with nothing to compact leaves the context as it is, and the run goes on.
			if (inChain && lastStop === "error" && !/^(Nothing to compact|Already compacted)/.test(lastError ?? "")) {
				chained = [];
				return finish("error", `compaction failed: ${lastError}`);
			}
			// The stop at the safe point belongs to the same run, which goes on with the next command.
			lastStop = null;
			settledAborted = false;
			inChain = true;
			const next = chained.shift() as Step;
			if (typeof next !== "function") return send(next);
			stepping = true;
			void next().then(
				(command) => {
					stepping = false;
					if (finished) return;
					if (command && !aborting) return send(command);
					chained = [];
					finish("aborted", null, "main");
				},
				(error) => {
					stepping = false;
					chained = [];
					finish("error", error instanceof Error ? error.message : String(error));
				},
			);
			return;
		}
		if (aborting) finish("aborted", null, "main");
		else if (settledAborted) finish("aborted", null, "extension");
		else if (lastStop === "error") finish("error", lastError ?? "assistant error");
		else finish("settled", null);
	};

	// Pi's events can lag its state, so Pi's own isStreaming and isCompacting confirm a run is over.
	const maybeFinish = () => {
		if (finished || stepping || busy || compacting || gate || probe || !replied) return;
		probe = `probe-${hex()}`;
		write({ id: probe, type: "get_state" });
	};

	const answer = async (event: { id: string; placeholder?: string }) => {
		let reply: Reply | undefined;
		try {
			reply = await owner.onRequest(JSON.parse(event.placeholder ?? ""), concluded.signal);
		} catch (error) {
			reply = { error: error instanceof Error ? error.message : String(error) };
		}
		if (reply && !finished) write({ type: "extension_ui_response", id: event.id, value: JSON.stringify(reply) });
	};

	const handle = (event: any) => {
		if (finished) return;
		owner.onEvent(event);
		if (finished) return;
		switch (event.type) {
			case "response": {
				const waiting = awaiting.get(event.id);
				if (waiting) {
					awaiting.delete(event.id);
					return waiting(event);
				}
				if (event.id && event.id === probe) {
					probe = null;
					if (!event.success || typeof event.data?.isStreaming !== "boolean") finish("error", `state check failed: ${event.error ?? "no isStreaming"}`);
					// While streaming or compacting, the coming agent_settled or compaction_end checks again.
					else if (!event.data.isStreaming && !event.data.isCompacting && !busy && !compacting && !gate) conclude();
					return;
				}
				if (event.id !== commandId) return;
				replied = true;
				if (!event.success) {
					lastStop = "error";
					lastError = event.error ?? `${event.command ?? options.launch.type} rejected`;
				} else if (event.data?.disposition === "started") gate = true;
				maybeFinish();
				return;
			}
			case "agent_start":
				busy = true;
				begun = true;
				gate = false;
				lastStop = null;
				settledAborted = false;
				return;
			case "message_end":
				if (event.message?.role !== "assistant") return;
				lastStop = event.message.stopReason ?? null;
				if (lastStop === "error") lastError = event.message.errorMessage ?? "assistant error";
				return;
			case "agent_settled":
				busy = false;
				gate = false;
				settledAborted = event.aborted === true;
				maybeFinish();
				return;
			case "compaction_start":
				compacting = true;
				// From here Pi honours an abort of the compaction a compaction run asked for.
				if (options.launch.type === "compact") begun = true;
				return;
			case "compaction_end":
				compacting = false;
				maybeFinish();
				return;
			case "extension_ui_request":
				if (event.method === "input" && event.title === TAG) void answer(event);
				// No one can answer any other dialog; cancelling keeps it from blocking forever.
				else if (DIALOGS.has(event.method)) write({ type: "extension_ui_response", id: event.id, cancelled: true });
				return;
		}
	};

	child.stdin.on("error", () => {});
	child.stderr.on("data", (chunk) => (stderr = (stderr + chunk).slice(-STDERR_CHARS)));
	const decoder = new StringDecoder("utf8");
	let buffer = "";
	child.stdout.on("data", (chunk) => {
		const text = decoder.write(chunk);
		let start = 0;
		for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", start)) {
			const raw = buffer + text.slice(start, newline);
			buffer = "";
			start = newline + 1;
			const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
			if (!line.trim()) continue;
			let event: unknown;
			try {
				event = JSON.parse(line);
			} catch {
				return fail(`invalid RPC output: ${line.slice(0, 200)}`);
			}
			handle(event);
		}
		buffer += text.slice(start);
	});
	let ended = false;
	const closed = (reason: string, clean = false) => {
		if (ended) return;
		ended = true;
		// A process that exits with chained commands left, or before the active command answered, ends its run there.
		const interruptedChain = chained.length > 0 || stepping || (inChain && !replied);
		const interrupted = interruptedChain || !replied;
		chained = [];
		if (aborting) finish("aborted", null, "main");
		else if (clean && !busy && !compacting && !gate && !interrupted) conclude();
		else finish("error", `${interruptedChain ? "the process exited during the compaction at its safe point: " : ""}${reason}${stderr.trim() ? `\n${stderr.trim()}` : ""}`);
		markExited();
	};
	child.on("error", (error) => closed(`could not run Pi: ${error.message}`));
	// "close" fires once stdout drains, so every event is handled first. A descendant that inherited
	// the pipes can hold "close" back indefinitely, so a settled "exit" also ends the process.
	const onExit = (code: number | null, signal: NodeJS.Signals | null) => closed(`Pi exited (code ${code}, signal ${signal})`, code === 0);
	child.on("close", onExit);
	child.on("exit", (code, signal) => setTimeout(() => onExit(code, signal), 2_000).unref());
	send(options.launch);

	return {
		exited,
		fail,
		command(record, signal) {
			if (signal?.aborted) return Promise.resolve({ success: false, error: "cancelled" });
			if (finished) return Promise.resolve({ success: false, error: "the run ended" });
			const id = `cmd-${hex()}`;
			return new Promise((done) => {
				const onAbort = () => {
					awaiting.delete(id);
					done({ success: false, error: "cancelled" });
				};
				awaiting.set(id, (response) => {
					signal?.removeEventListener("abort", onAbort);
					done(response);
				});
				signal?.addEventListener("abort", onAbort, { once: true });
				write({ id, ...record });
			});
		},
		chain(commands) {
			chained = [...commands];
			// The new chain starts at another safe point, whose stop is no failed command.
			inChain = false;
		},
		async stop(signal, atBoundary = false) {
			if (finished) return;
			aborting = true;
			// Pi drops an abort that arrives before its run starts, so a run that has not started ends with its process.
			if (!begun) {
				finish("aborted", null, "main");
				killTree();
				return exited;
			}
			if (!atBoundary) write({ type: "abort" });
			await within(new Promise((done) => concluded.signal.addEventListener("abort", done)), ABORT_WAIT_MS, signal);
			if (finished) return;
			killTree();
			await exited;
		},
		async shutdown() {
			if (!finished) {
				// Abort first: Pi in RPC mode finishes an active run before honouring stdin EOF.
				aborting = true;
				write({ type: "abort" });
			}
			// EOF removes Pi's signal handlers before disposal; TERM must reach them while tool cleanup is still registered.
			if (process.platform === "win32") child.stdin.end();
			else killTree(3_000);
			if ((await within(exited.then(() => true), 3_000)) === undefined) {
				killTree();
				await within(exited, TERM_WAIT_MS + 2_000);
			}
		},
	};
}
