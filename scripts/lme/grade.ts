// LongMemEval V1 binary QA judge. Prompts are the official ones, as used in Hatchery's grader
// (clavia-labs/agent-memory-benchmarks, MIT, adapted from xiaowu0162/LongMemEval).
//
//   node scripts/lme/grade.ts --run-dir results/<run> [--judge-model openai/gpt-4o-2024-08-06]
//   node scripts/lme/grade.ts --run-dir results/<run> --compare <hatchery run dir>   # per-question comparison
//
// Uses OPENROUTER_API_KEY (or OPENAI_API_KEY with --base-url https://api.openai.com/v1).

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pool } from "../lib/pi.ts";

const { values: args } = parseArgs({
	options: {
		"run-dir": { type: "string" },
		"judge-model": { type: "string", default: "openai/gpt-4o-2024-08-06" },
		"base-url": { type: "string", default: process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1" },
		concurrency: { type: "string", default: "8" },
		compare: { type: "string" },
		regrade: { type: "boolean", default: false },
	},
});
if (!args["run-dir"]) throw new Error("--run-dir is required");
const runDir = resolve(args["run-dir"]);
const apiKey = process.env.OPENROUTER_API_KEY ?? process.env.OPENAI_API_KEY;
if (!apiKey) throw new Error("Set OPENROUTER_API_KEY or OPENAI_API_KEY");

export function judgePrompt(type: string, id: string, question: string, answer: string, hypothesis: string): string {
	if (id.endsWith("_abs")) {
		return (
			"I will give you an unanswerable question, an explanation, and a response from a model. " +
			"Please answer yes if the model correctly identifies the question as unanswerable. " +
			"The model could say that the information is incomplete, or some other information is given " +
			"but the asked information is not.\n\n" +
			`Question: ${question}\n\nExplanation: ${answer}\n\nModel Response: ${hypothesis}\n\n` +
			"Does the model correctly identify the question as unanswerable? Answer yes or no only."
		);
	}
	if (type === "single-session-preference") {
		return (
			"I will give you a question, a rubric for desired personalized response, and a response from a model. " +
			"Please answer yes if the response satisfies the desired response. Otherwise, answer no. " +
			"The model does not need to reflect all the points in the rubric. The response is correct as long as " +
			"it recalls and utilizes the user's personal information correctly.\n\n" +
			`Question: ${question}\n\nRubric: ${answer}\n\nModel Response: ${hypothesis}\n\n` +
			"Is the model response correct? Answer yes or no only."
		);
	}
	if (type === "temporal-reasoning") {
		return (
			"I will give you a question, a correct answer, and a response from a model. " +
			"Please answer yes if the response contains the correct answer. Otherwise, answer no. " +
			"If the response is equivalent to the correct answer or contains all the intermediate steps " +
			"to get the correct answer, you should also answer yes. If the response only contains a subset " +
			"of the information required by the answer, answer no. In addition, do not penalize off-by-one " +
			"errors for the number of days. If the question asks for the number of days/weeks/months, etc., " +
			"and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's " +
			"response is still correct.\n\n" +
			`Question: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${hypothesis}\n\n` +
			"Is the model response correct? Answer yes or no only."
		);
	}
	if (type === "knowledge-update") {
		return (
			"I will give you a question, a correct answer, and a response from a model. " +
			"Please answer yes if the response contains the correct answer. Otherwise, answer no. " +
			"If the response contains some previous information along with an updated answer, the response " +
			"should be considered as correct as long as the updated answer is the required answer.\n\n" +
			`Question: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${hypothesis}\n\n` +
			"Is the model response correct? Answer yes or no only."
		);
	}
	return (
		"I will give you a question, a correct answer, and a response from a model. " +
		"Please answer yes if the response contains the correct answer. Otherwise, answer no. " +
		"If the response is equivalent to the correct answer or contains all the intermediate steps " +
		"to get the correct answer, you should also answer yes. If the response only contains a subset " +
		"of the information required by the answer, answer no.\n\n" +
		`Question: ${question}\n\nCorrect Answer: ${answer}\n\nModel Response: ${hypothesis}\n\n` +
		"Is the model response correct? Answer yes or no only."
	);
}

async function callJudge(prompt: string): Promise<{ text: string; usage: any }> {
	for (let attempt = 0; ; attempt++) {
		const res = await fetch(`${args["base-url"]!.replace(/\/$/, "")}/chat/completions`, {
			method: "POST",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify({ model: args["judge-model"], temperature: 0, max_tokens: 10, messages: [{ role: "user", content: prompt }] }),
		});
		if (res.ok) {
			const payload: any = await res.json();
			return { text: String(payload.choices?.[0]?.message?.content ?? "").trim(), usage: payload.usage ?? {} };
		}
		if (attempt >= 4 || (res.status < 500 && res.status !== 429)) throw new Error(`judge HTTP ${res.status}: ${await res.text()}`);
		await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
	}
}

const runsDir = join(runDir, "runs");
const gradesDir = join(runDir, "grades");
mkdirSync(gradesDir, { recursive: true });
const records = readdirSync(runsDir)
	.filter((f) => f.endsWith(".json"))
	.sort()
	.map((f) => JSON.parse(readFileSync(join(runsDir, f), "utf8")));

const grades = await pool(records, Number(args.concurrency), async (r) => {
	const gradePath = join(gradesDir, `${r.question_id}.json`);
	if (!args.regrade && existsSync(gradePath)) return JSON.parse(readFileSync(gradePath, "utf8"));
	const { text, usage } = await callJudge(judgePrompt(r.question_type, r.question_id, r.question, String(r.answer), r.hypothesis ?? ""));
	const g = { question_id: r.question_id, question_type: r.question_type, judge_model: args["judge-model"], verdict_raw: text, passed: text.toLowerCase().startsWith("yes"), usage };
	writeFileSync(gradePath, JSON.stringify(g, null, 2));
	return g;
});

type Bucket = { passed: number; total: number };
const byType: Record<string, Bucket> = {};
for (const g of grades) {
	const b = (byType[g.question_type] ??= { passed: 0, total: 0 });
	b.total++;
	if (g.passed) b.passed++;
}
const passed = grades.filter((g) => g.passed).length;
const summary = {
	judge_model: args["judge-model"],
	total: grades.length,
	passed,
	accuracy: grades.length ? passed / grades.length : 0,
	by_type: Object.fromEntries(Object.entries(byType).sort().map(([k, v]) => [k, { ...v, accuracy: v.passed / v.total }])),
};
writeFileSync(join(runDir, "grade_summary.json"), JSON.stringify(summary, null, 2));
console.log(`Overall: ${passed}/${grades.length} (${(summary.accuracy * 100).toFixed(1)}%)`);
console.table(Object.fromEntries(Object.entries(summary.by_type).map(([k, v]) => [k, { passed: v.passed, total: v.total, accuracy: +(v.accuracy * 100).toFixed(1) }])));

// Per-question comparison with another run (e.g. Hatchery's published run), on the same question ids.
if (args.compare) {
	const other = resolve(args.compare);
	const theirs = new Map<string, boolean>();
	for (const f of readdirSync(join(other, "grades"))) {
		const g = JSON.parse(readFileSync(join(other, "grades", f), "utf8"));
		theirs.set(g.question_id, !!g.passed);
	}
	const theirSummary = existsSync(join(other, "summary.json")) ? JSON.parse(readFileSync(join(other, "summary.json"), "utf8")) : {};
	const ours = grades.filter((g) => theirs.has(g.question_id));
	const both = ours.filter((g) => g.passed && theirs.get(g.question_id)).length;
	const onlyUs = ours.filter((g) => g.passed && !theirs.get(g.question_id));
	const onlyThem = ours.filter((g) => !g.passed && theirs.get(g.question_id));
	const theirPassed = ours.filter((g) => theirs.get(g.question_id)).length;
	const ourCost = records.reduce((a, r) => a + (r.totals?.cost ?? 0), 0);
	const theirCostPerQ = theirSummary.totals?.usd && theirSummary.count ? theirSummary.totals.usd / theirSummary.count : undefined;
	console.log(`\nCompared on the same ${ours.length} questions with ${other}:`);
	console.log(`  ours   ${ours.filter((g) => g.passed).length}/${ours.length}   cost/question $${(ourCost / Math.max(1, records.length)).toFixed(5)}`);
	console.log(`  theirs ${theirPassed}/${ours.length}   cost/question ${theirCostPerQ ? `$${theirCostPerQ.toFixed(5)}` : "?"}`);
	console.log(`  both right ${both}, only ours right ${onlyUs.length}, only theirs right ${onlyThem.length}`);
	if (onlyThem.length) console.log(`  only theirs: ${onlyThem.map((g) => `${g.question_id} (${g.question_type})`).join(", ")}`);
	if (onlyUs.length) console.log(`  only ours:   ${onlyUs.map((g) => `${g.question_id} (${g.question_type})`).join(", ")}`);
}
