import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { createOpenCodeAdapter } from '../src/adapter/agents/opencode-adapter.ts';
import { spawnOwnedProcess } from '../src/adapter/engines/agy/acp/process-tree.ts';
import { bindOpenCodeCli, pinOpenCodeCli, snapshotOpenCodeCli } from '../src/adapter/engines/opencode/pinned-cli.ts';
import type { SandboxSession } from '../src/adapter/engines/opencode/sandbox.ts';
import { zenConfig } from '../src/adapter/engines/opencode/zen.ts';
import { parseModelCatalog, parseModelMetadata } from '../src/adapter/engines/opencode/catalog.ts';
import { seedLegacyBinding } from './fixtures/opencode-legacy.ts';
import { catalogRow, freeCatalog, zero } from './fixtures/opencode-catalog.ts';
import { openCodeExplicitTarget, openCodeModelAvailable, paidZenCandidates } from '../src/core/opencode.ts';
import { OPENCODE_PAID_DURATION_MS, OPENCODE_PAID_MODEL_LIMIT } from '../src/core/local-agent-accounts.ts';

const model = 'opencode/big-pickle';
const marker = 'sk-synthetic-ABC123456789';
const other = 'sk-synthetic-23456789DEF';
const executable = 'synthetic ACP peer';
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const user = Symbol('authenticated host user');
const index = 'octopus/opencode-zen';
const add = { action: 'add', label: '测试 1', apiKey: marker };
const linux = { skip: process.platform !== 'linux' };

// Replace only the sandbox imported by this test's copy of the host service.
// No production switch, executable argument or alternate transport for tests.
const moduleUrl = new URL('../src/adapter/engines/opencode/identities.ts?fakeSandbox', import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './sandbox.ts' && context.parentURL === moduleUrl)
      return { url: new URL('./fixtures/opencode-zen-peer.ts', import.meta.url).href, shortCircuit: true };
    return next(specifier, context);
  },
});
const { createOpenCodeIdentities } = await import(moduleUrl).finally(() => hooks.deregister()) as
  typeof import('../src/adapter/engines/opencode/identities.ts');

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'oc-id-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const command = join(dir, 'cli');
  await writeFile(command, executable, { mode: 0o700 });
  const records = new Map<string, unknown>();
  const reads: string[] = [];
  const store = {
    async readRecord(key: string) { reads.push(key); return structuredClone(records.get(key)); },
    async modifyRecord(key: string, update: (value: unknown) => Promise<unknown>) {
      const next = await update(structuredClone(records.get(key)));
      records.set(key, next);
      return next;
    },
    async deleteRecord(key: string) { records.delete(key); },
  };
  const probe = { id: 'opencode', enabled: true, available: true, command, version: '2.5.1', label: 'OpenCode',
    models: [{ id: model, label: 'Test', efforts: [] }], probedAt: 1 };
  const host = { isUser: (caller: unknown) => caller === user, trustedCliSha256: digest(executable), currentProbe: () => probe };
  const create = () => createOpenCodeIdentities({ get: name => { assert.equal(name, 'credentials'); return store; } }, host)!;
  const manager = create();
  const manage = (action: unknown) => manager.manage(user, action);
  const request = { agent: 'opencode', command, cwd: dir, cliModel: model, prompt: 'check', allowWrite: false,
    runId: 'run', ownerSessionId: 'owner', timeoutMs: 5000, signal: new AbortController().signal };
  const anonymous = t.mock.fn(async (input: SandboxSession) => {
    assert.equal(input.identity, undefined);
    await input.onSession?.('ses_old');
    return { thread: 'ses_old', answer: 'anonymous', models: probe.models, version: '2.5.1',
      declared: { loadSession: true, resume: false, image: false, httpMcp: false, fork: false }, mcpReady: false, resumedVia: undefined };
  });
  const adapter = createOpenCodeAdapter(dir, anonymous, manager.turns);
  const seed = (label = '测试 1', key = marker, state?: 'adding') =>
    seedLegacyBinding(records, command, host.trustedCliSha256, { label, key, ...(state && { state }) });
  return { seed, dir, command, reads, records, store, host, probe, manager, manage, create, request, anonymous, adapter };
}

test('OpenCode management accepts only a trusted user, bounded inputs and its own record grammar', linux, async t => {
  const { store, host, manager, manage, reads, records, probe } = await fixture(t);
  for (const service of [undefined, {}, { ...store, deleteRecord: undefined }])
    assert.equal(createOpenCodeIdentities({ get: () => service }, host), undefined);
  assert.equal(createOpenCodeIdentities({ get: () => store }, { ...host, trustedCliSha256: '' }), undefined);
  for (const caller of [undefined, {}, 'user', { isUser: true }, { kind: 'tool' }])
    for (const body of [add, { action: 'list' }, { action: 'remove' }, { action: 'setEnabled' }])
      await assert.rejects(manager.manage(caller, body), /authenticated user/);
  for (const patch of [{ apiKey: '' }, { apiKey: 'x'.repeat(513) }, { apiKey: marker + '\n' },
    { apiKey: '{file:/rules/opencode.json}' }, { apiKey: marker + ' ' }, { label: marker }, { label: 'a'.repeat(49) },
    { label: '  ' }, { label: 'a\nb' }, { provider: 'other' }, { record: 'other/provider' }, { accountId: 'bad' },
    { baseURL: 'test' }, { command: process.execPath }, { enabled: false }, { action: 'other' }])
    await assert.rejects(manage({ ...add, ...patch }), /Invalid/);
  await assert.rejects(manage({ action: 'remove', accountId: 'other/provider' }), /Invalid/);
  assert.deepEqual(reads, []);
  const current = t.mock.method(host, 'currentProbe');
  for (const body of [add, { action: 'previewLocal', authorize: true },
    { action: 'bindLocal', label: 'Studio', token: 'a'.repeat(48), acceptCharges: true }])
    await assert.rejects(manage(body), /Invalid/);
  assert.equal('previewLocal' in manager, false);
  assert.equal(current.mock.callCount(), 0);
  assert.deepEqual(reads, []);
  probe.version = '2.5.2';
  await assert.rejects(manage(add), /Invalid/);
  probe.version = '2.5.1';
  probe.available = false;
  await assert.rejects(manage(add), /Invalid/);
  assert.equal(records.size, 0);
  records.set(index, { kind: 'grant', payload: { version: 1, accounts: [{ accountId: 'other/key', apiKey: marker }] } });
  assert.deepEqual(await manager.routingAccounts(), []);
  await assert.rejects(manage({ action: 'list' }), /operation failed/);
  assert.ok(reads.every(key => key === index));
});

test('OpenCode account metadata, restart, rejected re-enrollment and failed removal never expose or revive keys', linux, async t => {
  const { seed, manager, manage, create, store, records, reads } = await fixture(t);
  await seed();
  const rows = await manage({ action: 'list' });
  const { accountId } = rows[0]!;
  assert.match(accountId, /^oc-[a-f0-9]{32}$/);
  assert.deepEqual(rows, [{ accountId, label: add.label, enabled: true, explicitOnly: true }]);
  assert.deepEqual(await create().routingAccounts(), rows);
  assert.ok(reads.every(key => key === index));
  assert.ok(!JSON.stringify(records.get(index)).includes(marker));
  const key = index + '-' + accountId;
  assert.deepEqual(records.get(key), { kind: 'api-key', key: marker });
  await assert.rejects(manage(add));
  await assert.rejects(manage({ action: 'rename', accountId, label: 'x'.repeat(49) }), /Invalid/);
  await assert.rejects(manage({ action: 'rename', accountId, label: 'key ' + marker }), /operation failed/);
  assert.equal(records.size, 2);
  await manage({ action: 'setEnabled', accountId, enabled: false });
  assert.deepEqual(await manager.routingAccounts(), []);
  await manage({ action: 'setEnabled', accountId, enabled: true });
  const remove = { action: 'remove', accountId };
  const fail = t.mock.method(store, 'deleteRecord', async () => { throw new Error(marker); });
  await assert.rejects(manage(remove), /^Error: OpenCode account operation failed$/);
  assert.deepEqual(await create().routingAccounts(), []);
  await assert.rejects(manage({ action: 'setEnabled', accountId, enabled: true }));
  fail.mock.restore();
  assert.deepEqual(await manage(remove), []);
  assert.equal(records.has(key), false);
  await assert.rejects(manage(add), /Invalid/);
  assert.deepEqual(await create().routingAccounts(), []);
});

test('interrupted legacy provisioning remains visible only for removal', linux, async t => {
  const { seed, records, create } = await fixture(t);
  await seed('Interrupted', marker, 'adding');
  const restart = create();
  const rows = await restart.manage(user, { action: 'list' });
  const { accountId, enabled } = rows[0]!;
  assert.equal(enabled, false);
  assert.deepEqual(await restart.routingAccounts(), []);
  await assert.rejects(restart.manage(user, { action: 'setEnabled', accountId, enabled: true }));
  assert.deepEqual(await restart.manage(user, { action: 'remove', accountId }), []);
  assert.equal(records.size, 1);
});

test('credential service withdrawal and an oversized legacy index fail closed without changing anonymous turns', linux, async t => {
  const { seed, store, host, manager, manage, records, adapter, request } = await fixture(t);
  for (let i = 0; i < 16; i++) await seed('name-' + i);
  await assert.rejects(manage({ ...add, label: 'excess' }));
  assert.equal(records.size, 17);
  const list = await manager.routingAccounts();
  assert.equal(list.length, 16);
  let mounted = true;
  const live = createOpenCodeIdentities({ get: () => mounted ? store : undefined }, host)!;
  mounted = false;
  assert.deepEqual(await live.routingAccounts(), []);
  await assert.rejects(live.manage(user, { action: 'list' }), /operation failed/);
  await assert.rejects(live.turns.run(list[0]!.accountId, {
    command: request.command, signal: request.signal, prompt: request.prompt, model,
  }));
  await seed('excess');
  await assert.rejects(manage({ action: 'list' }), /operation failed/);
  assert.deepEqual(await manager.routingAccounts(), []);
  assert.equal((await adapter.executeTurn(request)).response, 'anonymous');
});

test('anonymous probes and legacy resumes stay keyless, named sessions cannot switch owner, workspace or account', linux, async t => {
  const { seed, adapter, dir, manage, request, reads, anonymous, create, records } = await fixture(t);
  const first = await createOpenCodeAdapter(dir, anonymous).executeTurn(request);
  const accountId = await seed();
  const second = await seed('Other', other);
  reads.length = 0;
  const status = await adapter.probe({ enabled: true, command: request.command });
  assert.equal(status.accounts, undefined);
  assert.equal(status.signedIn, undefined);
  const legacy = { ...request, resumeThreadId: first.threadId! };
  assert.equal((await adapter.executeTurn(legacy)).response, 'anonymous');
  await assert.rejects(adapter.executeTurn({ ...legacy, accountId }), /mismatch/);
  assert.deepEqual(reads, []);
  const named = { ...request, accountId, runId: 'named' };
  for (const patch of [{ accountId: '' }, { accountId: '../another' }, { cliModel: 'opencode/paid' }, { allowWrite: true },
    { requiresMcpBridge: true }, { inWorktree: true }, { agent: 'codex' }])
    await assert.rejects(adapter.executeTurn({ ...named, ...patch }));
  await assert.rejects(createOpenCodeAdapter(dir, anonymous).executeTurn(named));
  assert.deepEqual(reads, []);
  const result = await adapter.executeTurn(named);
  assert.equal(result.response, digest('Bearer ' + marker));
  assert.equal((await adapter.executeTurn({ ...named, runId: 'other', accountId: second })).response, digest('Bearer ' + other));
  const resume = { ...named, resumeThreadId: result.threadId! };
  const next = await createOpenCodeAdapter(dir, anonymous, create().turns).executeTurn(resume);
  assert.equal(next.resumedVia, 'load');
  reads.length = 0;
  await assert.rejects(adapter.executeTurn({ ...request, runId: named.runId, resumeThreadId: resume.resumeThreadId }), /mismatch/);
  for (const patch of [{ accountId: second }, { ownerSessionId: 'other' }, { cwd: tmpdir() },
    { resumeThreadId: 'ses_old' }, { runId: 'other' }])
    await assert.rejects(adapter.executeTurn({ ...resume, ...patch }), /mismatch|protected/);
  assert.deepEqual(reads, []);
  await manage({ action: 'setEnabled', accountId, enabled: false });
  await assert.rejects(adapter.executeTurn(resume), /unavailable/);
  await manage({ action: 'setEnabled', accountId, enabled: true });
  records.set(index + '-' + accountId, { kind: 'api-key', key: other });
  await assert.rejects(adapter.executeTurn(resume), /unavailable/);
  await manage({ action: 'remove', accountId });
  await assert.rejects(adapter.executeTurn(resume), /unavailable/);
  assert.equal(anonymous.mock.callCount(), 3);
});

test('static Zen discovery reads no keys and each account can select only its own confirmed free models', linux, async t => {
  const { seed, dir, manager, probe, anonymous, request, reads } = await fixture(t);
  const first = await seed();
  const second = await seed('Other', other);
  const zenOnly = 'opencode/zen-only';
  const shared = 'opencode/shared-free';
  const paid = 'opencode/paid-free';
  const unknown = 'opencode/no-price';
  const keylessCatalog = freeCatalog('big-pickle');
  const observed = probe.models;
  const zenCatalog = parseModelCatalog([catalogRow('shared-free'), catalogRow('zen-only'),
    catalogRow('paid-free', [{ ...zero, input: 1 }]), catalogRow('no-price', [])]);
  let failed = false;
  const adapter = createOpenCodeAdapter(dir, async input => {
    assert.ok(input.catalogProbe);
    assert.equal(input.prompt, undefined);
    assert.equal(input.identity, undefined);
    return { ...await anonymous(input), models: observed, keylessCatalog, ...(!failed && { zenCatalog }) };
  }, manager.turns, async command => (await manager.routingAccounts(command)).map(row => ({
    ...row, models: row.accountId === first ? [zenOnly, shared, paid, unknown] : [shared],
  })));
  const refresh = async () => Object.assign(probe, await adapter.probe({ enabled: true, command: request.command }));
  reads.length = 0;
  const status = await refresh();
  assert.equal(status.signedIn, undefined);
  assert.deepEqual(status.accounts, [
    { accountId: first, label: add.label, explicitOnly: true, modelsComplete: true, quotaState: 'unknown', models: [shared, zenOnly] },
    { accountId: second, label: 'Other', explicitOnly: true, modelsComplete: true, quotaState: 'unknown', models: [shared] },
  ]);
  assert.ok(reads.every(key => key === index));
  assert.doesNotMatch(JSON.stringify(status), /sk-synthetic|keyHash|binding/);
  const target = { ...request, cliModel: zenOnly, accountId: first };
  reads.length = 0;
  for (const patch of [{ accountId: undefined }, { accountId: second }, { cliModel: model }, { cliModel: paid }, { cliModel: unknown }])
    await assert.rejects(adapter.executeTurn({ ...target, ...patch }), { code: 'opencode_model' });
  assert.deepEqual(reads, []);
  const firstTurn = await adapter.executeTurn(target);
  assert.equal(firstTurn.response, digest('Bearer ' + marker));
  const resume = { ...target, resumeThreadId: firstTurn.threadId! };
  await assert.rejects(adapter.executeTurn({ ...resume, accountId: second, cliModel: shared }), { code: 'opencode_session_mismatch' });
  assert.equal((await adapter.executeTurn({ ...target, runId: 'next', accountId: second, cliModel: shared })).response,
    digest('Bearer ' + other));
  assert.deepEqual(reads.filter(key => key !== index), [index + '-' + first, index + '-' + second]);
  // Change the host's current inventory independently of the adapter's copy.
  reads.length = 0;
  status.accounts[0]!.models = [shared];
  await assert.rejects(adapter.executeTurn(resume), { code: 'opencode_account' });
  assert.ok(reads.every(key => key === index));
  failed = true;
  const next = await adapter.probe({ enabled: true, command: request.command });
  assert.equal(next.available, true);
  assert.equal(next.accounts, undefined);
  assert.deepEqual(next.models.map(m => m.id), [model]);
  await assert.rejects(adapter.executeTurn(resume), { code: 'opencode_model' });
  assert.ok(reads.every(key => key === index));
});

test('verified CLI snapshot survives in-place writes, fresh launches reject a new inode, digest or alias before key access', linux, async t => {
  const { seed, dir, command, request, manage, adapter, reads, probe, manager } = await fixture(t);
  const accountId = await seed();
  const binding = await bindOpenCodeCli(command, digest(executable));
  const snapshot = await snapshotOpenCodeCli(command, digest(executable), binding, dir, request.signal);
  try {
    await writeFile(command, 'modified executable');
    assert.equal(await readFile('/proc/self/fd/' + snapshot.fd, 'utf8'), executable);
  } finally { await snapshot.close(); }
  await assert.rejects(manage({ ...add, label: 'changed' }));
  assert.deepEqual(await manager.routingAccounts(), []);
  await assert.rejects(adapter.executeTurn({ ...request, runId: 'modified', accountId }));
  await unlink(command);
  await writeFile(command, executable, { mode: 0o700 });
  await assert.rejects(adapter.executeTurn({ ...request, runId: 'replacement', accountId }));
  probe.command = join(dir, 'alias');
  await symlink(command, probe.command);
  await assert.rejects(adapter.executeTurn({ ...request, command: probe.command, accountId }));
  assert.ok(reads.every(key => key === index));
});

test('the original non-delegated FD 3 still refers to the removed file, without a data pipe', linux, async t => {
  const { command, dir } = await fixture(t);
  const pinned = await pinOpenCodeCli(command);
  try {
    await unlink(command);
    await writeFile(command, 'other');
    const { child } = spawnOwnedProcess(process.execPath,
      ['-e', "const fs=require('node:fs'); fs.writeSync(1,fs.readFileSync('/proc/self/fd/3'))"],
      dir, {}, { useDelegation: false, pinnedFile: pinned.fd });
    let result = '';
    child.stdout.setEncoding('utf8').on('data', part => { result += part; });
    child.stdin.end();
    assert.equal((await once(child, 'close'))[0], 0);
    assert.equal(result, executable);
  } finally { await pinned.close(); }
  assert.throws(() => spawnOwnedProcess(process.execPath, [], dir, {}, { dataPipe: true }), /requires a pinned/);
});

test('secret-bearing errors, stderr, invalid frames and split echoes cannot enter results or events', linux, async t => {
  const { seed, adapter, request } = await fixture(t);
  const accountId = await seed();
  const events: unknown[] = [];
  for (const [prompt, code] of Object.entries({ error: 'opencode_upstream', stderr: 'opencode_disconnected',
    malformed: 'opencode_protocol', leak: 'opencode_protocol', limited: 'opencode_rate_limit' }))
    await assert.rejects(adapter.executeTurn({ ...request, accountId, runId: prompt, prompt, onEvent: e => events.push(e) }),
      error => {
        assert.equal((error as { code: string }).code, code);
        assert.ok(!String(error).includes(marker));
        return true;
      });
  assert.ok(!JSON.stringify(events).includes(marker));
});

test('disabling an account revokes a live prompt without retrying another identity', linux, async t => {
  const { seed, adapter, request, manage, anonymous } = await fixture(t);
  const accountId = await seed();
  const ready = Promise.withResolvers<void>();
  const running = adapter.executeTurn({ ...request, accountId, prompt: 'hang', onEvent: e => {
    if (e.kind === 'message') ready.resolve();
  } });
  await Promise.race([ready.promise, running]);
  await manage({ action: 'setEnabled', accountId, enabled: false });
  await assert.rejects(running, /cancelled/);
  assert.equal(anonymous.mock.callCount(), 0);
});

test('named Zen config pins every auxiliary model, denies local tools and accepts only existing scoped Team actions', () => {
  for (const chosen of [model, 'opencode/deepseek-v4.1-flash-free']) {
    const config = zenConfig(chosen, marker);
    assert.deepEqual(config.enabled_providers, ['opencode']);
    assert.deepEqual(config.providers, { opencode: { settings: { apiKey: marker } } });
    assert.equal(config.small_model, chosen);
    assert.deepEqual(config.agents, { title: { model: chosen }, summary: { model: chosen }, compaction: { model: chosen } });
    assert.deepEqual(config.permissions, [{ action: '*', resource: '*', effect: 'deny' }]);
    const allowed = zenConfig(chosen, marker, { serverName: 'dsh_octopus', toolNames: ['team_task_get'] });
    assert.deepEqual(allowed.permissions.slice(1), [{ action: 'dsh_octopus_team_task_get', resource: '*', effect: 'allow' }]);
    assert.deepEqual(allowed.policies.filter(p => p.effect === 'allow').map(p => p.resource), ['opencode', 'dsh_octopus_team_task_get:*']);
  }
  assert.throws(() => zenConfig('opencode/paid', marker));
  assert.throws(() => zenConfig(model, marker, { serverName: '*', toolNames: ['team_task_get'] }));
  for (const name of ['*', 'read', 'shell', 'team_task_get*', 'team_task_update'])
    assert.throws(() => zenConfig(model, marker, { serverName: 'dsh_octopus', toolNames: [name] }));
});

test('named database promotion checkpoints WAL and rejects a marker split across overflow pages', linux, async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { checkedZenDatabase } = await import('../src/adapter/engines/opencode/zen-database.ts');
  const { dir } = await fixture(t);
  const path = join(dir, 'temporary.db');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA page_size=512; PRAGMA journal_mode=WAL; CREATE TABLE messages (value TEXT)');
    const cleanText = 'synthetic assistant message';
    const insert = db.prepare('INSERT INTO messages VALUES (?)');
    insert.run(cleanText);
    assert.ok((await checkedZenDatabase(path, marker)).includes(cleanText));
    const split = 'synthetic-' + 'X'.repeat(500);
    insert.run('prefix'.repeat(120) + split + 'suffix'.repeat(200));
    await assert.rejects(checkedZenDatabase(path, split), /Unsafe/);
    assert.ok(!(await readFile(path)).includes(split));
    insert.run(marker);
    await assert.rejects(checkedZenDatabase(path, marker), /Unsafe/);
  } finally { db.close(); }
});

async function billingFixture(t: TestContext) {
  const f = await fixture(t);
  const accountId = await f.seed();
  const second = await f.seed('Other', other);
  const paid = 'opencode/premium-0';
  const observed = f.probe.models;
  const keylessCatalog = freeCatalog('big-pickle');
  const zenCatalog = parseModelMetadata([catalogRow('big-pickle'), catalogRow('unknown-free', []),
    ...Array.from({ length: 74 }, (_, i) => catalogRow('premium-' + i, [{ ...zero, output: 1, input: 1 }],
      { capabilities: { input: ['text'], tools: true }, variants: [{ id: 'high' }] }))], 'zen');
  const adapter = createOpenCodeAdapter(f.dir, async input => {
    assert.equal(input.catalogProbe, true);
    return { ...await f.anonymous(input), models: observed, keylessCatalog, zenCatalog };
  }, f.manager.turns, f.manager.routingAccounts);
  const refresh = async () => {
    const next = await adapter.probe({ enabled: true, command: f.command });
    Object.assign(f.probe, next);
    return next;
  };
  const grant = { action: 'grantPaid', accountId, model: paid, confirmCharges: true };
  const revoke = { action: 'revokePaid', accountId, model: paid };
  const target = { ...f.request, accountId, cliModel: paid };
  const explicit = { ...target, ...openCodeExplicitTarget(accountId, paid) };
  return { ...f, adapter, refresh, accountId, second, paid, grant, revoke, target, explicit };
}

test('74 paid Zen entries require owner consent for exactly one account and model, plus a non-JSON explicit target', linux, async t => {
  const { refresh, manager, create, manage, accountId, second, grant, paid, reads, target, explicit, adapter } = await billingFixture(t);
  const before = await refresh();
  assert.equal(paidZenCandidates(before, accountId).length, 74);
  assert.deepEqual(before.accounts?.map(row => row.models), [[model], [model]]);
  await assert.rejects(adapter.executeTurn(explicit), { code: 'opencode_model' });
  await assert.rejects(manager.manage({ kind: 'tool' }, grant), /authenticated/);
  for (const patch of [{ confirmCharges: false }, { confirmCharges: undefined }, { model: '*' }, { price: 'free' },
    { origin: 'zen' }, { model: 'local/x' }, { model: 'opencode/../x' }, { expiresAt: Date.now() + 1 },
    { model }, { model: 'opencode/unknown-free' }, { model: 'opencode/not-in-catalog' }])
    await assert.rejects(manage({ ...grant, ...patch }));
  const entry = before.models.find(m => m.id === paid)!;
  for (const origin of [undefined, 'local', 'custom']) {
    Object.assign((entry as any).openCode, { origin });
    await assert.rejects(manage(grant), /operation failed/);
  }
  await refresh();
  const rows = await manage(grant);
  assert.equal(rows[0]?.paidModels?.[0]?.model, paid);
  assert.deepEqual(await create().manage(user, { action: 'list' }), rows);
  assert.doesNotMatch(JSON.stringify(rows), /keyHash|binding|sk-synthetic/);
  await assert.rejects(manage(grant), /operation failed/);
  await assert.rejects(adapter.executeTurn(explicit), { code: 'opencode_model' });
  const after = await refresh();
  assert.deepEqual(after.accounts?.map(row => row.models), [[model, paid], [model]]);
  assert.equal(openCodeModelAvailable(after, paid, accountId), true);
  assert.equal(openCodeModelAvailable(after, paid, second), false);
  assert.equal(openCodeModelAvailable(after, paid), false);
  assert.equal(openCodeModelAvailable(after, paid, accountId, 'high'), false);
  await assert.rejects(adapter.executeTurn({ ...explicit, requiresMcpBridge: true,
    capabilityBridge: { openCode: { toolNames: ['team_task_list'] } } as never }), { code: 'opencode_denied' });
  for (const request of [target, { ...target, ...JSON.parse(JSON.stringify(openCodeExplicitTarget(accountId, paid))), confirmCharges: true },
    { ...target, ...openCodeExplicitTarget(second, paid) }, { ...target, ...openCodeExplicitTarget(accountId, model) },
    { ...explicit, accountId: undefined }, { ...explicit, accountId: second }, { ...explicit, allowWrite: true },
    { ...explicit, cliModel: 'opencode/premium-1' }, { ...explicit, turnSkill: async () => assert.fail() }])
    await assert.rejects(adapter.executeTurn(request));
  assert.ok(reads.every(key => key === index));
  const result = await adapter.executeTurn(explicit);
  assert.equal(result.response, digest('Bearer ' + marker));
  await assert.rejects(adapter.executeTurn({ ...target, resumeThreadId: result.threadId }), { code: 'opencode_denied' });
  assert.deepEqual(reads.filter(key => key !== index), [index + '-' + accountId]);
});

test('paid grants are bounded, expire, and cannot revive on account disable or command replacement', linux, async t => {
  const { refresh, manage, grant, revoke, accountId, command, reads } = await billingFixture(t);
  await refresh();
  for (let i = 0; i < OPENCODE_PAID_MODEL_LIMIT; i++) await manage({ ...grant, model: 'opencode/premium-' + i });
  await assert.rejects(manage({ ...grant, model: 'opencode/premium-73' }));
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + OPENCODE_PAID_DURATION_MS + 1);
  assert.equal((await manage({ action: 'list' }))[0]?.paidModels, undefined);
  assert.deepEqual((await refresh()).accounts?.[0]?.models, [model]);
  await manage(grant);
  for (const enabled of [false, true]) await manage({ action: 'setEnabled', accountId, enabled });
  assert.deepEqual((await refresh()).accounts?.[0]?.models, [model]);
  await manage(grant);
  await writeFile(command, 'changed');
  await assert.rejects(manage({ ...grant, model: 'opencode/premium-1' }));
  assert.equal((await manage(revoke))[0]?.paidModels, undefined);
  assert.ok(reads.every(key => key === index));
});

test('paid turn rechecks the ledger after ACP selection and again before any later credential read', linux, async t => {
  const { refresh, manager, manage, create, grant, revoke, adapter, explicit, reads } = await billingFixture(t);
  await refresh();
  await manage(grant);
  await refresh();
  const real = manager.turns.run;
  const separate = create();
  t.mock.method(manager.turns, 'run', (accountId, input) => real(accountId, { ...input, async onSession(thread) {
    await input.onSession?.(thread);
    await separate.manage(user, revoke);
  } }));
  let submitted = false;
  await assert.rejects(adapter.executeTurn({ ...explicit, onEvent(e) { if (e.openCodeGrant) submitted = true; } }),
    { code: 'opencode_account' });
  assert.equal(submitted, false);
  assert.equal(reads.filter(key => key !== index).length, 1);
  await assert.rejects(adapter.executeTurn({ ...explicit, runId: 'next' }), { code: 'opencode_account' });
  assert.equal(reads.filter(key => key !== index).length, 1);
});

test('revocation cancels only the exact model on the active Zen account without failover', linux, async t => {
  const { refresh, manage, grant, revoke, adapter, explicit, manager, accountId, reads } = await billingFixture(t);
  await refresh();
  await manage(grant);
  const secondModel = 'opencode/premium-1';
  await manage({ ...grant, model: secondModel });
  await refresh();
  const ready = Promise.withResolvers<void>();
  const running = adapter.executeTurn({ ...explicit, prompt: 'hang', onEvent(e) { if (e.kind === 'message') ready.resolve(); } });
  await Promise.race([ready.promise, running]);
  await manage({ ...revoke, model: secondModel });
  assert.equal(manager.busy(accountId), true);
  await manage(revoke);
  await assert.rejects(running, { code: 'opencode_cancelled' });
  assert.equal(manager.busy(accountId), false);
  assert.deepEqual((await refresh()).accounts?.[0]?.models, [model]);
  assert.deepEqual(reads.filter(key => key !== index), [index + '-' + accountId]);
});

test('named free text requires a live effort match before opening a key and cannot inherit public sharing', linux, async t => {
  const f = await fixture(t);
  const accountId = await f.seed();
  const id = 'opencode/third';
  const observed = [{ id, label: id, efforts: [] }];
  const row = { ...catalogRow('third'), variants: [{ id: 'high' }], capabilities: { tools: true } };
  const adapter = createOpenCodeAdapter(f.dir, async input => ({
    ...await f.anonymous(input), models: observed, keylessCatalog: parseModelMetadata([row], 'keyless'),
    zenCatalog: parseModelMetadata([row, catalogRow('premium', [{ ...zero, input: 1 }])], 'zen'),
  }), f.manager.turns, f.manager.routingAccounts);
  const status = await adapter.probe({ enabled: true, command: f.command });
  Object.assign(f.probe, status);
  const turn = { ...f.request, accountId, cliModel: id, cliEffort: 'high' };
  await assert.rejects(adapter.executeTurn({ ...turn, turnSkill: async () => assert.fail() }), { code: 'opencode_denied' });
  assert.ok(f.reads.every(key => key === index));
  // Change just the live identity service's projection after the adapter admitted the tuple.
  const tiers = status.accounts![0]!.modelEfforts!;
  Object.assign(tiers, { [id]: [] });
  await assert.rejects(adapter.executeTurn({ ...turn, runId: 'stale-tier' }), { code: 'opencode_account' });
  assert.ok(f.reads.every(key => key === index));
  Object.assign(tiers, { [id]: ['high'] });
  const result = await adapter.executeTurn(turn);
  assert.equal(result.response, digest('Bearer ' + marker));
  assert.deepEqual(f.reads.filter(key => key !== index), [index + '-' + accountId]);
});
