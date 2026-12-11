/**
 * Pure Pi SessionEntry scanners and session tree formatting.
 */
import type { SessionEntry, SessionTreeNode } from "@earendil-works/pi-coding-agent";
import { type Details, MAX_RESULT_CHARS, SEEN_ENTRY, SUBAGENT_NOTICE, SUBAGENT_RESULT, TEAM_MESSAGE, TEAM_NOTICE } from "./wire.ts";

/** The id of the latest compaction on a branch, or empty: what a team footer has shown is in context since then. */
export const compactionMark = (entries: SessionEntry[]) => entries.findLast((entry) => entry.type === "compaction")?.id ?? "";

const messageTypes = new Set([TEAM_MESSAGE, TEAM_NOTICE, SUBAGENT_RESULT, SUBAGENT_NOTICE]);

/** The details of a custom message or seen-mark entry, where the extension keeps what a branch has seen. */
export const detailsOf = (entry: SessionEntry) =>
	(entry.type === "custom_message" && messageTypes.has(entry.customType) ? entry.details : entry.type === "custom" && entry.customType === SEEN_ENTRY ? entry.data : undefined) as Details;

/** The board cursor of `entries` for `team`: the highest `board` in their details, which every digest carries. */
export const boardCursor = (entries: SessionEntry[], team: string) =>
	entries.reduce((max, entry) => {
		const details = detailsOf(entry);
		const value = details?.team === team ? details.board : undefined;
		return typeof value === "number" && value > max ? value : max;
	}, 0);

/** Seqs of `team`'s messages whose text the entries with `details` hold. */
export const seenIn = (details: Details[], team: string) => {
	const seqs = new Set<number>();
	for (const item of details) {
		if (item?.team !== team) continue;
		if (typeof item.seq === "number") seqs.add(item.seq);
		if (Array.isArray(item.covered)) for (const seq of item.covered) seqs.add(seq);
	}
	return seqs;
};

/** Ids of `team`'s notices that the entries with `details` hold. */
export const notesIn = (details: Details[], team: string) => {
	const ids = new Set<string>();
	for (const item of details) {
		if (item?.team !== team) continue;
		if (typeof item.note === "string") ids.add(item.note);
		if (Array.isArray(item.notes)) for (const id of item.notes) ids.add(id);
	}
	return ids;
};

export const oneLine = (text: string, limit: number) => {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
};

export const assistantText = (message: { content?: unknown }) =>
	Array.isArray(message.content)
		? message.content
				.filter((part: { type?: string }) => part.type === "text")
				.map((part: { text?: string }) => part.text ?? "")
				.join("")
				.trim()
		: "";

export const isShownEntry = (entry: SessionEntry) =>
	entry.type === "message" || entry.type === "custom_message" || entry.type === "compaction" || entry.type === "branch_summary";

export const entryText = (content: unknown): string => {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type?: string; text?: string } => Boolean(part && typeof part === "object" && (part as { type?: string }).type === "text"))
		.map((part) => part.text ?? "")
		.join(" ");
};

export const entrySummary = (entry: SessionEntry) => {
	if (entry.type === "message") {
		const msg = entry.message as unknown as Record<string, unknown>;
		const kind = String(msg.role);
		if (kind === "toolResult") return { kind, summary: String(msg.toolName ?? "tool") };
		if (kind === "bashExecution") return { kind, summary: oneLine(entryText(msg.content) || String(msg.command ?? ""), 100) };
		const text = oneLine(entryText(msg.content), 100);
		if (kind !== "assistant") return { kind, summary: text };
		const tools = Array.isArray(msg.content)
			? msg.content.filter((part: any) => part?.type === "toolCall" && typeof part.name === "string").map((part: any) => part.name as string)
			: [];
		return { kind, summary: [text, tools.length ? `[tools: ${tools.join(", ")}]` : ""].filter(Boolean).join(" ") };
	}
	if (entry.type === "custom_message") return { kind: `custom:${entry.customType}`, summary: oneLine(entryText(entry.content), 100) };
	if (entry.type === "compaction") return { kind: "compaction", summary: oneLine(entry.summary, 100) };
	if (entry.type === "branch_summary") return { kind: "branch summary", summary: oneLine(entry.summary, 100) };
	return { kind: entry.type, summary: "" };
};

export const formatTree = (name: string, roots: SessionTreeNode[], leafId: string | null) => {
	const head = `${name} session tree; * marks the current branch, @ the leaf. rewind and run from take an entry id as at.`;
	const byId = new Map<string, SessionEntry>();
	const dfs: SessionEntry[] = [];
	const rawStack = [...roots].reverse();
	while (rawStack.length) {
		const node = rawStack.pop()!;
		byId.set(node.entry.id, node.entry);
		if (isShownEntry(node.entry)) dfs.push(node.entry);
		for (let i = node.children.length - 1; i >= 0; i--) rawStack.push(node.children[i]);
	}
	const branchIds = new Set<string>();
	let shownLeafId: string | null = null;
	for (let id = leafId; id && !branchIds.has(id); ) {
		branchIds.add(id);
		const entry = byId.get(id);
		if (!entry) break;
		if (shownLeafId === null && isShownEntry(entry)) shownLeafId = id;
		id = entry.parentId;
	}
	const childrenOf = new Map<string | null, SessionEntry[]>();
	const nearestShown = (entry: SessionEntry) => {
		const seen = new Set([entry.id]);
		for (let parentId = entry.parentId; parentId && !seen.has(parentId); ) {
			seen.add(parentId);
			const parent = byId.get(parentId);
			if (!parent) return null;
			if (isShownEntry(parent)) return parentId;
			parentId = parent.parentId;
		}
		return null;
	};
	for (const entry of dfs) {
		const parentId = nearestShown(entry);
		const group = childrenOf.get(parentId) ?? [];
		group.push(entry);
		childrenOf.set(parentId, group);
	}
	const lines: string[] = [];
	const shownRoots = childrenOf.get(null) ?? [];
	const stack: { entry: SessionEntry; indent: string }[] = [];
	for (let i = shownRoots.length - 1; i >= 0; i--) stack.push({ entry: shownRoots[i], indent: i > 0 ? "  " : "" });
	while (stack.length) {
		const { entry, indent } = stack.pop()!;
		const marker = entry.id === shownLeafId ? "@ " : branchIds.has(entry.id) ? "* " : "  ";
		const { kind, summary } = entrySummary(entry);
		lines.push(`${marker}${indent}${entry.id} ${kind}${summary ? `: ${summary}` : ""}`);
		const kids = childrenOf.get(entry.id) ?? [];
		for (let i = kids.length - 1; i >= 0; i--) stack.push({ entry: kids[i], indent: i > 0 ? `${indent}  ` : indent });
	}
	const full = [head, ...lines].join("\n");
	if (full.length <= MAX_RESULT_CHARS) return full;
	let kept = lines.length;
	let used = head.length;
	while (kept > 0) {
		const line = lines[kept - 1];
		const omitted = kept - 1;
		const notice = omitted > 0 ? `\n… ${omitted} earlier lines omitted` : "";
		if (used + 1 + line.length + notice.length > MAX_RESULT_CHARS) break;
		used += 1 + line.length;
		kept--;
	}
	if (kept === lines.length) {
		const notice = `… ${lines.length - 1} earlier lines omitted`;
		const room = MAX_RESULT_CHARS - head.length - notice.length - 2;
		return [head, ...(lines.length > 1 ? [notice] : []), lines[lines.length - 1].slice(0, Math.max(0, room))].join("\n");
	}
	return [head, `… ${kept} earlier lines omitted`, ...lines.slice(kept)].join("\n");
};
