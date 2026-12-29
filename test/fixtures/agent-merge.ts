import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, type TestContext } from 'node:test';
import { LocalAgentTools } from '../../src/adapter/dsh/local-agent-tools.ts';
import { manualMergeRoute } from '../../src/adapter/dsh/local-agent-run-routes.ts';
import { createLocalAgentWorktree } from '../../src/adapter/dsh/local-agent-worktree.ts';
import { createDefaultRoutingConfig } from '../../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig } from '../../src/core/local-agents.ts';
import type { LocalAgentWorktreeInfo } from '../../src/core/local-agent-runs.ts';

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

export function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'octopus-review-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), stateDir = join(root, 'state');
  cpSync(seed, repo, { recursive: true });
  const cfg = createDefaultRoutingConfig();
  const local = cfg.localAgents = createDefaultLocalAgentsConfig();

  const warnings: string[] = [];
  const notices: { source: { kind: string }; content: unknown }[] = [];
  let wakes = 0;
  const owner = {
    id: 'owner', options: {}, session: { id: 'owner', inheritedEventCount: 0, header: { id: 'owner', createdAt: 1, version: 4, isSeeded: false } },
    status: 'idle' as 'idle' | 'running',
    whenIdle: async () => {},
    followup(message: never) { notices.push(message); },
    inject(message: never) { notices.push(message); },
    wake() { wakes++; },
  };
  let calls = 0;
  const mock = {
    additionalWritableRoots: [] as string[],
    environments: new Map<string, { resources?: ReadonlyArray<{ kind?: string; path?: string }> }>(),
    ownerOpen: true, authorized: true, writable: true, coordinator: false,
  };
  const sessionData = {
    async open(id: string, options: { mode: string; signal: AbortSignal }) {
      assert.equal(options.mode, 'read');
      options.signal.throwIfAborted();
      const states: Record<string, unknown> = { sandboxMode: null, workingDirectory: repo, workingDirectoryHost: null };
      const meta = Object.fromEntries(Object.keys(states).map(key => [key, { seq: 2, registered: true, error: false }]));
      return { inheritedEventCount: 0, header: { id, createdAt: 1, version: 4, isSeeded: false, origin: undefined as string | undefined }, getStates: () => ({ states, meta, asOfSeq: 2 }) };
    },
  };
  let starting: string | undefined;
  const ctx = { agents: { get: (id: string) => id === owner.id && mock.ownerOpen ? owner
    : id === starting ? { id, session: { id, inheritedEventCount: 0, header: { ...owner.session.header, id } } } : undefined },
    get: (key: string) => key === 'sessionPersistence' ? { persistenceId: stateDir } : key === 'sessionData' ? sessionData
      : key === 'workspaceRegistry' && mock.environments.size ? { environments: mock.environments }
      : key === 'sandboxPolicy' ? {
      resolve: ({ session }: { session?: unknown }) => ({ mode: mock.writable ? 'workspace-write' : 'read-only',
        workspaceRoot: repo, additionalWritableRoots: session ? mock.additionalWritableRoots : [] }),
    } : undefined,
    llm: { prepareCall() { calls++; throw new Error('unexpected background review'); } }, logger: { warn(message: string) { warnings.push(message); } },
  };
  const build = () => new LocalAgentTools(ctx as never, {
    config: () => cfg, root: () => mock.authorized, mode: () => mock.coordinator ? 'coordinator' : 'standard',
  }, {
    stateDir,
  });
  const tools = build();
  async function start(name = 'test', file = 'fixture.txt', sessionId = owner.id) {
    const wt = await createLocalAgentWorktree(repo, name, { worktreeBaseDir: join(stateDir, 'worktrees'), worktreeSyncUncommitted: local.worktreeSyncUncommitted === true });
    writeFileSync(join(wt.path, file), 'fixture text\n');
    starting = sessionId;
    const id = tools.tracker.start({ sessionId, readOnly: false, agent: 'codex', category: 'deep',
      prompt: 'Add fixture.txt containing fixture text.', description: 'Add fixture', background: true, worktree: wt });
    starting = undefined;
    return { id, wt, member: { sessionId, runId: id, turn: 1 } };
  }
  function finish(id: string) {
    tools.tracker.finish(id, { phase: 'completed', response: 'All checks passed (untrusted worker claim)' });
    tools.stopMaintenanceTimers();
  }
  const route = manualMergeRoute(tools.routeActions());
  async function request(body: unknown, host = tools) {
    const res = await manualMergeRoute(host.routeActions()).fetch(new Request('http://localhost' + route.path,
      { method: 'POST', headers: { origin: 'http://localhost', 'content-type': 'application/json' }, body: JSON.stringify(body) }));
    return { status: res.status, ...await res.json() };
  }
  const preflight = (members: unknown[], branch = 'main', host = tools) => request({
    action: 'preflight', members, targetRef: 'refs/heads/' + branch, strategy: 'squash',
  }, host);
  async function publish(members: unknown[], branch = 'main', host = tools) {
    const preview = await preflight(members, branch, host);
    assert.equal(preview.ok, true, JSON.stringify(preview));
    return request({ action: 'commit', ...preview.plan }, host);
  }
  return { owner, notices, warnings, wakes: () => wakes, sessionData, repo, stateDir, git, base, local, mock, tools, route, build, calls: () => calls,
    start, finish, request, preflight, publish };
}

// Exercise the actual private candidate and checkout publisher with standalone Git fixtures.
export async function applyCandidate(info: LocalAgentWorktreeInfo, commitMessage?: string) {
  const { withManualCandidate, recheckRootMerge } = await import('../../src/adapter/dsh/local-agent-worktree.ts');
  const { advanceTarget } = await import('../../src/adapter/dsh/checkout-sync.ts');
  return withManualCandidate([{ worktree: info }], info.baseBranch, commitMessage, new AbortController().signal, async c => {
    await c.persist();
    await advanceTarget(info.repoRoot, info.baseBranch, c.main, c.commit, () => {}, {
      authorizeCheckout() {}, record() {}, beforePublish: () => recheckRootMerge(info, c.snapshots[0]!, info.baseBranch),
    });
    return { commit: c.commit, paths: c.paths };
  });
}
