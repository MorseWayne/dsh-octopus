<div align="center">

<h1>DSH Octopus</h1>

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p>
  <a href="https://www.npmjs.com/package/dsh-octopus"><img src="https://img.shields.io/badge/version-3.0.1-547DAE?style=flat-square" alt="Version 3.0.1" /></a>
  <img src="https://img.shields.io/badge/DSH-0.3.0--rc.2-3B8276?style=flat-square" alt="DSH Compatibility" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24-6E9B90?style=flat-square" alt="Node.js >=24" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-7889B6?style=flat-square" alt="MIT License" /></a>
</p>

<p>
  <strong>一个大脑，多条触手 —— DeepSeek Harness（DSH）的多 Agent 智能调度中心与工作台。</strong><br />
  一套配置统一调度 Codex CLI、内置 Antigravity（AGY）引擎与 OpenCode 原生登录供应商。
</p>

<p>
  <a href="#-核心亮点">核心亮点</a> ·
  <a href="#-与-orca--t3-code--herdr-对比">热门工具对比</a> ·
  <a href="#-核心功能一览">核心功能</a> ·
  <a href="#-3-分钟快速上手">快速上手</a> ·
  <a href="#-任务分工与工作原理">分工与原理</a> ·
  <a href="#-开发与文档">开发与文档</a>
</p>

</div>

---

## 🎯 DSH Octopus 是什么？

每家 AI 编程 Agent 都有自己最拿手的领域，但来回切终端、重复配置工具和手工合代码非常耗时：

- **Codex CLI** 擅长深度工程改造、复杂排障、代码审查与高速执行；支持保留本机 CLI 登录并额外托管多个 ChatGPT 账号，支持 Fast 2x；
- **内置 Antigravity（AGY）引擎** 擅长前沿多模型协同（Gemini / Claude）、界面视觉与广度勘察，内置多账号 OAuth 控制台与 5 小时 / 7 天额度监测；
- **OpenCode（原生登录 2.5.0 / 2.5.1）** 直接接入本机已登录供应商模型，支持只读审查、断网隔离多文件改码、运行中**立刻插话（Steer）**纠偏、连接健康与 Console 用量视图，以及审核确认后的单次纯文本任务。

**Octopus 专注调度本机编程代理。** DSH 自带的子助手和 Team 仍由宿主独立管理。

你只需要在 DSH 主会话里自然交代目标，**DSH Octopus** 负责全流程闭环：
1. **自动挑人选号**：结合任务类型、官方跑分、可用登录态与额度信息，选出最合适的本地代理、模型、推理强度与账号。
2. **按需共享能力**：只把本轮获准的 DSH 项目资料、技能、记忆与 MCP 工具安全桥接给本地代理。
3. **沙盒隔离执行**：按全局写入策略与主会话权限运行——只读进内核沙盒，写入进独立 Git Worktree 或断网副本。
4. **工作台验收与智能合入**：在 **调度中心** 实时看流式进度、随时插话纠偏、审纯净 Diff 写行级批注续改，或一键交给主会话 **智能合入** 自动校验并安全落入本地 `main`。

---

## ✨ 核心亮点

### 1. 一个大脑统筹三大本地代理，不再重复折腾环境
在同一个调度中心里无缝组合 **Codex CLI**、**内置 AGY 引擎** 与 **OpenCode 原生登录供应商**。既可以在聊天里让主助手自动分工，也可以点名指定模型、为每类研发场景配首选/备选，或在任务工作台直接发起多路并行任务。

### 2. 规则、技能、记忆与 MCP 在 DSH 配一次，按需共享给所有本地代理
用多家本地 CLI 最烦的事，就是每套工具都要重复配提示词、Skills、读图联网工具和 MCP 服务：
- **Codex & AGY 每轮实时鉴权 + 热撤销**：在「代理与账号」勾选共享清单即可按轮注入；取消勾选或关闭共享并保存后，直接工具和按需工具立刻阻止新调用并拦截未返回结果（重新勾选下一轮生效）。工具较多时自动启用 `dsh_discover_tools` / `dsh_call_tool` 懒加载，大幅节省上下文 Token，同时过滤递归委派、重复文件/终端工具与记忆写入类工具。
- **OpenCode 逐轮授权共享 + 图片与依赖交付**：只读任务支持经单次确认开启 `sharedContext: true`，按主会话权限按需检索项目代码、文档、Mnemon 记忆/文档与独立纯文本技能，还可在白名单内经单次确认按需调用已批准的 DSH MCP 工具；也支持用 `skillName` 点名发送单篇技能、主会话审批传 PNG 或工作台直接粘图/拖图给多模态登录模型。

### 3. 跑分驱动的场景路由 + 账号与推理强度智能匹配
- **官方跑分辅助选路**：内置 **FrontierCode** 与 **Terminal-Bench** 跑分看板（本地原子缓存、手动按源刷新），在同场景下有统计显著领先时自动提权，避免凭感觉盲选模型。
- **精细控制自动调度范围**：Codex 与 AGY 默认参与自动调度，OpenCode 默认关闭（仅点名或手动开启），防止在不知情的情况下消耗外部付费订阅额度。
- **按推理强度智能挑号**：AGY 按模型组实时跟踪 5 小时 / 7 天额度；同一模型未指定账号时，自动优先挑选满足场景保存推理强度的账号（例如首选账号仅支持 `low` 而另一账号支持 `high`，则选后者），并在选路摘要中清晰说明实际档位与依据。
- **免费预演，先看再跑**：随时在聊天输入 `/octo preview debugging` 或在工作台点击「本地执行预演」，零成本查看谁会接单、用哪个账号及原因。

### 4. 内核级只读沙盒 + 脏工作区 Worktree 隔离 + 凭据彻底隔离
- **只读任务默认进内核沙盒**：代码勘察（`scout`）与代码审查（`code-review`）默认只读；AGY 受限只读与 OpenCode 工作区工具均运行在 Linux Bubblewrap 沙盒中，严防越界读取 `.env` 密钥或误改源码。
- **脏工作区也能干净跑并行写任务**：工作树默认从 HEAD 创建，可选同步未提交改动；支持只读共享 `node_modules` 等 Git 忽略依赖目录并在隔离副本里执行初始化命令。OpenCode 写任务全程在断网副本中运行，工作区命令完全接触不到 OpenCode 登录凭据目录。
- **全局写入策略统一兜底**：Codex、AGY、OpenCode 统一遵循「工作方式」中的全局写入策略（默认只读），任何写操作都必须同时满足模型支持编辑与主会话具备写权限。

### 5. 实时插话（Steer）+ 行级 Diff 批注 + 主会话「智能合入（Smart Merge）」
- **跑着也能随时纠偏**：在任务工作台通过 SSE 实时看思维链、工具调用与命令输出；运行中支持**立刻插话（Steer）**（Codex、AGY 与 OpenCode 登录任务均支持）或**加入队列**，也可跨 Agent 交接任务（Handoff）。
- **纯净 Diff 与无损续改**：审阅页只展示相对任务基线的净改动，直接在代码行上写批注即可打回原会话原工作树无损续跑。
- **主会话「智能合入」自动验收**：在所属主会话中自动或手动排队审查待合并工作树——主助手先逐项核对需求覆盖与代码缺口（发现问题可打回原 Agent 原地修复，默认最多 2 轮，可设 0–3 轮），随后宿主在临时 Git 对象库与断网沙盒中执行锁定 `main` 版本的 `typecheck` / `build` / `test` 与检查脚本防篡改校验，**严格保护目标目录的本地未提交改动**，全部通过才原子推进本地 `main`（绝不擅自 push 远端）。

### 6. 轻量原生 Web 插件 + 面向 DSH 0.3.0-rc.2 全面瘦身提速
直接嵌在 DSH Web 左侧导航栏的 **调度中心**，无需重型桌面客户端、不绑定任何编辑器，电脑或手机打开 DSH Web 就能随时盯进度和审 Diff。配合 DSH `0.3.0-rc.2` 原生会话活动流、精简工具 Schema、懒加载工具注册表与增量 AGY 提示词更新，更省上下文、响应更轻快。

---

## ⚖️ 与 Orca / T3 Code / Herdr 对比

多 Agent 编排领域已经有不少优秀开源项目，它们的侧重点各不相同。下面按真实定位做一次客观对比，帮你快速判断哪个更适合自己的工作流：

| 对比维度 | **DSH Octopus** | **[Orca](https://github.com/stablyai/orca)** | **[T3 Code](https://github.com/pingdotgg/t3code)** | **[Herdr](https://github.com/herdrdev/herdr)** |
| :--- | :--- | :--- | :--- | :--- |
| **一句话定位** | **DSH 原生多 Agent 智能调度工作台**（插件形态） | 独立开源 Agent 桌面 IDE | 跨设备 Coding Agent 遥控控制平面 | 面向 Agent 的升级版 `tmux` 终端运行时 |
| **使用形态** | 嵌在 DSH Web 左侧边栏，无需额外客户端 | 独立桌面端（Electron）+ 手机 App | 桌面端 / Web / 手机 App + 远控中继 | Rust 后台守护进程 + 终端多窗格 |
| **协作与分工方式** | **强项**：主助手自动派单，结合场景与跑分在 Codex / AGY / OpenCode 间智能选路 | 手动或由主 Agent 拆分子任务到并行 Worktree | 统一界面手动选择并驱动本机多个 CLI（Claude / Codex / AGY 等） | 通过终端窗格与 Socket API 编排多个 CLI 进程 |
| **多账号与额度调度** | **强项**：内置 AGY 多账号 OAuth + 5h/7d 额度与强度选号；Codex 多账号托管与 Fast 2x；OpenCode 原生登录与 Console 用量 | 沿用各 CLI 自身账号 | 自带各 CLI 订阅（BYO Subscription） | 沿用终端环境变量与 CLI 自身登录态 |
| **规则 / 记忆 / 工具共享** | **强项**：在 DSH 统一配置，按需桥接 Skills、Mnemon 记忆与白名单 MCP 给本地 Agent（支持懒加载与热撤销） | 各自使用本机 CLI 原有配置 | 各自使用本机 CLI 原有配置 | 各自使用本机 CLI 原有配置 |
| **隔离与代码审查** | 内核只读沙盒 + **脏工作区 Worktree 隔离** + 实时 SSE/插话 + 行级批注续跑 + **主会话智能合入** | 并行 Worktree + 行级 Diff 批注 + Git / PR 深度集成 | 自动 Git Checkpoint 快照与 Diff 回滚 | 配合社区 Worktree 插件，偏纯终端体验 |
| **对方独有强项** | — | Slack / Linear / GitHub 机器人触发、原生手机 App、远程 SSH / 云 VM | 手机跨端随时审批、支持 CLI 种类丰富、Tailscale / T3 Connect 远控 | 极轻量原生 Rust、SSH 断线保活、终端重度用户友好 |
| **最适合谁** | **把 DSH 当统一大脑，想让各家本地 Agent 自动分工、共享一套规则工具并省心管账号与安全合入**的人 | 想要功能大而全的独立桌面 Agent IDE + 手机/IM 远程指挥的人 | 本机装了多种 CLI、核心诉求是跨电脑/手机统一遥控与审批的人 | 习惯纯终端工作流、想把 `tmux` 升级为 Agent 编排底座的人 |

> **怎么选最简单？**  
> 如果你已经在用（或打算用）DeepSeek Harness，希望**“规则和工具只配一次、不同任务自动交给最拿手的本地 Agent、改完代码直接在网页里审 Diff 并由主会话校验合入”**，选 **DSH Octopus**；如果你不依赖 DSH，更需要独立桌面客户端、手机 App 或 Slack 机器人，**Orca** 和 **T3 Code** 非常值得一试；如果你是纯终端控，可以看看 **Herdr**。

---

## 🧭 核心功能一览

### 1. 调度中心（DSH 左侧边栏）
打开 **调度中心**，5 个清晰视图覆盖全流程：
- **任务工作台**：直接新建并行开发任务，按「全部 / 运行中 / 待合并」筛选；实时 SSE 查看思考、工具调用与命令输出；支持运行中**立刻插话（Steer）**、**加入队列**、跨代理交接、逐行审阅纯净 Diff 写批注打回原会话续跑，以及一键普通合并 / 智能合入 / 丢弃。
- **工作树**：查看隔离工作区、未合入净改动与可清理状态。
- **工作方式**：切换新会话默认模式，设置全局写入策略、代理写入权限、推理强度与工作树自动化。
- **代理与账号**：启用 Codex、AGY 和 OpenCode，刷新检测、查看模型与连接健康、管理多账号、配置高级参数与派单时共享的 DSH 工具（AGY 主对话工具另行管理）。
- **场景路由**：控制哪些代理参与自动调度、配置各场景首选/备选模型、查看 FrontierCode / Terminal-Bench 跑分看板，并按已保存设置免费预演本地选路。

### 2. 聊天快捷命令 `/octo`
不用切页面也能在任意对话里随时掌握状态：

```bash
/octo status              # 查看路由策略、就绪引擎与活跃任务摘要
/octo runs                # 列出当前并行运行与待合并的本地任务
/octo preview debugging   # 免费预演 debugging 任务会派给谁及选路依据
/octo doctor              # 强制重新探活本地 CLI、OpenCode 服务与账号健康度
```

### 3. 主会话无缝协同工具
标准模式按你的要求派单，Octopus 总控主动分派任务。两者共用以下工具：
- **`local_agent_delegate`**：按任务选择本地 Agent、模型、推理档位与账号。勘察和审查默认只读，开发任务遵循全局写入策略。用 `resume_run_id` 续聊时，上一轮通过 `read_paths` 指定的额外文件需重新申请；交接默认只读，需明确勾选转交工作树才会移交编辑权限。
- **OpenCode 专属协同**：只使用已登录模型，支持[点名派单、场景路由和自动调度](#使用-opencode)。只读任务可申请 `sharedContext: true` 按需查询项目资料、技能、Mnemon 记忆和白名单 MCP 工具，或用 `skillName` 指定一项纯文本技能；在原项目主会话用 `image_paths` 指定 PNG 文件并确认后可发给支持图片的登录模型（工作台新建任务也支持直接粘贴/拖放图片）。
- **`local_agent_worktree`**：供主会话检查、审阅和智能合入隔离工作树中的改动。
- **`local_agent_status` / `local_agent_result` / `local_agent_cancel`**：查询实时模型目录与额度、读取按 `runId + turn` 保留的交付回执，或停止后台任务。

> 本地助手停止不等于任务通过验收，请按回执中的 `runId` 和 `turn` 核对交付与验收状态。详见[每轮交付回执、写入中断处理与 AGY 只读交付率指标说明](docs/local-agent-delivery.zh.md)。

---

## 🚀 3 分钟快速上手

### 第 1 步：安装插件

要求 DSH **`0.3.0-rc.2`** 与 Node.js `>=24`。

**方式一：DSH Web 界面（推荐）**  
打开 **插件 → 添加插件**，输入 `dsh-octopus@3.0.1`，点击安装并启用；若 DSH 提示重启，重启后刷新页面即可。

**方式二：命令行安装**（以 `web` profile 为例）

```bash
dsh plugin --profile web add dsh-octopus@3.0.1
```

<details>
<summary>从本地源码构建并链接（开发调试用）</summary>

```bash
npm ci
npm run build
dsh plugin --profile web add "link:$PWD"
```

</details>

> **从 2.x 升级提示**：已有本地代理路由会保留；旧版 DSH 专属目标会暂停，请在「场景路由」重新选择本地目标；若原有 OpenCode 备选涉及已登录模型或旧绑定，请重新选定已登录的 `供应商/模型` 后启用。

### 第 2 步：检查代理与账号

打开 **调度中心 → 代理与账号**。本机 Codex CLI 登录或自定义服务、已有 AGY 账号均可直接沿用。Codex 和 AGY 可点「管理账号」，OpenCode 请点「查看供应商」。各代理的高级参数可单独展开。

- **状态未知或过期？** 先刷新检测，或运行 `/octo doctor`。看到模型列表不代表登录有效或还有额度。
- **找不到程序？** 先确认程序装在运行 DSH 的主机上。路径留空会自动查找，找错时在对应代理的高级参数中指定命令路径（AGY 的路径按钮会定位到引擎原有的 `agyBin` 设置）。
- **草稿与账号生效规则**：代理开关、命令路径、路由、写入策略和共享工具共用一份草稿，保存后生效（预演使用已保存设置）；AGY 引擎参数单独保存；**账号操作成功后立即生效**，撤销草稿不会撤销账号变更。

#### 选择自动调度范围与写入权限

在 **场景路由 → 参与自动调度的代理** 勾选已启用的代理并保存（对应配置 `routing.localAgents.agents.<id>.autoParticipate`）。Codex、AGY 默认参与，OpenCode 默认关闭，避免自动消耗已登录供应商的订阅额度或产生费用。取消勾选后仍可点名、手动派单或设为场景主/备规则。

Codex、AGY 和 OpenCode 统一跟随 **工作方式** 中的全局写入策略（默认只读）。写入需要主会话拥有写权限；代码审查和侦察任务默认只读。

#### 使用 OpenCode

1. 在 DSH 主机上以同一用户运行官方 Linux x64 OpenCode 服务，命令行与服务同为 **2.5.0 或 2.5.1** 并完成供应商登录；在 **代理与账号** 启用 OpenCode 并保存。
2. 在 **场景路由** 选择完整的 `供应商/模型`。免费免密模型和旧绑定已停用，旧目标需重新选模，不会自动改投收费模型。
3. 在 **工作方式** 选择全局写入策略。标有「支持写入」的模型可在断网副本中修改多个文件并运行检查（默认只读共享项目根目录 `node_modules`），经宿主校验后写回工作树或当前目录；工作树推荐使用 **智能合入**，直接写入续聊会自动复核上轮输出。

> OpenCode 和所选供应商可能保留任务和项目内容。启用自动调度前建议先阅读 [OpenCode 使用说明](docs/opencode.zh.md)。

<details>
<summary>Codex 多账号说明</summary>

- **Codex** 在条件相同时优先使用本机 CLI。要加另一个 ChatGPT 账号，请在 OpenAI 登录页输入设备码，单独保存这次登录且不影响本机 CLI。启用的账号会自动参与新任务选号；请等账号空闲再编辑，删除会清除该账号的本地凭据和 Codex 会话。
- **无法添加 Codex 账号？** 受管目录不能放在项目内。内置 AGY 启用时须支持 Linux `bwrap` 以隔离该目录；如有尚未隔离的 AGY 会话，请结束后重试。仅用本机 Codex 无需添加受管账号。

</details>

**只填空白场景** 会跳过已有首选、备选或强度不兼容的组；**预览替换** 会清晰列出模型、账号和强度变更，确认写入草稿并保存后生效。

### 第 3 步：开始派单协同

- **聊天派单**：标准会话中明确说「请派给本地 Agent 调研」。要让主助手主动分工，新建会话并在发送首条消息前选择「Octopus 总控」预设。
- **工作台并行派单**：在「任务工作台」直接发起多路任务、实时插话、审阅纯净 Diff、行级批注续改或点「智能合入」。需要提前看选路依据时，打开「场景路由 → 本地执行预演」。

<details>
<summary><strong>工作台输入规则与旧版迁移说明</strong></summary>

- **工作台输入**：在支持图片的执行器上，新建、续聊、排队和插话可传内嵌 `images`（OpenCode 传图支持工作台新建内嵌图片及主会话 PNG 审批，交接仅支持文本）。工作台拒绝图片路径和额外读取路径；需要传入 `image_paths` 或 `read_paths` 时请在聊天中通过委派工具发起。新建、续聊和交接支持 `requireTaskReport`、`accountId`、仅限 AGY 的 `approvalPolicy`（及其下划线写法）；续聊保持原账号且不能放宽审批；队列操作拒绝这些选项。
- **从 `dsh-team-router` 升级**：配置行 ID 使用 `octopus`，包名使用 `dsh-octopus`。新的运行记录保存在 `~/.dsh/storages/octopus/`，旧目录中的历史记录不自动迁移。
- **与独立 `@morsewayne/dsh-agy-acp` 共存**：`dsh-octopus` 已原生内置完整的 AGY 引擎与多账号控制台，沿用 `~/.dsh/agy-acp/` 下的已有账号与配置。切换单插件一体化时先停用 `@morsewayne/dsh-agy-acp` 再启用 `dsh-octopus`；若两者同时启用，`dsh-octopus` 会自动避让，无注册冲突。

</details>

---

## 🔀 任务分工与工作原理

```text
聊天或工作台 → 场景与跑分选路 → 账号 / 权限 / 工具检查 → 沙盒或隔离工作树执行 → 回执验收与智能合入
```

DSH Octopus 内置 **13 个覆盖研发全流程的任务类别**（产品与研发、质量与交付、分析与表达、通用兜底），并支持按需添加自定义类别：

<p align="center">
  <img src="docs/images/categories-overview.svg" alt="13 个内置任务类别与自定义扩展全景图" width="100%" />
</p>

**调度中心 → 工作方式 → 新会话默认模式**：选择「标准模式」或「Octopus 总控」后，立即保存到 DSH，不用再点「保存修改」，也不会提交其他设置草稿。若 DSH 已选用其他默认预设，这里会显示其名称，不会自动覆盖。

要临时切换当前空白会话，点击「仅此会话切换为…」，不会改变默认值。发送首条消息后模式锁定，可按所选默认模式新建会话。原有 V3 委派偏好保留在配置中，不再决定主助手角色。

- **标准**：保留原有开发工具，默认只在你要求时派单。自动选路指的是派单后如何选择执行者。
- **Octopus 总控**：主助手只做规划、有限查阅、派单与验收。批量调研交给只读代理，写任务使用隔离工作树，不直接写当前目录。计划模式下不能发起写任务或合入。用 AGY 做总控需要启用反向 MCP 桥，并通过严格角色和权限检查；诊断见 `/octo doctor`。

总控可以用 `request_review` 申请审阅，借助 `inspect`、`diff` 和 `file_diff` 核对快照。**关闭自动合入时，审阅不等于授权**，需要你在工作台发起「智能合入」。授权后可用 `integrate` 合入本地 `main`。长检查在后台执行，中断后用 `status` 查询原任务，不要重复提交。没有适用的检查不代表测试通过。总控不会推送远端。

AGY 担任总控还需要内置引擎、Linux `bwrap` 和保存文件凭据的独立受管账号。无法隔离时不会降级为普通 AGY。此限制不适用于标准模式或派出的执行代理。

### 组合跑分看板与开放选路

在 **调度中心 → 场景路由** 展开跑分，可分别手动刷新两个官方数据源：
- **Terminal-Bench**：按当前提交读取官方提交树，以正文的 `leaderboard` 识别 `4-1-0`，无法归属的提交计入跳过数，美元成本为整次评测总额；
- **FrontierCode**：按代理、模型和推理档位展示 132 道 main 任务的加权成绩，成本为每题均值。  
([Terminal-Bench 官方提交](https://github.com/harbor-framework/terminal-bench/tree/main/leaderboard/submissions) · [FrontierCode 官方数据](https://cognition.com/data/frontier-code-2.0/data.json))

主机在 `<stateDir>/benchmarks/` 分源原子缓存校验后的汇总与出处，打开看板与派单只读缓存，离线或重启后仍可读上次成功快照（首次为空，失败保留旧缓存并展示原因；同源刷新合并请求、最多 8 并发、限时两分钟）。

**未指定模型时**，Octopus 按本地场景规则或自动参与名单选路，遇到阻塞直接回报且绝不重复提交已启动任务：
- 开发与重构类仓库改码参考 **FrontierCode**，开发或排错类终端任务参考 **Terminal-Bench**；审查、架构、视觉与写作沿用场景预设；
- 仅在至少有两组匹配候选且第一名领先每个对手均超过 **2 个百分点 + 双方置信区间半宽之和** 时才自动提权，否则沿用预设顺序；缺测或归属不明绝不计零分。Capability Atlas 的 AA 数据仅作模型级参考。

---

## 🛠️ 开发与文档

### 本地开发命令

```bash
npm install
npm run test:fast                    # 日常快速检查（路由、配置、权限和状态）
npm run test:focus -- routing        # 按文件名片段选专项，可传多个片段
npm run test:focus -- opencode-dispatch-ui.test.ts  # 精确指定一个文件
npm run test:integration             # 集成测试（宿主、Git 和模拟 CLI）
npm test                             # 全部 Node 测试
npm run typecheck                    # TypeScript 类型检查
npm run build                        # 构建服务端和 Web 客户端到 lib/
npm run check                        # 构建并运行全部 Node 测试
npm run test:ui                      # 本机 DSH Web 和 Chromium 浏览器验收
```

专项按文件名匹配，多个片段取并集，可用 `npm run test:focus -- routing --list` 预览范围。新测试默认进入集成层；快速层共用进程，适合无外部依赖且能还原模拟状态的用例。提交前运行 `npm run check` 覆盖两层；升级宿主或准备发布时，另做[离线 CLI、浏览器与打包验证](docs/ARCHITECTURE.md#宿主兼容性验证)。

### 架构与参考文档
- [插件市场详情页（docs/DETAIL.zh.md）](docs/DETAIL.zh.md)
- [OpenCode 启用、选模、路由与写入（docs/opencode.zh.md）](docs/opencode.zh.md)
- [本地 Agent 交付回执与指标（docs/local-agent-delivery.zh.md）](docs/local-agent-delivery.zh.md)
- [架构总览（docs/ARCHITECTURE.md）](docs/ARCHITECTURE.md)
- [DSH Octopus 工作台架构设计（docs/architecture/dsh-octopus.md）](docs/architecture/dsh-octopus.md)
- [Cordis 插件注册示例（cordis.patch.yml）](cordis.patch.yml)

---

## 📄 开源协议

基于 [MIT License](LICENSE) 开源。

### Agent 会话管理

在调度中心打开「会话管理」，按项目、Agent、标题、模型或 ID 查找 Octopus 记录。点击标题打开已保存的对话，符合原账号、工作区和权限条件时可继续。归档后请先恢复。运行、排队或审查中的任务结束后才能管理。

- Codex 新会话默认使用 🐙 加任务短标题。工作台直派可以填写标题，省略时使用目标首行。可在 Agent 高级设置里修改前缀或留空。续聊沿用原生标题。
- 「管理」中可复制原生 ID、重命名或仅在 Octopus 归档。Codex 的标题同步会读取已有原生标题，仅在空白时补齐。需要覆盖时用「重命名」。默认账号可通过已注册的桌面应用打开本地会话。
- 同时在 Codex 归档可能影响其派生的子会话，恢复只作用于当前会话。OpenCode 和 AGY 的改名与归档仅在 Octopus 生效。删除本地记录会移除 Octopus 保存的历史与附件，保留原生会话和 Git 文件。请先处理仍在使用的工作树。
- 持久化开启时，超出最近 40 条的已绑定、改名或归档的任务会按需载入。记录和附件会继续占用磁盘，直到手动删除。每条记录仍受原有历史容量限制（最近 32 轮结果、240 项界面记录）。升级前已经清理且无绑定的会话无法自动找回。管理页不会扫描私人会话。
