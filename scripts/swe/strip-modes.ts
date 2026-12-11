// Drop file-mode-only changes from a git patch: some task images record 755 modes in their index, so a diff
// against the base commit lists every file. Keeps all content hunks; removes old/new mode lines.
export function stripModes(patch: string): string {
	const blocks = patch.split(/(?=^diff --git )/m);
	return blocks
		.map((b) => (b.startsWith("diff --git ") ? b.replace(/^old mode \d+\n^new mode \d+\n/m, "") : b))
		.filter((b) => !/^diff --git [^\n]*\n?$/.test(b))
		.join("");
}

// CLI: node strip-modes.ts <results dir>... rewrites runs/*.json and predictions.jsonl in place.
if (process.argv[1]?.endsWith("strip-modes.ts")) {
	const { readdirSync, readFileSync, writeFileSync, existsSync } = await import("node:fs");
	const { join } = await import("node:path");
	for (const dir of process.argv.slice(2)) {
		for (const f of readdirSync(join(dir, "runs"))) {
			const p = join(dir, "runs", f);
			const r = JSON.parse(readFileSync(p, "utf8"));
			if (!r.patch) continue;
			const before = r.patch_lines;
			r.patch = stripModes(r.patch);
			r.patch_lines = r.patch ? r.patch.split("\n").length : 0;
			writeFileSync(p, JSON.stringify(r, null, 2));
			if (before !== r.patch_lines) console.log(`${dir} ${f}: ${before} -> ${r.patch_lines} lines`);
		}
		const pred = join(dir, "predictions.jsonl");
		if (existsSync(pred)) {
			const out = readFileSync(pred, "utf8").trim().split("\n").map((l) => {
				const o = JSON.parse(l);
				o.model_patch = stripModes(o.model_patch ?? "");
				return JSON.stringify(o);
			});
			writeFileSync(pred, out.join("\n") + "\n");
		}
	}
}
