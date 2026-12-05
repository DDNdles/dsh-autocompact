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
  <a href="package.json"><img alt="TypeScript 5.9" src="https://img.shields.io/badge/typescript-5.9-3A7BE0?style=flat-square&labelColor=24292F&logo=typescript&logoColor=white" /></a>
  <a href="https://github.com/DDNdles/dont-compact-bench"><img alt="Benchmarks" src="https://img.shields.io/badge/benchmarks-dont--compact--bench-3A7BE0?style=flat-square&labelColor=24292F" /></a>
</p>
<p>
  <img alt="DeepSeek Harness" src=".github/assets/logo-dsh.png" width="22" height="22" align="absmiddle" />
  &nbsp;<strong>DeepSeek Harness</strong>
</p>
<p>
  <strong>简体中文</strong> ·
  <a href=".github/i18n/README.en.md">English</a> ·
  <a href=".github/i18n/README.ja.md">日本語</a> ·
  <a href=".github/i18n/README.de.md">Deutsch</a> ·
  <a href=".github/i18n/README.es.md">Español</a> ·
  <a href=".github/i18n/README.fr.md">Français</a> ·
  <a href=".github/i18n/README.pt.md">Português</a> ·
  <a href=".github/i18n/README.ru.md">Русский</a>
</p>
<p>
  <a href="#算法实测什么都不做是最好的">01 算法实测</a> &nbsp;&nbsp;
  <a href="#核心能力">02 核心能力</a> &nbsp;&nbsp;
  <a href="#工作原理">03 工作原理</a> &nbsp;&nbsp;
  <a href="#安装与使用">04 安装与使用</a> &nbsp;&nbsp;
  <a href="#仓库结构">05 仓库结构</a>
</p>
</div>

面向 **DeepSeek Harness (DSH)** 的**无头任务切换压缩插件**（`v0.5.0`）。

经过一轮完整的 Docker + Terminal-Bench 4.1 实测后，我们的结论很明确：**在 1M 窗口 + 高前缀缓存折扣下，压缩算法越简单越好——绝大多数单任务场景「什么都不做」就是最好的。**

因此 `v0.5.0` 彻底删掉了自定义 RTK 剪枝、自定义摘要、前端页面与省流统计，**不另搞任何压缩剪枝算法，不劫持 DSH 原生能力**，只保留对**「同一条对话内明确切换多个不同任务」**真正有帮助的两件事，底层全部直接调用 **DSH 原生压缩引擎**：

1. **注册给模型的 `compact_context` 压缩工具**（调用 DSH 原生压缩）
2. **用户新消息主模型审查**（判定切换到新任务时，调用 DSH 原生压缩折叠前置历史）

<p align="center">
  <img alt="自动上下文压缩工作原理预览" src="docs/preview.zh.svg" width="100%" />
</p>

<img alt="01" src=".github/assets/route-01.svg" width="100%" />

## 算法实测：什么都不做是最好的

完整评测代码、全部对比算法、复现脚本与原始日志已独立开源在 **[DDNdles/dont-compact-bench](https://github.com/DDNdles/dont-compact-bench)**，本仓库 [benchmarks/RESULTS.md](benchmarks/RESULTS.md) 也保留了完整汇总。

### 1. 5 题单会话连续压测（`subq/subq-savant-1.4` Max / 1M / 简易无子代理）

5 道官方 Terminal-Bench 4.1 题顺序塞入**同一条连续会话**，独立 Docker Verifier 评分：

| 方案 | 通过 | 断言 | 步数 | 总 Prompt | 缓存命中 | 峰值 | 50:1 费用 | 单通过成本 | 总耗时 | 压缩行为 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`dsh_native`**（原生 DSH） | **3/5** | **131/137** | 280 | 62.42M | 97.16% | 451.6K | \$0.7393 | \$0.2464 | 6,118.8s | 前 4 轮基本不动，第 5 轮才压 |
| **`baseline_v1`**（原版 `billion-context+rtk`） | 1/5 | 126/137 | 455 | 42.16M | 97.77% | 290.6K | \$0.7119 | \$0.7119 | 5,679.0s | `rtk:51 bili:4C` |
| **`candidate v1`**（无损分页） | 2/5 | 130/137 | 347 | 50.41M | **98.19%** | 279.3K | \$0.6622 | \$0.3311 | 5,644.9s | `2P/3Pg/3R (483.0K)` |
| **`candidate v2`**（+新任务防串味） | 2/5 | 127/137 | **264** | **27.83M** | 98.01% | **205.6K** | **\$0.3968** | **\$0.1984** | **3,614.3s** | `3P/2Pg/0R (351.5K)` |

### 2. 最难单题 `risk-scorer-replay` 4 档激进度并发对照（`subq/subq-savant-1.4` Max / 1M）

| 档位 (`in:cr:out`) | 得分 | 测试 | 步数 | 总 Prompt | 缓存命中 | 峰值 | 输出 Tok | 50:1 费用 | 耗时 | 触发操作 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`10:1:160`**（门槛最高，全程未压缩） | **1.0** | **5/5** | **106** | **11.27M** | **99.49%** | 203.9K | **151,558** | **\$0.1331** | **1,236.6s** | **`0/0/0`（什么都没干）** |
| **`50:1:200`**（仅 480K 守卫） | **1.0** | **5/5** | 270 | 35.37M | 98.88% | 253.2K | 385,736 | \$0.3960 | 4,286.3s | `pressure:1` |
| `10:1:40`（经济热分页） | 0.0 | 2/5 | 317 | 36.84M | 98.99% | 208.4K | 351,993 | \$0.3762 | 3,955.9s | `economic:2` |
| `1:1:4`（无缓存激进分页） | 0.0 | 2/5 | 433 | 21.08M | 86.94% | **61.9K** | 770,149 | \$0.9300 | 5,204.6s | `economic:60` |

### 结论很简单
- **单任务、热缓存、未撞上限时：什么都不做最好**（`0/0/0` 吃满 99.5% 缓存，最快最省且不打断推理连贯性）。
- **越花哨的压缩剪枝算法越容易倒贴**：`billion-context + rtk` 做到 `1/5`（455 步），激进 `1:1:4` 切出 60 次微分页做到 `2/5`（433 步 / 输出翻倍）。
- **什么时候压缩才真有用**：**单对话内明确切换多个不同任务**时清掉旧任务上下文（5-in-1 压掉近一半费用与峰值），以及真快撞窗口上限时交给 DSH 原生溢出压缩兜底。**所以这个插件不做任何额外剪枝/压缩算法，只解决“单对话换任务”这一件事。**

<img alt="02" src=".github/assets/route-02.svg" width="100%" />

## 核心能力

| 能力 | 模块 | 说明 |
| --- | --- | --- |
| **1. 模型压缩工具 `compact_context`** | `src/host/index.ts` + `compact.ts` | 向模型注册极简工具 `compact_context({ reason? })`，仅在单对话内明确结束无关任务或切换话题时，直接调用 DSH 原生 `ctx.compaction.compactRegion` 折叠前置历史 |
| **2. 用户新消息新任务审查** | `src/host/compact.ts` | 每轮收到用户新消息时，调用当前主模型判断是否为新任务（严格返回 `{"newTask": true\|false}`）；判定为新任务时调用 DSH 原生 `ctx.compaction.compactRegion` 压缩前置历史后再继续回答 |

<img alt="03" src=".github/assets/route-03.svg" width="100%" />

## 工作原理

- **100% 使用 DSH 原生压缩**：不自造摘要提示词、不手写压缩事件、不替换工具剪枝器。`cordis.patch.yml` 不禁用任何内置模块，完整保留 DSH 原生 `tool-result-pruner`、`compaction-basic` 与 `/compact`。
- **零前端、零设置页、零省流统计**：纯 Node 后端无头插件，不注入任何前端脚本、浮层或 System Prompt 文本。
- **严守工具配对安全边界**：压缩区段选择严格校验 `toolPairingBalancedBefore` / `toolPairingBalancedAfter`，保护系统消息与当前新用户消息。

<img alt="04" src=".github/assets/route-04.svg" width="100%" />

## 安装与使用

### 运行要求

| 依赖 | 要求 | 说明 |
| --- | --- | --- |
| <img alt="DSH" src=".github/assets/logo-dsh.png" width="16" height="16" align="absmiddle" /> DeepSeek Harness | `>= 0.2.2-rc.1 < 0.3.0` | 兼容 CLI、Web 与 Desktop 客户端 |
| Node.js | `>= 24.0.0` | ESM 运行时，纯后端零前端依赖 |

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
dsh plugin --profile desktop add "file:$env:USERPROFILE\.dsh\plugin-cache\dsh-autocompact-0.5.0.tgz"
```

**CLI / Web Profile 安装**

```bash
dsh plugin --profile web add ~/.dsh/plugin-cache/dsh-autocompact-0.5.0.tgz
```

重启客户端即开即用，启停直接通过 DSH 原生插件管理控制。

<img alt="05" src=".github/assets/route-05.svg" width="100%" />

## 仓库结构

```text
dsh-autocompact/
├── src/host/
│   ├── index.ts              # Cordis 无头插件入口（注册 compact_context 与新消息审查钩子）
│   ├── compact.ts            # 新任务判断（newTask）与 DSH 原生 ctx.compaction.compactRegion 调用
│   └── dsh.d.ts              # DSH 宿主类型声明
├── benchmarks/
│   └── RESULTS.md            # 实测汇总：为什么「什么都不做」通常最好
├── docs/                     # DSH 插件详情页文档
├── scripts/
│   └── build.mjs             # esbuild 仅构建后端单文件产物（无 sourcemap、无前端）
└── cordis.patch.yml          # 仅插入 dsh-autocompact，不禁用任何 DSH 原生模块
```
