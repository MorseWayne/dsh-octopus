# Octopus 父子 Agent 任务上下文交接 · 第二版

> 2026-12-20 · 标准实施方案 · **审查意见已采纳，尚未实施**。本文替代第一版。  
> Evidence verified at commit cb35f431bdbb6cae0bd8c9c6008eaba1fa5bfac9；dsh-octopus / main；GitNexus 已刷新（`--index-only --pdg`），全文检索不可用。  
> Evidence provenance schema 2；global dirty digest `0a9c85780067d9afcd0764f307b60891e3cee927ee11eaeb5ec7826d10fd82cd`；cited-path manifest 37 个排序条目，仅排除本方案路径。  
> [verified] 源码、测试内容或注明的既有探针；[graph] 图数据；[inferred] 设计决策；[assumed] 需补证。行号对应上述提交。

**评审先读 §1、§6–8。** 修订重点是把“发送过”与“已接收”分开，把历史证据和当前状态分开。按四个可验收场景实施，不建设第二套会话系统。§11 含供实施使用的结构化数据，完整文档不作为单份 Brief 发送。

## 1. 目标与五条不变量

父 Agent 选择目标、约束、证据和验收；Octopus 把选定的信息交给正确的子任务，保留必要的交付证据。子 Agent 是否理解并遵守要求，以实际交付结果另行验证。

1. 明确要求完整交付，不能交付就明确拒绝。可查询不等于已交付。
2. 没有可靠接收证据不判成功；不自动重放结果未知的输入。
3. 指定历史轮次的证据不混入其他轮次，固定资料不静默漂移。
4. 线程就绪不代表历史已交付，不能把空白线程当成恢复成功。
5. 每次按当前身份和权限交付，历史文本、资料和旧授权都不能扩权。

**贯穿案例**：A、B 分别引用方案 v3。A 收到「不得改数据库」「保留 Cookie」，之后又收到「继续」。仅排队的「改 JWT」未送达。父会话发布 v4。A 换执行器仍按 v3、原任务和已确认修正工作；B 不收到 A 的纠偏。若 v3 被撤销则报告缺失，不改读 v4。若「改 JWT」已经发出但回执不明，先暂停核对，不当成排队或成功。

## 2. 现状与反例

[verified] 第一版基线 `6037156` 至 `cb35f43` 的提交只涉及其他 UI、构建与测试。第一版 23 个证据文件逐项一致；下列审查探针对应的实现未变化。未发现已落地的实施步骤。模拟结果不等同于线上故障复现。

| 反例 | 已核对的观察 | 设计后果 |
|---|---|---|
| 中文要求在正文中部 | [verified] 5,427 B 首次保留、恢复摘录丢失；36,027 B 能过旧字符校验但首次也裁剪。`src/core/delegation-context.ts:222-233,557-563,677-685` | 展示摘录不可作恢复真值 |
| t1 无改动、t2 有改动 | [verified] 内存回放再次引用 t1 混入 t2 文件名。`src/adapter/dsh/delegation-context.ts:225-244` 及 `src/adapter/dsh/session-context-store.ts:333-348` 均用最新快照兜底 | 修正轮次语义先于定版 |
| 纠偏已收但回执丢失 | [verified] 模拟句柄返回 false 后请求取消、保留同一输入待重发、仍返回 steered。`src/adapter/dsh/local-agent-codex-rpc.ts:185-190,685-692`；`src/adapter/dsh/dispatch/handoff-queue.ts:246-290` | 必须在执行器边界区分送达结果 |
| 新线程 ready 后提交失败 | [verified] Tracker 模拟留下新 ID 并允许续聊，尚无输入确认。Codex 在桥接检查前、AGY 在模型选择前报告 ID。`src/adapter/dsh/local-agent-codex-rpc.ts:625-681`；`src/adapter/engines/agy/runtime/delegated-runner.ts:225-235,263-270,302-306` | 线程身份和历史就绪分开 |
| 预检失败的要求进入恢复 | [verified] 未确认追问经最近转录进入恢复前缀。`src/adapter/dsh/local-agent-tracker.ts:888-909`；`src/adapter/dsh/local-agent-inputs.ts:60-85` | 用户要求只能经确认路径重建 |
| 大型方案与同名重建 | [verified] 第一版 44,690 B 模拟归档只保留 28,672 B，末尾验收缺失；同名同内容删除再建均为 v1。`src/adapter/dsh/runtime.ts:433-446`；`src/adapter/dsh/session-context-store.ts:204-269,284-294` | 文件引用与资料实例独立于名称和摘要 |

## 3. 架构取舍

[verified] 依照 `docs/architecture/platform-evolution-adr.md:22-37` 与 `docs/architecture/execution-foundation-adr.md:23-50`：核心处理纯数据；DSH 适配层解析来源、授权和保存记录；执行器解释原生信号。保留工具参数、现有沙箱和 MCP 桥。

[inferred] 借鉴 [OpenCode 独立子会话与定向续聊](https://github.com/anomalyco/opencode/blob/20461dfee7c47a8dd7526cfffeafeb9ac47a4ad4/packages/core/src/tool/plugin/subagent.ts#L123-L212)、[Google ADK 指定版本读取](https://github.com/google/adk-python/blob/main/src/google/adk/artifacts/base_artifact_service.py)、[ACP 会话能力协商](https://agentclientprotocol.com/protocol/v1/session-setup)。这些是机制先例，不证明跨执行器可以无损 Fork、节省费用或恰好一次执行。

**统一顺序：解析 → 授权 → 渲染 → 投递。** 正常续聊只追加本次消息；丢失原线程才基于已确认事实重建。职责分层不是要求新增四个服务。

## 4. 影响面与图证据

[graph] 项目 runner `node .gitnexus/run.cjs` 1.6.12，CLI 入口摘要与元数据一致。`analyze --index-only --pdg` 后 `list_repos` 报告 `cb35f43`，704 个聚类、899 条流程。以下为 `impact(direction:upstream,maxDepth:3)`，仅确认函数包含测试。

| 目标 | 工具摘要 | 同步核对的一级依赖 |
|---|---|---|
| resolveTurnDelegatedContext | `direct: 2, impactedCount: 8, LOW` | startPreparedTurn、startResumedTurn 内部 start |
| runQueueActionFromUi | `direct: 2, impactedCount: 4, LOW` | queueActionFromUi、queueActionFromTool |
| confirmTurnPrompt | `includeTests: true, direct: 3, impactedCount: 26, HIGH` | runTurn 的 onEvent、finish、`test/local-agent-phase2.test.ts` |
| formatDelegatedContextForRecovery | `direct: 2, impactedCount: 5, LOW` | coldRecoveryPrompt、commitHandoff |

[graph] `context(CodexLiveTurnHandle)` 标为 `epistemic: lower-bound`，接口分派并未穷举。[verified] 文本复核发现 `src/adapter/dsh/local-agent-executor.ts:14,95-97`、`src/adapter/dsh/local-agent-tools.ts:204,589,628-643`、`src/adapter/dsh/dispatch/handoff-queue.ts:70-81` 共用该句柄；Generic ACP 与测试替身也须迁移。

## 5. 关键数据流与控制条件

- [graph] `pdg_query(flows,resolveTurnDelegatedContext,changedFiles)`：226 行选取并进入同一组装块。[verified] `src/adapter/dsh/delegation-context.ts:226-241` 判断 length，空列表误走快照；显式与文件投影必须用同一轮次对象。
- [graph] `pdg_query(flows,runQueueActionFromUi,liveControl)`：247 → 252。[verified] 现为布尔条件；改返回对象时须同步改调用方，否则所有对象都是真值。
- [graph] `pdg_query(controls,confirmTurnPrompt)`：789、791 提前退出，793 → 794 依赖最后一条用户输入。[verified] `src/adapter/dsh/local-agent-tracker.ts:788-809,1037-1038,1152-1165` 与 `src/adapter/dsh/local-agent-tools.ts:635-655` 有事件、完成补确认和现场纠偏三个入口。不能仅按 turn 去重。

## 6. 第二版设计决策

### 6.1 首次派单与资料选择

[inferred] `resolveTurnDelegatedContext` 只从当前 root 会话选择一次。预检仅校验、选轮次并捕获确定内容或版本，不写文件、不清目录、不再查询 latest。`buildDirectory` 的 list 路径也必须只读；现有 `src/adapter/dsh/dispatch/tool-registration.ts:631-639` 会以无挂载方式调用它。期间资料变化，旧内容仍合法可用则保留，否则拒绝，不默选新版。

| 信息 | 交付方式 | 不足时 |
|---|---|---|
| 本次 prompt | 自包含目标、边界和验收；沿用入口上限，模型与传输限制单独检查 | 禁止拿展示截断版执行队列任务或声称能完整恢复 |
| 明确 context | 规范化输入、脱敏后文本分别 ≤16 KiB UTF-8，必要正文完整内联 | 报告字段、字节数及可用预算，建议把背景移入资料，不回显正文 |
| 重点位置、Brief、上游成果 | 锚点只定位，不授权；显式附件完整内联或提供经授权的固定全文入口，摘录标明范围 | 无挂载先试完整内联；仍不足则拒绝，不仅给失效路径 |
| 自动背景 | `extractParentSessionMessages` 保留用户原话、压缩 checkpoint、协调者结论等来源，概览是时点参考 | 允许省略、去重和裁剪；不可冒充直接指令或自动更新决定 |
| 已有正式文档 | 短任务说明指出文档和适用章节；按目标目录验证可见性及稳定版本。普通 focus_files 不升级为强依赖 | 未提交文件不假定存在于 Worktree；显式提供授权只读副本或拆分 Brief。不得从自然语言猜路径并授权 |

**三个独立预算。** [verified] `src/core/delegation.ts:8-9,26-35` 的入口上限 200,000 个 JS 字符单位，`src/adapter/dsh/local-agent-tracker.ts:39,132-141,679,833,1430-1446` 有 65,536 单位的保留裁剪。`src/core/delegation-context.ts:11-28,520-538,631-685` 为附加块分配预算。[inferred] ① 输入按字段单位，不把 16,000 字符等同于 16 KiB。② **20 KiB 仅限最终附加块**，计入边界、标题、路径、目录和标记，不含主任务及系统包装；先必要项和引用，再预览，最后背景，序列化后复核。③ 私有保留见 §6.4。批准计划超过 28 KiB 时标记不完整，禁止当完整方案或误用同名旧方案；审批本身不变。不要为本文格式写特判。

**先授权后渲染。** [verified] `src/adapter/sandbox/path-policy.ts:20,485-503,569-585`、`src/adapter/dsh/local-agent-bridge.ts:542-565` 与 `src/adapter/dsh/local-agent-tools.ts:746-782` 下，16 个显式根加 64 个技能根能占满 80 个位置。[inferred] `openTurnBridge` 按最终 cwd、身份、策略返回有效根；显式根 → 必需资料 → 可选技能及背景。显式根丢失仍拒绝，不扩大上限。`buildDelegatedContextBlock` 只在确认有效访问能力后生成路径、挂载标志及摘要，不以声明或宿主文件存在代替目标可读性。失败释放本次临时资源，不提交模型输入、不转移已有工作区。

**规则共享前置。** [verified] `src/adapter/dsh/local-agent-bridge.ts:542-565,1027-1042` 展示有界技能目录和记忆检索说明。已抽查 DSH 0.3.0-rc.4 提示词服务的公开声明，看到注册、刷新、整体组装，未在所查范围确认适用规则正文的独立导出。[inferred] 首阶段分别验证目录可见、检索可调、正文已交付；不能由前两项推断第三项。无正式接口时，父 Agent 明确下发关键规则，知识与 Skills 按需查询；不解析系统提示或记忆私有存储。

### 6.2 纠偏：用接收证据决定是否回退

[inferred] 在 `src/adapter/dsh/local-agent-executor.ts` 的通用请求边界定义现场控制，保留 interrupt，steer 可选；Codex 原类型只作兼容导出。`src/adapter/agents/generic-acp-adapter.ts:187,496-499` 已声明不支持实时纠偏，去掉占位 false。执行器解释原生信号，调度层穷举以下内部结果，不增加用户参数。

| 结果 | 证据 | 允许动作 |
|---|---|---|
| `accepted` | 当前目标与尝试收到正向接收回执 | 仅确认一次，移除对应排队项；不代表完成或采纳 |
| `not_sent` | 未尝试、发送前确认句柄失效、协议明确未受理 | 复核当前身份、轮次和权限；只有此分支允许已有安全回退，如转排队或中断后续轮 |
| `unknown` | 可能写出后超时、断线、拒收依据不明，或调用异常且无法排除接收 | 不取消再发、不换账号、不自动重试；暂停该 run 自动排空，保留输入身份和原因。UI 与工具用既有失败通道报告，不返回 steered 成功 |

禁止凭错误文本猜未发送。若需临时兼容旧句柄，只在单一适配边界将 true 视为接收，调用后的 false 保守归入 unknown；未声明能力先不调用。未知项不得被“恢复整个队列”隐式重发。先核对原轮结果，仍不明则由负责人明确放弃或另发有新身份的输入。其他 run 不受影响。保留 `src/adapter/dsh/local-agent-tools.ts:503-541` 现有保守账号重试门禁。

### 6.3 分开线程身份与输入确认

[inferred] 复用 run、turn、callId 或队列项 ID。没有稳定 ID 的现场输入入场时生成一次，沿回退路径沿用。同一轮多次修正各有身份和顺序；重试共享逻辑输入 ID，事件另受当前尝试绑定约束。不用正文或时间戳去重。

1. **线程候选**：ready 可用于诊断，不足以选择增量续聊。收到可靠确认且该输入确实包含所需初始或恢复材料后，才提交新线程为有效绑定。已有效的老线程不被候选覆盖。`src/adapter/dsh/local-agent-tools.ts:548-554,1080-1092,1262-1271` 的读写要一起改。
2. **确认**：优先 `promptAccepted` 或同一尝试最终成功；只有协议保证是本轮提交后产生的新活动，才可作辅助证据。历史回放、桥接就绪、用量和模型选择都不是确认。`src/core/local-agent-runs.ts:572-585` 和 `src/adapter/agents/agy-adapter.ts:131-138` 有对应事件。首轮单独建基线；保留 confirmTurnPrompt 的过时轮次保护，事件与 finish 对同一输入幂等。
3. **失败**：新线程提交前确定失败，保留重建需求，不能下一次只发“继续”；可能已送达则按 unknown 暂停。原线程可用但无法安全重建时仅允许原生续聊，不给残缺回退前缀。
4. **队列与重启**：利用原队列和私有详情，在可能外发前保留待定输入。确认信息、线程绑定和队列处置一并更新。持久化模式下，不能安全保存待定身份则阻止自动发送；外发后落盘失败只降级、不补发。重启发现未决输入先核对，防止 `src/adapter/dsh/local-agent-tools.ts:906-955` 的自动排空重复提交。无磁盘模式仅承诺进程内保证。

### 6.4 最小保留，不建第二套历史

[inferred] `StoredRun` 增加可选、带格式版本的私有数据，随 `MutableRunRecord` 往返。只补现有来源不足的内容：原文完整性、固定引用、已确认输入顺序及必要正文、未决投递和有效绑定。同步、异步、冷归档、再次打开共用编解码。禁止持久化完整父会话、第二套工具历史或层层嵌套的恢复 Prompt。

| 事实 | 唯一来源 |
|---|---|
| 原始任务 | 复用未截断原文；仅在预览会丢失原文时补存规范正文或可靠引用，显式记完整性 |
| 追问与纠偏 | 按稳定输入 ID 保留确认顺序；不得只留最后一句，不按关键词猜撤销 |
| 结果与文件证据 | 已完成轮次的 Turn History，不从最新快照或 UI 摘录补齐 |
| 进度与工作区 | 只选可展示、脱敏的非用户转录；文件现状重新检查，不能改写历史证据 |
| 列表与日志 | 只增加交付状态、大小和缺失原因，不扩散正文。保留既有摘要用于展示和旧格式兼容 |

**容量决策**：不新增用户开关。队列沿用现有项数和单项保留上限，超限在排队前拒绝。拟以现有任务入口 200,000 JS 字符单位作为私有可重建文本的累计上界，恢复时附加块仍受 20 KiB 限制。新输入合法但累计无法重建时，显式标记“仅原线程可续”，不阻断安全的原生续聊，不再无界累积；重建或换人前要求负责人提供完整独立说明。不能用此降级绕过撤销或权限限制。

[verified] `src/adapter/dsh/local-agent-tracker.ts:335-374,413-468,477-499,1617-1633,1829-1839,1873-1899` 有多条读写路径；`src/adapter/dsh/local-agent-run-store.ts:9-12,112-143,170-199` 冷启动可只加载索引摘要。[inferred] 不扫描全部归档正文做计数。提交失败或未知格式不可宣称完整，不把定时刷盘当作外发前的关键检查。

### 6.5 资料定版、授权和清理

[inferred] 只固定显式选择的资料。宿主私有存储和子任务读视图分开：在已有受保护的会话容器内只暴露所选文件或窄目录，不授权整个存储根。动态目录只提供获准发现的信息，不展示不可达路径。沿用 `src/adapter/sandbox/bwrap-masks.ts:559-580` 遮蔽容器后只读绑定的机制，不新增文件服务。

- **Brief**：以所属会话、不可复用的资料实例与版本定位；摘要只校验内容，不授权。按需保留小型不可变快照。同名覆写不漂移，同名同文删除重建也不是旧实例。首期不做跨任务内容去重。
- **上游成果**：未指定轮次只在绑定时取最近完成轮次。文件列表 `[]` 表示已确认无改动，缺失表示未知，截断必须注明。正文、证据和任务报告只取对应完成轮次，缺正文或仅有异常元数据不冒充全文。是否已合并、当前目录位置单独标注，不影响历史内容的固定版本。
- **历史淘汰**：`src/adapter/dsh/local-agent-turn-history.ts:33-34,254-261,281-317` 只保留近期 32 轮。优先复用历史结果；对显式绑定且源记录淘汰后仍需恢复的报告，在绑定时只为消费 run 留必要的脱敏定版副本，能从私有记录完整重建则不重复存。计入消费者存储，后继先取得独立有效来源再释放原任务。不要复制整目录、全局扫描或建引用计数服务。
- **删除与撤销**：正常历史淘汰不同于授权撤销。Brief 显式删除先可靠更新有效身份或撤销标记，再清理物理文件；持久化失败不得返回删除成功。重启不能仅靠目录扫描复活残留。重新授权、恢复和转交均复核实例、会话、内容及当前策略；显式撤销后禁止重新读取，不按同名重新绑定。无法追回已内联文本或承诺现存挂载实时失效。等待在途读取释放且清单提交后才回收私有副本。

### 6.6 恢复与转交只重建一次

[inferred] 统一**历史前缀**：原任务 → 已确认要求和固定资料 → 已有成果、未决项及非用户进度 → 当前工作区证据。前缀不含本次要求；`coldRecoveryPrompt` 与 `buildHandoffPrompt` 各自只追加一次本次输入。进度一律排除用户类 Transcript。明确的后续更正优先，无法判定的矛盾交回父 Agent。

| 路径 | 处理 |
|---|---|
| 原线程有效 | 只发新增输入，必要资料重新核权；不向无关任务广播父会话更新 |
| 无线程 / 原线程过期 | 前者显式重建，后者仅在原生恢复明确不可用且安全、材料完整时回退；必须原线程或结果未知时不得回退 |
| 换执行器 | 转移所有权前校验来源、目标身份、实际 cwd、权限、资料和预算。后继保存原始事实，不递归拼接旧 Handoff。提交失败原任务保留，同一 Worktree 只有一个写者 |
| 已完成但通知丢失 | 只交付已保存结果，不新开模型回合。不明副作用先核对，不自动重演 |

[verified] `src/adapter/dsh/local-agent-executor.ts:62-68` 区分前缀与完整输入；`src/adapter/agents/codex-adapter.ts:238-241,258-276` 与 `src/adapter/agents/agy-adapter.ts:153-162` 组合本次请求。`src/adapter/dsh/local-agent-tools.ts:1388-1400` 与 `src/adapter/dsh/dispatch/handoff-queue.ts:342-389,412-445,491-527` 的交接桥接需传入目标只读视图。`src/core/diff-annotations.ts:288-308` 的二次裁剪只可用于参考内容。

## 7. 四阶段实施顺序

[inferred] 每阶段配自己的回归测试，过验收再推进。Tracker 和调度由同一负责人串行整合，阶段四做跨入口对照而不是第一次测试。

| 阶段 | 独立交付结果 | 停点 |
|---|---|---|
| 1 首派正确 | 核验宿主规则出口；统一预算和来源，消除跨轮污染，预检只读，先授权再渲染，控制资料可见范围 | T1–T4，首次交付可验证，不单独承诺跨重启 |
| 2 续聊与纠偏可靠 | 同步迁移现场控制双方，分离 ready 与接收；最小私有确认信息和队列防重放一起落地 | T5–T7 的续聊与队列部分，未知回执不造成重复提交 |
| 3 恢复与转交一致 | 在同一私有详情补齐定版资料、撤销与归档；统一冷恢复、过期回退与换人，移除用户转录旁路 | T6–T9，旧记录有限恢复，不借转交扩权 |
| 4 实际执行器对照 | 先跑协议夹具，再用可用的 Codex、AGY 抽样真实任务；单列 Generic ACP / OpenCode 实测范围 | T10，区分传输正确、模型遵循和成本，未测不报通过 |

## 8. 验收矩阵与命令

| 编号 | 最小场景 | 判定结果 |
|---|---|---|
| T1 | 5,427 B 中部约束，16 KiB 边界与超一字节，36,027 B、emoji、多附件、80,020 字符任务 | 必需项完整或发送前拒绝；20 KiB 附加块计量准确；展示截断不改变可恢复原文 |
| T2 | 50 轮、checkpoint、无关话题、最简 prompt；规则可查未取；批准计划 >28 KiB | 来源明确，不冒充继承；显式决定优先；大型资料指向完整授权版本或标缺失 |
| T3 | 16+64 根再加资料；无挂载；未提交文档在目标 Worktree 缺失 | 实际可打开所有输出路径，其他任务的私有目录与跨会话路径不可读；不达则内联或拒绝 |
| T4 | t1 文件为空、未知、截断三种；t2 有独有文件。前后引用 t1，执行预检、list 和刷新 | 内联及报告均无 t2 文件；t1 定版内容稳定，实时状态另列；只读预检不删文件 |
| T5 | 已收后断线、明确未发、无能力、旧 false、回执晚到、重复事件、同轮两条同文 | unknown 不自动取消重发或排空；仅 not_sent 可安全回退；不同输入各一次，同一输入不重复 |
| T6 | 旧线程失效 → 新线程 ready → 桥接或模型选择失败；另测提交后断线、旧尝试迟到、必须原线程 | 不把空线程当已恢复；未知暂停；安全恢复前缀一次，旧尝试不改绑定 |
| T7 | 初始 A、确认 B、预检拒绝 C、仅排队 D，随后「继续」，分别抓原生、冷启动及两次转交的请求 | 正常只发新增；重建 A、B、本次各一次，C/D 零次；不嵌套、无权限放宽 |
| T8 | A/B 同版；更新 v4；同名同文重建、物理删除失败后重启；消费方冷归档，上游超过 32 轮 | 旧版不漂移，撤销不复活，不影响另一实例；已固定的 t1 经正常淘汰仍可读，损坏则报缺失 |
| T9 | 同步、异步、归档、发布失败、确认前后崩溃、旧格式、结果已提交但通知丢失 | 不误删、不伪造确认、不重做已完成任务，列表与日志无新增私有正文 |
| T10 | 基线与新版同工作区、模型及权限，对比短派单、长任务、并行改版、纠偏和恢复 | 记录约束违规、重复投递和检索、首个有效操作与总耗时、可取的未缓存输入、存储增长；不可测填未测 |

[verified] 已核对 `package.json:100-109`、`scripts/run-tests.mjs:23-55`。这是**后续实施验证命令**，方案阶段仅核实脚本、套件选择及工具可用性。按阶段选取相关组，不为每步执行全量构建。

```bash
npm run typecheck
npm run test:focus -- delegation-context.test.ts acp-delegated-policy.test.ts
npm run test:focus -- local-agent-codex-rpc.test.ts generic-acp-adapter.test.ts local-agent-tools-v2.test.ts local-turn-policy.test.ts local-agent-phase2.test.ts
npm run test:focus -- octopus-agy-engine.test.ts run-crash-recovery.test.ts local-agent-turn-results.test.ts
```

## 9. 风险、兼容和回滚

- [inferred] onEvent 与 finish 双确认和现场纠偏竞争是最高风险路径，需同步调整 `test/local-agent-phase2.test.ts`。queueActionFromTool 与 queueActionFromUi 共享三态规则，不能一个报告成功另一个失败。外部调用方不能根据普通失败码盲目重发未知输入。
- [inferred] startPreparedTurn 与 startResumedTurn 分别处理首派和增量，都从最终授权结果渲染；coldRecoveryPrompt 与 commitHandoff 同源。无归属的内部维护任务不得借用任意父会话资料。
- [inferred] 改按字节会拒绝旧版可过入口的超限中文；提示如何拆分。把原先“整个会话根已挂载”的断言改为“指定文件可读而无关资料不可读”，不能简单删除现有隔离断言。
- [inferred] 旧记录缺少绑定、版本或正文时标记有限，不伪造恢复；原线程能安全续用则不批量迁移。按阶段回滚，先停写，保存清单、私有详情和定版资料。旧二进制可能忽略新增字段；不明输入先核对、不批量重跑。

## 10. 预计改动与测试锚点

[inferred] 这是实施范围，不表示已修改。其他适配器及沙箱文件是兼容性核查点，只有协议测试证明不足才扩大改动。

| 阶段 | 文件 | 责任点 |
|---|---|---|
| 1/3 | `src/core/delegation-context.ts` | 字节预算、来源、同轮证据与恢复内容 |
| 1/3 | `src/adapter/dsh/delegation-context.ts` | 一次只读解析，按有效读根渲染 |
| 1/3 | `src/adapter/dsh/session-context-store.ts` | 分离目录和固定资料；实例、版本、删除与重启一致 |
| 1 | `src/adapter/dsh/runtime.ts` | 交接指引、批准计划完整性 |
| 1/2 | `src/adapter/dsh/dispatch/tool-registration.ts` | 工具契约、只读列表、未知送达不得报成功 |
| 1/2/3 | `src/adapter/dsh/local-agent-tools.ts` | 授权后渲染、候选线程、队列与回退前缀 |
| 2 | `src/adapter/dsh/local-agent-executor.ts` | 通用现场控制句柄，中断与可选纠偏分离 |
| 2 | `src/adapter/dsh/local-agent-codex-rpc.ts` | RPC 投递三态与接收证据，兼容类型导出 |
| 2 | `src/adapter/agents/generic-acp-adapter.ts` | 保留中断，去掉返回 false 的占位纠偏 |
| 2/3 | `src/adapter/dsh/dispatch/handoff-queue.ts` | 未知停发、定向回退、所有权转移前校验 |
| 2/3 | `src/adapter/dsh/local-agent-tracker.ts` | 按输入确认、私有字段持久化和恢复 |
| 2/3 | `src/adapter/dsh/local-agent-run-store.ts` | 详情中增加可选、带版本的私有恢复字段 |
| 3 | `src/adapter/dsh/local-agent-inputs.ts` | 过滤用户转录旁路，当前要求只追加一次 |
| 3 | `src/core/diff-annotations.ts` | 防止嵌套和二次截断 |

[verified] 以下锚点是实际存在的测试；右栏是拟增补的验收。

| 套件与行号 | 拟验收 |
|---|---|
| `test/delegation-context.test.ts:57-120,343-375,454-485,646-719` | T1–T4、T8：中文、来源、读根、轮次、资料生命周期 |
| `test/acp-delegated-policy.test.ts:126-149,176-199` | T3：额外读根与同会话私有资料负例 |
| `test/local-agent-codex-rpc.test.ts:200-219,303-318,327-331` | T5、T6：接收后断线、未发、ready 后提交失败 |
| `test/generic-acp-adapter.test.ts:394-450` | T5：不支持现场纠偏仍可中断和正常续聊 |
| `test/local-agent-tools-v2.test.ts:63-99` | T5：更新模拟句柄，工具拒绝误报 steered |
| `test/local-turn-policy.test.ts:436-479,510-576,637-680` | T5–T7：过时尝试、账号重试、权限收紧 |
| `test/local-agent-phase2.test.ts:235-259,420-464` | T5、T7：暂停排队，保留两次确认，不含拒绝项 |
| `test/octopus-agy-engine.test.ts:435-471` | T6、T7：模型选择失败、会话过期、原线程限制 |
| `test/run-crash-recovery.test.ts:59-87` | T6、T7、T9：UI 和工具冷启动，原工作区保护 |
| `test/local-agent-turn-results.test.ts:126-152,195-215` | T8、T9：32 轮淘汰、冷归档、已提交结果不重跑 |

## 11. 可复用实施上下文

<details><summary>机器可读交接包（含工作树证据，不是子 Agent 的提示词）</summary>

```yaml
implementation_context:
  task_summary: Octopus 父子 Agent 上下文交接第二版。按首次派单、续聊与纠偏、恢复与转交、实测对照四阶段交付；只完善既有链路。
  acceptance_criteria:
    - 明确要求完整交付，不能交付就明确拒绝。可查询不等于已交付。
    - 没有可靠接收证据不判成功；不自动重放结果未知的输入。
    - 指定历史轮次的证据不混入其他轮次，固定资料不静默漂移。
    - 线程就绪不代表历史已交付，不能把空白线程当成恢复成功。
    - 每次按当前身份和权限交付，历史文本、资料和旧授权都不能扩权。
  evidence_provenance:
    schema_version: 2
    head_commit: cb35f431bdbb6cae0bd8c9c6008eaba1fa5bfac9
    generated_plan_path: docs/plans/2026-12-20-gitnexus-plan-task-context-delivery.md
    global_dirty_digest:
      algorithm: sha256
      canonicalization: gitnexus-evidence-provenance-v2 NUL-framed UTF-8 records
      value: 0a9c85780067d9afcd0764f307b60891e3cee927ee11eaeb5ec7826d10fd82cd
    cited_path_manifest:
      - path: docs/architecture/execution-foundation-adr.md
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:1b0bdcd5e0fca73c9b3c8188dea37e41ee9c6252741172e72ec50fd88279c116
        index_digest: sha256:1b0bdcd5e0fca73c9b3c8188dea37e41ee9c6252741172e72ec50fd88279c116
        worktree_digest: sha256:1b0bdcd5e0fca73c9b3c8188dea37e41ee9c6252741172e72ec50fd88279c116
        untracked_digest: absent
      - path: docs/architecture/platform-evolution-adr.md
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:99ca01375ab52e838ebaa189adef01ae3550ab693d91d91872fd0413d22c44a8
        index_digest: sha256:99ca01375ab52e838ebaa189adef01ae3550ab693d91d91872fd0413d22c44a8
        worktree_digest: sha256:99ca01375ab52e838ebaa189adef01ae3550ab693d91d91872fd0413d22c44a8
        untracked_digest: absent
      - path: package.json
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:8c990e41fd841d525acffcf6267ffc70899379df8928c91f21119aba38373450
        index_digest: sha256:8c990e41fd841d525acffcf6267ffc70899379df8928c91f21119aba38373450
        worktree_digest: sha256:8c990e41fd841d525acffcf6267ffc70899379df8928c91f21119aba38373450
        untracked_digest: absent
      - path: scripts/run-tests.mjs
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:b59cdf65772dfec46fdc0680f2587b54023e63700644155eaab2560f0d7c2ba6
        index_digest: sha256:b59cdf65772dfec46fdc0680f2587b54023e63700644155eaab2560f0d7c2ba6
        worktree_digest: sha256:b59cdf65772dfec46fdc0680f2587b54023e63700644155eaab2560f0d7c2ba6
        untracked_digest: absent
      - path: src/adapter/agents/agy-adapter.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:a854e2a931c4fe7055977a5916dc54d9d213aa27dee72f3b06ede5113952a608
        index_digest: sha256:a854e2a931c4fe7055977a5916dc54d9d213aa27dee72f3b06ede5113952a608
        worktree_digest: sha256:a854e2a931c4fe7055977a5916dc54d9d213aa27dee72f3b06ede5113952a608
        untracked_digest: absent
      - path: src/adapter/agents/codex-adapter.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:d03ea3f36bc2d36d79f7fccce16e9ba326b84cd2e485a1405bcf1bf3ab45f365
        index_digest: sha256:d03ea3f36bc2d36d79f7fccce16e9ba326b84cd2e485a1405bcf1bf3ab45f365
        worktree_digest: sha256:d03ea3f36bc2d36d79f7fccce16e9ba326b84cd2e485a1405bcf1bf3ab45f365
        untracked_digest: absent
      - path: src/adapter/agents/generic-acp-adapter.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:914c8efd9dc5d9dd2b067f90df10dbfa68759906663344059c66353a85908aaf
        index_digest: sha256:914c8efd9dc5d9dd2b067f90df10dbfa68759906663344059c66353a85908aaf
        worktree_digest: sha256:914c8efd9dc5d9dd2b067f90df10dbfa68759906663344059c66353a85908aaf
        untracked_digest: absent
      - path: src/adapter/dsh/delegation-context.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:8720ce4f877c9161aab691c49a017bd81d1de20c52f863a4d6236c42ebd06323
        index_digest: sha256:8720ce4f877c9161aab691c49a017bd81d1de20c52f863a4d6236c42ebd06323
        worktree_digest: sha256:8720ce4f877c9161aab691c49a017bd81d1de20c52f863a4d6236c42ebd06323
        untracked_digest: absent
      - path: src/adapter/dsh/dispatch/handoff-queue.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:817620ae5789e3e87ebcddb3e4989f4cd08d1cd843530db99dc534d4b0379296
        index_digest: sha256:817620ae5789e3e87ebcddb3e4989f4cd08d1cd843530db99dc534d4b0379296
        worktree_digest: sha256:817620ae5789e3e87ebcddb3e4989f4cd08d1cd843530db99dc534d4b0379296
        untracked_digest: absent
      - path: src/adapter/dsh/dispatch/tool-registration.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:7393383a09b3b16cbcd3fdf22c330cb5d9abb2e1318657a6125db8ab763298e2
        index_digest: sha256:7393383a09b3b16cbcd3fdf22c330cb5d9abb2e1318657a6125db8ab763298e2
        worktree_digest: sha256:7393383a09b3b16cbcd3fdf22c330cb5d9abb2e1318657a6125db8ab763298e2
        untracked_digest: absent
      - path: src/adapter/dsh/local-agent-bridge.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:c83fd8bfa6c88fcaeb75238b252abaa5b6f847b8a9a02136a36fafa1185f168a
        index_digest: sha256:c83fd8bfa6c88fcaeb75238b252abaa5b6f847b8a9a02136a36fafa1185f168a
        worktree_digest: sha256:c83fd8bfa6c88fcaeb75238b252abaa5b6f847b8a9a02136a36fafa1185f168a
        untracked_digest: absent
      - path: src/adapter/dsh/local-agent-codex-rpc.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:24045bea62f1ddcda983cf422643a58348a823e2f756bcaf22d47060ea03dd52
        index_digest: sha256:24045bea62f1ddcda983cf422643a58348a823e2f756bcaf22d47060ea03dd52
        worktree_digest: sha256:24045bea62f1ddcda983cf422643a58348a823e2f756bcaf22d47060ea03dd52
        untracked_digest: absent
      - path: src/adapter/dsh/local-agent-executor.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:d948cfb6815e06018cce3ebd7932ec9d4b43aaa3d8ec982c3178561754f133ce
        index_digest: sha256:d948cfb6815e06018cce3ebd7932ec9d4b43aaa3d8ec982c3178561754f133ce
        worktree_digest: sha256:d948cfb6815e06018cce3ebd7932ec9d4b43aaa3d8ec982c3178561754f133ce
        untracked_digest: absent
      - path: src/adapter/dsh/local-agent-inputs.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:f8a04a4c004410cb7ba8ddc168e7a26875f78c4535a3a59b52ca973a46cf5723
        index_digest: sha256:f8a04a4c004410cb7ba8ddc168e7a26875f78c4535a3a59b52ca973a46cf5723
        worktree_digest: sha256:f8a04a4c004410cb7ba8ddc168e7a26875f78c4535a3a59b52ca973a46cf5723
        untracked_digest: absent
      - path: src/adapter/dsh/local-agent-run-store.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:88a27c12b14c8914bdfd267ef2fb164a3d7097de4c8fd07453281daa5a744bf6
        index_digest: sha256:88a27c12b14c8914bdfd267ef2fb164a3d7097de4c8fd07453281daa5a744bf6
        worktree_digest: sha256:88a27c12b14c8914bdfd267ef2fb164a3d7097de4c8fd07453281daa5a744bf6
        untracked_digest: absent
      - path: src/adapter/dsh/local-agent-tools.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:f947503e34174441258a629f5ef2ffc4a7da56d40d084039e9508d8922aa0eae
        index_digest: sha256:f947503e34174441258a629f5ef2ffc4a7da56d40d084039e9508d8922aa0eae
        worktree_digest: sha256:f947503e34174441258a629f5ef2ffc4a7da56d40d084039e9508d8922aa0eae
        untracked_digest: absent
      - path: src/adapter/dsh/local-agent-tracker.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:660bd6e52ca7ef775fd88f4cf00ca7939815e3528410dc78e2ad58ee20e5bb3a
        index_digest: sha256:660bd6e52ca7ef775fd88f4cf00ca7939815e3528410dc78e2ad58ee20e5bb3a
        worktree_digest: sha256:660bd6e52ca7ef775fd88f4cf00ca7939815e3528410dc78e2ad58ee20e5bb3a
        untracked_digest: absent
      - path: src/adapter/dsh/local-agent-turn-history.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:985e50de060caa57b8b071b69bf02e807e98c5966bd446acf60a95e0e039162a
        index_digest: sha256:985e50de060caa57b8b071b69bf02e807e98c5966bd446acf60a95e0e039162a
        worktree_digest: sha256:985e50de060caa57b8b071b69bf02e807e98c5966bd446acf60a95e0e039162a
        untracked_digest: absent
      - path: src/adapter/dsh/runtime.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:3fff34e9e0da2e2d3d935766f05fb97e327297c9f38953ee6e50ac254e61272b
        index_digest: sha256:3fff34e9e0da2e2d3d935766f05fb97e327297c9f38953ee6e50ac254e61272b
        worktree_digest: sha256:3fff34e9e0da2e2d3d935766f05fb97e327297c9f38953ee6e50ac254e61272b
        untracked_digest: absent
      - path: src/adapter/dsh/session-context-store.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:1e759ce2800cbb010c37f964eb0fa39224bee93e29b5ce933b86507dc26b9c69
        index_digest: sha256:1e759ce2800cbb010c37f964eb0fa39224bee93e29b5ce933b86507dc26b9c69
        worktree_digest: sha256:1e759ce2800cbb010c37f964eb0fa39224bee93e29b5ce933b86507dc26b9c69
        untracked_digest: absent
      - path: src/adapter/engines/agy/runtime/delegated-runner.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:0544320e240f09bc065e23c592042e7ba7ee7329ae0443ec45ed58c1891cf214
        index_digest: sha256:0544320e240f09bc065e23c592042e7ba7ee7329ae0443ec45ed58c1891cf214
        worktree_digest: sha256:0544320e240f09bc065e23c592042e7ba7ee7329ae0443ec45ed58c1891cf214
        untracked_digest: absent
      - path: src/adapter/sandbox/bwrap-masks.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:58d33ce4dc39981474f086c2ce631115adab7ade9834a3d8b618bfca3a680d7d
        index_digest: sha256:58d33ce4dc39981474f086c2ce631115adab7ade9834a3d8b618bfca3a680d7d
        worktree_digest: sha256:58d33ce4dc39981474f086c2ce631115adab7ade9834a3d8b618bfca3a680d7d
        untracked_digest: absent
      - path: src/adapter/sandbox/path-policy.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:033c197c18a78d13a43a7a16910704e56d76b4406abc4a3874d8e3199831d55d
        index_digest: sha256:033c197c18a78d13a43a7a16910704e56d76b4406abc4a3874d8e3199831d55d
        worktree_digest: sha256:033c197c18a78d13a43a7a16910704e56d76b4406abc4a3874d8e3199831d55d
        untracked_digest: absent
      - path: src/core/delegation-context.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:9b3075116c4b491f7cb1191cb01a566c16fc0f0d27aff68af9549fc6503add00
        index_digest: sha256:9b3075116c4b491f7cb1191cb01a566c16fc0f0d27aff68af9549fc6503add00
        worktree_digest: sha256:9b3075116c4b491f7cb1191cb01a566c16fc0f0d27aff68af9549fc6503add00
        untracked_digest: absent
      - path: src/core/delegation.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:b0d5428e2eb3f732d44b0b4bb1e92b276a40a64c01e68b760b5b1f31b3635033
        index_digest: sha256:b0d5428e2eb3f732d44b0b4bb1e92b276a40a64c01e68b760b5b1f31b3635033
        worktree_digest: sha256:b0d5428e2eb3f732d44b0b4bb1e92b276a40a64c01e68b760b5b1f31b3635033
        untracked_digest: absent
      - path: src/core/diff-annotations.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:637789de6363f4c0498eb438c63a2212c9a48f91b567ac9939ff1ae397e47fcd
        index_digest: sha256:637789de6363f4c0498eb438c63a2212c9a48f91b567ac9939ff1ae397e47fcd
        worktree_digest: sha256:637789de6363f4c0498eb438c63a2212c9a48f91b567ac9939ff1ae397e47fcd
        untracked_digest: absent
      - path: src/core/local-agent-runs.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:86f67d71611ae97af3270e0b04d6d7a24aabecc01a935341ac44bad50dc76902
        index_digest: sha256:86f67d71611ae97af3270e0b04d6d7a24aabecc01a935341ac44bad50dc76902
        worktree_digest: sha256:86f67d71611ae97af3270e0b04d6d7a24aabecc01a935341ac44bad50dc76902
        untracked_digest: absent
      - path: test/acp-delegated-policy.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:43cc50c79acf295f2efe86109473f23bc1e757a27b68272ae46a931a3e44e4df
        index_digest: sha256:43cc50c79acf295f2efe86109473f23bc1e757a27b68272ae46a931a3e44e4df
        worktree_digest: sha256:43cc50c79acf295f2efe86109473f23bc1e757a27b68272ae46a931a3e44e4df
        untracked_digest: absent
      - path: test/delegation-context.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:390fccb224250e968fc608d749ab8c6cef5b2f999d40d81dc0eb575e1d003ef9
        index_digest: sha256:390fccb224250e968fc608d749ab8c6cef5b2f999d40d81dc0eb575e1d003ef9
        worktree_digest: sha256:390fccb224250e968fc608d749ab8c6cef5b2f999d40d81dc0eb575e1d003ef9
        untracked_digest: absent
      - path: test/generic-acp-adapter.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:933eaaa4570d2c70459156e38642644084bc3f6f6ea1fd843af85553be95fac1
        index_digest: sha256:933eaaa4570d2c70459156e38642644084bc3f6f6ea1fd843af85553be95fac1
        worktree_digest: sha256:933eaaa4570d2c70459156e38642644084bc3f6f6ea1fd843af85553be95fac1
        untracked_digest: absent
      - path: test/local-agent-codex-rpc.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:3c788b98acdd83f9a1485124a6a6868f6d23dc0f470163e3b20bcbe6a46c6d86
        index_digest: sha256:3c788b98acdd83f9a1485124a6a6868f6d23dc0f470163e3b20bcbe6a46c6d86
        worktree_digest: sha256:3c788b98acdd83f9a1485124a6a6868f6d23dc0f470163e3b20bcbe6a46c6d86
        untracked_digest: absent
      - path: test/local-agent-phase2.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:724a93687b35f69e2e22d095b3d7a00dd37534fc7d512f18f93a60cb86524fad
        index_digest: sha256:724a93687b35f69e2e22d095b3d7a00dd37534fc7d512f18f93a60cb86524fad
        worktree_digest: sha256:724a93687b35f69e2e22d095b3d7a00dd37534fc7d512f18f93a60cb86524fad
        untracked_digest: absent
      - path: test/local-agent-tools-v2.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:ea48332388d8d8ad424298d16bd844e69d824f9bc73132012226195069a530c6
        index_digest: sha256:ea48332388d8d8ad424298d16bd844e69d824f9bc73132012226195069a530c6
        worktree_digest: sha256:ea48332388d8d8ad424298d16bd844e69d824f9bc73132012226195069a530c6
        untracked_digest: absent
      - path: test/local-agent-turn-results.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:124a8cc8ed249a66c679012d0bb51917ccf99c01c94c6d2a511e93030c0edb2f
        index_digest: sha256:124a8cc8ed249a66c679012d0bb51917ccf99c01c94c6d2a511e93030c0edb2f
        worktree_digest: sha256:124a8cc8ed249a66c679012d0bb51917ccf99c01c94c6d2a511e93030c0edb2f
        untracked_digest: absent
      - path: test/local-turn-policy.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:3d9f1fc9a68a45783ba3a45444cf6b6df7d07df1448d3f5c143fe38e6c35cb6b
        index_digest: sha256:3d9f1fc9a68a45783ba3a45444cf6b6df7d07df1448d3f5c143fe38e6c35cb6b
        worktree_digest: sha256:3d9f1fc9a68a45783ba3a45444cf6b6df7d07df1448d3f5c143fe38e6c35cb6b
        untracked_digest: absent
      - path: test/octopus-agy-engine.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:89139552fa4a3da1042d4bbbef5f0e1d0b95d2acd0f2fa76ba9d0196f7b161ec
        index_digest: sha256:89139552fa4a3da1042d4bbbef5f0e1d0b95d2acd0f2fa76ba9d0196f7b161ec
        worktree_digest: sha256:89139552fa4a3da1042d4bbbef5f0e1d0b95d2acd0f2fa76ba9d0196f7b161ec
        untracked_digest: absent
      - path: test/run-crash-recovery.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:fae0c8807fd5fedd20538ad857b26f573d95b910c8be8bf3a07599935f63712f
        index_digest: sha256:fae0c8807fd5fedd20538ad857b26f573d95b910c8be8bf3a07599935f63712f
        worktree_digest: sha256:fae0c8807fd5fedd20538ad857b26f573d95b910c8be8bf3a07599935f63712f
        untracked_digest: absent
  primary_symbols:
    - symbol: resolveTurnDelegatedContext
      file: src/adapter/dsh/delegation-context.ts
      lines: 152-316
      role: 一次解析与选择准确证据
    - symbol: buildDelegatedContextBlock
      file: src/core/delegation-context.ts
      lines: 520-701
      role: 必要项优先及字节核算
    - symbol: runQueueActionFromUi
      file: src/adapter/dsh/dispatch/handoff-queue.ts
      lines: 146-294
      role: 区分现场纠偏结果
    - symbol: confirmTurnPrompt
      file: src/adapter/dsh/local-agent-tracker.ts
      lines: 788-797
      role: 按输入身份幂等确认
    - symbol: formatDelegatedContextForRecovery
      file: src/core/delegation-context.ts
      lines: 714-727
      role: 冷恢复与转交共用材料
  related_symbols:
    - symbol: startPreparedTurn
      relationship: CALLS
      relevance: 首次派单与引用预检
    - symbol: startResumedTurn
      relationship: CALLS
      relevance: 续聊上下文和冷恢复
    - symbol: commitHandoff
      relationship: CALLS
      relevance: 转交组装
    - symbol: coldRecoveryPrompt
      relationship: CALLS
      relevance: 冷启动
    - symbol: finish
      relationship: CALLS
      relevance: 完成回调补确认
    - symbol: onEvent
      relationship: CALLS
      relevance: 执行事件首确认
    - symbol: queueActionFromTool
      relationship: CALLS
      relevance: 工具入口
    - symbol: queueActionFromUi
      relationship: CALLS
      relevance: UI 入口
    - symbol: CodexLiveTurnHandle
      relationship: type-of
      relevance: 历史类型兼容
    - symbol: runCodexRpcTask
      relationship: delivery
      relevance: 区分未发与回执丢失
    - symbol: SessionContextStore
      relationship: storage
      relevance: 资料和任务视图分离
    - symbol: StoredRun
      relationship: storage
      relevance: 私有详情
    - symbol: LocalAgentExecutionRequest
      relationship: type-of
      relevance: 通用控制类型
    - symbol: recordTurnEvent
      relationship: delivery
      relevance: ready 只登记候选线程
    - symbol: executeResumedTurn
      relationship: delivery
      relevance: 按有效绑定选择续聊
    - symbol: openTurnBridge
      relationship: delivery
      relevance: 最终准入的读根
    - symbol: buildHandoffPrompt
      relationship: delivery
      relevance: 转交不嵌套旧包装
    - symbol: buildDirectory
      relationship: storage
      relevance: 发现不清理
    - symbol: prepareResume
      relationship: storage
      relevance: 入场不是确认
    - symbol: enqueuePrompt
      relationship: storage
      relevance: 排队未送达
  execution_path:
    - 解析当前会话输入，绑定指定完成轮次，不产生副作用
    - 核实有效授权和目标工作区后渲染，检查最终 UTF-8 预算
    - 投递并记录：accepted 确认、not_sent 才允许回退、unknown 暂停核对
    - 原线程只追加本次输入；重建从原文、确认项、固定资料与非用户进度生成
    - 交接先验权限后转移工作区；已有结果只重交付
  pdg_constraints:
    - description: changedFiles 在本块内选取及组装
      affected_statements:
        - src/adapter/dsh/delegation-context.ts:226
        - src/adapter/dsh/delegation-context.ts:241
      implementation_consequence: 空列表或未知都不允许回退当前快照
    - description: 现场句柄进入布尔判断
      affected_statements:
        - src/adapter/dsh/dispatch/handoff-queue.ts:247
        - src/adapter/dsh/dispatch/handoff-queue.ts:252
      implementation_consequence: 穷举返回三态，禁止将对象当布尔值
    - description: 首轮和过时轮次提前退出，当前取最后输入
      affected_statements:
        - src/adapter/dsh/local-agent-tracker.ts:789
        - src/adapter/dsh/local-agent-tracker.ts:791
        - src/adapter/dsh/local-agent-tracker.ts:793
        - src/adapter/dsh/local-agent-tracker.ts:794
      implementation_consequence: 保留轮次保护，按逻辑输入确认，首轮独立处理
  architectural_patterns:
    - pattern: 纯核心与宿主分层
      example_location: docs/architecture/platform-evolution-adr.md:26-37
      usage_guidance: 核心只处理数据；文件、授权和线程交付在适配层完成。
    - pattern: 私有详情与公开快照分离
      example_location: src/adapter/dsh/local-agent-run-store.ts:9-12
      usage_guidance: 新字段附在 StoredRun，不在公共快照复制全文。
    - pattern: 受保护的会话资料视图
      example_location: src/adapter/sandbox/bwrap-masks.ts:559-580
      usage_guidance: 遮蔽后只读暴露允许资料，不能把宿主存储目录整体开放。
  files_to_modify:
    - file: src/core/delegation-context.ts
      phase: 1/3
      symbols:
        - parseInlineContext
        - buildDelegatedContextBlock
        - formatDelegatedContextForRecovery
      intended_change: 字节预算、来源、同轮证据与恢复内容
    - file: src/adapter/dsh/delegation-context.ts
      phase: 1/3
      symbols:
        - extractParentSessionMessages
        - resolveTurnDelegatedContext
      intended_change: 一次只读解析，按有效读根渲染
    - file: src/adapter/dsh/session-context-store.ts
      phase: 1/3
      symbols:
        - SessionContextStore
        - buildDirectory
        - ensureRunProjection
        - writeBrief
        - deleteBrief
      intended_change: 分离目录和固定资料；实例、版本、删除与重启一致
    - file: src/adapter/dsh/runtime.ts
      phase: "1"
      symbols: []
      intended_change: 交接指引、批准计划完整性
    - file: src/adapter/dsh/dispatch/tool-registration.ts
      phase: 1/2
      symbols: []
      intended_change: 工具契约、只读列表、未知送达不得报成功
    - file: src/adapter/dsh/local-agent-tools.ts
      phase: 1/2/3
      symbols:
        - startPreparedTurn
        - startResumedTurn
        - openTurnBridge
        - recordTurnEvent
        - executeResumedTurn
      intended_change: 授权后渲染、候选线程、队列与回退前缀
    - file: src/adapter/dsh/local-agent-executor.ts
      phase: "2"
      symbols:
        - LocalAgentExecutionRequest
      intended_change: 通用现场控制句柄，中断与可选纠偏分离
    - file: src/adapter/dsh/local-agent-codex-rpc.ts
      phase: "2"
      symbols:
        - CodexLiveTurnHandle
        - runCodexRpcTask
      intended_change: RPC 投递三态与接收证据，兼容类型导出
    - file: src/adapter/agents/generic-acp-adapter.ts
      phase: "2"
      symbols:
        - createGenericAcpAdapter
      intended_change: 保留中断，去掉返回 false 的占位纠偏
    - file: src/adapter/dsh/dispatch/handoff-queue.ts
      phase: 2/3
      symbols:
        - runQueueActionFromUi
        - commitHandoff
      intended_change: 未知停发、定向回退、所有权转移前校验
    - file: src/adapter/dsh/local-agent-tracker.ts
      phase: 2/3
      symbols:
        - prepareResume
        - confirmTurnPrompt
        - finish
        - enqueuePrompt
      intended_change: 按输入确认、私有字段持久化和恢复
    - file: src/adapter/dsh/local-agent-run-store.ts
      phase: 2/3
      symbols:
        - StoredRun
      intended_change: 详情中增加可选、带版本的私有恢复字段
    - file: src/adapter/dsh/local-agent-inputs.ts
      phase: "3"
      symbols:
        - coldRecoveryPrompt
      intended_change: 过滤用户转录旁路，当前要求只追加一次
    - file: src/core/diff-annotations.ts
      phase: "3"
      symbols:
        - buildHandoffPrompt
      intended_change: 防止嵌套和二次截断
  tests:
    - file: test/delegation-context.test.ts
      scenarios:
        - T1–T4、T8：中文、来源、读根、轮次、资料生命周期
    - file: test/acp-delegated-policy.test.ts
      scenarios:
        - T3：额外读根与同会话私有资料负例
    - file: test/local-agent-codex-rpc.test.ts
      scenarios:
        - T5、T6：接收后断线、未发、ready 后提交失败
    - file: test/generic-acp-adapter.test.ts
      scenarios:
        - T5：不支持现场纠偏仍可中断和正常续聊
    - file: test/local-agent-tools-v2.test.ts
      scenarios:
        - T5：更新模拟句柄，工具拒绝误报 steered
    - file: test/local-turn-policy.test.ts
      scenarios:
        - T5–T7：过时尝试、账号重试、权限收紧
    - file: test/local-agent-phase2.test.ts
      scenarios:
        - T5、T7：暂停排队，保留两次确认，不含拒绝项
    - file: test/octopus-agy-engine.test.ts
      scenarios:
        - T6、T7：模型选择失败、会话过期、原线程限制
    - file: test/run-crash-recovery.test.ts
      scenarios:
        - T6、T7、T9：UI 和工具冷启动，原工作区保护
    - file: test/local-agent-turn-results.test.ts
      scenarios:
        - T8、T9：32 轮淘汰、冷归档、已提交结果不重跑
  verification_commands:
    - npm run typecheck
    - npm run test:focus -- delegation-context.test.ts acp-delegated-policy.test.ts
    - npm run test:focus -- local-agent-codex-rpc.test.ts generic-acp-adapter.test.ts local-agent-tools-v2.test.ts local-turn-policy.test.ts local-agent-phase2.test.ts
    - npm run test:focus -- octopus-agy-engine.test.ts run-crash-recovery.test.ts local-agent-turn-results.test.ts
  risks:
    - 纠偏重复提交、队列自动重放
    - 新线程已建立但未收到任务
    - 错轮、资料重建复活及归档时误删
    - 超限、读根收紧或恢复不完整
    - 旧版本写回和并发清理
  assumptions:
    - 接收信号强度依协议而异：用 T5/T6 故障夹具核实；无法确证按 unknown。
    - 只读任务视图需在实际隔离环境验证：T3 尝试允许与禁止的读取；不能证明可达时内联或拒绝。
    - T8/T9/T10 记录活跃及归档字节、写放大与耗时；没有测量前不假定节约成本。
  open_questions:
    - 宿主是否提供带作用域、可授权的规则正文导出？阶段一复核，未证实就显式下发。
    - 原生 Fork 在兼容身份和沙箱下能否复用上下文及缓存？不阻塞首期。
  avoid:
    - Do not repeat full repository discovery
    - Do not replace established patterns without evidence
    - 不解析宿主私有记忆或系统提示，不自动广播，不增加配置或摘要模型。
    - 不按执行器名称写调度特判，不以历史扩权，不重放未知投递。
    - 不引入第二套任务历史、跨任务内容去重、全局引用计数或模拟 Fork。
    - 不可把完整计划硬塞进 28 KiB Brief，不以资料摘要当作授权凭据。
```

</details>

## 12. 假设、开放问题与延后项

- [assumed] 接收信号强度依协议而异：用 T5/T6 故障夹具核实；无法确证按 unknown。
- [assumed] 只读任务视图需在实际隔离环境验证：T3 尝试允许与禁止的读取；不能证明可达时内联或拒绝。
- [assumed] T8/T9/T10 记录活跃及归档字节、写放大与耗时；没有测量前不假定节约成本。

- 宿主是否提供带作用域、可授权的规则正文导出？阶段一复核，未证实就显式下发。
- 原生 Fork 在兼容身份和沙箱下能否复用上下文及缓存？不阻塞首期。

- [inferred] 不做跨任务内容去重、全局引用计数、独立历史服务、自动摘要、全局广播、专用 MCP 文件服务或独立管理面板。以 T10 的证据决定是否重新评估。
- [verified] 当前未提供直接读取 GitNexus 资源的接口，FTS 不可用，流程有采样上限。通过精确符号、影响与 PDG 查询定位，结合源码和审查时的内存探针补证；未进行真实断网、沙箱隔离和跨模型效果实验。

## 13. 完成定义

- [ ] T1–T9 确定性用例及类型检查通过，无必要约束静默丢失、错轮、越权或未知输入自动重放。
- [ ] 正常续聊、冷恢复、过期回退、换执行器均有目标请求证据；旧格式、归档、写盘失败和权限收紧不绕过保护。
- [ ] T10 留存对照记录，按执行器标明通过、失败、未测。未实测的能力不宣称已支持，不承诺未经测量的成本降幅。
- [ ] 保留对外工具形状，不增加用户配置、额外模型调用、独立历史库或按执行器名称编写的调度分支。私有资料可解释、可回收，交接包与正文一致。
