/**
 * Subagent lifecycle orchestrator: process launch, RPC event consumer, safe-point executor,
 * declarative TeamEffects applicator, and child RPC request handler.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { calculateContextTokens, type ExtensionAPI, resolveCliModel } from "@earendil-works/pi-coding-agent";
import {
	type AgentState,
	type AgentStore,
	argsLine,
	busy,
	type Compaction,
	compactPoint,
	CTX_STEP,
	ctxLevel,
	ctxText,
	ERROR_CHARS,
	NARRATION_CHARS,
	NARRATION_LINES,
	NOTICES,
	noticeLine,
	noUsage,
	pendingText,
	quiet,
	report,
	runKey,
	SENT,
	type Status,
	tokens,
	type WaitRegistry,
} from "./agent-state.ts";
import type { DeliveryBus } from "./delivery.ts";
import type { FooterTracker } from "./footer.ts";
import { type AbortedBy, type Launch, type Run, type RunStatus, startRun } from "./rpc.ts";
import { modelChoice, modelLabel } from "./schemas.ts";
import { moveTo, openSessionOrThrow, readBranchDetails, rewindNotice, writeFinalOutput } from "./session-ops.ts";
import { assistantText, oneLine } from "./session-scan.ts";
import type { TeamLog } from "./team-log.ts";
import type { TeamEffects, TeamService } from "./team-service.ts";
import { BODY_CHARS, MAIN, MAX_WAIT_MS, type Reply, type Request, SUBAGENT_NOTICE, SUBAGENT_RESULT, TEAM_MESSAGE } from "./wire.ts";

export interface RunnerDeps {
	pi: ExtensionAPI;
	store: AgentStore;
	waits: WaitRegistry;
	teamLog: TeamLog;
	footer: FooterTracker;
	delivery: DeliveryBus;
	teamService: TeamService;
}

export function createRunner({ pi, store, waits, teamLog, footer, delivery, teamService }: RunnerDeps) {
	const hasOtherBusy = (agent: AgentState) => [...store.values()].some((other) => other !== agent && busy(other));
	const reportAgent = (agent: AgentState) => report(agent, teamLog.unreadSeqs(agent.id).length, teamLog.isRetired(agent.id), hasOtherBusy(agent));

	const deliver = (agent: AgentState) => {
		if (agent.delivered || delivery.isShuttingDown()) return;
		agent.delivered = SENT;
		delivery.notify(SUBAGENT_RESULT, agent.id, reportAgent(agent), { ...runKey(agent), status: agent.status }, quiet(agent));
		footer.markSeen(MAIN, delivery.mainMark(), [agent.id], delivery.mainContext());
	};

	const notice = (agent: AgentState, text: string) => {
		delivery.notify(SUBAGENT_NOTICE, agent.id, `[subagent] ${agent.id} ${text}`, { id: agent.id }, true);
		if (text.includes(ctxText(agent)) && ctxText(agent)) {
			footer.markSeen(MAIN, delivery.mainMark(), [agent.id], delivery.mainContext(), "ctx");
		}
	};

	const readBranch = (agent: AgentState) => {
		const details = readBranchDetails(agent.cwd, agent.id, agent.dir);
		if (details) teamLog.markReceivedFromDetails(agent.id, details);
	};

	const wakeMember = (name: string, by: string) => {
		const agent = store.get(name) as AgentState;
		if (by === MAIN) agent.locked = false;
		else if (agent.status === "error" || agent.status === "aborted") {
			notice(agent, `resumed (woken by ${by}) after its run ${agent.status === "error" ? "ended in an error" : "was aborted"}.`);
		}
		const note =
			by === MAIN
				? "The main agent sent you a team message. Act on your team messages."
				: `${by} sent you a team message. Act on your team messages.`;
		launch(agent, { type: "prompt", message: note }, by);
	};

	const applyEffects = (effects: TeamEffects) => {
		for (const name of effects.unlocks) {
			const agent = store.get(name);
			if (agent) agent.locked = false;
		}
		let wakeError: unknown;
		for (const { member, by } of effects.wakes) {
			try {
				wakeMember(member, by);
			} catch (error) {
				wakeError ??= error;
			}
		}
		for (const item of effects.mainNotices) {
			delivery.notify(item.customType, item.agentId, item.text, item.details, item.quiet);
		}
		for (const item of effects.directBranchEntries) {
			pi.sendMessage({ customType: item.customType, content: item.text, display: true, details: item.details }, { triggerTurn: false });
		}
		for (const item of effects.waitSignals) {
			if (item.target === MAIN) waits.wakeParent();
			else waits.pingMember(item.target);
		}
		if (wakeError !== undefined) throw wakeError;
	};

	const resolveModel = async (run: Run, pattern: string) => {
		const response = await run.command({ type: "get_available_models" });
		if (!response.success) return { model: undefined, error: response.error };
		const models = response.data?.models ?? [];
		const modelRuntime = { getModels: () => models, hasConfiguredAuth: () => true } as unknown as Parameters<typeof resolveCliModel>[0]["modelRuntime"];
		return resolveCliModel({ cliModel: pattern, modelRuntime });
	};

	const switchRun = async (agent: AgentState, run: Run) => {
		const target = agent.launchArgs;
		const next = modelChoice(target);
		const steps: object[] = [];
		if (next.model && next.model !== modelChoice(agent.runArgs).model) {
			const { model, error } = await resolveModel(run, next.model);
			if (!model) return error ?? `model ${next.model} not found`;
			steps.push({ type: "set_model", provider: model.provider, modelId: model.id });
		}
		if (next.thinking) steps.push({ type: "set_thinking_level", level: next.thinking });
		for (const step of steps) {
			const response = await run.command(step);
			if (!response.success) return response.error ?? "the switch failed";
		}
		agent.runArgs = target;
	};

	const beforeRequest = async (agent: AgentState, run: Run) => {
		if (agent.switchAt && !agent.stopAt && !agent.rewindAt) {
			agent.switchAt = false;
			const asked = modelChoice(agent.launchArgs);
			const failed = await switchRun(agent, run);
			if (failed) notice(agent, `could not switch at its safe point (${failed}); it runs on ${modelLabel(asked)} from its next run.`);
			else {
				await run.command({ type: "get_state" });
				const fitted = asked.thinking && agent.thinking && asked.thinking !== agent.thinking ? `; Pi fits ${asked.thinking} to the levels the model supports` : "";
				notice(agent, `switched to ${agent.model}:${agent.thinking} at its safe point${fitted}.`);
			}
		}
		if (!agent.stopAt && !agent.rewindAt) return false;
		agent.stopAt = false;
		return true;
	};

	const atSafePoint = async (agent: AgentState, run: Run): Promise<Reply | undefined> => {
		if (await beforeRequest(agent, run)) {
			void run.stop(undefined, true);
			return { ok: true, stop: true };
		}
		if (agent.queued) {
			const { instructions, message } = agent.queued;
			agent.queued = null;
			agent.noop = "";
			const resume = async () => {
				if (await beforeRequest(agent, run)) return undefined;
				agent.resuming = false;
				const what = agent.noop
					? `The main agent asked to compact your context at this point of your run; Pi found nothing to compact (${agent.noop}).`
					: "The main agent compacted your context at this point of your run.";
				return { type: "prompt" as const, message: `${what} Continue your task.${message ? `\n\nThe main agent's message:\n${message}` : ""}` };
			};
			agent.instructed = Boolean(instructions);
			run.chain([{ type: "compact", ...(instructions ? { customInstructions: instructions } : {}) }, resume]);
			agent.resuming = true;
			return { ok: true, stop: true };
		}
		return undefined;
	};

	const handleChildRequest = async (agent: AgentState, request: Request, signal: AbortSignal): Promise<Reply> => {
		if (delivery.isShuttingDown()) return { error: "the main agent's session is ending" };
		if (request.op === "start") {
			agent.greeted = true;
			return { ok: true, team: teamLog.id(), preamble: teamService.preamble(agent.id, delivery.mainContext()) };
		}
		if (request.op === "compacted") {
			if (!agent.compactOnly || agent.keep === undefined || agent.kept) return { ok: true };
			return { ok: true, text: agent.keep.text, keep: agent.keep.id };
		}
		const seen = new Set("seen" in request && Array.isArray(request.seen) ? request.seen.filter(Number.isInteger) : []);
		if (request.op === "inbox" || request.op === "wait") {
			teamLog.markReceived(agent.id, seen, new Set(Array.isArray(request.notes) ? request.notes.filter((id) => typeof id === "string") : []));
		}
		try {
			if (request.op === "inbox") {
				if (request.boundary === "settle" && agent.run && agent.status === "running") {
					const messages = teamLog.buildInbox(agent.id, seen);
					if (messages.length || request.continuing === "queued") {
						const stop = await atSafePoint(agent, agent.run);
						if (stop) return stop;
					} else if (agent.queued || agent.rewindAt || agent.stopAt) {
						return { ok: true, messages: [], suppressBoundary: true };
					} else if (request.continuing === "boundary" && agent.switchAt) {
						const stop = await atSafePoint(agent, agent.run);
						if (stop) return stop;
					}
					return { ok: true, messages };
				}
				if (request.boundary === "turn" && agent.run && agent.status === "running") {
					const stop = await atSafePoint(agent, agent.run);
					if (stop) return stop;
				}
				if (typeof request.board !== "number") return { ok: true, messages: teamLog.buildInbox(agent.id, seen) };
				return { ok: true, messages: teamLog.buildInbox(agent.id, seen, request.board), board: teamLog.lastSeq() };
			}
			if (request.op === "wait") {
				const ms = Math.min(Number(request.ms) || 0, MAX_WAIT_MS);
				const ready = teamLog.pendingCount(agent.id, seen) > 0 || Boolean(pendingText(agent));
				await (ready ? undefined : waits.waitMember(agent.id, ms, signal));
				const count = teamLog.pendingCount(agent.id, seen);
				const mark = String(request.mark ?? "");
				const mainCtx = delivery.mainContext();
				if (count) return { ok: true, text: `${count} team message(s) for you follow this result.${footer.teamFooter(agent.id, mark, mainCtx)}` };
				if (pendingText(agent)) return { ok: true, text: "Returned early: the main agent stops, compacts, switches, or rewinds your run once this tool call ends." };
				return { ok: true, text: `No team messages for you within ${ms}ms.${footer.teamFooter(agent.id, mark, mainCtx, true)}${footer.idleHint(agent.id)}` };
			}
			if (request.op === "team" && request.action !== "wait") {
				const mark = String(request.mark ?? "");
				const mainCtx = delivery.mainContext();
				if (request.action === "send") {
					const res = teamService.send(agent.id, request, mainCtx);
					applyEffects(res.effects);
					footer.markSeen(agent.id, mark, res.recipients, mainCtx);
					return { ok: true, text: res.text + footer.teamFooter(agent.id, mark, mainCtx) };
				}
				if (request.action === "history") return { ok: true, ...teamService.history(agent.id, request) };
				if (request.action === "members") {
					const res = teamService.members(mainCtx);
					footer.markSeen(agent.id, mark, res.seenNames, mainCtx);
					return { ok: true, text: res.text };
				}
				if (request.action === "topic") return { ok: true, text: teamService.setTopic(agent.id, request) };
				return { error: `unknown team action: ${request.action}` };
			}
			return { error: `unsupported request: ${request.op}` };
		} catch (error) {
			return { error: error instanceof Error ? error.message : String(error) };
		}
	};

	const setModel = (agent: AgentState, provider: string, id: string) => {
		if (agent.model === `${provider}/${id}`) return;
		agent.model = `${provider}/${id}`;
		const model = delivery.getParent()?.modelRegistry.find(provider, id);
		const compactAt = model ? compactPoint(agent.cwd, model) : undefined;
		if (agent.compactAt !== undefined && compactAt !== agent.compactAt) agent.ctxNoticed = undefined;
		agent.compactAt = compactAt;
	};

	const ctxNotice = (agent: AgentState) => {
		const level = ctxLevel(agent);
		if (level !== undefined && level >= 0 && agent.ctxNoticed !== undefined && level > agent.ctxNoticed && !agent.compactOnly) {
			notice(agent, `passed ${level * CTX_STEP}% of its compact point${ctxText(agent)}.`);
		}
		agent.ctxNoticed = level;
	};

	const onEvent = (agent: AgentState, event: any) => {
		agent.lastEventAt = Date.now();
		switch (event.type) {
			case "agent_start":
				if (!agent.greeted) agent.run?.fail("the team extension did not load in the subagent; it needs this extension and its team tool");
				agent.phase = "started";
				return;
			case "turn_start":
				agent.tools.clear();
				agent.phase = "waiting for model";
				return;
			case "message_update": {
				const kind = event.assistantMessageEvent?.type;
				if (kind === "thinking_delta") agent.phase = "thinking";
				else if (kind === "text_delta") agent.phase = "writing";
				else if (kind === "toolcall_start") agent.phase = "preparing tool call";
				return;
			}
			case "tool_execution_start":
				agent.tools.set(event.toolCallId, { name: event.toolName, args: argsLine(event.args), since: Date.now() });
				return;
			case "tool_execution_end":
				agent.tools.delete(event.toolCallId);
				agent.phase = "finishing turn";
				return;
			case "message_end": {
				if (event.message?.role === "custom" && event.message.customType === TEAM_MESSAGE && agent.keep && event.message.details?.keep === agent.keep.id) agent.kept = true;
				if (event.message?.role !== "assistant") return;
				if (event.message.provider && event.message.model) setModel(agent, event.message.provider, event.message.model);
				const usage = event.message.usage;
				const stop = event.message.stopReason;
				agent.modelError = stop === "error";
				if (usage) {
					agent.usage.input += (usage.input ?? 0) + (usage.cacheWrite ?? 0);
					agent.usage.output += usage.output ?? 0;
					agent.usage.cached += usage.cacheRead ?? 0;
					agent.usage.cost += usage.cost?.total ?? 0;
					const context = stop === "error" || stop === "aborted" ? 0 : calculateContextTokens(usage);
					if (context > 0) {
						agent.contextTokens = context;
						if (agent.compactedFrom !== undefined) {
							agent.compaction = `compacted ${tokens.format(agent.compactedFrom)}→${tokens.format(context)} at a turn boundary`;
							agent.compactedFrom = undefined;
						}
						ctxNotice(agent);
					}
				}
				const text = assistantText(event.message);
				if (text) {
					agent.lastText = text;
					agent.narration = [...agent.narration, `[t${agent.turns + 1}] ${oneLine(text, NARRATION_CHARS)}`].slice(-NARRATION_LINES);
				}
				return;
			}
			case "turn_end":
				agent.turns++;
				agent.phase = "between turns";
				return;
			case "auto_retry_start":
				agent.retries = event.attempt;
				agent.phase = `retrying (${event.attempt}/${event.maxAttempts}): ${oneLine(event.errorMessage ?? "", 120)}`;
				return;
			case "compaction_start":
				agent.phase = "compacting";
				return;
			case "entry_appended": {
				if (event.entry?.type !== "compaction") return;
				agent.contextTokens = undefined;
				agent.ctxNoticed = undefined;
				agent.compactedFrom = event.entry.tokensBefore;
				agent.compaction = `compacted ${tokens.format(event.entry.tokensBefore)}→? at a turn boundary (ctx known after its next successful reply)`;
				if (!agent.compactOnly) notice(agent, agent.compaction);
				return;
			}
			case "compaction_end": {
				const { reason, result } = event;
				const resuming = agent.resuming;
				if (resuming) agent.modelError = false;
				const why = (event.errorMessage ?? "").replace(/^Compaction failed: /, "");
				const noop = /^(Nothing to compact|Already compacted)/.test(why);
				if (result) {
					agent.contextTokens = result.estimatedTokensAfter;
					agent.compactedFrom = undefined;
					agent.ctxNoticed = ctxLevel(agent);
					agent.compaction = `compacted ${tokens.format(result.tokensBefore)}→${tokens.format(result.estimatedTokensAfter)} (${reason})`;
				} else if (resuming && !noop) return;
				else agent.compaction = resuming ? why : `compaction failed: ${why || "cancelled"}`;
				if (resuming && noop) agent.noop = why;
				if (agent.compactOnly) return;
				if (!resuming) notice(agent, `${agent.compaction}${ctxText(agent)}`);
				else if (!noop) notice(agent, `${agent.compaction}${ctxText(agent)} at its safe point; it continues its run.`);
				else notice(agent, `had nothing to compact at its safe point (${why})${agent.instructed ? ", so your instructions were not applied" : ""}; it continues its run.`);
				return;
			}
			case "response": {
				const model = event.data?.model;
				if (typeof model?.provider === "string" && typeof model.id === "string") setModel(agent, model.provider, model.id);
				if (typeof event.data?.thinkingLevel === "string") agent.thinking = event.data.thinkingLevel;
				return;
			}
			case "extension_ui_request":
				if (event.method === "notify" && agent.phase !== "starting") {
					agent.notices = [...agent.notices, oneLine(String(event.message ?? ""), NARRATION_CHARS)].slice(-NOTICES);
				}
				return;
		}
	};

	const onEnd = (agent: AgentState, runStatus: RunStatus, runError: string | null, abortedBy?: AbortedBy) => {
		let status: Status = runStatus;
		let error = runError;
		if (agent.compactOnly) {
			const noop = status === "error" && /^(Nothing to compact|Already compacted)/.test(error ?? "");
			if (noop) agent.compaction = error as string;
			else if (status !== "settled") agent.compaction = "";
			if (status === "settled" || noop) [status, error] = ["compacted", null];
			else if (status === "error") error = `compaction failed: ${error}`;
		}
		Object.assign(agent, { status, error, abortedBy, endedAt: Date.now(), stopAt: false, switchAt: false, resuming: false });
		agent.tools.clear();
		if (status === "compacted" && agent.next !== undefined && !delivery.isShuttingDown()) {
			const compaction = agent.compaction;
			agent.delivered = "continued";
			agent.locked = false;
			launch(agent, { type: "prompt", message: agent.next }, MAIN);
			agent.compaction = compaction;
			return;
		}
		if (!agent.compactOnly) writeFinalOutput(agent.dir, agent.lastText);
		const starter = agent.startedBy;
		if (starter !== MAIN) agent.woken = `(woken by ${starter}; ${starter} had stopped)`;
		if (starter !== MAIN && store.get(starter)?.status === "running" && !delivery.isShuttingDown()) {
			const path = join(agent.dir, "final.md");
			const reply = [agent.error, noticeLine(agent), agent.lastText].filter(Boolean).join("\n\n");
			const intro = `Final reply of ${agent.id} (${status}); full text: ${path}\n\n`;
			const room = BODY_CHARS - intro.length;
			try {
				const { seq, effects } = teamService.reply(agent.id, starter, intro + (reply.length > room ? `${reply.slice(0, room - 1)}…` : reply), delivery.mainContext());
				applyEffects(effects);
				agent.delivered = `was sent to ${starter} as team message #${seq}`;
			} catch (err) {
				agent.woken = `(woken by ${starter}; sending the final reply to ${starter} failed: ${err instanceof Error ? err.message : String(err)})`;
			}
		}
		if (status === "error" && !agent.compactOnly && !delivery.isShuttingDown()) {
			applyEffects(teamService.stoppedOnError(agent.id, agent.startedAt, starter));
			if (agent.delivered) notice(agent, `stopped on an error; its final reply ${agent.delivered}: ${oneLine(error ?? "", ERROR_CHARS)}`);
		}
		const waiting = agent.waiters.size > 0;
		waits.wakeAgent(agent);
		if (!waiting) deliver(agent);
		else if (!quiet(agent)) waits.wakeParent(agent.id);
	};

	const finishExit = (agent: AgentState) => {
		if (busy(agent) || agent.restarting || delivery.isShuttingDown()) return;
		const rewind = agent.rewindAt;
		agent.rewindAt = null;
		if (rewind && !teamLog.isRetired(agent.id)) {
			let reexposed: number[];
			try {
				const { session } = openSessionOrThrow(agent.cwd, agent.id, agent.dir);
				const before = new Set(teamLog.unreadSeqs(agent.id));
				const leafId = moveTo(session, rewind.at, agent.id, rewindNotice(rewind.at, rewind.message, rewind.wake), teamLog.id());
				readBranch(agent);
				reexposed = teamLog.unreadSeqs(agent.id).filter((seq) => !before.has(seq));
				agent.contextTokens = undefined;
				agent.ctxNoticed = undefined;
				agent.compactedFrom = undefined;
				notice(agent, `rewound to entry ${rewind.at} (leaf ${leafId ?? "root"}) at its safe point.`);
			} catch (error) {
				notice(agent, `could not rewind (${error instanceof Error ? error.message : String(error)})`);
				applyEffects(teamService.afterRun(agent.id));
				return;
			}
			if (rewind.message !== undefined && rewind.wake) {
				agent.locked = false;
				launch(agent, { type: "prompt", message: rewind.message }, MAIN);
			} else {
				applyEffects(teamService.afterRun(agent.id, reexposed));
			}
			return;
		}
		const queued = agent.queued;
		agent.queued = null;
		if (queued) compact(agent, queued);
		else applyEffects(teamService.afterRun(agent.id));
	};

	const launch = (agent: AgentState, command: Launch, startedBy: string) => {
		if (delivery.isShuttingDown()) throw new Error("the session is ending; no new subagent processes start");
		if (teamLog.isRetired(agent.id)) throw new Error(`${agent.id} is retired`);
		if (!busy(agent) && agent.status !== "stopped") deliver(agent);
		Object.assign(agent, {
			status: command.type === "compact" ? "compacting" : "running",
			compactOnly: command.type === "compact",
			startedBy,
			startedAt: Date.now(),
			lastEventAt: Date.now(),
			turns: 0,
			phase: "starting",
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
			compaction: "",
			noop: "",
			instructed: false,
			next: undefined,
			keep: undefined,
			kept: false,
			delivered: null,
			greeted: false,
			woken: "",
		});
		agent.tools.clear();
		const args = agent.launchArgs;
		agent.runArgs = args;
		const launching = {};
		agent.launching = launching;
		const start = () => {
			if (agent.launching !== launching) return;
			agent.launching = null;
			if (delivery.isShuttingDown() || teamLog.isRetired(agent.id)) return void (agent.status = "stopped");
			const run = startRun({
				cwd: agent.cwd,
				args,
				launch: command,
				owner: {
					onEvent: (event) => onEvent(agent, event),
					onRequest: (request, signal) => handleChildRequest(agent, request, signal),
					onEnd: (status, error, abortedBy) => onEnd(agent, status, error, abortedBy),
				},
			});
			agent.run = run;
			void run.exited.then(() => {
				if (agent.run === run) agent.run = undefined;
				readBranch(agent);
				finishExit(agent);
			});
		};
		if (agent.run) void agent.run.exited.then(start);
		else start();
	};

	const compact = (agent: AgentState, { instructions, message, wake }: Compaction) => {
		launch(agent, { type: "compact", ...(instructions ? { customInstructions: instructions } : {}) }, MAIN);
		if (wake) agent.next = message;
		else if (message !== undefined) agent.keep = { id: randomUUID(), text: message };
	};

	const halt = async (agent: AgentState, signal?: AbortSignal) => {
		const hold = () => {};
		agent.waiters.add(hold);
		try {
			agent.queued = null;
			agent.rewindAt = null;
			agent.stopAt = false;
			if (agent.launching) {
				agent.launching = null;
				onEnd(agent, "aborted", null, "main");
			} else await agent.run?.stop(signal);
		} finally {
			agent.waiters.delete(hold);
		}
	};

	const shutdownAll = async () => {
		delivery.setShuttingDown();
		for (const agent of store.values()) agent.rewindAt = null;
		await Promise.all([...store.values()].flatMap((agent) => (agent.run ? [agent.run.shutdown()] : [])));
	};

	return {
		reportAgent,
		deliver,
		notice,
		readBranch,
		applyEffects,
		launch,
		compact,
		halt,
		finishExit,
		shutdownAll,
	};
}

export type Runner = ReturnType<typeof createRunner>;
