# dsh-team-router → DSH 0.2.3-alpha.3：新会话交接

**起点：本地 `main` 的 `b519a2c5ed8ce4d5d9d947180f00d6d16f638b26`。这个提交是升级前的功能基线，不是 alpha.3 的实现。** 先用 `git status -sb` 和 `git log -3 --oneline` 核对本地历史，不要从远端旧版另起炉灶。开始修改前先用大白话说明实施方案，取得用户确认。不要更改正在使用的 DSH 配置来让测试通过。

## 已完成，不要重做

- 固定规则、只管插件入口的智能选模（`smart_subagent`）、旧版强制复核（`reviewed_subagent`）是不同模式。普通委派和 Team Lead 委派均有离线宿主测试。
- 智能模式操作已确定：选智能选模 → 下拉勾选模型 → 保存。未锁定档位的模型使用该渠道实时支持的合格档位；空名单不派单。候选名单、模型授权、裁判同意三者互不替代。
- 静态能力库已有 17 款模型（13 Gemini、4 GPT）。官方产品规格、同套件参测档位和当前渠道接入状态分开展示；浏览不写配置。详见[现行行为](../README.md#固定规则智能选模与旧版强制复核)及[架构边界](../docs/ARCHITECTURE.md)。这是 rc.5 基线，其中“授权后须新建会话”的说明**必须随此次迁移更新**。

## 已核实的起点与缺口

- 上次通过 `cordis_inspect → Runtime.getVersion` 实查正在运行的宿主为 `0.2.3-alpha.3`，Node 为 `v24.23.0`。本地 profile 指向本项目的 `link:` 仍在，但当时 Host 插件目录和 Web 配置插槽都未见 router 挂载。链接存在不代表插件已加载；在新会话重新检查，不要使用版本豁免。
- 当前[清单](../package.json)仍为插件 `1.1.3`、三个旧 rc 精确版本；开发依赖与测试夹具仍是 `0.2.2-rc.5`，前端是 React 18。用 alpha.3 宿主类型做的内存对照出现 **15 条诊断**（当时仍用旧 React 类型，不能算完整的迁移错误清单）。
- 基线提交前复跑 `npm run check`：类型和构建通过，245 个测试中 240 通过、0 失败、5 跳过。跳过的是需要旧版宿主连接或官方 Pi 适配器的 rc.5 用例；升级前在完整 rc.5 环境曾 245/245 通过，离线 Chrome 也跑通过。两者都**不是**新版验收，不要删掉失败测试或靠增加跳过来宣布兼容。

## 建议的实施顺序

1. **建立 alpha.3 测试入口和实时授权。** 固定目标宿主版本，校准开发依赖与测试夹具；不要只放开 `engines.dsh`。把[旧会话授权投影](../src/adapter/dsh/authorization.ts)和[普通/Team 调用点](../src/adapter/dsh/runtime.ts)改为读取宿主 `ctx.subagentModelSelection.allowedRoutes()`。启用时只认精确 `provider/model`，父模型不自动豁免；关闭或未挂载时，显式选择仅限当前父路由。启用但清单无效是错误，不能当作关闭。`defaultRoute()` 对无显式目标的委派有独立语义，不是授权。提名时读取，在等待裁判、确认或目录查询后，提交前再次读取；Team 直接调用 `startActivation` 的路径不能漏查。设置页和报错不可再建议为授权重开会话。
2. **迁移工具注册与提交。** 对照[派单](../src/adapter/dsh/reviewed-dispatch.ts)、[旧执行器检查](../src/adapter/dsh/reviewed-coverage.ts)、[保存门槛](../src/adapter/dsh/reviewed-readiness.ts)及[预检](../src/adapter/dsh/activation-preflight.ts)。alpha.3 已移除旧 `register(...,{when})`、`executable`、`toolSet` 和旧执行器。按 Agent 暴露工具，按 `exec.definition` / 原步骤的 `toolStep` 核验同一工具，通过 `ctx.tools.execute` 保留审批、guard 与一次性调用约束。遇到替换或撤下的工具、或仅暴露 `run_code` 且无法证明实际目标的 PTC 入口，不要自行补抓新快照、按名字猜测或调用底层工具绕行。移除普通和 Team 的模型可写 `cwd`；子助手跟随调用方工作区。原生工具仍没有 `category` 参数或公开 `subagent/resolve-route`，保留受管入口。启动可能已被接纳但返回错误时仍标记未知，不重派。
3. **迁移前端与部署验证。** 用宿主共享的 React 19（alpha.3 指南为 19.3 系列）与相应类型；调整[浏览器测试入口](../scripts/test-ui-settings.mjs)，不能通过内嵌 React 18 假装兼容。验证配置表单按修订号只保存一次、名单草稿不丢、能力库只读、619 px 面板不裁列。[旧兼容测试脚本](../scripts/test-host-compat.mjs)仍按旧包名和精确版本组装，不能原样作为 alpha.3 结论。旧 rc 是否继续支持要以独立测试矩阵为准；不要顺手扩大声明范围。

宿主依据：从新会话的 `$DSH_INSTALL_DIR` 阅读 `docs/upgrade-guide/v0.2.3-alpha.2/tool-registry-roots/guide.zh.md`、`react-19-client-runtime/guide.zh.md`（同目录），以及 `docs/upgrade-guide/v0.2.2-rc.3/subagent-model-selection-live-setting/guide.zh.md`、`working-directory-tool-removed/guide.zh.md`（同目录）。实查宿主 `Service.listService('subagentModelSelection')`、工具包的 `src/step.ts` 和原生 `dsh-tool-subagent` 提交实现。不要把[旧上游提案](../docs/UPSTREAM_PROPOSAL.md)里的拟议 API 当作已交付。

## 不在本次放开的能力

Codex 订阅、Antigravity ACP 可以作为符合条件的**子模型**；这不证明可以担任生产裁判。辅助接口能调通或返回 JSON，不证明所选渠道身份、拒绝信号、输出上限、重试或切换行为。在有可靠的适配器契约前，不自动开放订阅裁判；不接管 Antigravity 内部委派。无裁判智能选模可独立交付。用户已配置裁判或启用旧强制复核时，不能因新版暂不支持而静默降级。保留用户能显式退出旧模式的设置路径。不要运行真实账号探针、付费复核或实际派单来代替离线验收。

## 完成判据

- 在已打开的会话中，新授权的候选下一次可用；撤权（含确认或复核等待期间）后不创建子助手。普通和 Team 都测，覆盖无效白名单和空候选；不借 `defaultRoute` 兜底。
- 无裁判有合格候选时只启动一次；配置裁判后拒绝、超时或无效输出时零启动；工具被撤换、原生审批拒绝时也零启动。已接纳而结果不明时不自动重试；旧模式不偷偷迁移。
- 在真正的 alpha.3 宿主依赖和 React 19 上通过类型、测试、构建和离线浏览器回归；另核实当前 Web 的 Host 注册与配置页实际挂载。分别报告离线通过、现场已验证和仍未验证的部分。
- **本地部署沿用既有 `link:`**：在链接所指的项目目录 `npm run build`，刷新现有 DSH Web；仍加载旧代码时再与用户确认是否重启。不要打 `.tgz` 部署、卸载重装、执行版本豁免、自动推送或改写真实用户授权。如用单独 worktree 开发，其产物不会自动出现在原链接目录；先完成集成，再在链接目标上构建。
