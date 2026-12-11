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
  把 DSH 原生子助手、Codex CLI 与 Antigravity（AGY）统一编排在同一个工作台里，让每个 Agent 发挥自己的特长协同干活。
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
- **DSH 原生子助手与 Agent Teams** 擅长直接复用宿主配置好的 API 渠道、团队任务拆解与持久上下文。

**DSH Octopus 的核心理念不是把本地 Agent 当“备胎”，而是让各家 Agent 发挥各自最擅长的能力，在同一个大脑下高效协同。**

你只需要在 DSH 里提需求，**DSH Octopus** 负责：
1. 判断这项任务最适合交给谁（哪个本地 Agent、哪个模型、哪档推理力度、哪个还有充足额度的账号）；
2. 自动把你在 DSH 配好的规则、记忆、Skills 和 MCP 工具按需桥接过去；
3. 在隔离环境（只读沙盒或独立 Git Worktree）里并行执行；
4. 完成后回到 **调度中心** 看逐行 Diff、写批注打回续改、一键安全合并。

---

## ✨ 为什么用 DSH Octopus？

### 1. 充分发挥各家 Agent 特长，而不是单打独斗
不同任务交给不同“专家”协同完成：调研探索、前端视觉、后端架构、深度排障、独立代码审查各走最合适的通道（Codex CLI、内置 AGY 引擎、DSH 原生子助手）。而且**直接内置了完整的 AGY 引擎与多账号控制台**，装一个插件就能同时管好 Codex 和 AGY，无需重复折腾。

### 2. 规则、记忆与工具在 DSH 配一次，全员按需共享
用多家本地 CLI 最头疼的事，就是要在每个工具里重复配一遍提示词规则、Skills、联网读图工具和 MCP 服务。  
DSH Octopus 提供**每轮按需鉴权的宿主能力桥**：你在 DSH 里配好一次规则、记忆、Skills 与 MCP 工具，派单给 Codex 或 AGY 时自动按白名单共享过去，不再维护多份割裂配置。

### 3. 真的会“挑人干活”：智能选模 + 独立裁判 + 多账号额度调度
它不只是把几个终端窗口拼在一起让你手动选：
- **按任务智能路由**：基于 13 类内置分工（支持自定义扩展）与实时探活的能力目录，自动选择最匹配的 Agent、模型和推理力度；
- **可选独立裁判复核**：开启裁判后，每次智能选模最多由独立模型复核一次；拒绝、超时或不可用就直接拒单，**绝不偷偷降级或静默换渠道**；
- **AGY 多账号 5h / 7d 额度感知**：实时监测各账号不同模型组的剩余额度，自动挑健康、有余量的账号接单，限流时自动避让。

### 4. 安全隔离到内核，脏工作区也能干净跑并行任务
- **只读任务进内核沙盒**：代码勘察（`scout`）、审查（`code-review`）默认只读执行，AGY 受限委派默认运行在只读沙盒中，严防越界读取 `.env` 密钥或意外改文件；
- **改代码自动进隔离分支（Git Worktree）**：就算你当前工作区里还有一堆没提交的修改，Octopus 也能无损同步基线再开隔离分支，跑完后 Diff 只显示 Agent 自己改的净增量；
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
| **协作与分工方式** | **强项**：主助手自动派单 + 13 类任务智能选模 + 可选独立裁判复核，让 Codex / AGY / DSH 各展所长 | 手动或由主 Agent 拆分子任务到并行 Worktree | 统一界面手动选择并驱动本机多个 CLI（Claude / Codex / AGY 等） | 通过终端窗格与 Socket API 编排多个 CLI 进程 |
| **多账号与额度调度** | **强项**：内置 AGY 多账号 OAuth、5h/7d 额度监测与自动选号；支持 Codex Fast 2x 切换 | 沿用各 CLI 自身账号 | 自带各 CLI 订阅（BYO Subscription） | 沿用终端环境变量与 CLI 自身登录态 |
| **规则 / 记忆 / 工具共享** | **强项**：在 DSH 统一配置，派单时跨进程按需桥接 Skills、记忆与 MCP 给本地 Agent | 各自使用本机 CLI 原有配置 | 各自使用本机 CLI 原有配置 | 各自使用本机 CLI 原有配置 |
| **隔离与代码审查** | 只读沙盒 + **脏工作区 Worktree 隔离** + 网页实时流、逐行 Diff 批注续跑与双态合并 | 并行 Worktree + 行级 Diff 批注 + Git / PR 深度集成 | 自动 Git Checkpoint 快照与 Diff 回滚 | 配合社区 Worktree 插件，偏纯终端体验 |
| **对方独有强项** | — | Slack / Linear / GitHub 机器人触发、原生手机 App、远程 SSH / 云 VM | 手机跨端随时审批、支持 CLI 种类丰富、Tailscale / T3 Connect 远控 | 极轻量原生 Rust、SSH 断线保活、终端重度用户友好 |
| **最适合谁** | **把 DSH 当统一大脑，想让各家 Agent 自动分工协同、共享规则工具并省心管账号与审查**的人 | 想要功能大而全的独立桌面 Agent IDE + 手机/IM 远程指挥的人 | 本机装了多种 CLI、核心诉求是跨电脑/手机统一遥控与审批的人 | 习惯纯终端工作流、想把 `tmux` 升级为 Agent 编排底座的人 |

> **怎么选最简单？**  
> 如果你已经在用（或打算用）DeepSeek Harness，希望**“规则和工具只配一次、不同任务自动交给最拿手的 Agent、改完代码直接在网页里审 Diff 合入”**，选 **DSH Octopus**；如果你不依赖 DSH，更需要独立桌面客户端、手机 App 或 Slack 机器人，**Orca** 和 **T3 Code** 非常值得一试；如果你是纯终端控，可以看看 **Herdr**。

---

## 🧭 核心功能一览

### 1. 左侧边栏「调度中心」：4 个扁平视图，告别层层嵌套
安装启用后，DSH 左侧导航栏会出现 **调度中心**，顶部 4 个平铺视图覆盖全部日常操作：

- **任务工作台**：直接新建开发任务、按「全部 / 运行中 / 待合并」筛选并行任务、查看实时 SSE 执行流（思考、工具调用、命令输出）、逐行审阅 Worktree Diff、写批注打回原会话续跑、一键安全合并或丢弃。
- **快速配置**：一眼看清就绪的本地 Agent 数量、智能选模开关、通道优先级（本地优先 / DSH 优先）、Worktree 默认写入策略，以及按需勾选共享给本地 Agent 的 **宿主能力桥**（Skills、网页/读图工具与按插件分组的 MCP 工具）。
- **代理与账号**：管理 Codex CLI（含 Fast 2x 极速档）与内置 AGY 引擎；一站式完成 AGY 多账号登录、查看 5h / 7d 实时剩余额度、设置默认首选账号与地理围栏策略。
- **进阶路由**：管理 DSH 子助手候选池、13 类任务固定绑定、可选独立裁判、派单模拟测试（免费预演某类任务会路由给谁及原因）以及模型能力参考库。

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
- **`local_agent_delegate`**：自动挑选最合适的本地 Agent（Codex / AGY）、模型、推理档位与账号；调研/审查类任务默认只读运行，改代码自动隔离到 Git Worktree，支持按 `resume_run_id` 原生无损续聊。
- 团队负责人使用 `octopus_delegate`、`octopus_status` 和 `octopus_cancel` 发起、查看和取消路由任务。
- **`smart_subagent`**：面向 DSH 原生子助手与 Agent Teams 的证据驱动智能选模，支持可选独立裁判把关。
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

### 第 2 步：接入你的本地 Agent 与渠道
打开左侧边栏的 **调度中心**：
1. 切到 **代理与账号**：确认本机 Codex CLI / AGY 探活状态；若使用 AGY，直接在此登录一个或多个账号并查看实时额度。
2. 切到 **快速配置**：确认通道优先级（默认支持本地优先）与默认写入边界（推荐默认只读，需改代码时走隔离 Worktree），按需打开 **宿主能力桥** 把 DSH 的 Skills、读图/联网与 MCP 工具共享给本地 Agent。
3. 如需同时调度 DSH 原生子助手，切到 **进阶路由** 勾选候选模型池或配置固定分工规则。

### 第 3 步：开始派单协同
- **在聊天里自然提需求**：主助手会自动把调研、编码、审查、排障派给最合适的本地 Agent 或 DSH 子助手，完成后把结果带回主会话。
- **在「任务工作台」直接派单**：想同时开多条并行任务线，可以直接在工作台提交目标、先点「预演选路」确认派给谁，再一键启动并在右侧直接审 Diff 合并。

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

### OpenCode 只读执行器（可选）

在 Octopus 的「本机 Agent」打开 **OpenCode** 并保存，刷新状态后可查看免密模型的完整 ID。首次启用、沙箱依赖、显式场景配置、后台调用示例和文件可见范围见 [OpenCode 使用说明](docs/opencode.zh.md)。

### 组合跑分看板与开放选路

在**调度中心 → 场景路由**分别手动刷新两个官方源。Terminal-Bench 每次刷新先解析当前提交，再按该提交读取目录和文件，以正文的 `leaderboard` 识别 4-1-0；无法归属到代理或模型的提交会计入跳过数量。FrontierCode 按代理、模型和档位展示 132 道 main 任务的加权成绩。Terminal-Bench 的美元成本是整次评测总额，FrontierCode 的成本是每题均值。[Terminal-Bench 官方提交](https://github.com/harbor-framework/terminal-bench/tree/main/leaderboard/submissions) · [FrontierCode 官方数据](https://cognition.com/data/frontier-code-2.0/data.json)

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
- [架构总览（docs/ARCHITECTURE.md）](docs/ARCHITECTURE.md)
- [DSH Octopus 工作台架构设计（docs/architecture/dsh-octopus.md）](docs/architecture/dsh-octopus.md)
- [Cordis 插件注册示例（cordis.patch.yml）](cordis.patch.yml)

---

## 📄 开源协议

基于 [MIT License](LICENSE) 开源。
