import type { DelegatedContextSummary } from './delegation-context.ts';
export type { DelegatedContextSummary } from './delegation-context.ts';
import { sha256 } from './sha256.ts';
import type { LocalAgentRunTelemetry } from './local-agent-telemetry.ts';
export type { LocalAgentTokens, LocalAgentTurnTelemetry, LocalAgentRunTelemetry } from './local-agent-telemetry.ts';
import type { RouteDecision } from './route-decision.ts';
import type { RoleMemoryMode } from './role-profiles.ts';
import type { MemoryCandidate } from './memory-candidates.ts';
import type { TurnInputRequirements, WorkspaceRequirement, WorkspaceRequirements } from './local-task-capabilities.ts';
import type { LocalPendingQuestion, LocalTaskReport, LocalTurnReceipt } from './local-turn-receipt.ts';
export type { LocalPendingQuestion, LocalTurnReceipt, LocalTaskReport } from './local-turn-receipt.ts';
import type { AdapterEvidenceMap, DelegatedApprovalPolicy, LocalAgentRunEvidence, RouteDecisionExplanation } from './agent-adapter.ts';
import type { NativeStorage, LocalAgentId, LocalAgentSelectionMode, LocalAgentWritePolicy } from './local-agents.ts';
export type { RouteDecision } from './route-decision.ts';
export type { LocalAgentRunEvidence } from './agent-adapter.ts';

/** Owner-only read/stream/control routes for live and recent local agent runs. */
export const LOCAL_AGENT_RUNS_PATH = 'api/octopus/runs';
export const LOCAL_AGENT_STREAM_PATH = 'api/octopus/runs/stream';
export const LOCAL_AGENT_IMAGE_PATH = 'api/octopus/runs/image';
export const LOCAL_AGENT_CANCEL_PATH = 'api/octopus/runs/cancel';
export const LOCAL_AGENT_DELETE_PATH = 'api/octopus/runs/delete';
export const LOCAL_AGENT_RESUME_PATH = 'api/octopus/runs/resume';
export const LOCAL_AGENT_DIFF_PATH = 'api/octopus/runs/diff';
export const LOCAL_AGENT_DISCARD_PATH = 'api/octopus/runs/discard';
export const LOCAL_AGENT_QUEUE_PATH = 'api/octopus/runs/queue';
export const LOCAL_AGENT_HANDOFF_PATH = 'api/octopus/runs/handoff';

export const LOCAL_AGENT_START_PATH = LOCAL_AGENT_RUNS_PATH + '/start';
export const LOCAL_AGENT_PREVIEW_PATH = 'api/octopus/routing/preview';
export const LOCAL_AGENT_WORKTREES_PATH = 'api/octopus/worktrees';
export const LOCAL_AGENT_WORKTREES_SMART_CLEANUP_PATH = 'api/octopus/worktrees/smart-cleanup';
export const LOCAL_AGENT_WORKTREES_CLEANUP_PATH = 'api/octopus/worktrees/cleanup';
export const LOCAL_AGENT_WORKTREES_RECONCILE_PATH = 'api/octopus/worktrees/reconcile';
export interface LocalAgentPreviewRequest extends WorkspaceRequirements, TurnInputRequirements {
  sessionId?: string;
  cwd?: string;
  category?: string;
  /** Explicit role profile override. Scenario binding remains the default. */
  profileId?: string;
  agent?: string;
  accountId?: string;
  model?: string;
  effort?: string;
  worktree?: boolean;
  writeMode?: LocalAgentWritePolicy;
  approvalPolicy?: DelegatedApprovalPolicy;
  workload?: string;
  requiresWorktree?: boolean;
  difficulty?: 'light' | 'standard' | 'heavy';
  depth?: 'routine' | 'complex';
  focus?: string;
  requiresStrictReadOnly?: boolean;
  requiresResume?: boolean;
  requiresImage?: boolean;
  requiresMcpBridge?: boolean;
  refresh?: boolean;
}

export interface LocalAgentImageAttachment {
  id?: string;
  name?: string;
  mimeType: string;
  dataBase64?: string;
  /** Server-owned execution path; never populated by upload validation. */
  localPath?: string;
  width?: number;
  height?: number;
}

export const MAX_LOCAL_AGENT_IMAGES = 5;
export const MAX_LOCAL_AGENT_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

/** Validate untrusted image payloads before storing or sending them. */
export function validateLocalAgentImages(value: unknown): LocalAgentImageAttachment[] {
  if (!Array.isArray(value) || value.length > MAX_LOCAL_AGENT_IMAGES) throw new Error('invalid_image_count');
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('invalid_image');
    const image = entry as Record<string, unknown>;
    if (typeof image.mimeType !== 'string' || !IMAGE_TYPES.has(image.mimeType)) throw new Error('invalid_image_type');
    const data = image.dataBase64;
    if (typeof data !== 'string' || !data.length || data.length % 4 !== 0 || data.length > Math.ceil(MAX_LOCAL_AGENT_IMAGE_BYTES / 3) * 4) throw new Error('invalid_image_data');
    const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
    for (let i = 0; i < data.length - padding; i++) {
      const c = data.charCodeAt(i);
      if (!((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47)) throw new Error('invalid_image_data');
    }
    const bytes = data.length / 4 * 3 - padding;
    if (bytes > MAX_LOCAL_AGENT_IMAGE_BYTES) throw new Error('image_too_large');
    const result: LocalAgentImageAttachment = { mimeType: image.mimeType, dataBase64: data };
    for (const key of ['id', 'name'] as const) if (typeof image[key] === 'string') result[key] = image[key].slice(0, 255);
    for (const key of ['width', 'height'] as const) if (typeof image[key] === 'number' && Number.isSafeInteger(image[key]) && image[key] > 0 && image[key] <= 100000) result[key] = image[key];
    return result;
  });
}

export function dataUrlForImage(image: LocalAgentImageAttachment): string {
  if (!image.dataBase64) throw new Error('image_data_unavailable');
  return `data:${image.mimeType};base64,${image.dataBase64}`;
}

export function validateLocalAgentImageRef(value: unknown): LocalAgentImageAttachment | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const image = value as Record<string, unknown>;
  if (typeof image.id !== 'string' || !/^[a-f0-9]{32}$/.test(image.id) || typeof image.mimeType !== 'string' || !IMAGE_TYPES.has(image.mimeType)) return undefined;
  const result: LocalAgentImageAttachment = { id: image.id, mimeType: image.mimeType };
  if (typeof image.name === 'string' && image.name.length <= 255) result.name = image.name;
  for (const key of ['width', 'height'] as const) if (typeof image[key] === 'number' && Number.isSafeInteger(image[key]) && image[key] > 0 && image[key] <= 100000) result[key] = image[key];
  return result;
}

export interface LocalAgentStartRequest extends LocalAgentPreviewRequest {
  requireTaskReport?: boolean;
  prompt: string;
  images?: LocalAgentImageAttachment[];
  readPaths?: string[];
  description?: string;
  sourceRunId?: string;
}

export interface LocalAgentPreviewSelection {
  sharedHostTools?: string[];
  profileId?: string;
  profileRevision?: number;
  memoryMode?: RoleMemoryMode;
  workspaceOperations?: readonly WorkspaceRequirement[];
  agent: string;
  agentLabel: string;
  accountId?: string;
  model: string;
  effort?: string;
  cliModel: string;
  cliEffort?: string;
  selectionMode: LocalAgentSelectionMode;
  writeBoundary: LocalAgentWritePolicy;
  approvalPolicy: DelegatedApprovalPolicy;
  explanation: RouteDecisionExplanation;
}

export type LocalAgentRunPhase =
  | 'selecting'
  | 'reviewing'
  | 'running'
  | 'completed'
  | 'failed'
  | 'killed';

export type LocalAgentRunEventKind = 'meta' | 'phase' | 'thinking' | 'tool' | 'message' | 'error';

export interface LocalAgentRunEvent {
  seq: number;
  at: number;
  kind: LocalAgentRunEventKind;
  summary: string;
  detail?: string;
}

export type LocalAgentWorktreeMergeStrategy = 'merge' | 'squash';

export type WorktreeReconcileState = 'pending_changes' | 'empty' | 'merged_external' | 'diverged' | 'missing';

export type WorktreeStorageClassification =
  | 'live'
  | 'pending_changes'
  | 'empty'
  | 'merged_external'
  | 'diverged'
  | 'orphan_clean'
  | 'orphan_dirty'
  | 'missing';

export type DiscardPin = { turn: number; token: string };
export type CleanupSelection = { id: string; token: string };
export type WorktreeCleanupRequest =
  | { mode: 'safe' }
  | { mode: 'selected' | 'release'; selections: CleanupSelection[] }
  | { mode: 'branch'; id: string; token: string; confirmRef?: string | undefined };

export type BranchState = 'merged' | 'unclaimed' | 'unmerged' | 'changed' | 'checked_out' | 'locked'
  | 'protected' | 'unknown' | 'shared' | 'registration_missing';

export interface ResidualBranch {
  id: string;
  repoRoot: string;
  branch: string;
  head: string;
  target?: string;
  targetHead?: string;
  checkout?: string;
  runId?: string;
  state: BranchState;
  token?: string;
  needsClaim?: boolean;
  comparison?: { files: number; added: number; removed: number };
}

export interface WorktreeStorageItem {
  cold?: boolean;
  protectedReason?: string;
  releaseToken?: string;
  targetOid?: string;
  headOid?: string;
  cleanupToken?: string;
  directoryIdentity?: string;
  id: string;
  dirName: string;
  path: string;
  branch?: string;
  baseBranch?: string;
  repoRoot?: string;
  repoName?: string;
  runId?: string;
  runDescription?: string;
  runPhase?: LocalAgentRunPhase;
  runTurn?: number;
  sessionId?: string;
  worktreeStatus?: LocalAgentWorktreeInfo['status'];
  classification: WorktreeStorageClassification;
  safeToAutoClean: boolean;
  hasChanges: boolean;
  changedFilesCount?: number;
  additions?: number;
  deletions?: number;
  sizeBytes: number;
  updatedAt: number;
  detail?: string;
}

export type WorktreeOwnerSelection = Pick<WorktreeStorageItem,
  'path' | 'branch' | 'repoRoot' | 'directoryIdentity' | 'runId' | 'runPhase' | 'runTurn' | 'sessionId' |
  'worktreeStatus' | 'classification'>;

// Recheck the scan's ownership against the current tracker, including a
// replacement at the same path after handoff or a previously orphaned checkout.
export function currentStorageOwner(item: WorktreeOwnerSelection, runs: readonly LocalAgentRunSnapshot[]) {
  if (!item.directoryIdentity || item.classification === 'live' || item.classification === 'missing') return false;
  if (runs.some(r => isLocalAgentRunLive(r.phase) && (r.cwd === item.path ||
      (!!item.runId && (r.inspectsRunId === item.runId || r.verification?.sources.includes(item.runId)))))) return false;
  const owners = runs.filter(r => r.worktree?.path === item.path && r.worktree.status !== 'handed_off');
  if (!item.runId) return !owners.length && !runs.some(r => r.worktree?.path === item.path);
  const run = owners[0], tree = run?.worktree;
  if (owners.length !== 1 || !run || !tree || run.sessionArchived || isLocalAgentRunLive(run.phase) ||
      run.queuedPrompts?.length || tree.handedOffToRunId || tree.directoryRemovedAt ||
      tree.acknowledgedWithoutProof || tree.agentMerge?.outcome === 'ai_covered' || tree.agentMerge?.revertedBy ||
      tree.agentMerge?.cleanup === 'partial' || pendingPublication(tree) || hasCheckoutBackups(tree)) return false;
  return run.runId === item.runId && run.sessionId === item.sessionId && !!run.turns && run.turns === item.runTurn &&
    run.phase === item.runPhase && tree.status === item.worktreeStatus && tree.directoryIdentity === item.directoryIdentity &&
    tree.repoRoot === item.repoRoot && tree.branch === item.branch;
}

export interface WorktreeStorageSnapshot {
  branches?: ResidualBranch[];
  unavailableRepos?: string[];
  incomplete?: boolean;
  baseDir: string;
  totalCount: number;
  totalBytes: number;
  safeCleanCount: number;
  safeCleanBytes: number;
  pendingCount: number;
  orphanCount: number;
  liveCount: number;
  autoCleanDays: number;
  items: WorktreeStorageItem[];
  scannedAt: number;
}

export interface SmartCleanupVerdict {
  id: string;
  verdict: 'delete' | 'confirm' | 'keep';
  reason: string;
}

export type WorktreeCleanupResult =
  | {
    ok: true;
    cleaned: string[];
    deletedBranch?: string;
    skipped: Array<{ id: string; reason: string }>;
    freedBytes: number;
    snapshot: WorktreeStorageSnapshot;
  }
  | { ok: false; error: string };

export interface LocalAgentWorktreeSetupSummary {
  copied: string[];
  linked: string[];
  setupRan?: boolean;
  warnings?: string[];
}

export type TestLocation = { path: string; line: number; changedBy?: string };
export type MergeAttempt = {
  id: string;
  memberCount: number;
  startedAt: number;
  phase: 'queued' | 'preflight' | 'typecheck' | 'build' | 'test' | 'sync';
  phaseAt: number;
  baseline?: boolean;
  finishedAt?: number;
};

export type FinalCheck = {
  failureCount?: number;
  locations?: TestLocation[];
  script: string;
  durationMs: number;
  status: 'passed' | 'regression' | 'unverified';
  reason: 'success' | 'baseline_passed' | 'new_failures' | 'existing_failure' | 'inconclusive' |
    'missing_baseline_script' | 'definition_changed' | 'sandbox_unavailable' | 'timeout' | 'budget_exhausted' | 'baseline_unavailable';
  output: string;
  baselineOutput?: string;
  baselineDurationMs?: number;
  newFailures?: string[];
};

export type CheckoutEntry = { blob: string; mode: '100644' | '100755' | '120000' } | null;
export type CheckoutSyncFile = {
  path: string;
  before: CheckoutEntry;
  index: CheckoutEntry;
  after: CheckoutEntry;
  target: CheckoutEntry;
  result: 'updated' | 'contained' | 'merged';
};
export type CheckoutSync = {
  targetBranch?: string;
  head: string;
  commit: string;
  checkout: string | null;
  identity: string;
  files: CheckoutSyncFile[];
};

export type MergeProgress = {
  files?: Pick<CheckoutSyncFile, 'path' | 'result'>[];
  checks?: FinalCheck[];
  /** Checks describe one inspected candidate, never a later repair or target. */
  attemptId?: string;
  checkedSnapshot?: string;
  checkedTurn?: number;
  modelText?: string;
  at: number;
  round?: number;
  step: 'queued' | 'review' | 'repair' | 'passed' | 'sync' | 'committed' | 'covered' | 'exception' | 'waiting' | 'reverted';
  reason: string;
  detail?: string;
};

export type WorktreeAgentMerge = {
  manual?: import('./manual-merge.ts').ManualProof;
  previousReview?: WorktreeAgentMerge;
  rootReview?: true;
  attempt?: MergeAttempt;
  stageAt?: number;
  progress?: MergeProgress[];
  policyVersion?: number;
  firstWaitAt?: number;
  targetAttempt?: number;
  targetSource?: 'default' | 'explicit';
  checkoutSync?: CheckoutSync;
  revertSync?: CheckoutSync;
  plannedCommit?: string;
  plannedRevert?: string;
  backupsRestored?: boolean;
  revertedBy?: string;
  repairRounds?: number;
  retryWhenIdle?: boolean;
  automatic?: boolean;
  reviewGaps?: string[];
  status: 'processing' | 'merged' | 'needs_attention';
  turn: number;
  stage?: 'checking' | 'reviewing' | 'merging' | 'syncing_checkout' | 'awaiting_decision' | 'resolving' | 'complete';
  outcome?: 'already_integrated' | 'newly_merged' | 'conflict' | 'diverged' | 'skipped' | 'acknowledged' | 'ai_covered' | 'blocked';
  actor?: 'host' | 'reviewer' | 'user' | 'root';
  /** AI coverage closes the task record without Git integration proof. */
  verified?: boolean;
  inspectedTargetCommit?: string;
  attemptedSnapshot?: string;
  suggestedAction?: string;
  coverageEvidence?: Array<{ path: string; hunk: number; workerLine: string; targetLine: number; targetText: string }>;
  targetBranch?: string;
  paths?: string[];
  decisionToken?: string;
  batchId?: string;
  batchStartedAt?: number;
  reason?: string;
  commit?: string;
  snapshot?: string;
  evidence?: string;
  reviewer?: string;
  cleanup?: 'removed' | 'retained' | 'partial';
  cleanupReason?: string;
  recoveryError?: string;
};

/** Admission batches can be regrouped. Only a single attempt owns a check result. */
export function currentMergeProgress(receipt: Pick<WorktreeAgentMerge, 'progress' | 'attempt' | 'turn' | 'snapshot' | 'stage'>) {
  return receipt.progress?.filter(event => {
    if (event.checks && receipt.stage === 'reviewing') return false;
    if (event.checkedTurn !== undefined && event.checkedTurn !== receipt.turn) return false;
    if (event.checkedSnapshot && receipt.snapshot && event.checkedSnapshot !== receipt.snapshot) return false;
    if (event.attemptId || (receipt.attempt && event.checks)) return event.attemptId === receipt.attempt?.id;
    return !event.checkedSnapshot || (event.checkedSnapshot === receipt.snapshot && event.checkedTurn === receipt.turn);
  });
}

export function isMergeOid(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

export function syncInProgress(receipt: Pick<WorktreeAgentMerge, 'stage' | 'attempt'>) {
  return receipt.stage === 'syncing_checkout' && receipt.attempt?.phase === 'sync' && receipt.attempt.finishedAt === undefined;
}

export function safeCheckoutPath(path: string) {
  return typeof path === 'string' && path.length <= 256 && !/[\\:\p{C}\u2028\u2029\uFFFD]/u.test(path) &&
    path.split('/').every(part => part && part.trim() === part && !['.', '..', '.git'].includes(part.toLowerCase()));
}

export function safeMergeReason(reason?: string) {
  if (typeof reason !== 'string' || !reason) return;
  if (reason.startsWith('checkout_conflict:')) return 'checkout_conflict';
  if (/^(Source conflicts:|Only generated outputs conflict)/.test(reason)) return 'conflict';
  return ['review_interrupted', 'publication_unconfirmed', 'waiting_for_root', 'waiting_for_authorization', 'root_reviewing', 'integration_queued', 'checking_candidate',
    'syncing_checkout', 'checkout_sync_pending', 'integration_interrupted', 'target_changed', 'checkout_changed',
    'snapshot_changed', 'checkout_conflict', 'conflict', 'diverged', 'auto_merge_disabled', 'target_write_denied',
    'git_operation_in_progress', 'git_lock_busy', 'unsupported_index', 'partial_staging', 'invalid_project_manifest',
    'repository_checks_required', 'target_required', 'owner_unavailable', 'decision_stale', 'run_ineligible',
    'final_checks_failed', 'check_definition_changed', 'diff_check_failed', 'integration_verified', 'verified_external',
    'recovered_commit', 'target_covers_task', 'user_skipped', 'repair_failed', 'repair_cancelled', 'repair_interrupted',
    'resuming_agent', 'repair_returned'].includes(reason) ? reason : 'integration_failed';
}

export function safeTestPath(path: string) {
  return typeof path === 'string' && path.length <= 144 && !path.includes('..') &&
    !path.split('/').includes('node_modules') &&
    /^(?:[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:test|spec)\.[cm]?[jt]sx?$/.test(path);
}

/** Re-project even restored checks. Never forward log text, test names or extra fields. */
export function safeChecks(checks: FinalCheck[]) {
  const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;
  return checks.filter(c => c && ['typecheck', 'build', 'test'].includes(c.script) &&
    ['passed', 'regression', 'unverified'].includes(c.status) &&
    ['success', 'baseline_passed', 'new_failures', 'existing_failure', 'inconclusive', 'missing_baseline_script',
      'definition_changed', 'sandbox_unavailable', 'timeout', 'budget_exhausted', 'baseline_unavailable'].includes(c.reason))
    .slice(0, 3).map(({ script, status, reason, durationMs, baselineDurationMs, failureCount, locations }) => ({
      script, status, reason, durationMs: valid(durationMs) ? durationMs : 0,
      ...(baselineDurationMs !== undefined && valid(baselineDurationMs) && { baselineDurationMs }),
      ...(script === 'test' && failureCount && valid(failureCount) && failureCount <= 1024 && { failureCount }),
      ...(script === 'test' && status !== 'passed' && Array.isArray(locations) && { locations: locations.slice(0, 3)
        .filter(loc => loc && safeTestPath(loc.path) && valid(loc.line) && loc.line > 0 && loc.line <= 1_000_000)
        .map(({ path, line, changedBy }) => ({ path, line, ...(typeof changedBy === 'string' && /^lar-[a-f0-9]{12}$/.test(changedBy) && { changedBy }) })) }),
    }));
}

// Only short, literal local branch names. Git's actual refs are the final allowlist.
export function isLocalMergeBranch(name: string) {
  return typeof name === 'string' && !!name && name !== 'HEAD' && name !== '@' && !name.startsWith('-') &&
    !name.startsWith('refs/') && !name.startsWith('octopus/') && !name.includes('..') && !name.includes('@{') &&
    !name.endsWith('.') && !/[\x00-\x20\x7f~^:?*\[\\\uFFFD\u202a-\u202e\u2066-\u2069]/u.test(name) &&
    name.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'));
}

export interface LocalAgentWorktreeInfo {
  agentMerge?: WorktreeAgentMerge;
  /** Explicit owner acknowledgement, never proof that a checkout is safe to delete. */
  acknowledgedWithoutProof?: boolean;
  directoryIdentity?: string;
  path: string;
  branch: string;
  baseBranch: string;
  baseCommit: string;
  baselineCommit?: string;
  preparedConflictPaths?: string[];
  syncedDirtyFiles?: number;
  omittedDirtyFiles?: number;
  repoRoot: string;
  status: 'active' | 'merged' | 'discarded' | 'handed_off';
  mergedAt?: number;
  mergedVia?: 'ui' | 'external' | 'agent' | undefined;
  discardedAt?: number;
  /** Selected storage cleanup removed the directory, while preserving the task's merge status. */
  directoryRemovedAt?: number;
  handedOffToRunId?: string;
  mergeCommit?: string;
  mergedSourceCommit?: string;
  mergeStrategy?: LocalAgentWorktreeMergeStrategy;
  reconciledAt?: number | undefined;
  reconcileState?: WorktreeReconcileState | undefined;
  reconcileDetail?: string | undefined;
  setup?: LocalAgentWorktreeSetupSummary;
}

/** Older owner acknowledgements closed the worktree but left a live exception on its turn. */
export function finalWorktreeReceipt(tree: LocalAgentWorktreeInfo): LocalAgentWorktreeInfo {
  const prior = tree.agentMerge;
  if (!tree.acknowledgedWithoutProof || !prior || (prior.stage === 'complete' && prior.status === 'merged' &&
      (prior.outcome === 'acknowledged' || prior.outcome === 'ai_covered') && prior.verified === false)) return tree;
  const { decisionToken, ...history } = prior;
  const attempts = Array.isArray(prior.progress) ? prior.progress : [];
  if (prior.stage === 'awaiting_decision' && prior.reason &&
      !attempts.some(event => event?.reason === prior.reason || event?.detail === prior.reason)) {
    history.progress = [...attempts, { at: tree.mergedAt ?? prior.batchStartedAt ?? 0, step: 'exception', reason: prior.reason }];
  }
  return { ...tree, agentMerge: { ...history, stage: 'complete', status: 'merged', verified: false, cleanup: 'retained',
    outcome: prior.outcome === 'ai_covered' ? 'ai_covered' : 'acknowledged',
    reason: prior.outcome === 'ai_covered' ? 'target_covers_task' : 'acknowledged_without_proof' } };
}

export interface LocalAgentQueuedPrompt {
  id: string;
  prompt: string;
  images?: LocalAgentImageAttachment[];
  createdAt: number;
  model?: string;
  effort?: string;
  /** True when queued via a parent agent tool call so completion notifies the owning session. */
  notify?: boolean;
}

export interface LocalAgentDiffFile {
  oldPath?: string;
  binary?: boolean;
  generated?: boolean;
  sizeBytes?: number;
  path: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'untracked';
  additions: number;
  deletions: number;
}

export interface LocalAgentFileDiffResponse extends Omit<LocalAgentDiffFile, 'generated'> {
  runId: string;
  diff: string;
  binary: boolean;
  truncated: boolean;
  tooLarge?: boolean;
  missing?: boolean;
}

export interface LocalAgentDiffResponse {
  mode?: 'summary' | 'full';
  runId: string;
  worktree: LocalAgentWorktreeInfo;
  files: LocalAgentDiffFile[];
  diff: string;
  truncated: boolean;
  hasChanges: boolean;
}

export type LocalAgentStepCategory = 'command' | 'search' | 'read' | 'edit' | 'tool';

export type LocalAgentTranscriptItem =
  | {
    id: string;
    kind: 'user';
    at: number;
    text: string;
    images?: LocalAgentImageAttachment[];
    turn?: number;
  }
  | {
    id: string;
    kind: 'status';
    code?: LocalTurnReceipt['code'];
    at: number;
    title: string;
    detail?: string;
    tone?: 'neutral' | 'info' | 'success' | 'warning' | 'error';
  }
  | {
    id: string;
    kind: 'thinking';
    startedAt: number;
    updatedAt: number;
    title?: string;
    text: string;
    streaming?: boolean;
    durationMs?: number;
  }
  | {
    id: string;
    kind: 'tool';
    category?: LocalAgentStepCategory;
    startedAt: number;
    updatedAt: number;
    toolName: string;
    title: string;
    summary?: string;
    command?: string;
    input?: string;
    output?: string;
    exitCode?: number;
    durationMs?: number;
    status: 'running' | 'completed' | 'failed';
  }
  | {
    id: string;
    kind: 'message';
    startedAt: number;
    updatedAt: number;
    text: string;
    streaming?: boolean;
    durationMs?: number;
    turn?: number;
    truncated?: boolean;
    totalChars?: number;
  };

export interface LocalAgentStreamEvent {
  /** Public adapter metadata for this turn, stored under the executing agent's ID. */
  adapterEvidence?: AdapterEvidenceMap[string];
  openCodeGrant?: LocalAgentRunEvidence['openCodeGrant'];
  promptAccepted?: true;
  changedFiles?: string[];
  kind: LocalAgentRunEventKind;
  /** Set only for an observed AGY native execute tool call. No arguments are recorded here. */
  agyTerminalRequested?: true;
  /** Agent version from this ACP connection's initialize response, not a cached probe. */
  agyCliVersion?: string;
  summary: string;
  detail?: string;
  threadId?: string;
  usage?: Record<string, unknown>;
  /** When true, updates token usage metadata only without appending to events or clearing activeTool. */
  usageOnly?: true;
  /** Optional rich transcript block (created or updated in place by `id`). */
  transcript?: LocalAgentTranscriptItem;
}

export interface LocalAgentRunReviewInfo {
  status: string;
  reviewer?: string;
  decision?: unknown;
  candidates?: number;
  reason?: string;
}

export interface LocalAgentPolicySnapshot {
  readonly writeBoundary: LocalAgentWritePolicy;
  readonly approvalPolicy: DelegatedApprovalPolicy;
  readonly cwd: string;
  readonly additionalReadRoots: readonly string[];
  readonly systemInstructionsHash: string;
}

export interface LocalAgentRunSnapshot {
  telemetry?: LocalAgentRunTelemetry;
  latestDeliveredCorrection?: string; // Detail only, retained beyond transcript eviction.
  appliedPolicy?: LocalAgentPolicySnapshot;
  receipt?: LocalTurnReceipt;
  taskReport?: LocalTaskReport;
  memoryCandidates?: MemoryCandidate[];
  pendingQuestion?: LocalPendingQuestion;
  requireTaskReport?: boolean;
  evidence?: LocalAgentRunEvidence;
  runId: string;
  callId?: string;
  turnCallId?: string;
  jobId?: string;
  sessionId?: string;
  background: boolean;
  category: string;
  profileId?: string;
  profileRevision?: number;
  memoryMode?: RoleMemoryMode;
  /** Mnemon read-only tools exposed to this dispatch, when a bridge was opened. */
  memoryToolNames?: string[];
  description: string;
  sessionTitle?: string;
  sessionArchived?: boolean;
  nativeStorage?: NativeStorage;
  prompt?: string;
  delegatedContext?: DelegatedContextSummary;
  agent?: LocalAgentId;
  agentLabel?: string;
  accountId?: string;
  /** Original dispatch, preserved across resumes. Missing means unknown, including legacy runs. */
  routeDecision?: RouteDecision;
  routeSummary?: string;
  model?: string;
  effort?: string | null;
  cliModel?: string;
  cliEffort?: string;
  selectionMode?: string;
  readOnly: boolean;
  readPaths?: string[];
  cwd?: string;
  /** Physical identity of a direct workspace. Managed checkouts carry their own identity. */
  cwdIdentity?: string;
  worktree?: LocalAgentWorktreeInfo;
  phase: LocalAgentRunPhase;
  phaseDetail?: string;
  review?: LocalAgentRunReviewInfo;
  startedAt: number;
  updatedAt: number;
  finishedAt?: number;
  durationMs?: number;
  turns?: number;
  threadId?: string;
  usage?: Record<string, unknown>;
  error?: string;
  responsePreview?: string;
  response?: string;
  responseTruncated?: boolean;
  responseTotalChars?: number;
  events: LocalAgentRunEvent[];
  transcript?: LocalAgentTranscriptItem[];
  queuedPrompts?: LocalAgentQueuedPrompt[];
  queuePaused?: boolean;
  /** Session-local delivery label, shared by the original runs and their successors. */
  deliveryGroup?: string;
  verification?: { group: string; targetRef: string; head: string; tree: string; sources: string[]; sourceTurns?: number[]; repoId?: string; candidateCommit?: string };
  notifyCoordinator?: boolean;
  /** Latest terminal result awaiting a coordinator response. Independent of UI reads and review. */
  resultPendingTurn?: number;
  inspectsRunId?: string;
  /** A successor could have edited the tree after this run's last receipt. */
  returnedFromRunId?: string;
  handoffFromRunId?: string;
  continuationMode?: 'new_thread' | 'forked_thread' | 'resumed_thread' | 'restarted_with_history';
  fastApplied?: boolean;
  canCancel: boolean;
  cancelRequested?: boolean;
  canResume?: boolean;
  resumeBlocked?: 'owner_unavailable' | 'owner_archived' | 'owner_deleted' | 'owner_mismatch' | 'legacy_unverified' | 'owner_stopped';
}

/** Authoritative on-demand response payload for `GET /api/octopus/runs?runId=...&turn=N&include=result`. */
export interface LocalAgentTurnResultResponse {
  runId: string;
  turn: number;
  status: 'completed' | 'failed' | 'killed';
  response?: string;
  error?: string;
  totalChars: number;
  totalBytes: number;
  telemetry?: import('./local-agent-telemetry.ts').LocalAgentTurnTelemetry;
  archived: boolean;
}

export function isLocalAgentRunLive(phase: LocalAgentRunPhase): boolean {
  return phase === 'selecting' || phase === 'reviewing' || phase === 'running';
}

/** Display scope only. Server operations still validate the live session binding. */
export function visibleInSession(run: LocalAgentRunSnapshot | undefined, id: string): boolean {
  return run?.sessionId === id && (run.resumeBlocked === undefined ||
    run.resumeBlocked === 'owner_archived' || run.resumeBlocked === 'owner_stopped');
}

export function compareLocalAgentRuns(a: LocalAgentRunSnapshot, b: LocalAgentRunSnapshot): number {
  const live = isLocalAgentRunLive(a.phase), otherLive = isLocalAgentRunLive(b.phase);
  if (live !== otherLive) return live ? -1 : 1;
  const diff = live ? b.startedAt - a.startedAt : (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt);
  return diff || a.runId.localeCompare(b.runId);
}

export function isLocalAgentRunInWorkingSet(run: LocalAgentRunSnapshot): boolean {
  return !run.sessionArchived && hasOutstandingLocalAgentWork(run);
}

/** An archive is a visibility choice, not evidence that the task was resolved. */
export function hasOutstandingLocalAgentWork(run: LocalAgentRunSnapshot): boolean {
  if (isLocalAgentRunLive(run.phase) || run.queuedPrompts?.length) return true;
  const tree = run.worktree;
  if (tree) {
    if (tree.status === 'active' || pendingPublication(tree)) return true;
    // Automatic cleanup of an empty checkout says nothing about the answer.
    if (!isEmptyCleanedWorktree(tree)) return false;
  }
  if (run.pendingQuestion) return true;
  if (run.phase !== 'killed' && run.resultPendingTurn === (run.turns ?? 1)) return true;
  if (tree) return false;
  // A failed delivery member may never have acquired its checkout. Direct
  // workspace edits also still need review after the coordinator has replied.
  if (run.deliveryGroup && !run.verification && run.phase !== 'completed') return true;
  if (run.readOnly) return false;
  return !!(run.evidence?.changedFiles?.length || run.evidence?.changedFilesTruncated) ||
    (run.phase === 'completed' && (run.receipt?.acceptance === 'pending_review' || run.receipt?.acceptance === 'incomplete'));
}

/** The workbench's bulk clear only acts on closed, non-archived tasks. */
export function canClearSettledRun(run: LocalAgentRunSnapshot): boolean {
  return !run.sessionArchived && !hasOutstandingLocalAgentWork(run);
}

export function isEmptyCleanedWorktree(worktree: LocalAgentWorktreeInfo): boolean {
  return worktree.status === 'discarded' && worktree.reconcileState === 'empty';
}

export function hasPublicationJournal(tree: LocalAgentWorktreeInfo) {
  const r = tree.agentMerge;
  return !!r && !!(r.checkoutSync || r.revertSync || r.plannedCommit || r.plannedRevert || r.revertedBy ||
    r.backupsRestored || r.manual || r.commit);
}

export function hasCheckoutBackups(tree: LocalAgentWorktreeInfo) {
  const r = tree.agentMerge;
  return !!r && !r.manual && !r.backupsRestored && Array.isArray(r.checkoutSync?.files) &&
    r.checkoutSync.files.some(f => f?.result === 'merged' && f.before);
}

export function pendingPublication(tree: LocalAgentWorktreeInfo) {
  const r = tree.agentMerge;
  if (r && !r.revertedBy && (r.plannedRevert || r.revertSync)) return true;
  if (tree.status === 'active' && (tree.acknowledgedWithoutProof || tree.mergeCommit ||
      tree.mergedVia || tree.agentMerge?.status === 'merged')) return true;
  return hasPublicationJournal(tree) && (tree.status === 'active' || tree.agentMerge?.stage !== 'complete');
}

export function isWorktreeClosedForResume(worktree: LocalAgentWorktreeInfo): boolean {
  if (pendingPublication(worktree)) return true;
  return worktree.status !== 'active' && !isEmptyCleanedWorktree(worktree);
}

export function canResumeLocalAgentRun(snapshot: Pick<LocalAgentRunSnapshot, 'phase' | 'threadId' | 'agent' | 'worktree'>): boolean {
  if (isLocalAgentRunLive(snapshot.phase)) return false;
  if (!snapshot.agent) return false;
  if (snapshot.worktree && isWorktreeClosedForResume(snapshot.worktree)) return false;
  return true;
}

/** Slice a string without splitting a UTF-16 surrogate pair at the boundary. */
export function safeSlice(value: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (value.length <= maxChars) return value;
  const code = value.charCodeAt(maxChars - 1);
  // High surrogate (0xD800–0xDBFF) at the cut boundary would become an orphan.
  const end = code >= 0xd800 && code <= 0xdbff ? maxChars - 1 : maxChars;
  return value.slice(0, Math.max(0, end));
}

export function truncateRunText(value: string, maxChars: number): string {
  const normalized = value.replace(/\r\n/g, '\n').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${safeSlice(normalized, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function runTokenCount(usage?: Record<string, unknown>): number | undefined {
  if (!usage) return undefined;
  const num = (...keys: string[]): number | undefined => {
    for (const key of keys) {
      const raw = usage[key];
      if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw;
    }
    return undefined;
  };
  const total = num('totalTokens', 'total_tokens');
  if (total !== undefined) return total;
  const input = num('input_tokens', 'inputTokens');
  const output = num('output_tokens', 'outputTokens');
  const cachedRead = num('cached_read_tokens', 'cachedReadTokens');
  const cachedWrite = num('cached_write_tokens', 'cachedWriteTokens');
  const thought = num('thought_tokens', 'thoughtTokens');
  // Canonical ACP output already includes thoughts. Preserve the historical
  // fallback for older mixed-format records without an aggregate output.
  const extraThought = num('outputTokens') === undefined ? thought : undefined;
  const detailed = [input, output, cachedRead, cachedWrite, extraThought].filter((v): v is number => v !== undefined);
  return detailed.length > 0 ? detailed.reduce((acc, v) => acc + v, 0) : undefined;
}

export function summarizeRunTokens(usage?: Record<string, unknown>): string | undefined {
  const sum = runTokenCount(usage);
  if (sum === undefined || sum <= 0) return undefined;
  if (sum >= 1_000_000) return `${(sum / 1_000_000).toFixed(1)}M tok`;
  if (sum >= 1_000) return `${(sum / 1_000).toFixed(1)}k tok`;
  return `${sum} tok`;
}

export function formatRunDuration(ms: number): string {
  const safe = Math.max(0, Math.floor(ms));
  if (safe < 1_000) return `${safe}ms`;
  const totalSec = Math.floor(safe / 1_000);
  if (totalSec < 60) return `${(safe / 1_000).toFixed(safe < 10_000 ? 1 : 0)}s`;
  const minutes = Math.floor(totalSec / 60);
  const seconds = totalSec % 60;
  return `${minutes}m ${seconds}s`;
}

/** Detail stream delta=2. Sequence starts at zero on each new snapshot.
 * Merge base, remove unset keys, drop prefixes, upsert by id/seq, then append text. */
export interface LocalAgentDetailPatch {
  seq: number;
  base: Partial<Omit<LocalAgentRunSnapshot, 'transcript' | 'events'>>;
  unset?: string[];
  transcriptDrop?: number;
  transcriptUpserts?: LocalAgentTranscriptItem[];
  textDeltas?: { id: string; offset: number; text: string; updatedAt: number }[];
  eventsDrop?: number;
  eventsUpserts?: LocalAgentRunEvent[];
}

function hashPolicyText(text: string | undefined): string {
  const normalized = text?.trim() ?? '';
  if (!normalized) return '';
  return sha256(normalized).slice(0, 32);
}

function normalizeReadRoots(roots?: readonly string[]): string[] {
  if (!roots?.length) return [];
  return [...new Set(roots.map(r => r.trim()).filter(Boolean))].sort();
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function createLocalAgentPolicySnapshot(input: {
  writeBoundary: LocalAgentWritePolicy;
  approvalPolicy: DelegatedApprovalPolicy;
  cwd: string;
  additionalReadRoots?: readonly string[] | undefined;
  systemInstructions?: string | undefined;
}): LocalAgentPolicySnapshot {
  return {
    writeBoundary: input.writeBoundary,
    approvalPolicy: input.approvalPolicy,
    cwd: input.cwd,
    additionalReadRoots: normalizeReadRoots(input.additionalReadRoots),
    systemInstructionsHash: hashPolicyText(input.systemInstructions),
  };
}

function describeWriteBoundary(boundary: LocalAgentWritePolicy): string {
  switch (boundary) {
    case 'worktree':
      return 'Execution policy: ISOLATED GIT WORKTREE. You are working inside a dedicated Git worktree branch; you may safely edit files and run checks here. Do not push to remotes or modify files outside this worktree directory.';
    case 'workspace-write':
      return 'Execution policy: WORKSPACE-WRITE. You may modify files and run checks inside the workspace directory.';
    case 'read-only':
      return 'Execution policy: READ-ONLY. Do not modify, create, or delete workspace files or run mutating commands; inspect and report findings only.';
  }
}

/**
 * Compute a concise, deterministic execution policy update notice for a resumed Codex thread.
 * Returns `undefined` when effective boundary, read paths, approval, cwd, and developer/bridge
 * instructions are unchanged since the prior turn.
 */
export function buildCodexResumePolicyNotice(
  previous: LocalAgentPolicySnapshot | undefined,
  current: LocalAgentPolicySnapshot,
  currentSystemInstructions: string | undefined,
  fallbackLegacy?: {
    writeBoundary?: LocalAgentWritePolicy | undefined;
    approvalPolicy?: DelegatedApprovalPolicy | undefined;
    cwd?: string | undefined;
    readPaths?: readonly string[] | undefined;
  },
): string | undefined {
  const prevBoundary = previous?.writeBoundary ?? fallbackLegacy?.writeBoundary;
  const prevApproval = previous?.approvalPolicy ?? fallbackLegacy?.approvalPolicy;
  const prevCwd = previous?.cwd ?? fallbackLegacy?.cwd;
  const prevRoots = previous
    ? normalizeReadRoots(previous.additionalReadRoots)
    : normalizeReadRoots(fallbackLegacy?.readPaths);
  const currRoots = normalizeReadRoots(current.additionalReadRoots);

  const lines: string[] = [];
  if (prevBoundary !== undefined && prevBoundary !== current.writeBoundary) {
    lines.push(describeWriteBoundary(current.writeBoundary));
  }
  if (prevApproval !== undefined && prevApproval !== current.approvalPolicy) {
    lines.push(`Approval policy updated to: ${current.approvalPolicy}.`);
  }
  if (prevCwd !== undefined && prevCwd !== current.cwd) {
    lines.push(`Working directory updated to: ${current.cwd}.`);
  }
  if (!sameStringList(prevRoots, currRoots)) {
    if (currRoots.length > 0) {
      lines.push(`Additional permitted read-only paths outside the workspace: ${currRoots.join(', ')}.`);
    } else if (prevRoots.length > 0) {
      lines.push('Earlier additional read-only paths outside the workspace are no longer permitted.');
    }
  }
  if (previous !== undefined && previous.systemInstructionsHash !== current.systemInstructionsHash) {
    const trimmed = currentSystemInstructions?.trim();
    if (trimmed) {
      lines.push(trimmed);
    } else {
      lines.push('Earlier DSH capability bridge and developer supplement instructions no longer apply for this turn.');
    }
  }

  return lines.length > 0 ? lines.join('\n\n') : undefined;
}
