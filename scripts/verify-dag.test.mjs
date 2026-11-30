#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { verify } from "./verify-dag.mjs";

const modules = [
	"wire", "session-scan", "schemas", "rpc", "agent-state", "team-log", "session-ops",
	"footer", "delivery", "team-service", "runner", "child", "commands", "subagent", "index",
];
const base = Object.fromEntries(modules.map((name) => ["src/" + name + ".ts", "export {};\n"]));
base["src/wire.ts"] = "export interface Data { value: string }\nexport const value = 1;\nexport class Counter {}\n";
base["src/rpc.ts"] = "export function startRun() {}\n";
base["src/index.ts"] = "export default function setup() {}\n";
const config = {
	compilerOptions: {
		target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true,
		skipLibCheck: true, allowImportingTsExtensions: true, noEmit: true,
	},
	include: ["src/**/*.ts"],
};
let count = 0;
function check(name, changed, expected = [], configs = {}) {
	const root = mkdtempSync(join(tmpdir(), "subagent-dag-"));
	try {
		const files = { ...base, "tsconfig.json": JSON.stringify(config), ...changed, ...configs };
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(dirname(join(root, path)), { recursive: true });
			writeFileSync(join(root, path), text);
		}
		const { errors } = verify(root);
		if (!expected.length) assert.deepEqual(errors, [], name);
		else for (const pattern of expected) assert.match(errors.join("\n"), pattern, name);
		count++;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

check("normal TypeScript syntax, URLs, comments and type erasure", {
	"src/session-scan.ts": 'import /* module */ { value } from "./wire.ts";\nexport const url = "https://example.test"; export const copy = value;\n',
	"src/schemas.ts": 'const note = "import { value } from \\"./index.ts\\"";\nexport { note };\n/* import "./index.ts"; */\n',
	"src/agent-state.ts": 'import type { Data } from "./wire.ts";\nexport type Item = Data;\nexport type Kind = import("./wire.ts").Data;\n',
	"src/runner.ts": 'export async function load() { await import("./wire.ts"); await using resource = { [Symbol.asyncDispose]: async () => {} }; }\n',
	"src/team-service.ts": 'const service = { require(message: string) { return message; } };\nfunction require(message: string) { return message; }\nexport const result = service.require("normal message") + require("another message");\n',
	"src/commands.ts": 'export { value } from "./wire.ts";\n',
});
for (const [name, text] of [
	["600 LF lines", "export {};\n".repeat(600)],
	["600 lines without final newline", "export {};\n".repeat(599) + "export {};"],
	["600 CRLF lines", "export {};\r\n".repeat(600)],
]) check(name, { "src/team-log.ts": text });
check("line count above the contract", { "src/team-log.ts": "export {};\n".repeat(601) }, [/601 LOC/]);

check("all literal module forms contribute strict edges", {
	"src/wire.ts": 'const url = "https://example.test"; import "./session-scan.ts";\nexport { url };\n',
	"src/session-scan.ts": 'export /* module */ { startRun } from "./rpc.ts";\n',
	"src/schemas.ts": 'export type Entry = import("./agent-state.ts").Entry;\n',
	"src/agent-state.ts": 'export interface Entry {}\n',
	"src/footer.ts": 'export async function load() { return import("./runner.ts"); }\n',
	"src/delivery.ts": 'export const loaded = require("./commands.ts");\n',
	"src/team-service.ts": 'import loaded = require("./runner.ts");\nexport { loaded };\n',
	"src/runner.ts": 'import { createRequire } from "node:module";\nconst load = createRequire("/tmp/example.cjs");\nexport const loaded = load("./commands.ts");\n',
	"src/child.ts": 'export const loaded = module.require("./commands.ts");\n',
}, [
	/src\/wire.ts:\d+: Layer violation/,
	/src\/session-scan.ts:\d+: Layer violation/,
	/src\/schemas.ts:\d+: Layer violation/,
	/src\/footer.ts:\d+: Layer violation/,
	/src\/delivery.ts:\d+: Layer violation/,
	/src\/team-service.ts:\d+: Layer violation/,
	/src\/runner.ts:\d+: Layer violation/,
	/src\/child.ts:\d+: Layer violation/,
]);
check("computed module names and extension omissions are rejected", {
	"src/session-scan.ts": 'const target = "./wire.ts"; export const loaded = import(target);\n',
	"src/schemas.ts": 'export { value } from "./wire";\n',
}, [/module loading requires a static string literal/, /must end with explicit \.ts extension/]);
check("nested source modules must be mapped", { "src/nested/helper.ts": "export {};\n" }, [/Unmapped module in src\/: src\/nested\/helper.ts/]);

check("type-only imports and re-exports are explicit", {
	"src/session-scan.ts": 'import { Data } from "./wire.ts";\nexport const data: Data = { value: "ok" };\n',
	"src/schemas.ts": 'import { Counter } from "./wire.ts";\nexport type Count = Counter;\n',
	"src/agent-state.ts": 'import * as wire from "./wire.ts";\nexport type Number = typeof wire.value;\n',
	"src/team-log.ts": 'export { Data } from "./wire.ts";\n',
}, [
	/type-only import "Data"/,
	/type-only import "Counter"/,
	/type-only import "wire"/,
	/type-only re-export requires explicit export type/,
]);
check("erasure does not mistake unused or shadowed values for types", {
	"src/session-scan.ts": 'import { value } from "./wire.ts";\nexport function copy(value: string) { return value; }\n',
	"src/schemas.ts": 'import { value } from "./wire.ts";\nexport { value };\n',
});
check("inherited paths and JSONC", {}, [/including inherited aliases/], {
	"tsconfig.json": '{\n // normal JSONC config\n "extends": "./base.json", "include": ["src/**/*.ts"]\n}\n',
	"base.json": JSON.stringify({ ...config, compilerOptions: { ...config.compilerOptions, paths: { "@/*": ["./src/*"] } } }),
});
check("package-less NodeNext runtime syntax", {
	"src/session-scan.ts": "export const url = import.meta.url;\n",
	"src/schemas.ts": "export const ready = (await Promise.resolve(1));\n",
	"src/team-log.ts": "for await (const item of []) { void item; }\nexport {};\n",
	"src/session-ops.ts": "await using resource = { [Symbol.asyncDispose]: async () => {} };\nexport {};\n",
}, [/import\.meta is incompatible/, /src\/schemas.ts:\d+: top-level await/, /src\/team-log.ts:\d+: top-level await/, /src\/session-ops.ts:\d+: top-level await/]);
check("external dependencies must resolve", {
	"src/session-scan.ts": 'import type { Data } from "missing-normal-dependency";\nexport type Item = Data;\n',
}, [/Cannot find module 'missing-normal-dependency'/]);
check("required exports survive type erasure", {
	"src/rpc.ts": "export type startRun = () => void;\n",
	"src/index.ts": "export {};\n",
}, [/src\/rpc.ts missing runtime export: startRun/, /src\/index.ts missing runtime export: default/]);
check("required runtime exports remain callable", {
	"src/rpc.ts": "export const startRun = 1;\n",
	"src/index.ts": "export default 1;\n",
}, [/src\/rpc.ts export startRun must be callable/, /src\/index.ts export default must be callable/]);
console.log("DAG verifier self-check passed: " + count + " normal syntax and architecture cases.");
