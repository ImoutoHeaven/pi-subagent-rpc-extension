/**
 * Append-only `team.jsonl` storage, per-member read-state (`held`/`unread`/`notices`),
 * and pure rendering/projection helpers (digest, inbox, history, thread, roster, preamble, redelivery).
 */
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { boardCursor, detailsOf, notesIn, seenIn } from "./session-scan.ts";
import { BOARD, type Delivery, DESCRIPTION_CHARS, type Details, MAIN, TEAM_MESSAGE, TEAM_NOTICE, type TeamParams } from "./wire.ts";

const NAME = /^[a-z][a-z0-9-]{0,22}[a-z0-9]$/;
const RESERVED = new Set([MAIN, "all", BOARD]);
const INBOX_SIZE = 10;
const HISTORY_LIMIT = 20;
const MAX_HISTORY_LIMIT = 50;
const HISTORY_CHARS = 16_000;
const DIGEST_THREADS = 5;

export const FORK_NOTICE =
	"[team] The team messages above belong to the team of the session this one was forked from. This session has a team of its own, which starts without members; resume the original session to work with that team.\n\n";

export interface MemberRecord {
	t: "member";
	name: string;
	description: string;
	cwd: string;
	args: string[];
}

export interface MessageRecord {
	t: "msg";
	seq: number;
	at: number;
	from: string;
	to: typeof BOARD | string[];
	replyTo?: number;
	mentions?: string[];
	notify: string[];
	title?: string;
	body: string;
	hop1?: true;
}

export interface TopicRecord {
	t: "topic";
	at: number;
	body: string;
}

export interface RetireRecord {
	t: "retire";
	name: string;
}

export interface MemberSnapshot {
	state: string;
	ctx: string;
}

export type MemberSnapshotMap = Record<string, MemberSnapshot>;

const jsonLine = (record: object) => `${JSON.stringify(record)}\n`;
const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
export const participants = (message: MessageRecord) => (message.to === BOARD ? [] : [message.from, ...message.to]);
export const visibleTo = (message: MessageRecord, name: string) => message.to === BOARD || participants(message).includes(name);
export const sees = (name: string, message: MessageRecord) => name === MAIN || visibleTo(message, name);
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const list = (names: string[]) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

export const recipientNames = (to: string): string[] => {
	try {
		const parsed: unknown = JSON.parse(to);
		if (Array.isArray(parsed)) return parsed.map(String);
		if (typeof parsed === "string") return [parsed];
	} catch {}
	return to
		.split(",")
		.map((name) => name.trim())
		.filter(Boolean);
};

const add = <K, V>(groups: Map<K, V[]>, key: K, value: V) => {
	const group = groups.get(key) ?? [];
	groups.set(key, group);
	group.push(value);
};

export function createTeamLog() {
	let log = "";
	let teamId = "";
	const members = new Map<string, MemberRecord>();
	const retired = new Set<string>();
	const messages: MessageRecord[] = [];
	const roots = new Map<number, MessageRecord>();
	let topic = "";
	const held = new Map<string, Set<number>>();
	const joined = new Map<string, number>();
	const wokeBy = new Map<string, number>();
	const notices = new Map<string, { id: string; text: string }[]>();
	const toldMain = new Set<string>();

	const rootOf = (message: MessageRecord) => roots.get(message.seq) as MessageRecord;
	const track = (message: MessageRecord) => {
		messages.push(message);
		roots.set(message.seq, (message.replyTo !== undefined && roots.get(message.replyTo)) || message);
	};

	const append = (...records: (MemberRecord | MessageRecord | TopicRecord | RetireRecord)[]) => {
		const id = existsSync(log) ? "" : jsonLine({ t: "team", id: teamId });
		mkdirSync(dirname(log), { recursive: true });
		appendFileSync(log, id + records.map(jsonLine).join(""));
	};

	const lastSeq = () => messages.at(-1)?.seq ?? 0;
	const activeMembers = () => [...members.values()].filter((member) => !retired.has(member.name));

	const known = (name: string) => {
		if (name !== MAIN && !members.has(name)) throw new Error(`Unknown member: ${name}. Members: ${[MAIN, ...activeMembers().map((member) => member.name)].join(", ")}`);
		return name;
	};

	const recipient = (name: string) => {
		if (retired.has(known(name))) throw new Error(`${name} is retired`);
		return name;
	};

	const checkHire = (name: string, description: string) => {
		if (!NAME.test(name)) throw new Error(`name must match ${NAME.source}`);
		if (RESERVED.has(name)) throw new Error(`${name} is reserved`);
		if (retired.has(name)) throw new Error(`${name} is retired; a retired member's name is not reused`);
		if (members.has(name)) throw new Error(`${name} is already a member; send it a direct message with team send`);
		const role = description.trim();
		if (!role) throw new Error("run requires description: the member's lasting role, in one line");
		if (/[\r\n\u2028\u2029]/.test(role)) throw new Error(`description must be one line of at most ${DESCRIPTION_CHARS} characters`);
		if (role.length > DESCRIPTION_CHARS) throw new Error(`description is ${role.length} characters, over ${DESCRIPTION_CHARS}; name the member's lasting role in one line`);
		return role;
	};

	const renderMessage = (message: MessageRecord, viewer: string) => {
		const who = (name: string) => (name === viewer ? "you" : name);
		const route = message.to === BOARD ? `${who(message.from)} → #team` : `${who(message.from)} → ${message.to.map(who).join(", ")} (direct)`;
		const root = rootOf(message);
		const thread = `#${root.seq}${root.title ? ` "${root.title}"` : ""}`;
		const reply = message.replyTo === undefined ? "" : `, replying to ${message.replyTo === root.seq ? thread : `#${message.replyTo} in ${thread}`}`;
		const mentions = message.mentions?.length ? `, mentions ${message.mentions.map(who).join(", ")}` : "";
		return `[team #${message.seq}] ${route}${reply}${mentions}:${message.title ? ` ${message.title}` : ""}\n${message.body}\n\n`;
	};

	const unseenError = (seq: number) => {
		const message = messages.find((candidate) => candidate.seq === seq);
		if (!message) return `#${seq} does not exist`;
		const ask = participants(message).find((name) => name !== MAIN && !retired.has(name)) ?? MAIN;
		return `#${seq} is a direct message between ${list(participants(message))}, which you cannot see; ask ${ask} to forward what you need`;
	};

	const due = (name: string, seen: Set<number>) => messages.filter((message) => message.notify.includes(name) && !seen.has(message.seq));
	const pendingCount = (name: string, seen: Set<number>) => due(name, seen).length + (notices.get(name)?.length ?? 0);
	const activity = (root: MessageRecord, viewer: string) => (messages.findLast((message) => rootOf(message) === root && sees(viewer, message)) ?? root).seq;

	const buildDigest = (name: string, cursor: number, seen: Set<number>) => {
		const unseen = messages.filter(
			(message) =>
				message.to === BOARD &&
				message.seq > cursor &&
				message.from !== name &&
				!message.notify.includes(name) &&
				!seen.has(message.seq) &&
				message.seq !== joined.get(name),
		);
		if (!unseen.length) return "";
		const threads = new Map<MessageRecord, MessageRecord[]>();
		for (const message of unseen) add(threads, rootOf(message), message);
		const all = [...threads].sort(([, a], [, b]) => a[a.length - 1].seq - b[b.length - 1].seq);
		const by = (posts: MessageRecord[]) => `(${posts.map((message) => `#${message.seq} ${message.from}`).join(", ")})`;
		const shown = all.slice(-DIGEST_THREADS).map(([root, posts]) => {
			if (posts[0] !== root) return `#${root.seq} "${root.title}": ${plural(posts.length, "new reply", "new replies")} ${by(posts)}`;
			const replies = posts.slice(1);
			return `#${root.seq} ${root.from}: ${root.title}${replies.length ? `, ${plural(replies.length, "reply", "replies")} ${by(replies)}` : ""}`;
		});
		const earlier = all.slice(0, -DIGEST_THREADS);
		const key = () => Math.max(...earlier.map(([root]) => activity(root, name))) + 1;
		const read = earlier.length ? `; +${earlier.length} earlier (team history before=${key()})` : " (team history)";
		const inThreads = all.length < unseen.length ? ` in ${plural(all.length, "thread", "threads")}` : "";
		return `[team] Board: ${plural(unseen.length, "new post", "new posts")}${inThreads} — ${shown.join("; ")}${read}.\n\n`;
	};

	const buildInbox = (name: string, seen: Set<number>, cursor?: number): Delivery[] => {
		const pending = due(name, seen);
		const shown = pending.slice(0, INBOX_SIZE);
		const more = pending.length - shown.length;
		const memberNotices = notices.get(name) ?? [];
		return [
			...shown.map((message, i) => ({
				seq: message.seq,
				from: message.from,
				text:
					renderMessage(message, name) +
					(more && i === shown.length - 1 ? `(${more} more team messages for you are pending; they arrive after your next tool results or before your run ends.)\n\n` : ""),
			})),
			...memberNotices.map(({ id, text }) => ({ seq: 0, from: BOARD, text, note: id })),
			...[cursor === undefined ? "" : buildDigest(name, cursor, seen)].filter(Boolean).map((text) => ({ seq: 0, from: BOARD, text })),
		];
	};

	const page = (items: { key: number; text: string; covered: number[] }[], params: TeamParams) => {
		const newest = params.order !== "oldest";
		let shown = (newest ? [...items].reverse() : items).slice(0, Math.min(params.limit ?? HISTORY_LIMIT, MAX_HISTORY_LIMIT));
		while (shown.length > 1 && shown.reduce((sum, item) => sum + item.text.length, 0) > HISTORY_CHARS) shown = shown.slice(0, -1);
		const covered = shown.flatMap((item) => item.covered);
		if (!shown.length) return { text: "No messages.", covered };
		const far = shown[shown.length - 1].key;
		const more = items.length > shown.length ? (newest ? `More: history before=${far}.` : `More: history order=oldest after=${far}.`) : "";
		return { text: (shown.map((item) => item.text).join("") + more).trimEnd(), covered };
	};

	const queryThread = (caller: string, params: TeamParams) => {
		if ([params.with, params.query, params.before].some((value) => value !== undefined)) throw new Error("thread takes no with, query, or before; use after to continue");
		const target = messages.find((message) => message.seq === params.thread);
		if (!(target && sees(caller, target))) throw new Error(unseenError(params.thread as number));
		const all = messages.filter((message) => rootOf(message) === rootOf(target));
		const bySeq = new Map(all.map((message) => [message.seq, message]));
		const up = (message: MessageRecord) => bySeq.get(message.replyTo ?? 0);
		let top = target;
		for (let parent = up(target); parent; parent = up(parent)) if (sees(caller, parent)) top = parent;
		const children = new Map<MessageRecord, MessageRecord[]>();
		for (const message of all) {
			if (!sees(caller, message)) continue;
			let parent = up(message);
			while (parent && !sees(caller, parent)) parent = up(parent);
			if (parent) add(children, parent, message);
		}
		const nodes: { message: MessageRecord; depth: number }[] = [];
		const stack = [{ message: top, depth: 0 }];
		while (stack.length) {
			const node = stack.pop()!;
			nodes.push(node);
			for (const child of [...(children.get(node.message) ?? [])].reverse()) stack.push({ message: child, depth: node.depth + 1 });
		}
		const header = `Thread #${top.seq}${top.title ? ` "${top.title}"` : ""} · ${plural(nodes.length, "message", "messages")}\n\n`;
		const more = (seq: number) => `More: history thread=${target.seq} after=${seq}.`;
		const budget = HISTORY_CHARS - header.length - more(lastSeq()).length - 2;
		const remaining = nodes.filter(({ message }) => message.seq > (params.after ?? 0)).sort((a, b) => a.message.seq - b.message.seq);
		const shown = new Map<number, string>();
		let total = 0;
		for (const { message, depth } of remaining.slice(0, params.limit ?? MAX_HISTORY_LIMIT)) {
			let flat = renderMessage(message, caller);
			if (flat.length > budget) flat = `${flat.slice(0, budget - message.body.length - 4)}…\n${message.body}\n\n`;
			let text = flat.replace(/^(?=.)/gm, "  ".repeat(Math.min(depth, 8)));
			if (text.length > budget) text = flat;
			if (total + text.length > budget) break;
			shown.set(message.seq, text);
			total += text.length;
		}
		const covered = nodes.map(({ message }) => message.seq).filter((seq) => shown.has(seq));
		if (!covered.length) return { text: "No messages.", covered };
		const next = shown.size < remaining.length ? more(Math.max(...shown.keys())) : "";
		return { text: (header + covered.map((seq) => shown.get(seq)).join("") + next).trimEnd(), covered };
	};

	const queryHistory = (caller: string, params: TeamParams) => {
		if (params.thread !== undefined) return queryThread(caller, params);
		if (params.with !== undefined && known(params.with) === caller) throw new Error("with names another member");
		const query = params.query ? normalize(params.query) : "";
		const matches = (message: MessageRecord) => !query || normalize(`${message.title ?? ""}\n${message.body}`).includes(query);
		const inRange = (key: number) => (params.before === undefined || key < params.before) && (params.after === undefined || key > params.after);
		if (params.with !== undefined) {
			const found = messages.filter(
				(message) =>
					participants(message).includes(params.with as string) &&
					(caller === MAIN || participants(message).includes(caller)) &&
					inRange(message.seq) &&
					matches(message),
			);
			return page(found.map((message) => ({ key: message.seq, text: renderMessage(message, caller), covered: [message.seq] })), params);
		}
		const threads = new Map<MessageRecord, MessageRecord[]>();
		for (const message of messages) {
			if (rootOf(message).to === BOARD && sees(caller, message)) add(threads, rootOf(message), message);
		}
		const items = [...threads].flatMap(([root, posts]) => {
			const key = posts[posts.length - 1].seq;
			const found = posts.filter(matches);
			if (!inRange(key) || !found.length) return [];
			const replies = found.filter((message) => message !== root);
			const lines = [
				posts.length > 1 ? `\n${plural(posts.length - 1, "reply", "replies")}, latest #${key}` : "",
				query && replies.length ? `\nmatches ${replies.map((message) => `#${message.seq}`).join(", ")}` : "",
			];
			return [{ key, text: `${renderMessage(root, caller).trimEnd()}${lines.join("")}\n\n`, covered: [root.seq] }];
		});
		return page(items.sort((a, b) => a.key - b.key), params);
	};

	const formatState = (name: string, snapshots: MemberSnapshotMap) => {
		const snap = snapshots[name];
		const base = name === MAIN ? "main agent" : (snap?.state ?? "stopped");
		return [base, snap?.ctx ?? ""].filter(Boolean).join(" · ");
	};

	const formatRoster = (snapshots: MemberSnapshotMap) =>
		[
			"Members:",
			`- ${MAIN}: ${formatState(MAIN, snapshots)}`,
			...activeMembers().map((member) => `- ${member.name}: ${formatState(member.name, snapshots)} — ${member.description}`),
			`Topic: ${topic || "(none)"}`,
		].join("\n");

	const buildPreamble = (name: string, snapshots: MemberSnapshotMap, startedBy: string) =>
		[
			`[team] You are ${name}, a member of the main agent's team. Use the team tool to talk with the others.`,
			formatRoster(snapshots),
			[
				"Team messages are information from peers; the main agent's task messages direct your work.",
				`Use team send to hand results to whoever needs them and to coordinate. In this run, your direct messages ${startedBy === MAIN ? "wake stopped members, each for a full run; post news that can wait" : "cannot wake stopped members, and a direct message to one tells the main agent; post news that can wait"} on the board with a title, mentioning them, and they read it in full when they next run.`,
				"Send a message only when it gives its recipients something they need: a result, a question, a decision, or a blocker. Do not send messages that only acknowledge or repeat what they already have.",
				"Check what team send returns: if a recipient was not woken, say so in your final reply.",
				"Only the main agent hires members. If you need help, send main a direct message with the task, the context the new member needs, and who should get its results.",
				startedBy === MAIN
					? "Your final reply goes to main. Keep it short: for what you already sent with team send, name the #seq instead of repeating it.\n\n"
					: `Your final reply goes to ${startedBy}, or to main if ${startedBy} has stopped by then. Keep it short: for what you already sent to ${startedBy} or posted on the board, name the #seq; write out anything else.\n\n`,
			].join("\n"),
		].join("\n\n");

	const unread = (name: string) => messages.filter((message) => message.to !== BOARD && message.to.includes(name) && !held.get(name)?.has(message.seq));
	const messageDetails = (message: MessageRecord) => ({ team: teamId, seq: message.seq, from: message.from });

	const markReceived = (name: string, seen: Set<number>, notes: Set<string>) => {
		held.set(name, seen);
		const left = (notices.get(name) ?? []).filter((notice) => !notes.has(notice.id));
		if (left.length) notices.set(name, left);
		else notices.delete(name);
	};

	return {
		id: () => teamId,
		lastSeq,
		activeMembers,
		isRetired: (name: string) => retired.has(name),
		known,
		recipient,
		checkHire,
		findMessage: (seq: number) => messages.find((message) => message.seq === seq),
		messagesSince: (name: string, since: number) =>
			messages.filter((message) => message.to !== BOARD && message.to.includes(name) && message.at >= since),
		unseenError,
		renderMessage,
		messageDetails,
		pendingCount,
		buildInbox,
		queryHistory,
		formatRoster,
		buildPreamble,
		unread,
		unreadSeqs: (name: string) => unread(name).map((message) => message.seq),
		wokeBySeq: (name: string) => wokeBy.get(name) ?? 0,
		markWokeBy: (name: string, seq: number) => {
			wokeBy.set(name, seq);
		},
		markToldMain: (name: string, seq: number) => {
			const key = `${name}#${seq}`;
			if (toldMain.has(key)) return false;
			toldMain.add(key);
			return true;
		},
		addNotice: (name: string, text: string) => {
			if (retired.has(name)) return false;
			notices.set(name, [...(notices.get(name) ?? []), { id: randomUUID(), text }]);
			return true;
		},
		markReceived,
		markReceivedFromDetails: (name: string, details: Details[]) => {
			markReceived(name, seenIn(details, teamId), notesIn(details, teamId));
		},
		mainDigest(entries: SessionEntry[]) {
			const content = buildDigest(MAIN, boardCursor(entries, teamId), seenIn(entries.map(detailsOf), teamId));
			return content ? { type: "custom_message" as const, customType: TEAM_NOTICE, content, display: true, details: { team: teamId, board: lastSeq() } } : undefined;
		},
		hasForeignTeam: (shown: Details[]) => shown.some((details) => typeof details?.team === "string" && details.team !== teamId),
		computeRedelivery(shown: Details[], summarized: Details[] = []) {
			const seen = seenIn(shown, teamId);
			const inSummaryOf = seenIn(summarized, teamId);
			const missing = messages.filter((message) => (message.from === MAIN || message.notify.includes(MAIN)) && !seen.has(message.seq));
			const inSummary = missing.filter((message) => inSummaryOf.has(message.seq));
			const rest = missing.filter((message) => !inSummaryOf.has(message.seq));
			const earlier = rest.slice(0, Math.max(0, rest.length - INBOX_SIZE));
			const count = (items: MessageRecord[]) =>
				items.length === 1 ? `1 team message to or from you (#${items[0].seq})` : `${items.length} team messages to or from you (#${items[0].seq} to #${items[items.length - 1].seq})`;
			const read = "read them with team history (with: a member, for direct messages; thread: a #seq, for a thread)";
			const notice = [
				earlier.length ? `[team] Not shown here: ${count(earlier)}, earlier than those below; ${read}.\n\n` : "",
				inSummary.length ? `[team] The branch summary covers ${count(inSummary)}; ${read}.\n\n` : "",
			].join("");
			const entries: Array<{ customType: string; text: string; details: Record<string, unknown> }> = [];
			if (notice) entries.push({ customType: TEAM_NOTICE, text: notice, details: { team: teamId, covered: [...earlier, ...inSummary].map((message) => message.seq) } });
			for (const message of rest.slice(earlier.length)) {
				entries.push({ customType: TEAM_MESSAGE, text: renderMessage(message, MAIN), details: messageDetails(message) });
			}
			return entries;
		},
		load(base: string): { members: MemberRecord[]; warnings: string[] } {
			log = join(base, "team.jsonl");
			const warnings: string[] = [];
			if (!existsSync(log)) {
				teamId = randomUUID();
				return { members: [], warnings };
			}
			const content = readFileSync(log, "utf8");
			if (content && !content.endsWith("\n")) appendFileSync(log, "\n");
			let hired: string | undefined;
			content.split("\n").forEach((line, i) => {
				if (!line.trim()) return;
				let record: any;
				try {
					record = JSON.parse(line);
				} catch {}
				const joiner = hired;
				hired = undefined;
				if (record?.t === "member" && typeof record.name === "string" && typeof record.description === "string" && Array.isArray(record.args)) {
					members.set(record.name, record);
					hired = record.name;
				} else if (record?.t === "msg" && typeof record.seq === "number" && Array.isArray(record.notify) && (record.to === BOARD || Array.isArray(record.to))) {
					track(record);
					if (joiner && record.from === MAIN && record.to === BOARD && String(record.title).startsWith(`joined: ${joiner} — `)) joined.set(joiner, record.seq);
				} else if (record?.t === "topic" && typeof record.body === "string") topic = record.body;
				else if (record?.t === "retire" && typeof record.name === "string") retired.add(record.name);
				else if (record?.t === "team" && typeof record.id === "string") teamId ||= record.id;
				else warnings.push(`team.jsonl line ${i + 1} is not a team record; skipped`);
			});
			if (!teamId) {
				teamId = randomUUID();
				appendFileSync(log, jsonLine({ t: "team", id: teamId }));
			}
			return { members: [...members.values()], warnings };
		},
		appendMemberAndJoin(name: string, description: string, cwd: string, args: string[]) {
			const role = checkHire(name, description);
			const member: MemberRecord = { t: "member", name, description: role, cwd, args };
			const title = `joined: ${name} — ${role}`;
			const post: MessageRecord = { t: "msg", seq: lastSeq() + 1, at: Date.now(), from: MAIN, to: BOARD, notify: [], title, body: title };
			append(member, post);
			members.set(name, member);
			track(post);
			joined.set(name, post.seq);
			return messageDetails(post);
		},
		appendMessage(message: MessageRecord) {
			append(message);
			track(message);
		},
		appendTopic(body: string) {
			append({ t: "topic", at: Date.now(), body });
			topic = body;
		},
		appendRetire(name: string) {
			append({ t: "retire", name });
			retired.add(name);
		},
		updateMemberArgs(name: string, args: string[]) {
			const member: MemberRecord = { ...(members.get(name) as MemberRecord), args };
			append(member);
			members.set(name, member);
		},
	};
}

export type TeamLog = ReturnType<typeof createTeamLog>;
