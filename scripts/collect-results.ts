// Aggregate summary.json files from results/ (after fetching the cloud result branches).
//
//   git fetch origin 'refs/heads/claude/results-*:refs/remotes/origin/claude/results-*'
//   node scripts/collect-results.ts --fetch     # checks every result branch's results/ into the working tree, then aggregates
//   node scripts/collect-results.ts             # aggregates whatever is under results/

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

if (process.argv.includes("--fetch")) {
	execFileSync("git", ["fetch", "origin", "+refs/heads/claude/results-*:refs/remotes/origin/claude/results-*"], { stdio: "inherit" });
	const branches = execFileSync("git", ["branch", "-r", "--list", "origin/claude/results-*", "--format=%(refname:short)"], { encoding: "utf8" })
		.split("\n")
		.filter(Boolean);
	for (const b of branches) execFileSync("git", ["checkout", b, "--", "results"], { stdio: "inherit" });
}

const rows: Record<string, any>[] = [];
if (existsSync("results")) {
	for (const d of readdirSync("results")) {
		const f = join("results", d, "summary.json");
		if (existsSync(f)) rows.push(JSON.parse(readFileSync(f, "utf8")));
	}
}

// Merge shards: group by config + model + scenarios.
const groups = new Map<string, { config: string; model: string; scenarios: string; shards: number; probes: number; passed: number; cost: number }>();
for (const r of rows) {
	const key = `${r.config}|${r.model}|${r.scenarios}`;
	const g = groups.get(key) ?? { config: r.config, model: r.model, scenarios: r.scenarios, shards: 0, probes: 0, passed: 0, cost: 0 };
	g.shards++;
	g.probes += r.probes;
	g.passed += r.passed;
	g.cost += r.totalCost;
	groups.set(key, g);
}
console.table(
	[...groups.values()].map((g) => ({ ...g, accuracy: g.probes ? +(g.passed / g.probes).toFixed(3) : null, cost: +g.cost.toFixed(4) })),
);
