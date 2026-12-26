# DSH Octopus 优化改造方案 · 宿主复用与会话一致性

2026-12-26 · 待评审 · 目标宿主 DSH 0.4.0-alpha.2 · 适用于当前 3.8.4 开发工作树

**建议在发布前解决会话归属和停止期间的准入，再清理重复实现。** 统计优化、Jobs 试验和功能增强分别验收。即使全部现有回归测试通过，§2 的反例仍须单独解决。

本文承接[上一轮 alpha.2 适配方案](2026-12-26-gitnexus-plan-dsh-alpha-two-compatibility.md)。上一轮已完成版本切换、活动申报、按会话取消、根句柄释放、桥接撤权与合并前检查。本次只规划剩余改造，保留上一轮文档作为历史依据。本文与过去讨论冲突时，以本次复核结论为准。

| 阅读目的 | 建议先看 |
|---|---|
| 决定能否发布 | §2 反例、§9 迁移、§11 验收、§13 完成定义 |
| 评审官方能力复用 | §3 复用矩阵、§4 决策、§8 实验 |
| 开始实施 | §5 调用链、§6 改造、§7 清理、§10 分批交付 |

## 1. 目标与问题定义

沿用[项目规则](../../AGENTS.md)、[产品定位](../../PRODUCT.md)、[架构基线](../architecture/dsh-octopus.md)、[执行与沙箱 ADR](../architecture/execution-foundation-adr.md)及[平台演进 ADR](../architecture/platform-evolution-adr.md)。用户从聊天派单，在工作台验收。Octopus 负责跨执行器调度、交接证据、原生线程和 Git 交付，通用会话基础设施交给 DSH。

**贯穿场景。** 会话 A 派出代码审查，执行中用户要求删除 A。另一个插件还在释放句柄，此时工作台又提交续聊。之后同一个会话 ID 被重新使用，或者用户切换了存储目录。旧任务、未合并改动和已确认回执仍需保留，新会话只能依据自己的身份和授权发起操作。

整个方案遵守以下五条不变量。

1. 单凭 sessionId、目录相同、线程仍存在或历史成功，不获得执行、读取私有资料或发布权限。
2. 停止使当前操作永久失效。迟到的发现结果、队列、纠偏、桥接、合并回调不得自行重启。
3. 只释放自己持有的资源。停止、归档、确认删除、清理 Worktree 是独立操作。
4. 列表可展示、历史可查、原线程可续、可重建上下文、可合并分别判定。服务缺失时保留持久记录。
5. 每个事实只有一个权威来源，每次执行只有一个取消和完成通知的责任方。缓存丢失只影响速度。

## 2. 当前实现及根本原因

### 2.1 证据基线

- **本机已核验。** Git HEAD 为 `c28fbdd99bdef3cc47b8f547ab2cce53a74bd2d8`。以下分析包含尚未提交的 alpha.2 适配和新增文件，单独检出 HEAD 无法复现。上游固定到 [22f5e5ba5f](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-alpha.2)。源码锚点以当前工作树的文件和符号为准。
- **本机运行。** Linux、Node 24.23.0、npm 12.2.3。全局 CLI 由 alpha.1 升至 alpha.2，Web profile 中 `dsh-octopus` 通过 `link:` 指向本仓。配置展开含主插件、协调者预设及懒加载工具入口。临时启动当前 Web profile，通过本地登录入口只读访问首页和 `GET /api/octopus/runs`，均为 HTTP 200，后者返回 runs 数组。已停止本次启动的服务。profile 清单、锁和补丁哈希未变。
- **本次回归。** 常规类型检查通过，源码 1,214/1,214，零跳过，Chrome 离线场景 20/20。上一轮正式打包兼容检查 93/93，本轮未重新打包。上述结果验证改造前基线。未进行付费模型调用。
- **环境观察。** Web 跳过不接受 alpha.2 的 `dsh-mnemon@1.0.6`，本次查询 npm 的 latest 也是 1.0.6。Orca 管理的 `orca-agent-hooks` 未解析到 `@deepseek-ai/dsh-hooks-claude-code`。另有补丁目标缺失告警。保留版本检查和用户配置，不假定这些能力可用。单独评估依赖这些能力的场景。

### 2.2 必须固化为回归的反例

下表来自前序真实 WorkspaceRegistry、JSONL 和离线执行器的受控实验。人为复用 ID 用于验证边界，未测量线上出现频率。

| 编号 | 已复现结果 | 根因和改造目标 |
|---|---|---|
| R1 | 删除正在等待外部句柄，Octopus 已完成自身停止，另一笔派单被执行器收到，之后宿主成功删除 | `WorkspaceSessionWork.stopping` 只覆盖本插件的释放期。要使旧实例失效，不能拿本地回调结束当宿主删除结束 |
| R2 | 删除已确认，热记录 canResume=false，从同一状态目录重载 Tracker 后恢复为 true | `MutableRunRecord.ownerDeleted` 只在内存，快照又由任务阶段推导。要保留确认事实，冷读重验 |
| R3 | 同 ID、新 createdAt 的根会话在原进程发起全新任务，收到 409 | `deleted: Set<string>` 按 ID 永久阻止，误伤新实例 |
| R4 | 新 Router 换 JSONL 根，保留项目目录、会话 ID 与 Octopus 状态，旧任务进入第 2 轮，模拟执行器收到旧线程 ID | 续聊只校验当前 owner ID 等条件，缺少原始来源和会话头关联。必须在解引用旧资料和线程之前拦截 |

**关键限制。** [WorkspaceRegistry 删除流程](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/workspace/workspace/src/index.ts#L737-L764)明确删除期间不封锁准入。停止通知没有删除事务 ID、统一失败终态或完成屏障。确认删除只播报实际移除的成员，进程中断可能漏报。不能承诺插件能判断所有宿主删除事务的起止。

## 3. 官方已有能力与复用分析

先查[官方基础组合](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/bundle/base/cordis.patch.yml)和 [Web 组合](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/bundle/web-app/cordis.patch.yml)，再查当前 profile 的服务。安装包存在、配置中声明、作用域可用、当前请求有权使用，四者分别核验。

| 领域 | 优先采用的官方机制 | Octopus 必须保留的职责或限制 |
|---|---|---|
| 身份和会话读取 | [assertSessionHeadersCompatible](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/session-query/session-query/src/sources.ts)、ctx.sessions、ctx.agents、sessionQuery.observeSession | 记住原任务来自哪个存储和会话，核对 Agent 实例、原生账号和当前授权。已实测同 ID 不同创建时间抛出 SESSION_QUERY_SOURCE_CONFLICT |
| 冷读与持久化 | [SessionPersistence.stat](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/session/session-persistence/src/index.ts)、[SessionObservationReader](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/session-query/session-query/src/observation.ts) | 官方负责 live 优先、存储实例与 revision 缓存和只读租约。revision 只供缓存失效，persistenceId 可缺失，两者均不授予权限 |
| 生命周期 | [WorkspaceRegistry](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/workspace/workspace/src/index.ts)、[AgentHandle](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/core/agent/src/index.ts)、[Cordis Fiber](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/vendor/cordis/src/fiber.ts) | 消费活动、停止、归档与删除事件，仅管理插件拥有的操作、外部进程和句柄。宿主缺少删除完成屏障，保留最小的实例级保护 |
| 统计 | [sessionStats](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/session/session-stats/src/index.ts)、[sessionData.register](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/core/session-data/src/data.ts)、[投影检查点](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/session/session-projection-cache/src/index.ts) | 直接采用口径相同的宿主轮次和耗时。保留本地调用来源、账号、工具、成本和交付统计，避免同一笔调用重复计数 |
| 派生数据读取 | [getStatesFromCache](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/session/session-data-persisted/src/index.ts)、session-persistence/flush | 仅缓存有界摘要。批量通知用于提示失效，不能证明没有变化或读取授权 |
| 后台执行 | [JobRegistry](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/jobs/jobs/src/index.ts)、[活动申报和停止](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/jobs/jobs/src/archive-admission.ts)、[完成通知](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/jobs/tool-jobs/src/index.ts) | 先验证单轮接入。Run、Turn、投递证据、账号与线程、队列、纠偏、Worktree 保持独立 |
| 工具与模型 | [ToolsService.getRegistration](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/core/tools/src/index.ts)、ToolStep、AuxiliaryModel、ArraySessionData、agents.createFromData | 保留每步捕获、来源校验、MCP 撤权和 AGY 专属协议。不能把工具可见当成本轮已授权 |
| 搜索、引用、设置 | [sessionSearch](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/session-search/session-search/src/index.ts)、[引用解析](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/context/session-reference/src/index.ts)、[settingsNavigation](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/client/ui-settings-general/src/client/index.ts) | 搜索仅覆盖授权宿主内容，另保留私有任务筛选和固定版本 Brief。引用候选不构成访问许可。设置直达仍需处理未保存编辑 |

## 4. 架构设计及取舍

| 问题 | 较简单的选择 | 推荐决策、成本与退出条件 |
|---|---|---|
| 会话归属 | 只持久化 ownerDeleted | 无法解决 R1、R3、R4。复用宿主读接口与校验器，私有任务记录只补原始绑定和确认失效事实。宿主将来提供稳定跨重启实例标识时，双读验证后替换旧比较依据 |
| 停止窗口 | 等待固定时间或持有全局锁 | 外部持有者没有固定耗时。按实例撤销，仅影响目标操作。官方若提供原子准入或关联终态，优先切换并删除临时保护逻辑 |
| 历史统计 | 提高全局缓存容量或新增数据库 | 大会话占用随之增加。先使用官方缓存和有版本摘要，精确读取兜底。官方提供等价聚合后用同输入对照，删除重叠计算 |
| 后台任务 | 立即把所有任务注册成 Job | 无 controller 时可能拒绝，重复通知会唤醒主模型。达到 §6.5 的互斥条件再迁移，没有净收益就保留 Driver |
| 任务存储 | 全量迁移到 storageDomain | 当前索引、轮次提交及 Git 恢复已有专属事务。只在官方存储能满足原子性、恢复与权限要求且基准有收益时再迁移 |

**职责分配。** DSH 适配层调用宿主服务并作授权。core 只定义纯数据和能力判断。Tracker 管理运行事实，RunStore 和 TurnHistory 保存任务及交付证据。执行器通过现有 AgentAdapter SPI 管理协议与线程，ACP 和 sandbox 维持向下依赖。UI 只展示后端推导的能力及原因。优先扩展已有文件，多个入口确实共用的身份核验可提取一个同层模块。

## 5. 调用链、数据流与影响范围

以下均相对仓库根目录。改造时以符号为入口，必须覆盖工具、工作台、自动续跑三类调用。

| 路径 | 关键位置 | 最后一次有效性检查 |
|---|---|---|
| 首次派单、重放 | `src/adapter/dsh/dispatch/tool-registration.ts` 的 admittedCall → `local-agent-tools.ts` 的 startPreparedTurn → Tracker.start → launchManagedTurn | 旧 callId 查询前先核归属，发现和桥接后、记录提交前复核；执行器真正发送前检查取消信号 |
| 续聊、纠偏、转交 | startResumedTurn、prepareContinuation、afterTurnSettled → `dispatch/handoff-queue.ts` 的 applyQueueAction、commitHandoff | 排队前、锁内、异步操作返回后、消费输入或移交 Worktree 前重验。未知送达不重发 |
| 活动和取消 | `runtime.ts` → installWorkspaceLifecycle → `workspace-session-work.ts` → `local-agent-turn-driver.ts`、`local-agent-bridge.ts` 与 AGY delegation | 在首个 await 前撤销整组操作。停滞提醒、完成通知、显式交付和待纠偏回调独立检查 |
| 冷启动、旧资料 | `local-agent-run-store.ts` → `local-agent-tracker.ts` → `session-context-store.ts`、`delegation-context.ts` | 列表、详情、Brief、结果页、历史投影和图片解析共用归属结论。不能只禁用 UI 按钮 |
| 交付和写入 | `dispatch/delivery.ts`、`delivery-context.ts`、`manual-merge-policy.ts`、`manual-merge.ts`、`delivery-publication.ts` | 保留 ownerCreatedAt、目标提交、仓库及工作区身份检查；批次每个成员独立授权，在写入边界复核 |
| 统计和展示 | `runtime.ts` → `tool-usage.ts` 的 readUsage → `src/ui/ToolExposure.tsx` | 保留请求前后有效根校验、同目录筛选、子会话与继承前缀排除。异步切换后拒绝旧结果 |

## 6. 具体改造内容

### 6.1 P0 · 让任务绑定到正确的宿主会话

**写入。** 在首次派单捕获由服务端读取的不可变来源证据，随 RunStore 的私有记录一起提交，成功后才允许发送。建议在 `StoredRun` 增加可选、带版本的归属记录。同步核查 readStoredRunSnapshot、sessionSummary 和 readSession，防止冷读只返回 snapshot 时跳过校验。沿用现有索引、详情文件和轮次证据。不要在 UI 请求或模型参数中接受这些字段。转交新 Run 继承已验证的原始绑定，原线程号只在绑定与账号校验后取用。

| 证据 | 来源与用途 | 不能推导的结论 |
|---|---|---|
| 持久化来源 | 保存可用的 persistenceId，限定在当前宿主配置的存储来源内。进程内另比较 sessionPersistence.identity | 缺失不能用相同 cwd 补足；相同值不能证明当前授权 |
| 原始会话头 | 保留 id、createdAt、cwd、parentSession、isSeeded、delegationDepth 等比较所需信息，另核验 origin 与继承边界 | 历史身份一致不能继承 sandbox、工具或账号权限 |
| 运行资格 | 活跃 Agent 对象、会话对象、操作取消信号、当前访问策略，仅存内存 | 同 ID 的新对象不能使旧操作重新有效 |
| 失效事实 | 对确认删除的原绑定持久记录失效，保留任务与 Git 证据 | 只有 stop、读取失败或一次 stat 未命中时不能推断永久删除 |

**读取。** 活跃会话优先通过 ctx.agents、ctx.sessions 核验实例；冷会话优先读 stat 和 sessionQuery 的精确观察，按约定释放租约。调用公开 `assertSessionHeadersCompatible` 前先校验持久化来源和数据结构。它要求合法的 SessionHeader，实施时通过官方类型和校验构造最小合法输入，不用强制类型转换伪造缺失字段。若直接导入 `@deepseek-ai/dsh-session-query`，须显式声明对应依赖并验证链接与打包两种解析。当前清单只显式列出查询后端，不能依赖偶然提升的间接包。

**缺失与冲突。** 无持久化身份的临时会话只凭当前活实例执行，重启后保守处理。未挂载服务、存储读取错误、来源切换、身份冲突和确认删除分别给出原因。无法可靠区分的备份恢复或同头重建不得自动关联旧线程。原生线程的提供方、账号、存储模式、工具与目录授权仍逐项复核。

**资料与重放。** 将当前仅按 sessionId 选择的历史、Brief 目录、幂等回执、投影、图片及交付组纳入同一绑定检查。新资料按已核验的会话实例隔离，迁移优先利用已有目录及元数据。旧目录只读保留，不因名字相同自动导入，不把绝对路径、账号或原始会话头发到客户端。显式无主的维护任务仍走原有受限通道，不能把“找不到 owner”转换成无主任务。

### 6.2 P0 · 停止、恢复、删除和资源释放

| 观察 | 必须执行 | 何时允许下一次操作 |
|---|---|---|
| 普通归档查询 | 继续调用 waterfall 的 next，合并本插件实际活动，已完成待验收成果不计入 | 由宿主决定是否归档 |
| session-stop 批量通知 | 先捕获目标 Agent 实例并一次性使其操作失效，再取消、暂停队列、关闭桥接、清待纠偏和图片引用，等待自有写句柄 | 本地释放完成不解封原实例。其他会话可继续 |
| 已归档 | 以 archivedSessionIds 为准；处理查询和持久化之间的竞争 | 解档前事件仅用于收尾；确认已从归档集合移除且身份、权限重新通过后，允许显式新请求 |
| 删除等待或结果未知 | 拒绝旧实例的新任务、续聊、重放、交接、自动唤醒和写操作。旧对象失效信息可使用弱引用，晚到回调只处理捕获的对象 | 已知删除失败时走明确的恢复路径。宿主无失败证据时，提示重新打开由宿主重新取得所有权的会话；仅重复点击或等待固定时间不能解封 |
| session-deleted | 只处理实际确认消失的成员。用停止时捕获的绑定关联，不能在回调时仅凭 ID 关闭后来创建的新实例 | 同 ID 新会话可独立工作，不获得旧任务及旧资料。未确认成员重新核验 |
| 重启或事件丢失 | 重新核验来源和会话头，不复用旧进程的批准、负缓存或运行对象 | 证据不全时只开放有独立权限依据的历史查看和人工恢复入口 |

**实现边界。** 延续 `WorkspaceSessionWork.begin` 的操作级信号，替换按 ID 永久封禁和单靠 Promise 结束解禁的逻辑。记录被停止的对象、对应的原始绑定及正在释放的自有句柄。对无法区分的新旧通知，拒绝不确定写入，重新观察，不猜测删除目标。释放期间新建句柄晚到时，由创建方回收一次。暂停队列和收尾失败不得阻断同批其他成员的取消。不要通过轮询或延长超时模拟删除事务。

DSH 仅提供批量 ID，无法证明外部删除已经结束，也无法跨插件阻止其他调用者创建会话。本期可承诺旧实例和旧操作无法再次发起执行。若需要跨进程、跨新实例的原子排他，须由官方提供准入屏障或含事务身份的终态事件。将这一差距记录为上游需求。

**释放职责。** 合并 `dispatch/tool-registration.ts` 的卸载 effect 与 `runtime.ts → LocalAgentTools.dispose` 的重复收尾，独立安装工具的用例仍需可清理。使用同一个可重复等待的释放 Promise，避免只靠布尔标记提前返回。先拒绝新工作并撤权，再并发取消，最后排空写入、解绑监听和关闭存储。短期受控任务优先用 [fiber.signal、effect、task](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/vendor/cordis/src/fiber.ts)；长时间运行的 CLI 保留独立取消和进程树回收，禁止卸载时相互等待。验证 AGY 子句柄、MCP 及计时器归零。

### 6.3 P0 · 把恢复能力准确传给工作台

服务端在现有任务响应上增加可选的阻断原因和恢复方式，旧 `canResume` 由同一判断派生。历史记录能展示不代表允许派单。保持 `canResumeLocalAgentRun` 的纯任务判断，宿主资格只在适配层合成。订阅变化通过现有 SSE 增量更新，不在每次渲染同步打开全部历史会话。

| 状态 | 用户可见操作 |
|---|---|
| 会话和原线程均有效 | 按当前账号及权限继续原线程 |
| 线程不可用，已确认的恢复材料完整 | 明示将重建线程及可用上下文范围，沿用既有恢复和审批要求 |
| 未加载、已归档、停止中 | 提示打开原会话、解档或等待释放；无自动重放 |
| 身份冲突、确认已删除、依赖缺失或交付未确认 | 给出具体原因和可执行的下一步；禁止直接重试原线程。保留有权限的历史查看和 Worktree 人工验收 |

同步更新 `src/core/local-agent-runs.ts` 的兼容传输类型、`local-agent-run-routes.ts`、`src/ui/local-agent-runs-client.ts`、`LocalAgentSessionView.tsx` 和中英文文案。工具端和 UI 端共享拒绝原因，后端最终校验不依赖旧客户端是否识别新字段。

### 6.4 P1 · 工具统计优先使用官方投影

1. 保留 `readUsage` 的当前会话快速路径。先记录冷读数量、缓存命中、筛选及聚合成本，再选择最小改造。
2. 仅为跨会话常用汇总定义有界、纯 JSON、带 stateVersion 和 stateSchema 的状态。现有 UsageState 含 Map 和历史链表，不能原样持久化。复用已有事件解释逻辑，保存统计维度及必要计数，排除正文、工具参数、输出和凭据。
3. 先在同一授权目录中按宿主规则选取候选，活会话读取实时状态。冷会话尝试 getStatesFromCache，校验身份、版本、键元数据、错误标记和序号。若 eventCount 可用，核对末事件位置和持久化边界；若缺失、序号过期、窗口边界不精确或无法证明覆盖范围，回到 observeSession 的精确结果。不能把无数据当零值。
4. 7/30 天等滚动窗口保留原 cutoff 语义。完整时间段可用摘要，截断日、详情分页和未决调用按需精算。Fork 继承前缀不重复计数，宿主与本地事件按来源去重。继续对读取前后身份和权限进行核验。
5. 只在需要刷新已展示的摘要时消费 flush，合并 ID 并按需重算。服务卸载、存储切换、删除、漏通知及备份恢复用重新观察校正。投影缺失时精确读取，无法完成则返回 partial。不给宿主写全局调优值，不另建索引或第二个日志缓存。

### 6.5 P1 · Jobs 单轮可行性试验

**默认继续使用 Driver。** 先用一个只读、已绑定 owner 的后台轮次跑通 `Run → Turn → Job`。Job 只承载单轮运行，Run ID 和 Turn 仍是用户可见的持久标识。预检 controller、作用域、权限、输出预算和通知责任。没有 owner 的 Job 可能对任意调用者可见，不把私有委派降级成无主 Job。

- 在执行前选择唯一后端。已启动或送达结果未知时禁止换后端重发。Job 终态先写入已有 TurnHistory，由唯一责任方决定通知。
- 比较前台等待与 detach、取消、停止、通知、输出截断、协调者工具可见性、停机恢复和 Worktree 留存。Job 已申报的活动不再重复上报，禁止两个完成通知同时唤醒。
- 若控制器接入要求扩大协调者工具面、无法阻止重复唤醒、无法保持现有回执和恢复语义，或不能删除等价自维护代码，结束试验并保留 Driver。即使通过也不改变 §6.2 的宿主限制。

### 6.6 P1/P2 · 用户体验与资源优化

- 设置直达优先使用可选服务 `settingsNavigation.open({ section: "octopus" })` 打开已有分区。保留工作台内部路由、无布局环境的编辑器和离开前未保存检查。确认导航目标有效后才清理旧 DOM 回退。
- 检索前先检查 sessionSearch.capabilities，按权限使用流式搜索、分页和取消。区分宿主会话匹配与本地任务匹配，不能把原生线程与插件私有数据默认纳入宿主索引。引用候选可能跨范围，未授权前不展示敏感路径或导出快照。
- 上下文处理保留 AGY 的历史可恢复性判断、压缩替换后未结交付组重锚及工具撤权。若分析确认重复扫描显著，仅缓存已解析事实，依会话实例、事件位置与表面替换失效，审查结论每次重算。原生 Fork 仅用于适合继承宿主上下文的场景。
- 将 Tracker 中只判断有没有任务的 list().length 改为短路存在性查询。新建索引前先测耗时。若确有热点，索引随启动、淘汰、交接和删除同步维护并能由现有记录重建。

## 7. 清理与替换清单

本次开启额外的 TypeScript 未使用检查得到 **24 个文件、72 条诊断**。常规 typecheck 通过。每条诊断可能涉及一条导入语句或接口参数，不能据此推导可删除的代码行数。

| 范围 | 本次诊断 | 处理与保留条件 |
|---|---:|---|
| AGY runtime/session-pool.ts | 24 | 清理拆分后的导入、类型和参数。先检查公开签名、注册副作用和外部适配器约定 |
| UI LocalAgentSessionView、WorktreeDiffReviewer、WorktreePanel | 13 + 5 + 3 | 移除旧依赖和样式引用，验证差异审阅、批注、窄屏及未保存保护 |
| DSH local-agent-tools、dispatch/tool-registration | 3 + 3 | 核实移除 pendingForks、pendingContexts、无调用的 withWorktreeWrites 转发及失效导入，保留维护模块真实锁 |
| 其他 18 文件 | 21 | 分层审查工具策略常量、图标、配置和回调。onOpenRouting 先确定产品入口是否需要，再接通或删除。agyGuardRef 沿调用链核实 |

**历史兼容单独判断。** 正式目标固定 alpha.2。普通注册查询优先使用 getRegistration。核对测试替身和可选组合后，去掉 `local-agent-bridge.ts` 中旧的 selectRoot/getUnderlying 查询回退。对于 `reviewed-coverage.ts`、`coordinator-preset.ts` 中能证明注册来源、作用域或继承限制的探测，公开 API 无法提供同等证明时集中保留并失败收紧。AGY 临时子会话优先 createFromData，必要能力缺失时拒绝相关功能，避免无提示写入持久会话。只移除有证据过期的兼容路径；保留配置迁移、账号归属、旧记录读取、合并和异常恢复。

清理分独立提交。先用诊断差异检查禁止新增，再逐项归零；确认接口及构建兼容后启用 noUnusedLocals 和 noUnusedParameters。不能靠统一忽略、无意义读取或批量下划线改名达标。

## 8. 性能与资源成本

**前序实测。** 真实 JSONL 与 DSH 查询引擎，同一目录、每会话一轮离线任务，查询最近 7 天，9 次取中位数。下表只变更官方 preparedSessionCacheSize，未修改用户配置。

| 历史会话数 | 默认 5 | 实验 64 |
|---:|---:|---:|
| 5 | 2.98 ms | 4.25 ms |
| 6 | 11.71 ms | 5.55 ms |
| 10 | 17.19 ms | 7.75 ms |
| 50 | 78.92 ms | 24.30 ms |

50 个约 16 KiB 输入的会话，首次查询 108.81 / 109.44 ms，重复查询中位数 85.85 / 23.86 ms，GC 后堆增量约 1,380 / 2,867 KiB。容量较大有利于重复访问，首次读取没有明显改善，保留内存增加。默认容量见[官方配置](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/session-query/session-query/src/config.ts)。独立投影探针在显式 checkpoint 后可读到带版本的示例摘要，现有 octopus.toolUsage 未命中。自动检查点时序和实际摘要收益仍需实测。

**其他基线。** 本次 `node scripts/bench-run-persistence.mjs` 强制刷新，保留 1 / 40 个任务时均有 2 次逻辑写入，分别 194,164 / 197,284 B。该脚本构造大转录并主动 flush，不代表每个流式片段都写这么多。现有 Tracker 已有 750 ms 合并及分任务存储。前序 AGY 模拟 5,000 条约 800 字符消息，审查组装中位数 3.42 ms，不含模型。暂不引入新日志协议或重写 AGY 历史引擎。

**拟验收方法。** 将临时实验转为可复现基准，复用 NativeHarness，增加 5/6/10/50/200 会话、短/长输入、当前/7 天/30 天、首次/重复/一条变更、缓存缺失和重启。固定相同 Node、宿主、查询参数和样本，至少 3 轮独立进程，每轮报告首次值和预热后的 p50、p95；记录 CPU、堆/RSS、完整冷读数、字节量、启动时间、检查点写入和统计误差。授权、计数、时间窗口、分页与精确路径逐项一致。新鲜摘要命中不再打开完整日志。建议性能门槛为 50 会话重复查询中位数降低至少 30%，当前会话与首次查询无可重复的显著回退。若收益无法覆盖内存与写入成本，保留精确路径。此门槛是评审建议，尚未达成。

## 9. 安全、兼容、迁移与回滚

- **先读后写。** 保持 v1/v2/v3 及旧冷索引可读。新字段只由服务端写入，热快照、冷详情、冷摘要和历史恢复不能在保存时丢失。新版本先试读并验证，再启用写入。禁止在启动时重写全部历史。
- **旧任务。** 原始记录能够证明来源、身份及账号时才可补齐。无法证明时保留历史与未合并成果，明确显示“旧记录缺少会话依据”。只允许重新选定资料、重新授权并创建独立任务，不自动复用旧线程、旧凭据、历史授权或同名 Brief。
- **关键写入。** 发送前身份写入失败应拒绝。确认删除后立即撤销相关能力，持久化失败需告警并重试。崩溃或恢复备份后依赖重新核验。部分删除不得修改仍存活成员的归属。存储切换不得把相同 ID 的历史内容暴露给新来源。
- **授权。** 工具和工作台统一执行实际调用者检查、目录和远端 host 校验、当前沙箱及账号校验。冷合并保留已有工作目录、附加目录、权限投影和 Git 证据重读。不要把身份检查通过当成写入许可。
- **回滚。** 各提交保持可回退。统计、Jobs、设置和搜索独立关闭；统计只丢弃派生缓存。写入新格式前用脱敏夹具做旧版读写往返。若旧版会忽略失效事实或重新授权已删除任务，禁止直接用其连接新状态目录。先停止派单、保全独立记录与 Git 现场，使用具备相同拒绝能力的兼容修复版本或只读模式。回滚不得自动清理历史和 Worktree。

## 10. 分阶段实施与退出条件

| 批次 | 范围和交付 | 退出条件 |
|---|---|---|
| A1 · P0 | 将 R1–R4 收进 workspace-session-stop、run-crash-recovery，补两种存储及同 ID 夹具 | 先复现旧行为，控制组能正常续聊。以执行器收到的调用为断言 |
| A2 · P0 | 原始绑定、冷读恢复、旧数据策略、任务与资料归属、工作台能力原因 | R2–R4 和旧版往返通过，来源冲突不启动执行器、不外发历史 |
| A3 · P0 | 旧实例失效、停止竞争、队列与写入边界、可证明的恢复条件 | R1 与归档、超时、失败重试、部分删除、跨会话隔离通过 |
| B · P0 | 官方 API 对齐、链接与安装包解析、资源唯一释放 | 无重复通知、无残留句柄、工具权限与卸载回归通过 |
| C · 清理 | 随 A/B 清理涉及的模块；其余诊断分组提交并收紧检查 | 发布前本轮不新增诊断。全仓清零单独验收，不捆绑无关重构 |
| D · P1 | 统计基准、官方有界投影、精确回退与 Tracker 查询优化 | §8 对照成立，未达到收益则不启用优化 |
| E · P1 试验 | Jobs 单轮接入验证，先只读并限定真实 controller | 提交替换或保留结论，必须能说明删掉了什么重复职责 |
| F · P1/P2 | 原生导航、授权搜索与引用、按证据优化 AGY 和存储 | 每项有实际入口、回退与独立验收，逐项交付 |

A1–B 为本期发布关键路径，C 的相关清理随改动交付。D–F 独立于本次版本放行。每批记录变更文件、实测结果、未覆盖边界和回滚办法。

## 11. 测试与验收矩阵

| 编号 | 场景与测试锚点 | 通过标准 |
|---|---|---|
| T1 | R1，`test/workspace-session-stop.test.ts` 中让另一个持有者在 stop 内等可控 Promise | 在本地释放之后、外部释放之前提交 UI、工具、续聊、转交和纠偏，执行次数均为 0；另一会话可运行 |
| T2 | R2，`test/run-crash-recovery.test.ts`，删除后重建 Tracker、重启 Router、模拟漏通知 | 记录仍在，能力准确。旧队列、原生线程和投影不自动恢复；缺服务与确认删除显示不同 |
| T3 | R3/R4，先同源同 ID 新建，再换 JSONL 根保留同 cwd、ID 和插件目录 | 新实例能独立派单，不能读取旧 Brief、图片和回执，不能续用旧线程或发布旧成果；验证迟到事件 |
| T4 | 归档、解档、删除失败、超时、部分删除、重复 stop、创建中及空闲 UI 根 | 旧操作持续无效，合法恢复走新操作；句柄只释放一次，外部根不被释放，失败不吞掉 |
| T5 | `test/local-turn-policy.test.ts`、`test/local-agent-bridge-revocation.test.ts`、`test/runtime-hygiene-batch1.test.ts` | 锁内和发送前失效均不派单，旧桥接不可重新取得授权，AGY 子句柄关闭且零子会话文件 |
| T6 | `test/manual-merge-safety.test.ts`、`test/worktree-lifecycle.test.ts`、`test/delivery-state.test.ts` | 冷合并缺授权即拒绝，无主维护任务按原策略运行。用户脏改动、已提交证据、未合并目录保留 |
| T7 | `test/tool-usage.test.ts` 加缓存命中、过期、Schema 变更、Fork、跨目录、滚动边界和服务替换 | 结果与精确观察一致，缺失不伪造零值，授权变化丢弃迟到响应 |
| T8 | `test/integration.test.ts`、`test/layering.test.ts`、插件热卸载和无 controller 组合 | 加载与退出无重复订阅和写入，PTC、Team、Fork 和普通模式互不干扰 |
| T9 | 工作台状态、SSE、窄屏、设置直达、搜索取消，Jobs 试验 | 状态与后端一致，旧客户端仍可用，未保存保护有效。一个任务最多一次终态和一次应有通知 |
| T10 | 本机真实 Web link 与正式包分别检查 | 版本、链接、服务实例、路由、客户端插槽均满足契约。失败或跳过逐项说明，不用 canary 代替正式结果 |

### 本机验证约定

主验证使用当前 npm 全局 DSH 和 Web profile 的 link。正常开发无需另装一份宿主或重新 link。profile 中的链接会直接使用本仓 `lib`，先完成构建，再验证 Web 加载。当前实测用普通 Node 分别从 CLI 和仓库解析同版本的 tools、agent、session-query、Cordis 得到不同路径。路径差异不等于运行时加载失败，运行时要核验实际服务、工具来源与注册身份。不能将默认 Node 解析结果当作同一实例证明。

以下为**实施后**的标准命令，根目录运行。当前全局安装路径适用于本机 npm 方式。

```bash
set -eu
export DSH_INSTALL_DIR="$(npm root -g)/@deepseek-ai/dsh"
export DSH_TEST_CLI_PACKAGE="$DSH_INSTALL_DIR/package.json"
host="$(node -p "require('./package.json').engines.dsh")"
test "$(dsh --version)" = "$host"
test "$(realpath "${DSH_HOME:-$HOME/.dsh}/profiles/web/node_modules/dsh-octopus")" = "$(pwd -P)"
npm run typecheck
npm run build
npm run test:focus -- workspace-session-stop run-crash-recovery local-turn-policy local-agent-bridge-revocation manual-merge-safety tool-usage integration.test.ts layering
npm test
npm run test:ui
node scripts/bench-run-persistence.mjs
git diff --check
```

本机 Web 验证用 `dsh web --host 127.0.0.1 --port 0 --no-open`，通过启动链接在本机登录，检查工作台、设置、工具卡和只读任务接口。启动 URL 含凭据，不写进文档和共享日志。结束时只停止自己启动的进程。删除、存储切换、故障和并发用例使用真实服务与测试创建的数据，避免触碰用户的实际会话和代码。

清理阶段另跑 `node_modules/.bin/tsc -p tsconfig.json --noEmit --noUnusedLocals --noUnusedParameters` 对比 §7。正式打包检查沿用既有脚本，只在验收发布产物时执行。脚本自行验证安装包的依赖解析，补足 link 无法覆盖的安装行为。

```bash
set -eu
bundle_dir="$(mktemp -d)"
artifact="$(npm pack --ignore-scripts --silent --pack-destination "$bundle_dir")"
node scripts/test-host-compat.mjs 0.4.0-alpha.2 "$bundle_dir/$artifact"
```

## 12. 风险、假设与延后事项

- **已知限制。** 真实 Web 加载和只读路由已验证。未用个人会话做破坏性删除，未测真实付费模型、其他插件在所有组合下的行为或超长生产日志。R1–R4 的频率未知。
- **待验证。** 冷缓存新鲜度、不同后端是否提供 eventCount、备份恢复证据、缺少持久化标识时的只读体验、无 controller 时的 Jobs 行为。分别由 T2、T3、T7–T9 验证。服务缺席不可推导出权限。
- **产品选择。** 默认保留独立运行记录、资料、原生线程及用户 Worktree。若需要联动擦除，另行定义授权、确认、备份和可恢复范围。不得借宿主删除自动执行破坏性清理。
- **延后至有证据。** 不改全局缓存容量，不新增独立数据库或全文引擎，不全面改写 Driver、Tracker、SessionPool，不用原生 Fork 替代跨执行器交接，不更换 TS 主版本。只有性能数据、已验证的官方等价能力或明确产品需求才能重启。
- **独立环境维护。** Mnemon 等待兼容版本；Orca 钩子按其管理方的安装渠道修复，不在 Octopus 包里硬编码依赖或修改第三方托管补丁。若验收依赖这些功能，先恢复对应能力再验收。

## 13. 完成定义

- **本期发布。** A1–B 与相关清理完成，T1–T6、T8、T9 的恢复 UI 和 T10 通过。前序 1,214 项源码、20 个 Chrome 场景、93 项正式包检查作为对照，新增负例计入结果，测试总数可增长。阻断性测试无失败、无未说明跳过。
- **后续优化。** D 交付 T7 与实测对照。E 有明确的替换或保留结论。F 每个进入实施的子项通过 T9 对应场景。实验未达标时记录原因并撤回实验路径。
- **交付记录。** 更新架构说明、数据保留与恢复指引、兼容矩阵和必要 ADR，记录支持版本、每批测试环境、风险、迁移与回滚演练。不得把基线通过或设计评审视为改造已经完成。
