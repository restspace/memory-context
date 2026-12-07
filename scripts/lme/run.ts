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

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MemoryStore } from "../../extensions/memory/store.ts";
import { MEMORY_TOOLS, ROOT, addUsage, emptyUsage, pool, runPi } from "../lib/pi.ts";

interface Turn {
	role: string;
	content: string;
}
interface Item {
	question_id: string;
	question_type: string;
	question: string;
	question_date: string;
	answer: string | number;
	haystack_dates: string[];
	haystack_session_ids: string[];
	haystack_sessions: Turn[][];
}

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
		out: { type: "string" },
		timeout: { type: "string", default: "600" },
		"keep-db": { type: "boolean", default: false },
	},
});

// Close to Hatchery's LongMemEval system prompt, appended to pi's own prompt.
const APPEND_PROMPT = [
	"You are answering a question about the user's past conversation history.",
	"Each past session is stored verbatim in long-term memory. Session start times are the dates the conversations happened.",
	"Use sessions_search (FTS5), sessions_read (verbatim events from one session), sessions_list (sessions with dates) and sessions_query (read-only SQL) to find the exact evidence.",
	"For multi-session, temporal or knowledge-update questions, check session dates and whether later sessions updated earlier facts.",
	"Answer concisely and directly. If memory does not contain enough information to answer, say so clearly.",
].join("\n");

/** "2023/05/30 (Tue) 10:18" -> "2023-05-30T10:18:00.000Z" (times are naive; UTC keeps ordering and day arithmetic right). */
export function lmeDateToIso(d: string): string | undefined {
	const m = /^(\d{4})\/(\d{2})\/(\d{2})(?:\s*\([A-Za-z]+\))?\s*(\d{1,2}):(\d{2})/.exec(d.trim());
	if (!m) return undefined;
	return `${m[1]}-${m[2]}-${m[3]}T${m[4].padStart(2, "0")}:${m[5]}:00.000Z`;
}

function ingest(item: Item, dbPath: string) {
	if (existsSync(dbPath)) rmSync(dbPath);
	const store = new MemoryStore(dbPath);
	const seen = new Set<string>();
	let turns = 0;
	try {
		item.haystack_sessions.forEach((session, i) => {
			const raw = item.haystack_session_ids[i] ?? `session_${i + 1}`;
			const id = seen.has(raw) ? `${raw}__${i + 1}` : raw;
			seen.add(id);
			const start = lmeDateToIso(item.haystack_dates[i] ?? "") ?? new Date(0).toISOString();
			store.upsertSession({ id, startedAt: start, name: item.haystack_dates[i] });
			store.append(
				session
					.filter((t) => typeof t.content === "string" && t.content.trim())
					.map((t, seq) => ({
						sessionId: id,
						// Turns have no times of their own; offset by seconds to keep order within the session.
						ts: new Date(Date.parse(start) + seq * 1000).toISOString(),
						role: t.role === "assistant" ? ("assistant" as const) : ("user" as const),
						kind: "text" as const,
						content: t.content,
					})),
			);
			store.endSession(id, start);
			turns += session.length;
		});
	} finally {
		store.close();
	}
	return { sessions: item.haystack_sessions.length, turns };
}

const all: Item[] = JSON.parse(readFileSync(resolve(ROOT, args.dataset), "utf8"));
const [si, sn] = args.shard.split("/").map(Number);
if (!(si >= 1 && si <= sn)) throw new Error(`bad --shard ${args.shard}`);
let items = all.filter((_, i) => i % sn === si - 1);
if (args.ids) {
	const want = new Set(args.ids.split(","));
	items = all.filter((x) => want.has(x.question_id));
}
if (args.sample) items = items.filter((_, i) => i % Number(args.sample) === 0);
if (args.limit) items = items.slice(0, Number(args.limit));

const split = args.dataset.includes("_m") ? "m" : "s";
const modelSlug = args.model.replace(/[^A-Za-z0-9.-]+/g, "_");
const outDir = resolve(ROOT, args.out ?? join("results", `lme-${split}_${modelSlug}_s${si}of${sn}_${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "")}`));
const runsDir = join(outDir, "runs");
const workDir = join(outDir, "work");
mkdirSync(runsDir, { recursive: true });

console.log(`LongMemEval-${split.toUpperCase()}: ${items.length} questions, model ${args.model}, concurrency ${args.concurrency} -> ${outDir}`);
const startedAt = new Date().toISOString();
let done = 0;

const records = await pool(items, Number(args.concurrency), async (item) => {
	const recordPath = join(runsDir, `${item.question_id}.json`);
	if (existsSync(recordPath)) {
		const prev = JSON.parse(readFileSync(recordPath, "utf8"));
		if (!prev.error) return prev; // resume
	}
	const dir = join(workDir, item.question_id);
	const cwd = join(dir, "workspace");
	mkdirSync(cwd, { recursive: true });
	const dbPath = join(dir, "memory.db");
	const t0 = Date.now();
	const ing = ingest(item, dbPath);
	const ingestMs = Date.now() - t0;
	const run = await runPi({
		prompts: [`Current date: ${item.question_date}\n\nQuestion: ${item.question}`],
		model: args.model,
		tools: MEMORY_TOOLS,
		thinking: args.thinking,
		appendSystemPrompt: APPEND_PROMPT,
		cwd,
		env: {
			...process.env,
			PI_MEMORY_DB: dbPath,
			PI_MEMORY_SCOPE: "past", // the question session itself is logged too; keep it out of search
			PI_CODING_AGENT_SESSION_DIR: join(dir, "sessions"),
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
		error: run.exitCode !== 0 || run.timedOut || !run.answer ? (run.timedOut ? "timeout" : run.stderr || "no answer") : undefined,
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
	shard: args.shard,
	sample: args.sample ?? null,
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
