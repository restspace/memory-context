// Write one LongMemEval item's haystack into a fresh memory DB (no LLM cost). Shared by run.ts and replay.ts.

import { existsSync, rmSync } from "node:fs";
import { MemoryStore } from "../../extensions/memory/store.ts";

export interface Turn {
	role: string;
	content: string;
	has_answer?: boolean;
}
export interface Item {
	question_id: string;
	question_type: string;
	question: string;
	question_date: string;
	answer: string | number;
	answer_session_ids?: string[];
	haystack_dates: string[];
	haystack_session_ids: string[];
	haystack_sessions: Turn[][];
}

/** "2023/05/30 (Tue) 10:18" -> "2023-05-30T10:18:00.000Z" (times are naive; UTC keeps ordering and day arithmetic right). */
export function lmeDateToIso(d: string): string | undefined {
	const m = /^(\d{4})\/(\d{2})\/(\d{2})(?:\s*\([A-Za-z]+\))?\s*(\d{1,2}):(\d{2})/.exec(d.trim());
	if (!m) return undefined;
	return `${m[1]}-${m[2]}-${m[3]}T${m[4].padStart(2, "0")}:${m[5]}:00.000Z`;
}

/** Returns counts, and the stored (sessionId -> seqs) of turns the dataset labels has_answer. */
export function lmeIngest(item: Item, dbPath: string) {
	if (existsSync(dbPath)) rmSync(dbPath);
	const store = new MemoryStore(dbPath);
	const seen = new Set<string>();
	const evidence = new Map<string, Set<number>>();
	let turns = 0;
	try {
		item.haystack_sessions.forEach((session, i) => {
			const raw = item.haystack_session_ids[i] ?? `session_${i + 1}`;
			const id = seen.has(raw) ? `${raw}__${i + 1}` : raw;
			seen.add(id);
			const start = lmeDateToIso(item.haystack_dates[i] ?? "") ?? new Date(0).toISOString();
			store.upsertSession({ id, startedAt: start, name: item.haystack_dates[i] });
			const kept = session.filter((t) => typeof t.content === "string" && t.content.trim());
			kept.forEach((t, seq) => {
				if (t.has_answer) {
					if (!evidence.has(id)) evidence.set(id, new Set());
					evidence.get(id)!.add(seq);
				}
			});
			store.append(
				kept.map((t, seq) => ({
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
	return { sessions: item.haystack_sessions.length, turns, evidence };
}
