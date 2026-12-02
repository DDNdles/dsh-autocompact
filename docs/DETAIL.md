![Native Token Usage dialog with integrated auto-compact savings](preview.svg)

## Core Features

- **RTK tool-output pruning**: Replaces built-in `tool-result-pruner` with single-pass, cache-stable pruning on the latest unread tool outputs (preserving `skill`, normal `read`, and normal `glob`, while cleaning noisy shell/grep/web/lockfile blobs)
- **Model-callable `compact_context` tool**: Exposes a lightweight tool so the model can compact earlier history on demand after finishing a subtask or bulky exploration, with zero system-prompt bloat
- **New-message task-switch review**: On each new user turn, asks the active primary model whether the message starts a new task (strict JSON, fail-fast) and compacts prior history if true
- **Zero-clutter native integration**: No extra settings page, pills, or sidebars; leaves DSH's built-in `/compact` and overflow compaction untouched, showing live session token savings directly inside the native Token Usage dialog
