/**
 * Flat AgentState store, pure context/status/report formatters, and dual-mode WaitRegistry.
 */
import { join } from "node:path";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { AbortedBy, Run, RunStatus } from "./rpc.ts";
import { modelChoice, modelLabel } from "./schemas.ts";
import { oneLine } from "./session-scan.ts";
import { MAIN, MAX_RESULT_CHARS } from "./wire.ts";

export const NARRATION_LINES = 3;
export const NARRATION_CHARS = 300;
export const ERROR_CHARS = 200;
export const ARGS_CHARS = 60;
export const NOTICES = 3;
/** The step, in percent of a compact point, at which context use counts as changed for footers and notices. */
export const CTX_STEP = 10;
export const STALE_MS = 60_000;
// Where a result for the main agent went.
export const SENT = "was sent to you as a subagent-result message";
export const RETURNED = "was returned to you earlier";

/**
 * `stopped`: a member restored from the log that has not run in this session yet.
 * `compacting`: a compaction run; `compacted`: one that compacted the member's context, or found nothing to compact.
 */
export type Status = RunStatus | "running" | "stopped" | "compacting" | "compacted";

export interface Compaction {
	instructions?: string;
	message?: string;
	wake: boolean;
}

export interface QueuedRewind {
	at: string;
	message?: string;
	wake: boolean;
}

export interface Usage {
	input: number;
	output: number;
	cached: number;
	cost: number;
}

export interface Context {
	contextTokens?: number;
	compactAt?: number;
}

/** Flat 48-field agent state, grouped by concern without nested sub-objects. */
export interface AgentState {
	// Identity & launch config
	id: string;
	cwd: string;
	dir: string;
	launchArgs: string[];
	runArgs: string[];

	// Run lifecycle, metrics & errors
	status: Status;
	startedAt: number;
	endedAt: number;
	lastEventAt: number;
	turns: number;
	phase: string;
	tools: Map<string, { name: string; args: string; since: number }>;
	narration: string[];
	notices: string[];
	lastText: string;
	usage: Usage;
	model: string;
	thinking: string;
	error: string | null;
	modelError: boolean;
	retries: number;
	abortedBy: AbortedBy | undefined;
	compactOnly: boolean;
	compaction: string;
	noop: string;
	instructed: boolean;
	greeted: boolean;

	// Cross-run context tracking
	contextTokens?: number;
	compactAt?: number;
	ctxNoticed?: number;
	compactedFrom?: number;

	// Safe-point queues & control locks
	queued: Compaction | null;
	rewindAt: QueuedRewind | null;
	stopAt: boolean;
	switchAt: boolean;
	resuming: boolean;
	/** Reference-identity token for a launch waiting on the previous process to exit; never a boolean. */
	launching: object | null;
	restarting: boolean;
	control?: string;

	// Delivery, wake routing & process handle
	next?: string;
	keep?: { id: string; text: string };
	kept: boolean;
	delivered: string | null;
	startedBy: string;
	woken: string;
	locked: boolean;
	waiters: Set<() => void>;
	run?: Run;
}

export const noUsage = (): Usage => ({ input: 0, output: 0, cached: 0, cost: 0 });
export const tokens = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });

export const usageText = ({ input, output, cached, cost }: Usage) => {
	if (!input && !output && !cached) return "";
	const price = cost <= 0 ? "" : cost < 0.01 ? " · <$0.01" : ` · $${cost.toFixed(2)}`;
	return ` · ${tokens.format(input)} in · ${tokens.format(output)} out${cached ? ` · ${tokens.format(cached)} cached` : ""}${price}`;
};

export const ctxText = ({ contextTokens, compactAt }: Context) => {
	if (contextTokens === undefined) return "";
	const share = compactAt ? `/${tokens.format(compactAt)} ${Math.round((100 * contextTokens) / compactAt)}%` : "";
	return ` · ctx ${tokens.format(contextTokens)}${share}`;
};

export const ctxLevel = ({ contextTokens, compactAt }: Context) =>
	contextTokens === undefined ? undefined : compactAt ? Math.floor((100 * contextTokens) / compactAt / CTX_STEP) : -1;

/** Where Pi compacts a session on `model` in `cwd` by itself, from Pi's settings there; undefined when unreadable. */
export function compactPoint(cwd: string, model: { provider: string; id: string; contextWindow: number }) {
	try {
		const settings = SettingsManager.create(cwd, getAgentDir()).getCompactionSettings(model);
		const point = settings.enabled ? model.contextWindow - settings.reserveTokens : model.contextWindow;
		return point > 0 ? point : undefined;
	} catch {
		return undefined;
	}
}

export const argsLine = (args: any) => {
	const main = ["command", "path", "file_path", "code", "query", "pattern", "url"].map((key) => args?.[key]).find((value) => typeof value === "string");
	return main ? oneLine(main, ARGS_CHARS) : "";
};

export const duration = (ms: number) => {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
	return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
};

export const busy = (agent: AgentState) => agent.status === "running" || agent.status === "compacting";
export const quiet = (agent: AgentState) => agent.compactOnly && agent.next === undefined && !(agent.keep !== undefined && !agent.kept);

export const isRunningMember = (agent: AgentState | undefined) =>
	agent?.status === "running" || Boolean(agent?.restarting) || Boolean(agent?.rewindAt);

export const stateLabel = (agent: AgentState | undefined) => {
	const status = agent?.status;
	if (agent?.restarting) return "running";
	if (status === "running" || status === "compacting") return status;
	if (agent?.queued) return "compacting";
	if (agent?.rewindAt) return "running";
	const why = [status === "error" ? "error" : "", agent?.locked ? "only main wakes it" : ""].filter(Boolean).join("; ");
	return why ? `stopped (${why})` : "stopped";
};

export const outcome = (agent: AgentState) => {
	if (agent.status === "aborted") return ` · by ${agent.abortedBy === "extension" ? "an extension" : "main"}`;
	if (agent.status !== "error" || !agent.error) return "";
	const retried = agent.modelError ? ` (Pi retried ${agent.retries} time${agent.retries === 1 ? "" : "s"})` : "";
	return ` · ${oneLine(agent.error, ERROR_CHARS)}${retried}`;
};

export const pendingText = (agent: AgentState) => {
	if (agent.status !== "running") return "";
	if (agent.stopAt) return " · stops at its next safe point";
	if (agent.rewindAt) return ` · rewinds to entry ${agent.rewindAt.at} at its next safe point`;
	if (agent.queued) return " · compacts at its next safe point";
	if (agent.switchAt) return ` · switches to ${modelLabel(modelChoice(agent.launchArgs))} at its next safe point`;
	return "";
};

export const nextRun = (agent: AgentState) => {
	const pending = pendingText(agent);
	if (pending) return pending;
	if (!busy(agent) && !agent.queued && !agent.rewindAt) return "";
	const next = modelLabel(modelChoice(agent.launchArgs));
	return next === modelLabel(modelChoice(agent.runArgs)) ? "" : ` · next run: ${next}`;
};

export const lockNote = (agent: AgentState, unreadCount: number, isRetired: boolean) => {
	if (!agent.locked || busy(agent) || agent.queued || agent.rewindAt || isRetired) return "";
	return ` · only your direct message wakes it${unreadCount ? `, ${unreadCount} unread waiting` : ""}`;
};

export const activityOf = (agent: AgentState, now: number) =>
	agent.tools.size
		? [...agent.tools.values()].map((tool) => `${tool.name}${tool.args ? ` (${tool.args})` : ""} ${duration(now - tool.since)}`).join(", ")
		: agent.phase;

export const statusLine = (agent: AgentState) => {
	const now = Date.now();
	const id = `subagent ${agent.id}${agent.model ? ` · ${agent.model}${agent.thinking ? `:${agent.thinking}` : ""}` : ""}`;
	const context = ctxText(agent);
	const compaction = agent.compaction ? ` · ${agent.compaction}` : "";
	if (agent.status === "stopped") return `[stopped] ${id}${context}`;
	if (agent.status === "compacting") return `[compacting] ${id} · ${duration(now - agent.startedAt)}${context}`;
	if (agent.status === "compacted") return `[compacted] ${id} · ${duration(agent.endedAt - agent.startedAt)}${context}${compaction}`;
	if (agent.status !== "running") {
		return `[${agent.status}] ${id} · ${agent.turns} turns · ${duration(agent.endedAt - agent.startedAt)}${usageText(agent.usage)}${context}${compaction}${outcome(agent)}`;
	}
	return `[running] ${id} · turn ${agent.turns + 1} · ${activityOf(agent, now)} · last event ${duration(now - agent.lastEventAt)} ago · ${duration(now - agent.startedAt)}${usageText(agent.usage)}${context}${compaction}`;
};

export const header = (agent: AgentState, unreadCount: number, isRetired: boolean) =>
	statusLine(agent) + nextRun(agent) + lockNote(agent, unreadCount, isRetired);

export const keptLine = (agent: AgentState) => {
	if (!agent.compactOnly || agent.keep === undefined || busy(agent)) return "";
	return agent.kept ? "Your message waits in its context for its next run." : "Your message was not written to its context: no compaction completed, or appending it failed.";
};

export const noticeLine = (agent: AgentState) => (agent.notices.length ? `Notices: ${agent.notices.join(" | ")}` : "");

export const runKey = (agent: AgentState) => ({ id: agent.id, run: agent.startedAt });

export const report = (agent: AgentState, unreadCount: number, isRetired: boolean, hasOtherBusy: boolean) => {
	if (busy(agent)) {
		const hint = hasOtherBusy
			? `Still ${agent.status}: its result arrives as a message when you end your turn, or use team wait for whichever member finishes first; status waits for this one.`
			: `Still ${agent.status}: wait with status, or abort.`;
		return [header(agent, unreadCount, isRetired), ...agent.narration, noticeLine(agent), hint].filter(Boolean).join("\n");
	}
	const text =
		agent.lastText.length > MAX_RESULT_CHARS
			? `${agent.lastText.slice(0, MAX_RESULT_CHARS)}\n…[truncated; full reply: ${join(agent.dir, "final.md")}]`
			: agent.lastText;
	const error = agent.error && oneLine(agent.error, ERROR_CHARS) !== agent.error ? agent.error : "";
	return [header(agent, unreadCount, isRetired), agent.woken, error, keptLine(agent), noticeLine(agent), text].filter(Boolean).join("\n\n");
};

export function createAgentStore() {
	const agents = new Map<string, AgentState>();
	return {
		get: (id: string) => agents.get(id),
		has: (id: string) => agents.has(id),
		values: () => agents.values(),
		keys: () => agents.keys(),
		register(id: string, cwd: string, dir: string, launchArgs: string[], status: Status) {
			const agent: AgentState = {
				id,
				cwd,
				dir,
				launchArgs,
				status,
				startedAt: 0,
				endedAt: 0,
				lastEventAt: 0,
				turns: 0,
				phase: "",
				tools: new Map(),
				narration: [],
				notices: [],
				lastText: "",
				usage: noUsage(),
				model: "",
				thinking: "",
				error: null,
				modelError: false,
				retries: 0,
				abortedBy: undefined,
				compactOnly: false,
				kept: false,
				compaction: "",
				noop: "",
				instructed: false,
				queued: null,
				rewindAt: null,
				stopAt: false,
				switchAt: false,
				resuming: false,
				delivered: null,
				greeted: false,
				startedBy: MAIN,
				woken: "",
				locked: false,
				launching: null,
				runArgs: launchArgs,
				restarting: false,
				waiters: new Set(),
			};
			agents.set(id, agent);
			return agent;
		},
	};
}

export type AgentStore = ReturnType<typeof createAgentStore>;

/**
 * Dual-mode wait registry:
 * - Member waits (`waitMember` / `pingMember`) for child `team wait` requests.
 * - Parent/tool waits (`waitParent` / `wakeParent` / `wakeAgent`) for `subagent` and `main` `team wait`.
 */
export function createWaitRegistry() {
	const memberWaiters = new Map<string, Set<() => void>>();
	const parentWaits = new Set<(finished?: string) => void>();

	const pingMember = (name: string) => {
		for (const wake of [...(memberWaiters.get(name) ?? [])]) wake();
	};

	const waitMember = (name: string, ms: number, signal: AbortSignal, isReady: () => boolean) =>
		new Promise<void>((done) => {
			if (isReady() || ms <= 0 || signal.aborted) return done();
			const held = memberWaiters.get(name) ?? new Set();
			memberWaiters.set(name, held);
			const end = () => {
				clearTimeout(timer);
				signal.removeEventListener("abort", end);
				held.delete(end);
				done();
			};
			const timer = setTimeout(end, ms);
			signal.addEventListener("abort", end, { once: true });
			held.add(end);
		});

	const waitParent = (agent: AgentState | undefined, ms: number, signal?: AbortSignal, forTool = false, isReady?: () => boolean) =>
		new Promise<string | undefined>((done) => {
			if ((agent && !busy(agent)) || ms <= 0 || signal?.aborted || (forTool && isReady?.())) return done(undefined);
			const end = (finished?: string) => {
				clearTimeout(timer);
				signal?.removeEventListener("abort", stop);
				agent?.waiters.delete(end);
				parentWaits.delete(end);
				done(finished);
			};
			const stop = () => end();
			const timer = setTimeout(stop, ms);
			signal?.addEventListener("abort", stop, { once: true });
			agent?.waiters.add(end);
			if (forTool) parentWaits.add(end);
		});

	const wakeParent = (finished?: string) => {
		for (const wake of [...parentWaits]) wake(finished);
	};

	const wakeAgent = (agent: AgentState) => {
		for (const wake of [...agent.waiters]) wake();
	};

	return { pingMember, waitMember, waitParent, wakeParent, wakeAgent };
}

export type WaitRegistry = ReturnType<typeof createWaitRegistry>;
