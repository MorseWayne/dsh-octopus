import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { readFile, writeFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import Commands from '@deepseek-ai/dsh-commands';
import { groupWorkbenchRuns } from '../src/ui/workbench-grouping.ts';
import { NativeHarness } from './helpers.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { BUILTIN_AGENT_MANIFESTS } from '../src/core/agent-adapter.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { LocalAgentDiscovery, installLocalAgentStatusRoute } from '../src/adapter/dsh/local-agent-discovery.ts';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { installLocalAgentRunRoutes } from '../src/adapter/dsh/local-agent-run-routes.ts';
import { TeamRouter } from '../src/adapter/dsh/runtime.ts';
import * as plugin from '../src/index.ts';
import type { Context } from '@deepseek-ai/cordis';

type Route = { path: string; auth?: string; fetch(request: Request): Promise<Response> };
test(
  'Workbench preview, direct dispatch, live transcript, persistence, Git review and chat commands',
  { timeout: 30000 },
  async (t) => {
    const h = await NativeHarness.create();
    t.after(() => h.close());
    await h.unloadRouter();
    h.fibers.push(await h.ctx.plugin(Commands));
    const routes = new Map<string, Route>();
    h.ctx.provide('connection', {
      fetch: {
        register(route: Route) {
          assert.ok(!routes.has(route.path));
          routes.set(route.path, route);
          return () => routes.delete(route.path);
        },
      },
    });
    const repo = join(h.directory, 'checkout');
    await mkdir(repo);
    const git = async (...args: string[]) => (await promisify(execFile)('git', args, { cwd: repo })).stdout.trim();
    await git('init', '-b', 'main');
    await git('config', 'user.name', 'Fixture');
    await git('config', 'user.email', 'fixture@example.invalid');
    await writeFile(join(repo, 'source'), 'baseline\n');
    await git('add', 'source');
    await git('commit', '-m', 'baseline');

    const manifest = { ...BUILTIN_AGENT_MANIFESTS.codex, id: 'fixture', label: 'Fixture', multiAccount: true };
    let turns = 0;
    let verifiedPath = '';
    let finish: (() => void) | undefined;
    const registry = new AgentAdapterRegistry([
      {
        manifest,
        async probe() {
          return {
            id: manifest.id,
            label: manifest.label,
            probedAt: Date.now(),
            enabled: true,
            available: true,
            accounts: [
              { accountId: 'full', signedIn: true, quotaState: 'ok' },
              { accountId: 'empty', signedIn: true, quotaState: 'exhausted' },
            ],
            models: [{ id: 'fixture-model', label: 'Fixture Model', efforts: ['high'] }],
          };
        },
        async executeTurn(request) {
          if (request.prompt.includes('Verify the combined candidate')) {
            verifiedPath = request.cwd;
            return { durationMs: 1, response: 'Verified ' + await readFile(join(request.cwd, 'source'), 'utf8') };
          }
          ++turns;
          await writeFile(join(request.cwd, 'source'), 'change ' + turns + '\n');
          const review = new Promise<void>((resolve) => {
            finish = resolve;
          });
          request.onEvent?.({
            kind: 'message',
            summary: 'review change',
            transcript: { kind: 'message', id: 'answer', text: 'review change', at: Date.now() },
          });
          await review;
          return { durationMs: 1, response: 'change ready', threadId: 'fixture-thread' };
        },
      },
    ]);
    const routing = createDefaultRoutingConfig();
    routing.localAgents = { ...createDefaultLocalAgentsConfig(), writePolicy: 'worktree' };
    let router!: TeamRouter;
    h.routerFiber = await h.ctx.plugin(
      {
        ...plugin,
        async apply(ctx: Context, config: plugin.Config) {
          router = new TeamRouter(ctx, config, { adapterRegistry: registry });
          installLocalAgentRunRoutes(ctx, router.localAgents.tracker, router.localAgents.routeActions());
          await router.start();
        },
      },
      { routing, stateDir: h.directory, agyAcp: { enabled: false } },
    );
    const invoke = (path: string, body?: object, signal?: AbortSignal) => {
      const url = new URL(path, 'http://fixture.local');
      const route = routes.get(url.pathname);
      assert.ok(route, url.pathname);
      return route.fetch(
        new Request(url, {
          ...(signal ? { signal } : {}),
          ...(body ? { method: 'POST', headers: { origin: url.origin, 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
        }),
      );
    };
    for (const suffix of [
      'runs',
      'runs/stream',
      'runs/cancel',
      'runs/delete',
      'runs/resume',
      'runs/handoff',
      'runs/queue',
      'runs/diff',
      'worktrees/manual-merge',
      'runs/discard',
      'runs/start',
    ]) {
      assert.ok(routes.has('/api/octopus/' + suffix));
    }
    const path = '/api/octopus/routing/preview';
    assert.equal(routes.get(path)?.auth, 'required');
    const result = await (await invoke(path, {})).json();
    assert.equal(result.selection.agent, 'fixture');
    assert.equal(result.selection.accountId, 'full');
    assert.match(result.selection.explanation.summary, /Fixture/);
    assert.equal(result.selection.writeBoundary, 'worktree');
    for (const constraint of [{ accountId: 'empty' }, { requiresImage: true }]) {
      const refused = await invoke(path, constraint);
      assert.equal(refused.status, 200);
      assert.equal((await refused.json()).refused, true);
    }
    assert.equal(turns, 0);
    assert.deepEqual(router.localAgents.tracker.list(), []);
    assert.equal(await git('branch', '--list'), '* main');
    assert.equal((await invoke('/api/octopus/runs/start', { prompt: ' ' })).status, 400);
    assert.equal(h.ctx.agents.list().length, 0);
    const root = await h.lead();
    root.session.append('workspace-root/change', { cwd: repo });
    h.fibers.push(await h.ctx.plugin(ctx => ctx.provide('sandboxPolicy', {
      resolve: () => ({ mode: 'workspace-write', workspaceRoot: repo }),
    } as never)));
    for (const action of ['conflict', 'squash', 'discard']) {
      const path = '/api/octopus/runs/start';
      const receipt = await (await invoke(path, { prompt: 'Make the requested edit', cwd: repo })).json();
      assert.equal(receipt.ok, true, receipt.error);
      const runId = receipt.runId;
      const controller = new AbortController();
      const stream = await invoke('/api/octopus/runs/stream?runId=' + runId, undefined, controller.signal);
      const reader = stream.body!.getReader();
      try {
        let received = '';
        while (!received.includes('review change')) {
          const chunk = await reader.read();
          assert.ok(!chunk.done);
          received += new TextDecoder().decode(chunk.value);
        }
        assert.ok(finish);
        finish();
        finish = undefined;
        while (!received.includes('"phase":"completed"'))
          received += new TextDecoder().decode((await reader.read()).value);
      } finally {
        controller.abort();
        await reader.cancel();
      }
      const { run } = await (await invoke('/api/octopus/runs?runId=' + runId)).json();
      assert.equal(run.callId, undefined);
      assert.equal(run.sessionId, root.id);
      assert.equal(run.evidence.approvalPolicy, 'auto');
      assert.equal(run.evidence.accountId, 'full');
      assert.equal(run.evidence.writeBoundary, 'worktree');
      assert.deepEqual(run.evidence.changedFiles, ['source']);
      if (action === 'conflict') {
        const list = await (await invoke('/api/octopus/runs')).json();
        const ctrl = new AbortController();
        const stream = await invoke('/api/octopus/runs/stream', undefined, ctrl.signal);
        const reader = stream.body!.getReader();
        try {
          const snapshot = new TextDecoder().decode((await reader.read()).value);
          const data = snapshot.split('\n').find(line => line.startsWith('data: '));
          assert.ok(data);
          for (const listing of [list, JSON.parse(data.slice(6))]) {
            const [listed] = listing.runs;
            assert.deepEqual(listed.evidence.changedFiles, ['source']);
            assert.equal(listed.transcript, undefined);
            assert.equal(listed.response, undefined);
            assert.equal(listed.taskReport, undefined);
            const groups = groupWorkbenchRuns(listing.runs, undefined, { query: 'SOURCE' });
            assert.deepEqual(groups.flatMap(group => group.runs.map(row => row.runId)), [runId]);
          }
        } finally {
          ctrl.abort();
          await reader.cancel();
        }
      }
      assert.ok(run.transcript.some((item: { text?: string }) => item.text === 'review change'));
      router.localAgents.tracker.flushToDisk();
      const recovered = new LocalAgentRunTracker({ storagePath: join(h.directory, 'local-agent-runs.json') });
      assert.deepEqual(recovered.get(runId)?.evidence, run.evidence);
      const diff = await (await invoke('/api/octopus/runs/diff?runId=' + runId)).json();
      assert.deepEqual(
        diff.files.map((f: { path: string }) => f.path),
        ['source'],
      );
      assert.match(diff.diff, /\+change/);
      await router.localAgents.reconcileSingleRun(runId);
      const endpoint = '/api/octopus/worktrees/manual-merge';
      const members = [{ sessionId: root.id, runId, turn: run.turns }];
      const preview = async () => (await invoke(endpoint, { action: 'preflight', strategy: 'squash',
        targetRef: 'refs/heads/main', commitMessage: 'Review ' + action, members })).json();
      const ready = await preview();
      assert.ok(ready.ok, JSON.stringify(ready));
      const submit = () => invoke(endpoint, { ...ready.plan, action: 'commit' });
      if (action === 'conflict') {
        await writeFile(join(repo, 'source'), 'concurrent main edit\n');
        await git('commit', '-am', 'main edit');
        const mainHead = await git('rev-parse', 'HEAD');
        assert.deepEqual((await preview()).paths, ['source']);
        assert.equal((await submit()).status, 409);
        assert.equal(await git('rev-parse', 'HEAD'), mainHead);
        assert.equal(await readFile(join(run.worktree.path, 'source'), 'utf8'), 'change ' + turns + '\n');
      } else if (action === 'squash') {
        const delivery = '/api/octopus/runs/delivery';
        const scope = { sessionId: root.id, members: [{ runId, turn: run.turns }] };
        const grouped = await invoke(delivery, { action: 'group', title: 'Check combined edits', ...scope });
        assert.equal(grouped.status, 200);
        const ready = await (await invoke(endpoint, { action: 'preflight', members, strategy: 'squash',
          targetRef: 'refs/heads/main' })).json();
        const verification = await (await invoke(delivery, { ...scope, action: 'verify',
          head: ready.plan.targetCommit, tree: ready.candidateTree, targetRef: ready.plan.targetRef })).json();
        assert.ok(verification.ok, JSON.stringify(verification));
        await t.waitFor(() => assert.ok(router.localAgents.tracker.turnResult(verification.runId, 1)));
        const execution = router.localAgents.tracker.get(verification.runId)!;
        assert.equal(execution.phase, 'completed', execution.error);
        assert.notEqual(verifiedPath, run.worktree.path);
        assert.notEqual(verifiedPath, repo);
        assert.equal(execution.verification?.tree, ready.candidateTree);
        assert.equal(execution.responsePreview?.trim(), 'Verified change ' + turns);
        assert.equal(await git('rev-parse', 'HEAD'), ready.plan.targetCommit);
        const result = await (await submit()).json();
        assert.equal(result.ok, true, result.error);
        assert.equal(await git('log', '-1', '--format=%s'), 'Review squash');
        assert.equal((await submit()).status, 409);
      } else {
        const discard = '/api/octopus/runs/discard';
        assert.equal((await invoke(discard, { runId })).status, 409);
        const { pin } = await (await invoke(discard, { previewRunId: runId, turn: run.turns })).json();
        assert.ok(pin);
        assert.equal((await invoke(discard, { runId, ...pin })).status, 200);
        assert.equal(await readFile(join(repo, 'source'), 'utf8'), 'change ' + (turns - 1) + '\n');
      }
      assert.equal(await git('status', '--porcelain'), '');
    }
    const other = await h.lead('other-root');
    const empty = await h.ctx.commands.execute(other, '/octo runs', [], h.signals.signal);
    assert.equal(empty?.result.text, 'No recent runs.');
    const owned = router.localAgents.tracker.start({ sessionId: root.id, category: 'scout',
      description: 'Owned review', agent: 'fixture', background: true, readOnly: true });
    router.localAgents.tracker.finish(owned, { phase: 'completed', response: 'Reviewed' });
    for (const [command, expected] of [
      ['/octo', /left sidebar/],
      ['/octo status', /full/],
      ['/octo doctor', /AGY|Antigravity/i],
      ['/octo runs', new RegExp(`^${owned} .*completed[^\\n]*$`, 'm')],
      ['/octo preview deep', /Fixture/],
      ['/agy-acp status', /AGY|Antigravity/i],
    ] as const) {
      const result = await h.ctx.commands.execute(root, command, [], h.signals.signal);
      assert.equal(result?.result.kind, 'success', command);
      assert.match(result!.result.text ?? '', expected);
    }
  },
);

test('AGY starts resolve the requested live root and create a parent only when needed', async (t) => {
  const h = await NativeHarness.create();
  t.after(() => h.close());
  const routing = createDefaultRoutingConfig();
  routing.localAgents = createDefaultLocalAgentsConfig();
  const parents: string[] = [];
  const directories: string[] = [];
  const registry = new AgentAdapterRegistry([
    {
      manifest: BUILTIN_AGENT_MANIFESTS.agy,
      requiresParent: true,
      async probe() {
        return {
          id: 'agy',
          label: 'AGY fixture',
          enabled: true,
          available: true,
          probedAt: 1,
          models: [{ id: 'fixture', label: 'fixture', efforts: [] }],
        };
      },
      async executeTurn(request) {
        parents.push(String(request.parentAgent?.id));
        directories.push(request.cwd);
        return { response: 'ok', durationMs: 1 };
      },
    },
  ]);
  const access = {
    config: () => routing,
    root: (agent: { session: { header: { origin?: string } } }) => agent.session.header.origin !== 'subagent',
  };
  const tools = new LocalAgentTools(h.ctx, access, { adapterRegistry: registry, stateDir: h.directory });
  const noSessions = new LocalAgentTools({ get() {}, agents: { list: () => [] } } as never, access, {
    adapterRegistry: registry,
    stateDir: h.directory,
  });
  const missing = await noSessions.startRunFromUi({ prompt: 'inspect', cwd: h.directory });
  assert.ok(!missing.ok && missing.status === 409);
  assert.equal(noSessions.tracker.list().length, 0);
  const routes = new Map<string, Route>();
  h.ctx.provide('connection', { fetch: { register(route: Route) { routes.set(route.path, route); return () => {}; } } });
  h.fibers.push(await h.ctx.plugin({ apply(scope: Context) { installLocalAgentRunRoutes(scope, tools.tracker, tools.routeActions()); } }));
  const start = async (body = {}) => {
    const route = routes.get('/api/octopus/runs/start')!;
    assert.equal(route.auth, 'required');
    const response = await route.fetch(new Request('http://localhost' + route.path, {
      method: 'POST', body: JSON.stringify({ prompt: 'inspect', ...body }),
    }));
    return { status: response.status, ...await response.json() };
  };
  const run = async (body: object, directory: string) => {
    const result = await start(body);
    assert.ok(result.ok, JSON.stringify(result));
    if (!tools.tracker.turnResult(result.runId, 1)) await new Promise<void>(resolve => {
      const off = tools.tracker.subscribe(() => { if (tools.tracker.turnResult(result.runId, 1)) { off(); resolve(); } });
    });
    assert.equal(tools.tracker.get(result.runId)?.phase, 'completed');
    assert.equal(directories.at(-1), directory);
    assert.equal(tools.tracker.get(result.runId)?.sessionId, parents.at(-1));
    return result.runId;
  };
  const refused = async (body: object) => {
    const count = tools.tracker.list().length;
    const result = await start(body);
    assert.equal(result.status, 409, JSON.stringify(result));
    assert.equal(tools.tracker.list().length, count);
    return result;
  };
  await refused({ sessionId: 'stale-before-create' });
  for (const body of [{}, { cwd: './relative' }]) assert.match((await refused(body)).error, /absolute working directory/);
  const first = await run({ cwd: h.directory }, h.directory);
  const firstOwner = parents.at(-1)!;
  await run({}, h.directory);
  assert.equal(parents.at(-1), firstOwner);
  const second = await h.lead();
  const secondDir = join(h.directory, 'second-project');
  await mkdir(secondDir);
  await h.ctx.workingDirectory.set(second, secondDir);
  assert.deepEqual(new Set((await refused({})).sessionIds), new Set([firstOwner, String(second.id)]));
  await refused({ sessionId: 'stale-session' });
  assert.deepEqual(new Set((await refused({ sourceRunId: 'deleted-task' })).sessionIds), new Set([firstOwner, String(second.id)]));
  await refused({ sourceRunId: first, sessionId: String(second.id) });
  const selected = await run({ sessionId: String(second.id) }, secondDir);
  assert.equal(parents.at(-1), String(second.id));
  await run({ sourceRunId: selected }, secondDir);
  assert.equal(parents.at(-1), String(second.id));
  tools.tracker.flushToDisk();
});

test(
  'installed DSH exact routes authorize the owner',
  { skip: !process.env.DSH_INSTALL_DIR },
  async (t) => {
    const require = createRequire(join(process.env.DSH_INSTALL_DIR!, 'package.json'));
    const connectionPackage = '@deepseek-ai/dsh-client-connection';
    const { HostConnectionService, ConnectionAuthentication } = require(connectionPackage);
    class WrappedConnection extends HostConnectionService {
      get fetch() {
        const registry = super.fetch;
        return { register: (route: Route) => registry.register(route) };
      }
    }
    const connectionModule = pathToFileURL(require.resolve(connectionPackage));
    connectionModule.hash = 'independent-host-module';
    const separateModule = await import(connectionModule.href);
    assert.notEqual(separateModule.HostConnectionService.prototype, HostConnectionService.prototype);
    const statusPath = '/api/octopus/status';
    for (const [variant, Connection] of [
      ['direct', HostConnectionService],
      ['wrapped', WrappedConnection],
      ['separate module instance', separateModule.HostConnectionService],
      ['existing exact route', HostConnectionService],
      ['late Connection', HostConnectionService],
    ] as const) {
      await t.test(variant, async (t) => {
        const ctx: Context = new (require('@deepseek-ai/cordis').Context)();
        const dir = await mkdtemp(join(tmpdir(), 'octopus-host-routes-'));
        t.after(async () => {
          await ctx.fiber.dispose();
          await rm(dir, { recursive: true, force: true });
        });
        let connection: InstanceType<typeof HostConnectionService>;
        const mountConnection = async () => {
          await ctx.plugin(ConnectionAuthentication);
          await ctx.plugin({
            inject: ['connection.authentication'],
            apply(scope: Context) {
              connection = new Connection(scope, []);
            },
          });
        };
        if (variant !== 'late Connection') await mountConnection();
        if (variant === 'existing exact route') {
          await ctx.plugin({
            inject: ['connection'],
            apply(scope: Context) {
              const host = scope.get('connection');
              host.fetch.register({
                path: statusPath, auth: 'required', methods: ['GET'], requestBody: 'buffered',
                fetch: async () => Response.json({ existing: true }),
              });
            },
          });
        }
        const discovery = new LocalAgentDiscovery({ adapterRegistry: new AgentAdapterRegistry([]) });
        const tracker = new LocalAgentRunTracker();
        let manualCalls = 0;
        const plugin = await ctx.plugin({
          apply(scope: Context) {
            installLocalAgentStatusRoute(scope, createDefaultLocalAgentsConfig, discovery, () => []);
            installLocalAgentRunRoutes(scope, tracker, {
              start: async () => ({ ok: false, status: 409, error: 'fixture' }),
              preview: async () => ({ ok: false, refused: true, error: 'fixture' }),
              manualMerge: async () => { manualCalls++; return { ok: true, action: 'targets', targets: [] }; },
              handoff: async () => ({ ok: false, status: 409, error: 'fixture' }),
              worktrees: async () => ({ ok: true, snapshot: {
                baseDir: dir, totalCount: 0, totalBytes: 0, safeCleanCount: 0, safeCleanBytes: 0,
                pendingCount: 0, orphanCount: 0, liveCount: 0, autoCleanDays: 7, items: [], scannedAt: 0,
              } }),
            });
          },
        });
        if (variant === 'late Connection') {
          assert.ok(ctx.logger.buffer.some(log => log.type === 'warn' && log.args[0].includes('waiting for the Host Connection service')));
          await mountConnection();
        }
        const fetch = connection!.createSharedFetchHandler('/api').fetch;
        const guest = connection!.createPeer({ principal: { kind: 'guest' } });
        const request = (path: string, body?: string) =>
          new Request('http://localhost' + path, body === undefined ? {} : { method: 'POST', headers: { origin: 'http://localhost', host: 'localhost', 'content-type': 'application/json' }, body });
        const routes: Array<[string, number, string?]> = [
          ['/api/octopus/status?snapshot=1', 200],
          ['/api/octopus/host-tools', 200],
          ['/api/octopus/runs', 200],
          ['/api/octopus/worktrees', 200],
          ['/api/octopus/runs/start', 409, '{"prompt":"fixture"}'],
          ['/api/octopus/worktrees/manual-merge', 200, '{"action":"targets","members":[{"runId":"r","sessionId":"s","turn":1}]}'],
          ['/api/octopus/runs/handoff', 409, '{"runId":"x","targetAgent":"agy"}'],
          ['/api/octopus/routing/preview', 200, '{}'],
        ];
        const statuses = await Promise.all(routes.map(async ([path, , body]) => [
          path,
          (await fetch(request(path, body), guest)).status,
          (await fetch(request(path, body), connection!.browserPeer)).status,
        ]));
        assert.deepEqual(statuses, routes.map(([path, status]) => [path, 403, status]));
        assert.equal(manualCalls, 1, 'only the authenticated owner reaches manual merge');
        const owner = connection!.browserPeer;
        if (variant === 'existing exact route') {
          assert.deepEqual(await (await fetch(request(statusPath), owner)).json(), { existing: true });
          assert.ok(ctx.logger.buffer.some(log => log.type === 'warn' && log.args.length === 1 &&
            log.args[0].includes(`could not register the Host Connection exact route ${statusPath}`)));
        } else {
          assert.deepEqual(await (await fetch(request(statusPath + '?snapshot=1'), owner)).json(), { agents: [] });
        }
        await plugin.dispose();
        for (const path of ['/api/octopus/status', '/api/octopus/worktrees', '/api/octopus/runs']) {
          assert.equal((await fetch(request(path), owner)).status, path === statusPath && variant === 'existing exact route' ? 200 : 404, path);
        }
      });
    }
  },
);

test('a missing Host Fetch registry reports only a sanitized diagnostic', async (t) => {
  const { Context } = createRequire(import.meta.url)('@deepseek-ai/cordis');
  const ctx: Context = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin({
    apply(scope: Context) {
      scope.provide('connection', {
        get fetch() { throw new Error('PRIVATE_HOST_DETAILS'); },
      });
    },
  });
  await ctx.plugin({
    apply(scope: Context) {
      installLocalAgentStatusRoute(scope, createDefaultLocalAgentsConfig, new LocalAgentDiscovery());
    },
  });
  assert.deepEqual(ctx.logger.buffer.map(log => log.args), [
    ['Octopus cannot mount discovery routes without the Host Connection exact Fetch registry.'],
  ]);
});

test('shipped client registers native slots, navigates the global layout and retains the headless editor', async context => {
  const require = createRequire(import.meta.url);
  const source = await readFile(require.resolve('dsh-octopus/client'), 'utf8');
  for (const hasLayout of [false, true]) {
    const slots = new Map<string, React.ComponentType<any>>();
    const panels: Array<string | null> = [];
    const buttons = new Map<string, () => void>();
    const cleanup: Array<() => void> = [];
    const requests: Array<{ url: string; body: unknown }> = [];
    let submit: (event: unknown) => Promise<void>;
    let selectedDetail: string | undefined;
    let openTask: () => void;
    let showCurrent: () => void;
    let taskForm: React.ComponentType<any>;
    let taskFormProps: Record<string, unknown>;
    let copy: Record<string, string> = {};
    let zh: Record<string, string> = {};
    const t = (key: string) => copy[key] ?? key;
    const form = {
      getSnapshot: () => ({ status: 'ready', writable: true, value: {}, revision: 1 }),
      subscribe: () => () => {},
    };
    const opened: string[] = [];
    let observeActivity!: (sessionId: string) => { getSnapshot(): readonly any[]; subscribe(notify: () => void): () => void };
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const ctx = {
      resources: { register: () => () => {} },
      sidebarRightTabs: { register: () => () => {} },
      sidebarRight: { openResource: (address: string) => opened.push(address) },
      sessionPanelActivities: { register(source: { id: string; observe: typeof observeActivity }) {
        assert.equal(source.id, 'local-agents');
        observeActivity = source.observe;
        return () => {};
      } },
      ...(hasLayout
        ? {
            layout: {
              selectPanel(panel: string | null) {
                panels.push(panel);
              },
            },
          }
        : {}),
      locale: {
        register(_ns: string, dictionaries: { en: typeof copy; zh: typeof copy }) {
          copy = dictionaries.en;
          zh = dictionaries.zh;
          return () => {};
        },
        bind: () => t,
      },
      configForms: { get: () => form, whileServed: (_ids: string[], register: () => void) => register() },
      slots: {
        inject: (_key: string, register: () => void) => register(),
        register(opt: { name: string; key?: string; id?: string }, component: React.ComponentType<any>) {
          slots.set([opt.name, opt.key ?? opt.id].join('/'), component);
          return () => {};
        },
      },
      effect(fn: () => () => void) {
        cleanup.push(fn());
      },
      inject(keys: string[], register: (scope: unknown) => void) {
        if (keys.includes('sessionPanelActivities') || keys.includes('sidebarRightTabs')) register(ctx);
      },
      on() {},
      get() {},
      remote: { models: { catalog() {} } },
    };
    const jsx = require('react/jsx-runtime');
    const capture = (render: typeof jsx.jsx) => (type: unknown, props: any, key: unknown) => {
      if (type === 'details' && props.className === 'wt-task-panel wt-dock-panel') {
        assert.equal(key, undefined, 'snapshot changes must not remount the dock disclosure');
        assert.equal(props.open, undefined, 'the browser owns the user’s open or closed choice');
      }
      if (props?.workbench && props.runId) selectedDetail = props.runId;
      if (type === 'button' && props.className === 'oct-run-main') openTask = props.onClick;
      if (type === 'button' && props.title === 'Current') showCurrent = props.onClick;
      if (type === 'form') submit = props.onSubmit;
      if (typeof type === 'function' && props?.simulator && props?.config && props?.agents) { taskForm = type as React.ComponentType<any>; taskFormProps = props; }
      if (type === 'button' && typeof props.children === 'string') buttons.set(props.children, props.onClick);
      return render(type, props, key);
    };
    const loader = {
      load(entry: { id: string; factory: (load: typeof require) => { apply(context: typeof ctx): void } }) {
        assert.equal(entry.id, 'dsh-octopus');
        entry
          .factory((id: string) =>
            id === 'react/jsx-runtime' ? { ...jsx, jsx: capture(jsx.jsx), jsxs: capture(jsx.jsxs) } : require(id),
          )
          .apply(ctx);
      },
    };
    const today = (hour: number, minute: number) => new Date(2026, 0, 2, hour, minute).getTime();
    runInNewContext(source, {
      Date: class extends Date {
        constructor(at = today(15, 0)) { super(at); }
      },
      window: { __ModuleLoader__: loader, location: new URL('http://fixture.local/dsh/') },
      console,
      URL,
      TextEncoder,
      TextDecoder,
      AbortController,
      setTimeout,
      clearTimeout,
      FormData: class extends Map {
        constructor(form: { fields: Iterable<readonly [string, string]> }) {
          super(form.fields);
        }
      },
      async fetch(url: string, init: RequestInit) {
        if (url.includes('/runs/stream')) {
          assert.equal(new URL(url).searchParams.has('sessionId'), false);
          return new Response(new ReadableStream({ start(controller) { stream = controller; } }));
        }
        requests.push({ url, body: JSON.parse(String(init.body)) });
        return Response.json({
          ok: true,
          runId: 'ui-run',
          selection: { explanation: { summary: 'fixture', excluded: [] } },
        });
      },
    });
    for (const name of ['local_agent_delegate', 'local_agent_status', 'local_agent_worktree']) {
      assert.ok(slots.has('tool.call.toolview/' + name));
    }
    const dock = slots.get('conversation.input.dock/local-agent-worktrees')!;
    assert.equal(renderToStaticMarkup(React.createElement(dock, { sessionId: 'empty', t })), '');
    const sessionId = 'dock-session';
    const run = { runId: 'first', sessionId, turns: 1, readOnly: false, description: 'Fix toolbar', finishedAt: 1, phase: 'completed',
      receipt: { source: 'worker', delivery: 'answer' }, worktree: { status: 'active', repoRoot: '/repo', branch: 'toolbar', directoryIdentity: '1/2' } };
    const foreignRun = { ...run, runId: 'foreign', sessionId: 'other-session', description: 'Foreign leak' };
    let updated = Promise.withResolvers<void>();
    assert.equal(slots.has('conversation.session.panel.section/local-agents'), false);
    const activityList = observeActivity(sessionId);
    const unsubscribe = activityList.subscribe(() => updated.resolve());
    const publish = async (...runs: object[]) => {
      updated = Promise.withResolvers<void>();
      stream.enqueue(new TextEncoder().encode('event: snapshot\ndata: ' + JSON.stringify({ runs }) + '\n\n'));
      await updated.promise;
    };
    const renderDock = (dict = copy) => renderToStaticMarkup(React.createElement(dock, {
      sessionId,
      t: (key: string, params?: Record<string, string | number>) =>
        (dict[key] ?? key).replace(/\{(\w+)\}/g, (match, name) => String(params?.[name] ?? match)),
    }));
    const activity = slots.get('conversation.session.panel.section/local-agent-review')!;
    const renderReview = () => renderToStaticMarkup(React.createElement(activity, { sessionId, t }));
    const badge = slots.get('conversation.session.panel.section.actions/local-agents')!;
    const renderBadge = () => renderToStaticMarkup(React.createElement(badge, { sessionId, t })).split('</style>').pop()!;
    const dockHeader = (html: string) => {
      const header = html.match(/<details class="wt-task-panel wt-dock-panel"><summary>(.*?)<\/summary><div class="wt-tray">/);
      assert.ok(header, 'the dock starts closed with its summary outside the scrolling tray');
      return header[1]!;
    };
    try {
      const live = { ...run, runId: 'live', phase: 'running', startedAt: 123, turns: 2, canCancel: true };
      await publish(run, foreignRun, live);
      const rows = activityList.getSnapshot();
      assert.equal(activityList.getSnapshot(), rows);
      assert.deepEqual(Array.from(rows, row => row.status), ['attention', 'running']);
      assert.equal(rows[0].onStop, undefined);
      assert.equal(rows[0].time, run.finishedAt);
      assert.equal(rows[1].time, live.startedAt);
      assert.equal(rows[1].action.kind, 'goto');
      rows[1].action.onClick();
      assert.match(opened.pop()!, /local-agent\/run\/live/);
      await publish(run, foreignRun, { ...live, turns: 3 });
      assert.notEqual(activityList.getSnapshot()[1].id, rows[1].id);
      assert.equal(await rows[1].onStop(), true);
      const stop = requests.pop()!;
      assert.match(stop.url, /runs\/cancel$/);
      assert.deepEqual(stop.body, { runId: 'live', turn: 2 });
      const requestCount = requests.length;
      const single = renderDock();
      assert.equal(requests.length, requestCount);
      assert.doesNotMatch(single, /<details class="wt-task-panel">/);
      for (const pattern of [/>Fix toolbar</, />toolbar</, />View Diff</, /data-manual-merge="first"/, />Discard</]) assert.match(single, pattern);
      assert.doesNotMatch(single, /Foreign leak/);
      assert.match(single, /<div class="wt-dock-shell"/);
      assert.match(single, /\.wt-tray\s*\{[^}]*max-height:[^}]*dvh[^}]*overflow:\s*auto/);
      assert.match(dockHeader(single), />Tasks and deliveries<.*>1 pending</);
      assert.match(dockHeader(renderDock(zh)), />任务与交付<.*>1 项待处理</);
      assert.match(single, /<div\b[^>]*class="wt-task wt-task-single"[^>]*\bdata-run-id="first"/);
      await publish({ ...run, worktree: { ...run.worktree, status: 'merged' } });
      assert.equal(renderDock(), '');
      assert.match(renderReview(), /Merge history/);
      assert.equal(activityList.getSnapshot().length, 0);
      assert.equal(renderBadge(), '');
      await publish({ ...run, worktree: { ...run.worktree, status: 'merged', agentMerge: {
        status: 'merged', stage: 'syncing_checkout', plannedCommit: 'a'.repeat(40),
      } } });
      assert.match(dockHeader(renderDock()), />1 pending</);
      assert.match(renderDock(), /data-pending="true"/);

      if (hasLayout) await context.test('only current tasks surface by default and UI reads leave coordinator results pending', async () => {
        const main = slots.get('main/octopus')!;
        const renderTasks = () => {
          selectedDetail = undefined;
          return renderToStaticMarkup(React.createElement(main, { t }));
        };
        const answer = { ...run, worktree: undefined, receipt: undefined, runId: 'answer', description: 'Review answer',
          routeDecision: { source: 'coordinator' } };
        const archived = { ...live, runId: 'hidden', description: 'Archived task', sessionArchived: true };
        const history = { ...answer, runId: 'old', description: 'Past answer' };
        await publish({ ...answer, phase: 'running' });
        await publish(history, archived, { ...answer, resultPendingTurn: 1 });
        const row = activityList.getSnapshot()[0];
        assert.equal(activityList.getSnapshot().length, 1);
        assert.match(row.text, /New/);
        assert.match(renderBadge(), /unread/);
        row.action.onClick();
        assert.equal(activityList.getSnapshot()[0].text, answer.description);
        assert.doesNotMatch(renderBadge(), /unread/);
        assert.match(renderBadge(), /Unknown/);
        const current = renderTasks();
        assert.match(current, /aria-pressed="true">Current/);
        assert.match(current, />Review answer</);
        assert.doesNotMatch(current, /Past answer|Archived task/);
        assert.equal(selectedDetail, answer.runId);
        const direct = { ...answer, runId: 'direct', description: 'Direct answer', routeDecision: { source: 'workbench' } };
        await publish({ ...direct, phase: 'running' }, { ...answer, phase: 'running', turns: 2 });
        await publish(direct, { ...answer, turns: 2, finishedAt: 2 }, archived, history);
        assert.equal(activityList.getSnapshot().length, 0);
        assert.equal(renderBadge(), '');
        const empty = renderTasks();
        assert.match(empty, /No current tasks. Select All/);
        assert.match(empty, /aria-label="Unread workbench results"/);
        assert.doesNotMatch(empty, />Direct answer<|>Review answer<|Past answer|Archived task/);
        assert.equal(selectedDetail, undefined);
        await publish({ ...answer, turns: 2, finishedAt: 2 });
        assert.doesNotMatch(renderTasks(), /Unread workbench results/);

        await publish({ ...direct, phase: 'running' });
        assert.match(renderTasks(), />Direct answer</);
        openTask!();
        assert.equal(panels.pop(), 'octopus');
        await publish(direct);
        assert.doesNotMatch(renderTasks(), />Direct answer</);
        assert.equal(selectedDetail, direct.runId, 'a direct result stays open after leaving the task rail');
        showCurrent!();
        renderTasks();
        assert.equal(selectedDetail, undefined);
      });
      const grouped = { ...live, deliveryGroup: 'Release' };
      await publish(grouped);
      assert.doesNotMatch(dockHeader(renderDock()), /wt-dock-status/);
      await publish(grouped, { ...run, deliveryGroup: 'Release', phase: 'failed' });
      assert.match(dockHeader(renderDock()), />1 pending</);
      await publish(run, foreignRun);
      const sidebar = renderReview();
      assert.doesNotMatch(sidebar, /Foreign leak/);
      assert.doesNotMatch(sidebar, /<details class="wt-task-panel wt-dock-panel"/);
      assert.match(sidebar, /<details class="wt-task-panel" open=""/);
      assert.equal(sidebar.split('>Fix toolbar<').length - 1, 1);
      assert.match(sidebar, />Discard</);
      const times = (html: string) => Array.from(html.matchAll(/<time\b[^>]*>([^<]+)<\/time>/g), m => m[1]);
      if (hasLayout) await context.test('dock timestamps follow local calendar days and task phases', async () => {
        const start = today(13, 18);
        await publish({ ...run, startedAt: new Date(2026, 0, 1, 23, 59).getTime(), finishedAt: today(0, 1) });
        assert.deepEqual(times(renderDock()), ['Started 01/01, 23:59', 'Ended 00:01']);
        assert.deepEqual(times(renderDock(zh)), ['01/01 23:59 开始', '00:01 结束']);
        await publish({ ...run, phase: 'killed', startedAt: new Date(2025, 11, 31, 23, 59).getTime(), finishedAt: 0 });
        assert.deepEqual(times(renderDock()), ['Started 12/31/2025, 23:59']);
        assert.deepEqual(times(renderDock(zh)), ['2025/12/31 23:59 开始']);
        await publish({ ...run, startedAt: -1, finishedAt: 9e15 });
        assert.deepEqual(times(renderDock()), []);
        await publish({ ...run, finishedAt: today(0, 0) });
        assert.deepEqual(times(renderDock()), ['Ended 00:00']);
        await publish({ ...grouped, startedAt: start, updatedAt: today(13, 35) },
          { ...run, deliveryGroup: 'Release', phase: 'failed', startedAt: today(13, 20), finishedAt: today(13, 30), updatedAt: today(13, 31) },
          { ...run, deliveryGroup: 'Release', runId: 'stopped', phase: 'killed', startedAt: today(13, 22), finishedAt: today(13, 34), updatedAt: 9e15 });
        const html = renderDock(zh);
        assert.deepEqual(times(html), ['13:35 更新', '13:18 开始', '13:20 开始', '13:30 结束', '13:22 开始', '13:34 结束']);
        assert.ok(html.includes('dateTime="' + new Date(start).toISOString() + '"'));
        assert.deepEqual(times(dockHeader(html)), []);
        assert.deepEqual(times(renderToStaticMarkup(React.createElement(activity, { sessionId, t }))), []);
      });
      if (hasLayout) await context.test('only recorded merge times appear in dock history, even after cleanup', async () => {
        const merged = { ...run, startedAt: today(10, 0), finishedAt: today(10, 5), updatedAt: today(12, 0),
          worktree: { ...run.worktree, status: 'merged', mergedAt: today(11, 0), directoryRemovedAt: today(11, 45) } };
        const pending = { ...run, runId: 'pending', finishedAt: undefined };
        await publish(pending, merged);
        assert.deepEqual(times(renderDock()), ['Started 10:00', 'Ended 10:05', 'Merged 11:00']);
        for (const fields of [{ mergedAt: undefined }, { acknowledgedWithoutProof: true }]) {
          await publish(pending, { ...merged, worktree: { ...merged.worktree, ...fields } });
          assert.deepEqual(times(renderDock()), ['Started 10:00', 'Ended 10:05']);
        }
        const commit = 'c'.repeat(40);
        const member = (runId: string, mergedAt?: number) => ({ ...merged, runId, worktree: {
          ...merged.worktree, mergedAt, mergeCommit: commit, agentMerge: {
            batchId: 'batch', status: 'merged', stage: 'complete', outcome: 'newly_merged', verified: true,
            commit, plannedCommit: commit, checkoutSync: { commit, head: 'a'.repeat(40) }, cleanup: 'removed',
            manual: { runId, sessionId, turn: 1, memberCount: 2, targetRef: 'refs/heads/main', repoId: 'repo',
              delivery: { group: 'Release', tree: 'b'.repeat(40), checks: [], fileCount: 2 } },
          },
        } });
        await publish(member('a', today(11, 1)), member('b', today(11, 2)));
        assert.equal(renderDock(), '');
        assert.match(renderReview(), /data-batch-id="batch"/);
        await publish(pending, member('a', today(11, 1)), member('b', today(11, 2)));
        const batch = renderDock();
        assert.match(batch, /data-batch-id="batch"/);
        const tasks = ['Started 10:00', 'Ended 10:05', 'Started 10:00', 'Ended 10:05'];
        assert.deepEqual(times(batch), ['Merged 11:02', ...tasks]);
        await publish(pending, member('a'), member('b', today(11, 1)));
        assert.deepEqual(times(renderDock()), ['Merged 11:01', ...tasks]);
        await publish(pending, member('a'), member('b', 0));
        assert.deepEqual(times(renderDock()), tasks);
        await publish(run, { ...merged, runId: 'legacy' }, member('a', today(11, 1)), member('b', today(11, 2)));
        assert.deepEqual(times(renderToStaticMarkup(React.createElement(activity, { sessionId, t }))), []);
      });
      await publish(run, ...Array.from({ length: 11 }, (_, i) => ({
        ...run, runId: 'menu-' + i, finishedAt: i + 2, description: 'Fix menu ' + i,
      })));
      const multi = renderDock();
      assert.match(dockHeader(multi), />12 pending</);
      assert.match(multi, /<details class="wt-task-panel">/);
      assert.match(multi, /<span class="wt-count-pill">12<\/span>/);
      assert.equal((multi.match(/<li\b[^>]*\bdata-run-id="/g) ?? []).length, 12);
      assert.match(multi, />Fix menu 10</);
      assert.match(multi, />Discard</);
      const delegate = slots.get('tool.call.toolview/local_agent_delegate')!;
      const renderDelegate = (expanded = false) => renderToStaticMarkup(React.createElement(delegate, {
        t, sessionId, phase: 'result', useDisclosure: () => ({ expanded, toggle() {} }),
        block: { content: [{ type: 'text', text: JSON.stringify({ runId: 'first' }) }] },
      }));
      assert.doesNotMatch(renderDelegate(), /data-manual-merge|Discard/);
      assert.match(renderDelegate(true), />Pending merge</);
      for (const [via, expected] of [['external', 'Merged externally'], ['agent', 'Merged by assistant'], ['ui', 'Merged']]) {
        await publish({ ...run, worktree: { ...run.worktree, status: 'merged', mergedVia: via } });
        assert.equal(renderDock(), '');
        assert.match(renderReview(), /Merge history/);
        assert.match(renderDelegate(), new RegExp(expected));
      }
    } finally {
      unsubscribe();
      stream.close();
    }
    const worktreeTool = slots.get('tool.call.toolview/local_agent_worktree')!;
    for (const [action, result, expected] of [
      ['merge', { ok: false, conflict: true, error: 'conflicting file' }, /Merge conflict/],
      ['merge', { ok: true, commit: 'f'.repeat(40) }, /Merged by assistant/],
      ['integrate', { ok: true, status: 'background' }, /Merge could not be verified/],
      ['mark_merged', { ok: true, verified: false }, /Merge could not be verified/],
      ['discard', { ok: true }, /Discarded/],
      ['reconcile', { ok: true, reconcile: { state: 'diverged' } }, /Diverged/],
    ] as const) {
      const markup = renderToStaticMarkup(React.createElement(worktreeTool, {
        t, phase: 'result', useDisclosure: () => ({ expanded: true, toggle() {} }),
        block: { content: [{ type: 'text', text: JSON.stringify({ action, runId: 'demo', ...result }) }] },
      }));
      assert.match(markup, expected);
      assert.match(markup, /demo/);
      if (!result.ok) assert.match(markup, /conflicting file/);
    }
    assert.ok(slots.has('plugins.bundle.config/dsh-octopus'));
    assert.equal(slots.has('settings.section/agy-acp'), false);
    const section = slots.get('settings.section/octopus')!;
    assert.equal(slots.has('main/octopus'), hasLayout);
    if (hasLayout) {
      assert.ok(slots.has('sidebar.panellist/octopus'));
      assert.ok(slots.has('sidebar.panellist.trailing/octopus'));
      assert.match(renderToStaticMarkup(React.createElement(section, { t })), /DSH Octopus/);
      for (const label of ['Workbench', 'Work style', 'Agents & accounts', 'Scenario routing']) {
        assert.ok(buttons.has(label), `launcher includes ${label}`);
      }
      buttons.get('Workbench')!();
      const main = slots.get('main/octopus')!;
      let selectedSessions = false;
      const tasksMarkup = renderToStaticMarkup(React.createElement(main, { t, useSessions: (selector: (snapshot: unknown) => unknown) => {
        selectedSessions = true;
        return selector({ ids: [], byId: {} });
      } }));
      assert.equal(selectedSessions, true);
      assert.match(tasksMarkup, /DSH Octopus/);
      assert.match(tasksMarkup, /aria-expanded="false"[^>]*>\+ New task/);
      assert.match(tasksMarkup, /aria-label="Search tasks, sessions or changed files"/);
      assert.doesNotMatch(tasksMarkup, /role="dialog"/);
      assert.doesNotMatch(tasksMarkup, /name="prompt"/);
      assert.match(tasksMarkup, /Ready to merge/);
      for (const label of ['Work style', 'Agents & accounts', 'Scenario routing']) {
        buttons.get(label)!();
        const markup = renderToStaticMarkup(React.createElement(main, { t }));
        assert.match(markup, new RegExp(label.replace('&', '&amp;')));
        assert.doesNotMatch(markup, /name="prompt"/);
      }
      buttons.get('Worktrees')!();
      const storageMarkup = renderToStaticMarkup(React.createElement(main, { t }));
      assert.match(storageMarkup, /Refresh &amp; reconcile/);
      assert.match(storageMarkup, /Batch merge/);
      assert.match(storageMarkup, /Batch delete/);
      assert.doesNotMatch(storageMarkup, /Clean safe worktrees/);
      const formEvent = (fields: Record<string, string>) => ({ preventDefault() {}, currentTarget: { fields: Object.entries(fields), reset() {} } });
      const simulation = renderToStaticMarkup(React.createElement(taskForm!, taskFormProps!));
      assert.match(simulation, /Preview local execution/);
      assert.match(simulation, /Routine task/);
      assert.match(simulation, /Repository development/);
      assert.match(simulation, /name="cwd"/);
      await submit!(formEvent({ category: 'deep', depth: 'complex', resume: 'on', accountId: 'fixture', cwd: 'project' }));
      assert.deepEqual(requests.pop(), {
        url: 'http://fixture.local/dsh/api/octopus/routing/preview',
        body: { category: 'deep', depth: 'complex', requiresResume: true, accountId: 'fixture', cwd: 'project' },
      });
      const startMarkup = renderToStaticMarkup(React.createElement(taskForm!, { ...taskFormProps!, simulator: false,
        source: { sourceRunId: 'from-b', sessionId: 'project-b' }, sessionsById: { 'project-b': { displayTitle: 'Project B', cwd: '/repo/b' } } }));
      assert.match(startMarkup, /Owning session: Project B/);
      assert.match(startMarkup, /placeholder="\/repo\/b"/);
      assert.doesNotMatch(startMarkup, /name="approvalPolicy"/, 'Automatic selection should not offer AGY-specific approval');
      await submit!(formEvent({ prompt: 'write a test', category: 'deep', writeMode: 'worktree', approvalPolicy: 'auto' }));
      assert.deepEqual(requests.pop(), {
        url: 'http://fixture.local/dsh/api/octopus/runs/start',
        body: { prompt: 'write a test', category: 'deep', writeMode: 'worktree', sourceRunId: 'from-b', sessionId: 'project-b' },
      });
      await submit!(formEvent({ prompt: 'inspect', category: 'scout', agent: 'agy', approvalPolicy: 'file-only' }));
      assert.deepEqual(requests.pop()?.body, {
        prompt: 'inspect', category: 'scout', agent: 'agy', approvalPolicy: 'file-only', sourceRunId: 'from-b', sessionId: 'project-b',
      });
      buttons.get('Back to chat')!();
      assert.deepEqual(panels, [...Array(7).fill('octopus'), null]);
    } else assert.equal(section, slots.get('plugins.bundle.config/dsh-octopus'));
    for (const dispose of cleanup.reverse()) dispose?.();
  }
});
