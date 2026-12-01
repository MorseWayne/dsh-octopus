# 模型选用依据：订阅渠道首批快照

核对日期：2026-12-01。范围：GPT-6.2 Astra / Sol、GPT-6.1 Sol / Terra、Gemini 4 Neon / Hydrogen / Carbon / Argon，以及 Gemini 3.x 中的 3.8 Flash；共 9 个型号、10 个「型号 × 推理档位」组合。本次新增的 3 款各收录 `high` 档，不把其他档位算作新增型号。收录渠道受限的型号是为了查证和诊断，不代表该账号能派单。只查公开资料和适配器文档，没有访问账号、购买额度、读取对话或向候选发送评测任务。这不是全球模型排行榜，也不是会话授权名单。

## 相同档位的横向对照

数字来自 Artificial Analysis（AA）当日打开的型号对照表/详情页。指数取相应页面显示的 Intelligence Index（页面滚动更新，以核对日快照为准）；代码列为 FrontierCode-AA 2.0，终端列为 Terminal-Bench 4.1，后二者单位为百分比。**美元和分钟均为外部基准工作负载，不是跑一次 DSH 子代理的报价或交付时间。** 输入/输出是 AA 的 API 参考价（USD/百万 token，非缓存输入）；厂商价格可能分上下文长度、缓存或服务等级。

| 渠道与型号 | effort | 指数 | 代码 / 终端 | API 输入 / 输出 | 基准美元 / 任务 | 基准分钟 / 任务 | 本地使用建议（不是实测） |
|---|---|---:|---:|---:|---:|---:|---|
| Codex · Astra 6.2 | high | 60 | 47.1 / 62.1 | 8 / 40 | 2.07 | 7.3 | 服务和数据约束、代码审查；小修不必默认用它。 |
| Codex · Astra 6.2 | xhigh | 62 | 49.0 / 66.2 | 8 / 40 | 2.52 | 9.1 | 跨模块依赖和复杂推理；单价没变，但推理更多、单任务更贵。 |
| Codex · Sol 6.2 | high | 55 | 40.2 / 58.1 | 2 / 10 | 0.56 | 5.5 | 边界清楚的修复、复现和回归测试；复杂审查留意返工。 |
| Codex · Sol 6.1 | high | — | — | 2 / 10 | — | — | 面向复杂编码、电脑操作和专业工作。同档旧版基准见下方备注，不参与新版横向排名。 |
| Codex · Terra 6.1 | high | 43 | 37.5 / 42.9 | 1 / 5 | 0.26 | 4.3 | 看图推理、理解应用界面、文字起草和修订；不是本地视觉验收成绩。 |
| ACP · Gemini 4 Neon | high | 60 | 43.3 / 63.6 | 3 / 15 | 3.74 | 15.2 | 视觉与交互、前端实现；公开代码分并不度量截图还原度。 |
| ACP · Gemini 4 Hydrogen | high | 51 | 36.3 / 56.1 | 1.5 / 7.5 | 1.87 | 8.3 | 文档、说明与可独立验收的工作；写作质量未在本地量化。 |
| ACP · Gemini 4 Carbon | high | 60 | — | 4 / 20 | 7.76 | 33.9 | 本地用来探索不同创意方向；没有证据证明它是最佳创意模型。 |
| ACP · Gemini 4 Argon | high | 51 | — | 4 / 20 | 7.06 | 24.9 | 高效推理、编码与多步任务的研究参考。个人 Antigravity 不可派，企业版目录仍列出。 |
| ACP · Gemini 3.8 Flash | low | — | — | 0.75 / 3.75 | — | — | 历史只读收集路由；Google 公告 2026-11-30 从个人渠道移除，[最新渠道表](https://antigravity.google/docs/models.md)仍列 Enterprise。当前个人订阅卡只保留作诊断。 |

“—”表示这次没有从同档位同口径资料核得，不是零。[Sol 6.1 high 的历史对照](https://artificialanalysis.ai/models/comparisons/gpt-6-1-sol-vs-gpt-6-astra)给出指数 50、$0.59/任务、7.8 分钟/任务，但采用 AA v5.0.1（Terminal-Bench 4.0），此处与新版分开记录，不参与算法的同口径比较。Flash 低档对照链接跳回了高档详情页，因此只引用型号级 API 单价，不拿高档成绩填低档。以打开的详情表为准，不混用搜索摘要中的不同版本。表中 Neon 与 Astra 的综合分一样，不代表对某个交付物能力相同。

原始来源：[Terra 6.1 各档对照](https://artificialanalysis.ai/models/comparisons/gemini-4-hydrogen-vs-gpt-6-1-terra) · [Gemini 4 Argon/Carbon 对照](https://artificialanalysis.ai/models/comparisons/gemini-4-argon-vs-gemini-4-carbon) · [Astra/Sol 各档对照](https://artificialanalysis.ai/models/comparisons/gpt-6-2-sol-vs-gpt-6-2-astra) · [Neon/Hydrogen 各档对照](https://artificialanalysis.ai/models/comparisons/gemini-4-neon-vs-gemini-4-hydrogen) · [Carbon](https://artificialanalysis.ai/models/gemini-4-carbon) · [Flash](https://artificialanalysis.ai/models/gemini-3-8-flash) · [AA 方法](https://artificialanalysis.ai/methodology)。AA 的 time per task 是基于生成 token 数和推理速度的估计；不含 DSH 工具、排队到验收的完整过程或返工。不要把 tokens/s、首字时间或这个估计冒充本地交付速度。

## 官方规格与价格交叉核对

| 厂商原始资料 | 原生输入 → 输出 | 标准 API 费率的关键细节（USD/百万 token） |
|---|---|---|
| [OpenAI Astra](https://developers.openai.com/api/docs/models/gpt-6.2-astra.md) / [Sol](https://developers.openai.com/api/docs/models/gpt-6.2-sol.md) | 文本、图像 → 文本；总窗口 1,050,000，最高输入 922,000、输出 128,000。两者均支持函数调用。 | 短上下文缓存读分别 0.40 / 0.10。输入超过 272K 时，全请求输入与缓存费率翻倍、输出费率乘 1.5。这是 API 规则。 |
| [GPT-6.1 Sol](https://developers.openai.com/api/docs/models/gpt-6.1-sol.md) / [GPT-6.1 Terra](https://developers.openai.com/api/docs/models/gpt-6.1-terra.md) | 文本、图像 → 文本；两款 API 总窗口均为 1,050,000，最高输出 128,000。Sol 偏复杂编码、专业工作；Terra 偏视觉推理、屏幕操作、起草与改写。 | Sol 输入/缓存读/输出为 2 / 0.10 / 10，Terra 为 1 / 0.05 / 5。Sol 在 Codex 中默认 500K 窗口，不能拿 API 窗口当订阅默认值。 |
| [Google Argon](https://aistudio.google.com/docs/models/gemini-4-argon.md) | 多模态输入 → 文本；统一窗口 1,048,576，支持函数调用。厂商定位为兼顾推理深度与效率的型号。 | [Antigravity 渠道表](https://antigravity.google/docs/models.md)在个人 Free/Plus、Pro、Ultra 均标不可用，Enterprise 列为可用。API 基准仅供研究，不是个人订阅报价或授权。 |
| [Google Neon](https://aistudio.google.com/docs/models/gemini-4-neon.md) / [Hydrogen](https://aistudio.google.com/docs/models/gemini-4-hydrogen.md) / [Carbon](https://aistudio.google.com/docs/models/gemini-4-carbon.md) | 文本、图像、音频、视频、PDF → 文本；支持函数调用，不原生生成图片。输入/推理/输出共用 1,048,576 窗口，默认同步最多输出 65,536。长输出接口不是 ACP 自动具备的能力。 | 缓存读分别 0.15 / 0.075 / 0.20，输出含思考。Carbon 在 12 月 1 日变价：此前输入/输出是 2/10，快照日是 4/20。厂商定位分别偏复杂工程、日常执行、长程推理；与本地按视觉/写作/创意分工是不同证据。 |
| [Google Flash 3.8](https://aistudio.google.com/docs/models/gemini-3.8-flash.md) | 同样支持多模态输入和函数调用，输入最多 1,048,576、输出最多 65,536。 | 本表 0.75/3.75 有效至 2026-12-31，缓存读 0.075；2027-01-01 公告价为 1.50/7.50，缓存读 0.15。**API 有价不代表 Antigravity 仍提供这个型号。** |

## 你通过哪个渠道用，决定怎么付费

- **openai-codex**：本插件所对接的 [Codex 订阅适配器](https://github.com/WSL043/dsh-codex-subscription) 使用 ChatGPT 登录，不是用户自行提供 API key 的按 token 账单。[个人订阅政策](https://help.openai.com/en/articles/12642688-using-credits-for-flexible-usage-in-chatgpt-personal-plans)是先用内含额度，额度耗尽后可能动用已购 credits。套餐、速度档、共享使用和账户设置都会改变实际结果。作为不同计费单位的例子：[Business/Enterprise/Edu 标准 credits 表](https://help.openai.com/en/articles/11481834-chatgpt-rate-card-business-enterpriseedu-credit-based-pricing) 对 Codex 按百万输入、缓存输入和输出 token 分别计 **credits**；不能把它写成美元，也不能默认这是当前个人账号的适用价。普通 Chat 消息和 Codex 派单不是同一费目。
- **antigravity-acp**：[Google 套餐说明](https://antigravity.google/docs/plans)区分免费、付费 Pro、试用和 Ultra：Pro/Ultra 有 5 小时窗口及周限，超出后是否用 AI credits 取决于账户设置。额度与工作量有关，并非每模型固定多少条。按[渠道模型页](https://antigravity.google/docs/models?hl=zh-cn)，Hydrogen 开放范围较广，Neon 和 Carbon 有套餐限制；Flash 标明移除日期。不要把公测 API 美元价、月订阅总价、尚余额度混作“每单成本”。
- **本地实际账单和时间**：本次均无同渠道、同任务类型的验收样本。第一版将 `costUsdPerTask` 和 `durationSeconds` 留为 `null`。有硬美元预算或硬交付时限时，外部基准不能让候选通过。算法可以用公开指标做相对参考，但不能声称验证了“最快最便宜”。

## 渠道能力不等于模型宣传规格

上表所列 GPT 的厂商规格均为文本/图像输入，所列 Gemini 的 API 支持多模态输入，各自的 API 窗口约为 1M。然而 [Antigravity 模型页](https://antigravity.google/docs/models?hl=zh-cn)对 Neon 写的是 **最多 512K**。DSH 适配器还有自己的图片传递、可见工具和上下文策略；外部模型能看图，不代表某次子代理已经收到截图。因此离线参考不自动放行图像或长上下文硬要求。effort 同理：AA 测过 `max` 不代表会话授予了它。每次派单仍以当前精确渠道、模型、档位和宿主可用性为准。

“只读调研”不要求永远绑定一个 Flash：对于范围清楚的查找、文档或测试，本地先验也纳入 Sol high 和 Hydrogen high。依据是 [OpenAI 对 Sol 的日常编程定位](https://developers.openai.com/api/docs/models/gpt-6.2-sol.md)和 [Google 对 Hydrogen 日常维护/快速执行的定位](https://antigravity.google/docs/models.md)，不是本地实测成绩，也不静默替换用户锁定的 Flash。

当前会话只读列出的 `openai-codex` 候选只有 6.2 Sol 和 6.2 Astra，没有 6.1 Sol 或 6.1 Terra。新增卡不改变授权；若以后宿主列出 6.1，仍需匹配当前会话和实际支持的档位。对两款 6.2，宿主均列出 `low/medium/high/xhigh/max`，另列一个 DSH 并行档 `ultra`（不是本表的新模型）。同一入口对 Neon 返回模型名但没有列出 effort，按 `high` 创建被宿主拒绝，并未启动该子代理。这正是「厂商支持、适配器可发现、当前宿主允许启动」三者必须分开记录的例子。没有借此调整主助手或用户配置。

## 如何维护

1. 从实际要使用的 `(provider, model, effort)` 开始，不按名称相似度认亲。先查渠道模型/退役公告和计费规则，再看相同档位的独立评测。冲突时保留来源、差异、日期，不编平均数。
2. 区分任务适配偏好、公开测量、渠道声明、本地同类任务验收样本。若将来记录本地表现，应区分任务类型/规模、复核耗时与费用、失败和重做、从提交到交付的中位数及样本数；未验收的输出不是成功交付。
3. 同步修改[结构化卡片](../src/core/model-evidence.ts)、本文和[快照测试](../test/model-evidence.test.ts)，递增证据版本。复查文档页实际打开后的推理档位及指标版本。运行 `node --experimental-strip-types --test test/model-evidence.test.ts`。更新只随审查后的版本发布，派单时不抓网页，不把排行榜全文塞进系统提示词。
