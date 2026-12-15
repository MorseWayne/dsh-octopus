import assert from 'node:assert/strict';
import { symlinkSync, writeFileSync } from 'node:fs';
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
  const receipt = restored.tracker.get(f.id)!.worktree!.agentMerge!;
  const undo = await f.decide({ ...receipt, runId: f.id }, 'revert', {}, restored);
  assert.ok(undo.ok);
  const reverted = (await f.send('status', restored)).items[0];
  assert.equal(reverted.status, 'reverted');
  assert.equal(reverted.originalVerified, true);
  assert.equal(reverted.commit, item.commit);
  assert.equal(reverted.revertedBy, f.git(f.repo, 'rev-parse', 'main'));
  assert.equal(reverted.outcome, undefined);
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
  const journal = tracker.get(f.id)!.worktree!;
  const attempt = { id: 'sync', startedAt: 2, phaseAt: 3, memberCount: 1, phase: 'sync' as const };
  tracker.updateWorktree(f.id, { ...journal, agentMerge: { ...journal.agentMerge!, attempt } });
  assert.equal((await f.send('status')).items[0].reason, 'syncing_checkout');
  tracker.updateWorktree(f.id, { ...journal, agentMerge: { ...journal.agentMerge!, attempt: { ...attempt, finishedAt: 4 } } });
  const pending = (await f.send('status')).items[0];
  assert.equal(pending.reason, 'publication_unconfirmed');
  assert.equal(pending.publication, undefined);
  await assert.rejects(f.send('integrate'), /prior submission/);
});

test('one bounded combined regression, verified file hints, and no stale checks on same-pin regrouping', async t => {
  const phases: string[] = [];
  const f = fixture(t, undefined, async (_path, _args, script) => {
    const attempt = f.tools.tracker.get(a.id)!.worktree!.agentMerge!.attempt!;
    phases.push((attempt.baseline ? 'baseline-' : '') + attempt.phase);
    if (script !== 'test' || attempt.baseline) return { status: 'passed', output: 'PRIVATE baseline' };
    return { status: 'failed', failures: ['PRIVATE test name'], output: [
      'PRIVATE arbitrary text', 'test at /home/private/secret.test.ts:1:1', 'test at ../escape.test.ts:4',
      'test at /project/not-present.test.ts:4', 'test at /project/link.test.ts:8',
      'test at file:///project/feature.test.ts:2:1',
    ].join('\n') };
  });
  writeFileSync(join(f.repo, 'package.json'), JSON.stringify({ scripts: { typecheck: 'x', build: 'x', test: 'x' } }));
  f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'manifest');
  const a = await f.start('a', 'feature.test.ts'), b = await f.start('b', 'second');
  symlinkSync('feature.test.ts', join(a.wt.path, 'link.test.ts'));
  writeFileSync(join(a.wt.path, 'feature.test.ts'), 'line one\nline two\n');
  f.finish(a.id); f.finish(b.id);
  await f.batch();
  const pins = await Promise.all([f.inspect(a.id), f.inspect(b.id)]);
  const owner = f.owner as unknown as Agent;
  const publications = new CoordinatorPublications();
  const send = (action: string, members = pins) => publications.execute(owner, f.tools.tracker, action, members, 0,
    signal => runRootReview(f.tools['mergeHost'](signal), owner, action, members, undefined, { coordinator: true }),
    t.signal, t.signal, () => true);
  const first = await send('integrate');
  await publications.drain();
  assert.deepEqual(phases, ['typecheck', 'build', 'test', 'baseline-typecheck', 'baseline-build', 'baseline-test']);
  const status = await send('status');
  assert.equal(status.items[0].checksStatus, 'failed');
  assert.equal(status.items[0].diagnosticsUntrusted, true);
  assert.equal(status.items[1].sharedChecks, first.attemptId);
  assert.equal(status.items[1].checks, undefined);
  const check = status.items[0].checks[2];
  assert.equal(check.reason, 'baseline_passed');
  assert.equal(check.failureCount, 1);
  assert.deepEqual(check.locations, [{ path: 'feature.test.ts', line: 2, changedBy: a.id }]);
  const notices = f.notices.filter(n => n.source.kind === 'octopus-integration-result');
  assert.equal(notices.length, 1);
  assert.match(JSON.stringify(notices), /combined_candidate/);
  assert.match(JSON.stringify(notices), /feature.test.ts/);
  for (const value of [status, notices, coordinatorResultPage(f.tools.tracker.turnResult(a.id, 1)!, 0)]) {
    assert.doesNotMatch(JSON.stringify(value), /PRIVATE|secret|not-present|escape|link.test|\/project|\/home/);
    assert.ok(Buffer.byteLength(JSON.stringify(value)) < 5100);
  }
  assert.deepEqual(await f.inspect(a.id), pins[0]);
  writeFileSync(join(f.repo, 'feature.test.ts'), 'unrelated user source');
  const next = await send('integrate', pins.slice(0, 1));
  assert.notEqual(next.attemptId, first.attemptId);
  assert.equal((await send('status')).items[0].checksStatus, 'not_run');
  await publications.drain();
  const [retry, other] = (await send('status')).items;
  assert.equal(retry.reason, 'checkout_conflict');
  assert.equal(retry.checksStatus, 'not_run');
  const conflictNotice = f.notices.filter(n => n.source.kind === 'octopus-integration-result').at(-1);
  assert.match(JSON.stringify(conflictNotice), /No scripts ran/);
  assert.doesNotMatch(JSON.stringify([retry, conflictNotice, coordinatorResultPage(f.tools.tracker.turnResult(a.id, 1)!, 0)]),
    /feature.test.ts|unrelated user source/);
  assert.equal(other.attemptId, first.attemptId);
  assert.equal(other.checksStatus, 'failed');
  assert.equal(phases.length, 6);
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
  await f.inspect(f.id);
  assert.equal((await f.send('status')).items[0].checksStatus, 'not_run');
});

for (const remaining of [0, 1]) test('successful notice survives eviction of the first member, remaining=' + remaining, async t => {
  const f = fixture(t, undefined, async () => ({ status: 'passed', output: 'PRIVATE' }));
  const a = await f.start('one', 'one'), b = await f.start('two', 'two');
  writeFileSync(join(a.wt.path, 'package.json'), JSON.stringify({ scripts: { build: 'x' } }));
  f.finish(a.id); f.finish(b.id);
  await f.batch();
  const pins = await Promise.all([f.inspect(a.id), f.inspect(b.id)]);
  const owner = f.owner as unknown as Agent;
  const publications = new CoordinatorPublications();
  const ack = await publications.execute(owner, f.tools.tracker, 'integrate', pins, 0, async signal => {
    const direct = await runRootReview(f.tools['mergeHost'](signal), owner, 'integrate', pins, undefined, { coordinator: true });
    f.tools.tracker.delete(a.id);
    if (!remaining) f.tools.tracker.delete(b.id);
    return { ...direct, output: 'PRIVATE'.repeat(3000) };
  }, t.signal, t.signal, () => true);
  await publications.drain();
  const notice = f.notices.find(n => n.source.kind === 'octopus-integration-result')!;
  const text = (notice.content as { text: string }[])[0]!.text;
  const result = JSON.parse(text);
  assert.equal(result.attemptId, ack.attemptId);
  assert.equal(result.commit, f.git(f.repo, 'rev-parse', 'main'));
  assert.equal(result.targetBranch, 'main');
  assert.equal(result.checksStatus, 'passed');
  if (remaining) assert.equal(result.checks[0].script, 'build');
  assert.doesNotMatch(text, /PRIVATE/);
  assert.ok(Buffer.byteLength(text) <= 5100);
});

test('long dispositions stay local, including after the worker session is archived', async t => {
  for (const action of ['retain', 'covered']) {
    const f = await reviewed(t);
    const reason = 'PRIVATE /home/user/log 中文'.repeat(700);
    const result = await f.publications.execute(f.owner, f.tools.tracker, action, [f.pin], 0,
      signal => runRootReview(f.tools['mergeHost'](signal), f.owner, action, [f.pin], reason, { coordinator: true }),
      t.signal, t.signal, () => true);
    assert.ok(result.retained);
    const receipt = f.tools.tracker.get(f.id)!.worktree!.agentMerge!;
    assert.equal(action === 'retain' ? receipt.reason : receipt.evidence, reason);
    await f.tools.tracker.editSession(f.id, 1, async () => ({ archived: true, result: true }));
    const status = await f.send('status');
    assert.equal(status.items[0].publication, undefined);
    const response = JSON.stringify([result, status, coordinatorResultPage(f.tools.tracker.turnResult(f.id, 1)!, 0)]);
    assert.doesNotMatch(response, /PRIVATE|\/home/);
    assert.ok(Buffer.byteLength(response) < 5100);
  }
});
