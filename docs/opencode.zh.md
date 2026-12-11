# 在 Octopus 中使用 OpenCode 2.5.1

OpenCode 支持只读文本任务、后台结果和原生续跑。默认关闭，关闭时跳过 CLI 探测。普通自动选模、自动能力回退和自动填表继续使用原有执行器。仅填写模型名不会启用 OpenCode。

## 启用和选模

1. 在运行 DSH 的 **Linux x86-64** 主机准备 OpenCode **2.5.1** 独立可执行文件。本版针对 Debian/Ubuntu 的 glibc 布局，要求支持非特权 user、PID 和网络 namespace 的系统 bwrap（含 `--disable-userns`）、`/usr/bin/dash`、`/usr/bin/socat`、OpenSSL 3 运行库和系统 CA。bwrap 和辅助程序须由 root 所有，禁止 setuid、setgid 和组或其他用户写入。
2. 在 Octopus 本机 Agent 设置打开 **OpenCode** 并保存。高级设置可填 CLI 路径；留空时按 PATH、`~/.opencode/bin/opencode` 查找。只读执行器要求本轮实际写策略为只读。在自动 worktree 策略下，普通 `code-review` 和 `scout` 任务保持只读。
3. 刷新本机状态，或调用 `local_agent_status({"refresh":true})`。探测在独立沙箱中创建空 ACP 会话，读取 model 配置项，不发 prompt。结果取会话目录与本版免密名单（`opencode/big-pickle`、`opencode/deepseek-v4.1-flash-free`）的交集。实际可选项以当前返回为准。执行时重新检查目录，并要求 CLI 确认选中值。

已有配置也可在 `routing.localAgents.agents` 下增加一项，保留现有 Codex 和 AGY 配置。

```json
"opencode": { "enabled": true, "command": "/absolute/path/to/opencode" }
```

## 派单、取结果和续跑

在拥有项目的 DSH 主会话调用 `local_agent_delegate`。若省略 `model`，Octopus 从该执行器本次可用模型中选取。下面的调用使用默认后台模式。

```json
{
  "agent": "opencode",
  "category": "code-review",
  "description": "核对入口的错误处理",
  "prompt": "请阅读 src/index.ts，指出错误如何返回给调用方。",
  "constraints": { "requiresStrictReadOnly": true }
}
```

- 从回执取 `runId` 和 `turn`，调用 `local_agent_result({"run_id":"<runId>","turn":1})` 读取该轮结果。运行中可用同一组参数调用 `local_agent_cancel`。
- 续跑调用 `local_agent_delegate({"category":"code-review","description":"复核结论","prompt":"哪处最需要补测试？","resume_run_id":"<runId>"})`。保留原 DSH 会话和目录，使用新回执中的轮号取结果。
- 场景路由也可手动把某个分类的主选或备选设为探测到的 OpenCode 模型。例如在 `routing.scenarioRoutes` 保存 `"code-review":{"primary":{"channel":"local","agent":"opencode","model":"opencode/big-pickle"}}`，该分类即可通过 `smart_subagent` 派单。通用模型例外表不为自动派单引入 OpenCode。

## 数据和执行边界

- 每轮重新复制允许的工作区文件，以只读快照挂载为 `/workspace`。根目录包括 README 系列 Markdown、LICENSE、package.json、tsconfig.json。递归目录限 `src`、`docs`、`test` 和 `tests`，扩展名限 JS/TS、Markdown、Python、Rust、Go、Java、CSS、HTML、C/C++ 源文件。跳过隐藏项、node_modules、项目 AGENTS.md / CLAUDE.md、链接、子挂载、特殊文件和超过 1 MiB 的文件。总量超过 32 MiB、扫描超过 30,000 项或深度超过 32 层时拒绝。未跟踪的普通源码也可能进入快照，请按实际提交给模型的项目内容选择工作目录。
- 进程从空环境启动，使用私有 HOME、临时目录和只读 `OPENCODE_CONFIG_DIR/AGENTS.md`。仅挂载列出的运行库、程序、CA、快照和本任务数据库。模型请求通过私有网络 namespace 内的回环端口和本轮专用 Unix socket 转发至 `opencode.ai:443`；TLS 由 OpenCode 处理。需要宿主可以直连该端点。用户的代理、Unix socket、凭据、MCP、插件、Git 元数据和主机 HOME 均不会挂入。
- 每个 DSH 会话与 run 的组合在 `<stateDir>/opencode/` 下有自己的私有目录。原生会话数据库及宿主侧绑定记录保留以供续跑，按规范路径、设备和 inode 校验工作目录，使用 SQLite 写锁互斥执行。清理这些目录会使对应 run 无法原生续跑。正常结束、取消和超时会终止私有进程组并移除本轮快照和规则。
- 本版不接受工作区写入、worktree、图片、外部读取路径、账号、MCP 桥、实时 steer、自选推理强度或 Fast Mode。仅需文本回复时可无桥运行。没有经过验证的通用 shell、目录枚举或全库搜索能力声明。沙箱、依赖或协议校验失败时，状态或该轮结果会给出失败原因。
- CLI 若上报本轮 token 用量，会随结果返回经校验的计数；不估算费用或剩余额度。免费模型即使出现在目录中也可能返回 HTTP 429，此时不会改用另一个账号或收费模型。

## 开发与验收

`node --experimental-strip-types --test test/opencode.test.ts test/octopus-adapter-spi.test.ts` 使用受控 ACP 子进程验证路由、后台派单、结果、取消、超时和续跑。具备所需 namespace 的 Linux 主机还会运行离线沙箱见证程序，检查文件、环境和写边界；受限容器检查拒绝路径。该测试不调用模型服务。

在源码仓库根目录可做进一步验收（不会更新正在运行的 DSH 配置）：

```bash
# 真实本机 CLI + DSH 测试宿主，核对工具注册与可选模型，不发模型提示
node --experimental-strip-types scripts/smoke-opencode-routing.mjs --probe
# 断网验证工具发现、调用、撤权、在途取消；真实 CLI，本地脚本模拟模型上游
python3 scripts/opencode-capability-probe.py --fixture
# 可选：用指定的免密云模型做两轮原生派单，需要网络及可用额度
node --experimental-strip-types scripts/smoke-opencode-routing.mjs --live
```

关于图片、会话分叉和宿主工具共享的实测及未开放范围，见[接入决策与能力记录](architecture/opencode-acp.md)。
