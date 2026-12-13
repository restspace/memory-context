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
//   oline32     off32 with the coding runs' outline mode: old turns dropped whole (no stubs), the marker lists
//               them one line per message (user and assistant, cut to 160 chars, with seq) within 1.5k tokens
//               instead of quoting the user's messages in full
//   compact32-mem  compact32 plus memory: the history stays in the event log and sessions_query searches it
//               (compaction + a memory system, as Hermes does it); same recall cue as offload's marker
//   roll32      fair compaction: a rolling fact-preserving summary updated every ~20k tokens of history (as
//               repeated compaction at a 32k threshold would), then summary + 12k recent tokens, no tools.
//               See rolling-summary.ts. S only.
//
//   off0        near-zero window (cut down to 1k tokens when the 32k limit is crossed, no user messages in the marker): context is the marker,
//               the last turn and the question; everything else must be assembled by search
//   off32-mix   off32 plus a second, unrelated workstream (another question's haystack, same type) in the
//               same memory DB under its own session id; search scoped to this stream (current_events)
//   off32-map   off32 plus memory_map: matching past conversations are read in full by parallel model
//               calls (contexts assembled from the store), and only their extracts return to the agent
//   off32-maponly  memory_map as the only recall tool (the agent never reads search results itself)
//   off32-mixall  the same store with no scoping: current_events shows both streams (PI_MEMORY_CURRENT_SHARED)
//
//   node scripts/lme/continuous.ts --arm off32 --types multi-session,knowledge-update --out results/lmec-s-off32-r1
//   node scripts/lme/grade.ts --run-dir results/lmec-s-off32-r1
//
// Output layout matches run.ts (runs/<question_id>.json, summary.json), so grade.ts and compare.ts apply.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { estimateTokens, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ROOT, addUsage, emptyUsage, type PiRun, pool, runPi } from "../lib/pi.ts";
import { buildContinuous, continuousMessages, type PresetCompaction } from "./continuous-session.ts";
import { planRolling, rollingPrompt, serializeChunk } from "./rolling-summary.ts";
import type { Item } from "./ingest.ts";
import { RECALL_HINT } from "../../extensions/memory/offload.ts";

interface Arm {
	tools: string[];
	env: Record<string, string>;
	/** pi compaction: off, or on at this many tokens, keeping this many recent tokens. */
	compaction?: { threshold: number; keepRecent: number };
	/** Rolling summary written by the harness before pi resumes (fair compaction baseline). */
	rolling?: { chunk: number; keepRecent: number; thinking: string };
	prompt: "plain" | "offload" | "offloadAll" | "offloadMap" | "offloadMapOnly" | "compactMem";
	/** Add another workstream's history to the memory DB (see OtherStream). */
	mix?: boolean;
}

const offload = (high: number, extra: Record<string, string> = {}): Arm => ({
	tools: ["sessions_query"],
	env: { PI_MEMORY_OFFLOAD: "1", PI_MEMORY_OFFLOAD_HIGH: String(high), PI_MEMORY_OFFLOAD_PIN_FIRST: "0", ...extra },
	prompt: "offload",
});

export const ARMS: Record<string, Arm> = {
	full: { tools: [], env: { PI_MEMORY_TOOLS: "0" }, prompt: "plain" },
	compact32: { tools: [], env: { PI_MEMORY_TOOLS: "0" }, compaction: { threshold: 32_000, keepRecent: 12_000 }, prompt: "plain" },
	"compact32-mem": { tools: ["sessions_query"], env: { PI_MEMORY_SQL_GUIDE: "3" }, compaction: { threshold: 32_000, keepRecent: 12_000 }, prompt: "compactMem" },
	off64: offload(64_000),
	off32: offload(32_000),
	off16: offload(16_000),
	"off32-nouser": offload(32_000, { PI_MEMORY_OFFLOAD_USER: "none" }),
	oline32: offload(32_000, { PI_MEMORY_OFFLOAD_MIDDLE: "outline", PI_MEMORY_OFFLOAD_OUTLINE: "1500", PI_MEMORY_OFFLOAD_USER: "none" }),
	off0: offload(32_000, { PI_MEMORY_OFFLOAD_LOW: "1000", PI_MEMORY_OFFLOAD_USER: "none" }),
	"off32-mix": { ...offload(32_000), mix: true },
	"off32-map": { ...offload(32_000, { PI_MEMORY_MAP: "1" }), tools: ["sessions_query", "memory_map"], prompt: "offloadMap" },
	"off32-maponly": { ...offload(32_000, { PI_MEMORY_MAP: "1" }), tools: ["memory_map"], prompt: "offloadMapOnly" },
	"off32-mixall": { ...offload(32_000, { PI_MEMORY_CURRENT_SHARED: "1" }), mix: true, prompt: "offloadAll" },
	roll32: { tools: [], env: { PI_MEMORY_TOOLS: "0" }, rolling: { chunk: 20_000, keepRecent: 12_000, thinking: "low" }, prompt: "plain" },
};

const PROMPTS: Record<string, string[]> = {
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

// Compaction plus a memory system: the summary replaces the old part, and the whole history stays searchable.
// Carries the same recall cue the offload marker gives (RECALL_HINT), so the two arms differ only in what
// replaces the old part of the context.
PROMPTS.compactMem = [
	PROMPTS.offload[0],
	"Most of it no longer fits in your context: the older part was replaced by a summary. The full history is stored verbatim in memory: use sessions_query (read-only SQL with FTS5 full-text search) on current_events to find the exact evidence there before answering.",
	RECALL_HINT,
	...PROMPTS.offload.slice(2),
];

PROMPTS.offloadAll = [
	PROMPTS.offload[0],
	"Most of it no longer fits in your context: the older part was moved into memory (see the [Memory: ...] note). Memory is shared with your other workstreams, so current_events also holds their history. Use sessions_query (read-only SQL with FTS5 full-text search) on current_events to find the exact evidence there before answering.",
	...PROMPTS.offload.slice(2),
];

PROMPTS.offloadMap = [
	PROMPTS.offload[0],
	"Most of it no longer fits in your context: the older part was moved into memory (see the [Memory: ...] note). Find the exact evidence there before answering, with two tools:",
	"- memory_map reads every matching conversation in full, in parallel, and returns what each says. Start with it whenever the question asks how many, which ones, how much in total, or how something changed over time; give it a broad match covering every way the topic could have come up.",
	"- sessions_query (read-only SQL with FTS5 full-text search on current_events) finds single facts and checks details.",
	...PROMPTS.offload.slice(2),
];

PROMPTS.offloadMapOnly = [
	PROMPTS.offload[0],
	"Most of it no longer fits in your context: the older part was moved into memory (see the [Memory: ...] note). Use memory_map to find the evidence there before answering: it reads every matching conversation in full, in parallel, and returns what each says about your task. Give it a broad match covering every way the topic could have come up, and call it again with other terms if something is missing.",
	...PROMPTS.offload.slice(2),
];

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
		// Model for the rolling-summary calls (roll32); defaults to --model. A cheap summarizer is how
		// production harnesses do it.
		"summary-model": { type: "string" },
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
if (split === "m" && (args.arm === "full" || arm.compaction || arm.rolling)) {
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
	// Fair compaction arm: summarize the history chunk by chunk before pi resumes.
	let preset: PresetCompaction | undefined;
	let rolling: { chunks: number; summaryChars: number; firstKept: number; error?: string } | undefined;
	let rollUsage = emptyUsage();
	let rollEvidence: number[] = [];
	if (arm.rolling) {
		const { messages, evidence } = continuousMessages(item);
		const plan = planRolling(messages, messages.map((m) => estimateTokens(m)), arm.rolling.chunk, arm.rolling.keepRecent);
		const sdir = join(dir, "summarize");
		mkdirSync(sdir, { recursive: true });
		let summary: string | undefined;
		let error: string | undefined;
		for (const [k, [a, b]] of plan.chunks.entries()) {
			// The prompt (~80k chars) is far over Windows' command-line limit: pass it as an @file.
			const promptFile = join(sdir, `prompt-${k}.md`);
			writeFileSync(promptFile, rollingPrompt(summary, serializeChunk(messages.slice(a, b))));
			const r = await runPi({
				prompts: [`@${promptFile}`, "Follow the instructions in the attached file."],
				model: args["summary-model"] ?? args.model,
				tools: [],
				thinking: arm.rolling.thinking,
				cwd: sdir,
				env: { ...process.env, PI_MEMORY_TOOLS: "0", PI_MEMORY_DB: join(sdir, "memory.db"), PI_CODING_AGENT_SESSION_DIR: join(sdir, "sessions") },
				logFile: join(dir, `summary-${k}.jsonl`),
				timeoutMs: Number(args.timeout) * 1000,
			});
			rollUsage = addUsage(rollUsage, r.usage);
			if (r.runaway || r.timedOut || r.exitCode !== 0 || !r.answer.trim()) {
				error = `summary ${k} failed: ${r.runaway ? "runaway" : r.timedOut ? "timeout" : r.stderr.slice(0, 200) || "no answer"}`;
				break;
			}
			summary = r.answer.trim();
		}
		rolling = { chunks: plan.chunks.length, summaryChars: summary?.length ?? 0, firstKept: plan.firstKept, error };
		rollEvidence = evidence.filter((i) => i >= plan.firstKept);
		if (summary && !error) preset = { summary, firstKept: plan.firstKept, tokensBefore: plan.tokensBefore };
	}
	const t0 = Date.now();
	// The other workstream: the next question of the same type (cyclic), under an opaque session id.
	let other: { item: Item; sessionId: string } | undefined;
	if (arm.mix) {
		const same = all.filter((x) => x.question_type === item.question_type);
		const partner = same[(same.findIndex((x) => x.question_id === item.question_id) + 1) % same.length];
		other = { item: loadItem(partner), sessionId: createHash("sha256").update(`stream:${partner.question_id}`).digest("hex").slice(0, 16) };
	}
	const built = buildContinuous(item, cwd, join(dir, "sessions"), dbPath, preset, other);
	const buildMs = Date.now() - t0;
	const mapLog = join(dir, "map-usage.jsonl");
	const skipped: PiRun = { answer: "", toolCalls: [], usage: emptyUsage(), exitCode: 0, ms: 0, stderr: "", timedOut: false };
	const run: PiRun = rolling?.error ? skipped : await runPi({
		prompts: [`Current date: ${item.question_date}\n\nQuestion: ${item.question}`],
		model: args.model,
		tools: arm.tools,
		thinking: args.thinking,
		appendSystemPrompt: appendPrompt,
		session: built.sessionFile,
		approve: true, // apply the workspace's .pi/settings.json (compaction on/off for this arm)
		cwd,
		env: { ...process.env, PI_MEMORY_DB: dbPath, PI_CODING_AGENT_SESSION_DIR: join(dir, "sessions"), PI_MEMORY_MAP_LOG: mapLog, ...arm.env },
		logFile: join(dir, "trajectory.jsonl"),
		timeoutMs: Number(args.timeout) * 1000,
	});
	// memory_map's worker calls (outside pi's own usage accounting).
	let mapUsage = emptyUsage();
	let mapCalls = 0;
	let mapFailed = 0;
	if (existsSync(mapLog)) {
		for (const line of readFileSync(mapLog, "utf8").split("\n").filter(Boolean)) {
			const j = JSON.parse(line);
			const u = j.usage ?? {};
			mapCalls++;
			if (j.stop === "error") mapFailed++;
			mapUsage = addUsage(mapUsage, { input: u.input ?? 0, output: u.output ?? 0, cacheRead: u.cacheRead ?? 0, cacheWrite: u.cacheWrite ?? 0, cost: u.cost?.total ?? 0, modelCalls: 1 });
		}
	}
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
		evidence_in_context: offload ? built.evidenceSeqs.filter((s) => s >= offload!.keptFrom).length : rolling ? rollEvidence.length : undefined,
		offload,
		rolling,
		other_stream: other?.item.question_id,
		compactions: run.compactions,
		build_ms: buildMs,
		query_ms: run.ms,
		totals: addUsage(addUsage(run.usage, rollUsage), mapUsage),
		map_calls: mapCalls || undefined,
		tool_calls: run.toolCalls,
		error: rolling?.error
			? rolling.error
			: mapFailed
			? `memory_map: ${mapFailed} of ${mapCalls} worker calls failed`
			: run.runaway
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
	// Keep only the logs (the *.jsonl files at the top: trajectory and summary calls); sessions and DBs are large.
	if (!args["keep-work"]) {
		for (const name of readdirSync(dir)) {
			if (name.endsWith(".jsonl")) continue;
			try {
				rmSync(join(dir, name), { recursive: true, force: true });
			} catch {}
		}
	}
	done++;
	console.log(
		`[${done}/${items.length}] ${item.question_id} ${item.question_type} ${record.error ? `ERROR ${record.error.slice(0, 80)}` : "ok"} ${record.totals.modelCalls} calls $${record.totals.cost.toFixed(4)}` +
			(rolling ? ` summaries ${rolling.chunks} (${rolling.summaryChars} chars), evidence in context ${rollEvidence.length}` : "") +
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
	summaryModel: arm.rolling ? (args["summary-model"] ?? args.model) : undefined,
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
