import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import type { Context } from '@deepseek-ai/cordis';
import type { ExactRouteSpec } from '../src/adapter/engines/agy/transport/sse.ts';
import type { LocalAgentStatusResponse } from '../src/core/local-agents.ts';
import { createEmbeddedAgyAdapter } from '../src/adapter/agents/agy-adapter.ts';
import { modelCatalog } from '../src/adapter/engines/agy/runtime/model-catalog.ts';
import type { AgyAcpEngine } from '../src/adapter/engines/agy/engine.ts';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import { defineTool } from '@deepseek-ai/dsh-tools';
import Commands from '@deepseek-ai/dsh-commands';
import * as router from '../src/index.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { delegatedPermission } from '../src/adapter/engines/agy/runtime/delegated-permission.ts';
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

test('empty AGY store exposes the embedded manifest and cannot start a turn', async () => {
  for (const command of [undefined, process.execPath]) {
    const engine = { active: true, accounts: { getAccountStates: () => [] }, canConfine: () => false,
      getConfig: () => ({ enabled: true }), resolveBin: () => command };
    const adapter = createEmbeddedAgyAdapter(engine as unknown as AgyAcpEngine);
    assert.equal(adapter.hasConfiguration?.(), false);
    assert.equal(adapter.manifest.multiAccount, true);
    assert.deepEqual(adapter.manifest.workspaceOperations, { readOnly: [], writable: [] });
    const status = await adapter.probe({ enabled: true });
    assert.deepEqual([status.available, status.signedIn, status.models, status.accounts], [false, false, [], []]);
    assert.match(status.error!, /no AGY account is configured/i);
    assert.equal(status.command, command);
    assert.equal(status.unavailableReason, command ? undefined : 'missing-executable');
    await assert.rejects(adapter.executeTurn({ signal: new AbortController().signal } as never), /no AGY account is configured/i);
  }
});

test('AGY catalog accepts effort suffixes only for advertised config selectors', () => {
  const catalog = modelCatalog({
    configOptions: [{ id: 'model', name: 'Model', type: 'select', currentValue: 'base', options: [{ value: 'base', name: 'Base' }] }],
    models: { currentModelId: 'other', availableModels: [
      { modelId: 'base-high', name: 'High' }, { modelId: 'other', name: 'Other' }, { modelId: 'other-low', name: 'Low' },
    ] },
  });
  assert.deepEqual([...catalog.routes.keys()], ['base', 'base-high']);
  assert.deepEqual(catalog.routes.get('base-high'), { kind: 'config', value: 'base', effort: 'high' });
  assert.deepEqual(catalog.models[0]?.efforts, ['high']);
});

// Each case owns its Cordis context and state directory. Keep the tests that
// change process.env outside this concurrent group.
describe('AGY co-install conflicts', { concurrency: 2 }, () => {
  for (const owner of ['provider', 'tool', 'command', 'delegation']) test(`existing ${owner} protects all AGY registrations and stores`, async t => {
    const h = await NativeHarness.create({ routing }, true, { mountRouter: false });
    t.after(() => h.close());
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

test('read-only delegatedPermission allows modern workspace read/search tools while blocking escapes, secrets, edits and commands', async t => {
  const h = await NativeHarness.create();
  t.after(() => h.close());
  const cwd = join(h.directory, 'child');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  const srcFile = join(cwd, 'src', 'app.ts');
  const envFile = join(cwd, '.env');
  const outside = join(h.directory, 'outside.txt');
  const escapeLink = join(cwd, 'escape.txt');
  writeFileSync(srcFile, 'export const ok = 1;\n');
  writeFileSync(envFile, 'SECRET=1\n');
  writeFileSync(outside, 'private\n');
  symlinkSync(outside, escapeLink);
  const policy = { sessionId: 'child', mode: 'read-only' as const, workspaceRoot: cwd, approval: 'never' as const, preset: 'custom' as const };
  const evaluate = (name: string, kind: 'read' | 'search' | 'edit' | 'execute', rawInput: Record<string, unknown>) =>
    delegatedPermission({
      sessionId: 'child',
      options: [
        { kind: 'allow_once', optionId: 'allow', name: 'Allow' },
        { kind: 'reject_once', optionId: 'deny', name: 'Deny' },
      ],
      toolCall: { toolCallId: 't1', name, kind, rawInput, sessionUpdate: 'tool_call' },
    }, policy, { approvalPolicy: 'auto' });

  assert.deepEqual(evaluate('read_file', 'read', { Path: srcFile, StartLine: 1, EndLine: 20 }).outcome, { outcome: 'selected', optionId: 'allow' });
  assert.deepEqual(evaluate('grep_search', 'search', { SearchPath: join(cwd, 'src'), Query: 'ok' }).outcome, { outcome: 'selected', optionId: 'allow' });
  assert.deepEqual(evaluate('list_dir', 'search', { DirectoryPath: join(cwd, 'src') }).outcome, { outcome: 'selected', optionId: 'allow' });
  assert.deepEqual(evaluate('read_file', 'read', { Path: envFile }).outcome, { outcome: 'selected', optionId: 'deny' });
  assert.deepEqual(evaluate('read_file', 'read', { Path: outside }).outcome, { outcome: 'selected', optionId: 'deny' });
  assert.deepEqual(evaluate('read_file', 'read', { Path: escapeLink }).outcome, { outcome: 'selected', optionId: 'deny' });
  assert.deepEqual(evaluate('write_file', 'edit', { TargetFile: srcFile, CodeContent: 'x' }).outcome, { outcome: 'selected', optionId: 'deny' });
  assert.deepEqual(evaluate('run_command', 'execute', { CommandLine: 'ls', Cwd: cwd }).outcome, { outcome: 'selected', optionId: 'allow' });
  assert.deepEqual(evaluate('run_command', 'execute', { CommandLine: 'git push origin main', Cwd: cwd }).outcome, { outcome: 'selected', optionId: 'deny' });
  assert.deepEqual(delegatedPermission({
    sessionId: 's1',
    options: [
      { kind: 'allow_once', optionId: 'allow', name: 'Allow' },
      { kind: 'reject_once', optionId: 'deny', name: 'Deny' },
    ],
    toolCall: { toolCallId: 't2', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'ls', Cwd: cwd }, sessionUpdate: 'tool_call' },
  }, policy, { approvalPolicy: 'file-only' }).outcome, { outcome: 'selected', optionId: 'deny' });
});

test('confined read-only AGY delegation accepts default mode, downgrades auto mode, and surfaces sanitized failure details', async t => {
  const h = await NativeHarness.create({ routing }, true, { mountRouter: false });
  t.after(() => h.close());
  const stateDir = join(h.directory, 'mode-state');
  const storage = join(stateDir, 'agy-acp');
  const homeA = join(storage, 'accounts', 'acct-a');
  mkdirSync(join(homeA, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(homeA, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ token: { refresh_token: 'offline-fixture' } }));
  writeFileSync(join(storage, 'accounts.json'), JSON.stringify({ version: 1, accounts: [
    { id: 'acct-a', label: 'A', enabled: true, createdAt: 1, updatedAt: 1 },
  ] }));
  writeFileSync(join(storage, 'config.json'), JSON.stringify({ version: 1, config: { agyBin: peer, geoFenceMode: 'off' } }));
  const cwd = h.directory;
  h.ctx.provide('sandbox', { confine: async (argv: string[]) => ({ argv, enforcement: 'full' }) });
  h.ctx.provide('sandboxPolicy', { resolve: ({ session }: { session: { id: string } }) => ({
    sessionId: session.id, workspaceRoot: cwd, mode: 'read-only',
  }) });
  h.ctx.provide('approval', { overrideOf: () => 'never' });
  h.ctx.provide('permissionPresets', { current: () => 'custom' });
  const testRouting = structuredClone(routing);
  testRouting.localAgents!.agents.agy.command = peer;
  h.routerFiber = await h.ctx.plugin(router, { routing: testRouting, stateDir, agyAcp: { agyBin: peer, geoFenceMode: 'off' } });
  const root = await h.lead();
  const origStartup = process.env.OCTOPUS_MOCK_STARTUP_MODE;
  const origRefuse = process.env.OCTOPUS_MOCK_REFUSE_SAFE_MODE;
  t.after(() => {
    if (origStartup === undefined) delete process.env.OCTOPUS_MOCK_STARTUP_MODE; else process.env.OCTOPUS_MOCK_STARTUP_MODE = origStartup;
    if (origRefuse === undefined) delete process.env.OCTOPUS_MOCK_REFUSE_SAFE_MODE; else process.env.OCTOPUS_MOCK_REFUSE_SAFE_MODE = origRefuse;
  });

  // 1. Peer starts in 'default' (ignoring --settings agentMode: plan) -> succeeds cleanly.
  process.env.OCTOPUS_MOCK_STARTUP_MODE = 'default';
  delete process.env.OCTOPUS_MOCK_REFUSE_SAFE_MODE;
  const defaultRun = await h.tool<Receipt>(root, 'local_agent_delegate', {
    agent: 'agy', model: 'claude-opus', category: 'scout', cwd,
    description: 'Default mode read-only', prompt: 'Report identity', run_in_background: false,
  });
  assert.equal(defaultRun.response, 'acct-a/claude-opus/child');

  // 2. Peer starts in unsafe 'auto' -> explicitly downgraded to 'default' via set_config_option -> succeeds.
  process.env.OCTOPUS_MOCK_STARTUP_MODE = 'auto';
  const downgradedRun = await h.tool<Receipt>(root, 'local_agent_delegate', {
    agent: 'agy', model: 'claude-opus', category: 'scout', cwd,
    description: 'Downgraded auto mode read-only', prompt: 'Report identity', run_in_background: false,
  });
  assert.equal(downgradedRun.response, 'acct-a/claude-opus/child');

  // 3. Peer refuses to leave unsafe 'auto' -> fails closed with clear sanitized diagnostic reason.
  process.env.OCTOPUS_MOCK_REFUSE_SAFE_MODE = '1';
  await assert.rejects(
    () => h.tool<Receipt>(root, 'local_agent_delegate', {
      agent: 'agy', model: 'claude-opus', category: 'scout', cwd,
      description: 'Refused unsafe mode read-only', prompt: 'Report identity', run_in_background: false,
    }),
    /Confined ACP delegation failed during session creation: ACP did not confirm a safe read-only startup mode \(auto\)/,
  );
});

test('embedded probe applies strict routes across observed and unprobed accounts', async () => {
  const ids = ['acct-a', 'acct-b', 'unprobed'];
  const engine = {
    active: true, getConfig: () => ({ enabled: true }), resolveBin: () => peer,
    accounts: { getAccountStates: () => ids.map(id => ({ id })),
      getModelRouting: () => ({ models: { shared: { accountId: 'acct-b', fallback: 'strict' } } }) },
    pool: {
      getStatus: () => ({ models: ['shared', 'exclusive'].map(value => ({ value, name: value, efforts: [] })) }),
      getAccountHealthSnapshots: () => ids.map(id => ({ id, label: id, authStatus: 'logged_in', enabled: true, families: {} })),
      refreshAccountQuota: async () => {}, refreshModels: async () => {},
      getAccountCatalogSnapshot: (id: string) => id === 'unprobed' ? undefined : {
        models: id === 'acct-b' ? ['shared', 'exclusive'] : ['shared'], complete: true, unsupportedModels: [],
        modelEfforts: id === 'acct-b' ? { exclusive: ['high'] } : {},
      },
    },
  };
  const status = await createEmbeddedAgyAdapter(engine as unknown as AgyAcpEngine).probe({ enabled: true });
  const [a, b, unknown] = status.accounts!;
  assert.deepEqual(a?.models, []);
  assert.equal(a?.modelsComplete, true);
  assert.deepEqual(a?.unsupportedModels, ['shared']);
  assert.deepEqual(b?.models, ['shared', 'exclusive']);
  assert.deepEqual(b?.modelEfforts, { exclusive: ['high'] });
  assert.deepEqual(unknown?.unsupportedModels, ['shared']);
  assert.ok(unknown && !('models' in unknown) && !('modelsComplete' in unknown) && !('modelEfforts' in unknown));
});

test('embedded discovery starts eligible quota reads together, then refreshes models despite an account failure', async () => {
  const signal = new AbortController().signal;
  const slow = Promise.withResolvers<void>();
  const events: string[] = [];
  const quotaOptions: Array<{ maxAgeMs: number; signal: AbortSignal }> = [];
  const accounts = ['slow', 'failed', 'disabled', 'signed-out'].map(id => ({
    id, enabled: id !== 'disabled', authStatus: id === 'signed-out' ? 'not_logged_in' : 'logged_in', families: {},
  }));
  const engine = {
    active: true, getConfig: () => ({ enabled: true }), resolveBin: () => peer,
    accounts: { getAccountStates: () => accounts },
    pool: {
      getStatus: () => ({ models: [] }), getAccountHealthSnapshots: () => accounts, getAccountCatalogSnapshot: () => undefined,
      refreshAccountQuota: async (id: string, opts: { maxAgeMs: number; signal: AbortSignal }) => {
        events.push(id);
        quotaOptions.push(opts);
        if (id === 'failed') throw new Error('quota unavailable');
        await slow.promise;
      },
      refreshModels: async () => { events.push('models'); },
    },
  };
  const adapter = createEmbeddedAgyAdapter(engine as unknown as AgyAcpEngine);
  const probing = adapter.probe({ enabled: true }, { signal });
  assert.deepEqual(events, ['slow', 'failed']);
  for (const opts of quotaOptions) {
    assert.equal(opts.maxAgeMs, 60_000);
    assert.equal(opts.signal, signal);
  }
  slow.resolve();
  await probing;
  assert.deepEqual(events, ['slow', 'failed', 'models']);

  events.length = 0;
  const cancelled = new AbortController();
  const cancelling = adapter.probe({ enabled: true }, { signal: cancelled.signal });
  cancelled.abort();
  await assert.rejects(cancelling, { name: 'AbortError' });
  assert.ok(!events.includes('models'));
  events.length = 0;
  await assert.rejects(adapter.probe({ enabled: true }, { signal: cancelled.signal }), { name: 'AbortError' });
  assert.deepEqual(events, []);
});
