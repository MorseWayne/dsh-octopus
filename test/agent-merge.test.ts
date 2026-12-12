import { MERGE_POLICY_VERSION } from '../src/adapter/dsh/smart-merge.ts';
import { failedTestName, type CheckRunner } from '../src/adapter/dsh/final-code-checks.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, closeSync, openSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import { LocalAgentTools, type LocalAgentRunner } from '../src/adapter/dsh/local-agent-tools.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { localAgentSmartMergeRoute, localAgentSmartMergeDecisionRoute } from '../src/adapter/dsh/local-agent-run-routes.ts';
import { createLocalAgentWorktree } from '../src/adapter/dsh/local-agent-worktree.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig, parseLocalAgentsConfig } from '../src/core/local-agents.ts';

import type { SmartMergeDecision, SmartMergeItem } from '../src/core/local-agent-runs.ts';

function fixture(t: TestContext, repair?: LocalAgentRunner, checkScript?: CheckRunner) {
  const root = mkdtempSync(join(tmpdir(), 'octopus-review-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), stateDir = join(root, 'state');
  mkdirSync(repo);
  function git(cwd: string, ...args: string[]) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  }
  git(repo, 'init', '-qb', 'main');
  git(repo, 'config', 'user.name', 'fixture');
  git(repo, 'config', 'user.email', 'fixture@local');
  writeFileSync(join(repo, '.gitignore'), 'private\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  const base = git(repo, 'rev-parse', 'HEAD');
  const cfg = createDefaultRoutingConfig();
  const local = cfg.localAgents = createDefaultLocalAgentsConfig();

  const notices: { source: { kind: string }; content: unknown }[] = [];
  const owner = { id: 'owner', options: {}, session: { id: 'owner' }, status: 'idle', whenIdle: async () => {}, followup(message: never) { notices.push(message); } };
  let calls = 0;
  const mock = { additionalWritableRoots: [] as string[], ownerOpen: true, authorized: true, writable: true };
  const ctx = { agents: { get: (id: string) => id === owner.id && mock.ownerOpen ? owner : undefined },
    get: () => ({ resolve: () => ({ mode: mock.writable ? 'workspace-write' : 'read-only', workspaceRoot: repo, additionalWritableRoots: mock.additionalWritableRoots }) }),
    llm: { prepareCall() { calls++; throw new Error('unexpected background review'); } }, logger: { warn() {} },
  };
  const build = () => new LocalAgentTools(ctx as never, { config: () => cfg, root: () => mock.authorized }, {
    ...(repair && { runner: repair, discovery: new LocalAgentDiscovery({ probeFn: async id => ({
      id, label: id, command: id, available: true, enabled: true, models: [], probedAt: 1,
    }) }) }),
    checkScript: checkScript ?? (async (path, _args, script) => {
      assert.notEqual(path, repo);
      const log = join(root, 'npm-output');
      const fd = openSync(log, 'w');
      try {
        const result = spawnSync('npm', ['run', script], { cwd: path, env: { ...process.env,
          npm_config_cache: join(root, 'npm-cache') }, stdio: ['ignore', fd, fd] });
        if (result.error) throw result.error;
        const output = readFileSync(log, 'utf8');
        return { status: result.status === 0 ? 'passed' : 'failed', output: output.slice(-2000),
          failures: output.split('\n').map(failedTestName).filter((name): name is string => !!name) };
      } finally { closeSync(fd); }
    }),
    stateDir,
  });
  const tools = build();
  async function start(name = 'test', file = 'fixture.txt', sessionId = owner.id) {
    const wt = await createLocalAgentWorktree(repo, name, { worktreeBaseDir: join(stateDir, 'worktrees'), worktreeSyncUncommitted: local.worktreeSyncUncommitted === true });
    writeFileSync(join(wt.path, file), 'fixture text\n');
    const id = tools.tracker.start({ sessionId, readOnly: false, agent: 'codex', category: 'deep',
      prompt: 'Add fixture.txt containing fixture text.', description: 'Add fixture', background: true, worktree: wt });
    return { id, wt };
  }
  function finish(id: string) {
    tools.tracker.finish(id, { phase: 'completed', response: 'All checks passed (untrusted worker claim)' });
  }
  const route = localAgentSmartMergeRoute(tools.routeActions());
  async function request(body: unknown) {
    const res = await route.fetch(new Request('http://localhost' + route.path, { method: 'POST', body: JSON.stringify(body) }));
    return { status: res.status, ...await res.json() };
  }
  const batch = () => request({ sessionId: owner.id });

  async function inspect(id: string, host = tools) {
    const turn = host.tracker.get(id)!.turns!;
    const inspected = await host.reviewWorktrees(owner as never, 'inspect', [{ runId: id, turn }]) as { snapshot: string };
    return { runId: id, turn, snapshot: inspected.snapshot };
  }
  async function post(id: string) {
    await batch();
    const pin = await inspect(id);
    try { await tools.reviewWorktrees(owner as never, 'integrate', [pin]); }
    catch (error) {
      if (tools.tracker.get(id)!.worktree!.agentMerge!.reason !== (error as Error).message) throw error;
    }
    return { result: { runId: id, ...tools.tracker.get(id)!.worktree!.agentMerge! } };
  }
  async function decide(item: SmartMergeItem, action: SmartMergeDecision['action'], extra = {}, host = tools) {
    const decision = localAgentSmartMergeDecisionRoute(host.routeActions());
    assert.equal(decision.path, '/api/octopus/runs/smart-merge/decision');
    assert.equal(decision.auth, 'required');
    const body = { sessionId: owner.id, runId: item.runId, decisionToken: item.decisionToken,
      batchId: item.batchId, turn: item.turn, action, ...extra };
    const res = await decision.fetch(new Request('http://localhost' + decision.path, { method: 'POST', body: JSON.stringify(body) }));
    return { status: res.status, ...await res.json() };
  }
  return { decide, owner, notices, inspect, repo, stateDir, git, base, local, mock, tools, route, build, calls: () => calls, start, finish, post, batch, request };
}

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

const originalLines = Array.from({ length: 20 }, (_, i) => 'line ' + i + '\n').join('');
const taskLines = originalLines.replace('line 2\n', 'fixture text\n');
const userEdit = (s: string) => s.replace('line 17\n', 'my edit\n');

for (const scenario of ['contained', 'merge', 'conflict', 'partial'] as const) {
  test('protective checkout sync preserves ' + scenario, async t => {
    const f = fixture(t);
    const file = join(f.repo, 'tracked');
    writeFileSync(file, originalLines);
    f.git(f.repo, 'add', '.');
    f.git(f.repo, 'commit', '-qm', 'tracked text');
    const head = f.git(f.repo, 'rev-parse', 'HEAD');
    const { id, wt } = await f.start();
    writeFileSync(join(wt.path, 'tracked'), taskLines);
    const before = scenario === 'contained' ? userEdit(taskLines) : scenario === 'conflict'
      ? originalLines.replace('line 2\n', 'my change\n') : userEdit(originalLines);
    if (scenario === 'partial') {
      writeFileSync(file, 'staged selection');
      f.git(f.repo, 'add', 'tracked');
    }
    writeFileSync(file, before);
    writeFileSync(join(f.repo, 'unrelated'), 'mine');
    f.finish(id);
    const { result } = await f.post(id);
    assert.equal(readFileSync(join(f.repo, 'unrelated'), 'utf8'), 'mine');
    if (scenario === 'partial' || scenario === 'conflict') {
      assert.equal(result.reason, 'checkout_conflict: tracked');
      assert.equal(result.stage, 'awaiting_decision');
      assert.ok(!result.retryWhenIdle);
      assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), head);
      assert.equal(existsSync(join(f.repo, 'fixture.txt')), false);
      assert.equal(readFileSync(file, 'utf8'), before);
      if (scenario === 'partial') assert.equal(f.git(f.repo, 'show', ':tracked'), 'staged selection');
      return;
    }
    assert.equal(result.commit, f.git(f.repo, 'rev-parse', 'HEAD'), JSON.stringify(result));
    assert.equal(readFileSync(file, 'utf8'), userEdit(taskLines));
    assert.match(f.git(f.repo, 'diff'), /\+my edit/);
    assert.doesNotMatch(f.git(f.repo, 'diff'), /\+fixture text/);
    assert.equal(f.git(f.repo, 'diff', '--cached'), '');
    const row = result.checkoutSync.files.find((f: { path: string }) => f.path === 'tracked');
    assert.equal(row.result, scenario === 'merge' ? 'merged' : 'contained');
    if (scenario === 'merge') {
      assert.equal(f.git(f.repo, 'cat-file', 'blob', row.before.blob), before.trim());
      writeFileSync(file, 'subsequent edits');
      assert.match((await f.decide(result, 'restore_backups')).error, /checkout_conflict/);
      writeFileSync(file, userEdit(taskLines));
      assert.ok((await f.decide(result, 'restore_backups')).item.backupsRestored);
      assert.equal(readFileSync(file, 'utf8'), before);
      assert.equal(f.git(f.repo, 'diff', '--cached'), '');
    } else {
      const reverted = await f.decide(result, 'revert');
      assert.ok(reverted.ok, JSON.stringify(reverted));
      assert.equal(readFileSync(file, 'utf8'), userEdit(originalLines));
    }
  });
}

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
    import { advanceMain } from ${JSON.stringify(module)};
    import { writeFileSync } from 'node:fs';
    import { execFileSync } from 'node:child_process';
    const [repo, head, commit, journal] = process.argv.slice(1);
    await advanceMain(repo, head, commit, () => {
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

test('committed-only default and opt-in dirty baseline keep worker edits independent of main movement', async t => {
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
  assert.equal(result.status, 'merged', JSON.stringify(result));
  assert.equal(f.git(f.repo, 'show', 'main:tracked'), taskLines.trim());
  assert.equal(readFileSync(join(f.repo, 'tracked'), 'utf8'), userEdit(taskLines));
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

for (const mutation of ['source', 'target', 'permission', 'closed', 'replaced', 'regression', 'unverified'] as const)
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
  change = () => {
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
  else await assert.rejects(action);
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
    assert.equal(req.cwd, path);
    writeFileSync(join(req.cwd, 'repair'), String(attempts));
    return { durationMs: 1, response: '```task-report\n' + JSON.stringify({ runId: id, turn: attempts + 1, outcome: 'completed',
      summary: 'Added assertion', evidence: ['Updated fixture'], changedFiles: ['repair'], gaps: [] }) + '\n```' };
  });
  f.local.writePolicy = 'worktree';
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
    assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge?.repairRounds, attempts);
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
