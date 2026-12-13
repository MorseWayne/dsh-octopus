import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createOpenCodeAdapter } from '../src/adapter/agents/opencode-adapter.ts';
import { exchange } from '../src/adapter/engines/opencode/acp.ts';
import { modelSettings, openCodeInventory, openCodePrice, parseModelCatalog, parseModelMetadata,
  readModelCatalog, readModelMetadata } from '../src/adapter/engines/opencode/catalog.ts';
import { keylessMcpConfig } from '../src/adapter/engines/opencode/mcp.ts';
import type { SandboxSession } from '../src/adapter/engines/opencode/sandbox.ts';
import { isOpenCodeEffortId, isOpenCodeModelId, openCodeModelAvailable, openCodeReady, openCodeSupportsMcp } from '../src/core/opencode.ts';
import { summarizeRunTokens } from '../src/core/local-agent-runs.ts';
import { catalogRow, freeCatalog, freeMetadataCatalog, variantRows, zero } from './fixtures/opencode-catalog.ts';

const model = 'opencode/new-3.5';
const old = 'opencode/big-pickle';
const named = 'opencode/zen-only';
const accountId = 'oc-' + '1'.repeat(32);
const account = { accountId, enabled: true, explicitOnly: true as const, label: 'Zen' };
const command = process.execPath;
const peer = fileURLToPath(new URL('./fixtures/opencode-acp.mjs', import.meta.url));
const linux = { skip: process.platform !== 'linux' };

test('OpenCode model IDs are exact, bounded, single-provider IDs without paths, substitutions or variants', () => {
  for (const id of [model, old, named, 'opencode/x', 'opencode/abc_3-free']) assert.equal(isOpenCodeModelId(id), true);
  for (const id of [null, 1, [model], {}, 'opencode', 'opencode/', 'opencode-go/x', 'other/x', 'new-3.5', 'OPENCODE/x',
    'opencode//x', 'opencode/../x', 'opencode/x/y', 'opencode/x..y', 'opencode/x#variant', 'opencode/x?key=s',
    'opencode/{file:key}', 'opencode/sk-privatetoken', 'opencode/__proto__', 'opencode/-x', 'opencode/--help',
    'opencode/超', 'opencode/x%2fy', 'opencode/x\\y', 'opencode/x\u0000', 'opencode/x\n', ' ' + model, model + ' ',
    'opencode/' + 'a'.repeat(129)]) assert.equal(isOpenCodeModelId(id), false);
});

test('only complete numeric Model.Cost evidence establishes price, including every tier and cache direction', () => {
  const tier = { type: 'context', size: 256000 };
  assert.equal(openCodePrice([zero]), 'free');
  assert.equal(openCodePrice([zero, { ...zero, tier }]), 'free');
  for (const charge of [{ input: 1 }, { output: 0.01 }, { cache: { read: 0, write: 1 } }, { cache: { read: 1, write: 0 } }])
    assert.equal(openCodePrice([zero, { ...zero, tier, ...charge }]), 'paid');
  for (const bad of [null, 'free', '0', 0, [], {}, [null], [{ ...zero, tier }], [{ ...zero, cache: {} }],
    [{ ...zero, output: false }], [{ ...zero, input: '0' }], [{ ...zero, input: -1 }], [{ ...zero, output: Infinity }],
    [{ ...zero, input: NaN }], [{ ...zero, additional: 1 }], [zero, {}]]) assert.equal(openCodePrice(bad), 'unknown');
  const row = catalogRow('new-3.5');
  const data = parseModelCatalog([row, catalogRow('new-3.5', [{ ...zero, input: 1 }]),
    { ...catalogRow('secret'), providerID: 'other' }, { ...catalogRow('alias'), modelID: 'different' },
    { ...catalogRow('off'), enabled: false }, { ...catalogRow('pixels'), type: 'image' }, catalogRow('../evil'),
    { ...catalogRow('unknown-free', []), price: 'free', name: 'sk-synthetic' }]);
  assert.deepEqual([...data], [[model, 'unknown'], ['opencode/unknown-free', 'unknown']]);
  assert.throws(() => parseModelCatalog([row], 'zen'), { code: 'opencode_model' });
  const zen = parseModelCatalog([row, catalogRow('premium', [{ ...zero, input: 1 }])], 'zen');
  assert.deepEqual([...zen], [[model, 'free'], ['opencode/premium', 'paid']]);
  for (const bad of [{ models: [row] }, Array(1025).fill(row)])
    assert.throws(() => parseModelCatalog(bad), { code: 'opencode_model' });
});

test('a bounded static CLI response requires clean exit, independent of stderr, without leaking raw errors', async () => {
  const rows = [catalogRow('new-3.5')];
  const snapshot = (directory: string) => JSON.stringify({ location: { directory }, data: rows });
  for (const [text, exit] of [[snapshot('/workspace'), 0], [snapshot('/other'), 0], [JSON.stringify(rows), 0],
    ['sk-synthetic', 0], [snapshot('/workspace'), 2]] as const) {
    const child = spawn(command, ['-e', 'const fs=require("node:fs");fs.writeSync(2,"sk-synthetic");fs.writeSync(1,process.argv[1]);process.exitCode=Number(process.argv[2])',
      text, String(exit)], { env: {} });
    const result = readModelCatalog(child, AbortSignal.timeout(3000), 'keyless');
    if (exit === 0 && text === snapshot('/workspace')) assert.deepEqual([...(await result)], [[model, 'free']]);
    else await assert.rejects(result, error => !String(error).includes('sk-synthetic') && String(error).includes('opencode_model'));
  }
});

test('pinned 2.5.1 CLI returns settled anonymous and Zen catalogs offline, without credentials', {
  skip: !process.env.OPENCODE_SMOKE_BIN || process.platform !== 'linux', timeout: 30_000,
}, async () => {
  const adapter = createOpenCodeAdapter('/unused-probe-state', undefined, {
    async run() { assert.fail('a discovery probe must not run an account turn'); },
  }, async () => [account]);
  const probe = await adapter.probe({ command: process.env.OPENCODE_SMOKE_BIN!, enabled: true });
  assert.equal(probe.available, true, probe.code);
  const free = probe.models.filter(m => openCodeModelAvailable(probe, m.id));
  assert.ok(free.length > 2, 'the offline CLI catalog should contain models beyond the old pair');
  assert.ok(free.every(m => openCodeModelAvailable(probe, m.id, accountId)));
  const paid = probe.models.filter(m => 'openCode' in m && (m.openCode as { price: string }).price === 'paid');
  assert.ok(paid.length > 0 && paid.every(m => !openCodeModelAvailable(probe, m.id) && !openCodeModelAvailable(probe, m.id, accountId)));
  assert.doesNotMatch(JSON.stringify(probe), /octopus-offline-catalog|apiKey|baseURL/);
});

test('keyless and Zen inventories fail independently, conflicting prices cannot authorize either identity', () => {
  const models = [{ id: model, label: 'untrusted name', efforts: ['high'], imageInput: true, isDefault: true }];
  const keylessCatalog = freeCatalog('new-3.5', 'not-in-acp');
  const zenCatalog = freeCatalog('zen-only');
  const base = { id: 'opencode', label: 'OpenCode', available: true, enabled: true, version: '2.5.1', probedAt: 1 };
  const inventory = openCodeInventory({ models, keylessCatalog }, [account]);
  assert.deepEqual(inventory.accounts, []);
  assert.deepEqual(inventory.models, [{ id: model, label: model, imageInput: false, efforts: [], isDefault: true,
    openCode: { anonymous: true, price: 'free' } }]);
  assert.equal(openCodeReady({ ...base, ...inventory }), true);
  const onlyZen = { ...base, ...openCodeInventory({ models: [], zenCatalog }, [account]) };
  assert.equal(openCodeReady(onlyZen), true);
  assert.equal(openCodeModelAvailable(onlyZen, named), false);
  assert.equal(openCodeModelAvailable(onlyZen, named, accountId), true);
  const conflict = { ...base, ...openCodeInventory({ models, keylessCatalog,
    zenCatalog: parseModelCatalog([catalogRow('new-3.5', [{ ...zero, output: 1 }])]) }, [account]) };
  assert.equal(openCodeReady(conflict), false);
  assert.deepEqual(conflict.accounts[0]?.models, []);
  assert.equal(openCodeReady({ ...base, models }), false);
  assert.equal(openCodeReady({ ...base, models: [{ ...models[0]!, id: old }] }), true);
});

test('synthetic Zen-only IDs require an enabled legacy Zen binding, even with a static provider', () => {
  const free = Array.from({ length: 13 }, (_, i) => 'free-' + i);
  const paid = Array.from({ length: 74 }, (_, i) => catalogRow('premium-' + i, [{ ...zero, input: 1 }]));
  const models = free.map(id => ({ id: 'opencode/' + id, label: id, efforts: [] }));
  const probe = { models, keylessCatalog: freeCatalog(...free),
    zenCatalog: parseModelCatalog([...free.map(id => catalogRow(id)), ...paid], 'zen') };
  const local = { provider: 'lab', models: ['lab/one'], baseURL: 'https://lab.example/v1', source: 'config' as const };
  for (const bindings of [[], [{ ...account, enabled: false }], [{ ...account, local }]]) {
    const inventory = openCodeInventory(probe, bindings);
    assert.deepEqual(inventory.models.filter(m => m.id.startsWith('opencode/')).map(m => m.id), models.map(m => m.id));
    assert.ok(!JSON.stringify(inventory).includes('premium-'));
  }
  const legacy = openCodeInventory(probe, [account]);
  assert.equal(legacy.models.length, 87);
  assert.deepEqual(legacy.accounts[0]?.models, models.map(m => m.id));
  const conflict = openCodeInventory({ ...probe, zenCatalog: parseModelCatalog([
    catalogRow('free-0', [{ ...zero, output: 1 }]),
  ]) }, []);
  assert.equal(conflict.models[0]?.openCode?.price, 'unknown');
  assert.equal(conflict.models[0]?.openCode?.anonymous, false);
});

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'oc-catalog-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const trace = join(dir, 'trace');
  const control = { mode: 'catalog-ok', calls: 0 };
  const session = async (input: SandboxSession) => {
    control.calls++;
    assert.equal(input.identity, undefined);
    if (input.catalogProbe) assert.deepEqual(Object.keys(input).sort(), ['catalogProbe', 'command', 'signal']);
    const child = spawn(command, [peer, control.mode, '', trace], { cwd: dir, env: {} });
    try {
      const result = await exchange(child, input.signal, input);
      if (!input.catalogProbe) return result;
      return { ...result,
        keylessCatalog: parseModelMetadata([catalogRow('big-pickle'), catalogRow('deepseek-v4.1-flash-free'),
          catalogRow('new-3.5', [zero], { capabilities: { tools: true, input: ['text'] } }),
          catalogRow('expensive-free', [{ ...zero, output: 1 }]), catalogRow('unpriced-free', 'free')]),
        zenCatalog: freeCatalog('zen-only'),
      };
    } finally { child.kill(); }
  };
  const adapter = createOpenCodeAdapter(dir, session, {
    async run() { assert.fail('unapproved model reached credential service'); },
  }, async () => [account]);
  const request = { agent: 'opencode', command, cliModel: model, prompt: 'offline', cwd: dir, allowWrite: false,
    timeoutMs: 5000, signal: new AbortController().signal, ownerSessionId: 'owner', runId: 'run' };
  const probe = () => adapter.probe({ command, enabled: true });
  return { adapter, control, request, probe, trace: () => readFile(trace, 'utf8') };
}

test('a third observed model is actually selected on ACP, with named-only, paid and unknown rows blocked before launch', linux, async t => {
  const { adapter, control, request, probe, trace } = await fixture(t);
  await assert.rejects(adapter.executeTurn(request), { code: 'opencode_model' });
  const status = await probe();
  assert.equal(status.available, true);
  assert.equal(status.signedIn, undefined);
  assert.doesNotMatch(JSON.stringify(status), /synthetic|\.\.\/|paid\/example/);
  assert.deepEqual(status.accounts, [{ accountId, label: 'Zen', explicitOnly: true, quotaState: 'unknown', modelsComplete: true, models: [named] }]);
  assert.deepEqual(status.models.map(m => [m.id, 'openCode' in m && m.openCode]), [
    [old, { anonymous: true, price: 'free' }], ['opencode/deepseek-v4.1-flash-free', { anonymous: true, price: 'free' }],
    ['opencode/expensive-free', { anonymous: false, price: 'paid' }], ['opencode/unpriced-free', { anonymous: false, price: 'unknown' }],
    [model, { anonymous: true, price: 'free', declared: { tools: true, imageInput: false } }], [named, { anonymous: false, price: 'free' }],
  ]);
  // A public projection is never the adapter's authority.
  Object.assign(status.models.at(-1)!, { openCode: { anonymous: true, price: 'free' } });
  for (const patch of [{ cliModel: named }, { cliModel: 'opencode/made-up' }, { cliModel: 'opencode/expensive-free' },
    { cliModel: 'opencode/unpriced-free' }, { accountId }, { command: command + '-changed' }, { cliModel: 'opencode/../evil' }])
    await assert.rejects(adapter.executeTurn({ ...request, ...patch }), { code: 'opencode_model' });
  await assert.rejects(adapter.executeTurn({ ...request, requiresStrictReadOnly: true, checkOpenCodeTurn: () => {},
    openCodeProposal: { path: 'src/a.ts', sha256: '0'.repeat(64) } }), { code: 'opencode_denied' });
  await assert.rejects(adapter.executeTurn({ ...request, requiresImage: true, checkOpenCodeTurn: () => {} }), { code: 'opencode_image_model' });
  await assert.rejects(adapter.executeTurn({ ...request, turnSkill: async () => assert.fail() }), { code: 'opencode_skill' });
  const skillTurn = await adapter.executeTurn({ ...request, runId: 'run-skill',
    turnSkill: (_target, _signal, submit) => submit('DSH-DYNAMIC-SKILL') });
  assert.equal(skillTurn.response, 'final');
  assert.equal(control.calls, 3);
  const result = await adapter.executeTurn({ ...request, runId: 'run-plain' });
  assert.equal(result.response, 'final');
  assert.equal(summarizeRunTokens(result.usage), '13 tok');
  assert.match(await trace(), /session\/set_config_option\nopencode\/new-3\.5\nsession\/prompt\n/);
  control.mode = 'catalog-removed';
  assert.equal((await probe()).available, true);
  await assert.rejects(adapter.executeTurn({ ...request, runId: 'run-plain', resumeThreadId: result.threadId }), { code: 'opencode_model' });
  assert.equal(control.calls, 5);
});

test('removed offers, ambiguous selections, mismatched echoes, drift and failed refresh never send a prompt', linux, async t => {
  const { adapter, control, request, probe, trace } = await fixture(t);
  await probe();
  for (const mode of ['catalog-removed', 'catalog-duplicate', 'catalog-ambiguous', 'catalog-mismatch', 'catalog-drift']) {
    control.mode = mode;
    await assert.rejects(adapter.executeTurn({ ...request, runId: mode }), { code: 'opencode_model' });
  }
  control.mode = 'wrong-version';
  assert.equal((await probe()).code, 'opencode_handshake');
  await assert.rejects(adapter.executeTurn(request), { code: 'opencode_model' });
  assert.doesNotMatch(await trace(), /session\/prompt/);
});

test('invalidating an inventory after selection but before submit revokes the pending prompt', linux, async t => {
  const { adapter, request, probe, trace } = await fixture(t);
  await probe();
  let revoked = false;
  await assert.rejects(adapter.executeTurn({ ...request, onEvent(event) {
    if (event.threadId) {
      revoked = true;
      void adapter.probe({ command, enabled: false });
    }
  } }), { code: 'opencode_model' });
  assert.ok(revoked);
  assert.match(await trace(), /session\/set_config_option/);
  assert.doesNotMatch(await trace(), /session\/prompt/);
});

test('plain and Team text settings pin every auxiliary model and only the fixed provider', () => {
  for (const settings of [modelSettings(model), keylessMcpConfig({ serverName: 'dsh_octopus',
    toolNames: ['team_task_list'] } as never, old)]) {
    assert.deepEqual(settings.enabled_providers, ['opencode']);
    assert.equal(settings.model, settings.small_model);
    assert.equal(settings.agents?.title.model, settings.model);
    assert.equal(settings.agents?.summary.model, settings.model);
    assert.equal(settings.agents?.compaction.model, settings.model);
    assert.doesNotMatch(JSON.stringify(settings), /apiKey/);
  }
});

test('parseModelMetadata and readModelMetadata extract valid variants and capabilities while blocking default, auto and mismatches', async () => {
  const rows = [
    catalogRow('new-3.5', [zero], {
      variants: [
        { id: 'high', settings: { reasoningEffort: 'high' } },
        { id: 'low', settings: { reasoningEffort: 'low' } },
        { id: 'default', settings: { reasoningEffort: 'default' } },
        { id: 'auto', settings: { reasoningEffort: 'auto' } },
        { id: 'disabled-one', disabled: true, settings: { reasoningEffort: 'disabled-one' } },
        { id: 'disabled-two', enabled: false, settings: { reasoningEffort: 'disabled-two' } },
        { id: 'medium', settings: { reasoningEffort: 'low' } },
        { id: 'dup', settings: { reasoningEffort: 'dup' } },
        { id: 'dup', settings: { reasoningEffort: 'dup' } },
        { id: 'sk-leak', settings: { reasoningEffort: 'sk-leak' } },
        { id: 'bad-settings', settings: 'not-object' },
      ],
      capabilities: { input: ['text', 'image'], tools: true },
    }),
    catalogRow('paid-model', [{ ...zero, input: 1 }], {
      variants: variantRows('low', 'high'),
      capabilities: { input: ['text', 'image'], tools: true },
    }),
    catalogRow('no-tools', [zero], {
      variants: variantRows('low'),
      capabilities: { input: ['text'], tools: false },
    }),
    catalogRow('image-only', [zero], {
      variants: variantRows('high'),
      capabilities: { input: ['image'], tools: true },
    }),
  ];
  const parsed = parseModelMetadata(rows);
  assert.deepEqual(parsed.get(model), {
    price: 'free',
    efforts: ['low', 'high'],
    capabilities: { imageInput: true, tools: true },
  });
  assert.deepEqual(parsed.get('opencode/paid-model')?.efforts, []);
  assert.equal(parsed.get('opencode/no-tools')?.capabilities?.tools, false);
  assert.equal(parsed.get('opencode/image-only')?.price, 'unknown');
  assert.deepEqual(parsed.get('opencode/image-only')?.efforts, []);
  for (const badEffort of ['default', 'auto', 'sk-x', 'HIGH', 'low high', '']) assert.equal(isOpenCodeEffortId(badEffort), false);
  const child = spawn(command, ['-e', 'const fs=require("node:fs");fs.writeSync(1,process.argv[1])',
    JSON.stringify({ location: { directory: '/workspace' }, data: rows })], { env: {} });
  const read = await readModelMetadata(child, AbortSignal.timeout(3000), 'zen');
  assert.deepEqual(read.get(model)?.efforts, ['low', 'high']);
});

test('openCodeInventory separates declared capabilities from vision availability and intersects drifted variant catalogs', () => {
  const base = { id: 'opencode', label: 'OpenCode', available: true, enabled: true, version: '2.5.1', probedAt: 1,
    declared: { loadSession: true, resume: true, fork: true, httpMcp: true, image: true } };
  const observed = [
    { id: model, label: 'untrusted', efforts: ['ultra'], imageInput: true, isDefault: true },
    { id: 'opencode/no-tools', label: 'untrusted', efforts: ['high'], imageInput: true, isDefault: false },
  ];
  const keylessCatalog = freeMetadataCatalog(
    { id: 'new-3.5', efforts: ['low', 'high'], capabilities: { input: ['text', 'image'], tools: true } },
    { id: 'no-tools', efforts: ['low'], capabilities: { input: ['text'], tools: false } },
  );
  const zenCatalog = freeMetadataCatalog(
    { id: 'new-3.5', efforts: ['high'], capabilities: { input: ['text', 'image'], tools: true } },
    { id: 'zen-only', efforts: ['medium', 'high'], capabilities: { input: ['text', 'image'], tools: true } },
  );
  const inv = openCodeInventory({ models: observed, keylessCatalog, zenCatalog, declared: base.declared }, [account]);
  const status = { ...base, ...inv };
  const dyn = inv.models.find(m => m.id === model)!;
  assert.deepEqual(dyn.efforts, ['high']);
  assert.equal(dyn.imageInput, false);
  assert.deepEqual(dyn.openCode.declared, { imageInput: true, tools: true });
  assert.equal(openCodeModelAvailable(status, model, undefined, 'high'), true);
  assert.equal(openCodeModelAvailable(status, model, undefined, 'low'), false);
  assert.equal(openCodeModelAvailable(status, model, undefined, 'default'), false);
  assert.equal(openCodeModelAvailable(status, model, undefined, 'ultra'), false);
  assert.equal(openCodeModelAvailable(status, named, accountId, 'medium'), true);
  assert.equal(openCodeSupportsMcp(status, model), true);
  assert.equal(openCodeSupportsMcp(status, 'opencode/no-tools'), false);
  assert.deepEqual(inv.accounts[0]?.modelEfforts, { [model]: ['high'], [named]: ['medium', 'high'] });
});

test('two-step ACP effort selection confirms both model and effort while rejecting default fallbacks, drift, and disabled tools', linux, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-effort-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const trace = join(dir, 'trace');
  const control = { mode: 'catalog-effort-ok' };
  const accountReads: string[] = [];
  const session = async (input: SandboxSession) => {
    const child = spawn(command, [peer, control.mode, '', trace], { cwd: dir, env: {} });
    try {
      const result = await exchange(child, input.signal, input);
      if (!input.catalogProbe) return result;
      return {
        ...result,
        keylessCatalog: freeMetadataCatalog(
          { id: 'big-pickle', efforts: ['low', 'high'], capabilities: { input: ['text'], tools: true } },
          { id: 'deepseek-v4.1-flash-free', efforts: ['low', 'high'], capabilities: { input: ['text'], tools: false } },
          { id: 'new-3.5', efforts: ['low', 'high'], capabilities: { input: ['text', 'image'], tools: true } },
        ),
        zenCatalog: freeMetadataCatalog(
          { id: 'new-3.5', efforts: ['low', 'high'], capabilities: { input: ['text', 'image'], tools: true } },
          { id: 'zen-only', efforts: ['high'], capabilities: { input: ['text'], tools: true } },
        ),
      };
    } finally { child.kill(); }
  };
  const adapter = createOpenCodeAdapter(dir, session, {
    async run(acc, input) {
      accountReads.push(`${acc}:${input.model}:${input.effort}`);
      const child = spawn(command, [peer, control.mode, '', trace], { cwd: dir, env: {} });
      try { return await exchange(child, input.signal, input, 'sk-synthetic-zen-key-12345678'); }
      finally { child.kill(); }
    },
  }, async () => [account]);
  const status = await adapter.probe({ command, enabled: true });
  assert.equal(status.available, true);
  assert.equal(status.models.find(m => m.id === model)?.imageInput, false);
  const req = { agent: 'opencode', command, cliModel: model, cliEffort: 'high', prompt: 'reason carefully',
    cwd: dir, allowWrite: false, timeoutMs: 5000, signal: new AbortController().signal, ownerSessionId: 'owner', runId: 'effort-run' };
  const ok = await adapter.executeTurn(req);
  assert.equal(ok.response, 'final');
  assert.equal(summarizeRunTokens(ok.usage), '13 tok');
  assert.match(await readFile(trace, 'utf8'), /session\/set_config_option\nopencode\/new-3\.5\nsession\/set_config_option\neffort:high\nsession\/prompt\n/);

  const zenTurn = await adapter.executeTurn({ ...req, cliModel: named, accountId, runId: 'zen-effort' });
  assert.equal(zenTurn.response, 'final');
  assert.deepEqual(accountReads, [`${accountId}:${named}:high`]);

  accountReads.length = 0;
  for (const badPatch of [{ cliEffort: 'default' }, { cliEffort: 'auto' }, { cliEffort: 'max' },
    { cliModel: named, accountId, cliEffort: 'low' }]) {
    await assert.rejects(adapter.executeTurn({ ...req, ...badPatch, runId: 'bad-effort' }), { code: 'opencode_model' });
  }
  assert.deepEqual(accountReads, []);
  await assert.rejects(adapter.executeTurn({ ...req, cliModel: 'opencode/deepseek-v4.1-flash-free', requiresMcpBridge: true,
    capabilityBridge: { openCode: { serverName: 'dsh_octopus', toolNames: ['team_task_list'], revoke() {},
      openSocket: async () => async () => {}, waitUntilReady: async () => {}, beginPrompt() {}, assertSucceeded() {} } } }),
    { code: 'opencode_denied' });

  for (const mode of ['catalog-effort-default', 'catalog-effort-no-model', 'catalog-effort-missing',
    'catalog-effort-unlisted', 'catalog-effort-drift', 'catalog-effort-disabled', 'catalog-effort-duplicate']) {
    control.mode = mode;
    await assert.rejects(adapter.executeTurn({ ...req, runId: mode }), { code: 'opencode_model' });
  }
  assert.equal((await readFile(trace, 'utf8')).split('session/prompt').length - 1, 2);
  assert.equal(summarizeRunTokens({ inputTokens: 1200, cachedReadTokens: 300, outputTokens: 100 }), '1.6k tok');
  assert.equal(summarizeRunTokens({ totalTokens: -5, inputTokens: -1 }), undefined);
});

test('nativeChat comes only from the exact public keyless provider and a free, selectable tool model', () => {
  const row = { ...catalogRow('new-3.5'), package: '@opencode/ai/providers/openai-compatible',
    settings: { apiKey: 'public', baseURL: 'https://opencode.ai/inference/openai/v1', extra: 'PRIVATE' },
    capabilities: { input: ['text'], tools: true, private: 'PRIVATE' } };
  const observed = [{ id: model, label: 'unsafe', efforts: [] }];
  function inventory(patch: object = {}, listed = true, zen = freeCatalog()) {
    return openCodeInventory({ models: listed ? observed : [], keylessCatalog: parseModelMetadata([{ ...row, ...patch }], 'keyless'),
      zenCatalog: zen }, [account]);
  }
  const valid = inventory();
  assert.equal(valid.models[0]?.openCode?.nativeChat, true);
  assert.deepEqual(valid.models[0]?.openCode?.declared, { imageInput: false, tools: true });
  assert.doesNotMatch(JSON.stringify(valid), /PRIVATE|settings|apiKey|package|baseURL|inference/);
  assert.equal(parseModelMetadata([row]).get(model)?.nativeChat, undefined);
  const paid = catalogRow('premium', [{ ...zero, input: 1 }]);
  assert.equal(parseModelMetadata([row, paid], 'zen').get(model)?.nativeChat, undefined);
  assert.equal(inventory({}, false, freeCatalog('new-3.5')).models[0]?.openCode?.nativeChat, undefined);
  assert.equal(inventory({}, true, parseModelCatalog([catalogRow('new-3.5', [{ ...zero, input: 1 }])]))
    .models[0]?.openCode?.nativeChat, undefined);
  for (const patch of [{ package: 'other' }, { settings: { ...row.settings, baseURL: row.settings.baseURL + '/' } },
    { settings: { ...row.settings, apiKey: 'PRIVATE' } }, { settings: null }, { capabilities: {} },
    { capabilities: { tools: 'true' } }, { capabilities: { tools: false } }]) {
    const result = inventory(patch);
    assert.equal(result.models[0]?.openCode?.nativeChat, undefined);
    assert.equal(result.models[0]?.openCode?.anonymous, true, 'ordinary read-only selection remains independent');
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|settings|apiKey|baseURL/);
  }
  for (const patch of [{ cost: 'free' }, { cost: [{ ...zero, output: 1 }] }])
    assert.equal(inventory(patch).models[0]?.openCode?.nativeChat, undefined);
  assert.throws(() => parseModelMetadata([row, catalogRow('only-output', [{ ...zero, output: 1 }])], 'zen'),
    { code: 'opencode_model' });
  assert.throws(() => parseModelMetadata([row, paid, paid], 'zen'), { code: 'opencode_model' });
});

test('unverified tools and malformed or duplicate variants cannot confer permissions', () => {
  const row = catalogRow('new-3.5');
  const base = { id: 'opencode', label: 'OpenCode', enabled: true, available: true, version: '2.5.1', probedAt: Date.now() };
  const observed = [{ id: model, label: 'ignored', efforts: ['high'] }];
  for (const capabilities of [undefined, {}, { tools: 'true' }, { tools: false }, { tools: 1 }, { tools: true, input: Array(17).fill('text') }]) {
    const result = openCodeInventory({ models: observed, keylessCatalog: parseModelMetadata([{ ...row, capabilities }], 'keyless'),
      zenCatalog: freeMetadataCatalog({ id: 'new-3.5', capabilities: { tools: true } }) }, [account]);
    assert.equal(openCodeSupportsMcp({ ...base, ...result }, model), false);
    assert.equal(openCodeSupportsMcp({ ...base, ...result }, model, accountId), false);
  }
  for (const variants of [Array(65).fill({ id: 'high' }), [{ id: 'high' }, { id: 'high', disabled: true }],
    [{ id: 'low', settings: { reasoningEffort: 'medium' } }], [{ id: 'low', enabled: 1 }],
    [{ id: 'constructor' }, { id: 'sk_secret' }, { id: 'x'.repeat(49) }]])
    assert.deepEqual(parseModelMetadata([{ ...row, variants }]).get(model)?.efforts, []);
});
