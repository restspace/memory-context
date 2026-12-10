// memory_map: read many past conversations in parallel, one model call each, instead of in the agent's
// own context. Each worker's context is assembled from the store (one episode of the log) and is
// stateless; only the extracted facts come back to the agent. An experiment for "parallel calls over a
// shared store instead of subagents" (Stage 2 paper, discussion).
//
// Episodes are runs of events with no gap longer than `gapMs` between consecutive timestamps: a general
// stand-in for "one conversation" when the whole history is one session.

export interface SeqTs {
	seq: number;
	ts: string;
}

export interface Episode {
	from: number;
	to: number;
}

/** Split events (ordered by seq) into episodes at timestamp gaps longer than gapMs. */
export function episodes(rows: SeqTs[], gapMs = 30 * 60_000): Episode[] {
	const out: Episode[] = [];
	let prev: number | undefined;
	for (const r of rows) {
		const t = Date.parse(r.ts);
		if (!out.length || prev === undefined || !Number.isFinite(t) || t - prev > gapMs) out.push({ from: r.seq, to: r.seq });
		else out[out.length - 1].to = r.seq;
		if (Number.isFinite(t)) prev = t;
	}
	return out;
}

/** The episodes containing at least one hit, most hits first, at most `max` (then back in seq order). */
export function pickEpisodes(all: Episode[], hits: number[], max: number): { picked: Episode[]; matched: number } {
	const counts = new Map<Episode, number>();
	const sorted = [...hits].sort((a, b) => a - b);
	let i = 0;
	for (const ep of all) {
		while (i < sorted.length && sorted[i] < ep.from) i++;
		let n = 0;
		for (let j = i; j < sorted.length && sorted[j] <= ep.to; j++) n++;
		if (n) counts.set(ep, n);
	}
	const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].from - b[0].from).map(([e]) => e);
	return { picked: ranked.slice(0, max).sort((a, b) => a.from - b.from), matched: counts.size };
}

export const MAP_SYSTEM =
	"You read one past conversation from a log and extract what a task needs. Report every detail relevant to the task: exact names, numbers, dates and the seq of the message it came from. Include details the user states about themselves even if mentioned in passing. Do not answer the overall task and do not add advice. If nothing in this conversation is relevant, reply exactly NONE.";

export function mapPrompt(instruction: string, ep: Episode, body: string): string {
	return `Task: ${instruction}\n\nConversation (log seq ${ep.from}–${ep.to}):\n${body}`;
}

export function formatEpisode(rows: { seq: number; role: string; content: string }[], maxChars = 40_000): string {
	let out = "";
	for (const r of rows) {
		const line = `[${r.seq} ${r.role}] ${r.content}\n`;
		if (out.length + line.length > maxChars) {
			out += `… [conversation cut at ${maxChars} chars]\n`;
			break;
		}
		out += line;
	}
	return out;
}

/**
 * Plain space-separated words mean "any of these" (FTS5 would AND them, so a long list matches nothing):
 * join them with OR. Expressions that already use operators, quotes or parentheses are left alone.
 */
export function anyTerms(match: string): string {
	const m = match.trim();
	if (/\b(AND|OR|NOT|NEAR)\b|["()]/.test(m)) return m;
	return m.split(/\s+/).filter(Boolean).join(" OR ");
}
