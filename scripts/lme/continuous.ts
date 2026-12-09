// Continuous LongMemEval runner (Stage 2): each question's haystack is one pi session (see
// continuous-session.ts); pi resumes it and answers the question. The arm decides how pi handles the
// over-long context:
//
//   full        everything in context, no tools (the ceiling; S only: M is larger than the model's window)
//   compact32   pi's own compaction at a 32k-token threshold, no tools. pi summarizes the whole history in
//               one call before the question: a best case for compaction (in real use it would have
//               compacted many times as the session grew, summarizing summaries). S only.
//   off64/off32/off16   offloading (PI_MEMORY_OFFLOAD) with that high limit (low = half), recall with sessions_query
//   off32-nouser        off32 without the user messages in the marker
//
//   node scripts/lme/continuous.ts --arm off32 --types multi-session,knowledge-update --out results/lmec-s-off32-r1
//   node scripts/lme/grade.ts --run-dir results/lmec-s-off32-r1
//
// Output layout matches run.ts (runs/<question_id>.json, summary.json), so grade.ts and compare.ts apply.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ROOT, addUsage, emptyUsage, pool, runPi } from "../lib/pi.ts";
import { buildContinuous } from "./continuous-session.ts";
import type { Item } from "./ingest.ts";

interface Arm {
	tools: string[];
	env: Record<string, string>;
	/** pi compaction: off, or on at this many tokens, keeping this many recent tokens. */
	compaction?: { threshold: number; keepRecent: number };
	prompt: "plain" | "offload";
}

const offload = (high: number, extra: Record<string, string> = {}): Arm => ({
	tools: ["sessions_query"],
	env: { PI_MEMORY_OFFLOAD: "1", PI_MEMORY_OFFLOAD_HIGH: String(high), PI_MEMORY_OFFLOAD_PIN_FIRST: "0", ...extra },
	prompt: "offload",
});

export const ARMS: Record<string, Arm> = {
	full: { tools: [], env: { PI_MEMORY_TOOLS: "0" }, prompt: "plain" },
	compact32: { tools: [], env: { PI_MEMORY_TOOLS: "0" }, compaction: { threshold: 32_000, keepRecent: 12_000 }, prompt: "plain" },
	off64: offload(64_000),
	off32: offload(32_000),
	off16: offload(16_000),
	"off32-nouser": offload(32_000, { PI_MEMORY_OFFLOAD_USER: "none" }),
};

const PROMPTS = {
	plain: [
		"This conversation is the user's history with you: many separate conversations over time. Each user message starts with the date and time it was sent, in [brackets].",
		"For multi-session, temporal or knowledge-update questions, check the dates and whether later conversations updated earlier facts.",
		"Answer the question at the end concisely and directly. If the conversation does not contain enough information to answer, say so clearly.",
	],
	offload: [
		"This conversation is the user's history with you: many separate conversations over time. Each user message starts with the date and time it was sent, in [brackets].",
		"Most of it no longer fits in your context: the older part was moved into memory (see the [Memory: ...] note). Use sessions_query (read-only SQL with FTS5 full-text search) on current_events to find the exact evidence there before answering.",
		"For multi-session, temporal or knowledge-update questions, check the dates and whether later conversations updated earlier facts.",
		"Answer the question at the end concisely and directly. If memory does not contain enough information to answer, say so clearly.",
	],
};

const { values: args } = parseArgs({
	options: {
		dataset: { type: "string", default: "data/longmemeval_s_cleaned.json" },
		model: { type: "string", default: process.env.PI_MODEL ?? "openrouter/openai/gpt-6-luna" },
		thinking: { type: "string", default: "high" },
		concurrency: { type: "string", default: "6" },
		shard: { type: "string", default: "1/1" },
		sample: { type: "string" },
		limit: { type: "string" },
		ids: { type: "string" },
		types: { type: "string" },
		out: { type: "string" },
		timeout: { type: "string", default: "900" },
		arm: { type: "string", default: "off32" },
		"keep-work": { type: "boolean", default: false },
	},
});

const arm = ARMS[args.arm];
if (!arm) throw new Error(`unknown --arm ${args.arm}; one of ${Object.keys(ARMS).join(", ")}`);

const datasetPath = resolve(ROOT, args.dataset);
const fromDir = statSync(datasetPath).isDirectory();
type Entry = Pick<Item, "question_id" | "question_type"> & Partial<Item>;
const all: Entry[] = fromDir ? JSON.parse(readFileSync(join(datasetPath, "index.json"), "utf8")) : JSON.parse(readFileSync(datasetPath, "utf8"));
const loadItem = (e: Entry): Item => (fromDir ? JSON.parse(readFileSync(join(datasetPath, `${e.question_id}.json`), "utf8")) : (e as Item));
const [si, sn] = args.shard.split("/").map(Number);
if (!(si >= 1 && si <= sn)) throw new Error(`bad --shard ${args.shard}`);
let items = all.filter((_, i) => i % sn === si - 1);
if (args.ids) {
	const want = new Set(args.ids.split(","));
	items = all.filter((x) => want.has(x.question_id));
}
if (args.types) {
	const types = new Set(args.types.split(","));
	items = items.filter((x) => types.has(x.question_type));
}
if (args.sample) items = items.filter((_, i) => i % Number(args.sample) === 0);
if (args.limit) items = items.slice(0, Number(args.limit));

const split = /(_|-)m\b/.test(args.dataset) ? "m" : "s";
if (split === "m" && (args.arm === "full" || arm.compaction)) {
	throw new Error(`--arm ${args.arm} needs the whole history in one model call, which LongMemEval-M does not fit`);
}

// pi compacts when context > contextWindow - reserveTokens, so the threshold needs the model's exact window.
let compactionSettings: Record<string, unknown> = { enabled: false };
if (arm.compaction) {
	const [provider, ...rest] = args.model.split("/");
	const rt = await ModelRuntime.create({ refreshOnCreate: false });
	const window = (rt.getModel(provider, rest.join("/")) as { contextWindow?: number } | undefined)?.contextWindow;
	if (!window) throw new Error(`no context window known for ${args.model}`);
	compactionSettings = { enabled: true, reserveTokens: window - arm.compaction.threshold, keepRecentTokens: arm.compaction.keepRecent };
}

const modelSlug = args.model.replace(/[^A-Za-z0-9.-]+/g, "_");
const outDir = resolve(ROOT, args.out ?? join("results", `lmec-${split}_${args.arm}_${modelSlug}_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}`));
const runsDir = join(outDir, "runs");
const workDir = join(outDir, "work");
mkdirSync(runsDir, { recursive: true });
const appendPrompt = PROMPTS[arm.prompt].join("\n");

console.log(`Continuous LongMemEval-${split.toUpperCase()}: ${items.length} questions, arm ${args.arm}, model ${args.model} -> ${outDir}`);
const startedAt = new Date().toISOString();
let done = 0;

const records = await pool(items, Number(args.concurrency), async (entry) => {
	const recordPath = join(runsDir, `${entry.question_id}.json`);
	if (existsSync(recordPath)) {
		const prev = JSON.parse(readFileSync(recordPath, "utf8"));
		if (!prev.error) return prev; // resume
	}
	const item = loadItem(entry);
	const dir = join(workDir, item.question_id);
	rmSync(dir, { recursive: true, force: true });
	const cwd = join(dir, "workspace");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	// Project settings: compaction on or off for this arm.
	writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ compaction: compactionSettings }, null, 2));
	const dbPath = join(dir, "memory.db");
	const t0 = Date.now();
	const built = buildContinuous(item, cwd, join(dir, "sessions"), dbPath);
	const buildMs = Date.now() - t0;
	const run = await runPi({
		prompts: [`Current date: ${item.question_date}\n\nQuestion: ${item.question}`],
		model: args.model,
		tools: arm.tools,
		thinking: args.thinking,
		appendSystemPrompt: appendPrompt,
		session: built.sessionFile,
		approve: true, // apply the workspace's .pi/settings.json (compaction on/off for this arm)
		cwd,
		env: { ...process.env, PI_MEMORY_DB: dbPath, PI_CODING_AGENT_SESSION_DIR: join(dir, "sessions"), ...arm.env },
		logFile: join(dir, "trajectory.jsonl"),
		timeoutMs: Number(args.timeout) * 1000,
	});
	// The offload state pi saved: how many cuts, and the horizon (first event seq still in context).
	let offload: { cuts: number; horizon: number; keptFrom: number } | undefined;
	try {
		for (const line of readFileSync(built.sessionFile, "utf8").split("\n")) {
			if (!line.includes('"memory-offload"')) continue;
			const e = JSON.parse(line);
			if (e.customType === "memory-offload") offload = { cuts: e.data.cuts, horizon: e.data.horizon, keptFrom: e.data.keptFrom ?? 0 };
		}
	} catch {}
	const record = {
		question_id: item.question_id,
		question_type: item.question_type,
		question_date: item.question_date,
		question: item.question,
		answer: item.answer,
		hypothesis: run.answer,
		history_messages: built.messages,
		history_chars: built.chars,
		evidence_seqs: built.evidenceSeqs,
		// Evidence still in context after the last cut (not in the dropped part); the rest had to be found in memory.
		evidence_in_context: offload ? built.evidenceSeqs.filter((s) => s >= offload!.keptFrom).length : undefined,
		offload,
		compactions: run.compactions,
		build_ms: buildMs,
		query_ms: run.ms,
		totals: run.usage,
		tool_calls: run.toolCalls,
		error: run.runaway
			? "runaway generation"
			: run.compactions?.some((c) => c.error)
				? `compaction failed: ${run.compactions.find((c) => c.error)!.error}`
				: run.exitCode !== 0 || run.timedOut || !run.answer
					? run.timedOut
						? "timeout"
						: run.stderr || "no answer"
					: undefined,
	};
	writeFileSync(recordPath, JSON.stringify(record, null, 2));
	if (!args["keep-work"]) rmSync(dbPath, { force: true });
	done++;
	console.log(
		`[${done}/${items.length}] ${item.question_id} ${item.question_type} ${record.error ? `ERROR ${record.error.slice(0, 80)}` : "ok"} ${run.usage.modelCalls} calls $${run.usage.cost.toFixed(4)}` +
			(offload ? ` cuts ${offload.cuts}, evidence in context ${record.evidence_in_context}/${built.evidenceSeqs.length}` : "") +
			(run.compactions ? ` compactions ${run.compactions.length}` : ""),
	);
	return record;
});

const totals = records.reduce((acc, r) => addUsage(acc, r.totals), emptyUsage());
const summary = {
	benchmark: `longmemeval_v1_${split}_continuous`,
	mode: "pi_continuous_session",
	model: args.model,
	thinking: args.thinking,
	arm: args.arm,
	armSpec: arm,
	compactionSettings,
	appendPrompt,
	shard: args.shard,
	sample: args.sample ?? null,
	types: args.types ?? null,
	count: records.length,
	errors: records.filter((r) => r.error).length,
	startedAt,
	finishedAt: new Date().toISOString(),
	totals,
	meanToolCalls: records.length ? records.reduce((a, r) => a + r.tool_calls.length, 0) / records.length : 0,
};
writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
console.log(`results: ${outDir}`);
