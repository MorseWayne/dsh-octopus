# OpenCode 本轮只读共享

在项目的 DSH 主会话里说「请让 OpenCode 核对索引实现、项目文档和看板进度，按需查阅相关技能和项目记忆」。主助手可根据任务填写 `sharedContext: true`。用户无需先列出文件、技能名、任务 ID 或记忆 ID。

```js
local_agent_delegate({
  agent: 'opencode',
  category: 'code-review',
  description: '核对索引实现和项目记录',
  prompt: '按需查阅相关资料，概括差异，给出文件位置和任务编号。不要引用私有正文。',
  sharedContext: true
})
```

同一线程继续查询时用原任务返回的 `runId`，再次请求本轮授权。

```js
local_agent_delegate({
  resume_run_id: runId,
  category: 'code-review',
  description: '复核索引边界',
  prompt: '复核上一轮发现的边界条件。',
  sharedContext: true
})
```

## 可查范围

沿用调度中心的共享工具设置。需要启用 OpenCode 和共享总开关，选择[当前目录](opencode.zh.md#启用和选模)中支持这一入口的免密模型，并从原主会话的 alpha.4 原生工具步骤派单。允许自动调度或本地编辑不会授予 DSH 查询权限。普通文本轮不自动挂载共享桥。工具目录仅列本轮获准的查询，提示中没有资料目录或正文。

| 来源 | 本轮工具 | 范围 |
| --- | --- | --- |
| 项目代码 | `workspace_list`、`workspace_search`、`workspace_excerpt` | 沙箱已复制的只读源码和少量根文件，可按路径关键词发现、按字面量搜索、从指定行读取片段 |
| 仓库文档 | 同上 | 同一投影中的 README、docs 和其他允许的文本，不读取投影外路径 |
| DSH 技能 | `skill_list`、`skill` | 需启用技能共享。只查询模型可见的候选名称和简述。只加载本轮发现且通过原生权限、版本和独立纯文本检查的技能 |
| Team 看板 | `team_task_list`、`team_task_get` | 需要原生 Team 权限、允许只读任务使用额外勾选工具、逐项勾选。列表返回摘要和 ID，详情返回一项的有限正文。要自动找任务请勾选列表 |
| Mnemon 项目文档 | `mnemon_document_search` | 需要只读 Mnemon、原始步骤声明、当前项目归属验证。仅接受查询词 |
| Mnemon 项目长期记忆 | `mnemon_recall` | 同样核验，只允许项目范围。无个人热记忆、记忆正文通用读取或写入接口 |

**Mnemon 的两个查询各限主会话每轮一次。** 只有当前项目、原生定义和本轮查询范围都能确认时才列出。见[版本和项目存储要求](opencode-mnemon.zh.md)。按需共享默认在前台等待，以免主会话先结束；显式后台或等待超时转入后台时，原主会话轮次结束就会撤销绑定该轮的 Mnemon 授权。工具被拒、执行失败、返回值被遮盖或授权撤回时不转发。

工作区查询只索引已有沙箱投影的同一份字节。根目录仅限投影允许的 README、LICENSE、package.json、tsconfig.json 和 src、docs、test、tests 下的指定文件类型。忽略隐藏项、符号链接、硬链接、跨挂载和特殊文件，并过滤可疑凭据文件名和常见密钥格式。读取片段只接受本轮列表或搜索返回的相对路径，最多 40 行、3800 个 UTF-16 码元。搜索每页最多 10 个文件，每个文件返回首个命中。投影和格式过滤无法识别所有嵌在普通文本里的敏感信息，只对适合外发的项目授权。

## 确认和撤权

- 此入口仅支持免密、只读 OpenCode。指定 Zen 或本机兼容账号、要求写入、工作树、图片、外部读目录、终端或其他不支持的执行能力会拒绝。工作台不能代签授权。没有通用工具转发、第三方服务、宿主文件读取或脚本执行入口。
- DSH 在派单前显示本轮的免密身份、实际模型、可用来源和工具、限额及历史留存提示。只有单次同意才会继续。原生工具自身的请求审批和守卫仍然有效。审批关闭、拒绝、不可用或原生工具缺少必要批准时，不自动改派或降级。
- 每轮从捕获原始步骤起最多 10 分钟，最多 24 次查询、同时 2 次。单次结果最多 16 KiB，累计最多 64 KiB。授权绑定会话、原始工具声明、目录身份、当前配置、本轮执行身份和模型。工具调用、原生执行和结果交付都复核。撤权后不能在本轮恢复，结束时关闭通道。查询失败会使这一轮失败。
- 续聊不继承授权。已经发送的内容可能保留在 OpenCode 原生线程和服务商历史中，并在续聊时继续使用，无法撤回。Octopus 不把工具正文或宿主错误原文写进任务结果。当前轮会拦截直接回显和将已发正文复制进后续工具参数的情况，无法保证识别改写或编码后的文本。
- `skillName` 仍只用于用户明确点名的一项技能，保留独立的一次性审批。`constraints.requiresMcpBridge` 仍要求至少一项已获准的 Team 查询。两者都可与 `sharedContext` 组合。只请求 Team 时不会额外申请其他来源。

## 离线验证

使用 Node 24，将 `DSH_INSTALL_DIR` 指向本机已安装的 DSH 0.2.3-alpha.4 CLI 包目录。

```sh
node --experimental-strip-types test/opencode-context.test.ts
node --experimental-strip-types test/opencode-skill.test.ts
node --experimental-strip-types test/opencode-mcp.test.ts
node --experimental-strip-types test/local-agent-bridge-revocation.test.ts
node node_modules/typescript/bin/tsc -p tsconfig.json --noEmit
```

组合测试从注册的委派工具发起，使用隔离 DSH 宿主、原生 Team / 技能 / 审批、生产适配器、ACP 交换和两层 HTTP 处理器。常规用例以合成资料和内存流替代真实数据、CLI 和模型。归属与投影另见 `test/opencode-mnemon.test.ts`。
