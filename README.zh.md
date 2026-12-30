![DSH Octopus — 一个总控，多路本机 Agent，零冲突并行开发](docs/images/hero-banner.svg)

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-octopus"><img src="https://img.shields.io/npm/v/dsh-octopus?style=flat-square&color=547DAE&label=npm" alt="npm version" /></a>
  <a href="https://github.com/MorseWayne/dsh-octopus/tree/v3.13.0"><img src="https://img.shields.io/badge/release-v3.13.0-3B8276?style=flat-square" alt="Release v3.13.0" /></a>
  <img src="https://img.shields.io/badge/DSH-0.4.1--alpha.1-6E9B90?style=flat-square" alt="DSH 0.4.1-alpha.1" />
  <img src="https://img.shields.io/badge/Node.js-24.22.3%2B%20%7C%2026.13.1%2B-6374A8?style=flat-square" alt="Node.js 24.22.3–24.x 或 ≥26.13.1" />
  <img src="https://img.shields.io/badge/platform-Linux%20only-8C5A5A?style=flat-square" alt="Linux only" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-7889B6?style=flat-square" alt="MIT License" /></a>
</p>

**让 DeepSeek Harness（DSH）升级为多代理控制面——在同一个网页工作台里，把任务精准分发给 Codex CLI、内置 Antigravity（AGY）与 OpenCode，隔离改代码、审差异、原子合入。**

[快速安装](#快速安装) · [架构总览](#架构总览) · [核心优势](#核心优势) · [30 秒体验](#30-秒体验) · [文档与参考](#文档与参考)

---

## 快速安装

1. **DSH 插件市场**：在 DSH **插件** 页面搜索 **DSH Octopus**，一键安装。
2. **npm CLI**：在运行 DSH 的 Linux 主机执行（按需替换配置档 `web`）：
   ```bash
   dsh plugin --profile web add dsh-octopus
   ```

> **运行环境**：Linux 主机（或 WSL2）· Node.js 24.22.3–24.x 或 ≥26.13.1 · DSH `0.4.1-alpha.1`
>
> DSH `0.4.0-alpha.2` 对应 Octopus `3.9.0`，`alpha.1` 对应 `3.8.4`。升级后，无法核实原会话归属的旧任务可查看历史，继续工作需新建任务。

启用插件并按提示重启刷新 DSH，打开 **调度中心 → 代理与账号** 启用任意一个本机 Agent（**保存修改 → 刷新检测**）即可开始。

---

## 架构总览

![DSH Octopus 四层软件架构总览](docs/images/architecture-overview.svg)

*四层解耦设计贯通 Web 指挥舱、宿主选路与 `16 KiB` 工具曝光控制、`bwrap`/反向 MCP 安全围栏以及 Git 工作树隔离执行层。*

---

## 核心优势

| 能力维度 | 带来什么体验 |
| --- | --- |
| **智能多代理路由与统一工具曝光** | 统一调度 Codex CLI、内置 AGY 与 OpenCode（ACP），内置 13 类场景路由与零成本预演，DSH/AGY 双端共用 `16 KiB` 自适应工具预算与调用统计。 |
| **独立工作树并行开发** | 修复与测试拆进互不干扰的 Git Worktree，宽屏对照审阅 Net Diff 并行内批注，通过 **批量合入** 一次生成干净的 Squash 提交。 |
| **纯事件驱动异步协同** | 后台并行派单后立即让出对话轮次，不阻塞交互；随时 `Steer` 纠偏、接收 `wakeOnResult` 自动唤醒，并在 **Goal** 模式下零轮次消耗等待收口。 |
| **纵深安全与沙箱围栏** | Linux `bwrap` 隔离、Codex 原生 Auto-review、反向 MCP 桥接步骤身份校验、`requiresStrictReadOnly` 严格只读过滤与计划模式硬拦截。 |

---

## 异步协同工作流

![事件驱动的异步总控工作流](docs/images/coordinator-workflow.svg)

*只需下达一次目标：总控自动拆解只读勘察与并行写任务，实时回传差异审阅，最终原子化合入或一键丢弃。*

---

## 30 秒体验

先检查本地代理状态并预演只读路由（不消耗模型推理）：

```text
/octo status
/octo preview scout
```

随后在项目对话中直接发送这条指令，体验零改动的只读定位：

> 请通过 Octopus 派一个本地 Agent 做只读勘察（scout），从源码和测试中找出登录过期后重复请求的原因。列出相关文件、关键行和复现步骤，区分已确认证据与推测，不运行命令、不修改代码。

打开 **调度中心 → 任务工作台**，即可查看接单模型、工具调用与交付回执。从「当前」切换到「全部」，可查看近期已闭环且未归档的任务。

---

## 在主会话里跟进任务

- 有进行中或待处理的任务时，输入框上方会出现 **Agent 协作**。展开后点任务行，右侧显示该任务的执行模式、轮次、改动摘要、命令输出或报告依据。执行器自报的测试数量会单独标明。
- 总控收到结果后，本轮已完成的任务仍可展开查看。全部处理完时自动收为一行。点 **×** 可在当前页面隐藏摘要，也可以等下一条用户消息自动清除。运行中、待回复和待验收的任务仍保留。
- 点 **移至侧栏** 可把清单放到右边。再点一行，底部恢复清单，右侧切换到详情。折叠面板会把清单还给输入区。窄屏下显式打开任务会复用一个临时标签。
- **等总控回复** 表示子任务向主助手提问。需要你决定时，DSH 会显示原生问题卡。长时间无输出的提醒不会中止任务。点击工具分组可以查看派单和结果原文。
- 从 **工作树与交付** 审阅变更。未答问题需要先处理才能发起新合入。已交接任务的旧队列可以清空或移除，不会自动发给接手者。跨轮次保留的草稿需要核对后再使用。

## 文档与参考

| 文档 | 内容说明 |
| --- | --- |
| [完整技术与操作指南](docs/DETAIL.zh.md) | 会话模式、Auto-review、`routing.toolExposure`、共享工具授权、代理配置、`local_agent_*` 工具规范、排障与升级迁移 |
| [架构与发布检查](docs/ARCHITECTURE.md) | 模块边界、内部架构与发布前检查清单 |
| [安全边界说明](SECURITY.md) | 沙箱隔离边界、凭据保护与 MCP 桥接信任模型 |
| [OpenCode 接入指南](docs/opencode.zh.md) | OpenCode ACP 接入配置、认证与迁移细节 |
| [更新日志](CHANGELOG.md) | 版本演进与 [v3.13.0 变更记录](CHANGELOG.md#3130---2026-12-30) |

---

<details>
<summary><strong>源码链接安装（<code>link:$PWD</code>）、本地开发命令与常见快问快答</strong></summary>

### 从源码安装（贡献者 / 未发布标签）

```bash
git clone --depth 1 --branch v3.13.0 https://github.com/MorseWayne/dsh-octopus.git
cd dsh-octopus && npm ci && npm run build
dsh plugin --profile web add "link:$PWD"
```

### 本地开发与验收命令

```bash
npm run test:fast               # 日常快速单测
npm run test:focus -- routing   # 按名称过滤专项测试
npm run typecheck               # TypeScript 类型检查
npm run check                   # 构建并运行全部 Node 测试
npm run test:ui                 # 本机 DSH Web 与 Chromium 验收
```

### 常见快问快答

- **提示没有可用代理？** 运行 `/octo doctor`，确认在 **代理与账号** 中至少启用并刷新了一个本地 Agent。
- **任务完成但当前工作区没变化？** 写任务默认落入隔离工作树，需在 **工作树 → 批量合入** 审阅并确认合入。
- **切换默认模式后当前会话没变？** 默认值仅作用于新建会话；未发消息的空白会话可在 **工作方式** 单独切换。
- **从 2.x 或独立版 AGY 升级？** 先停用 `@morsewayne/dsh-agy-acp`，其余迁移细节见 [升级与迁移说明](docs/DETAIL.zh.md#升级与迁移说明)。

</details>

[MIT License](LICENSE)
