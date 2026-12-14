# 在 Octopus 中使用 OpenCode

Octopus 只派单给本机 OpenCode 中已登录、已启用且支持文本和工具调用的模型。免费免密目录、旧账号绑定和旧线程分叉已停用。旧目标不会迁移到其他模型。指定仅限免费的请求会被拒绝。

**已保存的自动调度设置继续生效。** 如已启用 OpenCode 自动调度，符合条件的已登录模型可以接收任务，包括写入策略允许的开发任务。任务可能消耗订阅额度、产生费用或触发供应商重试。OpenCode 和供应商可能留存提示、项目片段、检查输出和历史。

## 启用和选模

1. 在 DSH 主机上以相同用户运行官方 Linux x64 OpenCode 2.5.1 服务。请在 OpenCode 登录、续期和切换供应商。需要 Linux 用户命名空间、Bubblewrap 及系统工具。命令默认为 PATH 或 `~/.opencode/bin/opencode`。
2. 在 **调度中心 → 代理与账号** 启用 OpenCode，保存并刷新。以 DSH 所有者身份从同源设置页查看供应商。刷新不会发起推理。仅列出供应商不代表账号已登录、模型可用或额度充足。
3. 在 **场景路由** 重新选择完整的 `provider/model`，或在聊天、工作台中点名。无需在 Octopus 中绑定账号。可在「参与自动调度的代理」中关闭自动选择，保留手动派单。
4. 用 `/octo preview code-review` 或工作台预演验证选模。预演不执行任务。使用 `local_agent_status` 查看模型时，原生登录对应 `openCode.origin` 为 `native`，支持工作区工具时 `openCode.workspaceTool` 为真。需要指定推理强度时，请选择当前模型列出的档位。提交前会再次检查真实登录与 ACP 选模结果。

## 怎样让 OpenCode 接任务

| 任务 | 操作 |
| --- | --- |
| 审查代码 | 从项目主会话指定完整 ID，请求 `code-review` 或 `scout`。这两类任务默认只读。 |
| 修改代码 | 从可写主会话选择支持写入的模型，使用开发类任务。 |
| 使用 DSH 资料 | 从主会话指定模型和 `sharedContext: true`，确认本轮共享范围。 |
| 分析图片 | 从主会话指定支持图片的完整模型 ID，提供一个项目内 PNG 相对路径并审批。 |
| 发送纯文本 | 查看供应商中的「单次文本」，只提交手写文本，独立确认费用。 |

## 用已登录的供应商读代码

普通只读任务只挂载筛选过的项目副本。根目录包括 README、LICENSE、package.json 和 tsconfig.json。递归目录为 src、test、tests 和 docs，跳过隐藏项、配置、链接、特殊文件、依赖目录和超过 1 MiB 的文件。快照总量上限为 32 MiB。未跟踪的源文件也可能进入副本。只读任务没有本地 Shell。

## 让 OpenCode 改代码

在 **工作方式** 选择全局策略。工作区工具只获得一次性副本，在独立的断网环境中运行 Bash 和可用的本地程序。命令不能读取 OpenCode 登录目录。登录进程不直接挂载可写的项目。模型可能看到命令输出。没有匹配的登录、模型或主会话权限时任务停止。

- **安全隔离改代码** 从 Git HEAD 开始。选择复制未提交改动时，符合条件的改动会成为工作树基线。显式共享目录必须被 Git 忽略，提供只读快照。初始化命令在首轮隔离副本内执行。完成后查看差异、续聊、丢弃或智能合入。详见[隔离工作树](architecture/opencode-native-worktree.md)。
- **直接修改当前目录** 初次只投影合规的干净文件。续聊可带回本任务上轮写出的文件。若内容、模式或仓库状态变化，系统阻止覆盖。详见[直接写入](architecture/opencode-direct-workspace.md)。
- **单文件建议** 从原主会话发起 `worktree: true` 并指定一个 `editPaths` 路径，仍须逐次审批，生成的建议只供审阅或丢弃。

两种写入方式均要求物理 Git 主检出区、工作区身份核验和主会话写权限。暂不支持含不安全链接、额外挂载、特殊文件或不受支持的 Git 配置的目录。显式只读仍保持只读。

## 查看原生供应商

仅限同源的 DSH 所有者。支持 HTTPS 或可信局域网内的 HTTP。浏览器不接收原始密钥和登录文件。宿主验证本机进程、固定的可执行文件摘要与回环连接，按需缓存模型目录 15 秒。

### 检查原生状态目录和数据目录

| 目录 | 默认位置 | 设置了 XDG 时 | 常规权限 |
| --- | --- | --- | --- |
| 状态目录，用于定位服务 | `~/.local/state/opencode` | `$XDG_STATE_HOME/opencode` | 本人所有，`0700` |
| 数据目录，供原生登录派单使用 | `~/.local/share/opencode` | `$XDG_DATA_HOME/opencode` | 本人所有，组和其他用户不可写，例如 `0755` |

**如果上级目录已保护这条路径，末级 `opencode` 不必强制改为 `0700`。** 例如，`state` 和 `share` 都是本人所有的 `0700` 目录时，同一挂载点下的 `opencode` 可以保留 `0775`、`0770` 或 `0755`。这条例外不允许所有人写入，也不适用于带特殊权限位的目录。状态目录中的 `service.json` 仍须是本人所有的 `0600` 普通文件，只有一个硬链接，大小为 1 至 4096 字节。

遇到目录错误时，请从根目录逐级核对。路径须为绝对路径，不能含符号链接或 `..`。上级目录须归本人或 root 所有，组和其他用户不可写。仅 root 所有且带粘滞位的 `/tmp` 可例外，但它不能提供私有保护。挂载点（包括绑定挂载）会截断上级的保护。Octopus 只检查权限，不会替你修改。核对后可刷新供应商。

### 原生单次文本

仅支持官方 OpenCode 2.5.1 内置的 **Google API Key、DeepSeek、Groq 和 Mistral** 连接，要求模型处于活动状态，支持文本输入和纯文本输出。请在 OpenCode 中完成登录，不要把密钥交给 Octopus。OAuth、环境变量、自定义地址、混合来源和不符合已知协议的模型不提供单次文本。

**Google 同名模型看前缀。** 搜索 `Ultra` 可以找到 `google-ai-plan`。要用订阅读代码，请指定这个供应商的完整模型 ID 并走[原生任务](#用已登录的供应商读代码)。`google` 使用独立的 API Key。[断网对照](architecture/opencode-native-auth.md#google-ai-plan-与-api-key-同名模型对照)发现单次文本接口没有使用套餐认证，因此不能用套餐发单次文本，也不会替你换成同名 Key。

1. 在 OpenCode 中配置受支持的内置供应商，确认其本机服务正在运行。在 Octopus 启用 OpenCode 并保存，然后打开 **查看供应商**。
2. 搜索完整 `供应商/模型`，选择 **单次文本**，输入最多 4,000 个字符（按浏览器计数）。没有该按钮只代表此模型不能发单次文本，不影响原生只读任务的可用性。这里不会自动抓取代码、附件、对话记录、技能或项目指令。请只填写可以发给该供应商的文字，不要粘贴密钥。
3. 点 **核对发送内容**，由 DSH 核对模型和原文，尚未提交给模型。分别勾选允许 OpenCode 内部重试、接受可能产生的多次费用，再点 **确认发送本次任务**。确认在 60 秒内有效；修改文字或过期后须重新核对。查看结果后可以复制，关闭面板会清除当前结果。

如果核对失败，页面会保留原文。点 **刷新目录**，确认原模型仍可用后再核对。刷新不会自动换模型或发送文字。

Octopus 在发送前重新检查已保存开关、服务、连接、模型和目标地址，每份确认最多提交一次 `POST /api/experimental/generate/text`。OpenCode 本身最多可能额外重试三次，不承诺只计费一次。发送过程中点 **中止** 或按 `Esc` 只能停止等待，无法撤回已发请求。结果不明时请先到供应商处核对用量，不要立即重发。

检测到疑似密钥、服务口令、连接标识或过长响应时，插件不显示结果。此检查可能误拦普通的随机字符串，也无法识别所有经过变形的秘密。不要把它当作允许提交敏感信息的保证。

## 派单、取结果和续跑

任务默认在后台运行。使用 `local_agent_result` 查看结果，`local_agent_cancel` 取消任务。使用 `resume_run_id` 在原项目、原主会话和原模型上继续。登录模型的工作树、直接写入和只读任务都需在 ACP 能加载原线程且历史校验通过时才能续聊。

宿主在私有文件 `opencode-threads.json` 中保存最近 512 条线程绑定及历史摘要，不缓存提示正文、工具输出或供应商密钥。重启后重新检查模型、工作区身份、线程归属、历史和 ACP 回放。停用、换程序或删除任务会清理相应绑定。历史不完整、回放变化、达到 200 条消息或超过 8 MiB 时，请新建任务。

在工作台交接时选择目标代理和模型。仅在明确勾选转交工作树时移交编辑权限。新代理会收到交接摘要，不继承原模型的会话凭据。受管工作树仍需要校验和智能合入。单文件建议不能转交。

### 如何判断这一轮是否成功

`background` 仅表示宿主已接单。请按回执中的 **同一个 runId 和 turn** 取结果。续聊会产生新轮号，旧轮仍可单独读取。若要求交付报告，还需检查 `receipt.delivery` 和 `receipt.acceptance`，完成推理不代表已经验收。

- `declared` 记录 CLI 的握手声明。检查 2.5.1、ACP 1、实时目录与当前账号的可选模型。图片、共享和写入各有独立条件。
- `autoParticipate` 显示自动调度开关。看到 `verifiedMcpBridge: "http"` 仅说明检测时成功握手并列出工具。
- 派单发送提示后，可在本轮 `evidence.openCodeGrant` 查看是否主动注入点名技能（`skillSent`）和按需共享时开放的工具名（`contextTools`）。它不包含令牌或正文，也不能证明模型调用了工具。下一轮重新核验。
- `failed` 表示本轮没有交付完整答案。`killed` 表示已停止。已接单的失败可读 `receipt.code`、`receipt.source` 和 `error`。检测失败看该执行器的 `code`。派单前的拒绝可能只返回带方括号代码的提示，没有新轮号。

| 代码 | 建议操作 |
| --- | --- |
| `opencode_missing`、`opencode_sandbox`、`opencode_handshake` | 核对命令路径、下文的隔离条件和 2.5.1 版本，再运行 `/octo doctor`。 |
| `opencode_state_directory`、`opencode_data_directory` | 分别检查[原生状态目录和数据目录](#检查原生状态目录和数据目录)的属主、路径和权限。 |
| `opencode_model` | 刷新检测，核对完整模型 ID、已登录的供应商和推理档位。写任务另查 `workspaceTool`、全局策略和主会话权限。 |
| `opencode_retired` | 移除旧目标，明确选择已登录的模型。 |
| `opencode_auth`、`opencode_forbidden`、`opencode_rate_limit` | 分别检查所选供应商的身份认证、模型使用权限和限流或额度。遇到 429 请等限制解除，勿把密钥发到聊天中。 |
| `opencode_mcp_handshake`、`opencode_denied`、`opencode_tool`、`opencode_skill` | 分别核对桥的工具枚举、只读权限、原主会话可用的 Team 查询和本轮技能审批。 |
| `opencode_cancelled`、`opencode_peer_cancelled` | 分别由宿主或 OpenCode 停止。取消请求回执 `requested` 之后，仍可按轮号查看终态。 |
| `opencode_timeout`、`opencode_disconnected`、`opencode_upstream`、`opencode_protocol`、`opencode_incomplete` | 先取本轮记录，核对超时设置、进程、服务状态或 CLI 版本。已发出的请求可能到达上游，勿自动重发。 |
| `opencode_workspace`、`opencode_busy` | 恢复原目录，或等该任务正在运行的一轮结束。仅在原路径重建同名文件夹无法恢复绑定。 |
| `opencode_resume`、`opencode_session_missing`、`opencode_session_mismatch` | 检查当前程序是否支持原生续聊，核对原主会话、任务、身份及会话数据。无法恢复时请明确新建任务或交接。 |

## 让 OpenCode 使用 DSH 工具

### 让 OpenCode 自己找相关资料

在主会话显式指定已登录的模型和 `sharedContext: true`。批准后本轮只开放允许的项目查询、技能和 Mnemon 资料。授权受主会话、工作目录、工具策略和有效期约束。每次续聊重新确认，之前发出的内容可能留在历史。通用 MCP 网关和任意第三方工具不会自动转发。

### 本轮发送一项 DSH 技能

打开共享总开关和 DSH 技能库。使用 `skillName` 指定一项独立纯文本技能并批准外发。每次最多 16 KiB，不发送技能目录。只读共享不能与写入、图片或额外目录组合。

## 独立任务和修改建议

图片通过项目主会话的 `image_paths` 入口发送，需匹配当前模型目录和 ACP 的图片能力。只允许单张经过验证的 PNG，最大 1 MiB、1024 × 1024，禁止额外元数据、链接、工具和续聊。OpenCode 和供应商可能留存图片。工作台内嵌附件尚未开放。

## 数据和执行边界

模型状态不代表剩余额度。当前 OpenCode 的用量接口只描述 Go 和 Console 的预算。其他已登录供应商的额度和可切换账号不能由该接口推断。遇到限流或提交结果不确定时不自动换号重发。独立 ACP 进程没有通过验证的运行中插话接口，请使用后续轮次。当前只接受核验过的 Linux x64 2.5.1 程序。

## 开发与验收

下列用例使用临时仓库、模拟供应商和本机隔离环境。没有真实账号推理。

```bash
npm run build
OCTOPUS_NATIVE_REAL_OFFLINE=1 OPENCODE_SMOKE_BIN="$HOME/.opencode/bin/opencode" node --experimental-strip-types --test test/opencode-login.test.ts test/opencode-signed-workspace.test.ts test/opencode-catalog.test.ts
```
