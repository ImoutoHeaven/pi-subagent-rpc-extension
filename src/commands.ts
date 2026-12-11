/**
 * The 7 `subagent` tool actions (run, status, tree, rewind, switch, compact, abort) and consume().
 */
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext, SessionEntry, SessionTreeNode } from "@earendil-works/pi-coding-agent";
import {
	type AgentState,
	type AgentStore,
	busy,
	header,
	RETURNED,
	runKey,
	tokens,
	type WaitRegistry,
} from "./agent-state.ts";
import type { DeliveryBus } from "./delivery.ts";
import type { FooterTracker } from "./footer.ts";
import type { Runner } from "./runner.ts";
import { modelChoice, modelLabel, OWNED_FLAGS, removesTool, type SubagentParams, withLevel } from "./schemas.ts";
import {
	cleanupForkedSession,
	deriveInheritedModelArgs,
	moveTo,
	openSessionOrThrow,
	readTreeFromDisk,
	rewindNotice,
	sessionBase,
	type SessionSnapshot,
	waitExit,
	writeForkedSession,
} from "./session-ops.ts";
import { formatTree } from "./session-scan.ts";
import type { TeamLog } from "./team-log.ts";
import type { TeamService } from "./team-service.ts";
import { DEFAULT_WAIT_MS, INSTRUCTIONS_CHARS, MAIN, MAX_WAIT_MS, SEEN_ENTRY } from "./wire.ts";

export interface CommandsDeps {
	pi: ExtensionAPI;
	store: AgentStore;
	waits: WaitRegistry;
	teamLog: TeamLog;
	footer: FooterTracker;
	delivery: DeliveryBus;
	teamService: TeamService;
	runner: Runner;
}

const SAFE_POINT = "its next safe point, once its current tool calls finish and before its next model request";

export function createCommands({ pi, store, waits, teamLog, footer, delivery, teamService, runner }: CommandsDeps) {
	const headerOf = (agent: AgentState) => header(agent, teamLog.unreadSeqs(agent.id).length, teamLog.isRetired(agent.id));
	const mainFooter = (...shown: AgentState[]) => {
		const mark = delivery.mainMark();
		const mainCtx = delivery.mainContext();
		footer.markSeen(MAIN, mark, shown.map((agent) => agent.id), mainCtx);
		return footer.teamFooter(MAIN, mark, mainCtx);
	};
	const plain = (text: string) => ({ content: [{ type: "text" as const, text }], details: undefined });

	const consume = (agent: AgentState, finished?: string, signal?: AbortSignal): { text: string; details?: object } => {
		if (busy(agent)) {
			const early = delivery.loud()
				? "\nReturned early: subagent messages follow this result."
				: finished
					? `\nReturned early: ${finished} finished; its result is in that call's result.`
					: "";
			return { text: runner.reportAgent(agent) + early };
		}
		if (agent.status === "stopped") return { text: headerOf(agent) };
		if (signal?.aborted || delivery.unreceived().some((message) => message.agentId === agent.id && !message.quiet)) runner.deliver(agent);
		if (agent.delivered) return { text: `${headerOf(agent)}\n\nIts result ${agent.delivered}. Full reply: ${join(agent.dir, "final.md")}` };
		agent.delivered = RETURNED;
		return { text: runner.reportAgent(agent), details: runKey(agent) };
	};

	const stopNow = async (agent: AgentState, signal?: AbortSignal, hold = false): Promise<{ text: string; details?: object } | undefined> => {
		agent.restarting = true;
		let stopped: { text: string; details?: object } | undefined;
		try {
			await runner.halt(agent, signal);
			if (signal?.aborted) {
				agent.locked = true;
				return undefined;
			}
			const state = consume(agent);
			stopped = { text: `${state.text}\n\n`, details: state.details };
			return stopped;
		} finally {
			if (!hold || stopped === undefined) {
				agent.restarting = false;
				if (signal?.aborted && !agent.run) runner.applyEffects(teamService.afterRun(agent.id));
			}
		}
	};

	const create = async (params: SubagentParams, ctx: ExtensionContext, signal?: AbortSignal) => {
		const name = params.name;
		if (!name) throw new Error("run requires name: the new member's name");
		if (!params.message) throw new Error("run requires message");
		teamService.checkHire(name, params.description ?? "");
		const from = params.from !== undefined ? params.from.trim() : undefined;
		if (params.from !== undefined && !from) throw new Error("from must be a member name or main");
		const explicitAt = params.at !== undefined ? params.at.trim() : undefined;
		if (params.at !== undefined && !explicitAt) throw new Error("at must be an entry id");

		const checkForkSource = (src: AgentState) => {
			if (src.control) throw new Error(`${src.id} is ${src.control}; try again once that call returns`);
			if (src.launching) throw new Error(`${src.id} is launching; fork from it once it has started`);
		};

		let source: AgentState | undefined;
		let defaultAt: string | null = null;
		let mainSourceFile: string | undefined;
		let baseCwd = ".";
		let defaultArgs: string[] = [];
		let modelArgs: string[] = [];
		let sourceChoice: ReturnType<typeof modelChoice> | undefined;

		if (!from || from === MAIN) {
			if (from === MAIN) {
				mainSourceFile = ctx.sessionManager.getSessionFile();
				if (!mainSourceFile || !existsSync(mainSourceFile)) throw new Error("the main session has no session file yet");
				const branch = ctx.sessionManager.getBranch();
				const assistant = branch.findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
				defaultAt = assistant ? assistant.parentId : ctx.sessionManager.getLeafId();
			}
			const model = params.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}:${pi.getThinkingLevel()}` : undefined);
			modelArgs = model ? ["--model", model] : [];
		} else {
			source = store.get(from);
			if (!source) throw new Error(`Unknown subagent name: ${from}. Known: ${[...store.keys()].join(", ") || "none"}`);
			checkForkSource(source);
			sourceChoice = modelChoice(source.launchArgs);
			baseCwd = source.cwd;
			defaultArgs = sourceChoice.args;
			if (params.model) modelArgs = ["--model", params.model];
		}

		const cwd = resolve(ctx.cwd, params.cwd ?? baseCwd);
		if (!existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error(`cwd is not a directory: ${cwd}`);
		const args = params.args ?? defaultArgs;
		const owned = args.find((arg) => OWNED_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`)));
		if (owned) throw new Error(`args must not include ${owned}; the extension sets the mode, session, model, and thinking level (use the model parameter)`);
		if (removesTool(args, "team")) throw new Error("these args remove the team tool, which every member needs");

		const dir = join(sessionBase(ctx), "subagents", name);
		const makeLaunchArgs = (mArgs: string[]) => ["--session-dir", dir, "--session-id", name, ...mArgs, ...args];
		if (!from) {
			const launchArgs = makeLaunchArgs(modelArgs);
			const joined = teamService.hire(name, params.description ?? "", cwd, launchArgs);
			mkdirSync(dir, { recursive: true });
			const agent = store.register(name, cwd, dir, launchArgs, "running");
			agent.ctxNoticed = 0;
			runner.launch(agent, { type: "prompt", message: params.message as string }, MAIN);
			return { agent, joined };
		}

		let snapshot: SessionSnapshot | undefined;
		if (from === MAIN) {
			snapshot = { entries: ctx.sessionManager.getEntries(), leafId: ctx.sessionManager.getLeafId(), sessionFile: mainSourceFile as string };
		} else {
			const src = source as AgentState;
			while (busy(src) && src.run && !signal?.aborted) {
				checkForkSource(src);
				const run = src.run;
				const [entriesRes, stateRes] = await Promise.all([run.command({ type: "get_entries" }, signal), run.command({ type: "get_state" }, signal)]);
				if (signal?.aborted) throw new Error("cancelled");
				teamService.checkHire(name, params.description ?? "");
				if (entriesRes.success && stateRes.success) {
					if (!stateRes.data?.sessionFile) throw new Error(`${from} has no session yet`);
					snapshot = {
						entries: (entriesRes.data?.entries ?? []) as SessionEntry[],
						leafId: (entriesRes.data?.leafId ?? null) as string | null,
						sessionFile: String(stateRes.data.sessionFile),
					};
					break;
				}
				const ended = entriesRes.error === "the run ended" || stateRes.error === "the run ended";
				if (!ended) throw new Error(entriesRes.error ?? stateRes.error ?? "snapshot failed");
				await waitExit(run, signal);
				if (signal?.aborted) throw new Error("cancelled");
				teamService.checkHire(name, params.description ?? "");
			}
			if (!snapshot) {
				checkForkSource(src);
				const hadRun = Boolean(src.run);
				src.control = "forking";
				src.restarting = true;
				try {
					while (src.run && !signal?.aborted) {
						await waitExit(src.run, signal);
						if (signal?.aborted) throw new Error("cancelled");
						teamService.checkHire(name, params.description ?? "");
					}
					if (signal?.aborted) throw new Error("cancelled");
					const { file, session } = openSessionOrThrow(src.cwd, src.id, src.dir);
					snapshot = { entries: session.getEntries(), leafId: session.getLeafId(), sessionFile: file };
				} finally {
					src.control = undefined;
					src.restarting = false;
					if (hadRun && !src.run) runner.finishExit(src);
				}
			}
		}

		if (signal?.aborted) throw new Error("cancelled");
		teamService.checkHire(name, params.description ?? "");
		if (delivery.isShuttingDown()) throw new Error("the session is ending; no new subagent processes start");
		if (explicitAt && !snapshot.entries.some((entry) => entry.id === explicitAt)) throw new Error(`entry ${explicitAt} is not in ${from}'s session; see subagent tree`);

		const launchArgs =
			from !== MAIN && !params.model ? makeLaunchArgs(deriveInheritedModelArgs(cwd, snapshot, sourceChoice)) : makeLaunchArgs(modelArgs);

		const { forkedFile, dirExisted } = writeForkedSession({ cwd, dir, name, from, teamId: teamLog.id(), snapshot, explicitAt, defaultAt });
		let joined: Record<string, unknown>;
		try {
			joined = teamService.hire(name, params.description ?? "", cwd, launchArgs);
		} catch (error) {
			cleanupForkedSession(forkedFile, dir, dirExisted);
			throw error;
		}
		const agent = store.register(name, cwd, dir, launchArgs, "running");
		runner.readBranch(agent);
		runner.launch(agent, { type: "prompt", message: params.message as string }, MAIN);
		return { agent, joined };
	};

	const executeTree = async (agent: AgentState, signal?: AbortSignal) => {
		if (signal?.aborted) throw new Error("cancelled");
		while (agent.run) {
			const run = agent.run;
			const response = await run.command({ type: "get_tree" }, signal);
			if (signal?.aborted) throw new Error("cancelled");
			if (response.success) return plain(formatTree(agent.id, response.data.tree as SessionTreeNode[], (response.data.leafId ?? null) as string | null));
			if (response.error !== "the run ended") throw new Error(response.error ?? "get_tree failed");
			await waitExit(run, signal);
			if (signal?.aborted) throw new Error("cancelled");
		}
		const disk = readTreeFromDisk(agent.cwd, agent.id, agent.dir);
		if (!disk) return plain(`${agent.id} has no session yet.`);
		return plain(formatTree(agent.id, disk.tree, disk.leafId));
	};

	const executeSubagent = async (params: SubagentParams, signal: AbortSignal | undefined, ctx: ExtensionContext) => {
		delivery.setParent(ctx);
		const waitMs = Math.min(params.waitMs ?? DEFAULT_WAIT_MS, MAX_WAIT_MS);
		if (params.wake !== undefined && params.action !== "compact" && params.action !== "rewind") throw new Error("wake applies to compact and rewind only");
		if (params.from !== undefined && params.action !== "run") throw new Error("from applies to run only");
		if (params.at !== undefined && params.action !== "rewind" && !(params.action === "run" && params.from !== undefined)) {
			throw new Error("at applies to rewind and run with from only");
		}
		if (params.action === "status" && !params.name) {
			if (params.waitMs !== undefined) throw new Error("status without name returns at once; to wait for any member use team wait");
			const listed = [...store.values()].filter((agent) => !teamLog.isRetired(agent.id));
			footer.markSeen(MAIN, delivery.mainMark(), listed.map((agent) => agent.id), delivery.mainContext());
			return plain(listed.length ? listed.map(headerOf).join("\n") : "No subagents.");
		}
		const waitTool = (agent: AgentState) =>
			busy(agent) && waitMs > 0 && !signal?.aborted && delivery.loud() > 0
				? Promise.resolve(undefined)
				: waits.waitParent(agent, waitMs, signal, true);
		const result = (agent: AgentState, details?: object, lead = "", finished?: string) => {
			const state = consume(agent, finished, signal);
			if (details || state.details) pi.appendEntry(SEEN_ENTRY, { ...details, ...state.details });
			return plain(lead + state.text + mainFooter(agent));
		};
		if (params.action === "run") {
			const { agent, joined } = await create(params, ctx, signal);
			return result(agent, joined, "", await waitTool(agent));
		}
		if (params.action === "tree") {
			const extra = (Object.keys(params) as (keyof SubagentParams)[]).filter((k) => k !== "action" && k !== "name" && params[k] !== undefined);
			if (extra.length) throw new Error(`tree takes only name (unexpected: ${extra.join(", ")})`);
			if (!params.name) throw new Error("tree requires name");
		}
		const agent = store.get(params.name ?? "");
		if (!agent) throw new Error(`Unknown subagent name: ${params.name}. Known: ${[...store.keys()].join(", ") || "none"}`);
		if (params.action === "tree") return executeTree(agent, signal);
		const forceKillRetired = params.action === "abort" && params.when === "now" && params.retire === true && busy(agent);
		if (params.action !== "status" && !forceKillRetired && teamLog.isRetired(agent.id)) throw new Error(`${agent.id} is retired`);
		if (params.action === "status") return result(agent, undefined, "", await waitTool(agent));
		if (agent.control) throw new Error(`${agent.id} is ${agent.control}; try again once that call returns`);
		const doneStopped = (lead: string, stopped?: { text: string; details?: object }) => {
			if (!stopped) return result(agent, undefined, lead);
			if (stopped.details) pi.appendEntry(SEEN_ENTRY, stopped.details);
			return plain(lead + stopped.text.trimEnd() + mainFooter(agent));
		};

		if (params.action === "compact") {
			const instructions = params.instructions?.trim();
			if (instructions && instructions.length > INSTRUCTIONS_CHARS) {
				throw new Error(
					`instructions are ${instructions.length} characters, over ${INSTRUCTIONS_CHARS}; put what the member must keep word for word in message: with wake: true (the default) it runs on message once compacted; with wake: false message stays in its context and it stays stopped`,
				);
			}
			const wake = params.wake ?? true;
			if (!wake && !params.message) throw new Error("compact with wake: false requires message, which the member finds in its context after the summary");
			if (agent.status === "compacting" || agent.queued || agent.resuming) throw new Error(`${agent.id} is already compacting or has a compaction queued`);
			if (agent.stopAt) throw new Error(`${agent.id} stops at its next safe point; compact it once it has stopped`);
			if (agent.rewindAt) throw new Error(`${agent.id} already has a rewind queued`);
			const request = { instructions, message: params.message || undefined, wake };
			let stopped = "";
			if (agent.status === "running") {
				if (params.when !== "now") {
					agent.queued = request;
					waits.pingMember(agent.id);
					const reads = request.message ? ", reading your message" : "";
					return plain(`${headerOf(agent)}\n\nIt compacts at ${SAFE_POINT}, then continues its run${reads}. If its run ends first, it compacts afterwards.${mainFooter(agent)}`);
				}
				agent.control = "compacting";
				try {
					const state = await stopNow(agent, signal);
					if (state === undefined) return result(agent, undefined, `${agent.id}: the call was cancelled, so it stopped without compacting.\n\n`);
					stopped = state.text;
					runner.compact(agent, request);
				} finally {
					agent.control = undefined;
				}
				return result(agent, undefined, stopped, await waitTool(agent));
			}
			runner.compact(agent, request);
			return result(agent, undefined, stopped, await waitTool(agent));
		}

		if (params.action === "rewind") {
			const at = params.at?.trim();
			if (!at) throw new Error("rewind requires at: an entry id from subagent tree");
			const wake = params.wake ?? true;
			const message = params.message || undefined;
			if (!wake && message === undefined) throw new Error("rewind with wake: false requires message, which the member finds in the rewind notice");
			if (agent.rewindAt) throw new Error(`${agent.id} already has a rewind queued`);
			const occupied = busy(agent) || Boolean(agent.queued) || Boolean(agent.launching);
			if (params.when !== "now") {
				if (agent.stopAt) throw new Error(`${agent.id} already has a stop queued`);
				if (agent.queued || agent.resuming) throw new Error(`${agent.id} already has a compaction queued; rewind with when: now stops it first`);
				if (agent.status === "compacting") throw new Error(`${agent.id} is compacting; rewind with when: now stops it first`);
			}
			agent.control = "rewinding";
			try {
				let stopped: { text: string; details?: object } | undefined;
				let leafId: string | null = null;
				let reexposed: number[] | undefined;
				let aborted = false;
				let cancelledInStop = false;
				let tookOver = false;
				let launched = false;
				let queued = false;
				try {
					if (!occupied) {
						tookOver = true;
						agent.restarting = true;
					}
					let checkedLive = false;
					while (agent.run) {
						const run = agent.run;
						const response = await run.command({ type: "get_entries" }, signal);
						if (signal?.aborted) throw new Error("cancelled");
						if (response.success) {
							const entries = (response.data?.entries ?? []) as SessionEntry[];
							if (!entries.some((e) => e.id === at)) throw new Error(`entry ${at} is not in ${agent.id}'s session; see subagent tree`);
							checkedLive = true;
							break;
						}
						if (response.error !== "the run ended") throw new Error(response.error ?? "get_entries failed");
						await waitExit(run, signal);
						if (signal?.aborted) throw new Error("cancelled");
					}
					if (!checkedLive) {
						const { session } = openSessionOrThrow(agent.cwd, agent.id, agent.dir);
						if (!session.getEntry(at)) throw new Error(`entry ${at} is not in ${agent.id}'s session; see subagent tree`);
					}
					if (params.when !== "now" && agent.status === "running") {
						agent.rewindAt = { at, message, wake };
						waits.pingMember(agent.id);
						queued = true;
					} else {
						const busyNow = busy(agent) || Boolean(agent.queued) || Boolean(agent.launching);
						tookOver = true;
						if (busyNow) {
							stopped = await stopNow(agent, signal, true);
							if (!stopped) cancelledInStop = true;
						} else {
							agent.restarting = true;
						}
						if (!cancelledInStop) {
							while (agent.run && !signal?.aborted) await waitExit(agent.run, signal);
							if (signal?.aborted) {
								aborted = true;
								agent.locked = true;
							} else {
								const { session } = openSessionOrThrow(agent.cwd, agent.id, agent.dir);
								runner.readBranch(agent);
								const before = new Set(teamLog.unreadSeqs(agent.id));
								leafId = moveTo(session, at, agent.id, rewindNotice(at, message, wake), teamLog.id());
								runner.readBranch(agent);
								reexposed = teamLog.unreadSeqs(agent.id).filter((seq) => !before.has(seq));
								agent.contextTokens = undefined;
								agent.ctxNoticed = undefined;
								agent.compactedFrom = undefined;
								if (message !== undefined && wake) {
									agent.restarting = false;
									agent.locked = false;
									runner.launch(agent, { type: "prompt", message }, MAIN);
									launched = true;
								}
							}
						}
					}
				} catch (error) {
					if (stopped) {
						if (stopped.details) pi.appendEntry(SEEN_ENTRY, stopped.details);
						const why = error instanceof Error ? error.message : String(error);
						throw new Error(`${why}\n\n${stopped.text.trimEnd()}`);
					}
					throw error;
				} finally {
					agent.restarting = false;
					if (tookOver && !cancelledInStop && !launched && !queued && !agent.run && !busy(agent) && !agent.queued && !delivery.isShuttingDown()) {
						runner.applyEffects(teamService.afterRun(agent.id, reexposed));
					}
				}
				if (queued) return plain(`${headerOf(agent)}\n\nIt rewinds to entry ${at} at ${SAFE_POINT}; its result arrives then.${mainFooter(agent)}`);
				if (cancelledInStop || aborted) return doneStopped(`${agent.id}: the call was cancelled, so it stopped without rewinding.\n\n`, stopped);
				const rewound = `${agent.id} rewound to entry ${at} (leaf ${leafId ?? "root"}).\n\n`;
				if (launched) {
					if (stopped?.details) pi.appendEntry(SEEN_ENTRY, stopped.details);
					return result(agent, undefined, rewound + (stopped?.text ?? ""), await waitTool(agent));
				}
				return doneStopped(rewound, stopped);
			} finally {
				agent.control = undefined;
			}
		}

		if (params.action === "switch") {
			const pattern = params.model?.trim() || undefined;
			const level = params.thinking?.trim() || undefined;
			if (!pattern && !level) throw new Error("switch requires model or thinking");
			const occupied = busy(agent) || Boolean(agent.queued) || Boolean(agent.rewindAt);
			const state = agent.status === "running" || agent.rewindAt ? "running" : "compacting";
			const now = occupied && params.when === "now";
			if (now && !params.message) throw new Error("switch with when: now requires message, the task the member runs on the new settings");
			if (occupied && !now && params.message) throw new Error(`${agent.id} is ${state}; with message, switch requires when: now, which stops it first`);
			if (agent.rewindAt && params.message) throw new Error(`${agent.id} already has a rewind queued`);
			const configured = modelChoice(agent.launchArgs);
			const ran = modelChoice(agent.runArgs);
			const asked = pattern ? withLevel(pattern) : undefined;
			const model = asked?.model ?? configured.model;
			const thinking = level ?? asked?.thinking ?? configured.thinking;
			const target = modelLabel({ model, thinking });
			if (target === modelLabel(configured) && (!now || target === modelLabel(ran))) {
				if (params.message) throw new Error(`${agent.id} is already set to ${target}; send it your message with team send`);
				return plain(`${agent.id} is already set to ${target}.`);
			}
			const launchArgs = [...configured.session, ...(model ? ["--model", model] : []), ...(thinking ? ["--thinking", thinking] : []), ...configured.args];
			teamService.relaunch(agent.id, launchArgs);
			agent.launchArgs = launchArgs;
			const cache =
				model !== ran.model && agent.contextTokens !== undefined
					? ` ctx ${tokens.format(agent.contextTokens)} — its next request pays full input price for that context.`
					: "";
			const was = () => modelLabel({ model: agent.model || ran.model, thinking: agent.thinking || ran.thinking });
			if (!params.message) {
				const inRun = agent.status === "running";
				agent.switchAt = inRun;
				if (inRun) waits.pingMember(agent.id);
				return plain(`${agent.id} now runs on ${target} from its next ${inRun ? "safe point" : "run"} (was ${was()}).${cache}`);
			}
			let stopped = "";
			if (now) {
				agent.control = "switching";
				try {
					const stateRes = await stopNow(agent, signal);
					if (stateRes === undefined) {
						return result(agent, undefined, `${agent.id} now runs on ${target} from its next run (was ${was()}).${cache} The call was cancelled, so it stopped without running on message.\n\n`);
					}
					stopped = stateRes.text;
					agent.locked = false;
					runner.launch(agent, { type: "prompt", message: params.message }, MAIN);
				} finally {
					agent.control = undefined;
				}
				const line = `${agent.id} now runs on ${target} (was ${was()}).${cache}\n\n`;
				return result(agent, undefined, line + stopped, await waitTool(agent));
			}
			const line = `${agent.id} now runs on ${target} (was ${was()}).${cache}\n\n`;
			agent.locked = false;
			runner.launch(agent, { type: "prompt", message: params.message }, MAIN);
			return result(agent, undefined, line + stopped, await waitTool(agent));
		}

		if (typeof params.retire !== "boolean") throw new Error("abort requires retire: true or false");
		const alreadyRetired = teamLog.isRetired(agent.id);
		if (params.retire && !alreadyRetired) teamService.retire(agent.id);
		agent.locked = true;
		const retiredText = () => {
			if (!params.retire || alreadyRetired) return "";
			const unread = teamLog.unreadSeqs(agent.id);
			const left = unread.length ? ` ${agent.id} had ${unread.length} unread message${unread.length === 1 ? "" : "s"}: ${unread.map((seq) => `#${seq}`).join(", ")}.` : "";
			return `${agent.id} is retired: it left the team; its session and final.md stay.${left}\n\n`;
		};
		if (params.when !== "now" && agent.status === "running" && agent.run && !agent.launching && agent.phase !== "starting") {
			agent.queued = null;
			agent.rewindAt = null;
			agent.stopAt = true;
			waits.pingMember(agent.id);
			return plain(`${retiredText()}${headerOf(agent)}\n\nIt stops at ${SAFE_POINT}; its result arrives then.${mainFooter(agent)}`);
		}
		await runner.halt(agent, signal);
		return result(agent, undefined, retiredText());
	};

	return { executeSubagent, consume };
}
