import { MERGE_POLICY_VERSION } from '../src/adapter/dsh/smart-merge.ts';
import { failedTestName, type CheckRunner } from '../src/adapter/dsh/final-code-checks.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, openSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import { LocalAgentTools, type LocalAgentRunner } from '../src/adapter/dsh/local-agent-tools.ts';
import { localAgentSmartMergeRoute, localAgentSmartMergeDecisionRoute } from '../src/adapter/dsh/local-agent-tracker.ts';
import { createLocalAgentWorktree, prepareSmartMerge, MergeDecisionRequired } from '../src/adapter/dsh/local-agent-worktree.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig, parseLocalAgentsConfig } from '../src/core/local-agents.ts';

import type { AgentAdapter } from '../src/adapter/agents/types.ts';
import { BUILTIN_AGENT_MANIFESTS } from '../src/core/agent-adapter.ts';
import type { SmartMergeDecision, SmartMergeItem } from '../src/core/local-agent-runs.ts';

interface CoverageFixture {
  runId: string;
  turn: number;
  snapshot: string;
  targetCommit: string;
  task: string;
  targetTests?: Array<{ path: string; text: string }>;
  hunks: Array<{ id: string; path: string; header: string; hunk: string; targetExcerpt: { firstLine: number; text: string } }>;
}

function fixture(t: TestContext, resolver?: AgentAdapter['executeTurn'], repair?: LocalAgentRunner, checkScript?: CheckRunner) {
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
    additionalWritableRoots: [] as string[],
    ownerOpen: true, authorized: true, writable: true, modelVerified: true,
    verdict: (snapshot: string) => JSON.stringify({ decision: 'approve', snapshot, evidence: '+fixture text', reason: 'The patch adds the requested fixture text.' }),
    serialize: (items: Record<string, unknown>[]) => JSON.stringify({ items }),
    propose: (hunks: Array<{ id: string }>) => JSON.stringify(hunks.map(h => [h.id, 'target\nfixture text\n'])),
    coverage: (_input: CoverageFixture): unknown => [],
    duringReview: async () => {},
  };
  const ctx = { agents: { get: (id: string) => id === owner.id && mock.ownerOpen ? owner : undefined },
    get: () => ({ resolve: () => ({ mode: mock.writable ? 'workspace-write' : 'read-only', workspaceRoot: repo, additionalWritableRoots: mock.additionalWritableRoots }) }),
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
      const input = JSON.parse(req.messages[0]!.content[0]!.text);
      if (input.targetCommit) {
        await mock.duringReview();
        yield { type: 'block-start', blockType: 'text', index: 0 };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: JSON.stringify(mock.coverage(input)) } };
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
    stateDir, coverage: { assertReviewer: () => { if (!mock.modelVerified) throw new Error('unsupported_reviewer'); } } as never,
  });
  const tools = build();
  async function start(name = 'test', file = 'fixture.txt', sessionId = owner.id) {
    const wt = await createLocalAgentWorktree(repo, name, { worktreeBaseDir: join(stateDir, 'worktrees'), worktreeSyncUncommitted: local.worktreeSyncUncommitted === true });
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

test('manual review pins full diff, merges once, retains checkout and persists the decision', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  f.finish(id);
  const [first, duplicate] = await Promise.all([f.post(id), f.post(id)]);
  assert.equal(first.result.status, 'merged', JSON.stringify(first.result));
  assert.equal(first.result.cleanup, 'retained');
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
  assert.equal(done.result.cleanup, 'removed', done.result.cleanupReason);
  assert.deepEqual(f.reviews, [[fresh.id], [old.id]]);
  assert.ok(!existsSync(fresh.wt.path) && !existsSync(old.wt.path));
  assert.equal(f.git(f.repo, 'branch', '--list', fresh.wt.branch), '');
});

for (const mode of ['reject', 'vague', 'stale-hash', 'ungrounded', 'changed', 'dirty-target', 'validation', 'denied', 'model', 'replaced', 'failed-tool', 'late-failed-tool', 'partial', 'conflict', 'wrong-branch'] as const) {
  test('final candidate and checkout handling for ' + mode, async t => {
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
    if (mode === 'dirty-target') {
      writeFileSync(join(f.repo, 'mine'), 'staged');
      f.git(f.repo, 'add', 'mine');
      writeFileSync(join(f.repo, 'mine'), 'mine');
    }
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
    if (mode === 'dirty-target' || mode === 'failed-tool' || mode === 'wrong-branch' || mode === 'model') {
      assert.equal(result.result.status, 'merged', JSON.stringify(result));
      assert.equal(f.git(f.repo, 'rev-parse', 'main'), result.result.commit);
      if (mode === 'dirty-target') {
        assert.equal(readFileSync(join(f.repo, 'mine'), 'utf8'), 'mine');
        assert.equal(f.git(f.repo, 'show', ':mine'), 'staged');
        assert.equal(f.git(f.repo, 'ls-tree', 'main', 'mine'), '');
      }
      if (mode === 'wrong-branch') assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), before);
      return;
    }
    assert.equal(result.result.status, 'needs_attention', JSON.stringify(result));
    assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), before);
    assert.ok(existsSync(wt.path));
    if (mode === 'replaced') assert.equal(readFileSync(join(wt.path, 'keep'), 'utf8'), 'mine');
  });
}

test('manual click restarts an item stuck on a host error from an earlier attempt', async t => {
  const f = fixture(t);
  const { wt, id } = await f.start();
  f.finish(id);
  // Exactly the shape persisted before ACP reviewers were allowed.
  f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: { batchId: 'old', batchStartedAt: 1, policyVersion: MERGE_POLICY_VERSION,
    automatic: false, targetBranch: 'main', turn: 1, status: 'needs_attention', stage: 'awaiting_decision', outcome: 'blocked',
    decisionToken: 'old-token', actor: 'host', suggestedAction: 'Inspect the reported issue and update the task or checkout before retrying.',
    reason: 'Reviewed routing: the reviewer adapter is not a verified native API transport.' } });
  const result = await f.post(id);
  assert.equal(result.result.status, 'merged', JSON.stringify(result));
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), result.result.commit);
  assert.equal(f.calls(), 1);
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

test('restart interrupts a durable processing receipt without replaying review or deletion', async t => {
  const f = fixture(t);
  const { wt, id } = await f.start();
  f.finish(id);
  f.tools.stopMaintenanceTimers();
  f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: { policyVersion: MERGE_POLICY_VERSION, status: 'processing', turn: 1 } });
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

test('manual click retries the same owner_unavailable receipt once the root is live', async t => {
  const f = fixture(t);
  const { wt, id } = await f.start();
  f.mock.authorized = false;
  f.finish(id);
  const answer = await f.post(id);
  assert.equal(answer.result.status, 'needs_attention');
  assert.equal(answer.result.reason, 'owner_unavailable');
  assert.equal(f.calls(), 0);
  assert.ok(existsSync(wt.path));
  f.mock.authorized = true;
  assert.equal((await f.post(id)).result.outcome, 'newly_merged');
  assert.equal(f.calls(), 1);
});

test('manual click revalidates current-policy transient host receipts', async t => {
  const f = fixture(t);
  for (const reason of ['owner_model_unavailable', 'review_route_changed', 'run_changed', 'task_context_changed']) {
    const { id, wt } = await f.start(reason, reason + '.txt');
    f.finish(id);
    f.tools.stopMaintenanceTimers();
    f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: { turn: 1, policyVersion: MERGE_POLICY_VERSION,
      stage: 'awaiting_decision', status: 'needs_attention', outcome: 'blocked', reason } });
  }
  const result = await f.batch();
  assert.equal(result.items.length, 4);
  assert.ok(result.items.every((item: SmartMergeItem) => item.outcome === 'newly_merged'));
});

test('maintenance waits for a live root without replacing the receipt', async t => {
  const f = fixture(t);
  const { wt, id } = await f.start();
  f.finish(id);
  f.tools.stopMaintenanceTimers();
  const prior = { turn: 1, status: 'needs_attention' as const, reason: 'old_policy' };
  f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: prior });
  for (const loaded of [false, true]) {
    f.mock.ownerOpen = loaded;
    f.mock.authorized = !loaded;
    await f.tools.runScheduledWorktreeMaintenance();
    assert.deepEqual(f.tools.tracker.get(id)?.worktree?.agentMerge, prior);
  }
  f.mock.authorized = true;
  await f.tools.runScheduledWorktreeMaintenance();
  assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge?.outcome, 'newly_merged');
});

test('automatic completion without an owner writes no receipt and remains retryable', async t => {
  const f = fixture(t);
  const { id } = await f.start();
  f.local.worktreeAutoAgentMerge = true;
  f.mock.ownerOpen = false;
  f.finish(id);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge, undefined);
  f.mock.ownerOpen = true;
  const merged = Promise.withResolvers<void>();
  const off = f.tools.tracker.subscribe(() => {
    if (f.tools.tracker.get(id)?.worktree?.agentMerge?.status === 'merged') merged.resolve();
  });
  t.after(off);
  await f.tools.runScheduledWorktreeMaintenance();
  await merged.promise;
});

test('automatic review resumes when its owner returns mid-batch', async t => {
  const f = fixture(t);
  const { id } = await f.start();
  f.local.worktreeAutoAgentMerge = true;
  const waiting = Promise.withResolvers<void>();
  const off = f.tools.tracker.subscribe(() => {
    if (f.tools.tracker.get(id)?.worktree?.agentMerge?.retryWhenIdle) waiting.resolve();
  });
  t.after(off);
  f.mock.duringReview = async () => { f.mock.ownerOpen = false; };
  f.finish(id);
  await waiting.promise;
  const prior = f.tools.tracker.get(id)?.worktree?.agentMerge;
  assert.equal(prior?.stage, 'checking');
  assert.equal(prior?.reason, 'owner_unavailable');
  await f.tools.runScheduledWorktreeMaintenance();
  assert.deepEqual(f.tools.tracker.get(id)?.worktree?.agentMerge, prior);
  f.mock.ownerOpen = true;
  f.mock.duringReview = async () => {};
  await f.tools.runScheduledWorktreeMaintenance();
  assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge?.outcome, 'newly_merged');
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
  assert.deepEqual(f.reviews[0]!.sort(), [a.id, b.id].sort());
  assert.equal(f.reviews[1]?.length, 1);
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
  const outcomes = [a, b].map(run => f.tools.tracker.get(run.id)?.worktree?.agentMerge?.outcome).sort();
  assert.deepEqual(outcomes, ['already_integrated', 'newly_merged']);
  assert.equal(f.tools.tracker.get(big.id)?.worktree?.agentMerge?.reason, 'diff_requires_manual_review');
  assert.ok([file, child].some(run => f.tools.tracker.get(run.id)?.worktree?.status === 'merged'));
  for (const run of [a, b, big, file, child]) assert.ok(existsSync(run.wt.path));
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

test('a disjoint outside commit after the first verified sibling rebuilds the next patch', async t => {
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
  assert.deepEqual(answer.items.map((i: SmartMergeItem) => i.status), ['merged', 'merged']);
  assert.equal(readFileSync(join(f.repo, 'outside'), 'utf8'), 'keep');
  assert.equal(f.calls(), 2);
});

test('session closes during review; manual click after restart reviews and merges', async t => {
  const f = fixture(t);
  const run = await f.start();
  f.finish(run.id);
  f.mock.duringReview = async () => { f.mock.ownerOpen = false; };
  const res = await f.batch();
  assert.equal(res.items[0].reason, 'owner_unavailable');
  f.mock.ownerOpen = true;
  f.mock.duringReview = async () => {};
  const [retried] = (await f.build().routeActions().smartMerge!('owner')).items;
  assert.equal(retried?.outcome, 'newly_merged');
  assert.equal(f.calls(), 2);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), retried?.commit);
  assert.ok(existsSync(run.wt.path));
});

test('automatic collector admits each completion immediately and never backfills the historical checkout', { timeout: 10000 }, async t => {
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
  assert.ok(f.tools.tracker.get(a.id)?.worktree?.agentMerge);
  f.finish(b.id);
  await done.promise;
  assert.deepEqual(f.reviews, [[a.id], [b.id]]);
  assert.equal(f.tools.tracker.get(old.id)?.worktree?.agentMerge, undefined);
  assert.ok(!existsSync(join(f.repo, 'old.txt')));
});

test('a large pending set is fully reviewed in bounded groups, never silently dropped', { timeout: 60_000 }, async t => {
  const f = fixture(t);
  for (let i = 0; i < 13; i++) f.finish((await f.start(`worker-${i}`, `item-${i}.txt`)).id);
  const result = await f.batch();
  assert.deepEqual(f.reviews.map(group => group.length), [12, ...Array(13).fill(1)]);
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
    f.local.worktreeSyncUncommitted = true;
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
    assert.equal(f.calls(), revised ? 1 : 0);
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
  assert.deepEqual((await restored.routeActions().smartMerge!('owner')).items, []);
  assert.equal(restored.tracker.turnResult(a.id, 1)?.agentMerge?.outcome, 'skipped');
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
    f.local.writePolicy = 'worktree';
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
    assert.equal(f.calls(), ['success', 'new-target', 'rejected', 'review-source-changed', 'policy-revoked'].includes(mode) ? 1 : 0);
    if (mode === 'success' || mode === 'new-target') {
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
  f.local.worktreeSyncUncommitted = true;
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
  assert.equal(result.outcome, 'conflict');
  assert.equal(result.reason, 'confined_file_only_resolver_unavailable');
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
  const rows = new Set<string>();
  const off = f.tools.tracker.subscribe(() => rows.add(f.tools.tracker.get(id, false)?.worktree?.agentMerge?.stage ?? ''));
  t.after(off);
  if (!accepted) f.mock.verdict = snapshot => JSON.stringify({ decision: 'needs_attention', snapshot, evidence: '', reason: 'Missing evidence' });
  const { result: item } = await f.post(id);
  const answer = { item };
  assert.equal(answer.item.turn, 1);
  assert.equal(answer.item.outcome, accepted ? 'newly_merged' : 'conflict', JSON.stringify(answer));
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
  const receipt = { policyVersion: MERGE_POLICY_VERSION, turn: 1, status: 'processing', stage: 'resolving', batchId: 'batch', decisionToken: 'old',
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
  assert.equal(result.reason, 'coverage_uncertain');
  assert.equal(f.calls(), 1);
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

for (const mode of ['covered', 'superseded', 'missing', 'git-match', 'invented-text', 'wrong-location', 'no-explanation', 'stale-target', 'uncertain'] as const) {
  test('diverged coverage assessment from pinned Git objects: ' + mode, async t => {
    const f = fixture(t);
    f.local.worktreeCleanupAfterMerge = true;
    const { id, wt } = await f.start();
    writeFileSync(join(wt.path, 'fixture.test.txt'), 'assert fixture text\n');
    for (const file of ['fixture.txt', 'fixture.test.txt']) {
      writeFileSync(join(f.repo, file), readFileSync(join(wt.path, file)));
    }
    mkdirSync(join(f.repo, 'tests'));
    writeFileSync(join(f.repo, 'tests/fixture.spec.txt'), 'target expects fixture text\n');
    f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'copy');
    const newer = mode === 'git-match' ? 'fixture text' : 'Fixture text, reworded.';
    writeFileSync(join(f.repo, 'fixture.txt'), '# newer implementation\n' + newer + '\n');
    f.git(f.repo, 'commit', '-qam', 'retain behavior with newer implementation');
    const head = f.git(f.repo, 'rev-parse', 'HEAD');
    if (mode === 'covered') writeFileSync(join(f.repo, 'fixture.txt'), 'private work in progress');
    f.mock.coverage = input => {
      assert.equal(input.task, 'Add fixture.txt containing fixture text.');
      assert.equal(input.targetCommit, head);
      assert.deepEqual(input.targetTests?.map(test => test.path).sort(), ['fixture.test.txt', 'tests/fixture.spec.txt']);
      assert.equal(Object.hasOwn(input, 'hostChecks'), false);
      // The identical test file needs no review; only the revised hunk travels, with its target region.
      assert.deepEqual(input.hunks.map(hunk => hunk.path), ['fixture.txt']);
      const hunk = input.hunks[0]!;
      assert.ok(hunk.hunk.includes('+fixture text'));
      const index = hunk.targetExcerpt.text.split('\n').indexOf(newer);
      assert.ok(index >= 0);
      const row: unknown[] = [hunk.id, mode === 'superseded' ? 'superseded' : mode === 'missing' ? 'missing' : 'covered',
        hunk.targetExcerpt.firstLine + index, newer, 'The target keeps the fixture text in reworded form.'];
      if (mode === 'missing') { row[2] = 0; row[3] = ''; }
      if (mode === 'invented-text') row[3] = 'tests passed';
      if (mode === 'wrong-location') row[2] = 77;
      return mode === 'uncertain' ? [] : [input.runId, input.turn, input.snapshot, head, [row],
        mode === 'no-explanation' ? '' : 'The target retains the requested fixture text alongside its new comment.'];
    };
    if (mode === 'stale-target') f.mock.duringReview = async () => {
      f.git(f.repo, 'commit', '--allow-empty', '-qm', 'target advanced during assessment');
    };
    f.finish(id);
    const [first, duplicate] = await Promise.all([f.post(id), f.post(id)]);
    const item = first.result;
    assert.deepEqual(item, duplicate.result);
    assert.equal(f.calls(), mode === 'git-match' ? 0 : 1);
    if (mode === 'covered' || mode === 'superseded' || mode === 'git-match') {
      assert.equal(item.outcome, 'ai_covered', JSON.stringify(item));
      assert.equal(item.inspectedTargetCommit, head);
      assert.equal(item.actor, mode === 'git-match' ? 'host' : 'reviewer');
      assert.equal(item.commit, undefined);
      assert.equal(item.verified, false);
      assert.equal(item.coverageEvidence.length, 1);
      assert.match(item.evidence, mode === 'git-match' ? /matched verbatim by Git/ : /target retains the requested fixture text/);
      assert.equal(item.cleanup, 'retained');
    }
    if (mode === 'covered') {
      const restored = f.build();
      const stored = restored.tracker.get(id)!.worktree!;
      assert.deepEqual({ ...stored.agentMerge, runId: id }, item);
      assert.equal(stored.mergeCommit, undefined);
      assert.equal(stored.acknowledgedWithoutProof, undefined);
      const { buildSessionSmartMergeHistory, buildSessionSmartMergeWorkflow } = await import('../src/ui/worktree-agent-merge.ts');
      const props = { sessionId: 'owner', runs: restored.tracker.list('owner'), t: (key: string) => key, canInspectRun: false };
      assert.equal(buildSessionSmartMergeWorkflow({ ...props, localState: undefined, uiState: undefined }), undefined);
      const history = buildSessionSmartMergeHistory(props).find(row => row.runId === id)!;
      assert.equal(history.verified, false);
      assert.equal(history.actorKind, 'ai');
      assert.equal(history.inspectedCommit, head);
      assert.equal(history.commit, undefined, 'AI assessment does not create a merge commit');
      assert.equal(history.citations?.length, 1);
      assert.match(history.evidenceText!, /target retains the requested fixture text/);
    } else if (mode === 'missing') {
      assert.equal(item.outcome, 'diverged', JSON.stringify(item));
      assert.match(item.reason, /^coverage_missing: fixture\.txt @@/);
      assert.equal(f.tools.tracker.get(id)?.worktree?.status, 'active');
    } else if (mode !== 'superseded' && mode !== 'git-match') {
      assert.equal(item.outcome, 'diverged', JSON.stringify(item));
      assert.ok(item.suggestedAction);
      assert.equal(f.tools.tracker.get(id)?.worktree?.status, 'active');
    }
    assert.equal(readFileSync(join(wt.path, 'fixture.txt'), 'utf8'), 'fixture text\n');
    if (mode !== 'stale-target') {
      assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), head);
    }
    if (mode === 'covered') {
      const restored = f.build();
      assert.deepEqual((await restored.routeActions().smartMerge!('owner')).items, []);
      // Even if the owner later empties the original checkout, maintenance must retain it.
      rmSync(join(wt.path, 'fixture.txt')); rmSync(join(wt.path, 'fixture.test.txt'));
      assert.equal((await restored.inspectWorktrees()).items.find(i => i.runId === id)?.safeToAutoClean, false);
      assert.ok((await restored.routeActions().delete!(id)).ok);
      f.local.worktreeAutoCleanDays = 1;
      const orphanHost = f.build();
      await orphanHost.runScheduledWorktreeMaintenance(Date.now() + 3 * 86400_000);
      const cleanup = await orphanHost.cleanupWorktreesAction({ mode: 'safe' });
      assert.ok(cleanup.ok);
      assert.ok(existsSync(wt.path));
      assert.equal(f.git(wt.path, 'symbolic-ref', '--short', 'HEAD'), wt.branch);
    }
  });
}

for (const revoke of [false, true]) test('automatic conflict resolution respects batch consent and revocation: ' + revoke,
  { timeout: 20_000, skip: process.platform !== 'linux' }, async t => {
    const f = fixture(t);
    f.local.worktreeAutoAgentMerge = true;
    f.local.writePolicy = 'worktree';
    const { wt, id } = await f.start();
    writeFileSync(join(f.repo, 'fixture.txt'), 'target\n');
    f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'target');
    const head = f.git(f.repo, 'rev-parse', 'HEAD');
    const settled = Promise.withResolvers<void>();
    const off = f.tools.tracker.subscribe(() => {
      const stage = f.tools.tracker.get(id, false)?.worktree?.agentMerge?.stage;
      if (stage === 'complete' || stage === 'awaiting_decision') settled.resolve();
    });
    t.after(off);
    if (revoke) f.mock.duringReview = async () => { f.local.worktreeAutoAgentMerge = false; };
    f.finish(id);
    await settled.promise;
    const item = f.tools.tracker.get(id)!.worktree!.agentMerge!;
    assert.equal(item.outcome, revoke ? 'conflict' : 'newly_merged', JSON.stringify(item));
    assert.equal(f.calls(), 2);
    assert.equal(item.turn, 1);
    assert.equal(f.git(f.repo, 'rev-parse', 'HEAD') === head, revoke);
    assert.equal(readFileSync(join(wt.path, 'fixture.txt'), 'utf8'), 'fixture text\n');
    const restored = f.build();
    await restored.runScheduledWorktreeMaintenance();
    await restored.routeActions().smartMerge!('owner');
    assert.equal(f.calls(), 2);
  });

test('a large task already on main closes as covered: Git matches most hunks, AI judges the rest, a stuck limit is retried', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  for (let i = 0; i < 20; i++) writeFileSync(join(wt.path, `mod${i}.txt`), `module ${i} implements feature number ${i}\n`);
  for (let i = 0; i < 20; i++) writeFileSync(join(f.repo, `mod${i}.txt`), readFileSync(join(wt.path, `mod${i}.txt`)));
  writeFileSync(join(f.repo, 'fixture.txt'), 'fixture text\n');
  f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'copy');
  for (let i = 1; i < 20; i++) writeFileSync(join(f.repo, `mod${i}.txt`), `module ${i} implements feature number ${i}\nlater line\n`);
  writeFileSync(join(f.repo, 'mod0.txt'), 'Module zero, rewritten.\n');
  f.git(f.repo, 'commit', '-qam', 'newer versions');
  const head = f.git(f.repo, 'rev-parse', 'HEAD');
  f.mock.coverage = () => [];
  f.finish(id);
  const { result: stuck } = await f.post(id);
  assert.equal(stuck.reason, 'coverage_uncertain', JSON.stringify(stuck));
  assert.equal(f.calls(), 1);
  // Simulate the stop an older version left behind.
  const stored = f.tools.tracker.get(id)!.worktree!;
  f.tools.tracker.updateWorktree(id, { ...stored, agentMerge: { ...stored.agentMerge!, reason: 'coverage_input_too_large' } });
  f.mock.coverage = input => {
    assert.deepEqual(input.hunks.map(hunk => hunk.path), ['mod0.txt']);
    const hunk = input.hunks[0]!;
    return [input.runId, input.turn, input.snapshot, head,
      [[hunk.id, 'superseded', hunk.targetExcerpt.firstLine, 'Module zero, rewritten.', 'Main rewrote module zero.']],
      'Main keeps module zero in a newer form.'];
  };
  const { result } = await f.post(id);
  assert.equal(result.outcome, 'ai_covered', JSON.stringify(result));
  assert.equal(f.calls(), 2);
  assert.equal(result.coverageEvidence.length, 20);
  assert.match(result.evidence, /19 matched verbatim by Git, 1 confirmed by AI/);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), head);
  assert.ok(existsSync(wt.path));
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
  assert.equal(result.reason, 'coverage_target_missing_or_unsupported');
  assert.equal(f.calls(), 0);
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), head);
  assert.equal(existsSync(join(f.repo, 'fixture.txt')), false);
});

test('maintenance refreshes a legacy conflict and a later batch reviews only its sibling',
  { skip: process.platform !== 'linux' }, async t => {
    const f = fixture(t);
    f.local.writePolicy = 'worktree';
    const worker = await f.start();
    writeFileSync(join(f.repo, 'fixture.txt'), 'target\n');
    f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'outside');
    f.finish(worker.id);
    f.tools.stopMaintenanceTimers();
    const conflict = await prepareSmartMerge(worker.wt).catch(err => err);
    assert.ok(conflict instanceof MergeDecisionRequired);
    const legacy = { batchId: 'historical', turn: 1, status: 'needs_attention', stage: 'awaiting_decision',
      outcome: 'conflict', decisionToken: 'old', snapshot: conflict.snapshot } as const;
    f.tools.tracker.updateWorktree(worker.id, { ...worker.wt, agentMerge: legacy });
    f.local.worktreeAutoAgentMerge = true;
    await f.tools.runScheduledWorktreeMaintenance();
    assert.equal(f.tools.tracker.get(worker.id)?.worktree?.agentMerge?.outcome, 'newly_merged');
    assert.equal(f.calls(), 2);
    f.local.worktreeAutoAgentMerge = false;
    const sibling = await f.start('sibling', 'other.txt');
    f.finish(sibling.id);
    const [first, duplicate] = await Promise.all([f.batch(), f.batch()]);
    assert.deepEqual(first, duplicate);
    assert.deepEqual(first.items.map((item: SmartMergeItem) => item.outcome), ['newly_merged']);
    assert.equal(f.calls(), 3);
    assert.equal(readFileSync(join(f.repo, 'other.txt'), 'utf8'), 'fixture text\n');
    assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8'), 'target\nfixture text\n');
    assert.equal((await f.decide({ ...legacy, runId: worker.id }, 'resolve')).status, 409);
  });

test('a failed proposal stays actionable after a later sibling resolves without replaying either model',
  { skip: process.platform !== 'linux' }, async t => {
    const f = fixture(t);
    f.local.writePolicy = 'worktree';
    const a = await f.start('first', 'a.txt');
    const b = await f.start('second', 'b.txt');
    for (const file of ['a.txt', 'b.txt']) writeFileSync(join(f.repo, file), 'target\n');
    f.git(f.repo, 'add', '.'); f.git(f.repo, 'commit', '-qm', 'target');
    f.finish(a.id); f.finish(b.id);
    let proposals = 0;
    const original = f.mock.propose;
    f.mock.propose = hunks => ++proposals === 1 ? '[]' : original(hunks);
    const batch = await f.batch();
    const pending = batch.items.find((item: SmartMergeItem) => item.outcome === 'conflict');
    assert.ok(pending, JSON.stringify(batch));
    assert.equal(proposals, 2);
    assert.equal(f.calls(), 3);
    assert.notEqual(pending.attemptedSnapshot, pending.snapshot);
    assert.deepEqual((await f.batch()).items, [pending]);
    assert.equal((await f.decide(pending, 'skip')).item.outcome, 'skipped');
    assert.equal(f.calls(), 3);
  });

test('five report gaps and four recovered tool failures reach independent review, automatic commit and user revert', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  writeFileSync(join(wt.path, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  const trace = join(f.stateDir, 'git-events');
  const previousTrace = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = trace;
  t.after(() => {
    if (previousTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previousTrace;
  });
  f.local.worktreeAutoAgentMerge = true;
  f.tools.tracker.updateMeta(id, { requireTaskReport: true });
  const gaps = Array.from({ length: 5 }, (_, i) => 'Check requirement ' + (i + 1));
  for (const gap of gaps.slice(0, 4)) f.tools.tracker.upsertTranscript(id, {
    id: gap, kind: 'tool', toolName: 'test', startedAt: 1, updatedAt: 1, status: 'failed', exitCode: 1,
  });
  f.mock.serialize = items => JSON.stringify({ items: items.map(item => ({ ...item,
    gapConclusions: gaps.map(gap => gap + ' verified against final patch') })) });
  const complete = Promise.withResolvers<void>();
  t.after(f.tools.tracker.subscribe(() => {
    if (f.tools.tracker.get(id)?.worktree?.status === 'merged') complete.resolve();
  }));
  f.tools.tracker.finish(id, { phase: 'completed', response: '```task-report\n' + JSON.stringify({
    runId: id, turn: 1, outcome: 'completed', summary: 'Finished fixture', evidence: ['Checked diff'],
    changedFiles: ['fixture.txt'], gaps }) + '\n```' });
  await Promise.race([complete.promise, new Promise<void>((_, reject) => {
    const timer = setTimeout(() => reject(new Error(JSON.stringify(f.tools.tracker.get(id)?.worktree?.agentMerge))), 5000);
    t.after(() => clearTimeout(timer));
  })]);
  const receipt = f.tools.tracker.get(id)!.worktree!.agentMerge!;
  assert.deepEqual(receipt.progress?.map(p => p.step), ['queued', 'review', 'review', 'passed', 'sync', 'committed']);
  assert.match(receipt.reason!, /Check requirement 5/);
  assert.equal(receipt.progress?.find(event => event.checks)?.checks?.[0]?.status, 'passed');
  assert.ok(f.git(f.repo, 'log', '-1', '--format=%s').includes(id));
  assert.deepEqual((await f.batch()).items, []);
  writeFileSync(join(f.repo, 'fixture.txt'), 'user changed this after integration');
  const blocked = await f.decide({ runId: id, ...receipt }, 'revert');
  assert.match(blocked.error, /^checkout_conflict: fixture.txt/);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), receipt.commit);
  assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8'), 'user changed this after integration');
  writeFileSync(join(f.repo, 'fixture.txt'), 'fixture text\n');
  const undo = await f.decide({ runId: id, ...receipt }, 'revert');
  assert.ok(undo.ok, JSON.stringify(undo));
  assert.equal(undo.item.revertedBy, f.git(f.repo, 'rev-parse', 'main'));
  assert.match(f.git(f.repo, 'log', '-1', '--format=%s'), /^Revert /);
  assert.equal(f.git(f.repo, 'diff', f.base, 'main'), '');
  assert.ok(existsSync(join(wt.path, 'fixture.txt')));
  assert.equal((await f.decide({ runId: id, ...receipt }, 'revert')).item.revertedBy, undo.item.revertedBy);
  const commands = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(event => event.event === 'cmd_name');
  assert.ok(commands.some(event => event.name === 'update-ref') && commands.some(event => event.name === 'revert'));
  assert.ok(commands.every(event => event.name !== 'push'));
});

for (const fix of [true, false]) test('original thread repairs a failed final command: ' + fix, async t => {
  let id = '', original = '', attempts = 0;
  const f = fixture(t, undefined, async request => {
    attempts++;
    assert.equal(request.cwd, original);
    assert.equal(request.resumeThreadId, 'original-thread');
    assert.match(request.prompt, /npm run test[\s\S]*ready/);
    if (fix) writeFileSync(join(original, 'ready'), 'ready');
    return { durationMs: 1, response: '```task-report\n' + JSON.stringify({ runId: id, turn: attempts + 1,
      outcome: 'completed', summary: 'Investigated missing fixture', evidence: ['Edited fixture'], changedFiles: [], gaps: [] }) + '\n```' };
  });
  writeFileSync(join(f.repo, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "process.exit(0)"' } }));
  f.git(f.repo, 'add', 'package.json');
  f.git(f.repo, 'commit', '-qm', 'passing baseline test');
  const base = f.git(f.repo, 'rev-parse', 'HEAD');
  const run = await f.start();
  original = run.wt.path;
  id = run.id;
  f.local.writePolicy = 'worktree';
  writeFileSync(join(original, 'package.json'), JSON.stringify({ scripts: { test: 'node -e "require(\'fs\').accessSync(\'ready\')"' } }));
  f.tools.tracker.finish(id, { phase: 'completed', response: 'Done', threadId: 'original-thread' });
  const { result } = await f.post(id);
  assert.equal(attempts, fix ? 1 : 2, JSON.stringify(result));
  assert.equal(result.repairRounds, attempts);
  assert.equal(result.progress.filter((p: { step: string; reason: string }) => p.step === 'repair' && p.reason === 'resuming_agent').length, attempts);
  assert.equal(result.status, fix ? 'merged' : 'needs_attention', JSON.stringify(result));
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), fix ? result.commit : base);
  if (!fix) assert.ok(result.suggestedAction && result.reason === 'final_check_regression');
});

test('target Git operation waits without spending repairs and retries during maintenance', async t => {
  const f = fixture(t);
  const { id } = await f.start();
  f.finish(id);
  writeFileSync(join(f.repo, '.git/MERGE_HEAD'), f.base);
  const waiting = (await f.post(id)).result;
  assert.ok(waiting.retryWhenIdle);
  assert.equal(waiting.repairRounds ?? 0, 0);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
  rmSync(join(f.repo, '.git/MERGE_HEAD'));
  f.local.worktreeAutoAgentMerge = true;
  await f.tools.runScheduledWorktreeMaintenance();
  assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge?.outcome, 'newly_merged');
});

test('restart recovers an already published candidate with its original commit and a working revert action', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start();
  f.finish(id);
  const { result } = await f.post(id);
  assert.equal(result.plannedCommit, result.commit);
  f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: { ...result, status: 'processing', stage: 'syncing_checkout' } });
  const restored = f.build();
  f.local.worktreeCleanupAfterMerge = true;
  const [recovered] = (await restored.routeActions().smartMerge!('owner')).items;
  assert.equal(recovered?.commit, result.commit);
  assert.equal(recovered?.outcome, 'newly_merged');
  assert.equal(recovered?.cleanup, 'removed', recovered?.cleanupReason);
  assert.ok(!existsSync(wt.path));
  assert.equal(f.git(f.repo, 'branch', '--list', wt.branch), '');
  assert.equal(f.calls(), 1);
  assert.ok((await f.decide(recovered!, 'revert', {}, restored)).ok);
  assert.equal(f.git(f.repo, 'diff', f.base, 'main'), '');
});

for (const mode of ['existing', 'new', 'sandbox', 'timeout'] as const) test('baseline-aware smart merge: ' + mode, async t => {
  let repairs = 0, id = '';
  const f = fixture(t, undefined, async req => {
    repairs++;
    assert.equal(req.resumeThreadId, 'pinned-thread');
    assert.match(req.prompt, /new case/);
    writeFileSync(join(req.cwd, 'fixed'), 'fixed');
    return { durationMs: 1, response: '```task-report\n' + JSON.stringify({ runId: id, turn: 2, outcome: 'completed',
      summary: 'Fixed new case', evidence: ['Checked new case'], changedFiles: [], gaps: [] }) + '\n```' };
  }, mode === 'sandbox' || mode === 'timeout' ? async () =>
    ({ status: mode === 'sandbox' ? 'sandbox_unavailable' : 'timeout', output: '' }) : undefined);
  f.local.writePolicy = 'worktree';
  writeFileSync(join(f.repo, 'package.json'), JSON.stringify({ scripts: { test: 'node fixture-check.cjs' } }));
  writeFileSync(join(f.repo, 'fixture-check.cjs'), [
    'console.log("not ok 1 - existing case");',
    mode === 'new' ? 'if (require("fs").existsSync("fixture.txt") && !require("fs").existsSync("fixed")) console.log("not ok 2 - new case");' : '',
    'process.exitCode = 1;',
  ].join('\n'));
  f.git(f.repo, 'add', 'package.json', 'fixture-check.cjs');
  f.git(f.repo, 'commit', '-qm', 'existing test');
  id = (await f.start()).id;
  f.tools.tracker.finish(id, { phase: 'completed', response: 'Done', threadId: 'pinned-thread' });
  const { result } = await f.post(id);
  assert.equal(result.status, 'merged', JSON.stringify(result));
  assert.equal(repairs, mode === 'new' ? 1 : 0, JSON.stringify(result.progress));
  assert.equal(f.calls(), 1);
  const progress = f.build().tracker.get(id)!.worktree!.agentMerge!.progress!;
  const last = progress.findLast(event => event.checks)!.checks![0]!;
  assert.equal(last.status, 'unverified');
  assert.equal(last.reason, mode === 'sandbox' ? 'sandbox_unavailable' : mode === 'timeout' ? 'timeout' : 'existing_failure', JSON.stringify(last));
  if (mode === 'new') assert.deepEqual(progress.find(event => event.checks)!.checks![0]!.newFailures, ['new case']);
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

test('changed policy rechecks open receipts and preserves explicit deferral', async t => {
  const f = fixture(t);
  for (const [i, reason] of ['run_ineligible', 'target_busy', 'user_skipped'].entries()) {
    const { id, wt } = await f.start('old' + i, 'task' + i);
    f.finish(id);
    f.tools.stopMaintenanceTimers();
    const deferred = reason === 'user_skipped';
    f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: { turn: 1, reason, status: 'needs_attention',
      stage: deferred ? 'complete' : 'awaiting_decision', outcome: deferred ? 'skipped' : 'blocked',
      ...(i === 1 && { policyVersion: MERGE_POLICY_VERSION - 1 }) } });
  }
  await f.tools.runScheduledWorktreeMaintenance();
  const receipts = f.tools.tracker.list().map(r => r.worktree!.agentMerge!);
  assert.equal(receipts.filter(r => r.status === 'merged' && r.policyVersion === MERGE_POLICY_VERSION).length, 2);
  assert.equal(receipts.find(r => r.outcome === 'skipped')?.policyVersion, undefined);
  assert.deepEqual((await f.batch()).items, []);
});

test('index lock waiting expires 24 hours from first wait', async t => {
  const f = fixture(t);
  const { id } = await f.start();
  f.finish(id);
  writeFileSync(join(f.repo, '.git/index.lock'), '');
  const first = (await f.post(id)).result;
  assert.ok(first.retryWhenIdle, JSON.stringify(first));
  t.mock.method(Date, 'now', () => first.firstWaitAt + 24 * 3600 * 1000);
  await f.tools.runScheduledWorktreeMaintenance();
  const receipt = f.tools.tracker.get(id)!.worktree!.agentMerge!;
  assert.equal(receipt.reason, 'waiting_timeout');
  assert.equal(receipt.stage, 'awaiting_decision');
  assert.ok(!receipt.retryWhenIdle);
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

test('repeated target changes stop after three reviewed attempts', async t => {
  const f = fixture(t);
  const { id } = await f.start();
  f.mock.duringReview = async () => { f.git(f.repo, 'commit', '--allow-empty', '-qm', 'outside'); };
  f.finish(id);
  const { result } = await f.post(id);
  assert.equal(f.calls(), 3);
  assert.equal(result.stage, 'awaiting_decision');
  assert.equal(result.reason, 'target_changed');
  assert.ok(!result.retryWhenIdle);
  assert.ok(!existsSync(join(f.repo, 'fixture.txt')));
});
