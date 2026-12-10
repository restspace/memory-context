// Raw event-log memory: an append-only SQLite table with an FTS5 index.
// No pi imports here, so the store can be tested and reused outside pi.

import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

const require = createRequire(import.meta.url);

// node:sqlite prints an ExperimentalWarning on load, which would corrupt the pi TUI.
function loadSqlite(): typeof import("node:sqlite") {
	const original = process.emitWarning;
	process.emitWarning = ((warning: unknown, ...rest: unknown[]) => {
		const text = typeof warning === "string" ? warning : (warning as Error)?.message ?? "";
		if (text.includes("SQLite")) return;
		return (original as (...a: unknown[]) => void).call(process, warning, ...rest);
	}) as typeof process.emitWarning;
	try {
		return require("node:sqlite");
	} finally {
		process.emitWarning = original;
	}
}

const sqlite = loadSqlite();
type Db = InstanceType<typeof sqlite.DatabaseSync>;

export const SCHEMA_VERSION = 1;

/** Tool names whose results are logged but not indexed, so searches don't find earlier searches. */
export const MEMORY_TOOL_NAMES = new Set(["sessions_list", "sessions_search", "sessions_read", "sessions_query"]);

export const SCHEMA_DESCRIPTION = `Tables (SQLite):
  sessions(id TEXT PK, cwd TEXT, started_at TEXT ISO-8601, ended_at TEXT, name TEXT, session_file TEXT, parent_session TEXT)
  events(id INTEGER PK, session_id TEXT, seq INTEGER (order within session, from 0), ts TEXT ISO-8601,
         role TEXT  -- 'user' | 'assistant' | 'tool' | 'custom'
         kind TEXT  -- 'text' | 'thinking' | 'tool_call' | 'tool_result' | 'custom'
         tool_name TEXT, tool_call_id TEXT, is_error INTEGER, content TEXT, meta TEXT JSON, indexed INTEGER)
  events_fts  -- FTS5 index over events.content (rowid = events.id); use: events_fts MATCH '...' and bm25(events_fts)`;

export interface EventInput {
	sessionId: string;
	ts?: string;
	role: "user" | "assistant" | "tool" | "custom";
	kind: "text" | "thinking" | "tool_call" | "tool_result" | "custom";
	toolName?: string;
	toolCallId?: string;
	isError?: boolean;
	content: string;
	meta?: Record<string, unknown>;
}

export interface SessionInput {
	id: string;
	cwd?: string;
	startedAt?: string;
	name?: string;
	sessionFile?: string;
	parentSession?: string;
}

export interface SearchOptions {
	limit?: number;
	sessionId?: string;
	excludeSessionId?: string;
	role?: string;
	kind?: string;
	since?: string;
	until?: string;
	/** "relevance" (BM25, default); "newest"/"oldest": the RECENCY_POOL most relevant matches, ordered by time. */
	order?: "relevance" | "newest" | "oldest";
}

/** How many of the most relevant matches are re-ordered by time for order "newest"/"oldest". */
export const RECENCY_POOL = 50;

export interface SearchHit {
	id: number;
	sessionId: string;
	seq: number;
	ts: string;
	role: string;
	kind: string;
	toolName: string | null;
	snippet: string;
	/** The full event text (the snippet is a short excerpt of it). */
	content: string;
	score: number;
}

export interface SessionGroup {
	sessionId: string;
	startedAt: string | null;
	name: string | null;
	/** Matching events in this session. */
	matches: number;
	/** Rank (1 = best) of this session among all matching sessions, by its best hit. */
	rank: number;
	/** The session's best hits, in seq order. */
	hits: SearchHit[];
}

export interface GroupedSearchResult {
	/** The best-ranked sessions, oldest first. */
	groups: SessionGroup[];
	/** All sessions that match, including those not shown. */
	totalSessions: number;
	/** Matching sessions not shown, with their date range. */
	omitted: { count: number; first: string | null; last: string | null };
	mode: "raw" | "or";
	ftsQuery: string;
}

export interface GroupedSearchOptions extends SearchOptions {
	/** Sessions to show (default 8, max 30). */
	sessions?: number;
	/** Hits shown per session (default 3, max 10). */
	hitsPerSession?: number;
}

export interface SearchResult {
	hits: SearchHit[];
	/** "raw" = query used as FTS5 syntax; "or" = rewritten as OR of quoted terms after an error or zero hits. */
	mode: "raw" | "or";
	ftsQuery: string;
}

export interface EventRow {
	id: number;
	session_id: string;
	seq: number;
	ts: string;
	role: string;
	kind: string;
	tool_name: string | null;
	tool_call_id: string | null;
	is_error: number;
	content: string;
	meta: string | null;
}

export interface SessionSummary {
	id: string;
	cwd: string | null;
	started_at: string | null;
	ended_at: string | null;
	name: string | null;
	events: number;
	first_user: string | null;
}

/** Cap stored content per event; raw logs are the point, but a 50 MB tool dump is not. */
const MAX_EVENT_CHARS = 1_000_000;

export class MemoryStore {
	readonly path: string;
	private db: Db;
	private ro: Db | undefined;
	private roExcluded: string | undefined;
	private nextSeq = new Map<string, number>();

	constructor(path: string) {
		this.path = path;
		if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
		this.db = new sqlite.DatabaseSync(path);
		this.db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;");
		this.migrate();
	}

	private migrate() {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
			CREATE TABLE IF NOT EXISTS sessions (
				id TEXT PRIMARY KEY,
				cwd TEXT,
				started_at TEXT,
				ended_at TEXT,
				name TEXT,
				session_file TEXT,
				parent_session TEXT
			);
			CREATE TABLE IF NOT EXISTS events (
				id INTEGER PRIMARY KEY,
				session_id TEXT NOT NULL,
				seq INTEGER NOT NULL,
				ts TEXT NOT NULL,
				role TEXT NOT NULL,
				kind TEXT NOT NULL,
				tool_name TEXT,
				tool_call_id TEXT,
				is_error INTEGER NOT NULL DEFAULT 0,
				content TEXT NOT NULL,
				meta TEXT,
				indexed INTEGER NOT NULL DEFAULT 1,
				UNIQUE (session_id, seq)
			);
			CREATE INDEX IF NOT EXISTS events_session_ts ON events (session_id, ts);
			CREATE VIRTUAL TABLE IF NOT EXISTS events_fts USING fts5(
				content,
				content = 'events',
				content_rowid = 'id',
				tokenize = 'porter unicode61 remove_diacritics 2'
			);
		`);
		this.db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
	}

	upsertSession(s: SessionInput) {
		this.db
			.prepare(
				`INSERT INTO sessions (id, cwd, started_at, name, session_file, parent_session)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT (id) DO UPDATE SET
				   cwd = COALESCE(excluded.cwd, cwd),
				   name = COALESCE(excluded.name, name),
				   session_file = COALESCE(excluded.session_file, session_file),
				   parent_session = COALESCE(excluded.parent_session, parent_session),
				   ended_at = NULL`,
			)
			.run(s.id, s.cwd ?? null, s.startedAt ?? new Date().toISOString(), s.name ?? null, s.sessionFile ?? null, s.parentSession ?? null);
	}

	endSession(id: string, at = new Date().toISOString()) {
		this.db.prepare("UPDATE sessions SET ended_at = ? WHERE id = ?").run(at, id);
	}

	hasSession(id: string): boolean {
		return this.db.prepare("SELECT 1 FROM sessions WHERE id = ?").get(id) !== undefined;
	}

	private seqFor(sessionId: string): number {
		let next = this.nextSeq.get(sessionId);
		if (next === undefined) {
			const row = this.db.prepare("SELECT MAX(seq) AS m FROM events WHERE session_id = ?").get(sessionId) as { m: number | null };
			next = row.m === null ? 0 : row.m + 1;
		}
		this.nextSeq.set(sessionId, next + 1);
		return next;
	}

	/** Append events atomically, in order. Returns their row ids. */
	append(events: EventInput[]): number[] {
		if (events.length === 0) return [];
		const ids: number[] = [];
		const insert = this.db.prepare(
			`INSERT INTO events (session_id, seq, ts, role, kind, tool_name, tool_call_id, is_error, content, meta, indexed)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		const index = this.db.prepare("INSERT INTO events_fts (rowid, content) VALUES (?, ?)");
		this.db.exec("BEGIN IMMEDIATE");
		try {
			for (const e of events) {
				let content = e.content;
				if (content.length > MAX_EVENT_CHARS) {
					content = `${content.slice(0, MAX_EVENT_CHARS)}\n[truncated ${content.length - MAX_EVENT_CHARS} chars]`;
				}
				const indexed = !(e.toolName && MEMORY_TOOL_NAMES.has(e.toolName)) && content.trim().length > 0;
				const r = insert.run(
					e.sessionId,
					this.seqFor(e.sessionId),
					e.ts ?? new Date().toISOString(),
					e.role,
					e.kind,
					e.toolName ?? null,
					e.toolCallId ?? null,
					e.isError ? 1 : 0,
					content,
					e.meta ? JSON.stringify(e.meta) : null,
					indexed ? 1 : 0,
				);
				const id = Number(r.lastInsertRowid);
				if (indexed) index.run(id, content);
				ids.push(id);
			}
			this.db.exec("COMMIT");
		} catch (err) {
			this.db.exec("ROLLBACK");
			this.nextSeq.clear(); // cached sequence numbers may now be ahead of the table
			throw err;
		}
		return ids;
	}

	search(query: string, opts: SearchOptions = {}): SearchResult {
		const r = this.withFallback(query, (q) => {
			const hits = this.runSearch(q, opts);
			return { value: hits, empty: hits.length === 0 };
		});
		return { hits: r.value ?? [], mode: r.mode, ftsQuery: r.ftsQuery };
	}

	/**
	 * Search, then group matches by session: the best-ranked sessions (by their best hit), returned
	 * oldest first, each with its top hits. Every matching session is counted, so callers can say what
	 * was left out.
	 */
	searchGrouped(query: string, opts: GroupedSearchOptions = {}): GroupedSearchResult {
		const want = Math.max(1, Math.min(opts.sessions ?? 8, 30));
		const per = Math.max(1, Math.min(opts.hitsPerSession ?? 3, 10));
		const r = this.withFallback(query, (q) => {
			const all = this.matchingSessions(q, opts);
			return { value: { q, all }, empty: all.length === 0 };
		});
		if (!r.value) return { groups: [], totalSessions: 0, omitted: { count: 0, first: null, last: null }, mode: r.mode, ftsQuery: r.ftsQuery };
		const { q, all } = r.value;
		const byRank = [...all].sort((a, b) => a.best - b.best);
		const shown = byRank.slice(0, want);
		const restDates = byRank
			.slice(want)
			.map((x) => x.startedAt ?? "")
			.filter(Boolean)
			.sort();
		const groups: SessionGroup[] = shown
			.map((x, i) => ({
				sessionId: x.sessionId,
				startedAt: x.startedAt,
				name: x.name,
				matches: x.matches,
				rank: i + 1,
				hits: this.runSearch(q, { ...opts, order: "relevance", sessionId: x.sessionId, limit: per }).sort((a, b) => a.seq - b.seq),
			}))
			.sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? "") || a.rank - b.rank);
		if (opts.order === "newest") groups.reverse();
		return {
			groups,
			totalSessions: all.length,
			omitted: { count: byRank.length - shown.length, first: restDates[0] ?? null, last: restDates.at(-1) ?? null },
			mode: r.mode,
			ftsQuery: r.ftsQuery,
		};
	}

	/** Try the query as FTS5 syntax; on a syntax error or no results, retry it as an OR of its words. */
	private withFallback<T>(query: string, run: (q: string) => { value: T; empty: boolean }): { value?: T; mode: "raw" | "or"; ftsQuery: string } {
		const raw = query.trim();
		if (!raw) return { mode: "raw", ftsQuery: "" };
		try {
			const r = run(raw);
			if (!r.empty) return { value: r.value, mode: "raw", ftsQuery: raw };
		} catch {
			// FTS5 syntax error (e.g. a path with '/' or an unbalanced quote): fall through to OR mode.
		}
		const orQuery = toOrQuery(raw);
		if (!orQuery || orQuery === raw) return { mode: "or", ftsQuery: orQuery };
		return { value: run(orQuery).value, mode: "or", ftsQuery: orQuery };
	}

	private filters(ftsQuery: string, opts: SearchOptions): { where: string; params: (string | number)[] } {
		const where: string[] = ["events_fts MATCH ?"];
		const params: (string | number)[] = [ftsQuery];
		if (opts.sessionId) (where.push("e.session_id = ?"), params.push(opts.sessionId));
		if (opts.excludeSessionId) (where.push("e.session_id != ?"), params.push(opts.excludeSessionId));
		if (opts.role) (where.push("e.role = ?"), params.push(opts.role));
		if (opts.kind) (where.push("e.kind = ?"), params.push(opts.kind));
		if (opts.since) (where.push("e.ts >= ?"), params.push(opts.since));
		if (opts.until) (where.push("e.ts <= ?"), params.push(opts.until));
		return { where: where.join(" AND "), params };
	}

	/** Every session with a match: its best (lowest) bm25 score, number of matching events and start time. */
	private matchingSessions(ftsQuery: string, opts: SearchOptions) {
		const { where, params } = this.filters(ftsQuery, opts);
		// bm25() is only valid inside the FTS query, so score in a materialized CTE and aggregate outside it.
		const rows = this.db
			.prepare(
				`WITH m AS MATERIALIZED (
				   SELECT e.session_id AS sid, bm25(events_fts) AS score
				   FROM events_fts JOIN events e ON e.id = events_fts.rowid
				   WHERE ${where})
				 SELECT m.sid, MIN(m.score) AS best, COUNT(*) AS n, s.started_at, s.name
				 FROM m LEFT JOIN sessions s ON s.id = m.sid
				 GROUP BY m.sid`,
			)
			.all(...params) as Array<Record<string, unknown>>;
		return rows.map((r) => ({
			sessionId: String(r.sid),
			best: Number(r.best),
			matches: Number(r.n),
			startedAt: (r.started_at as string | null) ?? null,
			name: (r.name as string | null) ?? null,
		}));
	}

	private runSearch(ftsQuery: string, opts: SearchOptions): SearchHit[] {
		const { where, params } = this.filters(ftsQuery, opts);
		const limit = Math.max(1, Math.min(opts.limit ?? 10, 50));
		const select = `SELECT e.id, e.session_id, e.seq, e.ts, e.role, e.kind, e.tool_name, e.content,
		                       snippet(events_fts, 0, '[', ']', ' … ', 32) AS snippet,
		                       bm25(events_fts) AS score
		                FROM events_fts JOIN events e ON e.id = events_fts.rowid
		                WHERE ${where}
		                ORDER BY score`;
		const order = opts.order ?? "relevance";
		// newest/oldest: keep relevance as the filter (the RECENCY_POOL best matches), then order those by time,
		// so weak matches from an any-word fallback do not crowd out the relevant ones just for being recent.
		const sql =
			order === "relevance"
				? `${select} LIMIT ?`
				: `WITH top AS MATERIALIZED (${select} LIMIT ${RECENCY_POOL})
				   SELECT * FROM top ORDER BY ts ${order === "newest" ? "DESC" : "ASC"}, score LIMIT ?`;
		const rows = this.db.prepare(sql).all(...params, limit) as Array<Record<string, unknown>>;
		return rows.map((r) => ({
			id: Number(r.id),
			sessionId: String(r.session_id),
			seq: Number(r.seq),
			ts: String(r.ts),
			role: String(r.role),
			kind: String(r.kind),
			toolName: (r.tool_name as string | null) ?? null,
			snippet: String(r.snippet),
			content: String(r.content ?? ""),
			score: Number(r.score),
		}));
	}

	read(sessionId: string, fromSeq: number, toSeq: number): EventRow[] {
		return this.db
			.prepare("SELECT * FROM events WHERE session_id = ? AND seq BETWEEN ? AND ? ORDER BY seq")
			.all(sessionId, fromSeq, toSeq) as unknown as EventRow[];
	}

	/** Resolve a full id, a unique prefix, or the short id (last 8 hex chars, dashes ignored) shown to the model. */
	resolveSessionId(idOrShort: string): string | undefined {
		const key = idOrShort.trim();
		if (!key) return undefined;
		const rows = this.db
			.prepare(
				`SELECT id FROM sessions
				 WHERE id = ?1 OR id LIKE ?2 OR replace(id, '-', '') LIKE ?3
				 LIMIT 3`,
			)
			.all(key, `${key}%`, `%${key.replace(/-/g, "")}`) as Array<{ id: string }>;
		const exact = rows.find((r) => r.id === key);
		if (exact) return exact.id;
		return rows.length === 1 ? rows[0].id : undefined;
	}

	listSessions(opts: { since?: string; until?: string; limit?: number } = {}): SessionSummary[] {
		const where: string[] = [];
		const params: (string | number)[] = [];
		if (opts.since) (where.push("s.started_at >= ?"), params.push(opts.since));
		if (opts.until) (where.push("s.started_at <= ?"), params.push(opts.until));
		params.push(Math.max(1, Math.min(opts.limit ?? 30, 200)));
		return this.db
			.prepare(
				`SELECT s.id, s.cwd, s.started_at, s.ended_at, s.name,
				        (SELECT COUNT(*) FROM events e WHERE e.session_id = s.id) AS events,
				        (SELECT substr(content, 1, 160) FROM events e
				          WHERE e.session_id = s.id AND e.role = 'user' ORDER BY seq LIMIT 1) AS first_user
				 FROM sessions s
				 ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
				 ORDER BY s.started_at DESC
				 LIMIT ?`,
			)
			.all(...params) as unknown as SessionSummary[];
	}

	/**
	 * Run one read-only SELECT/WITH statement on a separate read-only connection.
	 * excludeSessionId hides that session (normally the current one) behind TEMP views named `events`
	 * and `sessions`, which shadow the real tables for unqualified names. totalRows counts rows up to 10,000; visit sees each of them.
	 */
	query(
		sql: string,
		maxRows = 200,
		/** A session id to hide; or { sessionId, visibleBelow }: hide that session's events from seq visibleBelow on
		 *  (its earlier, offloaded events stay visible, and also appear in a TEMP view current_events). */
		exclude?: string | { sessionId: string; visibleBelow: number },
		/** Called for every row counted (up to 10,000), including those past maxRows. */
		visit?: (row: Record<string, unknown>) => void,
	): { columns: string[]; rows: Record<string, unknown>[]; truncated: boolean; totalRows: number } {
		const trimmed = sql.trim().replace(/;\s*$/, "");
		if (!/^(select|with)\b/i.test(trimmed)) throw new Error("Only a single SELECT or WITH statement is allowed.");
		if (/;\s*\S/.test(trimmed)) throw new Error("Only one statement is allowed.");
		if (this.path === ":memory:") throw new Error("Read-only queries need a file-backed database.");
		this.ro ??= new sqlite.DatabaseSync(this.path, { readOnly: true });
		const hide = typeof exclude === "string" ? { sessionId: exclude, visibleBelow: 0 } : exclude;
		const key = hide ? `${hide.sessionId}|${Math.max(0, Math.floor(hide.visibleBelow))}` : undefined;
		if (key !== this.roExcluded) {
			this.ro.exec("DROP VIEW IF EXISTS temp.events; DROP VIEW IF EXISTS temp.sessions; DROP VIEW IF EXISTS temp.current_events;");
			if (hide) {
				const id = hide.sessionId.replace(/'/g, "''");
				const below = Math.max(0, Math.floor(hide.visibleBelow));
				this.ro.exec(
					`CREATE TEMP VIEW events AS SELECT * FROM main.events WHERE session_id <> '${id}' OR seq < ${below};` +
						`CREATE TEMP VIEW sessions AS SELECT * FROM main.sessions WHERE id <> '${id}'${below > 0 ? " OR 1" : ""};` +
						// PI_MEMORY_CURRENT_SHARED=1 (experiments only): current_events also shows every other session's
						// events, as one shared log with no per-stream scoping would.
						(process.env.PI_MEMORY_CURRENT_SHARED === "1"
							? `CREATE TEMP VIEW current_events AS SELECT * FROM main.events WHERE (session_id = '${id}' AND seq < ${below}) OR session_id <> '${id}';`
							: `CREATE TEMP VIEW current_events AS SELECT * FROM main.events WHERE session_id = '${id}' AND seq < ${below};`),
				);
			}
			this.roExcluded = key;
		}
		const stmt = this.ro.prepare(trimmed);
		const rows: Record<string, unknown>[] = [];
		let totalRows = 0;
		for (const row of stmt.iterate() as Iterable<Record<string, unknown>>) {
			if (rows.length < maxRows) rows.push(row);
			visit?.(row);
			if (++totalRows >= 10_000) break;
		}
		const columns = rows.length ? Object.keys(rows[0]) : stmt.columns().map((c) => c.name);
		return { columns, rows, truncated: totalRows > rows.length, totalRows };
	}

	/** First and last seq of the events logged for one message (matched by role, timestamp and tool call id). */
	seqRange(sessionId: string, role: string, ts: string, toolCallId?: string): { first: number; last: number } | undefined {
		const r = this.db
			.prepare(
				`SELECT MIN(seq) AS first, MAX(seq) AS last FROM events
				 WHERE session_id = ? AND ts = ? AND role = ? AND (? IS NULL OR tool_call_id = ?)`,
			)
			.get(sessionId, ts, role, toolCallId ?? null, toolCallId ?? null) as { first: number | null; last: number | null };
		return r.first === null || r.last === null ? undefined : { first: Number(r.first), last: Number(r.last) };
	}

	stats(): { sessions: number; events: number; indexed: number; bytes: number } {
		const r = this.db
			.prepare(
				`SELECT (SELECT COUNT(*) FROM sessions) AS sessions, COUNT(*) AS events,
				        COALESCE(SUM(indexed), 0) AS indexed, COALESCE(SUM(length(content)), 0) AS bytes FROM events`,
			)
			.get() as Record<string, number>;
		return { sessions: Number(r.sessions), events: Number(r.events), indexed: Number(r.indexed), bytes: Number(r.bytes) };
	}

	close() {
		this.ro?.close();
		this.db.close();
	}
}

/** Rewrite free text as an OR of quoted terms, which is always valid FTS5 syntax. */
export function toOrQuery(text: string): string {
	const terms = text.match(/[\p{L}\p{N}_]+/gu) ?? [];
	const unique = [...new Set(terms.map((t) => t.toLowerCase()))].filter((t) => !["and", "or", "not", "near"].includes(t));
	return unique.map((t) => `"${t}"`).join(" OR ");
}
