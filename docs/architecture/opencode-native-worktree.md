# OpenCode 原生工作树编辑

适合需要多文件编辑、检查和续改的开发任务。OpenCode 在受限副本中工作，宿主将通过校验的差异放回受管 Git 工作树。这一步不会改动主检出区的工作文件。请通过 **智能合入（Smart Merge）** 复核并合入。

## 开始一次隔离修改

1. [启用 OpenCode 并刷新模型](../opencode.zh.md#启用和选模)。使用通过摘要核验的官方 2.5.1 Linux x64 程序。让主助手用 `local_agent_status` 查模型，在 `openCode` 字段下核对 `anonymous: true`、`nativeChat: true` 和 `price: "free"`。它必须支持官方 Chat Completions 和工具调用。Responses 模型不适用。
2. 在 **调度中心 → 工作方式** 选择「安全隔离改代码」（`writePolicy: "worktree"`）。关闭未提交改动同步，清空共享目录和初始化命令。在 **代理与账号 → OpenCode** 勾选「允许在隔离工作树中修改文件和运行本地检查」（`agents.opencode.nativeWrite: true`），保存。此开关默认关闭。
3. 在有源仓库写权限的本地主会话中发起普通开发任务，例如「让 OpenCode 在独立工作树修改导入逻辑和对应测试，运行可用检查」。可指定 OpenCode、匹配已保存场景，或在开启自动调度后按条件选中它。显式只读仍走只读执行。
4. 在工作台看差异和检查记录。成功完成且工作树仍有效时，可在原任务、原工作树和原生线程中续改。每轮重新核对权限和身份。失败或取消后先检查现场，需要继续时重新派单。

受管工作树从物理 Git 主检出区根目录的 HEAD 建立。外部 Git 驱动、配置引用、共享依赖等不受支持的布局会被拒绝。原生写入不能附加账号、外部读取路径、图片、宿主工具或技能。要让宿主只生成一份单文件建议，请使用[原有单次审批入口](../opencode-worktree.zh.md)。要写回当前检出区，请另看[一次性直接写入](opencode-direct-workspace.md)。

## 写入和检查

宿主创建独立副本并验证类型、硬链接、挂载和大小。OpenCode 只获得副本和本轮数据库临时目录。项目的 Git 元数据、OpenCode 配置、隐藏项和常见凭据文件不会进入副本。受支持的净变化包括普通文件的修改、新增和删除。宿主拒绝目录与文件互换、链接、特殊文件、排除路径和超出范围的文件名。副本最多 4,096 个条目和总计 64 MiB。路径与文件内容仍需用户判断是否适合发送给所选模型。

CLI 和本地命令在独立 PID、用户和网络命名空间内运行。沙箱使用空 HOME、选定的系统工具和库，模型请求只经本轮回环服务发送到固定的免密完成端点。中继拒绝 CONNECT、其他目标、重定向、私有凭据头和非文本内容。进程共享该回环端点，工具枚举和工具名不是隔离边界。CLI 的命令工具可以执行可用的本地检查，宿主不自动安装项目依赖。工作台记录 ACP 原生工具状态。轮次内的检查不能替代 Smart Merge 独立检查。

成功后，宿主校验原工作树未在后台变更，只把本轮普通文件改动放回受管工作树。失败、取消或校验错误会丢弃执行副本。文件写回阶段遇到错误时会尝试回滚。宿主被强制停止或回滚无法验证时会留下工作树旁的发布日志，后续操作需要人工检查日志和文件状态。

智能合入会在需要对照时分别为候选和基线准备无 Git 元数据的隔离副本，断网执行独立检查。检查环境可以只读挂载核验过的 Node 和 npm 运行文件，不挂载整个用户安装目录，不复用主区 `node_modules` 或模型中继。缺少所需运行时或依赖导致检查失败或无法验证时，不得发布。

## 定向验收

```bash
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
native_test_home=$(mktemp -d)
(
  trap 'rmdir "$native_test_home"' EXIT
  env -i HOME="$native_test_home" PATH="$PATH" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    node --experimental-strip-types --test --test-isolation=none test/opencode-native-worktree.test.ts
)
```

上述常规回归使用真实受管 Git 工作树、任务跟踪、适配器和智能合入候选，模拟 ACP 对端与最终检查。以下可选用例另外启动真实 2.5.1 CLI 和生产 bwrap 沙箱，在私有 Unix socket 上模拟模型。需支持命名空间，并将 `OPENCODE_SMOKE_BIN` 指向受信程序的绝对路径。

```bash
native_test_home=$(mktemp -d)
(
  trap 'rmdir "$native_test_home"' EXIT
  env -i HOME="$native_test_home" PATH="$PATH" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    OPENCODE_SMOKE_BIN="${OPENCODE_SMOKE_BIN:?Set the absolute path to OpenCode 2.5.1}" \
    OCTOPUS_NATIVE_REAL_OFFLINE=1 node --experimental-strip-types --test --test-isolation=none \
    --test-name-pattern='real 2.5.1 native production sandbox' test/opencode-native-worktree.test.ts
)
```

本轮在合成仓库验证了两份文件的修改、沙箱内的命令检查，以及智能合入候选的独立 `npm test`。主检出区原文件未变。用例指定的模型必须仍符合本机目录要求。通过检查不证明已合入真实项目、已部署或线上模型可用。

## 工作树归属和恢复

创建时记录 Git 基线、索引和文件归属。续聊及审阅只接受已提交基线及本任务留下、未经外部修改的文件。用户外加的未跟踪、忽略或隐藏文件会让验收失败，且不会进入模型副本。工具生成被忽略的输出时整轮拒绝发布，并报告原因。旧版创建、缺少可信归属记录的工作树需要新开任务或人工处理。

普通合并和普通冲突准备入口会提示使用 Smart Merge。原生工作树的发布必须通过 Smart Merge 快照审阅和最终检查。工作台应保留差异、审阅和丢弃，将普通合并操作替换为进入 Smart Merge。

显式丢弃及安全清理核对原存储路径、目录身份、Git 注册与文件归属。过期清理仅接受无修改的检出区。Git 先将已验证的检出区移入私有隔离目录。若迁移、删除或回滚中断，保留工作树旁的 `.opencode-publish-<工作树名>` 和相应记录供人工核对，普通清理不会递归删除这些目录。

本轮数据库写入临时副本。写回文件后，宿主先切换数据库并保存新线程的绑定，再移除发布日志。若此过程在文件写回后中断，续聊、差异、智能合入、丢弃和过期清理都会暂停。人工核对 `.opencode-publish-<工作树名>/plan.json`、`previous-ownership.json`、原文件备份及 `session.json` 指向的候选数据库。旧版会话目录内的 `native-unsettled` 也会阻止这些操作，即使首轮尚未保存线程绑定。

若可证明写回已完整回滚，宿主只更新已恢复文件的归属记录，先前已结算的差异仍可审阅和丢弃。遇到并发修改或无法证明完整回滚时保留发布日志和恢复文件，交由人工处理。会话在途期间会重新检查授权，关闭写权限或主会话撤权后会取消该轮。
