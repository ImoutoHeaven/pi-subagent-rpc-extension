// Drives parent `pi --mode rpc` processes that load the extension, against test/fake-llm.mjs.
// Each parent runs through test/sdk-host.mjs, as in an SDK host, so process.argv[1] is not Pi's CLI.
// Started by test/local.sh, which provides the environment.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { detailsOf } from "../src/session-scan.ts";

const { REQUESTS_LOG: REQUESTS, WORK_DIR, PI_CLI } = process.env;
const host = fileURLToPath(new URL("sdk-host.mjs", import.meta.url));
/** The PIDs of the processes whose parent is `pid`. */
const childPids = (pid) =>
	(process.platform === "win32"
		? execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", `Get-CimInstance Win32_Process -Filter "ParentProcessId=${pid}" | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }`], { encoding: "utf8" })
		: execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })
	)
		.split(/\r?\n/)
		.map((row) => row.trim().split(/\s+/).map(Number))
		.filter(([, ppid]) => ppid === pid)
		.map(([child]) => child);
const alive = (pid) => {
	try {
		return process.kill(pid, 0);
	} catch (error) {
		return error.code === "EPERM";
	}
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(predicate, ms = 60_000) {
	for (const end = Date.now() + ms; !predicate(); await sleep(100)) if (Date.now() > end) throw new Error("timed out");
}

const rawText = (m) => (typeof m.content === "string" ? m.content : (m.content || []).map((p) => p.text || "").join(""));
const text = (m) => rawText(m).trimEnd();
const requests = () =>
	fs
		.readFileSync(REQUESTS, "utf8")
		.split("\n")
		.slice(0, -1) // A concurrent append may leave the last JSONL record incomplete.
		.filter(Boolean)
		.map((line) => JSON.parse(line))
		.filter((body) => body.messages);
const isTeam = (m) => m.role === "user" && rawText(m).startsWith("[team");
/** The first model request whose last message other than team messages starts with `said`. */
const requestFor = (said) =>
	requests().find((body) => {
		const last = body.messages.findLast((m) => !isTeam(m));
		return last.role === "user" && rawText(last).startsWith(said);
	});
/** The model requests of team member `name`, recognized by its preamble. */
const requestsBy = (name) => requests().filter((body) => body.messages.some((m) => m.role === "user" && rawText(m).startsWith(`[team] You are ${name},`)));
const idOf = (text) => text.match(/^\[\w+\] subagent ([a-z][a-z0-9-]*)/)?.[1];
const LIVE =
	/^\[running\] subagent [0-9a-z-]+(?: · \S+)? · turn \d+ · .+ · last event \d+s ago · \d+s(?: · [\d.]+[KM]? in · [\d.]+[KM]? out(?: · [\d.]+[KM]? cached)?(?: · <?\$\d+\.\d\d)?)?(?: · ctx [\d.]+[KM]?\/[\d.]+[KM]? \d+%)?$/m;
// An idle parent gets a message through sendMessage (message_end); a busy one at a turn boundary (entry_appended).
const asMessage = (e) =>
	e.type === "message_end" && e.message?.role === "custom"
		? e.message
		: e.type === "entry_appended" && e.entry?.type === "custom_message"
			? e.entry
			: undefined;
/** The data of the seen marks that parent `p` appended from event index `from`. */
const seenMarks = (p, from = 0) =>
	p.events.slice(from).filter((e) => e.type === "entry_appended" && e.entry?.type === "custom" && e.entry.customType === "team-seen").map((e) => e.entry.data);
/** The description of members whose test does not name one. */
const ROLE = "test member";
// Messages end with a blank line that separates them; assertions compare the text before it.
const trimmed = (m) => m && { ...m, content: m.content.trimEnd() };
/** Member `name`'s final result through parent `p`, from status, or from its subagent-result message after event index `from` once another call delivered it. */
const waitDone = async (p, name, from) => {
	for (let i = 0; i < 10; i++) {
		const s = (await p.call({ action: "status", name, waitMs: 30_000 })).text;
		if (!s.startsWith("[running]") && !s.startsWith("[compacting]")) {
			if (!s.includes("Its result was sent to you as a subagent-result message.")) return s;
			const note = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === name, from);
			return trimmed(asMessage(note)).content;
		}
	}
	throw new Error(`${name} did not finish`);
};
const CTX = String.raw`ctx [\d.]+[KM]?(?:\/[\d.]+[KM]? \d+%)?`;
/** `value` without the context use in recipient states and roster lines, and without Team footers, for assertions about other things. */
const plain = (value) =>
	value
		.replace(/\n\nTeam:(?:\n- [^\n]*)+/g, "")
		.replace(/\n\nTeam: no changes\./g, "")
		.replace(new RegExp(` \\(${CTX}\\)`, "g"), "")
		.replace(new RegExp(` · ${CTX}\\)`, "g"), ")")
		.replace(new RegExp(`^(- [a-z][a-z0-9-]*: [^\\n]*?) · ${CTX}`, "gm"), "$1");

function startParent(args) {
	const child = spawn(process.execPath, [host, PI_CLI, "--mode", "rpc", "--model", "fake/fake-model", ...args], { cwd: join(WORK_DIR, "project"), stdio: "pipe" });
	const events = [];
	const listeners = new Set();
	let buffer = "";
	child.stdout.on("data", (chunk) => {
		buffer += chunk;
		let newline;
		while ((newline = buffer.indexOf("\n")) !== -1) {
			const event = JSON.parse(buffer.slice(0, newline));
			buffer = buffer.slice(newline + 1);
			events.push(event);
			for (const listener of listeners) listener();
		}
	});
	let stderr = "";
	child.stderr.on("data", (chunk) => (stderr += chunk));
	const exited = new Promise((done) => child.on("exit", done));

	const waitEvent = (predicate, from = 0, ms = 60_000) =>
		new Promise((resolve, reject) => {
			const check = () => {
				const found = events.slice(from).find(predicate);
				if (!found) return;
				listeners.delete(check);
				clearTimeout(timer);
				resolve(found);
			};
			const timer = setTimeout(() => {
				listeners.delete(check);
				reject(new Error(`timed out waiting for event; stderr: ${stderr.slice(-500)}`));
			}, ms);
			listeners.add(check);
			check();
		});
	const send = (record) => child.stdin.write(`${JSON.stringify(record)}\n`);
	// followUp: a delivered message may have started a parent turn.
	const prompt = (message) => send({ type: "prompt", message, streamingBehavior: "followUp" });
	/** A model-issued call of the subagent or team tool; `run` gets a default description. */
	const call = async (args, tool = "subagent") => {
		const from = events.length;
		prompt(`${tool === "team" ? "TEAM" : "CALL"} ${JSON.stringify(tool === "subagent" && args.action === "run" ? { description: ROLE, ...args } : args)}`);
		const end = await waitEvent((e) => e.type === "tool_execution_end" && e.toolName === tool, from);
		await waitEvent((e) => e.type === "agent_settled", events.indexOf(end));
		return { text: end.result.content.map((c) => c.text).join(""), isError: end.isError };
	};
	/** The parent model's reply to `message`. */
	const say = async (message) => {
		const from = events.length;
		prompt(message);
		const settled = await waitEvent((e) => e.type === "agent_settled", from);
		return events.slice(from, events.indexOf(settled)).findLast((e) => e.type === "message_end" && e.message.role === "assistant").message.content.map((c) => c.text ?? "").join("");
	};
	const request = async (record) => {
		const id = `req-${events.length}`;
		const from = events.length;
		send({ ...record, id });
		return waitEvent((e) => e.type === "response" && e.id === id, from);
	};
	/** Subagent and team messages delivered from event index `from`. */
	const messages = (from = 0) =>
		events
			.slice(from)
			.map(asMessage)
			.filter((m) => m?.customType?.startsWith("subagent-") || m?.customType?.startsWith("team-"))
			.map(trimmed);
	/** The first message of `customType` from event index `from`, with `at`, its event index. */
	const waitMessage = (customType, from, ms) =>
		waitEvent((e) => asMessage(e)?.customType === customType, from, ms).then((e) => ({ ...trimmed(asMessage(e)), at: events.indexOf(e) }));
	const close = async () => {
		child.stdin.end();
		await exited;
	};
	return { child, events, waitEvent, send, prompt, call, say, request, messages, waitMessage, close };
}

let failed = 0;
let current;
async function step(name, fn) {
	if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
	try {
		await fn();
		console.log(`PASS  ${name}`);
	} catch (error) {
		failed++;
		console.log(`FAIL  ${name}\n      ${String(error.stack || error).split("\n").slice(0, 6).join("\n      ")}`);
		const recent = (current?.events ?? []).slice(-8).map((e) => JSON.stringify(e).slice(0, 300));
		console.log(`      recent events:\n        ${recent.join("\n        ")}`);
	}
}

await step("only owned message types supply delivery and team state", async () => {
	const details = { team: "alpha", seq: 32, board: 98, id: "worker", run: 123, delivery: "token" };
	const message = { type: "custom_message", details };
	assert.equal(detailsOf({ ...message, customType: "fixture-message" }), undefined);
	for (const customType of ["team-message", "team-notice", "subagent-result", "subagent-notice"]) {
		assert.equal(detailsOf({ ...message, customType }), details);
	}
	assert.equal(detailsOf({ type: "custom", customType: "team-seen", data: details }), details);
});

await step("request log polling waits for complete JSONL records and rejects malformed complete records", async () => {
	const first = { messages: [{ role: "user", content: "complete record" }] };
	try {
		fs.writeFileSync(REQUESTS, `${JSON.stringify(first)}\n{"messages":`);
		assert.deepEqual(requests(), [first]);
		fs.appendFileSync(REQUESTS, "[]}\n");
		assert.deepEqual(requests(), [first, { messages: [] }]);
		fs.appendFileSync(REQUESTS, "not JSON\n");
		assert.throws(requests, SyntaxError);
	} finally {
		fs.writeFileSync(REQUESTS, "");
	}
});

const parent = startParent(["--session-dir", join(WORK_DIR, "sessions")]);
current = parent;
const { events, send, call, waitEvent, waitMessage } = parent;
const notifications = (from = 0) => parent.messages(from).filter((m) => m.customType === "subagent-result");

let first;
await step("run returns the result when the child finishes within waitMs", async () => {
	const r = await call({ action: "run", name: "first", message: "SAY hello" });
	// One reply of 500 uncached and 1000 cached prompt tokens and 200 completion tokens, at the test model's price;
	// its 1700 context tokens against the compact point of Pi's default 128000-token window and 16384 reserve tokens.
	assert.match(r.text, /^\[settled\] subagent first · fake\/fake-model:off · 1 turns · \d+s · 500 in · 200 out · 1K cached · \$0\.26 · ctx 1\.7K\/111\.6K 2%\n/);
	assert.match(r.text, /hello$/);
	assert.doesNotMatch(r.text, /\nTeam:/, "a team of one shows no footer");
	first = idOf(r.text);
	// A later call does not repeat a returned result.
	const again = await call({ action: "status", name: first });
	assert.match(again.text, /^\[settled\] subagent first.*\n\nIts result was returned to you earlier\. Full reply: .*final\.md$/s);
	assert.doesNotMatch(again.text, /hello/);
});

await step("children run the default model and get the team tool instead of the subagent tool; the main agent has both", async () => {
	const r = await call({ action: "run", name: "tools", message: "TOOLS?" });
	const tools = r.text.match(/^tools: (.*)$/m)?.[1].split(",");
	assert.ok(tools?.includes("read"), r.text);
	assert.ok(tools.includes("team") && !tools.includes("subagent"), r.text);
	assert.equal(requestFor("TOOLS?").model, "fake-model");
	assert.ok(!requestFor("SAY hello").messages.some((m) => m.tool_calls), "a child saw parent history");
	const own = (await parent.say("TOOLS?")).replace(/^tools: /, "").split(",");
	assert.ok(own.includes("subagent") && own.includes("team"), own.join(","));
});

await step("status without name lists subagents", async () => {
	const r = await call({ action: "status" });
	assert.match(r.text, new RegExp(`\\[settled\\] subagent ${first}`));
});

await step("a direct message from the main agent wakes a stopped member in its own session; its result reaches the main agent", async () => {
	const from = events.length;
	const sent = await call({ action: "send", to: first, body: "SAY again" }, "team");
	assert.match(plain(sent.text), /^Sent #\d+ to first \(woken\)\.$/);
	const note = await waitMessage("subagent-result", from);
	assert.match(note.content, /^\[settled\] subagent first.*again$/s);
	await waitEvent((e) => e.type === "agent_settled", note.at);
	const woken = requestsBy("first").at(-1).messages;
	assert.ok(woken.some((m) => m.role === "user" && rawText(m).startsWith("SAY hello")), "session history missing");
	assert.equal(rawText(woken.findLast((m) => m.role === "user" && !isTeam(m))), "The main agent sent you a team message. Act on your team messages.");
});

await step("a result that outlives waitMs arrives once as a message that starts a turn", async () => {
	const r = await call({ action: "run", name: "slow", message: "SLOW 2000 SAY late", waitMs: 300 });
	assert.match(r.text, LIVE);
	const id = idOf(r.text);
	const from = events.length;
	const note = await waitMessage("subagent-result", from);
	assert.match(note.content, new RegExp(`^\\[settled\\] subagent ${id}.*late$`, "s"));
	await waitEvent((e) => e.type === "agent_settled", from);
	assert.equal(notifications(from).length, 1);
	assert.ok(requestFor("[settled]"), "notification did not reach the model");
	// Asking afterwards does not repeat the result.
	const again = await call({ action: "status", name: id });
	assert.match(again.text, /^\[settled\].*sent to you as a subagent-result message\. Full reply: .*final\.md$/s);
	assert.doesNotMatch(again.text, /late/);
});

await step("progress shows each running tool with a one-line summary of its arguments", async () => {
	const from = events.length;
	await call({ action: "run", name: "sleeper", message: "BASH sleep 4 && echo slept", waitMs: 0 });
	let progress = "";
	for (const end = Date.now() + 30_000; !progress.includes(" · bash (") && Date.now() < end; ) progress = (await call({ action: "status", name: "sleeper", waitMs: 500 })).text;
	assert.match(progress, LIVE);
	assert.match(progress, /^\[running\] subagent sleeper(?: · \S+)? · turn 1 · bash \(sleep 4 && echo slept\) \d+s · last event /);
	const result = await waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "sleeper", from);
	await waitEvent((e) => e.type === "agent_settled", events.indexOf(result));
});

const finalFile = (id) =>
	fs.readdirSync(join(WORK_DIR, "sessions"), { recursive: true }).some((p) => String(p).replaceAll("\\", "/").endsWith(`subagents/${id}/final.md`));

await step("results that reach a busy parent arrive together right after its current tool calls", async () => {
	const from = events.length;
	const ids = [];
	for (const n of [1, 2]) ids.push(idOf((await call({ action: "run", name: `busy${n}`, message: `SLOW 4000 SAY busy${n}`, waitMs: 0 })).text));
	const mark = events.length;
	send({ type: "prompt", streamingBehavior: "followUp", message: `CALLS 15000 ${JSON.stringify({ action: "run", name: "busy3", description: ROLE, message: "SLOW 1000 SAY busy3", waitMs: 0 })} || ${JSON.stringify({ action: "status" })}` });
	const started = await waitEvent((e) => e.type === "tool_execution_end" && e.toolName === "subagent", mark);
	ids.push(idOf(started.result.content[0].text));
	await waitEvent((e) => e.type === "agent_settled", events.indexOf(started));
	assert.equal(notifications(from).length, 3);
	// All three in the first model request that has any of them, right after the status tool result.
	const result = (n) => (m) => m.role === "user" && /^\[settled\] subagent [\s\S]*\n\nbusy\d$/.test(text(m)) && text(m).endsWith(`busy${n}`);
	const seen = requests()
		.map((body) => body.messages)
		.find((messages) => [1, 2, 3].some((n) => messages.some(result(n))));
	assert.equal(seen.at(-4).role, "tool");
	// Each ends with a blank line, so the joined messages stay apart.
	for (const m of seen.slice(-3)) assert.ok(rawText(m).endsWith("\n\n"), JSON.stringify(rawText(m)));
	for (const n of [1, 2, 3]) assert.ok(seen.slice(-3).some(result(n)), `busy${n} is not in the same request`);
});

await step("a tool wait ends early when another subagent sends a message", async () => {
	const hung = idOf((await call({ action: "run", name: "hung", message: "HANG", waitMs: 0 })).text);
	const from = events.length;
	await call({ action: "run", name: "pinger", message: `SLOW 2000 TEAM ${JSON.stringify({ action: "send", to: "main", body: "ping" })}`, waitMs: 0 });
	const started = Date.now();
	const s = await call({ action: "status", name: hung, waitMs: 60_000 });
	assert.ok(Date.now() - started < 30_000, "the wait was not cut short");
	assert.match(s.text, /Returned early: subagent messages follow this result\./);
	assert.ok(parent.messages(from).some((m) => m.customType === "team-message" && /\nping$/.test(m.content)));
	await call({ action: "abort", name: hung, retire: false, when: "now" });
});

await step("a member's end cuts parallel waits short and names the call that returns its result; a busy member's status points to team wait while others run", async () => {
	await call({ action: "run", name: "par-hang", message: "HANG", waitMs: 0 });
	await call({ action: "run", name: "par-quick", message: "SLOW 4000 SAY quick done", waitMs: 0 });
	assert.match(
		(await call({ action: "status", name: "par-hang", waitMs: 0 })).text,
		/\nStill running: its result arrives as a message when you end your turn, or use team wait for whichever member finishes first; status waits for this one\.(\n|$)/,
	);
	const from = events.length;
	const started = Date.now();
	const calls = [
		["subagent", { action: "status", name: "par-quick", waitMs: 60_000 }],
		["subagent", { action: "status", name: "par-hang", waitMs: 60_000 }],
		["team", { action: "wait", ms: 60_000 }],
	];
	parent.prompt(`PAR ${JSON.stringify(calls)}`);
	const settled = await waitEvent((e) => e.type === "agent_settled", from);
	assert.ok(Date.now() - started < 30_000, "the waits were not cut short");
	const ends = events.slice(from, events.indexOf(settled)).filter((e) => e.type === "tool_execution_end");
	const [quick, hang, wait] = [0, 1, 2].map((i) => ends.find((e) => e.toolCallId.endsWith(`_${i}`)).result.content.map((c) => c.text).join(""));
	assert.match(plain(quick), /^\[settled\] subagent par-quick[\s\S]*quick done$/);
	assert.match(hang, /^\[running\] subagent par-hang[\s\S]*\nReturned early: par-quick finished; its result is in that call's result\.(\n|$)/);
	assert.match(wait, /^Returned early: par-quick finished; its result is in that call's result\.(\n|$)/);
	assert.equal(notifications(from).filter((m) => m.details?.id === "par-quick").length, 0, "the returned result was also delivered");
	await call({ action: "abort", name: "par-hang", retire: false, when: "now" });
});

await step("a result queued in a turn stopped with Esc is kept without waking the parent", async () => {
	const from = events.length;
	send({ type: "prompt", streamingBehavior: "followUp", message: `CALL ${JSON.stringify({ action: "run", name: "esc", description: ROLE, message: "SAY esc", waitMs: 0 })} HOLD` });
	const started = await waitEvent((e) => e.type === "tool_execution_end" && e.toolName === "subagent", from);
	const id = idOf(started.result.content[0].text);
	await until(() => finalFile(id));
	await sleep(300);
	// What interactive Esc does.
	send({ type: "clear_queue" });
	send({ type: "abort" });
	const settled = await waitEvent((e) => e.type === "agent_settled", events.indexOf(started));
	assert.equal(settled.aborted, true);
	const note = await waitMessage("subagent-result", from, 5000);
	assert.match(note.content, new RegExp(`^\\[settled\\] subagent ${id}.*esc$`, "s"));
	await sleep(2000);
	assert.equal(notifications(from).length, 1);
	assert.ok(!events.slice(events.indexOf(settled)).some((e) => e.type === "agent_start"), "the parent was woken");
});

await step("after Esc, a later result does not start a turn; the next prompt ends that", async () => {
	const from = events.length;
	send({ type: "prompt", streamingBehavior: "followUp", message: `CALL ${JSON.stringify({ action: "run", name: "after-esc", description: ROLE, message: "SLOW 3000 SAY after esc", waitMs: 0 })} HOLD` });
	const started = await waitEvent((e) => e.type === "tool_execution_end" && e.toolName === "subagent", from);
	await sleep(300);
	send({ type: "clear_queue" });
	send({ type: "abort" });
	const settled = await waitEvent((e) => e.type === "agent_settled", events.indexOf(started));
	assert.equal(settled.aborted, true);
	const note = await waitMessage("subagent-result", events.indexOf(settled), 30_000);
	assert.match(note.content, /after esc$/);
	await sleep(2000);
	assert.ok(!events.slice(events.indexOf(settled)).some((e) => e.type === "agent_start"), "the parent was woken");
	// A prompt from the user lets later results start turns again.
	await call({ action: "run", name: "woken", message: "SLOW 2000 SAY woken", waitMs: 0 });
	const mark = events.length;
	await waitMessage("subagent-result", mark);
	await waitEvent((e) => e.type === "agent_start", mark);
	await waitEvent((e) => e.type === "agent_settled", mark);
});

await step("a call cancelled while it stops a member, as in a cancelled codemode script, sends the result as a message", async () => {
	const ready = join(WORK_DIR, "stubborn-ready");
	const extension = join(WORK_DIR, "stubborn.ts");
	// A tool that ignores aborts keeps the member's run going after main's abort, until its process is killed.
	fs.writeFileSync(
		extension,
		`import { writeFileSync } from "node:fs";
export default function (pi) {
	pi.registerTool({ name: "stubborn", label: "Stubborn", description: "Ignores aborts.", parameters: { type: "object", properties: {} },
		async execute() {
			writeFileSync(${JSON.stringify(ready)}, "");
			await new Promise((done) => setTimeout(done, 20000));
			return { content: [{ type: "text", text: "done" }], details: undefined };
		} });
}
`,
	);
	await call({ action: "run", name: "stubborn", message: "TOOL stubborn {}", args: ["-e", extension], waitMs: 0 });
	await until(() => fs.existsSync(ready));
	const from = events.length;
	send({ type: "prompt", streamingBehavior: "followUp", message: `CALL ${JSON.stringify({ action: "abort", name: "stubborn", retire: false, when: "now" })} HOLD` });
	await waitEvent((e) => e.type === "tool_execution_start" && e.toolName === "subagent", from);
	await sleep(1000);
	send({ type: "clear_queue" });
	send({ type: "abort" });
	const end = await waitEvent((e) => e.type === "tool_execution_end" && e.toolName === "subagent", from);
	assert.match(end.result.content[0].text, /^\[aborted\] subagent stubborn[^\n]*\n\nIts result was sent to you as a subagent-result message\./);
	const note = await waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "stubborn", from, 10_000);
	assert.match(asMessage(note).content, /^\[aborted\] subagent stubborn/);
	await waitEvent((e) => e.type === "agent_settled", from);
});

for (const aborted of [true, false]) {
	await step(`a result arriving during an earlier settle handler ${aborted ? "does not undo Esc" : "still wakes a normally settled parent"}`, async () => {
		const member = aborted ? "settle-aborted" : "settle-normal";
		const gate = join(WORK_DIR, `settle-${aborted}`);
		const extension = `${gate}.ts`;
		fs.writeFileSync(extension, `import { existsSync } from "node:fs";
export default function (pi) {
	let held = false;
	const wait = async (path) => { while (!existsSync(path)) await new Promise((done) => setTimeout(done, 20)); };
	pi.on("before_agent_start", async (event) => {
		if (event.prompt === "SAY settle-result") await wait(${JSON.stringify(`${gate}-child`)});
		if (event.prompt === "HANG" || event.prompt === "SAY settle-parent") held = true;
	});
	pi.on("agent_settled", async (_event, ctx) => {
		if (!held) return;
		held = false;
		ctx.ui.notify("settle held", "info");
		await wait(${JSON.stringify(`${gate}-parent`)});
	});
}
`);
		// The fixture's awaited handler runs before the subagent extension's suspension update.
		const p = startParent(["--session-dir", join(WORK_DIR, `settle-sessions-${aborted}`), "--no-extensions", "-e", extension, "-e", fileURLToPath(new URL("..", import.meta.url))]);
		current = p;
		try {
			await p.call({ action: "run", name: member, message: "SAY settle-result", args: ["-e", extension], waitMs: 0 });
			const { sessionFile } = (await p.request({ type: "get_state" })).data;
			const final = join(sessionFile.replace(/\.jsonl$/, ""), "subagents", member, "final.md");
			const from = p.events.length;
			p.prompt(aborted ? "HANG" : "SAY settle-parent");
			await p.waitEvent((e) => e.type === "agent_start", from);
			const stop = aborted ? p.request({ type: "abort" }) : undefined;
			await p.waitEvent((e) => e.type === "extension_ui_request" && e.message === "settle held", from);
			fs.writeFileSync(`${gate}-child`, "");
			await until(() => fs.existsSync(final));
			// The parent wrote the final reply; let its completion callback finish before releasing settlement.
			await p.request({ type: "get_state" });
			fs.writeFileSync(`${gate}-parent`, "");
			const settled = await p.waitEvent((e) => e.type === "agent_settled", from);
			assert.equal(settled.aborted, aborted);
			if (!aborted) {
				const started = await p.waitEvent((e) => e.type === "agent_start", p.events.indexOf(settled) + 1);
				await p.waitEvent((e) => e.type === "agent_settled", p.events.indexOf(started));
			}
			// RPC abort responds after Pi is idle, including any wrongly restarted run.
			if (stop) assert.equal((await stop).success, true);
			assert.equal(p.events.slice(from).filter((e) => e.type === "agent_start").length, aborted ? 1 : 2);
			const { entries } = (await p.request({ type: "get_entries" })).data;
			const results = entries.filter((e) => e.type === "custom_message" && e.customType === "subagent-result" && e.details?.id === member);
			assert.equal(results.length, 1);
			assert.match(results[0].content, /settle-result\s*$/);
		} finally {
			fs.writeFileSync(`${gate}-child`, "");
			fs.writeFileSync(`${gate}-parent`, "");
			await p.close();
		}
	});
}

await step("a result returned by a call is not delivered again", async () => {
	const from = events.length;
	const r = await call({ action: "run", name: "quick", message: "SLOW 300 SAY quick", waitMs: 10_000 });
	assert.match(r.text, /quick$/);
	await sleep(1500);
	assert.equal(notifications(from).length, 0);
});

await step("abort requires retire; with retire false, it stops a hung child, which a later footer does not repeat as running", async () => {
	const r = await call({ action: "run", name: "hanging", message: "HANG", waitMs: 500 });
	assert.match(r.text, LIVE);
	const id = idOf(r.text);
	const other = await call({ action: "run", name: "side", message: "SAY side" });
	assert.match(other.text, /\n\nside$/, "the run result already showed hanging running");
	const missing = await call({ action: "abort", name: id });
	assert.ok(missing.isError, missing.text);
	assert.match(missing.text, /abort requires retire: true or false/);
	const a = await call({ action: "abort", name: id, retire: false, when: "now" });
	assert.match(a.text, /^\[aborted\]/);
	assert.doesNotMatch(a.text, /\nTeam:/);
});

await step("a child stays a subagent when its extensions reload", async () => {
	const reloader = join(WORK_DIR, "reload-extension.ts");
	// The tool reloads the child's extensions mid-run; the model's next request lists the tools after the reload.
	fs.writeFileSync(
		reloader,
		`export default function (pi) {
	pi.registerCommand("reload-now", { handler: (_args, ctx) => ctx.reload() });
	pi.registerTool({ name: "reload_now", label: "Reload", description: "Reloads extensions.", parameters: { type: "object", properties: {} },
		async execute() {
			await pi.sendUserMessage("/reload-now", { expandPromptTemplates: true });
			return { content: [{ type: "text", text: "reloaded" }], details: undefined };
		} });
}
`,
	);
	const r = await call({ action: "run", name: "reloaded", message: "RELOAD", args: ["-e", reloader], waitMs: 30_000 });
	const tools = r.text.match(/^tools: (.*)$/m)?.[1].split(",");
	assert.ok(tools?.includes("team") && !tools.includes("subagent"), r.text);
});

await step("a child that cannot start reports an error with Pi's output", async () => {
	const r = await call({ action: "run", name: "broken", message: "SAY x", args: ["-z"], waitMs: 30_000 });
	assert.match(r.text, /^\[error\] subagent broken · 0 turns/);
	assert.match(r.text, /Pi exited \(code [1-9]/);
	assert.match(r.text, /-z/);
});

await step("owned flags, unknown names, an id argument, and status waits without name are rejected", async () => {
	const bad = await call({ action: "run", name: "owned", message: "SAY x", args: ["--session-dir=/tmp/x"] });
	assert.ok(bad.isError);
	assert.match(bad.text, /must not include --session-dir=/);
	for (const flag of ["--thinking", "--provider"]) {
		const owned = await call({ action: "run", name: "owned", message: "SAY x", args: [flag, "x"] });
		assert.ok(owned.isError, owned.text);
		assert.match(owned.text, new RegExp(`must not include ${flag};`));
	}
	const unknown = await call({ action: "status", name: "zzzzzz" });
	assert.ok(unknown.isError);
	assert.match(unknown.text, /Unknown subagent name: zzzzzz\./);
	const renamed = await call({ action: "status", id: first });
	assert.ok(renamed.isError, renamed.text);
	assert.match(renamed.text, /^Validation failed for tool "subagent"/);
	const waiting = await call({ action: "status", waitMs: 1000 });
	assert.ok(waiting.isError, waiting.text);
	assert.match(waiting.text, /status without name returns at once; to wait for any member use team wait/);
});

await step("subagent has no steer or follow_up action", async () => {
	for (const action of ["steer", "follow_up"]) {
		const r = await call({ action, name: first, message: "SAY x" });
		assert.ok(r.isError, r.text);
		assert.match(r.text, /action/);
	}
});

await step("children end with the parent session", async () => {
	await call({ action: "run", name: "last", message: "HANG", waitMs: 300 });
	const children = childPids(parent.child.pid);
	assert.ok(children.length > 0, "no child process found");
	await parent.close();
	await sleep(5000);
	assert.deepEqual(children.filter(alive), []);
});

await step("a session without a session file hires members", async () => {
	const bare = startParent(["--no-session"]);
	current = bare;
	try {
		assert.match((await bare.call({ action: "run", name: "solo", message: "SAY solo" })).text, /^\[settled\] subagent solo.*solo$/s);
	} finally {
		await bare.close();
	}
});

const busyExtension = join(WORK_DIR, "busy-extension.ts");
const preflightReady = join(WORK_DIR, "preflight-ready");
const preflightRelease = join(WORK_DIR, "preflight-release");
fs.writeFileSync(
	busyExtension,
	`import { existsSync, writeFileSync } from "node:fs";
export default function (pi) {
	// Loaded after the subagent extension, so compaction stays busy after that extension's handler ran.
	pi.on("session_compact", () => new Promise((done) => setTimeout(done, 1000)));
	pi.registerCommand("tree-now", { handler: async (_args, ctx) => {
		const first = ctx.sessionManager.getBranch().find((e) => e.type === "message" && e.message.role === "user");
		await ctx.navigateTree(first.id, { summarize: true, customInstructions: "SLOW 8000" });
		ctx.ui.notify("navigated", "info");
	} });
	pi.registerCommand("tree-back", { handler: async (_args, ctx) => {
		const digest = ctx.sessionManager.getBranch().findLast((e) => e.type === "custom_message" && e.customType === "team-notice");
		await ctx.navigateTree(digest.parentId, { summarize: false });
		ctx.ui.notify("navigated back", "info");
	} });
	// "<id> [ms]": with ms, the abandoned branch is summarized after ms.
	pi.registerCommand("tree-to", { handler: async (args, ctx) => {
		const [id, ms] = args.trim().split(" ");
		await ctx.navigateTree(id, ms ? { summarize: true, customInstructions: \`SLOW \${ms}\` } : { summarize: false });
		ctx.ui.notify(\`navigated to \${id}\`, "info");
	} });
	// Appends the custom message that the JSON argument describes.
	pi.registerCommand("deliver", { handler: async (args, ctx) => {
		pi.sendMessage(JSON.parse(args), { triggerTurn: false });
		ctx.ui.notify("delivered", "info");
	} });
	// Holds this prompt's start after the subagent extension's handler ran until released.
	pi.on("before_agent_start", async (event) => {
		if (event.prompt !== "SAY preflight") return;
		writeFileSync(${JSON.stringify(preflightReady)}, "");
		while (!existsSync(${JSON.stringify(preflightRelease)})) await new Promise((done) => setTimeout(done, 20));
	});
}
`,
);
/**
 * A result that arrives while an idle parent is busy outside a run, from `busy` until the event `done` matches,
 * wakes the parent afterwards. Returns that event.
 */
const wakesAfter = async (busy, done) => {
	// Pi loads -e extensions in order, ahead of those from settings.
	const idle = startParent(["--session-dir", join(WORK_DIR, "sessions"), "--no-extensions", "-e", fileURLToPath(new URL("..", import.meta.url)), "-e", busyExtension]);
	current = idle;
	try {
		await idle.say("SAY before");
		// Past Pi's 20000 kept tokens, so compaction summarizes the message before it.
		await idle.say("x".repeat(100_000));
		const id = idOf((await idle.call({ action: "run", name: "late", message: "SLOW 3000 SAY late", waitMs: 0 })).text);
		const from = idle.events.length;
		busy(idle);
		const queued = await idle.waitEvent((e) => e.type === "extension_ui_request" && e.message === `subagent ${id}: result waiting for the main agent`, from);
		const ended = await idle.waitEvent(done, from);
		const end = idle.events.indexOf(ended);
		assert.ok(idle.events.indexOf(queued) < end, "the result came after the parent was done");
		const note = await idle.waitMessage("subagent-result", end, 5000);
		assert.match(note.content, /late$/);
		await idle.waitEvent((e) => e.type === "agent_start", end);
		await idle.waitEvent((e) => e.type === "agent_settled", end);
		return ended;
	} finally {
		await idle.close();
	}
};

await step("a result that arrives while an idle parent compacts wakes it when compaction ends", async () => {
	const ended = await wakesAfter(
		(idle) => idle.send({ type: "compact", customInstructions: "SLOW 8000" }),
		(e) => e.type === "compaction_end",
	);
	assert.ok(ended.result, ended.errorMessage);
});

await step("a result that arrives while an idle parent summarizes a tree branch wakes it when navigation ends", async () => {
	await wakesAfter(
		(idle) => idle.prompt("/tree-now"),
		(e) => e.type === "extension_ui_request" && e.message === "navigated",
	);
});

await step("after the main agent moves back in the session tree past a digest, the next digest lists those posts again", async () => {
	const back = startParent(["--session-dir", join(WORK_DIR, "sessions"), "--no-extensions", "-e", fileURLToPath(new URL("..", import.meta.url)), "-e", busyExtension]);
	current = back;
	const digests = (from) => back.messages(from).filter((m) => m.customType === "team-notice").map((m) => m.content);
	try {
		let from = back.events.length;
		const r = await back.call({ action: "run", name: "sierra", message: `TEAM ${JSON.stringify({ action: "send", title: "sierra news", body: "sierra news" })}` });
		const digest = `[team] Board: 1 new post — #${r.text.match(/team: Posted #(\d+)\./)[1]} sierra: sierra news (team history).`;
		assert.deepEqual(digests(from), [digest]);
		from = back.events.length;
		back.prompt("/tree-back");
		await back.waitEvent((e) => e.type === "extension_ui_request" && e.message === "navigated back", from);
		from = back.events.length;
		await back.call({ action: "members" }, "team");
		assert.deepEqual(digests(from), [digest]);
	} finally {
		await back.close();
	}
});

const team = startParent(["--session-dir", join(WORK_DIR, "team-sessions")]);
current = team;
const run = (args) => team.call({ action: "run", ...args });
const teamCall = (args) => team.call(args, "team");
const TEAM = (args) => `TEAM ${JSON.stringify(args)}`;
const TEAMS = (steps) => `TEAMS ${steps.map((args) => JSON.stringify(args)).join(" || ")}`;
/** Waits until member `id` has finished its run and returns the last status text; a status call returns early when other results arrive. */
const finished = async (id) => {
	for (let i = 0; i < 10; i++) {
		const status = (await team.call({ action: "status", name: id, waitMs: 30_000 })).text;
		if (!status.startsWith("[running]")) return status;
	}
	throw new Error(`${id} did not finish`);
};
/**
 * Member `id`'s final report on its run after event index `from`. A member can finish before a status call starts
 * waiting; its result then arrives as a subagent-result message instead.
 */
const report = async (id, from) => {
	const status = await finished(id);
	if (!status.includes("Its result was sent to you as a subagent-result message.")) return status;
	const note = await team.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === id, from);
	return trimmed(asMessage(note)).content;
};

await step("run requires a valid name, a one-line description, and args that keep the team tool", async () => {
	for (const [args, error] of [
		[{ message: "SAY x" }, /requires name/],
		[{ name: "nodesc", description: undefined, message: "SAY x" }, /requires description/],
		[{ name: "nodesc", description: "  ", message: "SAY x" }, /requires description/],
		[{ name: "nodesc", description: "x".repeat(101), message: "SAY x" }, /description is 101 characters, over 100/],
		[{ name: "nodesc", description: "two\nlines", message: "SAY x" }, /one line of at most 100 characters/],
		[{ name: "toolless", args: ["--tools", "read"], message: "SAY x" }, /remove the team tool/],
		[{ name: "main", message: "SAY x" }, /reserved/],
		[{ name: "Bad_Name", message: "SAY x" }, /name must match/],
	]) {
		const r = await run(args);
		assert.ok(r.isError, r.text);
		assert.match(r.text, error);
	}
});

await step("a mention reaches a running member's next request and does not wake a stopped one; a direct message from the main agent does", async () => {
	const beta = await run({ name: "beta", description: "answers as beta", message: "SAY beta here" });
	assert.match(beta.text, /^\[settled\] subagent beta · fake\/fake-model:off · 1 turns/);
	const children = requestsBy("beta").length;
	const typo = await teamCall({ action: "send", title: "x", body: "x", mentions: ["all", "typo"] });
	assert.ok(typo.isError);
	assert.match(typo.text, /Unknown member: typo/);
	const alpha = await run({ name: "alpha", description: "lists the team", message: `SLOW 3000 ${TEAM({ action: "members" })}`, waitMs: 0 });
	assert.match(alpha.text, LIVE);
	await until(() => requestsBy("alpha").length > 0);
	const preamble = requestsBy("alpha")[0].messages.find((m) => rawText(m).startsWith("[team] You are alpha,"));
	assert.match(plain(rawText(preamble)), /\n- main: main agent\n- beta: stopped — answers as beta\n- alpha: running — lists the team\n/);
	assert.match(
		rawText(preamble),
		/\nUse team send to hand results to whoever needs them and to coordinate\. In this run, your direct messages wake stopped members, each for a full run; post news that can wait on the board with a title, mentioning them, and they read it in full when they next run\.\nSend a message only when it gives its recipients something they need: a result, a question, a decision, or a blocker\. Do not send messages that only acknowledge or repeat what they already have\.\nCheck what team send returns: if a recipient was not woken, say so in your final reply\.\n/,
	);
	assert.match(plain(rawText(preamble)), /\nYour final reply goes to main\. Keep it short: for what you already sent with team send, name the #seq instead of repeating it\.\n\n/);
	const sent = await teamCall({ action: "send", title: "hello both", body: "hello both", mentions: ["alpha", "beta"] });
	assert.match(plain(sent.text), /^Sent #\d+ to alpha \(running\), beta \(stopped; board posts do not wake\)\.$/);
	const done = await team.call({ action: "status", name: "alpha", waitMs: 30_000 });
	assert.match(plain(done.text), /^\[settled\] subagent alpha.*team: Members:\n- main: main agent\n- beta: stopped — answers as beta\n- alpha: running — lists the team\n/s);
	assert.equal(plain((await teamCall({ action: "members" })).text), "Members:\n- main: main agent\n- beta: stopped — answers as beta\n- alpha: stopped — lists the team\nTopic: (none)");
	const next = requestsBy("alpha").at(-1).messages;
	assert.equal(next.at(-2).role, "tool");
	assert.match(text(next.at(-1)), /^\[team #\d+\] main → #team, mentions you, beta: hello both\nhello both$/);
	await sleep(1000);
	assert.equal(requestsBy("beta").length, children, "a board post woke a stopped member");
	const mark = team.events.length;
	const woke = await teamCall({ action: "send", to: "beta", body: "SAY beta again" });
	assert.match(plain(woke.text), /^Sent #\d+ to beta \(woken\)\.$/);
	assert.match(await report("beta", mark), /beta again$/);
	const start = requestsBy("beta").at(-1).messages.at(-1);
	// alpha joined after beta's first run, so beta's digest holds alpha's join announcement.
	assert.match(
		text(start),
		/^\[team\] You are beta,[\s\S]*\[team #\d+\] main → #team, mentions alpha, you: hello both\nhello both\n\n\[team #\d+\] main → you \(direct\):\nSAY beta again\n\n\[team\] Board: 1 new post — #\d+ main: joined: alpha — lists the team \(team history\)\.$/,
	);
	const again = await run({ name: "beta", message: "SAY x" });
	assert.ok(again.isError);
	assert.match(again.text, /beta is already a member; send it a direct message with team send/);
});

await step("a direct message between two members is invisible to a third member; the main agent reads it", async () => {
	await run({ name: "eve", message: TEAM({ action: "wait", ms: 60_000 }), waitMs: 0 });
	await until(() => requestsBy("eve").length > 0);
	await run({ name: "carol", message: TEAM({ action: "send", to: "eve", body: "secret plan" }), waitMs: 0 });
	for (const id of ["carol", "eve"]) await finished(id);
	const sent = requestsBy("carol").at(-1).messages.findLast((m) => m.role === "tool");
	assert.match(plain(rawText(sent)), /^Sent #\d+ to eve \(running\)\.$/);
	const board = await run({ name: "gamma", message: TEAM({ action: "history" }) });
	assert.match(board.text, /hello both/);
	assert.doesNotMatch(board.text, /secret plan/);
	let mark = team.events.length;
	await teamCall({ action: "send", to: "gamma", body: TEAM({ action: "history", with: "carol" }) });
	assert.match(await report("gamma", mark), /team: No messages\.$/);
	mark = team.events.length;
	await teamCall({ action: "send", to: "eve", body: TEAM({ action: "history", with: "carol", query: "SECRET" }) });
	assert.match(await report("eve", mark), /\[team #\d+\] carol → you \(direct\):\nsecret plan$/);
	const main = await teamCall({ action: "history", with: "carol" });
	assert.match(main.text, /^\[team #\d+\] carol → eve \(direct\):\nsecret plan$/);
});

await step("a direct message to several members is one message that each gets and wakes; only its participants see it", async () => {
	await run({ name: "ann", message: TEAM({ action: "wait", ms: 60_000 }), waitMs: 0 });
	await until(() => requestsBy("ann").length > 0);
	await run({ name: "bob", message: "SAY bob ready" });
	let mark = team.events.length;
	const sent = await teamCall({ action: "send", to: ["ann", "bob"], body: "SAY to both" });
	const seq = plain(sent.text).match(/^Sent #(\d+) to ann \(running\), bob \(woken\)\.$/)?.[1] ?? assert.fail(plain(sent.text));
	assert.match(await report("bob", mark), /to both$/);
	assert.match(rawText(requestsBy("bob").at(-1).messages.at(-1)), new RegExp(`\\[team #${seq}\\] main → ann, you \\(direct\\):\\nSAY to both\\n`));
	await finished("ann");
	assert.ok(requestsBy("ann").at(-1).messages.some((m) => text(m) === `[team #${seq}] main → you, bob (direct):\nSAY to both`), "ann did not get it");
	assert.equal((await teamCall({ action: "history", with: "ann" })).text, `[team #${seq}] you → ann, bob (direct):\nSAY to both`);
	// A recipient reads it with the other recipient; a member outside it does not.
	mark = team.events.length;
	await teamCall({ action: "send", to: "bob", body: TEAM({ action: "history", with: "ann" }) });
	assert.match(await report("bob", mark), new RegExp(`team: \\[team #${seq}\\] main → ann, you \\(direct\\):\\nSAY to both$`));
	assert.match((await run({ name: "cid", message: TEAM({ action: "history", with: "ann" }) })).text, /team: No messages\.$/);
});

await step("a direct reply to a member's direct message also goes to its author, who reads it in history", async () => {
	const from = team.events.length;
	await run({ name: "dot", message: TEAM({ action: "send", to: "main", body: "question for main" }) });
	const asked = (await team.waitMessage("team-message", from)).details.seq;
	// run returns early when dot's message arrives.
	await finished("dot");
	let mark = team.events.length;
	const sent = await teamCall({ action: "send", to: ["ann"], replyTo: asked, body: "SAY answered" });
	const seq = plain(sent.text).match(/^Sent #(\d+) to ann \(woken\), dot \(woken\)\.$/)?.[1] ?? assert.fail(plain(sent.text));
	const reply = (viewer) => `[team #${seq}] ${viewer} → ann, dot (direct), replying to #${asked}:\nSAY answered`;
	for (const id of ["ann", "dot"]) assert.match(plain(await report(id, mark)), /\n\nanswered$/);
	assert.ok((await teamCall({ action: "history", with: "dot" })).text.includes(reply("you")), "main's history lacks the reply");
	mark = team.events.length;
	await teamCall({ action: "send", to: "dot", body: TEAM({ action: "history", with: "main" }) });
	assert.ok((await report("dot", mark)).includes(reply("main").replace("dot (direct)", "you (direct)")), "dot's history lacks the reply");
});

await step("a direct message names each recipient once, never its sender, and only members", async () => {
	for (const [to, error] of [
		[[], /to names at least one recipient/],
		[["ann", "ann"], /to names ann twice/],
		[["ann", "main"], /you cannot send a message to yourself/],
		[["ann", "nobody"], /Unknown member: nobody/],
		[["all"], /Unknown member: all/],
		// One string naming several recipients, as some models send them.
		['["ann", "nobody"]', /Unknown member: nobody\./],
		['"nobody"', /Unknown member: nobody\./],
		["ann, ann", /to names ann twice/],
		["", /to names at least one recipient/],
	]) {
		const r = await teamCall({ action: "send", to, body: "x" });
		assert.ok(r.isError, r.text);
		assert.match(r.text, error);
	}
});

await step("a board post requires a one-line title of at most 100 characters; a direct message and a reply take none", async () => {
	for (const [params, error] of [
		[{ body: "x" }, /a board post requires title: one line of at most 100 characters/],
		[{ title: " ", body: "x" }, /a board post requires title: one line of at most 100 characters/],
		[{ title: "two\nlines", body: "x" }, /title must be one line of at most 100 characters/],
		[{ title: "t".repeat(101), body: "x" }, /title is 101 characters, over 100; put the details in the body/],
		[{ to: "ann", title: "x", body: "x" }, /title applies to board posts; a direct message has only a body/],
		[{ title: "x", body: "x", replyTo: 1 }, /title names a thread; a reply has only a body/],
		[{ to: "ann", title: "x", body: "x", replyTo: 1 }, /title names a thread; a reply has only a body/],
	]) {
		const r = await teamCall({ action: "send", ...params });
		assert.ok(r.isError, r.text);
		assert.match(r.text, error);
	}
});

await step("a direct message can answer a board post and also goes to its author; a board post cannot answer a direct message", async () => {
	const posted = await run({ name: "asker", message: TEAM({ action: "send", title: "Who takes the parser?", body: "The parser needs an owner." }) });
	const post = posted.text.match(/team: Posted #(\d+)\./)?.[1] ?? assert.fail(posted.text);
	const mark = team.events.length;
	const sent = await teamCall({ action: "send", to: "ann", replyTo: Number(post), body: "SAY taken" });
	const seq = plain(sent.text).match(/^Sent #(\d+) to ann \(woken\), asker \(woken\)\.$/)?.[1] ?? assert.fail(plain(sent.text));
	for (const id of ["ann", "asker"]) assert.match(await report(id, mark), /taken/);
	assert.match(rawText(requestsBy("asker").at(-1).messages.at(-1)), new RegExp(`\\[team #${seq}\\] main → ann, you \\(direct\\), replying to #${post} "Who takes the parser\\?":\\nSAY taken\\n`));
	assert.match((await teamCall({ action: "history" })).text, new RegExp(`\\[team #${post}\\] asker → #team: Who takes the parser\\?\\nThe parser needs an owner\\.`));
	const r = await teamCall({ action: "send", body: "x", replyTo: Number(seq) });
	assert.ok(r.isError, r.text);
	assert.equal(r.text, `#${seq} is a direct message; a board post replies only to a board post, so answer it with to`);
});

await step("a message that arrives while a member writes its final reply continues the same run", async () => {
	await run({ name: "settler", message: "SLOW 3000 SAY first answer", waitMs: 0 });
	await until(() => requestsBy("settler").length > 0);
	const sent = await teamCall({ action: "send", to: "settler", body: "late news" });
	assert.match(plain(sent.text), /^Sent #\d+ to settler \(running\)\.$/);
	const done = await team.call({ action: "status", name: "settler", waitMs: 30_000 });
	// The usage of both replies of the run.
	assert.match(done.text, /^\[settled\] subagent settler · fake\/fake-model:off · 2 turns · \d+s · 1K in · 400 out · 2K cached · \$0\.52 · ctx 1\.7K\/111\.6K 2%\n.*notified$/s);
	const last = requestsBy("settler").at(-1).messages;
	assert.equal(text(last.at(-2)), "first answer");
	assert.match(text(last.at(-1)), /^\[team #\d+\] main → you \(direct\):\nlate news$/);
});

await step("a member's direct message wakes a stopped member, whose final reply goes back to it as a team message", async () => {
	const from = team.events.length;
	const r = await run({ name: "waker", message: TEAMS([{ action: "send", to: "beta", body: "SAY for waker" }, { action: "wait", ms: 60_000 }]), waitMs: 60_000 });
	assert.match(plain(r.text), /^\[settled\] subagent waker.*team: 1 team message\(s\) for you follow this result\.$/s);
	const seen = requestsBy("waker").at(-1).messages;
	assert.ok(seen.some((m) => m.role === "tool" && /^Sent #\d+ to beta \(woken\)\.$/.test(plain(rawText(m)))), "beta was not woken");
	assert.match(text(seen.at(-1)), /^\[team #\d+\] beta → you \(direct\):\nFinal reply of beta \(settled\); full text: .*final\.md\n\nfor waker$/);
	const note = requestsBy("beta").at(-1).messages.findLast((m) => m.role === "user" && !isTeam(m));
	assert.equal(rawText(note), "waker sent you a team message. Act on your team messages.");
	const rules = rawText(requestsBy("beta").at(-1).messages.findLast((m) => rawText(m).startsWith("[team] You are beta,")));
	assert.match(
		rules,
		/\nUse team send to hand results to whoever needs them and to coordinate\. In this run, your direct messages cannot wake stopped members, and a direct message to one tells the main agent; post news that can wait on the board with a title, mentioning them, and they read it in full when they next run\.\n/,
	);
	assert.match(
		rules,
		/\nYour final reply goes to waker, or to main if waker has stopped by then\. Keep it short: for what you already sent to waker or posted on the board, name the #seq; write out anything else\.\n\n/,
	);
	assert.ok(!team.messages(from).some((m) => m.customType === "subagent-result" && /subagent beta/.test(m.content)), "beta's result reached main");
	assert.match((await team.call({ action: "status", name: "beta" })).text, /Its result was sent to waker as team message #\d+\./);
});

await step("a woken member's final reply reaches the main agent when its waker has stopped", async () => {
	const from = team.events.length;
	const r = await run({ name: "quitter", message: TEAM({ action: "send", to: "beta", body: "SLOW 3000 SAY for quitter" }) });
	assert.match(plain(r.text), /team: Sent #\d+ to beta \(woken\)\.$/);
	const note = await team.waitMessage("subagent-result", from);
	assert.match(note.content, /^\[settled\] subagent beta[^\n]*\n\n\(woken by quitter; quitter had stopped\)\n\nfor quitter$/);
	await team.waitEvent((e) => e.type === "agent_settled", note.at);
});

await step("a run woken by a member cannot wake others; a notice that starts a turn tells the main agent, which can wake the recipient", async () => {
	await run({ name: "relay", message: "SAY relay ready" });
	await run({ name: "sink", message: "SAY sink ready" });
	const from = team.events.length;
	const relayed = TEAM({ action: "send", to: "sink", body: "SAY sink got it" });
	await run({ name: "origin", message: TEAMS([{ action: "send", to: "relay", body: relayed }, { action: "wait", ms: 60_000 }]), waitMs: 0 });
	const idle = team.events.length;
	const notice = await team.waitMessage("team-notice", from);
	assert.match(
		notice.content,
		/^\[team\] #(\d+) relay → sink is waiting in sink's inbox: sink is stopped, and relay's run cannot wake it\. If and when you think sink should run, send it a short direct message: that wakes it, and it reads #\1 itself, so you need not repeat it\.$/,
	);
	// A triggered turn emits agent_start before its message; the idle main agent's turn starts with the notice.
	assert.ok(team.events.slice(idle, notice.at).some((e) => e.type === "agent_start"), "the notice started no turn");
	// origin's result comes after relay's final reply reached origin.
	const result = await team.waitMessage("subagent-result", from);
	assert.match(result.content, /^\[settled\] subagent origin/);
	await team.waitEvent((e) => e.type === "agent_settled", result.at);
	const sendResult = requestsBy("relay").at(-1).messages.findLast((m) => m.role === "tool");
	assert.equal(plain(rawText(sendResult)), `Sent #${notice.content.match(/#(\d+)/)[1]} to sink (stopped, not woken: your run was started by origin's message, so it cannot start others; the main agent was told).`);
	const mark = team.events.length;
	const woke = await teamCall({ action: "send", to: "sink", body: "SAY sink woken" });
	assert.match(plain(woke.text), /\(woken\)\.$/);
	assert.match(await report("sink", mark), /sink woken$/);
	assert.match(
		text(requestsBy("sink").at(-1).messages.at(-1)),
		/\[team #\d+\] relay → you \(direct\):\nSAY sink got it\n\n\[team #\d+\] main → you \(direct\):\nSAY sink woken\n\n\[team\] Board: 1 new post — #\d+ main: joined: origin — test member \(team history\)\.$/,
	);
});

await step("a direct message to several members from a run woken by a member wakes none of them and tells the main agent about each", async () => {
	await run({ name: "ray", message: "SAY ray ready" });
	const from = team.events.length;
	const relayed = TEAM({ action: "send", to: ["ann", "bob"], body: "SAY not woken" });
	await run({ name: "orin", message: TEAMS([{ action: "send", to: "ray", body: relayed }, { action: "wait", ms: 60_000 }]), waitMs: 0 });
	const result = await team.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "orin", from);
	await team.waitEvent((e) => e.type === "agent_settled", team.events.indexOf(result));
	const sendResult = rawText(requestsBy("ray").at(-1).messages.findLast((m) => m.role === "tool"));
	const seq = sendResult.match(/^Sent #(\d+) /)?.[1] ?? assert.fail(sendResult);
	const why = "stopped, not woken: your run was started by orin's message, so it cannot start others; the main agent was told";
	assert.equal(plain(sendResult), `Sent #${seq} to ann (${why}), bob (${why}).`);
	assert.deepEqual(
		team.messages(from).filter((m) => m.customType === "team-notice" && m.content.startsWith(`[team] #${seq} `)).map((m) => m.content.match(/→ (\w+) is waiting/)[1]),
		["ann", "bob"],
	);
});

for (const stopped of [false, true]) {
	await step(`a ${stopped ? "stopped" : "running"} member the main agent aborted wakes only for the main agent's direct message`, async () => {
		const name = stopped ? "locked-stopped" : "locked";
		const sender = stopped ? "knocker-stopped" : "knocker";
		await run({ name, message: stopped ? "SAY ready" : "HANG", waitMs: stopped ? 30_000 : 300 });
		assert.match((await team.call({ action: "abort", name: name, retire: false, when: "now" })).text, stopped ? /^\[settled\]/ : /^\[aborted\]/);
		const before = requestsBy(name).length;
		const from = team.events.length;
		// The notice ends run's wait, as a team message does, and joins the session after that tool call.
		const knock = await run({ name: sender, message: TEAM({ action: "send", to: name, body: "SAY knocked" }) });
		assert.match(knock.text, /Returned early: subagent messages follow this result\./);
		const notice = await team.waitMessage("team-notice", from, 1000);
		assert.ok(notice.content.includes(`${sender} → ${name} is waiting in ${name}'s inbox: you stopped ${name} with abort, so ${sender}'s message cannot wake it.`), notice.content);
		const toolEnd = team.events.findIndex((e, i) => i >= from && e.type === "tool_execution_end");
		const settled = team.events.findIndex((e, i) => i > toolEnd && e.type === "agent_settled");
		assert.ok(toolEnd < notice.at && notice.at < settled, "the notice did not join after the tool call");
		assert.ok((plain(await report(sender, from))).includes(`to ${name} (stopped, not woken: the main agent stopped it; the main agent was told).`));
		assert.equal(requestsBy(name).length, before, "the member's message woke the aborted recipient");
		const mark = team.events.length;
		const woke = await teamCall({ action: "send", to: name, body: "SAY unlocked" });
		assert.ok(plain(woke.text).endsWith(`to ${name} (woken).`), woke.text);
		assert.match(await report(name, mark), /^\[settled\] subagent .*unlocked$/s);
	});
}

await step("abort stops a woken member before its run starts; extension notices from the run show in its result", async () => {
	const slow = join(WORK_DIR, "slow-start-extension.ts");
	fs.writeFileSync(
		slow,
		'export default function (pi) { pi.on("before_agent_start", async (_event, ctx) => { ctx.ui.notify("starting slowly", "warning"); await new Promise((done) => setTimeout(done, 3000)); }); pi.on("turn_start", (_event, ctx) => ctx.ui.notify("turn started", "info")); }\n',
	);
	const ready = await run({ name: "late", message: "SAY late ready", args: ["-e", slow] });
	assert.match(ready.text, /^\[settled\] subagent late[^\n]*\n\nNotices: turn started\n\nlate ready/);
	const before = requestsBy("late").length;
	assert.match(plain((await teamCall({ action: "send", to: "late", body: "SAY should not run" })).text), /\(woken\)\.$/);
	const started = Date.now();
	assert.match((await team.call({ action: "abort", name: "late", retire: false })).text, /^\[aborted\] subagent late/);
	assert.ok(Date.now() - started < 8000, "abort waited for the kill timeout");
	await sleep(4000);
	assert.equal(requestsBy("late").length, before, "the aborted run reached the model");
});

await step("abort with retire true removes a stopped member from the team and lists its unread direct messages", async () => {
	await run({ name: "retiree", description: "leaves the team", message: "HANG", waitMs: 300 });
	assert.match((await team.call({ action: "abort", name: "retiree", retire: false, when: "now" })).text, /^\[aborted\] subagent retiree/);
	// A member's direct message to the locked member waits in its inbox.
	const from = team.events.length;
	await run({ name: "doorman", message: TEAM({ action: "send", to: "retiree", body: "SAY never read" }), waitMs: 0 });
	const seq = (await team.waitMessage("team-notice", from)).content.match(/^\[team\] #(\d+) doorman → retiree is waiting/)?.[1] ?? assert.fail("no notice");
	await finished("doorman");
	const retired = await team.call({ action: "abort", name: "retiree", retire: true });
	assert.match(
		retired.text,
		new RegExp(`^retiree is retired: it left the team; its session and final\\.md stay\\. retiree had 1 unread message: #${seq}\\.\\n\\n\\[aborted\\] subagent retiree`),
	);
	assert.doesNotMatch((await teamCall({ action: "members" })).text, /retiree/);
	assert.doesNotMatch((await team.call({ action: "status" })).text, /retiree/);
	const later = await team.call({ action: "status", name: "retiree" });
	assert.match(later.text, /^\[aborted\] subagent retiree/);
	// The member was locked and holds an unread message, yet nothing wakes it once retired.
	for (const shown of [retired.text, later.text]) assert.doesNotMatch(shown, /wakes it/);
	await run({ name: "newbie", message: "SAY newbie here" });
	const preamble = rawText(requestsBy("newbie")[0].messages.find((m) => rawText(m).startsWith("[team] You are newbie,")));
	assert.match(preamble, /\n- doorman: /);
	assert.doesNotMatch(preamble, /^- retiree:/m);
	for (const [r, error] of [
		[await teamCall({ action: "send", to: "retiree", body: "x" }), /retiree is retired/],
		[await teamCall({ action: "send", title: "x", body: "x", mentions: ["retiree"] }), /retiree is retired/],
		[await run({ name: "retiree", message: "SAY x" }), /retiree is retired/],
		[await team.call({ action: "compact", name: "retiree" }), /retiree is retired/],
		[await team.call({ action: "abort", name: "retiree", retire: true }), /retiree is retired/],
	]) {
		assert.ok(r.isError, r.text);
		assert.match(r.text, error);
	}
	// mentions all leaves a retired member out.
	assert.doesNotMatch((await teamCall({ action: "send", title: "to everyone", body: "to everyone", mentions: ["all"] })).text, /retiree/);
});

await step("wait returns early when a message arrives, and the message follows the tool result; an unmentioned board post does not end it", async () => {
	await run({ name: "delta", message: TEAM({ action: "wait", ms: 60_000 }), waitMs: 0 });
	await until(() => requestsBy("delta").length > 0);
	await sleep(1000);
	const started = Date.now();
	const posted = (await teamCall({ action: "send", title: "not for delta", body: "not for delta" })).text.match(/^Posted #(\d+)\./)[1];
	await sleep(1500);
	assert.match((await team.call({ action: "status", name: "delta", waitMs: 0 })).text, /^\[running\] .* · team \d+s · /);
	await teamCall({ action: "send", to: "delta", body: "wake up" });
	// delta can finish before a status call starts waiting; that call then finds the result already sent as a message.
	await finished("delta");
	assert.ok(Date.now() - started < 20_000, "the wait was not cut short");
	const next = requestsBy("delta").at(-1).messages;
	assert.equal(next.at(-3).role, "tool");
	assert.equal(plain(rawText(next.at(-3))), "1 team message(s) for you follow this result.");
	assert.match(text(next.at(-2)), /^\[team #\d+\] main → you \(direct\):\nwake up$/);
	assert.equal(text(next.at(-1)), `[team] Board: 1 new post — #${posted} main: not for delta (team history).`);
});

await step("a team message wakes an idle main agent", async () => {
	await run({ name: "echo", message: `SLOW 2000 ${TEAM({ action: "send", to: "main", body: "note for main" })}`, waitMs: 0 });
	const idle = team.events.length;
	const note = await team.waitMessage("team-message", idle);
	assert.match(note.content, /^\[team #\d+\] echo → you \(direct\):\nnote for main$/);
	assert.equal(note.details.from, "echo");
	await team.waitEvent((e) => e.type === "agent_start", idle);
	await team.waitMessage("subagent-result", idle);
	await team.waitEvent((e) => e.type === "agent_settled", team.events.length - 1);
});

await step("a member's final result stays behind its team messages", async () => {
	const from = team.events.length;
	const r = await run({ name: "foxtrot", message: TEAM({ action: "send", to: "main", body: "before the result" }), waitMs: 30_000 });
	assert.doesNotMatch(r.text, /team: Sent/);
	await team.waitMessage("subagent-result", from);
	assert.deepEqual(
		team.messages(from).map((m) => m.customType),
		["team-message", "subagent-result"],
	);
	await team.waitEvent((e) => e.type === "agent_settled", team.events.length - 1);
});

const DIGEST = /^\[team\] Board: /;

await step("a running member gets an unmentioned board post as a digest line after its next tool results", async () => {
	await run({ name: "kilo", message: `SLOW 3000 ${TEAM({ action: "members" })}`, waitMs: 0 });
	await until(() => requestsBy("kilo").length > 0);
	const posted = await teamCall({ action: "send", title: "board news for everyone", body: "board news\nfor   everyone" });
	const seq = posted.text.match(/^Posted #(\d+)\./)[1];
	await finished("kilo");
	const next = requestsBy("kilo").at(-1).messages;
	assert.equal(next.at(-2).role, "tool");
	assert.equal(text(next.at(-1)), `[team] Board: 1 new post — #${seq} main: board news for everyone (team history).`);
	assert.ok(!next.some((m) => rawText(m).includes("main → #team")), "the full post was delivered");
});

await step("hiring posts a join announcement that a running member gets in its digest; neither the new member's digest nor the main agent's lists it", async () => {
	await run({ name: "papa", message: `SLOW 3000 ${TEAM({ action: "members" })}`, waitMs: 0 });
	await until(() => requestsBy("papa").length > 0);
	const from = team.events.length;
	await run({ name: "quebec", description: "joins while papa works", message: "SAY quebec here" });
	const post = (await teamCall({ action: "history", query: "joined: quebec" })).text;
	const seq = post.match(/^\[team #(\d+)\] you → #team: joined: quebec — joins while papa works\njoined: quebec — joins while papa works$/)?.[1];
	assert.ok(seq, post);
	await finished("papa");
	const next = requestsBy("papa").at(-1).messages;
	assert.equal(next.at(-2).role, "tool");
	assert.equal(text(next.at(-1)), `[team] Board: 1 new post — #${seq} main: joined: quebec — joins while papa works (team history).`);
	assert.ok(requestsBy("quebec")[0].messages.some((m) => rawText(m).includes("[team] Board:")), "the new member got no digest of the board before it joined");
	assert.ok(!requestsBy("quebec").some((body) => body.messages.some((m) => rawText(m).includes("joined: quebec"))), "the new member got a digest of its own join post");
	assert.ok(!team.messages(from).some((m) => m.customType === "team-notice"), "the main agent got a digest of its own post");
});

await step("a digest alone does not continue a run at settle, and a board post does not wake a stopped member", async () => {
	await run({ name: "lima", message: "SLOW 3000 SAY lima done", waitMs: 0 });
	await until(() => requestsBy("lima").length > 0);
	await teamCall({ action: "send", title: "while lima writes", body: "while lima writes" });
	await finished("lima");
	assert.match((await team.call({ action: "status", name: "lima" })).text, /^\[settled\] subagent lima · fake\/fake-model:off · 1 turns/);
	const before = requestsBy("lima").length;
	assert.equal(before, 1);
	assert.match((await teamCall({ action: "send", title: "lima is stopped", body: "lima is stopped" })).text, /^Posted #\d+\. It notified nobody; members see it in history\.$/);
	await sleep(1000);
	assert.equal(requestsBy("lima").length, before, "a board post woke a stopped member");
});

await step("a member woken by a direct message acts on it, and its run-start message holds the digest of the posts it missed", async () => {
	const mark = team.events.length;
	assert.match(plain((await teamCall({ action: "send", to: "lima", body: "SAY lima woken" })).text), /\(woken\)\.$/);
	assert.match(await report("lima", mark), /^\[settled\] subagent lima[^\n]*\n\nlima woken$/);
	assert.match(
		text(requestsBy("lima").at(-1).messages.at(-1)),
		/\[team #\d+\] main → you \(direct\):\nSAY lima woken\n\n\[team\] Board: 2 new posts — #\d+ main: while lima writes; #\d+ main: lima is stopped \(team history\)\.$/,
	);
});

await step("after team history on the board, no digest repeats those posts", async () => {
	await run({ name: "mike", message: `SLOW 3000 ${TEAMS([{ action: "history", limit: 1 }, { action: "members" }])}`, waitMs: 0 });
	await until(() => requestsBy("mike").length > 0);
	await teamCall({ action: "send", title: "read in history", body: "read in history" });
	await finished("mike");
	const seenBy = requestsBy("mike");
	assert.equal(seenBy.length, 3);
	assert.match(rawText(seenBy[1].messages.at(-1)), /main → #team: read in history\nread in history\n\nMore: history before=\d+\.$/);
	assert.ok(!seenBy.some((body) => body.messages.some((m) => DIGEST.test(rawText(m)))), "a digest repeated posts read in history");
});

await step("a member's history marks only the posts it shows; the next digest lists the other unseen posts and how to read the earlier ones", async () => {
	await run({ name: "xray", message: `SLOW 3000 ${TEAMS([{ action: "history", limit: 1 }, { action: "members" }])}`, waitMs: 0 });
	await until(() => requestsBy("xray").length > 0);
	const seqs = [];
	// The digest shows each title in full, a 100-character one included.
	const titles = ["post 1", "post 2", `post 3 ${"x".repeat(93)}`, "post 4", "post 5", "post 6", "post 7"];
	for (const [i, title] of titles.entries()) seqs.push((await teamCall({ action: "send", title, body: `body ${i + 1}` })).text.match(/^Posted #(\d+)\./)[1]);
	await finished("xray");
	const seenBy = requestsBy("xray");
	assert.equal(seenBy.length, 3);
	const afterHistory = seenBy[1].messages;
	assert.equal(rawText(afterHistory.at(-2)), `[team #${seqs[6]}] main → #team: post 7\nbody 7\n\nMore: history before=${seqs[6]}.`);
	assert.equal(
		text(afterHistory.at(-1)),
		`[team] Board: 6 new posts — ${[1, 2, 3, 4, 5].map((i) => `#${seqs[i]} main: ${titles[i]}`).join("; ")}; +1 earlier (team history before=${seqs[1]}).`,
	);
	assert.ok(!seenBy[2].messages.slice(afterHistory.length).some((m) => DIGEST.test(rawText(m))), "a digest repeated posts");
});

await step("a post a member read in history stays out of its digest when it is woken again", async () => {
	await run({ name: "zulu", message: `SLOW 3000 ${TEAM({ action: "history", limit: 1 })}`, waitMs: 0 });
	await until(() => requestsBy("zulu").length > 0);
	await teamCall({ action: "send", title: "read by zulu", body: "read by zulu" });
	await finished("zulu");
	assert.match(rawText(requestsBy("zulu").at(-1).messages.at(-1)), /main → #team: read by zulu\nread by zulu\n\nMore: history before=\d+\.$/);
	const seq = (await teamCall({ action: "send", title: "after zulu", body: "after zulu" })).text.match(/^Posted #(\d+)\./)[1];
	const mark = team.events.length;
	assert.match(plain((await teamCall({ action: "send", to: "zulu", body: "SAY zulu again" })).text), /\(woken\)\.$/);
	assert.match(await report("zulu", mark), /zulu again$/);
	assert.match(
		text(requestsBy("zulu").at(-1).messages.at(-1)),
		new RegExp(`main → you \\(direct\\):\\nSAY zulu again\\n\\n\\[team\\] Board: 1 new post — #${seq} main: after zulu \\(team history\\)\\.$`),
	);
});

await step("a new member's first digest lists the board posts from before it joined, without its join announcement; a post it reads in history stays out of later digests", async () => {
	const before = [];
	// The oldest of the six is past the digest's latest five, so the digest points to it.
	for (const n of [0, 1, 2, 3, 4, 5]) before.push((await teamCall({ action: "send", title: `before hotel ${n}`, body: `before hotel ${n}` })).text.match(/^Posted #(\d+)\./)[1]);
	await run({ name: "hotel", message: `SLOW 3000 ${TEAMS([{ action: "history", limit: 1 }, { action: "members" }])}`, waitMs: 0 });
	await until(() => requestsBy("hotel").length > 0);
	const during = (await teamCall({ action: "send", title: "during hotel", body: "during hotel" })).text.match(/^Posted #(\d+)\./)[1];
	await finished("hotel");
	const seenBy = requestsBy("hotel");
	assert.equal(seenBy.length, 3);
	const start = text(seenBy[0].messages.find((m) => rawText(m).startsWith("[team] You are hotel,")));
	const [, count, earlier] = start.match(
		new RegExp(
			`\\[team\\] Board: (\\d+) new posts — ${[1, 2, 3, 4, 5].map((n) => `#${before[n]} main: before hotel ${n}`).join("; ")}; \\+(\\d+) earlier \\(team history before=${before[1]}\\)\\.$`,
		),
	) ?? assert.fail(start);
	// Every pre-hire board post counts, so the earlier steps' posts add to "before hotel 0".
	assert.ok(Number(earlier) >= 1 && Number(count) === Number(earlier) + 5, start);
	assert.doesNotMatch(start, /joined: hotel/);
	assert.match(rawText(seenBy[1].messages.at(-1)), new RegExp(`\\[team #${during}\\] main → #team: during hotel\\nduring hotel\\n\\nMore: history before=${during}\\.$`));
	assert.ok(!seenBy.some((body) => body.messages.some((m) => DIGEST.test(rawText(m)))), "a digest repeated a post read in history");
	const mark = team.events.length;
	assert.match(plain((await teamCall({ action: "send", to: "hotel", body: "SAY hotel again" })).text), /\(woken\)\.$/);
	assert.match(await report("hotel", mark), /hotel again$/);
	assert.doesNotMatch(rawText(requestsBy("hotel").at(-1).messages.at(-1)), /\[team\] Board:/);
});

await step("team messages in a batch another extension drops arrive at the member's next pull, each once, ten per pull", async () => {
	const marker = join(WORK_DIR, "dropped");
	const dropper = join(WORK_DIR, "drop-extension.ts");
	// Loaded after the subagent extension, it empties the first turn_end batch that holds a team message, as an invalid boundary result does.
	fs.writeFileSync(
		dropper,
		`import fs from "node:fs";
export default function (pi) {
	let dropped = false;
	pi.on("turn_end", async (event) => {
		if (dropped || !event.entries.some((e) => e.type === "custom_message" && e.customType === "team-message" && e.details?.seq)) return;
		dropped = true;
		fs.writeFileSync(${JSON.stringify(marker)}, "");
		// Time for another message to arrive before the next pull.
		await new Promise((done) => setTimeout(done, 3000));
		return { entries: [] };
	});
}
`,
	);
	const args = ["--no-extensions", "-e", fileURLToPath(new URL("..", import.meta.url)), "-e", dropper];
	await run({ name: "india", message: `SLOW 8000 ${TEAMS([{ action: "members" }, { action: "members" }, { action: "members" }])}`, args, waitMs: 0 });
	await until(() => requestsBy("india").length > 0);
	// Twelve messages for india, more than one pull returns: a board post that mentions it, then direct messages.
	await team.say(TEAMS([{ action: "send", title: "board for india", body: "board for india", mentions: ["india"] }, ...Array.from({ length: 11 }, (_, i) => ({ action: "send", to: "india", body: `dm ${i}` }))]));
	await until(() => fs.existsSync(marker));
	const last = Number(plain((await teamCall({ action: "send", to: "india", body: "after the drop" })).text).match(/^Sent #(\d+) to india \(running\)\.$/)[1]);
	await finished("india");
	const seqs = (messages) => messages.flatMap((m) => [...rawText(m).matchAll(/\[team #(\d+)\]/g)].map((match) => Number(match[1])));
	const range = (from, n) => Array.from({ length: n }, (_, i) => from + i);
	const seenBy = requestsBy("india");
	assert.equal(seenBy.length, 4);
	assert.equal(seenBy[1].messages.at(-1).role, "tool", "the dropped batch reached the model");
	assert.match(text(seenBy[1].messages.at(-1)), /^Members:/);
	assert.deepEqual(seqs(seenBy[2].messages.slice(-10)), range(last - 12, 10));
	assert.equal(text(seenBy[2].messages.at(-10)), `[team #${last - 12}] main → #team, mentions you: board for india\nboard for india`);
	assert.match(text(seenBy[2].messages.at(-1)), /\n\(3 more team messages for you are pending; they arrive after your next tool results or before your run ends\.\)$/);
	assert.deepEqual(seqs(seenBy[3].messages.slice(-3)), range(last - 2, 3));
	assert.deepEqual(seqs(seenBy[3].messages), range(last - 12, 13));
	// The next run starts with only the message that woke it.
	const mark = team.events.length;
	assert.match(plain((await teamCall({ action: "send", to: "india", body: "SAY india again" })).text), /\(woken\)\.$/);
	assert.match(await report("india", mark), /india again$/);
	assert.deepEqual(seqs([requestsBy("india").at(-1).messages.at(-1)]), [last + 1]);
});

await step("the main agent's history marks only the posts it shows; its next digest lists the other unseen posts", async () => {
	await run({ name: "yankee", message: `SLOW 1500 ${TEAMS([1, 2, 3].map((n) => ({ action: "send", title: `yankee ${n}`, body: `yankee ${n}` })))}`, waitMs: 0 });
	await until(() => requestsBy("yankee").length > 0);
	const from = team.events.length;
	team.prompt(`SLOW 6000 ${TEAMS([{ action: "history", limit: 1 }, { action: "members" }])}`);
	const result = await team.waitMessage("subagent-result", from);
	await team.waitEvent((e) => e.type === "agent_settled", result.at);
	// yankee's final reply is the result of its last post.
	const last = Number(result.content.match(/Posted #(\d+)\./)[1]);
	const shown = team.events.slice(from).find((e) => e.type === "tool_execution_end" && e.toolName === "team");
	assert.equal(shown.result.content[0].text, `[team #${last}] yankee → #team: yankee 3\nyankee 3\n\nMore: history before=${last}.`);
	assert.deepEqual(seenMarks(team, from).filter((data) => data.covered).map((data) => data.covered), [[last]]);
	assert.deepEqual(
		team.messages(from).filter((m) => m.customType === "team-notice").map((m) => m.content),
		[`[team] Board: 2 new posts — #${last - 2} yankee: yankee 1; #${last - 1} yankee: yankee 2 (team history).`],
	);
});

await step("the main agent gets a digest of other members' board posts at its turn boundary after a tool call", async () => {
	const from = team.events.length;
	const r = await run({ name: "november", message: TEAM({ action: "send", title: "member news", body: "member news" }) });
	const seq = r.text.match(/team: Posted #(\d+)\./)[1];
	const digests = team.messages(from).filter((m) => m.customType === "team-notice");
	assert.deepEqual(
		digests.map((m) => m.content),
		[`[team] Board: 1 new post — #${seq} november: member news (team history).`],
	);
	// Only the board cursor: a seq would mark a message seen.
	assert.deepEqual(Object.keys(digests[0].details), ["team", "board"]);
	assert.equal(digests[0].details.board, Number(seq));
	const seen = requests().find((body) => body.messages.some((m) => m.role === "user" && text(m) === digests[0].content));
	assert.equal(seen.messages.at(-2).role, "tool");
});

await step("a run that a member's result starts gets the digest ahead of that result, even without tool calls", async () => {
	await run({ name: "oscar", message: `SLOW 2000 ${TEAM({ action: "send", title: "posted while main idles", body: "posted while main idles" })}`, waitMs: 0 });
	const idle = team.events.length;
	const result = await team.waitMessage("subagent-result", idle);
	await team.waitEvent((e) => e.type === "agent_settled", result.at);
	const seq = result.content.match(/team: Posted #(\d+)\./)[1];
	const digest = `[team] Board: 1 new post — #${seq} oscar: posted while main idles (team history).`;
	assert.deepEqual(
		team.messages(idle).map((m) => [m.customType, m.customType === "team-notice" ? m.content : ""]),
		[["team-notice", digest], ["subagent-result", ""]],
	);
	const answered = requestFor("[settled] subagent oscar").messages;
	assert.equal(text(answered.at(-2)), digest);
});

/** The seq in a send result: `Posted #n.` or `Sent #n to ...`. */
const seqOf = (result) => Number(result.text.match(/^(?:Posted|Sent) #(\d+)/)?.[1] ?? assert.fail(result.text));
/** The `covered` of the main agent's last history call, from its seen mark. */
const lastCovered = () => seenMarks(team).findLast((data) => data.covered)?.covered;

await step("a reply cites what it answers and its thread; the digest groups new posts by thread", async () => {
	const fixture = seqOf(await teamCall({ action: "send", title: "Fixture 7 breaks", body: "fixture" }));
	await run({ name: "digester", message: `SLOW 6000 ${TEAM({ action: "members" })}`, waitMs: 0 });
	await until(() => requestsBy("digester").length > 0);
	const a1 = seqOf(await teamCall({ action: "send", replyTo: fixture, body: "a1" }));
	const c = [];
	for (const n of [1, 2, 3, 4]) c.push(seqOf(await teamCall({ action: "send", title: `c${n}`, body: `c${n}` })));
	const a2 = seqOf(await teamCall({ action: "send", replyTo: a1, body: "a2" }));
	const suite = seqOf(await teamCall({ action: "send", title: "Suite green", body: "suite" }));
	const b1 = seqOf(await teamCall({ action: "send", replyTo: suite, body: "b1" }));
	await finished("digester");
	const next = requestsBy("digester").at(-1).messages;
	assert.equal(next.at(-2).role, "tool");
	assert.equal(
		text(next.at(-1)),
		`[team] Board: 8 new posts in 6 threads — #${c[1]} main: c2; #${c[2]} main: c3; #${c[3]} main: c4; #${fixture} "Fixture 7 breaks": 2 new replies (#${a1} main, #${a2} main); #${suite} main: Suite green, 1 reply (#${b1} main); +1 earlier (team history before=${c[0] + 1}).`,
	);
	assert.equal(
		(await teamCall({ action: "history", thread: a2 })).text,
		[
			`Thread #${fixture} "Fixture 7 breaks" · 3 messages`,
			"",
			`[team #${fixture}] you → #team: Fixture 7 breaks`,
			"fixture",
			"",
			`  [team #${a1}] you → #team, replying to #${fixture} "Fixture 7 breaks":`,
			"  a1",
			"",
			`    [team #${a2}] you → #team, replying to #${a1} in #${fixture} "Fixture 7 breaks":`,
			"    a2",
		].join("\n"),
	);
	assert.deepEqual(lastCovered(), [fixture, a1, a2]);
});

await step("board history lists threads by latest activity, newest or oldest first, and pages with before and after; a query matches replies", async () => {
	const p = [];
	for (const n of [1, 2, 3]) p.push(seqOf(await teamCall({ action: "send", title: `P${n}`, body: `p${n}` })));
	const q = seqOf(await teamCall({ action: "send", replyTo: p[0], body: "needle-7f3 in a reply" }));
	const item = (i) => `[team #${p[i]}] you → #team: P${i + 1}\np${i + 1}${i === 0 ? `\n1 reply, latest #${q}` : ""}`;
	const history = async (params) => (await teamCall({ action: "history", after: p[0] - 1, ...params })).text;
	assert.equal(await history({}), [item(0), item(2), item(1)].join("\n\n"));
	assert.equal(await history({ limit: 2 }), `${item(0)}\n\n${item(2)}\n\nMore: history before=${p[2]}.`);
	assert.equal(await history({ before: p[2] }), item(1));
	assert.equal(await history({ order: "oldest", limit: 2 }), `${item(1)}\n\n${item(2)}\n\nMore: history order=oldest after=${p[2]}.`);
	assert.equal(await history({ order: "oldest", after: p[2] }), item(0));
	assert.deepEqual(lastCovered(), [p[0]]);
	assert.equal((await teamCall({ action: "history", query: "NEEDLE-7F3" })).text, `${item(0)}\nmatches #${q}`);
});

await step("a thread shows only visible messages as a tree and pages full bodies within its budget", async () => {
	await run({ name: "reader", message: "SAY reader ready" });
	await run({ name: "outsider", message: "SAY outsider ready" });
	const root = Number((await run({ name: "writer", message: TEAM({ action: "send", title: "Thread root", body: "root body" }) })).text.match(/team: Posted #(\d+)/)[1]);
	const board = await teamCall({ action: "send", replyTo: root, body: "board reply" });
	assert.match(plain(board.text), /to writer \(stopped; board posts do not wake\)\.$/);
	const onward = TEAM({ action: "send", to: "reader", replyTo: root, body: "SAY between members zq-private" });
	let mark = team.events.length;
	const direct = seqOf(await teamCall({ action: "send", to: "writer", replyTo: seqOf(board), body: onward }));
	await report("writer", mark);
	await finished("reader");
	const sent = requestsBy("writer").flatMap((body) => body.messages).map(rawText).find((t) => /^Sent #\d+ to reader \(woken\)\.$/.test(plain(t))) ?? assert.fail("writer did not wake reader");
	const between = seqOf({ text: sent });
	const title = `#${root} "Thread root"`;
	const top = [`[team #${root}] writer → #team: Thread root`, "root body", ""];
	const boardReply = (who) => [`  [team #${seqOf(board)}] ${who} → #team, replying to ${title}:`, "  board reply"];
	assert.equal(
		(await teamCall({ action: "history", thread: direct })).text,
		[
			`Thread ${title} · 4 messages`,
			"",
			...top,
			...boardReply("you"),
			"",
			`    [team #${direct}] you → writer (direct), replying to #${seqOf(board)} in ${title}:`,
			`    ${onward}`,
			"",
			`  [team #${between}] writer → reader (direct), replying to ${title}:`,
			"  SAY between members zq-private",
		].join("\n"),
	);
	// A third member sees neither direct message, in the thread or in board history; the main agent sees both.
	const boardItem = (replies, latest) => `${top.slice(0, 2).join("\n")}\n${replies}, latest #${latest}`;
	const privateMatch = `${boardItem("3 replies", between)}\nmatches #${direct}, #${between}`;
	assert.equal((await teamCall({ action: "history", after: root - 1 })).text, boardItem("3 replies", between));
	assert.equal((await teamCall({ action: "history", query: "ZQ-PRIVATE" })).text, privateMatch);
	mark = team.events.length;
	const outsiderCalls = [{ thread: direct }, { thread: root }, { after: root - 1 }, { query: "ZQ-PRIVATE" }, { thread: root, after: root, limit: 1 }].map((params) => ({ action: "history", ...params }));
	await teamCall({ action: "send", to: "outsider", body: TEAMS(outsiderCalls) });
	await report("outsider", mark);
	const shown = requestsBy("outsider").at(-1).messages.filter((m) => m.role === "tool").map(rawText).slice(-5);
	assert.equal(shown[0], `#${direct} is a direct message between main and writer, which you cannot see; ask writer to forward what you need`);
	assert.equal(shown[1], [`Thread ${title} · 2 messages`, "", ...top, ...boardReply("main")].join("\n"));
	assert.equal(shown[2], boardItem("1 reply", seqOf(board)));
	assert.equal(shown[3], "No messages.");
	assert.equal(shown[4], [`Thread ${title} · 2 messages`, "", ...boardReply("main")].join("\n"));
	const mixed = await teamCall({ action: "history", thread: root, query: "x" });
	assert.ok(mixed.isError, mixed.text);
	assert.match(mixed.text, /thread takes no with, query, or before; use after to continue/);
	// Three long replies need two pages; neither page shortens a body.
	const long = [];
	for (const n of [1, 2, 3]) long.push(seqOf(await teamCall({ action: "send", replyTo: root, body: `long ${n}\n${"y".repeat(6000)}` })));
	const first = (await teamCall({ action: "history", thread: root })).text;
	assert.ok(first.length <= 16_000, `${first.length}`);
	assert.ok(first.includes(`long 1\n  ${"y".repeat(6000)}`));
	assert.ok(first.includes(`long 2\n  ${"y".repeat(6000)}`));
	assert.ok(first.endsWith(`More: history thread=${root} after=${long[1]}.`));
	assert.deepEqual(lastCovered(), [root, seqOf(board), direct, between, long[0], long[1]]);
	const next = (await teamCall({ action: "history", thread: root, after: long[1] })).text;
	assert.ok(next.endsWith(`long 3\n  ${"y".repeat(6000)}`));
	assert.deepEqual(lastCovered(), [long[2]]);
});

await step("thread continuation bounds wide and deep trees without skipping or repeating message bodies", async () => {
	const session = join(WORK_DIR, "history-budget.jsonl");
	fs.writeFileSync(session, `${JSON.stringify({ type: "session", version: 3, id: "history-budget", timestamp: new Date().toISOString(), cwd: join(WORK_DIR, "project") })}\n`);
	const records = [{ t: "team", id: "history-budget" }];
	const cases = [];
	for (const [root, count, chain] of [[1, 500, false], [1000, 100, true], [2000, 3, true]]) {
		const posts = Array.from({ length: count }, (_, i) => ({
			t: "msg", seq: root + i, at: Date.now(), from: "main", to: "team", notify: [],
			...(i ? { replyTo: chain ? root + i - 1 : i === 49 ? root + 1 : root } : { title: `History budget ${root}` }),
			body: root === 2000 && i === 2 ? `${"x\n".repeat(3998)}end` : `[body:${root + i}]`,
		}));
		records.push(...posts);
		cases.push(posts);
	}
	const recipients = Array.from({ length: 700 }, (_, i) => `recipient-${String(i).padStart(14, "0")}`);
	records.push(...recipients.map((name) => ({ t: "member", name, description: "history recipient", cwd: join(WORK_DIR, "project"), args: [] })));
	const routing = { t: "msg", seq: 3000, at: Date.now(), from: "main", to: recipients, notify: recipients, body: "r".repeat(8000) };
	records.push(routing);
	cases.push([routing]);
	fs.mkdirSync(session.replace(/\.jsonl$/, ""));
	fs.writeFileSync(join(session.replace(/\.jsonl$/, ""), "team.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
	const p = startParent(["--session", session]);
	current = p;
	try {
		for (const posts of cases) {
			const root = posts[0].seq;
			let after = 0;
			const read = [];
			for (let pages = 0; ; pages++) {
				assert.ok(pages < posts.length, "continuation did not finish");
				const result = await p.call({ action: "history", thread: root, ...(after ? { after } : {}), ...(root === 1000 ? { limit: 4 } : {}) }, "team");
				assert.ok(!result.isError, result.text);
				assert.ok(result.text.length <= 16_000, `thread page has ${result.text.length} characters`);
				const covered = seenMarks(p).at(-1).covered;
				assert.ok(covered.length > 0 && covered.length <= (root === 1000 ? 4 : 50));
				for (const seq of covered) {
					assert.ok(!read.includes(seq), `message #${seq} repeated`);
					assert.ok(result.text.replace(/^ +/gm, "").includes(posts.find((m) => m.seq === seq).body), `message #${seq} body was shortened`);
				}
				read.push(...covered);
				const more = result.text.match(/More: history thread=(\d+) after=(\d+)\.$/);
				if (!more) break;
				assert.equal(Number(more[1]), root);
				assert.equal(Number(more[2]), Math.max(...covered));
				assert.ok(Number(more[2]) > after, "cursor did not advance");
				after = Number(more[2]);
			}
			assert.deepEqual(read.sort((a, b) => a - b), posts.map((m) => m.seq));
			assert.equal((await p.call({ action: "history", thread: root, after: posts.at(-1).seq }, "team")).text, "No messages.");
		}
	} finally {
		await p.close();
	}
});

await step("a team member without the extension fails its run", async () => {
	const empty = join(WORK_DIR, "empty-extension.ts");
	fs.writeFileSync(empty, "export default function () {}\n");
	const r = await run({ name: "bare", message: "SAY x", args: ["--no-extensions", "-e", empty] });
	assert.match(r.text, /^\[error\] subagent bare/);
	assert.match(r.text, /team extension did not load/);
});

// A deterministic provider rejection that Pi does not retry.
const DROP = "invalid request: deterministic fixture rejection";
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

await step("a provider error ends a run as an error with Pi's retry count; a running member that sent it a direct message is told, and its unread message resumes it", async () => {
	await run({ name: "erring", message: `SLOW 4000 FAIL ${DROP}`, waitMs: 0 });
	await until(() => requestsBy("erring").length > 0);
	const mark = team.events.length;
	await run({ name: "partner", message: TEAMS([{ action: "send", to: "erring", body: "SAY erring back" }, { action: "wait", ms: 60_000 }]), waitMs: 0 });
	const status = (await team.call({ action: "status", name: "erring", waitMs: 30_000 })).text;
	assert.match(status, new RegExp(`^\\[error\\] subagent erring · fake/fake-model:off · \\d+ turns · \\d+s · ${escaped(DROP)} \\(Pi retried 0 times\\)(\\n|$)`));
	const told = "[team] erring stopped on an error; the main agent was told.";
	await until(() => requestsBy("partner").some((body) => body.messages.some((m) => text(m) === told)));
	const resumed = await team.waitMessage("subagent-notice", mark);
	assert.equal(resumed.content, "[subagent] erring resumed (woken by partner) after its run ended in an error.");
	for (const id of ["erring", "partner"]) await finished(id);
});

await step("a notice in a batch another extension drops reaches the member at its next pull, once", async () => {
	const dropper = join(WORK_DIR, "drop-notice-extension.ts");
	// Loaded after the subagent extension, it empties the first turn_end batch that holds a notice.
	fs.writeFileSync(
		dropper,
		`export default function (pi) {
	let dropped = false;
	pi.on("turn_end", async (event) => {
		if (dropped || !event.entries.some((e) => e.type === "custom_message" && e.details?.note)) return;
		dropped = true;
		return { entries: [] };
	});
}
`,
	);
	const args = ["--no-extensions", "-e", fileURLToPath(new URL("..", import.meta.url)), "-e", dropper];
	await run({ name: "failing", message: `SLOW 4000 FAIL ${DROP}`, waitMs: 0 });
	await until(() => requestsBy("failing").length > 0);
	await run({ name: "sender", message: TEAMS([{ action: "send", to: "failing", body: "SAY failing back" }, { action: "wait", ms: 60_000 }]), args, waitMs: 0 });
	for (const id of ["failing", "sender"]) await finished(id);
	const told = "[team] failing stopped on an error; the main agent was told.";
	const count = (body) => body.messages.filter((m) => text(m) === told).length;
	const seenBy = requestsBy("sender");
	// The request after the wait lacks the dropped notice; a later one holds it once.
	const afterWait = seenBy.findIndex((body) => body.messages.at(-1).role === "tool" && /team message\(s\) for you follow this result/.test(text(body.messages.at(-1))));
	assert.ok(afterWait >= 0, "the wait did not return for the notice");
	assert.equal(count(seenBy[afterWait]), 0, "the dropped notice reached the model");
	assert.equal(count(seenBy.at(-1)), 1);
});

await step("a direct message in a member's last batch that another extension drops wakes the member again once its process exits", async () => {
	const dropper = join(WORK_DIR, "drop-settle-extension.ts");
	const marker = join(WORK_DIR, "dropped-at-settle");
	// Loaded after the subagent extension, it empties the first batch before settling that holds a team message, and ends the run there.
	fs.writeFileSync(
		dropper,
		`import fs from "node:fs";
export default function (pi) {
	pi.on("agent_before_settle", async (event) => {
		if (fs.existsSync(${JSON.stringify(marker)}) || !event.entries.some((e) => e.type === "custom_message" && e.details?.seq)) return;
		fs.writeFileSync(${JSON.stringify(marker)}, "");
		return { entries: [], continue: false };
	});
}
`,
	);
	const args = ["--no-extensions", "-e", fileURLToPath(new URL("..", import.meta.url)), "-e", dropper];
	await run({ name: "unheld", message: "SLOW 4000 SAY first run", args, waitMs: 0 });
	await until(() => requestsBy("unheld").length > 0);
	const mark = team.events.length;
	assert.match(plain((await teamCall({ action: "send", to: "unheld", body: "SAY unheld again" })).text), /\(running\)\.$/);
	const again = (e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "unheld" && /unheld again$/.test(text(asMessage(e)));
	await team.waitEvent(again, mark);
	assert.ok(fs.existsSync(marker), "the batch was not dropped");
	assert.equal(requestsBy("unheld").length, 2);
	await finished("unheld");
});

await step("a run that a member started and that ends on an error replies to that member; the main agent gets a notice that starts no turn", async () => {
	const mark = team.events.length;
	const r = await run({ name: "caller", message: TEAMS([{ action: "send", to: "erring", body: `SLOW 1000 FAIL ${DROP}` }, { action: "wait", ms: 60_000 }]), waitMs: 60_000 });
	assert.match(r.text, /team: 1 team message\(s\) for you follow this result\./);
	const reply = text(requestsBy("caller").at(-1).messages.at(-1));
	const seq = reply.match(new RegExp(`^\\[team #(\\d+)\\] erring → you \\(direct\\):\\nFinal reply of erring \\(error\\); full text: .*final\\.md\\n\\n${escaped(DROP)}$`))?.[1] ?? assert.fail(reply);
	const notices = team.messages(mark).filter((m) => m.customType === "subagent-notice").map((m) => m.content);
	assert.deepEqual(notices, [`[subagent] erring stopped on an error; its final reply was sent to caller as team message #${seq}: ${DROP}`]);
	assert.match(plain((await teamCall({ action: "members" })).text), /\n- erring: stopped \(error\) — test member\n/);
});

await step("a run that an extension of the member aborts ends as aborted by an extension, and a member's message still wakes it; the main agent is told", async () => {
	const selfAbort = join(WORK_DIR, "self-abort-extension.ts");
	fs.writeFileSync(
		selfAbort,
		`export default function (pi) {
	pi.on("message_end", (event, ctx) => {
		if (event.message.role !== "assistant" || !JSON.stringify(event.message.content).includes("abort me")) return;
		ctx.ui.notify("aborting myself", "warning");
		ctx.abort();
	});
}
`,
	);
	const r = await run({ name: "selfstop", message: "SAY abort me", args: ["-e", selfAbort] });
	assert.match(r.text, /^\[aborted\] subagent selfstop · fake\/fake-model:off · [^\n]* · by an extension\n\nNotices: aborting myself\n\nabort me/);
	// An extension's abort does not lock the member.
	assert.match(plain((await teamCall({ action: "members" })).text), /\n- selfstop: stopped — test member\n/);
	assert.doesNotMatch((await team.call({ action: "status", name: "selfstop" })).text, /only your direct message wakes it/);
	const mark = team.events.length;
	const knock = await run({ name: "knock", message: TEAM({ action: "send", to: "selfstop", body: "SAY back again" }) });
	assert.match(plain(knock.text), /team: Sent #\d+ to selfstop \(woken\)\./);
	assert.equal((await team.waitMessage("subagent-notice", mark)).content, "[subagent] selfstop resumed (woken by knock) after its run was aborted.");
	await report("selfstop", mark);
});

await step("Pi's own compaction of a member at its compact point shows in the run's result and context, with a notice that starts no turn", async () => {
	const mark = team.events.length;
	const r = await run({ name: "tiny", model: "fake/fake-small", message: "SAY tiny" });
	// fake/fake-small compacts above 1000 context tokens; one reply holds 1700.
	assert.match(r.text, /^\[settled\] subagent tiny · fake\/fake-small:off · 1 turns · \d+s · 500 in · 200 out · 1K cached · ctx ([\d.]+K?)\/1K \d+% · compacted 1\.7K→\1 \(threshold\)\n\ntiny/);
	const notices = team.messages(mark).filter((m) => m.customType === "subagent-notice").map((m) => m.content);
	// A new member's first reply counts toward context notices.
	assert.equal(notices[0], "[subagent] tiny passed 170% of its compact point · ctx 1.7K/1K 170%.");
	assert.ok(notices.length > 1, "no compaction notice");
	for (const notice of notices.slice(1)) assert.match(notice, /^\[subagent\] tiny compacted [\d.]+K?→[\d.]+K? \(threshold\) · ctx [\d.]+K?\/1K \d+%$/);
});

await step("an extension's compaction of a member at a turn boundary shows in the run's result with the size its next reply tells, after a notice that starts no turn", async () => {
	const boundary = join(WORK_DIR, "boundary-compaction-extension.ts");
	// Compacts once after the first tool batch, keeping the branch from the assistant message on.
	fs.writeFileSync(
		boundary,
		`export default function (pi) {
	let done = false;
	pi.on("turn_end", async (event) => {
		if (done || !event.toolResults.length) return;
		done = true;
		return { entries: [...event.entries, { type: "compaction", summary: "boundary summary", firstKeptEntryId: event.messageEntryId }] };
	});
}
`,
	);
	const mark = team.events.length;
	const r = await run({ name: "bound", message: TEAM({ action: "members" }), args: ["-e", boundary] });
	assert.match(r.text, /^\[settled\] subagent bound [^\n]* · ctx ([\d.]+K?)\/[\d.]+K? \d+% · compacted [\d.]+K?→\1 at a turn boundary\n/);
	const notices = team.messages(mark).filter((m) => m.customType === "subagent-notice").map((m) => m.content);
	assert.equal(notices.length, 1);
	assert.match(notices[0], /^\[subagent\] bound compacted [\d.]+K?→\? at a turn boundary \(ctx known after its next successful reply\)$/);
});

await step("a compaction at the end of a member's run gets its size from the member's next reply, in its next run", async () => {
	const settle = join(WORK_DIR, "settle-compaction-extension.ts");
	// Compacts once as the first run settles, keeping the branch from its last entry on; each run is a new process, so a file marks it done.
	const done = join(WORK_DIR, "settle-compaction-done");
	fs.writeFileSync(
		settle,
		`import { existsSync, writeFileSync } from "node:fs";
export default function (pi) {
	pi.on("agent_before_settle", async (event, ctx) => {
		if (existsSync(${JSON.stringify(done)})) return;
		writeFileSync(${JSON.stringify(done)}, "");
		return { entries: [...event.entries, { type: "compaction", summary: "settle summary", firstKeptEntryId: ctx.sessionManager.getLeafId() }] };
	});
}
`,
	);
	const first = await run({ name: "settlec", message: "SAY before", args: ["-e", settle] });
	assert.match(first.text, /^\[settled\] subagent settlec [^\n]* · compacted [\d.]+K?→\? at a turn boundary \(ctx known after its next successful reply\)\n/);
	const mark = team.events.length;
	await teamCall({ action: "send", to: "settlec", body: "SAY after" });
	assert.match(await report("settlec", mark), /^\[settled\] subagent settlec [^\n]* · ctx ([\d.]+K?)\/[\d.]+K? \d+% · compacted [\d.]+K?→\1 at a turn boundary\n\nafter$/);
});

const compactor = join(WORK_DIR, "compact-extension.ts");
// Takes compaction from Pi: "CANCEL" instructions cancel it and abort, "WAIT <ms>" holds it, and it ends with a fixed summary.
fs.writeFileSync(
	compactor,
	`export default function (pi) {
	pi.on("session_before_compact", async (event, ctx) => {
		const wait = Number(event.customInstructions?.match(/^WAIT (\\d+)$/)?.[1] ?? 0);
		if (wait) {
			ctx.ui.notify("compaction waits", "info");
			await new Promise((done) => {
				const timer = setTimeout(done, wait);
				event.signal.addEventListener("abort", () => (clearTimeout(timer), done()));
			});
		}
		if (event.customInstructions === "CANCEL") {
			ctx.ui.notify("compaction refused", "warning");
			ctx.abort();
			return { cancel: true };
		}
		return { compaction: { summary: "fixed summary: " + (event.customInstructions ?? ""), firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
	});
}
`,
);
/** The compaction entries in member `id`'s session. */
const compactionsOf = async (id) => {
	const dir = join((await team.request({ type: "get_state" })).data.sessionFile.replace(/\.jsonl$/, ""), "subagents", id);
	return fs
		.readdirSync(dir)
		.filter((file) => file.endsWith(".jsonl"))
		.flatMap((file) => fs.readFileSync(join(dir, file), "utf8").split("\n"))
		.filter((line) => line.includes('"type":"compaction"')).length;
};

await step("compact compacts a stopped member; an extension that takes compaction decides the summary or cancels it; with message, a member with nothing to compact runs on it", async () => {
	await run({ name: "keeper", model: "fake/fake-keep", args: ["-e", compactor], message: "SAY kept" });
	// fake/fake-keep has a 100000-token window and Pi's default 16384 reserve tokens.
	const refused = await team.call({ action: "compact", name: "keeper", instructions: "CANCEL" });
	assert.match(refused.text, /^\[error\] subagent keeper · fake\/fake-keep:off · 0 turns · \d+s · ctx 1\.7K\/83\.6K 2% · compaction failed: Compaction cancelled\n\nNotices: compaction refused(\n|$)/);
	assert.equal(await compactionsOf("keeper"), 0);
	const compacted = await team.call({ action: "compact", name: "keeper", instructions: "keep the reply" });
	assert.match(compacted.text, /^\[compacted\] subagent keeper · fake\/fake-keep:off · \d+s · ctx ([\d.]+K?)\/83\.6K \d+% · compacted 1\.7K→\1 \(manual\)(\n|$)/);
	assert.equal(await compactionsOf("keeper"), 1);
	assert.match(plain((await teamCall({ action: "members" })).text), /\n- keeper: stopped — test member\n/);
	const continued = await team.call({ action: "compact", name: "keeper", message: "SAY continued" });
	assert.match(continued.text, /^\[settled\] subagent keeper · fake\/fake-keep:off · 1 turns · [^\n]* · Already compacted\n\ncontinued/);
});

await step("compact on a running member whose run ends before a safe point compacts it afterwards; with message, the member runs on it once compacted", async () => {
	const mark = team.events.length;
	await run({ name: "busyc", model: "fake/fake-keep", message: "SLOW 3000 SAY first", waitMs: 0 });
	const queued = await team.call({ action: "compact", name: "busyc", message: "SAY after compaction" });
	assert.match(
		queued.text,
		/^\[running\] subagent busyc [^\n]* · compacts at its next safe point\n\nIt compacts at its next safe point, once its current tool calls finish and before its next model request, then continues its run, reading your message\. If its run ends first, it compacts afterwards\./,
	);
	const again = await team.call({ action: "compact", name: "busyc" });
	assert.ok(again.isError, again.text);
	assert.match(again.text, /busyc is already compacting or has a compaction queued/);
	const done = await team.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).content.trimEnd().endsWith("after compaction"), mark);
	assert.match(asMessage(done).content, /^\[settled\] subagent busyc · fake\/fake-keep:off · 1 turns · [^\n]* · compacted 1\.7K→[\d.]+K? \(manual\)\n\nafter compaction/);
	assert.ok(team.messages(mark).some((m) => m.customType === "subagent-result" && /^\[settled\] subagent busyc[^\n]*\n\nfirst$/.test(m.content)), "the first run's result is missing");
	await team.waitEvent((e) => e.type === "agent_settled", team.events.indexOf(done));
});

await step("a direct message to a compacting member waits until the compaction ends; abort stops a compaction, and Pi records none", async () => {
	await run({ name: "slowc", model: "fake/fake-keep", args: ["-e", compactor], message: "SAY slowc ready" });
	const mark = team.events.length;
	assert.match((await team.call({ action: "compact", name: "slowc", instructions: "WAIT 4000", waitMs: 0 })).text, /^\[compacting\] subagent slowc /);
	assert.match(plain((await teamCall({ action: "members" })).text), /\n- slowc: compacting — test member\n/);
	assert.match(plain((await teamCall({ action: "send", to: "slowc", body: "SAY read afterwards" })).text), /^Sent #\d+ to slowc \(compacting; reads it afterwards\)\.$/);
	// The compaction run's result joins the session without a turn; the message then wakes the member.
	const compacted = await team.waitMessage("subagent-result", mark);
	assert.match(compacted.content, /^\[compacted\] subagent slowc · fake\/fake-keep:off · \d+s · ctx [\d.]+K?\/83\.6K \d+% · compacted 1\.7K→[\d.]+K? \(manual\)\n\nNotices: compaction waits$/);
	assert.match(await report("slowc", compacted.at + 1), /read afterwards$/);
	const before = await compactionsOf("slowc");
	await team.call({ action: "compact", name: "slowc", instructions: "WAIT 30000", waitMs: 0 });
	// Pi has started the compaction once the extension holds it.
	let progress = "";
	for (const end = Date.now() + 30_000; !progress.includes("Notices: compaction waits"); await sleep(200)) {
		if (Date.now() > end) assert.fail(progress);
		progress = (await team.call({ action: "status", name: "slowc", waitMs: 0 })).text;
	}
	const started = Date.now();
	assert.match((await team.call({ action: "abort", name: "slowc", retire: false })).text, /^\[aborted\] subagent slowc · [^\n]* · by main · only your direct message wakes it(\n|$)/);
	assert.ok(Date.now() - started < 8000, "abort waited for the kill timeout");
	assert.equal(await compactionsOf("slowc"), before);
});

await step("the main agent's direct message to a member it aborted, sent during a compaction, wakes it once the compaction ends", async () => {
	await run({ name: "lockc", model: "fake/fake-keep", args: ["-e", compactor], message: "SAY lockc ready" });
	await teamCall({ action: "send", to: "lockc", body: "HANG" });
	await until(() => requestsBy("lockc").length > 1);
	assert.match((await team.call({ action: "abort", name: "lockc", retire: false, when: "now" })).text, /^\[aborted\] subagent lockc /);
	const mark = team.events.length;
	assert.match((await team.call({ action: "compact", name: "lockc", instructions: "WAIT 3000", waitMs: 0 })).text, /^\[compacting\] subagent lockc /);
	assert.match(plain((await teamCall({ action: "send", to: "lockc", body: "SAY unlocked" })).text), /^Sent #\d+ to lockc \(compacting; reads it afterwards\)\.$/);
	const compacted = await team.waitMessage("subagent-result", mark);
	assert.match(compacted.content, /^\[compacted\] subagent lockc /);
	assert.match(await report("lockc", compacted.at + 1), /unlocked$/);
});

/** Hires member `name` and aborts its second run, so it is locked. */
const lockedMember = async (name, args) => {
	await run({ name, model: "fake/fake-keep", args, message: `SAY ${name} ready` });
	await teamCall({ action: "send", to: name, body: "HANG" });
	await until(() => requestsBy(name).length > 1);
	assert.match((await team.call({ action: "abort", name: name, retire: false, when: "now" })).text, /^\[aborted\] /);
};
const KEPT = "KEEP this\n  word for word: #1 {x}";
const keptText = `written after the compaction for your next run:\n${KEPT}\n`;

for (const [kind, name, args] of [
	["Pi's own compaction", "keeppi", []],
	["an extension's compaction", "keepext", ["-e", compactor]],
]) {
	await step(`compact with wake false under ${kind} writes the message after the summary without a run; a locked member stays locked; its next run reads summary, message, then its messages`, async () => {
		await lockedMember(name, args);
		const before = requestsBy(name).length;
		const r = await team.call({ action: "compact", name: name, instructions: "keep the plan", message: KEPT, wake: false });
		assert.match(r.text, new RegExp(`^\\[compacted\\] subagent ${name} [^\\n]* \\(manual\\) · only your direct message wakes it\\n\\nYour message waits in its context for its next run\\.$`));
		// The member is still locked: a member's message does not wake it.
		let mark = team.events.length;
		await run({ name: `${name}-knock`, message: TEAM({ action: "send", to: name, body: "SAY knocked" }) });
		assert.match(plain(await report(`${name}-knock`, mark)), new RegExp(`Sent #\\d+ to ${name} \\(stopped, not woken: the main agent stopped it; the main agent was told\\)\\.$`));
		assert.equal(requestsBy(name).length, before, "the member ran");
		mark = team.events.length;
		assert.match(plain((await teamCall({ action: "send", to: name, body: "SAY after keep" })).text), /\(woken\)\.$/);
		assert.match(await report(name, mark), /after keep$/);
		const seen = requestsBy(name).at(-1).messages.map(rawText);
		const context = seen.join("\n");
		const order = ["<summary>", keptText, "→ you (direct):\nSAY knocked", "→ you (direct):\nSAY after keep"].map((part) => context.indexOf(part));
		assert.ok(order[0] >= 0 && order.every((index, i) => i === 0 || index > order[i - 1]), JSON.stringify(order));
		assert.equal(context.split(keptText).length, 2, "the message is not there once");
		const summary = seen.find((m) => m.includes("<summary>"));
		// The instructions reach the compaction: Pi's summarizer prompt, or the extension that writes the summary.
		if (args.length) assert.ok(summary.includes("fixed summary: keep the plan"), summary);
		else assert.ok(requests().some((body) => body.messages.some((m) => rawText(m).includes("Additional focus: keep the plan"))), "Pi's summarizer did not get the instructions");
	});
}

await step("a member the main agent aborted and then compacted still shows that only the main agent wakes it, with its unread messages", async () => {
	await lockedMember("lockshow", ["-e", compactor]);
	assert.match((await team.call({ action: "compact", name: "lockshow" })).text, /^\[compacted\] subagent lockshow [^\n]* · only your direct message wakes it(\n|$)/);
	const mark = team.events.length;
	await run({ name: "lockknock", message: TEAM({ action: "send", to: "lockshow", body: "SAY knocked" }) });
	await report("lockknock", mark);
	assert.match((await team.call({ action: "status", name: "lockshow" })).text, /^\[compacted\] subagent lockshow [^\n]* · only your direct message wakes it, 1 unread waiting(\n|$)/);
	assert.match((await team.call({ action: "status" })).text, /^\[compacted\] subagent lockshow [^\n]* · only your direct message wakes it, 1 unread waiting$/m);
	assert.match(plain((await teamCall({ action: "members" })).text), /\n- lockshow: stopped \(only main wakes it\) — test member\n/);
});

await step("compact with wake false writes nothing when the compaction fails, and its result starts a turn", async () => {
	await lockedMember("keepfail", ["-e", compactor]);
	const from = team.events.length;
	const r = await team.call({ action: "compact", name: "keepfail", instructions: "CANCEL", message: KEPT, wake: false, waitMs: 0 });
	assert.match(r.text, /^\[compacting\] /);
	const result = await team.waitMessage("subagent-result", from);
	assert.match(result.content, /^\[error\] subagent keepfail [^\n]* · compaction failed: Compaction cancelled · only your direct message wakes it\n\nYour message was not written to its context: no compaction completed, or appending it failed\.\n\nNotices: compaction refused$/);
	assert.ok(team.events.slice(from, result.at).some((e) => e.type === "agent_start"), "the result started no turn");
	await team.waitEvent((e) => e.type === "agent_settled", result.at);
	const mark = team.events.length;
	await teamCall({ action: "send", to: "keepfail", body: "SAY after failure" });
	assert.match(await report("keepfail", mark), /after failure$/);
	assert.ok(!requestsBy("keepfail").at(-1).messages.some((m) => rawText(m).includes(keptText)), "the message was written");
});

await step("compact with wake false reports the message unwritten when the member cannot append it after the compaction, and its result starts a turn", async () => {
	const breaker = join(WORK_DIR, "break-session-extension.ts");
	const marker = join(WORK_DIR, "broken-session");
	// Loaded before the subagent extension: after a manual compaction it replaces the session file with a directory, so Pi's next append fails.
	fs.writeFileSync(
		breaker,
		`import fs from "node:fs";
export default function (pi) {
	pi.on("session_compact", async (event, ctx) => {
		if (event.reason !== "manual") return;
		const file = ctx.sessionManager.getSessionFile();
		fs.renameSync(file, file + ".saved");
		fs.mkdirSync(file);
		fs.writeFileSync(${JSON.stringify(marker)}, file);
	});
}
`,
	);
	await lockedMember("keepbroken", ["--no-extensions", "-e", breaker, "-e", fileURLToPath(new URL("..", import.meta.url))]);
	const from = team.events.length;
	await team.call({ action: "compact", name: "keepbroken", message: KEPT, wake: false, waitMs: 0 });
	const result = await team.waitMessage("subagent-result", from);
	assert.ok(fs.existsSync(marker), "the session file was not replaced");
	assert.match(result.content, /^\[compacted\] subagent keepbroken [^\n]* \(manual\) · only your direct message wakes it\n\nYour message was not written to its context: no compaction completed, or appending it failed\.$/);
	assert.ok(team.events.slice(from, result.at).some((e) => e.type === "agent_start"), "the result started no turn");
	await team.waitEvent((e) => e.type === "agent_settled", result.at);
	const file = fs.readFileSync(marker, "utf8");
	fs.rmSync(file, { recursive: true });
	fs.renameSync(`${file}.saved`, file);
});

await step("compact and team limits: wake false needs message, wake is for compact only, and length errors state the length; a body of 8000 characters is sent", async () => {
	for (const [args, error] of [
		[{ action: "compact", name: "keeppi", wake: false }, /compact with wake: false requires message/],
		[{ action: "status", name: "keeppi", wake: true }, /wake applies to compact and rewind only/],
		[{ action: "compact", name: "keeppi", instructions: "i".repeat(8001) }, /instructions are 8001 characters, over 8000; put what the member must keep word for word in message: with wake: true \(the default\) it runs on message once compacted; with wake: false message stays in its context and it stays stopped$/],
		[{ action: "run", name: "longrole", description: "d".repeat(101), message: "SAY x" }, /description is 101 characters, over 100/],
	]) {
		const r = await team.call(args);
		assert.ok(r.isError, r.text);
		assert.match(r.text, error);
	}
	for (const [args, error] of [
		[{ action: "send", to: "keeppi", body: "b".repeat(8001) }, /body is 8001 characters, over 8000; /],
		[{ action: "topic", body: "t".repeat(2001) }, /topic is 2001 characters, over 2000; /],
		[{ action: "topic" }, /topic requires body, which holds the topic text/],
	]) {
		const r = await teamCall(args);
		assert.ok(r.isError, r.text);
		assert.match(r.text, error);
	}
	const from = team.events.length;
	await run({ name: "longbody", message: TEAM({ action: "send", to: "main", body: "y".repeat(8000) }) });
	const note = await team.waitMessage("team-message", from);
	assert.ok(note.content.endsWith(`\n${"y".repeat(8000)}`), note.content.slice(0, 200));
	await finished("longbody");
});

const slowExit = join(WORK_DIR, "slow-exit-extension.ts");
// Holds the member's process for 3 seconds after each run ends, within the extension's 5-second kill timeout.
fs.writeFileSync(slowExit, 'export default function (pi) { pi.on("session_shutdown", () => new Promise((done) => setTimeout(done, 3000))); }\n');

await step("a member with a queued compaction is not woken between the end of its run and the compaction; an abort there locks it", async () => {
	const args = ["-e", compactor, "-e", slowExit];
	await run({ name: "gapc", model: "fake/fake-keep", args, message: "SLOW 1000 SAY gapc first", waitMs: 0 });
	assert.match((await team.call({ action: "compact", name: "gapc", instructions: "WAIT 1000" })).text, /If its run ends first, it compacts afterwards\./);
	assert.match((await team.call({ action: "status", name: "gapc", waitMs: 30_000 })).text, /^\[settled\] subagent gapc [^\n]*\n\ngapc first/);
	let mark = team.events.length;
	assert.match(plain((await teamCall({ action: "send", to: "gapc", body: "SAY after the compaction" })).text), /^Sent #\d+ to gapc \(compacting; reads it afterwards\)\.$/);
	// The run's process has not exited, so the compaction has not started.
	assert.match((await team.call({ action: "status", name: "gapc", waitMs: 0 })).text, /^\[settled\] subagent gapc /);
	const compacted = await team.waitMessage("subagent-result", mark);
	assert.match(compacted.content, /^\[compacted\] subagent gapc /);
	assert.match(await report("gapc", compacted.at + 1), /after the compaction$/);
	// The same gap again, now ended by abort: the member is locked, and the message held for after the compaction does not wake it.
	assert.match(plain((await teamCall({ action: "send", to: "gapc", body: "SLOW 1000 SAY gapc second" })).text), /\(woken\)\.$/);
	assert.match((await team.call({ action: "compact", name: "gapc", instructions: "WAIT 1000" })).text, /If its run ends first, it compacts afterwards\./);
	assert.match((await team.call({ action: "status", name: "gapc", waitMs: 30_000 })).text, /^\[settled\] subagent gapc [^\n]*\n\ngapc second/);
	mark = team.events.length;
	assert.match(plain((await teamCall({ action: "send", to: "gapc", body: "SAY should not run" })).text), /\(compacting; reads it afterwards\)\.$/);
	assert.match((await team.call({ action: "abort", name: "gapc", retire: false })).text, /^\[settled\] subagent gapc /);
	const before = requestsBy("gapc").length;
	await sleep(5000);
	assert.equal(requestsBy("gapc").length, before, "the held message woke the member");
	assert.ok(!team.messages(mark).some((m) => m.customType === "subagent-result"), "a run or compaction followed the abort");
});

await step("a member's direct message to an aborted member whose process still exits tells the main agent once", async () => {
	await run({ name: "exiter", args: ["-e", slowExit], message: "HANG", waitMs: 300 });
	await run({ name: "nudger", message: TEAMS([{ action: "wait", ms: 60_000 }, { action: "send", to: "exiter", body: "SAY never" }]), waitMs: 0 });
	await until(() => requestsBy("nudger").length > 0);
	const from = team.events.length;
	assert.match((await team.call({ action: "abort", name: "exiter", retire: false, when: "now" })).text, /^\[aborted\] subagent exiter/);
	// nudger sends while exiter's process takes 3 seconds to exit, whose end routes exiter's unread messages again.
	await teamCall({ action: "send", to: "nudger", body: "go" });
	const seq = (await team.waitMessage("team-notice", from)).content.match(/^\[team\] #(\d+) nudger → exiter is waiting/)?.[1] ?? assert.fail("no notice");
	await finished("nudger");
	await sleep(4000);
	assert.equal(team.messages(from).filter((m) => m.customType === "team-notice" && m.content.startsWith(`[team] #${seq} `)).length, 1);
});

const teamMessages = async (parent) =>
	(await parent.request({ type: "get_entries" })).data.entries.filter((e) => e.type === "custom_message" && e.customType === "team-message");
const logOf = (sessionFile) => join(sessionFile.replace(/\.jsonl$/, ""), "team.jsonl");
const nextSeq = (log) =>
	Math.max(
		0,
		...fs
			.readFileSync(log, "utf8")
			.split("\n")
			.map((line) => {
				try {
					return JSON.parse(line).seq ?? 0;
				} catch {
					return 0;
				}
			}),
	) + 1;
const missed = (seq, body, from = "alpha") => `${JSON.stringify({ t: "msg", seq, at: Date.now(), from, to: ["main"], notify: ["main"], body })}\n`;
/** The team id that the first line of a team log holds. */
const teamIdOf = (log) => JSON.parse(fs.readFileSync(log, "utf8").split("\n")[0]).id;
await step("switch moves a stopped member to another model in the same session; with message, it runs on it at once", async () => {
	await run({ name: "swapper", message: "SAY swap one" });
	const r = await team.call({ action: "switch", name: "swapper", model: "fake/fake-keep", message: "SAY swap two" });
	assert.match(
		r.text,
		/^swapper now runs on fake\/fake-keep:off \(was fake\/fake-model:off\)\. ctx 1\.7K — its next request pays full input price for that context\.\n\n\[settled\] subagent swapper · fake\/fake-keep:off · 1 turns · [^\n]*\n\nswap two/,
	);
	const last = requestsBy("swapper").at(-1);
	assert.equal(last.model, "fake-keep");
	assert.ok(last.messages.some((m) => m.role === "user" && rawText(m).startsWith("SAY swap one")), "the session history is missing");
});

await step("switch on a running member whose run ends before a safe point keeps that run on the old model and applies to its next run", async () => {
	const mark = team.events.length;
	await run({ name: "runswap", message: "SLOW 5000 SAY runswap first", waitMs: 0 });
	for (const [args, error] of [
		[{ model: "fake/fake-keep", when: "now" }, /switch with when: now requires message/],
		[{ model: "fake/fake-keep", message: "SAY too soon" }, /runswap is running; with message, switch requires when: now/],
	]) {
		const refused = await team.call({ action: "switch", name: "runswap", ...args });
		assert.ok(refused.isError, refused.text);
		assert.match(refused.text, error);
	}
	const switched = await team.call({ action: "switch", name: "runswap", model: "fake/fake-keep" });
	assert.equal(switched.text, "runswap now runs on fake/fake-keep:off from its next safe point (was fake/fake-model:off).");
	assert.match((await team.call({ action: "status", name: "runswap", waitMs: 0 })).text, /^\[running\] subagent runswap [^\n]* · switches to fake\/fake-keep:off at its next safe point\n/);
	assert.equal((await team.call({ action: "switch", name: "runswap", model: "fake/fake-keep" })).text, "runswap is already set to fake/fake-keep:off.");
	assert.match(await report("runswap", mark), /^\[settled\] subagent runswap · fake\/fake-model:off · [^\n]*\n\nrunswap first/);
	assert.equal(requestFor("SLOW 5000 SAY runswap first").model, "fake-model");
	const woken = team.events.length;
	assert.match(plain((await teamCall({ action: "send", to: "runswap", body: "SAY runswap second" })).text), /\(woken\)\.$/);
	assert.match(await report("runswap", woken), /^\[settled\] subagent runswap · fake\/fake-keep:off · [^\n]*\n\nrunswap second/);
	assert.equal(requestsBy("runswap").at(-1).model, "fake-keep");
});

await step("a wake that waits for the previous run's process to exit keeps the model it was woken with; a switch then applies to the run after it", async () => {
	await run({ name: "lateswap", args: ["-e", slowExit], message: "SAY late one" });
	// The run's process is still exiting, so the wake waits for it.
	const mark = team.events.length;
	assert.match(plain((await teamCall({ action: "send", to: "lateswap", body: "SAY late two" })).text), /\(woken\)\.$/);
	assert.match((await team.call({ action: "switch", name: "lateswap", model: "fake/fake-keep" })).text, /^lateswap now runs on fake\/fake-keep:off from its next safe point/);
	assert.match(await report("lateswap", mark), /^\[settled\] subagent lateswap · fake\/fake-model:off · [^\n]*\n\nlate two/);
	assert.equal(requestsBy("lateswap").at(-1).model, "fake-model");
});

await step("a thinking switch keeps the member's model for its next runs, and the team log records it", async () => {
	const first = await run({ name: "thinker", model: "fake/fake-think:low", message: "SAY think one" });
	assert.match(first.text, /^\[settled\] subagent thinker · fake\/fake-think:low · /);
	assert.equal(requestsBy("thinker").at(-1).reasoning_effort, "low");
	const switched = await team.call({ action: "switch", name: "thinker", thinking: "high" });
	assert.equal(switched.text, "thinker now runs on fake/fake-think:high from its next run (was fake/fake-think:low).");
	const mark = team.events.length;
	await teamCall({ action: "send", to: "thinker", body: "SAY think two" });
	assert.match(await report("thinker", mark), /^\[settled\] subagent thinker · fake\/fake-think:high · [^\n]*\n\nthink two/);
	assert.equal(requestsBy("thinker").at(-1).reasoning_effort, "high");
	const log = logOf((await team.request({ type: "get_state" })).data.sessionFile);
	const records = fs.readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
	const thinker = records.filter((record) => record.t === "member" && record.name === "thinker");
	assert.deepEqual(thinker.at(-1).args.slice(4), ["--model", "fake/fake-think", "--thinking", "high"]);
	const refused = await team.call({ action: "switch", name: "thinker" });
	assert.ok(refused.isError && /switch requires model or thinking/.test(refused.text), refused.text);
	assert.equal((await team.call({ action: "switch", name: "thinker", thinking: "high" })).text, "thinker is already set to fake/fake-think:high.");
});

const stall = join(WORK_DIR, "stall-extension.ts");
// Holds every tool call for 15 seconds, deaf to an abort, so stopping the run takes the 10-second kill.
fs.writeFileSync(stall, 'export default function (pi) { pi.on("tool_call", () => new Promise((done) => setTimeout(done, 15000))); }\n');

await step("switch now stops a running member and runs it on message with the new settings in one call; a member's direct message during the stop reaches the new run", async () => {
	await run({ name: "hotswap", args: ["-e", stall], message: "BASH echo stalled", waitMs: 0 });
	await until(() => requestsBy("hotswap").length > 0);
	// A switch from its next run first: the result's `was` names the model the run actually uses.
	await team.call({ action: "switch", name: "hotswap", model: "fake/fake-keep" });
	const from = team.events.length;
	// poker sends while the switch call waits for the stalled run to be killed.
	await run({ name: "poker", message: `SLOW 4000 ${TEAM({ action: "send", to: "hotswap", body: "poked" })}`, waitMs: 0 });
	const r = await team.call({ action: "switch", name: "hotswap", model: "fake/fake-think:high", when: "now", message: "SAY hot", waitMs: 0 });
	assert.match(r.text, /^hotswap now runs on fake\/fake-think:high \(was fake\/fake-model:off\)\.[^\n]*\n\n\[aborted\] subagent hotswap [^\n]* · by main\n\n\[running\] subagent hotswap /);
	await finished("poker");
	assert.match(plain(rawText(requestsBy("poker").at(-1).messages.findLast((m) => m.role === "tool"))), /^Sent #\d+ to hotswap \(running\)\.$/);
	assert.match(await report("hotswap", from), /^\[settled\] subagent hotswap · fake\/fake-think:high · [^\n]*\n\nhot$/);
	await sleep(1000);
	const last = requestsBy("hotswap").at(-1);
	assert.equal(last.model, "fake-think");
	assert.equal(last.messages.filter((m) => rawText(m).includes("poker → you (direct):\npoked\n")).length, 1, "the new run did not read the message once");
	const about = team.messages(from).filter((m) => m.content.includes("hotswap"));
	assert.ok(!about.some((m) => m.customType === "team-notice" || m.customType === "subagent-notice"), about.map((m) => m.content).join("\n"));
	// One run after the stop, with one request, and the stopped run's result only in the switch result.
	assert.equal(requestsBy("hotswap").filter((body) => body.model !== "fake-model").length, 1, "hotswap ran more than once");
	assert.ok(!about.some((m) => m.customType === "subagent-result" && /^\[aborted\]/.test(m.content)), "the stopped run's result was delivered again");
});

await step("Esc during switch now leaves the member aborted on the new settings without running it; a member's direct message does not wake it", async () => {
	await run({ name: "escswap", args: ["-e", stall], message: "BASH echo stalled", waitMs: 0 });
	await until(() => requestsBy("escswap").length > 0);
	const from = team.events.length;
	team.prompt(`CALL ${JSON.stringify({ action: "switch", name: "escswap", model: "fake/fake-think:high", when: "now", message: "SAY should not run", waitMs: 0 })}`);
	await team.waitEvent((e) => e.type === "tool_execution_start" && e.toolName === "subagent", from);
	await sleep(1000);
	team.send({ type: "clear_queue" });
	team.send({ type: "abort" });
	const end = await team.waitEvent((e) => e.type === "tool_execution_end" && e.toolName === "subagent", from);
	assert.match(
		end.result.content[0].text,
		/^escswap now runs on fake\/fake-think:high from its next run \(was fake\/fake-model:off\)\.[^\n]* The call was cancelled, so it stopped without running on message\.\n\n\[aborted\] subagent escswap [^\n]* · by main/,
	);
	await team.waitEvent((e) => e.type === "agent_settled", team.events.indexOf(end));
	assert.match(plain((await teamCall({ action: "members" })).text), /\n- escswap: stopped \(only main wakes it\) — test member\n/);
	const mark = team.events.length;
	await run({ name: "escknock", message: TEAM({ action: "send", to: "escswap", body: "SAY woke" }) });
	assert.match(plain(await report("escknock", mark)), /team: Sent #\d+ to escswap \(stopped, not woken: the main agent stopped it; the main agent was told\)\.$/);
	await sleep(2000);
	assert.ok(requestsBy("escswap").every((body) => body.model === "fake-model"), "escswap ran after the cancelled switch");
});

await step("compact now stops a running member and compacts it in one call; a member's direct message during the stop is routed after the compaction", async () => {
	await run({ name: "nowc", model: "fake/fake-keep", args: ["-e", stall, "-e", compactor], message: "BASH echo stalled", waitMs: 0 });
	await until(() => requestsBy("nowc").length > 0);
	const from = team.events.length;
	// nowpoker sends while the compact call waits for the stalled run to be killed, then waits for nowc's reply, so no result ends that call early.
	await run({ name: "nowpoker", message: `SLOW 4000 ${TEAMS([{ action: "send", to: "nowc", body: "SAY after now" }, { action: "wait", ms: 60_000 }])}`, waitMs: 0 });
	const before = await compactionsOf("nowc");
	const r = await team.call({ action: "compact", name: "nowc", when: "now", instructions: "keep it", waitMs: 60_000 });
	assert.match(r.text, /^\[aborted\] subagent nowc [^\n]* · by main\n\n\[compacted\] subagent nowc · /);
	assert.equal(await compactionsOf("nowc"), before + 1);
	// The message woke nowc once the compaction ended, and its final reply went back to nowpoker.
	await finished("nowpoker");
	const seen = requestsBy("nowpoker").at(-1).messages.map(rawText);
	assert.ok(seen.some((m) => /^Sent #\d+ to nowc \(running\)\.$/.test(plain(m))), "the message did not find nowc running");
	assert.ok(seen.some((m) => /nowc → you \(direct\):\nFinal reply of nowc \(settled\)[^]*\n\nafter now\n/.test(m)), "nowc's reply is missing");
	assert.ok(!team.messages(from).some((m) => m.customType === "team-notice" && m.content.includes("nowc's inbox")), "a stuck-message notice");
});

await step("compact now with wake false writes the message after the summary and leaves the member stopped", async () => {
	await run({ name: "nowkeep", model: "fake/fake-keep", args: ["-e", stall, "-e", compactor], message: "BASH echo stalled", waitMs: 0 });
	await until(() => requestsBy("nowkeep").length > 0);
	const r = await team.call({ action: "compact", name: "nowkeep", when: "now", message: KEPT, wake: false, waitMs: 60_000 });
	assert.match(r.text, /^\[aborted\] subagent nowkeep [^\n]* · by main\n\n\[compacted\] subagent nowkeep [^\n]*\n\nYour message waits in its context for its next run\.$/);
	const before = requestsBy("nowkeep").length;
	await sleep(1000);
	assert.equal(requestsBy("nowkeep").length, before, "the member ran");
	const mark = team.events.length;
	await teamCall({ action: "send", to: "nowkeep", body: "SAY kept now" });
	assert.match(await report("nowkeep", mark), /kept now$/);
	assert.equal(requestsBy("nowkeep").at(-1).messages.map(rawText).join("\n").split(keptText).length, 2, "the message is not there once");
});

await step("Esc during compact now starts no compaction and leaves the member locked", async () => {
	await run({ name: "escc", args: ["-e", stall, "-e", compactor], message: "BASH echo stalled", waitMs: 0 });
	await until(() => requestsBy("escc").length > 0);
	const before = await compactionsOf("escc");
	const from = team.events.length;
	team.prompt(`CALL ${JSON.stringify({ action: "compact", name: "escc", when: "now", message: "SAY should not run", waitMs: 0 })}`);
	await team.waitEvent((e) => e.type === "tool_execution_start" && e.toolName === "subagent", from);
	await sleep(1000);
	team.send({ type: "clear_queue" });
	team.send({ type: "abort" });
	const end = await team.waitEvent((e) => e.type === "tool_execution_end" && e.toolName === "subagent", from);
	assert.match(
		end.result.content[0].text,
		/^escc: the call was cancelled, so it stopped without compacting\.\n\n\[aborted\] subagent escc [^\n]* · by main · only your direct message wakes it(\n|$)/,
	);
	await team.waitEvent((e) => e.type === "agent_settled", team.events.indexOf(end));
	await sleep(2000);
	assert.equal(await compactionsOf("escc"), before);
	assert.match(plain((await teamCall({ action: "members" })).text), /\n- escc: stopped \(only main wakes it\) — test member\n/);
});

/** Hires member `name` on a team wait of a minute and waits until it is in that wait, past its first model request. */
const waiting = async (name, args = {}) => {
	await run({ name, message: TEAMS([{ action: "wait", ms: 60_000 }, { action: "members" }]), waitMs: 0, ...args });
	await until(() => requestsBy(name).length > 0);
	await sleep(1500);
};
/** Holds a real shell tool until the parent releases it, independent of scheduling delays. */
const heldTool = async (name, args = {}) => {
	const ready = join(WORK_DIR, `${name}-tool-ready`);
	const release = join(WORK_DIR, `${name}-tool-release`);
	const releaseTool = () => fs.writeFileSync(release, "");
	const quote = (file) => "'" + file.replaceAll("\\", "/").replaceAll("'", "'\\''") + "'";
	try {
		await run({ name, ...args, message: `BASH : > ${quote(ready)}; while [ ! -f ${quote(release)} ]; do sleep 0.05; done`, waitMs: 0 });
		await until(() => fs.existsSync(ready));
		return releaseTool;
	} catch (error) {
		releaseTool();
		throw error;
	}
};
/** Member `id`'s next result from event index `from`, once the main agent's turn on it has ended. */
const resultOf = async (id, from) => {
	const result = await team.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === id, from);
	await team.waitEvent((e) => e.type === "agent_settled", team.events.indexOf(result));
	return asMessage(result).content.trimEnd();
};

await step("abort stops a running member at its next safe point: a member in team wait returns from it early and makes no model request after it; a timed-out wait shows what changed", async () => {
	await waiting("safeab");
	const shown = (await teamCall({ action: "wait", ms: 500 })).text;
	assert.match(shown, /^No messages for you within 500ms\.\n\nTeam(: no changes\.|:(\n- [^\n]*)+)$/);
	// A second wait repeats no change; it shows that the busy members are alive.
	assert.match((await teamCall({ action: "wait", ms: 300 })).text, /^No messages for you within 300ms\.\n\nTeam:(\n- [^\n]*)*\n- safeab running \d+s · team \d+s · last event \d+s ago[^\n]*(\n- [^\n]*)*$/);
	const from = team.events.length;
	const started = Date.now();
	const r = await team.call({ action: "abort", name: "safeab", retire: false });
	assert.match(
		r.text,
		/^\[running\] subagent safeab [^\n]* · stops at its next safe point\n\nIt stops at its next safe point, once its current tool calls finish and before its next model request; its result arrives then\./,
	);
	assert.match(await resultOf("safeab", from), /^\[aborted\] subagent safeab [^\n]* · by main · only your direct message wakes it/);
	assert.ok(Date.now() - started < 30_000, "the wait was not cut short");
	assert.equal(requestsBy("safeab").length, 1, "the member made a model request after its safe point");
	// A member's first footer shows main, itself and the others, and its timed-out wait says when only main can bring news.
	const mark = team.events.length;
	await run({ name: "alone", message: TEAM({ action: "wait", ms: 300 }), waitMs: 0 });
	assert.match(
		await report("alone", mark),
		new RegExp(
			String.raw`team: No team messages for you within 300ms\.\n\nTeam:\n- main · ${CTX}\n- you · ${CTX}\n(- [^\n]*\n)*` +
				String.raw`No other member is running; only main can bring new messages\. If your work is done, end your run with your final reply\.$`,
		),
	);
});

await step("a member's footers start with its own context, leave out the recipients a send shows, show the rest once, and say when a timed-out wait finds no change", async () => {
	await run({ name: "footy", message: TEAMS([{ action: "send", to: "main", body: "footy here" }, { action: "wait", ms: 300 }]), waitMs: 0 });
	await finished("footy");
	const tools = [...new Set(requestsBy("footy").flatMap((body) => body.messages).filter((m) => m.role === "tool").map(rawText))];
	const [sent, waited] = [tools.find((t) => t.startsWith("Sent #")), tools.find((t) => t.startsWith("No team messages"))];
	assert.ok(sent && waited, JSON.stringify(tools));
	assert.match(sent, new RegExp(String.raw`^Sent #\d+ to main \(${CTX}\)\.\n\nTeam:\n- you · ${CTX}(\n- |$)`));
	assert.doesNotMatch(sent, /\n- main/);
	const named = (t) => [...t.matchAll(/^- ([a-z][a-z0-9-]*) /gm)].map((m) => m[1]);
	assert.deepEqual(named(waited).filter((name) => named(sent).includes(name)), [], "the wait repeats a line the send showed");
	// Lines past the cap of the send's footer follow in the next one, so the two cover every other member.
	if (!/\n- \+\d+ more: team members$/.test(sent)) assert.match(waited, /^No team messages for you within 300ms\.\n\nTeam: no changes\.(\n|$)/);
	else if (!/\n- \+\d+ more: team members(\n|$)/.test(waited)) {
		const roster = (await teamCall({ action: "members" })).text;
		const others = [...roster.matchAll(/^- ([a-z][a-z0-9-]*): /gm)].map((m) => m[1]).filter((name) => name !== "main" && name !== "footy");
		assert.deepEqual([...named(sent), ...named(waited)].filter((name) => name !== "you").sort(), others.sort());
	}
});

await step("a compaction of a member's context makes its next footer show the team again", async () => {
	const boundary = join(WORK_DIR, "reset-compaction-extension.ts");
	// Compacts once after the first tool batch, keeping the whole branch so the scripted wait still follows; the new compaction is what resets the footer.
	fs.writeFileSync(
		boundary,
		`export default function (pi) {
	let done = false;
	pi.on("turn_end", async (event, ctx) => {
		if (done || !event.toolResults.length) return;
		done = true;
		return { entries: [...event.entries, { type: "compaction", summary: "reset summary", firstKeptEntryId: ctx.sessionManager.getBranch()[0].id }] };
	});
}
`,
	);
	await run({ name: "resetter", message: TEAMS([{ action: "send", to: "main", body: "before" }, { action: "wait", ms: 100 }]), args: ["-e", boundary], waitMs: 0 });
	await finished("resetter");
	const waited = [...new Set(requestsBy("resetter").flatMap((body) => body.messages).filter((m) => m.role === "tool").map(rawText))].find((t) => t.startsWith("No team messages"));
	assert.match(waited ?? "", new RegExp(String.raw`^No team messages for you within 100ms\.\n\nTeam:\n- main · ${CTX}\n- you · ${CTX}`));
});

await step("a member's context passing another 10% of its compact point sends the main agent a notice that starts no turn", async () => {
	const from = team.events.length;
	// 9.2K and then 30.2K of the default model's 111.6K compact point.
	await run({ name: "grower", message: "USAGE 9000,30000 BASH true" });
	const notices = team.messages(from).filter((m) => m.customType === "subagent-notice" && m.content.startsWith("[subagent] grower "));
	assert.deepEqual(notices.map((m) => m.content), ["[subagent] grower passed 20% of its compact point · ctx 30.2K/111.6K 27%."]);
});

await step("the main agent's direct message sent while an abort waits for the member's safe point wakes it once the run has stopped, ahead of a member's earlier message", async () => {
	const release = await heldTool("abortdm");
	const from = team.events.length;
	try {
		assert.match((await team.call({ action: "abort", name: "abortdm", retire: false })).text, / · stops at its next safe point\n/);
		await run({ name: "abortpeer", message: TEAM({ action: "send", to: "abortdm", body: "SAY from peer" }), waitMs: 0 });
		assert.match(plain(await report("abortpeer", from)), /\nteam: Sent #\d+ to abortdm \(running\)\.(\n|$)/);
		assert.match(plain((await teamCall({ action: "send", to: "abortdm", body: "SAY rewoken" })).text), /^Sent #\d+ to abortdm \(running\)\.$/);
	} finally {
		release();
	}
	const aborted = await resultOf("abortdm", from);
	assert.match(aborted, /^\[aborted\] subagent abortdm [^\n]* · by main(\n|$)/);
	assert.doesNotMatch(aborted, /only your direct message wakes it/);
	const woken = await team.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "abortdm" && asMessage(e).content.trimEnd().endsWith("rewoken"), from);
	// The run the main agent's message started reports to it.
	assert.match(asMessage(woken).content.trimEnd(), /^\[settled\] subagent abortdm [^\n]*\n\nrewoken$/);
	await team.waitEvent((e) => e.type === "agent_settled", team.events.indexOf(woken));
	assert.ok(!team.messages(from).some((m) => m.customType === "team-notice" && m.content.includes("abortdm's inbox")), "the message was reported stuck");
});

await step("compact at a running member's next safe point compacts it within its run, which then continues on the main agent's message; the main agent gets a notice", async () => {
	await waiting("safec", { model: "fake/fake-keep" });
	const before = await compactionsOf("safec");
	const from = team.events.length;
	const r = await team.call({ action: "compact", name: "safec", instructions: "keep safec", message: "SAY resumed" });
	assert.match(r.text, /^\[running\] subagent safec [^\n]* · compacts at its next safe point\n\nIt compacts at its next safe point, [^\n]*, then continues its run, reading your message\./);
	assert.match(await resultOf("safec", from), /^\[settled\] subagent safec · fake\/fake-keep:off · \d+ turns · [^\n]* · compacted [\d.]+K?→[\d.]+K? \(manual\)\n\nresumed$/);
	assert.ok(
		team.messages(from).some((m) => m.customType === "subagent-notice" && /^\[subagent\] safec compacted [\d.]+K?→[\d.]+K? \(manual\) · ctx [^\n]* at its safe point; it continues its run\.$/.test(m.content)),
		"no notice of the compaction",
	);
	assert.equal(await compactionsOf("safec"), before + 1);
	assert.ok(requests().some((body) => body.messages.some((m) => rawText(m).includes("Additional focus: keep safec"))), "the instructions did not reach the compaction");
	assert.ok(requestsBy("safec").at(-1).messages.some((m) => rawText(m).includes("<summary>")), "the run did not continue on the compacted context");
});

await step("switch at a running member's next safe point changes the model of the run it is in", async () => {
	await waiting("safesw");
	const from = team.events.length;
	assert.equal(
		(await team.call({ action: "switch", name: "safesw", model: "fake/fake-think:high" })).text,
		"safesw now runs on fake/fake-think:high from its next safe point (was fake/fake-model:off). ctx 1.7K — its next request pays full input price for that context.",
	);
	assert.match(await resultOf("safesw", from), /^\[settled\] subagent safesw · fake\/fake-think:high · 3 turns · [^\n]*\n\nteam: Members:/);
	const [first, ...later] = requestsBy("safesw");
	assert.equal(first.model, "fake-model");
	assert.equal(later.length, 2);
	for (const body of later) assert.deepEqual([body.model, body.reasoning_effort], ["fake-think", "high"]);
	assert.ok(team.messages(from).some((m) => m.content === "[subagent] safesw switched to fake/fake-think:high at its safe point."), "no notice of the switch");
});

await step("a safe-point switch matches models as Pi does, and a thinking switch keeps the run's model", async () => {
	await waiting("fuzzy", { model: "fake-think:low" });
	const from = team.events.length;
	assert.match((await team.call({ action: "switch", name: "fuzzy", thinking: "high" })).text, /^fuzzy now runs on fake-think:high from its next safe point \(was fake\/fake-think:low\)\./);
	await resultOf("fuzzy", from);
	const [first, ...later] = requestsBy("fuzzy");
	assert.equal(first.reasoning_effort, "low");
	assert.equal(later.length, 2);
	for (const body of later) assert.deepEqual([body.model, body.reasoning_effort], ["fake-think", "high"]);
	assert.ok(team.messages(from).some((m) => m.content === "[subagent] fuzzy switched to fake/fake-think:high at its safe point."), "no notice of the switch");
});

await step("a safe-point switch names the thinking level Pi set when Pi fits the asked level to the model", async () => {
	// fake/fake-model does not reason, so Pi turns any level off.
	await waiting("clampsw");
	const from = team.events.length;
	await team.call({ action: "switch", name: "clampsw", thinking: "high" });
	await resultOf("clampsw", from);
	assert.ok(
		team.messages(from).some((m) => m.content === "[subagent] clampsw switched to fake/fake-model:off at its safe point; Pi fits high to the levels the model supports."),
		team.messages(from).map((m) => m.content).join("\n"),
	);
});

await step("a switch that arrives while another applies at a safe point applies at the next safe point", async () => {
	const slowSelect = join(WORK_DIR, "slow-select-extension.ts");
	fs.writeFileSync(slowSelect, 'export default function (pi) { pi.on("model_select", () => new Promise((done) => setTimeout(done, 3000))); }\n');
	await waiting("race", { args: ["-e", slowSelect] });
	const from = team.events.length;
	await team.call({ action: "switch", name: "race", model: "fake/fake-keep" });
	await team.call({ action: "switch", name: "race", model: "fake/fake-think" });
	assert.match(await resultOf("race", from), /^\[settled\] subagent race · fake\/fake-think:off · 3 turns · /);
	assert.deepEqual(requestsBy("race").map((body) => body.model), ["fake-model", "fake-keep", "fake-think"]);
	const notices = team.messages(from).filter((m) => m.content.startsWith("[subagent] race ")).map((m) => m.content);
	assert.deepEqual(notices, ["[subagent] race switched to fake/fake-keep:off at its safe point.", "[subagent] race switched to fake/fake-think:off at its safe point."]);
});

await step("a safe-point switch finds a model among the member's own models", async () => {
	const provider = join(WORK_DIR, "child-provider-extension.ts");
	const model = (id) => ({ id, name: id, api: "openai-completions", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 4096 });
	const config = { baseUrl: "http://127.0.0.1:8787/v1", api: "openai-completions", apiKey: "x", models: [model("child-one"), model("child-two")] };
	fs.writeFileSync(provider, `export default function (pi) { pi.registerProvider("child-only", ${JSON.stringify(config)}); }\n`);
	await waiting("catalog", { model: "child-only/child-one", args: ["-e", provider] });
	const from = team.events.length;
	await team.call({ action: "switch", name: "catalog", model: "child-only/child-two" });
	await resultOf("catalog", from);
	assert.deepEqual(requestsBy("catalog").map((body) => body.model), ["child-one", "child-two", "child-two"]);
	assert.ok(team.messages(from).some((m) => m.content.startsWith("[subagent] catalog switched to child-only/child-two")), "no notice of the switch");
});

await step("a member compacts at two safe points of one run", async () => {
	await waiting("twicec", { model: "fake/fake-keep" });
	const before = await compactionsOf("twicec");
	const from = team.events.length;
	await team.call({ action: "compact", name: "twicec", message: TEAMS([{ action: "wait", ms: 60_000 }, { action: "members" }]) });
	await until(() => requestsBy("twicec").length > 1);
	await sleep(1500);
	await team.call({ action: "compact", name: "twicec", message: "SAY twice" });
	assert.match(await resultOf("twicec", from), /^\[settled\] subagent twicec [^\n]* · compacted [\d.]+K?→[\d.]+K? \(manual\)\n\ntwice$/);
	assert.equal((await compactionsOf("twicec")) - before, 2);
});

await step("a safe-point compaction with nothing to compact lets the run continue and says so to both, naming instructions that went unused", async () => {
	await waiting("noopc");
	const from = team.events.length;
	await team.call({ action: "compact", name: "noopc", instructions: "keep noopc", message: "SAY still here" });
	assert.match(await resultOf("noopc", from), /^\[settled\] subagent noopc [^\n]* · Nothing to compact[^\n]*\n\nstill here$/);
	assert.ok(
		team.messages(from).some((m) =>
			/^\[subagent\] noopc had nothing to compact at its safe point \(Nothing to compact[^\n]*\), so your instructions were not applied; it continues its run\.$/.test(m.content),
		),
		team.messages(from).map((m) => m.content).join("\n"),
	);
	const resumed = rawText(requestsBy("noopc").at(-1).messages.findLast((m) => m.role === "user" && !isTeam(m)));
	assert.match(resumed, /^The main agent asked to compact your context at this point of your run; Pi found nothing to compact \(Nothing to compact[^\n]*\)\. Continue your task\.\n\nThe main agent's message:\nSAY still here$/);
});

await step("a compaction and a switch pending at the same safe point compact on the new model, and the run continues on it", async () => {
	const release = await heldTool("combo", { model: "fake/fake-think:low" });
	const from = team.events.length;
	try {
		await team.call({ action: "compact", name: "combo", message: "SAY combined" });
		assert.match((await team.call({ action: "switch", name: "combo", model: "fake-keep" })).text, /^combo now runs on fake-keep:low from its next safe point/);
	} finally {
		release();
	}
	assert.match(await resultOf("combo", from), /^\[settled\] subagent combo · fake\/fake-keep:\w+ · [^\n]* · compacted [\d.]+K?→[\d.]+K? \(manual\)\n\ncombined$/);
	assert.equal(requestsBy("combo").length, 2);
	assert.equal(requestsBy("combo").at(-1).model, "fake-keep");
});

await step("a compaction an extension cancels at a member's safe point ends its run in an error without continuing it", async () => {
	await waiting("cancelc", { model: "fake/fake-keep", args: ["-e", compactor] });
	const from = team.events.length;
	await team.call({ action: "compact", name: "cancelc", instructions: "CANCEL", message: "SAY should not run" });
	assert.match(await resultOf("cancelc", from), /^\[error\] subagent cancelc [^\n]* · compaction failed: Compaction cancelled(\n|$)/);
	assert.equal(requestsBy("cancelc").length, 1, "the run continued after the failed compaction");
	assert.ok(!team.messages(from).some((m) => m.customType === "subagent-notice" && m.content.includes("cancelc")), "the failure was also sent as a notice");
});

await step("a member whose process exits during the compaction at its safe point ends its run in an error and is not left running", async () => {
	const quitter = join(WORK_DIR, "quit-extension.ts");
	fs.writeFileSync(quitter, 'export default function (pi) { pi.on("agent_settled", (event, ctx) => { if (event.aborted) ctx.shutdown(); }); }\n');
	await waiting("quitc", { model: "fake/fake-keep", args: ["-e", quitter] });
	const from = team.events.length;
	await team.call({ action: "compact", name: "quitc" });
	assert.match(await resultOf("quitc", from), /^\[error\] subagent quitc [^\n]* · the process exited during the compaction at its safe point: Pi exited /);
	assert.match((await team.call({ action: "status", name: "quitc", waitMs: 0 })).text, /^\[error\] subagent quitc /);
});

await step("tree of a stopped member shows its entries with ids, @ on the leaf, and * on the branch; tree works for retired members, rejects unknown names and extra parameters", async () => {
	await run({ name: "treestop", message: "SAY first reply" });
	const mark = team.events.length;
	await teamCall({ action: "send", to: "treestop", body: "SAY second reply" });
	await report("treestop", mark);
	const stopped = await team.call({ action: "tree", name: "treestop" });
	assert.ok(!stopped.isError, stopped.text);
	const lines = stopped.text.split("\n");
	assert.equal(lines[0], "treestop session tree; * marks the current branch, @ the leaf. rewind and run from take an entry id as at.");
	for (const line of lines.slice(1)) assert.match(line, /^[*@] [0-9a-f]+ /);
	assert.match(stopped.text, /\n\* [0-9a-f]+ user: SAY first reply\n\* [0-9a-f]+ custom:team-message: \[team\] You are treestop,/);
	assert.match(stopped.text, /\n\* [0-9a-f]+ assistant: first reply\n\* [0-9a-f]+ user: The main agent sent you a team message\. Act on your team messages\.\n\* [0-9a-f]+ custom:team-message: \[team\] You are treestop,/);
	assert.match(stopped.text, /\n@ [0-9a-f]+ assistant: second reply$/);

	await run({ name: "treetool", message: "BASH echo tree-ok" });
	await team.call({ action: "abort", name: "treetool", retire: true });
	const retired = await team.call({ action: "tree", name: "treetool" });
	assert.ok(!retired.isError, retired.text);
	assert.match(retired.text, /\n\* [0-9a-f]+ assistant: \[tools: bash\]\n\* [0-9a-f]+ toolResult: bash\n@ [0-9a-f]+ assistant: ack$/);

	await run({ name: "treenone", message: "SAY x", args: ["-z"] });
	assert.equal((await team.call({ action: "tree", name: "treenone" })).text, "treenone has no session yet.");

	for (const [args, error] of [
		[{ action: "tree", name: "never-hired" }, /Unknown subagent name: never-hired\./],
		[{ action: "tree" }, /tree requires name/],
		[{ action: "tree", name: "treestop", waitMs: 1000 }, /tree takes only name/],
		[{ action: "tree", name: "treestop", message: "x" }, /tree takes only name/],
		[{ action: "tree", name: "treestop", wake: true }, /wake applies to compact and rewind only/],
	]) {
		const r = await team.call(args);
		assert.ok(r.isError, r.text);
		assert.match(r.text, error);
	}
});

await step("tree of a running member comes from the live process and shows the in-progress branch; tree falls back to the file once the process exits", async () => {
	const liveTreeExt = join(WORK_DIR, "live-tree-extension.ts");
	fs.writeFileSync(
		liveTreeExt,
		`export default function (pi) {
	pi.on("session_start", (_event, ctx) => {
		const sm = ctx.sessionManager;
		const orig = sm.getTree.bind(sm);
		sm.getTree = () => [
			...orig(),
			{
				entry: { type: "custom_message", id: "rpconly1", parentId: null, timestamp: new Date().toISOString(), customType: "rpc-probe", content: "rpc-only-sentinel", display: false },
				children: [],
			},
		];
	});
}
`,
	);
	const release = await heldTool("treelive", { args: ["-e", liveTreeExt] });
	try {
		const live = await team.call({ action: "tree", name: "treelive" });
		assert.ok(!live.isError, live.text);
		assert.match(live.text, /^treelive session tree; \* marks the current branch, @ the leaf\./);
		assert.match(live.text, /\n\* [0-9a-f]+ user: BASH /);
		assert.match(live.text, /\n@ [0-9a-f]+ assistant: \[tools: bash\]/);
		assert.match(live.text, /rpconly1 custom:rpc-probe: rpc-only-sentinel/);
	} finally {
		release();
	}
	await finished("treelive");
	const settledTree = (await team.call({ action: "tree", name: "treelive" })).text;
	assert.match(settledTree, /\n\* [0-9a-f]+ toolResult: bash\n@ [0-9a-f]+ assistant: ack$/);
	assert.doesNotMatch(settledTree, /rpc-only-sentinel/);

	await run({ name: "treeexiting", args: ["-e", slowExit], message: "SAY exiting" });
	const afterExit = await team.call({ action: "tree", name: "treeexiting" });
	assert.ok(!afterExit.isError, afterExit.text);
	assert.match(afterExit.text, /\n@ [0-9a-f]+ assistant: exiting$/);
});

await step("tree hides bookkeeping entries, attaches children to the nearest shown ancestor, indents branches after the first sibling, and bounds output to 16000 chars", async () => {
	await run({ name: "treefmt", message: "SAY trunk" });
	await until(() => childPids(team.child.pid).length === 0);
	const dir = join((await team.request({ type: "get_state" })).data.sessionFile.replace(/\.jsonl$/, ""), "subagents", "treefmt");
	const file = join(dir, fs.readdirSync(dir).find((f) => f.endsWith(".jsonl")));
	const entries = fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
	const userId = entries.find((e) => e.type === "message" && e.message.role === "user").id;
	const assistantId = entries.find((e) => e.type === "message" && e.message.role === "assistant").id;
	const ts = (n) => new Date(Date.now() + n * 1000).toISOString();
	// First sibling after userId is custom:team-message (already in entries); add a hidden label on assistantId as leaf,
	// then branch a second sibling under assistantId (via a hidden model_change), plus compaction and branch_summary.
	const extra = [
		{ type: "model_change", id: "hid00001", parentId: assistantId, timestamp: ts(1), provider: "fake", modelId: "fake-model" },
		{ type: "branch_summary", id: "brsum001", parentId: "hid00001", timestamp: ts(2), fromId: assistantId, summary: "abandoned trunk" },
		{ type: "compaction", id: "comp0001", parentId: "brsum001", timestamp: ts(3), summary: "kept summary", firstKeptEntryId: userId, tokensBefore: 5000 },
		{ type: "label", id: "lbl00001", parentId: "comp0001", timestamp: ts(4), targetId: "comp0001", label: "mark" },
		// Second branch off assistantId: sibling after the first gets two spaces of indent.
		{ type: "model_change", id: "hid00002", parentId: assistantId, timestamp: ts(5), provider: "fake", modelId: "fake-keep" },
		{ type: "message", id: "altusr01", parentId: "hid00002", timestamp: ts(6), message: { role: "user", content: "alt branch", timestamp: Date.now() } },
		{ type: "label", id: "lbl00002", parentId: "altusr01", timestamp: ts(7), targetId: "altusr01", label: "leaf-label" },
	];
	fs.appendFileSync(file, extra.map((e) => JSON.stringify(e)).join("\n") + "\n");
	const branched = await team.call({ action: "tree", name: "treefmt" });
	assert.ok(!branched.isError, branched.text);
	assert.doesNotMatch(branched.text, /hid00001|hid00002|lbl00001|lbl00002/);
	assert.match(branched.text, new RegExp(`\\n\\* ${assistantId} assistant: trunk\\n  brsum001 branch summary: abandoned trunk\\n  comp0001 compaction: kept summary\\n@   altusr01 user: alt branch$`));

	// Exceed 16000 chars and verify the earliest lines are omitted after the first line.
	let parentId = "lbl00002";
	const many = [];
	for (let i = 0; i < 200; i++) {
		const id = `bulk${String(i).padStart(4, "0")}`;
		many.push({ type: "message", id, parentId, timestamp: ts(10 + i), message: { role: "user", content: `msg ${i} ` + "x".repeat(80), timestamp: Date.now() } });
		parentId = id;
	}
	fs.appendFileSync(file, many.map((e) => JSON.stringify(e)).join("\n") + "\n");
	const bounded = await team.call({ action: "tree", name: "treefmt" });
	assert.ok(!bounded.isError, bounded.text);
	assert.ok(bounded.text.length <= 16_000, `length ${bounded.text.length}`);
	const blines = bounded.text.split("\n");
	assert.match(blines[0], /^treefmt session tree;/);
	assert.match(blines[1], /^… \d+ earlier lines omitted$/);
	assert.match(blines.at(-1), /^@   bulk0199 user: msg 199 /);
});

await step("rewind moves a stopped member to an earlier assistant entry, drops later conversation, rejects unknown at and invalid params, and branches the tree", async () => {
	await run({ name: "rewinder", message: "SAY turn one" });
	await team.call({ action: "switch", name: "rewinder", model: "fake/fake-keep", message: "SAY turn two secret-branch-marker" });
	const tree = (await team.call({ action: "tree", name: "rewinder" })).text;
	const a1 = tree.match(/^\* ([0-9a-f]+) assistant: turn one$/m)?.[1] ?? assert.fail(tree);

	await run({ name: "rewretired", message: "SAY ret" });
	await team.call({ action: "abort", name: "rewretired", retire: true });
	await run({ name: "rewnone", message: "SAY x", args: ["-z"] });

	for (const [args, error] of [
		[{ action: "rewind", name: "rewinder", at: "deadbeef" }, /entry deadbeef is not in rewinder's session; see subagent tree/],
		[{ action: "rewind", name: "rewinder" }, /rewind requires at/],
		[{ action: "rewind", name: "rewinder", at: a1, wake: false }, /rewind with wake: false requires message/],
		[{ action: "status", name: "rewinder", at: a1 }, /at applies to rewind and run with from only/],
		[{ action: "tree", name: "rewinder", at: a1 }, /at applies to rewind and run with from only/],
		[{ action: "rewind", name: "rewretired", at: a1 }, /rewretired is retired/],
		[{ action: "rewind", name: "rewnone", at: a1 }, /rewnone has no session yet/],
	]) {
		const r = await team.call(args);
		assert.ok(r.isError, r.text);
		assert.match(r.text, error);
	}

	const rewound = await team.call({ action: "rewind", name: "rewinder", at: a1, message: "SAY turn three after rewind" });
	assert.ok(!rewound.isError, rewound.text);
	assert.match(rewound.text, new RegExp(`^rewinder rewound to entry ${a1} \\(leaf ${a1}\\)\\.\\n\\n\\[settled\\] subagent rewinder .*\\n\\nturn three after rewind$`, "s"));

	const seen = requestsBy("rewinder").at(-1).messages.map(rawText).join("\n");
	assert.ok(seen.includes("SAY turn one") && seen.includes("turn one"), "earlier conversation missing");
	assert.ok(seen.includes(`[team] main rewound your session to entry ${a1}; what came after it stays on another branch of your session.`), "move notice missing");
	assert.ok(seen.includes("SAY turn three after rewind"), "new message missing");
	assert.ok(!seen.includes("secret-branch-marker") && !seen.includes("turn two"), "abandoned branch leaked");

	const branched = (await team.call({ action: "tree", name: "rewinder" })).text;
	assert.match(branched, /secret-branch-marker/);
	assert.match(branched, /\n\*   [0-9a-f]+ custom:team-message: \[team\] main rewound your session to entry /);
	assert.match(branched, /\n@   [0-9a-f]+ assistant: turn three after rewind$/);
});

await step("rewind to a user message drops that message; wake false writes message into the move notice and leaves the member stopped; root rewind resets leaf", async () => {
	await run({ name: "rewuser", message: "SAY dropped-user-turn" });
	const tree = (await team.call({ action: "tree", name: "rewuser" })).text;
	const s1 = tree.match(/^\* ([0-9a-f]+) system$/m)?.[1] ?? assert.fail(tree);
	const u1 = tree.match(/^\* ([0-9a-f]+) user: SAY dropped-user-turn$/m)?.[1] ?? assert.fail(tree);

	const before = requestsBy("rewuser").length;
	const rewound = await team.call({ action: "rewind", name: "rewuser", at: u1, wake: false, message: "SAY from notice" });
	assert.ok(!rewound.isError, rewound.text);
	assert.match(rewound.text, new RegExp(`^rewuser rewound to entry ${u1} \\(leaf ${s1}\\)\\.\\n\\n\\[settled\\] subagent rewuser `));
	await sleep(1000);
	assert.equal(requestsBy("rewuser").length, before, "wake false started a run");

	const mark = team.events.length;
	await teamCall({ action: "send", to: "rewuser", body: "SAY wakeup" });
	assert.match(await report("rewuser", mark), /wakeup$/);
	const seen = requestsBy("rewuser").at(-1).messages.map(rawText).join("\n");
	assert.ok(seen.includes(`[team] main rewound your session to entry ${u1}; what came after it stays on another branch of your session. Files the dropped part changed in the working directory stay as they are.\n\nThe main agent's message:\nSAY from notice`), seen);
	assert.ok(!seen.includes("dropped-user-turn"), "dropped user message remained");

	// Rewinding to a custom_message (the first move notice) sets leaf to its parent (s1), dropping the old move notice from the active branch.
	const afterWakeTree = (await team.call({ action: "tree", name: "rewuser" })).text;
	const n1 = afterWakeTree.match(/^\*\s+([0-9a-f]+) custom:team-message: \[team\] main rewound your session to entry /m)?.[1] ?? assert.fail(afterWakeTree);
	const customRewind = await team.call({ action: "rewind", name: "rewuser", at: n1, wake: false, message: "SAY custom leaf check" });
	assert.ok(!customRewind.isError, customRewind.text);
	assert.match(customRewind.text, new RegExp(`^rewuser rewound to entry ${n1} \\(leaf ${s1}\\)\\.\\n\\n`));
	const customTree = (await team.call({ action: "tree", name: "rewuser" })).text;
	assert.match(customTree, new RegExp(`\\n  \\s*${n1} custom:team-message:`));
	const mark2 = team.events.length;
	await teamCall({ action: "send", to: "rewuser", body: "SAY after custom" });
	assert.match(await report("rewuser", mark2), /after custom$/);
	const seenAfterCustom = requestsBy("rewuser").at(-1).messages.map(rawText).join("\n");
	assert.ok(seenAfterCustom.includes("SAY custom leaf check"));
	assert.ok(!seenAfterCustom.includes("SAY from notice"), "dropped custom_message remained on active branch");

	// Rewinding to a root user message (parentId === null) uses resetLeaf() and reports (leaf root).
	await run({ name: "rewroot", message: "SAY initial" });
	await until(() => childPids(team.child.pid).length === 0);
	const dir = join((await team.request({ type: "get_state" })).data.sessionFile.replace(/\.jsonl$/, ""), "subagents", "rewroot");
	const file = join(dir, fs.readdirSync(dir).find((f) => f.endsWith(".jsonl")));
	const lines = fs.readFileSync(file, "utf8").trim().split("\n");
	const header = JSON.parse(lines[0]);
	const rootUser = { type: "message", id: "rootu001", parentId: null, timestamp: new Date().toISOString(), message: { role: "user", content: "root-only", timestamp: Date.now() } };
	const rootAsst = { type: "message", id: "roota001", parentId: "rootu001", timestamp: new Date().toISOString(), message: { role: "assistant", content: [{ type: "text", text: "root-reply" }], api: "openai-completions", provider: "fake", model: "fake-model", usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: Date.now() } };
	fs.writeFileSync(file, [JSON.stringify(header), JSON.stringify(rootUser), JSON.stringify(rootAsst)].join("\n") + "\n");
	const rootRewind = await team.call({ action: "rewind", name: "rewroot", at: "rootu001" });
	assert.ok(!rootRewind.isError, rootRewind.text);
	assert.match(rootRewind.text, /^rewroot rewound to entry rootu001 \(leaf root\)\.\n\n/);
	const rootAfter = (await team.call({ action: "tree", name: "rewroot" })).text;
	assert.match(rootAfter, /\n@   [0-9a-f]+ custom:team-message: \[team\] main rewound your session to entry rootu001/);
});

await step("rewind with when now stops a running member and rewinds; abandoned-branch DMs arrive on next run; Esc cancels without rewinding", async () => {
	await run({ name: "rewrun", args: ["-e", slowExit], message: "SAY step one" });
	const tree1 = (await team.call({ action: "tree", name: "rewrun" })).text;
	const a1 = tree1.match(/^[*@] ([0-9a-f]+) assistant: step one$/m)?.[1] ?? assert.fail(tree1);

	let mark = team.events.length;
	const dmSeq = seqOf(await teamCall({ action: "send", to: "rewrun", body: "SAY branch-only-dm" }));
	await report("rewrun", mark);

	const ready = join(WORK_DIR, "rewrun-ready");
	const release = join(WORK_DIR, "rewrun-release");
	const q = (f) => "'" + f.replaceAll("\\", "/").replaceAll("'", "'\\''") + "'";
	await teamCall({ action: "send", to: "rewrun", body: `BASH : > ${q(ready)}; while [ ! -f ${q(release)} ]; do sleep 0.05; done` });
	await until(() => fs.existsSync(ready));

	const beforeStop = requestsBy("rewrun").length;
	const stoppedRewind = await team.call({ action: "rewind", name: "rewrun", at: a1, when: "now" });
	fs.writeFileSync(release, "");
	assert.ok(!stoppedRewind.isError, stoppedRewind.text);
	assert.match(stoppedRewind.text, new RegExp(`^rewrun rewound to entry ${a1} \\(leaf ${a1}\\)\\.\\n\\n\\[aborted\\] subagent rewrun `));
	assert.doesNotMatch(stoppedRewind.text, /Its result was returned to you earlier/);
	// Context use reset to unknown after rewind.
	assert.doesNotMatch((await team.call({ action: "status", name: "rewrun" })).text, / · ctx /);
	await sleep(1000);
	assert.equal(requestsBy("rewrun").length, beforeStop, "rewind without message woke the member");

	// Direct message only on the abandoned branch is unread again and delivered at next run start.
	mark = team.events.length;
	await teamCall({ action: "send", to: "rewrun", body: "SAY final check" });
	assert.match(await report("rewrun", mark), /final check$/);
	const nextStart = requestsBy("rewrun").at(-1).messages.map(rawText).join("\n");
	assert.ok(nextStart.includes(`[team #${dmSeq}] main → you (direct):\nSAY branch-only-dm`), "abandoned DM was not redelivered");
	assert.ok(nextStart.includes("SAY final check"));

	// Esc during rewind when: now stops without rewinding.
	await run({ name: "rewesc", args: ["-e", stall], message: "SAY esc base" });
	const escTree = (await team.call({ action: "tree", name: "rewesc" })).text;
	const escA1 = escTree.match(/^[*@] ([0-9a-f]+) assistant: esc base$/m)?.[1] ?? assert.fail(escTree);
	await teamCall({ action: "send", to: "rewesc", body: "BASH echo stalled" });
	await until(() => requestsBy("rewesc").length > 1);
	const from = team.events.length;
	team.prompt(`CALL ${JSON.stringify({ action: "rewind", name: "rewesc", at: escA1, when: "now", message: "SAY should not rewind" })}`);
	await team.waitEvent((e) => e.type === "tool_execution_start" && e.toolName === "subagent", from);
	await sleep(1000);
	team.send({ type: "clear_queue" });
	team.send({ type: "abort" });
	const end = await team.waitEvent((e) => e.type === "tool_execution_end" && e.toolName === "subagent", from);
	assert.match(end.result.content[0].text, /^rewesc: the call was cancelled, so it stopped without rewinding\.\n\n\[aborted\] subagent rewesc /);
	await team.waitEvent((e) => e.type === "agent_settled", team.events.indexOf(end));
	assert.doesNotMatch((await team.call({ action: "tree", name: "rewesc" })).text, /main rewound your session/);

	// Esc arriving after stopNow succeeds, during await agent.run.exited, cancels without editing or relaunching.
	const exitMarker = join(WORK_DIR, "rewexit-shutdown");
	const exitExt = join(WORK_DIR, "rewexit-extension.ts");
	fs.writeFileSync(
		exitExt,
		`import { writeFileSync } from "node:fs";
export default function (pi) {
	pi.on("session_shutdown", async () => {
		writeFileSync(${JSON.stringify(exitMarker)}, "");
		await new Promise((done) => setTimeout(done, 3000));
	});
}
`,
	);
	await run({ name: "rewexit", args: ["-e", exitExt], message: "SAY exit base" });
	await until(() => childPids(team.child.pid).length === 0);
	fs.rmSync(exitMarker, { force: true });
	const exitTree = (await team.call({ action: "tree", name: "rewexit" })).text;
	const exitA1 = exitTree.match(/^[*@] ([0-9a-f]+) assistant: exit base$/m)?.[1] ?? assert.fail(exitTree);
	await teamCall({ action: "send", to: "rewexit", body: "HANG" });
	await until(() => requestsBy("rewexit").length > 1);
	const beforeExitEsc = requestsBy("rewexit").length;
	const exitFrom = team.events.length;
	team.prompt(`CALL ${JSON.stringify({ action: "rewind", name: "rewexit", at: exitA1, when: "now", message: "SAY should not launch after exit cancel" })}`);
	await until(() => fs.existsSync(exitMarker));
	team.send({ type: "clear_queue" });
	team.send({ type: "abort" });
	const exitEnd = await team.waitEvent((e) => e.type === "tool_execution_end" && e.toolName === "subagent", exitFrom);
	assert.match(exitEnd.result.content[0].text, /^rewexit: the call was cancelled, so it stopped without rewinding\.\n\n\[aborted\] subagent rewexit /);
	await team.waitEvent((e) => e.type === "agent_settled", team.events.indexOf(exitEnd));
	await sleep(3500);
	assert.equal(requestsBy("rewexit").length, beforeExitEsc, "member launched after Esc during exit wait");
	assert.match((await team.call({ action: "status", name: "rewexit" })).text, /only your direct message wakes it/);
	assert.doesNotMatch((await team.call({ action: "tree", name: "rewexit" })).text, /main rewound your session/);
});

await step("fork with run from copies a stopped or retired member up to at without changing source, inherits settings, and leaves no record on error", async () => {
	const forkExt = join(WORK_DIR, "fork-tool-extension.ts");
	fs.writeFileSync(
		forkExt,
		`export default function (pi) { pi.registerTool({ name: "fork_ping", label: "ForkPing", description: "Ping", parameters: { type: "object", properties: {} }, async execute() { return { content: [{ type: "text", text: "pong" }], details: undefined }; } }); }\n`,
	);
	await run({ name: "forksrc", model: "fake/fake-think:low", args: ["-e", forkExt], message: "SAY src turn one" });
	await team.call({ action: "switch", name: "forksrc", model: "fake/fake-keep", message: "SAY src turn two later-only" });
	const srcTreeBefore = (await team.call({ action: "tree", name: "forksrc" })).text;
	const a1 = srcTreeBefore.match(/^\* ([0-9a-f]+) assistant: src turn one$/m)?.[1] ?? assert.fail(srcTreeBefore);
	const subagentsDir = join((await team.request({ type: "get_state" })).data.sessionFile.replace(/\.jsonl$/, ""), "subagents");

	await run({ name: "forknosess", message: "SAY x", args: ["-z"] });

	for (const [args, error] of [
		[{ action: "run", name: "badfork", at: a1, message: "SAY x" }, /at applies to rewind and run with from only/],
		[{ action: "status", name: "forksrc", from: "forksrc" }, /from applies to run only/],
		[{ action: "tree", name: "forksrc", from: "forksrc" }, /from applies to run only/],
		[{ action: "run", name: "badfork", from: "nobody", message: "SAY x" }, /Unknown subagent name: nobody/],
		[{ action: "run", name: "badfork", from: "forknosess", message: "SAY x" }, /forknosess has no session yet/],
		[{ action: "run", name: "badfork", from: "forksrc", at: "deadbeef", message: "SAY x" }, /entry deadbeef is not in forksrc's session; see subagent tree/],
		[{ action: "run", name: "badfork", from: "forksrc", message: "SAY x", args: ["--tools", "read"] }, /remove the team tool/],
	]) {
		const r = await team.call(args);
		assert.ok(r.isError, r.text);
		assert.match(r.text, error);
	}
	assert.doesNotMatch((await teamCall({ action: "members" })).text, /badfork/);
	assert.doesNotMatch((await team.call({ action: "status" })).text, /badfork/);
	assert.equal(fs.existsSync(join(subagentsDir, "badfork")), false, "failed fork left session dir behind");

	// Prove invalid `at` is rejected before any target dir/file creation is attempted.
	fs.mkdirSync(subagentsDir, { recursive: true });
	const blocker = join(subagentsDir, "badfork");
	fs.writeFileSync(blocker, "blocker");
	try {
		const blocked = await team.call({ action: "run", name: "badfork", description: ROLE, from: "forksrc", at: "deadbeef", message: "SAY x" });
		assert.ok(blocked.isError, blocked.text);
		assert.match(blocked.text, /entry deadbeef is not in forksrc's session; see subagent tree/);
		assert.equal(fs.readFileSync(blocker, "utf8"), "blocker");
	} finally {
		fs.rmSync(blocker, { force: true });
	}

	const forked = await run({ name: "forkchild", description: "forked helper", from: "forksrc", at: a1, message: "TOOLS?" });
	assert.ok(!forked.isError, forked.text);
	assert.match(forked.text, /^\[settled\] subagent forkchild · fake\/fake-keep:off · /);
	assert.match(forked.text, /tools: .*fork_ping/);

	const firstReq = requestsBy("forkchild")[0];
	assert.equal(firstReq.model, "fake-keep");
	const seen = firstReq.messages.map(rawText).join("\n");
	assert.ok(seen.includes("SAY src turn one") && seen.includes("src turn one"), "source history before at missing");
	assert.ok(
		seen.includes(`[team] This session was forked from forksrc at entry ${a1}. The conversation above is forksrc's; you are forkchild, a new member, and its team messages were addressed to forksrc.`),
		seen,
	);
	assert.ok(seen.includes("[team] You are forkchild,"), "preamble missing own name");
	assert.ok(!seen.includes("later-only") && !seen.includes("src turn two"), "source conversation after at leaked");
	assert.equal((await team.call({ action: "tree", name: "forksrc" })).text, srcTreeBefore, "source session was modified");
	assert.match((await teamCall({ action: "history", query: "joined: forkchild" })).text, /joined: forkchild — forked helper/);

	// Default at (source leaf) and overriding model and args.
	const forklatest = await run({ name: "forklatest", from: "forksrc", model: "fake/fake-model", args: [], message: "TOOLS?" });
	assert.ok(!forklatest.isError, forklatest.text);
	assert.match(forklatest.text, /^\[settled\] subagent forklatest · fake\/fake-model:off · /);
	assert.doesNotMatch(forklatest.text, /fork_ping/);
	assert.ok(requestsBy("forklatest")[0].messages.map(rawText).join("\n").includes("later-only"));

	// Inherits thinking level, cwd, and waits for a settled source's exiting process before copying.
	await run({ name: "forkthink", cwd: WORK_DIR, model: "fake/fake-think:high", args: ["-e", slowExit], message: "SAY think source" });
	const forkthinkChild = await run({ name: "forkthinkchild", from: "forkthink", message: "BASH pwd" });
	assert.ok(!forkthinkChild.isError, forkthinkChild.text);
	assert.match(forkthinkChild.text, /^\[settled\] subagent forkthinkchild · fake\/fake-think:high · /);
	const childReq = requestsBy("forkthinkchild").at(-1);
	assert.equal(childReq.reasoning_effort, "high");
	assert.ok(childReq.messages.some((m) => m.role === "tool" && rawText(m).trim() === WORK_DIR), "cwd was not inherited");

	// Running member can be forked live; retired member can be forked.
	const release = await heldTool("forkbusy");
	try {
		const live = await run({ name: "forklive", from: "forkbusy", message: "SAY live ok" });
		assert.ok(!live.isError, live.text);
		assert.match(live.text, /\n\nlive ok(\n|$)/);
		assert.match((await team.call({ action: "status", name: "forkbusy", waitMs: 0 })).text, /^\[running\] subagent forkbusy /);
	} finally {
		release();
	}
	await finished("forkbusy");
	await team.call({ action: "abort", name: "forkbusy", retire: true });
	const fromRetired = await run({ name: "forkfromret", from: "forkbusy", message: "SAY from retired" });
	assert.ok(!fromRetired.isError, fromRetired.text);
	assert.match(fromRetired.text, /from retired$/);
	assert.ok(requestsBy("forkfromret")[0].messages.map(rawText).join("\n").includes("fork_ping") === false);
});

await step("fork with run from main copies main's conversation before the current call and rejects no-session main", async () => {
	const m = startParent(["--session-dir", join(WORK_DIR, "fork-main-sessions")]);
	current = m;
	try {
		await m.say("SAY main-context-fact");
		const r = await m.call({ action: "run", name: "frommain", from: "main", message: "SAY child-from-main" });
		assert.ok(!r.isError, r.text);
		assert.match(r.text, /^\[settled\] subagent frommain .*child-from-main$/s);
		const seen = requestsBy("frommain")[0].messages.map(rawText).join("\n");
		assert.ok(seen.includes("SAY main-context-fact") && seen.includes("main-context-fact"), "main history missing");
		assert.match(seen, /\[team\] This session was forked from the main agent at entry [0-9a-f]+\. The conversation above is the main agent's; you are frommain, a new member, and its team messages were addressed to the main agent\./);
		assert.ok(seen.includes("[team] You are frommain,"), "preamble missing");
		assert.ok(!seen.includes("CALL "), "current call prompt leaked into fork");

		const badMain = await m.call({ action: "run", name: "badmainfork", from: "main", at: "deadbeef", message: "SAY x" });
		assert.ok(badMain.isError, badMain.text);
		assert.match(badMain.text, /entry deadbeef is not in main's session; see subagent tree/);
		assert.doesNotMatch((await m.call({ action: "members" }, "team")).text, /badmainfork/);
	} finally {
		await m.close();
	}

	const bare = startParent(["--no-session"]);
	current = bare;
	try {
		const r = await bare.call({ action: "run", name: "nofork", from: "main", message: "SAY x" });
		assert.ok(r.isError, r.text);
		assert.match(r.text, /the main session has no session file yet/);
		assert.doesNotMatch((await bare.call({ action: "members" }, "team")).text, /nofork/);
	} finally {
		await bare.close();
		current = team;
	}
});

await step("concurrent abort or mutating call while rewind or fork is in flight is rejected and does not undo rewind", async () => {
	// 1. PAR [rewind when:now + message, abort retire:true when:now] on running member: abort refused, rewind launches.
	await run({ name: "rewrace", args: ["-e", slowExit], message: "SAY base" });
	const tr1 = (await team.call({ action: "tree", name: "rewrace" })).text;
	const at1 = tr1.match(/^[*@] ([0-9a-f]+) assistant: base$/m)?.[1] ?? assert.fail(tr1);
	await teamCall({ action: "send", to: "rewrace", body: "HANG" });
	await until(() => requestsBy("rewrace").length > 1);
	const from1 = team.events.length;
	const calls1 = [
		["subagent", { action: "rewind", name: "rewrace", at: at1, when: "now", message: "SAY after race", waitMs: 0 }],
		["subagent", { action: "abort", name: "rewrace", retire: true, when: "now" }],
	];
	await team.say(`PAR ${JSON.stringify(calls1)}`);
	const ends1 = team.events.slice(from1).filter((e) => e.type === "tool_execution_end");
	const rewRes1 = ends1.find((e) => e.toolCallId.endsWith("_0"));
	const abrRes1 = ends1.find((e) => e.toolCallId.endsWith("_1"));
	assert.ok(!rewRes1.isError, rewRes1.result.content[0].text);
	assert.ok(abrRes1.isError, "abort should be refused while rewind is in flight");
	assert.match(abrRes1.result.content[0].text, /^rewrace is rewinding; try again once that call returns$/);
	assert.match(await finished("rewrace"), /after race$/);
	assert.match((await teamCall({ action: "members" })).text, /\n- rewrace:/);

	// 2. PAR [abort retire:true when:now, rewind when:now + message]: abort retires first, rewind refused and never launches.
	await run({ name: "rewraceb", args: ["-e", slowExit], message: "SAY base" });
	const tr2 = (await team.call({ action: "tree", name: "rewraceb" })).text;
	const at2 = tr2.match(/^[*@] ([0-9a-f]+) assistant: base$/m)?.[1] ?? assert.fail(tr2);
	await teamCall({ action: "send", to: "rewraceb", body: "HANG" });
	await until(() => requestsBy("rewraceb").length > 1);
	const before2 = requestsBy("rewraceb").length;
	const from2 = team.events.length;
	const calls2 = [
		["subagent", { action: "abort", name: "rewraceb", retire: true, when: "now" }],
		["subagent", { action: "rewind", name: "rewraceb", at: at2, when: "now", message: "SAY never launch" }],
	];
	await team.say(`PAR ${JSON.stringify(calls2)}`);
	const ends2 = team.events.slice(from2).filter((e) => e.type === "tool_execution_end");
	const abrRes2 = ends2.find((e) => e.toolCallId.endsWith("_0"));
	const rewRes2 = ends2.find((e) => e.toolCallId.endsWith("_1"));
	assert.ok(!abrRes2.isError, abrRes2.result.content[0].text);
	assert.ok(rewRes2.isError, "rewind should be refused after retire");
	assert.match(rewRes2.result.content[0].text, /^rewraceb is retired$/);
	await sleep(3500);
	assert.equal(requestsBy("rewraceb").length, before2, "retired member launched after abort");

	// 3. PAR [run from exiting source, abort retire:true source]: abort refused while fork awaits exit.
	await run({ name: "forkslow", args: ["-e", slowExit], message: "SAY slow fork source" });
	const from3 = team.events.length;
	const calls3 = [
		["subagent", { action: "run", name: "forkrace", description: ROLE, from: "forkslow", message: "SAY forked ok" }],
		["subagent", { action: "abort", name: "forkslow", retire: true }],
	];
	await team.say(`PAR ${JSON.stringify(calls3)}`);
	const ends3 = team.events.slice(from3).filter((e) => e.type === "tool_execution_end");
	const forkRes3 = ends3.find((e) => e.toolCallId.endsWith("_0"));
	const abrRes3 = ends3.find((e) => e.toolCallId.endsWith("_1"));
	assert.ok(!forkRes3.isError, forkRes3.result.content[0].text);
	assert.match(forkRes3.result.content[0].text, /forked ok$/);
	assert.ok(abrRes3.isError, "abort should be refused while fork is in flight");
	assert.match(abrRes3.result.content[0].text, /^forkslow is forking; try again once that call returns$/);
	assert.match((await teamCall({ action: "members" })).text, /\n- forkslow:/);

	// 4. PAR [run new member, abort retire:true when:now]: launch is atomic with hire/register so the retired member makes no model request.
	const hireCalls = [
		["subagent", { action: "run", name: "hireprobe", description: ROLE, message: "SAY retired-on-hire", waitMs: 0 }],
		["subagent", { action: "abort", name: "hireprobe", retire: true, when: "now" }],
	];
	await team.say(`PAR ${JSON.stringify(hireCalls)}`);
	await sleep(1500);
	assert.doesNotMatch((await teamCall({ action: "members" })).text, /\n- hireprobe:/);
	assert.equal(requestsBy("hireprobe").length, 0, "run launched a retired member");
});

await step("a team message the main agent sends, and the join it reads, through another tool are not delivered again when the session reopens", async () => {
	const relay = join(WORK_DIR, "relay-extension.ts");
	// Runs another tool, as codemode does: the nested call's details never reach the session.
	fs.writeFileSync(
		relay,
		`export default function (pi) {
	pi.registerTool({
		name: "relay",
		label: "Relay",
		description: "Runs another tool.",
		parameters: { type: "object", properties: { tool: { type: "string" }, args: { type: "object" } }, required: ["tool", "args"] },
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const outcome = await ctx.executeTool(params.tool, params.args);
			return { content: [{ type: "text", text: JSON.stringify(outcome).slice(0, 2000) }], details: undefined };
		},
	});
}
`,
	);
	const p = startParent(["--session-dir", join(WORK_DIR, "relay-sessions"), "-e", relay]);
	current = p;
	let session;
	try {
		const through = (tool, args) => p.say(`TOOL relay ${JSON.stringify({ tool, args })}`);
		await through("subagent", { action: "run", name: "relayed", description: ROLE, message: "SAY relayed done", waitMs: 30_000 });
		await through("team", { action: "send", title: "sent through relay", body: "sent through relay" });
		const toolResults = p.events.filter((e) => e.type === "tool_execution_end" && e.toolName === "relay").map((e) => e.result.content[0].text);
		assert.match(toolResults[0], /relayed done/);
		assert.match(toolResults[1], /Posted #2\./);
		session = (await p.request({ type: "get_state" })).data.sessionFile;
	} finally {
		await p.close();
	}
	const reopened = startParent(["--session", session, "-e", relay]);
	current = reopened;
	try {
		await sleep(1500);
		assert.deepEqual(reopened.messages().map((m) => m.content), [], "the reopened session got messages again");
	} finally {
		await reopened.close();
	}
});

const FORK_NOTICE =
	"[team] The team messages above belong to the team of the session this one was forked from. This session has a team of its own, which starts without members; resume the original session to work with that team.";
let teamSession;

await step("resuming the session restores members as stopped and delivers only missing messages", async () => {
	teamSession = (await team.request({ type: "get_state" })).data.sessionFile;
	const delivered = (await teamMessages(team)).length;
	await team.close();
	const seq = nextSeq(logOf(teamSession));
	fs.appendFileSync(logOf(teamSession), missed(seq, "missed while away"));
	const before = requests().length;
	const resumed = startParent(["--session", teamSession]);
	current = resumed;
	try {
		const restored = await teamMessages(resumed);
		assert.equal(restored.length, delivered + 1);
		assert.equal(new Set(restored.map((e) => e.details.seq)).size, restored.length, "a message was delivered twice");
		assert.match(restored.find((e) => e.details.seq === seq).content, /^\[team #\d+\] alpha → you \(direct\):\nmissed while away/);
		await sleep(1000);
		assert.ok(!resumed.events.some((e) => e.type === "agent_start"), "restoring started a turn");
		const status = await resumed.call({ action: "status" });
		for (const line of status.text.split("\n")) assert.match(line, /^\[stopped\] subagent [a-z-]+$/);
		assert.match(status.text, /alpha/);
		assert.doesNotMatch(status.text, /retiree/);
		assert.ok(!requests().slice(before).some((body) => body.messages.some((m) => rawText(m).startsWith("[team] You are"))), "a member started");
	} finally {
		await resumed.close();
	}
});

await step("a reopened session runs a switched member on its new model", async () => {
	const reopened = startParent(["--session", teamSession]);
	current = reopened;
	try {
		const mark = reopened.events.length;
		assert.match(plain((await reopened.call({ action: "send", to: "swapper", body: "SAY swap three" }, "team")).text), /\(woken\)\.$/);
		const result = await reopened.waitMessage("subagent-result", mark);
		assert.match(result.content, /^\[settled\] subagent swapper · fake\/fake-keep:off · [^\n]*\n\nswap three$/);
		await reopened.waitEvent((e) => e.type === "agent_settled", result.at);
		assert.equal(requestsBy("swapper").at(-1).model, "fake-keep");
	} finally {
		await reopened.close();
	}
});

await step("a torn last line in the team log does not swallow the next record", async () => {
	const seq = nextSeq(logOf(teamSession));
	fs.appendFileSync(logOf(teamSession), '{"t":"msg","seq":');
	for (const check of [
		async (parent) => assert.match((await parent.call({ action: "send", title: "after the tear", body: "after the tear" }, "team")).text, new RegExp(`^Posted #${seq}\\.`)),
		async (parent) => assert.equal((await parent.call({ action: "history", query: "after the tear" }, "team")).text, `[team #${seq}] you → #team: after the tear\nafter the tear`),
	]) {
		const reopened = startParent(["--session", teamSession]);
		current = reopened;
		try {
			await check(reopened);
		} finally {
			await reopened.close();
		}
	}
});

await step("a team started in a clone restores its own messages despite the original team's", async () => {
	const original = startParent(["--session", teamSession]);
	current = original;
	let clone;
	try {
		// The clone's first message for main is #2, after alpha's join announcement; the clone inherits higher seqs of the original team.
		assert.ok((await teamMessages(original)).some((e) => e.details.seq >= 2), "the original team delivered nothing to inherit");
		assert.equal((await original.request({ type: "clone" })).data.cancelled, false);
		clone = (await original.request({ type: "get_state" })).data;
		assert.notEqual(clone.sessionFile, teamSession);
		const { entries, leafId } = (await original.request({ type: "get_entries" })).data;
		assert.equal(entries.find((e) => e.id === leafId).content.trimEnd(), FORK_NOTICE);
		// alpha belongs to the original team, so hiring it again proves the clone has a team of its own.
		assert.match((await original.call({ action: "run", name: "alpha", message: "SAY cloned" })).text, /^\[settled\] subagent alpha/);
	} finally {
		await original.close();
	}
	fs.appendFileSync(logOf(clone.sessionFile), missed(2, "first in the clone"));
	const reopened = startParent(["--session", clone.sessionFile]);
	current = reopened;
	try {
		const restored = (await teamMessages(reopened)).filter((e) => e.details.team === teamIdOf(logOf(clone.sessionFile)));
		assert.deepEqual(
			restored.map((e) => [e.details.seq, e.content.trimEnd()]),
			[[2, "[team #2] alpha → you (direct):\nfirst in the clone"]],
		);
	} finally {
		await reopened.close();
	}
});

await step("an imported copy of a session, which keeps the session id, starts a team of its own", async () => {
	// What import does: the same file under another name.
	const copy = teamSession.replace(/\.jsonl$/, "-imported.jsonl");
	fs.copyFileSync(teamSession, copy);
	const opened = startParent(["--session", copy]);
	current = opened;
	try {
		assert.match((await opened.call({ action: "send", title: "first in the copy", body: "first in the copy" }, "team")).text, /^Posted #1\./);
	} finally {
		await opened.close();
	}
	fs.appendFileSync(logOf(copy), missed(2, "for main in the copy"));
	const reopened = startParent(["--session", copy]);
	current = reopened;
	try {
		// The copy holds the original team's messages up to a higher seq, under the same session id.
		const restored = (await teamMessages(reopened)).filter((e) => e.content.includes("in the copy"));
		assert.deepEqual(
			restored.map((e) => [e.details.team, e.details.seq, e.content.trimEnd()]),
			[[teamIdOf(logOf(copy)), 2, "[team #2] alpha → you (direct):\nfor main in the copy"]],
		);
		assert.notEqual(teamIdOf(logOf(copy)), teamIdOf(logOf(teamSession)));
	} finally {
		await reopened.close();
	}
});

await step("board posts an agent missed before its session closed show in its digest after the session is reopened", async () => {
	const opened = startParent(["--session", teamSession]);
	current = opened;
	let forRomeo;
	try {
		const from = opened.events.length;
		await opened.call({ action: "run", name: "romeo", message: "SAY romeo ready" });
		assert.ok(!opened.messages(from).some((m) => m.customType === "team-notice"), "the reopened main agent got a digest of posts it had seen");
		forRomeo = Number((await opened.call({ action: "send", title: "missed by romeo", body: "missed by romeo" }, "team")).text.match(/^Posted #(\d+)\./)[1]);
	} finally {
		await opened.close();
	}
	const forMain = forRomeo + 1;
	fs.appendFileSync(logOf(teamSession), `${JSON.stringify({ t: "msg", seq: forMain, at: Date.now(), from: "alpha", to: "team", notify: [], title: "missed by main", body: "missed by main" })}\n`);
	// sam, hired by the closed session as romeo was, with its join announcement; the reload finds that post by its title.
	const sam = JSON.parse(fs.readFileSync(logOf(teamSession), "utf8").split("\n").find((line) => line.startsWith('{"t":"member","name":"romeo"')).replaceAll("romeo", "sam"));
	const samJoined = `joined: sam — ${sam.description}`;
	fs.appendFileSync(
		logOf(teamSession),
		`${JSON.stringify(sam)}\n${JSON.stringify({ t: "msg", seq: forMain + 1, at: Date.now(), from: "main", to: "team", notify: [], title: samJoined, body: samJoined })}\n`,
	);
	const reopened = startParent(["--session", teamSession]);
	current = reopened;
	try {
		const from = reopened.events.length;
		await reopened.call({ action: "members" }, "team");
		assert.deepEqual(
			reopened.messages(from).filter((m) => m.customType === "team-notice").map((m) => m.content),
			[`[team] Board: 1 new post — #${forMain} alpha: missed by main (team history).`],
		);
		const mark = reopened.events.length;
		assert.match(plain((await reopened.call({ action: "send", to: "romeo", body: "SAY romeo woken" }, "team")).text), /\(woken\)\.$/);
		const result = await reopened.waitMessage("subagent-result", mark);
		await reopened.waitEvent((e) => e.type === "agent_settled", result.at);
		assert.match(
			text(requestsBy("romeo").at(-1).messages.at(-1)),
			new RegExp(`main → you \\(direct\\):\\nSAY romeo woken\\n\\n\\[team\\] Board: 3 new posts — #${forRomeo} main: missed by romeo; #${forMain} alpha: missed by main; #${forMain + 1} main: ${samJoined} \\(team history\\)\\.$`),
		);
		// sam's first digest lists the latest posts without its own join announcement, the newest.
		const woken = reopened.events.length;
		assert.match(plain((await reopened.call({ action: "send", to: "sam", body: "SAY sam woken" }, "team")).text), /\(woken\)\.$/);
		await reopened.waitEvent((e) => e.type === "agent_settled", (await reopened.waitMessage("subagent-result", woken)).at);
		assert.match(
			text(requestsBy("sam").at(-1).messages.at(-1)),
			new RegExp(`main → you \\(direct\\):\\nSAY sam woken\\n\\n\\[team\\] Board: \\d+ new posts in \\d+ threads — [^\\n]*#${forMain} alpha: missed by main; \\+\\d+ earlier \\(team history before=\\d+\\)\\.$`),
		);
	} finally {
		await reopened.close();
	}
});

const treeArgs = ["--no-extensions", "-e", fileURLToPath(new URL("..", import.meta.url)), "-e", busyExtension];
/** The current branch of `p`'s session, root first, and its leaf. */
const branchOf = async (p) => {
	const { entries, leafId } = (await p.request({ type: "get_entries" })).data;
	const byId = new Map(entries.map((e) => [e.id, e]));
	const branch = [];
	for (let e = byId.get(leafId); e; e = byId.get(e.parentId)) branch.unshift(e);
	return { branch, leafId };
};
/** The entries the branch holds after entry `id`, as [customType or type, text]. */
const after = (branch, id) =>
	branch.slice(branch.findIndex((e) => e.id === id) + 1).map((e) => [e.customType ?? e.type, typeof e.content === "string" ? e.content.trimEnd() : ""]);
/** Moves `p` to entry `id` of its session tree, summarizing the abandoned branch after `ms` if given. */
const treeTo = async (p, id, ms) => {
	const from = p.events.length;
	p.prompt(`/tree-to ${id}${ms === undefined ? "" : ` ${ms}`}`);
	return p.waitEvent((e) => e.type === "extension_ui_request" && e.message === `navigated to ${id}`, from, 90_000);
};
/** The seqs of team-message entries on `branch`. */
const delivered = (branch) => branch.filter((e) => e.customType === "team-message").map((e) => e.details.seq);
/** Waits for `p`'s next subagent-result from event index `from` and the end of the run it starts or joins. */
const resultArrives = async (p, from) => {
	const result = await p.waitMessage("subagent-result", from);
	await p.waitEvent((e) => e.type === "agent_settled", result.at);
	return result;
};
const treeSessions = join(WORK_DIR, "tree-sessions");
let treeSession;
let treeStart;
let treeEnd;

await step("after a rewind in the session tree, the main agent quietly gets the team messages and results the branch lacks, its own included, and none twice", async () => {
	const tree = startParent(["--session-dir", treeSessions, ...treeArgs]);
	current = tree;
	try {
		await tree.say("SAY start");
		treeStart = (await branchOf(tree)).leafId;
		treeSession = (await tree.request({ type: "get_state" })).data.sessionFile;
		assert.match((await tree.call({ action: "run", name: "tango", message: "SAY tango done" })).text, /tango done$/);
		const from = tree.events.length;
		await tree.call({ action: "run", name: "uniform", message: TEAM({ action: "send", to: "main", body: "for main" }) });
		await resultArrives(tree, from);
		assert.match((await tree.call({ action: "send", title: "main's plan", body: "main's plan" }, "team")).text, /^Posted #4\./);
		const { branch, leafId } = await branchOf(tree);
		treeEnd = leafId;
		assert.equal(branch.at(-1).message?.role, "assistant");
		const mark = tree.events.length;
		await treeTo(tree, treeStart);
		const back = after((await branchOf(tree)).branch, treeStart);
		assert.deepEqual(back.slice(0, 4), [
			["team-message", "[team #1] you → #team: joined: tango — test member\njoined: tango — test member"],
			["team-message", "[team #2] you → #team: joined: uniform — test member\njoined: uniform — test member"],
			["team-message", "[team #3] uniform → you (direct):\nfor main"],
			["team-message", "[team #4] you → #team: main's plan\nmain's plan"],
		]);
		assert.equal(back.length, 6);
		assert.match(back[4][1], /^\[settled\] subagent tango[\s\S]*tango done$/);
		assert.match(plain(back[5][1]), /^\[settled\] subagent uniform[\s\S]*team: Sent #3 to main\.$/);
		await sleep(1000);
		assert.ok(!tree.events.slice(mark).some((e) => e.type === "agent_start"), "the redelivery started a turn");
		// tango's result went out in a tool result on the other branch; on this one it went out as a message.
		assert.match((await tree.call({ action: "status", name: "tango" })).text, /Its result was sent to you as a subagent-result message\./);
		await treeTo(tree, treeEnd);
		assert.deepEqual(after((await branchOf(tree)).branch, treeEnd), []);
	} finally {
		await tree.close();
	}
});

await step("a branch that holds a later team message still gets an earlier one it lacks, and only that one", async () => {
	const early = nextSeq(logOf(treeSession));
	fs.appendFileSync(logOf(treeSession), missed(early, "gap early", "uniform") + missed(early + 1, "gap late", "uniform"));
	// Without the team extension, only the later message joins the branch, as a message for main does.
	const plain = startParent(["--session", treeSession, "--no-extensions", "-e", busyExtension]);
	current = plain;
	let leaf;
	try {
		const from = plain.events.length;
		const late = { team: teamIdOf(logOf(treeSession)), seq: early + 1, from: "uniform" };
		plain.prompt(`/deliver ${JSON.stringify({ customType: "team-message", content: `[team #${early + 1}] uniform → you (direct):\ngap late\n\n`, display: true, details: late })}`);
		await plain.waitEvent((e) => e.type === "extension_ui_request" && e.message === "delivered", from);
		const { branch, leafId } = await branchOf(plain);
		assert.ok(delivered(branch).includes(early + 1) && !delivered(branch).includes(early), "no gap");
		leaf = leafId;
	} finally {
		await plain.close();
	}
	const reopened = startParent(["--session", treeSession, ...treeArgs]);
	current = reopened;
	try {
		assert.deepEqual(after((await branchOf(reopened)).branch, leaf), [["team-message", `[team #${early}] uniform → you (direct):\ngap early`]]);
	} finally {
		await reopened.close();
	}
});

await step("after a move to a team message with a summary, one notice line counts the selected message and later ones the summary covers", async () => {
	const tree = startParent(["--session", treeSession, ...treeArgs]);
	current = tree;
	try {
		const from = tree.events.length;
		const sent = await tree.call({ action: "send", to: "uniform", body: TEAM({ action: "send", to: "main", body: "summarized" }) }, "team");
		const dm = Number(plain(sent.text).match(/^Sent #(\d+) to uniform \(woken\)\.$/)[1]) + 1;
		await resultArrives(tree, from);
		assert.match((await tree.call({ action: "send", title: "after the message", body: "after the message" }, "team")).text, new RegExp(`^Posted #${dm + 1}\\.`));
		// Pi moves to the selected message's parent and includes the selected message itself in entriesToSummarize.
		const target = (await branchOf(tree)).branch.find((e) => e.customType === "team-message" && e.details.seq === dm);
		await treeTo(tree, target.id, 0);
		const { branch } = await branchOf(tree);
		const back = after(branch, target.parentId);
		assert.deepEqual(back.slice(0, 2), [
			["branch_summary", ""],
			["team-notice", `[team] The branch summary covers 2 team messages to or from you (#${dm} to #${dm + 1}); read them with team history (with: a member, for direct messages; thread: a #seq, for a thread).`],
		]);
		assert.deepEqual(branch.at(-2).details.covered, [dm, dm + 1]);
		assert.equal(back.length, 3);
		assert.match(plain(back[2][1]), new RegExp(`^\\[settled\\] subagent uniform[\\s\\S]*team: Sent #${dm} to main\\.$`));
	} finally {
		await tree.close();
	}
});

await step("a team message that reaches the main agent while it summarizes a branch arrives once", async () => {
	const tree = startParent(["--session", treeSession, ...treeArgs]);
	current = tree;
	try {
		await tree.call({ action: "run", name: "victor", message: `SLOW 1500 ${TEAM({ action: "send", to: "main", body: "during navigation" })}`, waitMs: 0 });
		const from = tree.events.length;
		const moved = await treeTo(tree, treeStart, 8000);
		const queued = tree.events.findIndex((e, i) => i >= from && e.type === "extension_ui_request" && e.message === "subagent victor: team message waiting for the main agent");
		assert.ok(queued !== -1 && queued < tree.events.indexOf(moved), "the message came after the navigation");
		const message = await tree.waitMessage("team-message", tree.events.indexOf(moved));
		assert.match(message.content, /\nduring navigation$/);
		await resultArrives(tree, from);
		const { branch } = await branchOf(tree);
		assert.equal(delivered(branch).filter((seq) => seq === message.details.seq).length, 1);
	} finally {
		await tree.close();
	}
});

await step("of many team messages a branch lacks, the latest ten arrive in full and one notice line counts the others", async () => {
	const first = nextSeq(logOf(treeSession));
	for (let i = 0; i < 12; i++) fs.appendFileSync(logOf(treeSession), missed(first + i, `missed ${i}`, "uniform"));
	// The second reopen finds them all seen.
	let leaf = "";
	for (const expected of [
		[
			["team-notice", `[team] Not shown here: 2 team messages to or from you (#${first} to #${first + 1}), earlier than those below; read them with team history (with: a member, for direct messages; thread: a #seq, for a thread).`],
			...Array.from({ length: 10 }, (_, i) => ["team-message", `[team #${first + 2 + i}] uniform → you (direct):\nmissed ${2 + i}`]),
		],
		[],
	]) {
		const opened = startParent(["--session", treeSession, ...treeArgs]);
		current = opened;
		try {
			const { branch, leafId } = await branchOf(opened);
			leaf ||= branch.findLast((e) => e.message?.role === "assistant").id;
			assert.deepEqual(after(branch, leaf), expected);
			if (expected.length) assert.deepEqual(branch.at(-11).details.covered, [first, first + 1]);
			leaf = leafId;
		} finally {
			await opened.close();
		}
	}
});

await step("a result arriving while a prompt's run is starting and its board digest each arrive once", async () => {
	const whiskeyPosted = join(WORK_DIR, "whiskey-posted");
	const whiskeyGate = join(WORK_DIR, "whiskey-gate-extension.ts");
	fs.writeFileSync(
		whiskeyGate,
		`import { existsSync, writeFileSync } from "node:fs";
export default function (pi) {
	pi.on("tool_execution_end", async (event) => {
		if (event.toolName !== "team") return;
		writeFileSync(${JSON.stringify(whiskeyPosted)}, "");
		while (!existsSync(${JSON.stringify(preflightReady)})) await new Promise((done) => setTimeout(done, 20));
	});
}
`,
	);
	fs.rmSync(whiskeyPosted, { force: true });
	fs.rmSync(preflightReady, { force: true });
	fs.rmSync(preflightRelease, { force: true });
	const pre = startParent(["--session-dir", join(WORK_DIR, "preflight-sessions"), ...treeArgs]);
	current = pre;
	try {
		const from = pre.events.length;
		await pre.call({
			action: "run",
			name: "whiskey",
			args: ["-e", whiskeyGate],
			message: `TEAM ${JSON.stringify({ action: "send", title: "whiskey news", body: "whiskey news" })}`,
			waitMs: 0,
		});
		await until(() => fs.existsSync(whiskeyPosted));
		pre.prompt("SAY preflight");
		await until(() => fs.existsSync(preflightReady));
		await pre.waitEvent((e) => e.type === "extension_ui_request" && e.message === "subagent whiskey: result waiting for the main agent", from);
		fs.writeFileSync(preflightRelease, "");
		await resultArrives(pre, from);
		const answered = await pre.waitEvent((e) => e.type === "message_end" && e.message.role === "assistant" && text(e.message) === "preflight", from);
		const settled = await pre.waitEvent((e) => e.type === "agent_settled", pre.events.indexOf(answered));
		assert.equal(settled.aborted, false);
		await until(() => childPids(pre.child.pid).length === 0);
		const { entries } = (await pre.request({ type: "get_entries" })).data;
		assert.equal(entries.filter((e) => e.customType === "subagent-result" && e.details?.id === "whiskey").length, 1);
		assert.equal(entries.filter((e) => e.customType === "team-notice" && e.content.includes("whiskey news")).length, 1);
	} finally {
		fs.writeFileSync(preflightReady, "");
		fs.writeFileSync(preflightRelease, "");
		await pre.close();
	}
});

await step("a result or team message in a batch another extension drops at the main agent's turn boundary arrives at its next boundary of the same run, once", async () => {
	const dropper = join(WORK_DIR, "main-drop-extension.ts");
	// Loaded after the subagent extension, it empties the first turn_end batch that holds a subagent result, and the first that holds a team message.
	fs.writeFileSync(
		dropper,
		`export default function (pi) {
	const dropped = new Set();
	pi.on("turn_end", (event, ctx) => {
		const types = event.entries.map((e) => e.customType).filter((type) => (type === "subagent-result" || type === "team-message") && !dropped.has(type));
		if (!types.length) return;
		for (const type of types) dropped.add(type);
		ctx.ui.notify(\`dropped \${types.join(",")}\`, "info");
		return { entries: [] };
	});
}
`,
	);
	// Only this step's model requests: earlier steps hire a member named romeo too.
	const earlier = fs.existsSync(REQUESTS) ? requests().length : 0;
	const p = startParent(["--session-dir", join(WORK_DIR, "drop-sessions"), "--no-extensions", "-e", fileURLToPath(new URL("..", import.meta.url)), "-e", dropper]);
	current = p;
	/** Member `name` runs `script`, whose message of `customType` reaches the main agent during a team wait; the batch holding it is dropped. */
	const dropOnce = async (name, script, customType) => {
		await p.call({ action: "run", name, message: script, waitMs: 0 });
		const from = p.events.length;
		await p.call({ action: "wait", ms: 8000 }, "team");
		const drop = p.events.findIndex((e, i) => i >= from && e.type === "extension_ui_request" && e.message === `dropped ${customType}`);
		assert.ok(drop !== -1, `no batch with a ${customType} was dropped`);
		const arrived = p.events.findIndex((e, i) => i > drop && asMessage(e)?.customType === customType);
		const settled = p.events.findIndex((e, i) => i > drop && e.type === "agent_settled");
		assert.ok(arrived !== -1 && arrived < settled, `the dropped ${customType} did not arrive in the same run`);
	};
	try {
		await dropOnce("romeo", "SLOW 2500 SAY repro", "subagent-result");
		assert.match((await p.call({ action: "status", name: "romeo" })).text, /\n\nIts result was sent to you as a subagent-result message\. Full reply: /);
		const from = p.events.length;
		await dropOnce("tango", `SLOW 2500 ${TEAM({ action: "send", to: "main", body: "dropped note" })}`, "team-message");
		// tango's result may arrive after that run, starting another.
		const result = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "tango", from);
		await p.waitEvent((e) => e.type === "agent_settled", p.events.indexOf(result));
		const { branch } = await branchOf(p);
		const count = (customType, match) => branch.filter((e) => e.type === "custom_message" && e.customType === customType && match(e)).length;
		assert.equal(count("subagent-result", (e) => e.details.id === "romeo"), 1);
		assert.equal(count("subagent-result", (e) => e.details.id === "tango"), 1);
		assert.equal(count("team-message", (e) => e.details.from === "tango"), 1);
		const seen = requests().slice(earlier);
		assert.ok(seen.some((body) => body.messages.some((m) => m.role === "user" && /^\[settled\] subagent romeo[\s\S]*\nrepro$/.test(text(m)))), "the result did not reach the model");
		assert.ok(seen.some((body) => body.messages.some((m) => isTeam(m) && text(m).endsWith("\ndropped note"))), "the team message did not reach the model");
	} finally {
		await p.close();
	}
});

await step("switch or compact with when now blocks concurrent abort retire in both orders and never launches a retired member", async () => {
	const ready = join(WORK_DIR, "t1-rewhold-ready");
	const release = join(WORK_DIR, "t1-rewhold-release");
	const gateAbortExt = join(WORK_DIR, "t1-gate-abort-extension.ts");
	fs.writeFileSync(
		gateAbortExt,
		`import { existsSync, writeFileSync } from "node:fs";
export default function (pi) {
	pi.registerTool({
		name: "after_ready_abort",
		label: "AfterReadyAbort",
		description: "Waits for ready file, calls subagent abort, then writes release file.",
		parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
		async execute(_id, params, _signal, _onUpdate, ctx) {
			while (!existsSync(${JSON.stringify(ready)})) await new Promise((done) => setTimeout(done, 20));
			try {
				const outcome = await ctx.executeTool("subagent", { action: "abort", name: params.name, retire: true });
				if (outcome.isError) throw new Error(outcome.result.content.map((c) => c.text).join(""));
				return outcome.result;
			} finally {
				writeFileSync(${JSON.stringify(release)}, "");
			}
		},
	});
}
`,
	);
	const p = startParent(["--session-dir", join(WORK_DIR, "t1-control-sessions"), "-e", gateAbortExt]);
	current = p;
	try {
		// 1a. PAR [switch when:now + message, abort retire:true when:now, status, tree]
		await p.call({ action: "run", name: "swone", args: ["-e", slowExit], message: "HANG", waitMs: 0 });
		await until(() => requestsBy("swone").length === 1);
		const from1 = p.events.length;
		await p.say(`PAR ${JSON.stringify([
			["subagent", { action: "switch", name: "swone", model: "fake/fake-keep", when: "now", message: "SAY switched ok", waitMs: 0 }],
			["subagent", { action: "abort", name: "swone", retire: true, when: "now" }],
			["subagent", { action: "status", name: "swone", waitMs: 0 }],
			["subagent", { action: "tree", name: "swone" }],
		])}`);
		const ends1 = p.events.slice(from1).filter((e) => e.type === "tool_execution_end");
		const swRes1 = ends1.find((e) => e.toolCallId.endsWith("_0"));
		const abrRes1 = ends1.find((e) => e.toolCallId.endsWith("_1"));
		const stRes1 = ends1.find((e) => e.toolCallId.endsWith("_2"));
		const trRes1 = ends1.find((e) => e.toolCallId.endsWith("_3"));
		assert.ok(!swRes1.isError, swRes1.result.content[0].text);
		assert.ok(abrRes1.isError, abrRes1.result.content[0].text);
		assert.match(abrRes1.result.content[0].text, /^swone is switching; try again once that call returns$/);
		assert.ok(!stRes1.isError, stRes1.result.content[0].text);
		assert.ok(!trRes1.isError, trRes1.result.content[0].text);
		assert.match(await waitDone(p, "swone", from1), /switched ok$/);
		assert.equal(requestsBy("swone").at(-1).model, "fake-keep");
		assert.match((await p.call({ action: "members" }, "team")).text, /\n- swone:/);
		await until(() => childPids(p.child.pid).length === 0);

		// Rewind holds control across its result wait (after launch) until the rewind call returns.
		const swTree = (await p.call({ action: "tree", name: "swone" })).text;
		const swAt = swTree.match(/^[*@] ([0-9a-f]+) assistant: switched ok$/m)?.[1] ?? assert.fail(swTree);
		const q = (f) => "'" + f.replaceAll("\\", "/").replaceAll("'", "'\\''") + "'";
		const fromRewHold = p.events.length;
		await p.say(`PAR ${JSON.stringify([
			["subagent", { action: "rewind", name: "swone", at: swAt, message: `BASH : > ${q(ready)}; while [ ! -f ${q(release)} ]; do sleep 0.05; done`, waitMs: 30_000 }],
			["after_ready_abort", { name: "swone" }],
		])}`);
		const endsRewHold = p.events.slice(fromRewHold).filter((e) => e.type === "tool_execution_end");
		const rewHold0 = endsRewHold.find((e) => e.toolCallId.endsWith("_0"));
		const rewHold1 = endsRewHold.find((e) => e.toolCallId.endsWith("_1"));
		assert.ok(!rewHold0.isError, rewHold0.result.content[0].text);
		assert.match(rewHold0.result.content[0].text, new RegExp(`^swone rewound to entry ${swAt} \\(leaf ${swAt}\\)\\.\\n\\n\\[settled\\] subagent swone .*\\n\\nack$`, "s"));
		assert.ok(rewHold1.isError, rewHold1.result.content[0].text);
		assert.match(rewHold1.result.content[0].text, /^swone is rewinding; try again once that call returns$/);
		assert.match((await p.call({ action: "members" }, "team")).text, /\n- swone:/);
		await until(() => childPids(p.child.pid).length === 0);

		// 1b. PAR [abort retire:true when:now, switch when:now + message]
		await p.call({ action: "run", name: "swtwo", args: ["-e", slowExit], message: "HANG", waitMs: 0 });
		await until(() => requestsBy("swtwo").length === 1);
		const from2 = p.events.length;
		await p.say(`PAR ${JSON.stringify([
			["subagent", { action: "abort", name: "swtwo", retire: true, when: "now" }],
			["subagent", { action: "switch", name: "swtwo", model: "fake/fake-keep", when: "now", message: "SAY never switch", waitMs: 0 }],
		])}`);
		const ends2 = p.events.slice(from2).filter((e) => e.type === "tool_execution_end");
		const abrRes2 = ends2.find((e) => e.toolCallId.endsWith("_0"));
		const swRes2 = ends2.find((e) => e.toolCallId.endsWith("_1"));
		assert.ok(!abrRes2.isError, abrRes2.result.content[0].text);
		assert.ok(swRes2.isError, swRes2.result.content[0].text);
		assert.match(swRes2.result.content[0].text, /^swtwo is retired$/);
		await until(() => childPids(p.child.pid).length === 0);
		assert.equal(requestsBy("swtwo").length, 1, "retired member made a model request");
		assert.doesNotMatch((await p.call({ action: "members" }, "team")).text, /\n- swtwo:/);
		assert.match((await p.call({ action: "status", name: "swtwo", waitMs: 0 })).text, /^\[aborted\] subagent swtwo /);

		// 2a. PAR [compact when:now + message, abort retire:true when:now]
		await p.call({ action: "run", name: "cmpone", model: "fake/fake-keep", args: ["-e", slowExit, "-e", compactor], message: "SAY base" });
		await p.call({ action: "send", to: "cmpone", body: "HANG" }, "team");
		await until(() => requestsBy("cmpone").length === 2);
		const from3 = p.events.length;
		await p.say(`PAR ${JSON.stringify([
			["subagent", { action: "compact", name: "cmpone", when: "now", message: "SAY compacted ok", waitMs: 0 }],
			["subagent", { action: "abort", name: "cmpone", retire: true, when: "now" }],
		])}`);
		const ends3 = p.events.slice(from3).filter((e) => e.type === "tool_execution_end");
		const cmpRes3 = ends3.find((e) => e.toolCallId.endsWith("_0"));
		const abrRes3 = ends3.find((e) => e.toolCallId.endsWith("_1"));
		assert.ok(!cmpRes3.isError, cmpRes3.result.content[0].text);
		assert.ok(abrRes3.isError, abrRes3.result.content[0].text);
		assert.match(abrRes3.result.content[0].text, /^cmpone is compacting; try again once that call returns$/);
		assert.match(await waitDone(p, "cmpone", from3), /compacted ok$/);
		assert.match((await p.call({ action: "members" }, "team")).text, /\n- cmpone:/);
		await until(() => childPids(p.child.pid).length === 0);

		// 2b. PAR [abort retire:true when:now, compact when:now + message]
		await p.call({ action: "run", name: "cmptwo", model: "fake/fake-keep", args: ["-e", slowExit, "-e", compactor], message: "SAY base" });
		await p.call({ action: "send", to: "cmptwo", body: "HANG" }, "team");
		await until(() => requestsBy("cmptwo").length === 2);
		const from4 = p.events.length;
		await p.say(`PAR ${JSON.stringify([
			["subagent", { action: "abort", name: "cmptwo", retire: true, when: "now" }],
			["subagent", { action: "compact", name: "cmptwo", when: "now", message: "SAY never compact", waitMs: 0 }],
		])}`);
		const ends4 = p.events.slice(from4).filter((e) => e.type === "tool_execution_end");
		const abrRes4 = ends4.find((e) => e.toolCallId.endsWith("_0"));
		const cmpRes4 = ends4.find((e) => e.toolCallId.endsWith("_1"));
		assert.ok(!abrRes4.isError, abrRes4.result.content[0].text);
		assert.ok(cmpRes4.isError, cmpRes4.result.content[0].text);
		assert.match(cmpRes4.result.content[0].text, /^cmptwo is retired$/);
		await until(() => childPids(p.child.pid).length === 0);
		assert.equal(requestsBy("cmptwo").length, 2, "retired member made a model request");
		assert.doesNotMatch((await p.call({ action: "members" }, "team")).text, /\n- cmptwo:/);
		assert.match((await p.call({ action: "status", name: "cmptwo", waitMs: 0 })).text, /^\[aborted\] subagent cmptwo /);
	} finally {
		fs.writeFileSync(release, "");
		await p.close();
	}
});

await step("DM arriving during rewind when now wakes the member after rewind; stopped rewind re-exposing an old DM does not wake it", async () => {
	const p = startParent(["--session-dir", join(WORK_DIR, "t1-rewind-dm-sessions")]);
	current = p;
	try {
		await p.call({ action: "run", name: "rewdm", args: ["-e", slowExit], message: "SAY base" });
		await until(() => childPids(p.child.pid).length === 0);
		const tree = (await p.call({ action: "tree", name: "rewdm" })).text;
		const a1 = tree.match(/^[*@] ([0-9a-f]+) assistant: base$/m)?.[1] ?? assert.fail(tree);
		await p.call({ action: "send", to: "rewdm", body: "HANG" }, "team");
		await until(() => requestsBy("rewdm").length === 2);
		const before = requestsBy("rewdm").length;
		const from = p.events.length;
		await p.say(`PAR ${JSON.stringify([
			["subagent", { action: "rewind", name: "rewdm", at: a1, when: "now" }],
			["team", { action: "send", to: "rewdm", body: "SAY queued-during-rewind" }],
		])}`);
		const ends = p.events.slice(from).filter((e) => e.type === "tool_execution_end");
		const rewEnd = ends.find((e) => e.toolName === "subagent");
		const sendEnd = ends.find((e) => e.toolName === "team");
		assert.ok(!rewEnd.isError, rewEnd.result.content[0].text);
		assert.ok(!sendEnd.isError, sendEnd.result.content[0].text);
		assert.match(plain(sendEnd.result.content[0].text), /\(running\)\.$/);
		await until(() => requestsBy("rewdm").length > before);
		const nextReq = requestsBy("rewdm").at(-1);
		assert.equal(requestsBy("rewdm").length, before + 1);
		assert.ok(nextReq.messages.some((m) => rawText(m).includes("SAY queued-during-rewind")), "woken request lacks DM");
		assert.ok(nextReq.messages.some((m) => rawText(m).includes(`[team] main rewound your session to entry ${a1}`)), "woken request lacks rewind notice");
		await p.call({ action: "status", name: "rewdm", waitMs: 30_000 });
		await until(() => childPids(p.child.pid).length === 0);

		// Stopped member rewind that re-exposes an old DM must not start a run by itself.
		await p.call({ action: "run", name: "rewold", message: "SAY turn one" });
		const t1 = (await p.call({ action: "tree", name: "rewold" })).text;
		const oldAt = t1.match(/^[*@] ([0-9a-f]+) assistant: turn one$/m)?.[1] ?? assert.fail(t1);
		await p.call({ action: "send", to: "rewold", body: "SAY old-branch-dm" }, "team");
		await until(() => requestsBy("rewold").length === 2);
		await p.call({ action: "status", name: "rewold", waitMs: 30_000 });
		await until(() => childPids(p.child.pid).length === 0);
		const beforeStoppedRewind = requestsBy("rewold").length;
		const rew = await p.call({ action: "rewind", name: "rewold", at: oldAt });
		assert.ok(!rew.isError, rew.text);
		assert.match((await p.call({ action: "status", name: "rewold", waitMs: 0 })).text, /^\[settled\] subagent rewold /);
		assert.equal(childPids(p.child.pid).length, 0, "rewind of stopped member spawned a child");
		assert.equal(requestsBy("rewold").length, beforeStoppedRewind, "rewind of stopped member woke it on old DM");
		const woke = await p.call({ action: "send", to: "rewold", body: "SAY wake-after-old" }, "team");
		assert.match(plain(woke.text), /\(woken\)\.$/);
		await until(() => requestsBy("rewold").length > beforeStoppedRewind);
		const seen = requestsBy("rewold").at(-1).messages.map(rawText).join("\n");
		assert.ok(seen.includes("SAY old-branch-dm") && seen.includes("SAY wake-after-old"), seen);
	} finally {
		await p.close();
	}
});

await step("rewind validates at before stopping a running member and preserves the stopped run report when post-stop work fails", async () => {
	const p = startParent(["--session-dir", join(WORK_DIR, "t1-rewind-valid-sessions")]);
	current = p;
	const ready = join(WORK_DIR, "t1-badat-ready");
	const release = join(WORK_DIR, "t1-badat-release");
	const q = (f) => "'" + f.replaceAll("\\", "/").replaceAll("'", "'\\''") + "'";
	try {
		await p.call({ action: "run", name: "badat", message: `BASH : > ${q(ready)}; while [ ! -f ${q(release)} ]; do sleep 0.05; done`, waitMs: 0 });
		await until(() => fs.existsSync(ready));
		const mark = p.events.length;
		const bad = await p.call({ action: "rewind", name: "badat", at: "deadbeef", when: "now" });
		assert.ok(bad.isError, bad.text);
		assert.match(bad.text, /^entry deadbeef is not in badat's session; see subagent tree$/);
		const status = await p.call({ action: "status", name: "badat", waitMs: 0 });
		assert.match(status.text, /^\[running\] subagent badat /);
		assert.doesNotMatch(status.text, /Its result was returned to you earlier/);
		assert.ok(!p.messages(mark).some((m) => m.customType === "subagent-result" && m.details?.id === "badat"));
		fs.writeFileSync(release, "");
		const settled = await p.call({ action: "status", name: "badat", waitMs: 30_000 });
		assert.match(settled.text, /^\[settled\] subagent badat /);

		// Failure after stopNow removes session file during shutdown: thrown error ends with stopped report and records team-seen.
		const vanishTrigger = join(WORK_DIR, "t1-vanish-trigger");
		const vanishExt = join(WORK_DIR, "t1-vanish-extension.ts");
		fs.writeFileSync(
			vanishExt,
			`import { existsSync, rmSync } from "node:fs";
export default function (pi) {
	pi.on("session_shutdown", (_event, ctx) => {
		if (!existsSync(${JSON.stringify(vanishTrigger)})) return;
		const file = ctx.sessionManager.getSessionFile();
		if (file) rmSync(file, { force: true });
	});
}
`,
		);
		await p.call({ action: "run", name: "vanish", args: ["-e", vanishExt], message: "SAY base" });
		await until(() => childPids(p.child.pid).length === 0);
		const vTree = (await p.call({ action: "tree", name: "vanish" })).text;
		const va1 = vTree.match(/^[*@] ([0-9a-f]+) assistant: base$/m)?.[1] ?? assert.fail(vTree);
		await p.call({ action: "send", to: "vanish", body: "HANG" }, "team");
		await until(() => requestsBy("vanish").length === 2);
		fs.writeFileSync(vanishTrigger, "");
		const seenFrom = p.events.length;
		const failedRew = await p.call({ action: "rewind", name: "vanish", at: va1, when: "now" });
		assert.ok(failedRew.isError, failedRew.text);
		assert.match(failedRew.text, /^vanish has no session yet\n\n\[aborted\] subagent vanish /);
		assert.ok(seenMarks(p, seenFrom).some((d) => d.id === "vanish" && typeof d.run === "number"), "team-seen missing stopped run key");
		const afterFail = await p.call({ action: "status", name: "vanish", waitMs: 0 });
		assert.match(afterFail.text, /^\[aborted\] subagent vanish [^\n]*\n\nIts result was returned to you earlier\./);
	} finally {
		fs.writeFileSync(release, "");
		await p.close();
	}
});

await step("aborting main during tree cancels tree immediately while leaving the member running", async () => {
	const p = startParent(["--session-dir", join(WORK_DIR, "t1-tree-cancel-sessions")]);
	current = p;
	const ready = join(WORK_DIR, "t1-treewait-ready");
	const release = join(WORK_DIR, "t1-treewait-release");
	const gateExt = join(WORK_DIR, "t1-treewait-extension.ts");
	fs.writeFileSync(
		gateExt,
		`import { existsSync, writeFileSync } from "node:fs";
export default function (pi) {
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.sessionManager.getSessionId() !== "treewait") return;
		writeFileSync(${JSON.stringify(ready)}, "ready");
		while (!existsSync(${JSON.stringify(release)})) await new Promise((done) => setTimeout(done, 20));
	});
}
`,
	);
	try {
		await p.call({ action: "run", name: "treewait", args: ["-e", gateExt], message: "SAY gate opened", waitMs: 0 });
		await until(() => fs.existsSync(ready));
		const from = p.events.length;
		p.prompt('CALL {"action":"tree","name":"treewait"}');
		await p.waitEvent((e) => e.type === "tool_execution_start" && e.toolName === "subagent", from);
		p.send({ type: "abort" });
		const end = await p.waitEvent((e) => e.type === "tool_execution_end" && e.toolName === "subagent", from, 5000);
		await p.waitEvent((e) => e.type === "agent_settled", p.events.indexOf(end), 5000);
		assert.equal(fs.existsSync(release), false, "tree waited for release");
		assert.equal(end.isError, true);
		assert.equal(end.result.content[0].text, "cancelled");
		fs.writeFileSync(release, "go");
		const settled = await p.call({ action: "status", name: "treewait", waitMs: 30_000 });
		assert.match(settled.text, /^\[settled\] subagent treewait [^\n]*\n\ngate opened$/);
		assert.equal(requestsBy("treewait").length, 1);
	} finally {
		fs.writeFileSync(release, "go");
		await p.close();
	}
});

await step("queued switch, abort, or compact applies at settle continuation; no-message settle leaves queued controls to the run end", async () => {
	const gateDir = join(WORK_DIR, "t2-settle-gates");
	fs.mkdirSync(gateDir, { recursive: true });
	const settleGate = join(WORK_DIR, "t2-settle-gate-extension.ts");
	fs.writeFileSync(
		settleGate,
		`import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
	let armed = true;
	pi.on("agent_before_settle", async (event, ctx) => {
		if (!armed || event.outcome !== "completed") return;
		armed = false;
		const id = ctx.sessionManager.getSessionId();
		writeFileSync(join(${JSON.stringify(gateDir)}, \`\${id}.ready\`), "");
		while (!existsSync(join(${JSON.stringify(gateDir)}, \`\${id}.release\`))) await new Promise((done) => setTimeout(done, 20));
	});
}
`,
	);
	const extPath = fileURLToPath(new URL("..", import.meta.url));
	const gateArgs = ["--no-extensions", "-e", settleGate, "-e", extPath];
	const p = startParent(["--session-dir", join(WORK_DIR, "t2-settle-sessions")]);
	current = p;
	try {
		// 1. Queued switch + DM before a no-tool settle -> second request uses the new model.
		const swFrom = p.events.length;
		await p.call({ action: "run", name: "swsettle", args: gateArgs, message: "SAY first", waitMs: 0 });
		await until(() => fs.existsSync(join(gateDir, "swsettle.ready")));
		await p.call({ action: "switch", name: "swsettle", model: "fake/fake-keep" });
		await p.call({ action: "send", to: "swsettle", body: "SAY continued-on-keep" }, "team");
		fs.writeFileSync(join(gateDir, "swsettle.release"), "");
		assert.match(await waitDone(p, "swsettle", swFrom), /^\[settled\] subagent swsettle · fake\/fake-keep:off · 2 turns [^\n]*\n\nnotified$/);
		assert.deepEqual(requestsBy("swsettle").map((b) => b.model), ["fake-model", "fake-keep"]);
		assert.ok(requestsBy("swsettle").at(-1).messages.some((m) => rawText(m).includes("SAY continued-on-keep")));
		await until(() => childPids(p.child.pid).length === 0);

		// 2. Queued abort next + board mention before a no-tool settle -> one model request and an aborted result.
		const abFrom = p.events.length;
		await p.call({ action: "run", name: "absettle", args: gateArgs, message: "SAY first", waitMs: 0 });
		await until(() => fs.existsSync(join(gateDir, "absettle.ready")));
		await p.call({ action: "abort", name: "absettle", retire: false, when: "next" });
		await p.call({ action: "send", title: "while settling", body: "SAY mentioned", mentions: ["absettle"] }, "team");
		fs.writeFileSync(join(gateDir, "absettle.release"), "");
		const abResult = await waitDone(p, "absettle", abFrom);
		assert.match(abResult, /^\[aborted\] subagent absettle [^\n]* · by main · only your direct message wakes it\n\nfirst$/);
		assert.equal(requestsBy("absettle").length, 1);
		await until(() => childPids(p.child.pid).length === 0);
		// Mention stayed unread and arrives on the next run.
		const abWakeFrom = p.events.length;
		await p.call({ action: "send", to: "absettle", body: "SAY after-abort" }, "team");
		assert.match(await waitDone(p, "absettle", abWakeFrom), /after-abort$/);
		assert.ok(requestsBy("absettle").at(-1).messages.some((m) => rawText(m).includes("SAY mentioned")));
		await until(() => childPids(p.child.pid).length === 0);

		// 3. Queued compact + DM before a no-tool settle -> compacts and continues on message + DM.
		const cmpFrom = p.events.length;
		await p.call({ action: "run", name: "cmpsettle", model: "fake/fake-keep", args: [...gateArgs, "-e", compactor], message: "SAY first", waitMs: 0 });
		await until(() => fs.existsSync(join(gateDir, "cmpsettle.ready")));
		await p.call({ action: "compact", name: "cmpsettle", instructions: "keep settle", message: "SAY after-compact" });
		await p.call({ action: "send", to: "cmpsettle", body: "SAY dm-at-settle" }, "team");
		fs.writeFileSync(join(gateDir, "cmpsettle.release"), "");
		const cmpResult = await waitDone(p, "cmpsettle", cmpFrom);
		assert.match(cmpResult, /^\[settled\] subagent cmpsettle [^\n]* · compacted [\d.]+K?→[\d.]+K? \(manual\)\n\nafter-compact$/);
		const cmpSeen = requestsBy("cmpsettle").at(-1).messages.map(rawText).join("\n");
		assert.ok(cmpSeen.includes("fixed summary: keep settle") && cmpSeen.includes("SAY dm-at-settle"), cmpSeen);
		await until(() => childPids(p.child.pid).length === 0);

		// 4. No-message settle leaves queued abort to run end (settled normally).
		const noopFrom = p.events.length;
		await p.call({ action: "run", name: "noopsettle", args: gateArgs, message: "SAY only-one", waitMs: 0 });
		await until(() => fs.existsSync(join(gateDir, "noopsettle.ready")));
		await p.call({ action: "abort", name: "noopsettle", retire: false, when: "next" });
		await p.call({ action: "send", title: "unmentioned", body: "not for noopsettle" }, "team");
		fs.writeFileSync(join(gateDir, "noopsettle.release"), "");
		const noopResult = await waitDone(p, "noopsettle", noopFrom);
		assert.match(noopResult, /^\[settled\] subagent noopsettle [^\n]*\n\nonly-one$/);
		assert.equal(requestsBy("noopsettle").length, 1);
	} finally {
		for (const name of ["swsettle", "absettle", "cmpsettle", "noopsettle"]) fs.writeFileSync(join(gateDir, `${name}.release`), "");
		await p.close();
	}
});

await step("an abort or switch accepted while a safe point's switch or compaction is applied takes effect before the next model request; compact fails until the run resumes", async () => {
	const gateDir = join(WORK_DIR, "safe-point-gates");
	fs.mkdirSync(gateDir, { recursive: true });
	const gateExt = join(gateDir, "gates.ts");
	fs.writeFileSync(
		gateExt,
		`import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const hold = async (id, kind) => {
	const arm = join(${JSON.stringify(gateDir)}, \`\${id}.\${kind}-arm\`);
	if (!existsSync(arm)) return false;
	unlinkSync(arm);
	writeFileSync(join(${JSON.stringify(gateDir)}, \`\${id}.\${kind}-ready\`), "");
	while (!existsSync(join(${JSON.stringify(gateDir)}, \`\${id}.\${kind}-release\`))) await new Promise((done) => setTimeout(done, 20));
	return true;
};
export default function (pi) {
	pi.on("model_select", async (_event, ctx) => {
		await hold(ctx.sessionManager.getSessionId(), "model");
	});
	pi.on("session_before_compact", async (event, ctx) => {
		if (!(await hold(ctx.sessionManager.getSessionId(), "compact"))) return;
		return { compaction: { summary: "gated", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
	});
}
`,
	);
	const p = startParent(["--session-dir", join(WORK_DIR, "safe-point-sessions")]);
	current = p;
	const q = (f) => "'" + f.replaceAll("\\", "/").replaceAll("'", "'\\''") + "'";
	const gate = (name, what) => join(gateDir, `${name}.${what}`);
	/** Starts member `name` held in a tool call; releasing it reaches the safe point, where the gate `kind` then holds. */
	const held = async (name, model, kind) => {
		await p.call({ action: "run", name, model, args: ["-e", gateExt], message: `BASH : > ${q(gate(name, "ready"))}; while [ ! -f ${q(gate(name, "release"))} ]; do sleep 0.05; done`, waitMs: 0 });
		await until(() => fs.existsSync(gate(name, "ready")));
		// Armed only now, since Pi also selects the model as the member starts.
		fs.writeFileSync(gate(name, `${kind}-arm`), "");
	};
	const names = ["swstop", "cmpstop", "cmpswitch"];
	try {
		// 1. Abort accepted while the safe point applies a switch -> the run stops there.
		const swFrom = p.events.length;
		await held("swstop", "fake/fake-model", "model");
		await p.call({ action: "switch", name: "swstop", model: "fake/fake-keep" });
		fs.writeFileSync(gate("swstop", "release"), "");
		await until(() => fs.existsSync(gate("swstop", "model-ready")));
		const swRequests = requestsBy("swstop").length;
		await p.call({ action: "abort", name: "swstop", retire: false, when: "next" });
		fs.writeFileSync(gate("swstop", "model-release"), "");
		assert.match(await waitDone(p, "swstop", swFrom), /^\[aborted\] subagent swstop [^\n]* · by main/);
		assert.equal(requestsBy("swstop").length, swRequests);
		await until(() => childPids(p.child.pid).length === 0);

		// 2. Abort accepted while the safe point compacts -> the run ends without the resume request.
		const cmpFrom = p.events.length;
		await held("cmpstop", "fake/fake-keep", "compact");
		await p.call({ action: "compact", name: "cmpstop" });
		fs.writeFileSync(gate("cmpstop", "release"), "");
		await until(() => fs.existsSync(gate("cmpstop", "compact-ready")));
		const cmpRequests = requestsBy("cmpstop").length;
		const during = await p.call({ action: "compact", name: "cmpstop" });
		assert.ok(during.isError && during.text.includes("cmpstop is already compacting or has a compaction queued"), during.text);
		await p.call({ action: "abort", name: "cmpstop", retire: false, when: "next" });
		fs.writeFileSync(gate("cmpstop", "compact-release"), "");
		assert.match(await waitDone(p, "cmpstop", cmpFrom), /^\[aborted\] subagent cmpstop [^\n]* · by main/);
		assert.equal(requestsBy("cmpstop").length, cmpRequests);
		await until(() => childPids(p.child.pid).length === 0);

		// 3. Switch accepted while the safe point compacts -> the resume request uses the new model; until then compact still fails.
		const cswFrom = p.events.length;
		await held("cmpswitch", "fake/fake-keep", "compact");
		await p.call({ action: "compact", name: "cmpswitch" });
		fs.writeFileSync(gate("cmpswitch", "release"), "");
		await until(() => fs.existsSync(gate("cmpswitch", "compact-ready")));
		await p.call({ action: "switch", name: "cmpswitch", model: "fake/fake-model" });
		fs.writeFileSync(gate("cmpswitch", "model-arm"), "");
		fs.writeFileSync(gate("cmpswitch", "compact-release"), "");
		await until(() => fs.existsSync(gate("cmpswitch", "model-ready")));
		const beforeResume = await p.call({ action: "compact", name: "cmpswitch" });
		assert.ok(beforeResume.isError && beforeResume.text.includes("cmpswitch is already compacting or has a compaction queued"), beforeResume.text);
		fs.writeFileSync(gate("cmpswitch", "model-release"), "");
		assert.match(await waitDone(p, "cmpswitch", cswFrom), /^\[settled\] subagent cmpswitch /);
		const resumed = requestsBy("cmpswitch").find((b) => b.messages.some((m) => rawText(m).includes("The main agent compacted your context")));
		assert.equal(resumed?.model, "fake-model");
	} finally {
		for (const name of names) for (const what of ["release", "model-release", "compact-release"]) fs.writeFileSync(gate(name, what), "");
		await p.close();
	}
});

await step("fork inherits the source session's current model and thinking even when changed in-session, and leaves a pending switch with the source", async () => {
	const p = startParent(["--session-dir", join(WORK_DIR, "t2-fork-settings-sessions")]);
	current = p;
	const swappedMarker = join(WORK_DIR, "t2-source-swapped");
	const swapExt = join(WORK_DIR, "t2-source-model-extension.ts");
	fs.writeFileSync(
		swapExt,
		`import { existsSync, writeFileSync } from "node:fs";
export default function (pi) {
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.sessionManager.getSessionId() !== "modelsrc" || existsSync(${JSON.stringify(swappedMarker)})) return;
		writeFileSync(${JSON.stringify(swappedMarker)}, "");
		const model = ctx.modelRegistry.find("fake", "fake-think");
		if (!model || !(await pi.setModel(model))) throw new Error("fake-think not found");
		pi.setThinkingLevel("high");
	});
}
`,
	);
	try {
		const src = await p.call({ action: "run", name: "modelsrc", model: "fake/fake-model:off", args: ["-e", swapExt], message: "SAY source ready" });
		assert.ok(!src.isError, src.text);
		await until(() => childPids(p.child.pid).length === 0);
		assert.equal(requestsBy("modelsrc")[0].model, "fake-think");
		assert.equal(requestsBy("modelsrc")[0].reasoning_effort, "high");

		// A pending switch on the stopped source stays with the source.
		const sw = await p.call({ action: "switch", name: "modelsrc", model: "fake/fake-model:off" });
		assert.ok(!sw.isError, sw.text);

		const dst = await p.call({ action: "run", name: "modeldst", from: "modelsrc", message: "SAY child ready" });
		assert.ok(!dst.isError, dst.text);
		assert.match(dst.text, /^\[settled\] subagent modeldst · fake\/fake-think:high /);
		assert.equal(requestsBy("modeldst")[0].model, "fake-think");
		assert.equal(requestsBy("modeldst")[0].reasoning_effort, "high");

		// Source still runs on its pending switch when woken.
		const beforeWake = requestsBy("modelsrc").length;
		await p.call({ action: "send", to: "modelsrc", body: "SAY source after switch" }, "team");
		await p.call({ action: "status", name: "modelsrc", waitMs: 30_000 });
		assert.equal(requestsBy("modelsrc").length, beforeWake + 1);
		assert.equal(requestsBy("modelsrc").at(-1).model, "fake-model");
		assert.equal(requestsBy("modelsrc").at(-1).reasoning_effort, undefined);
	} finally {
		await p.close();
	}
});

await step("queued rewind applies at tool boundary, settle continuation, self-settled exit, and error exit; DM wakes once; compacting still requires when now", async () => {
	const gateDir = join(WORK_DIR, "t3-gates");
	fs.mkdirSync(gateDir, { recursive: true });
	const compactGate = join(WORK_DIR, "t3-compact-gate.ts");
	fs.writeFileSync(
		compactGate,
		`import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
	pi.on("session_before_compact", async (event) => {
		const m = event.customInstructions?.match(/^GATE (\\S+)$/);
		if (!m) return;
		writeFileSync(join(${JSON.stringify(gateDir)}, \`\${m[1]}.cready\`), "");
		while (!existsSync(join(${JSON.stringify(gateDir)}, \`\${m[1]}.crelease\`))) await new Promise((done) => setTimeout(done, 20));
		return { compaction: { summary: "gated summary", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
	});
}
`,
	);
	const settleGate = join(WORK_DIR, "t3-settle-gate.ts");
	fs.writeFileSync(
		settleGate,
		`import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
	pi.on("agent_before_settle", async (event, ctx) => {
		if (event.outcome !== "completed") return;
		const id = ctx.sessionManager.getSessionId();
		const arm = join(${JSON.stringify(gateDir)}, \`\${id}.sarm\`);
		if (!existsSync(arm)) return;
		unlinkSync(arm);
		writeFileSync(join(${JSON.stringify(gateDir)}, \`\${id}.sready\`), "");
		while (!existsSync(join(${JSON.stringify(gateDir)}, \`\${id}.srelease\`))) await new Promise((done) => setTimeout(done, 20));
	});
}
`,
	);
	const startGate = join(WORK_DIR, "t3-start-gate.ts");
	fs.writeFileSync(
		startGate,
		`import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
	pi.on("before_agent_start", async (_event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		const arm = join(${JSON.stringify(gateDir)}, \`\${id}.arm\`);
		if (!existsSync(arm)) return;
		unlinkSync(arm);
		writeFileSync(join(${JSON.stringify(gateDir)}, \`\${id}.bready\`), "");
		while (!existsSync(join(${JSON.stringify(gateDir)}, \`\${id}.brelease\`))) await new Promise((done) => setTimeout(done, 20));
	});
}
`,
	);
	const shutdownGate = join(WORK_DIR, "t3-shutdown-gate.ts");
	fs.writeFileSync(
		shutdownGate,
		`import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
	pi.on("session_shutdown", async (_event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		const arm = join(${JSON.stringify(gateDir)}, \`\${id}.xarm\`);
		if (!existsSync(arm)) return;
		unlinkSync(arm);
		writeFileSync(join(${JSON.stringify(gateDir)}, \`\${id}.xready\`), "");
		while (!existsSync(join(${JSON.stringify(gateDir)}, \`\${id}.xrelease\`))) await new Promise((done) => setTimeout(done, 20));
	});
}
`,
	);
	const extPath = fileURLToPath(new URL("..", import.meta.url));
	const p = startParent(["--session-dir", join(WORK_DIR, "t3-queued-sessions")]);
	current = p;
	const q = (f) => "'" + f.replaceAll("\\", "/").replaceAll("'", "'\\''") + "'";
	try {
		// 1. Compacting run and queued compaction both require when: now for rewind.
		await p.call({ action: "run", name: "cmpq", model: "fake/fake-keep", args: ["-e", compactGate], message: "SAY base" });
		const cmpTree = (await p.call({ action: "tree", name: "cmpq" })).text;
		const cmpAt = cmpTree.match(/^[*@] ([0-9a-f]+) assistant: base$/m)?.[1] ?? assert.fail(cmpTree);
		await p.call({ action: "compact", name: "cmpq", instructions: "GATE cmpq", waitMs: 0 });
		await until(() => fs.existsSync(join(gateDir, "cmpq.cready")));
		const refComp = await p.call({ action: "rewind", name: "cmpq", at: cmpAt });
		assert.ok(refComp.isError, refComp.text);
		assert.match(refComp.text, /^cmpq is compacting; rewind with when: now stops it first$/);
		fs.writeFileSync(join(gateDir, "cmpq.crelease"), "");
		await p.call({ action: "status", name: "cmpq", waitMs: 30_000 });
		await until(() => childPids(p.child.pid).length === 0);

		const readyQ = join(gateDir, "cmpq.ready");
		const releaseQ = join(gateDir, "cmpq.release");
		await p.call({ action: "send", to: "cmpq", body: `BASH : > ${q(readyQ)}; while [ ! -f ${q(releaseQ)} ]; do sleep 0.05; done` }, "team");
		await until(() => fs.existsSync(readyQ));
		await p.call({ action: "compact", name: "cmpq" });
		const refQueuedComp = await p.call({ action: "rewind", name: "cmpq", at: cmpAt });
		assert.ok(refQueuedComp.isError, refQueuedComp.text);
		assert.match(refQueuedComp.text, /^cmpq already has a compaction queued; rewind with when: now stops it first$/);
		fs.writeFileSync(releaseQ, "");
		await waitDone(p, "cmpq", 0);
		await until(() => childPids(p.child.pid).length === 0);

		// 2. Queued rewind at tool boundary + coexist with switch without message + wake with message.
		await p.call({ action: "run", name: "rewtool", message: "SAY keep-part" });
		await p.call({ action: "switch", name: "rewtool", model: "fake/fake-keep", message: "SAY drop-part-marker" });
		const toolTree = (await p.call({ action: "tree", name: "rewtool" })).text;
		const keepAt = toolTree.match(/^\* ([0-9a-f]+) assistant: keep-part$/m)?.[1] ?? assert.fail(toolTree);
		const readyT = join(gateDir, "rewtool.ready");
		const releaseT = join(gateDir, "rewtool.release");
		const markT = p.events.length;
		await p.call({ action: "switch", name: "rewtool", model: "fake/fake-model", message: `BASH : > ${q(readyT)}; while [ ! -f ${q(releaseT)} ]; do sleep 0.05; done`, waitMs: 0 });
		await until(() => fs.existsSync(readyT));

		const queuedT = await p.call({ action: "rewind", name: "rewtool", at: keepAt, message: "SAY resumed-after-rewind" });
		assert.ok(!queuedT.isError, queuedT.text);
		assert.match(queuedT.text, new RegExp(`^\\[running\\] subagent rewtool [^\\n]* · rewinds to entry ${keepAt} at its next safe point\\n\\nIt rewinds to entry ${keepAt} at its next safe point, [^\\n]*; its result arrives then\\.`));
		assert.match((await p.call({ action: "status", name: "rewtool", waitMs: 0 })).text, new RegExp(` · rewinds to entry ${keepAt} at its next safe point\\n`));

		// Second rewind, compact, and switch with message fail; switch without message is allowed.
		for (const bad of [
			{ action: "rewind", name: "rewtool", at: keepAt },
			{ action: "rewind", name: "rewtool", at: keepAt, when: "now" },
			{ action: "compact", name: "rewtool" },
			{ action: "switch", name: "rewtool", model: "fake/fake-keep", message: "SAY nope", when: "now" },
		]) {
			const r = await p.call(bad);
			assert.ok(r.isError, r.text);
			assert.match(r.text, /^rewtool already has a rewind queued$/);
		}
		const swCoexist = await p.call({ action: "switch", name: "rewtool", model: "fake/fake-keep" });
		assert.ok(!swCoexist.isError, swCoexist.text);

		fs.writeFileSync(releaseT, "");
		const abortedNote = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "rewtool" && asMessage(e).details?.status === "aborted", markT);
		assert.match(trimmed(asMessage(abortedNote)).content, /^\[aborted\] subagent rewtool [^\n]* · by main/);
		const rewNotice = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-notice" && asMessage(e).details?.id === "rewtool" && asMessage(e).content.includes("rewound to entry"), markT);
		assert.equal(trimmed(asMessage(rewNotice)).content, `[subagent] rewtool rewound to entry ${keepAt} (leaf ${keepAt}) at its safe point.`);
		const resumedDone = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "rewtool" && asMessage(e).details?.status === "settled", p.events.indexOf(rewNotice));
		assert.match(trimmed(asMessage(resumedDone)).content, /^\[settled\] subagent rewtool · fake\/fake-keep:off [^\n]*\n\nresumed-after-rewind$/);
		await p.waitEvent((e) => e.type === "agent_settled", p.events.indexOf(resumedDone));
		const rewSeen = requestsBy("rewtool").at(-1).messages.map(rawText).join("\n");
		assert.ok(rewSeen.includes(`[team] main rewound your session to entry ${keepAt}; what came after it stays on another branch of your session. Files the dropped part changed in the working directory stay as they are.`), rewSeen);
		assert.ok(rewSeen.includes("SAY resumed-after-rewind"));
		assert.ok(!rewSeen.includes("drop-part-marker") && !rewSeen.includes("rewtool.ready"), "dropped tail remained in context");
		await until(() => childPids(p.child.pid).length === 0);

		// 3. Queued rewind at no-tool settle continuation (DM triggers settle continuation -> stopped at safe point without extra model call).
		await p.call({ action: "run", name: "rewsettle", args: ["--no-extensions", "-e", settleGate, "-e", extPath], message: "SAY settle-base" });
		await until(() => childPids(p.child.pid).length === 0);
		const stTree = (await p.call({ action: "tree", name: "rewsettle" })).text;
		const stAt = stTree.match(/^[*@] ([0-9a-f]+) assistant: settle-base$/m)?.[1] ?? assert.fail(stTree);
		await p.call({ action: "switch", name: "rewsettle", model: "fake/fake-keep", message: "SAY drop-settle-tail" });
		await until(() => childPids(p.child.pid).length === 0);
		// Second run triggers settleGate once; queue rewind and send DM so agent_before_settle pulls and stops.
		const sFrom = p.events.length;
		fs.writeFileSync(join(gateDir, "rewsettle.sarm"), "");
		await p.call({ action: "switch", name: "rewsettle", model: "fake/fake-model", message: "SAY second-turn", waitMs: 0 });
		await until(() => fs.existsSync(join(gateDir, "rewsettle.sready")));
		const beforeSettleReqs = requestsBy("rewsettle").length;
		await p.call({ action: "rewind", name: "rewsettle", at: stAt });
		await p.call({ action: "send", to: "rewsettle", body: "SAY wake-after-settle" }, "team");
		fs.writeFileSync(join(gateDir, "rewsettle.srelease"), "");
		const sAborted = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "rewsettle" && asMessage(e).details?.status === "aborted", sFrom);
		const sRewNotice = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-notice" && asMessage(e).details?.id === "rewsettle" && asMessage(e).content.includes("rewound to entry"), sFrom);
		const sSettled = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "rewsettle" && asMessage(e).details?.status === "settled", p.events.indexOf(sRewNotice));
		await p.waitEvent((e) => e.type === "agent_settled", p.events.indexOf(sSettled));
		assert.equal(requestsBy("rewsettle").length, beforeSettleReqs + 1);
		assert.ok(requestsBy("rewsettle").at(-1).messages.some((m) => rawText(m).includes("SAY wake-after-settle")));
		assert.ok(!requestsBy("rewsettle").at(-1).messages.some((m) => rawText(m).includes("drop-settle-tail")));
		assert.ok(p.events.indexOf(sAborted) >= 0);
		await until(() => childPids(p.child.pid).length === 0);

		// 4. Run ends on its own (settled) before boundary -> rewind applied after exit, and DM arriving between accept and exit wakes once.
		await p.call({ action: "run", name: "rewown", args: ["--no-extensions", "-e", settleGate, "-e", shutdownGate, "-e", extPath], message: "SAY own-base" });
		await until(() => childPids(p.child.pid).length === 0);
		const ownTree = (await p.call({ action: "tree", name: "rewown" })).text;
		const ownAt = ownTree.match(/^[*@] ([0-9a-f]+) assistant: own-base$/m)?.[1] ?? assert.fail(ownTree);
		await p.call({ action: "switch", name: "rewown", model: "fake/fake-keep", message: "SAY own-drop" });
		await until(() => childPids(p.child.pid).length === 0);
		const ownFrom = p.events.length;
		fs.writeFileSync(join(gateDir, "rewown.sarm"), "");
		fs.writeFileSync(join(gateDir, "rewown.xarm"), "");
		await p.call({ action: "switch", name: "rewown", model: "fake/fake-model", message: "SAY own-finishing", waitMs: 0 });
		await until(() => fs.existsSync(join(gateDir, "rewown.sready")));
		await p.call({ action: "rewind", name: "rewown", at: ownAt });
		// Release settle (no unread messages -> settles normally), then wait for shutdown gate before sending DM.
		fs.writeFileSync(join(gateDir, "rewown.srelease"), "");
		const ownFirst = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "rewown" && asMessage(e).details?.status === "settled", ownFrom);
		assert.match(trimmed(asMessage(ownFirst)).content, /own-finishing$/);
		await until(() => fs.existsSync(join(gateDir, "rewown.xready")));
		const ownDm = await p.call({ action: "send", to: "rewown", body: "SAY dm-before-exit" }, "team");
		assert.match(plain(ownDm.text), /\(running\)\.$/);
		assert.ok(!p.messages(ownFrom).some((m) => m.customType === "subagent-notice" && m.content.includes("rewound to entry")));
		fs.writeFileSync(join(gateDir, "rewown.xrelease"), "");
		const ownNotice = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-notice" && asMessage(e).details?.id === "rewown" && asMessage(e).content.includes("rewound to entry"), ownFrom);
		assert.equal(trimmed(asMessage(ownNotice)).content, `[subagent] rewown rewound to entry ${ownAt} (leaf ${ownAt}) at its safe point.`);
		const ownSecond = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "rewown" && asMessage(e).details?.status === "settled", p.events.indexOf(ownNotice));
		await p.waitEvent((e) => e.type === "agent_settled", p.events.indexOf(ownSecond));
		assert.match(trimmed(asMessage(ownSecond)).content, /dm-before-exit$/);
		assert.ok(!requestsBy("rewown").at(-1).messages.some((m) => rawText(m).includes("own-drop")));
		await until(() => childPids(p.child.pid).length === 0);

		// 5. Run ends on a model error -> rewind applied after exit.
		await p.call({ action: "run", name: "rewerr", args: ["-e", startGate], message: "SAY err-base" });
		await until(() => childPids(p.child.pid).length === 0);
		const errTree = (await p.call({ action: "tree", name: "rewerr" })).text;
		const errAt = errTree.match(/^[*@] ([0-9a-f]+) assistant: err-base$/m)?.[1] ?? assert.fail(errTree);
		await p.call({ action: "switch", name: "rewerr", model: "fake/fake-keep", message: "SAY err-drop" });
		await until(() => childPids(p.child.pid).length === 0);
		fs.writeFileSync(join(gateDir, "rewerr.arm"), "");
		const errFrom = p.events.length;
		await p.call({ action: "switch", name: "rewerr", model: "fake/fake-model", message: "FAIL model-died", waitMs: 0 });
		await until(() => fs.existsSync(join(gateDir, "rewerr.bready")));
		await p.call({ action: "rewind", name: "rewerr", at: errAt, message: "SAY recovered-from-error" });
		fs.writeFileSync(join(gateDir, "rewerr.brelease"), "");
		await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "rewerr" && asMessage(e).details?.status === "error", errFrom);
		const errNotice = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-notice" && asMessage(e).details?.id === "rewerr" && asMessage(e).content.includes("rewound to entry"), errFrom);
		assert.equal(trimmed(asMessage(errNotice)).content, `[subagent] rewerr rewound to entry ${errAt} (leaf ${errAt}) at its safe point.`);
		const errRecovered = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "rewerr" && asMessage(e).details?.status === "settled", p.events.indexOf(errNotice));
		await p.waitEvent((e) => e.type === "agent_settled", p.events.indexOf(errRecovered));
		assert.match(trimmed(asMessage(errRecovered)).content, /recovered-from-error$/);
		assert.ok(!requestsBy("rewerr").at(-1).messages.some((m) => rawText(m).includes("err-drop")));
		await until(() => childPids(p.child.pid).length === 0);

		// 6. Peer DM sent before a queued rewind is accepted and never read by the run wakes the member after the rewind.
		await p.call({ action: "run", name: "rewpeer", message: "SAY peer-base" });
		await until(() => childPids(p.child.pid).length === 0);
		const peerTree = (await p.call({ action: "tree", name: "rewpeer" })).text;
		const peerAt = peerTree.match(/^[*@] ([0-9a-f]+) assistant: peer-base$/m)?.[1] ?? assert.fail(peerTree);
		const readyP = join(gateDir, "rewpeer.ready");
		const releaseP = join(gateDir, "rewpeer.release");
		const peerFrom = p.events.length;
		await p.call({ action: "switch", name: "rewpeer", model: "fake/fake-keep", message: `BASH : > ${q(readyP)}; while [ ! -f ${q(releaseP)} ]; do sleep 0.05; done`, waitMs: 0 });
		await until(() => fs.existsSync(readyP));
		const peerSender = await p.call({ action: "run", name: "peersender", message: `TEAM ${JSON.stringify({ action: "send", to: "rewpeer", body: "SAY from-peer-before-rewind" })}` });
		assert.match(plain(peerSender.text), /team: Sent #\d+ to rewpeer \(running\)\.$/);
		const qPeerRew = await p.call({ action: "rewind", name: "rewpeer", at: peerAt });
		assert.ok(!qPeerRew.isError, qPeerRew.text);
		fs.writeFileSync(releaseP, "");
		const peerNotice = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-notice" && asMessage(e).details?.id === "rewpeer" && asMessage(e).content.includes("rewound to entry"), peerFrom);
		const peerWoken = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "rewpeer" && asMessage(e).details?.status === "settled", p.events.indexOf(peerNotice));
		await p.waitEvent((e) => e.type === "agent_settled", p.events.indexOf(peerWoken));
		assert.match(trimmed(asMessage(peerWoken)).content, /from-peer-before-rewind$/);
		assert.ok(requestsBy("rewpeer").at(-1).messages.some((m) => rawText(m).includes("SAY from-peer-before-rewind")));
		await until(() => childPids(p.child.pid).length === 0);
	} finally {
		for (const name of ["cmpq", "rewtool", "rewsettle", "rewown", "rewerr", "rewpeer"]) {
			for (const ext of ["release", "srelease", "brelease", "crelease", "xrelease"]) fs.writeFileSync(join(gateDir, `${name}.${ext}`), "");
		}
		await p.close();
	}
});

await step("abort with retire false or true cancels a queued rewind without moving the session", async () => {
	const p = startParent(["--session-dir", join(WORK_DIR, "t3-cancel-sessions")]);
	current = p;
	const ready1 = join(WORK_DIR, "t3-c1-ready");
	const release1 = join(WORK_DIR, "t3-c1-release");
	const ready2 = join(WORK_DIR, "t3-c2-ready");
	const release2 = join(WORK_DIR, "t3-c2-release");
	const q = (f) => "'" + f.replaceAll("\\", "/").replaceAll("'", "'\\''") + "'";
	try {
		for (const [name, ready, release, retire] of [
			["rewcan1", ready1, release1, false],
			["rewcan2", ready2, release2, true],
		]) {
			await p.call({ action: "run", name, message: "SAY turn-one" });
			const t1 = (await p.call({ action: "tree", name })).text;
			const a1 = t1.match(/^[*@] ([0-9a-f]+) assistant: turn-one$/m)?.[1] ?? assert.fail(t1);
			const from = p.events.length;
			await p.call({ action: "send", to: name, body: `BASH : > ${q(ready)}; while [ ! -f ${q(release)} ]; do sleep 0.05; done` }, "team");
			await until(() => fs.existsSync(ready));
			const queued = await p.call({ action: "rewind", name, at: a1 });
			assert.ok(!queued.isError, queued.text);
			const aborted = await p.call({ action: "abort", name, retire });
			assert.ok(!aborted.isError, aborted.text);
			fs.writeFileSync(release, "");
			await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === name, from);
			await until(() => childPids(p.child.pid).length === 0);
			assert.ok(!p.messages(from).some((m) => m.customType === "subagent-notice" && m.content.includes("rewound to entry")));
			assert.doesNotMatch((await p.call({ action: "tree", name })).text, /main rewound your session/);
		}
	} finally {
		fs.writeFileSync(release1, "");
		fs.writeFileSync(release2, "");
		await p.close();
	}
});

await step("live fork snapshots a running member without stopping it, inherits cut settings, preserves a team-message default leaf, and applies explicit at once", async () => {
	const gateDir = join(WORK_DIR, "t4-live-gates");
	fs.mkdirSync(gateDir, { recursive: true });
	const swapExt = join(gateDir, "livesrc-swap.ts");
	fs.writeFileSync(
		swapExt,
		`export default function (pi) {
	pi.on("session_start", async (_event, ctx) => {
		if (ctx.sessionManager.getSessionId() !== "livesrc") return;
		const model = ctx.modelRegistry.find("fake", "fake-think");
		if (!model || !(await pi.setModel(model))) throw new Error("fake-think not found");
		pi.setThinkingLevel("high");
	});
}
`,
	);
	const ctxGateExt = join(gateDir, "t4-ctx-gate.ts");
	fs.writeFileSync(
		ctxGateExt,
		`import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
	pi.on("context", async (_event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		const arm = join(${JSON.stringify(gateDir)}, \`\${id}.carm\`);
		if (!existsSync(arm)) return;
		unlinkSync(arm);
		writeFileSync(join(${JSON.stringify(gateDir)}, \`\${id}.cready\`), "");
		while (!existsSync(join(${JSON.stringify(gateDir)}, \`\${id}.crelease\`))) await new Promise((done) => setTimeout(done, 20));
	});
}
`,
	);
	const p = startParent(["--session-dir", join(WORK_DIR, "t4-live-fork-sessions")]);
	current = p;
	const ready = join(gateDir, "livesrc.ready");
	const release = join(gateDir, "livesrc.release");
	const q = (f) => "'" + f.replaceAll("\\", "/").replaceAll("'", "'\\''") + "'";
	try {
		await p.call({ action: "run", name: "livesrc", model: "fake/fake-model:off", args: ["-e", swapExt, "-e", ctxGateExt], message: "SAY cut-one" });
		await until(() => childPids(p.child.pid).length === 0);
		const srcFrom = p.events.length;
		await p.call({ action: "send", to: "livesrc", body: `BASH : > ${q(ready)}; while [ ! -f ${q(release)} ]; do sleep 0.05; done` }, "team");
		await until(() => fs.existsSync(ready));

		const srcTreeBefore = (await p.call({ action: "tree", name: "livesrc" })).text;
		const forked = await p.call({ action: "run", name: "livechild", from: "livesrc", message: "SAY child-from-live" });
		assert.ok(!forked.isError, forked.text);
		assert.match(forked.text, /^\[settled\] subagent livechild · fake\/fake-think:high [^\n]*\n\nchild-from-live$/);
		assert.match((await p.call({ action: "status", name: "livesrc", waitMs: 0 })).text, /^\[running\] subagent livesrc /);
		const childReq = requestsBy("livechild")[0];
		assert.equal(childReq.model, "fake-think");
		assert.equal(childReq.reasoning_effort, "high");
		const childSeen = childReq.messages.map(rawText).join("\n");
		assert.ok(childSeen.includes("SAY cut-one") && childSeen.includes("cut-one"), childSeen);
		assert.ok(childSeen.includes("[team] This session was forked from livesrc at entry "), childSeen);
		assert.equal((await p.call({ action: "tree", name: "livesrc" })).text, srcTreeBefore, "live source session was modified");

		// Arm context gate on livesrc before releasing bash so turn_end commits a team-message and context pauses with team-message as leafId.
		await p.call({ action: "send", to: "livesrc", body: "LIVE-TEAM-LEAF" }, "team");
		fs.writeFileSync(join(gateDir, "livesrc.carm"), "");
		fs.writeFileSync(release, "");
		await until(() => fs.existsSync(join(gateDir, "livesrc.cready")));
		const liveSrcTree = (await p.call({ action: "tree", name: "livesrc" })).text;
		const liveLeafId = liveSrcTree.match(/^@\s+([0-9a-f]+) custom:team-message:/m)?.[1] ?? assert.fail(liveSrcTree);
		const liveLeafFork = await p.call({ action: "run", name: "liveleaf", from: "livesrc", message: "SAY live-team-leaf" });
		assert.ok(!liveLeafFork.isError, liveLeafFork.text);
		assert.ok(requestsBy("liveleaf")[0].messages.some((m) => rawText(m).includes("LIVE-TEAM-LEAF")), "live team-message default leaf was dropped");
		const liveLeafTree = (await p.call({ action: "tree", name: "liveleaf" })).text;
		assert.match(liveLeafTree, new RegExp(`^\\*\\s+${liveLeafId} custom:team-message:`, "m"), "fork did not keep the source's exact live leaf");
		fs.writeFileSync(join(gateDir, "livesrc.crelease"), "");
		const srcDone = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "livesrc", srcFrom);
		assert.match(trimmed(asMessage(srcDone)).content, /^\[settled\] subagent livesrc /);
		await p.waitEvent((e) => e.type === "agent_settled", p.events.indexOf(srcDone));
		assert.doesNotMatch((await p.call({ action: "tree", name: "livesrc" })).text, /This session was forked from/);
		await until(() => childPids(p.child.pid).length === 0);

		// Stopped member with a team-message leaf preserves it by default; explicit at on user message drops that user message.
		await p.call({ action: "run", name: "leafsrc", model: "fake/fake-keep", args: ["-e", compactor], message: "SAY kept-turn" });
		await until(() => childPids(p.child.pid).length === 0);
		await p.call({ action: "switch", name: "leafsrc", model: "fake/fake-model", message: "SAY drop-this-user" });
		await until(() => childPids(p.child.pid).length === 0);
		const lTree = (await p.call({ action: "tree", name: "leafsrc" })).text;
		const dropUserId = lTree.match(/^\* ([0-9a-f]+) user: SAY drop-this-user$/m)?.[1] ?? assert.fail(lTree);
		const rw = await p.call({ action: "rewind", name: "leafsrc", at: dropUserId, wake: false, message: "KEEP-STOPPED-TEAM-LEAF" });
		assert.ok(!rw.isError, rw.text);
		await until(() => childPids(p.child.pid).length === 0);

		const keepLeafFork = await p.call({ action: "run", name: "forkteamleaf", from: "leafsrc", message: "SAY after-team-leaf" });
		assert.ok(!keepLeafFork.isError, keepLeafFork.text);
		assert.ok(requestsBy("forkteamleaf")[0].messages.some((m) => rawText(m).includes("KEEP-STOPPED-TEAM-LEAF")), "stopped team-message default leaf was dropped");

		const dropUserFork = await p.call({ action: "run", name: "forkdropuser", from: "leafsrc", at: dropUserId, message: "SAY after-explicit-at" });
		assert.ok(!dropUserFork.isError, dropUserFork.text);
		assert.ok(!requestsBy("forkdropuser")[0].messages.some((m) => rawText(m).includes("drop-this-user")), "explicit at on user message kept that user message");
	} finally {
		fs.writeFileSync(release, "");
		fs.writeFileSync(join(gateDir, "livesrc.crelease"), "");
		await p.close();
	}
});

await step("live fork handles concurrent name collisions cleanly, falls back offline, allows active compaction, refuses launching, and preserves settled exit controls", async () => {
	const gateDir = join(WORK_DIR, "t4-cf-gates");
	fs.mkdirSync(gateDir, { recursive: true });
	const startGate = join(gateDir, "t4-start-gate.ts");
	fs.writeFileSync(
		startGate,
		`import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
	pi.on("session_start", async (_event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		const arm = join(${JSON.stringify(gateDir)}, \`\${id}.arm\`);
		if (!existsSync(arm)) return;
		unlinkSync(arm);
		writeFileSync(join(${JSON.stringify(gateDir)}, \`\${id}.sready\`), "");
		while (!existsSync(join(${JSON.stringify(gateDir)}, \`\${id}.srelease\`))) await new Promise((done) => setTimeout(done, 20));
	});
}
`,
	);
	const settleGate = join(gateDir, "t4-settle-gate.ts");
	fs.writeFileSync(
		settleGate,
		`import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
	pi.on("agent_before_settle", async (event, ctx) => {
		if (event.outcome !== "completed") return;
		const id = ctx.sessionManager.getSessionId();
		const arm = join(${JSON.stringify(gateDir)}, \`\${id}.sarm\`);
		if (!existsSync(arm)) return;
		unlinkSync(arm);
		writeFileSync(join(${JSON.stringify(gateDir)}, \`\${id}.bready\`), "");
		while (!existsSync(join(${JSON.stringify(gateDir)}, \`\${id}.brelease\`))) await new Promise((done) => setTimeout(done, 20));
	});
}
`,
	);
	const shutdownGate = join(gateDir, "t4-shutdown-gate.ts");
	fs.writeFileSync(
		shutdownGate,
		`import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
	pi.on("session_shutdown", async (_event, ctx) => {
		const id = ctx.sessionManager.getSessionId();
		const arm = join(${JSON.stringify(gateDir)}, \`\${id}.xarm\`);
		if (!existsSync(arm)) return;
		unlinkSync(arm);
		writeFileSync(join(${JSON.stringify(gateDir)}, \`\${id}.xready\`), "");
		while (!existsSync(join(${JSON.stringify(gateDir)}, \`\${id}.xrelease\`))) await new Promise((done) => setTimeout(done, 20));
	});
}
`,
	);
	const compactGate = join(gateDir, "t4-cmp-gate.ts");
	fs.writeFileSync(
		compactGate,
		`import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
	pi.on("session_before_compact", async (event) => {
		if (!event.customInstructions?.startsWith("GATE")) return;
		writeFileSync(join(${JSON.stringify(gateDir)}, "cmp.ready"), "");
		while (!existsSync(join(${JSON.stringify(gateDir)}, "cmp.release"))) await new Promise((done) => setTimeout(done, 20));
		return { compaction: { summary: "gated", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } };
	});
}
`,
	);
	const releaseOnForkExt = join(gateDir, "t4-release-on-fork.ts");
	fs.writeFileSync(
		releaseOnForkExt,
		`import { writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
	pi.registerTool({
		name: "release_on_fork",
		label: "ReleaseOnFork",
		description: "Verifies source is forking and releases its shutdown gate.",
		parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
		async execute(_id, params, _signal, _onUpdate, ctx) {
			try {
				const probe = await ctx.executeTool("subagent", { action: "compact", name: params.name });
				return { content: [{ type: "text", text: probe.result.content.map((c) => c.text).join("") }], details: undefined };
			} finally {
				writeFileSync(join(${JSON.stringify(gateDir)}, \`\${params.name}.xrelease\`), "");
			}
		},
	});
}
`,
	);
	const extPath = fileURLToPath(new URL("..", import.meta.url));
	const p = startParent(["--session-dir", join(WORK_DIR, "t4-cf-sessions"), "-e", releaseOnForkExt]);
	current = p;
	const ready = join(gateDir, "colsrc.ready");
	const release = join(gateDir, "colsrc.release");
	const q = (f) => "'" + f.replaceAll("\\", "/").replaceAll("'", "'\\''") + "'";
	try {
		const subagentsDir = join((await p.request({ type: "get_state" })).data.sessionFile.replace(/\.jsonl$/, ""), "subagents");
		await p.call({ action: "run", name: "colsrc", message: `BASH : > ${q(ready)}; while [ ! -f ${q(release)} ]; do sleep 0.05; done`, waitMs: 0 });
		await until(() => fs.existsSync(ready));

		// 1a. Concurrent live fork vs plain run with the same name -> one wins, one fails cleanly, only 1 session file.
		const from1 = p.events.length;
		await p.say(`PAR ${JSON.stringify([
			["subagent", { action: "run", name: "coldup1", description: ROLE, from: "colsrc", message: "SAY fork-wins" }],
			["subagent", { action: "run", name: "coldup1", description: ROLE, message: "SAY plain-wins" }],
		])}`);
		const ends1 = p.events.slice(from1).filter((e) => e.type === "tool_execution_end");
		assert.equal(ends1.filter((e) => !e.isError).length, 1);
		assert.equal(ends1.filter((e) => e.isError).length, 1);
		assert.match(ends1.find((e) => e.isError).result.content[0].text, /coldup1 is already a member/);
		assert.equal(fs.readdirSync(join(subagentsDir, "coldup1")).filter((f) => f.endsWith(".jsonl")).length, 1);

		// 1b. Concurrent live forks with the same name -> one wins, one fails cleanly, only 1 session file.
		const from2 = p.events.length;
		await p.say(`PAR ${JSON.stringify([
			["subagent", { action: "run", name: "coldup2", description: ROLE, from: "colsrc", message: "SAY a" }],
			["subagent", { action: "run", name: "coldup2", description: ROLE, from: "colsrc", message: "SAY b" }],
		])}`);
		const ends2 = p.events.slice(from2).filter((e) => e.type === "tool_execution_end");
		assert.equal(ends2.filter((e) => !e.isError).length, 1);
		assert.equal(ends2.filter((e) => e.isError).length, 1);
		assert.match(ends2.find((e) => e.isError).result.content[0].text, /coldup2 is already a member/);
		assert.equal(fs.readdirSync(join(subagentsDir, "coldup2")).filter((f) => f.endsWith(".jsonl")).length, 1);

		fs.writeFileSync(release, "");
		await p.call({ action: "status", name: "colsrc", waitMs: 30_000 });
		await until(() => childPids(p.child.pid).length === 0);

		// 2. Live fork whose source run ends during the snapshot falls back to the offline path.
		await p.call({ action: "run", name: "fbsrc", args: ["-e", startGate], message: "SAY fallback-base" });
		await until(() => childPids(p.child.pid).length === 0);
		fs.writeFileSync(join(gateDir, "fbsrc.arm"), "");
		await p.call({ action: "send", to: "fbsrc", body: "SAY turn2-aborted" }, "team");
		await until(() => fs.existsSync(join(gateDir, "fbsrc.sready")));
		const fbFrom = p.events.length;
		await p.say(`PAR ${JSON.stringify([
			["subagent", { action: "run", name: "fbchild", description: ROLE, from: "fbsrc", message: "SAY after-fallback" }],
			["subagent", { action: "abort", name: "fbsrc", retire: false, when: "now" }],
		])}`);
		const fbEnds = p.events.slice(fbFrom).filter((e) => e.type === "tool_execution_end");
		const fbForkEnd = fbEnds.find((e) => e.toolCallId.endsWith("_0"));
		const fbAbrEnd = fbEnds.find((e) => e.toolCallId.endsWith("_1"));
		assert.ok(!fbForkEnd.isError, fbForkEnd.result.content[0].text);
		assert.match(fbForkEnd.result.content[0].text, /after-fallback$/);
		assert.ok(!fbAbrEnd.isError, fbAbrEnd.result.content[0].text);
		assert.ok(requestsBy("fbchild")[0].messages.some((m) => rawText(m).includes("SAY fallback-base")));
		await until(() => childPids(p.child.pid).length === 0);

		// 3. Active compaction run can be forked live without stopping compaction; launching member is refused.
		await p.call({ action: "run", name: "cmpsrc", model: "fake/fake-keep", args: ["-e", compactGate], message: "SAY cmp-base" });
		await until(() => childPids(p.child.pid).length === 0);
		await p.call({ action: "compact", name: "cmpsrc", instructions: "GATE", waitMs: 0 });
		await until(() => fs.existsSync(join(gateDir, "cmp.ready")));
		const cmpFork = await p.call({ action: "run", name: "cmpchild", from: "cmpsrc", message: "SAY during-compact" });
		assert.ok(!cmpFork.isError, cmpFork.text);
		assert.match(cmpFork.text, /\n\nduring-compact(\n|$)/);
		assert.match((await p.call({ action: "status", name: "cmpsrc", waitMs: 0 })).text, /^\[compacting\] subagent cmpsrc /);
		fs.writeFileSync(join(gateDir, "cmp.release"), "");
		await p.call({ action: "status", name: "cmpsrc", waitMs: 30_000 });
		await until(() => childPids(p.child.pid).length === 0);

		await p.call({ action: "run", name: "lnchsrc", args: ["-e", shutdownGate], message: "SAY first" });
		await until(() => childPids(p.child.pid).length === 0);
		fs.writeFileSync(join(gateDir, "lnchsrc.xarm"), "");
		await p.call({ action: "send", to: "lnchsrc", body: "SAY exiting-now" }, "team");
		await until(() => fs.existsSync(join(gateDir, "lnchsrc.xready")));
		await p.call({ action: "send", to: "lnchsrc", body: "SAY queued-launch" }, "team");
		const lnchFork = await p.call({ action: "run", name: "lnchnope", from: "lnchsrc", message: "SAY nope" });
		assert.ok(lnchFork.isError, lnchFork.text);
		assert.match(lnchFork.text, /^lnchsrc is launching; fork from it once it has started$/);
		assert.ok(!fs.existsSync(join(subagentsDir, "lnchnope")));
		fs.writeFileSync(join(gateDir, "lnchsrc.xrelease"), "");
		await p.call({ action: "status", name: "lnchsrc", waitMs: 30_000 });
		await until(() => childPids(p.child.pid).length === 0);

		// 4. Settled->exiting source with queued compaction or queued rewind still executes its pending exit work after offline fork.
		await p.call({ action: "run", name: "exitq", model: "fake/fake-keep", args: ["--no-extensions", "-e", settleGate, "-e", shutdownGate, "-e", compactor, "-e", extPath], message: "SAY q-one" });
		await until(() => childPids(p.child.pid).length === 0);
		const qFrom = p.events.length;
		fs.writeFileSync(join(gateDir, "exitq.sarm"), "");
		fs.writeFileSync(join(gateDir, "exitq.xarm"), "");
		await p.call({ action: "send", to: "exitq", body: "SAY q-finishing" }, "team");
		await until(() => fs.existsSync(join(gateDir, "exitq.bready")));
		await p.call({ action: "compact", name: "exitq", instructions: "keep exitq", message: "SAY q-resumed" });
		fs.writeFileSync(join(gateDir, "exitq.brelease"), "");
		await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "exitq" && asMessage(e).details?.status === "settled", qFrom);
		await until(() => fs.existsSync(join(gateDir, "exitq.xready")));
		const fqFrom = p.events.length;
		await p.say(`PAR ${JSON.stringify([
			["subagent", { action: "run", name: "exitqfork", description: ROLE, from: "exitq", message: "SAY q-fork-ok" }],
			["release_on_fork", { name: "exitq" }],
		])}`);
		const fqEnds = p.events.slice(fqFrom).filter((e) => e.type === "tool_execution_end");
		assert.ok(!fqEnds.find((e) => e.toolCallId.endsWith("_0")).isError);
		assert.match(fqEnds.find((e) => e.toolCallId.endsWith("_1")).result.content[0].text, /^exitq is forking; try again once that call returns$/);
		const qResumed = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "exitq" && asMessage(e).content.includes("q-resumed"), fqFrom);
		await p.waitEvent((e) => e.type === "agent_settled", p.events.indexOf(qResumed));
		await until(() => childPids(p.child.pid).length === 0);

		await p.call({ action: "run", name: "exitr", args: ["--no-extensions", "-e", settleGate, "-e", shutdownGate, "-e", extPath], message: "SAY r-base" });
		await until(() => childPids(p.child.pid).length === 0);
		const rTree = (await p.call({ action: "tree", name: "exitr" })).text;
		const rAt = rTree.match(/^[*@] ([0-9a-f]+) assistant: r-base$/m)?.[1] ?? assert.fail(rTree);
		await p.call({ action: "switch", name: "exitr", model: "fake/fake-keep", message: "SAY r-drop" });
		await until(() => childPids(p.child.pid).length === 0);
		const rFrom = p.events.length;
		fs.writeFileSync(join(gateDir, "exitr.sarm"), "");
		fs.writeFileSync(join(gateDir, "exitr.xarm"), "");
		await p.call({ action: "switch", name: "exitr", model: "fake/fake-model", message: "SAY r-finishing", waitMs: 0 });
		await until(() => fs.existsSync(join(gateDir, "exitr.bready")));
		await p.call({ action: "rewind", name: "exitr", at: rAt, message: "SAY r-resumed" });
		fs.writeFileSync(join(gateDir, "exitr.brelease"), "");
		await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "exitr" && asMessage(e).details?.status === "settled", rFrom);
		await until(() => fs.existsSync(join(gateDir, "exitr.xready")));
		const frFrom = p.events.length;
		await p.say(`PAR ${JSON.stringify([
			["subagent", { action: "run", name: "exitrfork", description: ROLE, from: "exitr", message: "SAY r-fork-ok" }],
			["release_on_fork", { name: "exitr" }],
		])}`);
		const frEnds = p.events.slice(frFrom).filter((e) => e.type === "tool_execution_end");
		assert.ok(!frEnds.find((e) => e.toolCallId.endsWith("_0")).isError);
		assert.match(frEnds.find((e) => e.toolCallId.endsWith("_1")).result.content[0].text, /^exitr is forking; try again once that call returns$/);
		assert.match(await waitDone(p, "exitrfork", frFrom), /^\[settled\] subagent exitrfork /);
		assert.ok(requestsBy("exitrfork")[0].messages.some((m) => rawText(m).includes("SAY r-drop")), "fork did not see pre-rewind conversation");
		const rNotice = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-notice" && asMessage(e).details?.id === "exitr" && asMessage(e).content.includes("rewound to entry"), frFrom);
		const rResumed = await p.waitEvent((e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "exitr" && asMessage(e).content.includes("r-resumed"), p.events.indexOf(rNotice));
		await p.waitEvent((e) => e.type === "agent_settled", p.events.indexOf(rResumed));
		const rResumedReq = requestsBy("exitr").findLast((b) => b.messages.some((m) => rawText(m).includes("SAY r-resumed")));
		assert.ok(rResumedReq && !rResumedReq.messages.some((m) => rawText(m).includes("r-drop")));
		await until(() => childPids(p.child.pid).length === 0);
	} finally {
		fs.writeFileSync(release, "");
		for (const name of ["fbsrc", "lnchsrc", "exitq", "exitr"]) {
			for (const ext of ["srelease", "brelease", "xrelease"]) fs.writeFileSync(join(gateDir, `${name}.${ext}`), "");
		}
		fs.writeFileSync(join(gateDir, "cmp.release"), "");
		await p.close();
	}
});

await step("safe-point controls suppress boundary compaction drafts and unwanted continue at turn_end and agent_before_settle", async () => {
	const gateDir = join(WORK_DIR, "t4-boundary-gates");
	fs.mkdirSync(gateDir, { recursive: true });
	const boundaryExt = join(gateDir, "t4-boundary-compaction.ts");
	fs.writeFileSync(
		boundaryExt,
		`import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
	pi.on("turn_end", (event, ctx) => {
		if (ctx.signal?.aborted || !event.toolResults.length) return;
		const id = ctx.sessionManager.getSessionId();
		const arm = join(${JSON.stringify(gateDir)}, \`\${id}.tarm\`);
		if (!existsSync(arm)) return;
		unlinkSync(arm);
		return {
			entries: [
				...event.entries,
				{ type: "custom_message", customType: "boundary-note", content: "boundary note", display: false },
				{ type: "compaction", summary: "boundary summary", firstKeptEntryId: ctx.sessionManager.getLeafId() },
			],
			continue: true,
		};
	});
	pi.on("agent_before_settle", (event, ctx) => {
		if (event.outcome !== "completed" || ctx.signal?.aborted) return;
		const id = ctx.sessionManager.getSessionId();
		const arm = join(${JSON.stringify(gateDir)}, \`\${id}.barm\`);
		if (!existsSync(arm)) return;
		unlinkSync(arm);
		return {
			entries: [
				...event.entries,
				{ type: "custom_message", customType: "boundary-note", content: "boundary note", display: false },
				{ type: "compaction", summary: "boundary summary", firstKeptEntryId: ctx.sessionManager.getLeafId() },
			],
			continue: true,
		};
	});
}
`,
	);
	const settleGate = join(gateDir, "t4-settle-gate.ts");
	fs.writeFileSync(
		settleGate,
		`import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
	pi.on("agent_before_settle", async (event, ctx) => {
		if (event.outcome !== "completed") return;
		const id = ctx.sessionManager.getSessionId();
		const arm = join(${JSON.stringify(gateDir)}, \`\${id}.sarm\`);
		if (!existsSync(arm)) return;
		unlinkSync(arm);
		writeFileSync(join(${JSON.stringify(gateDir)}, \`\${id}.sready\`), "");
		while (!existsSync(join(${JSON.stringify(gateDir)}, \`\${id}.srelease\`))) await new Promise((done) => setTimeout(done, 20));
	});
}
`,
	);
	const extPath = fileURLToPath(new URL("..", import.meta.url));
	const p = startParent(["--session-dir", join(WORK_DIR, "t4-boundary-sessions")]);
	current = p;
	const q = (f) => "'" + f.replaceAll("\\", "/").replaceAll("'", "'\\''") + "'";
	const sessionLines = async (id) => {
		const dir = join((await p.request({ type: "get_state" })).data.sessionFile.replace(/\.jsonl$/, ""), "subagents", id);
		return fs
			.readdirSync(dir)
			.filter((file) => file.endsWith(".jsonl"))
			.flatMap((file) => fs.readFileSync(join(dir, file), "utf8").split("\n"));
	};
	const countCompactions = async (id) => (await sessionLines(id)).filter((line) => line.includes('"type":"compaction"')).length;
	const hasBoundaryNote = async (id) => (await sessionLines(id)).some((line) => line.includes('"customType":"boundary-note"'));
	const runTurnEndTest = async (name, args, instructions, afterMsg, expectBoundaryRun) => {
		const ready = join(gateDir, `${name}.ready`);
		const release = join(gateDir, `${name}.release`);
		const from = p.events.length;
		await p.call({
			action: "run",
			name,
			model: "fake/fake-keep",
			args,
			message: `BASH : > ${q(ready)}; while [ ! -f ${q(release)} ]; do sleep 0.05; done`,
			waitMs: 0,
		});
		await until(() => fs.existsSync(ready));
		fs.writeFileSync(join(gateDir, `${name}.tarm`), "");
		await p.call({ action: "compact", name, instructions, message: `SAY ${afterMsg}` });
		fs.writeFileSync(release, "");
		const done = await waitDone(p, name, from);
		assert.match(done, new RegExp(`^\\[settled\\] subagent ${name} [^\\n]* · compacted [\\d.]+K?→[\\d.]+K? \\(manual\\)\\n\\n${afterMsg}$`));
		assert.equal(requestsBy(name).length, 2);
		assert.equal(fs.existsSync(join(gateDir, `${name}.tarm`)), !expectBoundaryRun);
		assert.equal(await hasBoundaryNote(name), expectBoundaryRun);
		const seen = requestsBy(name).at(-1).messages.map(rawText).join("\n");
		assert.ok(seen.includes(`fixed summary: ${instructions}`), seen);
		assert.ok(!seen.includes("boundary summary"), seen);
		assert.equal(await countCompactions(name), 1);
		await until(() => childPids(p.child.pid).length === 0);
	};
	try {
		// 1. Boundary-compaction extension loaded BEFORE pi-subagent-rpc-extension at turn_end + queued compact(instructions).
		await runTurnEndTest("bturn1", ["--no-extensions", "-e", boundaryExt, "-e", compactor, "-e", extPath], "keep turn boundary", "after-turn-1", true);

		// 2. Symmetric reverse load order at turn_end: pi-subagent-rpc-extension loaded BEFORE boundary-compaction extension.
		await runTurnEndTest("bturn2", ["--no-extensions", "-e", extPath, "-e", boundaryExt, "-e", compactor], "keep reverse turn", "after-turn-2", false);

		// 3. agent_before_settle with boundary-compaction extension BEFORE pi-subagent-rpc-extension + unread DM (stop: true).
		const dmFrom = p.events.length;
		fs.writeFileSync(join(gateDir, "bsetdm.sarm"), "");
		await p.call({
			action: "run",
			name: "bsetdm",
			model: "fake/fake-keep",
			args: ["--no-extensions", "-e", settleGate, "-e", boundaryExt, "-e", compactor, "-e", extPath],
			message: "SAY settle-dm-first",
			waitMs: 0,
		});
		await until(() => fs.existsSync(join(gateDir, "bsetdm.sready")));
		fs.writeFileSync(join(gateDir, "bsetdm.barm"), "");
		await p.call({ action: "compact", name: "bsetdm", instructions: "keep settle dm", message: "SAY after-settle-dm" });
		await p.call({ action: "send", to: "bsetdm", body: "SAY dm-along-settle" }, "team");
		fs.writeFileSync(join(gateDir, "bsetdm.srelease"), "");
		const dmDone = await waitDone(p, "bsetdm", dmFrom);
		assert.match(dmDone, /^\[settled\] subagent bsetdm [^\n]* · compacted [\d.]+K?→[\d.]+K? \(manual\)\n\nafter-settle-dm$/);
		assert.equal(requestsBy("bsetdm").length, 2);
		assert.ok(!fs.existsSync(join(gateDir, "bsetdm.barm")));
		assert.ok(await hasBoundaryNote("bsetdm"));
		const dmSeen = requestsBy("bsetdm").at(-1).messages.map(rawText).join("\n");
		assert.ok(dmSeen.includes("fixed summary: keep settle dm") && dmSeen.includes("SAY dm-along-settle"), dmSeen);
		assert.ok(!dmSeen.includes("boundary summary"), dmSeen);
		assert.equal(await countCompactions("bsetdm"), 1);
		await until(() => childPids(p.child.pid).length === 0);

		// 4a. agent_before_settle with boundary-compaction extension BEFORE pi-subagent-rpc-extension + empty inbox (suppressBoundary: true, wake: true).
		const ewFrom = p.events.length;
		fs.writeFileSync(join(gateDir, "bsetwake.sarm"), "");
		await p.call({
			action: "run",
			name: "bsetwake",
			model: "fake/fake-keep",
			args: ["--no-extensions", "-e", settleGate, "-e", boundaryExt, "-e", compactor, "-e", extPath],
			message: "SAY empty-wake-first",
			waitMs: 0,
		});
		await until(() => fs.existsSync(join(gateDir, "bsetwake.sready")));
		fs.writeFileSync(join(gateDir, "bsetwake.barm"), "");
		await p.call({ action: "compact", name: "bsetwake", instructions: "keep empty wake", message: "SAY after-empty-wake" });
		fs.writeFileSync(join(gateDir, "bsetwake.srelease"), "");
		const ewSettled = await p.waitEvent(
			(e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "bsetwake" && asMessage(e).details?.status === "settled",
			ewFrom,
		);
		assert.match(trimmed(asMessage(ewSettled)).content, /^\[settled\] subagent bsetwake [^\n]* · 1 turns [^\n]*\n\nempty-wake-first$/);
		const ewResumed = await p.waitEvent(
			(e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "bsetwake" && asMessage(e).content.includes("after-empty-wake"),
			p.events.indexOf(ewSettled) + 1,
		);
		assert.match(trimmed(asMessage(ewResumed)).content, /^\[settled\] subagent bsetwake [^\n]* · compacted [\d.]+K?→[\d.]+K? \(manual\)\n\nafter-empty-wake$/);
		await p.waitEvent((e) => e.type === "agent_settled", p.events.indexOf(ewResumed));
		assert.equal(requestsBy("bsetwake").length, 2);
		assert.ok(!fs.existsSync(join(gateDir, "bsetwake.barm")));
		assert.ok(await hasBoundaryNote("bsetwake"));
		const ewSeen = requestsBy("bsetwake").at(-1).messages.map(rawText).join("\n");
		assert.ok(ewSeen.includes("fixed summary: keep empty wake"), ewSeen);
		assert.ok(!ewSeen.includes("boundary summary"), ewSeen);
		assert.equal(await countCompactions("bsetwake"), 1);
		await until(() => childPids(p.child.pid).length === 0);

		// 4b. agent_before_settle with boundary-compaction extension BEFORE pi-subagent-rpc-extension + empty inbox (suppressBoundary: true, wake: false).
		const wfFrom = p.events.length;
		fs.writeFileSync(join(gateDir, "bsetkeep.sarm"), "");
		await p.call({
			action: "run",
			name: "bsetkeep",
			model: "fake/fake-keep",
			args: ["--no-extensions", "-e", settleGate, "-e", boundaryExt, "-e", compactor, "-e", extPath],
			message: "SAY empty-keep-first",
			waitMs: 0,
		});
		await until(() => fs.existsSync(join(gateDir, "bsetkeep.sready")));
		fs.writeFileSync(join(gateDir, "bsetkeep.barm"), "");
		await p.call({ action: "compact", name: "bsetkeep", instructions: "keep wake false", message: "SAY kept-at-settle", wake: false });
		fs.writeFileSync(join(gateDir, "bsetkeep.srelease"), "");
		const wfSettled = await p.waitEvent(
			(e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "bsetkeep" && asMessage(e).details?.status === "settled",
			wfFrom,
		);
		assert.match(trimmed(asMessage(wfSettled)).content, /^\[settled\] subagent bsetkeep [^\n]* · 1 turns [^\n]*\n\nempty-keep-first$/);
		const wfCompacted = await p.waitEvent(
			(e) => asMessage(e)?.customType === "subagent-result" && asMessage(e).details?.id === "bsetkeep" && asMessage(e).details?.status === "compacted",
			p.events.indexOf(wfSettled) + 1,
		);
		assert.match(trimmed(asMessage(wfCompacted)).content, /^\[compacted\] subagent bsetkeep [^\n]* \(manual\)\n\nYour message waits in its context for its next run\.$/);
		await until(() => childPids(p.child.pid).length === 0);
		assert.equal(requestsBy("bsetkeep").length, 1, "wake: false auto-woke after settle");
		assert.ok(!fs.existsSync(join(gateDir, "bsetkeep.barm")));
		assert.ok(await hasBoundaryNote("bsetkeep"));
		assert.equal(await countCompactions("bsetkeep"), 1);
		const wfWakeFrom = p.events.length;
		await p.call({ action: "send", to: "bsetkeep", body: "SAY after-wake-false" }, "team");
		assert.match(await waitDone(p, "bsetkeep", wfWakeFrom), /after-wake-false$/);
		assert.equal(requestsBy("bsetkeep").length, 2);
		const wfSeen = requestsBy("bsetkeep").at(-1).messages.map(rawText).join("\n");
		assert.ok(wfSeen.includes("fixed summary: keep wake false") && wfSeen.includes("SAY kept-at-settle"), wfSeen);
		assert.ok(!wfSeen.includes("boundary summary"), wfSeen);
		await until(() => childPids(p.child.pid).length === 0);
	} finally {
		for (const name of ["bturn1", "bturn2", "bsetdm", "bsetwake", "bsetkeep"]) {
			for (const ext of ["release", "srelease"]) fs.writeFileSync(join(gateDir, `${name}.${ext}`), "");
		}
		await p.close();
	}
});

console.log(failed ? `\n${failed} FAILED` : "\nALL PASSED");
process.exit(failed ? 1 : 0);
