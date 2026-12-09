import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { buildContinuous, continuousMessages } from "../scripts/lme/continuous-session.ts";
import { planRolling } from "../scripts/lme/rolling-summary.ts";
import { MemoryStore } from "../extensions/memory/store.ts";

const item = {
	question_id: "q1",
	question_type: "multi-session",
	question: "How many bikes?",
	question_date: "2023/06/01 (Thu) 10:00",
	answer: "2",
	haystack_dates: ["2023/05/01 (Mon) 09:00", "2023/05/01 (Mon) 09:00", "2023/05/20 (Sat) 18:30"],
	haystack_session_ids: ["a", "b", "c"],
	haystack_sessions: [
		[
			{ role: "user", content: "I bought a road bike.", has_answer: true },
			{ role: "assistant", content: "Nice!" },
		],
		[
			{ role: "user", content: "Recipe ideas?" },
			{ role: "assistant", content: "  " }, // empty turns are skipped
			{ role: "assistant", content: "Try pasta." },
		],
		[
			{ role: "user", content: "Got a gravel bike too.", has_answer: true },
			{ role: "assistant", content: "Two bikes now." },
		],
	],
};

test("continuous history: dated user turns, strictly increasing times, evidence indexes", () => {
	const { messages, evidence } = continuousMessages(item);
	assert.equal(messages.length, 6);
	assert.equal(messages[0].content[0].text, "[2023/05/01 (Mon) 09:00]\nI bought a road bike.");
	assert.equal(messages[1].role, "assistant");
	// sessions a and b share a start time: timestamps still increase
	for (let i = 1; i < messages.length; i++) assert.ok(messages[i].timestamp > messages[i - 1].timestamp);
	assert.deepEqual(evidence, [0, 4]);
});

test("buildContinuous writes a session pi can load and a memory DB whose seqs match the messages", () => {
	const dir = mkdtempSync(join(tmpdir(), "lmec-"));
	try {
		const b = buildContinuous(item as any, join(dir, "ws"), join(dir, "sessions"), join(dir, "m.db"));
		assert.equal(b.messages, 6);
		assert.deepEqual(b.evidenceSeqs, [0, 4]);
		const sm = SessionManager.open(b.sessionFile);
		assert.equal(sm.getSessionId(), b.sessionId);
		assert.equal(sm.buildSessionContext().messages.length, 6);
		const store = new MemoryStore(join(dir, "m.db"));
		try {
			const { messages } = continuousMessages(item);
			messages.forEach((m, i) => {
				assert.deepEqual(store.seqRange(b.sessionId, m.role, new Date(m.timestamp).toISOString()), { first: i, last: i });
			});
		} finally {
			store.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("buildContinuous with a preset compaction: pi resumes with the summary plus the kept messages", () => {
	const dir = mkdtempSync(join(tmpdir(), "lmec-"));
	try {
		const b = buildContinuous(item as any, join(dir, "ws"), join(dir, "sessions"), join(dir, "m.db"), {
			summary: "User owns a road bike (2023/05/01).",
			firstKept: 4,
			tokensBefore: 100,
		});
		const ctx = SessionManager.open(b.sessionFile).buildSessionContext().messages as any[];
		assert.equal(ctx.length, 3); // summary + the last user/assistant pair
		assert.match(JSON.stringify(ctx[0]), /road bike \(2023\/05\/01\)/);
		assert.match(JSON.stringify(ctx[1]), /gravel bike/);
	} finally {
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {}
	}
});

test("planRolling: recent window starts at a user message, chunks cover the rest without splitting turns", () => {
	const msgs = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? "assistant" : "user" }));
	const tokens = msgs.map(() => 100);
	const p = planRolling(msgs, tokens, 450, 500);
	assert.equal(msgs[p.firstKept].role, "user");
	assert.ok(tokens.slice(p.firstKept).reduce((a, b) => a + b, 0) <= 500);
	assert.equal(p.chunks[0][0], 0);
	assert.equal(p.chunks.at(-1)![1], p.firstKept);
	for (let i = 1; i < p.chunks.length; i++) assert.equal(p.chunks[i][0], p.chunks[i - 1][1]);
	for (const [a, b] of p.chunks) {
		assert.equal(msgs[a].role, "user");
		assert.ok(b - a <= 5);
	}
	assert.equal(p.tokensBefore, 2000);
	// A huge last turn still keeps one user turn verbatim.
	const q = planRolling(msgs, msgs.map((_, i) => (i >= 18 ? 10_000 : 10)), 100, 500);
	assert.equal(q.firstKept, 18);
});
