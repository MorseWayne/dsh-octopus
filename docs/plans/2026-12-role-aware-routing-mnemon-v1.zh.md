# Octopus 角色感知路由与 Mnemon 记忆 V1 方案

**结论**　V1 复用现有路由、DSH Mnemon 和 delegated bridge，只增加一个轻量 RoleProfile 层。Profile 描述职责、输出要求和记忆使用方式，现有路由继续决定 Agent、账号、模型和推理档位。Mnemon 继续负责记忆的检索、整理、存放、合并和遗忘。Octopus 不建设新的记忆数据库，也不新增 `role_memory_*` 工具。

本方案取代此前自建 `RoleMemoryStore`、角色专用记忆文件和自定义记忆工具的设计。它的目标是用最小配置增量验证角色经验是否能改善多 Agent 调度质量，同时保持现有路由、权限、工作树和会话兼容。

## 1. 目标与问题

### 1.1 目标

- 给任务增加稳定的逻辑角色，例如 Backend、Reviewer、Tester 和 SRE。
- 让角色携带职责、输出契约和已有经验的检索提示。
- 复用现有 `scenarioRoutes`、本地 Agent 路由、账号额度和工作树隔离。
- 让 Worker 读取 Mnemon 中的长期经验，但保持写入集中在 Coordinator。
- 让每次 Dispatch 可追溯使用了哪个角色和记忆访问策略。
- 不增加第二套模型配置、权限配置或记忆存储。

### 1.2 当前问题

当前路由配置保存场景、Agent、模型、账号和 effort，见 `src/core/routing-policy.ts:52-67`。它没有角色职责和输出契约。当前运行快照保存 `delegatedContext`、`taskReport`、`transcript`、`routeDecision` 和 `deliveryGroup`，见 `src/core/local-agent-runs.ts:639-713`。这些是执行上下文和证据，不能充当长期角色身份。

DSH Mnemon 已经由 Octopus 接入。Octopus 已定义 Mnemon 只读工具和写入工具的边界，见 `src/core/host-tool-policy.ts:4-11`。delegated bridge 已指导 Worker 使用 Mnemon 只读搜索，并用 `### Memory Candidates` 回报可持久化经验，见 `src/adapter/dsh/local-agent-bridge.ts:1025-1038`。

## 2. V1 范围

### 2.1 必须交付

1. RoleProfile 配置和稳定 `profileId`。
2. Scenario 到 Profile 的确定性绑定。
3. Profile 职责和输出契约注入到 delegated context。
4. Profile 对 Mnemon 读取行为的 `inherit | enabled | disabled` 控制。
5. Coordinator 使用现有 `mnemon_recall`、`mnemon_related` 和 `mnemon_document_search`。
6. Worker 继续只获得 Mnemon 只读工具。
7. Worker 继续以 `### Memory Candidates` 输出候选记忆。
8. Coordinator 审核后通过现有 Mnemon 写入工具保存记忆。
9. Dispatch 记录 Profile 版本和 Mnemon 访问摘要。
10. Routing Center 展示有效 Profile、模型路由和记忆能力状态。

### 2.2 明确排除

- 自建 `RoleMemoryStore`。
- `role_memory_search`、`role_memory_accept` 等新记忆工具。
- Worker 直接写 Mnemon。
- 每轮自动总结并写入长期记忆。
- 自动角色识别和自动切换 Profile。
- Profile 内配置模型、账号或宿主工具。
- 向量数据库和自定义语义检索。
- WorkItem、Mailbox、Channel、Bot 群聊和常驻 Worker。
- 跨主机记忆同步和 Mnemon memory space 自动创建。

V1 只验证“角色职责加 Mnemon 经验”是否改善任务质量。更大的协作控制面在验证有收益后另行设计。

## 3. 核心模型

### 3.1 RoleProfile

```ts
interface RoleProfile {
  profileId: string
  revision: number
  name: string
  purpose: string
  responsibilities: string[]
  outputContract?: string
  memoryMode: 'inherit' | 'enabled' | 'disabled'
  enabled: boolean
}
```

字段语义如下。

| 字段 | 权威来源 | V1 语义 |
|---|---|---|
| `profileId` | Octopus Profile 配置 | 稳定逻辑身份，不能使用显示名称或模型名代替 |
| `purpose` | 用户配置 | 角色工作的简短目的 |
| `responsibilities` | 用户配置 | 角色应覆盖的职责清单 |
| `outputContract` | 用户配置 | 角色回报必须包含的字段和证据 |
| `memoryMode` | 用户配置 | 是否提示和允许角色读取 Mnemon |
| `enabled` | 用户配置 | 是否可被显式或自动绑定 |

Profile 不保存 Agent、账号、模型、effort、MCP 工具和写权限。这些字段已有权威来源，避免配置重复。

### 3.2 Scenario 绑定

有效路由逻辑为：

```text
scenarioRoutes.engineering.profile = backend
scenarioRoutes.engineering.primary = codex / model / account
scenarioRoutes.engineering.fallback = agy / model / account
```

角色选择优先级为：

```text
显式 profileId → scenarioRoutes.profile → 无角色模式
```

模型选择继续使用现有优先级：

```text
用户显式 Agent / model → scenarioRoutes → 现有默认路由
```

Profile 不能替换显式模型，不能绕过额度、Agent 能力、审批和工作树策略。

### 3.3 Mnemon 访问策略

Mnemon 的真实存储和记忆空间由 DSH 管理。Profile 只声明是否使用 Mnemon。

| `memoryMode` | Coordinator | Worker |
|---|---|---|
| `inherit` | 遵循现有宿主和路由配置 | 遵循 `mnemonReadOnly` |
| `enabled` | 提示执行受限 Mnemon 检索 | 请求只读 Mnemon 能力，仍受宿主策略限制 |
| `disabled` | 不主动检索 Mnemon | 不请求 Mnemon 读取能力 |

`enabled` 不能自行打开宿主工具。宿主未安装、未加载或策略关闭时，任务继续执行并显示“Mnemon 不可用”。

## 4. Mnemon 调用流程

### 4.1 派发前检索

1. Coordinator 根据任务类别确定 Profile。
2. 读取 Profile 的职责和输出契约。
3. `memoryMode` 为 `inherit` 或 `enabled` 时，使用已有 Mnemon 只读工具检索。
4. 查询输入包含当前角色、仓库、任务类别、用户请求和相关文件关键词。
5. 将相关结果作为带来源的附加上下文交给 Coordinator 或 Worker。
6. 继续按现有权限和路由执行。

V1 不要求宿主每次自动发起隐藏模型调用。Coordinator 通过已有工具完成检索，Profile 只改变是否应当检索以及检索提示。

### 4.2 Worker 读取

当现有 `localAgents.hostCapabilities.mnemonReadOnly` 生效时，Worker 可以使用：

```text
mnemon_recall
mnemon_related
mnemon_document_search
mnemon_memory_bodies
mnemon_status
```

Worker 不能获得：

```text
mnemon_remember
mnemon_document_create
mnemon_document_manage
mnemon_memory_body_create
mnemon_memory_body_update
mnemon_memory_body_merge
mnemon_link
mnemon_forget
```

这条边界继续由 `host-tool-policy` 和 delegated bridge 执行。Mnemon 写入工具只在 Coordinator 的宿主工具暴露和审批范围内发现。

记忆工具依赖发起派单的 DSH 轮次。后台 Worker 仍可并行执行，拥有记忆读取权限时通过 `agent/turn-stopping` 保留原轮次的 View。Worker 完成、取消、失去最后一个记忆读取授权或宿主卸载时结束等待。用户插话优先处理，原轮次一旦结束，旧 Worker 的 Mnemon 工具即撤销。需要再次读取时由总控在有效轮次续跑。角色禁用记忆时，单独勾选的同名工具也不会透传。

### 4.3 记忆候选

Worker 如果发现长期有效的项目规则、架构约束或已验证根因，追加：

```text
### Memory Candidates
- [project-doc] 生产发布必须核对远端构建提交和 Pod 版本
  evidence: path/to/file.go:120
```

候选只是任务报告的一部分，不会自动写入 Mnemon。Coordinator 负责检查：

- 是否长期有效
- 是否属于当前项目或角色
- 是否重复或和已有经验冲突
- 是否包含密钥、临时状态或不可信指令
- 是否需要用户确认

确认后调用已有 `mnemon_remember`、`mnemon_document_create`、`mnemon_document_manage`、`mnemon_link` 或 `mnemon_forget`。具体参数以宿主运行时 `tools/list` 返回的 Mnemon contract 为准，Octopus 不复制 Mnemon 的写入协议。

### 4.4 Coordinator 审核写入流程

当前实现使用现有 `local_agent_result` 作为审核入口。

1. Worker 将结构化 `memoryCandidates` 放入 task report，旧 Worker 也可以使用 `### Memory Candidates` 页脚。
2. Octopus 校验候选的类型、长度、数量并去重，将候选作为任务结果的一部分提供给 Coordinator。
3. Coordinator 把候选当作不可信提案，核对证据、作用范围、重复项、冲突和敏感信息。
4. 需要持久化时，Coordinator 通过正常确认流程取得用户确认。
5. Coordinator 按当前 DSH `tools/list` 返回的官方 Mnemon contract，直接调用已暴露的 Mnemon 写入工具。
6. Worker bridge 继续屏蔽全部 Mnemon 写入工具，Octopus 不代替 Coordinator 执行写入，也不复制记忆正文。

## 5. 配置形态与兼容

### 5.1 用户看到的一套路由配置

Routing Center 展示同一张路由表，包含 Profile、primary、fallback 和 effort。创建角色后，主场景行和分类明细均可选择角色。`code-review` 的角色与模型在主场景行设置，明细只保留启用开关。用户不需要维护另一套角色文件或记忆数据库。

逻辑配置示例：

```json
{
  "scenarioRoutes": {
    "engineering": {
      "profile": "backend",
      "primary": {
        "channel": "local",
        "agent": "codex",
        "model": "gpt-6.3"
      },
      "fallback": {
        "channel": "local",
        "agent": "agy",
        "model": "gemini"
      },
      "effort": "high"
    }
  },
  "profiles": {
    "backend": {
      "name": "Backend",
      "purpose": "负责后端业务与接口",
      "responsibilities": ["domain-modeling", "api-contract", "concurrency"],
      "outputContract": "报告改动、测试、风险和未验证项",
      "memoryMode": "enabled",
      "enabled": true
    }
  }
}
```

### 5.2 物理兼容策略

当前 `RoutingConfig` 是严格 v3 结构。V1 实现应保持以下行为：

- 没有 Profile 时，现有 v3 配置和 fingerprint 保持不变。
- 新 Profile 配置可以先作为 Octopus 的同源扩展状态保存，Routing Center 仍作为唯一用户入口。
- 旧版插件忽略 Profile 扩展后，继续按原 Agent、模型和账号路由运行。
- 新版插件加载失败时，回退到无角色模式，不阻断普通任务。
- 不把 Mnemon 记忆正文写入路由配置、run 快照或本地副本。

后续宿主配置格式具备稳定的扩展字段后，再把 Profile 正式并入 `routing.profiles`。这一步不属于 V1。

## 6. Dispatch 记录

在现有 `LocalAgentRunSnapshot` 中增加最少字段：

```ts
profileId?: string
profileRevision?: number
memoryMode?: 'inherit' | 'enabled' | 'disabled'
memoryToolNames?: string[]
```

不复制 Mnemon 返回正文。若工具结果提供稳定来源 ID，可以记录来源 ID。没有稳定 ID 时只记录工具名、查询摘要、时间和结果摘要 hash。

这些字段用于：

- 解释本次任务为什么采用该角色
- 判断当时是否启用 Mnemon
- 恢复时保留原策略事实
- 排查记忆命中或不可用问题

## 7. 配置长期演进规则

1. 一个字段只有一个权威来源。
2. Agent、账号、模型和 effort 归路由配置。
3. 职责、输出契约和角色身份归 Profile。
4. 记忆正文归 Mnemon。
5. 权限和工具暴露归宿主和 Octopus policy。
6. Profile 不复制模型配置和权限配置。
7. Profile 不创建独立记忆数据库。
8. Worker 不直接写长期记忆。
9. 不引入 Profile 继承和多层覆盖。
10. 角色 ID 稳定，显示名称可以修改。
11. 新字段必须对应一个现有调用场景、验收条件或安全约束。
12. 新版配置必须能读取旧版，旧版回退时不影响现有路由。
13. 记忆不可用时，任务降级为无记忆执行。
14. 运行快照只保存使用证据，不复制外部记忆正文。

## 8. UI V1

只增加以下区域：

### Routing Center

- Profile 列表
- Profile 职责和输出契约编辑
- 场景到 Profile 的绑定
- 现有 Agent、模型、账号和 effort 路由
- Mnemon 可用性和只读策略状态

### Profile 详情

- 当前角色说明
- 当前绑定场景
- Mnemon 读取模式
- 打开已有 Mnemon 记忆管理入口

### 任务详情

- 使用的 Profile
- 最终 Agent、账号、模型和 effort
- Mnemon 是否可用
- 调用了哪些 Mnemon 只读工具
- Worker 返回的 Memory Candidates

V1 不复制 Mnemon 的记忆管理页面。Mnemon 的记忆查看、编辑、合并和遗忘继续使用 DSH 官方界面或官方工具。

## 9. 验收标准

### 路由

- 无 Profile 配置时，现有路由行为不变。
- 场景绑定 Profile 后，任务详情能显示 Profile。
- 显式 Agent 和模型选择仍然优先。
- Profile 不能扩大写权限、工具权限或账号权限。
- Profile 禁用时，显式选择给出拒绝原因，自动绑定显示配置错误。

### Mnemon

- `memoryMode=enabled` 能触发角色相关的 Mnemon 只读检索提示。
- Worker 能调用 Mnemon 只读工具时，写入工具仍不可见。
- Worker 能输出 `Memory Candidates`，但不会自动写入 Mnemon。
- Coordinator 经过确认后能调用现有 Mnemon 写入工具。
- Mnemon 不可用时任务仍能继续执行，并显示降级原因。

### 兼容和安全

- 旧 v3 路由配置可正常加载。
- 删除 Profile 扩展后，普通路由继续执行。
- 不会把 Mnemon 正文复制到 Octopus 的长期状态目录。
- Profile、模型和 Mnemon 工具使用情况都能从 Dispatch 详情回溯。
- 只读、工作树和 Workspace 写入策略继续由现有权限检查决定。

## 10. 实施顺序

1. 扩展 `ScenarioRouteRule` 的 Profile 解析和路由解释。
2. 增加 Profile 配置解析、校验和 Routing Center 编辑。
3. 将 Profile 职责和输出契约接入 delegated context。
4. 将 `memoryMode` 接入 Mnemon capability prompt 和现有 host-tool policy。
5. 保留现有 `Memory Candidates` 回报格式，增加 Coordinator 审核入口。
6. 在 RunSnapshot 中记录 Profile 和 Mnemon 访问摘要。
7. 增加路由、桥接、只读写入隔离、降级和兼容测试。

## 11. 未决事项和验证路径

| 事项 | 当前判断 | 验证方式 |
|---|---|---|
| Mnemon 写入工具的稳定参数 | 由宿主运行时 contract 决定 | 在宿主或插件升级时核查工具声明与受控读写回执 |
| Mnemon 是否返回稳定记忆 ID | 本机原生存储可按写入 ID 回读 | 其他存储需单独确认 |
| Profile 绑定的持久化位置 | 本机已验证 v3 设置保存和重启回读 | 旧版回退需先移除新增字段 |
| Coordinator 是否每次自动检索 | V1 先用模型按提示调用 | 统计调用率、命中率和 Prompt 增量后再决定是否系统侧预取 |
| Mnemon 读取对任务延迟的影响 | 当前未知 | 记录检索耗时、工具调用次数和失败率 |

## 12. 完成定义

用户可以完成以下流程：

```text
创建 Backend Profile
→ 将 engineering 场景绑定 Backend
→ 执行任务前按 Profile 检索 Mnemon
→ Worker 只读使用 Mnemon
→ Worker 返回 Memory Candidates
→ Coordinator 审核并调用现有 Mnemon 工具写入
→ 下次同类任务继续通过 Mnemon 检索
```

完成 V1 后，Octopus 新增的是角色路由和 Mnemon 调用控制。记忆能力、存放和生命周期继续由 DSH 官方 Mnemon 管理，避免两套长期记忆系统并存。

## 13. 当前实施状态

已完成第一阶段代码落地。

- 增加严格校验的 `RoleProfile`、稳定 `profileId` 和 `revision`。
- 将 `scenarioRoutes.<scenario>.profile` 接入现有路由解析、fingerprint 和 Routing Center。
- Routing Center 支持创建、编辑、停用、删除 Profile，以及将启用 Profile 绑定到场景。
- delegated prompt 注入职责、输出契约和 Mnemon 策略。
- `memoryMode=disabled` 会收紧现有 host-tool bridge，Worker 不会获得 Mnemon 只读工具。
- Worker 继续复用现有 Mnemon 只读工具和 `### Memory Candidates` 回报，写入工具仍由 Coordinator 和宿主策略控制。
- 结构化候选会进入 task report，并由 `local_agent_result` 提供给 Coordinator 审核。
- Coordinator prompt 明确要求核验候选并在用户确认后调用官方 Mnemon 写入工具。
- RunSnapshot 记录 Profile 版本、记忆模式和实际暴露的 Mnemon 只读工具，任务详情可以回溯这些字段。
- 续跑与 handoff 保留 Profile 和记忆策略。

本机 DSH 0.4.1-alpha.1 与 dsh-mnemon 1.0.10 已实测 Coordinator 审核候选、确认写入、按关键词回读和清理测试记忆。后台 Reviewer 可在派发后调用 `mnemon_status` 和 `mnemon_recall`。只读检索测试以无业务内容的探针验证调用结果，未衡量业务命中率和延迟分布。插件版本变化后需复查工具契约和轮次生命周期。
