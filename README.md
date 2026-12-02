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
</p>
<p>
  <img alt="DeepSeek Harness" src=".github/assets/logo-dsh.png" width="22" height="22" align="absmiddle" />
  &nbsp;<strong>DeepSeek Harness</strong>
</p>
<p>
  <a href="#核心能力">01 核心能力</a> &nbsp;&nbsp;
  <a href="#工作原理">02 工作原理</a> &nbsp;&nbsp;
  <a href="#安装与使用">03 安装与使用</a> &nbsp;&nbsp;
  <a href="#用量集成">04 用量集成</a> &nbsp;&nbsp;
  <a href="#仓库结构">05 仓库结构</a>
</p>
</div>

面向 **DeepSeek Harness (DSH)** 的**极简上下文压缩插件**（`v0.4.1`）。零配置、无冗余设置页、不劫持内置 `/compact` 与溢出压缩、不向 System Prompt 注入额外指令，只做三件直接有效的事：

1. **RTK 工具输出剪枝**
2. **注册给模型的 `compact_context` 压缩工具**
3. **用户新消息主模型审查（判定为新任务即压缩）**

<p align="center">
  <img alt="原生 Token 用量省流集成预览" src="docs/preview.zh.svg" width="100%" />
</p>

<img alt="01" src=".github/assets/route-01.svg" width="100%" />

## 核心能力

| 能力 | 模块 | 说明 |
| --- | --- | --- |
| **1. RTK 工具输出剪枝** | `src/host/rtk.ts` | 仅通过 `cordis.patch.yml` 替换内置 `tool-result-pruner`；按真实工具类型分流，单次裁剪最新未读尾部工具结果（保护 `skill` / 常规 `read` / 常规 `glob`，清理 shell 噪声、grep 按文件聚合、HTML/base64 清洗、lockfile 头尾截断），不破坏历史 KV Cache |
| **2. 模型压缩工具 `compact_context`** | `src/host/index.ts` + `compact.ts` | 向模型注册极简工具 `compact_context({ reason?, focus? })`，模型在完成子任务或大量探索后可自主决定将历史上下文折叠为摘要 Checkpoint |
| **3. 用户新消息新任务审查** | `src/host/compact.ts` | 每轮收到用户新消息时，调用当前主模型判断是否为新任务（严格返回 `{"newTask": true\|false}`，Fail-Fast 零规则兜底）；判定为新任务则先压缩前置历史再继续回答 |

<img alt="02" src=".github/assets/route-02.svg" width="100%" />

## 工作原理

- **不侵入 DSH 原生能力**：`cordis.patch.yml` 仅禁用内置 `tool-result-pruner`，完整保留 DSH 原生 `compaction-basic`（上下文溢出保护）与 `/compact` 斜杠命令。
- **不污染系统提示词**：不向 `ctx.systemPrompt` 注入额外文本，避免在无需压缩的对话中干扰模型指令遵循。
- **原生 DSH 压缩协议**：RTK 剪枝严格写入 `compaction/prune` + `tool/result(surfaceOp: replace)`；主模型摘要严格遵守 `tool_call / tool_result` 配对安全边界并写入 `compaction/start → compaction/summary → user/message(surfaceOp: replace) → compaction/end`，确保仅在 token 严格净缩减时提交。

<img alt="03" src=".github/assets/route-03.svg" width="100%" />

## 安装与使用

### 运行要求

| 依赖 | 要求 | 说明 |
| --- | --- | --- |
| <img alt="DSH" src=".github/assets/logo-dsh.png" width="16" height="16" align="absmiddle" /> DeepSeek Harness | `>= 0.2.2-rc.1 < 0.3.0` | 兼容 CLI、Web 与 Desktop 客户端 |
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
dsh plugin --profile desktop add "file:$env:USERPROFILE\.dsh\plugin-cache\dsh-autocompact-0.4.1.tgz"
```

**CLI / Web Profile 安装**

```bash
dsh plugin --profile web add ~/.dsh/plugin-cache/dsh-autocompact-0.4.1.tgz
```

重启客户端即开即用，启停直接通过 DSH 原生插件管理控制。

<img alt="04" src=".github/assets/route-04.svg" width="100%" />

## 用量集成

- **零额外界面**：不增加设置页、顶部胶囊或右侧边栏。
- **原生「Token 用量」浮层**：仅通过轻量无头桥接将本会话自动压缩已省 Token、直减/复利分解及压缩/剪枝次数融入底部原生「Token 用量」详情（支持 8 门 DSH 界面语言）。

<img alt="05" src=".github/assets/route-05.svg" width="100%" />

## 仓库结构

```text
dsh-autocompact/
├── src/
│   ├── host/
│   │   ├── index.ts              # Cordis 插件入口（注册 compact_context、pre-step 钩子与只读 RPC）
│   │   ├── rtk.ts                # RTK 单次工具输出剪枝
│   │   ├── compact.ts            # 新消息审查（newTask）与主模型摘要压缩写入
│   │   ├── savings.ts            # 会话与全局省流统计
│   │   ├── rpc.ts                # 只读 Typert RPC 服务
│   │   └── dsh.d.ts              # DSH 宿主类型声明
│   └── client/
│       ├── index.tsx             # 极简客户端入口（locale + Token 用量桥接）
│       ├── usage-bridge.tsx      # 原生「Token 用量」省流注入桥接
│       ├── rpc.ts                # 客户端 RPC 调用封装
│       └── locale.ts             # 多语工具
├── locale/                       # 8 门 DSH 界面语言包（zh / en / ja / de / es / fr / pt / ru）
├── docs/                         # DSH 插件详情页文档与矢量预览图
├── scripts/                      # esbuild 无 sourcemap 双端构建脚本
└── cordis.patch.yml              # 仅禁用内置 tool-result-pruner 并注入本插件
```
