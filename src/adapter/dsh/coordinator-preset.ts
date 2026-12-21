import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-system-prompt';
import type { ToolDefinition, ToolExecution, ToolStep } from '@deepseek-ai/dsh-tools';
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { MIRROR_TOOL_NAME, PROVIDER_ID as AGY_PROVIDER_ID, READ_HISTORY_TOOL_NAME } from '../../core/agy-types.ts';
import { COORDINATOR_DENIED_INHERITED_TOOLS, COORDINATOR_PERSONA, COORDINATOR_PRESET, isCoordinatorPlanningTool, isCoordinatorTool } from '../../core/coordinator.ts';
import type { ProtectedRootOptions } from '../sandbox/paths.ts';
import { classifyWorkspaceRoot, resolveRealPath } from '../sandbox/path-policy.ts';
import { installCoordinatorPromptGovernance } from './coordinator-prompt-governance.ts';
import { DSH_CALL_TOOL_NAME, DSH_DISCOVER_TOOLS_NAME } from '../../core/lazy-tool-policy.ts';
import { isKnownDshBuiltinTool, isPresetHostTool, resolvePermittedBridgeToolNames, SHOW_TOOLS_NAME } from '../../core/host-tool-policy.ts';
import { CoordinatorExposure, type ExposureSettings, type ToolPresentation } from './coordinator-exposure.ts';
import { sessionAccess } from './session-access.ts';

export type ProtectedRootsProvider = () => ProtectedRootOptions;

declare module '@deepseek-ai/cordis' {
  interface Context {
    octopusProtectedRoots: ProtectedRootsProvider;
    octopusExposureSettings: () => ExposureSettings;
  }
}

export const name = 'octopus-coordinator-tools';
export const inject = ['agents', 'tools', 'workingDirectory'];

type Presets = {
  composedPreset(ctx: Context): string | undefined;
  presetForSession(session: Agent['session']): string | null;
  serviceFor?(agent: Agent, name: 'planMode'): { get?(agent: Agent): { active: boolean; pending?: boolean } } | undefined;
};
type Subagents = { rootOf(agent: Agent): Agent };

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
  const owner = ctx.get('subagents') as Subagents | undefined;
  if (!owner) return agent.session.id === agent.id && !agent.session.header.delegationDepth;
  try { return owner.rootOf(agent) === agent; } catch { return false; }
}

/** The creating agent can already have left. DSH tracks the resident child
 * and its exact live tree owner independently of the recorded parent ID. */
export function coordinatorChildRoot(ctx: Context, agent: Agent): Agent | undefined {
  if (agent.session.header.origin !== 'subagent' || agent.session.id !== agent.id
    || ctx.agents.get(agent.id) !== agent || sessionMode(ctx, agent) !== 'coordinator') return;
  const owner = ctx.get('subagents') as Subagents | undefined;
  try {
    const root = owner?.rootOf(agent);
    if (root && root !== agent && root.id === root.session.id && isLiveRoot(ctx, root)
      && sessionMode(ctx, root) === 'coordinator' && coordinatorView(ctx, agent)) return root;
  } catch { /* Unowned or disposed child. */ }
}

function coordinatorPlan(ctx: Context, agent: Agent) {
  const presets = ctx.get('agentPresets') as Presets | undefined;
  return presets?.serviceFor?.(agent, 'planMode')?.get?.(agent);
}

export function coordinatorPlanning(ctx: Context, agent: Agent): boolean {
  const plan = coordinatorPlan(ctx, agent);
  return !plan || plan.active || plan.pending === true;
}

function coordinatorPlanActive(ctx: Context, agent: Agent): boolean {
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

const isShell = (name: string) => name === 'bash' || name === 'pwsh';
const isEdit = (name: string) => name === 'write' || name === 'edit' || name === 'apply_patch';
const rootTools = new Set(['read', 'glob', 'grep', 'ask_user_question', 'exit_plan_mode', 'todo_write']);

// rc.4's public registry returns the filtered definitions, but cannot distinguish
// an unrestricted inherited tool from one explicitly granted to this child.
// Read only the exact child layer. A missing layer grants no tools.
type ChildToolLayer = {
  restrictions: { values(): Iterable<{ allow?: ReadonlySet<string>; deny?: ReadonlySet<string> }> };
  admits(name: string): boolean;
  candidate(name: string, scope: Agent): unknown;
};

function childToolAllowed(tool: ToolDefinition, planning: boolean): boolean {
  const seen = new Set<ToolDefinition>();
  for (let entry: ToolDefinition | undefined = tool; entry; entry = entry.origin) {
    // Native delegation has a configurable name but shares this guidance.
    const { name, guidance } = entry;
    if (seen.has(entry) || guidance?.section === 'tool:subagent' || guidance?.order === 'TOOL_SUBAGENT'
      || !isCoordinatorTool(name) || name.startsWith('local_agent_') || rootTools.has(name)
      || isKnownDshBuiltinTool(name) || isPresetHostTool(name) || isShell(name) || isEdit(name)
      || (planning && !isCoordinatorPlanningTool(name))) return false;
    seen.add(entry);
  }
  return true;
}

// Provider plumbing and the local selector never enter the AGY reverse bridge.
export const coordinatorEntry = (tool: string) => isCoordinatorTool(tool) || tool === SHOW_TOOLS_NAME || tool === MIRROR_TOOL_NAME || tool === READ_HISTORY_TOOL_NAME;

/** Scoped view over DSH's selected root. setHosts supplies the live root for
 * each viewer, including deployment allow filters and later replacements. */
export class CoordinatorRegistry extends NativeToolRegistry {
  private readonly ctx: Context;
  private readonly bindings = new WeakMap<ToolStep, ReadonlySet<ToolDefinition>>();
  readonly exposure = new CoordinatorExposure(agent => this.presentation(agent),
    agent => this.ctx.agents.turnBoundaryOf?.(agent.session).openTurnStartSeq ?? null);

  constructor(ctx: Context) {
    super();
    this.ctx = ctx;
  }

  private childTools(agent: Agent, name?: string): readonly ToolDefinition[] {
    const root = coordinatorChildRoot(this.ctx, agent);
    if (!root || agent.model.current()?.provider === AGY_PROVIDER_ID) return [];
    const planning = coordinatorPlanActive(this.ctx, agent) || coordinatorPlanActive(this.ctx, root);
    try {
      const tools = this.ctx.tools as unknown as { layers: { peek(scope: Agent): ChildToolLayer | undefined } };
      const layer = tools.layers.peek(agent);
      if (!layer || typeof layer.candidate !== 'function' || typeof layer.admits !== 'function') return [];
      const filters = [...layer.restrictions.values()];
      if (filters.some(({ allow, deny }) => (allow !== undefined && !(allow instanceof Set))
        || (deny !== undefined && !(deny instanceof Set)) || (!allow && !deny))) return [];
      const allowed = (tool: ToolDefinition) => {
        if (!childToolAllowed(tool, planning)) return false;
        // DSH restrictions mask inherited entries only. The selected host
        // registry must still offer the exact child-owned definition.
        const own = layer.candidate(tool.name, agent);
        if (own !== undefined) return own === tool;
        return filters.some(({ allow }) => allow?.has(tool.name)) && layer.admits(tool.name) === true;
      };
      if (name === undefined) return super.getAll(agent).filter(allowed);
      const tool = super.get(name, agent);
      return tool && allowed(tool) ? [tool] : [];
    } catch {
      // Incompatible rc.4 internals must not strand a turn during ToolStep.capture.
      return [];
    }
  }

  override get(tool: string, scope?: object) {
    if (!coordinatorEntry(tool)) return undefined;
    const agent = scope && 'session' in scope ? scope as Agent : undefined;
    if (agent && !isLiveRoot(this.ctx, agent)) return this.childTools(agent, tool)[0];
    const def = super.get(tool, scope);
    if (!def) return undefined;
    if (!agent) return tool === SHOW_TOOLS_NAME ? undefined : def;
    // Already-declared shell/edit calls must reach their specific guard denials.
    if (!isShell(tool) && !isEdit(tool) && !isCoordinatorPlanningTool(tool) && coordinatorPlanActive(this.ctx, agent))
      return undefined;
    if (this.exposure.alwaysDirect(agent, def, this.ctx.get('octopusExposureSettings')?.())) return def;
    return this.presentation(agent).direct.includes(def) ? def : undefined;
  }

  /** Like DSH's PTC bindings, pin exact identities while assembling this step,
   * never lazily when the task starts. Only the real delegate can use the grant. */
  bindWorkers(agent: Agent, step: ToolStep) {
    if (step.agent !== agent || this.bindings.has(step)) return;
    const delegate = super.get('local_agent_delegate', agent);
    if (!delegate || !step.declares(delegate)) return;
    const view = this.presentation(agent);
    const eligible = [...view.direct.filter(t => step.declares(t)),
      ...(step.declares(this.exposure.selector) ? view.deferred : [])];
    const policy = this.ctx.get('octopusExposureSettings')?.().sharing;
    const granted = resolvePermittedBridgeToolNames(eligible.map(t => t.name), policy, false);
    this.bindings.set(step, new Set(eligible.filter(t => granted.has(t.name))));
  }

  /** This view never includes the global settings catalog or any denied registration. */
  workerTools(agent: Agent, step?: ToolStep): readonly ToolDefinition[] {
    if (!isLiveRoot(this.ctx, agent) || sessionMode(this.ctx, agent) !== 'coordinator'
      || coordinatorView(this.ctx, agent) !== this || (step && step.agent !== agent)) return [];
    const entries = super.getAll(agent);
    const pinned = step && this.bindings.get(step);
    const planning = coordinatorPlanActive(this.ctx, agent);
    return entries.filter(t => isCoordinatorTool(t.name) && (!planning || isCoordinatorPlanningTool(t.name))
      && (!step || (pinned ? pinned.has(t) : step.declares(t))));
  }

  override getAll(scope?: object) {
    if (scope && 'session' in scope) return this.presentation(scope as Agent).direct;
    return super.getAll(scope).filter(t => t.name !== SHOW_TOOLS_NAME && coordinatorEntry(t.name));
  }

  presentation(agent: Agent): ToolPresentation {
    if (!isLiveRoot(this.ctx, agent)) {
      return { direct: this.childTools(agent),
        deferred: [], rows: [], selectorBytes: 0, reason: 'unsupported' };
    }
    const entries = super.getAll(agent);
    const planning = coordinatorPlanActive(this.ctx, agent);
    const tools = entries.filter(({ name }) => coordinatorEntry(name) && (!planning || isCoordinatorPlanningTool(name))
      && (!isShell(name) || !coordinatorShellRefusal(this.ctx, agent)));
    const legacy = entries.some(t => t.name === DSH_CALL_TOOL_NAME || t.name === DSH_DISCOVER_TOOLS_NAME);
    const selector = this.exposure.selector;
    const compatible = tools.includes(selector) && super.get(SHOW_TOOLS_NAME, agent) === selector;
    return this.exposure.present(agent, tools, this.ctx.get('octopusExposureSettings')?.(),
      planning ? 'plan' : legacy ? 'legacy' : compatible ? undefined : 'unsupported');
  }
}

export function guardCoordinatorTool(ctx: Context, exec: ToolExecution, protectedOptsOverride?: ProtectedRootOptions) {
  if (!exec.agent || exec.parent || exec.host || !coordinatorEntry(exec.name)) return 'Octopus coordinator: use a local agent for execution.';
  if (exec.agent.session.header.origin === 'subagent') {
    // Policy and approval can yield. Recheck ownership, restrictions and
    // definition identity against the live host view before dispatch.
    if (exec.definition && coordinatorView(ctx, exec.agent)?.get(exec.name, exec.agent) === exec.definition
      && (!exec.toolStep || (exec.toolStep.agent === exec.agent && exec.toolStep.declares(exec.definition)))) return;
    return 'Octopus coordinator: tool unavailable to this child session.';
  }
  if (!isLiveRoot(ctx, exec.agent)) return 'Octopus coordinator: tools require a root session.';
  if (ctx.get('agentPresets') && sessionMode(ctx, exec.agent) !== 'coordinator')
    return 'Octopus coordinator: session mode changed.';
  if (!isCoordinatorPlanningTool(exec.name) && coordinatorPlanActive(ctx, exec.agent)) {
    if (isEdit(exec.name)) return 'Octopus coordinator: file edits are unavailable in plan mode.';
    if (isShell(exec.name)) return 'Octopus coordinator: shell commands are unavailable in plan mode.';
    return 'Octopus coordinator: tool unavailable in plan mode.';
  }
  if (isShell(exec.name))
    return coordinatorShellRefusal(ctx, exec.agent, protectedOptsOverride, (exec.arguments as { workdir?: unknown } | undefined)?.workdir);
}

// A scoped host view must never silently shadow a deployment's execution-host
// registry. DSH currently exposes the selected registries only on ToolsService.
export function coordinatorView(ctx: Context, agent: Agent): CoordinatorRegistry | undefined {
  const tools = ctx.tools as unknown as {
    selectRoot(scope?: object): object;
    selectBaseRoot(scope?: object): object;
  };
  try {
    const view = tools.selectRoot(agent);
    return view instanceof CoordinatorRegistry && tools.selectRoot() === tools.selectBaseRoot() ? view : undefined;
  } catch {
    return undefined;
  }
}

export function apply(ctx: Context) {
  // Restrict inherited guidance as well as declarations.
  ctx.tools.restrict({ deny: COORDINATOR_DENIED_INHERITED_TOOLS });
  const view = new CoordinatorRegistry(ctx);
  ctx.tools.register(view.exposure.selector);
  ctx.tools.guard(exec => exec.agent && (coordinatorView(ctx, exec.agent) !== view
    || (exec.name === SHOW_TOOLS_NAME && exec.definition !== view.exposure.selector))
    ? 'Octopus coordinator: incompatible host registry. Check the active preset and execution host.'
    : guardCoordinatorTool(ctx, exec));
  ctx.tools.setHosts(view);
  ctx.inject(['systemPrompt', 'agents', 'tools', 'workingDirectory'], scopedCtx => {
    scopedCtx.systemPrompt.section({
      name: 'deployment:persona-prefix',
      order: scopedCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
      text: ({ agent, scope }) => agent && scope === agent && isLiveRoot(ctx, agent)
        && sessionMode(ctx, agent) === 'coordinator' ? COORDINATOR_PERSONA : '',
    });
    scopedCtx.systemPrompt.section({
      name: 'deployment:persona-suffix',
      order: scopedCtx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX'),
      text: '',
    });
    scopedCtx.systemPrompt.tools(({ agent, scope, toolStep }) => {
      if (agent && scope === agent && toolStep && isLiveRoot(ctx, agent)
        && sessionMode(ctx, agent) === 'coordinator' && coordinatorView(ctx, agent) === view)
        view.bindWorkers(agent, toolStep);
      return { schemas: [] };
    });
    installCoordinatorPromptGovernance(scopedCtx, { isLiveRoot, coordinatorChildRoot, sessionMode });
  });
}
