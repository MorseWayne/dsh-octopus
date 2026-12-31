# DSH Octopus 本地派单架构

DSH 0.4.1-alpha.1 提供主会话、工具执行、权限和设置。Octopus 仅向本地适配器派单。DSH 自带 Team 模式由宿主管理，插件不会创建看板任务或改写宿主委派。

> 架构决策与分层守卫索引：安全与执行底座见 [ADR-0001](architecture/execution-foundation-adr.md)；分层治理、通用 ACP 适配与前端单轨统一见 [ADR-0002](architecture/platform-evolution-adr.md)（静态约束由 [layering.test.ts](../test/layering.test.ts) 守护）。历史横向对比快照见 [2026-12 多 Agent 工作台调研快照](research/2026-12-multi-agent-orchestrator-landscape.zh.md)（`verified_at: 2026-12-16`，**选型或升级前须按文档锚点复核上游最新状态**）。

## 选路和迁移

- 聊天统一使用 `local_agent_delegate`。工作台预演与派单共用 [prepareRoute](../src/adapter/dsh/local-agent-tools.ts) 和 [本地候选排序](../src/core/local-agents.ts)。启用状态、自动参与、账号授权和写入权限分别校验。
- [V3 读取](../src/core/routing-policy.ts)兼容原优先级，保留本地候选。仅有原生目标时用 `needsLocalTarget` 暂停自动派单，避免误中更宽的规则。原生首选下的 OpenCode 登录或账号备选须经用户确认。只有显式保存才写回，旧 Team 记录不重放。
- 原生和 PTC 工具均由宿主管理。插件保留根会话身份、执行主机、目录、工具撤权和回执校验。配置保存时，仅当本地派单入口需要显示或隐藏才批量刷新工具。新会话和预设变更单独刷新。定期维护独立于合入。
- 共享工具目录先按已知名称和 MCP 服务分组。选择“按来源插件分组”后，请求才携带 `origins=1` 并解析函数来源。来源信息仅影响展示。
- Web 通过 `sessionPanelActivities` 订阅当前会话。原生 `local-agents` 活动行负责计时、折叠、详情、跳转与停止确认。`local-agent-review` 单独展示工作树验收、合并记录和仅审阅的修改。
- 续改、取消和查收绑定原任务与轮次。总控通过 `local_agent_worktree` 查看所属会话的工作树，合入和丢弃操作需通过宿主权限和工作树状态校验。

## 工具展示与使用记录

- [总控注册表](../src/adapter/dsh/coordinator-preset.ts)在系统提示词组装时按 DSH 的 `ToolStep` 固定可共享定义。共享桥按当前作用域、原始定义身份及实时共享策略重新校验，展示偏好不参与任务指纹。
- [展示策略](../src/core/lazy-tool-policy.ts)供设置草稿和总控共用。手动按需激活跟随 `turnBoundaryOf` 返回的轮次，工具执行与审批继续由 DSH 负责。
- [调用统计](../src/adapter/dsh/tool-usage.ts)用 `sessionData` 增量汇总事件。旧版可忽略记录只读。共享桥和 AGY 发布计数使用 [DSH 存储领域](architecture/bridge-usage-adr.md)，不再追加会话事件。通过同源设置路由按需读取，跨会话使用 `sessionQuery` 的目录过滤和只读观察，跳过继承事件，读取完成后释放观察对象。

- [统一管理](../src/adapter/dsh/tool-management.ts)从已注册工具生成只读清单。会话工具只能按当前所有者作用域查询，目录和草稿不参与授权。前端复用设置草稿和版本冲突保护。预览使用同源 `POST /api/octopus/host-tools?exposure=…`，只返回摘要。
- [AGY 预检和预览](../src/adapter/engines/agy/mcp/display.ts)使用相同的 MCP 声明和预算计算。每次新请求按最终直接声明判断是否可以复用空闲连接。桥接成功响应 `tools/list` 后记录发布摘要。目录更新沿用提示词更新路径。现有 ACP 权限策略和运行时工具身份校验继续独立执行。

[宿主探针](../src/adapter/dsh/host-tool-probes.ts)只在已审查的 DSH 版本读取工具层与注册表。总控、PTC、原生及显式启用的 Lazy 注册表按身份分类，预演和派单共用候选来源。未知挂载不提供额外技能目录。审批后重验定义，技能读取授权失效时中止使用该授权的执行。

## 数据看板的模型用量和成本

- 同源认证接口 `GET /api/octopus/analytics` 按 `runId` 合并[统计账本](../src/adapter/dsh/analytics-store.ts)与实时快照。使用任务记录的模型 ID，缺失时归入 `unknown`。续聊的累计用量归在任务开始日。任务数与供应商 API 请求数分别统计。
- `range=today` 取 DSH 主机自然日，`1d` 保留滚动 24 小时。`range=custom&from=2026-12-01&to=2026-12-07` 包含首尾两天，起止相同可查单日。自定义区间最多 3660 天以限制趋势分桶开销。超过 120 天的趋势按周聚合，`daily` 仍按有任务的自然日返回模型明细。浏览器按返回的 `timeZone` 标注日期。`model`、`agent` 和 `project` 同时作用于当前区间和等长对比期。工作区健康与 AGY 账号用量沿用各自的数据源和窗口。
- 输入包含未命中输入、缓存读和缓存写，输出包含普通输出和推理。每个独立分项只计一次。仅有总量的旧记录保留总量，无法归类的部分单列。看板按模型 ID 精确匹配[内置单价](../src/core/analytics-cost.ts)，用同一版价格重算所选历史数据，无额外存储或联网查询。
- 估算基于 2026-12-29 核对的 [OpenAI](https://developers.openai.com/api/docs/pricing) 与 [Gemini](https://aistudio.google.com/docs/pricing) 标准文本价格，单位为美元/百万 Token。OpenAI 采用短上下文和 30 分钟缓存写入价，Gemini 隐式写入按普通输入价。任务账本缺少逐请求上下文长度、缓存保留期、速度档位和实际扣款。估算不含订阅、工具费用或折扣。未匹配价格、未上报或分项与总量不一致的任务不计价。`pricedRuns` 表示覆盖的任务数，完全无法估算时 `estimatedCostUsd` 为 `null`。

## 手动合入与恢复

[共享契约](../src/core/manual-merge.ts)通过需认证、同源的 `POST /api/octopus/worktrees/manual-merge` 暴露。[手动合入服务](../src/adapter/dsh/manual-merge.ts)按会话、任务、轮次从 tracker 获取工作树。每个成员都要核对用户权限、写入边界、目录身份、原生登记及未完成日志。离线会话只读已保存状态，不能确认时拒绝写入。

- `targets` 列出已有本地分支。`preflight` 只接受同一 Git 公共目录、同一完整目标引用下的 1–100 个成员。在临时对象库和私有索引中构造一个 squash 候选，绑定成员快照、目标提交和说明。只读审查用记录的工作树基线，支持无默认分支与部分暂存，按快照分页。部分暂存不能提交。
- `commit` 在仓库锁内复验并记录同步计划，使用一次 Git 比较并交换更新分支。冲突阻止整组发布。合入不运行模型、项目脚本或自动补修。客户端在当前标签页保留未知结果的成员和目标，关闭弹窗后可核对原批次。
- [检出同步](../src/adapter/dsh/checkout-sync.ts)在安装或用户刷新对账时仅续做能证明已发布的同步。目标、身份或文件前像无法核实时保留日志。只有提交号的旧记录无法重建文件前像。旧备份需用户明确确认 `restore_backups`。恢复不重新发布或自动回退。
- 合入成功后，来源工作树进入[统一保留期](architecture/dsh-octopus.md#会话与工作树生命周期)。旧的合入清理偏好不再生效，界面不得自动调用显式 `cleanup` 跳过保留期。到期回收和手动清理均须逐成员核对成功批次凭据、实际目标、来源 HEAD、树、索引和所有权。清理失败不撤销合入，部分完成情况可在任务历史核查。

## 本机 CLI Agent 协同（Codex / AGY / OpenCode / Generic ACP）

`local_agent_status`、`local_agent_delegate`、`local_agent_result`、`local_agent_cancel` 与 `local_agent_worktree` 共用本机调度与任务记录，独立于 DSH 原生子助手及 `jobs`。后台派单立即返回任务回执，普通对话可进入 `idle`，结果通过完成通知与 `wakeOnResult` 唤醒会话。

[轮次结束钩子](../src/adapter/dsh/goal-turn-hold.ts)使用 DSH `agent/turn-stopping` 处理两类等待。激活的 Goal 可以等待本会话的后台任务结算。Mnemon 将读取视图固定在宿主轮次上，因此通过委派工具启动的 Worker 在准备共享桥接时先保护派发轮次，桥接就绪后仅在仍有 Mnemon 只读授权时保留等待。此时总控可能显示运行中，等待本身不发起模型请求。用户输入或有效通知可立即唤醒总控，取消、权限撤销和任务结束会释放对应等待。若原轮次结束，桥接撤销剩余记忆授权，旧 Worker 无权使用新轮次的视图。工作台在空闲会话直接启动的任务没有派发轮次可保留。

所有投递、分页与 AGY 反向 MCP 内联预算统一收敛于 [local-agent-delivery.ts](../src/core/local-agent-delivery.ts)（普通通知正文内联 16 KiB、AGY 反向 MCP 9,600 B 与分页 8 KiB、非 AGY 总控分页 28 KiB、直连分页 64 KiB）。

- [检测](../src/adapter/dsh/local-agent-discovery.ts)读取已保存的配置。[诊断](../src/core/executor-diagnostics.ts)区分草稿、实际路径、身份和额度。Codex、通用 ACP 使用通用命令路径。内置 [AGY 引擎](../src/adapter/engines/agy/engine.ts)只读取自身的 `agyBin`，按模型组检查额度。
- [场景路由](../src/ui/ScenarioRoutes.tsx)管理内置代理的自动参与设置。Codex 和 AGY 默认参与。通用 ACP 代理在各自的配置卡中开启自动路由。指定代理或设置场景主备时仍须通过能力与权限校验。
- [工作方式](../src/ui/LocalAgentsPanel.tsx)统一设置 Codex、AGY 和 OpenCode 的全局写入策略 `writePolicy`。代理启用、账号管理和派单共享工具仍在「代理与账号」，AGY 引擎设置独立保存。
- [公共选号](../src/core/local-agents.ts)先检查可用性和任务要求。若一个账号 ID 仍匹配多个代理，必须指定代理。原地续聊保留原绑定，原先用本机 CLI 或免密的任务不会切到新增账号。Codex 账号的变更独立于路由草稿，成功后使检测缓存失效。
- [Codex](../src/adapter/agents/codex-account-adapter.ts) 保留本机 CLI 环境。新增 ChatGPT 账号通过[设备登录](../src/adapter/dsh/codex-accounts.ts)使用独立的 `HOME` 和 `CODEX_HOME`，由 Codex 保存凭据，不沿用本机自定义服务或 MCP 配置。启用后可参与自动选号。[账号存储](../src/adapter/dsh/codex-account-store.ts)校验命令路径，[app-server](../src/adapter/dsh/local-agent-codex-rpc.ts) 连接复核登录身份，支持原生续聊、插话、中断与可用的 Fast 档。
- [OpenCode](opencode.zh.md) 使用通用 ACP 模板。探测使用临时工作区和临时状态。正式执行按代理 ID 隔离持久化目录，工作树和续跑共享同一代理的数据库。
- [统一 OS 沙箱与安全边界](../SECURITY.md)（决策详见 [ADR-0001](architecture/execution-foundation-adr.md)；历史横向调研基线见 [2026-12 沙箱与底座调研快照](research/2026-12-agent-sandbox-landscape.zh.md)，选型或升级前须按文档锚点复核上游最新状态）：Linux 下通过 `AgentConfinement`（`bwrap`）实施单点文件系统与凭据隔离；在 `octopus/*` 链接工作树中默认采用 `safe-commit` 策略——`<main>/.git` 整体只读，仅将当前工作树元数据、对象库及 `refs/heads/octopus` / `logs/refs/heads/octopus` 选择性开放可写（Codex 同步复用同一 `resolveSafeWorktreeGitWritableDirs` 白名单），锁定 `<worktree>/.git`、`<main>/.git/config`、`<main>/.git/hooks`、`HEAD`、`index`、`packed-refs` 与主分支引用，既支持工作树内正常本地 `git add` / `git commit`，又由内核阻断越权篡改。
- [AGY 会话池](../src/adapter/engines/agy/runtime/session-pool.ts)根据上游地区拒绝响应暂停对应账号。默认冷却 60 秒，按账号清除。登录身份和配额查询仍使用账号的代理配置。
- [AGY 新任务换号](../src/adapter/dsh/local-agent-tools.ts)：发送提示后，只有本轮原生记录确认项目已达消费上限、且任务尚未执行，才允许自动改用另一个合规项目的账号重试一次。[拒绝判定](../src/adapter/engines/agy/acp/turn-outcome.ts)要求全新的轨迹只有用户输入和错误两步，且原生错误的消息、状态和 HTTP 429 相符；格式变更或字段冲突时停止自动换号。等待凭据期间，若同项目被另一个任务确认耗尽且这是唯一阻断原因，也可以换号。换号保留模型、推理档位、权限和工作区，同时轮换工具桥凭据，拒绝来自上一次尝试的迟到请求。指定账号、严格绑定、续跑、取消、已有执行迹象或证据不完整时不重放。普通 429 或回复里出现相同报错文字都不够。
- [AGY 项目冷却](../src/adapter/engines/agy/runtime/account-pool.ts)：项目消费上限影响同一 GCP 项目下的全部账号和模型，不影响其他项目。优先使用服务端提供的有效恢复时间（单次最多 24 小时）；未提供时暂停 1 小时再允许尝试，不代表预算已重置。手动清除任一相关账号的冷却也会解除这一项目的共享限制。冷却仅保存在进程内，普通限流仍按账号和模型大类退避。
- [委派权限](../src/adapter/acp/delegated-policy.ts)与场景路由独立。主会话 Auto 保留宿主凭据遮蔽，AGY 和通用 ACP 按本轮边界处理权限请求。
- [Codex RPC](../src/adapter/dsh/local-agent-codex-rpc.ts) 仅在所属 DSH 会话的有效预设为 `auto` 且外层 Bubblewrap 完整生效时，向 `thread/start`、`thread/resume` 和 `turn/start` 传入 `approvalPolicy: on-request` 与 `approvalsReviewer: auto_review`。线程未确认这两个字段时停止发送提示。其他预设和无外层沙箱时使用 `never`。代审由 Codex 内部执行，Octopus 记录 `item/autoApprovalReview/*` 的状态并按本轮 `reviewId` 去重，拒绝次数进入 `receipt.policyDenials`。
- [每轮共享工具](../src/adapter/dsh/local-agent-bridge.ts)保留 DSH 执行守卫。Codex、AGY 与支持 MCP 的通用 ACP 代理 统一通过回环 HTTP 或 [stdio 转发](../src/adapter/dsh/local-agent-stdio-bridge.ts)连接本轮工具桥。直接工具和按需网关 `dsh_discover_tools`、`dsh_call_tool` 受[共享策略](../src/core/host-tool-policy.ts)限制，撤销后本轮不能再调用或接收在途结果。
- [通用 ACP v1 适配器](../src/adapter/agents/generic-acp-adapter.ts)（配置契约与开源 CLI 一键模板见 [generic-acp.ts](../src/core/generic-acp.ts)，管理界面见 [GenericAcpPanel.tsx](../src/ui/features/agents/GenericAcpPanel.tsx)）：基于同一 `AgentConfinement` 与 [src/adapter/acp/](../src/adapter/acp/) 底座，通过 `localAgents.customAcpAgents` 动态注册并热同步任意遵循标准 ACP v1（JSON-RPC over stdio）的本机 CLI（内置 OpenCode / Gemini CLI / Goose / Custom ACP CLI 命令模板，暂不接入 Claude Code），仅透传最小安全基础环境与显式 `envAllowlist`。
- [本机任务](../src/adapter/dsh/local-agent-tools.ts)（工具注册、交接队列与路由动作已拆入 [src/adapter/dsh/dispatch/](../src/adapter/dsh/dispatch/)）使用[统一执行接口](../src/adapter/dsh/local-agent-executor.ts)。[内置 AGY](../src/adapter/agents/agy-adapter.ts) 通过 `agy acp` 在受限子会话中执行，委托审批收敛为 `auto` / `file-only`（历史 `review` 保守映射为 `file-only`），移除静态命令白名单与父会话审批模式切换触发的后台任务中断。后台派单立即返回 `runId` 和 `turn`。普通会话通知正文内联上限为 16 KiB。总控收到任务报告时只投递结论、缺口提示、改动数量、回执和按轮次读取详情的 `readWith`。只读分析按本轮执行证据识别，正文不超过 16 KiB 时完整投递，超长时保留首尾预览和按轮次查询入口。没有对应执行证据时沿用普通的总控摘要规则。待答问题、异常终止和持久化告警仍按普通通知处理。任务存储和工作台保留完整记录。用 `local_agent_result`（支持省略 `turn`、批量 `runs`、空参数列表、`view: full | summary | content | tail` 与冷存储只读回查）读结果，用 `local_agent_cancel`（支持批量 `runs`）停止任务，用 `local_agent_delegate({ resume_run_id, delivery? })` 续聊、改向或排队。
- **SSE 推流与历史保存（[local-agent-run-routes.ts](<../src/adapter/dsh/local-agent-run-routes.ts>)、[local-agent-tracker.ts](<../src/adapter/dsh/local-agent-tracker.ts>)、[local-agent-run-store.ts](<../src/adapter/dsh/local-agent-run-store.ts>)）**：`GET /api/octopus/runs/stream` 仍推送实时快照。磁盘上的 v3 索引 `<stateDir>/local-agent-runs.json` 只列任务及其详情文件；更新时只写有变化的任务到旁边的 `.runs` 目录，再原子替换索引。互相关联的任务（例如 worktree 交接双方）一起发布。启动可读取并迁移 v1/v2 索引；备份或回退旧版本前应停掉宿主并备份整个状态目录，不要只复制索引，也不要让不同版本共用同一份运行中的历史。
- **当前工作集**：[任务判定](../src/core/local-agent-runs.ts)区分未决事项、手动归档与冷热存储。`local_agent_result` 空参、状态统计、派单目录和工作台默认只看未归档的未决任务；显式历史查询才枚举冷存储索引。后台结果按 `runId` 和 `turn` 标记待接收。[宿主事件](../src/adapter/dsh/delivery-context.ts)只在所属主会话对终态通知或实际结果页作出未中断响应时确认；查看列表、摘要或 UI 不算确认。工作树验收与交付变更通知独立，已闭环的合并仍按版本去重送达。
- **重启与查看**：完整回执仍按轮放在 `.turns` 目录。重启时，若有已提交的对应回执就恢复真实结果，否则中断的活跃任务记为 `killed`，不会自动重跑。每个任务保留最近 32 个结束轮次，热缓存目标为 40 条，未决事项可超出此目标。前端仍可折叠已结束的思考/工具步骤，查看隔离区改动和后台完成提醒。
- **总控审阅与交付**。总控按共享风险组织独立审查，派单时优先提供已知 `focus_files` 与 `context_from_runs`。结果返回后先形成风险矩阵，再仅对冲突、P0/P1 高风险、跨边界主张和证据缺口复核。单轮结果的复核预算为 2 批、6 个文件和 12 个 path:line 范围，超出后保留未验证项。审查范围受当前工作树的可见性限制。总控的 `inspect` 默认返回快照凭据、文件统计和最近纠正提示，`include_diff: true` 可读取扩展结果，小补丁随结果返回。`diff` 与 `file_diff` 用相同快照分页。审查建议不改变用户授权、Git 预检或发布条件。
- **只读调查**。当已派任务覆盖全部问题时，总控应结束当前轮次，等待通知。总控只读子任务在新建与续跑时收到定向阅读和精简交付指引，显式要求结构化报告的任务沿用原契约。Codex 通过 `thread/start` 与 `thread/resume` 的 `config.tool_output_token_limit` 控制上下文中的单项工具输出，默认 4,096，保留更低的已配置上限。只有明确收到非空 `final_answer` 时才从交付正文中去掉标记为 `commentary` 的进度，工作台仍可查阅过程。其他执行器遵循提示词建议，不强制截断最终回答。
- **交付更新**。[delivery-context.ts](../src/adapter/dsh/delivery-context.ts) 沿用宿主会话投影确认通知。总控的开放交付组首次发送 `members`，在同一仓库、同名组且成员相同时仅发送 `changedMembers`。成员变动或宿主压缩后重新发送成员列表，每次最多 20 项。只有助手正常响应才确认已发送项。验证、发布未确认和终态仍单独保留，交付消息不构成操作授权。
- **Git Worktree 隔离环境准备与批注闭环（[local-agent-worktree.ts](<../src/adapter/dsh/local-agent-worktree.ts>) 与 [src/adapter/dsh/worktree/](<../src/adapter/dsh/worktree/>) 无环 DAG、[diff-annotations.ts](<../src/core/diff-annotations.ts>)）**：支持三档写入策略（只读 / 自动隔离分支 / 直接写工作区）；普通执行器创建隔离分支 `octopus/<runId>` 时自动复制 `.worktreeinclude` 中的忽略文件、软链配置的共享忽略目录并可选运行初始化命令（忽略/软链项不进入 Diff 与提交）。右侧栏可查看基线差异、按行批注、发回修改或手动合入当前任务。
- **统一前端架构（[src/ui/design/](<../src/ui/design/>)、[src/ui/store/](<../src/ui/store/>)、[src/ui/features/](<../src/ui/features/>)）**：已彻底废弃旧双轨 `src/ui/agy/`，全站采用单一 React + TSX + `useSyncExternalStore` 轨道，样式令牌继承宿主 `--dsw-*` 变量、下拉组件统一使用 [OctopusSelect.tsx](<../src/ui/OctopusSelect.tsx>)（零原生 `<select>`），运行会话与 Diff 审阅视图按样式/子组件模块化拆分。

## 工作区归档与永久删除

从 DSH 0.4.0-alpha.2 起，Octopus 在 `workspace/session-activity` 中报告当前会话正在准备或执行的任务。主助手空闲时仍能看到后台工作。普通归档会等待用户决定是否停止，已完成的待验收改动不会阻止归档。

`workspace/session-stop` 一次可以携带多个会话。插件撤销本批操作、暂停队列、停止结果唤醒，并释放自己创建的工作台根句柄。聊天根由原持有者负责释放。解档完成后可以显式发起新操作。删除失败或结果不明时，旧 Agent 实例保持停止，请重新打开原会话。已停止的输入不会自动重放。只有 `workspace/session-deleted` 确认的成员才记为已删除。宿主删除会话不会自动擦除 Octopus 独立保存的运行记录、资料、原生线程或未合并工作区，仍按各自的保留和清理策略处理。

## 会话身份、恢复与工作台

详见 [ADR-0003](architecture/session-binding-adr.md)。任务私有记录与原始 DSH 存储和会话头绑定。工作台会保留独立的历史记录，在来源不匹配、已删除、未加载或缺乏旧版身份依据时说明原因并阻止续聊。恢复已有任务需打开原存储和原会话。无法确认的旧任务可查阅历史并由用户另行发起新任务，保留现场供人工验收。

共用列表流在页面内按快照建立任务和会话索引。已知 runId 的卡片只订阅命中的记录。会话列表、增量更新和面板共用相同的归属规则。原所有者不可用或不匹配时，工作台单独展示历史记录，不继承新会话的标题和批量清理操作。展示过滤不能代替执行时的归属核验。

工作台的本地筛选不依赖 DSH 全文索引。宿主提供 `sessions.searchStream` 时可显式勾选“同时搜索 DSH 主会话”，只合并当前工作台已有且归属可核验的关联任务，不显示来自其他会话的片段。取消、切换查询或服务卸载后丢弃旧结果。设置直达优先保留现有工作台和内联入口，缺少对应入口时允许使用原生设置导航。

### 主会话协作栏

[协作栏](../src/ui/features/runs/CollaborationDock.tsx)复用原有 `conversation.input.dock` 和会话快照。用户展开后可选任务、移至侧栏或打开工作树与交付。右侧通过同名 `local-agents` 自定义分区承接任务，宿主活动源继续供会话岛统计。[短期状态](../src/ui/store/collaboration.ts)随 SessionBinding 隔离。右侧分区可见后底部才移交列表。收起分区或关闭右栏会恢复底部。无法停靠时显式点击可打开同一会话的临时标签，完整转录和 Diff 仍用原有资源标签。

主会话单独保留本轮结果。协作栏和侧栏从当前绑定订阅宿主的 `sessionListMetadata.lastPromptAt`，在未决任务之后列出最近一条用户消息以来完成且仍可访问的普通任务。续跑沿用原始开始时间，因此以完成时间为准。后台回传、自动唤醒和总控确认都不更新这条用户消息的时间。宿主投影不可用时只显示未决任务。关闭摘要仅在当前绑定中记录隐藏到哪个完成时间，不保存任务副本，不改变未读、任务工作集、活动岛或服务端状态。

失败任务仅在前端视图层按会话与轮次隐藏，不删除任务、不归档会话、不消费 `resultPendingTurn`，也不改写服务端权威状态。手动移除（`canDismissFailedRun` / `store.dismissFailed`）允许移除已结束的失败记录（含带改动的隔离分支失败），但拒绝影响运行中、排队、待验收、待发布、待答、已退回或已交接项；隐藏记录以唯一键集合 `[sessionId, runId, turn, finishedAt]` 合并写入 `localStorage`（持久化上限 120 条，避免多窗口互相覆盖且单次大批量操作不立即复现），不受 `reset()` 或摘要关闭影响，刷新后不重现，重跑进入新轮次后重新出现。自动收起复用宿主 `sessionListMetadata.lastPromptAt`，仅在主会话发出下一条用户消息后（`finishedAt < lastPromptAt`）隐藏已核对无改动（保留可续跑的 `active` 工作树须已核对为 `empty` 且具备本轮 `reconciledAt >= finishedAt`，或空清理工作树，且无记录/截断改动、无恢复备份/部分清理/待验收回执）且无待办（无未确认 `resultPendingTurn`、未处于打开的 `deliveryGroup`、无排队/提问/待发布）的失败项；缺失核验时间、有改动或状态不确定的失败始终保留。上述隐藏仅作用于协作面板与侧栏活动源（`observeSessionWorkingSet` / `observeLocalAgentActivity`），工作台与工作树交付托盘始终保留原任务及续跑/清理入口。

[状态判定](../src/ui/octopus-labels.ts)区分内部提问、失败和待验收。交接、续跑按本轮保存提问，有前台工具接收时由工具直接返回。普通工作台续跑仅为有效总控的结构化问题补通知，沿用宿主唤醒策略。未答问题不允许把队列当作答复，也不能发起新合入。已有发布事务仍可核实和恢复。详情续跑和插话携带轮次，拒绝后保留草稿。详见[实施方案](plans/2026-12-28-octopus-main-chat-collaboration.zh.md)。

### 任务证据和主会话消息

用户选中任务后，[右侧详情](../src/ui/features/runs/TaskEvidence.tsx)才订阅已有详情通道。任务和原会话共用该通道，最后一个读者退出后清除私有内容。详情按会话、任务、轮次和工作树身份核对。工作树只请求摘要，切换任务或关闭详情会中止请求。读取失败和空树分别提示。命令取自本轮的工具转录，续跑后找不到轮次标记就不展示命令。测试数字标为执行器自报。报告中未验证的路径作为文本显示，完整会话和差异审阅仍使用宿主资源标签。

[消息定义](../src/ui/features/runs/agent-notice.ts)仅在 Chat 认领来源和正文匹配的 Octopus 追加通知，使用消息 ID 保留独立的提问、回报和静默提醒。单条 JSON 文本上限为 64 KiB，未知或异常格式回退到宿主。工具步骤仍由宿主折叠。派单卡只从同会话同轮次的任务读取当前状态。回传行只读，不负责回答问题或确认已读。原生问题卡和计划确认出现时，协作栏通过宿主会话状态让出输入区，关闭后恢复。

## 工具统计与验证

保留精确事件折叠。可用时，通过 `sessionData.register` 注册带版本的有界统计投影，使用宿主检查点存储。最近 7 天和 30 天的汇总首次读取会核对精确观察和持久化游标。后续复用要求同存储服务实例、同 revision、同会话头和匹配序号。长历史、未决调用、游标未确认和详情分页均可精确读取。服务缺失时保留原有读取路径。

运行 `node --expose-gc scripts/bench-tool-usage.mjs 50 128` 比较同一目标版本下启用和关闭统计摘要的开销。两个参数为会话数和每轮输入字节数。脚本使用 JSONL、官方投影缓存和离线模型，核对会话数、轮次及完整性，分别输出首次读、重复查询 p50、p95、CPU 时间和查询后堆增量。另用 `node scripts/bench-run-persistence.mjs` 观察单条转录更新的写入量。

## 宿主兼容性验证

日常先用 `npm run test:fast`，改动特定模块时用 `npm run test:focus -- local-agent-bridge`。若只跑集成层，先确保 `lib/` 对应当前源码，工作台测试会读取构建产物。新增 `test/*.test.ts` 默认进入集成层，在确认测试足够轻量且不污染进程后可加入 [快速测试清单](../scripts/run-tests.mjs)。

全量和集成测试按文件隔离进程。Node 编译缓存默认放在 `node_modules/.cache/octopus-tests/`，也可通过 `NODE_COMPILE_CACHE` 指定目录。缓存仅复用编译产物，每轮都重新执行测试。用 `npm run test:focus -- manual-merge agent-merge` 检查合并和恢复，用 `npm run test:focus -- agent-confinement acp-delegated-policy generic-acp-adapter` 检查统一 OS 沙箱、ACP 委托策略与 通用 ACP 模板。项目测试与构建由开发者或 CI 独立执行。

[主会话测试](../scripts/test-main-chat.mjs)使用本机 Chromium、Playwright Core 和已构建的 `lib/`，在临时 DSH Web profile 中依次运行宿主插槽、插件联动和原生问题卡测试。任务流和写操作回执使用测试数据，浏览器仅访问本次启动的本地服务。设置 `DTR_TEST_CLAUDE_STYLE` 为已安装的主题包目录可复测主题组合，设置 `DTR_TEST_SCREENSHOTS` 为目录路径保留截图。默认测试原生主题。

设置 `DTR_TEST_ARCHIVE` 指向受信任的本地 npm 包时，主会话测试从指定包加载服务端和客户端。在同一宿主、主题和窗口下运行 `node scripts/test-main-chat.mjs --bench`，用 `--baseline` 复测尚无协作栏的基线包。每组含 100 条历史任务，分别叠加 1、3、10 个运行任务，预热 5 次后采样 30 次。列表测从发布模拟快照到目标行更新的帧，选中测从点击到详情标题与选中行就绪的帧，详情还包含 20 ms 模拟响应延时。浏览器侧同时核对列表订阅、详情读者峰值及回收。该测试不计真实模型、网络或 Git 读取耗时。

使用 `node scripts/test-main-chat.mjs --transport` 在隔离存储中预置一条已结束的只读任务。这个场景使用真实宿主列表与详情传输，不替换网络响应。验证跨窗口选择隔离、关闭后的恢复和页面重载。加上 `--poll` 可验证 SharedWorker 不可用时的 HTTP 降级。

升级宿主或准备发布时，使用已安装的目标 DSH 版本、bwrap 和 Chromium 运行以下检查。检查测试摘要中的跳过数。

```bash
export DSH_HOME="$(mktemp -d)"
export DSH_INSTALL_DIR="$(npm root -g)/@deepseek-ai/dsh"
export DSH_TEST_CLI_PACKAGE="$DSH_INSTALL_DIR/package.json"
npm run typecheck
npm run check
npm run test:ui
npm run test:chat
npm pack --ignore-scripts --pack-destination "$DSH_HOME"
node scripts/test-host-compat.mjs 0.4.1-alpha.1 "$DSH_HOME"/dsh-octopus-*.tgz
```

- **发布门禁**：[publish.yml](<../.github/workflows/publish.yml>) 先运行类型检查、构建、完整源码测试和 Chrome 离线测试，核对目标 CLI、bwrap 和跳过项，再在 `engines.dsh` 列出的每个版本上安装同一个打包产物，检查宿主兼容性、客户端插槽与宿主集成用例。PR、发布标签和手动触发运行宿主兼容检查。
- **提前预警**：[host-canary.yml](<../.github/workflows/host-canary.yml>) 每天构建后跑快速层，再将打包产物安装到待测版本上验证。仅对未声明的宿主版本临时改写清单。按依赖解析、服务身份、宿主准入、客户端和运行时阶段报告失败。预警结果不影响发布。
- **验证边界**：源代码、自动化 fixture、真实 Web 上的本地派单与正式发布是不同的验证层级。本说明描述源码契约，不表示已经在实际账号中跑通完整付费复核、真实派单或上线。
