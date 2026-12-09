// Dry run of the continuous arms with pi's faux (scripted) model: no API calls, no cost.
// Builds a real question's session exactly as continuous.ts does, resumes it in an in-process pi with the
// memory extension and the arm's settings, and reports what the model would have been sent.
//
//   node scripts/lme/dry-run.ts --arm off32 [--index 0]

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { buildContinuous } from "./continuous-session.ts";

const { values: args } = parseArgs({
	options: {
		dataset: { type: "string", default: "data/longmemeval_s_cleaned.json" },
		arm: { type: "string", default: "off32" },
		index: { type: "string", default: "0" },
	},
});
// continuous.ts runs its CLI on import; take the arm table from a copy of its definitions instead.
const ARMS: Record<string, { env: Record<string, string>; compaction?: { threshold: number; keepRecent: number }; tools: string[] }> = {
	full: { tools: [], env: { PI_MEMORY_TOOLS: "0" } },
	compact32: { tools: [], env: { PI_MEMORY_TOOLS: "0" }, compaction: { threshold: 32_000, keepRecent: 12_000 } },
	off64: { tools: ["sessions_query"], env: { PI_MEMORY_OFFLOAD: "1", PI_MEMORY_OFFLOAD_HIGH: "64000", PI_MEMORY_OFFLOAD_PIN_FIRST: "0" } },
	off32: { tools: ["sessions_query"], env: { PI_MEMORY_OFFLOAD: "1", PI_MEMORY_OFFLOAD_HIGH: "32000", PI_MEMORY_OFFLOAD_PIN_FIRST: "0" } },
	off16: { tools: ["sessions_query"], env: { PI_MEMORY_OFFLOAD: "1", PI_MEMORY_OFFLOAD_HIGH: "16000", PI_MEMORY_OFFLOAD_PIN_FIRST: "0" } },
};
const arm = ARMS[args.arm];
if (!arm) throw new Error(`unknown arm ${args.arm}`);

// A JSON file (S) or a folder with index.json and one file per question (M).
const isDir = statSync(args.dataset).isDirectory();
const item = isDir
	? JSON.parse(readFileSync(join(args.dataset, `${JSON.parse(readFileSync(join(args.dataset, "index.json"), "utf8"))[Number(args.index)].question_id}.json`), "utf8"))
	: JSON.parse(readFileSync(args.dataset, "utf8"))[Number(args.index)];
const dir = mkdtempSync(join(tmpdir(), "lmec-dry-"));
const cwd = join(dir, "workspace");
mkdirSync(join(cwd, ".pi"), { recursive: true });
const faux = fauxProvider({ models: [{ id: "faux-window", contextWindow: 1_050_000 }] });
const settings = arm.compaction
	? { enabled: true, reserveTokens: 1_050_000 - arm.compaction.threshold, keepRecentTokens: arm.compaction.keepRecent }
	: { enabled: false };
writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ compaction: settings }));
const dbPath = join(dir, "memory.db");
Object.assign(process.env, { PI_MEMORY_DB: dbPath, ...arm.env });
const built = buildContinuous(item, cwd, join(dir, "sessions"), dbPath);

const textOf = (m: any): string =>
	typeof m.content === "string" ? m.content : (m.content ?? []).map((b: any) => b.text ?? b.thinking ?? JSON.stringify(b.arguments ?? "")).join("\n");
const tokens = (ms: any[]) => Math.round(ms.reduce((n, m) => n + textOf(m).length, 0) / 4);

const calls: { kind: string; messages: number; tokens: number; marker: boolean }[] = [];
let markerText = "";
// One handler for every call, answering by what is asked: a compaction summary request, the question,
// or the question's follow-up after a tool result.
const respond = (ctx: any) => {
	const msgs = ctx.messages.filter((m: any) => m.role !== "system");
	const last = msgs.at(-1);
	const isQuestion = msgs.some((m: any) => m.role === "user" && textOf(m).includes("Question: "));
	if (!isQuestion) {
		calls.push({ kind: "summary", messages: msgs.length, tokens: tokens(msgs), marker: false });
		return fauxAssistantMessage("SUMMARY of the history.");
	}
	calls.push({ kind: "question", messages: msgs.length, tokens: tokens(msgs), marker: msgs.some((m: any) => /^\[Memory: the earlier part/.test(textOf(m))) });
	markerText ||= textOf(msgs.find((m: any) => /^\[Memory: the earlier part/.test(textOf(m))) ?? { content: "" });
	if (arm.tools.length && last?.role !== "toolResult") {
		return fauxAssistantMessage(fauxToolCall("sessions_query", { sql: "SELECT COUNT(*) AS n FROM current_events" }), { stopReason: "toolUse" });
	}
	return fauxAssistantMessage("ANSWER");
};
const steps: any[] = Array.from({ length: 8 }, () => respond);
faux.setResponses(steps);

const { default: memoryExtension } = await import("../../extensions/memory/index.ts");
const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
modelRuntime.registerNativeProvider(faux.provider);
await modelRuntime.setRuntimeApiKey(faux.getModel().provider, "test-key");
const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: join(dir, "agent"), extensionFactories: [{ name: "memory", factory: memoryExtension }], noExtensions: true } as any);
await resourceLoader.reload?.();
const settingsManager = SettingsManager.create(cwd, join(dir, "agent"));
settingsManager.setProjectTrusted(true); // what --approve does
await settingsManager.reload();
const { session } = await createAgentSession({
	modelRuntime,
	cwd,
	agentDir: join(dir, "agent"),
	model: faux.getModel(),
	sessionManager: SessionManager.open(built.sessionFile),
	settingsManager,
	resourceLoader,
	tools: arm.tools,
	...(arm.tools.length ? {} : { noTools: "all" as const }),
});
await session.bindExtensions({});
const tq = Date.now();
await session.prompt(`Current date: ${item.question_date}\n\nQuestion: ${item.question}`);
const entries = session.sessionManager.getEntries() as any[];
const off = entries.filter((e) => e.customType === "memory-offload").at(-1)?.data;
const compactions = entries.filter((e) => e.type === "compaction");
const toolResult = session.messages.filter((m: any) => m.role === "toolResult").map(textOf);
console.log(
	JSON.stringify(
		{
			arm: args.arm,
			question: item.question_id,
			promptSeconds: (Date.now() - tq) / 1000,
			historyMessages: built.messages,
			historyTokens: Math.round(built.chars / 4),
			compactionSettings: settingsManager.getCompactionSettings(faux.getModel()),
			calls,
			compactions: compactions.length,
			offload: off ? { cuts: off.cuts, horizon: off.horizon, keptFrom: off.keptFrom } : undefined,
			evidenceSeqs: built.evidenceSeqs,
			evidenceInContext: off ? built.evidenceSeqs.filter((s) => s >= off.keptFrom).length : undefined,
			markerChars: markerText.length,
			markerHead: markerText.slice(0, 600),
			toolResult,
		},
		null,
		2,
	),
);
await (session.extensionRunner as any).emit({ type: "session_shutdown", reason: "quit" });
session.dispose();
try {
	rmSync(dir, { recursive: true, force: true });
} catch {}
