<div align="center">

<img src="docs/images/hero-banner.svg" alt="dsh-octopus — 让最拿手的模型与本机 Agent，干最擅长的活" width="100%" />

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p>
  <a href="https://www.npmjs.com/package/dsh-octopus"><img src="https://img.shields.io/badge/version-4.0.0-547DAE?style=flat-square" alt="Version 4.0.0" /></a>
  <img src="https://img.shields.io/badge/DSH-0.2.3--alpha.4-3B8276?style=flat-square" alt="DSH Compatibility" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24-6E9B90?style=flat-square" alt="Node.js >=24" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-7889B6?style=flat-square" alt="MIT License" /></a>
</p>

<p>
  <strong>统一调度 DeepSeek Harness（DSH）原生子智能体、Agent Teams 与本机 CLI Agent（Codex / AGY）。</strong><br />
  DSH Octopus 4.0 将任务派发、代理与多账号管理、路由预演和工作树审查集中在左侧 Octopus 工作台。
</p>

<p>
  <a href="#-为什么用它">为什么用它</a> ·
  <a href="#local-cli-agents">本机 Agent</a> ·
  <a href="#固定规则智能选模与旧版强制复核">智能选模</a> ·
  <a href="#-3-步快速上手">3 步上手</a> ·
  <a href="#-工作原理">工作原理</a> ·
  <a href="#-分工全景13-个内置类别--自定义扩展">13 类分工</a> ·
  <a href="#-开发与参考">开发与参考</a>
</p>

</div>

---

## DSH Octopus 4.0 工作台与升级

打开左侧 **Octopus**，可直接新建开发任务，查看实时会话与执行证据，并合并、压缩合并或丢弃工作树变更。智能路由控制台可在派发前预演账号、模型及排除原因。聊天命令支持 `/octo status`、`/octo runs`、`/octo preview deep` 和 `/octo doctor`。

从 `dsh-team-router` 升级时，在已有配置中保留行 ID `team-router` 和 config，将包名更新为 `dsh-octopus`。运行记录继续使用 `~/.dsh/storages/team-router/`。从独立的 `@morsewayne/dsh-agy-acp` 切换时，先停用独立插件，再启用内置引擎。沿用 `~/.dsh/agy-acp/` 中的账号、`antigravity-acp` 提供方与 `/agy-acp status` 命令。

## 💡 为什么用它？

模型和本机 CLI Agent 各有所长，但真正打断开发节奏的往往不是“没有一个更强的模型”，而是交接时丢上下文、脏工作区看不全、权限要重复配置，以及改完后无法把结果安全地验收回来。`dsh-octopus` 把按交付物选人、借用宿主能力、实时观察和可回滚合并放进同一个 DSH 会话。

| 常见卡点 | v3.3.0 的解决方式 |
|---|---|
| 工作到一半已有 staged/unstaged/untracked 改动，标准 Worktree 从 `HEAD` 开始，看不到当前现场 | **脏工作区基线同步**：先把主工作区现场固化为隔离分支内的 `baselineCommit`，Agent 只看到并修改自己的增量 |
| 本机 Codex / AGY 需要重新配置技能、记忆和外部 MCP | **按轮能力桥**：用临时鉴权 loopback MCP 借用已选择的 DSH 能力，轮次结束即销毁 |
| CLI 文本包装难以可靠传系统规则、续聊、插话和沙箱策略 | **双原生结构化协议**：Codex 走 `app-server` JSON-RPC，AGY 走 `agy acp`，并保留各自的原生控制面 |

## 🆕 v3.3.0 发布亮点

### 1. 脏工作区也能无缝隔离：基线同步、纯净 Diff、双态安全合并

真实开发中，委派通常发生在“代码还没整理好”的中途：用户的修改可能已暂存、尚未暂存、刚创建但未跟踪，甚至包含二进制、软链接、权限位变化或带空格和 Unicode 的路径。普通 `git worktree` 只从 `HEAD` 分叉，会把这些上下文留在主目录；Agent 既看不见现场，结果也很难合回一个仍然脏着的工作区。

v3.3.0 创建 `team-router/<runId>` 时，先用只读 Git 查询扫描主仓库现场，再在隔离分支内提交一个内部 `baselineCommit`。扫描覆盖 tracked 的 staged/unstaged 改动、增删、执行权限、软链接、二进制、路径边界、强制加入的 ignored 文件、文件↔目录转换，以及未被忽略的 untracked 文件；主仓库的 `.git/index` 不被改写，相关查询使用 `--no-optional-locks`。基线完成后才处理 `.worktreeinclude` 私密文件、`sharedDirs` 共享目录软链接和可选 `setupCommand`。子模块、内嵌 `.git` 仓库和超过 256 MiB 总预算的文件会安全跳过，并在界面留下警告；成功同步的数量会显示为 **「已同步 N 个未提交文件」**。

这带来三个日常工作上的关键差异：

- **纯净增量 Diff**：Diff 以 `baselineCommit` 为基准，并用 `-z` 解析路径，因此右侧栏只显示本轮 Agent 的新增、删除和修改，不会把用户原先几十个未提交文件混成“Agent 改动”。
- **脏工作区合并**：先生成支持二进制的 `baselineCommit..agentHead` delta，再用 `git apply --check --binary` 预检。主工作区仍有用户未提交内容时，只写回 Agent 的增量，不碰 index，也不提前提交用户的工作。
- **净工作区或并行整理也安全**：如果主工作区期间已提交或 stash，增量会直接应用并提交到当前 `HEAD`；不会把被 stash 的文件重新带回来，也不会因原先的 untracked 文件制造虚假的 `add/add` 冲突。并发编辑若与增量冲突，合并会在落盘前停止并保留完整隔离分支。

换句话说，Worktree 不再是假设“主目录干净”才可靠的临时分支，而是把委派发生前的现场与委派产生的结果明确分成两层：用户的 baseline 留在用户手里，Agent 的 delta 才进入审阅和合并流程。

### 2. DSH 宿主能力跨进程桥接：每轮鉴权、运行时聚类、按需白名单

用户已经在 DSH 里配置过技能、Mnemon 记忆、网页/图片读取器和外部 MCP；让本机 Agent 再配置一遍既浪费时间，也容易产生两套权限。v3.3.0 为每一轮本机执行启动一个监听 `127.0.0.1` 随机端口的 MCP gateway，用 32 字节随机 Bearer token（256-bit）鉴权。Codex 通过自动 Stdio MCP proxy 接入，AGY 在支持时走 HTTP MCP，否则使用同一 Stdio 回退；轮次结束时服务器、活动请求和令牌一起清理。

能力选择不是一份静态“工具大礼包”：设置页只保留两个通用内置开关——**DSH Skills** 与 **Built-in Web/Image Readers**；其下的扩展清单每次从当前 DSH 运行时发现并聚类：

- **DSH Built-in Extensions**：宿主实际提供的 DSH 内置工具；
- **每个实际安装的 DSH 插件**：读取该插件自己的 `locale/{zh,en}.json` 与 `package.json` 标题/描述，例如 `dsh-mnemon`、`dsh-timeline`、飞书或 Notion；未安装的插件不会凭空出现；
- **每个已连接的 MCP 服务**：按真实 server 名称分组，而不是把不同来源塞进一个人为类别。

每组都支持 **「整组添加 / 移除本组」**，展开后可逐工具勾选；工具过多时自动变成 `dsh_discover_tools` / `dsh_call_tool` 的按需发现。递归委派、重复的本地文件/终端工具，以及 Mnemon 的写入、记忆修改和删除工具会被硬过滤；另有独立开关决定白名单扩展工具是否能进入只读 `scout` / `code-review` 运行。这样，Agent 获得的是本轮、最小、可审计的宿主能力，而不是一套永久的 CLI 配置。

### 3. Codex 与 AGY 双原生结构化协议：系统规则干净传递，Codex Fast 2x 随手切换

v3.3.0 不再把关键控制信息挤进用户的第一句 prompt，而是把它交给 CLI 自己的协议层：

- **Codex `app-server` JSON-RPC 2.0**：路由与宿主规则通过原生 `developerInstructions` 传递；线程支持 `thread/resume`，运行中可用 `turn/steer` 插话、`turn/interrupt` 取消；每轮明确 `read-only` 或 `workspace-write` 沙箱。Codex Fast Mode 在设置里通过 `codex.fastMode` 配置（默认服务档位以 `service_tier: "priority"` 表示，发送到 app-server 时对应 `serviceTier: "priority"`），调用时可用 `fast: true/false` 一次覆盖；支持的模型即为 **Fast 2x 优先速度档**，不支持时会平稳跳过。
- **AGY `agy acp` 持久协议**：系统规则优先放进 `_meta.antigravity.systemPrompt.append`，支持原生 `session/resume` / `session/load` 多轮恢复；`session/request_permission` 按路径、命令、MCP 来源和读写策略逐次判定，在 `scout` / `code-review` 只读沙箱中自动放行允许的桥接 MCP 调用，同时严格拒绝越界写入与危险操作，协议能力不足时保留历史回退路径。

**本机 AGY 终端权限。** Team Router 对实际运行目录内、能明确识别的 POSIX 查询返回单次许可。`find` 的字面表达式可接不带参数的 `sort`；这不放行其他管道、重定向、Shell 展开或写入。可写任务中，对明确的单文件操作及目录创建、移除另行逐项检查。项目脚本及依赖 Git 仓库配置的命令（包括普通 `git status`、`git diff`）不再自动放行；可用 `git --no-pager --no-optional-locks diff --no-index --no-ext-diff --no-textconv -- A B` 比较两个明确的工作区文件。Windows 上不会套用此 POSIX 语法来授权。原生文件编辑和 MCP 仍走各自的策略。终端请求被拒后若没有 AGY 答复，主助手会收到插件的拒绝原因及已观测到的工具状态数量，不猜测文件改动，也不自动重派。

**当前启动器不支持权限复核。** AGY 卡片提供独立的偏好 `localAgents.agyPermissionReview`，默认关闭。即使保存为开启，也不会发起裁判请求：终端命令由 AGY 执行，ACP 客户端不拥有实际进程。工作树和 `--sandbox` 参数都不能证明单次动作受到约束，而把整个 CLI 放入沙箱还会影响 AGY 自身状态和用户的 MCP。受限执行器必须在复核前后绑定同一动作；复核契约只允许发送本次工作区验证目标、字面验证命令及相对目录 `.`，不发送对话、文件内容、环境变量或凭据。此偏好不改变路由裁判，也不能提升只读权限。

<a id="local-cli-agents"></a>

## 本机 Agent：可观测与多轮协同闭环

上面的三项优化解决“现场、能力、协议”三类基础问题；日常使用再由一组轻量的协同能力把它们串起来：

- **零配置探活与额度联动**：自动发现 Codex / AGY 的路径、版本、登录态、实时模型/档位和额度/限流；自动选模会避开 quota 紧张或耗尽的 CLI，明确点名仍以用户要求为准。
- **本地优先不依赖打开设置页**：设置页和派单共享宿主最近一次检测。重新打开面板先显示上次结果和时间；5 分钟内直接复用，过期后台更新，也可手动刷新。同时发生的检测只跑一次。普通本地优先派单在没有新鲜可用候选时自行复检；仅在确认本地不可用、任务尚未启动并说明原因后才考虑 DSH。探测超时表示未确认，已启动的任务不会因失败或空答自动改派。
- **后台执行但不制造 DSH Job 噪音**：`local_agent_delegate` 默认返回 `{ status: "background", runId, turn }`，长时间静默只提醒不强杀；用 `local_agent_result` 分页读回结果，用 `local_agent_cancel` 精确停止某一轮。
- **右侧栏实时 SSE**：聊天卡片、Session Panel 和右侧栏共享运行状态；中间步骤自动折叠，完成有未读徽章和可选提示音，追问可以排队或立即 steer，续聊时可换模型/思考档位，也可一键交接给另一名 Agent。
- **环境准备与可审阅结果**：`.worktreeinclude`、`sharedDirs`、`setupCommand` 负责隔离环境；Diff 支持逐行批注并一次性发回 Agent。运行快照采用原子落盘，DSH 重启后可恢复历史，重启中的任务会收敛为 `killed`，不留下僵尸状态。

### 常用工具与配置参考

| 工具 | 关键参数 | 说明 |
|---|---|---|
| `local_agent_delegate` | `prompt`, `description`, `category`, `agent?`, `model?`, `effort?`, `fast?`, `worktree?`, `resume_run_id?`, `run_in_background?`, `cwd?` | 委派或续跑 Codex / AGY；默认后台执行，`fast?` 是 Codex Fast 的单次覆盖，`worktree?` 开启隔离分支 |
| `local_agent_result` | `run_id`, `turn`, `offset?` | 按轮分页读取已保留结果 |
| `local_agent_cancel` | `run_id`, `turn` | 只停止指定运行轮次 |
| `local_agent_status` | `refresh?` | 查看 CLI、模型、额度和当前策略 |

`routing.localAgents` 可同时配置 Codex Fast 默认值与宿主能力桥；`allowedTools` 应填写设置页运行时发现的真实工具名：

<details>
<summary><strong>V3 配置示例：本机 Agent、Fast Mode 与 hostCapabilities</strong></summary>

```json
{
  "localAgents": {
    "priority": "dsh-first",
    "agents": {
      "codex": { "enabled": true, "fastMode": true },
      "agy": { "enabled": true }
    },
    "hostCapabilities": {
      "enabled": true,
      "mnemonReadOnly": true,
      "skills": true,
      "readOnlyHelpers": true,
      "allowedTools": ["mcp__example__read"],
      "allowWhitelistInReadOnly": false
    },
    "writePolicy": "read-only",
    "timeoutSeconds": 600
  }
}
```

</details>

> `allowWhitelistInReadOnly` 是额外白名单进入只读 `scout` / `code-review` 的独立开关；内置只读能力与危险工具过滤仍由插件策略控制。

> [!NOTE]
> **边界说明**
> - Agent Teams 看板任务（`taskId`）和会话分叉（`subagent_fork`）始终留在 DSH 原生子助手，不转交本机 CLI。
> - 旧版强制复核 `routing.reviewed.mode: required` 活跃时，本机 Agent 通道会暂停。
> - 对话中明确点名 Codex、AGY、DSH 子助手或具体模型时，始终优先尊重用户指令。

## 固定规则、智能选模与旧版强制复核

**固定规则仍是默认。** 在「模型路由（DSH 子助手）」中选择固定规则或智能选模。智能选模（`routing.smart.mode: best-effort`）只服务于 `smart_subagent` 的新委派，不切换主模型，也不接管已有子助手的续跑。

- 按 DSH 渠道和型号维护候选池；候选必须同时满足当前授权、实时目录、推理档位、任务能力和证据规则。可比基准优先，缺少测量时只使用明确的产品规格与任务适配，不虚构分数。
- API 裁判完全可选。未配置时由本地能力排序直接提名；配置后最多复核一次，拒绝、弃选、超时、无效或不可用都意味着**本次不派单**，不会偷偷换渠道、降档或绕过复核。
- 勾选并保存候选会同步 DSH 子助手授权；取消候选不会撤销既有系统授权。预览只运行本地算法，不调用模型、不扣费，也不证明真实会话已经具备派单工具。
- 已有 `routing.reviewed.mode: required` 的旧配置不会自动迁移；它与 `smart` 互斥，继续使用 `reviewed_subagent`，切换前会明确提示旧保证终止。

## 🚀 3 步快速上手

### 第 1 步：安装或升级插件

**DSH Web（推荐）**

在 **插件 → 添加插件** 输入 `dsh-octopus@4.0.0`，安装并启用；若 DSH 要求重启，重启后刷新页面。

**命令行安装**（以下以 `web` profile 为例）：

```bash
dsh plugin --profile web add dsh-octopus@4.0.0
```

在左侧导航打开 **Octopus**，或从 **设置 → DSH Octopus** 进入任一工作台视图。插件详情页也可直接编辑路由配置。

### 第 2 步：选择路由与本机 Agent 策略

1. 在模型路由中保留固定规则，或选候选池启用智能选模；需要时再配置独立 API 裁判。
2. 在本机 Agent 页确认 Codex / AGY 探活结果；保持只读默认值，只有要让 Agent 改代码时才传 `worktree: true` 或切换 Worktree 写入策略。
3. 在「宿主能力桥」中打开 Skills、Web/Image Readers，并按实际插件/MCP 来源添加额外工具；保存配置。

### 第 3 步：在会话中协同

固定规则走原生 `subagent` 或 Team 兜底，智能选模走 `smart_subagent`，本机任务走 `local_agent_delegate`。点击工具卡片或 Session Panel 项即可实时查看、续聊、审阅 Diff 并合并。

> [!IMPORTANT]
> **升级说明**
> - v3.0.0 起新的本机后台任务使用 `runId` + `turn`，不再使用 `jobId`；用 `local_agent_result` / `local_agent_cancel` 读取和停止。
> - 从旧 V3 配置升级到 v3.3.0 无需迁移；未配置 `localAgents` 时仍采用 DSH 优先、自动探测、只读和 600 秒超时的安全默认。
> - 兼容目标为 DSH **`0.2.3-alpha.4`** 与 Node.js 24+；旧 V1/V2 配置不迁移。

## 🔀 工作原理

插件按主要交付物给主助手清晰指引，不越权代调工具；同一份活跃类别注册表驱动 DSH 原生委派、智能选模和本机 Agent：

<p align="center">
  <img src="docs/images/routing-flow.svg" alt="dsh-octopus 路由工作原理图" width="100%" />
</p>

- 先判断是否值得交接：只有专长、独立复核或可并行验收能抵消交接成本时才委派。
- 追问优先续原负责人：DSH 用 `send_message`，本机 Agent 用 `resume_run_id` 或右侧栏续聊，避免重复上下文。
- 固定规则按完整 `(provider, model, reasoningEffort)` 合并同模提示；可选 `strict: true` 拦截偏离固定绑定的原生 `subagent` 调用。
- 托管回执 `accepted`、`not_started`、`unconfirmed`、`accepted_with_error` 指示下一步；`accepted` 只表示接单，不表示验收通过，`unconfirmed` 时先核查再决定是否继续。

## 🧩 分工全景：13 个内置类别 + 自定义扩展

<p align="center">
  <img src="docs/images/categories-overview.svg" alt="13 个内置类别与 4 张自定义场景模板全景图" width="100%" />
</p>

设置页支持 **全部 13 类 / 精简 7 类** 快捷切换；未自定义的类别默认折叠。

| 工作组 | 内置类别 | 精简 7 类 |
|---|---|:---:|
| 产品与工程 | `visual-engineering`、`frontend-engineering`、`backend-data`、`deep` | `visual-engineering`、`deep` |
| 质量与交付 | `debugging`、`code-review`、`verification-automation` | — |
| 分析与表达 | `ultrabrain`、`artistry`、`writing`、`scout` | `ultrabrain`、`artistry`、`writing` |
| 通用与兜底 | `quick`、`unspecified` | `quick`、`unspecified` |

其中 `scout` 只读摸底调用链、配置、日志和文档出处；已知文件直接读，复杂决策交给主责类别。最多可添加 8 个自定义类别，ID 在首次保存后固定为 `custom-...`；四张模板卡为证据核验、防御性安全审计、数据与模型评测、行为保持的重构迁移。

## 🎚️ 3 种委派模式怎么选？

<p align="center">
  <img src="docs/images/delegation-modes.svg" alt="3 种委派模式对比：被动路由、专长优先、主助手统筹" width="100%" />
</p>

- **被动路由（`passive`）**：默认，主助手只在明确值得交接时派单。
- **专长优先（`specialist-first`）**：日常开发主力，把实质专长工作交给子助手，简单问题直接回答。
- **主助手统筹（`orchestrator`）**：复杂项目由主助手拆解、派单和验收，可配 `strict`；不会自动切换主模型或开启 Teams。

这三档只调整固定规则下的委派指引，不是智能选模或 API 裁判开关；用户明确要求主助手直接回答或修改时始终优先照做。

## 🛠️ 开发与参考

### 本地开发命令

```bash
npm ci --ignore-scripts     # 安装锁定依赖
npm run check               # 类型检查、全量测试与构建
node scripts/test-ui-settings.mjs  # 可选：离线验证 DSH Web 设置流程
npm pack --ignore-scripts   # 生成安装包
```

### 三层代码结构

- `src/core` — 类别、路由策略、能力证据和本机 Agent 纯选模逻辑
- `src/adapter/dsh` — DSH 接线、CLI 探测/执行/SSE、能力桥、持久化与 Git Worktree
- `src/ui` — 设置页、授权诊断、本机 Agent 面板、Diff 与实时会话视图

### 相关文档

- [V3 配置示例](examples/router.patch.yml)
- [架构说明与宿主触点清单](docs/ARCHITECTURE.md)
- [上游扩展点提案](docs/UPSTREAM_PROPOSAL.md)
- [实施方案](docs/IMPLEMENTATION_PLAN.md)
- [实现与验证状态](docs/IMPLEMENTATION_STATUS.md)
- [MIT 许可证](LICENSE)

<details>
<summary><strong>维护者发布与多版本 CI 策略（点击展开）</strong></summary>

- [GitHub Actions 发布流水线](.github/workflows/publish.yml) 在 PR 和 `main` 推送上运行完整验证，不直接发布。
- CI 将同一份安装包安装到 `engines.dsh` 列出的宿主版本并运行兼容性套件。
- 稳定 `vX.Y.Z` tag 只有在版本同时匹配 `package.json` 与 `package-lock.json` 时才会通过 OIDC 发布到 npm `latest`。

</details>
