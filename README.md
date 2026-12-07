# memory-context

A pi coding agent extension that gives the agent long-term memory: a raw, append-only SQLite event log with an FTS5 full-text index, searched by the agent itself. It follows the approach of Hatchery's "The bitter lesson for agent memory" (Arjun Kumar, Dec 2026) and is Stage 1 of a project that will later replace context compaction with memory offloading.

## Layout

| Path | What |
|---|---|
| `extensions/memory/store.ts` | SQLite store: `sessions`, `events`, `events_fts` (FTS5, porter + unicode61). No pi dependency. |
| `extensions/memory/events.ts` | Turns pi messages into events (user text, assistant text, thinking, each tool call, each tool result). |
| `extensions/memory/importer.ts` | Backfills memory from existing pi session JSONL files. |
| `extensions/memory/index.ts` | pi wiring: logs every `message_end`, registers the tools and the `/memory` command. |
| `scripts/run-experiment.ts` | Multi-session scenario runner that scores recall probes. Supports sharding. |
| `scenarios/*.json` | Scenarios: sessions of user prompts, then probe questions with expected strings. |
| `cloud/` | Cloud Routine setup script and routine prompt. |
| `scripts/fire-shards.sh`, `scripts/collect-results.ts` | Fire parallel cloud runs, then aggregate their results. |

## Tools given to the agent

Named after Hatchery's `sessions` tool set so results are comparable:

- `sessions_list(since?, until?, limit?)`
- `sessions_search(query, limit?, session_id?, scope?, role?, kind?, since?, until?)`: FTS5 with BM25 ranking. If the query is invalid FTS5 syntax or matches nothing, it is retried as an OR of its words.
- `sessions_read(session_id, from_seq, to_seq)`: verbatim events.
- `sessions_query(sql)`: one read-only `SELECT`/`WITH`, run on a separate read-only connection.

Results from the memory tools themselves are logged but not indexed, so searches don't find earlier searches.

## Use

Requires Node ≥ 22.19 (for pi 1.8.0 and the built-in `node:sqlite`).

```bash
npm install
npm test                      # store tests
npx pi -e ./extensions/memory # interactive pi with memory
```

Inside pi: `/memory` shows stats; `/memory import` backfills from `~/.pi/agent/sessions`.

To load it in every pi session, add the absolute path of `extensions/memory` to `extensions` in `~/.pi/agent/settings.json`.

| Env var | Effect |
|---|---|
| `PI_MEMORY_DB` | Database path (default `~/.pi/agent/memory/memory.db`) |
| `PI_MEMORY_TOOLS=0` | Log only; no tools (the no-memory baseline) |
| `PI_MEMORY_SCOPE=past` | Search excludes the current session by default |

## Experiments

```bash
node scripts/run-experiment.ts --config memory   --scenarios scenarios/smoke.json --model openrouter/anthropic/claude-haiku-5.5
node scripts/run-experiment.ts --config log-only --scenarios scenarios/smoke.json --shard 2/4
```

Each scenario gets its own database and session directory. Each session, and each probe, runs as a separate `pi --mode json -p` process, so a probe can only know earlier sessions through memory. Output goes to `results/<run-id>/` (`summary.json`, `results.json`, raw JSONL logs, `memory.db`).

## Running in Cloud Routines

See `cloud/README.md`.
