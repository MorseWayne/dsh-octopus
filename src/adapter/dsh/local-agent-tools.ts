import { bridgeUsage } from './bridge-usage.ts';
import { holdMnemonTurn } from './goal-turn-hold.ts';
import { isMnemonReadOnlyTool, MNEMON_READ_ONLY_TOOLS, resolvePermittedBridgeToolNames } from '../../core/host-tool-policy.ts';
import { WorkspaceSessionWork } from './workspace-session-work.ts';
import { deliveryMember } from '../../core/delivery.ts';
import { deliveryDiff } from './delivery-publication.ts';
import { handleDelivery } from './dispatch/delivery.ts';
import { verificationBase } from './manual-merge.ts';
import { captureRouteDecision, type RouteDecision } from '../../core/route-decision.ts';
import { resolveRoutingConfig } from '../../core/routing-policy.ts';
import { ANALYSIS_HANDOFF } from '../../core/handoff.ts';
import { coordinatorPlanning, type sessionMode } from './coordinator-preset.ts';
import { sessionAccess } from './session-access.ts';
import { agyReadOnlyGuidance, availableOperations, requiredOperations, turnInputRequirements, unavailableOperations, workspaceRequirements } from '../../core/local-task-capabilities.ts';
import { LocalTurnFailure, taskReportPrompt } from '../../core/local-turn-receipt.ts';
import { AgentAdapterRegistry, resolveAdapterRegistry, type AdapterOptions } from '../agents/registry.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { nativeTitle } from '../../core/agent-sessions.ts';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { ToolStep } from '@deepseek-ai/dsh-tools';
import { DEFAULT_FALLBACK_CATEGORY_ID, resolveActiveRegistry, resolveDefaultCategoryId } from '../../core/active-registry.ts';
import type { ContextRunRef } from '../../core/delegation-context.ts';
import { buildCategoryPrompt, validateDelegateArgs } from '../../core/delegation.ts';
import { resolveRoleProfile, roleProfilePrompt, type RoleProfile } from '../../core/role-profiles.ts';
import {
  bindTurnDelegatedContext, openTurnContext, resolveInspectedWorktree,
  type BoundTurnContext, type ResolvedTurnDelegatedContext,
} from './delegation-context.ts';
import * as delegation from './delegation-context.ts';
import { deliveryRequirements } from './local-agent-delivery.ts';
import { pinExplicit, recoveryBinding, recoveryEvidence, recoveryPrompts } from './local-agent-recovery.ts';
import { SessionContextStore } from './session-context-store.ts';
import { IncompatibleEffortProfile, scenarioRule } from '../../core/scenario-routing.ts';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import {
  buildCodexResumePolicyNotice,
  canResumeLocalAgentRun,
  createLocalAgentPolicySnapshot,
  isEmptyCleanedWorktree,
  isWorktreeClosedForResume,
  isLocalAgentRunLive,
  type LocalAgentPolicySnapshot,
  type LocalAgentRunEvidence,
  type LocalAgentPreviewRequest, type LocalAgentStartRequest, type LocalAgentPreviewSelection, type LocalAgentRunSnapshot,
  type LocalAgentWorktreeInfo,
  type WorktreeCleanupRequest, type WorktreeCleanupResult,
  type SmartCleanupVerdict,
  type WorktreeStorageSnapshot, validateLocalAgentImages,
} from '../../core/local-agent-runs.ts';
import {
  isSensitivePathSegment,
  isSubpath,
  isWithinDirectory,
  type ProtectedRootOptions,
} from '../sandbox/paths.ts';
import {
  classifyWorkspaceRoot,
  isAncestorOfProtectedRoot,
  isCodexAccountPath,
  isInsideProtectedRoot,
  isWithinRoots,
} from '../sandbox/path-policy.ts';
import {
  createAgyAttemptTimer, type AgyAttemptTiming,
  executorInputRefusal, executorRefusal, manifestRefusal, missingManifestCapability,
  AccountModelUnsupportedError, AgyProjectLimitError, chooseAccount, confirmedUnavailable,
  localAgentEnabled, participatesInRoute,
  type LocalAgentSelectionResult,
  routeSummary,
  formatLocalAgentLabel,
  effectiveHostCapabilitiesConfig, hostMcpBridgeKind,
  effectiveLocalAgentsConfig, sessionStorageFor, inheritHostConfigFor,
  findModelInAgent,
  selectLocalAgentTarget, LocalCandidatesUnavailable,
  localTurnWriteBoundary, normalizeDelegatedApproval,
  type HostToolCatalogItem,
  type DelegatedApprovalPolicy,
  type TaskConstraints,
  type LocalAgentWritePolicy,
  type LocalAgentId,
  type LocalAgentStatus,
  type LocalAgentsConfig,
} from '../../core/local-agents.ts';
import { scenarioSchema } from '../../core/reviewed-routing.ts';
import { routingConfigFingerprint, type RoutingConfig } from '../../core/routing-policy.ts';
import { installedHostToolsCatalog, listShareableHostToolsCatalog, previewBridgeTools, startLocalAgentCapabilityBridge } from './local-agent-bridge.ts';
import { LocalAgentDiscovery } from './local-agent-discovery.ts';
import {
  type LocalAgentLiveControl,
  type LocalAgentBridgeBinding,
  type LocalAgentExecutionRequest,
  type LocalAgentExecutionResult,
  type LocalAgentStreamEvent,
} from './local-agent-executor.ts';
import { LocalAgentTurnDriver, type CompletedLocalTurn, type LocalExecutionPolicy } from './local-agent-turn-driver.ts';
import { LocalAgentRunTracker } from './local-agent-tracker.ts';
import type {
  LocalAgentHandoffRequest,
  LocalAgentQueueRequest,
  LocalAgentResumeOptions,
  LocalAgentRouteActions,
} from './local-agent-run-routes.ts';
import {
  createLocalAgentWorktree,
  discardLocalAgentWorktree,
  getLocalAgentWorktreeDiff,
  verifyManagedWorktree,
} from './local-agent-worktree.ts';
import { hostToolCoverage, type HostToolCoverage } from './reviewed-coverage.ts';
import {
  checkDirectWorkspace,
  checkRequiredBridgePolicy,
  checkWriteBoundary,
  directWorkspaceIdentity,
  loadImagePathsAsAttachments,
  markRequested,
  parseExplicitReadPaths,
  READ_ONLY_BOUNDARY,
  resolveWorkingDirectory,
  resumeBlocker,
  resumeBoundary,
  retainWorktree,
  sameRunBinding,
  turnApproval,
  WORKTREE_BOUNDARY,
} from './local-agent-inputs.ts';
import {
  presentLocalAgentBriefCall,
  presentLocalAgentBriefResult,
  presentLocalAgentCancelCall,
  presentLocalAgentCancelResult,
  presentLocalAgentDelegateCall,
  presentLocalAgentDelegateResult,
  presentLocalAgentResultCall,
  presentLocalAgentResultResult,
  presentLocalAgentStatusCall,
  presentLocalAgentStatusResult,
  presentLocalAgentWorktreeCall,
  presentLocalAgentWorktreeResult,
} from './local-agent-presenters.ts';
import { LocalAgentWorktreeMaintenance } from './local-agent-worktree-maintenance.ts';
import { buildLocalAgentRouteActions, type AnalyticsSource } from './dispatch/route-actions.ts';
import { runHandoffFromUi, runQueueActionFromUi, type PendingSteerEntry } from './dispatch/handoff-queue.ts';
import {
  installLocalAgentTools,
  LOCAL_AGENT_BRIEF_TOOL,
  LOCAL_AGENT_CANCEL_TOOL,
  LOCAL_AGENT_DELEGATE_TOOL,
  LOCAL_AGENT_RESULT_TOOL,
  LOCAL_AGENT_STATUS_TOOL,
  LOCAL_AGENT_WORKTREE_TOOL,
  LocalToolRegistry,
} from './dispatch/tool-registration.ts';

export {
  loadImagePathsAsAttachments,
  presentLocalAgentBriefCall,
  presentLocalAgentBriefResult,
  presentLocalAgentCancelCall,
  presentLocalAgentCancelResult,
  presentLocalAgentDelegateCall,
  presentLocalAgentDelegateResult,
  presentLocalAgentResultCall,
  presentLocalAgentResultResult,
  presentLocalAgentStatusCall,
  presentLocalAgentStatusResult,
  presentLocalAgentWorktreeCall,
  presentLocalAgentWorktreeResult,
  LOCAL_AGENT_BRIEF_TOOL,
  LOCAL_AGENT_DELEGATE_TOOL,
  LOCAL_AGENT_STATUS_TOOL,
  LOCAL_AGENT_RESULT_TOOL,
  LOCAL_AGENT_CANCEL_TOOL,
  LOCAL_AGENT_WORKTREE_TOOL,
};

function roleCapabilities(localCfg: LocalAgentsConfig, mode: RoleProfile['memoryMode'] | undefined) {
  const policy = effectiveHostCapabilitiesConfig(localCfg.hostCapabilities);
  if (mode !== 'disabled') return policy;
  // Individually opted-in tools must not restore a role's disabled memory access.
  return { ...policy, mnemonReadOnly: false, allowedTools: policy.allowedTools.filter(name => !isMnemonReadOnlyTool(name)) };
}

export type LocalAgentRunner = (request: LocalAgentExecutionRequest) => Promise<LocalAgentExecutionResult>;

type BridgeConstraints = Pick<TaskConstraints, 'requiresMcpBridge' | 'requiresStrictReadOnly'>;

type TurnRequest = Omit<LocalAgentExecutionRequest, 'onLiveControl' | 'onEvent'>;

interface LocalAgentAccess {
  config(): RoutingConfig;
  root(agent: Agent): boolean;
  mode?(agent: Agent): ReturnType<typeof sessionMode>;
  isAgy?(owner: Agent): boolean;
}

export class LocalAgentTools {
  private readonly ctx: Context;
  private readonly access: LocalAgentAccess;
  readonly adapterRegistry: AgentAdapterRegistry;
  readonly discovery: LocalAgentDiscovery;
  readonly tracker: LocalAgentRunTracker;
  readonly sessionContext: SessionContextStore;
  private readonly runner: LocalAgentRunner;
  private readonly stateDir: string | undefined;
  private readonly protectedRootsProvider: (() => ProtectedRootOptions) | undefined;
  private readonly worktreeBaseDir: string | undefined;
  private readonly registry = new LocalToolRegistry();
  private readonly lifetime = new AbortController();
  private readonly driver: LocalAgentTurnDriver;
  private readonly coverage: HostToolCoverage;
  private readonly pendingSteers = new Map<string, PendingSteerEntry>();
  private readonly steeringRuns = new Set<string>();
  private readonly sessionWork: WorkspaceSessionWork;
  private readonly liveControls = new Map<string, LocalAgentLiveControl>();
  private readonly maintenance: LocalAgentWorktreeMaintenance;
  private readonly analytics: AnalyticsSource | undefined;

  constructor(
    ctx: Context,
    access: LocalAgentAccess,
    dependencies?: AdapterOptions & {
      stateDir?: string;
      protectedRoots?: () => ProtectedRootOptions;
      discovery?: LocalAgentDiscovery;
      runner?: LocalAgentRunner;
      tracker?: LocalAgentRunTracker;
      analytics?: AnalyticsSource;
      policy?: LocalExecutionPolicy;
      coverage?: HostToolCoverage;
    },
  ) {
    this.ctx = ctx;
    this.sessionWork = new WorkspaceSessionWork(ctx, this.lifetime.signal);
    this.access = access;
    this.stateDir = dependencies?.stateDir;
    this.protectedRootsProvider = dependencies?.protectedRoots;
    this.sessionContext = new SessionContextStore(this.stateDir, id => this.sessionWork.bindings.namespace(id));
    const shared = dependencies?.discovery?.adapterRegistry;
    if (shared && dependencies?.adapterRegistry && shared !== dependencies.adapterRegistry) {
      throw new TypeError('Discovery and execution require the same adapter registry');
    }
    this.adapterRegistry = resolveAdapterRegistry({ ...dependencies, ...(shared ? { adapterRegistry: shared } : {}) });
    this.discovery = dependencies?.discovery ?? new LocalAgentDiscovery({ adapterRegistry: this.adapterRegistry, stateDir: this.stateDir });
    const storagePath = dependencies?.stateDir ? join(dependencies.stateDir, 'local-agent-runs.json') : undefined;
    this.worktreeBaseDir = dependencies?.stateDir ? join(dependencies.stateDir, 'worktrees') : undefined;
    this.tracker = dependencies?.tracker ?? new LocalAgentRunTracker({
      ...(storagePath ? { storagePath } : {}),
      onRunSettled: snapshot => {
        if (snapshot.worktree?.status !== 'active') return;
        if (!snapshot.worktree.agentMerge) this.scheduleRunWorktreeReconcile(snapshot.runId);
      },
      onRunEvicted: snapshot => {
        if (snapshot.worktree?.status === 'active' && !snapshot.worktree.agentMerge && !retainWorktree(snapshot)) {
          void this.reconcileEvictedWorktree(snapshot.worktree);
        }
      },
    });
    this.tracker.bindSessions(this.sessionWork, this.worktreeBaseDir);
    this.analytics = dependencies?.analytics;
    this.analytics?.store.backfillFromTracker(this.tracker);
    this.analytics?.store.attachTracker(this.tracker);
    this.runner = dependencies?.runner ?? (request => this.adapterRegistry.get(request.agent).executeTurn(request));
    this.coverage = dependencies?.coverage ?? hostToolCoverage(ctx);
    this.driver = new LocalAgentTurnDriver(this.tracker, owner => this.access.root(owner),
      dependencies?.policy ?? {}, text => this.ctx.logger.warn(text), owner => this.access.mode?.(owner) === 'coordinator');
    this.maintenance = new LocalAgentWorktreeMaintenance({
      ctx: this.ctx,
      tracker: this.tracker,
      stateDir: this.stateDir,
      worktreeBaseDir: this.worktreeBaseDir,
      lifetime: this.lifetime,
      pendingSteers: this.pendingSteers,
      steeringRuns: this.steeringRuns,
      config: () => this.access.config(),
      isRoot: owner => this.access.root(owner),
      writeGuard: id => this.sessionWork.writeGuard(id),
      verifyOwner: (runId, scope) => {
        const binding = scope.header && scope.inherited !== undefined
          ? this.sessionWork.bindings.fromHeader(scope.header, scope.inherited) : undefined;
        this.tracker.checkWriteOwner(runId, binding);
      },
      localConfig: () => this.localConfig(),
      checkParent: (owner, boundary, workspace) => this.checkParent(owner, boundary, workspace),
      runCleanupReview: (prompt, baseDir, window) => this.runCleanupReviewTurn(prompt, baseDir, window),
    });
  }

  private async runCleanupReviewTurn(prompt: string, baseDir: string, window: AbortSignal): Promise<string> {
    using _reservation = this.driver.reserveMaintenance();
    // Review runs must not evict persisted task history from the bounded tracker.
    const reviewer = new LocalAgentTools(this.ctx, this.access, {
      ...(this.stateDir ? { stateDir: this.stateDir } : {}),
      tracker: new LocalAgentRunTracker(),
      discovery: this.discovery,
      adapterRegistry: this.adapterRegistry,
      runner: this.runner,
    });
    try {
      const receipt = await reviewer.startPreparedTurn(
        'maintenance',
        {
          prompt,
          description: 'Read-only worktree cleanup review',
          cwd: baseDir,
          writeMode: 'read-only',
          requiresStrictReadOnly: true,
          requiresShell: true,
        },
        undefined,
        undefined,
        true,
        window,
      );
      const runId = String(receipt.runId);
      return await new Promise<string>((resolvePromise, reject) => {
        let unsubscribe = () => {};
        const finish = () => {
          const run = reviewer.tracker.get(runId, true);
          if (!run || isLocalAgentRunLive(run.phase)) return;
          unsubscribe();
          window.removeEventListener('abort', abort);
          resolvePromise(run.phase === 'completed'
            ? (reviewer.tracker.turnResult(runId, 1, true)?.response ?? run.response ?? '')
            : '');
        };
        const abort = () => {
          unsubscribe();
          reviewer.tracker.cancel(runId, 'Cleanup review cancelled');
          reject(window.reason);
        };
        unsubscribe = reviewer.tracker.subscribe(finish);
        window.addEventListener('abort', abort, { once: true });
        if (window.aborted) abort();
        else finish();
      });
    } finally {
      await reviewer.shutdown(false);
    }
  }

  listShareableHostTools(preferredOwner?: Agent, options?: { resolveOrigins: boolean }): HostToolCatalogItem[] {
    if (typeof this.ctx.tools?.getAll !== 'function') return [];
    const rootFor = (agent: Agent) => this.coverage.auditedRoot?.(agent);
    if (preferredOwner) return listShareableHostToolsCatalog(this.ctx, preferredOwner, rootFor(preferredOwner), options);
    const owners = (this.ctx.agents?.list?.() ?? []).filter(agent => this.access.root(agent));
    return installedHostToolsCatalog(this.ctx, owners, rootFor, options);
  }

  private isParentReadOnly(owner?: Agent): boolean {
    if (!owner) return false;
    if (this.coordinator(owner) && coordinatorPlanning(this.ctx, owner)) return true;
    const mode = (owner.ctx ?? this.ctx).get?.('sandboxPolicy')?.resolve({ session: owner.session })?.mode;
    return mode === 'read-only';
  }

  private delegatedAccess(owner?: Agent, agent?: LocalAgentId): Pick<LocalAgentExecutionRequest, 'hostFullAccess' | 'codexAutoReview'> {
    if (!owner) return {};
    const access = sessionAccess(this.ctx, owner);
    if (access.auto && agent === 'codex') return { codexAutoReview: true };
    return access.fullAccess ? { hostFullAccess: true } : {};
  }

  private protectedRootOptions(owner?: Agent): ProtectedRootOptions {
    const provided = this.protectedRootsProvider?.() ??
      (this.ctx.get?.('octopusProtectedRoots') as (() => ProtectedRootOptions) | undefined)?.();
    const { hostFullAccess } = this.delegatedAccess(owner);
    if (!provided) {
      return {
        ...(this.stateDir ? { stateDir: this.stateDir } : {}),
        ...(hostFullAccess ? { hostFullAccess: true } : {}),
      };
    }
    return {
      ...(this.stateDir && !provided.stateDir ? { stateDir: this.stateDir } : {}),
      ...provided,
      ...(hostFullAccess ? { hostFullAccess: true } : {}),
    };
  }

  private checkWorkspace(cwd: string, requireExisting = false) {
    const opts = this.protectedRootOptions();
    const effectiveStateDir = opts.stateDir ?? this.stateDir;
    const resolved = resolve(cwd);
    if (existsSync(resolved)) {
      const cls = classifyWorkspaceRoot(resolved, { ...opts, requirePhysical: false });
      if (cls === 'coordination-root') {
        throw new PreparationRefused(
          '当前目录包含受保护存储或范围过宽，不能直接作为子代理工作区。请显式指定安全的子项目目录 cwd（如具体仓库或项目子目录）后再派单。',
        );
      }
      if (cls === 'inside-protected') {
        if (isCodexAccountPath(cwd, effectiveStateDir, false)) {
          throw new PreparationRefused('Workspace overlaps protected Codex account storage. Choose a separate project directory.');
        }
        throw new PreparationRefused('目标目录位于受保护的账号凭据或内部存储目录内，请选择独立的项目目录。');
      }
      if (cls === 'system-root') {
        throw new PreparationRefused('不支持将系统根目录或系统目录作为子代理工作区，请指定具体的项目目录。');
      }
      if (cls === 'unverifiable') {
        throw new PreparationRefused('目标工作目录不可校验或不是目录，请指定真实存在的本地物理项目目录。');
      }
    } else {
      if (isCodexAccountPath(cwd, effectiveStateDir, true)) {
        throw new PreparationRefused('Workspace overlaps protected Codex account storage. Choose a separate project directory.');
      }
      if (isInsideProtectedRoot(resolved, opts)) {
        throw new PreparationRefused('目标目录位于受保护的账号凭据或内部存储目录内，请选择独立的项目目录。');
      }
      if (isAncestorOfProtectedRoot(resolved, opts)) {
        throw new PreparationRefused(
          '当前目录包含受保护存储或范围过宽，不能直接作为子代理工作区。请显式指定安全的子项目目录 cwd（如具体仓库或项目子目录）后再派单。',
        );
      }
      if (requireExisting) {
        throw new PreparationRefused('目标工作目录不存在或无法校验，请指定真实存在的本地物理项目目录。');
      }
    }
    if (isCodexAccountPath(cwd, effectiveStateDir, true))
      throw new PreparationRefused('Workspace overlaps protected Codex account storage. Choose a separate project directory.');
  }

  private checkBroadParentSubproject(parentRoot: string, workspace: string, opts: ProtectedRootOptions) {
    const resolvedParent = resolve(parentRoot);
    const resolvedWorkspace = resolve(workspace);
    let realParent: string;
    let realWorkspace: string;
    try {
      realParent = realpathSync.native(resolvedParent);
    } catch {
      throw new PreparationRefused('当前会话工作目录不可校验，请切换到有效的本地物理目录后重试。');
    }
    try {
      const lst = lstatSync(resolvedWorkspace);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        throw new PreparationRefused('子代理工作区 cwd 必须是真实物理目录，不允许软链接或非目录路径。请指定安全的子项目目录。');
      }
      realWorkspace = realpathSync.native(resolvedWorkspace);
      if (realWorkspace !== resolvedWorkspace) {
        throw new PreparationRefused('子代理工作区 cwd 包含软链接路径，已拒绝逃逸风险。请传入真实的物理子项目路径。');
      }
    } catch (err) {
      if (err instanceof PreparationRefused) throw err;
      throw new PreparationRefused('指定的子项目目录 cwd 不存在或不可访问，请传入真实存在的物理子项目目录。');
    }
    if (classifyWorkspaceRoot(realWorkspace, { ...opts, requirePhysical: true }) !== 'project') {
      throw new PreparationRefused(
        '当前会话目录包含受保护存储或范围过宽，不能授予整个宽根或敏感目录。请显式指定安全的子项目目录 cwd 后再派单。',
      );
    }
    if (!isSubpath(realWorkspace, realParent)) {
      throw new PreparationRefused('当前会话处于宽根协调模式，子代理 cwd 必须是当前目录下的物理子项目，不支持指向外部路径。');
    }
    const rel = relative(realParent, realWorkspace);
    const parts = rel.split(sep).filter(Boolean);
    if (!parts.length || parts.some(seg => seg === '.' || seg === '..' || seg.startsWith('.') || isSensitivePathSegment(seg))) {
      throw new PreparationRefused('指定的子目录包含隐藏或敏感路径段，不能作为子代理工作区。请选择普通项目子目录。');
    }
  }

  private coordinator(owner?: Agent) {
    const mode = owner && this.access.mode?.(owner);
    if (mode === 'unavailable') throw new PreparationRefused('Octopus preset mismatch. Start a new coordinator session.');
    return mode === 'coordinator';
  }

  private checkParent(owner: Agent | undefined, boundary: LocalAgentWritePolicy, workspace: string) {
    this.checkWorkspace(workspace);
    if (!owner) return;
    if (this.sessionWork.blocked(owner.id) || (this.ctx.get?.('sessionData') && !this.sessionWork.bindings.capture(owner.id)) ||
        !this.access.root(owner) || (owner.session?.id && owner.session.id !== owner.id) ||
        (this.ctx.agents?.get && this.ctx.agents.get(owner.id) !== owner))
      throw new PreparationRefused('The owning session changed.');
    if (this.ctx.get?.('workingDirectory')?.host?.(owner.session))
      throw new PreparationRefused('Local delegation requires a local session workspace.');
    const opts = this.protectedRootOptions();
    const parentRoot = resolveWorkingDirectory(this.ctx, owner);
    if (parentRoot && existsSync(resolve(parentRoot)) &&
        classifyWorkspaceRoot(resolve(parentRoot), { ...opts, requirePhysical: false }) === 'coordination-root') {
      this.checkBroadParentSubproject(parentRoot, workspace, opts);
    }
    const policy = (owner.ctx ?? this.ctx).get?.('sandboxPolicy')?.resolve({ session: owner.session });
    if (this.coordinator(owner) && boundary !== 'read-only') {
      if (!policy || coordinatorPlanning(this.ctx, owner)) throw new PreparationRefused('Only read-only delegation is available until the plan and workspace permit edits.');
    }
    if (!policy) return; // Hosts without the optional sandbox service retain the local policy.
    if (policy.sessionId && policy.sessionId !== owner.id)
      throw new PreparationRefused('The parent policy belongs to another session.');
    if (boundary === 'read-only' || policy.mode === 'danger-full-access') return;
    // Managed checkouts live in plugin storage. Authorize their source repository.
    if (policy.mode !== 'workspace-write' || !policy.workspaceRoot ||
        !isWithinRoots([workspace], policy.workspaceRoot, policy.additionalWritableRoots))
      throw new PreparationRefused('Delegated workspace is outside the parent write policy.');
  }

  private checkExecutor(agent: string, cfg: LocalAgentsConfig, status: LocalAgentStatus | undefined,
    boundary: LocalAgentWritePolicy, constraints?: TaskConstraints): asserts status is LocalAgentStatus {
    const adapter = this.adapterRegistry.get(agent);
    const manifest = this.adapterRegistry.manifest(agent)!;
    if (!localAgentEnabled(cfg, agent, manifest) || !status?.enabled || !status.available ||
        (status.signedIn === false && !status.accounts?.some(a => a.signedIn)))
      throw new PreparationRefused(`Local agent ${agent} is disabled or unavailable.`);
    if (adapter.requiresExecutable && !status.command)
      throw new PreparationRefused(`Local agent ${agent} has no executable path.`);
    const required = { ...constraints, writeMode: boundary };
    const refusal = executorRefusal(agent, manifest, boundary, required)
      ?? manifestRefusal(manifest, required, status)
      ?? (status.manifest && manifestRefusal(status.manifest, required, status));
    if (refusal) throw new PreparationRefused(refusal);
    if (constraints?.requiresMcpBridge) checkRequiredBridgePolicy(agent, cfg, manifest);
  }

  private agyTerminalOptions(agent: LocalAgentId, owner: Agent | undefined, localCfg: LocalAgentsConfig, inWorktree: boolean) {
    if (agent !== 'agy') return {};
    return { ...(owner ? { parentAgent: owner } : {}), agyPermissionReview: localCfg.agyPermissionReview === true, agyLiveTerminalPolicy: () => {
      const routing = this.access.config();
      const current = effectiveLocalAgentsConfig(routing.localAgents);
      return { active: !this.lifetime.signal.aborted && !!owner && this.access.root(owner) && current.agents.agy.enabled &&
          current.agents.agy.command === localCfg.agents.agy.command,
        allowWrite: inWorktree || current.writePolicy === 'workspace-write',
        reviewEnabled: current.agyPermissionReview === true };
    } };
  }

  private async runFreshTurn(runId: string, worktree: LocalAgentWorktreeInfo | undefined,
    status: LocalAgentStatus, selection: LocalAgentSelectionResult, policy: { check(): void; decision(): RouteDecision },
    route: { accountId?: string; routeSummary: string }, request: TurnRequest) {
    const { chosen, excluded } = selection.explanation;
    const triedAccounts = new Set<string>();
    const attempts: AgyAttemptTiming[] = [];
    let projectRetry: AgyProjectLimitError['retryAccounts'];
    for (;;) {
      request.signal.throwIfAborted();
      policy.check();
      let submitted = false;
      try {
        const retry = projectRetry;
        return await this.runTurn(runId, worktree, { ...request, ...route,
          ...(retry && { agyRetryEligible: id => retry().has(id) && !request.capabilityBridge?.hasToolRequest?.() }),
        }, false, attempts, () => { submitted = true; });
      } catch (err) {
        const projectLimit = err instanceof AgyProjectLimitError;
        if ((!projectLimit && (!(err instanceof AccountModelUnsupportedError) || err.beforePrompt !== true || submitted)) ||
            request.signal.aborted || request.resumeThreadId || request.turnIndex !== 1 ||
            !route.accountId || err.accountId !== route.accountId || err.model !== request.cliModel) throw err;
        if (projectLimit) {
          const evidence = this.tracker.get(runId, false)?.evidence;
          if (request.agent !== 'agy' || submitted !== (err.phase === 'native') || request.requireOriginalThread ||
              (worktree && (evidence?.changedFiles?.length !== 0 || evidence.changedFilesTruncated)) ||
              (request.capabilityBridge && request.capabilityBridge.hasToolRequest?.() !== false) ||
              request.capabilityBridge?.pendingQuestion?.() || !this.tracker.recordInitialAgyRejection(runId, err.accountId, err.phase)) throw err;
        }
        if (selection.accountPinned || projectRetry) throw err;
        if (projectLimit) {
          if (!err.retryAccounts) throw err;
          projectRetry = err.retryAccounts;
        }
        triedAccounts.add(err.accountId);
        if (!err.code) this.discovery.invalidate();
        const model = status.models.find(m => m.id === chosen.model);
        const eligible = projectRetry?.();
        const accounts = status.accounts?.filter(a => !triedAccounts.has(a.accountId) && (!eligible || eligible.has(a.accountId)));
        if (!model || !accounts?.length) throw err;
        // Revalidate the original policy and keep image requirements even without attachments.
        policy.check();
        const attached = !!request.images?.length;
        const next = chooseAccount({ ...status, accounts }, model, status.manifest, undefined, chosen.effort, [],
          attached, undefined, false, attached || !!request.requiresImage);
        if (!next?.accountId) throw err;
        if (request.agent === 'agy' && request.capabilityBridge && !request.capabilityBridge.rotateForRetry?.()) throw err;
        const reason = err.code === 'SIGNED_OUT' ? 'account-mismatch'
          : err.code === 'QUOTA_EXHAUSTED' ? 'account-exhausted' : 'account-unsupported';
        const detail = projectLimit ? 'Project spending limit reached' : err.code === 'SIGNED_OUT' ? 'Account signed out'
          : err.code === 'QUOTA_EXHAUSTED' ? 'Quota exhausted' : 'Model selection failed';
        excluded.unshift({ agent: chosen.agent, model: chosen.model, accountId: err.accountId, reason, detail });
        Object.assign(chosen, next);
        route.accountId = next.accountId;
        route.routeSummary = routeSummary(chosen, selection.selectionMode);
        // Publish the new binding and its evidence together, before the next attempt.
        this.tracker.updateMeta(runId, { ...route, routeDecision: policy.decision(), evidence: {
          accountId: next.accountId, approvalPolicy: request.approvalPolicy ?? 'auto',
          writeBoundary: worktree ? 'worktree' : request.allowWrite ? 'workspace-write' : 'read-only',
          ...(attempts.length && { agyAttemptTimings: [...attempts] }),
        } });
        this.tracker.upsertTranscript(runId, { id: `account-failover-${triedAccounts.size}`, kind: 'status',
          at: Date.now(), tone: 'warning', title: `${detail} on ${err.accountId}. Retrying on ${next.accountId}.` });
      }
    }
  }

  private recordTurnEvent(runId: string, event: LocalAgentStreamEvent): void {
    if (event.usage) this.tracker.updateMeta(runId, { usage: event.usage });
    if (event.usageOnly) return;
    this.driver.noteActivity(runId, {
      kind: event.kind,
      summary: event.summary,
      ...(event.transcript?.kind === 'tool' ? { toolStatus: event.transcript.status } : {}),
    });
    if (event.transcript && event.transcript.kind !== 'user') {
      this.tracker.upsertTranscript(runId, event.transcript);
    }
    this.tracker.appendEvent(runId, event.kind, event.summary, event.detail);
  }

  private async runTurn(runId: string, worktree: LocalAgentWorktreeInfo | undefined, request: TurnRequest, coldRecovery = false,
    attempts: AgyAttemptTiming[] = [], onSubmission?: () => void) {
    this.checkWorkspace(request.cwd, true);
    const approvalPolicy = request.approvalPolicy ?? (request.agyPermissionReview ? 'review' : 'auto');
    request.capabilityBridge?.checkGrants?.();
    const skillGrant = request.capabilityBridge?.skillGrant;
    if (skillGrant) request = { ...request, signal: AbortSignal.any([request.signal, skillGrant]) };
    request.signal.throwIfAborted();
    request.capabilityBridge?.startUsage?.();
    const evidence: LocalAgentRunEvidence = {
      ...(attempts.length && { agyAttemptTimings: [...attempts] }),
      ...(request.capabilityBridge?.hostToolNames && { sharedHostTools: [...request.capabilityBridge.hostToolNames] }),
      approvalPolicy, writeBoundary: worktree ? 'worktree' : request.allowWrite ? 'workspace-write' : 'read-only',
      ...(request.accountId ? { accountId: request.accountId } : {}),
      ...(request.resumeThreadId ? { threadId: request.resumeThreadId } : {}),
    };
    const requireTaskReport = request.requireTaskReport === true || (request.agent === 'agy' && request.allowWrite);
    this.tracker.updateMeta(runId, { evidence, requireTaskReport });
    if (requireTaskReport) {
      // The user prompt is delivered on native resume too (system instructions may be session-scoped).
      request = { ...request, requireTaskReport, prompt: request.prompt + '\n\n' + taskReportPrompt(runId, request.turnIndex ?? 1) };
    }
    if (request.coordinatorAnalysis) {
      request = { ...request, prompt: ANALYSIS_HANDOFF + '\n\n' + request.prompt };
    }
    if (worktree && request.agent === 'agy') await verifyManagedWorktree(worktree);
    const turn = request.turnIndex ?? 1;
    // A retry shares both runId and turn with the rejected account.
    let collecting = true;
    const isCurrent = () => collecting && !request.signal.aborted && this.tracker.isLiveTurn(runId, turn);
    let control: LocalAgentLiveControl | undefined;
    const clearControl = () => {
      if (control && this.liveControls.get(runId) === control) this.liveControls.delete(runId);
      control = undefined;
    };
    const cancel = () => {
      clearControl();
      request.capabilityBridge?.revoke?.();
    };
    request.signal.throwIfAborted();
    request.signal.addEventListener('abort', cancel, { once: true });
    // Candidates are local to this attempt, including account retries within a turn.
    let candidate: string | undefined;
    let sending = false;
    let confirmed = false;
    let observedExecution = false;
    const onPromptSending = () => {
      if (!isCurrent()) throw new PreparationRefused('Stale turn');
      onSubmission?.();
      this.tracker.promptSending(runId, turn);
      sending = true;
    };
    const confirm = (threadId?: string) => {
      onSubmission?.();
      this.tracker.confirmTurnPrompt(runId, turn, threadId);
      confirmed = true;
      if (threadId) evidence.threadId = threadId;
    };
    const timer = request.agent === 'agy' && request.accountId ? createAgyAttemptTimer() : undefined;
    try {
      const snapshot = this.tracker.get(runId, false);
      const nativeStorage = snapshot?.nativeStorage ?? 'shared';
      const localAgentsCfg = this.access.config().localAgents;
      const inheritHostConfig = request.agent === 'codex' || request.agent === 'agy'
        ? inheritHostConfigFor(localAgentsCfg, request.agent) : undefined;
      const archive = localAgentsCfg?.codexAutoArchive;
      const sessionTitle = request.agent === 'codex' && snapshot
        ? nativeTitle(snapshot.sessionTitle || snapshot.description, localAgentsCfg?.codexTitlePrefix) : '';
      this.tracker.assertRunPersisted(runId);
      const execution = await this.runner({
        ...request,
        cwd: request.cwd,
        nativeStorage,
        ...(inheritHostConfig !== undefined && { inheritHostConfig }),
        ...(this.stateDir && { stateDir: this.stateDir }),
        ...(request.agent === 'codex' && {
          autoArchive: archive ?? (nativeStorage === 'shared' && !request.accountId),
          hasQueuedPrompts: () => !!this.tracker.get(runId, false)?.queuedPrompts?.length,
        }),
        ...(sessionTitle && { sessionTitle }),
        approvalPolicy,
        inWorktree: worktree?.status === 'active',
        onPromptSending,
        onAgyPhase: phase => {
          // Timing belongs to this attempt, including teardown after cancellation.
          timer?.mark(phase);
          if (phase === 'recovery' || (phase === 'execution' && sending)) observedExecution = true;
          if (phase === 'execution') onPromptSending();
          else if (isCurrent() && (phase === 'activity' || phase === 'recovery')) onSubmission?.();
        },
        onLiveControl: handle => {
          if (!isCurrent()) return;
          if (!handle) return clearControl();
          observedExecution = true;
          onSubmission?.();
          control = handle;
          this.liveControls.set(runId, handle);
        },
        onEvent: event => {
          if (!isCurrent()) return;
          if (request.requireOriginalThread && event.threadId && event.threadId !== request.resumeThreadId)
            throw new PreparationRefused('Repair requires the original thread.');
          if (!confirmed && event.threadId) candidate = event.threadId;
          const activity = event.kind === 'message' || event.kind === 'thinking' ||
            event.kind === 'tool' || event.agyTerminalRequested;
          if (activity || event.usage || event.changedFiles || event.promptAccepted) observedExecution = true;
          // Keep the conservative retry barrier even when activity could be replay.
          if (event.usage || activity) onSubmission?.();
          if (!confirmed && (event.promptAccepted || (sending && activity && !event.usageOnly && event.transcript?.kind !== 'user')))
            confirm(candidate);
          if (event.adapterEvidence) evidence.adapterEvidence = { [request.agent]: event.adapterEvidence };
          if (request.agent === 'agy' && !request.allowWrite && !worktree && (event.threadId || event.agyTerminalRequested || event.agyCliVersion)) {
            const probe = evidence.agyReadOnlyProbe ??= { observedTerminalRequest: false };
            if (event.agyTerminalRequested) probe.observedTerminalRequest = true;
            if (typeof event.agyCliVersion === 'string' && event.agyCliVersion.length <= 48 &&
                /^v?\d+(?:\.\d+){1,4}(?:-(?:alpha|beta|rc|dev)(?:[.-]?\d+)?)?$/.test(event.agyCliVersion)) probe.cliVersion = event.agyCliVersion;
          }
          this.recordTurnEvent(runId, event);
        },
      });
      if (execution.changedFiles) {
        evidence.changedFiles = execution.changedFiles.slice(0, 256);
        if (execution.changedFiles.length > 256) evidence.changedFilesTruncated = true;
      }
      if (request.requireOriginalThread && ((execution.threadId && execution.threadId !== request.resumeThreadId) ||
          (execution.continuationMode && execution.continuationMode !== 'resumed_thread')))
        throw new PreparationRefused('Repair requires the original thread.');
      if (!isCurrent()) throw new PreparationRefused('Stale turn');
      if (!confirmed) confirm(execution.threadId ?? candidate);
      else if (execution.threadId && !candidate) {
        evidence.threadId = execution.threadId;
        this.tracker.updateMeta(runId, { threadId: execution.threadId });
      }
      evidence.continuationMode = coldRecovery ? 'restarted_with_history'
        : execution.continuationMode ?? (request.resumeThreadId ? 'resumed_thread' : 'new_thread');
      if (execution.resumedVia) evidence.resumedVia = execution.resumedVia;
      const pendingQuestion = request.capabilityBridge?.pendingQuestion?.() ?? execution.pendingQuestion;
      return {
        ...execution,
        ...(evidence.threadId && { threadId: evidence.threadId }),
        ...(pendingQuestion ? { pendingQuestion } : {}),
        continuationMode: evidence.continuationMode,
        evidence,
      };
    } catch (err) {
      // Invalidate stale observations even for bound or already submitted turns.
      // Only runFreshTurn can authorize a different account.
      if ((err instanceof AccountModelUnsupportedError || err instanceof LocalTurnFailure) &&
          (err.code === 'SIGNED_OUT' || err.code === 'QUOTA_EXHAUSTED'))
        this.discovery.invalidateAgent(request.agent);
      if (err instanceof AgyProjectLimitError && (sending !== (err.phase === 'native') || confirmed || observedExecution || !isCurrent()))
        throw new LocalTurnFailure('upstream', err.message);
      throw err;
    } finally {
      collecting = false;
      request.signal.removeEventListener('abort', cancel);
      clearControl();
      if (timer) {
        attempts.push(timer.finish());
        evidence.agyAttemptTimings = [...attempts];
      }
      if (worktree?.status === 'active') {
        try {
          if (request.agent === 'agy') await verifyManagedWorktree(worktree);
          const diff = await getLocalAgentWorktreeDiff(runId, worktree, { mode: 'summary' });
          evidence.changedFiles = diff.files.slice(0, 256).map(file => file.path);
          if (diff.files.length > 256 || diff.truncated) evidence.changedFilesTruncated = true;
        } catch { /* An absent list means change inspection was unavailable. */ }
      }
      if (this.tracker.isLiveTurn(runId, turn)) this.tracker.updateMeta(runId, { evidence });
    }
  }

  private resolveCodexFastOptions(
    agentId: LocalAgentId,
    localCfg: LocalAgentsConfig,
    chosenStatus: LocalAgentStatus | undefined,
    modelId: string,
    accountId?: string,
    explicitFast?: boolean,
  ): { fastMode?: boolean; modelSupportsFastTier?: boolean } {
    if (agentId !== 'codex') {
      if (explicitFast !== undefined && agentId !== 'agy') {
        throw new PreparationRefused(`${formatLocalAgentLabel(agentId)} does not support fast mode.`);
      }
      return {};
    }
    const fastMode = explicitFast !== undefined ? explicitFast : localCfg.agents.codex.fastMode;
    const catalogHasTiers = Boolean(chosenStatus?.models.some(m => Array.isArray(m.serviceTiers)));
    const matched = chosenStatus ? findModelInAgent(chosenStatus, modelId)?.entry : undefined;
    const account = chosenStatus?.accounts?.find(a => accountId === undefined ? a.implicit : a.accountId === accountId);
    const modelSupportsFastTier = account?.modelCapabilities
      ? account.modelCapabilities[matched?.id ?? modelId]?.fastTier
      : catalogHasTiers ? Boolean(matched?.serviceTiers?.includes('priority')) : undefined;
    return {
      ...(fastMode !== undefined ? { fastMode } : {}),
      ...(modelSupportsFastTier !== undefined ? { modelSupportsFastTier } : {}),
    };
  }

  private recordTurnContext(runId: string, turn: number, { built, sessionReadRoot }: ResolvedTurnDelegatedContext): void {
    if (!built) return;
    this.tracker.stageTurnContext(runId, turn, built.summary, built.statusSummary, !!sessionReadRoot);
  }

  private async withTurnCapabilityBridge<T>(
    signal: AbortSignal,
    executor: LocalAgentId,
    owner: Agent | undefined,
    localCfg: LocalAgentsConfig,
    cwd: string,
    readOnlyRun: boolean,
    explicitReadPaths: readonly string[] | undefined,
    fn: (bridge: LocalAgentBridgeBinding | undefined, supplement: string | undefined, additionalReadRoots: readonly string[], context: ResolvedTurnDelegatedContext) => Promise<T>,
    approvalPolicy?: DelegatedApprovalPolicy,
    constraints: BridgeConstraints = {},
    originatingStep?: ToolStep,
    opened?: Awaited<ReturnType<LocalAgentTools['openTurnBridge']>>,
    bound?: BoundTurnContext,
    parentWorkspace?: string,
    roleMemoryMode?: RoleProfile['memoryMode'],
  ): Promise<T> {
    const capabilities = opened ?? await this.openTurnBridge(
      signal, executor, owner, localCfg, cwd, readOnlyRun, explicitReadPaths, approvalPolicy, constraints, originatingStep, bound, parentWorkspace,
      roleMemoryMode);
    try {
      const { bridge, supplement, additionalReadRoots, context } = capabilities;
      return await fn(bridge, supplement, additionalReadRoots, context);
    } finally {
      if (!opened) await capabilities.dispose();
    }
  }

  private async openTurnBridge(signal: AbortSignal, executor: LocalAgentId, owner: Agent | undefined, localCfg: LocalAgentsConfig,
    cwd: string, readOnlyRun: boolean, explicitReadPaths?: readonly string[], approvalPolicy?: DelegatedApprovalPolicy,
    constraints: BridgeConstraints = {}, originatingStep?: ToolStep, bound?: BoundTurnContext, parentWorkspace?: string,
    roleMemoryMode?: RoleProfile['memoryMode']) {
    const { requiresMcpBridge, requiresStrictReadOnly } = constraints;
    const adapter = this.adapterRegistry.get(executor);
    const manifest = adapter.manifest;
    const supportsReadRoots = manifest.supportsAdditionalReadRoots === true;
    this.checkWorkspace(cwd);
    const bridgeKind = hostMcpBridgeKind(executor, manifest);
    const refusal = executorInputRefusal(executor, manifest, turnInputRequirements(undefined, explicitReadPaths));
    if (refusal) throw new PreparationRefused(refusal);
    const readOnlyOps = availableOperations(executor, manifest.workspaceOperations, true, normalizeDelegatedApproval(approvalPolicy) === 'file-only');
    const shellAccess = readOnlyOps.includes('requiresShell');
    const mountable = Boolean(owner && supportsReadRoots && this.stateDir &&
      !isWithinDirectory(resolve(this.stateDir), resolve(parentWorkspace ?? cwd)) &&
      !isWithinDirectory(resolve(this.stateDir), resolve(cwd)));
    const run = (bridge?: Awaited<ReturnType<typeof startLocalAgentCapabilityBridge>>) => {
      if (requiresMcpBridge && !bridge) throw new PreparationRefused('Required MCP bridge is unavailable.');
      const explicit = explicitReadPaths ?? [];
      const context = openTurnContext(this.sessionContext, bound, mountable, cwd, explicit,
        supportsReadRoots ? bridge?.skillReadRoots ?? [] : [], this.protectedRootOptions(owner));
      const release = () => {
        try { context.release?.(); } catch { this.ctx.logger?.warn?.('Could not remove delegated context view.'); }
      };
      try {
        const supplement = [
          executor === 'agy' && readOnlyRun
            ? agyReadOnlyGuidance(resolve(cwd), shellAccess, bridge, {
                explicitPaths: explicit,
                hasSkillRoots: context.hasSkillRoots,
                ...(context.sessionReadRoot && { contextDir: context.sessionReadRoot }),
              })
            : undefined,
          bridge?.buildCapabilityPromptSupplement(),
        ].filter(Boolean).join('\n');
        let disposal: Promise<void> | undefined;
        const dispose = () => disposal ??= Promise.resolve().then(async () => {
          release();
          await bridge?.dispose().catch(() => {});
        });
        return { bridge, supplement: supplement || undefined, additionalReadRoots: context.additionalReadRoots, context, dispose };
      } catch (error) {
        release();
        throw error;
      }
    };
    if (bridgeKind !== 'shared') {
      if (requiresMcpBridge) throw new PreparationRefused(`${manifest.label} has no compatible host tool bridge.`);
      return run();
    }
    const policy = roleCapabilities(localCfg, roleMemoryMode);
    if (!policy.enabled || typeof this.ctx.tools?.getAll !== 'function') {
      return await run();
    }
    let bridge: Awaited<ReturnType<typeof startLocalAgentCapabilityBridge>> | undefined;
    try {
      const session = owner?.session;
      const command = localCfg.agents[executor]?.command;
      const authTarget = parentWorkspace ?? cwd;
      bridge = await startLocalAgentCapabilityBridge({
        ctx: this.ctx,
        ...(owner && this.coordinator(owner) && { executor }),
        ...(owner ? { agent: owner, enableAskCoordinator: true } : {}),
        cwd,
        coverage: this.coverage, preparationSignal: signal,
        policy,
        readOnlyRun,
        strictReadOnly: requiresStrictReadOnly === true,
        ...(originatingStep && { originatingStep }),
        lifetime: this.lifetime.signal,
        livePolicy: () => {
          const current = effectiveLocalAgentsConfig(this.access.config().localAgents);
          const liveManifest = this.adapterRegistry.manifest(executor);
          if (owner?.session !== session ||
              !localAgentEnabled(current, executor, liveManifest) || current.agents[executor]?.command !== command ||
              hostMcpBridgeKind(executor, liveManifest) !== 'shared') return;
          // Revalidate parent authority against the source repository (`repoRoot`) for managed worktrees,
          // while separately checking the checkout path itself.
          this.checkParent(owner, 'read-only', authTarget);
          if (authTarget !== cwd) this.checkWorkspace(cwd);
          return roleCapabilities(current, roleMemoryMode);
        },
      });
    } catch (err) {
      signal.throwIfAborted();
      this.ctx.logger?.warn?.(`Could not start per-run DSH capability bridge: ${err instanceof Error ? err.message : String(err)}`);
      return await run();
    }
    if (bridge.hostToolsCount === 0) {
      await bridge.dispose().catch(() => {});
      return await run();
    }
    try {
      return run(bridge);
    } catch (err) {
      await bridge.dispose().catch(() => {});
      throw err;
    }
  }

  private launchManagedTurn(
    owner: Agent | undefined,
    runId: string,
    turn: number,
    notify: boolean,
    work: (signal: AbortSignal) => Promise<CompletedLocalTurn>,
    foreground?: AbortSignal,
    dispose?: () => Promise<void>,
  ): Promise<CompletedLocalTurn> {
    const operation = this.sessionWork.begin(owner?.id, runId);
    const settled = (success: boolean) => {
      operation[Symbol.dispose]();
      if (!operation.signal.aborted) this.afterTurnSettled(owner, runId, turn, success);
    };
    try {
      const done = this.driver.launch(owner, runId, turn, notify, work, foreground, dispose, operation.signal);
      void done.then(
        payload => settled(payload.receipt?.acceptance !== 'incomplete' && payload.receipt?.delivery !== 'missing'),
        () => settled(false),
      );
      return done;
    } catch (error) {
      operation[Symbol.dispose]();
      throw error;
    }
  }

  private afterTurnSettled(owner: Agent | undefined, runId: string, turn: number, succeeded: boolean): void {
    const settledSnap = this.tracker.get(runId, false);
    if (settledSnap?.turns !== turn) return;
    if (this.tracker.deliveryBlocker(runId) || this.lifetime.signal.aborted || (owner && !this.access.root(owner))) {
      if (settledSnap.queuedPrompts?.length) this.tracker.setQueuePaused(runId, true);
      this.pendingSteers.get(runId)?.releaseImages?.();
      this.pendingSteers.delete(runId);
      return;
    }

    // 1) A pending steer request takes priority right after the interrupted turn settles.
    const steer = this.pendingSteers.get(runId);
    if (steer) {
      this.pendingSteers.delete(runId);
      const latest = this.tracker.get(runId, false);
      if (!latest || !canResumeLocalAgentRun(latest)) {
        try {
          if (latest) this.tracker.setQueuePaused(runId, true);
          this.tracker.upsertTranscript(runId, {
            id: `steer-skipped-${Date.now()}`,
            kind: 'status',
            at: Date.now(),
            title: 'Could not steer run because it is no longer resumable',
            tone: 'warning',
          });
        } finally { steer.releaseImages?.(); }
        return;
      }
      void this.resumeRunFromUi(runId, steer.prompt, {
        expectedTurn: turn,
        ...(steer.images?.length ? { images: steer.images } : {}),
        ...(steer.model ? { model: steer.model } : {}),
        ...(steer.effort ? { effort: steer.effort } : {}),
      }, steer.itemId, steer.notify).then(result => {
        if (!result.ok) this.tracker.setQueuePaused(runId, true);
      }).finally(() => steer.releaseImages?.());
      return;
    }

    const latest = this.tracker.get(runId, false);
    if (!latest) return;
    if (!latest.queuedPrompts?.length) {
      if (latest.worktree?.status === 'active') {
        this.scheduleRunWorktreeReconcile(runId);
      }
      return;
    }

    // 2) On failure or manual stop, pause queued prompts so they never run blindly into an error.
    if (!succeeded) {
      this.tracker.setQueuePaused(runId, true);
      this.tracker.upsertTranscript(runId, {
        id: `queue-paused-${Date.now()}`,
        kind: 'status',
        at: Date.now(),
        title: `Queued follow-ups paused (${latest.queuedPrompts.length} waiting)`,
        tone: 'warning',
      });
      if (latest.worktree?.status === 'active') {
        this.scheduleRunWorktreeReconcile(runId);
      }
      return;
    }

    // 3) On clean completion, pause queue if awaiting coordinator reply, otherwise auto-drain the next queued prompt.
    if (latest.pendingQuestion) {
      this.tracker.setQueuePaused(runId, true);
      if (latest.worktree?.status === 'active') {
        this.scheduleRunWorktreeReconcile(runId);
      }
      return;
    }
    if (latest.queuePaused || !canResumeLocalAgentRun(latest)) {
      if (latest.worktree?.status === 'active') {
        this.scheduleRunWorktreeReconcile(runId);
      }
      return;
    }
    const next = latest.queuedPrompts[0];
    if (!next) return;
    void this.resumeRunFromUi(runId, next.prompt, {
      expectedTurn: turn,
      ...(next.images?.length ? { images: next.images } : {}),
      ...(next.model ? { model: next.model } : {}),
      ...(next.effort ? { effort: next.effort } : {}),
    }, next.id, next.notify).then(result => {
      if (!result.ok && this.tracker.get(runId, false)?.queuedPrompts?.some(item => item.id === next.id))
        this.tracker.setQueuePaused(runId, true);
    });
  }

  private matchesAccount(run: LocalAgentRunSnapshot, requested: string | undefined) {
    return requested === undefined || requested === run.accountId ||
      (run.accountId === undefined && !!run.agent && requested === this.adapterRegistry.manifest(run.agent)?.implicitAccountId);
  }

  private async prepareContinuation(run: LocalAgentRunSnapshot, owner: Agent | undefined,
    options: LocalAgentResumeOptions, signal: AbortSignal, toolCoordinator?: boolean, _skill = false, forceRefresh = true) {
    const agent = run.agent;
    if (!agent || !this.adapterRegistry.manifest(agent))
      throw new PreparationRefused('The original local agent is unavailable.');
    if (run.resumeBlocked || run.sessionId !== owner?.id || (!owner && this.adapterRegistry.get(agent).requiresParent))
      throw new PreparationRefused('Open the owning session before resuming this run.');
    if (!this.matchesAccount(run, options.accountId) ||
        (run.accountId !== undefined && !run.accountId.trim()) ||
        (run.evidence?.accountId !== undefined && run.evidence.accountId !== run.accountId))
      throw new PreparationRefused('Cannot switch account on an in-place resume; use handoff instead.');
    const routing = this.access.config();
    const fingerprint = routingConfigFingerprint(routing);
    const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
    const roleProfile = resolveRoleProfile(routing.profiles, run.profileId, run.profileId);
    const storage = run.nativeStorage ?? 'shared';
    if (storage !== 'shared' && storage !== 'isolated') throw new PreparationRefused('Invalid original session storage.');
    const discovery = storage === sessionStorageFor(localCfg, agent, run.accountId)
      ? this.discovery : this.discovery.forHistoricalRun();
    if (agent === 'codex' && !run.accountId) localCfg.codexSessionStorage = storage;
    const boundary = resumeBoundary(run);
    const approval = turnApproval(agent, localCfg, options.approvalPolicy, run.evidence?.approvalPolicy);
    const workspace = run.worktree?.repoRoot ?? run.cwd;
    const model = options.model ?? run.model ?? run.cliModel;
    if (!run.threadId && !isLocalAgentRunLive(run.phase) && (!model || !workspace))
      throw new PreparationRefused('Cold recovery requires the original model and workspace. Start a new task or hand off explicitly.');
    if (!workspace && boundary !== 'read-only')
      throw new PreparationRefused('The original writable workspace is unavailable.');
    const cwd = run.worktree?.path ?? workspace ?? resolveWorkingDirectory(this.ctx, owner);
    const inherited = deliveryRequirements(this.tracker.deliveryState(run.runId)!, options.constraints);
    const constraints = { ...inherited, ...turnInputRequirements(options.images, options.readPaths),
      requiresResume: !!run.threadId || !!inherited.requiresResume,
      ...(options.images?.length && { requiresImage: true }) };
    let status: LocalAgentStatus | undefined;
    const checkPolicy = () => {
      signal.throwIfAborted();
      if (routingConfigFingerprint(this.access.config()) !== fingerprint)
        throw new PreparationRefused('Routing policy changed during preflight.');
      checkDirectWorkspace(run);
      if (toolCoordinator !== undefined && this.coordinator(owner) !== toolCoordinator)
        throw new PreparationRefused('Session mode changed. Refresh the available tools.');
      if (!localAgentEnabled(localCfg, agent, this.adapterRegistry.manifest(agent)))
        throw new PreparationRefused('Current routing policy does not allow resuming this local agent.');
      if (boundary === 'workspace-write' && localCfg.writePolicy !== 'workspace-write')
        throw new PreparationRefused('Current policy no longer allows direct workspace writes.');
      checkWriteBoundary(constraints, boundary);
      if (boundary === 'worktree' && (!run.worktree || isWorktreeClosedForResume(run.worktree))) {
        throw new PreparationRefused('Worktree resume requires an active worktree.');
      }
      this.checkParent(owner, boundary, workspace ?? cwd);
      this.checkRequiredOperations(agent, boundary, approval, constraints, status);
      if (constraints.requiresMcpBridge) {
        checkRequiredBridgePolicy(agent, localCfg, this.adapterRegistry.manifest(agent));
      }
    };
    const recheck = () => {
      const current = this.tracker.get(run.runId, false);
      if (!current || !sameRunBinding(current, run))
        throw new PreparationRefused('The original turn or workspace changed during preflight.');
      checkPolicy();
    };
    recheck();
    let statuses = await discovery.probeAll(localCfg, { signal, route: { agent }, boundAgent: agent, forceRefresh });
    status = statuses.find(s => s.id === agent);
    if (!forceRefresh && (!status?.available || (model && !status.models.some(m => m.id === model)))) {
      statuses = await discovery.probeAll(localCfg, { signal, route: { agent }, boundAgent: agent, forceRefresh: true });
      status = statuses.find(s => s.id === agent);
    }
    recheck();
    this.checkExecutor(agent, localCfg, status, boundary, constraints);
    // Older native threads may have no catalog metadata. Never choose a new
    // model or account for them merely because today's routing rule has one.
    const implicit = status.accounts?.find(a => a.implicit);
    if (!model && (run.accountId || (status.accounts && !this.adapterRegistry.manifest(agent)?.anonymousWithExplicitKeys &&
        (!implicit || implicit.signedIn === false || implicit.quotaState === 'exhausted')) || options.effort || constraints.requiresImage))
      throw new PreparationRefused('The original model is unavailable.');
    const effort = options.effort ?? (!options.model ? (run.effort ?? run.cliEffort) : undefined);
    const selection = model ? selectLocalAgentTarget(localCfg, statuses, {
      agent, category: run.category, requestedModel: model, writeBoundary: boundary, approvalPolicy: approval,
      ...(routing.effortProfile && { effortProfile: routing.effortProfile }),
      ...(run.accountId ? { accountId: run.accountId } : { implicitOnly: true }), ...(effort && { requestedEffort: effort }),
      ...this.selectionManifests(statuses), constraints,
      scenario: { workload: 'repository-code', depth: 'routine', focus: 'none', image: !!constraints.requiresImage, minContextTokens: 0 },
    }) : undefined;
    if (selection?.accountId !== run.accountId) throw new PreparationRefused('Cannot change account on resume.');
    if (run.cliModel && !options.model && !options.effort && selection?.cliModel !== run.cliModel)
      throw new PreparationRefused('The original model binding changed. Select the model explicitly or hand off.');
    const displayModel = selection?.model ?? '';
    const displayEffort = selection?.effort ?? null;
    const fastOpts = this.resolveCodexFastOptions(agent, localCfg, status, displayModel, selection?.accountId, options.fast);
    // Revalidating the existing binding is not a new one-time choice.
    const summary = !options.model && !options.effort && run.routeDecision && run.routeSummary
      ? run.routeSummary : selection?.explanation.summary;
    const route = { ...(summary && { routeSummary: summary }), ...(run.accountId && { accountId: run.accountId }) };
    const evidence: LocalAgentRunEvidence = { approvalPolicy: approval, writeBoundary: boundary,
      ...(run.accountId && { accountId: run.accountId }), ...(run.threadId && { threadId: run.threadId }) };
    const checkExecutor = () => this.checkExecutor(agent, localCfg, status, boundary, constraints);
    return { agent, owner, cwd, localCfg, roleProfile, status, boundary, approval, evidence, constraints, route, displayModel, displayEffort,
      cliModel: selection?.cliModel ?? '', cliEffort: selection?.cliEffort, fastOpts, checkPolicy,
      recheck: () => { recheck(); checkExecutor(); } };
  }

  private async executeResumedTurn(
    existing: LocalAgentRunSnapshot, prompts: ReturnType<typeof recoveryPrompts>, turn: number, runSignal: AbortSignal,
    options: LocalAgentResumeOptions, plan: Awaited<ReturnType<LocalAgentTools['prepareContinuation']>>,
    capabilities: Awaited<ReturnType<LocalAgentTools['openTurnBridge']>>,
    resumeBaseline: {
      previousPolicy: LocalAgentPolicySnapshot | undefined;
      fallbackLegacy: Parameters<typeof buildCodexResumePolicyNotice>[3];
    },
  ): Promise<CompletedLocalTurn> {
    const { runId } = existing;
    const { owner, agent, localCfg, roleProfile, status: chosenStatus, displayModel, displayEffort, cliModel, cliEffort,
      fastOpts, route, approval: resumeApprovalPolicy } = plan;
    const { bridge, supplement, additionalReadRoots } = capabilities;
    using memory = owner && existing.turnCallId && bridge?.memoryGrant
      ? holdMnemonTurn(this.ctx, owner, runSignal, this.lifetime.signal) : undefined;
    memory?.bind(bridge?.memoryGrant);
    if (roleProfile) this.tracker.updateMeta(runId, {
      memoryToolNames: bridge?.hostToolNames?.filter(isMnemonReadOnlyTool) ?? [],
    });
    plan.checkPolicy();
    const effectiveCwd = existing.worktree?.path ?? plan.cwd;
    const effectiveAllowWrite = plan.boundary !== 'read-only';
    const cold = !existing.threadId;
    const { prompt, fallbackHistoryContext, requireOriginalThread } = prompts;
    if (cold) {
      this.tracker.updateMeta(runId, { continuationMode: 'restarted_with_history' });
      this.tracker.upsertTranscript(runId, { kind: 'status', id: `cold-recovery-${turn}`, at: Date.now(),
        title: 'In-place cold recovery on a fresh thread', detail: effectiveCwd });
    }
    const wrappedPrompt = [
      roleProfile ? roleProfilePrompt(roleProfile) : undefined,
      effectiveAllowWrite ? undefined : READ_ONLY_BOUNDARY,
      prompt,
    ].filter(Boolean).join('\n\n');
    const label = `${formatLocalAgentLabel(agent, existing.agentLabel)} · ${displayModel}${displayEffort ? ` (${displayEffort})` : ''} (turn ${turn}) running…`;
    this.tracker.setPhase(runId, 'running', label, false);
    this.driver.noteActivity(runId, { kind: 'phase', summary: label });

    runSignal.throwIfAborted();
    const sysParts = [existing.worktree?.status === 'active' ? WORKTREE_BOUNDARY : undefined, supplement]
      .filter((s): s is string => Boolean(s));
    const currentPolicy = createLocalAgentPolicySnapshot({
      writeBoundary: plan.boundary,
      approvalPolicy: resumeApprovalPolicy,
      cwd: effectiveCwd,
      additionalReadRoots,
      systemInstructions: supplement,
    });
    const policyUpdateNotice = agent === 'codex' && !cold
      ? buildCodexResumePolicyNotice(
        resumeBaseline.previousPolicy,
        currentPolicy,
        supplement,
        resumeBaseline.fallbackLegacy,
      )
      : undefined;
    const execution = await this.runTurn(runId, existing.worktree, {
      approvalPolicy: resumeApprovalPolicy,
      ...(options?.requireTaskReport ? { requireTaskReport: true } : {}),
      agent,
      ...(plan.constraints.requiresMcpBridge && { requiresMcpBridge: true }),
      ...(plan.constraints.requiresImage && { requiresImage: true }),
      ...(plan.constraints.requiresStrictReadOnly ? { requiresStrictReadOnly: true } : {}),
      ...route,
      ...this.agyTerminalOptions(agent, owner, localCfg, existing.worktree?.status === 'active'),
      command: chosenStatus.command ?? '',
      cliModel,
      ...(cliEffort ? { cliEffort } : {}),
      ...(!effectiveAllowWrite && !options.requireTaskReport && this.coordinator(owner) && { coordinatorAnalysis: true }),
      prompt: wrappedPrompt,
      ...(options?.images?.length ? { images: options.images } : {}),
      ...(sysParts.length > 0 ? { systemInstructions: sysParts.join('\n\n') } : {}),
      ...(policyUpdateNotice ? { policyUpdateNotice } : {}),
      ...(fallbackHistoryContext ? { fallbackHistoryContext } : {}),
      ...(prompts.resolveFallbackHistory && { resolveFallbackHistory: prompts.resolveFallbackHistory }),
      cwd: effectiveCwd,
      allowWrite: effectiveAllowWrite,
      ...(additionalReadRoots.length ? { additionalReadRoots } : {}),
      ...this.delegatedAccess(owner, agent),
      timeoutMs: localCfg.timeoutSeconds * 1000,
      signal: runSignal,
      ...(existing.threadId ? { resumeThreadId: existing.threadId } : {}),
      ...(requireOriginalThread && { requireOriginalThread: true }),
      turnIndex: turn,
      ...fastOpts,
      ...(bridge ? { capabilityBridge: bridge } : {}),
    }, cold);

    this.tracker.updateMeta(runId, {
      appliedPolicy: { ...currentPolicy, additionalReadRoots: additionalReadRoots.filter(root => root !== capabilities.context.sessionReadRoot) },
      ...(execution.continuationMode ? { continuationMode: execution.continuationMode } : {}),
      ...(execution.fastApplied !== undefined ? { fastApplied: execution.fastApplied } : {}),
    });

    const latest = this.tracker.get(runId, false);
    return {
      status: 'completed', runId, resumed: true, turn,
      continuationMode: execution.continuationMode ?? 'resumed_thread',
      ...(execution.fastApplied !== undefined ? { fastApplied: execution.fastApplied } : {}),
      agent: existing.agent,
      ...route,
      agentLabel: formatLocalAgentLabel(agent, existing.agentLabel),
      model: displayModel,
      effort: displayEffort,
      cliModel,
      category: existing.category,
      readOnly: !effectiveAllowWrite,
      ...(latest?.worktree ? { worktree: latest.worktree } : {}),
      durationMs: execution.durationMs,
      ...(execution.threadId ? { threadId: execution.threadId } : {}),
      ...(execution.usage ? { usage: execution.usage } : {}),
      ...(execution.policyDenials ? { policyDenials: execution.policyDenials } : {}),
      ...(execution.pendingQuestion ? { pendingQuestion: execution.pendingQuestion } : {}),
      evidence: execution.evidence,
      response: execution.response,
    };
  }

  private worktreeCreateOptions(config: LocalAgentsConfig) {
    return {
      protectedRoots: this.protectedRootOptions(),
      ...(this.worktreeBaseDir ? { worktreeBaseDir: this.worktreeBaseDir } : {}),
      worktreeSyncUncommitted: config.worktreeSyncUncommitted === true,
      ...(config.worktreeSharedDirs !== undefined ? { sharedDirs: config.worktreeSharedDirs } : {}),
      ...(config.worktreeSetupCommand ? { setupCommand: config.worktreeSetupCommand } : {}),
    };
  }

  private async startResumedTurn(runId: string, owner: Agent | undefined, prompt: string, options: LocalAgentResumeOptions = {},
    launch: { originatingStep?: ToolStep; callId?: string; notify?: boolean; foreground?: AbortSignal; queuedItemId?: string } = {}) {
    let operation;
    try { operation = this.sessionWork.begin(owner?.id, runId); }
    catch (error) { return { ok: false as const, status: 409, error: (error as Error).message }; }
    const { foreground, queuedItemId } = launch;
    // Only a tool invocation has a host call ID. Bind its mode before waiting for the checkout lock.
    const toolCoordinator = launch.callId === undefined ? undefined : this.coordinator(owner);
    // Cleanup and resume must agree on which checkout is active. Release the
    // repository lock as soon as the driver owns the turn, before awaiting it.
    const start = async () => {
      const run = this.tracker.get(runId, false);
      if (!run) return { ok: false as const, status: 404, error: 'Run not found' };
      if (run.sessionArchived) return { ok: false as const, status: 409, error: 'Restore this session before continuing.' };
      if (options.expectedTurn !== undefined && options.expectedTurn !== run.turns)
        return { ok: false as const, status: 409, error: 'selection_stale' };
      if (isLocalAgentRunLive(run.phase)) return { ok: false as const, status: 409, error: 'Run is currently active' };
      let recreated: LocalAgentWorktreeInfo | undefined;
      let opened: Awaited<ReturnType<LocalAgentTools['openTurnBridge']>> | undefined;
      try {
        if (run.worktree && this.tracker.hasWorktreeReader(runId, run.worktree.path))
          return { ok: false as const, status: 409, error: 'run_busy' };
        const blocker = this.tracker.deliveryBlocker(runId) ?? resumeBlocker(run);
        if (blocker) return { ok: false as const, status: 400, error: blocker };
        if (!run.threadId && this.tracker.requiresOriginalThread(runId))
          throw new PreparationRefused('Recovery history incomplete. Requires the original thread.');
        this.driver.checkAdmission(owner, runId);
        const signal = foreground ? AbortSignal.any([foreground, operation.signal]) : operation.signal;
        const checkQueue = () => {
          signal.throwIfAborted();
          const currentRun = this.tracker.get(runId, false);
          if (!currentRun || currentRun.turns !== run.turns) throw new PreparationRefused('selection_stale');
          if (queuedItemId && currentRun.pendingQuestion) throw new PreparationRefused('pending_question');
          // Direct recovery can continue alongside a paused queue without draining it.
          if (!launch.callId && !queuedItemId && !currentRun.pendingQuestion && !currentRun.queuePaused && currentRun.queuedPrompts?.length)
            throw new PreparationRefused('run_busy');
          if (queuedItemId && !currentRun.queuedPrompts?.some(item => item.id === queuedItemId))
            throw new PreparationRefused('Queued prompt is no longer available.');
        };
        checkQueue();
        const current = options.context || options.focusFiles?.length || options.briefs?.length || options.contextFromRuns?.length
          ? bindTurnDelegatedContext(owner ? String(owner.id) : undefined, this.tracker, this.sessionContext, {
              ...options, excludeRunId: runId, includeParentSession: false,
            })
          : undefined;
        const delivery = this.tracker.deliveryState(runId)!;
        const materials = pinExplicit(run.sessionId, current);
        const binding = recoveryBinding(run, delivery, this.sessionContext, current);
        const plan = await this.prepareContinuation(run, owner, options, signal, toolCoordinator);
        signal.throwIfAborted();
        if (run.worktree && isEmptyCleanedWorktree(run.worktree)) {
          try {
            recreated = await createLocalAgentWorktree(run.worktree.repoRoot, runId, {
              ...this.worktreeCreateOptions(plan.localCfg), requireNewDirectory: true,
              authorizeRepo: root => {
                plan.recheck();
                if (root !== run.worktree!.repoRoot) throw new PreparationRefused('The original repository changed.');
              },
            });
          } catch (err) {
            throw new PreparationRefused(`Could not recreate the empty worktree: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        const worktree = recreated ?? run.worktree;
        const cwd = worktree?.path ?? plan.cwd;
        const readPaths = options.readPaths?.length ? parseExplicitReadPaths(options.readPaths, cwd, this.protectedRootOptions(owner)) : [];
        if (worktree) {
          await verifyManagedWorktree(worktree);
        }
        const collectEvidence = async () => {
          plan.checkPolicy();
          const previous = this.tracker.turnResult(runId, run.turns ?? 1);
          const recovery = this.tracker.get(runId, true);
          if (!recovery) throw new PreparationRefused('Run no longer available.');
          const details = await recoveryEvidence({ ...recovery, ...(worktree && { worktree }) },
            previous?.response ?? (run.turns === 1 ? previous?.error : undefined));
          plan.checkPolicy();
          return details;
        };
        const evidence = run.threadId ? collectEvidence : await collectEvidence();
        plan.recheck();
        signal.throwIfAborted();
        const capabilities = opened = await this.openTurnBridge(signal, plan.agent, owner, plan.localCfg, cwd,
          plan.boundary === 'read-only', readPaths, plan.approval, plan.constraints, launch.originatingStep,
          run.threadId ? binding.nativeView : binding.bound, worktree?.repoRoot ?? plan.cwd, plan.roleProfile?.memoryMode);
        const resolvedResumeContext = capabilities.context;
        if (run.threadId && !delivery.mounted) binding.recheck();
        const prompts = recoveryPrompts(run, delivery, prompt, evidence, resolvedResumeContext, binding.bound, current);
        // Recheck after all asynchronous preparation, before consuming any queued input.
        plan.recheck();
        this.driver.checkAdmission(owner, runId);
        checkQueue();
        if (owner && launch.callId && this.tracker.admittedCall(String(owner.id), launch.callId))
          throw new PreparationRefused('This local turn was already admitted. Read the retained result.');
        const refs = options?.images?.length ? this.tracker.storeImages(runId, options.images) : [];
        const executionImages = refs.length ? this.tracker.resolveImages(runId, refs, run.agent !== 'codex') : undefined;
        const notify = launch.notify ?? false;
        const resumeBaseline = {
          previousPolicy: run.appliedPolicy,
          fallbackLegacy: {
            writeBoundary: run.evidence?.writeBoundary
              ?? (run.worktree?.status === 'active' ? 'worktree' : run.readOnly ? 'read-only' : 'workspace-write'),
            approvalPolicy: run.evidence?.approvalPolicy,
            cwd: run.worktree?.path ?? run.cwd,
            readPaths: run.readPaths ? [...run.readPaths] : undefined,
          },
        };
        const prepared = this.tracker.prepareResume(runId, prompt, { recreated, queuedItemId, images: refs, callId: launch.callId,
          ...(materials && { materials }), ...(options.context && { context: options.context }), ...(options.constraints && { constraints: options.constraints }),
          turnMeta: { evidence: plan.evidence, readOnly: plan.boundary === 'read-only',
            background: notify,
            ...(readPaths.length && { readPaths }), ...(plan.route.routeSummary && { routeSummary: plan.route.routeSummary }),
            ...(plan.displayModel && { model: plan.displayModel, effort: plan.displayEffort, cliModel: plan.cliModel }),
            ...(plan.cliEffort && { cliEffort: plan.cliEffort }) },
          requireTaskReport: options.requireTaskReport || (run.agent === 'agy' && plan.boundary !== 'read-only') });
        if (!prepared) throw new PreparationRefused('Run could not enter resumed state');
        this.recordTurnContext(runId, prepared.turn, resolvedResumeContext);
        const executionOptions = executionImages ? { ...options, images: executionImages } : options;
        recreated = undefined; // The tracker now owns the new checkout.
        const done = this.launchManagedTurn(owner, runId, prepared.turn, notify,
          signal => this.executeResumedTurn(prepared.snapshot, prompts, prepared.turn, signal,
            executionOptions, plan, capabilities, resumeBaseline), foreground, capabilities.dispose);
        return { ok: true as const, ...prepared, done, evidence: plan.evidence };
      } catch (err) {
        await opened?.dispose();
        if (recreated) await discardLocalAgentWorktree(recreated);
        return { ok: false as const, status: 409, error: err instanceof Error ? err.message : String(err) };
      }
    };
    try { return await this.withWorktreeWrite(runId, start); }
    finally { operation[Symbol.dispose](); }
  }

  /** Resume an existing run asynchronously (used by the interactive right-sidebar UI composer and queued drains). */
  async resumeRunFromUi(
    runId: string,
    prompt: string,
    options?: LocalAgentResumeOptions,
    queuedItemId?: string,
    notify?: boolean,
  ): Promise<{ ok: true; runId: string; turn: number } | { ok: false; status: number; error: string }> {
    const existing = this.tracker.get(runId, false);
    if (!existing) return { ok: false, status: 404, error: 'Run not found' };
    if (!this.matchesAccount(existing, options?.accountId))
      return { ok: false, status: 409, error: 'Cannot switch account on an in-place resume; use handoff instead' };
    const owner = existing.sessionId ? this.ctx.agents?.get?.(SessionId(existing.sessionId)) : undefined;
    const started = await this.startResumedTurn(runId, owner, prompt, options, {
      ...(queuedItemId ? { queuedItemId } : {}),
      ...((notify ?? (existing.notifyCoordinator && existing.deliveryGroup)) ? { notify: true } : {}),
    });
    return started.ok ? { ok: true, runId, turn: started.turn } : started;
  }

  private handoffQueueHost() {
    return {
      sessionWork: this.sessionWork,
      ctx: this.ctx,
      tracker: this.tracker,
      sessionContext: this.sessionContext,
      adapterRegistry: this.adapterRegistry,
      discovery: this.discovery,
      driver: this.driver,
      maintenance: this.maintenance,
      stateDir: this.stateDir,
      liveControls: this.liveControls,
      steeringRuns: this.steeringRuns,
      pendingSteers: this.pendingSteers,
      config: () => this.access.config(),
      root: (agent: Agent) => this.access.root(agent),
      withWorktreeWrite: <T>(runId: string, fn: () => Promise<T>) => this.withWorktreeWrite(runId, fn),
      resumeRunFromUi: (runId: string, prompt: string, options?: LocalAgentResumeOptions, queuedItemId?: string, notify?: boolean) =>
        this.resumeRunFromUi(runId, prompt, options, queuedItemId, notify),
      prepareContinuation: (
        run: LocalAgentRunSnapshot,
        owner: Agent | undefined,
        options: LocalAgentResumeOptions,
        signal: AbortSignal,
        delivery?: undefined,
        requirePrompt?: boolean,
        forceProbe?: boolean,
      ) => this.prepareContinuation(run, owner, options, signal, delivery, requirePrompt, forceProbe),
      checkParent: (owner: Agent | undefined, boundary: LocalAgentWritePolicy, workspace: string) =>
        this.checkParent(owner, boundary, workspace),
      checkExecutor: (agent: string, cfg: LocalAgentsConfig, status: LocalAgentStatus | undefined, boundary: LocalAgentWritePolicy,
        constraints: TaskConstraints, approval: DelegatedApprovalPolicy) => {
        this.checkExecutor(agent, cfg, status, boundary, constraints);
        this.checkRequiredOperations(agent, boundary, approval, constraints, status);
      },
      resolveCodexFastOptions: (agent: LocalAgentId, localCfg: LocalAgentsConfig, status: LocalAgentStatus, model: string, accountId?: string) =>
        this.resolveCodexFastOptions(agent, localCfg, status, model, accountId),
      agyTerminalOptions: (agent: LocalAgentId, owner: Agent | undefined, localCfg: LocalAgentsConfig, inWorktree: boolean) =>
        this.agyTerminalOptions(agent, owner, localCfg, inWorktree),
      delegatedAccess: (owner: Agent | undefined, agent: LocalAgentId) => this.delegatedAccess(owner, agent),
      launchManagedTurn: (owner: Agent | undefined, runId: string, turn: number, notify: boolean,
        execute: (signal: AbortSignal) => Promise<CompletedLocalTurn>, dispose: () => Promise<void>) =>
        this.launchManagedTurn(owner, runId, turn, notify, execute, undefined, dispose),
      openTurnBridge: this.openTurnBridge.bind(this),
      recordTurnContext: this.recordTurnContext.bind(this),
      runFreshTurn: (
        runId: string,
        worktree: LocalAgentWorktreeInfo | undefined,
        status: LocalAgentStatus,
        selection: ReturnType<typeof selectLocalAgentTarget>,
        guard: { check(): void; decision(): RouteDecision },
        route: { routeSummary: string; accountId?: string },
        request: TurnRequest,
      ) => this.runFreshTurn(runId, worktree, status, selection, guard, route, request),
    };
  }

  async queueActionFromUi(
    runId: string,
    req: LocalAgentQueueRequest,
  ): Promise<{ ok: true; runId: string; queued?: number; steered?: boolean; turn?: number } | { ok: false; status: number; error: string }> {
    return runQueueActionFromUi(this.handoffQueueHost(), runId, req);
  }

  async queueActionFromTool(
    runId: string,
    req: LocalAgentQueueRequest,
    notify = true,
  ): Promise<{ ok: true; runId: string; queued?: number; steered?: boolean; turn?: number } | { ok: false; status: number; error: string }> {
    return runQueueActionFromUi(this.handoffQueueHost(), runId, req, { notify });
  }

  async handoffRunFromUi(
    sourceRunId: string,
    req: LocalAgentHandoffRequest, request?: Request,
  ): Promise<{ ok: true; runId: string; turn: number } | { ok: false; status: number; error: string }> {
    return runHandoffFromUi(this.handoffQueueHost(), sourceRunId, req, request);
  }

  private selectionManifests(statuses: readonly LocalAgentStatus[]) {
    return { manifests: Object.fromEntries(statuses.map(({id}) => [id, this.adapterRegistry.manifest(id)!])) };
  }

  private checkRequiredOperations(agent: LocalAgentId, boundary: LocalAgentWritePolicy, approval: DelegatedApprovalPolicy | undefined,
    constraints: TaskConstraints | undefined, _status?: LocalAgentStatus) {
    const hasOperations = requiredOperations(constraints).length > 0;
    const explicitCapability = constraints?.requiresStrictReadOnly || constraints?.requiresResume ||
      constraints?.requiresMcpBridge || constraints?.requiresWorktree || constraints?.writeMode === 'worktree';
    if (!hasOperations && !(agent === 'agy' && explicitCapability)) return;
    const manifest = this.adapterRegistry.get(agent).manifest;
    const missing = unavailableOperations(agent, manifest.workspaceOperations, boundary === 'read-only', normalizeDelegatedApproval(approval) === 'file-only', constraints);
    if (missing) throw new PreparationRefused(missing);
    if (agent !== 'agy') return;
    checkWriteBoundary(constraints, boundary);
    const capability = missingManifestCapability(manifest, { ...constraints, writeMode: boundary });
    if (capability) throw new PreparationRefused(`AGY cannot provide ${capability} for this turn.`);
  }

  private prepareRoute(args: LocalAgentPreviewRequest & { constraints?: TaskConstraints }, owner?: Agent) {
    const registry = resolveActiveRegistry(this.access.config());
    const routing = registry.config;
    const requestedCategory = args.category ?? resolveDefaultCategoryId(registry);
    const cat = registry.byId.get(requestedCategory);
    if (!cat) throw new PreparationRefused('Inactive or unknown category: ' + (requestedCategory || DEFAULT_FALLBACK_CATEGORY_ID));
    const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
    const requestedAgent = args.agent;
    const approvalPolicy = turnApproval(requestedAgent, localCfg, args.approvalPolicy);
    if (requestedAgent !== undefined && !this.adapterRegistry.ids().includes(requestedAgent))
      throw new PreparationRefused('Unknown adapter: ' + requestedAgent);
    if (requestedAgent && !localAgentEnabled(localCfg, requestedAgent, this.adapterRegistry.manifest(requestedAgent)))
      throw new LocalCandidatesUnavailable(`${this.adapterRegistry.get(requestedAgent).manifest.label} is disabled in local agent settings.`);
    const requestedModel = args.model?.trim();
    const requestedEffort = args.effort?.trim();
    const accountId = args.accountId;
    const rule = scenarioRule(registry.config.scenarioRoutes, cat.id);
    const requestedProfileId = args.profileId?.trim();
    if (requestedProfileId && !registry.config.profiles?.[requestedProfileId])
      throw new PreparationRefused(`Unknown role profile "${requestedProfileId}".`);
    const roleProfile = resolveRoleProfile(registry.config.profiles, requestedProfileId, rule?.profile);
    if (requestedProfileId && !roleProfile)
      throw new PreparationRefused(`Role profile "${requestedProfileId}" is disabled.`);
    if (rule?.needsLocalTarget && !requestedAgent && !requestedModel)
      throw new PreparationRefused('Select a local agent for this legacy route in Scenario routing.');
    const strictReadOnly = Boolean(args.requiresStrictReadOnly || args.constraints?.requiresStrictReadOnly);
    const mode = args.writeMode ?? args.constraints?.writeMode ?? (strictReadOnly && args.worktree !== true ? 'read-only' : undefined);
    if (args.writeMode && args.constraints?.writeMode && args.writeMode !== args.constraints.writeMode)
      throw new PreparationRefused('Conflicting writeMode constraints.');
    const coordinating = this.coordinator(owner);
    const parentReadOnly = this.isParentReadOnly(owner);
    const basePolicy = coordinating && localCfg.writePolicy === 'workspace-write' ? 'worktree' : localCfg.writePolicy;
    const policy = parentReadOnly && mode === undefined && args.worktree === undefined ? 'read-only' : basePolicy;
    const writeBoundary = localTurnWriteBoundary(policy, cat.id, mode, args.worktree);
    const requestedWorktree = writeBoundary === 'worktree';
    const autoWorktree = requestedWorktree && !mode && args.worktree !== true && !args.requiresWorktree && !args.constraints?.requiresWorktree;
    const initialAllowWrite = writeBoundary !== 'read-only';
    const constraints: TaskConstraints = { ...args.constraints, ...workspaceRequirements(args),
      ...(args.writeMode ? { writeMode: args.writeMode } : {}),
      ...(args.requiresWorktree ? { requiresWorktree: true } : {}),
      ...(args.requiresStrictReadOnly ? { requiresStrictReadOnly: true } : {}),
      ...(args.requiresResume ? { requiresResume: true } : {}),
      ...(args.requiresImageAttachment && { requiresImageAttachment: true }),
      ...(args.requiresAdditionalReadRoots && { requiresAdditionalReadRoots: true }),
      ...((args.requiresImage || args.requiresImageAttachment) && { requiresImage: true }),
      ...(args.requiresMcpBridge ? { requiresMcpBridge: true } : {}),
    };
    checkWriteBoundary(constraints, writeBoundary);
    if (requestedAgent === 'agy') this.checkRequiredOperations('agy', writeBoundary, approvalPolicy, constraints);
    if (constraints.requiresMcpBridge) checkRequiredBridgePolicy(requestedAgent, localCfg, requestedAgent ? this.adapterRegistry.manifest(requestedAgent) : undefined);
    const scenario = scenarioSchema.parse({ workload: args.workload ?? 'repository-code', depth: args.depth ?? 'routine', focus: args.focus ?? 'none', image: !!constraints.requiresImage });
    const fingerprint = routingConfigFingerprint(routing);
    const currentPolicy = () => routingConfigFingerprint(resolveRoutingConfig(this.access.config())) === fingerprint;
    const assertPolicy = () => {
      if (!currentPolicy()) {
        throw new PreparationRefused('Local policy changed during preflight; no CLI task started. Do not change channels.');
      }
    };
    const prepare = async (runSignal: AbortSignal) => {
      const route = { agent: requestedAgent, rule, model: requestedModel };
      const statuses = await this.discovery.probeAll(localCfg, { route, signal: runSignal,
        forceRefresh: args.refresh === true || constraints.requiresMcpBridge === true,
        ...(args.refresh === true && { manualRefresh: true }),
        ...(requestedAgent && { boundAgent: requestedAgent }),
        dispatch: requestedAgent ?? 'auto' });
      runSignal.throwIfAborted();
      assertPolicy();
      const eligible = statuses.filter(s => s.enabled && (!requestedAgent || s.id === requestedAgent));
      if (!eligible.some(s => s.available && s.models.length)) {
        const known = eligible.every(confirmedUnavailable);
        const details = eligible.map(s => `${s.id}: ${s.unavailableReason ?? 'probe inconclusive'}`).join('; ') || 'no enabled agent participates in this route';
        const Refusal = known ? LocalCandidatesUnavailable : PreparationRefused;
        throw new Refusal(`No CLI task started. ${known ? 'Local unavailable' : 'Local readiness unconfirmed'} (${details}). Report the blocker.`);
      }
      runSignal.throwIfAborted();
      assertPolicy();
      const selection = selectLocalAgentTarget(localCfg, statuses, {
        ...(routing.scenarioRoutes && {scenarioRoutes:routing.scenarioRoutes}), ...(routing.effortProfile && {effortProfile:routing.effortProfile}),
        ...this.selectionManifests(statuses), approvalPolicy, writeBoundary,
        constraints: requestedWorktree ? { ...constraints, writeMode: 'worktree' } : constraints,
        ...(accountId !== undefined ? { accountId } : {}),
        ...(requestedAgent ? { agent: requestedAgent } : {}),
        category: cat.id,
        ...(args.difficulty && {difficulty:args.difficulty}),
        scenario,
        ...(requestedModel ? { requestedModel } : {}),
        ...(requestedEffort ? { requestedEffort } : {}),
      });
      assertPolicy();
      if (accountId && !requestedAgent) {
        for (const id of this.adapterRegistry.ids()) {
          const adapter = this.adapterRegistry.get(id);
          if (statuses.some(s => s.id === id) || !localAgentEnabled(localCfg, id, adapter.manifest)) continue;
          const cached = this.discovery.freshProbe(localCfg, id);
          if ((cached && (!requestedModel || findModelInAgent(cached, requestedModel)) &&
              cached.accounts?.some(a => a.accountId === accountId)) || await adapter.hasRoutingAccount?.(accountId, requestedModel))
            throw new PreparationRefused('Account ID matches multiple local agents. Specify agent explicitly.');
        }
        runSignal.throwIfAborted();
        assertPolicy();
      }
      const chosenStatus = statuses.find(status => status.id === selection.agent);
      this.checkExecutor(selection.agent, localCfg, chosenStatus, writeBoundary, constraints);
      this.checkRequiredOperations(selection.agent, writeBoundary, approvalPolicy, constraints, chosenStatus);
      return { chosenStatus, selection };
    };
    const decisionContext = { configDigest: registry.configDigest, category: cat.id, scenario, rule, difficulty: args.difficulty };
    return { cat, localCfg, approvalPolicy, requestedWorktree, initialAllowWrite, autoWorktree, decisionContext,
      constraints, prepare, assertPolicy, writeBoundary, roleProfile, requestedProfileId };
  }

  private resolveTaskDirectory(caller: Agent | undefined, cwd: string | undefined): string {
    const parentWorkingDir = resolveWorkingDirectory(this.ctx, caller);
    const parentIsBroad = Boolean(
      caller &&
      parentWorkingDir &&
      existsSync(resolve(parentWorkingDir)) &&
      classifyWorkspaceRoot(resolve(parentWorkingDir), { ...this.protectedRootOptions(), requirePhysical: false }) === 'coordination-root',
    );
    if (cwd !== undefined) {
      if (typeof cwd !== 'string' || /[\x00\uD800-\uDFFF]/u.test(cwd)) {
        throw new PreparationRefused('无效的 cwd 参数：请传入有效的本地项目目录路径。');
      }
      if (parentIsBroad) {
        const rawSegments = process.platform === 'win32' ? cwd.split(/[\\/]+/) : cwd.split(/\/+/);
        if (!cwd.length || cwd.trim() !== cwd || /[\x00-\x1f\x7f]/u.test(cwd)) {
          throw new PreparationRefused('当前会话处于宽根协调模式，请传入不包含空白或控制字符的真实子项目路径 cwd。');
        }
        if (rawSegments.includes('..')) {
          throw new PreparationRefused('当前会话处于宽根协调模式，子代理 cwd 不允许包含 ".." 路径遍历段，请直接传入目标子项目路径。');
        }
      }
    }
    return resolve(parentWorkingDir, cwd?.trim() || '.');
  }

  async previewRoute(args: LocalAgentPreviewRequest, signal = this.lifetime.signal, owner?: Agent, _workbench?: Request) {
    try {
      if (owner && args.sessionId && args.sessionId !== String(owner.id))
        throw new PreparationRefused('The owning session changed.');
      const roots = owner ? [owner] : (this.ctx.agents?.list?.().filter(agent => this.access.root(agent)) ?? []);
      const chooseOwner = (error: string) => ({
        ok: false as const, status: 409, refused: true as const, error,
        sessionIds: roots.map(agent => String(agent.id)),
      });
      const caller = args.sessionId ? roots.find(agent => String(agent.id) === args.sessionId)
        : roots.length === 1 ? roots[0] : undefined;
      const route = this.prepareRoute(args, caller);
      if (!caller && args.sessionId) {
        return chooseOwner(roots.length ? 'Select the owning session' : 'Open the owning root session before previewing this route');
      }
      if (!caller && args.cwd && !isAbsolute(args.cwd))
        return chooseOwner('Select the owning session or enter an absolute working directory.');
      const workspace = caller || args.cwd ? this.resolveTaskDirectory(caller, args.cwd) : undefined;
      const checkWorkspace = () => {
        if (!workspace) return;
        this.checkWorkspace(workspace, true);
        this.checkParent(caller, route.writeBoundary, workspace);
      };
      checkWorkspace();
      const { selection } = await route.prepare(AbortSignal.any([signal, this.lifetime.signal]));
      if (args.agent || args.accountId) markRequested(selection);
      checkWorkspace();
      const manifest = this.adapterRegistry.get(selection.agent).manifest;
      const readOnly = route.writeBoundary === 'read-only';
      const approvalPolicy = selection.agent === 'agy' ? normalizeDelegatedApproval(route.approvalPolicy) : 'auto';
      const operations = availableOperations(selection.agent, manifest?.workspaceOperations, readOnly, approvalPolicy === 'file-only');
      let sharedHostTools: string[] | undefined;
      if (hostMcpBridgeKind(selection.agent, manifest) !== 'shared') sharedHostTools = [];
      else if (caller && typeof this.ctx.tools?.getAll === 'function') {
        try {
          sharedHostTools = previewBridgeTools(this.ctx, caller, roleCapabilities(route.localCfg, route.roleProfile?.memoryMode),
            readOnly, route.constraints.requiresStrictReadOnly, this.coverage);
        } catch { /* An unavailable registry gives no estimate. Dispatch still performs its own checks. */ }
      }
      const result: LocalAgentPreviewSelection = { ...selection,
        ...(route.roleProfile ? { profileId: route.roleProfile.profileId, profileRevision: route.roleProfile.revision, memoryMode: route.roleProfile.memoryMode } : {}),
        ...(sharedHostTools && { sharedHostTools }),
        workspaceOperations: operations,
        agentLabel: selection.explanation.chosen.label,
        writeBoundary: route.writeBoundary, approvalPolicy };
      return { ok: true as const, selection: result };
    } catch (error) {
      if (error instanceof PreparationRefused) return { ok: false as const, refused: true as const, error: error.message, ...(error instanceof IncompatibleEffortProfile && {reason:'effort-profile' as const}), ...(error instanceof LocalCandidatesUnavailable && {reason:'unavailable' as const}) };
      throw error;
    }
  }

  async startRunFromUi(req: LocalAgentStartRequest, _workbench?: Request) {
    const roots = this.ctx.agents?.list?.().filter(agent => this.access.root(agent)) ?? [];
    const chooseOwner = (error: string) => ({ ok: false as const, status: 409, error, sessionIds: roots.map(agent => String(agent.id)) });
    const source = req.sourceRunId ? this.tracker.get(req.sourceRunId, false) : undefined;
    if (req.sourceRunId && (!source || source.resumeBlocked || (req.sessionId && req.sessionId !== source.sessionId)))
      return chooseOwner('Selected task is missing or belongs to another session');
    const sessionId = source?.sessionId ?? req.sessionId;
    if (!source && !sessionId && roots.length > 1)
      return chooseOwner('Select the owning session');
    const caller = sessionId ? roots.find(agent => String(agent.id) === sessionId) : source ? undefined : roots.at(0);
    if (sessionId && !caller)
      return chooseOwner('Open the owning root session before starting this task');
    // Ownerless legacy tasks keep their direct-dispatch directory.
    const directBase = !caller ? source?.worktree?.repoRoot ?? source?.cwd : undefined;
    const cwd = directBase && isAbsolute(directBase) ? resolve(directBase, req.cwd || '.') : req.cwd;
    if (!caller && (!cwd || !isAbsolute(cwd)))
      return { ok: false as const, status: 409, error: 'Open a project session or enter an absolute working directory for direct dispatch.' };
    try {
      const receipt = await this.startPreparedTurn('workbench', cwd ? { ...req, cwd } : req, caller, undefined, true,
        this.lifetime.signal);
      return { ok: true as const, runId: String(receipt.runId), turn: 1 };
    } catch (err) {
      return { ok: false as const, status: err instanceof PreparationRefused ? 409 : 500,
        error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async startPreparedTurn(source: Exclude<RouteDecision['source'], 'handoff'>,
    args: LocalAgentStartRequest & {
      constraints?: TaskConstraints;
      fast?: boolean;
      context?: string;
      focusFiles?: string[];
      briefs?: string[];
      contextFromRuns?: ContextRunRef[];
      inspectRunId?: string;
      deliveryGroup?: string;
    },
    caller: Agent | undefined, callId: string | undefined, runInBackground: boolean, signal: AbortSignal, originatingStep?: ToolStep,
    verification?: { base: Awaited<ReturnType<typeof verificationBase>>; metadata: NonNullable<LocalAgentRunSnapshot['verification']> }) {
    using preparation = this.sessionWork.begin(caller?.id);
    signal = AbortSignal.any([signal, preparation.signal]);
    const inspectRunId = args.inspectRunId;
    let inspectedTarget: Awaited<ReturnType<typeof resolveInspectedWorktree>> | undefined;
    let routeArgs = args;
    if (inspectRunId) {
      if (args.worktree === true || args.writeMode === 'worktree' || args.writeMode === 'workspace-write' ||
          args.constraints?.writeMode === 'worktree' || args.constraints?.writeMode === 'workspace-write' ||
          args.requiresWorktree === true || args.constraints?.requiresWorktree === true) {
        throw new PreparationRefused('inspect_run_id is read-only and cannot be combined with worktree or write modes.');
      }
      if (typeof args.cwd === 'string' && args.cwd.trim()) {
        throw new PreparationRefused('inspect_run_id selects the inspected worktree directory; omit cwd.');
      }
      inspectedTarget = await resolveInspectedWorktree(caller ? String(caller.id) : undefined, inspectRunId, this.tracker);
      routeArgs = {
        ...args,
        worktree: false,
        writeMode: 'read-only',
        constraints: { ...args.constraints, writeMode: 'read-only' },
      };
    }
    const { cat, localCfg, requestedWorktree, initialAllowWrite, autoWorktree, writeBoundary, approvalPolicy, constraints, prepare, assertPolicy: checkConfig, decisionContext, roleProfile } =
      this.prepareRoute({ ...routeArgs, ...turnInputRequirements(routeArgs.images, routeArgs.readPaths),
        ...(routeArgs.images?.length && { requiresImage: true }) }, caller);
    const assertPolicy = () => {
      checkConfig();
      if ((source === 'standard' || source === 'coordinator') && this.coordinator(caller) !== (source === 'coordinator'))
        throw new PreparationRefused('Session mode changed. Refresh the available tools.');
    };
    const prompt = routeArgs.prompt || (routeArgs.images?.length ? 'Inspect the attached images.' : '');
    const images = validateLocalAgentImages(routeArgs.images ?? []);
    const description = routeArgs.description?.trim() || (prompt.trim().split(/\r?\n/, 1)[0]?.slice(0, 80) || 'Image');
    validateDelegateArgs({ category: cat.id, prompt: prompt || (images.length ? 'Image' : ''), description });
    const explicitFast = routeArgs.fast;
    const baseCwd = inspectedTarget?.worktree.path ?? this.resolveTaskDirectory(caller, routeArgs.cwd);
    if (inspectedTarget) this.checkWorkspace(inspectedTarget.worktree.path, true);
    this.checkWorkspace(inspectedTarget?.worktree.repoRoot ?? baseCwd, true);
    this.checkParent(caller, writeBoundary, inspectedTarget?.worktree.repoRoot ?? baseCwd);
    const explicitReadPaths = routeArgs.readPaths?.length ? parseExplicitReadPaths(routeArgs.readPaths, baseCwd, this.protectedRootOptions(caller)) : [];
    const contextInput = {
      ...(routeArgs.context ? { context: routeArgs.context } : {}),
      ...(routeArgs.focusFiles?.length ? { focusFiles: routeArgs.focusFiles } : {}),
      ...(routeArgs.briefs?.length ? { briefs: routeArgs.briefs } : {}),
      ...(routeArgs.contextFromRuns?.length ? { contextFromRuns: routeArgs.contextFromRuns } : {}),
      ...(inspectedTarget ? { inspectedWorktree: inspectedTarget.inspected } : {}),
      includeDirectory: true,
    };
    const bound = bindTurnDelegatedContext(caller ? String(caller.id) : undefined, this.tracker,
      this.sessionContext, { ...contextInput, ...(caller && { owner: caller }) });
    const { selection, chosenStatus } = await prepare(signal);
    signal.throwIfAborted();
    const { agent: finalAgent, model: finalModel, effort: finalEffort, cliModel: finalCliModel, cliEffort: finalCliEffort } = selection;
    if (args.agent || args.accountId || explicitFast !== undefined) markRequested(selection);
    const chosen = selection.explanation.chosen;
    const initialEvidence: LocalAgentRunEvidence = { approvalPolicy: finalAgent === 'agy' ? approvalPolicy : 'auto',
      writeBoundary, ...(chosen.accountId && { accountId: chosen.accountId }) };
    let admittedBoundary = writeBoundary;
    const decision = () => captureRouteDecision({ ...decisionContext, source, constraints, writeBoundary: admittedBoundary,
      request: args, selection });
    const fastOpts = this.resolveCodexFastOptions(finalAgent, localCfg, chosenStatus, finalModel, selection.accountId, explicitFast);
    if (args.sourceRunId) {
      const current = this.tracker.get(args.sourceRunId, false);
      if (!current || current.resumeBlocked || current.sessionId !== caller?.id)
        throw new PreparationRefused('Selected task changed during preflight');
    }
    if (constraints.requiresMcpBridge) checkRequiredBridgePolicy(finalAgent, localCfg, this.adapterRegistry.manifest(finalAgent));
    const parentRequired = !caller && (this.adapterRegistry.get(selection.agent).requiresParent ||
      (selection.agent === 'agy' && requiredOperations(constraints).length > 0));
    const uiId = parentRequired ? SessionId(randomUUID()) : undefined;
    using uiPreparation = this.sessionWork.begin(uiId);
    if (uiId) {
      if (!this.ctx.agents?.create) throw new PreparationRefused('Open a local root session for AGY delegation.');
      signal = AbortSignal.any([signal, uiPreparation.signal]);
      caller = await this.sessionWork.createRoot(uiId, resolve(baseCwd), signal);
    }
    const disposeUiHandle = () => {
      if (uiId) void this.sessionWork.releaseRoot(uiId).catch(() => this.ctx.logger.warn('Could not release Octopus session'));
    };
    let opened: Awaited<ReturnType<LocalAgentTools['openTurnBridge']>> | undefined;
    try {
      const adapter = this.adapterRegistry.get(finalAgent);
      if ((bound.inlineContext || bound.focusFiles?.length || bound.briefs.length || bound.runs.length || bound.inspectedWorktree) &&
          (!caller || !this.stateDir || !adapter.manifest.supportsAdditionalReadRoots ||
            isWithinDirectory(resolve(this.stateDir), resolve(inspectedTarget?.worktree.repoRoot ?? baseCwd))))
        delegation.preflightTurnContext(bound);
      // A required direct bridge must be usable before reserving a turn or saving images.
      opened = constraints.requiresMcpBridge && !requestedWorktree
        ? await this.openTurnBridge(signal, finalAgent, caller, localCfg, baseCwd, !initialAllowWrite,
          explicitReadPaths, approvalPolicy, constraints, originatingStep, bound,
          inspectedTarget?.worktree.repoRoot ?? baseCwd, roleProfile?.memoryMode) : undefined;
    } catch (error) {
      disposeUiHandle();
      throw error;
    }
    const dispose = () => opened?.dispose();
    let runId: string;
    try {
      signal.throwIfAborted();
      assertPolicy();
      this.checkParent(caller, writeBoundary, inspectedTarget?.worktree.repoRoot ?? baseCwd);
      this.checkExecutor(finalAgent, localCfg, chosenStatus, writeBoundary, constraints);
      this.driver.checkAdmission(caller);
      if (caller && callId && this.tracker.admittedCall(String(caller.id), callId))
        throw new PreparationRefused('This local turn was already admitted. Read the retained result.');
      if (verification && caller) {
        const runs = this.tracker.list(String(caller.id));
        if (runs.some(r => r.verification?.group === verification.metadata.group && isLocalAgentRunLive(r.phase)) ||
            !verification.metadata.sources.every(id => runs.some(r => r.runId === id &&
              r.deliveryGroup === verification.metadata.group && r.worktree?.status === 'active' && !isLocalAgentRunLive(r.phase))))
          throw new PreparationRefused('selection_stale');
      }
      if (inspectRunId && inspectedTarget) {
        await this.maintenance.awaitReaderAdmission(inspectedTarget.worktree.repoRoot, signal);
        signal.throwIfAborted();
        assertPolicy();
        this.driver.checkAdmission(caller);
        const current = this.tracker.get(inspectRunId, false);
        if (current?.worktree?.status !== 'active' || current.worktree.directoryIdentity !== inspectedTarget.worktree.directoryIdentity ||
            current.worktree.path !== baseCwd || !this.maintenance.acceptingReaders(current.worktree.repoRoot))
          throw new PreparationRefused('Inspected worktree changed or is in use.');
      }
      const materials = pinExplicit(caller ? String(caller.id) : undefined, bound);
      // Per-turn image and path grants are reissued only by the caller.
      const explicit = { ...constraints };
      if (routeArgs.readPaths?.length && !routeArgs.requiresAdditionalReadRoots && !routeArgs.constraints?.requiresAdditionalReadRoots)
        delete explicit.requiresAdditionalReadRoots;
      if (routeArgs.images?.length && !routeArgs.requiresImageAttachment && !routeArgs.constraints?.requiresImageAttachment) {
        delete explicit.requiresImageAttachment;
        if (!routeArgs.requiresImage && !routeArgs.constraints?.requiresImage) delete explicit.requiresImage;
      }
      runId = this.tracker.start({
        ...(caller ? { sessionId: String(caller.id) } : {}),
        ...(callId ? { callId } : {}),
        ...(requestedWorktree && args.deliveryGroup && { deliveryGroup: args.deliveryGroup }),
        ...(inspectRunId && { inspectsRunId: inspectRunId }),
        ...(verification && { verification: verification.metadata }),
        ...(callId && runInBackground && { notifyCoordinator: true }),
        requireTaskReport: args.requireTaskReport === true || (finalAgent === 'agy' && initialAllowWrite),
        background: runInBackground,
        category: cat.id,
        description,
        prompt, constraints: explicit, ...(materials && { materials }), ...(routeArgs.context && { context: routeArgs.context }),
        ...(images.length ? { images } : {}),
        readOnly: requestedWorktree || !initialAllowWrite,
        ...(explicitReadPaths.length ? { readPaths: explicitReadPaths } : {}),
        cwd: baseCwd, cwdIdentity: directWorkspaceIdentity(baseCwd),
        routeDecision: decision(), routeSummary: selection.explanation.summary, evidence: initialEvidence,
        ...(roleProfile ? { profileId: roleProfile.profileId, profileRevision: roleProfile.revision, memoryMode: roleProfile.memoryMode } : {}),
        nativeStorage: sessionStorageFor(localCfg, finalAgent, chosen.accountId),
        agent: finalAgent, agentLabel: chosen.label, model: finalModel, effort: finalEffort ?? null,
        cliModel: finalCliModel, ...(finalCliEffort && { cliEffort: finalCliEffort }),
        ...(chosen.accountId && { accountId: chosen.accountId }),
      });
    } catch (error) {
      await dispose();
      disposeUiHandle();
      throw error;
    }
    const startItem = this.tracker.get(runId, true)?.transcript?.find(entry => entry.kind === 'user' && entry.turn === 1);
    const startImages = startItem?.kind === 'user' ? startItem.images ?? [] : [];

    // Both modes use the same runner and tracker; neither registers a native job.
    const executePipeline = async (runSignal: AbortSignal): Promise<CompletedLocalTurn> => {
      runSignal.throwIfAborted();
      // Foreground calls can detach. Their stop hook is only reached if the
      // worker is still running when the host would otherwise end its turn.
      const mayRead = caller && callId && hostMcpBridgeKind(finalAgent, this.adapterRegistry.manifest(finalAgent)) === 'shared'
        && [...resolvePermittedBridgeToolNames(MNEMON_READ_ONLY_TOOLS, roleCapabilities(localCfg, roleProfile?.memoryMode),
          !initialAllowWrite, constraints.requiresStrictReadOnly)].some(name => this.ctx.tools?.getRegistration?.(name, caller));
      using memory = caller && mayRead ? holdMnemonTurn(this.ctx, caller, runSignal, this.lifetime.signal) : undefined;
      assertPolicy();
      this.checkParent(caller, writeBoundary, inspectedTarget?.worktree.repoRoot ?? baseCwd);
      const executionImages = startImages.length
        ? finalAgent === 'codex' ? this.tracker.resolveImages(runId, startImages, false)
          : startImages.map((image, index) => ({ ...image, dataBase64: images[index]!.dataBase64! }))
        : [];
      if (selection.explanation.excluded.length) {
        // Keep free-form exclusion diagnostics out of persisted transcripts.
        this.tracker.upsertTranscript(runId, { id: 'route-selection', kind: 'status', at: Date.now(),
          title: selection.explanation.summary });
      }
      const route = {routeSummary: selection.explanation.summary, ...(chosen.accountId && {accountId: chosen.accountId})};

      let effectiveCwd = baseCwd;
      let useWorktree = requestedWorktree;
      let effectiveAllowWrite = initialAllowWrite;
      let worktreeInfo: LocalAgentWorktreeInfo | undefined;
      if (useWorktree) {
        const wtLabel = 'Creating isolated Git worktree…';
        this.tracker.setPhase(runId, 'selecting', wtLabel, false);
        try {
          worktreeInfo = await createLocalAgentWorktree(baseCwd, runId, {
            ...this.worktreeCreateOptions(localCfg),
            ...(verification && { verificationBase: verification.base, worktreeSyncUncommitted: false, requireNewDirectory: true }),
            authorizeRepo: root => {
              runSignal.throwIfAborted();
              assertPolicy();
              this.checkParent(caller, 'worktree', root);
            },
          });
          effectiveCwd = worktreeInfo.path;
          this.tracker.updateMeta(runId, { cwd: effectiveCwd, worktree: worktreeInfo, readOnly: false });
          const setupParts: string[] = [];
          const synced = worktreeInfo.syncedDirtyFiles ?? 0;
          if (worktreeInfo.omittedDirtyFiles) setupParts.push(`started from HEAD, omitted ${worktreeInfo.omittedDirtyFiles} uncommitted files`);
          if (synced > 0) setupParts.push(`synced ${synced} uncommitted file${synced === 1 ? '' : 's'}`);
          if (worktreeInfo.setup?.linked.length) setupParts.push(`linked: ${worktreeInfo.setup.linked.join(', ')}`);
          if (worktreeInfo.setup?.copied.length) setupParts.push(`copied: ${worktreeInfo.setup.copied.join(', ')}`);
          if (worktreeInfo.setup?.setupRan) setupParts.push('setup ran');
          const detailText = setupParts.length > 0 ? `${worktreeInfo.path} (${setupParts.join(' · ')})` : worktreeInfo.path;
          this.tracker.upsertTranscript(runId, {
            id: 'worktree-created',
            kind: 'status',
            at: Date.now(),
            title: `Isolated Git worktree ready (${worktreeInfo.branch})`,
            detail: detailText,
            tone: 'info',
          });
          if (worktreeInfo.setup?.warnings?.length) {
            this.tracker.upsertTranscript(runId, {
              id: 'worktree-setup-warning',
              kind: 'status',
              at: Date.now(),
              title: 'Worktree environment setup warnings',
              detail: worktreeInfo.setup.warnings.join(' | '),
              tone: 'warning',
            });
          }
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          if (autoWorktree && constraints.writeMode !== 'worktree' && /requires a Git repository/i.test(reason)) {
            useWorktree = false;
            effectiveAllowWrite = false;
            admittedBoundary = 'read-only';
            this.tracker.updateMeta(runId, { readOnly: true, routeDecision: decision(),
              evidence: { ...initialEvidence, writeBoundary: admittedBoundary } });
            this.tracker.upsertTranscript(runId, {
              id: 'worktree-fallback',
              kind: 'status',
              at: Date.now(),
              title: 'Not a Git repository — running read-only instead of auto-worktree',
              detail: baseCwd,
              tone: 'warning',
            });
          } else {
            throw err;
          }
        }
      }

      this.checkRequiredOperations(finalAgent, useWorktree ? 'worktree' : effectiveAllowWrite ? 'workspace-write' : 'read-only', approvalPolicy, constraints, chosenStatus);

      const boundaryLine = useWorktree
        ? WORKTREE_BOUNDARY
        : (effectiveAllowWrite ? undefined : READ_ONLY_BOUNDARY);
      const runningLabel = `${chosen.label} · ${finalModel}${finalEffort ? ` (${finalEffort})` : ''} running…`;
      this.tracker.setPhase(runId, 'running', runningLabel);
      this.driver.noteActivity(runId, { kind: 'phase', summary: runningLabel });

      runSignal.throwIfAborted();
      let appliedPolicy: LocalAgentPolicySnapshot | undefined;
      const execution = await this.withTurnCapabilityBridge(runSignal, finalAgent, caller, localCfg, effectiveCwd, !effectiveAllowWrite, explicitReadPaths, async (bridge, supplement, additionalReadRoots, context) => {
        memory?.bind(bridge?.memoryGrant);
        if (roleProfile) this.tracker.updateMeta(runId, {
          memoryToolNames: bridge?.hostToolNames?.filter(isMnemonReadOnlyTool) ?? [],
        });
        const categoryPrompt = buildCategoryPrompt(cat, prompt, {
          ...(context.contextGuidance && { contextGuidance: context.contextGuidance }),
          ...(roleProfile ? { roleProfile } : {}),
        });
        const fullPrompt = [boundaryLine, categoryPrompt, context.built?.text].filter(Boolean).join('\n\n');
        this.recordTurnContext(runId, 1, context);
        const check = () => {
          assertPolicy();
          this.checkParent(caller, admittedBoundary, worktreeInfo?.repoRoot ?? inspectedTarget?.worktree.repoRoot ?? baseCwd);
          this.checkExecutor(finalAgent, localCfg, chosenStatus, admittedBoundary, constraints);
        };
        const effectiveApprovalPolicy = finalAgent === 'agy' ? approvalPolicy : 'auto';
        appliedPolicy = createLocalAgentPolicySnapshot({
          writeBoundary: useWorktree ? 'worktree' : effectiveAllowWrite ? 'workspace-write' : 'read-only',
          approvalPolicy: effectiveApprovalPolicy,
          cwd: effectiveCwd,
          additionalReadRoots: additionalReadRoots.filter(root => root !== context.sessionReadRoot),
          systemInstructions: supplement,
        });
        const sysParts = [supplement].filter((s): s is string => Boolean(s));
        return this.runFreshTurn(runId, worktreeInfo, chosenStatus, selection, { check, decision }, route, {
          approvalPolicy: effectiveApprovalPolicy,
          ...(args.requireTaskReport ? { requireTaskReport: true } : {}),
          agent: finalAgent,
          ...(constraints.requiresMcpBridge && { requiresMcpBridge: true }),
          ...(constraints?.requiresImage && { requiresImage: true }),
          ...(constraints?.requiresStrictReadOnly ? { requiresStrictReadOnly: true } : {}),
          ...route,
          command: chosenStatus.command ?? '',
          ...this.agyTerminalOptions(finalAgent, caller, localCfg, useWorktree),
          cliModel: finalCliModel,
          ...(finalCliEffort ? { cliEffort: finalCliEffort } : {}),
          ...(source === 'coordinator' && !effectiveAllowWrite && !args.requireTaskReport && { coordinatorAnalysis: true }),
          prompt: fullPrompt,
          ...(executionImages.length ? { images: executionImages } : {}),
          ...(sysParts.length > 0 ? { systemInstructions: sysParts.join('\n\n') } : {}),
          cwd: effectiveCwd,
          allowWrite: effectiveAllowWrite,
          ...(additionalReadRoots.length ? { additionalReadRoots } : {}),
          ...this.delegatedAccess(caller, finalAgent),
          timeoutMs: localCfg.timeoutSeconds * 1000,
          signal: runSignal,
          turnIndex: 1,
          ...fastOpts,
          ...(bridge ? { capabilityBridge: bridge } : {}),
        });
      }, approvalPolicy, constraints, originatingStep, opened, bound,
        worktreeInfo?.repoRoot ?? inspectedTarget?.worktree.repoRoot ?? baseCwd,
        memory && !memory.isCurrent() ? 'disabled' : roleProfile?.memoryMode);

      if (appliedPolicy || execution.continuationMode || execution.fastApplied !== undefined) {
        this.tracker.updateMeta(runId, {
          ...(appliedPolicy ? { appliedPolicy } : {}),
          ...(execution.continuationMode ? { continuationMode: execution.continuationMode } : {}),
          ...(execution.fastApplied !== undefined ? { fastApplied: execution.fastApplied } : {}),
        });
      }

      return {
        turn: 1,
        status: 'completed',
        runId,
        continuationMode: execution.continuationMode ?? 'new_thread',
        ...(execution.fastApplied !== undefined ? { fastApplied: execution.fastApplied } : {}),
        agent: finalAgent,
        ...route,
        agentLabel: chosen.label,
        model: finalModel,
        effort: finalEffort ?? null,
        cliModel: finalCliModel,
        selectionMode: selection.selectionMode,
        category: cat.id,
        readOnly: !effectiveAllowWrite,
        ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
        durationMs: execution.durationMs,
        ...(execution.threadId ? { threadId: execution.threadId } : {}),
        ...(execution.usage ? { usage: execution.usage } : {}),
        ...(execution.policyDenials ? { policyDenials: execution.policyDenials } : {}),
        ...(execution.pendingQuestion ? { pendingQuestion: execution.pendingQuestion } : {}),
        evidence: execution.evidence,
        response: execution.response,
      };
    };

    let done: Promise<CompletedLocalTurn>;
    try {
      preparation[Symbol.dispose]();
      uiPreparation[Symbol.dispose]();
      done = this.launchManagedTurn(caller, runId, 1, runInBackground && !!callId, executePipeline,
        runInBackground ? undefined : signal, opened?.dispose);
    } catch (error) {
      await dispose();
      disposeUiHandle();
      throw error;
    }
    if (uiId) {
      const releaseUiHandle = () => {
        const snap = this.tracker.get(runId, false);
        if (!snap?.canResume) disposeUiHandle();
      };
      void done.then(releaseUiHandle, releaseUiHandle);
    }
    const bgReceipt = (detached = false) => {
      const snap = this.tracker.get(runId, false);
      return JSON.parse(JSON.stringify({
        status: 'background', ...(detached ? { detached: true } : {}), runId, turn: 1, category: cat.id, description,
        selectionMode: selection.selectionMode,
        readOnly: !initialAllowWrite,
        ...(requestedWorktree ? { worktreeRequested: true } : {}),
        ...(snap?.evidence ? { evidence: snap.evidence } : {}),
        ...(snap?.accountId ? { accountId: snap.accountId } : {}),
        ...(snap?.profileId ? { profileId: snap.profileId, ...(snap.profileRevision !== undefined ? { profileRevision: snap.profileRevision } : {}),
          ...(snap.memoryMode ? { memoryMode: snap.memoryMode } : {}), ...(snap.memoryToolNames?.length ? { memoryToolNames: snap.memoryToolNames } : {}) } : {}),
        ...(snap?.routeSummary ? { routeSummary: snap.routeSummary } : {}),
        agent: finalAgent, agentLabel: chosen.label,
      }));
    };
    if (!runInBackground) return await this.driver.waitOrDetach(runId, done, () => bgReceipt(true));
    return bgReceipt();
  }

  routeActions(): LocalAgentRouteActions {
    return buildLocalAgentRouteActions({
      ...(this.analytics && { analytics: this.analytics }),
      delivery: async (input, signal) => {
        try {
          if (input.action === 'diff') {
            if (!this.worktreeBaseDir) throw new Error('storage_unavailable');
            return await deliveryDiff(this.manualHost(this.worktreeBaseDir, signal), input);
          }
          using operation = this.sessionWork.begin(input.sessionId);
          signal = AbortSignal.any([signal, operation.signal]);
          return await handleDelivery(input, {
            tracker: this.tracker,
            owner: () => {
              const owner = this.ctx.agents?.get(SessionId(input.sessionId));
              return owner && this.access.root(owner) ? owner : undefined;
            },
            verify: async (request, runs, owner) => {
              if (!this.worktreeBaseDir) throw new Error('target_write_denied');
              const first = runs[0]!;
              this.checkParent(owner, 'worktree', first.worktree!.repoRoot);
              const base = await verificationBase(this.manualHost(this.worktreeBaseDir, signal),
                runs.map(deliveryMember), request.targetRef, request.tree, request.head);
              operation.signal.throwIfAborted();
              const metadata = { group: first.deliveryGroup!, targetRef: request.targetRef, tree: request.tree,
                head: request.head, sources: runs.map(r => r.runId), sourceTurns: runs.map(r => r.turns!),
                repoId: base.repoId, candidateCommit: base.commit };
              const receipt = await this.startPreparedTurn('workbench', {
                cwd: base.repo, category: first.category, worktree: true, writeMode: 'worktree', requiresShell: true,
                requireTaskReport: true, description: 'Integration check · ' + first.deliveryGroup,
                prompt: 'Verify the combined candidate in this isolated checkout. Run relevant project tests. Do not edit source, commit or push. Report exact checks and outcomes. If a test runner gives exact counts, include optional tests: {passed, failed, skipped} as integers in your final task-report JSON. Omit counts when unknown. Use partial or blocked if any checks fail or cannot run.',
              }, owner, undefined, true, signal, undefined, { base, metadata });
              return receipt.runId as string;
            },
          });
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : 'delivery_unavailable' };
        }
      },
      tracker: this.tracker,
      adapterRegistry: this.adapterRegistry,
      lifetimeSignal: this.lifetime.signal,
      stateDir: this.stateDir,
      worktreeBaseDir: this.worktreeBaseDir,
      config: () => this.access.config(),
      withWorktreeWrite: (runId, fn) => this.withWorktreeWrite(runId, fn),
      withSessionWrites: (runIds, fn) => this.maintenance.withSessionWrites(runIds, fn),
      startRunFromUi: (req, workbench) => this.startRunFromUi(req, workbench),
      previewRoute: (req, signal, owner, workbench) => this.previewRoute(req, signal, owner, workbench),
      resumeRunFromUi: (runId, prompt, options) => this.resumeRunFromUi(runId, prompt, options),
      queueActionFromUi: (runId, req) => this.queueActionFromUi(runId, req),
      handoffRunFromUi: (runId, req, request) => this.handoffRunFromUi(runId, req, request),
      manualHost: (baseDir, signal) => this.manualHost(baseDir, signal),
      discardWorktreeForRun: (runId, turn, token, signal) => this.maintenance.discardWorktreeForRun(runId, turn, token, signal),
      inspectWorktrees: scope => this.inspectWorktrees(scope),
      recoverCheckouts: runId => this.recoverCheckouts(runId),
      reconcileWorktrees: options => this.reconcileWorktrees(options),
      cleanupWorktreesAction: (options, signal) => this.maintenance.cleanupWorktreesAction(options, signal),
      reviewStorageForCleanup: (signal, language) => this.reviewStorageForCleanup(signal, language),
    });
  }

  private scheduleRunWorktreeReconcile(runId: string): void {
    this.maintenance.scheduleRunWorktreeReconcile(runId);
  }

  private reconcileEvictedWorktree(worktree: LocalAgentWorktreeInfo): Promise<void> {
    return this.maintenance.reconcileEvictedWorktree(worktree);
  }

  reconcileSingleRun(runId: string, options?: { autoClean?: boolean; emptyOnly?: boolean }) {
    return this.maintenance.reconcileSingleRun(runId, options);
  }

  inspectWorktrees(scope?: 'trees' | 'summary'): Promise<WorktreeStorageSnapshot> {
    return this.maintenance.inspectWorktrees(scope);
  }

  reviewStorageForCleanup(signal: AbortSignal, language: 'en' | 'zh' = 'en'): Promise<{ ok: true; snapshot: WorktreeStorageSnapshot; verdicts: SmartCleanupVerdict[] }> {
    return this.maintenance.reviewStorageForCleanup(signal, language);
  }

  reconcileWorktrees(options?: { runId?: string; autoClean?: boolean }, scheduled = false) {
    return this.maintenance.reconcileWorktrees(options, scheduled);
  }

  cleanupWorktreesAction(options: WorktreeCleanupRequest): Promise<WorktreeCleanupResult & { status?: number }> {
    return this.maintenance.cleanupWorktreesAction(options);
  }

  private recoverCheckouts(runId?: string) {
    return this.maintenance.recoverCheckouts(runId);
  }

  runScheduledWorktreeMaintenance(now = Date.now()): Promise<{ reconciled: number; cleaned: string[] }> {
    return this.maintenance.runScheduledWorktreeMaintenance(now);
  }

  stopMaintenanceTimers(): void {
    this.maintenance.stopMaintenanceTimers();
  }

  private disposal?: Promise<void>;

  dispose(): Promise<void> {
    return this.disposal ??= this.shutdown();
  }

  private async shutdown(invalidateDiscovery = true): Promise<void> {
    this.stopMaintenanceTimers();
    if (invalidateDiscovery) this.discovery.invalidate();
    this.lifetime.abort();
    try {
      await Promise.all([this.driver.dispose(), this.sessionWork.dispose()]);
      await this.maintenance.awaitAllWorktreeWrites();
    } finally {
      try { await this.tracker.dispose(); }
      finally { await this.analytics?.store.dispose(); }
    }
  }

  private withWorktreeWrite<T>(runId: string, action: () => Promise<T>): Promise<T> {
    return this.maintenance.withWorktreeWrite(runId, action);
  }

  private manualHost(baseDir: string, signal?: AbortSignal) {
    return this.maintenance.manualHost(baseDir, signal);
  }

  reviewWorktrees(
    owner: Agent,
    action: string,
    members: { runId: string; turn?: number; snapshot?: string }[],
    page: {
      offset?: number;
      path?: string;
      paths?: string[];
      includeDiff?: boolean;
      budgetBytes?: number;
      targetBranch?: string;
      commitMessage?: string;
      signal?: AbortSignal;
    } = {},
  ) {
    const review = () => this.maintenance.reviewWorktrees(owner, action, members,
      action === 'inspect' && !page.includeDiff && this.coordinator(owner)
        ? { ...page, includeDiff: false, compactInspection: true } : page);
    if (members.length === 1 && ['inspect', 'diff', 'file_diff'].includes(action) &&
        this.tracker.get(members[0]!.runId, false)?.sessionId === owner.id)
      return this.withWorktreeWrite(members[0]!.runId, review);
    return review();
  }

  activeAgents(mode: 'all' | 'automatic' = 'all'): LocalAgentId[] {
    let config: RoutingConfig;
    try { config = this.access.config(); } catch { return []; }
    const localCfg = effectiveLocalAgentsConfig(config.localAgents);
    const active = this.discovery.detectActiveAgents(localCfg);
    return active.filter(id => {
      if (mode === 'all') return true;
      // A cold model catalog is not a reason to hide an enabled participant.
      return participatesInRoute(id, this.adapterRegistry.manifest(id), {}, localCfg);
    });
  }

  localConfig(): LocalAgentsConfig {
    return effectiveLocalAgentsConfig(this.access.config().localAgents);
  }

  forget(agent: Agent): void {
    this.registry.coordinators.delete(agent);
    this.driver.release(agent);
    this.registry.set(agent, []);
  }

  private delegationVisible?: boolean;

  refreshVisibility(reason: 'startup' | 'config' | 'registration'): void {
    // Tool names depend only on whether any local adapter is enabled. Dispatch
    // still reads the current policy, account and model for every turn.
    const enabled = this.activeAgents().length > 0;
    if (reason === 'config' && this.delegationVisible === enabled) return;
    this.delegationVisible = enabled;
    for (const agent of this.ctx.agents?.list?.() ?? []) this.refresh(agent, enabled);
  }

  refresh(agent: Agent, enabled?: boolean): void {
    if (!this.access.root(agent) || this.access.mode?.(agent) === 'unavailable') {
      this.registry.set(agent, []);
      return;
    }
    if (this.coordinator(agent)) this.registry.coordinators.add(agent);
    else this.registry.coordinators.delete(agent);
    const tools = (enabled ?? (this.activeAgents().length > 0))
      ? [LOCAL_AGENT_DELEGATE_TOOL, LOCAL_AGENT_STATUS_TOOL, LOCAL_AGENT_BRIEF_TOOL]
      : [];
    if (tools.length || this.tracker.hasSessionRuns(String(agent.id))) {
      tools.push(LOCAL_AGENT_RESULT_TOOL, LOCAL_AGENT_CANCEL_TOOL, LOCAL_AGENT_WORKTREE_TOOL);
    }
    this.registry.set(agent, tools);
  }

  installWorkspaceLifecycle(): void {
    // Re-project retained runs even if their last turn never changes again.
    // The workspace registry installs the committed domain value after the
    // change event, so sample it on the next turn of the event loop.
    const dirty = new Set<string>();
    let pending: NodeJS.Immediate | undefined;
    const refresh = (id: string) => {
      dirty.add(id);
      pending ??= setImmediate(() => {
        pending = undefined;
        const ids = new Set(dirty);
        dirty.clear();
        if (!this.lifetime.signal.aborted) this.tracker.refreshOwners(ids);
      });
    };
    this.ctx.on('agent/created', ({ agent }) => { refresh(agent.id); return undefined; }, { global: true });
    this.ctx.on('agent/disposed', ({ agent }) => refresh(agent.id), { global: true });
    this.ctx.on('workspace/session-stop', ({ sessionIds }) => sessionIds.forEach(refresh), { global: true });
    this.ctx.on('workspace/session-archived', ({ sessionId }) => refresh(sessionId), { global: true });
    const restoring = new Set<string>();
    this.ctx.on('workspace/session-unarchiving', ({ sessionId }) => { restoring.add(sessionId); }, { global: true });
    this.ctx.on('domain/changed', event => {
      if (event.domain !== 'workspace' || event.table || !restoring.size) return;
      restoring.forEach(refresh);
      restoring.clear();
    }, { global: true });
    this.sessionWork.install(runs => {
      for (const id of runs) {
        const steer = this.pendingSteers.get(id);
        this.pendingSteers.delete(id);
        steer?.releaseImages?.();
        if (this.tracker.get(id, false)?.queuedPrompts?.length) this.tracker.setQueuePaused(id, true);
      }
    }, (id, prior) => {
      if (prior) {
        this.sessionContext.forgetSession(this.sessionWork.bindings.key(prior));
        bridgeUsage(this.ctx)?.forget(prior);
      }
      this.tracker.ownerDeleted(id, prior);
    });
  }

  install(): void {
    installLocalAgentTools({
      ctx: this.ctx,
      registry: this.registry,
      adapterRegistry: this.adapterRegistry,
      discovery: this.discovery,
      tracker: this.tracker,
      sessionContext: this.sessionContext,
      driver: this.driver,
      maintenance: this.maintenance,
      coverage: this.coverage,
      stateDir: this.stateDir,
      protectedRoots: owner => this.protectedRootOptions(owner),
      lifetime: this.lifetime,
      dispose: () => this.dispose(),
      config: () => this.access.config(),
      root: agent => this.access.root(agent) && !this.sessionWork.blocked(agent.id),
      coordinator: owner => this.coordinator(owner),
      isAgy: owner => Boolean(owner && this.access.isAgy?.(owner)),
      stopMaintenanceTimers: () => this.stopMaintenanceTimers(),
      refreshVisibility: reason => this.refreshVisibility(reason),
      matchesAccount: (run, requested) => this.matchesAccount(run, requested),
      reviewWorktrees: (owner, action, members, options) => this.reviewWorktrees(owner, action, members, options),
      queueActionFromTool: (runId, req, notify) => this.queueActionFromTool(runId, req, notify),
      startResumedTurn: (runId, owner, prompt, options, delivery) =>
        this.startResumedTurn(runId, owner, prompt, options, delivery),
      startPreparedTurn: (source, args, caller, callId, runInBackground, signal, originatingStep) =>
        this.startPreparedTurn(source, args as Parameters<LocalAgentTools['startPreparedTurn']>[1], caller, callId, runInBackground, signal, originatingStep),
    });
  }
}
