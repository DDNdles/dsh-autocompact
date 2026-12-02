![Native Token Usage dialog with integrated auto-compact savings and native Settings panel](preview.svg)

## Highlights

- **Immutable epoch-chunk compaction & cache-stable pruning**: Powered by `epoch-memory-compactor@3.0.0`, combining RTK-style single-pass tool-result pruning, pressure-gated & cooldown-tracked primary-model review (Fail-Fast), and bounded 20k parallel epoch summarization (never re-summarizing old checkpoints, with reasoning-model token headroom)
- **Cross-epoch structured memory ledger**: Preserve key paths, identifiers, constraints, and decisions while automatically superseding outdated facts on late user corrections
- **Model-initiated compaction & `/compact` replacement**: Replaces DSH's built-in compaction engine and `/compact [<focus>]` command while exposing aggressiveness profiles, strategy toggles, and the `compact_context` tool for full-history compaction and fact pinning
- **Native Token Usage integration**: Display per-session auto-compaction net savings directly inside DSH's native Token Usage dialog without extra pills or sidebars, while retaining the cross-session global savings RPC API
