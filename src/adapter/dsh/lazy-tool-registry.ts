import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError, ToolCallId, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-system-prompt'
import {
  defineTool,
  projectToolSchema,
  type ToolDefinition,
  type ToolExecutionInput,
  type ToolExecutionToken,
  type ToolRegistry,
} from '@deepseek-ai/dsh-tools'
import { ToolEntries, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import { PROVIDER_ID as AGY_PROVIDER_ID } from '../../core/agy-types.ts'
import { sessionMode } from './coordinator-preset.ts'
import {
  buildDirectLazyCatalog,
  compileDirectLazyPolicy,
  DSH_CALL_TOOL_NAME,
  DSH_DISCOVER_TOOLS_NAME,
  formatLazyToolSummary,
  resolveDirectToolExposure,
  type CompiledDirectLazyPolicy,
  type DirectLazyToolsConfig,
} from '../../core/lazy-tool-policy.ts'

export const name = 'octopus-lazy-tools'
export const inject = ['tools']

export const Config = z.object({
  eager: z.array(z.string()).default([]).description('Additional DSH tool names kept directly visible (eager).'),
  lazy: z.array(z.string()).default([]).description('DSH tool names folded behind dsh_discover_tools / dsh_call_tool.'),
  off: z.array(z.string()).default([]).description('DSH tool names hidden completely from direct DSH models.'),
  passthroughProviders: z.array(z.string()).default([AGY_PROVIDER_ID]).description('Model providers whose own bridge handles lazy tool disclosure (prevents double-wrapping).'),
})

export interface LazyToolRegistryOptions extends DirectLazyToolsConfig {
  readonly passthroughProviders?: readonly string[] | undefined
}

const CATALOG_SECTION_NAME = 'octopus:lazy-tools'
const FALLBACK_CATALOG_ORDER = 10_198

function isAgentScope(scope: ScopeKey | undefined): scope is Agent {
  return scope !== undefined && typeof scope === 'object' && scope !== null && 'model' in scope
}

function activeProviderForScope(scope: ScopeKey | undefined): string | undefined {
  if (!isAgentScope(scope)) return undefined
  try {
    return scope.model?.current()?.provider
  } catch {
    return undefined
  }
}

function contentToErrorMessage(content: readonly ContentBlock[], fallback: string): string {
  const texts = content
    .filter((block): block is Extract<ContentBlock, { type: 'text' }> => block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0)
    .map(block => block.text.trim())
  return texts.length > 0 ? texts.join('\n') : fallback
}

/**
 * Legacy standalone root for profiles that explicitly opted into it. New
 * coordinator sessions keep the host root and use native step declarations.
 * This registry keeps only high-frequency core tools directly declared to
 * direct DSH models (GPT / Codex / DeepSeek / Claude) and folds all remaining tools behind
 * stable `dsh_discover_tools` + `dsh_call_tool` gateway entries.
 *
 * Key invariants:
 * - Folds non-core schemas while respecting explicit eager, lazy and off choices.
 * - Executes folded tools via DSH's `ToolExecutionPipeline`, preserving pre-execute hooks,
 *   user approval prompts, sandbox guards, post-execute hooks, abort signals, and deferred context.
 * - Transparently passes through all underlying tools for unscoped lookups and for providers in
 *   `passthroughProviders` (default: `antigravity-acp`, whose `ReverseMcpBridge` already provides
 *   single-layer progressive disclosure + AGY native tool replacement).
 */
export class LazyToolRegistry implements ToolRegistry {
  private readonly entries = new ToolEntries('octopus lazy tool registry')
  private readonly pipeline: ToolExecutionPipeline
  private readonly policy: CompiledDirectLazyPolicy
  private readonly passthroughProviders: ReadonlySet<string>
  private readonly projectedContent = new WeakMap<ToolExecutionToken, ContentBlock[]>()
  private readonly discoverTool: ToolDefinition
  private readonly callTool: ToolDefinition

  constructor(ctx: Context, options?: LazyToolRegistryOptions) {
    this.policy = compileDirectLazyPolicy(options)
    this.passthroughProviders = new Set(options?.passthroughProviders ?? [AGY_PROVIDER_ID])
    this.pipeline = new ToolExecutionPipeline(ctx, {
      get: (toolName, scope) => {
        if (toolName === DSH_DISCOVER_TOOLS_NAME || toolName === DSH_CALL_TOOL_NAME) return undefined
        if (resolveDirectToolExposure(toolName, this.policy) === 'off') return undefined
        return this.entries.get(toolName, scope)
      },
    })
    this.discoverTool = this.createDiscoverTool()
    this.callTool = this.createCallTool()
  }

  register(tool: ToolDefinition): () => void {
    return this.entries.register(tool)
  }

  include(registry: Pick<ToolRegistry, 'get' | 'getAll'>): () => void {
    return this.entries.include(registry)
  }

  /** Inspect all underlying registered tools without lazy folding. */
  getAllUnderlying(scope?: ScopeKey): readonly ToolDefinition[] {
    return this.entries.getAll(scope)
  }

  workerTools(agent: Agent) {
    return this.entries.getAll(agent).filter(tool => resolveDirectToolExposure(tool.name, this.policy) !== 'off')
  }

  /** Inspect one underlying registered tool without lazy folding. */
  getUnderlying(toolName: string, scope?: ScopeKey): ToolDefinition | undefined {
    return this.entries.get(toolName, scope)
  }

  isPassthrough(scope?: ScopeKey, providerOverride?: string): boolean {
    if (scope === undefined) return true
    const provider = providerOverride ?? activeProviderForScope(scope)
    return provider !== undefined && this.passthroughProviders.has(provider)
  }

  private partition(scope?: ScopeKey): { eager: ToolDefinition[]; lazy: ToolDefinition[] } {
    const eager: ToolDefinition[] = []
    const lazy: ToolDefinition[] = []
    for (const def of this.entries.getAll(scope)) {
      const mode = resolveDirectToolExposure(def.name, this.policy)
      if (mode === 'eager') eager.push(def)
      else if (mode === 'lazy') lazy.push(def)
    }
    return { eager, lazy }
  }

  /** Build the compact lazy-tool catalog for system prompt injection; empty when passthrough or no lazy tools. */
  renderLazyCatalog(scope?: ScopeKey, providerOverride?: string): string {
    if (this.isPassthrough(scope, providerOverride)) return ''
    const { lazy } = this.partition(scope)
    return buildDirectLazyCatalog(lazy)
  }

  private hasLazyTools(scope?: ScopeKey): boolean {
    for (const def of this.entries.getAll(scope)) {
      if (resolveDirectToolExposure(def.name, this.policy) === 'lazy') return true
    }
    return false
  }

  get(toolName: string, scope?: ScopeKey): ToolDefinition | undefined {
    if (this.isPassthrough(scope)) {
      return this.entries.get(toolName, scope)
    }
    if (toolName === DSH_DISCOVER_TOOLS_NAME) {
      return this.hasLazyTools(scope) ? this.discoverTool : undefined
    }
    if (toolName === DSH_CALL_TOOL_NAME) {
      return this.hasLazyTools(scope) ? this.callTool : undefined
    }
    if (resolveDirectToolExposure(toolName, this.policy) !== 'eager') {
      return undefined
    }
    return this.entries.get(toolName, scope)
  }

  getAll(scope?: ScopeKey): readonly ToolDefinition[] {
    if (this.isPassthrough(scope)) {
      return this.entries.getAll(scope)
    }
    const { eager, lazy } = this.partition(scope)
    if (lazy.length === 0) return eager
    return [...eager, this.discoverTool, this.callTool]
  }

  private createDiscoverTool(): ToolDefinition {
    return defineTool({
      name: DSH_DISCOVER_TOOLS_NAME,
      description: 'Inspect descriptions and JSON schemas for on-demand DSH tools before calling them via dsh_call_tool.',
      parameters: {
        names: { type: 'array', items: { type: 'string' }, description: 'Exact tool names to inspect.' },
        query: { type: 'string', description: 'Optional keyword filter across names and descriptions.' },
        includeSchemas: { type: 'boolean', description: 'Include full schemas for query matches (up to 10).' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      isConcurrencySafe: () => true,
      execute: async (args, exec) => {
        const { eager, lazy } = this.partition(exec.agent)
        const lazyByName = new Map(lazy.map(t => [t.name, t]))
        const eagerNames = new Set(eager.map(t => t.name))
        const requestedNames = Array.isArray(args.names)
          ? [...new Set(args.names.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim()))]
          : []

        if (requestedNames.length > 0) {
          const tools: Array<Record<string, unknown>> = []
          const alreadyDirect: string[] = []
          const notFound: string[] = []
          for (const requested of requestedNames) {
            const def = lazyByName.get(requested)
            if (def) {
              const projected = projectToolSchema(def, true)
              tools.push({
                name: projected.name,
                description: projected.description,
                parameters: projected.parameters,
              })
            } else if (eagerNames.has(requested)) {
              alreadyDirect.push(requested)
            } else {
              notFound.push(requested)
            }
          }
          return JSON.parse(JSON.stringify({
            tools,
            ...(alreadyDirect.length > 0 ? { alreadyDirect } : {}),
            ...(notFound.length > 0 ? { notFound } : {}),
          }))
        }

        const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : ''
        const matched = q
          ? lazy.filter(t => {
              const s = formatLazyToolSummary(t)
              return t.name.toLowerCase().includes(q)
                || t.description.toLowerCase().includes(q)
                || s.group.toLowerCase().includes(q)
            })
          : lazy

        if (args.includeSchemas === true) {
          const slice = matched.slice(0, 10)
          return JSON.parse(JSON.stringify({
            totalMatched: matched.length,
            tools: slice.map(t => {
              const projected = projectToolSchema(t, true)
              return { name: projected.name, description: projected.description, parameters: projected.parameters }
            }),
            ...(matched.length > slice.length ? { truncated: matched.length - slice.length } : {}),
          }))
        }

        return JSON.parse(JSON.stringify({
          total: matched.length,
          tools: matched.map(formatLazyToolSummary),
        }))
      },
    })
  }

  private createCallTool(): ToolDefinition {
    return defineTool({
      name: DSH_CALL_TOOL_NAME,
      description: 'Invoke an on-demand DSH tool by exact name and JSON arguments. Call dsh_discover_tools first if you need its schema.',
      parameters: {
        name: { type: 'string', required: true, description: 'Exact DSH tool name.' },
        arguments: { type: 'object', additionalProperties: true, description: 'JSON arguments for the tool.' },
      },
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
      },
      projectContent: (exec) => this.projectedContent.get(exec.token),
      isConcurrencySafe: (args: Record<string, unknown>, exec?: { agent?: ScopeKey }) => {
        const targetName = typeof args?.name === 'string' ? args.name.trim() : ''
        if (!targetName || targetName === DSH_DISCOVER_TOOLS_NAME || targetName === DSH_CALL_TOOL_NAME) return false
        if (resolveDirectToolExposure(targetName, this.policy) === 'off') return false
        const targetDef = this.entries.get(targetName, exec?.agent)
        if (!targetDef || typeof targetDef.isConcurrencySafe !== 'function') return false
        const targetArgs = args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
          ? args.arguments
          : {}
        return Boolean(targetDef.isConcurrencySafe(targetArgs))
      },
      execute: async (args, exec) => {
        const targetName = typeof args.name === 'string' ? args.name.trim() : ''
        if (!targetName || targetName === DSH_DISCOVER_TOOLS_NAME || targetName === DSH_CALL_TOOL_NAME) {
          throw new HarnessError(`Invalid target tool name "${targetName}".`, 'INVALID_TOOL_NAME')
        }
        const exposure = resolveDirectToolExposure(targetName, this.policy)
        if (exposure === 'off') {
          throw new HarnessError(`Tool "${targetName}" is disabled in this scope.`, 'UNKNOWN_TOOL')
        }
        const targetDef = this.entries.get(targetName, exec.agent)
        if (!targetDef) {
          throw new HarnessError(`Tool "${targetName}" is not available in this scope.`, 'UNKNOWN_TOOL')
        }
        const targetArgs = args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
          ? args.arguments
          : {}
        const innerCallId = ToolCallId(`${exec.callId}:${targetName}:${randomUUID().slice(0, 8)}`)
        const input: ToolExecutionInput = {
          name: targetName,
          callId: innerCallId,
          arguments: targetArgs,
          signal: exec.signal,
          ...(exec.agent ? { agent: exec.agent } : {}),
          parent: { token: exec.token, host: exec.host },
        }
        const prepared = await this.pipeline.prepare(input)
        const settled = prepared.kind === 'dispatch'
          ? { ...(await this.pipeline.dispatch(prepared.exec)), exec: prepared.exec }
          : prepared
        const result = await this.pipeline.complete(settled.exec, settled)

        for (const msg of result.additionalContexts ?? []) {
          exec.deferContext(msg)
        }
        if (result.isError) {
          const code = result.error?.info?.code ?? 'LAZY_TOOL_ERROR'
          throw new HarnessError(
            contentToErrorMessage(result.content, `Tool "${targetName}" failed.`),
            code,
          )
        }
        if (result.concludesTurn) {
          exec.concludeTurn()
        }
        this.projectedContent.set(exec.token, [...result.content])
        return { ok: true, tool: targetName }
      },
    })
  }
}

export function apply(ctx: Context, config: Partial<LazyToolRegistryOptions> = {}): void {
  const registry = new LazyToolRegistry(ctx, config)
  ctx.tools.setRoot(registry)
  ctx.inject(['systemPrompt'], (child) => {
    let order = FALLBACK_CATALOG_ORDER
    try {
      const suffixOrder = child.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX')
      if (Number.isFinite(suffixOrder)) order = suffixOrder - 2
    } catch { /* Older hosts may omit getSectionOrder. */ }
    child.effect(() => child.systemPrompt.section({
      name: CATALOG_SECTION_NAME,
      order,
      interpolate: false,
      text: ({ agent, modelSelection }) => agent && sessionMode(child, agent) !== 'standard' ? ''
        : registry.renderLazyCatalog(agent, modelSelection?.provider),
    }), 'octopus.lazyToolsCatalog')
  })
}

export default { name, inject, Config, apply }
