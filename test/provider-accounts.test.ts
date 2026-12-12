import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, symlink, unlink, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit';
import { CodexAccountStore } from '../src/adapter/dsh/codex-account-store.ts';
import { OPENCODE_ACCOUNTS_PATH } from '../src/core/local-agent-accounts.ts';
import { LOCAL_AGENT_PREVIEW_PATH, LOCAL_AGENT_RESUME_PATH, LOCAL_AGENT_START_PATH } from '../src/core/local-agent-runs.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig, selectLocalAgentTarget, LOCAL_AGENT_STATUS_TTL_MS } from '../src/core/local-agents.ts';
import { AcpClient } from '../src/adapter/engines/agy/acp/client.ts';
import { buildDelegatedBwrapMaskArgs, maskCodexAccounts } from '../src/adapter/engines/agy/runtime/session-cleanup.ts';
import { isProtectedExternalReadPath, validateExplicitReadPaths, sanitizeAdditionalReadRoots } from '../src/adapter/engines/agy/runtime/permission-manager.ts';
import { bindOpenCodeCli, openCodeCliFingerprint, snapshotOpenCodeCli } from '../src/adapter/engines/opencode/pinned-cli.ts';
import type { SandboxSession } from '../src/adapter/engines/opencode/sandbox.ts';

const model = 'opencode/big-pickle';
const apiKey = 'synthetic-key-123456789';
const path = '/' + OPENCODE_ACCOUNTS_PATH;
const origin = 'http://127.0.0.1:3080';
const add = { action: 'add', label: '测试', apiKey };
const list = { action: 'list' };
const trusted = '68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b';
const synthetic = 'inert test executable';
const digest = createHash('sha256').update(synthetic).digest('hex');
const calls: { named: boolean; thread?: string }[] = [];
let binds = 0;

// Intercept only the two process boundaries for this test module graph. The
// runtime must pass its real pin before the fixture can use the inert binary.
const fixtures = {
  async openCodeCliFingerprint(command: string, pin: string) {
    assert.equal(pin, trusted);
    return openCodeCliFingerprint(command, digest);
  },
  async bindOpenCodeCli(command: string, pin: string) {
    binds++;
    assert.equal(pin, trusted);
    return bindOpenCodeCli(command, digest);
  },
  async sandboxSession(input: SandboxSession) {
    const models = [{ id: model, label: model, efforts: [], imageInput: false }];
    if (!input.prompt) return { models, version: '2.5.1', declared: { loadSession: true, httpMcp: false } };
    if (input.identity) {
      assert.equal(input.identity.digest, trusted);
      const file = await snapshotOpenCodeCli(input.command, digest, input.identity.binding, input.dataDir!, input.signal);
      try { assert.equal(await input.identity.readKey(), apiKey); } finally { await file.close(); }
    }
    const thread = input.thread ?? 'thread-' + calls.length;
    calls.push({ named: !!input.identity, thread });
    await input.onSession?.(thread);
    return { models, thread, answer: input.identity ? 'named' : 'anonymous' };
  },
};
const slot = Symbol.for('octopus.offline.providers');
Reflect.set(globalThis, slot, fixtures);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const caller = context.parentURL ?? '';
    if (caller.endsWith('/opencode/identities.ts') && specifier === './pinned-cli.ts')
      return { shortCircuit: true, url: 'data:text/javascript,export const {bindOpenCodeCli,openCodeCliFingerprint}=globalThis[Symbol.for("octopus.offline.providers")]' };
    if ((caller.endsWith('/opencode/identities.ts') || caller.endsWith('/agents/opencode-adapter.ts')) && specifier.endsWith('/sandbox.ts')) {
      const actual = new URL(specifier, caller);
      return { shortCircuit: true, url: 'data:text/javascript,export {assertTrustedDirectory} from "' + actual +
        '"; export const {sandboxSession}=globalThis[Symbol.for("octopus.offline.providers")]' };
    }
    return next(specifier, context);
  },
});
const { NativeHarness } = await import('./helpers.ts');
const { TeamRouter } = await import('../src/adapter/dsh/runtime.ts');
const { installLocalAgentRunRoutes } = await import('../src/adapter/dsh/local-agent-run-routes.ts');
const { installOpenCodeAccounts } = await import('../src/adapter/dsh/opencode-account-route.ts');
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
  const h = await NativeHarness.create({}, true, { mountRouter: false });
  const installed = services(h, credentials);
  const { routes } = installed;
  const config = createDefaultRoutingConfig();
  const local = config.localAgents = createDefaultLocalAgentsConfig();
  const command = join(h.directory, 'inert-cli');
  await writeFile(command, synthetic, { mode: 0o700 });
  local.agents.opencode = { enabled: true, command };
  local.agents.codex = { enabled: false, command: command + '-missing' };
  local.agents.agy.enabled = false;
  local.priority = 'local-first';
  local.writePolicy = 'read-only';
  const routing = createVolatile(config);
  const stateDir = join(h.directory, 'state');
  const router = new TeamRouter(h.ctx, { routing, stateDir } as never);
  const tools = router.localAgents;
  installLocalAgentRunRoutes(h.ctx, tools.tracker, tools.routeActions());
  await router.start();
  t.after(async () => { router.stop(); await h.close(); });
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
  return { ...installed, h, lead, router, local, config, routing, command, stateDir, probe, fetch, delegate };
}

test('OpenCode owner route checks server transport, input, saved configuration and single-agent freshness', async t => {
  const f = await fixture(t);
  const { fetch, listener, routes, probe, local, router } = f;
  assert.equal(routes.get(path)?.auth, 'required');
  assert.equal(f.h.ctx.tools.get('opencode_accounts', f.lead), undefined);
  assert.deepEqual(await fetch(list), { accounts: [], limit: 16, canSubmitApiKey: true });
  for (const headers of [{ origin: 'null' }, { host: 'other.invalid' }, { 'sec-fetch-site': 'cross-site' }])
    await fetch(add, 403, path, origin, headers);
  for (const body of [{ ...add, command: f.command }, { ...add, trustedCliSha256: digest }, { ...add, user: true },
    { ...add, label: apiKey }, { ...add, apiKey: '{file:private}' }, { action: 'remove', accountId: '../bad' },
    { action: 'list', pad: 'x'.repeat(1024) }]) await fetch(body, 'label' in body && body.label === apiKey ? 409 : 400);
  await fetch(add, 400, path, origin, { 'content-type': 'text/plain' });
  listener.host = '192.0.2.12';
  await fetch(add, 403, path, 'https://192.0.2.12:3080', { 'x-forwarded-proto': 'https' });
  for (const from of ['http://192.0.2.12:3080', origin]) {
    assert.equal((await fetch(list, 200, path, from)).canSubmitApiKey, false);
    assert.equal((await fetch(add, 403, path, from, { 'x-forwarded-proto': 'https' })).error, 'secure_transport_required');
  }
  listener.protocol = 'https:';
  const https = 'https://192.0.2.12:3080';
  assert.equal((await fetch(list, 200, path, https)).canSubmitApiKey, true);
  const initial = binds;
  await fetch(add, 409, path, https);
  await probe();
  assert.equal(router.localAgents.discovery.snapshot(local), undefined);
  assert.ok(router.localAgents.discovery.freshProbe(local, 'opencode'));
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now + LOCAL_AGENT_STATUS_TTL_MS);
  await fetch(add, 409, path, https);
  clock.mock.restore();
  await probe();
  const change = (enabled: boolean, command: string) => updateVolatile(f.routing, createVolatile({ ...f.config,
    localAgents: { ...local, agents: { ...local.agents, opencode: { enabled, command } } } }));
  change(true, f.command + '-other');
  await fetch(add, 409, path, https);
  change(true, f.command);
  await probe();
  change(false, f.command);
  await fetch(add, 409, path, https);
  assert.equal(binds, initial);
  assert.equal(f.records.size, 0);
  change(true, f.command);
  await probe();
  await writeFile(f.command, 'different build');
  await fetch(add, 409, path, https);
  assert.equal(binds, initial + 1);
  assert.equal(f.records.size, 0);
  await writeFile(f.command, synthetic);
  await probe();
  assert.equal((await fetch(add, 200, path, https)).accounts.length, 1);
  assert.equal(f.keyReads(), 0);
});

test('changing a probed symlink and a failing record service fail closed without reflecting secrets', async t => {
  const f = await fixture(t);
  const second = f.command + '-other';
  await writeFile(second, synthetic, { mode: 0o700 });
  const link = f.command + '-link';
  await symlink(f.command, link);
  const local = { ...f.local, agents: { ...f.local.agents, opencode: { enabled: true, command: link } } };
  updateVolatile(f.routing, createVolatile({ ...f.config, localAgents: local }));
  await f.router.localAgents.discovery.probeAll(local, { boundAgent: 'opencode' });
  await unlink(link);
  await symlink(second, link);
  const before = binds;
  await f.fetch(add, 409);
  assert.equal(binds, before);
  assert.equal(f.records.size, 0);
  t.mock.method(f.store, 'readRecord', async () => { throw new Error(apiKey); });
  assert.deepEqual(await f.fetch(list, 409), { error: 'account_unavailable' });
  assert.equal((await f.delegate({ agent: 'opencode', model })).response, 'anonymous');
  assert.doesNotMatch(JSON.stringify(f.h.ctx.logger.buffer.map(l => l.args.map(String))), /synthetic-key/);
});

test('workbench and tools keep named and anonymous runs separate, including after revocation', async t => {
  const f = await fixture(t);
  const { fetch, delegate, h, lead, router } = f;
  const route = { agent: 'opencode', model, category: 'code-review' };
  const old = await delegate(route);
  assert.equal(old.response, 'anonymous');
  const added = await fetch(add);
  const [{ accountId }] = added.accounts;
  assert.match(accountId, /^oc-[0-9a-f]{32}$/);
  assert.deepEqual(added.accounts, [{ accountId, label: add.label, explicitOnly: true, enabled: true, busy: false }]);
  await fetch({ action: 'rename', accountId, label: 'copy ' + apiKey }, 409);
  await fetch({ action: 'rename', accountId, label: 'Work' });
  const status = await h.tool<any>(lead, 'local_agent_status');
  const oc = status.agents.find((a: any) => a.id === 'opencode');
  assert.deepEqual(oc.accounts, [{ accountId, label: 'Work', explicitOnly: true, models: [model], modelsComplete: true, quotaState: 'unknown' }]);
  assert.equal(oc.signedIn, null);
  assert.equal(oc.manifest.multiAccount, true);
  assert.equal(f.keyReads(), 0);
  assert.equal((await fetch(route, 200, '/' + LOCAL_AGENT_PREVIEW_PATH)).selection.accountId, undefined);
  const pinned = { ...route, accountId };
  const preview = await fetch(pinned, 200, '/' + LOCAL_AGENT_PREVIEW_PATH);
  assert.equal(preview.selection.accountId, accountId);
  assert.equal(preview.selection.accountPinned, true);
  for (const change of [{ model: 'private-model' }, { writeMode: 'workspace-write' }, { requiresImageAttachment: true }])
    assert.equal((await fetch({ ...pinned, ...change }, 200, '/' + LOCAL_AGENT_PREVIEW_PATH)).ok, false);
  const resumed = await delegate({ resume_run_id: old.runId });
  assert.equal(resumed.response, 'anonymous');
  assert.equal(resumed.accountId, undefined);
  await assert.rejects(delegate({ resume_run_id: old.runId, accountId }), /account/i);
  const { runId } = await fetch({ ...pinned, prompt: 'inspect', sessionId: lead.id }, 200, '/' + LOCAL_AGENT_START_PATH);
  const tracker = router.localAgents.tracker;
  await t.waitFor(() => assert.equal(tracker.get(runId)?.phase, 'completed'));
  assert.equal(tracker.get(runId)?.evidence?.accountId, accountId);
  assert.equal((await delegate({ resume_run_id: runId })).response, 'named');
  assert.equal(f.keyReads(), 2);
  const enable = (enabled: boolean) => fetch({ action: 'setEnabled', accountId, enabled });
  await enable(false);
  assert.equal((await fetch({ action: 'rename', accountId, label: 'Disabled' })).accounts[0].enabled, false);
  const resume = { runId, prompt: 'continue' };
  await fetch(resume, 409, '/' + LOCAL_AGENT_RESUME_PATH);
  await assert.rejects(delegate(pinned), /unavailable/);
  await enable(true);
  await fetch(resume, 200, '/' + LOCAL_AGENT_RESUME_PATH);
  await t.waitFor(() => assert.equal(tracker.get(runId)?.phase, 'completed'));
  assert.equal(f.keyReads(), 3);
  await writeFile(f.command, 'replacement');
  await assert.rejects(delegate({ resume_run_id: runId }), /unavailable|changed/);
  assert.equal(f.keyReads(), 3);
  assert.deepEqual((await fetch({ action: 'remove', accountId })).accounts, []);
  assert.equal(f.records.size, 1);
  await assert.rejects(delegate({ resume_run_id: runId }), /unavailable/);
  assert.doesNotMatch(JSON.stringify([status, tracker.list(), h.ctx.logger.buffer.map(l => l.args.map(String))]), /synthetic-key|keyHash|apiKey/);
});

test('missing credentials leaves OpenCode anonymous and mounts no management route', async t => {
  const f = await fixture(t, false);
  assert.equal(f.routes.has(path), false);
  assert.equal((await f.delegate({ agent: 'opencode', model })).response, 'anonymous');
  assert.equal((await f.probe())[0]?.accounts, undefined);
});

test('installed Connection authorizes only an owner and unregisters the exact route',
  { skip: !process.env.DSH_INSTALL_DIR }, async t => {
    const require = createRequire(join(process.env.DSH_INSTALL_DIR!, 'package.json'));
    const { Context } = require('@deepseek-ai/cordis');
    const { ConnectionAuthentication, HostConnectionService } = require('@deepseek-ai/dsh-client-connection');
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    await ctx.plugin(ConnectionAuthentication);
    let connection: any, count = 0;
    await ctx.plugin({ inject: ['connection.authentication'], apply(scope: any) { connection = new HostConnectionService(scope, []); } });
    const plugin = await ctx.plugin({ apply(scope: any) {
      installOpenCodeAccounts(scope, { async manage() { count++; return []; }, busy: () => false, changed() {} });
    } });
    const fetch = connection.createSharedFetchHandler('/api').fetch;
    const guest = connection.createPeer({ principal: { kind: 'guest' } });
    assert.equal((await fetch(post(list), guest)).status, 403);
    assert.equal((await fetch(post(add), connection.browserPeer)).status, 403);
    assert.equal(count, 0);
    assert.equal((await fetch(post(list), connection.browserPeer)).status, 200);
    assert.equal(count, 1);
    await plugin.dispose();
    assert.equal((await fetch(post(list), connection.browserPeer)).status, 404);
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
  assert.equal((await delegate({ accountId, model: 'alpha' })).response, 'alpha');
  const target = { accountId, model: 'shared' };
  await assert.rejects(delegate(target), /multiple local agents/);
  const preview = await fetch(target, 200, '/' + LOCAL_AGENT_PREVIEW_PATH);
  assert.match(preview.error, /multiple local agents/);
  const pinned = await delegate({ ...target, agent: 'alpha' });
  assert.equal(pinned.accountId, accountId);
  assert.equal((await delegate({ resume_run_id: pinned.runId })).response, 'alpha');
  await assert.rejects(delegate({ resume_run_id: pinned.runId, agent: 'beta' }), /original agent/);
});

test('an automatic executor cannot capture an OpenCode pin even when discovery skipped OpenCode', async t => {
  const f = await fixture(t);
  await f.probe();
  const [{ accountId }] = (await f.fetch(add)).accounts;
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
  await assert.rejects(f.delegate({ accountId }), /multiple local agents/);
  assert.equal((await f.delegate({ agent: 'other', accountId })).response, 'other');
  assert.equal(probe.mock.callCount(), 0);
  assert.equal(f.keyReads(), 0);
  updateVolatile(f.routing, createVolatile({ ...f.config, scenarioRoutes: {
    'code-review': { primary: { channel: 'local', agent: 'opencode', accountId, model } },
  } }));
  assert.equal((await f.delegate({})).response, 'named');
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
  const local = { ...f.local, agents: { ...f.local.agents, codex: { enabled: true, command } } };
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
  await assert.rejects(delegate({ resume_run_id: before.runId, accountId }), /account/i);
  router.codexAccounts.manage({ action: 'setEnabled', enabled: false, accountId });
  await assert.rejects(delegate({ resume_run_id: named.runId }), /not available|unavailable/);
  assert.equal((await delegate({ resume_run_id: before.runId })).response, 'cli');
});

test('native plugin reload retains old CLI and anonymous threads alongside both managed bindings', async t => {
  const routing = createDefaultRoutingConfig();
  const local = routing.localAgents = createDefaultLocalAgentsConfig();
  const h = await NativeHarness.create({ routing }, true, { mountRouter: false });
  t.after(() => h.close());
  const { routes } = services(h);
  const cwd = join(h.directory, 'project');
  await mkdir(cwd);
  local.writePolicy = 'read-only';
  local.priority = 'local-first';
  local.agents.agy.enabled = false;
  const command = await writeCodex(h.directory, true);
  local.agents.codex = { enabled: true, command };
  const inert = join(h.directory, 'opencode-fixture');
  await writeFile(inert, synthetic, { mode: 0o700 });
  local.agents.opencode = { enabled: true, command: inert };
  await h.reloadRouter();
  const lead = await h.lead();
  const delegate = (args: object) => h.tool<any>(lead, 'local_agent_delegate', {
    category: 'code-review', prompt: 'inspect', description: 'offline', run_in_background: false, cwd, ...args,
  });
  const cli = await delegate({ agent: 'codex', model: 'shared' });
  const anonymous = await delegate({ agent: 'opencode', model });
  assert.equal(cli.response, 'cli');
  assert.equal(anonymous.response, 'anonymous');
  const response = await routes.get(path)!.fetch(post(add));
  assert.equal(response.status, 200);
  const [{ accountId }] = (await response.json()).accounts;
  const codexId = activate(new CodexAccountStore(join(h.directory, 'routes')), command);
  const named = await delegate({ agent: 'opencode', model, accountId });
  const managed = await delegate({ agent: 'codex', model: 'shared', accountId: codexId });
  assert.equal(named.response, 'named');
  assert.equal(managed.response, codexId);
  await h.unloadRouter();
  await h.reloadRouter();
  for (const first of [cli, anonymous, named, managed]) {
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
  const home = join(h.directory, 'synthetic-home');
  const custom = join(h.directory, 'custom-home');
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
    await assert.rejects(delegate({ ...task, cwd }), /protected/);
  await assert.rejects(delegate({ cwd: normal, read_paths: [alias] }), /protected/);
  await assert.rejects(delegate({ cwd: normal, image_paths: [join(alias, 'private', 'data.png')] }), /protected/);
  assert.equal((await delegate(task)).response, 'anonymous');
});

test('AGY keeps an empty store inert, masks disabled records, and never widens delegated or read-only argv',
  { skip: process.platform !== 'linux' }, async t => {
    const { h, stateDir, router, command } = await fixture(t);
    const workspaceRoot = join(h.directory, 'sibling');
    const root = join(stateDir, 'codex-accounts');
    await mkdir(workspaceRoot);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const options = { stateDir, workspaceRoot, mode: 'danger-full-access' as const };
    const raw = [command, 'acp'];
    assert.equal(maskCodexAccounts(raw, raw, options, false), raw);
    const { store } = router.codexAccounts;
    const accountId = activate(store, command);
    store.change({ action: 'setEnabled', accountId, enabled: false });
    const overlay = ['--tmpfs', root, '--remount-ro', root];
    const restricted = ['bwrap', '--ro-bind', '/', '/', '--', ...raw];
    assert.throws(() => maskCodexAccounts(raw, raw, options, true), /isolate/);
    for (const mode of ['read-only', 'workspace-write'] as const)
      assert.throws(() => maskCodexAccounts(raw, raw, { ...options, mode }, false), /isolate/);
    assert.throws(() => maskCodexAccounts(['other', ...raw], raw, options, false), /isolate/);
    assert.throws(() => maskCodexAccounts([join(workspaceRoot, 'bwrap'), '--', ...raw], raw, options, false), /isolate/);
    // Model the ownership bits of a trusted system installation. Never execute a binary here.
    let owner = 0;
    const original = fs.lstatSync;
    const stat = t.mock.method(fs, 'lstatSync', (file: string, ...args: any[]) => {
      if (['/', '/usr', '/usr/bin', '/usr/bin/bwrap'].includes(file)) return {
        uid: owner, mode: 0o755, isFile: () => file === '/usr/bin/bwrap', isDirectory: () => file !== '/usr/bin/bwrap',
      };
      return original(file, ...args);
    });
    syncBuiltinESMExports();
    try {
      const main = maskCodexAccounts(raw, raw, options, false);
      assert.deepEqual(main.slice(0, 4), ['/usr/bin/bwrap', '--bind', '/', '/']);
      assert.deepEqual(main.slice(-7), [...overlay, '--', ...raw]);
      assert.ok(main.includes('--unshare-pid') && main.includes('--proc'));
      const catalog = maskCodexAccounts(restricted, raw, { ...options, mode: 'read-only' }, false);
      assert.deepEqual(catalog, ['/usr/bin/bwrap', '--ro-bind', '/', '/', ...overlay, '--', ...raw]);
      const delegated = ['bwrap', '--ro-bind', '/', '/', '--bind', workspaceRoot, workspaceRoot, '--tmpfs', '/tmp', '--', ...raw];
      const confined = maskCodexAccounts(delegated, raw, { ...options, mode: 'workspace-write' }, true);
      assert.deepEqual(confined, ['/usr/bin/bwrap', ...delegated.slice(1, -3), ...overlay, '--', ...raw]);
      owner = 1000;
      assert.throws(() => maskCodexAccounts(raw, raw, options, false), /Untrusted/);
    } finally { stat.mock.restore(); syncBuiltinESMExports(); }
    store.change({ action: 'remove', accountId });
    assert.equal(maskCodexAccounts(raw, raw, options, false), raw);
    assert.equal(maskCodexAccounts(restricted, raw, { ...options, mode: 'read-only' }, false), restricted);
    assert.equal(isProtectedExternalReadPath(root, stateDir), true);
  });

test('an already running unmasked AGY client prevents first login until the process closes', async t => {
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
  assert.equal(pool.hasUnmaskedClients, true);
  await assert.rejects(router.codexAccounts.start(new AbortController().signal), { code: 'account_isolation_busy' });
  closed();
  await Promise.resolve();
  assert.equal(pool.hasUnmaskedClients, false);
});
