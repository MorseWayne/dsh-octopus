import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import { resolveActiveRegistry } from '../../../core/active-registry.ts';
import type { DelegatedApprovalPolicy, LocalAgentRunEvidence } from '../../../core/agent-adapter.ts';
import { PreparationRefused } from '../../../core/dispatch-receipt.ts';
import { formatDelegatedContextForRecovery } from '../../../core/delegation-context.ts';
import { buildHandoffPrompt } from '../../../core/diff-annotations.ts';
import {
  canResumeLocalAgentRun,
  createLocalAgentPolicySnapshot,
  isLocalAgentRunLive,
  isWorktreeClosedForResume,
  LOCAL_AGENT_HANDOFF_PATH,
  pendingPublication,
  truncateRunText,
  validateLocalAgentImages,
  type LocalAgentImageAttachment,
  type LocalAgentPolicySnapshot,
  type LocalAgentRunSnapshot,
  type LocalAgentWorktreeInfo,
} from '../../../core/local-agent-runs.ts';
import {
  effectiveLocalAgentsConfig, sessionStorageFor,
  executorInputRefusal,
  formatLocalAgentLabel,
  localAgentEnabled,
  selectLocalAgentTarget,
  type LocalAgentId,
  type LocalAgentsConfig,
  type LocalAgentStatus,
  type LocalAgentWritePolicy,
} from '../../../core/local-agents.ts';
import { turnInputRequirements } from '../../../core/local-task-capabilities.ts';
import { openCodeMessage } from '../../../core/opencode.ts';
import { loginModel } from '../../../core/opencode-login.ts';
import { captureRouteDecision, type RouteDecision } from '../../../core/route-decision.ts';
import { routingConfigFingerprint, type RoutingConfig } from '../../../core/routing-policy.ts';
import { scenarioRule } from '../../../core/scenario-routing.ts';
import type { AgentAdapterRegistry } from '../../agents/registry.ts';
import type { NativeLoginIntent, NativeLoginIntentOptions } from '../../agents/types.ts';
import type { CodexLiveTurnHandle } from '../local-agent-codex-rpc.ts';
import type { LocalAgentDiscovery } from '../local-agent-discovery.ts';
import type { LocalAgentBridgeBinding, LocalAgentExecutionRequest, LocalAgentExecutionResult } from '../local-agent-executor.ts';
import {
  billingTarget,
  checkDirectWorkspace,
  directWorkspaceIdentity,
  EDIT_ONLY_WORKTREE_ERROR as editOnly,
  markRequested,
  READ_ONLY_BOUNDARY,
  resolveWorkingDirectory,
  resumeBoundary,
  sameRunBinding,
  turnApproval,
  WORKTREE_BOUNDARY,
} from '../local-agent-inputs.ts';
import type { LocalAgentHandoffRequest, LocalAgentQueueRequest, LocalAgentResumeOptions } from '../local-agent-run-routes.ts';
import type { LocalAgentRunTracker } from '../local-agent-tracker.ts';
import type { CompletedLocalTurn, LocalAgentTurnDriver } from '../local-agent-turn-driver.ts';
import { verifyManagedWorktree } from '../local-agent-worktree.ts';
import type { LocalAgentWorktreeMaintenance } from '../local-agent-worktree-maintenance.ts';
import { sameOriginLoginWorkbench } from '../opencode-account-route.ts';

type TurnRequest = Omit<LocalAgentExecutionRequest, 'onLiveControl' | 'onEvent'>;

export interface PendingSteerEntry {
  prompt: string;
  model?: string;
  effort?: string;
  images?: LocalAgentImageAttachment[];
  itemId?: string;
  notify?: boolean;
  releaseImages?: () => void;
}

export interface HandoffQueueHost {
  readonly ctx: Context;
  readonly tracker: LocalAgentRunTracker;
  readonly adapterRegistry: AgentAdapterRegistry;
  readonly discovery: LocalAgentDiscovery;
  readonly driver: LocalAgentTurnDriver;
  readonly maintenance: LocalAgentWorktreeMaintenance;
  readonly lifetimeSignal: AbortSignal;
  readonly stateDir: string | undefined;
  readonly liveControls: Map<string, CodexLiveTurnHandle>;
  readonly steeringRuns: Set<string>;
  readonly pendingSteers: Map<string, PendingSteerEntry>;
  config(): RoutingConfig;
  root(agent: Agent): boolean;
  withWorktreeWrite<T>(runId: string, fn: () => Promise<T>): Promise<T>;
  resumeRunFromUi(
    runId: string,
    prompt: string,
    options?: LocalAgentResumeOptions,
    queuedItemId?: string,
    notify?: boolean,
  ): Promise<{ ok: true; runId: string; turn: number } | { ok: false; status: number; error: string }>;
  prepareContinuation(
    run: LocalAgentRunSnapshot,
    owner: Agent | undefined,
    options: LocalAgentResumeOptions,
    signal: AbortSignal,
    delivery?: undefined,
    requirePrompt?: boolean,
    forceProbe?: boolean,
  ): Promise<{ recheck(): void }>;
  checkParent(owner: Agent | undefined, boundary: LocalAgentWritePolicy, workspace: string): void;
  checkNativeParent(owner: Agent | undefined, config: LocalAgentsConfig, cwd: string): void;
  checkExecutor(agent: string, cfg: LocalAgentsConfig, status: LocalAgentStatus | undefined, boundary: LocalAgentWritePolicy): void;
  prepareLogin(
    owner: Agent,
    cwd: string,
    status: LocalAgentStatus,
    model: string,
    automatic: boolean,
    policy: () => void,
    options: NativeLoginIntentOptions | undefined,
    category?: string,
  ): Promise<NativeLoginIntent>;
  resolveCodexFastOptions(
    agent: LocalAgentId,
    localCfg: LocalAgentsConfig,
    status: LocalAgentStatus,
    model: string,
    accountId?: string,
  ): { fastMode?: boolean; modelSupportsFastTier?: boolean };
  agyTerminalOptions(
    agent: LocalAgentId,
    owner: Agent | undefined,
    localCfg: LocalAgentsConfig,
    inWorktree: boolean,
  ): Record<string, unknown>;
  isHostFullAccess?(owner?: Agent): boolean;
  launchManagedTurn(
    owner: Agent | undefined,
    runId: string,
    turn: number,
    notify: boolean,
    execute: (signal: AbortSignal) => Promise<CompletedLocalTurn>,
  ): Promise<CompletedLocalTurn>;
  withTurnCapabilityBridge<T>(
    executor: LocalAgentId,
    owner: Agent | undefined,
    localCfg: LocalAgentsConfig,
    cwd: string,
    readOnly: boolean,
    originatingStep: undefined,
    task: (bridge: LocalAgentBridgeBinding | undefined, supplement: string | undefined, additionalReadRoots: readonly string[]) => Promise<T>,
    approvalPolicy?: DelegatedApprovalPolicy,
    parentWorkspace?: string,
  ): Promise<T>;
  runFreshTurn(
    runId: string,
    worktree: LocalAgentWorktreeInfo | undefined,
    status: LocalAgentStatus,
    selection: ReturnType<typeof selectLocalAgentTarget>,
    guard: { check(): void; decision(): RouteDecision },
    route: { routeSummary: string; accountId?: string },
    request: TurnRequest,
  ): Promise<LocalAgentExecutionResult & { evidence: LocalAgentRunEvidence }>;
}

export async function runQueueActionFromUi(
  host: HandoffQueueHost,
  runId: string,
  req: LocalAgentQueueRequest,
  opts?: { notify?: boolean },
): Promise<{ ok: true; runId: string; queued?: number; steered?: boolean; turn?: number } | { ok: false; status: number; error: string }> {
  const notify = opts?.notify === true;
  const existing = host.tracker.get(runId, false);
  if (!existing) return { ok: false, status: 404, error: 'Run not found' };

  if (existing.worktree && (pendingPublication(existing.worktree) || host.maintenance.hasManualLock(existing.worktree.repoRoot)))
    return { ok: false, status: 409, error: 'worktree_busy' };
  if (existing.worktree?.openCodeEdit || 'editPaths' in req) return editOnly;
  if (existing.agent === 'opencode' && req.action === 'steer') {
    // Never fall through to cancel-and-resubmit: a second paid prompt could
    // repeat an already delivered instruction.
    const turn = existing.turns ?? 1;
    const control = host.liveControls.get(runId);
    const text = req.prompt?.trim();
    if (!text || req.itemId || req.images?.length || req.model || req.effort)
      return { ok: false, status: 400, error: 'OpenCode live steering accepts only a new text instruction.' };
    if (req.expectedTurn !== turn || existing.phase !== 'running' || !existing.evidence?.openCodeGrant?.liveSteer ||
        !control || host.steeringRuns.has(runId))
      return { ok: false, status: 409, error: 'This OpenCode turn cannot accept a live instruction.' };
    host.steeringRuns.add(runId);
    try {
      if (!await control.steer(text))
        return { ok: false, status: 409, error: 'OpenCode did not receive the instruction. Use a follow-up turn.' };
      const at = Date.now();
      host.tracker.upsertTranscript(runId, { id: 'steer-' + at, kind: 'user', at, text, turn });
      host.tracker.appendEvent(runId, 'phase', 'OpenCode received a live instruction');
      return { ok: true, runId, steered: true, turn };
    } catch {
      return { ok: false, status: 409, error: 'OpenCode delivery unconfirmed. Check this turn before retrying.' };
    } finally { host.steeringRuns.delete(runId); }
  }
  if (existing.agent && req.images?.length) {
    const refusal = executorInputRefusal(existing.agent, host.adapterRegistry.manifest(existing.agent), turnInputRequirements(req.images));
    if (refusal) return { ok: false, status: 400, error: refusal };
  }
  if (req.action === 'remove') {
    if (!req.itemId) return { ok: false, status: 400, error: 'Missing queued item ID' };
    const removed = host.tracker.removeQueuedPrompt(runId, req.itemId);
    if (!removed) return { ok: false, status: 404, error: 'Queued prompt not found' };
    const latest = host.tracker.get(runId, false);
    return { ok: true, runId, queued: latest?.queuedPrompts?.length ?? 0 };
  }

  if (req.action === 'clear') {
    host.tracker.clearQueuedPrompts(runId);
    return { ok: true, runId, queued: 0 };
  }

  if (existing.worktree && isWorktreeClosedForResume(existing.worktree))
    return { ok: false, status: 400, error: 'The worktree is closed.' };

  if (req.action === 'resume-queue') {
    if (isLocalAgentRunLive(existing.phase)) {
      host.tracker.setQueuePaused(runId, false);
      return { ok: true, runId, queued: existing.queuedPrompts?.length ?? 0 };
    }
    const next = existing.queuedPrompts?.[0];
    if (!next) return { ok: true, runId, queued: 0 };
    const started = await host.resumeRunFromUi(runId, next.prompt, {
      ...(next.images?.length ? { images: next.images } : {}),
      ...(next.model ? { model: next.model } : {}),
      ...(next.effort ? { effort: next.effort } : {}),
    }, next.id, next.notify);
    if (!started.ok) {
      const latest = host.tracker.get(runId, false);
      if (latest?.queuedPrompts?.some(item => item.id === next.id)) host.tracker.setQueuePaused(runId, true);
      return started;
    }
    return { ok: true, runId, turn: started.turn };
  }

  const queued = req.itemId ? existing.queuedPrompts?.find(item => item.id === req.itemId) : undefined;
  if (req.itemId && !queued) return { ok: false, status: 404, error: 'Queued prompt not found' };
  if (queued?.images?.length && req.images?.length)
    return { ok: false, status: 400, error: 'Cannot replace images on a queued prompt.' };
  const promptText = req.prompt?.trim() ?? queued?.prompt ?? '';
  let images: LocalAgentImageAttachment[];
  try {
    images = queued?.images?.length ? host.tracker.resolveImages(runId, queued.images) : validateLocalAgentImages(req.images ?? []);
  } catch { return { ok: false, status: 400, error: 'Invalid images' }; }
  if (!promptText && !images.length) return { ok: false, status: 400, error: 'Prompt is required' };
  let imageOpt: { images?: LocalAgentImageAttachment[] } = images.length ? { images } : {};
  const model = req.model ?? queued?.model;
  const effort = req.effort ?? queued?.effort;
  const modelOpt = model ? { model } : {};
  const effortOpt = effort ? { effort } : {};

  if (req.action === 'enqueue') {
    if (!isLocalAgentRunLive(existing.phase) && !existing.queuePaused && canResumeLocalAgentRun(existing)) {
      const started = await host.resumeRunFromUi(runId, promptText, { ...modelOpt, ...effortOpt, ...imageOpt }, undefined, notify);
      if (!started.ok) return started;
      return { ok: true, runId, turn: started.turn };
    }
    const added = host.tracker.enqueuePrompt(runId, { prompt: promptText, ...modelOpt, ...effortOpt, ...imageOpt, ...(notify ? { notify: true } : {}) });
    if (!added) return { ok: false, status: 409, error: 'Follow-up queue is full' };
    const latest = host.tracker.get(runId, false);
    return { ok: true, runId, queued: latest?.queuedPrompts?.length ?? 0 };
  }

  // action === 'steer'
  if (!isLocalAgentRunLive(existing.phase)) {
    const started = await host.resumeRunFromUi(runId, promptText, { ...modelOpt, ...effortOpt, ...imageOpt }, req.itemId, notify || queued?.notify);
    if (!started.ok) return started;
    return { ok: true, runId, steered: true, turn: started.turn };
  }
  if (host.pendingSteers.has(runId) || host.steeringRuns.has(runId)) return { ok: false, status: 409, error: 'A steer is already pending' };
  host.steeringRuns.add(runId);
  const pins: Array<() => void> = [];
  if (images.some(image => image.id)) pins.push(host.tracker.pinImages(runId, images));
  let transferred = false;
  try {
    const observedTurn = existing.turns;
    const owner = existing.sessionId ? host.ctx.agents?.get?.(SessionId(existing.sessionId)) : undefined;
    const reuseLiveCache = !model && !effort && host.liveControls.has(runId);
    const plan = await host.prepareContinuation(existing, owner, { ...modelOpt, ...effortOpt, ...imageOpt }, host.lifetimeSignal, undefined, false, !reuseLiveCache);
    if (existing.worktree) await verifyManagedWorktree(existing.worktree);
    plan.recheck();
    if (req.itemId && !host.tracker.get(runId, false)?.queuedPrompts?.some(item => item.id === req.itemId))
      return { ok: false, status: 409, error: 'Queued prompt changed' };
    if (!model && !effort) {
      const liveControl = host.liveControls.get(runId);
      const refs = images.length ? host.tracker.storeImages(runId, images) : [];
      if (refs.length) pins.push(host.tracker.pinImages(runId, refs));
      if (refs.length) imageOpt = { images: refs };
      const executionImages = refs.length ? host.tracker.resolveImages(runId, refs, existing.agent !== 'codex') : [];
      if (liveControl && await liveControl.steer(promptText, executionImages)) {
        const now = Date.now();
        host.tracker.upsertTranscript(runId, {
          id: `steer-${now}`,
          kind: 'user',
          at: now,
          text: promptText,
          ...(refs.length ? { images: refs } : {}),
          ...(observedTurn ? { turn: observedTurn } : {}),
        });
        if (req.itemId) host.tracker.removeQueuedPrompt(runId, req.itemId);
        host.tracker.appendEvent(runId, 'phase', 'Steered active session in-place', truncateRunText(promptText, 140));
        return { ok: true, runId, steered: true, ...(observedTurn ? { turn: observedTurn } : {}) };
      }
      const afterSteer = host.tracker.get(runId, false);
      if (!afterSteer) return { ok: false, status: 404, error: 'Run not found' };
      if (!isLocalAgentRunLive(afterSteer.phase)) {
        const started = await host.resumeRunFromUi(runId, promptText, { ...modelOpt, ...effortOpt, ...imageOpt }, req.itemId, notify || queued?.notify);
        if (!started.ok) return started;
        return { ok: true, runId, steered: true, turn: started.turn };
      }
    }
    const releaseImages = () => { for (const release of pins) release(); };
    host.pendingSteers.set(runId, {
      prompt: promptText,
      ...modelOpt,
      ...effortOpt,
      ...imageOpt,
      ...(req.itemId ? { itemId: req.itemId } : {}),
      ...(notify || queued?.notify ? { notify: true } : {}),
      releaseImages,
    });
    transferred = true;
    if (host.tracker.cancel(runId, 'Steered by user', observedTurn) !== 'requested') {
      host.pendingSteers.delete(runId);
      transferred = false;
      return { ok: false, status: 409, error: 'Could not stop the active turn' };
    }
    return { ok: true, runId, steered: true };
  } catch (error) {
    return { ok: false, status: 409, error: error instanceof Error ? error.message : String(error) };
  } finally { if (!transferred) for (const release of pins) release(); host.steeringRuns.delete(runId); }
}

export async function runHandoffFromUi(
  host: HandoffQueueHost,
  sourceRunId: string,
  req: LocalAgentHandoffRequest,
  request?: Request,
): Promise<{ ok: true; runId: string; turn: number } | { ok: false; status: number; error: string }> {
  const source = host.tracker.get(sourceRunId, true);
  if (!source) return { ok: false, status: 404, error: 'Source run not found' };
  if (source.worktree?.openCodeEdit || 'editPaths' in req) return editOnly;
  if (req.shareWorktree !== undefined && typeof req.shareWorktree !== 'boolean')
    return { ok: false, status: 400, error: 'Invalid shareWorktree flag' };
  if (isLocalAgentRunLive(source.phase)) {
    return { ok: false, status: 409, error: 'Wait for the current run to finish or stop it before handing off' };
  }
  const owner = source.sessionId ? host.ctx.agents?.get?.(SessionId(source.sessionId)) : undefined;
  if (!host.adapterRegistry.manifest(req.targetAgent)) return { ok: false, status: 409, error: 'Unknown handoff target' };
  if (owner ? !host.root(owner) || owner.id !== source.sessionId : !!source.sessionId || host.adapterRegistry.get(req.targetAgent).requiresParent) {
    return { ok: false, status: 409, error: 'Open the owning session before handing off this run' };
  }
  const routing = host.config();
  const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
  if (req.approvalPolicy !== undefined && req.targetAgent !== 'agy')
    return { ok: false, status: 400, error: 'This approval policy requires AGY.' };
  if (!localAgentEnabled(localCfg, req.targetAgent, host.adapterRegistry.manifest(req.targetAgent))) {
    return { ok: false, status: 409, error: `${formatLocalAgentLabel(req.targetAgent)} is disabled in settings` };
  }
  if (source.agent === 'opencode' && !source.evidence?.openCodeGrant?.nativeLogin &&
      host.adapterRegistry.get('opencode').nativeLogin)
    return { ok: false, status: 409, error: openCodeMessage('opencode_retired') };
  const signed = req.targetAgent === 'opencode' && !!host.adapterRegistry.get('opencode').nativeLogin;
  if (signed && (!owner || !sameOriginLoginWorkbench(request, LOCAL_AGENT_HANDOFF_PATH) || req.accountId ||
      !loginModel(req.model))) return { ok: false, status: 409, error: 'Select a signed-in model from the owning workbench.' };
  const fingerprint = routingConfigFingerprint(routing);
  try {
    const statuses = await host.discovery.probeAll(localCfg, {
      includeNativeLogin: signed,
      route: { agent: req.targetAgent },
      signal: host.lifetimeSignal,
      boundAgent: req.targetAgent,
      forceRefresh: true,
    });
    const root = source.worktree?.repoRoot ?? source.cwd ?? resolveWorkingDirectory(host.ctx, owner);
    const checkHandoff = () => {
      if (routingConfigFingerprint(host.config()) !== fingerprint)
        throw new PreparationRefused('Routing policy changed during handoff.');
      if (req.shareWorktree) host.checkNativeParent(owner, localCfg, root);
    };
    const login = signed && owner ? await host.prepareLogin(owner, root, statuses.find(s => s.id === 'opencode')!,
      req.model!, false, checkHandoff, { write: !!req.shareWorktree }) : undefined;
    return await host.withWorktreeWrite(sourceRunId, async () => {
      const current = host.tracker.get(sourceRunId, false);
      if (req.shareWorktree && current?.worktree?.status === 'active') await verifyManagedWorktree(current.worktree);
      return commitHandoff(host, source, owner, req, statuses, fingerprint, login);
    });
  } catch (error) {
    return { ok: false, status: 409, error: error instanceof Error ? error.message : String(error) };
  }
}

function commitHandoff(
  host: HandoffQueueHost,
  observed: LocalAgentRunSnapshot,
  owner: Agent | undefined,
  req: LocalAgentHandoffRequest,
  statuses: LocalAgentStatus[],
  fingerprint: string,
  login?: NativeLoginIntent,
): { ok: true; runId: string; turn: number } | { ok: false; status: number; error: string } {
  const sourceRunId = observed.runId;
  const source = host.tracker.get(sourceRunId, true);
  if (!source) return { ok: false, status: 404, error: 'Source run not found' };
  if (source.sessionId !== observed.sessionId || (owner && !host.root(owner)))
    return { ok: false, status: 409, error: 'The owning session changed' };
  if (isLocalAgentRunLive(source.phase) || !sameRunBinding(source, observed))
    return { ok: false, status: 409, error: 'Source turn changed during handoff' };
  checkDirectWorkspace(source);
  const worktree = source.worktree;
  // A separate request is not evidence that its instructions reached the successor.
  if (worktree && pendingPublication(worktree)) return { ok: false, status: 409, error: 'publication_pending' };
  if (req.shareWorktree && worktree?.status === 'handed_off')
    return { ok: false, status: 409, error: 'The worktree has already been handed off. This request was not sent.' };
  if (req.shareWorktree && (worktree?.status !== 'active' || observed.worktree?.status !== 'active' ||
      observed.worktree.path !== worktree.path || observed.worktree.branch !== worktree.branch ||
      observed.worktree.directoryIdentity !== worktree.directoryIdentity ||
      host.tracker.list().some(run => run.runId !== sourceRunId && run.worktree?.status === 'active' &&
        (run.worktree.path === worktree.path || (worktree.directoryIdentity && run.worktree.directoryIdentity === worktree.directoryIdentity) ||
          (run.worktree.repoRoot === worktree.repoRoot && run.worktree.branch === worktree.branch)))))
    return { ok: false, status: 409, error: 'Source no longer owns the requested active worktree' };
  const routing = host.config();
  if (routingConfigFingerprint(routing) !== fingerprint)
    return { ok: false, status: 409, error: 'Routing policy changed during handoff' };
  const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
  host.driver.checkAdmission(owner);
  const targetStatus = statuses.find(s => s.id === req.targetAgent);
  if (!targetStatus?.available || (host.adapterRegistry.get(targetStatus.id).requiresExecutable && !targetStatus.command) || targetStatus.models.length === 0) {
    return { ok: false, status: 409, error: targetStatus?.error || `${formatLocalAgentLabel(req.targetAgent)} is currently unavailable` };
  }

  const transferredWorktree = req.shareWorktree && worktree ? { ...worktree } : undefined;
  if (transferredWorktree) delete transferredWorktree.agentMerge;
  const effectiveCwd = transferredWorktree?.path ?? worktree?.repoRoot ?? source.cwd ?? resolveWorkingDirectory(host.ctx, owner);
  const effectiveAllowWrite = !!transferredWorktree;
  const writeBoundary = transferredWorktree ? 'worktree' : 'read-only';
  if (transferredWorktree) resumeBoundary(source);
  host.checkParent(owner, writeBoundary, worktree?.repoRoot ?? effectiveCwd);
  if (transferredWorktree && transferredWorktree.openCodeNative) {
    if (!owner || !host.stateDir)
      throw new PreparationRefused('Legacy OpenCode worktree handoff requires the owning session.');
    host.checkNativeParent(owner, localCfg, transferredWorktree.repoRoot);
  }
  host.checkExecutor(req.targetAgent, localCfg, targetStatus, writeBoundary);
  const approvalPolicy = turnApproval(req.targetAgent, localCfg, req.approvalPolicy,
    source.agent === 'agy' ? source.evidence?.approvalPolicy : undefined);
  const scenario = { workload: 'repository-code', depth: 'routine', focus: 'none', image: false, minContextTokens: 0 } as const;
  let selection;
  try {
    selection = selectLocalAgentTarget(localCfg, statuses, {
      ...(routing.scenarioRoutes && { scenarioRoutes: routing.scenarioRoutes }), ...(routing.effortProfile && { effortProfile: routing.effortProfile }),
      agent: req.targetAgent, category: source.category, approvalPolicy, writeBoundary,
      ...(req.accountId !== undefined ? { accountId: req.accountId } : {}),
      scenario,
      ...(req.model ? { requestedModel: req.model } : {}), ...(req.effort ? { requestedEffort: req.effort } : {}),
    });
  } catch (error) {
    return { ok: false, status: 400, error: error instanceof Error ? error.message : String(error) };
  }
  if (!!selection.nativeLogin !== !!login) throw new PreparationRefused(openCodeMessage('opencode_denied'));
  markRequested(selection);
  const { model: chosenModel, effort: chosenEffort, cliModel, cliEffort, selectionMode } = selection;
  const rule = scenarioRule(routing.scenarioRoutes, source.category);
  const configDigest = resolveActiveRegistry(routing).configDigest;
  const decision = () => captureRouteDecision({ source: 'handoff', configDigest, category: source.category,
    rule, scenario, writeBoundary, request: { ...req, agent: req.targetAgent }, selection });
  const billing = billingTarget(targetStatus, selection, req, rule,
    () => routingConfigFingerprint(host.config()) === fingerprint);
  const route = { routeSummary: selection.explanation.summary, ...(selection.accountId ? { accountId: selection.accountId } : {}) };

  const original = source.transcript?.find(item => item.kind === 'user' && item.id === 'user-turn-1');
  const originalPrompt = source.prompt || (original?.kind === 'user' ? original.text : undefined);
  const latestCorrection = host.tracker.handoffCorrection(sourceRunId);
  const preservedContext = formatDelegatedContextForRecovery(source.delegatedContext);
  const sourceResponse = host.tracker.turnResult(sourceRunId, source.turns ?? 1, true)?.response
    ?? source.response
    ?? source.responsePreview;
  const handoffPrompt = buildHandoffPrompt({
    sourceAgentLabel: source.agentLabel ?? (source.agent ? formatLocalAgentLabel(source.agent) : 'Local Agent'),
    ...(source.model ? { sourceModel: source.model } : {}),
    category: source.category,
    description: source.description,
    ...(originalPrompt ? { originalPrompt } : {}),
    ...(preservedContext ? { delegatedContext: preservedContext } : {}),
    ...(latestCorrection ? { latestCorrection } : {}),
    ...(sourceResponse ? { sourceResponse } : {}),
    ...(transferredWorktree ? { worktreeBranch: transferredWorktree.branch } : {}),
    ...(req.prompt ? { extraInstructions: req.prompt } : {}),
  });

  const newRunId = host.tracker.start({
    ...(source.sessionId ? { sessionId: source.sessionId } : {}),
    background: true,
    category: source.category,
    description: `[Handoff] ${source.description}`,
    prompt: handoffPrompt,
    ...(source.delegatedContext ? { delegatedContext: source.delegatedContext } : {}),
    readOnly: !effectiveAllowWrite,
    cwd: effectiveCwd,
    cwdIdentity: directWorkspaceIdentity(transferredWorktree?.repoRoot ?? effectiveCwd),
    ...(transferredWorktree ? { worktree: transferredWorktree } : {}),
    handoffFromRunId: sourceRunId,
    routeDecision: decision(),
    evidence: { approvalPolicy, writeBoundary, ...(selection.accountId && { accountId: selection.accountId }) },
    requireTaskReport: req.requireTaskReport === true || (req.targetAgent === 'agy' && effectiveAllowWrite),
    agent: req.targetAgent,
    nativeStorage: sessionStorageFor(localCfg, req.targetAgent, selection.accountId),
    ...route,
    agentLabel: targetStatus.label,
    model: chosenModel,
    effort: chosenEffort ?? null,
    cliModel,
    ...(cliEffort ? { cliEffort } : {}),
  });

  if (transferredWorktree) {
    host.tracker.upsertTranscript(sourceRunId, {
      id: `worktree-handed-off-${Date.now()}`,
      kind: 'status',
      at: Date.now(),
      title: `Handed off worktree (${transferredWorktree.branch}) to ${formatLocalAgentLabel(req.targetAgent)}`,
      detail: `run: ${newRunId}`,
      tone: 'info',
    });
  }

  const boundaryLine = transferredWorktree
    ? WORKTREE_BOUNDARY
    : (effectiveAllowWrite ? undefined : READ_ONLY_BOUNDARY);
  const fullPrompt = boundaryLine ? `${boundaryLine}\n\n${handoffPrompt}` : handoffPrompt;
  const fastOpts = host.resolveCodexFastOptions(req.targetAgent, localCfg, targetStatus, chosenModel, selection.accountId);

  const targetCommand = targetStatus.command ?? '';
  void host.launchManagedTurn(owner, newRunId, 1, false, async (runSignal) => {
    host.tracker.setPhase(
      newRunId,
      'running',
      `${formatLocalAgentLabel(req.targetAgent)} · ${chosenModel}${chosenEffort ? ` (${chosenEffort})` : ''} running…`,
    );
    runSignal.throwIfAborted();
    let appliedPolicy: LocalAgentPolicySnapshot | undefined;
    const execution = await host.withTurnCapabilityBridge(req.targetAgent, owner, localCfg, effectiveCwd, !effectiveAllowWrite, undefined, async (bridge, supplement, additionalReadRoots) => {
      const check = () => {
        if (routingConfigFingerprint(host.config()) !== fingerprint)
          throw new PreparationRefused('Routing policy changed during handoff.');
        host.checkParent(owner, writeBoundary, worktree?.repoRoot ?? effectiveCwd);
        host.checkExecutor(req.targetAgent, localCfg, targetStatus, writeBoundary);
      };
      appliedPolicy = createLocalAgentPolicySnapshot({
        writeBoundary: transferredWorktree ? 'worktree' : effectiveAllowWrite ? 'workspace-write' : 'read-only',
        approvalPolicy,
        cwd: effectiveCwd,
        additionalReadRoots,
        systemInstructions: supplement,
      });
      const sysParts = [supplement].filter((s): s is string => Boolean(s));
      return await host.runFreshTurn(newRunId, transferredWorktree, targetStatus, selection, { check, decision }, route, {
        ...billing, ...login,
        ...(login && transferredWorktree && { checkOpenCodeTurn: () => host.checkNativeParent(owner, localCfg, transferredWorktree.repoRoot) }),
        ...(req.requireTaskReport ? { requireTaskReport: true } : {}),
        agent: req.targetAgent,
        approvalPolicy,
        ...route,
        command: targetCommand,
        ...host.agyTerminalOptions(req.targetAgent, owner, localCfg, !!transferredWorktree),
        cliModel,
        ...(cliEffort ? { cliEffort } : {}),
        prompt: fullPrompt,
        ...(sysParts.length > 0 ? { systemInstructions: sysParts.join('\n\n') } : {}),
        cwd: effectiveCwd,
        allowWrite: effectiveAllowWrite,
        ...(additionalReadRoots.length ? { additionalReadRoots } : {}),
        ...(host.isHostFullAccess?.(owner) ? { hostFullAccess: true } : {}),
        timeoutMs: localCfg.timeoutSeconds * 1000,
        signal: runSignal,
        turnIndex: 1,
        ...fastOpts,
        ...(bridge ? { capabilityBridge: bridge } : {}),
      });
    }, approvalPolicy, transferredWorktree?.repoRoot);
    if (appliedPolicy || execution.continuationMode || execution.fastApplied !== undefined) {
      host.tracker.updateMeta(newRunId, {
        ...(appliedPolicy ? { appliedPolicy } : {}),
        ...(execution.continuationMode ? { continuationMode: execution.continuationMode } : {}),
        ...(execution.fastApplied !== undefined ? { fastApplied: execution.fastApplied } : {}),
      });
    }
    return {
      turn: 1,
      status: 'completed',
      runId: newRunId,
      continuationMode: execution.continuationMode ?? 'new_thread',
      ...(execution.fastApplied !== undefined ? { fastApplied: execution.fastApplied } : {}),
      agent: req.targetAgent,
      ...route,
      agentLabel: targetStatus.label,
      model: chosenModel,
      effort: chosenEffort ?? null,
      cliModel,
      selectionMode,
      category: source.category,
      readOnly: !effectiveAllowWrite,
      ...(transferredWorktree ? { worktree: transferredWorktree } : {}),
      durationMs: execution.durationMs,
      ...(execution.threadId ? { threadId: execution.threadId } : {}),
      ...(execution.usage ? { usage: execution.usage } : {}),
      ...(execution.policyDenials ? { policyDenials: execution.policyDenials } : {}),
      evidence: execution.evidence,
      response: execution.response,
    };
  });

  return { ok: true, runId: newRunId, turn: 1 };
}
