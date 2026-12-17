// Offline replay of offload policies on recorded coding runs (no model calls).
//
// Feeds each recorded trajectory's messages through applyOffload, as pi does before every model call, under one
// or more policies. At each of a policy's cuts it records what the rendered context holds, then looks at the reads
// the agent actually made until that policy's next cut and measures
//   visible: share of re-read tokens (lines read before the cut) that were still in context verbatim at the cut,
//            from a read not overlapped by a later edit, i.e. reads the context would have made unnecessary.
// It also reports the number of cuts and what the context is made of right after a cut.
//
//   node scripts/swe/offload-replay.ts [results/swe-evo-off32]

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyOffload, charsOf, DEFAULT_OFFLOAD, emptyState, type OffloadConfig } from "../../extensions/memory/offload.ts";
import { type Touch, touchesFromTool } from "../../extensions/memory/workingset.ts";

const dir = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "results/swe-evo-off32";
const base: OffloadConfig = { ...DEFAULT_OFFLOAD, high: 32_000, low: 16_000, recent: 6_400, recallHint: false };
const sweep = process.argv.includes("--sweep");
const policies: Record<string, OffloadConfig> = sweep ? {
	"stub 48/24": { ...base, high: 48_000, low: 24_000, recent: 9_600 },
	"outline 48/24": { ...base, high: 48_000, low: 24_000, middle: "outline", outlineBudget: 1_500 },
	"stub 64/32": { ...base, high: 64_000, low: 32_000, recent: 12_800 },
	"outline 64/32": { ...base, high: 64_000, low: 32_000, middle: "outline", outlineBudget: 1_500 },
	"outline 64/48": { ...base, high: 64_000, low: 48_000, middle: "outline", outlineBudget: 1_500 },
} : {
	"stub (as run)": base,
	"outline 1.5k": { ...base, middle: "outline", outlineBudget: 1_500 },
	"outline 2.5k": { ...base, middle: "outline", outlineBudget: 2_500 },
	"outline 4k": { ...base, middle: "outline", outlineBudget: 4_000 },
};

// Sizes of what a cut leaves are in characters, the unit the harness compares (pi's estimate is characters / 4).
const tok = (m: any) => charsOf(m);
const stubbed = (m: any) => JSON.stringify(m?.content ?? "").includes("[offloaded to memory");

interface Rec { msgs: any[]; calls: number[]; touchOf: Map<string, Touch[]>; reads: { t: number; file: string; start: number; end: number; tokens: number }[]; edits: Touch[] }

function load(id: string): Rec | undefined {
	const f = join(dir, "work", id, "trajectory.jsonl");
	if (!existsSync(f)) return;
	const rec: Rec = { msgs: [], calls: [], touchOf: new Map(), reads: [], edits: [] };
	const starts = new Map<string, any>();
	let t = 0;
	for (const line of readFileSync(f, "utf8").split("\n")) {
		if (!line) continue;
		let e: any;
		try { e = JSON.parse(line); } catch { continue; }
		if (e.type === "tool_execution_start") starts.set(e.toolCallId, e);
		else if (e.type === "tool_execution_end") {
			const s = starts.get(e.toolCallId);
			if (!s) continue;
			const ts = touchesFromTool(s.toolName, s.args, e.result, t);
			rec.touchOf.set(e.toolCallId, ts);
			if (s.toolName === "read" && ts.length) {
				const text = (e.result?.content ?? []).map((b: any) => b?.text ?? "").join("\n");
				rec.reads.push({ ...ts[0], tokens: text.length / 4 });
			}
			for (const x of ts) if (x.kind === "edit") rec.edits.push(x);
			t++;
		} else if (e.type === "message_end" && e.message?.role !== "system") {
			// model call happens before each assistant message, with the messages so far and the tool count so far
			if (e.message.role === "assistant") rec.calls.push(rec.msgs.length * 1e6 + t);
			rec.msgs.push(e.message);
		}
	}
	return rec;
}

const recs = readdirSync(join(dir, "work")).map(load).filter((x): x is Rec => !!x);

for (const [name, cfg] of Object.entries(policies)) {
	let cuts = 0, reread = 0, visible = 0, after = 0, recentTok = 0, markerTok = 0, stubTok = 0;
	for (const rec of recs) {
		let state = emptyState();
		const cutsAt: { t: number; vis: Map<string, { start: number; end: number; t: number }[]> }[] = [];
		for (const c of rec.calls) {
			const n = Math.floor(c / 1e6), t = c % 1e6;
			const r = applyOffload(rec.msgs.slice(0, n), state, cfg);
			state = r.state;
			if (!r.cut) continue;
			cuts++;
			after += r.tokens;
			const vis = new Map<string, { start: number; end: number; t: number }[]>();
			for (const m of r.messages) {
				if (stubbed(m)) stubTok += tok(m);
				if (m.role !== "toolResult" || stubbed(m)) continue;
				for (const x of rec.touchOf.get(m.toolCallId) ?? []) {
					if (x.kind !== "read") continue;
					const l = vis.get(x.file) ?? [];
					l.push({ start: x.start, end: x.end, t: x.t });
					vis.set(x.file, l);
				}
			}
			if (r.messages[1]?.role === "user" && r.messages[0]?.role === "user") markerTok += tok(r.messages[1]);
			const lastStub = r.messages.findLastIndex(stubbed);
			const firstKept = Math.max(lastStub + 1, r.messages[1]?.role === "user" && r.messages[0]?.role === "user" ? 2 : 0);
			recentTok += r.messages.slice(firstKept).reduce((a: number, m: any) => a + tok(m), 0);
			cutsAt.push({ t, vis });
		}
		cutsAt.forEach((c, i) => {
			const next = cutsAt[i + 1]?.t ?? Infinity;
			for (const rd of rec.reads) {
				if (rd.t < c.t || rd.t >= next) continue;
				const seenBefore = rec.reads.some((p) => p.t < c.t && p.file === rd.file && p.end >= rd.start && p.start <= rd.end);
				if (!seenBefore) continue;
				const n = rd.end - rd.start + 1;
				reread += rd.tokens;
				let cov = 0;
				for (let l = rd.start; l <= rd.end; l++) {
					const ok = (c.vis.get(rd.file) ?? []).some(
						(v) => v.start <= l && l <= v.end && !rec.edits.some((e) => e.file === rd.file && e.t > v.t && e.t < rd.t && e.start <= l && l <= e.end),
					);
					if (ok) cov++;
				}
				visible += (rd.tokens * cov) / n;
			}
		});
	}
	console.log(
		`${name.padEnd(14)} cuts ${String(cuts).padStart(4)}  after-cut avg ${Math.round(after / cuts)} (pi estimate); chars: verbatim tail ${Math.round(recentTok / cuts)}, marker ${Math.round(markerTok / cuts)}, stubs ${Math.round(stubTok / cuts)}  | re-read ${Math.round(reread / 1000)}k (estimate), visible at cut ${((visible / reread) * 100).toFixed(1)}%`,
	);
}
