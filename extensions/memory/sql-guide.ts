// SQL-guide mode for sessions_query (PI_MEMORY_SQL_GUIDE=1): a description with worked examples, so that
// SQL can be the agent's only memory tool, and a result format that never hides how much was cut.

import { SCHEMA_DESCRIPTION } from "./store.ts";

export const SQL_GUIDE_DESCRIPTION = `Run one read-only SQL SELECT (or WITH) over the memory database: the verbatim log of every past session. Sessions are conversations; sessions.started_at is when each happened.
${SCHEMA_DESCRIPTION}

Full-text search uses FTS5 (porter stemming, so plant matches plants). In MATCH, bare words are ANDed; use OR for synonyms, prefix* for word stems, "double quotes" for phrases or any word with punctuation. bm25(events_fts) is a score where lower is better, and snippet() only work in a query with MATCH.

Examples:
-- best matches, with excerpts
SELECT e.session_id, s.started_at, e.seq, e.role, snippet(events_fts, 0, '[', ']', ' … ', 24) AS excerpt
FROM events_fts JOIN events e ON e.id = events_fts.rowid JOIN sessions s ON s.id = e.session_id
WHERE events_fts MATCH 'plant* OR succulent OR "peace lily"' ORDER BY bm25(events_fts) LIMIT 30;
-- every matching user message in full, in date order (the whole history of a topic in one query)
SELECT s.started_at, e.session_id, e.seq, e.content
FROM events_fts JOIN events e ON e.id = events_fts.rowid JOIN sessions s ON s.id = e.session_id
WHERE events_fts MATCH 'gym OR yoga OR zumba OR class*' AND e.role = 'user' ORDER BY s.started_at, e.seq;
-- how many sessions mention a topic, and when
SELECT e.session_id, s.started_at, COUNT(*) AS hits
FROM events_fts JOIN events e ON e.id = events_fts.rowid JOIN sessions s ON s.id = e.session_id
WHERE events_fts MATCH 'bake* OR baking OR cake OR bread' GROUP BY e.session_id ORDER BY s.started_at;
-- read one whole session (assistant replies can be long: substr() keeps it short)
SELECT seq, role, CASE WHEN role = 'assistant' THEN substr(content, 1, 600) ELSE content END AS content
FROM events WHERE session_id = '<id>' ORDER BY seq;

At most 200 rows are returned and each value is cut at 4000 characters; a cut result always ends with a line saying how much is missing.`;

export const SQL_GUIDE_GUIDELINES = [
	"Answer questions about the past from memory with sessions_query. Start broad (OR of synonyms and prefix* stems), then fetch every relevant user message in date order, or read the relevant sessions whole, before answering.",
	"Zero rows means the query was too narrow, not that the fact is absent: try other words, OR and prefix* before saying memory does not contain it.",
	"If a result ends with a line saying rows or text were cut, it is incomplete: narrow the query, select fewer columns or use substr(), and query again.",
];

// Version 2 (2026-12-09), from the analysis of failed counting questions in the version-1 runs.
// Its examples are software-project topics on purpose: version 1's examples (plants, gym classes, baking)
// overlapped LongMemEval topics; on the 53 questions sharing those words, sql and base passed equally often.
// - user messages are short (median ~290 chars), so every example returns them in full; excerpts only for
//   assistant replies. Counting from an excerpt missed facts stated in an aside elsewhere in the message.
// - people name individual things (Uber Eats, a Northern Flicker), not the category the question uses, so
//   before a count, total or list answer the agent searches for the specific things by name.
export const SQL_GUIDE_DESCRIPTION_V2 = `Run one read-only SQL SELECT (or WITH) over the memory database: the verbatim log of every past session. Sessions are conversations; sessions.started_at is when each happened.
${SCHEMA_DESCRIPTION}

Full-text search uses FTS5 (porter stemming, so plant matches plants). In MATCH, bare words are ANDed; use OR for synonyms, prefix* for word stems, "double quotes" for phrases or any word with punctuation. bm25(events_fts) is a score where lower is better, and snippet() only work in a query with MATCH.

User messages are short: select them in full. The fact you need is often an aside in a message about something else ("by the way, I just ..."), so an excerpt can miss it. Use snippet() or substr() only for assistant replies, which can be long.

Examples:
-- best matches: user messages in full, assistant replies as excerpts
SELECT e.session_id, s.started_at, e.seq, e.role,
       CASE WHEN e.role = 'user' THEN e.content ELSE snippet(events_fts, 0, '[', ']', ' … ', 24) END AS text
FROM events_fts JOIN events e ON e.id = events_fts.rowid JOIN sessions s ON s.id = e.session_id
WHERE events_fts MATCH 'migrat* OR schema OR "foreign key"' ORDER BY bm25(events_fts) LIMIT 30;
-- every matching user message in full, in date order (the whole history of a topic in one query)
SELECT s.started_at, e.session_id, e.seq, e.content
FROM events_fts JOIN events e ON e.id = events_fts.rowid JOIN sessions s ON s.id = e.session_id
WHERE events_fts MATCH 'deploy* OR release* OR rollback OR hotfix' AND e.role = 'user' ORDER BY s.started_at, e.seq;
-- search for specific things by name, not only the category word (here: which CI services were used)
SELECT s.started_at, e.session_id, e.seq, e.content
FROM events_fts JOIN events e ON e.id = events_fts.rowid JOIN sessions s ON s.id = e.session_id
WHERE events_fts MATCH 'ci OR pipeline* OR "github actions" OR jenkins OR circleci OR buildkite OR travis'
  AND e.role = 'user' ORDER BY s.started_at, e.seq;
-- read one whole session (assistant replies shortened)
SELECT seq, role, CASE WHEN role = 'assistant' THEN substr(content, 1, 600) ELSE content END AS content
FROM events WHERE session_id = '<id>' ORDER BY seq;

At most 200 rows are returned and each value is cut at 4000 characters; a cut result always ends with a line saying how much is missing.`;

export const SQL_GUIDE_GUIDELINES_V2 = [
	"Answer questions about the past from memory with sessions_query. Start broad (OR of synonyms and prefix* stems), then fetch every relevant user message in full, in date order, before answering.",
	"Never count or answer from an excerpt: if a fact may be in a message you only saw part of, select that message in full.",
	"Before answering a count, a total or a list: people mention individual things by name (a product, a brand, a title, a place, a person), not by the category the question uses. Write down the specific things it could be that your queries have not covered yet, and search for those by name.",
	"Zero rows means the query was too narrow, not that the fact is absent: try other words, OR and prefix* before saying memory does not contain it.",
	"If a result ends with a line saying rows or text were cut, it is incomplete: narrow the query, select fewer columns or use substr(), and query again.",
];

// Context offloading (Stage 2): the older part of the current conversation leaves the context and is
// queryable in memory instead.
export const OFFLOAD_DESCRIPTION =
	"\n\nThe current conversation is also logged here as it happens. When it grows long, its older part is moved out of your context, and a note starting [Memory: ...] marks where. The moved events are then in events under this session's id, and in the view current_events (same columns as events); events still in your context are not. Tool output shown as [offloaded to memory: ...] can be read the same way, by its seq.";
export const OFFLOAD_GUIDELINES = [
	"If the conversation mentions something you no longer see (an earlier file, error, decision, value or request), look it up in current_events with sessions_query instead of guessing or redoing the work.",
	"Use memory_pin for a short note that must stay in view however long the conversation gets (the current plan, a decision, a constraint); memory_unpin when it no longer applies.",
];

export function sqlGuideText(version: string, offload = false): { description: string; guidelines: string[] } {
	const base = sqlGuideBase(version);
	return offload ? { description: base.description + OFFLOAD_DESCRIPTION, guidelines: [...base.guidelines, ...OFFLOAD_GUIDELINES] } : base;
}

function sqlGuideBase(version: string): { description: string; guidelines: string[] } {
	if (version === "3") return { description: SQL_GUIDE_DESCRIPTION_V3, guidelines: SQL_GUIDE_GUIDELINES_V3 };
	return version === "2"
		? { description: SQL_GUIDE_DESCRIPTION_V2, guidelines: SQL_GUIDE_GUIDELINES_V2 }
		: { description: SQL_GUIDE_DESCRIPTION, guidelines: SQL_GUIDE_GUIDELINES };
}

// Version 3 (2026-12-09): version 2 plus two tool-side steps for results over the output limit, from
// replaying cut queries on LongMemEval-M: ~40% of an overflowing result's text came from messages over
// 1000 characters (evidence almost never is), and one broad OR term matched a median 39% of rows.
// Results within the limit are returned exactly as in version 2.
const V2_LIMITS =
	"At most 200 rows are returned and each value is cut at 4000 characters; a cut result always ends with a line saying how much is missing.";
export const SQL_GUIDE_DESCRIPTION_V3 = SQL_GUIDE_DESCRIPTION_V2.replace(
	V2_LIMITS,
	"At most 200 rows are returned and each value is cut at 4000 characters. If a result is larger than the output limit, messages over 1000 characters are shortened to the sentences that contain your search words (marked; select that message alone to read it whole). If it is still too large, it is cut and ends with a report: total rows, sessions, date range and how many rows each search term matched. Then drop or narrow the broadest terms, add AND terms or a date range, and query again.",
);
export const SQL_GUIDE_GUIDELINES_V3 = [
	...SQL_GUIDE_GUIDELINES_V2.slice(0, -1),
	"If a result is cut, it is incomplete: use its per-term row counts to drop or narrow the broadest terms (or add a date range) and query again; never answer a count or a list from a cut result.",
];

export const LONG_MESSAGE = 1000;

/** The words and phrases of every MATCH '...' in a query, without FTS5 operators. */
export function matchTerms(sql: string): string[] {
	const out: string[] = [];
	for (const m of sql.matchAll(/MATCH\s+'((?:[^']|'')*)'/gi)) {
		const q = m[1].replace(/''/g, "'");
		for (const t of q.matchAll(/"([^"]+)"|([^\s()",]+)/g)) {
			const term = (t[1] ?? t[2]).replace(/^[a-z_]+:/i, "").trim();
			if (!term || /^(AND|OR|NOT|NEAR)$/.test(term) || /^\d+$/.test(term) || /^NEAR\b/.test(term)) continue;
			if (!out.includes(term)) out.push(term);
		}
	}
	return out;
}

/** Case-insensitive prefix match at a word start, roughly what porter stemming plus prefix* would match. */
export function termRegex(term: string): RegExp {
	const body = term.replace(/\*$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+");
	return new RegExp(`\\b${body}`, "i");
}

/** A message over LONG_MESSAGE chars, reduced to its sentences with a search word (and one neighbour each side). */
export function shortenLong(text: string, terms: RegExp[]): string {
	if (text.length <= LONG_MESSAGE) return text;
	const sentences = text.split(/(?<=[.!?])\s+|\n+/).filter((s) => s.trim());
	const keep = new Set<number>();
	sentences.forEach((s, i) => {
		if (terms.some((rx) => rx.test(s))) for (const j of [i - 1, i, i + 1]) if (j >= 0 && j < sentences.length) keep.add(j);
	});
	const head = `[long message, ${text.length} chars: only sentences with your search words]`;
	if (keep.size === 0) return `${head} ${text.slice(0, 300)} …`;
	const parts: string[] = [];
	let prev = -2;
	for (const i of [...keep].sort((a, b) => a - b)) {
		parts.push(i === prev + 1 ? sentences[i] : `… ${sentences[i]}`);
		prev = i;
	}
	const body = parts.join(" ");
	return `${head} ${body.length > 1500 ? `${body.slice(0, 1500)} …` : body}`;
}

/** Collects, over every matching row, what the overflow report needs. */
export class OverflowStats {
	private sessions = new Set<string>();
	private first: string | undefined;
	private last: string | undefined;
	private counts: number[];
	private rxs: RegExp[];
	readonly terms: string[];
	constructor(terms: string[]) {
		this.terms = terms;
		this.rxs = terms.map(termRegex);
		this.counts = terms.map(() => 0);
	}
	visit = (row: Record<string, unknown>) => {
		const keys = Object.keys(row);
		const sk = keys.find((k) => /^session_id$/i.test(k)) ?? keys.find((k) => /session/i.test(k));
		if (sk && row[sk] != null) this.sessions.add(String(row[sk]));
		const dk = keys.find((k) => /started_at/i.test(k)) ?? keys.find((k) => /^(ts|date)$/i.test(k));
		const d = dk && row[dk] != null ? String(row[dk]).slice(0, 10) : undefined;
		if (d) {
			if (!this.first || d < this.first) this.first = d;
			if (!this.last || d > this.last) this.last = d;
		}
		const text = keys.map((k) => (typeof row[k] === "string" ? (row[k] as string) : "")).join(" ");
		this.rxs.forEach((rx, i) => {
			if (rx.test(text)) this.counts[i]++;
		});
	};
	report(): string {
		const parts: string[] = [];
		if (this.sessions.size) parts.push(`${this.sessions.size} sessions`);
		if (this.first) parts.push(`${this.first} → ${this.last}`);
		const terms = this.terms
			.map((t, i) => [t, this.counts[i]] as const)
			.sort((a, b) => b[1] - a[1])
			.slice(0, 15)
			.map(([t, n]) => `${t} ${n}`);
		return [parts.length ? `All rows: ${parts.join(", ")}.` : "", terms.length ? `Rows per search term: ${terms.join(", ")}.` : ""].filter(Boolean).join(" ");
	}
}

/** Version 3 output: version 2 when it fits; else long messages shortened; else cut with an overflow report. */
export function formatSqlResultV3(
	res: { columns: string[]; rows: Record<string, unknown>[]; totalRows: number },
	terms: string[],
	stats?: OverflowStats,
): string {
	const { columns, rows, totalRows } = res;
	if (rows.length === 0) return `(0 rows)  columns: ${columns.join(", ")}`;
	const flat = (v: unknown) => (v === null || v === undefined ? "NULL" : String(v).replace(/\s+/g, " "));
	const clip = (s: string) => (s.length <= CELL_MAX ? s : `${s.slice(0, CELL_MAX)} …[+${s.length - CELL_MAX} chars]`);
	const full = rows.map((r) => columns.map((c) => clip(flat(r[c]))).join("\t"));
	const fullSize = columns.join("\t").length + full.reduce((a, l) => a + l.length + 1, 0);
	if (totalRows === rows.length && fullSize <= OUTPUT_MAX) return formatSqlResult(res);
	const rxs = terms.map(termRegex);
	let shortened = 0;
	const lines = [columns.join("\t")];
	let size = lines[0].length;
	let shown = 0;
	for (const r of rows) {
		const line = columns
			.map((c) => {
				const s = flat(r[c]);
				if (s.length <= LONG_MESSAGE) return s;
				shortened++;
				return clip(shortenLong(s, rxs));
			})
			.join("\t");
		if (shown > 0 && size + line.length + 1 > OUTPUT_MAX) break;
		lines.push(line);
		size += line.length + 1;
		shown++;
	}
	const note = shortened ? `; messages over ${LONG_MESSAGE} characters were shortened to the sentences with your search words` : "";
	if (shown < totalRows) {
		const total = totalRows >= 10_000 ? "10,000+" : String(totalRows);
		const why = shown < rows.length ? "the output size limit" : "the 200-row limit";
		lines.push(
			`… CUT: showing ${shown} of ${total} rows (${why})${note}. ${stats?.report() ?? ""} Drop or narrow the broadest terms, add AND terms or a date range, and query again.`.replace(/\s+/g, " "),
		);
	} else {
		lines.push(`(${shown} row${shown === 1 ? "" : "s"}${note})`);
	}
	return lines.join("\n");
}

export const SQL_ERROR_HINT =
	"Hint: put any MATCH word with punctuation in double quotes, e.g. MATCH '\"co-op\" OR \"5k\"'; bm25() and snippet() need a MATCH in the same query; the tables are sessions, events and events_fts.";

const CELL_MAX = 4000;
const OUTPUT_MAX = 38_000;

export function formatSqlResult(res: { columns: string[]; rows: Record<string, unknown>[]; totalRows: number }): string {
	const { columns, rows, totalRows } = res;
	if (rows.length === 0) return `(0 rows)  columns: ${columns.join(", ")}`;
	const cell = (v: unknown) => {
		if (v === null || v === undefined) return "NULL";
		const s = String(v).replace(/\s+/g, " ");
		return s.length <= CELL_MAX ? s : `${s.slice(0, CELL_MAX)} …[+${s.length - CELL_MAX} chars]`;
	};
	const lines = [columns.join("\t")];
	let size = lines[0].length;
	let shown = 0;
	for (const r of rows) {
		const line = columns.map((c) => cell(r[c])).join("\t");
		if (shown > 0 && size + line.length + 1 > OUTPUT_MAX) break;
		lines.push(line);
		size += line.length + 1;
		shown++;
	}
	const total = totalRows >= 10_000 ? "10,000+" : String(totalRows);
	if (shown < totalRows) {
		const why = shown < rows.length ? "the output size limit" : "the 200-row limit";
		lines.push(`… CUT: showing ${shown} of ${total} rows (${why}). Narrow the query, select fewer columns or use substr(), and query again.`);
	} else {
		lines.push(`(${shown} row${shown === 1 ? "" : "s"})`);
	}
	return lines.join("\n");
}
