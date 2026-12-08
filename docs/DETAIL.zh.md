# 团队任务路由（dsh-team-router）

> 在下方可直接配置任务路由、智能选模与本机 Agent；也可从 **设置 → 团队任务路由** 打开独立全屏设置页，顶部包含 **「模型路由（DSH 子助手）」**、**「本机 Agent」** 与 **「模型能力库」** 三个视图。

`dsh-team-router` 为 DeepSeek Harness（DSH）统一管理交付物路由、原生子助手、Agent Teams 以及本机 **Codex CLI / Antigravity（AGY）**。v3.3.0 的重点不是再增加一层包装，而是把脏工作区、宿主能力和 CLI 协议三个最容易出错的边界做成可观察、可回滚的执行链。

## v3.3.0 发布亮点

### 1. 脏工作区无缝隔离 Worktree

委派经常发生在提交之前：主工作区可能同时有 staged、unstaged、untracked、删除、权限位、软链接、二进制或特殊路径改动。普通 Worktree 从 `HEAD` 分叉，Agent 看不到这些现场；合并时又会把用户尚未完成的工作误当成 Agent 改动。

v3.3.0 创建 `team-router/<runId>` 后，先用 `--no-optional-locks` 的只读 Git 查询同步主工作区现场，在隔离分支内写入内部 `baselineCommit`，不改主仓库 `.git/index`。同步覆盖 tracked 的 staged/unstaged 改动、增删、执行权限、软链接、二进制、Unicode/空格路径、强制加入的 ignored 文件、文件↔目录转换与未忽略的 untracked 文件；子模块、内嵌 `.git` 仓库和超过 256 MiB 总预算的文件会跳过并显示警告，界面显示 **「已同步 N 个未提交文件」**。基线完成后才处理 `.worktreeinclude`、`sharedDirs` 软链接和 `setupCommand`。

后续 Diff 以 `baselineCommit` 为基准，并用 NUL 安全的 `-z` 路径解析，因此预览只呈现 Agent 的纯净增量。合并前会生成支持二进制的 delta，并执行 `git apply --check --binary`：

- 主工作区仍然脏着时，只写回 Agent 增量，不碰 index，也不提前提交用户的其他改动；
- 主工作区已经提交或 stash 时，增量直接应用并提交到当前 `HEAD`，不会复活 stash 文件，也不会制造虚假的 `add/add` 冲突；
- 并发改动冲突时，在应用前停止并保留隔离分支，主工作区不被半合并状态污染。

这让“边做边派单”成为安全的默认工作流：baseline 属于用户，delta 才属于 Agent，审阅和合并不再依赖主目录恰好干净。

### 2. DSH 宿主能力跨进程桥接

本机 Agent 不必重新配置 DSH 的技能、Mnemon 只读记忆、网页/图片读取器或外部 MCP。每轮执行会启动一个监听 `127.0.0.1` 随机端口的临时 MCP gateway，以 32 字节 Bearer token（256-bit）鉴权；Codex 自动使用 Stdio MCP proxy，AGY 在支持时使用 HTTP MCP，否则回退到 Stdio。轮次结束后服务器、活动调用和令牌一起销毁。

设置页保留两个通用内置能力组：**DSH Skills** 与 **Built-in Web/Image Readers**。其他可分享工具从当前 DSH 运行时动态聚类为：

- **DSH Built-in Extensions**；
- **每个实际安装的 DSH 插件**，读取插件自己的 `locale/{zh,en}.json` 与 `package.json` 标题和描述，例如 `dsh-mnemon`、`dsh-timeline`、飞书或 Notion；
- **每个实际连接的 MCP server**，按真实服务名显示。

每组可一键添加或移除，也可展开逐工具选择。递归委派、重复的本地文件/终端工具和 Mnemon 写入/删除类工具会被过滤；`allowWhitelistInReadOnly` 独立控制额外白名单是否进入只读 `scout` / `code-review`。工具数量过多时，桥接会用 `dsh_discover_tools` / `dsh_call_tool` 按需发现，避免把全部 schema 塞进每个请求。

### 3. Codex 与 AGY 双原生结构化协议 + Codex Fast 2x

- **Codex `app-server` JSON-RPC 2.0**：路由规则通过 `developerInstructions` 传递，不污染用户首条 prompt；支持 `thread/resume`、原生 `turn/steer` 插话、`turn/interrupt` 取消，以及每轮 `read-only` / `workspace-write` 沙箱。全局可在 `codex.fastMode` 打开 Fast Mode；`service_tier: "priority"` 配置会在 app-server 请求中体现为 `serviceTier: "priority"`，单次调用可用 `fast: true/false` 覆盖，提供 Fast 2x 优先速度档。
- **AGY `agy acp`**：优先通过 `_meta.antigravity.systemPrompt.append` 传递规则，支持 `session/resume` / `session/load` 恢复多轮；`session/request_permission` 按路径、命令、MCP 来源和写权限逐项守卫，只读 `scout` / `code-review` 中允许的桥接 MCP 调用可自动放行，越界写入和危险操作严格拒绝，并保留历史回退路径。

两条通道共享 DSH 的任务路由、能力桥和观测界面，但不把协议差异隐藏在文本解析里；系统规则、续聊、插话、取消、沙箱和权限都由对应 CLI 的结构化协议表达。

## 本机 Agent 的可观测与协同

- 自动发现 Codex / AGY 的路径、版本、登录态、实时模型/档位和额度/限流；自动选模会避开额度紧张或耗尽的通道。
- `local_agent_delegate` 默认后台运行，立即返回 `runId` 与 `turn`，不创建重复的 DSH Background Job；用 `local_agent_result` 分页读取，用 `local_agent_cancel` 精确停止。
- 右侧栏通过 SSE 展示阶段、思考、命令、输入输出、Markdown、耗时和 Token；中间步骤自动折叠，完成有未读徽章和可选提示音。
- 运行中可排队追问或立即 steer，续聊可换模型/档位，也可一键交接给另一个本机 Agent；Diff 支持逐行批注并打包发回。
- 会话快照原子持久化；DSH 重启后恢复历史，运行中的旧任务收敛为 `killed`，不留下僵尸状态。

## DSH 智能选模与 13+8 类别

- 固定规则仍是默认；智能选模（`routing.smart.mode: best-effort`）只服务于 `smart_subagent` 的新委派，不切换主模型或接管已有续跑。
- 候选按 DSH 渠道和型号维护，交集筛选当前授权、实时能力、任务约束与证据；可离线浏览模型能力库，API 裁判可选。裁判拒绝、弃选、超时或无效时本次不派单，不静默换渠道或降档。
- 保存候选会同步 DSH 子助手授权；取消候选不会撤销既有系统授权。已有 `routing.reviewed.mode: required` 的旧配置不自动迁移，且与 `smart` 互斥。
- 13 个内置类别分为产品与工程、质量与交付、分析与表达、通用兜底四组，支持 **全部 13 / 精简 7**；最多增加 8 个自定义类别，并提供证据核验、防御性安全审计、数据与模型评测、行为保持迁移四张模板卡。
- 被动路由、专长优先、主助手统筹三档模式与可选严格校验控制固定规则下的委派力度；结构化回执和 Agent Teams `taskId` 协助避免重复派单。

## 安全默认与兼容范围

- 默认继承主模型、被动路由、关闭智能选模；本机 Agent 默认 DSH 优先、只读（`allowWrite: false`）。需要写代码时再显式使用 Worktree 或写入策略。
- Agent Teams 看板任务（`taskId`）和会话分叉始终留在 DSH 原生子助手；对话中明确点名 Codex、AGY 或具体模型时优先尊重用户指令。
- 目标宿主为 DSH **`0.2.3-alpha.4`** 与 Node.js 24+；现有 V3 配置升级无需迁移，旧 V1/V2 配置不迁移。
