import { failedTestName, type CheckRunner } from '../../src/adapter/dsh/final-code-checks.ts';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, closeSync, openSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, type TestContext } from 'node:test';
import { LocalAgentDiscovery } from '../../src/adapter/dsh/local-agent-discovery.ts';
import { LocalAgentTools, type LocalAgentRunner } from '../../src/adapter/dsh/local-agent-tools.ts';
import { localAgentSmartMergeRoute, localAgentSmartMergeDecisionRoute } from '../../src/adapter/dsh/local-agent-run-routes.ts';
import { createLocalAgentWorktree } from '../../src/adapter/dsh/local-agent-worktree.ts';
import { createDefaultRoutingConfig } from '../../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig } from '../../src/core/local-agents.ts';
import type { SmartMergeDecision, SmartMergeItem } from '../../src/core/local-agent-runs.ts';

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// Each test owns an independent copy, including its index, objects and refs.
const seed = mkdtempSync(join(tmpdir(), 'octopus-review-seed-'));
let base: string;
after(() => rmSync(seed, { recursive: true, force: true }));
before(() => {
  git(seed, 'init', '--template=', '-qb', 'main');
  git(seed, 'config', 'user.name', 'fixture');
  git(seed, 'config', 'user.email', 'fixture@local');
  writeFileSync(join(seed, '.gitignore'), 'private\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-qm', 'base');
  base = git(seed, 'rev-parse', 'HEAD');
});

export const originalLines = Array.from({ length: 20 }, (_, i) => 'line ' + i + '\n').join('');
export const taskLines = originalLines.replace('line 2\n', 'fixture text\n');
export const userEdit = (s: string) => s.replace('line 17\n', 'my edit\n');

export function fixture(t: TestContext, repair?: LocalAgentRunner, checkScript?: CheckRunner) {
  const root = mkdtempSync(join(tmpdir(), 'octopus-review-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), stateDir = join(root, 'state');
  cpSync(seed, repo, { recursive: true });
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
