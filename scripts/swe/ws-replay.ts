// Offline replay of working-set prediction (extensions/memory/workingset.ts) on recorded offload runs.
//
// For each real cut in each trajectory: select the working set from the touches before the cut, then look at the
// reads the agent made between that cut and the next one (or the end) and measure
//   coverage: share of those read tokens whose lines the block already held,
//   reread coverage: the same, only for reads of lines the agent had seen before the cut,
//   use: share of the block's tokens that were read again before the next cut (the rest was carried for nothing).
// No model calls; reads trajectories only.
//
//   node scripts/swe/ws-replay.ts [results/swe-evo-off32] [--grid]

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { coveredLines, DEFAULT_WORKING_SET, normPath, selectWorkingSet, type Touch, touchesFromTool, type WorkingSetConfig } from "../../extensions/memory/workingset.ts";

const dir = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "results/swe-evo-off32";
const grid = process.argv.includes("--grid");

interface Read { t: number; file: string; start: number; end: number; tokens: number }
interface Trace { id: string; touches: Touch[]; reads: Read[]; cuts: number[]; tpl: Map<string, number>; calls: number }

function load(id: string): Trace | undefined {
	const f = join(dir, "work", id, "trajectory.jsonl");
	if (!existsSync(f)) return;
	const starts = new Map<string, any>();
	const tr: Trace = { id, touches: [], reads: [], cuts: [], tpl: new Map(), calls: 0 };
	const chars = new Map<string, [number, number]>();
	let cuts = 0;
	for (const line of readFileSync(f, "utf8").split("\n")) {
		if (!line) continue;
		let e: any;
		try { e = JSON.parse(line); } catch { continue; }
		if (e.type === "entry_appended" && e.entry?.customType === "memory-offload" && (e.entry.data?.cuts ?? 0) > cuts) {
			cuts = e.entry.data.cuts;
			tr.cuts.push(tr.calls);
		} else if (e.type === "tool_execution_start") starts.set(e.toolCallId, e);
		else if (e.type === "tool_execution_end") {
			const s = starts.get(e.toolCallId);
			if (!s) continue;
			const t = tr.calls++;
			const ts = touchesFromTool(s.toolName, s.args, e.result, t);
			tr.touches.push(...ts);
			if (s.toolName === "read" && ts.length) {
				const text = (e.result?.content ?? []).map((b: any) => b?.text ?? "").join("\n");
				const r = ts[0];
				tr.reads.push({ t, file: r.file, start: r.start, end: r.end, tokens: text.length / 4 });
				const c = chars.get(r.file) ?? [0, 0];
				chars.set(r.file, [c[0] + text.length, c[1] + (r.end - r.start + 1)]);
			}
		}
	}
	for (const [file, [c, l]] of chars) tr.tpl.set(normPath(file), Math.max(2, c / 4 / Math.max(1, l)));
	return tr;
}

const ids = readdirSync(join(dir, "work"));
const traces = ids.map(load).filter((x): x is Trace => !!x && x.cuts.length > 0);

function evaluate(cfg: WorkingSetConfig, skipRecent = 0) {
	let readTok = 0, covTok = 0, rereadTok = 0, rereadCov = 0, blockTok = 0, usedTok = 0, cuts = 0;
	for (const tr of traces) {
		const tpl = (f: string) => tr.tpl.get(f) ?? 10;
		tr.cuts.forEach((c, i) => {
			const next = tr.cuts[i + 1] ?? Infinity;
			const ws = selectWorkingSet(tr.touches.filter((x) => x.t < c - skipRecent), c, cfg, tpl);
			cuts++;
			blockTok += ws.tokens;
			const seen = new Map<string, Set<number>>();
			for (const x of tr.touches) {
				if (x.t >= c) break;
				let s = seen.get(x.file);
				if (!s) seen.set(x.file, (s = new Set()));
				for (let l = x.start; l <= x.end; l++) s.add(l);
			}
			const used = new Map<string, Set<number>>();
			for (const r of tr.reads) {
				if (r.t < c || r.t >= next) continue;
				const n = r.end - r.start + 1;
				const cov = coveredLines(ws, r.file, r.start, r.end);
				readTok += r.tokens;
				covTok += (r.tokens * cov) / n;
				const s = seen.get(r.file);
				let before = 0;
				if (s) for (let l = r.start; l <= r.end; l++) if (s.has(l)) before++;
				rereadTok += (r.tokens * before) / n;
				rereadCov += (r.tokens * Math.min(before, cov)) / n;
				let u = used.get(r.file);
				if (!u) used.set(r.file, (u = new Set()));
				for (const reg of ws.regions) {
					if (reg.file !== r.file) continue;
					for (let l = Math.max(r.start, reg.start); l <= Math.min(r.end, reg.end); l++) u.add(l);
				}
			}
			for (const [f, u] of used) usedTok += u.size * tpl(f);
		});
	}
	return {
		cuts,
		readKtok: Math.round(readTok / 1000),
		rereadKtok: Math.round(rereadTok / 1000),
		coverage: +(covTok / readTok).toFixed(3),
		rereadCoverage: +(rereadCov / rereadTok).toFixed(3),
		blockKtokPerCut: +(blockTok / cuts / 1000).toFixed(1),
		use: +(usedTok / Math.max(1, blockTok)).toFixed(3),
	};
}

console.log(`${traces.length} trajectories with cuts, ${traces.reduce((a, t) => a + t.cuts.length, 0)} cuts`);
if (!grid) console.log(evaluate(DEFAULT_WORKING_SET));
else {
	const rows: any[] = [];
	const budgets = (process.argv.find((a) => a.startsWith("--budgets="))?.slice(10) ?? "8000,12000").split(",").map(Number);
	const halfLives = (process.argv.find((a) => a.startsWith("--half="))?.slice(7) ?? "160,1e9").split(",").map(Number);
	const skips = (process.argv.find((a) => a.startsWith("--skip="))?.slice(7) ?? "0,3,8").split(",").map(Number);
	const hits = (process.argv.find((a) => a.startsWith("--hit="))?.slice(6) ?? "0.3").split(",").map(Number);
	for (const budget of budgets)
		for (const halfLife of halfLives)
			for (const skip of skips)
				for (const hit of hits)
					rows.push({ budget, halfLife, skip, hit, ...evaluate({ ...DEFAULT_WORKING_SET, budget, halfLife, weights: { ...DEFAULT_WORKING_SET.weights, hit } }, skip) });
	console.table(rows);
}
