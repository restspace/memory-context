// SWE-bench Verified with pi: does a near-zero context window (offload to the event log) hurt coding?
//
// For each task: start the task's official SWE-bench image as a container, run pi on the host with its
// read / write / edit / bash tools routed into the container (docker-tools.ts), collect the repo diff as
// the patch, remove the container. Grade the predictions afterwards with the official harness (grade.ts).
//
// Arms (context policy; all have the same coding tools):
//   full      no limit (pi compaction off)
//   off8      offload: conversation cut to ~4k tokens whenever it passes 8k; the task message stays pinned,
//             old exchanges go to the event log, searchable with sessions_query
//   compact8  pi's own compaction at an 8k threshold, keeping ~4k recent tokens
//   off32 / compact32  the same at 32k (cut to 16k)
//   compact32mem  compact32 plus memory: every message stays in the event log and sessions_query can search it
//             (compaction + a memory system, as Hermes does it)
//   compact64mem  the fair version: 64k keeping 32k (olplus's budget), task kept verbatim after each summary
//             (PI_MEMORY_KEEP_TASK), work-item instruction
//   compact85mem  compact64mem with the trigger at 85k billed tokens, matching olplus's 64k (estimated) start
//   olplus    oline64 + work-item prompt with a pinned progress note, files-changed list in the marker,
//             old command output trimmed, cut trigger set from cost (auto)
//   oline32 / oline64  offload with middle "outline": old turns dropped whole (no stubs), the marker carries a
//             one-line-per-step outline capped at 1.5k tokens; cut at 32k to 16k / at 64k to 32k
//   mask10    observation masking: all but the last 10 tool outputs replaced by a placeholder
//
// No peeking at the answer: the task images keep the repo's whole git history, future releases and fixes
// included (agents found and copied them with git log --all / git diff A..B). Before the agent starts, every
// ref but HEAD is deleted and unreachable objects are pruned (checked: nothing outside HEAD's ancestry is left,
// and a SWE-EVO task's end_version_commit is gone), and the container has no network (no pip install of the
// next release). Grading uses a fresh container from the same image, so it is unaffected.
//
// Disk guard: a watchdog checks every 10 s and stops the run (removing its containers) if C: has under
// SWE_MIN_FREE_GB (default 4) free or Docker's disk file has grown more than SWE_MAX_VHDX_GROWTH_GB (default 2).
//
// Usage: node scripts/swe/run.ts --arm off8 --ids-file data/swe/pilot.txt --out results/swe-pilot-off8

import { stripModes } from "./strip-modes.ts";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { parseArgs } from "node:util";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ROOT, pool, runPi } from "../lib/pi.ts";

const exec = promisify(execFile);

interface Arm {
	tools: string[];
	env: Record<string, string>;
	compaction?: { threshold: number; keepRecent: number };
	memoryPrompt?: boolean;
	/** System-prompt addition replacing MEMORY_PROMPT. */
	prompt?: string;
}
const CODE_TOOLS = ["read", "bash", "edit", "write"];
const ARMS: Record<string, Arm> = {
	full: { tools: CODE_TOOLS, env: { PI_MEMORY_TOOLS: "0" } },
	off8: {
		tools: [...CODE_TOOLS, "sessions_query"],
		env: {
			PI_MEMORY_OFFLOAD: "1",
			PI_MEMORY_OFFLOAD_HIGH: "8000",
			PI_MEMORY_OFFLOAD_LOW: "4000",
			PI_MEMORY_OFFLOAD_RECENT: "2500",
			PI_MEMORY_OFFLOAD_HINT: "0",
		},
		memoryPrompt: true,
	},
	off32: {
		tools: [...CODE_TOOLS, "sessions_query"],
		env: {
			PI_MEMORY_OFFLOAD: "1",
			PI_MEMORY_OFFLOAD_HIGH: "32000",
			PI_MEMORY_OFFLOAD_LOW: "16000",
			PI_MEMORY_OFFLOAD_RECENT: "6400",
			PI_MEMORY_OFFLOAD_HINT: "0",
		},
		memoryPrompt: true,
	},
	oline32: {
		tools: [...CODE_TOOLS, "sessions_query"],
		env: { PI_MEMORY_OFFLOAD: "1", PI_MEMORY_OFFLOAD_HIGH: "32000", PI_MEMORY_OFFLOAD_LOW: "16000", PI_MEMORY_OFFLOAD_HINT: "0", PI_MEMORY_OFFLOAD_MIDDLE: "outline", PI_MEMORY_OFFLOAD_OUTLINE: "1500" },
		memoryPrompt: true,
	},
	oline64: {
		tools: [...CODE_TOOLS, "sessions_query"],
		env: { PI_MEMORY_OFFLOAD: "1", PI_MEMORY_OFFLOAD_HIGH: "64000", PI_MEMORY_OFFLOAD_LOW: "32000", PI_MEMORY_OFFLOAD_HINT: "0", PI_MEMORY_OFFLOAD_MIDDLE: "outline", PI_MEMORY_OFFLOAD_OUTLINE: "1500" },
		memoryPrompt: true,
	},
	// oline64 plus: work-item instruction and pinned progress note, files-changed section in the marker,
	// long old command output trimmed, cut trigger set from cost (auto, from 64k), floor 32k.
	olplus: {
		tools: [...CODE_TOOLS, "sessions_query", "memory_pin", "memory_unpin"],
		env: {
			PI_MEMORY_OFFLOAD: "1", PI_MEMORY_OFFLOAD_HIGH: "64000", PI_MEMORY_OFFLOAD_LOW: "32000", PI_MEMORY_OFFLOAD_HINT: "0",
			PI_MEMORY_OFFLOAD_MIDDLE: "outline", PI_MEMORY_OFFLOAD_OUTLINE: "1500", PI_MEMORY_OFFLOAD_TRIM: "4000",
			PI_MEMORY_OFFLOAD_AUTO: "1", PI_MEMORY_OFFLOAD_PRICE_RATIO: "12.5", PI_MEMORY_OFFLOAD_MAX: "128000",
		},
		prompt: "WORK_PROMPT",
	},
	compact8: { tools: CODE_TOOLS, env: { PI_MEMORY_TOOLS: "0" }, compaction: { threshold: 8000, keepRecent: 4000 } },
	compact32: { tools: CODE_TOOLS, env: { PI_MEMORY_TOOLS: "0" }, compaction: { threshold: 32000, keepRecent: 16000 } },
	compact32mem: { tools: [...CODE_TOOLS, "sessions_query"], env: { PI_MEMORY_SQL_GUIDE: "3" }, compaction: { threshold: 32000, keepRecent: 16000 }, prompt: "COMPACT_MEM_PROMPT" },
	// Fair compaction+memory: olplus's budget (64k, keep 32k), the task kept verbatim after each summary
	// (Belcak et al.), and the work-item instruction. No pin: pins live in the offload marker; pi's summary
	// carries a Goal/Progress/Next steps section that does the same job.
	compact64mem: {
		tools: [...CODE_TOOLS, "sessions_query"],
		env: { PI_MEMORY_SQL_GUIDE: "3", PI_MEMORY_KEEP_TASK: "1" },
		compaction: { threshold: 64000, keepRecent: 32000 },
		prompt: "COMPACT_WORK_PROMPT",
	},
	// compact64mem with the trigger in olplus's units. pi compacts on billed tokens (last usage), while offload's
	// thresholds are pi's chars/4 estimate, which undercounts code by ~1.35x: olplus's 64k start is ~85k billed and
	// its cost-set cuts landed at a median ~75k billed. keepRecent is an estimate in both, so it stays at 32k.
	compact85mem: {
		tools: [...CODE_TOOLS, "sessions_query"],
		env: { PI_MEMORY_SQL_GUIDE: "3", PI_MEMORY_KEEP_TASK: "1" },
		compaction: { threshold: 85000, keepRecent: 32000 },
		prompt: "COMPACT_WORK_PROMPT",
	},
	mask10: { tools: CODE_TOOLS, env: { PI_MEMORY_TOOLS: "0", SWE_MASK_KEEP: "10" } },
};

const { values: args } = parseArgs({
	options: {
		model: { type: "string", default: "openrouter/openai/gpt-6-luna" },
		thinking: { type: "string", default: "high" },
		arm: { type: "string", default: "full" },
		"ids-file": { type: "string" },
		ids: { type: "string" },
		dataset: { type: "string", default: "data/swe/verified5.jsonl" },
		out: { type: "string" },
		concurrency: { type: "string", default: "2" },
		timeout: { type: "string", default: "1800" },
	},
});

const arm = ARMS[args.arm!];
if (!arm) throw new Error(`unknown arm ${args.arm}; one of ${Object.keys(ARMS).join(", ")}`);
const all = readFileSync(resolve(ROOT, args.dataset!), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const wanted = args.ids
	? args.ids.split(",")
	: args["ids-file"]
		? readFileSync(resolve(ROOT, args["ids-file"]), "utf8").split(/\s+/).filter(Boolean)
		: [];
const tasks = wanted.map((id) => {
	const t = all.find((x: any) => x.instance_id === id);
	if (!t) throw new Error(`no task ${id}`);
	return t;
});
const outDir = resolve(ROOT, args.out ?? `results/swe-${args.arm}`);
mkdirSync(join(outDir, "runs"), { recursive: true });

let compactionSettings: Record<string, unknown> = { enabled: false };
if (arm.compaction) {
	const [provider, ...rest] = args.model!.split("/");
	const rt = await ModelRuntime.create({ refreshOnCreate: false });
	const window = (rt.getModel(provider, rest.join("/")) as { contextWindow?: number } | undefined)?.contextWindow;
	if (!window) throw new Error(`no context window known for ${args.model}`);
	compactionSettings = { enabled: true, reserveTokens: window - arm.compaction.threshold, keepRecentTokens: arm.compaction.keepRecent };
}

// SWE-EVO tasks (rows with start_version/end_version) are a whole release: the statement is its release notes.
const EVO_PROMPT = (t: any) =>
	[
		`You are working in the ${t.repo} repository at /testbed (a Linux container; your tools act there), checked out at release ${t.start_version}.`,
		`Evolve it to release ${t.end_version}: implement every change described in the release notes below in the repository's source code. Do not modify or add test files; hidden tests will check your changes.`,
		"Explore the code, plan the changes, implement them one by one (python is set up for this repo), and check them.",
		"When you are done, reply with a one-paragraph summary of what you changed.",
		"",
		"<release_notes>",
		t.problem_statement.trim(),
		"</release_notes>",
	].join("\n");

const TASK_PROMPT = (t: any) =>
	t.start_version ? EVO_PROMPT(t) : [
		"You are working in a Python repository at /testbed (a Linux container; your tools act there).",
		"Resolve the GitHub issue below by editing the repository's source code. Do not modify or add test files; hidden tests will check your change.",
		"Explore the code, reproduce the problem if useful (python is set up for this repo), make a minimal, correct fix, and check it.",
		"When you are done, reply with a one-paragraph summary of the change.",
		"",
		"<issue>",
		t.problem_statement.trim(),
		"</issue>",
	].join("\n");

const MEMORY_PROMPT = [
	"Your context is kept small: once the conversation grows past a few thousand tokens, older exchanges are moved out of context into memory (see the [Memory: ...] note).",
	"Nothing is lost: every earlier tool call and result is stored in full. Use sessions_query (read-only SQL with FTS5 full-text search) on current_events to look up file contents, command output or findings you no longer see, instead of re-running long commands.",
].join("\n");

// Compaction plus a memory system (Hermes-style): pi compacts as usual, and the whole session stays searchable.
const COMPACT_MEM_PROMPT = [
	"When your context grows large, older turns are replaced by a summary (compaction).",
	"Nothing is lost: every earlier message, tool call and result, the task message included, is stored in full in memory. Use sessions_query (read-only SQL with FTS5 full-text search) on current_events to look up anything the summary no longer shows: the task's exact wording, file contents, command output, findings.",
].join("\n");

// compact64mem: compaction keeps the task message and the summary tracks progress; work item by item.
const COMPACT_WORK_PROMPT = [
	"Your context is managed: when it grows large, older turns are replaced by a summary of your goal, progress and next steps (compaction). The task message always stays in view, right after the summary.",
	"Nothing is lost: every earlier tool call and result is stored in full in memory. Use sessions_query (read-only SQL with FTS5 full-text search) on current_events for earlier command output, errors and findings that the summary no longer shows.",
	"Work so that this costs you nothing:",
	"- Do the work one item at a time. For each change the task asks for, read only the code that change needs, make the edit, run the relevant tests, then move on to the next item. Do not survey the whole codebase first: what you read early is summarised away before you get to use it.",
	"- When you need code again, read it from disk: files change as you edit.",
].join("\n");

// For outline-mode offload: how to work so that cuts don't cost the agent its progress (olplus).
const WORK_PROMPT = [
	"Your context is managed: when it grows large, older turns are moved out of context into memory and replaced by a note that lists what you did (files read, edits, commands) and the files you changed. The task message and your pinned notes always stay in view.",
	"Work so that this costs you nothing:",
	"- Do the work one item at a time. For each change the task asks for, read only the code that change needs, make the edit, run the relevant tests, then move on to the next item. Do not survey the whole codebase first: what you read early is moved out before you get to use it.",
	"- Keep one progress note pinned with memory_pin: the items done, the item in progress, the ones left, and any decision you will need later. Update it after each item by passing its id as `replace`.",
	"- When you need code again, read it from disk: files change as you edit. Use sessions_query for earlier command output, errors and findings that you no longer see.",
].join("\n");

// Leave only HEAD (the task's base commit) and its ancestors in /testbed's git; fail if anything else survives.
const SANITIZE_GIT = (t: any) =>
	[
		"set -e",
		"cd /testbed",
		`git merge-base --is-ancestor ${t.base_commit} HEAD`, // SWE-bench images add a "SWE-bench" commit on top
		"git checkout -q --detach",
		"git remote | xargs -r -n1 git remote remove",
		"git for-each-ref --format='%(refname)' | xargs -r -n1 git update-ref -d",
		"rm -f .git/FETCH_HEAD .git/ORIG_HEAD .git/MERGE_HEAD .git/CHERRY_PICK_HEAD",
		"rm -f .git/objects/pack/*.keep",
		"git reflog expire --expire=now --all",
		"git gc -q --prune=now",
		`test "$(git rev-list --all | wc -l)" = "$(git rev-list HEAD | wc -l)"`,
		`test -z "$(git rev-list --all --not HEAD)"`,
		...(t.end_version_commit ? [`! git cat-file -e ${t.end_version_commit}^{commit} 2>/dev/null`] : []),
		"echo sanitized",
	].join("\n");

const minFreeGb =Number(process.env.SWE_MIN_FREE_GB ?? 4);
const freeGb = () => {
	const s = statfsSync("C:\\");
	return (s.bavail * s.bsize) / 1024 ** 3;
};

// Docker Desktop's data disk: wsl/disk/docker_data.vhdx in recent versions, wsl/data/ext4.vhdx before.
const VHDX = [join("disk", "docker_data.vhdx"), join("data", "ext4.vhdx")]
	.map((p) => join(process.env.LOCALAPPDATA ?? "", "Docker", "wsl", p))
	.find((p) => existsSync(p)) ?? "";
const vhdxGb = () => (existsSync(VHDX) ? statSync(VHDX).size / 1024 **3 : 0);
const vhdxStart = vhdxGb();
const maxGrowth = Number(process.env.SWE_MAX_VHDX_GROWTH_GB ?? 2);
const active = new Set<string>();
let stopped = false;
const watchdog = setInterval(() => {
	const free = freeGb();
	const grown = vhdxGb() - vhdxStart;
	if (!stopped && (free < minFreeGb || grown > maxGrowth)) {
		stopped = true;
		console.log(`STOP (watchdog): C: free ${free.toFixed(1)} GB, Docker disk grew ${grown.toFixed(2)} GB; removing ${active.size} container(s)`);
		for (const c of active) execFile("docker", ["rm", "-f", c], () => {});
	}
}, 10_000);

let pulling: Promise<unknown> = Promise.resolve();
async function ensureImage(image: string) {
	const p = pulling.then(async () => {
		try {
			await exec("docker", ["image", "inspect", image]);
		} catch {
			await exec("docker", ["pull", image], { maxBuffer: 1 << 26 });
		}
	});
	pulling = p.catch(() => {});
	return p;
}

console.log(`SWE-bench: ${tasks.length} tasks, arm ${args.arm}, model ${args.model} -> ${outDir} (C: ${freeGb().toFixed(1)} GB free, Docker disk ${vhdxStart.toFixed(1)} GB)`);
let done = 0;
const records = await pool(tasks, Number(args.concurrency), async (t: any) => {
	const recordPath = join(outDir, "runs", `${t.instance_id}.json`);
	if (existsSync(recordPath)) {
		const prev = JSON.parse(readFileSync(recordPath, "utf8"));
		if (!prev.error) return prev;
	}
	if (stopped || freeGb() < minFreeGb) {
		stopped = true;
		console.log(`STOP: C: has ${freeGb().toFixed(1)} GB free (< ${minFreeGb}); skipping ${t.instance_id}`);
		return null;
	}
	const dir = join(outDir, "work", t.instance_id);
	rmSync(dir, { recursive: true, force: true });
	const cwd = join(dir, "workspace");
	mkdirSync(join(cwd, ".pi"), { recursive: true });
	writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ compaction: compactionSettings }, null, 2));
	const container = `swe-${args.arm}-${t.instance_id.replace(/[^A-Za-z0-9_.-]/g, "_")}-${process.pid}`;
	let error: string | undefined;
	let patch = "";
	const t0 = Date.now();
	await ensureImage(t.image);
	if (stopped) return null;
	await exec("docker", ["run", "-d", "--network", "none", "--name", container, "-w", "/testbed", t.image, "sleep", "infinity"]);
	active.add(container);
	try {
		await exec("docker", ["exec", container, "bash", "-c", SANITIZE_GIT(t)], { maxBuffer: 1 << 26 });
		const run = await runPi({
			prompts: [TASK_PROMPT(t)],
			model: args.model!,
			tools: arm.tools,
			thinking: args.thinking,
			appendSystemPrompt: arm.prompt === "WORK_PROMPT" ? WORK_PROMPT : arm.prompt === "COMPACT_MEM_PROMPT" ? COMPACT_MEM_PROMPT : arm.prompt === "COMPACT_WORK_PROMPT" ? COMPACT_WORK_PROMPT : arm.memoryPrompt ? MEMORY_PROMPT : undefined,
			approve: true,
			cwd,
			extensions: [join(ROOT, "scripts", "swe", "docker-tools.ts"), join(ROOT, "scripts", "swe", "mask.ts")],
			env: { ...process.env, ...arm.env, SWE_CONTAINER: container, PI_MEMORY_DB: join(dir, "memory.db"), PI_CODING_AGENT_SESSION_DIR: join(dir, "sessions") },
			logFile: join(dir, "trajectory.jsonl"),
			timeoutMs: Number(args.timeout) * 1000,
		});
		const diff = await exec("docker", ["exec", container, "bash", "-c", `cd /testbed && git config core.fileMode false && git add -A && git diff --cached ${t.base_commit}`], { maxBuffer: 1 << 26 });
		patch = stripModes(diff.stdout);
		if (stopped) error = "stopped by disk watchdog";
		else if (run.runaway) error = "runaway";
		else if (run.timedOut) error = "timeout";
		else if (run.exitCode !== 0) error = `pi exit ${run.exitCode}: ${run.stderr.slice(-300)}`;
		const record = {
			instance_id: t.instance_id,
			arm: args.arm,
			model: args.model,
			patch,
			patch_lines: patch ? patch.split("\n").length : 0,
			summary: run.answer,
			totals: run.usage,
			tool_calls: run.toolCalls.length,
			memory_calls: run.toolCalls.filter((c) => c.name.startsWith("sessions_")).length,
			compactions: run.compactions?.length ?? 0,
			ms: Date.now() - t0,
			error,
		};
		writeFileSync(recordPath, JSON.stringify(record, null, 2));
		console.log(
			`[${++done}/${tasks.length}] ${t.instance_id} ${error ? `ERROR ${error}` : "ok"} ${record.tool_calls} tools` +
				`${record.memory_calls ? ` (${record.memory_calls} memory)` : ""}${record.compactions ? ` ${record.compactions} compactions` : ""}` +
				` patch ${record.patch_lines} lines $${run.usage.cost.toFixed(4)} ${(record.ms / 60000).toFixed(1)} min`,
		);
		return record;
	} catch (e) {
		console.log(`[${++done}/${tasks.length}] ${t.instance_id} ERROR ${(e as Error).message}`);
		return null;
	} finally {
		active.delete(container);
		await exec("docker", ["rm", "-f", container]).catch(() => {});
	}
});
clearInterval(watchdog);

const ok = records.filter(Boolean) as any[];
writeFileSync(
	join(outDir, "predictions.jsonl"),
	ok.map((r) => JSON.stringify({ instance_id: r.instance_id, model_name_or_path: `pi-${args.arm}`, model_patch: r.patch })).join("\n") + "\n",
);
const cost = ok.reduce((s, r) => s + r.totals.cost, 0);
writeFileSync(
	join(outDir, "summary.json"),
	JSON.stringify({ benchmark: tasks[0]?.start_version ? "swe-evo" : "swe-bench-verified", arm: args.arm, armSpec: arm, model: args.model, thinking: args.thinking, compactionSettings, tasks: tasks.length, completed: ok.length, errors: ok.filter((r) => r.error).length, cost }, null, 2),
);
console.log(`done: ${ok.length}/${tasks.length} completed, $${cost.toFixed(2)}`);
