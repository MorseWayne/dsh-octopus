import type { ToolExposureConfig } from './routing-policy.ts'
import {
  classifyDshTool,
  DSH_CALL_TOOL_NAME,
  DSH_DISCOVER_TOOLS_NAME,
  firstLineSummary,
  type ToolExposureMode,
} from './agy-mcp-tool-policy.ts'
import { isNativeControlTool } from './host-tool-policy.ts'

export { DSH_CALL_TOOL_NAME, DSH_DISCOVER_TOOLS_NAME }

/**
 * Core tools kept directly visible (`eager`) for direct DSH models (GPT / Codex / DeepSeek / Claude).
 * AGY main-provider sessions bypass the DSH-level lazy root and apply AGY's native-tool replacement
 * policy on top of the shared grouping in `agy-mcp-tool-policy.ts`, preventing double-wrapping.
 */
export const DIRECT_MODEL_CORE_EAGER_TOOLS: ReadonlySet<string> = new Set([
  // Core file & shell tools
  'read',
  'edit',
  'write',
  'apply_patch',
  'glob',
  'grep',
  'bash',
  // Core multi-agent delegation & communication tools
  'local_agent_delegate',
  'local_agent_result',
  // Core skill loading & user questioning
  'skill',
  'ask_user_question',
])

export interface DirectLazyToolsConfig {
  /** Additional tool names forced directly visible (`eager`). */
  readonly eager?: readonly string[] | undefined
  /** Tool names forced behind `dsh_discover_tools` / `dsh_call_tool` (`lazy`). */
  readonly lazy?: readonly string[] | undefined
  /** Tool names completely hidden (`off`) for direct DSH models. */
  readonly off?: readonly string[] | undefined
}

export interface CompiledDirectLazyPolicy {
  readonly eager: ReadonlySet<string>
  readonly lazy: ReadonlySet<string>
  readonly off: ReadonlySet<string>
}

export function compileDirectLazyPolicy(config?: DirectLazyToolsConfig | null): CompiledDirectLazyPolicy {
  const clean = (items?: readonly string[]): Set<string> => {
    const out = new Set<string>()
    if (!Array.isArray(items)) return out
    for (const item of items) {
      if (typeof item === 'string' && item.trim()) out.add(item.trim())
    }
    return out
  }
  return {
    eager: clean(config?.eager),
    lazy: clean(config?.lazy),
    off: clean(config?.off),
  }
}

/**
 * Classify how a registered DSH tool should be exposed to direct DSH models.
 * Precedence: explicit `off` > explicit `eager` > explicit `lazy` > `DIRECT_MODEL_CORE_EAGER_TOOLS` > `'lazy'`.
 * Note: `mnemon_runtime_memory` and `timeline_*` default to `'lazy'` to keep turn-1 schema overhead minimal.
 */
const AGY_INTERNAL_TOOLS = new Set(['agy_acp_tool', 'agy_read_history'])

export function resolveDirectToolExposure(
  toolName: string,
  compiled?: CompiledDirectLazyPolicy | null,
): ToolExposureMode {
  if (toolName === DSH_DISCOVER_TOOLS_NAME || toolName === DSH_CALL_TOOL_NAME) return 'off'
  if (compiled?.off.has(toolName)) return 'off'
  if (compiled?.eager.has(toolName)) return 'eager'
  if (compiled?.lazy.has(toolName)) return 'lazy'
  if (AGY_INTERNAL_TOOLS.has(toolName) || isNativeControlTool(toolName)) return 'off'
  return DIRECT_MODEL_CORE_EAGER_TOOLS.has(toolName) ? 'eager' : 'lazy'
}

export interface LazyCatalogToolEntry {
  readonly name: string
  readonly description?: string | undefined
}

/**
 * Render a compact grouped catalog of on-demand tools for the system prompt.
 * Keeps token cost under ~1 KiB while giving models exact names for `dsh_discover_tools` / `dsh_call_tool`.
 */
export function buildDirectLazyCatalog(lazyTools: readonly LazyCatalogToolEntry[]): string {
  if (lazyTools.length === 0) return ''
  const grouped = new Map<string, string[]>()
  for (const tool of lazyTools) {
    const label = classifyDshTool(tool.name).label
    const list = grouped.get(label)
    if (list) list.push(tool.name)
    else grouped.set(label, [tool.name])
  }
  const lines = [
    `Additional DSH tools (${lazyTools.length}) are available on demand via \`${DSH_DISCOVER_TOOLS_NAME}\` (inspect schema before calling) and \`${DSH_CALL_TOOL_NAME}\` (invoke by exact name & arguments):`,
  ]
  for (const [label, names] of grouped) {
    lines.push(`- ${label}: ${names.sort().join(', ')}`)
  }
  return lines.join('\n')
}

export function formatLazyToolSummary(tool: LazyCatalogToolEntry): { name: string; group: string; summary: string } {
  return {
    name: tool.name,
    group: classifyDshTool(tool.name).label,
    summary: firstLineSummary(tool.description ?? '', 140),
  }
}

/** Soft budget for independently adjustable declarations. */
export const COORDINATOR_SCHEMA_BUDGET = 16 * 1024

export const EXPOSURE_REASONS = ['adaptive', 'native', 'standard', 'agy', 'plan', 'legacy', 'unsupported', 'catalog', 'within-budget', 'protected'] as const
export type ExposureReason = typeof EXPOSURE_REASONS[number]
export const EXPOSURE_STATES = ['direct', 'shared', 'host', 'activated', 'deferred'] as const
export type ExposureState = typeof EXPOSURE_STATES[number]
export interface ExposureReport {
  reason: ExposureReason
  originalBytes: number
  visibleBytes: number
  selectorBytes?: number
  tools: ExposureTool[]
  /** Additional global preferences, never execution authority. */
  catalog?: ExposureTool[]
  agy?: BridgeDisplay
  published?: BridgeDisplay
  pending?: boolean
  ready?: boolean
  model?: string
  engine?: 'native' | 'agy'
  agyDefaultDirect?: string[]
  history?: ExposureHistory
  lastNative?: { names: string[]; time: number }
}

export interface BridgeDisplay {
  direct: string[]
  deferred: string[]
  gateways: string[]
  originalBytes: number
  estimatedBytes: number
  budget: number
  catalogBytes: number
  compressed: string[]
  conflicts: string[]
  unavailable?: boolean
  time?: number
}

export interface DisplayCounts {
  host: number
  direct: number
  deferred: number
  gateways: number
  bytes: number
  catalogBytes: number
}

export interface ExposureHistory {
  time: number
  engine: 'agy' | 'native'
  previousEngine: 'agy' | 'native'
  before: DisplayCounts
  after: DisplayCounts
  added: string[]
  removed: string[]
  replay: boolean
}

export function adjustableTool(tool: Pick<ExposureTool, 'eligibility'>): boolean {
  return tool.eligibility === 'auto' || tool.eligibility === 'manual'
}

export function displayPreferences(config: ToolExposureConfig | undefined, tools: readonly ExposureTool[]) {
  const entries = config?.mode === 'adaptive' && config.overrides
  if (!entries) return {}
  return Object.fromEntries(tools.filter(t => adjustableTool(t) && Object.hasOwn(entries, t.name))
    .map(t => [t.name, entries[t.name]!])) as NonNullable<ToolExposureConfig['overrides']>
}

export type ExposureEligibility = 'auto' | 'manual' | 'host' | 'required'
export interface ExposureTool {
  name: string
  bytes: number
  state: ExposureState
  eligibility?: ExposureEligibility
  shared?: boolean
  policy?: 'direct' | 'deferred' | 'auto'
  activatedBy?: 'auto' | 'deferred'
}

export function selectDeferredTools(
  candidates: readonly { name: string; bytes: number }[],
  totalBytes: number,
  selectorBytes: number,
): Set<string> {
  const deferred = new Set<string>()
  if (totalBytes <= COORDINATOR_SCHEMA_BUDGET) return deferred
  let saved = 0
  // Stable tie break independent of plugin registration order. Never reorder the visible list.
  for (const tool of [...candidates].sort((a, b) => b.bytes - a.bytes || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    deferred.add(tool.name)
    saved += tool.bytes + 1
    if (totalBytes - saved + selectorBytes <= COORDINATOR_SCHEMA_BUDGET) break
  }
  return deferred
}

/** One deterministic decision for the host and the settings draft preview.
 * Activation is applied last so it cannot evict another declaration. */
export function planExposure(tools: readonly ExposureTool[], selectorBytes: number, config: ToolExposureConfig) {
  const automatic: ExposureTool[] = []
  const forced = new Set<string>()
  let budgeted = 0
  for (const tool of tools) {
    if (!adjustableTool(tool)) continue
    const override = config.overrides?.[tool.name]
    if (override === 'deferred') forced.add(tool.name)
    else if (tool.eligibility === 'auto' && override !== 'direct') {
      // Pinning one oversize tool must not fold every other tool in the registry.
      budgeted += tool.bytes + 1
      automatic.push(tool)
    }
  }
  const hidden = selectDeferredTools(automatic, budgeted, selectorBytes + 1)
  for (const tool of tools) {
    if (tool.activatedBy === 'auto') hidden.delete(tool.name)
    if (tool.activatedBy === 'deferred') forced.delete(tool.name)
  }
  const savings = automatic.reduce((n, t) => n + (hidden.has(t.name) ? t.bytes + 1 : 0), 0)
  if (!forced.size && savings <= selectorBytes + 1) hidden.clear()
  for (const name of forced) hidden.add(name)
  if (config.mode === 'native') hidden.clear()
  const visible = tools.filter(t => !hidden.has(t.name))
  const count = visible.length + Number(hidden.size > 0)
  const visibleBytes = visible.reduce((n, t) => n + t.bytes, 2 + Math.max(0, count - 1))
    + (hidden.size ? selectorBytes : 0)
  return { hidden, visibleBytes, overBudget: budgeted > COORDINATOR_SCHEMA_BUDGET }
}
