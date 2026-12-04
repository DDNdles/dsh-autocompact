## Core Features (Minimal Headless)

Empirical benchmarks on 1M-window models with prefix caching show that doing nothing during active single tasks generally outperforms complex compaction or pruning heuristics. This plugin therefore ships **no custom pruning/compaction algorithms and no frontend UI**, focusing solely on **distinct task switches inside one continuous conversation** via **DSH's native compaction engine**:

- **Model-callable `compact_context` tool**: Exposes a lightweight tool that delegates directly to DSH's native `ctx.compaction.compactRegion` when finishing an unrelated task or switching topics
- **New-message task-switch review**: On each new user turn, asks the active primary model whether the message starts a new task (strict JSON `{"newTask": true|false}`) and compacts prior history natively if true
- **Zero clutter, zero frontend**: Leaves DSH's built-in `tool-result-pruner`, `compaction-basic`, and `/compact` completely untouched with no UI bundle or system-prompt injection
