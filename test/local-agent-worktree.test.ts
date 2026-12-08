import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLocalAgentWorktree, getLocalAgentWorktreeDiff, mergeLocalAgentWorktree } from '../src/adapter/dsh/local-agent-worktree.ts';

for (const scenario of ['dirty', 'committed', 'conflict', 'stashed'] as const) {
  test(`synced workspace merges incremental edits when main is ${scenario}`, async t => {
    const root = mkdtempSync(join(tmpdir(), 'router-sync-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const repo = join(root, 'repo');
    mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-q');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@local');
    const write = (name: string, content: string | Buffer) => writeFileSync(join(repo, name), content);
    for (const name of ['staged', 'unstaged', 'deleted', 'mode', 'clean']) write(name, 'original\n');
    write('.gitignore', 'shared/\nprivate\n');
    write('.worktreeinclude', 'private\n');
    git('add', '.');
    git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    write('staged', 'staged\n');
    write('addition', 'added\n');
    git('add', 'staged', 'addition');
    write('unstaged', 'unfinished\n');
    rmSync(join(repo, 'deleted'));
    chmodSync(join(repo, 'mode'), 0o755);
    symlinkSync('missing', join(repo, 'link'));
    const binary = '二 进制';
    write(binary, Buffer.from([0, 255, 199]));
    mkdirSync(join(repo, 'shared'));
    write('private', 'private');
    const index = () => readFileSync(join(repo, '.git/index'));
    const initialIndex = index();
    const info = await createLocalAgentWorktree(repo, scenario, { worktreeBaseDir: join(root, 'runs'), sharedDirs: ['shared'] });
    assert.deepEqual(index(), initialIndex);
    assert.ok(info.baselineCommit && info.baselineCommit !== base);
    assert.equal(info.syncedDirtyFiles, 7);
    assert.equal(readFileSync(join(info.path, 'unstaged'), 'utf8'), 'unfinished\n');
    assert.equal(readFileSync(join(info.path, 'staged'), 'utf8'), 'staged\n');
    assert.equal(existsSync(join(info.path, 'deleted')), false);
    assert.ok(lstatSync(join(info.path, 'mode')).mode & 0o100);
    assert.equal(readlinkSync(join(info.path, 'link')), 'missing');
    assert.equal(readlinkSync(join(info.path, 'shared')), join(repo, 'shared'));
    assert.equal(readFileSync(join(info.path, 'private'), 'utf8'), 'private');
    assert.deepEqual(readFileSync(join(info.path, binary)), Buffer.from([0, 255, 199]));
    const wtGit = (...args: string[]) => execFileSync('git', args, {
      cwd: info.path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    assert.equal(wtGit('ls-tree', '--name-only', 'HEAD', '--', 'shared', 'private'), '');
    assert.deepEqual(wtGit('status', '--porcelain').split('\n').filter(line => line && line !== '?? shared'), []);
    const before = await getLocalAgentWorktreeDiff(scenario, info);
    assert.equal(before.hasChanges, false);
    assert.deepEqual(before.files, []);
    if (scenario === 'committed') {
      git('add', '-A');
      git('commit', '-qm', 'user snapshot');
    }
    if (scenario === 'stashed') git('stash', '-u');
    if (scenario !== 'stashed') writeFileSync(join(info.path, binary), Buffer.from([0, 218, 255]));
    writeFileSync(join(info.path, 'clean'), 'agent\n');
    writeFileSync(join(info.path, 'new'), 'new\n');
    const preview = await getLocalAgentWorktreeDiff(scenario, info);
    assert.deepEqual(preview.files.map(f => f.path).sort(), (scenario === 'stashed' ? ['clean', 'new'] : ['clean', 'new', binary]).sort());
    assert.match(preview.diff, /-original\n\+agent/);
    if (scenario === 'conflict') write(binary, Buffer.from([0, 222]));
    const result = await mergeLocalAgentWorktree(scenario, info);
    if (scenario === 'conflict') {
      assert.equal(result.ok, false);
      assert.equal(result.conflict, true);
      assert.equal(readFileSync(join(repo, 'clean'), 'utf8'), 'original\n');
      assert.equal(existsSync(join(repo, 'new')), false);
      assert.deepEqual(readFileSync(join(repo, binary)), Buffer.from([0, 222]));
      assert.deepEqual(index(), initialIndex);
      assert.ok(existsSync(info.path));
      assert.ok(git('branch', '--list', info.branch));
      return;
    }
    assert.equal(result.ok, true, result.message);
    assert.equal(readFileSync(join(repo, 'clean'), 'utf8'), 'agent\n');
    assert.equal(readFileSync(join(repo, 'new'), 'utf8'), 'new\n');
    if (scenario === 'stashed') assert.equal(existsSync(join(repo, binary)), false);
    else assert.deepEqual(readFileSync(join(repo, binary)), Buffer.from([0, 218, 255]));
    if (scenario === 'dirty') {
      assert.equal(git('rev-parse', 'HEAD'), base);
      assert.deepEqual(index(), initialIndex);
      assert.equal(readFileSync(join(repo, 'unstaged'), 'utf8'), 'unfinished\n');
    } else {
      assert.equal(result.commit, git('rev-parse', 'HEAD'));
      assert.equal(git('status', '--porcelain'), '');
    }
    assert.equal(existsSync(info.path), false);
    assert.equal(git('branch', '--list', info.branch), '');
  });
}

test('baseline skips oversized files and embedded repositories with warnings', async t => {
  const root = mkdtempSync(join(tmpdir(), 'router-sync-budget-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git('init');
  git('-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-m', 'base');
  git('init', 'embedded');
  writeFileSync(join(repo, 'large'), '');
  truncateSync(join(repo, 'large'), 257 * 1024 * 1024);
  writeFileSync(join(repo, '.gitignore'), 'forced\n');
  writeFileSync(join(repo, 'forced'), 'staged despite ignore rule');
  git('add', '-f', 'forced');
  writeFileSync(join(repo, 'small'), 'included');
  const info = await createLocalAgentWorktree(repo, 'budget', join(root, 'runs'));
  assert.equal(info.syncedDirtyFiles, 3);
  assert.equal(execFileSync('git', ['show', 'HEAD:forced'], {
    cwd: info.path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }), 'staged despite ignore rule');
  for (const name of ['large', 'embedded']) {
    assert.equal(existsSync(join(info.path, name)), false);
    assert.ok(info.setup?.warnings?.some(warning => warning.includes(name)));
  }
});

test('clean-origin squash keeps the dirty-tree guard and honors the requested commit message', async t => {
  const root = mkdtempSync(join(tmpdir(), 'router-clean-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
  git('init', '-q');
  writeFileSync(join(repo, 'tracked'), 'base');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-qm', 'base');
  const info = await createLocalAgentWorktree(repo, 'clean', join(root, 'runs'));
  assert.equal(info.baselineCommit, undefined);
  assert.equal(info.syncedDirtyFiles, undefined);
  writeFileSync(join(info.path, 'new'), 'agent');
  writeFileSync(join(repo, 'tracked'), 'dirty');
  const options = { strategy: 'squash', commitMessage: 'requested message' } as const;
  const refused = await mergeLocalAgentWorktree('clean', info, options);
  assert.equal(refused.conflict, true);
  assert.equal(readFileSync(join(repo, 'tracked'), 'utf8'), 'dirty');
  git('restore', 'tracked');
  const merged = await mergeLocalAgentWorktree('clean', info, options);
  assert.ok(merged.ok, merged.message);
  assert.equal(git('log', '-1', '--format=%s'), 'requested message');
  assert.equal(git('status', '--porcelain'), '');
});
