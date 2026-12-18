import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit';
import { CodexAccountStore } from '../src/adapter/dsh/codex-account-store.ts';
import { LOCAL_AGENT_PREVIEW_PATH } from '../src/core/local-agent-runs.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig, selectLocalAgentTarget } from '../src/core/local-agents.ts';
import { AcpClient } from '../src/adapter/acp/client.ts';
import { buildDelegatedBwrapMaskArgs, maskCodexAccounts } from '../src/adapter/engines/agy/runtime/session-cleanup.ts';
import { isProtectedExternalReadPath, validateExplicitReadPaths, sanitizeAdditionalReadRoots } from '../src/adapter/engines/agy/runtime/permission-manager.ts';
import { NativeHarness } from './helpers.ts';
import { TeamRouter } from '../src/adapter/dsh/runtime.ts';
import { installLocalAgentRunRoutes } from '../src/adapter/dsh/local-agent-run-routes.ts';

const origin = 'http://127.0.0.1:3080';
const synthetic = 'inert test executable';

type Route = { path: string; auth: string; fetch(request: Request): Promise<Response> };
function post(body: unknown, target: string, from = origin, headers = {}) {
  return new Request('http://dsh.internal' + target, { method: 'POST', headers: {
    origin: from, host: new URL(from).host, 'content-type': 'application/json', ...headers,
  }, body: JSON.stringify(body) });
}

function services(h: Awaited<ReturnType<typeof NativeHarness.create>>, credentials = true) {
  const routes = new Map<string, Route>();
  const listener = { protocol: 'http:', host: '127.0.0.1', port: 3080 };
  const records = new Map<string, unknown>();
  const store = {
    async readRecord(key: string) {
      return records.get(key);
    },
    async modifyRecord(key: string, edit: (old: unknown) => Promise<unknown>) {
      records.set(key, await edit(records.get(key)));
    },
    async deleteRecord(key: string) { records.delete(key); },
  };
  if (credentials) h.ctx.provide('credentials', store);
  h.ctx.provide('webServer', listener);
  h.ctx.provide('connection', { fetch: { register(route: Route) { routes.set(route.path, route); return () => routes.delete(route.path); } } });
  return { routes, listener, store, records };
}

async function fixture(t: TestContext, credentials = true) {
  const h = await NativeHarness.create({}, { mountRouter: false });
  const installed = services(h, credentials);
  const { routes } = installed;
  const config = createDefaultRoutingConfig();
  const local = config.localAgents = createDefaultLocalAgentsConfig();
  const command = join(h.directory, 'inert-cli');
  await writeFile(command, synthetic, { mode: 0o700 });
  local.agents.codex = { enabled: true, command: command + '-missing' };
  local.agents.agy.enabled = false;
  local.writePolicy = 'read-only';
  const routing = createVolatile(config);
  const stateDir = await mkdtemp(join(tmpdir(), 'dsh-provider-state-'));
  const router = new TeamRouter(h.ctx, { routing, stateDir } as never);
  const tools = router.localAgents;
  installLocalAgentRunRoutes(h.ctx, tools.tracker, tools.routeActions());
  await router.start();
  t.after(async () => { await router.stop(); await h.close(); await rm(stateDir, { recursive: true, force: true }); });
  const lead = await h.lead();
  const fetch = async (body: unknown, status = 200, target = '/' + LOCAL_AGENT_PREVIEW_PATH, from = origin, headers = {}) => {
    const response = await routes.get(target)!.fetch(post(body, target, from, headers));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const text = await response.text();
    assert.equal(response.status, status, text);
    return JSON.parse(text);
  };
  const delegate = (args: object) => h.tool<any>(lead, 'local_agent_delegate', {
    category: 'code-review', prompt: 'offline', description: 'offline test', run_in_background: false, ...args,
  });
  return { ...installed, h, lead, router, local, config, routing, command, stateDir, fetch, delegate };
}

test('unqualified account IDs cannot choose between executors by order, model or saved priority', async t => {
  const f = await fixture(t);
  const { local, router, delegate, fetch } = f;
  const adapters = router.localAgents.adapterRegistry;
  const accountId = 'duplicate';
  for (const id of ['alpha', 'beta']) {
    adapters.register({
      manifest: { ...adapters.get('codex').manifest, id, label: id, supportsMcpBridge: [] },
      async probe() {
        return { id, label: id, enabled: true, available: true, models: [{ id, label: id, efforts: [] }, { id: 'shared', label: 'shared', efforts: [] }],
          accounts: [{ accountId, signedIn: true }], probedAt: Date.now() };
      },
      async executeTurn(req) { return { response: id, durationMs: 1, threadId: req.resumeThreadId ?? id }; },
    });
  }
  const statuses = await router.localAgents.discovery.probeAll(local);
  const primary = { channel: 'local' as const, agent: 'beta', model: 'beta', accountId };
  const options = { category: 'code-review', scenarioRoutes: { 'code-review': { primary } },
    scenario: { workload: 'repository-code' as const, focus: 'none' as const, image: false, depth: 'routine' as const, minContextTokens: 0 } };
  for (const rows of [statuses, statuses.slice().reverse()]) {
    assert.throws(() => selectLocalAgentTarget(local, rows, { ...options, accountId }), /multiple local agents/);
    assert.equal(selectLocalAgentTarget(local, rows, options).agent, 'beta');
  }
  assert.equal((await delegate({ account_id: accountId, model: 'alpha' })).response, 'alpha');
  const target = { account_id: accountId, model: 'shared' };
  await assert.rejects(delegate(target), /multiple local agents/);
  await assert.rejects(delegate({ accountId, model: 'alpha' }), /canonical account_id/);
  const preview = await fetch({ accountId, model: 'shared' }, 200, '/' + LOCAL_AGENT_PREVIEW_PATH);
  assert.match(preview.error, /multiple local agents/);
  const pinned = await delegate({ ...target, agent: 'alpha' });
  assert.equal(pinned.accountId, accountId);
  assert.equal((await delegate({ resume_run_id: pinned.runId })).response, 'alpha');
  await assert.rejects(delegate({ resume_run_id: pinned.runId, agent: 'beta' }), /original agent/);
});

async function writeCodex(directory: string, signedIn: boolean) {
  const command = join(directory, 'fake-codex.cjs');
  await writeFile(command, `#!${process.execPath}
if (process.argv[2] === '--version') { console.log('1.0.0'); process.exit(0); }
const managed = process.argv.includes('cli_auth_credentials_store="file"');
require('node:readline').createInterface({ input: require('node:fs').createReadStream(null,{fd:0,autoClose:false}) }).on('line', line => {
  const { method, id, params } = JSON.parse(line);
  if (id === undefined) return;
  let result = {};
  const name = managed ? require('node:path').basename(require('node:path').dirname(process.env.CODEX_HOME)) : 'cli';
  const send = frame => require('node:fs').writeSync(1, JSON.stringify(frame) + '\\n');
  if (method === 'thread/start' || method === 'thread/resume') {
    if (method === 'thread/resume' && params.threadId !== name) process.exit(2);
    result = { thread: { id: name } };
  }
  if (method === 'turn/start') {
    send({ id, result: { turn: { id: 'turn' } } });
    send({ method: 'item/completed', params: { item: { type: 'agentMessage', id: 'output', text: name } } });
    send({ method: 'turn/completed', params: { turn: { id: 'turn', status: 'completed' } } });
    return;
  }
  if (method === 'account/read') result = managed || ${signedIn} ? { requiresOpenaiAuth: true, account: { type: 'chatgpt', email: 'offline@example.invalid' } }
    : { account: null, requiresOpenaiAuth: false };
  if (method === 'model/list') result = { data: ['shared', managed ? 'managed' : 'custom'].map(name => ({
    id: name, displayName: name, supportedReasoningEfforts: [{ reasoningEffort: 'low' }] })) };
  send({ id, result });
});
`, { mode: 0o700 });
  return command;
}

function activate(store: CodexAccountStore, command: string) {
  const { accountId } = store.reserve();
  store.activate(accountId, createHash('sha256').update(JSON.stringify([null, 'offline@example.invalid', null])).digest('hex'), command);
  return accountId;
}

test('custom Codex CLI stays available alongside managed inventory and cannot switch on continuation', async t => {
  const f = await fixture(t);
  const { h, router, delegate } = f;
  const cwd = join(h.directory, 'project');
  await mkdir(cwd);
  const command = await writeCodex(h.directory, false);
  const local = { ...f.local, codexSessionStorage: 'shared' as const, agents: { ...f.local.agents, codex: { enabled: true, command } } };
  updateVolatile(f.routing, createVolatile({ ...f.config, localAgents: local }));
  const before = await delegate({ agent: 'codex', model: 'shared', cwd });
  const accountId = activate(router.codexAccounts.store, command);
  router.localAgents.discovery.invalidate();
  const status = (await h.tool<any>(f.lead, 'local_agent_status')).agents.find((s: any) => s.id === 'codex');
  assert.ok(status.accounts.every((a: any) => a.accountId.length));
  assert.equal(status.accounts.find((a: any) => a.implicit).signedIn, undefined);
  assert.equal((await delegate({ agent: 'codex', model: 'custom', cwd })).response, 'cli');
  assert.equal((await delegate({ agent: 'codex', model: 'shared', cwd })).accountId, undefined);
  const named = await delegate({ agent: 'codex', model: 'managed', cwd });
  assert.equal(named.accountId, accountId);
  assert.equal((await delegate({ resume_run_id: before.runId })).response, 'cli');
  await assert.rejects(delegate({ resume_run_id: before.runId, model: 'managed' }), /does not advertise/);
  await assert.rejects(delegate({ resume_run_id: before.runId, account_id: accountId }), /account/i);
  router.codexAccounts.manage({ action: 'setEnabled', enabled: false, accountId });
  await assert.rejects(delegate({ resume_run_id: named.runId }), /not available|unavailable/);
  assert.equal((await delegate({ resume_run_id: before.runId })).response, 'cli');
});

test('plugin reload retains Codex threads across restarts', async t => {
  const routing = createDefaultRoutingConfig();
  const local = routing.localAgents = createDefaultLocalAgentsConfig();
  const h = await NativeHarness.create({ routing }, { mountRouter: false });
  t.after(() => h.close());
  services(h);
  const cwd = join(h.directory, 'project');
  await mkdir(cwd);
  local.writePolicy = 'read-only';
  local.codexSessionStorage = 'shared';
  local.agents.agy.enabled = false;
  const command = await writeCodex(h.directory, true);
  local.agents.codex = { enabled: true, command };
  const codexId = activate(new CodexAccountStore(join(h.directory, 'routes')), command);
  await h.reloadRouter();
  const lead = await h.lead();
  const delegate = (args: object) => h.tool<any>(lead, 'local_agent_delegate', {
    category: 'code-review', prompt: 'inspect', description: 'offline', run_in_background: false, cwd, ...args,
  });
  const cli = await delegate({ agent: 'codex', model: 'shared' });
  assert.equal(cli.response, 'cli');
  const managed = await delegate({ agent: 'codex', model: 'shared', account_id: codexId });
  assert.equal(managed.response, codexId);
  await h.unloadRouter();
  await h.reloadRouter();
  for (const first of [cli, managed]) {
    const resumed = await delegate({ resume_run_id: first.runId });
    assert.equal(resumed.threadId, first.threadId);
    assert.equal(resumed.accountId, first.accountId);
    assert.equal(resumed.response, first.response);
  }
  assert.equal(h.adapter.requests.length, 0);
});

test('protected stores block explicit reads, images, aliases and unsafe workspaces without blocking adjacent worktrees', async t => {
  const f = await fixture(t);
  const { stateDir, h, delegate } = f;
  const normal = join(stateDir, 'worktrees', 'project');
  const extRoot = await h.tempDir('dsh-octopus-home-');
  const home = join(extRoot, 'synthetic-home');
  const custom = join(extRoot, 'custom-home');
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = custom;
  t.after(() => { if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous; });
  const stores = [join(home, '.dsh', 'storages', 'octopus'), join(custom, 'storages', 'octopus'), stateDir]
    .map(p => join(p, 'codex-accounts'));
  await mkdir(normal, { recursive: true });
  for (const store of stores) {
    await mkdir(join(store, 'private'), { recursive: true });
    const file = join(store, 'private', 'data.png');
    await writeFile(file, 'offline');
    assert.ok(isProtectedExternalReadPath(file, stateDir));
    assert.throws(() => validateExplicitReadPaths([store], normal, stateDir), /protected/);
  }
  const alias = join(normal, 'alias');
  await symlink(stores[2]!, alias);
  assert.deepEqual(sanitizeAdditionalReadRoots([...stores, alias, normal, stateDir], normal, 64, stateDir), [normal]);
  const options = { hostHome: home, stateDir, workspaceRoot: normal, mode: 'read-only' as const };
  const masks = buildDelegatedBwrapMaskArgs(options);
  for (const store of stores) {
    const index = masks.indexOf(store);
    assert.ok(index > 0);
    assert.deepEqual(masks.slice(index - 1, index + 3), ['--tmpfs', store, '--remount-ro', store]);
  }
  assert.throws(() => buildDelegatedBwrapMaskArgs({ ...options, additionalReadRoots: [alias] }), /protected/);
  for (const cwd of [alias, stateDir, ...stores])
    await assert.rejects(delegate({ agent: 'codex', cwd }), /protected|受保护/);
  await assert.rejects(delegate({ cwd: normal, read_paths: [alias] }), /protected/);
  await assert.rejects(delegate({ cwd: normal, image_paths: [join(alias, 'private', 'data.png')] }), /protected/);
  assert.equal(isProtectedExternalReadPath(normal, stateDir), false);
});

test('AGY keeps an empty store inert, masks disabled records, and never widens delegated or read-only argv',
  { skip: process.platform !== 'linux' }, async t => {
    const { h, stateDir, router, command } = await fixture(t);
    const previousDshHome = process.env.DSH_HOME;
    process.env.DSH_HOME = join(h.directory, 'fake-dsh-home');
    t.after(() => {
      if (previousDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousDshHome;
    });
    const workspaceRoot = join(h.directory, 'sibling');
    const root = join(stateDir, 'codex-accounts');
    await mkdir(workspaceRoot);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const options = { stateDir, hostHome: join(h.directory, 'fake-home'), workspaceRoot, mode: 'danger-full-access' as const };
    const raw = [command, 'acp'];
    assert.equal(maskCodexAccounts(raw, raw, options, false), raw);
    const { store } = router.codexAccounts;
    const accountId = activate(store, command);
    store.change({ action: 'setEnabled', accountId, enabled: false });
    const overlay = ['--tmpfs', root, '--remount-ro', root];
    const restricted = ['bwrap', '--ro-bind', '/', '/', '--', ...raw];
    // Unconfined launches are not forced into bwrap; confined bwrap launches inject codex-accounts masks.
    assert.equal(maskCodexAccounts(raw, raw, options, false), raw);
    assert.equal(maskCodexAccounts(raw, raw, options, true), raw);
    assert.equal(maskCodexAccounts(['other', ...raw], raw, { ...options, mode: 'read-only' }, false)[0], 'other');
    assert.equal(maskCodexAccounts([join(workspaceRoot, 'bwrap'), '--', ...raw], raw, { ...options, mode: 'read-only' }, false)[0], join(workspaceRoot, 'bwrap'));
    const original = fs.lstatSync;
    const stat = t.mock.method(fs, 'lstatSync', (file: string, ...args: any[]) => {
      if (['/', '/usr', '/usr/bin', '/usr/bin/bwrap'].includes(file)) return {
        uid: 0, mode: 0o755, isFile: () => file === '/usr/bin/bwrap', isDirectory: () => file !== '/usr/bin/bwrap',
      };
      return original(file, ...args);
    });
    syncBuiltinESMExports();
    try {
      const catalog = maskCodexAccounts(restricted, raw, { ...options, mode: 'read-only' }, false);
      assert.deepEqual(catalog, ['/usr/bin/bwrap', '--ro-bind', '/', '/', ...overlay, '--', ...raw]);
      const delegated = ['bwrap', '--ro-bind', '/', '/', '--bind', workspaceRoot, workspaceRoot, '--tmpfs', '/tmp', '--', ...raw];
      const confined = maskCodexAccounts(delegated, raw, { ...options, mode: 'workspace-write' }, true);
      assert.deepEqual(confined, ['/usr/bin/bwrap', ...delegated.slice(1, -3), ...overlay, '--', ...raw]);
    } finally { stat.mock.restore(); syncBuiltinESMExports(); }
    store.change({ action: 'remove', accountId });
    assert.equal(maskCodexAccounts(raw, raw, options, false), raw);
    assert.equal(maskCodexAccounts(restricted, raw, { ...options, mode: 'read-only' }, false), restricted);
    assert.equal(isProtectedExternalReadPath(root, stateDir), true);
  });

test('a running AGY client no longer deadlocks Codex account login isolation checks', async t => {
  const { h, router, command } = await fixture(t);
  assert.ok(router.agyEngine.active);
  const { pool } = router.agyEngine;
  let closed!: () => void;
  t.mock.method(AcpClient.prototype, 'start', function(this: AcpClient) {
    const { opts } = this as unknown as { opts: { bin: string; onClose: () => void } };
    assert.equal(opts.bin, command);
    closed = opts.onClose;
  });
  t.mock.method(AcpClient.prototype, 'initialize', async () => ({}));
  t.mock.method(AcpClient.prototype, 'authenticate', async () => {});
  await (pool as any).newClient({ pendingEnterpriseBin: command }, {
    mode: 'danger-full-access', workspaceRoot: h.directory, sessionId: 'test',
  }, {}, new AbortController().signal);
  assert.equal(await pool.canIsolateCodexAccounts(), true);
  closed();
  await Promise.resolve();
});
