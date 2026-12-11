/**
 * Thin parent extension wiring: registers `subagent` and `team` tools and Pi lifecycle hooks.
 */
import { join } from "node:path";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { createAgentStore, createWaitRegistry, RETURNED, runKey, SENT } from "./agent-state.ts";
import { createCommands } from "./commands.ts";
import { createDeliveryBus } from "./delivery.ts";
import { createFooterTracker } from "./footer.ts";
import { createRunner } from "./runner.ts";
import { subagentDescription, subagentParameters, type SubagentParams, teamDescription, teamParameters } from "./schemas.ts";
import { sessionBase } from "./session-ops.ts";
import { detailsOf } from "./session-scan.ts";
import { createTeamLog } from "./team-log.ts";
import { createTeamService } from "./team-service.ts";
import { DEFAULT_WAIT_MS, type Details, MAIN, MAX_WAIT_MS, SEEN_ENTRY, SUBAGENT_RESULT } from "./wire.ts";

const text = (body: string, details?: object) => ({ content: [{ type: "text" as const, text: body }], details });

export default function setupParent(pi: ExtensionAPI) {
	const store = createAgentStore();
	const waits = createWaitRegistry();
	const teamLog = createTeamLog();
	const footer = createFooterTracker(store, teamLog);
	const delivery = createDeliveryBus(pi, teamLog, waits);
	const teamService = createTeamService(store, teamLog);
	const runner = createRunner({ pi, store, waits, teamLog, footer, delivery, teamService });
	const commands = createCommands({ pi, store, waits, teamLog, footer, delivery, teamService, runner });

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: subagentDescription(),
		parameters: subagentParameters,
		async execute(_toolCallId, params: SubagentParams, signal, _onUpdate, ctx) {
			return commands.executeSubagent(params, signal, ctx);
		},
	});

	pi.registerTool({
		name: "team",
		label: "Team",
		description: teamDescription(true),
		parameters: teamParameters,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			delivery.setParent(ctx);
			const mark = delivery.mainMark();
			const mainCtx = delivery.mainContext();
			if (params.action === "wait") {
				const ms = Math.min(params.ms ?? DEFAULT_WAIT_MS, MAX_WAIT_MS);
				const ready = ms > 0 && !signal?.aborted && delivery.loud() > 0;
				const finished = await (ready ? undefined : waits.waitParent(undefined, ms, signal, true));
				const count = delivery.loud();
				if (count) return text(`${count} message(s) for you follow this result.${footer.teamFooter(MAIN, mark, mainCtx)}`);
				if (finished) return text(`Returned early: ${finished} finished; its result is in that call's result.${footer.teamFooter(MAIN, mark, mainCtx)}`);
				return text(`No messages for you within ${ms}ms.${footer.teamFooter(MAIN, mark, mainCtx, true)}`);
			}
			if (params.action === "send") {
				const res = teamService.send(MAIN, params, mainCtx);
				runner.applyEffects(res.effects);
				footer.markSeen(MAIN, mark, res.recipients, mainCtx);
				pi.appendEntry(SEEN_ENTRY, { team: teamLog.id(), seq: res.seq });
				return text(res.text + footer.teamFooter(MAIN, mark, mainCtx));
			}
			if (params.action === "history") {
				const res = teamService.history(MAIN, params);
				if (res.covered.length) pi.appendEntry(SEEN_ENTRY, { team: teamLog.id(), covered: res.covered });
				return text(res.text);
			}
			if (params.action === "members") {
				const res = teamService.members(mainCtx);
				footer.markSeen(MAIN, mark, res.seenNames, mainCtx);
				return text(res.text);
			}
			if (params.action === "topic") return text(teamService.setTopic(MAIN, params));
			throw new Error(`unknown team action: ${params.action}`);
		},
	});

	pi.on("turn_end", (event, ctx) => delivery.onTurnEnd(event, ctx));
	pi.on("agent_before_settle", (event) => delivery.onAgentBeforeSettle(event));
	pi.on("agent_settled", (event) => delivery.onAgentSettled(event));
	pi.on("before_agent_start", () => delivery.onBeforeAgentStart());
	pi.on("agent_start", () => delivery.onAgentStart());

	pi.on("session_start", (event, ctx) => {
		delivery.setParent(ctx);
		footer.clear();
		const base = sessionBase(ctx);
		const { members, warnings } = teamService.load(base);
		if (ctx.hasUI) for (const warning of warnings) ctx.ui.notify(warning, "warning");
		for (const member of members) {
			runner.readBranch(store.register(member.name, member.cwd, join(base, "subagents", member.name), member.args, "stopped"));
		}
		const shown = ctx.sessionManager.getBranch().map(detailsOf);
		if (event.reason === "fork") runner.applyEffects(teamService.forked(shown));
		runner.applyEffects(teamService.redeliver(shown));
	});

	let summarizing: SessionEntry[] = [];
	pi.on("session_before_tree", (event) => {
		summarizing = event.preparation.entriesToSummarize;
	});
	pi.on("session_tree", (event, ctx) => {
		const summarized = event.summaryEntry ? summarizing : [];
		summarizing = [];
		footer.deleteViewer(MAIN);
		const branch = ctx.sessionManager.getBranch();
		const shown: Details[] = [...branch.map(detailsOf), ...delivery.unreceived().map((message) => message.details)];
		runner.applyEffects(teamService.redeliver(shown, summarized.map(detailsOf)));
		for (const agent of store.values()) {
			if (agent.delivered !== SENT && agent.delivered !== RETURNED) continue;
			if (shown.some((details) => details?.id === agent.id && details.run === agent.startedAt)) continue;
			agent.delivered = SENT;
			pi.sendMessage(
				{ customType: SUBAGENT_RESULT, content: `${runner.reportAgent(agent).trimEnd()}\n\n`, display: true, details: { ...runKey(agent), status: agent.status } },
				{ triggerTurn: false },
			);
		}
	});

	pi.on("session_shutdown", async () => {
		await runner.shutdownAll();
	});
}
