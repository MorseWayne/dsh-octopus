import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-system-prompt';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { MIRROR_TOOL_NAME, READ_HISTORY_TOOL_NAME } from '../../core/agy-types.ts';
import { COORDINATOR_PRESET, isCoordinatorTool } from '../../core/coordinator.ts';
import type { ProtectedRootOptions } from '../sandbox/paths.ts';
import { classifyWorkspaceRoot } from '../sandbox/path-policy.ts';
import { installCoordinatorPromptGovernance } from './coordinator-prompt-governance.ts';

export type ProtectedRootsProvider = () => ProtectedRootOptions;

declare module '@deepseek-ai/cordis' {
  interface Context {
    octopusProtectedRoots: ProtectedRootsProvider;
  }
}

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

function resolveProtectedRootOptions(ctx: Context): ProtectedRootOptions | undefined {
  const provider = ctx.get('octopusProtectedRoots') as ProtectedRootsProvider | undefined;
  return typeof provider === 'function' ? provider() : undefined;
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

export function guardCoordinatorTool(ctx: Context, exec: ToolExecution, protectedOptsOverride?: ProtectedRootOptions) {
  if (!exec.agent || exec.parent || exec.host || !coordinatorEntry(exec.name)) return 'Octopus coordinator: use a local agent for execution.';
  if (exec.name === 'write' || exec.name === 'edit' || exec.name === 'apply_patch') {
    if (!isLiveRoot(ctx, exec.agent)) return 'Octopus coordinator: file edits require a root session.';
    if (coordinatorShellBlockedByPlanMode(ctx, exec.agent)) return 'Octopus coordinator: file edits are unavailable in plan mode.';
  }
  if (exec.name === 'bash' || exec.name === 'pwsh') {
    if (!isLiveRoot(ctx, exec.agent)) return 'Octopus coordinator: shell commands require a root session.';
    if (coordinatorShellBlockedByPlanMode(ctx, exec.agent)) return 'Octopus coordinator: shell commands are unavailable in plan mode.';
    const wd = ctx.get('workingDirectory');
    const root = wd?.get(exec.agent.session);
    if (!root || wd?.host(exec.agent.session)) {
      return 'Octopus 总控：无法确认本地工作目录，无隔离的宿主 shell 不可用。请通过 local_agent_delegate 指定安全的子项目 cwd 派单。';
    }
    const protectedOpts = protectedOptsOverride ?? resolveProtectedRootOptions(ctx);
    const rootClass = classifyWorkspaceRoot(root, { ...protectedOpts, requirePhysical: false });
    if (rootClass !== 'project') {
      return 'Octopus 总控：当前工作目录包含受保护存储或范围过宽，无隔离的宿主 shell 已禁用。请通过 local_agent_delegate 显式指定安全的子项目 cwd 派单执行命令，或切换到具体项目目录。';
    }
  }
}

const COORDINATOR_DENIED_INHERITED_TOOLS = [
  // Legacy editor alias not part of standard DSH file tools
  'str_replace_editor',
  // Native subagents, subagent control, workflows, and ralph
  'subagent', 'subagent_fork', 'list_subagent_models',
  'list_agents', 'wait_agent', 'send_message', 'interrupt_agent',
  'workflow', 'ralph',
  // Background jobs
  'job_output', 'job_list', 'job_kill',
  // Interactive PTY terminals and user terminal panel
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',
  'user_terminal_list', 'user_terminal_read',
  // Computer use
  'cua', 'cua_run_code',
  // Session query and control
  'session_search', 'session_event_search', 'session_trace', 'session_event_trace', 'session_event_read',
  'session_send_message',
  // Schedules, shared agent teams, worktree tools, exec hosts, MCP resources, and cordis inspect
  'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
  'enter_worktree', 'exit_worktree', 'list_host', 'cordis_inspect', 'load_workspace_dependencies',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
] as const;

export function apply(ctx: Context) {
  // Restrict inherited guidance as well as declarations. The root and guard
  // enforce the positive list, even if another plugin registers a new tool.
  ctx.tools.restrict({ deny: COORDINATOR_DENIED_INHERITED_TOOLS });
  ctx.tools.guard(exec => guardCoordinatorTool(ctx, exec));
  ctx.tools.setRoot(new CoordinatorRegistry());
  ctx.inject(['systemPrompt', 'agents', 'tools', 'workingDirectory'], scopedCtx => {
    installCoordinatorPromptGovernance(scopedCtx, { isLiveRoot, sessionMode });
  });
}
