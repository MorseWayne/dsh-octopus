---
title: 本地 CLI Coding Agent 沙箱与多引擎底座横向调研快照
verified_at: 2026-12-16
freshness_ttl_days: 60
status: point-in-time-snapshot
observed_versions:
  bwrap: "0.9.0 (Linux host)"
  opencode: "2.5.1"
  agy: "1.5.31"
  dsh: "0.3.0-rc.2"
  orca: "local workspace checkout (2026-12)"
  codex_cli: "app-server JSON-RPC (2026-12)"
  claude_code: "sandbox-runtime / srt & worktree docs (2026-12)"
recheck_triggers:
  - "距 verified_at 超过 60 天"
  - "计划新增执行器（如 Claude Code / Gemini CLI）或重构沙箱后端（如 macOS Seatbelt / 出口代理）"
  - "目标 CLI（OpenCode / AGY / Codex / DSH）发布大版本或变更沙箱/ACP 协议"
---

# 本地 CLI Coding Agent 沙箱与多引擎底座横向调研快照（2026-12）

> [!IMPORTANT]
> **给 AI 与协作者的防过期核验守则（必读）**
>
> 1. 本文档是 **`2026-12-16` 时间点的历史调研快照**，价值在于**复用对比维度、避免从零梳理**，**绝不代表上游项目当前的最新实现**。
> 2. 只要命中以下任一条件，**禁止直接将本文档结论当作最新事实引用**：
>    - 当前日期距 `verified_at`（`2026-12-16`）超过 **60 天**；
>    - 任务涉及**重新做技术选型、升级适配、跨平台沙箱（macOS/Windows）或接入新 CLI 引擎**；
>    - 本机 CLI 或上游项目已发布新版本。
> 3. 正确用法：**先按第 4 节的「可复验核查锚点」检索上游最新文档/源码或运行本地探针，仅对比自 `2026-12-16` 以来的增量变化（Delta）**，再决定是沿用还是推翻旧结论。

---

## 1. 横向对比总览（截至 2026-12-16 观测）

| 维度 | OpenAI Codex CLI | Anthropic Claude Code (`srt`) | OpenCode (CLI 2.5.x) | 本地 Orca（多引擎桌面编排器） | DSH 宿主 (`sandbox-local`) | DSH Octopus（重构后落地） |
| --- | --- | --- | --- | --- | --- | --- |
| **OS 沙箱机制** | Linux Landlock+seccomp / macOS Seatbelt / Windows Restricted Token；原生支持 `read-only` / `workspace-write` + `writableRoots` | `@anthropic-ai/sandbox-runtime` (`srt`)：Linux `bwrap` + macOS `sandbox-exec`；配合宿主 HTTP/SOCKS5 代理做域名白名单 | 本身不做强 OS 沙箱，依赖内置工具权限规则（`agents.<name>.permissions`）与外部容器/沙箱 | 以工作区 / Worktree 为隔离单位，将具体命令沙箱委托给各 CLI 原生沙箱或宿主环境 | Linux `bwrap`（`--ro-bind / /` + `--tmpfs /tmp` + `--bind workspace`）/ Landlock 回退；macOS `sandbox-exec`；Windows ACL | 统一 Layer 1 `AgentConfinement`：优先复用宿主 `confine` + 叠加凭据/`.env*` mask + Option A Git 边界；Linux 无宿主时回退独立 `bwrap` |
| **系统工具链可见性** | 保留完整宿主只读工具链（`git`/`node`/`pnpm`/`rg` 等全部可用） | 保留完整宿主只读工具链（`--ro-bind / /`） | 依赖宿主环境完整工具链 | 保留完整宿主工具链 | 保留完整宿主工具链（`--ro-bind / /`） | 保留完整宿主工具链（彻底废除旧 OpenCode 9 命令裁剪 rootfs） |
| **Worktree 与 `.git` 策略** | 默认仅 `writableRoots: [cwd]`；在 linked worktree 中需额外开放安全 git 子目录才能 `git commit` | 原生支持独立 worktree 并在隔离分支内提交；`.git/hooks` 等敏感元数据受保护 | 依赖外部工作目录权限 | 原生多 Worktree 并发编排，每个 agent 在独立分支自由开发与提交 | 仅控制 `workspaceRoot` 读写 | **Option A（`safe-commit`）**：`<main>/.git` 只读，仅开放 `worktrees/<self>`、`objects`、`refs/heads/octopus` 可写，锁死 `hooks`/`config`/`HEAD`/`main`；**AGY / OpenCode / Codex 三端共享** |
| **凭据与 `.env` 隔离** | 原生沙箱主要限制**写入**，默认不遮蔽宿主敏感文件读取 | `srt` 显式配置 `denyRead` 屏蔽 `~/.ssh`、`~/.aws` 等 | 依赖外部隔离 | 依赖各 CLI 配置与独立会话环境 | 基础工作区读写隔离 | `bwrap-masks.ts` 在挂载命名空间将 `~/.ssh`/`~/.aws`/`~/.gnupg`/`~/.kube`/`~/.docker`/兄弟账号/`.env*` 遮蔽为只读空 `tmpfs` 或 `/dev/null` |
| **应用层权限 / 命令策略** | 声明式 `approvalPolicy` + OS 沙箱，**不手写命令 AST 白名单** | OS 沙箱 + 轻量规则（允许/拒绝/询问），沙箱内自动放行常见开发命令 | 声明式 `agents.build.permissions`（allow/ask/deny），无重型 AST 白名单 | 统一协议抽象 + 轻量声明式 Dialect 策略（如 `opencode-text-task-policy.ts`） | 宿主预设（`read-only`/`workspace-write`/`auto`/`danger-full-access`）+ 工具管道守卫 | **Layer 3 `decideDelegatedPermission`**：按 ACP `toolCall.kind` + 极简外部副作用红线（`git push`/`remote`/提权/`curl` 外传/危险 env）；拒绝返回 `reject_once` 不杀整轮 |
| **多引擎接入方式** | 自有 `app-server` JSON-RPC 协议 | 自有 CLI / SDK | 支持标准 ACP (`opencode acp`) + `opencode serve --stdio` | **统一 ACP 运行时 + 轻量引擎 Dialect** | 插件化 Provider / Agent 注册 | **Layer 2 `src/adapter/acp/`**（`runAcpDelegatedTurn` + `AcpDialect` + 语义版本下限）统一承载 OpenCode 与 AGY |
| **CLI 版本校验** | 协议能力协商 | 协议能力协商 | 语义版本 + ACP `initialize` 能力声明 | 能力协商，不锁二进制哈希 | semver 范围校验 | 语义版本下限（如 `>= 2.0.0`）+ ACP 能力协商（废除 ELF SHA-256 锁死） |

---

## 2. 本次调研提炼的核心共识（为何推翻旧架构）

1. **行业共识 #1：OS 沙箱是唯一强边界，应用层绝不手写命令白名单**  
   Codex、Claude Code (`srt`)、DSH 宿主都选择 `--ro-bind / /` 保留完整本地开发工具链，由内核管住“写哪里、能读哪些凭据”，应用层只做极薄的高危外部副作用拦截。手写 shell AST 白名单（旧 `agy-terminal-policy.ts`）或裁剪 9 个系统命令（旧 OpenCode `sandbox.ts`）在所有主流工具中均被证明维护成本极高且误杀率不可接受。
2. **行业共识 #2：本地 CLI 信任边界不包含“防本机用户篡改二进制”**  
   没有任何主流开源编排器在启动本地 CLI 时计算全量 ELF SHA-256 或拷贝 unlinked 副本——同 OS 用户权限下的本地程序属于同一信任域，强锁哈希只会让工具在正常小版本升级时集体罢工。
3. **行业共识 #3：Worktree 隔离应支持子 Agent 本地安全提交（Option A）**  
   Orca、Claude Code 等多 Agent worktree 工具都将“子 Agent 在独立分支完成改动并本地 `git commit`、主仓库保持干净供审阅合入”作为标准工作流。通过内核只开放当前 worktree admin + `objects` + `refs/heads/octopus`、锁死 `hooks`/`config`/`main`，兼顾了开发体验与仓库安全。
4. **行业共识 #4：统一 ACP 运行时 + 薄 Dialect 是多引擎扩展的最优形态**  
   借鉴本地 Orca 的分层方式，把公共连接、超时、转录、权限回调、拒绝后恢复抽到共享 `src/adapter/acp/`，每个新 CLI 只需写一份薄 `Dialect`，避免每个引擎复制一套 600+ 行协议客户端。

---

## 3. 调研落地的架构映射（已实施）

具体决策与模块契约见 [ADR-0001：统一本地执行与 OS 沙箱安全底座](../architecture/execution-foundation-adr.md) 与 [SECURITY.md](../../SECURITY.md)：
- **Layer 1**：[src/adapter/sandbox/](../../src/adapter/sandbox/)（`confinement.ts`、`bwrap-masks.ts`、`worktree-git.ts`、`path-policy.ts`、`paths.ts`）
- **Layer 2/3**：[src/adapter/acp/](../../src/adapter/acp/)（`turn-runner.ts`、`delegated-policy.ts`、`dialect.ts`、`version.ts`）
- **实机验证记录（2026-12-16）**：在真实 Linux `bwrap 0.9.0` 下验证 `opencode 2.5.1`（只读、共享 HTTP MCP、PNG 图片、外部 `read_paths`、worktree 安全 `git commit`、认证冷却与默认模型优先）与 `agy 1.5.31`（只读、worktree 安全 `git commit`、拒绝不杀轮）全链路通过。

---

## 4. 可复验核查锚点（供后续增量复核使用）

下次需要确认上游是否发生变化时，直接从以下入口做增量核查（Delta Check），无需重做全量调研：

| 对象 | 核查目标 | 复验入口 / 命令 |
| --- | --- | --- |
| **Codex CLI** | `app-server` `sandboxPolicy` 字段、`writableRoots`、读取屏蔽、网络控制 | `codex --version`；检索 `openai/codex` 仓库 `sandbox_policy` / `app-server` 文档与 release notes |
| **Claude Code (`srt`)** | `@anthropic-ai/sandbox-runtime` 的 Linux `bwrap` / macOS `seatbelt` / 代理规则演进 | 检索 `anthropic-experimental/sandbox-runtime` 及 Claude Code sandboxing / worktree 官方文档 |
| **OpenCode** | ACP `initialize` 能力、默认 agent 名（2.5.1 为 `build`）、MCP 工具命名与 `session/request_permission` 取消语义 | `opencode --version`；`opencode acp --help`；检查 [dialect.ts](../../src/adapter/engines/opencode/dialect.ts) |
| **AGY CLI** | `agy acp` 协议能力、`toolPermission` 选项、`session/load` / `resume` 行为 | `agy --version`；运行 `npm run test:focus -- agent-confinement acp-delegated-policy` |
| **本地 Orca 源码** | ACP 公共运行时、Dialect 抽象、多 Worktree 与权限策略演进 | 检查本地 Orca 仓库的 ACP runtime 与 `opencode-text-task-policy` 等策略模块 |
| **DSH 宿主** | `ctx.sandbox.confine` 接口签名、Linux `bwrap`/Landlock 与 macOS `sandbox-exec` 行为、`@deepseek-ai/dsh-tools` 版本 | 检查 `deepseek-harness` 的 `packages/sandbox/sandbox-local` 与 `packages/util/bwrap` |
