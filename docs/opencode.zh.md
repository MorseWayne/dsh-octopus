# 在 Octopus 中使用 OpenCode 2.5.1

OpenCode 默认执行只读文本任务，可以继续免密使用，无需添加账号或改动 AGY。默认关闭，关闭时跳过检测。启用后仍要在派单或场景规则里点名 OpenCode。只填模型名不会启用它。没有点名时，自动选模、回退和自动填表都会跳过它。

## 启用和选模

1. 在运行 DSH 的 Linux x64 主机上安装 [OpenCode 2.5.1 独立程序](https://github.com/anomalyco/opencode/releases/tag/v2.5.1)。在**调度中心 → 代理与账号**启用 OpenCode 并保存。通常不用填命令路径，系统先查 `PATH`，再查 `~/.opencode/bin/opencode`。
2. 刷新检测或运行 `/octo doctor`。状态未知时先重试，找不到程序时再检查安装和路径。检测通过免密会话读取模型列表，不发任务提示。执行前会再次核对模型。免密和 Zen 都只允许 `opencode/big-pickle` 和 `opencode/deepseek-v4.1-flash-free`，以当次实际列出的为准。
3. 派只读任务，例如默认只读的 `code-review` 或 `scout`。看到模型不代表密钥已通过认证、账号还有额度或模型一直免费。使用前请核对服务商当前的价格和限制。

## 需要用自己的 Zen 账号时

- **添加前**请先保存设置并刷新检测。只有通过文件校验的官方 2.5.1 Linux x64 程序可用。仅版本号相同不够。更换程序或路径后，原绑定可能失效。
- **添加密钥**需要 DSH 所有者身份和凭据服务。DSH 自身须监听 HTTPS，或仅监听回环地址并从本机回环地址访问。只给反向代理启用 HTTPS 不够。请为自己新建一把专用 Zen API 密钥，交给 DSH 凭据服务保存，别贴到聊天、账号名称或路由草稿中。若凭据服务不可用，可继续使用免密模式。参见 [OpenCode 官方服务商说明](https://opencode.ai/docs/providers/)。
- **派单时**在请求或场景规则中明确指定 `accountId` 才会使用这个账号。没指定就走免密模式。想换号请新建任务或交接，原地续聊保持原账号或免密方式。
- **账号操作立即生效**，撤销草稿不会恢复。改名保留绑定，停用或删除会取消该账号正在执行的任务。停用后可重新启用，删除后原任务不能再用该绑定续聊。删除本地记录不会替你在 Zen 撤销密钥。

## 派单、取结果和续跑

在项目所属的 DSH 主会话调用 `local_agent_delegate`。下例省略了模型，Octopus 会从本次可用的模型中选择。若要使用 Zen，在 `agent` 旁加入 `"accountId": "<账号 ID>"`，填入 `/octo doctor` 列出的账号 ID。Zen 任务禁用本地工具，请把需要分析的文本直接写进提示。

```json
{
  "agent": "opencode",
  "category": "code-review",
  "description": "检查报错是否清楚",
  "prompt": "导入空文件时报错“操作失败”。请建议一句能告诉用户下一步该做什么的提示。",
  "constraints": { "requiresStrictReadOnly": true }
}
```

- 从回执取 `runId` 和 `turn`，调用 `local_agent_result({"run_id":"<runId>","turn":1})` 读取该轮结果。运行中可用同一组参数调用 `local_agent_cancel`。
- 续聊调用 `local_agent_delegate({"category":"code-review","description":"复核结论","prompt":"如果是格式错误，提示应该怎么写？","resume_run_id":"<runId>"})`。保留原 DSH 会话和目录，使用新回执中的轮号取结果。
- 场景路由也可手动把某个分类的主选或备选设为探测到的 OpenCode 模型。例如在 `routing.scenarioRoutes` 保存 `"code-review":{"primary":{"channel":"local","agent":"opencode","model":"opencode/big-pickle"}}`，该分类即可通过 `smart_subagent` 派单。通用模型例外表不为自动派单引入 OpenCode。

### 如何判断这一轮是否成功

`background` 仅表示宿主已接单。请按回执中的 **同一个 runId 和 turn** 取结果。续聊会产生新轮号，旧轮仍可单独读取。若要求交付报告，还需检查 `receipt.delivery` 和 `receipt.acceptance`，完成推理不代表已经验收。

- `local_agent_status` 的 `declared` 记录 CLI 握手声明。只有通过 2.5.1 / ACP 1 检查且列出允许模型的程序才会显示可用。即使 CLI 声明支持图片或分叉，也不会开放这些功能。
- `manifest.routingParticipation` 为 `explicit`。须点名 OpenCode 或命中指定它的场景。看到 `verifiedMcpBridge: "http"` 仅说明检查时成功握手、列出工具。
- 派单发送提示后，可在本轮 `evidence.openCodeGrant` 查看获准的 Team 查询名、是否主动注入点名技能（`skillSent`）和按需共享时开放的工具名（`contextTools`）。它不包含令牌或正文，也不能证明模型调用了工具。下一轮重新核验。
- `failed` 表示本轮没有交付完整答案。`killed` 表示已停止。已接单的失败可读 `receipt.code`、`receipt.source` 和 `error`。检测失败看该执行器的 `code`。派单前的拒绝可能只返回带方括号代码的提示，没有新轮号。

| 代码 | 建议操作 |
| --- | --- |
| `opencode_missing`、`opencode_sandbox`、`opencode_handshake` | 核对命令路径、下文的隔离条件和 2.5.1 版本，再运行 `/octo doctor`。 |
| `opencode_model`、`opencode_account` | 刷新检测，检查所选模型、原账号和程序绑定。 |
| `opencode_auth`、`opencode_forbidden`、`opencode_rate_limit` | 分别检查 Zen 身份认证、模型使用权限和限流或额度。遇到 429 请等限制解除，勿把密钥发到聊天中。 |
| `opencode_mcp_handshake`、`opencode_denied`、`opencode_tool`、`opencode_skill` | 分别核对桥的工具枚举、只读权限、原主会话可用的 Team 查询和本轮技能审批。 |
| `opencode_cancelled`、`opencode_peer_cancelled` | 分别由宿主或 OpenCode 停止。取消请求回执 `requested` 之后，仍可按轮号查看终态。 |
| `opencode_timeout`、`opencode_disconnected`、`opencode_upstream`、`opencode_protocol`、`opencode_incomplete` | 先取本轮记录，核对超时设置、进程、服务状态或 CLI 版本。已发出的请求可能到达上游，勿自动重发。 |
| `opencode_workspace`、`opencode_busy` | 恢复原目录，或等该任务正在运行的一轮结束。仅在原路径重建同名文件夹无法恢复绑定。 |
| `opencode_resume`、`opencode_session_missing`、`opencode_session_mismatch` | 检查当前程序是否支持原生续聊，核对原主会话、任务、身份及会话数据。无法恢复时请明确新建任务或交接。 |

## 让 OpenCode 使用 DSH 工具

打开**调度中心 → 代理与账号 → 共享工具**。Codex、AGY 和 OpenCode 派单共用 `routing.localAgents.hostCapabilities`：原来勾选的项不用重选，关闭的项也不会被自动打开。AGY **主对话模型**有自己的工具设置，不影响派单。

### 让 OpenCode 自己找相关资料

在项目主会话里说：「请让 OpenCode 对照之前的设计检查账号管理模块，按需查代码、文档、项目记忆、技能和看板。」不需要先找出每份文档的 ID、路径或技能名。主助手用 `sharedContext: true` 发起免密只读任务，DSH 列出本轮可用的来源和实际模型，你确认后才允许查询。未获授权的来源不会出现。若没有确认框，请先检查审批策略和共享总开关。

同一轮可组合使用六类来源。只索引既有沙箱快照；Mnemon 仅接受可核实的项目存储，不读取全局资料或个人热记忆。查看[共享范围和示例](opencode-context.zh.md)及[项目记忆的条件](opencode-mnemon.zh.md)。只需要指定技能或看板时，仍可使用下面更窄的入口。

### 本轮发送一项 DSH 技能

技能只在 DSH 维护。开启共享总开关和 **DSH 技能库**并保存。无需开启只读额外工具或配置 MCP，额外白名单也不能代替这两个开关。在项目主会话里直接说「请让 OpenCode 用 `review-tone` 技能检查这句提示：操作失败」。把 `review-tone` 换成当前会话可用的技能名。主助手会在 `local_agent_delegate` 中填写参数，你不用手写 JSON：

```json
{
  "agent": "opencode",
  "category": "code-review",
  "description": "检查提示语气",
  "prompt": "请给“操作失败”这句提示提两条改进建议。",
  "skillName": "review-tone"
}
```

只填一个准确名称，不要把正文或路径粘进提示。技能须是独立的纯文本说明，最多 16 KiB。普通 `SKILL.md` 可以有所在目录。带外部资源引用、脚本、代码围栏、链接或二进制附件的内容可能被拒绝。只发送正文作为本轮用户任务资料，不附带目录、元数据或工具权限。

**确认前请核对技能名和实际模型。** 免密和指定账号都会通过 OpenCode Zen 外发。DSH 原生技能读取审批与这次外发确认分开。审批禁用、拒绝、取消或发送前失去权限时，本轮失败，不自动开权、换执行器或省掉技能继续。

没有出现确认框时，请检查当前会话是否允许审批、技能名是否准确、共享开关是否已保存。若提示技能不能独立使用，请改选无需脚本、链接或附件的纯文本技能。不要把正文粘进派单来绕过确认。

用原任务的 `resume_run_id` 续聊时可省略 `agent`。如需再次注入，请重新指定 `skillName` 并确认。省略时不会主动重发。已发送的正文可能留在 OpenCode 原生会话和模型历史中，后续推理可能继续使用，无法撤回。工作台和自动路由不发送技能。

### 单独授权 Team 看板查询

不带 `sharedContext` 而只指定 `requiresMcpBridge` 时，工具桥只提供 DSH 原生 Team 看板的 `team_task_list`（列出任务）和 `team_task_get`（查看一项）。两者可以单独选择。不会附带技能、Mnemon、网页、读图、第三方 MCP 或任何写工具。需要同时使用点名技能正文和查询时，两者分别核验。

1. 在 DSH 主会话启用 Team 看板，确认自己有权查询该看板。在共享设置中开启总开关，显式勾选需要的 Team 查询，并允许只读任务使用额外勾选的工具，保存。**允许只读任务使用额外工具是全局开关**：请先检查已为其他执行器勾选的插件/MCP 工具，不要为了试 OpenCode 误放开不需要的权限。
2. 在这个主会话里让模型点名 OpenCode 派单，使用该会话的本地项目目录，并加上 `"constraints": { "requiresStrictReadOnly": true, "requiresMcpBridge": true }`。只有发起这一步时模型自己就能调用的 Team 查询，才可能交给 OpenCode。工作台可以派普通文本任务，但不能代替主会话授权；需要工具时请回到主会话。续聊若仍需要工具，要再次带上 `requiresMcpBridge`；不带就是普通文本轮。
3. 若没有已授权的查询，或该轮握手、列工具失败，要求工具的派单会失败，不悄悄降级为文本。刷新状态探测到 HTTP 只说明本机 CLI 能握手和列工具，不代表某个会话有权查任务。每轮结束即撤销该轮授权；续聊保留对话历史，但不沿用工具令牌。

**查到的任务内容可能随下一次推理请求发给所选云模型。** 只在允许把这些内容交给模型的看板上使用。

## 独立任务和修改建议

- [从已完成任务分叉](opencode-fork.zh.md)：提供 `fork_run_id`，确认后把可核验的父对话历史发给原模型，产生独立任务。父任务可继续，工具授权不随历史复制。
- [单文件编辑](opencode-worktree.zh.md)：明确选择 `worktree: true` 和 `editPaths` 中的一个合规文件。仅在工作树策略和审批均允许时，宿主把模型的建议写入专用副本。可查看差异、丢弃，不会写回原项目或自动合并。
- [图片理解](opencode-image.zh.md)：已实现隔离传输与校验，尚无获准的生产模型。当前带图请求会被拒绝，不自动丢图改用文本。

这些任务互斥，也不能与按需共享混用。特殊入口只接受原生主会话的显式请求，不向自动选路增加新权限。

## 数据和执行边界

- 每轮重新复制允许的工作区文件，以只读快照挂载为 `/workspace`。根目录包括 README 系列 Markdown、LICENSE、package.json、tsconfig.json。递归目录限 `src`、`docs`、`test` 和 `tests`，扩展名限 JS/TS、Markdown、Python、Rust、Go、Java、CSS、HTML、C/C++ 源文件。跳过隐藏项、node_modules、项目 AGENTS.md / CLAUDE.md、链接、子挂载、特殊文件和超过 1 MiB 的文件。总量超过 32 MiB、扫描超过 30,000 项或深度超过 32 层时拒绝。未跟踪的普通源码也可能进入快照，请按实际提交给模型的项目内容选择工作目录。
- 进程使用独立的 HOME、临时目录和只读规则，不继承本机 OpenCode 登录、插件或 MCP。Zen 密钥通过本轮私有配置传给核验过的程序。两种模式的模型请求都只能发往 `opencode.ai:443`，不增加供应商或网络出口。DSH 工具使用独立通道，工具桥令牌留在宿主。
- 每个 DSH 会话与 run 的组合在 `<stateDir>/opencode/` 下有自己的私有目录。原生会话数据库及宿主侧绑定记录保留以供续跑，按规范路径、设备和 inode 校验工作目录，使用 SQLite 写锁互斥执行。清理这些目录会使对应 run 无法原生续跑。正常结束、取消和超时会终止私有进程组并移除本轮快照和规则。
- 不接受直接写入项目、通用可写工作树、外部读取路径、自带 MCP 服务、实时插话、自选推理强度或 Fast Mode。工具共享不开放通用 shell 或快照外的目录枚举和搜索。
- CLI 上报的 token 用量仅供参考，不能推算费用或剩余额度。遇到 HTTP 429，Octopus 不会重新派单、换号或改用收费模型。OpenCode 自身可能在同一轮内重试。若超时前未收到明确的限流错误，宿主只报告超时，不推断额度是否用尽。

**沙箱启动失败时**请检查 Debian/Ubuntu 的 glibc 布局、支持非特权 user、PID 和网络命名空间的系统 bwrap（含 `--disable-userns`）、`/usr/bin/dash`、`/usr/bin/socat`、OpenSSL 3 运行库和系统 CA。bwrap 和辅助程序须归 root 所有，不能设 setuid、setgid 或允许组和其他用户写入。

## 开发与验收

`test/opencode.test.ts` 和 `test/opencode-mcp.test.ts` 覆盖只读派单、工具授权与续聊。`test/opencode-skill.test.ts` 使用本机 alpha.4 原生技能和审批服务、合成技能及离线 ACP 对端检查单轮授权、撤权和历史边界。可设置 `DSH_INSTALL_DIR` 指向安装目录。`test/provider-accounts.test.ts`、`test/opencode-identities.test.ts` 和 `test/opencode-zen-offline.test.ts` 使用合成凭据或离线服务检查账号边界，不验证真实 Zen 密钥、线上推理或计费。

在源码仓库根目录可做进一步验收（不会更新正在运行的 DSH 配置）：

```bash
# Node 24，合成 ACP 对端与独立 DSH 测试宿主，不需要模型、真实账号或本机 OpenCode
node --experimental-strip-types --test test/opencode.test.ts test/opencode-identities.test.ts test/opencode-mcp.test.ts test/opencode-skill.test.ts
# 真实本机 CLI + DSH 测试宿主，核对工具注册与可选模型，不发模型提示
node --experimental-strip-types scripts/smoke-opencode-routing.mjs --probe
# 宿主禁用共享时，要求工具的派单必须被拒，工具调用次数必须为零（无需模型）
node --experimental-strip-types scripts/smoke-opencode-routing.mjs --bridge-denial
# 在临时原生 Team 会话核对授权、查询清单和授权到期，不向模型发请求
node --experimental-strip-types scripts/smoke-opencode-routing.mjs --bridge-preflight
# 断网：正式派单 → 真实 OpenCode ACP → 原生 Team get → 同一轮取回随机值；模型应答由本地脚本提供
node --experimental-strip-types scripts/smoke-opencode-routing.mjs --bridge-offline
# 断网验证工具发现、调用、撤权、在途取消；真实 CLI，本地脚本模拟模型上游
python3 scripts/opencode-capability-probe.py --fixture
# 可选：原生 DSH 派单 + 真实 CLI + 免密模型，查询临时 Team 看板并取回随机值
node --experimental-strip-types scripts/smoke-opencode-routing.mjs --bridge-live
# 可选：用指定的免密云模型做两轮原生派单，需要网络及可用额度
node --experimental-strip-types scripts/smoke-opencode-routing.mjs --live
```

`--bridge-offline` 需要能创建网络命名空间的 Linux 主机、本机 OpenCode 2.5.1，以及含原生 Team 插件的 DSH 安装。可用 `OPENCODE_SMOKE_BIN`、`DSH_INSTALL_DIR` 指定已安装的程序和宿主目录。环境不满足时命令失败，不会切到云模型。它验证的是一次 `team_task_get` 的实际回传，不把列出工具当成查过看板，也不验证公网推理。

关于图片、会话分叉和宿主工具共享的实测及未开放范围，见[接入决策与能力记录](architecture/opencode-acp.md)。
