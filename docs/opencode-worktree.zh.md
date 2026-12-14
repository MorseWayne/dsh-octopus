# OpenCode 单文件工作树编辑

**这里生成一份供审阅或丢弃的单文件建议。** 在本地 DSH 项目主会话明确要求修改一个文件后，主助手调用原生 `local_agent_delegate`，每个新任务单独确认。自动选模和场景规则不能代替这次确认。此入口不需要打开 `nativeWrite` 或 `directWrite`。

要让 OpenCode 自己编辑多份文件、运行本地检查并交由智能合入复核，请用[原生受管工作树](architecture/opencode-native-worktree.md)，省略 `editPaths`。需要一次性写回当前项目时，另见[直接写入](architecture/opencode-direct-workspace.md)。

## 使用条件

- Linux x64、Node 24、DSH 0.2.3-alpha.4，具备原有 OpenCode 2.5.1 沙箱、可用的 `/proc/self/fd` 和系统 `/usr/bin/git`。OpenCode 已启用并检测到该入口支持的免密模型，或已[在 OpenCode 登录](opencode.zh.md#用已登录的供应商读代码)并明确指定完整 `model`。仅在普通文本目录中可见不足以授权单文件建议。
- Octopus 的 `routing.localAgents.writePolicy` 必须是 `worktree`。默认的 `read-only`、直接写入策略 `workspace-write` 均拒绝本入口。**这项全局设置也会影响其他本地执行器的默认行为。** 本功能不会替用户改设置。
- DSH 主会话当前的 `sandboxPolicy` 必须允许写入当前项目，且会话与工作目录仍有效。父会话使用允许项目写入的模式即可，不需要增加可写根、关闭沙箱或升到完全访问。宿主审批须为 `ask`，只有当次 `allowed-once` 有效。
- 工作目录须为普通 Git 项目根。插件状态目录须已存在、与项目分开，且由当前用户控制。拒绝非空的 `worktreeSharedDirs`、`worktreeSetupCommand`、开启的 `worktreeSyncUncommitted` 以及项目根存在的 `.worktreeinclude`。不会默认链接 `node_modules`，也不运行初始化命令。
- 只接受一个已跟踪的、与 HEAD 内容一致的非空 UTF-8 普通文件，原文与替换后各最多 16 KiB。可用 `README.md` 或 `src/`、`docs/` 下的 `.ts`、`.tsx`、`.js`、`.jsx`、`.py`、`.rs`、`.go`、`.md`。相对路径最多 160 个字符，允许最多五层子目录，目录名和文件主名仅用 ASCII 字母、数字、下划线和短横线。
- 拒绝链接、子挂载、嵌套仓库、可执行文件、隐藏项、项目指令文件、常见敏感名称及部分凭据特征。过滤不能识别所有秘密。**审批前请人工核对文件和提示是否适合外发。**

## 派单和核对

例如，要修改已提交的 `src/hello.ts`，可以使用以下请求。

```json
{
  "agent": "opencode",
  "category": "deep",
  "description": "把问候语改为中文",
  "prompt": "仅把 hello 常量的 Hello 改为你好，保留其余内容。",
  "worktree": true,
  "editPaths": ["src/hello.ts"]
}
```

可以指定允许的免密 `model`，或用 `run_in_background: false` 等待短任务。可选的 `constraints` 只接受 `writeMode: "worktree"` 和 `requiresWorktree: true`。省略所有其他字段。不能混用账号、技能、MCP、图片、额外读取路径、指定工作目录、命令能力、分叉或续聊。工作台新建、自动路由、交接和队列都不能发起这类写入。

1. 核对原生审批提示中的项目、文件、提交和实际模型。确认后，任务与该文件内容会经 OpenCode Zen 发给免密模型，或通过你明确指定的原生登录发送给对应供应商。后者使用空工作区、禁用全部工具，只接收提示中获准发送的文件正文，内容可能保留在原生历史中。拒绝、取消、关闭审批或未能取得授权时不会提交模型提示。已发出的数据无法撤回。
2. 后台回执只说明宿主接单。用同一个 `runId` 和 `turn` 调用 `local_agent_result({"run_id":"<runId>","turn":1})`。运行中可用同一组参数调用 `local_agent_cancel`。
3. 对于 `completed` 的任务，核对 `evidence.writeBoundary` 为 `worktree`，且 `evidence.changedFiles` 仅含获批文件。在工作台该任务的差异视图核对增删。成功仅证明宿主已写入并读回实际差异，不包含编译、测试或正确性保证。
4. 工作台标明「仅审阅，不写回原项目」。不采纳时选择**丢弃**并确认。若要采纳，请先审阅差异，再自行将需要的改动应用到原项目。专用工作树不参与自动清理、智能合并、冲突处理或手动合并。助手不能用 `local_agent_worktree` 代替用户处置它。修改需求请新建任务，再次审批。

## 实现与限制

宿主按文件描述符检查路径、挂载、文件身份和内容。源仓库内不启动 Git，不读取其配置正文或运行钩子。只支持实体 `.git` 目录下的 SHA-1 仓库，HEAD 直接指向提交或普通分支的独立引用，所需提交和树对象须为可验证的松散对象，压缩前后分别不超过 512 KiB。仅有打包对象或打包引用、链接工作树作为来源、仓库布局无法验证时安全拒绝。即使目标文件干净，刚克隆或刚完成垃圾回收的仓库也可能不符合条件。

宿主在 `<stateDir>/opencode-edit-<runId>/store.git` 创建私有的单文件基线提交，再登记关联工作树 `checkout/`。任务中的 `baseCommit` 属于私有仓库，`worktree.openCodeEdit.head` 记录源 HEAD。源项目文件、分支、索引和工作树登记均不修改。建议的改动保留为私有工作树中未暂存的差异。

免密 CLI 在原沙箱中只看到该文件经 SHA-256 校验的只读快照。原生登录 CLI 不挂载工作树。两条路径均不授予本地工具和宿主工具。模型只可返回有序的 `{"path":"src/hello.ts","content":"完整替换文本"}`，响应最多 32 KiB。宿主不会执行响应中的命令或应用补丁。没有实际变化、路径不符、多余字段、无效输出、原文件或托管目录被替换、权限失效、取消及超时均不能凭模型回复报成功。

任务失败或取消后，已创建的私有基线仍可能保留，可从工作台丢弃。工作树、其 Git 管理文件或目录身份被外部改动后，差异读取和丢弃也可能被拒绝，以免误读或删除其他内容。丢弃只移除专用工作树和私有 Git 仓库。任务记录和 OpenCode 的本地会话数据按原机制保留。

## 离线验证

设置 `DSH_INSTALL_DIR` 指向本机 alpha.4 安装目录，在源码树内使用临时 HOME 和临时目录运行以下专项检查。

```bash
node --experimental-strip-types --test --test-isolation=none test/opencode-worktree.test.ts
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
```

测试使用原生工具注册、沙箱策略和审批服务，临时创建 Git 仓库，模拟 OpenCode 沙箱对端。覆盖原仓库不变、可审阅差异、丢弃、授权变化、隔离目录替换、迟到结果和入口互斥。未连接模型服务，也不验证真实账号、线上推理、浏览器界面或本机沙箱可用性。
