// Context offloading: keep the model's context within bounds by moving the oldest part of the
// conversation out of context and into memory, instead of compacting it into a summary.
//
// Pure functions, no pi imports, so the policy can be tested on recorded sessions.
//
// The model sees:   [first user message (pinned)] [marker] [stubbed middle] [recent turns]
//   - dropped:  messages before state.dropBefore are replaced by one marker message, written by code
//               (no LLM): the span's seq range and dates, tools used, files, commands, pinned notes and
//               the user's messages from the span (newest first, within a budget).
//   - stubbed:  in messages before state.stubBefore, large tool results, large tool-call arguments and
//               thinking are replaced by short stubs that point at their event seq in memory.
// Cuts happen only when the context passes `high` tokens, and cut down to `low`, so the context's
// prefix (and the provider's prompt cache) stays the same between cuts.

export interface OffloadConfig {
	/** Cut when the context (messages, not the system prompt) passes this many tokens. */
	high: number;
	/** Cut down to this many tokens. */
	low: number;
	/** Tokens of the most recent turns that are never stubbed or dropped (unless nothing else is left). */
	recent: number;
	/** Tool results and tool-call arguments longer than this (chars) are stubbed. */
	stubChars: number;
	/** "full": the marker lists the offloaded user messages in full (newest first, within markerBudget); "none": it doesn't. */
	markerUser: "full" | "none";
	/** Token budget for the marker's list of user messages. */
	markerBudget: number;
	/** Keep the conversation's first user message (normally the task) in context. */
	pinFirst: boolean;
	/**
	 * The marker tells the model that offloaded messages can matter even when a request doesn't refer to
	 * the past (the user's situation, preferences, past choices), so it searches before personalizing.
	 * Without it, the agent answered open requests ("suggest a hotel") from what it could see: on
	 * LongMemEval preference questions it skipped the search ~72% of the time.
	 */
	recallHint: boolean;
	/**
	 * What older turns become at a cut. "stub" (default): turns before the recent window stay, with large tool
	 * results and arguments replaced by pointers into memory, and only what still doesn't fit is dropped; in long
	 * coding runs the stubs and small old messages fill the floor and leave little room for recent work.
	 * "outline": turns before the recent window are dropped whole, and the marker carries an outline of them, one
	 * line per step, capped at `outlineBudget` tokens (newest kept), so history costs a fixed amount of context.
	 */
	middle?: "stub" | "outline";
	/** Token cap for the marker's outline of dropped steps (middle: "outline"). */
	outlineBudget?: number;
	/**
	 * Outline mode: command output and memory-query results longer than this (chars) that are older than the
	 * recent window are trimmed to their first and last lines, with a pointer to the full text in memory.
	 * They are mostly read once (grep listings, test logs) and crowd out code. 0 turns trimming off.
	 */
	trimChars?: number;
	/**
	 * Set the cut trigger from cost instead of a fixed `high`: after each cut the next trigger is
	 * low + D*, D* = sqrt(2 * ratio * g * (low - P)), where ratio is the price of writing a token to the prompt
	 * cache over the price of reading one, g the context's growth per model call since the previous cut
	 * (re-fetches included), and P the part of the context a cut never changes (task and marker). This minimises
	 * reads plus cache rewrites per call (the economic-order-quantity trade-off). Clamped to [1.25 * low, max].
	 */
	auto?: { ratio: number; max: number };
}

export const RECALL_HINT =
	"These earlier messages can matter even when a request doesn't mention them: what the user said about themselves (their situation, preferences, possessions, plans, past choices) and what was decided. Before answering a request that could depend on such details, including recommendations and advice, search memory for them and use what you find.";

export const DEFAULT_OFFLOAD: OffloadConfig = {
	high: 64_000,
	low: 32_000,
	recent: 12_000,
	stubChars: 2_000,
	markerUser: "full",
	markerBudget: 6_000,
	pinFirst: true,
	recallHint: true,
	middle: "stub",
	outlineBudget: 2_500,
};

export interface Pin {
	id: number;
	note: string;
}

export interface OffloadState {
	version: 1;
	/** Key of the first message not dropped; messages before it are replaced by the marker. */
	dropBefore?: string;
	/** Key of the first message not stubbed. */
	stubBefore?: string;
	/** The marker text, frozen at the last cut so the context prefix stays the same until the next one. */
	marker?: string;
	/** First seq of the current session still in context unstubbed: events before it are queryable in memory. */
	horizon: number;
	/** First seq still in context at all (after the dropped part); messages from here on are verbatim or stubbed. */
	keptFrom?: number;
	cuts: number;
	pins: Pin[];
	nextPinId: number;
	/** Current cut trigger when `auto` is on (else cfg.high). */
	high?: number;
	/** Model calls since the last cut, and context tokens right after it (for the growth rate `auto` needs). */
	calls?: number;
	afterCut?: number;
}

export const emptyState = (): OffloadState => ({ version: 1, horizon: 0, cuts: 0, pins: [], nextPinId: 1 });

export interface OffloadEnv {
	sessionId?: string;
	/** Token estimate for one message (default: characters / 4). */
	estimate?: (m: any) => number;
	/** First and last event seq logged for a message, if it was logged. */
	seqOf?: (m: any) => { first: number; last: number } | undefined;
}

export interface OffloadResult {
	messages: any[];
	state: OffloadState;
	/** True when this call made a cut (state changed and should be persisted). */
	cut: boolean;
	tokens: number;
}

// ---- message helpers ---------------------------------------------------------------------------

/** Stable key of a message, from its role, timestamp and tool call id, with a counter for repeats. */
export function messageKeys(messages: any[]): string[] {
	const seen = new Map<string, number>();
	return messages.map((m) => {
		const base = `${m?.role ?? "?"}:${m?.timestamp ?? ""}:${m?.toolCallId ?? ""}`;
		const n = seen.get(base) ?? 0;
		seen.set(base, n + 1);
		return n === 0 ? base : `${base}#${n}`;
	});
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((b: any) => (b?.type === "text" ? String(b.text ?? "") : b?.type === "image" ? "[image]" : ""))
		.filter(Boolean)
		.join("\n");
}

export function charsOf(m: any): number {
	if (!m) return 0;
	if (typeof m.content === "string") return m.content.length;
	let n = 0;
	for (const b of Array.isArray(m.content) ? m.content : []) {
		if (b?.type === "text") n += String(b.text ?? "").length;
		else if (b?.type === "thinking") n += String(b.thinking ?? "").length;
		else if (b?.type === "toolCall") n += JSON.stringify(b.arguments ?? {}).length + String(b.name ?? "").length;
		else if (b?.type === "image") n += 4_800; // ~1200 tokens
	}
	if (typeof m.summary === "string") n += m.summary.length;
	if (typeof m.output === "string") n += m.output.length;
	return n;
}

const defaultEstimate = (m: any) => Math.ceil(charsOf(m) / 4) + 4;

/** Index of the start of each unit: a message plus the tool results that follow it. A unit is never split. */
function unitStarts(messages: any[]): number[] {
	const starts: number[] = [];
	messages.forEach((m, i) => {
		if (m?.role !== "toolResult" || i === 0) starts.push(i);
	});
	return starts;
}

const day = (ts: unknown) => (typeof ts === "number" ? new Date(ts).toISOString().slice(0, 16).replace("T", " ") : "");

function seqNote(seq: { first: number; last: number } | undefined): string {
	if (!seq) return "";
	return seq.first === seq.last ? `seq ${seq.first}` : `seq ${seq.first}-${seq.last}`;
}

/** Replace large tool output, large tool-call arguments and thinking with stubs that point into memory. */
export function stubMessage(m: any, cfg: OffloadConfig, seq?: { first: number; last: number }): any {
	if (m?.role === "toolResult") {
		const text = textOf(m.content);
		if (text.length <= cfg.stubChars) return m;
		const where = seq ? ` Read it with sessions_query: SELECT content FROM current_events WHERE seq = ${seq.first}` : "";
		const head = text.slice(0, 200).replace(/\s+/g, " ");
		return {
			...m,
			content: [
				{ type: "text", text: `[offloaded to memory: ${m.toolName ?? "tool"} result, ${text.length} chars, ${seqNote(seq) || "this session"}. Starts: "${head}…".${where}]` },
			],
		};
	}
	if (m?.role === "assistant" && Array.isArray(m.content)) {
		let changed = false;
		const content: any[] = [];
		for (const b of m.content) {
			if (b?.type === "thinking") {
				changed = true; // old reasoning: dropped (providers accept earlier turns without it)
				continue;
			}
			if (b?.type === "toolCall" && JSON.stringify(b.arguments ?? {}).length > cfg.stubChars) {
				const args: Record<string, unknown> = {};
				for (const [k, v] of Object.entries(b.arguments ?? {})) {
					const s = typeof v === "string" ? v : JSON.stringify(v);
					args[k] = s.length > 300 ? `[offloaded to memory: ${s.length} chars${seq ? `, ${seqNote(seq)}` : ""}]` : v;
				}
				content.push({ ...b, arguments: args });
				changed = true;
				continue;
			}
			content.push(b);
		}
		if (!changed) return m;
		if (content.length === 0) content.push({ type: "text", text: "[reasoning offloaded]" });
		return { ...m, content };
	}
	return m;
}

const TRIM_TOOLS = new Set(["bash", "sessions_query"]);

/** Outline mode's middle tier: trim long command output and memory-query results to their head and tail. */
export function trimMessage(m: any, cfg: OffloadConfig, seq?: { first: number; last: number }): any {
	const limit = cfg.trimChars ?? 4_000;
	if (!limit || m?.role !== "toolResult" || !TRIM_TOOLS.has(m.toolName)) return m;
	const text = textOf(m.content);
	if (text.length <= limit) return m;
	const lines = text.split("\n");
	const cap = (l: string) => (l.length > 300 ? `${l.slice(0, 300)}…` : l);
	const head = lines.slice(0, 15).map(cap);
	const tail = lines.length > 25 ? lines.slice(-10).map(cap) : [];
	const cut = lines.length - head.length - tail.length;
	const where = seq ? ` Full output in memory: SELECT content FROM current_events WHERE seq = ${seq.first}` : " Full output is in memory.";
	const note = `[... ${cut > 0 ? `${cut} lines` : "part"} (${text.length} chars in all) trimmed.${where}]`;
	return { ...m, content: [{ type: "text", text: [...head, note, ...tail].join("\n") }] };
}

// ---- marker --------------------------------------------------------------------------------------

const count = (xs: string[]) => {
	const c = new Map<string, number>();
	for (const x of xs) c.set(x, (c.get(x) ?? 0) + 1);
	return [...c.entries()].sort((a, b) => b[1] - a[1]);
};

const one = (s: string, n: number) => {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > n ? `${t.slice(0, n)}…` : t;
};

/**
 * One line per step of messages[from, to), oldest first, keeping the newest lines within `budget` tokens. Tool
 * calls are paired with their results: reads give the file and lines (no pointer: the file on disk is current,
 * a stored copy may be stale), edits the file and lines changed, commands the output's size, last line and seq.
 */
export function buildOutline(
	messages: any[],
	from: number,
	to: number,
	budget: number,
	env: OffloadEnv,
	skip?: number,
): { lines: string[]; omitted: number } {
	const results = new Map<string, any>();
	for (let i = from; i < to; i++) if (messages[i]?.role === "toolResult") results.set(messages[i].toolCallId, messages[i]);
	const steps: string[] = [];
	for (let i = from; i < to; i++) {
		const m = messages[i];
		if (m?.role === "user" && i !== skip) {
			// User messages: one line each with where to read it (chat: the user's words are most of what matters).
			const text = textOf(m.content);
			const seq = env.seqOf?.(m);
			if (text.trim()) steps.push(`user${seq ? ` (${seqNote(seq)})` : ""}: ${one(text, 160)}`);
			continue;
		}
		if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const b of m.content) {
			if (b?.type === "text" && String(b.text ?? "").trim()) steps.push(`note: ${one(String(b.text), 160)}`);
			if (b?.type !== "toolCall") continue;
			const a = b.arguments ?? {};
			const r = results.get(b.id);
			const out = r ? textOf(r.content) : "";
			const err = r?.isError ? " [error]" : "";
			const path = String(a.path ?? a.file_path ?? "");
			if (b.name === "read") {
				const n = out ? out.split("\n").length : 0;
				const start = Number(a.offset) || 1;
				steps.push(`read ${path}${a.offset || a.limit ? ` lines ${start}-${start + Math.max(0, n - 1)}` : ""}${err}`);
			} else if (b.name === "edit") {
				const diff: string = r?.details?.diff ?? "";
				const plus = (diff.match(/^\+\s*\d+ /gm) ?? []).length;
				const minus = (diff.match(/^-\s*\d+ /gm) ?? []).length;
				const nums = [...diff.matchAll(/^[+-]\s*(\d+) /gm)].map((x) => Number(x[1]));
				const where = nums.length ? ` lines ${Math.min(...nums)}-${Math.max(...nums)}` : "";
				steps.push(`edit ${path}${where}${diff ? ` (+${plus}/-${minus})` : ""}${err}`);
			} else if (b.name === "write") {
				steps.push(`write ${path} (${String(a.content ?? "").split("\n").length} lines)${err}`);
			} else if (b.name === "bash") {
				const ls = out.split("\n").filter((x) => x.trim());
				const seq = r ? env.seqOf?.(r) : undefined;
				steps.push(`$ ${one(String(a.command ?? ""), 100)} -> ${ls.length} lines${ls.length ? `, last: ${one(ls[ls.length - 1], 100)}` : ""}${err}${seq ? ` (${seqNote(seq)})` : ""}`);
			} else {
				steps.push(`${b.name}${err}`);
			}
		}
	}
	const kept: string[] = [];
	let left = budget;
	for (let k = steps.length - 1; k >= 0; k--) {
		const cost = Math.ceil(steps[k].length / 4) + 1;
		if (cost > left) break;
		left -= cost;
		kept.unshift(steps[k]);
	}
	return { lines: kept, omitted: steps.length - kept.length };
}

/** Files changed by edit/write calls in messages[from, to), in order of first change, with counts and line span. */
export function buildProgress(messages: any[], from: number, to: number, maxFiles = 40): string[] {
	const results = new Map<string, any>();
	for (let i = from; i < to; i++) if (messages[i]?.role === "toolResult") results.set(messages[i].toolCallId, messages[i]);
	const files = new Map<string, { n: number; lo: number; hi: number; written: boolean }>();
	for (let i = from; i < to; i++) {
		const m = messages[i];
		if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const b of m.content) {
			if (b?.type !== "toolCall" || (b.name !== "edit" && b.name !== "write")) continue;
			const r = results.get(b.id);
			if (!r || r.isError) continue;
			const path = String(b.arguments?.path ?? b.arguments?.file_path ?? "");
			if (!path) continue;
			const f = files.get(path) ?? { n: 0, lo: Infinity, hi: 0, written: false };
			f.n++;
			if (b.name === "write") f.written = true;
			for (const x of String(r.details?.diff ?? "").matchAll(/^[+-]\s*(\d+) /gm)) {
				f.lo = Math.min(f.lo, Number(x[1]));
				f.hi = Math.max(f.hi, Number(x[1]));
			}
			files.set(path, f);
		}
	}
	const out = [...files].slice(0, maxFiles).map(([p, f]) => `${p} (${f.written ? "written" : `${f.n} edit${f.n > 1 ? "s" : ""}`}${f.hi ? `, lines ${f.lo}-${f.hi}` : ""})`);
	if (files.size > maxFiles) out.push(`and ${files.size - maxFiles} more files`);
	return out;
}

/** The marker that replaces messages[from, to): written by code from the messages themselves. */
export function buildMarker(
	messages: any[],
	from: number,
	to: number,
	cfg: OffloadConfig,
	env: OffloadEnv,
	pins: Pin[],
	skip?: number,
): string {
	const span = messages.slice(from, to);
	const seqs = span.map((m) => env.seqOf?.(m)).filter((x): x is { first: number; last: number } => !!x);
	const firstSeq = seqs.length ? Math.min(...seqs.map((s) => s.first)) : undefined;
	const lastSeq = seqs.length ? Math.max(...seqs.map((s) => s.last)) : undefined;
	const times = span.map((m) => m?.timestamp).filter((t) => typeof t === "number");
	const tools: string[] = [];
	const files: string[] = [];
	const commands: string[] = [];
	for (const m of span) {
		if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
		for (const b of m.content) {
			if (b?.type !== "toolCall") continue;
			tools.push(String(b.name));
			const a = b.arguments ?? {};
			for (const k of ["path", "file_path", "file"]) if (typeof a[k] === "string") files.push(a[k]);
			if (typeof a.command === "string") commands.push(a.command.replace(/\s+/g, " ").slice(0, 80));
		}
	}
	const lines: string[] = [];
	lines.push("[Memory: the earlier part of this conversation was moved out of your context]");
	const range =
		firstSeq !== undefined ? `events seq ${firstSeq}-${lastSeq}` : "events";
	lines.push(
		`${span.length} messages${times.length ? ` (${day(Math.min(...times))} to ${day(Math.max(...times))})` : ""} are no longer shown here. ` +
			`They are stored verbatim in memory: ${range} of this session${env.sessionId ? ` (session_id '${env.sessionId}')` : ""}, ` +
			"in the view current_events (same columns as events). Search or read them with sessions_query before saying you don't know something from earlier, e.g.\n" +
			"  SELECT seq, role, content FROM current_events WHERE id IN (SELECT rowid FROM events_fts WHERE events_fts MATCH 'term') ORDER BY seq;",
	);
	if (cfg.recallHint) lines.push(RECALL_HINT);
	const outline = cfg.middle === "outline";
	if (outline && pins.length) {
		lines.push("Pinned notes (yours; keep the progress note current with memory_pin):");
		for (const p of pins) lines.push(`  [pin ${p.id}] ${p.note}`);
	}
	if (outline) {
		const changed = buildProgress(messages, 0, to);
		if (changed.length) lines.push(`Files you changed in that part (all of it, not just the steps below): ${changed.join("; ")}.`);
	}
	if (outline) {
		const o = buildOutline(messages, from, to, cfg.outlineBudget ?? 2_500, env, skip);
		if (o.lines.length) {
			lines.push(
				tools.length
					? `What was done in that part, one line per step, oldest first${o.omitted ? ` (the ${o.omitted} steps before these are in memory only)` : ""}. ` +
							"Files may have changed since: read code from disk, not from memory."
					: `What was said in that part, one line per message, oldest first${o.omitted ? ` (the ${o.omitted} messages before these are in memory only)` : ""}. ` +
							"Lines are cut short: read the full messages from memory before relying on them.",
			);
			lines.push(...o.lines);
		}
	}
	if (!outline && tools.length) lines.push(`Tools used: ${count(tools).map(([t, n]) => (n > 1 ? `${t} x${n}` : t)).join(", ")}.`);
	if (!outline && files.length) {
		const f = count(files).map(([x]) => x);
		lines.push(`Files: ${f.slice(0, 25).join(", ")}${f.length > 25 ? ` and ${f.length - 25} more` : ""}.`);
	}
	if (!outline && commands.length) {
		const c = count(commands).map(([x]) => x);
		lines.push(`Commands: ${c.slice(0, 10).join(" | ")}${c.length > 10 ? ` and ${c.length - 10} more` : ""}.`);
	}
	if (!outline && pins.length) {
		lines.push("Pinned notes:");
		for (const p of pins) lines.push(`  [pin ${p.id}] ${p.note}`);
	}
	if (cfg.markerUser === "full") {
		const users: { i: number; text: string }[] = [];
		span.forEach((m, k) => {
			if (m?.role === "user" && from + k !== skip) users.push({ i: from + k, text: textOf(m.content) });
		});
		const chosen: string[] = [];
		let budget = cfg.markerBudget;
		for (let k = users.length - 1; k >= 0; k--) {
			const u = users[k];
			const seq = env.seqOf?.(messages[u.i]);
			const entry = `--- ${seqNote(seq) || `message ${u.i + 1}`}${messages[u.i]?.timestamp ? `, ${day(messages[u.i].timestamp)}` : ""}\n${u.text}`;
			const cost = Math.ceil(entry.length / 4);
			if (cost > budget) break;
			budget -= cost;
			chosen.unshift(entry);
		}
		if (users.length) {
			lines.push(
				chosen.length === users.length
					? `The user's messages in that part (${users.length}):`
					: `The user's last ${chosen.length} of ${users.length} messages in that part (the rest are in memory):`,
			);
			lines.push(...chosen);
		}
	}
	return lines.join("\n");
}

// ---- policy ----------------------------------------------------------------------------------------

function markerMessage(text: string, timestamp: number): any {
	return { role: "user", content: [{ type: "text", text }], timestamp };
}

interface Plan {
	drop: number; // messages before this index are dropped
	stub: number; // messages before this index are stubbed
	marker?: string;
}

function render(messages: any[], plan: Plan, cfg: OffloadConfig, env: OffloadEnv, firstUser: number): any[] {
	const out: any[] = [];
	if (plan.drop > 0) {
		if (cfg.pinFirst && firstUser >= 0 && firstUser < plan.drop) {
			out.push(firstUser < plan.stub ? stubMessage(messages[firstUser], cfg, env.seqOf?.(messages[firstUser])) : messages[firstUser]);
		}
		out.push(markerMessage(plan.marker ?? "", messages[plan.drop - 1]?.timestamp ?? 0));
	}
	for (let i = plan.drop; i < messages.length; i++) {
		const older = cfg.middle === "outline" ? trimMessage : stubMessage;
		out.push(i < plan.stub ? older(messages[i], cfg, env.seqOf?.(messages[i])) : messages[i]);
	}
	return out;
}

/**
 * Apply the offload state to the message list pi is about to send, cutting first if the context is over
 * `high`. Returns the messages to send and the (possibly new) state.
 */
export function applyOffload(messages: any[], state: OffloadState, cfg: OffloadConfig, env: OffloadEnv = {}): OffloadResult {
	const est = env.estimate ?? defaultEstimate;
	const keys = messageKeys(messages);
	const find = (k?: string) => (k === undefined ? 0 : Math.max(0, keys.indexOf(k)));
	const firstUser = messages.findIndex((m) => m?.role === "user");
	const sizes = new Map<number, number>();
	const sizeOf = (m: any) => est(m);

	let plan: Plan = { drop: find(state.dropBefore), stub: find(state.stubBefore), marker: state.marker };
	if (plan.drop > 0 && plan.marker === undefined) plan.drop = 0;
	const total = (p: Plan) => render(messages, p, cfg, env, firstUser).reduce((n, m) => n + sizeOf(m), 0);
	let tokens = total(plan);
	const high = (cfg.auto && state.high) || cfg.high;
	if (tokens <= high) return { messages: render(messages, plan, cfg, env, firstUser), state: { ...state, calls: (state.calls ?? 0) + 1 }, cut: false, tokens };
	const before = tokens;

	// ---- cut ----
	const starts = unitStarts(messages);
	// Start of the protected recent window: the earliest unit start whose suffix fits in `recent` tokens.
	let suffix = 0;
	let recentStart = starts[starts.length - 1] ?? 0;
	for (let u = starts.length - 1; u >= 0; u--) {
		const end = u + 1 < starts.length ? starts[u + 1] : messages.length;
		for (let i = starts[u]; i < end; i++) {
			const n = sizes.get(i) ?? sizeOf(messages[i]);
			sizes.set(i, n);
			suffix += n;
		}
		if (suffix > cfg.recent && u < starts.length - 1) break;
		recentStart = starts[u];
	}
	const lastStart = starts[starts.length - 1] ?? 0;
	const withMarker = (drop: number, stub: number): Plan => ({
		drop,
		stub,
		marker: drop > 0 ? buildMarker(messages, 0, drop, cfg, env, state.pins, cfg.pinFirst ? firstUser : undefined) : undefined,
	});

	if (cfg.middle === "outline") {
		// No stub tier: drop whole units, the fewest that make the context fit in `low` (the marker's outline is capped,
		// so what remains is recent work, verbatim). If even the last unit alone doesn't fit, stub it.
		// Turns before the recent window keep code verbatim but have long command output trimmed (trimMessage).
		const tier = (d: number) => Math.max(d, recentStart);
		const candidates = starts.filter((s) => s > plan.drop && s <= lastStart);
		let best = candidates[candidates.length - 1] ?? plan.drop;
		let lo = 0;
		let hi = candidates.length - 1;
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			if (total(withMarker(candidates[mid], tier(candidates[mid]))) <= cfg.low) {
				best = candidates[mid];
				hi = mid - 1;
			} else lo = mid + 1;
		}
		plan = withMarker(best, tier(best));
		tokens = total(plan);
		if (tokens > cfg.low) {
			plan = withMarker(best, messages.length);
			tokens = total(plan);
		}
	}
	// 1. stub everything before the recent window
	else plan = withMarker(plan.drop, Math.max(plan.stub, recentStart));
	tokens = total(plan);
	// 2. drop whole units, oldest first, up to the recent window; 3./4. if still over, the same up to the last unit
	for (const limit of [recentStart, lastStart]) {
		if (tokens <= cfg.low) break;
		if (plan.stub < limit) {
			plan = withMarker(plan.drop, limit);
			tokens = total(plan);
		}
		// Find the smallest drop point that fits, by binary search over unit starts (render size falls as drop rises,
		// apart from the marker's user list, which is capped by markerBudget).
		const candidates = starts.filter((s) => s > plan.drop && s <= limit);
		if (candidates.length === 0 || tokens <= cfg.low) continue;
		let lo = 0;
		let hi = candidates.length - 1;
		let best = candidates[hi];
		while (lo <= hi) {
			const mid = (lo + hi) >> 1;
			const t = total(withMarker(candidates[mid], plan.stub));
			if (t <= cfg.low) {
				best = candidates[mid];
				hi = mid - 1;
			} else lo = mid + 1;
		}
		plan = withMarker(best, plan.stub);
		tokens = total(plan);
	}

	const firstSeqFrom = (from: number, floor: number) => {
		for (let i = from; i < messages.length; i++) {
			const s = env.seqOf?.(messages[i]);
			if (s) return Math.max(floor, s.first);
		}
		return floor;
	};
	const horizon = firstSeqFrom(Math.min(plan.stub, messages.length), state.horizon);
	const keptFrom = firstSeqFrom(plan.drop, state.keptFrom ?? 0);
	const next: OffloadState = {
		...state,
		dropBefore: plan.drop > 0 ? keys[plan.drop] : undefined,
		stubBefore: plan.stub > 0 ? keys[Math.min(plan.stub, keys.length - 1)] : undefined,
		marker: plan.marker,
		horizon,
		keptFrom,
		cuts: state.cuts + 1,
		calls: 0,
		afterCut: tokens,
	};
	if (cfg.auto) {
		const rendered = render(messages, plan, cfg, env, firstUser);
		const fixed = plan.drop > 0 ? sizeOf(rendered[0]) + sizeOf(rendered[1]) : 0;
		next.high = autoHigh(cfg, state, before, fixed);
	}
	return { messages: render(messages, plan, cfg, env, firstUser), state: next, cut: true, tokens };
}

/** The next cut trigger under `auto` (see OffloadConfig.auto); cfg.high until a growth rate has been seen. */
export function autoHigh(cfg: OffloadConfig, state: OffloadState, tokensAtCut: number, fixed: number): number {
	if (!cfg.auto || !state.calls || state.afterCut === undefined) return cfg.high;
	const g = Math.max(1, (tokensAtCut - state.afterCut) / state.calls);
	const d = Math.sqrt(2 * cfg.auto.ratio * g * Math.max(1, cfg.low - fixed));
	return Math.round(Math.max(1.25 * cfg.low, Math.min(cfg.auto.max, cfg.low + d)));
}

export function offloadConfigFromEnv(env: Record<string, string | undefined> = process.env): OffloadConfig {
	const num = (k: string, d: number) => {
		const v = Number(env[k]);
		return Number.isFinite(v) && v > 0 ? v : d;
	};
	const high = num("PI_MEMORY_OFFLOAD_HIGH", DEFAULT_OFFLOAD.high);
	const low = num("PI_MEMORY_OFFLOAD_LOW", Math.min(DEFAULT_OFFLOAD.low, Math.floor(high / 2)));
	return {
		high,
		low,
		recent: num("PI_MEMORY_OFFLOAD_RECENT", Math.min(DEFAULT_OFFLOAD.recent, Math.floor(low * 0.4))),
		stubChars: num("PI_MEMORY_OFFLOAD_STUB_CHARS", DEFAULT_OFFLOAD.stubChars),
		markerUser: env.PI_MEMORY_OFFLOAD_USER === "none" ? "none" : "full",
		markerBudget: num("PI_MEMORY_OFFLOAD_MARKER", Math.min(DEFAULT_OFFLOAD.markerBudget, Math.floor(low * 0.2))),
		pinFirst: env.PI_MEMORY_OFFLOAD_PIN_FIRST !== "0",
		recallHint: env.PI_MEMORY_OFFLOAD_HINT !== "0",
		middle: env.PI_MEMORY_OFFLOAD_MIDDLE === "outline" ? "outline" : "stub",
		outlineBudget: num("PI_MEMORY_OFFLOAD_OUTLINE", DEFAULT_OFFLOAD.outlineBudget!),
		trimChars: env.PI_MEMORY_OFFLOAD_TRIM === "0" ? 0 : num("PI_MEMORY_OFFLOAD_TRIM", 4_000),
		auto: env.PI_MEMORY_OFFLOAD_AUTO === "1" ? { ratio: num("PI_MEMORY_OFFLOAD_PRICE_RATIO", 12.5), max: num("PI_MEMORY_OFFLOAD_MAX", 128_000) } : undefined,
	};
}
