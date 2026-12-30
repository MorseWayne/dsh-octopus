import type { WorkspaceSessionWork } from '../workspace-session-work.ts';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import { resolveActiveRegistry } from '../../../core/active-registry.ts';
import type { DelegatedApprovalPolicy, LocalAgentRunEvidence } from '../../../core/agent-adapter.ts';
import { PreparationRefused } from '../../../core/dispatch-receipt.ts';
import type { BoundTurnContext, ResolvedTurnDelegatedContext } from '../delegation-context.ts';
import type { SessionContextStore } from '../session-context-store.ts';
import { recoveryBinding, recoveryEvidence, recoveryPrompts } from '../local-agent-recovery.ts';
import {
  canResumeLocalAgentRun,
  createLocalAgentPolicySnapshot,
  isLocalAgentRunLive,
  isWorktreeClosedForResume,
  pendingPublication,
  truncateRunText,
  validateLocalAgentImages,
  type LocalAgentImageAttachment,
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
  type TaskConstraints,
} from '../../../core/local-agents.ts';
import { turnInputRequirements } from '../../../core/local-task-capabilities.ts';
import { captureRouteDecision, type RouteDecision } from '../../../core/route-decision.ts';
import { routingConfigFingerprint, type RoutingConfig } from '../../../core/routing-policy.ts';
import { scenarioRule } from '../../../core/scenario-routing.ts';
import { resolveRoleProfile, roleProfilePrompt } from '../../../core/role-profiles.ts';
import type { AgentAdapterRegistry } from '../../agents/registry.ts';
import { deliveryRequirements, MAX_QUEUE_CHARS, UNKNOWN_DELIVERY } from '../local-agent-delivery.ts';
import type { LocalAgentDiscovery } from '../local-agent-discovery.ts';
import type { LocalAgentLiveControl, LiveSteerResult, LocalAgentBridgeBinding, LocalAgentExecutionRequest, LocalAgentExecutionResult } from '../local-agent-executor.ts';
import {
  checkDirectWorkspace,
  checkWriteBoundary,
  directWorkspaceIdentity,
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

type TurnRequest = Omit<LocalAgentExecutionRequest, 'onLiveControl' | 'onEvent'>;

export interface PendingSteerEntry {
  prompt: string;
  model?: string;
  effort?: string;
  images?: LocalAgentImageAttachment[];
  itemId: string;
  notify?: boolean;
  releaseImages?: () => void;
}

export interface HandoffQueueHost {
  readonly sessionWork: WorkspaceSessionWork;
  readonly ctx: Context;
  readonly tracker: LocalAgentRunTracker;
  readonly sessionContext: SessionContextStore;
  readonly adapterRegistry: AgentAdapterRegistry;
  readonly discovery: LocalAgentDiscovery;
  readonly driver: LocalAgentTurnDriver;
  readonly maintenance: LocalAgentWorktreeMaintenance;
  readonly stateDir: string | undefined;
  readonly liveControls: Map<string, LocalAgentLiveControl>;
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
  checkExecutor(agent: string, cfg: LocalAgentsConfig, status: LocalAgentStatus | undefined, boundary: LocalAgentWritePolicy,
    constraints: TaskConstraints, approval: DelegatedApprovalPolicy): void;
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
  delegatedAccess(owner: Agent | undefined, agent: LocalAgentId): Pick<LocalAgentExecutionRequest, 'hostFullAccess' | 'codexAutoReview'>;
  launchManagedTurn(
    owner: Agent | undefined,
    runId: string,
    turn: number,
    notify: boolean,
    execute: (signal: AbortSignal) => Promise<CompletedLocalTurn>,
    dispose: () => Promise<void>,
  ): Promise<CompletedLocalTurn>;
  openTurnBridge(signal: AbortSignal, executor: LocalAgentId, owner: Agent | undefined, localCfg: LocalAgentsConfig,
    cwd: string, readOnly: boolean, explicit: undefined, approval: DelegatedApprovalPolicy, constraints: TaskConstraints,
    step: undefined, bound: BoundTurnContext | undefined, parentWorkspace: string | undefined,
    roleMemoryMode?: 'inherit' | 'enabled' | 'disabled'): Promise<{
      bridge: LocalAgentBridgeBinding | undefined;
      supplement: string | undefined;
      additionalReadRoots: readonly string[];
      context: ResolvedTurnDelegatedContext;
      dispose(): Promise<void>;
    }>;
  recordTurnContext(runId: string, turn: number, context: ResolvedTurnDelegatedContext): void;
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

function normalizeLiveSteerResult(result: LiveSteerResult | boolean): LiveSteerResult {
  if (typeof result === 'boolean') return { status: result ? 'accepted' : 'unknown' };
  if (result.status === 'accepted' || result.status === 'not_sent') return result;
  return { status: 'unknown' };
}

// Only the delegate tool can attach host identity. JSON requests cannot set it.
export const queueToolCallId = Symbol('queueToolCallId');
export type ToolQueueRequest = LocalAgentQueueRequest & { [queueToolCallId]?: string };

export async function runQueueActionFromUi(
  host: HandoffQueueHost,
  runId: string,
  req: LocalAgentQueueRequest,
  opts?: { notify?: boolean },
): Promise<{ ok: true; runId: string; queued?: number; steered?: boolean; turn?: number } | { ok: false; status: number; error: string }> {
  try { return await applyQueueAction(host, runId, req, opts?.notify === true); }
  catch (error) {
    return { ok: false, status: 409, error: error instanceof Error ? error.message : String(error) };
  }
}

async function applyQueueAction(host: HandoffQueueHost, runId: string, req: ToolQueueRequest,
  notify: boolean): ReturnType<typeof runQueueActionFromUi> {
  const existing = host.tracker.get(runId, false);
  if (!existing) return { ok: false, status: 404, error: 'Run not found' };

  if (req.expectedTurn !== undefined && req.expectedTurn !== existing.turns)
    return { ok: false, status: 409, error: 'selection_stale' };
  const blocker = host.tracker.deliveryBlocker(runId);
  if (blocker && req.action !== 'remove' && req.action !== 'clear') return { ok: false, status: 409, error: blocker };
  if (existing.worktree && (pendingPublication(existing.worktree) || host.maintenance.hasManualLock(existing.worktree.repoRoot)))
    return { ok: false, status: 409, error: 'worktree_busy' };
  if (existing.agent && req.images?.length) {
    const refusal = executorInputRefusal(existing.agent, host.adapterRegistry.manifest(existing.agent), turnInputRequirements(req.images));
    if (refusal) return { ok: false, status: 400, error: refusal };
  }
  if (req.action === 'remove') {
    if (!req.itemId) return { ok: false, status: 400, error: 'Missing queued item ID' };
    const removed = host.tracker.removeQueuedPrompt(runId, req.itemId);
    host.tracker.assertRunPersisted(runId);
    if (!removed) return { ok: false, status: 404, error: 'Queued prompt not found' };
    const latest = host.tracker.get(runId, false);
    return { ok: true, runId, queued: latest?.queuedPrompts?.length ?? 0 };
  }

  if (req.action === 'clear') {
    host.tracker.clearQueuedPrompts(runId);
    host.tracker.assertRunPersisted(runId);
    return { ok: true, runId, queued: 0 };
  }

  if (existing.resumeBlocked) throw new PreparationRefused('Open the original owning session before continuing.');
  using operation = host.sessionWork.begin(existing.sessionId, runId);
  if (existing.worktree && isWorktreeClosedForResume(existing.worktree))
    return { ok: false, status: 400, error: 'The worktree is closed.' };

  // A follow-up queued before the question is not an answer.
  if (existing.pendingQuestion && req.action !== 'enqueue')
    return { ok: false, status: 409, error: 'pending_question' };
  if (req.action === 'resume-queue') {
    if (isLocalAgentRunLive(existing.phase)) {
      host.tracker.setQueuePaused(runId, false);
      host.tracker.assertRunPersisted(runId);
      return { ok: true, runId, queued: existing.queuedPrompts?.length ?? 0 };
    }
    const next = existing.queuedPrompts?.[0];
    if (!next) return { ok: true, runId, queued: 0 };
    const started = await host.resumeRunFromUi(runId, next.prompt, {
      expectedTurn: existing.turns ?? 1,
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
  const promptText = req.prompt ?? queued?.prompt ?? '';
  let images: LocalAgentImageAttachment[];
  try {
    images = queued?.images?.length ? host.tracker.resolveImages(runId, queued.images) : validateLocalAgentImages(req.images ?? []);
  } catch { return { ok: false, status: 400, error: 'Invalid images' }; }
  if (!promptText.trim() && !images.length) return { ok: false, status: 400, error: 'Prompt is required' };
  let imageOpt: { images?: LocalAgentImageAttachment[] } = images.length ? { images } : {};
  const model = req.model ?? queued?.model;
  const effort = req.effort ?? queued?.effort;
  const modelOpt = model ? { model } : {};
  const effortOpt = effort ? { effort } : {};

  if (promptText.length > MAX_QUEUE_CHARS)
    return { ok: false, status: 400, error: `Queued prompt exceeds ${MAX_QUEUE_CHARS} characters` };
  const callId = req[queueToolCallId];
  const enqueue = () => host.tracker.enqueuePrompt(runId, {
    prompt: promptText, ...modelOpt, ...effortOpt, ...imageOpt, ...(notify && { notify }),
  }, callId ? { callId, action: req.action === 'steer' ? 'steer' : 'enqueue' } : undefined);
  const resume = async (): ReturnType<typeof runQueueActionFromUi> => {
    // Even immediate tool resumes need an identity that survives queue drain.
    const added = callId ? enqueue() : undefined;
    if (callId && !added) return { ok: false, status: 409, error: 'Follow-up queue is full' };
    const itemId = added?.id ?? req.itemId;
    const started = await host.resumeRunFromUi(runId, promptText, {
      expectedTurn: existing.turns ?? 1,
      ...modelOpt, ...effortOpt, ...(added?.images ? { images: added.images } : imageOpt),
    }, itemId, notify || queued?.notify);
    if (!started.ok) {
      if (added) host.tracker.removeQueuedPrompt(runId, added.id);
      return started;
    }
    return { ok: true, runId, ...(req.action === 'steer' && { steered: true }), turn: started.turn };
  };
  if (req.action === 'enqueue') {
    if (!existing.pendingQuestion && !isLocalAgentRunLive(existing.phase) && !existing.queuePaused && canResumeLocalAgentRun(existing)) return resume();
    if (!enqueue()) return { ok: false, status: 409, error: 'Follow-up queue is full' };
    if (existing.pendingQuestion) host.tracker.setQueuePaused(runId, true);
    const latest = host.tracker.get(runId, false);
    return { ok: true, runId, queued: latest?.queuedPrompts?.length ?? 0 };
  }

  // action === 'steer'
  const observedTurn = existing.turns ?? 1;
  host.tracker.assertSteerTarget(runId, observedTurn, req.itemId);
  if (!isLocalAgentRunLive(existing.phase)) return resume();
  if (host.pendingSteers.has(runId) || host.steeringRuns.has(runId)) return { ok: false, status: 409, error: 'A steer is already pending' };
  host.steeringRuns.add(runId);
  const pins: Array<() => void> = [];
  if (images.some(image => image.id)) pins.push(host.tracker.pinImages(runId, images));
  let transferred = false;
  try {
    const owner = existing.sessionId ? host.ctx.agents?.get?.(SessionId(existing.sessionId)) : undefined;
    const reuseLiveCache = !model && !effort && !!host.liveControls.get(runId)?.steer;
    const plan = await host.prepareContinuation(existing, owner, { ...modelOpt, ...effortOpt, ...imageOpt }, operation.signal, undefined, false, !reuseLiveCache);
    if (existing.worktree) await verifyManagedWorktree(existing.worktree);
    operation.signal.throwIfAborted();
    plan.recheck();
    host.tracker.assertSteerTarget(runId, observedTurn, req.itemId);
    if (!model && !effort) {
      const liveControl = host.liveControls.get(runId);
      const refs = images.length ? host.tracker.storeImages(runId, images) : [];
      if (refs.length) pins.push(host.tracker.pinImages(runId, refs));
      if (refs.length) imageOpt = { images: refs };
      const executionImages = refs.length ? host.tracker.resolveImages(runId, refs, existing.agent !== 'codex') : [];
      if (liveControl?.steer) {
        const id = host.tracker.beginSteer(runId, observedTurn, promptText, req.itemId, callId);
        let result: LiveSteerResult;
        try { result = normalizeLiveSteerResult(await liveControl.steer(promptText, executionImages)); }
        catch { result = { status: 'unknown' }; }
        host.tracker.settleSteer(runId, observedTurn, id, result.status);
        if (result.status === 'unknown') {
          host.tracker.appendEvent(runId, 'error', UNKNOWN_DELIVERY);
          return { ok: false, status: 409, error: UNKNOWN_DELIVERY };
        }
        if (result.status === 'accepted') {
          host.tracker.upsertTranscript(runId, {
            id, kind: 'user', at: Date.now(), text: promptText, turn: observedTurn,
            ...(refs.length ? { images: refs } : {}),
          });
          host.tracker.appendEvent(runId, 'phase', 'Steered active session in-place', truncateRunText(promptText, 140));
          return { ok: true, runId, steered: true, turn: observedTurn };
        }
      }
      operation.signal.throwIfAborted();
      const afterSteer = host.tracker.get(runId, false);
      if (!afterSteer) return { ok: false, status: 404, error: 'Run not found' };
      if (afterSteer.turns !== observedTurn) return { ok: false, status: 409, error: 'selection_stale' };
      if (!isLocalAgentRunLive(afterSteer.phase)) return resume();
    }
    plan.recheck();
    host.tracker.assertSteerTarget(runId, observedTurn, req.itemId);
    // A fallback must survive a crash between cancellation and resume.
    const itemId = req.itemId ?? enqueue()?.id;
    if (!itemId) return { ok: false, status: 409, error: 'Follow-up queue is full' };
    const releaseImages = () => { for (const release of pins) release(); };
    host.pendingSteers.set(runId, {
      prompt: promptText,
      ...modelOpt,
      ...effortOpt,
      ...imageOpt,
      itemId,
      ...(notify || queued?.notify ? { notify: true } : {}),
      releaseImages,
    });
    transferred = true;
    if (host.tracker.cancel(runId, 'Steered by user', observedTurn) !== 'requested') {
      host.pendingSteers.delete(runId);
      transferred = false;
      if (!req.itemId) host.tracker.removeQueuedPrompt(runId, itemId);
      return { ok: false, status: 409, error: 'Could not stop the active turn' };
    }
    return { ok: true, runId, queued: host.tracker.get(runId, false)?.queuedPrompts?.length ?? 1 };
  } finally { if (!transferred) for (const release of pins) release(); host.steeringRuns.delete(runId); }
}

export async function runHandoffFromUi(
  host: HandoffQueueHost,
  sourceRunId: string,
  req: LocalAgentHandoffRequest,
  _request?: Request,
): Promise<{ ok: true; runId: string; turn: number } | { ok: false; status: number; error: string }> {
  const source = host.tracker.get(sourceRunId, true);
  if (!source || source.resumeBlocked) return { ok: false, status: 404, error: 'Source run not found' };
  const blocker = host.tracker.deliveryBlocker(sourceRunId);
  if (blocker) return { ok: false, status: 409, error: blocker };
  if (host.tracker.requiresOriginalThread(sourceRunId))
    return { ok: false, status: 409, error: 'Recovery history incomplete. Requires the original thread.' };
  if (req.shareWorktree && source.verification) return { ok: false, status: 409, error: 'verification_checkout' };
  if (req.expectedTurn !== undefined && req.expectedTurn !== source.turns)
    return { ok: false, status: 409, error: 'selection_stale' };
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
  const fingerprint = routingConfigFingerprint(routing);
  try {
    using operation = host.sessionWork.begin(source.sessionId, sourceRunId);
    const statuses = await host.discovery.probeAll(localCfg, {
      route: { agent: req.targetAgent },
      signal: operation.signal,
      boundAgent: req.targetAgent,
      forceRefresh: true,
    });
    return await host.withWorktreeWrite(sourceRunId, async () => {
      const current = host.tracker.get(sourceRunId, false);
      if (req.shareWorktree && current?.worktree?.status === 'active') await verifyManagedWorktree(current.worktree);
      return commitHandoff(host, source, owner, req, statuses, fingerprint, operation.signal);
    });
  } catch (error) {
    return { ok: false, status: 409, error: error instanceof Error ? error.message : String(error) };
  }
}

async function commitHandoff(
  host: HandoffQueueHost,
  observed: LocalAgentRunSnapshot,
  owner: Agent | undefined,
  req: LocalAgentHandoffRequest,
  statuses: LocalAgentStatus[],
  fingerprint: string,
  signal: AbortSignal,
): ReturnType<typeof runHandoffFromUi> {
  const sourceRunId = observed.runId;
  const validateSource = () => {
    signal.throwIfAborted();
    const source = host.tracker.get(sourceRunId, true);
    if (!source || source.resumeBlocked || source.sessionArchived || host.tracker.deliveryBlocker(sourceRunId) || host.tracker.requiresOriginalThread(sourceRunId))
      throw new PreparationRefused('Source run is unavailable for handoff.');
    if (source.sessionId !== observed.sessionId || (owner && !host.root(owner)))
      throw new PreparationRefused('The owning session changed');
    if (isLocalAgentRunLive(source.phase) || !sameRunBinding(source, observed))
      throw new PreparationRefused('Source turn changed during handoff');
    checkDirectWorkspace(source);
    const worktree = source.worktree;
    // A separate request is not evidence that its instructions reached the successor.
    if (worktree && pendingPublication(worktree)) throw new PreparationRefused('publication_pending');
    if (req.shareWorktree && worktree?.status === 'handed_off')
      throw new PreparationRefused('The worktree has already been handed off. This request was not sent.');
    if (req.shareWorktree && ((worktree && host.tracker.hasWorktreeReader(sourceRunId, worktree.path)) ||
        worktree?.status !== 'active' || observed.worktree?.status !== 'active' ||
        observed.worktree.path !== worktree.path || observed.worktree.branch !== worktree.branch ||
        observed.worktree.directoryIdentity !== worktree.directoryIdentity ||
        host.tracker.list().some(run => run.runId !== sourceRunId && run.worktree?.status === 'active' &&
          (run.worktree.path === worktree.path || (worktree.directoryIdentity && run.worktree.directoryIdentity === worktree.directoryIdentity) ||
            (run.worktree.repoRoot === worktree.repoRoot && run.worktree.branch === worktree.branch)))))
      throw new PreparationRefused('Source no longer owns the requested active worktree');
    return source;
  };
  const source = validateSource();
  const worktree = source.worktree;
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
  const delivery = host.tracker.deliveryState(sourceRunId)!;
  const constraints = deliveryRequirements(delivery);
  checkWriteBoundary(constraints, writeBoundary);
  const approvalPolicy = turnApproval(req.targetAgent, localCfg, req.approvalPolicy, source.evidence?.approvalPolicy);
  if (source.evidence?.approvalPolicy && source.evidence.approvalPolicy !== 'auto' && approvalPolicy === 'auto')
    throw new PreparationRefused('The target cannot preserve the original approval policy.');
  const check = () => {
    if (routingConfigFingerprint(host.config()) !== fingerprint)
      throw new PreparationRefused('Routing policy changed during handoff.');
    host.checkParent(owner, writeBoundary, worktree?.repoRoot ?? effectiveCwd);
    host.checkExecutor(req.targetAgent, localCfg, targetStatus, writeBoundary, constraints, approvalPolicy);
  };
  check();
  const scenario = { workload: 'repository-code', depth: 'routine', focus: 'none', image: false, minContextTokens: 0 } as const;
  let selection;
  try {
    selection = selectLocalAgentTarget(localCfg, statuses, {
      ...(routing.scenarioRoutes && { scenarioRoutes: routing.scenarioRoutes }), ...(routing.effortProfile && { effortProfile: routing.effortProfile }),
      agent: req.targetAgent, category: source.category, approvalPolicy, writeBoundary, constraints,
      ...(req.accountId !== undefined ? { accountId: req.accountId } : {}),
      scenario,
      ...(req.model ? { requestedModel: req.model } : {}), ...(req.effort ? { requestedEffort: req.effort } : {}),
    });
  } catch (error) {
    return { ok: false, status: 400, error: error instanceof Error ? error.message : String(error) };
  }
  markRequested(selection);
  const { model: chosenModel, effort: chosenEffort, cliModel, cliEffort, selectionMode } = selection;
  const rule = scenarioRule(routing.scenarioRoutes, source.category);
  const roleProfile = resolveRoleProfile(routing.profiles, source.profileId, rule?.profile);
  const configDigest = resolveActiveRegistry(routing).configDigest;
  const decision = () => captureRouteDecision({ source: 'handoff', configDigest, category: source.category,
    rule, scenario, writeBoundary, constraints, request: { ...req, agent: req.targetAgent }, selection });
  const route = { routeSummary: selection.explanation.summary, ...(selection.accountId ? { accountId: selection.accountId } : {}) };

  const identity = directWorkspaceIdentity(transferredWorktree?.repoRoot ?? effectiveCwd);
  const binding = recoveryBinding(source, delivery, host.sessionContext);
  const result = host.tracker.turnResult(sourceRunId, source.turns ?? 1, true);
  const evidence = await recoveryEvidence(source, result?.response ?? source.response ?? source.responsePreview);
  const fastOpts = host.resolveCodexFastOptions(req.targetAgent, localCfg, targetStatus, chosenModel, selection.accountId);
  const opened = await host.openTurnBridge(signal, req.targetAgent, owner, localCfg, effectiveCwd, !effectiveAllowWrite,
    undefined, approvalPolicy, constraints, undefined, binding.bound, worktree?.repoRoot ?? effectiveCwd, roleProfile?.memoryMode);
  let admitted: string | undefined;
  try {
    const intro = [
      'You are taking over from ' + (source.agentLabel ?? source.agent ?? 'a local agent') + ' within current Host permissions.',
      transferredWorktree && 'Shared isolated worktree: ' + transferredWorktree.branch + '. Inspect existing edits and verify incomplete checks.',
      !transferredWorktree && worktree && 'The previous worktree is separate. Its edits may be absent here.',
    ].filter(Boolean).join('\n');
    const { prompt: handoffPrompt } = recoveryPrompts(source, delivery, req.prompt ?? '', evidence,
      opened.context, binding.bound, undefined, intro);
    if (transferredWorktree) await verifyManagedWorktree(transferredWorktree);
    validateSource();
    if (identity !== directWorkspaceIdentity(transferredWorktree?.repoRoot ?? effectiveCwd))
      throw new PreparationRefused('The target workspace changed during handoff.');
    binding.recheck();
    check();
    host.driver.checkAdmission(owner);
    const newRunId = host.tracker.start({
      ...(source.sessionId ? { sessionId: source.sessionId } : {}),
      background: true,
      category: source.category,
      ...(roleProfile ? { profileId: roleProfile.profileId, profileRevision: roleProfile.revision, memoryMode: roleProfile.memoryMode } : {}),
      description: source.description,
      prompt: req.prompt ?? '',
      readOnly: !effectiveAllowWrite,
      cwd: effectiveCwd,
      cwdIdentity: identity,
      ...(transferredWorktree ? { worktree: transferredWorktree } : {}),
      handoffFromRunId: sourceRunId,
      ...(transferredWorktree && source.deliveryGroup && { deliveryGroup: source.deliveryGroup }),
      ...(transferredWorktree && source.notifyCoordinator && { notifyCoordinator: true }),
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

    admitted = newRunId;
    if (roleProfile && opened.bridge?.hostToolNames) {
      host.tracker.updateMeta(newRunId, {
        memoryToolNames: opened.bridge.hostToolNames.filter(name => name.startsWith('mnemon_')),
      });
    }
    host.recordTurnContext(newRunId, 1, opened.context);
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

    const boundaryLine = transferredWorktree ? WORKTREE_BOUNDARY : READ_ONLY_BOUNDARY;
    const fullPrompt = [roleProfile ? roleProfilePrompt(roleProfile) : undefined, boundaryLine, handoffPrompt].filter(Boolean).join('\n\n');
    const targetCommand = targetStatus.command ?? '';
    void host.launchManagedTurn(owner, newRunId, 1, !!transferredWorktree && !!source.notifyCoordinator, async (runSignal) => {
      host.tracker.setPhase(
        newRunId,
        'running',
        `${formatLocalAgentLabel(req.targetAgent)} · ${chosenModel}${chosenEffort ? ` (${chosenEffort})` : ''} running…`,
      );
      runSignal.throwIfAborted();
      const { bridge, supplement, additionalReadRoots } = opened;
      const appliedPolicy = createLocalAgentPolicySnapshot({
        writeBoundary,
        approvalPolicy,
        cwd: effectiveCwd,
        additionalReadRoots: additionalReadRoots.filter(root => root !== opened.context.sessionReadRoot),
        systemInstructions: supplement,
      });
      const sysParts = [supplement].filter((s): s is string => Boolean(s));
      const execution = await host.runFreshTurn(newRunId, transferredWorktree, targetStatus, selection, { check, decision }, route, {
        ...(req.requireTaskReport ? { requireTaskReport: true } : {}),
        agent: req.targetAgent,
        ...(constraints.requiresMcpBridge && { requiresMcpBridge: true }),
        ...(constraints.requiresStrictReadOnly && { requiresStrictReadOnly: true }),
        ...(constraints.requiresImage && { requiresImage: true }),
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
        ...host.delegatedAccess(owner, req.targetAgent),
        timeoutMs: localCfg.timeoutSeconds * 1000,
        signal: runSignal,
        turnIndex: 1,
        ...fastOpts,
        ...(bridge ? { capabilityBridge: bridge } : {}),
      });
      host.tracker.updateMeta(newRunId, {
        appliedPolicy,
        ...(execution.continuationMode ? { continuationMode: execution.continuationMode } : {}),
        ...(execution.fastApplied !== undefined ? { fastApplied: execution.fastApplied } : {}),
      });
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
        ...(execution.pendingQuestion ? { pendingQuestion: execution.pendingQuestion } : {}),
        evidence: execution.evidence,
        response: execution.response,
      };
    }, opened.dispose);
    return { ok: true, runId: newRunId, turn: 1 };
  } catch (error) {
    await opened.dispose();
    if (admitted) host.tracker.finish(admitted, { phase: 'failed', error: 'Could not launch handoff.' }, 1);
    throw error;
  }
}
