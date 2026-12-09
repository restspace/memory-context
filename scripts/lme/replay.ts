// Retrieval diagnostic for a LongMemEval run: rebuild each question's memory DB (no LLM cost), replay the
// agent's own sessions_search / sessions_read calls, and measure how much of the labelled evidence
// (answer_session_ids, turns with has_answer) those calls actually surfaced.
//
//   node scripts/lme/replay.ts --run-dir results/lme-s-luna-full1 [--ids a,b] [--out replay.json] [--format grouped]
//
// "hit" = the evidence turn appeared in a search result; "full" = its whole text was shown in the result
// (--format grouped shows user turns in full); "read" = it was inside a sessions_read range;
// "seen" = full or read, i.e. the agent had the evidence text in front of it;
// "ifReadAll" = the ceiling if the agent had read every session its searches surfaced.
// --format replays the same queries under another search layout (limit is then read as sessions).

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { type SearchFormat, showsFull } from "../../extensions/memory/format.ts";
import { MemoryStore, type SearchHit } from "../../extensions/memory/store.ts";
import { ROOT } from "../lib/pi.ts";
import { lmeIngest } from "./ingest.ts";

const { values: args } = parseArgs({
	options: {
		"run-dir": { type: "string" },
		dataset: { type: "string", default: "data/longmemeval_s_cleaned.json" },
		ids: { type: "string" },
		out: { type: "string" },
		format: { type: "string", default: "flat" },
	},
});
if (!args["run-dir"]) throw new Error("--run-dir is required");
const runDir = resolve(args["run-dir"]);
const data: any[] = JSON.parse(readFileSync(resolve(ROOT, args.dataset), "utf8"));
const byId = new Map(data.map((d) => [d.question_id, d]));
const want = args.ids ? new Set(args.ids.split(",")) : undefined;
const fmt: SearchFormat =
	args.format === "grouped"
		? { layout: "grouped", userFull: true, userMaxChars: 800, hint: false }
		: { layout: "flat", userFull: false, userMaxChars: 800, hint: false };
const tmp = mkdtempSync(join(tmpdir(), "lme-replay-"));
const runSummary = existsSync(join(runDir, "summary.json")) ? JSON.parse(readFileSync(join(runDir, "summary.json"), "utf8")) : {};
const opaqueIds = runSummary.sessionIds === "opaque";

const rows: any[] = [];
for (const f of readdirSync(join(runDir, "runs")).sort()) {
	const run = JSON.parse(readFileSync(join(runDir, "runs", f), "utf8"));
	if (want && !want.has(run.question_id)) continue;
	const item = byId.get(run.question_id);
	const grade = existsSync(join(runDir, "grades", f)) ? JSON.parse(readFileSync(join(runDir, "grades", f), "utf8")) : {};
	const dbPath = join(tmp, "m.db");
	// evidence: Map<sessionId, Set<seq>> of has_answer turns; the run's own id scheme, so its tool calls resolve
	const { evidence, answerSessions } = lmeIngest(item, dbPath, { opaqueIds });
	const store = new MemoryStore(dbPath);
	const evSessions = answerSessions;
	const key = (s: string, q: number) => `${s}#${q}`;
	const evTurns = new Set<string>();
	for (const [s, seqs] of evidence) for (const q of seqs) evTurns.add(key(s, q));
	const hitTurns = new Set<string>(), fullTurns = new Set<string>(), readTurns = new Set<string>(), hitSessions = new Set<string>(), readSessions = new Set<string>();
	let searches = 0, zeroHit = 0, orFallback = 0, hitsTotal = 0;
	for (const c of run.tool_calls) {
		const a: any = c.args ?? {};
		try {
			if (c.name === "sessions_search") {
				searches++;
				const only = a.session_id ? store.resolveSessionId(a.session_id) : undefined;
				const filter = { sessionId: only, role: a.role, kind: a.kind, since: a.since, until: a.until };
				let hits: SearchHit[], mode: string;
				if (fmt.layout === "grouped") {
					const res = store.searchGrouped(String(a.query ?? ""), { ...filter, sessions: a.limit });
					(hits = res.groups.flatMap((g) => g.hits)), (mode = res.mode);
					for (const g of res.groups) hitSessions.add(g.sessionId); // listed, even if the evidence turn is not among its top hits
				} else {
					const res = store.search(String(a.query ?? ""), { ...filter, limit: a.limit });
					(hits = res.hits), (mode = res.mode);
				}
				if (mode === "or") orFallback++;
				if (!hits.length) zeroHit++;
				hitsTotal += hits.length;
				for (const h of hits) {
					hitSessions.add(h.sessionId);
					hitTurns.add(key(h.sessionId, h.seq));
					if (showsFull(h, fmt)) fullTurns.add(key(h.sessionId, h.seq));
				}
			} else if (c.name === "sessions_read") {
				const id = store.resolveSessionId(String(a.session_id));
				if (!id) continue;
				const from = Math.max(0, Math.floor(a.from_seq)), to = Math.min(Math.floor(a.to_seq), from + 200);
				const evs = store.read(id, from, to);
				if (evs.length) readSessions.add(id);
				for (const e of evs) readTurns.add(key(id, e.seq));
			}
		} catch {
			/* invalid call in the original run too */
		}
	}
	store.close();
	rmSync(dbPath, { force: true });
	const count = (s: Set<string>, of: Set<string>) => [...of].filter((x) => s.has(x)).length;
	rows.push({
		question_id: run.question_id,
		type: run.question_type,
		passed: !!grade.passed,
		calls: run.tool_calls.length,
		searches,
		zeroHit,
		orFallback,
		meanHits: searches ? hitsTotal / searches : 0,
		evSessions: evSessions.size,
		evSessionsHit: count(hitSessions, evSessions as Set<string>),
		evSessionsRead: count(readSessions, evSessions as Set<string>),
		evTurns: evTurns.size,
		evTurnsHit: count(hitTurns, evTurns),
		evTurnsRead: count(readTurns, evTurns),
		evTurnsFull: count(fullTurns, evTurns),
		evTurnsSeen: count(new Set([...fullTurns, ...readTurns]), evTurns),
		// Ceiling: the evidence the agent would have had if it read in full every session its searches surfaced.
		evTurnsReadAll: [...evTurns].filter((t) => readTurns.has(t) || hitSessions.has(t.slice(0, t.lastIndexOf("#")))).length,
	});
}
rmSync(tmp, { recursive: true, force: true });
if (args.out) writeFileSync(args.out, JSON.stringify(rows, null, 2));

// Summary: evidence coverage for passed vs failed questions, and the multi-session ones.
const agg = (rs: any[]) => {
	const s = (k: string) => rs.reduce((a, r) => a + r[k], 0);
	return {
		n: rs.length,
		calls: +(s("calls") / Math.max(1, rs.length)).toFixed(1),
		evSessHit: +(s("evSessionsHit") / Math.max(1, s("evSessions"))).toFixed(3),
		evSessRead: +(s("evSessionsRead") / Math.max(1, s("evSessions"))).toFixed(3),
		evTurnHit: +(s("evTurnsHit") / Math.max(1, s("evTurns"))).toFixed(3),
		evTurnRead: +(s("evTurnsRead") / Math.max(1, s("evTurns"))).toFixed(3),
		evTurnFull: +(s("evTurnsFull") / Math.max(1, s("evTurns"))).toFixed(3),
		evTurnSeen: +(s("evTurnsSeen") / Math.max(1, s("evTurns"))).toFixed(3),
		allEvTurnsSeen: +(rs.filter((r) => r.evTurnsSeen === r.evTurns).length / Math.max(1, rs.length)).toFixed(3),
		allEvIfReadAll: +(rs.filter((r) => r.evTurnsReadAll === r.evTurns).length / Math.max(1, rs.length)).toFixed(3),
		allEvSessRead: +(rs.filter((r) => r.evSessionsRead === r.evSessions).length / Math.max(1, rs.length)).toFixed(3),
	};
};
const groups: Record<string, any[]> = { all: rows, passed: rows.filter((r) => r.passed), failed: rows.filter((r) => !r.passed) };
for (const t of [...new Set(rows.map((r) => r.type))].sort()) {
	groups[`${t} pass`] = rows.filter((r) => r.type === t && r.passed);
	groups[`${t} fail`] = rows.filter((r) => r.type === t && !r.passed);
}
console.table(Object.fromEntries(Object.entries(groups).filter(([, v]) => v.length).map(([k, v]) => [k, agg(v)])));
