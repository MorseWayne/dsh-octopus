import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import * as router from '../src/index.ts';
import { createEmbeddedAgyAdapter } from '../src/adapter/agents/agy-adapter.ts';
import type { AgyAcpEngine } from '../src/adapter/engines/agy/engine.ts';
import type { ExactRouteSpec } from '../src/adapter/engines/agy/transport/sse.ts';
import { MultiAccountPool } from '../src/adapter/engines/agy/runtime/account-pool.ts';
import { parseQuotaOutput } from '../src/adapter/engines/agy/runtime/account-quota.ts';
import { AccountStore } from '../src/adapter/engines/agy/runtime/account-store.ts';
import { AcpSessionPool } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import { resolveConfig } from '../src/core/agy-config.ts';
import type { AccountAuthStatus } from '../src/core/agy-types.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { formatBucketResetAt, nextAccountExpiry } from '../src/ui/store/agy/account-display.ts';
import { loadStatefulUiBundle } from './fixtures/stateful-ui.ts';
import { NativeHarness } from './helpers.ts';
import { makeAgySnapshot } from './native-ui-helpers.ts';

const peer = fileURLToPath(new URL('./fixtures/octopus-agy-peer.mjs', import.meta.url));

test('named AGY leases respect a live strict binding, not an account preference', async t => {
  const pool = new MultiAccountPool({ accounts: [{ id: 'a' }, { id: 'b' }], preferredAccountId: 'a' });
  t.after(() => pool.dispose());
  assert.equal(pool.isAccountEligible('b', 'gemini-pro'), true);
  pool.setModelRouting({ families: { 'gemini-pro': { accountId: 'b', fallback: 'strict' } } });
  assert.equal(pool.isAccountEligible('a'), true, 'model-independent discovery is not pinned');
  assert.equal(pool.isAccountEligible('a', 'gemini-pro'), false);
  assert.equal(pool.isAccountEligible('b', 'gemini-pro'), true);
  assert.equal(pool.isAccountEligible('a', 'claude-opus'), true);
  await assert.rejects(pool.leaseAccount('a', 'gemini-pro', new AbortController().signal), /unavailable/);
  pool.setModelRouting({ families: { 'gemini-pro': { accountId: 'b', fallback: 'auto' } } });
  assert.equal(pool.isAccountEligible('a', 'gemini-pro'), true);
});

test('MultiAccountPool unifies observedAuthVerification, clears lastError on markAuthVerified, and refuses to mask not_logged_in', () => {
  let inspectedStatus: AccountAuthStatus = 'unknown';
  const observed: Array<[string, 'verified' | 'failed']> = [];
  let changes = 0;

  const pool = new MultiAccountPool({
    accounts: [{ id: 'host-1', label: 'Host', source: 'host' }],
    inspectAuthStatus: () => inspectedStatus,
    onAuthObserved: (id, state) => observed.push([id, state]),
  });
  pool.on('change', () => { changes += 1; });

  // Simulate a prior transient failure leaving lastError on the account.
  pool.reportFailure('host-1', 'gemini-3', new Error('temporary network blip'));
  assert.equal(pool.getHealthSnapshots()[0]?.lastError, 'temporary network blip');
  const changesBeforeVerify = changes;

  // markAuthVerified clears lastError, sets observedAuthVerification='verified', emits change, notifies callback.
  pool.markAuthVerified('host-1');
  const snapAfterVerify = pool.getHealthSnapshots()[0]!;
  assert.equal(snapAfterVerify.lastError, null);
  assert.equal(snapAfterVerify.authVerification, 'verified');
  assert.equal(changes, changesBeforeVerify + 1);
  assert.deepEqual(observed.at(-1), ['host-1', 'verified']);

  // Calling markAuthVerified again with no state change does not emit redundant change.
  const changesAfterFirstVerify = changes;
  pool.markAuthVerified('host-1');
  assert.equal(changes, changesAfterFirstVerify);

  // Auth failure transitions observedAuthVerification to 'unverified' and calls onAuthObserved('failed').
  pool.reportFailure('host-1', 'gemini-3', new Error('HTTP 401 unauthorized'));
  assert.equal(pool.getHealthSnapshots()[0]?.authVerification, 'unverified');
  assert.deepEqual(observed.at(-1), ['host-1', 'failed']);

  // reportSuccess restores 'verified' and clears lastError.
  pool.reportSuccess('host-1', 'gemini-3');
  assert.equal(pool.getHealthSnapshots()[0]?.authVerification, 'verified');
  assert.equal(pool.getHealthSnapshots()[0]?.lastError, null);

  // Syncing profiles without changing profile.authVerification preserves runtime observedAuthVerification.
  pool.syncProfiles([{ id: 'host-1', label: 'Host Renamed', source: 'host' }], false);
  assert.equal(pool.getHealthSnapshots()[0]?.authVerification, 'verified');

  // Syncing profiles with explicit authVerification change (e.g. disk sync back to local_only) clears stale runtime state.
  pool.syncProfiles([{ id: 'host-1', label: 'Host Renamed', source: 'host', authVerification: 'local_only' }], false);
  assert.equal(pool.getHealthSnapshots()[0]?.authVerification, 'local_only');

  // Re-verify in memory, then flip disk inspection to not_logged_in -> snapshot must report 'unverified'.
  pool.markAuthVerified('host-1');
  assert.equal(pool.getHealthSnapshots()[0]?.authVerification, 'verified');
  inspectedStatus = 'not_logged_in';
  assert.equal(pool.getHealthSnapshots()[0]?.authVerification, 'unverified');
});

test('AccountStore.setAuthVerification returns boolean only when persisted state actually changes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-store-auth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new AccountStore({ filePath: join(dir, 'accounts.json') });
  const created = store.addAccount({ label: 'Work' });

  assert.equal(store.setAuthVerification('missing', 'verified'), false);
  assert.equal(store.setAuthVerification(created.id, 'verified'), true);
  assert.equal(store.setAuthVerification(created.id, 'verified'), false);
  assert.equal(store.setAuthVerification(created.id, 'unverified'), true);
  assert.equal(store.listManaged().find(a => a.id === created.id)?.authVerification, 'unverified');
});

test('AcpSessionPool clears stale lastError on reportAccountSuccess and verifyAccountAuthAndRefreshCatalog', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-pool-clear-err-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'acct-a');
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    JSON.stringify({ token: { refresh_token: 'offline-fixture' } }),
    { mode: 0o600 },
  );

  const accountPool = new MultiAccountPool({
    accounts: [{ id: 'acct-a', homeDir: home, env: { SSH_CONNECTION: 'fixture' } }],
  });
  const cfg = resolveConfig({
    enabled: true,
    agyBin: peer,
    workspaceRoot: dir,
    geoFenceMode: 'off',
  });
  const pool = new AcpSessionPool({
    accountProvider: accountPool,
    getConfig: () => cfg,
    resolveBin: () => peer,
    readPolicy: () => ({ sessionId: 's1', workspaceRoot: dir, mode: 'read-only', approval: 'never', preset: 'custom' }),
    prepareArgv: async argv => argv,
  });
  t.after(() => pool.dispose());

  // Seed a stale global lastError via a failing catalog probe (missing bin) or internal field.
  (pool as unknown as { lastError: string | null }).lastError = 'stale catalog error';
  assert.equal(pool.getStatus().lastError, 'stale catalog error');

  pool.reportAccountSuccess('acct-a', 'claude-opus');
  assert.equal(pool.getStatus().lastError, null);
  assert.equal(pool.getStatus().accounts[0]?.authVerification, 'verified');

  // Seed stale lastError again and verify verifyAccountAuthAndRefreshCatalog clears it when models are returned.
  (pool as unknown as { lastError: string | null }).lastError = 'stale auth error';
  const result = await pool.verifyAccountAuthAndRefreshCatalog('acct-a');
  assert.equal(result, 'verified');
  assert.equal(pool.getStatus().lastError, null);
});

test('createEmbeddedAgyAdapter derives signedIn from isAgyAccountAuthenticated rather than quota presence', async () => {
  const makeEngine = (account: Record<string, unknown>) => ({
    active: true,
    getConfig: () => ({ enabled: true }),
    resolveBin: () => peer,
    accounts: { getAccountStates: () => [{ id: 'host', enabled: true }] },
    pool: {
      getStatus: () => ({ models: [{ value: 'gemini-3', name: 'Gemini 3', efforts: [] }] }),
      getAccountHealthSnapshots: () => [account],
      getAccountCatalogSnapshot: () => undefined,
      refreshAccountQuota: async () => {},
      refreshModels: async () => {},
    },
  });

  const unverifiedWithQuota = await createEmbeddedAgyAdapter(
    makeEngine({
      id: 'host',
      label: 'Host',
      enabled: true,
      authStatus: 'unknown',
      authVerification: 'unverified',
      families: {},
      quota: { sampledAt: Date.now(), groups: [{ name: 'Gemini Models', fiveHour: { remainingFraction: 0.9 } }] },
    }) as unknown as AgyAcpEngine,
  ).probe({ enabled: true });
  assert.equal(unverifiedWithQuota.signedIn, false);
  assert.equal(unverifiedWithQuota.available, false);

  const verifiedWithoutQuota = await createEmbeddedAgyAdapter(
    makeEngine({
      id: 'host',
      label: 'Host',
      enabled: true,
      authStatus: 'unknown',
      authVerification: 'verified',
      families: {},
    }) as unknown as AgyAcpEngine,
  ).probe({ enabled: true });
  assert.equal(verifiedWithoutQuota.signedIn, true);
  assert.equal(verifiedWithoutQuota.available, true);
});

test('OctopusRouter invalidates AGY discovery cache only on substantive AGY health changes and detaches on stop()', async t => {
  const routing = createDefaultRoutingConfig();
  routing.localAgents = createDefaultLocalAgentsConfig();
  routing.localAgents.agents.codex.enabled = false;
  const h = await NativeHarness.create({ routing }, { mountRouter: false });
  t.after(() => h.close());

  const stateDir = mkdtempSync(join(tmpdir(), 'agy-runtime-inv-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  let runtime!: router.TeamRouter;
  h.routerFiber = await h.ctx.plugin({
    ...router,
    apply: async (ctx: Context, cfg: router.Config) => {
      runtime = new router.TeamRouter(ctx, cfg);
      await runtime.start();
    },
  }, {
    routing,
    stateDir,
    agyAcp: {
      accounts: [{ id: 'host-a', label: 'Host A' }],
      agyBin: peer,
      geoFenceMode: 'off',
    },
  });

  assert.equal(runtime.agyEngine.active, true);
  const invalidated: string[] = [];
  t.mock.method(runtime.localAgents.discovery, 'invalidateAgent', (id: string) => {
    invalidated.push(id);
  });

  // Unrelated status emit (e.g. token usage or updatedAt tick) must not invalidate discovery.
  runtime.agyEngine.pool.recordTurnUsage(
    { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    { accountId: 'host-a', model: 'gemini-3', countRequest: true },
  );
  runtime.agyEngine.pool.notifyStatusChange();
  assert.deepEqual(invalidated, []);

  // Substantive health transition (authVerification changes to verified) invalidates AGY.
  runtime.agyEngine.accounts.markAuthVerified('host-a');
  assert.deepEqual(invalidated, ['agy']);

  // Repeated no-op markAuthVerified does not re-invalidate.
  runtime.agyEngine.accounts.markAuthVerified('host-a');
  assert.deepEqual(invalidated, ['agy']);

  // Auth failure changes authVerification to unverified -> invalidates AGY again.
  runtime.agyEngine.accounts.reportFailure('host-a', 'gemini-3', new Error('401 unauthorized'));
  assert.deepEqual(invalidated, ['agy', 'agy']);

  // Neither preference nor routing need change the union's model IDs.
  invalidated.length = 0;
  runtime.agyEngine.accounts.setPreferredAccount('host-a');
  await runtime.agyEngine.pool.updateConfig({ modelAccountRouting: { models: { 'gemini-3': { accountId: 'host-a', fallback: 'strict' } } } });
  assert.deepEqual(invalidated, ['agy', 'agy']);
  invalidated.length = 0;
  let effort = 'low';
  t.mock.method(runtime.agyEngine.pool, 'getAccountCatalogSnapshot', () => ({
    complete: true, models: ['gemini-3'], modelEfforts: { 'gemini-3': [effort] }, unsupportedModels: [],
  }));
  runtime.agyEngine.pool.notifyStatusChange();
  runtime.agyEngine.pool.notifyStatusChange();
  assert.deepEqual(invalidated, ['agy']);
  effort = 'high';
  runtime.agyEngine.pool.notifyStatusChange();
  assert.deepEqual(invalidated, ['agy', 'agy']);

  // After stop(), listener must be detached and no further invalidations occur.
  runtime.stop();
  runtime.agyEngine.accounts.markAuthVerified('host-a');
  assert.deepEqual(invalidated, ['agy', 'agy']);
});

test('formatBucketResetAt formats within-24h, multi-day, expired, and missing reset timestamps in ZH and EN', () => {
  const now = new Date(2026, 11, 17, 10, 0, 0).getTime();

  assert.equal(formatBucketResetAt(undefined, now, 'zh'), undefined);
  assert.equal(formatBucketResetAt(0, now, 'zh'), undefined);
  assert.equal(formatBucketResetAt(-100, now, 'en'), undefined);
  assert.equal(formatBucketResetAt(Number.NaN, now, 'en'), undefined);

  const expiredZh = formatBucketResetAt(now - 1000, now, 'zh');
  assert.ok(expiredZh);
  assert.equal(expiredZh.text, '已过期，待刷新');
  assert.ok(expiredZh.title.length > 0);

  const expiredEn = formatBucketResetAt(now, now, 'en');
  assert.ok(expiredEn);
  assert.equal(expiredEn.text, 'Expired · refresh');
  assert.ok(expiredEn.title.length > 0);

  // Within 24 hours (5h window)
  const inFiveHours = new Date(2026, 11, 17, 15, 30, 0).getTime();
  const fiveZh = formatBucketResetAt(inFiveHours, now, 'zh');
  assert.ok(fiveZh);
  assert.equal(fiveZh.text, '15:30 重置');
  assert.ok(fiveZh.title.length > 0);

  const fiveEn = formatBucketResetAt(inFiveHours, now, 'en');
  assert.ok(fiveEn);
  assert.equal(fiveEn.text, 'Resets 15:30');
  assert.ok(fiveEn.title.length > 0);

  // Exact 24-hour boundary: < 24h uses HH:mm, === 24h uses multi-day format
  const almostDay = now + 24 * 60 * 60_000 - 1;
  const exactDay = now + 24 * 60 * 60_000;
  const almostDayZh = formatBucketResetAt(almostDay, now, 'zh');
  const exactDayZh = formatBucketResetAt(exactDay, now, 'zh');
  const almostDayEn = formatBucketResetAt(almostDay, now, 'en');
  const exactDayEn = formatBucketResetAt(exactDay, now, 'en');
  assert.ok(almostDayZh && exactDayZh && almostDayEn && exactDayEn);
  assert.equal(almostDayZh.text, '09:59 重置');
  assert.equal(exactDayZh.text, '12/18 10:00 重置');
  assert.equal(almostDayEn.text, 'Resets 09:59');
  assert.equal(exactDayEn.text, 'Resets Dec 18, 10:00');

  // Beyond 24 hours (7d window)
  const inThreeDays = new Date(2026, 11, 20, 14, 30, 0).getTime();
  const weekZh = formatBucketResetAt(inThreeDays, now, 'zh');
  assert.ok(weekZh);
  assert.equal(weekZh.text, '12/20 14:30 重置');
  assert.ok(weekZh.title.length > 0);

  const weekEn = formatBucketResetAt(inThreeDays, now, 'en');
  assert.ok(weekEn);
  assert.equal(weekEn.text, 'Resets Dec 20, 14:30');
  assert.ok(weekEn.title.length > 0);
});

test('nextAccountExpiry falls back to families bucket resetAt when quota.groups is absent or empty', () => {
  const now = 1_700_000_000_000;
  const base = {
    id: 'a1',
    label: 'Account',
    enabled: true,
    hasSandboxHome: true,
    activeLeases: 0,
    lastError: null,
    lastUsedAt: null,
  };

  // No quota at all -> falls back to families fiveHour/sevenDay resetAt
  assert.equal(
    nextAccountExpiry({
      ...base,
      families: {
        'gemini-pro': {
          fiveHour: { remainingFraction: 0.4, resetAt: now + 5_000 },
          sevenDay: { remainingFraction: 0.9, resetAt: now + 20_000 },
          consecutiveFailures: 0,
        },
        claude: {
          fiveHour: { remainingFraction: 0.5, resetAt: now - 1_000 },
          consecutiveFailures: 0,
        },
      },
    }, now),
    now + 5_000,
  );

  // Empty quota.groups -> still falls back to families and takes min with activeCooldowns
  assert.equal(
    nextAccountExpiry({
      ...base,
      quota: { sampledAt: now, groups: [] },
      families: {
        'gemini-pro': {
          fiveHour: { remainingFraction: 0.4, resetAt: now + 8_000 },
          cooldownUntil: now + 3_000,
          consecutiveFailures: 1,
        },
      },
    }, now),
    now + 3_000,
  );

  // Non-empty quota.groups -> uses groups resetAt (not families bucket resetAt), plus activeCooldowns
  assert.equal(
    nextAccountExpiry({
      ...base,
      quota: {
        sampledAt: now,
        groups: [{ name: 'Gemini Models', fiveHour: { remainingFraction: 0.8, resetAt: now + 10_000 } }],
      },
      families: {
        'gemini-pro': {
          fiveHour: { remainingFraction: 0.4, resetAt: now + 2_000 },
          consecutiveFailures: 0,
        },
      },
    }, now),
    now + 10_000,
  );
});

test('AgyAccountsTab expiry timer only re-renders locally without triggering upstream auto-fetch, and manual refresh guards unmount', async t => {
  const fetchCalls: string[] = [];
  let manualGate: PromiseWithResolvers<Response> | undefined;
  const h = await loadStatefulUiBundle(
    `export { AgyAccountsTab } from './src/ui/features/agy/AgyAccountsTab.tsx';`,
    {
      window: {},
      fetch: async (url: string) => {
        fetchCalls.push(url);
        if (url === '/plugins/agy-acp/env/versions') return Response.json({ ok: false }, { status: 503 });
        if (manualGate) return manualGate.promise;
        return Response.json({ ok: false, error: 'unexpected fetch' }, { status: 500 });
      },
    },
  );
  t.after(h.resetHooks);

  const now = Date.now();
  const soonReset = now + 80;
  const status = makeAgySnapshot({
    accounts: [
      {
        id: 'acc-1',
        label: 'Primary',
        enabled: true,
        hasSandboxHome: true,
        activeLeases: 0,
        authStatus: 'logged_in',
        families: {},
        lastError: null,
        lastUsedAt: null,
        quota: {
          sampledAt: now,
          groups: [{ name: 'Gemini Models', fiveHour: { remainingFraction: 0.8, resetAt: soonReset } }],
        },
      },
    ],
  });

  let statusUpdates = 0;
  let accountChanges = 0;
  const renderTab = () => h.render(h.exports.AgyAccountsTab, {
    status,
    locale: 'zh',
    onStatusUpdate: () => { statusUpdates += 1; },
    onAccountsChanged: () => { accountChanges += 1; },
  });

  // Initial render: fresh quota -> no auto-fetch, shows 80% + reset time.
  const initial = renderTab();
  assert.match(initial.html, /80% · <span title="[^"]+">\d{2}:\d{2} 重置<\/span>/);
  await Promise.resolve();
  assert.deepEqual(fetchCalls, ['/plugins/agy-acp/env/versions']);
  fetchCalls.length = 0;

  // Wait for expiry timer (80ms + 50ms cushion) to fire setNow; re-render shows expired state and ZERO upstream fetches.
  await new Promise(resolve => setTimeout(resolve, 200));
  const afterExpiry = renderTab();
  assert.match(afterExpiry.html, /— · <span title="[^"]+">已过期，待刷新<\/span>/);
  assert.deepEqual(fetchCalls, [], 'Expiry timer must only re-render locally and never trigger upstream quota fetch');

  // Trigger manual quota refresh, then unmount before it resolves -> mountedRef protects local setState, callbacks still settle cleanly.
  manualGate = Promise.withResolvers<Response>();
  const refreshQuotaBtn = afterExpiry.controls.find(c => c.tag === 'button' && c.text === '刷新配额');
  assert.ok(refreshQuotaBtn);
  const refreshPromise = refreshQuotaBtn.props.onClick();
  assert.equal(fetchCalls.length, 1);
  assert.match(fetchCalls[0]!, /\/plugins\/agy-acp\/accounts\/quota\/refresh$/);

  // Unmount before async completion
  h.resetHooks();
  manualGate.resolve(Response.json({ ok: true, status: { ...status, updatedAt: Date.now() + 1000 } }));
  await refreshPromise;
  assert.equal(statusUpdates, 1);
  assert.equal(accountChanges, 1);
});

test('AGY engine wires onAuthObserved to AccountStore and allows refreshAuth for host accounts', async t => {
  const routing = createDefaultRoutingConfig();
  routing.localAgents = createDefaultLocalAgentsConfig();
  routing.localAgents.agents.codex.enabled = false;
  const h = await NativeHarness.create({ routing }, { mountRouter: false });
  t.after(() => h.close());

  const routes = new Map<string, ExactRouteSpec>();
  h.ctx.provide('webServer', {
    register: (spec: ExactRouteSpec) => {
      routes.set(spec.path, spec);
      return () => routes.delete(spec.path);
    },
  });
  h.ctx.provide('sandbox', {
    confine: async (argv: string[]) => ({ argv, enforcement: 'full' }),
  });

  const stateDir = mkdtempSync(join(tmpdir(), 'agy-engine-refresh-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const hostPeer = join(stateDir, 'mock-host-agy.mjs');
  writeFileSync(
    hostPeer,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { createReadStream, writeSync } from 'node:fs';
const send = msg => writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n');
for await (const line of createInterface({ input: createReadStream(null, { fd: 0, autoClose: false }) })) {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (method === 'session/new') {
    send({
      id,
      result: {
        sessionId: 'host-s1',
        configOptions: [{ id: 'model', category: 'model', type: 'select', currentValue: 'gemini-3', options: [{ value: 'gemini-3', name: 'Gemini 3' }] }],
        models: { currentModelId: 'gemini-3', availableModels: [{ modelId: 'gemini-3', name: 'Gemini 3' }] },
      },
    });
  } else if (method === 'session/close') {
    send({ id, result: {} });
  }
}
`,
    { mode: 0o700 },
  );

  h.ctx.provide('sandboxPolicy', {
    resolve: ({ session }: { session: { id: string } }) => ({
      sessionId: session.id,
      workspaceRoot: h.directory,
      mode: 'read-only',
    }),
  });
  h.ctx.provide('approval', { overrideOf: () => 'never' });
  h.ctx.provide('permissionPresets', { current: () => 'custom' });

  let runtime!: router.TeamRouter;
  h.routerFiber = await h.ctx.plugin({
    ...router,
    apply: async (ctx: Context, cfg: router.Config) => {
      runtime = new router.TeamRouter(ctx, cfg);
      await runtime.start();
    },
  }, {
    routing,
    stateDir,
    agyAcp: {
      accounts: [{ id: 'host-a', label: 'Host A' }],
      agyBin: hostPeer,
      workspaceRoot: h.directory,
      geoFenceMode: 'off',
    },
  });

  assert.equal(runtime.agyEngine.active, true);

  // 1. Host account refresh-auth route succeeds via verifyAccountAuthAndRefreshCatalog (not rejected as managed-only).
  const refreshRoute = routes.get('/plugins/agy-acp/accounts/refresh-auth');
  assert.ok(refreshRoute);
  const req = new EventEmitter() as unknown as IncomingMessage;
  req.method = 'POST';
  req.headers = { 'content-type': 'application/json' };
  let resStatus = 0;
  let resBody = '';
  const res = {
    writeHead(status: number) { resStatus = status; return this; },
    end(chunk?: string) { resBody = chunk ?? ''; },
  } as unknown as ServerResponse;

  const done = refreshRoute.handler(req, res, { principal: { kind: 'owner' } });
  req.emit('data', Buffer.from(JSON.stringify({ accountId: 'host-a' })));
  req.emit('end');
  await done;

  assert.equal(resStatus, 200);
  const payload = JSON.parse(resBody) as { ok?: boolean; status?: { accounts?: Array<{ id: string; authVerification?: string }> } };
  assert.equal(payload.ok, true);
  assert.equal(payload.status?.accounts?.find(a => a.id === 'host-a')?.authVerification, 'verified');

  // 2. Managed account onAuthObserved persists verified/unverified back into AccountStore.
  const created = runtime.agyEngine.accountStore.addAccount({ label: 'Managed One' });
  runtime.agyEngine.accounts.syncProfiles(
    runtime.agyEngine.accountStore.buildEffectiveProfiles([{ id: 'host-a', label: 'Host A' }]),
  );
  runtime.agyEngine.accounts.markAuthVerified(created.id);
  assert.equal(
    runtime.agyEngine.accountStore.listManaged().find(a => a.id === created.id)?.authVerification,
    'verified',
  );
  runtime.agyEngine.accounts.reportFailure(created.id, 'gemini-3', new Error('401 unauthorized'));
  assert.equal(
    runtime.agyEngine.accountStore.listManaged().find(a => a.id === created.id)?.authVerification,
    'unverified',
  );
});

test('only upstream location errors suspend the affected AGY account, and manual resets clear the status', t => {
  const accounts = new MultiAccountPool({ accounts: [{ id: 'one' }, { id: 'two' }] });
  const config = resolveConfig({ enabled: true, geoFenceMode: 'block' });
  const pool = new AcpSessionPool({
    accountProvider: accounts,
    getConfig: () => config,
    resolveBin: () => peer,
    readPolicy: () => ({ sessionId: 'fixture', workspaceRoot: tmpdir(), mode: 'read-only', approval: 'never', preset: 'custom' }),
    prepareArgv: async argv => argv,
  });
  t.after(() => pool.dispose());
  const status = (id: string) => pool.getAccountHealthSnapshots().find(item => item.id === id)?.egress;
  const rejected = new Error('400 FAILED_PRECONDITION: User location is not supported for the API use.');
  pool.reportAccountFailure('one', 'model', new Error('400 invalid input'));
  assert.equal(status('one'), undefined);
  pool.reportAccountFailure('one', 'model', rejected);
  const observation = status('one')!;
  assert.equal(observation.probeSource, 'runtime-400');
  assert.equal(observation.expiresAt - observation.checkedAt, 60_000);
  assert.equal(observation.country, null);
  assert.equal(observation.ipMasked, null);
  assert.equal(status('two'), undefined);
  pool.clearAccountCooldown('one');
  assert.equal(status('one'), undefined);
  pool.reportAccountFailure('one', 'model', rejected);
  config.geoFenceMode = 'warn';
  pool.onGeoPolicyChanged();
  assert.equal(status('one'), undefined);
  pool.reportAccountFailure('two', 'model', rejected);
  assert.equal(status('two'), undefined);
});

test('quota transport keeps authorization on approved Google endpoints, limits responses and refuses redirects', async t => {
  const { fetchViaEnvProxy } = await import('../src/adapter/engines/agy/runtime/env-http-fetch.ts');
  const headers = { Authorization: 'Bearer fixture' };
  const url = 'https://www.googleapis.com/oauth2/v2/userinfo';
  const mock = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'manual');
    return new Response('fixture', { status: 302, headers: { Location: 'https://example.invalid' } });
  });
  await assert.rejects(fetchViaEnvProxy({ url: url + '/other', headers }), /不允许/);
  assert.equal(mock.mock.callCount(), 0);
  assert.deepEqual(await fetchViaEnvProxy({ url, headers }), { statusCode: 302, body: 'fixture' });
  assert.equal(mock.mock.callCount(), 1);
  await assert.rejects(fetchViaEnvProxy({ url, headers, maxBytes: 3 }), /大小上限/);
});

test('quota refresh reuses one confined version check, then selects the matching usage protocol', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-offline-quota-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, 'acct-a');
  const store = join(home, '.gemini', 'antigravity-cli');
  mkdirSync(store, { recursive: true, mode: 0o700 });
  writeFileSync(join(store, 'antigravity-oauth-token'), JSON.stringify({ token: { refresh_token: 'offline' } }), { mode: 0o600 });
  const legacy = ['-p', '/usage', '--output-format', 'stream-json'];
  const modern = ['usage', '--output-format', 'json'];
  const env = { SSH_CONNECTION: 'fixture', OCTOPUS_MOCK_VERSION: '1.6.1', OCTOPUS_MOCK_REFRESH_FAILURE: '',
    HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '' };
  const accounts = new MultiAccountPool({ accounts: [{ id: 'acct-a', homeDir: home, env }] });
  const cfg = resolveConfig({ enabled: true, agyBin: peer, workspaceRoot: dir, geoFenceMode: 'off' });
  const calls: string[][] = [];
  const pool = new AcpSessionPool({
    accountProvider: accounts, getConfig: () => cfg, resolveBin: () => peer,
    readPolicy: () => assert.fail('quota uses its own read-only policy'),
    prepareArgv: async (argv, policy) => {
      assert.equal(policy.mode, 'read-only');
      calls.push(argv.slice(1));
      return argv;
    },
  });
  t.after(() => pool.dispose());
  if (process.getuid) {
    const direct = t.mock.method(globalThis, 'fetch', async () => Response.json({
      buckets: [{ bucketId: 'gemini-test', window: '5h', remainingFraction: 0.4 }],
    }));
    const file = join(store, 'antigravity-oauth-token');
    writeFileSync(file, JSON.stringify({ token: { access_token: 'offline', expiry: new Date(Date.now() + 120_000).toISOString() } }));
    await pool.refreshAccountQuota('acct-a');
    assert.equal(pool.getAccountHealthSnapshots()[0]?.quota?.source, 'direct');
    assert.deepEqual(calls.splice(0), [['--version']]);
    assert.equal(direct.mock.callCount(), 2);
    writeFileSync(file, JSON.stringify({ token: { refresh_token: 'offline' } }));
  }
  for (const [version, args] of [['1.5.21', legacy], ['1.5.22-rc.1', legacy], ['1.5.22', modern], ['1.6.1', modern]] as const) {
    env.OCTOPUS_MOCK_VERSION = version;
    accounts.syncProfiles([{ id: 'acct-a', homeDir: home, env }]);
    await pool.refreshAccountQuota('acct-a');
    assert.deepEqual(calls.splice(0), [['--version'], args]);
    const sample = pool.getAccountHealthSnapshots()[0]!.quota;
    assert.equal(sample?.source, 'cli');
    assert.equal(sample.groups[0]?.fiveHour?.remainingFraction, 0);
  }
  const previous = pool.getAccountHealthSnapshots()[0]!.quota;
  env.OCTOPUS_MOCK_REFRESH_FAILURE = '1';
  accounts.syncProfiles([{ id: 'acct-a', homeDir: home, env }]);
  await assert.rejects(pool.refreshAccountQuota('acct-a'), /检查网络/);
  assert.deepEqual(calls.splice(0), [['--version'], modern]);
  const health = pool.getAccountHealthSnapshots()[0]!;
  assert.equal(health.authVerification, 'verified');
  assert.equal(health.quota, previous);
  env.OCTOPUS_MOCK_VERSION = 'unknown';
  accounts.syncProfiles([{ id: 'acct-a', homeDir: home, env }]);
  await assert.rejects(pool.refreshAccountQuota('acct-a'), /独立文件凭据/);
  assert.deepEqual(calls, [['--version']]);
});

test('usage parsing rejects failed envelopes, model replies and disabled quota buckets', () => {
  const bucket = { window: '5h', remaining_fraction: 0.5 };
  const command = { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [bucket] }] } };
  const json = JSON.stringify({ status: 'SUCCESS', command }, null, 2);
  assert.equal(parseQuotaOutput(json)[0]?.fiveHour?.remainingFraction, 0.5);
  for (const output of [
    { command }, { status: 'FAILED', command }, { status: 'SUCCESS', command: { ...command, name: 'other' } },
    { event: 'agent_message', status: 'SUCCESS', command }, { event: 'command_result', status: 'FAILED', command },
    { status: 'SUCCESS', command: { name: 'usage', data: { groups: [
      { name: 'Gemini Models', buckets: [{ ...bucket, disabled: true }] },
    ] } } },
  ]) assert.throws(() => parseQuotaOutput(JSON.stringify(output)), /可识别的配额/);
});
