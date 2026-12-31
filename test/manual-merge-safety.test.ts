import { ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { Dir, closeSync, openSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import test, { type TestContext } from 'node:test';
import { fixture } from './fixtures/agent-merge.ts';
import { cleanupStoredManual } from '../src/adapter/dsh/manual-merge.ts';
import { scanWorktreeStorage } from '../src/adapter/dsh/local-agent-worktree.ts';

type Fixture = ReturnType<typeof fixture>;
function cold(f: Fixture) {
  f.mock.ownerOpen = false;
  const read = f.sessionData.open;
  const state = { mode: null as string | null, dir: f.repo, remote: false, child: false, error: '', calls: 0 };
  f.sessionData.open = async (id, options) => {
    state.calls++;
    if (state.error === 'open') throw new Error('offline storage unavailable');
    const data = await read(id, options);
    const { states, meta } = data.getStates();
    states.sandboxMode = state.mode;
    states.workingDirectory = state.dir;
    if (state.child) data.header.origin = 'subagent';
    if (state.remote) states.workingDirectoryHost = { id: 'other', cwd: f.repo };
    if (state.error === 'id') data.header.id = 'foreign';
    if (state.error === 'missing') delete states.sandboxMode;
    if (state.error === 'stale') meta.workingDirectory!.seq--;
    if (state.error === 'broken') meta.sandboxMode!.error = true;
    if (state.error === 'released') meta.workingDirectoryHost!.registered = false;
    return data;
  };
  return state;
}

async function task(t: TestContext) {
  const f = fixture(t);
  const row = await f.start();
  f.finish(row.id);
  const members = [row.member];
  const clean = (r: { batchId: string; commit: string }) =>
    f.request({ action: 'cleanup', members, batchId: r.batchId, commit: r.commit });
  return { ...f, ...row, members, clean };
}

test('offline reads require complete current local projections and the requested root identity', async t => {
  const f = await task(t);
  const state = cold(f);
  const targets = () => f.request({ action: 'targets', members: f.members });
  for (const error of ['open', 'id', 'missing', 'stale', 'broken', 'released']) {
    state.error = error;
    assert.equal((await targets()).status, 403, error);
  }
  state.error = '';
  state.remote = true;
  assert.equal((await targets()).status, 403);
  state.remote = false;
  state.child = true;
  assert.equal((await targets()).status, 403);
  state.child = false;
  state.mode = 'read-only';
  assert.equal((await targets()).status, 403);
  state.dir = f.stateDir;
  state.mode = 'workspace-write';
  f.mock.additionalWritableRoots.push(f.repo);
  assert.equal((await targets()).status, 403, 'no runtime grants on offline access');
  state.dir = f.repo;
  f.mock.writable = false;
  assert.equal((await targets()).ok, true, 'a recorded workspace mode overrides the deployment default');
  state.mode = null;
  assert.equal((await targets()).status, 403, 'null inherits the current default');
  assert.equal(f.calls(), 0);
});

test('a cold owner becoming live and read-only during open cannot use a stale snapshot', async t => {
  const f = await task(t);
  cold(f);
  const open = f.sessionData.open;
  f.sessionData.open = async (id, opts) => {
    const data = await open(id, opts);
    f.mock.ownerOpen = true;
    f.mock.writable = false;
    return data;
  };
  assert.equal((await f.preflight(f.members)).status, 403);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
});

test('revoke one cold member after journal persistence and again at cleanup', async t => {
  const f = await task(t);
  const b = await f.start('b', 'b', 'other');
  f.finish(b.id);
  const state = cold(f);
  const members = [...f.members, b.member];
  const ready = await f.preflight(members);
  assert.ok(ready.ok);
  const read = f.sessionData.open;
  let revoke = true;
  f.sessionData.open = async (id, opts) => {
    const data = await read(id, opts);
    if (revoke && id === 'other' && f.tools.tracker.get(b.id)?.worktree?.agentMerge?.plannedCommit)
      data.getStates().states.sandboxMode = 'read-only';
    return data;
  };
  assert.equal((await f.request({ action: 'commit', ...ready.plan })).status, 403);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
  for (const m of members) assert.equal(f.tools.tracker.get(m.runId)?.worktree?.agentMerge?.plannedCommit, undefined);
  revoke = false;
  const result = await f.publish(members);
  assert.ok(result.ok, JSON.stringify(result));
  state.mode = 'read-only';
  assert.equal((await f.clean(result)).items[0].reason, 'target_write_denied');
  assert.ok(existsSync(f.wt.path));
  state.mode = 'workspace-write';
  assert.equal((await f.clean(result)).items[0].status, 'removed');
  assert.equal(f.calls(), 0);
});

for (const exit of [0, 17]) test('unpack-objects finishes before pack-objects exits with ' + exit, async t => {
  const f = await task(t);
  // The shell holds stdout open after Git writes the complete pack. Only unpack's close releases fd 3.
  type Options = { file: string; args: string[]; stdio: unknown[] };
  const proto = ChildProcess.prototype as ChildProcess & { spawn(options: Options): number };
  const spawn = proto.spawn;
  let pack: ChildProcess | undefined;
  let released = false;
  t.mock.method(proto, 'spawn', function (this: ChildProcess, options: Options) {
    const command = options.file === 'git' && options.args[1];
    if (command === 'pack-objects') {
      pack = this;
      const script = `git "$@" 3<&- && read -r done <&3 && exit ${exit}`;
      return spawn.call(this, { ...options, file: '/bin/sh', stdio: [...options.stdio, 'pipe'],
        args: ['sh', '-c', script, ...options.args] });
    }
    if (command === 'unpack-objects') this.once('close', code => {
      const gate = pack?.stdio[3];
      if (code !== 0 || !(gate instanceof Writable) || gate.destroyed) return gate?.destroy();
      released = true;
      gate.end('done\n');
    });
    return spawn.call(this, options);
  });
  const result = await f.publish(f.members);
  assert.ok(released, 'successful unpack must release pack-objects: ' + JSON.stringify(result));
  assert.equal(result.status, exit === 0 ? 200 : 409, JSON.stringify(result));
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), exit === 0 ? result.commit : f.base);
  if (exit === 0) {
    assert.ok(result.ok);
    assert.notEqual(result.commit, f.base);
  } else assert.equal(result.error, 'candidate_import_failed');
  assert.equal(pack?.exitCode, exit);
});

test('a real late ref lock refuses prepare, clears only this plan and permits a fresh manual request', async t => {
  const f = await task(t);
  const tracker = f.tools.tracker;
  const update = tracker.updateWorktrees.bind(tracker);
  const lock = join(f.repo, '.git/refs/heads/main.lock');
  let inject = true;
  t.mock.method(tracker, 'updateWorktrees', (changes: Parameters<typeof update>[0]) => {
    update(changes);
    if (inject && changes[0]?.worktree.agentMerge?.plannedCommit) {
      inject = false;
      writeFileSync(lock, 'other writer', { flag: 'wx' });
    }
  });
  assert.equal((await f.publish(f.members)).error, 'git_lock_busy');
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
  assert.equal(readFileSync(lock, 'utf8'), 'other writer');
  assert.equal(f.build().tracker.get(f.id)?.worktree?.agentMerge?.plannedCommit, undefined);
  unlinkSync(lock);
  assert.ok((await f.publish(f.members)).ok);
});

test('same-path worker edit does not prove publication of a different baseline hunk', async t => {
  const f = fixture(t);
  const file = join(f.repo, 'lines');
  const original = Array.from({ length: 14 }, (_, i) => 'Line ' + i + '\n').join('');
  writeFileSync(file, original);
  f.git(f.repo, 'add', 'lines');
  f.git(f.repo, 'commit', '-qm', 'base lines');
  f.local.worktreeSyncUncommitted = true;
  const user = original.replace('Line 10', 'personal');
  writeFileSync(file, user);
  const { id, wt, member } = await f.start('a', 'change');
  assert.ok(wt.baselineCommit);
  writeFileSync(join(wt.path, 'lines'), user.replace('Line 1\n', 'worker\n'));
  writeFileSync(file, original);
  f.finish(id);
  const result = await f.publish([member]);
  assert.ok(result.ok, JSON.stringify(result));
  assert.match(readFileSync(file, 'utf8'), /worker/);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /personal/);
  const cleaned = await f.request({ action: 'cleanup', members: [member], batchId: result.batchId, commit: result.commit });
  assert.equal(cleaned.items[0].reason, 'unpublished_baseline');
  assert.match(readFileSync(join(wt.path, 'lines'), 'utf8'), /personal/);
  assert.deepEqual((await f.tools.cleanupWorktreesAction({ mode: 'safe' })).cleaned, []);
  assert.ok(existsSync(wt.path));
});

test('stored manual cleanup guards live readers, ignored files and stale selections, and keeps the branch by default', async t => {
  const f = await task(t);
  const result = await f.publish(f.members);
  assert.ok(result.ok);
  const host = f.tools['manualHost'](dirname(f.wt.path));
  const current = () => host.tracker.get(f.id, false)!;
  const clean = (run = current()) => host.lock([f.repo], () => cleanupStoredManual(host, run));
  const reader = host.tracker.start({ category: 'deep', background: true, readOnly: true,
    description: 'audit', inspectsRunId: f.id, cwd: f.wt.path, sessionId: f.owner.id });
  await assert.rejects(clean(), /run_busy/);
  f.finish(reader);
  const before = current();
  writeFileSync(join(f.wt.path, 'private'), 'keep');
  await assert.rejects(clean(), /checkout_has_local_files/);
  assert.equal(readFileSync(join(f.wt.path, 'private'), 'utf8'), 'keep');
  unlinkSync(join(f.wt.path, 'private'));
  await assert.rejects(clean(before), /selection_stale/);
  await clean();
  assert.equal(existsSync(f.wt.path), false);
  assert.equal(f.git(f.repo, 'rev-parse', 'refs/heads/' + f.wt.branch), f.base);
  assert.equal(current().worktree?.agentMerge?.cleanup, 'removed');
  assert.equal(current().worktree?.mergeCommit, result.commit);
});

for (const state of ['committed', 'untracked', 'staged', 'late write', 'late ignored file', 'late staging'] as const)
test('manual merge TTL checks the isolated checkout before removal: ' + state, async t => {
  const f = await task(t);
  const nested = join(f.wt.path, 'src', 'nested');
  mkdirSync(join(nested, 'private'), { recursive: true });
  const file = join(nested, 'accepted');
  writeFileSync(file, 'old');
  if (state === 'committed' || state === 'staged') f.git(f.wt.path, 'add', '.');
  if (state === 'committed') f.git(f.wt.path, 'commit', '-qm', 'worker');
  const head = f.git(f.wt.path, 'rev-parse', 'HEAD');
  const result = await f.publish(f.members);
  assert.ok(result.ok, JSON.stringify(result));
  let fd = state === 'late write' ? openSync(file, 'r+') : undefined;
  t.after(() => { if (fd !== undefined) closeSync(fd); });
  let checks = 0, edited = false;
  const removals: string[][] = [];
  type Options = { args: string[]; cwd?: string };
  const proto = ChildProcess.prototype as ChildProcess & { spawn(options: Options): number };
  const spawn = proto.spawn;
  t.mock.method(proto, 'spawn', function (this: ChildProcess, options: Options) {
    const { args, cwd } = options;
    if (args.includes('worktree') && args.includes('remove')) removals.push(args);
    // Inject real writes after the last extras check at the moved path.
    if (cwd?.includes('/.manual-cleanup-') && args.includes('ls-files') && args.includes('--others') &&
        ++checks === 2 && state.startsWith('late')) {
      this.once('close', () => {
        if (state === 'late write') {
          writeSync(fd!, 'new', 0);
          closeSync(fd!);
          fd = undefined; // The watch must catch this even without a live descriptor.
        }
        else if (state === 'late ignored file') writeFileSync(join(cwd, 'src/nested/private/new'), 'keep');
        else f.git(cwd, 'add', 'src/nested/accepted');
        edited = true;
      });
    }
    return spawn.call(this, options);
  });
  f.local.worktreeAutoCleanDays = 1;
  const merged = f.tools.tracker.get(f.id)!.worktree!;
  const sweep = await f.tools.runScheduledWorktreeMaintenance(merged.mergedAt! + 86_400_000);
  assert.equal(checks, 2, f.warnings.join('\n'));
  assert.equal(f.git(f.repo, 'rev-parse', f.wt.branch), head);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), result.commit);
  assert.equal(readFileSync(join(f.repo, 'src/nested/accepted'), 'utf8'), 'old');
  const stored = f.build().tracker.sessionWorktree(f.id)!;
  if (state.startsWith('late')) {
    assert.ok(edited);
    assert.deepEqual(sweep.cleaned, []);
    assert.deepEqual(removals, []);
    if (state === 'late write') assert.equal(readFileSync(file, 'utf8'), 'new');
    else if (state === 'late ignored file') assert.equal(readFileSync(join(nested, 'private/new'), 'utf8'), 'keep');
    else assert.equal(f.git(f.wt.path, 'diff', '--cached', '--name-only'), 'src/nested/accepted');
    assert.equal(f.git(f.wt.path, 'rev-parse', 'HEAD'), head);
    assert.equal(stored.agentMerge?.cleanup, 'retained');
    assert.equal(stored.agentMerge?.cleanupReason, 'checkout_changed');
    assert.equal(stored.directoryRemovedAt, undefined);
  } else {
    assert.deepEqual(sweep.cleaned, ['test'], f.warnings.join('\n'));
    assert.equal(removals.length, 1);
    assert.equal(removals[0]!.includes('--force'), state !== 'committed');
    assert.equal(existsSync(f.wt.path), false);
    assert.equal(stored.agentMerge?.cleanup, 'removed');
  }
  assert.ok(!readdirSync(dirname(f.wt.path)).some(name => name.startsWith('.manual-cleanup-')));
});

for (const handle of ['file', 'directory', 'cwd'] as const)
test('manual merge TTL preserves a child capable of writing after the final check via ' + handle, async t => {
  const f = await task(t);
  const dir = join(f.wt.path, 'nested');
  mkdirSync(dir);
  const file = join(dir, 'accepted');
  writeFileSync(file, 'old');
  const result = await f.publish(f.members);
  assert.ok(result.ok);
  // The parent closes its copy. Nothing is written until the sweep has returned.
  const fd = handle === 'file' ? openSync(file, 'r+') : handle === 'directory' ? openSync(dir, 'r') : undefined;
  const redirect = handle === 'file' ? '>&3' : handle === 'directory' ? '>/proc/self/fd/3/accepted' : '>accepted';
  const child = spawn('sh', ['-c', 'read signal && printf new ' + redirect], {
    cwd: handle === 'cwd' ? dir : f.repo, stdio: ['pipe', 'ignore', 'inherit', fd ?? 'ignore'],
  });
  if (fd !== undefined) closeSync(fd);
  t.after(() => { if (child.exitCode === null) child.kill(); });
  await once(child, 'spawn');
  const closed = once(child, 'close');
  const merged = f.tools.tracker.get(f.id)!.worktree!;
  f.local.worktreeAutoCleanDays = 1;
  const sweep = await f.tools.runScheduledWorktreeMaintenance(merged.mergedAt! + 86_400_000);
  child.stdin!.end('write\n');
  const [code] = await closed;
  assert.deepEqual(sweep.cleaned, []);
  assert.equal(code, 0);
  assert.equal(readFileSync(file, 'utf8'), 'new');
  assert.equal(readFileSync(join(f.repo, 'nested/accepted'), 'utf8'), 'old');
  assert.equal(f.git(f.repo, 'rev-parse', f.wt.branch), f.base);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), result.commit);
  const stored = f.build().tracker.sessionWorktree(f.id)!;
  assert.equal(stored.agentMerge?.cleanup, 'retained');
  assert.equal(stored.directoryRemovedAt, undefined);
  assert.ok(!readdirSync(dirname(f.wt.path)).some(name => name.startsWith('.manual-cleanup-')));
});

test('manual merge TTL retries a clean checkout after our own private index handle closes', async t => {
  const f = await task(t);
  f.git(f.wt.path, 'add', '.');
  f.git(f.wt.path, 'commit', '-qm', 'worker');
  const result = await f.publish(f.members);
  assert.ok(result.ok);
  const head = f.git(f.wt.path, 'rev-parse', 'HEAD');
  const index = join(f.git(f.wt.path, 'rev-parse', '--absolute-git-dir'), 'index');
  const before = readFileSync(index);
  const merged = f.tools.tracker.get(f.id)!.worktree!;
  f.local.worktreeAutoCleanDays = 1;
  const fd = openSync(index, 'r+');
  try {
    assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(merged.mergedAt! + 86_400_000)).cleaned, []);
    assert.deepEqual(readFileSync(index), before);
    assert.equal(f.tools.tracker.get(f.id)!.worktree!.agentMerge?.cleanup, 'retained');
  } finally { closeSync(fd); }
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(merged.mergedAt! + 2 * 86_400_000)).cleaned, ['test']);
  assert.equal(f.git(f.repo, 'rev-parse', f.wt.branch), head);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), result.commit);
  assert.equal(existsSync(f.wt.path), false);
});

test('only expiry in quarantine checks procfs and an incomplete check retains the snapshot', async t => {
  const f = await task(t);
  const read = Dir.prototype.readSync;
  let scans = 0, isolated = false;
  t.mock.method(Dir.prototype, 'readSync', function (this: Dir) {
    if (this.path === '/proc') {
      scans++;
      isolated = !existsSync(f.wt.path) && readdirSync(dirname(f.wt.path)).some(name => name.startsWith('.manual-cleanup-'));
      throw Object.assign(new Error('private-proc-path'), { code: 'EACCES' });
    }
    return read.call(this);
  });
  const result = await f.publish(f.members);
  assert.ok(result.ok);
  const merged = f.tools.tracker.get(f.id)!.worktree!;
  f.local.worktreeAutoCleanDays = 2;
  await f.tools.inspectWorktrees();
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(merged.mergedAt! + 86_400_000)).cleaned, []);
  assert.equal(scans, 0);
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(merged.mergedAt! + 2 * 86_400_000)).cleaned, []);
  assert.equal(scans, 1);
  assert.ok(isolated && existsSync(f.wt.path));
  const host = f.tools['manualHost'](dirname(f.wt.path));
  const run = host.tracker.get(f.id, false)!;
  assert.equal(run.worktree?.agentMerge?.cleanupReason, 'checkout_changed');
  assert.doesNotMatch(f.warnings.join('\n'), /private-proc-path/);
  await host.lock([f.repo], () => cleanupStoredManual(host, run));
  assert.equal(scans, 1);
  assert.equal(existsSync(f.wt.path), false);
  assert.equal(f.git(f.repo, 'rev-parse', f.wt.branch), f.base);
});

test('an interrupted cleanup journal blocks another removal even with an intact merge receipt', async t => {
  const f = await task(t);
  const result = await f.publish(f.members);
  const base = dirname(f.wt.path);
  const dir = join(base, '.manual-cleanup-interrupted');
  mkdirSync(dir);
  writeFileSync(join(dir, 'cleanup.json'), JSON.stringify({
    original: f.wt.path, quarantined: join(dir, basename(f.wt.path)), branch: f.wt.branch,
    identity: f.wt.directoryIdentity, commit: result.commit, batchId: result.batchId,
  }));
  const host = f.tools['manualHost'](base);
  const run = host.tracker.get(f.id, false)!;
  await assert.rejects(host.lock([f.repo], () => cleanupStoredManual(host, run)), /cleanup_quarantined/);
  assert.equal((await f.clean(result)).items[0].reason, 'cleanup_quarantined');
  assert.ok(existsSync(f.wt.path));
  assert.equal(f.git(f.repo, 'rev-parse', 'refs/heads/' + f.wt.branch), f.base);
});

test('safe cleanup retains non-setup links and ignored output and persists the receipt for a dirty accepted snapshot', async t => {
  const f = await task(t);
  writeFileSync(join(f.wt.path, '.gitignore'), 'private\nlib/\n');
  const result = await f.publish(f.members);
  writeFileSync(join(f.wt.path, 'private'), 'ignored');
  mkdirSync(join(f.wt.path, 'lib'));
  writeFileSync(join(f.wt.path, 'lib/index.js'), 'generated');
  const link = join(f.wt.path, 'local-link');
  symlinkSync('private', link);
  assert.equal((await f.clean(result)).items[0].reason, 'source_changed');
  assert.deepEqual((await f.tools.cleanupWorktreesAction({ mode: 'safe' })).cleaned, []);
  assert.equal(readFileSync(link, 'utf8'), 'ignored');
  unlinkSync(link);
  assert.deepEqual((await f.tools.cleanupWorktreesAction({ mode: 'safe' })).cleaned, []);
  assert.equal(readFileSync(join(f.wt.path, 'private'), 'utf8'), 'ignored');
  unlinkSync(join(f.wt.path, 'private'));
  unlinkSync(join(f.wt.path, 'lib/index.js'));
  const state = cold(f);
  state.mode = 'read-only';
  assert.deepEqual((await f.tools.cleanupWorktreesAction({ mode: 'safe' })).cleaned, []);
  state.mode = 'workspace-write';
  const cleaned = await f.tools.cleanupWorktreesAction({ mode: 'safe' });
  assert.deepEqual(cleaned.cleaned, ['test'], JSON.stringify(cleaned.skipped));
  assert.ok(!existsSync(f.wt.path));
  const saved = f.build().tracker.get(f.id)?.worktree;
  assert.ok(saved?.directoryRemovedAt);
  assert.equal(saved.agentMerge?.cleanup, 'removed');
  assert.equal(saved.mergeCommit, result.commit);
});

test('revert, later edits and an untracked second checkout all defeat cleanup', async t => {
  const f = await task(t);
  f.git(f.wt.path, 'add', 'fixture.txt');
  f.git(f.wt.path, 'commit', '-qm', 'worker');
  const result = await f.publish(f.members);
  const other = join(f.stateDir, 'second');
  f.git(f.repo, 'worktree', 'add', '--force', other, f.wt.branch);
  const refusal = await f.clean(result);
  assert.equal(refusal.items[0].reason, 'branch_checked_out_elsewhere');
  assert.deepEqual((await f.tools.cleanupWorktreesAction({ mode: 'safe' })).cleaned, []);
  assert.ok(existsSync(f.wt.path) && existsSync(other));
  assert.equal(f.git(other, 'rev-parse', 'HEAD'), f.git(f.wt.path, 'rev-parse', 'HEAD'));
  f.git(f.repo, 'worktree', 'remove', other);
  const extra = join(f.wt.path, 'after');
  writeFileSync(extra, 'private');
  assert.deepEqual((await f.tools.cleanupWorktreesAction({ mode: 'safe' })).cleaned, []);
  unlinkSync(extra);
  f.git(f.repo, 'revert', '--no-edit', result.commit);
  assert.deepEqual((await f.tools.cleanupWorktreesAction({ mode: 'safe' })).cleaned, []);
  assert.ok(existsSync(f.wt.path));
});

test('orphan scans cannot downgrade a retained manual checkout to TTL-eligible', async t => {
  const f = await task(t);
  f.git(f.wt.path, 'add', 'fixture.txt');
  f.git(f.wt.path, 'commit', '-qm', 'worker');
  const result = await f.publish(f.members);
  assert.ok(result.ok);
  const snapshot = await scanWorktreeStorage({ baseDir: dirname(f.wt.path), runs: [], autoCleanDays: 1 });
  assert.equal(snapshot.items[0]?.safeToAutoClean, false);
  assert.ok(existsSync(f.wt.path));
});

// The wrapper loses a commit-phase reply while HEAD remains unchanged.
function loseTransactionReply(t: TestContext, f: Fixture) {
  const bin = join(f.stateDir, 'bin');
  mkdirSync(bin);
  const prior = process.env.PATH!;
  writeFileSync(join(bin, 'git'), `#!/bin/sh
PATH=\${PATH#*:}
case " $* " in
  *" update-ref --stdin "*)
    while read -r line; do
      case "$line" in
        start) echo 'start: ok';;
        prepare) echo 'prepare: ok';;
        commit) echo 'File exists' >&2; exit 1;;
        abort) exit 0;;
      esac
    done;;
  *) exec git "$@";;
esac
`, { mode: 0o755 });
  process.env.PATH = bin + ':' + prior;
  const restore = () => { process.env.PATH = prior; };
  t.after(restore);
  return restore;
}

test('a lock-like error after commit was sent never unlocks an uncertain journal, even at the old HEAD', async t => {
  const f = await task(t);
  const restore = loseTransactionReply(t, f);
  const result = await f.publish(f.members);
  restore();
  assert.equal(result.error, 'publication_unconfirmed');
  const host = f.build();
  await host['recoverCheckouts']();
  await host.routeActions().reconcileWorktrees!({ autoClean: false });
  assert.equal(host.tracker.get(f.id)?.worktree?.agentMerge?.plannedCommit, result.plannedCommit);
  assert.equal(host.tracker.get(f.id)?.worktree?.agentMerge?.status, 'needs_attention');
  assert.equal((await f.preflight(f.members, 'main', host)).ok, false);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
});

test('post-publication index lock and offline revocation protect sync until explicit refresh', async t => {
  const f = await task(t);
  const state = cold(f);
  const read = f.sessionData.open;
  const lock = join(f.repo, '.git/index.lock');
  let inject = true;
  f.sessionData.open = async (id, opts) => {
    const data = await read(id, opts);
    if (inject && f.git(f.repo, 'rev-parse', 'HEAD') !== f.base) {
      inject = false;
      writeFileSync(lock, 'fixture', { flag: 'wx' });
    }
    return data;
  };
  const result = await f.publish(f.members);
  assert.equal(result.error, 'publication_unconfirmed');
  const head = f.git(f.repo, 'rev-parse', 'main');
  assert.equal(head, result.plannedCommit);
  const host = f.build();
  await host['recoverCheckouts']();
  assert.equal(host.tracker.get(f.id)?.worktree?.agentMerge?.recoveryError, 'git_lock_busy');
  unlinkSync(lock);
  state.mode = 'read-only';
  await host.routeActions().reconcileWorktrees!({ autoClean: false });
  assert.equal(host.tracker.get(f.id)?.worktree?.agentMerge?.recoveryError, 'target_write_denied');
  assert.ok(!existsSync(join(f.repo, 'fixture.txt')));
  state.mode = 'workspace-write';
  await host.routeActions().reconcileWorktrees!({ autoClean: false });
  assert.equal(host.tracker.get(f.id)?.worktree?.status, 'merged');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), head);
  assert.equal(f.git(f.repo, 'status', '--porcelain'), '');
  assert.equal(f.calls(), 0);
});

for (const failure of ['branch', 'receipt']) test('directory removal and ' + failure + ' failure record partial cleanup, never retention', async t => {
  const f = await task(t);
  const result = await f.publish(f.members);
  const tracker = f.tools.tracker;
  if (failure === 'branch') loseTransactionReply(t, f);
  else {
    const update = tracker.updateWorktrees.bind(tracker);
    t.mock.method(tracker, 'updateWorktrees', (changes: Parameters<typeof update>[0]) => {
      if (changes[0]?.worktree.agentMerge?.cleanup === 'removed') throw new Error('receipt_persistence_failed');
      update(changes);
    });
  }
  const cleaned = await f.clean(result);
  assert.equal(cleaned.items[0].status, 'partial', JSON.stringify(cleaned));
  assert.equal(cleaned.items[0].reason, 'cleanup_' + failure + '_pending');
  assert.equal(existsSync(f.wt.path), false);
  const journal = readdirSync(dirname(f.wt.path)).find(name => name.startsWith('.manual-cleanup-'))!;
  assert.equal(JSON.parse(readFileSync(join(dirname(f.wt.path), journal, 'cleanup.json'), 'utf8')).batchId, result.batchId);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), result.commit);
  assert.equal(!!f.git(f.repo, 'branch', '--list', f.wt.branch), failure === 'branch');
  assert.equal(f.build().tracker.get(f.id)?.worktree?.agentMerge?.cleanup, 'partial');
  assert.equal((await f.clean(result)).items[0].status, 'partial');
});

test('legacy commit-only proof clears only with a matching checkout and retains already_integrated', async t => {
  const f = await task(t);
  const { commit } = await f.publish(f.members);
  const file = join(f.repo, 'fixture.txt');
  f.tools.tracker.updateWorktree(f.id, { ...f.wt, agentMerge: { status: 'processing', stage: 'merging',
    turn: 1, plannedCommit: commit, outcome: 'already_integrated',
    attempt: { id: 'old', phase: 'sync', startedAt: 1, memberCount: 1, phaseAt: 1 } } });
  const host = f.build();
  writeFileSync(file, 'user edit');
  await host['recoverCheckouts']();
  const pending = host.tracker.get(f.id)!.worktree!.agentMerge!;
  assert.ok(pending.attempt?.finishedAt);
  assert.equal(pending.recoveryError, 'checkout_conflict');
  assert.equal(readFileSync(file, 'utf8'), 'user edit');
  writeFileSync(file, 'fixture text\n');
  await host['recoverCheckouts']();
  const final = host.tracker.get(f.id)!.worktree!;
  assert.equal(final.status, 'merged');
  assert.equal(final.agentMerge?.outcome, 'already_integrated');
  assert.equal(final.agentMerge?.recoveryError, undefined);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), commit);
  assert.equal((await f.preflight(f.members, 'main', host)).ok, false);
});

test('legacy revert sync waits until the recorded revert is actually on the selected ref', async t => {
  const f = await task(t);
  const { commit } = await f.publish(f.members);
  const { checkoutDelta, targetCheckout } = await import('../src/adapter/dsh/checkout-sync.ts');
  const revert = f.git(f.repo, 'commit-tree', f.base + '^{tree}', '-p', commit, '-m', 'prior authorized revert');
  const revertSync = { head: commit, commit: revert, targetBranch: 'main',
    ...await targetCheckout(f.repo, 'refs/heads/main'), files: await checkoutDelta(f.repo, commit, revert, f.repo) };
  f.tools.tracker.updateWorktree(f.id, { ...f.wt, status: 'merged', mergedVia: 'agent', mergeCommit: commit,
    agentMerge: { status: 'merged', stage: 'complete', turn: 1, outcome: 'newly_merged', commit, plannedRevert: revert, revertSync } });
  const host = f.build();
  await host['recoverCheckouts']();
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), commit);
  assert.ok(existsSync(join(f.repo, 'fixture.txt')));
  f.git(f.repo, 'update-ref', 'refs/heads/main', revert, commit);
  await host['recoverCheckouts']();
  const final = host.tracker.get(f.id)!.worktree!;
  assert.equal(final.agentMerge?.revertedBy, revert);
  assert.equal(final.mergeCommit, commit);
  assert.equal(f.git(f.repo, 'status', '--porcelain'), '');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), revert);
  assert.ok(existsSync(f.wt.path));
});

// Reproduce 382739a's exact working/index/target triple and retained blob tree.
async function dirtyJournal(t: TestContext) {
  const f = fixture(t);
  const file = join(f.repo, 'lines');
  const base = Array.from({ length: 16 }, (_, i) => 'line ' + i + '\n').join('');
  const candidate = base.replace('line 0', 'worker');
  const user = base.replace('line 10', 'personal');
  const combined = candidate.replace('line 10', 'personal');
  writeFileSync(file, base);
  f.git(f.repo, 'add', 'lines');
  f.git(f.repo, 'commit', '-qm', 'base lines');
  const head = f.git(f.repo, 'rev-parse', 'HEAD');
  const row = await f.start('old', 'lines');
  f.finish(row.id);
  writeFileSync(file, candidate);
  f.git(f.repo, 'commit', '-qam', 'legacy integration');
  const commit = f.git(f.repo, 'rev-parse', 'HEAD');
  const save = (text: string) => {
    writeFileSync(file, text);
    return f.git(f.repo, 'hash-object', '-w', 'lines');
  };
  const before = save(user), after = save(combined);
  const retain = (result: string) => {
    const input = [before, result].map(oid => '100644 blob ' + oid + '\t' + oid + '\n').join('');
    const listing = join(f.stateDir, 'old-tree');
    writeFileSync(listing, input);
    const fd = openSync(listing, 'r');
    let tree: string;
    try { tree = execFileSync('git', ['mktree'], { cwd: f.repo, stdio: [fd, 'pipe', 'pipe'], timeout: 5000, encoding: 'utf8' }).trim(); }
    finally { closeSync(fd); }
    const ref = 'refs/octopus/checkout-backups/' + tree;
    f.git(f.repo, 'update-ref', ref, tree);
    return { tree, ref };
  };
  const { tree, ref } = retain(after);
  const { targetCheckout } = await import('../src/adapter/dsh/checkout-sync.ts');
  const entry = (blob: string) => ({ blob, mode: '100644' as const });
  const sync = { head, commit, ...await targetCheckout(f.repo, 'refs/heads/main'), files: [{
    path: 'lines', before: entry(before), after: entry(after), index: entry(f.git(f.repo, 'rev-parse', head + ':lines')),
    target: entry(f.git(f.repo, 'rev-parse', 'HEAD:lines')), result: 'merged' as const,
  }] };
  return { ...f, ...row, commit, sync, file, user, combined, ref, tree, retain };
}

for (const removed of [false, true]) test('legacy backup restoration requires explicit consent and unchanged target, source removed=' + removed, async t => {
  const f = await dirtyJournal(t);
  const { commit, sync, file, user, combined } = f;
  if (removed) f.git(f.repo, 'worktree', 'remove', '--force', f.wt.path);
  f.tools.tracker.updateWorktree(f.id, { ...f.wt, status: 'merged', mergedVia: 'agent', mergeCommit: commit,
    agentMerge: { status: 'merged', stage: 'complete', turn: 1, outcome: 'newly_merged', commit,
      cleanup: removed ? 'removed' : 'retained', checkoutSync: sync } });
  const host = f.build();
  const restore = () => f.request({ action: 'restore_backups', member: f.member, commit, targetRef: 'refs/heads/main' }, host);
  await host['recoverCheckouts']();
  assert.equal(readFileSync(file, 'utf8'), combined);
  f.mock.writable = false;
  assert.equal((await restore()).status, 403);
  f.mock.writable = true;
  writeFileSync(file, 'later edit');
  assert.equal((await restore()).error, 'checkout_conflict');
  assert.equal(readFileSync(file, 'utf8'), 'later edit');
  writeFileSync(file, combined);
  f.git(f.repo, 'update-ref', '-d', f.ref);
  assert.equal((await restore()).error, 'legacy_backup_unverified');
  assert.equal(readFileSync(file, 'utf8'), combined);
  f.git(f.repo, 'update-ref', f.ref, f.tree);
  assert.ok((await restore()).ok);
  assert.equal(readFileSync(file, 'utf8'), user);
  assert.equal(host.tracker.get(f.id)?.worktree?.agentMerge?.backupsRestored, true);
  assert.equal((await restore()).ok, false);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), commit);
  assert.equal(f.git(f.repo, 'diff', '--cached'), '');
});

test('legacy restoration reopens offline policy after the final target probe before replacing user files', async t => {
  const f = await dirtyJournal(t);
  const state = cold(f);
  const { commit, sync } = f;
  f.tools.tracker.updateWorktree(f.id, { ...f.wt, status: 'merged', mergedVia: 'agent', mergeCommit: commit,
    agentMerge: { status: 'merged', stage: 'complete', turn: 1, outcome: 'newly_merged', commit, checkoutSync: sync } });
  const bin = join(f.stateDir, 'restore-probe');
  mkdirSync(bin);
  const prior = process.env.PATH!;
  t.after(() => { process.env.PATH = prior; });
  writeFileSync(join(bin, 'git'), `#!/bin/sh
dir=\${PATH%%:*}
PATH=\${PATH#*:}
case " $* " in
  *" --show-toplevel --git-common-dir HEAD --symbolic-full-name HEAD "*)
    if test -f "$dir/checked"; then touch "$dir/revoked"; fi
    touch "$dir/checked";;
esac
exec git "$@"
`, { mode: 0o755 });
  const read = f.sessionData.open;
  f.sessionData.open = async (id, opts) => {
    if (existsSync(join(bin, 'revoked'))) state.mode = 'read-only';
    return read(id, opts);
  };
  process.env.PATH = bin + ':' + prior;
  const response = await f.request({ action: 'restore_backups', member: f.member, commit, targetRef: 'refs/heads/main' });
  assert.equal(response.status, 403);
  assert.equal(readFileSync(f.file, 'utf8'), f.combined);
  assert.equal(f.tools.tracker.get(f.id)?.worktree?.agentMerge?.backupsRestored, undefined);
});

test('legacy dirty sync requires the retained tree and a reproducible three-way result before writing', async t => {
  const f = await dirtyJournal(t);
  const { commit, sync, file, user, combined } = f;
  writeFileSync(file, user);
  f.git(f.repo, 'read-tree', sync.head);
  const index = f.git(f.repo, 'write-tree');
  const record = () => f.tools.tracker.updateWorktree(f.id, { ...f.wt,
    agentMerge: { status: 'processing', stage: 'syncing_checkout', turn: 1, outcome: 'newly_merged',
      plannedCommit: commit, checkoutSync: structuredClone(sync) } });
  const verify = async () => {
    record();
    await f.tools['recoverCheckouts']();
    return f.tools.tracker.get(f.id)!.worktree!.agentMerge!;
  };
  const row = sync.files[0]!;
  const real = row.after;
  row.after = row.target;
  f.retain(row.target.blob); // A matching retained tree alone cannot authorize arbitrary output.
  assert.equal((await verify()).recoveryError, 'legacy_backup_unverified');
  assert.equal(f.git(f.repo, 'write-tree'), index);
  assert.equal(readFileSync(file, 'utf8'), user);
  row.after = real;
  row.index = row.before; // 382739a also allowed the user's staged working bytes.
  f.git(f.repo, 'add', 'lines');
  const result = await verify();
  assert.equal(result.stage, 'complete', result.recoveryError);
  assert.equal(readFileSync(file, 'utf8'), combined);
  assert.equal(f.git(f.repo, 'diff', '--cached'), '');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), commit);
  assert.equal(result.backupsRestored, undefined);
});

test('shared setup symlink is excluded from publication and removal preserves the original dependency directory', async t => {
  const f = fixture(t);
  writeFileSync(join(f.repo, '.gitignore'), 'private\nnode_modules/\n');
  f.git(f.repo, 'commit', '-qam', 'ignore setup files');
  const shared = join(f.repo, 'node_modules');
  mkdirSync(shared);
  writeFileSync(join(shared, 'keep'), 'shared');
  const { id, member, wt } = await f.start();
  f.finish(id);
  assert.ok(wt.setup?.linked.includes('node_modules'));
  const result = await f.publish([member]);
  assert.equal(result.items[0].status, 'retained');
  const cleaned = await f.request({ action: 'cleanup', members: [member], batchId: result.batchId, commit: result.commit });
  assert.equal(cleaned.items[0].status, 'removed', JSON.stringify(cleaned));
  assert.equal(existsSync(wt.path), false);
  assert.equal(readFileSync(join(shared, 'keep'), 'utf8'), 'shared');
  assert.equal(f.git(f.repo, 'ls-tree', 'HEAD', 'node_modules'), '');
});

test('unpublished executable-bit changes and deletions in a synchronized baseline block cleanup', async t => {
  const f = fixture(t);
  const { chmodSync } = await import('node:fs');
  for (const path of ['mode', 'removed']) writeFileSync(join(f.repo, path), 'original\n');
  f.git(f.repo, 'add', 'mode', 'removed');
  f.git(f.repo, 'commit', '-qm', 'files');
  chmodSync(join(f.repo, 'mode'), 0o755);
  unlinkSync(join(f.repo, 'removed'));
  f.local.worktreeSyncUncommitted = true;
  const { id, member, wt } = await f.start();
  f.finish(id);
  f.git(f.repo, 'restore', 'mode', 'removed');
  const merged = await f.publish([member]);
  const res = await f.request({ action: 'cleanup', members: [member], batchId: merged.batchId, commit: merged.commit });
  assert.equal(res.items[0].reason, 'unpublished_baseline');
  assert.equal(existsSync(join(wt.path, 'removed')), false);
  assert.ok(existsSync(wt.path));
});

test('a retained coverage decision blocks safe and automatic cleanup, with and without a live tracker record', async t => {
  const f = await task(t);
  unlinkSync(join(f.wt.path, 'fixture.txt'));
  f.tools.tracker.updateWorktree(f.id, { ...f.wt, status: 'merged', acknowledgedWithoutProof: true, agentMerge: {
    turn: 1, status: 'merged', stage: 'complete', outcome: 'ai_covered', verified: false, cleanup: 'retained',
  } });
  const { createHash } = await import('node:crypto');
  const key = createHash('sha256').update(JSON.stringify([f.wt.path, f.wt.directoryIdentity])).digest('hex');
  mkdirSync(join(f.stateDir, 'ai-covered-worktrees', key), { recursive: true });
  assert.deepEqual((await f.tools.cleanupWorktreesAction({ mode: 'safe' })).cleaned, []);
  assert.deepEqual((await f.tools.cleanupWorktreesAction({ mode: 'selected', selections: [{ id: 'test', token: '0'.repeat(64) }] })).cleaned, []);
  f.tools.tracker.delete(f.id);
  await f.tools.runScheduledWorktreeMaintenance(Date.now() + 90 * 86400000);
  assert.ok(existsSync(f.wt.path));
});

for (const phase of ['index', 'files', 'refresh']) test('offline checkout-only revocation immediately before ' + phase, async t => {
  const f = await task(t);
  const checkout = join(f.stateDir, 'second-checkout');
  f.git(f.repo, 'worktree', 'add', '-qb', 'release', checkout);
  const state = cold(f);
  state.dir = dirname(f.repo);
  const file = join(checkout, 'fixture.txt');
  const index = f.git(checkout, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
  const original = readFileSync(index);
  const bin = join(f.stateDir, 'late-revocation');
  mkdirSync(bin);
  const prior = process.env.PATH!;
  t.after(() => { process.env.PATH = prior; });
  // Simulate revocation during the last asynchronous Git probe. The repository
  // and Git common directory remain permitted, the second checkout does not.
  writeFileSync(join(bin, 'git'), `#!/bin/sh
dir=\${PATH%%:*}
PATH=\${PATH#*:}
case " $* " in
  *" update-index -z --index-info "*) touch "$dir/prepared";;
  *" update-index --refresh "*) touch "$dir/refreshed";;
  *" rev-parse --path-format=absolute HEAD --symbolic-full-name HEAD --git-path index "*)
    if test -f "$dir/probed"; then touch "$dir/second"; fi
    if test -f "$dir/prepared"; then touch "$dir/probed"; fi;;
esac
exec git "$@"
`, { mode: 0o755 });
  process.env.PATH = bin + ':' + prior;
  const read = f.sessionData.open;
  f.sessionData.open = async (id, opts) => {
    if (phase === 'index' ? existsSync(join(bin, 'probed')) :
        phase === 'files' ? existsSync(join(bin, 'second')) : existsSync(file)) state.dir = f.repo;
    return read(id, opts);
  };
  const result = await f.publish(f.members, 'release');
  process.env.PATH = prior;
  assert.equal(result.error, 'publication_unconfirmed');
  assert.equal(f.git(f.repo, 'rev-parse', 'release'), result.plannedCommit);
  assert.equal(f.tools.tracker.get(f.id)?.worktree?.agentMerge?.recoveryError, 'target_write_denied');
  if (phase === 'index') assert.deepEqual(readFileSync(index), original);
  assert.equal(existsSync(file), phase === 'refresh');
  assert.ok(!existsSync(join(bin, 'refreshed')));
  state.dir = dirname(f.repo);
  f.sessionData.open = read;
  await f.tools['recoverCheckouts']();
  assert.equal(f.tools.tracker.get(f.id)?.worktree?.status, 'merged');
  assert.equal(f.git(checkout, 'rev-parse', 'HEAD'), result.plannedCommit);
  assert.equal(f.git(checkout, 'status', '--porcelain'), '');
  assert.equal(f.calls(), 0);
});

for (const via of ['agent', 'ui'] as const) test('legacy clean ' + via + ' squash preserves unpublished synchronized hunks', async t => {
  const f = fixture(t);
  const file = join(f.repo, 'lines');
  const base = Array.from({ length: 16 }, (_, i) => 'line ' + i + '\n').join('');
  const user = base.replace('line 10', 'personal');
  const worker = (text: string) => text.replace('line 0', 'worker');
  writeFileSync(file, base);
  f.git(f.repo, 'add', 'lines');
  f.git(f.repo, 'commit', '-qm', 'initial');
  f.local.worktreeSyncUncommitted = true;
  writeFileSync(file, user);
  const { id, wt } = await f.start('old', 'lines');
  assert.ok(wt.baselineCommit);
  writeFileSync(join(wt.path, 'lines'), worker(user));
  f.git(wt.path, 'commit', '-qam', 'worker');
  f.finish(id);
  writeFileSync(file, worker(base));
  f.git(f.repo, 'commit', '-qam', 'squashed worker only');
  const commit = f.git(f.repo, 'rev-parse', 'HEAD');
  f.tools.tracker.updateWorktree(id, { ...wt, status: 'merged', mergeCommit: commit, mergedVia: via,
    mergedSourceCommit: f.git(wt.path, 'rev-parse', 'HEAD'),
    ...(via === 'agent' && { agentMerge: { status: 'merged', turn: 1, stage: 'complete', verified: true, commit } }) });
  assert.equal(f.git(wt.path, 'status', '--porcelain'), '');
  const preview = await f.tools.inspectWorktrees();
  assert.equal(preview.items[0]?.detail, 'unpublished_baseline');
  assert.equal(preview.items[0]?.cleanupToken, undefined);
  assert.deepEqual((await f.tools.cleanupWorktreesAction({ mode: 'safe' })).cleaned, []);
  await f.tools.runScheduledWorktreeMaintenance(Date.now() + 365 * 86400000);
  assert.equal(readFileSync(join(wt.path, 'lines'), 'utf8'), worker(user));
});

for (const changed of [false, true]) test('legacy pre-revert lock wait never retries and releases only a proven original target, changed=' + changed, async t => {
  const f = await task(t);
  const { commit } = await f.publish(f.members);
  const sync = f.tools.tracker.get(f.id)!.worktree!.agentMerge!.checkoutSync!;
  const next = await f.start('later', 'next');
  f.finish(next.id);
  f.tools.tracker.updateWorktree(f.id, { ...f.wt, status: 'merged', mergedVia: 'agent', mergeCommit: commit,
    agentMerge: { status: 'merged', stage: 'syncing_checkout', turn: 1, outcome: 'newly_merged', verified: true,
      commit, plannedCommit: commit, checkoutSync: sync, retryWhenIdle: true, firstWaitAt: 1, reason: 'git_lock_busy',
      progress: [{ step: 'waiting', at: 1, reason: 'git_lock_busy' }] } });
  if (changed) f.git(f.repo, 'revert', '--no-edit', commit);
  const refs = f.git(f.repo, 'show-ref');
  const host = f.build();
  await host['recoverCheckouts']();
  const old = host.tracker.get(f.id)!.worktree!.agentMerge!;
  assert.equal(old.stage === 'complete', !changed);
  assert.equal(old.revertedBy, undefined);
  assert.equal(old.commit, commit);
  assert.equal(old.outcome, 'newly_merged');
  assert.equal(old.progress?.[0]?.step, 'waiting');
  if (!changed) assert.equal(old.retryWhenIdle, undefined);
  assert.equal((await f.preflight([next.member], 'main', host)).ok, !changed);
  assert.equal((await f.preflight(f.members, 'main', host)).ok, false);
  assert.equal(f.git(f.repo, 'show-ref'), refs);
  assert.equal(f.calls(), 0);
});

test('cold sessions include persisted environment resources via workspaceRegistry and reject stale or broken environment state', async t => {
  const f = await task(t);
  const state = cold(f);
  state.dir = f.stateDir;
  state.mode = 'workspace-write';

  const openBase = f.sessionData.open;
  let envState: unknown = { id: 'env-1' };
  let envMeta: { seq: number; registered: boolean; error: boolean } | undefined = { seq: 2, registered: true, error: false };
  f.sessionData.open = async (id, options) => {
    const data = await openBase(id, options);
    const { states, meta } = data.getStates();
    if (envState !== undefined) states.environment = envState;
    if (envMeta) meta.environment = { ...envMeta };
    return data;
  };
  const targets = () => f.request({ action: 'targets', members: f.members });

  // Without workspaceRegistry, persisted environment id cannot authorize the foreign repo root.
  assert.equal((await targets()).status, 403);

  // With workspaceRegistry resolving env-1 -> directory resource pointing at f.repo, cold targets succeed.
  f.mock.environments.set('env-1', { resources: [{ kind: 'directory', path: f.repo }] });
  assert.equal((await targets()).ok, true);

  // Stale, unregistered, or errored environment projection must be ignored (returns 403).
  for (const bad of [
    { seq: 1, registered: true, error: false },
    { seq: 2, registered: false, error: false },
    { seq: 2, registered: true, error: true },
  ]) {
    envMeta = bad;
    assert.equal((await targets()).status, 403, JSON.stringify(bad));
  }
  // When environment projection is absent/null, primary workingDirectory still authorizes normally.
  envState = null;
  envMeta = { seq: 2, registered: true, error: false };
  state.dir = f.repo;
  assert.equal((await targets()).ok, true);
});

for (const response of ['Please clarify', '']) test('pending question blocks single and batch merge with ' + response.length + ' response chars', async t => {
  const f = fixture(t);
  const a = await f.start('asking');
  const b = await f.start('ready', 'next.txt');
  f.finish(b.id);
  f.tools.tracker.finish(a.id, { phase: 'completed', response,
    pendingQuestion: { source: 'ask_coordinator', question: 'Keep compatibility?', askedAt: Date.now() } });
  f.tools.stopMaintenanceTimers();
  for (const members of [[a.member], [b.member, a.member]]) {
    assert.equal((await f.preflight(members)).ok, false);
    assert.equal((await f.request({ action: 'targets', members })).ok, false);
  }
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
  assert.ok(existsSync(a.wt.path));
});
