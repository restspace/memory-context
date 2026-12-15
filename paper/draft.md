# Context as a view over a lossless log: Keeping context small and bounded by offloading to a memory database matches full context at lower cost

*[Author(s)] · Draft, December 2026*

## Abstract

Belcak et al. (2026) argue that frontier agents do not need long context: with frequent compaction they lose little accuracy, and short contexts are far cheaper to serve. They add that compaction's remaining losses could be removed by "a harness that keeps a record of every message … and makes it readily accessible to the agent by the means of a selective reading tool", but they do not build one. We build it and test it. Our harness keeps a bounded window of the 16–64k most recent tokens. Every older turn is moved, verbatim, into an append-only SQLite log with an FTS5 full-text index, which the agent queries with read-only SQL. Nothing is summarised away and no embeddings are used. The design follows the Hatchery argument that agent memory should be a raw log searched at query time; here the same log also *is* the context beyond the window.

We evaluate it in two settings. In long-term conversational memory (a continuous-session version of LongMemEval, three models from two families), offload matches full context within run-to-run noise at 1/22 to 1/4 of the cost. It matches a fact-preserving rolling summary at a tenth of the cost and beats a coding agent's default compaction by about 60 points. On histories too long for any window (LongMemEval-M, about 1.5M tokens) it matches a pure-retrieval agent. In long-horizon coding (SWE-EVO: implement a whole software release from its release notes, 26 releases), a tuned offload policy scores within noise of full context and costs 19–25% less (paired per-release test over two rounds, p = 0.04). The saving holds under every cache-pricing structure we tried. A naive policy costs 1.7 times as much as full context, and we explain why: re-reads after each cut, cache rewrites and a window below the agent's working set. In both settings we compare against the obvious alternative, keeping compaction and adding a memory system over the same log. It reaches the same accuracy but costs about five times as much in chat and 1.7 times as much in coding. Finally, because the log is shared, durable and queryable, the same design gives cross-session memory, scoped workstreams and per-call context assembly at no extra cost. We test three of these directly.

## 1. Introduction

Agents that run for a long time outgrow their context window. Today's standard answer is *compaction*: when the context nears its limit, the model summarises the history and continues from the summary. Compaction is lossy, and it is open-loop: the summariser must guess what later turns will need. Coding agents use structured summaries ("goal, progress, next steps") that are reasonable for code, where progress lives on disk, but drop the details a conversation is made of. The alternative, ever longer windows, degrades accuracy with length (Liu et al., 2023; Hsieh et al., 2024; Hong et al., 2025) and costs more per token to serve.

Belcak et al. (2026) recently made the strongest case yet that long context is unnecessary. Across eleven long-horizon and long-input benchmarks, frontier models with frequent compaction rarely lose more than two points. Serving at 16k rather than 256k cuts cost per generated token by 3.6–7×. They suggest that context windows could "shrink drastically". They also note where compaction still fails, when a detail it discarded is needed later, and they name the fix: keep a record of every message and give the agent a selective reading tool. Their paper did not test this.

This paper builds and evaluates that strategy as a harness. The idea comes from a different line of work. The Hatchery "bitter lesson for agent memory" argues that memory systems which compress at write time must guess future queries. They should instead keep an immutable raw event log and let the agent search it with SQL and full-text queries at read time. We extend that argument from long-term memory to the context itself. The window becomes a cache over the log. Turns leave the window but not the log, and the agent pulls them back when it needs them.

Prior work has proposed parts of this design. MemGPT (Packer et al., 2023) evicts messages to a searchable recall store but keeps a recursive summary in context. Scroll (Lin et al., 2026) uses an append-only event log, a budgeted working view and BM25/SQL search. GrepMem (Yang et al., 2026), LCM (Ehrlich and Blackman, 2026), ARC (Dang et al., 2026), Context Bookmarking (Kim et al., 2026) and Folio (Ruan et al., 2026) keep evicted content recoverable by search or pointer. CADOC and TokenPilot show that recoverable offload of *tool outputs* can be cheaper than full cached context. "Context Has a Price" (2026) shows that plain removal of old observations, with no way to recover them, is not cheaper than keeping the full cached context, and in all 33 settings it tested was more expensive. None of them compares, with the same model and with cache costs billed, a bounded window over a lossless log against full context, compaction, a rolling summary, and compaction plus memory, in both conversational memory and long-horizon coding. That comparison is our contribution:

1. **A simple harness** (a pi extension; one SQLite file, FTS5, one read-only SQL tool, a code-written marker in place of evicted turns; no embeddings and no model-written summaries).
2. **Continuous LongMemEval**, in which each haystack is replayed as one long session and the question comes at the end. This makes full context, compaction, rolling summaries and offload directly comparable.
3. **Results in two domains** with cost measured as billed, including cache reads and writes: parity in accuracy with full context, and lower cost, across three models in chat and in long-horizon coding.
4. **A mechanism for when offload saves money and when it does not.** This reconciles the conflicting prior results, and it identifies two failure modes: compaction losing the task, and an offload window smaller than the working set.
5. **The comparison with compaction plus memory**, which answers the obvious objection that a memory system can simply be added to today's agents.

We also set out what else the architecture gives for free (§7): durable cross-session memory, scoped and switchable memory, context assembled per call, and a corpus for later training.

## 2. Related work

**Long context and its limits.** Effective context is shorter than claimed context (RULER), and mid-context facts are used poorly (Lost in the Middle). Accuracy also falls with input length even on simple tasks (NoLiMa; Context Rot, which uses LongMemEval-S prompts). Belcak et al. (2026) argue that frontier agents can work in short contexts with compaction, and that short-context serving is several times cheaper. We take their argument as the starting point.

**Compaction.** Production coding agents summarise near the context limit (Claude Code, Codex via the Responses API, pi). Research improves the summary (ACON, ReSum, CTXAgent) or documents its failures. Compaction drops constraints (Salle et al., 2026), mixes compressor reasoning with facts (Min and Chen, 2026), and disrupts task continuity in the pi harness (Woolford and Suzuki, 2026). Salle et al. note that coding benchmarks are "compaction-friendly" because progress lives on disk. Conversation is the opposite case: the conversation is the only record.

**Raw logs and agentic search.** Hatchery, ReFind, MemoryTax and "Is Grep All You Need?" show that an agent searching an unmodified history with lexical tools matches or beats purpose-built memory on LongMemEval and LoCoMo. Controlled comparisons find no consistent advantage for memory construction over raw-history retrieval (Zhou et al., 2026). Hermes Agent ships SQLite FTS5 over all messages with a session search tool, alongside compaction. These systems use the log as *memory between sessions*. They do not use it as a replacement for the context within one.

**Bounded window with recoverable eviction.**

| Work | What is kept recoverable | How the agent gets it back | Notes |
|---|---|---|---|
| MemGPT | Evicted messages (recall storage) | Search | Also keeps a recursive summary in context |
| Scroll | Evicted content (append-only event log) | BM25 and SQL search | Closest architecture; LongMemEval S and M; compared only against published numbers of other systems, with no full-context, compaction or cost comparison |
| GrepMem | Every message (append-only text log) | Regex grep | Keeps a summary in the live context; RL-trains a 9B model |
| LCM, Folio | Original messages, behind summaries | Pointers or handles | Summary-first designs |
| ARC, Context Bookmarking, CADOC, TokenPilot | Tool observations | Identifier or recovery tool | Tool outputs only |

**Cost.** Two prior results bear directly on whether offload can beat a cached full context:
- **For:** CADOC and TokenPilot show savings for offloading tool outputs at near-equal success.
- **Against:** Context Has a Price finds removal more expensive than doing nothing in all 33 settings it tested, because removal invalidates the prompt cache.

The trade-off between cache rewrites and growth is an economic-order-quantity problem; Cheng (2026) and CADOC derive the optimum. We use their reasoning to derive where we should put the cut point (§3.3).

## 3. Method

### 3.1 The event log

Every message the harness sees goes into one SQLite table: user and assistant messages, tool calls, tool results and compaction summaries. Each row carries the session id, a sequence number, the role, the text and a timestamp. An FTS5 index covers the text. The agent sees a view, `current_events`, and one tool, `sessions_query`. The tool runs a read-only SQL statement, including FTS5 `MATCH` and `snippet()`, and returns rows. Long cells are cut with an explicit notice that tells the agent how to read the rest. Each query returns at most 200 rows, and a result that hits the limit says so, so a broad search cannot put the whole log into the context at once. Its guidance is a short prompt with SQL examples. The examples are deliberately drawn from software work rather than the benchmark's domain. Nothing is written to the log by a model, so the log is a faithful record of what happened.

### 3.2 Offload

The harness watches the size of the context before each model call. When it crosses a high-water mark *H*, the harness cuts it down to a low-water mark *L*.
- **What it keeps:** the first user message, which in coding is the task, any notes the agent has pinned, and the most recent turns.
- **What it drops:** older turns, whole, on turn boundaries.
- **The marker:** a short note written by code, not by a model, takes the dropped turns' place. It gives:
  - the range of sequence numbers moved to memory;
  - an index of the files and commands they touched;
  - in chat, optionally, the user's messages within a budget;
  - a reminder that everything is in the log.

The marker is rebuilt from the start of the history at each cut, so there is one marker, not one per cut, and its size is bounded by the caps below rather than by the length of the session. The log can therefore grow without limit while the context stays between *L* and *H*, apart from the first user message and the agent's pinned notes. Between cuts the context only grows, so the prompt cache stays valid. The cut is the only point where the cached prefix is rewritten.

We use two marker styles:
- **Stub** (chat): old tool results are replaced by one-line stubs before whole turns are dropped.
- **Outline** (coding): dropped turns are summarised by code as one line per step (`read X`, `edited Y`, `ran tests: 3 failed`), capped at 2.5k tokens (the newest steps are kept and older ones are noted as held in memory only), plus a list of changed files, capped at 40 files, that is never dropped.

The tuned coding policy, **olplus**, adds four things to the outline marker:
1. An instruction to work one item at a time: read only what the current change needs, edit, test, then move on.
2. A pinned progress note (`memory_pin`), kept current by the agent.
3. Old command output over 4k characters trimmed to its head and tail.
4. A cut point chosen from cost rather than fixed (§3.3).

### 3.3 When to cut

Cutting deeper saves on cache reads for every later call, but each cut rewrites the cache and forces some re-reading. With cache-read price *r*, cache-write price *w*, context growth *g* tokens per call, a pinned prefix *P* and *R* tokens re-fetched after a cut, the cut depth that minimises cost per call is

D* = √(2 (w/r) g (L − P + R)).

This is the economic-order-quantity result that Cheng (2026) and CADOC (Prop. 1) derive for related problems. Cutting pays only once the full context would average more than *L + D\**. olplus estimates *g* and *R* online and sets its cut point from this formula after each cut. Its observed cut points were 50–86k tokens.

### 3.4 Baselines

All arms use the same model, harness (pi) and tools, apart from the memory tool where noted.
- **Full context:** no limit.
- **Compaction:** pi's default compaction at the same budget as offload. It summarises the older part with a structured prompt and keeps the most recent turns.
- **Rolling summary (roll32), chat only:** a fact-preserving summary, rewritten every 20k tokens with a prompt designed for conversational QA.
- **Compaction plus memory:** pi's compaction, plus the same log, the same `sessions_query` tool and the same guidance, with a prompt saying that everything compacted away is in memory. This is the "add a memory system to today's agent" alternative.
  - **Coding, fair version (compact64mem):** compaction at 64k keeping 32k (olplus's budget), the work-item instruction, and the task message re-inserted verbatim after every summary, as Belcak et al.'s harness does. Pi's compaction otherwise summarises the task away with everything else (§5.3).
- **Retrieval only (sql3), chat only:** the question is asked in a fresh session with no history in context, and the agent searches the log. This is an upper-bound reference for pure retrieval, not a live agent.

## 4. Experimental setup

**Continuous LongMemEval.**
- **Replay:** each LongMemEval history (the cleaned September 2025 release) is replayed as one session, one user message at a time, with the date in front of each. The assistant's original replies are kept.
- **Question:** asked at the end.
- **Evidence:** we record where it sits, which gives the share of evidence still inside the window.
- **Leak check:** session ids in the log are replaced with opaque hashes so that they cannot reveal which sessions hold evidence.

| Split | Questions | Role |
|---|---|---|
| S, multi-session and knowledge-update | 211 | Development set |
| S, preference | 30 | Developing the recall cue (§5.1) |
| M, all types (histories of about 1.5M tokens) | 500 | Held out; each configuration run once or twice |

Answers are judged by GPT-4o, the judge that the LongMemEval benchmark specifies, using its official prompt for each question type. We run the judge as the grader does: snapshot `gpt-4o-2024-08-06`, temperature 0, binary yes/no verdicts.

**SWE-EVO** (long-horizon coding).
- **Task:** each instance asks the agent to implement a whole release of a Python project (conan, dask, dvc, pydantic) from its release notes, starting at the previous release.
- **Score:** the number of the release's FAIL_TO_PASS tests that pass, since few releases are solved completely.
- **Releases:** we use the 26 releases whose reference patch passes in our environment (914 tests in all).
- **Containers:** git history is pruned to the starting commit and there is no network. An earlier attempt with the full history was contaminated, because agents diffed against the future tag, and we discarded it.
- **Time limit:** 60 minutes per release.
- **Grading clashes:** two releases needed regrading, because the agent's edits touched files the hidden test patch also changes (`.github/` workflows; a requirements file the test patch renames). We regrade every arm the same way with those files removed.

**Models.**
- **Main model:** GPT-6 Luna, high thinking, via OpenRouter, for everything.
- **Chat only:** GPT-6.2 Sol (a larger model of the same family) and Claude Haiku 5.5 (a second family). The rolling-summary arm's summaries are written by Luna in all cases, so that only the answering model changes.

**Cost** is the provider's billed cost, including cache reads (0.1× input for Luna) and cache writes (1.25×). Compaction's own summarisation calls are included.

**Statistics.**
- **Chat:** exact McNemar tests on paired questions. Repeat runs of the same arm put the noise floor at about 10% of questions flipping between runs, so single-run differences below about 14 of 500 questions are noise.
- **Coding:** Wilcoxon signed-rank tests over releases. Scores are counts of passing tests, which are heavy-tailed (§5.2).

## 5. Results

### 5.1 Conversational memory

**Table 1.** Continuous LongMemEval-S dev (211 questions), GPT-6 Luna.

| Arm | Runs | Score per run | Mean acc. | Cost / run | Median answer time |
|---|---|---|---|---|---|
| Full context | 1 | 187 | 88.6% | $2.87 | 4.4 s |
| pi compaction, 32k | 1 | 62 | 29.4% | $2.99 | 17.5 s |
| Rolling summary, 32k | 1 | 186 | 88.2% | $6.73 | 3.7 s |
| Compaction plus memory, 32k | 1 | 191 | 90.5% | $3.24 | 18.2 s |
| **Offload 16k** | 2 | 187, 182 | 87.4% | $0.47 | 7.9 s |
| **Offload 32k** | 2 | 190, 184 | 88.6% | $0.66 | 8.6 s |
| **Offload 64k** | 2 | 183, 184 | 87.0% | $1.10 | 8.7 s |
| Offload, near-zero window (cut to 1k at question time) | 2 | 185, 183 | 87.2% | $0.29 | 8.0 s |

**Offload matches full context.**
- Offload at 32k scores the same as full context (McNemar p 0.55–0.66) at 23% of its cost.
- Window size from 16k to 64k makes no measurable difference. Only 4–23% of the evidence is still inside the window when the question arrives, so offload's answers come mostly from search.
- Cutting the window to about 1k tokens at question time, so that every fact must be retrieved, costs nothing in accuracy (p 0.19–1.0) and halves the cost again.

**Default compaction fails, and how.** pi's compaction keeps a roughly 2k-character coding-style summary of a 115k-token history and loses the user's facts. A summary designed for the task (roll32) recovers full-context accuracy, but costs ten times as much as offload, because it rewrites the summary every 20k tokens.

**Compaction plus memory matches, at a price.** Adding the log and the search tool to pi's compaction recovers accuracy: 90.5%, not significantly different from offload (p 0.19–1.0) or full context (p 0.48). It costs about five times as much as offload. Each compaction is a summarisation call over the window, and it rewrites the cached prefix. Its answers also take twice as long as offload's. The replay adds history without model calls, so the single compaction (of about 126k tokens) runs when the question arrives.

**Table 2.** Other models, S dev (211).

| Model | Arm | Score per run | Cost / run |
|---|---|---|---|
| GPT-6.2 Sol | Full context | 190 | $57.25 |
| | Rolling summary | 180 | $16.16 |
| | Offload 32k | 195, 194 | $12.22 |
| Claude Haiku 5.5 | Full context | 194 | $22.70 |
| | Rolling summary | 184 | $7.05 |
| | Offload 32k | 190, 191 | $1.04 |

**The result holds across models.**
- **Sol:** offload is within noise of full context (p 0.13–0.29) and beats the rolling summary (15–16 questions won against 1, p ≤ 0.001). With a stronger answering model, the summary becomes the bottleneck: it loses multi-session facts that search recovers.
- **Haiku:** offload is within noise of full context (p 0.50–0.68) at 1/22 of the cost. Haiku bills input above 100k tokens at a higher rate, so every full-context call lands in the expensive tier.

**Held out, LongMemEval-M (500 questions, about 1.5M tokens per history).** No window holds these histories, so we compare against the retrieval-only agent.
- **Luna:** offload with the recall cue scores 415 and 416, against 421 and 418 for retrieval only (p 0.48–0.90).
- **Sol:** offload scores 457 against 459 (p 0.82).

Offload costs about twice as much as retrieval only, which carries no conversation in context.

**The remaining failure: not searching.** On preference questions ("recommend a show for me"), the dependence on past details is implicit. With no cue, the agent skipped search on about 72% of them and answered from general knowledge, scoring 12 of 30 on S. A one-paragraph recall cue in the marker raises this to 20.5 of 30. On M, preference still trails retrieval only, at 13.5 against 18.5 of 30. Scroll and "Know It, Act on It" report the same gap. We present the cue as a mitigation, not a solution.

### 5.2 Long-horizon coding

**Table 3.** SWE-EVO, 26 releases, 914 FAIL_TO_PASS tests, GPT-6 Luna. Round 2 repeats full context and olplus with new run ids.

| Arm | Tests passed (round 1 / 2) | Cost (round 1 / 2) | Model calls (round 1) | Timeouts |
|---|---|---|---|---|
| Full context | 405 / 338 | $2.87 / $3.04 | 2,157 | 0 |
| **Offload, olplus** | 420 / 102 | **$2.14 / $2.46** | 2,752 | 0 |
| Offload, naive (32k, stubs) | 391 | $5.00 | 7,243 | 3 |
| pi compaction, 32k | 293 | $1.47 | 1,799 | 0 |
| Compaction plus memory, 32k | 294 | $6.35 | 5,405 | 4 |
| Compaction plus memory, 64k, task kept | 324 | $3.69 | 3,681 | 1 |

**Scores are dominated by a few all-or-nothing releases.** On some releases a single missing helper function decides whether a whole test file can be imported:
- **dask 2023.6.1:** if `shorten_traceback` is missing, all 76 of `test_utils.py`'s target tests fail.
- **pydantic 2.7.1:** olplus's round-2 patch missed two files and passed 6 of 234 tests, against 232 in round 1.
- **dask 2022.10.0:** full context and olplus scored 0 and 27 in round 1, and 30 and 18 in round 2.

So the same arm can move by more than 300 tests between rounds. With one or two runs per arm, score differences between full context, olplus and fair compaction plus memory are within noise. Outside those releases, the arms agree almost exactly release by release. We claim parity, not superiority.

**Cost.** olplus costs less than full context in both rounds: 25% less in round 1 and 19% less in round 2. Per release, with both rounds pooled, olplus is cheaper on 17 of 26 releases (Wilcoxon p = 0.042). Round 1 alone is significant (p = 0.027); round 2 alone is not (p = 0.16). olplus makes more model calls than full context, 1.28× as many in round 1. Each call is much cheaper: it reads 123M cached tokens in total against full context's 208M.

**The saving does not depend on one price sheet.** Table 4 reprices every run from its recorded token counts. Base prices stay fixed; only the cache multipliers change.

**Table 4.** Cost of olplus relative to full context under different cache-pricing structures (SWE-EVO, 26 releases).

| Pricing structure | Cache read | Cache write | olplus / full, round 1 | round 2 | Pooled per-release p |
|---|---|---|---|---|---|
| As billed | 0.1× | 1.25× | 0.75 | 0.81 | 0.042 |
| Long-lived cache | 0.1× | 2× | 0.80 | 0.86 | 0.042 |
| No write premium | 0.1× | 1× | 0.73 | 0.79 | 0.042 |
| Shallow discount | 0.5× | 1× | 0.63 | 0.69 | 0.027 |
| No caching | 1× | 1× | 0.61 | 0.67 | 0.031 |

The weaker the cache discount, the larger the saving. Expensive cache writes narrow it, because offload writes more (4.4M cache-write tokens against 3.1M), but they do not reverse it.

**Naive offload costs more, which agrees with Context Has a Price.** Our first offload policy cut at 32k, down to 16k, with stub markers. It matched full context's score but cost 1.7× as much. We traced the cost to three effects:
1. **Volume.** It made 3.4× as many model calls, nearly all re-reading files the cut had removed: 6,717 file views against 1,201.
2. **Cache rewrites.** Each cut rewrites the cache past the cut point: 19.2M cache-write tokens against 3.1M.
3. **A floor below the working set.** Replaying the cuts on the recorded runs, the remaining stubs and short old messages filled about 70% of the 16k floor, leaving about 3k tokens of recent work.

At 8k the same failure becomes a thrash. On one SWE-bench task the agent re-read the same three regions of a file for 1,442 tool calls and timed out. olplus fixes these effects in turn:
- the outline marker frees the floor;
- the 64k/32k budget fits the working set;
- the work-item instruction stops the agent surveying the whole codebase before editing;
- the cost-based trigger cuts only when cutting pays.

Each cost us one experiment, and we did one round of such changes. We expect further gains: from cut points chosen with the working set in mind, from cheaper re-reads, and from marker content.

**Time.** olplus is not slower. Pooled over both rounds, it was faster on 15 of 26 releases and slower on 11 (p = 0.33, median time ratio 0.99). Median times were 4.9 and 7.2 minutes against 6.4 and 6.6 for full context.

### 5.3 Compaction plus memory, and compaction losing the task

pi's compaction summarises the first user message along with everything else. In SWE-EVO that message is the release notes, the task itself.
- **Big releases:** on four of the six largest, the compacted agent lost the task. It stopped with no patch, said the summary no longer held the release notes, or answered one release item as if it were a question.
- **Totals:** compaction scored 1 test on the six largest releases (507 tests), against 147 and 48 for full context in the two rounds.

The two compaction-plus-memory arms separate two problems:
- **At 32k (keeping 16k), with memory:** the agent recovered the task from the log, but compaction then happened every 13 or so tool calls, 110–150 times a release. It kept re-reading what it had lost, scored 28 on the six largest releases, and timed out on four. Memory fixes forgetting the task, but not a window below the working set.
- **At 64k, with the task re-inserted after every summary:** the loop disappears (3–41 compactions per release) and the score returns to the noise band, at 324 in all. Cost is 1.7× that of olplus, and olplus is cheaper per release in round 1 (20 of 26, p < 0.001; not significant against olplus round 2). The difference comes from the summarisation calls (1.34M output tokens against 0.73M) and the cache rewrites after each compaction (11.6M cache-write tokens against 4.4M).

Re-inserting the task is necessary; without it, compaction on long specifications fails outright. Belcak et al.'s harness does this, and pi's does not. Once that is fixed, the remaining difference between compaction plus memory and offload is cost.

### 5.4 Short coding tasks

On 30 hard SWE-bench Verified tasks, full context, offload at 32k and compaction at 32k solved 15, 13 and 16 (no pairwise difference significant). Their costs were similar. The median context was about 15k tokens and offload never cut, so these tasks put no pressure on the context. Short-task coding benchmarks cannot tell context policies apart, which matches CompactionBench's finding that frontier coding benchmarks rarely trigger compaction.

## 6. Why offload is cheap, and when it is not

Offload replaces a large cached context with a small one and a few searches. Per model call, olplus cost about half as much as full context in coding. In chat, cache economics favour it even more strongly. The benchmark charges full context one cache write per question. A live agent spreads that write over many turns, but must still read the whole cached transcript at every turn. Rebuilding a *C*-token view from scratch costs *C* × the input price. Reading a perfectly cached *T*-token transcript costs *T* × the cache-read price. At a tenth-price cache read, assembling the view fresh every call wins once *T* > 10*C*, for example a 200k transcript against a 20k view. This holds with no cache hits at all.

Offload loses when cuts are frequent and the agent must re-read what was cut. That is the setting Context Has a Price measured: observation removal with no retrieval, in agents that need what was removed. The policy that wins (a) cuts rarely and deeply, at a point set by the rent-or-buy trade-off, (b) keeps the working set above the floor, and (c) tells the agent how to work so that cuts cost it little. These conditions reconcile the conflicting results in the literature. They also mark where Belcak et al.'s proposal needs care: a short window is cheap only while the agent's working set fits inside it.

## 7. What else the architecture gives

Moving state out of the transcript into a durable, queryable log changes what an agent can do with it. We tested three consequences and list the others as untested design options.

**Tested here.**
- **Context assembled per call.** Cutting the window to about 1k tokens at question time, so that the agent builds its context from search, kept accuracy (§5.1) and cost $0.29 per run against $0.66. The transcript is not needed as the carrier of state. This was tested only on question answering, where the question names what to look for and the answer is a fact in the log. We did not test it on coding. There the agent's working state (the files it is editing, what it has tried, what is still failing) must stay in view between steps, and §5.2 shows that a window below the working set fails. We expect a near-zero window to fail on coding tasks too.
- **Several workstreams in one store.** We put a second, unrelated question's history in the same log under its own session id. Accuracy was unchanged, with search scoped to the agent's own stream (183) or unscoped (183 and 185), against 190 and 184 for offload alone. Stronger tests need streams on overlapping topics.
- **Parallel stateless readers.** We gave the agent a map tool. Each matching conversation is read in full by its own model call, and only the extracts come back. Accuracy fell (170 and 174) and cost rose 2.6×. The loss was in multi-session questions, where workers with a narrow brief dropped facts the main agent would have connected. Handing reading to stateless workers brings back the handoff loss of subagents. Parallel calls should return raw evidence (sequence numbers and quotes), not conclusions.

**Enabled but untested.**
- **Durable memory across sessions.** Every session of a coding agent on a repository can write to the same log. A later session can ask what was tried, what failed and why, with full fidelity and no extra machinery. Sizes are modest: our 26 SWE-EVO logs total 18 MB, and a heavy user might accumulate 10–20 GB a year. SQLite handles that, with sharding by project or time if needed.
- **Switchable and scoped memory.** Which memory an agent sees is a `WHERE` clause: a project, a time range, a user, or a curated subset. Memory can be swapped, shared read-only or withheld without touching the model or the prompt.
- **Shared memory for subagents.** A subagent can read the parent's log directly instead of receiving a lossy brief, and its own work lands in the same log for the parent to read.
- **Switching model mid-task, and branching.** The state is in the log, not in a provider's cache, so a task can move to a different model or branch from any sequence number.
- **Provenance and deletion.** Every fact the agent uses has a row and a timestamp. Deleting a user's data is a `DELETE`, which is hard to do with knowledge folded into summaries or weights.
- **Data for training.** The log is a complete, structured record of trajectories, including searches and what they found. It is a natural source for fine-tuning, including teaching models *when* to search, which is the failure in §5.1.
- **Short-context models.** If, as Belcak et al. argue, models can be trained and served with short contexts, they need a harness like this one to work on long tasks.

## 8. Limitations

- **One model in coding.** Coding results use GPT-6 Luna only. Chat results use three models from two families.
- **Few runs.** Coding arms have one or two runs. Scores are noisy enough that we claim only parity on accuracy. The cost saving is significant per release when both rounds are pooled, but not in round 2 alone.
- **Development and test sets.** The chat development set (S) was also where the policies were tuned; M is held out. The coding policy was tuned on the six largest SWE-EVO releases and tested on the other twenty: olplus 293 against full context 258 in round 1, and 53 against 290 in round 2, the latter decided by one release.
- **Static replay.** Continuous LongMemEval replays a fixed history and asks at the end. A live agent interleaves questions and work.
- **Pricing.** Cost depends on pricing. We report sensitivity, but all runs use one provider's tokeniser and caching behaviour.
- **Lexical search.** FTS5 is lexical, and fails when question and evidence share no words (NoLiMa's setting). We did not test semantic search.
- **Errors.** Runaway replies (a model emitting whitespace until timeout) count as failures; there were 0–10 per run.

## 9. Conclusion

A bounded window over a lossless, searchable log is a practical way to build the short-context agent that Belcak et al. propose. In conversational memory it matches full context and careful summaries at a fraction of the cost, across three models. In long-horizon coding a tuned policy matches full context and costs about a fifth less, after one round of optimisation. The alternative of keeping compaction and adding memory reaches the same accuracy but pays for its summaries. Compaction that discards the task fails outright. The log is also a durable memory, a shared workspace and a training record, and these come at no extra cost.

## Appendices (to write)

- A. Prompts: SQL guide, offload system prompts (chat, olplus), marker templates, recall cue, roll32 summary prompt, compaction-plus-memory prompts.
- B. Per-type chat tables; per-release SWE-EVO table for every arm and round.
- C. Cost: token breakdowns and the repricing tables (`paper/cost-analysis.md`).
- D. Reproduction: commands, repository commit, grader fixes (stale reports, patch clashes).

## References (to complete)

Belcak et al. 2026 (arXiv:2611.05306); Kumar, "The bitter lesson for agent memory" (Hatchery, 2026); Packer et al. 2023 (MemGPT, arXiv:2310.08560); Lin et al. 2026 (Scroll, arXiv:2608.21690); Yang et al. 2026 (GrepMem, arXiv:2611.25123); Ehrlich and Blackman 2026 (LCM, arXiv:2605.04050); Kim et al. 2026 (Context Bookmarking, arXiv:2612.12493); Dang et al. 2026 (ARC, arXiv:2607.25066); Ruan et al. 2026 (Folio, arXiv:2611.16627); CADOC (arXiv:2609.37012); TokenPilot (arXiv:2606.17016); Context Has a Price (arXiv:2611.22238); Cheng 2026, "Context is inventory" (Zenodo); Wu et al. 2025 (LongMemEval, ICLR); SWE-EVO; Liu et al. 2023 (Lost in the Middle); Hsieh et al. 2024 (RULER); Modarressi et al. 2025 (NoLiMa); Hong et al. 2025 (Context Rot); Salle et al. 2026 (arXiv:2610.31778); Min and Chen 2026 (arXiv:2610.20927); Woolford and Suzuki 2026 (arXiv:2611.38421); Zhou et al. 2026 (arXiv:2610.24671); MemoryTax (arXiv:2610.29823); ReFind (arXiv:2608.12888); Sen et al. 2026 (arXiv:2605.15184); Feng et al. 2026 (arXiv:2607.29433); CompactionBench (Microsoft, 2026); Hermes Agent documentation.
