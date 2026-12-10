// pi extension for SWE-bench runs: route pi's built-in read / write / edit / bash tools into a task's
// Docker container (SWE_CONTAINER), whose repo is at /testbed. pi itself, and the memory extension,
// stay on the host; only the tools' effects happen in the container.
//
// Paths: pi resolves tool paths against its (host) cwd, so a host path under that cwd maps to /testbed,
// and an absolute container path that Windows resolved to "C:/testbed/..." maps back to "/testbed/...".

import { spawn } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	type BashOperations,
	createBashToolDefinition,
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	type EditOperations,
	type ReadOperations,
	type WriteOperations,
} from "@earendil-works/pi-coding-agent";

const REMOTE_CWD = "/testbed";
const DEFAULT_TIMEOUT_S = 600;
// Each command runs in the task's conda env, like the SWE-bench eval scripts.
const ENV_PREFIX = "source /opt/miniconda3/bin/activate >/dev/null 2>&1; conda activate testbed >/dev/null 2>&1; ";

export function toRemote(p: string, localCwd: string): string {
	const s = p.replace(/\\/g, "/");
	const lc = localCwd.replace(/\\/g, "/").replace(/\/$/, "");
	if (s.toLowerCase() === lc.toLowerCase()) return REMOTE_CWD;
	if (s.toLowerCase().startsWith(lc.toLowerCase() + "/")) return REMOTE_CWD + s.slice(lc.length);
	if (/^[A-Za-z]:\//.test(s)) return s.slice(2);
	return s;
}

/** Run `docker exec -i <container> <argv...>` with optional stdin; resolve stdout, reject on a non-zero exit. */
function dockerExec(container: string, argv: string[], stdin?: string | Buffer): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const child = spawn("docker", ["exec", "-i", container, ...argv], { stdio: ["pipe", "pipe", "pipe"] });
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		child.stdout.on("data", (d) => out.push(d));
		child.stderr.on("data", (d) => err.push(d));
		child.on("error", reject);
		child.on("close", (code) => {
			if (code === 0) resolve(Buffer.concat(out));
			else reject(new Error(Buffer.concat(err).toString().trim() || `exit ${code}`));
		});
		child.stdin.end(stdin ?? "");
	});
}

function readOps(container: string, localCwd: string): ReadOperations {
	return {
		readFile: (p) => dockerExec(container, ["cat", "--", toRemote(p, localCwd)]),
		access: (p) => dockerExec(container, ["test", "-r", toRemote(p, localCwd)]).then(() => {}, () => {
			throw new Error(`ENOENT: no such file or directory, access '${toRemote(p, localCwd)}'`);
		}),
		detectImageMimeType: async () => null,
	};
}

function writeOps(container: string, localCwd: string): WriteOperations {
	return {
		writeFile: (p, content) => dockerExec(container, ["sh", "-c", 'cat > "$1"', "sh", toRemote(p, localCwd)], content).then(() => {}),
		mkdir: (dir) => dockerExec(container, ["mkdir", "-p", toRemote(dir, localCwd)]).then(() => {}),
	};
}

function editOps(container: string, localCwd: string): EditOperations {
	const r = readOps(container, localCwd);
	const w = writeOps(container, localCwd);
	return { readFile: r.readFile, access: r.access, writeFile: w.writeFile };
}

function bashOps(container: string, localCwd: string): BashOperations {
	return {
		exec: (command, cwd, { onData, signal, timeout }) =>
			new Promise((resolve, reject) => {
				const t = Math.max(1, Math.round(timeout ?? DEFAULT_TIMEOUT_S));
				// The script goes in on stdin, so no quoting of the command is needed; `timeout` also stops
				// the process inside the container (killing the docker CLI alone would leave it running).
				const child = spawn("docker", ["exec", "-i", container, "timeout", "-k", "5", String(t), "bash", "-s"], { stdio: ["pipe", "pipe", "pipe"] });
				let timedOut = false;
				const timer = setTimeout(() => {
					timedOut = true;
					child.kill();
				}, (t + 15) * 1000);
				child.stdout.on("data", onData);
				child.stderr.on("data", onData);
				child.on("error", (e) => {
					clearTimeout(timer);
					reject(e);
				});
				const onAbort = () => child.kill();
				signal?.addEventListener("abort", onAbort, { once: true });
				child.on("close", (code) => {
					clearTimeout(timer);
					signal?.removeEventListener("abort", onAbort);
					if (signal?.aborted) reject(new Error("aborted"));
					else if (timedOut || code === 124) reject(new Error(`timeout:${t}`));
					else resolve({ exitCode: code });
				});
				child.stdin.end(`${ENV_PREFIX}cd ${JSON.stringify(toRemote(cwd, localCwd))} && {\n${command}\n}\n`);
			}),
	};
}

export default function (pi: ExtensionAPI) {
	const container = process.env.SWE_CONTAINER;
	if (!container) return;
	const localCwd = process.cwd();
	pi.registerTool(createReadToolDefinition(localCwd, { operations: readOps(container, localCwd) }) as any);
	pi.registerTool(createWriteToolDefinition(localCwd, { operations: writeOps(container, localCwd) }) as any);
	pi.registerTool(createEditToolDefinition(localCwd, { operations: editOps(container, localCwd) }) as any);
	pi.registerTool(createBashToolDefinition(localCwd, { operations: bashOps(container, localCwd) }) as any);

	// The model should see the container's world, not the host's.
	pi.on("before_agent_start", async (event) => {
		let sp = event.systemPrompt.split(localCwd).join(REMOTE_CWD).split(localCwd.replace(/\\/g, "/")).join(REMOTE_CWD);
		sp = sp.replace(/(Platform|OS|Operating system)[^\n]*(win32|Windows)[^\n]*/gi, "Platform: linux (Docker container, bash)");
		return { systemPrompt: sp };
	});
}
