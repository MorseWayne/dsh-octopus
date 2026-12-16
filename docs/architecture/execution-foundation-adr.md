# ADR-0001：统一本地执行与 OS 沙箱安全底座

> **状态**：已实施（主干提交 `c158d19` → `b0c6a9d` → `508271d` → `5057412`）  
> **适用范围**：DSH Octopus（`dsh-team-router`）本地 CLI Agent（AGY / OpenCode / Codex）的进程隔离、ACP 传输与委托权限策略  
> **关联文档**：[SECURITY.md](../../SECURITY.md)、[ARCHITECTURE.md](../ARCHITECTURE.md)、[横向调研快照（2026-12）](../research/2026-12-agent-sandbox-landscape.zh.md)

---

## 1. 背景与问题

在本次重构之前，三个本地执行器演进出了三套割裂、且防御层严重重叠的安全模型：

1. **OpenCode** 将本机 CLI 当作“高危对抗二进制 + 同进程敌对环境”防卫：在已有 `bwrap` 隔离之上，又叠加了 ELF SHA-256 单版本锁死、32 MiB 目录白名单拷贝投影、双层 `bwrap` 裁剪微型 rootfs（仅 9 个 Unix 命令，无 `git`/构建工具）、16 KiB 单文件 JSON 提案编辑、同进程原型链校验，以及遇到 `session/request_permission` 直接终止整轮的策略。结果：正常只读调研频发 `opencode_denied`，CLI 升一个小版本就全面罢工。
2. **AGY（嵌入式 ACP）** 已有宿主完整 `bwrap` 隔离，却在其上又手写了极窄终端命令 AST 白名单（`agy-terminal-policy.ts`，连 `pnpm test`、`tsc`、`git diff` 都被拦）、730 行 shell tokenizer、`fs.watch` + 1 秒轮询及父会话切换 preset 一刀切中断后台子任务。
3. **Codex** 反而最接近行业实践（仅声明沙箱模式 + 可写根目录 + 禁止提权），但当时缺少 linked worktree 内的安全 `git commit` 能力。

根本病因是：**安全边界没有收敛到单一的 OS 沙箱层**，把内核进程隔离、应用层词法审查、协议字段枚举、二进制完整性校验混成了多层重叠防御，导致复杂度和误杀率指数级上升。

---

## 2. 架构决策：一契约 + 三层统一底座

### 2.1 统一威胁模型契约（[SECURITY.md](../../SECURITY.md)）

所有本地执行器遵循同一套清晰威胁模型：
- **必须守住的 5 条边界**：
  1. **S1 写边界隔离**：`read-only` 禁止一切工作区写入；`workspace-write` 仅允许写入目标工作区/Worktree + 私有 `/tmp`；沙箱不可用时 **fail-closed** 拒绝启动。
  2. **S2 宿主凭据与跨账号隔离**：内核挂载层遮蔽 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.docker`、`~/.config/gh`、`~/.npmrc`、`~/.netrc`、`~/.git-credentials`、兄弟托管账号目录与工作区 `.env*`。
  3. **S3 宿主 MCP 工具权限裁剪**：MCP 工具在宿主进程执行，OS 沙箱拦不住宿主代执行，因此必须在协议层按 `bridgeServerName` + `bridgeTools` 白名单裁剪，只读任务绝不暴露写类宿主工具。
  4. **S4 禁止静默提权**：禁止子 Agent 切换到 `danger-full-access` / `unsandboxed`，拒绝含提权元数据或安全警告的权限请求。
  5. **S5 外部不可逆副作用红线**：后台子任务禁止 `git push`、篡改 `git remote`、提权命令、`curl | sh`、外发 HTTP 写请求及交互式提问（`interaction_*`）。
- **明确放弃的 4 类反模式假设**：
  - 不防同 OS 用户篡改本地 ELF/配置（废除 SHA-256 锁死与私有拷贝）；
  - 不防同进程宿主代码提权（废除 `Object.getPrototypeOf` 原型链校验与高频轮询）；
  - 不防联网子进程读取普通项目源码（废除目录裁剪投影与单文件 16 KiB JSON 提案）；
  - 不用应用层命令白名单替代 OS 文件系统沙箱（废除手写 POSIX shell tokenizer 与命令 AST 白名单）。

### 2.2 三层代码架构

1. **Layer 1：统一 OS 沙箱与路径策略（`src/adapter/sandbox/`）**
   - `confinement.ts`（`AgentConfinement`）：优先复用 DSH 宿主 `sandbox.confine`（`--ro-bind / /` 保留完整本地开发工具链），无宿主服务时回退到独立 Linux `bwrap`；Linux 下所有受限模式（含 `read-only`）均强制经过 `bwrap` 以确保 S2 凭据遮蔽不被静默跳过。
   - `bwrap-masks.ts`：集中维护宿主凭据、兄弟账号与工作区 `.env*` 遮蔽。
   - `worktree-git.ts`：统一实现 **Option A（`safe-commit`）** 安全 worktree Git 边界，同时服务 Linux `bwrap`（AGY / OpenCode）与 Codex `workspaceWrite.writableRoots`。
   - `path-policy.ts` & `paths.ts`：全插件唯一的路径规范化、symlink 逃逸防护与受保护外部路径校验层（DSH 适配器不再反向引用 AGY 引擎）。
2. **Layer 2：共享 ACP 运行时与薄方言（`src/adapter/acp/` + `src/adapter/engines/*/dialect.ts`）**
   - `turn-runner.ts`（`runAcpDelegatedTurn`）：统一负责 `initialize`、语义版本下限校验（`version.ts`，如 OpenCode `>= 2.0.0`）、`session/new|load|resume`、流式转录、单次策略拒绝后的有界恢复提示（bounded post-denial recovery）与多轮 `usage` 累加。
   - 引擎方言（如 `engines/opencode/dialect.ts`）只描述启动命令、配置注入与错误映射，不再各自维护私有 ACP 客户端。
3. **Layer 3：极简统一委托权限策略（`src/adapter/acp/delegated-policy.ts`）**
   - `decideDelegatedPermission` 统一服务所有后台受限 ACP 子任务，审批档位收口为 `auto` / `file-only`（历史 `review` 在反序列化入口保守映射为 `file-only`）。
   - 单次拒绝一律返回 `reject_once` 并记录 `policyDenials`，绝不因一次试探性读取/命令失败杀掉整轮任务。
   - 主会话交互式 AGY（可能运行在无沙箱 `danger-full-access` 下）继续保留独立的 `permission-manager.ts` + `command-risk.ts` + `native-auto-review.ts`，与后台受限委托彻底解耦。

---

## 3. 关键权衡记录

### 3.1 Worktree 内 `.git` 保护策略：为何选择 Option A（`safe-commit`）

| 选项 | 做法 | 优缺点 | 结论 |
| --- | --- | --- | --- |
| **Option A（采纳）** | `<main>/.git` 整体只读，仅精细开放 `<main>/.git/worktrees/<self>`、`<main>/.git/objects`、`refs/heads/octopus`（及 `logs/refs/heads/octopus`）可写；内核锁死 `<worktree>/.git` 指针、`config`、`hooks`、`HEAD`、`index`、`packed-refs` 与 `refs/heads/main` | 子 Agent 可在自身 `octopus/*` 分支正常 `git add` / `git commit`（对齐业界 worktree 实践），同时无法污染主分支或注入 Git hook | **默认启用**（AGY / OpenCode / Codex 三端共享 `resolveSafeWorktreeGitWritableDirs`） |
| Option B | 整个 `.git` 只读，禁止一切本地提交 | 安全但无法在多步开发中分段提交，与 worktree 协作范式脱节 | 仅作为非 linked worktree 仓库的回退 |
| Option C | 整个 `<main>/.git` 可写 | 子 Agent 可直接改 `hooks` / `config` / `refs/heads/main`，破坏工作区边界 | **拒绝** |

### 3.2 明确延后的能力与重启触发条件

| 延后能力 | 暂不做原因 | 重启触发条件 |
| --- | --- | --- |
| macOS Seatbelt（`sandbox-exec`）独立后端 / Windows ACL 独立后端 | 当前主力部署环境为 Linux，且宿主 `sandbox.confine` 已提供跨平台抽象入口 | 需要在 macOS / Windows 上独立运行受限 OpenCode 或增强宿主 `sandbox-exec` 精细遮蔽时 |
| 宿主侧 HTTP/SOCKS5 域名白名单代理（参考 Claude `srt`） | V1 重点解决本地开发可用性与写/凭据隔离，暂无严格外网域名管控诉求 | 需要“可写任务禁止访问任意外网，仅放行 LLM API 与私有 npm 源”时 |
| 容器 / Ephemeral VM 沙箱 | 引入重运行时依赖，偏离 DSH 轻量本地工具定位 | 需要执行不可信第三方仓库构建脚本或强网络隔离时 |
| Claude Code / Gemini CLI 等新引擎 Dialect | 先把现有三端底座打稳 | 后续按需新增单个 `AcpDialect` 文件接入 |
