/**
 * Member session disk I/O: session base path, fork snapshot/write/cleanup, rewind leaf moves,
 * branch/tree disk reads, and `final.md` output.
 */
import { closeSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionContext, type SessionEntry, SessionManager, type SessionTreeNode } from "@earendil-works/pi-coding-agent";
import type { Run } from "./rpc.ts";
import { detailsOf } from "./session-scan.ts";
import { type Details, MAIN, TEAM_MESSAGE } from "./wire.ts";

export interface SessionSnapshot {
	entries: SessionEntry[];
	leafId: string | null;
	sessionFile: string;
}

/** The session's file path without .jsonl; subagent sessions and the team log live under it. */
export const sessionBase = (ctx: ExtensionContext) => {
	const file = ctx.sessionManager.getSessionFile();
	return file ? file.replace(/\.jsonl$/, "") : join(tmpdir(), "pi-subagent", ctx.sessionManager.getSessionId());
};

export const waitExit = (run: Run, signal?: AbortSignal) => {
	if (!signal) return run.exited;
	if (signal.aborted) return Promise.resolve();
	return new Promise<void>((done) => {
		const finish = () => {
			signal.removeEventListener("abort", finish);
			done();
		};
		signal.addEventListener("abort", finish, { once: true });
		void run.exited.then(finish);
	});
};

export const rewindNotice = (at: string, message: string | undefined, wake: boolean) => {
	const base = `[team] main rewound your session to entry ${at}; what came after it stays on another branch of your session. Files the dropped part changed in the working directory stay as they are.`;
	return message !== undefined && !wake ? `${base}\n\nThe main agent's message:\n${message}` : base;
};

export const moveTo = (session: SessionManager, at: string, owner: string, notice: string, teamId: string) => {
	const target = session.getEntry(at);
	if (!target) throw new Error(`entry ${at} is not in ${owner}'s session; see subagent tree`);
	const promptLike = target.type === "custom_message" || (target.type === "message" && target.message.role === "user");
	const leafId = promptLike ? target.parentId : at;
	if (leafId === null) session.resetLeaf();
	else session.branch(leafId);
	session.appendCustomMessageEntry(TEAM_MESSAGE, `${notice.replace(/\n+$/, "")}\n\n`, true, { team: teamId, from: MAIN });
	return leafId;
};

export const readBranchDetails = (cwd: string, id: string, dir: string): Details[] | undefined => {
	const path = SessionManager.findById(cwd, id, dir);
	if (!path) return undefined;
	try {
		return SessionManager.open(path, dir).getBranch().map(detailsOf);
	} catch {
		return undefined;
	}
};

export const readTreeFromDisk = (cwd: string, id: string, dir: string): { tree: SessionTreeNode[]; leafId: string | null } | null => {
	const file = SessionManager.findById(cwd, id, dir);
	if (!file) return null;
	const session = SessionManager.open(file, dir);
	return { tree: session.getTree(), leafId: session.getLeafId() };
};

export const writeFinalOutput = (dir: string, text: string) => {
	try {
		writeFileSync(join(dir, "final.md"), text);
	} catch {
		// The report still carries the reply.
	}
};

export const openSessionOrThrow = (cwd: string, id: string, dir: string) => {
	const file = SessionManager.findById(cwd, id, dir);
	if (!file) throw new Error(`${id} has no session yet`);
	return { file, session: SessionManager.open(file, dir) };
};

export const deriveInheritedModelArgs = (
	cwd: string,
	snapshot: SessionSnapshot,
	sourceChoice?: { model?: string; thinking?: string },
) => {
	const preview = SessionManager.inMemory(cwd, undefined, snapshot.entries);
	if (snapshot.leafId === null) preview.resetLeaf();
	else preview.branch(snapshot.leafId);
	const effective = preview.buildSessionContext();
	const hasThinking = preview.getBranch().some((entry) => entry.type === "thinking_level_change");
	const model = effective.model ? `${effective.model.provider}/${effective.model.modelId}` : sourceChoice?.model;
	const thinking = hasThinking ? effective.thinkingLevel : sourceChoice?.thinking;
	return [...(model ? ["--model", model] : []), ...(thinking ? ["--thinking", thinking] : [])];
};

export const cleanupForkedSession = (forkedFile: string | undefined, dir: string, dirExisted: boolean) => {
	if (forkedFile) rmSync(forkedFile, { force: true });
	if (!dirExisted) rmSync(dir, { recursive: true, force: true });
};

export function writeForkedSession(options: {
	cwd: string;
	dir: string;
	name: string;
	from: string;
	teamId: string;
	snapshot: SessionSnapshot;
	explicitAt?: string;
	defaultAt: string | null;
}) {
	const { cwd, dir, name, from, teamId, snapshot, explicitAt, defaultAt } = options;
	const dirExisted = existsSync(dir);
	let forkedFile: string | undefined;
	try {
		const header = SessionManager.inMemory(cwd, { id: name, parentSession: snapshot.sessionFile }).getHeader()!;
		const fileTimestamp = header.timestamp.replace(/[:.]/g, "-");
		const targetFile = join(dir, `${fileTimestamp}_${name}.jsonl`);
		mkdirSync(dir, { recursive: true });
		const fd = openSync(targetFile, "wx");
		forkedFile = targetFile;
		try {
			writeFileSync(fd, [header, ...snapshot.entries].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
		} finally {
			closeSync(fd);
		}
		const forked = SessionManager.open(forkedFile, dir);
		const at = explicitAt ?? (from === MAIN ? defaultAt : snapshot.leafId);
		const label = from === MAIN ? "the main agent" : from;
		const possessive = from === MAIN ? "the main agent's" : `${from}'s`;
		const notice = `[team] This session was forked from ${label} at entry ${at ?? "root"}. The conversation above is ${possessive}; you are ${name}, a new member, and its team messages were addressed to ${label}.`;
		if (explicitAt !== undefined || from === MAIN) {
			if (at === null) {
				forked.resetLeaf();
				forked.appendCustomMessageEntry(TEAM_MESSAGE, `${notice}\n\n`, true, { team: teamId, from: MAIN });
			} else {
				moveTo(forked, at as string, from, notice, teamId);
			}
		} else {
			if (snapshot.leafId === null) forked.resetLeaf();
			else forked.branch(snapshot.leafId);
			forked.appendCustomMessageEntry(TEAM_MESSAGE, `${notice}\n\n`, true, { team: teamId, from: MAIN });
		}
		return { forkedFile, dirExisted };
	} catch (error) {
		cleanupForkedSession(forkedFile, dir, dirExisted);
		throw error;
	}
}
