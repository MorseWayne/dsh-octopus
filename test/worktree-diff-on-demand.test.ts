import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { getLocalAgentWorktreeDiff, getLocalAgentWorktreeFileDiff, InvalidDiffPath } from '../src/adapter/dsh/local-agent-worktree.ts';
import { localAgentDiffRoute } from '../src/adapter/dsh/local-agent-run-routes.ts';
import { fetchLocalAgentDiff, fetchLocalAgentFileDiff } from '../src/ui/local-agent-runs-client.ts';
import type { LocalAgentWorktreeInfo } from '../src/core/local-agent-runs.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'diff-review-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'repo');
  mkdirSync(path);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'user.email', 'test@local');
  git('config', 'user.name', 'Test');
  mkdirSync(join(path, 'src'));
  mkdirSync(join(path, 'lib'));
  const write = (name: string, content: string | Buffer) => writeFileSync(join(path, name), content);
  for (const name of ['src/[file].ts', 'old', 'deleted', 'lib/bundle.js']) write(name, 'original\n');
  write('old', 'uniquely renamed file\n');
  write('binary', Buffer.from([0, 1]));
  git('add', '.');
  git('commit', '-qm', 'base');
  const info: LocalAgentWorktreeInfo = { path, repoRoot: path, branch: git('branch', '--show-current'), baseBranch: 'HEAD',
    baseCommit: git('rev-parse', 'HEAD'), status: 'active', setup: { linked: ['shared'], copied: [], warnings: [] } };
  write('src/[file].ts', 'source\n');
  git('mv', 'old', 'renamed');
  rmSync(join(path, 'deleted'));
  write('binary', Buffer.from([1, 0]));
  write('lib/bundle.js', 'bundle'.repeat(100_000));
  write('untracked', 'hello\nworld');
  write('untracked-binary', Buffer.from([0, 255]));
  symlinkSync('untracked', join(path, 'link'));
  symlinkSync(root, join(path, 'shared'));
  return { root, path, info, write, file: (name: string, force = false) => getLocalAgentWorktreeFileDiff('run', info, name, { force }) };
}

test('500-file manifest uses metadata commands only and legacy full mode spends its budget on source first', async t => {
  const { info, root, write } = fixture(t);
  for (let i = 0; i < 500; i++) write(`lib/${i}.js`, 'generated\n');
  const previous = process.env.GIT_TRACE;
  process.env.GIT_TRACE = join(root, 'trace');
  let summary;
  try {
    summary = await getLocalAgentWorktreeDiff('run', info, { mode: 'summary' });
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = previous;
  }
  const commands = readFileSync(join(root, 'trace'), 'utf8').split('\n').filter(line => line.includes('built-in: git'));
  assert.equal(commands.length, 3);
  assert.ok(commands.every(line => /--name-status|--numstat|ls-files --others/.test(line)));
  assert.equal(summary.mode, 'summary');
  assert.equal(summary.diff, '');
  assert.equal(summary.truncated, false);
  assert.equal(summary.hasChanges, true);
  const files = new Map(summary.files.map(f => [f.path, f]));
  assert.ok(files.size > 500);
  assert.equal(files.has('shared'), false);
  assert.equal(files.get('renamed')?.oldPath, 'old');
  assert.equal(files.get('lib/bundle.js')?.generated, true);
  assert.equal(files.get('src/[file].ts')?.generated, false);
  assert.equal(files.get('untracked')?.additions, 2);
  assert.equal(files.get('untracked')?.sizeBytes, 11);
  assert.equal(files.get('binary')?.binary, true);
  assert.equal(files.get('untracked-binary')?.binary, true);
  const full = await getLocalAgentWorktreeDiff('run', info);
  assert.equal(full.mode, 'full');
  assert.equal(full.truncated, true);
  assert.match(full.diff, /\+source\n/);
  assert.match(full.diff, /\+world\n/);
  assert.ok(full.diff.indexOf('+world') < full.diff.indexOf('a/lib/bundle'));
});

test('literal per-file patches include rename, delete, symlink and binary metadata and reject unsafe paths', async t => {
  const { file, info, root } = fixture(t);
  const mod = await file('./src/[file].ts');
  assert.equal(mod.path, 'src/[file].ts');
  assert.match(mod.diff, /-original\n\+source/);
  assert.equal(mod.additions, 1);
  const renamed = await file('renamed');
  assert.equal(renamed.status, 'renamed');
  assert.equal(renamed.oldPath, 'old');
  assert.match(renamed.diff, /rename from old\nrename to renamed/);
  assert.equal((await file('deleted')).deletions, 1);
  assert.match((await file('deleted')).diff, /-original/);
  assert.match((await file('untracked')).diff, /\+hello\n\+world/);
  assert.match((await file('link')).diff, /120000[\s\S]*\+untracked/);
  for (const path of ['binary', 'untracked-binary']) assert.equal((await file(path)).binary, true);
  for (const path of ['absent', 'shared', 'src']) assert.equal((await file(path)).missing, true);
  for (const path of ['', '.', '../outside', 'src/../x', '.git/config', 'x/.GIT/y', '/abs', 'C:\\abs', 'shared/escape']) {
    await assert.rejects(file(path), InvalidDiffPath);
  }

  const previous = process.env.GIT_TRACE;
  process.env.GIT_TRACE = join(root, 'trace');
  try {
    const [first, second] = await Promise.all([file('deleted'), getLocalAgentWorktreeFileDiff('other', info, './deleted')]);
    assert.equal(first.diff, second.diff);
    assert.equal(second.runId, 'other');
    assert.equal(readFileSync(join(root, 'trace'), 'utf8').match(/diff --numstat/g)?.length, 1);
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE;
    else process.env.GIT_TRACE = previous;
  }
});

test('tracked and untracked limits expand on force and stay local to the requested file', async t => {
  const { file, write } = fixture(t);
  write('huge.txt', 'x'.repeat(600_000));
  write('lib/bundle.js', 'x'.repeat(1_200_000));
  for (const path of ['huge.txt', 'lib/bundle.js']) {
    const limited = await file(path);
    assert.equal(limited.tooLarge, true);
    assert.equal(limited.truncated, true);
    assert.ok(limited.diff.length <= 1_000_000);
    const forced = await file(path, true);
    assert.equal(forced.truncated, false);
    assert.match(forced.diff, /\+xxxx/);
  }
  write('huge.txt', 'x'.repeat(2_100_000));
  assert.equal((await file('huge.txt', true)).tooLarge, true);
  write('lib/bundle.js', 'x'.repeat(4_100_000));
  assert.equal((await file('lib/bundle.js', true)).diff.length, 4_000_000);
  assert.equal((await file('untracked')).truncated, false);
});

test('GET diff dispatches full, summary, literal file and force modes with invalid-path feedback', async t => {
  const { info } = fixture(t);
  const route = localAgentDiffRoute({
    diff: async (id, options) => ({ ok: true, diff: await getLocalAgentWorktreeDiff(id, info, options) }),
    fileDiff: async (id, file, options) => {
      try { return { ok: true, diff: await getLocalAgentWorktreeFileDiff(id, info, file, options) }; }
      catch (error) { if (!(error instanceof InvalidDiffPath)) throw error; return { ok: false, status: 400, error: error.message }; }
    },
  });
  const get = (query: string) => route.fetch(new Request(`http://local${route.path}?runId=test${query}`));
  assert.equal((await (await get('')).json()).mode, 'full');
  assert.equal((await (await get('&mode=summary')).json()).diff, '');
  assert.equal((await (await get('&file=src%2F%5Bfile%5D.ts&force=true')).json()).path, 'src/[file].ts');
  assert.equal((await get('&file=')).status, 400);
  assert.equal((await get('&file=..%2Fx')).status, 400);

  // Exercise the browser URL builder, alias, query encoding and JSON decoder against the real route.
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: new URL('http://local/') } });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });
  t.mock.method(globalThis, 'fetch', (url: string, init: RequestInit) => {
    assert.equal(new URL(url).pathname, '/api/octopus/runs/diff');
    return route.fetch(new Request(url, init));
  });
  const manifest = await fetchLocalAgentDiff('run', { mode: 'summary' });
  assert.ok(manifest.ok);
  assert.equal(manifest.diff.mode, 'summary');
  const full = await fetchLocalAgentDiff('run', new AbortController().signal);
  assert.ok(full.ok);
  assert.equal(full.diff.mode, 'full');
  writeFileSync(join(info.path, 'file & #?.txt'), 'x'.repeat(600_000));
  const limited = await fetchLocalAgentFileDiff('run', 'file & #?.txt');
  const forced = await fetchLocalAgentFileDiff('run', 'file & #?.txt', { force: true });
  assert.ok(limited.ok && limited.diff.tooLarge);
  assert.ok(forced.ok && !forced.diff.truncated);
  assert.equal(forced.diff.path, 'file & #?.txt');
});
