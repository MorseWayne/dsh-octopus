# OpenCode 直接写入

适合范围明确、希望修改直接出现在当前检出区的新任务。每次使用一次性副本，成功发布后请检查当前项目的未暂存差异。若要先审后合或在原任务中续改，选[受管工作树](opencode-native-worktree.md)。只想看一份单文件建议时，仍用[单次审批入口](../opencode-worktree.zh.md)。

1. [启用 OpenCode 并刷新模型](../opencode.zh.md#启用和选模)。选当前目录中已确认免费、免密且支持 Chat Completions 与工具调用的官方模型（`openCode.nativeChat: true`）。Responses 模型不适用。
2. 在 **调度中心 → 工作方式** 选择「直接修改当前目录」（`writePolicy: "workspace-write"`）。在 **代理与账号 → OpenCode** 勾选「允许将校验通过的修改直接写回当前目录」（`agents.opencode.directWrite: true`）并保存。此开关默认关闭，工作树开关不能代替它。
3. 在拥有项目写权限的本地主会话新建开发任务，例如「请让 OpenCode 直接修正当前项目中已提交的错误提示，完成后列出修改路径」。可通过点名、已保存场景或已开启的自动调度选中符合条件的模型。只读请求仍保持只读。直接写入不能在原任务续聊，也不通过智能合入发布。

## 范围

- 仅支持可信 OpenCode 2.5.1、免密模型和物理的 Git 主检出区根目录。需要支持用户、PID 和网络命名空间的 Linux bwrap，以及系统 Python 3 检查 ACL 和扩展属性。不能组合具名账号、图片、额外读取路径、宿主工具或技能。
- 直接写入要求目录由当前用户拥有，且组和其他用户都没有写权限。若团队共享目录允许组写入（例如 `775`），请选择隔离工作树，不必为插件修改项目权限。
- CLI 在一次性副本中运行。复制候选必须是 Git HEAD 与暂存区一致、工作文件字节与 HEAD 一致的安全文本文件。脏文件、未跟踪文件、忽略文件、Git 元数据、隐藏项、配置和已识别的凭据不会进入副本。凭据识别覆盖常见命名和内容特征，含敏感文本的提交仍需用户判断是否适宜派单。
- 修改限投影中的普通文件。新文件限 `src/`、`test/`、`tests/`、`docs/` 下已有投影文件的目录，且必须是符合路径规则的非可执行文本。删除、权限变化、扩展属性、链接、配置改动、大小写碰撞和仓库忽略规则命中的新路径均会被拒。忽略检查使用仓库内的规则，不读取用户级 Git 配置。
- CLI 保持空 HOME、独立 PID 和网络命名空间以及固定目标的免密聊天补全中继。它可以在副本内执行可用的本地检查。主检出区和 Git 索引的写入能力没有授予 CLI。

## 发布与恢复

宿主在轮次完成后重新核对父授权、目录身份、配置、HEAD、索引、活动 Git 操作、相关忽略规则和目标内容。发布只替换核准的工作文件，变更仍未暂存。调度中心对同一仓库串行发布。共享同一状态目录的直接写入进程还使用 SQLite 租约，仓库忙时拒绝第二个独立进程。

在提交发布之前发生的失败或取消会丢弃副本。发布期间发生冲突时，宿主尝试回滚已写入文件，且不会覆盖竞争写入者重新建立的路径。发布完成后才处理到的取消不会回滚已发布的改动，本轮记录保留实际发布路径。文件级发布并非整个多文件批次对外部进程原子可见。

宿主被强制终止或回滚遇到冲突时，仓库根目录可能保留 `.octopus-direct-publish/`。该目录的 `plan.json` 按操作顺序列出目标和原先是否存在，`old-N` 保留移动出的原始 inode，`new-N` 或 `rollback-N` 可能保留待发布或回滚时移出的 inode。遇到该目录后直接写入与现有合并入口会拒绝继续。核对实际路径和备份后再人工恢复并移走日志。常规成功、失败或取消会清理对应的执行副本和已结算的发布日志。

## 定向验证

```bash
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
direct_test_home=$(mktemp -d)
(
  trap 'rmdir "$direct_test_home"' EXIT
  env -i HOME="$direct_test_home" PATH="$PATH" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    node --experimental-strip-types --test --test-isolation=none test/opencode-native-worktree.test.ts
)
```

下列验收需要支持 bwrap 的隔离环境。先将 `OPENCODE_SMOKE_BIN` 指向官方 2.5.1 程序的绝对路径。固定版本二进制经过生产摘要校验，模型由本地夹具提供。

```bash
direct_test_home=$(mktemp -d)
(
  trap 'rmdir "$direct_test_home"' EXIT
  env -i HOME="$direct_test_home" PATH="$PATH" GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 \
    OPENCODE_SMOKE_BIN="${OPENCODE_SMOKE_BIN:?Set the absolute path to OpenCode 2.5.1}" OCTOPUS_NATIVE_REAL_OFFLINE=1 \
    node --experimental-strip-types --test --test-isolation=none \
      --test-name-pattern='real 2.5.1 direct production sandbox' test/opencode-native-worktree.test.ts
)
```

本轮用合成仓库和模拟模型上游验证了真实 CLI 的两次编辑、一次命令检查和宿主发布。两份工作文件按预期改变，Git 索引保持原样。没有验证线上推理、真实账号或部署。
