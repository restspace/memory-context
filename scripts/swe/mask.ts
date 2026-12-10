// pi extension: observation masking (SWE-bench baseline, after Lindenbauer et al. 2025, "The Complexity
// Trap"). Before each model call, the content of every tool result except the last SWE_MASK_KEEP
// (default 10) is replaced by a short placeholder. The agent's own reasoning and tool calls stay.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const MASKED = "[Old tool output omitted to save context.]";

export function maskMessages(messages: any[], keep: number): any[] {
	const idx = messages.flatMap((m, i) => (m?.role === "toolResult" ? [i] : []));
	const masked = new Set(idx.slice(0, Math.max(0, idx.length - keep)));
	if (!masked.size) return messages;
	return messages.map((m, i) => (masked.has(i) ? { ...m, content: [{ type: "text", text: MASKED }] } : m));
}

export default function (pi: ExtensionAPI) {
	const keep = Number(process.env.SWE_MASK_KEEP);
	if (!Number.isFinite(keep) || keep <= 0) return;
	pi.on("context", async (event) => {
		const out = maskMessages(event.messages, keep);
		return out === event.messages ? undefined : { messages: out };
	});
}
