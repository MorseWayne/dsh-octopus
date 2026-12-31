import type { NativeCleanup } from './local-agents.ts';
import { hasOutstandingLocalAgentWork, hasCheckoutBackups, pendingPublication, isLocalAgentRunLive, runTokenCount, safeSlice, type LocalAgentRunSnapshot } from './local-agent-runs.ts';

export const SESSION_PATH = 'api/octopus/sessions';
export const DEFAULT_TITLE_PREFIX = '🐙';

export function cleanTitle(value: string) {
  return safeSlice(value.replace(/[\p{Cc}\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069\s]+/gu, ' ').trim(), 200).trim();
}

export function nativeTitle(value: string, prefix = DEFAULT_TITLE_PREFIX) {
  const title = cleanTitle(value);
  const label = cleanTitle(prefix);
  return label && title && !title.startsWith(label + ' ') ? label + ' ' + title : title;
}

export type SessionStorage = { runBytes: number; turnsBytes: number };

function validTime(value?: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

// Array.map(sessionSummary) passes the array index as the second argument.
export function sessionSummary(run: LocalAgentRunSnapshot, storage?: SessionStorage | number) {
  const createdAt = validTime(run.startedAt) ? run.startedAt : undefined;
  const durationMs = validTime(run.durationMs) ? run.durationMs :
    createdAt !== undefined && validTime(run.finishedAt) && run.finishedAt >= createdAt ? run.finishedAt - createdAt : undefined;
  const totalTokens = run.telemetry ? run.telemetry.cumulative.total : runTokenCount(run.usage);
  return {
    ...(run.resumeBlocked && { ownerState: run.resumeBlocked }),
    ...(!isLocalAgentRunLive(run.phase) && run.worktree?.status !== 'active' &&
      hasOutstandingLocalAgentWork(run) && { outstanding: true }),
    runId: run.runId, owner: run.sessionId, title: run.sessionTitle || run.description,
    ...(run.nativeStorage && { nativeStorage: run.nativeStorage }),
    agent: run.agent, accountId: run.accountId, threadId: run.threadId, model: run.model,
    project: run.worktree?.repoRoot || run.cwd, branch: run.worktree?.branch,
    updatedAt: run.finishedAt ?? run.updatedAt, turns: run.turns ?? 1, phase: run.phase,
    archived: !!run.sessionArchived, live: isLocalAgentRunLive(run.phase),
    pending: !!run.queuedPrompts?.length || !!run.worktree && pendingPublication(run.worktree),
    ...(run.worktree && { worktreeStatus: run.worktree.status, worktreePath: run.worktree.path }),
    ...(run.worktree && (hasCheckoutBackups(run.worktree) || run.worktree.agentMerge?.cleanup === 'partial') && { recovery: true }),
    activeWorktree: run.worktree?.status === 'active',
    ...(createdAt !== undefined && { createdAt }),
    ...(durationMs !== undefined && { durationMs }),
    ...(totalTokens !== undefined && { totalTokens }),
    ...(typeof storage === 'object' && { runBytes: storage.runBytes, turnsBytes: storage.turnsBytes,
      storageBytes: storage.runBytes + storage.turnsBytes }),
  };
}

export type SessionSummary = ReturnType<typeof sessionSummary>;
export function isSessionSafelyDeletable(row: Pick<SessionSummary, 'live' | 'pending' | 'activeWorktree' | 'recovery' | 'outstanding'>): boolean {
  return !row.live && !row.pending && !row.activeWorktree && !row.recovery && !row.outstanding;
}

export type SessionBatchSkipReason = 'missing' | 'stale' | 'live' | 'pending' | 'active_worktree' | 'busy' | 'worktree_failed' | 'unreadable' | 'recovery';
export type NativeCleanupSummary = Record<'archived' | 'deleted' | 'skipped' | 'unsupported' | 'failed', number>;
export type SessionBatchResult = {
  nativeCleanup?: NativeCleanupSummary;
  action: 'batchArchive' | 'batchRestore' | 'batchForget';
  requested: number;
  succeeded: number;
  skipped: Array<{ runId: string; reason: SessionBatchSkipReason }>;
  freedBytes: number;
  freedWorktrees?: number;
};

export type NativePending = {
  id: string; runId: string; agent: string; accountId?: string; action: 'archive' | 'delete'; canRetry: boolean;
};
export type ForceDeleteItem = {
  runId: string; turn: number; token?: string; reason?: string;
  path?: string; branch?: string; changedFiles?: number; unmergedCommits?: number;
  /** For partial results an absent flag means unknown, never assume intact. */
  recordDeleted?: boolean; worktreeDeleted?: boolean; branchDeleted?: boolean;
};
export type ForceDeleteAction =
  | { action: 'previewForceDelete'; mode: 'keep' | 'discard'; targets: Array<{ runId: string; turn: number }>; runId?: never }
  | { action: 'confirmForceDelete'; mode: 'keep' | 'discard'; targets: Array<{ runId: string; turn: number; token: string }>; runId?: never };
export type SessionAction =
  | ForceDeleteAction
  | { action: 'retryNative' | 'dismissNative'; id: string; runId?: never }
  | { action: 'list' }
  | { action: 'batchForget'; onlySettled?: boolean | undefined; targets: Array<{ runId: string; turn: number }>; nativeCleanup?: NativeCleanup | undefined; force?: boolean; runId?: never }
  | { action: 'batchArchive' | 'batchRestore'; targets: Array<{ runId: string; turn: number }>; runId?: never }
  | { action: 'stop' | 'open' | 'archive' | 'restore' | 'sync' | 'nativeArchive' | 'nativeRestore'; runId: string; turn: number }
  | { action: 'forget'; runId: string; turn: number; nativeCleanup?: NativeCleanup | undefined; force?: boolean }
  | { action: 'rename'; runId: string; turn: number; title: string; native: boolean };
export type SessionResult = { forceItems?: ForceDeleteItem[]; pendingNative?: NativePending[]; nativeCleanup?: NativeCleanupSummary; sessions: SessionSummary[]; batch?: SessionBatchResult; freedWorktree?: boolean; native?: 'named' | 'imported' | 'archived' | 'restored' };
