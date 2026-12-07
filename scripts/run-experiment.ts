// Scenario runner: plays multi-session scenarios through pi with the memory extension and scores recall.
//
//   node scripts/run-experiment.ts --scenarios scenarios/smoke.json --config memory --model openrouter/anthropic/claude-haiku-5.5
//   node scripts/run-experiment.ts ... --shard 2/8 --out results/<run-id>
//
// Each scenario gets its own memory DB and session dir, so scenarios never see each other.
// Every session is a fresh pi process (`--mode json -p`); later sessions can only know earlier ones through memory.
//
// --config:
//   memory     extension on, memory tools on (the system under test)
//   log-only   extension logs but tools are off (no-memory baseline with identical prompts otherwise)

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

interface Probe {
	question: string;
	/** Every string must appear in the answer (case-insensitive) for the probe to pass. */
	expect: string[];
}
interface Scenario {
	id: string;
	sessions: string[][]; // each session is a list of user prompts, sent in one pi process
	probes: Probe[]; // each probe runs in its own new session after all sessions
}

const { values: args } = parseArgs({
	options: {
		scenarios: { type: "string", default: "scenarios/smoke.json" },
		config: { type: "string", default: "memory" },
		model: { type: "string", default: process.env.PI_MODEL ?? "openrouter/anthropic/claude-haiku-5.5" },
		shard: { type: "string", default: "1/1" },
		out: { type: "string" },
		"base-tools": { type: "string", default: "read" },
		timeout: { type: "string", default: "600" }, // seconds per pi process
	},
});

const root = resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
const piCli = join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
const memoryTools = "sessions_list,sessions_search,sessions_read,sessions_query";

const [shardIndex, shardCount] = args.shard.split("/").map(Number);
if (!(shardIndex >= 1 && shardIndex <= shardCount)) throw new Error(`bad --shard ${args.shard}`);
if (!["memory", "log-only"].includes(args.config)) throw new Error(`bad --config ${args.config}`);

const all: Scenario[] = JSON.parse(readFileSync(resolve(root, args.scenarios), "utf8"));
const mine = all.filter((_, i) => i % shardCount === shardIndex - 1);
const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}_${args.config}_s${shardIndex}of${shardCount}`;
const outDir = resolve(root, args.out ?? join("results", runId));
mkdirSync(outDir, { recursive: true });

interface PiRun {
	answer: string;
	toolCalls: { name: string; args: unknown }[];
	usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
	exitCode: number | null;
	ms: number;
	stderr: string;
}

function runPi(prompts: string[], env: NodeJS.ProcessEnv, logFile: string): PiRun {
	const tools = args.config === "memory" ? `${args["base-tools"]},${memoryTools}` : args["base-tools"];
	const cliArgs = [piCli, "-e", join(root, "extensions", "memory"), "--model", args.model, "--tools", tools, "--mode", "json", "-p", ...prompts];
	const t0 = Date.now();
	const r = spawnSync(process.execPath, cliArgs, {
		cwd: env.SCENARIO_CWD,
		env,
		encoding: "utf8",
		maxBuffer: 512 * 1024 * 1024,
		timeout: Number(args.timeout) * 1000,
	});
	writeFileSync(logFile, r.stdout ?? "");
	const run: PiRun = {
		answer: "",
		toolCalls: [],
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
		exitCode: r.status,
		ms: Date.now() - t0,
		stderr: (r.stderr ?? "").slice(-4000),
	};
	for (const line of (r.stdout ?? "").split("\n")) {
		if (!line.trim()) continue;
		let e: any;
		try {
			e = JSON.parse(line);
		} catch {
			continue;
		}
		if (e.type === "tool_execution_start") run.toolCalls.push({ name: e.toolName, args: e.args });
		if (e.type === "message_end" && e.message?.role === "assistant") {
			const u = e.message.usage ?? {};
			run.usage.input += u.input ?? 0;
			run.usage.output += u.output ?? 0;
			run.usage.cacheRead += u.cacheRead ?? 0;
			run.usage.cacheWrite += u.cacheWrite ?? 0;
			run.usage.cost += u.cost?.total ?? 0;
			const t = (e.message.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
			if (t.trim()) run.answer = t;
		}
	}
	return run;
}

const results: any[] = [];
for (const sc of mine) {
	const dir = join(outDir, sc.id);
	const cwd = join(dir, "workspace");
	mkdirSync(cwd, { recursive: true });
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PI_MEMORY_DB: join(dir, "memory.db"),
		PI_CODING_AGENT_SESSION_DIR: join(dir, "sessions"),
		PI_MEMORY_TOOLS: args.config === "memory" ? "1" : "0",
		SCENARIO_CWD: cwd,
	};
	const sessions = sc.sessions.map((prompts, i) => runPi(prompts, env, join(dir, `session-${i}.jsonl`)));
	const probes = sc.probes.map((p, i) => {
		const run = runPi([p.question], env, join(dir, `probe-${i}.jsonl`));
		const pass = p.expect.every((x) => run.answer.toLowerCase().includes(x.toLowerCase()));
		return { question: p.question, expect: p.expect, pass, answer: run.answer, toolCalls: run.toolCalls, usage: run.usage, ms: run.ms, exitCode: run.exitCode, stderr: run.exitCode ? run.stderr : undefined };
	});
	const failedSessions = sessions.filter((s) => s.exitCode !== 0).map((s) => s.stderr);
	const r = { scenario: sc.id, probes, sessionCost: sessions.reduce((a, s) => a + s.usage.cost, 0), failedSessions };
	results.push(r);
	console.log(`${sc.id}: ${probes.filter((p) => p.pass).length}/${probes.length} probes passed`);
}

const probes = results.flatMap((r) => r.probes);
const summary = {
	runId,
	config: args.config,
	model: args.model,
	scenarios: args.scenarios,
	shard: args.shard,
	scenarioCount: results.length,
	probes: probes.length,
	passed: probes.filter((p) => p.pass).length,
	accuracy: probes.length ? probes.filter((p) => p.pass).length / probes.length : null,
	probeCost: probes.reduce((a, p) => a + p.usage.cost, 0),
	totalCost: probes.reduce((a, p) => a + p.usage.cost, 0) + results.reduce((a, r) => a + r.sessionCost, 0),
	meanMemoryCallsPerProbe: probes.length ? probes.reduce((a, p) => a + p.toolCalls.filter((t: any) => t.name.startsWith("sessions_")).length, 0) / probes.length : 0,
	finishedAt: new Date().toISOString(),
};
writeFileSync(join(outDir, "results.json"), JSON.stringify(results, null, 2));
writeFileSync(join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
console.log(JSON.stringify(summary, null, 2));
console.log(`results: ${outDir}`);
