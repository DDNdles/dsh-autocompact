<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/hero-en-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="../assets/hero-en.svg" />
  <img alt="dsh-autocompact" src="../assets/hero-en.svg" width="100%" />
</picture>
<p>
  <a href="../../LICENSE"><img alt="License MIT" src="https://img.shields.io/badge/license-MIT-3A7BE0?style=flat-square&labelColor=24292F" /></a>
  <a href="../../package.json"><img alt="Node >=24" src="https://img.shields.io/badge/node-%E2%89%A524-3A7BE0?style=flat-square&labelColor=24292F&logo=node.js&logoColor=white" /></a>
  <a href="../../package.json"><img alt="DSH 0.2.x" src="https://img.shields.io/badge/dsh-0.2.x-3A7BE0?style=flat-square&labelColor=24292F" /></a>
  <a href="../../package.json"><img alt="TypeScript 5.9" src="https://img.shields.io/badge/typescript-5.9-3A7BE0?style=flat-square&labelColor=24292F&logo=typescript&logoColor=white" /></a>
  <a href="https://github.com/DDNdles/dont-compact-bench"><img alt="Benchmarks" src="https://img.shields.io/badge/benchmarks-dont--compact--bench-3A7BE0?style=flat-square&labelColor=24292F" /></a>
</p>
<p>
  <img alt="DeepSeek Harness" src="../assets/logo-dsh.png" width="22" height="22" align="absmiddle" />
  &nbsp;<strong>DeepSeek Harness</strong>
</p>
<p>
  <a href="../../README.md">简体中文</a> ·
  <strong>English</strong> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.de.md">Deutsch</a> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.fr.md">Français</a> ·
  <a href="README.pt.md">Português</a> ·
  <a href="README.ru.md">Русский</a>
</p>
<p>
  <a href="#benchmarks-doing-nothing-is-usually-best">01 Benchmarks</a> &nbsp;&nbsp;
  <a href="#core-features">02 Core Features</a> &nbsp;&nbsp;
  <a href="#how-it-works">03 How It Works</a> &nbsp;&nbsp;
  <a href="#install--usage">04 Install &amp; Usage</a> &nbsp;&nbsp;
  <a href="#repository-layout">05 Repository</a>
</p>
</div>

A **headless task-switch compaction plugin** (`v0.5.0`) for **DeepSeek Harness (DSH)**.

After a full round of Docker + Terminal-Bench 4.1 benchmarks, our verdict is simple: **in the 1M-window + high-discount prefix-cache era, simpler compaction is better — for most single-task sessions, doing nothing beats every complex compaction algorithm.**

Accordingly, `v0.5.0` strips out custom RTK pruning, custom summarizers, frontend panels, and token-savings trackers. It adds **no custom pruning or compaction algorithms** and **never overrides DSH native behavior**. It keeps only the two hooks that genuinely help when **explicitly switching between distinct tasks inside a single conversation**, delegating all compaction directly to **DSH's native compaction engine**:

1. **Model-callable `compact_context` tool** (delegates to DSH native compaction)
2. **New-user-message task-switch review** (when the primary model detects a new task, delegates to DSH native compaction to fold prior history)

<p align="center">
  <img alt="Auto Compact workflow preview" src="../../docs/preview.svg" width="100%" />
</p>

<img alt="01" src="../assets/route-01.svg" width="100%" />

## Benchmarks: Doing Nothing Is Usually Best

The full evaluation harness, all tested algorithms, reproduction scripts, and raw logs are open-sourced at **[DDNdles/dont-compact-bench](https://github.com/DDNdles/dont-compact-bench)**, with a complete summary also kept in [benchmarks/RESULTS.md](../../benchmarks/RESULTS.md).

### 1. 5-in-1 Continuous Single-Session Stress Test (`subq/subq-savant-1.4` Max / 1M / simple no-subagent)

Five official Terminal-Bench 4.1 tasks executed sequentially inside **one continuous session**, graded by isolated Docker verifiers:

| Approach | Pass | Assertions | Steps | Total Prompt | Cache Hit | Peak | 50:1 Cost | Cost/Pass | Wall Time | Compaction Activity |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`dsh_native`** (Native DSH) | **3/5** | **131/137** | 280 | 62.42M | 97.16% | 451.6K | \$0.7393 | \$0.2464 | 6,118.8s | Mostly idle turns 1–4, compacts on turn 5 |
| **`baseline_v1`** (`billion-context+rtk`) | 1/5 | 126/137 | 455 | 42.16M | 97.77% | 290.6K | \$0.7119 | \$0.7119 | 5,679.0s | `rtk:51 bili:4C` |
| **`candidate v1`** (Lossless paging) | 2/5 | 130/137 | 347 | 50.41M | **98.19%** | 279.3K | \$0.6622 | \$0.3311 | 5,644.9s | `2P/3Pg/3R (483.0K)` |
| **`candidate v2`** (+ task-switch isolation) | 2/5 | 127/137 | **264** | **27.83M** | 98.01% | **205.6K** | **\$0.3968** | **\$0.1984** | **3,614.3s** | `3P/2Pg/0R (351.5K)` |

### 2. Hardest Single Task `risk-scorer-replay` 4-Way Pricing Aggressiveness Comparison (`subq/subq-savant-1.4` Max / 1M)

| Profile (`in:cr:out`) | Score | Tests | Steps | Total Prompt | Cache Hit | Peak | Output Tok | 50:1 Cost | Wall Time | Operations |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`10:1:160`** (Highest bar, never fired) | **1.0** | **5/5** | **106** | **11.27M** | **99.49%** | 203.9K | **151,558** | **\$0.1331** | **1,236.6s** | **`0/0/0` (did nothing)** |
| **`50:1:200`** (480K guard only) | **1.0** | **5/5** | 270 | 35.37M | 98.88% | 253.2K | 385,736 | \$0.3960 | 4,286.3s | `pressure:1` |
| `10:1:40` (Economic hot paging) | 0.0 | 2/5 | 317 | 36.84M | 98.99% | 208.4K | 351,993 | \$0.3762 | 3,955.9s | `economic:2` |
| `1:1:4` (Uncached aggressive paging) | 0.0 | 2/5 | 433 | 21.08M | 86.94% | **61.9K** | 770,149 | \$0.9300 | 5,204.6s | `economic:60` |

### Key Takeaways
- **Single-task, hot cache, well below window limits: doing nothing wins** (`0/0/0` achieves 99.5% cache hit, lowest cost, fastest runtime, and unbroken reasoning).
- **Fancier pruning/compaction algorithms tend to backfire**: `billion-context + rtk` dropped to `1/5` (455 steps), and aggressive `1:1:4` triggered 60 micro-pages and fell to `2/5` (433 steps, 2× output).
- **When compaction actually helps**: clearing old history when **explicitly switching between unrelated tasks in one conversation** (nearly halving cost and peak context in 5-in-1), plus letting DSH's native overflow compaction handle hard window limits. **That is why this plugin does zero custom pruning and focuses strictly on task switches.**

<img alt="02" src="../assets/route-02.svg" width="100%" />

## Core Features

| Feature | Module | Description |
| --- | --- | --- |
| **1. Model `compact_context` tool** | `src/host/index.ts` + `compact.ts` | Registers a minimal `compact_context({ reason? })` tool so the model can delegate directly to DSH native `ctx.compaction.compactRegion` when wrapping up an unrelated task or switching topics |
| **2. New-user-message task-switch review** | `src/host/compact.ts` | On each new user turn, asks the active primary model whether the message starts a new task (strict JSON `{"newTask": true\|false}`); if `true`, calls DSH native `ctx.compaction.compactRegion` before answering |

<img alt="03" src="../assets/route-03.svg" width="100%" />

## How It Works

- **100% DSH native compaction**: No custom summary prompts, no hand-crafted compaction events, no replacement tool pruner. `cordis.patch.yml` disables zero built-in modules, keeping DSH's native `tool-result-pruner`, `compaction-basic`, and `/compact` completely intact.
- **Zero frontend, zero settings UI, zero savings widget**: Pure Node.js headless backend plugin with zero client bundles, overlays, or system-prompt injection.
- **Strict tool-pairing safety**: Compaction boundaries enforce `toolPairingBalancedBefore` / `toolPairingBalancedAfter` while protecting system messages and the current user turn.

<img alt="04" src="../assets/route-04.svg" width="100%" />

## Install & Usage

### Requirements

| Dependency | Requirement | Notes |
| --- | --- | --- |
| <img alt="DSH" src="../assets/logo-dsh.png" width="16" height="16" align="absmiddle" /> DeepSeek Harness | `>= 0.2.2-rc.1 < 0.3.0` | Works with CLI, Web, and Desktop clients |
| Node.js | `>= 24.0.0` | ESM runtime, zero frontend dependencies |

### Build & Install

```bash
git clone https://github.com/DDNdles/dsh-autocompact.git
cd dsh-autocompact
npm install
npm run verify
npm pack --pack-destination ~/.dsh/plugin-cache
```

**Desktop client**

```powershell
dsh plugin --profile desktop add "file:$env:USERPROFILE\.dsh\plugin-cache\dsh-autocompact-0.5.0.tgz"
```

**CLI / Web profile**

```bash
dsh plugin --profile web add ~/.dsh/plugin-cache/dsh-autocompact-0.5.0.tgz
```

Restart the client and it works out of the box; enable or disable it via DSH's native plugin manager.

<img alt="05" src="../assets/route-05.svg" width="100%" />

## Repository Layout

```text
dsh-autocompact/
├── src/host/
│   ├── index.ts              # Headless Cordis plugin entry (compact_context tool + pre-step review hook)
│   ├── compact.ts            # New-task classifier (newTask) + DSH native ctx.compaction.compactRegion call
│   └── dsh.d.ts              # DSH host type declarations
├── benchmarks/
│   └── RESULTS.md            # Benchmark summary: why doing nothing is usually best
├── docs/                     # DSH plugin detail pages
├── scripts/
│   └── build.mjs             # esbuild single-file host build (no sourcemap, no frontend)
└── cordis.patch.yml          # Inserts dsh-autocompact only; disables no native DSH modules
```
