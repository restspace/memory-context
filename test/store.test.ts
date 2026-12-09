import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore, toOrQuery } from "../extensions/memory/store.ts";
import { messageToEvents } from "../extensions/memory/events.ts";
import { importSessions } from "../extensions/memory/importer.ts";

function fresh() {
	const dir = mkdtempSync(join(tmpdir(), "pi-mem-"));
	return { dir, store: new MemoryStore(join(dir, "m.db")), done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("append, search, read round trip", () => {
	const { store, done } = fresh();
	try {
		store.upsertSession({ id: "sess-aaaa-1111", cwd: "/proj" });
		store.append([
			{ sessionId: "sess-aaaa-1111", role: "user", kind: "text", content: "The staging database password rotates every Tuesday." },
			{ sessionId: "sess-aaaa-1111", role: "assistant", kind: "tool_call", toolName: "bash", content: 'bash {"command":"npm test src/auth/login.test.ts"}' },
			{ sessionId: "sess-aaaa-1111", role: "tool", kind: "tool_result", toolName: "bash", content: "FAIL src/auth/login.test.ts expected 401 got 500" },
		]);
		const r = store.search("rotates Tuesday");
		assert.equal(r.mode, "raw");
		assert.equal(r.hits.length, 1);
		assert.equal(r.hits[0].seq, 0);

		// Porter stemming: "rotating" finds "rotates".
		assert.equal(store.search("rotating").hits.length, 1);

		// A path is invalid FTS5 syntax; it falls back to OR mode and still finds the events.
		const p = store.search("src/auth/login.test.ts");
		assert.equal(p.mode, "or");
		assert.ok(p.hits.length >= 2);

		const rows = store.read("sess-aaaa-1111", 1, 2);
		assert.deepEqual(rows.map((x) => x.seq), [1, 2]);
		assert.equal(store.resolveSessionId("sess-aaaa"), "sess-aaaa-1111");
		// UUIDv7-style ids share a time prefix; the short id is the random tail.
		store.upsertSession({ id: "01a2500a-25f9-7405-9671-1243ea000c93" });
		store.upsertSession({ id: "01a2500a-37b3-70d5-95bd-d5fb15f31552" });
		assert.equal(store.resolveSessionId("01a2500a"), undefined);
		assert.equal(store.resolveSessionId("ea000c93"), "01a2500a-25f9-7405-9671-1243ea000c93");
	} finally {
		store.close();
		done();
	}
});

test("memory tool results are logged but not indexed", () => {
	const { store, done } = fresh();
	try {
		store.upsertSession({ id: "s1" });
		store.append([
			{ sessionId: "s1", role: "tool", kind: "tool_result", toolName: "sessions_search", content: "zebra hit from an earlier search" },
			{ sessionId: "s1", role: "user", kind: "text", content: "zebra crossing" },
		]);
		const hits = store.search("zebra").hits;
		assert.equal(hits.length, 1);
		assert.equal(hits[0].kind, "text");
		assert.equal(store.stats().events, 2);
	} finally {
		store.close();
		done();
	}
});

test("seq continues across store instances (resumed session)", () => {
	const { dir, store, done } = fresh();
	try {
		store.upsertSession({ id: "s1" });
		store.append([{ sessionId: "s1", role: "user", kind: "text", content: "one" }]);
		store.close();
		const again = new MemoryStore(join(dir, "m.db"));
		again.append([{ sessionId: "s1", role: "user", kind: "text", content: "two" }]);
		assert.deepEqual(again.read("s1", 0, 10).map((r) => r.seq), [0, 1]);
		again.close();
	} finally {
		done();
	}
});

test("read-only query rejects writes and multiple statements", () => {
	const { store, done } = fresh();
	try {
		store.upsertSession({ id: "s1" });
		store.append([{ sessionId: "s1", role: "user", kind: "text", content: "hello" }]);
		assert.equal(store.query("SELECT COUNT(*) AS n FROM events").rows[0].n, 1);
		assert.throws(() => store.query("DELETE FROM events"));
		assert.throws(() => store.query("SELECT 1; DELETE FROM events"));
		// Even a WITH that smuggles a write is refused by the read-only connection.
		assert.throws(() => store.query("WITH x AS (SELECT 1) INSERT INTO sessions(id) VALUES ('evil')"));
		assert.equal(store.stats().sessions, 1);
	} finally {
		store.close();
		done();
	}
});

test("messageToEvents splits assistant messages", () => {
	const ev = messageToEvents("s", {
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "consider the cache" },
			{ type: "text", text: "Running tests." },
			{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test" } },
		],
		model: "m",
		provider: "p",
		stopReason: "toolUse",
		timestamp: 0,
	});
	assert.deepEqual(ev.map((e) => e.kind), ["thinking", "text", "tool_call"]);
	assert.equal(ev[2].toolCallId, "c1");
	assert.equal(messageToEvents("s", { role: "system", content: "x" }).length, 0);
});

test("importSessions backfills and skips known sessions", () => {
	const { dir, store, done } = fresh();
	try {
		const sessDir = join(dir, "sessions", "--proj--");
		mkdirSync(sessDir, { recursive: true });
		const lines = [
			{ type: "session", version: 3, id: "imp-1", timestamp: "2026-12-01T10:00:00.000Z", cwd: "/proj" },
			{ type: "message", id: "a", parentId: null, timestamp: "2026-12-01T10:00:01.000Z", message: { role: "user", content: "use pnpm not npm", timestamp: 1 } },
			{ type: "message", id: "b", parentId: "a", timestamp: "2026-12-01T10:00:02.000Z", message: { role: "assistant", content: [{ type: "text", text: "Noted." }], stopReason: "stop", timestamp: 2 } },
		];
		writeFileSync(join(sessDir, "x.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n"));
		const r1 = importSessions(store, join(dir, "sessions"));
		assert.equal(r1.imported, 1);
		assert.equal(r1.events, 2);
		assert.equal(store.search("pnpm").hits[0].ts, "2026-12-01T10:00:01.000Z");
		const r2 = importSessions(store, join(dir, "sessions"));
		assert.equal(r2.skipped, 1);
	} finally {
		store.close();
		done();
	}
});

test("toOrQuery", () => {
	assert.equal(toOrQuery("src/auth/login.ts AND fail"), '"src" OR "auth" OR "login" OR "ts" OR "fail"');
	assert.equal(toOrQuery("!!!"), "");
});

test("grouped search: sessions oldest first, full count, omitted range, fallback", () => {
	const { store, done } = fresh();
	try {
		const add = (id: string, date: string, texts: [string, string][]) => {
			store.upsertSession({ id, startedAt: `${date}T10:00:00.000Z` });
			store.append(texts.map(([role, content]) => ({ sessionId: id, ts: `${date}T10:00:00.000Z`, role: role as "user", kind: "text" as const, content })));
		};
		// The newest session has the strongest match, so relevance order and date order differ.
		add("s-old", "2023-03-02", [["user", "I missed the fun run on March 5 because of work."], ["assistant", "Sorry to hear that."]]);
		add("s-mid", "2023-03-28", [["user", "Work got in the way again: no fun run on March 26."], ["assistant", "Fun run training tips: fun run pacing."]]);
		add("s-new", "2023-04-20", [["user", "fun run fun run fun run"], ["assistant", "ok"]]);
		add("s-other", "2023-04-21", [["user", "Unrelated: my bike chain broke."]]);

		const all = store.searchGrouped('"fun run"', { sessions: 8 });
		assert.equal(all.totalSessions, 3);
		assert.deepEqual(all.groups.map((g) => g.sessionId), ["s-old", "s-mid", "s-new"]); // oldest first
		assert.equal(all.groups.find((g) => g.sessionId === "s-mid")!.matches, 2);
		assert.equal(all.omitted.count, 0);
		const mid = all.groups.find((g) => g.sessionId === "s-mid")!;
		assert.deepEqual(mid.hits.map((h) => h.seq), [0, 1]); // seq order within a session
		assert.match(mid.hits[0].content, /March 26/);

		// Only the 2 best sessions shown; the third is counted and its date reported.
		const top = store.searchGrouped('"fun run"', { sessions: 2 });
		assert.equal(top.groups.length, 2);
		assert.equal(top.totalSessions, 3);
		assert.equal(top.omitted.count, 1);
		assert.ok(top.omitted.first);
		assert.ok(top.groups.every((g, i, a) => i === 0 || (a[i - 1].startedAt ?? "") <= (g.startedAt ?? "")));

		// Filters apply; an all-words query with no match falls back to OR.
		assert.equal(store.searchGrouped('"fun run"', { since: "2023-04-01" }).totalSessions, 1);
		const fb = store.searchGrouped("bike marathon");
		assert.equal(fb.mode, "or");
		assert.deepEqual(fb.groups.map((g) => g.sessionId), ["s-other"]);
		assert.equal(store.searchGrouped("zzzz").groups.length, 0);
	} finally {
		store.close();
		done();
	}
});

test("search format: grouped layout, full user text, hint, flat default", async () => {
	const { formatGrouped, formatFlat, searchFormatFromEnv } = await import("../extensions/memory/format.ts");
	const { store, done } = fresh();
	try {
		store.upsertSession({ id: "0190aaaa-bbbb-7ccc-8ddd-000000000001", startedAt: "2023-03-02T10:00:00.000Z" });
		const long = `I missed the fun run on March 5. ${"filler words ".repeat(100)}`;
		store.append([
			{ sessionId: "0190aaaa-bbbb-7ccc-8ddd-000000000001", role: "user", kind: "text", content: long },
			{ sessionId: "0190aaaa-bbbb-7ccc-8ddd-000000000001", role: "assistant", kind: "text", content: `A fun run is a casual race. ${"more text ".repeat(200)}` },
		]);
		assert.equal(searchFormatFromEnv({}).layout, "flat");
		const f = searchFormatFromEnv({ PI_MEMORY_SEARCH_FORMAT: "grouped", PI_MEMORY_USER_FULL: "1", PI_MEMORY_USER_MAX_CHARS: "300", PI_MEMORY_SEARCH_HINT: "1" });
		const out = formatGrouped(store.searchGrouped('"fun run"'), f, '"fun run"');
		assert.match(out, /^Matches in 1 session for "fun run" \(2023-03-02 → 2023-03-02\), oldest first/);
		assert.match(out, /00000001 {2}Thu 2023-03-02 10:00 {2}\(2 matching events, rank 1\)/);
		assert.match(out, /#0 user: I missed the fun run on March 5\. filler/); // full text, not a snippet
		assert.match(out, /more chars\]/); // capped at 300
		assert.match(out, /#1 assistant: .*\[fun run\]/); // assistant keeps the snippet
		assert.match(out, /check every relevant session/);
		const plain = formatFlat(store.search('"fun run"'), searchFormatFromEnv({}));
		assert.match(plain, /^\[00000001 #\d\] \S+ \S+ (user|assistant)/);
		assert.ok(plain.length < 700, "flat default shows snippets, not full text"); // the user event alone is ~1.3k chars
	} finally {
		store.close();
		done();
	}
});

test("search order: newest/oldest re-order the most relevant matches by time", () => {
	const { store, done } = fresh();
	try {
		const add = (id: string, date: string, content: string) => {
			store.upsertSession({ id, startedAt: `${date}T10:00:00.000Z` });
			store.append([{ sessionId: id, ts: `${date}T10:00:00.000Z`, role: "user", kind: "text", content }]);
		};
		add("s1", "2023-03-11", "I recently got a new 50mm prime camera lens, a great camera lens for portraits.");
		add("s2", "2023-05-19", "Thinking about which camera lens to use for astrophotography.");
		add("s3", "2023-08-30", "I just bought a 70-200mm zoom lens for my camera.");
		const rel = store.search("camera lens").hits.map((h) => h.sessionId);
		assert.equal(rel[0], "s1"); // most term matches
		assert.deepEqual(store.search("camera lens", { order: "newest" }).hits.map((h) => h.sessionId), ["s3", "s2", "s1"]);
		assert.deepEqual(store.search("camera lens", { order: "oldest", limit: 2 }).hits.map((h) => h.sessionId), ["s1", "s2"]);
		// Grouped: newest lists sessions newest first; per-session hits still chosen by relevance.
		assert.deepEqual(store.searchGrouped("camera lens", { order: "newest" }).groups.map((g) => g.sessionId), ["s3", "s2", "s1"]);
		assert.deepEqual(store.searchGrouped("camera lens").groups.map((g) => g.sessionId), ["s1", "s2", "s3"]);
	} finally {
		store.close();
		done();
	}
});

test("sql guide: current session hidden, FTS snippet through the view, totals and cut notices", async () => {
	const { formatSqlResult } = await import("../extensions/memory/sql-guide.ts");
	const { store, done } = fresh();
	try {
		store.upsertSession({ id: "past-1", startedAt: "2023-05-01T10:00:00Z" });
		store.upsertSession({ id: "current-1" });
		const rows = Array.from({ length: 5 }, (_, i) => ({ sessionId: "past-1", role: "user" as const, kind: "text" as const, content: `I bought plant number ${i}` }));
		store.append(rows);
		store.append([{ sessionId: "current-1", role: "user", kind: "text", content: "How many plants did I buy?" }]);
		const fts = `SELECT e.session_id, snippet(events_fts, 0, '[', ']', '…', 8) AS s FROM events_fts JOIN events e ON e.id = events_fts.rowid WHERE events_fts MATCH 'plant*'`;

		const all = store.query(fts);
		assert.equal(all.totalRows, 6);
		const past = store.query(fts, 200, "current-1");
		assert.equal(past.totalRows, 5);
		assert.ok(past.rows.every((r) => r.session_id === "past-1"));
		assert.match(String(past.rows[0].s), /\[plant\]/);
		assert.equal(store.query("SELECT COUNT(*) AS n FROM sessions", 200, "current-1").rows[0].n, 1);
		// switching back drops the views
		assert.equal(store.query("SELECT COUNT(*) AS n FROM events").rows[0].n, 6);

		const cut = store.query("SELECT seq, content FROM events", 2, "current-1");
		assert.equal(cut.rows.length, 2);
		assert.equal(cut.truncated, true);
		assert.match(formatSqlResult(cut), /CUT: showing 2 of 5 rows \(the 200-row limit\)/);
		assert.match(formatSqlResult(past), /\(5 rows\)$/);
		const big = formatSqlResult({ columns: ["c"], rows: Array.from({ length: 30 }, () => ({ c: "x".repeat(3000) })), totalRows: 30 });
		assert.match(big, /CUT: showing 12 of 30 rows \(the output size limit\)/);
		assert.match(formatSqlResult({ columns: ["c"], rows: [], totalRows: 0 }), /^\(0 rows\)/);
	} finally {
		store.close();
		done();
	}
});

test("sql guide v2: user messages in full in the excerpt example, by-name guideline, v1 unchanged", async () => {
	const { sqlGuideText, SQL_GUIDE_DESCRIPTION } = await import("../extensions/memory/sql-guide.ts");
	const v1 = sqlGuideText("1"), v2 = sqlGuideText("2");
	assert.equal(v1.description, SQL_GUIDE_DESCRIPTION);
	assert.match(v2.description, /CASE WHEN e\.role = 'user' THEN e\.content ELSE snippet/);
	assert.ok(v2.guidelines.some((g) => /by name/.test(g)) && v2.guidelines.some((g) => /excerpt/.test(g)));
	const { store, done } = fresh();
	try {
		store.upsertSession({ id: "p" });
		store.append([
			{ sessionId: "p", role: "user", kind: "text", content: "Can you help with the schema? By the way, we moved CI to Buildkite last week." },
			{ sessionId: "p", role: "assistant", kind: "text", content: "Sure. " + "Long migration advice. ".repeat(100) },
		]);
		const sql = v2.description.split("\n").slice(v2.description.split("\n").findIndex((l) => l.startsWith("-- best matches")) + 1).join("\n").split(";")[0];
		const r = store.query(sql);
		const user = r.rows.find((x) => x.role === "user");
		assert.match(String(user?.text), /Buildkite last week/);
		assert.ok(String(r.rows.find((x) => x.role === "assistant")?.text).length < 400);
	} finally {
		store.close();
		done();
	}
});
