import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-system-prompt';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { MIRROR_TOOL_NAME, READ_HISTORY_TOOL_NAME } from '../../core/agy-types.ts';
import { COORDINATOR_PRESET, isCoordinatorTool } from '../../core/coordinator.ts';
import type { ProtectedRootOptions } from '../sandbox/paths.ts';
import { classifyWorkspaceRoot, resolveRealPath } from '../sandbox/path-policy.ts';
import { installCoordinatorPromptGovernance } from './coordinator-prompt-governance.ts';
import { sessionAccess } from './session-access.ts';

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

/** DSH checks tools/pre-execute (including Auto) and any user decision before
 * tool guards. Only the live, matching preset can authorize a shell at HOME. */
function coordinatorShellRefusal(ctx: Context, agent: Agent, opts?: ProtectedRootOptions, workdir?: unknown) {
  const wd = ctx.get('workingDirectory');
  const root = wd?.get(agent.session);
  if (!root || wd?.host(agent.session)) {
    return 'Octopus 总控：无法确认本地工作目录，宿主 Shell 不可用。';
  }
  const options = { ...(opts ?? resolveProtectedRootOptions(ctx)), requirePhysical: false };
  const home = options.hostHome ?? homedir();
  const rootClass = classifyWorkspaceRoot(root, options);
  if (rootClass === 'coordination-root' && root === home) {
    if (sessionAccess(ctx, agent).hostShellRoot !== root) {
      return 'Octopus 总控：当前主目录会话的权限设置不支持宿主 Shell。请切换到具体项目，或通过 local_agent_delegate 指定子项目 cwd。';
    }
  } else if (rootClass !== 'project') {
    return 'Octopus 总控：当前工作目录包含受保护存储或范围过宽，宿主 Shell 已禁用。请切换到具体项目目录。';
  }
  if (typeof workdir === 'string') {
    const target = resolveRealPath(resolve(root, workdir));
    if (!target || (target !== root && classifyWorkspaceRoot(target, options) !== 'project'))
      return 'Octopus 总控：Shell workdir 必须是可访问的项目目录。';
  }
}

// Mirror and history are internal DSH adapter plumbing, not reverse MCP grants.
export const coordinatorEntry = (tool: string) => isCoordinatorTool(tool) || tool === MIRROR_TOOL_NAME || tool === READ_HISTORY_TOOL_NAME;

/** A preset-local root also filters late registrations and tools owned by an Agent itself.
 * Neither a global lazy gateway nor an inherited PTC root is used by this preset. */
export class CoordinatorRegistry extends NativeToolRegistry {
  private readonly ctx: Context;
  constructor(ctx: Context) {
    super();
    this.ctx = ctx;
  }
  override get(tool: string, scope?: object) {
    return coordinatorEntry(tool) ? super.get(tool, scope) : undefined;
  }
  override getAll(scope?: object) {
    const tools = super.getAll(scope).filter(tool => coordinatorEntry(tool.name));
    if (!scope || !('session' in scope)) return tools;
    const agent = scope as Agent;
    const planning = coordinatorShellBlockedByPlanMode(this.ctx, agent);
    const shell = !planning && tools.some(tool => tool.name === 'bash' || tool.name === 'pwsh') &&
      !coordinatorShellRefusal(this.ctx, agent);
    return tools.filter(({ name }) => {
      if (name === 'bash' || name === 'pwsh') return shell;
      if (name === 'edit' || name === 'write' || name === 'apply_patch') return !planning;
      return true;
    });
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
    return coordinatorShellRefusal(ctx, exec.agent, protectedOptsOverride, (exec.arguments as { workdir?: unknown } | undefined)?.workdir);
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
  ctx.tools.setRoot(new CoordinatorRegistry(ctx));
  ctx.inject(['systemPrompt', 'agents', 'tools', 'workingDirectory'], scopedCtx => {
    installCoordinatorPromptGovernance(scopedCtx, { isLiveRoot, sessionMode });
  });
}
