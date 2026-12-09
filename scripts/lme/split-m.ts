// Split a large LongMemEval JSON array (longmemeval_m_cleaned.json is 2.7 GB, too big for one JS string)
// into one file per question, <out>/<question_id>.json, plus <out>/index.json (question order, type and
// session count; run.ts reads it). Streams bytes and tracks JSON depth; structural
// characters are ASCII, so scanning UTF-8 bytes is safe.
//
//   node scripts/lme/split-m.ts --in data/longmemeval_m_cleaned.json --out data/lme-m

import { createReadStream, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ROOT } from "../lib/pi.ts";

const { values: args } = parseArgs({ options: { in: { type: "string", default: "data/longmemeval_m_cleaned.json" }, out: { type: "string", default: "data/lme-m" } } });
const outDir = resolve(ROOT, args.out);
mkdirSync(outDir, { recursive: true });

let depth = 0, inStr = false, esc = false, n = 0;
let parts: Buffer[] = [];
const index: { question_id: string; question_type: string; sessions: number }[] = [];
for await (const chunk of createReadStream(resolve(ROOT, args.in), { highWaterMark: 1 << 24 }) as AsyncIterable<Buffer>) {
	let start = depth >= 2 ? 0 : -1; // inside an object carried over from the previous chunk
	for (let i = 0; i < chunk.length; i++) {
		const c = chunk[i];
		if (inStr) {
			if (esc) esc = false;
			else if (c === 0x5c) esc = true;
			else if (c === 0x22) inStr = false;
			continue;
		}
		if (c === 0x22) inStr = true;
		else if (c === 0x7b || c === 0x5b) {
			if (depth === 1 && c === 0x7b) start = i;
			depth++;
		} else if (c === 0x7d || c === 0x5d) {
			depth--;
			if (depth === 1 && c === 0x7d) {
				parts.push(chunk.subarray(start, i + 1));
				const item = JSON.parse(Buffer.concat(parts).toString("utf8"));
				writeFileSync(join(outDir, `${item.question_id}.json`), JSON.stringify(item));
				index.push({ question_id: item.question_id, question_type: item.question_type, sessions: item.haystack_sessions.length });
				parts = [];
				start = -1;
				if (++n % 50 === 0) console.log(`${n} questions`);
			}
		}
	}
	if (start >= 0) parts.push(Buffer.from(chunk.subarray(start)));
}
writeFileSync(join(outDir, "index.json"), JSON.stringify(index));
console.log(`done: ${n} questions -> ${outDir}`);
