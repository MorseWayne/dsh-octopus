import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, symlink, unlink, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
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
import { AcpClient } from '../src/adapter/engines/agy/acp/client.ts';
import { buildDelegatedBwrapMaskArgs, maskCodexAccounts } from '../src/adapter/engines/agy/runtime/session-cleanup.ts';
import { isProtectedExternalReadPath, validateExplicitReadPaths, sanitizeAdditionalReadRoots } from '../src/adapter/engines/agy/runtime/permission-manager.ts';
import { bindOpenCodeCli, openCodeCliFingerprint, snapshotOpenCodeCli } from '../src/adapter/engines/opencode/pinned-cli.ts';
import type { SandboxSession } from '../src/adapter/engines/opencode/sandbox.ts';
import { parseModelCatalog } from '../src/adapter/engines/opencode/catalog.ts';
import { legacyOrigin, seedLegacyBinding } from './fixtures/opencode-legacy.ts';
import { catalogRow, freeCatalog, zero } from './fixtures/opencode-catalog.ts';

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
const trusted = '68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b';
const synthetic = 'inert test executable';
const digest = createHash('sha256').update(synthetic).digest('hex');
const calls: { named: boolean; thread?: string }[] = [];
let binds = 0;

// Intercept the external service and process boundaries for this test module graph. The
// runtime must pass its real pin before the fixture can use the inert binary.
const fixtures = {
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
    if (!input.prompt) return { models, version: '2.5.1', declared: { loadSession: true, httpMcp: false },
      keylessCatalog: freeCatalog('big-pickle'),
      zenCatalog: parseModelCatalog([catalogRow('big-pickle'), catalogRow('premium', [{ ...zero, input: 1 }])], 'zen') };
    if (input.identity) {
      assert.equal(input.identity.digest, trusted);
      const file = await snapshotOpenCodeCli(input.command, digest, input.identity.binding, input.dataDir!, input.signal);
      try { assert.equal(await input.identity.readKey(), apiKey); } finally { await file.close(); }
    }
    const thread = input.thread ?? 'thread-' + calls.length;
    await input.onSession?.(thread);
    input.checkWorkspace?.();
    calls.push({ named: !!input.identity, thread });
    return { models, thread, answer: input.identity ? 'named' : 'anonymous' };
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
        new URL(specifier, caller) + '"; export const {readNativeProviders}=globalThis[Symbol.for("octopus.offline.providers")]' };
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
const { installOpenCodeAccounts, installOpenCodeProviders } = await import('../src/adapter/dsh/opencode-account-route.ts');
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
  const seedZen = () => seedLegacyBinding(installed.records, command, digest, { label: '测试', key: apiKey });
  return { ...installed, seedZen, h, lead, router, local, config, routing, command, stateDir, probe, fetch, delegate };
}

test('OpenCode owner route checks server transport, input, saved configuration and single-agent freshness', async t => {
  const f = await fixture(t);
  const { fetch, listener, routes, probe, local, router } = f;
  assert.equal(routes.get(path)?.auth, 'required');
  assert.equal(f.h.ctx.tools.get('opencode_accounts', f.lead), undefined);
  assert.deepEqual(await fetch(list), { accounts: [], limit: 16, canGrantPaid: true });
  assert.deepEqual(await fetch({ action: 'hasBindings' }), { hasBindings: false });
  await fetch({ action: 'hasBindings', authorize: true }, 400);
  const access = [t.mock.method(f.store, 'readRecord'), t.mock.method(f.store, 'modifyRecord'), t.mock.method(f.store, 'deleteRecord')];
  const initial = binds;
  for (const body of [add, { action: 'previewLocal', authorize: true },
    { action: 'bindLocal', label: 'Local', token: 'a'.repeat(48), acceptCharges: true }])
    assert.deepEqual(await fetch(body, 400), { error: 'invalid_request' });
  assert.equal(binds, initial);
  for (const spy of access) {
    assert.equal(spy.mock.callCount(), 0);
    spy.mock.restore();
  }
  for (const headers of [{ origin: 'null' }, { host: 'other.invalid' }, { 'sec-fetch-site': 'cross-site' }])
    await fetch(add, 403, path, origin, headers);
  for (const body of [{ ...add, command: f.command }, { ...add, trustedCliSha256: digest }, { ...add, user: true },
    { ...add, label: apiKey }, { ...add, apiKey: '{file:private}' }, { action: 'remove', accountId: '../bad' },
    { action: 'list', pad: 'x'.repeat(1024) }]) await fetch(body, 400);
  await fetch(add, 400, path, origin, { 'content-type': 'text/plain' });
  const accountId = await f.seedZen();
  const grant = { action: 'grantPaid', accountId, model: 'opencode/premium', confirmCharges: true };
  listener.host = '192.0.2.12';
  const lan = 'http://192.168.31.130:3080';
  await fetch(readProviders, 200, providersPath, lan);
  await fetch(readProviders, 200, providersPath, 'https://settings.test:8443');
  await fetch(grant, 403, path, 'https://192.0.2.12:3080', { 'x-forwarded-proto': 'https' });
  for (const from of [lan, 'http://192.0.2.12:3080', origin]) {
    assert.equal((await fetch(list, 200, path, from)).canGrantPaid, false);
    assert.equal((await fetch(grant, 403, path, from, { 'x-forwarded-proto': 'https' })).error, 'secure_transport_required');
  }
  listener.protocol = 'https:';
  const https = 'https://192.0.2.12:3080';
  assert.equal((await fetch(list, 200, path, https)).canGrantPaid, true);
  await fetch(add, 400, path, https);
  await fetch(grant, 409, path, https);
  await probe();
  assert.equal(router.localAgents.discovery.snapshot(local), undefined);
  assert.ok(router.localAgents.discovery.freshProbe(local, 'opencode'));
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now + LOCAL_AGENT_STATUS_TTL_MS);
  await fetch(grant, 409, path, https);
  clock.mock.restore();
  await probe();
  const change = (enabled: boolean, command: string) => updateVolatile(f.routing, createVolatile({ ...f.config,
    localAgents: { ...local, agents: { ...local.agents, opencode: { enabled, command } } } }));
  change(true, f.command + '-other');
  await fetch(grant, 409, path, https);
  change(true, f.command);
  await probe();
  change(false, f.command);
  await fetch(grant, 409, path, https);
  assert.equal(binds, initial);
  assert.equal(f.records.size, 2);
  change(true, f.command);
  await probe();
  await writeFile(f.command, 'different build');
  await fetch(grant, 409, path, https);
  assert.equal(binds, initial + 1);
  assert.equal(f.records.size, 2);
  await writeFile(f.command, synthetic);
  await probe();
  await fetch(add, 400, path, https);
  const [stored] = (await fetch(list, 200, path, https)).accounts;
  assert.equal(stored.accountId, accountId);
  assert.equal(stored.paidModels, undefined);
  assert.deepEqual(await fetch({ action: 'hasBindings' }, 200, path, https), { hasBindings: true });
  await fetch({ action: 'setEnabled', accountId: stored.accountId, enabled: false }, 200, path, https);
  assert.deepEqual(await fetch({ action: 'hasBindings' }, 200, path, https), { hasBindings: true });
  assert.equal(f.keyReads(), 0);
});

test('OpenCode paid authorization uses the owner-only account endpoint, invalidates detection and never reads a key', async t => {
  const f = await fixture(t);
  await f.probe();
  const accountId = await f.seedZen();
  const paid = 'opencode/premium';
  const grant = { action: 'grantPaid', accountId, model: paid, confirmCharges: true };
  const revoke = { action: 'revokePaid', accountId, model: paid };
  await f.fetch(grant, 409); // The prior probe had no matching Zen binding.
  assert.deepEqual((await f.probe())[0]?.accounts?.[0]?.models, [model]);
  await f.fetch({ ...grant, confirmCharges: false }, 400);
  await f.fetch({ ...grant, origin: 'zen' }, 400);
  await f.fetch(grant, 403, path, origin, { 'sec-fetch-site': 'cross-site' });
  f.listener.host = '192.0.2.12';
  await f.fetch(grant, 403);
  f.listener.host = '127.0.0.1';
  const result = await f.fetch(grant);
  assert.equal(result.accounts[0].paidModels[0].model, paid);
  assert.ok(result.accounts[0].paidModels[0].expiresAt > Date.now());
  assert.equal(f.router.localAgents.discovery.freshProbe(f.local, 'opencode'), undefined);
  assert.deepEqual((await f.probe())[0]?.accounts?.[0]?.models, [model, paid]);
  assert.equal((await f.fetch(revoke)).accounts[0].paidModels, undefined);
  assert.deepEqual((await f.probe())[0]?.accounts?.[0]?.models, [model]);
  assert.equal(f.keyReads(), 0);
});

test('OpenCode owner grant reaches the registered delegate, native resume, saved scenario and HTTP start only for the exact pair', async t => {
  const f = await fixture(t);
  const { probe, fetch, delegate, router, lead } = f;
  const paid = 'opencode/premium';
  await probe();
  const accountId = await f.seedZen();
  const pair = { accountId, model: paid };
  const target = { agent: 'opencode', ...pair, category: 'code-review' };
  await probe();
  await assert.rejects(delegate({ ...target, confirmCharges: true, grantPaid: true }));
  assert.equal(f.keyReads(), 0);
  await probe();
  await fetch({ action: 'grantPaid', ...pair, confirmCharges: true });
  const status = (await probe())[0]!;
  assert.ok(status.accounts?.[0]?.zenPaidUntil?.[paid]);
  await assert.rejects(delegate({ agent: 'opencode', model: paid }));
  await assert.rejects(delegate({ ...target, constraints: { requireFreeOpenCode: true } }));
  const byAccount = await router.localAgents.previewRoute({ agent: 'opencode', accountId, category: target.category });
  assert.ok(byAccount.ok && byAccount.selection.model === model);
  assert.equal(f.keyReads(), 0);
  const first = await delegate(target);
  assert.equal(first.model, paid);
  assert.equal(first.response, 'named');
  const resume = { resume_run_id: first.runId };
  for (const partial of [{}, { accountId }, { model: paid }, { ...pair, accountId: 'oc-' + 'd'.repeat(32) }])
    await assert.rejects(delegate({ ...resume, ...partial }));
  assert.equal(f.keyReads(), 1);
  assert.equal((await delegate({ ...resume, ...pair })).turn, 2);
  const http = { runId: first.runId, prompt: 'continue' };
  await fetch(http, 409, '/' + LOCAL_AGENT_RESUME_PATH);
  await fetch({ ...http, ...pair }, 200, '/' + LOCAL_AGENT_RESUME_PATH);
  const tracker = router.localAgents.tracker;
  await t.waitFor(() => assert.equal(tracker.turnResult(first.runId, 3)?.status, 'completed'));
  const started = await fetch({ ...target, prompt: 'check', sessionId: lead.id }, 200, '/' + LOCAL_AGENT_START_PATH);
  await t.waitFor(() => assert.equal(tracker.turnResult(started.runId, 1)?.status, 'completed'));
  assert.equal(f.keyReads(), 4);
  const handoff = await router.localAgents.handoffRunFromUi(first.runId, { targetAgent: 'opencode', ...pair });
  assert.ok(handoff.ok);
  await t.waitFor(() => assert.equal(tracker.turnResult(handoff.runId, 1)?.status, 'completed'));
  assert.equal(tracker.get(handoff.runId)?.cliModel, paid);
  assert.equal(f.keyReads(), 5);
  const primary = { channel: 'local' as const, agent: 'opencode', ...pair };
  updateVolatile(f.routing, createVolatile({ ...f.config, scenarioRoutes: { 'code-review': { primary } } }));
  assert.equal((await delegate({})).model, paid);
  assert.equal((await delegate(resume)).turn, 4);
  await assert.rejects(delegate({ agent: 'opencode', accountId }));
  assert.equal(f.keyReads(), 7);
  await fetch({ action: 'revokePaid', ...pair });
  await assert.rejects(delegate({ ...resume, ...pair }));
  await assert.rejects(delegate({}));
  assert.equal(f.keyReads(), 7);
});

test('OpenCode local dispatch reaches the paid identity through the native tool pipeline and refuses revoked pins', async t => {
  const f = await fixture(t);
  await f.probe();
  const accountId = await f.seedZen();
  const pair = { accountId, model: 'opencode/premium' };
  await f.probe();
  await f.fetch({ action: 'grantPaid', ...pair, confirmCharges: true });
  const primary = { channel: 'local' as const, agent: 'opencode', ...pair };
  updateVolatile(f.routing, createVolatile({ ...f.config, smart: { mode: 'best-effort' as const },
    scenarioRoutes: { 'code-review': { primary } } }));
  const { h, lead } = f;
  const send = async (id: string, patch = {}) => {
    const args = { category: 'code-review', description: 'Synthetic check', prompt: 'review', workload: 'general', depth: 'routine', ...patch };
    const result = await h.ctx.tools.execute({ agent: lead, toolStep: ToolStep.capture(h.ctx.tools, lead),
      signal: h.signals.signal, calls: [{ type: 'tool-call', name: 'local_agent_delegate', id: ToolCallId(id), arguments: JSON.stringify(args) }] });
    return result.results[0]!.result;
  };
  assert.equal((await send('account-only', { agent: 'opencode', accountId })).isError, true);
  const result = await send('saved-pair');
  assert.equal(result.isError, false, JSON.stringify(result));
  const runId = (result.value as { runId: string }).runId;
  const tracker = f.router.localAgents.tracker;
  await t.waitFor(() => assert.equal(tracker.turnResult(runId, 1)?.status, 'completed'));
  assert.equal(tracker.get(runId)?.accountId, accountId);
  assert.equal(tracker.get(runId)?.cliModel, pair.model);
  await f.fetch({ action: 'revokePaid', ...pair });
  assert.equal((await send('revoked')).isError, true);
  assert.equal(f.keyReads(), 1);
});

test('OpenCode stops before sending when the scenario binding changes while the named key is being read', async t => {
  const f = await fixture(t);
  await f.probe();
  const accountId = await f.seedZen();
  const pair = { accountId, model: 'opencode/premium' };
  await f.probe();
  await f.fetch({ action: 'grantPaid', ...pair, confirmCharges: true });
  const primary = { channel: 'local' as const, agent: 'opencode', ...pair };
  updateVolatile(f.routing, createVolatile({ ...f.config, scenarioRoutes: { 'code-review': { primary } } }));
  const read = f.store.readRecord.bind(f.store);
  const before = calls.length;
  t.mock.method(f.store, 'readRecord', async key => {
    const result = await read(key);
    if (key.endsWith(accountId)) updateVolatile(f.routing, createVolatile(f.config));
    return result;
  });
  await assert.rejects(f.delegate({}), /opencode_denied/);
  assert.equal(f.keyReads(), 1);
  assert.equal(calls.length, before);
});

test('changing a probed symlink and a failing record service fail closed without reflecting secrets', async t => {
  const f = await fixture(t);
  const second = f.command + '-other';
  await writeFile(second, synthetic, { mode: 0o700 });
  const link = f.command + '-link';
  await symlink(f.command, link);
  const accountId = await f.seedZen();
  const local = { ...f.local, agents: { ...f.local.agents, opencode: { enabled: true, command: link } } };
  updateVolatile(f.routing, createVolatile({ ...f.config, localAgents: local }));
  await f.router.localAgents.discovery.probeAll(local, { boundAgent: 'opencode' });
  await unlink(link);
  await symlink(second, link);
  const before = binds;
  await f.fetch({ action: 'grantPaid', accountId, model: 'opencode/premium', confirmCharges: true }, 409);
  assert.equal(binds, before);
  assert.equal(f.records.size, 2);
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
  const accountId = await f.seedZen();
  const added = await fetch(list);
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

test('DSH credentials becoming ready after Octopus restores binding checks and native dispatch discovery', async t => {
  const f = await fixture(t, false);
  const manifest = f.router.localAgents.adapterRegistry.get('opencode').manifest;
  assert.equal(manifest.multiAccount, false);
  const login = () => f.fetch({ action: 'status' }, 200, '/' + OPENCODE_LOGIN_PATH);
  const blocked = async () => assert.deepEqual(
    await f.fetch({ action: 'status' }, 409, '/' + OPENCODE_LOGIN_PATH), { error: 'opencode_binding_index' });
  await f.fetch(readProviders, 200, providersPath);
  await blocked();
  const credentials = await f.h.ctx.plugin({ apply(ctx) { ctx.provide('credentials', f.store); } });
  await t.waitFor(() => assert.ok(f.routes.has(path)));
  assert.equal(manifest.multiAccount, true);
  assert.deepEqual(await f.fetch({ action: 'hasBindings' }), { hasBindings: false });
  await f.fetch(readProviders, 200, providersPath);
  assert.deepEqual(await login(), { enabled: true, providers: ['groq'], models: ['groq/openai/gpt-oss-120b'] });
  assert.equal(f.keyReads(), 0);
  await credentials.dispose();
  assert.equal(manifest.multiAccount, false);
  await blocked();
});

test('owner provider read works without credentials and cannot change discovery, drafts, automatic, named or fallback dispatch', async t => {
  const reads = nativeReads;
  const { local, fetch, probe, router, delegate, routes, h, lead } = await fixture(t, false);
  assert.equal(routes.has(path), false);
  assert.equal(routes.get(providersPath)?.auth, 'required');
  assert.equal(h.ctx.tools.get('opencode_providers', lead), undefined);
  const [before] = await probe();
  const cache = () => router.localAgents.discovery.freshProbe(local, 'opencode');
  const cached = cache();
  assert.ok(before && cached);
  assert.equal(nativeReads, reads);
  const sent = calls.length;
  await fetch(list, 400, providersPath);
  const result = await fetch(readProviders, 200, providersPath);
  assert.ok(result.sources[0].models.some((m: any) => m.ref === onlyNative));
  assert.equal(nativeReads, reads + 1);
  assert.deepEqual(cache(), cached);
  const statuses = await probe();
  assert.doesNotMatch(JSON.stringify(statuses), /native-only|premium/);
  assert.deepEqual(statuses[0]?.models.map(m => m.id), [model]);
  assert.equal(statuses[0]?.accounts, undefined);
  const enabled = { ...local, agents: { ...local.agents, opencode: { enabled: true, autoParticipate: true } } };
  assert.doesNotMatch(JSON.stringify(recommendScenarioRoutes(statuses, undefined, enabled)), /native-only/);
  assert.ok(!localModelOptions(statuses, makeT('en')).some(option => option.value.includes(onlyNative)));
  const request = { category: 'deep', scenario: { workload: 'general', depth: 'routine', image: false,
    focus: 'none', minContextTokens: 0 } } as const;
  assert.equal(selectLocalAgentTarget(enabled, statuses, request).model, model);
  for (const ref of [onlyNative, 'opencode/premium']) {
    const fallback = { channel: 'local', agent: 'opencode', model: ref } as const;
    const primary = { channel: 'local', agent: 'codex', model: 'missing' } as const;
    const scenarioRoutes = { engineering: { primary, fallback } };
    assert.equal(invalidOpenCodeChange(undefined, { engineering: { primary: fallback } }, cached), true);
    assert.equal(invalidOpenCodeChange(undefined, scenarioRoutes, cached), true);
    assert.throws(() => selectLocalAgentTarget(local, [{ id: 'codex', label: 'Codex', enabled: true,
      available: false, unavailableReason: 'missing-executable', models: [], probedAt: Date.now() }, ...statuses],
      { ...request, scenarioRoutes }));
    await assert.rejects(delegate({ agent: 'opencode', model: ref }));
  }
  assert.equal(calls.length, sent);
  assert.equal((await delegate({ agent: 'opencode', model })).response, 'anonymous');
  assert.equal(nativeReads, reads + 1);
});

test('the registered Host uses the saved OpenCode switch and still allows viewing and legacy removal while disabled', async t => {
  const f = await fixture(t);
  const accountId = await f.seedZen();
  const setEnabled = (enabled: boolean) => updateVolatile(f.routing, createVolatile({ ...f.config,
    localAgents:{...f.local,agents:{...f.local.agents,opencode:{enabled,command:f.command}}} }));
  const read = () => f.fetch(readProviders, 200, providersPath);
  const initial = await read();
  assert.equal(initial.textEnabled, true);
  const {ref:model,textOffer:offer} = initial.sources[1].models[0];
  const prompt = 'Offline text';
  const review = {action:'prepareText',model,prompt,offer,review:true};
  const {ticket} = await f.fetch(review, 200, providersPath);
  setEnabled(false);
  await f.fetch({action:'sendText',model,prompt,ticket,confirmSend:true,allowRetries:true,acceptMultipleCharges:true},409,providersPath);
  const disabled = await read();
  assert.equal(disabled.textEnabled, false);
  assert.equal(disabled.sources[1].models[0].ref,model);
  assert.equal(disabled.sources[1].models[0].textOffer,undefined);
  assert.deepEqual((await f.fetch({action:'remove',accountId})).accounts,[]);
  setEnabled(true);
  await f.fetch(review,409,providersPath);
  assert.notEqual((await read()).sources[1].models[0].textOffer,offer);
  assert.equal(f.keyReads(),0);
});

test('matching native IDs cannot upgrade an old grant or restore it after revocation', async t => {
  const f = await fixture(t);
  const accountId = await f.seedZen();
  const paid = 'opencode/premium';
  const target = { agent: 'opencode', accountId, model: paid };
  const primary = { channel: 'local', ...target } as const;
  const [before] = await f.probe();
  assert.ok(before && before.models.some(row => row.id === paid));
  const records = structuredClone(f.records);
  const reads = nativeReads;
  const catalog = await f.fetch(readProviders, 200, providersPath);
  assert.ok(catalog.sources[0].models.some((m: any) => m.ref === paid));
  assert.deepEqual(f.records, records);
  assert.equal(invalidOpenCodeChange(undefined, { engineering: { primary } }, before), true);
  assert.ok(!localModelOptions([before], makeT('en')).some(option => option.value.includes(paid)));
  await assert.rejects(f.delegate(target));
  assert.equal(f.keyReads(), 0);
  const keyless = await f.delegate({ agent: 'opencode', model });
  assert.equal(keyless.accountId, undefined);
  assert.equal(keyless.response, 'anonymous');
  await f.fetch({ action: 'grantPaid', accountId, model: paid, confirmCharges: true });
  const [granted] = await f.probe();
  assert.equal(invalidOpenCodeChange(undefined, { engineering: { primary } }, granted), false);
  const task = await f.delegate(target);
  assert.equal(task.response, 'named');
  await f.fetch({ action: 'revokePaid', accountId, model: paid });
  await f.fetch(readProviders, 200, providersPath);
  const [revoked] = await f.probe();
  assert.equal(invalidOpenCodeChange(undefined, { engineering: { primary } }, revoked), true);
  await assert.rejects(f.delegate({ ...target, resume_run_id: task.runId }));
  await assert.rejects(f.delegate(target));
  assert.equal(f.keyReads(), 1);
  assert.equal(nativeReads, reads + 2);
});

test('OpenCode local binding reaches a named task and resume without widening Zen or anonymous turns', async t => {
  const f = await fixture(t);
  const old = process.env.HOME;
  process.env.HOME = join(f.h.directory, 'synthetic-home');
  t.after(() => { if (old === undefined) delete process.env.HOME; else process.env.HOME = old; });
  const source = join(process.env.HOME, '.config/opencode');
  const account = join(process.env.HOME, '.local/share/opencode');
  for (const dir of [source, account]) await mkdir(dir, { recursive: true, mode: 0o700 });
  const local = { provider: 'lab', baseURL: 'https://lab.example/v1', models: ['lab/alpha'], source: 'login' as const };
  const configBytes = JSON.stringify({ providers: { lab: {
    package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: local.baseURL }, models: { alpha: {} },
  } } });
  const authBytes = JSON.stringify({ lab: { type: 'api', key: apiKey } });
  await writeFile(join(source, 'opencode.json'), configBytes, { mode: 0o600 });
  const auth = join(account, 'auth.json');
  await writeFile(auth, authBytes, { mode: 0o600 });
  const { fetch, probe, delegate } = f;
  await f.seedZen();
  const accountId = await seedLegacyBinding(f.records, f.command, digest, { label: 'Local', key: apiKey,
    origin: legacyOrigin(local, configBytes, authBytes) });
  const { accounts } = await fetch(list);
  const zen = accounts[0];
  assert.deepEqual(accounts[1], { accountId, label: 'Local', explicitOnly: true, busy: false, enabled: true, local });
  const status = await f.h.tool<any>(f.lead, 'local_agent_status');
  const oc = status.agents.find((s: any) => s.id === 'opencode');
  assert.deepEqual(oc.models.map((m: any) => [m.id, m.openCode]), [
    [model, { anonymous: true, price: 'free' }], ['opencode/premium', { anonymous: false, price: 'paid', origin: 'zen' }],
    ['lab/alpha', { anonymous: false, price: 'unknown', origin: 'local' }],
  ]);
  assert.deepEqual(oc.accounts.map((a: any) => [a.accountId, a.models, a.modelsComplete, a.explicitOnly]),
    [[zen.accountId, [model], true, true], [accountId, ['lab/alpha'], true, true]]);
  assert.doesNotMatch(JSON.stringify(oc), /lab\.example|synthetic-key|sourceHash|apiKey/);
  const route = { agent: 'opencode', model: 'lab/alpha', accountId };
  await fetch({ action: 'grantPaid', accountId, model: 'opencode/premium', confirmCharges: true }, 409);
  await fetch({ action: 'revokePaid', accountId, model: 'opencode/premium' }, 409);
  await fetch({ action: 'grantPaid', accountId: zen.accountId, model: route.model, confirmCharges: true }, 400);
  assert.equal((await probe())[0]?.accounts?.[1]?.origin, 'local');
  await assert.rejects(delegate({ agent: 'opencode', accountId }));
  assert.equal((await delegate({ agent: 'opencode' })).response, 'anonymous');
  await assert.rejects(delegate({ agent: 'opencode', model: 'lab/alpha' }));
  for (const patch of [{ model }, { accountId: zen.accountId }])
    await assert.rejects(delegate({ ...route, ...patch }));
  const result = await delegate(route);
  assert.equal(result.response, 'named');
  assert.equal((await delegate({ resume_run_id: result.runId })).response, 'named');
  assert.equal(f.keyReads(), 0);
  await writeFile(auth, JSON.stringify({ lab: { type: 'api', key: apiKey + 'changed' } }));
  await assert.rejects(delegate(route), /opencode_local_changed/);
  assert.equal((await delegate({ agent: 'opencode', model })).response, 'anonymous');
  await fetch({ action: 'setEnabled', accountId, enabled: false });
  await assert.rejects(delegate(route));
  assert.deepEqual((await fetch({ action: 'remove', accountId })).accounts, [zen]);
  assert.ok(fs.readFileSync(auth, 'utf8').includes(apiKey + 'changed'));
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
    assert.equal((await fetch(post(list), guest)).status, 403);
    assert.equal((await fetch(post(add), connection.browserPeer)).status, 400);
    assert.equal(count, 0);
    assert.equal((await fetch(post(list), connection.browserPeer)).status, 200);
    assert.equal(count, 1);
    await plugin.dispose();
    assert.equal((await fetch(post(readProviders, providersPath), connection.browserPeer)).status, 404);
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
  const { records } = services(h);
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
  const codexId = activate(new CodexAccountStore(join(h.directory, 'routes')), command);
  const accountId = await seedLegacyBinding(records, inert, digest, { label: 'Work', key: apiKey });
  await h.reloadRouter();
  const lead = await h.lead();
  const delegate = (args: object) => h.tool<any>(lead, 'local_agent_delegate', {
    category: 'code-review', prompt: 'inspect', description: 'offline', run_in_background: false, cwd, ...args,
  });
  const cli = await delegate({ agent: 'codex', model: 'shared' });
  const anonymous = await delegate({ agent: 'opencode', model });
  assert.equal(cli.response, 'cli');
  assert.equal(anonymous.response, 'anonymous');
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
