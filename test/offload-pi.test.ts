// End to end: a real pi agent session (in process) with the memory extension in offload mode and a
// scripted model (pi's faux provider), so the hooks run exactly as in use, at no cost.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";

const textOf = (m: any): string =>
	typeof m.content === "string" ? m.content : (m.content ?? []).map((b: any) => b.text ?? b.thinking ?? JSON.stringify(b.arguments ?? "")).join("\n");

test("offload in a live pi session: context stays bounded, evicted content is queryable", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-offload-e2e-"));
	const env = {
		PI_MEMORY_DB: join(dir, "memory.db"),
		PI_MEMORY_OFFLOAD: "1",
		PI_MEMORY_OFFLOAD_HIGH: "8000",
		PI_MEMORY_OFFLOAD_LOW: "4000",
		PI_MEMORY_OFFLOAD_RECENT: "1500",
	};
	const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
	Object.assign(process.env, env);
	const faux = fauxProvider({ models: [{ id: "faux-1", contextWindow: 200_000 }] });
	try {
		// 12 files of ~6k chars; file 0 holds a fact that will be evicted long before it is asked for.
		for (let i = 0; i < 12; i++) {
			// The fact sits mid-file, so a stub's short preview of the file doesn't show it.
			const filler = `line ${i} of filler text.\n`.repeat(125);
			const fact = i === 0 ? "The billing retry limit is 7 attempts.\n" : "";
			writeFileSync(join(dir, `f${i}.txt`), `${filler}${fact}${filler}`);
		}
		const { default: memoryExtension } = await import("../extensions/memory/index.ts");
		const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
		modelRuntime.registerNativeProvider(faux.provider);
		await modelRuntime.setRuntimeApiKey(faux.getModel().provider, "test-key");
		// A pi session with the memory extension; `entries` resumes a saved session.
		const open = async (entries?: any[]) => {
			const resourceLoader = new DefaultResourceLoader({
				cwd: dir,
				agentDir: join(dir, "agent"),
				extensionFactories: [{ name: "memory", factory: memoryExtension }],
				noExtensions: true,
			} as any);
			await resourceLoader.reload?.();
			const { session } = await createAgentSession({
				modelRuntime,
				cwd: dir,
				agentDir: join(dir, "agent"),
				model: faux.getModel(),
				sessionManager: SessionManager.inMemory(dir, undefined, entries),
				settingsManager: SettingsManager.inMemory({ compaction: { enabled: true } } as any),
				resourceLoader,
				tools: ["read", "sessions_query", "memory_pin"],
			});
			await session.bindExtensions({}); // starts the extension runtime and fires session_start, as the CLI does
			return session;
		};
		// Fire session_shutdown, as pi does on exit, so the extension closes its database.
		const close = async (session: any) => {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			session.dispose();
		};
		const session = await open();
		const contexts: any[][] = [];
		const seen = (ctx: any) => contexts.push(ctx.messages);
		const steps: any[] = [];
		steps.push((ctx: any) => (seen(ctx), fauxAssistantMessage(fauxToolCall("memory_pin", { note: "Plan: read all twelve files" }), { stopReason: "toolUse" })));
		for (let i = 0; i < 12; i++) {
			steps.push((ctx: any) => (seen(ctx), fauxAssistantMessage([fauxText(`Reading f${i}. ${"Notes on the previous file. ".repeat(60)}`), fauxToolCall("read", { path: `f${i}.txt` })], { stopReason: "toolUse" })));
		}
		steps.push((ctx: any) => (seen(ctx), fauxAssistantMessage("Read them all.")));
		// Second prompt: the model looks the evicted fact up in current_events.
		steps.push((ctx: any) =>
			(seen(ctx),
			fauxAssistantMessage(
				fauxToolCall("sessions_query", {
					sql: "SELECT seq, substr(content, instr(content, 'retry limit') - 12, 60) AS c FROM current_events WHERE id IN (SELECT rowid FROM events_fts WHERE events_fts MATCH 'retry limit')",
				}),
				{ stopReason: "toolUse" },
			)),
		);
		steps.push((ctx: any) => (seen(ctx), fauxAssistantMessage("7 attempts.")));
		faux.setResponses(steps);

		await session.prompt("Read every file f0.txt to f11.txt.");
		await session.prompt("What is the billing retry limit?");

		assert.equal(faux.getPendingResponseCount(), 0, "all scripted steps ran");
		const est = (ms: any[]) => ms.reduce((n, m) => n + Math.ceil(textOf(m).length / 4), 0);
		const sizes = contexts.map(est);
		// Full history is ~12 x 1.5k tokens; every request stayed well under that.
		assert.ok(Math.max(...sizes) < 9_000, `max context ${Math.max(...sizes)}`);
		const all = session.messages;
		assert.ok(est(all) > 16_000, `full history ${est(all)}`); // twice the high limit

		const last = contexts.at(-1)!;
		const marker = last.find((m: any) => m.role === "user" && /^\[Memory: the earlier part/.test(textOf(m)));
		assert.ok(marker, "marker in context");
		assert.match(textOf(marker), /Pinned notes:\n  \[pin 1\] Plan: read all twelve files/);
		assert.match(textOf(marker), /Files: f0\.txt/);
		// The fact is no longer in context as text, but the query found it in memory.
		const queryResult = last.find((m: any) => m.role === "toolResult" && m.toolName === "sessions_query");
		assert.ok(queryResult, "query ran");
		assert.match(textOf(queryResult), /retry limit is 7/);
		const inContext = last.filter((m: any) => m !== queryResult && /retry limit is 7/.test(textOf(m)));
		assert.equal(inContext.length, 0, "fact was evicted from context");
		// State was persisted as a session entry; compaction never ran.
		const entries = session.sessionManager.getEntries() as any[];
		assert.ok(entries.some((e) => e.type === "custom" && e.customType === "memory-offload" && e.data.cuts >= 1));
		assert.ok(!entries.some((e) => e.type === "compaction"));
		const header = session.sessionManager.getHeader();
		await close(session);

		// Resume from the saved entries: the offload state is restored, so the first request already has
		// the marker and stays bounded, with no new cut.
		const resumed = await open([header, ...entries]);
		const before = (resumed.sessionManager.getEntries() as any[]).filter((e) => e.customType === "memory-offload").length;
		let resumedContext: any[] = [];
		faux.setResponses([(ctx: any) => ((resumedContext = ctx.messages), fauxAssistantMessage("Still here."))]);
		await resumed.prompt("Are you still there?");
		assert.ok(resumedContext.some((m: any) => /^\[Memory: the earlier part/.test(textOf(m))), "marker after resume");
		assert.ok(est(resumedContext) < 9_000, `resumed context ${est(resumedContext)}`);
		const after = (resumed.sessionManager.getEntries() as any[]).filter((e) => e.customType === "memory-offload").length;
		assert.equal(after, before, "no new cut after resume");
		await close(resumed);
	} finally {
		for (const [k, v] of Object.entries(saved)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Windows keeps the database locked if the test failed before shutdown; leave the temp dir.
		}
	}
});
