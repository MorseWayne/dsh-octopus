import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { CodexAccountStore } from '../src/adapter/dsh/codex-account-store.ts';
import { OPENCODE_ACCOUNTS_PATH } from '../src/core/local-agent-accounts.ts';
import { OPENCODE_LOGIN_PATH } from '../src/core/opencode-login.ts';
import { OPENCODE_PROVIDERS_PATH } from '../src/core/opencode-providers.ts';
import { invalidOpenCodeChange, localModelOptions } from '../src/ui/route-models.ts';
import { makeT } from './native-ui-helpers.ts';
import { LOCAL_AGENT_PREVIEW_PATH, LOCAL_AGENT_RESUME_PATH, LOCAL_AGENT_START_PATH } from '../src/core/local-agent-runs.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig, recommendScenarioRoutes, selectLocalAgentTarget, LOCAL_AGENT_STATUS_TTL_MS } from '../src/core/local-agents.ts';
import { AcpClient } from '../src/adapter/acp/client.ts';
import { buildDelegatedBwrapMaskArgs, maskCodexAccounts } from '../src/adapter/engines/agy/runtime/session-cleanup.ts';
import { isProtectedExternalReadPath, validateExplicitReadPaths, sanitizeAdditionalReadRoots } from '../src/adapter/engines/agy/runtime/permission-manager.ts';

const model = 'opencode/big-pickle';
const apiKey = 'synthetic-key-123456789';
const path = '/' + OPENCODE_ACCOUNTS_PATH;
const origin = 'http://127.0.0.1:3080';
const add = { action: 'add', label: '测试', apiKey };
const list = { action: 'list' };
const providersPath = '/' + OPENCODE_PROVIDERS_PATH;
const readProviders = { action: 'readProviders' };
const onlyNative = 'opencode/native-only';
let nativeReads = 0;
const synthetic = 'inert test executable';
const digest = createHash('sha256').update(synthetic).digest('hex');

async function seedLegacyBinding(records: Map<string, unknown>, command: string, cliDigest: string, opts: { label: string; key: string }) {
  const accountId = 'oc-' + 'a'.repeat(32);
  records.set('octopus/opencode-zen', {
    version: 1,
    accounts: [{ accountId, label: opts.label, key: opts.key, command, digest: cliDigest, createdAt: Date.now() }],
  });
  return accountId;
}

const fixtures = {
  managed: undefined as import('../src/adapter/engines/opencode/managed-service.ts').ManagedService | undefined,
  providerReader(managed: import('../src/adapter/engines/opencode/managed-service.ts').ManagedService) {
    fixtures.managed = managed;
    return fixtures.readNativeProviders;
  },
  async readNativeProviders(_signal: AbortSignal, observe?: (targets: Map<string,string>) => void,
    observeLogin?: (models: Map<string,string>) => void) {
    nativeReads++;
    observe?.(new Map([['groq/openai/gpt-oss-120b','offline-target']]));
    observeLogin?.(new Map([['groq/openai/gpt-oss-120b', 'groq']]));
    return { partial: false, sources: [{ integration: 'opencode', providers: ['opencode'], keys: 1, env: 0, oauth: 1,
      models: [model, onlyNative, 'opencode/premium'].map(ref => ({ ref, enabled: true, text: true,
        image: true, reasoning: true, tools: true })) },
      { integration:'groq', providers:['groq'], keys:1, env:0, oauth:0, models:[
        { ref:'groq/openai/gpt-oss-120b', enabled:true, text:true, image:false, reasoning:true, tools:true }] }] };
  },
  async probeOpenCodeAcp() {
    return { version: '2.5.1', declared: { loadSession: true, resume: true, httpMcp: false, image: false, fork: false } };
  },
};
const slot = Symbol.for('octopus.offline.providers');
Reflect.set(globalThis, slot, fixtures);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const caller = context.parentURL ?? '';
    if (caller.endsWith('/opencode/native-login.ts') && specifier === './native-service.ts')
      return { shortCircuit: true, url: 'data:text/javascript,export const readLoginCatalog=async()=>new Map();export function readLoginHistory(){throw new Error()}' };
    if (caller.endsWith('/opencode-account-route.ts') && specifier.endsWith('/native-service.ts'))
      return { shortCircuit: true, url: 'data:text/javascript,export {createNativeProviderActions} from "' +
        new URL(specifier, caller) + '"; export const {providerReader:readNativeProviders}=globalThis[Symbol.for("octopus.offline.providers")]' };
    if (caller.endsWith('/agents/opencode-adapter.ts') && specifier.endsWith('/dialect.ts')) {
      const actual = new URL(specifier, caller);
      return { shortCircuit: true, url: 'data:text/javascript,export {createOpenCodeDialect,mapOpenCodeError} from "' + actual +
        '"; export const {probeOpenCodeAcp}=globalThis[Symbol.for("octopus.offline.providers")]' };
    }
    return next(specifier, context);
  },
});
const { NativeHarness } = await import('./helpers.ts');
const { TeamRouter } = await import('../src/adapter/dsh/runtime.ts');
const { installLocalAgentRunRoutes } = await import('../src/adapter/dsh/local-agent-run-routes.ts');
const { installOpenCodeProviders } = await import('../src/adapter/dsh/opencode-account-route.ts');
hooks.deregister();
Reflect.deleteProperty(globalThis, slot);

type Route = { path: string; auth: string; fetch(request: Request): Promise<Response> };
function post(body: unknown, target = path, from = origin, headers = {}) {
  return new Request('http://dsh.internal' + target, { method: 'POST', headers: {
    origin: from, host: new URL(from).host, 'content-type': 'application/json', ...headers,
  }, body: JSON.stringify(body) });
}

function services(h: Awaited<ReturnType<typeof NativeHarness.create>>, credentials = true) {
  const routes = new Map<string, Route>();
  const listener = { protocol: 'http:', host: '127.0.0.1', port: 3080 };
  const records = new Map<string, unknown>();
  let keyReads = 0;
  const store = {
    async readRecord(key: string) {
      if (key !== 'octopus/opencode-zen') keyReads++;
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
  return { routes, listener, store, records, keyReads: () => keyReads };
}

async function fixture(t: TestContext, credentials = true) {
  const h = await NativeHarness.create({}, { mountRouter: false });
  const installed = services(h, credentials);
  const { routes } = installed;
  const config = createDefaultRoutingConfig();
  const local = config.localAgents = createDefaultLocalAgentsConfig();
  const command = join(h.directory, 'inert-cli');
  await writeFile(command, synthetic, { mode: 0o700 });
  local.agents.opencode = { enabled: true, command };
  local.agents.codex = { enabled: false, command: command + '-missing' };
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
  const probe = () => tools.discovery.probeAll(local, { boundAgent: 'opencode', forceRefresh: true });
  const fetch = async (body: unknown, status = 200, target = path, from = origin, headers = {}) => {
    const response = await routes.get(target)!.fetch(post(body, target, from, headers));
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const text = await response.text();
    assert.doesNotMatch(text, /synthetic-key|keyHash|binding"\s*:|apiKey|inert-cli/);
    assert.equal(response.status, status, text);
    return JSON.parse(text);
  };
  const delegate = (args: object) => h.tool<any>(lead, 'local_agent_delegate', {
    category: 'code-review', prompt: 'offline', description: 'offline test', run_in_background: false, ...args,
  });
  const seedZen = () => seedLegacyBinding(installed.records, command, digest, { label: '测试', key: apiKey });
  return { ...installed, seedZen, h, lead, router, local, config, routing, command, stateDir, probe, fetch, delegate };
}

for (const credentials of [false, true]) test('only signed-in OpenCode models are exposed with credentials=' + credentials, async t => {
  const f = await fixture(t, credentials);
  const accountId = await f.seedZen();
  const read = t.mock.method(f.store, 'readRecord');
  assert.equal(f.routes.has(path), false);
  assert.equal(f.routes.get(providersPath)?.auth, 'required');
  const [cli] = await f.probe();
  assert.deepEqual(cli?.models, []);
  assert.equal(cli?.accounts, undefined);
  await f.fetch(readProviders, 200, providersPath);
  const login = await f.fetch({action:'status'}, 200, '/' + OPENCODE_LOGIN_PATH);
  assert.deepEqual(login.models, ['groq/openai/gpt-oss-120b']);
  for (const request of [{model}, {model, accountId}, {model:'opencode/premium',accountId},
    {constraints:{requireFreeOpenCode:true}}]) await assert.rejects(f.delegate({agent:'opencode', ...request}));
  assert.equal(read.mock.callCount(), 0);
});

test('disabled dispatch retains the saved executable for the owner-only provider view', async t => {
  const f = await fixture(t);
  const local = structuredClone(f.local);
  local.agents.opencode!.enabled = false;
  updateVolatile(f.routing, createVolatile({ ...f.config, localAgents: local }));
  const managed = fixtures.managed!;
  assert.equal(managed.checkSettings(), f.command);
  assert.equal((await f.fetch(readProviders, 200, providersPath)).textEnabled, false);
  assert.equal((await f.fetch({ action: 'status' }, 200, '/' + OPENCODE_LOGIN_PATH)).enabled, false);
  await f.router.stop();
  assert.equal(managed.checkSettings(), undefined);
});

test('installed Connection authorizes only an owner and unregisters the exact route',
  { skip: !process.env.DSH_INSTALL_DIR }, async t => {
    const require = createRequire(join(process.env.DSH_INSTALL_DIR!, 'package.json'));
    const { Context } = require('@deepseek-ai/cordis');
    const { ConnectionAuthentication, HostConnectionService } = require('@deepseek-ai/dsh-client-connection');
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    await ctx.plugin(ConnectionAuthentication);
    let connection: any;
    await ctx.plugin({ inject: ['connection.authentication'], apply(scope: any) { connection = new HostConnectionService(scope, []); } });
    const plugin = await ctx.plugin({ apply(scope: any) {
      installOpenCodeProviders(scope, new AbortController().signal);
    } });
    const fetch = connection.createSharedFetchHandler('/api').fetch;
    const guest = connection.createPeer({ principal: { kind: 'guest' } });
    const reads = nativeReads;
    for (const action of ['prepareText', 'sendText'])
      assert.equal((await fetch(post({ action }, providersPath), guest)).status, 403);
    assert.equal((await fetch(post(readProviders, providersPath), guest)).status, 403);
    const lan = 'http://192.168.31.130:3080';
    assert.equal((await fetch(post(readProviders, providersPath, lan), guest)).status, 403);
    assert.equal((await fetch(post(readProviders, providersPath, lan, { host: 'other.test' }), connection.browserPeer)).status, 403);
    assert.equal(nativeReads, reads);
    assert.equal((await fetch(post(readProviders, providersPath, lan), connection.browserPeer)).status, 200);
    assert.equal(nativeReads, reads + 1);
    await plugin.dispose();
    assert.equal((await fetch(post(readProviders, providersPath), connection.browserPeer)).status, 404);
  });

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

test('retired OpenCode scenarios cannot dispatch to an unrelated executor', async t => {
  const f = await fixture(t);
  await f.probe();
  const accountId = await f.seedZen();
  const adapters = f.router.localAgents.adapterRegistry;
  const probe = t.mock.method(adapters.get('opencode'), 'probe');
  adapters.register({
    manifest: { ...adapters.get('codex').manifest, id: 'other', label: 'Other', supportsMcpBridge: [] },
    async probe() {
      return { id: 'other', label: 'Other', enabled: true, available: true, models: [{ id: model, label: model, efforts: [] }],
        accounts: [{ accountId, signedIn: true }], probedAt: Date.now() };
    },
    async executeTurn() { return { response: 'other', durationMs: 1 }; },
  });
  assert.equal((await f.delegate({ agent: 'other', account_id: accountId })).response, 'other');
  assert.equal(probe.mock.callCount(), 0);
  assert.equal(f.keyReads(), 0);
  updateVolatile(f.routing, createVolatile({ ...f.config, scenarioRoutes: {
    'code-review': { primary: { channel: 'local', agent: 'opencode', accountId, model } },
  } }));
  await assert.rejects(f.delegate({}));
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

test('plugin reload retains Codex threads and does not restore retired OpenCode modes', async t => {
  const routing = createDefaultRoutingConfig();
  const local = routing.localAgents = createDefaultLocalAgentsConfig();
  const h = await NativeHarness.create({ routing }, { mountRouter: false });
  t.after(() => h.close());
  const { records } = services(h);
  const cwd = join(h.directory, 'project');
  await mkdir(cwd);
  local.writePolicy = 'read-only';
  local.codexSessionStorage = 'shared';
  local.agents.agy.enabled = false;
  const command = await writeCodex(h.directory, true);
  local.agents.codex = { enabled: true, command };
  const inert = join(h.directory, 'opencode-fixture');
  await writeFile(inert, synthetic, { mode: 0o700 });
  local.agents.opencode = { enabled: true, command: inert };
  const codexId = activate(new CodexAccountStore(join(h.directory, 'routes')), command);
  const accountId = await seedLegacyBinding(records, inert, digest, { label: 'Work', key: apiKey });
  await h.reloadRouter();
  const lead = await h.lead();
  const delegate = (args: object) => h.tool<any>(lead, 'local_agent_delegate', {
    category: 'code-review', prompt: 'inspect', description: 'offline', run_in_background: false, cwd, ...args,
  });
  const cli = await delegate({ agent: 'codex', model: 'shared' });
  await assert.rejects(delegate({ agent: 'opencode', model }));
  assert.equal(cli.response, 'cli');
  await assert.rejects(delegate({ agent: 'opencode', model, account_id: accountId }));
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
  const task = { agent: 'opencode', model, cwd: normal };
  for (const cwd of [alias, stateDir, ...stores])
    await assert.rejects(delegate({ ...task, cwd }), /protected|受保护/);
  await assert.rejects(delegate({ cwd: normal, read_paths: [alias] }), /protected/);
  await assert.rejects(delegate({ cwd: normal, image_paths: [join(alias, 'private', 'data.png')] }), /protected/);
  assert.equal(isProtectedExternalReadPath(normal, stateDir), false);
  await assert.rejects(delegate(task), /opencode_model|opencode_retired/);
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
