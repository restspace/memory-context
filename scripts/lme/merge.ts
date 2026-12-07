// Merge LongMemEval shard outputs (runs/, grades/, summary.json) into one run directory.
//
//   node scripts/lme/merge.ts --out results/lme-s-luna-full1 results/full1_*_lme-s_s*of10
//   node scripts/lme/grade.ts --run-dir results/lme-s-luna-full1 [--compare <hatchery run dir>]   # reuses the shard grades

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { addUsage, emptyUsage } from "../lib/pi.ts";

const { values: args, positionals } = parseArgs({ options: { out: { type: "string" } }, allowPositionals: true });
if (!args.out || !positionals.length) throw new Error("usage: merge.ts --out <dir> <shard dir>...");
const out = resolve(args.out);
for (const sub of ["runs", "grades"]) mkdirSync(join(out, sub), { recursive: true });

const summaries: any[] = [];
for (const dir of positionals.map((p) => resolve(p))) {
	for (const sub of ["runs", "grades"]) {
		const from = join(dir, sub);
		if (!existsSync(from)) continue;
		for (const f of readdirSync(from).filter((f) => f.endsWith(".json"))) copyFileSync(join(from, f), join(out, sub, f));
	}
	if (existsSync(join(dir, "summary.json"))) summaries.push(JSON.parse(readFileSync(join(dir, "summary.json"), "utf8")));
}

const records = readdirSync(join(out, "runs")).map((f) => JSON.parse(readFileSync(join(out, "runs", f), "utf8")));
const summary = {
	...summaries[0],
	shard: `merged ${summaries.map((s) => s.shard).sort().join(",")}`,
	count: records.length,
	errors: records.filter((r) => r.error).length,
	startedAt: summaries.map((s) => s.startedAt).sort()[0],
	finishedAt: summaries.map((s) => s.finishedAt).sort().at(-1),
	totals: records.reduce((acc, r) => addUsage(acc, r.totals), emptyUsage()),
	meanMemoryCalls: records.length ? records.reduce((a, r) => a + r.tool_calls.length, 0) / records.length : 0,
};
writeFileSync(join(out, "summary.json"), JSON.stringify(summary, null, 2));
console.log(`merged ${positionals.length} shard dirs: ${records.length} runs, ${readdirSync(join(out, "grades")).length} grades -> ${out}`);
