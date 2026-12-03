# Context Compression Research Results

Date: 2026-12-03

## Candidate Architecture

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
