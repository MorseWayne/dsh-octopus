# 跑分从哪里来，能用来选什么

> 历史资料。当前版本已移除在线跑分与榜单面板，自动选路规则见[本地派单架构](ARCHITECTURE.md)。

核实日期：2026-12-10。本文记录原始数据和比较边界，不是实时榜单，也不是本机成功率。不同站点即使把一列都叫「得分」，也不意味着它们测的是同一件事。

## 首选的两个官方来源

| | Terminal-Bench 4.1 | FrontierCode 2.0 |
|---|---|---|
| 回答的问题 | 这个 Agent 与模型组合能否完成终端任务？ | 这个组合写出的仓库改动达到可合并的质量了吗？ |
| 可复核的入口 | [官网](https://www.tbench.ai/?version=4.1) · [固定版本的官方提交目录](https://github.com/harbor-framework/terminal-bench/tree/d67599388f60e132642ea8b428f31a2f7e3268cc/leaderboard/submissions) | [方法介绍](https://cognition.com/blog/frontier-code) · [官网结构化数据](https://cognition.com/data/frontier-code-2.0/data.json) |
| 比较对象 | `source_filter` 标注的 Agent、CLI 版本、模型和推理强度 | `harness[模型]` 与 `data[模型][强度].main`；当前主集为 132 道题。没有标明的 CLI 版本应当保留为未知。 |
| 分数读法 | `metrics.accuracy` 已经是百分数。`accuracy_ci95_half_width` 是 95% 区间的半宽，以百分点计。`n_trials` 是试验次数，不是独立题数。 | `new_score` 是主集评分，`0.4356` 应显示为 **43.56%**；`correct` 是另一项指标，不能与 `new_score` 混用。 |
| 不该推断 | 终端分不能用于评判写作、视觉品味、PR 审查；不同工具权限和 CLI 版本会影响可迁移性。 | 可合并性不是检出他人代码缺陷的能力。`Claude Code + Opus` 的记录不等于 `AGY + Opus` 的实测。 |

### 三个能发现导入错误的对照

- 同为 Codex 0.169.0、`max` 档：[Astra 原始提交](https://github.com/harbor-framework/terminal-bench/blob/d67599388f60e132642ea8b428f31a2f7e3268cc/leaderboard/submissions/2026-11-17-4-1-0-gpt-6-2-astra-max-codex.json) 的 330 次试验成功 205 次，官方显示 **62.1% ± 2.3 个百分点**；[Sol 原始提交](https://github.com/harbor-framework/terminal-bench/blob/d67599388f60e132642ea8b428f31a2f7e3268cc/leaderboard/submissions/2026-11-17-4-1-0-gpt-6-2-sol-max-codex.json) 成功 203 次，显示 **61.5% ± 2.8 个百分点**。不要仅凭这 0.6 个百分点宣称前者更强。`total_cost_usd` 为整个评测报告的总成本，不是单项任务价格，更不是用户订阅账单。
- 不要仅从文件名判断版本。例如[这个提交](https://github.com/harbor-framework/terminal-bench/blob/d67599388f60e132642ea8b428f31a2f7e3268cc/leaderboard/submissions/2026-11-10-meta-muse-ember-1-0-xhigh-muse-code.json)正文的 `leaderboard` 是 `4-1-0`，但文件名没有版本号。还有些提交没有报告强度，不能自动补成 `medium` 或 `high`。
- FrontierCode 核实时，`GPT-6.2 Astra / high / main` 的 `new_score` 是 `0.4356`，而 `medium` 是 `0.422`。`Gemini 4 Neon / high / main` 的记录来自 Antigravity CLI；`Claude Opus 5.5 / high / main` 来自 Claude Code。该 URL 会更新，以上是带日期的人工核验样例，不是 CI 对未来线上数据的断言。

## 值得保留、但不要混进同一排名的来源

| 来源 | 适合什么 | 接入前的限制 |
|---|---|---|
| [Artificial Analysis Coding Agents API](https://artificialanalysis.ai/api/v2/openapi) | 可以按 Agent、模型与档位读取分项表现、成本和耗时。 | 专用接口 `GET /api/v2/language/agents/coding` 是 Pro+，不同于免费的模型列表。需要 Key 和署名，不能假定可随插件再分发。与已有基准重叠的分项不能重复计权。 |
| [SWE-bench Experiments](https://github.com/SWE-bench/experiments) | 真实仓库问题的修复。官方提交有元数据和按实例的结果。 | 需辨别 split、提交系统、尝试次数和模型组合。看得到记录不代表第三方日志可以打包分发。 |
| [ReviewBench](https://github.com/review-bench/reviewbench) | PR 审查的精确率、召回率等，比用改码通过率推断审查质量更合适。 | 完整官方评测的 219 个 PR 与本地 25 项试跑不能混用；榜上 reviewer 不一定等于当前用户的 Agent。 |
| [Aider Polyglot](https://aider.chat/docs/leaderboards/) | Aider 在 225 道多语言编辑题上的表现。 | 一试、二试的通过率不同；编辑格式、是否有第二个编辑模型都影响结果。不能直接用来给 Codex 和 AGY 排序。 |

## 读榜、展示与选路的边界

- 看板可以展示「同模型、别的 Agent」作参考，但只有当前任务、评测版本、执行器、实际模型与可用档位都能对应的结果，才应作为直接选路证据。CLI 版本差异应披露。模型/档位使用明确映射，不做模糊名称猜测。
- 不建议把上述指标做加权总榜：未测不是零，不同 suite 的分数不等价，榜单也不能让不可用或未授权的模型变成可用。手动指定优先；无可比记录或证据不足以区分时，应说明沿用了既有偏好。
- 有公开读取入口不等于有无限再分发权。Terminal-Bench [仓库许可证](https://github.com/harbor-framework/terminal-bench/blob/d67599388f60e132642ea8b428f31a2f7e3268cc/LICENSE)为 Apache 2.0；不将根目录许可证推及外链或其他来源。公开展示应保留来源。首版可按需读取聚合指标、保留上次成功的本地快照，不下载题库、逐题轨迹或用户会话，也不把榜单原样打包发布。
