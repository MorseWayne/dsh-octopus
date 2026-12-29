# Octopus 主会话多 Agent 协作工作台实施方案

**可行，建议在 DSH 0.4.0-rc.1 现有扩展机制内分阶段落地。** 默认在输入框上方放一行摘要，展开后切换任务，右侧只看选中任务。用户把总览移至侧栏后，底部让出空间。中间保留主助手对话，用有来源的消息说明过程。不要求修改 DSH、Claude Style 或执行器协议。

**2026-12-29 进度**　已接入第 0 至 4 批，第 5 批提供本地验收脚本。本地体验包未发布到插件市场。工作树与交付从展开栏切换。宿主默认先显示环境，协作区随后显示，用户已有排序优先。详情按需读取改动摘要、本轮命令和报告依据。消息节点与工具卡按宿主事件顺序展示，正式问题出现时由原生问题卡接管。第 5 批的复测步骤见[宿主兼容性验证](../ARCHITECTURE.md#宿主兼容性验证)。离线测试使用本地样例和执行器替身，不能据此推断真实模型质量或账号可用性。

2026-12-28 在隔离 Web 实例验证了扩展能力。依据为已确认的 PC 组合原型、[产品定位](../../PRODUCT.md)、[架构基线](../architecture/dsh-octopus.md)、[分层决策](../architecture/platform-evolution-adr.md)和[会话归属决策](../architecture/session-binding-adr.md)。

## 1. 先定范围和验收口径

| 场景 | 交付目标 | 与效果图的差异 |
|---|---|---|
| 日常对话 | 无当前任务、本轮结果和待处理交付时整栏消失。有任务时摘要只占一行，展示任务数和最需关注的状态 | 统计当前会话的任务，两个 Codex 算两项。模型名称和图标不充当身份 |
| 展开与选择 | 列表每项给出执行者、任务名、权限、当前状态和耗时。点行查看相应详情，保留输入、对话阅读位置和选中行 | 展开后去掉重复计数。执行中可更新行，不因每条日志重排 |
| 右侧详情 | 代码任务看改动，测试任务看实际命令和输出，调研任务看结论与来源 | 同一详情组件按证据展示。没有逐例测试事件时不画实时通过列表 |
| 右侧总览 | 移动同一份任务列表，底部移除清单。收起分区、关闭面板或空间不足后可从底部继续 | 宿主决定环境分区位置、可用宽度、标题、停靠和浮层，无法保证与原型像素一致 |
| 聊天记录 | 派单、询问、结果、停滞按宿主事件顺序展示，显示执行者、任务名、轮次与短摘要 | 现有宿主按调用和事件分配节点。首版采用视觉连续的独立行，不把不相邻调用拼成一个可折叠大组 |
| 等待决定 | 内部问题标“等总控回复”。总控真正询问用户时，交给 DSH 原生问题卡，关闭后恢复原布局 | 不要求原生卡与效果图的按钮、位置完全相同，不复制确认和授权通道 |
| 验收 | 保留查看差异、批注、续改、组合验证、手动合入和恢复入口 | 详情只展示证据与入口，沿用原有事务和二次确认。未决问题不得直接进入新合入预检 |

V1 不增加群聊、自由互问、任务依赖、自动合并、全局进度百分比、独立消息存储或新工作台路由。主会话和调度中心按执行器 ID 使用[统一图标](../../src/ui/design/AgentIcon.tsx)，图标来源见[许可说明](../agent-icon-license.md)。摘要合并同一执行器的任务数，展开后仍按 runId 分行。未知执行器保留名称和通用图标。

## 2. 可行性验证

### 基线

- 本机 DSH 和默认 Web 套件为 `0.4.0-rc.1`。本机 Web profile 安装的 Octopus 包为 `3.10.0`，本次开发基线为 `3.11.0`、提交 `a1f7abbc`。安装包版本不证明运行中的页面已使用仓库代码。
- 以本机的 Claude Style `0.24.0`、中文、深色 14px、平铺过程行、环形运行提示和主题问题卡进行隔离验证，也测试了不加载 Claude Style 的组合。所有布局应继承 [DSH 语义变量](../../src/ui/design/styles.ts#L1)，不读取主题私有属性。
- 对比仓库 `v3.10.0..a1f7abbc`，3.11 增加精简列表 `omitEvents=1`、隐藏页时钟控制和转录存储变化。以 3.11 的共享订阅为基础，不维护两套 UI 数据通道。参见 [升级说明](../../CHANGELOG.md#L7)。

### 已实测的宿主行为

临时 profile 只加载默认 Web 套件、探针插件及可选主题。探针通过注册正式插槽、活动源、右栏标签和 Chat 事件定义工作。Chrome 用于点击、调整视口和读回结果。与前期在页面叠加效果图的做法分开验证。本表记录宿主能承载什么，未运行真实模型，也未验证最终插件集成。

| 检查 | 观测 | 对设计的影响 |
|---|---|---|
| 同一会话的 Dock 与面板 | 两个插槽都获得相同 sessionId。原生组合另用 `sessions.binding` 核对了对象同一性。底部切换样例值，右侧同步变化 | 可以按会话实例共享选择，不复制任务快照 |
| 分区与活动源同 ID | 主题和原生组合下，只有 1 个自定义分区，未出现默认活动行。收起宿主面板后，运行中条数仍为 1 | 保留会话岛，避免同一个 Agent 同时出现两份列表。需要精确版本回归 |
| 停靠、分区折叠和浮层 | 在测试布局中，1440×900 和 1366×800 可停靠。1440 下内容宽 274px。折叠分区后组件没有卸载，内容尺寸变为 0。1200 和 1024 宽时分区卸载，点宿主开关后 1024 下浮层内容宽 252px，dismissOverlay 可关闭 | 不能只监听 mount。不能按屏幕宽度猜测面板状态，需响应分区自身布局 |
| 临时右栏标签 | 以同一 key 连续打开 A、B，两次 tabId 相同，参数从 A 更新至 B，标签始终只有一份。关闭后标签消失 | 不必为每个任务分裂一个新窗格。右栏打开会挤压正文，可能令会话面板退出停靠 |
| 回传消息 | 两条普通追加消息分别渲染 question、result。带 next-turn 收件箱领取记录的 stall 也能显示自定义行。其他来源和不可解析的对照消息仍各显示一次宿主“收到执行请求” | 可以单独接管 Octopus 的合法回传，不必替换全局通知组件或改变消息发送方式 |

**两处边界。** 右侧会话面板和独立右侧栏是两个不同的宿主表面。另一个边界是，能渲染一条消息不代表能改写宿主的消息排序、折叠规则、跨轮归组和自动唤醒。

### 官方扩展点及落点

下列 `ui-*` 均指当前 DSH Web 包中的 `@deepseek-ai/dsh-client-ui-*`。已核对安装包 `src/client` 和 README。上游 tag `dsh-v0.4.0-rc.1` 指向 `a27af8b2`，升级时重新验证。

| 用途 | 宿主依据 | Octopus 落点 |
|---|---|---|
| 输入区 | [ConversationContent.tsx](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/client/ui-conversation/src/client/skeleton/ConversationContent.tsx#L177) 在输入条之前挂载 session 级 `conversation.input.dock`。无 session 或 input 时无该区域 | 延用 [client.tsx](../../src/ui/client.tsx#L379) 的 `local-agent-worktrees`、order 25，不再注册第二个 Dock |
| 会话面板 | [section 注册](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/client/ui-session-panel/src/client/index.ts#L122)、[同名分区规则](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/client/ui-session-panel/src/client/sections.ts#L26)、[正文隐藏](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/client/ui-session-panel/src/client/SessionPanel.tsx#L302) | 复用 [现有分区、图标和活动源](../../src/ui/client.tsx#L356)，为 `local-agents` 注册同名自定义 section，保留 `local-agent-review` 的交付职责 |
| 完整会话与临时详情 | [右栏控制器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/client/ui-sidebar-right/src/client/service.ts#L230)、[标签可见性](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/client/ui-sidebar-right/src/client/contract/slots.ts#L169) | 临时详情复用 `openContent`，完整会话与 Diff 仍走 [local-agent 资源标签](../../src/ui/client.tsx#L429) |
| 工具调用 | [ToolCallTree](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/client/ui-tool/src/client/tool/ToolCallTree.tsx#L30) 每次按工具名调度，宿主提供 `useDisclosure` | 复用 [5 个 toolview](../../src/ui/client.tsx#L383) 和 [现有工具卡](../../src/ui/LocalAgentToolViews.tsx#L407) |
| 异步通知 | [ConversationMatchResult](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/client/ui-conversation/src/client/contract/conversation.ts#L9)、[排他分发](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/client/ui-conversation/src/client/conversation/assembler.ts#L588)、[原生回答节点示范](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/client/ui-user-questions/src/client/question-reply.ts#L259) | 为 `octopus-local-result` 注册一个 Chat 定义和一个独有渲染键，不占用系统 `context` 或 `turn-trigger` |
| 用户提问 | [原生问题卡](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/client/ui-user-questions/src/client/index.ts#L421) 通过 `conversation.composer` 链接管输入区。宿主按会话维护 pending interaction | 仅响应原生问答生命周期。禁止把 worker 的 options 直接当成人工审批 |

## 3. 布局和交互

### 3.1 共用状态与身份

每个打开的会话实例拥有一个短期界面状态。用客户端插件 `apply` 生命周期内的 `WeakMap<SessionBinding, ...>` 配合 session 插槽 `inject(sessionId)` 取得 `ctx.sessions.binding(sessionId)`。绑定不存在时保持只读摘要，不回退到全局任务。界面状态封装在 `src/ui/store`，React 订阅放在组件层，参照 [现有交付预览](../../src/ui/store/delivery-preview.ts)。宿主支持共享 store handle，但当前工程没有直接安装 `@deepseek-ai/dsh-client-store`。V1 通过已验证的官方绑定、插件内订阅和 React 的 useSyncExternalStore 完成联动，不为选择状态额外打包运行时。若宿主提供可直接使用的共享 handle，再替换这层订阅。不向所有宿主组件注入全局属性。

| 数据 | 身份与来源 | 生命周期 |
|---|---|---|
| 会话 | 宿主 SessionBinding 是当前浏览器实例边界，外部使用 sessionId。权威归属仍由服务端 [session-binding](../../src/adapter/dsh/session-binding.ts) 判断 | 同 ID 重建、换主机、绑定失效后不得继承选择和数据 |
| 任务 | `runId` 唯一定位一条 run，按当前会话过滤。同一 Agent 可有多条 run | 续跑沿用 runId，交接产生新 runId。不得用模型、标题、分支、数组位置猜测关系 |
| 轮次与事件 | `runId + turn` 定位结果。事件用 message.id 及宿主节点 key，工具用 callId。一个轮次可有多条停滞消息和一个终态 | 旧卡固定原轮次。任务详情可跟随新轮，必须标明轮次变化并清空旧操作上下文 |
| 工作树 | 以当前 run 的受管树、directoryIdentity、基线与实际所有者为准 | 转交后旧任务不能继续显示新所有者的实时变化 |
| UI 意图 | 列表偏好位置、底部展开状态、可选 selectedRunId。面板是否挂载、可见、停靠、当前标签是否可见属于瞬时信号 | 默认底部折叠，无选中。刷新重置。不写 localStorage、宿主设置、会话日志或新清单 |

同一会话可在不同位置被展示。只有确认是当前主会话的交互才能打开独立右栏，调用前检查 `sidebarRight.mounted.getSnapshot()` 和绑定仍匹配。多个呈现无法区分时保留本地摘要，不跨呈现强制移动焦点。

### 3.2 单一任务列表如何切换

| 用户动作或系统事件 | 输入框上方 | 右侧 | 保护条件 |
|---|---|---|---|
| 首次有工作 | 一行摘要，提示问题、失败、运行中和待验收的数量 | 不主动打开 | 不改变原面板偏好 |
| 展开 | 每项一行，收起时才显示汇总计数 | 保持原样 | 仅展开不请求任何任务详情 |
| 选中任务 | 高亮对应行 | 显示一份选中详情 | 以 runId 选择，快速切换时旧响应不能覆盖新任务 |
| 收起底部 | 一行摘要 | 保留详情 | 不清空输入或选中项 |
| 关闭详情 | 保留展开或折叠状态 | 仅关闭插件详情 | 不关闭宿主环境、统计和其他标签 |
| 移至侧栏 | 右侧确认展示前保留底部入口，展示后撤掉列表 | 仅一份总览，选中某行恢复底部列表和右侧详情 | 不同时挂两份可操作列表。未能展示时仍可从底部访问 |
| 面板隐藏、分区折叠或变窄 | 原总览回到底部，恢复原展开偏好 | 停止不可见详情订阅 | 不自动打开浮层或弹回面板 |
| 总控向用户发起正式问题 | 让出交互区域，保留列表偏好 | 保持现有详情或总览 | 仅由宿主接收回答。完成、超时、取消后恢复 |
| 总控确认结果 | 保留本轮完成项，无未决工作时自动收起一次，可重新展开或隐藏 | 保留正在查看的详情，支持切换 | 下一条用户消息清除旧的完成项。删除、归档或归属失效立即移除，不重新列入当前工作集 |

右侧实现按以下次序选择。两个右侧容器使用同一套任务行和详情正文，不建立第二套工作状态。临时标签建议命名为 `octopus-task-inspector`，与已有 `local-agent-run` 分开。后者保留完整转录、批注和工作树操作，不能拿临时详情覆盖用户手工打开的完整标签。

1. **停靠路径**。在 `conversation.session.panel.section` 注册 `local-agents`，内部按状态显示详情或总览。宿主 [projectSections](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/client/ui-session-panel/src/client/sections.ts#L26) 对同一 ID 优先显示自定义分区，活动源仍供顶部计数。保留原来源 ID 和标题，调整已注册的 `.section.actions`，不在详情标题旁再重复全局计数。自定义后宿主不再为这些行自动绘制时间、悬停、停止和二次确认，需保留等价的可访问入口，见第 6 节。
2. **可见性确认**。宿主仅传 `presentation` 和 `dismissOverlay`，不提供操控全局固定状态的公共命令。用注册组件生命周期获知停靠或浮层。请求移入时先渲染轻量容器，使用本组件 ref 和 ResizeObserver 检查非零布局，随后切换唯一列表。分区折叠会令容器尺寸归零，退出动画期间分区可能短暂留存。按请求代次清理，避免旧卸载回调清除新选择。没有可见性证据时保留底部。不得模拟点击、改宿主私有 CSS 或读写其固定偏好。
3. **未停靠路径**。用户明确要求查看详情或把列表移至右侧时，若当前会话面板没有可用空间，使用插件初始化时注册的临时内容标签，使用 `sidebarRight.openContent`、固定 key 和 `destination: 'sidebar'`，同一会话复用。参数只传视图种类及必要的 runId 引用。以 `useTabInfo().tab.visible` 决定是否实际接管。打开前校验主会话，参数不携带转录、工作树路径或可执行动作。隐藏、关闭、全屏时只保留可到达的入口。该标签可能挤走会话面板，已由临时标签接管时不得再自动搬回，避免布局来回振荡。
4. **降级**。右栏服务缺失时复用“在调度中心打开”。若也缺工作台，保留任务状态、问题和现有工具卡。停靠区可用时优先留在原框架。若宿主升级改变同 ID 规则，则恢复原生活动分区，禁用自定义同名区，仅保留底部摘要及独立详情入口。

右侧总览以自定义分区和临时标签中的一个作为显示端。切换规则为“可见的临时标签优先，其次为已确认可见的自定义分区，最后为底部”。只有用户主动选择总览且对应区域已可见，才把列表移出底部。详情模式下底部始终保留选择入口。没有选中、未请求总览且底部可用时自定义正文返回 null，让宿主隐藏空标题。手动打开浮层时允许显示总览，浮层卸载即恢复底部。不要把隐藏在折叠分区内的详情当作可见。若用户打开的是原有完整会话或 Diff 标签，不强制替换其内容。

## 4. 主会话消息流

### 4.1 两种显示来源

**调用行**沿用 `tool.call.toolview`。派单卡展示执行者、任务、权限、轮次和派单结果。执行中只订阅匹配的一条摘要。结果卡折叠时优先显示人能辨认的任务名和结论，内部编号、模型、分页参数和完整输出进入详情。批量返回只在本次结果内归组，按每项主要状态计数。失去同轮证据的旧卡显示“第 N 轮已结束”或“已派发，状态未同步”，不借用本轮的成功色或操作按钮。

**回传行**使用 `uiConversation.events.register` 和独立的 `conversation.chat.node` 键。上一版仅从 [原生触发行](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/client/ui-chat/src/client/chat/TurnTriggerNodeView.tsx#L30) 判断标题不可改。更完整的结论是，插件可以在渲染前认领本插件自己的 Chat 事件。保留原生触发行给其他来源。

| 输入事件 | 原型表达 | 内容来源及限制 |
|---|---|---|
| 本地主助手派单 | 总控委派 Codex 修复登录重试 | 以工具调用参数和回执为准。未完成选路时不宣布已指定某模型 |
| `question` | Codex 向总控提问，正文显示原问题 | 由 [turn driver](../../src/adapter/dsh/local-agent-turn-driver.ts#L437) 的 pendingQuestion 提供。不能直接变成用户操作 |
| `result` | Antigravity 回报定位结果 | 取报告摘要或已有回答预览，必要时按轮次打开原文。区分执行失败、部分交付和等待验收 |
| `stall` | OpenCode 已有一段时间没有工具输出 | 使用 [已有停滞通知](../../src/adapter/dsh/local-agent-turn-driver.ts#L382) 的 kind、silentSeconds 和可选 tool。静默不等于失败或需要停止 |
| 主助手回复或新用户输入 | 仍由 DSH 绘制原始对话 | 只有现有请求或显式来源能证明关联时才展示引用。不能从两个相邻句子推断回复关系 |

**建议事件契约**

1. 定义和渲染键统一为 `octopus-local-notice`。在客户端生命周期中成对注册和释放。先确保独立 renderer 可用，再注册 definition，卸载时反向释放。保留 `octopus-delivery`、原生问答、用户输入、系统上下文、工具记录和其他插件来源的现有行为。
2. 只匹配追加型 `user/message`、`source.kind === 'octopus-local-result'`、`form === 'notice'`、有效 message.id 和可识别的单个文本 JSON。验证类型、状态、runId 和正整数 turn，来源与正文必须匹配。解析失败、未知版本、替换或压缩事件直接不匹配。限制额外解析量，建议初始上限 64 KiB，超过则由宿主显示原消息，不截断或改写持久化内容。
3. 已验证的事件返回 `{ id: message.id, role: 'start', exclusive: true }`，目标仅为 `chat`。保留 context.key、事件 seq、原 location、时间和可见性。对照官方 question-reply，按普通输入行呈现，不把它伪装成用户开启的新 exchange。上线前分别验证繁忙时插入、空闲唤醒、续跑、混合人类输入、历史补页和重放对折叠的影响。
4. 同一消息只生成一处回传行。派单卡记录“交给谁”，回传行承载“回了什么”。已有自定义回传时，派单卡不再复制整段结果。若没有回传，例如前台同步返回，工具卡仍须能独立展示结论。显式调用结果工具是新的读取事件，不能静默删除。不同停滞通知不能仅因 runId、turn 相同而合并。
5. `exclusive` 会排除同一目标的其他定义。同一事件被两个定义排他认领会让宿主分发抛错。不能用事后 catch 保证恢复。只为自有来源启用，发布前检查默认插件和本机实际组合，发现冲突必须停用本项注册，保留工具卡与默认通知。定义已认领后 renderer 自身出错，用本地只读摘要兜底。
6. 展示层不写入新消息，不改变模型上下文，不改 `owner.followup/inject/wake`、通知频率、收件箱或工具 schema。用户打开消息不能消费总控结果。回传正文是历史展示材料，不能直接授予权限或触发动作。

原型中的整段时间线由同样式的调用行与通知行形成。宿主控制外层步骤分组、虚拟列表和折叠时机。需要一段跨多轮、跨多个调用、可整体收起且无重复的时间线时，先验证宿主分组 API 与全部历史边界。首版不接管整段 Chat，不扫描 DOM 拼接消息，不写第二份事件日志。

### 4.2 提问和用户介入

- 执行器调用 [ask_coordinator](../../src/adapter/dsh/local-agent-bridge.ts#L815) 或产生受支持的 ACP 澄清请求，保存到本次结果。主助手自己能决定时直接用已有 `resume_run_id` 续跑。此时状态为“等总控回复”，不出现用户确认按钮。
- 主助手确需人决定时走 `ask_user_question`。用户点击选项、输入自定义回答和超时均由 DSH 原生组件管理。主会话宿主的 `useSessionStatus` / pendingInteraction 用于避让占位，不以问题文本或时间猜测原生 callId 对应哪个 run。无法证实时仅显示会话级问题，不给某位 Agent 标“等你确认”。
- 保留原生问题面板的收起、继续和恢复逻辑。仅在有匹配的真实、仍可答复的原生 callId 时，才可尝试官方 `userQuestionPanels.reveal(sessionId, callId)`。不存在映射时不新增“查看选项”伪入口。审批、计划确认和问题互不代答。主题已接管原生问答外观时尊重当前主题。
- 子任务再次提问、其他窗口已回答、任务取消、工作树交接或所有者变化时，旧问题只保留历史属性。不得按旧问题重发输入，清除派生的等待态。主输入草稿不随选中任务变化，永远明确发给总控。

## 5. 数据流和组件拆分

```text
DSH 会话绑定 ── 选择和布局意图 ──────────────┐
Octopus tracker → 现有列表 HTTP / SSE → 会话索引 → 任务行与摘要 → Dock 或右侧总览
                                          └→ 只对可见选择订阅详情 → 右侧详情
DSH 工具调用 → 既有 toolview ───────────────→ 派单与显式读取记录
DSH 已入账消息 → 自有来源的 Chat 定义 ─────────→ 提问、回报、停滞
DSH pendingInteraction ───────────────────→ 官方问题或审批面板
```

### 5.1 列表和状态

用 [indexRuns 与 observeLocalAgentRunsList](../../src/ui/local-agent-runs-client.ts#L756) 读取当前会话，按 [visibleInSession 与工作集判定](../../src/core/local-agent-runs.ts#L733) 过滤。无 sessionId 直接返回空，不调用无参列表取全局数据。总控消费结果后，已结束任务退出工作集。主会话根据宿主最近一次用户输入时间保留本轮已完成任务，展开后仍可查看详情。下一次用户输入后，历史从消息或工作台“全部”查看。已有未确认发布、待恢复、历史备份由独立交付入口继续呈现，不把它们强行合并进任务数。

状态使用一个纯函数，输出主标签、语义色、宿主活动状态和允许展示的次要提示。不要把业务权限混入展示函数。摘要每个 run 只计一次，未读、队列长度和工作树属性是独立辅助信息。

| 条件，按优先级判断 | 首要文案 | 活动源 |
|---|---|---|
| 非法归属、已归档、已删除 | 隐藏实时信息，历史卡保留自己的事实 | 不上报 |
| 原任务已交接、已转回或发布待核对 | 已交接、需检查现场或合入待核实 | inactive 或确需人处理时 attention |
| selecting / running / reviewing，含正在停止 | 选路中、执行中、检查中、正在停止 | running |
| failed / killed | 执行失败或已停止，另标是否保留改动 | failed / canceled |
| 已结束且 pendingQuestion | 等总控回复。仅有明确归属的人工请求才能升级为等你处理 | waiting / attention |
| 暂停队列、策略拒绝、结果不完整 | 队列已暂停、权限受限、交付不完整 | waiting 或确需人工处理时 attention |
| 有效当前改动且满足检查前提 | 待验收，不声称已通过或已合入 | attention |
| 普通有效答复、未确认结果 | 已返回或状态未同步 | done / inactive |

数据缺失不猜测。后台仅有启动回执时不标绿色成功。宿主会话岛只统计 running 和 attention，waiting 可在活动区看到。自定义分区接管活动渲染后，要保留原生活动中的执行者、时间、状态、跳转、停止能力和键盘可达性。任务名相同则同时标执行者、轮次和可辨识的短编号。总览行不展示整段回答、思考正文或原始命令参数。

### 5.2 详情按证据裁剪

| 原型区域 | 可复用来源 | 首版限制 |
|---|---|---|
| 执行者、任务名、耗时、读写边界 | [LocalAgentRunSnapshot](../../src/core/local-agent-runs.ts#L639)、appliedPolicy、evidence、worktree、[共享时钟](../../src/ui/features/runs/visible-time.ts) | 以实际执行边界为准。不根据用户最初请求的写权限推断最终模式 |
| 代码改动 | worktree 元数据、[已有摘要接口](../../src/ui/local-agent-runs-client.ts#L416)和 [WorktreePanel 的代次保护](../../src/ui/features/runs/WorktreePanel.tsx#L123) | 仅选中、归属明确且树可检查时加载。摘要取原接口返回的 files 与增删数。标明截断、空树、读取失败和数据时点。打开详细 Diff 后按需加载单文件 |
| 测试、执行中命令 | [tool 转录条目](../../src/core/local-agent-runs.ts#L545)、status、command、exitCode、output、[报告中的 tests](../../src/core/local-turn-receipt.ts#L8) | 退出码只证明命令状态。reportedTests 是执行器自报，明确标注。“最后输出”只用确实属于本轮的时间。缺少逐例证据时只显示命令、受限摘要、退出状态或自报计数 |
| 调研结论与文件 | 详情 taskReport.summary、evidence、gaps、responsePreview、已保存轮次和既有文件打开入口 | 无结构化报告时展示原文节选。没有可靠文件坐标就只显示文本，不能虚构引用、代码片段或建议 |
| 已有会话和审阅操作 | [LocalAgentSessionView](../../src/ui/LocalAgentSessionView.tsx#L220)、[资源地址](../../src/ui/local-agent-runs-client.ts#L50)、[工作台导航](../../src/ui/octopus-navigation.ts#L74) | “查看差异”“打开任务会话”进入原有页面，保留原权限、草稿、行内批注和手动确认流程 |

不以 executor 名或自然语言分类决定模板。Codex 也可能调研，Antigravity 也可能写代码。按有无受管改动、当前工具事实和已交付材料组合内容。原始 tool 条目没有统一的 turn 字段，跨轮次只在能确定所属轮时展示为本轮证据，无法确定则使用本轮摘要。敏感路径、密钥、未脱敏工具输入不进入常驻栏。

### 5.3 改动位置

以下为拟议拆分，文件名可在实施时随现有结构收敛。

| 模块 | 具体工作 |
|---|---|
| [client.tsx](../../src/ui/client.tsx#L356) | 只做注册、注入、服务缺失降级和卸载。新增的 slot 类型限定到所用属性。接入本插件的 Chat 节点、同 ID 分区与临时侧栏标签 |
| `src/ui/store/collaboration.ts` | 纯状态转换、会话实例级订阅、当前选择与布局派生。只保留选择与呈现，不复制 runs、通知、审批和 Git 状态 |
| [octopus-labels.ts](../../src/ui/octopus-labels.ts#L20)、[LocalAgentActivitySection.tsx](../../src/ui/LocalAgentActivitySection.tsx#L156) | 一处判定主状态，统一主会话、工作台任务行和详情。活动摘要不再把失败统计成“未交付”或把提问统计成“已返回” |
| `src/ui/features/runs/CollaborationDock.tsx`、`TaskOverview.tsx`、`TaskDetail.tsx` | Dock 管布局和单行摘要。总览复用同一任务行组件。详情复用现有选择、转录、证据和 Diff 能力，不再复制完整会话编辑器 |
| [LocalAgentWorktreeDock.tsx](../../src/ui/LocalAgentWorktreeDock.tsx#L692)、[DeliveryCard.tsx](../../src/ui/DeliveryCard.tsx#L154) | 分离工作树验收内容与 Dock 外壳。独立工作树的日常动作仅在详情或已有验收入口展示。组合验证、历史、未完成发布和清理提示保留，不能因为当前筛选为空而消失 |
| [LocalAgentToolViews.tsx](../../src/ui/LocalAgentToolViews.tsx#L407)、`src/ui/features/runs/AgentNotice.tsx` | 统一任务身份与时间线风格。保留用量、错误、分页、历史保护和明确的展开操作。通知只读，缺可靠引用时不生成连线 |
| [本地化](../../src/ui/local-agents-copy.ts)、[令牌](../../src/ui/design/styles.ts) | 中英文文案、暗色和亮色、键盘、屏幕阅读器与减弱动效。样式限定在 Octopus 根节点，长文件名和命令可换行或单独滚动 |
| [本地执行适配](../../src/adapter/dsh/local-agent-tools.ts#L709)、[交接](../../src/adapter/dsh/dispatch/handoff-queue.ts#L594)、[手动合入](../../src/adapter/dsh/manual-merge.ts#L51) | 仅解决下一节已复现的行为缺口，独立提交单元，和视觉修改分开验证 |

## 6. 需要先消除的行为冲突

以下是当前版本在隔离样例中复现的行为。它们可以与纯显示工作并行开发，但对应的可执行入口发布前需要通过回归。不扩大默认写权限。

1. **提问不可丢失。** 新派与续跑保留 execution.pendingQuestion，交接首轮的结果组装遗漏了它。统一三个返回路径，接手任务的 runId 和 turn 负责保存问题。普通工作台续跑也可能记录问题却没有通知总控。核对 [通知条件](../../src/adapter/dsh/local-agent-tools.ts#L1387) 与 [driver 投递](../../src/adapter/dsh/local-agent-turn-driver.ts#L199)。有有效总控且无前台接收者的结构化问题应有且仅有一个递送路径。尊重 wakeOnResult 关闭、撤权、停止和会话关闭，不能让所有工作台结果唤醒总控。
2. **迟到操作不能启动下一轮。** 详情答复和立刻插话需携带用户看到的 expectedTurn，服务端在实际受理处复检。已有 [resume 校验](../../src/adapter/dsh/local-agent-tools.ts#L1261) 还会以该参数决定队列冲突和通知行为，先把三种语义分开。回复未决问题时暂停队列，保持原顺序，不把旧队首当作答案。过期返回 409，保留草稿并提示刷新。普通 enqueue 等路径没有同样的接口约定，不盲目补参。
3. **交接队列可清理。** 工作树转走后旧任务不可续跑，未发队列仍占当前工作集。让 [队列管理](../../src/ui/LocalAgentSessionView.tsx#L830) 独立于可续跑输入框，保留移除和清空，禁止自动转发、自动删除和重新执行。停止、清空、恢复、移除失败必须有可见反馈。实时纠偏与停止后接续分开描述，未知投递不自动重发。
4. **未答问题不能被当成可验收交付。** 目前同一个问题，有正文时 delivery=answer，单任务预检通过。无正文时为 missing，预检拒绝。两者的 [deliveryStatus](../../src/core/delivery.ts#L21) 均为 blocked。建议对新合入在 [manualMember / block reason](../../src/ui/worktree-state.ts#L32) 和 [服务端 select](../../src/adapter/dsh/manual-merge.ts#L51) 独立检查 pendingQuestion，覆盖单项、批量、预检、确认和最终发布前复核。仍允许查看和保全已有变更。不得堵住已开始事务的恢复、核实和清理。其他部分交付是否允许人工接收，沿用现有规则，不借本次改版扩大阻断。
5. **保留宿主操作保障。** 同 ID 自定义区替代了原生活动行，停止必须保持二次确认、进行中禁用、失败原因、原 runId 与轮次绑定。调用已有取消 API，拒绝时不要显示已停止。若无法保证等价行为，先退回原生活动行，不能悄悄移除停止能力。工作树发布不重试未知动作，不在切换任务时隐式合入或丢弃。

## 7. 数据成本、异常和兼容性

### 7.1 首版成本约束

- 不新增 HTTP 路由、MCP 工具、后端任务表、通知类型或持久化 UI 偏好。现有 `GET /api/octopus/runs`、`/runs/stream` 的前缀解析、同源校验、精简快照和序号恢复均走 [现有客户端](../../src/ui/local-agent-runs-client.ts#L576)。不为每个 Agent 重新拉列表或历史。
- 列表的索引由现有通道共享。设全局快照有 N 条、当前会话有 S 条，已有索引每个新快照一次 O(N)，本次新增投影按会话 O(S)。使用固定优先级分组与现有排序，不在每次时钟 tick 重算整张列表。收起时只渲染摘要。展开时滚动限制沿用 `min(42dvh, 360px)`，首版建议首屏最多 8 项，超出提供“显示更多”，所有任务仍可访问。
- 选中任务后只创建一个可见详情读者。复用 [RunDetailChannel](../../src/ui/local-agent-runs-client.ts#L1068) 和 [stream-budget](../../src/ui/stream-budget.ts#L1)。已有同一 run 的完整会话共享数据。详情挂载按 runId 区分，渲染前验证返回的 sessionId、runId、turn，避免 Hook 切换时短暂沿用旧 state。上一个请求尚未完成时取消或忽略旧结果。订阅详情前先从本会话索引确认可见性，不能凭通知里的 ID 直取。现有详情通道按 runId 共享，客户端过滤不是鉴权。服务端仍需执行现有访问控制，拒绝或授权不可确认时不展示敏感明细。标签隐藏、折叠、切会话和卸载时释放自己的订阅。
- 只有进入可见代码详情时读取对应树的 summary，切换 run、轮次、树身份、执行结束或主动刷新时重取。无改动证据时显示“尚未读取”或“暂不可用”，不能显示 0 文件。单文件 Diff 留给已有审阅器。列表不抓完整转录，通知不自动补取分页正文，未授权不读外部文件。
- 验收预算。使用同一浏览器、主题、隔离样例对比原版与新版，覆盖 1、3、10 个并发任务和 100 条历史记录。预热后 30 次切换，已有摘要时选中反馈 p95 在 100ms 内，详情网络耗时单列。连续切换 30 次，新增详情最多一份可见订阅；无人使用后原通道按既有回收期释放。显示层不额外轮询、不写持久化、不发模型请求。第 6 节修正漏报后可能恢复原本应发生的总控轮次，单独核对通知次数和用量。

### 7.2 失败处理和视觉验收

| 情况 | 行为 |
|---|---|
| 首次加载、列表空、断线 | 首次加载不闪现“已完成”。确认无任务才隐藏。断线显示最后一次有效内容和“状态未同步”，禁用基于旧快照的写操作 |
| 选中详情 404、拒绝、归属变化 | 清空旧内容和文件引用，不为失败请求循环重试。提示刷新或回所属会话 |
| 切换执行器、同名任务、旧轮卡片 | 只接受可验证的身份。历史可以读当时内容，禁止从新任务借用账号、改动和操作入口 |
| 停止请求失败或投递不确定 | 明确显示未确认，保留未发送内容。禁止自动重复执行、自动丢弃或自动合并 |
| 收起、键盘、窄屏 | Enter/Space 展开，按钮有可读名称，选中行用 aria-pressed 或等价语义。关闭后回到触发点，不能窃取主输入焦点。Esc 交给宿主，避免触发停止。窄屏优先保留任务与状态，次要信息换行 |
| Claude Style 关闭或替换 | 保留相同功能、顺序和语义色；对话、选项卡和面板跟随宿主字号和对比度。不硬编码主题截图中的绝对坐标 |

## 8. 实施顺序、验收和回退

下面是单人串行粗估，包含本阶段回归，不包含等待宿主上游发布、真实账号长任务排期和额外视觉改版。估算用于排序，不是已完成工时。

| 批次 | 预计人日 | 实施与退出条件 |
|---|---:|---|
| 0 · 固化宿主契约 | 0.5–1 | 把临时探针变成测试专用 fixture，放在产品打包范围外。锁定同 ID 去重、隐藏与卸载、单标签复用、Chat 排他与回退。失败时先禁用对应扩展 |
| 1 · 状态与行为 | 1.5–2.5 | 完成第 6 节的交接、问题递送、过期输入与合入约束，抽出共用展示判定。先跑失败反例，再跑行为回归。即使 UI 回退，安全修正仍可独立保留 |
| 2 · 底部与右侧 | 2–3 | 一行摘要、任务列表、切换选择、停靠详情、总览迁移、窄屏临时标签和工作树入口联调。任何时刻只有一个列表。可单独恢复原 Dock 与原生活动区 |
| 3 · 详情内容 | 1–1.5 | 代码、命令、报告按证据显示，核对 Diff 代次、订阅回收、空态和权限；保留完整任务入口。若详情性能不达标，保留摘要及原会话跳转 |
| 4 · 消息与问题 | 1.5–2 | 更新工具卡，接入自有回传节点及宿主问题卡避让，验证历史、折叠、长文本和两种主题。可只撤回 Chat 定义及渲染注册 |
| 5 · 联合验收 | 1–2 | 真正打包后在隔离宿主装载，跑完整矩阵、浏览器截图与性能对照，复查既有工作台、停止、队列、交付、旧记录和回退，更新用户与架构文档 |

合计 **7.5–12 人日**。建议第一轮评审在第 2 批结束，演示三个并行任务、点选切换和移至侧栏，先判断操作是否自然，再完善详情和消息。

### 对应已确认原型的验收走查

以“弱网登录重试”作为同一条演示用例。先由总控派出两条只读任务和一条可写任务，确保工作集状态成立后再截图。按下列顺序走，不用三组独立静态快照代替切换测试。

1. 保持主输入框有草稿，从默认摘要展开。选中实现任务，右侧核对工作树目录身份、分支和两个实际变更文件。
2. 不切换主会话，选中测试任务。右侧旧文件列表立即消失，命令与输出按当前证据出现。再选中调研任务，核对报告内容与原始出处。总控消费结果后验证它退出工作集且保留在本轮摘要。下一条用户消息后摘要清除，原消息仍能阅读。
3. 折叠底栏时保留详情，重新展开后移至侧栏。关闭或折叠宿主面板，确认列表回到底部。再次展开侧栏、改变窗口宽度，确认没有第二份可操作清单。
4. 子任务向总控提问时仍可检查差异，但不能误合入。先验证总控自行答复的路径，再验证正式询问用户、原生问题卡、回答后原线程续跑和最终人工验收。

### 必测矩阵

| 验收目标 | 验证方式与通过条件 |
|---|---|
| 宿主契约 | 正式包 + DSH rc.1，分别加载默认主题、Claude Style。真实注册分区与活动源，只出现一个同名分区，关闭后会话岛按 running/attention 计数，活动停止有等价确认 |
| 布局切换 | 1440×900、1366×768、1200 与 1024 宽、浏览器缩放、宽度拖动、分区折叠、浮层关闭、现有右栏已打开。无重复列表、焦点跳动、循环开合或输入丢失 |
| 选择与身份 | 两个同名 Codex、3 个执行器、账号切换、快速 A→B→A、两主会话、归档恢复、同 ID 重建、直派无父会话。旧详情和晚到结果不能出现在新选择上 |
| 消息与工具 | preparing/start/result，前台同步、后台返回、空闲唤醒、忙时注入、重复停滞、工具失败、未知来源、格式错误、分页、刷新、压缩与历史前插。相同消息只出现一次，原始模型内容与轨迹保持一致 |
| 人机问答 | 子任务问总控、总控独立解决、正式问用户、审批与问题叠加、两窗口同时回答、暂停队列、关闭和过期。最多一次有效恢复，无自动放权 |
| 交接与安全 | 含队列和未答问题转交、只读交接、交接首轮再次提问、旧工作树回收。带正文和不带正文的未决问题均拒绝新合入，历史未决事务仍可恢复 |
| 交付与展示 | 测试命令无输出、失败退出、自报计数、调研缺证据、超长文件名、组合验证过期、Diff 截断、待发布和历史备份。不能制造通过或丢失恢复入口 |
| 性能与恢复 | 断网重连、列表跳号、隐藏页、关闭标签、SharedWorker 降级、发出请求后跨轮。检查订阅数、取消率及 p95，无额外模型调用 |

### 验证命令与交付边界

使用 [仓库兼容性流程](../ARCHITECTURE.md#宿主兼容性验证) 中的隔离 DSH_HOME、DSH_INSTALL_DIR、DSH_TEST_CLI_PACKAGE、bwrap 和 Chromium。扩展 `test/octopus-phase4-workbench.test.ts` 和 `test/local-agent-tool-cards.test.ts`，保留功能断言。主会话测试验证一份列表、可达的审阅入口和旧轮次操作隔离。设置页继续使用 `test:ui`，主会话使用 `test:chat`。

```bash
export DSH_HOME="$(mktemp -d)"
export DSH_INSTALL_DIR="$(npm root -g)/@deepseek-ai/dsh"
export DSH_TEST_CLI_PACKAGE="$DSH_INSTALL_DIR/package.json"
npm run typecheck
npm run check
npm run test:ui
npm run test:chat
npm pack --ignore-scripts --pack-destination "$DSH_HOME"
export DTR_TEST_ARCHIVE="$(find "$DSH_HOME" -maxdepth 1 -name 'dsh-octopus-*.tgz' -print -quit)"
node scripts/test-main-chat.mjs --transport
node scripts/test-main-chat.mjs --transport --poll
node scripts/test-main-chat.mjs --bench
node scripts/test-host-compat.mjs 0.4.0-rc.1 "$DSH_HOME"/dsh-octopus-*.tgz
```

发布时服务端和客户端采用同一构建，刷新旧页面并检查旧客户端操作的服务端拒绝路径。无新增业务存储迁移。UI 回退使用同存储契约的基线构建，保留主会话、未读、待发、转录和未合并树。3.11 可能写入 v4 清单，不能直接换回本机 3.10 读取。确需跨版降级时执行[现有离线回退流程](../architecture/dsh-octopus.md#大任务存储与回退)，禁止覆盖原目录。

**设计阶段证据边界（2026-12-28）。** 已在同源码副本指定本机 DSH 跑过 10 组既有定向测试，共 101 项通过、0 跳过。包括 local-agent-tool-cards、worktree-ui、local-agent-working-set、octopus-phase4-workbench、delegation-context、delivery、manual-merge-ui、stream-budget、shared-stream、local-agent-turn-driver。另用临时插件验证第 2 节扩展点。尚未完成新版业务接线、真实问题卡全程、多模型协作、正式包与性能验收。完成定义为上述矩阵通过、剩余跳过项有明确说明、无主题或宿主私有补丁、无重复操作入口和跨会话读取，且回退演练通过。
