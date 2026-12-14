# OpenCode 2.5.1 原生 API Key 与 Google AI Plan 离线验证

**原生编程任务与单次文本不是同一种调用。** 官方 2.5.1 在下述断网实验中通过原生 ACP 会话走了 Google AI Plan 的套餐认证，并完成了代码读取。单次文本接口则没有走套餐认证，不能用它代替编程任务。实验可用的模型并不等于产品开放的模型。

## 复用原生登录的 ACP 代码任务

[ACP 探针](../../scripts/probe-opencode-native-acp.py)在空白、无外网的 Linux 命名空间中让官方 OpenCode 保存两份合成登录：Google API Key 和 Google AI Plan。随后新起 `opencode acp`，只沿用模拟登录所在的 `XDG_DATA_HOME`，另设空的主目录、配置、缓存和状态目录，关闭项目配置。没有把密钥传给 ACP，也没有导出或复制登录数据库。进程隔离与会话存储隔离是两件事：**原生会话仍可能留在 OpenCode 的历史中**。

实际走的是[正常会话提示](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/cli/src/acp/turn.ts)和[套餐会话钩子](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/plugin/provider/google-ai-plan.ts)。三个新会话都同时列出两种来源的 `gemini-4-neon`，每次显式选取并回读 `google-ai-plan/gemini-4-neon`。回环 HTTPS 模拟端发出工具请求，只有收到匹配调用 ID 的文件内容后才返回随机值，最后还要核对 ACP 工具事件、回答和结束原因。

| 断网检查 | 官方 2.5.1 实测 |
| --- | --- |
| 读取两份不同的测试代码 | 两个独立会话都取回未写进提示的随机值，未发现之前会话的提示、调用或结果标记。 |
| 目录外文件 | 仅允许 `read`，其他操作默认拒绝，不为测试文件单独设黑名单。第三个会话的读取失败，模拟端没有收到文件内容，文件均未改变。未主动发起写入。 |
| 认证与上下文 | 本次共 6 个主请求和 3 个辅助请求，全部使用套餐路径、Bearer 和指定模型，无同名 Key 请求。没有命中全局或项目指令标记。若改回默认用户环境，主请求会携带这些指令。 |

这证明了官方 CLI、会话选模、工具调用和模拟上游之间的往返，不证明真实登录、续期、线上推理、套餐额度或计费成功。没有验证任意用户配置、第三方插件或其他工具均符合相同边界。只读边界仍禁止 shell 和直接挂载整个用户目录。

### 恢复历史和撤回工具权限

[续聊对照](../../scripts/probe-opencode-native-resume.py)每轮重启官方 ACP 进程，四轮均重新核对来源和模型。首轮用合成的 HTTP MCP 工具取回随机值。撤销授权后，旧请求实收 401。第二轮用 `session/load` 恢复，收到首轮历史和新的独立回答，没有再次声明旧工具。第三轮新建会话，没有带入此前的任务、工具或结果。第四轮再恢复原会话，模拟上游要求调用已撤销的工具，ACP 明确报告失败，旧工具端没有收到请求。

本次主辅请求共 8 次，均使用套餐认证。这证明了**历史可保留，权限可按轮撤回**，不是宿主已开放任意原生线程恢复的证明。测试服务只提供无副作用的随机值，不连接实际 DSH、账号或项目。已进入历史的内容不因撤权而从历史中消失。

### 插件联调范围

早期断网联调用隔离 DSH 测试宿主验证了当时的逐供应商授权流程、登录目录读取、`local_agent_delegate`、工作区投影和 ACP 交换。套餐和同名 Key 并存，仅授权套餐后，官方程序在新会话读取了测试源文件；第二个进程恢复相同线程并根据首轮历史返回独立答案，随后撤销授权。当前版本在启用并保存 OpenCode 后按需发现所有符合条件的原生模型，自动参与统一由 `autoParticipate` 控制。正式历史核验读取的是已绑定线程的摘要、消息、收件箱和附加指令，不枚举用户会话。

为使用本地模拟 HTTPS 服务，这次联调替换了免密探测和内层启动器，在同一断网命名空间内运行官方程序。正式沙箱启动另以空白测试目录和合成 Key 进行断网预检，握手和选模成功，在发送前主动停止。[宿主测试](../../test/opencode-login.test.ts)另外用合成对端覆盖审批、技能、工作树与交付记录。以上不是实际用户账号验收。

## 兼容供应商与无状态接口对照

用官方 2.5.1 和本地模拟的 OpenAI 兼容供应商完整运行了[离线探针](../../scripts/probe-opencode-native-auth.py)。两种策略都返回 `FAIL / completed=true`，表示实验已跑完，但观察到了不符合相应派单条件的行为，不表示原生 CLI 违反了自己的契约。

- **跟随原生登录 `--follow-current`**：44 项中 40 项通过。模拟用户切到 B 后，同一请求使用 B；切回 A 后使用 A。删除 B、仅剩 A 时也使用 A。4 项未通过与账号切换无关，分别是 429 和 503 后重复请求、上游故意回显密钥未被过滤、删掉最后一份登录后仍发送测试提示。
- **历史对照（不加模式参数）**：48 项中 7 项未通过。它额外要求固定账号并测试未声明的选择字段，保留用于复现旧结论，不是当前的账号策略。

## 自定义兼容供应商的实测结果

| 实验 | 模拟上游实际收到的请求 | 对 Octopus 的影响 |
| --- | --- | --- |
| 只配置登录 A | 一次 A，返回本轮随机文本 | 原生服务能使用已保存的 API Key，不要求把密钥写进模型配置。 |
| 激活 B，保持模型和输入不变 | 使用 B；在模型参数中额外填写 A 的 `credentialID`，仍使用 B。重新激活 A 后使用 A。 | 接口没有声明按请求锁定账号的参数。切换全局默认账号不能代替任务绑定。 |
| 上游拒绝 B，随后在本机删除 B | 拒绝时仅一次 B，返回 401；删除 B 后下一次调用使用 A，返回 200。 | 上游拒绝与删除本机登录不是一回事。后者可能让后续请求改用其他账号。 |
| 删掉最后一份登录，保留供应商配置 | 请求仍带完整测试提示词，但没有 Authorization，模拟端返回 401。 | 必须在发送前核准身份和目的地，不能依赖上游拒绝来保护任务内容。 |
| 首次返回 429 或 503 | 两种情况都收到两次请求，第二次返回 200。 | 一次调用不保证仅请求一次。未测试实际费用，不能推断一定重复计费。 |
| 上游故意把测试密钥拆成两段随文本返回 | CLI 标准输出包含完整合成密钥，探针报告未输出密钥。 | 正常调用未见回显，但不能把未经检查的响应直接送入对话或日志。 |

这一无状态接口的请求只含当前用户消息，未命中前次回复、项目指令或文件标记，也没有工具声明。不支持的供应商和模型均未向模拟端发请求。**这些结果不能外推到原生会话**，另见[隔离的 OAuth 与会话实验](../opencode.zh.md#原生登录的任务边界)。

## 内置供应商的独立断网对照

此项不是下方兼容供应商脚本的测试结果。用相同摘要的官方程序、新建的私有主目录、合成凭据和断网命名空间内的回环 HTTPS 模拟端，直接验证已有服务的 `POST /api/experimental/generate/text`。只传 `model: { providerID, id }` 和一条随机提示，对照上游收到的身份标记、模型、工具字段及项目指令标记。不连接真实供应商，不证明真实登录、订阅权益、价格或额度。

| 内置来源示例 | 观察到的请求 | 删除最后一个登录后再次调用 |
| --- | --- | --- |
| `google/gemini-4-neon` | `generativelanguage.googleapis.com/v1beta/interactions`，Google API Key | 404，模拟端零请求 |
| `deepseek/deepseek-flash` | `api.deepseek.com/chat/completions`，Bearer | 404，模拟端零请求 |
| `groq/qwen/qwen3.8-27b` | `api.groq.com/openai/v1/chat/completions`，Bearer | 404，模拟端零请求 |
| `mistral/zai-glm-5-4` | `api.mistral.ai/v1/chat/completions`，Bearer | 404，模拟端零请求 |

四个样例都收到了本次随机回复，未带工具或测试项目指令。Google 使用[流式事件格式](https://ai.google.dev/gemini-api/docs/streaming)。`google-ai-plan` 是另一种登录：无状态调用使用普通 API Key 请求头，原生会话却使用带授权头的 `interactions:createPerUserQuota`。模拟端接受文本并不能证明 Google 会接受这种订阅认证，不能把同名模型互换。

**插件联调**：将生产所有者路由和实际服务校验代码放入断网环境，在同一个模拟来源和已启用设置下完成读取、核对、确认、返回以及重放检查。四家各选一项均收到随机回复。确认前切换 Google 登录，实际使用了切换后的合成密钥；删除最后一个 Google 登录后，Host 在发出生成请求前拒绝，模拟端收到零次请求。重放同一确认返回 409。错误正文和模拟密钥回显未返回前端。带自定义地址、请求头或请求体的来源没有发送入口。

另对纯净内置目录中的 34 个候选逐个调用无状态接口，均在模拟端核实了完整模型名、登录标记、单条文本和随机回执。样本为 Google 14 项、DeepSeek 2 项、Groq 3 项、Mistral 15 项。这是该版本的离线协议检查，不是对线上模型、价格或可用数量的保证。目录仍按运行中服务动态展示；只有独立核准且当前通过检查的条目才有单次文本入口。

按 2.5.1 的[生成实现](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/generate.ts)和[单次重试策略](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/model-retry.ts)，服务可在限流、过载和部分未送达错误后自行重试，最多额外三次。模拟 Google 持续返回 429 时共收到四次尝试；401 时仅一次。**一次提交不保证只产生一次上游请求，尝试次数也不能用来推算实际账单。** 取消本地等待无法保证已发送的调用停止。

## Google AI Plan 与 API Key 同名模型对照

在 2.5.1 的[生成实现](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/generate.ts)中，单次文本只接受提示和可选的模型引用。图片、视频和结构化判断各用专门模型。按[凭据映射](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/model-resolver.ts)和[Google 提供方定义](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/ai/src/providers/google.ts)，普通 Google Interactions 会将 OAuth access 当作 API Key。改用[原生会话](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session.ts)会创建会话记录，工具权限也不能关闭[项目与全局指令发现](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/instruction-discovery.ts)。没有核实到同时满足套餐认证、仅发原文和不创建会话的入口。

已用官方 2.5.1 在断网环境复跑 `--google-contract`。它在同一空白服务中注册两份合成凭据，等两组目录都出现 `gemini-4-neon` 后按完整模型引用各发一条不同的随机文本。模拟端始终返回 401；下面的结果来自实际收到的请求，不是通过模型回复推测登录方式。

| 阶段 | 实际收到的路径和合成身份 | 核对项 |
| --- | --- | --- |
| `key-text` | `/v1beta/interactions`，`x-goog-api-key` 匹配普通 Key | [协议](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/ai/src/protocols/google-interactions.ts)内的单条原文，`store: false`，无工具、项目或全局指令标记 |
| `plan-text` | 同一路径和请求头，值匹配 OAuth access | 与普通 Key 的原文检查相同，未使用套餐认证 |
| `plan-session-project` | `/v1beta/interactions:createPerUserQuota`，Bearer 匹配 OAuth access | 全部操作设为 deny 后无工具，仍命中项目与全局 `AGENTS.md` |
| `plan-session-empty` | 同一套餐路径和 Bearer | 换成空目录后无项目标记，仍有全局指令 |
| `plan-session-no-history` | 同一套餐路径和 Bearer | 空目录下额外传 `history:false` 和 `system:""`，仍有全局指令 |

[会话生成内部实现](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/core/src/session/generate.ts)有 `history:false` 分支，但官方二进制公开的 `session.generate` 请求只声明了 `prompt`，不能通过附加字段启用该分支。`location.directory: null` 创建会话返回 400，未触发生成。每次对照只用沙箱内新建的会话。`globalMarker` 来自独立的 `$XDG_CONFIG_HOME/opencode/AGENTS.md`，`projectMarker` 来自测试项目。另查普通文件、前次提示、工具及凭据错放。`candidatePosts` 仅按路径名列出 OpenAPI 中可能相关的 POST 模板，不会试调其他入口。

**即使 PASS 也只表示复现了隔离传输契约**，包括已知的两处限制。没有验证真实授权、续期、线上推理或费用。需要沙箱内的 `/usr/bin/openssl` 生成临时证书。只有测试 CLI 及其子进程使用回环 HTTPS 代理和临时信任，CONNECT 只接受 `generativelanguage.googleapis.com:443`，就地终止 TLS，绝不转发。原生服务管理请求直连沙箱回环。报告仅含路径模板、分类、计数、状态和布尔值。

## 复跑

在 Linux x86-64 上使用系统 Python 3、支持所需命名空间的 bwrap，以及已有的官方 2.5.1 独立程序。

```bash
/usr/bin/python3 -I -S -B scripts/probe-opencode-native-auth.py --self-test
/usr/bin/python3 -I -S -B scripts/probe-opencode-native-acp.py --self-test
/usr/bin/python3 -I -S -B scripts/probe-opencode-native-acp.py --opencode /absolute/path/to/opencode
/usr/bin/python3 -I -S -B scripts/probe-opencode-native-acp.py --resume --opencode /absolute/path/to/opencode
/usr/bin/python3 -I -S -B scripts/probe-opencode-native-auth.py --google-contract --opencode /absolute/path/to/opencode
/usr/bin/python3 -I -S -B scripts/probe-opencode-native-auth.py --follow-current --opencode /absolute/path/to/opencode
/usr/bin/python3 -I -S -B scripts/probe-opencode-native-auth.py --opencode /absolute/path/to/opencode
```

正式入口也接受 `OPENCODE_SMOKE_BIN`，校验 SHA-256 固定为 `68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b`，并核对版本输出 `opencode v2.5.1`。所有 CLI 调用都在 `bwrap --unshare-all --unshare-user --disable-userns` 中运行，使用独立 PID、仅回环网络、空 tmpfs HOME 和包含 `PWD=/workspace` 的白名单环境。宿主目录只读挂载 `/usr`，探针和已校验的 CLI 以文件注入。预检限时 5 秒，沙箱总限时 150 秒，单次生成限时 10 秒。缺少前提或生成超时即停止，沙箱退出后释放临时状态。

## 兼容供应商的流程与证据

- **预热和基线。** 使用不含凭据的 v1 `provider` 配置和回环上游。先有界等待 `api model.list` 出现 `fixture/model1`，再生成一次必不存在的 `fixture/absent`，断言没有上游请求且没有生成回执。再读一次模型目录，随后才调用 A 的基线。所有生成阶段各调用一次。
- **账号与撤销。** 始终使用同一原生服务和数据目录。由 `GET /api/integration/fixture` 取得迁移后的 A，再通过 `POST /api/credential` 注册并激活 B。生成契约的 `Model.Ref` 只声明 `id`、`providerID`、`variant`。同一输入的上游 Bearer 记录可查明默认账号是否从 A 换成 B。探针还显式切回 A，再激活 B 并模拟上游拒绝，依次观察 401 的重试或回退、删除 B 后有无回退、删除最后一份登录后是否仍有上游请求。
- **请求和输出。** 对照 `/v1/chat/completions`、模型 ID、用户消息、工具字段、前次生成和合成项目标记。429、503 各在该阶段的首次请求触发，后续请求若出现即计为内部重试。往返 SSE 另有故意分段回显 key 的场景，记录 CLI 标准输出和标准错误是否含完整合成 key。凭据管理请求只发往沙箱服务文件声明的 `127.0.0.1`，管理响应允许包含输入的合成 key，脚本仅取凭据 ID，输出检查只判定生成命令。报告保留账号标签、计数、状态码和布尔值。

`--self-test` 只运行本地纯逻辑检查。正式运行退出 **0** 表示实验跑完、该模式的检查通过，**1** 对应 `FAIL / completed=true`，表示实验跑完但有检查未通过，**2** 对应 `ERROR / completed=false`，表示沙箱、契约、预热、刺激条件或脚本错误导致实验未完成。中断退出 **130**。实验提前停止时，随后阶段没有运行证据。

默认模式只测合成 API Key、指定版本及回环上游，不测试 OAuth、真实费用、会话历史恢复、并发或跨进程切换、服务重启、重定向及生产派单。

## 受控桥接对照（模拟签发）

**票据签发是待提供的接口。** 已核对的 2.5.1 文本生成契约没有按请求锁定登录的字段。本实验用 Python 模拟凭据所有者签发和核销票据，只验证这种接口若存在时的转发防护。未接入用户原生认证，未新增派单能力。

**断网实测结果：** 官方 2.5.1 的 5 个 CLI 场景和直接请求桥的 20 个对照均通过。模拟 429 和 503 时，CLI 各向桥请求两次，最终模拟服务各只收到一次。并发重复提交也只转发一次。两种分段回显均被拦截，所检查的 CLI 输出和明文日志未检出测试密钥或票据。原生直连基准复跑仍为 48 项中 7 项未满足要求。

这里分开测试了两件事：限制一项请求能发送的内容和次数，以及校验模拟授权对应的账号。前者不要求 Octopus 管理多个账号；后者用 A、B 做对照，不能证明原生账号已被隔离，也不表示用户需要再添加账号。

```bash
/usr/bin/python3 -I -S -B scripts/probe-opencode-native-auth.py --controlled --opencode /absolute/path/to/opencode
```

沿用上面的校验、隔离、预热和退出码。五个 CLI 场景各启一个全新沙箱，共用 150 秒预算。执行器只拿到指向桥的供应商配置和一张随机票据，票据经私有 `auth.json` 注入，有效期 45 秒。模拟所有者在内存中绑定 A 或 B、授权代次、固定回环目标、`fixture/model1` 和单条提示的 SHA-256。桥在锁内核销，再用所属合成密钥重建请求，发送到另一端口的最终模拟服务。两端是同一隔离进程内的独立 HTTP 监听器。

**验收时分别看两跳。** `cliAttempts` 统计单次生成抵达桥的请求数，`bridge` 列出桥的逐次判定，`upstream` 统计最终服务实收次数，`generation.requests` 记录实收账号标签和状态。以下是通过条件，真实 CLI 结果须以完整运行报告为准。

| 输入来源 | 通过条件 |
| --- | --- |
| CLI 单次生成 | 成功时最终端只收一次 A，CLI 收到本轮随机回复。首发 429（A）和 503（B）时，各自必须观察到 CLI 重试，桥拒绝重放，最终端各收一次，无成功回执。 |
| CLI 分段回显 | 测试夹具分别让最终端把合成密钥、票据拆成两个 SSE 文本片段。票据由夹具单独提供，不随转发请求发送。桥缓冲并拼合后丢弃整份回显，检查 CLI 输出、错误流及私有 HOME、临时目录和工作区内的明文日志（文件名含 `.log` 或位于 `log`、`logs` 目录，`files` 为扫描数）。 |
| 合成客户端直接请求桥（`direct.*`） | 缺票、伪票、过期或已替换、错号、换号、切回旧账号、撤销、目标或模型不符、提示变化及额外上下文均要求最终端零请求。串行或并发重复、307 重定向、在途撤销均只允许一次到达。 |

在途撤销由最终端收件后触发，能丢弃回复、阻止重发，**无法追回已发内容**，不会换号补救。实验只覆盖固定文本与 SSE 格式，未验证恶意进程隔离、跨进程核销、真实 OAuth、续期或计费。不能创建命名空间时只运行 `--self-test`，该命令使用内存夹具，不启动 CLI 或网络服务。
