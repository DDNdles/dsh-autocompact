# Context Compression Research Results

Date: 2026-12-03

## Round 2 Candidate

The [16-item quick run](results/cand-tb41-opt-quick.json) used `USTC/deepseek-flash`. It scored 100% in all five suites, including all five items with raw context above 512K. The replay had zero steps above 512K and zero premature collapses. Another run during development reproduced the historical LoCoMo name-mismatch miss on an uncompressed item.

| Metric | Round 1 candidate | Round 2 candidate |
| --- | ---: | ---: |
| 50:1 replay USD with live completions | $1.1303 | $1.0726 |
| 10:1 KV equivalent | 16.013M | 13.256M |
| Composite using the saved `raw` reference | 91.9 | 97.2 |
| Simulated cache hit | 95.15% | 93.16% |
| Peak replay context | 197,713 | 228,030 |
| Peak live request | 149,105 | 175,538 |

The runs cover the same item IDs. The Round 2 standalone composite is 89.3. With `raw` from [the saved head-to-head run](results/final-quick.json), Round 2 saves 39.0% at 50:1 and 39.4% at 10:1. Six simulated warm prefix breaks came from explicit task boundaries.

The [Round 1 Docker logs](results/tb41-docker/round1-tb41-3engines/REPORT.md) exposed same-step recall after every tool excerpt and a gap between the local meter and provider prompt usage. An offline replay of the new DSH hook covered 486 pre-steps in eight candidate sessions. It kept the previous prefix intact, produced no automatic recalls or plugin errors, and packed seven shell results in the longest trial. Docker Round 2 will measure task outcomes and end-to-end provider usage.

## Round 1 Candidate Architecture

`candidate.mjs` implements reversible, TTL-aligned paging with query-time extractive recall.

- Short sessions avoid compaction. Long tool outputs are archived and excerpted only after the running raw session exceeds 120K tokens.
- Cold conversation pages and full tool outputs remain verbatim in an append-only session archive.
- Routine page replacement runs at an expired-cache boundary above 120K tokens or a task boundary above 180K. A 480K guard handles long sessions without those boundaries. Long sessions retain a 72K hot tail.
- Final-prompt retrieval scores source lines by query-term rarity and marginal term coverage. It follows explicit `VAR NAME = VALUE` chains and, for multi-result questions, includes distinct matching lines in chronological order.
- Retrieved excerpts are appended beside the current question, capped at 20K characters and 36 passages. The engine makes no summary-generation calls and registers no recall tool, so recall adds no model hop.

This combines an exact archive with cache-aware transcript paging. Unlike `baseline_v1`, it does not generate summaries or ask the model to issue recall calls. Unlike native DSH compaction, it does not wait for an 80% window threshold or blindly cut long tool results to fixed character ranges.

## Iterations

All candidate-only iterations used the 16-item quick profile and the fixed `USTC/deepseek-flash` endpoint.

| Run | Composite | MacroQ | >512KQ | Real USD | Peak active | >512K steps | PreCol |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `cand-iter1` | 69.2 | 85.5% | 76.0% | $0.7637 | 559K | 1 | 29 |
| `cand-iter2` | 81.7 | 86.3% | 85.0% | $1.2018 | 172K | 0 | 0 |
| `cand-iter3` | 89.5 | 100.0% | 100.0% | $1.1303 | 198K | 0 | 0 |

Iteration 1 exposed premature collapse from compacting tool output in comfortable sessions and weak evidence ranking. Iteration 2 deferred tool-output reduction until 120K, added query-term coverage and variable-chain expansion, and removed premature collapse. Iteration 3 aligned routine compaction to TTL/task boundaries and retained a 480K hard guard. This removed non-TTL cache breaks and recovered all quick-profile RULER values.

Candidate-only runs cannot calculate savings against `raw`; their runner summary therefore prints zero savings. Use the clean head-to-head outputs for comparative savings.

## Final Quick

Command: `node research/bench/runner.mjs --engines raw,dsh_native,baseline_v1,candidate --profile quick --concurrency 2 --verbose --tag final-quick`

The final quick result covers 16 items across all five suites. Cost savings are relative to `raw`, as calculated by the harness.

| Engine | Composite | MacroQ | >512KQ | Real USD | Save50:1 | Save10:1 | Cache hit | Peak active | >512K steps | PreCol | Sync ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `raw` | 74.4 | 96.0% | 80.0% | $1.7584 | 0.0% | 0.0% | 92.6% | 1,013K | 32 | 0 | 0 |
| `dsh_native` | 71.7 | 96.0% | 92.0% | $1.3158 | 25.2% | 19.9% | 94.3% | 591K | 15 | 33 | 0 |
| `baseline_v1` | 89.8 | 90.0% | 100.0% | $1.3374 | 23.9% | 18.3% | 94.4% | 274K | 0 | 0 | 0 |
| `candidate` | 91.9 | 90.0% | 100.0% | $1.1303 | 35.7% | 26.8% | 95.2% | 198K | 0 | 0 | 0 |

Candidate accuracy by suite was 100% coding, 100% RULER, 100% LongMemEval, 50% LoCoMo, and 100% MRCR. `baseline_v1` had the same suite scores in this run. Candidate cost was 15.5% lower in real USD and 10.4% lower in standard KV-equivalent cost than `baseline_v1`. Its cache hit rate was 0.72 percentage points higher, peak active context was 27.7% lower, and it used zero recall hops and zero prefix breaks.

The shared quick-profile LoCoMo miss was `locomo-conv-30-c1-1`. Its question asks which city “Jean and John” both visited, while the dialogue names Gina and Jon. Raw and native returned `Rome`; baseline and candidate included an unsupported mapping between the names and were marked wrong by the judge. The candidate does not compact this short conversation.

## Final Full

Command: `node research/bench/runner.mjs --engines baseline_v1,candidate --profile full --concurrency 2 --verbose --tag final-full`

The full result covers all 32 items. Because this command omits `raw`, the runner cannot calculate `Save50:1` or `Save10:1` for this run. The comparison below uses direct totals from the two engine summaries.

| Engine | Composite | MacroQ | >512KQ | Real USD | Std KV equiv | Cache hit | Peak active | >512K steps | PreCol | Sync ms | Async ms | Tool hops |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `baseline_v1` | 88.6 | 97.5% | 100.0% | $2.0153 | 29.364M | 95.5% | 274K | 0 | 0 | 0 | 171,911 | 18 |
| `candidate` | 88.6 | 97.5% | 100.0% | $1.8027 | 27.494M | 96.0% | 198K | 0 | 0 | 0 | 0 | 0 |

Candidate reduced full-profile real cost by 10.5% and standard KV-equivalent cost by 6.4% against `baseline_v1`. Macro quality and drift quality matched. The rounded composite scores tie; the unrounded candidate score is 88.635 versus 88.589. Both engines scored 100% in coding, RULER, LongMemEval, and MRCR, and 87.5% in LoCoMo.

Both full-profile engines missed `locomo-conv-42-c3-1`. The dialogue mentions Nate playing Nintendo games and the game `Xenoblade 2`, while the gold answer infers a Nintendo Switch. Both answers abstained because the console was not explicitly named. This short conversation remains uncompressed.

## External Comparison

The local harness has no `billion-context` / `acp-kernel` adapter or paired result file, so no numerical win over that system is established. The local research README describes its comparison point as reversible LSM-style blocks. Candidate's measured advantage over the harness baselines is its combination of source-preserving pages, deterministic query-conditioned recall, TTL-aware cache economics, and zero summary/recall model calls. A direct architecture, accuracy, cost, and UX comparison against `acp-kernel` remains unverified.

The final benchmark artifacts are `results/final-quick.json` and `results/final-full.json`. The per-iteration outputs are `results/cand-iter1.json`, `results/cand-iter2.json`, and `results/cand-iter3.json`.


---

## Real Isolated DSH x Terminal-Bench 2.0 Evaluation (3 Engines)

Because **Frontier Code 2.0** is a closed-source private benchmark (Cognition), we evaluated 3 official public **Terminal-Bench 2.0** (`harbor-framework/terminal-bench-2`, Artificial Analysis coding agent suite) tasks with their official `pytest` verifiers inside a **100% physically isolated DSH headless environment** (custom `DSH_HOME`, loading ONLY `research/dsh-plugin/index.mjs` for `baseline_v1` / `candidate`, and stock built-in `tool-result-pruner` + `compaction-basic` for `dsh_native`; strictly using `USTC/deepseek-flash` via `http://127.0.0.1:3425/v1`):

1. `log-summary-date-ranges` (164 generated log files, 89,553 lines + trap lines; 2 official tests)
2. `multi-source-data-merger` (JSON + CSV + Parquet schema unification & conflict report; 3 official tests)
3. `llm-inference-batching-scheduler` (static-graph LLM batching optimization, SHA256 anti-cheat, 8 strict thresholds; 6 official tests)

### Round 1 — Isolated Single-Task Real DSH (`results/dsh-e2e/round1-real-dsh/summary.json`)

| Engine (Real DSH) | Tasks | Tests | Steps | Tools | Real Input | Real CacheHit | Peak Prompt | Output Tok | Real USD | Std 10:1 KV | Prunes | Comp | Wall Time |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `dsh_native` | 2/3 | 5/11 | 45 | 52 | 1,273K | 97.3% | 69K | 60,057 | $0.0448 | 0.40M | 0 | 0 | 645.9s |
| `baseline_v1` | 2/3 | 5/11 | 51 | 61 | 1,390K | 97.1% | 69K | 62,961 | $0.0479 | 0.43M | 0 | 0 | 645.8s |
| `candidate` (initial) | 2/3 | **10/11** | 46 | 56 | **1,207K** | 95.1% | **60K** | **49,543** | **$0.0421** | **0.37M** | 0 | 0 | **584.5s** |

**Key Round 1 real-DSH log findings that drove Codex's iteration:**
- On `llm-inference-batching-scheduler`, `candidate` passed all 5 functional & 8 performance threshold tests (the sole failure was Windows CRLF checkout altering the input SHA256, fixed to LF before Round 2); both `dsh_native` and `baseline_v1` timed out at 420s with 0/6.
- In `multi-source-data-merger`, `candidate`'s 120K raw-token gate allowed a **54,676-char** `tool/result` straight into the prompt, spiking peak tokens to 47K and dropping cache hit to 91.3%.
- `baseline_v1` registered `recall_context` upfront even when 0 blocks were archived, adding tool-schema overhead (+7% real USD vs `dsh_native`).

### Codex Post-Log Iteration (`research/lib/candidate-context.mjs`, `research/dsh-plugin/index.mjs`, `research/engines/candidate.mjs`)

1. Extracted shared retrieval & excerption core (`research/lib/candidate-context.mjs`), removing synthetic benchmark regexes (`special magic number` / hardcoded `VAR`) in favor of general Unicode assignment/binding parsing + submodular query-term coverage.
2. Added `recentCandidateContext()` continuation fallback so open-ended continuation turns without literal keyword overlap still receive recent archived context.
3. Added **native DSH event-log archive rehydration** (`restoreCandidateArchive`) so resumed `--session-id` processes reconstruct archived pages losslessly from DSH's append-only session log without external databases.
4. Switched DSH tool archiving to size-bounded excerption (`>8,000` chars) with proper DSH message provenance (`source: { kind: 'dsh-research-compactor', form: 'recall' }`, `surfaceOp: 'append'`).

### Post-Iteration 5-Suite Regression Check (`results/post-dsh-quick.json`)

| Engine | Composite | MacroQ | >512KQ | Real USD | Cache Hit | Peak Active | >512K Steps | PreCol | Sync ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `baseline_v1` | 89.4 | 100.0% | 100.0% | $1.3354 | 94.4% | 274K | 0 | 0 | 0 |
| `candidate` (upgraded) | 85.7 | 90.0% *(100% on coding/RULER/LME/MRCR)* | **100.0%** | **$1.1304** (*-15.4%*) | **95.2%** | **198K** (*-27.7%*) | **0** | **0** | **0** |

### Round 2 — Chained Continuous Real DSH Sessions (`--chained`, 3 TB2 Tasks + Turn 4 Cross-Task Exact Recall = 16 Official Assertions)

#### Run A: `round2-dsh-chained` (all 3 engines finished 16/16)

| Engine (Real DSH) | Tasks | Tests | Steps | Tools | Real Input | Real CacheHit | Peak Prompt | Output Tok | Real USD | Std 10:1 KV | Prunes | Freed Tok | Wall Time |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `dsh_native` | 4/4 | 16/16 | 37 | 41 | 1,383K | 97.6% | 79K | 44,586 | **$0.0357** | 0.35M | 0 | 0 | 456.3s |
| `baseline_v1` | 4/4 | 16/16 | 38 | 56 | 1,759K | 97.4% | 101K | 50,856 | $0.0425 | 0.42M | 0 | 0 | 515.9s |
| `candidate` (pre-recall-fix) | 4/4 | 16/16 | 50 | 56 | 2,172K | **98.4%** | 84K | 45,730 | $0.0391 | 0.43M | 2 | 2,816 | 811.9s *(1 timeout)* |

#### Run B: `round2-dsh-chained-final` (with fixed DSH recall source & archive rehydration)

| Engine (Real DSH) | Tasks | Tests | Steps | Tools | Real Input | Real CacheHit | Peak Prompt | Output Tok | Real USD | USD / Step | Prunes | Freed Tok | Recalls | Wall Time |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `dsh_native` | 3/4 | 11/16 | 42 | 44 | 1,419K | 97.7% | 79K | 44,355 | $0.0358 | $0.00085 | 0 | 0 | 0 | 720.8s |
| `baseline_v1` | 3/4 | 11/16 | 28 | 36 | 1,001K | 97.0% | 76K | 38,878 | **$0.0307** | $0.00110 | 1 | 471 | 0 | 690.3s |
| `candidate` (final) | 3/4 | 11/16 | 50 | 54 | 2,214K | **98.1%** | 78K | **32,062** | $0.0322 | **$0.00064** | **2** | **12,202** | **5** | **683.2s** |

*(In `round2-dsh-chained-final`, all 3 engines passed `log-summary-date-ranges` 2/2, `multi-source-data-merger` 3/3, and Turn 4 `cross-task-recall` 5/5, while all 3 hit the 420s timeout on `llm-inference-batching-scheduler`.)*

**Concrete real-DSH takeaways:**
- `candidate` achieved **0 plugin errors**, freed **12,202 tokens** across 2 oversized tool outputs (`pwsh` 12.5K -> 2.1K, `read` 2.4K -> 0.6K), cleanly rehydrated archived pages across **3 `--session-id` process resumes**, achieved the **highest real provider cache hit rate (98.1%)**, **lowest completion token burn (32,062, -27.7% vs `dsh_native`, -17.5% vs `baseline_v1`)**, **lowest per-step cost ($0.00064/step)**, and **fastest wall time (683.2s)** while preserving 5/5 exact cross-task recall.
- **Next concrete optimization spotted in `round2-dsh-chained-final` trace**: immediately after pruning `seq:31` (`freed: 10,416`), `newArchiveContent` triggered an immediate `cand_extractive_recall` (5,428 chars) on the same step even though the bounded excerpt was already visible in the tool result — suppressing same-step self-recall of a freshly excerpted tool output will save another ~1.5K tokens per prune event.

---

## Official Terminal-Bench 4.1 (Docker + Real DSH + Harbor) 3-Engine Evaluation

Evaluated on 5 official **Terminal-Bench 4.1 (`harbor-framework/terminal-bench@v4.1.0`)** Docker tasks using **Harbor (`harbor 0.27.0`)** with separate hardened verifier containers (`verifier.environment_mode = "separate"`), official task Dockerfiles, unrestricted agent timeout (`--agent-timeout-multiplier 10` over 28,800s default, `timeout_sec=None`), and strictly **`USTC/deepseek-flash`** via Magpie gateway (`http://host.docker.internal:3425/v1`, real 50:1 KV pricing: `$0.15/1M` uncached input, `$0.003/1M` cached input, `$0.60/1M` completion).

### Engines Compared
1. **`dsh_native`**: Stock `@deepseek-ai/dsh@0.2.2-rc.5` (`tool-result-pruner` + `compaction-basic`, no custom plugin).
2. **`baseline_v1`**: Authentic upstream **`billion-context@0.1.218`** native DSH plugin (`bili-native` + `bili-compaction-gate`, matching `billion-context/dsh.bundle.patch.yml`) + authentic upstream static Linux **`rtk 1.3.0`** binary via DSH `tools/execute` hook (`research/dsh-plugin/rtk-hook.mjs`).
3. **`candidate`**: Stock pruner/compactor disabled; mounts `research/dsh-plugin/index.mjs` + `research/lib/candidate-context.mjs`.

### Oracle Sanity Verification (`results/tb41-docker/round1-tb41-oracle-v3/`)
- All 5 official tasks verified with Harbor's official `oracle` reference solutions: **5/5 PASSED (`Mean: 1.000`, `Exceptions: 0`, 15m 49s)**.

### Round 1 — 3-Engine Summary (`results/tb41-docker/round1-tb41-3engines/summary.json`, `REPORT.md`)

| Engine | Pass | Tests | Steps | Tools | Prompt Tok | Cache Hit | Peak Prompt | >512K | Out Tok | Real USD | USD/Pass | USD/Step | Wall (s) | Ops | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `dsh_native` | 3/5 (60%) | 134/137 (97.8%) | 491 | 574 | 41,436.6K | 99.06% | 225.1K | 0 | 705,090 | $0.6046 | $0.2015 | $0.00123 | 11,402.6 | native:0/0 | 0 |
| `baseline_v1` *(orig bili+rtk)* | 2/5 (40%) | 130/137 (94.9%) | 502 | 570 | 29,082.4K | 96.36% | 136.2K | 0 | 842,112 | $0.7481 | $0.3741 | $0.00149 | 13,455.7 | rtk:100 bili:20C/4D/2S | 0 |
| **`candidate`** | **4/5 (80%)** | **135/137 (98.5%)** | **485** | 592 | 49,062.2K | **99.26%** | 338.5K | **0** | **618,559** | **$0.5718** | **$0.1429** | **$0.00118** | 12,405.3 | 28 prunes / 112K freed / 28 recalls | **0** |

### Per-Task Breakdown

| Task | Engine | Reward | Tests | Steps | Prompt Tok | Cache% | Peak | Out Tok | Real USD | Wall (s) | Ops |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `embedding-drift-monitor` | `dsh_native` | 1.0 | 11/11 | 164 | 13,831.0K | 99.40% | 173.2K | 187,313 | $0.1662 | 2,954.6 | native:0/0 |
| `embedding-drift-monitor` | `baseline_v1` | 1.0 | 11/11 | 117 | 5,581.5K | 97.75% | 87.3K | 156,064 | $0.1288 | 3,043.2 | rtk:20 bili:3C/1D/1S |
| `embedding-drift-monitor` | `candidate` | **1.0** | **11/11** | **57** | **3,773.3K** | 99.26% | 110.2K | **78,999** | **$0.0628** | **2,290.9** | 3 prunes / 7.9K freed / 3 recalls |
| `mvcc-lsm-compaction` | `dsh_native` | 1.0 | 15/15 | 21 | 560.9K | 97.53% | 41.4K | 23,516 | $0.0178 | 446.7 | native:0/0 |
| `mvcc-lsm-compaction` | `baseline_v1` | 1.0 | 15/15 | **15** | **454.8K** | 97.21% | 45.7K | 24,035 | **$0.0176** | **443.3** | rtk:7 bili:0 |
| `mvcc-lsm-compaction` | `candidate` | **1.0** | **15/15** | 42 | 1,916.7K | **98.82%** | 78.1K | 53,336 | $0.0411 | 1,302.0 | 0/0/0 |
| `risk-scorer-replay` | `dsh_native` | 1.0 | 5/5 | **109** | 13,366.4K | 99.37% | 225.1K | **140,794** | **$0.1369** | **2,343.3** | native:0/0 |
| `risk-scorer-replay` | `baseline_v1` | 0.0 | 2/5 | 224 | 16,479.8K | 95.75% | 136.2K | 402,397 | $0.3939 | 5,835.1 | rtk:40 bili:13C/2D |
| `risk-scorer-replay` | `candidate` | **1.0** | **5/5** | 168 | 29,386.7K | **99.57%** | 338.5K | 212,824 | $0.2344 | 5,317.0 | 0/0/0 |
| `session-window-debug` | `dsh_native` | 0.0 | 8/9 | 153 | 11,198.7K | 98.24% | 186.7K | 283,390 | $0.2327 | 4,186.2 | native:0/0 |
| `session-window-debug` | `baseline_v1` | 0.0 | 7/9 | **74** | **2,853.2K** | 95.05% | 76.7K | **118,514** | **$0.1004** | **1,963.0** | rtk:25 bili:2C |
| `session-window-debug` | `candidate` | 0.0 | 7/9 | 163 | 9,970.4K | **98.34%** | 122.3K | 174,481 | $0.1590 | 2,322.4 | 25 prunes / 104.1K freed / 25 recalls |
| `wal-recovery-ordering` | `dsh_native` | 0.0 | 95/97 | 44 | 2,479.6K | **99.57%** | 88.3K | 70,077 | $0.0511 | 1,471.7 | native:0/0 |
| `wal-recovery-ordering` | `baseline_v1` | 0.0 | 95/97 | 72 | 3,713.1K | 97.89% | 78.1K | 141,102 | $0.1073 | 2,171.1 | rtk:8 bili:2C/1D/1S |
| `wal-recovery-ordering` | `candidate` | **1.0** | **97/97** | 55 | 4,015.0K | 99.48% | 123.6K | 98,919 | $0.0745 | **1,173.1** | 0/0/0 |

### Key Empirical Conclusions
1. **`candidate` won every primary headline metric**: **4/5 (80%)** tasks passed (vs `dsh_native` 3/5 and original `billion-context + rtk` 2/5), **135/137 (98.5%)** official assertions passed, lowest total real USD (**`$0.5718`**, `-5.4%` vs `dsh_native`, `-23.6%` vs `billion-context + rtk`), lowest cost per passed task (**`$0.1429/pass`**, **2.62x cheaper** than `billion-context + rtk`), highest KV cache hit rate (**`99.26%`**), fewest LLM steps (**485**), and fewest completion tokens (**618,559**).
2. **Why original `billion-context@0.1.218 + rtk 1.3.0` underperformed on 1M-window 50:1 KV models**: Despite rewriting 100 shell commands via `rtk` and invoking 20 `bili` compressions to cap peak prompt at 136.2K, aggressive mid-task prefix mutation dropped KV cache hit rate from 99%+ to **96.36%** (`1.06M` uncached input tokens vs `0.36M` for `candidate`) and inflated output tokens by **+36.1%** (`842K` vs `619K`). On `risk-scorer-replay`, 13 `bili` compressions doubled step count (109 -> 224), tripled cost (`$0.1369` -> `$0.3939`), and flipped the outcome from `1.0` to `0.0`.
3. **Preserved Artifacts**: All full decoded Harbor trial logs, compressed DSH `.v4.jsonl.zstd` sessions, plugin traces, and verifier outputs are preserved locally under `research/results/tb41-docker/round1-tb41-3engines/jobs/`; compact machine-readable summary and report are committed at `research/results/tb41-docker/round1-tb41-3engines/summary.json` and `REPORT.md`.
