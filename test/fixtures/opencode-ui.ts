import type { LocalAgentWorktreeInfo } from '../../src/core/local-agent-runs.ts';
import { worktreeFixtures } from './worktree-ui.ts';

export const { makeRun, makeWorktree } = worktreeFixtures({
  path: '/repo/.worktrees/wt-1', branch: 'octopus/wt-1',
}, { sessionId: 'sess-p4', description: 'Review single-file edit' });

type OpenCodeEditMeta = { project: string; head: string; file: string; seal: string };

export function makeOpenCodeEditWorktree(
  extra: Record<string, unknown> = {},
  edit: OpenCodeEditMeta = { project: '/repo', head: 'abc123', file: 'src/app.ts', seal: 'seal-1' },
): LocalAgentWorktreeInfo {
  return makeWorktree({
    branch: 'opencode/edit-src-app',
    openCodeEdit: edit,
    ...extra,
  });
}
