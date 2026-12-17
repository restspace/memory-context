# Accuracy review of paper.md

16 December 2026 · Line references use the working draft on this date. I checked stored results, code and sources without rerunning models, judges or Docker tests. The draft and PDF are unchanged.

## Main conclusion

The recorded costs support a saving in both domains. The strongest evidence for similar accuracy is the chat comparison. The coding experiments leave substantial uncertainty about accuracy. I would revise the title, abstract, contributions, §§5–6, limitations and conclusion before relying on the parity claim.

Suggested title — **Context as a view over a searchable log reduces recorded costs in conversational memory and long-horizon coding**

Suggested results wording

> On 211 LongMemEval-S development questions, Luna offload averaged 187 correct across two runs, equal to the single full-context run, at 23% of its cost. On 26 SWE-EVO releases, tuned offload reduced total recorded cost by 25% and 19% in two rounds. The paired cost comparison across all 26 releases gave p = 0.042. On the 20 releases outside tuning, pooled cost fell 18.5% (p = 0.287). Coding scores varied substantially between rounds, so these runs do not establish equivalent accuracy.

## Results that change the interpretation

### 1. Separate tuning from testing in the cost claim

Lines 11, 217–231, 299–300 and 772. I reproduced Table 4 from per-release token counts. I averaged each release's two rounds before the two-sided Wilcoxon signed-rank test, with tie and continuity corrections as implemented in `scripts/paper-cost.ts`. Savings use ratios of totals.

| Releases | Round 1 saving | Round 2 saving | Pooled saving | Cheaper | Paired p |
|---|---:|---:|---:|---:|---:|
| All 26, including tuning | 25.3% | 19.3% | 22.2% | 17/26 | 0.0422 |
| 20 outside tuning | 19.1% | 18.0% | 18.5% | 12/20 | 0.2873 |

The direction survives all five price schedules on the 20 releases. Their p-values range from 0.271 to 0.563. The all-release test describes the sample and includes policy development data. The 20-release result is less precise. The six tuning releases are not the six largest by test count. Name the selection variable or call them the six tuning releases.

### 2. Report the benchmark's regression-aware metrics alongside raw counts

Lines 124–125, 199–215, 255–262 and 670–719. All 26 gold reports resolved and the denominators total 914. All 208 arm-by-release FAIL_TO_PASS counts match the local grade reports after applying the regrade mapping in `results/swe-evo-olplus-wide-summary.json`. The draft describes its custom count correctly. It weights large test suites heavily and gives credit even when previously passing tests fail. [SWE-EVO §3, evaluation metrics](https://arxiv.org/html/2512.18470v6) gives a release zero Fix Rate if any PASS_TO_PASS test fails and otherwise uses the fraction fixed. Here are the results on this local subset, averaging those fractions equally over releases.

| Arm | Raw passes | Releases with regressions | Mean strict Fix Rate | Resolved / 26 |
|---|---:|---:|---:|---:|
| Full 1 | 405 | 8 | 17.28% | 1 |
| Full 2 | 338 | 6 | 21.93% | 2 |
| olplus 1 | 420 | 6 | 25.14% | 3 |
| olplus 2 | 102 | 8 | 22.62% | 2 |
| Naive | 391 | 8 | 19.98% | 2 |
| Compaction 32k | 293 | 4 | 21.27% | 1 |
| Compaction + memory 32k | 294 | 6 | 22.25% | 2 |
| Compaction + memory 64k | 324 | 7 | 26.08% | 3 |

For example, 373 of full round 1's 405 passes came from releases with regressions. The direction of the round 2 comparison changes under strict scoring. Neither the raw counts nor these small samples establish equivalence. The paper gives no equivalence margin or corresponding interval. Report observed differences and uncertainty. The same caution applies to “not slower” at line 250 and the fixed 14-question rule at line 137. McNemar significance depends on the actual number of discordant pairs.

### 3. Define what was held out

Lines 118, 189, 300 and 626. I matched question IDs and exact question text in `lmec-s-off32-r1` and `lmec-s-pref-off32-r1` against `lmec-m-off32-r1`. All 211 + 30 recur in M, covering 48.2% of its 500 questions. Describe M as a longer-history evaluation with overlapping questions. [Wu et al.](https://arxiv.org/html/2410.10813v1) describe S and M as history-length settings and support the 500 sessions and roughly 1.5M tokens. Replace “any window” with a statement about the tested configuration. The runner explicitly disables M full-context runs.

### 4. Avoid attributing bundled changes to one mechanism

Lines 98–104, 161–166, 237–262 and 813. The saved compaction-plus-memory chat prompt includes the recall cue, whereas the paper dates the Luna offload comparison before it. The coding arms change window sizes, task retention, work instructions, tools and marker policy. The comparison cannot establish that re-insertion is necessary, that each change individually paid off, or that the remaining difference is entirely summarisation. The “same guidance” wording should identify these differences. The 1.7× coding comparison uses olplus round 1. It is 1.50× against round 2 and 1.60× against the two-round mean.

## Corrections to numbers and methods

| Draft lines | Finding and suggested edit |
|---|---|
| 203–206, 702, 744 | Use **$3.05** for full r2, **$2.15** for olplus r1 and **$1.48** for compaction 32k. Exact totals are $3.045581, $2.145033 and $1.475790. Appendix C already rounds correctly. |
| 719 | The remaining 18 releases have **129** tests, from 407 − 44 − 234. The listed pass counts are correct. |
| 11, 187, 308 | The tenfold rolling-summary comparison is Luna-specific. Rolling costs $16.16 vs $57.25 full for Sol and $7.05 vs $22.70 for Haiku. Figure 2's claim that rolling costs at least as much as full is false for both. |
| 182, 664 | For 15 wins and 1 loss, exact two-sided p = 0.000519. Both Sol comparisons are below 0.001. The table mixes threshold and rounded notation. |
| 259–260 | Across 26 releases the recorded compaction counts range from **1–149** at 32k and **0–41** at 64k. The six tuning cases span 19–149 and 3–41. The four 32k timeouts span 110–149. |
| 270, 274 | At 0.1× reads and 1× fresh input, 200k vs 20k breaks even. If fresh writes cost 1.25× the threshold is 12.5×. Figure 4's CSV confirms 267 vs 223 calls and seven drops. olplus starts at 4,262 tokens and peaks at 83,676. Qualify the post-cut range. Full's first call has zero cache reads. |
| 63–76, 90–94 | The marker is rebuilt, so including it in the unchanged prefix P is a heuristic. The first cut has no prior growth estimate. The thresholds use rounded character estimates and exclude system and tool overhead. Describe an observed maximum of 104,758 billed prompt tokens for olplus, without promising a hard bound. |
| 9, 63, 288–293 | Narrow “lossless” to retained text for these workloads. `extensions/memory/events.ts` skips system messages, replaces images with labels and serialises calls. The 26 olplus database files do total 18,063,360 bytes. Annual storage, complete deletion, cross-session fidelity and zero extra cost were not measured. |
| 157–162, 799 | `scripts/lme/continuous.ts` uses the last saved cutoff. Its 4.25%, 12.74% and 22.93% count evidence sequence IDs in the retained suffix. Older text may also appear in the marker. `scripts/paper-sizes.py` infers cuts from prompt drops over 20% and measures answer-trajectory prompts, excluding separate summary calls. Several medians omit missing usage, including olplus r1 with 25 peaks. |
| 195, 304 | The skipped-search figure checks out at 43/60. Distinguish recorded errors from confirmed whitespace failures. Counts of errors alone do not identify their cause. |

## Online source checks

All 27 arXiv identifiers in the reference list led to matching titles. I checked the following substantive claims against the linked sources. This does not establish exhaustive novelty or verify every author and venue.

- [Belcak et al. §3.1](https://arxiv.org/html/2611.05306v1) supports the selective-history proposal and the 3.6–7× serving comparison for the profiled models. They also tested selective reading of supplied documents. Limit the novelty claim to reconstructing prior agent messages. [Kumar](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory) supports the raw-log rationale and explicitly describes within-session benchmarks, contrary to line 41's blanket between-session description.
- Lines 25, 55 and 276 misstate [Context Has a Price](https://arxiv.org/html/2611.22238v1). None of 33 configurations was cheaper **throughout** the price range. Digest masking saved 17% in one tenth-price setting. The paper also reports savings without cache discounts. Cache invalidation and extra agent steps both matter.
- Line 41 groups unlike studies. [Sen et al.](https://arxiv.org/abs/2605.15184) compared grep with vectors on 116 LongMemEval questions across harnesses. Cite that narrower result separately from LoCoMo or specialised-memory claims.
- Line 195 should distinguish failure to search from failure to use retrieved details. [Feng et al.](https://arxiv.org/abs/2607.29433) often found successful retrieval. [Scroll appendix D.3](https://arxiv.org/html/2608.21690v1) illustrates misdirected searches on BEAM. Neither establishes the same skipped-search mechanism.
- [LongMemEval repository](https://github.com/xiaowu0162/LongMemEval) confirms the September 2025 cleanup. The [official grader](https://github.com/xiaowu0162/LongMemEval/blob/main/src/evaluation/evaluate_qa.py) supports the GPT-4o snapshot, prompts and temperature. It tests whether the response contains “yes”, while local `grade.ts` checks the start. Describe this implementation difference.
- [Anthropic](https://www.anthropic.com/claude-haiku-5-5) supports the 100k Haiku pricing break. [CompactionBench](https://www.microsoft.com/en-us/research/wp-content/uploads/2026/10/CompactionBench_preprint.pdf) supports the 13.5M, 7.8% and 44.2% figures. [Hermes](https://hermesagent.com/docs/developer-guide/session-storage) confirms message FTS5. The [preprint DOI](https://doi.org/10.5281/zenodo.25240664) and [Cheng DOI](https://doi.org/10.5281/zenodo.21236704) resolve with the expected titles and authors.

## Reproduction and scope

From the repository root run `python paper/check-accuracy.py` with SciPy installed for the grade, cost and overlap checks, and `node scripts/paper-tables.ts` for chat. The latter reproduced the main chat scores and costs. I separately obtained 191/211 and $3.239647 for compaction plus memory and confirmed its exact paired tests. The hard-30 summary gives 15, 13 and 16 solves. The total recorded SWE-EVO spend is $27.025361 across the eight arms. These are retained-run usage costs. No independent invoice reconciliation, failed-attempt accounting, or fresh model evaluation was performed.

Lines 828–857 need a reproducibility update. The [repository](https://github.com/restspace/memory-context) tag `paper-v1` resolves locally to the printed SHA, but lacks `scripts/paper-figures.py`, `scripts/paper-sizes.py` and `data/swe/evo-all26.txt`. The sizes script also requires uncommitted work logs. Publish the release list, input preparation and per-call usage extracts with a matching revision. Use a fresh output path and `PI_MEMORY_OFFLOAD_HINT=0` for the original Luna no-cue arm. The tagged default enables the cue, existing records can be reused, and the grader caches decisions. Set EV for both rounds, replace the machine-specific working directory in `evo.sh`, and document the separate requirements-file regrade. The shell driver filters .github changes only.
