# 在 Octopus 中使用 OpenCode 2.5.1

**已在 OpenCode 登录？** 启用并保存 OpenCode 后，可直接[用已登录的供应商读代码](#用已登录的供应商读代码)。无需先打开供应商面板、再填密钥或创建 Octopus 账号。登录、续期和切换账号仍在 OpenCode 里操作。

如果不使用原生登录，可以直接从免费免密的只读任务开始。已有绑定继续按原来的身份和授权运行。只想发送一段手写文字、不让代理读项目时，才使用[单次文本](#原生单次文本)。

## 启用和选模

1. 在运行 DSH 的 Linux x64 主机上准备[官方 OpenCode 2.5.1 独立程序](https://github.com/anomalyco/opencode/releases/tag/v2.5.1)和下文的[沙箱依赖](#数据和执行边界)。打开 **调度中心 → 代理与账号 → OpenCode**，启用并保存。命令路径通常留空，系统先查 `PATH`，再查 `~/.opencode/bin/opencode`。
2. 打开 **Octopus 可派单模型** 或 **场景路由**，按供应商或模型名搜索。登录或目录变化后，可点 **刷新模型**。也可对主助手说「列出 OpenCode 已登录和免费免密模型，标出能改代码的模型，先别派单」。
3. 先试一句「请让 OpenCode 用免密模型只读审查“导入失败”这句报错，给出更清楚的写法」。要固定模型，请照抄目录里的完整 ID。只读审查和勘察用 `code-review` 或 `scout`，无需开启写入。

**怎样看目录**　主助手可用 `local_agent_status({"refresh":true})` 查 `agents` 中的 `opencode` 项。原生登录模型看 `openCode.origin: "native"`，免密模型看 `openCode.anonymous` 和 `openCode.price`。只有沿用旧绑定时才需要核对绑定 ID 和对应的 `accounts[].models`。

本机一次隔离检测列出 **13 个免密模型，其中 10 个支持原生写入协议**。用合成身份读取的 Zen 静态目录**共 87 项**，包括上述 13 项和另外 74 个付费模型。目录总数不等于已授权的可用数量，也不代表写入已经开启。实际以当前目录为准。检测不提交推理提示，也不验证账号、额度或线上价格。请勿凭模型名中的 `free` 判断费用。

## 怎样让 OpenCode 接任务

| 需求 | 操作 |
| --- | --- |
| 请代理处理项目任务 | 在聊天或任务工作台指定 OpenCode。可从免费免密模型中选择，或明确指定完整的 `provider/model`。 |
| 用原生登录发一段文本 | 在 **查看供应商** 下选择有 **单次文本** 按钮的模型。只提交自己输入的文字，不给模型文件和工具权限。 |
| 固定某类任务 | 在 **场景路由** 选择 OpenCode 首选或备选模型，保存后预演。免密和原生登录模型无需指定账号或开启自动调度。 |
| 让系统自动选 | 在 **场景路由 → 参与自动调度的代理** 勾选 **OpenCode**，保存后用 `/octo preview code-review` 预演。想优先尝试本机代理，可另选「本机 Agent 优先」。 |

`routing.localAgents.agents.opencode.autoParticipate` 默认关闭。开启后，已确认免费的免密模型和所有可执行的原生登录模型都参与自动调度，不改变原有选模顺序。**之前已开启自动调度的用户也可能消耗订阅额度或产生费用。** 关闭后仍可手动指定完整模型或按已保存的场景主备派单。预演使用已保存设置，不启动任务。

## 用已登录的供应商读代码

1. 在同一台主机、同一系统用户下完成 OpenCode 登录，确保本机 OpenCode 服务正在运行。在 DSH 启用并保存 OpenCode。
2. 直接从主会话、工作台或场景路由选择完整模型 ID。冷启动和宿主重启后都会按需读取可用模型。只读任务可能发送相关代码，OpenCode 和供应商可能保留历史，重试可能额外计费。
3. 例如目录里有 `google-ai-plan/gemini-4-neon` 时，可以在所属项目的主会话说：「请让 OpenCode 用 `google-ai-plan/gemini-4-neon` 只读审查 `src` 下的导入逻辑，列出可能丢失数据的分支，标出文件和行号。」也可以把它设为代码审查场景的首选。**不用填写 `accountId`，也不用先发单次文本。**

实际账号由 OpenCode 决定。切换当前账号后，新任务跟随它。提交前会重新读取登录目录，退出登录、模型失效或来源不再匹配时拒绝该目标，不自动替换同名模型。刷新目录不清除运行中的任务或续聊绑定。停用并保存、切换可执行程序或宿主重启会清除线程绑定，已发出的请求无法追回。

候选来自原生服务报告的已保存登录和启用的文本工具模型。实际派单还要由受控 ACP 会话列出并回读相同的完整 ID。仅靠环境变量、项目私有配置或第三方插件才能使用的模型不保证可派单。与旧绑定冲突的 ID 不会改走原生登录。无法核对旧绑定索引时，原生模型暂不可派单。`opencode/` 继续沿用原有免密或旧绑定规则。目录里有模型不代表账号有剩余额度。

**可以做哪些事？**

- **只读任务和续聊**：在原项目、原主会话中继续。宿主只核对该任务的历史与权限，不导入其他 OpenCode 会话。如果需要保证首轮可继续，可指定 `requiresResume: true`。历史有变或原线程无法核验时，请新建任务。续聊会再次使用历史内容。
- **分享单项技能**：在主会话点名模型和 `skillName`，每次外发都要确认。不会因此开启工具桥、项目记忆或整个技能目录。
- **给一个文件提修改建议**：在允许工作树写入且开启逐次审批的主会话中明确指定模型、`worktree: true` 和一个 `editPaths` 路径。OpenCode 没有写权限，由宿主校验后代写[单文件工作树](opencode-worktree.zh.md)，只供审阅或丢弃。
- **没有开放**：原生登录不运行 shell，不接受额外目录、附件、任意 MCP、`sharedContext` 或推理档位覆盖，不直接改项目，不做多文件工作树编辑和智能合入。后两类写入仍需符合条件的免密模型。

## 让 OpenCode 改代码

**推荐先用受管工作树。** 在项目主会话中确认有权写入 Git 主检出区根目录。查看上一步的模型查询结果，在官方模型的 `openCode` 字段下核对 `anonymous: true`、`price: "free"` 和 `nativeChat: true`。最后一项表示目录已确认支持 Chat Completions 和工具调用。仅支持 Responses 的模型、Zen 账号和本机兼容账号均不能用于原生写入。

| 想要的结果 | 在「工作方式」选写入策略 | 在同页 OpenCode 一行勾选并保存 |
| --- | --- | --- |
| [隔离修改，先审后合](architecture/opencode-native-worktree.md) | 安全隔离改代码（`worktree`） | 允许在隔离工作树中修改文件和运行本地检查（`nativeWrite`） |
| [一次性修改当前项目](architecture/opencode-direct-workspace.md) | 直接修改当前目录（`workspace-write`） | 允许将校验通过的修改直接写回当前目录（`directWrite`） |

两个开关默认都关。切换策略不会新增授权，切回原策略时，仍保留的授权会再次生效。要撤销已有授权，可在「工作方式」取消勾选并保存。停用 OpenCode 并保存会清除自动参与和两项写入授权。全局 `routing.localAgents.writePolicy` 也影响其他本机代理，不能代替 OpenCode 对应开关或父会话授权。开启前检查项目内容是否适合发给所选模型。原生写入不组合账号、图片、额外读取路径、共享工具或技能。明确要求只读的任务保持只读。

- **受管工作树**从已提交的 HEAD 开始。关闭复制未提交改动，清空共享目录和初始化命令。对主助手说「请让 OpenCode 在独立工作树修复导入报错，补测试并运行可用检查」。普通开发任务可用 `worktree: true`，省略 `editPaths`。完成后查看差异，可回原任务续改，再用 **智能合入（Smart Merge）** 复核并独立检查候选。检查失败或无法验证会阻止发布。
- **直接写入**适合范围明确的新任务。CLI 在临时副本编辑，宿主复核后将合规改动写回当前检出区，保留为未暂存变更。脏文件不参与，不允许删除。每次都要新建任务，不能原地续聊。发布后取消不会撤回改动，请核对实际差异。
- **只想看一个文件的建议**时，仍可使用[单文件审批入口](opencode-worktree.zh.md)。它要求工作树策略、`worktree: true` 和单项 `editPaths`，单次确认后由宿主生成可审阅或丢弃的副本。这个入口不走智能合入，也不需要授予原生编辑权限。

## 查看原生供应商

以所有者身份登录 DSH 后，可直接在当前页面查看供应商，支持局域网 HTTP 和 HTTPS。页面和 API 的协议、主机和端口须一致。HTTP 不加密传输，请仅在可信网络中使用。旧绑定的 Zen 付费授权仍要求 DSH 自身提供 HTTPS，或仅监听回环地址并通过回环地址访问。

打开 **查看供应商** 会自动加载目录，点 **刷新供应商** 可重试。查看和刷新都不发起推理。未启用并保存 OpenCode 时仍可查看目录。

- **已发现**表示服务列出了供应商。只展示当前供应商或有连接记录的来源，不列出所有可登录的平台。**已连接**按 OpenCode 报告的 OAuth、API Key 和环境变量连接计数，不代表已核实当前账号、权益、余额或推理能力。展开可看完整 `provider/model` 和声明的能力。**暂未就绪**可能是服务刚启动，稍后可重试，不能据此判断是否登录。
- **可派单模型**需要另外核对已保存的登录、模型能力、CLI 握手和旧绑定。仅在目录中出现的模型不一定能接任务。请按完整 ID 区分不同供应商的同名模型。
- **服务不可用**时，请核对同一主机、同一用户、官方 Linux x64 2.5.1 程序以及进程和网络命名空间。仅查看供应商不会启动服务、执行用户 CLI、传项目目录或读取登录库。派单时会启动独立的官方 ACP 进程。
- 宿主固定程序 SHA-256，核对进程和每次实际连接的 IPv4 回环对端后，才临时使用本机服务口令。读取目录只请求无参数的 `/api/info`、`/api/integration`、`/api/provider`、`/api/model`。校验可能需要几秒。版本、进程或主目录范围不符、无法读取所需的 Linux `/proc` 信息、超时、响应超限或重定向均停止。浏览器不接收原始服务配置、密钥和连接详情。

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

### 原生登录的任务边界

**不要求你锁定某个原生账号。** 同一供应商有多个登录时，使用哪个账号由 OpenCode 决定。查看目录不会发送任务。「已连接」也不代表免费。一次提交后，OpenCode 2.5.1 自身可能在限流或服务过载等情况下重试，不能把一次点击当成一次计费上限。

[原生 API Key 离线验证与复跑方法](architecture/opencode-native-auth.md)记录了一个具体例子：在模拟兼容供应商上删除最后一份登录后，只要还保留供应商配置，测试提示词仍会发送到该地址。对方返回 401 时已经收到了内容。

以下是**独立断网实验**，使用官方 2.5.1、空主目录、合成的 `google-ai-plan` OAuth 记录和本地模拟 HTTPS 服务。凭据只在隔离环境中生成；观察的是请求发给模拟端时的行为，不是 Google 线上登录、推理或收费结果。

| 验证点 | 实际观察 |
| --- | --- |
| 账号选择 | 无状态生成和会话创建都使用 `Model.Ref`，只有 `providerID`、`id` 和可选的 `variant`。在当前账号为 B 时额外传入 A 的 `credentialID`，模拟端收到的仍是 B。同一原生会话也会跟随选中的账号变化。 |
| 撤销与重试 | A 首次收到 429 后，删除 A 返回 204，模拟授权方也确认撤销。已经发起的生成仍用 A 重试，模拟端拒绝了该次请求；下一次新调用改用 B。撤销不能保证在途请求立即停止，也不能由请求次数推算费用。 |
| 过期与续期 | 合成过期记录仍能列出 5 个模型，生成却返回 503，模拟端未收到续期请求。模拟授权回调缺少正式签发的令牌，未走通完整登录，**真实 OAuth 续期仍未验证**。 |
| 任务上下文 | `experimental.generate.text` 没有带测试项目指令和工具，但与 `session.generate` 的认证方式及请求路径不同。后者在测试项目内默认带工具和项目指令；即使对全部操作设为 `deny`，工具声明消失，项目指令仍随请求发送。没有实际执行工具。 |

这些是默认服务的调用行为。编程任务走[单独配置的 ACP 会话](architecture/opencode-native-auth.md#复用原生登录的-acp-代码任务)，不能把单次文本授权用于读代码，也不能以工具被禁用推断个人指令不会附带发送。

### 原生服务能签发一次性任务授权吗？

在官方 2.5.1 的公开接口中，未找到把已登录账号委托给指定模型、指定任务且仅可使用一次的接口。配对码用于连接服务，MCP 和终端票据也各有用途，都不是模型授权。实验性 `identities` 支持 OpenCode **向外部身份服务取令牌**，这与 OpenCode **为自己的登录签发任务授权**是两个方向。

断网对照中，启用 `experimental.identities` 并为测试供应商配置命令身份后，两个模型的三次请求共用了一枚有效期 120 秒的模拟令牌。另一次测试里，上游返回 401，下一次调用仍使用原令牌。把有效期缩短到 3 秒时观察到逐次取令牌，但这不是只能使用一次的保证。只有在转发前核对授权范围并原子地消耗一次授权，才能限制实际发送次数。实验没有为用户配置登录命令，也没有对真实供应商开放调用。

## 管理旧绑定

以下仅适用于以往在 Octopus 中建立的 Zen 和本机绑定，包括停用的绑定。Octopus 不再接收新密钥，也不再从本机配置新建绑定。已有绑定仍要求原程序和原身份匹配，不会随 OpenCode 当前登录切换，也不会自动转成免密任务。

- **指定账号**时，在任务里同时写明 OpenCode、完整模型 ID 和 `accountId`，或在场景规则里精确绑定模型和账号。未选账号时只用符合条件的免密模型，不会自动换号。要换号请新建任务或交接。
- **Zen 默认不授权付费。** 打开 **查看供应商 → 管理旧绑定 → 付费模型**，核对绑定、价格和模型，勾选计费确认后点 **授权 24 小时**。每个绑定最多授权 16 个模型。授权期内可多次调用，**不设金额上限**。派单时仍须明确指定该绑定和模型，或命中精确绑定两者的场景规则。授权到期、撤销或价格未知时不能调用。撤销会中止该绑定使用此模型的任务，但已发出的请求仍可能计费。停用绑定会清除它的所有付费授权。
- **账号操作立即生效**，撤销草稿不会恢复。改名保留绑定，停用或删除会取消该账号正在执行的任务。停用后可重新启用，删除后原任务不能再用该绑定续聊。删除本地记录不会替你在 Zen 撤销密钥。

### 已有本机 OpenAI 兼容绑定

原有绑定继续按已确认的公网 HTTPS 目标、模型和可能费用执行。指定完整模型 ID，例如 `studio/org/alpha:fast`。仅支持点名的只读文本任务或精确绑定的场景，不参与自动选模或原生写入。每轮仍核对原配置或登录来源。来源变化后不能靠查看原生供应商恢复授权。**撤销绑定** 会中止在途任务，保留本机文件和供应商处的密钥。

## 派单、取结果和续跑

在项目所属的 DSH 主会话调用 `local_agent_delegate`。要固定模型，可加上 `"model": "<完整模型 ID>"`。`accountId` 仅用于旧绑定，不能填 OpenCode 的原生登录名或凭据 ID。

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
- 要长期沿用同一选择，可在[场景路由](#怎样让-opencode-接任务)保存首选或备选，供 `smart_subagent` 使用。若保存的模型或账号失效，刷新目录并重新选择。

### 如何判断这一轮是否成功

`background` 仅表示宿主已接单。请按回执中的 **同一个 runId 和 turn** 取结果。续聊会产生新轮号，旧轮仍可单独读取。若要求交付报告，还需检查 `receipt.delivery` 和 `receipt.acceptance`，完成推理不代表已经验收。

- `declared` 记录 CLI 的握手声明。检查 2.5.1、ACP 1、实时目录与当前账号的可选模型。图片、分叉、共享和写入各有独立条件。
- `autoParticipate` 显示自动调度开关。看到 `verifiedMcpBridge: "http"` 仅说明检测时成功握手并列出工具。
- 派单发送提示后，可在本轮 `evidence.openCodeGrant` 查看获准的 Team 查询名、是否主动注入点名技能（`skillSent`）和按需共享时开放的工具名（`contextTools`）。它不包含令牌或正文，也不能证明模型调用了工具。下一轮重新核验。
- `failed` 表示本轮没有交付完整答案。`killed` 表示已停止。已接单的失败可读 `receipt.code`、`receipt.source` 和 `error`。检测失败看该执行器的 `code`。派单前的拒绝可能只返回带方括号代码的提示，没有新轮号。

| 代码 | 建议操作 |
| --- | --- |
| `opencode_missing`、`opencode_sandbox`、`opencode_handshake` | 核对命令路径、下文的隔离条件和 2.5.1 版本，再运行 `/octo doctor`。 |
| `opencode_state_directory`、`opencode_data_directory` | 分别检查[原生状态目录和数据目录](#检查原生状态目录和数据目录)的属主、路径和权限。 |
| `opencode_model`、`opencode_account` | 刷新检测，核对完整模型 ID、价格、账号目录和程序绑定。写任务另查 `nativeChat`、写入策略、对应开关和主会话权限。 |
| `opencode_local_changed` | 检查原绑定是否仍可用，必要时撤销绑定并更新相关场景。 |
| `opencode_auth`、`opencode_forbidden`、`opencode_rate_limit` | 分别检查所选供应商的身份认证、模型使用权限和限流或额度。遇到 429 请等限制解除，勿把密钥发到聊天中。 |
| `opencode_mcp_handshake`、`opencode_denied`、`opencode_tool`、`opencode_skill` | 分别核对桥的工具枚举、只读权限、原主会话可用的 Team 查询和本轮技能审批。 |
| `opencode_cancelled`、`opencode_peer_cancelled` | 分别由宿主或 OpenCode 停止。取消请求回执 `requested` 之后，仍可按轮号查看终态。 |
| `opencode_timeout`、`opencode_disconnected`、`opencode_upstream`、`opencode_protocol`、`opencode_incomplete` | 先取本轮记录，核对超时设置、进程、服务状态或 CLI 版本。已发出的请求可能到达上游，勿自动重发。 |
| `opencode_workspace`、`opencode_busy` | 恢复原目录，或等该任务正在运行的一轮结束。仅在原路径重建同名文件夹无法恢复绑定。 |
| `opencode_resume`、`opencode_session_missing`、`opencode_session_mismatch` | 检查当前程序是否支持原生续聊，核对原主会话、任务、身份及会话数据。无法恢复时请明确新建任务或交接。 |

## 让 OpenCode 使用 DSH 工具

在 **调度中心 → 代理与账号 → 派单时共享 DSH 技能与工具** 配置。Codex、AGY 和 OpenCode 派单共用 `routing.localAgents.hostCapabilities`。原来勾选的项不用重选，关闭的项也不会被自动打开。AGY 主对话模型有自己的工具设置。

哪些官方免密模型可以调用工具，取决于当前目录和具体入口。请先确认模型支持工具调用，再检查本轮授权。下列 DSH 共享功能用于只读轮次，和写入副本中的本地检查分开授权。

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

**确认前请核对技能名和实际模型。** 使用官方免密或 Zen 账号时，正文会通过 OpenCode Zen 发给实际模型。使用原生登录时，首轮还须填写完整 `model`，正文将发给该供应商并可能写入 OpenCode 历史。DSH 原生技能读取审批与这次外发确认分开。审批禁用、拒绝、取消或发送前失去权限时，本轮失败，不自动开权、换执行器或省掉技能继续。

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

- 普通只读轮次重新复制允许的工作区文件，以只读快照挂载为 `/workspace`。根目录包括 README 系列 Markdown、LICENSE、package.json、tsconfig.json。递归目录限 `src`、`docs`、`test` 和 `tests`，扩展名限 JS/TS、Markdown、Python、Rust、Go、Java、CSS、HTML、C/C++ 源文件。跳过隐藏项、node_modules、项目 AGENTS.md / CLAUDE.md、链接、子挂载、特殊文件和超过 1 MiB 的文件。总量超过 32 MiB、扫描超过 30,000 项或深度超过 32 层时拒绝。未跟踪的普通源码也可能进入快照，请按实际提交给模型的项目内容选择工作目录。
- 原生登录任务由核验过的 OpenCode 进程自己使用数据目录和网络。使用独立 HOME、临时配置与受限文件副本，不把用户主目录交给任务。会话可能保留在 OpenCode 历史中。登录操作在 OpenCode 完成，不向 Octopus 导入或复制登录数据库。
- 免密和旧绑定任务不继承本机 OpenCode 登录、插件或 MCP。Zen 密钥通过本轮私有配置传给核验过的程序。官方免密和 Zen 模式只访问 `opencode.ai:443`。免密写入只经受限中继访问固定聊天补全端点。已有本机供应商绑定使用独立通道，由宿主在发往已确认目标时加入密钥。工具桥令牌留在宿主。
- 免密和旧绑定任务在 `<stateDir>/opencode/` 下按 DSH 会话和 run 保存私有数据库与绑定。清理这些目录会使原任务无法续聊。原生登录任务的历史则留在 OpenCode 中：宿主只在当前进程内存中保留线程归属与历史摘要。它核对原模型、工作目录身份、权限、消息、额外指令、待处理输入和 ACP 回放，拒绝恢复无法完整核对的历史（含达到 200 条或超过 8 MiB 的记录）。不会直接打开或复制原生登录数据库。
- OpenCode 不接受额外读取路径、自带 MCP、实时插话或 Fast Mode。推理强度以当前模型和入口实际提供的档位为准，没有可选档位时请留空。工具共享不开放通用 shell 或快照外的目录枚举和搜索。
- CLI 上报的 token 用量仅供参考，不能推算费用或剩余额度。遇到 HTTP 429，Octopus 不会重新派单、换号或改用收费模型。OpenCode 自身可能在同一轮内重试。若超时前未收到明确的限流错误，宿主只报告超时，不推断额度是否用尽。

**沙箱启动失败时**请检查 Debian/Ubuntu 的 glibc 布局、支持非特权 user、PID 和网络命名空间的系统 bwrap（含 `--disable-userns`）、`/usr/bin/dash`、`/usr/bin/socat`、OpenSSL 3 运行库和系统 CA。bwrap 和辅助程序须归 root 所有，不能设 setuid、setgid 或允许组和其他用户写入。

## 开发与验收

[原生供应商读取测试](../test/opencode-native-service.test.ts)使用合成文件、进程信息、套接字和 HTTP 响应。[宿主测试](../test/provider-accounts.test.ts)覆盖所有者、缓存与派单隔离。[原生登录测试](../test/opencode-login.test.ts)用合成对端检查冷启动、主备路由、自动调度、实时复核、刷新与续聊。另在断网、独立主目录中验证了官方 2.5.1 的运行中服务：能区分模拟的 Google API Key 和 Google AI Ultra OAuth 来源，能列出自定义供应商，未返回合成密钥或仅在项目中配置的模型。此项验证仅覆盖目录读取，不代表登录有效或可派单。

**已有执行链路的验收范围**　隔离环境中的真实 2.5.1 CLI 完成了免密及自定义供应商双轮离线验证。真实 DSH 派单、ACP 和 MCP 工具回传使用了模拟模型上游。另在合成仓库验证了受管工作树多文件修改、一次性直接写入，以及智能合入对候选的独立 npm 测试。本轮没有测试线上模型、真实账号或计费，也不表示已部署。

- [目录与价格](../test/opencode-catalog.test.ts)、[路由](../test/opencode-routing.test.ts)和[本机供应商](../test/opencode-local-provider.test.ts)有定向离线测试。真实 CLI 的[兼容供应商双轮测试](../test/opencode-local-offline.test.ts)需要通过 `OPENCODE_SMOKE_BIN` 指定受信程序，未设置时会跳过。
- [原生工作树](architecture/opencode-native-worktree.md#定向验收)和[直接写入](architecture/opencode-direct-workspace.md#定向验证)分别列出复跑条件。另有[独立沙箱实验](architecture/opencode-worktree-offline.md)，用于核对挂载边界。
- `test/opencode.test.ts` 和 `test/opencode-mcp.test.ts` 覆盖只读派单、工具授权与续聊。`test/opencode-skill.test.ts` 使用本机 alpha.4 原生技能和审批服务、合成技能及离线 ACP 对端检查单轮授权、撤权和历史边界。可设置 `DSH_INSTALL_DIR` 指向安装目录。`test/provider-accounts.test.ts`、`test/opencode-identities.test.ts` 和 `test/opencode-zen-offline.test.ts` 用合成凭据或离线服务检查账号边界。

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
```

**以下是另行授权的联网测试。** 它们会发送真实推理请求，可能受限流或计费影响。离线验收请跳过。脚本中指定的示例模型可能已不在当前目录。

```bash
# 原生 DSH 派单 + 真实 CLI + 免密模型，查询临时 Team 看板并取回随机值
node --experimental-strip-types scripts/smoke-opencode-routing.mjs --bridge-live
# 可选：用指定的免密云模型做两轮原生派单，需要网络及可用额度
node --experimental-strip-types scripts/smoke-opencode-routing.mjs --live
```

`--bridge-offline` 需要能创建网络命名空间的 Linux 主机、本机 OpenCode 2.5.1，以及含原生 Team 插件的 DSH 安装。可用 `OPENCODE_SMOKE_BIN`、`DSH_INSTALL_DIR` 指定已安装的程序和宿主目录。环境不满足时命令失败，不会切到云模型。它验证的是一次 `team_task_get` 的实际回传，不把列出工具当成查过看板，也不验证公网推理。

关于图片、会话分叉和宿主工具共享的实测及未开放范围，见[接入决策与能力记录](architecture/opencode-acp.md)。
