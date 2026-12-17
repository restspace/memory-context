// Cost sensitivity, paired cost test and wall-clock time for the paper (writes paper/cost-analysis.md).
// Every arm is repriced from its recorded tokens (uncached input, output, cache read, cache write) under several
// pricing structures, all scaled to Luna's base prices ($0.10 input, $0.50 output per Mtok), so only the
// cache terms change. Usage: node scripts/paper-cost.ts
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const R = (p: string) => join(ROOT, "results", p);

type Tok = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; modelCalls?: number };
const IN = 0.1, OUT = 0.5;
const SCHEMES: { key: string; label: string; read: number; write: number }[] = [
	{ key: "billed", label: "As billed: read 0.1x, write 1.25x (Luna via OpenRouter)", read: 0.1, write: 1.25 },
	{ key: "w2", label: "Long-lived cache: read 0.1x, write 2x", read: 0.1, write: 2 },
	{ key: "w1", label: "No write premium: read 0.1x, write 1x", read: 0.1, write: 1 },
	{ key: "r50", label: "Shallow discount: read 0.5x, write 1x", read: 0.5, write: 1 },
	{ key: "none", label: "No caching: every input token at 1x", read: 1, write: 1 },
];
const price = (t: Tok, s: (typeof SCHEMES)[number]) =>
	(t.input * IN + t.output * OUT + t.cacheRead * IN * s.read + t.cacheWrite * IN * s.write) / 1e6;

// ---- SWE-EVO: one run per release per arm ----
const SWE_ARMS: Record<string, string> = {
	full: "swe-evo-full", olplus: "swe-evo-olplus", "full-r2": "swe-evo-full-r2", "olplus-r2": "swe-evo-olplus-r2",
	compact64mem: "swe-evo-compact64mem", compact32mem: "swe-evo-compact32mem", compact32: "swe-evo-compact32", off32: "swe-evo-off32", compact85mem: "swe-evo-compact85mem",
};
// EXCLUDE=id,id,... drops releases from every SWE-EVO arm (e.g. those decided by one import); OUT names the output file.
const EXCLUDE = (process.env.EXCLUDE ?? "").split(",").filter(Boolean);
const ids = readFileSync(join(ROOT, "data/swe/evo-all26.txt"), "utf8").trim().split(/\r?\n/).filter((id) => !EXCLUDE.includes(id));
type Run = { tok: Tok; ms: number; error?: string };
const swe: Record<string, Record<string, Run>> = {};
for (const [a, dir] of Object.entries(SWE_ARMS)) {
	swe[a] = {};
	for (const id of ids) {
		const p = R(`${dir}/runs/${id}.json`);
		if (!existsSync(p)) continue;
		const r = JSON.parse(readFileSync(p, "utf8"));
		swe[a][id] = { tok: r.totals, ms: r.ms, error: r.error };
	}
}

// ---- Continuous LongMemEval S dev (Luna): one session per question, a few runs per arm ----
const LME_ARMS: Record<string, string[]> = {
	full: ["lmec-s-full-r1"], off32: ["lmec-s-off32-r1", "lmec-s-off32-r2"], "compact32-mem": ["lmec-s-compact32-mem-r1"],
	roll32: ["lmec-s-roll32-r1"], compact32: ["lmec-s-compact32-r1"], off0: ["lmec-s-off0-r1", "lmec-s-off0-r2"],
};
const lme: Record<string, { tok: Tok; ms: number[]; n: number }[]> = {};
for (const [a, dirs] of Object.entries(LME_ARMS)) {
	lme[a] = dirs.map((d) => {
		const tok: Tok = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
		const ms: number[] = [];
		const files = readdirSync(R(`${d}/runs`)).filter((f) => f.endsWith(".json"));
		for (const f of files) {
			const r = JSON.parse(readFileSync(R(`${d}/runs/${f}`), "utf8"));
			for (const k of ["input", "output", "cacheRead", "cacheWrite", "cost"] as const) tok[k] += r.totals?.[k] ?? 0;
			if (typeof r.query_ms === "number") ms.push(r.query_ms);
		}
		return { tok, ms, n: files.length };
	});
}

// ---- statistics ----
function wilcoxon(d: number[]) {
	const x = d.filter((v) => v !== 0);
	const n = x.length;
	const ord = x.map((v, i) => ({ a: Math.abs(v), i })).sort((p, q) => p.a - q.a);
	const rank = new Array(n).fill(0);
	let tie = 0;
	for (let i = 0; i < n; ) {
		let j = i;
		while (j + 1 < n && ord[j + 1].a === ord[i].a) j++;
		for (let k = i; k <= j; k++) rank[ord[k].i] = (i + j) / 2 + 1;
		const t = j - i + 1;
		tie += t * t * t - t;
		i = j + 1;
	}
	const wPlus = x.reduce((s, v, i) => s + (v > 0 ? rank[i] : 0), 0);
	const mu = (n * (n + 1)) / 4;
	const sd = Math.sqrt((n * (n + 1) * (2 * n + 1)) / 24 - tie / 48);
	const z = (Math.abs(wPlus - mu) - 0.5) / sd;
	const p = 2 * (1 - phi(z));
	return { n, pos: x.filter((v) => v > 0).length, neg: x.filter((v) => v < 0).length, p };
}
function phi(z: number) {
	// Abramowitz-Stegun 7.1.26 erf approximation
	const t = 1 / (1 + 0.3275911 * (z / Math.SQRT2));
	const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496735) * t + 0.254829592) * t * Math.exp(-(z * z) / 2);
	return 0.5 * (1 + y);
}
const median = (v: number[]) => {
	const s = [...v].sort((a, b) => a - b);
	return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : NaN;
};
const fmt = (v: number, d = 2) => v.toFixed(d);
const fp = (p: number) => (p < 0.001 ? "<0.001" : p.toFixed(3));

const out: string[] = ["# Cost sensitivity, paired cost tests and wall-clock time (generated by scripts/paper-cost.ts)", ""];
out.push(
	"Every arm is repriced from its recorded tokens. Base prices stay at Luna's ($0.10 uncached input, $0.50 output per Mtok); only the cache-read and cache-write multipliers change. Summarisation calls made by compaction are included in the compaction arms' tokens.",
	"",
);

// check: billed scheme reproduces the recorded cost
let rec = 0, rep = 0;
for (const a in swe) for (const id in swe[a]) { rec += swe[a][id].tok.cost; rep += price(swe[a][id].tok, SCHEMES[0]); }
out.push(`Check: the "as billed" scheme reproduces recorded SWE-EVO cost to ${fmt((100 * rep) / rec, 1)}% (recorded $${fmt(rec)}, recomputed $${fmt(rep)}).`, "");

// SWE totals per scheme
const SWE_SHOW = ["full", "olplus", "full-r2", "olplus-r2", "compact64mem", "compact32mem", "compact32", "off32", "compact85mem"];
out.push("## SWE-EVO, 26 releases: total cost (USD) by pricing structure", "");
out.push(`| Scheme | ${SWE_SHOW.join(" | ")} | olplus / full (r1, r2) |`, `|---|${SWE_SHOW.map(() => "---").join("|")}|---|`);
for (const s of SCHEMES) {
	const tot = (a: string) => Object.values(swe[a]).reduce((n, r) => n + price(r.tok, s), 0);
	const t = Object.fromEntries(SWE_SHOW.map((a) => [a, tot(a)]));
	out.push(`| ${s.label} | ${SWE_SHOW.map((a) => fmt(t[a])).join(" | ")} | ${fmt(t.olplus / t.full)}, ${fmt(t["olplus-r2"] / t["full-r2"])} |`);
}
const tokRow = (a: string) => {
	const t = Object.values(swe[a]).reduce((n, r) => ({ i: n.i + r.tok.input, o: n.o + r.tok.output, cr: n.cr + r.tok.cacheRead, cw: n.cw + r.tok.cacheWrite }), { i: 0, o: 0, cr: 0, cw: 0 });
	return `| ${a} | ${fmt(t.i / 1e6)} | ${fmt(t.o / 1e6)} | ${fmt(t.cr / 1e6)} | ${fmt(t.cw / 1e6)} |`;
};
out.push("", "Token totals (millions):", "", "| Arm | uncached input | output | cache read | cache write |", "|---|---|---|---|---|", ...SWE_SHOW.map(tokRow), "");

// paired tests per release
const pairs: [string, string, string][] = [
	["olplus", "full", "round 1"], ["olplus-r2", "full-r2", "round 2"], ["olplus", "compact64mem", "round 1"], ["olplus-r2", "compact64mem", "olplus round 2"], ["olplus", "compact85mem", "round 1"], ["olplus-r2", "compact85mem", "olplus round 2"],
];
out.push("## SWE-EVO: paired per-release tests (Wilcoxon signed-rank, two-sided, normal approximation with tie correction)", "");
out.push("Cost: a release counts as \"cheaper\" when the first arm cost less on it.", "");
out.push("| Comparison | Scheme | n | first arm cheaper | dearer | p | median cost ratio |", "|---|---|---|---|---|---|---|");
for (const [a, b, lab] of pairs) {
	for (const s of [SCHEMES[0], SCHEMES[2], SCHEMES[4]]) {
		const common = ids.filter((id) => swe[a][id] && swe[b][id]);
		const d = common.map((id) => price(swe[a][id].tok, s) - price(swe[b][id].tok, s));
		const w = wilcoxon(d);
		const ratio = median(common.map((id) => price(swe[a][id].tok, s) / price(swe[b][id].tok, s)));
		out.push(`| ${a} vs ${b} (${lab}) | ${s.key} | ${w.n} | ${w.neg} | ${w.pos} | ${fp(w.p)} | ${fmt(ratio)} |`);
	}
}

// pooled over both rounds: per release, mean of the two rounds
out.push("", "Both rounds pooled (per release, mean of round 1 and round 2 for each arm):", "", "| Comparison | Scheme | n | olplus cheaper | dearer | p | median cost ratio | total ratio |", "|---|---|---|---|---|---|---|---|");
for (const s of SCHEMES) {
	const m = (a: string, b: string, id: string) => (price(swe[a][id].tok, s) + price(swe[b][id].tok, s)) / 2;
	const o = ids.map((id) => m("olplus", "olplus-r2", id)), f = ids.map((id) => m("full", "full-r2", id));
	const w = wilcoxon(o.map((v, i) => v - f[i]));
	out.push(`| olplus vs full | ${s.key} | ${w.n} | ${w.neg} | ${w.pos} | ${fp(w.p)} | ${fmt(median(o.map((v, i) => v / f[i])))} | ${fmt(o.reduce((x, y) => x + y) / f.reduce((x, y) => x + y))} |`);
}
{
	const o = ids.map((id) => (swe.olplus[id].ms + swe["olplus-r2"][id].ms) / 2), f = ids.map((id) => (swe.full[id].ms + swe["full-r2"][id].ms) / 2);
	const w = wilcoxon(o.map((v, i) => v - f[i]));
	out.push("", `Time, both rounds pooled: olplus faster on ${w.neg} of ${w.n} releases, slower on ${w.pos}, p ${fp(w.p)}, median ratio ${fmt(median(o.map((v, i) => v / f[i])))}.`);
}

// wall-clock
out.push("", "## SWE-EVO: wall-clock time per release (agent run, excluding grading)", "");
out.push("Runs went two releases at a time on one machine, with tools running in Docker; times include tool and test execution. Timeouts at 60 min are counted at 60.", "");
out.push("| Arm | median min | mean min | total h | timeouts |", "|---|---|---|---|---|");
for (const a of SWE_SHOW) {
	const v = Object.values(swe[a]).map((r) => Math.min(r.ms, 3600e3) / 60e3);
	out.push(`| ${a} | ${fmt(median(v), 1)} | ${fmt(v.reduce((x, y) => x + y, 0) / v.length, 1)} | ${fmt(v.reduce((x, y) => x + y, 0) / 60, 1)} | ${Object.values(swe[a]).filter((r) => r.error === "timeout").length} |`);
}
out.push("", "| Comparison | n | first arm faster | slower | p | median time ratio |", "|---|---|---|---|---|---|");
for (const [a, b, lab] of pairs) {
	const common = ids.filter((id) => swe[a][id] && swe[b][id]);
	const w = wilcoxon(common.map((id) => swe[a][id].ms - swe[b][id].ms));
	out.push(`| ${a} vs ${b} (${lab}) | ${w.n} | ${w.neg} | ${w.pos} | ${fp(w.p)} | ${fmt(median(common.map((id) => swe[a][id].ms / swe[b][id].ms)))} |`);
}

// LME
const LME_SHOW = Object.keys(LME_ARMS);
out.push("", "## Continuous LongMemEval-S dev (211 questions, Luna): cost per run (USD) by pricing structure", "");
out.push(`| Scheme | ${LME_SHOW.join(" | ")} | off32 / full |`, `|---|${LME_SHOW.map(() => "---").join("|")}|---|`);
for (const s of SCHEMES) {
	const per = (a: string) => lme[a].reduce((n, r) => n + price(r.tok, s), 0) / lme[a].length;
	out.push(`| ${s.label} | ${LME_SHOW.map((a) => fmt(per(a))).join(" | ")} | ${fmt(per("off32") / per("full"))} |`);
}
out.push("", "Note: the benchmark replays each haystack once per question, so full context pays its cache write once per question; in a live agent that write is spread over many turns. See the steady-state argument in the paper.", "");
out.push("Answer time per question (question asked to answer, seconds):", "", "| Arm | median s | mean s |", "|---|---|---|");
for (const a of LME_SHOW) {
	const v = lme[a].flatMap((r) => r.ms).map((m) => m / 1e3);
	out.push(`| ${a} | ${fmt(median(v), 1)} | ${fmt(v.reduce((x, y) => x + y, 0) / v.length, 1)} |`);
}

writeFileSync(join(ROOT, process.env.OUT ?? "paper/cost-analysis.md"), out.join("\n") + "\n");
console.log(out.join("\n"));
