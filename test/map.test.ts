import { test } from "node:test";
import assert from "node:assert/strict";
import { episodes, formatEpisode, pickEpisodes } from "../extensions/memory/map.ts";

const at = (min: number) => new Date(Date.UTC(2023, 0, 1) + min * 60_000).toISOString();

test("episodes split at gaps over 30 minutes", () => {
	const rows = [
		{ seq: 0, ts: at(0) },
		{ seq: 1, ts: at(1) },
		{ seq: 2, ts: at(29) },
		{ seq: 3, ts: at(120) }, // 91-minute gap
		{ seq: 4, ts: at(121) },
		{ seq: 5, ts: at(60 * 24 * 3) },
	];
	assert.deepEqual(episodes(rows), [
		{ from: 0, to: 2 },
		{ from: 3, to: 4 },
		{ from: 5, to: 5 },
	]);
});

test("pickEpisodes keeps the episodes with most hits, in seq order", () => {
	const eps = [
		{ from: 0, to: 9 },
		{ from: 10, to: 19 },
		{ from: 20, to: 29 },
		{ from: 30, to: 39 },
	];
	const hits = [31, 12, 33, 35, 2, 15];
	assert.deepEqual(pickEpisodes(eps, hits, 2), { picked: [{ from: 10, to: 19 }, { from: 30, to: 39 }], matched: 3 });
	assert.deepEqual(pickEpisodes(eps, [], 2), { picked: [], matched: 0 });
});

test("formatEpisode cuts at the character budget", () => {
	const rows = Array.from({ length: 10 }, (_, i) => ({ seq: i, role: "user", content: "x".repeat(50) }));
	const out = formatEpisode(rows, 200);
	assert.match(out, /^\[0 user\] x+/);
	assert.match(out, /conversation cut at 200 chars/);
	assert.ok(out.length < 300);
});

test("anyTerms ORs plain word lists and keeps expressions", async () => {
	const { anyTerms } = await import("../extensions/memory/map.ts");
	assert.equal(anyTerms("property renovation  house"), "property OR renovation OR house");
	assert.equal(anyTerms("bike* OR cycling"), "bike* OR cycling");
	assert.equal(anyTerms('"model kit" tank'), '"model kit" tank');
});
