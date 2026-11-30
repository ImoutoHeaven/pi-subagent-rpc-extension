#!/usr/bin/env node
/**
 * Zero-dependency static DAG, layer monotonicity, module-loading hygiene, and size gate
 * for pi-subagent-rpc-extension.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";

const MAX_LOC = 600;
const LAYERS = new Map([
	["src/wire.ts", 0],
	["src/session-scan.ts", 1],
	["src/schemas.ts", 1],
	["src/rpc.ts", 1],
	["src/agent-state.ts", 2],
	["src/team-log.ts", 2],
	["src/session-ops.ts", 2],
	["src/footer.ts", 3],
	["src/delivery.ts", 3],
	["src/team-service.ts", 3],
	["src/runner.ts", 4],
	["src/child.ts", 4],
	["src/commands.ts", 5],
	["src/subagent.ts", 6],
	["src/index.ts", 7],
]);

const root = resolve(dirname(process.argv[1]), "..");
const srcDir = join(root, "src");
const errors = [];

function walkTs(dir) {
	const out = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) out.push(...walkTs(full));
		else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
	}
	return out.sort();
}

function stripComments(source) {
	return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

const tsconfig = JSON.parse(readFileSync(join(root, "tsconfig.json"), "utf8"));
if (tsconfig.compilerOptions?.paths && Object.keys(tsconfig.compilerOptions.paths).length > 0) {
	errors.push("tsconfig.json must not define compilerOptions.paths aliases");
}

const files = walkTs(srcDir).map((abs) => normalize(relative(root, abs)).replaceAll("\\", "/"));

for (const file of files) {
	if (!LAYERS.has(file)) errors.push(`Unregistered module in src/: ${file}`);
}
for (const expected of LAYERS.keys()) {
	if (!files.includes(expected)) errors.push(`Missing expected module: ${expected}`);
}

const graph = new Map();
const importRe = /(?:import|export)\s+(?:type\s+)?(?:[^"'()]*?\s+from\s+)?["']([^"']+)["']/g;

for (const file of files) {
	const full = join(root, file);
	const text = readFileSync(full, "utf8");
	const lines = text.split("\n").length;
	if (lines > MAX_LOC) errors.push(`${file}: ${lines} LOC exceeds limit ${MAX_LOC}`);

	const cleaned = stripComments(text);
	if (/\bimport\.meta\b/.test(cleaned)) {
		errors.push(`${file}: forbidden import.meta (breaks NodeNext tsc without package.json)`);
	}
	if (/^await\b/m.test(cleaned)) {
		errors.push(`${file}: forbidden top-level await (breaks NodeNext tsc without package.json)`);
	}

	const edges = [];
	graph.set(file, edges);

	for (const match of cleaned.matchAll(importRe)) {
		const spec = match[1];
		if (spec.startsWith("@/") || spec.startsWith("~/")) {
			errors.push(`${file}: forbidden path alias import "${spec}"`);
			continue;
		}
		if (!spec.startsWith(".")) continue;
		if (!spec.endsWith(".ts")) {
			errors.push(`${file}: relative import "${spec}" must end with .ts`);
			continue;
		}
		const target = normalize(relative(root, resolve(dirname(full), spec))).replaceAll("\\", "/");
		edges.push(target);
		if (!LAYERS.has(target)) {
			errors.push(`${file}: imports unknown internal module "${target}"`);
			continue;
		}
		const fromLayer = LAYERS.get(file);
		const toLayer = LAYERS.get(target);
		if (!(fromLayer > toLayer)) {
			errors.push(`Layer violation: ${file} (L${fromLayer}) -> ${target} (L${toLayer}); requires layer(A) > layer(B)`);
		}
	}
}

// Cycle detection via 3-color DFS
const state = new Map();
const visit = (node, trail) => {
	const current = state.get(node) ?? 0;
	if (current === 1) {
		errors.push(`Cycle detected: ${[...trail, node].join(" -> ")}`);
		return;
	}
	if (current === 2) return;
	state.set(node, 1);
	for (const next of graph.get(node) ?? []) visit(next, [...trail, node]);
	state.set(node, 2);
};
for (const file of files) visit(file, []);

// Required public exports
const rpcText = readFileSync(join(root, "src/rpc.ts"), "utf8");
if (!/\bexport\s+function\s+startRun\b/.test(rpcText)) {
	errors.push("src/rpc.ts: must preserve 'export function startRun'");
}
const indexText = readFileSync(join(root, "src/index.ts"), "utf8");
if (!/\bexport\s+default\s+function\b/.test(indexText)) {
	errors.push("src/index.ts: must preserve default export function");
}

if (errors.length) {
	console.error("DAG verification failed:");
	for (const error of errors) console.error(`  - ${error}`);
	process.exit(1);
}

console.log(`verify-dag ok: ${files.length} modules, 0 cycles, strict layer monotonicity, all <= ${MAX_LOC} LOC`);
