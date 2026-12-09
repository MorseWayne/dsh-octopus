# DSH Octopus

> 在左侧导航栏打开 **调度中心** 即可一站式管理多 Agent 任务、工作树变更、本机代理/多账号与智能路由；在任意聊天窗口输入 `/octo` 也可随时查看状态或预演派单。

`dsh-octopus` 是 DeepSeek Harness（DSH）的多 Agent 调度中心与工作台，统一协同 **DSH 原生子助手**、**Agent Teams**、**Codex CLI** 与内置 **Antigravity（AGY）** 引擎，让不同 Agent 发挥各自擅长的原生能力并在同一个 DSH 大脑下高效配合。

## 4 个扁平工作台视图

- **任务工作台**：直接新建并行开发任务，按「全部 / 运行中 / 待合并」筛选任务，通过 SSE 实时查看思考、工具调用与命令输出；支持逐行审阅 Worktree Diff、行级批注打回原会话无损续跑、一键安全合并或丢弃。
- **快速配置**：一眼查看就绪代理数与智能选模状态，配置通道优先级（本地优先 / DSH 优先）、默认写入边界与 **宿主能力桥**（将 DSH 的 Skills、网页/读图工具及按插件/MCP 分组的扩展工具按需共享给本地 Agent）。
- **代理与账号**：管理 Codex CLI（支持 Fast 2x 极速档）与内置 AGY 引擎；提供 AGY 多账号 OAuth 登录、5h / 7d 实时额度监测、默认账号选择与地理围栏设置。
- **进阶路由**：维护 DSH 子助手候选池、13 类内置任务（+ 最多 8 个自定义类别）绑定、可选独立裁判复核、免费 **派单模拟测试** 与模型能力参考库。

## 核心技术能力

### 1. 脏工作区 Git Worktree 隔离与纯净 Diff
- 委派改代码时自动创建独立 Worktree，并在写入隔离分支前同步当前主工作区的未提交现场（包括 staged、unstaged、untracked、增删、权限位、软链接与二进制文件）为内部基线，不改动主仓库 `.git/index`。
- 审阅页只呈现 Agent 相对基线的净增量 Diff，合并前先通过 `git apply --check --binary` 预检：主工作区仍脏时只写回 Agent 增量；主工作区已提交或 stash 时干净应用到当前 `HEAD`；遇冲突则停止合并并保留隔离分支。

### 2. 每轮鉴权的 DSH 宿主能力桥
- 无需在 Codex 或 AGY 里重复配置规则、记忆、Skills 和 MCP。每轮委派按需启动监听 `127.0.0.1` 的临时本地 MCP 网关并配 256-bit Bearer Token，轮次结束立即销毁。
- 自动过滤递归委派、重复的本地文件/终端工具与记忆写入类工具；工具数量超出预算时通过 `dsh_discover_tools` / `dsh_call_tool` 按需发现。

### 3. 双原生结构化引擎 + 内置 AGY 多账号与只读沙盒
- **Codex CLI（`app-server` JSON-RPC 2.0）**：规则经 `developerInstructions` 干净传递，支持原生 `thread/resume` 续聊、`turn/steer` 实时插话、`turn/interrupt` 取消及 Codex Fast 2x（`serviceTier: "priority"`）。
- **内置 AGY 引擎（`agy acp`）**：原生多账号 5h / 7d 额度感知调度与故障避让；只读任务（`scout` / `code-review`）运行在受限只读沙盒中，严控越界路径、软链逃逸、`.env` 密钥读取、写文件和命令执行。
- 若用户同时启用了独立的 `@morsewayne/dsh-agy-acp`，`dsh-octopus` 会自动避让注册，不会产生冲突。

### 4. 智能选模、可选独立裁判与 `/octo` 快捷命令
- 支持固定规则与证据驱动智能选模（`smart_subagent`）；开启独立裁判后，拒绝、超时或不可用均直接拒单，不静默换渠道或降档。
- 聊天快捷命令：`/octo status`、`/octo runs`、`/octo preview [category]`、`/octo doctor`。

## 兼容与安全默认
- 目标宿主：DSH **`0.2.3-alpha.4`**、Node.js `>=24`。
- 默认遵循最小权限原则：调研与代码审查保持只读，改代码通过隔离 Git Worktree 执行并在审查后合并。
- 从旧版 `dsh-team-router` 升级时保留 `team-router` 配置行 ID 与 `config` 即可沿用历史配置与运行记录；AGY 账号直接复用 `~/.dsh/agy-acp/` 目录。
