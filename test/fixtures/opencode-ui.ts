import { worktreeFixtures } from './worktree-ui.ts';

export const { makeRun, makeWorktree } = worktreeFixtures({
  path: '/repo/.worktrees/wt-1', branch: 'octopus/wt-1',
}, { sessionId: 'sess-p4', description: 'Review single-file edit' });
