import type { LocalAgentRunSnapshot, LocalAgentWorktreeInfo } from '../../src/core/local-agent-runs.ts';

export function worktreeFixtures(tree: Partial<LocalAgentWorktreeInfo>, run: Partial<LocalAgentRunSnapshot>) {
  function makeWorktree(extra: Record<string, unknown> = {}): LocalAgentWorktreeInfo {
    return {
      path: '/repo/.worktrees/task-1', branch: 'octopus/task-1', baseBranch: 'main',
      baseCommit: '111111111111', repoRoot: '/repo', status: 'active', ...tree, ...extra,
    } as LocalAgentWorktreeInfo;
  }
  function makeRun(extra: Partial<LocalAgentRunSnapshot> = {}): LocalAgentRunSnapshot {
    return {
      runId: 'run-1', sessionId: 'sess-1', description: 'Update auth middleware',
      background: false, category: 'deep', readOnly: false, phase: 'completed',
      startedAt: 1000, updatedAt: 2000, finishedAt: 2000, turns: 1, events: [],
      canCancel: false, canResume: true, worktree: makeWorktree(), ...run, ...extra,
    };
  }
  return { makeRun, makeWorktree };
}
