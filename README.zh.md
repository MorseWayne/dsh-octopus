<div align="center">

<img src="docs/images/hero-banner.svg" alt="DSH Octopus — 一个大脑，多条触手：让最擅长的模型与本地 Agent 协同工作" width="100%" />

<p>
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p>
  <a href="https://www.npmjs.com/package/dsh-octopus"><img src="https://img.shields.io/badge/version-2.1.0-547DAE?style=flat-square" alt="Version 2.1.0" /></a>
  <img src="https://img.shields.io/badge/DSH-0.2.3--alpha.4-3B8276?style=flat-square" alt="DSH Compatibility" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24-6E9B90?style=flat-square" alt="Node.js >=24" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-7889B6?style=flat-square" alt="MIT License" /></a>
</p>

<p>
  <strong>一个大脑，多条触手 —— DeepSeek Harness（DSH）的多 Agent 智能调度中心与工作台。</strong><br />
  在同一个工作台编排 DSH 原生子助手、Codex CLI、Antigravity（AGY）和 OpenCode。
</p>

<p>
  <a href="#-为什么用-dsh-octopus">核心优势</a> ·
  <a href="#-与-orca--t3-code--herdr-对比">热门工具对比</a> ·
  <a href="#-核心功能一览">核心功能</a> ·
  <a href="#-3-分钟快速上手">快速上手</a> ·
  <a href="#-任务分工与工作原理">分工与原理</a> ·
  <a href="#-开发与文档">开发与文档</a>
</p>

</div>

---

## 🎯 DSH Octopus 是什么？

每家 AI 编程 Agent 都有自己最拿手的领域：

- **Codex CLI** 擅长深度工程改造、复杂调试、代码审查与高速并行执行；
- **Antigravity（AGY）** 擅长前沿多模型协同（Gemini / Claude）、界面视觉与广度探索，且支持多账号灵活调度；
- **OpenCode** 可使用当前已登录的供应商和免费免密模型，支持场景路由和按需开启的隔离编辑。
- **DSH 原生子助手与 Agent Teams** 擅长直接复用宿主配置好的 API 渠道、团队任务拆解与持久上下文。

**DSH Octopus 的核心理念不是把本地 Agent 当“备胎”，而是让各家 Agent 发挥各自最擅长的能力，在同一个大脑下高效协同。**

你只需要在 DSH 里提需求，**DSH Octopus** 负责：
1. 根据任务需要和能查到的账号、额度信息，选择执行器、模型和推理强度。
2. 按本轮权限和执行器能力共享 DSH 资料、技能与工具。
3. 按已保存的写入策略和主会话权限执行任务。
4. 完成后回到 **调度中心** 看逐行 Diff、写批注打回续改、一键安全合并。

---

## ✨ 为什么用 DSH Octopus？

### 1. 充分发挥各家 Agent 特长，而不是单打独斗
在同一个调度中心使用 Codex CLI、内置 AGY 引擎、OpenCode 和 DSH 原生子助手。可以为一项任务选模型，为一类场景设首选和备选，也可以让系统从符合条件的代理中选择。

### 2. 向 Codex 和 AGY 共享 DSH 工具
用多家本地 CLI 最头疼的事，就是要在每个工具里重复配一遍提示词规则、Skills、联网读图工具和 MCP 服务。  
Codex 和 AGY 每轮只能使用开始时可用且获准的 DSH 工具。取消勾选或关闭共享并保存后，直接工具和按需工具都会阻止新调用，尚未返回的结果也会被拦截。重新勾选要到下一轮才生效。已经交付的内容和目录读取权限在本轮内仍然有效。

### 3. 场景路由与多账号额度调度
AGY 按模型组跟踪各账号的 5 小时和 7 天额度。
- **场景路由**会核对模型能力、任务要求，以及各代理能提供的登录和额度信息。
- **场景指定强度**时，同一模型优先选能满足该强度的账号。例如首选账号仅支持 `low`，另一账号支持场景保存的 `high`，就选后者。没有合格账号支持时，选路摘要会说明回退原因和实际档位。自动档沿用原有账号顺序。
- **自动换号重试**仅限未绑定账号的新任务，且适配器须确认在发送首轮提示前，该账号已拒绝所选模型或强度。单次指定的强度必须满足。

### 4. 安全隔离到内核，脏工作区也能干净跑并行任务
- **只读任务进内核沙盒**：代码勘察（`scout`）、审查（`code-review`）默认只读执行，AGY 受限委派默认运行在只读沙盒中，严防越界读取 `.env` 密钥或意外改文件；
- **工作树基线**默认从已提交的 HEAD 开始。支持同步的执行器可按设置复制未提交改动。OpenCode 原生工作树要求关闭这项同步。
- **人机闭环审查**：在网页工作台实时看思维链与工具调用流，逐行给 Diff 写批注直接打回原会话无损续跑，满意后一键合并或丢弃。

### 5. 轻量原生 Web 插件，不装重型桌面端、不绑编辑器
直接长在 DSH Web 左侧导航栏的 **调度中心**，4 个扁平视图覆盖全流程，配合聊天框里的 `/octo` 快捷命令即可掌控全局。你依然可以用任何顺手的编辑器，手机或远程打开 DSH Web 就能随时盯进度和审 Diff。

---

## ⚖️ 与 Orca / T3 Code / Herdr 对比

多 Agent 编排领域已经有不少优秀开源项目，它们的侧重点各不相同。下面按真实定位做一次客观对比，帮你快速判断哪个更适合自己的工作流：

| 对比维度 | **DSH Octopus** | **[Orca](https://github.com/stablyai/orca)** | **[T3 Code](https://github.com/pingdotgg/t3code)** | **[Herdr](https://github.com/herdrdev/herdr)** |
| :--- | :--- | :--- | :--- | :--- |
| **一句话定位** | **DSH 原生多 Agent 智能调度工作台**（插件形态） | 独立开源 Agent 桌面 IDE | 跨设备 Coding Agent 遥控控制平面 | 面向 Agent 的升级版 `tmux` 终端运行时 |
| **使用形态** | 嵌在 DSH Web 左侧边栏，无需额外客户端 | 独立桌面端（Electron）+ 手机 App | 桌面端 / Web / 手机 App + 远控中继 | Rust 后台守护进程 + 终端多窗格 |
| **协作与分工方式** | **强项**是主助手自动派单，按场景在 Codex / AGY / OpenCode / DSH 中选路 | 手动或由主 Agent 拆分子任务到并行 Worktree | 统一界面手动选择并驱动本机多个 CLI（Claude / Codex / AGY 等） | 通过终端窗格与 Socket API 编排多个 CLI 进程 |
| **多账号与额度调度** | **强项**：内置 AGY 多账号 OAuth、5h/7d 额度监测与自动选号；支持 Codex Fast 2x 切换 | 沿用各 CLI 自身账号 | 自带各 CLI 订阅（BYO Subscription） | 沿用终端环境变量与 CLI 自身登录态 |
| **规则 / 记忆 / 工具共享** | **强项**：在 DSH 统一配置，派单时跨进程按需桥接 Skills、记忆与 MCP 给本地 Agent | 各自使用本机 CLI 原有配置 | 各自使用本机 CLI 原有配置 | 各自使用本机 CLI 原有配置 |
| **隔离与代码审查** | 只读沙盒 + **脏工作区 Worktree 隔离** + 网页实时流、逐行 Diff 批注续跑与双态合并 | 并行 Worktree + 行级 Diff 批注 + Git / PR 深度集成 | 自动 Git Checkpoint 快照与 Diff 回滚 | 配合社区 Worktree 插件，偏纯终端体验 |
| **对方独有强项** | — | Slack / Linear / GitHub 机器人触发、原生手机 App、远程 SSH / 云 VM | 手机跨端随时审批、支持 CLI 种类丰富、Tailscale / T3 Connect 远控 | 极轻量原生 Rust、SSH 断线保活、终端重度用户友好 |
| **最适合谁** | **把 DSH 当统一大脑，想让各家 Agent 自动分工协同、共享规则工具并省心管账号与审查**的人 | 想要功能大而全的独立桌面 Agent IDE + 手机/IM 远程指挥的人 | 本机装了多种 CLI、核心诉求是跨电脑/手机统一遥控与审批的人 | 习惯纯终端工作流、想把 `tmux` 升级为 Agent 编排底座的人 |

> **怎么选最简单？**  
> 如果你已经在用（或打算用）DeepSeek Harness，希望**“规则和工具只配一次、不同任务自动交给最拿手的 Agent、改完代码直接在网页里审 Diff 合入”**，选 **DSH Octopus**；如果你不依赖 DSH，更需要独立桌面客户端、手机 App 或 Slack 机器人，**Orca** 和 **T3 Code** 非常值得一试；如果你是纯终端控，可以看看 **Herdr**。

---

## 🧭 核心功能一览

### 1. 调度中心
从 DSH 左侧导航栏打开 **调度中心**，按需要选择以下标签：

- **任务工作台**：直接新建开发任务、按「全部 / 运行中 / 待合并」筛选并行任务、查看实时 SSE 执行流（思考、工具调用、命令输出）、逐行审阅 Worktree Diff、写批注打回原会话续跑、一键安全合并或丢弃。
- **工作树**：检查隔离目录、尚未合入的改动和可清理的工作树。
- **工作方式**可设置委派模式、全局写入策略、代理写入权限、推理强度和工作树自动化。
- **代理与账号**可启用 Codex、AGY 和 OpenCode，刷新检测、查看模型、管理账号和选择派单时共享的 DSH 工具。AGY 主对话的工具另行设置。
- **场景路由**可选择参与自动调度的代理、通道优先级和各场景的首选、备选模型。可展开查看细分类别和跑分，或按已保存设置预演本地选路。

### 2. 聊天快捷命令 `/octo`
不用切页面也能在任何对话里随时掌握状态：

```bash
/octo status              # 查看路由策略、就绪引擎与活跃任务摘要
/octo runs                # 列出当前并行运行与待合并的本地任务
/octo preview debugging   # 免费预演 debugging 任务会派给谁及选路依据
/octo doctor              # 强制重新探活本地 CLI 与 AGY 账号健康度
```

### 3. 主会话无缝协同工具
主助手在对话中会按你设定的委派策略自动调用对应能力：
- **`local_agent_delegate`** 按任务选择本地 Agent、模型、推理档位与账号。勘察和审查默认只读，开发任务遵循写入设置。用 `resume_run_id` 续聊时，上一轮通过 `read_paths` 指定的额外文件需重新申请。交接默认只读，要把改动交给另一个 Agent 继续编辑，请明确勾选转交工作树。
- **OpenCode** 支持单次指定、场景绑定和[可选的自动调度](#使用-opencode)。在项目主会话里说「请让 OpenCode 按需查项目资料，核对实现和设计」，主助手可用 `sharedContext: true` 申请[本轮按需共享](docs/opencode-context.zh.md)。免密只读任务经确认后可组合查询代码、仓库文档、Mnemon 项目文档和长期记忆、纯文本技能及 Team 看板，以实际获准的来源为限。单独要求 `requiresMcpBridge` 仍只申请看板查询。
- **独立授权**：[分叉](docs/opencode-fork.zh.md)会重发原对话历史；[单文件编辑](docs/opencode-worktree.zh.md)由宿主把修改建议写入专用工作树，只供审阅或丢弃，不直接改项目。两者都不能与按需共享混用。[图片通道](docs/opencode-image.zh.md)尚无获准生产模型。
- **给 OpenCode 一项 DSH 技能**。只在 DSH 维护技能。开启共享总开关和 **DSH 技能库**后，在主会话明确指定 OpenCode 和本轮的 `skillName`。只支持当前模型可见、无需附件的纯文本技能，最多 16 KiB。核对技能名和模型后，单次确认发往 OpenCode Zen。拒绝则停止派单。续聊省略名称就不再注入，已进入历史的正文仍可能被使用，无法撤回。见[使用示例](docs/opencode.zh.md#本轮发送一项-dsh-技能)。
- 团队负责人使用 `octopus_delegate`、`octopus_status` 和 `octopus_cancel` 发起、查看和取消路由任务。
- **`smart_subagent`**：按场景规则、当前授权和任务需求，在符合条件的本机 Agent 和 DSH 子助手中选路。
- **`local_agent_status` / `local_agent_result` / `local_agent_cancel`**：查询实时目录与额度、读取结果或终止运行中的后台任务。

本地助手停止不等于任务通过验收。见[如何读每轮交付回执、处理写入中断，以及比较 AGY 只读交付率](docs/local-agent-delivery.zh.md)。

---

## 🚀 3 分钟快速上手

### 第 1 步：安装插件

**方式一：DSH Web 界面（推荐）**  
打开 **插件 → 添加插件**，输入 `dsh-octopus@2.1.0`，点击安装并启用；若 DSH 提示需要重启，重启后刷新页面即可。

**方式二：命令行安装**（以 `web` profile 为例）

```bash
dsh plugin --profile web add dsh-octopus@2.1.0
```

### 第 2 步　看看哪些代理能用

打开**调度中心 → 代理与账号**。本机 Codex 登录或自定义服务、已有 AGY 账号都可以沿用。Codex 和 AGY 可点「管理账号」，OpenCode 请点「查看供应商」。各代理的高级参数可单独展开。

- **状态未知或过期？** 先刷新检测，或运行 `/octo doctor`。仍无法确认身份时，再检查本机 CLI 登录或 AGY 账号。看到模型列表不代表登录有效或还有额度。
- **找不到程序？** 先确认程序装在运行 DSH 的那台机器上。路径留空会自动查找。找错或找不到时，在对应代理的高级参数中设置命令路径。AGY 的路径按钮会定位到引擎原有的 `agyBin` 设置。
- **哪些改动需要保存？** 代理开关、通用命令路径、路由、写入授权和共享工具共用一份草稿。预演用已保存的设置，刷新页面会清空未保存的改动。AGY 引擎设置单独保存。**账号操作成功后立即生效**，撤销草稿不会撤销账号操作。

#### 选择自动调度范围和写入权限

在 **场景路由 → 参与自动调度的代理** 勾选已启用的代理并保存。Codex、AGY 默认参与，OpenCode 默认关闭。OpenCode 使用同一开关管理已确认免费的免密模型和所有符合条件的原生登录模型。对应配置为 `routing.localAgents.agents.<id>.autoParticipate`，其中 `<id>` 为 `codex`、`agy` 或 `opencode`。

取消勾选后，自动选路、自动兜底和推荐填表都会跳过该代理。填表和替换建议按草稿生成。仍可点名、手动派单或指定它为场景首选和备选。已保存的主备规则与账号绑定继续生效，通道优先级和第三方适配器的规则不变。

在 **工作方式** 选择全局写入策略。Codex 和 AGY 跟随全局策略，OpenCode 的两种写入方式分别授权。切换策略不会新增授权，切回原策略时，仍保留的授权会再次生效。要撤销授权，取消勾选后保存即可，即使该策略未启用也能撤销。写入需要主会话有写权限，代码审查和侦察任务默认只读。

#### 使用 OpenCode

OpenCode 默认关闭。以下步骤对应当前源码，旧版安装可能没有部分开关。

1. 在 DSH 主机上准备[官方 OpenCode 2.5.1 Linux x64 程序](https://github.com/anomalyco/opencode/releases/tag/v2.5.1)、bwrap 和 socat。在 **代理与账号 → OpenCode** 启用并保存，通常命令路径留空即可。使用原生登录时，请以运行 DSH 的同一系统用户启动官方本机服务。
2. 在聊天、工作台或 **场景路由** 中指定完整的 `供应商/模型`。主助手可用 `local_agent_status` 查询可用模型。免密和原生登录都无需填写 `accountId`。关闭自动调度时仍可点名或保存场景主备。
3. 要自动选模，在 **场景路由 → 参与自动调度的代理** 勾选 **OpenCode**，保存后运行 `/octo preview code-review` 预演。**之前已打开的开关也会纳入原生登录模型。** 任务可能消耗订阅额度或产生费用，重试可能额外计费。已有主备规则仍优先。

**使用已登录的供应商**　登录和切换账号都在 OpenCode 里操作。Octopus 按需发现所有可用的原生只读模型，重启后同样生效。例如目录里有对应模型时，可以说「让 OpenCode 用 `google-ai-plan/gemini-4-neon` 只读审查导入逻辑」。任务可能把相关代码发给供应商并留存历史。提交前会核对登录状态和完整模型 ID，失效时拒绝该目标，不换用其他供应商的同名模型。

DSH 所有者可在同源的 **代理与账号 → OpenCode → 查看供应商** 检查连接，支持 HTTPS 和受信局域网内的 HTTP。面板自动加载，刷新保留在途任务与线程绑定。停用 OpenCode 或重启宿主会清除内存中的线程绑定，无法核验原线程时须新建任务。[使用步骤及边界](docs/opencode.zh.md#用已登录的供应商读代码)

**发送单次文本**　先启用并保存 OpenCode。在原生目录中搜索完整的 `供应商/模型`，通过校验的 Google、DeepSeek、Groq、Mistral 内置 API Key 模型会显示 **单次文本**。核对原文和目标模型，分别确认允许重试及可能产生的费用后发送。OpenCode 使用当前登录，可能额外重试最多 3 次。停止等待不能撤回已发请求。

单次文本不附带项目文件、工具或会话历史。Google AI Ultra 请使用上面的原生任务，不能用同名 Google API Key 代替套餐。详见[原生单次文本](docs/opencode.zh.md#原生单次文本)。

**要改代码**，请在有 Git 项目写权限的本地主会话操作。当前目录须确认模型免费、免密，支持 Chat Completions 和工具调用（`openCode.nativeChat`）。Responses 模型不适用。两个写入开关默认关闭，在 **工作方式** 选择全局策略，在下方 OpenCode 一行勾选对应权限并保存。

| 需求 | 全局策略与 OpenCode 开关 | 如何验收 |
| --- | --- | --- |
| [先审后合](docs/architecture/opencode-native-worktree.md) | **安全隔离改代码** + **允许在受管工作树中原生编辑和运行本地检查** | 查看差异，可在原工作树续改，再用 **智能合入** 复核并独立检查。 |
| [一次性写回](docs/architecture/opencode-direct-workspace.md) | **直接修改当前目录** + **允许向当前检出区发布经过校验的修改** | 宿主从临时副本发布合规改动，核对当前项目的未暂存差异。每次需新建任务。 |

项目内容可能发送给所选模型。明确要求只读的任务仍保持只读。详细步骤见 [OpenCode 使用说明](docs/opencode.zh.md)。

<details>
<summary>Codex 账号与 OpenCode 旧绑定</summary>

- **Codex** 在条件相同时优先用本机 CLI。要加另一个 ChatGPT 账号，只在 OpenAI 登录页输入设备码。Codex 单独保存这次登录，本机登录不变。启用的账号会自动参与新任务选号。请等账号空闲再改动，删除会清除该账号的本地登录凭据和 Codex 会话。
- **无法添加 Codex 账号？** 受管目录不能放在项目内。内置 AGY 启用时，须能用系统的 Linux `bwrap` 隔离该目录；如有尚未隔离的 AGY 会话，请在工作结束并关闭会话后重试。使用本机 Codex 无需添加账号。
- **OpenCode 旧绑定**（含已停用的绑定）可在「查看供应商 → 管理旧绑定」中维护。它们沿用原有程序和凭据校验，独立于 OpenCode 当前登录。在任务或场景中指定准确的旧绑定和完整模型 ID。聊天派单用 `/octo doctor` 列出的 `accountId`，切勿发送密钥。续聊沿用原绑定。停用或移除会中止在途任务，移除后无法恢复，供应商自身的配置和登录保持不变。
- **Zen 付费模型**须按旧绑定和模型逐项授权，每个绑定最多 16 个，有效期 24 小时，不设金额上限，可随时撤销。每轮（含续聊）须明确指定这对绑定和模型，或命中匹配的已保存路由。Zen 价格未知时不放行。原有静态供应商沿用已确认的范围和完整 ID，例如 `studio/org/alpha`。

一次 2.5.1 隔离检测列出 13 个免密模型，合成 Zen 目录另有 74 个付费条目。数量会变化。额外条目仅供已启用的 Zen 旧绑定选择授权，不能证明访问权限、额度或实时价格。

</details>

需要调整委派方式、写入范围和推理强度时，去**工作方式**。要选通道优先级和首选、备选模型，去**场景路由**。同一窗口里的工作台、内联设置和插件详情共用草稿。DSH 模型授权仍要在 DSH 的子智能体模型选择设置里单独管理。

**只填空白场景** 会跳过已有首选、备选或强度不兼容的组。**预览替换** 会列出模型、账号和强度变更。确认后写入草稿，保存后生效。

### 第 3 步：开始派单协同
- **在聊天里自然提需求**，主助手会把调研、编码、审查、排障派给合适的本地 Agent 或 DSH 子助手，完成后把结果带回主会话。
- **在「任务工作台」直接派单**，提交任务目标，跟进进度并审阅差异。需要先了解本地选路时，打开「场景路由」中的「本地执行预演」。

**工作台输入。** 在支持图片的执行器上，新建、续聊、排队和插话可传内嵌 `images`。OpenCode 仅接受文本，交接不接受图片。工作台拒绝图片路径和额外读取路径。需要时请在聊天中用委派工具向支持的执行器传入 `image_paths` 或 `read_paths`。新建、续聊和交接接受 `requireTaskReport`、`accountId`、仅限 AGY 的 `approvalPolicy` 及其下划线写法。续聊保持原账号，不能放宽审批。队列操作拒绝这些选项。

<details>
<summary><strong>从旧版 <code>dsh-team-router</code> 或独立 <code>@morsewayne/dsh-agy-acp</code> 迁移说明</strong></summary>

- **从 `dsh-team-router` 升级**：配置行 ID 使用 `octopus`，包名使用 `dsh-octopus`。新的运行记录保存在 `~/.dsh/storages/octopus/`，旧目录中的历史记录不会自动迁移。
- **与 `@morsewayne/dsh-agy-acp` 的关系**：
  - `dsh-octopus` 已原生内置完整的 AGY 引擎与多账号控制台，沿用 `~/.dsh/agy-acp/` 下的已有账号与配置；
  - 若你想完全切换为单插件一体化体验，先停用 `@morsewayne/dsh-agy-acp` 再启用 `dsh-octopus` 即可；
  - 若你同时安装了 `@morsewayne/dsh-agy-acp`，`dsh-octopus` 会自动检测并避让，不会发生注册冲突。

</details>

---

## 🔀 任务分工与工作原理

<p align="center">
  <img src="docs/images/routing-flow.svg" alt="DSH Octopus 智能路由与执行闭环流程图" width="100%" />
</p>

DSH Octopus 内置 **13 个覆盖研发全流程的任务类别**（产品与研发、质量与交付、分析与表达、通用兜底），并支持按需添加自定义类别：

<p align="center">
  <img src="docs/images/categories-overview.svg" alt="13 个内置任务类别与自定义扩展全景图" width="100%" />
</p>

同时支持 **3 种委派积极度**，按你的使用习惯自由切换：

<p align="center">
  <img src="docs/images/delegation-modes.svg" alt="三种委派模式对比：被动路由、专长优先、主助手统筹" width="100%" />
</p>

### 组合跑分看板与开放选路

在**调度中心 → 场景路由**展开跑分，可分别手动刷新两个官方源。Terminal-Bench 每次刷新先解析当前提交，再按该提交读取目录和文件，以正文的 `leaderboard` 识别 4-1-0；无法归属到代理或模型的提交会计入跳过数量。FrontierCode 按代理、模型和档位展示 132 道 main 任务的加权成绩。Terminal-Bench 的美元成本是整次评测总额，FrontierCode 的成本是每题均值。[Terminal-Bench 官方提交](https://github.com/harbor-framework/terminal-bench/tree/main/leaderboard/submissions) · [FrontierCode 官方数据](https://cognition.com/data/frontier-code-2.0/data.json)

主机在 `<stateDir>/benchmarks/` 分源原子保存校验后的汇总与出处。打开看板和派单只读缓存。首次使用从空缓存开始，刷新失败会显示原因；离线或重启后可继续读取上次成功结果。同源刷新合并请求，最多并行读取八份提交，整次刷新限时两分钟。

**未指定模型时**沿用已保存的本地优先或 DSH 优先。开放候选在启动前确认首选通道不可用后才尝试另一通道；显式指定、场景主备、旧绑定和 Team 任务仍走各自的派单检查。看板按常规文本任务、当前强度策略和已知授权预览；自动填表写入草稿，实际派单会复核账号额度、档位、能力和工具。

开发与重构类仓库改码可参考 FrontierCode，开发或排错类终端任务可参考 Terminal-Bench。审查、架构、视觉和写作沿用场景预设。所有就绪且评测、代理、模型、实际强度均匹配的候选都参加比较，中间缺测不会截断后面的记录。至少有两组可比，且第一名领先每个对手均超过 2 个百分点及双方已报告的置信区间半宽之和，才将它提到首位；否则沿用预设。缺测或归属不明不计零分，除被提到首位的候选外，其余候选保持相对顺序。Capability Atlas 的 AA 数据仅作模型级参考。

---

## 🛠️ 开发与文档

### 本地开发命令

```bash
npm install
npm run typecheck   # TypeScript 类型检查
npm test            # 运行全部单元测试
npm run build       # 构建服务端与 Web 客户端产物到 lib/
npm run check       # 一键执行 typecheck + test + build
```

### 架构与参考文档
- [OpenCode 启用、选模、路由与写入](docs/opencode.zh.md)
- [架构总览（docs/ARCHITECTURE.md）](docs/ARCHITECTURE.md)
- [DSH Octopus 工作台架构设计（docs/architecture/dsh-octopus.md）](docs/architecture/dsh-octopus.md)
- [Cordis 插件注册示例（cordis.patch.yml）](cordis.patch.yml)

---

## 📄 开源协议

基于 [MIT License](LICENSE) 开源。
