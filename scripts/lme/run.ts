// LongMemEval V1 (S/M) runner: pi + the memory extension, mirroring Hatchery's `sessions` setup.
//
// For each question: the haystack sessions are written straight into a fresh memory DB (no LLM cost),
// then one new pi session answers "Current date: ...\n\nQuestion: ..." with only the four memory tools.
//
//   node scripts/lme/run.ts --dataset data/longmemeval_s_cleaned.json --model openrouter/openai/gpt-6-luna --sample 10 --out results/lme-s-luna-sample
//   node scripts/lme/run.ts ... --shard 3/10      # every 10th question starting at the 3rd (cloud shards)
//   node scripts/lme/grade.ts --run-dir results/...
//
// Output layout follows Hatchery's (runs/<question_id>.json, summary.json) so their grader and ours both apply.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MEMORY_TOOLS, ROOT, addUsage, emptyUsage, pool, runPi } from "../lib/pi.ts";
import { type Item, lmeIngest } from "./ingest.ts";

// Named settings for the memory extension, so every run records exactly what it tested.
export const VARIANTS: Record<string, Record<string, string>> = {
	base: {},
	grouped: { PI_MEMORY_SEARCH_FORMAT: "grouped", PI_MEMORY_USER_FULL: "1" },
	"grouped-hint": { PI_MEMORY_SEARCH_FORMAT: "grouped", PI_MEMORY_USER_FULL: "1", PI_MEMORY_SEARCH_HINT: "1" },
	recency: { PI_MEMORY_ORDER: "1" },
	readall: {},
	sql: { PI_MEMORY_SQL_GUIDE: "1" },
	sql2: { PI_MEMORY_SQL_GUIDE: "2" },
	sql3: { PI_MEMORY_SQL_GUIDE: "3" },
};

// Memory tools a variant gives the agent (default: all four).
export const VARIANT_TOOLS: Record<string, string[]> = {
	sql: ["sessions_query"],
	sql2: ["sessions_query"],
	sql3: ["sessions_query"],
};

// The system-prompt line that names the tools, per tool set.
const TOOLS_LINE: Record<string, string> = {
	default:
		"Use sessions_search (FTS5), sessions_read (verbatim events from one session), sessions_list (sessions with dates) and sessions_query (read-only SQL) to find the exact evidence.",
	sql: "Use sessions_query (read-only SQL with FTS5 full-text search over every past session) to find the exact evidence.",
};

// Extra system-prompt text for a variant, appended after APPEND_PROMPT.
export const VARIANT_PROMPTS: Record<string, string> = {
	readall: [
		"Before answering a question about a count, a total, a list, an order of events, or the current or latest value of something:",
		"read in full (sessions_read) every session your searches surfaced that could be relevant, newest first, not just the first or best match.",
		"Facts are often spread over several sessions, later sessions can update earlier ones, and an update may be worded differently from the original, so a relevant turn may not contain your search words.",
		"If the specific thing the question asks about (a named place, item, person, size or role) never appears in memory, say that the information is not available instead of answering about something similar.",
	].join(" "),
};

const { values: args } = parseArgs({
	options: {
		dataset: { type: "string", default: "data/longmemeval_s_cleaned.json" },
		model: { type: "string", default: process.env.PI_MODEL ?? "openrouter/openai/gpt-6-luna" },
		thinking: { type: "string", default: "high" },
		concurrency: { type: "string", default: "6" },
		shard: { type: "string", default: "1/1" },
		sample: { type: "string" }, // keep every Nth question of this shard (deterministic, spread over types)
		limit: { type: "string" },
		ids: { type: "string" }, // comma-separated question ids
		types: { type: "string" }, // comma-separated question types, e.g. knowledge-update
		out: { type: "string" },
		timeout: { type: "string", default: "600" },
		"keep-db": { type: "boolean", default: false },
		variant: { type: "string", default: "base" }, // named memory-extension settings, see VARIANTS
	},
});

// Close to Hatchery's LongMemEval system prompt, appended to pi's own prompt.
const APPEND_PROMPT = [
	"You are answering a question about the user's past conversation history.",
	"Each past session is stored verbatim in long-term memory. Session start times are the dates the conversations happened.",
	TOOLS_LINE[VARIANT_TOOLS[args.variant] ? "sql" : "default"],
	"For multi-session, temporal or knowledge-update questions, check session dates and whether later sessions updated earlier facts.",
	"Answer concisely and directly. If memory does not contain enough information to answer, say so clearly.",
].join("\n");

const variantEnv = VARIANTS[args.variant];
const tools = VARIANT_TOOLS[args.variant] ?? MEMORY_TOOLS;
if (!variantEnv) throw new Error(`unknown --variant ${args.variant}; one of ${Object.keys(VARIANTS).join(", ")}`);

// --dataset is a JSON file (S), or a folder of one file per question with index.json (M, made by split-m.ts:
// the M file is too large to parse whole). From a folder, each question is loaded only when it runs.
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
const modelSlug = args.model.replace(/[^A-Za-z0-9.-]+/g, "_");
const outDir = resolve(ROOT, args.out ?? join("results", `lme-${split}_${modelSlug}_s${si}of${sn}_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}`));
const runsDir = join(outDir, "runs");
const workDir = join(outDir, "work");
mkdirSync(runsDir, { recursive: true });

console.log(`LongMemEval-${split.toUpperCase()}: ${items.length} questions, model ${args.model}, variant ${args.variant}, concurrency ${args.concurrency} -> ${outDir}`);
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
	const cwd = join(dir, "workspace");
	mkdirSync(cwd, { recursive: true });
	const dbPath = join(dir, "memory.db");
	const t0 = Date.now();
	const ing = lmeIngest(item, dbPath);
	const ingestMs = Date.now() - t0;
	const run = await runPi({
		prompts: [`Current date: ${item.question_date}\n\nQuestion: ${item.question}`],
		model: args.model,
		tools,
		thinking: args.thinking,
		appendSystemPrompt: VARIANT_PROMPTS[args.variant] ? `${APPEND_PROMPT}\n${VARIANT_PROMPTS[args.variant]}` : APPEND_PROMPT,
		cwd,
		env: {
			...process.env,
			PI_MEMORY_DB: dbPath,
			PI_MEMORY_SCOPE: "past", // the question session itself is logged too; keep it out of search
			PI_CODING_AGENT_SESSION_DIR: join(dir, "sessions"),
			...variantEnv,
		},
		logFile: join(dir, "trajectory.jsonl"),
		timeoutMs: Number(args.timeout) * 1000,
	});
	const record = {
		question_id: item.question_id,
		question_type: item.question_type,
		question_date: item.question_date,
		question: item.question,
		answer: item.answer,
		hypothesis: run.answer,
		session_count: ing.sessions,
		turns: ing.turns,
		ingest_ms: ingestMs,
		query_ms: run.ms,
		totals: run.usage,
		tool_calls: run.toolCalls,
		error: run.runaway ? "runaway generation" : run.exitCode !== 0 || run.timedOut || !run.answer ? (run.timedOut ? "timeout" : run.stderr || "no answer") : undefined,
	};
	writeFileSync(recordPath, JSON.stringify(record, null, 2));
	if (!args["keep-db"]) rmSync(dbPath, { force: true });
	done++;
	console.log(`[${done}/${items.length}] ${item.question_id} ${item.question_type} ${record.error ? "ERROR" : "ok"} ${run.usage.modelCalls} calls $${run.usage.cost.toFixed(4)}`);
	return record;
});

const totals = records.reduce((acc, r) => addUsage(acc, r.totals), emptyUsage());
const summary = {
	benchmark: `longmemeval_v1_${split}`,
	mode: "pi_memory_extension_sessions",
	model: args.model,
	thinking: args.thinking,
	variant: args.variant,
	variantEnv,
	variantPrompt: VARIANT_PROMPTS[args.variant] ?? null,
	tools,
	sessionIds: "opaque", // hashed ids; earlier runs exposed LongMemEval's answer_* ids (see ingest.ts)
	shard: args.shard,
	sample: args.sample ?? null,
	types: args.types ?? null,
	count: records.length,
	errors: records.filter((r) => r.error).length,
	startedAt,
	finishedAt: new Date().toISOString(),
	totals,
	meanMemoryCalls: records.length ? records.reduce((a, r) => a + r.tool_calls.length, 0) / records.length : 0,
};
writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
console.log(`results: ${outDir}`);
