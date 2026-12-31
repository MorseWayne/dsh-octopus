import assert from 'node:assert/strict';
import { ChildProcess } from 'node:child_process';
import fs, { closeSync, openSync, writeSync, chmodSync, readdirSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { Context } from '@deepseek-ai/cordis';
import { buildSessionHeader, checkSessionLog, SessionId } from '@deepseek-ai/dsh-session';
import { ArraySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data';
import SessionStore from '@deepseek-ai/dsh-session-store';
import SessionProjection from '@deepseek-ai/dsh-session-projection';
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy';
import { test, type TestContext } from 'node:test';
import { sessionsRoute } from '../src/adapter/dsh/agent-sessions.ts';
import type { ForceDeleteItem, SessionResult } from '../src/core/agent-sessions.ts';
import { fixture } from './fixtures/agent-merge.ts';
import { runDetailPath } from './run-store-fixture.ts';

type Setup = ReturnType<typeof fixture>;
type Tools = Setup['tools'];
const target = (runId: string, turn = 1) => ({ runId, turn });
function post(tools: Tools, body: object) {
  const route = sessionsRoute(tools.routeActions().sessions!);
  const origin = 'http://localhost';
  return route.fetch(new Request(origin + route.path, { method: 'POST', headers: {
    'content-type': 'application/json', origin,
  }, body: JSON.stringify(body) }));
}

async function request(tools: Tools, mode: 'keep' | 'discard', targets: object[], confirm = false) {
  const res = await post(tools, { action: confirm ? 'confirmForceDelete' : 'previewForceDelete', mode, targets });
  assert.equal(res.status, 200);
  const result = await res.json() as SessionResult;
  assert.ok(result.forceItems);
  assert.equal(result.nativeCleanup, undefined);
  assert.equal(result.batch, undefined);
  return result.forceItems;
}

function confirmed(item: ForceDeleteItem) {
  assert.ok(item.token && !item.reason, JSON.stringify(item));
  return { runId: item.runId, turn: item.turn, token: item.token };
}

async function active(f: Setup, name = 'lar-aabbccddeeff') {
  const { id, wt } = await f.start(name);
  f.finish(id);
  f.tools.tracker.flushToDisk();
  return { id, wt };
}

function cold(f: Setup, id: string) {
  const path = join(f.stateDir, 'local-agent-runs.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  manifest.runs.find((r: { runId: string }) => r.runId === id).savedSession =
    f.tools.tracker.sessions().find(r => r.runId === id);
  writeFileSync(path, JSON.stringify(manifest));
  const tools = f.build();
  tools.stopMaintenanceTimers();
  assert.equal(tools.tracker.get(id), undefined);
  return tools;
}

for (const mode of ['keep', 'discard'] as const) {
  for (const history of ['hot', 'cold'] as const) {
    test('confirmed session deletion ' + mode + ' with ' + history + ' history', async t => {
      const f = fixture(t);
      const { id, wt } = await active(f);
      f.git(wt.path, 'add', 'fixture.txt');
      f.git(wt.path, 'commit', '-qm', 'worker');
      const head = f.git(wt.path, 'rev-parse', 'HEAD');
      writeFileSync(join(wt.path, 'private'), 'ignored');
      writeFileSync(join(wt.path, 'temporary'), 'untracked');
      writeFileSync(join(wt.path, 'fixture.txt'), 'tracked');
      const host = history === 'cold' ? cold(f, id) : f.tools;
      f.mock.ownerOpen = history === 'hot';
      const preview = (await request(host, mode, [target(id)]))[0]!;
      const selection = confirmed(preview);
      assert.equal(preview.path, wt.path);
      assert.equal(preview.branch, wt.branch);
      if (mode === 'discard') {
        assert.equal(preview.changedFiles, 3);
        assert.equal(preview.unmergedCommits, 1);
      }
      assert.ok(existsSync(wt.path));
      assert.equal(host.tracker.sessions().length, 1);
      if (history === 'cold') assert.equal(host.tracker.get(id), undefined);
      const result = (await request(host, mode, [selection], true))[0]!;
      assert.equal(result.recordDeleted, true, JSON.stringify(result));
      assert.equal(result.worktreeDeleted, mode === 'discard');
      assert.equal(result.branchDeleted, mode === 'discard');
      assert.equal(result.token, undefined);
      assert.equal(result.reason, undefined);
      assert.equal(existsSync(wt.path), mode === 'keep');
      assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
      assert.equal(f.git(f.repo, 'status', '--porcelain'), '');
      assert.equal((await request(host, mode, [selection], true))[0]?.reason, 'missing');
      const after = f.build();
      after.stopMaintenanceTimers();
      assert.deepEqual(after.tracker.sessions(), []);
      assert.deepEqual(after.tracker.pendingNative(), []);
      if (mode === 'keep') {
        assert.equal(f.git(f.repo, 'rev-parse', wt.branch), head);
        assert.equal((await after.inspectWorktrees()).items[0]?.protectedReason, 'retained_by_user');
        assert.equal(readFileSync(join(wt.path, 'private'), 'utf8'), 'ignored');
      } else assert.equal(f.git(f.repo, 'branch', '--list', wt.branch), '');
    });
  }
}

test('force requests are strict and cannot reuse old requests, storage pins, another mode or another run', async t => {
  const f = fixture(t);
  const a = await active(f), b = await active(f, 'lar-aabbccddeef0');
  const targets = [target(a.id)];
  const input = { action: 'previewForceDelete', mode: 'keep', targets };
  for (const bad of [{ ...input, mode: 'force' }, { ...input, nativeCleanup: 'delete' }, { ...input, force: true },
    { ...input, targets: [{ ...targets[0], path: b.wt.path }] }, { ...input, action: 'confirmForceDelete' },
    { ...input, targets: [] }, { ...input, targets: Array(501).fill(targets[0]) }])
    assert.equal((await post(f.tools, bad)).status, 400);
  for (const bad of [{ action: 'forget', ...targets[0] }, { action: 'batchForget', targets }])
    assert.equal((await post(f.tools, { ...bad, force: true })).status, 409);
  const keep = confirmed((await request(f.tools, 'keep', targets))[0]!);
  const old = await f.tools.routeActions().discard!(a.id, 1);
  assert.ok(old.ok && old.pin);
  for (const [mode, selection] of [['discard', keep], ['keep', { ...keep, runId: b.id }],
    ['discard', { ...keep, token: old.pin.token }], ['keep', { ...keep, turn: 2 }]] as const) {
    const result = (await request(f.tools, mode, [selection], true))[0]!;
    assert.ok(result.reason);
    assert.equal(result.recordDeleted, false);
  }
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 60 * 60_000);
  assert.equal((await request(f.tools, 'keep', [keep], true))[0]?.reason, 'stale');
  assert.ok(existsSync(a.wt.path) && existsSync(b.wt.path));
  assert.equal(f.tools.tracker.sessions().length, 2);
});

test('mixed selection only acts on idle active checkouts, never cancels, drains, or falls back', async t => {
  const f = fixture(t);
  const tracker = f.tools.tracker;
  const next = async (suffix: number) => active(f, 'lar-00000000000' + suffix);
  const a = await next(1), b = await next(2), merged = await next(3), pending = await next(4);
  const publishing = await next(5), recovery = await next(6), pinned = await next(7);
  tracker.updateWorktree(merged.id, { ...merged.wt, status: 'merged' });
  tracker.enqueuePrompt(pending.id, { prompt: 'queued' });
  tracker.updateWorktree(publishing.id, { ...publishing.wt, mergeCommit: f.base });
  tracker.updateWorktree(recovery.id, { ...recovery.wt, agentMerge: { status: 'needs_attention', turn: 1, cleanup: 'partial' } });
  const release = tracker.pinImages(pinned.id, []);
  const ordinary = tracker.start({ sessionId: 'owner', background: true, category: 'deep', description: 'ordinary', readOnly: true });
  tracker.finish(ordinary, { phase: 'completed' });
  const live = await f.start('lar-000000000008');
  let cancelled = false;
  tracker.setCancel(live.id, () => { cancelled = true; });
  const selection = [a, b, merged, pending, publishing, recovery, pinned, live].map(x => target(x.id));
  const preview = await request(f.tools, 'discard', [...selection, target(ordinary), target(a.id)]);
  assert.deepEqual(preview.map(x => x.reason), [undefined, undefined, 'unsupported', 'pending', 'pending',
    'recovery', 'busy', 'live', 'unsupported']);
  assert.ok(preview.slice(2).every(x => !x.token));
  release();
  writeFileSync(join(a.wt.path, 'private'), 'late ignored file');
  const result = await request(f.tools, 'discard', preview.slice(0, 2).map(confirmed), true);
  assert.equal(result[0]?.reason, 'changed');
  assert.equal(result[1]?.recordDeleted, true);
  assert.equal(existsSync(b.wt.path), false);
  for (const row of preview) if (row.runId !== b.id) assert.ok(tracker.get(row.runId));
  assert.equal(tracker.get(pending.id)?.queuedPrompts?.length, 1);
  assert.equal(cancelled, false);
  assert.ok(existsSync(a.wt.path));
});

for (const mutation of ['ignored', 'temporary', 'staged', 'pointer timestamps', 'path', 'branch', 'target', 'checkout', 'locked',
  'rebase', 'ref lock', 'shared', 'reader', 'revoked', 'owner', 'stale', 'pin'] as const)
  test('both modes refuse changed or unsafe selections after ' + mutation, async t => {
    const f = fixture(t);
    const { id, wt } = await active(f);
    const tracker = f.tools.tracker;
    writeFileSync(join(wt.path, 'private'), 'old');
    const modes = ['keep', 'discard'] as const;
    const selections = [];
    for (const mode of modes) selections.push(confirmed((await request(f.tools, mode, [target(id)]))[0]!));
    const peer = join(f.stateDir, 'another-checkout');
    switch (mutation) {
      case 'ignored': writeFileSync(join(wt.path, 'private'), 'new'); break;
      case 'temporary': writeFileSync(join(wt.path, 'temp'), 'late'); break;
      case 'staged': f.git(wt.path, 'add', 'fixture.txt'); break;
      case 'pointer timestamps': fs.utimesSync(join(wt.path, '.git'), 1, 1); break;
      case 'path': renameSync(wt.path, peer); mkdirSync(wt.path); break;
      case 'branch': f.git(wt.path, 'commit', '--allow-empty', '-qm', 'advance'); break;
      case 'target': f.git(f.repo, 'commit', '--allow-empty', '-qm', 'advance'); break;
      case 'checkout': f.git(f.repo, 'worktree', 'add', '--force', peer, wt.branch); break;
      case 'locked': f.git(f.repo, 'worktree', 'lock', wt.path); break;
      case 'ref lock': writeFileSync(join(f.repo, '.git', 'refs', 'heads', wt.branch + '.lock'), ''); break;
      case 'rebase': mkdirSync(join(f.repo, '.git', 'rebase-merge')); break;
      case 'shared':
      case 'reader': {
        const other = tracker.start({ sessionId: 'owner', background: true, category: 'deep', description: 'other',
          readOnly: mutation === 'reader', ...(mutation === 'shared' ? { worktree: wt } : { cwd: wt.path }) });
        if (mutation === 'shared') f.finish(other);
        break;
      }
      case 'revoked': f.mock.writable = false; break;
      case 'owner': f.owner.session.header.createdAt++; break;
      case 'stale': await tracker.editSession(id, 1, async () => ({ title: 'renamed', result: undefined })); break;
      case 'pin': t.after(tracker.pinImages(id, [])); break;
    }
    const head = f.git(f.repo, 'rev-parse', wt.branch);
    for (const [index, mode] of modes.entries()) {
      const result = (await request(f.tools, mode, [selections[index]!], true))[0]!;
      assert.ok(result.reason, JSON.stringify(result));
      if (mutation === 'checkout' || mutation === 'locked') assert.equal(result.reason, 'branch_in_use');
      if (mutation === 'shared' || mutation === 'reader') assert.equal(result.reason, 'shared');
      if (mutation === 'owner' || mutation === 'revoked') assert.equal(result.reason, 'unauthorized');
      assert.equal(result.recordDeleted, false);
      assert.equal(result.worktreeDeleted, false);
      assert.equal(result.branchDeleted, false);
    }
    assert.equal(f.git(f.repo, 'rev-parse', wt.branch), head);
    assert.ok(tracker.get(id) && existsSync(wt.path));
  });

test('cold unreadable shards never become deletion grants', async t => {
  const f = fixture(t);
  const { id, wt } = await active(f);
  const host = cold(f, id);
  const selection = confirmed((await request(host, 'discard', [target(id)]))[0]!);
  unlinkSync(runDetailPath(join(f.stateDir, 'local-agent-runs.json'), id));
  const result = await request(host, 'discard', [selection], true);
  assert.ok(result[0]?.reason);
  assert.equal(host.tracker.sessions().length, 1);
  assert.ok(existsSync(wt.path));
});

test('a revoked cold owner after directory removal preserves branch and record, with partial facts', async t => {
  const f = fixture(t);
  const { id, wt } = await active(f);
  f.mock.ownerOpen = false;
  const selection = confirmed((await request(f.tools, 'discard', [target(id)]))[0]!);
  const open = f.sessionData.open.bind(f.sessionData);
  t.mock.method(f.sessionData, 'open', async (...args: Parameters<typeof open>) => {
    if (!existsSync(wt.path) && !f.git(f.repo, 'worktree', 'list', '--porcelain').includes('branch refs/heads/' + wt.branch))
      f.mock.writable = false;
    return open(...args);
  });
  const result = (await request(f.tools, 'discard', [selection], true))[0]!;
  assert.equal(result.reason, 'partial');
  assert.equal(rescue(f).original, wt.path);
  assert.equal(result.worktreeDeleted, true);
  assert.equal(result.branchDeleted, false);
  assert.equal(result.recordDeleted, false);
  assert.equal(f.git(f.repo, 'rev-parse', wt.branch), f.base);
  assert.equal(existsSync(wt.path), false);
  assert.ok(f.tools.tracker.get(id));

  // A branch with no commits ahead of the baseline normally reconciles
  // to discarded after directory removal. The journal must take precedence.
  f.mock.writable = true;
  f.mock.ownerOpen = true;
  await f.tools.runScheduledWorktreeMaintenance();
  assert.equal(f.tools.tracker.sessionWorktree(id)?.status, 'active');
  const restored = f.build();
  restored.stopMaintenanceTimers();
  await restored.reconcileWorktrees({ runId: id, autoClean: true });
  assert.equal(restored.tracker.sessionWorktree(id)?.status, 'active');
  const cleared = await post(restored, { action: 'batchForget', onlySettled: true, targets: [target(id)] });
  assert.deepEqual((await cleared.json()).batch.skipped, [{ runId: id, reason: 'recovery' }]);
  assert.equal((await restored.routeActions().delete!(id, { onlySettled: true, localOnly: true })).ok, false);
  assert.equal(restored.tracker.delete(id), false);
  assert.equal(rescue(f).original, wt.path);
  assert.ok(restored.tracker.get(id));
});

test('a failed manifest commit after Git success preserves the record and reports both deletions', async t => {
  const f = fixture(t);
  const { id, wt } = await active(f);
  const selection = confirmed((await request(f.tools, 'discard', [target(id)]))[0]!);
  const manifest = join(f.stateDir, 'local-agent-runs.json');
  renameSync(manifest, manifest + '.saved');
  mkdirSync(manifest);
  const result = (await request(f.tools, 'discard', [selection], true))[0]!;
  assert.equal(result.reason, 'partial');
  assert.equal(rescue(f).original, wt.path);
  assert.equal(result.worktreeDeleted, true);
  assert.equal(result.branchDeleted, true);
  assert.equal(result.recordDeleted, false);
  assert.equal(f.git(f.repo, 'branch', '--list', wt.branch), '');
  assert.equal(existsSync(wt.path), false);
  assert.ok(f.tools.tracker.get(id));
});

test('an in-flight confirmation holds both the session and common Git locks and rechecks late pins', async t => {
  const f = fixture(t);
  const { id, wt } = await active(f);
  const other = await active(f, 'lar-abcdef123457');
  const selection = confirmed((await request(f.tools, 'discard', [target(id)]))[0]!);
  f.mock.ownerOpen = false;
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const open = f.sessionData.open.bind(f.sessionData);
  t.mock.method(f.sessionData, 'open', async (...args: Parameters<typeof open>) => {
    entered.resolve();
    await release.promise;
    return open(...args);
  });
  const operation = request(f.tools, 'discard', [selection], true);
  await entered.promise;
  try {
    const busy = await request(f.tools, 'keep', [target(other.id), target(id)]);
    assert.deepEqual(busy.map(item => item.reason), ['busy', 'busy']);
    assert.equal(f.tools.tracker.delete(id), false);
    await assert.rejects(f.tools.tracker.editSession(id, 1, async () => ({ result: undefined })), /session_busy/);
    t.after(f.tools.tracker.pinImages(id, []));
  } finally { release.resolve(); }
  assert.equal((await operation)[0]?.reason, 'busy');
  assert.ok(existsSync(wt.path) && f.tools.tracker.get(id));
  assert.ok((await request(f.tools, 'keep', [target(other.id)]))[0]?.token);
});

test('a competing checkout linked to the same Git directory occupies the same lock', async t => {
  const f = fixture(t);
  const { id, wt } = await active(f);
  const other = await active(f, 'lar-abcdef123457');
  f.tools.tracker.updateWorktree(other.id, { ...other.wt, repoRoot: wt.path });
  await f.tools['maintenance'].withWorktreeWrite(other.id, async () => {
    const result = (await request(f.tools, 'keep', [target(id)]))[0]!;
    assert.equal(result.reason, 'busy');
    assert.equal(result.token, undefined);
  });
  assert.ok((await request(f.tools, 'keep', [target(id)]))[0]?.token);
});

test('a late ignored file under the prepared ref transaction aborts removal and releases both refs', async t => {
  const f = fixture(t);
  const { id, wt } = await active(f);
  f.mock.ownerOpen = false;
  const selection = confirmed((await request(f.tools, 'discard', [target(id)]))[0]!);
  const open = f.sessionData.open.bind(f.sessionData);
  const lock = join(f.repo, '.git', 'refs', 'heads', wt.branch + '.lock');
  t.mock.method(f.sessionData, 'open', async (...args: Parameters<typeof open>) => {
    if (existsSync(lock)) {
      assert.ok(existsSync(join(f.repo, '.git', 'refs', 'heads', 'main.lock')));
      writeFileSync(join(wt.path, 'private'), 'arrived after confirmation');
    }
    return open(...args);
  });
  const result = (await request(f.tools, 'discard', [selection], true))[0]!;
  assert.equal(result.reason, 'changed');
  assert.equal(result.worktreeDeleted, false);
  assert.equal(existsSync(lock), false);
  assert.equal(f.git(f.repo, 'rev-parse', wt.branch), f.base);
  assert.equal(readFileSync(join(wt.path, 'private'), 'utf8'), 'arrived after confirmation');
  assert.ok(f.tools.tracker.get(id));
});

test('an archived sub-session, unanswered question, unacknowledged result and recovery backup cannot mint a token', async t => {
  const f = fixture(t);
  const { id, wt } = await active(f);
  const { tracker } = f.tools;
  await tracker.editSession(id, 1, async () => ({ archived: true, result: undefined }));
  assert.equal((await request(f.tools, 'keep', [target(id)]))[0]?.reason, 'unsupported');
  await tracker.editSession(id, 1, async () => ({ archived: false, result: undefined }));
  tracker.updateWorktree(id, { ...wt, agentMerge: {
    status: 'needs_attention', turn: 1, checkoutSync: {
      head: f.base, commit: f.base, checkout: f.repo, identity: 'identity',
      files: [{ path: 'file', result: 'merged', before: { mode: '100644', blob: f.base },
        after: null, target: null, index: null }],
    },
  } });
  const question = await f.start('lar-111111111111');
  tracker.finish(question.id, { phase: 'completed', pendingQuestion: {
    source: 'ask_coordinator', question: 'Question', askedAt: 1,
  } });
  f.tools.stopMaintenanceTimers();
  const unseen = await f.start('lar-222222222222');
  tracker.finish(unseen.id, { phase: 'failed', notify: true });
  f.tools.stopMaintenanceTimers();
  for (const mode of ['keep', 'discard'] as const) {
    const rows = await request(f.tools, mode, [target(id), target(question.id), target(unseen.id)]);
    assert.ok(rows.every(row => !row.token && row.reason));
    assert.ok(existsSync(wt.path));
  }
});

function rescue(f: Setup) {
  const root = join(f.stateDir, 'worktrees');
  const dirs = readdirSync(root).filter(name => name.startsWith('.manual-cleanup-'));
  assert.equal(dirs.length, 1);
  return JSON.parse(readFileSync(join(root, dirs[0]!, 'cleanup.json'), 'utf8'));
}

test('DSH sandbox policy requires both the linked workspace and a live grant for its Git common directory', async t => {
  const f = fixture(t);
  const linked = join(f.stateDir, 'linked');
  const common = join(f.repo, '.git');
  f.git(f.repo, 'worktree', 'add', '-b', 'linked', linked);
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(SessionDataService);
  await ctx.plugin(SessionStore);
  await ctx.plugin(SessionProjection);
  await ctx.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: linked });
  const owner = SessionId(f.owner.id);
  const log = checkSessionLog(owner, buildSessionHeader(owner, { cwd: linked }), [], undefined, 'snapshot');
  const session = ctx.sessions.prepare(new ArraySessionData(log, ctx.sessionData), { mode: 'create' });
  Object.assign(f.owner, { session, ctx });
  const { id, wt } = await active(f);
  f.tools.tracker.updateWorktree(id, { ...wt, repoRoot: linked, baseBranch: 'linked' });
  for (const mode of ['keep', 'discard'] as const) {
    assert.equal((await request(f.tools, mode, [target(id)]))[0]?.reason, 'unauthorized');
    const revoke = ctx.sandboxPolicy.registerWritableRoot(session, common);
    const selection = confirmed((await request(f.tools, mode, [target(id)]))[0]!);
    await revoke();
    const result = (await request(f.tools, mode, [selection], true))[0]!;
    assert.equal(result.reason, 'unauthorized');
    assert.ok(existsSync(wt.path) && f.tools.tracker.get(id));
    assert.equal(f.git(linked, 'rev-parse', wt.branch), f.base);
  }
  const revoke = ctx.sandboxPolicy.registerWritableRoot(session, common);
  const selection = confirmed((await request(f.tools, 'discard', [target(id)]))[0]!);
  const original = fsPromises.readdir;
  const mock = t.mock.method(fsPromises, 'readdir', async (path: string, options: object) => {
    if (path === wt.path && existsSync(join(common, 'refs', 'heads', wt.branch + '.lock'))) await revoke();
    return original(path, options);
  });
  syncBuiltinESMExports();
  try {
    const denied = (await request(f.tools, 'discard', [selection], true))[0]!;
    assert.equal(denied.reason, 'unauthorized');
    assert.ok(existsSync(wt.path) && f.tools.tracker.get(id));
    assert.equal(f.git(linked, 'rev-parse', wt.branch), f.base);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  ctx.sandboxPolicy.registerWritableRoot(session, common);
  const fresh = confirmed((await request(f.tools, 'discard', [target(id)]))[0]!);
  const result = (await request(f.tools, 'discard', [fresh], true))[0]!;
  assert.ok(result.recordDeleted && result.branchDeleted && result.worktreeDeleted, JSON.stringify(result));
  assert.equal(f.git(linked, 'rev-parse', 'HEAD'), f.base);
});

test('a resolved and staged single revert still blocks preview and execution', async t => {
  const f = fixture(t);
  const { id, wt } = await active(f);
  const file = join(wt.path, 'fixture.txt');
  f.git(wt.path, 'add', 'fixture.txt');
  f.git(wt.path, 'commit', '-qm', 'one');
  writeFileSync(file, 'two');
  f.git(wt.path, 'commit', '-qam', 'two');
  const selection = confirmed((await request(f.tools, 'discard', [target(id)]))[0]!);
  assert.throws(() => f.git(wt.path, 'revert', '--no-edit', 'HEAD~'));
  writeFileSync(file, 'resolved');
  f.git(wt.path, 'add', 'fixture.txt');
  const admin = f.git(wt.path, 'rev-parse', '--absolute-git-dir');
  assert.ok(existsSync(join(admin, 'REVERT_HEAD')));
  assert.equal(existsSync(join(admin, 'sequencer')), false);
  assert.equal((await request(f.tools, 'discard', [selection], true))[0]?.reason, 'busy');
  for (const mode of ['keep', 'discard'] as const)
    assert.equal((await request(f.tools, mode, [target(id)]))[0]?.reason, 'busy');
  assert.equal(readFileSync(file, 'utf8'), 'resolved');
});

for (const stage of ['before move', 'final scan'] as const)
test('changing an already scanned ignored file restores the edited checkout: ' + stage, async t => {
  const f = fixture(t);
  const { id, wt } = await active(f);
  mkdirSync(join(wt.path, 'later'));
  const file = join(wt.path, 'private');
  writeFileSync(file, 'old');
  const selection = confirmed((await request(f.tools, 'discard', [target(id)]))[0]!);
  const lock = join(f.repo, '.git', 'refs', 'heads', wt.branch + '.lock');
  const original = fsPromises.readdir;
  const fd = openSync(file, 'r+');
  t.after(() => closeSync(fd));
  let edited = false, moved = false, scans = 0;
  const mock = t.mock.method(fsPromises, 'readdir', async (path: string, options: object) => {
    if (path.includes('/.manual-cleanup-')) moved = true;
    if (path.includes('/.manual-cleanup-') && basename(path) === 'later') scans++;
    if (!edited && (stage === 'before move' ? path === join(wt.path, 'later') && existsSync(lock) : scans === 2)) {
      edited = true;
      writeSync(fd, 'new', 0);
    }
    return original(path, options);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const result = (await request(f.tools, 'discard', [selection], true))[0]!;
  assert.ok(edited && moved);
  assert.equal(result.reason, 'changed');
  assert.equal(result.worktreeDeleted, false);
  assert.equal(readFileSync(file, 'utf8'), 'new');
  assert.equal(f.git(wt.path, 'rev-parse', 'HEAD'), f.base);
  assert.ok(f.tools.tracker.get(id));
  assert.ok(!readdirSync(dirname(wt.path)).some(name => name.startsWith('.manual-cleanup-')));
});

test('discard refuses a timestamp change during the first scan of the moved pointer', async t => {
  const f = fixture(t);
  const { id, wt } = await active(f);
  const selection = confirmed((await request(f.tools, 'discard', [target(id)]))[0]!);
  const original = fsPromises.readdir;
  let edited = false;
  const mock = t.mock.method(fsPromises, 'readdir', async (path: string, options: object) => {
    if (!edited && basename(dirname(path)).startsWith('.manual-cleanup-') && basename(path) === basename(wt.path)) {
      fs.utimesSync(join(path, '.git'), 1, 1);
      edited = true;
    }
    return original(path, options);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  const result = (await request(f.tools, 'discard', [selection], true))[0]!;
  assert.ok(edited);
  assert.equal(result.reason, 'changed');
  assert.equal(result.worktreeDeleted, false);
  assert.ok(f.tools.tracker.get(id) && existsSync(wt.path));
  assert.equal(f.git(wt.path, 'rev-parse', 'HEAD'), f.base);
});

// Intercept only this checkout's quarantine operation. All other Git calls,
// including the real move, ref transaction and any restore, run normally.
function interceptQuarantine(t: TestContext, path: string, operation: 'move' | 'remove', inject: (moved: string) => void) {
  type Options = { args: string[] };
  const proto = ChildProcess.prototype as ChildProcess & { spawn(options: Options): number };
  const spawn = proto.spawn;
  t.mock.method(proto, 'spawn', function (this: ChildProcess, options: Options) {
    const [command, action, source, moved] = options.args.slice(-4);
    if (command === 'worktree' && action === operation && moved && dirname(dirname(moved)) === dirname(path) &&
        basename(dirname(moved)).startsWith('.manual-cleanup-') && basename(moved) === basename(path)) {
      if (action === 'move' && source === path) this.once('close', code => { if (code === 0) inject(moved); });
      if (action === 'remove' && source === '--force') {
        inject(moved);
        throw new Error('injected partial worktree removal');
      }
    }
    return spawn.call(this, options);
  });
}

for (const change of ['pointer timestamps', 'pointer bytes', 'pointer mode', 'pointer inode', 'hard link', 'file timestamps'] as const)
test('discard validates the moved checkout after changing ' + change, async t => {
  const f = fixture(t);
  const { id, wt } = await active(f);
  const admin = f.git(wt.path, 'rev-parse', '--absolute-git-dir');
  const selection = confirmed((await request(f.tools, 'discard', [target(id)]))[0]!);
  let injected = false;
  interceptQuarantine(t, wt.path, 'move', moved => {
    const pointer = join(moved, '.git');
    const bytes = readFileSync(pointer);
    switch (change) {
      case 'pointer timestamps': fs.utimesSync(pointer, 1, 1); break;
      case 'pointer bytes':
        // Git accepts either line ending. Keep the same target, inode and size.
        assert.equal(bytes.at(-1), 10);
        bytes[bytes.length - 1] = 13;
        writeFileSync(pointer, bytes);
        assert.equal(f.git(moved, 'rev-parse', '--absolute-git-dir'), admin);
        break;
      case 'pointer mode': chmodSync(pointer, fs.statSync(pointer).mode ^ 0o100); break;
      case 'pointer inode': renameSync(pointer, join(f.stateDir, 'old-pointer')); writeFileSync(pointer, bytes); break;
      case 'hard link': fs.linkSync(pointer, join(f.stateDir, 'alias')); break;
      case 'file timestamps': fs.utimesSync(join(moved, 'fixture.txt'), 1, 1); break;
    }
    injected = true;
  });
  const result = (await request(f.tools, 'discard', [selection], true))[0]!;
  assert.ok(injected);
  const deleted = change === 'pointer timestamps';
  assert.equal(result.reason, deleted ? undefined : change === 'hard link' ? 'unsafe' : 'changed', JSON.stringify(result));
  assert.equal(result.recordDeleted, deleted);
  assert.equal(result.worktreeDeleted, deleted);
  assert.equal(result.branchDeleted, deleted);
  assert.equal(existsSync(wt.path), !deleted);
  if (!deleted) {
    assert.equal(f.git(f.repo, 'rev-parse', wt.branch), f.base);
    assert.equal(readFileSync(join(wt.path, 'fixture.txt'), 'utf8'), 'fixture text\n');
    assert.ok(f.tools.tracker.get(id));
  }
});

test('Git removal that destroys only some files leaves a journal and unknown checkout integrity', async t => {
  const f = fixture(t);
  const { id, wt } = await active(f);
  mkdirSync(join(wt.path, 'blocked'));
  writeFileSync(join(wt.path, 'blocked', 'keep'), 'rescue');
  const selection = confirmed((await request(f.tools, 'discard', [target(id)]))[0]!);
  let removedFrom: string | undefined;
  interceptQuarantine(t, wt.path, 'remove', moved => {
    unlinkSync(join(moved, 'fixture.txt'));
    removedFrom = moved;
  });
  const result = (await request(f.tools, 'discard', [selection], true))[0]!;
  assert.equal(result.reason, 'partial', JSON.stringify(result));
  assert.equal(result.recordDeleted, false);
  assert.equal(result.branchDeleted, false);
  assert.equal(result.worktreeDeleted, undefined);
  const journal = rescue(f);
  assert.ok(removedFrom);
  assert.equal(journal.quarantined, removedFrom);
  assert.equal(journal.original, wt.path);
  assert.equal(journal.identity, wt.directoryIdentity);
  assert.equal(journal.head, f.base);
  assert.equal(readFileSync(join(journal.quarantined, 'blocked', 'keep'), 'utf8'), 'rescue');
  assert.equal(existsSync(join(journal.quarantined, 'fixture.txt')), false);
  assert.equal(f.git(f.repo, 'rev-parse', wt.branch), f.base);
  assert.ok(f.tools.tracker.get(id));
  assert.equal((await request(f.tools, 'keep', [target(id)]))[0]?.reason, 'recovery');
});

for (const condition of ['large ignored file', 'branch removed', 'checkout and branch removed', 'base branch removed'] as const)
  test('keep can delete just the record with ' + condition, async t => {
    const f = fixture(t);
    const { id, wt } = await active(f);
    if (condition === 'large ignored file') writeFileSync(join(wt.path, 'private'), Buffer.alloc(9 * 1024 * 1024));
    if (condition === 'checkout and branch removed') f.git(f.repo, 'worktree', 'remove', '--force', wt.path);
    if (condition === 'base branch removed') f.git(f.repo, 'branch', '-m', 'renamed');
    else if (condition.includes('branch removed')) f.git(f.repo, 'update-ref', '-d', 'refs/heads/' + wt.branch);
    const refs = f.git(f.repo, 'show-ref');
    assert.ok((await request(f.tools, 'discard', [target(id)]))[0]?.reason);
    const selection = confirmed((await request(f.tools, 'keep', [target(id)]))[0]!);
    const result = (await request(f.tools, 'keep', [selection], true))[0]!;
    assert.equal(result.recordDeleted, true);
    assert.equal(result.worktreeDeleted, false);
    assert.equal(result.branchDeleted, false);
    assert.equal(f.git(f.repo, 'show-ref'), refs);
    assert.equal(existsSync(wt.path), condition !== 'checkout and branch removed');
    assert.ok(f.build().tracker.worktreeInventoryRoots().has(f.repo));
  });

test('writes through an old fd after the first final stat batch invalidate a nested checkout', async t => {
  const f = fixture(t);
  const { id, wt } = await active(f);
  const nested = join(wt.path, 'nested');
  mkdirSync(nested);
  for (let i = 0; i < 80; ++i) writeFileSync(join(nested, String(i).padStart(3, '0')), 'old');
  const fd = openSync(join(nested, '000'), 'r+');
  t.after(() => closeSync(fd));
  const selection = confirmed((await request(f.tools, 'discard', [target(id)]))[0]!);
  const original = fsPromises.lstat;
  let early = 0, late = 0, edited = false;
  const spy = t.mock.method(fsPromises, 'lstat', async (path: string, options: object) => {
    const stat = await original(path, options);
    if (path.includes('/.manual-cleanup-') && basename(dirname(path)) === 'nested') {
      // First and second content walks, then the separate metadata pass.
      if (basename(path) === '000') early++;
      if (basename(path) === '079' && ++late === 3 && early === 3) {
        writeSync(fd, 'new', 0);
        edited = true;
      }
    }
    return stat;
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  const result = (await request(f.tools, 'discard', [selection], true))[0]!;
  assert.ok(edited);
  assert.equal(result.reason, 'changed', JSON.stringify(result));
  assert.equal(result.worktreeDeleted, false);
  assert.equal(result.branchDeleted, false);
  assert.equal(readFileSync(join(nested, '000'), 'utf8'), 'new');
  assert.ok(f.tools.tracker.get(id));
  assert.equal(f.git(wt.path, 'rev-parse', 'HEAD'), f.base);
});

for (const fault of ['setup', 'error', 'close', 'timeout', 'none'] as const)
test('quarantine releases its nonrecursive watches and fails closed on watcher fault: ' + fault, async t => {
  const f = fixture(t);
  const { id, wt } = await active(f);
  mkdirSync(join(wt.path, 'subdir'));
  fs.symlinkSync(f.repo, join(wt.path, 'external'));
  const selection = confirmed((await request(f.tools, 'discard', [target(id)]))[0]!);
  const original = fs.watch;
  const watched: string[] = [];
  let closed = 0;
  const spy = t.mock.method(fs, 'watch', (path: string, options: fs.WatchOptions, listener: fs.WatchListener<string>) => {
    assert.ok(path.includes('/.manual-cleanup-'));
    assert.equal(options.recursive, false);
    watched.push(basename(path));
    if (fault === 'setup' && watched.length === 2) throw new Error('ENOSPC');
    const watcher = original(path, options, listener);
    watcher.once('close', () => closed++);
    if (watched.length === 2 && fault === 'error') setImmediate(() => watcher.emit('error', new Error('lost watch')));
    if (watched.length === 2 && fault === 'close') setImmediate(() => watcher.close());
    if (watched.length === 2 && fault === 'timeout') {
      const later = performance.now() + 60_000;
      t.mock.method(performance, 'now', () => later);
    }
    return watcher;
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  const result = (await request(f.tools, 'discard', [selection], true))[0]!;
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.deepEqual(watched, [basename(wt.path), 'subdir']);
  assert.equal(closed, fault === 'setup' ? 1 : 2);
  assert.equal(result.recordDeleted, fault === 'none', JSON.stringify(result));
  assert.equal(existsSync(wt.path), fault !== 'none');
  if (fault !== 'none') {
    assert.ok(result.reason && result.reason !== 'partial');
    assert.ok(f.tools.tracker.get(id));
    assert.equal(f.git(wt.path, 'rev-parse', 'HEAD'), f.base);
  }
});

test('ordinary hot and cold deletion consult a shared recovery inventory even for previously settled rows', async t => {
  const f = fixture(t);
  const first = await active(f), second = await active(f, 'lar-abcdef123456');
  const safe = await active(f, 'lar-abcdef123457');
  const base = dirname(first.wt.path);
  for (const { id, wt } of [first, second, safe]) {
    f.git(f.repo, 'worktree', 'remove', '--force', wt.path);
    f.tools.tracker.updateWorktree(id, { ...wt, status: 'discarded', reconcileState: 'missing' });
  }
  const host = cold(f, first.id);
  for (const { id, wt } of [first, second]) {
    const dir = join(base, '.manual-cleanup-' + id);
    mkdirSync(dir);
    writeFileSync(join(dir, 'cleanup.json'), JSON.stringify({ original: wt.path, branch: wt.branch,
      identity: wt.directoryIdentity, quarantined: join(dir, basename(wt.path)) }));
  }
  let reads = 0;
  const original = fs.readdirSync;
  const spy = t.mock.method(fs, 'readdirSync', (path: string, options: object) => {
    if (path === base) reads++;
    return original(path, options);
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });
  const targets = [first, second, safe].map(r => target(r.id));
  const result = await post(host, { action: 'batchForget', onlySettled: true, targets });
  const { batch } = await result.json();
  assert.equal(batch.succeeded, 1);
  assert.deepEqual(batch.skipped, [first, second].map(r => ({ runId: r.id, reason: 'recovery' })));
  assert.equal(reads, 1);
  for (const { id } of [first, second]) {
    const response = await post(host, { action: 'forget', ...target(id) });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error, 'recovery');
  }
  assert.equal(host.tracker.delete(second.id), false);
  assert.equal(host.tracker.sessions().length, 2);
  assert.equal(host.tracker.get(first.id), undefined);
  assert.equal(host.tracker.get(safe.id), undefined);
  assert.equal(reads, 1);
  // Rewriting a receipt does not touch the managed root. Creating a new
  // quarantine does, and must invalidate the previously collected names.
  const dir = join(base, '.manual-cleanup-' + second.id);
  unlinkSync(join(dir, 'cleanup.json'));
  assert.equal(host.tracker.hasCheckoutRecovery(second.wt), false);
  assert.equal(reads, 1);
  const replacement = join(base, '.manual-cleanup-replacement');
  mkdirSync(replacement);
  writeFileSync(join(replacement, 'cleanup.json'), JSON.stringify({ original: second.wt.path,
    branch: second.wt.branch, identity: second.wt.directoryIdentity, quarantined: join(replacement, basename(second.wt.path)) }));
  assert.equal(host.tracker.hasCheckoutRecovery(second.wt), true);
  assert.equal(reads, 2);
});
