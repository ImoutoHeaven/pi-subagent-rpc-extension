/**
 * Delta Team Footer engine and idleHint for main and members.
 */
import {
	activityOf,
	type AgentState,
	type AgentStore,
	busy,
	type Context,
	ctxLevel,
	ctxText,
	duration,
	nextRun,
	STALE_MS,
} from "./agent-state.ts";
import type { TeamLog } from "./team-log.ts";
import { MAIN } from "./wire.ts";

const TEAM_LINES = 10;

interface FooterKey {
	state: string;
	ctx: number | undefined;
	stale: boolean;
	unread: number[];
}

export function createFooterTracker(store: AgentStore, teamLog: TeamLog) {
	const footers = new Map<string, { mark: string; keys: Map<string, FooterKey> }>();

	const seenBy = (viewer: string, mark: string) => {
		let seen = footers.get(viewer);
		if (!seen || seen.mark !== mark) footers.set(viewer, (seen = { mark, keys: new Map() }));
		return seen.keys;
	};

	const keyOf = (viewer: string, name: string, now: number, mainCtx: Context): FooterKey => {
		if (name === MAIN || name === viewer) {
			return { state: name, ctx: ctxLevel(name === MAIN ? mainCtx : (store.get(name) as AgentState)), stale: false, unread: [] };
		}
		const agent = store.get(name) as AgentState;
		const idle = agent.status === "error" || agent.status === "aborted" ? agent.status : "stopped";
		return {
			state: `${busy(agent) ? agent.status : idle}${agent.locked ? " locked" : ""}${nextRun(agent)}`,
			ctx: ctxLevel(agent),
			stale: busy(agent) && now - agent.lastEventAt > STALE_MS,
			unread: viewer === MAIN && !busy(agent) ? teamLog.unreadSeqs(name) : [],
		};
	};

	const footerLine = (viewer: string, name: string, now: number, mainCtx: Context) => {
		if (name === MAIN) return `main${ctxText(mainCtx)}`;
		const agent = store.get(name) as AgentState;
		if (name === viewer) return `you${ctxText(agent)}`;
		if (busy(agent)) {
			const activity = agent.status === "running" ? ` · ${activityOf(agent, now)} · last event ${duration(now - agent.lastEventAt)} ago` : "";
			return `${name} ${agent.status} ${duration(now - agent.startedAt)}${activity}${ctxText(agent)}${nextRun(agent)}`;
		}
		const unread = viewer === MAIN ? teamLog.unreadSeqs(name) : [];
		const why = [
			agent.locked ? (viewer === MAIN ? "only your direct message wakes it" : "only main wakes it") : "",
			unread.length ? `${unread.length} unread waiting (${unread.map((seq) => `#${seq}`).join(", ")})` : "",
		].filter(Boolean);
		const state = agent.status === "error" || agent.status === "aborted" ? agent.status : "stopped";
		return `${name} ${state}${ctxText(agent)}${nextRun(agent)}${why.length ? ` · ${why.join(" · ")}` : ""}`;
	};

	const covered = (viewer: string) => {
		const members = [...store.keys()].filter((name) => !teamLog.isRetired(name));
		return viewer === MAIN ? members : [MAIN, viewer, ...members.filter((name) => name !== viewer)];
	};

	const markSeen = (viewer: string, mark: string, names: string[], mainCtx: Context, only?: "ctx") => {
		const keys = seenBy(viewer, mark);
		const now = Date.now();
		for (const name of names) {
			if (name !== MAIN && !store.has(name)) continue;
			const key = keyOf(viewer, name, now, mainCtx);
			const before = keys.get(name);
			if (only !== "ctx") keys.set(name, key);
			else if (before) keys.set(name, { ...before, ctx: key.ctx });
		}
	};

	const teamFooter = (viewer: string, mark: string, mainCtx: Context, unchanged = false) => {
		const keys = seenBy(viewer, mark);
		const now = Date.now();
		const changes: { name: string; key: FooterKey; rank: number }[] = [];
		for (const name of covered(viewer)) {
			const key = keyOf(viewer, name, now, mainCtx);
			if ((name === MAIN || name === viewer) && key.ctx === undefined) continue;
			const before = keys.get(name);
			const state = !before || before.state !== key.state;
			const other = !state && (before.ctx !== key.ctx || (key.stale && !before.stale) || key.unread.some((seq) => !before.unread.includes(seq)));
			if (!state && !other) keys.set(name, key);
			else {
				const kind = name === MAIN || name === viewer ? 0 : key.state.startsWith("error") || key.state.startsWith("aborted") ? 1 : key.state.startsWith("stopped") ? 2 : 3;
				changes.push({ name, key, rank: kind * 2 + (state ? 0 : 1) });
			}
		}
		const lines = (names: string[], total: number) => {
			const more = total > names.length ? [`+${total - names.length} more: ${viewer === MAIN ? "subagent status" : "team members"}`] : [];
			return `\n\nTeam:\n${[...names.map((name) => footerLine(viewer, name, now, mainCtx)), ...more].map((line) => `- ${line}`).join("\n")}`;
		};
		if (!changes.length) {
			if (!unchanged) return "";
			const live = covered(viewer).filter((name) => name !== MAIN && name !== viewer && busy(store.get(name) as AgentState));
			return live.length ? lines(live.slice(0, TEAM_LINES), live.length) : "\n\nTeam: no changes.";
		}
		const shown = changes.sort((a, b) => a.rank - b.rank).slice(0, TEAM_LINES);
		for (const { name, key } of shown) keys.set(name, key);
		return lines(shown.map(({ name }) => name), changes.length);
	};

	const idleHint = (name: string) =>
		[...store.values()].some((agent) => agent.id !== name && !teamLog.isRetired(agent.id) && busy(agent))
			? ""
			: "\nNo other member is running; only main can bring new messages. If your work is done, end your run with your final reply.";

	return {
		clear: () => footers.clear(),
		deleteViewer: (viewer: string) => footers.delete(viewer),
		markSeen,
		teamFooter,
		idleHint,
	};
}

export type FooterTracker = ReturnType<typeof createFooterTracker>;
