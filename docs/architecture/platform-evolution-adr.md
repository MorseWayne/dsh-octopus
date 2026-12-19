# ADR-0002：架构分层治理、通用 ACP 适配与前端单轨统一

> **状态**：已实施（主干提交 `e7fb131` → `8a9cd44` → `0ac0af5` → `1b38564`）  
> **适用范围**：DSH Octopus（`dsh-octopus`）后端分层边界、执行器 SPI 与通用 ACP 接入、Web 前端架构与静态守卫  
> **关联文档**：[ADR-0001](execution-foundation-adr.md)、[ARCHITECTURE.md](../ARCHITECTURE.md)、[SECURITY.md](../../SECURITY.md)、[多 Agent 工作台横向调研快照（2026-12）](../research/2026-12-multi-agent-orchestrator-landscape.zh.md)

---

## 1. 背景与结构性问题

在完成安全与执行底座统一（[ADR-0001](execution-foundation-adr.md)）之后，我们对全仓进行了系统性架构评估与同类开源工具横向对比，识别出四类制约长期演进的结构性技术债：

1. **公共协议层反向依赖具体引擎（依赖倒置）**：共享抽象层 `src/adapter/acp/` 反向导入 `src/adapter/engines/agy/acp/*`；同时 `src/adapter/engines/agy/runtime/session-pool.ts` 膨胀至 2,978 行，混合了会话池、目录探测、辅助任务与委派执行逻辑。
2. **后端 God Modules 与核心层抽象泄漏**：
   - `src/adapter/dsh/local-agent-worktree.ts`（3,027 行）与 `src/adapter/dsh/local-agent-tools.ts`（2,975 行）承担过多职责，且调度层直接 `import` `engines/opencode/*` 钩子，绕过了 `AgentAdapter` SPI；
   - `src/core/agent-adapter.ts` 将引擎专属字段（`agyAttemptTimings`、`openCodeFork`、`zenPaidUntil` 等）直接平铺在核心公共契约上。
3. **执行器扩展硬编码成本高**：新增一个遵循标准 ACP v1 的本机 CLI 仍需手工编写适配器与注册胶水代码，缺少配置驱动的开放协议接入能力。
4. **前端双轨异构与巨型视图**：旧 `src/ui/agy/`（19 个文件、~8,300 行手写 `React.createElement` + 1,400 行独立 `theme.ts`）与主 Workbench React/TSX 体系完全割裂；`LocalAgentSessionView.tsx`（2,768 行）与 `WorktreeDiffReviewer.tsx`（2,234 行）耦合了样式、状态与大块渲染逻辑。

---

## 2. 长期架构原则与静态不变量

以下不变量均已由 [test/layering.test.ts](../../test/layering.test.ts) 在构建与 CI 中强制守护，任何后续改动不得破坏：

1. **`core` 层纯净性与扩展槽隔离**：
   - `src/core/*.ts` 平铺组织，仅可依赖同目录模块、Node 内建模块或 `zod`，严禁导入 `@deepseek-ai/*`、`src/adapter/` 或 `src/ui/`。
   - 新增执行器的专属运行证据与账号元数据一律挂载在 `adapterEvidence`（JSON 安全键值映射）与 `adapterMeta` 扩展槽中，禁止继续向核心接口追加具名引擎字段（历史内置字段隔离在 `LegacyBuiltinRunEvidence` / `LegacyOpenCode*` 中仅作磁盘兼容读取）。
2. **共享底层禁止向上依赖具体引擎与宿主**：
   - `src/adapter/shared/` 集中提供产品元数据与 AGY 环境变量读取逻辑，供 sandbox、ACP 和 AGY 等单向依赖。该层仅可导入 Node 内建模块、同层模块和仓库根目录的 `package.json`，同层依赖必须无环。
   - `src/adapter/sandbox/` 与 `src/adapter/acp/` 属于平台无关公共执行底座，严禁导入 `src/adapter/engines/`、`src/adapter/agents/`、`src/adapter/dsh/` 或任何 `@deepseek-ai/*` 宿主包。
   - 协议客户端、进程树清理、载荷边界与转录归一化统一位于 `src/adapter/acp/`，具体引擎（AGY / OpenCode / Generic ACP）只能单向向下依赖该层。
3. **调度层只依赖 `AgentAdapter` SPI**：
   - 除组合装配根（`src/adapter/dsh/runtime.ts`）与专属账号路由（`src/adapter/dsh/opencode-account-route.ts`）外，`src/adapter/dsh/` 与 `src/adapter/agents/types.ts` 严禁直接导入 `src/adapter/engines/*`。
   - 引擎特有的登录/预检等生命周期需求必须通过 `AgentAdapter` 可选钩子（如 `NativeLoginLifecycle`）收敛表达。
4. **高复杂子系统按无环 DAG 拆解**：
   - `src/adapter/dsh/worktree/` 按职责拆分为 `git-primitives` → `diff` / `env-setup` / `storage` → `manual-ops` / `reconcile` 六个无环子模块，原 `local-agent-worktree.ts` 仅作薄导出入口；`local-agent-tools.ts` 将工具定义、交接队列与路由动作下沉至 `src/adapter/dsh/dispatch/`。
5. **前端单一 TSX 轨道与数据/视图分离**：
   - 永久废弃并禁止重新引入 `src/ui/agy/` 旧双轨前端；
   - `src/ui/store/` 保持纯数据与状态逻辑层，严禁导入 `react` 或依赖 `src/ui/features/` / `src/ui/design/`；
   - 统一样式令牌（[src/ui/design/styles.ts](../../src/ui/design/styles.ts)）继承 DSH 宿主 `--dsw-*` 变量，全站统一使用 [OctopusSelect.tsx](../../src/ui/OctopusSelect.tsx)，禁止原生 `<select>` 回归。

---

## 3. 关键方案权衡（为何选 A 不选 B）

### 3.1 扩展新执行器：配置驱动 Generic ACP v1 vs 逐个手写专属适配器

- **采纳方案（A）**：在统一 `AgentConfinement` + `src/adapter/acp/` 底座之上实现 [generic-acp-adapter.ts](../../src/adapter/agents/generic-acp-adapter.ts)，通过配置项 `localAgents.customAcpAgents` 动态注册、热同步任何遵循标准 ACP v1（JSON-RPC over stdio）的本机 CLI，并在 UI 提供 **Gemini CLI / Goose / Custom ACP CLI** 一键命令模板（纯配置预设，不写死引擎代码）。
- **放弃方案（B）**：为每个开源 CLI（Gemini CLI、Goose、Aider 等）分别维护独立引擎适配器与 UI 表单。
- **权衡依据**：
  - 所有通用 ACP 代理天然继承 S1–S5 安全边界、Option A `safe-commit`、最小环境变量白名单（`buildGenericAcpEnv`）与 `reject_once` 委托策略，避免安全策略再次碎片化；
  - 新 CLI 只要实现标准 ACP v1 即可零代码接入，且 `customAcpAgents` 为空时完全保持既有 V3 路由指纹不变。

### 3.2 暂缓接入 Claude Code 的决策

- **结论**：当前阶段**明确不内置 Claude Code 专属适配器，也不在 Generic ACP 模板中内置 Claude Code 预设**。
- **权衡依据**：
  - Claude Code 原生协议以自有 CLI / SDK 为主，并非原生开箱即用的标准 ACP v1 stdio 服务端，强行靠社区桥接层接入会引入额外的认证、计费条款与协议漂移风险；
  - 优先把 Codex + 内置 AGY + OpenCode + 开放标准 Generic ACP v1 四条稳定主线打磨扎实，避免分散维护精力。

### 3.3 前端治理：彻底废弃重写 `src/ui/agy/` vs 双轨增量修补

- **采纳方案（A）**：彻底删除 `src/ui/agy/` 全部 19 个手写 `React.createElement` 文件与独立 `theme.ts`，保留 7 个纯逻辑模块迁入 `src/ui/store/agy/`，在统一 Design System 下用 React + TSX 重新实现 `src/ui/features/agy/` 与 `src/ui/features/agents/GenericAcpPanel.tsx`，同时拆分 `LocalAgentSessionView.tsx` 与 `WorktreeDiffReviewer.tsx`。
- **放弃方案（B）**：继续保留 `src/ui/agy/` 仅做 CSS 覆盖与局部修补；或引入外部重型前端状态库/组件库。
- **权衡依据**：
  - 插件受 `scripts/build-client.mjs` 单文件 CJS 产物 `lib/client.js` 与受限 `external` 列表约束，直接复用宿主 `--dsw-*` 变量 + React 原生 `useSyncExternalStore` 是包体最轻、与宿主视觉最一致的方案；
  - 彻底废除双轨后前端净减少 5,831 行冗余代码，样式令牌、无障碍键盘交互与自定义下拉（`OctopusSelect`）全站统一。

---

## 4. 暂缓能力与重启触发条件

| 暂缓能力 | 暂不做原因 | 重启触发条件 |
| --- | --- | --- |
| **Claude Code 专属适配器** | 非原生标准 ACP v1，存在协议与账号/计费边界复杂度；当前已覆盖 Codex / AGY / OpenCode / Generic ACP | 明确出现核心高频使用诉求，或 Anthropic 官方发布稳定标准 ACP / 公开本地 RPC 协议且通过安全边界评估时 |
| **通用 ACP 的 stdio MCP 桥接** | 当前 `GenericAcpAdapter` 通过 ACP `mcpCapabilities.http` 复用既有回环 HTTP MCP 桥，已覆盖标准实现 | 目标主流 ACP CLI 仅支持 stdio MCP 且不支持 HTTP MCP 时 |
| **引入独立外部状态库（Zustand / Jotai 等）** | 现有模块规模下 React `useSyncExternalStore` + `src/ui/store/` 足够轻量且零额外运行时依赖 | 前端跨视图共享高频实时状态出现明显性能瓶颈或复杂事务协调需求时 |
| **将 Workbench 抽离为脱离 DSH 的独立 Web App** | DSH 插件宿主提供统一认证、会话上下文、工具管道与安全沙箱，紧耦合集成是 Octopus 相对独立桌面编排器的核心差异化优势 | 产品定位转为需要脱离 DSH 独立分发与运行的多代理桌面/Web 平台时 |

---

## 5. 实施映射

- **M1（`e7fb131`）**：公共 ACP 协议底座上移至 [src/adapter/acp/](../../src/adapter/acp/)，拆分 `engines/agy/runtime/session-pool.ts`，建立底层静态依赖守卫。
- **M2（`8a9cd44`）**：`local-agent-worktree.ts` 拆入 [src/adapter/dsh/worktree/](../../src/adapter/dsh/worktree/)，`local-agent-tools.ts` 拆入 [src/adapter/dsh/dispatch/](../../src/adapter/dsh/dispatch/)，OpenCode 登录钩子收敛至 `AgentAdapter` SPI，核心契约新增 `adapterEvidence` / `adapterMeta`。
- **M3（`0ac0af5`）**：新增 [src/core/generic-acp.ts](../../src/core/generic-acp.ts) 与 [src/adapter/agents/generic-acp-adapter.ts](../../src/adapter/agents/generic-acp-adapter.ts)，`AgentAdapterRegistry` 支持热同步。
- **M4（`1b38564`）**：删除 `src/ui/agy/`，建立 [src/ui/design/](../../src/ui/design/)、[src/ui/store/agy/](../../src/ui/store/agy/)、[src/ui/features/](../../src/ui/features/)，拆分两大巨型视图并补充 UI 分层守卫与单测。
