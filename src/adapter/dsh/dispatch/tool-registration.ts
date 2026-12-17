import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { defineTool, type ToolDefinition, type ToolStep } from '@deepseek-ai/dsh-tools';
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { resolveActiveRegistry } from '../../../core/active-registry.ts';
import { DELEGATED_APPROVAL_POLICIES, isDelegatedApprovalPolicy, type DelegatedApprovalPolicy } from '../../../core/agent-adapter.ts';
import { validateDelegateArgs } from '../../../core/delegation.ts';
import { PreparationRefused } from '../../../core/dispatch-receipt.ts';
import { effectiveHostCapabilitiesConfig } from '../../../core/host-tool-policy.ts';
import { isLocalAgentRunLive, type LocalAgentImageAttachment, type LocalAgentRunSnapshot } from '../../../core/local-agent-runs.ts';
import {
  effectiveLocalAgentsConfig,
  executorInputRefusal,
  formatLocalAgentLabel,
  isLocalAgentId,
  localAgentEnabled,
  type LocalAgentId,
} from '../../../core/local-agents.ts';
import { operationParameters, turnInputRequirements } from '../../../core/local-task-capabilities.ts';
import { openCodeMessage } from '../../../core/opencode.ts';
import type { RouteDecision } from '../../../core/route-decision.ts';
import { routingConfigFingerprint, type RoutingConfig } from '../../../core/routing-policy.ts';
import { workloads } from '../../../core/reviewed-routing.ts';
import { DEFAULT_EFFORT_PROFILE } from '../../../core/scenario-routing.ts';
import type { AgentAdapterRegistry } from '../../agents/registry.ts';
import { coordinatorResultPage, coordinatorWorktreeActions, pageItems } from '../coordinator-delivery.ts';
import { coordinatorPlanning } from '../coordinator-preset.ts';
import { delegationInput } from '../delegation-input.ts';
import type { LocalAgentDiscovery } from '../local-agent-discovery.ts';
import { loadImagePathsAsAttachments, parseExplicitReadPaths, resolveWorkingDirectory } from '../local-agent-inputs.ts';
import {
  presentLocalAgentDelegateCall,
  presentLocalAgentDelegateResult,
  presentLocalAgentStatusCall,
  presentLocalAgentStatusResult,
} from '../local-agent-presenters.ts';
import type { LocalAgentResumeOptions } from '../local-agent-run-routes.ts';
import type { LocalAgentRunTracker } from '../local-agent-tracker.ts';
import { resultPage, type CompletedLocalTurn, type LocalAgentTurnDriver } from '../local-agent-turn-driver.ts';
import { LOCAL_WAIT_MS, MAX_WAIT_TURNS, localTurnProgress, waitForLocalTurns } from '../local-agent-wait.ts';
import type { LocalAgentWorktreeMaintenance } from '../local-agent-worktree-maintenance.ts';
import type { HostToolCoverage } from '../reviewed-coverage.ts';
import { captureTurnSkill, type SkillRequest } from '../turn-skill.ts';

export const LOCAL_AGENT_DELEGATE_TOOL = 'local_agent_delegate';
export const LOCAL_AGENT_STATUS_TOOL = 'local_agent_status';
export const LOCAL_AGENT_RESULT_TOOL = 'local_agent_result';
export const LOCAL_AGENT_WAIT_TOOL = 'local_agent_wait';
export const LOCAL_AGENT_CANCEL_TOOL = 'local_agent_cancel';
export const LOCAL_AGENT_WORKTREE_TOOL = 'local_agent_worktree';

// Preserve definition identity for step capture, MCP authorization and replay.
// Do not resolve the host ToolsService recursively from an included registry.
export class LocalToolRegistry extends AgentToolRegistry {
  readonly coordinators = new WeakSet<object>();
  readonly variants = new Map<string, ToolDefinition>();

  override get(name: string, scope?: object) {
    const def = super.get(name, scope);
    return def && scope && this.coordinators.has(scope) ? this.variants.get(name) ?? def : def;
  }
  override getAll(scope?: object) {
    const tools = super.getAll(scope);
    return scope && this.coordinators.has(scope) ? tools.map(t => this.variants.get(t.name) ?? t) : tools;
  }
}

export interface ToolRegistrationHost {
  readonly ctx: Context;
  readonly registry: LocalToolRegistry;
  readonly adapterRegistry: AgentAdapterRegistry;
  readonly discovery: LocalAgentDiscovery;
  readonly tracker: LocalAgentRunTracker;
  readonly driver: LocalAgentTurnDriver;
  readonly maintenance: LocalAgentWorktreeMaintenance;
  readonly coverage: HostToolCoverage | undefined;
  readonly stateDir: string | undefined;
  readonly lifetime: AbortController;
  readonly waitOwners: WeakMap<Agent, AbortController>;
  readonly uiRootHandles: Set<{ dispose(): Promise<void> }>;
  config(): RoutingConfig;
  root(agent: Agent): boolean;
  coordinator(owner?: Agent): boolean;
  waitBinding?(owner: Agent, callId: string): { signal: AbortSignal; hasPendingSibling(): boolean } | undefined;
  stopMaintenanceTimers(): void;
  refreshVisibility(reason: 'startup' | 'config' | 'registration'): void;
  matchesAccount(run: LocalAgentRunSnapshot, requested: string | undefined): boolean;
  reviewWorktrees(
    owner: Agent,
    action: string,
    members: { runId: string; turn: number; snapshot?: string }[],
    options?: { path?: string; offset?: number },
  ): Promise<Record<string, unknown>>;
  startResumedTurn(
    runId: string,
    owner: Agent | undefined,
    prompt: string,
    options?: LocalAgentResumeOptions,
    delivery?: {
      callId?: string;
      notify?: boolean;
      foreground?: AbortSignal;
      originatingStep?: ToolStep;
      skill?: SkillRequest;
    },
  ): Promise<
    | { ok: true; turn: number; snapshot: LocalAgentRunSnapshot; evidence: unknown; done: Promise<CompletedLocalTurn> }
    | { ok: false; status: number; error: string }
  >;
  startPreparedTurn(
    source: Exclude<RouteDecision['source'], 'handoff'>,
    args: Record<string, unknown> & {
      category: string;
      prompt: string;
      description: string;
      readPaths?: string[];
      images?: LocalAgentImageAttachment[];
      agent?: LocalAgentId;
      approvalPolicy?: DelegatedApprovalPolicy;
      accountId?: string;
    },
    caller: Agent | undefined,
    callId: string | undefined,
    runInBackground: boolean,
    signal: AbortSignal,
    originatingStep?: ToolStep,
    skill?: SkillRequest,
  ): Promise<Record<string, unknown>>;
}

export function installLocalAgentTools(host: ToolRegistrationHost): void {
  host.stopMaintenanceTimers();
  // DSH logs the whole model response before dispatch, even with a serial
  // scheduler. A tool body alone cannot see its not-yet-started siblings.
  const soloWait = new WeakMap<Agent['session'], string>();
  host.ctx.on?.('session/event', (session, event) => {
    if (event.type === 'assistant/message') {
      const calls = event.data.message.content.filter(block => block.type === 'tool-call');
      if (calls.length === 1 && calls[0]!.name === LOCAL_AGENT_WAIT_TOOL) soloWait.set(session, calls[0]!.id);
      else soloWait.delete(session);
    } else if (event.type === 'step/end' || event.type === 'turn/end') soloWait.delete(session);
  });
  host.maintenance.startMaintenanceTimers();

  host.ctx.effect(() => async () => {
    host.stopMaintenanceTimers();
    host.lifetime.abort();
    host.discovery.invalidate();
    await host.driver.dispose();
    await host.maintenance.awaitAllWorktreeWrites();
    await Promise.all([...host.uiRootHandles].map(handle => handle.dispose()));
    host.uiRootHandles.clear();
  }, 'octopus.localAgentsLifetime');

  const jsonOutput = {
    schema: { type: 'json' } as const,
    render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
  };

  const turnKey = {
    run_id: { type: 'string', required: true, description: 'Local run ID from the delegation receipt.' },
    turn: { type: 'integer', required: true, description: 'Exact positive turn number from that receipt.' },
  } as const;

  const ownedTurn = (agent: Agent | undefined, id: string, turn: number) => {
    if (!agent || !host.root(agent)) throw new PreparationRefused('A live root assistant is required');
    if (!Number.isSafeInteger(turn) || turn < 1) throw new PreparationRefused('Expected a positive turn number');
    const run = host.tracker.get(id, false);
    if (!run || run.sessionId !== String(agent.id)) throw new PreparationRefused('Local agent run not found in this session');
    return run;
  };

  host.registry.register(defineTool({
    name: LOCAL_AGENT_RESULT_TOOL,
    description: 'Read one retained local agent turn or its current status. Reading does not consume it.',
    parameters: { ...turnKey, offset: { type: 'integer', description: 'Pass nextOffset from the previous page for a long answer.' } },
    output: jsonOutput, isConcurrencySafe: () => true,
    execute: async ({ run_id, turn, offset }, exec) => {
      const run = ownedTurn(exec.agent, run_id, turn);
      const result = host.tracker.turnResult(run_id, turn);
      if (result) return host.coordinator(exec.agent) || result.agentMerge
        ? coordinatorResultPage(result, offset ?? 0) : resultPage(result, offset ?? 0);
      if (run.turns === turn && isLocalAgentRunLive(run.phase)) {
        return { runId: run_id, turn, status: run.phase, progress: localTurnProgress(run), ...(run.evidence && { evidence: run.evidence }) };
      }
      throw new PreparationRefused('No retained result for that turn (unknown, legacy, or expired)');
    },
  }));

  host.registry.register(defineTool({
    name: LOCAL_AGENT_WAIT_TOOL,
    description: `Call alone in a step after independent work is exhausted. Wait up to ${LOCAL_WAIT_MS / 1000}s for any selected background turn. User input or notices interrupt. Use notifications or local_agent_result for evidence. Timeout is inconclusive. Never poll or wait for user confirmation.`,
    parameters: {
      turns: { type: 'array', required: true, description: `1–${MAX_WAIT_TURNS} distinct current background turns from this session's receipts.`,
        items: { type: 'object', additionalProperties: false, properties: turnKey } },
    },
    output: jsonOutput, isConcurrencySafe: () => true,
    execute: async ({ turns }, exec) => {
      const owner = exec.agent;
      if (!owner || !host.root(owner) || !host.coordinator(owner) || owner.session.id !== owner.id)
        throw new PreparationRefused('A live Octopus coordinator is required.');
      const separate = { status: 'not_waiting', message: 'Finish other calls first. Use one local_agent_wait alone in a model step with all selected turns.' };
      if (exec.callId !== undefined && soloWait.get(owner.session) !== exec.callId) return separate;
      const controller = host.waitOwners.get(owner) ?? new AbortController();
      host.waitOwners.set(owner, controller);
      const signal = AbortSignal.any([exec.signal, host.lifetime.signal, controller.signal]);
      const bridge = exec.callId ? host.waitBinding?.(owner, exec.callId) : undefined;
      const result = await waitForLocalTurns(owner, host.tracker, turns, signal, bridge?.signal);
      signal.throwIfAborted();
      if (!host.root(owner) || !host.coordinator(owner)) throw new PreparationRefused('Coordinator is no longer available.');
      if (result.status === 'interrupted') return { ...separate, message: 'Wait interrupted. No task was stopped. ' + separate.message };
      if ('queued' in result && result.queued) {
        // Ending the turn retires the recording. Let normal continuation
        // deliver outstanding MCP calls before DSH claims the queued input.
        if (bridge?.hasPendingSibling()) return { ...result, message: 'Input queued. Finish pending calls, then yield.' };
        exec.concludeTurn?.();
      }
      return result;
    },
  }));

  host.registry.register(defineTool({
    name: LOCAL_AGENT_CANCEL_TOOL,
    description: 'Stop a specific local agent turn in this session without affecting a later follow-up.',
    parameters: turnKey, output: jsonOutput, isConcurrencySafe: () => true,
    execute: async ({ run_id, turn }, exec) => {
      const run = ownedTurn(exec.agent, run_id, turn);
      if (run.turns !== turn) throw new PreparationRefused('Not the current turn; no turn was stopped');
      return { runId: run_id, turn, status: host.tracker.cancel(run_id, 'Stopped by the owning agent', turn) };
    },
  }));

  const worktreeTool = (coordinator: boolean) => defineTool({
    name: LOCAL_AGENT_WORKTREE_TOOL,
    description: 'Read-only review. Use inspect with one {runId,turn} member, then pass its snapshot for paged diff and file_diff. The user merges in the workbench.',
    parameters: {
      members: { type: 'array', items: { type: 'object', additionalProperties: false, properties: {
        runId: { type: 'string', required: true }, turn: { type: 'integer', required: true }, snapshot: { type: 'string' },
      } } },
      action: { type: 'string', required: true, enum: [...coordinatorWorktreeActions] },
      path: { type: 'string', description: 'Literal changed path for file_diff.' },
      offset: { type: 'integer', description: 'Use nextOffset for subsequent pages.' },
    },
    output: jsonOutput,
    isConcurrencySafe: () => true,
    execute: async ({ action, members, path, offset }, exec) => {
      if (!exec.agent || coordinator !== host.coordinator(exec.agent)) throw new PreparationRefused('Session mode changed.');
      const result = await host.reviewWorktrees(exec.agent, action, members ?? [],
        { ...(path !== undefined && { path }), ...(offset !== undefined && { offset }) });
      return JSON.parse(JSON.stringify({ ok: true, action, ...result }));
    },
  });
  host.registry.register(worktreeTool(false));
  host.registry.variants.set(LOCAL_AGENT_WORKTREE_TOOL, worktreeTool(true));

  const statusTool = (coordinator = false) => defineTool({
    name: LOCAL_AGENT_STATUS_TOOL,
    description: 'Inspect local CLI agents, routing preferences, models, write policy and accounts.',
    parameters: {
      refresh: { type: 'boolean', description: 'Bypass cache and re-probe.' },
      ...(coordinator && { offset: { type: 'integer' as const, description: 'Continue the model catalog using nextOffset.' } }),
    },
    output: jsonOutput,
    isConcurrencySafe: () => true,
    presentCall: presentLocalAgentStatusCall,
    presentResult: presentLocalAgentStatusResult,
    execute: async (args, exec) => {
      const agent = exec.agent;
      if (!agent || !host.root(agent)) {
        throw new PreparationRefused('Local agent status requires the live root assistant');
      }
      const routing = host.config();
      const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
      const signal = AbortSignal.any([exec.signal, host.lifetime.signal]);
      const agents = await host.discovery.probeAll(localCfg, {
        includeNativeLogin: true,
        forceRefresh: args.refresh === true,
        signal,
      });
      const { writePolicy } = localCfg;
      if (host.coordinator(agent)) {
        const catalog = agents.flatMap(a => a.models.map(m => ({ agent: a.id, model: m.id, efforts: m.efforts })));
        return JSON.parse(JSON.stringify({ mode: 'coordinator', allowWrite: false,
          writePolicy: coordinatorPlanning(host.ctx, agent) || writePolicy === 'read-only' ? 'read-only' : 'worktree',
          agents: agents.map(({ id, enabled, available, code, quota }) => ({
            id, enabled, available, code,
            ...(quota?.status === 'exhausted' ? { quotaState: 'exhausted' as const } : {}),
          })),
          ...pageItems(catalog, args.offset ?? 0) }));
      }
      return JSON.parse(JSON.stringify({
        writePolicy,
        allowWrite: writePolicy === 'workspace-write',
        timeoutSeconds: localCfg.timeoutSeconds,
        effortProfile: routing.effortProfile ?? DEFAULT_EFFORT_PROFILE,
        exceptions: localCfg.exceptions,
        agents: agents.map(s => ({
          id: s.id,
          label: s.label,
          enabled: s.enabled,
          available: s.available,
          ...(s.version ? { version: s.version } : {}),
          ...(s.signedIn !== undefined ? { signedIn: s.signedIn } : {}),
          ...(s.defaultServiceTier ? { defaultServiceTier: s.defaultServiceTier } : {}),
          ...(localCfg.agents[s.id]?.fastMode !== undefined ? { fastMode: localCfg.agents[s.id]!.fastMode } : {}),
          ...(s.autoParticipate !== undefined && { autoParticipate: s.autoParticipate }),
          ...(s.unavailableReason && { unavailableReason: s.unavailableReason }),
          ...(s.code && { code: s.code }),
          ...(s.declared && { declared: s.declared }),
          ...(s.verifiedMcpBridge && { verifiedMcpBridge: s.verifiedMcpBridge }),
          manifest: s.manifest ?? host.adapterRegistry.get(s.id).manifest,
          ...(s.accounts ? { accounts: s.accounts.map(({ modelCapabilities: _mc, modelEfforts: _me, ...a }) => ({ ...a,
            quotaState: s.manifest?.quotaGranularity === 'none' ? 'unknown' : a.quotaState ?? a.quota?.status ?? 'unknown' })) } : {}),
          quotaState: s.manifest?.quotaGranularity === 'none'
            ? (s.quota?.status === 'exhausted' ? 'exhausted' : 'unknown')
            : s.quota?.status ?? 'unknown',
          ...((s.manifest?.quotaGranularity !== 'none' || s.quota?.status === 'exhausted') && s.quota ? { quota: s.quota } : {}),
          ...(s.coInstallConflict ? { coInstallConflict: s.coInstallConflict } : {}),
          ...(s.error ? { error: s.error } : {}),
          models: s.models.map(m => ({
            id: m.id,
            label: m.label,
            efforts: m.efforts,
            ...(m.openCode && { openCode: m.openCode }),
            ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
            ...(s.id === 'opencode' && m.imageInput !== undefined && { imageInput: m.imageInput }),
            ...(m.serviceTiers ? { serviceTiers: m.serviceTiers } : {}),
            ...(m.quotaGroup ? { quotaGroup: m.quotaGroup } : {}),
          })),
        })),
      }));
    },
  });
  host.registry.register(statusTool());
  host.registry.variants.set(LOCAL_AGENT_STATUS_TOOL, statusTool(true));

  const delegateTool = (coordinator = false) => defineTool({
    name: LOCAL_AGENT_DELEGATE_TOOL,
    description: 'Delegate an independent task to a local CLI agent (supports parallel calls in one turn with isolated worktrees) or continue via resume_run_id. Omit unused options; runs in background by default.',
    parameters: {
      category: { type: 'string', required: true, description: 'Active task category ID.' },
      prompt: { type: 'string', required: true, description: 'Goal, scope, checks (or follow-up on resume).' },
      description: { type: 'string', required: true, description: 'Short UI title in user language (<=200 chars).' },
      workload: { type: 'string', enum: [...workloads] },
      difficulty: { type: 'string', enum: ['light', 'standard', 'heavy'] },
      depth: { type: 'string', enum: ['routine', 'complex'] },
      constraints: { type: 'object', additionalProperties: false,
        description: coordinator
          ? 'Only capabilities essential to this task. Request shell only for actual commands.'
          : 'Required capabilities. For read-only OpenCode request directory listing or literal search here; require shell only for actual commands.',
        properties: {
          writeMode: { type: 'string', enum: coordinator ? ['read-only', 'worktree'] as const : ['read-only', 'worktree', 'workspace-write'] as const },
          ...(!coordinator && {
            requireFreeOpenCode: { type: 'boolean' },
            requireAutomaticNativeOpenCode: { type: 'boolean' },
          } as const),
          requiresWorktree: { type: 'boolean' }, requiresResume: { type: 'boolean' }, requiresStrictReadOnly: { type: 'boolean' },
          ...operationParameters,
          requiresImage: { type: 'boolean' }, requiresMcpBridge: { type: 'boolean' },
        },
      },
      ...(!coordinator && {
        approval_policy: { type: 'string', enum: [...DELEGATED_APPROVAL_POLICIES], description: 'AGY approval policy.' },
        account_id: { type: 'string' },
        accountId: { type: 'string', description: 'Pin advertised account.' },
        // The Host checks enums before execute. The empty sentinel never enters the adapter registry.
        agent: { type: 'string', enum: [...host.adapterRegistry.ids(), ''], description: 'Pin executor; omit for auto routing.' },
        model: { type: 'string', description: 'One-time model override.' },
        sharedContext: { type: 'boolean', description: 'Approved OpenCode read-only DSH context & MCP.' },
        skillName: { type: 'string', description: 'Named DSH skill for OpenCode.' },
        effort: { type: 'string', description: 'Effort override.' },
        fast: { type: 'boolean', description: 'Codex Fast Mode.' },
        editPaths: { type: 'array', items: { type: 'string' }, description: 'OpenCode proposal file paths.' },
        fork_run_id: { type: 'string' },
      } as const),
      cwd: { type: 'string', description: 'Working directory override.' },
      read_paths: { type: 'array', items: { type: 'string' }, description: 'Extra read-only paths.' },
      image_paths: { type: 'array', items: { type: 'string' }, description: 'Local image paths (max 5).' },
      worktree: { type: 'boolean', description: 'Force isolated worktree (true) or read-only (false).' },
      require_task_report: { type: 'boolean', description: 'Require task report.' },
      resume_run_id: { type: 'string', description: 'RunId to continue.' },
      run_in_background: { type: 'boolean', description: coordinator ? 'Background by default.' : 'Background by default (false for sharedContext).' },
    },
    output: jsonOutput,
    isConcurrencySafe: () => true,
    presentCall: presentLocalAgentDelegateCall,
    presentResult: presentLocalAgentDelegateResult,
    execute: async (raw, exec) => {
      const caller = exec.agent;
      if (!caller || !host.root(caller)) {
        throw new PreparationRefused('Local agent delegation requires the live root assistant');
      }
      if (coordinator !== host.coordinator(caller)) throw new PreparationRefused('Session mode changed. Refresh the available tools.');
      if (coordinator && raw.resume_run_id !== undefined && !raw.resume_run_id.trim())
        throw new PreparationRefused('Provide the original run ID to resume.');
      exec.signal.throwIfAborted();
      host.lifetime.signal.throwIfAborted();

      if (['taskId', 'requestedTarget', 'minContextTokens', 'readPaths', 'imagePaths', 'requireTaskReport'].some(key => Object.hasOwn(raw, key)))
        throw new PreparationRefused('Unsupported delegation fields. Use the local_agent_delegate schema.');
      const args = delegationInput(raw);
      const routing = host.config();
      const registry = resolveActiveRegistry(routing);
      const categoryId = typeof args.category === 'string' ? args.category.trim() : '';
      const prompt = typeof args.prompt === 'string' ? args.prompt : '';
      const description = typeof args.description === 'string' ? args.description : '';
      validateDelegateArgs({ category: categoryId, prompt, description });

      const cat = registry.byId.get(categoryId);
      if (!cat) {
        const activeIds = registry.entries.map(e => e.id).join(', ');
        throw new PreparationRefused(`Inactive or unknown task category "${categoryId}". Active categories: ${activeIds}.`);
      }

      if (args.agent !== undefined && (!isLocalAgentId(args.agent) || !host.adapterRegistry.ids().includes(args.agent))) {
        throw new PreparationRefused(`Unknown local agent "${String(args.agent)}". Expected: ${host.adapterRegistry.ids().join(', ')}.`);
      }
      if (args.accountId !== undefined && args.account_id !== undefined && args.accountId !== args.account_id)
        throw new PreparationRefused('Conflicting account IDs. Use either accountId or account_id.');
      const accountId = args.accountId ?? args.account_id;
      const camelApproval = (args as Record<string, unknown>).approvalPolicy;
      if (camelApproval !== undefined && args.approval_policy !== undefined && camelApproval !== args.approval_policy)
        throw new PreparationRefused('Conflicting approval policies.');
      const requestedApproval = args.approval_policy === undefined ? camelApproval : args.approval_policy;
      if (requestedApproval !== undefined && !isDelegatedApprovalPolicy(requestedApproval))
        throw new PreparationRefused('Invalid delegated approval policy.');
      if (requestedApproval && args.agent && args.agent !== 'agy')
        throw new PreparationRefused('approval_policy requires the AGY executor. Omit approval_policy for other agents.');
      const requestedAgent = args.agent;
      const requestedModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined;
      const requestedEffort = typeof args.effort === 'string' && args.effort.trim() ? args.effort.trim() : undefined;
      const explicitFast = typeof args.fast === 'boolean' ? args.fast : undefined;
      const resumeRunId = typeof args.resume_run_id === 'string' && args.resume_run_id.trim()
        ? args.resume_run_id.trim()
        : undefined;
      if (requestedAgent === 'opencode' && args.resume_run_id !== undefined && !resumeRunId)
        throw new PreparationRefused(openCodeMessage('opencode_session_missing'));
      // A named OpenCode call can use the same MCP requirement as other
      // executors. The scoped context still needs the original step and consent.
      if (args.sharedContext !== undefined)
        throw new PreparationRefused('[opencode_denied] sharedContext is retired; use constraints.requiresMcpBridge instead.');
      const runInBackground = args.run_in_background ?? true;
      const originatingStep = (args.constraints?.requiresMcpBridge || args.skillName !== undefined) && exec.toolStep?.agent === caller && typeof exec.token === 'symbol' &&
        exec.definition && exec.definition === host.registry.get(LOCAL_AGENT_DELEGATE_TOOL, caller) &&
        exec.toolStep.declares(exec.definition) ? exec.toolStep : undefined;
      const rawReadPaths = args.read_paths;
      const rawImagePaths = args.image_paths;
      const boundAgent = requestedAgent ?? (resumeRunId && host.tracker.get(resumeRunId, false)?.agent);
      if (boundAgent === 'opencode' && ('imagePaths' in args || 'images' in args || 'openCodeImage' in args))
        throw new PreparationRefused(openCodeMessage('opencode_image_scope'));
      if (args.skillName !== undefined && (boundAgent !== 'opencode' || !originatingStep))
        throw new PreparationRefused('skillName requires explicit OpenCode or a bound OpenCode resume from the original tool step.');
      if (boundAgent && (rawReadPaths?.length || rawImagePaths?.length)) {
        const refusal = executorInputRefusal(boundAgent, host.adapterRegistry.manifest(boundAgent), turnInputRequirements(rawImagePaths, rawReadPaths));
        if (refusal) throw new PreparationRefused(refusal);
      }

      const callId = exec.callId ? String(exec.callId) : randomUUID();
      const admitted = host.tracker.admittedCall(String(caller.id), callId);
      if (admitted) {
        const prior = host.tracker.turnResult(admitted.runId, admitted.turn);
        const current = host.tracker.get(admitted.runId, false);
        if (prior && !runInBackground) {
          if (prior.status !== 'completed') throw new Error(JSON.stringify(prior));
          return coordinator || prior.agentMerge
            ? coordinatorResultPage(prior, 0) : resultPage(prior, 0);
        }
        const status = prior?.status ?? (current?.turns === admitted.turn && isLocalAgentRunLive(current.phase)
          ? current.phase : 'result_unavailable');
        return { ...admitted, status, replayed: true,
          ...(prior?.receipt ? { receipt: prior.receipt } : {}), readWith: { tool: LOCAL_AGENT_RESULT_TOOL, run_id: admitted.runId, turn: admitted.turn } };
      }

      if (args.editPaths !== undefined) {
        throw new PreparationRefused('Single-file editPaths proposals are retired. Use worktree: true for OpenCode edits.');
      }

      const captureSkill = () => {
        if (args.skillName === undefined) return;
        const saved = effectiveHostCapabilitiesConfig(effectiveLocalAgentsConfig(routing.localAgents).hostCapabilities);
        if (!saved.enabled || !saved.skills)
          throw new PreparationRefused('[opencode_skill] DSH skill unavailable: sharing is off. In Shared tools, check global sharing and DSH skills, then save. No skill sent.');
        const fingerprint = routingConfigFingerprint(routing);
        return captureTurnSkill(host.ctx, host.coverage, exec, args.skillName, host.lifetime.signal, () => {
          const current = host.config();
          const local = effectiveLocalAgentsConfig(current.localAgents);
          const policy = effectiveHostCapabilitiesConfig(local.hostCapabilities);
          return host.root(caller) && localAgentEnabled(local, 'opencode') && policy.enabled === true &&
            policy.skills === true && routingConfigFingerprint(current) === fingerprint;
        });
      };

      // Fast path: continue an existing local agent session via resume_run_id.
      if (resumeRunId) {
        const existing = host.tracker.get(resumeRunId, false);
        if (!existing || existing.sessionId !== String(caller.id)) {
          throw new PreparationRefused(requestedAgent === 'opencode' ? openCodeMessage('opencode_session_missing')
            : `Cannot resume local agent run "${resumeRunId}": run not found.`);
        }
        if (!host.matchesAccount(existing, accountId))
          throw new PreparationRefused(existing.agent === 'opencode' ? openCodeMessage('opencode_session_mismatch')
            : 'Cannot switch account on an in-place resume; use handoff instead');
        if (requestedAgent && requestedAgent !== existing.agent) {
          throw new PreparationRefused('Resume must use the original agent and account.');
        }
        if (args.worktree !== undefined && args.worktree !== !!existing.worktree)
          throw new PreparationRefused('Cannot change the original worktree binding.');
        if (args.cwd !== undefined) {
          const cwd = resolve(resolveWorkingDirectory(host.ctx, caller), args.cwd);
          if (cwd !== existing.cwd && cwd !== existing.worktree?.repoRoot)
            throw new PreparationRefused(existing.agent === 'opencode' ? openCodeMessage('opencode_workspace') : 'Resume requires the original workspace.');
        }
        const resumeBaseCwd = existing.cwd ?? resolveWorkingDirectory(host.ctx, caller);
        const resumeReadPaths = parseExplicitReadPaths(rawReadPaths, resumeBaseCwd, host.stateDir);
        const resumeImages = loadImagePathsAsAttachments(rawImagePaths, resumeBaseCwd, 0, host.stateDir);
        const resumeOpts: LocalAgentResumeOptions = {
          ...(resumeImages.length ? { images: resumeImages } : {}),
          ...(resumeReadPaths.length ? { readPaths: resumeReadPaths } : {}),
          ...(args.require_task_report ? { requireTaskReport: true } : {}),
          ...(requestedApproval ? { approvalPolicy: requestedApproval } : {}),
          ...(accountId ? { accountId } : {}),
          ...(args.constraints ? { constraints: args.constraints } : {}),
          ...(requestedModel ? { model: requestedModel } : {}),
          ...(requestedEffort ? { effort: requestedEffort } : {}),
          ...(explicitFast !== undefined ? { fast: explicitFast } : {}),
        };
        const skill = captureSkill();
        const pending = host.startResumedTurn(resumeRunId, caller, prompt, resumeOpts, {
          ...(skill && { skill }),
          ...(originatingStep && { originatingStep }), callId, notify: runInBackground, ...(runInBackground ? {} : { foreground: exec.signal }),
        });
        const started = await (skill ? pending.catch(error => { skill.dispose(); throw error; }) : pending);
        if (!started.ok) {
          skill?.dispose();
          throw new PreparationRefused(existing.agent === 'opencode' ? started.error : `Cannot resume local agent run "${resumeRunId}": ${started.error}`);
        }
        const { turn: resumeTurn, snapshot, done } = started;
        const bgReceipt = (detached = false) => JSON.parse(JSON.stringify({
          status: 'background', ...(detached ? { detached: true } : {}), resumed: true, turn: resumeTurn, runId: resumeRunId, evidence: started.evidence,
          category: existing.category, description, readOnly: snapshot.readOnly,
          ...(snapshot.worktree ? { worktree: { path: snapshot.worktree.path, branch: snapshot.worktree.branch, status: snapshot.worktree.status } } : {}),
          ...(existing.accountId ? { accountId: existing.accountId } : {}),
          ...(existing.routeSummary ? { routeSummary: existing.routeSummary } : {}),
          ...(existing.agent ? { agent: existing.agent, agentLabel: formatLocalAgentLabel(existing.agent, existing.agentLabel) } : {}),
        }));
        if (!runInBackground) return await host.driver.waitOrDetach(resumeRunId, done, () => bgReceipt(true));
        return bgReceipt();
      }

      const freshBaseCwd = resolve(resolveWorkingDirectory(host.ctx, caller), typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '.');
      const freshReadPaths = parseExplicitReadPaths(rawReadPaths, freshBaseCwd, host.stateDir);
      const freshImages = loadImagePathsAsAttachments(rawImagePaths, freshBaseCwd, 0, host.stateDir);

      const skill = captureSkill();
      const pending = host.startPreparedTurn(coordinator ? 'coordinator' : 'standard', {
        ...(args.require_task_report ? { requireTaskReport: true } : {}),
        ...args, category: cat.id, prompt, description,
        ...(freshReadPaths.length ? { readPaths: freshReadPaths } : {}),
        ...(freshImages.length ? { images: freshImages } : {}),
        ...(requestedAgent ? { agent: requestedAgent } : {}),
        ...(requestedApproval ? { approvalPolicy: requestedApproval } : {}),
        ...(accountId ? { accountId } : {}),
      }, caller, callId, runInBackground, skill?.signal ?? exec.signal, originatingStep, skill);
      // Keep the ordinary receipt ahead of the completion notice even for an immediately resolved adapter.
      return skill ? pending.catch(error => { skill.dispose(); throw error; }) : pending;
    },
  });

  const registerDelegate = () => {
    const tool = delegateTool(true);
    // defineTool validates nested constraints, but its implicit top-level object is open.
    // Reject unknown keys before normalization (including empty pins and claims of user intent).
    const allowed = new Set(Object.keys(tool.parameters.properties as object));
    host.registry.variants.set(LOCAL_AGENT_DELEGATE_TOOL, { ...tool, parameters: { ...tool.parameters, additionalProperties: false },
      execute: async (args, exec) => {
        if (!args || typeof args !== 'object' || Object.keys(args).some(key => !allowed.has(key)))
          throw new PreparationRefused('Unsupported coordinator delegation fields. Use task requirements only.');
        const reply = await tool.execute(args, exec) as { runId: string; turn: number; status: string };
        if (reply.status !== 'completed' || Buffer.byteLength(JSON.stringify(reply)) <= 5100) return reply;
        const saved = host.tracker.turnResult(reply.runId, reply.turn);
        return saved ? coordinatorResultPage(saved, 0) : { runId: reply.runId, turn: reply.turn, status: 'result_unavailable' };
      },
    });
    return host.registry.register(delegateTool());
  };
  let removeDelegate = registerDelegate();
  host.ctx.effect(() => host.adapterRegistry.onRegister(() => {
    removeDelegate();
    removeDelegate = registerDelegate();
    host.refreshVisibility('registration');
  }), 'octopus.adapterRegistrations');

  host.ctx.tools.include(host.registry);
}
