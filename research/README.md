# Context Compression Algorithm Research Lab

Independent research branch (`research/context-compression`) for inventing and benchmarking next-generation context compression algorithms that beat `billion-context` (`acp-kernel`) on modern **1M-context LLMs**.

## Background & Design Tension

- Modern frontier models provide **1M-token context windows**, yet suffer **attention drift beyond ~512K tokens**.
- Provider prompt caching makes cached input dramatically cheaper than cache misses (`USTC/deepseek-flash`: `$0.003/1M` cached vs `$0.15/1M` uncached — a **50x** discount — and `$0.60/1M` completion).
- **The UX & Economics Paradox**:
  - Over-eager early compaction breaks KV caches, loses exact details, and makes users feel their 1M context window was artificially shrunk.
  - Doing nothing lets long agent trajectories bloat past 512K (attention drift, hallucination, high latency, runaway cost).
  - Server-side compaction patterns (like Codex's compaction design) and reversible paging architectures (like `billion-context`'s LSM blocks) each solve part of the puzzle, but leave major headroom in **append-only cache-preserving recall**, **deterministic semantic deduplication**, **TTL/economics alignment**, **anchor preservation**, and **>512K drift resistance**.

## Fixed Experimental Setup

- **Endpoint**: `http://127.0.0.1:3425/v1/chat/completions`
- **API Key**: `magpie`
- **Model**: `USTC/deepseek-flash` (ONLY — DeepSeek V4.1 Flash, 1M context, native tool calling, real `cached_tokens` reporting)

## Benchmark Suites (`research/bench/prepare_datasets.py`)

1. **`coding_agent`**: Multi-task coding agent traces (`48k`, `140k`, `220k`, `580k >512k drift`) with repeated file reads, noisy CI/test logs, ANSI/progress spam, cross-task switches, and exact 5-item verification recall.
2. **`ruler`**: NVIDIA RULER protocols (`VT`, `MK-NIAH`, `MV-NIAH`) spanning `64k`, `192k`, and `560k` (`>512k` attention-drift band).
3. **`longmemeval`**: Public LongMemEval-S (knowledge updates, multi-session synthesis, temporal reasoning, user preferences, abstention).
4. **`locomo`**: Public LoCoMo-10 (multi-hop, temporal, open-domain, single-hop, adversarial unanswerable).
5. **`mrcr`**: Public OpenAI MRCR (4-needle & 8-needle exact positional recall; punishes prompt/tool pollution on clean contexts).

## Running the Harness

```bash
# 1. Prepare / cache datasets (one-time)
uv run --with pyarrow python research/bench/prepare_datasets.py

# 2. Fast stratified run (all 5 suites + >512K drift items)
node research/bench/runner.mjs --engines raw,dsh_native,baseline_v1 --profile quick --verbose --tag baseline-quick

# 3. Full benchmark suite
node research/bench/runner.mjs --engines raw,dsh_native,baseline_v1,candidate --profile full --concurrency 2 --verbose --tag full-eval
```

## Candidate in DSH

The candidate reduces repeated shell output before the next request. It preserves direct file reads, source and search output, diagnostics, and unique results. Reduced results retain their tool-call IDs, while their original text stays in the session log and can be read with `read_candidate_archive`.

The DSH plugin uses provider prompt usage to calibrate its local token estimate. It preserves the warm prefix during routine steps and pages older, complete message groups at cache expiry or near the 512K limit. Relevant archived excerpts can accompany a new user query. The offline engine can also use explicit task boundaries supplied by the trajectory.

```bash
node --test research/tests/candidate-context.test.mjs research/tests/candidate-dsh.test.mjs
node research/bench/runner.mjs --engines candidate --profile quick --concurrency 2 --verbose --tag cand-tb41-opt-quick
```

The quick runner uses simulated replay input costs and live completion usage. Harbor trial reports use provider usage across the actual DSH trajectories.

## Engine Contract (`research/engines/<name>.mjs`)

Any engine exports an object with:
- `name`, `description`
- `createSession(meta)`
- `async onTurn(session, turn, runtime)` -> returns active API `messages[]`
- `async prepareInference(session, queryText, runtime)` -> returns `{ messages, tools }`
- `async executeTool(session, toolName, args, runtime)` -> returns string result (runner executes up to 5 tool hops automatically and tracks KV prefix cache on every hop)
