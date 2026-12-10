// Continuous LongMemEval (Stage 2): one question's haystack as ONE pi session, so the history is the
// conversation itself rather than separate past sessions. pi then resumes that session and is asked the
// question; how it copes with the over-long context (full context, compaction or offloading) is the arm.
//
// The session file and the memory database are written straight from the dataset (no LLM cost). The
// database gets exactly the events live logging would have written (messageToEvents, same timestamps),
// so offloading can map context messages to event seqs.

import { existsSync, mkdirSync, rmSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { messageToEvents } from "../../extensions/memory/events.ts";
import { MemoryStore } from "../../extensions/memory/store.ts";
import { type Item, lmeDateToIso } from "./ingest.ts";

const ZERO_USAGE = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** The history's messages: every user turn starts with its conversation's date, as "[2023/05/30 (Tue) 10:18]". */
export function continuousMessages(item: Item): { messages: any[]; evidence: number[] } {
	const messages: any[] = [];
	const evidence: number[] = []; // indexes of messages the dataset marks has_answer
	let prev = 0;
	item.haystack_sessions.forEach((session, i) => {
		const date = item.haystack_dates[i] ?? "";
		const start = Date.parse(lmeDateToIso(date) ?? "1970-01-01T00:00:00Z");
		session
			.filter((t) => typeof t.content === "string" && t.content.trim())
			.forEach((t, k) => {
				// Strictly increasing timestamps (seconds within a conversation), so every message is distinct.
				const timestamp = Math.max(start + k * 1000, prev + 1000);
				prev = timestamp;
				if (t.has_answer) evidence.push(messages.length);
				if (t.role === "assistant") {
					messages.push({
						role: "assistant",
						content: [{ type: "text", text: t.content }],
						api: "lme-history",
						provider: "lme",
						model: "history",
						usage: ZERO_USAGE,
						stopReason: "stop",
						timestamp,
					});
				} else {
					messages.push({ role: "user", content: [{ type: "text", text: `[${date}]\n${t.content}` }], timestamp });
				}
			});
	});
	return { messages, evidence };
}

export interface ContinuousBuild {
	sessionFile: string;
	sessionId: string;
	messages: number;
	/** Characters of history text (about 4 per token). */
	chars: number;
	/** Event seqs of the turns the dataset marks has_answer. */
	evidenceSeqs: number[];
}

/** A compaction to record at the end of the session: pi then resumes with summary + messages from firstKept. */
export interface PresetCompaction {
	summary: string;
	/** Index (in continuousMessages) of the first message kept verbatim. */
	firstKept: number;
	tokensBefore: number;
}

/** Write the session file (in sessionDir) and a fresh memory DB holding the same history as events. */
/**
 * Another workstream's history, written to the same memory DB under its own session id (never into the
 * pi session, so it is not in context): the shared-store, several-workstreams setting.
 */
export interface OtherStream {
	item: Item;
	sessionId: string;
}

export function buildContinuous(item: Item, cwd: string, sessionDir: string, dbPath: string, compaction?: PresetCompaction, other?: OtherStream): ContinuousBuild {
	const { messages, evidence } = continuousMessages(item);
	mkdirSync(sessionDir, { recursive: true });
	const sm = SessionManager.create(cwd, sessionDir);
	const ids = messages.map((m) => sm.appendMessage(m));
	if (compaction) sm.appendCompaction(compaction.summary, ids[compaction.firstKept] ?? null, compaction.tokensBefore);
	const sessionFile = sm.getSessionFile();
	if (!sessionFile || !existsSync(sessionFile)) throw new Error("pi did not write the session file");
	const sessionId = sm.getSessionId();

	if (existsSync(dbPath)) rmSync(dbPath);
	const store = new MemoryStore(dbPath);
	const evidenceSeqs: number[] = [];
	try {
		store.upsertSession({ id: sessionId, cwd, startedAt: new Date(messages[0]?.timestamp ?? 0).toISOString(), sessionFile });
		let seq = 0;
		const want = new Set(evidence);
		// One transaction per chunk keeps M (tens of thousands of messages) fast.
		for (let i = 0; i < messages.length; i += 500) {
			const events = [];
			for (let j = i; j < Math.min(i + 500, messages.length); j++) {
				const ev = messageToEvents(sessionId, messages[j]);
				if (want.has(j)) for (let k = 0; k < ev.length; k++) evidenceSeqs.push(seq + k);
				seq += ev.length;
				events.push(...ev);
			}
			store.append(events);
		}
		if (other) {
			const om = continuousMessages(other.item).messages;
			store.upsertSession({ id: other.sessionId, cwd, startedAt: new Date(om[0]?.timestamp ?? 0).toISOString(), sessionFile: "" });
			for (let i = 0; i < om.length; i += 500) store.append(om.slice(i, i + 500).flatMap((m) => messageToEvents(other.sessionId, m)));
		}
	} finally {
		store.close();
	}
	const chars = messages.reduce((n, m) => n + (m.content[0]?.text?.length ?? 0), 0);
	return { sessionFile, sessionId, messages: messages.length, chars, evidenceSeqs };
}
