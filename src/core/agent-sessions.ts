import { pendingPublication, isLocalAgentRunLive, safeSlice, type LocalAgentRunSnapshot } from './local-agent-runs.ts';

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

export function sessionSummary(run: LocalAgentRunSnapshot) {
  return {
    runId: run.runId, owner: run.sessionId, title: run.sessionTitle || run.description,
    agent: run.agent, accountId: run.accountId, threadId: run.threadId, model: run.model,
    project: run.worktree?.repoRoot || run.cwd, branch: run.worktree?.branch,
    updatedAt: run.finishedAt ?? run.updatedAt, turns: run.turns ?? 1, phase: run.phase,
    archived: !!run.sessionArchived, live: isLocalAgentRunLive(run.phase),
    pending: !!run.queuedPrompts?.length || !!run.worktree && pendingPublication(run.worktree),
    activeWorktree: run.worktree?.status === 'active',
  };
}

export type SessionSummary = ReturnType<typeof sessionSummary>;
export type SessionAction =
  | { action: 'list' }
  | { action: 'open' | 'archive' | 'restore' | 'sync' | 'nativeArchive' | 'nativeRestore' | 'forget'; runId: string; turn: number }
  | { action: 'rename'; runId: string; turn: number; title: string; native: boolean };
export type SessionResult = { sessions: SessionSummary[]; native?: 'named' | 'imported' | 'archived' | 'restored' };
