# Context as a view over a lossless log: Keeping context small and bounded by offloading to a memory database matches full context at lower cost

*James Ellis-Jones (ORCID [0009-0000-5083-6971](https://orcid.org/0009-0000-5083-6971)) · December 2026*

*Preprint. DOI: [10.5281/zenodo.25240664](https://doi.org/10.5281/zenodo.25240664)*

## Abstract

Belcak et al. (2026) argue that frontier agents do not need long context: with frequent compaction they lose little accuracy, and short contexts are far cheaper to serve. They add that compaction's remaining losses could be removed by "a harness that keeps a record of every message … and makes it readily accessible to the agent by the means of a selective reading tool", but they do not build one. We build it and test it. Our harness keeps a bounded window of the 16–64k most recent tokens. Every older turn is moved, verbatim, into an append-only SQLite log with an FTS5 full-text index, which the agent queries with read-only SQL. Nothing is summarised away and no embeddings are used. The design follows the Hatchery argument that agent memory should be a raw log searched at query time (Kumar, 2026); here the same log also *is* the context beyond the window.

We evaluate it in two settings. In long-term conversational memory (a continuous-session version of LongMemEval, three models from two families), offload matches full context within run-to-run noise at 1/22 to 1/4 of the cost. It matches a fact-preserving rolling summary at a tenth of the cost and beats a coding agent's default compaction by about 60 points. On histories too long for any window (LongMemEval-M, about 1.5M tokens) it matches a pure-retrieval agent. In long-horizon coding (SWE-EVO: implement a whole software release from its release notes, 26 releases), a tuned offload policy scores within noise of full context and costs 19–25% less (paired per-release test over two rounds, p = 0.04). The saving holds under every cache-pricing structure we tried. A naive policy costs 1.7 times as much as full context, and we explain why: re-reads after each cut, cache rewrites and a window below the agent's working set. In both settings we compare against the obvious alternative, keeping compaction and adding a memory system over the same log. It reaches the same accuracy but costs about five times as much in chat and 1.7 times as much in coding. Finally, because the log is shared, durable and queryable, the same design gives cross-session memory, scoped workstreams and per-call context assembly at no extra cost. We test three of these directly.

![Figure 1: Extending context compared with capped context plus a SQL log.](figures/offload.svg)

*Figure 1. With an extending context, every call carries the whole history, so the cost of a call grows with each turn. With a capped context, only the most recent turns stay in the window, verbatim. Older turns are offloaded, unchanged, to an append-only SQLite log with a full-text (FTS5) index. The agent queries the log with read-only SQL when it needs them. The cost of a call stays bounded, and nothing is lost.*

## 1. Introduction

Agents that run for a long time outgrow their context window. Today's standard answer is *compaction*: when the context nears its limit, the model summarises the history and continues from the summary. Compaction is lossy, and it is open-loop: the summariser must guess what later turns will need. Coding agents use structured summaries ("goal, progress, next steps") that are reasonable for code, where progress lives on disk, but drop the details a conversation is made of. The alternative, ever longer windows, degrades accuracy with length (Liu et al., 2024; Hsieh et al., 2024; Hong et al., 2025) and costs more per token to serve.

Belcak et al. (2026) recently made the strongest case yet that long context is unnecessary. Across eleven long-horizon and long-input benchmarks, frontier models with frequent compaction rarely lose more than two points. Serving at 16k rather than 256k cuts cost per generated token by 3.6–7×. They suggest that context windows could "shrink drastically". They also note where compaction still fails, when a detail it discarded is needed later, and they name the fix: keep a record of every message and give the agent a selective reading tool. Their paper did not test this.

This paper builds and evaluates that strategy as a harness. The idea comes from a different line of work. The Hatchery "bitter lesson for agent memory" (Kumar, 2026) argues that memory systems which compress at write time must guess future queries. They should instead keep an immutable raw event log and let the agent search it with SQL and full-text queries at read time. We extend that argument from long-term memory to the context itself. The window becomes a cache over the log. Turns leave the window but not the log, and the agent pulls them back when it needs them.

Prior work has proposed parts of this design. MemGPT (Packer et al., 2023) evicts messages to a searchable recall store but keeps a recursive summary in context. Scroll (Lin et al., 2026) uses an append-only event log, a budgeted working view and BM25/SQL search. GrepMem (Yang et al., 2026), LCM (Ehrlich and Blackman, 2026), ARC (Dang et al., 2026), Context Bookmarking (Kim et al., 2026) and Folio (Ruan et al., 2026) keep evicted content recoverable by search or pointer. CADOC (Yao et al., 2026) and TokenPilot (Xu et al., 2026) show that recoverable offload of *tool outputs* can be cheaper than full cached context. "Context Has a Price" (Yang et al., 2026) shows that plain removal of old observations, with no way to recover them, is not cheaper than keeping the full cached context, and in all 33 settings it tested was more expensive. None of them compares, with the same model and with cache costs billed, a bounded window over a lossless log against full context, compaction, a rolling summary, and compaction plus memory, in both conversational memory and long-horizon coding. That comparison is our contribution:

1. **A simple harness** (a pi extension; one SQLite file, FTS5, one read-only SQL tool, a code-written marker in place of evicted turns; no embeddings and no model-written summaries).
2. **Continuous LongMemEval**, in which each haystack is replayed as one long session and the question comes at the end. This makes full context, compaction, rolling summaries and offload directly comparable.
3. **Results in two domains** with cost measured as billed, including cache reads and writes: parity in accuracy with full context, and lower cost, across three models in chat and in long-horizon coding.
4. **A mechanism for when offload saves money and when it does not.** This reconciles the conflicting prior results, and it identifies two failure modes: compaction losing the task, and an offload window smaller than the working set.
5. **The comparison with compaction plus memory**, which answers the obvious objection that a memory system can simply be added to today's agents.

We also set out what else the architecture gives for free (§7): durable cross-session memory, scoped and switchable memory, context assembled per call, and a corpus for later training.

## 2. Related work

**Long context and its limits.** Effective context is shorter than claimed context (RULER; Hsieh et al., 2024), and mid-context facts are used poorly (Lost in the Middle; Liu et al., 2024). Accuracy also falls with input length even on simple tasks (NoLiMa, Modarressi et al., 2025; Context Rot, Hong et al., 2025, which uses LongMemEval-S prompts). Belcak et al. (2026) argue that frontier agents can work in short contexts with compaction, and that short-context serving is several times cheaper. We take their argument as the starting point.

**Compaction.** Production coding agents summarise near the context limit (Claude Code; Codex via the OpenAI Responses API; pi). Research improves the summary (ACON, Kang et al., 2025; ReSum, Wu et al., 2025; CTXAgent, Busch et al., 2026) or documents its failures. Compaction drops constraints (Salle et al., 2026), mixes compressor reasoning with facts (Min and Chen, 2026), and disrupts task continuity in the pi harness (Woolford and Suzuki, 2026). Salle et al. note that coding benchmarks are "compaction-friendly" because progress lives on disk. Conversation is the opposite case: the conversation is the only record.

**Raw logs and agentic search.** Hatchery (Kumar, 2026), ReFind (Li et al., 2026), MemoryTax (Peng, 2026) and "Is Grep All You Need?" (Sen et al., 2026) show that an agent searching an unmodified history with lexical tools matches or beats purpose-built memory on LongMemEval and LoCoMo. Controlled comparisons find no consistent advantage for memory construction over raw-history retrieval (Zhou et al., 2026). Hermes Agent ships SQLite FTS5 over all messages with a session search tool, alongside compaction. These systems use the log as *memory between sessions*. They do not use it as a replacement for the context within one.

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

The trade-off between cache rewrites and growth is an economic-order-quantity problem; Cheng (2026) and CADOC derive the optimum. We use their reasoning to set the cut point (§3.3).

## 3. Method

### 3.1 The event log

Every message the harness sees goes into one SQLite table: user and assistant messages, tool calls, tool results and compaction summaries. Each row carries the session id, a sequence number, the role, the text and a timestamp. An FTS5 index (Porter stemming) covers the text. The agent sees a view, `current_events`, and one tool, `sessions_query`. The tool runs a read-only SQL statement, including FTS5 `MATCH` and `snippet()`, and returns rows. Long cells are cut with an explicit notice that tells the agent how to read the rest. Each query returns at most 200 rows, and a result that hits the limit says so, so a broad search cannot put the whole log into the context at once. Its guidance is a short prompt with SQL examples (Appendix A.1). The examples are deliberately drawn from software work rather than the benchmark's domain. Nothing is written to the log by a model, so the log is a faithful record of what happened.

### 3.2 Offload

The harness watches the size of the context before each model call. When it crosses a high-water mark *H*, the harness cuts it down to a low-water mark *L*.
- **What it keeps:** the first user message, which in coding is the task, any notes the agent has pinned, and the most recent turns.
- **What it drops:** older turns, whole, on turn boundaries. A tool call is never separated from its result.
- **The marker:** a short note written by code, not by a model, takes the dropped turns' place (Appendix A.3). It gives:
  - the range of sequence numbers moved to memory;
  - an index of the files and commands they touched;
  - in chat, optionally, the user's messages within a budget;
  - a reminder that everything is in the log.

The marker is rebuilt from the start of the history at each cut, so there is one marker, not one per cut, and its size is bounded by the caps below rather than by the length of the session. The log can therefore grow without limit while the context stays between *L* and *H*, apart from the first user message and the agent's pinned notes. Between cuts the context only grows, so the prompt cache stays valid. The cut is the only point where the cached prefix is rewritten.

We use two marker styles:
- **Stub** (chat): old tool results are replaced by one-line stubs before whole turns are dropped.
- **Outline** (coding): dropped turns are summarised by code as one line per step (`read X`, `edited Y`, `ran tests: 3 failed`), capped at 1.5k tokens (the newest steps are kept and older ones are noted as held in memory only), plus a list of changed files, capped at 40 files, that is never dropped.

The tuned coding policy, **olplus**, adds four things to the outline marker:
1. An instruction to work one item at a time: read only what the current change needs, edit, test, then move on (Appendix A.5).
2. A pinned progress note (`memory_pin`), kept current by the agent.
3. Old command output over 4k characters trimmed to its head and tail.
4. A cut point chosen from cost rather than fixed (§3.3).

### 3.3 When to cut

Cutting deeper saves on cache reads for every later call, but each cut rewrites the cache and forces some re-reading. Let *r* be the cache-read price and *w* the cache-write price. Let *P* be the pinned prefix that a cut never changes (the task and the marker), and *g* the context's growth in tokens per model call, counting the tokens the agent re-fetches after a cut. Each cut rewrites the *L − P* tokens after the prefix; between cuts, every call reads the growing context. The cut depth that minimises the cost per call is

D* = √(2 (w/r) g (L − P)).

This is the economic-order-quantity result that Cheng (2026) and CADOC (Prop. 1) derive for related problems. Cutting pays only once the full context would average more than *L + D\**. olplus measures *g* after each cut, from the growth since the previous one, and sets its next cut point at *L + D\**, clamped to [1.25 *L*, 128k]. With *w/r* = 12.5 (the billed prices) its observed cut points were 50–86k tokens.

### 3.4 Baselines

All arms use the same model, harness (pi 1.8.0) and tools, apart from the memory tool where noted. Appendix D.1 lists every arm's settings.
- **Full context:** no limit.
- **Compaction:** pi's default compaction at the same budget as offload. It summarises the older part with a structured prompt and keeps the most recent turns.
- **Rolling summary (roll32), chat only:** a fact-preserving summary, rewritten every 20k tokens with a prompt designed for conversational QA (Appendix A.6).
- **Compaction plus memory:** pi's compaction, plus the same log, the same `sessions_query` tool and the same guidance, with a prompt saying that everything compacted away is in memory (Appendix A.7). This is the "add a memory system to today's agent" alternative.
  - **Coding, fair version (compact64mem):** compaction at 64k keeping 32k (olplus's budget), the work-item instruction, and the task message re-inserted verbatim after every summary, as Belcak et al.'s harness does. Pi's compaction otherwise summarises the task away with everything else (§5.3).
- **Retrieval only (sql3), chat only:** the question is asked in a fresh session with no history in context, and the agent searches the log. This is an upper-bound reference for pure retrieval, not a live agent.

## 4. Experimental setup

**Continuous LongMemEval.**
- **Replay:** each LongMemEval history (Wu et al., 2025; the cleaned September 2025 release) is replayed as one session, one user message at a time, with the date in front of each. The assistant's original replies are kept.
- **Question:** asked at the end.
- **Evidence:** we record where it sits, which gives the share of evidence still inside the window.
- **Leak check:** session ids in the log are replaced with opaque hashes so that they cannot reveal which sessions hold evidence.

| Split | Questions | Role |
|---|---|---|
| S, multi-session and knowledge-update | 211 | Development set |
| S, preference | 30 | Developing the recall cue (§5.1) |
| M, all types (histories of about 1.5M tokens) | 500 | Held out; each configuration run once or twice |

Answers are judged by GPT-4o, the judge that the LongMemEval benchmark specifies, using its official prompt for each question type. We run the judge as the grader does: snapshot `gpt-4o-2024-08-06`, temperature 0, binary yes/no verdicts.

**SWE-EVO** (Le et al., 2025; long-horizon coding).
- **Task:** each instance asks the agent to implement a whole release of a Python project (conan, dask, dvc, pydantic) from its release notes, starting at the previous release (prompt in Appendix A.8).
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
- **Coding:** two-sided Wilcoxon signed-rank tests over releases (normal approximation with tie correction). Scores are counts of passing tests, which are heavy-tailed (§5.2).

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

Offload costs about twice as much as retrieval only, which carries no conversation in context. Per-type results are in Appendix B.1.

**The remaining failure: not searching.** On preference questions ("recommend a show for me"), the dependence on past details is implicit. With no cue, the agent skipped search on about 72% of them and answered from general knowledge, scoring 12 of 30 on S. A one-paragraph recall cue in the marker (Appendix A.4) raises this to 20.5 of 30. On M, preference still trails retrieval only, at 13.5 against 18.5 of 30. Scroll (Lin et al., 2026) and Feng et al. (2026) report the same gap. We present the cue as a mitigation, not a solution.

### 5.2 Long-horizon coding

**Table 3.** SWE-EVO, 26 releases, 914 FAIL_TO_PASS tests, GPT-6 Luna. Round 2 repeats full context and olplus with new run ids. Per-release results are in Appendix B.2.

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

On 30 hard SWE-bench Verified tasks, full context, offload at 32k and compaction at 32k solved 15, 13 and 16 (no pairwise difference significant). Their costs were similar. The median context was about 15k tokens and offload never cut, so these tasks put no pressure on the context. Short-task coding benchmarks cannot tell context policies apart. Production use has the same skew: in 13.5M GitHub Copilot agentic coding sessions, only 7.8% triggered compaction, but those sessions accounted for 44.2% of all tokens (Liu et al., 2026). CompactionBench was built for this reason, to exercise repeated compaction in persistent multi-turn coding sessions.

## 6. Why offload is cheap, and when it is not

Offload replaces a large cached context with a small one and a few searches. Per model call, olplus cost about half as much as full context in coding. In chat, cache economics favour it even more strongly. The benchmark charges full context one cache write per question. A live agent spreads that write over many turns, but must still read the whole cached transcript at every turn. Rebuilding a *C*-token view from scratch costs *C* × the input price. Reading a perfectly cached *T*-token transcript costs *T* × the cache-read price. At a tenth-price cache read, assembling the view fresh every call wins once *T* > 10*C*, for example a 200k transcript against a 20k view. This holds with no cache hits at all.

Offload loses when cuts are frequent and the agent must re-read what was cut. That is the setting Context Has a Price measured: observation removal with no retrieval, in agents that need what was removed. The policy that wins (a) cuts rarely and deeply, at a point set by the rent-or-buy trade-off, (b) keeps the working set above the floor, and (c) tells the agent how to work so that cuts cost it little. These conditions reconcile the conflicting results in the literature. They also mark where Belcak et al.'s proposal needs care: a short window is cheap only while the agent's working set fits inside it.

## 7. What else the architecture gives

Moving state out of the transcript into a durable, queryable log changes what an agent can do with it. We tested three consequences and list the others as untested design options.

**Tested here.**
- **Context assembled per call.** Cutting the window to about 1k tokens at question time, so that the agent builds its context from search, kept accuracy (§5.1) and cost $0.29 per run against $0.66. The transcript is not needed as the carrier of state. This was tested only on question answering, where the question names what to look for and the answer is a fact in the log. We did not test it on coding. There the agent's working state (the files it is editing, what it has tried, what is still failing) must stay in view between steps, and §5.2 shows that a window below the working set fails. We expect a near-zero window to fail on coding tasks too.
- **Several workstreams in one store.** We put a second, unrelated question's history in the same log under its own session id. Accuracy was unchanged, with search scoped to the agent's own stream (183) or unscoped (183 and 185), against 190 and 184 for offload alone. Stronger tests need streams on overlapping topics.
- **Parallel stateless readers.** We gave the agent a map tool. Each matching conversation is read in full by its own model call, and only the extracts come back (Appendix A.9). Accuracy fell (170 and 174) and cost rose 2.6×. The loss was in multi-session questions, where workers with a narrow brief dropped facts the main agent would have connected. Handing reading to stateless workers brings back the handoff loss of subagents. Parallel calls should return raw evidence (sequence numbers and quotes), not conclusions.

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
- **Development and test sets.** The chat development set (S) was also where the policies were tuned; M is held out. The coding policy was tuned on the six largest SWE-EVO releases and tested on the other twenty: olplus 293 against full context 258 in round 1, and 53 against 290 in round 2, the latter decided by one release (Appendix B.3).
- **Static replay.** Continuous LongMemEval replays a fixed history and asks at the end. A live agent interleaves questions and work.
- **Pricing.** Cost depends on pricing. We report sensitivity, but all runs use one provider's tokeniser and caching behaviour.
- **Lexical search.** FTS5 is lexical, and fails when question and evidence share no words (NoLiMa's setting). We did not test semantic search.
- **Errors.** Runaway replies (a model emitting whitespace until timeout) count as failures; there were 0–10 per run.

## 9. Conclusion

A bounded window over a lossless, searchable log is a practical way to build the short-context agent that Belcak et al. propose. In conversational memory it matches full context and careful summaries at a fraction of the cost, across three models. In long-horizon coding a tuned policy matches full context and costs about a fifth less, after one round of optimisation. The alternative of keeping compaction and adding memory reaches the same accuracy but pays for its summaries. Compaction that discards the task fails outright. The log is also a durable memory, a shared workspace and a training record, and these come at no extra cost.

## Use of AI tools

The harness, the experiment and grading scripts, and the analysis code were written with the assistance of Claude Code (Anthropic, Claude Opus 5.5). Claude Code also helped run the experiments, compile the tables from the recorded results, search the related literature, and draft and edit the text. The author designed the study, directed and checked the experiments, and takes full responsibility for the content. Every reference was checked against its arXiv record or source page. The language models evaluated in this paper (GPT-6 Luna, GPT-6.2 Sol and Claude Haiku 5.5) are the subjects of the experiments, not tools used to write it.

## References

- Belcak, P., Muralidharan, S., Jiang, J., Fu, Y., Byeon, W., Ye, H., Angilly, R., Taghibakhshi, A., Liu, S.-Y., Ouyang, S., Heinrich, G., and Molchanov, P. (2026). You don't need long context. Technical report. arXiv:2611.05306.
- Busch, M., Tacke, M., Aydin, R. C., Feiler, C., and Cyron, C. J. (2026). CTXAgent – Self-controlled context management of LLM agents. arXiv:2610.34425.
- Cheng, L. (2026). Context is inventory: A rent-or-buy model for prompt-cached LLM sessions. Zenodo. doi:10.5281/zenodo.21236704.
- Claude Code documentation: costs, auto-compaction and `/compact`. https://code.claude.com/docs/en/costs.
- Dang, T., Ichikawa, Y., Fatima, S., and Shirahata, K. (2026). Addressable recall compaction for long context-window control in AI agents (ARC). arXiv:2607.25066.
- Ehrlich, C., and Blackman, T. (2026). LCM: Lossless context management. arXiv:2605.04050.
- Feng, Z., Ma, J., and Chersoni, E. (2026). In sight, but out of mind: Do memory agents act on what they know about users? arXiv:2607.29433.
- Hermes Agent (Nous Research). Session storage. Developer documentation. https://hermesagent.com/docs/developer-guide/session-storage.
- Hong, K., Troynikov, A., and Huber, J. (2025). Context rot: How increasing input tokens impacts LLM performance. Chroma technical report.
- Hsieh, C.-P., Sun, S., Kriman, S., Acharya, S., Rekesh, D., Jia, F., Zhang, Y., and Ginsburg, B. (2024). RULER: What's the real context size of your long-context language models? COLM 2024. arXiv:2404.06654.
- Kang, M., Chen, W.-N., Han, D., Inan, H. A., Wutschitz, L., Chen, Y., Sim, R., and Rajmohan, S. (2025). ACON: Optimizing context compression for long-horizon LLM agents. ICML 2026. arXiv:2510.00615.
- Kim, S., Cheang, K., Ramanathan, M. K., and Deoras, A. (2026). Recoverable context compression for long-horizon LLM agents (Context Bookmarking). AAAI 2027. arXiv:2612.12493.
- Kumar, A. (2026). The bitter lesson for agent memory. Hatchery blog, 2 December 2026. https://hatchery.build/blog/the-bitter-lesson-for-agent-memory.
- Le, T., Thai, M. V. T., Nguyen Manh, D., Phan Nhat, H., and Bui, N. D. Q. (2025). SWE-EVO: Benchmarking coding agents in long-horizon software evolution scenarios. arXiv:2512.18470.
- Li, R., Zhang, L., Xu, B., Du, M., Fu, Z., and Chen, W. (2026). When your agent opens the chat app: Agent-controlled search over raw chat logs rivals structured memory (ReFind). arXiv:2608.12888.
- Lin, Y., Ang, E., Zhu, E., Ding, B., and Zhou, J. (2026). Context as an environment: Programmatic context management for long-horizon agents (Scroll). arXiv:2608.21690.
- Liu, B., Qiu, H., Goiri, Í., Zhou, J., Fonseca, R., Bianchini, R., Lai, F., and Choukse, E. (2026). Benchmarking long-horizon agent context compaction with CompactionBench. Preprints.org. doi:10.20944/preprints202611.0780.v1.
- Liu, N. F., Lin, K., Hewitt, J., Paranjape, A., Bevilacqua, M., Petroni, F., and Liang, P. (2024). Lost in the middle: How language models use long contexts. TACL. arXiv:2307.03172.
- Min, G., and Chen, C. (2026). Prune the summary, not the history: Source-judged compaction for long-horizon agents. arXiv:2610.20927.
- Modarressi, A., Deilamsalehy, H., Dernoncourt, F., Bui, T., Rossi, R. A., Yoon, S., and Schütze, H. (2025). NoLiMa: Long-context evaluation beyond literal matching. ICML 2025. arXiv:2502.05167.
- OpenAI. Compaction guide (Responses API). https://developers.openai.com/api/docs/guides/compaction.
- Packer, C., Wooders, S., Lin, K., Fang, V., Patil, S. G., Stoica, I., and Gonzalez, J. E. (2023). MemGPT: Towards LLMs as operating systems. arXiv:2310.08560.
- Peng, Z. (2026). MemoryTax: The bitter lesson of agent memory. arXiv:2610.29823.
- pi coding agent, version 1.8.0. Compaction reference. https://pi.dev/docs/latest/compaction.
- Ruan, Y., Peng, T., Zhang, J., et al. (2026). Folio: Recoverable multi-resolution context folding for long-horizon language agents. arXiv:2611.16627.
- Salle, J., Bhatnagar, H., Bethge, M., Abdelnabi, S., and Andriushchenko, M. (2026). Benchmarks are surprisingly compaction-friendly. arXiv:2610.31778.
- Sen, S., Kasturi, A., Lumer, E., Gulati, A., and Subbiah, V. K. (2026). Is grep all you need? How agent harnesses reshape agentic search. arXiv:2605.15184.
- Woolford, F., and Suzuki, K. (2026). Wait... what was I doing? How context compaction methods shape a coding agent's task continuity. arXiv:2611.38421.
- Wu, D., Wang, H., Yu, W., Zhang, Y., Chang, K.-W., and Yu, D. (2025). LongMemEval: Benchmarking chat assistants on long-term interactive memory. ICLR 2025. arXiv:2410.10813.
- Wu, X., Li, K., Zhao, Y., et al. (2025). ReSum: Unlocking long-horizon search intelligence via context summarization. arXiv:2509.13313.
- Xu, B., Xue, Z., Chen, D., Fu, C., Wu, C., Huang, C., Jiang, C., Fang, J., Deng, X., Chen, Y., Yao, Y., Wang, X., Shang, J., Yu, G., and Zhang, N. (2026). TokenPilot: Cache-efficient context management for LLM agents. Findings of EMNLP 2026. arXiv:2606.17016.
- Yang, Z., Dong, M., Xue, Q., Zhang, C., Zheng, X., Wang, X., Ruan, H., Niu, X., Song, G., Zhang, W., Han, W., and Bai, B. (2026). Context has a price: Adding and removing context for LLM coding agents under prefix caching. arXiv:2611.22238.
- Yang, Z., Shi, T., and Zhao, J. (2026). Forget freely, grep later: Lossless, index-free memory for long-horizon LLM agents (GrepMem). arXiv:2611.25123.
- Yao, J., Zhou, Z., and Xu, Z.-Q. J. (2026). CADOC: Cache-aware dynamic object context for long-horizon agents. arXiv:2609.37012.
- Zhou, Y., Wang, S., Koopman, B., and Zuccon, G. (2026). Do conversational agents need explicit memory? A controlled comparison with raw-history retrieval. arXiv:2610.24671.

---

## Appendix A. Prompts and templates

All text below is quoted verbatim from the code, except where we mark a placeholder in angle brackets.

### A.1 The memory tool: `sessions_query` (SQL guide, version 3)

The tool description is the schema, a short guide and four examples. The examples are about software work on purpose. The first version's examples (plants, gym classes, baking) overlapped LongMemEval topics, so we replaced them.

```
Run one read-only SQL SELECT (or WITH) over the memory database: the verbatim log of every past session. Sessions are conversations; sessions.started_at is when each happened.
Tables (SQLite):
  sessions(id TEXT PK, cwd TEXT, started_at TEXT ISO-8601, ended_at TEXT, name TEXT, session_file TEXT, parent_session TEXT)
  events(id INTEGER PK, session_id TEXT, seq INTEGER (order within session, from 0), ts TEXT ISO-8601,
         role TEXT  -- 'user' | 'assistant' | 'tool' | 'custom'
         kind TEXT  -- 'text' | 'thinking' | 'tool_call' | 'tool_result' | 'custom'
         tool_name TEXT, tool_call_id TEXT, is_error INTEGER, content TEXT, meta TEXT JSON, indexed INTEGER)
  events_fts  -- FTS5 index over events.content (rowid = events.id); use: events_fts MATCH '...' and bm25(events_fts)

Full-text search uses FTS5 (porter stemming, so plant matches plants). In MATCH, bare words are ANDed; use OR for synonyms, prefix* for word stems, "double quotes" for phrases or any word with punctuation. bm25(events_fts) is a score where lower is better, and snippet() only work in a query with MATCH.

User messages are short: select them in full. The fact you need is often an aside in a message about something else ("by the way, I just ..."), so an excerpt can miss it. Use snippet() or substr() only for assistant replies, which can be long.

Examples:
-- best matches: user messages in full, assistant replies as excerpts
SELECT e.session_id, s.started_at, e.seq, e.role,
       CASE WHEN e.role = 'user' THEN e.content ELSE snippet(events_fts, 0, '[', ']', ' … ', 24) END AS text
FROM events_fts JOIN events e ON e.id = events_fts.rowid JOIN sessions s ON s.id = e.session_id
WHERE events_fts MATCH 'migrat* OR schema OR "foreign key"' ORDER BY bm25(events_fts) LIMIT 30;
-- every matching user message in full, in date order (the whole history of a topic in one query)
SELECT s.started_at, e.session_id, e.seq, e.content
FROM events_fts JOIN events e ON e.id = events_fts.rowid JOIN sessions s ON s.id = e.session_id
WHERE events_fts MATCH 'deploy* OR release* OR rollback OR hotfix' AND e.role = 'user' ORDER BY s.started_at, e.seq;
-- search for specific things by name, not only the category word (here: which CI services were used)
SELECT s.started_at, e.session_id, e.seq, e.content
FROM events_fts JOIN events e ON e.id = events_fts.rowid JOIN sessions s ON s.id = e.session_id
WHERE events_fts MATCH 'ci OR pipeline* OR "github actions" OR jenkins OR circleci OR buildkite OR travis'
  AND e.role = 'user' ORDER BY s.started_at, e.seq;
-- read one whole session (assistant replies shortened)
SELECT seq, role, CASE WHEN role = 'assistant' THEN substr(content, 1, 600) ELSE content END AS content
FROM events WHERE session_id = '<id>' ORDER BY seq;

At most 200 rows are returned and each value is cut at 4000 characters. If a result is larger than the output limit, messages over 1000 characters are shortened to the sentences that contain your search words (marked; select that message alone to read it whole). If it is still too large, it is cut and ends with a report: total rows, sessions, date range and how many rows each search term matched. Then drop or narrow the broadest terms, add AND terms or a date range, and query again.
```

Guidelines added to the system prompt with the tool:

```
- Answer questions about the past from memory with sessions_query. Start broad (OR of synonyms and prefix* stems), then fetch every relevant user message in full, in date order, before answering.
- Never count or answer from an excerpt: if a fact may be in a message you only saw part of, select that message in full.
- Before answering a count, a total or a list: people mention individual things by name (a product, a brand, a title, a place, a person), not by the category the question uses. Write down the specific things it could be that your queries have not covered yet, and search for those by name.
- Zero rows means the query was too narrow, not that the fact is absent: try other words, OR and prefix* before saying memory does not contain it.
- If a result is cut, it is incomplete: use its per-term row counts to drop or narrow the broadest terms (or add a date range) and query again; never answer a count or a list from a cut result.
```

On an SQL error the tool appends: `Hint: put any MATCH word with punctuation in double quotes, e.g. MATCH '"co-op" OR "5k"'; bm25() and snippet() need a MATCH in the same query; the tables are sessions, events and events_fts.`

### A.2 Offload additions to the tool and the system prompt

With offload on, the tool description gains:

```
The current conversation is also logged here as it happens. When it grows long, its older part is moved out of your context, and a note starting [Memory: ...] marks where. The moved events are then in events under this session's id, and in the view current_events (same columns as events); events still in your context are not. Tool output shown as [offloaded to memory: ...] can be read the same way, by its seq.
```

and two guidelines:

```
- If the conversation mentions something you no longer see (an earlier file, error, decision, value or request), look it up in current_events with sessions_query instead of guessing or redoing the work.
- Use memory_pin for a short note that must stay in view however long the conversation gets (the current plan, a decision, a constraint); memory_unpin when it no longer applies.
```

The pin tool (`memory_pin`):

```
Pin a short note (the current plan, progress, a decision, a constraint) so it stays in view when older parts of the conversation are moved into memory. Pass `replace` with an earlier pin's id to update that note instead of adding one. Returns the pin id.
```

**Chat system prompt, offload arms (continuous LongMemEval):**

```
This conversation is the user's history with you: many separate conversations over time. Each user message starts with the date and time it was sent, in [brackets].
Most of it no longer fits in your context: the older part was moved into memory (see the [Memory: ...] note). Use sessions_query (read-only SQL with FTS5 full-text search) on current_events to find the exact evidence there before answering.
For multi-session, temporal or knowledge-update questions, check the dates and whether later conversations updated earlier facts.
Answer the question at the end concisely and directly. If memory does not contain enough information to answer, say so clearly.
```

The full-context, compaction and rolling-summary arms get the same prompt without the second line, and "the conversation" in place of "memory" in the last.

**Coding system prompt, naive offload (off32):**

```
Your context is kept small: once the conversation grows past a few thousand tokens, older exchanges are moved out of context into memory (see the [Memory: ...] note).
Nothing is lost: every earlier tool call and result is stored in full. Use sessions_query (read-only SQL with FTS5 full-text search) on current_events to look up file contents, command output or findings you no longer see, instead of re-running long commands.
```

### A.3 Marker templates

The marker is generated by code at each cut (`buildMarker` in `extensions/memory/offload.ts`). Its fixed header:

```
[Memory: the earlier part of this conversation was moved out of your context]
<n> messages (<first date> to <last date>) are no longer shown here. They are stored verbatim in memory: events seq <a>-<b> of this session (session_id '<id>'), in the view current_events (same columns as events). Search or read them with sessions_query before saying you don't know something from earlier, e.g.
  SELECT seq, role, content FROM current_events WHERE id IN (SELECT rowid FROM events_fts WHERE events_fts MATCH 'term') ORDER BY seq;
```

**Stub marker (chat; naive coding offload)** continues with, where present:

```
<recall cue, A.4, when on>
Tools used: read x12, bash x7, edit x3.
Files: <up to 25, most used first> and <k> more.
Commands: <up to 10, most used first, 80 chars each> and <k> more.
Pinned notes:
  [pin <id>] <note>
The user's messages in that part (<n>):        | or: The user's last <m> of <n> messages in that part (the rest are in memory):
--- seq <s>, <date>
<message text, verbatim>
...
```

The user messages are added newest first within a budget of 20% of *L* (at most 6k tokens), then printed oldest first. Before whole turns are dropped, old tool results and tool-call arguments over 2,000 characters are replaced in place by a stub, and old reasoning is dropped:

```
[offloaded to memory: <tool> result, <n> chars, seq <s>. Starts: "<first 200 chars>…". Read it with sessions_query: SELECT content FROM current_events WHERE seq = <s>]
```

**Outline marker (coding, olplus)** continues with:

```
Pinned notes (yours; keep the progress note current with memory_pin):
  [pin <id>] <note>
Files you changed in that part (all of it, not just the steps below): <path> (<k> edits, lines <a>-<b>); <path> (written); ... [and <k> more files].
What was done in that part, one line per step, oldest first (the <k> steps before these are in memory only). Files may have changed since: read code from disk, not from memory.
read <path> lines <a>-<b>
edit <path> lines <a>-<b> (+<p>/-<m>)
write <path> (<n> lines)
$ <command, 100 chars> -> <n> lines, last: <last line, 100 chars> (seq <s>)
note: <assistant text, 160 chars>
user (seq <s>): <user text, 160 chars>
```

The step lines are kept newest first within 1.5k tokens. Command output and memory-query results over 4,000 characters that are older than the recent window, but not yet dropped, are trimmed to their first 15 and last 10 lines with the note `[... <n> lines (<c> chars in all) trimmed. Full output in memory: SELECT content FROM current_events WHERE seq = <s>]`.

### A.4 Recall cue

Added to the marker (and, in the compaction-plus-memory chat arm, to the system prompt):

```
These earlier messages can matter even when a request doesn't mention them: what the user said about themselves (their situation, preferences, possessions, plans, past choices) and what was decided. Before answering a request that could depend on such details, including recommendations and advice, search memory for them and use what you find.
```

### A.5 olplus system prompt (work-item instruction)

```
Your context is managed: when it grows large, older turns are moved out of context into memory and replaced by a note that lists what you did (files read, edits, commands) and the files you changed. The task message and your pinned notes always stay in view.
Work so that this costs you nothing:
- Do the work one item at a time. For each change the task asks for, read only the code that change needs, make the edit, run the relevant tests, then move on to the next item. Do not survey the whole codebase first: what you read early is moved out before you get to use it.
- Keep one progress note pinned with memory_pin: the items done, the item in progress, the ones left, and any decision you will need later. Update it after each item by passing its id as `replace`.
- When you need code again, read it from disk: files change as you edit. Use sessions_query for earlier command output, errors and findings that you no longer see.
```

### A.6 Rolling-summary prompt (roll32)

Each 20k-token chunk of history before the 12k-token recent window updates the previous summary with this prompt, written by Luna at low thinking:

```
You maintain the long-term memory of an AI assistant's conversations with one user. The conversation is being compacted: the messages in <new-messages> are about to be removed from the assistant's context, and only your summary will remain (with the most recent messages). Later the assistant may be asked anything about what was said, so the summary is its only record of these messages.

<previous-summary>
<previous summary, from the second chunk on>
</previous-summary>

<new-messages>
[User]: ...
[Assistant]: ...
</new-messages>

Write the updated summary: everything in the previous summary, merged with what the new messages add.
   (first chunk: Write the summary of these messages.)
Rules:
- Keep every concrete fact the user stated about themselves and their life: people, pets, places, possessions, purchases, amounts, prices, counts, dates, durations, events, plans, preferences, opinions and decisions. Keep names and numbers exactly.
- Each user message starts with its date in [brackets]. Note the date for each fact. When a later message changes an earlier fact, keep both with their dates and mark the newer one as current.
- Keep what the assistant recommended or produced only where the user might refer back to it (specific names, lists, numbers), in a few words.
- Drop generic advice, explanations and pleasantries.
- Never drop a fact from the previous summary unless a newer one supersedes it; mark it superseded instead.
- Group facts by topic in terse bullet points. Stay under about 6,000 words.
Output only the summary.
```

pi's own compaction prompt (the compaction arms) is pi 1.8.0's default and is not reproduced here.

### A.7 Compaction-plus-memory prompts

**Chat (compact32-mem):**

```
This conversation is the user's history with you: many separate conversations over time. Each user message starts with the date and time it was sent, in [brackets].
Most of it no longer fits in your context: the older part was replaced by a summary. The full history is stored verbatim in memory: use sessions_query (read-only SQL with FTS5 full-text search) on current_events to find the exact evidence there before answering.
<recall cue, A.4>
For multi-session, temporal or knowledge-update questions, check the dates and whether later conversations updated earlier facts.
Answer the question at the end concisely and directly. If memory does not contain enough information to answer, say so clearly.
```

**Coding, 32k (compact32mem):**

```
When your context grows large, older turns are replaced by a summary (compaction).
Nothing is lost: every earlier message, tool call and result, the task message included, is stored in full in memory. Use sessions_query (read-only SQL with FTS5 full-text search) on current_events to look up anything the summary no longer shows: the task's exact wording, file contents, command output, findings.
```

**Coding, fair version (compact64mem):**

```
Your context is managed: when it grows large, older turns are replaced by a summary of your goal, progress and next steps (compaction). The task message always stays in view, right after the summary.
Nothing is lost: every earlier tool call and result is stored in full in memory. Use sessions_query (read-only SQL with FTS5 full-text search) on current_events for earlier command output, errors and findings that the summary no longer shows.
Work so that this costs you nothing:
- Do the work one item at a time. For each change the task asks for, read only the code that change needs, make the edit, run the relevant tests, then move on to the next item. Do not survey the whole codebase first: what you read early is summarised away before you get to use it.
- When you need code again, read it from disk: files change as you edit.
```

In compact64mem the harness also re-inserts the first user message, verbatim, directly after each compaction summary.

### A.8 SWE-EVO task prompt

```
You are working in the <repo> repository at /testbed (a Linux container; your tools act there), checked out at release <start_version>.
Evolve it to release <end_version>: implement every change described in the release notes below in the repository's source code. Do not modify or add test files; hidden tests will check your changes.
Explore the code, plan the changes, implement them one by one (python is set up for this repo), and check them.
When you are done, reply with a one-paragraph summary of what you changed.

<release_notes>
<release notes>
</release_notes>
```

### A.9 Parallel readers (`memory_map`, §7)

Each matching conversation (a run of messages with no 30-minute gap; at most 12, those with the most matches) is read by one model call at low thinking, with this system prompt:

```
You read one past conversation from a log and extract what a task needs. Report every detail relevant to the task: exact names, numbers, dates and the seq of the message it came from. Include details the user states about themselves even if mentioned in passing. Do not answer the overall task and do not add advice. If nothing in this conversation is relevant, reply exactly NONE.
```

## Appendix B. Detailed results

### B.1 Conversational memory by question type

Mean questions passed per run. S dev has 78 knowledge-update and 133 multi-session questions.

**Luna, S dev.**

| Type | n | Full | Compaction 32k | Rolling summary | Offload 32k | Retrieval only (sql2) |
|---|---|---|---|---|---|---|
| knowledge-update | 78 | 74.0 | 35.0 | 74.0 | 74.5 | 75.7 |
| multi-session | 133 | 113.0 | 27.0 | 112.0 | 112.5 | 110.0 |

**Luna, S dev, per-call-view arms (§7).**

| Type | n | Offload 32k | Near-zero window | Two streams, scoped | Two streams, unscoped | Map tool only |
|---|---|---|---|---|---|---|
| knowledge-update | 78 | 74.5 | 74.5 | 73.0 | 73.5 | 73.5 |
| multi-session | 133 | 112.5 | 109.5 | 110.0 | 110.5 | 98.5 |

**Sol and Haiku, S dev.**

| Model | Type | n | Full | Rolling summary | Offload 32k |
|---|---|---|---|---|---|
| Sol | knowledge-update | 78 | 74.0 | 75.0 | 76.5 |
| Sol | multi-session | 133 | 116.0 | 105.0 | 118.0 |
| Haiku | knowledge-update | 78 | 75.0 | 75.0 | 76.5 |
| Haiku | multi-session | 133 | 119.0 | 109.0 | 114.0 |

**LongMemEval-M, held out (500).**

| Type | n | Luna offload, no cue | Luna offload, cue | Luna retrieval only | Sol offload, cue | Sol retrieval only |
|---|---|---|---|---|---|---|
| knowledge-update | 78 | 71.5 | 68.0 | 70.0 | 76.0 | 76.0 |
| multi-session | 133 | 103.0 | 101.5 | 97.5 | 117.0 | 116.0 |
| single-session-assistant | 56 | 54.5 | 54.0 | 56.0 | 55.0 | 56.0 |
| single-session-preference | 30 | 7.5 | 13.5 | 18.5 | 21.0 | 23.0 |
| single-session-user | 70 | 65.0 | 67.5 | 68.5 | 68.0 | 69.0 |
| temporal-reasoning | 133 | 110.0 | 111.0 | 109.0 | 120.0 | 119.0 |
| **All** | 500 | 411.5 | 415.5 | 419.5 | 457 | 459 |

**Additional arms and runs.**

| Setting | Arm | Runs | Score per run | Cost / run |
|---|---|---|---|---|
| S dev, Luna | Offload 32k, marker without user messages | 2 | 186, 187 / 211 | $0.67 |
| S dev, Luna | Retrieval only (sql2) | 3 | 187, 184, 186 / 211 | $0.22 |
| S preference, Luna | Offload 32k, no cue | 2 | 12, 12 / 30 | $0.08 |
| S preference, Luna | Offload 32k, recall cue | 2 | 21, 20 / 30 | $0.09 |
| M, Luna | Offload 32k, no cue | 2 | 412, 411 / 500 | $2.01 |
| M, Luna | Offload 32k, recall cue | 2 | 415, 416 / 500 | $2.01 |
| M, Luna | Retrieval only (sql3) | 2 | 421, 418 / 500 | $1.01 |
| M, Sol | Offload 32k, recall cue | 1 | 457 / 500 | $35.39 |
| M, Sol | Retrieval only (sql3) | 1 | 459 / 500 | $16.80 |

**Paired tests (exact McNemar).** "A only" counts questions A answered correctly and B did not.

| A | B | A only | B only | p |
|---|---|---|---|---|
| Offload 32k (r1, r2) | Full | 7, 9 | 4, 12 | 0.55, 0.66 |
| Offload 32k (r1, r2) | Rolling summary | 12, 13 | 8, 15 | 0.50, 0.85 |
| Offload 32k (r1, r2) | Compaction 32k | 134, 129 | 6, 7 | < 0.001 |
| Near-zero window (r1, r2) | Full | 7, 7 | 9, 11 | 0.80, 0.48 |
| Near-zero window, 4 run pairs | Offload 32k | 5–12 | 10–14 | 0.19–1.0 |
| Map tool only, 4 run pairs | Offload 32k | 5–10 | 20–25 | < 0.001–0.10 |
| M offload + cue, 4 run pairs | M retrieval only | 22–30 | 28–32 | 0.48–0.90 |
| Sol offload 32k (r1, r2) | Sol full | 6, 6 | 1, 2 | 0.13, 0.29 |
| Sol offload 32k (r1, r2) | Sol rolling summary | 16, 15 | 1, 1 | < 0.001, 0.001 |
| Sol full | Sol rolling summary | 14 | 4 | 0.031 |
| Sol M offload + cue | Sol M retrieval only | 9 | 11 | 0.82 |
| Haiku offload 32k (r1, r2) | Haiku full | 8, 10 | 12, 13 | 0.50, 0.68 |
| Haiku offload 32k (r1, r2) | Haiku rolling summary | 16, 16 | 10, 9 | 0.33, 0.23 |

### B.2 SWE-EVO per release

FAIL_TO_PASS tests passed and billed cost. † timeout at 60 minutes; \* runaway reply (counted as 0). "r2" is the second round. dvc 2.8.2 and dvc 2.7.3 were regraded for every arm (§4).

| Release | F2P | Full | Full r2 | olplus | olplus r2 | Naive offload | Compaction 32k | Comp.+mem 32k | Comp.+mem 64k |
|---|---|---|---|---|---|---|---|---|---|
| conan 2.0.3 | 8 | 1 ($0.19) | 1 ($0.20) | 1 ($0.23) | 1 ($0.20) | 0† ($1.10) | 0 ($0.02) | 0† ($0.96) | 0† ($0.94) |
| dvc 1.0.0a2 | 68 | 7 ($0.38) | 6 ($0.33) | 6 ($0.23) | 7 ($0.28) | 6† ($0.87) | 1 ($0.14) | 1† ($0.92) | 2 ($0.39) |
| dask 2023.4.0 | 61 | 38 ($0.38) | 12 ($0.38) | 38 ($0.26) | 11 ($0.28) | 38† ($0.49) | 0 ($0.01) | 0† ($0.85) | 10 ($0.32) |
| dask 2023.6.1 | 105 | 70 ($0.26) | 14 ($0.29) | 70 ($0.16) | 15 ($0.22) | 70 ($0.42) | 0 ($0.05) | 12† ($0.89) | 11 ($0.46) |
| dvc 2.8.2 | 133 | 31 ($0.29) | 15 ($0.29) | 12 ($0.16) | 15 ($0.22) | 13 ($0.37) | 0 ($0.03) | 15 ($0.65) | 31 ($0.20) |
| dvc 0.53.1 | 132 | 0 ($0.12) | 0 ($0.12) | 0 ($0.10) | 0 ($0.07) | 0 ($0.33) | 0 ($0.02) | 0 ($0.17) | 0 ($0.10) |
| dask 2022.10.0 | 44 | 0 ($0.39) | 30 ($0.42) | 27 ($0.23) | 18 ($0.18) | 0 ($0.27) | 29 ($0.17) | 9 ($0.60) | 8 ($0.26) |
| dask 2023.7.0 | 5 | 3 ($0.04) | 3 ($0.04) | 3 ($0.03) | 3 ($0.03) | 3 ($0.03) | 3 ($0.04) | 3 ($0.13) | 3 ($0.04) |
| dask 2023.8.1 | 11 | 6 ($0.05) | 6 ($0.14) | 6 ($0.04) | 6 ($0.06) | 6 ($0.04) | 6 ($0.08) | 6 ($0.08) | 6 ($0.14) |
| dask 2023.9.3 | 2 | 1 ($0.05) | 2 ($0.07) | 2 ($0.07) | 1 ($0.04) | 1 ($0.04) | 1 ($0.09) | 1 ($0.07) | 1 ($0.07) |
| dask 2024.4.0 | 2 | 0 ($0.04) | 0 ($0.03) | 2 ($0.03) | 2 ($0.07) | 0 ($0.03) | 0 ($0.04) | 0 ($0.05) | 2 ($0.05) |
| dvc 0.34.0 | 1 | 0 ($0.04) | 0 ($0.06) | 0 ($0.07) | 0 ($0.09) | 0 ($0.09) | 0 ($0.06) | 0 ($0.08) | 0 ($0.05) |
| dvc 0.90.0 | 27 | 6 ($0.04) | 6 ($0.04) | 6 ($0.03) | 6 ($0.04) | 6 ($0.03) | 6 ($0.04) | 6 ($0.05) | 6 ($0.04) |
| dvc 0.91.3 | 2 | 0 ($0.02) | 0 ($0.02) | 0 ($0.02) | 0 ($0.02) | 0 ($0.03) | 0 ($0.02) | 0 ($0.03) | 0 ($0.02) |
| dvc 0.92.1 | 4 | 3 ($0.04) | 3 ($0.04) | 3 ($0.04) | 3 ($0.04) | 4 ($0.03) | 3 ($0.04) | 3 ($0.04) | 3 ($0.04) |
| dvc 1.0.0 | 2 | 1 ($0.02) | 1 ($0.02) | 1 ($0.02) | 1 ($0.04) | 1 ($0.03) | 1 ($0.03) | 2 ($0.03) | 2 ($0.02) |
| dvc 1.0.2 | 2 | 1 ($0.03) | 1 ($0.03) | 0 ($0.04) | 1 ($0.04) | 1 ($0.03) | 1 ($0.06) | 1 ($0.04) | 1 ($0.05) |
| dvc 1.6.4 | 9 | 0 ($0.03) | 1 ($0.04) | 1 ($0.05) | 1 ($0.03) | 1 ($0.05) | 1 ($0.06) | 1 ($0.05) | 1 ($0.04) |
| dvc 2.20.0 | 14 | 1 ($0.06) | 1 ($0.07) | 6 ($0.05) | 1 ($0.07) | 6 ($0.05) | 6 ($0.09) | 1 ($0.08) | 1 ($0.04) |
| dvc 2.5.1 | 5 | 1 ($0.07) | 1 ($0.07) | 1 ($0.04) | 1 ($0.06) | 1 ($0.14) | 1 ($0.05) | 1 ($0.12) | 1 ($0.06) |
| dvc 2.7.3 | 4 | 0 ($0.05) | 0 ($0.06) | 0 ($0.06) | 0 ($0.08) | 0 ($0.13) | 0 ($0.08) | 0 ($0.12) | 1 ($0.10) |
| dvc 3.13.0 | 33 | 0 ($0.06) | 0 ($0.05) | 0 ($0.06) | 0 ($0.04) | 0 ($0.04) | 0 ($0.05) | 0 ($0.06) | 0 ($0.04) |
| dvc 3.5.0 | 2 | 0 ($0.07) | 0 ($0.07) | 0 ($0.05) | 0 ($0.09) | 0 ($0.08) | 0 ($0.08) | 0 ($0.15) | 0 ($0.08) |
| pydantic 2.6.0 | 1 | 0 ($0.02) | 0 ($0.01) | 0\* ($0.00) | 0 ($0.02) | 0 ($0.01) | 0 ($0.02) | 0 ($0.02) | 0 ($0.01) |
| pydantic 2.7.1 | 234 | 232 ($0.12) | 232 ($0.13) | 232 ($0.09) | 6 ($0.13) | 231 ($0.26) | 231 ($0.08) | 229 ($0.10) | 231 ($0.09) |
| pydantic 2.7.2 | 3 | 3 ($0.01) | 3 ($0.01) | 3 ($0.01) | 3 ($0.01) | 3 ($0.02) | 3 ($0.02) | 3 ($0.01) | 3 ($0.01) |
| **Total** | **914** | **405** ($2.87) | **338** ($3.04) | **420** ($2.14) | **102** ($2.46) | **391** ($5.00) | **293** ($1.47) | **294** ($6.35) | **324** ($3.69) |

The first six rows are the six largest releases (507 tests), on which olplus was tuned (B.3). The olplus pydantic 2.6.0 run degenerated into whitespace inside its first `memory_pin` call on both attempts.

### B.3 Tuning set and test set (SWE-EVO)

| Arm | Six largest (507 tests): passed, cost | Other twenty (407 tests): passed, cost |
|---|---|---|
| Full, round 1 | 147, $1.62 | 258, $1.25 |
| Full, round 2 | 48, $1.61 | 290, $1.44 |
| olplus, round 1 | 127, $1.14 | 293, $1.01 |
| olplus, round 2 | 49, $1.28 | 53, $1.18 |
| Naive offload | 127, $3.58 | 264, $1.42 |
| Compaction 32k | 1, $0.28 | 292, $1.19 |
| Compaction plus memory 32k | 28, $4.43 | 266, $1.91 |
| Compaction plus memory 64k | 54, $2.41 | 270, $1.28 |

Without the two all-or-nothing releases among the twenty (dask 2022.10.0 and pydantic 2.7.1; 18 releases, 89 tests), the arms score: full 26 and 28, olplus 34 and 29, compaction 32, compaction plus memory 28 (32k) and 31 (64k).

## Appendix C. Cost

### C.1 Token totals, SWE-EVO (millions of tokens, 26 releases)

| Arm | Uncached input | Output | Cache read | Cache write |
|---|---|---|---|---|
| Full, round 1 | 0.01 | 0.82 | 207.61 | 3.09 |
| Full, round 2 | 0.01 | 0.87 | 220.21 | 3.27 |
| olplus, round 1 | 0.01 | 0.73 | 123.17 | 4.40 |
| olplus, round 2 | 0.01 | 0.83 | 143.94 | 4.83 |
| Naive offload | 0.02 | 1.45 | 186.75 | 19.21 |
| Compaction 32k | 0.01 | 0.71 | 33.67 | 6.26 |
| Compaction plus memory 32k | 0.02 | 3.70 | 93.48 | 28.50 |
| Compaction plus memory 64k | 0.01 | 1.34 | 157.14 | 11.56 |

### C.2 Repricing

Every arm is repriced from its recorded tokens. Base prices stay at Luna's ($0.10 per million uncached input tokens, $0.50 per million output tokens); only the cache-read and cache-write multipliers change. Compaction's summarisation calls are included. The "as billed" row reproduces the recorded SWE-EVO cost exactly ($27.03 recorded, $27.03 recomputed, over all arms).

**SWE-EVO, total cost (USD, 26 releases).**

| Pricing | Full r1 | Full r2 | olplus r1 | olplus r2 | Comp.+mem 64k | Comp.+mem 32k | Compaction 32k | Naive offload |
|---|---|---|---|---|---|---|---|---|
| As billed (0.1×, 1.25×) | 2.87 | 3.05 | 2.15 | 2.46 | 3.69 | 6.35 | 1.48 | 5.00 |
| Long-lived cache (0.1×, 2×) | 3.10 | 3.29 | 2.47 | 2.82 | 4.55 | 8.49 | 1.95 | 6.44 |
| No write premium (0.1×, 1×) | 2.79 | 2.96 | 2.04 | 2.34 | 3.40 | 5.63 | 1.32 | 4.52 |
| Shallow discount (0.5×, 1×) | 11.10 | 11.77 | 6.96 | 8.09 | 9.68 | 9.37 | 2.67 | 11.99 |
| No caching (1×, 1×) | 21.48 | 22.78 | 13.12 | 15.29 | 17.54 | 14.05 | 4.35 | 21.32 |

**Continuous LongMemEval-S dev, Luna, cost per run (USD, 211 questions).**

| Pricing | Full | Offload 32k | Comp.+mem 32k | Rolling summary | Compaction 32k | Near-zero window | Offload / full |
|---|---|---|---|---|---|---|---|
| As billed (0.1×, 1.25×) | 2.87 | 0.66 | 3.24 | 6.73 | 2.99 | 0.29 | 0.23 |
| Long-lived cache (0.1×, 2×) | 4.58 | 0.99 | 5.02 | 8.93 | 4.68 | 0.41 | 0.22 |
| No write premium (0.1×, 1×) | 2.30 | 0.56 | 2.65 | 6.00 | 2.43 | 0.24 | 0.24 |
| Shallow discount (0.5×, 1×) | 2.30 | 0.85 | 2.87 | 6.00 | 2.44 | 0.33 | 0.37 |
| No caching (1×, 1×) | 2.30 | 1.21 | 3.16 | 6.00 | 2.45 | 0.43 | 0.53 |

The benchmark replays each history once per question, so full context pays its cache write once per question. In a live agent that write is spread over many turns (§6).

### C.3 Paired per-release tests, SWE-EVO

Two-sided Wilcoxon signed-rank tests, normal approximation with tie correction.

| Comparison | Pricing | First arm cheaper / dearer | p | Median cost ratio |
|---|---|---|---|---|
| olplus vs full, round 1 | as billed | 17 / 9 | 0.027 | 0.82 |
| olplus vs full, round 1 | no caching | 19 / 7 | 0.011 | 0.81 |
| olplus vs full, round 2 | as billed | 14 / 12 | 0.16 | 0.93 |
| olplus vs full, round 2 | no caching | 15 / 11 | 0.060 | 0.85 |
| olplus vs full, both rounds pooled (mean per release) | as billed | 17 / 9 | 0.042 | 0.91 |
| olplus r1 vs compaction plus memory 64k | as billed | 20 / 6 | < 0.001 | 0.79 |
| olplus r2 vs compaction plus memory 64k | as billed | 14 / 12 | 0.19 | 0.93 |

### C.4 Time

**SWE-EVO, agent wall-clock time per release** (excluding grading; two releases ran at a time on one machine, with tools in Docker; timeouts counted at 60 minutes).

| Arm | Median min | Mean min | Total h | Timeouts |
|---|---|---|---|---|
| Full, round 1 | 6.4 | 9.4 | 4.1 | 0 |
| Full, round 2 | 6.6 | 10.3 | 4.5 | 0 |
| olplus, round 1 | 4.9 | 8.2 | 3.6 | 0 |
| olplus, round 2 | 7.2 | 10.0 | 4.3 | 0 |
| Compaction plus memory 64k | 6.3 | 13.8 | 6.0 | 1 |
| Compaction plus memory 32k | 8.5 | 18.2 | 7.9 | 4 |
| Compaction 32k | 5.5 | 5.8 | 2.5 | 0 |
| Naive offload | 7.5 | 17.4 | 7.6 | 3 |

Paired per release: olplus was faster than full context on 20 of 26 releases in round 1 (p = 0.004, median ratio 0.84) and on 10 of 26 in round 2 (p = 0.26, median ratio 1.09); pooled, 15 of 26 (p = 0.33, median ratio 0.99).

**Continuous LongMemEval-S, time from question to answer** (seconds): full 4.4 median (4.9 mean); offload 32k 8.6 (9.6); compaction plus memory 18.2 (20.6); rolling summary 3.7 (3.9); compaction 17.5 (17.8); near-zero window 8.0 (9.3).

## Appendix D. Reproduction

### D.1 Arm settings

**Continuous LongMemEval** (`scripts/lme/continuous.ts`).

| Arm | Context policy | Tools |
|---|---|---|
| Full | No limit | None |
| Compaction 32k | pi compaction at 32k, keeping 12k | None |
| Rolling summary | Summary updated every 20k tokens; summary plus 12k recent tokens | None |
| Compaction plus memory 32k | pi compaction at 32k, keeping 12k | `sessions_query` |
| Offload 16k / 32k / 64k | *H* = 16k / 32k / 64k, *L* = *H*/2; recent window 40% of *L* (at most 12k); stub marker; tool output over 2,000 characters stubbed; user messages in the marker within 20% of *L* (at most 6k); first user message not pinned | `sessions_query` |
| Near-zero window | *H* = 32k, *L* = 1k, no user messages in the marker | `sessions_query` |
| Retrieval only (sql2, sql3) | Fresh session, no history in context; SQL guide version 2 or 3 | `sessions_query` |

The recall cue (A.4) was introduced on 10 December 2026, after the Luna S-dev offload runs of Table 1. The runs that include it are all Sol and Haiku runs, the M runs marked "cue", the preference runs marked "recall cue" and the §7 runs.

**SWE-EVO and SWE-bench** (`scripts/swe/run.ts`). All arms have pi's `read`, `bash`, `edit` and `write` tools, routed into the task container.

| Arm | Context policy | Extra tools |
|---|---|---|
| Full | No limit | None |
| Naive offload (off32) | *H* = 32k, *L* = 16k, recent window 6.4k, stub marker, task pinned | `sessions_query` |
| olplus | Outline marker (1.5k-token outline, files-changed list), *H* = 64k initially, then from cost (*w/r* = 12.5, at most 128k), *L* = 32k, old command output over 4k characters trimmed, task and pins kept, work-item prompt | `sessions_query`, `memory_pin`, `memory_unpin` |
| Compaction 32k | pi compaction at 32k, keeping 16k | None |
| Compaction plus memory 32k | pi compaction at 32k, keeping 16k | `sessions_query` |
| Compaction plus memory 64k | pi compaction at 64k, keeping 32k; task re-inserted after each summary; work-item prompt | `sessions_query` |

### D.2 Commands

Software: pi coding agent 1.8.0 (`@earendil-works/pi-coding-agent`), Node 22.19 or later (for `node:sqlite`), Docker, and SWE-EVO's fork of the SWE-bench harness for grading. Models are called through OpenRouter (`openrouter/openai/gpt-6-luna`, `openrouter/openai/gpt-6.2-sol`, `openrouter/anthropic/claude-haiku-5.5`).

```bash
npm install && npm test

# Continuous LongMemEval (one arm, one run), then grade with the LongMemEval judge
node scripts/lme/continuous.ts --arm off32 --types multi-session,knowledge-update --out results/lmec-s-off32-r1
node scripts/lme/grade.ts --run-dir results/lmec-s-off32-r1          # judge: openai/gpt-4o-2024-08-06, temperature 0

# SWE-EVO: per release, grade the gold patch, run the arms in parallel, grade each arm
EV=<python with SWE-EVO's SWE-bench fork> ARMS="full olplus" LIST=data/swe/evo-all26.txt CAP=20 bash scripts/swe/evo.sh
SUF=-r2 ARMS="full olplus" LIST=data/swe/evo-all26.txt bash scripts/swe/evo.sh      # a repeat round under new run ids

# SWE-bench Verified, hard 30
bash scripts/swe/hard.sh

# Tables in this paper
node scripts/paper-tables.ts      # chat tables and McNemar tests
node scripts/paper-cost.ts        # repricing, paired cost and time tests
```

Results are in `results/<run>/` (`runs/<id>.json` per question or release, `summary.json`). The SWE-EVO grades used in the paper, with the regrades below, are collected in `results/swe-evo-olplus-wide-summary.json`. Code and results: <https://github.com/restspace/memory-context>, tag `paper-v1`, commit `75187f376eb4cf3ea0c13a581ab8f6cfd48796f6`.

### D.3 Grading notes

- **Contamination guard.** Before the agent starts, every git ref but `HEAD` is deleted and unreachable objects are pruned. We check that nothing outside `HEAD`'s ancestry survives, including the release's end commit. The container has no network. Grading uses a fresh container from the same image.
- **Patch clashes.** Patches lose their `.github/` changes before grading, for every arm, because agents edited CI workflows that the hidden test patch also changes (dvc 2.8.2). On dvc 2.7.3 the agent's edit to `test_requirements.txt`, which the test patch renames, is also removed; every arm then scores 0 or 1 of 4.
- **Stale reports.** The grader returns a stored report for a run id and release it has graded before, without grading the new patch. The driver deletes any stored report before grading, and repeat rounds use their own run ids. Two olplus round-2 dask grades were found stale and regraded under a fresh run id.
- **Mode-only changes.** File-mode-only changes are stripped from collected patches.
- **Disk guard.** A watchdog stops a run, and removes its containers, if free disk space or Docker's disk image crosses a set limit.
