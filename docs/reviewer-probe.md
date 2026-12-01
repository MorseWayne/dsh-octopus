# 在 rc.5 宿主中试一次复核样例（操作员维护模式）

这是**传输诊断，不是部署、授权或选模开关**。每张一次性许可只检查一个精确目标；通过也不让该渠道成为生产裁判。探针用固定合成数据和空工具集，不创建 Agent/子助手，不传对话历史、附件、工作区内容或自定义输入。未把它加入默认 bundle、HTTP/RPC、聊天命令或模型工具。

## 操作前

- 需要本机操作员控制的 **POSIX / Node 24 / 正常授权的 DSH 0.2.2-rc.5**、与该 checkout 对应的已构建产物（须导出 `runReviewerProbe`），以及目标插件的现有登录。请勿用 agent shell 启动，不读或复制凭据、不设置替代服务地址。
- 本版 launcher 没有从另一个 Node 进程调用已运行 Web 进程中任意宿主函数的接口。`dsh headless` 会建会话，不能替代这个检查。浏览器已登录本身也不是这个脚本的 CLI 权限。**对一个还在运行的 Web/TUI profile，不要执行第二条启动命令。**
- 优先选择**已经存在、已授权且当前停机**的测试 profile。名称叫 `router-test` 不能证明它有同一套插件、已登录或未运行。若只能使用正在服务的 Web，须单独获准维护重启，按原服务管理方式在原本唯一的实例启动命令中追加一项临时 `--patch`；得不到维护窗口就停止。不要创建 profile、复制 web 登录、编辑 profile YAML 或永久安装这一叠层。
- 精确靶标仅为 `codex` = `openai-codex/gpt-6.2-sol`（`dsh-codex-subscription@3.2.36`），`acp` = `antigravity-acp/gemini-4-hydrogen`（`@morsewayne/dsh-agy-acp@1.1.2`）。操作员确认该 profile 内这就是自己批准的已登录渠道；安装版本、活动 Loader 条目和注册路由的检查**不是注册所有权的认证**。若对实际提供方有疑问，不运行。

## 单次命令

在本 checkout 根目录、以正常启动该 profile 的 OS 用户执行。将 `PROFILE` 换成已核实的现有 profile；一次只选择 `codex` 或 `acp`，**不要循环两个渠道**。每个渠道的额度需要独立同意。

```sh
PROFILE=router-test                          # 示例，须先核实已有且停机
TARGET=codex                                 # 单测 ACP 时：TARGET=acp
OVERLAY=$(node scripts/reviewer-probe.mjs prepare "$PROFILE" "$TARGET" --confirm-one-host-stream) &&
  printf '已生成临时叠层（尚未请求模型）：%s\n' "$OVERLAY"
```

`prepare` 只创建私有临时目录和 10 分钟内有效的叠层。它**不会启动、停止或连接任何 DSH 实例**。下一步才可能使用额度。对于已确认停机、原本就用 CLI 启动的测试 profile，运行：

```sh
dsh --profile "$PROFILE" --patch "${OVERLAY:?必须先生成单次叠层}"
```

这是该 profile **本来那次**启动，而不是额外旁路进程。若原有 app 有启动选项，保留它们，并将 `--patch` 放在 app 选项之前。生产维护场景只把这项叠层交给负责原服务的操作员，不要照抄测试环境的独立启动命令。宿主与准备脚本须共享该目录（包括相同的 `TMPDIR`、OS 用户和 checkout）；有私有临时命名空间或远程服务时不能直接传用。

宿主加载完成后，同一 `ctx.llm` 检查活动 provider 与 exact 模型目录，固定样例最多调用一次 `prepareCall`、一次 `stream`。`consumed` 用独占创建在探测前占位；重复叠层、HMR、重启、错误和超时均不自动重试。查看**该操作员的** `[reviewer-probe]` 行，或在准备终端查看脱敏结果：

```sh
cat -- "$(dirname -- "${OVERLAY:?}")/result.json"
```

正常 Host 结果仅 `target`、`prepared`（已准备）、`streamInvoked`（已调用宿主流）、`responseObserved`（截止前读到宿主非空内容事件）、`outcome`。例如 `outcome: "approved"` 只说明固定样例得到了合格的 JSON 批准；无托管远端收据、无身份/费用/模型权重独立性保证。`invalid-response`、`timeout` 或 `stream-failed` 不等于“没有计费”。若外层 preflight 失败，结果只有固定阶段、目标与 `attemptedProbe`。若已存在 `consumed` 而没有结果，视为**状态未知，不重试**。不记录上游输出、报错文本、账号、提示或 token。

**一次宿主调用 ≠ 一次底层请求。** 目录发现可能联网。Codex 的订阅包装不保证把 160 token 截断传给上游。该版本 ACP 有 `purpose` 时转入 auxiliary 路径：新只读会话、空 MCP 列表、拒绝权限请求；这不证明底层 helper 无任何读权限或等同沙盒。桥在非严格模型路由下可对账号故障转移。若授权指的是“至多一次上游网络请求/扣费”、明确不允许 failover，或不接受该桥的隔离边界，**不要执行该目标**。本次维护不会改变生产裁判准入或智能派单配置。
