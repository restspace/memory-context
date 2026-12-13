// pi extension: raw event-log memory with FTS5 search.
//
// Every message pi finalizes is appended verbatim to a SQLite event log. The agent gets four
// tools, named after Hatchery's `sessions` tool set so results stay comparable:
//   sessions_list, sessions_search, sessions_read, sessions_query
//
// Config (env):
//   PI_MEMORY_DB          database path (default: <agent dir>/memory/memory.db)
//   PI_MEMORY_TOOLS=0     log events but do not give the agent the tools (a "no memory" baseline)
//   PI_MEMORY_SCOPE=past  default search scope: "all" (default) or "past" (exclude the current session)
//   PI_MEMORY_SEARCH_FORMAT=grouped  group search results by session, oldest first (default: flat ranked list)
//   PI_MEMORY_USER_FULL=1            show matching user messages in full (up to PI_MEMORY_USER_MAX_CHARS, default 800)
//   PI_MEMORY_SEARCH_HINT=1          grouped layout: remind the model to check every listed session
//   PI_MEMORY_ORDER=1                give sessions_search an order parameter: relevance | newest | oldest
//   PI_MEMORY_SQL_GUIDE=1|2|3         sessions_query with worked examples, long cells, explicit cut notices and
//                                    (with scope past) the current session hidden; meant for SQL as the only tool
//   PI_MEMORY_OFFLOAD=1              Stage 2: keep the context within bounds by moving the oldest part of the
//                                    conversation into memory (no compaction); implies the SQL guide (default v3).
//                                    PI_MEMORY_OFFLOAD_HIGH / _LOW / _RECENT (tokens), _STUB_CHARS, _USER=full|none,
//                                    _MARKER (tokens), _PIN_FIRST=0; see offload.ts

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { homedir } from "node:os";
import { join } from "node:path";
import { messageToEvents } from "./events.ts";
import { importSessions } from "./importer.ts";
import { day, eventLabel as label, formatFlat, formatGrouped, searchFormatFromEnv, shortId as short } from "./format.ts";
import { OverflowStats, SQL_ERROR_HINT, formatSqlResult, formatSqlResultV3, matchTerms, sqlGuideText } from "./sql-guide.ts";
import { applyOffload, emptyState, offloadConfigFromEnv, type OffloadState } from "./offload.ts";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { completeSimple } from "@earendil-works/pi-ai/compat";
import { appendFileSync } from "node:fs";
import { MAP_SYSTEM, anyTerms, episodes, formatEpisode, mapPrompt, pickEpisodes } from "./map.ts";
import { MemoryStore, RECENCY_POOL, SCHEMA_DESCRIPTION, type EventRow } from "./store.ts";

const agentDir = () => process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const dbPath = () => process.env.PI_MEMORY_DB ?? join(agentDir(), "memory", "memory.db");

const MAX_TOOL_OUTPUT = 40_000;

function clip(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max)}\n… [${text.length - max} more chars]`;
}

function text(t: string, details: Record<string, unknown> = {}) {
	return { content: [{ type: "text" as const, text: clip(t, MAX_TOOL_OUTPUT) }], details };
}

export default function memoryExtension(pi: ExtensionAPI) {
	let store: MemoryStore | undefined;
	let sessionId: string | undefined;
	const toolsEnabled = process.env.PI_MEMORY_TOOLS !== "0";
	const defaultScope = process.env.PI_MEMORY_SCOPE === "past" ? "past" : "all";
	const fmt = searchFormatFromEnv();
	const grouped = fmt.layout === "grouped";
	const orderParam = process.env.PI_MEMORY_ORDER === "1";
	const offload = process.env.PI_MEMORY_OFFLOAD === "1";
	const offloadCfg = offload ? offloadConfigFromEnv() : undefined;
	let offloadState: OffloadState = emptyState();
	// Without a guide, sessions_query cuts every cell to 500 characters with no notice (the original Stage 1 tool):
	// pass PI_MEMORY_SQL_GUIDE=3 to any arm that relies on memory, as offload does by default.
	const sqlGuideVersion = process.env.PI_MEMORY_SQL_GUIDE || (offload ? "3" : "");
	const sqlGuide = ["1", "2", "3"].includes(sqlGuideVersion);
	const sqlText = sqlGuide ? sqlGuideText(sqlGuideVersion, offload) : undefined;
	const OFFLOAD_ENTRY = "memory-offload";
	const seqCache = new WeakMap<object, { first: number; last: number } | null>();
	const eventRole = (r: string) => (r === "user" || r === "assistant" ? r : r === "toolResult" ? "tool" : "custom");
	const seqOf = (m: any) => {
		if (!sessionId || !m || typeof m !== "object" || typeof m.timestamp !== "number") return undefined;
		let hit = seqCache.get(m);
		if (hit === undefined) {
			hit = getStore().seqRange(sessionId, eventRole(m.role), new Date(m.timestamp).toISOString(), m.toolCallId) ?? null;
			if (hit) seqCache.set(m, hit); // unlogged messages are looked up again later
		}
		return hit ?? undefined;
	};
	const saveOffload = () => pi.appendEntry(OFFLOAD_ENTRY, offloadState);

	const getStore = () => (store ??= new MemoryStore(dbPath()));

	const updateStatus = (ctx: { hasUI: boolean; ui: { setStatus: (k: string, v: string) => void } }) => {
		if (!ctx.hasUI || !store) return;
		const s = store.stats();
		ctx.ui.setStatus("memory", `mem ${s.events.toLocaleString()} ev / ${s.sessions} sess`);
	};

	// ---- write path -------------------------------------------------------------------------

	pi.on("session_start", async (_event, ctx) => {
		const sm = ctx.sessionManager;
		sessionId = sm.getSessionId();
		const header = sm.getHeader() as { timestamp?: string; parentSession?: string } | null;
		getStore().upsertSession({
			id: sessionId,
			cwd: sm.getCwd(),
			startedAt: header?.timestamp,
			name: sm.getSessionName() ?? undefined,
			sessionFile: sm.getSessionFile() ?? undefined,
			parentSession: header?.parentSession,
		});
		if (offload) {
			// Restore the offload state of this branch (latest entry wins); a new session starts empty.
			offloadState = emptyState();
			for (const e of sm.getBranch() as { type: string; customType?: string; data?: unknown }[]) {
				if (e.type === "custom" && e.customType === OFFLOAD_ENTRY && e.data) offloadState = { ...emptyState(), ...(e.data as OffloadState) };
			}
		}
		updateStatus(ctx);
	});

	pi.on("message_end", async (event, ctx) => {
		if (!sessionId) return;
		try {
			getStore().append(messageToEvents(sessionId, event.message));
			updateStatus(ctx);
		} catch (err) {
			// Never break the agent loop because logging failed.
			if (ctx.hasUI) ctx.ui.notify(`memory: failed to log message: ${(err as Error).message}`, "warning");
		}
	});

	pi.on("session_compact", async (event) => {
		if (!sessionId) return;
		const summary = (event.compactionEntry as { summary?: string }).summary;
		if (summary) {
			getStore().append([
				{ sessionId, role: "custom", kind: "custom", content: summary, meta: { customType: "compaction", reason: event.reason } },
			]);
		}
	});

	// Compaction (not offload) that keeps the task verbatim, as Belcak et al. propose: pi's own compaction
	// summarises the first user message away with the rest; this puts it back right after the summary.
	if (!offload && process.env.PI_MEMORY_KEEP_TASK === "1") {
		let task: unknown;
		let keptLogged = false;
		pi.on("context", async (event) => {
			const msgs = event.messages as any[];
			const s = msgs.findIndex((m) => m?.role === "compactionSummary");
			if (s < 0) {
				task ??= msgs.find((m) => m?.role === "user");
				return undefined;
			}
			const key = JSON.stringify((task as any)?.content);
			if (!task || msgs.some((m) => m?.role === "user" && JSON.stringify(m.content) === key)) return undefined;
			if (!keptLogged) console.error("memory: task message kept after compaction summary");
			keptLogged = true;
			return { messages: [...msgs.slice(0, s + 1), task, ...msgs.slice(s + 1)] as typeof event.messages };
		});
	}

	if (offload) {
		// Before every model call: show the offloaded view of the conversation, cutting first if it is over the high limit.
		pi.on("context", async (event, ctx) => {
			try {
				const res = applyOffload(event.messages, offloadState, offloadCfg!, { sessionId, estimate: estimateTokens, seqOf });
				offloadState = res.state; // also between cuts: it counts model calls (for the auto trigger)
				if (res.cut) {
					saveOffload();
					if (ctx.hasUI) ctx.ui.notify(`memory: offloaded older context (cut ${res.state.cuts}, now ~${res.tokens} tokens)`, "info");
				}
				return { messages: res.messages };
			} catch (err) {
				if (ctx.hasUI) ctx.ui.notify(`memory: offload failed: ${(err as Error).message}`, "warning");
				return undefined;
			}
		});
		// Offloading replaces compaction.
		pi.on("session_before_compact", async () => ({ cancel: true }));
	}

	pi.on("session_info_changed", async (event) => {
		if (sessionId && event.name) getStore().upsertSession({ id: sessionId, name: event.name });
	});

	pi.on("session_shutdown", async () => {
		if (sessionId) store?.endSession(sessionId);
		store?.close();
		store = undefined;
		sessionId = undefined;
	});

	// ---- read path: tools ---------------------------------------------------------------------

	if (toolsEnabled) {
		pi.registerTool({
			name: "sessions_list",
			label: "Memory: list sessions",
			description:
				"List past sessions in long-term memory, newest first: id, start time, working directory, event count and the first user message.",
			promptSnippet: "List past sessions stored in long-term memory",
			parameters: Type.Object({
				since: Type.Optional(Type.String({ description: "ISO date/time; only sessions started at or after this" })),
				until: Type.Optional(Type.String({ description: "ISO date/time; only sessions started at or before this" })),
				limit: Type.Optional(Type.Number({ description: "Max sessions (default 30, max 200)" })),
			}),
			async execute(_id, params) {
				const rows = getStore().listSessions(params);
				if (rows.length === 0) return text("No sessions in memory.");
				const lines = rows.map(
					(r) =>
						`${short(r.id)}  ${day(r.started_at)}  ${r.events} events  ${r.cwd ?? ""}${r.name ? `  "${r.name}"` : ""}${r.id === sessionId ? "  (current)" : ""}\n    ${(r.first_user ?? "").replace(/\s+/g, " ").slice(0, 140)}`,
				);
				return text(lines.join("\n"), { count: rows.length });
			},
		});

		pi.registerTool({
			name: "sessions_search",
			label: "Memory: search",
			description:
				"Full-text search (SQLite FTS5, BM25 ranking) over the raw log of every past session: user messages, assistant text and thinking, tool calls and tool results. " +
				"Accepts FTS5 syntax: terms are ANDed; use OR, NOT, \"exact phrase\", prefix*, NEAR(a b, 5). " +
				"If the query is invalid FTS5 or matches nothing, it is retried as an OR of its words. " +
				(grouped
					? "Results are grouped by session, oldest first, with each session's date, its number of matching events and its best hits; open more of a session with sessions_read."
					: "Each hit gives a session id and seq; open the surrounding events with sessions_read."),
			promptSnippet: "Search the raw log of all past sessions (FTS5)",
			promptGuidelines: [
				"Use sessions_search when the user refers to earlier work, decisions, preferences or facts that are not in the current context, before saying you don't know.",
				"After sessions_search, use sessions_read on the most relevant hits to see the exact surrounding events before relying on them; snippets are partial.",
				"Search memory with several short keyword queries (identifiers, file names, distinctive words) rather than one long natural-language question.",
				...(orderParam
					? [
							'When a fact may have changed over time (the current, latest or most recent value, "still", "now", "usually"), search with order: "newest" and prefer the latest statement; for "first" or "originally", use order: "oldest".',
						]
					: []),
			],
			parameters: Type.Object({
				query: Type.String({ description: "FTS5 query, e.g. auth AND middleware, \"rate limit\", migrat*" }),
				limit: Type.Optional(Type.Number({ description: grouped ? "Max sessions shown (default 8, max 30)" : "Max hits (default 10, max 50)" })),
				session_id: Type.Optional(Type.String({ description: "Only this session (full or short id)" })),
				scope: Type.Optional(Type.String({ description: '"all" sessions or "past" (exclude the current session)' })),
				role: Type.Optional(Type.String({ description: "user | assistant | tool | custom" })),
				kind: Type.Optional(Type.String({ description: "text | thinking | tool_call | tool_result | custom" })),
				since: Type.Optional(Type.String({ description: "ISO date/time lower bound" })),
				until: Type.Optional(Type.String({ description: "ISO date/time upper bound" })),
				...(orderParam
					? {
							order: Type.Optional(
								Type.Union([Type.Literal("relevance"), Type.Literal("newest"), Type.Literal("oldest")], {
									description: `"relevance" (default, best BM25 match first); "newest" or "oldest": the ${RECENCY_POOL} best matches, ordered by time`,
								}),
							),
						}
					: {}),
			}),
			async execute(_id, params) {
				const s = getStore();
				const order = orderParam ? ((params as { order?: "relevance" | "newest" | "oldest" }).order ?? "relevance") : "relevance";
				const orderNote = order === "relevance" ? "" : `(${order} first among the ${RECENCY_POOL} best matches)\n`;
				let only: string | undefined;
				if (params.session_id) {
					only = s.resolveSessionId(params.session_id);
					if (!only) throw new Error(`Unknown or ambiguous session id: ${params.session_id}`);
				}
				const scope = params.scope ?? defaultScope;
				const filter = {
					sessionId: only,
					excludeSessionId: scope === "past" ? sessionId : undefined,
					role: params.role,
					kind: params.kind,
					since: params.since,
					until: params.until,
					order,
				};
				if (grouped) {
					const res = s.searchGrouped(params.query, { ...filter, sessions: params.limit });
					return text(orderNote + formatGrouped(res, fmt, params.query, sessionId), {
						mode: res.mode,
						sessions: res.totalSessions,
						shown: res.groups.length,
						query: res.ftsQuery,
					});
				}
				const res = s.search(params.query, { ...filter, limit: params.limit });
				return text(orderNote + formatFlat(res, fmt, sessionId), { mode: res.mode, hits: res.hits.length, query: res.ftsQuery, order });
			},
		});

		pi.registerTool({
			name: "sessions_read",
			label: "Memory: read events",
			description:
				"Read the verbatim events of one session from seq from_seq to to_seq (inclusive), in order. Use it to expand a sessions_search hit, e.g. from_seq = hit - 5, to_seq = hit + 10.",
			promptSnippet: "Read verbatim events from a past session",
			parameters: Type.Object({
				session_id: Type.String({ description: "Session id, or the short id shown in results" }),
				from_seq: Type.Number(),
				to_seq: Type.Number(),
				max_chars_per_event: Type.Optional(Type.Number({ description: "Truncate each event (default 4000)" })),
			}),
			async execute(_id, params) {
				const s = getStore();
				const id = s.resolveSessionId(params.session_id);
				if (!id) throw new Error(`Unknown or ambiguous session id: ${params.session_id}`);
				const from = Math.max(0, Math.floor(params.from_seq));
				const to = Math.min(Math.floor(params.to_seq), from + 200);
				const rows: EventRow[] = s.read(id, from, to);
				if (rows.length === 0) return text(`No events in ${short(id)} between #${from} and #${to}.`);
				const per = params.max_chars_per_event ?? 4000;
				const out = rows.map((r) => `--- #${r.seq} ${day(r.ts)} ${label(r)}${r.is_error ? " (error)" : ""}\n${clip(r.content, per)}`);
				return text(`session ${id}\n${out.join("\n")}`, { session: id, from, to, count: rows.length });
			},
		});

		pi.registerTool({
			name: "sessions_query",
			label: "Memory: SQL",
			description: sqlGuide
				? sqlText!.description
				: `Run one read-only SQL SELECT (or WITH) over the memory database; at most 200 rows are returned. Use it for counts, time ranges, joins and filters that search cannot express.\n${SCHEMA_DESCRIPTION}`,
			promptSnippet: "Read-only SQL over the memory database",
			...(sqlGuide ? { promptGuidelines: sqlText!.guidelines } : {}),
			parameters: Type.Object({ sql: Type.String({ description: "A single SELECT or WITH statement" }) }),
			async execute(_id, params) {
				if (!sqlGuide) {
					const { columns, rows, truncated } = getStore().query(params.sql);
					if (rows.length === 0) return text(`(0 rows)  columns: ${columns.join(", ")}`);
					const cell = (v: unknown) => (v === null ? "NULL" : String(v).replace(/\s+/g, " ").slice(0, 500));
					const body = [columns.join("\t"), ...rows.map((r) => columns.map((c) => cell(r[c])).join("\t"))].join("\n");
					return text(`${body}${truncated ? "\n… (truncated at 200 rows)" : ""}`, { rows: rows.length, truncated });
				}
				// SQL-guide mode: the current session is hidden (scope past), cells are long enough to read whole
				// messages, and a cut result always says how much is missing.
				let res: ReturnType<MemoryStore["query"]>;
				// version 3: shorten long messages and report per-term counts when a result overflows
				const terms = sqlGuideVersion === "3" ? matchTerms(params.sql) : [];
				const stats = sqlGuideVersion === "3" ? new OverflowStats(terms) : undefined;
				try {
					const exclude = !sessionId
						? undefined
						: offload
							? { sessionId, visibleBelow: offloadState.horizon }
							: defaultScope === "past"
								? sessionId
								: undefined;
					res = getStore().query(params.sql, 200, exclude, stats?.visit);
				} catch (err) {
					throw new Error(`${(err as Error).message}\n${SQL_ERROR_HINT}`);
				}
				const body = sqlGuideVersion === "3" ? formatSqlResultV3(res, terms, stats) : formatSqlResult(res);
				return text(body, { rows: res.rows.length, totalRows: res.totalRows });
			},
		});
	}

	if (toolsEnabled && offload) {
		pi.registerTool({
			name: "memory_pin",
			label: "Memory: pin a note",
			description:
				"Pin a short note (the current plan, progress, a decision, a constraint) so it stays in view when older parts of the conversation are moved into memory. Pass `replace` with an earlier pin's id to update that note instead of adding one. Returns the pin id.",
			promptSnippet: "Pin a note that stays in context",
			parameters: Type.Object({
				note: Type.String({ description: "The note, at most 500 characters" }),
				replace: Type.Optional(Type.Number({ description: "Id of a pin to replace with this note" })),
			}),
			async execute(_id, params) {
				const note = params.note.slice(0, 500);
				if (params.replace !== undefined && offloadState.pins.some((p) => p.id === params.replace)) {
					offloadState = { ...offloadState, pins: offloadState.pins.map((p) => (p.id === params.replace ? { ...p, note } : p)) };
					saveOffload();
					return text(`Pin ${params.replace} updated.`, { pin: params.replace });
				}
				const pin = { id: offloadState.nextPinId, note };
				offloadState = { ...offloadState, pins: [...offloadState.pins, pin], nextPinId: pin.id + 1 };
				saveOffload();
				return text(`Pinned as ${pin.id}.`, { pin: pin.id });
			},
		});
		pi.registerTool({
			name: "memory_unpin",
			label: "Memory: unpin a note",
			description: "Remove a pinned note by its id.",
			promptSnippet: "Remove a pinned note",
			parameters: Type.Object({ id: Type.Number() }),
			async execute(_id, params) {
				const before = offloadState.pins.length;
				offloadState = { ...offloadState, pins: offloadState.pins.filter((p) => p.id !== params.id) };
				saveOffload();
				return text(offloadState.pins.length < before ? `Unpinned ${params.id}.` : `No pin ${params.id}.`);
			},
		});
	}

	if (toolsEnabled && offload && process.env.PI_MEMORY_MAP === "1") {
		const MAX_EPISODES = Number(process.env.PI_MEMORY_MAP_MAX) || 12;
		pi.registerTool({
			name: "memory_map",
			label: "Memory: read conversations in parallel",
			description:
				`Read every past conversation that matches a full-text query, each one in full by a separate model call running in parallel, and get back what each conversation says about your task (with seqs and dates). Use it when the answer has to be collected across many conversations: counts, lists, totals, everything about a topic. At most ${MAX_EPISODES} conversations, those with the most matches; the result says how many matched. Conversations are runs of messages without a 30-minute gap.`,
			promptSnippet: "Read matching past conversations in parallel",
			parameters: Type.Object({
				match: Type.String({ description: "Words to look for: plain words match any of them (bike* cycling commute); FTS5 operators and \"phrases\" also work" }),
				task: Type.String({ description: "What to extract from each conversation, e.g. 'every bike the user owns or bought, with dates'" }),
			}),
			async execute(_id, params, signal, _onUpdate, ctx) {
				if (!ctx.model) throw new Error("no model");
				const scope = sessionId ? { sessionId, visibleBelow: offloadState.horizon } : undefined;
				const st = getStore();
				const expr = anyTerms(params.match);
				const m = expr.replace(/'/g, "''");
				let hits: number[];
				try {
					hits = st.query(`SELECT seq FROM current_events WHERE id IN (SELECT rowid FROM events_fts WHERE events_fts MATCH '${m}')`, 100_000, scope).rows.map((r) => Number(r.seq));
				} catch (err) {
					throw new Error(`${(err as Error).message}\n${SQL_ERROR_HINT}`);
				}
				const all = st.query("SELECT seq, ts FROM current_events ORDER BY seq", 1_000_000, scope).rows.map((r) => ({ seq: Number(r.seq), ts: String(r.ts) }));
				const { picked, matched } = pickEpisodes(episodes(all), hits, MAX_EPISODES);
				if (!picked.length)
					return text(`No conversation matches ${expr}. Memory may still hold the answer under other words: call memory_map again with more and different terms (synonyms, related words, prefix* forms) before answering.`, { matched: 0 });
				const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
				if (!auth.ok) throw new Error("no credentials for the model");
				const results = await Promise.all(
					picked.map(async (ep) => {
						const rows = st.query(`SELECT seq, role, content FROM current_events WHERE seq BETWEEN ${ep.from} AND ${ep.to} ORDER BY seq`, 10_000, scope).rows as any[];
						try {
							const res = await completeSimple(
								ctx.model!,
								{ systemPrompt: MAP_SYSTEM, messages: [{ role: "user", content: [{ type: "text", text: mapPrompt(params.task, ep, formatEpisode(rows)) }], timestamp: Date.now() }] },
								{ apiKey: auth.apiKey, headers: auth.headers, env: auth.env, signal, reasoning: "low", cacheRetention: "none" } as any,
							);
							if (process.env.PI_MEMORY_MAP_LOG) appendFileSync(process.env.PI_MEMORY_MAP_LOG, `${JSON.stringify({ ep, usage: res.usage, stop: res.stopReason })}
`);
							const out = res.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("").trim();
							return { ep, out: res.stopReason === "error" ? `(read failed: ${res.errorMessage ?? "error"})` : out };
						} catch (err) {
							return { ep, out: `(read failed: ${(err as Error).message})` };
						}
					}),
				);
				const relevant = results.filter((r) => r.out && r.out !== "NONE");
				const head = `Match: ${expr}. ${matched} conversation(s) matched; read ${picked.length}${matched > picked.length ? ` (the ${picked.length} with most matches)` : ""}; ${relevant.length} had something relevant.`;
				const body = relevant.map((r) => `### conversation seq ${r.ep.from}–${r.ep.to}\n${r.out}`).join("\n\n");
				return text(`${head}\n\n${body}`, { matched, read: picked.length, relevant: relevant.length });
			},
		});
	}

	// ---- commands ---------------------------------------------------------------------------

	pi.registerCommand("memory", {
		description: "Memory: show stats, or `/memory import [dir]` to backfill from pi session files",
		handler: async (args, ctx) => {
			const s = getStore();
			const [sub, ...rest] = (args ?? "").trim().split(/\s+/).filter(Boolean);
			if (sub === "import") {
				const dir = rest.join(" ") || process.env.PI_CODING_AGENT_SESSION_DIR || join(agentDir(), "sessions");
				const r = importSessions(s, dir);
				ctx.ui.notify(
					`memory import from ${dir}: ${r.imported} sessions (${r.events} events) imported, ${r.skipped} already present, ${r.errors.length} errors`,
					r.errors.length ? "warning" : "info",
				);
			} else {
				const st = s.stats();
				ctx.ui.notify(
					`memory ${s.path}: ${st.sessions} sessions, ${st.events} events (${st.indexed} indexed), ${(st.bytes / 1e6).toFixed(1)} MB text; tools ${toolsEnabled ? "on" : "off"}`,
					"info",
				);
			}
			updateStatus(ctx);
		},
	});
}
