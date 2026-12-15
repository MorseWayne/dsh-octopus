import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { createLocalAgentWorktree } from '../src/adapter/dsh/local-agent-worktree.ts';
import type { SmartMergeItem } from '../src/core/local-agent-runs.ts';
import { fixture, originalLines, taskLines, userEdit } from './fixtures/agent-merge.ts';

test('review still rejects a repository-local filter even with system and global Git config isolated', async t => {
  const f = fixture(t);
  const { id } = await f.start();
  f.finish(id);
  await f.batch();
  f.git(f.repo, 'config', '--local', 'filter.fixture.clean', 'false');
  await assert.rejects(f.inspect(id), /resolution_requires_builtin_git/);
});

test('stale and partially staged worktrees cannot start candidate checks or overwrite the current review', async t => {
  let checks = 0;
  const f = fixture(t, undefined, async () => { checks++; return { status: 'passed', output: '' }; });
  writeFileSync(join(f.repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  f.git(f.repo, 'add', '.');
  f.git(f.repo, 'commit', '-qm', 'check');
  const head = f.git(f.repo, 'rev-parse', 'HEAD');
  const { id, wt } = await f.start();
  f.finish(id);
  await f.batch();
  const pin = await f.inspect(id);
  const receipt = structuredClone(f.tools.tracker.get(id)!.worktree!.agentMerge);
  const integrate = () => f.tools.reviewWorktrees(f.owner as never, 'integrate', [pin]);
  writeFileSync(join(wt.path, 'fixture.txt'), 'changed after inspection');
  const staleBlob = f.git(wt.path, 'hash-object', 'fixture.txt');
  const objects = () => f.git(f.repo, 'cat-file', '-e', staleBlob);
  assert.throws(objects);
  await assert.rejects(integrate(), /snapshot_changed/);
  assert.throws(objects, 'a rejected snapshot must leave no blob in the real object database');
  f.git(wt.path, 'add', 'fixture.txt');
  writeFileSync(join(wt.path, 'fixture.txt'), 'fixture text\n');
  await assert.rejects(integrate(), /partial_staging/);
  assert.equal(checks, 0);
  assert.deepEqual(f.tools.tracker.get(id)!.worktree!.agentMerge, receipt);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), head);
});

test('candidate cannot remove or rewrite required npm checks and hooks from the pinned main commit', async t => {
  let checks = 0;
  const f = fixture(t, undefined, async () => { checks++; return { status: 'passed', output: '' }; });
  const scripts = { test: 'node --test', pretest: 'node setup.cjs' };
  writeFileSync(join(f.repo, 'package.json'), JSON.stringify({ scripts }));
  f.git(f.repo, 'add', '.');
  f.git(f.repo, 'commit', '-qm', 'required check');
  const head = f.git(f.repo, 'rev-parse', 'main');
  for (const [i, candidate] of [undefined, {}, { ...scripts, test: 'true' }, { test: scripts.test }].entries()) {
    const { id, wt } = await f.start('guard-' + i);
    const path = join(wt.path, 'package.json');
    if (candidate === undefined) unlinkSync(path);
    else writeFileSync(path, JSON.stringify({ scripts: candidate }));
    f.finish(id);
    const { result } = await f.post(id);
    assert.equal(result.stage, 'awaiting_decision');
    assert.equal(result.reason, 'check_definition_changed');
    assert.equal(result.progress.at(-1).checks[0].status, 'unverified');
    assert.equal(f.git(f.repo, 'rev-parse', 'main'), head);
    assert.ok(existsSync(wt.path));
  }
  assert.equal(checks, 0);
});

test('a failed project check leaves no candidate-only objects, branch changes or detached checkout', async t => {
  const f = fixture(t, undefined, async () => ({ status: 'timeout', output: '' }));
  const { id, wt } = await f.start();
  writeFileSync(join(wt.path, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  const blob = f.git(wt.path, 'hash-object', 'package.json');
  const before = f.git(f.repo, 'worktree', 'list', '--porcelain');
  f.finish(id);
  assert.equal((await f.post(id)).result.reason, 'final_checks_failed');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
  assert.equal(f.git(f.repo, 'worktree', 'list', '--porcelain'), before);
  assert.throws(() => f.git(f.repo, 'cat-file', '-e', blob));
});

test('batched index reads protect a staged ancestor even when it has disappeared from disk', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  mkdirSync(join(wt.path, 'src', 'nested'), { recursive: true });
  writeFileSync(join(wt.path, 'src', 'nested', 'one'), 'new');
  writeFileSync(join(f.repo, 'src'), 'mine');
  f.git(f.repo, 'add', 'src');
  unlinkSync(join(f.repo, 'src'));
  f.finish(id);
  await f.batch();
  const pin = await f.inspect(id);
  await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'integrate', [pin]), /checkout_conflict/);
  assert.equal(f.git(f.repo, 'show', ':src'), 'mine');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
});

test('a fully staged selection includes force-added ignored files and preserves unrelated staging in the same directory', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  mkdirSync(join(wt.path, 'src'));
  writeFileSync(join(wt.path, 'private'), 'selected');
  writeFileSync(join(wt.path, 'src', '[one]'), 'one');
  f.git(wt.path, 'add', '-f', '.');
  mkdirSync(join(f.repo, 'src'));
  writeFileSync(join(f.repo, 'src', 'mine'), 'unrelated');
  f.git(f.repo, 'add', 'src/mine');
  f.finish(id);
  assert.equal((await f.post(id)).result.status, 'merged');
  assert.equal(f.git(f.repo, 'show', 'main:private'), 'selected');
  assert.equal(f.git(f.repo, 'show', 'main:src/[one]'), 'one');
  assert.equal(f.git(f.repo, 'diff', '--cached', '--name-only'), 'src/mine');
});

test('selected siblings form one checked candidate and one main commit; dirty checkout and large patch survive', async t => {
  let checked = 0;
  const f = fixture(t, undefined, async (path, _args, script) => {
    checked++;
    assert.equal(script, 'test');
    assert.notEqual(path, f.repo);
    assert.ok(readFileSync(join(path, 'large')).length > 96_000);
    assert.equal(readFileSync(join(path, 'second'), 'utf8'), 'fixture text\n');
    assert.ok(!existsSync(join(path, 'mine')));
    const command = spawnSync('npm', ['run', script], { cwd: path, encoding: 'utf8',
      env: { ...process.env, npm_config_cache: join(f.stateDir, 'npm-cache') } });
    assert.equal(command.status, 0, command.stderr);
    return { status: 'passed', output: command.stdout };
  });
  writeFileSync(join(f.repo, 'package.json'), JSON.stringify({ scripts: { test: `node -e "const fs=require('node:fs'); fs.accessSync('large'); fs.accessSync('second')"` } }));
  f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'manifest');
  const base = f.git(f.repo, 'rev-parse', 'main');
  const a = await f.start('first', 'large'), b = await f.start('second', 'second');
  writeFileSync(join(a.wt.path, 'large'), 'changed line\n'.repeat(10_000));
  writeFileSync(join(f.repo, 'mine'), 'index'); f.git(f.repo, 'add', 'mine');
  writeFileSync(join(f.repo, 'mine'), 'working');
  writeFileSync(join(f.repo, 'untracked'), 'untracked');
  f.finish(a.id); f.finish(b.id);
  await f.batch();
  const members = await Promise.all([f.inspect(a.id), f.inspect(b.id)]);
  const results = await Promise.allSettled([1, 2].map(() => f.tools.reviewWorktrees(f.owner as never, 'integrate', members)));
  assert.deepEqual(results.map(r => r.status).sort(), ['fulfilled', 'rejected'],
    results.flatMap(r => r.status === 'rejected' ? [String(r.reason)] : []).join('\n'));
  assert.equal(checked, 1);
  assert.equal(f.git(f.repo, 'rev-list', '--count', base + '..main'), '1');
  assert.equal(f.git(f.repo, 'show', ':mine'), 'index');
  assert.equal(readFileSync(join(f.repo, 'mine'), 'utf8'), 'working');
  assert.equal(readFileSync(join(f.repo, 'untracked'), 'utf8'), 'untracked');
  for (const { id } of [a, b]) assert.equal(f.tools.tracker.get(id)?.worktree?.mergeCommit, f.git(f.repo, 'rev-parse', 'main'));
  assert.equal(f.calls(), 0);
});

for (const mutation of ['source', 'target', 'local_edit', 'permission', 'closed', 'replaced', 'hooks', 'regression', 'unverified'] as const)
test('publication checks the reviewed selection at the write boundary: ' + mutation, async t => {
  let change = () => {};
  const f = fixture(t, undefined, async path => {
    if (existsSync(join(path, 'fixture.txt'))) {
      change();
      if (mutation === 'regression') return { status: 'failed', output: 'failure' };
      if (mutation === 'unverified') return { status: 'timeout', output: '' };
    }
    return { status: 'passed', output: '' };
  });
  writeFileSync(join(f.repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'manifest');
  let expected = f.git(f.repo, 'rev-parse', 'main');
  const { id, wt } = await f.start();
  const pending = f.git(wt.path, 'hash-object', 'fixture.txt');
  change = () => {
    if (mutation === 'local_edit') writeFileSync(join(f.repo, 'fixture.txt'), 'user edit');
    if (mutation === 'hooks') {
      const hooks = join(f.repo, '.git', 'late-hooks');
      mkdirSync(hooks);
      writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      f.git(f.repo, 'config', 'core.hooksPath', hooks);
    }
    if (mutation === 'source') writeFileSync(join(wt.path, 'fixture.txt'), 'later');
    if (mutation === 'permission') f.mock.writable = false;
    if (mutation === 'closed') f.mock.ownerOpen = false;
    if (mutation === 'replaced') { renameSync(wt.path, wt.path + '.saved'); mkdirSync(wt.path); }
    if (mutation === 'target') { f.git(f.repo, 'commit', '--allow-empty', '-qm', 'moved'); expected = f.git(f.repo, 'rev-parse', 'main'); }
  };
  f.finish(id);
  await f.batch();
  const pin = await f.inspect(id);
  const action = f.tools.reviewWorktrees(f.owner as never, 'integrate', [pin]);
  if (mutation === 'regression' || mutation === 'unverified') assert.equal((await action as { ok: boolean }).ok, false);
  else if (mutation === 'hooks') await assert.rejects(action, /repository_checks_required/);
  else if (mutation === 'local_edit') {
    await assert.rejects(action, /checkout_conflict: fixture.txt/);
    assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8'), 'user edit');
  }
  else await assert.rejects(action);
  assert.throws(() => f.git(f.repo, 'cat-file', '-e', pending), 'rejected candidate must stay private');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), expected);
  assert.ok(existsSync(wt.path));
  assert.equal(f.calls(), 0);
});

test('foreign or stale selections cannot be used for dispositions; retention requires a reason', async t => {
  const f = fixture(t);
  const foreign = await f.start('foreign', 'foreign', 'other');
  f.finish(foreign.id);
  await f.tools.routeActions().smartMerge!('other');
  for (const action of ['inspect', 'integrate', 'retain', 'covered', 'repair'])
    await assert.rejects(f.tools.reviewWorktrees(f.owner as never, action, [{ runId: foreign.id, turn: 1 }], 'reason'), /decision_stale/);
  const mine = await f.start();
  f.finish(mine.id);
  await f.batch();
  const selection = [{ runId: mine.id, turn: 1 }];
  await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'retain', selection), /specific_reason_required/);
  await f.tools.reviewWorktrees(f.owner as never, 'retain', selection, 'The requested interface is ambiguous');
  assert.equal((await f.batch()).items.length, 0);
  assert.equal(f.build().tracker.get(mine.id)?.worktree?.agentMerge?.reason, 'The requested interface is ambiguous');
  assert.ok(existsSync(mine.wt.path));
  assert.equal(f.calls(), 0);
});

function repairReturned(tools: LocalAgentTools, id: string, turn: number) {
  return new Promise<void>(resolve => {
    const off = tools.tracker.subscribe(change => {
      const receipt = tools.tracker.get(id, false)?.worktree?.agentMerge;
      if (change.runId === id && receipt?.turn === turn && receipt.stage !== 'resolving') {
        off();
        resolve();
      }
    });
  });
}

test('only an explicit finding can resume the original thread within its repair budget', async t => {
  let attempts = 0, id = '', path = '';
  const f = fixture(t, async req => {
    attempts++;
    assert.equal(req.resumeThreadId, 'original-thread');
    assert.equal(req.requireOriginalThread, true);
    assert.equal(req.fallbackHistoryContext, undefined);
    assert.match(req.prompt, /add the missing fixture assertion/);
    assert.match(req.prompt, /release\/repairs/);
    assert.equal(req.cwd, path);
    writeFileSync(join(req.cwd, 'repair'), String(attempts));
    return { durationMs: 1, response: '```task-report\n' + JSON.stringify({ runId: id, turn: attempts + 1, outcome: 'completed',
      summary: 'Added assertion', evidence: ['Updated fixture'], changedFiles: ['repair'], gaps: [] }) + '\n```' };
  });
  f.local.writePolicy = 'worktree';
  f.git(f.repo, 'branch', 'release/repairs');
  f.git(f.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release/repairs');
  const a = await f.start();
  id = a.id; path = a.wt.path;
  f.tools.tracker.finish(id, { phase: 'completed', threadId: 'original-thread', response: 'Ready' });
  await f.batch();
  for (let i = 0; i < 2; i++) {
    const pin = await f.inspect(id);
    await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'repair', [pin], ' '), /specific_reason_required/);
    const returned = repairReturned(f.tools, id, pin.turn + 1);
    assert.deepEqual(await f.tools.reviewWorktrees(f.owner as never, 'repair', [pin], 'add the missing fixture assertion'),
      { runId: id, turn: pin.turn + 1, round: i + 1, handedBack: true });
    await returned;
    assert.equal(attempts, i + 1);
    assert.equal(f.tools.tracker.get(id)?.background, false, 'repair does not inherit background notification mode');
    assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge?.repairRounds, attempts);
    assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge?.targetBranch, 'release/repairs');
    await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'repair', [pin], 'repeat'), /decision_stale/);
  }
  const restored = f.build();
  const last = await f.inspect(id, restored);
  await assert.rejects(restored.reviewWorktrees(f.owner as never, 'repair', [last], 'one more'), /repair_unavailable/);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
  assert.equal(f.calls(), 0);
});

test('repair rechecks the reviewed snapshot, executor and parent before spending a round', async t => {
  let attempts = 0;
  const f = fixture(t, async () => {
    attempts++;
    return { response: 'unexpected', durationMs: 1 };
  });
  f.local.writePolicy = 'worktree';
  const { id, wt } = await f.start();
  f.tools.tracker.finish(id, { phase: 'completed', threadId: 'original-thread', response: 'Ready' });
  await f.batch();
  const pin = await f.inspect(id);
  const repair = () => f.tools.reviewWorktrees(f.owner as never, 'repair', [pin], 'Add fixture assertion');
  f.local.agents.codex.enabled = false;
  await assert.rejects(repair(), /does not allow/);
  f.local.agents.codex.enabled = true;
  const probe = f.tools.discovery.probeAll.bind(f.tools.discovery);
  let change = () => { f.mock.writable = false; };
  t.mock.method(f.tools.discovery, 'probeAll', async (...args) => {
    const result = await probe(...args);
    change();
    return result;
  });
  await assert.rejects(repair(), /parent write policy/);
  f.mock.writable = true;
  change = () => { writeFileSync(join(wt.path, 'changed-after-inspect'), 'unreviewed'); };
  await assert.rejects(repair(), /snapshot_changed/);
  const after = f.tools.tracker.get(id)!;
  assert.equal(after.turns, 1);
  assert.equal(after.threadId, 'original-thread');
  assert.equal(after.worktree?.agentMerge?.repairRounds, 0);
  assert.equal(attempts, 0);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
});

test('a conflict in a selected group keeps both worktrees and the original ref until the root selects a compatible subset', async t => {
  const f = fixture(t);
  const a = await f.start('a'), b = await f.start('b');
  writeFileSync(join(b.wt.path, 'fixture.txt'), 'competing implementation\n');
  f.finish(a.id); f.finish(b.id);
  await f.batch();
  const members = await Promise.all([f.inspect(a.id), f.inspect(b.id)]);
  await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'integrate', members), /conflict/i);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
  for (const { wt } of [a, b]) assert.ok(existsSync(wt.path));
  await f.tools.reviewWorktrees(f.owner as never, 'integrate', [members[0]!]);
  await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'covered', [members[1]!], 'Main now covers the request'), /snapshot_changed/);
  await f.tools.reviewWorktrees(f.owner as never, 'covered', [await f.inspect(b.id)], 'Main implements the same behavior via the first worktree');
  assert.equal(f.tools.tracker.get(b.id)?.worktree?.agentMerge?.verified, false);
  assert.equal(f.git(f.repo, 'rev-list', '--count', f.base + '..main'), '1');
  assert.equal(f.calls(), 0);
});

test('a crash after publication retains Git proof, single-commit undo and cleanup policy', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  f.finish(id);
  const { result } = await f.post(id);
  assert.ok(result.decisionToken);
  f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: { ...result, status: 'processing', stage: 'syncing_checkout' } });
  f.tools.stopMaintenanceTimers();
  const restored = f.build();
  f.local.worktreeCleanupAfterMerge = true;
  await restored.runScheduledWorktreeMaintenance();
  const recovered = restored.tracker.get(id)!.worktree!.agentMerge!;
  assert.equal(recovered.reason, 'recovered_commit');
  assert.equal(recovered.commit, result.commit);
  assert.equal(recovered.cleanup, 'removed', recovered.cleanupReason);
  assert.ok((await f.decide({ runId: id, ...recovered }, 'revert', {}, restored)).ok);
  assert.equal(f.git(f.repo, 'diff', f.base, 'main'), '');
  assert.equal(f.calls(), 0);
});

test('all current turns are admitted once, including a legacy interrupted review, without reopening deferrals', async t => {
  const f = fixture(t);
  const ids = [];
  for (let i = 0; i < 13; i++) {
    const { id, wt } = await f.start('item-' + i);
    f.finish(id);
    if (i === 0) f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: { status: 'needs_attention', turn: 1,
      reason: 'review_interrupted', stage: 'awaiting_decision' } });
    ids.push(id);
  }
  assert.deepEqual(new Set((await f.batch()).items.map((i: SmartMergeItem) => i.runId)), new Set(ids));
  const first = ids[0]!;
  await f.tools.reviewWorktrees(f.owner as never, 'retain', [{ runId: first, turn: 1 }], 'Ambiguous original request');
  assert.equal((await f.batch()).items.length, 12);
  f.tools.tracker.prepareResume(first, 'Clarified request');
  f.finish(first);
  assert.equal((await f.batch()).items.length, 13);
  const restored = f.build();
  assert.equal(restored.tracker.turnResult(first, 1)?.agentMerge?.outcome, 'skipped');
  assert.equal(restored.tracker.turnResult(first, 2)?.agentMerge?.reason, 'waiting_for_root');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
});

test('linked source checkouts can contribute to one repository candidate; independent repositories cannot', async t => {
  const f = fixture(t);
  const a = await f.start('first', 'first');
  const linked = join(f.stateDir, 'linked-source');
  f.git(f.repo, 'worktree', 'add', '-b', 'source', linked);
  f.mock.additionalWritableRoots.push(linked);
  const other = fixture(t);
  const members = [a];
  for (const [root, name] of [[linked, 'linked'], [other.repo, 'unrelated']] as const) {
    const wt = await createLocalAgentWorktree(root, name, { worktreeBaseDir: join(f.stateDir, 'worktrees') });
    writeFileSync(join(wt.path, name), name);
    const id = f.tools.tracker.start({ sessionId: 'owner', agent: 'codex', category: 'deep',
      readOnly: false, background: true, description: name, worktree: wt });
    members.push({ id, wt });
  }
  for (const { id } of members) f.finish(id);
  await f.batch();
  const pins = await Promise.all(members.map(m => f.inspect(m.id)));
  await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'integrate', pins), /different_repositories/);
  await f.tools.reviewWorktrees(f.owner as never, 'integrate', pins.slice(0, 2));
  assert.equal(f.git(f.repo, 'rev-list', '--count', f.base + '..main'), '1');
  assert.equal(f.git(f.repo, 'show', 'main:linked'), 'linked');
  assert.equal(other.git(other.repo, 'rev-parse', 'main'), other.base);
});

test('automatic admission recovers with the committed turn body when the index still shows a live turn', async t => {
  const f = fixture(t);
  f.local.worktreeAutoAgentMerge = true;
  const { id } = await f.start();
  f.mock.ownerOpen = false;
  f.tools.tracker.updateMeta(id, { evidence: { changedFiles: ['fixture.txt'] } });
  f.tools.tracker.assertRunPersisted(id);
  const manifest = join(f.stateDir, 'local-agent-runs.json');
  const shard = () => join(manifest + '.runs', JSON.parse(readFileSync(manifest, 'utf8')).runs.find((r: { runId: string }) => r.runId === id).file);
  const liveShard = readFileSync(shard());
  f.finish(id);
  await Promise.resolve(); // The first Host attempted delivery while the owner was unloaded.
  assert.deepEqual(f.notices, []);
  const batchId = f.tools.tracker.get(id)?.worktree?.agentMerge?.batchId;
  assert.ok(batchId);
  writeFileSync(shard(), liveShard);
  f.local.worktreeAutoAgentMerge = false;
  const restored = f.build();
  assert.equal(restored.tracker.get(id)?.phase, 'completed');
  assert.equal(restored.tracker.turnResult(id, 1)?.agentMerge?.batchId, batchId);
  assert.equal(restored.tracker.get(id)?.worktree?.agentMerge?.batchId, batchId);
  f.mock.ownerOpen = true;
  await restored.runScheduledWorktreeMaintenance();
  assert.equal(f.notices.length, 0, 'the restored automatic grant is suspended while disabled');
  f.local.worktreeAutoAgentMerge = true;
  await restored.runScheduledWorktreeMaintenance();
  await restored.runScheduledWorktreeMaintenance();
  assert.equal(f.notices.length, 1);
  assert.equal((await restored.routeActions().smartMerge!('owner')).items[0]?.batchId, batchId);
});

test('persisted legacy resolve tokens cannot start a background reviewer or resolver', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  f.finish(id);
  const legacy = { turn: 1, batchId: 'old', decisionToken: 'token', stage: 'awaiting_decision', outcome: 'conflict', status: 'needs_attention' } as const;
  f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: legacy });
  assert.equal((await f.decide({ runId: id, ...legacy }, 'resolve')).status, 409);
  assert.equal((await f.batch()).items[0]?.reason, 'waiting_for_root');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
  assert.equal(f.calls(), 0);
});

test('root-reviewed disjoint lines in a file changed on main compose cleanly', async t => {
  const f = fixture(t);
  writeFileSync(join(f.repo, 'tracked'), originalLines);
  f.git(f.repo, 'add', 'tracked'); f.git(f.repo, 'commit', '-qm', 'lines');
  const a = await f.start();
  writeFileSync(join(a.wt.path, 'tracked'), taskLines);
  writeFileSync(join(f.repo, 'tracked'), userEdit(originalLines));
  f.git(f.repo, 'commit', '-qam', 'outside edit');
  f.finish(a.id);
  const { result } = await f.post(a.id);
  assert.equal(result.status, 'merged');
  assert.equal(f.git(f.repo, 'show', 'main:tracked'), userEdit(taskLines).trim());
});

test('root integrates disjoint lines, an adopted file and a new file with its sibling in one check', async t => {
  let checks = 0;
  const lines = Array.from({ length: 40 }, (_, i) => String(i + 1) + '\n').join('');
  const worker = lines.replace(/^3$/m, 'worker'), outside = lines.replace(/^40$/m, 'outside');
  const expected = worker.replace(/^40$/m, 'outside');
  const f = fixture(t, undefined, async path => {
    checks++;
    assert.equal(readFileSync(join(path, 'lines'), 'utf8'), expected);
    for (const name of ['adopted', 'new', 'sibling']) assert.ok(existsSync(join(path, name)));
    return { status: 'passed', output: 'combined tree verified' };
  });
  writeFileSync(join(f.repo, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  writeFileSync(join(f.repo, 'lines'), lines);
  f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'baseline');
  const a = await f.start('mixed', 'new'), b = await f.start('sibling', 'sibling');
  writeFileSync(join(a.wt.path, 'lines'), worker);
  writeFileSync(join(a.wt.path, 'adopted'), 'already present');
  writeFileSync(join(f.repo, 'lines'), outside);
  writeFileSync(join(f.repo, 'adopted'), 'already present');
  f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'adopt and independently edit');
  const target = f.git(f.repo, 'rev-parse', 'main');
  f.finish(a.id); f.finish(b.id);
  await f.batch();
  await f.tools.reviewWorktrees(f.owner as never, 'integrate', await Promise.all([f.inspect(a.id), f.inspect(b.id)]));
  assert.equal(checks, 1);
  assert.equal(f.git(f.repo, 'rev-list', '--count', target + '..main'), '1');
  assert.equal(readFileSync(join(f.repo, 'lines'), 'utf8'), expected);
});

for (const outcome of ['failed', 'cancelled', 'closed'] as const) test('repair returns immediately and releases its sibling before ' + outcome, { timeout: 8000 }, async t => {
  const running = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const f = fixture(t, async () => {
    running.resolve();
    await release.promise;
    throw new Error('Missing fixture assertion');
  });
  const a = await f.start(), b = await f.start('sibling', 'sibling');
  f.local.writePolicy = 'worktree';
  f.tools.tracker.finish(a.id, { phase: 'completed', threadId: 'original', response: 'Ready' });
  f.finish(b.id);
  await f.batch();
  const pin = await f.inspect(a.id);
  const returned = repairReturned(f.tools, a.id, 2);
  try {
    const handoff = await f.tools.reviewWorktrees(f.owner as never, 'repair', [pin], 'Add assertion on line 3');
    await running.promise;
    assert.deepEqual(handoff, { runId: a.id, turn: 2, handedBack: true, round: 1 });
    assert.equal(f.tools.tracker.get(a.id)?.worktree?.agentMerge?.stage, 'resolving');
    await f.tools.reviewWorktrees(f.owner as never, 'integrate', [await f.inspect(b.id)]);
    await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'repair', [pin], 'duplicate'), /decision_stale/);
    if (outcome === 'cancelled') f.tools.tracker.cancel(a.id, 'stop repair', 2);
    if (outcome === 'closed') {
      // Read a copy of the durable state as a restarted Host before this runner can settle.
      const saved = join(f.stateDir, 'local-agent-runs.json'), copy = join(f.stateDir, 'restart.json');
      cpSync(saved, copy);
      cpSync(saved + '.runs', copy + '.runs', { recursive: true });
      const restarted = new LocalAgentRunTracker({ storagePath: copy }).get(a.id)!;
      assert.equal(restarted.worktree?.agentMerge?.reason, 'repair_interrupted');
      assert.equal(restarted.phase, 'killed');
      f.mock.ownerOpen = false;
      f.tools.forget(f.owner as never);
    }
  } finally { release.resolve(); }
  await returned;
  const persisted = f.build().tracker.get(a.id)!;
  assert.equal(persisted.worktree?.agentMerge?.reason, outcome === 'failed' ? 'repair_failed' : 'repair_cancelled');
  assert.match(persisted.worktree!.agentMerge!.progress!.at(-1)!.detail!, /assertion|stop repair|disposed/i);
  f.mock.ownerOpen = true;
  assert.equal((await f.inspect(a.id)).turn, 2);
  assert.ok(existsSync(join(f.repo, 'sibling')));
});

test('turning auto merge off during final checks revokes publication until a manual click takes over', async t => {
  const f = fixture(t, undefined, async () => {
    f.local.worktreeAutoAgentMerge = false;
    return { status: 'passed', output: '' };
  });
  f.local.worktreeAutoAgentMerge = true;
  const a = await f.start();
  writeFileSync(join(a.wt.path, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  f.tools.tracker.updateMeta(a.id, { evidence: { changedFiles: ['fixture.txt', 'package.json'] } });
  f.finish(a.id);
  const pin = await f.inspect(a.id);
  await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'integrate', [pin]), /auto_merge_disabled/);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
  await f.batch();
  assert.equal(f.tools.tracker.get(a.id)?.worktree?.agentMerge?.automatic, false);
  await f.tools.reviewWorktrees(f.owner as never, 'integrate', [await f.inspect(a.id)]);
  assert.ok(existsSync(join(f.repo, 'fixture.txt')));
});

test('combined preflight authorizes the linked target first and stops before scripts on disk or index overlap', async t => {
  let scripts = 0;
  const f = fixture(t, undefined, async () => { scripts++; return { status: 'passed', output: '' }; });
  const target = join(f.stateDir, 'linked-main');
  f.git(f.repo, 'switch', '-qc', 'topic');
  f.git(f.repo, 'worktree', 'add', target, 'main');
  const a = await f.start('one', 'one'), b = await f.start('two', 'two');
  writeFileSync(join(a.wt.path, 'package.json'), JSON.stringify({ scripts: { typecheck: 'x', build: 'x', test: 'x' } }));
  f.finish(a.id); f.finish(b.id);
  await f.batch();
  const members = await Promise.all([f.inspect(a.id), f.inspect(b.id)]);
  const integrate = () => f.tools.reviewWorktrees(f.owner as never, 'integrate', members);
  const file = join(target, 'two');
  writeFileSync(file, 'mine');
  await assert.rejects(integrate(), /target_write_denied/);
  f.mock.additionalWritableRoots.push(target);
  await assert.rejects(integrate(), /checkout_conflict: two/);
  assert.equal(readFileSync(file, 'utf8'), 'mine');
  f.git(target, 'add', 'two');
  unlinkSync(file);
  await assert.rejects(integrate(), /checkout_conflict: two/);
  assert.equal(scripts, 0);
  assert.equal(f.git(target, 'show', ':two'), 'mine');
  assert.equal(f.git(target, 'rev-parse', 'HEAD'), f.base);
  assert.equal(existsSync(file), false);
  assert.equal(existsSync(join(target, 'one')), false);
  assert.throws(() => f.git(target, 'cat-file', '-e', f.git(a.wt.path, 'hash-object', 'one')));
  for (const { id } of [a, b]) {
    const receipt = f.tools.tracker.get(id)!.worktree!.agentMerge!;
    assert.equal(receipt.attempt?.phase, 'preflight');
    assert.equal(receipt.stage, 'awaiting_decision');
    assert.equal(receipt.checkoutSync, undefined);
  }
  f.git(target, 'restore', '--staged', 'two');
  writeFileSync(join(target, 'other'), 'keep');
  writeFileSync(join(f.repo, 'two'), 'different branch');
  await integrate();
  assert.equal(scripts, 3);
  assert.equal(readFileSync(join(target, 'other'), 'utf8'), 'keep');
  assert.equal(readFileSync(join(f.repo, 'two'), 'utf8'), 'different branch');
});

test('preflight verifies literal conflict paths and withholds ambiguous comma-separated names', async t => {
  const f = fixture(t, undefined, async () => assert.fail('preflight must block scripts'));
  const name = 'one, two.txt';
  const { id, wt } = await f.start('commas', name);
  writeFileSync(join(wt.path, 'package.json'), JSON.stringify({ scripts: { test: 'x' } }));
  writeFileSync(join(f.repo, name), 'local');
  f.finish(id);
  assert.deepEqual((await f.post(id)).result.paths, [name]);
  writeFileSync(join(wt.path, 'z.txt'), 'worker');
  writeFileSync(join(f.repo, 'z.txt'), 'local');
  assert.deepEqual((await f.post(id)).result.paths, [name, 'z.txt']);
  for (const file of ['one', 'two.txt']) writeFileSync(join(wt.path, file), 'worker');
  const blocked = (await f.post(id)).result;
  assert.equal(blocked.paths, undefined);
  assert.equal(blocked.reason, 'checkout_conflict');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
  assert.equal(readFileSync(join(f.repo, name), 'utf8'), 'local');
});
