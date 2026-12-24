# 模型选用依据：历史参考文档

> 已归档的历史资料。当前版本已移除静态能力库（`capability-atlas.ts`）、硬编码模型排名与自动推荐填表；模型多模态等能力一律以执行器运行时实时上报为准，场景路由仅按用户手动配置的规则生效，未配置场景按参与执行器实时上报的默认模型兜底。当前派单架构见 [DSH Octopus 架构与实施基线](architecture/dsh-octopus.md)。

随包资料分为三层：**静态能力库**记录各家主流非 API 订阅渠道在役模型的公开规格、所属订阅与生命周期；**模型级公开评测表**记录按精确「模型 + 推理档位」核验的同口径外部基准；**渠道特有覆盖卡**记录渠道级窗口上限、个人套餐可用性差异和本地路由先验。核对日期：**2026-12-02**（证据版本 `2026-12-02.1`）。全部数据来自公开官方文档与独立评测页面，运行与派单时**零联网**，且绝不代表当前登录账号可用名单或 DSH 会话授权清单。

## 收录范围：五大主流非 API 订阅渠道在役模型

本库不盲目堆砌按量 API 或已退役旧模型，而是集中覆盖目前在主流非 API 订阅渠道仍在服役的 **11 个家族、52 款模型**：

1. **OpenAI ChatGPT / Codex 订阅**（含 `openai-codex`、`aisub2api`、`sub2api` 等）：
   - 在役主力：`GPT-6.2 Astra`、`GPT-6.2 Sol`、`GPT-6.1 Sol`、`GPT-6.1 Terra`、`GPT-6 Astra`、`GPT-6 Sol`、`GPT-6 Luna`，以及部分渠道仍在沿用的 `GPT-5.4 mini`。
   - 四款 6.2/6.1 及三款 6.0 的 API 总窗口均为 **1,050,000 tokens**（最多输入 922,000、输出 128,000），均支持文本与图像输入；但 Codex 订阅端的 `GPT-6.1 Sol` 默认窗口为 **500K**，不应与 API 总窗口混为一谈。
2. **Google Antigravity / Gemini CLI 订阅**（含 `antigravity-acp`、`antigravity`、`gemini-cli`、`aisub2api` 等）：
   - Gemini 在役：`Gemini 4 Neon`、`Gemini 4 Carbon`、`Gemini 4 Hydrogen`、`Gemini 4 Argon`（Antigravity 仅企业版）、`Gemini 3.8 Flash`（Antigravity 个人版已于 2026-11-30 移除，企业版保留）、`Gemini 3.6 Flash`、`Gemini 3.5 / 3.1 Flash-Lite`、`Gemini 3.1 Pro / 3 Flash Preview`、`Gemini 2.5 Flash-Lite`。
   - 历史参考（不自动提名）：`Gemini 3.7 Flash`（Google API 已弃用并自动路由至 `3.8 Flash`，仅 Antigravity 企业版文档留存）、`Gemini 2.5 Pro / Flash`（Gemini CLI 2.5 Auto 兼容参考）。
   - Antigravity 付费订阅内合作模型：`Claude Opus 5.5`、`Claude Sonnet 5.5`（非试用 Pro / Ultra / Enterprise）。
3. **Anthropic Claude Pro / Max（Claude Code / Kiro / 订阅网关）**：
   - 最新主力：`Claude Fable 5.2`（及 `5.1` / `5`）、`Claude Opus 5.5`、`Claude Sonnet 5.5`、`Claude Haiku 5.5`（全部为 1M 上下文、文本 + 图像输入、五档命名 effort：`low / medium / high / xhigh / max`）。
   - 上代在役：`Claude Opus 4.8`、`Claude Sonnet 5`、`Claude Opus 4.6`、`Claude Sonnet 4.6`（4.6 支持四档，无 `xhigh`）、`Claude Opus 4.5`（已于 2026-11-23 宣布弃用，计划 2027-01-22 退役）、`Claude Haiku 4.5`（200K 上下文，无命名 effort 参数）。已排除直连退役的 Opus 4 / 4.1 与 Sonnet 4 / 4.5。
4. **GitHub Copilot 订阅**：
   - 复用上述大部分 GPT（含 `GPT-5.6 Sol/Luna`、`GPT-5.4 nano` 与 LTS 兜底模型 `GPT-5.3-Codex`）、Claude、Gemini 在役型号，并补充 `Grok 4.7 / 4.6 / 4.5`（500K 多模态）、`Kimi K3` 与微软自研 `MAI Code 2 / 2 Flash / 1.1 Flash`。
5. **国产主流 Coding Plan / Token Plan**（智谱、Kimi、MiniMax、阿里云百炼、火山方舟、DeepSeek）：
   - **智谱 GLM**：`GLM-5.3`（1M，**仅文本输入**）、`GLM-5.3-Flash`（1M，**支持图像**）、`GLM-5.2`、`GLM-5`、`GLM-4.7`。
   - **月之暗面 Kimi**：`Kimi K3.1 Pro`（1M 多模态）、`Kimi K3`、`Kimi K2.5`（256K 多模态）。
   - **MiniMax**：`MiniMax-M3`（1M 多模态）、`MiniMax-M3.1-Flash-Preview`、`MiniMax-M2.7`、`MiniMax-M2.5`。
   - **通义千问 Qwen（阿里云百炼）**：`Qwen4 Max`（984K 多模态）、`Qwen3.8-Max`、`Qwen3.7-Plus`、`Qwen3-Coder-Plus`（纯文本）。
   - **DeepSeek / 火山方舟**：`DeepSeek V4.1 Flash`（`deepseek-flash`，1M 多模态）、`DeepSeek V4 Pro`（1M，**仅文本**）、`deepseek-chat`、`deepseek-reasoner`、`Doubao Seed Code`（256K 多模态）。

## 跨渠道共享规则与安全边界

- **模型级资料跨订阅渠道共享**：无论用户通过官方订阅适配器（`openai-codex`、`antigravity-acp`、`claude-code`、`github-copilot`）还是自定义网关/国产套餐渠道（如 `aisub2api`、`sub2api`、`glm-coding`、`bailian` 或自定义名称）接入，只要**精确模型 ID（或官方精确别名）**一致，能力图谱与智能选模均共享其公开产品规格与同档位 AA 公开跑分；绝不做子串或模糊猜测。
- **渠道特有约束始终优先**：若某具体渠道在 旧版 `model-evidence.ts` 中记录了更低上下文上限或套餐限制（例如 Antigravity 对 `Gemini 4 Neon` 标注上限为 **512K**，而非 API 1M；个人 Antigravity 套餐不含 `Gemini 4 Argon` 与 `Gemini 3.8 Flash`），仍严格按该渠道约束生效。
- **永不越权或虚构能力**：跨渠道共享资料**绝不**授予会话权限，也不代替宿主目录实时核验。每次派单仍要求：1) 位于当前会话授权名单；2) 渠道目录实时列出该模型与精确档位；3) 若任务要求传图或最小上下文，以宿主适配器实时声明能力为准；4) 历史阶段（`historical`）模型不进入自动提名；5) 未测到的档位绝不借用同模型其他档位的跑分。

## 主评测口径：Artificial Analysis v5.0.2（2026-12-02 核对）

全部公开数值取自 **Artificial Analysis Intelligence Index v5.0.2** 同口径对比页与详情页，涵盖三项严格隔离的独立指标：**AA Intelligence Index v5.0.2**（综合指数）、**FrontierCode-AA 2.0**（仓库级软件工程 %）与 **Terminal-Bench 4.1**（终端 Agent 编程 %）。美元/任务与分钟/任务均为 AA 外部基准负载估计，**不是**本地订阅额度或真实交付时间；本地 `costUsdPerTask` 与 `durationSeconds` 一律保持 `null`。

下表汇总各主力模型代表档位的同口径核对结果（完整全档位明细见 旧版 `model-evidence.ts` 的 `MODEL_BENCHMARKS`）：

| 家族与型号 | 核验档位 | AA 综合指数 | FrontierCode-AA 2.0 | Terminal-Bench 4.1 | API 参考价（输入/输出 $/M） | 基准美元 / 任务 | 基准分钟 / 任务 |
|---|---|---:|---:|---:|---:|---:|---:|
| Claude Fable 5.2 | high / xhigh / max | 62 / 62 / 65 | 49.1 / 47.6 / 48.8 | 60.1 / 61.6 / 61.6 | 8 / 40 | 9.08 / 14.83 / 26.54 | 15.2 / 24.9 / 41.7 |
| GPT-6.2 Astra | medium / high / xhigh / max | 57 / 60 / 62 / 62 | 46.6 / 47.1 / 49.0 / 45.4 | 59.1 / 62.1 / 66.2 / 64.6 | 8 / 40 | 1.62 / 2.07 / 2.52 / 4.00 | 5.5 / 7.4 / 9.5 / 17.2 |
| Gemini 4 Neon | medium / high / xhigh | 55 / 60 / 62 | 36.9 / 43.3 / 44.4 | 55.1 / 63.6 / 65.2 | 3 / 15 | 1.90 / 3.74 / 6.44 | 8.4 / 15.2 / 22.8 |
| Gemini 4 Carbon | low / medium / high | 54 / 58 / 60 | 29.6 / 39.5 / 40.6 | 62.1 / 61.6 / 66.2 | 4 / 20 | 7.19 / 6.59 / 7.76 | 29.2 / 26.5 / 34.3 |
| Claude Opus 5.5 | medium / high / xhigh / max | 48 / 52 / 58 / 59 | 33.1 / 35.9 / 44.2 / 46.9 | 53.0 / 56.1 / 59.6 / 59.1 | 4 / 20 | 2.45 / 3.46 / 6.05 / 10.04 | 7.1 / 9.7 / 16.1 / 25.1 |
| GPT-6.2 Sol | medium / high / xhigh / max | 52 / 55 / 56 / 57 | 41.4 / 40.2 / 42.8 / 44.4 | 53.5 / 58.1 / 55.1 / 60.1 | 2 / 10 | 0.41 / 0.56 / 0.65 / 1.01 | 3.6 / 5.4 / 6.2 / 10.3 |
| Claude Sonnet 5.5 | high / xhigh / max | 41 / 50 / 55 | 25.5 / 35.6 / 41.9 | 43.9 / 56.6 / 65.2 | 2 / 10 | 1.64 / 4.09 / 10.02 | 7.3 / 14.1 / 31.4 |
| Gemini 4 Hydrogen | medium / high / xhigh | 41 / 51 / 54 | 31.5 / 36.3 / 39.0 | 28.3 / 56.1 / 55.1 | 1.5 / 7.5 | 0.80 / 1.87 / 3.16 | 4.0 / 8.9 / 15.7 |
| GPT-6.1 Terra | high / xhigh / max | 43 / 45 / 51 | 37.5 / 36.9 / 42.1 | 42.9 / 46.5 / 56.6 | 1 / 5 | 0.26 / 0.40 / 0.96 | 4.5 / 6.7 / 15.3 |
| Gemini 4 Argon | medium / high | 48 / 51 | — / — | — / — | 4 / 20 | 8.63 / 7.06 | 22.3 / 24.6 |
| Kimi K3.1 Pro | default | 47 | 25.5 | 68.2 | 2 / 10 | 3.68 | 35.0 |
| Qwen4 Max | default | 43 | 26.5 | 47.5 | 1.5 / 4.5 | 3.27 | 20.2 |
| Claude Haiku 5.5 | high / xhigh / max | 30 / 35 / 37 | 23.2 / 29.9 / 34.9 | 22.7 / 28.8 / 33.3 | 0.10 / 0.50 | 0.16 / 0.25 / 0.41 | 6.8 / 10.0 / 15.0 |
| Grok 4.7 | low / high / xhigh | 31 / 35 / 35 | 21.8 / 27.5 / 28.9 | 16.2 / 24.7 / 24.2 | 2 / 6 | 2.92 / 6.18 / 7.77 | 9.4 / 18.6 / 22.2 |
| GLM-5.3（纯文本） | low / max | 23 / 32 | 12.7 / 21.6 | 34.8 / 40.9 | 1.40 / 4.40 | 1.57 / 5.01 | 11.8 / 24.3 |
| DeepSeek V4.1 Flash | high / max | 29 / 32 | 16.8 / 28.2 | 29.8 / 32.3 | 0.30 / 1.20 | 0.46 / 0.60 | 10.6 / 13.9 |
| Gemini 3.8 Flash | high | 31 | — | — | 0.75 / 3.75 | 3.02 | 16.6 |
| GPT-6 Luna | high / xhigh / max | 21 / 23 / 28 | 18.6 / 18.4 / 25.2 | 5.1 / 8.1 / 12.6 | 0.10 / 0.50 | 0.0729 / 0.10 / 0.15 | 4.5 / 5.9 / 8.9 |
| GLM-5.3-Flash | max | 28 | 17.2 | 32.8 | 0.15 / 0.50 | 0.58 | 41.0 |
| DeepSeek V4 Pro（纯文本） | high / max | 21 / 23 | 16.7 / 17.1 | 6.1 / 14.1 | 1.32 / 3.96 | 0.85 / 1.77 | 15.0 / 20.9 |
| MiniMax M3 | default | 19 | 23.0 | 2.0 | 0.30 / 1.20 | 1.29 | 15.9 |

- “—”表示 AA v5.0.2 页面未公布该子项分数或仅存在旧套件（如 `GPT-6.1 Sol` 仅有 AA v5.0.1 历史分），一律保持空值、不跨套件混填。
- 对于未在官方文档中列举命名 `effort` 枚举的模型（如国产 Coding Plan 多数型号、微软 MAI Code），静态能力库明确标为 `effortStatus: 'unverified'`，绝不将 AA 评测标签或宿主渠道列表反推成官方产品档位清单。

## 主要原始资料出处

- OpenAI ChatGPT/Codex 与 API 型号：[ChatGPT/Codex Models](https://learn.chatgpt.com/docs/models) · [OpenAI API Models](https://developers.openai.com/api/docs/models)
- Google Antigravity 与 Gemini：[Antigravity Models](https://antigravity.google/docs/models) · [Gemini API Models](https://aistudio.google.com/docs/models) · [Gemini CLI Model Selection](https://geminicli.com/docs/cli/model/)
- Anthropic Claude：[Claude Models Overview](https://platform.claude.com/docs/en/models/overview) · [Claude Effort Docs](https://platform.claude.com/docs/en/build-with-claude/effort) · [Claude Code Model Config](https://code.claude.com/docs/en/model-config)
- GitHub Copilot & xAI：[Copilot Supported Models](https://docs.github.com/en/copilot/reference/ai-models/supported-models) · [xAI Models](https://docs.x.ai/docs/models)
- 国产 Coding Plan：[智谱 Coding Plan](https://docs.bigmodel.cn/cn/coding-plan/overview) · [Kimi 开放平台](https://platform.moonshot.cn/docs/overview) · [MiniMax Coding Plan](https://platform.minimaxi.com/document/CodingPlan) · [阿里云百炼 Coding Plan](https://help.aliyun.com/zh/model-studio/coding-plan) · [DeepSeek 文档](https://api-docs.deepseek.com/) · [火山方舟文档](https://www.volcengine.com/docs/82379)
- 独立基准评测：[Artificial Analysis Methodology](https://artificialanalysis.ai/methodology) · 各型号对比页（均附在 `MODEL_BENCHMARKS[].benchmark.source` 中）。

## 如何维护

1. 新增或更新订阅模型时，先核验官方订阅/退役页面与精确模型 ID，再核对 AA 同一主版本（当前 v5.0.2）的同档位对比页；缺失分数必须留 `null`。
2. 本文件仅作历史归档；旧版 `capability-atlas.ts`、`model-evidence.ts` 与自动推荐榜单均已移除，当前场景路由配置见 [scenario-routing.ts](<../src/core/scenario-routing.ts>)。
3. 每次更新后在项目目录运行 `npm run check`（依次执行类型检查、全部单元测试与本地 `lib/` 产物构建），沿用本地 `link:` 安装方式更新插件即可。
