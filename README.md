# dsh-autocompact

<p>
  <a href="LICENSE"><img alt="License MIT" src="https://img.shields.io/badge/license-MIT-3A7BE0?style=flat-square&labelColor=24292F" /></a>
  <a href="package.json"><img alt="DSH 0.2.x" src="https://img.shields.io/badge/dsh-0.2.x-3A7BE0?style=flat-square&labelColor=24292F" /></a>
  <a href="cordis.patch.yml"><img alt="Cordis Bundle" src="https://img.shields.io/badge/cordis-bundle-3A7BE0?style=flat-square&labelColor=24292F" /></a>
</p>

面向 **DeepSeek Harness (DSH)** 的**自动上下文压缩、记忆增强与实时省流展示插件**。框架沿用 `dsh-sidebar-chat` 与 `dsh-workflow` 的原生 Cordis Bundle + Slots + Typert RPC 架构，将核心压缩与记忆算法完全解耦在独立的 `src/algorithm/` 模块中。

## 核心能力

1. **自动压缩对话，增强上下文与长期记忆**：结合任务边界检测、模型主动压缩工具、工具输出智能剪枝与结构化记忆账本，在长对话与多任务切换中持续保留关键约束、最新纠偏、文件路径与错误根因，避免长上下文“中间遗忘”。
2. **真实省 Token（兼顾辅助成本与 KV 缓存）**：通过低开销剪枝与缓存友好的压缩调度，在扣除所有辅助 LLM 消耗后仍实现显著净省流。
3. **实时可视化省了多少 Token**：
   - **对话底部省流胶囊**（`conversation.input.dock`）：实时显示本会话净省 Token 数、节省比例与优化次数。
   - **右侧栏省流与记忆面板**（`sidebar.right.pane.tab`）：展示净省 Token、历史累计净省、直接裁剪 vs 多轮复利节省、辅助算法消耗、当前上下文压力、增强记忆快照、每次压缩/剪枝时间线，以及一键手动压缩。
   - **原生设置页**（`settings.section`）与 **`/autocompact` 斜杠命令**。

## 架构概览

```text
dsh-autocompact/
├── cordis.patch.yml          # Cordis bundle 声明
├── icon.svg                  # 64×64 插件图标
├── locale/                   # 8 门 DSH 界面语言包（zh / en / ja / de / es / fr / pt / ru）
├── scripts/build.mjs         # esbuild 产物构建（dist/host/index.js + dist/client.js，无 sourcemap）
├── src/
│   ├── algorithm/            # 独立算法模块（零宿主依赖，纯 TypeScript 契约 + 评测实验室）
│   ├── host/                 # DSH Cordis 宿主接入、原生 compaction/* 事务执行、省流统计与 Typert RPC
│   └── client/               # React 客户端：底部省流胶囊、右侧栏详情面板、设置页
└── tests/                    # 宿主适配器、省流账本与端到端集成测试
```

## 安装与开发

### 运行要求

- DeepSeek Harness `>= 0.2.2-rc.1 < 0.3.0`（兼容 Web 与 Desktop）
- Node.js `>= 24.0.0`

### 本地构建、测试与打包

```bash
npm install
npm run verify
npm pack --pack-destination ~/.dsh/plugin-cache
```

### 安装到 DSH

**Web / CLI Profile：**

```bash
dsh plugin --profile web add ~/.dsh/plugin-cache/dsh-autocompact-0.1.0.tgz
```

**Desktop 客户端：**

在客户端 **设置 → 插件 → 从文件安装** 选择 `.tgz` 包，或在关闭客户端后执行：

```powershell
& "$env:LOCALAPPDATA\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add "$env:USERPROFILE\.dsh\plugin-cache\dsh-autocompact-0.1.0.tgz"
```

## 斜杠命令

- `/autocompact`：使用增强算法立即压缩当前会话
- `/autocompact <保留重点>`：携带自定义保留重点立即压缩
- `/autocompact status`：查看本会话与历史累计净省 Token 统计
- `/autocompact reset`：重置本会话省流统计
