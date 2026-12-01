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

面向 **DeepSeek Harness (DSH)** 的**自动上下文压缩、跨纪元记忆增强与实时省流计量插件**。内置确定性算法 **`epoch-memory-compactor@2.0.0`**，零额外模型消耗即可即时剪枝冗长工具输出、按任务切换与上下文压力安全折叠历史、维护支持纠错覆盖的结构化记忆账本，并将每轮净节省的 Token 数量实时呈现于对话界面。

<p align="center">
  <img alt="自动上下文压缩界面预览" src="docs/preview.zh.svg" width="100%" />
</p>

> **设计原则**：核心压缩算法（`src/algorithm/`）与 DSH 宿主框架彻底解耦，保持零额外 LLM 摘要消耗与恒定系统提示前缀（保护 KV Cache 命中率）；严格遵守 DSH `0.2.2-rc.x` 的 `compaction/prune` 与 `compaction/summary` 声明协议，保证 `tool_call / tool_result` 成对完整与 token 严格净缩减。

<img alt="01" src=".github/assets/route-01.svg" width="100%" />

## 核心架构

| 层级 | 核心组件 | 职责说明 |
| --- | --- | --- |
| **宿主适配** | `src/host/index.ts` + `adapter.ts` | 接入 `agent/pre-step`、`agent/request-error`、`session/event`、`systemPrompt`、`/autocompact` 与 `compact_context`，严格执行 DSH 原生压缩协议 |
| **核心算法** | `src/algorithm/`（`epoch-memory-compactor@2.0.0`） | 零依赖纯 TypeScript 实现：即时工具出力去噪、任务边界检测、上下文压力调度、跨纪元记忆账本与纠错覆盖 |
| **省流计量** | `src/host/savings.ts` + `rpc.ts` | 实时计算单次直接裁剪、多轮复利输入节省、辅助消耗与净省 Token，持久化至 `~/.dsh/dsh-autocompact/stats.json`，并保留 `dshAutocompact/getGlobalStats` 全会话汇总接口 |
| **原生界面** | 原生 Token 用量集成 + 原生设置页 | 零侵入融入原生「Token 用量」详情与原生设置页，不增加多余胶囊或侧边栏，完整继承 DSH 明/暗主题与 8 门界面语言 |

<img alt="02" src=".github/assets/route-02.svg" width="100%" />

## 算法与基准

`epoch-memory-compactor@2.0.0` 采用三层联动策略：

1. **工具输出即时剪枝（`pruner.ts`）**：对新到达的大体积工具输出按行打分，保留首尾行、错误/结论、路径与标识符，剔除重复和 `info/debug/heartbeat` 噪声，在后续轮次叠加前即大幅减负
2. **多信号安全区间压缩（`index.ts`）**：结合显式任务切换、上轮完成态 + 低词法重叠（Dice < 0.12）、上下文压力阈值与模型主动 `compact_context` 调用，仅在 `safeCutBefore/After` 边界执行且保证净缩减
3. **跨纪元记忆账本（`memory.ts`）**：维护 `Pinned Memory` 与活跃笔记，识别后期显式纠错（如 `change retries from 3 to 7`）并以词边界 + 领域约束淘汰过时事实，按预算优先渲染最新关键记忆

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
dsh plugin --profile desktop add "file:$env:USERPROFILE\.dsh\plugin-cache\dsh-autocompact-0.1.5.tgz"
```

**CLI / Web Profile 安装**

```bash
dsh plugin --profile web add ~/.dsh/plugin-cache/dsh-autocompact-0.1.5.tgz
```

重启客户端后即可自动生效：
1. 在 **设置 → 自动压缩** 中可开关插件、切换策略强度（保守 / 均衡 / 激进）以及细粒度算法策略
2. 在任意对话中可随时使用 `/autocompact` 立即压缩、`/autocompact status` 查看省流统计或 `/autocompact reset` 重置当前会话计数

<img alt="04" src=".github/assets/route-04.svg" width="100%" />

## 能力与界面

| 界面 / 能力 | 位置 | 特性说明 |
| --- | --- | --- |
| **原生 Token 用量集成** | 底部「Token 用量」浮层 | 不增加额外顶部胶囊或右侧栏，直接在原生「Token 用量」详情中展示当前会话自动压缩已省 Token、直减/复利分解与压缩/剪枝次数 |
| **全会话省流统计接口** | `dshAutocompact/getGlobalStats` | 后端持续持久化所有会话累计省流数据（`~/.dsh/dsh-autocompact/stats.json`），供 RPC 与 `/autocompact status` 查询，前端界面保持极简不展示 |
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
| `/autocompact [focus]` | 斜杠命令 | 立即触发手动压缩，可选指定重点保留的主题或约束 |
| `/autocompact status` | 斜杠命令 | 查看当前会话与历史累计净省 Token 报告 |
| `/autocompact reset` | 斜杠命令 | 重置当前会话的省流统计 |
| `compact_context` | 模型工具 | `action: "compact"` 折叠安全区间，`action: "pin"` 钉选长期记忆事实 |

</details>
