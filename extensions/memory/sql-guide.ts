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

export function sqlGuideText(version: string): { description: string; guidelines: string[] } {
	return version === "2"
		? { description: SQL_GUIDE_DESCRIPTION_V2, guidelines: SQL_GUIDE_GUIDELINES_V2 }
		: { description: SQL_GUIDE_DESCRIPTION, guidelines: SQL_GUIDE_GUIDELINES };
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
