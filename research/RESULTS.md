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
