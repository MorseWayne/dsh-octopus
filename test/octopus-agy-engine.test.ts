import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import type { Context } from '@deepseek-ai/cordis';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ExactRouteSpec } from '../src/adapter/engines/agy/transport/sse.ts';
import type { LocalAgentStatusResponse } from '../src/core/local-agents.ts';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { defineTool } from '@deepseek-ai/dsh-tools';
import Commands from '@deepseek-ai/dsh-commands';
import * as router from '../src/index.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { MultiAccountPool } from '../src/adapter/engines/agy/runtime/account-pool.ts';
import { CredentialSlotLeaseManager } from '../src/adapter/engines/agy/runtime/credential-lease.ts';
import { UsageStore } from '../src/adapter/engines/agy/runtime/usage-store.ts';
import { isDelegatedFileRead } from '../src/adapter/engines/agy/runtime/delegation-read.ts';
import { resolveDefaultBridgeScriptPath } from '../src/adapter/engines/agy/mcp/server.ts';
import { NativeHarness, OfflineAdapter } from './helpers.ts';

interface Receipt {
  response: string;
  runId: string;
  threadId: string;
  continuationMode: string;
  accountId?: string;
  usage: { totalTokens: number };
}

const peer = fileURLToPath(new URL('./fixtures/octopus-agy-peer.mjs', import.meta.url));
const provider = 'antigravity-acp';
const files = ['accounts.json', 'config.json', 'sessions.json', 'usage.json'];
const routing = createDefaultRoutingConfig();
routing.localAgents = createDefaultLocalAgentsConfig();
routing.localAgents.priority = 'local-first';
routing.localAgents.agents.codex.enabled = false;

for (const source of ['managed', 'host'] as const) test(`native host reuses ${source} credentials and routes primary and child turns through the selected account`, async t => {
  const h = await NativeHarness.create({ routing });
  t.after(() => h.close());
  await h.unloadRouter();
  h.fibers.push(await h.ctx.plugin(Commands));
  const stateDir = source === 'host' ? join(h.directory, 'state') : undefined;
  const storage = join(stateDir ?? join(h.directory, '.dsh'), 'agy-acp');
  if (!stateDir) {
    const original = new Map<string, string | undefined>();
    for (const key of ['HOME', 'USERPROFILE', 'DSH_HOME', ...files.map(file =>
      'DSH_AGY_ACP_' + file.replace('.json', '').toUpperCase() + '_PATH')]) {
      original.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env.HOME = process.env.USERPROFILE = h.directory;
    process.env.DSH_HOME = join(h.directory, '.dsh');
    t.after(() => {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
  }
  for (const id of ['acct-a', 'acct-b']) {
    const dir = join(storage, 'accounts', id, '.gemini', 'antigravity-cli');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'antigravity-oauth-token'), JSON.stringify({ token: { refresh_token: 'offline-fixture' } }));
  }
  writeFileSync(join(storage, 'accounts.json'), JSON.stringify({ version: 1, accounts:
    ['acct-a', 'acct-b'].map(id => ({ id, label: id, enabled: true, createdAt: 1, updatedAt: 1 })) }));
  const historical = new UsageStore({ filePath: join(storage, 'usage.json') });
  historical.recordTurn({ accountId: 'acct-a', model: 'gemini-pro', countRequest: true, usage: { outputTokens: 11 } });
  historical.dispose();

  // The fake sandbox accepts only the fixed offline executable and this workspace.
  // No live host policy or credentials are involved.
  h.ctx.provide('sandbox', { confine: async (argv: string[], policy: { workspaceRoot: string }) => {
    assert.equal(argv[0], peer);
    assert.equal(policy.workspaceRoot, h.directory);
    return { argv, enforcement: 'full' };
  } });
  h.ctx.provide('sandboxPolicy', { resolve: ({ session }: { session: { id: string } }) => ({ sessionId: session.id, workspaceRoot: h.directory, mode: 'read-only' }) });
  h.ctx.provide('approval', { overrideOf: () => 'never' });
  h.ctx.provide('permissionPresets', { current: () => 'custom' });
  const web = new Map<string, ExactRouteSpec>();
  h.ctx.provide('webServer', { register(route: ExactRouteSpec) {
    assert.ok(!web.has(route.path));
    web.set(route.path, route);
    return () => web.delete(route.path);
  } });
  let runtime!: router.TeamRouter;
  h.routerFiber = await h.ctx.plugin({ ...router, apply: async (ctx: Context, config: router.Config) => {
    runtime = new router.TeamRouter(ctx, config);
    await runtime.start();
  } }, { routing, ...(stateDir ? { stateDir } : {}), agyAcp: {
    ...(source === 'host' ? { accounts: ['acct-a', 'acct-b'].map(id => ({
      id, homeDir: join(storage, 'accounts', id), env: { SSH_CONNECTION: 'isolated-fixture' },
    })) } : {}),
    agyBin: peer, credentialSlotDir: join(storage, 'slots'), workspaceRoot: h.directory,
    geoFenceMode: 'off', mcpBridge: false, quotaAwareScheduling: true,
  } });
  const root = await h.lead();
  assert.ok(h.ctx.llm.listProviders().some(p => p.id === provider));
  assert.ok(h.ctx.tools.get('agy_acp_tool', root));
  assert.ok(h.ctx.tools.get('agy_read_history', root));
  assert.ok(web.has('/api/agy-acp/events'));
  const statusRoute = web.get('/api/agy-acp/status');
  assert.ok(statusRoute);
  assert.equal(statusRoute.auth, 'required');
  const response = { writeHead(code: number) { assert.equal(code, 200); }, end(body: string) {
    assert.deepEqual((JSON.parse(body) as {accounts: Array<{id: string}>}).accounts.map(a => a.id), ['acct-a', 'acct-b']);
  } };
  await statusRoute.handler({ method: 'GET' } as IncomingMessage, response as unknown as ServerResponse, { principal: { kind: 'owner' } });
  const command = await h.ctx.commands.execute(root, '/agy-acp status', [], h.signals.signal);
  assert.equal(command?.result.kind, 'success');
  assert.match(command.result.text ?? '', /acct-a/);
  assert.match(command.result.text ?? '', /acct-b/);
  const { agents } = await h.tool<LocalAgentStatusResponse>(root, 'local_agent_status', { refresh: true });
  const agy = agents.find(s => s.id === 'agy');
  assert.ok(agy?.accounts);
  assert.deepEqual(agy.accounts.map(a => [a.accountId, a.signedIn, a.modelGroupQuotas?.gemini, a.modelGroupQuotas?.claude]),
    [['acct-a', true, 'exhausted', 'ok'], ['acct-b', true, 'ok', 'exhausted']]);
  const engine = runtime.agyEngine;
  assert.ok(engine.active);
  assert.equal(engine.accountStore.filePath, join(storage, 'accounts.json'));
  assert.equal(engine.usageStore.getSnapshot().allTime.totals.outputTokens, 11);

  const primaryLease = t.mock.method(MultiAccountPool.prototype, 'acquire');
  const delegatedLease = t.mock.method(MultiAccountPool.prototype, 'acquireQuotaLease');
  const slotLease = t.mock.method(CredentialSlotLeaseManager.prototype, 'acquire');
  const chunks = [];
  for await (const chunk of h.ctx.llm.stream({ provider, model: 'gemini-pro', sessionId: root.id,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Report identity' }] }] })) chunks.push(chunk);
  assert.match(JSON.stringify(chunks), /acct-b\/gemini-pro\/primary/);
  const primaryPool = primaryLease.mock.calls.at(-1)!.this;
  const primarySlots = slotLease.mock.calls.at(-1)!.this;
  const delegate = (model: string, extra = {}) => h.tool<Receipt>(root, 'local_agent_delegate', { category: 'code-review', agent: 'agy',
    model, description: 'Check account', prompt: 'Report identity', run_in_background: false, ...extra });
  for (const [model, id] of [['gemini-pro', 'acct-b'], ['claude-opus', 'acct-a']] as const) {
    const result = await delegate(model, { constraints: { requiresStrictReadOnly: true } });
    assert.equal(result.response, [id, model, 'child'].join('/'));
    assert.equal(result.accountId, id);
    assert.match(result.threadId, new RegExp('^' + id));
    assert.equal(result.usage.totalTokens, 7);
    assert.equal(delegatedLease.mock.calls.at(-1)!.this, primaryPool);
    assert.equal(slotLease.mock.calls.at(-1)!.this, primarySlots);
    assert.equal(slotLease.mock.calls.at(-1)!.arguments[0], id);
    if (id === 'acct-b') {
      const resumed = await delegate(model, { resume_run_id: result.runId, accountId: id });
      assert.equal(resumed.threadId, result.threadId);
      assert.equal(resumed.continuationMode, 'resumed_thread');
    }
  }
  await assert.rejects(delegate('gemini-pro', { accountId: 'acct-a' }), /exhausted|unavailable/i);
  assert.equal(engine.usageStore.getSnapshot().allTime.totals.requests, 5);
  writeFileSync(join(h.directory, 'sample'), 'ordinary data');
  symlinkSync(join(h.directory, '..', 'outside'), join(h.directory, 'escape'));
  const read = { parent: root, accountId: 'acct-b', model: 'gemini-pro', cwd: h.directory, signal: h.signals.signal };
  const checked = await h.ctx.agyAcpDelegation.runReadOnly({ ...read, prompt: 'check read permissions' });
  assert.equal(checked.text, 'allowed,denied,denied,denied,denied');

  const controller = new AbortController();
  const events: string[] = [];
  const adapter = runtime.localAgents.adapterRegistry.get('agy');
  const bridge = await adapter.executeTurn({ parentAgent: root, agent: 'agy', accountId: 'acct-b', cliModel: 'gemini-pro',
    command: peer, signal: controller.signal, timeoutMs: 5000, allowWrite: false, cwd: h.directory, prompt: 'report bridge',
    capabilityBridge: { serverName: 'fixture', toAcpMcpServer: () => ({ name: 'fixture', command: peer, args: [], env: [] }),
      toCodexServerConfig: () => assert.fail() } });
  assert.deepEqual(JSON.parse(bridge.response), ['fixture']);
  const stopped = adapter.executeTurn({ parentAgent: root, agent: 'agy', accountId: 'acct-b', cliModel: 'gemini-pro',
    command: peer, signal: controller.signal, timeoutMs: 5000, allowWrite: false, cwd: h.directory,
    prompt: 'hold until cancelled', onEvent(event) {
      events.push(event.kind);
      if (event.kind === 'thinking') controller.abort();
    } });
  await assert.rejects(stopped, /abort|stopped/i);
  assert.deepEqual(events, ['thinking']);
  assert.equal(engine.pool.getAccountHealthSnapshots().find(a => a.id === 'acct-b')?.activeLeases, 0);
  const beforeLimit = delegatedLease.mock.callCount();
  await assert.rejects(h.ctx.agyAcpDelegation.runReadOnly({ ...read, prompt: 'rate limit this account' }));
  assert.deepEqual(delegatedLease.mock.calls.slice(beforeLimit).map(call => call.arguments[0]), ['acct-b']);
  await h.unloadRouter();
  const saved = new UsageStore({ filePath: join(storage, 'usage.json') });
  saved.load();
  assert.equal(saved.getSnapshot().allTime.totals.rateLimited, 1);
  assert.ok(saved.getSnapshot().allTime.totals.outputTokens >= 11 + 3 * 4);
  saved.dispose();
});

test('empty store delegates through the configured standalone CLI', async t => {
  const h = await NativeHarness.create();
  t.after(() => h.close());
  await h.unloadRouter();
  const command = join(h.directory, 'cli-only.mjs');
  copyFileSync(peer, command);
  chmodSync(command, 0o700);
  const config = structuredClone(routing);
  config.localAgents!.agents.agy.command = command;
  h.routerFiber = await h.ctx.plugin(router, { routing: config, stateDir: join(h.directory, 'empty-state') });
  const root = await h.lead();
  const result = await h.tool<Receipt>(root, 'local_agent_delegate', { agent: 'agy', model: 'gemini-pro', category: 'code-review',
    description: 'CLI smoke test', prompt: 'Report identity', run_in_background: false });
  assert.equal(result.response, 'host-cli/gemini-pro/primary');
  assert.equal(result.accountId, undefined);
});

for (const owner of ['provider', 'tool', 'command', 'delegation']) test(`existing ${owner} protects all AGY registrations and stores`, async t => {
  const h = await NativeHarness.create({routing});
  t.after(() => h.close());
  await h.unloadRouter();
  h.fibers.push(await h.ctx.plugin(Commands));
  if (owner === 'provider') h.ctx.llm.registerAdapter([provider], new OfflineAdapter());
  if (owner === 'tool') h.ctx.tools.register(defineTool({ name: 'agy_acp_tool', description: 'Existing owner',
    parameters: {}, execute: async () => 'owner', output: { schema: {type: 'string'}, render: () => [] } }));
  if (owner === 'command') h.ctx.commands.register({ name: 'agy-acp', description: 'Existing owner',
    handler: async () => ({kind: 'success', text: 'owner'}) });
  if (owner === 'delegation') h.ctx.provide('agyAcpDelegation', { version: 1, runReadOnly: () => assert.fail() });
  const routes: string[] = [];
  h.ctx.provide('webServer', { register: (route: ExactRouteSpec) => { routes.push(route.path); } });
  const originalTool = h.ctx.tools.get('agy_acp_tool');
  const originalService = h.ctx.get('agyAcpDelegation');
  const stateDir = join(h.directory, 'state'), dir = join(stateDir, 'agy-acp');
  mkdirSync(dir, { recursive: true });
  for (const file of files) writeFileSync(join(dir, file), 'standalone fixture');
  const before = files.map(file => statSync(join(dir, file), { bigint: true }).mtimeNs);
  let runtime!: router.TeamRouter;
  h.routerFiber = await h.ctx.plugin({ ...router, apply: async (ctx: Context, config: router.Config) => {
    runtime = new router.TeamRouter(ctx, config);
    await runtime.start();
  } }, { routing, stateDir });
  assert.equal(runtime.agyEngine.getCoInstallConflict()?.detected, true);
  const root = await h.lead();
  assert.equal(h.ctx.tools.get('agy_acp_tool', root), originalTool);
  assert.equal(h.ctx.get('agyAcpDelegation'), originalService);
  assert.equal(h.ctx.tools.get('agy_read_history', root), undefined);
  assert.equal(!!h.ctx.commands.find(root, 'agy-acp'), owner === 'command');
  assert.equal(h.ctx.llm.listProviders().filter(p => p.id === provider).length, owner === 'provider' ? 1 : 0);
  assert.deepEqual(routes.filter(path => path.includes('/agy-acp/')), []);
  const status = await h.tool<LocalAgentStatusResponse>(root, 'local_agent_status');
  assert.match(status.agents.find(a => a.id === 'agy')?.error ?? '', /conflict/);
  await h.unloadRouter();
  assert.deepEqual(files.map(file => statSync(join(dir, file), { bigint: true }).mtimeNs), before);
  assert.ok(files.every(file => readFileSync(join(dir, file), 'utf8') === 'standalone fixture'));
});

test('strict child read gate limits native tools to regular files inside its workspace', async t => {
  const h = await NativeHarness.create();
  t.after(() => h.close());
  const cwd = join(h.directory, 'child');
  mkdirSync(cwd);
  const file = join(cwd, 'file'), outside = join(h.directory, 'outside'), link = join(cwd, 'link');
  writeFileSync(file, 'fixture'); writeFileSync(outside, 'private'); symlinkSync(outside, link);
  const check = (path: string, name = 'view_file', kind = 'read') => isDelegatedFileRead({
    sessionId: 'child', options: [{ kind: 'allow_once', optionId: 'yes', name: 'Allow' }],
    toolCall: { toolCallId: 'r1', name, kind, rawInput: { AbsolutePath: path }, sessionUpdate: 'tool_call' },
  }, cwd);
  assert.equal(check(file), true);
  assert.equal(check(outside), false);
  assert.equal(check(link), false);
  assert.equal(check(file, 'run_command', 'execute'), false);
  assert.equal(check(file, 'write_file', 'edit'), false);
  assert.ok(existsSync(resolveDefaultBridgeScriptPath()));
});
