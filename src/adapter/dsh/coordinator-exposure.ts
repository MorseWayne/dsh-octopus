import type { Agent } from '@deepseek-ai/dsh-agent';
import { defineTool, projectToolSchema, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { classifyDshTool } from '../../core/agy-mcp-tool-policy.ts';
import type { ToolExposureConfig } from '../../core/routing-policy.ts';
import { MIRROR_TOOL_NAME, READ_HISTORY_TOOL_NAME, PROVIDER_ID as AGY_PROVIDER_ID } from '../../core/agy-types.ts';
import {
  isKnownDshBuiltinTool, isPresetHostTool, resolvePermittedBridgeToolNames, SHOW_TOOLS_NAME, type BridgeHostCapabilitiesPolicy,
} from '../../core/host-tool-policy.ts';
import {
  DIRECT_MODEL_CORE_EAGER_TOOLS, formatLazyToolSummary, planExposure,
  type ExposureReason, type ExposureReport, type ExposureTool, type ExposureEligibility,
} from '../../core/lazy-tool-policy.ts';

export interface ExposureSettings extends ToolExposureConfig {
  sharing: BridgeHostCapabilitiesPolicy | undefined;
}

export interface ToolPresentation {
  direct: readonly ToolDefinition[];
  deferred: readonly ToolDefinition[];
  reason: ExposureReason;
  rows: ExposureTool[];
  selectorBytes: number;
}

const sizes = new WeakMap<ToolDefinition, number>();
function bytes(tool: ToolDefinition) {
  const cached = sizes.get(tool);
  if (cached !== undefined) return cached;
  const size = Buffer.byteLength(JSON.stringify(projectToolSchema(tool, false)));
  sizes.set(tool, size);
  return size;
}

/** Schema JSON only. Neither token prices nor provider-specific wire overhead. */
export function exposureReport(view: ToolPresentation): ExposureReport {
  const tools = view.rows;
  const punctuation = (count: number) => 2 + Math.max(0, count - 1);
  return {
    reason: view.reason, selectorBytes: view.selectorBytes,
    originalBytes: tools.reduce((sum, tool) => sum + tool.bytes, punctuation(tools.length)),
    visibleBytes: view.direct.reduce((sum, tool) => sum + bytes(tool), punctuation(view.direct.length)),
    tools,
  };
}

const PAGE_SIZE = 12;
const required = new Set([...DIRECT_MODEL_CORE_EAGER_TOOLS, 'pwsh', 'exit_plan_mode',
  READ_HISTORY_TOOL_NAME, MIRROR_TOOL_NAME]);

function eligibility(tool: ToolDefinition, loaders: string[]): ExposureEligibility {
  if (tool.deferLoading || loaders.some(prefix => tool.name.startsWith(prefix))) return 'host';
  if (required.has(tool.name) || tool.guidance || tool.resolveHost || tool.origin ||
      ['constructor', '__proto__', 'prototype'].includes(tool.name)) return 'required';
  // Memory providers and host helpers can derive their instructions from visible tools.
  const group = classifyDshTool(tool.name).id;
  if (group === 'memory_admin' || group === 'memory_core' || isKnownDshBuiltinTool(tool.name)
    || isPresetHostTool(tool.name) || tool.name === 'todo_write') return 'manual';
  return 'auto';
}

export function exposureRows(entries: readonly ToolDefinition[]): ExposureTool[] {
  const loaders = entries.filter(t => t.name.startsWith('mcp__') && t.name.endsWith('__load_tools'))
      .map(t => t.name.slice(0, -'load_tools'.length));
  return entries.map(tool => {
    const kind = eligibility(tool, loaders);
    return { name: tool.name, bytes: bytes(tool), eligibility: kind, state: kind === 'host' ? 'host' : 'direct' };
  });
}

type Activation = { policy: 'auto' | 'deferred'; turn: number | null };

function nativeReason(agent: Agent, settings?: ExposureSettings): ExposureReason | undefined {
  if (!settings) return 'unsupported';
  try {
    const provider = agent.model?.current()?.provider;
    if (!provider) return 'unsupported';
    if (provider === AGY_PROVIDER_ID) return 'agy';
  } catch { return 'unsupported'; }
  return settings.mode === 'native' ? 'native' : undefined;
}

/** Only presentation state lives here. DSH owns all registrations, tool
 * identities, step snapshots and execution. The selector never calls a tool. */
export class CoordinatorExposure {
  private readonly shown = new WeakMap<Agent, WeakMap<ToolDefinition, Activation>>();
  private readonly currentTurn: (agent: Agent) => number | null;
  readonly selector: ToolDefinition;

  constructor(view: (agent: Agent) => ToolPresentation, currentTurn: (agent: Agent) => number | null) {
    this.currentTurn = currentTurn;
    this.selector = defineTool({
      name: SHOW_TOOLS_NAME,
      description: 'Find additional tools (including plugins and MCP) by keyword or list them by page. Pass exact names to show their original schemas on the next step. Then call those tools directly.',
      parameters: {
        query: { type: 'string', description: 'Search tool names and descriptions.' },
        offset: { type: 'integer', description: 'Non-negative nextOffset from the previous page.' },
        names: { type: 'array', items: { type: 'string' }, description: 'Up to 12 exact names to show.' },
      },
      output: { schema: { type: 'json' }, render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (args, exec) => {
        const agent = exec.agent;
        if (!agent || exec.toolStep?.agent !== agent || !exec.toolStep.declares(this.selector))
          throw new Error('Tool discovery requires the current coordinator step.');
        if ((args.names?.length ?? 0) > PAGE_SIZE || (args.offset ?? 0) < 0 || !Number.isSafeInteger(args.offset ?? 0))
          throw new Error('Expected at most 12 names and a non-negative integer offset.');
        const { deferred, rows } = view(agent);
        const names = new Set(args.names ?? []);
        if (names.size) {
          const turn = currentTurn(agent);
          const seen = this.shown.get(agent) ?? new WeakMap<ToolDefinition, Activation>();
          const show = deferred.filter(tool => {
            if (!names.has(tool.name)) return false;
            const policy = rows.find(r => r.name === tool.name)?.policy ?? 'auto';
            if (policy === 'direct' || (policy === 'deferred' && turn === null)) return false;
            seen.set(tool, { policy, turn });
            return true;
          });
          this.shown.set(agent, seen);
          return { availableNextStep: show.map(tool => tool.name), unavailableOrDirect: names.size - show.length };
        }
        const query = args.query?.trim().toLowerCase() ?? '';
        const matches = deferred.filter(tool => !query || tool.name.toLowerCase().includes(query)
          || tool.description.toLowerCase().includes(query));
        const start = args.offset ?? 0;
        const page = matches.slice(start, start + PAGE_SIZE);
        return { tools: page.map(formatLazyToolSummary), matched: matches.length,
          ...(start + page.length < matches.length && { nextOffset: start + page.length }) };
      },
    });
  }

  /** Avoid sorting all schemas on every lookup of a core tool or a memory provider's helpers. */
  alwaysDirect(agent: Agent, tool: ToolDefinition, settings?: ExposureSettings): boolean {
    if (tool.name === SHOW_TOOLS_NAME) return false;
    if (nativeReason(agent, settings)) return true;
    const kind = eligibility(tool, []);
    return kind === 'required' || kind === 'host' ||
      (kind === 'manual' && settings?.overrides?.[tool.name] !== 'deferred');
  }

  present(agent: Agent, tools: readonly ToolDefinition[], settings: ExposureSettings | undefined,
    fallback?: ExposureReason): ToolPresentation {
    const entries = tools.filter(tool => tool.name !== SHOW_TOOLS_NAME);
    const reason = fallback ?? nativeReason(agent, settings);
    const shared = resolvePermittedBridgeToolNames(entries.map(t => t.name), settings?.sharing, false);
    const turn = this.currentTurn(agent);
    const shown = this.shown.get(agent);
    const rows = exposureRows(entries);
    for (const [index, tool] of entries.entries()) {
      const row = rows[index]!;
      const name = tool.name;
      const policy = settings?.overrides && Object.hasOwn(settings.overrides, name) ? settings.overrides[name]! : 'auto';
      const activation = shown?.get(tool);
      if (activation && (activation.policy !== policy || reason === 'native'
        || (activation.policy === 'deferred' && activation.turn !== turn))) shown?.delete(tool);
      const activated = shown?.get(tool);
      if (activated) row.activatedBy = activated.policy;
      if (shared.has(name)) row.shared = true;
      row.policy = policy;
    }
    const selectorBytes = bytes(this.selector);
    const base = { direct: entries, deferred: [], rows, selectorBytes };
    if (reason || !settings) return { ...base, reason: reason ?? 'unsupported' };
    const { hidden, overBudget } = planExposure(rows, selectorBytes, settings);
    for (const row of rows) {
      if (hidden.has(row.name)) row.state = 'deferred';
      else if (row.activatedBy) row.state = 'activated';
    }
    if (!hidden.size) return { ...base, reason: overBudget ? 'protected' : 'within-budget' };
    return { rows, selectorBytes, reason: 'adaptive',
      direct: [...entries.filter(t => !hidden.has(t.name)), this.selector],
      deferred: entries.filter(t => hidden.has(t.name)) };
  }
}
