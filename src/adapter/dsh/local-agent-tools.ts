import { captureRouteDecision, type RouteDecision } from '../../core/route-decision.ts';
import { resolveRoutingConfig } from '../../core/routing-policy.ts';
import { coordinatorPlanning, type sessionMode } from './coordinator-preset.ts';
import { coordinatorResultPage, coordinatorWorktreeActions, pageItems } from './coordinator-delivery.ts';
import { assertNativePublicationSettled, checkNativeSetup, validateNativeCheckout, withNativeWorkspace } from './opencode-native-worktree.ts';
import { openCodeNativeManifest } from '../../core/agent-adapter.ts';
import { BenchmarkStore } from './benchmark-store.ts';
import { agyReadOnlyGuidance, availableOperations, operationParameters, requiredOperations, turnInputRequirements, unavailableOperations, workspaceRequirements } from '../../core/local-task-capabilities.ts';
import { taskReportPrompt } from '../../core/local-turn-receipt.ts';
import { AgentAdapterRegistry, resolveAdapterRegistry, type AdapterOptions } from '../agents/registry.ts';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { manageSession } from './agent-sessions.ts';
import { nativeTitle } from '../../core/agent-sessions.ts';
import { SessionId } from '@deepseek-ai/dsh-session';
import { defineTool, type ToolDefinition, type ToolStep } from '@deepseek-ai/dsh-tools';
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { resolveActiveRegistry } from '../../core/active-registry.ts';
import type { ContextRunRef } from '../../core/delegation-context.ts';
import { buildCategoryPrompt, validateDelegateArgs } from '../../core/delegation.ts';
import { resolveInspectedWorktree, resolveTurnDelegatedContext } from './delegation-context.ts';
import { SessionContextStore } from './session-context-store.ts';
import { delegationInput } from './delegation-input.ts';
import { buildHandoffPrompt } from '../../core/diff-annotations.ts';
import { DEFAULT_EFFORT_PROFILE, IncompatibleEffortProfile, scenarioRule } from '../../core/scenario-routing.ts';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import {
  buildCodexResumePolicyNotice,
  canResumeLocalAgentRun,
  createLocalAgentPolicySnapshot,
  isWorktreeClosedForResume,
  pendingPublication,
  isEmptyCleanedWorktree,
  isLocalAgentRunLive,
  truncateRunText,
  type LocalAgentPolicySnapshot,
  type LocalAgentRunEvidence,
  type LocalAgentPreviewRequest, type LocalAgentStartRequest, type LocalAgentPreviewSelection, type LocalAgentRunSnapshot,
  type LocalAgentWorktreeInfo,
  type WorktreeCleanupRequest, type WorktreeCleanupResult,
  type SmartCleanupVerdict,
  type WorktreeStorageSnapshot, type LocalAgentImageAttachment, validateLocalAgentImages,
} from '../../core/local-agent-runs.ts';
import {
  isSensitivePathSegment,
  isSubpath,
  type ProtectedRootOptions,
} from '../sandbox/paths.ts';
import {
  classifyWorkspaceRoot,
  isAncestorOfProtectedRoot,
  isCodexAccountPath,
  isInsideProtectedRoot,
  isProtectedExternalReadPath,
  isWithinRoots,
  sanitizeAdditionalReadRoots,
} from '../sandbox/path-policy.ts';
import {
  DELEGATED_APPROVAL_POLICIES,
  createAgyAttemptTimer, type AgyAttemptTiming,
  isDelegatedApprovalPolicy,
  executorInputRefusal, executorRefusal, manifestRefusal, missingManifestCapability,
  AccountModelUnsupportedError, chooseAccount, confirmedUnavailable,
  localAgentEnabled, participatesInRoute, automaticParticipation,
  type LocalAgentSelectionResult,
  routeSummary,
  formatLocalAgentLabel,
  effectiveHostCapabilitiesConfig, hostMcpBridgeKind,
  effectiveLocalAgentsConfig, openCodeWriteAllowed, sessionStorageFor, inheritHostConfigFor,
  findModelInAgent,
  isLocalAgentId,
  selectLocalAgentTarget, LocalCandidatesUnavailable,
  localTurnWriteBoundary,
  type HostToolCatalogItem,
  type DelegatedApprovalPolicy,
  type TaskConstraints,
  type LocalAgentWritePolicy,
  type LocalAgentId,
  type LocalAgentStatus,
  type LocalAgentsConfig,
} from '../../core/local-agents.ts';
import { scenarioSchema, workloads, focuses } from '../../core/reviewed-routing.ts';
import { routingConfigFingerprint, type RoutingConfig } from '../../core/routing-policy.ts';
import { listShareableHostToolsCatalog, startLocalAgentCapabilityBridge } from './local-agent-bridge.ts';
import type { CodexLiveTurnHandle } from './local-agent-codex-rpc.ts';
import { LocalAgentDiscovery, resolveLocalAgentCommand } from './local-agent-discovery.ts';
import {
  type LocalAgentBridgeBinding,
  type LocalAgentExecutionRequest,
  type LocalAgentExecutionResult,
  type LocalAgentStreamEvent,
} from './local-agent-executor.ts';
import { LocalAgentTurnDriver, resultPage, type CompletedLocalTurn, type LocalExecutionPolicy } from './local-agent-turn-driver.ts';
import { LocalAgentRunTracker } from './local-agent-tracker.ts';
import type {
  LocalAgentHandoffRequest,
  LocalAgentQueueRequest,
  LocalAgentResumeOptions,
  LocalAgentRouteActions,
} from './local-agent-run-routes.ts';
import {
  commonGitDirectory,
  createLocalAgentWorktree,
  discardLocalAgentWorktree,
  getLocalAgentWorktreeDiff,
  getLocalAgentWorktreeFileDiff,
  InvalidDiffPath,
  verifyManagedWorktree,
} from './local-agent-worktree.ts';
import { manualMerge } from './manual-merge.ts';
import type { NativeLoginIntent, NativeLoginIntentOptions } from '../agents/types.ts';
import { sameOriginLoginWorkbench } from './opencode-account-route.ts';
import { LOCAL_AGENT_START_PATH, LOCAL_AGENT_PREVIEW_PATH, LOCAL_AGENT_HANDOFF_PATH } from '../../core/local-agent-runs.ts';
import { loginModel, loginRouteGuard, mayUseNativeLogin, nativeLoginModel } from '../../core/opencode-login.ts';
import type { HostToolCoverage } from './reviewed-coverage.ts';
import { captureTurnSkill, type SkillRequest } from './turn-skill.ts';
import { allowedOpenCodeModel, openCodeMessage, openCodeModelAvailable, openCodeSupportsMcp, OpenCodeFailure } from '../../core/opencode.ts';
import {
  billingTarget,
  checkDirectWorkspace,
  checkRequiredBridgePolicy,
  checkWriteBoundary,
  coldRecoveryPrompt,
  directWorkspaceIdentity,
  EDIT_ONLY_WORKTREE_ERROR as editOnly,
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
import { buildLocalAgentRouteActions } from './dispatch/route-actions.ts';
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

export type LocalAgentRunner = (request: LocalAgentExecutionRequest) => Promise<LocalAgentExecutionResult>;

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
  readonly benchmarks: BenchmarkStore | undefined;
  readonly tracker: LocalAgentRunTracker;
  readonly sessionContext: SessionContextStore;
  private readonly runner: LocalAgentRunner;
  private readonly stateDir: string | undefined;
  private readonly protectedRootsProvider: (() => ProtectedRootOptions) | undefined;
  private readonly worktreeBaseDir: string | undefined;
  private readonly registry = new LocalToolRegistry();
  private readonly lifetime = new AbortController();
  private readonly pendingForks = new Set<string>();
  private readonly driver: LocalAgentTurnDriver;
  private readonly coverage: HostToolCoverage | undefined;
  private readonly pendingContexts = new Set<string>();
  private readonly pendingSteers = new Map<string, PendingSteerEntry>();
  private readonly steeringRuns = new Set<string>();
  private readonly uiRootHandles = new Set<{ dispose(): Promise<void> }>();
  private readonly liveControls = new Map<string, CodexLiveTurnHandle>();
  private readonly maintenance: LocalAgentWorktreeMaintenance;

  constructor(
    ctx: Context,
    access: LocalAgentAccess,
    dependencies?: AdapterOptions & {
      stateDir?: string;
      protectedRoots?: () => ProtectedRootOptions;
      discovery?: LocalAgentDiscovery;
      runner?: LocalAgentRunner;
      tracker?: LocalAgentRunTracker;
      policy?: LocalExecutionPolicy;
      coverage?: HostToolCoverage;
    },
  ) {
    this.ctx = ctx;
    this.access = access;
    this.stateDir = dependencies?.stateDir;
    this.protectedRootsProvider = dependencies?.protectedRoots;
    this.sessionContext = new SessionContextStore(this.stateDir);
    this.benchmarks = dependencies?.stateDir ? new BenchmarkStore(dependencies.stateDir) : undefined;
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
        if (snapshot.worktree?.status !== 'active' || snapshot.worktree.openCodeEdit) return;
        if (!snapshot.worktree.agentMerge) this.scheduleRunWorktreeReconcile(snapshot.runId);
      },
      onRunEvicted: snapshot => {
        if (snapshot.worktree?.status === 'active' && !snapshot.worktree.agentMerge && !retainWorktree(snapshot)) {
          void this.reconcileEvictedWorktree(snapshot.worktree);
        }
      },
    });
    this.runner = dependencies?.runner ?? (request => this.adapterRegistry.get(request.agent).executeTurn(request));
    this.coverage = dependencies?.coverage;
    this.driver = new LocalAgentTurnDriver(this.tracker, owner => this.access.root(owner),
      dependencies?.policy ?? {}, text => this.ctx.logger.warn(text));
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
      localConfig: () => this.localConfig(),
      checkParent: (owner, boundary, workspace) => this.checkParent(owner, boundary, workspace),
      runCleanupReview: (prompt, baseDir, window) => this.runCleanupReviewTurn(prompt, baseDir, window),
    });
  }

  private async runCleanupReviewTurn(prompt: string, baseDir: string, window: AbortSignal): Promise<string> {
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
      reviewer.lifetime.abort();
      await reviewer.driver.dispose();
      await Promise.all([...reviewer.uiRootHandles].map(handle => handle.dispose()));
      reviewer.uiRootHandles.clear();
    }
  }

  listShareableHostTools(preferredOwner?: Agent, options?: { resolveOrigins: boolean }): HostToolCatalogItem[] {
    if (typeof this.ctx.tools?.getAll !== 'function') return [];
    const owner = preferredOwner
      ?? (typeof this.ctx.agents?.list === 'function'
        ? this.ctx.agents.list().find(candidate => this.access.root(candidate))
        : undefined);
    try {
      const auditedRoot = owner ? this.coverage?.auditedRoot?.(owner) : undefined;
      return listShareableHostToolsCatalog(this.ctx, owner, auditedRoot, options);
    } catch {
      return [];
    }
  }

  private isParentReadOnly(owner?: Agent): boolean {
    if (!owner) return false;
    if (this.coordinator(owner) && coordinatorPlanning(this.ctx, owner)) return true;
    const mode = (owner.ctx ?? this.ctx).get?.('sandboxPolicy')?.resolve({ session: owner.session })?.mode;
    return mode === 'read-only';
  }

  private isHostFullAccess(owner?: Agent): boolean {
    if (!owner) return false;
    const scope = owner.ctx ?? this.ctx;
    const mode = scope.get?.('sandboxPolicy')?.resolve({ session: owner.session })?.mode;
    if (mode !== 'danger-full-access') return false;
    // DSH's `auto` preset binds `sandbox: 'danger-full-access'` with `approval: 'ask'`.
    // Only explicit `danger-full-access` (never `auto`) unmasks host credentials in child agents.
    const preset = (scope.get?.('permissionPresets') as { current?(s: unknown): string } | undefined)?.current?.(owner.session);
    if (preset === 'auto') return false;
    const approval = scope.get?.('approval') as { overrideOf?(s: unknown): string | undefined; config?: { policy?: string } } | undefined;
    const effectiveApproval = approval?.overrideOf?.(owner.session) ?? approval?.config?.policy;
    if (effectiveApproval === 'ask') return false;
    return true;
  }

  private protectedRootOptions(owner?: Agent): ProtectedRootOptions {
    const provided = this.protectedRootsProvider?.() ??
      (this.ctx.get?.('octopusProtectedRoots') as (() => ProtectedRootOptions) | undefined)?.();
    const hostFullAccess = this.isHostFullAccess(owner);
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
    if (this.stateDir) {
      const reserved = join(this.stateDir, 'opencode-edit-lar-');
      if (resolve(cwd).startsWith(reserved) || (existsSync(cwd) && realpathSync.native(cwd).startsWith(reserved)))
        throw new PreparationRefused(editOnly.error);
    }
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
    if (!this.access.root(owner) || (owner.session?.id && owner.session.id !== owner.id) ||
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

  private checkNativeParent(owner: Agent | undefined, config: LocalAgentsConfig, cwd: string) {
    checkNativeSetup(config);
    if (!owner || !(owner.ctx ?? this.ctx).get('sandboxPolicy')?.resolve({ session: owner.session }))
      throw new PreparationRefused('OpenCode native writes require the owning local session and its host write policy.');
    if (isProtectedExternalReadPath(cwd, this.protectedRootOptions()))
      throw new PreparationRefused('OpenCode native writes require an eligible source repository.');
    this.checkParent(owner, 'worktree', cwd);
  }

  private checkDirectOpenCodeParent(owner: Agent | undefined, config: LocalAgentsConfig, cwd: string) {
    if (config.writePolicy !== 'workspace-write' || !this.stateDir || !owner ||
        !(owner.ctx ?? this.ctx).get('sandboxPolicy')?.resolve({ session: owner.session }) ||
        isProtectedExternalReadPath(cwd, this.protectedRootOptions()) || isWithinRoots([this.stateDir], cwd) ||
        isWithinRoots([cwd], this.stateDir))
      throw new PreparationRefused('OpenCode direct writes require the direct workspace write policy, a local owning session with a write policy, and separate managed storage.');
    this.checkParent(owner, 'workspace-write', cwd);
    // Report a known publication refusal during preview, before reserving a
    // run or sending the prompt. Full directory stamps are still checked at use.
    const root = statSync(cwd, { throwIfNoEntry: false });
    // Permit standard group-writable directories (e.g. Linux umask 0002 -> 0775); still block world-writable checkouts.
    if (!root?.isDirectory() || realpathSync.native(cwd) !== cwd || root.uid !== process.getuid?.() || (root.mode & 0o002))
      throw new PreparationRefused('OpenCode direct writes require an owner-controlled checkout that is not world-writable. Use an isolated worktree instead.');
    if (this.tracker.list().some(run => run.worktree?.repoRoot === cwd &&
        pendingPublication(run.worktree)))
      throw new PreparationRefused('A worktree publication needs attention before OpenCode direct writes.');
  }

  private checkExecutor(agent: string, cfg: LocalAgentsConfig, status: LocalAgentStatus | undefined,
    boundary: LocalAgentWritePolicy, constraints?: TaskConstraints): asserts status is LocalAgentStatus {
    const adapter = this.adapterRegistry.get(agent);
    const manifest = this.adapterRegistry.manifest(agent)!;
    if (agent === 'opencode' && status?.code) throw new PreparationRefused(openCodeMessage(status.code));
    if (!localAgentEnabled(cfg, agent, manifest) || !status?.enabled || !status.available ||
        (status.signedIn === false && !status.accounts?.some(a => a.signedIn)))
      throw new PreparationRefused(`Local agent ${agent} is disabled or unavailable.`);
    if (adapter.requiresExecutable && !status.command)
      throw new PreparationRefused(`Local agent ${agent} has no executable path.`);
    const required = { ...constraints, writeMode: boundary };
    const native = agent === 'opencode' && openCodeWriteAllowed(cfg, boundary);
    const capability = native ? openCodeNativeManifest(manifest) : manifest;
    const refusal = executorRefusal(agent, capability, boundary, required, native)
      ?? manifestRefusal(capability, required, status)
      ?? (status.manifest && manifestRefusal(native ? openCodeNativeManifest(status.manifest) : status.manifest, required, status));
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
    for (;;) {
      request.signal.throwIfAborted();
      policy.check();
      let submitted = false;
      try {
        return await this.runTurn(runId, worktree, { ...request, ...route }, false, attempts, () => { submitted = true; });
      } catch (err) {
        if (request.agent === 'opencode' || request.turnSkill || !(err instanceof AccountModelUnsupportedError) || err.beforePrompt !== true || submitted ||
            request.signal.aborted || request.resumeThreadId || request.turnIndex !== 1 || selection.accountPinned ||
            !route.accountId || err.accountId !== route.accountId || err.model !== request.cliModel) throw err;
        triedAccounts.add(err.accountId);
        this.discovery.invalidate();
        const model = status.models.find(m => m.id === chosen.model);
        const accounts = status.accounts?.filter(a => !triedAccounts.has(a.accountId));
        if (!model || !accounts?.length) throw err;
        // A certified pre-prompt rejection may only change an unpinned account.
        // Revalidate the original policy and keep image requirements even without attachments.
        policy.check();
        const attached = !!request.images?.length;
        const next = chooseAccount({ ...status, accounts }, model, status.manifest, undefined, chosen.effort, [],
          attached, undefined, false, attached || !!request.requiresImage);
        if (!next?.accountId) throw err;
        excluded.unshift({ agent: chosen.agent, model: chosen.model, accountId: err.accountId,
          reason: 'account-unsupported', detail: 'Account rejected the model before submission.' });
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
          at: Date.now(), tone: 'warning', title: `Model selection failed on ${err.accountId}. Retrying on ${next.accountId}.` });
      }
    }
  }

  private recordTurnEvent(runId: string, event: LocalAgentStreamEvent): void {
    if (event.threadId || event.usage) {
      this.tracker.updateMeta(runId, {
        ...(event.threadId ? { threadId: event.threadId } : {}),
        ...(event.usage ? { usage: event.usage } : {}),
      });
    }
    if (event.usageOnly) return;
    this.driver.noteActivity(runId, {
      kind: event.kind,
      summary: event.summary,
      ...(event.transcript?.kind === 'tool' ? { toolStatus: event.transcript.status } : {}),
    });
    if (event.transcript) {
      this.tracker.upsertTranscript(runId, event.transcript);
    }
    this.tracker.appendEvent(runId, event.kind, event.summary, event.detail);
  }

  private async runTurn(runId: string, worktree: LocalAgentWorktreeInfo | undefined, request: TurnRequest, coldRecovery = false,
    attempts: AgyAttemptTiming[] = [], onSubmission?: () => void) {
    this.checkWorkspace(request.cwd, true);
    const approvalPolicy = request.approvalPolicy ?? (request.agyPermissionReview ? 'review' : 'auto');
    const evidence: LocalAgentRunEvidence = {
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
    const native = request.agent === 'opencode' && worktree?.openCodeNative === true ? worktree : undefined;
    if (worktree && (request.agent === 'agy' || native)) await verifyManagedWorktree(worktree);
    if (native) {
      request.checkOpenCodeTurn?.();
      await validateNativeCheckout(native, request.signal);
    }
    const turn = request.turnIndex ?? 1;
    // A retry shares both runId and turn with the rejected account.
    let collecting = true;
    const isCurrent = () => collecting && !request.signal.aborted && this.tracker.isLiveTurn(runId, turn);
    let control: CodexLiveTurnHandle | undefined;
    const clearControl = () => {
      if (control && this.liveControls.get(runId) === control) this.liveControls.delete(runId);
      control = undefined;
      if (evidence.openCodeGrant?.liveSteer) {
        delete evidence.openCodeGrant.liveSteer;
        if (isCurrent()) this.tracker.updateMeta(runId, { evidence });
      }
    };
    const cancel = () => {
      clearControl();
      request.capabilityBridge?.revoke?.();
    };
    request.signal.throwIfAborted();
    request.signal.addEventListener('abort', cancel, { once: true });
    let promptConfirmed = false;
    const timer = request.agent === 'agy' && request.accountId ? createAgyAttemptTimer() : undefined;
    try {
      const ownerSessionId = request.agent === 'opencode' ? this.tracker.get(runId, false)?.sessionId : undefined;
      const checkOpenCodeTurn = () => {
        const run = this.tracker.get(runId, false);
        if (!ownerSessionId || !isCurrent() || run?.sessionId !== ownerSessionId || run.agent !== 'opencode' ||
            run.cliModel !== request.cliModel || run.cliEffort !== request.cliEffort || run.accountId !== request.accountId ||
            (request.resumeThreadId && run.threadId !== request.resumeThreadId))
          throw new OpenCodeFailure('opencode_session_mismatch');
        const logged = this.adapterRegistry.get(request.agent)?.nativeLogin?.readTurn?.(request);
        const expectsWrite = Boolean(native || request.openCodeDirect || (worktree && request.allowWrite));
        if (logged && (logged.write !== expectsWrite || run.readOnly === logged.write ||
            run.threadId !== request.resumeThreadId || run.model !== request.cliModel || run.evidence?.writeBoundary !== evidence.writeBoundary))
          throw new OpenCodeFailure('opencode_denied');
        if (request.openCodeDirect) {
          request.checkOpenCodeTurn?.();
          if (run.readOnly || run.worktree || run.evidence?.writeBoundary !== 'workspace-write')
            throw new OpenCodeFailure('opencode_workspace');
        }
        if (native) {
          request.checkOpenCodeTurn?.();
          if (run.worktree?.openCodeNative !== true || run.worktree.directoryIdentity !== native.directoryIdentity ||
              run.worktree.path !== native.path || run.worktree.status !== 'active')
            throw new OpenCodeFailure('opencode_workspace');
        }
        if (run.cwd !== request.cwd) throw new OpenCodeFailure('opencode_workspace');
        try { checkDirectWorkspace(run); }
        catch { throw new OpenCodeFailure('opencode_workspace'); }
      };
      const deliver = request.turnSkill;
      let submittedSkill = false;
      if (deliver) {
        if (!ownerSessionId || request.agent !== 'opencode') throw new PreparationRefused('Invalid DSH skill target.');
        request.turnSkill = (model, signal, submit) => deliver(model, signal, body => {
          if (model !== request.cliModel) throw new OpenCodeFailure('opencode_skill');
          checkOpenCodeTurn();
          submittedSkill = true;
          return submit(body);
        });
      }
      const snapshot = this.tracker.get(runId, false);
      const nativeStorage = snapshot?.nativeStorage ?? 'shared';
      const localAgentsCfg = this.access.config().localAgents;
      const inheritHostConfig = request.agent === 'codex' || request.agent === 'agy' || request.agent === 'opencode'
        ? inheritHostConfigFor(localAgentsCfg, request.agent) : undefined;
      const archive = localAgentsCfg?.codexAutoArchive;
      const sessionTitle = request.agent === 'codex' && snapshot
        ? nativeTitle(snapshot.sessionTitle || snapshot.description, localAgentsCfg?.codexTitlePrefix) : '';
      const execute = (cwd: string) => this.runner({ ...request, cwd, nativeStorage,
        ...(inheritHostConfig !== undefined && { inheritHostConfig }),
        ...(this.stateDir && { stateDir: this.stateDir }),
        ...(request.agent === 'codex' && {
          autoArchive: archive ?? (nativeStorage === 'shared' && !request.accountId),
          hasQueuedPrompts: () => !!this.tracker.get(runId, false)?.queuedPrompts?.length,
        }),
        ...(sessionTitle && { sessionTitle }), ...(ownerSessionId && { runId, ownerSessionId, checkOpenCodeTurn }),
        ...(native && { openCodeNative: native }), approvalPolicy, inWorktree: worktree?.status === 'active',
        ...(timer ? { onAgyPhase: phase => {
          if (phase === 'execution' || phase === 'activity' || phase === 'recovery') onSubmission?.();
          timer.mark(phase);
        } } : {}),
        onLiveControl: handle => {
          if (!isCurrent()) return;
          if (!handle) return clearControl();
          onSubmission?.();
          control = handle;
          this.liveControls.set(runId, handle);
        },
        onEvent: event => {
          if (request.openCodeDirect && event.changedFiles) {
            evidence.changedFiles = event.changedFiles.slice(0, 256);
            if (event.changedFiles.length > 256) evidence.changedFilesTruncated = true;
            if (this.tracker.isLiveTurn(runId, turn)) this.tracker.updateMeta(runId, { evidence });
          }
          if (!isCurrent()) return;
          if (request.agent === 'opencode' && event.openCodeGrant) evidence.openCodeGrant = event.openCodeGrant;
          if (event.usage) onSubmission?.();
          if (!promptConfirmed && (event.promptAccepted || event.kind === 'message' ||
              event.kind === 'thinking' || event.kind === 'tool' || event.agyTerminalRequested)) {
            promptConfirmed = true;
            onSubmission?.();
            if (turn > 1) this.tracker.confirmTurnPrompt(runId, turn);
          }
          if (request.agent === 'agy' && !request.allowWrite && !worktree && (event.threadId || event.agyTerminalRequested || event.agyCliVersion)) {
            const probe = evidence.agyReadOnlyProbe ??= { observedTerminalRequest: false };
            if (event.agyTerminalRequested) probe.observedTerminalRequest = true;
            if (typeof event.agyCliVersion === 'string' && event.agyCliVersion.length <= 48 &&
                /^v?\d+(?:\.\d+){1,4}(?:-(?:alpha|beta|rc|dev)(?:[.-]?\d+)?)?$/.test(event.agyCliVersion)) probe.cliVersion = event.agyCliVersion;
          }
          if (request.requireOriginalThread && event.threadId && event.threadId !== request.resumeThreadId) {
            if (request.agent === 'opencode') throw new OpenCodeFailure('opencode_session_mismatch');
            throw new PreparationRefused('Repair requires the original thread.');
          }
          this.recordTurnEvent(runId, event);
        },
      });
      // A successor edits a disposable copy too. Keep the same sealed checkout
      // and publication boundary across executor changes.
      const inherited = worktree?.openCodeNative && request.agent !== 'opencode';
      const checkInherited = () => {
        const active = this.tracker.get(runId, false);
        const owner = active?.sessionId && this.ctx.agents.get(SessionId(active.sessionId));
        const cfg = effectiveLocalAgentsConfig(this.access.config().localAgents);
        if (!isCurrent() || !owner || active?.worktree?.status !== 'active' ||
            active.worktree.path !== worktree?.path || !localAgentEnabled(cfg, request.agent))
          throw new PreparationRefused('Transferred worktree is no longer authorized.');
        this.checkNativeParent(owner, cfg, active.worktree.repoRoot);
      };
      if (inherited) {
        checkInherited();
        await verifyManagedWorktree(worktree);
      }
      const execution = inherited ? await withNativeWorkspace(worktree, this.stateDir!, request.signal, checkInherited, execute)
        : await execute(request.cwd);
      if (request.agent === 'opencode') {
        const login = this.adapterRegistry.get(request.agent)?.nativeLogin?.readTurn?.(request);
        if (login && (!evidence.openCodeGrant?.nativeLogin || (!login.write && execution.changedFiles) ||
            (!!login.resume ? (execution.resumedVia !== 'load' && execution.resumedVia !== 'resume') : !!execution.resumedVia)))
          throw new OpenCodeFailure('opencode_denied');
        if (!isCurrent() || (!login && !execution.threadId) || (request.resumeThreadId &&
            (execution.threadId !== request.resumeThreadId || execution.continuationMode !== 'resumed_thread')))
          throw new OpenCodeFailure('opencode_session_mismatch');
        if (execution.changedFiles) {
          evidence.changedFiles = execution.changedFiles.slice(0, 256);
          if (execution.changedFiles.length > 256) evidence.changedFilesTruncated = true;
        }
        if (deliver && !submittedSkill) throw new OpenCodeFailure('opencode_skill');
      }
      if (request.requireOriginalThread && ((execution.threadId && execution.threadId !== request.resumeThreadId) ||
          (execution.continuationMode && execution.continuationMode !== 'resumed_thread')))
        throw new PreparationRefused('Repair requires the original thread.');
      if (execution.threadId) evidence.threadId = execution.threadId;
      evidence.continuationMode = coldRecovery ? 'restarted_with_history'
        : execution.continuationMode ?? (request.resumeThreadId ? 'resumed_thread' : 'new_thread');
      if (execution.resumedVia) evidence.resumedVia = execution.resumedVia;
      const pendingQuestion = request.capabilityBridge?.pendingQuestion?.() ?? execution.pendingQuestion;
      return {
        ...execution,
        ...(pendingQuestion ? { pendingQuestion } : {}),
        continuationMode: evidence.continuationMode,
        evidence,
      };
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
    if (agentId === 'opencode' && explicitFast !== undefined) throw new PreparationRefused('OpenCode does not support fast mode.');
    if (agentId !== 'codex') return {};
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

  private async withTurnCapabilityBridge<T>(
    executor: LocalAgentId,
    owner: Agent | undefined,
    localCfg: LocalAgentsConfig,
    cwd: string,
    readOnlyRun: boolean,
    explicitReadPaths: readonly string[] | undefined,
    fn: (bridge: LocalAgentBridgeBinding | undefined, supplement: string | undefined, additionalReadRoots: readonly string[]) => Promise<T>,
    approvalPolicy?: DelegatedApprovalPolicy,
    requiresMcpBridge = false,
    originatingStep?: ToolStep,
    opened?: Awaited<ReturnType<LocalAgentTools['openTurnBridge']>>,
    sessionContextDir?: string,
    parentWorkspace?: string,
  ): Promise<T> {
    const { bridge, supplement, additionalReadRoots } = opened ?? await this.openTurnBridge(
      executor, owner, localCfg, cwd, readOnlyRun, explicitReadPaths, approvalPolicy, requiresMcpBridge, originatingStep, sessionContextDir, parentWorkspace);
    try {
      return await fn(bridge, supplement, additionalReadRoots);
    } finally {
      if (!opened) await bridge?.dispose().catch(() => {});
    }
  }

  private async openTurnBridge(executor: LocalAgentId, owner: Agent | undefined, localCfg: LocalAgentsConfig,
    cwd: string, readOnlyRun: boolean, explicitReadPaths?: readonly string[], approvalPolicy?: DelegatedApprovalPolicy,
    requiresMcpBridge = false, originatingStep?: ToolStep, sessionContextDir?: string, parentWorkspace?: string) {
    const manifest = this.adapterRegistry.get(executor).manifest;
    this.checkWorkspace(cwd);
    const bridgeKind = hostMcpBridgeKind(executor, manifest);
    if (bridgeKind === 'opencode-context' && requiresMcpBridge) throw new PreparationRefused(openCodeMessage('opencode_denied'));
    const refusal = executorInputRefusal(executor, manifest, turnInputRequirements(undefined, explicitReadPaths));
    if (refusal) throw new PreparationRefused(refusal);
    const readOnlyOps = availableOperations(executor, manifest.workspaceOperations, true, approvalPolicy === 'file-only');
    const shellAccess = readOnlyOps.includes('requiresShell');
    const mountableContextDir = sessionContextDir && (manifest.supportsAdditionalReadRoots || executor === 'codex')
      ? sessionContextDir
      : undefined;
    const run = (bridge?: Awaited<ReturnType<typeof startLocalAgentCapabilityBridge>>) => {
      if (requiresMcpBridge && !bridge) throw new PreparationRefused('Required MCP bridge is unavailable.');
      const explicit = explicitReadPaths ?? [];
      const skillRoots = bridge?.skillReadRoots ?? [];
      const hostContextRoots = mountableContextDir ? [mountableContextDir] : [];
      const additionalReadRoots = sanitizeAdditionalReadRoots([...explicit, ...skillRoots, ...hostContextRoots], cwd, 80, this.protectedRootOptions(owner));
      // Only discovered skill/context roots are optional. A requested root must still resolve to the validated path.
      if (explicit.some((path, i) => path !== additionalReadRoots[i]))
        throw new PreparationRefused('Additional read paths changed during preflight.');
      const mountedContextDir = mountableContextDir && additionalReadRoots.includes(mountableContextDir)
        ? mountableContextDir
        : undefined;
      const supplement = [
        executor === 'agy' && readOnlyRun
          ? agyReadOnlyGuidance(resolve(cwd), shellAccess, bridge, {
              explicitPaths: explicit,
              hasSkillRoots: skillRoots.length > 0,
              ...(mountedContextDir ? { contextDir: mountedContextDir } : {}),
            })
          : undefined,
        bridge?.buildCapabilityPromptSupplement(),
      ].filter(Boolean).join('\n');
      return { bridge, supplement: supplement || undefined, additionalReadRoots };
    };
    if (bridgeKind !== 'shared') {
      if (requiresMcpBridge) throw new PreparationRefused(`${manifest.label} has no compatible host tool bridge.`);
      return run();
    }
    const policy = effectiveHostCapabilitiesConfig(localCfg.hostCapabilities);
    if (!policy.enabled || typeof this.ctx.tools?.getAll !== 'function') {
      return await run();
    }
    let bridge: Awaited<ReturnType<typeof startLocalAgentCapabilityBridge>> | undefined;
    try {
      const auditedRoot = owner ? this.coverage?.auditedRoot?.(owner) : undefined;
      const session = owner?.session;
      const command = localCfg.agents[executor]?.command;
      const authTarget = parentWorkspace ?? cwd;
      bridge = await startLocalAgentCapabilityBridge({
        ctx: this.ctx,
        ...(owner ? { agent: owner, enableAskCoordinator: true } : {}),
        cwd,
        ...(auditedRoot ? { auditedRoot } : {}),
        policy,
        readOnlyRun,
        ...(originatingStep && { originatingStep }),
        lifetime: this.lifetime.signal,
        livePolicy: () => {
          const current = effectiveLocalAgentsConfig(this.access.config().localAgents);
          const liveManifest = this.adapterRegistry.manifest(executor);
          const root = owner ? this.coverage?.auditedRoot?.(owner) : undefined;
          if (owner?.session !== session || root?.root !== auditedRoot?.root ||
              !localAgentEnabled(current, executor, liveManifest) || current.agents[executor]?.command !== command ||
              hostMcpBridgeKind(executor, liveManifest) !== 'shared') return;
          // Revalidate parent authority against the source repository (`repoRoot`) for managed worktrees,
          // while separately checking the checkout path itself.
          this.checkParent(owner, 'read-only', authTarget);
          if (authTarget !== cwd) this.checkWorkspace(cwd);
          return effectiveHostCapabilitiesConfig(current.hostCapabilities);
        },
      });
    } catch (err) {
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
  ): Promise<CompletedLocalTurn> {
    const done = this.driver.launch(owner, runId, turn, notify, work, foreground);
    void done.then(
      payload => this.afterTurnSettled(owner, runId, turn,
        payload.receipt?.acceptance !== 'incomplete' && payload.receipt?.delivery !== 'missing'),
      () => this.afterTurnSettled(owner, runId, turn, false),
    );
    return done;
  }

  private afterTurnSettled(owner: Agent | undefined, runId: string, turn: number, succeeded: boolean): void {
    const settledSnap = this.tracker.get(runId, false);
    if (settledSnap?.turns !== turn) return;
    const settledRepoRoot = settledSnap.worktree?.repoRoot ?? settledSnap.cwd;
    const canPersistSessionProjection = Boolean(
      this.stateDir && (!settledRepoRoot || !isSubpath(resolve(this.stateDir), resolve(settledRepoRoot))),
    );
    if (succeeded && settledSnap.sessionId && canPersistSessionProjection) {
      const savedTurn = this.tracker.turnResult(runId, turn);
      if (savedTurn?.status === 'completed') {
        try {
          this.sessionContext.ensureRunProjection(settledSnap.sessionId, settledSnap, turn, savedTurn);
        } catch { /* best-effort projection; retried lazily on next dispatch */ }
      }
    }
    if (this.lifetime.signal.aborted || (owner && !this.access.root(owner))) {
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
          if (latest && !steer.itemId) { this.tracker.enqueuePrompt(runId, steer); this.tracker.setQueuePaused(runId, true); }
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
        ...(steer.images?.length ? { images: steer.images } : {}),
        ...(steer.model ? { model: steer.model } : {}),
        ...(steer.effort ? { effort: steer.effort } : {}),
      }, steer.itemId, steer.notify).then(result => {
        if (!result.ok) {
          if (!steer.itemId) this.tracker.enqueuePrompt(runId, steer);
          this.tracker.setQueuePaused(runId, true);
        }
      }).finally(() => steer.releaseImages?.());
      return;
    }

    const latest = this.tracker.get(runId, false);
    if (!latest) return;
    if (!latest.queuedPrompts?.length) {
      if (latest.worktree?.status === 'active' && !latest.worktree.openCodeEdit) {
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
    options: LocalAgentResumeOptions, signal: AbortSignal, toolCoordinator?: boolean, skill = false, forceRefresh = true) {
    const agent = run.agent;
    if (!agent || !this.adapterRegistry.manifest(agent))
      throw new PreparationRefused('The original local agent is unavailable.');
    if (run.sessionId !== owner?.id || (!owner && this.adapterRegistry.get(agent).requiresParent))
      throw new PreparationRefused('Open the owning session before resuming this run.');
    if (!this.matchesAccount(run, options.accountId) ||
        (run.accountId !== undefined && !run.accountId.trim()) ||
        (run.evidence?.accountId !== undefined && run.evidence.accountId !== run.accountId))
      throw new PreparationRefused('Cannot switch account on an in-place resume; use handoff instead.');
    const routing = this.access.config();
    const fingerprint = routingConfigFingerprint(routing);
    const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
    const storage = run.nativeStorage ?? 'shared';
    if (storage !== 'shared' && storage !== 'isolated') throw new PreparationRefused('Invalid original session storage.');
    const discovery = storage === sessionStorageFor(localCfg, agent, run.accountId)
      ? this.discovery : this.discovery.forHistoricalRun();
    if (agent === 'codex' && !run.accountId) localCfg.codexSessionStorage = storage;
    if (agent === 'opencode') localCfg.opencodeSessionStorage = storage;
    const boundary = resumeBoundary(run);
    const approval = turnApproval(agent, localCfg, options.approvalPolicy, run.evidence?.approvalPolicy);
    const workspace = run.worktree?.repoRoot ?? run.cwd;
    const model = options.model ?? run.model ?? run.cliModel;
    // A failed follow-up may have no submission evidence of its own. It must
    // never turn the original native thread into a legacy sandbox resume.
    const logged = agent === 'opencode' && (run.evidence?.openCodeGrant?.nativeLogin === true ||
      this.tracker.turnResult(run.runId, 1)?.evidence?.openCodeGrant?.nativeLogin === true);
    if (logged) {
      const last = this.tracker.turnResult(run.runId, run.turns ?? 1);
      const writable = boundary === 'worktree' ? run.worktree?.status === 'active' && !run.worktree.openCodeEdit : boundary === 'workspace-write' && !run.worktree;
      if (!owner || !run.turns || run.phase !== 'completed' || (writable ? run.readOnly : !run.readOnly || run.worktree) ||
          (!writable && boundary !== 'read-only') || run.evidence?.writeBoundary !== boundary || !run.threadId ||
          !run.evidence.openCodeGrant?.nativeLogin || run.evidence.threadId !== run.threadId ||
          last?.status !== 'completed' || last.evidence?.threadId !== run.threadId ||
          !last.evidence.openCodeGrant?.nativeLogin || !run.cwdIdentity || !run.cwd || run.accountId !== undefined ||
          run.cliModel !== model || run.model !== model || options.accountId !== undefined || options.fast !== undefined ||
          options.effort !== undefined || options.constraints?.requireFreeOpenCode)
        throw new PreparationRefused(openCodeMessage('opencode_session_mismatch'));
    }
    if (!run.threadId && !isLocalAgentRunLive(run.phase) && (!model || !workspace))
      throw new PreparationRefused('Cold recovery requires the original model and workspace. Start a new task or hand off explicitly.');
    if (!workspace && boundary !== 'read-only')
      throw new PreparationRefused('The original writable workspace is unavailable.');
    const cwd = run.worktree?.path ?? workspace ?? resolveWorkingDirectory(this.ctx, owner);
    const constraints = { ...options.constraints, ...turnInputRequirements(options.images, options.readPaths),
      requiresResume: !!run.threadId || !!options.constraints?.requiresResume,
      ...(options.images?.length && { requiresImage: true }) };
    let status: LocalAgentStatus | undefined;
    const originalMode = logged && this.coordinator(owner);
    const loginCurrent = logged && loginRouteGuard(resolveRoutingConfig(routing), run.category, model!, 'resume', boundary !== 'read-only');
    const checkPolicy = () => {
      signal.throwIfAborted();
      if (loginCurrent ? this.coordinator(owner) !== originalMode || !loginCurrent(resolveRoutingConfig(this.access.config()))
          : routingConfigFingerprint(this.access.config()) !== fingerprint)
        throw new PreparationRefused('Routing policy changed during preflight.');
      checkDirectWorkspace(run);
      if (toolCoordinator !== undefined && this.coordinator(owner) !== toolCoordinator)
        throw new PreparationRefused('Session mode changed. Refresh the available tools.');
      if (!localAgentEnabled(localCfg, agent, this.adapterRegistry.manifest(agent)))
        throw new PreparationRefused('Current routing policy does not allow resuming this local agent.');
      if (boundary === 'workspace-write' && localCfg.writePolicy !== 'workspace-write')
        throw new PreparationRefused('Current policy no longer allows direct workspace writes.');
      checkWriteBoundary(constraints, boundary);
      if (logged && boundary === 'workspace-write') this.checkDirectOpenCodeParent(owner, localCfg, cwd);
      if (agent === 'opencode' && boundary === 'worktree') {
        if (!run.worktree || run.worktree.openCodeEdit || run.worktree.status !== 'active' || run.phase !== 'completed' || !run.threadId ||
            run.accountId !== undefined || options.accountId !== undefined)
          throw new PreparationRefused('OpenCode worktree resume requires its active worktree and original thread.');
        if (run.worktree.openCodeNative) this.checkNativeParent(owner, localCfg, workspace ?? cwd);
      }
      this.checkParent(owner, boundary, workspace ?? cwd);
      // Signed-in read-only operations need this turn's probe, obtained below.
      if (!logged || boundary !== 'read-only' || status)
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
    let statuses = await discovery.probeAll(localCfg, { signal, route: { agent }, boundAgent: agent,
      forceRefresh: forceRefresh || (logged && constraints.requiresShell === true), includeNativeLogin: logged });
    status = statuses.find(s => s.id === agent);
    if (!forceRefresh && (!status?.available || (model && !status.models.some(m => m.id === model)))) {
      statuses = await discovery.probeAll(localCfg, { signal, route: { agent }, boundAgent: agent,
        forceRefresh: true, includeNativeLogin: logged });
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
    const effort = options.effort ?? (!options.model ? (agent === 'opencode' ? run.cliEffort : run.effort ?? run.cliEffort) : undefined);
    const selection = model ? selectLocalAgentTarget(localCfg, statuses, {
      agent, category: run.category, requestedModel: model, writeBoundary: boundary, approvalPolicy: approval,
      ...(agent === 'opencode' && { openCodeUse: 'resume' as const }),
      ...(routing.effortProfile && { effortProfile: routing.effortProfile }),
      ...(run.accountId ? { accountId: run.accountId } : { implicitOnly: true }), ...(effort && { requestedEffort: effort }),
      ...this.selectionManifests(statuses), constraints,
      scenario: { workload: 'repository-code', depth: 'routine', focus: 'none', image: !!constraints.requiresImage, minContextTokens: 0 },
    }) : undefined;
    if (selection?.accountId !== run.accountId) throw new PreparationRefused('Cannot change account on resume.');
    if (!!selection?.nativeLogin !== logged) throw new PreparationRefused(openCodeMessage('opencode_session_mismatch'));
    const login = logged && await this.prepareLogin(owner!, workspace!, status, model!, false, checkPolicy, {
      projection: boundary === 'read-only' && requiredOperations(constraints).length > 0,
      shell: boundary === 'read-only' && constraints.requiresShell === true,
      write: boundary !== 'read-only', skill, requireLoad: true, resume: { run: run.runId, owner: owner!.id, turn: run.turns!, thread: run.threadId! },
    }, run.category);
    const billing = selection ? billingTarget(status, selection, options, scenarioRule(routing.scenarioRoutes, run.category),
      () => routingConfigFingerprint(this.access.config()) === fingerprint, run) : {};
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
    return { agent, owner, cwd, localCfg, status, boundary, approval, evidence, route, billing, login, displayModel, displayEffort,
      cliModel: selection?.cliModel ?? '', cliEffort: selection?.cliEffort, fastOpts, checkPolicy,
      recheck: () => { recheck(); checkExecutor(); } };
  }

  private async executeResumedTurn(
    existing: LocalAgentRunSnapshot, prompt: string, turn: number, runSignal: AbortSignal,
    options: LocalAgentResumeOptions, plan: Awaited<ReturnType<LocalAgentTools['prepareContinuation']>>,
    capabilities: Awaited<ReturnType<LocalAgentTools['openTurnBridge']>>,
    resumeBaseline: {
      previousPolicy: LocalAgentPolicySnapshot | undefined;
      fallbackLegacy: Parameters<typeof buildCodexResumePolicyNotice>[3];
    },
    turnSkill?: TurnRequest['turnSkill'],
  ): Promise<CompletedLocalTurn> {
    const { runId } = existing;
    const { owner, agent, localCfg, status: chosenStatus, displayModel, displayEffort, cliModel, cliEffort,
      fastOpts, route, approval: resumeApprovalPolicy } = plan;
    const { bridge, supplement, additionalReadRoots } = capabilities;
    plan.checkPolicy();
    const effectiveCwd = existing.worktree?.path ?? plan.cwd;
    const effectiveAllowWrite = plan.boundary !== 'read-only';
    const cold = !existing.threadId;
    if (cold) {
      this.tracker.updateMeta(runId, { continuationMode: 'restarted_with_history' });
      this.tracker.upsertTranscript(runId, { kind: 'status', id: `cold-recovery-${turn}`, at: Date.now(),
        title: 'In-place cold recovery on a fresh thread', detail: effectiveCwd });
    }
    const wrappedPrompt = effectiveAllowWrite
      ? prompt
      : `${READ_ONLY_BOUNDARY}\n\n${prompt}`;
    const boundaryLine = existing.worktree?.status === 'active'
      ? WORKTREE_BOUNDARY
      : (effectiveAllowWrite ? undefined : READ_ONLY_BOUNDARY);
    const priorAnswer = agent !== 'opencode' && !cold ? this.tracker.turnResult(runId, turn - 1)?.response : undefined;
    const fallbackHistoryContext = priorAnswer
      ? `[Previous Session Context]\nTask: ${existing.description}\nPrior assistant report:\n${truncateRunText(priorAnswer, 8_000)}`
      : undefined;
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
      ...plan.billing,
      ...plan.login,
      approvalPolicy: resumeApprovalPolicy,
      ...(existing.worktree?.openCodeNative && { checkOpenCodeTurn: plan.checkPolicy }),
      ...(plan.login && plan.boundary === 'workspace-write' && {openCodeDirect: true, checkOpenCodeTurn: plan.checkPolicy}),
      ...(options?.requireTaskReport ? { requireTaskReport: true } : {}),
      agent,
      ...(options?.constraints?.requiresMcpBridge && { requiresMcpBridge: true }),
      ...(options?.constraints?.requiresImage && { requiresImage: true }),
      ...(options?.constraints?.requiresStrictReadOnly ? { requiresStrictReadOnly: true } : {}),
      ...route,
      ...this.agyTerminalOptions(agent, owner, localCfg, existing.worktree?.status === 'active'),
      command: chosenStatus.command ?? '',
      cliModel,
      ...(cliEffort ? { cliEffort } : {}),
      prompt: wrappedPrompt,
      ...(turnSkill && { turnSkill }),
      ...(options?.images?.length ? { images: options.images } : {}),
      ...(sysParts.length > 0 ? { systemInstructions: sysParts.join('\n\n') } : {}),
      ...(policyUpdateNotice ? { policyUpdateNotice } : {}),
      ...(fallbackHistoryContext ? { fallbackHistoryContext } : {}),
      cwd: effectiveCwd,
      allowWrite: effectiveAllowWrite,
      ...(additionalReadRoots.length ? { additionalReadRoots } : {}),
      ...(this.isHostFullAccess(owner) ? { hostFullAccess: true } : {}),
      timeoutMs: localCfg.timeoutSeconds * 1000,
      signal: runSignal,
      ...(existing.threadId ? { resumeThreadId: existing.threadId } : {}),
      ...(agent === 'opencode' && { requireOriginalThread: true }),
      turnIndex: turn,
      ...fastOpts,
      ...(bridge ? { capabilityBridge: bridge } : {}),
    }, cold);

    this.tracker.updateMeta(runId, {
      appliedPolicy: currentPolicy,
      ...(execution.threadId ? { threadId: execution.threadId } : {}),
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

  private startResumedTurn(runId: string, owner: Agent | undefined, prompt: string, options: LocalAgentResumeOptions = {},
    launch: { skill?: SkillRequest; originatingStep?: ToolStep; callId?: string; notify?: boolean; foreground?: AbortSignal; queuedItemId?: string } = {}) {
    const { foreground, queuedItemId } = launch;
    // Only a tool invocation has a host call ID. Bind its mode before waiting for the checkout lock.
    const toolCoordinator = launch.callId === undefined ? undefined : this.coordinator(owner);
    // Cleanup and resume must agree on which checkout is active. Release the
    // repository lock as soon as the driver owns the turn, before awaiting it.
    const start = async () => {
      const run = this.tracker.get(runId, false);
      if (!run) return { ok: false as const, status: 404, error: 'Run not found' };
      if (run.sessionArchived) return { ok: false as const, status: 409, error: 'Restore this session before continuing.' };
      if (isLocalAgentRunLive(run.phase)) return { ok: false as const, status: 409, error: 'Run is currently active' };
      let recreated: LocalAgentWorktreeInfo | undefined;
      let opened: Awaited<ReturnType<LocalAgentTools['openTurnBridge']>> | undefined;
      try {
        if (run.worktree?.status === 'active') assertNativePublicationSettled(run.worktree);
        const blocker = resumeBlocker(run);
        if (blocker) return { ok: false as const, status: 400, error: blocker };
        this.driver.checkAdmission(owner, runId);
        if (launch.skill && (!run.threadId || run.agent !== 'opencode'))
          throw new PreparationRefused('A DSH skill resume requires a bound OpenCode thread.');
        const signal = launch.skill?.signal ?? (foreground ? AbortSignal.any([foreground, this.lifetime.signal]) : this.lifetime.signal);
        const checkQueue = () => {
          if (queuedItemId && !this.tracker.get(runId, false)?.queuedPrompts?.some(item => item.id === queuedItemId))
            throw new PreparationRefused('Queued prompt is no longer available.');
        };
        checkQueue();
        const plan = await this.prepareContinuation(run, owner, options, signal, toolCoordinator, !!launch.skill);
        const turnSkill = launch.skill && await this.prepareSkill(launch.skill, plan.agent, plan.status, plan.cliModel, plan.boundary, run.accountId, plan.cliEffort);
        if (turnSkill) plan.recheck();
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
          if (worktree.openCodeNative) await validateNativeCheckout(worktree, signal);
        }
        const previous = this.tracker.turnResult(runId, run.turns ?? 1);
        const hasExplicitResumeContext = Boolean(
          options.context || options.focusFiles?.length || options.briefs?.length || options.contextFromRuns?.length,
        );
        const shouldMountResumeContext = hasExplicitResumeContext || run.delegatedContext?.directoryMounted === true;
        const resumeManifest = this.adapterRegistry.manifest(plan.agent);
        const resumeRepoRoot = worktree?.repoRoot ?? plan.cwd;
        const resumeStateOutsideCwd = Boolean(
          this.stateDir && !isSubpath(resolve(this.stateDir), resolve(resumeRepoRoot)),
        );
        const resumeMountable = Boolean(resumeStateOutsideCwd && (resumeManifest?.supportsAdditionalReadRoots || plan.agent === 'codex'));
        const resolvedResumeContext = shouldMountResumeContext
          ? resolveTurnDelegatedContext(
              owner ? String(owner.id) : undefined,
              this.tracker,
              this.sessionContext,
              {
                ...(options.context ? { context: options.context } : {}),
                ...(options.focusFiles?.length ? { focusFiles: options.focusFiles } : {}),
                ...(options.briefs?.length ? { briefs: options.briefs } : {}),
                ...(options.contextFromRuns?.length ? { contextFromRuns: options.contextFromRuns } : {}),
                excludeRunId: runId,
                includeDirectory: hasExplicitResumeContext,
              },
              owner ? resumeMountable : false,
            )
          : undefined;
        const baseExecutionPrompt = run.threadId ? prompt : await coldRecoveryPrompt({
          ...this.tracker.get(runId, true)!, ...(worktree && { worktree }),
        }, (run.turns ?? 1) + 1, previous?.error ?? previous?.response, prompt);
        const executionPrompt = resolvedResumeContext?.built?.hasAttachedContext
          ? [
              baseExecutionPrompt,
              resolvedResumeContext.contextGuidance,
              resolvedResumeContext.built.text,
            ].filter(Boolean).join('\n\n')
          : baseExecutionPrompt;
        plan.recheck();
        const capabilities = opened = await this.openTurnBridge(plan.agent, owner, plan.localCfg, cwd,
          plan.boundary === 'read-only', readPaths, plan.approval, options.constraints?.requiresMcpBridge, launch.originatingStep,
          resolvedResumeContext?.sessionReadRoot, worktree?.repoRoot ?? plan.cwd);
        // Recheck after all asynchronous preparation, before consuming any queued input.
        launch.skill?.check();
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
          turnMeta: { evidence: plan.evidence, readOnly: plan.boundary === 'read-only',
            background: notify,
            ...(readPaths.length && { readPaths }), ...(plan.route.routeSummary && { routeSummary: plan.route.routeSummary }),
            ...(plan.displayModel && { model: plan.displayModel, effort: plan.displayEffort, cliModel: plan.cliModel }),
            ...(plan.cliEffort && { cliEffort: plan.cliEffort }) },
          requireTaskReport: options.requireTaskReport || (run.agent === 'agy' && plan.boundary !== 'read-only') });
        if (!prepared) throw new PreparationRefused('Run could not enter resumed state');
        if (resolvedResumeContext?.built?.hasAttachedContext) {
          this.tracker.updateMeta(runId, { delegatedContext: resolvedResumeContext.built.summary });
          this.tracker.upsertTranscript(runId, {
            id: `delegated-context-t${prepared.turn}`,
            kind: 'status',
            at: Date.now(),
            title: resolvedResumeContext.built.statusSummary,
            tone: 'info',
          });
        }
        const executionOptions = executionImages ? { ...options, images: executionImages } : options;
        recreated = undefined; // The tracker now owns the new checkout.
        const done = this.launchManagedTurn(owner, runId, prepared.turn, notify,
          signal => this.executeResumedTurn(prepared.snapshot, executionPrompt, prepared.turn, signal,
            executionOptions, plan, capabilities, resumeBaseline, turnSkill), foreground);
        if (launch.skill) void done.then(launch.skill.dispose, launch.skill.dispose);
        const dispose = () => capabilities.bridge?.dispose().catch(() => {});
        void done.then(dispose, dispose);
        return { ok: true as const, ...prepared, done, evidence: plan.evidence };
      } catch (err) {
        await opened?.bridge?.dispose().catch(() => {});
        if (recreated) await discardLocalAgentWorktree(recreated);
        return { ok: false as const, status: 409, error: err instanceof Error ? err.message : String(err) };
      }
    };
    return this.withWorktreeWrite(runId, start);
  }

  /** Resume an existing run asynchronously (used by the interactive right-sidebar UI composer and queued drains). */
  async resumeRunFromUi(
    runId: string,
    prompt: string,
    options?: LocalAgentResumeOptions,
    queuedItemId?: string,
    notify?: boolean,
  ): Promise<{ ok: true; runId: string; turn: number } | { ok: false; status: number; error: string }> {
    if (options && 'sharedContext' in options)
      return { ok: false, status: 409, error: 'Request shared context from the owning session’s original tool step.' };
    if (options && 'editPaths' in options) return editOnly;
    if (options && 'skillName' in options)
      return { ok: false, status: 409, error: 'Request DSH skills from the owning session’s original tool step.' };
    const existing = this.tracker.get(runId, false);
    if (!existing) return { ok: false, status: 404, error: 'Run not found' };
    if (!this.matchesAccount(existing, options?.accountId))
      return { ok: false, status: 409, error: existing.agent === 'opencode' ? openCodeMessage('opencode_session_mismatch')
        : 'Cannot switch account on an in-place resume; use handoff instead' };
    const owner = existing.sessionId ? this.ctx.agents?.get?.(SessionId(existing.sessionId)) : undefined;
    const started = await this.startResumedTurn(runId, owner, prompt, options, {
      ...(queuedItemId ? { queuedItemId } : {}),
      ...(notify ? { notify: true } : {}),
    });
    return started.ok ? { ok: true, runId, turn: started.turn } : started;
  }

  private handoffQueueHost() {
    return {
      ctx: this.ctx,
      tracker: this.tracker,
      adapterRegistry: this.adapterRegistry,
      discovery: this.discovery,
      driver: this.driver,
      maintenance: this.maintenance,
      lifetimeSignal: this.lifetime.signal,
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
      checkNativeParent: (owner: Agent | undefined, config: LocalAgentsConfig, cwd: string) =>
        this.checkNativeParent(owner, config, cwd),
      checkExecutor: (agent: string, cfg: LocalAgentsConfig, status: LocalAgentStatus | undefined, boundary: LocalAgentWritePolicy) =>
        this.checkExecutor(agent, cfg, status, boundary),
      prepareLogin: (
        owner: Agent,
        cwd: string,
        status: LocalAgentStatus,
        model: string,
        automatic: boolean,
        policy: () => void,
        options: NativeLoginIntentOptions | undefined,
        category?: string,
      ) => this.prepareLogin(owner, cwd, status, model, automatic, policy, options, category),
      resolveCodexFastOptions: (agent: LocalAgentId, localCfg: LocalAgentsConfig, status: LocalAgentStatus, model: string, accountId?: string) =>
        this.resolveCodexFastOptions(agent, localCfg, status, model, accountId),
      agyTerminalOptions: (agent: LocalAgentId, owner: Agent | undefined, localCfg: LocalAgentsConfig, inWorktree: boolean) =>
        this.agyTerminalOptions(agent, owner, localCfg, inWorktree),
      isHostFullAccess: (owner?: Agent) => this.isHostFullAccess(owner),
      launchManagedTurn: (owner: Agent | undefined, runId: string, turn: number, notify: boolean, execute: (signal: AbortSignal) => Promise<CompletedLocalTurn>) =>
        this.launchManagedTurn(owner, runId, turn, notify, execute),
      withTurnCapabilityBridge: <T>(
        executor: LocalAgentId,
        owner: Agent | undefined,
        localCfg: LocalAgentsConfig,
        cwd: string,
        readOnly: boolean,
        originatingStep: undefined,
        task: (bridge: LocalAgentBridgeBinding | undefined, supplement: string | undefined, additionalReadRoots: readonly string[]) => Promise<T>,
        approvalPolicy?: DelegatedApprovalPolicy,
        parentWorkspace?: string,
      ) => this.withTurnCapabilityBridge(
        executor, owner, localCfg, cwd, readOnly, originatingStep, task, approvalPolicy, false, undefined, undefined, undefined, parentWorkspace,
      ),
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
    constraints: TaskConstraints | undefined, status?: LocalAgentStatus) {
    const hasOperations = requiredOperations(constraints).length > 0;
    const explicitCapability = constraints?.requiresStrictReadOnly || constraints?.requiresResume ||
      constraints?.requiresMcpBridge || constraints?.requiresWorktree || constraints?.writeMode === 'worktree';
    if (!hasOperations && !(agent === 'agy' && explicitCapability)) return;
    const registered = this.adapterRegistry.get(agent).manifest;
    const manifest = agent === 'opencode' && boundary !== 'read-only' ? openCodeNativeManifest(registered)! : registered;
    const operations = agent === 'opencode' && boundary === 'read-only' && status
      ? status.manifest?.workspaceOperations : manifest.workspaceOperations;
    const missing = unavailableOperations(agent, operations, boundary === 'read-only', approval === 'file-only', constraints);
    if (missing) throw new PreparationRefused(missing);
    if (agent !== 'agy') return;
    checkWriteBoundary(constraints, boundary);
    const capability = missingManifestCapability(manifest, { ...constraints, writeMode: boundary });
    if (capability) throw new PreparationRefused(`AGY cannot provide ${capability} for this turn.`);
  }

  private prepareRoute(args: LocalAgentPreviewRequest & { constraints?: TaskConstraints }, openCodeUse?: 'context' | 'skill' | 'edit' | 'image',
    includeNativeLogin = false, owner?: Agent) {
    const registry = resolveActiveRegistry(this.access.config());
    const routing = registry.config;
    const cat = registry.byId.get(args.category ?? (registry.byId.has('deep') ? 'deep' : registry.entries[0]?.id ?? ''));
    if (!cat) throw new PreparationRefused('Inactive or unknown category: ' + (args.category ?? 'deep'));
    const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
    const requestedAgent = args.agent;
    const approvalPolicy = turnApproval(requestedAgent, localCfg, args.approvalPolicy);
    if (requestedAgent !== undefined && !this.adapterRegistry.ids().includes(requestedAgent))
      throw new PreparationRefused('Unknown adapter: ' + requestedAgent);
    if (requestedAgent && !localAgentEnabled(localCfg, requestedAgent, this.adapterRegistry.manifest(requestedAgent)))
      throw new LocalCandidatesUnavailable(`${this.adapterRegistry.get(requestedAgent).manifest.label} is disabled in local agent settings.`);
    const requestedModel = args.model?.trim();
    if (args.requireFreeOpenCode || args.constraints?.requireFreeOpenCode)
      throw new PreparationRefused(openCodeMessage('opencode_retired'));
    const requestedEffort = args.effort?.trim();
    const accountId = args.accountId;
    const rule = scenarioRule(registry.config.scenarioRoutes, cat.id);
    if (rule?.needsLocalTarget && !requestedAgent && !requestedModel)
      throw new PreparationRefused('Select a local agent for this legacy route in Scenario routing.');
    const openCodeRoute = requestedAgent === 'opencode' ||
      (!requestedAgent && [rule?.primary, rule?.fallback].some(e => e?.channel === 'local' && e.agent === 'opencode'));
    const openCodeEnabled = !!localCfg.agents.opencode?.enabled && !!this.adapterRegistry.manifest('opencode');
    const autoOpenCode = openCodeEnabled && automaticParticipation('opencode', localCfg);
    const strict = (openCodeRoute || (includeNativeLogin && !requestedAgent && !rule?.primary && !rule?.fallback && autoOpenCode)) &&
      (args.requiresStrictReadOnly || args.constraints?.requiresStrictReadOnly);
    const mode = args.writeMode ?? args.constraints?.writeMode ?? (strict && args.worktree !== true ? 'read-only' : undefined);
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
    let loginCurrent: ReturnType<typeof loginRouteGuard> | undefined;
    const currentPolicy = () => {
      const current = resolveRoutingConfig(this.access.config());
      return loginCurrent ? this.coordinator(owner) === coordinating && loginCurrent(current)
        : routingConfigFingerprint(current) === fingerprint;
    };
    const assertPolicy = () => {
      if (!currentPolicy()) {
        throw new PreparationRefused('Local policy changed during preflight; no CLI task started. Do not change channels.');
      }
    };
    const confinedOpenCode = this.adapterRegistry.manifest('opencode')?.executionBoundary === 'confined';
    const nativeEligible = openCodeEnabled && mayUseNativeLogin(requestedAgent, requestedModel, rule, autoOpenCode) &&
      accountId === undefined &&
      !constraints.requireFreeOpenCode &&
      (confinedOpenCode || (!constraints.requiresMcpBridge &&
        (!constraints.requiresImage || openCodeUse === 'image') && !constraints.requiresAdditionalReadRoots));
    const prepare = async (runSignal: AbortSignal) => {
      const route = { agent: requestedAgent, rule, model: requestedModel };
      const statuses = await this.discovery.probeAll(localCfg, { route, signal: runSignal,
        includeNativeLogin: includeNativeLogin && nativeEligible,
        forceRefresh: args.refresh === true || constraints.requiresMcpBridge === true ||
          (nativeEligible && writeBoundary === 'read-only' && constraints.requiresShell === true),
        ...(args.refresh === true && { manualRefresh: true }),
        ...(requestedAgent && { boundAgent: requestedAgent }),
        dispatch: requestedAgent ?? 'auto' });
      runSignal.throwIfAborted();
      if (!nativeEligible) assertPolicy();
      const requested = requestedAgent === 'opencode' && statuses.find(s => s.id === requestedAgent);
      if (requested && requested.code) {
        const Refusal = confirmedUnavailable(requested) ? LocalCandidatesUnavailable : PreparationRefused;
        throw new Refusal(openCodeMessage(requested.code));
      }
      const eligible = statuses.filter(s => s.enabled && (!requestedAgent || s.id === requestedAgent));
      if (!eligible.some(s => s.available && s.models.length)) {
        const known = eligible.every(confirmedUnavailable);
        const details = eligible.map(s => `${s.id}: ${s.unavailableReason ?? s.code ?? 'probe inconclusive'}`).join('; ') || 'no enabled agent participates in this route';
        const Refusal = known ? LocalCandidatesUnavailable : PreparationRefused;
        throw new Refusal(`No CLI task started. ${known ? 'Local unavailable' : 'Local readiness unconfirmed'} (${details}). Report the blocker.`);
      }
      const evidence = await this.benchmarks?.snapshot();
      runSignal.throwIfAborted();
      if (!nativeEligible) assertPolicy();
      const selection = selectLocalAgentTarget(localCfg, statuses, {
        ...(openCodeUse && { openCodeUse }),
        ...(evidence && {benchmarks:[...evidence.terminal.rows,...evidence.frontier.rows]}),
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
      if (selection.nativeLogin && !openCodeUse) {
        const source = selection.nativeLogin === 'automatic' ? 'automatic'
          : requestedAgent === 'opencode' && requestedModel === selection.model ? 'named' : 'scenario';
        loginCurrent = loginRouteGuard(routing, cat.id, selection.model, source, initialAllowWrite,
          requestedEffort ? undefined : selection.cliEffort);
      }
      assertPolicy();
      if (accountId && !requestedAgent) {
        // Explicit-only executors were deliberately not probed on this route.
        // Check their non-secret inventory without activating them.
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
      const billing = billingTarget(chosenStatus, selection, args, route.rule, currentPolicy);
      return { chosenStatus, selection, billing };
    };
    const decisionContext = { configDigest: registry.configDigest, category: cat.id, scenario, rule, difficulty: args.difficulty };
    return { cat, localCfg, approvalPolicy, requestedWorktree, initialAllowWrite, autoWorktree, decisionContext,
      constraints, prepare, assertPolicy, writeBoundary, nativeEligible };
  }

  async previewRoute(args: LocalAgentPreviewRequest, signal = this.lifetime.signal, owner?: Agent, workbench?: Request) {
    try {
      const isWorkbench = sameOriginLoginWorkbench(workbench, LOCAL_AGENT_PREVIEW_PATH);
      if (owner && args.sessionId && args.sessionId !== String(owner.id))
        throw new PreparationRefused('The owning session changed.');
      const roots = owner ? [owner] : (this.ctx.agents?.list?.().filter(agent => this.access.root(agent)) ?? []);
      const chooseOwner = (error: string) => ({
        ok: false as const, status: 409, refused: true as const, error,
        sessionIds: roots.map(agent => String(agent.id)),
      });
      const caller = isWorkbench && args.sessionId ? roots.find(agent => String(agent.id) === args.sessionId)
        : roots.length === 1 ? roots[0] : undefined;
      // Only prepare the plan until the root is known; no probe runs before the owner check.
      const image = isWorkbench && args.agent === 'opencode' && args.requiresImage && loginModel(args.model);
      const route = this.prepareRoute(args, image ? 'image' : undefined, !!owner || isWorkbench, caller);
      if (isWorkbench && !caller && (args.sessionId || route.nativeEligible)) {
        return chooseOwner(roots.length ? 'Select the owning session' : 'Open the owning root session before previewing this route');
      }
      if (!owner && workbench && !isWorkbench && route.nativeEligible) {
        throw new PreparationRefused(openCodeMessage('opencode_denied'));
      }
      if (caller) this.checkParent(caller, route.writeBoundary, resolveWorkingDirectory(this.ctx, caller));
      const { selection, chosenStatus } = await route.prepare(AbortSignal.any([signal, this.lifetime.signal]));
      if (args.agent || args.accountId) markRequested(selection);
      if (caller) this.checkParent(caller, route.writeBoundary, resolveWorkingDirectory(this.ctx, caller));
      const registered = this.adapterRegistry.get(selection.agent).manifest;
      const manifest = selection.agent === 'opencode' && route.writeBoundary !== 'read-only'
        ? openCodeNativeManifest(registered)! : selection.agent === 'opencode' ? chosenStatus.manifest : registered;
      if (selection.agent === 'opencode' && route.writeBoundary === 'worktree')
        this.checkNativeParent(caller, route.localCfg, resolveWorkingDirectory(this.ctx, caller));
      if (selection.agent === 'opencode' && route.writeBoundary === 'workspace-write')
        this.checkDirectOpenCodeParent(caller, route.localCfg, resolveWorkingDirectory(this.ctx, caller));
      const readOnly = route.writeBoundary === 'read-only';
      if (selection.nativeLogin && readOnly && route.constraints.requiresShell) {
        if (!caller) throw new PreparationRefused(openCodeMessage('opencode_denied'));
        await this.prepareLogin(caller, resolveWorkingDirectory(this.ctx, caller), chosenStatus, selection.model,
          selection.nativeLogin === 'automatic', route.assertPolicy, { projection: true, shell: true }, route.cat.id);
        route.assertPolicy();
        this.checkParent(caller, 'read-only', resolveWorkingDirectory(this.ctx, caller));
      }
      const operations = image ? [] : availableOperations(selection.agent, manifest?.workspaceOperations, readOnly, route.approvalPolicy === 'file-only');
      const result: LocalAgentPreviewSelection = { ...selection,
        workspaceOperations: readOnly && selection.agent === 'opencode' && !route.constraints.requiresShell
          ? operations.filter(key => key !== 'requiresShell') : operations,
        agentLabel: selection.explanation.chosen.label,
        writeBoundary: route.writeBoundary, approvalPolicy: selection.agent === 'agy' ? route.approvalPolicy : 'auto' };
      // Only in-process previews can check that the original login binding is still live.
      const loginRow = owner && selection.nativeLogin && chosenStatus.models.find(m => m.id === selection.model);
      const activeLogin = loginRow && this.adapterRegistry.get(selection.agent)?.nativeLogin?.previewCurrent?.(loginRow);
      return { ok: true as const, selection: result, ...(activeLogin && { loginCurrent: () => {
        try {
          route.assertPolicy();
          this.checkParent(owner, route.writeBoundary, resolveWorkingDirectory(this.ctx, owner));
          return activeLogin();
        } catch { return false; }
      } }) };
    } catch (error) {
      if (error instanceof PreparationRefused) return { ok: false as const, refused: true as const, error: error.message, ...(error instanceof IncompatibleEffortProfile && {reason:'effort-profile' as const}), ...(error instanceof LocalCandidatesUnavailable && {reason:'unavailable' as const}) };
      throw error;
    }
  }

  async startRunFromUi(req: LocalAgentStartRequest, workbench?: Request) {
    if ('sharedContext' in req)
      return { ok: false as const, status: 409, error: 'Request shared context from the owning session’s original tool step.' };
    if ('editPaths' in req) return editOnly;
    if ('skillName' in req)
      return { ok: false as const, status: 409, error: 'Request DSH skills from the owning session’s original tool step.' };
    const confinedOpenCode = this.adapterRegistry.manifest('opencode')?.executionBoundary === 'confined';
    if (req.agent === 'opencode' && req.requiresMcpBridge && !confinedOpenCode)
      return { ok: false as const, status: 409, error: '[opencode_denied] Dispatch required OpenCode MCP tasks from the owning session’s original tool step.' };
    const roots = this.ctx.agents?.list?.().filter(agent => this.access.root(agent)) ?? [];
    const chooseOwner = (error: string) => ({ ok: false as const, status: 409, error, sessionIds: roots.map(agent => String(agent.id)) });
    const source = req.sourceRunId ? this.tracker.get(req.sourceRunId, false) : undefined;
    if (source?.worktree?.openCodeEdit) return editOnly;
    if (req.sourceRunId && (!source || (req.sessionId && req.sessionId !== source.sessionId)))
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
      const login = !!caller && !source && sameOriginLoginWorkbench(workbench, LOCAL_AGENT_START_PATH);
      const receipt = await this.startPreparedTurn('workbench', cwd ? { ...req, cwd } : req, caller, undefined, true,
        this.lifetime.signal, undefined, undefined, login);
      return { ok: true as const, runId: String(receipt.runId), turn: 1 };
    } catch (err) {
      return { ok: false as const, status: err instanceof PreparationRefused ? 409 : 500,
        error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async prepareLogin(owner: Agent, cwd: string, status: LocalAgentStatus, model: string, automatic: boolean,
    policy: () => void, options: NativeLoginIntentOptions | undefined, category?: string): Promise<NativeLoginIntent> {
    const root = this.ctx.get('workingDirectory')?.get(owner.session);
    const row = status.models.find(m => m.id === model);
    const nativeLogin = this.adapterRegistry.get(status.id)?.nativeLogin;
    if (!root || !row || !nativeLoginModel(row) || !nativeLogin?.authorizeWorkspace || !nativeLogin?.createIntent)
      throw new PreparationRefused(openCodeMessage('opencode_denied'));
    try {
      const opts = this.protectedRootOptions();
      const canonical = realpathSync.native(root);
      const rootClass = classifyWorkspaceRoot(canonical, { ...opts, requirePhysical: true });
      if (rootClass !== 'project' && rootClass !== 'coordination-root') {
        throw new Error();
      }
      const workspace = await nativeLogin.authorizeWorkspace(root, cwd);
      if (
        classifyWorkspaceRoot(workspace.path, { ...opts, requirePhysical: true }) !== 'project' ||
        isProtectedExternalReadPath(workspace.path, opts.stateDir ?? this.stateDir, opts)
      ) {
        throw new Error();
      }
      if (rootClass === 'coordination-root' && (!isSubpath(workspace.path, canonical) || realpathSync.native(cwd) !== resolve(cwd))) {
        throw new Error();
      }
      const local = effectiveLocalAgentsConfig(this.access.config().localAgents);
      const setup = options?.write && local.writePolicy === 'worktree' ? {
        ...(local.worktreeSharedDirs !== undefined && {sharedDirs:local.worktreeSharedDirs}),
        ...(!options.resume && local.worktreeSetupCommand && {command:local.worktreeSetupCommand}),
      } : undefined;
      return nativeLogin.createIntent(row, automatic, workspace, () => {
        policy();
        if (this.lifetime.signal.aborted || (category && !resolveActiveRegistry(this.access.config()).byId.has(category)))
          throw new OpenCodeFailure('opencode_workspace_guard');
        this.checkParent(owner, 'read-only', cwd);
        const liveOpts = this.protectedRootOptions();
        const currentRoot = this.ctx.get('workingDirectory')?.get(owner.session);
        if (
          !currentRoot ||
          realpathSync.native(currentRoot) !== canonical ||
          realpathSync.native(cwd) !== workspace.path ||
          classifyWorkspaceRoot(workspace.path, { ...liveOpts, requirePhysical: true }) !== 'project'
        ) {
          throw new OpenCodeFailure('opencode_workspace');
        }
      }, { ...options, ...(setup && {setup}) });
    } catch (error) {
      throw new PreparationRefused(openCodeMessage(error instanceof OpenCodeFailure ? error.code : 'opencode_workspace'));
    }
  }

  private prepareSkill(skill: SkillRequest, agent: LocalAgentId, status: LocalAgentStatus, model: string,
    boundary: LocalAgentWritePolicy, accountId?: string, effort?: string) {
    const native = status.models.some(row => row.id === model && nativeLoginModel(row));
    const confinedOpenCode = this.adapterRegistry.manifest('opencode')?.executionBoundary === 'confined';
    if (agent !== 'opencode' || (!confinedOpenCode && boundary !== 'read-only') ||
        !(native ? openCodeModelAvailable(status, model, accountId, effort) : openCodeSupportsMcp(status, model, accountId, effort)))
      throw new PreparationRefused(openCodeMessage('opencode_denied'));
    const account = accountId !== undefined ? status.accounts?.find(a => a.accountId === accountId) : undefined;
    return skill.prepare(model, accountId !== undefined ? { accountId, ...(account?.label !== undefined && { label: account.label }) } : undefined, native);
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
    },
    caller: Agent | undefined, callId: string | undefined, runInBackground: boolean, signal: AbortSignal, originatingStep?: ToolStep, skill?: SkillRequest, secureWorkbench = false) {
    const confinedOpenCode = this.adapterRegistry.manifest('opencode')?.executionBoundary === 'confined';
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
    const { cat, localCfg, requestedWorktree, initialAllowWrite, autoWorktree, writeBoundary, approvalPolicy, constraints, prepare, assertPolicy: checkConfig, decisionContext } =
      this.prepareRoute({ ...routeArgs, ...turnInputRequirements(routeArgs.images, routeArgs.readPaths),
        ...(routeArgs.images?.length && { requiresImage: true }),
        ...(skill && { refresh: true }) },
        skill ? 'skill' : undefined, !!caller && (!!callId || secureWorkbench), caller);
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
    const parentWorkingDir = resolveWorkingDirectory(this.ctx, caller);
    const parentIsBroad = Boolean(
      caller &&
      parentWorkingDir &&
      existsSync(resolve(parentWorkingDir)) &&
      classifyWorkspaceRoot(resolve(parentWorkingDir), { ...this.protectedRootOptions(), requirePhysical: false }) === 'coordination-root',
    );
    if (!inspectedTarget && routeArgs.cwd !== undefined) {
      if (typeof routeArgs.cwd !== 'string' || /[\x00\uD800-\uDFFF]/u.test(routeArgs.cwd)) {
        throw new PreparationRefused('无效的 cwd 参数：请传入有效的本地项目目录路径。');
      }
      if (parentIsBroad) {
        const rawSegments = process.platform === 'win32' ? routeArgs.cwd.split(/[\\/]+/) : routeArgs.cwd.split(/\/+/);
        if (!routeArgs.cwd.length || routeArgs.cwd.trim() !== routeArgs.cwd || /[\x00-\x1f\x7f]/u.test(routeArgs.cwd)) {
          throw new PreparationRefused('当前会话处于宽根协调模式，请传入不包含空白或控制字符的真实子项目路径 cwd。');
        }
        if (rawSegments.includes('..')) {
          throw new PreparationRefused('当前会话处于宽根协调模式，子代理 cwd 不允许包含 ".." 路径遍历段，请直接传入目标子项目路径。');
        }
      }
    }
    const baseCwd = inspectedTarget
      ? inspectedTarget.worktree.path
      : resolve(parentWorkingDir, routeArgs.cwd?.trim() || '.');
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
    // Fail fast on invalid/cross-session briefs or incomplete upstream runs before probing or starting a run.
    if (contextInput.briefs?.length || contextInput.contextFromRuns?.length) {
      resolveTurnDelegatedContext(caller ? String(caller.id) : undefined, this.tracker, this.sessionContext, contextInput, false);
    }
    const { selection, chosenStatus, billing } = await prepare(signal);
    const { agent: finalAgent, model: finalModel, effort: finalEffort, cliModel: finalCliModel, cliEffort: finalCliEffort } = selection;
    if (args.agent || args.accountId || explicitFast !== undefined) markRequested(selection);
    const chosen = selection.explanation.chosen;
    const initialEvidence: LocalAgentRunEvidence = { approvalPolicy: finalAgent === 'agy' ? approvalPolicy : 'auto',
      writeBoundary, ...(chosen.accountId && { accountId: chosen.accountId }) };
    let admittedBoundary = writeBoundary;
    const decision = () => captureRouteDecision({ ...decisionContext, source, constraints, writeBoundary: admittedBoundary,
      request: args, selection });
    const native = finalAgent === 'opencode' && writeBoundary === 'worktree';
    const direct = finalAgent === 'opencode' && writeBoundary === 'workspace-write';
    let login: NativeLoginIntent | undefined;
    if (selection.nativeLogin) {
      if (!caller || (!callId && !secureWorkbench) || args.sourceRunId || explicitFast !== undefined || args.accountId !== undefined ||
          (args.model !== undefined && args.model !== finalModel) ||
          constraints.requireFreeOpenCode || (skill && (args.model !== finalModel || args.agent !== 'opencode')))
        throw new PreparationRefused(openCodeMessage('opencode_denied'));
      login = await this.prepareLogin(caller, baseCwd, chosenStatus, finalModel, selection.nativeLogin === 'automatic',
        assertPolicy, { image: images.length > 0, write: initialAllowWrite, skill: !!skill, requireLoad: !!constraints.requiresResume,
          projection: !initialAllowWrite && requiredOperations(constraints).length > 0,
          shell: !initialAllowWrite && constraints.requiresShell === true }, cat.id);
    }
    if (native || direct) {
      if ((native && !this.worktreeBaseDir) || selection.accountId !== undefined ||
          (!confinedOpenCode && (skill || args.images?.length || args.readPaths?.length || constraints.requiresMcpBridge)))
        throw new PreparationRefused('OpenCode native writes require managed storage and an isolated turn without external inputs or host tools.');
      if (native) this.checkNativeParent(caller, localCfg, baseCwd);
      else {
        if ((!login && constraints.requiresResume) || args.sourceRunId)
          throw new PreparationRefused('OpenCode direct writes are only available for a fresh task.');
        this.checkDirectOpenCodeParent(caller, localCfg, baseCwd);
      }
    }
    const fastOpts = this.resolveCodexFastOptions(finalAgent, localCfg, chosenStatus, finalModel, selection.accountId, explicitFast);
    if (args.sourceRunId) {
      const current = this.tracker.get(args.sourceRunId, false);
      if (!current || current.sessionId !== caller?.id)
        throw new PreparationRefused('Selected task changed during preflight');
    }
    if (constraints.requiresMcpBridge) checkRequiredBridgePolicy(finalAgent, localCfg, this.adapterRegistry.manifest(finalAgent));
    let createdUiHandle: { agent: Agent; dispose(): Promise<void> } | undefined;
    if (!caller) {
      const parentRequired = this.adapterRegistry.get(selection.agent).requiresParent ||
        (selection.agent === 'agy' && requiredOperations(constraints).length > 0);
      if (parentRequired && !this.ctx.agents?.create)
        throw new PreparationRefused('Open a local root session for AGY delegation.');
      if (parentRequired && this.ctx.agents?.create) {
        const handle = await this.ctx.agents.create({ sessionId: SessionId(randomUUID()), meta: { cwd: resolve(baseCwd) }, signal });
        this.uiRootHandles.add(handle);
        createdUiHandle = handle;
        caller = handle.agent;
      }
    }
    const disposeUiHandle = () => {
      if (!createdUiHandle) return;
      const handle = createdUiHandle;
      createdUiHandle = undefined;
      this.uiRootHandles.delete(handle);
      try { void handle.dispose().catch(() => {}); } catch { /* ignore */ }
    };
    const finalManifest = this.adapterRegistry.manifest(finalAgent);
    const targetRepoRoot = inspectedTarget?.worktree.repoRoot ?? baseCwd;
    const stateOutsideCwd = Boolean(this.stateDir && !isSubpath(resolve(this.stateDir), resolve(targetRepoRoot)));
    const contextMountable = Boolean(stateOutsideCwd && (finalManifest?.supportsAdditionalReadRoots || finalAgent === 'codex'));
    const resolvedContext = resolveTurnDelegatedContext(
      caller ? String(caller.id) : undefined,
      this.tracker,
      this.sessionContext,
      { ...contextInput, ...(caller ? { owner: caller } : {}) },
      contextMountable,
    );
    let categoryPrompt: string;
    let turnSkill: Awaited<ReturnType<LocalAgentTools['prepareSkill']>> | undefined;
    let opened: Awaited<ReturnType<LocalAgentTools['openTurnBridge']>> | undefined;
    try {
      categoryPrompt = buildCategoryPrompt(cat, prompt, {
        ...(resolvedContext.contextGuidance ? { contextGuidance: resolvedContext.contextGuidance } : {}),
      });
      turnSkill = skill && await this.prepareSkill(skill, finalAgent, chosenStatus, finalCliModel, writeBoundary, selection.accountId, finalCliEffort);

      // A required direct bridge must be usable before reserving a turn or saving images.
      opened = constraints.requiresMcpBridge && !requestedWorktree
        ? await this.openTurnBridge(finalAgent, caller, localCfg, baseCwd, !initialAllowWrite,
          explicitReadPaths, approvalPolicy, constraints.requiresMcpBridge, originatingStep, resolvedContext.sessionReadRoot,
          inspectedTarget?.worktree.repoRoot ?? baseCwd) : undefined;
    } catch (error) {
      disposeUiHandle();
      throw error;
    }
    const dispose = () => opened?.bridge?.dispose().catch(() => {});
    let runId: string;
    try {
      skill?.check();
      signal.throwIfAborted();
      assertPolicy();
      this.checkParent(caller, writeBoundary, inspectedTarget?.worktree.repoRoot ?? baseCwd);
      this.checkExecutor(finalAgent, localCfg, chosenStatus, writeBoundary, constraints);
      this.driver.checkAdmission(caller);
      if (caller && callId && this.tracker.admittedCall(String(caller.id), callId))
        throw new PreparationRefused('This local turn was already admitted. Read the retained result.');
      runId = this.tracker.start({
        ...(caller ? { sessionId: String(caller.id) } : {}),
        ...(callId ? { callId } : {}),
        requireTaskReport: args.requireTaskReport === true || (finalAgent === 'agy' && initialAllowWrite),
        background: runInBackground,
        category: cat.id,
        description,
        prompt,
        ...(resolvedContext.built ? { delegatedContext: resolvedContext.built.summary } : {}),
        ...(images.length ? { images } : {}),
        readOnly: requestedWorktree || !initialAllowWrite,
        ...(explicitReadPaths.length ? { readPaths: explicitReadPaths } : {}),
        cwd: baseCwd, cwdIdentity: directWorkspaceIdentity(baseCwd),
        routeDecision: decision(), routeSummary: selection.explanation.summary, evidence: initialEvidence,
        nativeStorage: sessionStorageFor(localCfg, finalAgent, chosen.accountId),
        agent: finalAgent, agentLabel: chosen.label, model: finalModel, effort: finalEffort ?? null,
        cliModel: finalCliModel, ...(finalCliEffort && { cliEffort: finalCliEffort }),
        ...(chosen.accountId && { accountId: chosen.accountId }),
      });
      if (resolvedContext.built) {
        this.tracker.upsertTranscript(runId, {
          id: 'delegated-context-t1',
          kind: 'status',
          at: Date.now(),
          title: resolvedContext.built.statusSummary,
          tone: 'info',
        });
      }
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
          if (!native && autoWorktree && constraints.writeMode !== 'worktree' && /requires a Git repository/i.test(reason)) {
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
      const baseFullPrompt = boundaryLine ? `${boundaryLine}\n\n${categoryPrompt}` : categoryPrompt;
      const fullPrompt = resolvedContext.built
        ? `${baseFullPrompt}\n\n${resolvedContext.built.text}`
        : baseFullPrompt;

      const runningLabel = `${chosen.label} · ${finalModel}${finalEffort ? ` (${finalEffort})` : ''} running…`;
      this.tracker.setPhase(runId, 'running', runningLabel);
      this.driver.noteActivity(runId, { kind: 'phase', summary: runningLabel });

      runSignal.throwIfAborted();
      let appliedPolicy: LocalAgentPolicySnapshot | undefined;
      const execution = await this.withTurnCapabilityBridge(finalAgent, caller, localCfg, effectiveCwd, !effectiveAllowWrite, explicitReadPaths, async (bridge, supplement, additionalReadRoots) => {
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
          additionalReadRoots,
          systemInstructions: supplement,
        });
        const sysParts = [supplement].filter((s): s is string => Boolean(s));
        const run = () => this.runFreshTurn(runId, worktreeInfo, chosenStatus, selection, { check, decision }, route, {
          ...billing,
          ...login,
          approvalPolicy: effectiveApprovalPolicy,
          ...(native && { checkOpenCodeTurn: () => {
            assertPolicy();
            this.checkNativeParent(caller, localCfg, worktreeInfo!.repoRoot);
          } }),
          ...(direct && { openCodeDirect: true as const, checkOpenCodeTurn: () => {
            assertPolicy();
            this.checkDirectOpenCodeParent(caller, localCfg, baseCwd);
          } }),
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
          prompt: fullPrompt,
          ...(turnSkill && { turnSkill }),
          ...(executionImages.length ? { images: executionImages } : {}),
          ...(sysParts.length > 0 ? { systemInstructions: sysParts.join('\n\n') } : {}),
          cwd: effectiveCwd,
          allowWrite: effectiveAllowWrite,
          ...(additionalReadRoots.length ? { additionalReadRoots } : {}),
          ...(this.isHostFullAccess(caller) ? { hostFullAccess: true } : {}),
          timeoutMs: localCfg.timeoutSeconds * 1000,
          signal: runSignal,
          turnIndex: 1,
          ...fastOpts,
          ...(bridge ? { capabilityBridge: bridge } : {}),
        });
        if (!direct) return run();
        const common = await commonGitDirectory(baseCwd).catch(() => join(baseCwd, '.git'));
        return this.withWorktreeWrites([baseCwd, 'git:' + common], run);
      }, approvalPolicy, constraints.requiresMcpBridge, originatingStep, opened, resolvedContext.sessionReadRoot,
        worktreeInfo?.repoRoot ?? inspectedTarget?.worktree.repoRoot ?? baseCwd);

      if (appliedPolicy || execution.continuationMode || execution.fastApplied !== undefined || execution.threadId) {
        this.tracker.updateMeta(runId, {
          ...(appliedPolicy ? { appliedPolicy } : {}),
          ...(execution.threadId ? { threadId: execution.threadId } : {}),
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

    const done = this.launchManagedTurn(caller, runId, 1, runInBackground && !!callId, executePipeline, runInBackground ? undefined : signal);
    if (skill) void done.then(skill.dispose, skill.dispose);
    if (opened) void done.then(dispose, dispose);
    if (createdUiHandle) {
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
        ...(snap?.routeSummary ? { routeSummary: snap.routeSummary } : {}),
        agent: finalAgent, agentLabel: chosen.label,
      }));
    };
    if (!runInBackground) return await this.driver.waitOrDetach(runId, done, () => bgReceipt(true));
    return bgReceipt();
  }

  routeActions(): LocalAgentRouteActions {
    return buildLocalAgentRouteActions({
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
      discardWorktreeForRun: runId => this.discardWorktreeForRun(runId),
      inspectWorktrees: () => this.inspectWorktrees(),
      recoverCheckouts: runId => this.recoverCheckouts(runId),
      reconcileWorktrees: options => this.reconcileWorktrees(options),
      cleanupWorktreesAction: options => this.cleanupWorktreesAction(options),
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

  inspectWorktrees(): Promise<WorktreeStorageSnapshot> {
    return this.maintenance.inspectWorktrees();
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

  async dispose(): Promise<void> {
    this.stopMaintenanceTimers();
    this.lifetime.abort();
    try {
      await this.driver.dispose();
      await this.maintenance.awaitAllWorktreeWrites();
    } finally {
      await this.tracker.dispose();
    }
  }

  private withWorktreeWrite<T>(runId: string, action: () => Promise<T>): Promise<T> {
    return this.maintenance.withWorktreeWrite(runId, action);
  }

  private withWorktreeWrites<T>(keys: readonly string[] | Set<string>, action: () => Promise<T>): Promise<T> {
    return this.maintenance.withWorktreeWrites(keys, action);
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
    return this.maintenance.reviewWorktrees(owner, action, members, page);
  }

  private discardWorktreeForRun(runId: string) {
    return this.maintenance.discardWorktreeForRun(runId);
  }

  activeAgents(mode: 'all' | 'automatic' = 'all'): LocalAgentId[] {
    let config: RoutingConfig;
    try { config = this.access.config(); } catch { return []; }
    const localCfg = effectiveLocalAgentsConfig(config.localAgents);
    const active = this.discovery.detectActiveAgents(localCfg);
    return active.filter(id => {
      if (mode === 'all') return true;
      // A cold OpenCode catalog is not a reason to hide an enabled participant.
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
    if (tools.length || this.tracker.list(String(agent.id)).length) {
      tools.push(LOCAL_AGENT_RESULT_TOOL, LOCAL_AGENT_CANCEL_TOOL, LOCAL_AGENT_WORKTREE_TOOL);
    }
    this.registry.set(agent, tools);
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
      uiRootHandles: this.uiRootHandles,
      config: () => this.access.config(),
      root: agent => this.access.root(agent),
      coordinator: owner => this.coordinator(owner),
      isAgy: owner => Boolean(owner && this.access.isAgy?.(owner)),
      stopMaintenanceTimers: () => this.stopMaintenanceTimers(),
      refreshVisibility: reason => this.refreshVisibility(reason),
      matchesAccount: (run, requested) => this.matchesAccount(run, requested),
      reviewWorktrees: (owner, action, members, options) => this.reviewWorktrees(owner, action, members, options),
      queueActionFromTool: (runId, req, notify) => this.queueActionFromTool(runId, req, notify),
      startResumedTurn: (runId, owner, prompt, options, delivery) =>
        this.startResumedTurn(runId, owner, prompt, options, delivery),
      startPreparedTurn: (source, args, caller, callId, runInBackground, signal, originatingStep, skill) =>
        this.startPreparedTurn(source, args as Parameters<LocalAgentTools['startPreparedTurn']>[1], caller, callId, runInBackground, signal, originatingStep, skill),
    });
  }
}
