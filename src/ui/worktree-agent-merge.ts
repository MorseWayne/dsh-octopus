import { isLocalAgentRunLive, type LocalAgentRunSnapshot, type LocalAgentWorktreeInfo } from '../core/local-agent-runs.ts';
import type { LocalAgentsConfig } from '../core/local-agents.ts';
import type { Translate } from './settings-copy.ts';

export type WorktreeAgentMergeStatus = 'processing' | 'merged' | 'needs_attention';

export type SmartMergeStage =
  | 'checking'
  | 'reviewing'
  | 'merging'
  | 'awaiting_decision'
  | 'resolving'
  | 'complete';

export type SmartMergeOutcome =
  | 'already_integrated'
  | 'newly_merged'
  | 'conflict'
  | 'diverged'
  | 'skipped'
  | 'acknowledged'
  | 'blocked';

export type SmartMergeDecisionAction = 'resolve' | 'acknowledge' | 'skip';

export interface WorktreeAgentMergeInfo {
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
  tone: 'info' | 'success' | 'warning';
  badge: string;
  detail?: string;
  commit?: string;
  retainedWorktree: boolean;
}

export type SharedWorktreeAction = 'merge' | 'discard' | 'reconcile';

export interface SessionSmartMergeItem {
  runId: string;
  turn: number;
  status: WorktreeAgentMergeStatus;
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
  cleaned?: boolean;
  verified?: boolean;
  keptWorktree?: boolean;
  extraChanges?: boolean;
  snapshot?: string;
  evidence?: string;
  reviewer?: string;
  updatedAt?: number;
}

export interface SessionSmartMergeSeedItem {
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
  kind: 'merged' | 'mixed' | 'needs_attention' | 'empty' | 'processing' | 'error';
  tone: 'info' | 'success' | 'warning' | 'error';
  text: string;
  detail?: string;
  mergedCount: number;
  newlyMergedCount: number;
  alreadyIntegratedCount: number;
  acknowledgedCount: number;
  skippedCount: number;
  attentionCount: number;
  processingCount: number;
  awaitingDecisionCount: number;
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
  expandedByBatch: Readonly<Record<string, boolean>>;
  dismissedBatchKey?: string;
  expandedPaths: Readonly<Record<string, boolean>>;
  activeDecisions: Readonly<Record<string, { action: SmartMergeDecisionAction; token: string }>>;
  decisionOverlays: Readonly<Record<string, SessionSmartMergeDecisionOverlay>>;
  invalidatedTokens: Readonly<Record<string, readonly string[]>>;
  unsupportedActions: Readonly<Record<string, readonly string[]>>;
  decisionNotices: Readonly<Record<string, SessionSmartMergeDecisionNotice>>;
}

export interface SmartMergeWorkflowRow {
  runId: string;
  turn: number;
  title: string;
  status: WorktreeAgentMergeStatus;
  queued: boolean;
  active: boolean;
  verified: boolean;
  staleTurn: boolean;
  batchId?: string;
  stage?: SmartMergeStage;
  stageLabel?: string;
  outcome?: SmartMergeOutcome;
  outcomeLabel?: string;
  tone: 'info' | 'success' | 'warning' | 'error' | 'neutral';
  reason?: string;
  reasonText?: string;
  commit?: string;
  targetBranch?: string;
  paths: readonly string[];
  pathsExpanded: boolean;
  cleaned?: boolean;
  keptWorktree: boolean;
  extraChanges: boolean;
  canInspect: boolean;
  decisionKind?: 'conflict' | 'diverged';
  allowedActions: readonly SmartMergeDecisionAction[];
  /** Kept strictly in controller state; never rendered into markup or attributes. */
  decisionToken?: string;
  submittingAction?: SmartMergeDecisionAction;
  notice?: SessionSmartMergeDecisionNotice;
  sourceFingerprint: string;
}

export interface SmartMergeWorkflowView {
  batchKey: string;
  batchId?: string;
  phase: 'submitting' | 'processing' | 'awaiting_decision' | 'result' | 'error';
  targetBranch?: string;
  totalCount: number;
  settledCount: number;
  newlyMergedCount: number;
  alreadyIntegratedCount: number;
  acknowledgedCount: number;
  skippedCount: number;
  conflictCount: number;
  divergedCount: number;
  blockedCount: number;
  activeCount: number;
  awaitingDecisionCount: number;
  hasActiveItems: boolean;
  hasStructuredItems: boolean;
  summary: SessionSmartMergeSummary;
  detailsExpanded: boolean;
  canToggleDetails: boolean;
  canDismiss: boolean;
  dismissed: boolean;
  rows: readonly SmartMergeWorkflowRow[];
}

const SMART_MERGE_STAGE_SET = new Set<SmartMergeStage>([
  'checking',
  'reviewing',
  'merging',
  'awaiting_decision',
  'resolving',
  'complete',
]);

const SMART_MERGE_OUTCOME_SET = new Set<SmartMergeOutcome>([
  'already_integrated',
  'newly_merged',
  'conflict',
  'diverged',
  'skipped',
  'acknowledged',
  'blocked',
]);

const SMART_MERGE_DECISION_ACTION_SET = new Set<SmartMergeDecisionAction>([
  'resolve',
  'acknowledge',
  'skip',
]);

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001f\u007f]+/g;
const COMPACT_AUTO_EXPAND_LIMIT = 4;

// Shared in-flight lock so the dock, tool card, activity row, inspector, and diff reviewer
// cannot trigger overlapping mutations or duplicate POSTs for the same run.
const activeWorktreeActions = new Map<string, SharedWorktreeAction>();
const actionListeners = new Set<() => void>();

// Session-scoped smart-merge state, workflow UI state, and in-flight decision guards so switching
// sessions never leaks stale status and dock/sidebar stay synchronized without duplicate POSTs.
const MAX_TRACKED_SMART_MERGE_SESSIONS = 64;
const sessionSmartMergeStates = new Map<string, SessionSmartMergeState>();
const sessionSmartMergeUiStates = new Map<string, SessionSmartMergeUiState>();
const activeDecisionByRun = new Map<string, { sessionId: string; action: SmartMergeDecisionAction; token: string }>();
const sessionSmartMergeListeners = new Set<() => void>();

function emptyUiState(): SessionSmartMergeUiState {
  return {
    expandedByBatch: {},
    expandedPaths: {},
    activeDecisions: {},
    decisionOverlays: {},
    invalidatedTokens: {},
    unsupportedActions: {},
    decisionNotices: {},
  };
}

function notifySessionSmartMergeListeners(): void {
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

function normalizeSessionKey(sessionId?: string): string {
  return typeof sessionId === 'string' ? sessionId.trim() : '';
}

function evictOldestIfNeeded<V>(map: Map<string, V>): void {
  if (map.size >= MAX_TRACKED_SMART_MERGE_SESSIONS) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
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

export function hasVisibleSessionSmartMergeState(sessionId?: string): boolean {
  const key = normalizeSessionKey(sessionId);
  if (!key) return false;
  const state = sessionSmartMergeStates.get(key);
  if (!state) return false;
  if (state.phase === 'submitting' || state.phase === 'processing') return true;
  const ui = sessionSmartMergeUiStates.get(key);
  const batchKey = state.phase === 'error'
    ? `error:${state.updatedAt}`
    : state.batchId
      ? `batch:${state.batchId}`
      : `result:${state.updatedAt}`;
  return ui?.dismissedBatchKey !== batchKey;
}

export function getActiveSmartMergeDecision(runId?: string): SmartMergeDecisionAction | undefined {
  if (!runId) return undefined;
  return activeDecisionByRun.get(runId)?.action;
}

function writeSessionSmartMergeState(key: string, next: SessionSmartMergeState): void {
  sessionSmartMergeStates.delete(key);
  evictOldestIfNeeded(sessionSmartMergeStates);
  sessionSmartMergeStates.set(key, next);
  notifySessionSmartMergeListeners();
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
  sessionSmartMergeUiStates.delete(key);
  evictOldestIfNeeded(sessionSmartMergeUiStates);
  sessionSmartMergeUiStates.set(key, next);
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
  if (prevUi?.dismissedBatchKey !== undefined) {
    const { dismissedBatchKey: _ignored, ...rest } = prevUi;
    sessionSmartMergeUiStates.set(key, rest);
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

export function setSessionSmartMergeState(
  sessionId: string,
  state: Omit<SessionSmartMergeState, 'sessionId' | 'updatedAt'>,
): void {
  const key = normalizeSessionKey(sessionId);
  if (!key) return;
  const batchId = state.batchId ?? state.items?.find(item => item.batchId)?.batchId;
  let batchStartedAt = state.batchStartedAt;
  if (batchStartedAt === undefined && state.items) {
    for (const item of state.items) {
      if (typeof item.batchStartedAt === 'number' && Number.isFinite(item.batchStartedAt)) {
        batchStartedAt = batchStartedAt === undefined ? item.batchStartedAt : Math.max(batchStartedAt, item.batchStartedAt);
      }
    }
  }
  writeSessionSmartMergeState(key, {
    sessionId: key,
    ...state,
    ...(batchId ? { batchId } : {}),
    ...(batchStartedAt !== undefined ? { batchStartedAt } : {}),
    updatedAt: Date.now(),
  });
}

export function clearSessionSmartMergeState(sessionId?: string): void {
  if (sessionId === undefined) {
    const hadAny = sessionSmartMergeStates.size > 0 || sessionSmartMergeUiStates.size > 0 || activeDecisionByRun.size > 0;
    if (!hadAny) return;
    sessionSmartMergeStates.clear();
    sessionSmartMergeUiStates.clear();
    activeDecisionByRun.clear();
    notifySessionSmartMergeListeners();
    return;
  }
  const key = normalizeSessionKey(sessionId);
  if (!key) return;
  let changed = sessionSmartMergeStates.delete(key);
  if (sessionSmartMergeUiStates.delete(key)) changed = true;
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

export function dismissSmartMergeBatch(sessionId: string, batchKey: string): void {
  const key = normalizeSessionKey(sessionId);
  if (!key || !batchKey) return;
  const current = sessionSmartMergeStates.get(key);
  if (current?.phase === 'error') {
    sessionSmartMergeStates.delete(key);
  }
  updateSessionSmartMergeUiState(key, prev => ({
    ...prev,
    dismissedBatchKey: batchKey,
  }));
}

export function toggleSmartMergeRowPaths(sessionId: string, rowKey: string): void {
  if (!rowKey) return;
  updateSessionSmartMergeUiState(sessionId, prev => ({
    ...prev,
    expandedPaths: { ...prev.expandedPaths, [rowKey]: !prev.expandedPaths[rowKey] },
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
): void {
  const trimmedRunId = overlay.item.runId;
  updateSessionSmartMergeUiState(sessionId, prev => {
    const existingInvalid = prev.invalidatedTokens[trimmedRunId] ?? [];
    const nextInvalid = existingInvalid.includes(overlay.replacedToken)
      ? existingInvalid
      : [...existingInvalid.slice(-7), overlay.replacedToken];
    const nextNotices = { ...prev.decisionNotices };
    delete nextNotices[trimmedRunId];
    return {
      ...prev,
      decisionOverlays: { ...prev.decisionOverlays, [trimmedRunId]: overlay },
      invalidatedTokens: { ...prev.invalidatedTokens, [trimmedRunId]: nextInvalid },
      decisionNotices: nextNotices,
    };
  });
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
  const reason = cleanOptionalText(record.reason) ?? (options.allowMessageAlias ? cleanOptionalText(record.message) : undefined);
  const commit = cleanOptionalText(record.commit) ?? cleanOptionalText(options.fallbackCommit);
  const targetBranch = cleanOptionalText(record.targetBranch);
  const paths = cleanOptionalPaths(record.paths);
  const decisionToken = isOpaqueToken(record.decisionToken) ? record.decisionToken : undefined;
  const cleanup = record.cleanup === 'removed' || record.cleanup === 'retained' ? record.cleanup : undefined;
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

  return {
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
  const fields = parseAgentMergeFields(record);
  return {
    ...fields,
    runId,
    turn,
    status,
  };
}

export function readWorktreeAgentMerge(worktree?: LocalAgentWorktreeInfo): WorktreeAgentMergeInfo | undefined {
  if (!worktree || typeof worktree !== 'object') return undefined;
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
      return { status: 'merged', outcome: 'acknowledged', verified: false, keptWorktree: true };
    }
    const { decisionToken: _clearedToken, ...rest } = parsed;
    return {
      ...rest,
      status: 'merged',
      outcome: 'acknowledged',
      stage: parsed.stage ?? 'complete',
      verified: false,
      keptWorktree: true,
    };
  }
  return parsed;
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
    info?.decisionToken ?? '',
    worktree?.status ?? '',
    worktree?.acknowledgedWithoutProof === true,
  ]);
}

export function smartMergeBatchSignature(state: SessionSmartMergeState | undefined): string {
  if (!state) return '';
  const items = [...(state.items ?? [])]
    .sort((a, b) => a.runId.localeCompare(b.runId))
    .map(item => `${item.runId}:${smartMergeReceiptFingerprint(item)}`);
  return `${state.batchId ?? ''}|${state.batchStartedAt ?? ''}|${items.join('|')}`;
}

function toSessionItem(runId: string, turn: number, info: WorktreeAgentMergeInfo): SessionSmartMergeItem {
  return {
    ...info,
    runId,
    turn,
    status: info.status,
  };
}

// Recover batch state (both in-flight and settled) from SSE / persisted run snapshots
// (automatic merge, another tab, pending batch POST, or after refresh).
// Keep the newest batch plus still-open decisions. Each carried decision
// retains its own batch and nonce; old successes do not inflate new totals.
export function latestSmartMerge(
  runs: readonly LocalAgentRunSnapshot[],
  sessionId: string,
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
      if (!displayed.has(item.runId) && item.stage === 'awaiting_decision' && item.status === 'needs_attention') {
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

function resolveEffectiveOutcome(
  item: Pick<SessionSmartMergeItem, 'status' | 'outcome' | 'reason' | 'verified'>,
  worktree?: LocalAgentWorktreeInfo,
): SmartMergeOutcome | undefined {
  if (worktree?.acknowledgedWithoutProof === true || item.outcome === 'acknowledged') {
    return 'acknowledged';
  }
  if (item.outcome) {
    if (item.verified === false && (item.outcome === 'newly_merged' || item.outcome === 'already_integrated')) {
      return 'blocked';
    }
    return item.outcome;
  }
  if (item.status === 'processing') return undefined;
  if (item.status === 'merged') {
    if (item.verified === false || item.reason === 'external_merge_unverified') {
      return 'blocked';
    }
    if (item.reason === 'verified_external' || worktree?.mergedVia === 'external') {
      return 'already_integrated';
    }
    return 'newly_merged';
  }
  if (item.reason === 'conflict') return 'conflict';
  if (item.reason === 'diverged' || item.reason === 'external_merge_unverified' || worktree?.reconcileState === 'diverged') {
    return 'diverged';
  }
  if (item.reason === 'skipped' || item.reason === 'user_skipped') return 'skipped';
  return 'blocked';
}

export function isVerifiedSmartMergeOutcome(outcome: SmartMergeOutcome | undefined): boolean {
  return outcome === 'newly_merged' || outcome === 'already_integrated';
}

export function smartMergeStageLabel(stage: SmartMergeStage | undefined, t: Translate): string | undefined {
  switch (stage) {
    case 'checking': return t('wtSmartMergeStageChecking');
    case 'reviewing': return t('wtSmartMergeStageReviewing');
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
    case 'acknowledged': return t('wtSmartMergeOutcomeAcknowledged');
    case 'conflict': return t('wtSmartMergeOutcomeConflict');
    case 'diverged': return t('wtSmartMergeOutcomeDiverged');
    case 'skipped': return t('wtSmartMergeOutcomeSkipped');
    case 'blocked': return t('wtSmartMergeOutcomeBlocked');
    default: return undefined;
  }
}

function listSeparator(t: Translate): string {
  return t('wtSmartMergeSummaryMixed', { merged: 1, attention: 1 }).includes('，') ? '，' : ', ';
}

function zeroSummaryCounts(): Omit<SessionSmartMergeSummary, 'kind' | 'tone' | 'text' | 'detail'> {
  return {
    mergedCount: 0,
    newlyMergedCount: 0,
    alreadyIntegratedCount: 0,
    acknowledgedCount: 0,
    skippedCount: 0,
    attentionCount: 0,
    processingCount: 0,
    awaitingDecisionCount: 0,
  };
}

function summarizeItems(
  items: readonly SessionSmartMergeItem[],
  t: Translate,
  runById?: ReadonlyMap<string, LocalAgentRunSnapshot>,
): SessionSmartMergeSummary {
  let newlyMergedCount = 0;
  let alreadyIntegratedCount = 0;
  let acknowledgedCount = 0;
  let skippedCount = 0;
  let attentionCount = 0;
  let processingCount = 0;
  let awaitingDecisionCount = 0;
  const reasons = new Set<string>();

  for (const item of items) {
    const wt = runById?.get(item.runId)?.worktree;
    const outcome = resolveEffectiveOutcome(item, wt);
    if (item.stage === 'awaiting_decision') {
      awaitingDecisionCount++;
      attentionCount++;
      if (item.reason) reasons.add(sanitizeSmartMergeErrorText(agentMergeReason(item.reason, t), item.decisionToken));
      continue;
    }
    if (item.status === 'processing') {
      processingCount++;
      continue;
    }
    if (outcome === 'newly_merged') {
      newlyMergedCount++;
    } else if (outcome === 'already_integrated') {
      alreadyIntegratedCount++;
    } else if (outcome === 'acknowledged') {
      acknowledgedCount++;
    } else if (outcome === 'skipped') {
      skippedCount++;
    } else {
      attentionCount++;
      if (item.reason) reasons.add(sanitizeSmartMergeErrorText(agentMergeReason(item.reason, t), item.decisionToken));
    }
  }

  const mergedCount = newlyMergedCount + alreadyIntegratedCount;
  const detail = reasons.size > 0 ? [...reasons].join(' · ') : undefined;
  const counts = {
    mergedCount,
    newlyMergedCount,
    alreadyIntegratedCount,
    acknowledgedCount,
    skippedCount,
    attentionCount,
    processingCount,
    awaitingDecisionCount,
  };

  if (processingCount > 0) {
    return {
      kind: 'processing',
      tone: 'info',
      text: t('wtSmartMergeRunning', { count: processingCount }),
      ...(detail ? { detail } : {}),
      ...counts,
    };
  }

  if (acknowledgedCount === 0 && skippedCount === 0) {
    if (mergedCount > 0 && attentionCount > 0) {
      return {
        kind: 'mixed',
        tone: 'warning',
        text: t('wtSmartMergeSummaryMixed', { merged: mergedCount, attention: attentionCount }),
        ...(detail ? { detail } : {}),
        ...counts,
      };
    }
    if (mergedCount > 0) {
      return {
        kind: 'merged',
        tone: 'success',
        text: alreadyIntegratedCount > 0 && newlyMergedCount === 0
          ? t('wtSmartMergeSummaryAlreadyIntegrated', { count: alreadyIntegratedCount })
          : t('wtSmartMergeSummaryMerged', { count: mergedCount }),
        ...counts,
      };
    }
    if (attentionCount > 0) {
      return {
        kind: 'needs_attention',
        tone: 'warning',
        text: t('wtSmartMergeSummaryAttention', { count: attentionCount }),
        ...(detail ? { detail } : {}),
        ...counts,
      };
    }
    return {
      kind: 'empty',
      tone: 'info',
      text: t('wtSmartMergeSummaryEmpty'),
      ...counts,
    };
  }

  const parts: string[] = [];
  if (mergedCount > 0) {
    parts.push(
      acknowledgedCount > 0
        ? t('wtSmartMergeSummaryVerified', { count: mergedCount })
        : alreadyIntegratedCount > 0 && newlyMergedCount === 0
          ? t('wtSmartMergeSummaryAlreadyIntegrated', { count: alreadyIntegratedCount })
          : t('wtSmartMergeSummaryMerged', { count: mergedCount }),
    );
  }
  if (acknowledgedCount > 0) parts.push(t('wtSmartMergeSummaryAck', { count: acknowledgedCount }));
  if (skippedCount > 0) parts.push(t('wtSmartMergeSummarySkipped', { count: skippedCount }));
  if (attentionCount > 0) parts.push(t('wtSmartMergeSummaryAttention', { count: attentionCount }));

  return {
    kind: mergedCount > 0 ? 'mixed' : 'needs_attention',
    tone: attentionCount > 0 || acknowledgedCount > 0 ? 'warning' : 'info',
    text: parts.join(listSeparator(t)),
    ...(detail ? { detail } : {}),
    ...counts,
  };
}

export function formatSessionSmartMergeSummary(
  state: SessionSmartMergeState | undefined,
  t: Translate,
): SessionSmartMergeSummary | undefined {
  if (!state || state.phase === 'submitting') return undefined;
  if (state.phase === 'processing') {
    if (state.items && state.items.length > 0) {
      return summarizeItems(state.items, t);
    }
    return {
      kind: 'processing',
      tone: 'info',
      text: t('wtSmartMergeAlreadyProcessing'),
      ...zeroSummaryCounts(),
    };
  }
  if (state.phase === 'error') {
    const reason = agentMergeReason(state.error?.trim() || 'smart_merge_failed', t);
    return {
      kind: 'error',
      tone: 'error',
      text: t('wtSmartMergeFailed', { reason }),
      ...zeroSummaryCounts(),
    };
  }
  return summarizeItems(state.items ?? [], t);
}

function unbatchedProcessingItems(
  runs: readonly LocalAgentRunSnapshot[],
  sessionId: string,
): SessionSmartMergeItem[] {
  const out: SessionSmartMergeItem[] = [];
  for (const run of runs) {
    if (run.sessionId !== sessionId || run.worktree?.status !== 'active') continue;
    const info = readWorktreeAgentMerge(run.worktree);
    if (!info || info.status !== 'processing') continue;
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
  if (local.batchId && streamed.batchId === local.batchId) {
    return 'merge';
  }
  if (local.batchId && streamed.batchId && local.batchId !== streamed.batchId) {
    if (local.batchStartedAt !== undefined && streamed.batchStartedAt !== undefined) {
      if (streamed.batchStartedAt > local.batchStartedAt) return 'streamed';
      if (streamed.batchStartedAt < local.batchStartedAt) return 'local';
    }
    return streamed.updatedAt > local.updatedAt ? 'streamed' : 'local';
  }
  return isStreamedAheadOfPrevious(streamed, local) ? 'streamed' : 'local';
}

function rowToneFor(
  status: WorktreeAgentMergeStatus,
  stage: SmartMergeStage | undefined,
  outcome: SmartMergeOutcome | undefined,
  queued: boolean,
): SmartMergeWorkflowRow['tone'] {
  if (queued) return 'neutral';
  if (stage === 'awaiting_decision') return 'warning';
  if (status === 'processing') return 'info';
  switch (outcome) {
    case 'newly_merged':
    case 'already_integrated':
      return 'success';
    case 'conflict':
    case 'diverged':
    case 'acknowledged':
      return 'warning';
    case 'skipped':
      return 'neutral';
    case 'blocked':
      return 'error';
    default:
      return 'neutral';
  }
}

export function buildSessionSmartMergeWorkflow(params: {
  sessionId: string | undefined;
  runs: readonly LocalAgentRunSnapshot[];
  localState: SessionSmartMergeState | undefined;
  uiState: SessionSmartMergeUiState | undefined;
  t: Translate;
  canInspectRun: boolean;
}): SmartMergeWorkflowView | undefined {
  const sessionId = normalizeSessionKey(params.sessionId);
  if (!sessionId) return undefined;
  const { localState, uiState, t, canInspectRun } = params;
  const runById = new Map<string, LocalAgentRunSnapshot>();
  for (const run of params.runs) {
    if (run.sessionId === sessionId && !runById.has(run.runId)) {
      runById.set(run.runId, run);
    }
  }
  const scopedRuns = [...runById.values()];
  const streamed = latestSmartMerge(scopedRuns, sessionId);
  const seedById = new Map<string, SessionSmartMergeSeedItem>();
  for (const seed of localState?.seedItems ?? []) {
    if (!seedById.has(seed.runId)) seedById.set(seed.runId, seed);
  }

  let source = pickNewerBatchSource(localState, streamed);
  let activeBatchId: string | undefined;
  let batchKey: string;
  let isError = false;
  let isSubmitting = localState?.phase === 'submitting';
  const rawEntries: Array<{ item: SessionSmartMergeItem; queued: boolean; fromLiveSnapshot: boolean }> = [];

  if (source === 'none') {
    const unbatched = unbatchedProcessingItems(scopedRuns, sessionId);
    if (unbatched.length === 0) return undefined;
    for (const item of unbatched) {
      rawEntries.push({ item, queued: false, fromLiveSnapshot: true });
    }
    const idKey = unbatched.map(item => `${item.runId}:${item.turn}`).sort().join(',');
    batchKey = `processing:${idKey}`;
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
        rawEntries.push({
          item: { runId: seed.runId, turn: seed.turn, status: 'processing' },
          queued: true,
          fromLiveSnapshot: false,
        });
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
    // Merge live SSE host receipts with either the seeded pending batch (while batch POST is in flight)
    // or the completed response for the exact same batchId.
    activeBatchId = streamed.batchId ?? localState.batchId;
    const streamedById = new Map<string, SessionSmartMergeItem>();
    for (const item of streamed.items ?? []) {
      streamedById.set(item.runId, item);
    }
    const seen = new Set<string>();
    if (localState.phase === 'submitting') {
      for (const seed of localState.seedItems ?? []) {
        if (seen.has(seed.runId)) continue;
        seen.add(seed.runId);
        const liveItem = streamedById.get(seed.runId);
        if (liveItem) {
          rawEntries.push({ item: liveItem, queued: false, fromLiveSnapshot: true });
        } else {
          rawEntries.push({
            item: { runId: seed.runId, turn: seed.turn, status: 'processing', ...(activeBatchId ? { batchId: activeBatchId } : {}) },
            queued: true,
            fromLiveSnapshot: false,
          });
        }
      }
      for (const item of streamed.items ?? []) {
        if (seen.has(item.runId)) continue;
        seen.add(item.runId);
        rawEntries.push({ item, queued: false, fromLiveSnapshot: true });
      }
    } else {
      for (const localItem of localState.items ?? []) {
        if (seen.has(localItem.runId)) continue;
        seen.add(localItem.runId);
        const liveItem = streamedById.get(localItem.runId);
        if (liveItem && liveItem.turn === localItem.turn) {
          rawEntries.push({ item: liveItem, queued: false, fromLiveSnapshot: true });
        } else {
          rawEntries.push({ item: localItem, queued: false, fromLiveSnapshot: false });
        }
      }
      for (const item of streamed.items ?? []) {
        if (seen.has(item.runId)) continue;
        seen.add(item.runId);
        rawEntries.push({ item, queued: false, fromLiveSnapshot: true });
      }
    }
    batchKey = activeBatchId ? `batch:${activeBatchId}` : `result:${localState.updatedAt}`;
  } else {
    return undefined;
  }

  if (isError && localState) {
    const summary = formatSessionSmartMergeSummary(localState, t)!;
    return {
      batchKey,
      phase: 'error',
      totalCount: 0,
      settledCount: 0,
      newlyMergedCount: 0,
      alreadyIntegratedCount: 0,
      acknowledgedCount: 0,
      skippedCount: 0,
      conflictCount: 0,
      divergedCount: 0,
      blockedCount: 0,
      activeCount: 0,
      awaitingDecisionCount: 0,
      hasActiveItems: false,
      hasStructuredItems: false,
      summary,
      detailsExpanded: false,
      canToggleDetails: false,
      canDismiss: true,
      dismissed: uiState?.dismissedBatchKey === batchKey,
      rows: [],
    };
  }

  const effectiveItems: SessionSmartMergeItem[] = [];
  const rows: SmartMergeWorkflowRow[] = [];
  const targetBranches = new Set<string>();
  let hasStructuredItems = false;
  let newlyMergedCount = 0;
  let alreadyIntegratedCount = 0;
  let acknowledgedCount = 0;
  let skippedCount = 0;
  let conflictCount = 0;
  let divergedCount = 0;
  let blockedCount = 0;
  let activeCount = 0;
  let awaitingDecisionCount = 0;

  for (const entry of rawEntries) {
    const liveRun = runById.get(entry.item.runId);
    const liveWorktree = liveRun?.worktree;
    const liveAgentMerge = readWorktreeAgentMerge(liveWorktree);
    let item = entry.item;
    let queued = entry.queued;
    const staleTurn = liveRun !== undefined && (liveRun.turns ?? 1) !== item.turn;
    const itemBatchId = item.batchId ?? activeBatchId;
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

    // Apply an accepted post-decision response only until the live snapshot moves off the pre-decision receipt.
    const overlay = !staleTurn ? uiState?.decisionOverlays[item.runId] : undefined;
    let usingOverlay = false;
    if (
      overlay
      && overlay.item.turn === item.turn
      && (!itemBatchId || !overlay.item.batchId || overlay.item.batchId === itemBatchId)
    ) {
      const liveMatchesBatch = liveAgentMerge !== undefined
        && liveAgentMerge.turn === item.turn
        && (!itemBatchId || liveAgentMerge.batchId === itemBatchId);
      const liveFingerprint = smartMergeReceiptFingerprint(liveAgentMerge, liveWorktree);
      const liveAdvanced = liveWorktree?.acknowledgedWithoutProof === true
        || (
          liveMatchesBatch
          && liveFingerprint !== overlay.beforeFingerprint
          && liveAgentMerge.decisionToken !== overlay.replacedToken
        );
      if (!liveAdvanced) {
        item = overlay.item;
        queued = false;
        usingOverlay = true;
      }
    }

    // Only allow mutating actions when the live run snapshot for this session currently exposes
    // a matching awaiting_decision receipt with batchId and opaque host decisionToken.
    const hostAllowsCurrentDecision = !staleTurn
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

    const rawToken = hostAllowsCurrentDecision && isOpaqueToken(item.decisionToken)
      ? item.decisionToken
      : undefined;
    const invalidatedList = uiState?.invalidatedTokens[item.runId];
    const tokenInvalidated = rawToken !== undefined && invalidatedList?.includes(rawToken) === true;
    const decisionToken = tokenInvalidated ? undefined : rawToken;

    if (
      item.stage !== undefined
      || item.outcome !== undefined
      || item.targetBranch !== undefined
      || (item.paths && item.paths.length > 0)
      || item.decisionToken !== undefined
    ) {
      hasStructuredItems = true;
    }

    const effectiveStage = staleTurn ? 'complete' : item.stage;
    const outcome = staleTurn
      ? resolveEffectiveOutcome(item)
      : resolveEffectiveOutcome(item, liveWorktree);
    const isAwaitingDecision = !staleTurn && !queued && effectiveStage === 'awaiting_decision';
    const isActive = queued || (!isAwaitingDecision && !staleTurn && item.status === 'processing');
    const verified = isVerifiedSmartMergeOutcome(outcome) && !isAwaitingDecision && !isActive;

    const effectiveItem: SessionSmartMergeItem = {
      ...item,
      ...(itemBatchId ? { batchId: itemBatchId } : {}),
      ...(effectiveStage ? { stage: effectiveStage } : {}),
      ...(outcome ? { outcome } : {}),
    };
    effectiveItems.push(effectiveItem);

    const targetBranch = item.targetBranch ?? (!staleTurn ? liveWorktree?.baseBranch : undefined);
    if (targetBranch) targetBranches.add(targetBranch);

    if (isAwaitingDecision) {
      awaitingDecisionCount++;
      if (outcome === 'conflict') conflictCount++;
      else if (outcome === 'diverged') divergedCount++;
      else blockedCount++;
    } else if (isActive) {
      activeCount++;
    } else if (outcome === 'newly_merged') {
      newlyMergedCount++;
    } else if (outcome === 'already_integrated') {
      alreadyIntegratedCount++;
    } else if (outcome === 'acknowledged') {
      acknowledgedCount++;
    } else if (outcome === 'skipped') {
      skippedCount++;
    } else if (outcome === 'conflict') {
      conflictCount++;
    } else if (outcome === 'diverged') {
      divergedCount++;
    } else {
      blockedCount++;
    }

    const baseActions: SmartMergeDecisionAction[] = isAwaitingDecision && itemBatchId && decisionToken
      ? outcome === 'conflict'
        ? ['resolve', 'skip']
        : outcome === 'diverged'
          ? ['acknowledge', 'skip']
          : []
      : [];
    const unsupportedKey = decisionToken ? `${item.runId}\0${decisionToken}` : '';
    const unsupported = unsupportedKey ? uiState?.unsupportedActions[unsupportedKey] : undefined;
    const allowedActions = unsupported?.includes('*')
      ? []
      : unsupported
        ? baseActions.filter(action => !unsupported.includes(action))
        : baseActions;
    const decisionKind = allowedActions.length > 0 && (outcome === 'conflict' || outcome === 'diverged')
      ? outcome
      : undefined;

    const sourceFingerprint = smartMergeReceiptFingerprint(item, liveWorktree);
    const savedNotice = uiState?.decisionNotices[item.runId];
    const notice = savedNotice && (
      savedNotice.sourceFingerprint === sourceFingerprint
      || (savedNotice.kind === 'stale' && !decisionToken)
      || (savedNotice.kind === 'unsupported' && unsupported !== undefined)
    )
      ? savedNotice
      : undefined;

    const stageLabel = queued
      ? t('wtSmartMergeStageQueued')
      : effectiveStage && (isActive || isAwaitingDecision)
        ? smartMergeStageLabel(effectiveStage, t)
        : isActive
          ? t('wtSmartMergeStageProcessing')
          : undefined;
    const outcomeLabel = !queued && (!isActive || isAwaitingDecision)
      ? smartMergeOutcomeLabel(outcome, t)
      : undefined;

    const cleaned = item.cleanup === 'removed'
      ? true
      : item.cleanup === 'retained'
        ? false
        : item.cleaned;
    const keptWorktree = outcome === 'acknowledged'
      || outcome === 'skipped'
      || item.keptWorktree === true
      || item.extraChanges === true
      || cleaned === false
      || (liveWorktree?.status === 'active' && !isActive);

    const reasonText = staleTurn
      ? t('wtSmartMergeStaleTurn')
      : item.reason && !(outcome === 'conflict' && item.reason === 'conflict')
        && !(outcome === 'diverged' && item.reason === 'diverged')
        && !(outcome === 'skipped' && (item.reason === 'skipped' || item.reason === 'user_skipped'))
        && !(outcome === 'acknowledged' && ['acknowledged', 'acknowledged_without_proof', 'user_acknowledged'].includes(item.reason))
        && !(outcome === 'already_integrated' && item.reason === 'verified_external')
        ? sanitizeSmartMergeErrorText(agentMergeReason(item.reason, t), rawToken)
        : undefined;

    const title = liveRun?.description.trim() || seedById.get(item.runId)?.title || item.runId;
    const paths = item.paths ?? [];
    const pathKey = `${batchKey}:${item.runId}:${item.turn}`;
    const submittingAction = uiState?.activeDecisions[item.runId]?.action;
    const tone = rowToneFor(item.status, effectiveStage, outcome, queued);

    rows.push({
      runId: item.runId,
      turn: item.turn,
      title,
      status: item.status,
      queued,
      active: isActive,
      verified,
      staleTurn,
      ...(itemBatchId ? { batchId: itemBatchId } : {}),
      ...(effectiveStage ? { stage: effectiveStage } : {}),
      ...(stageLabel ? { stageLabel } : {}),
      ...(outcome ? { outcome } : {}),
      ...(outcomeLabel ? { outcomeLabel } : {}),
      tone,
      ...(item.reason ? { reason: item.reason } : {}),
      ...(reasonText ? { reasonText } : {}),
      ...(item.commit ? { commit: item.commit } : {}),
      ...(targetBranch ? { targetBranch } : {}),
      paths,
      pathsExpanded: paths.length > 0 && uiState?.expandedPaths[pathKey] === true,
      ...(cleaned !== undefined ? { cleaned } : {}),
      keptWorktree,
      extraChanges: item.extraChanges === true,
      canInspect: canInspectRun && liveRun !== undefined && liveWorktree !== undefined,
      ...(decisionKind ? { decisionKind } : {}),
      allowedActions,
      ...(decisionKind && decisionToken ? { decisionToken } : {}),
      ...(submittingAction ? { submittingAction } : {}),
      ...(notice ? { notice } : {}),
      sourceFingerprint,
    });
  }

  const totalCount = rows.length;
  const settledCount = newlyMergedCount + alreadyIntegratedCount;
  const hasActiveDecisionsInFlight = rows.some(row => row.submittingAction !== undefined);
  const hasActiveItems = isSubmitting || activeCount > 0 || hasActiveDecisionsInFlight;
  const targetBranch = targetBranches.size === 1 ? [...targetBranches][0] : undefined;

  const summary: SessionSmartMergeSummary = isSubmitting && rows.every(row => row.queued)
    ? {
      kind: 'processing',
      tone: 'info',
      text: t('wtSmartMergeStarting'),
      ...zeroSummaryCounts(),
      processingCount: rows.length,
    }
    : summarizeItems(effectiveItems, t, runById);

  const phase: SmartMergeWorkflowView['phase'] = isSubmitting && activeCount === totalCount && rows.every(row => row.queued)
    ? 'submitting'
    : activeCount > 0 || hasActiveDecisionsInFlight
      ? 'processing'
      : awaitingDecisionCount > 0
        ? 'awaiting_decision'
        : 'result';

  const canToggleDetails = totalCount > 0;
  const hasUnsettledOrAttention = hasActiveItems
    || awaitingDecisionCount > 0
    || conflictCount > 0
    || divergedCount > 0
    || blockedCount > 0
    || acknowledgedCount > 0
    || skippedCount > 0;
  const explicitExpanded = uiState?.expandedByBatch[batchKey];
  const detailsExpanded = canToggleDetails
    ? explicitExpanded !== undefined
      ? explicitExpanded
      : hasUnsettledOrAttention || totalCount <= COMPACT_AUTO_EXPAND_LIMIT
    : false;
  const canDismiss = !hasActiveItems && awaitingDecisionCount === 0;

  return {
    batchKey,
    ...(activeBatchId ? { batchId: activeBatchId } : {}),
    phase,
    ...(targetBranch ? { targetBranch } : {}),
    totalCount,
    settledCount,
    newlyMergedCount,
    alreadyIntegratedCount,
    acknowledgedCount,
    skippedCount,
    conflictCount,
    divergedCount,
    blockedCount,
    activeCount,
    awaitingDecisionCount,
    hasActiveItems,
    hasStructuredItems,
    summary,
    detailsExpanded,
    canToggleDetails,
    canDismiss,
    dismissed: canDismiss && uiState?.dismissedBatchKey === batchKey,
    rows,
  };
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

export function agentMergeReason(reason: string, t: Translate): string {
  if (reason.startsWith('CONFLICT_TEXT_')) return t('wtSmartMergeTextLimit');
  switch (reason) {
    case 'owner_unavailable': case 'target_write_denied': return t('wtAgentMergeNoOwner');
    case 'owner_model_unavailable': case 'review_route_changed': case 'unsupported_reviewer': return t('wtAgentMergeNoModel');
    case 'snapshot_changed': case 'checkout_changed': case 'overlapping_changes': case 'target_dirty': case 'target_changed': case 'turn_changed': case 'run_changed': case 'task_context_changed': return t('wtAgentMergeChanged');
    case 'conflict': return t('wtConflict');
    case 'diverged': return t('wtAgentMergeDiverged');
    case 'confined_file_only_resolver_unavailable': case 'resolution_requires_builtin_git': case 'resolution_requires_text_markers': case 'resolution_scope_unsupported': return t('wtSmartMergeTextLimit');
    case 'resolver_authority_changed': return t('wtAgentMergeNoOwner');
    case 'unresolved_markers': case 'resolution_scope_changed': case 'resolution_incomplete': case 'conflict_resolution_failed': return t('wtAgentMergeResolveFailed');
    case 'skipped': case 'user_skipped': return t('wtAgentMergeSkippedHint');
    case 'acknowledged': case 'acknowledged_without_proof': case 'user_acknowledged': return t('wtAgentMergeAckHint');
    case 'decision_stale': case 'stale_decision': case 'invalid_decision_token': case 'batch_changed': return t('wtSmartMergeDecisionStale');
    case 'unsupported_action': return t('wtSmartMergeDecisionUnsupported');
    case 'already_processing': return t('wtSmartMergeAlreadyProcessing');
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
    return true;
  }
  if (info.status === 'needs_attention' || info.outcome === 'acknowledged' || info.outcome === 'skipped') {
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
  if (worktree?.acknowledgedWithoutProof || info.outcome === 'acknowledged') {
    return {
      status: 'merged',
      tone: 'warning',
      badge: t('wtAgentMergeMarkedOnly'),
      detail: t('wtAgentMergeUnverifiedKept'),
      retainedWorktree: true,
    };
  }

  const retainedWorktree = isWorktreeRetainedAfterAgentMerge(worktree, info);
  const detailParts: string[] = [];

  if (info.verified === false) {
    detailParts.push(t('wtAgentMergeUnverifiedKept'));
  }
  if (info.extraChanges === true) {
    detailParts.push(t('wtAgentMergeExtraChangesKept'));
  }
  if (info.reason) {
    detailParts.push(agentMergeReason(info.reason, t));
  }

  if (info.status === 'processing') {
    const stageText = info.stage ? smartMergeStageLabel(info.stage, t) : undefined;
    return {
      status: 'processing',
      tone: 'info',
      badge: stageText ? `${t('wtAgentMergeProcessing')} · ${stageText}` : t('wtAgentMergeProcessing'),
      detail: detailParts.join(' · ') || t('wtAgentMergeProcessingHint'),
      ...(info.commit ? { commit: info.commit } : {}),
      retainedWorktree: false,
    };
  }

  if (info.status === 'needs_attention' || info.verified === false) {
    return {
      status: 'needs_attention',
      tone: 'warning',
      badge: retainedWorktree ? t('wtAgentMergeNeedsAttentionKept') : t('wtAgentMergeNeedsAttention'),
      detail: detailParts.join(' · ') || t('wtAgentMergeNeedsAttentionHint'),
      ...(info.commit ? { commit: info.commit } : {}),
      retainedWorktree,
    };
  }

  if (retainedWorktree) {
    return {
      status: 'merged',
      tone: 'warning',
      badge: t('wtAgentMergeMergedKept'),
      detail: detailParts.join(' · ') || t('wtAgentMergeKeptDefaultHint'),
      ...(info.commit ? { commit: info.commit } : {}),
      retainedWorktree: true,
    };
  }

  if (info.outcome === 'already_integrated' && detailParts.length === 0) {
    detailParts.push(t('wtSmartMergeOutcomeAlreadyIntegrated'));
  } else if (info.cleaned === true && detailParts.length === 0) {
    detailParts.push(t('wtCleaned'));
  }

  return {
    status: 'merged',
    tone: 'success',
    badge: info.cleaned === true ? t('wtAgentMergeMergedCleaned') : t('wtAgentMergeMerged'),
    ...(detailParts.length > 0 ? { detail: detailParts.join(' · ') } : {}),
    ...(info.commit ? { commit: info.commit } : {}),
    retainedWorktree: false,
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
