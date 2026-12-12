import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveExecutorDiagnostics } from '../src/core/executor-diagnostics.ts';
import { createDefaultLocalAgentsConfig, type LocalAgentStatus } from '../src/core/local-agents.ts';
import { AccountRequestError, accountURL, canUseOpenCodeKeys, codexLoginHint, deviceRequest, manageAccounts, trustedKeyOrigin } from '../src/ui/account-client.ts';
import { affectedRules, codexReadyChannel, displayAccount, namedOptions } from '../src/ui/account-options.ts';
import { createStatusView } from '../src/ui/local-agent-status.ts';

const origin = 'https://settings.test';
const accountId = 'oc-' + 'a'.repeat(32);
const model = 'opencode/big-pickle';
const status: LocalAgentStatus = {
  id: 'opencode', label: 'OpenCode', version: '2.5.1', enabled: true, available: true,
  command: '/fixture/opencode', models: [{ id: model, label: 'Big Pickle', efforts: [] }], probedAt: 123,
  accounts: [{ accountId, label: 'Studio', explicitOnly: true }],
};
const list = { accounts: [], limit: 16, canSubmitApiKey: true };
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

test('account endpoints require a same-origin base, OpenCode collection also needs a trusted origin and a live saved probe', () => {
  assert.equal(accountURL('codex', origin + '/host/', origin).href, origin + '/host/api/octopus/accounts/codex');
  for (const url of ['https://settings.test.evil/', 'file:///test/', 'https://user@settings.test', 'http://settings.test'])
    assert.throws(() => accountURL('opencode', url, origin));
  for (const url of [origin, 'http://[::1]:9080', 'http://127.0.0.1', 'http://localhost:9100'])
    assert.equal(canUseOpenCodeKeys(access, url), true);
  for (const url of ['null', 'http://host.test', 'http://localhost.attacker.test', 'http://127.0.0.1.invalid',
    'http://[::]', 'http://0.0.0.0', 'http://10.0.0.1', 'https://user@settings.test', 'file:///tmp'])
    assert.equal(trustedKeyOrigin(url), false);
  for (const patch of [{ savedEnabled: false }, { live: false }, { expiresAt: 1 }, { status: undefined },
    { list: undefined }, { list: { ...list, canSubmitApiKey: false } }]) {
    assert.equal(canUseOpenCodeKeys({ ...access, ...patch }, origin), false);
  }
  for (const patch of [{ id: 'codex' }, { command: '' }, { enabled: false }, { available: false },
    { version: '2.5.2' }, { models: [] }, { models: [{ id: 'other', label: 'Other', efforts: [] }] }]) {
    assert.equal(canUseOpenCodeKeys({ ...access, status: { ...status, ...patch } }, origin), false);
  }
});

test('OpenCode only submits the newly entered key once to the exact POST endpoint and drops private response fields', async t => {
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
    if (body.action === 'add') assert.equal(body.apiKey, secret);
    else assert.ok(!('apiKey' in body));
    calls.push(body.action);
    if (body.action === 'remove') return Response.json({ error: secret }, { status: 409 });
    return Response.json({ ...list, accounts: [{ accountId, label: 'Work', enabled: true, busy: false, apiKey: secret }], apiKey: secret });
  });
  await assert.rejects(manageAccounts('opencode', add, signal));
  await assert.rejects(manageAccounts('codex', add, signal, access));
  await assert.rejects(manageAccounts('opencode', add, signal, { ...access, live: false }));
  await assert.rejects(manageAccounts('opencode', add, signal, { ...access, list: { ...list, canSubmitApiKey: false } }));
  page.origin = 'http://remote.test';
  page.baseURI = page.origin;
  await assert.rejects(manageAccounts('opencode', add, signal, access));
  page.origin = origin;
  await assert.rejects(manageAccounts('opencode', add, signal, access));
  assert.equal(mock.mock.callCount(), 0);
  page.baseURI = origin + '/host/';
  const result = await manageAccounts('opencode', add, signal, access);
  assert.ok(!JSON.stringify(result).includes(secret));
  await manageAccounts('opencode', { action: 'rename', accountId, label: 'Other' }, signal);
  await manageAccounts('opencode', { action: 'setEnabled', accountId, enabled: false }, signal);
  await assert.rejects(manageAccounts('opencode', { action: 'remove', accountId }, signal),
    (e: Error) => !e.message.includes(secret));
  assert.deepEqual(calls, ['add', 'rename', 'setEnabled', 'remove']);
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
