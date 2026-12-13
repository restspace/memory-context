import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyOffload, autoHigh, emptyState, messageKeys, offloadConfigFromEnv, type OffloadConfig } from "../extensions/memory/offload.ts";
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

// ---- middle: "outline" ------------------------------------------------------------------------------

const ocfg: OffloadConfig = { ...cfg, middle: "outline", outlineBudget: 300 };

/** A coding session with reads, edits and commands, so the outline has every kind of step. */
function codingSession(n: number) {
	const msgs: any[] = [{ role: "user", content: "Task: implement the release notes.", timestamp: T0 }];
	let t = T0;
	for (let i = 0; i < n; i++) {
		const r = `r${i}`, e = `e${i}`, b = `b${i}`;
		msgs.push({ role: "assistant", content: [{ type: "toolCall", id: r, name: "read", arguments: { path: `src/f${i}.py`, offset: 10, limit: 200 } }], timestamp: (t += 1000) });
		msgs.push({ role: "toolResult", toolCallId: r, toolName: "read", content: [{ type: "text", text: Array.from({ length: 200 }, (_, k) => `line ${k} ` + "y".repeat(30)).join("\n") }], timestamp: (t += 1000) });
		msgs.push({ role: "assistant", content: [{ type: "text", text: `Fixing item ${i}.` }, { type: "toolCall", id: e, name: "edit", arguments: { path: `src/f${i}.py`, edits: [{ oldText: "a", newText: "b" }] } }], timestamp: (t += 1000) });
		msgs.push({ role: "toolResult", toolCallId: e, toolName: "edit", content: [{ type: "text", text: "Successfully replaced 1 block(s)." }], details: { diff: "   40 x\n- 41 old\n+ 41 new\n+ 42 more\n   43 y" }, timestamp: (t += 1000) });
		msgs.push({ role: "assistant", content: [{ type: "toolCall", id: b, name: "bash", arguments: { command: `pytest tests/test_f${i}.py -q` } }], timestamp: (t += 1000) });
		msgs.push({ role: "toolResult", toolCallId: b, toolName: "bash", content: [{ type: "text", text: `....\n${i} passed in 0.1s` }], timestamp: (t += 1000) });
	}
	return msgs;
}

test("outline mode: a cut drops old turns whole (no stubs), lands under low and keeps recent work verbatim", () => {
	const msgs = codingSession(40);
	const r = applyOffload(msgs, emptyState(), ocfg);
	assert.equal(r.cut, true);
	assert.ok(r.tokens <= ocfg.low, `tokens ${r.tokens}`);
	assert.equal(r.messages[0], msgs[0]);
	const rest = r.messages.slice(2);
	assert.ok(rest.every((m: any) => !JSON.stringify(m.content).includes("[offloaded to memory")), "no stubs");
	assert.ok(rest.every((m: any) => msgs.includes(m)), "kept messages are the originals");
	assert.equal(r.messages.at(-1), msgs.at(-1));
	assertPaired(r.messages);
});

test("outline mode: the marker lists steps one per line, newest kept within the budget", () => {
	const msgs = codingSession(40);
	const r = applyOffload(msgs, emptyState(), ocfg);
	const marker = r.messages[1].content[0].text as string;
	assert.match(marker, /one line per step/);
	assert.match(marker, /read src\/f\d+\.py lines 10-209/);
	assert.match(marker, /edit src\/f\d+\.py lines 41-42 \(\+2\/-1\)/);
	assert.match(marker, /\$ pytest tests\/test_f\d+\.py -q -> 2 lines, last: \d+ passed in 0\.1s/);
	assert.match(marker, /note: Fixing item \d+\./);
	assert.match(marker, /steps before these are in memory only/);
	const outline = marker.split("\n").filter((l) => /^(read|edit|\$|note:)/.test(l));
	assert.ok(outline.reduce((n, l) => n + Math.ceil(l.length / 4) + 1, 0) <= ocfg.outlineBudget!);
	assert.doesNotMatch(marker, /Tools used:/);
});

test("outline mode: history costs a bounded amount however long the session runs", () => {
	let state = emptyState();
	let msgs = codingSession(400);
	// apply at growing lengths, as pi does before each model call
	let last: any;
	for (let n = 50; n <= msgs.length; n += 50) {
		last = applyOffload(msgs.slice(0, n), state, ocfg);
		state = last.state;
	}
	const marker = last.messages[1].content[0].text as string;
	assert.ok(Math.ceil(marker.length / 4) < ocfg.outlineBudget! + 600, `marker ${marker.length} chars`);
	assert.ok(last.tokens <= ocfg.high);
});

test("outline mode in a chat: one line per user and assistant message, no quoted user messages", () => {
	const msgs: any[] = [];
	let t = T0;
	for (let i = 0; i < 120; i++) {
		msgs.push({ role: "user", content: `[2023/05/${String((i % 28) + 1).padStart(2, "0")} (Mon) 10:00] I adopted cat number ${i}. ` + "Some detail. ".repeat(60), timestamp: (t += 1000) });
		msgs.push({ role: "assistant", content: [{ type: "text", text: `Congratulations on cat ${i}! ` + "Advice. ".repeat(150) }], timestamp: (t += 1000) });
	}
	const chat: OffloadConfig = { ...ocfg, markerUser: "none", pinFirst: false };
	const r = applyOffload(msgs, emptyState(), chat);
	assert.equal(r.cut, true);
	const marker = r.messages[0].content[0].text as string;
	assert.match(marker, /What was said in that part, one line per message/);
	assert.match(marker, /^user: \[2023\/05\/\d+ \(Mon\) 10:00\] I adopted cat number \d+\./m);
	assert.match(marker, /^note: Congratulations on cat \d+!/m);
	assert.doesNotMatch(marker, /read code from disk/);
	assert.doesNotMatch(marker, /The user's (last|messages)/);
	assert.ok(r.tokens <= chat.low);
});

test("offloadConfigFromEnv reads the middle mode and outline budget", () => {
	const c = offloadConfigFromEnv({ PI_MEMORY_OFFLOAD_MIDDLE: "outline", PI_MEMORY_OFFLOAD_OUTLINE: "1800" });
	assert.equal(c.middle, "outline");
	assert.equal(c.outlineBudget, 1800);
	assert.equal(offloadConfigFromEnv({}).middle, "stub");
});

// ---- outline mode: trimming, progress, auto trigger ---------------------------------------------------

test("outline mode: long old command output is trimmed to head and tail; reads stay verbatim", () => {
	const msgs = codingSession(40).map((m: any) =>
		m.role === "toolResult" && m.toolName === "bash" ? { ...m, content: [{ type: "text", text: Array.from({ length: 300 }, (_, k) => `out ${k}`).join("\n") }] } : m,
	);
	const r = applyOffload(msgs, emptyState(), { ...ocfg, trimChars: 1_000 });
	assert.ok(r.cut);
	const bash = r.messages.filter((m: any) => m.toolName === "bash");
	const trimmed = bash.filter((m: any) => /lines \(\d+ chars in all\) trimmed/.test(m.content[0].text));
	assert.ok(trimmed.length > 0, "some old bash output trimmed");
	assert.match(trimmed[0].content[0].text, /^out 0\n/);
	assert.match(trimmed[0].content[0].text, /out 299$/);
	assert.equal(bash.at(-1), msgs.filter((m: any) => m.toolName === "bash").at(-1), "the newest output is untouched");
	assert.ok(r.messages.filter((m: any) => m.toolName === "read").every((m: any) => msgs.includes(m)), "reads verbatim");
	assertPaired(r.messages);
});

test("outline mode: the marker lists every file changed in the moved-out part, and pins come first", () => {
	const msgs = codingSession(400);
	const state = { ...emptyState(), pins: [{ id: 1, note: "done: items 1-3; next: 4" }], nextPinId: 2 };
	const r = applyOffload(msgs, state, ocfg);
	const marker = r.messages[1].content[0].text as string;
	assert.match(marker, /Files you changed in that part/);
	assert.match(marker, /src\/f0\.py \(1 edit, lines 41-42\)/); // the oldest edit, long gone from the capped outline
	assert.match(marker, /and \d+ more files/);
	assert.ok(marker.indexOf("[pin 1] done: items 1-3") < marker.indexOf("one line per step"));
});

test("auto trigger: the next cut point follows sqrt(2 * ratio * growth * (low - fixed))", () => {
	const acfg: OffloadConfig = { ...ocfg, auto: { ratio: 12.5, max: 128_000 } };
	assert.equal(autoHigh(acfg, emptyState(), 30_000, 1_000), acfg.high); // no growth rate seen yet
	const st = { ...emptyState(), calls: 40, afterCut: 8_000 };
	const h = autoHigh(acfg, st, 28_000, 1_000); // g = 500 tokens/call
	assert.equal(h, Math.round(acfg.low + Math.sqrt(2 * 12.5 * 500 * (acfg.low - 1_000))));
	assert.equal(autoHigh({ ...acfg, auto: { ratio: 12.5, max: 12_000 } }, st, 28_000, 1_000), 12_500); // floor 1.25 * low wins over max
	// in a session: calls are counted between cuts and the trigger moves after the second cut
	let s = emptyState();
	const msgs = codingSession(400);
	const highs: number[] = [];
	for (let n = 10; n <= msgs.length; n += 6) {
		const r = applyOffload(msgs.slice(0, n), s, acfg);
		s = r.state;
		if (r.cut) highs.push(s.high!);
	}
	assert.ok(highs.length >= 3);
	assert.equal(highs[0], acfg.high);
	assert.notEqual(highs[1], acfg.high);
});
