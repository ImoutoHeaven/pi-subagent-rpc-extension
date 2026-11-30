/**
 * Team domain service: message routing, hop-1 & abort-lock rules, replies, history, and session redelivery.
 * Returns pure domain results plus declarative TeamEffects instead of invoking host callbacks.
 */
import { type AgentStore, type Context, ctxText, isRunningMember, stateLabel } from "./agent-state.ts";
import { FORK_NOTICE, type MemberSnapshotMap, type MessageRecord, recipientNames, type TeamLog, visibleTo } from "./team-log.ts";
import { BOARD, BODY_CHARS, type Details, MAIN, TEAM_MESSAGE, TEAM_NOTICE, type TeamParams, TITLE_CHARS, TOPIC_CHARS } from "./wire.ts";

export interface TeamEffects {
	unlocks: string[];
	wakes: Array<{ member: string; by: string }>;
	mainNotices: Array<{ customType: string; agentId: string; text: string; details: Record<string, unknown>; quiet: boolean }>;
	directBranchEntries: Array<{ customType: string; text: string; details: Record<string, unknown> }>;
	waitSignals: Array<{ target: string | "main" }>;
}

export const emptyEffects = (): TeamEffects => ({
	unlocks: [],
	wakes: [],
	mainNotices: [],
	directBranchEntries: [],
	waitSignals: [],
});

type Block = "hop" | "abort";

export function createTeamService(store: AgentStore, teamLog: TeamLog) {
	const ctxOf = (name: string, mainCtx: Context) =>
		ctxText(name === MAIN ? mainCtx : (store.get(name) ?? {})).replace(/^ · /, "");

	const startedByOf = (name: string) => store.get(name)?.startedBy ?? MAIN;

	const snapshots = (mainCtx: Context): MemberSnapshotMap => {
		const map: MemberSnapshotMap = { [MAIN]: { state: "main agent", ctx: ctxOf(MAIN, mainCtx) } };
		for (const member of teamLog.activeMembers()) {
			map[member.name] = { state: stateLabel(store.get(member.name)), ctx: ctxOf(member.name, mainCtx) };
		}
		return map;
	};

	const tellMain = (message: MessageRecord, name: string, block: Block, effects: TeamEffects) => {
		if (!teamLog.markToldMain(name, message.seq)) return;
		const why = block === "hop" ? `${name} is stopped, and ${message.from}'s run cannot wake it` : `you stopped ${name} with abort, so ${message.from}'s message cannot wake it`;
		effects.mainNotices.push({
			customType: TEAM_NOTICE,
			agentId: BOARD,
			text: `[team] #${message.seq} ${message.from} → ${name} is waiting in ${name}'s inbox: ${why}. If and when you think ${name} should run, send it a short direct message: that wakes it, and it reads #${message.seq} itself, so you need not repeat it.`,
			details: { team: teamLog.id() },
			quiet: false,
		});
	};

	const route = (message: MessageRecord, name: string, effects: TeamEffects) => {
		if (name === MAIN) return "";
		const agent = store.get(name);
		if (isRunningMember(agent)) {
			if (message.from === MAIN && message.to !== BOARD) effects.unlocks.push(name);
			return "running";
		}
		const compacting = stateLabel(agent) === "compacting";
		if (message.to === BOARD) return `${compacting ? "compacting" : "stopped"}; board posts do not wake`;
		if (compacting) {
			if (message.from === MAIN) effects.unlocks.push(name);
			return "compacting; reads it afterwards";
		}
		const block: Block | undefined = message.hop1 ? "hop" : message.from !== MAIN && Boolean(agent?.locked) ? "abort" : undefined;
		if (!block) {
			teamLog.markWokeBy(name, message.seq);
			effects.wakes.push({ member: name, by: message.from });
			return "woken";
		}
		tellMain(message, name, block, effects);
		const why = block === "hop" ? `your run was started by ${startedByOf(message.from)}'s message, so it cannot start others` : "the main agent stopped it";
		return `stopped, not woken: ${why}; the main agent was told`;
	};

	const send = (from: string, params: TeamParams, mainCtx: Context) => {
		const body = params.body?.trim() ?? "";
		if (!body) throw new Error("send requires body");
		if (body.length > BODY_CHARS) throw new Error(`body is ${body.length} characters, over ${BODY_CHARS}; put the content in a file in the shared working tree and send its path`);
		if (params.replyTo !== undefined && params.title !== undefined) throw new Error("title names a thread; a reply has only a body");
		let to = typeof params.to === "string" ? recipientNames(params.to) : params.to;
		let notify: string[];
		let title: string | undefined;
		if (to) {
			if (!to.length) throw new Error("to names at least one recipient");
			for (const [i, name] of to.entries()) {
				if (teamLog.recipient(name) === from) throw new Error("you cannot send a message to yourself");
				if (to.indexOf(name) !== i) throw new Error(`to names ${name} twice`);
			}
			if (params.mentions?.length) throw new Error("mentions apply to board posts; a direct message notifies its recipients");
			if (params.title !== undefined) throw new Error("title applies to board posts; a direct message has only a body");
			notify = [...to];
		} else {
			title = params.replyTo === undefined ? (params.title?.trim() ?? "") : undefined;
			if (title === "") throw new Error(`a board post requires title: one line of at most ${TITLE_CHARS} characters`);
			if (title && /[\r\n\u2028\u2029]/.test(title)) throw new Error(`title must be one line of at most ${TITLE_CHARS} characters`);
			if (title && title.length > TITLE_CHARS) throw new Error(`title is ${title.length} characters, over ${TITLE_CHARS}; put the details in the body`);
			notify = (params.mentions ?? []).filter((name) => name !== "all").map(teamLog.recipient);
			if (params.mentions?.includes("all")) {
				if (from !== MAIN) throw new Error("only the main agent can mention all");
				notify = teamLog.activeMembers().map((member) => member.name);
			}
		}
		if (params.replyTo !== undefined) {
			const target = teamLog.findMessage(params.replyTo);
			if (!(target && visibleTo(target, from))) throw new Error(teamLog.unseenError(params.replyTo));
			if (!to && target.to !== BOARD) throw new Error(`#${params.replyTo} is a direct message; a board post replies only to a board post, so answer it with to`);
			if (!teamLog.isRetired(target.from)) {
				notify.push(target.from);
				if (to && target.from !== from && !to.includes(target.from)) to = [...to, target.from];
			}
		}
		notify = [...new Set(notify)].filter((name) => name !== from);
		const message: MessageRecord = {
			t: "msg",
			seq: teamLog.lastSeq() + 1,
			at: Date.now(),
			from,
			to: to ?? BOARD,
			...(params.replyTo !== undefined ? { replyTo: params.replyTo } : {}),
			...(params.mentions?.length ? { mentions: params.mentions } : {}),
			notify,
			...(title ? { title } : {}),
			body,
			...(startedByOf(from) !== MAIN ? { hop1: true as const } : {}),
		};
		teamLog.appendMessage(message);
		const effects = emptyEffects();
		for (const name of notify) {
			if (name !== MAIN) effects.waitSignals.push({ target: name });
		}
		if (notify.includes(MAIN)) {
			effects.mainNotices.push({
				customType: TEAM_MESSAGE,
				agentId: from,
				text: teamLog.renderMessage(message, MAIN),
				details: teamLog.messageDetails(message),
				quiet: false,
			});
		}
		if (!notify.length) {
			return { text: `Posted #${message.seq}. It notified nobody; members see it in history.`, recipients: notify, seq: message.seq, effects };
		}
		const recipients = notify.map((name) => {
			const shown = [route(message, name, effects), ctxOf(name, mainCtx)].filter(Boolean).join(" · ");
			return shown ? `${name} (${shown})` : name;
		});
		return { text: `Sent #${message.seq} to ${recipients.join(", ")}.`, recipients: notify, seq: message.seq, effects };
	};

	const setTopic = (caller: string, params: TeamParams) => {
		if (caller !== MAIN) throw new Error("only the main agent sets the topic");
		const body = params.body?.trim() ?? "";
		if (!body) throw new Error("topic requires body, which holds the topic text");
		if (body.length > TOPIC_CHARS) throw new Error(`topic is ${body.length} characters, over ${TOPIC_CHARS}; put the details in a file and name it in the topic`);
		teamLog.appendTopic(body);
		return "Topic set.";
	};

	const afterRun = (name: string, skip?: number[]): TeamEffects => {
		const effects = emptyEffects();
		if (teamLog.isRetired(name)) return effects;
		const skipped = skip?.length ? new Set(skip) : undefined;
		const allUnread = teamLog.unread(name);
		const left = skipped ? allUnread.filter((message) => !skipped.has(message.seq)) : allUnread;
		if (!left.length) return effects;
		const locked = Boolean(store.get(name)?.locked);
		const wokeSeq = teamLog.wokeBySeq(name);
		const eligible = (message: MessageRecord) => !message.hop1 && message.seq > wokeSeq;
		const waker = locked ? undefined : (left.find((message) => message.from === MAIN && eligible(message)) ?? left.find(eligible));
		if (waker) {
			teamLog.markWokeBy(name, waker.seq);
			effects.wakes.push({ member: name, by: waker.from });
			return effects;
		}
		for (const message of left) {
			if (message.from === MAIN || !(locked || message.hop1)) continue;
			tellMain(message, name, locked ? "abort" : "hop", effects);
			if (locked || !isRunningMember(store.get(message.from))) continue;
			if (
				teamLog.addNotice(
					message.from,
					`[team] #${message.seq} to ${name} was not delivered: ${name} stopped before reading it, and your run cannot wake it. It waits in ${name}'s inbox; the main agent was told.\n\n`,
				)
			) {
				effects.waitSignals.push({ target: message.from });
			}
		}
		return effects;
	};

	const stoppedOnError = (name: string, since: number, except: string): TeamEffects => {
		const effects = emptyEffects();
		const senders = new Set(teamLog.messagesSince(name, since).map((message) => message.from));
		for (const sender of senders) {
			if (sender !== MAIN && sender !== except && isRunningMember(store.get(sender))) {
				if (teamLog.addNotice(sender, `[team] ${name} stopped on an error; the main agent was told.\n\n`)) {
					effects.waitSignals.push({ target: sender });
				}
			}
		}
		return effects;
	};

	return {
		load: (base: string) => teamLog.load(base),
		checkHire: (name: string, description: string) => teamLog.checkHire(name, description),
		hire: (name: string, description: string, cwd: string, args: string[]) => teamLog.appendMemberAndJoin(name, description, cwd, args),
		retire: (name: string) => teamLog.appendRetire(name),
		relaunch: (name: string, args: string[]) => teamLog.updateMemberArgs(name, args),
		send,
		reply: (from: string, to: string, body: string, mainCtx: Context) => {
			const res = send(from, { action: "send", to, body }, mainCtx);
			return { seq: res.seq, effects: res.effects };
		},
		history: (caller: string, params: TeamParams) => teamLog.queryHistory(caller, params),
		members: (mainCtx: Context) => ({
			text: teamLog.formatRoster(snapshots(mainCtx)),
			seenNames: [MAIN, ...teamLog.activeMembers().map((member) => member.name)],
		}),
		setTopic,
		preamble: (name: string, mainCtx: Context) => teamLog.buildPreamble(name, snapshots(mainCtx), startedByOf(name)),
		afterRun,
		stoppedOnError,
		redeliver(shown: Details[], summarized: Details[] = []): TeamEffects {
			const effects = emptyEffects();
			effects.directBranchEntries.push(...teamLog.computeRedelivery(shown, summarized));
			return effects;
		},
		forked(shown: Details[]): TeamEffects {
			const effects = emptyEffects();
			if (teamLog.hasForeignTeam(shown)) {
				effects.directBranchEntries.push({ customType: TEAM_NOTICE, text: FORK_NOTICE, details: { team: teamLog.id() } });
			}
			return effects;
		},
	};
}

export type TeamService = ReturnType<typeof createTeamService>;
