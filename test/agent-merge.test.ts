import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { localAgentSmartMergeRoute, localAgentSmartMergeDecisionRoute } from '../src/adapter/dsh/local-agent-tracker.ts';
import { createLocalAgentWorktree } from '../src/adapter/dsh/local-agent-worktree.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig, parseLocalAgentsConfig } from '../src/core/local-agents.ts';

import type { AgentAdapter } from '../src/adapter/agents/types.ts';
import { BUILTIN_AGENT_MANIFESTS } from '../src/core/agent-adapter.ts';
import type { SmartMergeDecision, SmartMergeItem } from '../src/core/local-agent-runs.ts';

function fixture(t: TestContext, resolver?: AgentAdapter['executeTurn']) {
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
  const session = { id: 'owner' };
  const owner = { id: 'owner', options: {}, session, model: { current: () => ({ provider: 'fixture', model: 'reviewer' }) } };
  const reviews: string[][] = [];
  let calls = 0;
  const mock = {
    ownerOpen: true, authorized: true, writable: true, modelVerified: true,
    verdict: (snapshot: string) => JSON.stringify({ decision: 'approve', snapshot, evidence: '+fixture text', reason: 'The patch adds the requested fixture text.' }),
    serialize: (items: Record<string, unknown>[]) => JSON.stringify({ items }),
    propose: (hunks: Array<{ id: string }>) => JSON.stringify(hunks.map(h => [h.id, 'target\nfixture text\n'])),
    duringReview: async () => {},
  };
  const ctx = { agents: { get: (id: string) => id === owner.id && mock.ownerOpen ? owner : undefined },
    get: () => ({ resolve: () => ({ mode: mock.writable ? 'workspace-write' : 'read-only', workspaceRoot: repo }) }),
    llm: { prepareCall: async (config: object) => ({ config, async *stream(req: { purpose: string; messages: { content: { text: string }[] }[]; tools: unknown[] }) {
      calls++;
      assert.deepEqual(req.tools, []);
      if (req.purpose === 'octopus-conflict-resolution') {
        const { hunks } = JSON.parse(req.messages[0]!.content[0]!.text);
        yield { type: 'block-start', blockType: 'text', index: 0 };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: mock.propose(hunks) } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      const { items } = JSON.parse(req.messages[0]!.content[0]!.text) as {
        items: { runId: string; turn: number; snapshot: string; patch: string; hostChecks: string[] }[] };
      reviews.push(items.map(item => item.runId));
      for (const { patch, hostChecks } of items) {
        assert.match(patch, /\+fixture text/);
        assert.ok(hostChecks.includes('git diff --check passed'));
      }
      await mock.duringReview();
      const decisions = items.map(({ runId, turn, snapshot }) => ({ runId, turn, ...JSON.parse(mock.verdict(snapshot)) }));
      yield { type: 'block-start', blockType: 'text', index: 0 };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: mock.serialize(decisions) } };
      yield { type: 'finish', reason: { kind: 'stop' } };
    } }) },
    logger: { warn() {} },
  };
  const build = () => new LocalAgentTools(ctx as never, { config: () => cfg, root: () => mock.authorized }, {
    ...(resolver && { adapters: [{ manifest: BUILTIN_AGENT_MANIFESTS.agy, executeTurn: resolver,
      probe: async () => { throw new Error('unexpected discovery'); } }] }),
    stateDir, coverage: { assertReviewer: () => { if (!mock.modelVerified) throw new Error('unsupported_reviewer'); } } as never,
  });
  const tools = build();
  async function start(name = 'test', file = 'fixture.txt', sessionId = owner.id) {
    const wt = await createLocalAgentWorktree(repo, name, join(stateDir, 'worktrees'));
    writeFileSync(join(wt.path, file), 'fixture text\n');
    const id = tools.tracker.start({ sessionId, readOnly: false, ...(resolver
      ? { agent: 'agy', cliModel: 'pinned-model', accountId: 'pinned-account' } : { agent: 'codex' }), category: 'deep',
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
  async function post(id: string) {
    const reply = await batch();
    return { ...reply, result: reply.items.find((item: { runId: string }) => item.runId === id) };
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
  return { decide, repo, stateDir, git, base, local, mock, tools, route, build, calls: () => calls, start, finish, post, batch, request, reviews };
}

test('defaults, config validation and authenticated smart-merge route contract', async t => {
  const f = fixture(t);
  for (const key of ['worktreeAutoAgentMerge', 'worktreeCleanupAfterMerge'] as const) {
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

test('manual review pins full diff, merges once, retains checkout and persists the decision', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  f.finish(id);
  const [first, duplicate] = await Promise.all([f.post(id), f.post(id)]);
  assert.equal(first.result.status, 'merged', JSON.stringify(first.result));
  assert.equal(first.result.reviewer, 'fixture/reviewer');
  assert.deepEqual(first.result, duplicate.result);
  assert.equal(f.calls(), 1);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), first.result.commit);
  assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8'), 'fixture text\n');
  assert.ok(existsSync(wt.path));
  const restored = f.build();
  assert.deepEqual((await restored.routeActions().smartMerge!('owner')).items, []);
  assert.deepEqual({ runId: id, ...restored.tracker.get(id)?.worktree?.agentMerge }, first.result);
  await f.tools.runScheduledWorktreeMaintenance();
  assert.ok(existsSync(wt.path));
  assert.equal(f.tools.tracker.get(id)?.receipt?.source, 'worker');
});

test('automatic review only admits new completions; manual duplicate shares the decision and cleanup', { timeout: 8000 }, async t => {
  const f = fixture(t);
  const old = await f.start('historical', 'old.txt');
  f.finish(old.id);
  f.local.worktreeAutoAgentMerge = true;
  f.local.worktreeCleanupAfterMerge = true;
  await f.tools.runScheduledWorktreeMaintenance();
  assert.equal(f.tools.tracker.get(old.id)?.worktree?.agentMerge, undefined);
  const fresh = await f.start('fresh');
  const admitted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.mock.duringReview = async () => { admitted.resolve(); await release.promise; };
  f.finish(fresh.id);
  await admitted.promise;
  assert.equal(f.tools.tracker.get(fresh.id)?.worktree?.agentMerge?.status, 'processing');
  const duplicate = f.post(fresh.id);
  release.resolve();
  const done = await duplicate;
  assert.equal(done.result.status, 'merged', JSON.stringify(done.result));
  assert.equal(done.result.cleanup, 'removed');
  assert.deepEqual(f.reviews, [[fresh.id], [old.id]]);
  assert.ok(!existsSync(fresh.wt.path) && !existsSync(old.wt.path));
  assert.equal(f.git(f.repo, 'branch', '--list', fresh.wt.branch), '');
});

for (const mode of ['reject', 'vague', 'stale-hash', 'ungrounded', 'changed', 'dirty-target', 'validation', 'denied', 'model', 'replaced', 'failed-tool', 'late-failed-tool', 'partial', 'conflict', 'wrong-branch'] as const) {
  test('preserves work and records attention for ' + mode, async t => {
    const f = fixture(t);
    const { wt, id } = await f.start();
    f.local.worktreeCleanupAfterMerge = true;
    if (mode === 'reject') f.mock.verdict = snapshot => JSON.stringify({ decision: 'needs_attention', snapshot, evidence: '', reason: 'Missing tests' });
    if (mode === 'vague') f.mock.serialize = () => 'looks good';
    if (mode === 'ungrounded') f.mock.verdict = snapshot => JSON.stringify({ decision: 'approve', reason: 'Looks good', snapshot, evidence: 'tests passed' });
    if (mode === 'stale-hash') f.mock.verdict = () => JSON.stringify({ decision: 'approve', snapshot: 'old', evidence: '+fixture text', reason: 'approved' });
    if (mode === 'changed') f.mock.duringReview = async () => { writeFileSync(join(wt.path, 'fixture.txt'), 'new work'); };
    if (mode === 'denied') f.mock.duringReview = async () => { f.mock.writable = false; };
    if (mode === 'model') f.mock.modelVerified = false;
    if (mode === 'dirty-target') writeFileSync(join(f.repo, 'mine'), 'mine');
    if (mode === 'validation') writeFileSync(join(wt.path, 'fixture.txt'), 'fixture text  \n');
    if (mode === 'late-failed-tool') f.mock.duringReview = async () => {
      f.tools.tracker.upsertTranscript(id, { id: 'late-test', kind: 'tool', toolName: 'test', startedAt: 1, updatedAt: 1, status: 'failed' });
    };
    if (mode === 'failed-tool') f.tools.tracker.upsertTranscript(id, { id: 'failed-test', kind: 'tool', toolName: 'test', startedAt: 1, updatedAt: 1, status: 'failed', exitCode: 1 });
    if (mode === 'replaced') f.mock.duringReview = async () => { renameSync(wt.path, wt.path + '.saved'); mkdirSync(wt.path); writeFileSync(join(wt.path, 'keep'), 'mine'); };
    if (mode === 'partial' || mode === 'conflict') {
      writeFileSync(join(f.repo, 'fixture.txt'), mode === 'partial' ? 'fixture text\n' : 'other work\n');
      f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'outside');
      writeFileSync(join(wt.path, 'second'), 'second\n');
    }
    if (mode === 'wrong-branch') f.git(f.repo, 'switch', '-qc', 'other');
    const before = f.git(f.repo, 'rev-parse', 'HEAD');
    f.finish(id);
    const result = await f.post(id);
    assert.equal(result.result.status, 'needs_attention', JSON.stringify(result));
    assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), before);
    assert.ok(existsSync(wt.path));
    if (mode === 'replaced') assert.equal(readFileSync(join(wt.path, 'keep'), 'utf8'), 'mine');
  });
}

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

test('restart interrupts a durable processing receipt without replaying review or deletion', async t => {
  const f = fixture(t);
  const { wt, id } = await f.start();
  f.finish(id);
  f.tools.stopMaintenanceTimers();
  f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: { status: 'processing', turn: 1 } });
  f.local.worktreeAutoAgentMerge = f.local.worktreeCleanupAfterMerge = true;
  const restored = f.build();
  const answer = await restored.routeActions().smartMerge!('owner');
  const [item] = answer.items;
  assert.equal(item?.runId, id);
  assert.equal(item?.turn, 1);
  assert.equal(item?.status, 'needs_attention');
  assert.equal(item?.reason, 'review_interrupted');
  assert.equal(item?.outcome, 'blocked');
  assert.ok(item?.decisionToken && item.batchId);
  assert.equal(f.calls(), 0);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
  assert.ok(existsSync(wt.path));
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
  assert.equal(answer.result.cleanup, 'removed');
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
  assert.equal(readFileSync(join(wt.path, 'late-file'), 'utf8'), 'keep the new edit');
});

test('unfinished delivery and failed turns do not trigger the automatic reviewer', async t => {
  const f = fixture(t);
  f.local.worktreeAutoAgentMerge = f.local.worktreeCleanupAfterMerge = true;
  for (const phase of ['completed', 'failed', 'killed'] as const) {
    const { id, wt } = await f.start(phase);
    f.tools.tracker.finish(id, { phase });
    assert.equal((await f.post(id)).result.status, 'needs_attention');
    assert.ok(existsSync(wt.path));
    assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge?.reason, 'run_ineligible');
  }
  f.tools.stopMaintenanceTimers();
  assert.equal(f.calls(), 0);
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

test('unavailable owner cannot submit a review or merge', async t => {
  const f = fixture(t);
  const { wt, id } = await f.start();
  f.mock.authorized = false;
  f.finish(id);
  const answer = await f.post(id);
  assert.equal(answer.result.status, 'needs_attention');
  assert.equal(answer.result.reason, 'owner_unavailable');
  assert.equal(f.calls(), 0);
  assert.ok(existsSync(wt.path));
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

test('one session batch merges both disjoint patches, reports failed work and skips live and foreign turns', async t => {
  const f = fixture(t);
  const a = await f.start('a', 'a.txt');
  const b = await f.start('b', 'b.txt');
  const bad = await f.start('failed', 'failed.txt');
  const foreign = await f.start('foreign', 'foreign.txt', 'another-session');
  const live = await f.start('live', 'live.txt');
  for (const { id } of [a, b, foreign]) f.finish(id);
  f.tools.tracker.finish(bad.id, { phase: 'failed' });
  const [one, two] = await Promise.all([f.batch(), f.batch()]);
  assert.deepEqual(one, two);
  assert.equal(one.items.length, 3);
  assert.deepEqual(f.reviews.map(ids => ids.sort()), [[a.id, b.id].sort()]);
  for (const [run, file] of [[a, 'a.txt'], [b, 'b.txt']] as const) {
    assert.equal(one.items.find((i: { runId: string }) => i.runId === run.id).status, 'merged');
    assert.equal(readFileSync(join(f.repo, file), 'utf8'), 'fixture text\n');
  }
  assert.equal(f.git(f.repo, 'rev-list', '--count', '--first-parent', f.base + '..HEAD'), '2');
  assert.equal(f.tools.tracker.get(bad.id)?.worktree?.agentMerge?.reason, 'run_ineligible');
  assert.ok(existsSync(bad.wt.path));
  for (const { id } of [foreign, live]) assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge, undefined);
});

test('overlapping paths and oversize input retain their worktrees while a disjoint patch integrates', async t => {
  const f = fixture(t);
  const a = await f.start('left');
  const b = await f.start('right');
  const file = await f.start('flat', 'nested');
  const child = await f.start('child');
  mkdirSync(join(child.wt.path, 'nested'));
  renameSync(join(child.wt.path, 'fixture.txt'), join(child.wt.path, 'nested', 'child.txt'));
  const big = await f.start('big', 'big.txt');
  writeFileSync(join(big.wt.path, 'big.txt'), 'fixture text\n'.repeat(10000));
  const c = await f.start('third', 'third.txt');
  for (const { id } of [a, b, big, file, child, c]) f.finish(id);
  await f.batch();
  for (const item of [a, b, big, file, child]) {
    assert.equal(f.tools.tracker.get(item.id)?.worktree?.agentMerge?.status, 'needs_attention');
    assert.ok(existsSync(item.wt.path));
  }
  assert.deepEqual(f.reviews, [[c.id]]);
  assert.equal(readFileSync(join(f.repo, 'third.txt'), 'utf8'), 'fixture text\n');
});

test('edited source fails independently after a single batch review', async t => {
  const f = fixture(t);
  const a = await f.start('moving', 'moving.txt');
  const b = await f.start('stable', 'stable.txt');
  f.finish(b.id);
  f.finish(a.id);
  f.mock.duringReview = async () => { writeFileSync(join(a.wt.path, 'moving.txt'), 'new version'); };
  await f.batch();
  assert.equal(f.calls(), 1);
  assert.equal(f.tools.tracker.get(a.id)?.worktree?.agentMerge?.reason, 'snapshot_changed');
  assert.equal(f.tools.tracker.get(b.id)?.worktree?.agentMerge?.status, 'merged');
  assert.equal(existsSync(join(f.repo, 'moving.txt')), false);
});

test('a disjoint outside commit after the first verified sibling invalidates the next patch', async t => {
  const f = fixture(t);
  const a = await f.start('a', 'a.txt');
  const b = await f.start('b', 'b.txt');
  f.finish(a.id);
  f.finish(b.id);
  const unsubscribe = f.tools.tracker.subscribe(change => {
    if (f.tools.tracker.get(change.runId, false)?.worktree?.status !== 'merged') return;
    unsubscribe();
    writeFileSync(join(f.repo, 'outside'), 'keep');
    f.git(f.repo, 'add', 'outside');
    f.git(f.repo, 'commit', '-qm', 'outside');
  });
  const answer = await f.batch();
  assert.deepEqual(answer.items.map((i: { status: string }) => i.status), ['merged', 'needs_attention']);
  assert.equal(answer.items[1].reason, 'snapshot_changed');
  assert.equal(f.git(f.repo, 'log', '-1', '--format=%s'), 'outside');
  assert.equal(f.calls(), 1);
});

test('session closes during review, then restart replays attention without reviewing again', async t => {
  const f = fixture(t);
  const run = await f.start();
  f.finish(run.id);
  f.mock.duringReview = async () => { f.mock.ownerOpen = false; };
  const res = await f.batch();
  assert.equal(res.items[0].reason, 'owner_unavailable');
  f.mock.ownerOpen = true;
  assert.deepEqual(await f.build().routeActions().smartMerge!('owner'), { ok: true, items: res.items });
  assert.equal(f.calls(), 1);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
  assert.ok(existsSync(run.wt.path));
});

test('automatic collector coalesces new turns and never backfills the historical checkout', { timeout: 10000 }, async t => {
  const f = fixture(t);
  const old = await f.start('old', 'old.txt');
  const a = await f.start('a', 'a.txt');
  const b = await f.start('b', 'b.txt');
  f.finish(old.id);
  f.local.worktreeAutoAgentMerge = true;
  const done = Promise.withResolvers<void>();
  const unsubscribe = f.tools.tracker.subscribe(() => {
    if ([a, b].every(({ id }) => f.tools.tracker.get(id)?.worktree?.agentMerge?.status === 'merged')) done.resolve();
  });
  t.after(unsubscribe);
  f.finish(a.id);
  // The sibling is still working beyond the normal 150ms quiet window.
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(f.tools.tracker.get(a.id)?.worktree?.agentMerge, undefined);
  f.finish(b.id);
  await done.promise;
  assert.deepEqual(f.reviews.map(ids => ids.sort()), [[a.id, b.id].sort()]);
  assert.equal(f.tools.tracker.get(old.id)?.worktree?.agentMerge, undefined);
  assert.ok(!existsSync(join(f.repo, 'old.txt')));
});

test('a large pending set is fully reviewed in bounded groups, never silently dropped', { timeout: 60_000 }, async t => {
  const f = fixture(t);
  for (let i = 0; i < 13; i++) f.finish((await f.start(`worker-${i}`, `item-${i}.txt`)).id);
  const result = await f.batch();
  assert.deepEqual(f.reviews.map(group => group.length), [12, 1]);
  assert.equal(result.items.length, 13);
  assert.equal(result.items.filter((item: { status: string }) => item.status === 'merged').length, 13);
});

test('one browser submission reaches the host and returns a scoped mixed result', async t => {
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
    [merged.id]: 'merged', [incomplete.id]: 'needs_attention',
  });
  assert.equal(posts, 1);
  assert.equal(f.calls(), 1);
  assert.equal(existsSync(join(f.repo, 'foreign.txt')), false);
  assert.ok(existsSync(incomplete.wt.path));
});

test('a resumed turn gets an independent review and both per-turn receipts survive restart', async t => {
  const f = fixture(t);
  const { id } = await f.start();
  f.tools.tracker.finish(id, { phase: 'failed' });
  const first = (await f.batch()).items[0];
  assert.equal(first.reason, 'run_ineligible');
  assert.equal(f.tools.tracker.prepareResume(id, 'Complete the patch')?.turn, 2);
  f.finish(id);
  const second = (await f.batch()).items[0];
  assert.equal(second.status, 'merged');
  const restored = f.build();
  for (const item of [first, second]) {
    assert.deepEqual({ runId: id, ...restored.tracker.turnResult(id, item.turn)?.agentMerge }, item);
  }
  assert.equal(f.calls(), 1);
});

test('a verdict with the wrong turn is isolated from its approved sibling in the same review', async t => {
  const f = fixture(t);
  const a = await f.start('stale-verdict', 'a.txt');
  const b = await f.start('approved', 'b.txt');
  f.finish(a.id);
  f.finish(b.id);
  f.mock.serialize = items => JSON.stringify({ items: items.reverse().map(item =>
    item.runId === a.id ? { ...item, turn: 7 } : item) });
  await f.batch();
  assert.equal(f.tools.tracker.get(a.id)?.worktree?.agentMerge?.reason, 'invalid_review');
  assert.equal(f.tools.tracker.get(b.id)?.worktree?.agentMerge?.status, 'merged');
  assert.equal(f.calls(), 1);
  assert.ok(!existsSync(join(f.repo, 'a.txt')) && existsSync(a.wt.path));
});

test('shutdown drops unstarted auto collection and startup maintenance never resubmits it', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  f.local.worktreeAutoAgentMerge = true;
  f.finish(id);
  f.tools.stopMaintenanceTimers();
  const restored = f.build();
  await restored.runScheduledWorktreeMaintenance();
  assert.equal(restored.tracker.get(id)?.worktree?.agentMerge, undefined);
  assert.equal(f.calls(), 0);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
  assert.ok(existsSync(wt.path));
});

test('dirty baseline and target allow exact committed absorption; a revised copy requires acknowledgement', async t => {
  for (const revised of [false, true]) {
    const f = fixture(t);
    writeFileSync(join(f.repo, 'baseline'), 'pre-existing uncommitted work');
    const { id, wt } = await f.start();
    assert.notEqual(wt.baseCommit, wt.baselineCommit);
    writeFileSync(join(f.repo, 'fixture.txt'), revised ? 'outside revision\n' : 'fixture text\n');
    f.git(f.repo, 'add', 'fixture.txt');
    f.git(f.repo, 'commit', '-qm', 'external patch');
    const head = f.git(f.repo, 'rev-parse', 'HEAD');
    f.local.worktreeCleanupAfterMerge = true;
    f.finish(id);
    const { result } = await f.post(id);
    assert.equal(result.targetBranch, 'main');
    assert.equal(f.calls(), 0);
    if (revised) {
      assert.equal(result.outcome, 'diverged');
      assert.deepEqual(result.paths, ['fixture.txt']);
      assert.equal(result.stage, 'awaiting_decision');
      assert.equal((await f.decide(result, 'resolve')).status, 409);
      for (const extra of [{ turn: 2 }, { sessionId: 'foreign' }, { decisionToken: 'other' }, { batchId: 'wrong' }])
        assert.equal((await f.decide(result, 'acknowledge', extra)).status, 409);
      assert.equal((await f.decide(result, 'acknowledge', { decisionToken: undefined })).status, 400);
      const ack = await f.decide(result, 'acknowledge');
      assert.equal(ack.item.outcome, 'acknowledged');
      assert.equal(ack.item.commit, undefined);
      assert.equal(ack.item.status, 'merged');
      assert.equal(f.tools.tracker.get(id)?.worktree?.acknowledgedWithoutProof, true);
      const restored = f.build();
      assert.deepEqual(await f.decide(result, 'acknowledge', {}, restored), ack);
      await restored.cleanupWorktreesAction({ mode: 'safe' });
    } else {
      assert.equal(result.outcome, 'already_integrated');
      assert.equal(result.commit, head);
      assert.equal(result.stage, 'complete');
    }
    assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), head);
    assert.equal(readFileSync(join(wt.path, 'fixture.txt'), 'utf8'), 'fixture text\n');
  }
});

test('skip survives concurrent clicks, a sibling commit, refresh and restart', async t => {
  const f = fixture(t);
  const a = await f.start();
  const b = await f.start('other', 'other.txt');
  writeFileSync(join(f.repo, 'fixture.txt'), 'target\n');
  f.git(f.repo, 'add', '.');
  f.git(f.repo, 'commit', '-qm', 'target');
  f.finish(a.id); f.finish(b.id);
  const { result } = await f.post(a.id);
  assert.equal(result.outcome, 'conflict');
  assert.equal(f.tools.tracker.get(b.id)?.worktree?.agentMerge?.outcome, 'newly_merged');
  assert.equal((await f.decide(result, 'acknowledge')).status, 409);
  const [one, two] = await Promise.all([f.decide(result, 'skip'), f.decide(result, 'skip')]);
  assert.equal(one.item.outcome, 'skipped');
  assert.equal(one.item.cleanup, 'retained');
  assert.deepEqual(one, two);
  const restored = f.build();
  assert.deepEqual((await restored.routeActions().smartMerge!('owner')).items, [one.item]);
  assert.deepEqual(await f.decide(result, 'skip', {}, restored), one);
  assert.ok(existsSync(a.wt.path));
  assert.equal(f.calls(), 1);
});

for (const mode of ['success', 'worker-failure', 'unchanged', 'wrong-file', 'dropped', 'new-source', 'new-target', 'review-source-changed', 'policy-revoked', 'rejected'] as const) {
  test('user-only pinned conflict resolution and independent review: ' + mode, async t => {
    let id = '', original = '', calls = 0;
    const f = fixture(t, async req => {
      calls++;
      assert.equal(req.agent, 'agy');
      assert.equal(req.accountId, 'pinned-account');
      assert.equal(req.cliModel, 'pinned-model');
      assert.equal(req.parentAgent?.session.id, 'owner');
      assert.equal(req.approvalPolicy, 'file-only');
      assert.equal(req.inWorktree, true);
      assert.equal(req.capabilityBridge, undefined);
      assert.notEqual(req.cwd, original);
      assert.match(readFileSync(join(req.cwd, 'fixture.txt'), 'utf8'), /<<<<<<< /);
      if (mode === 'worker-failure') throw new Error('simulated failure');
      if (mode === 'new-source') writeFileSync(join(original, 'new-work'), 'keep');
      if (mode === 'new-target') writeFileSync(join(f.repo, 'new-work'), 'keep');
      if (mode === 'wrong-file') writeFileSync(join(req.cwd, 'other'), 'unrequested');
      if (mode !== 'unchanged') writeFileSync(join(req.cwd, 'fixture.txt'), mode === 'dropped' ? 'target\n' : 'target\nfixture text\n');
      const report = { runId: id, turn: 2, outcome: 'completed', summary: 'Worker claims resolution', changedFiles: [],
        evidence: ['Read conflict'], gaps: [] };
      return { durationMs: 1, response: '```task-report\n' + JSON.stringify(report) + '\n```' };
    });
    f.local.writePolicy = 'worktree';
    const run = await f.start();
    id = run.id;
    original = run.wt.path;
    writeFileSync(join(original, 'also-required'), 'original side change');
    writeFileSync(join(f.repo, 'fixture.txt'), 'target\n');
    f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'outside');
    const head = f.git(f.repo, 'rev-parse', 'HEAD');
    f.finish(id);
    const { result } = await f.post(id);
    assert.equal(result.outcome, 'conflict');
    assert.equal(calls, 0);
    const stages = new Set<string>();
    const off = f.tools.tracker.subscribe(() => { stages.add(f.tools.tracker.get(id, false)?.worktree?.agentMerge?.stage ?? ''); });
    f.mock.duringReview = async () => {
      const manifest = join(f.stateDir, 'local-agent-runs.json');
      const stored = JSON.parse(readFileSync(manifest, 'utf8')).runs.find((r: { runId: string }) => r.runId === id);
      const shard = JSON.parse(readFileSync(join(manifest + '.runs', stored.file), 'utf8'));
      assert.equal(shard.snapshot.worktree.agentMerge.stage, 'reviewing');
      if (mode === 'review-source-changed') writeFileSync(join(original, 'new-work'), 'keep');
      if (mode === 'policy-revoked') f.local.writePolicy = 'read-only';
    };
    if (mode === 'rejected') f.mock.verdict = snapshot => JSON.stringify({ snapshot, decision: 'needs_attention', evidence: '', reason: 'Insufficient evidence' });
    const answer = await f.decide(result, 'resolve');
    off();
    assert.ok(answer.ok, JSON.stringify(answer));
    assert.equal(calls, 1);
    assert.equal(answer.item.turn, 2);
    assert.equal(answer.item.batchId, result.batchId);
    assert.ok(stages.has('resolving'));
    assert.equal(f.calls(), ['success', 'rejected', 'review-source-changed', 'policy-revoked'].includes(mode) ? 1 : 0);
    if (mode === 'success') {
      assert.equal(answer.item.outcome, 'newly_merged', JSON.stringify(answer));
      for (const stage of ['reviewing', 'merging', 'complete']) assert.ok(stages.has(stage));
      assert.equal(readFileSync(join(f.repo, 'also-required'), 'utf8'), 'original side change');
      assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8'), 'target\nfixture text\n');
    } else {
      assert.equal(answer.item.status, 'needs_attention');
      assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), head);
    }
    assert.equal(readFileSync(join(original, 'fixture.txt'), 'utf8'), 'fixture text\n');
    assert.equal(f.git(original, 'rev-parse', 'HEAD'), run.wt.baseCommit);
    assert.deepEqual(await f.decide(result, 'resolve', {}, f.build()), answer);
    assert.equal(calls, 1);
  });
}

test('changed decision snapshot rejects the old action, refresh can verify later external integration', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  writeFileSync(join(f.repo, 'fixture.txt'), 'outside\n');
  f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'target version');
  f.finish(id);
  const { result } = await f.post(id);
  assert.equal(result.outcome, 'conflict');
  writeFileSync(join(wt.path, 'fixture.txt'), 'revised worker\n');
  assert.equal((await f.decide(result, 'resolve')).status, 409);
  const updated = (await f.post(id)).result;
  assert.notEqual(updated.decisionToken, result.decisionToken);
  assert.equal((await f.decide(result, 'skip')).status, 409);
  writeFileSync(join(f.repo, 'fixture.txt'), 'revised worker\n');
  f.git(f.repo, 'commit', '-qam', 'externally integrated');
  assert.equal((await f.post(id)).result.outcome, 'already_integrated');
  assert.equal(f.calls(), 0);
});

test('workflow reads an old ambiguous integration beside a newer merge after reload, and only closes it on explicit owner confirmation', async t => {
  const { latestSmartMerge } = await import('../src/ui/worktree-agent-merge.ts');
  const { requestSmartMergeDecision } = await import('../src/ui/local-agent-runs-client.ts');
  const f = fixture(t);
  writeFileSync(join(f.repo, 'baseline.txt'), 'already in progress');
  const previous = await f.start('previous-draft', 'feature.txt');
  writeFileSync(join(f.repo, 'feature.txt'), 'updated implementation\n');
  f.git(f.repo, 'add', 'feature.txt'); f.git(f.repo, 'commit', '-qm', 'revised on main');
  f.finish(previous.id);
  const originalDecision = (await f.post(previous.id)).result;
  assert.equal(originalDecision.outcome, 'diverged');
  // Commit unrelated work before starting the newer task. The earlier decision
  // token must not be reused after HEAD changes; refreshing rebinds it.
  f.git(f.repo, 'add', 'baseline.txt'); f.git(f.repo, 'commit', '-qm', 'save baseline');
  const later = await f.start('second', 'separate.txt'); f.finish(later.id);
  const result = await f.batch();
  const now = latestSmartMerge(f.build().tracker.list('owner'), 'owner')!;
  const pending = now.items!.find(i => i.runId === previous.id)!;
  assert.equal(pending.outcome, 'diverged');
  assert.equal(now.items!.find(i => i.runId === later.id)?.outcome, 'newly_merged');
  assert.notEqual(pending.decisionToken, originalDecision.decisionToken);
  assert.equal(result.items.length, 2);
  const hostDecision = localAgentSmartMergeDecisionRoute(f.tools.routeActions());
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: new URL('https://fixture.invalid/') } });
  t.after(() => { if (windowDescriptor) Object.defineProperty(globalThis, 'window', windowDescriptor); else Reflect.deleteProperty(globalThis, 'window'); });
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).pathname, hostDecision.path);
    return hostDecision.fetch(new Request(url, init));
  });
  const main = f.git(f.repo, 'rev-parse', 'HEAD');
  const confirmation = await requestSmartMergeDecision({ sessionId: 'owner', runId: previous.id, turn: pending.turn,
    batchId: pending.batchId!, decisionToken: pending.decisionToken!, action: 'acknowledge' });
  assert.ok(confirmation.ok);
  assert.equal(confirmation.item.outcome, 'acknowledged');
  assert.equal(confirmation.item.commit, undefined);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), main);
  assert.equal(readFileSync(join(previous.wt.path, 'feature.txt'), 'utf8'), 'fixture text\n');
});

test('read-only execution setting refuses resolution and keeps the source', async t => {
  const f = fixture(t);
  f.local.writePolicy = 'read-only';
  const { id, wt } = await f.start();
  writeFileSync(join(f.repo, 'fixture.txt'), 'conflicting outside change');
  f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'outside');
  f.finish(id);
  const { result } = await f.post(id);
  const before = f.git(f.repo, 'worktree', 'list', '--porcelain');
  const reply = await f.decide(result, 'resolve');
  assert.equal(reply.item.outcome, 'blocked');
  assert.equal(reply.item.reason, 'confined_file_only_resolver_unavailable');
  assert.equal(f.calls(), 0);
  assert.equal(f.git(f.repo, 'worktree', 'list', '--porcelain'), before);
  assert.equal(readFileSync(join(wt.path, 'fixture.txt'), 'utf8'), 'fixture text\n');
});

for (const accepted of [false, true]) test('managed text conflict in a Codex task uses one proposal and independent review: ' + accepted, {skip: process.platform !== 'linux'}, async t => {
  const f = fixture(t);
  f.local.writePolicy = 'worktree';
  const { id, wt } = await f.start();
  writeFileSync(join(f.repo, 'fixture.txt'), 'target\n');
  f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'target changed');
  const before = f.git(f.repo, 'rev-parse', 'HEAD');
  f.finish(id);
  const { result } = await f.post(id);
  assert.equal(result.outcome, 'conflict');
  assert.equal(f.calls(), 0);
  const rows = new Set<string>();
  const off = f.tools.tracker.subscribe(() => rows.add(f.tools.tracker.get(id, false)?.worktree?.agentMerge?.stage ?? ''));
  t.after(off);
  if (!accepted) f.mock.verdict = snapshot => JSON.stringify({ decision: 'needs_attention', snapshot, evidence: '', reason: 'Missing evidence' });
  const answer = await f.decide(result, 'resolve');
  assert.equal(answer.item.turn, 1);
  assert.equal(answer.item.outcome, accepted ? 'newly_merged' : 'blocked', JSON.stringify(answer));
  assert.equal(f.calls(), 2, 'the fragment proposal cannot approve its own result');
  assert.ok(rows.has('resolving') && rows.has('reviewing'));
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD') === before, !accepted);
  assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8'), accepted ? 'target\nfixture text\n' : 'target\n');
  assert.equal(readFileSync(join(wt.path, 'fixture.txt'), 'utf8'), 'fixture text\n');
});

test('interrupted resolution invalidates the prior token and survives repeated restart without dispatch', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  f.finish(id);
  f.tools.stopMaintenanceTimers();
  const receipt = { turn: 1, status: 'processing', stage: 'resolving', batchId: 'batch', decisionToken: 'old',
    targetBranch: 'main', outcome: 'conflict' } as const;
  f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: receipt });
  const recovered = await f.build().routeActions().smartMerge!('owner');
  const item = recovered.items[0]!;
  assert.equal(item.stage, 'awaiting_decision');
  assert.equal(item.outcome, 'blocked');
  assert.notEqual(item.decisionToken, receipt.decisionToken);
  assert.equal((await f.decide({ runId: id, ...receipt }, 'resolve', {}, f.build())).status, 409);
  assert.deepEqual(await f.build().routeActions().smartMerge!('owner'), recovered);
  assert.equal(f.calls(), 0);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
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
  assert.equal((await f.decide(result, 'resolve')).status, 409);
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
  assert.equal((await f.decide(result, 'resolve')).status, 409);
  assert.equal(f.git(f.repo, 'ls-files', '-u'), index);
  assert.equal(f.calls(), 0);
});

test('a second active owner prevents acting on the same checkout through a historical run', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  f.finish(id);
  const live = f.tools.tracker.start({ sessionId: 'other', agent: 'codex', readOnly: false, worktree: wt,
    background: true, category: 'deep', description: 'Current owner', prompt: 'Current task' });
  const { result } = await f.post(id);
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.reason, 'checkout_has_another_owner');
  assert.equal(f.tools.tracker.get(live)?.worktree?.agentMerge, undefined);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
});
