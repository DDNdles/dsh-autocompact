# Auto-Compaction & Memory Enhancement Algorithm Workspace

## Two Core Objectives

Design and implement the core compaction + memory algorithm inside this directory (`index.ts` and any supporting `.ts` modules here) conforming to `contracts.ts` (`export function createCompactionAlgorithm(): CompactionAlgorithm`):

1. **Enhanced Context & Memory**: Automatically compact conversations while *improving* recall of user goals, late corrections (superseding stale facts), exact file paths, identifiers, error strings/fixes, architectural decisions, and cross-task continuity — avoiding "lost in the middle" amnesia.
2. **Net Token Savings**: Substantially reduce real token consumption across multi-turn sessions — accounting for:
   - **Cumulative future input tokens saved** across subsequent turns
   - **Auxiliary LLM overhead** (every classifier/summarizer/extractor call's input & output tokens are subtracted!)
   - **KV Prefix Cache economics** (frequent/mid-prefix rewrites invalidate warm prefix cache; well-timed epochs, selective tool-result pruning, and amortized compaction boundaries preserve cache efficiency!)

## Starting Ideas (Suggestions Only — Feel Free to Invent Better)

1. Detect whether each new user message starts a new task / topic shift and compact the completed task cleanly.
2. Expose a model-facing compaction / memory tool via `getTools()` + `getSystemGuidance()` so the main model can trigger compaction or pin critical memory at natural milestones.
3. Draw inspiration from BillionContext, Codex server-side/epoch compaction, selective tool-result pruning, hierarchical/structured memory ledgers, or KV-cache-amortized scheduling.

These are inspirations, not constraints. Design whatever algorithm empirically achieves the strongest combined **Memory Recall Score** and **Net & Cache-Adjusted Token Savings**.

## Research & Evaluation Fuel

- OpenAI-compatible endpoint: `http://127.0.0.1:3425/v1`
- API Key: `magpie`
- **Model (STRICT)**: **`group/free` ONLY** — never call any other model.

Run the benchmark suite:

```bash
node lab/eval.mjs
```

You can also add your own ablation scripts inside `lab/` to test hypotheses and iterate.

## Engineering Constraints for `*.ts` in this directory

- Pure TypeScript (ESM with `.js` relative import specifiers for NodeNext/esbuild, e.g. `import { ... } from './contracts.js'`).
- Zero external npm package dependencies in algorithm source files (only standard JS/TS built-ins so the host bundler compiles cleanly).
- Keep `contracts.ts` exported types compatible (you may add internal helper files, do not break `contracts.ts` signatures).
- Clean, direct, fail-fast code — no bloated defensive fallbacks or swallowed errors.
- Always respect `safeCutBefore`, `safeCutAfter`, never compact `kind === 'system'`, and ensure every replacement strictly reduces tokens.
