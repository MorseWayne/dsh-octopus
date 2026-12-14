# DSH Octopus 本地派单架构

DSH 0.3.0-rc.1 提供主会话、工具执行、权限和设置。Octopus 仅向本地适配器派单。DSH 自带 Team 模式由宿主管理，插件不会创建看板任务或改写宿主委派。

## 选路和迁移

- 聊天统一使用 `local_agent_delegate`。工作台预演与派单共用 [prepareRoute](../src/adapter/dsh/local-agent-tools.ts) 和 [本地候选排序](../src/core/local-agents.ts)。启用状态、自动参与、账号授权和写入权限分别校验。
- [V3 读取](../src/core/routing-policy.ts)兼容原优先级，保留本地候选。仅有原生目标时用 `needsLocalTarget` 暂停自动派单，避免误中更宽的规则。原生首选下的 OpenCode 登录或账号备选须经用户确认。只有显式保存才写回，旧 Team 记录不重放。
- 原生和 PTC 工具均由宿主管理。插件保留根会话身份、执行主机、目录、工具撤权和回执校验。Web 通过 `sessionPanelActivities` 订阅同一会话的活动。
- [工作树验收](../src/adapter/dsh/root-merge.ts)由主会话处理。续改、取消和查收绑定原任务与轮次。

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
- [每轮共享工具](../src/adapter/dsh/local-agent-bridge.ts)保留 DSH 执行守卫。Codex 和 AGY 通过回环 HTTP 或 [stdio 转发](../src/adapter/dsh/local-agent-stdio-bridge.ts)连接本轮工具桥。直接工具和按需网关 `dsh_discover_tools`、`dsh_call_tool` 受[共享策略](../src/core/host-tool-policy.ts)限制，撤销后本轮不能再调用或接收在途结果。OpenCode 的[按需上下文](../src/adapter/dsh/opencode-context.ts)采用独立的固定查询集合，需原始工具步骤、项目范围及单轮外发确认。不会把通用网关暴露给 OpenCode。
- [本机任务](../src/adapter/dsh/local-agent-tools.ts)使用[统一执行接口](../src/adapter/dsh/local-agent-executor.ts)。[内置 AGY](../src/adapter/agents/agy-adapter.ts) 通过 `agy acp` 在受限子会话中执行。后台派单立即返回 `runId` 和 `turn`，完成后尽力通知主会话。用 `local_agent_result({ run_id, turn, offset? })` 分页读结果，用 `local_agent_cancel({ run_id, turn })` 停止指定轮次，用 `local_agent_delegate({ resume_run_id })` 续聊。
- **SSE 推流与历史保存（[local-agent-run-routes.ts](<../src/adapter/dsh/local-agent-run-routes.ts>)、[local-agent-tracker.ts](<../src/adapter/dsh/local-agent-tracker.ts>)、[local-agent-run-store.ts](<../src/adapter/dsh/local-agent-run-store.ts>)）**：`GET /api/octopus/runs/stream` 仍推送实时快照。磁盘上的 v3 索引 `<stateDir>/local-agent-runs.json` 只列任务及其详情文件；更新时只写有变化的任务到旁边的 `.runs` 目录，再原子替换索引。互相关联的任务（例如 worktree 交接双方）一起发布。启动可读取并迁移 v1/v2 索引；备份或回退旧版本前应停掉宿主并备份整个状态目录，不要只复制索引，也不要让不同版本共用同一份运行中的历史。
- **重启与查看**：完整回执仍按轮放在 `.turns` 目录。重启时，若有已提交的对应回执就恢复真实结果，否则中断的活跃任务记为 `killed`，不会自动重跑。每个任务保留最近 32 个结束轮次，全局目标为 40 条，不淘汰活跃任务。前端仍可折叠已结束的思考/工具步骤，查看隔离区改动和后台完成提醒。
- **Git Worktree 隔离环境准备与批注闭环（[local-agent-worktree.ts](<../src/adapter/dsh/local-agent-worktree.ts>)、[diff-annotations.ts](<../src/core/diff-annotations.ts>)）**：支持三档写入策略（只读 / 自动隔离分支 / 直接写工作区）；普通执行器创建隔离分支 `octopus/<runId>` 时自动复制 `.worktreeinclude` 中的忽略文件、软链配置的共享忽略目录并可选运行初始化命令（忽略/软链项不进入 Diff 与提交）。OpenCode 原生工作树从 HEAD 创建，不支持这些准备步骤和未提交改动同步。右侧栏支持行级批注一键打包发回修改、普通/Squash 合并与自定义提交说明，以及冲突自动回滚保护与一键交给 Agent 解冲突。

## 宿主兼容性验证

- **发布门禁**：[publish.yml](<../.github/workflows/publish.yml>) 先跑完整源码测试，再在 `engines.dsh` 列出的每个版本上安装同一个打包产物，检查宿主兼容性、客户端插槽与宿主集成用例。PR、发布标签和手动触发运行宿主兼容检查。
- **提前预警**：[host-canary.yml](<../.github/workflows/host-canary.yml>) 每天把同一份构建产物在本地临时改写清单后，对 npm 上最新的 DSH 版本跑一遍，**只预警，不影响发布**。失败说明下一版宿主可能触碰到上表中的某个触点。
- **验证边界**：源代码、自动化 fixture、真实 Web 上的本地派单与正式发布是不同的验证层级。本说明描述源码契约，不表示已经在实际账号中跑通完整付费复核、真实派单或上线。
