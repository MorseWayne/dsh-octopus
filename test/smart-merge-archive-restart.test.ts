import assert from 'node:assert/strict';
import { mkdtempDisposableSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { buildSessionSmartMergeHistory, buildSessionSmartMergeWorkflow, clearSessionSmartMergeState,
  getSessionSmartMergeUiState, observeSessionSmartMergeRuns } from '../src/ui/worktree-agent-merge.ts';
import type { LocalAgentRunSnapshot } from '../src/core/local-agent-runs.ts';

// Seven user acknowledgements from the previous version: reopening the host
// or pressing Smart merge is not consent to re-review or remove them.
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
  assert.deepEqual(await host.routeActions().smartMerge!('owner'), { ok: true, items: [] });
  const view = { sessionId: 'owner', runs: tracker.list('owner'), canInspectRun: false, t: (key: string) => key };
  assert.equal(buildSessionSmartMergeWorkflow({ ...view, localState: undefined, uiState: undefined }), undefined,
    'no inbox card or notification may be restored from the seven stored acknowledgements');
  const history = buildSessionSmartMergeHistory(view);
  assert.deepEqual(new Set(history.map(item => item.runId)), new Set(ids));
  assert.ok(history.every(item => item.category === 'user_acknowledged' && !item.verified));
  for (const [i, id] of ids.entries()) {
    const history = tracker.turnResult(id, 1)!;
    assert.equal(history.response, `original-${i}`);
    assert.equal(history.agentMerge?.outcome, 'acknowledged');
    assert.equal(history.agentMerge?.commit, undefined);
    assert.equal(readFileSync(join(tracker.get(id)!.worktree!.path, 'keep'), 'utf8'), `work-${i}`);
  }
});

test('a carried-over exception cannot announce unrelated archived items while resolving', () => {
  const sid = 'two-batches';
  const row = (runId: string, batchId: string, stamp: number, state: 'conflict' | 'resolving' | 'merged') => ({
    runId, sessionId: sid, turns: 1, phase: 'completed', description: runId,
    worktree: { status: state === 'merged' ? 'merged' : 'active', baseBranch: 'main', agentMerge: {
      turn: 1, batchId, batchStartedAt: stamp, status: state === 'merged' ? 'merged' : state === 'resolving' ? 'processing' : 'needs_attention',
      stage: state === 'merged' ? 'complete' : state === 'conflict' ? 'awaiting_decision' : 'resolving',
      outcome: state === 'merged' ? 'newly_merged' : 'conflict',
    } },
  }) as LocalAgentRunSnapshot;
  const archived = Array.from({ length: 7 }, (_, i) => row(`archived-${i}`, 'newer', 200, 'merged'));
  try {
    for (const state of ['conflict', 'resolving'] as const) {
      observeSessionSmartMergeRuns(sid, [...archived, row('active', 'older', 100, state)]);
      assert.equal(getSessionSmartMergeUiState(sid)?.completionNotice, undefined);
    }
    observeSessionSmartMergeRuns(sid, [...archived, row('active', 'older', 100, 'merged')]);
    assert.equal(getSessionSmartMergeUiState(sid)?.completionNotice?.batchId, 'older');
    assert.equal(getSessionSmartMergeUiState(sid)?.completionNotice?.totalCount, 1);
  } finally { clearSessionSmartMergeState(sid); }
});
