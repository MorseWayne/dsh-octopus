import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import SandboxPolicy, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy';
import { NativeHarness } from './helpers.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { runDetailPath } from './run-store-fixture.ts';
import { fixture } from './fixtures/agent-merge.ts';
import { verifyPublishedPlan } from '../src/adapter/dsh/checkout-sync.ts';
import { verificationBase } from '../src/adapter/dsh/manual-merge.ts';
import { createLocalAgentWorktree } from '../src/adapter/dsh/local-agent-worktree.ts';
import { LocalAgentWorktreeMaintenance } from '../src/adapter/dsh/local-agent-worktree-maintenance.ts';

const DAY = 86_400_000;

test('one daily claim covers concurrent triggers and restarts, independent of checkout recovery', async t => {
  const f = fixture(t);
  const maintenance = f.tools['maintenance'];
  const recover = t.mock.method(maintenance, 'recoverCheckouts', async () => {});
  const inventory = t.mock.method(f.tools.tracker, 'worktreeInventory');
  const now = Date.now();
  const restart = f.build();
  const other = t.mock.method(restart.tracker, 'worktreeInventory');
  await Promise.all([f.tools, f.tools, restart].map(host => host.runScheduledWorktreeMaintenance(now)));
  assert.equal(inventory.mock.callCount() + other.mock.callCount(), 1);
  const next = f.build();
  const scans = t.mock.method(next.tracker, 'worktreeInventory');
  await next.runScheduledWorktreeMaintenance(now);
  assert.equal(scans.mock.callCount(), 0);
  await next.runScheduledWorktreeMaintenance(now + DAY);
  assert.equal(scans.mock.callCount(), 1);
  maintenance.startMaintenanceTimers();
  maintenance.stopMaintenanceTimers();
  assert.equal(recover.mock.callCount(), 1);
});

test('the creation trigger is deferred, coalesced and cancelled at shutdown', async t => {
  const f = fixture(t);
  const maintenance = f.tools['maintenance'];
  const sweep = t.mock.method(maintenance, 'runScheduledWorktreeMaintenance', async () => ({ cleaned: [], reconciled: 0 }));
  maintenance.scheduleMaintenance();
  maintenance.scheduleMaintenance();
  assert.equal(sweep.mock.callCount(), 0);
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(sweep.mock.callCount(), 1);
  maintenance.scheduleMaintenance();
  maintenance.stopMaintenanceTimers();
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(sweep.mock.callCount(), 1);
});

for (const via of ['tool', 'manual', 'cold'] as const) {
  test('verified ' + via + ' squash survives until merge TTL and retains the original receipt', async t => {
    const f = fixture(t);
    const { wt, id, member } = await f.start();
    f.finish(id);
    const published = via === 'tool'
      ? await f.tools.reviewWorktrees(f.owner as never, 'merge', [member])
      : await f.publish([member]);
    assert.ok(published.commit, JSON.stringify(published));
    const merged = f.tools.tracker.get(id)!.worktree!;
    assert.ok(merged.mergedAt);
    assert.ok(existsSync(wt.path));
    if (via === 'cold') {
      const path = join(f.stateDir, 'local-agent-runs.json');
      const manifest = JSON.parse(readFileSync(path, 'utf8'));
      manifest.runs.find((r: { runId: string }) => r.runId === id).savedSession =
        f.tools.tracker.sessions().find(r => r.runId === id);
      writeFileSync(path, JSON.stringify(manifest));
    }
    const host = f.build();
    if (via === 'cold') assert.equal(host.tracker.get(id), undefined);
    f.local.worktreeAutoCleanDays = 0;
    assert.deepEqual((await host.runScheduledWorktreeMaintenance(merged.mergedAt + 30 * DAY)).cleaned, []);
    f.local.worktreeAutoCleanDays = 2;
    assert.deepEqual((await host.runScheduledWorktreeMaintenance(merged.mergedAt + DAY)).cleaned, []);
    assert.ok(existsSync(wt.path));
    assert.deepEqual((await host.runScheduledWorktreeMaintenance(merged.mergedAt + 2 * DAY)).cleaned, ['test'], f.warnings.join('\n'));
    assert.equal(existsSync(wt.path), false);
    assert.equal(f.git(f.repo, 'rev-parse', wt.branch), merged.mergedSourceCommit);
    assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), published.commit);
    const stored = f.build().tracker.sessionWorktree(id)!;
    assert.equal(stored.mergedAt, merged.mergedAt);
    assert.equal(stored.agentMerge?.cleanup, 'removed');
    assert.equal(stored.mergeCommit, published.commit);
    assert.ok(stored.directoryRemovedAt);
  });
}

test('a merged batch retains new edits, ignored files, changed branches and untrusted receipts', async t => {
  const f = fixture(t);
  const tasks = [];
  for (const name of ['edited', 'ignored', 'committed', 'invalid', 'reader', 'queued']) {
    const task = await f.start(name, name);
    f.finish(task.id);
    tasks.push(task);
  }
  const result = await f.publish(tasks.map(task => task.member));
  assert.ok(result.commit);
  const [edited, ignored, committed, invalid, reader, queued] = tasks;
  writeFileSync(join(edited!.wt.path, 'edited'), 'changed');
  writeFileSync(join(ignored!.wt.path, 'private'), 'ignored');
  f.git(committed!.wt.path, 'commit', '--allow-empty', '-qm', 'new');
  const tracker = f.tools.tracker;
  const marked = tracker.get(invalid!.id)!.worktree!;
  tracker.updateWorktree(invalid!.id, { ...marked, agentMerge: undefined });
  tracker.start({ sessionId: f.owner.id, readOnly: true, background: true, category: 'deep',
    description: 'reader', cwd: join(reader!.wt.path, 'nested'), inspectsRunId: reader!.id });
  tracker.enqueuePrompt(queued!.id, { prompt: 'continue' });
  tracker.setQueuePaused(queued!.id, true);
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(Date.now() + 9 * DAY)).cleaned, []);
  for (const { wt } of tasks) {
    assert.ok(existsSync(wt.path), wt.path);
    assert.ok(f.git(f.repo, 'branch', '--list', wt.branch));
  }
  assert.equal(readFileSync(join(ignored!.wt.path, 'private'), 'utf8'), 'ignored');
});

test('external merge starts retention at detection and requires fresh Git proof even with an old task', async t => {
  const f = fixture(t);
  const { wt, id } = await f.start();
  f.git(wt.path, 'add', '.');
  f.git(wt.path, 'commit', '-qm', 'worker');
  f.finish(id);
  f.git(f.repo, 'merge', '--no-ff', '-m', 'integrated', wt.branch);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 20 * DAY);
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance()).cleaned, []);
  const merged = f.tools.tracker.get(id)!.worktree!;
  assert.equal(merged.mergedAt, now + 20 * DAY);
  assert.equal(merged.mergedVia, 'external');
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(now + 26 * DAY)).cleaned, []);
  assert.ok(existsSync(wt.path));
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(now + 27 * DAY)).cleaned, ['test']);
  assert.equal(existsSync(wt.path), false);
  assert.equal(f.git(f.repo, 'branch', '--list', wt.branch), '');
  assert.equal(f.tools.tracker.sessionWorktree(id)?.mergedAt, merged.mergedAt);
  assert.ok(f.tools.tracker.sessionWorktree(id)?.directoryRemovedAt);
});

test('a reverted external merge, a new commit and unknown status cannot grant deletion', async t => {
  const f = fixture(t);
  const tasks = [];
  for (const name of ['late', 'undone', 'fake']) {
    const { wt, id } = await f.start(name, name);
    f.git(wt.path, 'add', '.');
    f.git(wt.path, 'commit', '-qm', name);
    f.finish(id);
    tasks.push(wt);
    if (name === 'fake') {
      f.tools.tracker.updateWorktree(id, { ...wt, status: 'merged', mergedVia: 'ui', mergedAt: 1,
        mergeCommit: f.git(f.repo, 'rev-parse', 'HEAD'), mergedSourceCommit: f.git(wt.path, 'rev-parse', 'HEAD') });
      continue;
    }
    f.git(f.repo, 'merge', '--no-ff', '-m', 'merged', wt.branch);
    await f.tools.reconcileSingleRun(id);
    assert.equal(f.tools.tracker.sessionWorktree(id)?.status, 'merged');
    if (name === 'late') f.git(wt.path, 'commit', '--allow-empty', '-qm', 'post-merge');
    else f.git(f.repo, 'revert', '--no-edit', '-m', '1', 'HEAD');
  }
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(Date.now() + 8 * DAY)).cleaned, []);
  for (const wt of tasks) assert.ok(existsSync(wt.path) && f.git(f.repo, 'branch', '--list', wt.branch));
});

test('closed DSH sessions use the persisted sandbox mode and original binding after restart', async t => {
  const f = fixture(t);
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  h.fibers.push(await h.ctx.plugin(SandboxPolicy, { mode: 'workspace-write', workspaceRoot: h.directory }));
  const repo = join(h.directory, 'repo');
  cpSync(f.repo, repo, { recursive: true });
  const build = () => new LocalAgentTools(h.ctx, { config: createDefaultRoutingConfig, root: () => true }, { stateDir: f.stateDir });
  const tools = build();
  for (const mode of ['workspace-write', 'read-only'] as const) {
    const owner = await h.lead();
    const worktree = await createLocalAgentWorktree(repo, mode, join(f.stateDir, 'worktrees'));
    const id = tools.tracker.start({ sessionId: owner.id, background: true, readOnly: false, category: 'deep',
      description: 'history', worktree });
    tools.tracker.finish(id, { phase: 'completed' });
    tools.stopMaintenanceTimers();
    setSandboxMode(owner.session, mode);
    await h.handles.pop()!.dispose();
    assert.equal(h.ctx.agents.get(owner.id), undefined);
    assert.equal(h.ctx.sessions.get(owner.id), undefined);
    const data = await h.ctx.sessionData.open(owner.id, { mode: 'read' });
    assert.equal(data.getStates(['sandboxMode']).states.sandboxMode, mode);
  }
  await tools.tracker.dispose();
  const restarted = build();
  const result = await restarted.runScheduledWorktreeMaintenance(Date.now() + 8 * DAY);
  assert.deepEqual(result.cleaned, ['workspace-write']);
  assert.ok(existsSync(join(f.stateDir, 'worktrees', 'read-only')));
  assert.ok(f.git(repo, 'branch', '--list', 'octopus/read-only'));
});

test('disabled maintenance, revoked permissions and a last-minute TTL change fail closed', async t => {
  const f = fixture(t);
  const { wt, id } = await f.start();
  rmSync(join(wt.path, 'fixture.txt'));
  f.finish(id);
  const old = new Date(Date.now() - 90 * DAY);
  utimesSync(wt.path, old, old);
  const now = Date.now();
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(now)).cleaned, []);
  f.local.worktreeAutoCleanDays = 0;
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(now + 9 * DAY)).cleaned, []);
  f.local.worktreeAutoCleanDays = 7;
  f.mock.writable = false;
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(now + 9 * DAY)).cleaned, []);
  f.mock.writable = true;
  const proto = LocalAgentWorktreeMaintenance.prototype;
  const original = proto.withWorktreeWrites;
  t.mock.method(proto, 'withWorktreeWrites', function (keys, action, kind) {
    return original.call(this, keys, async () => {
      if (kind === 'background' && Array.isArray(keys) && keys.includes(f.repo) &&
          f.tools.tracker.get(id)?.worktree?.reconcileState === 'empty') f.local.worktreeAutoCleanDays = 0;
      return action();
    }, kind);
  });
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(now + 10 * DAY)).cleaned, []);
  assert.equal(f.local.worktreeAutoCleanDays, 0);
  assert.ok(existsSync(wt.path));
});

test('an expired empty orphan cannot remove hidden publication or quarantine directories', async t => {
  const f = fixture(t);
  const base = join(f.stateDir, 'worktrees');
  for (const name of ['orphan', '.manual-cleanup-test', '.opencode-publish-test']) mkdirSync(join(base, name), { recursive: true });
  const result = await f.tools.runScheduledWorktreeMaintenance(Date.now() + 8 * DAY);
  assert.deepEqual(result.cleaned, ['orphan']);
  for (const name of ['.manual-cleanup-test', '.opencode-publish-test']) assert.ok(existsSync(join(base, name)));
});

for (const change of ['unrelated', 'revert', 'rewritten', 'same file'] as const) {
  test('cleanup revalidates a later target without relaxing checkout recovery: ' + change, async t => {
    const f = fixture(t);
    const { id, wt, member } = await f.start();
    f.finish(id);
    const published = await f.publish([member]);
    const plan = f.tools.tracker.sessionWorktree(id)!.agentMerge!.checkoutSync!;
    if (change === 'revert') f.git(f.repo, 'revert', '--no-edit', published.commit);
    else if (change === 'rewritten') {
      const rewritten = f.git(f.repo, 'commit-tree', 'HEAD^{tree}', '-p', f.base, '-m', 'unrelated history');
      f.git(f.repo, 'update-ref', 'refs/heads/main', rewritten, published.commit);
    } else {
      writeFileSync(join(f.repo, change === 'unrelated' ? 'later' : 'fixture.txt'), 'later');
      f.git(f.repo, 'add', '.');
      f.git(f.repo, 'commit', '-qm', 'later');
    }
    const tip = f.git(f.repo, 'rev-parse', 'main');
    await assert.rejects(verifyPublishedPlan(f.repo, plan), /target_changed/);
    if (change === 'unrelated') assert.equal(await verifyPublishedPlan(f.repo, plan, false, true), tip);
    else await assert.rejects(verifyPublishedPlan(f.repo, plan, false, true), /target_changed/);
    const res = await f.tools.runScheduledWorktreeMaintenance(Date.now() + 8 * DAY);
    assert.deepEqual(res.cleaned, change === 'unrelated' ? ['test'] : [], JSON.stringify(f.warnings));
    assert.equal(existsSync(wt.path), change !== 'unrelated');
    assert.equal(f.git(f.repo, 'rev-parse', wt.branch), f.base);
    assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), tip);
  });
}

async function publishedVerification(t: TestContext, names = ['test'], checksToRun = ['verify']) {
  const f = fixture(t);
  const tracker = f.tools.tracker;
  const title = 'Batch';
  const tasks = [];
  for (const name of names) {
    const task = await f.start(name, name + '.txt');
    tracker.updateMeta(task.id, { deliveryGroup: title });
    f.finish(task.id);
    tasks.push(task);
  }
  const members = tasks.map(task => task.member);
  const targetRef = 'refs/heads/main';
  const ready = await f.request({ action: 'preflight', members, targetRef, strategy: 'squash',
    deliveryGroup: title, commitMessage: 'Publish batch' });
  assert.ok(ready.ok, JSON.stringify(ready));
  const worktreeBaseDir = join(f.stateDir, 'worktrees');
  const base = await verificationBase(f.tools.manualHost(worktreeBaseDir), members, targetRef, ready.candidateTree, f.base);
  const checks = [];
  for (const name of checksToRun) {
    const worktree = await createLocalAgentWorktree(f.repo, name, { worktreeBaseDir, verificationBase: base });
    const runId = tracker.start({ sessionId: f.owner.id, background: true, agent: 'codex', category: 'deep', description: 'Test',
      worktree, requireTaskReport: true, readOnly: false, evidence: { changedFiles: [], writeBoundary: 'worktree' },
      verification: { group: title, sources: tasks.map(task => task.id), sourceTurns: tasks.map(() => 1), tree: ready.candidateTree, head: f.base,
        targetRef, repoId: base.repoId, candidateCommit: base.commit } });
    tracker.finish(runId, { phase: 'completed', response: '```task-report\n' + JSON.stringify({
      runId, turn: 1, outcome: 'completed', summary: 'ok', changedFiles: [], evidence: ['node --test'], gaps: [],
    }) + '\n```' });
    f.tools.stopMaintenanceTimers();
    if (name === 'dirty') writeFileSync(join(worktree.path, 'private'), 'keep');
    checks.push({ ...worktree, runId });
  }
  const published = await f.request({ ...ready.plan, action: 'commit' });
  assert.ok(published.ok, JSON.stringify(published));
  return { f, tasks, checks, tracker };
}

test('a published verification checkout needs its own expired task and matching delivery proof', async t => {
  const { f, checks, tasks, tracker } = await publishedVerification(t, ['test'], ['verify', 'dirty']);
  const id = tasks[0]!.id;
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance()).cleaned, []);
  assert.ok(checks.every(w => existsSync(w.path)));
  f.git(f.repo, 'commit', '--allow-empty', '-qm', 'advance');
  const result = await f.tools.runScheduledWorktreeMaintenance(Date.now() + 8 * DAY);
  assert.ok(result.cleaned.includes('verify'), JSON.stringify(tracker.sessionWorktree(id)?.agentMerge?.manual?.delivery));
  assert.equal(existsSync(checks[0]!.path), false);
  assert.equal(readFileSync(join(checks[1]!.path, 'private'), 'utf8'), 'keep');
});

function evictSource(tracker: LocalAgentTools['tracker'], cold: string) {
  for (let i = 0; i < 45 && tracker.get(cold); i++) {
    const id = tracker.start({ background: true, readOnly: true, category: 'deep', description: 'evict oldest' });
    tracker.finish(id, { phase: 'completed' });
  }
  tracker.flushToDisk();
  assert.equal(tracker.get(cold), undefined);
}

test('a cold source and a hot peer retain edits while the verification and both receipts are settled', async t => {
  const { f, tasks, checks, tracker } = await publishedVerification(t, ['cold', 'hot']);
  for (const { wt } of tasks) writeFileSync(join(wt.path, 'keep'), 'post-merge');
  const cold = tasks[0]!.id;
  evictSource(tracker, cold);
  assert.ok(tracker.get(tasks[1]!.id));
  f.mock.ownerOpen = false;
  const host = f.build();
  assert.equal(host.tracker.get(cold), undefined);
  assert.deepEqual((await host.runScheduledWorktreeMaintenance(Date.now() + 8 * DAY)).cleaned, ['verify']);
  assert.equal(existsSync(checks[0]!.path), false);
  assert.equal(f.git(f.repo, 'branch', '--list', checks[0]!.branch), '');
  const restored = f.build().tracker;
  assert.equal(restored.get(cold), undefined);
  assert.equal(restored.sessionWorktree(checks[0]!.runId)?.status, 'discarded');
  for (const { wt, id } of tasks) {
    assert.equal(readFileSync(join(wt.path, 'keep'), 'utf8'), 'post-merge');
    const receipt = restored.sessionWorktree(id)?.agentMerge;
    assert.equal(receipt?.manual?.delivery?.checks[0]?.status, 'removed');
    assert.deepEqual(restored.turnResult(id, 1, true)?.agentMerge, receipt);
  }
});

test('a failed batch manifest write leaves both hot and cold turn receipts unchanged', async t => {
  const { f, tasks, tracker } = await publishedVerification(t, ['cold', 'hot'], ['dirty']);
  for (const { wt } of tasks) writeFileSync(join(wt.path, 'keep'), 'post-merge');
  const [cold, hot] = tasks.map(r => r.id);
  evictSource(tracker, cold!);
  const host = f.build();
  const before = tasks.map(r => host.tracker.sessionWorktree(r.id)!.agentMerge);
  const store = host.tracker['store']!;
  const commit = store.commit.bind(store);
  let failed = false;
  t.mock.method(store, 'commit', (...args: Parameters<typeof commit>) => {
    if (args[0].has(cold!) && args[0].has(hot!)) {
      failed = true;
      throw new Error('receipt_persistence_failed');
    }
    return commit(...args);
  });
  assert.deepEqual((await host.runScheduledWorktreeMaintenance(Date.now() + 8 * DAY)).cleaned, []);
  assert.ok(failed);
  for (const current of [host.tracker, f.build().tracker]) {
    assert.deepEqual(tasks.map(r => current.sessionWorktree(r.id)?.agentMerge), before);
    assert.deepEqual(tasks.map(r => current.turnResult(r.id, 1, true)?.agentMerge), before);
  }
});

test('a verification can outlive its source checkout and use its cold receipt on the next sweep', async t => {
  const { f, tasks, checks, tracker } = await publishedVerification(t, ['source'], ['dirty']);
  const { id, wt } = tasks[0]!;
  const now = Date.now();
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(now + 8 * DAY)).cleaned, ['source']);
  assert.equal(existsSync(wt.path), false);
  evictSource(tracker, id);
  rmSync(join(checks[0]!.path, 'private'));
  const host = f.build();
  assert.ok(!host.tracker.worktreeInventory().runs.some(r => r.runId === id));
  assert.deepEqual((await host.runScheduledWorktreeMaintenance(now + 9 * DAY)).cleaned, ['dirty']);
  const receipt = f.build().tracker.sessionWorktree(id)?.agentMerge;
  assert.equal(receipt?.cleanup, 'removed');
  assert.equal(receipt.manual?.delivery?.checks[0]?.status, 'removed');
});

test('a cold source with a mismatched turn receipt cannot release the verification', async t => {
  const { f, tasks, checks, tracker } = await publishedVerification(t);
  const { id, wt } = tasks[0]!;
  writeFileSync(join(wt.path, 'keep'), 'post-merge');
  const path = join(f.stateDir, 'local-agent-runs.json');
  evictSource(tracker, id);
  const file = runDetailPath(path, id);
  const shard = JSON.parse(readFileSync(file, 'utf8'));
  delete shard.turnIndex[0].agentMerge;
  writeFileSync(file, JSON.stringify(shard));
  const host = f.build();
  assert.equal(host.tracker.get(id), undefined);
  assert.deepEqual((await host.runScheduledWorktreeMaintenance(Date.now() + 8 * DAY)).cleaned, []);
  assert.ok(existsSync(checks[0]!.path) && f.git(f.repo, 'branch', '--list', checks[0]!.branch));
});

for (const late of [false, true]) {
  test('verification retains a clean in-progress Git merge ' + (late ? 'after ref preparation' : 'before cleanup'), async t => {
    const { f, tasks, checks, tracker } = await publishedVerification(t);
    writeFileSync(join(tasks[0]!.wt.path, 'keep'), 'post-merge');
    const check = checks[0]!;
    const sibling = f.git(check.path, 'commit-tree', 'HEAD^{tree}', '-p', f.base, '-m', 'concurrent');
    const merge = () => f.git(check.path, 'merge', '--no-commit', '--no-ff', sibling);
    if (late) {
      const lock = join(f.repo, '.git', 'refs', 'heads', check.branch + '.lock');
      const original = tracker.assertCleanupOwner;
      let started = false;
      t.mock.method(tracker, 'assertCleanupOwner', function (...args) {
        if (!started && args[0].runId === check.runId && existsSync(lock)) {
          started = true;
          merge();
        }
        return original.apply(this, args);
      });
    } else merge();
    const now = Date.now();
    assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(now + 8 * DAY)).cleaned, []);
    assert.equal(f.git(check.path, 'rev-parse', 'MERGE_HEAD'), sibling);
    assert.equal(f.git(check.path, 'status', '--porcelain'), '');
    assert.equal(f.git(f.repo, 'rev-parse', check.branch), check.baseCommit);
    assert.equal(tracker.sessionWorktree(check.runId)?.status, 'active');
    f.git(check.path, 'merge', '--abort');
    assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(now + 9 * DAY)).cleaned, ['verify']);
  });
}

test('a real cache eviction keeps an old directory tied to the recent task end', async t => {
  const f = fixture(t);
  const worktree = await createLocalAgentWorktree(f.repo, 'evicted', join(f.stateDir, 'worktrees'));
  const tracker = f.tools.tracker;
  const input = { background: true, readOnly: true, category: 'deep', description: 'unbound' };
  const id = tracker.start({ ...input, worktree });
  tracker.finish(id, { phase: 'completed' });
  f.tools.stopMaintenanceTimers();
  const old = new Date(Date.now() - 20 * DAY);
  utimesSync(worktree.path, old, old);
  for (let i = 0; i < 45; i++) tracker.finish(tracker.start(input), { phase: 'completed' });
  tracker.flushToDisk();
  assert.equal(tracker.get(id), undefined);
  assert.ok(tracker.worktreeInventory().cold.has(id));
  const host = f.build();
  assert.deepEqual((await host.runScheduledWorktreeMaintenance()).cleaned, []);
  assert.ok(existsSync(worktree.path));
  assert.deepEqual((await host.runScheduledWorktreeMaintenance(Date.now() + 8 * DAY)).cleaned, ['evicted']);
  assert.equal(host.tracker.sessionWorktree(id)?.reconcileState, 'empty');
});

test('a verified legacy agent squash retains the worker branch and refuses a missing publication plan', async t => {
  const f = fixture(t);
  const { wt, id, member } = await f.start();
  f.git(wt.path, 'add', '.');
  f.git(wt.path, 'commit', '-qm', 'worker');
  const worker = f.git(wt.path, 'rev-parse', 'HEAD');
  f.finish(id);
  const result = await f.publish([member]);
  assert.ok(result.commit);
  // Reuse the Git publication and remove the modern manual-only proof and marker.
  const merged = f.tools.tracker.sessionWorktree(id)!;
  const { manual, ...receipt } = merged.agentMerge!;
  assert.ok(manual);
  const { retentionPath } = await import('../src/adapter/dsh/worktree/manual-ops.ts');
  rmSync(retentionPath(join(f.stateDir, 'worktrees'), wt.path, wt.directoryIdentity!), { recursive: true });
  const legacy = { ...merged, mergedVia: 'agent' as const, agentMerge: receipt };
  const { checkoutSync, ...incomplete } = receipt;
  assert.ok(checkoutSync);
  f.tools.tracker.updateWorktree(id, { ...legacy, agentMerge: incomplete });
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(Date.now() + 8 * DAY)).cleaned, []);
  assert.ok(existsSync(wt.path));
  f.tools.tracker.updateWorktree(id, legacy);
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(Date.now() + 9 * DAY)).cleaned, ['test']);
  assert.equal(f.git(f.repo, 'rev-parse', wt.branch), worker);
  assert.ok(f.tools.tracker.sessionWorktree(id)?.directoryRemovedAt);
});

test('late ignored content after preview aborts a verified cleanup and keeps the source ref', async t => {
  const f = fixture(t);
  const { wt, id, member } = await f.start();
  f.finish(id);
  assert.ok((await f.publish([member])).commit);
  const original = f.tools.tracker.assertCleanupOwner;
  const file = join(wt.path, 'private');
  t.mock.method(f.tools.tracker, 'assertCleanupOwner', function (...args) {
    if (!existsSync(file) && existsSync(wt.path)) writeFileSync(file, 'new ignored file');
    return original.apply(this, args);
  });
  assert.deepEqual((await f.tools.runScheduledWorktreeMaintenance(Date.now() + 8 * DAY)).cleaned, []);
  assert.equal(readFileSync(file, 'utf8'), 'new ignored file');
  assert.equal(f.git(f.repo, 'rev-parse', wt.branch), f.base);
});
