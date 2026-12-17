import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveExecutorDiagnostics } from '../src/core/executor-diagnostics.ts';
import { createDefaultLocalAgentsConfig, type LocalAgentStatus } from '../src/core/local-agents.ts';
import {
  AccountRequestError, accountURL, canGrantZenBilling, codexActiveLogin, codexCompleteCallback,
  codexLoginHint, codexLoginStatus, deviceRequest, manageAccounts, trustedSettingsOrigin,
} from '../src/ui/account-client.ts';
import { affectedRules, codexReadyChannel, displayAccount, namedOptions } from '../src/ui/account-options.ts';
import { createStatusView, localAgentStatusUrl } from '../src/ui/local-agent-status.ts';
import { loadStatefulUiBundle } from './fixtures/stateful-ui.ts';

const origin = 'https://settings.test';
const accountId = 'oc-' + 'a'.repeat(32);
const model = 'opencode/big-pickle';
const status: LocalAgentStatus = {
  id: 'opencode', label: 'OpenCode', version: '2.5.1', enabled: true, available: true,
  command: '/fixture/opencode', models: [{ id: model, label: 'Big Pickle', efforts: [] }], probedAt: 123,
  accounts: [{ accountId, label: 'Studio', explicitOnly: true }],
};
const list = { accounts: [], limit: 16, canGrantPaid: true };
const access = { status, live: true, savedEnabled: true, list, expiresAt: undefined };

test('Codex readiness distinguishes local and managed sign-ins, including an exhausted local identity', () => {
  const cli = { ...status, id: 'codex', signedIn: true, accounts: [] };
  const implicit = { accountId: 'cli', implicit: true as const, signedIn: false };
  const managed = { accountId: 'work', signedIn: true };
  assert.equal(codexReadyChannel(cli), 'local');
  assert.equal(codexReadyChannel({ ...cli, accounts: [implicit, managed] }), 'managed');
  assert.equal(codexReadyChannel({ ...cli, accounts: [{ ...implicit, signedIn: true }, managed] }), 'local');
  assert.equal(codexReadyChannel({ ...cli, accounts: [{ ...implicit, signedIn: true, quotaState: 'exhausted' }, managed] }), 'managed');
  assert.equal(codexReadyChannel({ ...cli, accounts: [implicit, { accountId: 'unknown' }] }), undefined);
  assert.equal(codexReadyChannel({ ...cli, available: false, accounts: [implicit, managed] }), undefined);
  assert.equal(codexReadyChannel({ ...cli, accounts: [implicit, { ...managed, modelsComplete: true, models: [] }] }), undefined);
});

test('only allowlisted Codex start conflicts carry a localized action, never a server message', async t => {
  for (const name of ['document', 'location']) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (before) Object.defineProperty(globalThis, name, before);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  Object.assign(globalThis, { document: { baseURI: origin + '/' }, location: { origin } });
  const secret = 'fixture-private-diagnostic';
  let reply = 409;
  let code = '';
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: code, message: secret }, { status: reply }));
  const blocked = async (request: Promise<unknown>, expected?: string) => {
    await assert.rejects(request, (error: unknown) => {
      assert.ok(error instanceof AccountRequestError);
      assert.equal(error.loginBlock, expected);
      assert.ok(!JSON.stringify(error).includes(secret) && !error.message.includes(secret));
      return true;
    });
  };
  for (const [reason, match] of [
    ['unsafe_account_location', /stateDir/], ['account_isolation_busy', /AGY/], ['account_isolation_unavailable', /bubblewrap/],
  ] as const) {
    code = reason;
    await blocked(deviceRequest({ action: 'start' }), reason);
    for (const zh of [true, false]) assert.match(codexLoginHint(reason, zh), match);
    assert.notEqual(codexLoginHint(reason, true), codexLoginHint(reason, false));
  }
  await blocked(deviceRequest({ action: 'status', operationId: '1'.repeat(32) }));
  reply = 403;
  await blocked(deviceRequest({ action: 'start' }));
  reply = 409;
  for (code of [secret, 'constructor', 'account_isolation_busy ']) await blocked(deviceRequest({ action: 'start' }));
});

test('account endpoints require a same-origin base, Zen billing approval also needs a trusted origin and a live saved probe', () => {
  assert.equal(accountURL('codex', origin + '/host/', origin).href, origin + '/host/api/octopus/accounts/codex');
  for (const url of ['https://settings.test.evil/', 'file:///test/', 'https://user@settings.test', 'http://settings.test'])
    assert.throws(() => accountURL('opencode', url, origin));
  for (const url of [origin, 'http://[::1]:9080', 'http://127.0.0.1', 'http://localhost:9100'])
    assert.equal(canGrantZenBilling(access, url), true);
  assert.equal(canGrantZenBilling(access, 'http://192.168.31.130:3080'), false);
  for (const url of ['null', 'http://host.test', 'http://localhost.attacker.test', 'http://127.0.0.1.invalid',
    'http://[::]', 'http://0.0.0.0', 'http://10.0.0.1', 'https://user@settings.test', 'file:///tmp'])
    assert.equal(trustedSettingsOrigin(url), false);
  for (const patch of [{ savedEnabled: false }, { live: false }, { expiresAt: 1 }, { status: undefined },
    { list: undefined }, { list: { ...list, canGrantPaid: false } }]) {
    assert.equal(canGrantZenBilling({ ...access, ...patch }, origin), false);
  }
  for (const patch of [{ id: 'codex' }, { command: '' }, { enabled: false }, { available: false },
    { version: '1.9.0' }, { models: [] }, { models: [{ id: 'other', label: 'Other', efforts: [] }] }]) {
    assert.equal(canGrantZenBilling({ ...access, status: { ...status, ...patch } }, origin), false);
  }
  assert.equal(canGrantZenBilling({ ...access, status: { ...status, version: '2.5.2' } }, origin), true);
});

test('OpenCode rejects obsolete requests before fetch and drops private maintenance response fields', async t => {
  const previous = ['document', 'location'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  t.after(() => {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
  const page = { origin, baseURI: origin + '/host/' };
  Object.assign(globalThis, { document: page, location: page });
  const secret = 'only-for-offline-testing';
  const signal = new AbortController().signal;
  const add = { action: 'add' as const, apiKey: secret, label: 'Work' };
  const calls: string[] = [];
  const mock = t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(url.href, origin + '/host/api/octopus/accounts/opencode');
    assert.equal(init.method, 'POST');
    assert.equal(init.mode, 'same-origin');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    const body = JSON.parse(String(init.body));
    assert.ok(!('apiKey' in body));
    calls.push(body.action);
    if (body.action === 'remove') return Response.json({ error: secret }, { status: 409 });
    return Response.json({ ...list, accounts: [{ accountId, label: 'Work', enabled: true, busy: false, apiKey: secret }], apiKey: secret });
  });
  for (const obsolete of [add, { action: 'previewLocal', authorize: true },
    { action: 'bindLocal', label: 'Work', token: 'a'.repeat(48), acceptCharges: true },
    { action: 'list', apiKey: secret }, { action: 'rename', accountId, label: 'Work', token: secret }]) {
    for (const agent of ['codex', 'opencode'] as const)
      await assert.rejects(manageAccounts(agent, obsolete as never, signal, access), { status: 400 });
  }
  assert.equal(mock.mock.callCount(), 0);
  const result = await manageAccounts('opencode', { action: 'list' }, signal);
  assert.ok(!JSON.stringify(result).includes(secret));
  await manageAccounts('opencode', { action: 'rename', accountId, label: 'Other' }, signal);
  await manageAccounts('opencode', { action: 'setEnabled', accountId, enabled: false }, signal);
  await assert.rejects(manageAccounts('opencode', { action: 'remove', accountId }, signal),
    (e: Error) => !e.message.includes(secret));
  assert.deepEqual(calls, ['list', 'rename', 'setEnabled', 'remove']);
});

test('explicit-only keys can be named without asserting login, implicit IDs and incompatible models cannot', () => {
  const cfg = createDefaultLocalAgentsConfig();
  cfg.agents.opencode = { enabled: true };
  const summary = deriveExecutorDiagnostics({ id: 'opencode', status, savedConfig: cfg });
  assert.equal(summary.accountMode, 'passwordless');
  assert.equal(summary.accountSummary.unknown, 1);
  assert.equal(summary.accountSummary.usable, 0);
  assert.equal(summary.accountSummary.signedOut, 0);
  assert.equal(summary.accountSummary.quotaStatus, 'unknown');
  assert.equal(namedOptions(status, true, model)[0]?.label, 'Studio');
  assert.match(namedOptions(status, false, model)[0]?.detail ?? '', /Charges may apply/);
  const mixed: LocalAgentStatus = { ...status, id: 'codex', accounts: [
    { accountId: '', signedIn: true }, { accountId: 'implicit', implicit: true, signedIn: true },
    { accountId: 'other', signedIn: true, modelsComplete: true, models: ['other-model'] },
    { accountId: 'signed-out', signedIn: false }, { accountId: 'unknown' },
    { accountId: 'empty', signedIn: true, quotaState: 'exhausted' },
    { accountId: 'a', signedIn: true, label: 'Work' }, { accountId: 'b', signedIn: true, label: 'Work' },
  ] };
  assert.deepEqual(namedOptions(mixed, false, model).map(o => o.label), ['Work (1)', 'Work (2)']);
  assert.equal(displayAccount(accountId, undefined, 'Account'), 'Account');
  assert.equal(displayAccount('fedcba98-7654-4321-a123-0123456789ab', undefined, 'Account'), 'Account');
  const multi = deriveExecutorDiagnostics({ id: 'codex', status: mixed, savedConfig: cfg });
  assert.equal(multi.accountMode, 'multi-account');
  assert.equal(multi.accountSummary.quotaStatus, 'unknown');
});

test('destructive confirmation considers saved and draft primary and fallback bindings by executor', () => {
  const endpoint = { channel: 'local' as const, agent: 'opencode', model, accountId };
  assert.deepEqual(affectedRules('opencode', accountId,
    { engineering: { primary: endpoint }, stale: { fallback: { ...endpoint, agent: 'codex' } } },
    { engineering: { fallback: endpoint }, scout: { primary: endpoint }, other: { primary: { ...endpoint, accountId: 'other' } } }),
    ['engineering', 'scout']);
});

test('a post-mutation refresh waits for an older saved-status read, then fetches fresh account evidence', async () => {
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const view = createStatusView(async options => {
    if (++calls === 1) await gate.promise;
    else assert.equal(options?.refresh, true);
    return { ok: true, fresh: true, agents: [{ ...status, accounts: calls === 1 ? [] : [...status.accounts!] }] };
  });
  const initial = view.load(false);
  const refresh = view.refreshAfterChange();
  gate.resolve();
  await Promise.all([initial, refresh]);
  assert.equal(calls, 2);
  assert.equal(view.snapshot().agents?.[0]?.accounts?.[0]?.accountId, accountId);
});

test('failed probes classify the problem without returning CLI output or implying a local login', () => {
  const savedConfig = createDefaultLocalAgentsConfig();
  const secret = 'synthetic-credential';
  const unknown = deriveExecutorDiagnostics({ id: 'codex', savedConfig, status: {
    ...status, id: 'codex', available: false, error: 'identity timed out ' + secret,
    accounts: [{ accountId: 'cli', implicit: true }, { accountId: 'work', signedIn: false }],
  } });
  assert.equal(unknown.state, 'identity-unknown');
  assert.equal(unknown.accountSummary.unknown, 1);
  assert.equal(unknown.accountSummary.signedOut, 1);
  assert.ok(!JSON.stringify(unknown).includes(secret));
  const mixed = deriveExecutorDiagnostics({ id: 'codex', savedConfig, status: {
    ...status, id: 'codex', signedIn: true, accounts: [
      { accountId: 'local', implicit: true, signedIn: false }, { accountId: 'work', signedIn: true },
    ],
  } });
  assert.equal(mixed.state, 'ready');
  assert.equal(mixed.accountMode, 'multi-account');
  assert.equal(mixed.accountSummary.usable, 1);
});

test('account client parses active login, extended status/errorCode, and targeted status refresh URLs safely', async t => {
  for (const name of ['document', 'location']) {
    const before = Object.getOwnPropertyDescriptor(globalThis, name);
    t.after(() => {
      if (before) Object.defineProperty(globalThis, name, before);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  Object.assign(globalThis, { document: { baseURI: origin + '/' }, location: { origin } });
  const opId = 'a'.repeat(32);
  const authUrl = 'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_1&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=st-1';

  let replyBody: unknown = { active: null };
  t.mock.method(globalThis, 'fetch', async () => Response.json(replyBody));

  assert.equal(await codexActiveLogin(), null);
  replyBody = {
    active: {
      operationId: opId,
      target: 'isolated',
      method: 'oauth',
      phase: 'verifying',
      callbackReceived: true,
      expiresAt: Date.now() + 60_000,
      authUrl,
      redirectUri: 'http://127.0.0.1:1455/auth/callback',
      userCode: 'SHOULD-BE-STRIPPED',
    },
  };
  const activeOAuth = await codexActiveLogin();
  assert.deepEqual(activeOAuth, {
    operationId: opId,
    target: 'isolated',
    method: 'oauth',
    phase: 'verifying',
    callbackReceived: true,
    expiresAt: (replyBody as any).active.expiresAt,
    authUrl,
    redirectUri: 'http://127.0.0.1:1455/auth/callback',
  });
  assert.ok(!('userCode' in (activeOAuth as Record<string, unknown>)));

  replyBody = { status: 'failed', phase: 'completed', errorCode: 'network_forbidden', rawError: 'SECRET' };
  assert.deepEqual(await codexLoginStatus(opId), {
    status: 'failed',
    phase: 'completed',
    errorCode: 'network_forbidden',
  });

  replyBody = { status: 'failed', phase: 'completed', errorCode: 'unlisted_secret_code' };
  assert.deepEqual(await codexLoginStatus(opId), {
    status: 'failed',
    phase: 'completed',
  });

  replyBody = { status: 'pending', phase: 'verifying', callbackReceived: true };
  assert.deepEqual(await codexCompleteCallback(opId, 'http://127.0.0.1:1455/auth/callback?code=c&state=st-1'), {
    status: 'pending',
    phase: 'verifying',
    callbackReceived: true,
  });

  assert.equal(
    localAgentStatusUrl(origin + '/settings', origin, true, 'codex')?.href,
    origin + '/api/octopus/status?refresh=1&agent=codex',
  );

  // Targeted refreshAgent('codex') passes agent: 'codex' and surfaces busy while in flight.
  const gate = Promise.withResolvers<void>();
  const seenOptions: Array<{ refresh?: boolean; agent?: string }> = [];
  const busyStates: boolean[] = [];
  const view = createStatusView(async options => {
    seenOptions.push({ refresh: options?.refresh, agent: options?.agent });
    await gate.promise;
    return { ok: true, fresh: true, agents: [{ ...status, id: 'codex' }] };
  });
  view.subscribe(() => { busyStates.push(view.snapshot().busy); });
  const pending = view.refreshAgent('codex');
  assert.equal(view.snapshot().busy, true);
  gate.resolve();
  await pending;
  assert.equal(view.snapshot().busy, false);
  assert.deepEqual(seenOptions, [{ refresh: true, agent: 'codex' }]);
  assert.ok(busyStates.includes(true) && busyStates.at(-1) === false);
});

test('CodexAccounts UI locks callback form during verifying, preserves operation across unmount, and coordinates shared login slot', async t => {
  const opId = 'b'.repeat(32);
  const authUrl = 'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_1&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=st-ui';
  const calls: Array<{ action: string; target?: string; method?: string }> = [];
  const location = new URL(origin + '/');
  let callbackPhase: 'pending' | 'succeeded' = 'pending';

  const h = await loadStatefulUiBundle(`
    export { CodexAccounts } from './src/ui/CodexAccounts.tsx';
    export { CodexIsolatedAuth } from './src/ui/CodexIsolatedAuth.tsx';
    export { ManagedAccounts } from './src/ui/ManagedAccounts.tsx';
  `, {
    AbortSignal,
    location,
    window: { location },
    document: { baseURI: location.href },
    fetch: async (_url: URL, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      calls.push({ action: body.action, ...(body.target ? { target: body.target } : {}), ...(body.method ? { method: body.method } : {}) });
      if (body.action === 'start') {
        return Response.json({
          operationId: opId,
          method: 'oauth',
          authUrl,
          redirectUri: 'http://127.0.0.1:1455/auth/callback',
          expiresAt: Date.now() + 300_000,
        });
      }
      if (body.action === 'completeCallback') {
        return Response.json(
          callbackPhase === 'pending'
            ? { status: 'pending', phase: 'verifying', callbackReceived: true }
            : { status: 'succeeded', phase: 'completed', callbackReceived: true },
        );
      }
      if (body.action === 'status') {
        return Response.json({ status: 'pending', phase: 'verifying', callbackReceived: true });
      }
      if (body.action === 'cancel') {
        return Response.json({ status: 'cancelled', phase: 'completed' });
      }
      if (body.action === 'list') {
        return Response.json({ accounts: [], limit: 8 });
      }
      if (body.action === 'isolatedStatus') {
        return Response.json({ home: '/tmp/codex', signedIn: false });
      }
      return Response.json({});
    },
  });
  t.after(h.resetHooks);

  // 1. Start OAuth -> submit callback -> verifying banner shown, callback input hidden/locked, unmount does NOT cancel server op.
  const activeSnapshots: unknown[] = [];
  const finished: Array<{ result: string; reason?: string }> = [];
  const renderLogin = () => h.render(h.exports.CodexAccounts, {
    zh: true,
    disabled: false,
    target: 'isolated',
    method: 'oauth',
    autoStart: true,
    onActiveChange: (snap: unknown) => activeSnapshots.push(snap),
    onFinish: (result: string, reason?: string) => finished.push({ result, reason }),
  });

  await t.waitFor(() => {
    assert.ok(renderLogin().html.includes('提交回调完成登录'));
  });
  const input = h.controls.find(c => c.tag === 'input' && c.props.type === 'text')!;
  input.props.onChange({ currentTarget: { value: 'http://127.0.0.1:1455/auth/callback?code=ok&state=st-ui' } });
  renderLogin();
  const form = h.controls.find(c => c.tag === 'form')!;
  await form.props.onSubmit({ preventDefault() {} });
  const afterCb = renderLogin();
  assert.match(afterCb.html, /已收到授权回调，正在完成 OpenAI 登录校验与状态刷新/);
  assert.doesNotMatch(afterCb.html, /提交回调完成登录/);
  assert.equal((activeSnapshots.at(-1) as any)?.phase, 'verifying');

  // Simulate unmount: resetHooks runs effect cleanups, must NOT send cancel.
  h.resetHooks();
  assert.ok(!calls.some(c => c.action === 'cancel'), 'Unmount must never cancel the server login operation');

  // 2. Resuming from initialActive in verifying phase shows verifying banner immediately without calling start again.
  const startsBeforeResume = calls.filter(c => c.action === 'start').length;
  const resumedHtml = h.render(h.exports.CodexAccounts, {
    zh: false,
    disabled: false,
    target: 'isolated',
    method: 'oauth',
    autoStart: true,
    initialActive: {
      operationId: opId,
      target: 'isolated',
      method: 'oauth',
      phase: 'verifying',
      callbackReceived: true,
      expiresAt: Date.now() + 60_000,
      authUrl,
      redirectUri: 'http://127.0.0.1:1455/auth/callback',
    },
    onFinish: () => {},
  }).html;
  assert.match(resumedHtml, /Callback received\. Verifying OpenAI sign-in and refreshing status/);
  assert.equal(calls.filter(c => c.action === 'start').length, startsBeforeResume);

  // Explicit cancel DOES call server cancel.
  const cancelBtn = h.controls.find(c => c.tag === 'button' && c.text === 'Cancel sign-in')!;
  await cancelBtn.props.onClick();
  assert.ok(calls.some(c => c.action === 'cancel'));
  h.resetHooks();

  // 2b. Resuming deviceCode without userCode renders cleanly with waiting status and Cancel button (never empty code box).
  const resumedDeviceHtml = h.render(h.exports.CodexAccounts, {
    zh: false,
    disabled: false,
    target: 'managed',
    method: 'deviceCode',
    autoStart: false,
    initialActive: {
      operationId: opId,
      target: 'managed',
      method: 'deviceCode',
      phase: 'awaiting_auth',
      expiresAt: Date.now() + 60_000,
    },
    onFinish: () => {},
  }).html;
  assert.match(resumedDeviceHtml, /device-code sign-in is already in progress/i);
  assert.doesNotMatch(resumedDeviceHtml, /dtr-device-code/);
  assert.match(resumedDeviceHtml, /Cancel sign-in/);
  h.resetHooks();

  // 3. Shared login slot: while isolated login is active, ManagedAccounts disables "Add account" with inline hint.
  const activeIsolated = {
    operationId: opId,
    target: 'isolated' as const,
    method: 'oauth' as const,
    phase: 'awaiting_auth' as const,
    expiresAt: Date.now() + 60_000,
    authUrl,
    redirectUri: 'http://127.0.0.1:1455/auth/callback',
  };
  const renderManaged = () => h.render(h.exports.ManagedAccounts, {
    agent: 'codex',
    zh: false,
    disabled: false,
    savedEnabled: true,
    initialAdd: false,
    activeCodexLogin: activeIsolated,
    live: true,
    expiresAt: Date.now() + 60_000,
    status: { ...status, id: 'codex' },
    bindings: () => [],
    refresh: () => {},
  });
  await t.waitFor(() => {
    assert.ok(renderManaged().html.includes('Add account'));
  });
  const addBtn = h.controls.find(c => c.tag === 'button' && c.text === 'Add account')!;
  assert.equal(addBtn.props.disabled, true);
  assert.match(renderManaged().html, /isolated Codex sign-in is in progress/i);
});
