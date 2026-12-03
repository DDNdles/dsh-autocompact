# Terminal-Bench 4.1 (Docker + Real DSH) Report — `round1-tb41-3engines`

- **Dataset**: `harbor-framework/terminal-bench@v4.1.0` (5 official Docker tasks + separate hardened verifiers)
- **Tasks**: `session-window-debug`, `wal-recovery-ordering`, `mvcc-lsm-compaction`, `embedding-drift-monitor`, `risk-scorer-replay`
- **Model**: `USTC/deepseek-flash` via Magpie gateway (`http://host.docker.internal:3425/v1`)
- **Time Limit**: Unrestricted (`--agent-timeout-multiplier 10` over TB 4.1 28,800s default)

## Engine Summary

| Engine | Pass | Reward | Steps | Completion Tok | Cache Hit | Peak Prompt | >512K | Real USD | USD/Step | Wall (s) | Prune/Page/Recall | Errors |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `dsh_native` | 3/5 (60%) | 3 | 491 | 705,090 | 99.06% | 225.1K | 0 | $0.6046 | $0.00123 | 11402.6 | native:0/0 | 0 |
| `baseline_v1` | 2/5 (40%) | 2 | 502 | 842,112 | 96.36% | 136.2K | 0 | $0.7481 | $0.00149 | 13455.7 | rtk:100 bili:20/6 | 0 |
| `candidate` | 4/5 (80%) | 4 | 485 | 618,559 | 99.26% | 338.5K | 0 | $0.5717 | $0.00118 | 12405.3 | 28/0/28 | 0 |

## Per-Task Breakdown

| Task | Engine | Reward | Steps | Prompt Tok | Cache% | Peak | Out Tok | Real USD | Wall(s) | Ops | Exception |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| `terminal-bench/embedding-drift-monitor` | `dsh_native` | 1 | 164 | 13831.0K | 99.4% | 173.2K | 187313 | $0.1662 | 2954.64 | native:0/0 | - |
| `terminal-bench/mvcc-lsm-compaction` | `dsh_native` | 1 | 21 | 560.9K | 97.53% | 41.4K | 23516 | $0.0178 | 446.72 | native:0/0 | - |
| `terminal-bench/risk-scorer-replay` | `dsh_native` | 1 | 109 | 13366.4K | 99.37% | 225.1K | 140794 | $0.1369 | 2343.33 | native:0/0 | - |
| `terminal-bench/session-window-debug` | `dsh_native` | 0 | 153 | 11198.7K | 98.24% | 186.7K | 283390 | $0.2327 | 4186.19 | native:0/0 | - |
| `terminal-bench/wal-recovery-ordering` | `dsh_native` | 0 | 44 | 2479.6K | 99.57% | 88.3K | 70077 | $0.0511 | 1471.69 | native:0/0 | - |
| `terminal-bench/embedding-drift-monitor` | `baseline_v1` | 1 | 117 | 5581.5K | 97.75% | 87.3K | 156064 | $0.1288 | 3043.19 | rtk:20 bili:3/2 | - |
| `terminal-bench/mvcc-lsm-compaction` | `baseline_v1` | 1 | 15 | 454.8K | 97.21% | 45.7K | 24035 | $0.0176 | 443.34 | rtk:7 bili:0/0 | - |
| `terminal-bench/risk-scorer-replay` | `baseline_v1` | 0 | 224 | 16479.8K | 95.75% | 136.2K | 402397 | $0.3939 | 5835.05 | rtk:40 bili:13/2 | - |
| `terminal-bench/session-window-debug` | `baseline_v1` | 0 | 74 | 2853.2K | 95.05% | 76.7K | 118514 | $0.1004 | 1963.02 | rtk:25 bili:2/0 | - |
| `terminal-bench/wal-recovery-ordering` | `baseline_v1` | 0 | 72 | 3713.1K | 97.89% | 78.1K | 141102 | $0.1073 | 2171.14 | rtk:8 bili:2/2 | - |
| `terminal-bench/embedding-drift-monitor` | `candidate` | 1 | 57 | 3773.3K | 99.26% | 110.2K | 78999 | $0.0628 | 2290.94 | 3/0/3 | - |
| `terminal-bench/mvcc-lsm-compaction` | `candidate` | 1 | 42 | 1916.7K | 98.82% | 78.1K | 53336 | $0.0411 | 1301.97 | 0/0/0 | - |
| `terminal-bench/risk-scorer-replay` | `candidate` | 1 | 168 | 29386.7K | 99.57% | 338.5K | 212824 | $0.2344 | 5316.95 | 0/0/0 | - |
| `terminal-bench/session-window-debug` | `candidate` | 0 | 163 | 9970.4K | 98.34% | 122.3K | 174481 | $0.1590 | 2322.36 | 25/0/25 | - |
| `terminal-bench/wal-recovery-ordering` | `candidate` | 1 | 55 | 4015.0K | 99.48% | 123.6K | 98919 | $0.0745 | 1173.08 | 0/0/0 | - |
