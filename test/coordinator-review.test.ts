import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { inspectRootMerge, rootReviewDiff } from '../src/adapter/dsh/local-agent-worktree.ts';
import { coordinatorInspection, reviewBatchPage, reviewPage } from '../src/adapter/dsh/root-review-pages.ts';
import { COORDINATOR_WORKTREE_PAGE_BYTES } from '../src/core/local-agent-delivery.ts';
import { fixture } from './fixtures/agent-merge.ts';

function setup(t: TestContext) {
  const f = fixture(t);
  const owner = f.owner as unknown as Agent;
  const review = (action: string, member: { runId: string; turn?: number; snapshot?: string }, options = {}) =>
    f.tools.reviewWorktrees(owner, action, [member], options);
  async function inspect(runId: string) {
    const result = await review('inspect', { runId, turn: 1 });
    assert.ok('diffGuide' in result);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= COORDINATOR_WORKTREE_PAGE_BYTES);
    assert.match(result.diffGuide, /file_diff/);
    assert.doesNotMatch(result.diffGuide, /git |sourceCheckout/);
    return { runId, turn: result.turn, snapshot: result.snapshot };
  }
  return { ...f, owner, review, inspect };
}

test('inspection is independent of publication, session scoped and snapshot bound', async t => {
  const f = setup(t);
  const mine = await f.start(), foreign = await f.start('other', 'foreign', 'another');
  f.finish(mine.id);
  f.finish(foreign.id);
  await assert.rejects(f.inspect(foreign.id), /session/);
  const pin = await f.inspect(mine.id);
  assert.ok('files' in await f.review('diff', pin));
  for (const action of ['request_review', 'retain', 'repair', 'integrate', 'covered', 'mark_merged'])
    await assert.rejects(f.review(action, pin), /unavailable/);
  assert.equal(f.tools.tracker.get(mine.id)?.worktree?.agentMerge, undefined);
  writeFileSync(join(mine.wt.path, 'fixture.txt'), 'changed');
  await assert.rejects(f.review('diff', pin), /snapshot_changed/);
  f.tools.tracker.prepareResume(mine.id, 'new turn');
  await assert.rejects(f.review('diff', pin), /stale/);

  // Verify direct coordinator merge and discard actions on settled session worktrees
  const toMerge = await f.start('merge-run', 'merged-by-coord.txt');
  f.finish(toMerge.id);
  writeFileSync(join(f.stateDir, 'manual-merge.json'), '{"autoCleanup":true}', { mode: 0o600 });
  const mergeRes = await f.review('merge', { runId: toMerge.id, turn: 1 }, { commitMessage: 'coord squash merge' });
  assert.equal(mergeRes.merged, true);
  assert.equal(typeof mergeRes.commit, 'string');
  assert.deepEqual(mergeRes.items, [{ ...toMerge.member, status: 'retained' }]);
  assert.equal(readFileSync(join(toMerge.wt.path, 'merged-by-coord.txt'), 'utf8'), 'fixture text\n');
  assert.equal(readFileSync(join(f.repo, 'merged-by-coord.txt'), 'utf8'), 'fixture text\n');

  const toDiscard = await f.start('discard-run', 'discarded-by-coord.txt');
  f.finish(toDiscard.id);
  const preview = await f.review('discard', { runId: toDiscard.id, turn: 1 });
  assert.equal(preview.confirmationRequired, true);
  assert.equal(f.tools.tracker.get(toDiscard.id)?.worktree?.status, 'active');
  const discardRes = await f.review('discard', { runId: toDiscard.id, turn: 1, snapshot: preview.members[0].snapshot });
  assert.deepEqual(discardRes.discarded, [{ runId: toDiscard.id, branch: toDiscard.wt.branch, status: 'discarded' }]);
  assert.equal(f.tools.tracker.get(toDiscard.id)?.worktree?.status, 'discarded');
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
  const files = Array.from({ length: 220 }, (_, i) => '中文🙂"'.repeat(8) + i);
  for (const name of files) writeFileSync(join(wt.path, name), 'text\n');
  const text = '🌲漢字"\t\\'.repeat(2400);
  const target = '目标🌲'.repeat(2400);
  writeFileSync(join(f.repo, 'fixture.txt'), target + '\n');
  f.git(f.repo, 'add', 'fixture.txt');
  f.git(f.repo, 'commit', '-qm', 'long target');
  writeFileSync(join(wt.path, 'fixture.txt'), text + '\n');
  f.finish(id);
  const pin = await f.inspect(id);
  const standard = await inspectRootMerge(wt);
  assert.equal(standard.changedPaths.length, files.length + 1);
  const seen: string[] = [];
  let patch = '', main = '';
  for (const action of ['diff', 'file_diff']) {
    let offset = 0;
    do {
      const page = await f.review(action, pin, { offset, path: 'fixture.txt' });
      assert.ok('offset' in page);
      assert.equal(page.snapshot, pin.snapshot);
      assert.equal(page.offset, offset);
      assert.ok(Buffer.byteLength(JSON.stringify(page)) <= COORDINATOR_WORKTREE_PAGE_BYTES);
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

test('inspect includes numstat files and auto-inlines small diffs, while file_diff supports batch paths', async t => {
  const f = setup(t);
  const { id, wt } = await f.start();
  writeFileSync(join(wt.path, 'one.txt'), 'alpha\n');
  writeFileSync(join(wt.path, 'two.txt'), 'beta\n');
  f.finish(id);

  // Optional turn defaults to latest; small diff (3 files <= 5, < 12 KiB) auto-inlines in inspect.
  const inspected = await f.review('inspect', { runId: id }) as {
    snapshot: string;
    turn: number;
    files?: { path: string; status: string }[];
    inlineDiffs?: { path: string; workerDiff: string; targetDiff: string }[];
  };
  assert.equal(inspected.turn, 1);
  assert.ok(Array.isArray(inspected.files) && inspected.files.some(file => file.path === 'one.txt'));
  assert.ok(Array.isArray(inspected.inlineDiffs) && inspected.inlineDiffs.length === 3);
  assert.match(inspected.inlineDiffs.find(d => d.path === 'one.txt')!.workerDiff, /\+alpha/);
  assert.equal(inspected.inlineDiffs.find(d => d.path === 'one.txt')!.targetDiff, '');

  // Opting out of inline diffs omits inlineDiffs while retaining numstat files.
  const noInline = await f.review('inspect', { runId: id }, { includeDiff: false }) as { inlineDiffs?: unknown; files?: unknown[] };
  assert.equal(noInline.inlineDiffs, undefined);
  assert.ok(Array.isArray(noInline.files) && noInline.files.length === 3);

  // Batch file_diff returns multiple files in one call and validates every path.
  const batch = await f.review('file_diff', { runId: id, snapshot: inspected.snapshot }, { paths: ['one.txt', 'two.txt'] }) as {
    fileDiffs: { path: string; workerDiff: string }[];
    hasMore: boolean;
  };
  assert.equal(batch.hasMore, false);
  assert.deepEqual(batch.fileDiffs.map(d => d.path), ['one.txt', 'two.txt']);
  assert.match(batch.fileDiffs[0]!.workerDiff, /\+alpha/);
  assert.match(batch.fileDiffs[1]!.workerDiff, /\+beta/);
  await assert.rejects(f.review('file_diff', { runId: id, snapshot: inspected.snapshot }, { paths: ['one.txt', '../secret'] }), /invalid_diff_path/);
});

test('batch file_diff validates all paths but reads only the page and its first overflow', async t => {
  const f = setup(t);
  const { id, wt } = await f.start();
  const paths = ['fixture.txt', 'two.txt', 'three.txt', 'four.txt', 'five.txt', 'six.txt'];
  for (const file of paths) writeFileSync(join(wt.path, file), 'x'.repeat(700) + '\n');
  f.finish(id);
  const pin = await f.inspect(id);
  const full = await rootReviewDiff(wt, pin.snapshot, paths);
  assert.ok('fileDiffs' in full && full.fileDiffs);
  assert.deepEqual(Object.keys(full).sort(), ['fileDiffs', 'pin']);

  const spawn = t.mock.method(ChildProcess.prototype, 'spawn');
  const patchPaths = () => spawn.mock.calls.flatMap(call => {
    const args = call.arguments[0].args as string[];
    return args.includes('diff') && args.includes('--full-index') ? args.filter(arg => arg.startsWith(':(top,literal)')) : [];
  });
  for (const offset of [0, 2]) {
    const budgetBytes = 2500;
    const page = await f.review('file_diff', pin, { paths, offset, budgetBytes });
    assert.deepEqual(page, reviewPage(id, pin.turn, full, offset, budgetBytes));
    assert.ok('fileDiffs' in page);
    assert.equal(page.totalFiles, paths.length);
    assert.equal(page.nextOffset, offset + 2);
    assert.equal(page.remainingFiles, paths.length - offset - 2);
    assert.deepEqual(patchPaths(), paths.slice(offset, offset + 3).map(path => ':(top,literal)' + path));
    spawn.mock.resetCalls();
  }
  const compact = await f.review('file_diff', pin, { paths, budgetBytes: 800 });
  assert.deepEqual(compact, reviewPage(id, pin.turn, full, 0, 800));
  assert.ok('fileDiffs' in compact);
  assert.equal(compact.nextOffset, 1);
  assert.equal((compact.fileDiffs[0] as { tooLargeForBatch: boolean }).tooLargeForBatch, true);
  assert.deepEqual(patchPaths(), [':(top,literal)fixture.txt']);
  spawn.mock.resetCalls();

  const end = await f.review('file_diff', pin, { paths, offset: paths.length });
  assert.deepEqual(end, reviewPage(id, pin.turn, full, paths.length));
  assert.ok('fileDiffs' in end);
  assert.deepEqual(end.fileDiffs, []);
  assert.equal(end.hasMore, false);
  assert.equal(end.remainingFiles, 0);
  assert.ok(!('nextOffset' in end));
  const terminalBytes = Buffer.byteLength(JSON.stringify(end));
  assert.deepEqual(await f.review('file_diff', pin, { paths, offset: paths.length, budgetBytes: terminalBytes }), end);
  await assert.rejects(f.review('file_diff', pin, { paths, offset: paths.length, budgetBytes: terminalBytes - 1 }),
    /review_path_too_long/);
  assert.throws(() => reviewPage(id, pin.turn, full, paths.length, 1), /review_path_too_long/);
  assert.deepEqual(patchPaths(), []);
  for (const invalid of [[], ['../secret', 'two.txt'], ['missing.txt', 'two.txt'], ['two.txt', 'two.txt'],
      [...paths, 'missing.txt'], [...paths, 'seven', 'eight', 'nine']]) {
    await assert.rejects(f.review('file_diff', pin, { paths: invalid, offset: 1, budgetBytes: 800 }), /invalid_diff_path/);
  }
  const readFile = t.mock.fn(async () => full.fileDiffs[0]!);
  for (const offset of [-1, 0.5, paths.length + 1]) {
    await assert.rejects(f.review('file_diff', pin, { paths, offset }), /invalid_offset/);
    await assert.rejects(reviewBatchPage(id, pin.turn, { pin: full.pin, paths, readFile }, offset), /invalid_offset/);
  }
  assert.equal(readFile.mock.callCount(), 0);
  writeFileSync(join(wt.path, 'six.txt'), 'changed after inspection');
  await assert.rejects(f.review('file_diff', pin, { paths, budgetBytes: 800 }), /snapshot_changed/);
  assert.deepEqual(patchPaths(), []);
});

test('oversized and non-UTF-8 patches are explicitly flagged without disclosing partial bytes', async t => {
  const f = setup(t);
  const { id, wt } = await f.start();
  writeFileSync(join(wt.path, 'huge'), Buffer.alloc(10 * 1024 * 1024, 65));
  writeFileSync(join(wt.path, 'invalid'), Buffer.from([0xff, 0xfe, 65]));
  f.finish(id);
  const pin = await f.inspect(id);
  const huge = await f.review('file_diff', pin, { path: 'huge' });
  assert.ok('workerDiff' in huge && huge.workerTooLarge);
  assert.equal(huge.workerDiff, '');
  assert.equal(huge.nextOffset, undefined);
  const invalid = await f.review('file_diff', pin, { path: 'invalid' });
  assert.ok('workerDiff' in invalid && invalid.workerBinary);
  assert.equal(invalid.workerDiff, '');
});

test('baseline review without a default target accepts partial staging without modifying index or weakening publication', async t => {
  const f = setup(t);
  f.git(f.repo, 'branch', '-m', 'development');
  writeFileSync(join(f.repo, 'source'), 'base\n');
  f.git(f.repo, 'add', 'source');
  f.git(f.repo, 'commit', '-qm', 'baseline');
  const { id, wt, member } = await f.start();
  writeFileSync(join(wt.path, 'source'), 'stage only\n');
  f.git(wt.path, 'add', 'source');
  writeFileSync(join(wt.path, 'source'), 'working version\n');
  f.finish(id);
  const index = f.git(wt.path, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
  const before = readFileSync(index);
  const refs = f.git(f.repo, 'show-ref');
  f.mock.writable = false;
  const pin = await f.inspect(id);
  const manifest = await f.review('diff', pin);
  assert.ok('files' in manifest && manifest.files.some(file => file.path === 'source'));
  assert.equal('targetRef' in manifest, false);
  assert.ok('baselineOnly' in manifest && manifest.baselineOnly);
  const file = await f.review('file_diff', pin, { path: 'source' });
  assert.ok('workerDiff' in file);
  assert.match(file.workerDiff, /-base\n\+working version/);
  assert.doesNotMatch(file.workerDiff, /stage only/);
  assert.equal(file.targetDiff, '');
  await assert.rejects(f.review('file_diff', pin, { path: '../source' }), /invalid_diff_path/);
  assert.deepEqual(readFileSync(index), before);
  assert.equal(f.git(f.repo, 'show-ref'), refs);
  f.mock.writable = true;
  assert.equal((await f.preflight([member], 'development')).error, 'partial_staging');
  f.git(wt.path, 'add', 'source');
  await assert.rejects(f.review('diff', pin), /snapshot_changed/);
  f.mock.authorized = false;
  await assert.rejects(f.inspect(id), /owning session/);
});

test('compact inspection keeps file statistics, corrections and pins without repeating the assignment', async t => {
  const f = setup(t);
  const { id, wt } = await f.start();
  f.finish(id);
  const run = { ...f.tools.tracker.get(id)!, latestDeliveredCorrection: 'keep auth' };
  const pin = await inspectRootMerge(wt, { includeDiff: false });
  f.mock.coordinator = true;
  const actual = await f.review('inspect', { runId: id });
  assert.equal(actual.snapshot, pin.snapshot);
  assert.deepEqual(actual.files, pin.files);
  assert.ok(!('changedPaths' in actual) && !('originalRequest' in actual) && !('inlineDiffs' in actual));
  const expanded = await f.review('inspect', { runId: id }, { includeDiff: true });
  assert.equal(expanded.snapshot, pin.snapshot);
  assert.equal(expanded.originalRequest, run.prompt);
  assert.ok(Array.isArray(expanded.inlineDiffs));
  const summary = coordinatorInspection(run, pin, 8192, true);
  assert.equal(summary.snapshot, pin.snapshot);
  assert.equal(summary.latestCorrection, 'keep auth');
  assert.deepEqual(summary.files, pin.files);
  for (const key of ['changedPaths', 'inlineDiffs', 'report', 'originalRequest']) assert.ok(!(key in summary));
  const large = Array.from({ length: 200 }, (_, n) => ({ ...pin.files[0]!, path: '中文'.repeat(45) + n }));
  const page = coordinatorInspection(run, { ...pin, files: large, changedPaths: large.map(f => f.path) }, 8192, true);
  assert.ok('truncated' in page && page.truncated && page.files!.length < large.length);
  assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 8192);
  assert.equal(page.totalFiles, large.length);
  assert.equal((await f.review('file_diff', summary, { path: pin.files[0]!.path })).snapshot, pin.snapshot);
});
