# dsh-plugin-penro-loop

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

[English](README.md) | 中文

面向 **DeepSeek Harness (DSH)** 的纯第三方开源插件，零 Core 修改、原生落地论文 [*Penro Loop: The Endless Ascent Inside a Finite Context Window*](https://arxiv.org/html/2612.27532v1)（arXiv:2612.27532v1）的上下文自管理框架。

---

## 核心特性（DSH 原生路线）

即使前缀 KV 缓存命中率很高，长程 Agent 会话反复重读过时工具日志和中间过程仍会产生高昂的 cached-read 费用（$p_c > 0$）并干扰推理。`dsh-plugin-penro-loop` 将 Penro Loop 的**上下文经济学**直接映射到 DSH 原生能力缝上：

- **DSH 原生中段编辑（`SurfaceOp` + `compaction/prune`）**：支持任意连续中段替换 `[i..j] → <penro_summary>` 与打开步骤内纯删除，与 DSH 内置 `token-meter` UI 上下文进度条、投影缓存、人类对话视图（`isAppendSurfaceEvent`）和 V4 JSONL 日志重放保持一致。
- **保前缀的瞬态相位图（`<penro_notice>`）**：仅在经济控制器判定划算或触发硬窗口/定价悬崖制动阀时，在当次 LLM 请求末尾追加临时 `RequestUserInput`，不入持久化日志、跨同步重试保持一致并在提交或压缩后自动清除，减少前序缓存失效。
- **可恢复自消费工具调用（`<penro_receipt>`）**：严格执行 `penro_context(replace)` 原生单调用 fail-closed 校验，在表面提交前持久化待执行的自消费意图，并在下一步 `agent/pre-step` 将工具调用自身替换为紧凑 `<penro_receipt>`，避免摘要正文在上下文中重复。
- **结构化无损归档（$A_t$）与多级溯源目录（$G_t$）**：基于 `ctx.storageDomain`（`penro_loop` per-record 域，采用防碰撞 SHA-256 复合键，兼容 JSON/SQLite 后端），保留换行符（`\r\n`/`\r`）与结构化原始消息，支持超 800 token 自动分页 `catalog/<id>.md`、Fork 子会话自动继承父档案血缘，并提供**沙箱/SSH 安全且受 token 预算约束的 `penro_context(action="read")`**。
- **经济型工具输出卸载（Tool-Output Ingress）**：挂接 `tools/post-execute` 与 `tools/ptc-dispatch-log`，按**实际渲染预览 + 真实尾注**运行 Beta$(a,b)$ 重读概率成本检验，原文双存 `ctx.spillStore` 与 `ctx.storageDomain`，向活跃上下文注入头尾+首个错误行或 JSON/NDJSON 结构化预览。
- **受控只读上下文时间旅行（Contextual Time Travel, $V_t$）**：利用 DSH 的 append-only 会话日志与 `foldSurface()` 离线重放，还原工具调用配对平衡的编辑前历史上下文，通过 `penro_time_travel` 发起只读会诊（不修改工作区文件或当前日志）。跨会话会诊**默认拒绝**，需宿主显式开启或提供鉴权回调。
- **无缝替代 `CompactionEngine`**：继承 `CompactionEngine` 注册为 `ctx.compaction`，接管 `/compact`（完整传递 `sourceCommandId` 以通过 V4 校验）与 `CONTEXT_WINDOW_EXCEEDED` 溢出兜底，支持 `compaction/summary-error` 恢复瀑布、可选 `toolResultPruner`、压缩缩容校验与 `<penro_directory>` 保留。

---

## 兼容性与 Profile 支持矩阵

| 依赖 / 运行环境 | 支持范围 | 说明 |
|---|---|---|
| **DSH 核心版本** | `>=0.3.0-rc.4 <0.4.0` | 已通过 `0.3.0-rc.4` 真实 V4 JSONL 扫描器与 DeepSeek 线缆序列化器验证。 |
| **Node.js** | 插件库/测试 `>=22.18.0`；DSH CLI `^24.22.3 \|\| >=26.13.1` | 通过 `dsh` CLI 运行时需满足 DSH CLI 自身声明的 Node 版本要求。 |
| **`sdk` / `headless` / `acp` profile** | **完整独占支持** *（已在 `0.3.0-rc.4` 实测）* | 根级 `compaction-basic` 与 `spill-policy` 由 `cordis.patch.yml` 自动禁用，执行 `dsh plugin --profile <name> remove dsh-plugin-penro-loop` 后自动完整恢复原生组件。 |
| **`web` / `sdk-preset` profile** | **支持（工具 + 卸载 + 瞬态提示；Preset 隔离压缩说明）** *（已在 `0.3.0-rc.4` 实测）* | 可正常从 GitHub 安装、启动与卸载，`penro_context`、`penro_time_travel`、`/penro`、`<penro_notice>` 与 `spill-policy` 替换均对 preset Agent 生效。但 `dsh-web-app` / `dsh-sdk-preset` 会在各 Agent Preset（如 `preset-standard`、`preset-ptc`）内部挂载隔离的 `compaction-basic` + `command-compact`，因此在 Web Preset 会话中 `/compact` 与 Preset 级自动压缩默认仍走其内部 `BasicCompactionEngine`，如需独占替换需在对应 Preset 的 `config.plugins` 中替换。 |
| **`desktop` profile** | 由 DSH Desktop 保留管理 | 按 DSH CLI 文档，`desktop` profile 由桌面端管理；命令行请使用 `cli` / `web` 或自定义 profile。 |
| **`sdk-minimal` profile** | **不支持默认 `cordis.patch.yml`** | `sdk-minimal` 未挂载 `ctx.storageDomain`，直接启用默认补丁会禁用 `compaction-basic` 且 Penro 无法挂载；自定义 SDK 组合需先挂载 `@deepseek-ai/dsh-storage-domain`。 |
| **纯 PTC 工具注册表** | **仅支持 `find`/`read`/时间旅行** | `penro_context(action="replace")` 要求模型以原生单工具调用发起，嵌套在 `run_code` 中的调用会被 fail-closed 拒绝。 |

---

## 安装方式

直接通过 DSH CLI 从 GitHub 安装（仓库包含预编译 `lib/`，无需 pnpm 构建脚本授权；`dsh plugin` **必须**指定 `--profile <name>`）：

```bash
# 根级 Profile（完整独占替换 compaction-basic 与 spill-policy）：
dsh plugin --profile headless add github:ShiinaOrez/dsh-plugin-penro-loop
# 或：
dsh plugin --profile sdk add github:ShiinaOrez/dsh-plugin-penro-loop

# Preset 级 Web Profile：
dsh plugin --profile web add github:ShiinaOrez/dsh-plugin-penro-loop
```

卸载并自动恢复 DSH 原生 `compaction-basic` 与 `spill-policy`：

```bash
dsh plugin --profile <name> remove dsh-plugin-penro-loop
```

> **Bundle 补丁说明（`cordis.patch.yml`）**：
> 启用本插件包会自动禁用内置的 `compaction-basic` 与 `spill-policy`（保留 `spill-local`、`image-offload`、`tool-result-pruner`），由 Penro Loop 统一接管上下文压缩与经济型工具输出卸载。停用或卸载本插件包后，两个内置插件会自动恢复启用。
> 如手动设置 `enableIngressOffload: false`，请在你的 profile 补丁中重新启用 `spill-policy`。

---

## 配置项

在 profile 的 `cordis.patch.yml` 中覆盖 `penro-loop` 配置：

```yaml
- id: penro-loop
  config:
    preset: latest                     # 'paper-v1' | 'latest'（默认）| 'experimental'
    lambda: 1                          # 建议保守度乘子 >= 1（轻量模型如 Flash 建议设为 2）
    activeWorkHysteresis: 2.0          # 轮内首次切分滞回倍率
    fidelityContract: false            # 在系统提示中附加 5 条事实保真规则
    defaultUsableWindow: 112000        # 适配器未上报 contextWindow 时的兜底窗口
    windowReserveTokens: 16000         # 从模型上下文窗口扣除的安全保留余量
    enableIngressOffload: true         # 启用经济型工具输出卸载
    enableTransientNotice: true        # 在 llm/stream 尾部注入瞬态 <penro_notice>（设为 false 可保持 PreparedDispatch 不变）
    enableTimeTravel: true             # 注册只读 penro_time_travel 工具
    allowCrossSessionTimeTravel: false # 默认拒绝跨会话时间旅行（宿主也可传入 authorizeTimeTravel 回调）
    autoCompactionFallback: true       # 硬溢出 / 触顶时启用紧急压缩兜底
    maxSummaryTokens: 4096
    maxRecallTokens: 12000             # 单次 penro_context(action="read") 汇总 token 上限（同时受剩余窗口余量约束）
    maxOverflowRetries: 2              # 单轮（per-turn）溢出恢复重试上限
    enableCommands: true               # 注册 /penro 人类斜杠命令
    pricing:                           # 可选自定义每百万 token 单价覆盖
      - model: my-custom-model
        inputPerMTok: 2.0
        cacheReadPerMTok: 0.2
        outputPerMTok: 8.0
        pricingCliffTokens: 200000
        pricingCliffMultiplier: 2
```

---

## 模型工具与斜杠命令

### 模型工具（均声明 `host: 'independent'`，兼容本地/沙箱/SSH）
- **`penro_context`**（独占串行工具）：
  - `action: "find"`：按 1–8 条字面子串检索当前活跃完整节点组。
  - `action: "replace"`：原子提交摘要、多摘要合并（支持 `text: null` + 单条汇总完成非相邻折叠）、纯删除（`text: null`）或 `experimental` 尾追加纠错（`correction: true`）。必须作为直接原生工具单独调用；Fail-Closed 拒绝拆断工具调用对、嵌套 PTC 调用或删除最新真实用户请求（`source.kind === 'user'`）。
  - `action: "read"`：沙箱安全、受 token 预算约束地无损召回 `history.txt:<start>-<end>`、节点 ID（如 `r000003`）、`catalog/<id>.md` 或 `tool-out/t01.txt`。
- **`penro_time_travel`**（并发安全只读工具）：
  - `action: "list"`：列出已封存的平衡版本检查点（`v000001`、`cursor_seq` 与编辑前后上下文水位）。
  - `action: "consult"`：对指定检查点、平衡 `cursor_seq` 或宿主授权的 `session_id` 分支发起只读会诊，仅返回精炼结论与缓存命中率。

### 人类斜杠命令（`/penro`）
- `/penro` / `/penro status`：查看完整 `tokenMeter` 活跃上下文水位、`tau`、Beta 重读率 `q`、定价系数、编辑/卸载/召回计数与预估费用（含压缩与时间旅行辅助调用）。
- `/penro map`：无副作用纯净预览当前上下文相位图（不改变策略控制器状态）。
- `/penro preset <paper-v1|latest|experimental>`：为当前会话重建并切换策略预设。
- `/penro lambda <数字>`：在线调节保守度乘子 $\lambda_m$（如 `/penro lambda 2`）。
- `/penro history`：查看历史版本检查点列表。
- `/penro timetravel <v000001|seq> <问题>`：直接发起只读上下文时间旅行会诊。

---

## 纯插件工程权衡说明

为做到**零修改 DSH 核心代码**，本插件采用以下透明的纯插件设计权衡：
1. **瞬态 `<penro_notice>`**：通过不带 `{ prepend: true }` 的 `llm/stream` 监听在尾部追加 `RequestUserInput` 并重派 `this.stream(augmented)`，按 `(turn, step, contentGeneration)` 绑定以保证同步重试不丢失、提交或压缩后即清除。优点是保护前序前缀且不干扰 `session-title`，权衡是带建议步会跳过 `PreparedDispatch` 且临时提示不入冷日志（因此时间旅行重放还原的是持久化表面而非临时相位图）。
2. **纯删除（`text: null`）**：在打开的 step 内使用 `compaction/prune` + 空 `developer/message`（`content: []`），DSH 的 `deriveEventMessage` 会将其折叠为 `null`（0 线缆 token），在 `surface.nodes` 留下 0-token 墓碑节点（Penro 映射器会自动跳过）。所有权在 `session.append` 前以零异步间隙同步复核。
3. **自消费回执时机与崩溃恢复**：将 `penro_context` 自身 `[assistant..tool_result]` 替换为 `<penro_receipt>`（或 `experimental` 尾纠错）的意图在表面提交前持久化至 `SessionMetaRecord.pendingSelfElision`，并在下一步 `agent/pre-step` 应用完成后清除。
4. **独立存储域与双向偏差对账**：归档块、溯源目录与经济账本存于 DSH 的 `ctx.storageDomain`（`penro_loop`）。提交前持久化 `pendingCommitIntent`、归档复用内容哈希校验与日志长度裁剪机制可自动对账“提交后元数据落盘失败”和“日志回滚重启”两种偏差，确保不会破坏或重复关闭 DSH 的 V4 会话日志。未声明 `header.parentSession` 的普通 Fork 会自动预留父级 `history.txt` 行号区间并 fail-closed，避免子归档覆盖父引用。

---

## 开发与验证

```bash
npm install
npm run verify   # 运行 TypeScript 类型检查、单元测试 + 真实 Cordis/DSH 集成与对抗回归测试、开源卫生检查
```

---

## 致谢与协议

采用 **MIT + NO CLAUDE License（`MITNC-1.0` / `LicenseRef-MITNC-1.0`）** 协议（见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)）——在标准 MIT 宽松授权基础上，明确排除 Anthropic, PBC 及其关联方、产品与训练管线的任何使用权（来源：[`the-shop/mitnc`](https://github.com/the-shop/mitnc)，属于基于 MIT 的 source-available 协议）。

- 论文：Xiangjin Xie, *Penro Loop: The Endless Ascent Inside a Finite Context Window*（[arXiv:2612.27532v1](https://arxiv.org/html/2612.27532v1), 2026）
- 参考实现：[muzhi-xie/penro-loop](https://github.com/muzhi-xie/penro-loop)（Apache-2.0）
- 面向宿主：[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness)
