// Turn pi AgentMessages into raw memory events. Shared by live logging and the session importer.

import type { EventInput } from "./store.ts";

type Block = { type: string; [key: string]: unknown };

function blocksToText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return (content as Block[])
		.map((b) => {
			if (b.type === "text") return String(b.text ?? "");
			if (b.type === "image") return `[image ${String(b.mimeType ?? "")}]`;
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

/**
 * One message can yield several events: an assistant message is split into text,
 * thinking and one event per tool call, so search hits point at a precise thing.
 */
export function messageToEvents(sessionId: string, message: any, ts?: string): EventInput[] {
	if (!message || typeof message !== "object") return [];
	const when = ts ?? (typeof message.timestamp === "number" ? new Date(message.timestamp).toISOString() : undefined);
	const base = { sessionId, ts: when };

	switch (message.role) {
		case "user": {
			const text = blocksToText(message.content);
			return text ? [{ ...base, role: "user", kind: "text", content: text }] : [];
		}
		case "assistant": {
			const out: EventInput[] = [];
			const meta = { model: message.model, provider: message.provider, stopReason: message.stopReason };
			for (const block of (message.content ?? []) as Block[]) {
				if (block.type === "text" && String(block.text ?? "").trim()) {
					out.push({ ...base, role: "assistant", kind: "text", content: String(block.text), meta });
				} else if (block.type === "thinking" && String(block.thinking ?? "").trim()) {
					out.push({ ...base, role: "assistant", kind: "thinking", content: String(block.thinking), meta });
				} else if (block.type === "toolCall") {
					const name = String(block.name ?? "");
					out.push({
						...base,
						role: "assistant",
						kind: "tool_call",
						toolName: name,
						toolCallId: String(block.id ?? ""),
						content: `${name} ${JSON.stringify(block.arguments ?? {})}`,
					});
				}
			}
			if (message.stopReason === "error" && message.errorMessage) {
				out.push({ ...base, role: "assistant", kind: "text", isError: true, content: `[error] ${message.errorMessage}`, meta });
			}
			return out;
		}
		case "toolResult":
			return [
				{
					...base,
					role: "tool",
					kind: "tool_result",
					toolName: message.toolName,
					toolCallId: message.toolCallId,
					isError: !!message.isError,
					content: blocksToText(message.content),
				},
			];
		case "system":
			return []; // pi's prompt and tool declarations: identical every session, not memory
		default: {
			// Coding-agent roles (bashExecution, custom, branch/compaction summaries, ...).
			const text =
				blocksToText(message.content) ||
				(typeof message.summary === "string" ? message.summary : "") ||
				[message.command, message.output].filter((x) => typeof x === "string").join("\n");
			if (!text.trim()) return [];
			return [{ ...base, role: "custom", kind: "custom", content: text, meta: { role: message.role, customType: message.customType } }];
		}
	}
}
