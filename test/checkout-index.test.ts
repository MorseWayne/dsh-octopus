import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { advanceTarget, checkoutDelta } from '../src/adapter/dsh/checkout-sync.ts';
import { fixture } from './fixtures/agent-merge.ts';

function write(root: string, path: string, content: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

async function updateIndex(repo: string, records: string) {
  const command = promisify(execFile)('git', ['update-index', '-z', '--index-info'], { cwd: repo, timeout: 20_000 });
  command.child.stdin!.on('error', () => {}).end(records);
  await command;
}

test('Manual merge updates 53 tracked files across 13 ancestors including test and test/fixtures', async t => {
  const f = fixture(t);
  const group = (dir: string, count: number) => Array.from({ length: count }, (_, i) => dir + '/file-' + i);
  const paths = ['README.md', 'README.zh.md', ...group('docs', 1), ...group('locale', 2),
    ...group('src/adapter/dsh', 11), ...group('src/adapter/engines/agy', 1),
    ...group('src/adapter/engines/agy/runtime', 7), ...group('src/adapter/engines/opencode', 2),
    ...group('src/core', 2), ...group('src/ui', 9), 'test/agent-merge-review.test.ts',
    ...group('test', 13), ...group('test/fixtures', 2)];
  for (const path of paths) write(f.repo, path, 'base\n');
  f.git(f.repo, 'add', '.');
  f.git(f.repo, 'commit', '-qm', 'tracked files');
  const head = f.git(f.repo, 'rev-parse', 'HEAD');
  const { id, wt, member } = await f.start('many', 'README.md');
  for (const path of paths) write(wt.path, path, 'updated\n');
  f.finish(id);
  const result = await f.publish([member]);
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(f.git(f.repo, 'diff', '--name-only', head, 'HEAD').split('\n'), paths.sort());
  assert.equal(f.git(f.repo, 'status', '--porcelain'), '');
  for (const path of paths) assert.equal(readFileSync(join(f.repo, path), 'utf8'), 'updated\n');
});

// Build the two trees with real Git, then put the checkout back at the preimage.
function candidate(t: TestContext, paths: string[], additions: string[] = []) {
  const { repo, git } = fixture(t);
  const run = (...args: string[]) => git(repo, ...args);
  function commit(message: string) {
    run('add', '.');
    run('commit', '-qm', message);
    return run('rev-parse', 'HEAD');
  }
  for (const path of paths) write(repo, path, 'before');
  const head = paths.length ? commit('tracked') : run('rev-parse', 'HEAD');
  for (const path of [...paths, ...additions]) write(repo, path, 'after');
  const next = commit('candidate');
  run('reset', '--hard', head);
  return { repo, run, head, next, delta: () => checkoutDelta(repo, head, next, repo) };
}

for (const count of [63, 64, 65]) {
  test('one ancestor and ' + count + ' tracked paths preserve real staged and unstaged conflicts', async t => {
    const paths = Array.from({ length: count }, (_, i) => 'src/file-' + String(i).padStart(2, '0'));
    const { repo, run, delta } = candidate(t, paths);
    assert.deepEqual((await delta()).map(file => file.path), paths);
    const last = paths.at(-1)!;
    write(repo, last, 'local');
    const conflict = { message: 'checkout_conflict: ' + last };
    await assert.rejects(delta(), conflict);
    run('add', last);
    write(repo, last, 'before');
    await assert.rejects(delta(), conflict);
    assert.equal(run('show', ':' + last), 'local');
  });
}

test('staged ancestors and descendants absent on disk still block new files, as do untracked files', async t => {
  const { repo, run, delta } = candidate(t, [], ['src/nested/file', 'target']);
  const blob = run('rev-parse', 'HEAD:.gitignore');
  for (const [path, blocked] of [['src', 'src'], ['target/nested/file', 'target']] as const) {
    run('update-index', '--add', '--cacheinfo', '100644', blob, path);
    await assert.rejects(delta(), { message: 'checkout_conflict: ' + blocked });
    assert.equal(run('rev-parse', ':' + path), blob);
    run('update-index', '--force-remove', path);
  }
  write(repo, 'target', 'local');
  await assert.rejects(delta(), /checkout_conflict: target/);
  assert.equal(readFileSync(join(repo, 'target'), 'utf8'), 'local');
});

test('only related entries block checkout for index flags, mode changes and unmerged stages', async t => {
  const path = 'src/tracked';
  const { repo, run, delta } = candidate(t, [path]);
  const conflict = { message: 'checkout_conflict: ' + path };
  for (const flag of ['assume-unchanged', 'skip-worktree']) {
    run('update-index', '--' + flag, path);
    await assert.rejects(delta(), conflict);
    run('update-index', '--no-' + flag, path);
  }
  run('update-index', '--chmod=+x', path);
  await assert.rejects(delta(), conflict);
  run('update-index', '--chmod=-x', path);
  const blob = run('rev-parse', ':' + path);
  function unmerged(file: string) {
    return updateIndex(repo, '0 ' + '0'.repeat(blob.length) + '\t' + file + '\0' + '100644 ' + blob + ' 2\t' + file + '\0');
  }
  await unmerged('src/tracked-other');
  assert.equal((await delta()).length, 1);
  await unmerged(path);
  await assert.rejects(delta(), conflict);
});

test('publication re-reads the index after planning and preserves intervening staging', async t => {
  const path = 'src/file';
  const { repo, run, head, next } = candidate(t, [path]);
  await assert.rejects(advanceTarget(repo, 'main', head, next, () => {}, {
    authorizeCheckout() {}, record() {},
    async beforePublish() { run('update-index', '--chmod=+x', path); },
  }), /checkout_conflict: src\/file/);
  assert.equal(run('rev-parse', 'HEAD'), head);
  assert.match(run('ls-files', '--stage', path), /^100755 /);
  assert.equal(readFileSync(join(repo, path), 'utf8'), 'before');
});

test('a literal UTF-8 path after more than 16 MiB of unrelated index entries is still checked', async t => {
  const path = 'src/中文\n[one]\t*';
  const { repo, run, delta } = candidate(t, [path]);
  const blob = run('rev-parse', ':' + path);
  // Populate the index only. No corresponding files are needed on disk.
  const prefix = '100644 ' + blob + '\tsrc/' + ('x'.repeat(200) + '/').repeat(8);
  const input = Array.from({ length: 11000 }, (_, i) => prefix + String(i).padStart(5, '0') + '\0').join('');
  assert.ok(input.length > 16 * 1024 * 1024);
  await updateIndex(repo, input);
  assert.deepEqual((await delta()).map(file => file.path), [path]);
  run('update-index', '--assume-unchanged', path);
  await assert.rejects(delta(), { message: 'checkout_conflict: ' + path });
});

function interceptIndex(t: TestContext, repo: string) {
  const bin = join(dirname(repo), 'bin');
  mkdirSync(bin);
  const original = process.env.PATH!;
  process.env.PATH = bin + ':' + original;
  t.after(() => { process.env.PATH = original; });
  return (command: string) => {
    writeFileSync(join(bin, 'git'), '#!/bin/sh\nPATH=${PATH#*:}\ncase " $* " in *" ls-files "*) ' +
      command + ' ;; esac\nexec git "$@"\n', { mode: 0o755 });
  };
}

test('a concurrent stage preserves the new index without retrying publication',
  { skip: process.platform === 'win32' }, async t => {
    const paths = Array.from({ length: 65 }, (_, i) => 'src/file-' + i);
    const { repo, run, head, next } = candidate(t, paths);
    write(repo, 'src/local', 'local');
    interceptIndex(t, repo)(`
      if test -n "$GIT_INDEX_FILE"; then
        if ! test -e ../staged; then
          (unset GIT_INDEX_FILE && git add src/local) || exit 1
          touch ../staged
        fi
        echo private >> ../reads
      else
        echo live >> ../reads
      fi`);
    await assert.rejects(advanceTarget(repo, 'main', head, next, () => {}), /checkout_conflict/);
    assert.equal(readFileSync(join(dirname(repo), 'reads'), 'utf8'), 'live\nlive\nlive\nprivate\n');
    assert.equal(run('diff', '--cached', '--name-only', '--', 'src/local'), 'src/local');
    assert.equal(run('show', ':src/local'), 'local');
    assert.equal(run('rev-parse', 'HEAD'), next);
  });

test('ls-files rejects a record over 1 MiB even before a NUL or EOF',
  { skip: process.platform === 'win32' }, async t => {
    const { repo, delta } = candidate(t, ['tracked']);
    const intercept = interceptIndex(t, repo);
    for (const suffix of ['', '\\0']) {
      // Finite output also lets a broken reader finish without waiting for its timeout.
      intercept(`printf '%0${1024 * 1024 + 1}d${suffix}' 0; exit 0`);
      await assert.rejects(delta(), { message: 'unsupported_index: record too long' });
    }
  });

test('duplicate, malformed, truncated and failed ls-files output cannot pass validation',
  { skip: process.platform === 'win32' }, async t => {
    const { repo, delta } = candidate(t, ['tracked']);
    const intercept = interceptIndex(t, repo);
    intercept('git "$@"'); // Fall through to a second copy of the same listing.
    await assert.rejects(delta(), /checkout_conflict: tracked/);
    intercept("printf 'H 100644 bad 0\\ttracked\\0'; exit 0");
    await assert.rejects(delta(), /checkout_conflict: tracked/);
    for (const row of ['', 'bad header\\tother']) {
      intercept(`git "$@"; printf '${row}\\0'; exit 0`);
      await assert.rejects(delta(), { message: 'unsupported_index' });
    }
    intercept("git \"$@\"; printf 'partial'; exit 0");
    await assert.rejects(delta(), /unsupported_index/);
    intercept('git "$@"; exit 42');
    await assert.rejects(delta(), /git ls-files failed: 42/);
  });
