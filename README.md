<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/hero-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/hero.svg" />
  <img alt="dsh-autocompact" src=".github/assets/hero.svg" width="100%" />
</picture>
<p>
  <a href="LICENSE"><img alt="License MIT" src="https://img.shields.io/badge/license-MIT-3A7BE0?style=flat-square&labelColor=24292F" /></a>
  <a href="package.json"><img alt="Node >=24" src="https://img.shields.io/badge/node-%E2%89%A524-3A7BE0?style=flat-square&labelColor=24292F&logo=node.js&logoColor=white" /></a>
  <a href="package.json"><img alt="DSH 0.2.x" src="https://img.shields.io/badge/dsh-0.2.x-3A7BE0?style=flat-square&labelColor=24292F" /></a>
  <a href="src/algorithm/index.ts"><img alt="TypeScript 5.9" src="https://img.shields.io/badge/typescript-5.9-3A7BE0?style=flat-square&labelColor=24292F&logo=typescript&logoColor=white" /></a>
  <a href="src/algorithm/index.ts"><img alt="Net Saved 82.4%" src="https://img.shields.io/badge/net_saved-82.4%25-16A34A?style=flat-square&labelColor=24292F" /></a>
</p>
<p>
  <img alt="DeepSeek Harness" src=".github/assets/logo-dsh.png" width="22" height="22" align="absmiddle" />
  &nbsp;<strong>DeepSeek Harness</strong>
</p>
<p>
  <a href="#核心架构">01 核心架构</a> &nbsp;&nbsp;
  <a href="#算法与基准">02 算法与基准</a> &nbsp;&nbsp;
  <a href="#安装与使用">03 安装与使用</a> &nbsp;&nbsp;
  <a href="#能力与界面">04 能力与界面</a> &nbsp;&nbsp;
  <a href="#仓库结构">05 仓库结构</a>
</p>
</div>

面向 **DeepSeek Harness (DSH)** 的**自动上下文压缩、跨纪元记忆增强与实时省流计量插件**。内置 **`epoch-memory-compactor@3.0.0`** 算法：基于 RTK 风格单次缓存稳定剪枝治理工具输出、使用主模型完成新消息任务切换审查与结构化摘要压缩、提供对标手动 `/compact` 的模型自主全量压缩工具 `compact_context`，并将每轮净节省的 Token 数量实时呈现于原生「Token 用量」详情中。

<p align="center">
  <img alt="自动上下文压缩界面预览" src="docs/preview.zh.svg" width="100%" />
</p>

> **设计原则**：核心压缩算法（`src/algorithm/`）与 DSH 宿主框架彻底解耦，保持恒定系统提示前缀与单次工具剪枝（保护 KV Cache 命中率）；摘要与新消息审查严格由主模型完成（零规则兜底、Fail-Fast）；完整遵守 DSH `0.2.2-rc.x` 的 `compaction/prune` 与 `compaction/summary` 声明协议，保证 `tool_call / tool_result` 成对完整与 token 严格净缩减。

<img alt="01" src=".github/assets/route-01.svg" width="100%" />

## 核心架构

| 层级 | 核心组件 | 职责说明 |
| --- | --- | --- |
| **宿主适配** | `src/host/index.ts` + `adapter.ts` | 通过 `cordis.patch.yml` 替换内置 `compaction-basic` / `tool-result-pruner` / `command-compact`，注册官方 `ctx.compaction` 引擎、`/compact` 命令与 `compact_context` 工具 |
| **核心算法** | `src/algorithm/`（`epoch-memory-compactor@3.0.0`） | 零依赖纯 TypeScript 实现：RTK 风格按工具分流剪枝、纯主模型新消息审查、主模型结构化摘要、模型自主 `compact_context` 全量压缩、大窗口长单轮压力压缩与跨纪元记忆账本 |
| **省流计量** | `src/host/savings.ts` + `rpc.ts` | 实时计算单次直接裁剪、多轮复利输入节省、辅助模型消耗与净省 Token，持久化至 `~/.dsh/dsh-autocompact/`，并保留 `dshAutocompact/getGlobalStats` 全会话汇总接口 |
| **原生界面** | 原生 Token 用量集成 + 原生设置页 | 零侵入融入原生「Token 用量」详情与原生设置页，不增加多余胶囊或侧边栏，完整继承 DSH 明/暗主题与 8 门界面语言 |

<img alt="02" src=".github/assets/route-02.svg" width="100%" />

## 算法与基准

`epoch-memory-compactor@3.0.0` 采用四层联动策略：

1. **RTK 风格工具输出剪枝（`pruner.ts`）**：按真实 `toolName` / `toolArgs` 分流（`skill` / 常规 `read` / 常规 `glob` 原样保留，仅对 lockfile / 超长单行 / `grep` / `web` / shell 输出做单次无损优先裁剪），只处理最新未读尾部工具结果，杜绝重复二次剪枝与 KV 缓存破坏
2. **纯主模型新消息审查（`index.ts`）**：新用户消息到来且前置安全历史达到 `minTokensToCompact`（且非孤立 checkpoint）时，由主模型（`purpose: 'classify'`）判定是否切题或完成旧任务需要先行压缩；同任务追问与纠错不压缩，判定切题则全量折叠前置历史并保留新消息
3. **模型自主 `compact_context` 与大窗口压力压缩（`index.ts`）**：`compact_context({ action: 'compact', reason, focus })` 无需 `seq` 参数即可像手动 `/compact` 一样全量压缩旧历史（自动保护热尾与最小 token 门槛），并在静态常量系统提示词中给出清晰调用指引；针对 >=256k 大窗口叠加 160k 软上限与 KV 缓存摊销判断
4. **跨纪元记忆账本（`memory.ts`）**：维护 `Pinned Memory` 与活跃笔记，识别中英文后期显式纠错并以词边界 + 领域约束淘汰过时事实，作为主模型摘要锚点传入

在独立评测实验室（`src/algorithm/lab/eval.mjs`，4 个长对话压力场景）上的实测结果：

| 评测场景 | 关键记忆召回率 | 净省 Token | KV Cache 加权省流 | 最终窗口缩减 | 安全违规 |
| --- | :---: | :---: | :---: | :---: | :---: |
| `multi-task-switch`（多任务切换） | **100%** | **84.0%**（162.2k） | **82.6%** | -95.2% | 0 |
| `tool-heavy-debug`（重工具调试） | **100%** | **87.3%**（139.0k） | **88.3%** | -91.1% | 0 |
| `spec-and-corrections`（规范纠错） | **100%** | **72.8%**（46.9k） | **77.4%** | -83.9% | 0 |
| `pressure-overflow`（上下文溢出） | **100%** | **85.5%**（116.0k） | **86.9%** | -90.1% | 0 |
| **平均表现（vs Naive-80% 基线）** | **100%** | **82.4%**（基线 18.9%） | **83.8%**（基线 -2.2%） | **-90.1%** | **0** |

<img alt="03" src=".github/assets/route-03.svg" width="100%" />

## 安装与使用

### 运行要求

| 依赖 | 要求 | 说明 |
| --- | --- | --- |
| <img alt="DSH" src=".github/assets/logo-dsh.png" width="16" height="16" align="absmiddle" /> DeepSeek Harness | `>= 0.2.2-rc.1 < 0.3.0` | 同时兼容 CLI、Web 与 Desktop 客户端 |
| Node.js | `>= 24.0.0` | ESM 运行时，零原生二进制依赖 |

### 构建与安装

```bash
git clone https://github.com/DDNdles/dsh-autocompact.git
cd dsh-autocompact
npm install
npm run verify
npm pack --pack-destination ~/.dsh/plugin-cache
```

**Desktop 客户端安装**

```powershell
dsh plugin --profile desktop add "file:$env:USERPROFILE\.dsh\plugin-cache\dsh-autocompact-0.2.0.tgz"
```

**CLI / Web Profile 安装**

```bash
dsh plugin --profile web add ~/.dsh/plugin-cache/dsh-autocompact-0.2.0.tgz
```

重启客户端后即可自动生效：
1. 在 **设置 → 自动压缩** 中可开关插件、切换策略强度（保守 / 均衡 / 激进）以及细粒度算法策略
2. 在任意对话中可直接使用 `/compact` 或 `/compact <重点说明>` 立即触发智能压缩（已无缝替换内置压缩引擎与 `/compact`）

<img alt="04" src=".github/assets/route-04.svg" width="100%" />

## 能力与界面

| 界面 / 能力 | 位置 | 特性说明 |
| --- | --- | --- |
| **原生 Token 用量集成** | 底部「Token 用量」浮层 | 不增加额外顶部胶囊或右侧栏，直接在原生「Token 用量」详情中展示当前会话自动压缩已省 Token、直减/复利分解与压缩/剪枝次数 |
| **全会话省流统计接口** | `dshAutocompact/getGlobalStats` | 后端持续持久化所有会话累计省流数据（`~/.dsh/dsh-autocompact/stats.json`），供 RPC 接口查询，前端界面保持极简不展示 |
| **原生设置页** | 设置 → 自动压缩 | 仿原生卡片布局与策略选择器，快速切换保守/均衡/激进模式及 4 项算法开关 |
| **模型自控工具** | Agent 工具列表 | 向模型暴露 `compact_context`，支持在阶段节点主动折叠安全区间或钉选核心记忆事实 |

<img alt="05" src=".github/assets/route-05.svg" width="100%" />

## 仓库结构

```text
dsh-autocompact/
├── src/
│   ├── algorithm/                # 独立零依赖压缩算法：contracts / pruner / memory / index / lab 评测
│   ├── host/                     # Cordis 宿主入口、DSH 压缩协议适配、省流计量、设置存储与 Typert RPC
│   └── client/                   # 前端组件：原生 Token 用量省流桥接、原生设置页与 8 语国际化
├── locale/                       # 8 门 DSH 界面语言包（zh / en / ja / de / es / fr / pt / ru）
├── docs/                         # DSH 插件详情页文档与矢量预览图（DETAIL.zh.md / DETAIL.md / preview*.svg）
├── scripts/                      # esbuild 无 sourcemap 双端构建脚本
└── tests/                        # 算法、宿主协议、省流统计、主机钩子与前端组件单测套件
```

<details>
<summary>展开查看命令与模型工具一览</summary>

| 名称 | 类型 | 作用 |
| --- | --- | --- |
| `/compact [<重点说明>]` | 斜杠命令 | 替换原生 `/compact`，立即触发手动压缩，可选指定重点保留的主题或约束 |
| `compact_context` | 模型工具 | `action: "compact"` 折叠安全区间，`action: "pin"` 钉选长期记忆事实 |

</details>
