import { isNativeControlTool } from './host-tool-policy.ts'
import { isMirrorToolName, READ_HISTORY_TOOL_NAME, WRAPPER_TOOL_NAME } from './agy-types.ts'
export const DSH_DISCOVER_TOOLS_NAME = 'dsh_discover_tools'
export const DSH_CALL_TOOL_NAME = 'dsh_call_tool'

/**
 * Antigravity (`agy acp`) injects per-tool wrapper overhead onto every MCP tool declaration
 * (`mcp_<server>_<name>`, server attribution line, and the synthetic `toolSummary` parameter),
 * and silently evicts the largest eager MCP tools once total declaration size crosses ~64 KiB.
 */
export const AGY_PER_TOOL_OVERHEAD_BYTES = 280
export const DEFAULT_MAX_EAGER_SCHEMA_BYTES = 20_000
/** Estimated bytes occupied by the two built-in meta-gateway tools (`dsh_discover_tools` + `dsh_call_tool`). */
export const META_GATEWAY_ESTIMATED_BYTES = 1_850

export const MAX_TOOL_OVERRIDES = 200
export const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/

export type SupplementGroupId =
  | 'memory_core'
  | 'delivery_skills'
  | 'documents_office'
  | 'goals_teams_workflow'
  | 'memory_admin'
  | 'media_system'
  | 'other_plugins'

export type ReplaceGroupId =
  | 'subagents'
  | 'web_search'
  | 'file_ops'
  | 'shell_jobs'
  | 'planning_schedule'

export type ToolGroupId = SupplementGroupId | ReplaceGroupId

export type SupplementGroupMode = 'eager' | 'lazy' | 'off'
export type ReplaceGroupMode = 'native' | 'replace' | 'lazy'
export type ToolExposureMode = 'eager' | 'lazy' | 'off'

export interface McpToolPolicyConfig {
  groups?: Partial<Record<SupplementGroupId, SupplementGroupMode>>
  replace?: Partial<Record<ReplaceGroupId, ReplaceGroupMode>>
  overrides?: Record<string, ToolExposureMode>
}

export interface SupplementGroupMeta {
  readonly id: SupplementGroupId
  readonly kind: 'supplement'
  readonly label: string
  readonly description: string
  readonly defaultMode: SupplementGroupMode
  readonly tools: readonly string[]
  /** Subset of `tools` that stay `'lazy'` even when the group mode is `'eager'` (unless overridden). */
  readonly defaultLazyTools?: readonly string[]
}

export interface ReplaceGroupMeta {
  readonly id: ReplaceGroupId
  readonly kind: 'replace'
  readonly label: string
  readonly description: string
  readonly nativeLabel: string
  readonly defaultMode: ReplaceGroupMode
  readonly tools: readonly string[]
  /** Subset of `tools` that stay `'lazy'` even when the group mode is `'replace'` (unless overridden). */
  readonly defaultLazyTools?: readonly string[]
  readonly replacementGuidance: string
}

export const SUPPLEMENT_GROUPS: readonly SupplementGroupMeta[] = [
  {
    id: 'memory_core',
    kind: 'supplement',
    label: 'Mnemon 核心记忆与文档',
    description: '日常热记忆读写、检索与项目文档（runtime_memory / recall / remember / document_*），默认按需发现',
    defaultMode: 'lazy',
    tools: [
      'mnemon_runtime_memory',
      'mnemon_recall',
      'mnemon_remember',
      'mnemon_related',
      'mnemon_document_search',
      'mnemon_document_create',
      'mnemon_document_manage',
      'mnemon_status',
    ],
  },
  {
    id: 'delivery_skills',
    kind: 'supplement',
    label: '交付物、技能与工作区扩展',
    description: '技能加载（skill 常驻）；成果交付、网页抓取、图片读取与 Worktree 管理默认按需发现',
    defaultMode: 'eager',
    tools: [
      'present',
      'skill',
      'create_skill',
      'web_fetch',
      'read_image',
      'working_directory',
      'create_worktree',
    ],
    defaultLazyTools: [
      'present',
      'create_skill',
      'web_fetch',
      'read_image',
      'working_directory',
      'create_worktree',
    ],
  },
  {
    id: 'documents_office',
    kind: 'supplement',
    label: 'Office 与结构化文档解析',
    description: 'PDF / DOCX / 表格读取，以及 Office 文档转换、渲染与公式重算',
    defaultMode: 'lazy',
    tools: [
      'document_render',
      'document_convert',
      'document_recalculate',
      'office_render',
      'office_convert',
      'office_recalculate',
      'ops_read_pdf',
      'ops_read_docx',
      'ops_read_table',
    ],
  },
  {
    id: 'goals_teams_workflow',
    kind: 'supplement',
    label: '目标、时间线与 Plan 模式控制',
    description: '长时目标（goal）、Timeline 任务树与 Plan 模式退出',
    defaultMode: 'lazy',
    tools: [
      'get_goal',
      'create_goal',
      'update_goal',
      'timeline_tree',
      'timeline_tasks',
      'timeline_read',
      'timeline_reply',
      'timeline_pull',
      'exit_plan_mode',
    ],
  },
  {
    id: 'memory_admin',
    kind: 'supplement',
    label: 'Mnemon 高级记忆空间管理',
    description: '记忆空间增改合并、实体链接、遗忘、视图路由与子代理回传',
    defaultMode: 'lazy',
    tools: [
      'mnemon_memory_bodies',
      'mnemon_memory_body_create',
      'mnemon_memory_body_update',
      'mnemon_memory_body_merge',
      'mnemon_link',
      'mnemon_forget',
      'mnemon_view_route',
      'mnemon_view_action',
      'mnemon_subagent_result',
    ],
  },
  {
    id: 'media_system',
    kind: 'supplement',
    label: '图像生成与宿主插件管理',
    description: 'Codex 生图、订阅偏好与 DSH 插件管理器',
    defaultMode: 'lazy',
    tools: [
      'codex_image_generate',
      'codex_subscription_preferences',
      'plugin_manager',
    ],
  },
  {
    id: 'other_plugins',
    kind: 'supplement',
    label: '其他 DSH / 第三方插件工具',
    description: '自动归类未显式分组的新增或第三方 DSH 插件工具，默认按需发现不占常驻体积',
    defaultMode: 'lazy',
    tools: [],
  },
] as const

export const SUBAGENT_REPLACEMENT_GUIDANCE = 'Use mcp_dsh-tools_local_agent_delegate for local delegation and resume.'

export const REPLACE_GROUPS: readonly ReplaceGroupMeta[] = [
  {
    id: 'subagents',
    kind: 'replace',
    label: '本地代理派单',
    description: '借助 Octopus 选择本地执行器',
    nativeLabel: 'invoke_subagent / manage_subagents',
    defaultMode: 'replace',
    tools: ['local_agent_delegate','local_agent_status','local_agent_result','local_agent_cancel','local_agent_worktree','local_agent_brief'],
    defaultLazyTools: ['local_agent_status','local_agent_cancel','local_agent_worktree','local_agent_brief'],
    replacementGuidance: SUBAGENT_REPLACEMENT_GUIDANCE,
  },
  {
    id: 'web_search',
    kind: 'replace',
    label: '联网搜索',
    description: '用 DSH 配置的 web_search（如 Codex / 自定义搜索源）替代 agy 原生 search_web',
    nativeLabel: 'search_web',
    defaultMode: 'native',
    tools: ['web_search'],
    replacementGuidance:
      'When performing web searches, prefer `mcp_dsh-tools_web_search` instead of Antigravity\'s native `search_web` so DSH\'s configured search provider is used.',
  },
  {
    id: 'file_ops',
    kind: 'replace',
    label: '文件读写、编辑与代码搜索',
    description: '用 DSH 的 read/write/edit/glob/grep 及 ops_* 文件工具替代 agy 原生文件操作',
    nativeLabel: 'read_file / write_file / edit_file',
    defaultMode: 'native',
    tools: [
      'read',
      'write',
      'edit',
      'glob',
      'grep',
      'ops_inspect_local_file',
      'ops_glob',
      'ops_grep',
      'ops_read_files',
      'ops_write_file',
      'ops_edit_file',
      'ops_replace',
      'ops_diff',
      'ops_stat',
      'ops_copy',
      'ops_move',
      'ops_remove',
      'ops_result',
      'ops_discover_tools',
    ],
    replacementGuidance:
      'When reading, searching, editing, or managing workspace files, prefer the bridged DSH file tools (`mcp_dsh-tools_ops_*` or `mcp_dsh-tools_read`/`write`/`edit`/`glob`/`grep`) instead of Antigravity\'s native `read_file`, `write_file`, or `edit_file`.',
  },
  {
    id: 'shell_jobs',
    kind: 'replace',
    label: '终端命令与后台任务',
    description: '用 DSH 的 bash 与 job_* 执行命令和管理后台任务。Git 需要 DSH 运行用户的作者信息或凭据助手时，选「DSH 替代」',
    nativeLabel: 'run_command / manage_task',
    defaultMode: 'replace',
    tools: ['bash', 'pwsh', 'job_output', 'job_list', 'job_kill'],
    defaultLazyTools: ['job_output', 'job_list', 'job_kill'],
    replacementGuidance:
      'Use Antigravity’s native `run_command` for ordinary local or read-only commands that need no host credentials or DSH runtime environment variables. For Git commits or pushes, authenticated remote operations, or commands that depend on host HOME credentials or DSH runtime environment variables, use `mcp_dsh-tools_bash` in the project working directory. Use `mcp_dsh-tools_job_*` for DSH-managed background jobs. The native terminal may use an isolated account HOME.',
  },
  {
    id: 'planning_schedule',
    kind: 'replace',
    label: '任务清单、提问与定时计划',
    description: '用 DSH 的 todo_write / ask_user_question / schedule_* 替代 agy 原生同类工具',
    nativeLabel: 'update_steps / ask_question / schedule',
    defaultMode: 'native',
    tools: [
      'todo_write',
      'ask_user_question',
      'schedule_create',
      'schedule_list',
      'schedule_view',
      'schedule_edit',
    ],
    replacementGuidance:
      'When updating task checklists, asking multiple-choice user questions, or creating/managing scheduled tasks, prefer the bridged DSH tools (`mcp_dsh-tools_todo_write`, `mcp_dsh-tools_ask_user_question`, `mcp_dsh-tools_schedule_*`) instead of Antigravity\'s native `update_steps`, `ask_question`, or `schedule`.',
  },
] as const

const SUPPLEMENT_GROUP_BY_ID = new Map<SupplementGroupId, SupplementGroupMeta>(
  SUPPLEMENT_GROUPS.map((g) => [g.id, g]),
)
const REPLACE_GROUP_BY_ID = new Map<ReplaceGroupId, ReplaceGroupMeta>(
  REPLACE_GROUPS.map((g) => [g.id, g]),
)

const TOOL_TO_GROUP = new Map<string, SupplementGroupMeta | ReplaceGroupMeta>()
for (const g of SUPPLEMENT_GROUPS) {
  for (const tool of g.tools) TOOL_TO_GROUP.set(tool, g)
}
for (const g of REPLACE_GROUPS) {
  for (const tool of g.tools) TOOL_TO_GROUP.set(tool, g)
}

export const SUPPLEMENT_GROUP_IDS = new Set<string>(SUPPLEMENT_GROUPS.map((g) => g.id))
export const REPLACE_GROUP_IDS = new Set<string>(REPLACE_GROUPS.map((g) => g.id))
const VALID_EXPOSURE_MODES = new Set<string>(['eager', 'lazy', 'off'])
const VALID_REPLACE_MODES = new Set<string>(['native', 'replace', 'lazy'])

export function isSupplementGroupId(v: string): v is SupplementGroupId {
  return SUPPLEMENT_GROUP_IDS.has(v)
}

export function isReplaceGroupId(v: string): v is ReplaceGroupId {
  return REPLACE_GROUP_IDS.has(v)
}

export function isToolExposureMode(v: unknown): v is ToolExposureMode {
  return typeof v === 'string' && VALID_EXPOSURE_MODES.has(v)
}

export function isReplaceGroupMode(v: unknown): v is ReplaceGroupMode {
  return typeof v === 'string' && VALID_REPLACE_MODES.has(v)
}

export function classifyDshTool(toolName: string): SupplementGroupMeta | ReplaceGroupMeta {
  return TOOL_TO_GROUP.get(toolName) ?? SUPPLEMENT_GROUP_BY_ID.get('other_plugins')!
}

export interface EffectiveMcpToolPolicy {
  /** Runtime-only session boundary. Never persisted or taken from a config patch. */
  readonly coordinatorTool?: (name: string) => boolean
  /** Normal AGY group overrides and disabled routes never enter a coordinator. */
  readonly coordinatorDisplay?: Readonly<Record<string, 'direct' | 'deferred'>>
  groups: Record<SupplementGroupId, SupplementGroupMode>
  replace: Record<ReplaceGroupId, ReplaceGroupMode>
  overrides: Record<string, ToolExposureMode>
}

export function resolveEffectiveMcpToolPolicy(
  policy?: McpToolPolicyConfig | null,
  legacyExposeOverlappingTools?: boolean,
): EffectiveMcpToolPolicy {
  const groups = {} as Record<SupplementGroupId, SupplementGroupMode>
  for (const g of SUPPLEMENT_GROUPS) {
    const raw = policy?.groups?.[g.id]
    groups[g.id] = isToolExposureMode(raw) ? raw : g.defaultMode
  }

  const replace = {} as Record<ReplaceGroupId, ReplaceGroupMode>
  for (const g of REPLACE_GROUPS) {
    const raw = policy?.replace?.[g.id]
    if (isReplaceGroupMode(raw)) {
      replace[g.id] = raw
    } else if (legacyExposeOverlappingTools && g.defaultMode === 'native') {
      replace[g.id] = 'replace'
    } else {
      replace[g.id] = g.defaultMode
    }
  }

  const overrides: Record<string, ToolExposureMode> = {}
  if (policy?.overrides && typeof policy.overrides === 'object') {
    for (const [name, mode] of Object.entries(policy.overrides)) {
      if (TOOL_NAME_RE.test(name) && isToolExposureMode(mode)) {
        overrides[name] = mode
      }
    }
  }

  return { groups, replace, overrides }
}

export function resolveToolExposure(
  toolName: string,
  effective: EffectiveMcpToolPolicy,
): { mode: ToolExposureMode; group: SupplementGroupMeta | ReplaceGroupMeta; replacedNative: boolean; overridden: boolean } {
  const group = classifyDshTool(toolName)
  if (isMirrorToolName(toolName) || isNativeControlTool(toolName))
    return {mode:'off', group, replacedNative:false, overridden:false}
  if (effective.coordinatorTool) {
    const allowed = toolName === READ_HISTORY_TOOL_NAME || (
      toolName !== WRAPPER_TOOL_NAME &&
      toolName !== DSH_CALL_TOOL_NAME && toolName !== DSH_DISCOVER_TOOLS_NAME &&
      effective.coordinatorTool(toolName)
    )
    const preferred = allowed && effective.coordinatorDisplay && Object.hasOwn(effective.coordinatorDisplay, toolName)
      ? effective.coordinatorDisplay[toolName] : undefined
    const direct = group.id === 'subagents' || toolName === 'read' || toolName === 'glob' || toolName === 'grep'
    const mode = !allowed ? 'off' : (preferred ? preferred === 'direct' : direct) ? 'eager' : 'lazy'
    return { mode, group, replacedNative: false, overridden: Boolean(preferred) }
  }
  const override = Object.hasOwn(effective.overrides, toolName) ? effective.overrides[toolName] : undefined
  if (override) {
    return {
      mode: override,
      group,
      replacedNative: group.kind === 'replace' && override === 'eager' && effective.replace[group.id] === 'replace',
      overridden: true,
    }
  }

  const isDefaultLazy = Boolean(group.defaultLazyTools?.includes(toolName))
  if (group.kind === 'replace') {
    const repMode = effective.replace[group.id]
    const mode: ToolExposureMode = repMode === 'replace'
      ? (isDefaultLazy ? 'lazy' : 'eager')
      : repMode === 'lazy'
        ? 'lazy'
        : 'off'
    return { mode, group, replacedNative: repMode === 'replace', overridden: false }
  }

  const groupMode = effective.groups[group.id]
  return {
    mode: groupMode === 'eager' && isDefaultLazy ? 'lazy' : groupMode,
    group,
    replacedNative: false,
    overridden: false,
  }
}

export function compactMcpToolPolicy(policy?: McpToolPolicyConfig | null): McpToolPolicyConfig | undefined {
  if (!policy || typeof policy !== 'object') return undefined

  const groups: Partial<Record<SupplementGroupId, SupplementGroupMode>> = {}
  if (policy.groups) {
    for (const g of SUPPLEMENT_GROUPS) {
      const val = policy.groups[g.id]
      if (isToolExposureMode(val) && val !== g.defaultMode) {
        groups[g.id] = val
      }
    }
  }

  const replace: Partial<Record<ReplaceGroupId, ReplaceGroupMode>> = {}
  if (policy.replace) {
    for (const g of REPLACE_GROUPS) {
      const val = policy.replace[g.id]
      if (isReplaceGroupMode(val) && val !== g.defaultMode) {
        replace[g.id] = val
      }
    }
  }

  const overrides: Record<string, ToolExposureMode> = {}
  if (policy.overrides) {
    for (const [name, val] of Object.entries(policy.overrides)) {
      if (TOOL_NAME_RE.test(name) && isToolExposureMode(val)) {
        overrides[name] = val
      }
    }
  }

  const out: McpToolPolicyConfig = {}
  if (Object.keys(groups).length > 0) out.groups = groups
  if (Object.keys(replace).length > 0) out.replace = replace
  if (Object.keys(overrides).length > 0) out.overrides = overrides
  return Object.keys(out).length > 0 ? out : undefined
}

export function validateMcpToolPolicyInput(
  raw: unknown,
): { ok: true; value: McpToolPolicyConfig } | { ok: false; error: string } {
  if (raw === null) {
    return { ok: true, value: {} }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'mcpToolPolicy 必须为 JSON 对象' }
  }
  const obj = raw as Record<string, unknown>
  const out: McpToolPolicyConfig = {}

  for (const key of Object.keys(obj)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return { ok: false, error: `mcpToolPolicy 包含非法键: ${key}` }
    }
    if (key !== 'groups' && key !== 'replace' && key !== 'overrides') {
      return { ok: false, error: `mcpToolPolicy 不支持的字段: ${key}` }
    }
  }

  if (obj.groups !== undefined) {
    if (!obj.groups || typeof obj.groups !== 'object' || Array.isArray(obj.groups)) {
      return { ok: false, error: 'mcpToolPolicy.groups 必须为对象' }
    }
    const groups: Partial<Record<SupplementGroupId, SupplementGroupMode>> = {}
    for (const [k, v] of Object.entries(obj.groups as Record<string, unknown>)) {
      if (!isSupplementGroupId(k)) {
        return { ok: false, error: `未知的补充工具分组: ${k}` }
      }
      if (!isToolExposureMode(v)) {
        return { ok: false, error: `分组 "${k}" 的模式必须为 eager、lazy 或 off` }
      }
      groups[k] = v
    }
    if (Object.keys(groups).length > 0) out.groups = groups
  }

  if (obj.replace !== undefined) {
    if (!obj.replace || typeof obj.replace !== 'object' || Array.isArray(obj.replace)) {
      return { ok: false, error: 'mcpToolPolicy.replace 必须为对象' }
    }
    const replace: Partial<Record<ReplaceGroupId, ReplaceGroupMode>> = {}
    for (const [k, v] of Object.entries(obj.replace as Record<string, unknown>)) {
      if (!isReplaceGroupId(k)) {
        return { ok: false, error: `未知的原生替代分组: ${k}` }
      }
      if (!isReplaceGroupMode(v)) {
        return { ok: false, error: `替代分组 "${k}" 的模式必须为 native、replace 或 lazy` }
      }
      replace[k] = v
    }
    if (Object.keys(replace).length > 0) out.replace = replace
  }

  if (obj.overrides !== undefined) {
    if (!obj.overrides || typeof obj.overrides !== 'object' || Array.isArray(obj.overrides)) {
      return { ok: false, error: 'mcpToolPolicy.overrides 必须为对象' }
    }
    const entries = Object.entries(obj.overrides as Record<string, unknown>)
    if (entries.length > MAX_TOOL_OVERRIDES) {
      return { ok: false, error: `单工具覆写数量不能超过 ${MAX_TOOL_OVERRIDES} 项` }
    }
    const overrides: Record<string, ToolExposureMode> = {}
    for (const [k, v] of entries) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype' || !TOOL_NAME_RE.test(k)) {
        return { ok: false, error: `无效的工具名覆写键: ${k}` }
      }
      if (!isToolExposureMode(v)) {
        return { ok: false, error: `工具 "${k}" 的覆写模式必须为 eager、lazy 或 off` }
      }
      overrides[k] = v
    }
    if (Object.keys(overrides).length > 0) out.overrides = overrides
  }

  return { ok: true, value: compactMcpToolPolicy(out) ?? {} }
}

function joinNaturalList(items: readonly string[], conjunction: 'and' | 'or'): string {
  if (items.length <= 1) return items[0] ?? ''
  if (items.length === 2) return `${items[0]} ${conjunction} ${items[1]}`
  return `${items.slice(0, -1).join(', ')}, ${conjunction} ${items[items.length - 1]}`
}

const FILE_OPS_CLASSIC_TOOLS = ['read', 'write', 'edit', 'glob', 'grep'] as const
const SHELL_TOOLS = ['bash', 'pwsh'] as const
const JOB_TOOLS = ['job_output', 'job_list', 'job_kill'] as const
const SCHEDULE_TOOLS = ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'] as const

function buildFileOpsReplacementGuidance(
  group: ReplaceGroupMeta,
  eagerTools: readonly string[],
): string {
  const eagerSet = new Set(eagerTools)
  const opsTools = eagerTools.filter((t) => t.startsWith('ops_'))
  const classicTools = FILE_OPS_CLASSIC_TOOLS.filter((t) => eagerSet.has(t))

  if (opsTools.length > 0 && classicTools.length === FILE_OPS_CLASSIC_TOOLS.length) {
    return group.replacementGuidance
  }

  const actions: string[] = []
  const canRead = eagerSet.has('read') || opsTools.includes('ops_inspect_local_file') || opsTools.includes('ops_read_files')
  const canSearch = eagerSet.has('glob') || eagerSet.has('grep') || opsTools.includes('ops_glob') || opsTools.includes('ops_grep')
  const canWrite = eagerSet.has('write') || opsTools.includes('ops_write_file')
  const canEdit = eagerSet.has('edit') || opsTools.includes('ops_edit_file') || opsTools.includes('ops_replace')
  const canManage = opsTools.some((t) =>
    t === 'ops_diff' || t === 'ops_stat' || t === 'ops_copy' || t === 'ops_move' || t === 'ops_remove' || t === 'ops_result' || t === 'ops_discover_tools',
  )

  if (canRead) actions.push('reading')
  if (canSearch) actions.push('searching')
  if (canWrite || canEdit) actions.push('editing')
  if (canManage) actions.push('managing')

  const bridged: string[] = []
  if (opsTools.length >= 3) {
    bridged.push('`mcp_dsh-tools_ops_*`')
  } else {
    for (const tool of opsTools) bridged.push(`\`mcp_dsh-tools_${tool}\``)
  }
  for (const tool of classicTools) bridged.push(`\`mcp_dsh-tools_${tool}\``)

  const nativeTools: string[] = []
  if (canRead) nativeTools.push('`read_file`')
  if (canWrite) nativeTools.push('`write_file`')
  if (canEdit) nativeTools.push('`edit_file`')

  const actionClause = actions.length > 0 ? joinNaturalList(actions, 'or') : 'accessing'
  const toolNoun = bridged.length === 1 && opsTools.length < 3 ? 'the bridged DSH file tool' : 'the bridged DSH file tools'
  const nativeClause = nativeTools.length > 0 ? ` instead of Antigravity's native ${joinNaturalList(nativeTools, 'or')}` : ''
  return `When ${actionClause} workspace files, prefer ${toolNoun} (${bridged.join(', ')})${nativeClause}.`
}

function buildShellJobsReplacementGuidance(
  group: ReplaceGroupMeta,
  eagerTools: readonly string[],
  exposedTools: readonly string[],
  unrestrictedUniverse: boolean,
): string {
  const eagerSet = new Set(eagerTools)
  const exposedSet = new Set(exposedTools)
  const eagerShells = SHELL_TOOLS.filter((t) => eagerSet.has(t))
  const exposedJobs = JOB_TOOLS.filter((t) => exposedSet.has(t))

  if (
    exposedJobs.length === JOB_TOOLS.length &&
    ((unrestrictedUniverse && eagerShells.includes('bash')) ||
      (eagerShells.length === 1 && eagerShells[0] === 'bash'))
  ) {
    return group.replacementGuidance
  }

  const sentences: string[] = []
  if (eagerShells.length > 0) {
    const shellNames = unrestrictedUniverse && eagerShells.includes('bash')
      ? '`mcp_dsh-tools_bash`'
      : joinNaturalList(eagerShells.map((t) => `\`mcp_dsh-tools_${t}\``), 'or')
    sentences.push(
      'Use Antigravity’s native `run_command` for ordinary local or read-only commands that need no host credentials or DSH runtime environment variables.',
      `For Git commits or pushes, authenticated remote operations, or commands that depend on host HOME credentials or DSH runtime environment variables, use ${shellNames} in the project working directory.`,
    )
  }

  if (exposedJobs.length > 0) {
    const jobLabel =
      exposedJobs.length === JOB_TOOLS.length
        ? '`mcp_dsh-tools_job_*`'
        : joinNaturalList(exposedJobs.map((t) => `\`mcp_dsh-tools_${t}\``), 'or')
    sentences.push(`Use ${jobLabel} for DSH-managed background jobs.`)
  }

  if (eagerShells.length > 0) {
    sentences.push('The native terminal may use an isolated account HOME.')
  }

  return sentences.join(' ')
}

function buildPlanningScheduleReplacementGuidance(
  group: ReplaceGroupMeta,
  eagerTools: readonly string[],
): string {
  const eagerSet = new Set(eagerTools)
  const hasTodo = eagerSet.has('todo_write')
  const hasAsk = eagerSet.has('ask_user_question')
  const scheduleTools = SCHEDULE_TOOLS.filter((t) => eagerSet.has(t))

  if (hasTodo && hasAsk && scheduleTools.length === SCHEDULE_TOOLS.length) {
    return group.replacementGuidance
  }

  const actions: string[] = []
  const bridged: string[] = []
  const nativeTools: string[] = []

  if (hasTodo) {
    actions.push('updating task checklists')
    bridged.push('`mcp_dsh-tools_todo_write`')
    nativeTools.push('`update_steps`')
  }
  if (hasAsk) {
    actions.push('asking multiple-choice user questions')
    bridged.push('`mcp_dsh-tools_ask_user_question`')
    nativeTools.push('`ask_question`')
  }
  if (scheduleTools.length > 0) {
    actions.push('creating/managing scheduled tasks')
    if (scheduleTools.length === SCHEDULE_TOOLS.length) {
      bridged.push('`mcp_dsh-tools_schedule_*`')
    } else {
      for (const tool of scheduleTools) bridged.push(`\`mcp_dsh-tools_${tool}\``)
    }
    nativeTools.push('`schedule`')
  }

  const toolNoun = bridged.length === 1 && scheduleTools.length < SCHEDULE_TOOLS.length
    ? 'the bridged DSH tool'
    : 'the bridged DSH tools'
  return `When ${joinNaturalList(actions, 'or')}, prefer ${toolNoun} (${bridged.join(', ')}) instead of Antigravity's native ${joinNaturalList(nativeTools, 'or')}.`
}

/** Builds member-accurate replacement guidance for a single active `'replace'` group, or `null` when inactive. */
export function buildReplaceGroupGuidance(
  group: ReplaceGroupMeta,
  effective: EffectiveMcpToolPolicy,
  availableToolNames?: ReadonlySet<string> | null,
): string | null {
  if (effective.coordinatorTool || effective.replace[group.id] !== 'replace') return null

  const exposedTools: string[] = []
  const eagerTools: string[] = []
  for (const toolName of group.tools) {
    if (availableToolNames && !availableToolNames.has(toolName)) continue
    const mode = resolveToolExposure(toolName, effective).mode
    if (mode === 'off') continue
    exposedTools.push(toolName)
    if (mode === 'eager') eagerTools.push(toolName)
  }
  if (eagerTools.length === 0) return null

  switch (group.id) {
    case 'subagents':
      if (exposedTools.includes('local_agent_delegate')) {
        return SUBAGENT_REPLACEMENT_GUIDANCE
      }
      return `Use ${joinNaturalList(eagerTools.map((t) => `\`mcp_dsh-tools_${t}\``), 'or')} for bridged local-agent operations.`
    case 'web_search':
      return group.replacementGuidance
    case 'file_ops':
      return buildFileOpsReplacementGuidance(group, eagerTools)
    case 'shell_jobs':
      return buildShellJobsReplacementGuidance(group, eagerTools, exposedTools, !availableToolNames)
    case 'planning_schedule':
      return buildPlanningScheduleReplacementGuidance(group, eagerTools)
  }
}

/** Collects replacement prompt guidance lines for active `'replace'` groups that have available DSH tools. */
export function buildActiveReplacementGuidance(
  effective: EffectiveMcpToolPolicy,
  availableToolNames?: ReadonlySet<string> | null,
): string[] {
  if (effective.coordinatorTool) return []
  const lines: string[] = []
  for (const group of REPLACE_GROUPS) {
    const line = buildReplaceGroupGuidance(group, effective, availableToolNames)
    if (line) lines.push(line)
  }
  return lines
}

export interface LazyCatalogBriefItem {
  name: string
  description?: string | undefined
}

/** Formats a compact prompt index of on-demand DSH tools exposed via `dsh_discover_tools` / `dsh_call_tool`. */
export function buildLazyToolCatalogGuidance(
  lazyTools: readonly LazyCatalogBriefItem[],
  maxChars = 2_400,
  policy?: EffectiveMcpToolPolicy,
): string | null {
  if (policy?.coordinatorTool) {
    const names = lazyTools.filter(t => resolveToolExposure(t.name, policy).mode === 'lazy').map(t => t.name)
    if (!names.length) return null
    const header = `Use mcp_dsh-tools_${DSH_DISCOVER_TOOLS_NAME} to inspect schemas for any bridged tool (direct or on-demand) before guessing parameters. Use mcp_dsh-tools_${DSH_CALL_TOOL_NAME} to invoke the on-demand tools below by exact name and arguments.`
    const list = names.join(', ')
    return header.length + list.length + 1 <= maxChars ? `${header}\n${list}` : header
  }
  if (lazyTools.length === 0) return null
  const header =
    `Additional DSH host tools (${lazyTools.length}) are available on demand via \`mcp_dsh-tools_${DSH_DISCOVER_TOOLS_NAME}\` (inspect full schema before calling) and \`mcp_dsh-tools_${DSH_CALL_TOOL_NAME}\` (invoke by exact name & arguments):`
  const byGroup = new Map<string, string[]>()
  for (const t of lazyTools) {
    const group = classifyDshTool(t.name)
    const list = byGroup.get(group.label) ?? []
    list.push(t.name)
    byGroup.set(group.label, list)
  }

  const lines: string[] = [header]
  let used = header.length
  for (const [label, names] of byGroup) {
    const line = `- ${label}: ${names.join(', ')}`
    if (used + line.length + 1 > maxChars) {
      lines.push(`- …(call \`mcp_dsh-tools_${DSH_DISCOVER_TOOLS_NAME}\` to list all remaining tools)`)
      break
    }
    lines.push(line)
    used += line.length + 1
  }
  return lines.join('\n')
}

export function estimateToolSchemaBytes(
  tool: { name: string; description?: string | undefined; inputSchema?: Record<string, unknown> | undefined },
  perToolOverhead = AGY_PER_TOOL_OVERHEAD_BYTES,
): number {
  const normalized = {
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
  }
  return Buffer.byteLength(JSON.stringify(normalized), 'utf8') + perToolOverhead
}

export function equalEffectiveMcpToolPolicy(a: EffectiveMcpToolPolicy, b: EffectiveMcpToolPolicy): boolean {
  if (a.coordinatorTool !== b.coordinatorTool) return false
  const left = a.coordinatorDisplay ?? {}
  const right = b.coordinatorDisplay ?? {}
  if (Object.keys(left).length !== Object.keys(right).length || Object.keys(left).some(k => left[k] !== right[k])) return false
  for (const g of SUPPLEMENT_GROUPS) {
    if (a.groups[g.id] !== b.groups[g.id]) return false
  }
  for (const g of REPLACE_GROUPS) {
    if (a.replace[g.id] !== b.replace[g.id]) return false
  }
  const aKeys = Object.keys(a.overrides)
  const bKeys = Object.keys(b.overrides)
  if (aKeys.length !== bKeys.length) return false
  for (const k of aKeys) {
    if (a.overrides[k] !== b.overrides[k]) return false
  }
  return true
}

export type McpToolPolicyPresetId = 'balanced' | 'dsh_first' | 'minimal'

export interface McpToolPolicyPreset {
  readonly id: McpToolPolicyPresetId
  readonly label: string
  readonly description: string
  readonly policy: McpToolPolicyConfig
}

export const MCP_TOOL_POLICY_PRESETS: readonly McpToolPolicyPreset[] = [
  {
    id: 'balanced',
    label: '省 Token 平衡（推荐）',
    description: '核心记忆与交付直出，子代理与终端优先使用 DSH，低频扩展按需发现',
    policy: {},
  },
  {
    id: 'dsh_first',
    label: '深度 DSH 接管',
    description: '子代理、联网搜索与任务计划均由 DSH 替代，文档/目标/工作流直出，文件与终端按需并存',
    policy: {
      groups: {
        memory_core: 'eager',
        delivery_skills: 'eager',
        documents_office: 'eager',
        goals_teams_workflow: 'eager',
        memory_admin: 'lazy',
        media_system: 'lazy',
        other_plugins: 'lazy',
      },
      replace: {
        subagents: 'replace',
        web_search: 'replace',
        planning_schedule: 'replace',
        file_ops: 'lazy',
        shell_jobs: 'lazy',
      },
    },
  },
  {
    id: 'minimal',
    label: '最小补充',
    description: '仅常驻记忆与交付核心，全部原生重叠能力保留 agy 原生，最大化省上下文',
    policy: {
      groups: {
        memory_core: 'eager',
        delivery_skills: 'eager',
        documents_office: 'lazy',
        goals_teams_workflow: 'lazy',
        memory_admin: 'lazy',
        media_system: 'lazy',
        other_plugins: 'lazy',
      },
      replace: {
        subagents: 'native',
        web_search: 'native',
        file_ops: 'native',
        shell_jobs: 'native',
        planning_schedule: 'native',
      },
    },
  },
] as const

export function matchMcpPolicyPreset(policy: EffectiveMcpToolPolicy): McpToolPolicyPresetId | null {
  for (const preset of MCP_TOOL_POLICY_PRESETS) {
    if (equalEffectiveMcpToolPolicy(policy, resolveEffectiveMcpToolPolicy(preset.policy))) {
      return preset.id
    }
  }
  return null
}

export function firstLineSummary(text: string | undefined, maxChars = 96): string {
  if (!text) return ''
  const compact = text.replace(/\s+/g, ' ').trim()
  if (compact.length <= maxChars) return compact
  return `${compact.slice(0, maxChars - 1).trimEnd()}…`
}
