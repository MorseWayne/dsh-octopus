import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { inspectRootMerge } from '../src/adapter/dsh/local-agent-worktree.ts';
import { fixture } from './fixtures/agent-merge.ts';

function setup(t: TestContext) {
  const f = fixture(t);
  const owner = f.owner as unknown as Agent;
  const review = (action: string, member: { runId: string; turn: number; snapshot?: string }, options = {}) =>
    f.tools.reviewWorktrees(owner, action, [member], options);
  async function inspect(runId: string) {
    const result = await review('inspect', { runId, turn: 1 });
    assert.ok('diffGuide' in result);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 5000);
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
  for (const action of ['request_review', 'retain', 'repair', 'merge', 'integrate', 'covered', 'mark_merged'])
    await assert.rejects(f.review(action, pin), /read-only/);
  assert.equal(f.tools.tracker.get(mine.id)?.worktree?.agentMerge, undefined);
  writeFileSync(join(mine.wt.path, 'fixture.txt'), 'changed');
  await assert.rejects(f.review('diff', pin), /snapshot_changed/);
  f.tools.tracker.prepareResume(mine.id, 'new turn');
  await assert.rejects(f.review('diff', pin), /stale/);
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
  const files = Array.from({ length: 80 }, (_, i) => '中文🙂"'.repeat(6) + i);
  for (const name of files) writeFileSync(join(wt.path, name), 'text\n');
  const text = '🌲漢字"\t\\'.repeat(850);
  const target = '目标🌲'.repeat(720);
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
