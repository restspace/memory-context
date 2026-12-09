// Fair compaction baseline (Stage 2): a rolling, fact-preserving summary, as an agent that compacts
// repeatedly while its session grows would hold it. The history before the recent window is cut into
// chunks; each chunk updates the previous summary (one compaction each), and pi then resumes with the
// summary as a compaction entry plus the recent messages verbatim.
//
// pi's own compaction prompt is built for coding sessions (Goal / Progress / Next Steps) and lost nearly
// everything on chat history (compact32: 62/211). This prompt is written for an assistant's long-term
// memory of a user, so the comparison with offloading is against a compaction that tries to keep facts.

export interface RollingPlan {
	/** [start, end) message index ranges, summarized in order. */
	chunks: [number, number][];
	/** First message kept verbatim (a user message). */
	firstKept: number;
	tokensBefore: number;
}

/**
 * Plan the compactions: keep about keepRecent tokens verbatim (starting at a user message), and cut the
 * rest into chunks of about chunk tokens, each ending before a user message so turns stay whole.
 */
export function planRolling(messages: any[], tokens: number[], chunk: number, keepRecent: number): RollingPlan {
	const isUser = (i: number) => messages[i]?.role === "user";
	const tokensBefore = tokens.reduce((a, b) => a + b, 0);
	let firstKept = messages.length;
	let recent = 0;
	while (firstKept > 0 && recent + tokens[firstKept - 1] <= keepRecent) recent += tokens[--firstKept];
	while (firstKept < messages.length && !isUser(firstKept)) firstKept++;
	if (firstKept >= messages.length) {
		// Keep at least the last user turn verbatim.
		firstKept = messages.length - 1;
		while (firstKept > 0 && !isUser(firstKept)) firstKept--;
	}
	const chunks: [number, number][] = [];
	let start = 0;
	while (start < firstKept) {
		let end = start;
		let n = 0;
		while (end < firstKept && (end === start || n + tokens[end] <= chunk)) n += tokens[end++];
		// Don't split a turn: end before a user message if possible.
		let e = end;
		while (e < firstKept && e > start + 1 && !isUser(e)) e--;
		if (e > start + 1 && isUser(e)) end = e;
		chunks.push([start, end]);
		start = end;
	}
	return { chunks, firstKept, tokensBefore };
}

export function serializeChunk(messages: any[]): string {
	return messages
		.map((m) => {
			const text = (m.content ?? []).map((c: any) => c.text ?? "").join("");
			return m.role === "user" ? `[User]: ${text}` : `[Assistant]: ${text}`;
		})
		.join("\n\n");
}

export function rollingPrompt(previous: string | undefined, chunkText: string): string {
	return [
		"You maintain the long-term memory of an AI assistant's conversations with one user. The conversation is being compacted: the messages in <new-messages> are about to be removed from the assistant's context, and only your summary will remain (with the most recent messages). Later the assistant may be asked anything about what was said, so the summary is its only record of these messages.",
		"",
		previous ? `<previous-summary>\n${previous}\n</previous-summary>\n` : "",
		`<new-messages>\n${chunkText}\n</new-messages>`,
		"",
		previous
			? "Write the updated summary: everything in the previous summary, merged with what the new messages add."
			: "Write the summary of these messages.",
		"Rules:",
		"- Keep every concrete fact the user stated about themselves and their life: people, pets, places, possessions, purchases, amounts, prices, counts, dates, durations, events, plans, preferences, opinions and decisions. Keep names and numbers exactly.",
		"- Each user message starts with its date in [brackets]. Note the date for each fact. When a later message changes an earlier fact, keep both with their dates and mark the newer one as current.",
		"- Keep what the assistant recommended or produced only where the user might refer back to it (specific names, lists, numbers), in a few words.",
		"- Drop generic advice, explanations and pleasantries.",
		"- Never drop a fact from the previous summary unless a newer one supersedes it; mark it superseded instead.",
		"- Group facts by topic in terse bullet points. Stay under about 6,000 words.",
		"Output only the summary.",
	].join("\n");
}
