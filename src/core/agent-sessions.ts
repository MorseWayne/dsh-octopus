import { pendingPublication, isLocalAgentRunLive, runTokenCount, safeSlice, type LocalAgentRunSnapshot } from './local-agent-runs.ts';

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
  const totalTokens = runTokenCount(run.usage);
  return {
    runId: run.runId, owner: run.sessionId, title: run.sessionTitle || run.description,
    agent: run.agent, accountId: run.accountId, threadId: run.threadId, model: run.model,
    project: run.worktree?.repoRoot || run.cwd, branch: run.worktree?.branch,
    updatedAt: run.finishedAt ?? run.updatedAt, turns: run.turns ?? 1, phase: run.phase,
    archived: !!run.sessionArchived, live: isLocalAgentRunLive(run.phase),
    pending: !!run.queuedPrompts?.length || !!run.worktree && pendingPublication(run.worktree),
    ...(run.worktree && { worktreeStatus: run.worktree.status }),
    activeWorktree: run.worktree?.status === 'active',
    ...(createdAt !== undefined && { createdAt }),
    ...(durationMs !== undefined && { durationMs }),
    ...(totalTokens !== undefined && { totalTokens }),
    ...(typeof storage === 'object' && { runBytes: storage.runBytes, turnsBytes: storage.turnsBytes,
      storageBytes: storage.runBytes + storage.turnsBytes }),
  };
}

export type SessionSummary = ReturnType<typeof sessionSummary>;
export function isSessionSafelyDeletable(row: Pick<SessionSummary, 'live' | 'pending' | 'activeWorktree'>): boolean {
  return !row.live && !row.pending && !row.activeWorktree;
}

export type SessionBatchSkipReason = 'missing' | 'stale' | 'live' | 'pending' | 'active_worktree' | 'busy' | 'worktree_failed';
export type SessionBatchResult = {
  action: 'batchArchive' | 'batchRestore' | 'batchForget';
  requested: number;
  succeeded: number;
  skipped: Array<{ runId: string; reason: SessionBatchSkipReason }>;
  freedBytes: number;
  freedWorktrees?: number;
};

export type SessionAction =
  | { action: 'list' }
  | { action: 'batchForget'; targets: Array<{ runId: string; turn: number }>; force?: boolean; runId?: never }
  | { action: 'batchArchive' | 'batchRestore'; targets: Array<{ runId: string; turn: number }>; runId?: never }
  | { action: 'open' | 'archive' | 'restore' | 'sync' | 'nativeArchive' | 'nativeRestore'; runId: string; turn: number }
  | { action: 'forget'; runId: string; turn: number; force?: boolean }
  | { action: 'rename'; runId: string; turn: number; title: string; native: boolean };
export type SessionResult = { sessions: SessionSummary[]; batch?: SessionBatchResult; freedWorktree?: boolean; native?: 'named' | 'imported' | 'archived' | 'restored' };
