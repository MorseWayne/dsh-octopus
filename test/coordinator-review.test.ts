import assert from 'node:assert/strict';
import { channel } from 'node:diagnostics_channel';
import { mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { requestRootReview, runRootReview, type MergeMember } from '../src/adapter/dsh/root-merge.ts';
import { inspectRootMerge } from '../src/adapter/dsh/local-agent-worktree.ts';
import { fixture } from './fixtures/agent-merge.ts';

function setup(t: TestContext, check?: Parameters<typeof fixture>[2]) {
  const f = fixture(t, undefined, check);
  f.local.worktreeAutoAgentMerge = false;
  const host = f.tools['mergeHost']();
  const owner = f.owner as unknown as Agent;
  const request = (runId: string, turn = 1) => requestRootReview(host, owner, { runId, turn });
  const review = (action: string, member: MergeMember, options: { path?: string; offset?: number } = {}) =>
    runRootReview(host, owner, action, [member], undefined, { coordinator: true, ...options });
  async function inspect(runId: string) {
    const result = await review('inspect', { runId, turn: 1 });
    assert.ok('diffGuide' in result);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 5000);
    assert.match(result.diffGuide, /file_diff/);
    assert.doesNotMatch(result.diffGuide, /git |sourceCheckout/);
    return { runId, turn: result.turn, snapshot: result.snapshot };
  }
  return { ...f, host, owner, requestSelection: f.request, request, review, inspect };
}

test('explicit admission selects one eligible turn, survives reload and cannot claim a manual publication grant', async t => {
  const f = setup(t);
  const old = await f.start('old'), mine = await f.start('mine'), foreign = await f.start('foreign', 'foreign', 'other');
  for (const { id } of [old, mine, foreign]) f.finish(id);
  await assert.rejects(f.request(foreign.id), /decision_stale/);
  await assert.rejects(f.request(mine.id, 2), /decision_stale/);
  assert.deepEqual(await f.request(mine.id), { ok: true, queued: true, targetBranch: 'main', runId: mine.id, turn: 1, stage: 'checking', publication: 'manual_smart_merge_required' });
  const receipt = f.host.tracker.get(mine.id)!.worktree!.agentMerge!;
  assert.equal(receipt.automatic, true);
  assert.deepEqual(f.build().tracker.get(mine.id)?.worktree?.agentMerge, receipt);
  for (const { id } of [old, foreign]) assert.equal(f.host.tracker.get(id)?.worktree?.agentMerge, undefined);
  const pin = await f.inspect(mine.id);
  await f.request(mine.id);
  assert.equal(f.host.tracker.get(mine.id)?.worktree?.agentMerge?.snapshot, pin.snapshot);
  assert.ok('files' in await f.review('diff', pin));
  await assert.rejects(f.review('integrate', pin), /auto_merge_disabled/);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
  await f.batch();
  await f.request(mine.id);
  assert.equal(f.host.tracker.get(mine.id)?.worktree?.agentMerge?.automatic, false);
  const result = await f.review('integrate', pin);
  assert.ok('checksStatus' in result && result.ok);
  assert.equal(result.checksStatus, 'not_run');
  assert.deepEqual(result.checks, []);
  assert.equal(f.git(f.repo, 'show', 'main:fixture.txt'), 'fixture text');
  await assert.rejects(f.request(mine.id), /run_ineligible/);
});

test('ineligible, empty, interrupted legacy, already disposed and mid-request changes stay out of the queue', async t => {
  const f = setup(t);
  const { id, wt } = await f.start();
  await assert.rejects(f.request(id), /run_ineligible/);
  f.finish(id);
  f.tools.stopMaintenanceTimers();
  const tracker = f.host.tracker;
  tracker.enqueuePrompt(id, { prompt: 'Wait for revision' });
  await assert.rejects(f.request(id), /run_ineligible/);
  tracker.removeQueuedPrompt(id, tracker.get(id)!.queuedPrompts![0]!.id);
  unlinkSync(join(wt.path, 'fixture.txt'));
  await assert.rejects(f.request(id), /no_changes/);
  writeFileSync(join(wt.path, 'fixture.txt'), 'fixture text');
  const pending = f.request(id);
  const legacy = { status: 'needs_attention', turn: 1, stage: 'awaiting_decision', decisionToken: 'old' } as const;
  tracker.updateWorktree(id, { ...wt, agentMerge: legacy });
  await assert.rejects(pending, /decision_stale/);
  await assert.rejects(f.request(id), /decision_stale/);
  assert.deepEqual(tracker.get(id)?.worktree?.agentMerge, legacy);
  await f.batch();
  const pin = await f.inspect(id);
  await runRootReview(f.host, f.owner, 'retain', [pin], 'Missing coverage');
  await assert.rejects(f.request(id), /decision_stale/);
  assert.equal(tracker.get(id)?.worktree?.agentMerge?.outcome, 'skipped');
  tracker.updateWorktree(id, wt);
  await assert.rejects(f.request(id), /decision_stale/, 'a stale worktree summary cannot undo the disposition');
  const denied = await f.start('denied');
  tracker.finish(denied.id, { phase: 'completed', response: 'done', policyDenials: 1 });
  await assert.rejects(f.request(denied.id), /run_ineligible/);
  f.tools.stopMaintenanceTimers();
  tracker.flushToDisk();
});

test('the same tree on another turn needs fresh inspection and large corrections stay bounded', async t => {
  const f = setup(t);
  const { id } = await f.start();
  f.finish(id);
  await f.request(id);
  const first = await f.inspect(id);
  const correction = '核实最新要求🌲"\n'.repeat(600);
  assert.equal(f.host.tracker.prepareResume(id, correction)?.turn, 2);
  f.finish(id);
  await assert.rejects(f.request(id), /decision_stale/);
  await f.request(id, 2);
  await assert.rejects(f.review('diff', first), /decision_stale/);
  await assert.rejects(f.review('diff', { ...first, turn: 2 }), /snapshot_changed/);
  const member = { runId: id, turn: 2 };
  const inspected = await f.review('inspect', member);
  assert.ok('diffGuide' in inspected && 'truncated' in inspected && inspected.truncated);
  assert.equal(inspected.snapshot, first.snapshot);
  assert.ok(inspected.latestCorrection && correction.startsWith(inspected.latestCorrection));
  assert.ok(Buffer.byteLength(JSON.stringify(inspected)) <= 5000);
  const standard = await runRootReview(f.host, f.owner, 'inspect', [member]);
  assert.ok('sourceCheckout' in standard);
  assert.equal(standard.latestCorrection, correction);
});

test('manifest and both patches use the pinned baseline, local main and private worker tree, with literal single-file scope', async t => {
  const f = setup(t);
  const path = '[a]*.txt';
  for (const file of [path, 'deleted', 'a.txt']) writeFileSync(join(f.repo, file), 'original\n');
  f.git(f.repo, 'add', '.');
  f.git(f.repo, 'commit', '-qm', 'files');
  f.local.worktreeSyncUncommitted = true;
  writeFileSync(join(f.repo, path), 'baseline\n');
  const { id, wt } = await f.start('review', path);
  assert.ok(wt.baselineCommit);
  writeFileSync(join(f.repo, path), 'target\n');
  writeFileSync(join(f.repo, 'a.txt'), 'outside selection\n');
  mkdirSync(join(f.repo, 'fixture'));
  writeFileSync(join(f.repo, 'fixture', 'secret'), 'outside selection\n');
  f.git(f.repo, 'add', '.');
  f.git(f.repo, 'commit', '-qm', 'target');
  writeFileSync(join(f.repo, path), 'uncommitted target\n');
  unlinkSync(join(wt.path, 'deleted'));
  writeFileSync(join(wt.path, 'fixture'), 'new\n');
  writeFileSync(join(wt.path, 'binary'), Buffer.from([0, 1, 255, 2]));
  symlinkSync(join(f.repo, 'a.txt'), join(wt.path, 'link'));
  const blob = f.git(wt.path, 'hash-object', 'fixture');
  f.finish(id);
  await f.request(id);
  const pin = await f.inspect(id);
  const manifest = await f.review('diff', pin);
  assert.ok('files' in manifest);
  assert.equal(manifest.base, wt.baselineCommit);
  assert.equal(manifest.targetCommit, f.git(f.repo, 'rev-parse', 'main'));
  assert.equal(manifest.files.find(file => file.path === 'binary')?.binary, true);
  assert.equal(manifest.files.find(file => file.path === 'deleted')?.status, 'deleted');
  assert.equal(manifest.files.find(file => file.path === 'fixture')?.status, 'added');
  const read = async (path: string) => {
    const page = await f.review('file_diff', pin, { path });
    assert.ok('workerDiff' in page);
    assert.doesNotMatch(JSON.stringify(page), /outside selection|uncommitted target/);
    return page;
  };
  const changed = await read(path);
  assert.match(changed.targetDiff, /-baseline\n\+target/);
  assert.match(changed.workerDiff, /-baseline\n\+fixture text/);
  assert.match((await read('deleted')).workerDiff, /-original/);
  assert.match((await read('fixture')).workerDiff, /\+new/);
  assert.equal((await read('binary')).workerBinary, true);
  assert.match((await read('link')).workerDiff, /120000/);
  for (const path of ['', '../a.txt', 'a.txt', './fixture', '.git/config', '/etc/passwd', ':/**', 'fixture\0bad'])
    await assert.rejects(read(path), /invalid_diff_path/);
  assert.throws(() => f.git(f.repo, 'cat-file', '-e', blob));
  assert.equal(readFileSync(join(f.repo, path), 'utf8'), 'uncommitted target\n');
});

test('all pages fit the serialized UTF-8 budget and reassemble paths and long lines without loss', async t => {
  const f = setup(t);
  const { id, wt } = await f.start();
  const files = Array.from({ length: 80 }, (_, i) => '中文🙂"'.repeat(6) + i);
  for (const name of files) writeFileSync(join(wt.path, name), 'text\n');
  const text = '🌲漢字"\t\\'.repeat(850);
  const target = '目标🌲'.repeat(720);
  writeFileSync(join(f.repo, 'fixture.txt'), target + '\n');
  f.git(f.repo, 'add', 'fixture.txt');
  f.git(f.repo, 'commit', '-qm', 'long target');
  writeFileSync(join(wt.path, 'fixture.txt'), text + '\n');
  f.finish(id);
  await f.request(id);
  const pin = await f.inspect(id);
  const standard = await runRootReview(f.host, f.owner, 'inspect', [pin]);
  assert.ok('sourceCheckout' in standard);
  assert.equal(standard.changedPaths.length, files.length + 1);
  assert.equal(standard.sourceCheckout, wt.path);
  const seen: string[] = [];
  let patch = '', main = '';
  for (const action of ['diff', 'file_diff']) {
    let offset = 0;
    do {
      const page = await f.review(action, pin, { offset, path: 'fixture.txt' });
      assert.ok('offset' in page);
      assert.equal(page.snapshot, pin.snapshot);
      assert.equal(page.offset, offset);
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 5000);
      if ('files' in page) seen.push(...page.files.map(file => file.path));
      else {
        patch += page.workerDiff;
        main += page.targetDiff;
      }
      if (page.nextOffset === undefined) break;
      assert.ok(page.nextOffset > offset);
      offset = page.nextOffset;
    } while (true);
    assert.ok(offset > 0);
  }
  assert.deepEqual(seen, standard.changedPaths);
  assert.ok(main.endsWith('+' + target + '\n'));
  assert.ok(patch.endsWith('+' + text + '\n'));
  for (const offset of [-1, 1.5, Number.MAX_SAFE_INTEGER, Buffer.byteLength(main + patch.slice(0, patch.indexOf('🌲'))) + 1])
    await assert.rejects(f.review('file_diff', pin, { offset, path: 'fixture.txt' }), /invalid_offset/);
});

test('oversized and non-UTF-8 patches are explicitly flagged without disclosing partial bytes', async t => {
  const f = setup(t);
  const { id, wt } = await f.start();
  writeFileSync(join(wt.path, 'huge'), Buffer.alloc(10 * 1024 * 1024, 65));
  writeFileSync(join(wt.path, 'invalid'), Buffer.from([0xff, 0xfe, 65]));
  f.finish(id);
  await f.request(id);
  const pin = await f.inspect(id);
  const huge = await f.review('file_diff', pin, { path: 'huge' });
  assert.ok('workerDiff' in huge && huge.workerTooLarge);
  assert.equal(huge.workerDiff, '');
  assert.equal(huge.nextOffset, undefined);
  const invalid = await f.review('file_diff', pin, { path: 'invalid' });
  assert.ok('workerDiff' in invalid && invalid.workerBinary);
  assert.equal(invalid.workerDiff, '');
});

test('diff requires the inspected turn and rejects owner, receipt, source, target and checkout changes', async t => {
  const f = setup(t);
  const { id, wt } = await f.start();
  f.finish(id);
  await f.request(id);
  const raw = await inspectRootMerge(wt);
  await assert.rejects(f.review('diff', { runId: id, turn: 1, snapshot: raw.snapshot }), /snapshot_changed/);
  const pin = await f.inspect(id);
  await assert.rejects(f.review('diff', { ...pin, turn: 2 }), /decision_stale/);
  await assert.rejects(f.review('diff', { ...pin, snapshot: 'wrong' }), /snapshot_changed/);
  const pending = f.review('diff', pin);
  f.mock.ownerOpen = false;
  await assert.rejects(pending, /owner_unavailable/);
  f.mock.ownerOpen = true;
  const live = f.host.tracker.get(id)!.worktree!;
  const during = f.review('file_diff', pin, { path: 'fixture.txt' });
  f.host.tracker.updateWorktree(id, { ...live, agentMerge: { ...live.agentMerge!, snapshot: 'other' } });
  await assert.rejects(during, /decision_stale/);
  f.host.tracker.updateWorktree(id, live);
  // Change the working file after the isolated tree has been built, as Git
  // starts reading its patch. Only the post-read pin check can observe this.
  const spawning = channel('tracing:child_process.spawn:start');
  let changed = false;
  const mutate = (event: unknown) => {
    const { process } = event as { process: { spawnargs: string[] } };
    if (changed || !process.spawnargs.includes('--full-index')) return;
    changed = true;
    writeFileSync(join(wt.path, 'fixture.txt'), 'changed');
  };
  spawning.subscribe(mutate);
  try {
    await assert.rejects(f.review('file_diff', pin, { path: 'fixture.txt' }), /snapshot_changed/);
    assert.equal(changed, true);
  } finally { spawning.unsubscribe(mutate); }
  await assert.rejects(f.review('diff', pin), /snapshot_changed/);
  const second = await f.inspect(id);
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'moved');
  await assert.rejects(f.review('file_diff', second, { path: 'fixture.txt' }), /snapshot_changed/);
  renameSync(wt.path, wt.path + '.old');
  mkdirSync(wt.path);
  await assert.rejects(f.request(id), /replaced/);
});

for (const passed of [true, false]) test('coordinator reports candidate checks and publication separately, passed=' + passed, async t => {
  const f = setup(t, async () => ({ status: passed ? 'passed' : 'timeout', output: 'log'.repeat(4000) }));
  const { id, wt } = await f.start();
  writeFileSync(join(wt.path, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  f.finish(id);
  await f.request(id);
  const pin = await f.inspect(id);
  f.local.worktreeAutoAgentMerge = true;
  const result = await f.review('integrate', pin);
  assert.ok('checksStatus' in result);
  assert.equal(result.ok, passed);
  assert.equal(result.checksStatus, passed ? 'passed' : 'unverified');
  assert.equal(result.checks[0]?.script, 'test');
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 5000);
  assert.equal(f.git(f.repo, 'rev-parse', 'main') === f.base, !passed);
});

test('review-only admissions stay silent and a manual selection wakes only its authorized turn', async t => {
  const f = setup(t);
  const a = await f.start('a', 'one'), b = await f.start('b', 'two');
  f.finish(a.id); f.finish(b.id);
  await f.request(a.id); await f.request(b.id);
  const pins = await Promise.all([f.inspect(a.id), f.inspect(b.id)]);
  for (let i = 0; i < 2; i++) await f.tools.runScheduledWorktreeMaintenance();
  assert.deepEqual(f.notices, []);
  const saved = f.host.tracker.get(a.id)!.worktree!.agentMerge!;
  assert.equal(saved.reason, 'waiting_for_authorization');
  const choice = { runId: a.id, turn: 1, batchId: saved.batchId, targetBranch: 'main', targetSource: 'default' };
  assert.equal((await f.requestSelection({ sessionId: 'owner', selections: [choice] })).status, 200);
  await f.tools.runScheduledWorktreeMaintenance();
  assert.equal(f.notices.length, 1);
  assert.match(JSON.stringify(f.notices), /1 worktree review/);
  const pending = await runRootReview(f.host, f.owner, 'pending', []);
  assert.ok(Array.isArray(pending));
  assert.equal(pending.find(p => p.runId === a.id)?.publication, 'subject_to_host_checks');
  assert.equal(pending.find(p => p.runId === b.id)?.publication, 'manual_smart_merge_required');
  await assert.rejects(runRootReview(f.host, f.owner, 'integrate', pins), /auto_merge_disabled/);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
  await f.review('integrate', pins[0]!);
  assert.equal(f.git(f.repo, 'show', 'main:one'), 'fixture text');
  assert.throws(() => f.git(f.repo, 'show', 'main:two'));
});
