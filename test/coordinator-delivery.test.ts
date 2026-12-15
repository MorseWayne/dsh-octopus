import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { CoordinatorPublications, coordinatorResultPage } from '../src/adapter/dsh/coordinator-delivery.ts';
import { runRootReview } from '../src/adapter/dsh/root-merge.ts';
import { canResumeLocalAgentRun } from '../src/core/local-agent-runs.ts';
import { fixture } from './fixtures/agent-merge.ts';

test('result pages fit the MCP envelope and preserve escaped Unicode and cursor boundaries', () => {
  const response = 'a😀中文\n"\\'.repeat(1700);
  const result = { runId: 'demo', turn: 1, status: 'completed' as const, response, routeSummary: 'x'.repeat(8000) };
  let joined = '';
  for (;;) {
    const page = coordinatorResultPage(result, joined.length);
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 5200);
    assert.equal(typeof page.response, 'string');
    joined += page.response;
    if (!('nextOffset' in page)) break;
    assert.equal(joined.length, page.nextOffset);
    assert.ok(joined.isWellFormed());
  }
  assert.equal(joined, response);
  assert.throws(() => coordinatorResultPage(result, 2), /nextOffset/);
});

async function reviewed(t: TestContext) {
  const f = fixture(t);
  const { id, wt } = await f.start();
  f.finish(id);
  await f.batch();
  const owner = f.owner as unknown as Agent;
  const pin = await f.inspect(id);
  const publications = new CoordinatorPublications();
  const signal = AbortSignal.timeout(20_000);
  let published = 0;
  const send = (action: string, tools = f.tools, agent = owner) => publications.execute(agent, tools.tracker,
    action, [pin], 0, async signal => {
      published++;
      const host = tools['mergeHost'](signal);
      return runRootReview(host, agent, action, [pin], undefined, { coordinator: true });
    }, signal, signal, () => true);
  return { ...f, send, owner, pin, publications, id, wt, attempts: () => published };
}

test('background delivery reserves members, notifies once, and survives restart without republishing', async t => {
  const f = await reviewed(t);
  const ack = await f.send('integrate');
  assert.equal(ack.status, 'background');
  assert.equal((await f.send('integrate')).running, true);
  await f.publications.drain();
  assert.equal(f.attempts(), 1);
  assert.equal(f.notices.filter(n => n.source.kind === 'octopus-integration-result').length, 1);
  const restored = f.build();
  const item = (await f.send('status', restored)).items[0];
  assert.equal(item.status, 'merged');
  assert.equal(item.checksStatus, 'not_run');
  assert.equal(item.commit, f.git(f.repo, 'rev-parse', 'main'));
  await assert.rejects(f.send('integrate', restored), /prior submission/);
  await assert.rejects(f.send('status', restored, { id: 'other' } as Agent), /unavailable/);
});

test('a stale checkout fails before validation, persists the reason and cannot inherit unrelated check results', async t => {
  const f = await reviewed(t);
  const tracker = f.tools.tracker;
  const wt = tracker.get(f.id)!.worktree!;
  const receipt = wt.agentMerge!;
  tracker.updateWorktree(f.id, { ...wt, agentMerge: { ...receipt, progress: [
    { at: 1, step: 'review', reason: 'checking_candidate', checkedSnapshot: 'previous', checkedTurn: 1,
      checks: [{ status: 'passed', script: 'test', durationMs: 1 }] },
  ] } });
  writeFileSync(join(f.wt.path, 'fixture.txt'), 'changed after inspection');
  assert.equal((await f.send('integrate')).status, 'background');
  await f.publications.drain();
  const item = (await f.send('status', f.build())).items[0];
  assert.equal(item.reason, 'snapshot_changed');
  assert.equal(item.checksStatus, 'not_run');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
});

test('an unfinished checkout publication cannot be erased by a regular resume', async t => {
  const f = await reviewed(t);
  const tracker = f.tools.tracker;
  const wt = tracker.get(f.id)!.worktree!;
  tracker.updateWorktree(f.id, { ...wt, agentMerge: { ...wt.agentMerge!, stage: 'syncing_checkout', plannedCommit: f.base } });
  assert.equal(canResumeLocalAgentRun(tracker.get(f.id)!), false);
  assert.equal(tracker.prepareResume(f.id, 'do not drop the journal'), undefined);
  assert.equal(tracker.get(f.id)?.worktree?.agentMerge?.plannedCommit, f.base);
});
