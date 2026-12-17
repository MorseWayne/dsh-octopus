# DSH Octopus 本地派单架构

DSH 0.3.0-rc.4 提供主会话、工具执行、权限和设置。Octopus 仅向本地适配器派单。DSH 自带 Team 模式由宿主管理，插件不会创建看板任务或改写宿主委派。

> 架构决策与分层守卫索引：安全与执行底座见 [ADR-0001](architecture/execution-foundation-adr.md)；分层治理、通用 ACP 适配与前端单轨统一见 [ADR-0002](architecture/platform-evolution-adr.md)（静态约束由 [layering.test.ts](../test/layering.test.ts) 守护）。历史横向对比快照见 [2026-12 多 Agent 工作台调研快照](research/2026-12-multi-agent-orchestrator-landscape.zh.md)（`verified_at: 2026-12-16`，**选型或升级前须按文档锚点复核上游最新状态**）。

## 选路和迁移

- 聊天统一使用 `local_agent_delegate`。工作台预演与派单共用 [prepareRoute](../src/adapter/dsh/local-agent-tools.ts) 和 [本地候选排序](../src/core/local-agents.ts)。启用状态、自动参与、账号授权和写入权限分别校验。
- [V3 读取](../src/core/routing-policy.ts)兼容原优先级，保留本地候选。仅有原生目标时用 `needsLocalTarget` 暂停自动派单，避免误中更宽的规则。原生首选下的 OpenCode 登录或账号备选须经用户确认。只有显式保存才写回，旧 Team 记录不重放。
- 原生和 PTC 工具均由宿主管理。插件保留根会话身份、执行主机、目录、工具撤权和回执校验。配置保存时，仅当本地派单入口需要显示或隐藏才批量刷新工具。新会话和预设变更单独刷新。定期维护独立于合入。
- 共享工具目录先按已知名称和 MCP 服务分组。选择“按来源插件分组”后，请求才携带 `origins=1` 并解析函数来源。来源信息仅影响展示。
- Web 通过 `sessionPanelActivities` 订阅当前会话。原生 `local-agents` 活动行负责计时、折叠、详情、跳转与停止确认。`local-agent-review` 单独展示工作树验收、合并记录和仅审阅的修改。
- 续改、取消和查收绑定原任务与轮次。模型工具仅可审查所属会话的工作树，不能发布。

## 手动合入与恢复

[共享契约](../src/core/manual-merge.ts)通过需认证、同源的 `POST /api/octopus/worktrees/manual-merge` 暴露。[手动合入服务](../src/adapter/dsh/manual-merge.ts)按会话、任务、轮次从 tracker 获取工作树。每个成员都要核对用户权限、写入边界、目录身份、原生登记及未完成日志。离线会话只读已保存状态，不能确认时拒绝写入。

- `targets` 列出已有本地分支。`preflight` 只接受同一 Git 公共目录、同一完整目标引用下的 1–100 个成员。在临时对象库和私有索引中构造一个 squash 候选，绑定成员快照、目标提交、说明和清理偏好。只读审查用记录的工作树基线，支持无默认分支与部分暂存，按快照分页。部分暂存不能提交。
- `commit` 在仓库锁内复验并记录同步计划，使用一次 Git 比较并交换更新分支。冲突阻止整组发布。合入不运行模型、项目脚本或自动补修。客户端在当前标签页保留未知结果的成员和目标，关闭弹窗后可核对原批次。
- [检出同步](../src/adapter/dsh/checkout-sync.ts)在安装或用户刷新对账时仅续做能证明已发布的同步。目标、身份或文件前像无法核实时保留日志。只有提交号的旧记录无法重建文件前像。旧备份需用户明确确认 `restore_backups`。恢复不重新发布或自动回退。
- `settings` 单独保存 `manual-merge.json`，自动清理默认关闭。旧合入配置只兼容读取。`cleanup` 逐成员核对成功批次、实际目标、来源 HEAD、树、索引和所有权，区分已移除、保留和部分完成。清理失败不撤销合入。独立存储清理按扫描时的目录与任务身份复验，不能跳过手动合入凭据。

## 本机 CLI Agent 协同（Codex / AGY / OpenCode / Generic ACP）

`local_agent_status`、`local_agent_delegate`、`local_agent_result`、`local_agent_cancel` 与 `local_agent_worktree` 共用本机调度与任务记录，独立于 DSH 原生子助手及 `jobs`。已彻底移除阻塞式 `local_agent_wait`：普通对话派单后自然结束本轮进入 `idle`，允许用户随时插话，后台结果通过完成通知与 `wakeOnResult` 自动唤醒会话；Goal 模式通过 [goal-turn-hold.ts](../src/adapter/dsh/goal-turn-hold.ts) 挂接 DSH `agent/turn-stopping`，仅在存在激活 Goal 且有运行中后台任务时保持轮次边界，不消耗 Goal 轮次，并在后台结算或任何用户/系统消息进入收件箱时立即放行。所有投递、分页与 AGY 反向 MCP 内联预算统一收敛于 [local-agent-delivery.ts](../src/core/local-agent-delivery.ts)（通知内联 16 KiB、AGY 反向 MCP 9,600 B 与分页 8 KiB、非 AGY 总控分页 28 KiB、直连分页 64 KiB）。

- [检测](../src/adapter/dsh/local-agent-discovery.ts)读取已保存的配置。[诊断](../src/core/executor-diagnostics.ts)区分草稿、实际路径、身份和额度。Codex、OpenCode 使用通用命令路径。内置 [AGY 引擎](../src/adapter/engines/agy/engine.ts)只读取自身的 `agyBin`，按模型组检查额度。
- [场景路由](../src/ui/ScenarioRoutes.tsx)统一编辑内置代理的 `autoParticipate`。Codex、AGY 缺省为真，OpenCode 缺省为假。派单探测、自动排序、例外规则和推荐填表都按参与范围过滤。点名和场景主备仍可选已退出的代理。手动检测保留完整目录，宿主返回状态时按当前配置补充参与设置，改变参与范围无需清空模型缓存。第三方适配器仍遵循清单。
- [工作方式](../src/ui/LocalAgentsPanel.tsx)统一设置 Codex、AGY 和 OpenCode 的全局写入策略 `writePolicy`。代理启用、账号管理和派单共享工具仍在「代理与账号」，AGY 引擎设置独立保存。
- [公共选号](../src/core/local-agents.ts)先检查可用性和任务要求。若一个账号 ID 仍匹配多个代理，必须指定代理。原地续聊保留原绑定，原先用本机 CLI 或免密的任务不会切到新增账号。Codex 与 OpenCode 账号的变更独立于路由草稿，成功后使检测缓存失效。
- [Codex](../src/adapter/agents/codex-account-adapter.ts) 保留本机 CLI 环境。新增 ChatGPT 账号通过[设备登录](../src/adapter/dsh/codex-accounts.ts)使用独立的 `HOME` 和 `CODEX_HOME`，由 Codex 保存凭据，不沿用本机自定义服务或 MCP 配置。启用后可参与自动选号。[账号存储](../src/adapter/dsh/codex-account-store.ts)校验命令路径，[app-server](../src/adapter/dsh/local-agent-codex-rpc.ts) 连接复核登录身份，支持原生续聊、插话、中断与可用的 Fast 档。
- [OpenCode](../src/adapter/agents/opencode-adapter.ts) 与 AGY 共用统一四层底座：[OS 沙箱层](../src/adapter/sandbox/confinement.ts)（`AgentConfinement`）、[共享 ACP 运行时](../src/adapter/acp/turn-runner.ts)（`runAcpDelegatedTurn`）与[薄委托策略](../src/adapter/acp/delegated-policy.ts)（`decideDelegatedPermission`），配合薄方言适配器 [dialect.ts](../src/adapter/engines/opencode/dialect.ts)。CLI 版本采用语义化下限检查（`>= 2.0.0`，不再硬编码 ELF SHA-256），公开探测仅验证协议与沙箱能力，原生登录模型由所有者按需读取。只读调研与工作树写入均在统一 OS 沙箱内使用原生工具链，拒绝权限时优雅返回 `reject_once` 而不强杀整轮。
- [统一 OS 沙箱与安全边界](../SECURITY.md)（决策详见 [ADR-0001](architecture/execution-foundation-adr.md)；历史横向调研基线见 [2026-12 沙箱与底座调研快照](research/2026-12-agent-sandbox-landscape.zh.md)，选型或升级前须按文档锚点复核上游最新状态）：Linux 下通过 `AgentConfinement`（`bwrap`）实施单点文件系统与凭据隔离；在 `octopus/*` 链接工作树中默认采用 `safe-commit` 策略——`<main>/.git` 整体只读，仅将当前工作树元数据、对象库及 `refs/heads/octopus` / `logs/refs/heads/octopus` 选择性开放可写（Codex 同步复用同一 `resolveSafeWorktreeGitWritableDirs` 白名单），锁定 `<worktree>/.git`、`<main>/.git/config`、`<main>/.git/hooks`、`HEAD`、`index`、`packed-refs` 与主分支引用，既支持工作树内正常本地 `git add` / `git commit`，又由内核阻断越权篡改。
- [登录模型](../src/adapter/engines/opencode/native-login.ts)按完整 ID 与集成关联。发送前再次核对登录、CLI、工作目录和主会话权限。宿主只持久化线程绑定和历史摘要，续聊支持 ACP `load` 与 `resume`。
- [本轮技能](../src/adapter/dsh/turn-skill.ts)由宿主在原始工具步骤中执行原生 `skill`，检查会话作用域、可见性和技能版本，并向 DSH 请求单次外发审批，在提交提示前一次性交付。
- [每轮共享工具](../src/adapter/dsh/local-agent-bridge.ts)保留 DSH 执行守卫。Codex、AGY 与受限 OpenCode 统一通过回环 HTTP 或 [stdio 转发](../src/adapter/dsh/local-agent-stdio-bridge.ts)连接本轮工具桥。直接工具和按需网关 `dsh_discover_tools`、`dsh_call_tool` 受[共享策略](../src/core/host-tool-policy.ts)限制，撤销后本轮不能再调用或接收在途结果。
- [通用 ACP v1 适配器](../src/adapter/agents/generic-acp-adapter.ts)（配置契约与开源 CLI 一键模板见 [generic-acp.ts](../src/core/generic-acp.ts)，管理界面见 [GenericAcpPanel.tsx](../src/ui/features/agents/GenericAcpPanel.tsx)）：基于同一 `AgentConfinement` 与 [src/adapter/acp/](../src/adapter/acp/) 底座，通过 `localAgents.customAcpAgents` 动态注册并热同步任意遵循标准 ACP v1（JSON-RPC over stdio）的本机 CLI（内置 Gemini CLI / Goose / Custom ACP CLI 命令模板，暂不接入 Claude Code），仅透传最小安全基础环境与显式 `envAllowlist`。
- [本机任务](../src/adapter/dsh/local-agent-tools.ts)（工具注册、交接队列与路由动作已拆入 [src/adapter/dsh/dispatch/](../src/adapter/dsh/dispatch/)）使用[统一执行接口](../src/adapter/dsh/local-agent-executor.ts)。[内置 AGY](../src/adapter/agents/agy-adapter.ts) 通过 `agy acp` 在受限子会话中执行，委托审批收敛为 `auto` / `file-only`（历史 `review` 保守映射为 `file-only`），移除静态命令白名单与父会话审批模式切换触发的后台任务中断。后台派单立即返回 `runId` 和 `turn`，完成后自动推送结构化通知（16 KiB 以内全文内联，超限时附带 `taskReport`、改动文件清单与首尾预览）。用 `local_agent_result`（支持省略 `turn`、批量 `runs`、空参数列表、`view: full | summary | content | tail` 与冷存储只读回查）读结果，用 `local_agent_cancel`（支持批量 `runs`）停止任务，用 `local_agent_delegate({ resume_run_id, delivery? })` 续聊、改向或排队。
- **SSE 推流与历史保存（[local-agent-run-routes.ts](<../src/adapter/dsh/local-agent-run-routes.ts>)、[local-agent-tracker.ts](<../src/adapter/dsh/local-agent-tracker.ts>)、[local-agent-run-store.ts](<../src/adapter/dsh/local-agent-run-store.ts>)）**：`GET /api/octopus/runs/stream` 仍推送实时快照。磁盘上的 v3 索引 `<stateDir>/local-agent-runs.json` 只列任务及其详情文件；更新时只写有变化的任务到旁边的 `.runs` 目录，再原子替换索引。互相关联的任务（例如 worktree 交接双方）一起发布。启动可读取并迁移 v1/v2 索引；备份或回退旧版本前应停掉宿主并备份整个状态目录，不要只复制索引，也不要让不同版本共用同一份运行中的历史。
- **重启与查看**：完整回执仍按轮放在 `.turns` 目录。重启时，若有已提交的对应回执就恢复真实结果，否则中断的活跃任务记为 `killed`，不会自动重跑。每个任务保留最近 32 个结束轮次，全局目标为 40 条，不淘汰活跃任务。前端仍可折叠已结束的思考/工具步骤，查看隔离区改动和后台完成提醒。
- **Git Worktree 隔离环境准备与批注闭环（[local-agent-worktree.ts](<../src/adapter/dsh/local-agent-worktree.ts>) 与 [src/adapter/dsh/worktree/](<../src/adapter/dsh/worktree/>) 无环 DAG、[diff-annotations.ts](<../src/core/diff-annotations.ts>)）**：支持三档写入策略（只读 / 自动隔离分支 / 直接写工作区）；普通执行器创建隔离分支 `octopus/<runId>` 时自动复制 `.worktreeinclude` 中的忽略文件、软链配置的共享忽略目录并可选运行初始化命令（忽略/软链项不进入 Diff 与提交）。OpenCode 原生工作树可同步符合条件的未提交改动，使用只读依赖快照和隔离初始化。右侧栏可查看基线差异、按行批注、发回修改或手动合入当前任务。
- **统一前端架构（[src/ui/design/](<../src/ui/design/>)、[src/ui/store/](<../src/ui/store/>)、[src/ui/features/](<../src/ui/features/>)）**：已彻底废弃旧双轨 `src/ui/agy/`，全站采用单一 React + TSX + `useSyncExternalStore` 轨道，样式令牌继承宿主 `--dsw-*` 变量、下拉组件统一使用 [OctopusSelect.tsx](<../src/ui/OctopusSelect.tsx>)（零原生 `<select>`），运行会话与 Diff 审阅视图按样式/子组件模块化拆分。

## 宿主兼容性验证

日常先用 `npm run test:fast`，改动特定模块时用 `npm run test:focus -- local-agent-bridge`。若只跑集成层，先确保 `lib/` 对应当前源码，工作台测试会读取构建产物。新增 `test/*.test.ts` 默认进入集成层，在确认测试足够轻量且不污染进程后可加入 [快速测试清单](../scripts/run-tests.mjs)。

全量和集成测试按文件隔离进程。Node 编译缓存默认放在 `node_modules/.cache/octopus-tests/`，也可通过 `NODE_COMPILE_CACHE` 指定目录。缓存仅复用编译产物，每轮都重新执行测试。用 `npm run test:focus -- manual-merge agent-merge` 检查合并和恢复，用 `npm run test:focus -- agent-confinement acp-delegated-policy opencode-foundation` 检查统一 OS 沙箱、ACP 委托策略与 OpenCode 底座。项目测试与构建由开发者或 CI 独立执行。

升级宿主或准备发布时，使用已安装的 RC.2、固定版本 OpenCode、可用的 bwrap 和 Chromium，在独立终端运行以下检查。检查 Node 测试摘要中的跳过数，确认本机可选测试已执行。

```bash
export DSH_HOME="$(mktemp -d)"
export DSH_INSTALL_DIR="$(npm root -g)/@deepseek-ai/dsh"
export DSH_TEST_CLI_PACKAGE="$DSH_INSTALL_DIR/package.json"
export OPENCODE_SMOKE_BIN="$(command -v opencode)"
OCTOPUS_NATIVE_REAL_OFFLINE=1 npm run check
npm run test:ui
npm pack --ignore-scripts --pack-destination "$DSH_HOME"
node scripts/test-host-compat.mjs 0.3.0-rc.4 "$DSH_HOME"/dsh-octopus-*.tgz
```

- **发布门禁**：[publish.yml](<../.github/workflows/publish.yml>) 先跑完整源码测试，再在 `engines.dsh` 列出的每个版本上安装同一个打包产物，检查宿主兼容性、客户端插槽与宿主集成用例。PR、发布标签和手动触发运行宿主兼容检查。
- **提前预警**：[host-canary.yml](<../.github/workflows/host-canary.yml>) 每天构建后跑快速层，再将打包产物安装到待测版本上验证。仅对未声明的宿主版本临时改写清单。预警结果不影响发布。
- **验证边界**：源代码、自动化 fixture、真实 Web 上的本地派单与正式发布是不同的验证层级。本说明描述源码契约，不表示已经在实际账号中跑通完整付费复核、真实派单或上线。
