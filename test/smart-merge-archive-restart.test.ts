import assert from 'node:assert/strict';
import { mkdtempDisposableSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { historySummary, manualMember } from '../src/ui/worktree-state.ts';
import { makeT } from './native-ui-helpers.ts';

test('seven historical acknowledgements remain readable without being admitted to a managed batch', async t => {
  const temp = mkdtempDisposableSync(join(tmpdir(), 'octopus-managed-archive-'));
  t.after(() => temp.remove());
  const storagePath = join(temp.path, 'local-agent-runs.json');
  const before = new LocalAgentRunTracker({ storagePath });
  const ids: string[] = [];
  for (let i = 0; i < 7; i++) {
    const path = join(temp.path, 'worktrees', `old-${i}`);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'keep'), `work-${i}`);
    const wt = { status: 'active' as const, path, branch: `octopus/old-${i}`, baseBranch: 'main',
      repoRoot: temp.path, baseCommit: '1'.repeat(40) };
    const id = before.start({ sessionId: 'owner', category: 'deep', background: true, readOnly: false, description: `task-${i}`, worktree: wt });
    before.finish(id, { phase: 'completed', response: `original-${i}` });
    before.updateWorktree(id, { ...wt, status: i === 0 ? 'active' : 'merged', acknowledgedWithoutProof: true, agentMerge: {
      status: 'merged', turn: 1, outcome: 'acknowledged', stage: 'complete', cleanup: 'retained',
      ...(i === 1 && { status: 'needs_attention', stage: 'awaiting_decision', outcome: 'blocked',
        progress: [{ at: 1, step: 'exception', reason: 'conflict' }], decisionToken: 'stale' } as const),
      batchId: 'historical', batchStartedAt: 1, targetBranch: 'main', reason: 'user_acknowledged',
    } });
    ids.push(id);
  }
  before.flushToDisk();
  const shard = JSON.parse(readFileSync(storagePath, 'utf8')).runs.find((r: { runId: string }) => r.runId === ids[1]);
  const file = join(storagePath + '.runs', shard.file);
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  Object.assign(stored.snapshot.worktree.agentMerge, { stage: 'awaiting_decision', status: 'needs_attention', outcome: 'blocked', decisionToken: 'stale' });
  writeFileSync(file, JSON.stringify(stored));
  const tracker = new LocalAgentRunTracker({ storagePath });
  const cfg = { ...createDefaultRoutingConfig(), localAgents: { ...createDefaultLocalAgentsConfig(),
    worktreeAutoAgentMerge: true, worktreeCleanupAfterMerge: true } };
  const host = new LocalAgentTools({ logger: { warn() {} }, llm: { prepareCall() { assert.fail('must not re-review archived work'); } } } as never,
    { config: () => cfg, root: () => true }, { stateDir: temp.path, tracker });
  t.after(() => host.stopMaintenanceTimers());
  assert.equal((await host.routeActions().manualMerge!({ action: 'targets',
    members: ids.map(runId => ({ runId, turn: 1, sessionId: 'owner' })) })).ok, false);
  const history = tracker.list('owner');
  assert.deepEqual(new Set(history.map(item => item.runId)), new Set(ids));
  assert.ok(history.every(item => !manualMember(item) && historySummary(item.worktree, makeT('zh'))?.badge.includes('未经 Git 核实')));
  for (const [i, id] of ids.entries()) {
    const history = tracker.turnResult(id, 1)!;
    assert.equal(history.response, `original-${i}`);
    assert.equal(history.agentMerge?.outcome, 'acknowledged');
    assert.equal(history.agentMerge?.commit, undefined);
    assert.equal(readFileSync(join(tracker.get(id)!.worktree!.path, 'keep'), 'utf8'), `work-${i}`);
  }
});
