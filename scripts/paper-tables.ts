// Build the paper's results tables from graded run dirs: accuracy with Wilson 95% intervals, per-type
// accuracy, cost, tool calls, errors, and exact McNemar tests for the headline comparisons.
//
//   node scripts/paper-tables.ts > paper/results-tables.md

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const R = "results";

type Run = { dir: string; passed: Map<string, boolean>; types: Map<string, string>; summary: any };

function load(dir: string): Run | null {
	const g = join(R, dir, "grades");
	if (!existsSync(g)) return null;
	const passed = new Map<string, boolean>();
	const types = new Map<string, string>();
	for (const f of readdirSync(g).filter((f) => f.endsWith(".json"))) {
		const j = JSON.parse(readFileSync(join(g, f), "utf8"));
		passed.set(j.question_id, !!j.passed);
		types.set(j.question_id, j.question_type);
	}
	const sp = join(R, dir, "summary.json");
	const summary = existsSync(sp) ? JSON.parse(readFileSync(sp, "utf8")) : {};
	// Recompute cost, errors and tool calls from the per-question records: questions rerun after a failure
	// (results/*-fill) are copied into runs/ but not into summary.json.
	const rd = join(R, dir, "runs");
	if (existsSync(rd)) {
		const recs = readdirSync(rd).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(rd, f), "utf8")));
		if (recs.length && recs[0].totals) {
			summary.totals = { ...summary.totals, cost: recs.reduce((a, r) => a + (r.totals?.cost ?? 0), 0) };
			summary.errors = recs.filter((r) => r.error).length;
			const calls = recs.reduce((a, r) => a + (r.tool_calls?.length ?? 0), 0) / recs.length;
			if (summary.meanToolCalls != null) summary.meanToolCalls = calls;
			else if (summary.meanMemoryCalls != null) summary.meanMemoryCalls = calls;
			const lat = recs.map((r) => r.query_ms).filter((x) => typeof x === "number").sort((a, b) => a - b);
			if (lat.length) summary.medianQueryMs = lat[Math.floor(lat.length / 2)];
		}
	}
	return { dir, passed, types, summary };
}

function wilson(k: number, n: number): [number, number] {
	const z = 1.96, p = k / n, d = 1 + (z * z) / n;
	const c = (p + (z * z) / (2 * n)) / d;
	const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
	return [c - h, c + h];
}

function mcnemar(b: number, c: number): number {
	const n = b + c;
	if (n === 0) return 1;
	const k = Math.min(b, c);
	let logC = 0, tail = 0;
	for (let i = 0; i <= k; i++) {
		if (i > 0) logC += Math.log(n - i + 1) - Math.log(i);
		tail += Math.exp(logC - n * Math.LN2);
	}
	return Math.min(1, 2 * tail);
}

const pct = (x: number) => (100 * x).toFixed(1);
const score = (r: Run) => [...r.passed.values()].filter(Boolean).length;
const cost = (r: Run) => r.summary?.totals?.cost as number | undefined;
const calls = (r: Run) => (r.summary?.meanToolCalls ?? r.summary?.meanMemoryCalls) as number | undefined;

/** Arms: label → run dirs (repeats). */
function table(title: string, arms: [string, string[]][]) {
	console.log(`\n### ${title}\n`);
	console.log("| Arm | Runs | Score per run | Mean acc. (95% CI) | Cost/run (USD) | Tool calls/q | Median answer time (s) | Errors |");
	console.log("|---|---|---|---|---|---|---|---|");
	for (const [label, dirs] of arms) {
		const runs = dirs.map(load).filter((r): r is Run => !!r);
		if (!runs.length) { console.log(`| ${label} | 0 | missing | | | | | |`); continue; }
		const ms = runs.map((r) => r.summary?.medianQueryMs).filter((x): x is number => x != null);
		const n = runs[0].passed.size;
		const scores = runs.map(score);
		const k = scores.reduce((a, b) => a + b, 0);
		const N = n * runs.length;
		const [lo, hi] = wilson(k, N); // pooled over repeats: a lower bound on the true width
		const cs = runs.map(cost).filter((c): c is number => c != null);
		const tc = runs.map(calls).filter((c): c is number => c != null);
		const err = runs.map((r) => r.summary?.errors).filter((e) => e != null);
		console.log(`| ${label} | ${runs.length} | ${scores.join(", ")} / ${n} | ${pct(k / N)} (${pct(lo)}–${pct(hi)}) | ${cs.length ? (cs.reduce((a, b) => a + b, 0) / cs.length).toFixed(2) : ""} | ${tc.length ? (tc.reduce((a, b) => a + b, 0) / tc.length).toFixed(2) : ""} | ${ms.length ? (ms.reduce((a, b) => a + b, 0) / ms.length / 1000).toFixed(1) : ""} | ${err.join(", ")} |`);
	}
}

function byType(title: string, arms: [string, string[]][]) {
	const runs = arms.map(([l, d]) => [l, d.map(load).filter((r): r is Run => !!r)] as const);
	const types = [...new Set(runs.flatMap(([, rs]) => rs.flatMap((r) => [...r.types.values()])))].sort();
	console.log(`\n### ${title} (mean passed per run, by question type)\n`);
	console.log(`| Type | n | ${runs.map(([l]) => l).join(" | ")} |`);
	console.log(`|---|---|${runs.map(() => "---").join("|")}|`);
	for (const t of types) {
		const n = [...(runs[0][1][0]?.types.entries() ?? [])].filter(([, v]) => v === t).length;
		const cells = runs.map(([, rs]) => {
			const v = rs.map((r) => [...r.passed].filter(([id, p]) => p && r.types.get(id) === t).length);
			return v.length ? (v.reduce((a, b) => a + b, 0) / v.length).toFixed(1) : "";
		});
		console.log(`| ${t} | ${n} | ${cells.join(" | ")} |`);
	}
}

/** Pairwise McNemar between every run of A and every run of B on common questions. */
function tests(title: string, pairs: [string, string[], string, string[]][]) {
	console.log(`\n### ${title}\n`);
	console.log("| A | B | Run pair | A only | B only | p (exact McNemar) |");
	console.log("|---|---|---|---|---|---|");
	for (const [la, da, lb, db] of pairs) {
		for (const a of da.map(load)) for (const b of db.map(load)) {
			if (!a || !b) continue;
			let x = 0, y = 0;
			for (const [id, pa] of a.passed) {
				if (!b.passed.has(id)) continue;
				const pb = b.passed.get(id)!;
				if (pa && !pb) x++;
				if (!pa && pb) y++;
			}
			console.log(`| ${la} | ${lb} | ${a.dir} vs ${b.dir} | ${x} | ${y} | ${mcnemar(x, y).toFixed(3)} |`);
		}
	}
}

const S = {
	full: ["lmec-s-full-r1"],
	compact32: ["lmec-s-compact32-r1"],
	roll32: ["lmec-s-roll32-r1"],
	off16: ["lmec-s-off16-r1", "lmec-s-off16-r2"],
	off32: ["lmec-s-off32-r1", "lmec-s-off32-r2"],
	off64: ["lmec-s-off64-r1", "lmec-s-off64-r2"],
	off32nouser: ["lmec-s-off32-nouser-r1", "lmec-s-off32-nouser-r2"],
	off0: ["lmec-s-off0-r1", "lmec-s-off0-r2"],
	mix: ["lmec-s-off32-mix-r1"],
	mixall: ["lmec-s-off32-mixall-r1", "lmec-s-off32-mixall-r2"],
	maponly: ["lmec-s-off32-maponly-r1", "lmec-s-off32-maponly-r2"],
	sql2: ["msku-sql2-r1", "msku-sql2-r2", "msku-sql2-r3"],
};
const M = {
	off32: ["lmec-m-off32-r1", "lmec-m-off32-r2"],
	off32hint: ["lmec-m-off32hint-r1", "lmec-m-off32hint-r2"],
	sql3: ["lme-m-luna-sql3-r1", "lme-m-luna-sql3-r2"],
	sql2: ["lme-m-luna-sql2-r1", "lme-m-luna-sql2-r2"],
	base: ["lme-m-luna-base-r1", "lme-m-luna-base-r2"],
};
const SOL_S = {
	full: ["lmec-s-sol-full-r1"],
	roll32: ["lmec-s-sol-roll32-r1"],
	off32: ["lmec-s-sol-off32-r1", "lmec-s-sol-off32-r2"],
};
const SOL_M = {
	off32hint: ["lmec-m-sol-off32hint-r1"],
	sql3: ["lme-m-sol-sql3-r1"],
};
const HAIKU_S = {
	full: ["lmec-s-haiku-full-r1"],
	roll32: ["lmec-s-haiku-roll32-r1"],
	off32: ["lmec-s-haiku-off32-r1", "lmec-s-haiku-off32-r2"],
};
const P = {
	off32: ["lmec-s-pref-off32-r1", "lmec-s-pref-off32-r2"],
	off32hint: ["lmec-s-pref-off32hint-r1", "lmec-s-pref-off32hint-r2"],
};

console.log("# Results tables (generated by scripts/paper-tables.ts)\n");
console.log("Model: GPT-6 Luna via OpenRouter, high thinking, except the GPT-6.2 Sol and Claude Haiku 5.5 tables; judge GPT-4o (LongMemEval protocol). Errors (runaway replies, timeouts) count as failures. CIs are Wilson intervals pooled over repeat runs; they treat repeats as independent, so they understate the true width.");

table("Continuous LongMemEval-S, multi-session + knowledge-update (211 questions, development set)", [
	["Full context (no limit)", S.full],
	["pi default compaction, 32k", S.compact32],
	["Rolling fact-preserving summary, 32k", S.roll32],
	["Offload 16k", S.off16],
	["Offload 32k", S.off32],
	["Offload 64k", S.off64],
	["Offload 32k, marker without user messages", S.off32nouser],
	["Stage 1: retrieval-only agent (sql2, sessions)", S.sql2],
]);
table("Context as a per-call view: continuous LongMemEval-S dev (211)", [
	["Offload 32k (reference)", S.off32],
	["Near-zero window: cut to 1k at question time", S.off0],
	["Two workstreams in one store, search scoped to own stream", S.mix],
	["Two workstreams in one store, unscoped", S.mixall],
	["Parallel readers only (memory_map as the only recall tool)", S.maponly],
]);
byType("Per-call view arms", [["off32", S.off32], ["off0", S.off0], ["mix", S.mix], ["mixall", S.mixall], ["maponly", S.maponly]]);
byType("Continuous LongMemEval-S dev", [["full", S.full], ["compact32", S.compact32], ["roll32", S.roll32], ["off32", S.off32], ["sql2", S.sql2]]);
table("Continuous LongMemEval-S, single-session-preference (30 questions, development of the recall hint)", [
	["Offload 32k, no hint", P.off32],
	["Offload 32k, recall hint", P.off32hint],
]);
table("LongMemEval-M, all types (500 questions, held out)", [
	["Offload 32k, no hint", M.off32],
	["Offload 32k, recall hint", M.off32hint],
	["Stage 1: retrieval-only agent (sql3)", M.sql3],
	["Stage 1: sql2", M.sql2],
	["Stage 1: base tools", M.base],
]);
byType("LongMemEval-M held out", [["off32", M.off32], ["off32+hint", M.off32hint], ["sql3", M.sql3]]);
table("Second model: GPT-6.2 Sol, continuous LongMemEval-S dev (211)", [
	["Full context (no limit)", SOL_S.full],
	["Rolling fact-preserving summary, 32k (summaries by Luna)", SOL_S.roll32],
	["Offload 32k", SOL_S.off32],
]);
byType("Sol, continuous LongMemEval-S dev", [["full", SOL_S.full], ["roll32", SOL_S.roll32], ["off32", SOL_S.off32]]);
table("Second model: GPT-6.2 Sol, LongMemEval-M (500, held out)", [
	["Offload 32k, recall hint", SOL_M.off32hint],
	["Stage 1: retrieval-only agent (sql3)", SOL_M.sql3],
]);
byType("Sol, LongMemEval-M held out", [["off32+hint", SOL_M.off32hint], ["sql3", SOL_M.sql3]]);
table("Third model, second family: Claude Haiku 5.5, continuous LongMemEval-S dev (211)", [
	["Full context (no limit)", HAIKU_S.full],
	["Rolling fact-preserving summary, 32k (summaries by Luna)", HAIKU_S.roll32],
	["Offload 32k", HAIKU_S.off32],
]);
byType("Haiku, continuous LongMemEval-S dev", [["full", HAIKU_S.full], ["roll32", HAIKU_S.roll32], ["off32", HAIKU_S.off32]]);
tests("Significance tests", [
	["off32", S.off32, "full", S.full],
	["off32", S.off32, "roll32", S.roll32],
	["off32", S.off32, "compact32", S.compact32],
	["off0", S.off0, "off32", S.off32],
	["off0", S.off0, "full", S.full],
	["mixall", S.mixall, "off32", S.off32],
	["mix", S.mix, "off32", S.off32],
	["maponly", S.maponly, "off32", S.off32],
	["off32+hint (M)", M.off32hint, "sql3 (M)", M.sql3],
	["off32 (M)", M.off32, "sql3 (M)", M.sql3],
	["Sol off32", SOL_S.off32, "Sol full", SOL_S.full],
	["Sol off32", SOL_S.off32, "Sol roll32", SOL_S.roll32],
	["Sol full", SOL_S.full, "Sol roll32", SOL_S.roll32],
	["Sol off32+hint (M)", SOL_M.off32hint, "Sol sql3 (M)", SOL_M.sql3],
	["Sol off32", SOL_S.off32, "Luna off32", S.off32],
	["Sol full", SOL_S.full, "Luna full", S.full],
	["Haiku off32", HAIKU_S.off32, "Haiku full", HAIKU_S.full],
	["Haiku off32", HAIKU_S.off32, "Haiku roll32", HAIKU_S.roll32],
	["Haiku full", HAIKU_S.full, "Haiku roll32", HAIKU_S.roll32],
]);
