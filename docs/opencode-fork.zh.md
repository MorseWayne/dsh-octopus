# 从已完成的 OpenCode 任务分叉

在原 DSH 主会话中，请用户明确指定 OpenCode 和源 run。下面的示例从源任务的最后一个已完成轮次开始独立审查。请把示例 ID 换成该任务的实际 ID。

```js
local_agent_delegate({
  agent: 'opencode',
  fork_run_id: 'lar-0123456789ab',
  category: 'scout',
  description: '独立复核原结论',
  prompt: '从另一个角度检查上轮结论，列出可能遗漏的反例。',
  run_in_background: false
})
```

**确认前请检查源任务和模型。** OpenCode Zen 将把父会话历史再次发送给原模型，其中可能包括曾发送的技能正文、工具结果和私有资料。发送后无法撤回。审批会显示源 run、轮次和模型，每次新分叉都要由原生宿主单独批准。DSH 审批策略为 `never`、审批服务缺失、非原生工具步骤、审批被拒或取消时，均不会发送历史。DSH 的审批答复由宿主提供。

仅 `run_in_background` 可省略，默认后台执行。即使是后台调用，也先完成单次审批。要求源任务属于当前主会话，已有非空成功答复，处于已完成状态，使用免密 OpenCode、原模型和同一只读项目根目录。具名账号、目录覆盖、模型覆盖、工作树、额外读路径、技能、图片、MCP 和其他选项均拒绝。分叉和 `resume_run_id` 不能同时使用。每轮授权独立，历史中的工具结果不会赋予再次调用权限。

## 结果与续聊

- 后台回执提供新 `runId`、`turn: 1` 和 `forkedFrom`。用 `local_agent_result({run_id: '<子 run>', turn: 1})` 获取本轮结果。
- 成功时可见 `continuationMode: 'forked_thread'`、独立线程 ID 和 `evidence.openCodeFork` 中的源 run 与轮次。子轮的 `openCodeGrant` 应为空工具列表且 `skillSent` 为 false。调用方重放同一个已接单的调用 ID 时只读取保留记录。
- 续聊使用普通的 `resume_run_id` 指定子 run 或父 run。两者各自保留结果、轮号和数据库。删除其中一个任务记录不影响另一个继续执行。沿用原有历史保留与删除机制，删除记录不保证安全擦除本地数据库或远端历史。
- 准备阶段拒绝不会产生可续聊的线程。已接单后如遇失败、超时或取消，请检查子轮回执。未发布的子状态和临时副本会清理。若提示已写出，超时或取消无法证明上游未收到。宿主不会自动重试。

## 隔离和版本边界

支持范围为 Linux x64、Node 24、DSH 0.2.3-alpha.4 原生工具、固定摘要的官方 OpenCode 2.5.1 ELF、ACP 1，以及现有 bwrap 沙箱所需依赖。只在显式分叉调用时核验，普通选路和探测不自动分叉。分叉会多次启动 CLI，使用原有单轮执行超时预算。

1. 宿主核对任务与最后一轮结果、主会话、账号、线程、目录设备号和 inode，记录绑定文件和数据库文件状态。审批通过后重新检查。在父子各自的 SQLite 互斥锁下，宿主只读取父库和 WAL，使用私有临时文件恢复 WAL 并检查完整性。共享内存索引由 SQLite 重建。链接、损坏、未能完整恢复的 WAL、回滚日志和超限文件会被拒绝。主库和 WAL 各限 64 MiB。
2. 第一个无提示沙箱用 `session/list` 在空目录初始化当前版本的表结构。宿主只导入源线程所需的项目、会话、消息、回复片段和事件序号。不会把父目录、凭据表内容、MCP 配置、会话权限、待执行工作或其他线程交给子进程。仅支持能核对末答复的普通文本历史，消息和片段合计最多 32768 条。含附件、引用二进制数据、待处理输入或压缩等未支持的历史会拒绝。
3. 第二个无提示沙箱在筛选后的独立副本上调用一次 `session/fork`。要求新 ID、模型、父 ID、完整分叉边界及消息内容一致。仅将已核对的子线程导入子 run 的独立数据库，随后移除临时副本。
4. 最后一个沙箱用 `session/load` 回放子线程，检查父轮末条用户消息和助手答复对应的子消息 ID，核对原模型和授权后只发送一次新提示。发出时释放父锁。仅在本轮成功后公布子线程绑定。空会话错误 `-32602`、版本或能力不符、回放缺失和归属冲突均会终止流程。不会调用 `session/new`、换模型、用摘要重建或改试其他恢复方法。

### 2.5.1 的控制消息和分叉通知

宿主逐条核对 `session_message`。只跳过字段符合预期、带整数创建时间且模型与原任务一致的 `model-switched`，以及同样带整数创建时间且结果为 `succeeded` 的 `idle`。这两类记录不写入中间库，也不改变末条用户消息、助手答复或分叉边界。每条助手消息都必须能核对原模型。模型变更、失败或中断状态、附件、工具返回的文件和任何 `blob_ref` 都会使分叉终止。

源库的 `session_inbox` 必须为空。原生分叉后，临时子库只允许多出一条属于新线程的自动通知。宿主核对 ID 为 `msg_fork_notice_<子线程 ID>`，类型为 `synthetic`，投递方式为 `steer`，重启唤醒值为 0。载荷只能包含 `Fork notice` 描述和固定正文，正文须匹配官方 2.5.1 程序内置文本的 SHA-256 摘要。该通知不会进入最终数据库。其他待处理消息、重复通知或正文变动都会使分叉终止。

## 离线验证

在检出目录中使用已有依赖。设置 `DSH_INSTALL_DIR` 指向已安装的 alpha.4 包，核对测试输出中分叉用例没有跳过。

```bash
export DSH_INSTALL_DIR="$HOME/.nvm/versions/node/v24.23.0/lib/node_modules/@deepseek-ai/dsh"
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
node --experimental-strip-types test/opencode-fork.test.ts
node --experimental-strip-types test/opencode.test.ts
node --experimental-strip-types test/opencode-skill.test.ts
```

默认分叉测试使用合成 DSH 主会话、原生审批服务、脚本化答复、真实 SQLite 和内存 ACP 对端。检查审批调用及审计记录、WAL 与文件字节、历史与授权隔离、重复调用、父子续聊、取消、超时及失败清理。合成记录按序号 1、5、6、12 写入同模型选择、用户消息、助手消息和成功空闲标记，答复正文位于 `session_part`。测试核对分叉边界为序号 6，保留事件计数器，子库不含自动通知，并拒绝伪造通知与异常历史。

在允许 bwrap 创建用户和网络命名空间、具备 socat 的隔离测试机上，可额外运行下列真实 CLI 夹具。需要支持命名空间内回环和本机临时 Unix socket。夹具只使用新合成数据，复用仓库离线启动参数，不会调用生产模型出口。

```bash
OPENCODE_FORK_OFFLINE_BIN="$HOME/.opencode/bin/opencode" \
  node --experimental-strip-types test/opencode-fork.test.ts --offline-cli
```

额外用例应出现 `offline 2.5.1 CLI carries parent history only into its child` 并通过。它检查实际 CLI 能否读取投影库，脚本模型是否收到父轮消息和答复，以及父会话续聊是否看不到子提示。默认模拟测试、沙箱安全拒绝或仅有握手声明均不能证明这项真机验收通过。线上模型可用性、具名身份及外部服务未在该夹具中验证。
