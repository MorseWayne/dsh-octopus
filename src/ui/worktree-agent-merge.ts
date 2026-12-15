import {
  currentMergeProgress, isMergeOid, safeCheckoutPath, syncInProgress, safeMergeReason, safeChecks, type MergeAttempt,
  finalWorktreeReceipt,
  isEmptyCleanedWorktree,
  isLocalAgentRunLive,
  type MergeProgress,
  type LocalAgentRunSnapshot,
  type LocalAgentWorktreeInfo,
} from '../core/local-agent-runs.ts';
import type { LocalAgentsConfig } from '../core/local-agents.ts';
import type { Translate } from './settings-copy.ts';

export type WorktreeAgentMergeStatus = 'processing' | 'merged' | 'needs_attention';

export type SmartMergeStage =
  | 'checking'
  | 'reviewing'
  | 'syncing_checkout'
  | 'merging'
  | 'awaiting_decision'
  | 'resolving'
  | 'complete';

export type SmartMergeOutcome =
  | 'already_integrated'
  | 'newly_merged'
  | 'ai_covered'
  | 'conflict'
  | 'diverged'
  | 'skipped'
  | 'acknowledged'
  | 'blocked';

export type SmartMergeDisposition = 'active' | 'exception' | 'completed' | 'deferred' | 'closed' | 'superseded';

export type SmartMergeDecisionAction = 'resolve' | 'acknowledge' | 'skip' | 'revert' | 'restore_backups';

export type SmartMergeSurfaceVariant = 'dock' | 'sidebar';

export type SmartMergeTone = 'info' | 'success' | 'warning' | 'error' | 'neutral';

export interface WorktreeAgentMergeInfo {
  attempt?: MergeAttempt;
  stageAt?: number;
  progress?: MergeProgress[];
  repairRounds?: number;
  status: WorktreeAgentMergeStatus;
  turn?: number;
  batchId?: string;
  batchStartedAt?: number;
  stage?: SmartMergeStage;
  outcome?: SmartMergeOutcome;
  reason?: string;
  commit?: string;
  targetBranch?: string;
  paths?: string[];
  decisionToken?: string;
  cleanup?: 'removed' | 'retained';
  cleanupReason?: string;
  cleaned?: boolean;
  verified?: boolean;
  keptWorktree?: boolean;
  extraChanges?: boolean;
  snapshot?: string;
  evidence?: string;
  reviewer?: string;
  updatedAt?: number;
}

export interface WorktreeMergeSettings {
  worktreeAutoAgentMerge: boolean;
  worktreeCleanupAfterMerge: boolean;
}

export interface WorktreeAgentMergeSummary {
  status: WorktreeAgentMergeStatus;
  outcome?: SmartMergeOutcome;
  tone: 'info' | 'success' | 'warning' | 'neutral';
  badge: string;
  actor?: string;
  detail?: string;
  commit?: string;
  targetBranch?: string;
  retainedWorktree: boolean;
}

export type SharedWorktreeAction = 'merge' | 'discard' | 'reconcile';

export interface SessionSmartMergeItem extends WorktreeAgentMergeInfo {
  runId: string;
  turn: number;
}

export interface SessionSmartMergeSeedItem {
  targetBranch?: string;
  runId: string;
  turn: number;
  title: string;
}

export interface SessionSmartMergeState {
  sessionId: string;
  phase: 'submitting' | 'result' | 'processing' | 'error';
  batchId?: string;
  batchStartedAt?: number;
  previousBatchId?: string;
  previousBatchSignature?: string;
  seedItems?: SessionSmartMergeSeedItem[];
  sawLiveReceipt?: boolean;
  openedByTrigger?: boolean;
  items?: SessionSmartMergeItem[];
  error?: string;
  updatedAt: number;
}

export interface SessionSmartMergeSummary {
  kind: 'merged' | 'mixed' | 'needs_attention' | 'deferred' | 'empty' | 'processing' | 'error';
  tone: SmartMergeTone;
  text: string;
  detail?: string;
  mergedCount: number;
  newlyMergedCount: number;
  alreadyIntegratedCount: number;
  aiCoveredCount: number;
  acknowledgedCount: number;
  skippedCount: number;
  attentionCount: number;
  processingCount: number;
  awaitingDecisionCount: number;
}

export interface SessionSmartMergeCompletionNotice {
  spotCheckCount: number;
  batchKey: string;
  batchId?: string;
  targetBranch?: string;
  totalCount: number;
  completedCount: number;
  gitVerifiedCount: number;
  newlyMergedCount: number;
  alreadyIntegratedCount: number;
  aiCoveredCount: number;
  acknowledgedCount: number;
  skippedCount: number;
  closedCount: number;
  singleCommit?: string;
  createdAt: number;
  expiresAt: number;
}

export interface SessionSmartMergeDecisionNotice {
  tone: 'info' | 'warning' | 'error';
  kind: 'stale' | 'unsupported' | 'error';
  text: string;
  sourceFingerprint: string;
}

export interface SessionSmartMergeDecisionOverlay {
  item: SessionSmartMergeItem;
  replacedToken: string;
  beforeFingerprint: string;
}

export interface SessionSmartMergeUiState {
  dockDisclosure: DockDisclosureState;
  expandedByBatch: Readonly<Record<string, boolean>>;
  historyOpenByVariant: Readonly<Partial<Record<SmartMergeSurfaceVariant, boolean>>>;
  dismissedBatchKey?: string;
  expandedPaths: Readonly<Record<string, boolean>>;
  activeDecisions: Readonly<Record<string, { action: SmartMergeDecisionAction; token: string }>>;
  decisionOverlays: Readonly<Record<string, SessionSmartMergeDecisionOverlay>>;
  invalidatedTokens: Readonly<Record<string, readonly string[]>>;
  unsupportedActions: Readonly<Record<string, readonly string[]>>;
  decisionNotices: Readonly<Record<string, SessionSmartMergeDecisionNotice>>;
  observedLiveBatchKeys: readonly string[];
  toastedBatchKeys: readonly string[];
  observedUnbatchedRunIds: readonly string[];
  completionNotice?: SessionSmartMergeCompletionNotice;
}

export interface SmartMergeWorkflowRow {
  attempt?: MergeAttempt;
  stageAt?: number;
  sharedFailure?: boolean;
  progress?: MergeProgress[];
  repairRounds?: number;
  runId: string;
  turn: number;
  title: string;
  status: WorktreeAgentMergeStatus;
  disposition: 'active' | 'exception';
  queued: boolean;
  active: boolean;
  verified: boolean;
  batchId?: string;
  stage?: SmartMergeStage;
  stageLabel?: string;
  outcome?: SmartMergeOutcome;
  outcomeLabel?: string;
  tone: SmartMergeTone;
  reason?: string;
  reasonText?: string;
  nextStepText?: string;
  commit?: string;
  targetBranch?: string;
  paths: readonly string[];
  pathsExpanded: boolean;
  keptWorktree: boolean;
  extraChanges: boolean;
  canInspect: boolean;
  decisionKind?: 'conflict' | 'diverged' | 'blocked';
  allowedActions: readonly SmartMergeDecisionAction[];
  /** Kept strictly in controller state; never rendered into markup or attributes. */
  decisionToken?: string;
  submittingAction?: SmartMergeDecisionAction;
  notice?: SessionSmartMergeDecisionNotice;
  sourceFingerprint: string;
}

export interface SmartMergeWorkflowView {
  spotCheckCount: number;
  kind: 'active' | 'exceptions' | 'complete_notice' | 'error';
  batchKey: string;
  batchId?: string;
  phase: 'submitting' | 'processing' | 'awaiting_decision' | 'attention' | 'complete_notice' | 'error';
  targetBranch?: string;
  totalCount: number;
  disposedCount: number;
  completedCount: number;
  gitVerifiedCount: number;
  newlyMergedCount: number;
  alreadyIntegratedCount: number;
  aiCoveredCount: number;
  acknowledgedCount: number;
  skippedCount: number;
  closedCount: number;
  conflictCount: number;
  divergedCount: number;
  blockedCount: number;
  activeCount: number;
  exceptionCount: number;
  awaitingDecisionCount: number;
  actionableDecisionCount: number;
  hasActiveItems: boolean;
  summary: SessionSmartMergeSummary;
  completionNotice?: SessionSmartMergeCompletionNotice;
  detailsExpanded: boolean;
  canToggleDetails: boolean;
  canDismiss: boolean;
  dismissed: boolean;
  /** Strictly active and unresolved exception rows; completed and deferred rows leave immediately. */
  rows: readonly SmartMergeWorkflowRow[];
}

export type SmartMergeHistoryCategory =
  | 'exception'
  | 'git_newly_merged'
  | 'git_already_integrated'
  | 'ai_covered'
  | 'user_acknowledged'
  | 'deferred'
  | 'discarded';

export interface SmartMergeHistoryEntry {
  attempt?: MergeAttempt;
  batchSummary?: { merged: number; covered: number; exceptions: number; spotChecks?: number };
  revertToken?: string;
  canRestoreBackups?: boolean;
  progress?: MergeProgress[];
  repairRounds?: number;
  runId: string;
  turn: number;
  title: string;
  batchId?: string;
  timestamp: number;
  category: SmartMergeHistoryCategory;
  outcome: SmartMergeOutcome | 'discarded';
  outcomeLabel: string;
  verified: boolean;
  tone: 'success' | 'neutral';
  actorKind: 'git' | 'agent' | 'ai' | 'user';
  actorLabel: string;
  reasonText: string;
  evidenceText?: string;
  inspectedCommit?: string;
  citations?: Array<{ path: string; line: number }>;
  commit?: string;
  targetBranch?: string;
  cleanupState: 'removed' | 'retained';
  cleanupReason?: string;
  canInspect: boolean;
}

export const SMART_MERGE_TOAST_DURATION_MS = 8_000;

const SMART_MERGE_STAGE_SET = new Set<SmartMergeStage>([
  'checking',
  'reviewing',
  'syncing_checkout',
  'merging',
  'awaiting_decision',
  'resolving',
  'complete',
]);

const SMART_MERGE_OUTCOME_SET = new Set<SmartMergeOutcome>([
  'already_integrated',
  'newly_merged',
  'ai_covered',
  'conflict',
  'diverged',
  'skipped',
  'acknowledged',
  'blocked',
]);

const SMART_MERGE_DECISION_ACTION_SET = new Set<SmartMergeDecisionAction>([
  'restore_backups',
  'revert',
  'resolve',
  'acknowledge',
  'skip',
]);

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001f\u007f]+/g;
const MAX_TRACKED_SMART_MERGE_SESSIONS = 64;
const MAX_REMEMBERED_BATCH_KEYS = 32;

const activeWorktreeActions = new Map<string, SharedWorktreeAction>();
const actionListeners = new Set<() => void>();

// Ephemeral in-memory session stores (never persisted to browser storage so reload/restart
// never resurrects terminal-only batches or expired completion notifications).
const sessionSmartMergeStates = new Map<string, SessionSmartMergeState>();
const sessionSmartMergeUiStates = new Map<string, SessionSmartMergeUiState>();
const completionNoticeTimers = new Map<string, ReturnType<typeof setTimeout>>();
const mountedSurfacesBySession = new Map<string, Map<string, SmartMergeSurfaceVariant>>();
const activeDecisionByRun = new Map<string, { sessionId: string; action: SmartMergeDecisionAction; token: string }>();
const sessionSmartMergeListeners = new Set<() => void>();
let sessionSmartMergeVersion = 0;

function emptyUiState(): SessionSmartMergeUiState {
  return {
    dockDisclosure: { expanded: false, seen: [] },
    expandedByBatch: {},
    historyOpenByVariant: {},
    expandedPaths: {},
    activeDecisions: {},
    decisionOverlays: {},
    invalidatedTokens: {},
    unsupportedActions: {},
    decisionNotices: {},
    observedLiveBatchKeys: [],
    toastedBatchKeys: [],
    observedUnbatchedRunIds: [],
  };
}

export interface DockDisclosureState { expanded: boolean; seen: readonly string[] }
export type DockDisclosureEvent = { type: 'toggle' } | { type: 'issues'; ids: readonly string[] };

/** Identities are digests, bounded and kept only in the existing ephemeral session store. */
export function dockIssueId(parts: readonly unknown[]): string {
  const input = JSON.stringify(parts);
  let a = 2166136261, b = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    a = Math.imul(a ^ c, 16777619);
    b = Math.imul(b ^ c, 2246822519);
  }
  return `${a >>> 0}-${b >>> 0}`;
}

export function reduceDockDisclosure(state: DockDisclosureState, event: DockDisclosureEvent): DockDisclosureState {
  if (event.type === 'toggle') return { ...state, expanded: !state.expanded };
  const fresh = event.ids.filter(id => !state.seen.includes(id));
  if (!fresh.length) return state;
  return { expanded: true, seen: [...state.seen, ...new Set(fresh)].slice(-128) };
}

export function updateDockDisclosure(sessionId: string | undefined, event: DockDisclosureEvent): void {
  const key = normalizeSessionKey(sessionId);
  if (!key) return;
  updateSessionSmartMergeUiState(key, prev => {
    const dockDisclosure = reduceDockDisclosure(prev.dockDisclosure, event);
    if (dockDisclosure === prev.dockDisclosure) return prev;
    if (event.type === 'issues') {
      const historyOpenByVariant = { ...prev.historyOpenByVariant };
      delete historyOpenByVariant.dock;
      return { ...prev, dockDisclosure, historyOpenByVariant };
    }
    return { ...prev, dockDisclosure };
  });
}

function appendBoundedUnique(list: readonly string[], value: string, max = MAX_REMEMBERED_BATCH_KEYS): readonly string[] {
  if (!value || list.includes(value)) return list;
  return [...list.slice(-(max - 1)), value];
}

function notifySessionSmartMergeListeners(): void {
  sessionSmartMergeVersion++;
  for (const listener of sessionSmartMergeListeners) {
    try {
      listener();
    } catch {
      /* ignore subscriber errors */
    }
  }
}

export function subscribeSessionSmartMerge(listener: () => void): () => void {
  sessionSmartMergeListeners.add(listener);
  return () => {
    sessionSmartMergeListeners.delete(listener);
  };
}

export function getSessionSmartMergeVersion(): number {
  return sessionSmartMergeVersion;
}

export function setSmartMergeHistoryOpen(
  sessionId: string | undefined,
  variant: SmartMergeSurfaceVariant,
  open: boolean,
): void {
  const key = normalizeSessionKey(sessionId);
  if (!key) return;
  if (open) clearCompletionTimer(key);
  updateSessionSmartMergeUiState(key, prev => {
    const already = prev.historyOpenByVariant[variant] === true;
    if (already === open && (!open || !prev.completionNotice)) return prev;
    const nextHistory = { ...prev.historyOpenByVariant };
    if (open) nextHistory[variant] = true;
    else delete nextHistory[variant];
    if (open && prev.completionNotice) {
      const { completionNotice, ...rest } = prev;
      return {
        ...rest,
        historyOpenByVariant: nextHistory,
        toastedBatchKeys: appendBoundedUnique(rest.toastedBatchKeys, completionNotice.batchKey),
      };
    }
    return {
      ...prev,
      historyOpenByVariant: nextHistory,
    };
  });
}

function normalizeSessionKey(sessionId?: string): string {
  return typeof sessionId === 'string' ? sessionId.trim() : '';
}

function clearCompletionTimer(key: string): void {
  const timer = completionNoticeTimers.get(key);
  if (timer !== undefined) {
    clearTimeout(timer);
    completionNoticeTimers.delete(key);
  }
}

function scheduleCompletionTimer(key: string, batchKey: string, delayMs: number): void {
  clearCompletionTimer(key);
  const clamped = Math.max(0, Math.floor(delayMs));
  const timer = setTimeout(() => {
    completionNoticeTimers.delete(key);
    const prev = sessionSmartMergeUiStates.get(key);
    if (!prev?.completionNotice || prev.completionNotice.batchKey !== batchKey) return;
    const { completionNotice: _expired, ...rest } = prev;
    sessionSmartMergeUiStates.set(key, rest);
    notifySessionSmartMergeListeners();
  }, clamped);
  (timer as { unref?: () => void }).unref?.();
  completionNoticeTimers.set(key, timer);
}

function evictOldestIfNeeded<V>(map: Map<string, V>, onEvict?: (key: string) => void): void {
  if (map.size >= MAX_TRACKED_SMART_MERGE_SESSIONS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) {
      map.delete(oldest);
      onEvict?.(oldest);
    }
  }
}

function writeSessionSmartMergeState(key: string, next: SessionSmartMergeState, notify = true): void {
  sessionSmartMergeStates.delete(key);
  evictOldestIfNeeded(sessionSmartMergeStates);
  sessionSmartMergeStates.set(key, next);
  if (notify) notifySessionSmartMergeListeners();
}

function writeSessionUiState(key: string, next: SessionSmartMergeUiState, notify = true): void {
  sessionSmartMergeUiStates.delete(key);
  evictOldestIfNeeded(sessionSmartMergeUiStates, evictedKey => {
    clearCompletionTimer(evictedKey);
    for (const [runId, entry] of activeDecisionByRun) {
      if (normalizeSessionKey(entry.sessionId) === evictedKey) activeDecisionByRun.delete(runId);
    }
  });
  sessionSmartMergeUiStates.set(key, next);
  if (notify) notifySessionSmartMergeListeners();
}

function updateSessionSmartMergeUiState(
  sessionId: string | undefined,
  updater: (prev: SessionSmartMergeUiState) => SessionSmartMergeUiState | undefined,
): void {
  const key = normalizeSessionKey(sessionId);
  if (!key) return;
  const prev = sessionSmartMergeUiStates.get(key) ?? emptyUiState();
  const next = updater(prev);
  if (!next || next === prev) return;
  writeSessionUiState(key, next);
}

export function registerSmartMergeSurface(
  sessionId: string | undefined,
  surfaceId: string,
  variant: SmartMergeSurfaceVariant,
): () => void {
  const key = normalizeSessionKey(sessionId);
  if (!key || !surfaceId) return () => {};
  let surfaces = mountedSurfacesBySession.get(key);
  if (!surfaces) {
    surfaces = new Map();
    mountedSurfacesBySession.set(key, surfaces);
  }
  const changed = surfaces.get(surfaceId) !== variant;
  surfaces.set(surfaceId, variant);
  if (changed) notifySessionSmartMergeListeners();
  return () => {
    const current = mountedSurfacesBySession.get(key);
    if (!current || !current.delete(surfaceId)) return;
    if (current.size === 0) mountedSurfacesBySession.delete(key);
    notifySessionSmartMergeListeners();
  };
}

/** Elect a single primary live-region / completion-toast owner per session ('dock' over 'sidebar'). */
export function isPrimarySmartMergeSurface(
  sessionId: string | undefined,
  surfaceId: string,
  variant: SmartMergeSurfaceVariant,
): boolean {
  const key = normalizeSessionKey(sessionId);
  if (!key) return true;
  const surfaces = mountedSurfacesBySession.get(key);
  if (!surfaces || surfaces.size === 0) return true;
  let winnerId: string | undefined;
  for (const [id, entryVariant] of surfaces) {
    if (entryVariant === 'dock') {
      winnerId = id;
      break;
    }
    if (winnerId === undefined) winnerId = id;
  }
  if (!surfaces.has(surfaceId)) {
    return variant === 'dock' && ![...surfaces.values()].includes('dock');
  }
  return winnerId === surfaceId;
}

export function getSessionSmartMergeState(sessionId?: string): SessionSmartMergeState | undefined {
  const key = normalizeSessionKey(sessionId);
  return key ? sessionSmartMergeStates.get(key) : undefined;
}

export function getSessionSmartMergeUiState(sessionId?: string): SessionSmartMergeUiState | undefined {
  const key = normalizeSessionKey(sessionId);
  return key ? sessionSmartMergeUiStates.get(key) : undefined;
}

export function isSessionSmartMergeBusy(sessionId?: string): boolean {
  const key = normalizeSessionKey(sessionId);
  if (!key) return false;
  if (sessionSmartMergeStates.get(key)?.phase === 'submitting') return true;
  const ui = sessionSmartMergeUiStates.get(key);
  return ui ? Object.keys(ui.activeDecisions).length > 0 : false;
}

export function hasVisibleSessionSmartMergeState(sessionId?: string, now = Date.now()): boolean {
  const key = normalizeSessionKey(sessionId);
  if (!key) return false;
  const state = sessionSmartMergeStates.get(key);
  const ui = sessionSmartMergeUiStates.get(key);
  if (ui?.completionNotice && ui.completionNotice.expiresAt > now) return true;
  if (!state) return false;
  if (state.phase === 'submitting' || state.phase === 'processing') return true;
  const batchKey = state.phase === 'error'
    ? `error:${state.updatedAt}`
    : state.batchId
      ? `batch:${state.batchId}`
      : `result:${state.updatedAt}`;
  if (ui?.dismissedBatchKey === batchKey) return false;
  if (state.phase === 'error') return true;
  return (state.items ?? []).some(item => {
    const disposition = classifySmartMergeDisposition(item, undefined, false, false);
    return disposition === 'active' || disposition === 'exception';
  });
}

export function getActiveSmartMergeDecision(runId?: string): SmartMergeDecisionAction | undefined {
  if (!runId) return undefined;
  return activeDecisionByRun.get(runId)?.action;
}

export function clearLocalSessionSmartMerge(sessionId: string): void {
  const key = normalizeSessionKey(sessionId);
  if (!key || !sessionSmartMergeStates.delete(key)) return;
  notifySessionSmartMergeListeners();
}

export function tryBeginSessionSmartMerge(
  sessionId: string,
  options?: {
    previousBatchId?: string;
    previousBatchSignature?: string;
    seedItems?: SessionSmartMergeSeedItem[];
  },
): boolean {
  const key = normalizeSessionKey(sessionId);
  if (!key) return false;
  if (sessionSmartMergeStates.get(key)?.phase === 'submitting') return false;
  const prevUi = sessionSmartMergeUiStates.get(key);
  if (prevUi && Object.keys(prevUi.activeDecisions).length > 0) return false;
  if (prevUi && (prevUi.dismissedBatchKey !== undefined || prevUi.completionNotice !== undefined)) {
    clearCompletionTimer(key);
    const { dismissedBatchKey: _ignoredDismiss, completionNotice: _ignoredNotice, ...rest } = prevUi;
    writeSessionUiState(key, rest, false);
  }
  const now = Date.now();
  writeSessionSmartMergeState(key, {
    sessionId: key,
    phase: 'submitting',
    openedByTrigger: true,
    ...(options?.previousBatchId ? { previousBatchId: options.previousBatchId } : {}),
    ...(options?.previousBatchSignature ? { previousBatchSignature: options.previousBatchSignature } : {}),
    ...(options?.seedItems?.length ? { seedItems: options.seedItems } : {}),
    updatedAt: now,
  });
  return true;
}

function extractBatchMeta(
  state: { batchId?: string | undefined; batchStartedAt?: number | undefined; items?: readonly SessionSmartMergeItem[] | undefined },
): { batchId?: string; batchStartedAt?: number } {
  const batchId = state.batchId ?? state.items?.find(item => item.batchId)?.batchId;
  let batchStartedAt = state.batchStartedAt;
  if (batchStartedAt === undefined && state.items) {
    for (const item of state.items) {
      if (typeof item.batchStartedAt === 'number' && Number.isFinite(item.batchStartedAt)) {
        batchStartedAt = batchStartedAt === undefined ? item.batchStartedAt : Math.max(batchStartedAt, item.batchStartedAt);
      }
    }
  }
  return {
    ...(batchId ? { batchId } : {}),
    ...(batchStartedAt !== undefined ? { batchStartedAt } : {}),
  };
}

function applyCompletionNoticeToUi(
  key: string,
  prev: SessionSmartMergeUiState,
  notice: SessionSmartMergeCompletionNotice,
  ttlMs = SMART_MERGE_TOAST_DURATION_MS,
): SessionSmartMergeUiState {
  scheduleCompletionTimer(key, notice.batchKey, ttlMs);
  return {
    ...prev,
    completionNotice: notice,
    toastedBatchKeys: appendBoundedUnique(prev.toastedBatchKeys, notice.batchKey),
    observedLiveBatchKeys: prev.observedLiveBatchKeys.filter(entry => entry !== notice.batchKey),
  };
}

function buildCompletionNoticeFromCounts(
  batchKey: string,
  batchId: string | undefined,
  counts: BatchCounts,
  targetBranch: string | undefined,
  singleCommit: string | undefined,
  now: number,
  ttlMs = SMART_MERGE_TOAST_DURATION_MS,
): SessionSmartMergeCompletionNotice {
  return {
    batchKey,
    ...(batchId ? { batchId } : {}),
    ...(targetBranch ? { targetBranch } : {}),
    spotCheckCount: counts.spotCheckCount,
    totalCount: counts.totalCount,
    completedCount: counts.completedCount,
    gitVerifiedCount: counts.gitVerifiedCount,
    newlyMergedCount: counts.newlyMergedCount,
    alreadyIntegratedCount: counts.alreadyIntegratedCount,
    aiCoveredCount: counts.aiCoveredCount,
    acknowledgedCount: counts.acknowledgedCount,
    skippedCount: counts.skippedCount,
    closedCount: counts.closedCount,
    ...(singleCommit ? { singleCommit } : {}),
    createdAt: now,
    expiresAt: now + ttlMs,
  };
}

export function setSessionSmartMergeState(
  sessionId: string,
  state: Omit<SessionSmartMergeState, 'sessionId' | 'updatedAt'>,
  runs: readonly LocalAgentRunSnapshot[] = [],
  now = Date.now(),
): void {
  const key = normalizeSessionKey(sessionId);
  if (!key) return;
  const meta = extractBatchMeta(state);
  const nextState: SessionSmartMergeState = {
    sessionId: key,
    ...state,
    ...meta,
    updatedAt: now,
  };
  if (state.phase === 'result') {
    completeSessionSmartMerge(key, {
      items: state.items ?? [],
      ...meta,
      ...(state.previousBatchId ? { previousBatchId: state.previousBatchId } : {}),
      ...(state.previousBatchSignature ? { previousBatchSignature: state.previousBatchSignature } : {}),
      ...(state.seedItems ? { seedItems: state.seedItems } : {}),
      ...(state.sawLiveReceipt ? { sawLiveReceipt: true } : {}),
      runs,
      now,
    });
    return;
  }
  if (state.phase === 'processing' && meta.batchId) {
    const batchKey = `batch:${meta.batchId}`;
    const prevUi = sessionSmartMergeUiStates.get(key) ?? emptyUiState();
    clearCompletionTimer(key);
    const { completionNotice: _cleared, ...rest } = prevUi;
    writeSessionUiState(key, {
      ...rest,
      observedLiveBatchKeys: appendBoundedUnique(rest.observedLiveBatchKeys, batchKey),
    }, false);
  }
  writeSessionSmartMergeState(key, nextState);
}

/** Finalize a user-triggered batch response into either an active/exception inbox state or a bounded toast. */
export function completeSessionSmartMerge(
  sessionId: string,
  params: {
    items: readonly SessionSmartMergeItem[];
    batchId?: string;
    batchStartedAt?: number;
    previousBatchId?: string;
    previousBatchSignature?: string;
    seedItems?: SessionSmartMergeSeedItem[];
    sawLiveReceipt?: boolean;
    runs: readonly LocalAgentRunSnapshot[];
    now?: number;
    toastDurationMs?: number;
  },
): void {
  const key = normalizeSessionKey(sessionId);
  if (!key) return;
  const now = params.now ?? Date.now();
  const ttlMs = params.toastDurationMs ?? SMART_MERGE_TOAST_DURATION_MS;
  const meta = extractBatchMeta(params);
  const batchKey = meta.batchId ? `batch:${meta.batchId}` : `result:${now}`;
  const runById = indexSessionRuns(params.runs, key);
  const prevUi = sessionSmartMergeUiStates.get(key) ?? emptyUiState();

  const entries: RawBatchEntry[] = [];
  const seen = new Set<string>();
  for (const item of params.items) {
    if (seen.has(item.runId)) continue;
    seen.add(item.runId);
    entries.push({ item, queued: false, fromLiveSnapshot: false });
  }
  const analyzed = analyzeBatchEntries(entries, meta.batchId, runById, prevUi);

  if (analyzed.counts.activeCount === 0 && analyzed.counts.exceptionCount === 0) {
    sessionSmartMergeStates.delete(key);
    if (!prevUi.toastedBatchKeys.includes(batchKey)) {
      const notice = buildCompletionNoticeFromCounts(
        batchKey,
        meta.batchId,
        analyzed.counts,
        analyzed.targetBranch,
        analyzed.singleCommit,
        now,
        ttlMs,
      );
      writeSessionUiState(key, applyCompletionNoticeToUi(key, prevUi, notice, ttlMs));
      return;
    }
    notifySessionSmartMergeListeners();
    return;
  }

  clearCompletionTimer(key);
  const { completionNotice: _cleared, ...restUi } = prevUi;
  writeSessionUiState(key, {
    ...restUi,
    observedLiveBatchKeys: appendBoundedUnique(restUi.observedLiveBatchKeys, batchKey),
  }, false);
  writeSessionSmartMergeState(key, {
    sessionId: key,
    phase: analyzed.counts.activeCount > 0 ? 'processing' : 'result',
    items: [...params.items],
    ...meta,
    ...(params.previousBatchId ? { previousBatchId: params.previousBatchId } : {}),
    ...(params.previousBatchSignature ? { previousBatchSignature: params.previousBatchSignature } : {}),
    ...(params.seedItems?.length ? { seedItems: params.seedItems } : {}),
    ...(params.sawLiveReceipt ? { sawLiveReceipt: true } : {}),
    openedByTrigger: true,
    updatedAt: now,
  });
}

/**
 * Observe incoming session run snapshots from SSE/refresh without emitting toasts for
 * batches that were already terminal on initial mount/refresh/restart.
 */
export function observeSessionSmartMergeRuns(
  sessionId: string | undefined,
  runs: readonly LocalAgentRunSnapshot[],
  now = Date.now(),
  toastDurationMs = SMART_MERGE_TOAST_DURATION_MS,
): void {
  const key = normalizeSessionKey(sessionId);
  if (!key) return;
  const runById = indexSessionRuns(runs, key);
  const scopedRuns = [...runById.values()];
  const prevUi = sessionSmartMergeUiStates.get(key) ?? emptyUiState();
  const local = sessionSmartMergeStates.get(key);
  // A visible inbox can carry unresolved items from older batches. Track each
  // actual batch separately: resolving an old item must not announce a newer,
  // already archived batch as if it had just finished.
  const observed = new Map<string, SessionSmartMergeItem[]>();
  for (const run of scopedRuns) {
    const info = readWorktreeAgentMerge(run.worktree);
    if (!info?.batchId || info.turn !== (run.turns ?? 1)) continue;
    const group = observed.get(info.batchId) ?? [];
    group.push(toSessionItem(run.runId, info.turn, info));
    observed.set(info.batchId, group);
  }
  const snapshots = [...observed].map(([batchId, items]) => {
    const at = items[0]?.batchStartedAt ?? items[0]?.updatedAt ?? 0;
    const raw: SessionSmartMergeState = { sessionId: key, batchId, batchStartedAt: at, updatedAt: at, phase: 'result', items };
    const analyzed = analyzeBatchEntries(items.map(item => ({ item, queued: false, fromLiveSnapshot: true })), batchId, runById, prevUi);
    return { raw, analyzed, hasOpenWork: analyzed.counts.activeCount > 0 || analyzed.counts.exceptionCount > 0 };
  });
  const hasUnfinished = snapshots.some(s => s.hasOpenWork);

  let nextUi = prevUi;
  let localDeleted = false;

  for (const { raw, analyzed, hasOpenWork } of snapshots) {
    const batchKey = `batch:${raw.batchId!}`;
    const isFreshStreamDuringSubmit = local?.phase === 'submitting' && isStreamedAheadOfPrevious(raw, local);

    if (hasOpenWork) {
      if (!nextUi.observedLiveBatchKeys.includes(batchKey)) {
        nextUi = {
          ...nextUi,
          observedLiveBatchKeys: appendBoundedUnique(nextUi.observedLiveBatchKeys, batchKey),
        };
      }
      if (nextUi.completionNotice && nextUi.completionNotice.batchKey !== batchKey) {
        clearCompletionTimer(key);
        const { completionNotice: _cleared, ...rest } = nextUi;
        nextUi = rest;
      }
    } else if (isFreshStreamDuringSubmit) {
      // Wait for completeSessionSmartMerge once the active trigger POST returns.
      if (!nextUi.observedLiveBatchKeys.includes(batchKey)) {
        nextUi = {
          ...nextUi,
          observedLiveBatchKeys: appendBoundedUnique(nextUi.observedLiveBatchKeys, batchKey),
        };
      }
    } else if (nextUi.observedLiveBatchKeys.includes(batchKey)) {
      if (local && local.phase !== 'submitting' && (!local.batchId || local.batchId === raw.batchId)) {
        localDeleted = sessionSmartMergeStates.delete(key);
      }
      if (!hasUnfinished && !nextUi.toastedBatchKeys.includes(batchKey)) {
        const notice = buildCompletionNoticeFromCounts(
          batchKey,
          raw.batchId,
          analyzed.counts,
          analyzed.targetBranch,
          analyzed.singleCommit,
          now,
          toastDurationMs,
        );
        nextUi = applyCompletionNoticeToUi(key, nextUi, notice, toastDurationMs);
      } else {
        nextUi = {
          ...nextUi,
          observedLiveBatchKeys: nextUi.observedLiveBatchKeys.filter(entry => entry !== batchKey),
        };
      }
    }
  }

  // Track legacy unbatched processing runs so live -> terminal still yields one bounded notice.
  const activeUnbatched = unbatchedProcessingItems(scopedRuns, key);
  if (activeUnbatched.length > 0) {
    let ids = nextUi.observedUnbatchedRunIds;
    for (const item of activeUnbatched) {
      ids = appendBoundedUnique(ids, item.runId, 64);
    }
    if (ids !== nextUi.observedUnbatchedRunIds) {
      nextUi = { ...nextUi, observedUnbatchedRunIds: ids };
    }
    if (nextUi.completionNotice) {
      clearCompletionTimer(key);
      const { completionNotice: _cleared, ...rest } = nextUi;
      nextUi = rest;
    }
  } else if (nextUi.observedUnbatchedRunIds.length > 0) {
    const trackedEntries: RawBatchEntry[] = [];
    for (const runId of nextUi.observedUnbatchedRunIds) {
      const run = runById.get(runId);
      if (!run) continue;
      const info = readWorktreeAgentMerge(run.worktree);
      if (info?.batchId) continue;
      if (info) {
        trackedEntries.push({ item: toSessionItem(run.runId, run.turns ?? 1, info), queued: false, fromLiveSnapshot: true });
      } else if (run.worktree?.status === 'merged') {
        trackedEntries.push({
          item: {
            runId: run.runId,
            turn: run.turns ?? 1,
            status: 'merged',
            stage: 'complete',
            outcome: run.worktree.mergedVia === 'external' ? 'already_integrated' : 'newly_merged',
            ...(run.worktree.mergeCommit ? { commit: run.worktree.mergeCommit } : {}),
            ...(run.worktree.baseBranch ? { targetBranch: run.worktree.baseBranch } : {}),
          },
          queued: false,
          fromLiveSnapshot: true,
        });
      }
    }
    const analyzed = analyzeBatchEntries(trackedEntries, undefined, runById, nextUi);
    if (analyzed.counts.activeCount === 0 && analyzed.counts.exceptionCount === 0) {
      const batchKey = `unbatched:${[...nextUi.observedUnbatchedRunIds].sort().join(',')}:${now}`;
      nextUi = { ...nextUi, observedUnbatchedRunIds: [] };
      if (trackedEntries.length > 0) {
        const notice = buildCompletionNoticeFromCounts(
          batchKey,
          undefined,
          analyzed.counts,
          analyzed.targetBranch,
          analyzed.singleCommit,
          now,
          toastDurationMs,
        );
        nextUi = applyCompletionNoticeToUi(key, nextUi, notice, toastDurationMs);
      }
    }
  }

  // Drop localState if all of its referenced runs are superseded or terminal (without firing an un-observed toast).
  if (!localDeleted && local && local.phase !== 'submitting' && local.phase !== 'error') {
    const analyzedLocal = analyzeBatchEntries(
      (local.items ?? []).map(item => ({ item, queued: false, fromLiveSnapshot: false })),
      local.batchId,
      runById,
      nextUi,
    );
    if (analyzedLocal.counts.activeCount === 0 && analyzedLocal.counts.exceptionCount === 0) {
      localDeleted = sessionSmartMergeStates.delete(key);
    }
  }

  if (nextUi !== prevUi) {
    writeSessionUiState(key, nextUi);
  } else if (localDeleted) {
    notifySessionSmartMergeListeners();
  }
}

export function clearSessionSmartMergeState(sessionId?: string): void {
  if (sessionId === undefined) {
    const hadAny = sessionSmartMergeStates.size > 0
      || sessionSmartMergeUiStates.size > 0
      || activeDecisionByRun.size > 0
      || completionNoticeTimers.size > 0
      || mountedSurfacesBySession.size > 0;
    for (const key of [...completionNoticeTimers.keys()]) clearCompletionTimer(key);
    if (!hadAny) return;
    sessionSmartMergeStates.clear();
    sessionSmartMergeUiStates.clear();
    activeDecisionByRun.clear();
    mountedSurfacesBySession.clear();
    notifySessionSmartMergeListeners();
    return;
  }
  const key = normalizeSessionKey(sessionId);
  if (!key) return;
  let changed = sessionSmartMergeStates.delete(key);
  if (sessionSmartMergeUiStates.delete(key)) changed = true;
  if (mountedSurfacesBySession.delete(key)) changed = true;
  if (completionNoticeTimers.has(key)) {
    clearCompletionTimer(key);
    changed = true;
  }
  for (const [runId, entry] of activeDecisionByRun) {
    if (entry.sessionId === key) {
      activeDecisionByRun.delete(runId);
      changed = true;
    }
  }
  if (!changed) return;
  notifySessionSmartMergeListeners();
}

export function setSmartMergeBatchExpanded(sessionId: string, batchKey: string, expanded: boolean): void {
  if (!batchKey) return;
  updateSessionSmartMergeUiState(sessionId, prev => {
    if (prev.expandedByBatch[batchKey] === expanded) return prev;
    return {
      ...prev,
      expandedByBatch: { ...prev.expandedByBatch, [batchKey]: expanded },
    };
  });
}

export function dismissSmartMergeCompletionNotice(sessionId: string): void {
  const key = normalizeSessionKey(sessionId);
  if (!key) return;
  clearCompletionTimer(key);
  updateSessionSmartMergeUiState(key, prev => {
    if (!prev.completionNotice) return prev;
    const { completionNotice, ...rest } = prev;
    return {
      ...rest,
      toastedBatchKeys: appendBoundedUnique(rest.toastedBatchKeys, completionNotice.batchKey),
    };
  });
}

export function dismissSmartMergeBatch(sessionId: string, batchKey: string): void {
  const key = normalizeSessionKey(sessionId);
  if (!key || !batchKey) return;
  const prevUi = sessionSmartMergeUiStates.get(key);
  if (prevUi?.completionNotice?.batchKey === batchKey) {
    dismissSmartMergeCompletionNotice(key);
    return;
  }
  const current = sessionSmartMergeStates.get(key);
  if (current?.phase === 'error') {
    sessionSmartMergeStates.delete(key);
  }
  updateSessionSmartMergeUiState(key, prev => ({
    ...prev,
    dismissedBatchKey: batchKey,
  }));
}

export function toggleSmartMergeRowPaths(sessionId: string, rowKey: string, initiallyOpen = false): void {
  if (!rowKey) return;
  updateSessionSmartMergeUiState(sessionId, prev => ({
    ...prev,
    expandedPaths: { ...prev.expandedPaths, [rowKey]: !(prev.expandedPaths[rowKey] ?? initiallyOpen) },
  }));
}

export function tryBeginSmartMergeDecision(
  sessionId: string,
  runId: string,
  action: SmartMergeDecisionAction,
  token: string,
): boolean {
  const key = normalizeSessionKey(sessionId);
  const trimmedRunId = typeof runId === 'string' ? runId.trim() : '';
  if (!key || !trimmedRunId || !isOpaqueToken(token)) return false;
  if (activeDecisionByRun.has(trimmedRunId) || activeWorktreeActions.has(trimmedRunId)) return false;
  activeDecisionByRun.set(trimmedRunId, { sessionId: key, action, token });
  updateSessionSmartMergeUiState(key, prev => {
    const nextNotices = { ...prev.decisionNotices };
    delete nextNotices[trimmedRunId];
    return {
      ...prev,
      activeDecisions: { ...prev.activeDecisions, [trimmedRunId]: { action, token } },
      decisionNotices: nextNotices,
    };
  });
  return true;
}

export function endSmartMergeDecision(sessionId: string, runId: string): void {
  const key = normalizeSessionKey(sessionId);
  const trimmedRunId = typeof runId === 'string' ? runId.trim() : '';
  if (!key || !trimmedRunId) return;
  const active = activeDecisionByRun.get(trimmedRunId);
  if (active && active.sessionId === key) {
    activeDecisionByRun.delete(trimmedRunId);
  }
  updateSessionSmartMergeUiState(key, prev => {
    if (!(trimmedRunId in prev.activeDecisions)) return prev;
    const nextActive = { ...prev.activeDecisions };
    delete nextActive[trimmedRunId];
    return { ...prev, activeDecisions: nextActive };
  });
}

export function recordSmartMergeDecisionResult(
  sessionId: string,
  overlay: SessionSmartMergeDecisionOverlay,
  runs?: readonly LocalAgentRunSnapshot[],
  now = Date.now(),
): void {
  const key = normalizeSessionKey(sessionId);
  if (!key) return;
  const trimmedRunId = overlay.item.runId;
  const prev = sessionSmartMergeUiStates.get(key) ?? emptyUiState();
  const existingInvalid = prev.invalidatedTokens[trimmedRunId] ?? [];
  const nextInvalid = existingInvalid.includes(overlay.replacedToken)
    ? existingInvalid
    : [...existingInvalid.slice(-7), overlay.replacedToken];
  const nextNotices = { ...prev.decisionNotices };
  delete nextNotices[trimmedRunId];
  let observedLive = prev.observedLiveBatchKeys;
  if (overlay.item.batchId) {
    observedLive = appendBoundedUnique(observedLive, `batch:${overlay.item.batchId}`);
  }
  const latestBatch = runs ? readLatestSmartMergeBatch(runs, key, prev) : undefined;
  if (latestBatch?.batchId) {
    observedLive = appendBoundedUnique(observedLive, `batch:${latestBatch.batchId}`);
  }
  writeSessionUiState(key, {
    ...prev,
    decisionOverlays: { ...prev.decisionOverlays, [trimmedRunId]: overlay },
    invalidatedTokens: { ...prev.invalidatedTokens, [trimmedRunId]: nextInvalid },
    decisionNotices: nextNotices,
    observedLiveBatchKeys: observedLive,
  }, !runs);
  if (runs) {
    observeSessionSmartMergeRuns(key, runs, now);
    notifySessionSmartMergeListeners();
  }
}

export function invalidateSmartMergeDecisionToken(
  sessionId: string,
  runId: string,
  token: string,
): void {
  const trimmedRunId = runId.trim();
  if (!trimmedRunId || !token) return;
  updateSessionSmartMergeUiState(sessionId, prev => {
    const existing = prev.invalidatedTokens[trimmedRunId] ?? [];
    if (existing.includes(token)) return prev;
    return {
      ...prev,
      invalidatedTokens: {
        ...prev.invalidatedTokens,
        [trimmedRunId]: [...existing.slice(-7), token],
      },
    };
  });
}

export function markSmartMergeDecisionUnsupported(
  sessionId: string,
  runId: string,
  token: string,
  action: SmartMergeDecisionAction | '*',
): void {
  const trimmedRunId = runId.trim();
  if (!trimmedRunId || !token) return;
  const mapKey = `${trimmedRunId}\0${token}`;
  updateSessionSmartMergeUiState(sessionId, prev => {
    const existing = prev.unsupportedActions[mapKey] ?? [];
    if (existing.includes(action)) return prev;
    return {
      ...prev,
      unsupportedActions: {
        ...prev.unsupportedActions,
        [mapKey]: [...existing, action],
      },
    };
  });
}

export function setSmartMergeDecisionNotice(
  sessionId: string,
  runId: string,
  notice: SessionSmartMergeDecisionNotice,
): void {
  const trimmedRunId = runId.trim();
  if (!trimmedRunId) return;
  updateSessionSmartMergeUiState(sessionId, prev => ({
    ...prev,
    decisionNotices: { ...prev.decisionNotices, [trimmedRunId]: notice },
  }));
}

export function sanitizeSmartMergeErrorText(raw: string | undefined, secretToken?: string): string {
  let text = typeof raw === 'string' ? raw : '';
  if (secretToken) {
    text = text.replaceAll(secretToken, '');
  }
  text = text.replace(CONTROL_CHAR_GLOBAL_RE, ' ').replace(/\s+/g, ' ').trim();
  return text || 'smart_merge_failed';
}

export function isSmartMergeStage(value: unknown): value is SmartMergeStage {
  return typeof value === 'string' && SMART_MERGE_STAGE_SET.has(value as SmartMergeStage);
}

export function isSmartMergeOutcome(value: unknown): value is SmartMergeOutcome {
  return typeof value === 'string' && SMART_MERGE_OUTCOME_SET.has(value as SmartMergeOutcome);
}

export function isSmartMergeDecisionAction(value: unknown): value is SmartMergeDecisionAction {
  return typeof value === 'string' && SMART_MERGE_DECISION_ACTION_SET.has(value as SmartMergeDecisionAction);
}

export function isWorktreeAgentMergeStatus(value: unknown): value is WorktreeAgentMergeStatus {
  return value === 'processing' || value === 'merged' || value === 'needs_attention';
}

export function isVerifiedSmartMergeOutcome(outcome: SmartMergeOutcome | undefined): boolean {
  return outcome === 'newly_merged' || outcome === 'already_integrated';
}

export function isCompletedSmartMergeOutcome(outcome: SmartMergeOutcome | undefined): boolean {
  return outcome === 'newly_merged'
    || outcome === 'already_integrated'
    || outcome === 'ai_covered'
    || outcome === 'acknowledged';
}

function cleanOptionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isOpaqueToken(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !CONTROL_CHAR_RE.test(value);
}

function cleanOptionalPaths(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const cleaned = entry.replace(CONTROL_CHAR_GLOBAL_RE, '').trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out.length > 0 ? out : undefined;
}

function parseAgentMergeFields(
  record: Record<string, unknown>,
  options: { fallbackCommit?: string; allowMessageAlias?: boolean; deriveCleanedFromCleanup?: boolean } = {},
): Omit<WorktreeAgentMergeInfo, 'status'> {
  const turn = typeof record.turn === 'number' && Number.isSafeInteger(record.turn) && record.turn >= 1
    ? record.turn
    : undefined;
  const batchId = isOpaqueToken(record.batchId) ? record.batchId : undefined;
  const batchStartedAt = typeof record.batchStartedAt === 'number' && Number.isFinite(record.batchStartedAt)
    ? record.batchStartedAt
    : undefined;
  const stage = isSmartMergeStage(record.stage) ? record.stage : undefined;
  const outcome = isSmartMergeOutcome(record.outcome) ? record.outcome : undefined;
  const rawReason = cleanOptionalText(record.reason) ?? (options.allowMessageAlias ? cleanOptionalText(record.message) : undefined);
  const reason = record.rootReview && stage === 'awaiting_decision' && safeMergeReason(rawReason) === 'checkout_conflict'
    ? 'checkout_conflict' : rawReason;
  const commit = cleanOptionalText(record.commit) ?? cleanOptionalText(options.fallbackCommit);
  const targetBranch = cleanOptionalText(record.targetBranch);
  const paths = cleanOptionalPaths(safeMergeReason(reason) === 'checkout_conflict' && Array.isArray(record.paths)
    ? record.paths.filter(safeCheckoutPath).slice(0, 16) : record.paths);
  const decisionToken = isOpaqueToken(record.decisionToken) ? record.decisionToken : undefined;
  const cleanup = record.cleanup === 'removed' || record.cleanup === 'retained' ? record.cleanup : undefined;
  const cleanupReason = cleanOptionalText(record.cleanupReason);
  const cleaned = options.deriveCleanedFromCleanup && cleanup !== undefined
    ? cleanup === 'removed'
    : typeof record.cleaned === 'boolean'
      ? record.cleaned
      : undefined;
  const verified = typeof record.verified === 'boolean' ? record.verified : undefined;
  const keptWorktree = record.keptWorktree === true || record.worktreeKept === true ? true : undefined;
  const extraChanges = typeof record.extraChanges === 'boolean' ? record.extraChanges : undefined;
  const snapshot = cleanOptionalText(record.snapshot);
  const evidence = cleanOptionalText(record.evidence);
  const reviewer = cleanOptionalText(record.reviewer);
  const updatedAt = typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
    ? record.updatedAt
    : undefined;

  const raw = record.attempt as MergeAttempt | undefined;
  const attempt = raw && isOpaqueToken(raw.id) && Number.isSafeInteger(raw.memberCount) && raw.memberCount > 0 &&
    Number.isFinite(raw.phaseAt) && Number.isFinite(raw.startedAt) &&
    ['queued', 'preflight', 'typecheck', 'build', 'test', 'sync'].includes(raw.phase) ? raw : undefined;
  const progress = Array.isArray(record.progress) ? record.progress.filter((p): p is MergeProgress =>
    !!p && typeof p.at === 'number' && typeof p.step === 'string' && typeof p.reason === 'string' &&
    (!p.detail || typeof p.detail === 'string')) : undefined;
  const current = progress && currentMergeProgress({ progress, turn: turn ?? 1, ...(stage && { stage }), ...(attempt && { attempt }), ...(snapshot && { snapshot }) });
  return {
    ...(current && { progress: current }),
    ...(attempt && { attempt }),
    ...(typeof record.stageAt === 'number' && Number.isFinite(record.stageAt) && { stageAt: record.stageAt }),
    ...(typeof record.repairRounds === 'number' && { repairRounds: record.repairRounds }),
    ...(turn !== undefined ? { turn } : {}),
    ...(batchId !== undefined ? { batchId } : {}),
    ...(batchStartedAt !== undefined ? { batchStartedAt } : {}),
    ...(stage !== undefined ? { stage } : {}),
    ...(outcome !== undefined ? { outcome } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(commit !== undefined ? { commit } : {}),
    ...(targetBranch !== undefined ? { targetBranch } : {}),
    ...(paths !== undefined ? { paths } : {}),
    ...(decisionToken !== undefined ? { decisionToken } : {}),
    ...(cleanup !== undefined ? { cleanup } : {}),
    ...(cleanupReason ? { cleanupReason } : {}),
    ...(cleaned !== undefined ? { cleaned } : {}),
    ...(verified !== undefined ? { verified } : {}),
    ...(keptWorktree ? { keptWorktree: true } : {}),
    ...(extraChanges !== undefined ? { extraChanges } : {}),
    ...(snapshot !== undefined ? { snapshot } : {}),
    ...(evidence !== undefined ? { evidence } : {}),
    ...(reviewer !== undefined ? { reviewer } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export function parseSessionSmartMergeItem(raw: unknown): SessionSmartMergeItem | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const runId = cleanOptionalText(record.runId);
  const turn = typeof record.turn === 'number' && Number.isSafeInteger(record.turn) && record.turn >= 1 ? record.turn : undefined;
  const status = isWorktreeAgentMergeStatus(record.status) ? record.status : undefined;
  if (!runId || turn === undefined || !status) return undefined;
  return {
    ...parseAgentMergeFields(record),
    runId,
    turn,
    status,
  };
}

type OpenCodeEditWorktreeInfo = LocalAgentWorktreeInfo & {
  openCodeEdit: NonNullable<LocalAgentWorktreeInfo['openCodeEdit']>;
};

/** A single-file review checkout is not a branch of the original repository. */
export function isOpenCodeEditWorktree(
  worktree: LocalAgentWorktreeInfo | undefined,
): worktree is OpenCodeEditWorktreeInfo {
  const edit = worktree?.openCodeEdit;
  return !!edit && typeof edit.project === 'string' && typeof edit.head === 'string' &&
    typeof edit.file === 'string' && typeof edit.seal === 'string';
}

/** Native checkouts participate in session review. Single-file proposals never do. */
export function needsOpenCodeSmartMerge(worktree?: LocalAgentWorktreeInfo): boolean {
  return worktree?.openCodeNative === true && !isOpenCodeEditWorktree(worktree);
}

export function readWorktreeAgentMerge(worktree?: LocalAgentWorktreeInfo): WorktreeAgentMergeInfo | undefined {
  if (!worktree || typeof worktree !== 'object' || isOpenCodeEditWorktree(worktree)) return undefined;
  if (worktree.agentMerge?.stage === 'awaiting_decision') worktree = finalWorktreeReceipt(worktree);
  const raw = (worktree as { agentMerge?: unknown }).agentMerge;
  let parsed: WorktreeAgentMergeInfo | undefined;
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    if (isWorktreeAgentMergeStatus(record.status)) {
      parsed = {
        status: record.status,
        ...parseAgentMergeFields(record, {
          ...(worktree.mergeCommit !== undefined ? { fallbackCommit: worktree.mergeCommit } : {}),
          allowMessageAlias: true,
          deriveCleanedFromCleanup: true,
        }),
      };
    }
  }
  if (worktree.acknowledgedWithoutProof) {
    if (!parsed) {
      return { status: 'merged', outcome: 'acknowledged', stage: 'complete', verified: false, keptWorktree: true };
    }
    const { decisionToken: _clearedToken, ...rest } = parsed;
    return {
      ...rest,
      status: 'merged',
      // Preserve explicit ai_covered distinction even if a host also sets acknowledgedWithoutProof as a delete guard.
      outcome: parsed.outcome === 'ai_covered' ? 'ai_covered' : 'acknowledged',
      stage: 'complete',
      verified: false,
      keptWorktree: true,
    };
  }
  return parsed;
}

export function resolveEffectiveOutcome(
  item: Pick<SessionSmartMergeItem, 'status' | 'outcome' | 'reason' | 'verified'>,
  worktree?: LocalAgentWorktreeInfo,
): SmartMergeOutcome | undefined {
  if (item.outcome === 'ai_covered') return 'ai_covered';
  if (worktree?.acknowledgedWithoutProof === true || item.outcome === 'acknowledged') {
    return 'acknowledged';
  }
  if (item.outcome) {
    if (item.verified === false && isVerifiedSmartMergeOutcome(item.outcome)) {
      return 'blocked';
    }
    return item.outcome;
  }
  if (item.status === 'processing') return undefined;
  if (worktree?.status === 'merged' && item.verified !== false && item.reason !== 'external_merge_unverified') {
    return item.reason === 'verified_external' || worktree.mergedVia === 'external'
      ? 'already_integrated'
      : 'newly_merged';
  }
  if (item.status === 'merged') {
    if (item.verified === false || item.reason === 'external_merge_unverified') {
      return 'blocked';
    }
    return item.reason === 'verified_external' || worktree?.mergedVia === 'external'
      ? 'already_integrated'
      : 'newly_merged';
  }
  if (item.reason === 'conflict') return 'conflict';
  if (item.reason === 'diverged' || item.reason === 'external_merge_unverified' || worktree?.reconcileState === 'diverged') {
    return 'diverged';
  }
  if (item.reason === 'skipped' || item.reason === 'user_skipped') return 'skipped';
  return 'blocked';
}

export function classifySmartMergeDisposition(
  item: Pick<SessionSmartMergeItem, 'status' | 'stage' | 'outcome' | 'reason' | 'verified'>,
  worktree: LocalAgentWorktreeInfo | undefined,
  queued: boolean,
  superseded: boolean,
): SmartMergeDisposition {
  if (superseded) return 'superseded';
  if (queued) return 'active';
  if (worktree?.status === 'discarded' || worktree?.status === 'handed_off') return 'closed';
  if (worktree?.status === 'merged' || worktree?.acknowledgedWithoutProof === true) return 'completed';
  if (item.stage === 'awaiting_decision') return 'exception';
  if (item.status === 'processing') return 'active';
  const outcome = resolveEffectiveOutcome(item, worktree);
  if (isCompletedSmartMergeOutcome(outcome)) return 'completed';
  if (outcome === 'skipped') return 'deferred';
  return 'exception';
}

/** True when a run's worktree is terminal/completed (including legacy acknowledgedWithoutProof and ai_covered). */
export function isRunWorktreeCompleted(run: LocalAgentRunSnapshot): boolean {
  const wt = run.worktree;
  if (!wt) return false;
  if (wt.status === 'merged') return true;
  if (wt.status !== 'active') return false;
  const runTurn = run.turns ?? 1;
  const info = readWorktreeAgentMerge(wt);
  const currentTurn = info?.turn === undefined || info.turn === runTurn;
  if (wt.acknowledgedWithoutProof === true && currentTurn) return true;
  if (!info || !currentTurn) return false;
  if (info.status === 'processing' || info.stage === 'awaiting_decision') return false;
  return isCompletedSmartMergeOutcome(resolveEffectiveOutcome(info, wt));
}

/** True when a settled run owns an active OpenCode single-file review-only worktree. */
export function hasReviewOnlyWorktree(
  run: LocalAgentRunSnapshot,
): run is LocalAgentRunSnapshot & { worktree: OpenCodeEditWorktreeInfo } {
  return !isLocalAgentRunLive(run.phase) && isOpenCodeEditWorktree(run.worktree) && run.worktree.status === 'active';
}

/** Canonical pending-worktree predicate shared across dock, activity badge/panel, tool views, and workbench filters. */
export function hasPendingWorktree(
  run: LocalAgentRunSnapshot,
): run is LocalAgentRunSnapshot & { worktree: LocalAgentWorktreeInfo } {
  if (isOpenCodeEditWorktree(run.worktree)) return false;
  const receipt = run.worktree?.agentMerge;
  const deferred = receipt?.turn === (run.turns ?? 1) && receipt?.outcome === 'skipped' && receipt.stage === 'complete';
  return !deferred && !isLocalAgentRunLive(run.phase) && run.worktree?.status === 'active' && !isRunWorktreeCompleted(run);
}

/** True when a run currently awaits merge across persisted state and accepted in-memory decision overlays. */
export function isRunPendingMerge(
  run: LocalAgentRunSnapshot,
  uiState = getSessionSmartMergeUiState(run.sessionId),
): run is LocalAgentRunSnapshot & { worktree: LocalAgentWorktreeInfo } {
  return hasPendingWorktree(run) && !isRunCompletedByDecisionOverlay(run, uiState);
}

/** True when an accepted in-memory decision overlay just completed this run ahead of the next SSE frame. */
export function isRunCompletedByDecisionOverlay(
  run: LocalAgentRunSnapshot,
  uiState: SessionSmartMergeUiState | undefined,
): boolean {
  const overlay = uiState?.decisionOverlays[run.runId];
  if (!overlay || !run.worktree) return false;
  const runTurn = run.turns ?? 1;
  if (overlay.item.turn !== runTurn && overlay.item.turn !== runTurn + 1) return false;
  const liveInfo = readWorktreeAgentMerge(run.worktree);
  const liveFingerprint = smartMergeReceiptFingerprint(liveInfo, run.worktree);
  if (liveFingerprint !== overlay.beforeFingerprint && liveInfo?.decisionToken !== overlay.replacedToken) {
    return false;
  }
  return overlay.item.status !== 'processing'
    && overlay.item.stage !== 'awaiting_decision'
    && (overlay.item.outcome === 'skipped' || isCompletedSmartMergeOutcome(resolveEffectiveOutcome(overlay.item)));
}

export function smartMergeReceiptFingerprint(
  info: WorktreeAgentMergeInfo | SessionSmartMergeItem | undefined,
  worktree?: LocalAgentWorktreeInfo,
): string {
  if (!info && !worktree) return '';
  return JSON.stringify([
    info?.batchId ?? '',
    info?.batchStartedAt ?? '',
    info?.turn ?? '',
    info?.status ?? '',
    info?.stage ?? '',
    info?.outcome ?? '',
    info?.reason ?? '',
    info?.commit ?? '',
    info?.targetBranch ?? '',
    info?.paths ?? [],
    info?.cleanup ?? '',
    info?.cleaned ?? '',
    info?.verified ?? '',
    info?.keptWorktree ?? '',
    info?.extraChanges ?? '',
    info?.updatedAt ?? '',
    info?.progress?.at(-1)?.at ?? '',
    info?.decisionToken ?? '',
    worktree?.status ?? '',
    worktree?.acknowledgedWithoutProof === true,
    info?.attempt, info?.stageAt,
  ]);
}

export function smartMergeBatchSignature(state: SessionSmartMergeState | undefined): string {
  if (!state) return '';
  const items = [...(state.items ?? [])]
    .sort((a, b) => a.runId.localeCompare(b.runId))
    .map(item => `${item.runId}:${smartMergeReceiptFingerprint(item)}`);
  return `${state.batchId ?? ''}|${state.batchStartedAt ?? ''}|${items.join('|')}`;
}

function indexSessionRuns(runs: readonly LocalAgentRunSnapshot[], sessionId: string): Map<string, LocalAgentRunSnapshot> {
  const map = new Map<string, LocalAgentRunSnapshot>();
  for (const run of runs) {
    if (run.sessionId === sessionId && !map.has(run.runId)) {
      map.set(run.runId, run);
    }
  }
  return map;
}

function toSessionItem(runId: string, turn: number, info: WorktreeAgentMergeInfo): SessionSmartMergeItem {
  return {
    ...info,
    runId,
    turn,
    status: info.status,
  };
}

/** Read the raw newest batch (plus carried-over open decisions) for a single session, even if terminal. */
export function readLatestSmartMergeBatch(
  runs: readonly LocalAgentRunSnapshot[],
  sessionId: string,
  uiState?: SessionSmartMergeUiState,
): SessionSmartMergeState | undefined {
  const scoped = normalizeSessionKey(sessionId);
  if (!scoped) return undefined;
  const groups = new Map<string, { id: string; rankAt: number; updatedAt: number; itemsByRun: Map<string, SessionSmartMergeItem> }>();

  for (const run of runs) {
    if (run.sessionId !== scoped) continue;
    const info = readWorktreeAgentMerge(run.worktree);
    const runTurn = run.turns ?? 1;
    const stamp = typeof info?.batchStartedAt === 'number' ? info.batchStartedAt : info?.updatedAt;
    if (!info?.batchId || typeof stamp !== 'number' || info.turn !== runTurn) continue;
    let group = groups.get(info.batchId);
    if (!group) {
      group = { id: info.batchId, rankAt: stamp, updatedAt: info.updatedAt ?? stamp, itemsByRun: new Map() };
      groups.set(info.batchId, group);
    } else if (typeof info.batchStartedAt === 'number' && info.batchStartedAt > group.rankAt) {
      group.rankAt = info.batchStartedAt;
    }
    const itemUpdatedAt = info.updatedAt ?? stamp;
    if (itemUpdatedAt > group.updatedAt) group.updatedAt = itemUpdatedAt;
    if (!group.itemsByRun.has(run.runId)) {
      group.itemsByRun.set(run.runId, toSessionItem(run.runId, runTurn, info));
    }
  }

  let latest: { id: string; rankAt: number; updatedAt: number; itemsByRun: Map<string, SessionSmartMergeItem> } | undefined;
  for (const group of groups.values()) {
    if (group.itemsByRun.size === 0) continue;
    if (
      !latest
      || group.rankAt > latest.rankAt
      || (group.rankAt === latest.rankAt && group.updatedAt > latest.updatedAt)
      || (group.rankAt === latest.rankAt && group.updatedAt === latest.updatedAt && group.id > latest.id)
    ) {
      latest = group;
    }
  }

  if (!latest) return undefined;
  const items = [...latest.itemsByRun.values()];
  const displayed = new Set(items.map(item => item.runId));
  for (const group of groups.values()) {
    if (group === latest) continue;
    for (const item of group.itemsByRun.values()) {
      if (displayed.has(item.runId)) continue;
      const overlay = uiState?.decisionOverlays[item.runId];
      const hasMatchingOverlay = overlay !== undefined && overlay.item.batchId === item.batchId;
      if (item.status === 'processing' || (item.stage === 'awaiting_decision' && item.status === 'needs_attention') || hasMatchingOverlay) {
        items.push(item);
        displayed.add(item.runId);
      }
    }
  }
  const hasProcessing = items.some(item => item.status === 'processing');
  return {
    sessionId: scoped,
    batchId: latest.id,
    batchStartedAt: latest.rankAt,
    updatedAt: latest.updatedAt,
    phase: hasProcessing ? 'processing' : 'result',
    items,
  };
}

/**
 * Recover the current session's latest actionable smart-merge batch from persisted/streamed snapshots.
 * Returns undefined when the batch is terminal-only (zero active items and zero unresolved exceptions)
 * so fresh mount/refresh/restart never reconstructs archived batches.
 */
export function latestSmartMerge(
  runs: readonly LocalAgentRunSnapshot[],
  sessionId: string,
): SessionSmartMergeState | undefined {
  const scoped = normalizeSessionKey(sessionId);
  if (!scoped) return undefined;
  const runById = indexSessionRuns(runs, scoped);
  const raw = readLatestSmartMergeBatch([...runById.values()], scoped);
  if (!raw?.items?.length) return undefined;
  const hasOpen = raw.items.some(item => {
    const wt = runById.get(item.runId)?.worktree;
    const disposition = classifySmartMergeDisposition(item, wt, false, false);
    return disposition === 'active' || disposition === 'exception';
  });
  return hasOpen ? raw : undefined;
}

function phaseLabel(info: WorktreeAgentMergeInfo, t: Translate) {
  if (info.status !== 'processing') return;
  const { reason, attempt } = info;
  if (reason === 'waiting_for_authorization' || reason === 'root_reviewing' || reason === 'waiting_for_root') return t(reason);
  if (info.stage === 'syncing_checkout') return t(syncInProgress(info) ? 'syncing_checkout' : 'mergeUnconfirmed');
  if (!attempt) return;
  switch (attempt.phase) {
    case 'queued': return t('wtSmartMergeStageQueued');
    case 'preflight': return t('mergePreflight');
    case 'sync': return t('mergesync');
    default: return [attempt.baseline && t('checkBaseline'), t(`mergeCheck${attempt.phase}`)].filter(Boolean).join(' · ');
  }
}

function attemptDetail(info: WorktreeAgentMergeInfo, t: Translate, inlinePaths = true) {
  if (info.reason === 'waiting_for_authorization') return t('mergeAuthorizeHint');
  if (!info.attempt || info.stage !== 'awaiting_decision') return;
  const { memberCount, phase } = info.attempt;
  const checks = info.progress?.findLast(event => Array.isArray(event.checks))?.checks;
  const failures = checks && safeChecks(checks);
  const failure = failures?.find(check => check.status === 'regression') ?? failures?.find(check => check.status !== 'passed');
  return [memberCount > 1 && t('mergeCombined', { count: memberCount }),
    (phase === 'preflight' || phase === 'queued') && t('mergeNotRun'),
    failure && info.reason === 'final_checks_failed' ? [failure.script, t(`check${failure.status}`), t(`check${failure.reason}`)].join(' · ')
      : agentMergeReason(safeMergeReason(info.reason) ?? 'integration_failed', t),
    inlinePaths && safeMergeReason(info.reason) === 'checkout_conflict' && info.paths?.map(path => JSON.stringify(path)).join(' · '),
  ].filter(Boolean).join(' ');
}

export function smartMergeStageLabel(stage: SmartMergeStage | undefined, t: Translate): string | undefined {
  switch (stage) {
    case 'checking': return t('wtSmartMergeStageChecking');
    case 'reviewing': return t('wtSmartMergeStageReviewing');
    case 'syncing_checkout': return t('mergesync');
    case 'merging': return t('wtSmartMergeStageMerging');
    case 'awaiting_decision': return t('wtSmartMergeStageAwaitingDecision');
    case 'resolving': return t('wtSmartMergeStageResolving');
    case 'complete': return t('wtSmartMergeStageComplete');
    default: return undefined;
  }
}

export function smartMergeOutcomeLabel(outcome: SmartMergeOutcome | undefined, t: Translate): string | undefined {
  switch (outcome) {
    case 'already_integrated': return t('wtSmartMergeOutcomeAlreadyIntegrated');
    case 'newly_merged': return t('wtSmartMergeOutcomeNewlyMerged');
    case 'ai_covered': return t('wtSmartMergeOutcomeAiCovered');
    case 'acknowledged': return t('wtSmartMergeOutcomeAcknowledged');
    case 'conflict': return t('wtSmartMergeOutcomeConflict');
    case 'diverged': return t('wtSmartMergeOutcomeDiverged');
    case 'skipped': return t('wtSmartMergeOutcomeSkipped');
    case 'blocked': return t('wtSmartMergeOutcomeBlocked');
    default: return undefined;
  }
}

function listSeparator(t: Translate): string {
  return t('language') === 'zh' ? '，' : ', ';
}

function zeroSummaryCounts(): Omit<SessionSmartMergeSummary, 'kind' | 'tone' | 'text' | 'detail'> {
  return {
    mergedCount: 0,
    newlyMergedCount: 0,
    alreadyIntegratedCount: 0,
    aiCoveredCount: 0,
    acknowledgedCount: 0,
    skippedCount: 0,
    attentionCount: 0,
    processingCount: 0,
    awaitingDecisionCount: 0,
  };
}

function formatCompletionSummary(notice: SessionSmartMergeCompletionNotice, t: Translate): SessionSmartMergeSummary {
  const counts = {
    mergedCount: notice.gitVerifiedCount,
    newlyMergedCount: notice.newlyMergedCount,
    alreadyIntegratedCount: notice.alreadyIntegratedCount,
    aiCoveredCount: notice.aiCoveredCount,
    acknowledgedCount: notice.acknowledgedCount,
    skippedCount: notice.skippedCount,
    attentionCount: 0,
    processingCount: 0,
    awaitingDecisionCount: 0,
  };
  if (notice.totalCount === 0) {
    return { kind: 'empty', tone: 'neutral', text: t('wtSmartMergeSummaryEmpty'), ...counts };
  }
  if (notice.completedCount > 0 && notice.skippedCount === 0) {
    return {
      kind: 'merged',
      tone: 'success',
      text: notice.targetBranch
        ? t('wtSmartMergeCompleteHandledBranch', { count: notice.completedCount, branch: notice.targetBranch })
        : t('wtSmartMergeCompleteHandled', { count: notice.completedCount }),
      ...counts,
    };
  }
  if (notice.completedCount > 0 && notice.skippedCount > 0) {
    return {
      kind: 'deferred',
      tone: 'neutral',
      text: notice.targetBranch
        ? t('wtSmartMergeCompleteMixedDeferredBranch', {
          completed: notice.completedCount,
          skipped: notice.skippedCount,
          branch: notice.targetBranch,
        })
        : t('wtSmartMergeCompleteMixedDeferred', {
          completed: notice.completedCount,
          skipped: notice.skippedCount,
        }),
      ...counts,
    };
  }
  if (notice.skippedCount > 0) {
    return {
      kind: 'deferred',
      tone: 'neutral',
      text: t('wtSmartMergeCompleteDeferredOnly', { skipped: notice.skippedCount }),
      ...counts,
    };
  }
  return {
    kind: 'empty',
    tone: 'neutral',
    text: t('wtSmartMergeCompleteClosedOnly', { count: notice.closedCount }),
    ...counts,
  };
}

export function formatSessionSmartMergeSummary(
  state: SessionSmartMergeState | undefined,
  t: Translate,
): SessionSmartMergeSummary | undefined {
  if (!state || state.phase === 'submitting') return undefined;
  if (state.phase === 'error') {
    const reason = agentMergeReason(state.error?.trim() || 'smart_merge_failed', t);
    return { kind: 'error', tone: 'error', text: t('wtSmartMergeFailed', { reason }), ...zeroSummaryCounts() };
  }
  const items = state.items ?? [];
  if (state.phase === 'processing' && items.length === 0) {
    return { kind: 'processing', tone: 'info', text: t('wtSmartMergeAlreadyProcessing'), ...zeroSummaryCounts() };
  }
  const analyzed = analyzeBatchEntries(
    items.map(item => ({ item, queued: false, fromLiveSnapshot: false })),
    state.batchId,
    new Map(),
    undefined,
  );
  const { counts } = analyzed;
  const reasons = new Set<string>();
  for (const entry of analyzed.resolved) {
    if (entry.disposition === 'exception' && entry.item.reason) {
      reasons.add(sanitizeSmartMergeErrorText(agentMergeReason(entry.item.reason, t), entry.rawToken));
    }
  }
  const detail = reasons.size > 0 ? [...reasons].join(' · ') : undefined;
  const summaryCounts = {
    mergedCount: counts.gitVerifiedCount,
    newlyMergedCount: counts.newlyMergedCount,
    alreadyIntegratedCount: counts.alreadyIntegratedCount,
    aiCoveredCount: counts.aiCoveredCount,
    acknowledgedCount: counts.acknowledgedCount,
    skippedCount: counts.skippedCount,
    attentionCount: counts.exceptionCount,
    processingCount: counts.activeCount,
    awaitingDecisionCount: counts.awaitingDecisionCount,
  };

  if (counts.activeCount > 0) {
    return {
      kind: 'processing',
      tone: 'info',
      text: t('wtSmartMergeRunning', { count: counts.activeCount }),
      ...(detail ? { detail } : {}),
      ...summaryCounts,
    };
  }
  if (counts.exceptionCount > 0) {
    const parts: string[] = [];
    if (counts.gitVerifiedCount > 0) parts.push(t('wtSmartMergeSummaryVerified', { count: counts.gitVerifiedCount }));
    if (counts.aiCoveredCount > 0) parts.push(t('wtSmartMergeSummaryAiCovered', { count: counts.aiCoveredCount }));
    if (counts.acknowledgedCount > 0) parts.push(t('wtSmartMergeSummaryAck', { count: counts.acknowledgedCount }));
    if (counts.skippedCount > 0) parts.push(t('wtSmartMergeSummarySkipped', { count: counts.skippedCount }));
    parts.push(t('wtSmartMergeSummaryAttention', { count: counts.exceptionCount }));
    const onlySimpleMixed = counts.aiCoveredCount === 0 && counts.acknowledgedCount === 0 && counts.skippedCount === 0;
    return {
      kind: counts.completedCount > 0 ? 'mixed' : 'needs_attention',
      tone: counts.conflictCount > 0 || counts.divergedCount > 0 ? 'warning' : 'error',
      text: onlySimpleMixed && counts.gitVerifiedCount > 0
        ? t('wtSmartMergeSummaryMixed', { merged: counts.gitVerifiedCount, attention: counts.exceptionCount })
        : parts.join(listSeparator(t)),
      ...(detail ? { detail } : {}),
      ...summaryCounts,
    };
  }
  return formatCompletionSummary(
    buildCompletionNoticeFromCounts('summary', state.batchId, counts, analyzed.targetBranch, analyzed.singleCommit, 0),
    t,
  );
}

interface RawBatchEntry {
  item: SessionSmartMergeItem;
  queued: boolean;
  fromLiveSnapshot: boolean;
}

interface ResolvedBatchEntry {
  item: SessionSmartMergeItem;
  liveRun: LocalAgentRunSnapshot | undefined;
  liveWorktree: LocalAgentWorktreeInfo | undefined;
  itemBatchId: string | undefined;
  effectiveStage: SmartMergeStage | undefined;
  outcome: SmartMergeOutcome | undefined;
  disposition: SmartMergeDisposition;
  queued: boolean;
  isAwaitingDecision: boolean;
  rawToken: string | undefined;
  decisionToken: string | undefined;
  targetBranch: string | undefined;
  allowedActions: readonly SmartMergeDecisionAction[];
  decisionKind: 'conflict' | 'diverged' | 'blocked' | undefined;
  unsupported: readonly string[] | undefined;
  sourceFingerprint: string;
}

interface BatchCounts {
  spotCheckCount: number;
  totalCount: number;
  disposedCount: number;
  completedCount: number;
  gitVerifiedCount: number;
  newlyMergedCount: number;
  alreadyIntegratedCount: number;
  aiCoveredCount: number;
  acknowledgedCount: number;
  skippedCount: number;
  closedCount: number;
  conflictCount: number;
  divergedCount: number;
  blockedCount: number;
  activeCount: number;
  exceptionCount: number;
  awaitingDecisionCount: number;
  actionableDecisionCount: number;
}

function analyzeBatchEntries(
  rawEntries: readonly RawBatchEntry[],
  activeBatchId: string | undefined,
  runById: ReadonlyMap<string, LocalAgentRunSnapshot>,
  uiState: SessionSmartMergeUiState | undefined,
): {
  resolved: ResolvedBatchEntry[];
  counts: BatchCounts;
  targetBranch?: string;
  singleCommit?: string;
} {
  const resolved: ResolvedBatchEntry[] = [];
  const targetBranches = new Set<string>();
  const newlyMergedCommits: string[] = [];
  const counts: BatchCounts = {
    spotCheckCount: 0,
    totalCount: 0,
    disposedCount: 0,
    completedCount: 0,
    gitVerifiedCount: 0,
    newlyMergedCount: 0,
    alreadyIntegratedCount: 0,
    aiCoveredCount: 0,
    acknowledgedCount: 0,
    skippedCount: 0,
    closedCount: 0,
    conflictCount: 0,
    divergedCount: 0,
    blockedCount: 0,
    activeCount: 0,
    exceptionCount: 0,
    awaitingDecisionCount: 0,
    actionableDecisionCount: 0,
  };

  const exceptions = new Set<string>(), spotChecks = new Set<string>();
  for (const entry of rawEntries) {
    const liveRun = runById.get(entry.item.runId);
    const liveWorktree = liveRun?.worktree;
    const liveAgentMerge = readWorktreeAgentMerge(liveWorktree);
    let item = entry.item;
    let queued = entry.queued;
    const itemBatchId = item.batchId ?? activeBatchId;
    const staleTurn = liveRun !== undefined && (liveRun.turns ?? 1) !== item.turn;
    const movedToNewerBatch = !entry.fromLiveSnapshot
      && !queued
      && itemBatchId !== undefined
      && liveAgentMerge?.batchId !== undefined
      && liveAgentMerge.batchId !== itemBatchId;

    if (
      !entry.fromLiveSnapshot
      && !staleTurn
      && !queued
      && liveAgentMerge !== undefined
      && liveAgentMerge.turn === item.turn
      && itemBatchId !== undefined
      && liveAgentMerge.batchId === itemBatchId
    ) {
      item = toSessionItem(item.runId, item.turn, liveAgentMerge);
    }

    const overlay = !staleTurn && !movedToNewerBatch ? uiState?.decisionOverlays[item.runId] : undefined;
    let usingOverlay = false;
    const overlayTurnMatches = overlay !== undefined
      && (overlay.item.turn === item.turn || (overlay.item.turn === item.turn + 1 && overlay.item.batchId === itemBatchId));
    if (overlay && overlayTurnMatches && (!itemBatchId || !overlay.item.batchId || overlay.item.batchId === itemBatchId)) {
      const liveMatchesBatch = liveAgentMerge !== undefined
        && (liveAgentMerge.turn === item.turn || liveAgentMerge.turn === overlay.item.turn)
        && (!itemBatchId || liveAgentMerge.batchId === itemBatchId);
      const liveFingerprint = smartMergeReceiptFingerprint(liveAgentMerge, liveWorktree);
      const liveAdvanced = liveWorktree?.acknowledgedWithoutProof === true
        || (liveMatchesBatch && liveFingerprint !== overlay.beforeFingerprint && liveAgentMerge.decisionToken !== overlay.replacedToken);
      if (!liveAdvanced) {
        item = overlay.item;
        queued = false;
        usingOverlay = true;
      }
    }

    const superseded = staleTurn || movedToNewerBatch;
    // Mutating actions require a matching live session snapshot exposing awaiting_decision + batchId + opaque decisionToken.
    const hostAllowsCurrentDecision = !superseded
      && !queued
      && !usingOverlay
      && liveRun !== undefined
      && !isLocalAgentRunLive(liveRun.phase)
      && liveWorktree?.status === 'active'
      && liveWorktree.acknowledgedWithoutProof !== true
      && liveAgentMerge !== undefined
      && liveAgentMerge.turn === item.turn
      && liveAgentMerge.stage === 'awaiting_decision'
      && itemBatchId !== undefined
      && liveAgentMerge.batchId === itemBatchId
      && isOpaqueToken(liveAgentMerge.decisionToken)
      && liveAgentMerge.decisionToken === item.decisionToken;

    const rawToken = hostAllowsCurrentDecision && isOpaqueToken(item.decisionToken) ? item.decisionToken : undefined;
    const tokenInvalidated = rawToken !== undefined && uiState?.invalidatedTokens[item.runId]?.includes(rawToken) === true;
    const decisionToken = tokenInvalidated ? undefined : rawToken;
    const effectiveStage = superseded ? 'complete' : item.stage;
    const worktreeForOutcome = superseded || (!entry.fromLiveSnapshot && !queued && liveAgentMerge?.batchId !== itemBatchId && liveWorktree?.status === 'active' && liveWorktree.acknowledgedWithoutProof !== true)
      ? undefined
      : liveWorktree;
    const outcome = resolveEffectiveOutcome(item, worktreeForOutcome);
    const disposition = classifySmartMergeDisposition(
      { ...item, ...(effectiveStage ? { stage: effectiveStage } : {}), ...(outcome ? { outcome } : {}) },
      worktreeForOutcome,
      queued,
      superseded,
    );
    const isAwaitingDecision = disposition === 'exception' && effectiveStage === 'awaiting_decision';
    const baseActions: SmartMergeDecisionAction[] = isAwaitingDecision && itemBatchId && decisionToken
      ? outcome === 'conflict'
        ? ['resolve', 'skip']
        : ['skip']
      : [];
    const unsupportedKey = decisionToken ? `${item.runId}\0${decisionToken}` : '';
    const unsupported = unsupportedKey ? uiState?.unsupportedActions[unsupportedKey] : undefined;
    const allowedActions = unsupported?.includes('*')
      ? []
      : unsupported
        ? baseActions.filter(action => !unsupported.includes(action))
        : baseActions;
    const decisionKind = allowedActions.length > 0
      ? outcome === 'conflict' || outcome === 'diverged'
        ? outcome
        : 'blocked'
      : undefined;
    const targetBranch = item.targetBranch ?? (!superseded && liveWorktree?.agentMerge ? liveWorktree.agentMerge.targetBranch ?? 'main' : undefined);
    if (targetBranch && disposition !== 'superseded') targetBranches.add(targetBranch);

    if (disposition !== 'superseded') {
      counts.totalCount++;
      const key = item.attempt?.id ?? item.runId;
      if (needsMergeSpotCheck(item.progress)) spotChecks.add(key);
      counts.spotCheckCount = spotChecks.size;
      if (disposition === 'active') {
        counts.activeCount++;
      } else if (disposition === 'exception') {
        if (!exceptions.has(key)) {
          exceptions.add(key);
          counts.exceptionCount++;
          if (outcome === 'conflict') counts.conflictCount++;
          else if (outcome === 'diverged') counts.divergedCount++;
          else counts.blockedCount++;
        }
        if (isAwaitingDecision) counts.awaitingDecisionCount++;
        if (allowedActions.length > 0) counts.actionableDecisionCount++;
      } else if (disposition === 'completed') {
        counts.disposedCount++;
        counts.completedCount++;
        if (outcome === 'newly_merged') {
          counts.newlyMergedCount++;
          counts.gitVerifiedCount++;
          if (item.commit) newlyMergedCommits.push(item.commit);
        } else if (outcome === 'already_integrated') {
          counts.alreadyIntegratedCount++;
          counts.gitVerifiedCount++;
        } else if (outcome === 'ai_covered') {
          counts.aiCoveredCount++;
        } else {
          counts.acknowledgedCount++;
        }
      } else if (disposition === 'deferred') {
        counts.disposedCount++;
        counts.skippedCount++;
      } else if (disposition === 'closed') {
        counts.disposedCount++;
        counts.closedCount++;
      }
    }

    resolved.push({
      item,
      liveRun,
      liveWorktree,
      itemBatchId,
      effectiveStage,
      outcome,
      disposition,
      queued,
      isAwaitingDecision,
      rawToken,
      decisionToken,
      targetBranch,
      allowedActions,
      decisionKind,
      unsupported,
      sourceFingerprint: smartMergeReceiptFingerprint(item, liveWorktree),
    });
  }

  const targetBranch = targetBranches.size === 1 ? [...targetBranches][0] : undefined;
  const singleCommit = newlyMergedCommits.length === 1 ? newlyMergedCommits[0] : undefined;
  return {
    resolved,
    counts,
    ...(targetBranch ? { targetBranch } : {}),
    ...(singleCommit ? { singleCommit } : {}),
  };
}

function unbatchedProcessingItems(
  runs: readonly LocalAgentRunSnapshot[],
  sessionId: string,
): SessionSmartMergeItem[] {
  const out: SessionSmartMergeItem[] = [];
  for (const run of runs) {
    if (run.sessionId !== sessionId || run.worktree?.status !== 'active') continue;
    const info = readWorktreeAgentMerge(run.worktree);
    if (!info || info.batchId || info.status !== 'processing') continue;
    const runTurn = run.turns ?? 1;
    if (info.turn !== undefined && info.turn !== runTurn) continue;
    out.push(toSessionItem(run.runId, runTurn, info));
  }
  return out;
}

function isStreamedAheadOfPrevious(
  streamed: SessionSmartMergeState | undefined,
  local: SessionSmartMergeState,
): streamed is SessionSmartMergeState {
  if (!streamed) return false;
  if (local.previousBatchId === undefined) return true;
  if (streamed.batchId !== local.previousBatchId) return true;
  return smartMergeBatchSignature(streamed) !== (local.previousBatchSignature ?? '');
}

function pickNewerBatchSource(
  local: SessionSmartMergeState | undefined,
  streamed: SessionSmartMergeState | undefined,
): 'local' | 'streamed' | 'merge' | 'none' {
  if (!local && !streamed) return 'none';
  if (!local) return 'streamed';
  if (!streamed) return 'local';
  if (local.phase === 'submitting') {
    return isStreamedAheadOfPrevious(streamed, local) ? 'merge' : 'local';
  }
  if (local.phase === 'error') {
    return isStreamedAheadOfPrevious(streamed, local) ? 'streamed' : 'local';
  }
  if (local.batchId && streamed.batchId === local.batchId) return 'merge';
  if (local.batchId && streamed.batchId && local.batchId !== streamed.batchId) {
    if (local.batchStartedAt !== undefined && streamed.batchStartedAt !== undefined) {
      if (streamed.batchStartedAt > local.batchStartedAt) return 'streamed';
      if (streamed.batchStartedAt < local.batchStartedAt) return 'local';
    }
    return streamed.updatedAt > local.updatedAt ? 'streamed' : 'local';
  }
  return isStreamedAheadOfPrevious(streamed, local) ? 'streamed' : 'local';
}

function exceptionNextStep(
  outcome: SmartMergeOutcome | undefined,
  reason: string | undefined,
  decisionKind: 'conflict' | 'diverged' | 'blocked' | undefined,
  targetBranch: string | undefined,
  t: Translate,
): string {
  if (decisionKind === 'conflict') {
    return targetBranch
      ? t('wtSmartMergeConflictConsentBranch', { branch: targetBranch })
      : t('wtSmartMergeConflictConsent');
  }
  if (decisionKind === 'diverged') {
    return targetBranch
      ? t('wtSmartMergeDivergedNoticeBranch', { branch: targetBranch })
      : t('wtSmartMergeDivergedNotice');
  }
  if (reason === 'final_checks_failed') return t('mergeCheckNext');
  if (reason === 'checkout_sync_pending') return t('mergeWaitSyncHint');
  if (reason === 'overlapping_changes') return t('wtSmartMergeNextOverlap');
  if (reason === 'target_dirty' || reason?.startsWith('checkout_conflict:')) return t('wtSmartMergeNextTargetDirty');
  if (reason === 'check_definition_changed') return t('checkdefinition_changed');
  if (reason === 'owner_unavailable' || reason === 'target_write_denied' || reason === 'resolver_authority_changed') {
    return t('wtSmartMergeNextOwner');
  }
  if (reason === 'owner_model_unavailable' || reason === 'review_route_changed' || reason === 'unsupported_reviewer') {
    return t('wtSmartMergeNextModel');
  }
  if (
    reason === 'snapshot_changed'
    || reason === 'checkout_changed'
    || reason === 'target_changed'
    || reason === 'turn_changed'
    || reason === 'run_changed'
    || reason === 'task_context_changed'
    || reason === 'decision_stale'
  ) {
    return t('wtSmartMergeNextRecheck');
  }
  if (
    reason === 'turn_check_failed'
    || reason === 'repository_checks_required'
    || reason === 'diff_check_failed'
    || reason === 'invalid_review'
    || reason === 'ungrounded_review'
    || reason === 'task_context_incomplete'
    || reason === 'review_input_too_large'
    || reason === 'diff_requires_manual_review'
  ) {
    return t('wtSmartMergeNextChecks');
  }
  if (reason === 'run_ineligible') return t('wtSmartMergeNextIneligible');
  if (reason === 'review_interrupted') return t('wtSmartMergeNextRetryManual');
  if (decisionKind === 'blocked') return t('wtSmartMergeBlockedDecisionNotice');
  if (outcome === 'conflict' || outcome === 'diverged') return t('wtSmartMergeNextInspectResolve');
  return t('wtSmartMergeNextInspectResolve');
}

function completionNoticeView(
  notice: SessionSmartMergeCompletionNotice,
  t: Translate,
): SmartMergeWorkflowView {
  return {
    kind: 'complete_notice',
    batchKey: notice.batchKey,
    ...(notice.batchId ? { batchId: notice.batchId } : {}),
    phase: 'complete_notice',
    ...(notice.targetBranch ? { targetBranch: notice.targetBranch } : {}),
    spotCheckCount: notice.spotCheckCount,
    totalCount: notice.totalCount,
    disposedCount: notice.completedCount + notice.skippedCount + notice.closedCount,
    completedCount: notice.completedCount,
    gitVerifiedCount: notice.gitVerifiedCount,
    newlyMergedCount: notice.newlyMergedCount,
    alreadyIntegratedCount: notice.alreadyIntegratedCount,
    aiCoveredCount: notice.aiCoveredCount,
    acknowledgedCount: notice.acknowledgedCount,
    skippedCount: notice.skippedCount,
    closedCount: notice.closedCount,
    conflictCount: 0,
    divergedCount: 0,
    blockedCount: 0,
    activeCount: 0,
    exceptionCount: 0,
    awaitingDecisionCount: 0,
    actionableDecisionCount: 0,
    hasActiveItems: false,
    summary: formatCompletionSummary(notice, t),
    completionNotice: notice,
    detailsExpanded: false,
    canToggleDetails: false,
    canDismiss: true,
    dismissed: false,
    rows: [],
  };
}

export function buildSessionSmartMergeWorkflow(params: {
  sessionId: string | undefined;
  runs: readonly LocalAgentRunSnapshot[];
  localState: SessionSmartMergeState | undefined;
  uiState: SessionSmartMergeUiState | undefined;
  t: Translate;
  canInspectRun: boolean;
  now?: number;
}): SmartMergeWorkflowView | undefined {
  const sessionId = normalizeSessionKey(params.sessionId);
  if (!sessionId) return undefined;
  const { localState, uiState, t, canInspectRun } = params;
  const now = params.now ?? Date.now();
  const runById = indexSessionRuns(params.runs, sessionId);
  const scopedRuns = [...runById.values()];

  const rawStreamed = readLatestSmartMergeBatch(scopedRuns, sessionId, uiState);
  const streamedOpen = rawStreamed
    && analyzeBatchEntries(
      (rawStreamed.items ?? []).map(item => ({ item, queued: false, fromLiveSnapshot: true })),
      rawStreamed.batchId,
      runById,
      uiState,
    );
  const streamed = rawStreamed
    && streamedOpen
    && (
      streamedOpen.counts.activeCount > 0
      || streamedOpen.counts.exceptionCount > 0
      || (localState?.phase === 'submitting' && isStreamedAheadOfPrevious(rawStreamed, localState))
    )
    ? rawStreamed
    : undefined;

  const activeCompletionNotice = uiState?.completionNotice && uiState.completionNotice.expiresAt > now
    ? uiState.completionNotice
    : undefined;

  const seedById = new Map<string, SessionSmartMergeSeedItem>();
  for (const seed of localState?.seedItems ?? []) {
    if (!seedById.has(seed.runId)) seedById.set(seed.runId, seed);
  }

  const source = pickNewerBatchSource(localState, streamed);
  let activeBatchId: string | undefined;
  let batchKey: string;
  let isError = false;
  let isSubmitting = localState?.phase === 'submitting';
  const rawEntries: RawBatchEntry[] = [];

  if (source === 'none') {
    const unbatched = unbatchedProcessingItems(scopedRuns, sessionId);
    if (unbatched.length === 0) {
      return activeCompletionNotice ? completionNoticeView(activeCompletionNotice, t) : undefined;
    }
    for (const item of unbatched) {
      rawEntries.push({ item, queued: false, fromLiveSnapshot: true });
    }
    batchKey = `processing:${unbatched.map(item => `${item.runId}:${item.turn}`).sort().join(',')}`;
  } else if (source === 'local' && localState) {
    if (localState.phase === 'error') {
      isError = true;
      isSubmitting = false;
      batchKey = `error:${localState.updatedAt}`;
    } else if (localState.phase === 'submitting') {
      const seen = new Set<string>();
      for (const seed of localState.seedItems ?? []) {
        if (seen.has(seed.runId)) continue;
        seen.add(seed.runId);
        rawEntries.push({ item: { runId: seed.runId, turn: seed.turn, ...(seed.targetBranch && { targetBranch: seed.targetBranch }), status: 'processing' }, queued: true, fromLiveSnapshot: false });
      }
      batchKey = `submitting:${localState.updatedAt}`;
    } else {
      activeBatchId = localState.batchId;
      const seen = new Set<string>();
      for (const item of localState.items ?? []) {
        if (seen.has(item.runId)) continue;
        seen.add(item.runId);
        rawEntries.push({ item, queued: false, fromLiveSnapshot: false });
      }
      batchKey = activeBatchId ? `batch:${activeBatchId}` : `result:${localState.updatedAt}`;
    }
  } else if (source === 'streamed' && streamed) {
    isSubmitting = false;
    activeBatchId = streamed.batchId;
    for (const item of streamed.items ?? []) {
      rawEntries.push({ item, queued: false, fromLiveSnapshot: true });
    }
    batchKey = activeBatchId ? `batch:${activeBatchId}` : `streamed:${streamed.updatedAt}`;
  } else if (localState && streamed) {
    activeBatchId = streamed.batchId ?? localState.batchId;
    const streamedById = new Map<string, SessionSmartMergeItem>();
    for (const item of streamed.items ?? []) streamedById.set(item.runId, item);
    const seen = new Set<string>();
    if (localState.phase === 'submitting') {
      for (const seed of localState.seedItems ?? []) {
        if (seen.has(seed.runId)) continue;
        seen.add(seed.runId);
        const liveItem = streamedById.get(seed.runId);
        rawEntries.push(
          liveItem
            ? { item: liveItem, queued: false, fromLiveSnapshot: true }
            : { item: { runId: seed.runId, turn: seed.turn, ...(seed.targetBranch && { targetBranch: seed.targetBranch }), status: 'processing', ...(activeBatchId ? { batchId: activeBatchId } : {}) }, queued: true, fromLiveSnapshot: false },
        );
      }
    } else {
      for (const localItem of localState.items ?? []) {
        if (seen.has(localItem.runId)) continue;
        seen.add(localItem.runId);
        const liveItem = streamedById.get(localItem.runId);
        rawEntries.push(
          liveItem && liveItem.turn === localItem.turn
            ? { item: liveItem, queued: false, fromLiveSnapshot: true }
            : { item: localItem, queued: false, fromLiveSnapshot: false },
        );
      }
    }
    for (const item of streamed.items ?? []) {
      if (seen.has(item.runId)) continue;
      seen.add(item.runId);
      rawEntries.push({ item, queued: false, fromLiveSnapshot: true });
    }
    batchKey = activeBatchId ? `batch:${activeBatchId}` : `result:${localState.updatedAt}`;
  } else {
    return activeCompletionNotice ? completionNoticeView(activeCompletionNotice, t) : undefined;
  }

  if (isError && localState) {
    return {
      kind: 'error',
      batchKey,
      phase: 'error',
      spotCheckCount: 0,
      totalCount: 0,
      disposedCount: 0,
      completedCount: 0,
      gitVerifiedCount: 0,
      newlyMergedCount: 0,
      alreadyIntegratedCount: 0,
      aiCoveredCount: 0,
      acknowledgedCount: 0,
      skippedCount: 0,
      closedCount: 0,
      conflictCount: 0,
      divergedCount: 0,
      blockedCount: 0,
      activeCount: 0,
      exceptionCount: 0,
      awaitingDecisionCount: 0,
      actionableDecisionCount: 0,
      hasActiveItems: false,
      summary: formatSessionSmartMergeSummary(localState, t)!,
      detailsExpanded: false,
      canToggleDetails: false,
      canDismiss: true,
      dismissed: uiState?.dismissedBatchKey === batchKey,
      rows: [],
    };
  }

  const analyzed = analyzeBatchEntries(rawEntries, activeBatchId, runById, uiState);
  const { counts } = analyzed;

  // Never render a terminal-only inbox card; fall back only to an unexpired live-transition toast.
  if (!isSubmitting && counts.activeCount === 0 && counts.exceptionCount === 0) {
    return activeCompletionNotice ? completionNoticeView(activeCompletionNotice, t) : undefined;
  }

  const rows: SmartMergeWorkflowRow[] = [];
  const shownFailures = new Set<string>();
  for (const entry of analyzed.resolved) {
    if (entry.disposition !== 'active' && entry.disposition !== 'exception') continue;
    const { item, liveRun, liveWorktree, itemBatchId, effectiveStage, outcome, queued, isAwaitingDecision } = entry;
    const isActive = entry.disposition === 'active';
    const title = liveRun?.description.trim() || seedById.get(item.runId)?.title || item.runId;
    const checkoutConflict = safeMergeReason(item.reason) === 'checkout_conflict';
    const paths = item.paths ?? [];
    const pathKey = `${batchKey}:${item.runId}:${item.turn}`;
    const submittingAction = uiState?.activeDecisions[item.runId]?.action;
    const savedNotice = uiState?.decisionNotices[item.runId];
    const notice = savedNotice && (
      savedNotice.sourceFingerprint === entry.sourceFingerprint
      || (savedNotice.kind === 'stale' && !entry.decisionToken)
      || (savedNotice.kind === 'unsupported' && entry.unsupported !== undefined)
    )
      ? savedNotice
      : undefined;

    const waiting = item.progress?.at(-1)?.step === 'waiting';
    const group = !isActive && item.attempt && item.attempt.memberCount > 1 ? item.attempt.id : undefined;
    const sharedFailure = !!group && shownFailures.has(group);
    if (group) shownFailures.add(group);
    const phase = phaseLabel(item, t);
    const stageLabel = phase ?? (waiting ? t('mergewaiting') : queued
      ? t('wtSmartMergeStageQueued')
      : isActive
        ? smartMergeStageLabel(effectiveStage, t) ?? t('wtSmartMergeStageProcessing')
        : isAwaitingDecision
          ? t('wtSmartMergeStageAwaitingDecision')
          : undefined);
    const outcomeLabel = group ? t('mergeParticipant') : !isActive && !waiting ? smartMergeOutcomeLabel(outcome, t) : undefined;
    const tone: SmartMergeTone = queued || waiting
      ? 'neutral'
      : isActive
        ? 'info'
        : outcome === 'conflict' || outcome === 'diverged'
          ? 'warning'
          : 'error';
    const reasonText = attemptDetail(item, t, false) ?? (item.reason && !phase
      && !(outcome === 'conflict' && item.reason === 'conflict')
      && !(outcome === 'diverged' && item.reason === 'diverged')
      ? sanitizeSmartMergeErrorText(agentMergeReason(item.reason, t), entry.rawToken)
      : undefined);
    const nextStepText = !isActive && !waiting && item.reason !== 'auto_merge_disabled' && !checkoutConflict
      ? needsOpenCodeSmartMerge(liveWorktree) && !entry.decisionKind
        ? t('wtNativeSmartRequired')
        : exceptionNextStep(outcome, item.reason, entry.decisionKind, entry.targetBranch, t)
      : undefined;

    rows.push({
      ...(item.attempt && { attempt: item.attempt }),
      ...(item.stageAt && { stageAt: item.stageAt }),
      ...(sharedFailure && { sharedFailure }),
      ...(item.progress && { progress: item.progress, repairRounds: item.repairRounds ?? 0 }),
      runId: item.runId,
      turn: item.turn,
      title,
      status: item.status,
      disposition: entry.disposition,
      queued,
      active: isActive,
      verified: false,
      ...(itemBatchId ? { batchId: itemBatchId } : {}),
      ...(effectiveStage ? { stage: effectiveStage } : {}),
      ...(stageLabel ? { stageLabel } : {}),
      ...(outcome ? { outcome } : {}),
      ...(outcomeLabel ? { outcomeLabel } : {}),
      tone,
      ...(item.reason ? { reason: item.reason } : {}),
      ...(!sharedFailure && reasonText ? { reasonText } : {}),
      ...(!sharedFailure && nextStepText ? { nextStepText } : {}),
      ...(item.commit ? { commit: item.commit } : {}),
      ...(entry.targetBranch ? { targetBranch: entry.targetBranch } : {}),
      paths: sharedFailure ? [] : paths,
      pathsExpanded: !sharedFailure && paths.length > 0 && (uiState?.expandedPaths[pathKey] ?? checkoutConflict),
      keptWorktree: !isActive && liveWorktree?.status !== 'discarded',
      extraChanges: item.extraChanges === true,
      canInspect: canInspectRun && liveRun !== undefined && liveWorktree !== undefined,
      ...(entry.decisionKind ? { decisionKind: entry.decisionKind } : {}),
      allowedActions: entry.allowedActions,
      ...(entry.decisionKind && entry.decisionToken ? { decisionToken: entry.decisionToken } : {}),
      ...(submittingAction ? { submittingAction } : {}),
      ...(notice ? { notice } : {}),
      sourceFingerprint: entry.sourceFingerprint,
    });
  }

  const hasActiveDecisionsInFlight = rows.some(row => row.submittingAction !== undefined);
  const hasActiveItems = isSubmitting || counts.activeCount > 0 || hasActiveDecisionsInFlight;
  const allQueued = isSubmitting && rows.every(row => row.queued);
  const phase: SmartMergeWorkflowView['phase'] = allQueued
    ? 'submitting'
    : hasActiveItems
      ? 'processing'
      : counts.actionableDecisionCount > 0 || counts.awaitingDecisionCount > 0
        ? 'awaiting_decision'
        : 'attention';
  const kind: SmartMergeWorkflowView['kind'] = hasActiveItems ? 'active' : 'exceptions';

  const summaryCounts = {
    mergedCount: counts.gitVerifiedCount,
    newlyMergedCount: counts.newlyMergedCount,
    alreadyIntegratedCount: counts.alreadyIntegratedCount,
    aiCoveredCount: counts.aiCoveredCount,
    acknowledgedCount: counts.acknowledgedCount,
    skippedCount: counts.skippedCount,
    attentionCount: counts.exceptionCount,
    processingCount: counts.activeCount,
    awaitingDecisionCount: counts.awaitingDecisionCount,
  };
  const activeRows = rows.filter(row => row.active);
  const currentStage = activeRows[0]?.stageLabel;
  const commonStage = currentStage && activeRows.every(row => row.stageLabel === currentStage) ? currentStage : undefined;
  const summary: SessionSmartMergeSummary = allQueued
    ? { kind: 'processing', tone: 'info', text: t('wtSmartMergeStarting'), ...summaryCounts }
    : hasActiveItems
      ? { kind: 'processing', tone: 'info', text: commonStage ?? t('wtSmartMergeRunning', { count: Math.max(counts.activeCount, 1) }), ...summaryCounts }
      : {
        kind: 'needs_attention',
        tone: counts.conflictCount > 0 || counts.divergedCount > 0 ? 'warning' : 'error',
        text: counts.exceptionCount === 1 && rows[0]?.attempt && rows[0].attempt.memberCount > 1
          ? t('mergeCombined', { count: rows[0].attempt.memberCount }) : t('wtSmartMergeAwaitingCount', { count: counts.exceptionCount }),
        ...summaryCounts,
      };

  const canToggleDetails = rows.length > 0;
  const explicitExpanded = uiState?.expandedByBatch[batchKey];
  const detailsExpanded = canToggleDetails ? (explicitExpanded ?? true) : false;
  const canDismiss = !hasActiveItems && counts.actionableDecisionCount === 0;

  return {
    kind,
    batchKey,
    ...(activeBatchId ? { batchId: activeBatchId } : {}),
    phase,
    ...(analyzed.targetBranch ? { targetBranch: analyzed.targetBranch } : {}),
    ...counts,
    hasActiveItems,
    summary,
    detailsExpanded,
    canToggleDetails,
    canDismiss,
    dismissed: canDismiss && uiState?.dismissedBatchKey === batchKey,
    rows,
  };
}

function actorForOutcome(
  category: SmartMergeHistoryCategory,
  worktree: LocalAgentWorktreeInfo | undefined,
  info: WorktreeAgentMergeInfo | undefined,
  t: Translate,
): { kind: SmartMergeHistoryEntry['actorKind']; label: string } {
  switch (category) {
    case 'exception':
      return { kind: 'agent', label: t('mergeexception') };
    case 'git_already_integrated':
      return { kind: 'git', label: t('wtSmartMergeActorExternal') };
    case 'git_newly_merged':
      if (!info && worktree?.mergedVia === 'ui') {
        return { kind: 'user', label: t('wtSmartMergeActorUserManual') };
      }
      if (info?.reviewer) {
        return { kind: 'agent', label: t('wtSmartMergeActorAgentModel', { model: info.reviewer }) };
      }
      return { kind: 'agent', label: t('wtSmartMergeActorAgent') };
    case 'ai_covered':
      return {
        kind: 'ai',
        label: info?.reviewer
          ? t('wtSmartMergeActorAiModel', { model: info.reviewer })
          : t('wtSmartMergeActorAi'),
      };
    case 'user_acknowledged':
      return {
        kind: worktree?.mergedVia === 'agent' && worktree?.agentMerge?.actor !== 'user' && worktree?.agentMerge?.reason !== 'user_acknowledged' ? 'agent' : 'user',
        label: worktree?.mergedVia === 'agent' && worktree?.agentMerge?.actor !== 'user' && worktree?.agentMerge?.reason !== 'user_acknowledged'
          ? t('wtSmartMergeActorMarkedUnverified')
          : t('wtSmartMergeActorUserUnverified'),
      };
    case 'deferred':
      return worktree?.agentMerge?.rootReview ? { kind: 'agent', label: t('rootRetained') }
        : { kind: 'user', label: t('wtSmartMergeActorUser') };
    case 'discarded':
      return { kind: 'user', label: t('wtSmartMergeOutcomeDiscarded') };
  }
}

/** Build durable archived merge history strictly from host run snapshots for the requested session. */
export function buildSessionSmartMergeHistory(params: {
  sessionId: string | undefined;
  runs: readonly LocalAgentRunSnapshot[];
  t: Translate;
  canInspectRun: boolean;
}): SmartMergeHistoryEntry[] {
  const scoped = normalizeSessionKey(params.sessionId);
  if (!scoped) return [];
  const { t, canInspectRun } = params;
  const entries: SmartMergeHistoryEntry[] = [];
  const seen = new Set<string>();

  for (const run of params.runs) {
    if (run.sessionId !== scoped || seen.has(run.runId) || !run.worktree) continue;
    const wt = run.worktree;
    const runTurn = run.turns ?? 1;
    const rawInfo = readWorktreeAgentMerge(wt);
    const info = rawInfo && (rawInfo.turn === undefined || rawInfo.turn === runTurn) ? rawInfo : undefined;

    let category: SmartMergeHistoryCategory | undefined;
    let outcome: SmartMergeHistoryEntry['outcome'] | undefined;

    if (wt.status === 'active' && !wt.acknowledgedWithoutProof && info?.progress && info.stage === 'awaiting_decision') {
      category = 'exception';
      outcome = info.outcome ?? 'blocked';
    } else if (info?.outcome === 'ai_covered') {
      category = 'ai_covered';
      outcome = 'ai_covered';
    } else if (wt.acknowledgedWithoutProof === true || info?.outcome === 'acknowledged') {
      category = 'user_acknowledged';
      outcome = 'acknowledged';
    } else if (wt.status === 'merged') {
      const effective = info ? resolveEffectiveOutcome(info, wt) : (wt.mergedVia === 'external' ? 'already_integrated' : 'newly_merged');
      if (effective === 'already_integrated') {
        category = 'git_already_integrated';
        outcome = 'already_integrated';
      } else {
        category = 'git_newly_merged';
        outcome = 'newly_merged';
      }
    } else if (info && info.status !== 'processing' && info.stage !== 'awaiting_decision') {
      const effective = resolveEffectiveOutcome(info, wt);
      if (effective === 'newly_merged') {
        category = 'git_newly_merged';
        outcome = 'newly_merged';
      } else if (effective === 'already_integrated') {
        category = 'git_already_integrated';
        outcome = 'already_integrated';
      } else if (effective === 'skipped') {
        category = 'deferred';
        outcome = 'skipped';
      }
    }

    if (!category && wt.status === 'discarded' && rawInfo && !isEmptyCleanedWorktree(wt)) {
      category = 'discarded';
      outcome = 'discarded';
    }
    if (!category || !outcome) continue;

    seen.add(run.runId);
    const verified = category === 'git_newly_merged' || category === 'git_already_integrated';
    const actor = actorForOutcome(category, wt, info, t);
    const rawReason = info?.reason ?? cleanOptionalText(wt.reconcileDetail);
    const redundantReason = (category === 'git_already_integrated' && rawReason === 'verified_external')
      || (category === 'user_acknowledged' && rawReason !== undefined && ['acknowledged', 'acknowledged_without_proof', 'user_acknowledged'].includes(rawReason))
      || (category === 'deferred' && rawReason !== undefined && ['skipped', 'user_skipped'].includes(rawReason));
    const defaultReason = category === 'git_already_integrated'
      ? t('wtSmartMergeReasonExternalDefault')
      : category === 'git_newly_merged'
        ? t('wtSmartMergeReasonMergedDefault')
        : category === 'ai_covered'
          ? t('wtSmartMergeReasonAiCoveredDefault')
          : category === 'user_acknowledged'
            ? t('wtAgentMergeAckHint')
            : category === 'deferred'
              ? t('wtAgentMergeSkippedHint')
              : t('wtSmartMergeReasonDiscardedDefault');
    const reasonText = rawReason && !redundantReason
      ? sanitizeSmartMergeErrorText(agentMergeReason(rawReason, t))
      : defaultReason;
    const rawEvidence = info?.evidence ? sanitizeSmartMergeErrorText(info.evidence) : undefined;
    const evidenceText = rawEvidence && rawEvidence !== reasonText ? rawEvidence : undefined;
    const commit = verified ? info?.commit ?? cleanOptionalText(wt.mergeCommit) : undefined;
    const proof = category === 'ai_covered' ? wt.agentMerge : undefined;
    const citations = (Array.isArray(proof?.coverageEvidence) ? proof.coverageEvidence : []).slice(0, 24)
      .filter(e => e && typeof e.path === 'string' && !e.path.startsWith('/') && !e.path.includes('..') && Number.isSafeInteger(e.targetLine) && e.targetLine > 0)
      .map(e => ({ path: e.path.slice(0, 512), line: e.targetLine }));
    const targetBranch = info?.targetBranch ?? (info ? 'main' : cleanOptionalText(wt.baseBranch));
    const cleanupState: 'removed' | 'retained' = info?.cleanup === 'removed' || info?.cleaned === true || wt.status === 'discarded'
      ? 'removed'
      : 'retained';
    const timestamp = info?.updatedAt ?? wt.mergedAt ?? wt.reconciledAt ?? info?.batchStartedAt ?? run.finishedAt ?? run.updatedAt;
    const reverted = isMergeOid(wt.agentMerge?.revertedBy);
    const outcomeLabel = reverted ? t('mergereverted') : outcome === 'discarded'
      ? t('wtSmartMergeOutcomeDiscarded')
      : smartMergeOutcomeLabel(outcome, t) ?? outcome;

    entries.push({
      ...(info?.attempt && { attempt: info.attempt }),
      ...(info?.progress && { progress: info.progress, repairRounds: info.repairRounds ?? 0 }),
      ...(wt.agentMerge?.stage === 'complete' && !wt.agentMerge.backupsRestored && !wt.agentMerge.revertSync &&
        wt.agentMerge.checkoutSync?.files.some(f => f.before && f.result === 'merged') && { canRestoreBackups: true }),
      ...(info?.outcome === 'newly_merged' && !wt.agentMerge?.revertedBy && info.decisionToken && { revertToken: info.decisionToken }),
      runId: run.runId,
      turn: info?.turn ?? runTurn,
      title: run.description.trim() || run.runId,
      ...(info?.batchId ? { batchId: info.batchId } : {}),
      timestamp,
      category,
      ...(proof?.inspectedTargetCommit && /^[a-f\d]{40,64}$/i.test(proof.inspectedTargetCommit) && { inspectedCommit: proof.inspectedTargetCommit }),
      ...(citations.length > 0 && { citations }),
      outcome,
      outcomeLabel,
      verified,
      tone: verified && !reverted ? 'success' : 'neutral',
      actorKind: actor.kind,
      actorLabel: actor.label,
      reasonText: reverted ? t('reverted_by_user') : (info && attemptDetail(info, t)) || reasonText,
      ...(evidenceText ? { evidenceText } : {}),
      ...(commit ? { commit } : {}),
      ...(targetBranch ? { targetBranch } : {}),
      cleanupState,
      ...(info?.cleanupReason && { cleanupReason: sanitizeSmartMergeErrorText(agentMergeReason(info.cleanupReason, t), info.decisionToken) }),
      canInspect: canInspectRun,
    });
  }

  entries.sort((a, b) => (b.timestamp - a.timestamp) || a.runId.localeCompare(b.runId));
  const groups = new Map<string, SmartMergeHistoryEntry[]>();
  for (const entry of entries) {
    const key = entry.batchId ?? entry.runId;
    const group = groups.get(key);
    if (group) group.push(entry);
    else groups.set(key, [entry]);
  }
  const reported = new Set<string>();
  for (const group of groups.values()) {
    const exceptions = group.filter(entry => {
      if (entry.category !== 'exception') return false;
      if (!entry.attempt || entry.attempt.memberCount === 1) return true;
      entry.outcomeLabel = t('mergeParticipant');
      if (!reported.has(entry.attempt.id)) { reported.add(entry.attempt.id); return true; }
      delete entry.progress;
      entry.reasonText = '';
      return false;
    });
    const spotChecks = group.filter(entry => needsMergeSpotCheck(entry.progress)).length;
    if (group.some(entry => entry.progress)) group[0]!.batchSummary = {
      merged: group.filter(entry => entry.verified).length,
      covered: group.filter(entry => entry.category === 'ai_covered').length,
      ...(spotChecks && { spotChecks }),
      exceptions: exceptions.length,
    };
  }
  return [...groups.values()].flat();
}

function notifyWorktreeActionListeners(): void {
  for (const listener of actionListeners) {
    try {
      listener();
    } catch {
      /* ignore subscriber errors */
    }
  }
}

export function subscribeWorktreeAction(listener: () => void): () => void {
  actionListeners.add(listener);
  return () => {
    actionListeners.delete(listener);
  };
}

export function getActiveWorktreeAction(runId: string): SharedWorktreeAction | undefined {
  return activeWorktreeActions.get(runId);
}

export function tryAcquireWorktreeAction(runId: string, action: SharedWorktreeAction): boolean {
  if (!runId || activeWorktreeActions.has(runId) || activeDecisionByRun.has(runId)) return false;
  activeWorktreeActions.set(runId, action);
  notifyWorktreeActionListeners();
  return true;
}

export function releaseWorktreeAction(runId: string): void {
  if (!activeWorktreeActions.delete(runId)) return;
  notifyWorktreeActionListeners();
}

export function needsMergeSpotCheck(events?: MergeProgress[]): boolean {
  const checks = events?.findLast(event => Array.isArray(event.checks))?.checks;
  return checks?.some(check => check.status === 'unverified') ?? false;
}

export function agentMergeReason(reason: string, t: Translate): string {
  if (reason.startsWith('checkout_conflict: ')) return t('checkout_conflict') + ' · ' + reason.slice('checkout_conflict: '.length);
  if (reason === 'check_definition_changed') return t('checkdefinition_changed');
  if (reason === 'target_covers_task') return t('wtSmartMergeReasonAiCoveredDefault');
  if (reason === 'coverage_uncertain' || reason === 'invalid_coverage') return t('wtSmartMergeCoverageUncertain');
  if (reason.startsWith('coverage_missing: ')) return t('wtSmartMergeCoverageMissing') + ' · ' + reason.slice(18);
  if (['coverage_scope_unsupported', 'coverage_target_missing_or_unsupported', 'coverage_mode_changed', 'coverage_input_too_large', 'target_history_requires_review'].includes(reason)) return t('wtSmartMergeCoverageUnsupported');
  if (reason.startsWith('CONFLICT_TEXT_')) return t('wtSmartMergeTextLimit');
  switch (reason) {
    case 'waiting_for_authorization': case 'integration_interrupted': case 'integration_failed': case 'checkout_conflict': return t(reason);
    case 'integration_queued': return t('wtSmartMergeStageQueued');
    case 'unsupported_index': case 'partial_staging': return t('mergeIndex');
    case 'invalid_project_manifest': return t('wtAgentMergeChecks');
    case 'target_changed': return t('mergeTargetChanged');
    case 'checkout_sync_too_large': case 'syncing_checkout': case 'waiting_timeout': case 'policy_reevaluation': case 'worker_git_operation_in_progress': return t(reason);
    case 'git_lock_busy': case 'target_busy': case 'git_operation_in_progress': return t('mergewaiting');
    case 'repair_required': return t('repair_required');
    case 'review_approved': return t('mergeReviewApproved');
    case 'repair_returned': case 'repair_cancelled': case 'repair_interrupted': case 'auto_merge_disabled':
    case 'checkout_sync_pending': case 'final_checks_failed': case 'root_reviewing': case 'waiting_for_root': return t(reason);
    case 'queued_for_main': return t('queued_for_main');
    case 'checking_candidate': return t('checking_candidate');
    case 'independent_review': return t('independent_review');
    case 'resuming_agent': return t('resuming_agent');
    case 'repair_completed': return t('repair_completed');
    case 'reverted_by_user': return t('reverted_by_user');
    case 'integration_verified': return t('integration_verified');
    case 'recovered_commit': return t('recovered_commit');
    case 'merge_exception': return t('merge_exception');
    case 'repair_unavailable': return t('repair_unavailable');
    case 'repair_failed': return t('repair_failed');
    case 'final_check_regression': return t('final_check_regression');
    case 'owner_unavailable': case 'target_write_denied': case 'resolver_authority_changed': return t('wtAgentMergeNoOwner');
    case 'owner_model_unavailable': case 'review_route_changed': case 'unsupported_reviewer': return t('wtAgentMergeNoModel');
    case 'overlapping_changes': return t('wtAgentMergeOverlap');
    case 'target_dirty': return t('wtAgentMergeTargetDirty');
    case 'target_required': return t('wtChooseBranch');
    case 'invalid_target': case 'commit_not_on_target': case 'different_targets':
    case 'snapshot_changed': case 'checkout_changed': case 'turn_changed': case 'run_changed': case 'task_context_changed': return t('wtAgentMergeChanged');
    case 'conflict': return t('wtConflict');
    case 'diverged': return t('wtAgentMergeDiverged');
    case 'confined_file_only_resolver_unavailable': case 'resolution_requires_builtin_git': case 'resolution_requires_text_markers': case 'resolution_scope_unsupported': return t('wtSmartMergeTextLimit');
    case 'unresolved_markers': case 'resolution_scope_changed': case 'resolution_incomplete': case 'conflict_resolution_failed': return t('wtAgentMergeResolveFailed');
    case 'skipped': case 'user_skipped': return t('wtAgentMergeSkippedHint');
    case 'acknowledged': case 'acknowledged_without_proof': case 'user_acknowledged': return t('wtAgentMergeAckHint');
    case 'decision_stale': case 'stale_decision': case 'invalid_decision_token': case 'batch_changed': return t('wtSmartMergeDecisionStale');
    case 'unsupported_action': return t('wtSmartMergeDecisionUnsupported');
    case 'already_processing': return t('wtSmartMergeAlreadyProcessing');
    case 'unmerged_commits': case 'checkout_has_local_files': return t('wtAgentMergeExtraChangesKept');
    case 'external_merge_unverified': return t('wtAgentMergeUnverifiedKept');
    case 'verified_external': return t('wtMergedExternal');
    case 'review_interrupted': return t('wtAgentMergeInterrupted');
    case 'run_ineligible': return t('wtAgentMergeIneligible');
    case 'turn_check_failed': case 'repository_checks_required': case 'diff_check_failed': case 'invalid_review': case 'ungrounded_review': case 'task_context_incomplete': case 'review_input_too_large': case 'diff_requires_manual_review': return t('wtAgentMergeChecks');
    default: return reason;
  }
}

export function isWorktreeRetainedAfterAgentMerge(
  worktree: LocalAgentWorktreeInfo | undefined,
  info: WorktreeAgentMergeInfo | undefined,
): boolean {
  if (!info) return false;
  if (info.keptWorktree === true || info.extraChanges === true || info.verified === false || info.cleaned === false) {
    return info.cleaned !== true && worktree?.status !== 'discarded';
  }
  if (info.status === 'needs_attention' || info.outcome === 'acknowledged' || info.outcome === 'ai_covered' || info.outcome === 'skipped') {
    return info.cleaned !== true && worktree?.status !== 'discarded';
  }
  if (info.status === 'merged') {
    return worktree?.status === 'active';
  }
  return false;
}

export function formatWorktreeAgentMergeSummary(
  worktree: LocalAgentWorktreeInfo | undefined,
  t: Translate,
): WorktreeAgentMergeSummary | undefined {
  const info = readWorktreeAgentMerge(worktree);
  if (!info) return undefined;
  const targetBranch = info.targetBranch ?? 'main';
  const retainedWorktree = isWorktreeRetainedAfterAgentMerge(worktree, info);
  if (isMergeOid(worktree?.agentMerge?.revertedBy)) {
    return { status: info.status, tone: 'neutral', badge: t('mergereverted'), targetBranch, retainedWorktree,
      detail: t('reverted_by_user'), commit: worktree.agentMerge.revertedBy };
  }

  if (info.outcome === 'ai_covered') {
    const actor = actorForOutcome('ai_covered', worktree, info, t).label;
    const parts: string[] = [];
    if (info.reason) parts.push(sanitizeSmartMergeErrorText(agentMergeReason(info.reason, t)));
    if (info.evidence && info.evidence !== info.reason) parts.push(sanitizeSmartMergeErrorText(info.evidence));
    parts.push(retainedWorktree ? t('wtSmartMergeAiCoveredMeta') : t('wtSmartMergeAiCoveredCleanedMeta'));
    return {
      status: 'merged',
      outcome: 'ai_covered',
      tone: 'neutral',
      badge: t('wtSmartMergeOutcomeAiCovered'),
      actor,
      detail: parts.join(' · '),
      ...(info.commit ? { commit: info.commit } : {}),
      ...(targetBranch ? { targetBranch } : {}),
      retainedWorktree,
    };
  }

  if (worktree?.acknowledgedWithoutProof || info.outcome === 'acknowledged') {
    const actor = actorForOutcome('user_acknowledged', worktree, info, t).label;
    const customReason = info.reason && !['acknowledged', 'acknowledged_without_proof', 'user_acknowledged'].includes(info.reason)
      ? sanitizeSmartMergeErrorText(agentMergeReason(info.reason, t))
      : undefined;
    return {
      status: 'merged',
      outcome: 'acknowledged',
      tone: 'neutral',
      badge: t('wtAgentMergeMarkedOnly'),
      actor,
      detail: customReason ?? t('wtAgentMergeAckHint'),
      ...(info.commit ? { commit: info.commit } : {}),
      ...(targetBranch ? { targetBranch } : {}),
      retainedWorktree: true,
    };
  }

  if (info.outcome === 'skipped') {
    return {
      status: 'needs_attention',
      outcome: 'skipped',
      tone: 'neutral',
      badge: t('wtSmartMergeOutcomeSkipped'),
      actor: actorForOutcome('deferred', worktree, info, t).label,
      detail: worktree?.agentMerge?.rootReview && info.reason
        ? sanitizeSmartMergeErrorText(info.reason) : t('wtAgentMergeSkippedHint'),
      ...(targetBranch ? { targetBranch } : {}),
      retainedWorktree,
    };
  }

  const detailParts: string[] = [];
  if (info.verified === false) detailParts.push(t('wtAgentMergeUnverifiedKept'));
  if (info.extraChanges === true) detailParts.push(t('wtAgentMergeExtraChangesKept'));
  const phase = phaseLabel(info, t);
  const detail = attemptDetail(info, t);
  if (detail) detailParts.push(detail);
  else if (!phase && info.reason) detailParts.push(sanitizeSmartMergeErrorText(agentMergeReason(info.reason, t), info.decisionToken));

  if (info.status === 'processing') {
    const stageText = info.stage ? smartMergeStageLabel(info.stage, t) : undefined;
    return {
      status: 'processing',
      tone: 'info',
      badge: phase ?? (info.reason === 'resuming_agent' ? t(info.reason) : stageText ? `${t('wtAgentMergeProcessing')} · ${stageText}` : t('wtAgentMergeProcessing')),
      detail: detailParts.join(' · ') || (phase ? '' : t('wtAgentMergeProcessingHint')),
      ...(info.commit ? { commit: info.commit } : {}),
      ...(targetBranch ? { targetBranch } : {}),
      retainedWorktree: false,
    };
  }

  if (info.status === 'needs_attention' || info.verified === false) {
    const outcome = resolveEffectiveOutcome(info, worktree);
    return {
      status: 'needs_attention',
      ...(outcome ? { outcome } : {}),
      tone: 'warning',
      badge: retainedWorktree ? t('wtAgentMergeNeedsAttentionKept') : t('wtAgentMergeNeedsAttention'),
      detail: detailParts.join(' · ') || t('wtAgentMergeNeedsAttentionHint'),
      ...(info.commit ? { commit: info.commit } : {}),
      ...(targetBranch ? { targetBranch } : {}),
      retainedWorktree,
    };
  }

  const verifiedOutcome: 'already_integrated' | 'newly_merged' = info.outcome === 'already_integrated'
    || info.reason === 'verified_external'
    || worktree?.mergedVia === 'external'
    ? 'already_integrated'
    : 'newly_merged';
  const actor = actorForOutcome(
    verifiedOutcome === 'already_integrated' ? 'git_already_integrated' : 'git_newly_merged',
    worktree,
    info,
    t,
  ).label;
  const badge = verifiedOutcome === 'already_integrated'
    ? (info.cleaned === true ? t('wtAgentMergeAlreadyIntegratedCleaned') : t('wtSmartMergeOutcomeAlreadyIntegrated'))
    : info.cleaned === true
      ? t('wtAgentMergeMergedCleaned')
      : retainedWorktree
        ? t('wtAgentMergeMergedKept')
        : t('wtAgentMergeMerged');
  if (retainedWorktree && detailParts.length === 0) {
    detailParts.push(t('wtSmartMergeKeptMeta'));
  } else if (info.cleaned === true && detailParts.length === 0) {
    detailParts.push(t('wtCleaned'));
  }

  return {
    status: 'merged',
    outcome: verifiedOutcome,
    tone: info.extraChanges === true ? 'warning' : 'success',
    badge,
    actor,
    ...(detailParts.length > 0 ? { detail: detailParts.join(' · ') } : {}),
    ...(info.commit ? { commit: info.commit } : {}),
    ...(targetBranch ? { targetBranch } : {}),
    retainedWorktree,
  };
}

export function readWorktreeMergeSettings(config?: LocalAgentsConfig): WorktreeMergeSettings {
  const raw = config as Partial<WorktreeMergeSettings> | undefined;
  return {
    worktreeAutoAgentMerge: raw?.worktreeAutoAgentMerge === true,
    worktreeCleanupAfterMerge: raw?.worktreeCleanupAfterMerge === true,
  };
}

export function updateWorktreeMergeSettings(
  config: LocalAgentsConfig,
  patch: Partial<WorktreeMergeSettings>,
): LocalAgentsConfig {
  return {
    ...config,
    ...(patch.worktreeAutoAgentMerge !== undefined ? { worktreeAutoAgentMerge: patch.worktreeAutoAgentMerge } : {}),
    ...(patch.worktreeCleanupAfterMerge !== undefined ? { worktreeCleanupAfterMerge: patch.worktreeCleanupAfterMerge } : {}),
  } as LocalAgentsConfig;
}
