import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { coordinatorResultPage } from '../src/adapter/dsh/coordinator-delivery.ts';
import { canResumeLocalAgentRun } from '../src/core/local-agent-runs.ts';
import { fixture } from './fixtures/agent-merge.ts';

test('result pages fit the MCP envelope and preserve escaped Unicode and cursor boundaries', () => {
  const response = 'a😀中文\n"\\'.repeat(1700);
  const result = { runId: 'demo', turn: 1, status: 'completed' as const, response, routeSummary: 'x'.repeat(8000) };
  let joined = '';
  for (;;) {
    const page = coordinatorResultPage(result, joined.length);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 5100);
    assert.equal(typeof page.response, 'string');
    joined += page.response;
    if (!('nextOffset' in page)) break;
    assert.equal(joined.length, page.nextOffset);
    assert.ok(joined.isWellFormed());
  }
  assert.equal(joined, response);
  assert.throws(() => coordinatorResultPage(result, 2), /nextOffset/);
});

test('long result pages use the largest complete prefix within the escaped byte budget', () => {
  for (const char of ['a', '界', '😀']) {
    const result = { runId: 'demo', turn: 1, status: 'completed' as const, response: char.repeat(16000) };
    const page = coordinatorResultPage(result, 0);
    assert.ok('nextOffset' in page && page.nextOffset);
    assert.equal(page.response, result.response.slice(0, page.nextOffset));
    assert.ok(page.response.isWellFormed());
    const bytes = Buffer.byteLength(JSON.stringify(page));
    assert.ok(bytes <= 5100 && bytes + Buffer.byteLength(char) > 5100);
  }
  assert.throws(() => coordinatorResultPage({
    runId: 'x'.repeat(5100), turn: 1, status: 'failed', error: '😀',
  }, 0), /metadata exceeds/);
});

async function reviewed(t: TestContext) {
  const f = fixture(t);
  const { id, wt } = await f.start();
  f.finish(id);
  const send = async (action: string) => f.tools.reviewWorktrees(f.owner as unknown as Agent, action, [{ runId: id, turn: 1 }]) as Promise<{ items: any[] }>;
  f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: { turn: 1, status: 'needs_attention', snapshot: 'previous' } });
  return { ...f, send, id, wt };
}

test('an unfinished checkout publication cannot be erased by a regular resume', async t => {
  const f = await reviewed(t);
  const tracker = f.tools.tracker;
  const wt = tracker.get(f.id)!.worktree!;
  tracker.updateWorktree(f.id, { ...wt, agentMerge: { ...wt.agentMerge!, stage: 'syncing_checkout', plannedCommit: f.base } });
  assert.equal(canResumeLocalAgentRun(tracker.get(f.id)!), false);
  assert.equal(tracker.prepareResume(f.id, 'do not drop the journal'), undefined);
  assert.equal(tracker.get(f.id)?.worktree?.agentMerge?.plannedCommit, f.base);
  const journal = tracker.get(f.id)!.worktree!;
  const attempt = { id: 'sync', startedAt: 2, phaseAt: 3, memberCount: 1, phase: 'sync' as const };
  tracker.updateWorktree(f.id, { ...journal, agentMerge: { ...journal.agentMerge!, attempt } });
  assert.equal((await f.send('status')).items[0].reason, 'syncing_checkout');
  tracker.updateWorktree(f.id, { ...journal, agentMerge: { ...journal.agentMerge!, attempt: { ...attempt, finishedAt: 4 } } });
  const pending = (await f.send('status')).items[0];
  assert.equal(pending.reason, 'publication_unconfirmed');
  assert.equal(pending.publication, undefined);
  await assert.rejects(f.send('integrate'), /read-only/);
});

test('legacy checks require their original turn and snapshot, and arbitrary diagnostic fields stay private', async t => {
  const f = await reviewed(t);
  const wt = f.tools.tracker.get(f.id)!.worktree!;
  const receipt = wt.agentMerge!;
  const check = { status: 'regression' as const, script: 'test', durationMs: 4, reason: 'baseline_passed' as const,
    output: '/private/token', baselineOutput: 'PRIVATE', newFailures: ['PRIVATE'],
    locations: [{ path: '../private.test.ts', line: 1 }, { path: '/private.test.ts', line: 2 }] };
  f.tools.tracker.updateWorktree(f.id, { ...wt, agentMerge: { ...receipt, status: 'needs_attention', stage: 'awaiting_decision',
    reason: 'PRIVATE', progress: [{ step: 'review', at: 1, reason: 'PRIVATE', checkedSnapshot: receipt.snapshot!, checkedTurn: 1,
      checks: [check, { ...check, script: 'PRIVATE' }] }] } });
  const status = (await f.send('status')).items[0];
  assert.equal(status.checksStatus, 'failed');
  assert.equal(status.checks.length, 1);
  assert.doesNotMatch(JSON.stringify([status, coordinatorResultPage(f.tools.tracker.turnResult(f.id, 1)!, 0)]), /private/i);
  await f.send('inspect');
  assert.equal((await f.send('status')).items[0].checksStatus, 'failed');
});
