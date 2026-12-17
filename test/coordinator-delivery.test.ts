import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { coordinatorResultPage } from '../src/adapter/dsh/coordinator-delivery.ts';
import { COORDINATOR_RESULT_PAGE_BYTES } from '../src/core/local-agent-delivery.ts';
import { canResumeLocalAgentRun } from '../src/core/local-agent-runs.ts';
import { fixture } from './fixtures/agent-merge.ts';

test('result pages fit the MCP envelope, preserve escaped Unicode, never drop taskReport/receipt, and reassemble losslessly', () => {
  const response = 'a😀中文\n"\\'.repeat(7000);
  const taskReport = {
    outcome: 'done' as const,
    summary: 'Implemented the fix and ran unit tests.',
    checks: ['npm run typecheck'],
    changedFiles: ['src/index.ts'],
    remainingGaps: [],
  };
  const receipt = { source: 'worker' as const, delivery: 'report' as const, acceptance: 'pending_review' as const, sideEffects: 'observed' as const };
  const result = {
    runId: 'demo',
    turn: 1,
    status: 'completed' as const,
    response,
    taskReport,
    receipt,
    persistenceWarning: 'disk warning',
    routeSummary: 'x'.repeat(16000),
  };
  let joined = '';
  let pages = 0;
  for (;;) {
    const page = coordinatorResultPage(result, joined.length);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= COORDINATOR_RESULT_PAGE_BYTES);
    assert.equal(typeof page.response, 'string');
    assert.equal('metadataOmitted' in page, false, 'essential metadata must never be silently dropped');
    assert.equal(page.totalChars, response.length);
    assert.equal(page.totalBytes, Buffer.byteLength(response, 'utf8'));
    if (pages === 0) {
      assert.deepEqual(page.taskReport, taskReport);
      assert.deepEqual(page.receipt, receipt);
      assert.equal(page.persistenceWarning, 'disk warning');
    }
    joined += page.response as string;
    pages++;
    assert.equal(page.returnedChars, (page.response as string).length);
    assert.equal(page.remainingChars, response.length - joined.length);
    assert.equal(page.hasMore, joined.length < response.length);
    if (!page.hasMore) break;
    assert.equal(joined.length, page.nextOffset);
    assert.ok(joined.isWellFormed());
  }
  assert.ok(pages >= 2);
  assert.equal(joined, response);
  assert.throws(() => coordinatorResultPage(result, 2), /nextOffset/);
});

test('long result pages use the largest complete prefix within the escaped byte budget and support views', () => {
  for (const char of ['a', '界', '😀']) {
    const result = { runId: 'demo', turn: 1, status: 'completed' as const, response: char.repeat(32000) };
    const page = coordinatorResultPage(result, 0);
    assert.ok('nextOffset' in page && typeof page.nextOffset === 'number' && page.nextOffset > 0);
    assert.equal(page.response, result.response.slice(0, page.nextOffset));
    assert.ok((page.response as string).isWellFormed());
    const bytes = Buffer.byteLength(JSON.stringify(page));
    assert.ok(bytes <= COORDINATOR_RESULT_PAGE_BYTES && bytes + Buffer.byteLength(char) > COORDINATOR_RESULT_PAGE_BYTES);
  }
  const long = 'HEAD-' + 'x'.repeat(40000) + '-TAIL😀';
  const summary = coordinatorResultPage({ runId: 'demo', turn: 1, status: 'completed', response: long }, 0, { view: 'summary' });
  assert.equal(summary.view, 'summary');
  assert.match(String(summary.preview), /^HEAD-.*chars omitted.*-TAIL😀$/s);
  const tail = coordinatorResultPage({ runId: 'demo', turn: 1, status: 'completed', response: long }, 0, { view: 'tail', limit: 200 });
  assert.equal(tail.view, 'tail');
  assert.equal(tail.hasMore, false);
  assert.ok(String(tail.response).endsWith('-TAIL😀'));
  assert.ok(String(tail.response).isWellFormed());
  const content = coordinatorResultPage({ runId: 'demo', turn: 1, status: 'completed', response: long, routeSummary: 'heavy' }, 0, { view: 'content', limit: 100 });
  assert.equal(content.view, 'content');
  assert.equal('routeSummary' in content, false);
  assert.equal(content.returnedChars, 100);
  assert.equal(content.hasMore, true);
  assert.throws(() => coordinatorResultPage({
    runId: 'x'.repeat(COORDINATOR_RESULT_PAGE_BYTES), turn: 1, status: 'failed', error: '😀',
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
