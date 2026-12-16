# 在 Octopus 中使用 OpenCode

<a name="已有本机-openai-兼容绑定"></a>

Octopus 只派单给本机 OpenCode 中已登录、已启用且支持文本和工具调用的模型。免费免密目录、旧账号绑定和旧线程分叉已停用。旧目标不会迁移到其他模型。指定仅限免费的请求会被拒绝。

**已保存的自动调度设置继续生效。** 如已启用 OpenCode 自动调度，符合条件的已登录模型可以接收任务，包括写入策略允许的开发任务。任务可能消耗订阅额度、产生费用或触发供应商重试。OpenCode 和供应商可能留存提示、项目片段、检查输出和历史。

## 启用和选模

1. 安装官方 Linux x64 OpenCode 2.5.0 或 2.5.1，以运行 DSH 的系统用户在 OpenCode 登录、续期和切换供应商。DSH 使用已保存的 `agents.opencode.command`，默认依次从 `PATH` 和 `~/.opencode/bin/opencode` 查找。派单需要 Linux 用户命名空间、Bubblewrap 及系统工具。
2. 在 **调度中心 → 代理与账号** 启用 OpenCode，保存并刷新。以 DSH 所有者身份从同源设置页查看供应商。刷新不会发起推理。仅列出供应商不代表账号已登录、模型可用或额度充足。
3. 在 **场景路由** 选择完整的 `provider/model`。无需在 Octopus 中绑定账号。关闭「参与自动调度的代理」后，仍可在已保存的规则、**任务工作台 → 新建任务** 或 **标准模式** 主会话中指定 OpenCode。
4. 用 `/octo preview code-review` 或场景路由中的预演验证选模。预演不执行任务。使用 `local_agent_status` 查看模型时，原生登录对应 `openCode.origin` 为 `native`，支持工作区工具时 `openCode.workspaceTool` 为真。需要指定推理强度时，请选择当前模型列出的档位。提交前会再次检查真实登录与 ACP 选模结果。

## 怎样让 OpenCode 接任务

**Octopus 总控**通过 `local_agent_delegate` 新派任务时，根据任务类别、难度、最少必要能力（`constraints`）和已保存规则自动选路。模型不能点名代理、账号、模型或推理档位。要自己选执行者，请用工作台或标准模式。

| 任务 | 操作 |
| --- | --- |
| 审查代码 | 选择 `code-review` 或 `scout`，两者默认只读。可预先把已登录的 OpenCode 模型设为场景首选。 |
| 修改代码 | 在可写主会话中使用开发类任务，模型须支持写入。总控写任务使用隔离工作树，由用户审阅后手动合入。 |
| 使用 DSH 资料 | 在标准模式下点名申请[本轮共享](#让-opencode-自己找相关资料)。已绑定的只读任务续跑时也可申请。 |
| 分析图片 | 在工作台新建任务时粘贴图片，或在标准模式下点名发送[项目内 PNG](#独立任务和修改建议)。 |
| 发送纯文本 | 查看供应商中的「单次文本」，只提交手写文本，独立确认费用。 |

<a name="原生登录的任务边界"></a>

## 用已登录的供应商读代码

只读任务可见的是筛选后的项目快照，包括根目录的 README、LICENSE、package.json、tsconfig.json，以及 `src`、`test`、`tests`、`docs` 下符合条件的文件。未跟踪的源文件也可能进入快照。隐藏项、依赖目录、链接、特殊文件、疑似敏感内容和超过 1 MiB 的文件会被跳过。快照总量上限为 32 MiB。

已登录模型须支持工作区工具，CLI 须支持 HTTP MCP。按本轮需要在 `local_agent_delegate` 的 `constraints` 中声明能力。

- **列文件**用 `requiresDirectoryListing`，**查字面文本**用 `requiresWorkspaceSearch`。`octopus_workspace_list` 和 `octopus_workspace_search` 从快照索引分页返回路径或匹配行号与摘录。无需 Shell 或 `sharedContext`，也不会开放 DSH 工具或外部目录。
- **运行命令**须在本轮设置 `requiresShell: true`。宿主环境符合要求、真实隔离探测成功且本轮获准后，才提供受限的 `/bin/sh` 和 `cat`、`ls`、`find`、`grep`、`sed`、`head`、`tail`、`wc`、`sort`。命令只能访问只读快照和独立临时区，不能联网，看不到 Git 元数据或已安装的依赖。隔离失败时不会回退到宿主 Shell。

要查 Git 历史或用已安装的依赖运行测试，请选用具备相应环境的执行者。仅在提示中写出 `git log` 或测试命令不会自动增加能力。

## 让 OpenCode 改代码

在 **工作方式** 选择全局策略。工作区工具只获得一次性副本，在独立的断网环境中运行 Bash 和可用的本地程序。命令不能读取 OpenCode 登录目录。登录进程不直接挂载可写的项目。模型可能看到命令输出。没有匹配的登录、模型或主会话权限时任务停止。

- **安全隔离改代码** 从 Git HEAD 开始。选择复制未提交改动时，符合条件的改动会成为工作树基线。共享目录必须被 Git 忽略，每轮生成新的只读快照。默认共享根目录的 `node_modules`，将 `worktreeSharedDirs` 设为 `[]` 可关闭。初始化命令在首轮隔离副本内执行。完成后查看差异、续聊、丢弃或手动合入。详见[隔离工作树](architecture/opencode-native-worktree.md)。
- **直接修改当前目录** 仅适用于允许直接写入的标准模式会话。初次只投影合规的干净文件。续聊可带回本任务上轮写出的文件。若内容、模式或仓库状态变化，系统阻止覆盖。详见[直接写入](architecture/opencode-direct-workspace.md)。
- **单文件建议** 需在标准模式原主会话点名 OpenCode，设置 `worktree: true` 并用 `editPaths` 指定一个路径。每次均须审批，建议只供审阅或丢弃。

两种写入方式均要求物理 Git 主检出区、工作区身份核验和主会话写权限。暂不支持含不安全链接、额外挂载、特殊文件或不受支持的 Git 配置的目录。显式只读仍保持只读。

## 查看原生供应商

仅限同源的 DSH 所有者。支持 HTTPS 或可信局域网内的 HTTP。浏览器不接收原始密钥和登录文件。宿主验证本机进程、固定的可执行文件摘要与回环连接，按需缓存模型目录 15 秒。

### DSH 托管的私有服务

DSH 所有者可在启用派单前只读查看供应商。DSH 按需校验官方 ELF 摘要，启动 `opencode serve --stdio --hostname 127.0.0.1 --port 0`，无需手动启动或维护服务。每次启动使用随机口令和独立的 `0700` 临时目录，隔离工作目录、主目录、配置、缓存和状态。只有原生数据目录沿用本机登录环境。依赖外部配置、项目插件或环境变量的供应商可能不会出现。

DSH 校验回环地址、版本和子进程身份，然后等待内置集成目录就绪，最多等待 3 秒。并发读取共用启动过程。取消单次读取只停止该调用。连续空闲 60 秒、变更命令或卸载时，DSH 关闭标准输入并回收服务及临时目录。实例重启后，请刷新供应商并重新确认单次文本。

### 检查原生数据目录

默认使用 `~/.local/share/opencode`，设置 `XDG_DATA_HOME` 后使用 `$XDG_DATA_HOME/opencode`。目录须归本人所有。组和其他用户不可写时（如 `0700`、`0750`、`0755`），无需私有上级目录。

如果末级 `opencode` 目录允许同组用户写入（如 `0770`、`0775`），可移除组写权限，或确认同一挂载点内有归本人所有的 `0700` 上级目录。该上级目录不必是直接父目录。保留组写权限时，目录须允许本人读、写和执行，不能带特殊权限位。始终禁止其他用户写入。

遇到目录错误时，先确认 DSH 和 OpenCode 以同一用户运行，使用相同的 `XDG_DATA_HOME`，且目录已存在。再从根目录逐级核对。路径须为绝对路径，不能含符号链接或 `..`。上级目录须归本人或 root 所有，组和其他用户不可写。仅 root 所有且带粘滞位的 `/tmp` 可例外，但它不能提供私有保护。挂载点（包括绑定挂载）会截断上级的保护。Octopus 只检查权限，不会替你修改。核对后可刷新供应商。

### 原生单次文本

仅支持已核验版本内置的 **Google API Key、DeepSeek、Groq 和 Mistral** 连接，要求模型处于活动状态，支持文本输入和纯文本输出。请在 OpenCode 中完成登录，不要把密钥交给 Octopus。OAuth、环境变量、自定义地址、混合来源和不符合已知协议的模型不提供单次文本。

**Google 同名模型看前缀。** 搜索 `Ultra` 可以找到 `google-ai-plan`。要用订阅读代码，请指定这个供应商的完整模型 ID 并走[原生任务](#用已登录的供应商读代码)。`google` 使用独立的 API Key。[断网对照](architecture/opencode-native-auth.md#google-ai-plan-与-api-key-同名模型对照)发现单次文本接口没有使用套餐认证，因此不能用套餐发单次文本，也不会替你换成同名 Key。

1. 在 OpenCode 中配置受支持的内置供应商并登录。在 Octopus 启用 OpenCode 并保存，然后打开 **查看供应商**。
2. 搜索完整 `供应商/模型`，选择 **单次文本**，输入最多 4,000 个字符（按浏览器计数）。没有该按钮只代表此模型不能发单次文本，不影响原生只读任务的可用性。这里不会自动抓取代码、附件、对话记录、技能或项目指令。请只填写可以发给该供应商的文字，不要粘贴密钥。
3. 点 **核对发送内容**，由 DSH 核对模型和原文，尚未提交给模型。分别勾选允许 OpenCode 内部重试、接受可能产生的多次费用，再点 **确认发送本次任务**。确认在 60 秒内有效；修改文字或过期后须重新核对。查看结果后可以复制，关闭面板会清除当前结果。

如果核对失败，页面会保留原文。点 **刷新目录**，确认原模型仍可用后再核对。刷新不会自动换模型或发送文字。

Octopus 在发送前重新检查已保存开关、服务、连接、模型和目标地址，每份确认最多提交一次 `POST /api/experimental/generate/text`。OpenCode 本身最多可能额外重试三次，不承诺只计费一次。发送过程中点 **中止** 或按 `Esc` 只能停止等待，无法撤回已发请求。结果不明时请先到供应商处核对用量，不要立即重发。

检测到疑似密钥、服务口令、连接标识或过长响应时，插件不显示结果。此检查可能误拦普通的随机字符串，也无法识别所有经过变形的秘密。不要把它当作允许提交敏感信息的保证。

## 派单、取结果和续跑

任务默认在后台运行。使用 `local_agent_result` 查看结果，`local_agent_cancel` 取消任务。任务记录显示首派来源、选路方式和候选被排除的原因。缺少证据的旧记录显示为未知。工作台按 `runId` 去重统计跨会话近期保留的未归档任务，续跑和交接单列，排除维护任务。

用 `resume_run_id` 在原项目和原主会话续跑，沿用绑定的代理、登录身份、模型线程和工作区。权限逐轮核验，受限 Shell 和共享授权均须按需重新申请。登录模型的工作树、直接写入和只读任务都需在 ACP 能加载原线程且历史校验通过时才能续聊。

宿主在私有文件 `opencode-threads.json` 中保存最近 512 条线程绑定及历史摘要，不缓存提示正文、工具输出或供应商密钥。重启后重新检查模型、工作区身份、线程归属、历史和 ACP 回放。停用、换程序或删除任务会清理相应绑定。历史不完整、回放变化、达到 200 条消息或超过 8 MiB 时，请新建任务。

在工作台交接时选择目标代理和模型。仅在明确勾选转交工作树时移交编辑权限。新代理会收到交接摘要，不继承原模型的会话凭据。接手任务完成后，用户可预检并手动合入受管工作树。单文件建议不能转交。

### 在当前轮补充指令

普通登录任务运行时，可在工作台输入新文字，点 **立刻插话**，或按 Ctrl / Cmd + Enter。指令会在本轮下一次模型调用前送达，无法改变已经发出的模型请求或正在执行的命令。要等本轮结束再处理，请点 **加入队列**。

插话需要系统 Python 3 和 Bubblewrap，仅支持新文字，每条最多 8,000 个字符，每轮最多 32 条。不能同时指定图片、模型或推理档位。单文件建议、图片、点名技能和按需共享任务不开放插话。任务结束或等待送达超过 20 秒时，宿主会尝试撤回尚未送达的消息，不会自动重发。若送达状态不明，请先核对任务记录。

宿主用经过摘要校验的同一份 OpenCode 程序启动断网的临时服务，核对线程、模式、模型和当前轮次。只向该线程的收件箱投递一次，使用 `delivery: "steer"` 和 `resume: false`。只有线程历史中的消息 ID 与原文均匹配后，工作台才记录插话成功。

### 如何判断这一轮是否成功

`background` 仅表示宿主已接单。请按回执中的 **同一个 runId 和 turn** 取结果。续聊会产生新轮号，旧轮仍可单独读取。若要求交付报告，还需检查 `receipt.delivery` 和 `receipt.acceptance`，完成推理不代表已经验收。

- `declared` 记录 CLI 的握手声明。检查 CLI 版本、ACP 1、实时目录与当前账号的可选模型。图片、共享和写入各有独立条件。
- `autoParticipate` 显示自动调度开关。看到 `verifiedMcpBridge: "http"` 仅说明检测时成功握手并列出工具。
- 派单发送提示后，可在本轮 `evidence.openCodeGrant` 查看是否主动注入点名技能（`skillSent`）和按需共享时开放的工具名（`contextTools`）。它不包含令牌或正文，也不能证明模型调用了工具。下一轮重新核验。
- `failed` 表示本轮没有交付完整答案。`killed` 表示已停止。已接单的失败可读 `receipt.code`、`receipt.source` 和 `error`。检测失败看该执行器的 `code`。派单前的拒绝可能只返回带方括号代码的提示，没有新轮号。

| 代码 | 建议操作 |
| --- | --- |
| `opencode_missing`、`opencode_sandbox`、`opencode_handshake` | 核对命令路径、下文的隔离条件，以及 CLI 版本是否为 2.5.0 或 2.5.1，再运行 `/octo doctor`。 |
| `opencode_service` | 检查已保存的命令和官方版本，确认 DSH 可创建私有临时目录、启动进程并监听回环地址。若日志为 `catalog_not_ready`，请稍后刷新供应商。 |
| `opencode_data_directory` | 检查[原生数据目录](#检查原生数据目录)的属主、路径和权限，核对后重试。 |
| `opencode_model` | 刷新检测，核对完整模型 ID、已登录的供应商和推理档位。写任务另查 `workspaceTool`、全局策略和主会话权限。 |
| `opencode_retired` | 移除旧目标，明确选择已登录的模型。 |
| `opencode_auth`、`opencode_forbidden`、`opencode_rate_limit` | 分别检查所选供应商的身份认证或提交前登录来源变化、模型使用权限和限流或额度。遇到 429 请等限制解除，勿把密钥发到聊天中。 |
| `opencode_mcp_handshake`、`opencode_denied`、`opencode_tool`、`opencode_skill` | 分别核对桥的工具枚举、只读权限、原主会话可用的 Team 查询和本轮技能审批。 |
| `opencode_workspace_request`、`opencode_workspace_guard` | 前者检查工作区工具请求和参数格式；后者检查所属会话、工作区策略或授权是否变化。 |
| `opencode_workspace_execution`、`opencode_workspace_tool` | 前者是宿主执行工具时异常；后者是 OpenCode 报告工具失败、但宿主未记录更具体的原因。普通命令非零退出码仍作为命令结果返回，不等同于权限拒绝。 |
| `opencode_cancelled`、`opencode_peer_cancelled` | 分别由宿主或 OpenCode 停止。取消请求回执 `requested` 之后，仍可按轮号查看终态。 |
| `opencode_timeout`、`opencode_disconnected`、`opencode_upstream`、`opencode_protocol`、`opencode_incomplete` | 先取本轮记录，核对超时设置、进程、服务状态或 CLI 版本。已发出的请求可能到达上游，勿自动重发。 |
| `opencode_workspace`、`opencode_busy` | 恢复原目录，或等该任务正在运行的一轮结束。仅在原路径重建同名文件夹无法恢复绑定。 |
| `opencode_resume`、`opencode_session_missing`、`opencode_session_mismatch` | 检查当前程序是否支持原生续聊，核对原主会话、任务、身份及会话数据。无法恢复时请明确新建任务或交接。 |

## 让 OpenCode 使用 DSH 工具

### 让 OpenCode 自己找相关资料

在 **标准模式** 主会话点名 `agent: "opencode"` 和已登录的完整模型 ID，用 `sharedContext: true` 或 `constraints: { requiresMcpBridge: true }` 申请只读共享。确认后，本轮可按权限查询项目代码、纯文本技能、Mnemon 项目文档和长期记忆。

总控不能直接设置 `sharedContext`。若 `resume_run_id` 已绑定合规的 OpenCode 只读线程，总控也可用 `constraints.requiresMcpBridge` 申请本轮共享。仍须通过原主会话的工具步骤校验和审批，不能同时申请 `requiresShell`。新派时声明通用 MCP 需求不会自动授权 OpenCode。

在 **共享工具** 中保存 MCP 工具白名单，并允许只读任务使用白名单。主会话原始工具步骤也必须能看到这些工具。模型用 `dsh_discover_tools` 查找说明和参数，用 `dsh_call_tool` 申请调用。每次调用前都要核对工具名和参数并单次确认。外部服务可能修改数据。宿主只返回通过检查的文本结果。工具、身份或共享设置变化会撤销本轮授权。每轮最多 10 分钟、24 次调用，结果合计最多 64 KiB。

### 本轮发送一项 DSH 技能

打开共享总开关和 DSH 技能库。在 **标准模式** 主会话点名 OpenCode，用 `skillName` 指定一项独立纯文本技能并批准外发。每次最多 16 KiB，不发送技能目录。续跑时须重新申请。只读共享不能与写入、图片或额外目录组合。

## 独立任务和修改建议

总控可用通用 `image_paths` 传递图片，由路由器选择支持附件的执行者。总控不能点名使用 OpenCode 专属的项目 PNG 流程。以下两种方式可指定 OpenCode，均要求已登录模型和 ACP 声明图片能力。图片任务只分析本次附件，不开放项目、工具或续聊。OpenCode 和供应商可能留存图片。

- 工作台新建任务时，在高级选项中选择 OpenCode 及支持图片的具体模型。可粘贴、拖放或选择最多 5 张 PNG、JPEG、WebP 或 GIF，每张最大 10 MiB。提交会发送原始图片，工作台保留任务附件。
- 在 **标准模式** 主会话指定 OpenCode 和支持图片的模型完整 ID，用 `image_paths` 指定最多 5 个不同的项目内 PNG 相对路径。每张最大 1 MiB、1024 × 1024，限无额外元数据的 RGB/RGBA。确认全部路径后一次发送，任一文件发生变化即终止。

## 数据和执行边界

如果 OpenCode 报告连接需要重新登录，Octopus 会暂停该来源的派单。请在 OpenCode 中核对连接，重新登录后刷新供应商。多个账号共用一个来源时，Octopus 不会切换全局默认账号。

对已连接的 OpenCode Go 或 Console 来源，可在 **查看供应商** 中点 **查询 OpenCode Go 和 Console 用量**。用量只在主动查询时读取，显示 Go 的滚动、周、月窗口和 Console 达到上限的预算项数。它们不代表其他供应商的剩余额度，不能用于跨供应商自动换号。遇到限流或提交结果不确定时不自动换号重发。

## 开发与验收

下列用例使用临时仓库、模拟供应商和本机隔离环境。没有真实账号推理。

```bash
npm run build
# 2.5.0 验收时将 OPENCODE_SMOKE_VERSION 设为 2.5.0，并指定相应的二进制路径。
umask 022
OCTOPUS_NATIVE_REAL_OFFLINE=1 OPENCODE_SMOKE_BIN="$HOME/.opencode/bin/opencode" node --experimental-strip-types --test test/opencode-login.test.ts test/opencode-read-only-shell.test.ts test/opencode-signed-workspace.test.ts test/opencode-catalog.test.ts
```
