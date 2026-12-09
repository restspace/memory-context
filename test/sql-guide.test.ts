import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "../extensions/memory/store.ts";
import {
	OverflowStats,
	SQL_GUIDE_DESCRIPTION_V2,
	formatSqlResult,
	formatSqlResultV3,
	matchTerms,
	shortenLong,
	sqlGuideText,
	termRegex,
} from "../extensions/memory/sql-guide.ts";

test("sql guide v3: description is v2 with the new limits paragraph; guidelines say how to use a cut", () => {
	const v3 = sqlGuideText("3");
	assert.notEqual(v3.description, SQL_GUIDE_DESCRIPTION_V2);
	assert.match(v3.description, /how many rows each search term matched/);
	assert.doesNotMatch(v3.description, /a cut result always ends with a line/);
	assert.ok(v3.description.startsWith(SQL_GUIDE_DESCRIPTION_V2.slice(0, 500)));
	assert.match(v3.guidelines.at(-1)!, /per-term row counts/);
});

test("matchTerms: words and phrases of every MATCH, without operators, numbers or column prefixes", () => {
	const sql = `SELECT 1 FROM events_fts WHERE events_fts MATCH 'wait* OR "peace lily" OR NEAR(alpha beta, 5) AND content:foo' UNION SELECT 2 FROM events_fts WHERE events_fts MATCH 'it''s OR wait*'`;
	assert.deepEqual(matchTerms(sql), ["wait*", "peace lily", "alpha", "beta", "foo", "it's"]);
	assert.deepEqual(matchTerms("SELECT * FROM events"), []);
	assert.ok(termRegex("wait*").test("I was waiting"));
	assert.ok(termRegex("peace lily").test("a Peace  Lily plant"));
	assert.ok(!termRegex("art").test("a smart idea"));
});

test("shortenLong: long messages keep matching sentences and a neighbour; short ones are untouched", () => {
	const filler = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} talks about nothing much at all.`).join(" ");
	const text = `${filler} By the way, my asylum decision finally came after a year. ${filler}`;
	const out = shortenLong(text, [termRegex("asylum")]);
	assert.match(out, /^\[long message, \d+ chars: only sentences with your search words\]/);
	assert.match(out, /my asylum decision finally came after a year\./);
	assert.match(out, /Sentence number 39/); // the neighbour before
	assert.ok(out.length < 400, `${out.length}`);
	assert.equal(shortenLong("short message about asylum", [termRegex("asylum")]), "short message about asylum");
	assert.match(shortenLong(filler, [termRegex("zebra")]), /^\[long message.*\] Sentence number 0/);
});

test("formatSqlResultV3: same as v2 when it fits; shortens long messages; else cuts with an overflow report", () => {
	const small = { columns: ["c"], rows: [{ c: "hello" }], totalRows: 1 };
	assert.equal(formatSqlResultV3(small, []), formatSqlResult(small));

	const longMsg = (i: number) => `${"Unrelated pasted text here. ".repeat(60)}I bought plant ${i} today. ${"More pasted text. ".repeat(40)}`;
	const fits = { columns: ["content"], rows: Array.from({ length: 30 }, (_, i) => ({ content: longMsg(i) })), totalRows: 30 };
	const a = formatSqlResultV3(fits, ["plant*"]);
	assert.match(a, /I bought plant 29 today\./);
	assert.match(a, /\(30 rows; messages over 1000 characters were shortened/);
	assert.doesNotMatch(a, /CUT:/);

	const big = { columns: ["session_id", "started_at", "content"], rows: [] as Record<string, unknown>[], totalRows: 500 };
	const stats = new OverflowStats(["plant*", "zebra"]);
	for (let i = 0; i < 500; i++) {
		const row = { session_id: `s${i % 40}`, started_at: `2023-0${1 + (i % 5)}-10T00:00:00Z`, content: `I bought plant ${i} at the market, it was lovely and green and tall.` };
		if (big.rows.length < 200) big.rows.push(row);
		stats.visit(row);
	}
	const b = formatSqlResultV3(big, ["plant*", "zebra"], stats);
	assert.match(b, /CUT: showing \d+ of 500 rows \(the 200-row limit\)\. All rows: 40 sessions, 2023-01-10 → 2023-05-10\. Rows per search term: plant\* 500, zebra 0\./);
});

test("sql guide v3 end to end: store.query visits every row for the report", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-mem-"));
	const store = new MemoryStore(join(dir, "m.db"));
	try {
		for (let s = 0; s < 30; s++) {
			store.upsertSession({ id: `sess-${s}`, startedAt: `2023-03-${String(1 + (s % 28)).padStart(2, "0")}T10:00:00Z` });
			store.append(Array.from({ length: 10 }, (_, i) => ({ sessionId: `sess-${s}`, role: "user" as const, kind: "text" as const, content: `I waited ${i} hours for the bus; ${"x ".repeat(300)}` })));
		}
		const sql = `SELECT s.started_at, e.session_id, e.seq, e.content FROM events_fts JOIN events e ON e.id = events_fts.rowid JOIN sessions s ON s.id = e.session_id WHERE events_fts MATCH 'wait* OR bus' AND e.role = 'user' ORDER BY s.started_at, e.seq`;
		const terms = matchTerms(sql);
		const stats = new OverflowStats(terms);
		const res = store.query(sql, 200, undefined, stats.visit);
		assert.equal(res.totalRows, 300);
		const out = formatSqlResultV3(res, terms, stats);
		assert.match(out, /CUT: showing \d+ of 300 rows .*All rows: 30 sessions, 2023-03-01 → 2023-03-28\. Rows per search term: wait\* 300, bus 300\./);
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
