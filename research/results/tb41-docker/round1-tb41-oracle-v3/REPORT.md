# Terminal-Bench 4.1 (Docker + Real DSH) Report — `round1-tb41-oracle-v3`

- **Dataset**: `harbor-framework/terminal-bench@v4.1.0` (5 official Docker tasks + separate hardened verifiers)
- **Tasks**: `session-window-debug`, `wal-recovery-ordering`, `mvcc-lsm-compaction`, `embedding-drift-monitor`, `risk-scorer-replay`
- **Model**: `USTC/deepseek-flash` via Magpie gateway (`http://host.docker.internal:3425/v1`)
- **Time Limit**: Unrestricted (`--agent-timeout-multiplier 10` over TB 4.1 28,800s default)

## Oracle Sanity Verification
- Passed: **5/5** (100%)

## Engine Summary

| Engine | Pass | Reward | Steps | Completion Tok | Cache Hit | Peak Prompt | >512K | Real USD | USD/Step | Wall (s) | Prune/Page/Recall | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|

## Per-Task Breakdown

| Task | Engine | Reward | Steps | Prompt Tok | Cache% | Peak | Out Tok | Real USD | Wall(s) | Ops | Exception |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
