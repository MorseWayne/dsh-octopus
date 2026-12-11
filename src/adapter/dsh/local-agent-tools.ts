import { defaultCheckBudgetSeconds, defaultScriptSeconds, type CheckRunner, type BaselineCache } from './final-code-checks.ts';
import { BenchmarkStore } from './benchmark-store.ts';
import { agyReadOnlyGuidance, availableOperations, operationParameters, requiredOperations, unavailableOperations, workspaceRequirements } from '../../core/local-task-capabilities.ts';
import { taskReportPrompt } from '../../core/local-turn-receipt.ts';
import { AgentAdapterRegistry, resolveAdapterRegistry, type AdapterOptions } from '../agents/registry.ts';
import { UnsupportedModelError } from '../engines/agy/runtime/session-pool.ts';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import { defineTool, type ToolCallView, type ToolResult, type ToolResultView } from '@deepseek-ai/dsh-tools';
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { resolveActiveRegistry } from '../../core/active-registry.ts';
import { buildCategoryPrompt, validateDelegateArgs } from '../../core/delegation.ts';
import { buildHandoffPrompt } from '../../core/diff-annotations.ts';
import { IncompatibleEffortProfile, scenarioRule } from '../../core/scenario-routing.ts';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import {
  canResumeLocalAgentRun,
  isWorktreeClosedForResume,
  isEmptyCleanedWorktree,
  formatRunDuration,
  isLocalAgentRunLive,
  summarizeRunTokens,
  truncateRunText,
  type LocalAgentRunEvidence,
  type LocalAgentPreviewRequest, type LocalAgentStartRequest, type LocalAgentPreviewSelection, type LocalAgentRunSnapshot,
  type LocalAgentWorktreeInfo,
  type WorktreeCleanupResult,
  type WorktreeReconcileState,
  type WorktreeStorageItem,
  type WorktreeStorageSnapshot, type LocalAgentImageAttachment, MAX_LOCAL_AGENT_IMAGE_BYTES, MAX_LOCAL_AGENT_IMAGES, validateLocalAgentImages
} from '../../core/local-agent-runs.ts';
import {
  isProtectedExternalReadPath, MAX_EXPLICIT_READ_PATHS, sanitizeAdditionalReadRoots, validateExplicitReadPaths,
} from '../engines/agy/runtime/permission-manager.ts';
import {
  DEFAULT_WORKTREE_AUTO_CLEAN_DAYS,
  DELEGATED_APPROVAL_POLICIES,
  createAgyAttemptTimer, type AgyAttemptTiming,
  isDelegatedApprovalPolicy,
  missingManifestCapability,
  chooseAccount, localAgentEnabled, requestsOpenCode,
  type LocalAgentSelectionMode,
  routeSummary,
  formatLocalAgentLabel,
  effectiveHostCapabilitiesConfig,
  effectiveLocalAgentWritePolicy,
  effectiveLocalAgentsConfig,
  findModelInAgent,
  isLocalAgentId,
  isLocalAgentWritePolicy,
  resolveCliModelInvocation,
  selectLocalAgentTarget, LocalCandidatesUnavailable,
  shouldAutoWorktree,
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
import { LocalAgentDiscovery } from './local-agent-discovery.ts';
import {
  type LocalAgentBridgeBinding,
  type LocalAgentExecutionRequest,
  type LocalAgentExecutionResult,
} from './local-agent-executor.ts';
import { LocalAgentTurnDriver, resultPage, type CompletedLocalTurn, type LocalExecutionPolicy } from './local-agent-turn-driver.ts';
import {
  LocalAgentRunTracker,
  type LocalAgentHandoffRequest,
  type LocalAgentQueueRequest,
  type LocalAgentResumeOptions,
  type LocalAgentRouteActions,
} from './local-agent-tracker.ts';
import {
  removeIntegratedWorktree, removeSafeStorageItem,
  cleanupWorktrees,
  createLocalAgentWorktree,
  discardLocalAgentWorktree,
  getLocalAgentWorktreeDiff,
  getLocalAgentWorktreeFileDiff,
  InvalidDiffPath,
  mergeLocalAgentWorktree,
  preflightLocalAgentWorktreeMerge,
  prepareLocalAgentWorktreeConflictResolution,
  reconcileLocalAgentWorktree,
  scanWorktreeStorage,
  verifyManagedWorktree,
  type WorktreeMergeOptions,
  type WorktreeReconcileOutcome,
} from './local-agent-worktree.ts';
import { needsPolicyReview, decideSmartMerge, smartMergeBatch, type MergeHost } from './smart-merge.ts';
import { resolveConflictText } from './resolve-conflict-text.ts';
import { proposeConflictText } from './reviewed-dispatch.ts';
import type { ReviewedCoverage } from './reviewed-coverage.ts';

function retainWorktree(run: LocalAgentRunSnapshot): boolean {
  return !!run.receipt && (run.requireTaskReport === true || run.phase === 'killed' || run.receipt.source === 'host_policy' || (!!run.agent && run.phase === 'failed'));
}

function resumeBlocker(run: LocalAgentRunSnapshot): string | undefined {
  if (run.worktree && isWorktreeClosedForResume(run.worktree)) return 'The worktree is closed.';
  if (!canResumeLocalAgentRun(run)) return 'No agent was selected before interruption.';
  if (run.worktree?.status === 'active' && !statSync(run.worktree.path, { throwIfNoEntry: false })?.isDirectory())
    return `Worktree directory is missing. Restore it at ${run.worktree.path} before resuming.`;
}

async function coldRecoveryPrompt(run: LocalAgentRunSnapshot, turn: number, previous: string | undefined, followUp: string) {
  const progress = (run.transcript ?? []).filter(item => item.id !== `user-turn-${turn}`).slice(-8).map(item =>
    truncateRunText('text' in item ? item.text : item.title, 400));
  let status = '';
  if (run.worktree) {
    try {
      const { stdout } = await promisify(execFile)('git', ['--no-optional-locks', 'status', '--short'], {
        cwd: run.worktree.path, timeout: 3000, maxBuffer: 256 * 1024,
      });
      status = truncateRunText(stdout, 3000) || '(clean)';
    } catch { status = '(status unavailable)'; }
  }
  return [
    'The previous attempt was interrupted before its thread could be resumed. Continue the same task in place on this fresh thread.',
    `Original task: ${truncateRunText(run.description, 1000)}\n${truncateRunText(run.prompt ?? '', 4000)}`,
    `Recent progress:\n${progress.join('\n')}\n${truncateRunText(previous ?? '', 2000)}`,
    status && `Inspect existing worktree edits before continuing:\n${status}`,
    `Follow-up:\n${followUp}`,
  ].filter(Boolean).join('\n\n');
}

export const LOCAL_AGENT_DELEGATE_TOOL = 'local_agent_delegate';
export const LOCAL_AGENT_STATUS_TOOL = 'local_agent_status';
export const LOCAL_AGENT_RESULT_TOOL = 'local_agent_result';
export const LOCAL_AGENT_CANCEL_TOOL = 'local_agent_cancel';
export const LOCAL_AGENT_WORKTREE_TOOL = 'local_agent_worktree';

const STARTUP_WORKTREE_RECONCILE_DELAY_MS = 2_000;
const PERIODIC_WORKTREE_RECONCILE_INTERVAL_MS = 30 * 60_000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const RECONCILE_STATES = new Set<WorktreeReconcileState>(['pending_changes', 'empty', 'merged_external', 'diverged', 'missing']);

export type LocalAgentRunner = (request: LocalAgentExecutionRequest) => Promise<LocalAgentExecutionResult>;

interface LocalAgentAccess {
  config(): RoutingConfig;
  root(agent: Agent): boolean;
}

const READ_ONLY_BOUNDARY = 'Execution policy: READ-ONLY. Do not modify, create, or delete workspace files or run mutating commands; inspect and report findings only.';
const WORKTREE_BOUNDARY = 'Execution policy: ISOLATED GIT WORKTREE. You are working inside a dedicated Git worktree branch; you may safely edit files and run checks here. Do not push to remotes or modify files outside this worktree directory.';

function sniffLocalImageMimeType(data: Buffer): string | undefined {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 &&
      data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 6) {
    const header6 = data.subarray(0, 6).toString('ascii');
    if (header6 === 'GIF87a' || header6 === 'GIF89a') return 'image/gif';
  }
  if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

export function loadImagePathsAsAttachments(
  value: unknown,
  baseDir: string,
  existingCount = 0,
): LocalAgentImageAttachment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new PreparationRefused('image_paths must be an array of local image file paths.');
  if (existingCount + value.length > MAX_LOCAL_AGENT_IMAGES) {
    throw new PreparationRefused(`At most ${MAX_LOCAL_AGENT_IMAGES} images may be attached per turn.`);
  }
  const attachments: LocalAgentImageAttachment[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !entry.trim() || entry.length > 4096 || entry.includes('\0')) {
      throw new PreparationRefused('Each entry in image_paths must be a non-empty file path string.');
    }
    const trimmed = entry.trim();
    const resolvedInput = isAbsolute(trimmed) ? trimmed : resolve(baseDir, trimmed);
    let real: string;
    let st: ReturnType<typeof statSync>;
    try {
      real = realpathSync.native(resolvedInput);
      st = statSync(real);
    } catch {
      throw new PreparationRefused(`image_paths entry does not exist or is unreadable: ${basename(trimmed) || trimmed}`);
    }
    if (!st.isFile()) {
      throw new PreparationRefused(`image_paths entry must be a regular image file: ${basename(trimmed) || trimmed}`);
    }
    if (isProtectedExternalReadPath(real)) {
      throw new PreparationRefused('image_paths entry points to a protected or sensitive location and is not permitted.');
    }
    if (st.size <= 0 || st.size > MAX_LOCAL_AGENT_IMAGE_BYTES) {
      throw new PreparationRefused(`Image "${basename(real)}" must be between 1 byte and ${Math.floor(MAX_LOCAL_AGENT_IMAGE_BYTES / (1024 * 1024))} MiB.`);
    }
    const bytes = readFileSync(real);
    const mimeType = sniffLocalImageMimeType(bytes);
    if (!mimeType) {
      throw new PreparationRefused(`Image "${basename(real)}" is not a supported PNG, JPEG, WebP, or GIF file.`);
    }
    attachments.push({
      mimeType,
      dataBase64: bytes.toString('base64'),
      name: basename(real).slice(0, 255),
    });
  }
  return validateLocalAgentImages(attachments);
}

function parseExplicitReadPaths(raw: unknown, baseDir: string): string[] {
  try {
    return validateExplicitReadPaths(raw, baseDir);
  } catch (err) {
    throw new PreparationRefused(err instanceof Error ? err.message : 'Invalid read_paths.');
  }
}

function checkWriteBoundary(constraints: TaskConstraints | undefined, mode: LocalAgentWritePolicy): void {
  if (constraints?.writeMode && constraints.writeMode !== mode) {
    throw new PreparationRefused(`Task requires ${constraints.writeMode}, but the turn's write policy is ${mode}.`);
  }
  if (constraints?.requiresStrictReadOnly && mode !== 'read-only') {
    throw new PreparationRefused('Strict read-only requires a read-only turn.');
  }
}

function resolveWorkingDirectory(ctx: Context, agent: Agent | undefined, requestedCwd?: unknown): string {
  if (typeof requestedCwd === 'string' && requestedCwd.trim()) return requestedCwd.trim();
  if (!agent) return process.cwd();
  const wd = ctx.get('workingDirectory') as { get?(session: Agent['session']): string } | undefined;
  try {
    const dir = wd?.get?.(agent.session);
    if (dir) return dir;
  } catch { /* fallback below */ }
  const headerCwd = agent.session?.header?.cwd;
  if (typeof headerCwd === 'string' && headerCwd.trim()) return headerCwd;
  return process.cwd();
}

function parseToolResultJson(result: ToolResult): Record<string, unknown> | undefined {
  for (const block of result.content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      const trimmed = block.text.trim();
      if (!trimmed.startsWith('{')) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch { /* ignore */ }
    }
  }
  return undefined;
}

function formatReviewBadge(review: unknown): string | undefined {
  if (!review || typeof review !== 'object') return undefined;
  const r = review as Record<string, unknown>;
  const status = typeof r.status === 'string' ? r.status : '';
  const reviewer = typeof r.reviewer === 'string' ? r.reviewer : '';
  if (status === 'reviewed') {
    const decisionObj = r.decision as { decision?: unknown } | undefined;
    const verdict = typeof decisionObj?.decision === 'string' ? decisionObj.decision : 'approved';
    return reviewer ? `reviewed (${verdict}) by ${reviewer}` : `reviewed (${verdict})`;
  }
  if (status === 'fallback') {
    return reviewer ? `review fallback (${reviewer})` : 'review fallback';
  }
  if (status === 'single-candidate') {
    return 'single candidate';
  }
  return undefined;
}

export function presentLocalAgentStatusCall(args: unknown): ToolCallView {
  const refresh = typeof args === 'object' && args !== null && (args as { refresh?: unknown }).refresh === true;
  return {
    card: 'generic',
    title: refresh ? 'Refresh local CLI agents' : 'Check local CLI agents',
    kind: 'read',
  };
}

export function presentLocalAgentStatusResult(_args: unknown, result: ToolResult): ToolResultView | undefined {
  if (result.isError) return undefined;
  const data = parseToolResultJson(result);
  if (!data) return undefined;
  const priority = typeof data.priority === 'string' ? data.priority : 'dsh-first';
  const writePolicy = isLocalAgentWritePolicy(data.writePolicy)
    ? data.writePolicy
    : (data.allowWrite === true ? 'workspace-write' : 'read-only');
  const agents = Array.isArray(data.agents) ? data.agents as Record<string, unknown>[] : [];
  const lines = [
    `**Priority:** \`${priority}\` · **Write policy:** \`${writePolicy}\``,
    '',
  ];
  for (const agent of agents) {
    const label = typeof agent.label === 'string' ? agent.label : String(agent.id ?? 'agent');
    const available = agent.available === true;
    const enabled = agent.enabled !== false;
    const version = typeof agent.version === 'string' ? `v${agent.version}` : '';
    const modelsCount = Array.isArray(agent.models) ? agent.models.length : 0;
    const state = !enabled ? 'Disabled' : available ? `Ready (${modelsCount} models)` : 'Unavailable';
    const err = typeof agent.error === 'string' && agent.error ? ` — ${agent.error}` : '';
    lines.push(`- **${label}** ${version}: ${state}${err}`);
  }
  return {
    card: 'generic',
    title: `Local CLI agents (${priority})`,
    content: [{ type: 'text', text: lines.join('\n') }],
  };
}

export function presentLocalAgentDelegateCall(args: unknown): ToolCallView {
  const input = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  const agent = typeof input.agent === 'string' && isLocalAgentId(input.agent)
    ? formatLocalAgentLabel(input.agent)
    : 'Local Agent';
  const category = typeof input.category === 'string' && input.category.trim() ? input.category.trim() : 'task';
  const description = typeof input.description === 'string' && input.description.trim()
    ? truncateRunText(input.description, 88)
    : '';
  const bg = input.run_in_background !== false ? ' [bg]' : '';
  const title = description
    ? `${agent} · ${category}${bg}: ${description}`
    : `${agent} · ${category}${bg}`;

  const rawInput: Record<string, unknown> = {
    category,
    ...(typeof input.agent === 'string' ? { agent: input.agent } : {}),
    ...(typeof input.model === 'string' ? { model: input.model } : {}),
    ...(typeof input.effort === 'string' ? { effort: input.effort } : {}),
    ...(typeof input.fast === 'boolean' ? { fast: input.fast } : {}),
    ...(typeof input.workload === 'string' ? { workload: input.workload } : {}),
    ...(typeof input.depth === 'string' ? { depth: input.depth } : {}),
    ...(typeof input.run_in_background === 'boolean' ? { run_in_background: input.run_in_background } : {}),
    ...(typeof input.description === 'string' ? { description: input.description } : {}),
  };
  return {
    card: 'generic',
    title,
    kind: 'execute',
    rawInput,
  };
}

export function presentLocalAgentDelegateResult(args: unknown, result: ToolResult): ToolResultView | undefined {
  if (result.isError) return undefined;
  const data = parseToolResultJson(result);
  if (!data) return undefined;
  const input = (typeof args === 'object' && args !== null ? args : {}) as Record<string, unknown>;
  const status = typeof data.status === 'string' ? data.status : '';
  const agentLabel = typeof data.agentLabel === 'string'
    ? data.agentLabel
    : (typeof data.agent === 'string' && isLocalAgentId(data.agent) ? formatLocalAgentLabel(data.agent) : 'Local Agent');
  const model = typeof data.model === 'string' ? data.model : '';
  const effort = typeof data.effort === 'string' && data.effort ? data.effort : '';
  const category = typeof data.category === 'string' ? data.category : String(input.category ?? '');
  const readOnly = data.readOnly !== false;
  const reviewBadge = formatReviewBadge(data.review);

  if (status === 'background') {
    const turn = typeof data.turn === 'number' ? data.turn : 1;
    const runId = typeof data.runId === 'string' ? data.runId : '';
    const desc = typeof data.description === 'string' ? data.description : '';
    const detached = data.detached === true;
    const lines = [
      detached
        ? `Moved local agent \`${runId}\`, turn ${turn} to the background to avoid blocking.`
        : `Started local agent \`${runId}\`, turn ${turn}.`,
      `- **Category:** \`${category}\` · **Mode:** ${readOnly ? 'read-only' : 'workspace-write'}`,
      ...(desc ? [`- **Task:** ${desc}`] : []),
      '- Live progress and steps are streaming in the Session Panel (**Local Agents**).',
      '- Results and stall notices arrive automatically. Use `local_agent_result` to read this turn or `local_agent_cancel` to stop it.',
    ];
    return {
      card: 'generic',
      title: `Local Agent · ${category} (background · ${runId} · turn ${turn})`,
      content: [{ type: 'text', text: lines.join('\n') }],
    };
  }

  if (status === 'completed') {
    const durationMs = typeof data.durationMs === 'number' ? data.durationMs : undefined;
    const durationText = durationMs !== undefined ? formatRunDuration(durationMs) : undefined;
    const tokensText = summarizeRunTokens(data.usage as Record<string, unknown> | undefined);
    const modelSpec = model ? `${model}${effort ? ` (${effort})` : ''}` : '';
    const titleParts = [agentLabel, modelSpec, durationText].filter(Boolean);
    const metaParts = [
      category ? `**Category:** \`${category}\`` : '',
      `**Mode:** ${readOnly ? 'read-only' : 'workspace-write'}`,
      reviewBadge ? `**Review:** ${reviewBadge}` : '',
      tokensText ? `**Usage:** ${tokensText}` : '',
    ].filter(Boolean);
    const response = typeof data.response === 'string' ? data.response : '';
    const body = [
      metaParts.join(' · '),
      '',
      '---',
      '',
      response,
    ].join('\n');
    return {
      card: 'generic',
      title: titleParts.join(' · '),
      content: [{ type: 'text', text: body }],
    };
  }

  return undefined;
}

export class LocalAgentTools {
  private readonly ctx: Context;
  private readonly access: LocalAgentAccess;
  readonly adapterRegistry: AgentAdapterRegistry;
  readonly discovery: LocalAgentDiscovery;
  readonly benchmarks: BenchmarkStore | undefined;
  readonly tracker: LocalAgentRunTracker;
  private readonly runner: LocalAgentRunner;
  private readonly worktreeBaseDir: string | undefined;
  private readonly registry = new AgentToolRegistry();
  private readonly lifetime = new AbortController();
  private readonly driver: LocalAgentTurnDriver;
  private readonly coverage: ReviewedCoverage | undefined;
  private readonly pendingSteers = new Map<string, { prompt: string; model?: string; effort?: string; images?: LocalAgentImageAttachment[]; itemId?: string; releaseImages?: () => void }>();
  private readonly steeringRuns = new Set<string>();
  private readonly uiRootHandles = new Set<{ dispose(): Promise<void> }>();
  private readonly liveControls = new Map<string, CodexLiveTurnHandle>();
  private readonly pendingReconcileTimers = new Map<string, ReturnType<typeof setImmediate>>();
  private readonly reconcilingRuns = new Set<string>();
  private startupReconcileTimer: ReturnType<typeof setTimeout> | undefined;
  private periodicReconcileTimer: ReturnType<typeof setInterval> | undefined;

  constructor(
    ctx: Context,
    access: LocalAgentAccess,
    dependencies?: AdapterOptions & {
      stateDir?: string;
      checkScript?: CheckRunner | undefined;
      discovery?: LocalAgentDiscovery;
      runner?: LocalAgentRunner;
      tracker?: LocalAgentRunTracker;
      policy?: LocalExecutionPolicy;
      coverage?: ReviewedCoverage;
    },
  ) {
    this.checkScript = dependencies?.checkScript;
    this.ctx = ctx;
    this.access = access;
    this.benchmarks = dependencies?.stateDir ? new BenchmarkStore(dependencies.stateDir) : undefined;
    const shared = dependencies?.discovery?.adapterRegistry;
    if (shared && dependencies?.adapterRegistry && shared !== dependencies.adapterRegistry) {
      throw new TypeError('Discovery and execution require the same adapter registry');
    }
    this.adapterRegistry = resolveAdapterRegistry({ ...dependencies, ...(shared ? { adapterRegistry: shared } : {}) });
    this.discovery = dependencies?.discovery ?? new LocalAgentDiscovery({ adapterRegistry: this.adapterRegistry });
    const storagePath = dependencies?.stateDir ? join(dependencies.stateDir, 'local-agent-runs.json') : undefined;
    this.worktreeBaseDir = dependencies?.stateDir ? join(dependencies.stateDir, 'worktrees') : undefined;
    this.tracker = dependencies?.tracker ?? new LocalAgentRunTracker({
      ...(storagePath ? { storagePath } : {}),
      onRunSettled: snapshot => {
        if (snapshot.worktree?.status === 'active' && snapshot.worktree.agentMerge?.stage !== 'resolving') {
          if (snapshot.sessionId && this.access.config().localAgents?.worktreeAutoAgentMerge === true) {
            const changed = snapshot.evidence?.changedFiles?.length !== 0;
            this.collectSmartMerge(snapshot.sessionId, changed ? snapshot : undefined);
            if (changed) return;
          }
          this.scheduleRunWorktreeReconcile(snapshot.runId);
        }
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
  }

  listShareableHostTools(preferredOwner?: Agent): HostToolCatalogItem[] {
    if (typeof this.ctx.tools?.getAll !== 'function') return [];
    const owner = preferredOwner
      ?? (typeof this.ctx.agents?.list === 'function'
        ? this.ctx.agents.list().find(candidate => this.access.root(candidate))
        : undefined);
    try {
      const auditedRoot = owner ? this.coverage?.auditedRoot?.(owner) : undefined;
      return listShareableHostToolsCatalog(this.ctx, owner, auditedRoot);
    } catch {
      return [];
    }
  }

  private agyTerminalOptions(agent: LocalAgentId, owner: Agent | undefined, localCfg: LocalAgentsConfig, inWorktree: boolean) {
    if (agent !== 'agy') return {};
    return { ...(owner ? { parentAgent: owner } : {}), agyPermissionReview: localCfg.agyPermissionReview === true, agyLiveTerminalPolicy: () => {
      const routing = this.access.config();
      const current = effectiveLocalAgentsConfig(routing.localAgents);
      return { active: !this.lifetime.signal.aborted && !!owner && this.access.root(owner) && current.agents.agy.enabled &&
          current.agents.agy.command === localCfg.agents.agy.command,
        allowWrite: inWorktree || effectiveLocalAgentWritePolicy(current) === 'workspace-write',
        reviewEnabled: current.agyPermissionReview === true };
    } };
  }

  private async runFreshTurn(runId: string, worktree: LocalAgentWorktreeInfo | undefined,
    status: LocalAgentStatus, chosen: Parameters<typeof routeSummary>[0], mode: LocalAgentSelectionMode,
    pinned: boolean, route: { accountId?: string; routeSummary: string }, request: LocalAgentExecutionRequest) {
    const triedAccounts = new Set<string>();
    const attempts: AgyAttemptTiming[] = [];
    for (;;) {
      request.signal.throwIfAborted();
      try {
        return await this.runTurn(runId, worktree, { ...request, ...route }, false, attempts);
      } catch (err) {
        if (!(err instanceof UnsupportedModelError) || err.stage !== 'account-specific model selection'
          || request.signal.aborted || request.resumeThreadId || pinned || err.accountId !== route.accountId) throw err;
        triedAccounts.add(err.accountId);
        this.discovery.invalidate();
        const model = status.models.find(m => m.id === chosen.model);
        const accounts = status.accounts?.filter(a => !triedAccounts.has(a.accountId));
        if (!model || !accounts?.length) throw err;
        const next = chooseAccount({ ...status, accounts }, model, status.manifest, undefined, chosen.effort, []);
        if (!next?.accountId) throw err;
        Object.assign(chosen, next);
        route.accountId = next.accountId;
        route.routeSummary = routeSummary(chosen, mode);
        this.tracker.updateMeta(runId, { ...route });
        this.tracker.upsertTranscript(runId, { id: `account-failover-${triedAccounts.size}`, kind: 'status',
          at: Date.now(), tone: 'warning', title: `Model selection failed on ${err.accountId}. Retrying on ${next.accountId}.` });
      }
    }
  }

  private async runTurn(runId: string, worktree: LocalAgentWorktreeInfo | undefined, request: LocalAgentExecutionRequest, coldRecovery = false,
    attempts: AgyAttemptTiming[] = []) {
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
    if (request.agent === 'agy' && worktree) await verifyManagedWorktree(worktree);
    const turn = request.turnIndex ?? 1;
    let collecting = true;
    let promptConfirmed = false;
    const timer = request.agent === 'agy' && request.accountId ? createAgyAttemptTimer() : undefined;
    try {
      const ownerSessionId = request.agent === 'opencode' ? this.tracker.get(runId, false)?.sessionId : undefined;
      const execution = await this.runner({ ...request, ...(ownerSessionId && { runId, ownerSessionId }), approvalPolicy, inWorktree: worktree?.status === 'active',
        ...(timer ? { onAgyPhase: timer.mark } : {}),
        onEvent: event => {
          if (!collecting || request.signal.aborted || !this.tracker.isLiveTurn(runId, turn)) return;
          if (turn > 1 && !promptConfirmed && (event.promptAccepted || event.kind === 'message' ||
              event.kind === 'thinking' || event.kind === 'tool' || event.agyTerminalRequested)) {
            promptConfirmed = true;
            this.tracker.confirmTurnPrompt(runId, turn);
          }
          if (request.agent === 'agy' && !request.allowWrite && !worktree && (event.threadId || event.agyTerminalRequested || event.agyCliVersion)) {
            const probe = evidence.agyReadOnlyProbe ??= { observedTerminalRequest: false };
            if (event.agyTerminalRequested) probe.observedTerminalRequest = true;
            if (typeof event.agyCliVersion === 'string' && event.agyCliVersion.length <= 48 &&
                /^v?\d+(?:\.\d+){1,4}(?:-(?:alpha|beta|rc|dev)(?:[.-]?\d+)?)?$/.test(event.agyCliVersion)) probe.cliVersion = event.agyCliVersion;
          }
          request.onEvent?.(event);
        },
      });
      if (execution.threadId) evidence.threadId = execution.threadId;
      evidence.continuationMode = coldRecovery ? 'restarted_with_history'
        : execution.continuationMode ?? (request.resumeThreadId ? 'resumed_thread' : 'new_thread');
      if (execution.resumedVia) evidence.resumedVia = execution.resumedVia;
      return { ...execution, continuationMode: evidence.continuationMode, evidence };
    } finally {
      collecting = false;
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
    explicitFast?: boolean,
  ): { fastMode?: boolean; modelSupportsFastTier?: boolean } {
    if (agentId === 'opencode' && explicitFast !== undefined) throw new PreparationRefused('OpenCode does not support fast mode.');
    if (agentId !== 'codex') return {};
    const fastMode = explicitFast !== undefined ? explicitFast : localCfg.agents.codex.fastMode;
    const catalogHasTiers = Boolean(chosenStatus?.models.some(m => Array.isArray(m.serviceTiers)));
    const matched = chosenStatus ? findModelInAgent(chosenStatus, modelId)?.entry : undefined;
    const modelSupportsFastTier = catalogHasTiers
      ? Boolean(matched?.serviceTiers?.includes('priority'))
      : undefined;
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
  ): Promise<T> {
    if (executor === 'opencode' && explicitReadPaths?.length) throw new PreparationRefused('OpenCode does not support additional read paths.');
    const manifest = this.adapterRegistry.get(executor).manifest;
    const readOnlyOps = availableOperations(executor, manifest.workspaceOperations, true, approvalPolicy === 'file-only');
    const shellAccess = readOnlyOps.includes('requiresShell');
    const run = (bridge?: Awaited<ReturnType<typeof startLocalAgentCapabilityBridge>>) => {
      const explicit = sanitizeAdditionalReadRoots(explicitReadPaths, cwd, MAX_EXPLICIT_READ_PATHS);
      const skillRoots = bridge?.skillReadRoots ?? [];
      const additionalReadRoots = sanitizeAdditionalReadRoots([...explicit, ...skillRoots], cwd, 80);
      const supplement = [
        executor === 'agy' && readOnlyRun
          ? agyReadOnlyGuidance(resolve(cwd), shellAccess, bridge, { explicitPaths: explicit, hasSkillRoots: skillRoots.length > 0 })
          : undefined,
        bridge?.buildCapabilityPromptSupplement(),
      ].filter(Boolean).join('\n');
      return fn(bridge, supplement || undefined, additionalReadRoots);
    };
    const policy = effectiveHostCapabilitiesConfig(localCfg.hostCapabilities);
    if (!manifest.supportsMcpBridge.length || !policy.enabled || typeof this.ctx.tools?.getAll !== 'function') {
      return await run();
    }
    let bridge: Awaited<ReturnType<typeof startLocalAgentCapabilityBridge>> | undefined;
    try {
      const auditedRoot = owner ? this.coverage?.auditedRoot?.(owner) : undefined;
      bridge = await startLocalAgentCapabilityBridge({
        ctx: this.ctx,
        ...(owner ? { agent: owner } : {}),
        cwd,
        ...(auditedRoot ? { auditedRoot } : {}),
        policy,
        readOnlyRun,
      });
    } catch (err) {
      this.ctx.logger?.warn?.(`Could not start per-run DSH capability bridge: ${err instanceof Error ? err.message : String(err)}`);
      return await run();
    }
    if (bridge.listedToolsCount === 0) {
      await bridge.dispose().catch(() => {});
      return await run();
    }
    try {
      return await run(bridge);
    } finally {
      await bridge.dispose().catch(() => {});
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
    if (this.tracker.get(runId, false)?.turns !== turn) return;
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
      this.tracker.setQueuePaused(runId, false);
      void this.resumeRunFromUi(runId, steer.prompt, {
        ...(steer.images?.length ? { images: steer.images } : {}),
        ...(steer.model ? { model: steer.model } : {}),
        ...(steer.effort ? { effort: steer.effort } : {}),
      }, steer.itemId).then(result => {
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

    // 3) On clean completion, auto-drain the next queued prompt if not paused.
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
    }, next.id).then(result => {
      if (!result.ok) this.tracker.setQueuePaused(runId, true);
    });
  }

  private async executeResumedTurn(
    runId: string,
    prompt: string,
    turn: number,
    runSignal: AbortSignal,
    options?: LocalAgentResumeOptions,
  ): Promise<CompletedLocalTurn> {
    const existing = this.tracker.get(runId, false);
    if (!existing || !existing.agent) {
      throw new PreparationRefused(`Cannot resume local agent run "${runId}": missing agent.`);
    }
    if (options?.approvalPolicy && existing.agent !== 'agy')
      throw new PreparationRefused('approval_policy requires the AGY executor.');
    if (options?.accountId !== undefined && options.accountId !== existing.accountId)
      throw new PreparationRefused('Cannot switch account on an in-place resume; use handoff instead');
    const routing = this.access.config();
    const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
    if (!localAgentEnabled(localCfg, existing.agent)) {
      throw new PreparationRefused('Current routing policy does not allow resuming this local agent');
    }
    const statuses = await this.discovery.probeAll(localCfg, { signal: runSignal, includeOpenCode: existing.agent === 'opencode' });
    const chosenStatus = statuses.find(s => s.id === existing.agent);
    if (!chosenStatus || (this.adapterRegistry.get(chosenStatus.id).requiresExecutable && !chosenStatus.command)) {
      throw new PreparationRefused(`Local agent ${formatLocalAgentLabel(existing.agent, existing.agentLabel)} has no executable path.`);
    }
    const effectiveCwd = existing.worktree?.status === 'active'
      ? existing.worktree.path
      : (existing.cwd ?? process.cwd());
    const effectiveAllowWrite = existing.worktree?.status === 'active'
      ? true
      : !existing.readOnly && existing.evidence?.writeBoundary !== 'worktree';

    const writeBoundary = existing.worktree?.status === 'active' ? 'worktree' : effectiveAllowWrite ? 'workspace-write' : 'read-only';
    checkWriteBoundary(options?.constraints, writeBoundary);
    let displayModel = existing.model ?? existing.cliModel ?? '';
    let displayEffort: string | null = existing.effort ?? null;
    let cliModel = existing.cliModel ?? existing.model ?? '';
    let cliEffort = existing.cliEffort ?? (existing.effort ?? undefined);

    if (options?.model || options?.effort) {
      const targetModelQuery = options.model ?? displayModel;
      const found = targetModelQuery ? findModelInAgent(chosenStatus, targetModelQuery) : undefined;
      if (options.model && !found) {
        throw new PreparationRefused(`Requested model "${options.model}" is not available on ${chosenStatus.label}.`);
      }
      if (found) {
        const nextEffort = options.effort
          ?? found.impliedEffort
          ?? (displayEffort && found.entry.efforts.includes(displayEffort) ? displayEffort : found.entry.defaultEffort ?? found.entry.efforts[0]);
        if (options.effort && found.entry.efforts.length > 0 && !found.entry.efforts.includes(options.effort)) {
          throw new PreparationRefused(`Requested effort "${options.effort}" is not supported by "${found.entry.id}" on ${chosenStatus.label}.`);
        }
        const inv = resolveCliModelInvocation(found.entry, nextEffort);
        displayModel = found.entry.id;
        displayEffort = nextEffort ?? null;
        cliModel = inv.cliModel;
        cliEffort = inv.cliEffort;

      }
    }

    const cold = !existing.threadId;
    let resumeAccount = existing.accountId;
    let summary = existing.routeSummary;
    if ((cold && !cliModel) || options?.constraints || options?.images?.length || existing.accountId || chosenStatus.accounts || (existing.routeSummary && (options?.model || options?.effort))) {
      const selection = selectLocalAgentTarget(localCfg, statuses, {
        ...(routing.scenarioRoutes && {scenarioRoutes:routing.scenarioRoutes}), ...(routing.effortProfile && {effortProfile:routing.effortProfile}),
        agent: existing.agent, category: existing.category, ...(displayModel ? { requestedModel: displayModel } : {}),
        ...(existing.accountId ? { accountId: existing.accountId } : {}),
        ...(displayEffort ? { requestedEffort: displayEffort } : {}),
        approvalPolicy: options?.approvalPolicy ?? existing.evidence?.approvalPolicy ?? 'auto',
        ...this.operationManifests(options?.constraints), writeBoundary,
        constraints: { ...options?.constraints, requiresResume: Boolean(existing.threadId || options?.constraints?.requiresResume), ...(options?.images?.length ? { requiresImage: true } : {}) },
        scenario: { workload: 'repository-code', depth: 'routine', focus: 'none', image: Boolean(options?.images?.length), minContextTokens: 0 },
      });
      if (cold && !resumeAccount) resumeAccount = selection.accountId;
      if (cold && !cliModel) {
        displayModel = selection.model;
        displayEffort = selection.effort ?? null;
        cliModel = selection.cliModel;
        cliEffort = selection.cliEffort;
      }
      if (selection.accountId !== resumeAccount) throw new PreparationRefused('Cannot change account on resume.');
      summary = selection.explanation.summary;
    } else if (existing.threadId && chosenStatus.manifest?.supportsNativeResume === false) {
      throw new PreparationRefused(`${chosenStatus.label} does not support native resume.`);
    }
    const route = { ...(summary ? { routeSummary: summary } : {}), ...(resumeAccount ? { accountId: resumeAccount } : {}) };
    this.tracker.updateMeta(runId, { ...route, model: displayModel, effort: displayEffort, cliModel,
      ...(cliEffort ? { cliEffort } : {}) });
    if (cold) {
      const previous = this.tracker.turnResult(runId, turn - 1);
      prompt = await coldRecoveryPrompt(this.tracker.get(runId, true)!, turn, previous?.error ?? previous?.response, prompt);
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
    const policyChanged = Boolean(existing.readOnly) === effectiveAllowWrite;
    const priorCommitted = turn > 1 ? this.tracker.turnResult(runId, turn - 1)?.response : undefined;
    const priorDetail = !priorCommitted ? this.tracker.get(runId, true) : undefined;
    const priorAnswer = priorCommitted ?? priorDetail?.response ?? priorDetail?.responsePreview;
    const fallbackHistoryContext = priorAnswer
      ? `[Previous Session Context]\nTask: ${existing.description}\nPrior assistant report:\n${truncateRunText(priorAnswer, 8_000)}`
      : undefined;
    const owner = existing.sessionId ? this.ctx.agents?.get?.(SessionId(existing.sessionId)) : undefined;
    const fastOpts = this.resolveCodexFastOptions(existing.agent, localCfg, chosenStatus, displayModel, options?.fast);

    const label = `${formatLocalAgentLabel(existing.agent, existing.agentLabel)} · ${displayModel}${displayEffort ? ` (${displayEffort})` : ''} (turn ${turn}) running…`;
    this.tracker.setPhase(runId, 'running', label, false);
    this.driver.noteActivity(runId, { kind: 'phase', summary: label });

    const mergedReadPaths = sanitizeAdditionalReadRoots([...(existing.readPaths ?? []), ...(options?.readPaths ?? [])], effectiveCwd, MAX_EXPLICIT_READ_PATHS);
    if (mergedReadPaths.length && mergedReadPaths.length !== (existing.readPaths?.length ?? 0)) {
      this.tracker.updateMeta(runId, { readPaths: mergedReadPaths });
    }
    runSignal.throwIfAborted();
    const resumeApprovalPolicy = options?.approvalPolicy ?? existing.evidence?.approvalPolicy;
    const execution = await this.withTurnCapabilityBridge(existing.agent, owner, localCfg, effectiveCwd, !effectiveAllowWrite, mergedReadPaths, async (bridge, supplement, additionalReadRoots) => {
      if (options?.constraints?.requiresMcpBridge && !bridge) throw new PreparationRefused('Required MCP bridge is unavailable.');
      const sysParts = [boundaryLine, supplement].filter((s): s is string => Boolean(s));
      const policyUpdateNotice = policyChanged ? (boundaryLine ?? 'Execution policy updated to workspace-write.') : undefined;
      return await this.runTurn(runId, existing.worktree?.status === 'active' ? existing.worktree : undefined, {
        ...(resumeApprovalPolicy ? { approvalPolicy: resumeApprovalPolicy } : {}),
        ...(options?.requireTaskReport ? { requireTaskReport: true } : {}),
        agent: existing.agent!,
        ...(options?.constraints?.requiresStrictReadOnly ? { requiresStrictReadOnly: true } : {}),
        ...route,
        ...this.agyTerminalOptions(existing.agent!, owner, localCfg, existing.worktree?.status === 'active'),
        command: chosenStatus.command ?? '',
        cliModel,
        ...(cliEffort ? { cliEffort } : {}),
        prompt: wrappedPrompt,
        ...(options?.images?.length ? { images: options.images } : {}),
        ...(sysParts.length > 0 ? { systemInstructions: sysParts.join('\n\n') } : {}),
        ...(policyUpdateNotice ? { policyUpdateNotice } : {}),
        ...(fallbackHistoryContext ? { fallbackHistoryContext } : {}),
        cwd: effectiveCwd,
        allowWrite: effectiveAllowWrite,
        ...(additionalReadRoots.length ? { additionalReadRoots } : {}),
        timeoutMs: localCfg.timeoutSeconds * 1000,
        signal: runSignal,
        ...(existing.threadId ? { resumeThreadId: existing.threadId } : {}),
        turnIndex: turn,
        ...fastOpts,
        ...(bridge ? { capabilityBridge: bridge } : {}),
        onLiveControl: ctrl => {
          if (ctrl) this.liveControls.set(runId, ctrl);
          else this.liveControls.delete(runId);
        },
        onEvent: event => {
          this.driver.noteActivity(runId, {
            kind: event.kind,
            summary: event.summary,
            ...(event.transcript?.kind === 'tool' ? { toolStatus: event.transcript.status } : {}),
          });
          if (event.threadId || event.usage) {
            this.tracker.updateMeta(runId, {
              ...(event.threadId ? { threadId: event.threadId } : {}),
              ...(event.usage ? { usage: event.usage } : {}),
            });
          }
          if (event.transcript) {
            this.tracker.upsertTranscript(runId, event.transcript);
          }
          this.tracker.appendEvent(runId, event.kind, event.summary, event.detail);
        },
      }, cold);
    }, resumeApprovalPolicy);

    if (execution.continuationMode || execution.fastApplied !== undefined || execution.threadId) {
      this.tracker.updateMeta(runId, {
        ...(execution.threadId ? { threadId: execution.threadId } : {}),
        ...(execution.continuationMode ? { continuationMode: execution.continuationMode } : {}),
        ...(execution.fastApplied !== undefined ? { fastApplied: execution.fastApplied } : {}),
      });
    }

    const latest = this.tracker.get(runId, false);
    return {
      status: 'completed', runId, resumed: true, turn,
      continuationMode: execution.continuationMode ?? 'resumed_thread',
      ...(execution.fastApplied !== undefined ? { fastApplied: execution.fastApplied } : {}),
      agent: existing.agent,
      ...route,
      agentLabel: formatLocalAgentLabel(existing.agent, existing.agentLabel),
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
      evidence: execution.evidence,
      response: execution.response,
    };
  }

  private worktreeCreateOptions(config: LocalAgentsConfig) {
    return {
      ...(this.worktreeBaseDir ? { worktreeBaseDir: this.worktreeBaseDir } : {}),
      worktreeSyncUncommitted: config.worktreeSyncUncommitted === true,
      ...(config.worktreeSharedDirs !== undefined ? { sharedDirs: config.worktreeSharedDirs } : {}),
      ...(config.worktreeSetupCommand ? { setupCommand: config.worktreeSetupCommand } : {}),
    };
  }

  private startResumedTurn(runId: string, owner: Agent | undefined, prompt: string, options?: LocalAgentResumeOptions,
    launch: { callId?: string; notify?: boolean; foreground?: AbortSignal; evidence?: LocalAgentRunEvidence; queuedItemId?: string; repair?: NonNullable<LocalAgentWorktreeInfo['agentMerge']> } = {}) {
    const { foreground, evidence, queuedItemId } = launch;
    // Cleanup and resume must agree on which checkout is active. Release the
    // repository lock as soon as the driver owns the turn, before awaiting it.
    const start = async () => {
      const run = this.tracker.get(runId, false);
      if (!run) return { ok: false as const, status: 404, error: 'Run not found' };
      if (isLocalAgentRunLive(run.phase)) return { ok: false as const, status: 409, error: 'Run is currently active' };
      const blocker = resumeBlocker(run);
      if (blocker) return { ok: false as const, status: 400, error: blocker };
      if (owner ? !this.access.root(owner) : run.sessionId || (run.agent && this.adapterRegistry.get(run.agent).requiresParent))
        return { ok: false as const, status: 409, error: 'Open the owning session before resuming this run' };

      let recreated: LocalAgentWorktreeInfo | undefined;
      try {
        this.driver.checkAdmission(owner, runId);
        foreground?.throwIfAborted();
        const worktree = run.worktree && (run.worktree.status === 'active' || isEmptyCleanedWorktree(run.worktree));
        const writable = !run.worktree && !run.readOnly && run.evidence?.writeBoundary !== 'worktree';
        const boundary = worktree ? 'worktree' : writable ? 'workspace-write' : 'read-only';
        const approval = options?.approvalPolicy ?? run.evidence?.approvalPolicy;
        if (run.agent === 'agy') this.checkRequiredOperations(run.agent, boundary, approval, options?.constraints, owner);
        if (options?.images?.length) {
          const routing = this.access.config();
          const cfg = effectiveLocalAgentsConfig(routing.localAgents);
          const statuses = await this.discovery.probeAll(cfg, { includeOpenCode: run.agent === 'opencode', signal: foreground ?? this.lifetime.signal });
          if (!run.agent || !run.model) throw new PreparationRefused('Active model is unavailable for image input');
          selectLocalAgentTarget(cfg, statuses, {
            ...(routing.scenarioRoutes ? { scenarioRoutes: routing.scenarioRoutes } : {}),
            ...(routing.effortProfile ? { effortProfile: routing.effortProfile } : {}),
            agent: run.agent, category: run.category, requestedModel: options.model ?? run.model,
            ...(run.accountId ? { accountId: run.accountId } : {}),
            ...(run.agent === 'agy' && {
              ...this.operationManifests(options.constraints),
              writeBoundary: boundary,
              ...(approval && { approvalPolicy: approval }),
            }),
            constraints: { ...options.constraints, requiresImage: true, requiresResume: Boolean(run.threadId) },
            scenario: { workload: 'repository-code', depth: 'routine', focus: 'none', image: true, minContextTokens: 0 },
          });
        }
        if (run.agent && run.agent !== 'agy') this.checkRequiredOperations(run.agent, boundary, approval, options?.constraints);
        if (run.worktree && isEmptyCleanedWorktree(run.worktree)) {
          const cfg = effectiveLocalAgentsConfig(this.access.config().localAgents);
          if (run.agent && !localAgentEnabled(cfg, run.agent))
            throw new PreparationRefused('Current routing policy does not allow resuming this local agent');
          checkWriteBoundary(options?.constraints, 'worktree');
          if (run.agent === 'agy' && owner && this.ctx.get('sandboxPolicy')?.resolve({ session: owner.session }).mode === 'read-only')
            throw new PreparationRefused('Delegated workspace is outside the parent write policy');
          try {
            recreated = await createLocalAgentWorktree(run.worktree.repoRoot, runId, {
              ...this.worktreeCreateOptions(cfg), requireNewDirectory: true,
            });
          } catch (err) {
            return { ok: false as const, status: 409, error: `Could not recreate the empty worktree: ${err instanceof Error ? err.message : String(err)}` };
          }
          // Admission or ownership can change during Git and project setup.
          this.driver.checkAdmission(owner, runId);
          foreground?.throwIfAborted();
        }
        if (owner && launch.callId && this.tracker.admittedCall(String(owner.id), launch.callId))
          throw new PreparationRefused('This local turn was already admitted. Read the retained result.');
        const refs = options?.images?.length ? this.tracker.storeImages(runId, options.images) : [];
        const executionImages = refs.length ? this.tracker.resolveImages(runId, refs, run.agent !== 'codex') : undefined;
        const prepared = this.tracker.prepareResume(runId, prompt, { recreated, queuedItemId, images: refs, callId: launch.callId,
          ...(launch.repair && { resolution: launch.repair }), requireTaskReport: options?.requireTaskReport || (run.agent === 'agy' && !run.readOnly) });
        if (!prepared) throw new PreparationRefused('Run could not enter resumed state');
        const executionOptions = executionImages ? { ...options, images: executionImages } : options;
        recreated = undefined; // The tracker now owns the new checkout.
        if (evidence) this.tracker.updateMeta(runId, { evidence });
        const done = this.launchManagedTurn(owner, runId, prepared.turn, launch.notify ?? false,
          signal => this.executeResumedTurn(runId, prompt, prepared.turn, signal, executionOptions), foreground);
        return { ok: true as const, ...prepared, done };
      } catch (err) {
        if (recreated) await discardLocalAgentWorktree(recreated);
        return { ok: false as const, status: 409, error: err instanceof Error ? err.message : String(err) };
      }
    };
    return launch.repair ? start() : this.withWorktreeWrite(runId, start);
  }

  /** Resume an existing run asynchronously (used by the interactive right-sidebar UI composer). */
  async resumeRunFromUi(
    runId: string,
    prompt: string,
    options?: LocalAgentResumeOptions,
    queuedItemId?: string,
  ): Promise<{ ok: true; runId: string; turn: number } | { ok: false; status: number; error: string }> {
    const existing = this.tracker.get(runId, false);
    if (!existing) return { ok: false, status: 404, error: 'Run not found' };
    if (options?.accountId !== undefined && options.accountId !== existing.accountId)
      return { ok: false, status: 409, error: 'Cannot switch account on an in-place resume; use handoff instead' };
    const owner = existing.sessionId ? this.ctx.agents?.get?.(SessionId(existing.sessionId)) : undefined;
    const started = await this.startResumedTurn(runId, owner, prompt, options, queuedItemId ? { queuedItemId } : {});
    return started.ok ? { ok: true, runId, turn: started.turn } : started;
  }

  async queueActionFromUi(
    runId: string,
    req: LocalAgentQueueRequest,
  ): Promise<{ ok: true; runId: string; queued?: number; steered?: boolean; turn?: number } | { ok: false; status: number; error: string }> {
    const existing = this.tracker.get(runId, false);
    if (!existing) return { ok: false, status: 404, error: 'Run not found' };

    if (existing.agent === 'opencode' && req.action === 'steer')
      return { ok: false, status: 400, error: 'OpenCode does not support live steer. Use a follow-up turn.' };
    if (existing.agent === 'opencode' && req.images?.length)
      return { ok: false, status: 400, error: 'OpenCode does not support image attachments.' };
    if (req.action === 'remove') {
      if (!req.itemId) return { ok: false, status: 400, error: 'Missing queued item ID' };
      const removed = this.tracker.removeQueuedPrompt(runId, req.itemId);
      if (!removed) return { ok: false, status: 404, error: 'Queued prompt not found' };
      const latest = this.tracker.get(runId, false);
      return { ok: true, runId, queued: latest?.queuedPrompts?.length ?? 0 };
    }

    if (req.action === 'clear') {
      this.tracker.clearQueuedPrompts(runId);
      return { ok: true, runId, queued: 0 };
    }

    if (existing.worktree && isWorktreeClosedForResume(existing.worktree))
      return { ok: false, status: 400, error: 'The worktree is closed.' };

    if (req.action === 'resume-queue') {
      this.tracker.setQueuePaused(runId, false);
      if (isLocalAgentRunLive(existing.phase)) {
        return { ok: true, runId, queued: existing.queuedPrompts?.length ?? 0 };
      }
      const next = existing.queuedPrompts?.[0];
      if (!next) return { ok: true, runId, queued: 0 };
      const started = await this.resumeRunFromUi(runId, next.prompt, {
        ...(next.images?.length ? { images: next.images } : {}),
        ...(next.model ? { model: next.model } : {}),
        ...(next.effort ? { effort: next.effort } : {}),
      }, next.id);
      if (!started.ok) {
        this.tracker.setQueuePaused(runId, true);
        return started;
      }
      return { ok: true, runId, turn: started.turn };
    }

    const promptText = req.prompt?.trim() ?? '';
    let images: LocalAgentImageAttachment[];
    try {
      const queued = req.itemId ? existing.queuedPrompts?.find(item => item.id === req.itemId) : undefined;
      images = queued?.images?.length ? this.tracker.resolveImages(runId, queued.images) : validateLocalAgentImages(req.images ?? []);
    } catch { return { ok: false, status: 400, error: 'Invalid images' }; }
    if (!promptText && !images.length) return { ok: false, status: 400, error: 'Prompt is required' };
    let imageOpt: { images?: LocalAgentImageAttachment[] } = images.length ? { images } : {};
    const modelOpt = req.model ? { model: req.model } : {};
    const effortOpt = req.effort ? { effort: req.effort } : {};

    if (req.action === 'enqueue') {
      if (!isLocalAgentRunLive(existing.phase) && !existing.queuePaused && canResumeLocalAgentRun(existing)) {
        const started = await this.resumeRunFromUi(runId, promptText, { ...modelOpt, ...effortOpt, ...imageOpt });
        if (!started.ok) return started;
        return { ok: true, runId, turn: started.turn };
      }
      const added = this.tracker.enqueuePrompt(runId, { prompt: promptText, ...modelOpt, ...effortOpt, ...imageOpt });
      if (!added) return { ok: false, status: 409, error: 'Follow-up queue is full' };
      const latest = this.tracker.get(runId, false);
      return { ok: true, runId, queued: latest?.queuedPrompts?.length ?? 0 };
    }

    // action === 'steer'
    if (!isLocalAgentRunLive(existing.phase)) {
      const started = await this.resumeRunFromUi(runId, promptText, { ...modelOpt, ...effortOpt, ...imageOpt }, req.itemId);
      if (!started.ok) return started;
      return { ok: true, runId, steered: true, turn: started.turn };
    }
    if (this.pendingSteers.has(runId) || this.steeringRuns.has(runId)) return { ok: false, status: 409, error: 'A steer is already pending' };
    this.steeringRuns.add(runId);
    const pins: Array<() => void> = [];
    if (images.some(image => image.id)) pins.push(this.tracker.pinImages(runId, images));
    let transferred = false;
    try {
    const observedTurn = existing.turns;
    if (images.length) {
      try {
        const routing = this.access.config();
        const cfg = effectiveLocalAgentsConfig(routing.localAgents);
        const statuses = await this.discovery.probeAll(cfg, { includeOpenCode: existing.agent === 'opencode', signal: this.lifetime.signal });
        if (!existing.agent || !existing.model) throw new Error('Active model is unavailable');
        selectLocalAgentTarget(cfg, statuses, {
          ...(routing.scenarioRoutes ? { scenarioRoutes: routing.scenarioRoutes } : {}),
          ...(routing.effortProfile ? { effortProfile: routing.effortProfile } : {}),
          agent: existing.agent, category: existing.category, requestedModel: req.model ?? existing.model,
          ...(existing.accountId ? { accountId: existing.accountId } : {}),
          constraints: { requiresImage: true },
          scenario: { workload: 'repository-code', depth: 'routine', focus: 'none', image: true, minContextTokens: 0 },
        });
        const current = this.tracker.get(runId, false);
        if (!current || !isLocalAgentRunLive(current.phase) || current.turns !== observedTurn) return { ok: false, status: 409, error: 'Active turn changed' };
      } catch { return { ok: false, status: 400, error: 'Active model or account does not support images' }; }
    }
    if (!req.model && !req.effort) {
      const liveControl = this.liveControls.get(runId);
      const refs = images.length ? this.tracker.storeImages(runId, images) : [];
      if (refs.length) pins.push(this.tracker.pinImages(runId, refs));
      if (refs.length) imageOpt = { images: refs };
      const executionImages = refs.length ? this.tracker.resolveImages(runId, refs, existing.agent !== 'codex') : [];
      if (liveControl && await liveControl.steer(promptText, executionImages)) {
        const now = Date.now();
        this.tracker.upsertTranscript(runId, {
          id: `steer-${now}`,
          kind: 'user',
          at: now,
          text: promptText,
          ...(refs.length ? { images: refs } : {}),
          ...(observedTurn ? { turn: observedTurn } : {}),
        });
        if (req.itemId) this.tracker.removeQueuedPrompt(runId, req.itemId);
        this.tracker.appendEvent(runId, 'phase', 'Steered active session in-place', truncateRunText(promptText, 140));
        return { ok: true, runId, steered: true, ...(observedTurn ? { turn: observedTurn } : {}) };
      }
      const afterSteer = this.tracker.get(runId, false);
      if (!afterSteer) return { ok: false, status: 404, error: 'Run not found' };
      if (!isLocalAgentRunLive(afterSteer.phase)) {
        const started = await this.resumeRunFromUi(runId, promptText, { ...modelOpt, ...effortOpt, ...imageOpt }, req.itemId);
        if (!started.ok) return started;
        return { ok: true, runId, steered: true, turn: started.turn };
      }
    }
    const releaseImages = () => { for (const release of pins) release(); };
    this.pendingSteers.set(runId, { prompt: promptText, ...modelOpt, ...effortOpt, ...imageOpt, ...(req.itemId ? { itemId: req.itemId } : {}), releaseImages });
    transferred = true;
    if (this.tracker.cancel(runId, 'Steered by user', observedTurn) !== 'requested') {
      this.pendingSteers.delete(runId);
      transferred = false;
      return { ok: false, status: 409, error: 'Could not stop the active turn' };
    }
    return { ok: true, runId, steered: true };
    } finally { if (!transferred) for (const release of pins) release(); this.steeringRuns.delete(runId); }
  }

  async handoffRunFromUi(
    sourceRunId: string,
    req: LocalAgentHandoffRequest,
  ): Promise<{ ok: true; runId: string; turn: number } | { ok: false; status: number; error: string }> {
    const source = this.tracker.get(sourceRunId, true);
    if (!source) return { ok: false, status: 404, error: 'Source run not found' };
    if (isLocalAgentRunLive(source.phase)) {
      return { ok: false, status: 409, error: 'Wait for the current run to finish or stop it before handing off' };
    }
    const owner = source.sessionId ? this.ctx.agents?.get?.(SessionId(source.sessionId)) : undefined;
    if (owner ? !this.access.root(owner) : !!source.sessionId || (this.adapterRegistry.ids().includes(req.targetAgent) && this.adapterRegistry.get(req.targetAgent).requiresParent)) {
      return { ok: false, status: 409, error: 'Open the owning session before handing off this run' };
    }
    const routing = this.access.config();
    const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
    if (req.approvalPolicy && req.approvalPolicy !== 'auto' && req.targetAgent !== 'agy')
      return { ok: false, status: 400, error: 'This approval policy requires AGY.' };
    if (!localAgentEnabled(localCfg, req.targetAgent)) {
      return { ok: false, status: 409, error: `${formatLocalAgentLabel(req.targetAgent)} is disabled in settings` };
    }
    const fingerprint = routingConfigFingerprint(routing);
    const statuses = await this.discovery.probeAll(localCfg, { includeOpenCode: req.targetAgent === 'opencode', signal: this.lifetime.signal });
    return this.withWorktreeWrite(sourceRunId, async () => {
      try {
        const current = this.tracker.get(sourceRunId, false);
        if (req.shareWorktree && current?.worktree?.status === 'active') await verifyManagedWorktree(current.worktree);
        return this.commitHandoff(source, owner, req, statuses, fingerprint);
      } catch (error) {
        return { ok: false as const, status: 409, error: error instanceof Error ? error.message : String(error) };
      }
    });
  }

  private commitHandoff(observed: LocalAgentRunSnapshot, owner: Agent | undefined, req: LocalAgentHandoffRequest,
    statuses: LocalAgentStatus[], fingerprint: string):
    { ok: true; runId: string; turn: number } | { ok: false; status: number; error: string } {
    const sourceRunId = observed.runId;
    const source = this.tracker.get(sourceRunId, true);
    if (!source) return { ok: false, status: 404, error: 'Source run not found' };
    if (source.sessionId !== observed.sessionId || (owner && !this.access.root(owner)))
      return { ok: false, status: 409, error: 'The owning session changed' };
    if (isLocalAgentRunLive(source.phase) || source.turns !== observed.turns)
      return { ok: false, status: 409, error: 'Source turn changed during handoff' };
    const worktree = source.worktree;
    // A separate request is not evidence that its instructions reached the successor.
    if (req.shareWorktree && worktree?.status === 'handed_off')
      return { ok: false, status: 409, error: 'The worktree has already been handed off. This request was not sent.' };
    if (req.shareWorktree && (worktree?.status !== 'active' || observed.worktree?.status !== 'active' ||
        observed.worktree.path !== worktree.path || observed.worktree.branch !== worktree.branch ||
        observed.worktree.directoryIdentity !== worktree.directoryIdentity ||
        this.tracker.list().some(run => run.runId !== sourceRunId && run.worktree?.status === 'active' && run.worktree.path === worktree.path)))
      return { ok: false, status: 409, error: 'Source no longer owns the requested active worktree' };
    const routing = this.access.config();
    if (routingConfigFingerprint(routing) !== fingerprint)
      return { ok: false, status: 409, error: 'Routing policy changed during handoff' };
    const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
    this.driver.checkAdmission(owner);
    const targetStatus = statuses.find(s => s.id === req.targetAgent);
    if (!targetStatus?.available || (this.adapterRegistry.get(targetStatus.id).requiresExecutable && !targetStatus.command) || targetStatus.models.length === 0) {
      return { ok: false, status: 409, error: targetStatus?.error || `${formatLocalAgentLabel(req.targetAgent)} is currently unavailable` };
    }

    const transferredWorktree = req.shareWorktree && worktree ? { ...worktree } : undefined;
    if (transferredWorktree) delete transferredWorktree.agentMerge;
    const effectiveCwd = transferredWorktree?.path ?? worktree?.repoRoot ?? source.cwd ?? process.cwd();
    const effectiveAllowWrite = !!transferredWorktree || (!worktree && !source.readOnly && source.evidence?.writeBoundary !== 'worktree');
    const writeBoundary = transferredWorktree ? 'worktree' : effectiveAllowWrite ? 'workspace-write' : 'read-only';
    if (req.targetAgent === 'agy' && owner && effectiveAllowWrite &&
        this.ctx.get('sandboxPolicy')?.resolve({ session: owner.session }).mode === 'read-only')
      return { ok: false, status: 409, error: 'Delegated workspace is outside the parent write policy' };
    if (req.targetAgent === 'agy' && transferredWorktree && targetStatus.manifest?.supportsWorktreeConfinement === false)
      return { ok: false, status: 409, error: 'AGY requires a confined account for worktree delegation' };
    const approvalPolicy = req.targetAgent === 'agy' ? req.approvalPolicy ??
      (source.agent === 'agy' ? source.evidence?.approvalPolicy : undefined) ??
      (localCfg.agyPermissionReview ? 'review' : 'auto') : 'auto';
    let selection;
    try {
      selection = selectLocalAgentTarget(localCfg, statuses, {
        ...(routing.scenarioRoutes && {scenarioRoutes:routing.scenarioRoutes}), ...(routing.effortProfile && {effortProfile:routing.effortProfile}),
        agent: req.targetAgent, category: source.category, approvalPolicy, writeBoundary,
        ...(req.accountId !== undefined ? { accountId: req.accountId } : {}),
        scenario: { workload: 'repository-code', depth: 'routine', focus: 'none', image: false, minContextTokens: 0 },
        ...(req.model ? { requestedModel: req.model } : {}), ...(req.effort ? { requestedEffort: req.effort } : {}),
      });
    } catch (error) {
      return { ok: false, status: 400, error: error instanceof Error ? error.message : String(error) };
    }
    const { model: chosenModel, effort: chosenEffort, cliModel, cliEffort, selectionMode } = selection;
    const route = { routeSummary: selection.explanation.summary, ...(selection.accountId ? { accountId: selection.accountId } : {}) };

    const original = source.transcript?.find(item => item.kind === 'user' && item.id === 'user-turn-1');
    const originalPrompt = source.prompt || (original?.kind === 'user' ? original.text : undefined);
    const latestCorrection = this.tracker.handoffCorrection(sourceRunId);
    const sourceResponse = source.response || source.responsePreview;
    const handoffPrompt = buildHandoffPrompt({
      sourceAgentLabel: source.agentLabel ?? (source.agent ? formatLocalAgentLabel(source.agent) : 'Local Agent'),
      ...(source.model ? { sourceModel: source.model } : {}),
      category: source.category,
      description: source.description,
      ...(originalPrompt ? { originalPrompt } : {}),
      ...(latestCorrection ? { latestCorrection } : {}),
      ...(sourceResponse ? { sourceResponse } : {}),
      ...(transferredWorktree ? { worktreeBranch: transferredWorktree.branch } : {}),
      ...(req.prompt ? { extraInstructions: req.prompt } : {}),
    });

    const newRunId = this.tracker.start({
      ...(owner ? { sessionId: String(owner.id) } : {}),
      background: true,
      category: source.category,
      description: `[Handoff] ${source.description}`,
      prompt: handoffPrompt,
      readOnly: !effectiveAllowWrite,
      ...(source.readPaths?.length ? { readPaths: [...source.readPaths] } : {}),
      cwd: effectiveCwd,
      ...(transferredWorktree ? { worktree: transferredWorktree } : {}),
      handoffFromRunId: sourceRunId,
      requireTaskReport: req.requireTaskReport === true || (req.targetAgent === 'agy' && effectiveAllowWrite),
      agent: req.targetAgent,
      ...route,
      agentLabel: targetStatus.label,
      model: chosenModel,
      effort: chosenEffort ?? null,
      cliModel,
      ...(cliEffort ? { cliEffort } : {}),
    });

    this.tracker.updateMeta(newRunId, { evidence: { approvalPolicy, writeBoundary } });
    if (transferredWorktree) {
      this.tracker.upsertTranscript(sourceRunId, {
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
    const fastOpts = this.resolveCodexFastOptions(req.targetAgent, localCfg, targetStatus, chosenModel);

    const targetCommand = targetStatus.command ?? '';
    void this.launchManagedTurn(owner, newRunId, 1, false, async (runSignal) => {
      this.tracker.updateMeta(newRunId, { selectionMode });
      this.tracker.setPhase(
        newRunId,
        'running',
        `${formatLocalAgentLabel(req.targetAgent)} · ${chosenModel}${chosenEffort ? ` (${chosenEffort})` : ''} running…`,
      );
      runSignal.throwIfAborted();
      const execution = await this.withTurnCapabilityBridge(req.targetAgent, owner, localCfg, effectiveCwd, !effectiveAllowWrite, source.readPaths, async (bridge, supplement, additionalReadRoots) => {
        const sysParts = [boundaryLine, supplement].filter((s): s is string => Boolean(s));
        return await this.runFreshTurn(newRunId, transferredWorktree, targetStatus, selection.explanation.chosen,
          selectionMode, selection.accountPinned === true, route, {
          ...(req.requireTaskReport ? { requireTaskReport: true } : {}),
          agent: req.targetAgent,
          approvalPolicy,
          ...route,
          command: targetCommand,
          ...this.agyTerminalOptions(req.targetAgent, owner, localCfg, !!transferredWorktree),
          cliModel,
          ...(cliEffort ? { cliEffort } : {}),
          prompt: fullPrompt,
          ...(sysParts.length > 0 ? { systemInstructions: sysParts.join('\n\n') } : {}),
          cwd: effectiveCwd,
          allowWrite: effectiveAllowWrite,
          ...(additionalReadRoots.length ? { additionalReadRoots } : {}),
          timeoutMs: localCfg.timeoutSeconds * 1000,
          signal: runSignal,
          turnIndex: 1,
          ...fastOpts,
          ...(bridge ? { capabilityBridge: bridge } : {}),
          onLiveControl: ctrl => {
            if (ctrl) this.liveControls.set(newRunId, ctrl);
            else this.liveControls.delete(newRunId);
          },
          onEvent: event => {
            this.driver.noteActivity(newRunId, {
              kind: event.kind,
              summary: event.summary,
              ...(event.transcript?.kind === 'tool' ? { toolStatus: event.transcript.status } : {}),
            });
            if (event.threadId || event.usage) {
              this.tracker.updateMeta(newRunId, {
                ...(event.threadId ? { threadId: event.threadId } : {}),
                ...(event.usage ? { usage: event.usage } : {}),
              });
            }
            if (event.transcript) {
              this.tracker.upsertTranscript(newRunId, event.transcript);
            }
            this.tracker.appendEvent(newRunId, event.kind, event.summary, event.detail);
          },
        });
      }, approvalPolicy);
      if (execution.continuationMode || execution.fastApplied !== undefined) {
        this.tracker.updateMeta(newRunId, {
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

  private operationManifests(constraints?: TaskConstraints) {
    if (!requiredOperations(constraints).length) return {};
    return { manifests: Object.fromEntries(this.adapterRegistry.ids().map(id => [id, this.adapterRegistry.get(id).manifest])) };
  }

  private checkRequiredOperations(agent: LocalAgentId, boundary: LocalAgentWritePolicy, approval: DelegatedApprovalPolicy | undefined,
    constraints: TaskConstraints | undefined, owner?: Agent) {
    const hasOperations = requiredOperations(constraints).length > 0;
    const explicitCapability = constraints?.requiresStrictReadOnly || constraints?.requiresResume ||
      constraints?.requiresMcpBridge || constraints?.requiresWorktree || constraints?.writeMode === 'worktree';
    if (!hasOperations && !(agent === 'agy' && explicitCapability)) return;
    const manifest = this.adapterRegistry.get(agent).manifest;
    const missing = unavailableOperations(agent, manifest.workspaceOperations, boundary === 'read-only', approval === 'file-only', constraints);
    if (missing) throw new PreparationRefused(missing);
    if (agent !== 'agy') return;
    checkWriteBoundary(constraints, boundary);
    if (constraints?.requiresWorktree && boundary !== 'worktree') throw new PreparationRefused('Task requires an isolated worktree.');
    const capability = missingManifestCapability(manifest, { ...constraints, writeMode: boundary });
    if (capability) throw new PreparationRefused(`AGY cannot provide ${capability} for this turn.`);
    if (boundary !== 'read-only' && owner && this.ctx.get('sandboxPolicy')?.resolve({ session: owner.session }).mode === 'read-only')
      throw new PreparationRefused('Delegated workspace is outside the parent write policy');
  }

  private prepareRoute(args: LocalAgentPreviewRequest & { constraints?: TaskConstraints }, owner?: Agent) {
    const routing = this.access.config();
    const registry = resolveActiveRegistry(routing);
    const cat = registry.byId.get(args.category ?? (registry.byId.has('deep') ? 'deep' : registry.entries[0]?.id ?? ''));
    if (!cat) throw new PreparationRefused('Inactive or unknown category: ' + (args.category ?? 'deep'));
    const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
    const requestedApproval = args.approvalPolicy;
    const agyOnly = requestedApproval && requestedApproval !== 'auto';
    if (agyOnly && args.agent && args.agent !== 'agy') throw new PreparationRefused('This approval policy requires AGY.');
    const requestedAgent = args.agent ?? (agyOnly ? 'agy' : undefined);
    if (requestedAgent !== undefined && !this.adapterRegistry.ids().includes(requestedAgent))
      throw new PreparationRefused('Unknown adapter: ' + requestedAgent);
    if (requestedAgent === 'opencode' && !localAgentEnabled(localCfg, requestedAgent))
      throw new PreparationRefused('OpenCode is disabled in local agent settings.');
    const requestedModel = args.model?.trim();
    const requestedEffort = args.effort?.trim();
    const accountId = args.accountId;
    const approvalPolicy = requestedApproval ?? (localCfg.agyPermissionReview ? 'review' : 'auto');
    const policy = effectiveLocalAgentWritePolicy(localCfg);
    if (args.writeMode && args.worktree !== undefined && args.worktree !== (args.writeMode === 'worktree'))
      throw new PreparationRefused('Conflicting worktree and writeMode constraints.');
    const requestedWorktree = shouldAutoWorktree(policy, cat.id, args.writeMode ? args.writeMode === 'worktree' : args.worktree);
    if ((args.constraints?.requiresWorktree || args.requiresWorktree) && !requestedWorktree)
      throw new PreparationRefused('Task requires an isolated worktree.');
    const autoWorktree = requestedWorktree && !args.writeMode && args.worktree !== true && !args.requiresWorktree && !args.constraints?.requiresWorktree;
    const initialAllowWrite = requestedWorktree || (policy === 'workspace-write' && args.writeMode !== 'read-only'
      && (cat.id !== 'code-review' || args.writeMode === 'workspace-write'));
    const writeBoundary: LocalAgentWritePolicy = requestedWorktree ? 'worktree' : initialAllowWrite ? 'workspace-write' : 'read-only';
    const constraints: TaskConstraints = { ...args.constraints, ...workspaceRequirements(args),
      ...(args.writeMode ? { writeMode: args.writeMode } : {}),
      ...(args.requiresWorktree ? { requiresWorktree: true } : {}),
      ...(args.requiresStrictReadOnly ? { requiresStrictReadOnly: true } : {}),
      ...(args.requiresResume ? { requiresResume: true } : {}),
      ...(args.requiresImage ? { requiresImage: true } : {}),
      ...(args.requiresMcpBridge ? { requiresMcpBridge: true } : {}),
    };
    checkWriteBoundary(constraints, writeBoundary);
    if (requestedAgent === 'agy') this.checkRequiredOperations('agy', writeBoundary, approvalPolicy, constraints, owner);
    if (constraints.requiresMcpBridge && !effectiveHostCapabilitiesConfig(localCfg.hostCapabilities).enabled)
      throw new PreparationRefused('Required MCP bridge is disabled in settings.');
    const scenario = scenarioSchema.parse({ workload: args.workload ?? 'repository-code', depth: args.depth ?? 'routine', focus: args.focus ?? 'none', image: Boolean(args.requiresImage || args.constraints?.requiresImage) });
    const fingerprint = routingConfigFingerprint(routing);
    const assertPolicy = () => {
      if (routingConfigFingerprint(this.access.config()) !== fingerprint) {
        throw new PreparationRefused('Local policy changed during preflight; no CLI task started. Do not change channels.');
      }
    };
    const prepare = async (runSignal: AbortSignal) => {
      const includeOpenCode = requestsOpenCode(requestedAgent, scenarioRule(routing.scenarioRoutes, cat.id), requestedModel);
      const statuses = await this.discovery.probeAll(localCfg, { includeOpenCode, signal: runSignal, forceRefresh: args.refresh === true,
        ...(localCfg.priority === 'local-first' ? { dispatch: requestedAgent ?? 'auto' as const } : {}) });
      runSignal.throwIfAborted();
      assertPolicy();
      if (localCfg.priority === 'local-first') {
        const eligible = statuses.filter(s => s.enabled && (s.id !== 'opencode' || includeOpenCode) && (!requestedAgent || s.id === requestedAgent));
        if (!eligible.some(s => s.available && s.models.length)) {
          const known = eligible.every(s => !!s.unavailableReason);
          const details = eligible.map(s => `${s.id}: ${s.unavailableReason ?? 'probe inconclusive'}`).join('; ') || 'disabled in settings';
          const canFallback = known && !requiredOperations(constraints).length && !requestedAgent && !requestedModel && !requestedEffort && accountId === undefined;
          const Refusal = known ? LocalCandidatesUnavailable : PreparationRefused;
          throw new Refusal(`No CLI task started. ${known ? 'Local unavailable' : 'Local readiness unconfirmed'} (${details}). ${canFallback ? 'Report the reason before using the configured DSH fallback.' : 'Do not switch channels.'}`);
        }
      }
      const evidence = await this.benchmarks?.snapshot();
      runSignal.throwIfAborted();
      assertPolicy();
      const selection = selectLocalAgentTarget(localCfg, statuses, {
        ...(evidence && {benchmarks:[...evidence.terminal.rows,...evidence.frontier.rows]}),
        ...(routing.scenarioRoutes && {scenarioRoutes:routing.scenarioRoutes}), ...(routing.effortProfile && {effortProfile:routing.effortProfile}),
        ...this.operationManifests(constraints), approvalPolicy, writeBoundary,
        constraints: requestedWorktree ? { ...constraints, writeMode: 'worktree' } : constraints,
        ...(accountId !== undefined ? { accountId } : {}),
        ...(requestedAgent ? { agent: requestedAgent } : {}),
        category: cat.id,
        ...(args.difficulty && {difficulty:args.difficulty}),
        scenario,
        ...(requestedModel ? { requestedModel } : {}),
        ...(requestedEffort ? { requestedEffort } : {}),
      });
      return { statuses, selection };
    };
    return { routing, cat, localCfg, approvalPolicy, requestedWorktree, initialAllowWrite, autoWorktree,
      requestedAgent, requestedModel, requestedEffort, accountId, scenario, constraints, prepare, assertPolicy, writeBoundary };
  }

  async previewRoute(args: LocalAgentPreviewRequest, signal = this.lifetime.signal) {
    try {
      const route = this.prepareRoute(args);
      const { selection } = await route.prepare(AbortSignal.any([signal, this.lifetime.signal]));
      const manifest = this.adapterRegistry.get(selection.agent).manifest;
      const result: LocalAgentPreviewSelection = { ...selection,
        workspaceOperations: availableOperations(selection.agent, manifest.workspaceOperations, route.writeBoundary === 'read-only', route.approvalPolicy === 'file-only'),
        agentLabel: selection.explanation.chosen.label,
        writeBoundary: route.writeBoundary, approvalPolicy: selection.agent === 'agy' ? route.approvalPolicy : 'auto' };
      return { ok: true as const, selection: result };
    } catch (error) {
      if (error instanceof PreparationRefused) return { ok: false as const, refused: true as const, error: error.message, ...(error instanceof IncompatibleEffortProfile && {reason:'effort-profile' as const}), ...(error instanceof LocalCandidatesUnavailable && {reason:'unavailable' as const}) };
      throw error;
    }
  }

  async startRunFromUi(req: LocalAgentStartRequest) {
    const roots = this.ctx.agents?.list?.().filter(agent => this.access.root(agent)) ?? [];
    const chooseOwner = (error: string) => ({ ok: false as const, status: 409, error, sessionIds: roots.map(agent => String(agent.id)) });
    const source = req.sourceRunId ? this.tracker.get(req.sourceRunId, false) : undefined;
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
      const receipt = await this.startPreparedTurn(cwd ? { ...req, cwd } : req, caller, undefined, true, this.lifetime.signal);
      return { ok: true as const, runId: String(receipt.runId), turn: 1 };
    } catch (err) {
      return { ok: false as const, status: err instanceof PreparationRefused ? 409 : 500,
        error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async startPreparedTurn(args: LocalAgentStartRequest & { constraints?: TaskConstraints; fast?: boolean },
    caller: Agent | undefined, callId: string | undefined, runInBackground: boolean, signal: AbortSignal) {
    const { cat, routing, localCfg, requestedWorktree, initialAllowWrite, autoWorktree, requestedAgent, requestedModel,
      requestedEffort, accountId, approvalPolicy, scenario, constraints, prepare, assertPolicy } = this.prepareRoute(args.images?.length ? { ...args, requiresImage: true } : args, caller);
    const prompt = args.prompt;
    const images = validateLocalAgentImages(args.images ?? []);
    const description = args.description ?? (prompt.trim().slice(0, 200) || 'Image');
    validateDelegateArgs({ category: cat.id, prompt: prompt || (images.length ? 'Image' : ''), description });
    const explicitFast = args.fast;
    const baseCwd = resolve(resolveWorkingDirectory(this.ctx, caller), args.cwd?.trim() || '.');
    const explicitReadPaths = args.readPaths?.length ? parseExplicitReadPaths(args.readPaths, baseCwd) : [];
    const prepared = callId && !requiredOperations(constraints).length ? undefined : await prepare(signal);
    if (args.sourceRunId) {
      const current = this.tracker.get(args.sourceRunId, false);
      if (!current || current.sessionId !== caller?.id)
        throw new PreparationRefused('Selected task changed during preflight');
    }
    if (!caller && prepared) {
      const { selection } = prepared;
      const parentRequired = this.adapterRegistry.get(selection.agent).requiresParent ||
        (selection.agent === 'agy' && requiredOperations(constraints).length > 0);
      if (parentRequired && !this.ctx.agents?.create)
        throw new PreparationRefused('Open a local root session for AGY delegation.');
      if (parentRequired && this.ctx.agents?.create) {
        const handle = await this.ctx.agents.create({ sessionId: SessionId(randomUUID()), meta: { cwd: resolve(baseCwd) }, signal });
        this.uiRootHandles.add(handle);
        caller = handle.agent;
      }
    }
    const categoryPrompt = buildCategoryPrompt(cat, prompt);

    this.driver.checkAdmission(caller);
    const runId = this.tracker.start({
      ...(caller ? { sessionId: String(caller.id) } : {}),
      ...(callId ? { callId } : {}),
      ...(args.requireTaskReport ? { requireTaskReport: true } : {}),
      background: runInBackground,
      category: cat.id,
      description,
      prompt,
      ...(images.length ? { images } : {}),
      readOnly: requestedWorktree || !initialAllowWrite,
      ...(explicitReadPaths.length ? { readPaths: explicitReadPaths } : {}),
      cwd: baseCwd,
      ...(requestedAgent ? { agent: requestedAgent, agentLabel: formatLocalAgentLabel(requestedAgent) } : {}),
      ...(requestedModel ? { model: requestedModel } : {}),
      ...(requestedEffort ? { effort: requestedEffort } : {}),
    });
    const startItem = this.tracker.get(runId, true)?.transcript?.find(entry => entry.kind === 'user' && entry.turn === 1);
    const startImages = startItem?.kind === 'user' ? startItem.images ?? [] : [];

    this.tracker.updateMeta(runId, { evidence: { approvalPolicy,
      writeBoundary: requestedWorktree ? 'worktree' : initialAllowWrite ? 'workspace-write' : 'read-only',
      ...(accountId ? { accountId } : {}) } });

    // Both modes use the same runner and tracker; neither registers a native job.
    const executePipeline = async (runSignal: AbortSignal): Promise<CompletedLocalTurn> => {
      // 1) Zero-side-effect preflight: probe & select target BEFORE creating any Git worktree branch.
      runSignal.throwIfAborted();
      const { statuses, selection } = prepared ?? await prepare(runSignal);
      assertPolicy();
      const chosen = selection.explanation.chosen;
      const {agent: finalAgent, model: finalModel, effort: finalEffort, cliModel: finalCliModel, cliEffort: finalCliEffort} = selection;
      const executionImages = startImages.length
        ? finalAgent === 'codex' ? this.tracker.resolveImages(runId, startImages, false)
          : startImages.map((image, index) => ({ ...image, dataBase64: images[index]!.dataBase64! }))
        : [];
      if (selection.explanation.excluded.length) {
        this.tracker.upsertTranscript(runId, {id:'route-selection',kind:'status',at:Date.now(),
          title:selection.explanation.summary,detail:selection.explanation.excluded.map(e => e.detail).join(' ')});
      }
      const route = {routeSummary: selection.explanation.summary, ...(chosen.accountId && {accountId: chosen.accountId})};
      this.tracker.updateMeta(runId, {
        agent: finalAgent,
        requireTaskReport: args.requireTaskReport === true || (finalAgent === 'agy' && initialAllowWrite),
        ...route,
        agentLabel: chosen.label,
        model: finalModel,
        effort: finalEffort ?? null,
        cliModel: finalCliModel,
        ...(finalCliEffort ? { cliEffort: finalCliEffort } : {}),
        selectionMode: selection.selectionMode,
      });

      const chosenStatus = statuses.find(s => s.id === finalAgent);
      if (!chosenStatus || (this.adapterRegistry.get(chosenStatus.id).requiresExecutable && !chosenStatus.command)) {
        throw new PreparationRefused(`Resolved local agent ${chosen.label} has no executable path.`);
      }

      if (this.adapterRegistry.get(finalAgent).requiresParent && !caller)
        throw new PreparationRefused('Open a local root session for this delegation.');
      if (finalAgent === 'agy' && requestedWorktree && chosenStatus.manifest?.supportsWorktreeConfinement === false)
        throw new PreparationRefused('AGY requires a confined account for worktree delegation.');
      if (finalAgent === 'agy' && caller && initialAllowWrite &&
          this.ctx.get('sandboxPolicy')?.resolve({ session: caller.session }).mode === 'read-only')
        throw new PreparationRefused('Delegated workspace is outside the parent write policy');

      assertPolicy();
      runSignal.throwIfAborted();
      // 2) Create isolated Git worktree ONLY after preflight succeeds.
      let effectiveCwd = baseCwd;
      let useWorktree = requestedWorktree;
      let effectiveAllowWrite = initialAllowWrite;
      let worktreeInfo: LocalAgentWorktreeInfo | undefined;
      if (useWorktree) {
        const wtLabel = 'Creating isolated Git worktree…';
        this.tracker.setPhase(runId, 'selecting', wtLabel, false);
        try {
          worktreeInfo = await createLocalAgentWorktree(baseCwd, runId, this.worktreeCreateOptions(localCfg));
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
            this.tracker.updateMeta(runId, { readOnly: true });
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

      this.checkRequiredOperations(finalAgent, useWorktree ? 'worktree' : effectiveAllowWrite ? 'workspace-write' : 'read-only', approvalPolicy, constraints);

      const boundaryLine = useWorktree
        ? WORKTREE_BOUNDARY
        : (effectiveAllowWrite ? undefined : READ_ONLY_BOUNDARY);
      const fullPrompt = boundaryLine ? `${boundaryLine}\n\n${categoryPrompt}` : categoryPrompt;
      const fastOpts = this.resolveCodexFastOptions(finalAgent, localCfg, chosenStatus, finalModel, explicitFast);

      const runningLabel = `${chosen.label} · ${finalModel}${finalEffort ? ` (${finalEffort})` : ''} running…`;
      this.tracker.setPhase(runId, 'running', runningLabel);
      this.driver.noteActivity(runId, { kind: 'phase', summary: runningLabel });

      runSignal.throwIfAborted();
      const execution = await this.withTurnCapabilityBridge(finalAgent, caller, localCfg, effectiveCwd, !effectiveAllowWrite, explicitReadPaths, async (bridge, supplement, additionalReadRoots) => {
        if (constraints?.requiresMcpBridge && !bridge) throw new PreparationRefused('Required MCP bridge is unavailable.');
        const sysParts = [boundaryLine, supplement].filter((s): s is string => Boolean(s));
        return await this.runFreshTurn(runId, worktreeInfo, chosenStatus, chosen, selection.selectionMode, selection.accountPinned === true, route, {
          approvalPolicy: finalAgent === 'agy' ? approvalPolicy : 'auto',
          ...(args.requireTaskReport ? { requireTaskReport: true } : {}),
          agent: finalAgent,
          ...(constraints?.requiresStrictReadOnly ? { requiresStrictReadOnly: true } : {}),
          ...route,
          command: chosenStatus.command ?? '',
          ...this.agyTerminalOptions(finalAgent, caller, localCfg, useWorktree),
          cliModel: finalCliModel,
          ...(finalCliEffort ? { cliEffort: finalCliEffort } : {}),
          prompt: fullPrompt,
          ...(executionImages.length ? { images: executionImages } : {}),
          ...(sysParts.length > 0 ? { systemInstructions: sysParts.join('\n\n') } : {}),
          cwd: effectiveCwd,
          allowWrite: effectiveAllowWrite,
          ...(additionalReadRoots.length ? { additionalReadRoots } : {}),
          timeoutMs: localCfg.timeoutSeconds * 1000,
          signal: runSignal,
          turnIndex: 1,
          ...fastOpts,
          ...(bridge ? { capabilityBridge: bridge } : {}),
          onLiveControl: ctrl => {
            if (ctrl) this.liveControls.set(runId, ctrl);
            else this.liveControls.delete(runId);
          },
          onEvent: event => {
            this.driver.noteActivity(runId, {
              kind: event.kind,
              summary: event.summary,
              ...(event.transcript?.kind === 'tool' ? { toolStatus: event.transcript.status } : {}),
            });
            if (event.threadId || event.usage) {
              this.tracker.updateMeta(runId, {
                ...(event.threadId ? { threadId: event.threadId } : {}),
                ...(event.usage ? { usage: event.usage } : {}),
              });
            }
            if (event.transcript) {
              this.tracker.upsertTranscript(runId, event.transcript);
            }
            this.tracker.appendEvent(runId, event.kind, event.summary, event.detail);
          },
        });
      }, approvalPolicy);

      if (execution.continuationMode || execution.fastApplied !== undefined || execution.threadId) {
        this.tracker.updateMeta(runId, {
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
        evidence: execution.evidence,
        response: execution.response,
      };
    };

    const done = this.launchManagedTurn(caller, runId, 1, runInBackground && !!callId, executePipeline, runInBackground ? undefined : signal);
    const bgReceipt = (detached = false) => {
      const snap = this.tracker.get(runId, false);
      return JSON.parse(JSON.stringify({
        status: 'background', ...(detached ? { detached: true } : {}), runId, turn: 1, category: cat.id, description,
        readOnly: snap?.readOnly ?? !initialAllowWrite,
        ...(requestedWorktree ? { worktreeRequested: true } : {}),
        ...(snap?.evidence ? { evidence: snap.evidence } : {}),
        ...(snap?.accountId ? { accountId: snap.accountId } : {}),
        ...(snap?.routeSummary ? { routeSummary: snap.routeSummary } : {}),
        ...(snap?.agent
          ? { agent: snap.agent, agentLabel: snap.agentLabel ?? formatLocalAgentLabel(snap.agent) }
          : (requestedAgent ? { agent: requestedAgent, agentLabel: formatLocalAgentLabel(requestedAgent) } : {})),
      }));
    };
    if (!runInBackground) return await this.driver.waitOrDetach(runId, done, () => bgReceipt(true));
    return bgReceipt();
  }

  routeActions(): LocalAgentRouteActions {
    return {
      start: req => this.startRunFromUi(req),
      preview: req => this.previewRoute(req),
      resume: (runId, prompt, options) => this.resumeRunFromUi(runId, prompt, options),
      queue: (runId, req) => this.queueActionFromUi(runId, req),
      handoff: (runId, req) => this.handoffRunFromUi(runId, req),
      delete: async (runId, options) => {
        let run = this.tracker.get(runId, false);
        if (!run) return { ok: false as const, status: 404, error: 'Run not found' };
        if (options?.onlySettled && (isLocalAgentRunLive(run.phase) || run.worktree?.status === 'active'))
          return { ok: false as const, status: 409, error: 'Run is active or has an unmerged worktree' };
        if (isLocalAgentRunLive(run.phase)) {
          // Cancellation signals the producer; wait for its terminal snapshot before
          // removing its worktree or the record that makes it visible to the user.
          const stopped = await new Promise<boolean>(resolve => {
            let done = false;
            const finish = (value: boolean) => { if (done) return; done = true; clearTimeout(timer); unsubscribe(); resolve(value); };
            const check = () => { const current = this.tracker.get(runId, false); if (!current || !isLocalAgentRunLive(current.phase)) finish(true); };
            const unsubscribe = this.tracker.subscribe(change => { if (change.runId === runId) check(); });
            const timer = setTimeout(() => finish(false), 10_000);
            const outcome = this.tracker.cancel(runId, 'Deleted from UI');
            check();
            if (outcome !== 'requested' && !done) finish(false);
          });
          if (!stopped) return { ok: false as const, status: 409, error: 'Could not stop the running agent; the task was preserved' };
          run = this.tracker.get(runId, false);
          if (!run) return { ok: false as const, status: 404, error: 'Run not found' };
          if (isLocalAgentRunLive(run.phase)) return { ok: false as const, status: 409, error: 'The task resumed; deletion was cancelled' };
        }
        const expectedTurn = run.turns;
        return this.withWorktreeWrite(runId, async () => {
          const current = this.tracker.get(runId, false);
          if (!current || current.turns !== expectedTurn || isLocalAgentRunLive(current.phase) ||
              (options?.onlySettled && current.worktree?.status === 'active'))
            return { ok: false as const, status: 409, error: 'The task changed before deletion' };
          if (options?.discardWorktree === true && current.worktree?.status === 'active') {
            try {
              await verifyManagedWorktree(current.worktree);
              await discardLocalAgentWorktree(current.worktree);
            } catch (err) {
              return { ok: false as const, status: 500, error: err instanceof Error ? err.message : String(err) };
            }
          }
          this.tracker.delete(runId);
          return { ok: true as const, runId };
        });
      },
      fileDiff: async (runId, path, options) => {
        const run = this.tracker.get(runId, false);
        if (!run) return { ok: false, status: 404, error: 'Run not found' };
        if (!run.worktree) return { ok: false, status: 400, error: 'Run does not use an isolated worktree' };
        try {
          return { ok: true, diff: await getLocalAgentWorktreeFileDiff(runId, run.worktree, path, options) };
        } catch (err) {
          return { ok: false, status: err instanceof InvalidDiffPath ? 400 : 500, error: err instanceof Error ? err.message : String(err) };
        }
      },
      diff: async (runId, options) => {
        const run = this.tracker.get(runId, false);
        if (!run) return { ok: false, status: 404, error: 'Run not found' };
        if (!run.worktree) return { ok: false, status: 400, error: 'Run does not use an isolated worktree' };
        try {
          const diff = await getLocalAgentWorktreeDiff(runId, run.worktree, options);
          return { ok: true, diff };
        } catch (err) {
          return { ok: false, status: 500, error: err instanceof Error ? err.message : String(err) };
        }
      },
      prepareConflict: runId => this.withWorktreeWrite(runId, () => this.prepareConflictForRun(runId)),
      preflight: (runId, options) => this.preflightWorktreeForRun(runId, options),
      smartMergeDecision: request => this.withWorktreeWrite(request.runId,
        () => decideSmartMerge(this.mergeHost(), request)),
      smartMerge: sessionId => this.smartMerge(sessionId),
      merge: (runId, options) => this.withWorktreeWrite(runId, () => this.mergeWorktreeForRun(runId, options, 'ui')),
      discard: runId => this.withWorktreeWrite(runId, () => this.discardWorktreeForRun(runId)),
      worktrees: async () => {
        try {
          return { ok: true, snapshot: await this.inspectWorktrees() };
        } catch (err) {
          return { ok: false, status: 500, error: err instanceof Error ? err.message : String(err) };
        }
      },
      reconcileWorktrees: options => this.reconcileWorktrees(options),
      cleanupWorktrees: options => this.cleanupWorktreesAction(options),
    };
  }

  private readAutoCleanDays(): number {
    try {
      const cfg = typeof this.access?.config === 'function' ? this.access.config() : undefined;
      return effectiveLocalAgentsConfig(cfg?.localAgents).worktreeAutoCleanDays ?? DEFAULT_WORKTREE_AUTO_CLEAN_DAYS;
    } catch {
      return DEFAULT_WORKTREE_AUTO_CLEAN_DAYS;
    }
  }

  private scheduleRunWorktreeReconcile(runId: string): void {
    if (this.lifetime.signal.aborted || this.pendingReconcileTimers.has(runId) ||
        [...this.autoMerges.values()].some(batch => batch.runs.has(runId))) return;
    const handle = setImmediate(() => {
      this.pendingReconcileTimers.delete(runId);
      if (this.lifetime.signal.aborted) return;
      const run = this.tracker.get(runId, false);
      if (!run || isLocalAgentRunLive(run.phase) || run.worktree?.status !== 'active') return;
      if (this.pendingSteers.has(runId) || (run.phase === 'completed' && !run.queuePaused && run.queuedPrompts?.length)) return;
      void this.withWorktreeWrite(runId, () => this.reconcileSingleRunLocked(runId, { autoClean: !retainWorktree(run), preserveResumableEmpty: true })).catch(() => {});
    });
    handle.unref();
    this.pendingReconcileTimers.set(runId, handle);
  }

  private async reconcileEvictedWorktree(worktree: LocalAgentWorktreeInfo): Promise<void> {
    if (this.lifetime.signal.aborted) return;
    try {
      const outcome = await reconcileLocalAgentWorktree(worktree);
      if (this.lifetime.signal.aborted) return;
      if (outcome.state === 'empty' && this.worktreeBaseDir) {
        await removeIntegratedWorktree(worktree, this.worktreeBaseDir);
      }
    } catch { /* Leave unreachable/dirty evicted worktrees intact for storage inspection. */ }
  }

  private async applyReconcileOutcome(
    runId: string,
    expected: LocalAgentWorktreeInfo,
    expectedTurn: number | undefined,
    outcome: WorktreeReconcileOutcome,
    options: { autoClean: boolean; confirmedExternal?: boolean },
  ): Promise<{ cleaned: boolean; run?: LocalAgentRunSnapshot }> {
    const current = this.tracker.get(runId, false);
    if (
      !current
      || isLocalAgentRunLive(current.phase)
      || current.worktree?.status !== 'active'
      || current.worktree.path !== expected.path
      || (expectedTurn !== undefined && (current.turns ?? 1) !== expectedTurn)
    ) {
      return { cleaned: false, ...(current ? { run: current } : {}) };
    }
    if (options.autoClean && (this.pendingSteers.has(runId) || (current.phase === 'completed' && !current.queuePaused && current.queuedPrompts?.length))) {
      return { cleaned: false, run: current };
    }

    if (current.worktree.agentMerge?.turn === (current.turns ?? 1) && !options.confirmedExternal) return { cleaned: false, run: current };
    const now = Date.now();
    const baseDir = this.worktreeBaseDir ?? dirname(current.worktree.path);
    const tryClean = async (): Promise<boolean> => {
      try {
        await removeIntegratedWorktree({ ...current.worktree!,
          ...(outcome.sourceCommit ? { mergedSourceCommit: outcome.sourceCommit } : {}),
          ...(outcome.targetCommit ? { mergeCommit: outcome.targetCommit } : {}),
        }, baseDir, () => {
          const live = this.tracker.get(runId, false);
          if (!live || live.phase !== current.phase || live.worktree?.status !== (outcome.state === 'merged_external' ? 'merged' : 'active') ||
              live.turns !== current.turns || live.worktree.directoryIdentity !== expected.directoryIdentity)
            throw new Error('run_changed');
          this.tracker.assertRunPersisted(runId);
          if (outcome.state !== 'empty' && !this.cleanupAfterMerge()) throw new Error('cleanup_disabled');
        });
        return true;
      } catch {
        return false;
      }
    };

    if (outcome.state === 'empty') {
      if (options.autoClean) {
        const cleaned = await tryClean();
        if (cleaned) {
          const detail = 'Automatically cleaned empty worktree with no changes';
          const updated = this.tracker.updateWorktree(runId, {
            ...current.worktree,
            status: 'discarded',
            discardedAt: now,
            reconciledAt: now,
            reconcileState: 'empty',
            reconcileDetail: detail,
          });
          this.tracker.upsertTranscript(runId, {
            id: `worktree-empty-cleaned-${now}`,
            kind: 'status',
            at: now,
            title: `Cleaned empty worktree branch ${current.worktree.branch}`,
            tone: 'neutral',
          });
          return { cleaned: true, ...(updated ? { run: updated } : {}) };
        }
      }
      if (current.worktree.reconcileState !== 'empty' || current.worktree.reconcileDetail !== outcome.detail) {
        const updated = this.tracker.updateWorktree(runId, {
          ...current.worktree,
          reconciledAt: now,
          reconcileState: 'empty',
          reconcileDetail: outcome.detail,
        });
        return { cleaned: false, ...(updated ? { run: updated } : {}) };
      }
      return { cleaned: false, run: current };
    }

    if (outcome.state === 'merged_external') {
      const updated = this.tracker.updateWorktree(runId, {
        ...current.worktree,
        status: 'merged',
        mergedVia: 'external',
        mergedAt: now,
        reconciledAt: now,
        reconcileState: 'merged_external',
        ...(outcome.sourceCommit ? { mergedSourceCommit: outcome.sourceCommit } : {}),
        ...(outcome.targetCommit ? { mergeCommit: outcome.targetCommit } : {}),
        reconcileDetail: outcome.detail,
      });
      this.tracker.upsertTranscript(runId, {
        id: `worktree-merged-external-${now}`,
        kind: 'status',
        at: now,
        title: `Worktree branch ${current.worktree.branch} merged externally`,
        ...(outcome.detail ? { detail: outcome.detail } : {}),
        tone: 'success',
      });
      const cleaned = options.autoClean && this.cleanupAfterMerge() ? await tryClean() : false;
      return { cleaned, ...(updated ? { run: updated } : {}) };
    }

    if (outcome.state === 'missing') {
      if (outcome.branchMerged === true) {
        const updated = this.tracker.updateWorktree(runId, {
          ...current.worktree,
          status: 'merged',
          mergedVia: 'external',
          mergedAt: now,
          reconciledAt: now,
          reconcileState: 'missing',
          reconcileDetail: outcome.detail,
        });
        return { cleaned: false, ...(updated ? { run: updated } : {}) };
      }
      if (outcome.branchExists !== true || outcome.hasUnmergedCommits !== true) {
        const updated = this.tracker.updateWorktree(runId, {
          ...current.worktree,
          status: 'discarded',
          discardedAt: now,
          reconciledAt: now,
          reconcileState: 'missing',
          reconcileDetail: outcome.detail,
        });
        return { cleaned: false, ...(updated ? { run: updated } : {}) };
      }
    }

    if (current.worktree.reconcileState !== outcome.state || current.worktree.reconcileDetail !== outcome.detail) {
      const updated = this.tracker.updateWorktree(runId, {
        ...current.worktree,
        reconciledAt: now,
        reconcileState: outcome.state,
        reconcileDetail: outcome.detail,
      });
      return { cleaned: false, ...(updated ? { run: updated } : {}) };
    }
    return { cleaned: false, run: current };
  }

  reconcileSingleRun(runId: string, options?: { autoClean?: boolean; emptyOnly?: boolean }) {
    return this.withWorktreeWrite(runId, () => this.reconcileSingleRunLocked(runId, options));
  }

  private async reconcileSingleRunLocked(
    runId: string,
    options?: { autoClean?: boolean; emptyOnly?: boolean; preserveResumableEmpty?: boolean },
  ): Promise<
    | { ok: true; outcome?: WorktreeReconcileOutcome; cleaned: boolean; run?: LocalAgentRunSnapshot }
    | { ok: false; status: number; error: string }
  > {
    const run = this.tracker.get(runId, false);
    if (!run) return { ok: false, status: 404, error: 'Run not found' };
    if (isLocalAgentRunLive(run.phase)) return { ok: false, status: 409, error: 'Run is currently active' };
    if (!run.worktree) return { ok: false, status: 400, error: 'Run does not use an isolated worktree' };
    if (run.worktree.status !== 'active') {
      return { ok: true, cleaned: false, run };
    }
    if (this.reconcilingRuns.has(runId)) {
      return { ok: true, cleaned: false, run };
    }
    this.reconcilingRuns.add(runId);
    try {
      const outcome = await reconcileLocalAgentWorktree(run.worktree);
      const applied = await this.applyReconcileOutcome(runId, run.worktree, run.turns ?? 1, outcome, {
        autoClean: options?.autoClean === true && (!options.emptyOnly || outcome.state === 'empty') && !(options.preserveResumableEmpty && outcome.state === 'empty' && canResumeLocalAgentRun(run)),
      });
      return { ok: true, outcome, cleaned: applied.cleaned, ...(applied.run ? { run: applied.run } : {}) };
    } finally {
      this.reconcilingRuns.delete(runId);
    }
  }

  private markCleanedRunInTracker(item: WorktreeStorageItem): void {
    if (!item.runId) return;
    const run = this.tracker.get(item.runId, false);
    if (!run?.worktree || run.worktree.status !== 'active') return;
    const now = Date.now();
    const reconcileState = RECONCILE_STATES.has(item.classification as WorktreeReconcileState)
      ? (item.classification as WorktreeReconcileState)
      : undefined;
    if (item.classification === 'merged_external') {
      this.tracker.updateWorktree(run.runId, {
        ...run.worktree,
        status: 'merged',
        mergedVia: 'external',
        mergedAt: now,
        reconciledAt: now,
        reconcileState: reconcileState ?? 'merged_external',
        reconcileDetail: item.detail,
      });
    } else {
      this.tracker.updateWorktree(run.runId, {
        ...run.worktree,
        status: 'discarded',
        discardedAt: now,
        reconciledAt: now,
        ...(reconcileState ? { reconcileState } : {}),
        reconcileDetail: item.detail,
      });
    }
  }

  async inspectWorktrees(): Promise<WorktreeStorageSnapshot> {
    const autoCleanDays = this.readAutoCleanDays();
    const baseDir = this.worktreeBaseDir ?? '';
    const snapshot = await scanWorktreeStorage({
      baseDir,
      runs: this.tracker.list(),
      autoCleanDays,
    });
    for (const item of snapshot.items) {
      if (!item.runId) continue;
      const run = this.tracker.get(item.runId, false);
      if (!run?.worktree || run.worktree.status !== 'active' || isLocalAgentRunLive(run.phase)) continue;
      if (run.worktree.agentMerge?.turn === (run.turns ?? 1)) continue;
      const res = await this.reconcileSingleRun(run.runId, { autoClean: false });
      if (res.ok && res.run?.worktree) item.worktreeStatus = res.run.worktree.status;
    }
    return snapshot;
  }

  async reconcileWorktrees(options?: { runId?: string; autoClean?: boolean }, scheduled = false): Promise<
    | { ok: true; reconciled: number; cleaned: string[]; snapshot: WorktreeStorageSnapshot }
    | { ok: false; status: number; error: string }
  > {
    const autoClean = options?.autoClean === true;
    const cleaned: string[] = [];
    let reconciled = 0;

    if (options?.runId) {
      const before = this.tracker.get(options.runId, false);
      const res = await this.reconcileSingleRun(options.runId, { autoClean });
      if (!res.ok) return res;
      if (res.outcome) reconciled = 1;
      if (res.cleaned && before?.worktree) cleaned.push(basename(before.worktree.path));
    } else {
      for (const run of this.tracker.list()) {
        if (!run.worktree || isLocalAgentRunLive(run.phase)) continue;
        if (run.worktree.status !== 'active') continue;
        const wtPath = run.worktree.path;
        const res = await this.reconcileSingleRun(run.runId, { autoClean: autoClean && !(scheduled && retainWorktree(run)), emptyOnly: scheduled });
        if (res.ok) {
          if (res.outcome) reconciled++;
          if (res.cleaned) cleaned.push(basename(wtPath));
        }
      }
    }

    const snapshot = await scanWorktreeStorage({
      baseDir: this.worktreeBaseDir ?? '',
      runs: this.tracker.list(),
      autoCleanDays: this.readAutoCleanDays(),
    });
    return { ok: true, reconciled, cleaned, snapshot };
  }

  async cleanupWorktreesAction(
    options: { mode: 'safe' } | { mode: 'selected'; ids: string[] },
  ): Promise<WorktreeCleanupResult & { status?: number }> {
    // Hold the managed repository locks across the scan, removal and tracker
    // update so a resume cannot open a checkout selected for deletion.
    const repos = new Set(this.tracker.list().flatMap(run => run.worktree ? [run.worktree.repoRoot] : []));
    return this.withWorktreeWrites(repos, () => cleanupWorktrees({
      baseDir: this.worktreeBaseDir ?? '',
      runs: () => this.tracker.list(),
      autoCleanDays: this.readAutoCleanDays(),
      mode: options.mode,
      ...(options.mode === 'selected' ? { ids: options.ids } : {}),
      onItemCleaned: item => this.markCleanedRunInTracker(item),
    }));
  }

  async runScheduledWorktreeMaintenance(now = Date.now()): Promise<{ reconciled: number; cleaned: string[] }> {
    if (this.lifetime.signal.aborted) return { reconciled: 0, cleaned: [] };
    // Retry only completions already admitted for automatic merge.
    for (const [sessionId, batch] of this.autoMerges) {
      if (batch.timer) continue;
      for (const [id, run] of batch.runs) {
        const current = this.tracker.get(id, false);
        if (current?.worktree?.status !== 'active' || current.turns !== run.turns) batch.runs.delete(id);
      }
      if (batch.runs.size && this.access.config().localAgents?.worktreeAutoAgentMerge) {
        if (!this.liveMergeOwner(sessionId)) continue;
        this.autoMerges.delete(sessionId);
        await this.smartMerge(sessionId, [...batch.runs.values()]);
      } else {
        this.autoMerges.delete(sessionId);
      }
    }
    for (const run of this.tracker.list()) {
      const receipt = run.worktree?.agentMerge;
      if (!receipt || !run.sessionId || isLocalAgentRunLive(run.phase)) continue;
      if (!this.liveMergeOwner(run.sessionId)) continue;
      if (run.worktree?.status === 'merged' && receipt.stage === 'syncing_checkout' &&
          receipt.decisionToken && receipt.batchId) {
        const request = { runId: run.runId, sessionId: run.sessionId, turn: receipt.turn, batchId: receipt.batchId,
          decisionToken: receipt.decisionToken, action: 'revert' as const };
        await this.withWorktreeWrite(run.runId, () => decideSmartMerge(this.mergeHost(), request));
      } else if (run.worktree?.status === 'active' && (receipt.stage === 'syncing_checkout' ||
          ((receipt.retryWhenIdle || (receipt.stage === 'merging' && receipt.plannedCommit) || needsPolicyReview(receipt)) &&
           (!receipt.automatic || this.access.config().localAgents?.worktreeAutoAgentMerge)))) {
        await this.smartMerge(run.sessionId, [run], receipt.automatic === true);
      }
    }
    const result = await this.reconcileWorktrees({ autoClean: true }, true);
    if (!result.ok || this.lifetime.signal.aborted) return { reconciled: 0, cleaned: [] };
    const cleaned = [...result.cleaned];
    const autoCleanDays = this.readAutoCleanDays();
    if (this.worktreeBaseDir && autoCleanDays > 0) {
      const cutoffMs = now - autoCleanDays * MS_PER_DAY;
      for (const item of result.snapshot.items) {
        if (this.lifetime.signal.aborted) break;
        if (item.classification !== 'orphan_clean' || !item.safeToAutoClean) continue;
        if (item.updatedAt > cutoffMs) continue;
        try {
          const baseDir = this.worktreeBaseDir;
          await this.withWorktreeWrites([item.repoRoot ?? item.path], () => removeSafeStorageItem(item, baseDir, undefined, () => {
            const days = this.readAutoCleanDays();
            if (!days || this.lifetime.signal.aborted || statSync(item.path).mtimeMs > now - days * MS_PER_DAY ||
                this.tracker.list().some(run => run.worktree?.path === item.path)) throw new Error('orphan_changed');
          }));
          cleaned.push(item.id);
        } catch { /* ignore individual orphan cleanup error during background sweep */ }
      }
    }
    return { reconciled: result.reconciled, cleaned };
  }

  stopMaintenanceTimers(): void {
    if (this.startupReconcileTimer) {
      clearTimeout(this.startupReconcileTimer);
      this.startupReconcileTimer = undefined;
    }
    if (this.periodicReconcileTimer) {
      clearInterval(this.periodicReconcileTimer);
      this.periodicReconcileTimer = undefined;
    }
    for (const timer of this.pendingReconcileTimers.values()) {
      clearImmediate(timer);
    }
    this.pendingReconcileTimers.clear();
    for (const { timer } of this.autoMerges.values()) clearTimeout(timer);
    this.autoMerges.clear();
  }

  // Serialize Host mutations through tracker persistence. Another tab may be
  // merging the same run, or a different worktree of the same base checkout.
  private readonly worktreeWrites = new Map<string, Promise<unknown>>();

  private withWorktreeWrite<T>(runId: string, action: () => Promise<T>): Promise<T> {
    const key = this.tracker.get(runId, false)?.worktree?.repoRoot ?? runId;
    return this.withWorktreeWrites([key], action);
  }

  private async withWorktreeWrites<T>(keys: readonly string[] | Set<string>, action: () => Promise<T>): Promise<T> {
    const previous = Array.from(keys, key => this.worktreeWrites.get(key));
    const next = Promise.allSettled(previous).then(action);
    for (const key of keys) this.worktreeWrites.set(key, next);
    try { return await next; }
    finally {
      for (const key of keys) {
        if (this.worktreeWrites.get(key) === next) this.worktreeWrites.delete(key);
      }
    }
  }

  private cleanupAfterMerge() {
    return !this.lifetime.signal.aborted && this.access.config().localAgents?.worktreeCleanupAfterMerge === true;
  }

  private liveMergeOwner(sessionId: string) {
    const owner = this.ctx.agents?.get?.(SessionId(sessionId));
    return !!owner && owner.session.id === sessionId && this.access.root(owner);
  }

  private readonly autoMerges = new Map<string, { runs: Map<string, LocalAgentRunSnapshot>; timer?: ReturnType<typeof setTimeout> }>();

  private collectSmartMerge(sessionId: string, run?: LocalAgentRunSnapshot) {
    if (this.lifetime.signal.aborted) return;
    const previous = this.autoMerges.get(sessionId);
    if (!previous && !run) return;
    if (previous) clearTimeout(previous.timer);
    const runs = previous?.runs ?? new Map<string, LocalAgentRunSnapshot>();
    if (run) runs.set(run.runId, run);
    const timer = setTimeout(() => {
      if (!this.liveMergeOwner(sessionId) && this.access.config().localAgents?.worktreeAutoAgentMerge) {
        this.autoMerges.set(sessionId, { runs });
        return;
      }
      this.autoMerges.delete(sessionId);
      if (this.lifetime.signal.aborted) return;
      if (!this.access.config().localAgents?.worktreeAutoAgentMerge) {
        for (const id of runs.keys()) this.scheduleRunWorktreeReconcile(id);
        return;
      }
      void this.smartMerge(sessionId, [...runs.values()]).catch(err => this.ctx.logger.warn(String(err)));
    }, 0);
    timer.unref();
    this.autoMerges.set(sessionId, { runs, timer });
  }

  private smartMerge(sessionId: string, completions?: LocalAgentRunSnapshot[], automatic = !!completions) {
    const runs = (completions ?? this.tracker.list(sessionId)).filter(run => {
      const receipt = run.worktree?.agentMerge;
      if (run.worktree?.acknowledgedWithoutProof || (receipt?.turn === (run.turns ?? 1) && receipt?.stage === 'complete' &&
          (receipt.outcome === 'acknowledged' || receipt.outcome === 'ai_covered' || receipt.status === 'merged'))) return false;
      // A skipped item is deferred, not merged. It stays in history but may
      // not silently join subsequent batches for the same unchanged turn.
      const deferred = receipt?.turn === (run.turns ?? 1) && receipt?.outcome === 'skipped' && receipt.stage === 'complete';
      return run.sessionId === sessionId && !isLocalAgentRunLive(run.phase) && run.worktree?.status === 'active' && !deferred;
    });
    const keys = new Set(runs.map(run => run.worktree!.repoRoot));
    keys.add('session:' + sessionId);
    return this.withWorktreeWrites(keys, () => smartMergeBatch(this.mergeHost(automatic, !!completions), sessionId, runs));
  }

  private readonly checkBaselines: BaselineCache = new Map();
  private readonly checkScript: CheckRunner | undefined;

  private mergeHost(automatic = false, background = automatic): MergeHost {
    return {
      background, cleanupAfterMerge: () => this.cleanupAfterMerge(),
      automatic, ctx: this.ctx, tracker: this.tracker, baseDir: this.worktreeBaseDir, signal: this.lifetime.signal,
      isRoot: owner => this.access.root(owner),
      allowed: id => !this.pendingSteers.has(id) && (!automatic || !!this.access.config().localAgents?.worktreeAutoAgentMerge),
      finalChecks: { cache: this.checkBaselines, ...(this.checkScript && { run: this.checkScript }),
        budgetSeconds: this.access.config().localAgents?.worktreeCheckBudgetSeconds ?? defaultCheckBudgetSeconds,
        timeoutSeconds: this.access.config().localAgents?.worktreeCheckTimeoutSeconds ?? defaultScriptSeconds },
      maxRepairs: () => this.access.config().localAgents?.worktreeMergeRepairRounds ?? 2,
      repair: async (run, owner, prompt, receipt) => {
        if (!run.threadId || effectiveLocalAgentWritePolicy(effectiveLocalAgentsConfig(this.access.config().localAgents)) === 'read-only')
          throw new Error('original_session_repair_unavailable');
        const started = await this.startResumedTurn(run.runId, owner, prompt, { requireTaskReport: true },
          { repair: receipt, foreground: this.lifetime.signal });
        if (!started.ok) throw new Error(started.error);
        await started.done;
      },
      assertReviewer: provider => {
        if (!this.coverage) throw new Error('owner_model_unavailable');
        this.coverage.assertReviewer(provider);
      },
      resolver: (run, owner, fragmentOnly) => this.conflictResolver(run, owner, fragmentOnly),
    };
  }

  private conflictResolver(run: LocalAgentRunSnapshot, owner: Agent, fragmentOnly: boolean): ReturnType<MergeHost['resolver']> {
    const { runId, accountId, cliModel, sessionId } = run;
    if (fragmentOnly || run.agent !== 'agy' || !accountId || !cliModel) {
      // No new CLI/shell is launched for this path. The owner model may propose
      // only replacements for pre-authorized conflict fragments in a private copy.
      const target = owner.model.current();
      const canEdit = () => {
        const active = this.tracker.get(runId, false);
        const current = owner.model.current();
        return process.platform === 'linux' && !!target && !!sessionId && !!active && active.agent === run.agent &&
          active.sessionId === sessionId && !isLocalAgentRunLive(active.phase) && owner.session.id === sessionId &&
          this.access.root(owner) && this.ctx.agents.get(SessionId(sessionId)) === owner && !this.lifetime.signal.aborted &&
          current?.model === target.model && current?.provider === target.provider &&
          effectiveLocalAgentWritePolicy(effectiveLocalAgentsConfig(this.access.config().localAgents)) !== 'read-only';
      };
      if (!target || !canEdit()) throw new Error('confined_file_only_resolver_unavailable');
      return { sameTurn: true, allowed: canEdit, execute: async (pinned, authorize) => {
        const validate = () => {
          authorize();
          if (!canEdit() || !this.coverage) throw new Error('resolver_authority_changed');
          this.coverage.assertReviewer(target.provider);
        };
        validate();
        await resolveConflictText({ cwd: pinned.checkout.path, paths: pinned.conflictPaths,
          task: [run.prompt ?? run.description, run.latestDeliveredCorrection].filter(Boolean).join('\n'),
          signal: this.lifetime.signal, authorize: validate,
          propose: (payload, signal) => proposeConflictText(this.ctx, target, payload, signal, validate) });
      } };
    }
    const allowed = () => {
      const cfg = effectiveLocalAgentsConfig(this.access.config().localAgents);
      const live = this.tracker.get(runId, false);
      return live?.agent === 'agy' && live.accountId === accountId && live.cliModel === cliModel && !!sessionId && owner.session.id === sessionId &&
        this.ctx.agents.get(SessionId(sessionId)) === owner && this.access.root(owner) &&
        !this.lifetime.signal.aborted && cfg.agents.agy.enabled && effectiveLocalAgentWritePolicy(cfg) !== 'read-only' &&
        this.adapterRegistry.get('agy').manifest.supportsWorktreeConfinement;
    };
    if (!allowed() || !accountId || !cliModel) throw new Error('confined_file_only_resolver_unavailable');
    this.driver.checkAdmission(owner, runId);
    const execute: ReturnType<MergeHost['resolver']>['execute'] = async (pinned, authorize) => {
      authorize();
      this.driver.checkAdmission(owner, runId);
      if (!allowed()) throw new Error('resolver_authority_changed');
      const cfg = effectiveLocalAgentsConfig(this.access.config().localAgents);
      const prompt = 'Resolve only the marked conflicts in ' + pinned.checkout.path + '. Preserve the original task changes and destination edits. ' +
        'Use file editing only. Leave the result for Host review. Conflict paths: ' + JSON.stringify(pinned.conflictPaths) +
        '\nOriginal task: ' + (run.prompt ?? run.description) + (run.latestDeliveredCorrection ? '\nLatest request: ' + run.latestDeliveredCorrection : '');
      const live = this.tracker.get(runId, false)!;
      const receipt = live.worktree!.agentMerge!;
      const started = this.tracker.prepareResume(runId, prompt, { requireTaskReport: true, resolution: receipt });
      if (!started) throw new Error('decision_stale');
      await this.launchManagedTurn(owner, runId, started.turn, false, async signal => {
        this.tracker.assertRunPersisted(runId);
        if (!allowed()) throw new Error('resolver_authority_changed');
        const result = await this.runTurn(runId, pinned.checkout, { agent: 'agy', parentAgent: owner, accountId, cliModel,
          ...(run.cliEffort && { cliEffort: run.cliEffort }), command: cfg.agents.agy.command ?? '', approvalPolicy: 'file-only',
          agyLiveTerminalPolicy: () => ({ active: allowed(), allowWrite: allowed(), reviewEnabled: false }),
          requireTaskReport: true, prompt, allowWrite: true, cwd: pinned.checkout.path, turnIndex: started.turn,
          timeoutMs: cfg.timeoutSeconds * 1000, signal,
          onEvent: event => {
            if (event.transcript) this.tracker.upsertTranscript(runId, event.transcript);
          },
        });
        if (!allowed()) throw new Error('resolver_authority_changed');
        // The pinned checkout has its own child session. Ordinary follow-ups
        // still resume the original thread in the original checkout.
        const { threadId: _resolverThread, ...payload } = result;
        return { ...payload, runId, status: 'completed', turn: started.turn };
      }, this.lifetime.signal);
    };
    return { allowed, execute };
  }

  private async preflightWorktreeForRun(runId: string, options?: WorktreeMergeOptions) {
    const run = this.tracker.get(runId, false);
    if (!run) return { ok: false as const, status: 404, error: 'Run not found' };
    if (!run.worktree) return { ok: false as const, status: 400, error: 'Run does not use an isolated worktree' };
    return { ok: true as const, preflight: await preflightLocalAgentWorktreeMerge(runId, run.worktree, options) };
  }

  private async prepareConflictForRun(runId: string) {
    const run = this.tracker.get(runId, false);
    if (!run) return { ok: false as const, status: 404, error: 'Run not found' };
    if (!run.worktree) return { ok: false as const, status: 400, error: 'Run does not use an isolated worktree' };
    if (isLocalAgentRunLive(run.phase) || run.worktree.status !== 'active')
      return { ok: false as const, status: 409, error: 'Conflict preparation requires a settled run with an active worktree.' };
    const { updatedWorktree, ...result } = await prepareLocalAgentWorktreeConflictResolution(runId, run.worktree);
    if (updatedWorktree) this.tracker.updateWorktree(runId, updatedWorktree);
    const at = Date.now();
    this.tracker.upsertTranscript(runId, { id: `worktree-prepared-${at}`, kind: 'status', at, title: result.message });
    return { ...result, run: this.tracker.get(runId)! };
  }

  private async mergeWorktreeForRun(
    runId: string,
    options: WorktreeMergeOptions | undefined,
    via: 'ui' | 'agent',
  ) {
    const run = this.tracker.get(runId, false);
    if (!run) return { ok: false as const, status: 404, error: 'Run not found' };
    if (run.worktree?.status === 'merged') return { ok: false as const, status: 409, code: 'already_merged', alreadyMerged: true, run, error: 'Worktree is already merged' };
    if (isLocalAgentRunLive(run.phase)) return { ok: false as const, status: 409, error: 'Wait for the active run to finish before merging' };
    if (!run.worktree) return { ok: false as const, status: 400, error: 'Run does not use an isolated worktree' };
    if (run.worktree.status !== 'active') return { ok: false as const, status: 409, error: `Worktree is already ${run.worktree.status}` };
    try {
      const result = await mergeLocalAgentWorktree(runId, run.worktree, options);
      if (!result.ok) {
        return {
          ok: false as const,
          status: result.conflict ? 409 : 500,
          ...(result.conflict ? { conflict: true } : {}),
          ...(result.conflicts ? { conflicts: result.conflicts } : {}),
          error: result.message,
        };
      }
      const now = Date.now();
      const updatedWorktree: LocalAgentWorktreeInfo = {
        ...run.worktree,
        status: 'merged',
        mergedAt: now,
        mergedVia: via,
        reconciledAt: now,
        reconcileState: undefined,
        reconcileDetail: undefined,
        ...(result.commit ? { mergeCommit: result.commit } : {}),
        ...(result.sourceCommit ? { mergedSourceCommit: result.sourceCommit } : {}),
        ...(result.strategy ? { mergeStrategy: result.strategy } : {}),
      };
      delete updatedWorktree.reconcileState;
      delete updatedWorktree.reconcileDetail;
      const updated = this.tracker.updateWorktree(runId, updatedWorktree);
      this.tracker.upsertTranscript(runId, {
        id: `worktree-merged-${now}`,
        kind: 'status',
        at: now,
        title: result.message,
        ...(result.commit ? { detail: `commit: ${result.commit}` } : {}),
        tone: 'success',
      });
      if (this.cleanupAfterMerge() && result.commit && this.worktreeBaseDir) {
        try {
          this.tracker.assertRunPersisted(runId);
          await removeIntegratedWorktree(updatedWorktree, this.worktreeBaseDir, () => {
            if (!this.cleanupAfterMerge()) throw new Error('cleanup_disabled');
          });
        } catch { result.message += ' Worktree retained.'; }
      }
      return { ok: true as const, result, ...(updated ? { run: updated } : {}) };
    } catch (err) {
      return { ok: false as const, status: 500, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async discardWorktreeForRun(runId: string) {
    const run = this.tracker.get(runId, false);
    if (!run) return { ok: false as const, status: 404, error: 'Run not found' };
    if (isLocalAgentRunLive(run.phase)) return { ok: false as const, status: 409, error: 'Stop the active run before discarding its worktree' };
    if (!run.worktree) return { ok: false as const, status: 400, error: 'Run does not use an isolated worktree' };
    if (run.worktree.status !== 'active') return { ok: false as const, status: 409, error: `Worktree is already ${run.worktree.status}` };
    try {
      await discardLocalAgentWorktree(run.worktree);
      const now = Date.now();
      const updated = this.tracker.updateWorktree(runId, {
        ...run.worktree,
        status: 'discarded',
        reconcileState: undefined,
        reconcileDetail: undefined,
        discardedAt: now,
        reconciledAt: now,
      });
      this.tracker.upsertTranscript(runId, {
        id: `worktree-discarded-${now}`,
        kind: 'status',
        at: now,
        title: `Discarded worktree branch ${run.worktree.branch}`,
        tone: 'warning',
      });
      return { ok: true as const, ...(updated ? { run: updated } : {}) };
    } catch (err) {
      return { ok: false as const, status: 500, error: err instanceof Error ? err.message : String(err) };
    }
  }

  activeAgents(): LocalAgentId[] {
    let config: RoutingConfig;
    try { config = this.access.config(); } catch { return []; }
    const localCfg = effectiveLocalAgentsConfig(config.localAgents);
    const active = new Set<LocalAgentId>(this.discovery.detectActiveAgents(localCfg));
    for (const rule of Object.values(config.scenarioRoutes ?? {})) {
      for (const endpoint of [rule?.primary, rule?.fallback]) {
        if (endpoint?.channel === 'local' && localAgentEnabled(localCfg, endpoint.agent)) {
          active.add(endpoint.agent);
        }
      }
    }
    return [...active];
  }

  localConfig(): LocalAgentsConfig {
    return effectiveLocalAgentsConfig(this.access.config().localAgents);
  }

  forget(agent: Agent): void {
    this.driver.release(agent);
    this.registry.set(agent, []);
  }

  refresh(agent: Agent): void {
    if (!this.access.root(agent)) {
      this.registry.set(agent, []);
      return;
    }
    const active = this.activeAgents();
    const tools = active.length > 0 ? [LOCAL_AGENT_DELEGATE_TOOL, LOCAL_AGENT_STATUS_TOOL] : [];
    if (tools.length || this.tracker.list(String(agent.id)).length) {
      tools.push(LOCAL_AGENT_RESULT_TOOL, LOCAL_AGENT_CANCEL_TOOL, LOCAL_AGENT_WORKTREE_TOOL);
    }
    this.registry.set(agent, tools);
  }

  install(): void {
    this.stopMaintenanceTimers();
    this.startupReconcileTimer = setTimeout(() => {
      this.startupReconcileTimer = undefined;
      void this.runScheduledWorktreeMaintenance().catch(() => {});
    }, STARTUP_WORKTREE_RECONCILE_DELAY_MS);
    this.startupReconcileTimer.unref();
    this.periodicReconcileTimer = setInterval(() => {
      void this.runScheduledWorktreeMaintenance().catch(() => {});
    }, PERIODIC_WORKTREE_RECONCILE_INTERVAL_MS);
    this.periodicReconcileTimer.unref();

    this.ctx.effect(() => async () => {
      this.stopMaintenanceTimers();
      this.lifetime.abort();
      this.discovery.invalidate();
      await this.driver.dispose();
      await Promise.allSettled(this.worktreeWrites.values());
      await Promise.all([...this.uiRootHandles].map(handle => handle.dispose()));
      this.uiRootHandles.clear();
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
      if (!agent || !this.access.root(agent)) throw new PreparationRefused('A live root assistant is required');
      if (!Number.isSafeInteger(turn) || turn < 1) throw new PreparationRefused('Expected a positive turn number');
      const run = this.tracker.get(id, false);
      if (!run || run.sessionId !== String(agent.id)) throw new PreparationRefused('Local agent run not found in this session');
      return run;
    };
    this.registry.register(defineTool({
      name: LOCAL_AGENT_RESULT_TOOL,
      description: 'Read one retained local agent turn or its current status. Reading does not consume it.',
      parameters: { ...turnKey, offset: { type: 'integer', description: 'Pass nextOffset from the previous page for a long answer.' } },
      output: jsonOutput, isConcurrencySafe: () => true,
      execute: async ({ run_id, turn, offset }, exec) => {
        const run = ownedTurn(exec.agent, run_id, turn);
        const result = this.tracker.turnResult(run_id, turn);
        if (result) return resultPage(result, offset ?? 0);
        if (run.turns === turn && isLocalAgentRunLive(run.phase)) return { runId: run_id, turn, status: run.phase, ...(run.evidence ? { evidence: run.evidence } : {}) };
        throw new PreparationRefused('No retained result for that turn (unknown, legacy, or expired)');
      },
    }));
    this.registry.register(defineTool({
      name: LOCAL_AGENT_CANCEL_TOOL,
      description: 'Stop a specific local agent turn in this session without affecting a later follow-up.',
      parameters: turnKey, output: jsonOutput, isConcurrencySafe: () => true,
      execute: async ({ run_id, turn }, exec) => {
        const run = ownedTurn(exec.agent, run_id, turn);
        if (run.turns !== turn) throw new PreparationRefused('Not the current turn; no turn was stopped');
        return { runId: run_id, turn, status: this.tracker.cancel(run_id, 'Stopped by the owning agent', turn) };
      },
    }));
    this.registry.register(defineTool({
      name: LOCAL_AGENT_WORKTREE_TOOL,
      description: 'Merge, mark externally merged, discard, or reconcile a settled local agent run\'s isolated Git worktree.',
      parameters: {
        run_id: { type: 'string', required: true, description: 'Local run ID from the delegation receipt.' },
        action: { type: 'string', required: true, enum: ['merge', 'mark_merged', 'discard', 'reconcile'], description: 'Worktree lifecycle action.' },
        strategy: { type: 'string', enum: ['merge', 'squash'], description: 'Optional strategy for action "merge".' },
        commit_message: { type: 'string', description: 'Optional commit message for action "merge".' },
      },
      output: jsonOutput,
      execute: async ({ run_id, action, strategy, commit_message }, exec) => {
        if (!exec.agent || !this.access.root(exec.agent)) {
          throw new PreparationRefused('A live root assistant is required');
        }
        const runId = typeof run_id === 'string' ? run_id.trim() : '';
        if (!runId) throw new PreparationRefused('Expected a non-empty run_id');
        const run = this.tracker.get(runId, false);
        if (!run || run.sessionId !== String(exec.agent.id)) {
          throw new PreparationRefused('Local agent run not found in this session');
        }
        if (isLocalAgentRunLive(run.phase)) {
          throw new PreparationRefused('Wait for the active local agent run to finish before managing its worktree');
        }
        if (!run.worktree) {
          throw new PreparationRefused('Local agent run does not use an isolated worktree');
        }
        const toJsonResult = (payload: Record<string, unknown>) => JSON.parse(JSON.stringify(payload));
        if (action === 'merge') {
          const mergeStrategy = strategy === 'squash' ? 'squash' : strategy === 'merge' ? 'merge' : undefined;
          const mergeOpts: WorktreeMergeOptions | undefined = (mergeStrategy || commit_message !== undefined)
            ? { ...(mergeStrategy ? { strategy: mergeStrategy } : {}), ...(commit_message !== undefined ? { commitMessage: commit_message } : {}) }
            : undefined;
          const res = await this.withWorktreeWrite(runId, () => this.mergeWorktreeForRun(runId, mergeOpts, 'agent'));
          if (!res.ok) {
            return toJsonResult({ ok: false, runId, action, ...('conflict' in res && res.conflict ? { conflict: true } : {}), ...('conflicts' in res && res.conflicts ? { conflicts: res.conflicts } : {}), error: res.error });
          }
          return toJsonResult({ ok: true, runId, action, result: res.result, ...(res.run?.worktree ? { worktree: res.run.worktree } : {}) });
        }
        if (action === 'mark_merged') {
          return this.withWorktreeWrite(runId, async () => {
            const fresh = this.tracker.get(runId, false);
            if (!exec.agent || !fresh?.worktree || fresh.sessionId !== String(exec.agent.id) || !this.access.root(exec.agent) ||
                fresh.turns !== run.turns || isLocalAgentRunLive(fresh.phase)) throw new PreparationRefused('Run changed');
            if (fresh.worktree.status === 'merged') return toJsonResult({ ok: true, runId, action, alreadyMerged: true, ...((fresh.worktree.acknowledgedWithoutProof || fresh.worktree.agentMerge?.outcome === 'ai_covered') && { verified: false }), worktree: fresh.worktree });
            if (fresh.worktree.status !== 'active') throw new PreparationRefused('Worktree is closed');
            const outcome = await reconcileLocalAgentWorktree(fresh.worktree);
            if (outcome.state !== 'merged_external' || !outcome.branchMerged) {
              // The explicit mark closes a task record, not a Git operation. A
              // revised patch on main can be accepted without deleting its source.
              const live = this.tracker.get(runId, false);
              if (!live?.worktree || live.sessionId !== fresh.sessionId || live.turns !== fresh.turns || isLocalAgentRunLive(live.phase) ||
                  live.worktree.status !== 'active' || live.worktree.directoryIdentity !== fresh.worktree.directoryIdentity ||
                  !this.access.root(exec.agent)) throw new PreparationRefused('Run changed');
              const now = Date.now();
              const marked = this.tracker.updateWorktree(runId, { ...live.worktree, status: 'merged', mergedAt: now,
                mergedVia: 'agent', acknowledgedWithoutProof: true, reconciledAt: now, reconcileState: outcome.state,
                ...(outcome.detail ? { reconcileDetail: outcome.detail } : {}) });
              this.tracker.assertRunPersisted(runId);
              return toJsonResult({ ok: true, runId, action, verified: false, cleaned: false, reconcile: outcome, worktree: marked?.worktree });
            }
            const applied = await this.applyReconcileOutcome(runId, fresh.worktree, fresh.turns, outcome, { autoClean: this.cleanupAfterMerge(), confirmedExternal: true });
            return toJsonResult({ ok: true, runId, action, verified: true, cleaned: applied.cleaned, worktree: applied.run?.worktree });
          });
        }
        if (action === 'discard') {
          const res = await this.withWorktreeWrite(runId, () => this.discardWorktreeForRun(runId));
          if (!res.ok) return toJsonResult({ ok: false, runId, action, error: res.error });
          return toJsonResult({ ok: true, runId, action, ...(res.run?.worktree ? { worktree: res.run.worktree } : {}) });
        }
        if (action === 'reconcile') {
          const res = await this.reconcileSingleRun(runId, { autoClean: true });
          if (!res.ok) return toJsonResult({ ok: false, runId, action, error: res.error });
          return toJsonResult({
            ok: true,
            runId,
            action,
            cleaned: res.cleaned,
            ...(res.outcome ? { reconcile: res.outcome } : {}),
            ...(res.run?.worktree ? { worktree: res.run.worktree } : {}),
          });
        }
        throw new PreparationRefused(`Unsupported worktree action "${String(action)}"`);
      },
    }));

    this.registry.register(defineTool({
      name: LOCAL_AGENT_STATUS_TOOL,
      description: 'Inspect local CLI agents: readiness, live available models, channel priority (dsh-first or local-first), write policy, and model exception rules.',
      parameters: {
        refresh: { type: 'boolean', description: 'Set true to bypass cache and re-probe local CLI binaries and models.' },
      },
      output: jsonOutput,
      isConcurrencySafe: () => true,
      presentCall: presentLocalAgentStatusCall,
      presentResult: presentLocalAgentStatusResult,
      execute: async (args, exec) => {
        const agent = exec.agent;
        if (!agent || !this.access.root(agent)) {
          throw new PreparationRefused('Local agent status requires the live root assistant');
        }
        const routing = this.access.config();
        const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
        const signal = AbortSignal.any([exec.signal, this.lifetime.signal]);
        const agents = await this.discovery.probeAll(localCfg, {
          forceRefresh: args.refresh === true,
          signal,
        });
        const writePolicy = effectiveLocalAgentWritePolicy(localCfg);
        return JSON.parse(JSON.stringify({
          priority: localCfg.priority,
          writePolicy,
          allowWrite: writePolicy === 'workspace-write',
          timeoutSeconds: localCfg.timeoutSeconds,
          effortProfile: routing.effortProfile ?? {preset:'balanced'},
          exceptions: localCfg.exceptions,
          agents: agents.map(s => ({
            id: s.id,
            label: s.label,
            enabled: s.enabled,
            available: s.available,
            version: s.version ?? null,
            signedIn: s.signedIn ?? null,
            defaultServiceTier: s.defaultServiceTier ?? null,
            fastMode: localCfg.agents[s.id]?.fastMode ?? null,
            manifest: s.manifest ?? this.adapterRegistry.get(s.id).manifest,
            ...(s.accounts ? { accounts: s.accounts.map(a => ({ ...a,
              quotaState: s.manifest?.quotaGranularity === 'none' ? 'unknown' : a.quotaState ?? a.quota?.status ?? 'unknown' })) } : {}),
            quotaState: s.manifest?.quotaGranularity === 'none' ? 'unknown' : s.quota?.status ?? 'unknown',
            quota: s.manifest?.quotaGranularity === 'none' ? null : s.quota ?? null,
            ...(s.coInstallConflict ? { coInstallConflict: s.coInstallConflict } : {}),
            error: s.error ?? null,
            models: s.models.map(m => ({
              id: m.id,
              label: m.label,
              efforts: m.efforts,
              defaultEffort: m.defaultEffort ?? null,
              ...(m.serviceTiers ? { serviceTiers: m.serviceTiers } : {}),
              ...(m.quotaGroup ? { quotaGroup: m.quotaGroup } : {}),
            })),
          })),
        }));
      },
    }));

    const delegateTool = () => defineTool({
      name: LOCAL_AGENT_DELEGATE_TOOL,
      description: 'Delegate a self-contained task to a local CLI agent, or continue an existing local agent session via resume_run_id. Automatically selects the best model and effort from live CLI catalogs using scenario primary/fallback rules and task difficulty. Runs in the background by default (returning runId and turn immediately with automatic completion and stall notices), and supports worktree: true for isolated Git branch edits with UI diff/merge.',
      parameters: {
        category: { type: 'string', required: true, description: 'Active task category ID (e.g. code-review, debugging, scout, deep, frontend-engineering).' },
        prompt: { type: 'string', required: true, description: 'Self-contained goal, scope, constraints, and acceptance criteria (or follow-up prompt when resume_run_id is provided).' },
        description: { type: 'string', required: true, description: 'Short user-facing task title displayed in the UI (up to 200 characters). Write it in the user\'s conversation language (e.g., concise Simplified Chinese when conversing in Chinese), plain and readable.' },
        workload: { type: 'string', enum: [...workloads], description: 'Workload kind for model ranking (defaults to repository-code).' },
        difficulty: { type: 'string', enum: ['light','standard','heavy'], description: 'Task difficulty for automatic effort.' },
        depth: { type: 'string', enum: ['routine', 'complex'], description: 'Reasoning complexity (defaults to routine).' },
        focus: { type: 'string', enum: [...focuses], description: 'Optional specific focus for model selection.' },
        constraints: { type: 'object', additionalProperties: false,
          description: 'Required execution capabilities. A write mode must match the effective turn policy.',
          properties: {
            writeMode: { type: 'string', enum: ['read-only', 'worktree', 'workspace-write'] },
            requiresWorktree: { type: 'boolean' }, requiresResume: { type: 'boolean' }, requiresStrictReadOnly: { type: 'boolean' },
            ...operationParameters,
            requiresImage: { type: 'boolean' }, requiresMcpBridge: { type: 'boolean' },
          },
        },
        approval_policy: { type: 'string', enum: [...DELEGATED_APPROVAL_POLICIES], description: 'AGY tool approval policy. Resume inherits the previous policy unless overridden.' },
        account_id: { type: 'string', description: 'Pin an exact advertised account.' },
        accountId: { type: 'string', description: 'Pin an exact advertised account for this turn.' },
        agent: { type: 'string', enum: this.adapterRegistry.ids(), description: 'Optional explicit local agent. Omit to auto-select. Use OpenCode only when explicitly named by the user or a saved scenario.' },
        model: { type: 'string', description: 'Optional one-time model override explicitly requested by the user.' },
        effort: { type: 'string', description: 'Optional one-time reasoning effort override explicitly requested by the user.' },
        fast: { type: 'boolean', description: 'Optional one-time Codex Fast Mode override (true enables priority 2x speed tier when supported by the model; false forces standard speed).' },
        cwd: { type: 'string', description: 'Optional working directory; defaults to the current session working directory.' },
        read_paths: { type: 'array', items: { type: 'string' }, description: 'Optional extra read-only file or directory paths outside the workspace (e.g. reference rubrics or temp artifacts) that this turn may inspect. Never grants write access and always blocks sensitive/credential paths.' },
        image_paths: { type: 'array', items: { type: 'string' }, description: 'Optional local PNG/JPEG/WebP/GIF file paths to attach directly as multimodal images for this turn (up to 5 images). Prefer this over mentioning external screenshot paths in prompt text.' },
        worktree: { type: 'boolean', description: 'Set true to run inside an isolated Git worktree branch (enables safe workspace edits with UI diff/merge/discard without touching the main working tree).' },
        require_task_report: { type: 'boolean', description: 'Require a turn-bound task report for a deliverable. Enabled automatically for writable AGY turns.' },
        resume_run_id: { type: 'string', description: 'Optional existing runId to continue in the same CLI thread/conversation instead of starting a new session.' },
        run_in_background: { type: 'boolean', description: 'Defaults to true (returns runId and turn immediately; completion and stall notices are delivered to this session). Pass false only to wait synchronously for a short task (auto-detaches to background after 90s).' },
      },
      output: jsonOutput,
      isConcurrencySafe: () => true,
      presentCall: presentLocalAgentDelegateCall,
      presentResult: presentLocalAgentDelegateResult,
      execute: async (args, exec) => {
        const caller = exec.agent;
        if (!caller || !this.access.root(caller)) {
          throw new PreparationRefused('Local agent delegation requires the live root assistant');
        }
        exec.signal.throwIfAborted();
        this.lifetime.signal.throwIfAborted();

        const routing = this.access.config();
        const registry = resolveActiveRegistry(routing);
        const localCfg = effectiveLocalAgentsConfig(routing.localAgents);

        const categoryId = typeof args.category === 'string' ? args.category.trim() : '';
        const prompt = typeof args.prompt === 'string' ? args.prompt : '';
        const description = typeof args.description === 'string' ? args.description : '';
        validateDelegateArgs({ category: categoryId, prompt, description });

        const cat = registry.byId.get(categoryId);
        if (!cat) {
          const activeIds = registry.entries.map(e => e.id).join(', ');
          throw new PreparationRefused(`Inactive or unknown task category "${categoryId}". Active categories: ${activeIds}.`);
        }

        if (args.agent !== undefined && (!isLocalAgentId(args.agent) || !this.adapterRegistry.ids().includes(args.agent))) {
          throw new PreparationRefused(`Unknown local agent "${String(args.agent)}". Expected: ${this.adapterRegistry.ids().join(', ')}.`);
        }
        if (args.accountId !== undefined && args.account_id !== undefined && args.accountId !== args.account_id)
          throw new PreparationRefused('Conflicting account IDs.');
        const accountId = args.accountId ?? args.account_id;
        const requestedApproval = args.approval_policy;
        if (requestedApproval !== undefined && !isDelegatedApprovalPolicy(requestedApproval))
          throw new PreparationRefused('Invalid delegated approval policy.');
        const approvalPolicy: DelegatedApprovalPolicy = requestedApproval ?? (localCfg.agyPermissionReview ? 'review' : 'auto');
        if (accountId !== undefined && (typeof accountId !== 'string' || !accountId.trim())) {
          throw new PreparationRefused('Expected a non-empty accountId.');
        }
        if (requestedApproval && args.agent && args.agent !== 'agy')
          throw new PreparationRefused('approval_policy requires the AGY executor.');
        const requestedAgent = (args.agent ?? (requestedApproval ? 'agy' : undefined)) as LocalAgentId | undefined;
        const requestedModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined;
        const requestedEffort = typeof args.effort === 'string' && args.effort.trim() ? args.effort.trim() : undefined;
        const explicitFast = typeof args.fast === 'boolean' ? args.fast : undefined;
        const resumeRunId = typeof args.resume_run_id === 'string' && args.resume_run_id.trim()
          ? args.resume_run_id.trim()
          : undefined;
        const runInBackground = args.run_in_background !== false;
        const rawReadPaths = args.read_paths;
        const rawImagePaths = args.image_paths;

        const callId = exec.callId ? String(exec.callId) : randomUUID();
        const admitted = this.tracker.admittedCall(String(caller.id), callId);
        if (admitted) {
          const prior = this.tracker.turnResult(admitted.runId, admitted.turn);
          if (prior && !runInBackground) {
            if (prior.status !== 'completed') throw new Error(JSON.stringify(prior));
            return resultPage(prior, 0);
          }
          const current = this.tracker.get(admitted.runId, false);
          const status = prior?.status ?? (current?.turns === admitted.turn && isLocalAgentRunLive(current.phase)
            ? current.phase : 'result_unavailable');
          return { ...admitted, status, replayed: true,
            ...(prior?.receipt ? { receipt: prior.receipt } : {}), readWith: { tool: LOCAL_AGENT_RESULT_TOOL, run_id: admitted.runId, turn: admitted.turn } };
        }

        // Fast path: continue an existing local agent session via resume_run_id.
        if (resumeRunId) {
          const existing = this.tracker.get(resumeRunId, false);
          if (!existing || existing.sessionId !== String(caller.id)) {
            throw new PreparationRefused(`Cannot resume local agent run "${resumeRunId}": run not found.`);
          }
          if (accountId !== undefined && accountId !== existing.accountId)
            throw new PreparationRefused('Cannot switch account on an in-place resume; use handoff instead');
          if (requestedAgent && requestedAgent !== existing.agent) {
            throw new PreparationRefused('Resume must use the original agent and account.');
          }
          if (existing.agent === 'opencode' && (args.worktree || args.cwd !== undefined && resolve(resolveWorkingDirectory(this.ctx, caller), args.cwd) !== existing.cwd))
            throw new PreparationRefused('OpenCode resume requires the original read-only workspace.');
          const resumeBaseCwd = existing.cwd ?? resolveWorkingDirectory(this.ctx, caller);
          const resumeReadPaths = parseExplicitReadPaths(rawReadPaths, resumeBaseCwd);
          const resumeImages = loadImagePathsAsAttachments(rawImagePaths, resumeBaseCwd);
          const evidence: LocalAgentRunEvidence = {
            approvalPolicy: requestedApproval ?? existing.evidence?.approvalPolicy ?? approvalPolicy,
            writeBoundary: existing.worktree ? 'worktree' : existing.readOnly ? 'read-only' : 'workspace-write',
            ...(existing.accountId ? { accountId: existing.accountId } : {}), ...(existing.threadId ? { threadId: existing.threadId } : {}),
          };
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
          const started = await this.startResumedTurn(resumeRunId, caller, prompt, resumeOpts, {
            callId, notify: runInBackground, ...(runInBackground ? {} : { foreground: exec.signal }), evidence,
          });
          if (!started.ok) throw new PreparationRefused(`Cannot resume local agent run "${resumeRunId}": ${started.error}`);
          const { turn: resumeTurn, snapshot, done } = started;
          const bgReceipt = (detached = false) => JSON.parse(JSON.stringify({
            status: 'background', ...(detached ? { detached: true } : {}), resumed: true, turn: resumeTurn, runId: resumeRunId, evidence,
            category: existing.category, description, readOnly: existing.readOnly,
            ...(snapshot.worktree ? { worktree: snapshot.worktree } : {}),
            ...(existing.accountId ? { accountId: existing.accountId } : {}),
            ...(existing.routeSummary ? { routeSummary: existing.routeSummary } : {}),
            ...(existing.agent ? { agent: existing.agent, agentLabel: formatLocalAgentLabel(existing.agent, existing.agentLabel) } : {}),
          }));
          if (!runInBackground) return await this.driver.waitOrDetach(resumeRunId, done, () => bgReceipt(true));
          return bgReceipt();
        }

        const freshBaseCwd = resolve(resolveWorkingDirectory(this.ctx, caller), typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '.');
        const freshReadPaths = parseExplicitReadPaths(rawReadPaths, freshBaseCwd);
        const freshImages = loadImagePathsAsAttachments(rawImagePaths, freshBaseCwd);

        return this.startPreparedTurn({
          ...(args.require_task_report ? { requireTaskReport: true } : {}),
          ...args, category: cat.id, prompt, description,
          ...(freshReadPaths.length ? { readPaths: freshReadPaths } : {}),
          ...(freshImages.length ? { images: freshImages } : {}),
          ...(requestedAgent ? { agent: requestedAgent } : {}),
          ...(requestedApproval ? { approvalPolicy: requestedApproval } : {}),
          ...(accountId ? { accountId } : {}),
        }, caller, callId, runInBackground, exec.signal);
      },
    });
    let removeDelegate = this.registry.register(delegateTool());
    this.ctx.effect(() => this.adapterRegistry.onRegister(() => {
      removeDelegate();
      removeDelegate = this.registry.register(delegateTool());
      for (const agent of this.ctx.agents?.list?.() ?? []) this.refresh(agent);
    }), 'octopus.adapterRegistrations');

    this.ctx.tools.include(this.registry);
  }
}
