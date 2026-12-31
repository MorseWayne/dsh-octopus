# DSH Octopus 架构与实施基线

> 核心架构决策另见 [ADR-0001：统一本地执行与 OS 沙箱安全底座](execution-foundation-adr.md) 与 [ADR-0002：架构分层治理、通用 ACP 适配与前端单轨统一](platform-evolution-adr.md)。

DSH Octopus 是与 Orca 工作方式对齐的多代理开发工作台。核心是智能路由，即「1 个中央智能路由主脑 + 多条独立工作树执行触手」。默认交互是提交任务，由路由器选择执行器、账号、模型和推理档位。用户可以固定其中一项，查看选择依据，并在执行中接管任务。

## v4 工作台接口

`dsh-octopus@4.0.0` 的直接派发入口为 `POST api/octopus/runs/start`。预演入口 `POST api/octopus/routing/preview` 探测候选并返回选路解释，选路拒绝使用 HTTP 200 和 `refused: true`。预演不启动任务或创建工作树。UI 派发与工具复用同一后台运行器，运行详情通过 `api/octopus/runs/stream` 订阅。聊天命令为 `/octo status|runs|preview|doctor`。配置行 ID 为 `octopus`，AGY 账号目录继续使用。

## 产品入口与独立 UI 扩展架构

鉴于 DSH 原生设置页（单列窄表单）与聊天右侧栏（强绑定单 Session、优先向中栏让步压缩至 300px、最多分两格）难以承载复杂的多代理编排、多账号 OAuth/额度控制台与宽屏 Diff 审阅，第四阶段采用**「一主舞台 + 三轻触点」**的独立一级 UI 扩展方案（结合 `/octo` 快捷命令）：

### 1. 独立一级主舞台：`Octopus Workbench`（`sidebar.panellist` + `main` 全局槽位）
在 DSH 左侧导航栏注册一级入口 **`Octopus`**（通过 `sidebar.panellist.trailing` 实时展示运行中任务角标，折叠态展示章鱼图标角标），点击经 `ctx.layout.selectPanel('octopus')` 切换至占据 100% 主内容区宽度的独立工作台（不中断当前聊天会话，100% 共享宿主主题 Token、鉴权与目录选择器），内设三大宽屏专业视图：

| 视图 | 用户要解决的问题 | 布局、操作与凭据 |
| --- | --- | --- |
| **多 Agent 会话与变更指挥舱** | 谁在执行，为什么选它，改了什么，是否介入或合并？ | **左栏并行任务轨**（跨会话/按项目汇总 UI 直派与 `local_agent_delegate` 任务）；**中栏多 Agent 专属会话流**（常驻智能选路决策条、折叠推理与工具输出、按轮 steer / stop / 追问排队 / 带工作树跨代理 handoff）；**右栏沉浸式变更审阅台**（独立工作树相对起点的文件树、宽屏 Diff 与验证结果，手动合入为一个 squash 提交或丢弃）。 |
| **代理与多账号中心** | 当前接入了哪些执行器与账号，健康度与权限如何？ | 按 `AgentCapabilityManifest` 宽屏卡片化展示所有适配器；完整承载 AGY 多账号 OAuth 登录、企业终端认证、5h/7d 分组额度条、代理与出口围栏、Reverse MCP 工具暴露预算，以及 Codex 限额/Fast Mode 与后续第三方执行器设置。 |
| **智能路由控制台** | 路由策略与例外规则如何工作？ | 可视化管理 13+ 任务类别映射、手动主备路由规则、推理档位与例外规则；提供**选路沙盒预演（Dry-Run）**，输入类别或约束即可实时预览选路结果与排除解释。 |

### 2. 原生界面三处轻触点（克制联动、一键直达）
- **原生设置页（`settings.section`）**：不再堆砌长表单，仅渲染状态摘要卡与「打开 Octopus 配置中心」跳转按钮（直达 `ctx.layout.selectPanel('octopus')`）。
- **主对话流内卡片（`tool.call.toolview`）**：紧凑展示派单进度与路由摘要，支持一键在当前右栏速览或跳入 Octopus 主舞台全宽审阅 Diff。
- **会话顶栏与右侧栏伴侣（`conversation.session.header.actions` + `sidebar.right.pane.tab`）**：保留顶栏账号/路由状态胶囊，以及支持 Dockkit `float` 悬浮小窗的会话伴侣标签页，方便边聊边盯后台执行。

“选得合适”要求候选满足硬约束并使用实际可用目录。“说得明白”要求给出入选组合、选择模式、额度状态和排除原因。“管得住”要求用户能停止某一轮，并单独决定是否将其变更合入工作区。

## 三层职责与依赖

**第一层 · 路由核心**位于 `src/core/*.ts`。核心文件平铺，只依赖同目录模块、Node 内建模块或 Zod。`agent-adapter.ts` 定义开放 ID、能力清单、账号状态、任务约束和解释格式。`local-agents.ts` 将实时探测结果组合成以下四维候选。

| 维度 | 数据与选择规则 |
| --- | --- |
| 执行器 | `executorId` 在现有接口中名为 `agent` 或状态的 `id`。先检查启用、可用与已声明的执行能力。 |
| 账号 | `accountId` 只在适配器提供账号时写入结果。检查登录态，对当前模型查询模型组额度或账号额度。未提供额度或粒度为 `none` 时标为 `unknown`，按中性健康度参加排序。固定账号缺失、退出或在目标组耗尽时拒绝派发。 |
| 模型与档位 | `canonicalModel + effort` 及图像输入等能力声明均来自执行器实时目录，最后按执行器协议转成 CLI / ACP 参数。 |
| 任务约束 | `TaskConstraints` 表达写边界、原生续跑、严格只读、图像输入和 MCP 桥接要求。请求可分别固定执行器、账号、模型或档位。强制能力在确定性回退前筛选。 |

同一模型上的账号先按额度和偏好比较，避免多个账号重复增加模型权重。手动场景规则（含 `*` 全局兜底）、一次性指定、类别例外、执行器全局例外依次参与决策；未配置规则时回落到参与执行器实时上报的默认模型（`isDefault` 优先，其次按上报顺序），不做硬编码强弱排序。解释记录规范模型、档位、账号、额度及排除明细。

**第二层 · 任务工作台运行时**位于 `src/adapter/dsh/`。界面操作与 `local_agent_delegate` 共用运行记录、轮次、取消、队列、输出与续跑。派前检查先于建树。工作树从任务起点隔离脏工作区，保留可审查的 diff，由用户选择本地目标手动合入或丢弃。写边界决定可以改哪里，审批策略决定某项操作由谁批准，两者分别检查。每轮按授权建立 Reverse MCP 能力桥，随轮次回收。仅适配层可以引入 DSH 运行时包。UI 通过核心类型、工具结果和宿主路由读取状态，与适配层互不导入。

**第三层 · 执行器与协议**位于 `src/adapter/agents/`，共享底层位于 `src/adapter/sandbox/` 与 `src/adapter/acp/`（严格禁止反向依赖 `engines/`、`agents/`、`dsh/` 或宿主包）。向 `AgentAdapterRegistry` 注册含有 `manifest`、`probe`、`executeTurn` 的对象即可扩展。探测返回实时模型和可选账号，执行消费最终账号、模型、工作目录、写边界、取消信号及续跑上下文。内置实现包括 Codex（App Server JSON-RPC）、嵌入式 AGY 引擎（`src/adapter/engines/agy/`）与 OpenCode（语义版本 `>= 2.0.0`，走统一 OS 沙箱 + 共享 ACP 运行时，见 [OpenCode 使用说明](../opencode.zh.md)）；此外提供配置驱动的 [通用 ACP v1 适配器](../../src/adapter/agents/generic-acp-adapter.ts)，支持按需热注册任意遵循标准 ACP v1（JSON-RPC over stdio）的本机 CLI（内置 Gemini CLI / Goose / Custom ACP CLI 命令模板，暂不接入 Claude Code）。前端已统一为单一 React + TSX 架构（`src/ui/design/`、`src/ui/store/`、`src/ui/features/`），彻底废除旧双轨 `src/ui/agy/`。

### 接入下一个执行器：先做一个只能回答文本的版本

1. 实现现有的 `AgentAdapter` 并注册。`manifest` 描述能力边界，`probe` 报告本机实际可用的模型和能力，`executeTurn` 负责把本轮请求交给原生协议并取回最后答复。无需实现账号池、ACP 或 MCP 才能接普通文本单。
2. 例如，一个暂时只供点名使用的文本执行器，在清单中设置 `defaultEnabled: false`、`routingParticipation: 'explicit'`、`supportsMcpBridge: []`。启用后，点名或匹配的已保存场景才会把它列为候选；输入模型名或配置普通模型例外不会自动选择它。未声明新策略的旧适配器沿用原有默认行为。内置代理在「场景路由」共用 `autoParticipate` 设置。Codex 与 AGY 缺省参与，OpenCode 缺省退出。第三方适配器继续按清单决定参与方式。
3. 设置和探测只能决定候选，不签发工具权限。比如 `mcpBridgeVerification: 'http-handshake'` 要求 `probe` 在握手并列出工具后才报告 `verifiedMcpBridge: 'http'`。传输通了，不代表已为该适配器接好宿主工具，更不代表当前会话授权。续聊找回历史也不延长上一轮的授权。
4. 新增能力时，先用[适配器合同测试](../../test/octopus-adapter-spi.test.ts)验证路由、状态及拒绝行为，再用该执行器的真实协议验证执行结果。模拟执行器能证明注册契约可用，不能证明某个真实模型已调用工具。沙箱、凭据、原生会话恢复等实现留在各自的适配器，不按 Agent 名字在每一层重写同一个判断。

## 会话与工作树生命周期

[实施记录与验收场景](../plans/2026-12-28-octopus-worktree-session-cleanup.zh.md) · [会话归属 ADR](session-binding-adr.md)

- DSH 负责主会话与存储身份。任务工作台和会话管理使用同一预览和会话路由，按运行 ID 与轮次重验。停止、归档、删除本地历史、处理原生线程、移除目录、丢弃代码、删除遗留分支分别确认。HTTP 不接受旧客户端隐式强制清理。
- Tracker 管理运行和历史摘要。盘点按目录索引回查仍有检出的冷记录，缺损时保护现场。清单 v3 增加可选保留资源索引及未完成的原生清理凭据。删除记录和记录剩余资源共用清单的原子替换。保留索引只用于发现和阻止到期回收，不授予写权限。原生清理在本地提交后执行，失败不会重新创建任务。重启只展示待处理项，重试重新核对原绑定、账号、存储和共享关系。
- Git 是分支、提交、工作树登记与占用的权威来源。GET 盘点不持久化交付结论。显式对账才更新任务。目录令牌包含所有者、轮次、检出身份和内容快照，释放与丢弃分开校验。遗留分支令牌绑定公共 Git 目录、源与目标提交和运行身份。服务器重新发现实际目标，使用原会话写范围、仓库锁、Git 引用事务与既有隔离区日志，拒绝过期选择。
- Octopus 管理的工作树统一按 `routing.localAgents.worktreeAutoCleanDays` 保留，默认 7 天，0 关闭自动回收。无改动的工作树从任务结束时起算，已合入的从合入成功时起算，无关联任务的空工作树按目录修改时间起算。启动时或新建工作树后异步检查到期项，每天最多一次。启动恢复独立执行，临时验证目录单独处理。
- 自动回收须在锁内复核归属、占用、Git 状态及分支安全，已合入项还须验证合入凭据和实际目标。运行中、排队、占用、显式保留、恢复中、归属或状态无法核实、有未合入改动或合入后新增改动的工作树均跳过。自动回收不调用强制删除或丢弃。未来宿主支持外部检出与独立回收授权后，可先替换 Git 适配层，保留执行器交付与用户确认语义。

### 历史子会话强制删除

同一会话路由接受 `previewForceDelete` 和 `confirmForceDelete`。每项以 `runId + turn` 指定，确认时还需带回该项令牌。两步均显式指定 `keep` 或 `discard`。服务端只处理因 active 工作树受保护、已结束且无其他待办的任务。普通记录、已归档记录、已有合并事务或恢复凭据、非 active 的残留分支及无法核实的检出均跳过。此流程不停止任务，不清队列，不清理原生线程。普通删除和清理已完成的规则保持独立。

- 在会话、仓库和公共 Git 目录的写锁内读取热记录或回读冷分片。通过 DSH 的原主会话绑定及当前写范围同时核验仓库根目录和 Git 公共目录，包括 linked worktree 的外置公共目录。逐项复查其他所有者、读者和 Git 占用，包括待继续的单次 revert。确认令牌由进程内密钥签发，十分钟过期，绑定模式、任务版本、目录、索引和分支状态。
- `keep` 核对文件元数据，包含忽略和临时文件，无需读取文件内容或计算提交数。大文件、已不存在的历史分支或已由 Git 完整移除的检出可以保留模式处理。目录身份不明、仍有异常登记、存在隔离恢复凭据或元数据盘点不完整时拒绝。记录删除与 `retained` 索引写入共用一次清单替换。保留的资源继续占用磁盘并由 Git 管理，无法再通过原任务续跑或验收。
- `discard` 预检目录内容和索引，按 Git 状态统计改动文件（含未跟踪及忽略文件），按本地基线分支不可达的源提交统计未合并提交数。执行时复用目录锁和 Git 引用事务，预留源和目标引用后将检出移到隔离区，按原快照复验两次，再删除目录、提交分支删除，最后删除本地记录。破坏性操作开始前，只有授权和目录身份仍有效、原位置空闲时才能移回原处。
- Git 和本地清单无法跨存储原子提交。批量逐项提交，部分失败保留记录和 `.manual-cleanup-*/cleanup.json` 恢复依据，禁止自动降档或重放。结果 `forceItems` 中 `partial` 的删除字段为 `true` 表示已确认删除，`false` 表示未删除，缺失表示完整性或结果无法确认。后台对账、普通删除、清理已完成和历史淘汰均检查恢复依据。仅复用工作树根目录未变化时的隔离目录名称，实际日志和移走的目录身份每次重新核实。
- 最终复验逐个监听隔离区内的真实目录，不跟随符号链接。Linux 目录监听覆盖分批复查期间通过原有文件描述符发生的写入。监听只持续到发起 Git 删除，最多 4096 个目录、20 秒。发生变化、监听失败、提前关闭或超限时停止删除并尝试安全移回。文件系统事件和 Git 删除无法组成原子操作，宿主写锁也不能阻止外部进程写入。

## 标识符与零中断兼容契约

| 标识或资源 | 切换与兼容要求 |
| --- | --- |
| 产品与包 | 显示名 DSH Octopus，发布包 `dsh-octopus`，宿主配置 ID 为 `octopus`。 |
| 命令 | 主入口为 `/octo`，内置 AGY 保留 `/agy-acp`、`/agy-acp status`、`/agy-acp doctor`。 |
| 主 LLM 提供方 | 保留 `antigravity-acp`。委派执行器仍叫 `agy`，可以与主提供方独立选择，共用引擎和账号库。 |
| 工作台存储 | 运行、轮次及工作树引用默认保存在 `~/.dsh/storages/octopus/`，旧目录为 `~/.dsh/storages/team-router/`。 |
| OAuth 账号 | 内置 AGY 默认使用 `~/.dsh/storages/octopus/agy-acp/`，旧目录为 `~/.dsh/agy-acp/`。 |
| 目录迁移 | 使用默认工作台目录时，Octopus 在启动时尝试一次性迁移旧工作台数据。若内置 AGY 也使用默认目录，引擎启动前会尝试迁移旧账号库。仅在旧目录符合条件且对应目标不存在时迁移，不合并已有目录。设置了 `DSH_HOME` 时，以其代替 `~/.dsh`。 |
| 共装保护 | 注册 provider、命令或打开账号库写入前检测独立 AGY 插件。若已有所有者，内置引擎停止接管并报告冲突来源。 |
| 配置与扩展 | 内置 ID 顺序保持 `codex`、`agy`。仅配置内置项时保持解析结构与指纹；新增执行器键按稳定顺序纳入指纹。 |

## 阶段与验收门

1. **可扩展 SPI 与四维路由**。内置执行器和第三方实现共用注册表。合同测试用无额度 Claude 适配器与分组额度双账号适配器覆盖工具 schema、状态、自动排名、硬约束排除、固定账号拒绝、前后台执行和续跑元数据。既有配置、指纹、分层、回归测试及构建仍须通过。
2. **内置 AGY 引擎**。迁入独立插件的 provider、命令、OAuth、账号与额度管理和会话执行。验证主提供方与委派入口选中同一账号，旧账号无需重新登录，独立插件共装可诊断，重复注册与并发写入受到保护。
3. **多轮委派、工作树约束与真实账号验证**。以真实 AGY 账号核对模型组额度、固定账号和原生会话续跑；验证多轮期间工作树内可写、越界写入被拒绝、审批策略独立生效，并记录会话与变更证据。
   ACP checks explicit tool targets against the worktree alone. In `auto`, approved repository scripts such as `npm test` are trusted within the OS sandbox. Linux `bwrap` confines the AGY process tree, including subprocesses. The only writable host directories are the worktree and the isolated account’s pre-created runtime state directories (`brain`, `conversations`, `daemon`, `log`, `cache`, `mcp`, `implicit`, and `annotations` under `<accountHome>/.gemini/antigravity-cli/`, plus `<accountHome>/.gemini/config`). The parent checkout, OAuth token, `installation_id`, `updater/`, and all other host paths stay kernel-read-only. Each delegated AGY process gets a private `bin/` tmpfs for shell helpers such as `agentapi`. If the host has no `bin/`, Octopus creates the mountpoint inside a temporary view of the CLI store and remounts the parent read-only. Closing the sandbox discards the helper without creating or modifying the host’s `bin/`.
4. **独立全宽工作台 UI 扩展与品牌切换**。基于 `sidebar.panellist` + `main` 全局主槽位交付独立 `Octopus Workbench`（多 Agent 会话与变更指挥舱、代理与多账号中心、智能路由控制台），并将原生设置页瘦身为跳转摘要卡、保留聊天流与可浮窗右栏轻触点；以“派发任务 → 理解路由 → 跟进执行 → 宽屏审阅并手动合入或丢弃变更”验收主路径，验证旧命令与存储兼容后切换 `dsh-octopus` 包名及 `/octo` 入口。

## 流式交付与资源预算

### 上下文和执行器边界

- 父会话仍以 DSH 的 `deriveMessages()` 为准。先定位真实用户请求和最近消息，再对候选逐条按原有规则脱敏，清洗为空则继续回填。保持原有顺序，最多 12 条。压缩检查点单独标明来源。
- 每次同步绑定一个上游任务只获取一次已核验的分片。未点名轮次时从保留索引选择最近完成轮次，点名轮次严格匹配。已过期、交付不明或没有正文的结果不能用较早轮次冒充。索引只用于定位，读取结果仍要核验归属、状态和轮次。
- 已授权只读挂载的 Brief 与上游报告预览分别至多 3,072 B 和 1,536 B。先保障必需字段及完整的未挂载资料，再为可放入的父摘要留位，最后分配预览和目录。20,480 B 是附加块上限，不能作为模型账单。完成时停止生成私有长期 Markdown 副本，保留旧文件、权威结果、本轮定版材料及独立只读视图。
- 原线程续改预先检查材料、策略和重放资格。Codex、AGY 仅在明确允许替换原线程时收集可选差异和历史进度。被取消、已发送但未经确认、原线程专用的输入都不得换线程重发。通用 ACP 的原生续改只走协议支持的加载或恢复。
- 参考 [Orca 对 Neon 的适配](https://github.com/stablyai/orca/pull/86263)。仅当实际启动环境确认未设置 `AGY_CLI_AUTO_COMPACT_OVERRIDE`、模型精确匹配 Neon 或已识别的档位且窗口为 1,048,576 时，展示估算的 512,000 Token 阈值。保留原始容量，其他执行器、计费、路由和宿主压缩策略不变。若 ACP 将来上报有效阈值，应以其为准并移除此估算。

### 列表、工作树和并发

- HTTP 和 SSE 列表使用 `omitEvents=1` 取精简快照，事件数组为空。旧请求和详情保留原行为。推送帧按投影和会话范围隔离，SharedWorker 保留快照回放和补丁序号检查。前端按稳定消息键传递回调，计时器按频率共享并在页面隐藏时暂停。
- 只补取已结束轮次被截断的最后一条消息。优先最近两轮，其余进入视口附近或显式点击后读取。读者按任务和轮次共享请求，最后一位离开才取消。共享缓存上限 64 项，另按 UTF-16 每个码元两字节估算，最多 8 MiB。已挂载视图的本地副本独立释放。
- 会话页的 `scope=sizes` 只计算已登记目录容量。统计摘要跳过清理凭据和残留分支，最多复用 15 秒，等候超过 750 ms 则显示暂缺。工作树页的 `scope=trees` 不枚举残留分支，打开分支页、按任务定位或显式对账时可取得完整盘点。后台协调保留活动工作树的原有核验，额外的孤立目录回收仅处理可能到期的候选。所有修改仍要在目标锁内重新核查身份、权限和证据。
- 每个路由实例的 `localAgentExecution.maxConcurrentTotal` 默认为 0，保持现有配置行为。正数同时限制各会话和独立清理审查。容量不足时在准入点拒绝，不排入隐藏队列、不终止其他任务。取消请求发出后，直到执行与清理完成才释放名额。多进程和多个插件实例不共享此上限。

### 大任务存储与回退

运行清单是唯一发布点。v1、v2 和 v3 仍可读。当稳定展示行的正文累计达到 65,536 个 UTF-16 码元时，存储器把消息、思考和工具行移入独立的不可变 JSON 块，并用 v4 清单同时发布任务分片和块引用。运行中的末行、用户输入、图片引用、撤回标志、交付与 Git 事务记录保留在任务分片中。旧块内容或顺序变化时重新生成，尾部未达阈值时复用原块。新块写入失败或异步写被同步事务替代时，只清理本次暂存文件。

任务结束后可释放已发布块的内存。重启读取列表和会话元数据时不展开已结束的展示块。查看详情、续改或恢复中断任务时再按原顺序组装，核验文件类型、归属、权限、身份与行位置。块缺失时保留清单引用并将盘点标为不完整。模型的完整结果仍由原轮次文件管理，展示块没有授权作用。

旧版本不能直接读取 v4。回退前停止写入，备份完整状态目录。在 3.12.0 插件安装目录或源码根目录对另一份停用副本执行以下命令。参数必须指向含 `local-agent-runs.json` 及其配套目录的副本。

```bash
node scripts/inline-transcripts.mjs --offline-copy /path/to/copied-state
```

转换通过同一存储事务把展示块重新内联并发布 v3 清单。转换前确保有足够空间容纳新旧两套分片。转换失败时保留原始状态，检查不可读的记录。转换后核对历史轮次、所有权、未合并工作树与待清理凭据。若旧版本不认识其他新功能的元数据，应继续使用兼容版本。不要在运行中的状态目录上操作。

离线基准可从源码根目录运行 `node --expose-gc scripts/bench-context-stream.mjs` 和 `node scripts/bench-run-persistence.mjs`。前者测父消息选择、挂载预览、不同订阅的编码字节、热记录重开和冷轮次选择。后者测显式同步刷新交给文件写入器的逻辑字节。二者都不包含真实模型耗时、网络压缩或操作系统物理写入。
