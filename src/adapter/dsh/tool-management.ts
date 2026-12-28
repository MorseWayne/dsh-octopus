import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { projectToolSchema, type ToolDefinition } from '@deepseek-ai/dsh-tools';
import { PROVIDER_ID } from '../../core/agy-types.ts';
import { SHOW_TOOLS_NAME } from '../../core/host-tool-policy.ts';
import { type BridgeDisplay, displayPreferences, type ExposureReport, type ExposureTool } from '../../core/lazy-tool-policy.ts';
import type { ToolExposureConfig } from '../../core/routing-policy.ts';
import type { ToolSchema } from '@deepseek-ai/dsh-llm';
import { coordinatorEntry, coordinatorView, isLiveRoot, sessionMode } from './coordinator-preset.ts';
import { exposureReport, exposureRows } from './coordinator-exposure.ts';
import { exposureHistory, type registerUsage } from './tool-usage.ts';

type Snapshot = { display: BridgeDisplay; signature: string };
export interface BridgeReporter {
  ready: boolean;
  preview(tools: readonly ToolSchema[], overrides?: ToolExposureConfig['overrides']): Snapshot;
  publication(owner: Agent): Snapshot | undefined;
}

function preferences(config: ToolExposureConfig | undefined, rows: ExposureTool[]) {
  return config?.scope === 'coordinators' ? displayPreferences(config, rows) : {};
}

/** Runtime takes its eligibility from the current owner, never the management inventory. */
export function coordinatorPreferences(ctx: Context, owner: Agent) {
  const config = ctx.get('octopusExposureSettings')?.();
  if (!config?.overrides || config.scope !== 'coordinators' || config.mode !== 'adaptive') return {};
  const view = coordinatorView(ctx, owner)?.presentation(owner);
  return view?.reason === 'agy' ? preferences(config, view.rows) : {};
}

/** Only explicit catalog requests may omit the session. An invalid ID cannot
 * fall back to a different owner's definitions. No schemas leave the server. */
export async function managementReport(ctx: Context, engine: BridgeReporter,
  usage: Awaited<ReturnType<typeof registerUsage>> | undefined, id: string, draft?: ToolExposureConfig) {
  const agent = id ? ctx.agents.list().find(a => a.session.id === id) : undefined;
  if (id && (!agent || !isLiveRoot(ctx, agent))) return;
  const mode = agent && sessionMode(ctx, agent);
  if (mode === 'unavailable') return;
  const view = agent && mode === 'coordinator' ? coordinatorView(ctx, agent)?.presentation(agent) : undefined;
  if (mode === 'coordinator' && !view) return;
  const report: ExposureReport = view ? exposureReport(view) : {
    reason: agent ? 'standard' : 'catalog', originalBytes: 0, visibleBytes: 0, tools: [],
  };
  const known = new Map<string, ToolDefinition>();
  const include = (tools: readonly ToolDefinition[]) => {
    for (const t of tools)
      if (t.name !== SHOW_TOOLS_NAME && coordinatorEntry(t.name) && !known.has(t.name)) known.set(t.name, t);
  };
  if (view) {
    include(view.direct);
    include(view.deferred);
  } else if (agent) {
    const entries = ctx.tools.getAll(agent);
    report.tools = exposureRows(entries.filter(t => coordinatorEntry(t.name) && t.name !== SHOW_TOOLS_NAME));
    include(entries);
  }
  const scoped = new Set(report.tools.map(t => t.name));
  // Preview non-executing contexts using the host inventory. Outside those
  // contexts the active session alone determines the preview budget.
  if (!view || view.reason === 'plan') {
    try { include(ctx.tools.getAll()); } catch { /* A restricted root can lack a global view. */ }
    if (!agent) {
      for (const owner of ctx.agents.list()) {
        if (!isLiveRoot(ctx, owner) || sessionMode(ctx, owner) !== 'coordinator') continue;
        const other = coordinatorView(ctx, owner)?.presentation(owner);
        if (!other) continue;
        report.selectorBytes ??= other.selectorBytes;
        include(other.direct);
        include(other.deferred);
      }
    }
  }
  const entries = [...known.values()];
  const rows = exposureRows(entries);
  report.catalog = rows.filter(t => !scoped.has(t.name));
  report.ready = engine.ready;
  const selection = agent?.model?.current?.();
  if (selection?.model) report.model = selection.model;
  if (view && selection) report.engine = selection.provider === PROVIDER_ID ? 'agy' : 'native';
  const saved = ctx.get('octopusExposureSettings')?.();
  const tools = entries.map(t => projectToolSchema(t, false));
  const baseline = engine.preview(tools);
  report.agyDefaultDirect = baseline.display.direct;
  const overrides = preferences(draft ?? saved, rows);
  const plan = Object.keys(overrides).length ? engine.preview(tools, overrides) : baseline;
  report.agy = plan.display;
  if (report.engine === 'agy' && agent) {
    const published = engine.publication(agent);
    if (published) report.published = published.display;
    report.pending = !published || plan.signature !== published.signature ||
      JSON.stringify(published.display.deferred) !== JSON.stringify(plan.display.deferred);
  }
  if (agent && usage && view && !draft) {
    try {
      const state = usage.stateOf(agent.session);
      if (state.current?.engine === 'native') {
        report.lastNative = { time: state.current.time, names: state.current.names };
        if (report.engine === 'native') {
          const declared = new Set(state.current.names);
          report.pending = declared.size !== view.direct.length || view.direct.some(t => !declared.has(t.name));
        }
      }
      const history = await exposureHistory(agent, state, engine.preview, ctx);
      if (history) report.history = history;
    } catch { /* An unavailable history must not lock editing. */ }
    if (!isLiveRoot(ctx, agent) || sessionMode(ctx, agent) !== mode) return;
  }
  return report;
}
