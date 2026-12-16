---
title: 多 Agent 编程工作台架构与开源生态横向调研快照
verified_at: 2026-12-16
freshness_ttl_days: 60
status: point-in-time-snapshot
observed_versions:
  dsh_octopus: "3.0.3 (main commits e7fb131..1b38564)"
  dsh: "0.3.0-rc.2"
  zed_acp: "Agent Client Protocol v1 (JSON-RPC over stdio, 2026-12)"
  orca: "stablyai/orca (2026-12 snapshot)"
  t3_code: "pingdotgg/t3code (2026-12 snapshot)"
  superset_paradev: "parallel git-worktree multi-agent IDE ecosystem (2026-12)"
  vibe_kanban: "BloopAI/vibe-kanban (2026-12 snapshot)"
  herdr: "herdrdev/herdr (2026-12 snapshot)"
  oh_my_opencode: "code-yeongyu/oh-my-opencode (2026-12 snapshot)"
  gemini_cli: "Gemini CLI ACP v1 template (2026-12)"
  goose: "Block Goose ACP v1 template (2026-12)"
recheck_triggers:
  - "距 verified_at 超过 60 天"
  - "计划重新做执行器选型（如评估是否接入 Claude Code）、升级 ACP 协议版本或调整前端架构"
  - "对比对象（Orca / T3 Code / Vibe Kanban / Herdr / Zed ACP / Gemini CLI / Goose）发布大版本或变更协议规范"
  - "DSH 宿主发布新大版本并变更插件槽位、沙箱或原生 Team/Subagent 能力"
---

# 多 Agent 编程工作台架构与开源生态横向调研快照（2026-12）

> [!IMPORTANT]
> **给 AI 与协作者的防过期核验守则（必读）**
>
> 1. 本文档是 **`2026-12-16` 时间点的历史横向调研快照**，核心价值在于**复用对比维度与架构演进背景**，**绝不能将其中的上游状态当作当前最新事实直接引用**。
> 2. 只要命中以下任一条件，**禁止直接照抄本文档结论**：
>    - 当前日期距 `verified_at`（`2026-12-16`）超过 **60 天**；
>    - 任务涉及**重新选型、接入新执行器（含重新评估 Claude Code）、升级 ACP 协议或重构前端/工作台**；
>    - 任意目标开源项目或本机 CLI 发布了新版本。
> 3. 正确用法：**先按第 4 节「可复验核查锚点」检索上游最新官方文档/源码或执行本地探针，仅对照自 `2026-12-16` 以来的增量变化（Delta）更新评估**，严禁盲信过期快照。

---

## 1. 同类开源多 Agent 编程工具横向对比（截至 2026-12-16 观测）

| 维度 | **DSH Octopus**（M1–M4 重构后） | **Orca** (`stablyai/orca`) | **T3 Code** (`pingdotgg/t3code`) | **Vibe Kanban** (`BloopAI/vibe-kanban`) | **Herdr** (`herdrdev/herdr`) | **Oh My OpenCode** | **Zed ACP 生态** |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **产品形态** | DSH 宿主内嵌多 Agent 调度插件（一主舞台 + 三轻触点 + 总控模式） | 独立 Electron/桌面多 Agent 编排工作台 | 独立轻量 Web/桌面多会话编码前端 | 独立任务看板驱动的并行 Agent 编排器（Rust + Web） | 面向多并行 Worktree 的独立轻量编码调度器 | OpenCode 生态的多角色/多子代理增强插件 | 编辑器与本机编程 Agent 之间的开放协议标准（JSON-RPC over stdio） |
| **智能选路与多账号治理** | **强项**：四维路由（执行器 × 账号 × 模型 × 档位）、5h/7d 额度感知、公开跑分证据板、Dry-run 预演与排除解释 | 以人工按任务/工作树手动选定 Agent 与模型为主 | 以人工按线程选择本地/远端模型与 CLI 为主 | 看板卡片手工指派执行器与分支，弱化自动能力路由 | 侧重快速并发派发与切换，较少多账号精细额度调度 | 具备基于任务类别/角色的提示词与模型路由预设，绑定 OpenCode 生态 | 协议层不负责多账号路由，仅协商单次会话的 model / configOption |
| **Worktree 隔离与合入流水线** | **强项**：支持三档写策略、`.worktreeinclude` 环境准备、行级 Diff 批注回传、1–100 成员批量预检 + 原子 CAS Squash 合入 + 断电检出恢复 | **标杆**：原生多 Worktree 并行开发、内置终端/浏览器、顺滑的分支切换与 PR/合并体验 | 支持 Git worktree 线程隔离与轻量 Diff 审阅 | 以任务卡片绑定独立 worktree，支持并行开发与审阅合并 | 专注轻量多 worktree 并行调度与快速 diff 检查 | 依赖 OpenCode 自身工作区与外部 Git 流程 | 协议层仅传递 `cwd`，不定义 worktree 生命周期或批量合入 |
| **OS 沙箱与安全边界** | **强项**：统一 `AgentConfinement`（Linux `bwrap` + 凭据/`.env*` 遮蔽 + Option A `safe-commit`）+ `decideDelegatedPermission` 外发红线 + 回环 HTTP MCP 权限裁剪 | 侧重开发者本机信任与便捷性，主要复用各 CLI 原生沙箱与宿主终端 | 复用底层 CLI 原生沙箱与审批交互 | 主要依赖容器或各 CLI 自身审批/权限模型 | 复用宿主与 CLI 自身权限边界 | 依赖 OpenCode 内置工具权限规则 | 定义 `session/request_permission` 协议交互，不强制 OS 内核隔离实现 |
| **多引擎接入模式** | 内置 Codex + AGY + OpenCode + **配置驱动 Generic ACP v1 适配器**（含 Gemini CLI / Goose / Custom 预设；暂不接 Claude Code） | 统一 ACP 运行时 + 轻量引擎适配器，覆盖主流本机 CLI | 适配器直连多类 CLI（如 Codex / Claude Code 等） | 插件化 executor 适配多款主流 CLI | 通过统一执行抽象接入多款本地 CLI | 深度绑定 OpenCode 运行时与工具体系 | 提供开放协议标准，已被 OpenCode / Gemini CLI / Goose / AGY 等采纳 |
| **前端架构** | 统一 React + TSX + `useSyncExternalStore` + 继承宿主 `--dsw-*` 变量（单文件 `lib/client.js` 零重框架膨胀） | 独立桌面端现代 React/TSX 架构，可自由集成原生终端与嵌入式浏览器 | 现代 Web/React 单页架构，聚焦低延迟会话流与 Diff | 独立 React 前端 + Rust 后端 API，看板 + 详情双视图 | 轻量现代桌面/Web UI，专注多任务并发切换 | CLI / TUI 为主，无独立重型 Web 工作台 | 编辑器原生 UI（Zed 等）消费协议流 |

> 注：关于 Linux `bwrap`、Codex `sandboxPolicy`、Claude Code `srt` 等底层沙箱细节对比，见互补快照 [2026-12 沙箱与底座调研快照](2026-12-agent-sandbox-landscape.zh.md)。

---

## 2. 本次架构评审提炼的核心结论

1. **核心差异化优势（必须守住）**：
   - 与 Orca / T3 Code / Vibe Kanban 等独立编排器相比，DSH Octopus 最大的护城河在于**“智能四维路由 + 多账号额度治理 + 企业级事务性批量合入（CAS + 断电恢复）+ 内核级 `safe-commit` 沙箱与宿主 MCP 权限裁剪”**，并非简单套壳多终端。
2. **此前暴露的架构短板（已通过 M1–M4 解决）**：
   - **分层倒挂**：`src/adapter/acp/` 曾反向依赖 `src/adapter/engines/agy/acp/*`，现已彻底反转并通过 [layering.test.ts](../../test/layering.test.ts) 固化。
   - **巨型模块与 SPI 泄漏**：`local-agent-worktree.ts`（3,027 行）、`local-agent-tools.ts`（2,975 行）、`session-pool.ts`（2,978 行）及 `src/core/agent-adapter.ts` 的引擎专属字段均已拆解与隔离。
   - **开放协议生态**：补齐配置驱动的 **Generic ACP v1** 适配器后，接入新标准 ACP CLI 不再需要改写核心代码。
   - **前端双轨割裂**：直接废弃旧 `src/ui/agy/`（净减 5,831 行），统一到一套 Design System + 纯数据 Store + TSX 组件体系，同时拆分两大 2,000+ 行巨型视图。
3. **刻意保持的边界（克制不过度设计）**：
   - 不为了追求“支持列表更长”而仓促接入非标准 ACP 的 Claude Code（保留后续评估入口，详见 [ADR-0002](../architecture/platform-evolution-adr.md) 第 3.2 与第 4 节）。
   - 不复制 Orca 的内嵌全功能浏览器/多标签终端，而是充分利用 DSH 宿主已有的会话、工具与安全体系。

---

## 3. 源码与架构映射（本次重构落地位置）

决策原则与长期不变量沉淀于 [ADR-0002](../architecture/platform-evolution-adr.md)，对应代码落点：
- **公共 ACP 协议层**：[src/adapter/acp/](../../src/adapter/acp/)（`client.ts`、`protocol.ts`、`turn-runner.ts`、`delegated-policy.ts`、`transcript.ts`）
- **后端模块化与 SPI**：[src/adapter/dsh/worktree/](../../src/adapter/dsh/worktree/)（6 模块 DAG）、[src/adapter/dsh/dispatch/](../../src/adapter/dsh/dispatch/)、[src/adapter/agents/types.ts](../../src/adapter/agents/types.ts)、[src/core/agent-adapter.ts](../../src/core/agent-adapter.ts)
- **通用 ACP v1 适配器**：[src/core/generic-acp.ts](../../src/core/generic-acp.ts)、[src/adapter/agents/generic-acp-adapter.ts](../../src/adapter/agents/generic-acp-adapter.ts)、[test/generic-acp-adapter.test.ts](../../test/generic-acp-adapter.test.ts)
- **统一前端架构**：[src/ui/design/](../../src/ui/design/)、[src/ui/store/agy/](../../src/ui/store/agy/)、[src/ui/features/agy/](../../src/ui/features/agy/)、[src/ui/features/agents/GenericAcpPanel.tsx](../../src/ui/features/agents/GenericAcpPanel.tsx)、[src/ui/features/runs/](../../src/ui/features/runs/)、[src/ui/features/review/](../../src/ui/features/review/)
- **静态架构守卫**：[test/layering.test.ts](../../test/layering.test.ts)（覆盖后端分层、worktree DAG、SPI 隔离、禁止旧 `src/ui/agy/` 复活与 `ui/store/` 纯净性）

---

## 4. 可复验核查锚点（供下次 10 秒增量复核使用）

下次需要核实上游是否演进时，直接对照下表入口做增量检查（Delta Check），无需从头调研：

| 对比对象 | 核查焦点 | 官方源码 / 文档入口或本地复验命令 |
| --- | --- | --- |
| **Zed ACP 协议规范** | `protocolVersion`、`initialize` 能力声明、`session/load|resume`、`mcpCapabilities`、`configOptions` | 检索 `agentclientprotocol/agent-client-protocol`（或 `zed-industries` ACP 规范文档）最新 schema 与 changelog |
| **Orca** | 多 Worktree 编排、ACP 公共运行时与引擎 Dialect 抽象、Diff/审阅体验演进 | 检索 `https://github.com/stablyai/orca` 最新 release 与源码中的 ACP runtime / worktree 模块 |
| **T3 Code** | 多代理会话流、工作树管理、前端 Diff 与实时流式架构 | 检索 `https://github.com/pingdotgg/t3code` 最新 release 与前端架构目录 |
| **Vibe Kanban** | 任务看板与并行 Agent 执行器注册接口、沙箱/工作树整合方式 | 检索 `https://github.com/BloopAI/vibe-kanban` 最新 release 与 `executors` 模块 |
| **Herdr** | 多 Worktree 并发调度与多 CLI 适配演进 | 检索 `https://github.com/herdrdev/herdr` 最新文档与 release notes |
| **Oh My OpenCode** | 任务类别路由、角色编排、OpenCode 插件钩子演进 | 检索 `https://github.com/code-yeongyu/oh-my-opencode` 最新 README 与路由策略模块 |
| **Gemini CLI / Goose（通用 ACP 预设）** | ACP 启动参数（如 `--experimental-acp` / `--acp`、`goose acp`）、`mcpCapabilities.http`、模型列表返回格式 | 本地运行 `gemini --help` / `goose acp --help`；核对 [src/core/generic-acp.ts](../../src/core/generic-acp.ts) 中 `GENERIC_ACP_TEMPLATES` |
| **Claude Code（重启评估锚点）** | 是否官方支持标准 ACP v1 stdio 服务端、认证与第三方编排许可条款 | 检索 Anthropic Claude Code 官方文档（CLI / SDK / ACP 支持公告） |
| **本仓库架构不变量** | 依赖方向、worktree DAG、通用 ACP 合同、前端单轨与零原生 `<select>` | 本地运行 `node --test test/layering.test.ts test/generic-acp-adapter.test.ts test/generic-acp-ui.test.ts test/workbench-upgrade-ui.test.ts` |
