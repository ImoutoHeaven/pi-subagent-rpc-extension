#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const piDir = resolve(process.argv[2]);
const extensionDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const piEntry = join(piDir, "dist/bundle/index.js");
const { DefaultResourceLoader, discoverAndLoadExtensions, SessionManager } = await import(pathToFileURL(piEntry).href);
const requirePi = createRequire(join(piDir, "package.json"));
const { createJiti } = requirePi("jiti");
const resolvePi = createJiti(join(piDir, "package.json"));
const jiti = createJiti(import.meta.url, {
	moduleCache: false,
	tryNative: false,
	alias: {
		"@earendil-works/pi-coding-agent": piEntry,
		typebox: fileURLToPath(resolvePi.esmResolve("typebox")),
	},
});
const { createAgentStore, createWaitRegistry } = await jiti.import(join(extensionDir, "src/agent-state.ts"));
const { default: factory } = await jiti.import(join(extensionDir, "src/index.ts"));
const temp = mkdtempSync(join(tmpdir(), "subagent-runtime-"));
try {
	const discovered = await discoverAndLoadExtensions([extensionDir], extensionDir);
	assert.deepEqual(discovered.errors, []);
	assert.equal(discovered.extensions.length, 1);
	assert.deepEqual([...discovered.extensions[0].tools.keys()].sort(), ["subagent", "team"]);
	const loaded = [];
	for (let index = 0; index < 2; index++) {
		const loader = new DefaultResourceLoader({
			cwd: temp, agentDir: join(temp, "agent-" + index), extensionFactories: [factory],
			noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
		});
		await loader.reload();
		const result = loader.getExtensions();
		assert.deepEqual(result.errors, []);
		assert.equal(result.extensions.length, 1);
		const extension = result.extensions[0];
		assert.deepEqual([...extension.tools.keys()].sort(), ["subagent", "team"]);
		const sessionManager = SessionManager.create(temp, join(temp, String(index)));
		const base = sessionManager.getSessionFile().replace(/\.jsonl$/, "");
		if (index === 0) {
			mkdirSync(join(base, "subagents", "reader"), { recursive: true });
			const records = [
				{ t: "team", id: "runtime-first" },
				{ t: "member", name: "reader", description: "reads the project", cwd: temp, args: [] },
			];
			writeFileSync(join(base, "team.jsonl"), records.map((record) => JSON.stringify(record) + "\n").join(""));
		}
		const ctx = { cwd: temp, sessionManager, hasUI: false, isIdle: () => true, getContextUsage: () => undefined };
		for (const handler of extension.handlers.get("session_start") ?? []) await handler({ type: "session_start", reason: "startup" }, ctx);
		const call = async (name, params) => {
			const result = await extension.tools.get(name).definition.execute("runtime-check", params, undefined, undefined, ctx);
			return result.content.map((part) => part.text ?? "").join("\n");
		};
		loaded.push({ extension, call });
	}
	assert.match(await loaded[0].call("subagent", { action: "status" }), /reader/);
	assert.equal(await loaded[1].call("subagent", { action: "status" }), "No subagents.");
	await loaded[0].call("team", { action: "topic", body: "first topic" });
	assert.match(await loaded[0].call("team", { action: "members" }), /Topic: first topic/);
	assert.match(await loaded[1].call("team", { action: "members" }), /Topic: \(none\)/);
	await loaded[1].call("team", { action: "topic", body: "second topic" });
	assert.match(await loaded[0].call("team", { action: "members" }), /Topic: first topic/);
	assert.match(await loaded[1].call("team", { action: "members" }), /Topic: second topic/);
	assert.match(await loaded[0].call("team", { action: "wait", ms: 0 }), /^No messages for you within 0ms/);
	for (const { extension } of loaded) for (const handler of extension.handlers.get("session_shutdown") ?? []) await handler();

	const first = createWaitRegistry();
	const second = createWaitRegistry();
	const signal = new AbortController().signal;
	let memberDone = false;
	const memberWait = first.waitMember("reader", 1_000, signal).then(() => { memberDone = true; });
	second.pingMember("reader");
	await Promise.resolve();
	assert.equal(memberDone, false);
	first.pingMember("reader");
	await memberWait;
	assert.equal(memberDone, true);

	const agent = createAgentStore().register("reader", temp, temp, [], "running");
	let parentDone = false;
	const parentWait = first.waitParent(agent, 1_000, undefined, true).then((finished) => { parentDone = true; return finished; });
	second.wakeParent("writer");
	await Promise.resolve();
	assert.equal(parentDone, false);
	first.wakeParent("writer");
	assert.equal(await parentWait, "writer");
	assert.equal(agent.waiters.size, 0);
	await first.waitMember("reader", 1_000, AbortSignal.abort());
	assert.equal(await first.waitParent(undefined, 0, undefined, true), undefined);
	console.log("runtime verification ok: one cached factory isolates members/topics across two loaders; member and parent waits stay isolated");
} finally {
	rmSync(temp, { recursive: true, force: true });
}
