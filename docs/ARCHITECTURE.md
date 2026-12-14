# 架构与宿主触点

本插件是 **DSH 原生子智能体与 Agent Teams 的分类选模插件（V3 配置）**。主助手先决定是否有值得委派的工作；插件提供活跃类别及选模入口，不自行发起委派。子智能体生命周期、执行权限与会话授权仍由 DSH 负责。

## V3 配置兼容与保存

宿主和编辑器共用 [routing-policy.ts](../src/core/routing-policy.ts) 的解析规则。读取时严格校验旧字段，草稿和运行时只保留有效设置。打开页面、撤销修改或重复保存都不会写入。实际修改时按宿主修订号只提交一次 `routing`，清除 `reviewed`、`preference`、`candidatePool` 和 `smart.reviewer`。设置页只读诊断 DSH 模型授权，派单时按当前会话复核。

| 输入 | 生效方式 |
|---|---|
| 未设置 `routing` | 新装启用 `scout` 和智能提示。首次保存沿用继承默认且没有场景规则时，写入 `behavior.smartGuidance: true` 保留提示。Team 仍可直接用 `octopus_delegate` 继承父模型。 |
| 已有 `{ version: 3 }` | 沿用存量类别开关和普通提示。场景规则可启用智能提示，只有匹配的类别走相应场景。 |
| `smart`、`reviewed.useAutomaticPool: true`，或 `reviewed` 配合继承默认 | 跟随默认的类别按 `best-effort` 派单，原显式默认保持休眠。类别单独指定的模型或继承绑定保留。场景规则仍按类别、组、全局的顺序匹配。 |
| 其他显式默认 | 保留固定模型。旧候选池和偏好不会开启智能派单。 |

`behavior.smartGuidance` 是可选布尔值，只为继承默认保留智能提示，不改变绑定、派单入口、模型授权或 `strict` 校验。选择显式默认时该提示偏好休眠。已有智能路由及场景规则按各自的规则提供提示。

本地写策略只保存 `writePolicy`（`read-only`、`worktree`、`workspace-write`）。缺省时兼容旧 `allowWrite`，仅 `true` 映射为直接写工作区。非法策略会被拒绝。单次执行请求与回执的写权限仍按各自的执行边界计算。工作树验证的每条命令默认限时 600 秒，总预算默认 3600 秒。设置页和执行器共用核心默认值，未指定的时限不写入配置。

- **选模证据**：以精确 `(provider, model, effort)` 求候选名单、会话授权、实时目录/能力、任务条件和离线资料的交集。新智能路径在缺少同口径测量时可使用明确映射的产品能力和任务定性依据，不为缺失测量造分，不把别的渠道或档位的跑分继承过来，也不绕过任务硬限制。样例只用配置与目录做本地提名，不代表真实会话已授权。详见[离线资料说明](<model-evidence.zh-CN.md>)。
- **普通会话与 Team**：受管派单仅供已加载的根助手使用，并需要 alpha.4 可核实的原生工具注册表与 `spawn` 后端。普通会话按原步骤声明核对 `subagent` 的定义对象。它须由 alpha.4 原生工具实例直接注册在全局或调用 Agent 所属的作用域链中，并启用 `provider: spawn`、`modelSelection: true`。Web 预设可以提供自己的定义，同名替换或其他预设的注册不能作为凭据；Team Lead 走该插件的 `octopus_delegate` 执行路径，保留原有执行记录与取消。智能选模不要求全 profile 的父传输都是原生 API，但若当前根没有所需工具链，实际调用仍可能拒绝，不换入口兜底。已有工作续跑不受切换影响。
- 启用 **宿主 Auto 审批** 时，宿主分别审核外层请求和实际的内层调用。旧裁判配置不参与派单。
- **提交与拒单**：宿主审批后，智能路径只对发生刷新的目标目录限次重验，不重新选人；授权撤回、目标失效或无法取得稳定结果则不派单。一次性票据只在匹配调用上消费。拒单区分 `AUTO_REVIEW_FAILED`（审批过程失败）、`AUTO_REVIEW_DENIED`（审批拒绝）、`APPROVAL_*`（人工审批结果）及策略变化；提示 `submission unconfirmed` 时先核查子代理是否已经启动，不自动重试。

## 托管回执与 Team 任务

- **回执描述单次派单，不评价交付物。** 插件用实际观察到的阶段区分 `not_started`、`accepted`、`unconfirmed`、`accepted_with_error`。宿主若在进入插件工具体前拒绝，仍使用宿主自己的错误。错误不会为了统一输出而变成成功结果。托管选模的正常文本回执默认只给下一步所需信息；程序调用仍可读取选模详情。
- **Team 任务按需关联。** `octopus_delegate` 和 `smart_subagent` 传入 `taskId` 后，子助手使用该修订的卡片标题及包含验收标准的正文。`prompt` 可补充要求，`description` 可覆盖展示标题；无卡派单则须提供自包含的 `prompt` 和展示标题。`taskId` 是当前 Team 看板的原生标识，不是 Timeline 计划节点，也不是子助手昵称。普通根会话传入它会被拒绝；不传时不创建或认领任务。托管选模先检查任务能否派出，经过异步复核后再核对原修订号。Team 入口在提交之前检查当前负责人、就绪性、原生写范围警告，以及本 Team 中已经派出但还未认领的重叠写任务。它只约束这条派单路径，不是工作区文件锁。
- **负责人和执行人来自不同证据。** 启动成功只关联一次执行；子助手按原修订认领看板任务，失败就交还。`octopus_status({taskId})` 读当前原生任务和最近一条保留的尝试；按 `executionId` 可查指定尝试。旧执行的结束回调只能更新那一单，不写看板的 owner 或完成状态。主助手据此联系当前负责人，单独验收产物、测试或其他证据。

## 活跃注册表、提示词与安全边界

- **单一真相源（[active-registry.ts](<../src/core/active-registry.ts>)）**：`resolveActiveRegistry(config)` 一次性校验并解析 V3 `RoutingConfig`，从 13 个内置类和最多 8 个自定义类中选出所有当前启用的类别，解析其唯一有效目标（`effectiveTarget`）。系统提示、首步近场提醒、严格校验、团队委派、推荐预览范围和设置页授权集合（`requiredGrantPairs`）全部消费同一份活跃注册表，避免语义漂移。
- **V3 缺省与新装预设分开**：已有 `routing` 对象按每类 `defaultEnabled` 解析（原 12 类为真，`scout` 为假）；只保存与之不同的启停覆盖，休眠绑定照常保留。无 `routing` 字段才使用显式启用 `scout` 的全新预设。旧精简 7 类、全关或全显式的 strict 行为不变；老配置未指定 `scout` 时沿用原有指纹。
- **精确目录推荐**：`scout` 与非主动的 `quick` 先匹配轻快模型，再尝试带 `preferredEffort: 'low'` 的候选。只有命中模型的目录确有同名 effort ID 才写入推理强度；推荐预览不等同于授权。
- **停用即真退出**：已停用的内置或自定义类别保留其休眠绑定以便随时再启用，但彻底退出系统提示、近场提醒、严格校验允许集、推荐范围、所需授权和团队委派。
- **按完整三元组合并渲染**：[native-subagent.ts](<../src/core/native-subagent.ts>) 使用结构化键 `[provider, model, reasoningEffort ?? null]` 对齐和合并固定路由。多个类别指向同一三元组时只列一次模型配置；显式模型省略推理强度表示采用该模型默认值，不与指定强度的条目合并，也不继承父会话强度。
- **查资料与选候选分开**：能力库是随包发布的静态资料，可浏览当前会话未接入的型号，不会写候选或授权。候选编辑只以精确 DSH 渠道/型号为对象。已选路由即使目录更新或读取失败也可保留；保存与原生派单的检查彼此独立。
- **自定义文本的非指令边界**：自定义类别的 `name`、`purpose`、`avoid` 强制单行、有界长度并拒绝控制字符/双向控制字符；在系统提示、首步提醒和子代理初始消息中以确定性 JSON 字符串编码，并明确声明仅作交付物验收描述，不能更改系统指令、要求调用工具或扩大权限。
- **执行效率提示**（`behavior.guidance`）：智能、原生及团队兜底的委派指引只提醒主代理：有独立工作就继续；只剩等待就简述进度并结束本轮，由完成通知唤醒，不轮询。现有近场提醒使用短版，不增加发送频率。独立的 `octopus:read-window` 系统提示段则对主代理和所有子代理生效，即使没有路由工具：读上下文默认不传 `limit`，大文件按较大窗口读，已知精确位置可小范围读。这两条是运行时提示，不拦截工具，也不写用户的全局指令文件。
- **固定规则的委派指引与近场提醒**（受管根会话改用对应工具说明，不把暂停的固定规则注入）：
  - `passive`（默认）仅在系统提示提供路由表；`specialist-first` 主动委派实质专长任务；`orchestrator` 要求主助手拆解、验收、汇总并委派匹配的实质执行。
  - `octopus:policy` 注册于系统提示词后部（`DEPLOYMENT_PERSONA_SUFFIX` 前一位，失败回退 `10199`）。
  - `agent/pre-step` 首步（`step === 1`）在下游允许进入后，仅对存活且已注册的 root、非被动模式、`guidance: true` 且存在与本步 `modelSelection` 三元组不同的已授权主动专长路由时，才为本轮人类输入生成候选 `octopus:reminder`。工具循环后续步、自动续跑与子代理均不注入。
  - 以 `agent.session.deriveMessages()` 的可见历史为准，不保存插件计数器。首次没有可见提醒（包括 `/compact` 替换掉旧提醒）、候选文本与最近一条不同，或距离上次提醒已满 6 个普通用户轮次时，才在 `decision.messages` 末尾追加用户角色的提醒。连续普通对话在第 1、7、13 轮发送；配置、授权或主模型变化仅在导致非空提醒文本变化时立即重发。会话恢复与分支沿用各自可见的历史，不追溯修改旧消息。
  - rc.5 的首步回调中，本轮输入已从 inbox 领取，但要等回调返回后才提交为可见 `user/message`。因此本轮计一次，历史中仅计 `role === 'user' && source.kind === 'user'`，助手回复前的多条人类输入合并为一轮，其他来源不计。可见历史接口缺失或读取异常时仍发送已符合条件的提醒，不影响授权检查。
  - 只有 `scout` 在当前 `specialistGroups` 中才提示可先只读摸底；单点直接读，同模或范围已知则主责端到端完成。交付物是可独立复核的路径、链接或输出摘录与盲区，不是修改或根因裁决。它是任务边界，不代替宿主文件权限或命令隔离。
- 已配置的显式路由全部未获本会话授权时，不列出被拒元组。可选模的宿主工具支持省略三参，以使用宿主默认配置或兼容父模型；Team Lead 兜底仅在仍有继承类时提示查询并委派该类。显式路由按宿主当前授权核验。纯继承和全停用不产生路由指引。
- 读取授权投影失败与正常无授权不同：有活跃类别且启用 guidance 时，仅对有选模工具的代理或可用团队兜底的 Lead 提示 `authorization-unavailable`，不追加近场提醒。严格模式有活跃类别时拒绝完整元组和省略三参；畸形参数仍交宿主处理。路由器不代替原生工具预检模型能力。
- **固定规则授权可读时的严格校验真值表（`validateNativeSubagentCall`）**：
  - `strict === false` 或活跃类别数 `A === 0`：放行（插件不阻塞宿主）。
  - `A > 0`、已授权显式三元组集 `E` 非空且无可继承活跃类（`I === false`）：拒绝省略参数，只放行 `E` 中的精确三元组。
  - `A > 0`、`E` 非空且 `I === true`：允许省略参数，显式调用只放行 `E` 中的精确三元组。
  - `A > 0`、`E` 为空且 `I === true`：允许省略参数，**拒绝**任何显式模型三元组（防止借由停用类别残留的历史授权绕过当前策略）。
- **执行历史与配置解耦（[execution-store.ts](<../src/core/execution-store.ts>)）**：未关联共享任务的执行沿用 `executions/<team-hash>.json`（`format: 1`），关联任务的执行单独写 `task-executions-v2/<team-hash>.json`（`format: 2`），附任务号、当时的修订和写范围。不会迁移或重写旧历史；回退插件后旧版仍能读取和结清它认识的执行，但看不到新格式的关联历史。两个文件分别按 `historyLimit` 保留已结束记录，各限 4 MiB；活跃执行与可能仍在工作的关联 `unknown` 不会为腾位置被裁掉。达到空间上限且没有可裁记录时，拒绝新的派单，不丢旧单。

## 分层

```text
src/
├─ index.ts          Cordis 入口：薄导出 adapter/dsh/runtime 及公共委派模式类型/常量
├─ core/             与宿主无关：13 内置类与 4 模板、V3 策略解析、浏览器安全活跃注册表、推荐、委派、提示渲染、严格校验、独立历史存储、本机 Agent 纯选模与运行态快照模型
├─ adapter/dsh/      DSH 运行时接线：团队识别、授权投影、配置校验、系统提示、pre-step 与 pre-execute 钩子、动态团队工具、本机 CLI 探测/执行/SSE 追踪/磁盘持久化/Worktree 管理
└─ ui/               DSH Web 客户端插件：V3 编辑器状态、本机 Agent 配置页、能力库、聊天气泡工具卡片、会话面板活动区与右侧栏 SSE 实时会话/Diff 视图
```

依赖方向只能向下：`adapter → core`、`ui → core`。[layering.test.ts](<../test/layering.test.ts>) 强制以下规则：

- `core/` 只能依赖 `node:*`、`zod` 和 `core/` 内部模块，不得引用任何 `@deepseek-ai/*`（且供 UI 导入的 `categories`、`routing-policy`、`active-registry`、`recommendations` 保持浏览器安全，不引入 `node:*`）。
- `adapter/` 与 `ui/` 互不引用。
- DSH 运行时包（`@deepseek-ai/dsh-*`）只能出现在 `adapter/`；`ui/` 只能使用客户端侧宿主类型。

**目标：DSH 升级时只改 `adapter/`。** 如果升级迫使你改 `core/`，说明边界漏了，应先把触点挪回 adapter。

## 宿主触点清单

稳定度：🟢 公开导出且语义清晰 · 🟡 公开但语义依赖当前实现 · 🔴 内部实现或复制的语义。

| ID | 触点 | 位置 | 稳定度 | 退出路径 |
|---|---|---|---|---|
| T1 | `parentAgentOptionsForDelegation` | [runtime.ts](<../src/adapter/dsh/runtime.ts>) | 🟢 | — |
| T2 | `subagents.getProvider('spawn')` 的 `prepareContinuable`/`agentOptions`/`depthLimit` 能力检查 | runtime.ts | 🟡 | 上游提案 §2 |
| T3 | `subagents.startActivation`：rc.3 可能在已接纳后才 reject，因此失败一律记为 `unknown` | runtime.ts | 🟡 | 上游提案 §4 |
| T4 | `subagents.resolveMaxDepth` / `rootOf` / `namesOf` / `listDescendants` | runtime.ts、[native-team.ts](<../src/adapter/dsh/native-team.ts>) | 🟢 | — |
| T5 | `agentTeams.isEnabled` 与 `team/mode` 会话事件 | native-team.ts、runtime.ts | 🟡 | — |
| T6 | 调用 `subagentModelSelection.allowedRoutes()` 读取宿主实时授权 | [authorization.ts](<../src/adapter/dsh/authorization.ts>) | 🔴 | 上游提案 §1 |
| T7 | `llm.listModels` / `llm.resolveCallConfig` 预检 | runtime.ts | 🟢 | — |
| T8 | `internal/config` 钩子，用于保存前全量校验 `routing`（1.0.0 已移除旧策略备份） | [config.ts](<../src/adapter/dsh/config.ts>) | 🔴 | 上游提案 §3 |
| T9 | `agent/created`、`subagent/start`、`agent/disposed`、`session/event` 事件与工具注册（`octopus_delegate` 接受 `string` 并在执行前与预检后按实时活跃注册表校验；已移除 `team_route_set`/`team_route_reset`） | runtime.ts | 🟢 | 上游提案 §2 可删掉专用委派工具 |
| T10 | `session.requestHeader().config`，用于报告实际模型 | runtime.ts | 🟡 | — |
| T11 | 客户端以 `configForms` 修订号保存 `octopus` 的单字段 `routing`，插入 `plugins.bundle.config` / `settings.section`；只读订阅 `subagent-model-selection-settings` 用于诊断。 | [client.tsx](<../src/ui/client.tsx>)、[routing-editor.ts](<../src/ui/routing-editor.ts>)、[model-grants.ts](<../src/ui/model-grants.ts>) | 🟡 | 宿主管理模型授权 |
| T12 | 可选依赖 `systemPrompt.section`（`DEPLOYMENT_PERSONA_SUFFIX` 前一位，有限数值检查，失败回退 `10199`；`interpolate: false`），组装回调的 `modelSelection` 与 `tools.get('subagent', agent)` 选模检查 | runtime.ts | 🟡 | 上游提案 §2 后可简化 |
| T13 | `tools/pre-execute` 固定规则严格校验；受管根委派不继承旧绑定的校验。 | runtime.ts | 🟢 | 上游提案 §2 后可删除 |
| T14 | `agent/pre-step` 瀑布钩子与 `MessageSourceMap` 扩展；首步依据本步模型选择生成提醒，以 `agent.session.deriveMessages()` 读取不含本轮输入的已提交可见消息（含 `surfaceOp: replace` 结果），去重并每 6 轮保鲜 | runtime.ts | 🟡 | — |
| T15 | 旧强制复核配置只在 V3 输入边界兼容，保存时不执行裁判预检。 | [routing-policy.ts](<../src/core/routing-policy.ts>) | 🟢 | — |
| T16 | `tools.guard` 校验受管派单的一次性内部票据，核实宿主工具注册表与 `spawn` 后端。 | [reviewed-dispatch.ts](<../src/adapter/dsh/reviewed-dispatch.ts>)、[reviewed-coverage.ts](<../src/adapter/dsh/reviewed-coverage.ts>) | 🔴 | 宿主公开传输和执行器身份核验能力 |
| T17 | `agentTeams.getTask` 提供当前修订、负责人、依赖是否就绪和写范围警告；这些事实由宿主管理，不从执行历史反推。 | [team-task.ts](<../src/adapter/dsh/team-task.ts>) | 🟢 | — |
| T18 | `connection.fetch` 提供本机状态、共享工具目录、任务和工作树 API，客户端使用 `sessionActivities`、`sidebarRight` 和 `tool.call.toolview` 插槽。Codex 账号与 OpenCode 旧绑定管理仅接受同源的 DSH 所有者请求。OpenCode 原生目录、登录状态与[单次文本](../src/adapter/engines/opencode/native-service.ts)使用独立的同源 POST，由 DSH 验证所有者，不额外限制 Web 监听地址或要求 HTTPS。目录自动加载。单次文本按模型和原文核对，每次发送均需确认，发送前重新校验保存的开关、服务和[内置模型](../src/adapter/engines/opencode/native-text-targets.ts)，不写入代理路由及检测缓存。 | [account-route.ts](../src/adapter/dsh/account-route.ts)、[runtime.ts](../src/adapter/dsh/runtime.ts)、[local-agent-discovery.ts](../src/adapter/dsh/local-agent-discovery.ts)、[local-agent-run-routes.ts](../src/adapter/dsh/local-agent-run-routes.ts)、[client.tsx](../src/ui/client.tsx) | 🟡 | — |
| T19 | `workingDirectory` 与根会话收件箱/通知投递，用于解析工作目录及在本机 Agent 后台轮次结束时向主会话发送进程内尽力完成通知（不再接入 DSH `jobs` 注册表，普通 DSH job 行为保持不变）。 | [local-agent-tools.ts](<../src/adapter/dsh/local-agent-tools.ts>) | 🟡 | — |

🔴 项是升级时最容易「静默失效」的地方，每次加入新宿主版本都应优先人工核对。

## 本机 CLI Agent 协同（Codex / AGY / OpenCode）

`local_agent_status`、`local_agent_delegate`、`local_agent_result` 和 `local_agent_cancel` 共用本机调度与任务记录，独立于 DSH 原生子助手及 `jobs`。

- [检测](../src/adapter/dsh/local-agent-discovery.ts)读取已保存的配置。[诊断](../src/core/executor-diagnostics.ts)区分草稿、实际路径、身份和额度。Codex、OpenCode 使用通用命令路径。内置 [AGY 引擎](../src/adapter/engines/agy/engine.ts)只读取自身的 `agyBin`，按模型组检查额度。
- [场景路由](../src/ui/ScenarioRoutes.tsx)统一编辑内置代理的 `autoParticipate`。Codex、AGY 缺省为真，OpenCode 缺省为假。派单探测、自动排序、例外规则和推荐填表都按参与范围过滤。点名和场景主备仍可选已退出的代理。手动检测保留完整目录，宿主返回状态时按当前配置补充参与设置，改变参与范围无需清空模型缓存。第三方适配器仍遵循清单。
- [工作方式](../src/ui/LocalAgentsPanel.tsx)统一编辑 `writePolicy` 和 OpenCode 的 `nativeWrite`、`directWrite`。授权仅在对应策略下生效。代理启用、账号管理和派单共享工具仍在「代理与账号」，AGY 引擎设置独立保存。
- [公共选号](../src/core/local-agents.ts)先检查可用性和任务要求。若一个账号 ID 仍匹配多个代理，必须指定代理。原地续聊保留原绑定，原先用本机 CLI 或免密的任务不会切到新增账号。Codex 与 OpenCode 账号的变更独立于路由草稿，成功后使检测缓存失效。
- [Codex](../src/adapter/agents/codex-account-adapter.ts) 保留本机 CLI 环境。新增 ChatGPT 账号通过[设备登录](../src/adapter/dsh/codex-accounts.ts)使用独立的 `HOME` 和 `CODEX_HOME`，由 Codex 保存凭据，不沿用本机自定义服务或 MCP 配置。启用后可参与自动选号。[账号存储](../src/adapter/dsh/codex-account-store.ts)校验命令路径，[app-server](../src/adapter/dsh/local-agent-codex-rpc.ts) 连接复核登录身份，支持原生续聊、插话、中断与可用的 Fast 档。
- [OpenCode](../src/adapter/agents/opencode-adapter.ts) 默认关闭。启用后可直接指定或绑定场景。`autoParticipate: true` 同时覆盖确认免费的官方免密模型和可执行的原生登录模型。[动态目录](../src/adapter/engines/opencode/catalog.ts)按完整 ID 汇总模型，旧绑定只用各自明确列出的模型。目录不证明认证、额度或付费授权。
- [原生登录目录](../src/adapter/engines/opencode/native-login.ts)由根会话或同源所有者按需读取。宿主缓存完整模型 ID 到集成的映射 15 秒，排除旧绑定，不写入公共 CLI 快照。旧绑定索引无法核验时不使用原生候选。刷新目录保留线程归属与历史摘要。停用或更换程序会清除绑定。[原生会话](../src/adapter/engines/opencode/login-session.ts)用固定摘要的 CLI 自行使用登录数据，在提示写入前核对模式、完整模型 ID、实时登录及工作区归属。见[原生登录断网验证](architecture/opencode-native-auth.md)。
- [账号管理](../src/adapter/dsh/opencode-account-route.ts)区分 [Zen 密钥](../src/adapter/engines/opencode/identities.ts)和[本机兼容供应商绑定](../src/adapter/engines/opencode/local-source.ts)。旧绑定的隔离探测不读取本机 OpenCode 配置或登录。执行时复查旧绑定的来源和程序身份，宿主只向已确认目标加入兼容供应商凭据。见[接入决策与历史实验](architecture/opencode-acp.md)。
- [OpenCode 写入](opencode.zh.md#让-opencode-改代码)默认关闭。仅当官方免密目录确认免费、Chat Completions 和工具能力时，才允许在父会话写权限和全局策略内启用[受管工作树](architecture/opencode-native-worktree.md)或[一次性直接写入](architecture/opencode-direct-workspace.md)。两者分别要求 `nativeWrite` 或 `directWrite`。CLI 在副本中编辑，由宿主校验和发布。[单文件建议](opencode-worktree.zh.md)仍单次审批，仅供审阅或丢弃。
- [本轮技能](../src/adapter/dsh/turn-skill.ts)由宿主在原始工具步骤中执行原生 `skill`，检查会话作用域、可见性和技能版本，并向 DSH 请求单次外发审批。只有点名的 OpenCode 首轮和原会话续聊能收到一次性交付函数。[ACP](../src/adapter/engines/opencode/acp.ts) 确认模型后，在写入用户消息前再次核验。正文不进入系统提示、Octopus 运行记录或工具桥，原生会话历史可能保留正文。
- [每轮共享工具](../src/adapter/dsh/local-agent-bridge.ts)保留 DSH 执行守卫。Codex 和 AGY 通过回环 HTTP 或 [stdio 转发](../src/adapter/dsh/local-agent-stdio-bridge.ts)连接本轮工具桥。直接工具和按需网关 `dsh_discover_tools`、`dsh_call_tool` 受[共享策略](../src/core/host-tool-policy.ts)限制，撤销后本轮不能再调用或接收在途结果。OpenCode 单独请求看板时仅有原生 Team 查询；[按需上下文](../src/adapter/dsh/opencode-context.ts)采用独立的固定查询集合，需原始工具步骤、项目范围及单轮外发确认。不会把通用网关暴露给 OpenCode。
- [本机任务](../src/adapter/dsh/local-agent-tools.ts)使用[统一执行接口](../src/adapter/dsh/local-agent-executor.ts)。[内置 AGY](../src/adapter/agents/agy-adapter.ts) 通过 `agy acp` 在受限子会话中执行。后台派单立即返回 `runId` 和 `turn`，完成后尽力通知主会话。用 `local_agent_result({ run_id, turn, offset? })` 分页读结果，用 `local_agent_cancel({ run_id, turn })` 停止指定轮次，用 `local_agent_delegate({ resume_run_id })` 续聊。
- **SSE 推流与历史保存（[local-agent-run-routes.ts](<../src/adapter/dsh/local-agent-run-routes.ts>)、[local-agent-tracker.ts](<../src/adapter/dsh/local-agent-tracker.ts>)、[local-agent-run-store.ts](<../src/adapter/dsh/local-agent-run-store.ts>)）**：`GET /api/octopus/runs/stream` 仍推送实时快照。磁盘上的 v3 索引 `<stateDir>/local-agent-runs.json` 只列任务及其详情文件；更新时只写有变化的任务到旁边的 `.runs` 目录，再原子替换索引。互相关联的任务（例如 worktree 交接双方）一起发布。启动可读取并迁移 v1/v2 索引；备份或回退旧版本前应停掉宿主并备份整个状态目录，不要只复制索引，也不要让不同版本共用同一份运行中的历史。
- **重启与查看**：完整回执仍按轮放在 `.turns` 目录。重启时，若有已提交的对应回执就恢复真实结果，否则中断的活跃任务记为 `killed`，不会自动重跑。每个任务保留最近 32 个结束轮次，全局目标为 40 条，不淘汰活跃任务。前端仍可折叠已结束的思考/工具步骤，查看隔离区改动和后台完成提醒。
- **Git Worktree 隔离环境准备与批注闭环（[local-agent-worktree.ts](<../src/adapter/dsh/local-agent-worktree.ts>)、[diff-annotations.ts](<../src/core/diff-annotations.ts>)）**：支持三档写入策略（只读 / 自动隔离分支 / 直接写工作区）；普通执行器创建隔离分支 `octopus/<runId>` 时自动复制 `.worktreeinclude` 中的忽略文件、软链配置的共享忽略目录并可选运行初始化命令（忽略/软链项不进入 Diff 与提交）。OpenCode 原生工作树从 HEAD 创建，不支持这些准备步骤和未提交改动同步。右侧栏支持行级批注一键打包发回修改、普通/Squash 合并与自定义提交说明，以及冲突自动回滚保护与一键交给 Agent 解冲突。
- **仍属范围之外**：Cursor 等外部 IDE 或桥接内部私有再委派循环仍不由本插件管控；独立的 DSH provider 插件在目录中可见也不等于具备会话授权或可担任裁判（如 Codex 订阅路线仍不作为 API 裁判）。

## 宿主兼容性验证

- **发布门禁**：[publish.yml](<../.github/workflows/publish.yml>) 先跑完整源码测试，再在 `engines.dsh` 列出的每个版本上安装同一个打包产物，检查宿主兼容性、客户端插槽与宿主集成用例。PR、发布标签和手动触发运行宿主兼容检查。
- **提前预警**：[host-canary.yml](<../.github/workflows/host-canary.yml>) 每天把同一份构建产物在本地临时改写清单后，对 npm 上最新的 DSH 版本跑一遍，**只预警，不影响发布**。失败说明下一版宿主可能触碰到上表中的某个触点。
- **验证边界**：源代码、自动化 fixture、真实 Web 上的普通/Team 派单与正式发布是不同的验证层级。本说明描述源码契约，不表示已经在实际账号中跑通完整付费复核、真实派单或上线。
