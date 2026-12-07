// Backfill memory from existing pi session files (~/.pi/agent/sessions/**/*.jsonl).

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { messageToEvents } from "./events.ts";
import type { MemoryStore } from "./store.ts";

export interface ImportResult {
	files: number;
	imported: number;
	skipped: number;
	events: number;
	errors: string[];
}

function* walk(dir: string): Generator<string> {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		const full = join(dir, name);
		const st = statSync(full);
		if (st.isDirectory()) yield* walk(full);
		else if (name.endsWith(".jsonl")) yield full;
	}
}

/** Import every session file under `dir`. Sessions already in the store (live-logged or imported) are skipped. */
export function importSessions(store: MemoryStore, dir: string): ImportResult {
	const result: ImportResult = { files: 0, imported: 0, skipped: 0, events: 0, errors: [] };
	for (const file of walk(dir)) {
		result.files++;
		try {
			const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
			if (lines.length === 0) continue;
			const header = JSON.parse(lines[0]);
			if (header.type !== "session" || !header.id) {
				result.errors.push(`${file}: no session header`);
				continue;
			}
			if (store.hasSession(header.id)) {
				result.skipped++;
				continue;
			}
			store.upsertSession({
				id: header.id,
				cwd: header.cwd,
				startedAt: header.timestamp,
				sessionFile: file,
				parentSession: header.parentSession,
			});
			const events = [];
			let lastTs: string | undefined;
			for (const line of lines.slice(1)) {
				let entry: any;
				try {
					entry = JSON.parse(line);
				} catch {
					continue; // a partially written last line
				}
				if (entry.timestamp) lastTs = entry.timestamp;
				if (entry.type === "message") events.push(...messageToEvents(header.id, entry.message, entry.timestamp));
				else if (entry.type === "custom_message" && entry.content) {
					const text = typeof entry.content === "string" ? entry.content : JSON.stringify(entry.content);
					events.push({ sessionId: header.id, ts: entry.timestamp, role: "custom" as const, kind: "custom" as const, content: text, meta: { customType: entry.customType } });
				}
			}
			store.append(events);
			if (lastTs) store.endSession(header.id, lastTs);
			result.imported++;
			result.events += events.length;
		} catch (err) {
			result.errors.push(`${file}: ${(err as Error).message}`);
		}
	}
	return result;
}
