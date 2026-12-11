import type { LocalAgentRunSnapshot, LocalAgentWorktreeInfo } from '../core/local-agent-runs.ts';
import type { LocalAgentsConfig } from '../core/local-agents.ts';
import type { Translate } from './settings-copy.ts';

export type WorktreeAgentMergeStatus = 'processing' | 'merged' | 'needs_attention';

export interface WorktreeAgentMergeInfo {
  status: WorktreeAgentMergeStatus;
  reason?: string;
  commit?: string;
  cleaned?: boolean;
  verified?: boolean;
  keptWorktree?: boolean;
  extraChanges?: boolean;
  turn?: number;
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
  status: 'merged' | 'needs_attention';
  reason?: string;
}

export interface SessionSmartMergeState {
  sessionId: string;
  phase: 'submitting' | 'result' | 'processing' | 'error';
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
  attentionCount: number;
}

// Shared in-flight lock so the dock, tool card, activity row, inspector, and diff reviewer
// cannot trigger overlapping mutations or duplicate POSTs for the same run.
const activeWorktreeActions = new Map<string, SharedWorktreeAction>();
const actionListeners = new Set<() => void>();

// Session-scoped smart-merge state & in-flight guard so switching sessions never leaks
// stale status and double-clicks never send duplicate batch POSTs.
const MAX_TRACKED_SMART_MERGE_SESSIONS = 64;
const sessionSmartMergeStates = new Map<string, SessionSmartMergeState>();
const sessionSmartMergeListeners = new Set<() => void>();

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

export function getSessionSmartMergeState(sessionId?: string): SessionSmartMergeState | undefined {
  const key = typeof sessionId === 'string' ? sessionId.trim() : '';
  return key ? sessionSmartMergeStates.get(key) : undefined;
}

export function isSessionSmartMergeBusy(sessionId?: string): boolean {
  return getSessionSmartMergeState(sessionId)?.phase === 'submitting';
}

function writeSessionSmartMergeState(key: string, next: SessionSmartMergeState): void {
  sessionSmartMergeStates.delete(key);
  if (sessionSmartMergeStates.size >= MAX_TRACKED_SMART_MERGE_SESSIONS) {
    const oldest = sessionSmartMergeStates.keys().next().value;
    if (oldest !== undefined) sessionSmartMergeStates.delete(oldest);
  }
  sessionSmartMergeStates.set(key, next);
  notifySessionSmartMergeListeners();
}

export function tryBeginSessionSmartMerge(sessionId: string): boolean {
  const key = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!key) return false;
  if (sessionSmartMergeStates.get(key)?.phase === 'submitting') return false;
  writeSessionSmartMergeState(key, { sessionId: key, phase: 'submitting', updatedAt: Date.now() });
  return true;
}

export function setSessionSmartMergeState(
  sessionId: string,
  state: Omit<SessionSmartMergeState, 'sessionId' | 'updatedAt'>,
): void {
  const key = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!key) return;
  writeSessionSmartMergeState(key, {
    sessionId: key,
    ...state,
    updatedAt: Date.now(),
  });
}

export function clearSessionSmartMergeState(sessionId?: string): void {
  if (sessionId === undefined) {
    if (sessionSmartMergeStates.size === 0) return;
    sessionSmartMergeStates.clear();
    notifySessionSmartMergeListeners();
    return;
  }
  const key = sessionId.trim();
  if (!key || !sessionSmartMergeStates.delete(key)) return;
  notifySessionSmartMergeListeners();
}

// Also show batch results received through SSE (automatic merge, another tab,
// or after refresh). Never combine receipts from different batches or turns.
export function latestSmartMerge(runs: readonly LocalAgentRunSnapshot[], sessionId: string): SessionSmartMergeState | undefined {
  let latest: { id: string; at: number } | undefined;
  const items: SessionSmartMergeItem[] = [];
  for (const run of runs) {
    const r = run.worktree?.agentMerge;
    if (run.sessionId !== sessionId || !r?.batchId || typeof r.batchStartedAt !== 'number' || r.turn !== (run.turns ?? 1)) continue;
    if (!latest || r.batchStartedAt > latest.at) {
      latest = { id: r.batchId, at: r.batchStartedAt };
      items.length = 0;
    }
    if (r.batchId === latest.id && r.status !== 'processing') {
      items.push({ runId: run.runId, turn: r.turn, status: r.status, ...(r.reason ? { reason: r.reason } : {}) });
    }
  }
  if (latest && items.length) return { sessionId, updatedAt: latest.at, phase: 'result', items };
}

export function formatSessionSmartMergeSummary(
  state: SessionSmartMergeState | undefined,
  t: Translate,
): SessionSmartMergeSummary | undefined {
  if (!state || state.phase === 'submitting') return undefined;
  if (state.phase === 'processing') {
    return {
      kind: 'processing',
      tone: 'info',
      text: t('wtSmartMergeAlreadyProcessing'),
      mergedCount: 0,
      attentionCount: 0,
    };
  }
  if (state.phase === 'error') {
    const reason = agentMergeReason(state.error?.trim() || 'smart_merge_failed', t);
    return {
      kind: 'error',
      tone: 'error',
      text: t('wtSmartMergeFailed', { reason }),
      mergedCount: 0,
      attentionCount: 0,
    };
  }
  const items = state.items ?? [];
  let mergedCount = 0;
  let attentionCount = 0;
  const reasons = new Set<string>();
  for (const item of items) {
    if (item.status === 'merged') {
      mergedCount++;
    } else if (item.status === 'needs_attention') {
      attentionCount++;
      if (item.reason) reasons.add(agentMergeReason(item.reason, t));
    }
  }
  const detail = reasons.size > 0 ? [...reasons].join(' · ') : undefined;
  if (mergedCount > 0 && attentionCount > 0) {
    return {
      kind: 'mixed',
      tone: 'warning',
      text: t('wtSmartMergeSummaryMixed', { merged: mergedCount, attention: attentionCount }),
      ...(detail ? { detail } : {}),
      mergedCount,
      attentionCount,
    };
  }
  if (mergedCount > 0) {
    return {
      kind: 'merged',
      tone: 'success',
      text: t('wtSmartMergeSummaryMerged', { count: mergedCount }),
      mergedCount,
      attentionCount: 0,
    };
  }
  if (attentionCount > 0) {
    return {
      kind: 'needs_attention',
      tone: 'warning',
      text: t('wtSmartMergeSummaryAttention', { count: attentionCount }),
      ...(detail ? { detail } : {}),
      mergedCount: 0,
      attentionCount,
    };
  }
  return {
    kind: 'empty',
    tone: 'info',
    text: t('wtSmartMergeSummaryEmpty'),
    mergedCount: 0,
    attentionCount: 0,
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
  if (!runId || activeWorktreeActions.has(runId)) return false;
  activeWorktreeActions.set(runId, action);
  notifyWorktreeActionListeners();
  return true;
}

export function releaseWorktreeAction(runId: string): void {
  if (!activeWorktreeActions.delete(runId)) return;
  notifyWorktreeActionListeners();
}

function cleanOptionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function agentMergeReason(reason: string, t: Translate): string {
  switch (reason) {
    case 'owner_unavailable': case 'target_write_denied': return t('wtAgentMergeNoOwner');
    case 'owner_model_unavailable': case 'review_route_changed': case 'unsupported_reviewer': return t('wtAgentMergeNoModel');
    case 'snapshot_changed': case 'checkout_changed': case 'overlapping_changes': case 'target_dirty': case 'target_changed': case 'turn_changed': return t('wtAgentMergeChanged');
    case 'conflict': return t('wtConflict');
    case 'external_merge_unverified': return t('wtAgentMergeUnverifiedKept');
    case 'verified_external': return t('wtMergedExternal');
    case 'review_interrupted': return t('wtAgentMergeInterrupted');
    case 'run_ineligible': return t('wtAgentMergeIneligible');
    case 'turn_check_failed': case 'repository_checks_required': case 'diff_check_failed': case 'invalid_review': case 'ungrounded_review': case 'task_context_incomplete': case 'review_input_too_large': case 'diff_requires_manual_review': return t('wtAgentMergeChecks');
    default: return reason;
  }
}

export function isWorktreeAgentMergeStatus(value: unknown): value is WorktreeAgentMergeStatus {
  return value === 'processing' || value === 'merged' || value === 'needs_attention';
}

export function readWorktreeAgentMerge(worktree?: LocalAgentWorktreeInfo): WorktreeAgentMergeInfo | undefined {
  if (!worktree || typeof worktree !== 'object') return undefined;
  if (worktree.acknowledgedWithoutProof) return { status: 'merged', verified: false, keptWorktree: true };
  const raw = (worktree as { agentMerge?: unknown }).agentMerge;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (!isWorktreeAgentMergeStatus(record.status)) return undefined;

  const reason = cleanOptionalText(record.reason) ?? cleanOptionalText(record.message);
  const commit = cleanOptionalText(record.commit) ?? cleanOptionalText(worktree.mergeCommit);
  const cleaned = record.cleanup === 'removed' ? true : record.cleanup === 'retained' ? false :
    typeof record.cleaned === 'boolean' ? record.cleaned : undefined;
  const verified = typeof record.verified === 'boolean' ? record.verified : undefined;
  const keptFlag = record.keptWorktree === true || record.worktreeKept === true;
  const extraChanges = typeof record.extraChanges === 'boolean' ? record.extraChanges : undefined;
  const turn = typeof record.turn === 'number' && Number.isSafeInteger(record.turn) && record.turn >= 1
    ? record.turn
    : undefined;
  const updatedAt = typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
    ? record.updatedAt
    : undefined;

  return {
    status: record.status,
    ...(reason !== undefined ? { reason } : {}),
    ...(commit !== undefined ? { commit } : {}),
    ...(cleaned !== undefined ? { cleaned } : {}),
    ...(verified !== undefined ? { verified } : {}),
    ...(keptFlag ? { keptWorktree: true } : {}),
    ...(extraChanges !== undefined ? { extraChanges } : {}),
    ...(turn !== undefined ? { turn } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

export function isWorktreeRetainedAfterAgentMerge(
  worktree: LocalAgentWorktreeInfo | undefined,
  info: WorktreeAgentMergeInfo | undefined,
): boolean {
  if (!info) return false;
  if (info.keptWorktree === true || info.extraChanges === true || info.verified === false || info.cleaned === false) {
    return true;
  }
  if (info.status === 'needs_attention') {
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
  if (worktree?.acknowledgedWithoutProof) return {
    status: 'merged', tone: 'warning', badge: t('wtAgentMergeMarkedOnly'), detail: t('wtAgentMergeUnverifiedKept'), retainedWorktree: true,
  };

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
    return {
      status: 'processing',
      tone: 'info',
      badge: t('wtAgentMergeProcessing'),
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

  if (info.cleaned === true && detailParts.length === 0) {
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
