![When switching tasks inside one conversation, compact_context or the new-message task-switch reviewer delegates directly to DSH's native compaction engine](preview.svg)

## Highlights

- **Scoped to clear task switches**: On 1M-window models with prefix caching, complex in-task pruning usually hurts rather than helps; this plugin ships zero custom pruning or summarization heuristics and focuses solely on distinct task switches inside one conversation.
- **Model-callable `compact_context` tool**: Registers a lightweight tool so the model can fold completed, unrelated task history through DSH's native `ctx.compaction.compactRegion`.
- **New-message task-switch review**: On each incoming user message, asks the active primary model whether it starts a new task (strict JSON `{"newTask": true|false}`) and triggers native compaction before replying if true.
- **Minimal headless, zero clutter**: No frontend UI, settings panel, token-savings widget, or system-prompt injection—leaving DSH's built-in `tool-result-pruner`, `compaction-basic`, and `/compact` completely untouched.
