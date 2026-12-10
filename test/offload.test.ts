import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyOffload, emptyState, messageKeys, offloadConfigFromEnv, type OffloadConfig } from "../extensions/memory/offload.ts";
import { MemoryStore } from "../extensions/memory/store.ts";

const T0 = Date.UTC(2026, 11, 1, 9, 0, 0);
const cfg: OffloadConfig = { high: 20_000, low: 10_000, recent: 4_000, stubChars: 2_000, markerUser: "full", markerBudget: 1_500, pinFirst: true, recallHint: true };

/** A coding session: the task, then n rounds of read-file / result / remark. Big file contents. */
function session(n: number, resultChars = 8_000) {
	const msgs: any[] = [{ role: "user", content: "Task: refactor the billing module.", timestamp: T0 }];
	let t = T0;
	for (let i = 0; i < n; i++) {
		const id = `call_${i}`;
		msgs.push({ role: "assistant", content: [{ type: "thinking", thinking: `thinking ${i}` }, { type: "toolCall", id, name: "read", arguments: { path: `src/f${i}.ts` } }], timestamp: (t += 1000) });
		msgs.push({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: `// file ${i}\n` + "x".repeat(resultChars) }], timestamp: (t += 1000) });
		msgs.push({ role: "assistant", content: [{ type: "text", text: `File ${i} looks fine. ` + "Reasoning about it. ".repeat(80) }], timestamp: (t += 1000) });
		if (i % 5 === 4) msgs.push({ role: "user", content: `Remember: constant number ${i} is ${i * 7}.`, timestamp: (t += 1000) });
	}
	return msgs;
}

const tokens = (ms: any[]) => ms.reduce((n, m) => n + Math.ceil(JSON.stringify(m.content).length / 4), 0);

function assertPaired(out: any[]) {
	// Every tool result must follow the assistant message that made the call.
	const calls = new Set<string>();
	for (const m of out) {
		if (m.role === "assistant") for (const b of m.content) if (b.type === "toolCall") calls.add(b.id);
		if (m.role === "toolResult") assert.ok(calls.has(m.toolCallId), `orphan tool result ${m.toolCallId}`);
	}
}

test("under the high limit nothing changes", () => {
	const msgs = session(3);
	const r = applyOffload(msgs, emptyState(), cfg);
	assert.equal(r.cut, false);
	assert.deepEqual(r.messages, msgs);
});

test("a cut keeps the task, adds a marker, keeps recent turns verbatim and lands under low", () => {
	const msgs = session(40);
	const r = applyOffload(msgs, emptyState(), cfg);
	assert.equal(r.cut, true);
	assert.ok(r.tokens <= cfg.low, `tokens ${r.tokens}`);
	assert.equal(r.messages[0], msgs[0]); // pinned task
	const marker = r.messages[1].content[0].text as string;
	assert.match(marker, /^\[Memory: the earlier part/);
	assert.match(marker, /Files: src\/f/);
	assert.match(marker, /Remember: constant number/); // user messages carried in the marker
	assert.equal(r.messages.at(-1), msgs.at(-1)); // most recent message untouched (same object)
	assertPaired(r.messages);
	assert.equal(r.state.cuts, 1);
});

test("between cuts the prefix is identical, so the prompt cache holds", () => {
	const msgs = session(40);
	const a = applyOffload(msgs, emptyState(), cfg);
	const more = [...msgs, { role: "user", content: "next?", timestamp: T0 + 10_000_000 }];
	const b = applyOffload(more, a.state, cfg);
	assert.equal(b.cut, false);
	assert.deepEqual(b.messages.slice(0, a.messages.length), a.messages);
});

test("growing past high again makes a second cut that moves the boundary forward", () => {
	const msgs = session(40);
	const a = applyOffload(msgs, emptyState(), cfg);
	const longer = [...msgs, ...session(30).slice(1).map((m: any) => ({ ...m, timestamp: m.timestamp + 1e8, toolCallId: m.toolCallId && `${m.toolCallId}b`, content: Array.isArray(m.content) ? m.content.map((c: any) => (c.type === "toolCall" ? { ...c, id: `${c.id}b` } : c)) : m.content }))];
	const b = applyOffload(longer, a.state, cfg);
	assert.equal(b.cut, true);
	assert.ok(b.tokens <= cfg.low);
	const keys = messageKeys(longer);
	assert.ok(keys.indexOf(b.state.dropBefore!) > keys.indexOf(a.state.dropBefore!));
	assertPaired(b.messages);
	assert.equal(b.state.cuts, 2);
});

test("when stubbing large tool output is enough, nothing is dropped", () => {
	const msgs = session(4, 30_000); // ~4 huge results, few turns
	const r = applyOffload(msgs, emptyState(), { ...cfg, high: 20_000, low: 15_000, recent: 8_000 });
	assert.equal(r.cut, true);
	assert.equal(r.state.dropBefore, undefined);
	assert.equal(r.messages.length, msgs.length);
	const stubbed = r.messages.filter((m: any) => m.role === "toolResult" && /^\[offloaded to memory/.test(m.content[0].text));
	assert.ok(stubbed.length >= 1);
	// thinking is removed from stubbed assistant turns
	assert.ok(!r.messages[1].content.some((b: any) => b.type === "thinking"));
});

test("stubs and marker point at event seqs; horizon is the first seq still in context", () => {
	const msgs = session(40);
	const seq = new Map(msgs.map((m, i) => [m, { first: i * 2, last: i * 2 + 1 }]));
	const r = applyOffload(msgs, emptyState(), cfg, { sessionId: "S1", seqOf: (m) => seq.get(m) });
	assert.match(r.messages[1].content[0].text, /events seq 0-\d+ of this session \(session_id 'S1'\)/);
	const stub = r.messages.find((m: any) => m.role === "toolResult" && /offloaded/.test(m.content[0].text));
	if (stub) assert.match(stub.content[0].text, /WHERE seq = \d+/);
	const keys = messageKeys(msgs);
	const firstKept = keys.indexOf(r.state.stubBefore!);
	assert.equal(r.state.horizon, firstKept * 2);
});

test("one huge recent result still fits: the recent window gives way", () => {
	const msgs = session(2, 200_000);
	const r = applyOffload(msgs, emptyState(), cfg);
	assert.ok(r.tokens <= cfg.low, `tokens ${r.tokens}`);
	assertPaired(r.messages);
});

test("config from env derives low, recent and marker budget from high", () => {
	const c = offloadConfigFromEnv({ PI_MEMORY_OFFLOAD_HIGH: "40000" });
	assert.equal(c.high, 40_000);
	assert.equal(c.low, 20_000);
	assert.equal(c.recent, 8_000);
	assert.equal(c.markerBudget, 4_000);
	assert.equal(offloadConfigFromEnv({ PI_MEMORY_OFFLOAD_USER: "none" }).markerUser, "none");
});

test("queries see the current session's offloaded events only", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-off-"));
	const store = new MemoryStore(join(dir, "m.db"));
	try {
		store.upsertSession({ id: "past", cwd: "/p" });
		store.upsertSession({ id: "cur", cwd: "/p" });
		store.append([{ sessionId: "past", role: "user", kind: "text", content: "old fact zebra" }]);
		store.append(
			Array.from({ length: 6 }, (_, i) => ({ sessionId: "cur", role: "user" as const, kind: "text" as const, content: `current ${i} zebra` })),
		);
		const q = "SELECT session_id, seq FROM events WHERE id IN (SELECT rowid FROM events_fts WHERE events_fts MATCH 'zebra') ORDER BY session_id, seq";
		// nothing offloaded: the current session is hidden entirely
		assert.deepEqual(store.query(q, 200, { sessionId: "cur", visibleBelow: 0 }).rows.map((r) => `${r.session_id}:${r.seq}`), ["past:0"]);
		// seq 0-3 offloaded
		assert.deepEqual(
			store.query(q, 200, { sessionId: "cur", visibleBelow: 4 }).rows.map((r) => `${r.session_id}:${r.seq}`),
			["cur:0", "cur:1", "cur:2", "cur:3", "past:0"],
		);
		assert.equal(store.query("SELECT COUNT(*) AS n FROM current_events", 200, { sessionId: "cur", visibleBelow: 4 }).rows[0].n, 4);
		// the string form still hides the whole session
		assert.equal(store.query("SELECT COUNT(*) AS n FROM events", 200, "cur").rows[0].n, 1);
		// seqRange finds a message's events by role and timestamp
		const ts = "2026-12-01T09:00:00.000Z";
		store.append([{ sessionId: "cur", role: "assistant", kind: "text", ts, content: "a" }, { sessionId: "cur", role: "assistant", kind: "tool_call", ts, toolName: "read", content: "b" }]);
		assert.deepEqual(store.seqRange("cur", "assistant", ts), { first: 6, last: 7 });
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
