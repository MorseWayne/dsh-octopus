import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parseLocalAgentsConfig } from '../src/core/local-agents.ts';
import { createLocalAgentWorktree, getLocalAgentWorktreeDiff, inspectRootMerge, mergeLocalAgentWorktree, preflightLocalAgentWorktreeMerge, prepareLocalAgentWorktreeConflictResolution } from '../src/adapter/dsh/local-agent-worktree.ts';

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
    const info = await createLocalAgentWorktree(repo, scenario, { worktreeBaseDir: join(root, 'runs'), worktreeSyncUncommitted: true, sharedDirs: ['shared'] });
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
    let result = await mergeLocalAgentWorktree(scenario, info);
    if (scenario === 'dirty' || scenario === 'conflict') {
      assert.equal(result.ok, false);
      assert.match(result.message, /checkout_conflict: 二 进制/);
      assert.equal(readFileSync(join(repo, 'clean'), 'utf8'), 'original\n');
      assert.equal(existsSync(join(repo, 'new')), false);
      assert.deepEqual(readFileSync(join(repo, binary)), Buffer.from(scenario === 'dirty' ? [0, 255, 199] : [0, 222]));
      assert.deepEqual(index(), initialIndex);
      assert.ok(existsSync(info.path));
      assert.ok(git('branch', '--list', info.branch));
      if (scenario === 'conflict') return;
      // Dropping the overlapping edit still allows the independent delta.
      wtGit('restore', '--source=' + info.baselineCommit, '--', binary);
      result = await mergeLocalAgentWorktree(scenario, info);
    }
    assert.equal(result.ok, true, result.message);
    assert.equal(readFileSync(join(repo, 'clean'), 'utf8'), 'agent\n');
    assert.equal(readFileSync(join(repo, 'new'), 'utf8'), 'new\n');
    if (scenario === 'stashed') assert.equal(existsSync(join(repo, binary)), false);
    else assert.deepEqual(readFileSync(join(repo, binary)), Buffer.from(scenario === 'dirty' ? [0, 255, 199] : [0, 218, 255]));
    if (scenario === 'dirty') {
      assert.equal(git('rev-parse', 'HEAD'), base);
      assert.deepEqual(index(), initialIndex);
      assert.equal(readFileSync(join(repo, 'unstaged'), 'utf8'), 'unfinished\n');
    } else {
      assert.equal(result.commit, git('rev-parse', 'HEAD'));
      assert.equal(git('status', '--porcelain'), '');
    }
    assert.equal(existsSync(info.path), true);
    assert.ok(git('branch', '--list', info.branch));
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
  const info = await createLocalAgentWorktree(repo, 'budget', { worktreeSyncUncommitted: true, worktreeBaseDir: join(root, 'runs') });
  assert.equal(info.syncedDirtyFiles, 3);
  assert.equal(execFileSync('git', ['show', 'HEAD:forced'], {
    cwd: info.path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }), 'staged despite ignore rule');
  for (const name of ['large', 'embedded']) {
    assert.equal(existsSync(join(info.path, name)), false);
    assert.ok(info.setup?.warnings?.some(warning => warning.includes(name)));
  }
});

test('squash commits only the selected paths and preserves unrelated staged and working edits', async t => {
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
  writeFileSync(join(repo, 'tracked'), 'staged');
  git('add', 'tracked');
  writeFileSync(join(repo, 'tracked'), 'dirty');
  const options = { strategy: 'squash', commitMessage: 'requested message' } as const;
  const merged = await mergeLocalAgentWorktree('clean', info, options);
  assert.ok(merged.ok, merged.message);
  assert.equal(git('log', '-1', '--format=%s'), 'requested message');
  assert.equal(git('show', 'HEAD:new'), 'agent');
  assert.equal(git('show', 'HEAD:tracked'), 'base');
  assert.equal(git('show', ':tracked'), 'staged');
  assert.equal(readFileSync(join(repo, 'tracked'), 'utf8'), 'dirty');
});

function mergeFixture(t: import('node:test').TestContext, name = 'main') {
  const root = mkdtempSync(join(tmpdir(), 'router-merge-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, name);
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['--no-optional-locks', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
  const mainGit = (...args: string[]) => git(repo, ...args);
  mainGit('init', '-qb', 'main');
  mainGit('config', 'user.email', 'test@local');
  mainGit('config', 'user.name', 'Test');
  const write = (dir: string, path: string, content: string) => writeFileSync(join(dir, path), content);
  return { root, repo, git, mainGit, write, create: (worktreeSyncUncommitted = false) => createLocalAgentWorktree(repo, 'preview', { worktreeBaseDir: join(root, 'runs'), worktreeSyncUncommitted }) };
}

test('inspection preserves checkout paths containing newlines and a detached source HEAD', { skip: process.platform === 'win32' }, async t => {
  const { mainGit, write, create } = mergeFixture(t, 'repo with\nline break');
  mainGit('commit', '--allow-empty', '-qm', 'base');
  mainGit('checkout', '--detach', '-q');
  const info = await create();
  assert.equal(info.baseCommit, mainGit('rev-parse', 'HEAD'));
  assert.equal(info.baseBranch, 'HEAD');
  write(info.path, 'a.txt', 'first');
  const first = await inspectRootMerge(info);
  assert.deepEqual(first.changedPaths, ['a.txt']);
  write(info.path, 'a.txt', 'second');
  assert.notEqual((await inspectRootMerge(info)).snapshot, first.snapshot);
});

for (const committed of [false, true]) {
  test(committed ? 'committed disjoint edits still merge' : 'even disjoint local edits require an explicit decision', async t => {
    const { repo, mainGit, write, create } = mergeFixture(t);
    write(repo, 'file', 'a\nb\nc\nd\ne\n');
    mainGit('add', '.');
    mainGit('commit', '-qm', 'base');
    write(repo, 'file', 'a\nb\nc\ndirty baseline\ne\n');
    const info = await create(true);
    write(info.path, 'file', 'AGENT\nb\nc\ndirty baseline\ne\n');
    write(repo, 'file', 'a\nb\nMAIN\ndirty baseline\ne\n');
    if (committed) mainGit('commit', '-qam', 'main edit');
    const before = mainGit('rev-parse', 'HEAD');
    const preview = await preflightLocalAgentWorktreeMerge('preview', info);
    if (!committed) {
      assert.equal(preview.status, 'error');
      assert.match(preview.message, /checkout_conflict: file/);
      await assert.rejects(prepareLocalAgentWorktreeConflictResolution('preview', info), /checkout_conflict/);
      assert.equal((await mergeLocalAgentWorktree('preview', info)).ok, false);
      assert.equal(mainGit('rev-parse', 'HEAD'), before);
      assert.equal(readFileSync(join(repo, 'file'), 'utf8'), 'a\nb\nMAIN\ndirty baseline\ne\n');
      return;
    }
    assert.equal(preview.status, 'clean', preview.message);
    assert.equal(preview.mode, 'three-way');
    const prep = await prepareLocalAgentWorktreeConflictResolution('preview', info);
    assert.equal(prep.alreadyClean, true);
    assert.ok(existsSync(info.path));
    const result = await mergeLocalAgentWorktree('preview', info);
    assert.ok(result.ok, result.message);
    assert.equal(readFileSync(join(repo, 'file'), 'utf8'), 'AGENT\nb\nMAIN\ndirty baseline\ne\n');
    assert.ok(result.commit);
    assert.notEqual(mainGit('rev-parse', 'HEAD'), before);
  });
}

for (const paths of [['src file'], ['dist/bundle.js'], ['src file', 'dist/bundle.js']]) {
  test(`read-only preview, classified conflict and host-prepared file-only resolution of ${paths.join(', ')}`, async t => {
    const { repo, git, mainGit, write, create } = mergeFixture(t);
    mkdirSync(join(repo, 'dist'));
    for (const path of paths) write(repo, path, 'original\n');
    mainGit('add', '.');
    mainGit('commit', '-qm', 'base');
    write(repo, 'user-work', 'private staged version\n');
    mainGit('add', 'user-work');
    write(repo, 'user-work', 'unstaged edit\n');
    const info = await create();
    for (const path of paths) {
      write(info.path, path, 'agent side\n');
      write(repo, path, 'main side\n');
    }
    mainGit('commit', '-qm', 'independent target edits', '--', ...paths);
    write(info.path, 'agent-only', 'preserve this\n');
    const state = (dir: string) => ({
      head: git(dir, 'rev-parse', 'HEAD'),
      status: git(dir, 'status', '--porcelain', '-uall'),
      refs: git(dir, 'show-ref'),
      index: readFileSync(resolve(dir, git(dir, 'rev-parse', '--git-path', 'index'))),
      objects: readdirSync(resolve(dir, git(dir, 'rev-parse', '--git-common-dir'), 'objects'), { recursive: true }).sort(),
      files: paths.map(path => readFileSync(join(dir, path))),
    });
    const before = [state(repo), state(info.path)];
    const preview = await preflightLocalAgentWorktreeMerge('preview', info);
    assert.equal(preview.status, 'conflict', preview.message);
    assert.deepEqual([state(repo), state(info.path)], before);
    const expected = { source: paths.filter(p => !p.startsWith('dist/')), generated: paths.filter(p => p.startsWith('dist/')), onlyGenerated: paths.length === 1 && paths[0]!.startsWith('dist/') };
    assert.deepEqual(preview.conflicts, expected);
    const blocked = await mergeLocalAgentWorktree('preview', info);
    assert.equal(blocked.conflict, true, blocked.message);
    assert.deepEqual(blocked.conflicts, expected);
    const prepared = await prepareLocalAgentWorktreeConflictResolution('preview', info);
    assert.equal(prepared.alreadyClean, false);
    assert.deepEqual(prepared.conflicts, expected);
    assert.ok(prepared.conflictMessages.some(message => message.includes('CONFLICT')));
    assert.ok(prepared.updatedWorktree);
    assert.equal(prepared.updatedWorktree.baseCommit, before[0]!.head);
    assert.equal(git(info.path, 'rev-parse', 'HEAD'), prepared.updatedWorktree.baselineCommit);
    assert.equal(git(info.path, 'diff', '--cached', '--name-only'), '');
    assert.equal((await preflightLocalAgentWorktreeMerge('preview', prepared.updatedWorktree)).status, 'conflict');
    for (const path of paths) {
      assert.match(readFileSync(join(info.path, path), 'utf8'), /<<<<<<<[^\n]*\nmain side\n=======\nagent side\n>>>>>>>/);
      write(info.path, path, 'file-only resolution\n');
    }
    assert.deepEqual(state(repo).files, before[0]!.files);
    const merged = await mergeLocalAgentWorktree('preview', prepared.updatedWorktree);
    assert.ok(merged.ok, merged.message);
    for (const path of paths) assert.equal(readFileSync(join(repo, path), 'utf8'), 'file-only resolution\n');
    assert.equal(readFileSync(join(repo, 'agent-only'), 'utf8'), 'preserve this\n');
    assert.deepEqual(state(repo).index, before[0]!.index);
    assert.equal(mainGit('rev-parse', 'HEAD'), before[0]!.head);
  });
}

test('preflight reports unsupported options and fatal merge-tree errors distinctly', { skip: process.platform === 'win32' }, async t => {
  const { root, repo, mainGit, write, create } = mergeFixture(t);
  write(repo, 'file', 'base\n');
  mainGit('add', '.');
  mainGit('commit', '-qm', 'base');
  const info = await create();
  write(info.path, 'file', 'agent\n');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const originalPath = process.env.PATH!;
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  process.env.PATH = bin + ':' + originalPath;
  t.after(() => { process.env.PATH = originalPath; });
  function intercept(command: string) {
    writeFileSync(join(bin, 'git'), '#!/bin/sh\ncase " $* " in *" merge-tree "*) ' + command + ' ;; esac\nexec "' + realGit + '" "$@"\n', { mode: 0o755 });
  }
  intercept('echo "error: unknown option write-tree" >&2; exit 129');
  const unsupported = await preflightLocalAgentWorktreeMerge('preview', info);
  assert.equal(unsupported.status, 'error');
  assert.match(unsupported.message, /unknown option write-tree/);
  write(repo, 'file', 'main\n');
  intercept('echo "not a tree"; echo "fatal merge failure" >&2; exit 1');
  const fatal = await preflightLocalAgentWorktreeMerge('preview', info);
  assert.equal(fatal.status, 'error');
  assert.equal(fatal.mainDirty, true);
  assert.equal(fatal.conflicts, undefined);
  assert.match(fatal.message, /fatal merge failure/);
  assert.equal(readFileSync(join(repo, 'file'), 'utf8'), 'main\n');
});

test('commit rejection restores patch-applied files, index bytes and HEAD', { skip: process.platform === 'win32' }, async t => {
  const { repo, git, mainGit, write, create } = mergeFixture(t);
  write(repo, 'file', 'initial\n');
  mainGit('add', '.');
  mainGit('commit', '-qm', 'initial');
  write(repo, 'file', 'dirty baseline\n');
  const info = await create(true);
  write(info.path, 'file', 'agent change\n');
  write(info.path, 'new', 'agent addition\n');
  git(info.path, 'add', '.');
  git(info.path, 'commit', '-qm', 'agent');
  mainGit('commit', '-qam', 'adopt baseline');
  const hook = join(repo, '.git/hooks/pre-commit');
  writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const head = mainGit('rev-parse', 'HEAD');
  const index = readFileSync(join(repo, '.git/index'));
  const result = await mergeLocalAgentWorktree('preview', info);
  assert.equal(result.ok, false);
  assert.equal(result.conflict, undefined);
  assert.equal(mainGit('rev-parse', 'HEAD'), head);
  assert.deepEqual(readFileSync(join(repo, '.git/index')), index);
  assert.equal(readFileSync(join(repo, 'file'), 'utf8'), 'dirty baseline\n');
  assert.equal(existsSync(join(repo, 'new')), false);
  assert.ok(existsSync(info.path));
});

test('an untracked target stays private even when its bytes match the candidate', async t => {
  const { repo, mainGit, write, create } = mergeFixture(t);
  mainGit('commit', '--allow-empty', '-qm', 'base');
  const info = await create();
  assert.equal((await preflightLocalAgentWorktreeMerge('preview', info)).status, 'no_changes');
  write(info.path, 'same', 'already present');
  write(repo, 'same', 'already present');
  const head = mainGit('rev-parse', 'HEAD');
  assert.match((await preflightLocalAgentWorktreeMerge('preview', info)).message, /checkout_conflict: same/);
  assert.equal((await mergeLocalAgentWorktree('preview', info)).ok, false);
  assert.equal(mainGit('ls-files', 'same'), '');
  assert.equal(mainGit('rev-parse', 'HEAD'), head);
  assert.equal(readFileSync(join(repo, 'same'), 'utf8'), 'already present');
  assert.equal(existsSync(info.path), true);
});

test('gitignored node_modules is shared by default, opt-out via [], and yields to .worktreeinclude', async t => {
  const root = mkdtempSync(join(tmpdir(), 'router-shared-nm-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'node_modules', 'demo'), { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@local');
  writeFileSync(join(repo, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(repo, 'node_modules', 'demo', 'index.js'), 'module.exports = 1;\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'base');

  // Default behavior links gitignored root node_modules
  const auto = await createLocalAgentWorktree(repo, 'auto-nm', { worktreeBaseDir: join(root, 'runs') });
  assert.equal(lstatSync(join(auto.path, 'node_modules')).isSymbolicLink(), true);
  assert.equal(readlinkSync(join(auto.path, 'node_modules')), join(repo, 'node_modules'));

  // Explicit empty array disables implicit node_modules linking and survives config parsing
  assert.deepEqual(parseLocalAgentsConfig({ worktreeSharedDirs: [] }).worktreeSharedDirs, []);
  const disabled = await createLocalAgentWorktree(repo, 'no-nm', { worktreeBaseDir: join(root, 'runs'), sharedDirs: [] });
  assert.equal(existsSync(join(disabled.path, 'node_modules')), false);

  // Explicit .worktreeinclude wins over the implicit shared default with a private copy
  writeFileSync(join(repo, '.worktreeinclude'), 'node_modules\n');
  const copied = await createLocalAgentWorktree(repo, 'copy-nm', { worktreeBaseDir: join(root, 'runs') });
  assert.equal(lstatSync(join(copied.path, 'node_modules')).isSymbolicLink(), false);
  assert.equal(readFileSync(join(copied.path, 'node_modules', 'demo', 'index.js'), 'utf8'), 'module.exports = 1;\n');
});
