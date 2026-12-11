import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { createLocalAgentWorktree } from '../src/adapter/dsh/local-agent-worktree.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';

// Reproduce an externally applied patch which was adjusted on main and then
// explicitly marked merged. The mark acknowledges the task, not file removal.
for (const cleanup of [false, true]) test(`refresh after restart preserves a divergent marked worktree (cleanup ${cleanup})`, async t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'octopus-mark-retention-'));
  t.after(() => temp.remove());
  const repo = join(temp.path, 'repo');
  const stateDir = join(temp.path, 'state');
  const storagePath = join(stateDir, 'local-agent-runs.json');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  writeFileSync(join(repo, 'feature'), 'original\n');
  git('add', 'feature');
  git('commit', '-qm', 'baseline');
  const wt = await createLocalAgentWorktree(repo, 'marked', join(stateDir, 'worktrees'));
  writeFileSync(join(wt.path, 'feature'), 'worker version\n');
  writeFileSync(join(repo, 'feature'), 'integrated and revised on main\n');
  git('commit', '-qam', 'integrate');
  const head = git('rev-parse', 'HEAD');
  const first = new LocalAgentRunTracker({ storagePath });
  const id = first.start({ worktree: wt, agent: 'codex', readOnly: false, background: true, description: 'implement feature', category: 'deep' });
  first.finish(id, { phase: 'completed', response: 'original result' });
  first.updateWorktree(id, { ...wt, status: 'merged', mergedVia: 'agent', mergedAt: Date.now(), reconcileState: 'diverged' });
  const tracker = new LocalAgentRunTracker({ storagePath });
  const localAgents = { ...createDefaultLocalAgentsConfig(), worktreeCleanupAfterMerge: cleanup, worktreeAutoCleanDays: 0 };
  const routing = { ...createDefaultRoutingConfig(), localAgents };
  const tools = new LocalAgentTools({ logger: { warn() {} } } as never, { config: () => routing, root: () => true }, { tracker, stateDir });
  try {
    await tools.inspectWorktrees();
    await tools.runScheduledWorktreeMaintenance();
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(readFileSync(join(wt.path, 'feature'), 'utf8'), 'worker version\n');
    assert.ok(git('branch', '--list', wt.branch));
    assert.equal(tracker.get(id)?.worktree?.status, 'merged');
    assert.equal(tracker.turnResult(id, 1)?.response, 'original result');
  } finally { tools.stopMaintenanceTimers(); tracker.flushToDisk(); }
});
