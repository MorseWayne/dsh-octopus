# DSH rc.1 适配审查验证记录

2026-12-28 · 对应[完整优化改造方案](2026-12-28-dsh-rc1-compatibility.zh.md)

## 1. 样本与边界

在 Linux 上用 Octopus 3.9.0 的 `a10c39b` 归档、Node 24.23.0、npm 12.2.3、TypeScript 5.9.3、DSH 官方 npm 包 0.4.0-rc.1 和 Google Chrome 158.0.8127.107 验证。上游的两个标记分别为 `dsh-v0.4.0-alpha.2`（`22f5e5ba5fe4990824a6d5101e75d752763d9ac0`）与 `dsh-v0.4.0-rc.1`（`a27af8b2726eccfcbdbffc1c79b5100248bb81bc`）。通过标签读取源码，未切换上游工作树。

- **副本 A。** DSH 清单与配套依赖对齐 rc.1，更新 `VERIFIED_DSH`，迁移两处消息来源类型。保留原有 Node 声明。在该副本上做首轮适配预演。
- **副本 B。** 在 A 基础上加入开发依赖 `@deepseek-ai/dsh-agent-preset-registry@0.4.0-rc.1` 和仅类型导入，移除 AGY 七组监听的 14 处 `as never`、两项未使用类型，使用 Cordis 的 `symbols.original`。未加入新的权限、统计或 UI 行为。
- **独立实验。** 可见性反例额外增加的诊断代码只运行一次，后续恢复原测试文件。渲染原型用 esbuild 内存替换，未写入正式源码。统计和卸载实验用独立 Context。无计费模型调用、真实用户数据迁移或全局 DSH 升级。

## 2. 准入与依赖

| 操作 | 观察 |
| --- | --- |
| 用 rc.1 的 `evaluatePluginCompatibility` 检查原清单 | `requirements.engines.dsh` 为 `0.4.0-alpha.2`，`exempted=false`。对齐后返回 `undefined` |
| 保留旧锁，仅修改根清单后严格安装 | 原有 Cordis 及插件版本引发 `ERESOLVE` |
| 模拟旧 canary，只将 DSH 依赖改为 rc.1 后执行严格安装 dry-run | 根要求旧 Cordis，目标 `dsh-settings` 要求 `~4.3.0`，在安装阶段失败，未运行插件 |
| 副本 A 更新清单和类型但未改 `VERIFIED_DSH` | [打包脚本](../../scripts/test-host-compat.mjs)独立版本断言失败。同步已审查版本并重新构建后通过 |
| 全新解依赖与保留无关锁条目的对照 | 全新解依赖带动 ajv 8.20.0 → 8.21.0、fast-deep-equal 3.1.3 → 3.1.5。独立锁实验保留既有非 DeepSeek 包的版本和 integrity 后，严格安装通过 |

锁实验在空副本中对齐清单和锁内根声明，仅移除待重新解析的 `@deepseek-ai` 安装条目，执行 `npm install --package-lock-only --ignore-scripts --strict-peer-deps` 和 `npm ci --ignore-scripts --strict-peer-deps`，使用官方 npm registry。比较锁中每个非 DeepSeek 条目的版本及 integrity，差异为零。这是对可行性的验证，最终锁仍需在包含新增依赖的清单上生成并复查。

## 3. 同 ID 会话与增量排序

复用[会话停止测试](../../test/workspace-session-stop.test.ts)的 `confirmed deletion survives disk reload and allows a new instance with the same ID`。在创建 replacement 且验证创建时间变化后，用真实 Tracker 生成全局快照和按会话快照。仅在诊断程序中调用现有通道的内部 `emit`，省去网络层。

```ts
const { observeLocalAgentRunsList } = await import('../src/ui/local-agent-runs-client.ts')
const globalList = observeLocalAgentRunsList() as any
globalList.emit({ runs: local.tracker.list(), loading: false })
const server = local.tracker.list(owner.id).filter(r => r.runId === id)
const client = observeLocalAgentRunsList(owner.id).getSnapshot().runs.filter(r => r.runId === id)
console.log({ server: server.length, client: client.length, blocked: client[0]?.resumeBlocked })
```

本次观察为 `{ server: 0, client: 1, blocked: 'owner_deleted' }`。原测试仍确认会话内查询不可见、Brief 不可读、旧任务续改失败、新任务可派发。将来正式回归应断言两边旧记录都为 0，工作台的全局列表仍能看到历史。浏览器补充输入六种阻断原因，当前客户端按 ID 过滤后六种都留下，目标只留下 `owner_stopped` 与 `owner_archived`。

针对[增量归并](../../src/ui/run-stream.ts)，初始列表包含一条 `completed`，开始时间 2、结束时间 5。再 upsert 一条 `reviewing`，开始时间 1。当前得到 `completed, reviewing`，服务端用 `isLocalAgentRunLive` 应得到 `reviewing, completed`。正式测试还应覆盖相同时间、退回运行、删除及快照重连。

## 4. 卡片更新微基准

**被测路径。** Chrome headless、React 19.3.1 生产构建、真实 `LocalAgentDelegateToolView`、`reduceRunList`、列表通道和 `useSyncExternalStore`。禁止打开网络连接，用内存事件替代 SSE 传输。只记录同步处理与 React 提交耗时，不测网络、排队、滚动、样式重算或绘制。组件通过本次测试传入的 `useDisclosure` 每次执行计数。

1. 构造 500 个已完成的后台任务，前 100 个属于 A，其余 400 个属于 B。每个任务都有唯一 runId、callId，且 `turns=1`。挂载 A 的 100 张折叠结果卡，卡片返回值包含明确的 runId。
2. 基线保持现有按会话订阅。实验组每个列表快照只建一次 runId → 记录索引，通过 `useSyncExternalStore` 读取对应记录并校验会话 ID。仅在这个明确 ID 的样本内替换匹配逻辑，未实现上线需要的完整权限和回退处理。
3. 用第 0 条预热 5 次。先对第 0 条、再对第 400 条各更新 40 次，每次只替换该任务的 `updatedAt`、`agentLabel`。`flushSync` 包裹 upsert，`performance.now()` 记录差值。每组各运行三次，交替启动顺序。每次确认 100 张卡已挂载，A 的新标签出现，B 的标签未出现在 A。
4. 对 40 个耗时升序排列，取第 20 和 38 个值。下表单位为毫秒，保留一位小数。接近计时器分辨率的值只用于量级比较，主要观察可重复的渲染次数。

| 组别 | 40 次更新的渲染次数，三轮各自相同 | 三轮 p50 | 三轮 p95 |
| --- | ---: | --- | --- |
| 本会话，当前实现 | 4,000 | 2.1 / 1.6 / 1.8 | 3.2 / 3.4 / 3.1 |
| 本会话，按 ID 订阅 | 40 | 0.1 / 0.1 / 0.2 | 0.3 / 0.3 / 0.4 |
| 其他会话，当前实现 | 0 | 0.5 / 0.4 / 0.5 | 0.9 / 0.6 / 0.7 |
| 其他会话，按 ID 订阅 | 0 | 0.0 / 0.1 / 0.1 | 0.2 / 0.1 / 0.1 |

该原型未测列表全量替换、描述歧义、多轮重用、展开的 Markdown、真实 Web 宿主动态宽度。不能把渲染次数降幅当成整个页面的性能增幅。

## 5. 官方存储与生命周期

使用目标版本的 `Context` 挂载 `dsh-storage`、`dsh-storage-json` 和 `dsh-storage-domain`。后端为 json，根目录为空临时目录。

- 创建 `layout: 'per-record'` 的领域，表为 `sessions`。同名再次打开返回 `already-open`。初始化 a 的计数为 0，并发发起 16 次 `table.update`，结果为 16。写入 b 后确认存在独立的 a.json 和 b.json。关闭重开读回 16，删除 a 后重开，b 仍可读。仅验证单进程行为。
- 容量样本用 100 个键，每个键为补齐到 64 位的数字字符串。每行保存 `{facts: [...]}`，每条含 `source='codex'`、13 位时间戳、`name='search_issues'`、36 字符 turn 和 `outcome='success'`，用 Zod 校验。每组预先写入并关闭，`node --expose-gc` 下在每次 open 前后执行 GC 并取 heapUsed 差。耗时只统计 open，不含 GC。每轮关闭并释放领域引用。

| 每行事实数 | 单行 JSON 字节 | 三次打开耗时，ms | 三次堆增量，MiB |
| ---: | ---: | --- | --- |
| 64 | 8,291 | 23.42 / 6.44 / 5.71 | 2.18 / 1.85 / 1.85 |
| 512 | 66,083 | 54.25 / 34.41 / 39.92 | 14.53 / 14.51 / 14.50 |

采用合成的未压缩记录，未比较磁盘冷启动、跨进程冲突或生产规模。该证据用来排除无界常驻明细，不能直接据此决定最终上限。

**Fiber 实验。** 在真实插件 apply 内捕获 `fiber.signal`，登记一个等待可控 Promise 的 `fiber.task` 和一个记录清理时机的 effect。调用 `dispose` 并让出一个事件循环，顺序为 `task → abort`，此时清理尚未执行。卸载中追加任务返回 `INACTIVE_EFFECT`。释放 Promise 后顺序为 `task → abort → drained → cleanup`。由此可知清理回调不能成为已有 task 退出的唯一条件。并行 effect 的相互顺序未获保证。

## 6. 类型与回归

去掉 AGY 监听类型断言后，第一次编译在 `agent-preset/selected` 出现 TS2367。引入 `import type {} from '@deepseek-ai/dsh-agent-preset-registry'` 后仅剩旧导入未使用。删除该导入并改用 `symbols.original` 后，类型和构建通过，生成的 AGY engine.js 未引入预设注册表。实测 Cordis 的 `symbols.original` 与旧符号相同，`FiberState` 在运行时为 undefined。

| 范围 | 结果 |
| --- | --- |
| 首轮最小适配副本 A | 类型检查和构建通过。源码 1,223/1,223，Chrome 20/20，正式模式打包 100/100 |
| 第二轮 A 聚焦测试 | 98/98，覆盖会话、统计、桥接、总控、子级、共享流和分组 |
| 第二轮 B 聚焦测试 | 108/108，覆盖 AGY、MCP、桥接、Goal、停止、工具统计和总控 |
| 第二轮 B 重新构建和验证 | 类型检查、构建通过。源码 1,223/1,223，Chrome 20/20，重新打包后正式模式 100/100。源码和打包检查零跳过 |

以上测试集合有重叠，不相加。第一次在 `/tmp` 运行副本 A 时出现 9 项失败，包含 bwrap 遮蔽导致的模拟文件不可见。换到用户目录并设置 `umask 0022` 后全量通过。并发清理与续改用例曾失败一次，此后全量、打包和连续三次单测均通过，首次失败根因仍待确认。

正式实施时，使用目标安装目录重新运行以下步骤。CLI 版本先与当前声明交叉核验。Chrome 和真实 Web 检查要分别记录。

```bash
set -eu
umask 0022
export DSH_INSTALL_DIR="$(npm root -g)/@deepseek-ai/dsh"
export DSH_TEST_CLI_PACKAGE="$DSH_INSTALL_DIR/package.json"
node --input-type=commonjs -e 'require("node:assert/strict").equal(require(process.env.DSH_TEST_CLI_PACKAGE).version, require("./package.json").engines.dsh)'
export DSH_HOME="$(mktemp -d)"
npm ci --ignore-scripts --strict-peer-deps --registry=https://registry.npmjs.org/
npm run typecheck
npm run build
npm test
npm run test:ui
npm pack --ignore-scripts --pack-destination "$DSH_HOME"
node scripts/test-host-compat.mjs 0.4.0-rc.1 "$DSH_HOME"/dsh-octopus-*.tgz
```

这些命令适用于完成目标版本适配后的源码目录。真实 link 检查另外使用用户现有 Web profile，不能以离线 fixture 替代。
