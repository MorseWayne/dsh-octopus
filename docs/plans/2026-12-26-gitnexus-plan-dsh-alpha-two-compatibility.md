# DSH Octopus 适配 DSH 0.4.0-alpha.2

> 2026-12-26 · 标准实施方案 · 待评审，尚未修改产品。基线为 Octopus 3.8.4，main，`c28fbdd99bdef3cc47b8f547ab2cce53a74bd2d8`。<br>
> [上游发布](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-alpha.2) · [两个标签的差异](https://github.com/deepseek-ai/deepseek-harness/compare/dsh-v0.4.0-alpha.1...dsh-v0.4.0-alpha.2) · [14 份迁移指南](https://github.com/deepseek-ai/deepseek-harness/tree/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/docs/upgrade-guide/v0.4.0-alpha.2)<br>
> [verified] 表示源码或实测，[graph] 表示图查询，[inferred] 为建议，[assumed] 为待补证项。行号按上述基线。工作树证据见 §11。

**建议单版本切换到 alpha.2。发布前解决两件事，更新宿主声明和依赖，接入归档与删除的生命周期。** 最重要的反例是主会话空闲、后台审查仍在运行。实测强制归档后，审查结果仍能触发主会话再次请求模型。已有全套测试没有捕获它。先读 §2、§6–8。

## 1. 目标与不变量

- 聊天派单和工作台共用一条执行链。后台委派期间仍允许正常聊天，普通归档必须识别仍在做的工作。
- 选择停止后，对命中的每个会话停止派单、排队续跑、工具访问和结果唤醒。无关会话、无主维护任务不受影响。
- 只释放插件自己创建或借入后负有释放义务的句柄。停止不授予删除用户文件、原生线程或合并代码的权限。
- 用同一份正式打包产物验证所声明的宿主。保留现有配置、账号、运行记录与 Worktree 的兼容读取。

## 2. 现状和反例

[verified] 对照 `e018ed8b99` → `22f5e5ba5f`，`git rev-list --count` 为 228 个提交，净差异 2,447 个文件。逐项按调用方筛选，不能把上游改动数当插件工作量。

| 隔离实验 | 结果与边界 |
|---|---|
| 3.8.4 发布包执行 `scripts/test-host-compat.mjs --canary` | 临时改写清单后 6 个套件共 81/81 通过。脚本 40–72、152–155 行表明它跳过正式版本常量断言，不能据此宣称原包支持 alpha.2 |
| 源码副本只更新清单版本 | 保留旧锁执行严格安装出现 `ERESOLVE`，旧 Agent Loop 仍要求 alpha.1。隔离重解后 Node 24.23.0、npm 12.2.3、TS 5.9.3 类型检查、构建通过 |
| 指向独立安装的 alpha.2 CLI | 项目放在 /tmp 下首次 1,193/1,201。真实 bwrap 遮蔽 /tmp，移至普通目录后同版代码和依赖 1,201/1,201，零跳过。见 `test/octopus-phase3-worktree.test.ts:474–483`。Chrome 离线设置场景 20/20，未测在线账户 |
| 普通归档 | 真实 WorkspaceRegistry 收到活动列表 `[]`，已归档列表含 owner-1，后台任务仍为 running |
| 停止并归档 | 收到 `{sessionIds:['owner-1']}`，100 ms 后任务仍为 running。放开受控执行器后变为 completed，离线主模型请求从 2 增至 3 |
| 永久删除对照 | 测试持有者保留根句柄时得到 `SessionAlreadyOwnedError`。只增加由持有者释放自己句柄的监听，删除返回 owner-1，任务 killed，请求保持 2。该对照说明所有权的重要性，未证明线上所有删除都会失败 |

**复现方法。** 复用 `test/goal-turn-hold.test.ts:19–117` 的 setupRouter 和 GATE，`test/helpers.ts:126–174` 的 NativeHarness、真实 AgentLoop、JSONL。依序挂载 Storage、storage-json（临时 root）、storage-domain（backend=json）、WorkspaceRegistry。分别新建会话，等主会话 idle 且后台 GATE 已进入，读 activity waterfall，再调 archiveSession（两个 stopActivity 值）或 deleteSession。最后放开 GATE，对照任务终态和 h.requests(owner).length。这里模拟了执行器和模型，未模拟注册表。旧版本同路径没有做对照，不能归因于 alpha.2 新引入的回归。

## 3. 架构边界

[verified] 依照 `PRODUCT.md` 与 `docs/architecture/platform-evolution-adr.md:22–40`，宿主事件、授权和资源归属放在 DSH 适配层。执行器只解释自身撤销和释放信号，调度通过现有接口或装配根连接。core、ACP、sandbox 不引入宿主依赖。沿用现有 Tracker、Driver、会话池和交付投影。无需新调度器、私有会话数据库或全局停止开关。

## 4. 影响面与图证据

[graph] 项目 runner `node .gitnexus/run.cjs` 1.6.12 执行 `analyze --index-only --pdg`，list_repos 确认同一 HEAD，780 个聚类、938 条流程。impact 上游深度 3，包含测试。FTS 不可用且流程采样有截断。事件分派、接口调用和动态读取以源码与实测补足。

| 符号 | 直接 / 总影响 | 判断 |
|---|---:|---|
| isCompatibleDshVersion | 4 / 11，LOW | 非公开宿主探测、技能与桥接需要原型一致 |
| LocalAgentTurnDriver.checkAdmission | 2 / 10，LOW | 首次派单、续聊，还须检查交接路径 |
| LocalAgentTurnDriver.release | 1 / 3，LOW | 直接调用方为 LocalAgentTools.forget，图统计未表示事件时序风险 |
| deliveryNotice | 3 / 5，LOW | 验证压缩后重锚，暂不改状态版本 |

## 5. 数据流与控制条件

- [graph] pdg_query controls 与 `src/adapter/dsh/reviewed-coverage.ts:11–28,54–58` 一致。alpha.2 已过 0.4.x 分支。只改 VERIFIED_DSH 不会自动改变 alpha.1 的准入，也不会改变 npm 的精确版本。服务原型身份仍须核对。
- [verified] `runtime.ts:452` 的 agent/disposed → `local-agent-tools.ts:2225–2229` 的 forget → `local-agent-turn-driver.ts:459–465` 的 release。release 只同步发取消。普通结果和停滞通知均受 released 保护，`local-agent-tools.ts:891–974` 的 afterTurnSettled 还可能优先发出待纠偏输入。只拦通知会留下续跑路径。
- [verified] `dispatch/handoff-queue.ts:245–318,430,498` 存在排队、异步准备和再次准入，`dispatch/delivery.ts:37–69` 可独立唤醒。停止发生在准备与启动之间时，必须使先前的准备结果过期。
- [graph] pdg_query flows 追踪 `src/adapter/dsh/delivery-context.ts:56→105,106` 的 compactions，仅改变打开组的筛选和摘要键。保留 v2 的去重与确认语义。

## 6. 改造和优化范围

### 6.1 P0 · 可安装、可验证

[inferred] 延续当前单宿主策略。把 engines.dsh、所有 DSH peer（含 optional）和开发依赖统一到 0.4.0-alpha.2。Cordis、Schemastery 的范围下限分别调至 4.2.2-alpha.4、3.20.2-alpha.4，Cosmokit 固定 1.10.2-alpha.4。严格重解 DSH 依赖簇，审查锁差异，尽量保留无关包，禁止用 force、legacy-peer-deps 掩盖冲突。沿用 TS 5.9.3。增加 workspace 及真实注册表测试需要的 storage、storage-json、storage-domain 开发依赖，优先仅作类型导入，缺少工作区的组合仍能启动。

同步 VERIFIED_DSH 与探测注释。保留独立的 0.4.x 能力探测及原型校验，在 `test/agent-confinement.test.ts:224` 邻近覆盖 alpha.2、旧探测下限、非法版本与跨模块实例。正式安装只承诺 alpha.2。双版本支持需另改正式包常量断言、`scripts/test-ui-settings.mjs:33–36` 精确校验、事件形状和两套测试，缺乏这项需求。

### 6.2 P0 · 按会话停止与释放

[verified] [WorkspaceRegistry](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/workspace/workspace/src/index.ts#L212-L295) 普通归档询问活动，强制归档先持久化再停止，永久删除在写锁之前一次通知整组，默认等 3 秒。删除失败未必另有通知。session-deleted 只公布确认消失的成员，宿主不等待其回调。[宿主归档界面](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/client/ui-workspace/src/client/session-actions/ArchiveSession.tsx#L130-L142) 对扩展活动类别有通用显示。

[inferred] 在 DSH 装配时注册一次监听，按插件生命周期注销，沿用现有控制对象。

1. **活动申报。** 为 SessionActivityKindMap 声明 octopus 类别。waterfall 始终调 next 并保留其结果，仅列此 session 正在准备、执行或停止中的任务 ID，不暴露 prompt。暂停队列、已完成待验收 Worktree 不算执行中。
2. **同步止动。** 先对所有目标 ID 去重并标记当前操作失效，再开始任何 await。按 owner.session.id 和跟踪记录的 sessionId 定位，排除未绑定任务。首次、续聊、转交、指令入队和异步准备后的最后一次启动校验都检查停止状态和操作代次。普通归档成功后也要拦住检查期间刚放行的任务。
3. **收尾。** 先置 released、清计时、暂停队列、清待纠偏并释放图片引用，再取消目标执行和桥接。afterTurnSettled、注入通知及显式交付都校验有效性。保留已提交回执，未完成按现有取消语义结算，不重放。不得调用全局 driver.dispose()。
4. **所有权。** `local-agent-tools.ts:1753–1772,2040–2044` 的 UI 根句柄允许可续聊时留存。按会话索引这些句柄，停止时即使没有 active turn 也要等其 dispose，处理与创建、卸载并发，只释放一次。借用的聊天根由原持有者释放。AGY 复用 `runtime/delegation.ts:67–78,171–199` 的父子撤销与 finally 和 `engine.ts:619–634` 的按会话回收。避免在等待执行结束时又等待彼此的 dispose。先并发发出撤销和释放，等待必要句柄，慢进程退出另行跟踪，不能把超时报告成成功。
5. **恢复与删除。** 停止和删除确认分开。归档状态读宿主 archivedSessionIds，解档成功后仅放行新操作。删除可能被其他持有者拒绝，不永久封锁存活会话；新操作重验当前身份、有效授权和会话存在性，旧操作永远失效。只对 session-deleted 列出的实际成员失效缓存、撤销可续聊入口。错过事件也须在冷恢复时复核，宿主不可用与明确删除分开处理。独立运行记录与用户改动按现有保留策略处理，不调用批量删除或自动清理 Worktree。

### 6.3 全部迁移指南与额外变化

[verified] 左列对应上游指南目录，现状由目标标签和项目调用点交叉核对。[inferred] 右列为本次取舍。P0 包含发布前必须通过的回归，只有发现行为差异才扩大代码改动。

| 指南 | 当前使用和建议 |
|---|---|
| workspace-session-stop-session-ids | **P0 改造**，见 §6.2。无旧监听可直接改名 |
| agent-loop-create | 已走 agents.create / createFromData。保留 AgentLoop 工厂，复验 AGY 子会话无文件、句柄不泄漏 |
| cordis-std-timer | 未发现注入 timer 或读取 ctx.timer。Node 计时器不替换，验热卸载时取消及异步释放 |
| ptc-remove-execution-mode | 无旧配置项。保留 `provider/prompt-builder.ts:121` 的工具目录解析，验证 scoped-repl 普通调用、临时调用隔离和撤权，不承诺跨调用持久化 |
| explicit-hostid-workspace-files | 不直接调用这六个 RPC。保留 `manual-merge-policy.ts:19–74` 的远端拒绝和附加目录检查，不把同名远端路径映射到本机 |
| session-search-remote-stream | 未调用旧 session/search，无需加 RPC 客户端 |
| session-search-service | `tool-usage.ts:231–254` 依赖 filterSessions / observeSession 做同目录统计，无全文查询。保持 `coordinator-prompt-governance.ts:41` 的工具隐藏和权限边界 |
| subagent-fork-step | 本地委派不走原生 fork。验第一轮继承后不重复计数、不替子 Agent 切预设，独立 AGY 子会话不继承父历史 |
| team-menu-default | Team 由宿主记忆。验开关后创建新根，原生工具与 Octopus 共存，无重复注册或自动改默认值 |
| client-commands、input-trigger | 标准 Web 组合提供服务，当前补丁未自行组装命令或候选菜单。验命令菜单、输入区、Dock 和设置面板 |
| conversation-scroll-marks | 客户端未写旧 overlay/scroll 属性。验长轨迹、窄屏与焦点返回，无需改 DOM |
| cua-helper-build、forge-service-domains | 未构建 CUA helper、未消费 Forge 域服务。保持 computer-use 的现有排除，不新增依赖 |

**额外变化。** [verified] [压缩预算](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/compaction/compaction-basic/src/config.ts#L242-L273) 默认触发线变为 floor(min(0.9 × 窗口, 窗口 − 32,768))，压力路径直接选摘要范围，不再先执行 pruneSession。不能据此移除 `cordis.patch.yml:78–91` 的 pruner 或 AGY 的独立读历史恢复门禁。验证重锚、摘要失败、超长工具输出和小窗口，保留 `provider/read-history-gate.ts` 的可恢复性检查。持久层新增 flush 通知不要求另建索引。

**P1 优化。** 先用相同长会话记录压缩次数、峰值输入 token、摘要失败次数和交付提醒次数。仅在观察到重复提醒、不可恢复结果或预算错误时改对应路径。若工作台缺少直达入口，可选用 [settingsNavigation.open](https://github.com/deepseek-ai/deepseek-harness/blob/22f5e5ba5fe4990824a6d5101e75d752763d9ac0/packages/client/ui-settings-general/src/client/index.ts#L68-L86) 打开已有 `settings.section/octopus`，服务缺席时保留原导航和未保存更改保护。两项都可独立撤回。

## 7. 实施顺序

| 阶段 | 交付 | 退出条件 |
|---|---|---|
| A · 建立基线 | 精确版本、锁、常量、注册表夹具 | 严格安装与构建通过，§2 反例在新夹具中可复现 |
| B · 活动与停止 | 活动申报、准备期间取消、按会话停止、通知和队列保护 | T1–T3 全绿，普通聊天仍能插话 |
| C · 释放与恢复 | UI 自有句柄、AGY 撤销、部分删除、冷恢复 | T4–T5 全绿，失败可重试，未合并成果保留 |
| D · 宿主回归 | T6–T8、包级门禁、更新兼容说明 | 每项记录环境与结果，P1 不阻塞 |

## 8. 验收矩阵与命令

| ID | 场景 | 必须观察到 |
|---|---|---|
| T1 | idle 根有后台任务，普通归档或整组归档 | waterfall 保留其他活动，宿主拒绝归档。任务完成后可归档 |
| T2 | A 与 B 各有任务，强停 A 及子会话，重复发 stop | A 终止且没有新请求、结果通知或停滞提醒。B 与无主任务正常，根句柄不被越权关闭 |
| T3 | 启动前、桥接打开后、纠偏排队、交接中、完成回调前插入 stop | 旧准备结果不能启动或转移，队列暂停，临时引用释放，已保存结果不被改写 |
| T4 | 空闲 UI 根、AGY 子句柄、外部持有者、慢释放与部分删除 | 自有释放一次，外部未释放时保留失败，超时后能收尾。仅确认消失者失效。解档或删除失败不自动续跑 |
| T5 | 冷启动、停机丢事件、活动 Worktree、同路径不同 hostId | 禁止依据失效身份续聊或发布，用户改动仍可定位，远端不获得本地写权限 |
| T6 | Native / PTC，普通调用与临时执行，串联卸载或撤权 | 共享工具不误撤权，撤销后不能沿用旧绑定，工具输出和 AGY 读历史可恢复 |
| T7 | 首轮 fork、Team 默认切换、长会话压缩 | 无双派单、无继承前缀重复统计，未结组每次有效压缩至多重锚一次，关闭组不重发 |
| T8 | 真 CLI、打包安装、浏览器窄宽屏 | 插件能激活，设置、Dock、工具卡、合并入口可用，严格包检查和全套通过 |

[inferred] 将 T1–T4 放在独立注册表测试中，复用 §2 夹具，以事件和可控 Promise 驱动竞争，避免固定等待。至少把关键停止场景纳入 `scripts/test-host-compat.mjs` 的正式套件，确保其引用也能由打包导入器解析。T5–T7 扩展既有套件。以下为实施后的命令，运行目录应位于 /tmp 之外，DSH_INSTALL_DIR 指向独立安装的目标 CLI 包目录。

```bash
set -eu
export DSH_TEST_CLI_PACKAGE="${DSH_INSTALL_DIR:?}/package.json"
node -e 'require("node:assert/strict").equal(require(process.env.DSH_TEST_CLI_PACKAGE).version,"0.4.0-alpha.2")'
npm ci --ignore-scripts --strict-peer-deps --registry=https://registry.npmjs.org/
npm run typecheck
npm run build
npm run test:focus -- goal-turn-hold local-agent-bridge-revocation delivery-state runtime-hygiene-batch1 integration
npm test
npm run test:ui
bundle_dir="$(mktemp -d)"
artifact="$(npm pack --ignore-scripts --silent --pack-destination "$bundle_dir")"
node scripts/test-host-compat.mjs 0.4.0-alpha.2 "$bundle_dir/$artifact"
```

## 9. 风险与回滚

- 旧操作在 stop 之后才拿到句柄，或停止恰好与成功结算相撞。按操作代次复查并释放晚到资源，区分已提交回执与能否继续通知。
- 删除超时后宿主的停止回调仍可能执行。只针对捕获的旧句柄收尾，不按 ID 误杀新实例。不在注册表写队列里等待另一个注册表写操作。
- 任何跨会话误停、恢复后自动重发、删除阻塞、丢失交付或原型校验失败都阻断发布。按 A–D 分提交，发布前可回退整组。已部署则一起回退至已验证的 Octopus 3.8.4 与 DSH alpha.1，先保全未合并工作区与配置，不降级重写宿主会话文件。P1 单独回退。

## 10. 文件与测试锚点

[inferred] 以下为候选改动范围。§6 中仅需回归的模块默认不改。

| 范围 | 入口 |
|---|---|
| 清单和门禁 | `package.json`、`package-lock.json`、`src/adapter/dsh/reviewed-coverage.ts`、`scripts/test-host-compat.mjs`、`docs/ARCHITECTURE.md:57`。沿用 `.github/workflows/publish.yml` 与 `.github/workflows/host-canary.yml` |
| DSH 生命周期 | `src/adapter/dsh/runtime.ts`、`local-agent-tools.ts`、`local-agent-turn-driver.ts`、`dispatch/handoff-queue.ts`、`dispatch/delivery.ts`。事件协调可抽同层小模块，避免堆入调度类 |
| AGY 定向撤销 | `src/adapter/engines/agy/engine.ts`、`runtime/delegation.ts`，优先复用现有释放函数 |
| 测试 | 拟新增 `test/workspace-session-stop.test.ts`。已有 `test/goal-turn-hold.test.ts:89`、`test/agent-confinement.test.ts:224`、`test/local-agent-bridge-revocation.test.ts:341`、`test/integration.test.ts:141`、`test/delivery-state.test.ts:86`、`test/runtime-hygiene-batch1.test.ts` |

## 11. 可复用实施上下文

<details><summary>结构化交接与证据清单</summary>

```yaml
implementation_context:
  task_summary: 按 A–D 将 Octopus 的正式宿主切至 DSH 0.4.0-alpha.2，补齐归档及永久删除前的按会话停止。
  acceptance_criteria:
    - 普通归档识别后台任务，强停不再唤醒。
    - 定向停止涵盖准备、续聊、交接和释放，其他会话不受影响。
    - 保留未合并修改和独立运行资料，过期授权不可复用。
    - T1–T8 与正式打包安装全部通过。
  evidence_provenance:
    schema_version: 2
    head_commit: c28fbdd99bdef3cc47b8f547ab2cce53a74bd2d8
    generated_plan_path: docs/plans/2026-12-26-gitnexus-plan-dsh-alpha-two-compatibility.md
    global_dirty_digest:
      algorithm: sha256
      canonicalization: gitnexus-evidence-provenance-v2 NUL-framed UTF-8 records
      value: 0a9c85780067d9afcd0764f307b60891e3cee927ee11eaeb5ec7826d10fd82cd
    cited_path_manifest:
      - path: .github/workflows/host-canary.yml
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:b2d743fc27267f74ede80e3237aa67dd7862a7c81d78cebd0dbf95558bcd13dc
        index_digest: sha256:b2d743fc27267f74ede80e3237aa67dd7862a7c81d78cebd0dbf95558bcd13dc
        worktree_digest: sha256:b2d743fc27267f74ede80e3237aa67dd7862a7c81d78cebd0dbf95558bcd13dc
        untracked_digest: absent
      - path: .github/workflows/publish.yml
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:47137be8ae4806e70b7c3e83e6a79f0d9d518c63aaec2b02880e788afa437acf
        index_digest: sha256:47137be8ae4806e70b7c3e83e6a79f0d9d518c63aaec2b02880e788afa437acf
        worktree_digest: sha256:47137be8ae4806e70b7c3e83e6a79f0d9d518c63aaec2b02880e788afa437acf
        untracked_digest: absent
      - path: PRODUCT.md
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:91ecd1b4356dd07e086b0b4d102019855a7ffa0db0b82bae9e3056245d0c0392
        index_digest: sha256:91ecd1b4356dd07e086b0b4d102019855a7ffa0db0b82bae9e3056245d0c0392
        worktree_digest: sha256:91ecd1b4356dd07e086b0b4d102019855a7ffa0db0b82bae9e3056245d0c0392
        untracked_digest: absent
      - path: cordis.patch.yml
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:f406edd3a79f02366571a59a7f3d589623372ad113d52908c7308bc785b34e38
        index_digest: sha256:f406edd3a79f02366571a59a7f3d589623372ad113d52908c7308bc785b34e38
        worktree_digest: sha256:f406edd3a79f02366571a59a7f3d589623372ad113d52908c7308bc785b34e38
        untracked_digest: absent
      - path: docs/ARCHITECTURE.md
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:aa92441816efcd8c30bc348e3701e2ae7b028841e311528f976b066a10b3d7bb
        index_digest: sha256:aa92441816efcd8c30bc348e3701e2ae7b028841e311528f976b066a10b3d7bb
        worktree_digest: sha256:aa92441816efcd8c30bc348e3701e2ae7b028841e311528f976b066a10b3d7bb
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
      - path: package-lock.json
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:81576446f121db2183ff560c69b60192e124efb5740b9d9f44f7a1d1eb3dff2c
        index_digest: sha256:81576446f121db2183ff560c69b60192e124efb5740b9d9f44f7a1d1eb3dff2c
        worktree_digest: sha256:81576446f121db2183ff560c69b60192e124efb5740b9d9f44f7a1d1eb3dff2c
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
        head_digest: sha256:d662138fb82dbd54a8a9541de2c68cd1d0392bfbd0947b846f8d60ed77aa55f0
        index_digest: sha256:d662138fb82dbd54a8a9541de2c68cd1d0392bfbd0947b846f8d60ed77aa55f0
        worktree_digest: sha256:d662138fb82dbd54a8a9541de2c68cd1d0392bfbd0947b846f8d60ed77aa55f0
        untracked_digest: absent
      - path: scripts/test-host-compat.mjs
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:25d2c259742d68248575aa0fe923fdaa9598e9edd910571e6f7a0aa9bacbe5a5
        index_digest: sha256:25d2c259742d68248575aa0fe923fdaa9598e9edd910571e6f7a0aa9bacbe5a5
        worktree_digest: sha256:25d2c259742d68248575aa0fe923fdaa9598e9edd910571e6f7a0aa9bacbe5a5
        untracked_digest: absent
      - path: scripts/test-ui-settings.mjs
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:2a7e7528a2be61fb6bfb5ff67d668add8fc6d907657e5cd845295097cf9f9578
        index_digest: sha256:2a7e7528a2be61fb6bfb5ff67d668add8fc6d907657e5cd845295097cf9f9578
        worktree_digest: sha256:2a7e7528a2be61fb6bfb5ff67d668add8fc6d907657e5cd845295097cf9f9578
        untracked_digest: absent
      - path: src/adapter/dsh/coordinator-prompt-governance.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:9135fa617158ebb6db6978fee14aaf2d73d0f43eb03cbeafff7e21eb3de187ff
        index_digest: sha256:9135fa617158ebb6db6978fee14aaf2d73d0f43eb03cbeafff7e21eb3de187ff
        worktree_digest: sha256:9135fa617158ebb6db6978fee14aaf2d73d0f43eb03cbeafff7e21eb3de187ff
        untracked_digest: absent
      - path: src/adapter/dsh/delivery-context.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:908281085af5741d62bd4a27495a974156bf29ac4e5639916ad58388b1d5ebbc
        index_digest: sha256:908281085af5741d62bd4a27495a974156bf29ac4e5639916ad58388b1d5ebbc
        worktree_digest: sha256:908281085af5741d62bd4a27495a974156bf29ac4e5639916ad58388b1d5ebbc
        untracked_digest: absent
      - path: src/adapter/dsh/dispatch/delivery.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:e9d3ec645c5d6ff0af0943ea045bcf57284615a583c068a80d4c08a222d69dcc
        index_digest: sha256:e9d3ec645c5d6ff0af0943ea045bcf57284615a583c068a80d4c08a222d69dcc
        worktree_digest: sha256:e9d3ec645c5d6ff0af0943ea045bcf57284615a583c068a80d4c08a222d69dcc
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
        head_digest: sha256:5240cbc2d32b8c23713ee065635a0cddb29e7d771577b506df006c83c1c37611
        index_digest: sha256:5240cbc2d32b8c23713ee065635a0cddb29e7d771577b506df006c83c1c37611
        worktree_digest: sha256:5240cbc2d32b8c23713ee065635a0cddb29e7d771577b506df006c83c1c37611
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
        head_digest: sha256:0fa2f19cead4c0316fbc7836fdddac6334c8d425dbebf02d197d6b674336add3
        index_digest: sha256:0fa2f19cead4c0316fbc7836fdddac6334c8d425dbebf02d197d6b674336add3
        worktree_digest: sha256:0fa2f19cead4c0316fbc7836fdddac6334c8d425dbebf02d197d6b674336add3
        untracked_digest: absent
      - path: src/adapter/dsh/local-agent-turn-driver.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:0525cabaae5da74a57e4fa1b99be7cffc2fec3679726b4fbd8300dc49eed4720
        index_digest: sha256:0525cabaae5da74a57e4fa1b99be7cffc2fec3679726b4fbd8300dc49eed4720
        worktree_digest: sha256:0525cabaae5da74a57e4fa1b99be7cffc2fec3679726b4fbd8300dc49eed4720
        untracked_digest: absent
      - path: src/adapter/dsh/manual-merge-policy.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:7f730649a4e3df75b52d020b87698b64a4e3ca1688a5aba05dbb97d638755824
        index_digest: sha256:7f730649a4e3df75b52d020b87698b64a4e3ca1688a5aba05dbb97d638755824
        worktree_digest: sha256:7f730649a4e3df75b52d020b87698b64a4e3ca1688a5aba05dbb97d638755824
        untracked_digest: absent
      - path: src/adapter/dsh/reviewed-coverage.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:1c71e53727798255024162211b427e72d05cc3ac62ad5b5cd72527cc73476b9f
        index_digest: sha256:1c71e53727798255024162211b427e72d05cc3ac62ad5b5cd72527cc73476b9f
        worktree_digest: sha256:1c71e53727798255024162211b427e72d05cc3ac62ad5b5cd72527cc73476b9f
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
        head_digest: sha256:cabff502e96eb0b983bf0d22690517f8bc8a205b34b31ee191546a062ed470cb
        index_digest: sha256:cabff502e96eb0b983bf0d22690517f8bc8a205b34b31ee191546a062ed470cb
        worktree_digest: sha256:cabff502e96eb0b983bf0d22690517f8bc8a205b34b31ee191546a062ed470cb
        untracked_digest: absent
      - path: src/adapter/dsh/tool-usage.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:6c1b65aec822ee8255c0bc48ff754bc9f94e20b99d7a5988219f552cdf465678
        index_digest: sha256:6c1b65aec822ee8255c0bc48ff754bc9f94e20b99d7a5988219f552cdf465678
        worktree_digest: sha256:6c1b65aec822ee8255c0bc48ff754bc9f94e20b99d7a5988219f552cdf465678
        untracked_digest: absent
      - path: src/adapter/engines/agy/engine.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:0c3a16108ef84614ffb41b16237b6c712aa4e60b6232175cad9646b92b9564fd
        index_digest: sha256:0c3a16108ef84614ffb41b16237b6c712aa4e60b6232175cad9646b92b9564fd
        worktree_digest: sha256:0c3a16108ef84614ffb41b16237b6c712aa4e60b6232175cad9646b92b9564fd
        untracked_digest: absent
      - path: src/adapter/engines/agy/provider/prompt-builder.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:d4b352b2a24f276c77c7fdee8eee4bff8e4ff84edb6763da3d2dff0177072d41
        index_digest: sha256:d4b352b2a24f276c77c7fdee8eee4bff8e4ff84edb6763da3d2dff0177072d41
        worktree_digest: sha256:d4b352b2a24f276c77c7fdee8eee4bff8e4ff84edb6763da3d2dff0177072d41
        untracked_digest: absent
      - path: src/adapter/engines/agy/provider/read-history-gate.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:e2f9143b762e04f0b2022e914c461f8da692ad97e8a7d5244cd1802e55e69ede
        index_digest: sha256:e2f9143b762e04f0b2022e914c461f8da692ad97e8a7d5244cd1802e55e69ede
        worktree_digest: sha256:e2f9143b762e04f0b2022e914c461f8da692ad97e8a7d5244cd1802e55e69ede
        untracked_digest: absent
      - path: src/adapter/engines/agy/runtime/delegation.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:236f41f2b1be6d1223cf5ab6c8b4be244796c7f37e3e013c6c3bd09f8b353962
        index_digest: sha256:236f41f2b1be6d1223cf5ab6c8b4be244796c7f37e3e013c6c3bd09f8b353962
        worktree_digest: sha256:236f41f2b1be6d1223cf5ab6c8b4be244796c7f37e3e013c6c3bd09f8b353962
        untracked_digest: absent
      - path: src/ui/client.tsx
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:b53b873bbe19c4ef1febf4b91387cad24ff513acb9ef7926e018f2dea845e3f5
        index_digest: sha256:b53b873bbe19c4ef1febf4b91387cad24ff513acb9ef7926e018f2dea845e3f5
        worktree_digest: sha256:b53b873bbe19c4ef1febf4b91387cad24ff513acb9ef7926e018f2dea845e3f5
        untracked_digest: absent
      - path: test/agent-confinement.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:779bee8efc3baab70462d36b650a5ae500a83a5cbae357091a297a822a58be24
        index_digest: sha256:779bee8efc3baab70462d36b650a5ae500a83a5cbae357091a297a822a58be24
        worktree_digest: sha256:779bee8efc3baab70462d36b650a5ae500a83a5cbae357091a297a822a58be24
        untracked_digest: absent
      - path: test/delivery-state.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:ba637a2f6ed863482af057fc15475c21f1848427efc28f43de8457d73145b946
        index_digest: sha256:ba637a2f6ed863482af057fc15475c21f1848427efc28f43de8457d73145b946
        worktree_digest: sha256:ba637a2f6ed863482af057fc15475c21f1848427efc28f43de8457d73145b946
        untracked_digest: absent
      - path: test/goal-turn-hold.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:c68d242c64bc8aa5979415aef13e4189586213b16e02b5d452c14d98cab4353a
        index_digest: sha256:c68d242c64bc8aa5979415aef13e4189586213b16e02b5d452c14d98cab4353a
        worktree_digest: sha256:c68d242c64bc8aa5979415aef13e4189586213b16e02b5d452c14d98cab4353a
        untracked_digest: absent
      - path: test/helpers.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:7d7bcfb586b920705d0fedcd505e64fb33de2fbc6be34f1f4da77f88e141514e
        index_digest: sha256:7d7bcfb586b920705d0fedcd505e64fb33de2fbc6be34f1f4da77f88e141514e
        worktree_digest: sha256:7d7bcfb586b920705d0fedcd505e64fb33de2fbc6be34f1f4da77f88e141514e
        untracked_digest: absent
      - path: test/integration.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:1a52e0c47fbb586f0ceeb5ec1884e7207de44422dec53c3fc4364ab068e274e0
        index_digest: sha256:1a52e0c47fbb586f0ceeb5ec1884e7207de44422dec53c3fc4364ab068e274e0
        worktree_digest: sha256:1a52e0c47fbb586f0ceeb5ec1884e7207de44422dec53c3fc4364ab068e274e0
        untracked_digest: absent
      - path: test/local-agent-bridge-revocation.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:943a0105a147536d907c6d29ae4ba0493c4787aa16703c2870b62c24d9fcdfcb
        index_digest: sha256:943a0105a147536d907c6d29ae4ba0493c4787aa16703c2870b62c24d9fcdfcb
        worktree_digest: sha256:943a0105a147536d907c6d29ae4ba0493c4787aa16703c2870b62c24d9fcdfcb
        untracked_digest: absent
      - path: test/octopus-phase3-worktree.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:ae7094ab2a7ce416241d9b549bf090cda7db09475b54a890b894f5077373466d
        index_digest: sha256:ae7094ab2a7ce416241d9b549bf090cda7db09475b54a890b894f5077373466d
        worktree_digest: sha256:ae7094ab2a7ce416241d9b549bf090cda7db09475b54a890b894f5077373466d
        untracked_digest: absent
      - path: test/runtime-hygiene-batch1.test.ts
        object_kind:
          head: regular
          index: regular
          worktree: regular
          untracked: absent
        state: clean
        rename_from: null
        rename_to: null
        head_digest: sha256:ae17c73ed6140cdc6fc0458024dc803305701f56ae57cf2fb4c0e886c5410060
        index_digest: sha256:ae17c73ed6140cdc6fc0458024dc803305701f56ae57cf2fb4c0e886c5410060
        worktree_digest: sha256:ae17c73ed6140cdc6fc0458024dc803305701f56ae57cf2fb4c0e886c5410060
        untracked_digest: absent
  primary_symbols:
    - symbol: isCompatibleDshVersion
      file: src/adapter/dsh/reviewed-coverage.ts
      lines: 15-28
      role: 区分正式声明与能力探测
    - symbol: LocalAgentTurnDriver.checkAdmission
      file: src/adapter/dsh/local-agent-turn-driver.ts
      lines: 90-97
      role: 派单前准入
    - symbol: LocalAgentTurnDriver.release
      file: src/adapter/dsh/local-agent-turn-driver.ts
      lines: 459-465
      role: 定向终止并抑制通知
    - symbol: LocalAgentTools.afterTurnSettled
      file: src/adapter/dsh/local-agent-tools.ts
      lines: 908-974
      role: 停后不再纠偏或拉起队列
  related_symbols:
    - symbol: LocalAgentTools.forget
      relationship: CALLS
      relevance: 持有者释放后调用 driver.release
    - symbol: deliveryNotice
      relationship: regression
      relevance: 压缩后仅重锚打开组
  execution_path:
    - 接收归档活动查询并保留其他响应
    - 按 sessionIds 同步使旧操作失效
    - 定向取消并释放自有句柄
    - 仅确认删除后失效相关缓存，拒绝自动重发
  pdg_constraints:
    - description: 能力下限独立于 VERIFIED_DSH
      affected_statements:
        - src/adapter/dsh/reviewed-coverage.ts:24
        - src/adapter/dsh/reviewed-coverage.ts:25
      implementation_consequence: 正式声明、运行时兼容判断和原型分别验收。
    - description: compactions 参与打开组过滤和摘要键
      affected_statements:
        - src/adapter/dsh/delivery-context.ts:105
        - src/adapter/dsh/delivery-context.ts:106
      implementation_consequence: 验证真实替换和重复回放，保留 v2。
  architectural_patterns:
    - pattern: DSH 适配层协调所有权
      example_location: src/adapter/dsh/runtime.ts:452
      usage_guidance: 下层不导入宿主包，专属行为经装配根接入。
  files_to_modify:
    - file: package.json
      symbols:
        - engines.dsh
        - peerDependencies
        - devDependencies
      intended_change: 对齐依赖和注册表夹具
    - file: package-lock.json
      symbols: []
      intended_change: 严格重解并核对
    - file: src/adapter/dsh/reviewed-coverage.ts
      symbols:
        - VERIFIED_DSH
      intended_change: 目标基线
    - file: src/adapter/dsh/runtime.ts
      symbols:
        - OctopusRouter
      intended_change: 绑定工作区事件
    - file: src/adapter/dsh/local-agent-tools.ts
      symbols:
        - uiRootHandles
        - afterTurnSettled
      intended_change: 管理所有权与抑制续跑
    - file: src/adapter/dsh/local-agent-turn-driver.ts
      symbols:
        - checkAdmission
        - release
        - launch
      intended_change: 定向取消与最后准入
    - file: src/adapter/dsh/dispatch/handoff-queue.ts
      symbols:
        - runQueueActionFromUi
        - commitHandoff
      intended_change: 防异步交接越过停止
    - file: src/adapter/dsh/dispatch/delivery.ts
      symbols:
        - handleDelivery
      intended_change: 唤醒前复核
    - file: src/adapter/engines/agy/engine.ts
      symbols: []
      intended_change: 按需复用会话回收
    - file: src/adapter/engines/agy/runtime/delegation.ts
      symbols: []
      intended_change: 验证撤销链并补缺口
    - file: scripts/test-host-compat.mjs
      symbols: []
      intended_change: 加入停止场景
    - file: docs/ARCHITECTURE.md
      symbols: []
      intended_change: 更新基线与保留边界
  tests:
    - file: test/workspace-session-stop.test.ts
      scenarios:
        - 新增，T1–T5，含真实 WorkspaceRegistry 及外部持有对照
    - file: test/goal-turn-hold.test.ts
      scenarios:
        - T2 正常后台回复仍可唤醒
    - file: test/agent-confinement.test.ts
      scenarios:
        - 版本及身份校验
    - file: test/local-agent-bridge-revocation.test.ts
      scenarios:
        - T6 原生与 PTC 撤权
    - file: test/delivery-state.test.ts
      scenarios:
        - T7 压缩重锚
    - file: test/integration.test.ts
      scenarios:
        - T7 Team 默认切换
    - file: test/runtime-hygiene-batch1.test.ts
      scenarios:
        - AGY 临时会话无落盘
  verification_commands:
    - set -eu
    - export DSH_TEST_CLI_PACKAGE="${DSH_INSTALL_DIR:?}/package.json"
    - node -e 'require("node:assert/strict").equal(require(process.env.DSH_TEST_CLI_PACKAGE).version,"0.4.0-alpha.2")'
    - npm ci --ignore-scripts --strict-peer-deps --registry=https://registry.npmjs.org/
    - npm run typecheck
    - npm run build
    - npm run test:focus -- goal-turn-hold local-agent-bridge-revocation delivery-state runtime-hygiene-batch1 integration
    - npm test
    - npm run test:ui
    - bundle_dir="$(mktemp -d)"
    - artifact="$(npm pack --ignore-scripts --silent --pack-destination "$bundle_dir")"
    - node scripts/test-host-compat.mjs 0.4.0-alpha.2 "$bundle_dir/$artifact"
  risks:
    - 外部句柄仍持锁
    - 旧回调唤醒或误杀新实例
    - 沙箱掩盖 /tmp 下的测试文件
  assumptions:
    - 单目标策略，核对正式清单与 CI 矩阵。
    - 独立资料沿用保留政策，检查删除前后的 Worktree 与运行记录。
  open_questions:
    - 是否另需双版本正式支持或联动数据清理，两项均排除在默认范围外。
  avoid:
    - 禁止越权释放借用根句柄、全局停机或隐式删除用户文件。
    - 禁止将 canary 结果视作正式门禁。
    - 证据未漂移时无需重复全仓发现。
```

</details>

## 12. 假设、开放问题与延后项

- [assumed] 默认只正式支持 alpha.2。若需同包同时支持 alpha.1，须先为两个宿主分别运行正式打包检查，覆盖单 ID 和批量停止。
- [assumed] 宿主永久删除后，插件独立记录、账号和用户 Worktree 继续遵循既有保留策略。若需联动彻底擦除，应单独定义范围、恢复与用户确认，当前不自动执行。
- [inferred] 延后改用宿主搜索做全文检索、新的远程写入路径、原生 fork 取代本地派单、模型图谱调整以及 TS 主版本升级。均缺少本次适配的直接需求。未进行真实付费模型试跑或测量性能收益。

## 13. 完成定义

A–D 全部达标，T1–T8 有可复查证据，正式打包验证通过，发布说明明确支持版本、归档行为和数据保留边界。当前只完成分析与基线验证。
