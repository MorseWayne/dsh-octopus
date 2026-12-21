import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import Commands from '@deepseek-ai/dsh-commands';
import * as router from '../../src/index.ts';
import { createDefaultRoutingConfig } from '../../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig, type LocalAgentStatusResponse } from '../../src/core/local-agents.ts';
import type { ExactRouteSpec } from '../../src/adapter/engines/agy/transport/sse.ts';
import { MultiAccountPool } from '../../src/adapter/engines/agy/runtime/account-pool.ts';
import { CredentialSlotLeaseManager } from '../../src/adapter/engines/agy/runtime/credential-lease.ts';
import { UsageStore } from '../../src/adapter/engines/agy/runtime/usage-store.ts';
import { NativeHarness } from '../helpers.ts';

interface Receipt {
  response: string;
  runId: string;
  threadId: string;
  continuationMode: string;
  accountId?: string;
}

const peer = fileURLToPath(new URL('./octopus-agy-peer.mjs', import.meta.url));
const provider = 'antigravity-acp';
const routing = createDefaultRoutingConfig();
routing.localAgents = createDefaultLocalAgentsConfig();
routing.localAgents.agents.codex.enabled = false;

export async function verifyNativeCredentialRouting(t: TestContext, source: 'host' | 'managed') {
  const h = await NativeHarness.create({ routing }, { mountRouter: false });
  t.after(() => h.close());
  h.fibers.push(await h.ctx.plugin(Commands));
  const isolated = Object.keys(process.env).filter(key =>
    key.startsWith('DSH_OCTOPUS_AGY_') || key.startsWith('DSH_AGY_ACP_'));
  if (source === 'managed') isolated.push('HOME', 'USERPROFILE', 'DSH_HOME');
  const original = new Map(isolated.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  for (const key of isolated) delete process.env[key];
  // The delegated workspace must be disjoint from either layout's account homes.
  const home = mkdtempSync(join(process.cwd(), '.agy-credentials-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const stateDir = source === 'host' ? join(home, 'state') : undefined;
  const storage = join(stateDir ?? join(home, '.dsh'), 'agy-acp');
  if (!stateDir) {
    process.env.HOME = process.env.USERPROFILE = home;
    process.env.DSH_HOME = join(home, '.dsh');
  }
  for (const id of ['acct-a', 'acct-b']) {
    const dir = join(storage, 'accounts', id, '.gemini', 'antigravity-cli');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Both layouts need the original isolated /usage fallback (refresh-only fixtures).
    const name = id === 'acct-a' ? 'antigravity-oauth-token' : 'antigravity-oauth-token-unified';
    writeFileSync(join(dir, name), JSON.stringify({ token: { refresh_token: 'offline-fixture' } }), { mode: 0o600 });
    if (id === 'acct-b') writeFileSync(join(dir, name + '-session'), '', { mode: 0o600 });
  }
  writeFileSync(join(storage, 'accounts.json'), JSON.stringify({ version: 1, accounts:
    ['acct-a', 'acct-b'].map(id => ({ id, label: id, enabled: true, createdAt: 1, updatedAt: 1 })) }));
  const historical = new UsageStore({ filePath: join(storage, 'usage.json') });
  historical.recordTurn({ accountId: 'acct-a', model: 'gemini-pro', countRequest: true, usage: { outputTokens: 11 } });
  historical.dispose();

  // The fake sandbox accepts only the fixed offline executable and this workspace.
  // No live host policy or credentials are involved.
  const useRealBwrap = process.platform === 'linux' &&
    spawnSync('/usr/bin/bwrap', ['--ro-bind', '/', '/', '--', '/usr/bin/true'], { stdio: 'ignore' }).status === 0;
  let bwrapBin = '/usr/bin/bwrap';
  if (process.platform === 'linux' && !useRealBwrap) {
    bwrapBin = join(h.directory, 'bwrap');
    writeFileSync(bwrapBin, `#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    --chdir) cd "$2" || exit 1; shift 2 ;;
    --) shift; break ;;
    --ro-bind|--bind) shift 3 ;;
    --tmpfs|--remount-ro|--dev|--proc) shift 2 ;;
    *) shift ;;
  esac
done
exec "$@"
`, { mode: 0o700 });
  }
  h.ctx.provide('sandbox', { confine: async (argv: string[], policy: { workspaceRoot: string }) => {
    assert.equal(argv[0], peer);
    assert.equal(policy.workspaceRoot, h.directory);
    if (process.platform === 'linux' && argv.includes('--settings')) {
      return {
        argv: useRealBwrap
          ? [bwrapBin, '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--', ...argv]
          : [bwrapBin, '--ro-bind', '/', '/', '--tmpfs', '/tmp', '--', ...argv],
        enforcement: 'full',
      };
    }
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
  assert.equal(h.ctx.llm.listProviders().find(p => p.id === provider)?.name, 'DSH Octopus · Antigravity (AGY)');
  assert.ok(h.ctx.tools.get('octopus_agy_tool', root));
  assert.equal(h.ctx.tools.get('agy_acp_tool', root), undefined);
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
  assert.match(command.result.text ?? '', /Octopus 内置 AGY/);
  assert.match(command.result.text ?? '', /acct-a/);
  assert.match(command.result.text ?? '', /acct-b/);
  const { agents } = await h.tool<LocalAgentStatusResponse>(root, 'local_agent_status', { refresh: true });
  const agy = agents.find(s => s.id === 'agy');
  assert.ok(agy?.accounts);
  assert.deepEqual(agy.accounts.map(a => [a.accountId, a.signedIn, a.modelGroupQuotas?.gemini, a.modelGroupQuotas?.claude]),
    [['acct-a', true, 'exhausted', 'ok'], ['acct-b', true, 'ok', 'exhausted']]);
  const engine = runtime.agyEngine;
  assert.ok(engine.active);
  const expectedStorage = stateDir ? storage : join(home, '.dsh', 'storages', 'octopus', 'agy-acp');
  assert.equal(engine.accountStore.filePath, join(expectedStorage, 'accounts.json'));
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
    assert.equal('usage' in result, false);
    assert.equal('telemetry' in result, false);
    assert.equal(runtime.localAgents.tracker.turnTelemetry(result.runId, 1)?.total, 7);
    assert.equal(delegatedLease.mock.calls.at(-1)!.this, primaryPool);
    assert.equal(slotLease.mock.calls.at(-1)!.this, primarySlots);
    assert.equal(slotLease.mock.calls.at(-1)!.arguments[0], id);
    if (id === 'acct-b') {
      const resumed = await delegate(model, { resume_run_id: result.runId, account_id: id });
      assert.equal(resumed.threadId, result.threadId);
      assert.equal(resumed.continuationMode, 'resumed_thread');
    }
  }
  await assert.rejects(delegate('gemini-pro', { account_id: 'acct-a' }), /exhausted|unavailable/i);
  assert.equal(engine.usageStore.getSnapshot().allTime.totals.requests, 5);
  writeFileSync(join(h.directory, 'sample'), 'ordinary data');
  symlinkSync(join(h.directory, '..', 'outside'), join(h.directory, 'escape'));
  const read = { parent: root, accountId: 'acct-b', model: 'gemini-pro', cwd: h.directory, signal: h.signals.signal };
  const checked = await h.ctx.agyAcpDelegation.runReadOnly({ ...read, prompt: 'check read permissions' });
  assert.equal(checked.text, 'allowed,allowed,denied,denied,denied');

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
      if (event.kind === 'meta') assert.match(event.threadId!, /^acct-b/);
      if (event.kind === 'thinking') controller.abort();
    } });
  await assert.rejects(stopped, /abort|stopped/i);
  assert.deepEqual(events, ['meta', 'thinking']);
  assert.equal(engine.pool.getAccountHealthSnapshots().find(a => a.id === 'acct-b')?.activeLeases, 0);
  assert.deepEqual(agy.accounts.map(a => [a.modelsComplete, a.models?.includes('gpt-exclusive'), a.modelGroupQuotas?.gpt]),
    [[true, false, 'ok'], [true, true, 'ok']]);
  const direct = delegatedLease.mock.callCount();
  assert.equal((await delegate('gpt-exclusive')).accountId, 'acct-b');
  assert.deepEqual(delegatedLease.mock.calls.slice(direct).map(c => c.arguments[0]), ['acct-b']);

  // Simulate a merged menu with incomplete per-account evidence. The offline peer only accepts high.
  const getStatus = engine.pool.getStatus.bind(engine.pool);
  const menu = t.mock.method(engine.pool, 'getStatus', () => {
    const status = getStatus();
    return { ...status, models: status.models.map(m => m.value.startsWith('gpt-') ? { ...m, efforts: ['low', 'high'] } : m) };
  });
  runtime.localAgents.discovery.invalidate();
  const requests = engine.usageStore.getSnapshot().allTime.totals.requests;
  await assert.rejects(delegate('gpt-exclusive', { effort: 'low' }), /did not select reasoning effort low/);
  assert.equal(engine.usageStore.getSnapshot().allTime.totals.requests, requests);
  const invalidations = t.mock.method(runtime.localAgents.discovery, 'invalidate');
  const turns = t.mock.method(adapter, 'executeTurn');
  const beforeRetry = delegatedLease.mock.callCount();
  const retried = await delegate('gpt-stale', { effort: 'high' });
  assert.deepEqual(turns.mock.calls.map(({ arguments: [r] }) => [r.accountId, r.cliModel, r.cliEffort]),
    [['acct-a', 'gpt-stale', 'high'], ['acct-b', 'gpt-stale', 'high']]);
  menu.mock.restore();
  turns.mock.restore();
  assert.deepEqual(delegatedLease.mock.calls.slice(beforeRetry).map(c => c.arguments[0]), ['acct-a', 'acct-b']);
  assert.ok(invalidations.mock.callCount());
  const snapshot = runtime.localAgents.tracker.get(retried.runId)!;
  assert.equal(snapshot.accountId, 'acct-b');
  assert.equal(snapshot.evidence?.accountId, 'acct-b');
  const attempts = snapshot.evidence?.agyAttemptTimings;
  assert.equal(attempts?.length, 2);
  assert.deepEqual(Object.keys(attempts![0]!).sort(), ['startToReadyMs', 'teardownMs', 'totalMs']);
  assert.ok(attempts![1]!.executionMs !== undefined && attempts![1]!.readyToFirstActivityMs !== undefined);
  assert.match(snapshot.routeSummary!, /account acct-b/);
  assert.ok(snapshot.transcript?.some(item => item.title?.includes('Retrying on acct-b')));

  engine.accounts.setModelRouting({ models: { 'claude-opus': { accountId: 'acct-b', fallback: 'strict' } } });
  const strictStatus = await adapter.probe({ enabled: true });
  assert.ok(strictStatus.accounts?.[0]?.unsupportedModels?.includes('claude-opus'));
  assert.ok(!strictStatus.accounts?.[0]?.models?.includes('claude-opus'));
  runtime.localAgents.discovery.invalidate();
  const beforeStrict = delegatedLease.mock.callCount();
  await assert.rejects(delegate('claude-opus', { account_id: 'acct-a' }), /does not advertise|not available/);
  assert.equal(delegatedLease.mock.callCount(), beforeStrict);
  engine.accounts.setModelRouting(undefined);
  const beforeLimit = delegatedLease.mock.callCount();
  await assert.rejects(h.ctx.agyAcpDelegation.runReadOnly({ ...read, prompt: 'rate limit this account' }));
  assert.deepEqual(delegatedLease.mock.calls.slice(beforeLimit).map(call => call.arguments[0]), ['acct-b']);
  await h.unloadRouter();
  const saved = new UsageStore({ filePath: join(expectedStorage, 'usage.json') });
  saved.load();
  assert.equal(saved.getSnapshot().allTime.totals.rateLimited, 1);
  assert.ok(saved.getSnapshot().allTime.totals.outputTokens >= 11 + 3 * 4);
  saved.dispose();
}
