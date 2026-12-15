import { MERGE_POLICY_VERSION } from '../src/adapter/dsh/smart-merge.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseLocalAgentsConfig } from '../src/core/local-agents.ts';
import type { SmartMergeItem } from '../src/core/local-agent-runs.ts';
import { fixture, originalLines, taskLines, userEdit } from './fixtures/agent-merge.ts';

test('defaults, config validation and authenticated smart-merge route contract', async t => {
  const f = fixture(t);
  for (const key of ['worktreeAutoAgentMerge', 'worktreeCleanupAfterMerge', 'worktreeSyncUncommitted'] as const) {
    assert.equal(parseLocalAgentsConfig({})[key], false);
    assert.equal(parseLocalAgentsConfig({ [key]: true })[key], true);
    assert.throws(() => parseLocalAgentsConfig({ [key]: 'true' }), TypeError);
  }
  assert.equal(f.route.path, '/api/octopus/runs/smart-merge');
  assert.equal(f.route.auth, 'required');
  for (const body of [{ sessionId: '' }, { runId: 'id', turn: 1 }, { sessionId: 'owner', runIds: ['id'] }]) {
    assert.equal((await f.request(body)).status, 400);
  }
  assert.deepEqual((await f.request({ sessionId: 'missing' })).items, []);
});

test('verified external integration skips the reviewer; ignored leftovers block every safe cleanup path', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  f.git(wt.path, 'add', '.'); f.git(wt.path, 'commit', '-qm', 'worker');
  f.git(f.repo, 'merge', '--ff-only', wt.branch);
  writeFileSync(join(wt.path, 'private'), 'keep me');
  f.local.worktreeCleanupAfterMerge = true;
  f.finish(id);
  const res = await f.post(id);
  assert.equal(res.result.status, 'merged', JSON.stringify(res.result));
  assert.equal(res.result.reason, 'verified_external');
  assert.equal(res.result.cleanup, 'retained');
  assert.equal(f.calls(), 0);
  await f.tools.reconcileWorktrees({ autoClean: true });
  await f.tools.runScheduledWorktreeMaintenance();
  await f.tools.cleanupWorktreesAction({ mode: 'safe' });
  assert.equal(readFileSync(join(wt.path, 'private'), 'utf8'), 'keep me');
});

test('receipt of externally merged and safely removed worktree is usable after restart', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  f.git(wt.path, 'add', '.'); f.git(wt.path, 'commit', '-qm', 'ready');
  f.git(f.repo, 'merge', '--ff-only', wt.branch);
  f.local.worktreeCleanupAfterMerge = true;
  f.finish(id);
  f.tools.stopMaintenanceTimers();
  const reconciled = await f.tools.reconcileSingleRun(id, { autoClean: true });
  assert.ok(reconciled.ok && reconciled.cleaned);
  const restored = f.build();
  assert.deepEqual((await restored.routeActions().smartMerge!('owner')).items, []);
  assert.equal(restored.tracker.get(id)?.worktree?.mergeCommit, f.git(f.repo, 'rev-parse', 'HEAD'));
  assert.equal(f.calls(), 0);
  assert.ok(!existsSync(wt.path));
});

test('ordinary merge follows the cleanup setting independently and creates no review verdict', async t => {
  const f = fixture(t);
  const { wt, id } = await f.start();
  f.local.worktreeCleanupAfterMerge = true;
  f.finish(id);
  const result = await f.tools.routeActions().merge!(id);
  assert.ok(result.ok);
  assert.ok(!existsSync(wt.path));
  assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge, undefined);
  assert.equal(f.calls(), 0);
});

test('cleanup preserves the target of a host-created ignored shared symlink', async t => {
  const f = fixture(t);
  writeFileSync(join(f.repo, '.gitignore'), 'node_modules\n');
  f.git(f.repo, 'commit', '-qam', 'ignore dependencies');
  mkdirSync(join(f.repo, 'node_modules'));
  writeFileSync(join(f.repo, 'node_modules', 'keep'), 'shared');
  f.local.worktreeCleanupAfterMerge = true;
  const { wt, id } = await f.start();
  assert.deepEqual(wt.setup?.linked, ['node_modules']);
  f.finish(id);
  const answer = await f.post(id);
  assert.equal(answer.result.status, 'merged', JSON.stringify(answer.result));
  assert.equal(answer.result.cleanup, 'removed', answer.result.cleanupReason);
  assert.equal(readFileSync(join(f.repo, 'node_modules', 'keep'), 'utf8'), 'shared');
});

test('cleanup rechecks local files after recording the merge', async t => {
  const f = fixture(t);
  const { wt, id } = await f.start();
  f.local.worktreeCleanupAfterMerge = true;
  f.finish(id);
  const off = f.tools.tracker.subscribe(() => {
    if (f.tools.tracker.get(id, false)?.worktree?.status === 'merged') {
      off();
      writeFileSync(join(wt.path, 'late-file'), 'keep the new edit');
    }
  });
  const answer = await f.post(id);
  assert.equal(answer.result.status, 'merged');
  assert.equal(answer.result.cleanup, 'retained');
  assert.ok(answer.result.cleanupReason);
  assert.equal(readFileSync(join(wt.path, 'late-file'), 'utf8'), 'keep the new edit');
});

test('age policy cannot remove a retained merge after its run record expires', async t => {
  const f = fixture(t);
  const { wt, id } = await f.start();
  f.finish(id);
  const result = await f.post(id);
  assert.equal(result.result.status, 'merged');
  assert.equal((await f.tools.routeActions().delete!(id)).ok, true);
  f.local.worktreeAutoCleanDays = 1;
  const swept = await f.tools.runScheduledWorktreeMaintenance(Date.now() + 3 * 86400_000);
  assert.ok(!swept.cleaned.includes('test'));
  assert.ok(existsSync(wt.path));
});

for (const lock of ['none', 'worktree', 'ref']) test('verified external smart merge honors safe cleanup with lock ' + lock, async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  f.git(wt.path, 'add', '.');
  f.git(wt.path, 'commit', '-qm', 'worker');
  f.git(f.repo, 'merge', '--ff-only', wt.branch);
  const locked = lock !== 'none';
  if (lock === 'worktree') f.git(f.repo, 'worktree', 'lock', wt.path);
  if (lock === 'ref') writeFileSync(join(f.repo, '.git', 'refs', 'heads', wt.branch + '.lock'), 'reserved');
  f.local.worktreeCleanupAfterMerge = true;
  f.finish(id);
  f.tools.stopMaintenanceTimers();
  const { result } = await f.post(id);
  assert.equal(result.outcome, 'already_integrated');
  assert.equal(result.status, 'merged');
  assert.equal(result.cleanup, locked ? 'retained' : 'removed');
  if (locked) assert.match(result.cleanupReason, /lock/i);
  assert.equal(existsSync(wt.path), locked);
  assert.equal(Boolean(f.git(f.repo, 'branch', '--list', wt.branch)), locked);
});

test('repository validation hooks require human verification before reviewed integration', async t => {
  const f = fixture(t);
  const { wt, id } = await f.start();
  const hooks = join(f.repo, '.git', 'review-fixture-hooks');
  mkdirSync(hooks);
  writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  f.git(f.repo, 'config', 'core.hooksPath', hooks);
  f.finish(id);
  const answer = await f.post(id);
  assert.equal(answer.result.status, 'needs_attention');
  assert.equal(answer.result.reason, 'repository_checks_required');
  assert.equal(f.calls(), 0);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
  assert.ok(existsSync(wt.path));
});

test('one browser submission reaches the host and returns a scoped queue receipt', async t => {
  const { requestSessionSmartMerge } = await import('../src/ui/local-agent-runs-client.ts');
  const f = fixture(t);
  const merged = await f.start('accepted', 'ok.txt');
  const incomplete = await f.start('incomplete', 'keep.txt');
  const foreign = await f.start('foreign', 'foreign.txt', 'other-session');
  f.finish(merged.id);
  f.tools.tracker.finish(incomplete.id, { phase: 'failed', error: 'fixture check failed' });
  f.finish(foreign.id);
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: new URL('https://fixture.invalid/') } });
  t.after(() => { if (original) Object.defineProperty(globalThis, 'window', original); else Reflect.deleteProperty(globalThis, 'window'); });
  let posts = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).pathname, f.route.path);
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(String(init.body)), { sessionId: 'owner' });
    posts++;
    return f.route.fetch(new Request(url, init));
  });
  const result = await requestSessionSmartMerge('owner');
  assert.ok(result.ok);
  assert.deepEqual(Object.fromEntries(result.items.map(i => [i.runId, i.status])), {
    [merged.id]: 'processing', [incomplete.id]: 'processing',
  });
  assert.equal(posts, 1);
  assert.equal(f.calls(), 0);
  assert.equal(existsSync(join(f.repo, 'foreign.txt')), false);
  assert.ok(existsSync(incomplete.wt.path));
});

test('a committed external copy followed by a revision is divergence even with a clean baseline and target', async t => {
  const f = fixture(t);
  const { id } = await f.start();
  writeFileSync(join(f.repo, 'fixture.txt'), 'fixture text\n');
  f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'apply external patch');
  writeFileSync(join(f.repo, 'fixture.txt'), 'revised text\n');
  f.git(f.repo, 'commit', '-qam', 'revise the external patch');
  f.finish(id);
  const { result } = await f.post(id);
  assert.equal(result.outcome, 'diverged');
  assert.deepEqual(result.paths, ['fixture.txt']);
  assert.equal((await f.decide(result, 'resolve')).status, 400);
  assert.equal(result.reason, 'diverged');
  assert.equal(f.calls(), 0);
});

test('an unresolved target index blocks integration without preparing a resolver checkout', async t => {
  const f = fixture(t);
  const { id } = await f.start();
  f.git(f.repo, 'switch', '-qc', 'incoming');
  writeFileSync(join(f.repo, 'file'), 'incoming\n'); f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'incoming');
  f.git(f.repo, 'switch', 'main');
  writeFileSync(join(f.repo, 'file'), 'main\n'); f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'main');
  assert.throws(() => f.git(f.repo, 'merge', 'incoming'));
  const index = f.git(f.repo, 'ls-files', '-u');
  f.finish(id);
  const { result } = await f.post(id);
  assert.equal(result.outcome, 'blocked');
  assert.equal((await f.decide(result, 'resolve')).status, 400);
  assert.equal(f.git(f.repo, 'ls-files', '-u'), index);
  assert.equal(f.calls(), 0);
});

test('a second active owner prevents acting on the same checkout through a historical run', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  f.finish(id);
  const live = f.tools.tracker.start({ sessionId: 'other', agent: 'codex', readOnly: false, worktree: wt,
    background: true, category: 'deep', description: 'Current owner', prompt: 'Current task' });
  await assert.rejects(f.post(id), /checkout_has_another_owner/);
  assert.equal(f.tools.tracker.get(live)?.worktree?.agentMerge, undefined);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
});

test('a deliberately reverted copy is never reintroduced by the batch', async t => {
  const f = fixture(t);
  f.local.writePolicy = 'worktree';
  const { id } = await f.start();
  writeFileSync(join(f.repo, 'fixture.txt'), 'fixture text\n');
  f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'adopt');
  f.git(f.repo, 'revert', '--no-edit', 'HEAD');
  const head = f.git(f.repo, 'rev-parse', 'HEAD');
  f.finish(id);
  const { result } = await f.post(id);
  assert.equal(result.outcome, 'diverged');
  assert.equal(result.reason, 'diverged');
  assert.equal(f.calls(), 0);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), head);
  assert.equal(existsSync(join(f.repo, 'fixture.txt')), false);
});

for (const scenario of ['identical', 'disjoint', 'conflict', 'partial', 'fully staged']) {
  test('smart merge leaves a locally modified target untouched: ' + scenario, async t => {
    const f = fixture(t);
    const file = join(f.repo, 'tracked');
    writeFileSync(file, originalLines);
    f.git(f.repo, 'add', '.');
    f.git(f.repo, 'commit', '-qm', 'tracked text');
    const head = f.git(f.repo, 'rev-parse', 'HEAD');
    const { id, wt } = await f.start();
    writeFileSync(join(wt.path, 'tracked'), taskLines);
    const before = scenario === 'identical' ? taskLines : scenario === 'conflict'
      ? originalLines.replace('line 2\n', 'my change\n') : userEdit(originalLines);
    if (scenario === 'partial') {
      writeFileSync(file, 'staged selection');
      f.git(f.repo, 'add', 'tracked');
    }
    writeFileSync(file, before);
    if (scenario === 'fully staged') f.git(f.repo, 'add', 'tracked');
    const index = readFileSync(join(f.repo, '.git/index'));
    f.finish(id);
    const { result } = await f.post(id);
    assert.equal(result.reason, 'checkout_conflict: tracked');
    assert.equal(result.stage, 'awaiting_decision');
    assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), head);
    assert.equal(existsSync(join(f.repo, 'fixture.txt')), false);
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.deepEqual(readFileSync(join(f.repo, '.git/index')), index);
    assert.equal(readFileSync(join(wt.path, 'tracked'), 'utf8'), taskLines);
    assert.equal(f.git(f.repo, 'for-each-ref', 'refs/octopus/checkout-backups'), '');
  });
}

test('new receipts offer revert only, while legacy merged-file backups remain recoverable', async t => {
  const f = fixture(t);
  const { id } = await f.start();
  f.finish(id);
  const { result } = await f.post(id);
  assert.equal(result.status, 'merged');
  assert.equal((await f.decide(result, 'restore_backups')).status, 409);
  const tree = f.tools.tracker.get(id)!.worktree!;
  const old = join(f.stateDir, 'old-copy');
  writeFileSync(old, 'saved user edit\n');
  const blob = f.git(f.repo, 'hash-object', '-w', old);
  const receipt = structuredClone(tree.agentMerge!);
  const row = receipt.checkoutSync!.files[0]!;
  row.result = 'merged';
  row.before = { mode: '100644', blob };
  f.tools.tracker.updateWorktree(id, { ...tree, agentMerge: receipt });
  const file = join(f.repo, 'fixture.txt');
  writeFileSync(file, 'subsequent edits');
  assert.match((await f.decide(result, 'restore_backups')).error, /checkout_conflict/);
  writeFileSync(file, 'fixture text\n');
  assert.ok((await f.decide(result, 'restore_backups')).item.backupsRestored);
  assert.equal(readFileSync(file, 'utf8'), 'saved user edit\n');
  assert.equal(f.git(f.repo, 'diff', '--cached'), '');
});

test('an unoccupied main advances without touching the selected feature branch or index', async t => {
  const f = fixture(t);
  f.git(f.repo, 'switch', '-qc', 'feature');
  const { id } = await f.start();
  writeFileSync(join(f.repo, 'fixture.txt'), 'feature edit');
  f.git(f.repo, 'add', 'fixture.txt');
  const index = readFileSync(join(f.repo, '.git/index'));
  f.finish(id);
  const { result } = await f.post(id);
  assert.equal(result.checkoutSync.checkout, null);
  assert.equal(f.git(f.repo, 'show', 'main:fixture.txt'), 'fixture text');
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
  assert.equal(f.git(f.repo, 'branch', '--show-current'), 'feature');
  assert.deepEqual(readFileSync(join(f.repo, '.git/index')), index);
  assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8'), 'feature edit');
});

test('linked checkout holding main receives the update and the source checkout stays on its branch', async t => {
  const f = fixture(t);
  const { id } = await f.start();
  f.git(f.repo, 'switch', '-qc', 'source');
  const linked = join(f.stateDir, 'linked-main');
  f.git(f.repo, 'worktree', 'add', linked, 'main');
  f.mock.additionalWritableRoots.push(linked);
  f.finish(id);
  const { result } = await f.post(id);
  assert.equal(result.checkoutSync.checkout, linked);
  assert.equal(readFileSync(join(linked, 'fixture.txt'), 'utf8'), 'fixture text\n');
  assert.equal(f.git(linked, 'status', '--porcelain'), '');
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
  assert.ok(!existsSync(join(f.repo, 'fixture.txt')));
});

test('maintenance resumes journal after ref move with original index and bytes', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  f.finish(id);
  f.git(wt.path, 'add', '.');
  f.git(wt.path, 'commit', '-qm', 'reviewed candidate');
  const commit = f.git(wt.path, 'rev-parse', 'HEAD');
  const journal = join(f.stateDir, 'crash-receipt.json');
  const module = new URL('../src/adapter/dsh/checkout-sync.ts', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { advanceTarget } from ${JSON.stringify(module)};
    import { writeFileSync } from 'node:fs';
    import { execFileSync } from 'node:child_process';
    const [repo, head, commit, journal] = process.argv.slice(1);
    await advanceTarget(repo, 'main', head, commit, () => {
      const live = execFileSync('git', ['rev-parse', 'main'], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
      if (live.toString().trim() === commit) process.exit(71);
    }, { authorizeCheckout() {}, record(plan) { writeFileSync(journal, JSON.stringify(plan)); } });
  `, f.repo, f.base, commit, journal], { stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(child.status, 71, child.stderr.toString());
  assert.equal(existsSync(join(f.repo, 'fixture.txt')), false);
  assert.equal(f.git(f.repo, 'ls-files', 'fixture.txt'), '');
  f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: { turn: 1, batchId: 'recovery', plannedCommit: commit,
    policyVersion: MERGE_POLICY_VERSION, checkoutSync: JSON.parse(readFileSync(journal, 'utf8')),
    status: 'processing', stage: 'syncing_checkout' } });
  const restored = f.build();
  await restored.runScheduledWorktreeMaintenance();
  await restored.runScheduledWorktreeMaintenance();
  assert.equal(restored.tracker.get(id)?.worktree?.agentMerge?.reason, 'recovered_commit');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), commit);
  assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8'), 'fixture text\n');
  assert.equal(f.git(f.repo, 'status', '--porcelain'), '');
  assert.equal(f.calls(), 0);
});

test('a synced baseline does not authorize overwriting a dirty path even when only the agent delta would be committed', async t => {
  const f = fixture(t);
  writeFileSync(join(f.repo, 'tracked'), originalLines);
  f.git(f.repo, 'add', '.');
  f.git(f.repo, 'commit', '-qm', 'initial text');
  writeFileSync(join(f.repo, 'tracked'), userEdit(originalLines));
  const clean = await f.start('clean');
  assert.equal(clean.wt.omittedDirtyFiles, 1);
  assert.equal(readFileSync(join(clean.wt.path, 'tracked'), 'utf8'), originalLines);
  f.local.worktreeSyncUncommitted = true;
  const dirty = await f.start('dirty');
  assert.equal(dirty.wt.syncedDirtyFiles, 1);
  writeFileSync(join(dirty.wt.path, 'tracked'), userEdit(taskLines));
  f.finish(dirty.id);
  const { result } = await f.post(dirty.id);
  assert.equal(result.reason, 'checkout_conflict: tracked');
  assert.equal(f.git(f.repo, 'show', 'main:tracked'), originalLines.trim());
  assert.equal(readFileSync(join(f.repo, 'tracked'), 'utf8'), userEdit(originalLines));
  assert.equal(readFileSync(join(dirty.wt.path, 'tracked'), 'utf8'), userEdit(taskLines));
});


test('new changed completions and simultaneous clicks persist once, busy and unloaded owners resume on idle', async t => {
  const f = fixture(t);
  const old = await f.start('old', 'old');
  f.finish(old.id);
  f.local.worktreeAutoAgentMerge = true;
  f.owner.status = 'running';
  const fresh = await f.start('new', 'new');
  f.tools.tracker.updateMeta(fresh.id, { evidence: { changedFiles: ['new'] } });
  f.finish(fresh.id);
  assert.ok(f.tools.tracker.get(fresh.id)?.worktree?.agentMerge?.automatic);
  const empty = await f.start('empty');
  f.tools.tracker.updateMeta(empty.id, { evidence: { changedFiles: [] } });
  f.finish(empty.id);
  const failed = await f.start('failed');
  f.tools.tracker.updateMeta(failed.id, { evidence: { changedFiles: ['fixture.txt'] } });
  f.tools.tracker.finish(failed.id, { phase: 'failed' });
  for (const { id } of [old, empty, failed]) assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge, undefined);
  const first = f.tools.tracker.get(fresh.id)!.worktree!.agentMerge!;
  const [a, b] = await Promise.all([f.batch(), f.batch()]);
  assert.deepEqual(a, b);
  assert.equal(a.items.find((r: SmartMergeItem) => r.runId === fresh.id).batchId, first.batchId);
  assert.deepEqual(f.notices, []);
  f.tools.stopMaintenanceTimers();
  f.mock.ownerOpen = false;
  const restored = f.build();
  f.local.worktreeAutoAgentMerge = false;
  await restored.runScheduledWorktreeMaintenance();
  assert.deepEqual(f.notices, []);
  f.owner.status = 'idle';
  f.mock.ownerOpen = true;
  await restored.runScheduledWorktreeMaintenance();
  assert.equal(f.notices.length, 1);
  assert.equal(f.notices[0]?.source.kind, 'octopus-root-review');
  assert.doesNotMatch(JSON.stringify(f.notices[0]), /untrusted worker claim/);
  await Promise.all([restored.routeActions().smartMerge!('owner'), restored.routeActions().smartMerge!('owner')]);
  assert.equal(f.notices.length, 2);
  const pin = await f.inspect(fresh.id, restored);
  await restored.reviewWorktrees(f.owner as never, 'covered', [pin], 'Main implements the request via revised code');
  assert.equal(restored.tracker.get(fresh.id)?.worktree?.acknowledgedWithoutProof, true);
  assert.ok(existsSync(fresh.wt.path));
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
  await assert.rejects(restored.reviewWorktrees(f.owner as never, 'integrate', [pin]), /decision_stale/);
  const again = f.build();
  assert.ok(!(await again.routeActions().smartMerge!('owner')).items.some(item => item.runId === fresh.id));
  assert.equal(f.calls(), 0);
});
