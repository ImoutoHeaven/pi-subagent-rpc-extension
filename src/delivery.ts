/**
 * Parent message delivery bus: pending batching at turn/settle boundaries, idle polling, and Esc suspension.
 */
import { randomUUID } from "node:crypto";
import type { BoundaryState, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compactPoint, type Context, type WaitRegistry } from "./agent-state.ts";
import { compactionMark, detailsOf } from "./session-scan.ts";
import type { TeamLog } from "./team-log.ts";

const IDLE_POLL_MS = 250;

export interface PendingMessage {
	customType: string;
	agentId: string;
	content: string;
	details: { delivery: string };
	quiet: boolean;
}

export function createDeliveryBus(pi: ExtensionAPI, teamLog: TeamLog, waits: WaitRegistry) {
	let shuttingDown = false;
	let parent: ExtensionContext | undefined;
	let suspended = false;
	let pending: PendingMessage[] = [];
	let inRun = false;
	let watch: ReturnType<typeof setTimeout> | undefined;

	const unreceived = () => {
		if (pending.length && parent) {
			const held = new Set(parent.sessionManager.getBranch().map((entry) => detailsOf(entry)?.delivery));
			pending = pending.filter((message) => !held.has(message.details.delivery));
		}
		return pending;
	};

	const loud = () => unreceived().filter((message) => !message.quiet).length;

	const digestFirst = () => {
		const digest = parent && teamLog.mainDigest(parent.sessionManager.getBranch());
		if (digest) pi.sendMessage(digest, { triggerTurn: false });
	};

	const flush = () => {
		const taken = unreceived();
		pending = [];
		const wakes = !suspended && taken.some((message) => !message.quiet);
		if (wakes) digestFirst();
		taken.forEach(({ customType, content, details }, i) => {
			pi.sendMessage({ customType, content, display: true, details }, { triggerTurn: wakes && i === taken.length - 1 });
		});
	};

	const watchIdle = () => {
		watch ??= setTimeout(() => {
			watch = undefined;
			if (shuttingDown || !pending.length) return;
			if (!inRun && parent?.isIdle()) flush();
			else watchIdle();
		}, IDLE_POLL_MS);
	};

	const notify = (customType: string, agentId: string, text: string, details: object, quiet = false) => {
		if (shuttingDown) return;
		const content = `${text.trimEnd()}\n\n`;
		const label = `subagent ${agentId}: ${customType.replace(/^subagent-/, "").replace("-", " ")}`;
		if (!parent || (!inRun && parent.isIdle())) {
			const triggers = !suspended && !quiet;
			if (triggers) digestFirst();
			pi.sendMessage({ customType, content, display: true, details }, { triggerTurn: triggers });
			if (suspended && !quiet && parent?.hasUI) parent.ui.notify(`${label} added; the main agent sees it when it runs again`, "info");
			return;
		}
		pending.push({ customType, agentId, content, details: { ...details, delivery: randomUUID() }, quiet });
		watchIdle();
		if (quiet) return;
		waits.wakeParent();
		if (parent.hasUI) parent.ui.notify(`${label} waiting for the main agent`, "info");
	};

	const atBoundary = (event: BoundaryState) => {
		const batch = unreceived();
		if (!batch.length || event.outcome === "error") return;
		const wakes = batch.some((message) => !message.quiet);
		const entries = batch.map(({ customType, content, details }) => ({ type: "custom_message" as const, customType, content, display: true, details }));
		return { entries: [...event.entries, ...entries], continue: event.continue || (wakes && event.outcome !== "aborted") };
	};

	const mainContext = (): Context => {
		const count = parent?.getContextUsage()?.tokens;
		if (!parent || count === null || count === undefined) return {};
		return { contextTokens: count, compactAt: parent.model ? compactPoint(parent.cwd, parent.model) : undefined };
	};

	const mainMark = () => (parent ? compactionMark(parent.sessionManager.getBranch()) : "");

	return {
		setParent: (ctx: ExtensionContext) => {
			parent = ctx;
		},
		getParent: () => parent,
		isShuttingDown: () => shuttingDown,
		setShuttingDown: () => {
			shuttingDown = true;
		},
		mainContext,
		mainMark,
		unreceived,
		loud,
		digestFirst,
		notify,
		flush,
		onTurnEnd(event: BoundaryState & { toolResults: unknown[] }, ctx: ExtensionContext) {
			const result = atBoundary(event);
			const digest = event.outcome === "completed" && event.toolResults.length ? teamLog.mainDigest(ctx.sessionManager.getBranch()) : undefined;
			return digest ? { ...result, entries: [...(result?.entries ?? event.entries), digest] } : result;
		},
		onAgentBeforeSettle: atBoundary,
		onAgentSettled(event: { aborted?: boolean }) {
			inRun = false;
			if (event.aborted) suspended = true;
			flush();
		},
		onBeforeAgentStart: digestFirst,
		onAgentStart() {
			inRun = true;
			suspended = false;
		},
	};
}

export type DeliveryBus = ReturnType<typeof createDeliveryBus>;
