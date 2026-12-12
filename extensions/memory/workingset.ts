// Working-set prediction for context offloading.
//
// A cut moves old turns out of context. In coding sessions many of those turns are views of code the agent is
// still working on, so after a cut it reads the same code again: the re-fetched tokens refill the window and bring
// the next cut sooner (offload's thrash on long SWE-EVO releases). The store does not help here: a stored view is a
// stale snapshot (the agent has edited the file since) and costs the same tokens to bring back.
//
// At a cut we therefore predict which code regions the agent will want again and put their *current* contents
// back into the rebuilt context (read from the workspace, not from memory), in one block that stays frozen until
// the next cut so it does not break the prompt cache on its own.
//
// Pure functions, no pi imports: touches are extracted from tool calls, scored with an exponential recency
// decay per tool call, and the highest-scoring lines are selected within a token budget.

export type TouchKind = "read" | "edit" | "hit";

/** One observation that the agent looked at or changed lines [start, end] (1-based, inclusive) of a file. */
export interface Touch {
	file: string;
	start: number;
	end: number;
	kind: TouchKind;
	/** Tool-call index at which it happened. */
	t: number;
}

export interface WorkingSetConfig {
	/** Token budget for the block. */
	budget: number;
	/** Half-life of a touch's weight, in tool calls. */
	halfLife: number;
	weights: Record<TouchKind, number>;
	/** Lines of context added around an edit. */
	editMargin: number;
	/** Lines of context added around a grep hit or traceback line. */
	hitMargin: number;
	/** Gaps of at most this many lines between selected lines of a file are filled, so regions stay readable. */
	joinGap: number;
}

export const DEFAULT_WORKING_SET: WorkingSetConfig = {
	budget: 8_000,
	halfLife: 40,
	weights: { read: 1, edit: 3, hit: 0.3 },
	editMargin: 25,
	hitMargin: 8,
	joinGap: 12,
};

export function normPath(p: string): string {
	return p.trim().replace(/^\/testbed\//, "").replace(/^\.\//, "");
}

function textOfResult(result: any): string {
	if (typeof result === "string") return result;
	const c = result?.content;
	if (Array.isArray(c)) return c.map((b: any) => (typeof b?.text === "string" ? b.text : "")).join("\n");
	return typeof c === "string" ? c : "";
}

const SOURCE = String.raw`[\w./-]+\.(?:py|pyi|pyx|md|rst|txt|toml|cfg|ini|ya?ml|json)`;
const HIT_RE = new RegExp(String.raw`^(?:\.\/)?(${SOURCE}):(\d+)[:-]`, "gm");
const TRACE_RE = /File "([^"]+)", line (\d+)/g;

/**
 * Touches from one finished tool call. `t` is its index. Reads give the viewed range, edits the changed lines
 * (from the line-numbered diff the edit tool returns), bash output gives grep hits and traceback lines.
 */
export function touchesFromTool(name: string, args: any, result: any, t: number, cfg: WorkingSetConfig = DEFAULT_WORKING_SET): Touch[] {
	const out: Touch[] = [];
	const text = textOfResult(result);
	if (name === "read" && typeof args?.path === "string") {
		const start = Math.max(1, Number(args.offset) || 1);
		const lines = text.split("\n").length;
		const end = args.limit ? start + Math.min(Number(args.limit), lines) - 1 : start + lines - 1;
		out.push({ file: normPath(args.path), start, end, kind: "read", t });
	} else if ((name === "edit" || name === "write") && typeof args?.path === "string") {
		const diff: string = result?.details?.diff ?? "";
		const nums: number[] = [];
		for (const m of diff.matchAll(/^[+-]\s*(\d+) /gm)) nums.push(Number(m[1]));
		const file = normPath(args.path);
		if (nums.length) {
			// one touch per cluster of changed lines, so a multi-block edit does not select the span between blocks
			nums.sort((a, b) => a - b);
			let s = nums[0], e = nums[0];
			for (const n of [...nums.slice(1), Infinity]) {
				if (n - e > 2 * cfg.editMargin) {
					out.push({ file, start: Math.max(1, s - cfg.editMargin), end: e + cfg.editMargin, kind: "edit", t });
					s = n;
				}
				e = n;
			}
		} else if (name === "write") {
			const lines = String(args.content ?? "").split("\n").length;
			out.push({ file, start: 1, end: lines, kind: "edit", t });
		}
	} else if (name === "bash") {
		for (const m of text.matchAll(HIT_RE)) {
			const n = Number(m[2]);
			out.push({ file: normPath(m[1]), start: Math.max(1, n - cfg.hitMargin), end: n + cfg.hitMargin, kind: "hit", t });
		}
		for (const m of text.matchAll(TRACE_RE)) {
			if (/site-packages|\/lib\/python/.test(m[1])) continue;
			const n = Number(m[2]);
			out.push({ file: normPath(m[1]), start: Math.max(1, n - cfg.hitMargin), end: n + cfg.hitMargin, kind: "hit", t });
		}
	}
	return out;
}

export interface Region {
	file: string;
	start: number;
	end: number;
}

export interface WorkingSet {
	regions: Region[];
	/** Estimated tokens of the selected regions. */
	tokens: number;
}

/**
 * Select the regions to restore at a cut at tool-call index `now`. Each line's score is the sum of the decayed
 * weights of the touches covering it; lines are taken from the highest score down (a threshold found by bisection)
 * until the budget is spent, with short gaps filled. `tokPerLine` estimates a file's tokens per line.
 */
export function selectWorkingSet(
	touches: Touch[],
	now: number,
	cfg: WorkingSetConfig = DEFAULT_WORKING_SET,
	tokPerLine: (file: string) => number = () => 10,
): WorkingSet {
	const byFile = new Map<string, Map<number, number>>();
	for (const tc of touches) {
		if (tc.t > now) continue;
		const w = cfg.weights[tc.kind] * 0.5 ** ((now - tc.t) / cfg.halfLife);
		if (w < 1e-4) continue;
		let m = byFile.get(tc.file);
		if (!m) byFile.set(tc.file, (m = new Map()));
		for (let l = tc.start; l <= tc.end; l++) m.set(l, (m.get(l) ?? 0) + w);
	}
	const regionsAt = (theta: number): WorkingSet => {
		const regions: Region[] = [];
		let tokens = 0;
		for (const [file, m] of byFile) {
			const lines = [...m].filter(([, s]) => s >= theta).map(([l]) => l).sort((a, b) => a - b);
			if (!lines.length) continue;
			let s = lines[0], e = lines[0];
			const flush = () => {
				regions.push({ file, start: s, end: e });
				tokens += (e - s + 1) * tokPerLine(file);
			};
			for (const l of lines.slice(1)) {
				if (l - e > cfg.joinGap + 1) {
					flush();
					s = l;
				}
				e = l;
			}
			flush();
		}
		return { regions, tokens };
	};
	let max = 0;
	for (const m of byFile.values()) for (const s of m.values()) max = Math.max(max, s);
	if (max === 0) return { regions: [], tokens: 0 };
	if (regionsAt(0).tokens <= cfg.budget) return regionsAt(0);
	let lo = 0, hi = max; // invariant: regionsAt(hi) fits
	if (regionsAt(hi).tokens > cfg.budget) return { regions: [], tokens: 0 };
	for (let i = 0; i < 30; i++) {
		const mid = (lo + hi) / 2;
		if (regionsAt(mid).tokens <= cfg.budget) hi = mid;
		else lo = mid;
	}
	return regionsAt(hi);
}

/** Lines of [start, end] in `file` covered by the selected regions. */
export function coveredLines(ws: WorkingSet, file: string, start: number, end: number): number {
	let n = 0;
	for (const r of ws.regions) {
		if (r.file !== file) continue;
		const s = Math.max(start, r.start), e = Math.min(end, r.end);
		if (e >= s) n += e - s + 1;
	}
	return n;
}
