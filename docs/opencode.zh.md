# 在 Octopus 中使用 OpenCode

Octopus 将本机已安装的 OpenCode CLI（要求语义版本 `>= 2.0.0`，通过 ACP 协议通信）接入统一的执行底座：与 AGY 共用 [OS 沙箱层](../src/adapter/sandbox/confinement.ts)（Linux `bwrap`）、[共享 ACP 运行时](../src/adapter/acp/turn-runner.ts)与[薄委托权限策略](../src/adapter/acp/delegated-policy.ts)。

> 旧版 Zen 免密目录、静态账号绑定、单文件 JSON 提案（`editPaths`）、独立分叉（`fork`）、`sharedContext` 隔离投影与 ELF SHA-256 锁版本均已退役。详见 [ADR-0001](architecture/execution-foundation-adr.md) 与 [SECURITY.md](../SECURITY.md)。

## 启用与选模

1. **安装并登录 OpenCode**：安装本机 OpenCode CLI（`>= 2.0.0`），以运行 DSH 的系统用户在 OpenCode 内完成供应商登录与模型配置。DSH 默认依次从已保存的 `agents.opencode.command`、`PATH` 与 `~/.opencode/bin/opencode` 查找可执行文件。Linux 受限派单需要可用的 `bwrap`（Bubblewrap）。
2. **启用与刷新**：在 **调度中心 → 代理与账号** 启用 OpenCode，保存并刷新。DSH 会通过受限 ACP 探针验证版本下限、沙箱可用性与 HTTP MCP 能力，并按需通过受控 `opencode serve --stdio` 读取已登录供应商与模型列表（仅保留脱敏模型目录与能力元数据，不向浏览器暴露密钥）。
3. **默认模型与路由**：在 **场景路由** 中选择完整模型 ID（`provider/model`），也可在未显式指定模型时优先采用 OpenCode 本地配置的默认模型。若某个供应商返回认证失败（如 `API_KEY_INVALID`），插件会对该供应商触发短暂冷却以避免连续重试同一失效凭据。

## 能力与任务边界

OpenCode 与 AGY/Codex 共享一致的能力契约与 OS 沙箱边界：

| 场景 | 行为说明 |
| --- | --- |
| **只读调研（`read-only`）** | 在 Linux `bwrap` 只读挂载下运行完整本地只读工具链（原生 `read`/`grep`/`glob`/`list` 及受限只读命令），不再做 32 MiB 目录拷贝裁剪。 |
| **隔离 Worktree 开发（`worktree`）** | 使用标准 `octopus/<runId>` Git linked worktree，采用 Option A（`safe-commit`）挂载边界：可正常修改文件、运行构建/测试、并在自身分支本地 `git add` / `git commit`，同时内核锁死 `hooks`/`config`/`HEAD`/`refs/heads/main`。完成后可在工作台查看 diff、行级批注、续聊或手动合入。 |
| **共享宿主工具（MCP Bridge）** | 接入与 AGY/Codex 相同的回环 HTTP 共享 MCP 桥，支持按策略共享只读 Mnemon 记忆、DSH 技能与白名单工具。 |
| **图片与外部只读路径** | 支持 `image_paths` / 工作台附图（需所选模型声明 `imageInput`）与 `read_paths` 外部只读路径，不再强行锁死为只读或禁用续聊。 |
| **原地续聊（Resume）** | 通过 ACP `session/load` / `session/resume` 延续同一任务线程；单次权限拒绝返回 `reject_once` 并记录 `policyDenials`，不会因单次工具被拒强杀整轮。 |
| **单次文本** | 设置页供应商面板仍保留独立的「单次文本」调用入口（直调本机受控服务，不读取工作区）。 |

## 故障排查与错误码

| 错误码 / 现象 | 含义与处理建议 |
| --- | --- |
| `opencode_missing` | 未找到 `opencode` 可执行文件。检查 `PATH`、`~/.opencode/bin/opencode` 或在设置中填写绝对路径。 |
| `opencode_sandbox` | Linux `bwrap` 不可用或受限隔离环境无法启动（fail-closed，不会降级裸跑）。检查 `bwrap` 安装与用户命名空间权限。 |
| `opencode_handshake` | OpenCode CLI 版本低于 `2.0.0` 下限或 ACP `initialize` 协议握手失败。升级 OpenCode 后重新刷新探测。 |
| `opencode_auth` | 上游供应商返回鉴权失败（如 API Key 无效或 OAuth 过期）。在 OpenCode CLI 中重新登录或更换供应商，刷新检测会清除冷却状态。 |
| `opencode_rate_limit` | 上游供应商触发限流或额度耗尽。切换其他模型或稍后重试。 |
| `opencode_mcp_handshake` | 请求需要宿主 MCP 桥，但本机探针未确认 OpenCode HTTP MCP 能力。刷新执行器状态后重试。 |
| `opencode_workspace` | 目标工作目录不存在、不可访问或与受保护凭据目录重叠。确认工作区路径后重试。 |
| `opencode_timeout` / `opencode_cancelled` | 本轮超时或被用户/宿主取消。可查看已落盘的事件与工作区改动后决定是否续跑。 |

## 开发与验证

```bash
# 快速单元测试（含分层约束、策略与沙箱单测）
npm run test:fast

# 聚焦 OpenCode 与统一沙箱底座测试
npm run test:focus -- agent-confinement acp-delegated-policy opencode-foundation opencode-routing

# 构建与全量测试
npm run build && npm test
```
