# Related-work notes

Compiled 2026-12-10. Each entry was checked by fetching its arXiv abstract page or arXiv API record, or the official blog or docs page, unless it is marked **UNVERIFIED**. Where a detail (for example a venue) comes only from an arXiv "comments" field, the entry says so. Numbers quoted from papers are the authors' own reported figures.

Format: **Citation** · what it does · how it relates to our paper.

Our claim, for reference: a bounded recent window (16–64k tokens), with every older turn offloaded losslessly to a raw, append-only SQLite FTS5 event log that the agent searches itself with SQL and full-text tools. It matches full context on LongMemEval-S, matches a pure-retrieval agent on LongMemEval-M, beats default coding-agent compaction by a wide margin, and matches a careful rolling fact-preserving summary at about one tenth of the cost. The main remaining failure is that the agent does not search when the answer depends implicitly on past details (preference questions).

---

## 0. Direct inspiration

- **Arjun Kumar. "The bitter lesson for agent memory." Hatchery blog, 2 Dec 2026.** https://hatchery.build/blog/the-bitter-lesson-for-agent-memory
  - The post argues that memory systems lose information when they compress at encoding or consolidation time, because they must guess future queries. Agentic SQL and FTS5 search over an immutable, append-only raw event log (the Tardigrade `sessions` and `log` libraries) defers compression to query time. It reports LongMemEval 94.6% (S) and 92.2% (M), plus DolphinBench, BEAM, LongMemEval-V2 and Continual Learning Bench results. It proposes, but does not evaluate, an L0/L1/L2 cache hierarchy over the log.
  - Relation: we adopt its raw-log-plus-agentic-search design. Our addition is the *bounded live window with eviction into that log* inside one continuing conversation, compared head-to-head with full context, coding-agent compaction and rolling summaries at matched models. The post evaluates the log as a memory store between sessions, not as a replacement for compaction.
- **Lance Martin et al. "The components of agent memory." Anthropic Engineering, 6 Nov 2026.** https://www.anthropic.com/research/components-of-agent-memory
  - The post frames agent memory as transcripts (fast capture) plus offline "dreaming" consolidation into notes and wikis. It reports that wikis combined with search did best on document questions, and suggests transcript search may be a sound foundation with representations layered on top.
  - Relation: it supports "raw transcript plus search" as the foundation. It does not evaluate a bounded window or compaction on LongMemEval.

---

## 1. Virtual context and paging memory

- **Charles Packer, Sarah Wooders, Kevin Lin, Vivian Fang, Shishir G. Patil, Ion Stoica, Joseph E. Gonzalez. "MemGPT: Towards LLMs as Operating Systems." arXiv:2310.08560, 2023.** https://arxiv.org/abs/2310.08560
  - MemGPT applies OS-style virtual memory to LLMs. The main context holds a FIFO message queue. At about 70% of the window, a "memory pressure" warning fires. At 100%, about 50% of messages are evicted and folded into a *recursive summary*. Evicted messages are kept indefinitely in *recall storage* and are readable through paginated search functions (`conversation_search`). Archival storage uses pgvector embeddings. It is evaluated on MSC-based deep memory retrieval against a summary-of-prior-sessions baseline, plus document QA and nested KV retrieval.
  - Relation: **this is the closest conceptual ancestor.** MemGPT also uses a bounded FIFO window, lossless eviction to a searchable message store, and agent-invoked search. Differences: MemGPT keeps an in-context recursive summary and editable core memory as well, so it is not raw-log-only. Its recall search method is not specified in the paper. It was not evaluated against full context or coding-agent compaction on LongMemEval-S or M, and it had no cost comparison against a rolling summary.
- **Letta documentation: memory and base tools.** https://docs.letta.com/guides/agents/memory ; https://docs.letta.com/guides/agents/base-tools (base-tools page seen only through search results, **partly UNVERIFIED**)
  - Letta (the productized MemGPT) persists all messages in a database and exposes older ones through retrieval tools. According to the base-tools page, `conversation_search` is hybrid: text matching plus semantic similarity. Messages are compacted or evicted from the window.
  - Relation: it is the same window-plus-recall pattern in production. Search is hybrid or embedding-backed rather than raw FTS5 plus SQL, and there is no published LongMemEval comparison against full context or compaction.
- **Kevin Lin, Charlie Snell, Yu Wang, Charles Packer, Sarah Wooders, Ion Stoica, Joseph E. Gonzalez. "Sleep-time Compute: Beyond Inference Scaling at Test-time." arXiv:2504.13171, 2025.** https://arxiv.org/abs/2504.13171
  - The model "thinks" offline about a context before queries arrive, to cut test-time compute.
  - Relation: it is the opposite design choice (compute at write time). We defer all processing to query time.
- **Jiazheng Kang, Mingming Ji, Zhe Zhao, Ting Bai. "Memory OS of AI Agent" (MemoryOS). arXiv:2506.06326, 2025.** https://arxiv.org/abs/2506.06326
  - MemoryOS is a hierarchical short-, mid- and long-term storage OS for agent memory, with update, retrieval and generation modules.
  - Relation: it is an OS-paging successor with an LLM-processed hierarchy. We keep a single raw tier.
- **Alex L. Zhang, Tim Kraska, Omar Khattab. "Recursive Language Models." arXiv:2512.24601, 2025.** https://arxiv.org/abs/2512.24601
  - RLMs treat long prompts as an external environment (a REPL variable) that the model inspects and recursively calls itself over. They handle inputs about 100x beyond the context window.
  - Relation: the same "context as environment, model navigates it" philosophy, applied to single long inputs rather than an evolving conversation with eviction.
- **Clint Ehrlich, Theodore Blackman. "LCM: Lossless Context Management." arXiv:2605.04050 (v1 dated 14 Feb 2026).** https://arxiv.org/abs/2605.04050
  - LCM is a deterministic engine that compacts older messages into a hierarchical summary DAG while retaining lossless pointers to every original message, reachable through `lcm_grep` and `lcm_expand` according to the paper text seen in search. It beats Claude Code on OOLONG from 32K to 1M tokens with Opus 4.6.
  - Relation: **close.** It has lossless retention plus agent-reachable originals, compared against Claude Code. Differences: it keeps summaries in context (it is summary-first), it is evaluated on OOLONG rather than conversational memory or LongMemEval, and there is no full-context or rolling-summary cost comparison.

---

## 2. Long-term conversational memory benchmarks

- **Di Wu, Hongwei Wang, Wenhao Yu, Yuwei Zhang, Kai-Wei Chang, Dong Yu. "LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory." In *ICLR 2025*. arXiv:2410.10813.** https://arxiv.org/abs/2410.10813 ; ICLR poster: https://iclr.cc/virtual/2025/poster/28290 ; code: https://github.com/xiaowu0162/LongMemEval
  - The benchmark has 500 questions over five abilities: information extraction, multi-session reasoning, temporal reasoning, knowledge updates and abstention. Question types include single-session-user, single-session-assistant, single-session-preference, multi-session, knowledge-update and temporal-reasoning. LongMemEval_S has about 115k tokens (about 40 sessions) per history. LongMemEval_M has about 500 sessions per history and is too long for full-context evaluation. An oracle split is also provided. The paper also proposes indexing, retrieval and reading design choices: session decomposition, fact-augmented keys and time-aware query expansion.
  - **License:** the GitHub repository code is **MIT**. The Hugging Face dataset `xiaowu0162/longmemeval-cleaned` (https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned) is also listed as **MIT**. The repository README does not state a separate dataset license.
  - **Version note:** in September 2025 the authors released a *cleaned* version that removes noisy history sessions which interfered with answer correctness. Its splits are `longmemeval_s_cleaned`, `longmemeval_m_cleaned` and `longmemeval_oracle`. State which version was used.
  - The repository's BibTeX is `@article{wu2024longmemeval, ..., eprint={2410.10813}}`. For the paper, cite the ICLR 2025 version.
  - Relation: it is our primary benchmark (S for the full-context comparison, M for retrieval-scale).
- **Di Wu, Zixiang Ji, Asmi Kawatkar, Bryan Kwan, Jia-Chen Gu, Nanyun Peng, Kai-Wei Chang. "LongMemEval-V2: Evaluating Long-Term Agent Memory Toward Experienced Colleagues." arXiv:2605.12493, 2026 ("Work in Progress").** https://arxiv.org/abs/2605.12493
  - It extends LongMemEval to agent trajectories and experience rather than chat.
  - Relation: possible future evaluation. The Hatchery post reports results on it.
- **Adyasha Maharana, Dong-Ho Lee, Sergey Tulyakov, Mohit Bansal, Francesco Barbieri, Yuwei Fang. "Evaluating Very Long-Term Conversational Memory of LLM Agents" (LoCoMo). arXiv:2402.17753, 2024.** https://arxiv.org/abs/2402.17753 ; https://snap-research.github.io/locomo/
  - LoCoMo has very long multi-session dialogues (about 300 turns and 9K tokens on average, up to 35 sessions), with QA, event summarization and multimodal dialogue tasks.
  - Relation: it is a widely used benchmark, but short enough (about 9K tokens) to fit in our window. Venue: ACL 2024 is commonly cited, but the project page lists only the arXiv preprint (**venue UNVERIFIED**).
- **Jing Xu, Arthur Szlam, Jason Weston. "Beyond Goldfish Memory: Long-Term Open-Domain Conversation" (Multi-Session Chat, MSC). arXiv:2107.07567, 2021.** https://arxiv.org/abs/2107.07567
  - MSC is a multi-session human-human chat dataset, used in early long-term memory work. MemGPT's deep memory retrieval (DMR) task is built on it.
  - Relation: historical benchmark. Publication at ACL 2022 is widely cited but was not confirmed by fetch (**venue UNVERIFIED**).
- **Mohammad Tavakoli, Alireza Salemi, Carrie Ye, Mohamed Abdalla, Hamed Zamani, J Ross Mitchell. "Beyond a Million Tokens: Benchmarking and Enhancing Long-Term Memory in LLMs" (BEAM). arXiv:2510.27246, 2025.** https://arxiv.org/abs/2510.27246
  - BEAM is a long-term memory benchmark at scales up to 10M tokens.
  - Relation: a natural next scale test beyond LongMemEval-M. Scroll and Hatchery report on it.
- **Yuanzhe Hu, Yu Wang, Julian McAuley. "Evaluating Memory in LLM Agents via Incremental Multi-Turn Interactions" (MemoryAgentBench). arXiv:2507.05257, 2025.** https://arxiv.org/abs/2507.05257
  - It evaluates memory agents under incremental, multi-turn ingestion.
  - Relation: its incremental setting resembles our continuous offload setting more closely than static LongMemEval QA does.

---

## 3. Agent memory systems

- **Joon Sung Park, Joseph C. O'Brien, Carrie J. Cai, Meredith Ringel Morris, Percy Liang, Michael S. Bernstein. "Generative Agents: Interactive Simulacra of Human Behavior." arXiv:2304.03442, 2023.** https://arxiv.org/abs/2304.03442 (UIST 2023 venue not confirmed by fetch, **venue UNVERIFIED**)
  - It introduces a natural-language *memory stream* of all observations, retrieved by recency, importance and relevance, plus periodic reflection.
  - Relation: an early raw-observation log. Retrieval is automatic and embedding-scored, not agent-issued SQL or FTS, and there is no bounded-window eviction.
- **Wanjun Zhong, Lianghong Guo, Qiqi Gao, He Ye, Yanlin Wang. "MemoryBank: Enhancing Large Language Models with Long-Term Memory." arXiv:2305.10250, 2023.** https://arxiv.org/abs/2305.10250 (AAAI 2024 venue not confirmed by fetch, **venue UNVERIFIED**)
  - It stores conversations plus summaries and user portraits, with Ebbinghaus-style forgetting.
  - Relation: lossy by design (forgetting and summaries). We never forget.
- **Prateek Chhikara, Dev Khant, Saket Aryan, Taranjeet Singh, Deshraj Yadav. "Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory." arXiv:2504.19413, 2025.** https://arxiv.org/abs/2504.19413
  - Mem0 uses LLM-based extraction and update of salient facts (and a graph variant), retrieved per query. It is evaluated on LoCoMo against full context and other systems.
  - Relation: the canonical encode-time extraction system that our approach argues against.
- **Preston Rasmussen, Pavlo Paliychuk, Travis Beauvais, Jack Ryan, Daniel Chalef. "Zep: A Temporal Knowledge Graph Architecture for Agent Memory." arXiv:2501.13956, 2025.** https://arxiv.org/abs/2501.13956 ; blog: https://www.getzep.com/blog/state-of-the-art-agent-memory/ (22 Jan 2025)
  - Zep uses Graphiti, a bitemporal knowledge graph built from episodes. On LongMemEval-S it reports 71.2% against 60.2% for full context with gpt-4o, and 63.8% against 55.4% with gpt-4o-mini, using about 1.6k against 115k context tokens and about 90% lower latency.
  - Relation: it shows that full context on S is beatable with older models. We show parity with full context with a far simpler, lossless store.
- **Wujiang Xu, Zujie Liang, Kai Mei, Hang Gao, Juntao Tan, Yongfeng Zhang. "A-MEM: Agentic Memory for LLM Agents." NeurIPS 2025 (per arXiv comment). arXiv:2502.12110.** https://arxiv.org/abs/2502.12110
  - A-MEM builds Zettelkasten-style linked notes that the LLM creates and evolves.
  - Relation: an "agentic" memory at write time. Our agency is at read time only.
- **Chris Latimer, Nicolò Boschi, Andrew Neeser, Chris Bartholomew, Gaurav Srivastava, Xuan Wang, Naren Ramakrishnan. "Hindsight is 20/20: Building Agent Memory that Retains, Recalls, and Reflects." arXiv:2512.12818, 2025.** https://arxiv.org/abs/2512.12818
  - Hindsight is a memory system with retain, recall and reflect operations. Others cite it as state of the art on LongMemEval-S (94.6%) and BEAM.
  - Relation: a strong structured baseline to cite for LongMemEval-S numbers.
- **Mastra Observational Memory. Tyler Barnes, "Observational Memory: 95% on LongMemEval," Mastra Research, 9 Feb 2026 (updated 17 Feb).** https://mastra.ai/research/observational-memory ; docs: https://mastra.ai/docs/memory/observational-memory
  - An Observer turns raw messages into dated, prioritized observations once unobserved messages exceed about 30k tokens. A Reflector condenses the observations past about 40k tokens. Raw messages are *replaced*, and the docs do not describe them as searchable. It reports 94.87% on LongMemEval-S (gpt-5-mini) and 84.23% (gpt-4o) against 60.20% for full context with gpt-4o, with an average context of about 30k tokens.
  - Relation: **the closest non-lossless analogue.** It also keeps a bounded window (about 30k) on LongMemEval-S, but compresses evicted content into observations. It is essentially a strong rolling fact-preserving summary, which is the baseline class we match at about a tenth of the cost.
- **LangMem (LangChain).** https://langchain-ai.github.io/langmem/
  - A library for extracting semantic, episodic and profile memories, with `manage_memory` and `search_memory` tools. It runs in the hot path or in the background, and includes short-term message-history summarization.
  - Relation: extraction-based. Its agent-callable search tools resemble ours, but they search extracted memories rather than a raw log.
- **Codex memories (OpenAI Codex CLI).** https://github.com/openai/codex/tree/main/codex-rs/memories
  - A background two-phase pipeline. It writes per-rollout `raw_memory` and `rollout_summary`, then consolidates them into `MEMORY.md`, `memory_summary.md` and skills under a git-tracked folder.
  - Relation: summary-based memory across sessions. The Hatchery post describes Codex as "hybrid summaries with linked raw transcripts", but the README does not describe raw-transcript links (that detail is **UNVERIFIED**).
- **Hermes Agent (Nous Research): session storage.** https://hermesagent.com/docs/developer-guide/session-storage
  - All messages are stored in SQLite with FTS5 (`messages_fts`, plus a trigram table). A `session_search` tool searches past sessions. Context compression either splits sessions (linked by `parent_session_id`) or archives old rows as `active=0` without deleting them.
  - Relation: **production precedent for nearly our exact substrate** (compression plus archived rows in SQLite FTS5 plus an agent search tool). There is no published evaluation, and the live context is still compressed rather than a pure recent window.
- **Joshua Adler, Guy Zehavi. "Storage Is Not Memory: A Retrieval-Centered Architecture for Agent Recall" (True Memory). arXiv:2605.04897, 2026 (tech report).** https://arxiv.org/abs/2605.04897
  - It stores events verbatim in a single SQLite file and uses a multi-stage retrieval pipeline, with no vector DB or GPU. It reports LoCoMo 93.0%, LongMemEval 87.8% and BEAM-1M 76.6%.
  - Relation: the same "verbatim SQLite store, defer extraction" thesis, but with a fixed retrieval pipeline rather than agentic search and no bounded-window comparison.
- **Donghua Cai, Yongheng Deng, Yifei Wang, Zijun Shen, Ju Ren. "Beyond Memory Construction: Rethinking Memory Access for LLM-based Conversational Agents" (Threader). arXiv:2609.33226, 2026.** https://arxiv.org/abs/2609.33226
  - It keeps raw interactions as memory, uses light topic segmentation, and does multi-view retrieval at query time.
  - Relation: it shares the "raw interactions, invest in access" thesis. Its retrieval is non-agentic.
- **Gaurav Dadhich. "Agentic Context Management: Solving Agent Memory and Cost by Treating Them as Lifecycle and Architecture Problems." arXiv:2607.21503, 2026.** https://arxiv.org/abs/2607.21503
  - A position and system paper (Maximem Synap). It argues that naive accumulation costs grow quadratically and crude summarization hits an "accuracy cliff". It reports 92% on LongMemEval and 93.2% on LoCoMo.
  - Relation: it makes the same cost-versus-fidelity argument, but uses an extraction and consolidation pipeline rather than a raw log.

---

## 4. Long-context degradation

- **Nelson F. Liu, Kevin Lin, John Hewitt, Ashwin Paranjape, Michele Bevilacqua, Fabio Petroni, Percy Liang. "Lost in the Middle: How Language Models Use Long Contexts." TACL (accepted 2023 per arXiv comment). arXiv:2307.03172.** https://arxiv.org/abs/2307.03172
  - Accuracy is U-shaped in the position of relevant information. Mid-context facts are used poorly.
  - Relation: motivates keeping the live window small.
- **Cheng-Ping Hsieh, Simeng Sun, Samuel Kriman, Shantanu Acharya, Dima Rekesh, Fei Jia, Yang Zhang, Boris Ginsburg. "RULER: What's the Real Context Size of Your Long-Context Language Models?" COLM 2024. arXiv:2404.06654.** https://arxiv.org/abs/2404.06654
  - Synthetic tasks show that effective context is much shorter than claimed context.
  - Relation: same motivation.
- **Ali Modarressi, Hanieh Deilamsalehy, Franck Dernoncourt, Trung Bui, Ryan A. Rossi, Seunghyun Yoon, Hinrich Schütze. "NoLiMa: Long-Context Evaluation Beyond Literal Matching." ICML 2025. arXiv:2502.05167.** https://arxiv.org/abs/2502.05167
  - Performance collapses with length when the needle shares little lexical overlap with the question.
  - Relation: a double-edged result for us. It motivates retrieval over long context, but it also flags the limit of *lexical* (FTS) search when question and evidence share no words. This is relevant to our preference-question failures.
- **Kelly Hong, Anton Troynikov, Jeff Huber. "Context Rot: How Increasing Input Tokens Impacts LLM Performance." Chroma Technical Report, 14 July 2025.** https://www.trychroma.com/research/context-rot
  - It tests 18 LLMs and finds reliability degrades with input length, worsened by low needle similarity and distractors. On 306 LongMemEval_S prompts, focused inputs of about 300 tokens beat full inputs of about 113k tokens for every model.
  - Relation: direct evidence on LongMemEval_S that a small context plus targeted evidence can beat full context.
- **Kuan Wang. "MemDelta: Controlled Baselines and Hidden Confounds in Agent Memory Evaluation." arXiv:2606.29914, 2026.** https://arxiv.org/abs/2606.29914
  - A controlled protocol on LongMemEval-S. Verbatim RAG scores 47.2% against 49.8% for full context with GPT-4o-mini, but the ranking flips across model families: Sonnet refuses 63% of full-context queries. Embedding choice alone shifts accuracy by 6.2 points.
  - Relation: a methodological warning. Our full-context parity claim should be reported per model, with matched readers and judges.

---

## 5. Context compaction and summarization

**Industry, coding agents**

- **Anthropic (Rajasekaran, Dixon, Ryan, Hadfield et al.). "Effective context engineering for AI agents." Anthropic Engineering, 29 Sep 2025.** https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents
  - Covers context rot as a finite "attention budget"; compaction (summarize near the limit, then restart); tool-result clearing as light compaction; structured note-taking (NOTES.md); just-in-time retrieval through tools; and sub-agents.
  - Relation: describes the compaction baseline we beat, and endorses just-in-time agentic retrieval, which we apply to the agent's own history.
- **Anthropic. "Managing context on the Claude Developer Platform" (context editing and memory tool). 29 Sep 2025.** https://claude.com/blog/context-management
  - Context editing auto-clears stale tool calls and results. The memory tool is a client-side, file-based memory directory. Internal agentic-search eval: memory plus context editing gives +39%, context editing alone +29%, and context editing cuts tokens by 84% in a 100-turn eval.
  - Relation: it clears *tool results*, which is lossy and leaves no searchable record. Its memory is agent-written notes, not a raw log.
- **Claude Code documentation: auto-compaction and `/compact`.** https://code.claude.com/docs/en/costs
  - Auto-compaction summarizes conversation history as it approaches the auto-compact window. `/compact <instructions>` and "Compact instructions" in CLAUDE.md steer the summary. Compaction is itself a large request.
  - Relation: our "default coding-agent compaction" baseline class.
- **OpenAI API: Compaction guide (Responses API `context_management.compact_threshold`, `/responses/compact`).** https://developers.openai.com/api/docs/guides/compaction
  - Server-side compaction returns an opaque, *encrypted* compaction item that carries prior state forward. A standalone stateless `/responses/compact` endpoint also exists. The examples use a 200k threshold. The page does not mention Codex explicitly. A Vercel AI Gateway page (third party) says Codex calls this endpoint.
  - Relation: an opaque lossy summary. The original turns are not recoverable by the model.
- **pi coding agent: compaction reference.** https://pi.dev/docs/latest/compaction (seen through search results and the npm-packaged docs; **partly UNVERIFIED**)
  - Auto-compaction triggers when context exceeds the window minus a 16,384-token reserve. It keeps about 20k recent tokens and summarizes older ones with a structured prompt, passing in the previous summary (an iterative rolling summary).
  - Relation: our repo's "pi compaction" baseline.
- **Microsoft. "Benchmarking Long-Horizon Agent Context Compaction with CompactionBench." Preprint, Oct 2026.** https://www.microsoft.com/en-us/research/wp-content/uploads/2026/10/CompactionBench_preprint.pdf ; https://www.preprints.org/manuscript/202611.0780 (**UNVERIFIED**: preprints.org was blocked by bot protection and the PDF was not fetched. Details come from search snippets.)
  - Reportedly finds that over ten frontier coding benchmarks barely trigger compaction. In GitHub Copilot, compaction occurs in 7.8% of sessions, but those sessions account for 44.2% of tokens.

**Research**

- **Qingyue Wang, Yanhe Fu, Yanan Cao, Shuai Wang, Zhiliang Tian, Liang Ding. "Recursively Summarizing Enables Long-Term Dialogue Memory in Large Language Models." *Neurocomputing* (per arXiv comment). arXiv:2308.15022.** https://arxiv.org/abs/2308.15022
  - Recursively updates a memory summary across dialogue sessions.
  - Relation: the canonical rolling-summary method. Our "roll32" baseline is a modern fact-preserving instance of it.
- **Kuang-Huei Lee, Xinyun Chen, Hiroki Furuta, John Canny, Ian Fischer. "A Human-Inspired Reading Agent with Gist Memory of Very Long Contexts" (ReadAgent). arXiv:2402.09727, 2024.** https://arxiv.org/abs/2402.09727
  - Paginates text, stores gist memories, and looks up the original pages on demand.
  - Relation: **structurally similar** (compressed view plus on-demand lookup of originals) for static documents. We keep a raw recent window instead of gists, and the content is conversational.
- **Howard Chen, Ramakanth Pasunuru, Jason Weston, Asli Celikyilmaz. "Walking Down the Memory Maze: Beyond Context Limit through Interactive Reading" (MemWalker). arXiv:2310.05029, 2023.** https://arxiv.org/abs/2310.05029
  - Builds a summary tree and lets the agent navigate it.
  - Relation: agent-navigated memory, but over a lossy summary tree.
- **Minki Kang, Wei-Ning Chen, Dongge Han, Huseyin A. Inan, Lukas Wutschitz, Yanzhi Chen, Robert Sim, Saravan Rajmohan. "ACON: Optimizing Context Compression for Long-horizon LLM Agents." ICML 2026 (per arXiv comment). arXiv:2510.00615.** https://arxiv.org/abs/2510.00615
  - Optimizes compression guidelines for agent histories and observations.
  - Relation: makes compaction better. We avoid relying on it.
- **Xixi Wu et al. "ReSum: Unlocking Long-Horizon Search Intelligence via Context Summarization." arXiv:2509.13313, 2025.** https://arxiv.org/abs/2509.13313
  - Periodic summarization to extend web-search agents.
  - Relation: a summarization baseline in agentic search.
- **Jeanne Salle, Hardik Bhatnagar, Matthias Bethge, Sahar Abdelnabi, Maksym Andriushchenko. "Benchmarks Are Surprisingly Compaction-Friendly." arXiv:2610.31778, 2026 (v2 20 Nov 2026).** https://arxiv.org/abs/2610.31778
  - Tests five compaction strategies in OpenCode on PaperBench, ProgramBench and PostTrainBench, including a variant that offloads to disk. No method beat default self-summarization. Compaction silently drops constraints: about a third of anti-cheating rules are lost at the first summary. Benchmarks are "compaction-friendly" because progress lives on disk.
  - Relation: it explains why compaction looks fine on coding benchmarks and fails on conversational memory, where the conversation *is* the only record. That is our setting.
- **Matthias Busch, Marius Tacke, Roland C. Aydin, Christian Feiler, Christian J. Cyron. "CTXAgent – Self-Controlled Context Management of LLM Agents." arXiv:2610.34425, 2026.** https://arxiv.org/abs/2610.34425
  - The model decides when to compact and what to hand off, using two tools. With Opus 5.5 it matches Claude Code while costing 34–49% less.
  - Relation: model-controlled compaction that is still lossy.
- **Guanghui Min, Chen Chen. "Prune the Summary, Not the History: Source-Judged Compaction for Long-Horizon Agents." arXiv:2610.20927, 2026.** https://arxiv.org/abs/2610.20927
  - Summaries mix environment facts with compressor-written reasoning. 83% of failed runs trace to acting on unsupported summary entries.
  - Relation: evidence for summary-induced hallucination, which raw logs avoid.
- **Felix Woolford, Keisuke Suzuki. "Wait... what was I doing? How Context Compaction Methods Shape a Coding Agent's Task Continuity." arXiv:2611.38421, 2026.** https://arxiv.org/abs/2611.38421
  - Compares compaction designs in the pi harness and finds that compaction disrupts task direction.
  - Relation: further evidence against default pi compaction.
- **Andrew Semenov, Svyatoslav Dorofeev. "Beyond Compaction: Structured Context Eviction for Long-Horizon Agents" (CWL). arXiv:2606.11213, 2026.** https://arxiv.org/abs/2606.11213
  - The agent annotates typed, dependency-linked episodes. An LLM-free policy evicts the most recoverable ones under a budget. It keeps user turns. It reports 89 sequential tasks over 80M tokens with no accuracy loss.
  - Relation: bounded-budget eviction instead of summarization. Evicted content is assumed recoverable from the *environment*, not from a searchable log, and it is evaluated on agentic tasks rather than LongMemEval.
- **Jiayi Chen et al. "CompAct-Bench: A Benchmark for Working-Context Compaction in Long-Horizon Agent Tasks." arXiv:2611.25673, 2026.** https://arxiv.org/abs/2611.25673 ; **Ritul Satish, Prasoon Sinha, Akiho Kawada, Neeraja J. Yadwadkar. "Beyond Token Savings: A Systematic Study of Context Compression in LLM Agents." arXiv:2609.32961, 2026.** https://arxiv.org/abs/2609.32961
  - Compaction benchmarks and systematic studies on agent and SWE tasks.
  - Relation: background on compaction evaluation.

---

## 6. Retrieval versus long context

- **Peng Xu, Wei Ping, Xianchao Wu, Lawrence McAfee, Chen Zhu, Zihan Liu, Sandeep Subramanian, Evelina Bakhturina, Mohammad Shoeybi, Bryan Catanzaro. "Retrieval meets Long Context Large Language Models." ICLR 2024. arXiv:2310.03025.** https://arxiv.org/abs/2310.03025
  - A 4K-context model with retrieval matches a 16K long-context model, and retrieval helps even long-context models.
  - Relation: an early version of the "small window plus retrieval ≈ long context" result.
- **Zhuowan Li, Cheng Li, Mingyang Zhang, Qiaozhu Mei, Michael Bendersky. "Retrieval Augmented Generation or Long-Context LLMs? A Comprehensive Study and Hybrid Approach" (Self-Route). EMNLP 2024 Industry Track. arXiv:2407.16833.** https://arxiv.org/abs/2407.16833
  - Long context beats RAG when resources allow, but RAG is far cheaper. Self-Route lets the model choose between them per query.
  - Relation: the same accuracy-versus-cost framing. Our agent "self-routes" by deciding whether to search.
- **Xinze Li, Yixin Cao, Yubo Ma, Aixin Sun. "Long Context vs. RAG for LLMs: An Evaluation and Revisits." arXiv:2501.01880, 2024.** https://arxiv.org/abs/2501.01880
  - A re-evaluation in which long context often wins on QA, while RAG wins on dialogue-style and fragmented queries.
  - Relation: context for our parity claim.
- **Yongjie Zhou, Shuai Wang, Bevan Koopman, Guido Zuccon. "Do Conversational Agents Need Explicit Memory? A Controlled Comparison with Raw-History Retrieval." arXiv:2610.24671, 2026.** https://arxiv.org/abs/2610.24671
  - Six explicit memory systems against raw-history RAG on LongMemEval-S and BEAM-100K. There is "no consistent advantage over strong raw-history RAG baselines", and memory construction loses evidence.
  - Relation: strong support for raw-history retention.
- **Xuan He et al. (11 authors incl. Jiawei Han, ChengXiang Zhai). "Memory Tax: Dissecting the Net Value of Agent Memory." arXiv:2610.34073, 2026.** https://arxiv.org/abs/2610.34073
  - Many dedicated memory systems underperform naive RAG. The paper decomposes net value into "memory benefit" and "memory tax". According to search snippets, its full-context baseline on LongMemEval-s truncates the earliest units when they overflow (**that detail is UNVERIFIED**).
  - Relation: same thesis. If the truncation detail holds, its truncated full-context baseline is effectively a bounded window *without* offload, which is a useful ablation contrast.
- **Zhuoshi Pan et al. "On Memory Construction and Retrieval for Personalized Conversational Agents" (SeCom). arXiv:2502.05589, 2025.** https://arxiv.org/abs/2502.05589
  - Memory-unit granularity (turn, session or summary) matters, and compression aids retrieval denoising.
  - Relation: relevant to our choice of turn-level FTS rows.

---

## 7. Agentic search with lexical (BM25, grep, FTS) tools

- **Ruizhe Li, Licheng Zhang, Benfeng Xu, Mingxuan Du, Zheren Fu, Weidong Chen. "When Your Agent Opens the Chat App: Agent-Controlled Search over Raw Chat Logs Rivals Structured Memory" (ReFind). arXiv:2608.12888, 2026 (v2 16 Aug 2026).** https://arxiv.org/abs/2608.12888
  - A turn-level lexical index over an unmodified archive, with an iterative keyword-search agent and chat-specific controls (session-aware fusion, context expansion, temporal narrowing). It beats HippoRAG 2 and others on MemoryAgentBench. On LongMemEval-S/M with GPT-5-mini it scores 93.2 ± 3.3 and 89.3 ± 6.0 (the search summary reports 50 and 15 question subsets).
  - Relation: **this is essentially our "pure retrieval agent" baseline class**, and it confirms lexical agentic search works on S and M. It has no live window or offload, no full-context or compaction comparison, and small M samples.
- **Sahil Sen, Akhil Kasturi, Elias Lumer, Anmol Gulati, Vamse Kumar Subbiah. "Is Grep All You Need? How Agent Harnesses Reshape Agentic Search." arXiv:2605.15184, 2026.** https://arxiv.org/abs/2605.15184
  - Grep against vector retrieval on 116 LongMemEval questions across a custom harness and the Claude Code, Codex and Gemini CLIs. Grep generally wins, but the harness and tool style matter a lot.
  - Relation: supports lexical tools. It is also a warning that harness effects can dominate.
- **Ziyan Yang, Taiwei Shi, Jieyu Zhao. "Forget Freely, Grep Later: Lossless, Index-Free Memory for Long-Horizon LLM Agents" (GrepMem). arXiv:2611.25123, 2026.** https://arxiv.org/abs/2611.25123
  - See area 8.
- **Letta. "Benchmarking AI Agent Memory: Is a Filesystem All You Need?" Letta blog, 12 Aug 2025.** https://www.letta.com/blog/benchmarking-ai-agent-memory (**UNVERIFIED by fetch**: the page returned 403. Details come from search snippets.)
  - An agent given the LoCoMo history as files, with generic file and search tools, reportedly scored 74.0% with GPT-4o-mini against Mem0's reported 68.5%.
  - Relation: an early demonstration that generic search tools rival bespoke memory.
- **kimseungdae/agent-longterm-context (GitHub, 2026).** https://github.com/kimseungdae/agent-longterm-context
  - A single SQLite file with append-only raw events, searched with FTS5 BM25 plus rarity-weighted coverage and no embeddings. It recalls into a token-budgeted ledger, with automatic recall on the first prompt and a recall tool later. Reported results: LongMemEval-S 92.6% on 500 questions with Haiku 5.5 at $0.0065 per question. On 50 questions, Sonnet 5.5 scores 94.0% with the memory and 94.0% with full history ($0.086 against $0.744). LongMemEval-M scores 82.0% at 16k and 87.0% at 32k on 100 stratified questions.
  - Relation: **very close in substrate and results** (SQLite FTS5, raw log, parity with full history on S, cheap). Differences: it is not peer reviewed, its answer rules were tuned on the test set, injection is partly automatic rather than purely agent-driven, it has no live-window eviction within a single conversation, and it has no compaction or rolling-summary baselines.
- **John Knight, Erchin Serpedin, Hasan Kurban. "Why Calibrated BM25 Filtering Barely Reduced Context on LongMemEval." arXiv:2611.30500, 2026.** https://arxiv.org/abs/2611.30500
  - An assistant summarizes old conversations and can score archived passages with BM25. On 75 LongMemEval questions, the filter saved 0.096% of tokens.
  - Relation: summary plus BM25 archive is a related pattern, but retrieval is a fixed packer rather than agentic and the focus is token savings.
- **Bowen Jin et al. "Search-R1: Training LLMs to Reason and Leverage Search Engines with Reinforcement Learning." arXiv:2503.09516, 2025.** https://arxiv.org/abs/2503.09516 ; **Akari Asai, Zeqiu Wu, Yizhong Wang, Avirup Sil, Hannaneh Hajishirzi. "Self-RAG." arXiv:2310.11511, 2023.** https://arxiv.org/abs/2310.11511
  - Models that learn *when* and *what* to search.
  - Relation: relevant to our main failure mode, the agent not searching. Self-RAG is the standard citation for retrieval-on-demand decisions.
- **Xinping Zhao et al. "LMEB: Long-horizon Memory Embedding Benchmark." arXiv:2603.12572, 2026.** https://arxiv.org/abs/2603.12572
  - An embedding benchmark for memory retrieval. Search snippets report high token costs for agentic grep setups (**cost detail UNVERIFIED**).

---

## 8. Closest prior work: bounded window plus lossless offload to a searchable store

Ranked by closeness.

1. **Yin Lin, Elaine Ang, Erkang Zhu, Bolin Ding, Jingren Zhou. "Context as an Environment: Programmatic Context Management for Long-Horizon Agents" (Scroll). arXiv:2608.21690, 21 Aug 2026.** https://arxiv.org/abs/2608.21690
   - **What it does:** each session is a "Session Environment" made of an *append-only Event Log* plus a persistent sandboxed Python kernel. The working view has a budget (ρ·C). When it is exceeded, stale content is *evicted but recoverable* through an eviction index of landmarks pointing to exact Event Log addresses. Search is **BM25 full-text (`ms.search`) plus `ms.sql_query`**, chosen over embeddings for determinism. With Qwen3.8-Max it reports LongMemEval_S 94.8, **LongMemEval_M 89.6**, BEAM_10M 73.1 and LOCA_256K 86.7. On M it reports large drops on preference questions (100 to 83.3) and knowledge updates.
   - **How it differs from ours:** it compares only against *published numbers* of other memory systems, which the authors did not reproduce. There is **no full-context baseline and no compaction or rolling-summary baseline** on LongMemEval, and **no cost comparison**. The architecture is heavier: a Python kernel, typed namespace and eviction-index landmarks, rather than a plain recent window plus a raw FTS5 log. It uses one backbone, and the window budget is not specified numerically. We contribute controlled same-model comparisons against full context, coding-agent compaction and a rolling summary across 16–64k windows, with cost. **This is the biggest novelty risk:** the architecture is very similar, including BM25 plus SQL over an append-only log, eviction from a bounded view, and LongMemEval S and M.
2. **Ziyan Yang, Taiwei Shi, Jieyu Zhao. "Forget Freely, Grep Later: Lossless, Index-Free Memory for Long-Horizon LLM Agents" (GrepMem). arXiv:2611.25123, 18 Nov 2026.** https://arxiv.org/abs/2611.25123
   - **What it does:** it combines SUPO summarization with an append-only plain-text log of every message, tool call and summary, plus a `grep_history` regex tool that the agent calls at will. The window is fixed at 32,768 tokens (compaction at 28,672). Qwen3.5-9B is RL-trained under five strategies: ReAct full-history, masking, SUPO, MemGPT-style and GrepMem. It scores 95–97% on ContextBench against at most 21% for lossy baselines, and beats SUPO by 8.8 points on BCP-Multi.
   - **How it differs:** the live context is *summary plus recent*, not a pure raw recent window. Search is regex grep, not FTS5 or SQL. It requires RL training. It is evaluated on research and agent-trajectory tasks, **not LongMemEval or LoCoMo**. There is no frontier-model full-context comparison and no cost comparison against a rolling summary. It is very close in spirit ("lossless log plus agentic lexical search beats lossy compaction under a bounded window").
3. **MemGPT (Packer et al., arXiv:2310.08560, 2023).** See area 1. It has the original bounded FIFO window, eviction to recall storage and a `conversation_search` tool, but it adds a recursive summary and core memory. Evaluation is MSC DMR against a summary baseline. There is no LongMemEval, full-context or compaction comparison, and no FTS5 or SQL.
4. **Clint Ehrlich, Theodore Blackman. LCM (arXiv:2605.04050, 2026).** It uses an immutable store of all messages plus a hierarchical summary DAG with lossless pointers and grep or expand tools, and beats Claude Code on OOLONG. Differences: it is summary-first, the evaluation is not conversational memory, and there is no full-context or rolling-summary parity analysis.
5. **Sungyeon Kim, Kevin Cheang, Murali Krishna Ramanathan, Anoop Deoras. "Recoverable Context Compression for Long-Horizon LLM Agents" (Context Bookmarking). arXiv:2612.12493, 8 Dec 2026, accepted at AAAI 2027 (per arXiv comment).** https://arxiv.org/abs/2612.12493
   - **What it does:** a bounded active context through a progressive compression cascade. Each removed observation stays reachable through a deterministic pointer resolved by a `load` call. It leads the strongest irrecoverable baseline on four agent benchmarks.
   - **How it differs:** recovery is by *pointer*, not search. It targets tool observations in agent tasks rather than conversational memory, and has no LongMemEval. It posted two days ago, so cite it as concurrent.
6. **Thang Dang, Yuma Ichikawa, Sakina Fatima, Koichi Shirahata. "Addressable Recall Compaction for Long Context-Window Control in AI Agents" (ARC). arXiv:2607.25066, 27 Jul 2026.** https://arxiv.org/abs/2607.25066
   - **What it does:** tool observations go to an append-only, ID-addressable log. Older observations are replaced in context by citations, and the agent recalls them by ID. Windows are 16k (Qwen3-8B) and 32k (Qwen3-32B). It scores 99.4% on NIAH against 88.1%, and improves LongBench-v2 Hard.
   - **How it differs:** recall is ID-based, not search. It covers tool outputs only, and uses NIAH and LongBench rather than conversational memory.
7. **Yubo Ruan et al. (14 authors). "Folio: Recoverable Multi-Resolution Context Folding for Long-Horizon Language Agents." arXiv:2611.16627, 12 Nov 2026.** https://arxiv.org/abs/2611.16627
   - **What it does:** it records three levels (model turn notes, a runtime event manifest, raw source records) and folds older turns programmatically to coarser views, with handles and recovery tools. On LOCA-bench it solves 66 of 75 tasks against 49–59 for Claude Code, Codex and SoL-Pi, at 2.4x lower cost than model-written compaction.
   - **How it differs:** coding and agentic tasks rather than conversational memory. It keeps multi-resolution summaries rather than a pure raw window. Like us, it compares against coding-agent compaction and reports cost.
8. **Hermes Agent (Nous Research).** It has SQLite FTS5 over all messages, compressed rows archived rather than deleted, and a `session_search` tool. It is a production system with no published evaluation. It shows the substrate is already in use, so the novelty must rest on the *evaluation*, not the mechanism.
9. **kimseungdae/agent-longterm-context (GitHub, 2026).** A SQLite FTS5 raw log at parity with full history on LongMemEval-S, and 87.0% on M at 32k. It is an unreviewed repository with tuned answer rules, and has no bounded-window eviction or compaction baselines. See area 7.
10. **ReFind (arXiv:2608.12888)** and the **Hatchery post** (the pure-retrieval side). Agentic lexical search over the raw log on S and M, with no live window or compaction comparison.
11. **Mastra Observational Memory (2026).** A bounded window (about 30k) on LongMemEval-S, but evicted content is *compressed* into observations, not kept losslessly. It is the strongest "rolling fact-preserving summary" competitor and reports 94.87% (gpt-5-mini).

---

## Preference-question failure (supporting citations)

- **Zhaoxin Feng, Jianfei Ma, Emmanuele Chersoni. "Know It, Act on It: Investigating Memory Utilization in LLM Personalization." arXiv:2607.29433, 2026.** https://arxiv.org/abs/2607.29433
  - Paired "Know" and "Act" tests across 16 systems show models often fail to *act* on preferences even when the preferences are in context.
  - Relation: our failure (not searching when the dependence is implicit) is a retrieval-trigger variant of the same utilization gap.
- **Scroll (arXiv:2608.21690)** reports the same pattern: preference accuracy on LongMemEval drops from S to M (100 to 83.3), and BEAM preference-following trails ingestion-heavy systems, which precompute profiles. It attributes this to query-formulation errors.
- **Self-RAG (arXiv:2310.11511)** is the standard citation for learning when to retrieve.

---

## Cost check (2026-12-13): who compares against full context with prompt caching priced in?

Question per paper: (1) same-model full-context baseline, (2) billed cost, (3) prompt caching priced, (4) cost model / break-even. Read from arXiv HTML by sub-agents; later sections of most papers came from model summaries, so re-check tables before citing.

| Work | Full-context baseline | Cost reported | Caching priced | Cost model |
|---|---|---|---|---|
| Folio 2611.16627 | No (vs same runtime with model compaction, Claude Code, Codex, SoL-Pi) | Normalized tokens (cached-read equivalents), 2.4x below model compaction | **Yes**: Eq. 1 prices cached input, uncached input, cache creation, output; hit rate 90-94% | **Yes**: cache-aware fold trigger, rent-or-buy break-even (fold when excess cached reads >= lambda x rebuild cost), after Cheng 2026 "Context Is Inventory"; landing-budget sweep, cheapest at 30K |
| PRO-LONG 2607.20064 | No (no-log baseline) | Billed tokens with cache weights; $ totals | Yes (App. A, per summary) | No; notes a lower compaction threshold halves input but leaves billed cost about the same |
| Context Bookmarking 2612.12493 | Yes for accuracy (ReAct 200K) | $ per instance for 32K methods only; none for 200K ReAct | No (one config mention, per summary) | No |
| CarryOn 2611.17808 | Yes (Full History) | Tokens and calls (NCS); not uniformly lower | No | No |
| ACM 2607.23809 | Yes-ish (ReAct, no compression) | Peak tokens only | No (KV-cache overhead, qualitative) | No |
| ARC 2607.25066 | Capped at the same window (fails on overflow) | Roofline serving time / HBM | No | No |
| GrepMem 2611.25123 | No (ReAct stops when full) | Total tokens | No | No |
| Scroll 2608.21690 | No | Token counts only, no baseline comparison ("rather than ... dollar cost") | No | No |
| LCM 2605.04050 | No (raw model degrades) | None | KV regeneration for latency only | No |
| kimseungdae repo | Yes, 50 questions (Sonnet, Haiku) | List-price $/question: $0.086 vs $0.744 (Sonnet) | Not mentioned | No; fresh prompt per question, no live eviction |

Reading: no work checked compares a bounded, log-backed context against a same-model full-context run with prompt caching priced into both. Folio is the closest on cost (cache-aware pricing and a break-even fold trigger) but its baseline is compaction. Our cut-point formula is not new in kind: cite Folio and Cheng 2026 (Context Is Inventory) and SoL-Pi's Online Context Compact, and present ours as the same rent-or-buy reasoning applied to offload, with the measured finding that the naive policy loses to the cache.
To fetch: Cheng 2026, SoL-Pi Online Context Compact.

### Second pass (2026-12-13): cache-aware cost work. This changes the novelty claim.

- **CADOC** (2609.37012): lossless object externalization (Card stands in, `retrieve_object` tool) vs same-model FULL on Terminal-Bench 2.1, LongMemEval-V2 (18), SWE-bench (50). Weighted tokens N + 0.1R: cost -47% / -42% / -34%, solved 36 vs 38, 10 vs 10, 29 vs 31. EOQ result: b* = max{1, sqrt(2Q/r)} (Prop. 1) plus an online commit rule. **Closest prior work on the cost claim and the formula.**
- **TokenPilot** (2606.17016): recoverable tool-output offload (artifact registry + recovery tool) and lifecycle eviction vs vanilla full context (GPT-5.4-mini, OpenClaw). Dollars with cache hit/miss priced: e.g. PinchBench continuous $2.79 vs $7.24 at 81.3 vs 79.2; Claw-Eval continuous $10.58 vs $81.52 at 60.8 vs 63.4. Cheaper at near-equal success, continuous sessions included.
- **Context Has a Price** (2611.22238): the opposite finding. Removing old observations under a 90% cache discount costs 38-116% more; "none of 33 combinations ... is cheaper than doing nothing across the range of current API prices". Break-even rule R c B > (1-c) S. Retrieval was not tested (no run used recall). Agrees with our naive-offload result (off32 $5.00 vs full $2.87).
- **Cheng, "Context is inventory"** (Zenodo 10.5281/zenodo.21236704, Jul 2026; session-watcher): restart interval n* = sqrt(2 R L_floor / g), R = write/read price. Our D* is the same EOQ argument; cite it, do not claim the formula.
- **SoL-Pi** (2609.20519): cost-gated compaction + ObservationPack (handles to archived large outputs); about 1/3 lower API cost vs Pi at slightly lower scores.
- **Beyond the Context Window** (2603.04814): Mem0 facts vs long context with 90% cached discount; break-even about 10 turns at 100k; memory less accurate (LongMemEval 49.0 vs 82.4). Lossy memory, fresh prompt per question.
- **MemoryTax** (2610.29823): Pi searching the raw history file beats designed memory; with Opus 5.5, 99% at under half full context's cost (one LoCoMo conversation, fresh session per question).
- **Beyond Token Savings** (2609.32961): in-context compression only; token savings do not translate proportionally into billed savings.
- Not relevant on cost: Don't Break the Cache (cache layout only), Cache Engineering for Agents (KV drops in their own server; baseline summarizes), RCMEM (toy models), Maximem ACM (analytic only, no caching).

**Revised reading.** "Offloaded context can be cheaper than full cached context at about equal success" has been shown for tool outputs within single agent tasks (CADOC, TokenPilot), and contradicted for plain removal (Context Has a Price). The EOQ cut formula exists (Cheng; CADOC). What remains ours: (1) whole-conversation offload to a raw log the agent searches with SQL/FTS5, as the context itself, evaluated in both long-term chat memory (3 models, 2 families, vs full, compaction, rolling summary; held-out M) and long-horizon coding (SWE-EVO) with billed cost including cache writes; (2) the same store doubling as cross-session memory; (3) reconciling the conflicting results with a mechanism: naive offload loses on call volume (re-reads) and cache rewrites, stub crowding, the working-set floor, and a tuned policy wins; (4) compaction losing the task spec.

### Belcak et al., "You don't need long context" (arXiv 2611.05306, 3 Nov 2026; NVIDIA, Project Moonshot)

- Claim: with frequent compaction, frontier models (Claude Opus 4.5, GPT 5.6 Sol) lose little or no accuracy keeping contexts short, on long-horizon tasks (SWE-bench Verified and Multilingual, Terminal-Bench 2.1, FRAMES, tau2, BFCLv3) and long-input tasks (LongBench v2, LOONG, AA-LCR, NIAH, RULER, BABILong to 1M), the latter via selective reading of input files with Bash. "No more than 5 out of 22 threshold configurations lose more than 2ppts." E.g. SWE-bench Verified, GPT 5.6 Sol: mini-swe-agent 84.4, best end-of-conversation compaction 88.8 (48K/36K), single-action compaction 82.4.
- Mechanism: lossy compaction; "the harness starts a fresh conversation containing the original task and the compacted state" (task kept verbatim, unlike pi's compaction that lost it on SWE-EVO).
- Cost: 3.6x-7x higher cost per generated token serving at 256K vs 16K (decode throughput of open models on H100s, warm KV cache, prefill excluded); retail-style estimate (cache read 1/10 of input) gives 2.2-8.8x (Opus) and 2.4-5.0x (Sol) savings on long-horizon tasks.
- Argues for training and serving short-context models ("model context window sizes could shrink drastically"; "Why train full-history-accumulating models in the first place?"), as a proposal.
- **Names our design as the fix, untested**: Sec. 3.1, compaction is lossy, but "any such example can be eliminated by creating a harness that keeps a record of every message of any agentic conversation, and makes it readily accessible to the agent by the means of a selective reading tool." No such baseline is run.
- Use: strongest motivation for the paper. We test the harness they propose (lossless record + search) against full context and compaction, across chat memory and long-horizon coding, and show where it is needed (compaction that loses the task: SWE-EVO; pi compaction on LongMemEval 29% vs offload 88%; compaction + memory recovers to 86%).
- Check before citing: a Sec. 5 vs Table 2 inconsistency on SAC median peak context (77-99K vs 7-9K); accuracy tables read only via summary.
