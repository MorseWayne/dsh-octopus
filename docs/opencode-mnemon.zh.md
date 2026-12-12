# OpenCode 的 Mnemon 项目查询边界

`src/adapter/dsh/opencode-mnemon.ts` 按主会话实测的 DSH `0.2.3-alpha.4`、`dsh-mnemon@0.5.66` 和默认三层策略实现宿主侧绑定、限次与文本筛选。仅增加模块不会向 OpenCode 开放工具。模块不读取记忆文件，不安装贡献，不创建或更改配置。

## 桥的调用约定

桥从正在执行的主会话委派中取原始 `agent`、`ToolStep` 和原项目绝对目录，逐项调用 `captureOpenCodeMnemon(ctx, agent, step, cwd, name)`。返回 `undefined` 时不列出、不调用该项。成功后获得三个成员。

- `definition` 是原步骤声明的原生定义，留在宿主。桥负责核对委派身份、共享策略、原始审批和外发授权。
- `current()` 复核会话、轮次、项目、挂载、定义和配置。发现失效后，该绑定永久关闭。查询用掉额度后仍可用它检查能否交付。
- `query(keyword, signal, execute)` 在调用前和返回后检查绑定与中止信号。桥提供的 `execute(args)` 必须用同一代理、步骤和信号走原生管线，保留审批、guard、当前轮次锁定的 View、参与、授权和预算检查。只交回成功且未被屏蔽或替换的原生结果 `value`。不要直接调用 `definition.execute` 或转发渲染文本。

桥负责监听撤权并中止在途调用，在原生管线查找工具正文和对外发送前复核 `current()`。模块没有事件订阅。两次检查之间发生又恢复的配置变化，需由桥监听 `loader/volatile-update` 等事件处理。当前轮次结束后，后台查询也失去授权。

## 绑定与项目归属

1. 从 `profileContext.installAnchor` 核验包名、版本、`lib/index.js` 入口及 Cordis 挂载。要求唯一适用的活动 fiber，同时存在 `dsh-mnemon.lifecycle-root()` 与 `dsh-mnemon: Source tool lifecycle`。同一 fiber 必须提供宿主和代理实际使用的 `mnemonMemory`。只核对服务身份及 `installContributions` 方法，不调用该方法。
2. 原生注册表、原步骤声明、代理可见定义与挂载自身直接层必须一致。直接层没有逐项注册者字段，归属核对依赖该版本每个直接注册的 `mnemon_*` 对应一个活动 `tools.register()` effect。实测普通会话两边均为 16 项。实现动态比对数量，拒绝多余冒名项、作用域遮蔽和仅经 include 提供的定义。
3. 要求规范绝对 `cwd`、主会话头的 `cwd` 与本地 `workingDirectory` 严格相等。拒绝远程环境和子代理。插件负责从项目目录计算工作区身份。
4. `ProfileMnemonSettings.resolve` 每次读取 `fiber.config` 中的字符串。模块同时核对 `fiber.effectiveConfig`，只对 Cosmokit 的 `isVolatile` 确认的值调用 `get()`。仅读取 `storageScope` 和本查询对应的 `documentsScope` 或 `memorySpacesScope`，不遍历配置或读取敏感字段。
5. 两份配置的 `storageScope` 必须一致且为 `workspace`（项目下的 `.mnemon`）或 `workspaces`（按规范项目路径生成独立 ID）。集合范围只接受省略或 `storage`。未设存储范围、全局、自定义、集合单独指定工作区、配置冲突都拒绝。捕获后即使在两种允许的存储布局间切换，原绑定也会失效。

## 查询与输出

同一宿主会话按 `openTurnStartSeq` 计次。多个委派、重复捕获和并发请求共享每类每轮一次的额度。有效请求进入原生管线前占用额度，失败或取消不补发。无效关键词不触发原生调用。

| 查询 | 唯一入参形式 | 接受的原生结果 |
| --- | --- | --- |
| `mnemon_document_search` | `{ query, limit: 4, includeArchived: false }` | 核对回显查询、未含归档、总数和 `results`。仅取 `status: 'active'` 行的 `content`。 |
| `mnemon_recall` | `{ query, limit: 6, mode: 'keyword' }` | 核对回显查询与模式，仅取已确认本地项目来源的 `results[].content`。 |

默认策略已经将文档检索的底层记录投影到 `results`。命中可能来自标题或分词。优先选含原词的安全短句，没有原词时可取该命中的首个安全短句。不会把建议、提示、标题、来源路径、分数、记忆体信息或渲染结果拼入输出。

该版本的官方 recall 查询当前轮次已授权的 Memory Spaces，不查询 Runtime 热记忆，也不传 `memoryBodyIds`。本模块接受已核实的 `memoryProviderId: 'mnemon-native'`、`source: 'user'` 结果。这里的 user 表示项目经验由用户输入。还需具备记忆体 ID、名称、类别和能力对象，排除个人类标记、远程来源、授权缺失或冲突字段。项目归属依靠已核验的宿主范围、原生执行和本地来源，不要求用户列出 ID。

关键词限 2 至 80 个字符且最多 192 个 UTF-8 字节，最多八段，可用常用汉字、英文字母和数字，以空格、连字符、下划线、中文逗号或顿号分隔。例如“账号”“执行”“项目路径”均可查询。正文支持常见中文标点和简单 Markdown 标题、强调与列表。每项最多一句，去重后最多三句，每句不超过 200 个字符和 384 字节。没有可交付短句时返回空字符串。取消、结构错误和宿主异常只返回统一错误。

筛选会舍弃含路径、代码、常见命令、密钥特征、控制字符或指令的候选内容。字符规则可能误删技术描述，也无法识别所有隐含指令或无特征秘密。交付时仍需原始外发审批，并将短句作为不可信项目资料处理。

## 离线验证

在仓库根目录运行以下命令。测试用 NativeHarness、合成包、真实的配置引用和 ToolExecutionPipeline，覆盖仅标题命中、用户输入的项目经验、配置变化、冒名、限次、guard 和异步撤权等情况。另在隔离宿主中使用安装版 Mnemon 与默认三层策略验证过两项查询，底层记忆程序和模型由本地脚本模拟，不读取真实记忆。

```bash
TMPDIR="$PWD" NODE_DISABLE_COMPILE_CACHE=1 node --experimental-strip-types --test --test-isolation=none test/opencode-mnemon.test.ts
NODE_DISABLE_COMPILE_CACHE=1 node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
```
