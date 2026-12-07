// How sessions_search results are shown to the model. Pure functions (no pi imports), shared by the
// extension and by scripts/lme/replay.ts, which renders exactly what the agent would have seen.

import type { GroupedSearchResult, SearchHit, SearchResult } from "./store.ts";

export interface SearchFormat {
	/** "flat": ranked list of matching events (the original). "grouped": by session, oldest first. */
	layout: "flat" | "grouped";
	/** Show user text events in full (up to userMaxChars) instead of a snippet. */
	userFull: boolean;
	userMaxChars: number;
	/** Append a reminder to check every listed session (grouped layout only). */
	hint: boolean;
}

export function searchFormatFromEnv(env: NodeJS.ProcessEnv = process.env): SearchFormat {
	return {
		layout: env.PI_MEMORY_SEARCH_FORMAT === "grouped" ? "grouped" : "flat",
		userFull: env.PI_MEMORY_USER_FULL === "1",
		userMaxChars: Number(env.PI_MEMORY_USER_MAX_CHARS ?? 800) || 800,
		hint: env.PI_MEMORY_SEARCH_HINT === "1",
	};
}

/** pi session ids are UUIDv7: the leading characters are a shared timestamp, so the short form uses the random tail. */
export const shortId = (id: string) => id.replace(/-/g, "").slice(-8);
export const day = (ts: string | null) => (ts ? ts.replace("T", " ").slice(0, 16) : "?");
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** "Thu 2023-03-02 10:18" */
export function dayWithWeekday(ts: string | null): string {
	if (!ts) return "?";
	const d = new Date(ts);
	return Number.isNaN(d.getTime()) ? day(ts) : `${WEEKDAYS[d.getUTCDay()]} ${day(ts)}`;
}

export function eventLabel(e: { role: string; kind: string; tool_name?: string | null; toolName?: string | null }): string {
	const tool = e.tool_name ?? e.toolName;
	if (e.kind === "tool_call") return `call ${tool}`;
	if (e.kind === "tool_result") return `result ${tool}`;
	if (e.kind === "thinking") return "assistant thinking";
	return e.role;
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

/** True if this hit is shown with its full text (so a reader does not need sessions_read to see it). */
export function showsFull(h: SearchHit, f: SearchFormat): boolean {
	return f.userFull && h.role === "user" && h.kind === "text";
}

function hitText(h: SearchHit, f: SearchFormat): string {
	if (!showsFull(h, f)) return oneLine(h.snippet);
	const t = oneLine(h.content);
	return t.length <= f.userMaxChars ? t : `${t.slice(0, f.userMaxChars)} … [${t.length - f.userMaxChars} more chars]`;
}

export function formatFlat(res: SearchResult, f: SearchFormat, currentSessionId?: string): string {
	const head = res.mode === "or" ? `(no hits for the query as written; searched: ${res.ftsQuery})\n` : "";
	if (res.hits.length === 0) return `${head}No matches.`;
	const lines = res.hits.map(
		(h) =>
			`[${shortId(h.sessionId)} #${h.seq}] ${day(h.ts)} ${eventLabel(h)}${h.sessionId === currentSessionId ? " (current session)" : ""}\n    ${hitText(h, f)}`,
	);
	return head + lines.join("\n");
}

export function formatGrouped(res: GroupedSearchResult, f: SearchFormat, query: string, currentSessionId?: string): string {
	const head = res.mode === "or" ? `(no hits for the query as written; searched: ${res.ftsQuery})\n` : "";
	if (res.groups.length === 0) return `${head}No matches.`;
	const dates = res.groups.map((g) => g.startedAt).filter((d): d is string => !!d);
	const n = res.totalSessions;
	const out: string[] = [
		`${head}Matches in ${n} session${n === 1 ? "" : "s"} for ${query.trim()}` +
			(dates.length ? ` (${day(dates[0]).slice(0, 10)} → ${day(dates.at(-1)!).slice(0, 10)})` : "") +
			(res.omitted.count ? `; best ${res.groups.length} shown` : "") +
			", oldest first",
	];
	for (const g of res.groups) {
		const cur = g.sessionId === currentSessionId ? "  (current session)" : "";
		out.push(
			"",
			`${shortId(g.sessionId)}  ${dayWithWeekday(g.startedAt)}  (${g.matches} matching event${g.matches === 1 ? "" : "s"}, rank ${g.rank})${cur}`,
		);
		for (const h of g.hits) out.push(`  #${h.seq} ${eventLabel(h)}: ${hitText(h, f)}`);
		if (g.matches > g.hits.length) out.push(`  … ${g.matches - g.hits.length} more in this session (sessions_search with session_id, or sessions_read)`);
	}
	if (res.omitted.count) {
		const range = res.omitted.first ? ` (${day(res.omitted.first).slice(0, 10)} → ${day(res.omitted.last).slice(0, 10)})` : "";
		out.push("", `+${res.omitted.count} more matching session${res.omitted.count === 1 ? "" : "s"}${range}: raise limit, or narrow with since/until.`);
	}
	if (f.hint) {
		out.push(
			"",
			"Facts can be spread over several sessions, and later sessions can update earlier ones: for counts, totals, lists or the current value, check every relevant session above, not just the first.",
		);
	}
	return out.join("\n");
}
