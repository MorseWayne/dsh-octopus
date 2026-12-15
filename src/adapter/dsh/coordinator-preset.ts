import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { MIRROR_TOOL_NAME, READ_HISTORY_TOOL_NAME } from '../../core/agy-types.ts';
import { COORDINATOR_PRESET, isCoordinatorTool } from '../../core/coordinator.ts';
import { hasSensitiveTargetInRoots, isWithinRoots } from '../engines/agy/runtime/permission-manager.ts';

export const name = 'octopus-coordinator-tools';
export const inject = ['agents', 'tools', 'workingDirectory'];

type Presets = {
  composedPreset(ctx: Context): string | undefined;
  presetForSession(session: Agent['session']): string | null;
  serviceFor?(agent: Agent, name: 'planMode'): { get?(agent: Agent): { active: boolean; pending?: boolean } } | undefined;
};

export function sessionMode(ctx: Context, agent: Agent) {
  const presets = ctx.get('agentPresets') as Presets | undefined;
  const mounted = presets?.composedPreset(agent.ctx);
  const recorded = presets?.presetForSession(agent.session) ?? agent.session.header.agentPreset;
  if (mounted !== COORDINATOR_PRESET && recorded !== COORDINATOR_PRESET) return 'standard';
  if (mounted !== COORDINATOR_PRESET || (recorded && recorded !== mounted)) return 'unavailable';
  return 'coordinator';
}

export function isLiveRoot(ctx: Context, agent: Agent): boolean {
  if (ctx.agents.get(agent.id) !== agent || agent.session.header.origin === 'subagent') return false;
  // When available, use the host's live ownership check for resumed children.
  const owner = ctx.get('subagents') as { rootOf(agent: Agent): Agent } | undefined;
  if (!owner) return agent.session.id === agent.id && !agent.session.header.delegationDepth;
  try { return owner.rootOf(agent) === agent; } catch { return false; }
}

function coordinatorPlan(ctx: Context, agent: Agent) {
  const presets = ctx.get('agentPresets') as Presets | undefined;
  return presets?.serviceFor?.(agent, 'planMode')?.get?.(agent);
}

export function coordinatorPlanning(ctx: Context, agent: Agent): boolean {
  const plan = coordinatorPlan(ctx, agent);
  return !plan || plan.active || plan.pending === true;
}

function coordinatorShellBlockedByPlanMode(ctx: Context, agent: Agent): boolean {
  const plan = coordinatorPlan(ctx, agent);
  return plan?.active === true || plan?.pending === true;
}

// Mirror and history are internal DSH adapter plumbing, not reverse MCP grants.
export const coordinatorEntry = (tool: string) => isCoordinatorTool(tool) || tool === MIRROR_TOOL_NAME || tool === READ_HISTORY_TOOL_NAME;

/** A preset-local root also filters late registrations and tools owned by an Agent itself.
 * Neither a global lazy gateway nor an inherited PTC root is used by this preset. */
export class CoordinatorRegistry extends NativeToolRegistry {
  override get(tool: string, scope?: object) {
    return coordinatorEntry(tool) ? super.get(tool, scope) : undefined;
  }
  override getAll(scope?: object) {
    return super.getAll(scope).filter(tool => coordinatorEntry(tool.name));
  }
}

function guard(ctx: Context, exec: ToolExecution) {
  if (!exec.agent || exec.parent || exec.host || !coordinatorEntry(exec.name)) return 'Octopus coordinator: use a local agent for execution.';
  if (exec.name === 'bash' || exec.name === 'pwsh') {
    if (!isLiveRoot(ctx, exec.agent)) return 'Octopus coordinator: shell commands require a root session.';
    if (coordinatorShellBlockedByPlanMode(ctx, exec.agent)) return 'Octopus coordinator: shell commands are unavailable in plan mode.';
  }
  if (exec.name !== 'read' && exec.name !== 'read_image' && exec.name !== 'present') return;
  const args = exec.arguments as { file_path?: unknown; path?: unknown; files?: {path?: unknown}[] };
  const paths = exec.name === 'present' ? (Array.isArray(args?.files) ? args.files.map(file => file?.path) : []) : [args?.file_path ?? args?.path];
  const wd = ctx.workingDirectory;
  const root = wd.get(exec.agent.session);
  const invalid = 'Only individual project files are available here. Delegate broader inspection.';
  if (!root || wd.host(exec.agent.session) || !paths?.length) return invalid;
  for (const path of paths) {
    if (typeof path !== 'string' || !path || path.includes('\0')) return invalid;
    const file = resolve(root, path);
    try {
      const stat = statSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || !isWithinRoots([file], root) || hasSensitiveTargetInRoots([file], root)) return invalid;
    } catch { return invalid; }
  }
}

export function apply(ctx: Context) {
  // Restrict inherited guidance as well as declarations. The root and guard
  // enforce the positive list, even if another plugin registers a new tool.
  ctx.tools.restrict({ deny: ['write', 'edit', 'apply_patch', 'glob', 'grep', 'subagent', 'subagent_fork', 'workflow'] });
  ctx.tools.guard(exec => guard(ctx, exec));
  ctx.tools.setRoot(new CoordinatorRegistry());
}
