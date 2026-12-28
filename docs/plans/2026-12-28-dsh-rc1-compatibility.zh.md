# Octopus 适配 DSH 0.4.0-rc.1 与优化改造方案

2026-12-28 · 第二轮审查 · 已实施，保留评审时的设计记录 · 基线 Octopus 3.9.0（`a10c39b`）与 DSH 0.4.0-alpha.2

**建议将适配分成两批交付。** 首批解决宿主准入、会话归属、工具授权和统计写入契约。第二批收窄 UI 订阅、清理历史实现并补强持续验证。每批均能单独验证和回退。本文记录实施前的评估。最终存储方案与容量复测见 [ADR-0004](../architecture/bridge-usage-adr.md)。

| 优先级 | 决策 | 可直接验证的结果 |
| --- | --- | --- |
| P0 宿主准入 | 精确对齐 rc.1，迁移消息来源声明，收紧非公开能力的版本判断 | 实际宿主接受目标包，拒绝未声明版本，无豁免 |
| P0 会话归属 | 统一服务端、共享流、会话面板的可见范围 | 同 ID 重建后，当前会话看不到原实例的任务。独立工作台保留历史和待验收成果 |
| P0 工具授权 | 预览、执行和撤权共用已核验的工具来源，技能目录按证据开放 | 未核验的挂载不新增本地读取目录，撤权后无法凭同名工具恢复旧授权 |
| P0 统计契约 | 停止调用上游明确限用的 `appendPluginRecord`，保留旧记录读取 | 桥接统计不改写 DSH 会话日志，新旧事实可核对，重启后可查询 |
| P1 生命周期与工程质量 | 将短任务接入官方卸载机制，恢复事件类型检查，改进预检和发布门禁 | 卸载可结束，调用者不丢失手动停止语义，CI 能区分安装失败和运行时失败 |
| P1 UI 与清理 | 已知任务 ID 的卡片只订阅自己的快照，统一排序，删除测试专用旧路径 | 单任务变化只更新相关卡片，快照和增量顺序一致，保持当前连接预算 |
| 暂缓 | Jobs 全量替换、双版本依赖、重做执行底座、全局 CSS 或 Markdown 替换 | 仅在官方能力补足、行为等价或实测出现瓶颈后重评 |

## 1. 目标和审查范围

遵循[项目规则](../../AGENTS.md)、[产品定位](../../PRODUCT.md)、[架构基线](../architecture/dsh-octopus.md)、[执行与沙箱 ADR](../architecture/execution-foundation-adr.md)、[平台演进 ADR](../architecture/platform-evolution-adr.md)和[会话归属 ADR](../architecture/session-binding-adr.md)。保留统一派单、按会话授权、执行器隔离、工作树验收与恢复。优先使用宿主的服务、类型、事件和存储，插件只维护跨执行器工作所需的差异。

[官方发布说明](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1)从 0.3.0-rc.5 起汇总。实际基线是 [alpha.2 → rc.1](https://github.com/deepseek-ai/deepseek-harness/compare/dsh-v0.4.0-alpha.2...dsh-v0.4.0-rc.1)，`22f5e5ba5f` 到 `a27af8b272` 共 53 个提交，包含 alpha.3。核查了 npm 发布包、[Base](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/bundle/base/cordis.patch.yml)、[Web 标准](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/bundle/web-app/presets/standard.patch.yml)和 [PTC](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/bundle/web-app/presets/ptc.patch.yml) 组合。会话停止、Jobs、存储领域及 Cordis Fiber 的相关实现没有出现足以推翻现有 ADR 的新机制。

下文将实测、源码发现和建议分开。会话可见性、旧统计接口和技能授权问题均来自现有实现，不能归因于 rc.1。研究环境、样本和复测步骤见[验证记录](2026-12-28-dsh-rc1-evidence.zh.md)。

## 2. 升级边界与依赖管理

| 位置 | 改造 | 依据 |
| --- | --- | --- |
| [package.json](../../package.json) 与锁文件 | `engines.dsh`、现有 9 项 DSH peer 和 30 项 DSH dev 声明精确指向 `0.4.0-rc.1`。Cordis `~4.3.0`、Schemastery `~3.21.0`、Cosmokit `1.11.0` | [宿主检查](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/boot/app-boot/src/plugin-compatibility.ts)优先采用 `engines.dsh`。现有 3.9.0 被拒绝，不可单改 peer |
| Node 与工具链 | 建议同步 CLI 的 `^24.22.3 \|\| >=26.13.1`，保留 TS 5.9.3、Zod 4.6.6 和现有 Linux 平台边界 | 本机 Node 24.23.0 可用。Node 26 未实测，声明同步与运行验证分开记录 |
| [交付投影](../../src/adapter/dsh/delivery-context.ts)和[轮次通知](../../src/adapter/dsh/local-agent-turn-driver.ts) | 同时将两处 `MessageSourceMap` 迁到 `@deepseek-ai/dsh-llm/types`，运行时 `createUserMessage` 仍从根入口导入 | [迁移指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/docs/upgrade-guide/v0.4.0-alpha.3/llm-type-map-declarations/guide.zh.md)说明混用有加载顺序风险。保留消息字段、日志格式和 `octopus.delivery` 投影版本 |
| 类型依赖 | 开发依赖增加同版 `@deepseek-ai/dsh-agent-preset-registry`，由宿主适配层以 `import type {}` 引入事件增强。技能和存储领域使用具名的官方类型 | 已验证预设包根类型能带入 `session.ts` 声明。仅在使用运行时导出时补齐相应 peer，避免为可选服务新增强制启动依赖 |

保留已有锁，先在副本中仅重解受影响的 DSH 与配套包，审核差异后由 npm 生成最终锁并严格安装。预演证明可以保留全部非 `@deepseek-ai` 依赖的版本和完整性。不要手改 integrity、启用强制安装或添加宿主豁免。继续让 alpha.2 用户使用 3.9.0。最终插件版本根据实际发布范围确定。

## 3. 方向一 · 限制非公开宿主 API 的使用

### 3.1 工具目录、派单与撤权

**事实。** [能力探针](../../src/adapter/dsh/reviewed-coverage.ts)会识别原生、PTC、总控和显式启用的 Lazy 注册表。[派单](../../src/adapter/dsh/local-agent-tools.ts)将 `auditedRoot` 传给桥，但[桥接实现](../../src/adapter/dsh/local-agent-bridge.ts)的 `bridgeDefinitions` 又自行调用 `selectRoot`，并按方法名发现 `bindings`、`getAllUnderlying`。`watchSharedTools` 再查一次根。当前初次和复查都无法识别根时，两次空值相等不能证明身份持续有效。这里存在判断不一致，尚未观察到实际越权执行。

| 目的 | 优先复用 | 仍需自己证明的部分 |
| --- | --- | --- |
| 当前作用域和声明 | [ToolsService](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/core/tools/src/index.ts) 的 `getAll`、`getRegistration` 和 [ToolStep.declares](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/core/tools/src/step.ts) | `getRegistration` 返回作用域内注册项，不能证明工具属于指定挂载、子级显式获准或模型声明过它 |
| PTC | 已确认的 [PtcToolRegistry](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/core/tool-registry-ptc/src/index.ts) 的 `declaredBy`、`bindings(agent, step)` | 必须是本次根和本次步骤。设置页可以展示全局目录，不能用来补足派单权限 |
| 总控与子级 | `ctx.tools.setHosts`、`restrict`、`guard` 与 [CoordinatorRegistry](../../src/adapter/dsh/coordinator-preset.ts) 的 `workerTools` | rc.1 的 `selectRoot`、`selectBaseRoot`、`layers` 仍是私有实现。子级需区分本层注册、显式允许和普通继承 |
| 工具执行 | [官方执行管线](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/core/tools/src/pipeline.ts)、审批、守卫、工具变更事件 | 审批前后须核对同一对象、同一生效策略。普通按名称执行不能替代钉住定义的桥接管线 |

**改造。**

1. 将读取私有根、子层、技能挂载的代码收至一个小型宿主适配模块。保持依赖单向，低层探针只读宿主结构，不反向导入 CoordinatorRegistry 或 LazyToolRegistry。身份分类和业务权限留在现有适配器。保留 link 环境的宿主模块解析和原型核对。
2. 设置目录继续独立聚合。预演、派单和刷新复用同一分类及过滤函数。预演没有 ToolStep 时仅展示当前可见候选。实际声明驱动的派单必须额外验证步骤所属 Agent 和精确声明，不能把缺失、错误步骤当成工作台直派。工作台走现有实时授权。
3. 原生使用可见定义与步骤交集。PTC 限于已验证实例和当前步骤的绑定。总控保持已捕获集合。旧 Lazy 只接受真实注册表实例，复核其 `off` 与共享策略的关系，默认从严。未知根、丢失管线或作用域不明时取消这部分桥接。明确依赖桥的任务返回可理解的拒绝，其余任务在不扩大权限的前提下按原规则继续。
4. 调用前及审批完成后重新核验。注册表替换、同名覆盖、停止、计划模式或策略撤权应立即撤销相关授予，此轮不自动恢复。不要缓存授权结果。覆盖原生、PTC、Lazy、总控、同名覆盖、远端执行主机和 link 下两份模块图。

**退出条件。** 官方公开查询能同时证明选中根、子级显式授权和挂载归属后，逐项删掉私有探针。公开查询仅能证明一部分时，保留其余检查。

### 3.2 技能与文件读取范围

**事实。** [技能注册表](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/skill/skill/src/index.ts)的 `list` 返回中立目录，`invocation.modelInvocable` 和 `resourceBase.host` 有明确语义。[官方技能工具](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/skill/tool-skill/src/index.ts)还应用本次挂载的 `excludedSkills`。当前 `nativeSkillExcludedNames` 在无法核验时返回 `undefined`，`skillCatalog` 仍继续枚举路径。[现有测试](../../test/local-agent-bridge.test.ts)甚至要求模拟挂载核验失败后仍产生两个根。该测试证明了回退行为，未验证任何真实外部访问。

**改造。** 先核验技能工具、挂载和有效排除集。只有已核验的空集合才能表示没有排除项。无法核验时不发布额外技能目录、不附加读取根。独立第三方同名工具仍遵守其自身的普通工具授权，不能据此读取 DSH 技能目录。使用官方 `SkillSummary`、`isModelInvocable`、作用域和 `list({cwd, scope, signal})`。只为能确认本地来源的资源生成路径。远端目录、URL 或不透明资源不得回退为本机路径。保留路径规范化、敏感目录过滤和沙箱约束。

将操作与授权信号传到发现过程，返回后及执行器启动前复核。若发现期间撤权，丢弃已算出的目录。已经启动的进程无法靠删掉工具名撤销挂载，涉及读取范围变化时应停止受影响的执行或重建隔离环境，再核验权限。该路径须通过真实 bwrap 回归。

## 4. 方向一的关键修正 · 统计退出实验性会话写入

**复核纠正。** 首轮建议保留现有统计路径，遗漏了写入限制。[Session Store 的使用契约](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/core/session-store/README.zh.md#write-experimental-plugin-records)明确限定 `appendPluginRecord` 的生产调用者，外部插件也受限。[alpha.2](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-alpha.2/packages/core/session-store/README.zh.md#write-experimental-plugin-records) 已有此约束。当前 [workerUsage 和 recordPublication](../../src/adapter/dsh/tool-usage.ts) 均调用该函数。它能执行、回归测试通过，仍需移除两处写入。

### 4.1 数据归属与候选方案

| 数据 | 权威来源和读写约束 |
| --- | --- |
| 主模型轮次、工具调用和结果 | DSH 标准事件。保留 `sessionData.register` 增量折叠、官方投影缓存和精确读取。继续检查同目录、排除子代理和继承前缀 |
| 旧 `plugin:octopus/worker-usage` 与 `bridge-display` | 仅从已有会话日志按名称、`ignorable`、字段和继承边界读取。禁止双写、回填、删除或改写历史会话 |
| 新的子执行器桥接统计 | 仅 Octopus 知道最终解析工具、执行器和调用结果。通过官方 `ctx.storageDomain` 存放有界的插件统计，按原会话身份隔离 |
| 实际 AGY 发布状态 | 运行中由 [AGY 引擎](../../src/adapter/engines/agy/engine.ts)的 `publication(owner)` 提供。仅保存关联最近两次声明所需的计数和确认位置。缺少确认时继续标记预估 |
| 执行器用量、交付与权限 | 保持现有运行记录、回执和身份检查。统计不参与鉴权或恢复决策，不扩展 [AnalyticsStore](../../src/adapter/dsh/analytics-store.ts) 为第二套会话库 |

[sessionStats](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/session/session-stats/README.zh.md)只有全会话计数和耗时，缺少外部执行器、逐工具结果及已发布目录维度。仅使用内存会丢失重启历史，逐次扫描所有任务分片又会让跨会话查询承担额外 I/O。优先复用 [Storage Domain](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/storage/storage-domain/README.zh.md)，不新增数据库、通用事件总线或自制落盘队列。

### 4.2 建议的数据流

1. **挂载。** 在 DSH 适配层按可选服务注入 `storageDomain`，复用 `defineDomain`、`domainTable` 和 `per-record`。服务就绪时打开一次，绑定到持有它的 Fiber。只在需要时加载可选运行时包。未安装时保持主功能和已存在数据可读。不能因统计失败阻塞派单。
2. **身份。** 复用 [SessionBindings](../../src/adapter/dsh/session-binding.ts) 的存储来源、会话头和继承边界。由稳定身份派生不含明文路径的键，保留校验所需的最少字段。不能仅用 sessionId、会话标题或时间判断。只有进程内身份时只保留当前实例的内存数据。冷读根据已核验的观察对象生成键，不依赖一个可能已被替换的热实例。
3. **写入。** 保留当前 `startUsage` 和工具实际完成时的唯一计数点。按桥接轮次记录零调用、工具名、时间、来源和结果，内部网关及镜像不重复记账。AGY 仅在实际发布被确认后更新计数，同一声明发生发布变化也要能比较前后。禁止存储参数、正文、凭据、输出和完整工具 schema。写入完成前后的内存与已提交视图按同一事实去重。合并同轮写入，结束、停止和卸载时排空已接收数据。
4. **查询。** 先按既有权限取得 DSH 观察，再将标准事件、旧记录与新统计合并。保持 `session/7/30`、来源、引擎、去重轮次、每日桶、每页 10 条和成功失败计数。主日志检查点命中也要读新统计。统计更新不改变 DSH revision，不能用它判断插件统计是否最新。查询结束前复查所有者，释放观察句柄。新存储不复制历史记录即可避免迁移重计。
5. **删除和恢复。** 只在确认删除后按原 binding 清理对应统计。停止、归档和删除超时均不得提前删除。关闭旧写入入口，等待已接收写入完成，再删除旧键，晚到结果不得使旧键复活。无法确认原实例时保留隔离数据并报告，不按同名会话批删。存储错误时沿用 [partial](../../src/ui/ToolExposure.tsx) 和历史预估语义，并区分缺失数据与真正的零调用。

### 4.3 容量与退出条件

官方 JSON 后端每条记录可独立落盘，但领域打开时会装入表内记录。100 个合成会话每个 64 条事实约增加 1.85 MiB 堆，512 条约增加 14.51 MiB。**不把所有历史明细无限放进领域。** 现有投影的 64 条阈值只控制何时放弃加速，不能直接拿来截断新的事实来源。

实施时先用同一组数据比较两条路径。首选领域内按会话存放紧凑的工具字典、轮次和调用事实，保持全会话口径与深分页。若常驻成本过高，再验证仅在[私有轮次文件](../../src/adapter/dsh/local-agent-turn-history.ts)保存明细、领域只保留汇总和定位信息的代价。后者必须证明运行中可见、异常退出后可恢复、清理过期任务不改变既有统计契约，否则排除。生产只启用一种明细写入方式，不得静默截断或减小历史范围。

阶段 D 先执行 100 个会话各 64、512 条以及单个长会话超出窗口的对照。分别记录启动、首次读、重复读 p50/p95、深分页、堆增量、写入次数和字节数。验证完成前不把新格式作为唯一数据源。若两条路径都未达标，保留标准事件和旧日志的只读查询，明确标记新统计不完整，暂停该阶段发布。不得回退到实验接口写入。

[JSON 后端](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/storage/storage-json/README.zh.md)没有跨进程写锁。同进程串行更新通过并不保证多进程并写安全。先确认 DSH 对该会话的写入所有权，验证重复打开、双实例、并发停止、失败后重开。不能确认单写者时不得覆盖已有统计。若官方提供满足外部插件契约的会话伴随数据或完整工具维度统计，优先移除自维护的合并逻辑。

## 5. 方向二 · Cordis 生命周期与事件契约

[官方 Fiber 源码](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/vendor/cordis/src/fiber.ts)和 rc.1 运行实验均表明，卸载开始先中止 signal，随后等已登记任务结束，再并行执行清理 effect。卸载中提交新任务会抛出 `INACTIVE_EFFECT`。若任务要等清理回调触发取消，直接把它包进 `fiber.task` 会产生相互等待。

| 所有者 | 改造 | 必须保留 |
| --- | --- | --- |
| [OctopusRouter](../../src/adapter/dsh/runtime.ts) | 在取得资源时尽早登记清理，处理 `start` 中途失败。把 Fiber 卸载信号接入停止入口。AGY `statusDirty` 监听与 Goal 等待复用同一停止语义 | 手动 `router.stop()` 在 Fiber 仍存活时也能生效。保持幂等关闭，不能只依赖 `ctx.fiber.signal` |
| 可选的统计服务 | 用注入该服务的子 Fiber 管理有明确终点的写入和读取，停止接收后再排空并关闭 domain。优先复用已有存储串行机制 | 不在卸载后新建 task。需要最终提交的工作必须在卸载前已登记，或由唯一关闭流程在服务仍可用时完成 |
| [WorkspaceSessionWork](../../src/adapter/dsh/workspace-session-work.ts) | 保持按 sessionIds 停止，归属失效时显式通知投影。检查已停止、删除标记的回收时机 | 原实例失效、恢复后重验、迟到 writer、借用与自建句柄释放、删除确认均有独立语义，不用超时清表代替 |
| [Driver](../../src/adapter/dsh/local-agent-turn-driver.ts)、桥、账号与工作树 | 检查卸载信号是否到达发现、技能加载、审批等待和外部进程。保持现有执行器生命周期内的关闭顺序 | 前台转后台可解除前台取消，授权可单独撤销，账号代次和登录可单独取消。CLI、SSE、工作树写锁不整体包装为长期 Fiber 任务 |

[AGY 引擎](../../src/adapter/engines/agy/engine.ts)有七组事件监听通过 14 处 `as never` 绕过类型。直接去掉时 `agent-preset/selected` 缺少声明。引入[预设注册表的事件类型](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/preset/agent-preset-registry/src/session.ts)后，`session/event`、`session/disposed`、`llm/stream`、`system-prompt/assemble`、`agent/pre-step`、`tools/pre-execute`、`tools/change` 均可用上下文推断。删除随之无用的 `PreToolDecision`、`ToolExecution` 导入，保留原有事件顺序、`global` 和 `prepend`。临时试改已通过构建和 108 项聚焦回归。

**不迁移 Jobs。** 当前 Driver 还承担轮次绑定、交接、暂停队列和通知一次性语义。沿用[已有 Jobs 契约测试](../../test/host-job-contract.test.ts)。官方能在现有工具限制下完整承担这些职责，且取消与唤醒只有一个所有者时再切换。

## 6. 方向三 · 会话投影、前端性能与官方组件

### 6.1 先修正会话可见性

**已复现。** 使用真实 WorkspaceRegistry 完成任务、删除原会话并以同一 ID 重建后，[Tracker](../../src/adapter/dsh/local-agent-tracker.ts) 的 `list(sessionId)` 返回 0 条旧任务。将全局列表送给[现有浏览器投影](../../src/ui/local-agent-runs-client.ts)，新会话仍返回 1 条 `owner_deleted`。原任务续改和 Brief 读取仍被服务端拦截。已证实的是投影不一致，未证实能执行旧任务。

原因是[服务端列表与 SSE](../../src/adapter/dsh/local-agent-run-routes.ts)按会话和阻断原因筛选，浏览器共享一个全局列表后只比较 `sessionId`。它会影响工具卡、会话活动和输入停靠区。工作台按 ID 分组时还可能将旧记录放进重建会话的新标题下。

1. 在 [core/local-agent-runs.ts](../../src/core/local-agent-runs.ts) 放置纯展示谓词。限定相同 ID 且无阻断，或仅因 `owner_stopped`、`owner_archived` 受阻。排除 `owner_deleted`、`owner_mismatch`、`legacy_unverified`、`owner_unavailable` 和未来未识别原因。服务端实时生成归属结论，展示规则不替代任何写入检查。
2. Tracker、会话范围 HTTP、SSE 初始帧与增量、页面和活动源复用该谓词。全局工作台保留历史。失配记录单独显示历史归属，不能借新会话标题、默认选择、未读提醒或分组批量动作重新关联。纯工作台直派任务保持现有路径。
3. 对 Agent 创建或释放、停止、确认删除、归档或恢复等导致归属变化但任务正文未变的情况，复用 Tracker 批量变更通知重新投影。没有目标事件时，在重新打开及恢复可见时刷新并重新验证。对失效会话发出移除或刷新，避免旧快照一直留在 SharedWorker。保留现有 SSE 序号检查、请求代次和重连清理。
4. 修正 [run-stream.ts](../../src/ui/run-stream.ts) 漏掉 `reviewing` 的排序。将 Tracker、SharedWorker、浏览器和[工作台分组](../../src/ui/workbench-grouping.ts)内相同的任务比较器收回 core，复用 `isLocalAgentRunLive`。分组本身的排序继续独立。

### 6.2 减少重复订阅与渲染

[派单工具卡](../../src/ui/LocalAgentToolViews.tsx)每张卡都调用 `useLocalAgentRuns(sessionId)`。共享 SSE 已经只有一个列表通道，但新快照到达时每张卡都重新过滤全表，当前会话任一任务变化还会触发同会话所有卡片执行。跨会话实验中没有多余渲染，仍存在重复过滤成本。

| Chrome 离线实验 | 当前实现 | 已知 runId 的订阅原型 |
| --- | ---: | ---: |
| 同会话 40 次单任务更新，100 张卡累计渲染 | 4,000 | 40 |
| 每轮同步更新时间 p50 的三轮中位数 | 1.8 ms | 0.1 ms |
| 每轮同步更新时间 p95 的三轮中位数 | 3.2 ms | 0.3 ms |
| 其他会话更新引发的卡片渲染 | 0 | 0 |

**建议实现。** 保留现有 [SharedWorker](../../src/ui/stream-worker.ts)、连接预算、轮询回退和 `useSyncExternalStore`。先在现有列表通道对每个不可变快照按需构造一次 runId 索引，按需共享会话视图。已知 ID 的卡片和右栏标题只观察命中快照。未知 ID 时按 callId、唯一描述的既有优先级匹配，继续验证会话、当前轮次和撤权，不能把已被过滤的明确 ID 降级为相似描述。保留旧卡片自身的历史回执，禁止借入新轮次操作。无订阅后释放缓存，避免长期持有旧列表。

先验证单条更新和整表替换时的行为。全量快照没有可靠等价证明时允许刷新，不能仅凭 `updatedAt` 跳过权限变化。暂不引入第二个状态库、每卡 SSE、全局深比较或复杂的增量排序。原型只验证带明确 ID 的折叠卡，未计入网络、布局和绘制，也未覆盖所有匹配方式。

### 6.3 官方组件与样式

- [宽度迁移指南](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/docs/upgrade-guide/v0.4.0-alpha.2/transcript-width-variables/guide.zh.md)涉及聊天正文。当前六处变量引用位于工作台、右栏及输入停靠区，保留原有宽度回退。用真实 Web 比较长会话拖动、滚动位置、暗色主题和窄屏溢出。没有证据支持全局替换 CSS。
- [UI 桥](../../src/ui/dsh-primitives.tsx)已经接入官方组件。现有[离线设置测试](../../scripts/test-ui-settings.mjs)注入 React 和主题，未提供完整的官方 primitives loader。补充真实宿主加载与卸载验证，检测意外回退。将仅为测试存在的重型替身移入测试夹具前，先验证正式宿主缺失依赖时的降级体验。
- [官方 MarkdownText](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/client/ui-primitives/src/client/markdown/MarkdownText.tsx) 配合 `MarkdownDelegateProvider.openFile` 已支持本地链接和行号，能覆盖 [SimpleMarkdown](../../src/ui/SimpleMarkdown.tsx) 的部分功能。不过官方允许绝对 HTTP(S) 图片直接加载。工具回执可能包含不受信任的内容，先验证无自动外联、文件路径和协议限制、无 HTML 执行及可访问性。若官方能满足这些约束，先迁移一处再删除重复渲染器。否则保留受限路径，不另写 Markdown 解析器。

## 7. 方向四 · 版本门禁、兼容预检和发布验证

- **精确准入。** 清单是用户安装支持范围的依据。`VERIFIED_DSH` 是非公开接口已审查版本的独立证据，正式打包时与清单对照。将当前允许所有 0.4.x 的手写版本判断收窄到实际审查过的版本。不能因尚未知晓的预发行版本匹配正则，就允许读取私有结构。新版本预检应明确报告哪些能力未获核验。
- **消除重复。** [发布工作流](../../.github/workflows/publish.yml)、[canary](../../.github/workflows/host-canary.yml) 和[打包检查](../../scripts/test-host-compat.mjs)对版本列表的拆分方式不同。优先让工作流从同一清单读取精确目标。保留 tarball 内独立复验、完整性校验、同一服务解析、拒绝下一未声明版本。不要让同一常量同时充当期望值和实际值。
- **明确预检范围。** 复现旧 canary 仅修改 DSH 版本时 Cordis peer 冲突。将失败按依赖解析、宿主准入、服务身份、运行时测试分组。保留严格安装和失败信号。canary 只用于预警，不能自动修改正式声明，暂不增加自动选择 vendor 的解析器。
- **补齐 CI。** 当前源码作业运行 `npm run check`，未显式提供目标 CLI 的两个环境变量，也未运行 Chrome 任务。打包作业有独立宿主安装，不能覆盖源码套件的全部条件。发布前让目标 CLI、Chrome、bwrap 可用性与测试跳过数可见，环境不足的任务明确报告。正式验证消费同一份未经重写的 tarball。

## 8. 方向五 · 历史与冗余治理

| 处理 | 已核查位置 | 范围与限制 |
| --- | --- | --- |
| 删除 | `discoverHostToolsForAgent`、`scanShareableHostToolsCatalog` 与 `collectHostToolDefinitions` 的全局补全分支 | 现有生产调用只走 `listShareableHostToolsCatalog` 和 `installedHostToolsCatalog`，均显式关闭该回退。旧导出只由测试路径使用，未在 npm 入口公开。改测真实调用路径，保留设置目录显式跨会话聚合 |
| 简化 | `ownsNativeSkill`、`serviceIdentity`、`new Set([CoordinatorRegistry.prototype])` | 用实际技能目录和目录授权断言替换仅测试使用的包装。改用官方 `symbols.original`。避免每次查询构造同一个单元素集合 |
| 收口 | `fiber.state !== 2`、effect 标签、scope 私有 Symbol、`selectRoot` 和 `layers` | 使用具名、可验证的最小判断。`FiberState` 是 const enum，rc.1 的运行时导出为 undefined，不能直接作 JS 枚举导入。保留独立契约测试，清理 rc.4、RC.2、alpha.4 等无明确基线的旧注释 |
| 恢复类型 | 七组 AGY 监听、宽泛的技能结构与可选字段 | 引入官方类型并移除多余断言。只处理实际验证过的路径，禁止全仓批量替换 |
| 保留 | `./lazy-tools`、`TeamRouter`、路由与账号迁移、旧转录与回执、历史统计、会话归属保护 | 已发布入口或真实历史数据依赖。删除前需明确迁移和弃用周期。无需重写历史 ADR |
| 暂缓 | 重做 WorkingSet、Job 控制器、共享流、执行器池、Git 事务或新的统计后端 | 未发现能完整替换它们的宿主契约。后续以减少真实重复职责和有对照的测量结果为依据 |

## 9. 适配新版压缩和模型行为

[官方摘要器](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.0-rc.1/packages/compaction/compaction-basic/src/summarizer.ts)仅在 provider 和 model 均与最近路由一致、目标仍支持相应档位时沿用 `reasoningEffort`。[AGY 辅助入口](../../src/adapter/engines/agy/provider/adapter.ts)已将其传给[辅助执行器](../../src/adapter/engines/agy/runtime/auxiliary-runner.ts)的账号租用与模型选择。由宿主决定是否继承，插件不独立缓存最后一次路由或静默切换快模型。

[总控组合](../../cordis.patch.yml)与官方 Web 标准预设的压缩、命令及工具结果裁剪设置一致。保留溢出保护和现有交付投影。用真实宿主摘要入口配离线模型验证同路由、跨路由、档位失效、取消、初次压缩及连续压缩。只给仍开放的交付组重新提醒，已合并、已丢弃和已消费通知不重复。实际 ACP 缓存、模型费用及延迟收益尚未测量。

## 10. 分阶段实施

| 阶段 | 独立交付 | 完成后如何判断 |
| --- | --- | --- |
| A 基线 | 依赖、锁、消息来源、AGY 事件类型、已审查版本 | 严格安装、类型、构建、旧包拒绝与新包接受均通过 |
| B 会话 | 先加入同 ID 重建和 reviewing 排序失败用例，再统一投影、变更通知和分组 | 初始快照、增量、重连、页面和真实面板结果一致，工作台历史可见 |
| C 授权 | 统一工具来源和撤权，收紧技能读取范围，复用官方取消 | 桥接、子级、挂载替换、审批后撤权与 bwrap 验证通过 |
| D 统计 | 先做只读新旧对照和容量验证，再切换新写入并删除实验接口调用 | 不双写，详情与汇总相符，启动与内存成本可接受，删除与重启无串用 |
| E 生命周期与工程 | 补齐初始化失败清理、短任务收尾、兼容性诊断、正式门禁 | 慢任务卸载可结束，所有者只释放一次，CI 能报告真实覆盖 |
| F 性能与清理 | 卡片精确订阅、删除测试专用代码、验证原生组件 | 获得同条件前后数据，未出现行为差异。与首批无依赖的优化可独立延期 |

每个阶段保留独立提交和测试。首批发布至少包含 A–D 及所需的卸载、安装和验收保障。尚未满足授权和数据契约的中间状态不得发布。

## 11. 迁移、回退与发布风险

- 本机沿用 link 启用方式。实施前记录 CLI 与插件版本、链接指向和配置摘要，先停派并等待活动任务及写入完成。成对切换宿主和插件构建，复核 Web 加载、设置、任务接口及现有 profile 的其他插件告警，不修改账号或绕过版本检查。
- 旧会话、工作树、交付证据和统计日志保持原状。新数据使用版本化独立命名空间。预设身份不明时继续阻止旧线程自动恢复。跨存储源、fork、同名新会话均须隔离。锁文件、构建产物和链接纳入回退核对。
- UI 性能改造可回退到共享列表订阅，同时保留已修复的归属过滤。技能核验异常时关闭附加目录，统计异常时降级为可证明的只读结果。回退不能重新引入已确认不适用的写入接口或放宽授权。
- 整体降级前核查宿主数据格式，保留原始存储和未合并目录。历史发行版 3.9.0 本身仍带实验接口写入，不能作为统计问题的修复版本。若必须应急退回，优先使用带只读保护的兼容构建，隔离并保留新版统计，禁止逆向回填。

## 12. 验收矩阵

| 维度 | 必测样例 | 通过条件 |
| --- | --- | --- |
| 安装与类型 | 旧包、目标包、未来版本、link 和 tarball，官方与插件消息类型及未知来源 | 仅接受声明目标，服务身份一致，未知来源被类型检查拒绝 |
| 会话 | 同 ID 重建、热冷切换、存储换根、撤销、归档和恢复、旧结果卡 | 新会话不出现旧实例任务，历史仍可查，旧轮次无最新操作权限 |
| 工具与技能 | 原生、PTC、Lazy、总控、子级、跨主机、遮蔽、审批中撤权、技能发现时停止 | 预演不授权，未经确认的技能不新增目录，旧授予不复活 |
| 生命周期 | 启动中失败、主动 stop、配置热重载、跨会话并发、前台转后台、慢 writer 与删除超时 | 无相互等待、重复通知、遗漏释放或迟到写入 |
| 统计 | 旧日志、新域、混合读取、零调用、同一工具多次调用、分页、7/30 天、投影命中与失效 | 桥统计不追加会话事件，合并无重计，详情和汇总一致，缺失可见 |
| 故障与容量 | 重复打开、损坏记录、写失败、双进程、重启、长会话、删除时并发写 | 不覆盖陌生数据，不静默丢历史，统计故障不阻断派单 |
| 浏览器 | 100 卡、跨会话、缺少 ID、重名、旧回执、撤权、列表删除、断线重连和隐藏页 | 已知 ID 的单条增量仅更新目标卡，其他会话不重渲染。比较器顺序与服务端相同 |
| 真实 Web | link 工作台、输入停靠、右栏、活动源、官方 primitives、设置、压缩和长会话拖动 | 插槽可注册和卸载，无误回退、错位、异常外联或重复提醒 |
| Git 验收 | 旧成果、合入、丢弃、清理与续改并发、重启恢复、失权 | 不触碰用户原有编辑和未授权成果，复核首次预演出现过的竞态 |

## 13. 完成定义

按照[宿主兼容性验证](../ARCHITECTURE.md#宿主兼容性验证)显式设置目标 CLI 路径。运行类型检查、构建、完整源码测试、Chrome、正式 tarball 和本机 link 验证。核查每项跳过原因，不能以当前预演结果替代最终代码验证。

同步更新两份 README、[架构说明](../ARCHITECTURE.md)中工具统计写入与验证章节、版本约束和变更记录。为统计权威来源、保留策略和退出条件补充 ADR，记录最终取舍、前后资源测量与未验证项。保留历史方案和既有 ADR 作为当时决策依据。
