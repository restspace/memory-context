// Run one pi process in JSON mode and collect its answer, tool calls and usage.

import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const PI_CLI = join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
export const MEMORY_EXTENSION = join(ROOT, "extensions", "memory");
export const MEMORY_TOOLS = ["sessions_list", "sessions_search", "sessions_read", "sessions_query"];

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	modelCalls: number;
}

export interface PiRun {
	answer: string;
	toolCalls: { name: string; args: unknown }[];
	usage: Usage;
	exitCode: number | null;
	ms: number;
	stderr: string;
	timedOut: boolean;
	/** Compactions pi ran (their summary calls are included in usage). */
	compactions?: { tokensBefore: number; summaryChars: number; error?: string }[];
	/** Killed because one reply streamed without end (e.g. a model emitting "\r" forever in tool-call arguments). */
	runaway?: boolean;
}

// A runaway reply: more streamed characters than any real answer or tool call, or a long tail of pure
// whitespace. Such a reply never ends, so pi reports no usage for it, but the provider still bills it.
const RUNAWAY_MAX_CHARS = 50_000;
const RUNAWAY_WHITESPACE_TAIL = 5_000;

export interface PiOptions {
	prompts: string[];
	model: string;
	tools: string[];
	cwd: string;
	env: NodeJS.ProcessEnv;
	logFile: string;
	thinking?: string;
	appendSystemPrompt?: string;
	timeoutMs?: number;
	/** Resume this session file instead of starting a new session. */
	session?: string;
	/** Trust project-local files (cwd/.pi/settings.json) for this run. */
	approve?: boolean;
	/** pi CLI entry point (default: the installed pi); tests pass a stand-in. */
	cli?: string;
	/** Extra pi extensions to load after the memory extension. */
	extensions?: string[];
}

export function emptyUsage(): Usage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, modelCalls: 0 };
}

export function addUsage(a: Usage, b: Usage): Usage {
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		cost: a.cost + b.cost,
		modelCalls: a.modelCalls + b.modelCalls,
	};
}

export function runPi(o: PiOptions): Promise<PiRun> {
	const args = [o.cli ?? PI_CLI, "-e", MEMORY_EXTENSION, ...(o.extensions ?? []).flatMap((e) => ["-e", e]), "--model", o.model, ...(o.tools.length ? ["--tools", o.tools.join(",")] : ["--no-tools"]), "--mode", "json"];
	if (o.thinking) args.push("--thinking", o.thinking);
	if (o.appendSystemPrompt) args.push("--append-system-prompt", o.appendSystemPrompt);
	if (o.session) args.push("--session", o.session);
	if (o.approve) args.push("--approve");
	args.push("-p", ...o.prompts);

	const run: PiRun = { answer: "", toolCalls: [], usage: emptyUsage(), exitCode: null, ms: 0, stderr: "", timedOut: false };
	const t0 = Date.now();
	return new Promise((resolvePromise) => {
		const child = spawn(process.execPath, args, { cwd: o.cwd, env: o.env, stdio: ["ignore", "pipe", "pipe"] });
		const log = createWriteStream(o.logFile);
		let buffer = "";
		let streamed = 0;
		let tail = "";
		const handleLine = (line: string) => {
			if (!line.trim()) return;
			let e: any;
			try {
				e = JSON.parse(line);
			} catch {
				return;
			}
			if (e.type === "message_start") (streamed = 0), (tail = "");
			if (e.type === "message_update" && typeof e.assistantMessageEvent?.delta === "string" && !run.runaway) {
				const d: string = e.assistantMessageEvent.delta;
				streamed += d.length;
				tail = (tail + d).slice(-RUNAWAY_WHITESPACE_TAIL);
				if (streamed > RUNAWAY_MAX_CHARS || (tail.length >= RUNAWAY_WHITESPACE_TAIL && !tail.trim())) {
					run.runaway = true;
					stop();
				}
			}
			if (e.type === "tool_execution_start") run.toolCalls.push({ name: e.toolName, args: e.args });
			if (e.type === "compaction_end") {
				const u = e.result?.usage ?? {};
				run.usage.input += u.input ?? 0;
				run.usage.output += u.output ?? 0;
				run.usage.cacheRead += u.cacheRead ?? 0;
				run.usage.cacheWrite += u.cacheWrite ?? 0;
				run.usage.cost += u.cost?.total ?? 0;
				if (e.result?.usage) run.usage.modelCalls++;
				(run.compactions ??= []).push({
					tokensBefore: e.result?.tokensBefore ?? 0,
					summaryChars: (e.result?.summary ?? "").length,
					...(e.errorMessage || e.aborted ? { error: e.errorMessage ?? "aborted" } : {}),
				});
			}
			if (e.type === "message_end" && e.message?.role === "assistant") {
				const u = e.message.usage ?? {};
				run.usage.input += u.input ?? 0;
				run.usage.output += u.output ?? 0;
				run.usage.cacheRead += u.cacheRead ?? 0;
				run.usage.cacheWrite += u.cacheWrite ?? 0;
				run.usage.cost += u.cost?.total ?? 0;
				run.usage.modelCalls++;
				const t = (e.message.content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
				if (t.trim()) run.answer = t;
			}
		};
		child.stdout.on("data", (chunk: Buffer) => {
			log.write(chunk);
			buffer += chunk.toString("utf8");
			let nl: number;
			while ((nl = buffer.indexOf("\n")) >= 0) {
				handleLine(buffer.slice(0, nl));
				buffer = buffer.slice(nl + 1);
			}
		});
		child.stderr.on("data", (chunk: Buffer) => {
			run.stderr = (run.stderr + chunk.toString("utf8")).slice(-4000);
		});
		let settled = false;
		let forceTimer: NodeJS.Timeout | undefined;
		const finish = (code: number | null) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			if (forceTimer) clearTimeout(forceTimer);
			handleLine(buffer);
			log.end();
			run.exitCode = code;
			run.ms = Date.now() - t0;
			resolvePromise(run);
		};
		// Kill the child. On Windows a killed child's pipes can stay open (e.g. a stuck network retry), so
		// "close" may never come: give up waiting after 10 s and finish anyway.
		const stop = () => {
			if (forceTimer || settled) return;
			child.kill();
			forceTimer = setTimeout(() => {
				child.stdout.destroy();
				child.stderr.destroy();
				finish(null);
			}, 10_000);
		};
		const timer = o.timeoutMs
			? setTimeout(() => {
					run.timedOut = true;
					stop();
				}, o.timeoutMs)
			: undefined;
		child.on("close", (code) => finish(code));
	});
}

/** Run tasks with at most `limit` in flight. */
export async function pool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
	const out: R[] = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			out[i] = await fn(items[i], i);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return out;
}
