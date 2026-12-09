import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPi } from "../scripts/lib/pi.ts";

// Stand-ins for the pi CLI that print JSON-mode events.
function fakeCli(dir: string, name: string, body: string): string {
	const p = join(dir, name);
	writeFileSync(p, `const out = (e) => process.stdout.write(JSON.stringify(e) + "\\n");\n${body}`);
	return p;
}

const base = (dir: string, cli: string) => ({
	cli,
	prompts: ["q"],
	model: "m",
	tools: [],
	cwd: dir,
	env: process.env,
	logFile: join(dir, `${cli.split(/[\\/]/).pop()}.log`),
	timeoutMs: 60_000,
});

test("runPi: a normal run keeps the answer and usage", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-fake-"));
	try {
		const cli = fakeCli(
			dir,
			"ok.js",
			`out({ type: "message_start" });
out({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "forty-two" } });
out({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "forty-two" }], usage: { input: 1, output: 2, cost: { total: 0.5 } } } });`,
		);
		const r = await runPi(base(dir, cli));
		assert.equal(r.answer, "forty-two");
		assert.equal(r.usage.cost, 0.5);
		assert.ok(!r.runaway && !r.timedOut);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runPi: a reply streaming whitespace forever is killed as a runaway, long before the timeout", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-fake-"));
	try {
		const cli = fakeCli(
			dir,
			"runaway.js",
			`out({ type: "message_start" });
out({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta: '{"sql":"SELECT 1"}' } });
setInterval(() => { for (let i = 0; i < 200; i++) out({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", delta: "\\r" } }); }, 5);`,
		);
		const t0 = Date.now();
		const r = await runPi(base(dir, cli));
		assert.equal(r.runaway, true);
		assert.equal(r.timedOut, false);
		assert.ok(Date.now() - t0 < 20_000, `took ${Date.now() - t0} ms`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
