/**
 * Inside a subagent: the team tool and inbox pulls at safe points, both answered by the parent.
 * There is no subagent tool here, which keeps delegation one level deep.
 */
import type { BoundaryState, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { teamDescription, teamParameters } from "./schemas.ts";
import { boardCursor, compactionMark, detailsOf, notesIn, seenIn } from "./session-scan.ts";
import { DEFAULT_WAIT_MS, type Delivery, MAX_WAIT_MS, type Reply, type Request, SEEN_ENTRY, TAG, TEAM_MESSAGE } from "./wire.ts";

const REQUEST_TIMEOUT_MS = 10_000;
/** How much longer than the wait itself a `wait` request may take. */
const WAIT_SLACK_MS = 5_000;

async function ask(ctx: ExtensionContext, request: Request, signal?: AbortSignal, timeout = REQUEST_TIMEOUT_MS) {
	const value = await ctx.ui.input(TAG, JSON.stringify(request), { signal, timeout });
	if (value === undefined) throw new Error("the main agent did not answer");
	const reply = JSON.parse(value) as Reply;
	if ("error" in reply) throw new Error(reply.error);
	return reply;
}

const text = (body: string, details?: object) => ({ content: [{ type: "text" as const, text: body }], details });
const dropCompactions = (entries: BoundaryState["entries"]) => ({ entries: entries.filter((entry) => entry.type !== "compaction"), continue: false });

export default function setupChild(pi: ExtensionAPI) {
	let teamId = "";
	const held = (ctx: ExtensionContext) => {
		const details = ctx.sessionManager.getBranch().map(detailsOf);
		return { seen: [...seenIn(details, teamId)], notes: [...notesIn(details, teamId)] };
	};

	const pull = async (ctx: ExtensionContext, digest = false, boundary?: "turn" | "settle", continuing?: "boundary" | "queued") => {
		const board = digest ? { board: boardCursor(ctx.sessionManager.getBranch(), teamId) } : {};
		const { messages = [], board: cursor, stop, suppressBoundary } = await ask(
			ctx,
			{ op: "inbox", ...held(ctx), ...board, ...(boundary ? { boundary } : {}), ...(continuing !== undefined ? { continuing } : {}) },
			ctx.signal,
		);
		return { messages, cursor, stop, suppressBoundary };
	};

	const drafts = (messages: Delivery[], cursor?: number) =>
		messages.map((message, i) => ({
			type: "custom_message" as const,
			customType: TEAM_MESSAGE,
			content: message.text,
			display: true,
			details: {
				team: teamId,
				seq: message.seq,
				from: message.from,
				...(message.note ? { note: message.note } : {}),
				...(cursor !== undefined && i === messages.length - 1 ? { board: cursor } : {}),
			},
		}));

	pi.registerTool({
		name: "team",
		label: "Team",
		description: teamDescription(false),
		parameters: teamParameters,
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			if (params.action === "wait") {
				const ms = Math.min(params.ms ?? DEFAULT_WAIT_MS, MAX_WAIT_MS);
				const mark = compactionMark(ctx.sessionManager.getBranch());
				return text((await ask(ctx, { op: "wait", ...held(ctx), ms, mark }, signal, ms + WAIT_SLACK_MS)).text ?? "");
			}
			const reply = await ask(ctx, { op: "team", ...params, mark: compactionMark(ctx.sessionManager.getBranch()) }, signal);
			if (reply.covered?.length) pi.appendEntry(SEEN_ENTRY, { team: teamId, covered: reply.covered });
			return text(reply.text ?? "");
		},
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		const { team: id = "", preamble = "" } = await ask(ctx, { op: "start" }, ctx.signal);
		teamId = id;
		const { messages, cursor } = await pull(ctx, true);
		const covered = messages.flatMap((m) => (m.seq ? [m.seq] : []));
		const notes = messages.flatMap((m) => (m.note ? [m.note] : []));
		return {
			message: { customType: TEAM_MESSAGE, content: [preamble, ...messages.map((m) => m.text)].join(""), display: true, details: { team: teamId, covered, notes, board: cursor } },
		};
	});

	pi.on("turn_end", async (event, ctx) => {
		if (ctx.signal?.aborted) return dropCompactions(event.entries);
		if (event.outcome !== "completed") return;
		const hasTools = event.toolResults.length > 0;
		const continuing = hasTools ? undefined : ctx.hasPendingMessages() ? "queued" : event.continue ? "boundary" : undefined;
		const hasCompaction = event.entries.some((entry) => entry.type === "compaction");
		if (!hasTools && !continuing && !hasCompaction) return;
		let pulled;
		try {
			pulled = await pull(ctx, hasTools, hasTools ? "turn" : "settle", continuing);
		} catch (error) {
			if (ctx.signal?.aborted) return dropCompactions(event.entries);
			throw error;
		}
		const { messages, cursor, stop, suppressBoundary } = pulled;
		if (stop) {
			ctx.abort();
			return dropCompactions(event.entries);
		}
		if (suppressBoundary) return dropCompactions(event.entries);
		if ((hasTools || continuing) && messages.length) return { entries: [...event.entries, ...drafts(messages, cursor)] };
	});

	pi.on("session_compact", async (event, ctx) => {
		if (event.reason !== "manual") return;
		const { text: message, keep } = await ask(ctx, { op: "compacted" });
		if (message === undefined) return;
		const content = `[team] main → you (direct), written after the compaction for your next run:\n${message}\n\n`;
		pi.sendMessage({ customType: TEAM_MESSAGE, content, display: true, details: { from: "main", keep } }, { triggerTurn: false });
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (ctx.signal?.aborted) return dropCompactions(event.entries);
		if (event.outcome !== "completed") return;
		const continuing = ctx.hasPendingMessages() ? "queued" : event.continue ? "boundary" : undefined;
		let pulled;
		try {
			pulled = await pull(ctx, false, "settle", continuing);
		} catch (error) {
			if (ctx.signal?.aborted) return dropCompactions(event.entries);
			throw error;
		}
		const { messages, stop, suppressBoundary } = pulled;
		if (stop) {
			ctx.abort();
			return dropCompactions(event.entries);
		}
		if (suppressBoundary) return dropCompactions(event.entries);
		if (messages.length) return { entries: [...event.entries, ...drafts(messages)], continue: true };
	});
}
