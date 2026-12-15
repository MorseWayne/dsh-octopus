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
