// Compare graded LongMemEval runs question by question: accuracy, pairwise flips and an exact McNemar test,
// plus per-question pass counts across all runs (how many questions are stable vs. coin flips).
//
//   node scripts/lme/compare.ts results/lme-s-luna-full1 results/lme-s-luna-base2 [results/...]
//
// Works on our run dirs and Hatchery's (both have grades/<question_id>.json with "passed").

import { readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const dirs = process.argv.slice(2).map((d) => resolve(d));
if (dirs.length < 2) throw new Error("usage: compare.ts <run dir> <run dir> [...]");

const runs = dirs.map((d) => {
	const m = new Map<string, { passed: boolean; type: string }>();
	for (const f of readdirSync(join(d, "grades")).filter((f) => f.endsWith(".json"))) {
		const g = JSON.parse(readFileSync(join(d, "grades", f), "utf8"));
		m.set(g.question_id, { passed: !!g.passed, type: g.question_type });
	}
	return { name: basename(d), grades: m };
});
const ids = [...runs[0].grades.keys()].filter((id) => runs.every((r) => r.grades.has(id))).sort();

/** Exact two-sided McNemar p-value: binomial test on the discordant pairs. */
export function mcnemarExact(b: number, c: number): number {
	const n = b + c;
	if (n === 0) return 1;
	const k = Math.min(b, c);
	let logC = 0; // log C(n, 0)
	let tail = 0;
	for (let i = 0; i <= k; i++) {
		if (i > 0) logC += Math.log(n - i + 1) - Math.log(i);
		tail += Math.exp(logC - n * Math.LN2);
	}
	return Math.min(1, 2 * tail);
}

console.log(`${ids.length} questions common to ${runs.length} runs\n`);
console.table(
	Object.fromEntries(runs.map((r) => {
		const p = ids.filter((id) => r.grades.get(id)!.passed).length;
		return [r.name, { passed: p, accuracy: +((100 * p) / ids.length).toFixed(1) }];
	})),
);

const pairs: Record<string, unknown> = {};
for (let i = 0; i < runs.length; i++)
	for (let j = i + 1; j < runs.length; j++) {
		const a = runs[i], b = runs[j];
		const onlyA = ids.filter((id) => a.grades.get(id)!.passed && !b.grades.get(id)!.passed).length;
		const onlyB = ids.filter((id) => !a.grades.get(id)!.passed && b.grades.get(id)!.passed).length;
		pairs[`${a.name} vs ${b.name}`] = {
			agree: ids.length - onlyA - onlyB,
			flips: onlyA + onlyB,
			[`only 1st`]: onlyA,
			[`only 2nd`]: onlyB,
			mcnemar_p: +mcnemarExact(onlyA, onlyB).toFixed(3),
		};
	}
console.table(pairs);

// How many runs pass each question: 0 = always wrong, all = always right, in between = unstable.
const hist: Record<string, number> = {};
const unstableByType: Record<string, number> = {};
for (const id of ids) {
	const k = runs.filter((r) => r.grades.get(id)!.passed).length;
	hist[`passed in ${k}/${runs.length}`] = (hist[`passed in ${k}/${runs.length}`] ?? 0) + 1;
	if (k > 0 && k < runs.length) {
		const t = runs[0].grades.get(id)!.type;
		unstableByType[t] = (unstableByType[t] ?? 0) + 1;
	}
}
console.log("Questions by number of runs that pass them:");
console.table(hist);
console.log("Unstable questions (pass in some runs, not all) by type:");
console.table(unstableByType);
