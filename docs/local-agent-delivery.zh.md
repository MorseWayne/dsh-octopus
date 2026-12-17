# 本地助手停了，怎么知道活干没干完？

看**这一轮的交付回执**，不要只看时长、绿色状态点或最后一条工具调用。几秒钟就返回一段有用答案可以是正常交付；读了几个文件以后停了、没给答案，则不是。回执也不是验收单：是否解决原问题，还是由主助手对照要求检查。

| 情形 | 该怎么处理 |
| --- | --- |
| 只读调研 | 先声明不可缺少的能力。只使用本轮实际提供的原生或桥接工具；不能用终端冒充缺失的检索能力。 |
| AGY 因策略拒绝而停下 | 查看本轮拒绝原因和已观察到的动作；插件拒绝不是用户亲手点了拒绝。不要为取得一个成功状态而扩大权限或换号重试。 |
| 正式任务交回报告 | 对照原要求核对结果、证据和未完成项。写任务检查实际 diff，必要时独立跑测试；报告里说“通过了”不代替验收。 |
| 写到一半被打断 | 保留现场，先核对已有变更，再决定是否显式续同一任务。没有 diff 或没有捕捉到工具调用，不能证明没有其他副作用。 |
| OpenCode 修改代码 | 与 AGY / Codex 共用标准隔离工作树（`octopus/<runId>`）与统一 OS 沙箱（支持在自身分支安全 `git commit`）。完成后检查实际 diff、按需续聊、丢弃或由用户手动合入。详见 [OpenCode 使用说明](opencode.zh.md) 与 [ADR-0001](architecture/execution-foundation-adr.md)。 |
| 看历史或重启后恢复 | 用派单回执的 `run_id`（可省略 `turn` 默认取最新轮，也可传具体 `turn` 或空参数列出本会话任务）查询 `local_agent_result`（支持热缓存与冷归档只读回查）。不要把最新一轮的答复借给上一轮，也不要从旧版的“已完成”反推新回执。 |

## 怎么派一单

- `smart_subagent` 的 `image` 或 `constraints.requiresImage` 只筛选视觉模型。实际附图用 `imagePaths`，申请本轮额外只读文件或目录用 `readPaths`。本地直派对应 `image_paths` 和 `read_paths`，续聊时需重新提供。
- Codex 支持图片，当前 RPC 没有单独授予额外只读根的接口。嵌入式 AGY 与受限 OpenCode 均支持两类输入（图片还需所选模型声明 `imageInput`）。普通 DSH 子助手和原生 Team 当前不接收这两类输入。预演只检查是否需要交付，实际提交仍会校验路径和权限。没有符合既有规则的候选时会拒绝派单，路径不会改写进 DSH 提示词。
- 只需读几个文件：派单时给出工作区内的文件路径，不用要求 shell。必须自己找文件时，派单方可在 `constraints` 声明 `requiresDirectoryListing`（列目录）或 `requiresWorkspaceSearch`（跨文件搜内容）。只有确实要执行命令时才声明 `requiresShell`。没法满足的候选在开跑前被筛掉，路由不会因此扩大权限。旧版 POSIX ACP 允许的少数固定目录查询，不等于通用终端或全文搜索。
- 需要正式产物：`local_agent_delegate` 用 `require_task_report: true`，`smart_subagent` 用 `requireTaskReport: true`。后者不会回退给不支持本地回执的执行器。可写 AGY 自动要求报告；其他执行器也可显式要求，普通问答不必套模板。

## 收到回执后看哪几项

1. **有没有交东西？** `receipt.delivery` 的 `answer` 是普通答复，`report` 是通过格式与本轮身份校验的报告；`missing` 是没收到要求的答复或报告，`invalid_report` 是收到的报告无效。`status: completed` 单独只说明执行结束。正式报告用 `taskReport` 看摘要、检查证据、声明的改动和剩余缺口。
2. **为什么停？** `receipt.source` 区分宿主策略拒绝 (`host_policy`)、宿主取消 (`host_cancel`)、对端取消 (`peer_cancel`)、上游错误 (`upstream`) 和重启中断 (`host_restart`) 等。拒绝了一次工具请求后如果仍给出了有效答复，可以同时看到已交付与 `policyDenials`；这两件事不矛盾。
3. **可以合并吗？** `pending_review` 是待验收，`incomplete` 是有缺口，`not_requested` 是普通问答没有要求验收。宿主在取得完整工作树清单时会核对报告所列路径；这不能证明检查结果属实、工作区里没有别的变更或没有外部副作用。先看实际差异和未完成项，再决定是否合并或续跑。

**时间花在哪？** 用 `local_agent_result({ run_id, turn })` 读取具名账号 AGY 的 `evidence.agyAttemptTimings`。每次执行尝试一条，按尝试顺序排列；同一任务的下一轮单独记录。`startToReadyMs` 是执行器开始到 ACP 会话就绪，`readyToFirstActivityMs` 是就绪到第一条消息、思考或工具活动，`executionMs` 是首次提示的执行与结果处理，`recoveryMs` 是拒绝后补充总结，`teardownMs` 是进程、租约和子助手收尾。`totalMs` 不含前面的路由探测、工作树和工具桥准备，也不含事后的 diff 和回执写入。各字段有重叠，不要相加；未观测到的阶段不写，`0` 表示观测到了但不足以计成 1 毫秒。启动前被拦或旧回合没有这些数据是正常的。

## 比较 AGY 版本时看什么

在有权读取本地运行历史的机器上，从项目或插件包目录运行：

```sh
node scripts/agy-readonly-metrics.mjs /path/to/local-agent-runs.json.turns
```

这是离线只读统计，不会启动 Agent 或上传数据。每个版本都有分母 `turns`：仅包含仍在保留期内、具有新观测字段的已结算 AGY 只读回合。`observedTerminalRate` 是其中**观察到原生终端请求**的比例，不代表用户拒绝率，也不能证明没发过未观察到的请求；`deliveryRate` 是其中回执确认收到答复或有效报告的比例，受阻报告也计为“交了报告”，不代表成果被验收。比较时同时看样本数。

版本缺失或版本标签无法安全识别时，单列 `unknown`；其他引擎、未观测和旧回合计入 `uninstrumentedOrOther`，损坏或无法读取的记录单列 `unreadable`，不混进分母。没有样本表示**暂无数据**，不是零故障。输出不带提示词、命令、路径、账号或答复原文。

## 怎么确认旧任务没有拖慢保存？

在源码仓库运行 `node scripts/bench-run-persistence.mjs`。它在临时目录生成两组相同长度的模拟任务，分别保留 1 条和 40 条，再只更新其中一条。比较两行的 `bytes`（该次保存写给文件系统的数据量）比比较单次 `flushMs` 更可靠：磁盘和系统负载会影响耗时，但其他 39 条没有变化的任务不应让写入量跟着增长。脚本不访问实际任务记录，也不调用模型。
