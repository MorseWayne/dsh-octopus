import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-system-prompt';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { MIRROR_TOOL_NAME, READ_HISTORY_TOOL_NAME } from '../../core/agy-types.ts';
import { COORDINATOR_PRESET, isCoordinatorTool } from '../../core/coordinator.ts';
import { SENSITIVE_PATH_SEGMENTS, isSensitivePathSegment, type ProtectedRootOptions } from '../sandbox/paths.ts';
import {
  classifyWorkspaceRoot,
  isPhysicalWorkspaceFile,
  isPhysicalWorkspaceSearchPath,
} from '../sandbox/path-policy.ts';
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

const STRICT_NON_HIDDEN_SEG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.*-]*$/;

function segmentMatchesSensitiveName(segment: string): boolean {
  const lower = segment.toLowerCase();
  if (isSensitivePathSegment(lower)) return true;
  if (!lower.includes('*')) return false;
  const escaped = lower.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  const re = new RegExp(`^${escaped}$`);
  for (const sensitive of SENSITIVE_PATH_SEGMENTS) {
    if (!sensitive.startsWith('.') && re.test(sensitive)) return true;
  }
  return false;
}

/**
 * Under broad/coordination roots, host `glob` forces `rg --no-ignore --hidden`.
 * Only allow anchored multi-segment patterns where every segment begins with an explicit
 * non-hidden character (`[A-Za-z0-9_]`), with no `**`, `?`, `[...]`, `{...}`, `!`, or `\`,
 * so `rg --glob` cannot traverse hidden directories or match hidden/sensitive filenames.
 */
function isStrictBroadGlobPattern(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw || raw.trim() !== raw || /[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(raw)) {
    return false;
  }
  if (raw.startsWith('/') || raw.endsWith('/') || !raw.includes('/')) return false;
  if (raw.includes('**') || /[\\[\]{}!?]/.test(raw)) return false;
  const segments = raw.split('/');
  if (segments.length < 2) return false;
  for (const seg of segments) {
    if (!STRICT_NON_HIDDEN_SEG_RE.test(seg) || segmentMatchesSensitiveName(seg)) {
      return false;
    }
  }
  return true;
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
  const protectedOpts = protectedOptsOverride ?? resolveProtectedRootOptions(ctx);
  const wd = ctx.get('workingDirectory');
  if (exec.name === 'bash' || exec.name === 'pwsh') {
    if (!isLiveRoot(ctx, exec.agent)) return 'Octopus coordinator: shell commands require a root session.';
    if (coordinatorShellBlockedByPlanMode(ctx, exec.agent)) return 'Octopus coordinator: shell commands are unavailable in plan mode.';
    const root = wd?.get(exec.agent.session);
    if (!root || wd?.host(exec.agent.session)) {
      return 'Octopus 总控：无法确认本地工作目录，无隔离的宿主 shell 不可用。请通过 local_agent_delegate 指定安全的子项目 cwd 派单。';
    }
    const rootClass = classifyWorkspaceRoot(root, { ...protectedOpts, requirePhysical: false });
    if (rootClass !== 'project') {
      return 'Octopus 总控：当前工作目录包含受保护存储或范围过宽，无隔离的宿主 shell 已禁用。请通过 local_agent_delegate 显式指定安全的子项目 cwd 派单执行命令，或切换到具体项目目录。';
    }
    return;
  }
  if (exec.name === 'glob' || exec.name === 'grep') {
    const args = exec.arguments as Record<string, unknown> | undefined;
    const root = wd?.get(exec.agent.session);
    const invalid = 'Only physical project workspace paths are available for search. Delegate external or broad inspection.';
    if (!root || wd?.host(exec.agent.session)) return invalid;
    const rootClass = classifyWorkspaceRoot(root, { ...protectedOpts, requirePhysical: false });
    const broadInvalid =
      'Octopus 总控：当前工作目录包含受保护目录或范围过宽，禁止无范围递归搜索、搜索受保护目录及其祖先或使用可绕过过滤表达式。请显式指定安全的子目录 path 与明确文件过滤，或通过 local_agent_delegate 指定安全 cwd 派单。';
    const rawPath = args?.path;
    if (rawPath !== undefined && typeof rawPath !== 'string') {
      return rootClass === 'coordination-root' ? broadInvalid : invalid;
    }
    if (!isPhysicalWorkspaceSearchPath(root, rawPath, exec.name, protectedOpts)) {
      return rootClass === 'coordination-root' ? broadInvalid : invalid;
    }
    if (rootClass === 'coordination-root') {
      if (exec.name === 'grep') {
        const isSingleFile = typeof rawPath === 'string' && isPhysicalWorkspaceFile(root, rawPath, protectedOpts);
        // Host `rg` runs without `--hidden`/`--no-ignore` when `include` is omitted, but any positive
        // `--glob=${include}` overrides hidden/gitignore protection (e.g. `*.local` reads `.env.local`).
        if (!isSingleFile && args?.include !== undefined) {
          return 'Octopus 总控：宽根会话下对子目录执行 grep 禁止传入 include（正选过滤会覆盖隐藏文件与 .gitignore 保护）。请省略 include 仅搜索默认非隐藏文件，或直接指定单个已验证普通文件路径，或通过 local_agent_delegate 指定安全 cwd 派单。';
        }
      } else if (!isStrictBroadGlobPattern(args?.pattern)) {
        return 'Octopus 总控：宽根会话下宿主 glob 会扫描隐藏条目，仅允许包含目录斜杠且每段以非隐藏字符开头、无通配跨层/否定/字符类的简单锚定模式（如 src/index*.ts）。请改用无 include 的 grep、明确锚定模式，或通过 local_agent_delegate 指定安全 cwd 派单。';
      }
    }
    return;
  }
  if (exec.name !== 'read' && exec.name !== 'read_image' && exec.name !== 'present') return;
  const args = exec.arguments as { file_path?: unknown; path?: unknown; files?: {path?: unknown}[] };
  const paths = exec.name === 'present'
    ? (Array.isArray(args?.files) ? args.files.map(file => file?.path) : [])
    : [args?.file_path, args?.path].filter(p => p !== undefined);
  const root = wd?.get(exec.agent.session);
  const invalid = 'Only individual project files are available here. Delegate broader inspection.';
  if (!root || wd?.host(exec.agent.session) || !paths?.length) return invalid;
  for (const path of paths) {
    if (typeof path !== 'string' || !isPhysicalWorkspaceFile(root, path, protectedOpts)) return invalid;
  }
}

const COORDINATOR_DENIED_INHERITED_TOOLS = [
  // File writes and edits
  'write', 'edit', 'apply_patch', 'str_replace_editor',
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
