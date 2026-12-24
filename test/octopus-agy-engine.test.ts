import assert from 'node:assert/strict';
import { ChildProcess, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import type { Context } from '@deepseek-ai/cordis';
import type { ExactRouteSpec } from '../src/adapter/engines/agy/transport/sse.ts';
import type { LocalAgentStatusResponse } from '../src/core/local-agents.ts';
import { createEmbeddedAgyAdapter } from '../src/adapter/agents/agy-adapter.ts';
import { modelCatalog } from '../src/adapter/engines/agy/runtime/model-catalog.ts';
import { hostPermissions, type PermissionHost } from '../src/adapter/engines/agy/runtime/host-permissions.ts';
import { AcpSessionPool } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import { createAgentConfinement } from '../src/adapter/sandbox/confinement.ts';
import type { FilePolicy } from '../src/adapter/engines/agy/runtime/permission-manager.ts';
import type { AgyAcpEngine } from '../src/adapter/engines/agy/engine.ts';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test, type TestContext } from 'node:test';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { defineTool } from '@deepseek-ai/dsh-tools';
import Commands from '@deepseek-ai/dsh-commands';
import * as router from '../src/index.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { decideDelegatedPermission } from '../src/adapter/acp/delegated-policy.ts';
import { AcpClient, AcpRpcError } from '../src/adapter/acp/client.ts';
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
  for (const owner of ['provider', 'octopus_agy_tool', 'agy_acp_tool', 'command', 'delegation']) test(`existing ${owner} protects all AGY registrations and stores`, async t => {
    const h = await NativeHarness.create({ routing }, { mountRouter: false });
    t.after(() => h.close());
    h.fibers.push(await h.ctx.plugin(Commands));
    if (owner === 'provider') h.ctx.llm.registerAdapter([provider], new OfflineAdapter());
    if (owner.endsWith('_tool')) h.ctx.tools.register(defineTool({ name: owner, description: 'Existing owner',
      parameters: {}, execute: async () => 'owner', output: { schema: {type: 'string'}, render: () => [] } }));
    if (owner === 'command') h.ctx.commands.register({ name: 'agy-acp', description: 'Existing owner',
      handler: async () => ({kind: 'success', text: 'owner'}) });
    if (owner === 'delegation') h.ctx.provide('agyAcpDelegation', { version: 1, runReadOnly: () => assert.fail() });
    const routes: string[] = [];
    h.ctx.provide('webServer', { register: (route: ExactRouteSpec) => { routes.push(route.path); } });
    const originalTool = h.ctx.tools.get('agy_acp_tool');
    const currentTool = h.ctx.tools.get('octopus_agy_tool');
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
    assert.equal(h.ctx.tools.get('octopus_agy_tool', root), currentTool);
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

test('embedded AGY registers and exempts only its own mirror from host approval', async t => {
  const h = await NativeHarness.create({ routing }, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  const reviewed: string[] = [];
  ctx.on('tools/pre-execute', async exec => {
    reviewed.push(exec.name);
    return { kind: 'deny' as const, reason: 'host review' };
  });
  await h.reloadRouter();
  const owner = await h.lead();
  const current = 'octopus_agy_tool', legacy = 'agy_acp_tool';
  assert.ok(ctx.tools.get(current, owner));
  assert.equal(ctx.tools.get(legacy, owner), undefined);
  const execute = (name: string) => ctx.tools.execute({ agent: owner, signal: h.signals.signal,
    toolStep: ToolStep.capture(ctx.tools, owner), calls: [{ type: 'tool-call', id: ToolCallId('octopus:agy:1234abcd-abc:0'),
      name, arguments: JSON.stringify({ run: '1234abcd-abc', step: 0 }) }] });
  await execute(current);
  assert.deepEqual(reviewed, []);
  ctx.tools.register(defineTool({ name: legacy, description: 'Standalone plugin', parameters: {},
    execute: async () => assert.fail(), output: { schema: { type: 'string' }, render: () => [] } }));
  await execute(legacy);
  assert.deepEqual(reviewed, [legacy]);
  await h.drive(owner, 'ordinary request');
  assert.ok(!h.requests(owner)[0]!.tools?.some(tool => [current, legacy, 'agy_read_history'].includes(tool.name)));
});

test('read-only decideDelegatedPermission permits workspace inspection, rejects out-of-scope reads and honors file-only approval', async t => {
  const h = await NativeHarness.create();
  t.after(() => h.close());
  assert.ok(existsSync(resolveDefaultBridgeScriptPath()));
  const cwd = join(h.directory, 'child');
  mkdirSync(join(cwd, 'src'), { recursive: true });
  const srcFile = join(cwd, 'src', 'app.ts');
  const envFile = join(cwd, '.env');
  const outside = join(h.directory, 'outside.txt');
  const outsideEnv = join(h.directory, '.env');
  const sshKey = join(h.directory, '.ssh', 'id_ed25519');
  const escapeLink = join(cwd, 'escape.txt');
  mkdirSync(join(h.directory, '.ssh'), { recursive: true });
  writeFileSync(srcFile, 'export const ok = 1;\n');
  writeFileSync(envFile, 'SECRET=1\n');
  writeFileSync(outside, 'reference-source\n');
  writeFileSync(outsideEnv, 'OUTSIDE_SECRET=1\n');
  writeFileSync(sshKey, 'SSH_KEY\n');
  symlinkSync(sshKey, escapeLink);
  const evaluate = (name: string, kind: 'read' | 'search' | 'edit' | 'execute', rawInput: Record<string, unknown>, approvalPolicy: 'auto' | 'file-only' = 'auto') =>
    decideDelegatedPermission({
      sessionId: 'child',
      options: [
        { kind: 'allow_once', optionId: 'allow', name: 'Allow' },
        { kind: 'reject_once', optionId: 'deny', name: 'Deny' },
      ],
      toolCall: { toolCallId: 't1', name, kind, rawInput, sessionUpdate: 'tool_call' },
    }, { mode: 'read-only', workspaceRoot: cwd, approvalPolicy }).result;

  assert.deepEqual(evaluate('read_file', 'read', { Path: srcFile, StartLine: 1, EndLine: 20 }).outcome, { outcome: 'selected', optionId: 'allow' });
  assert.deepEqual(evaluate('grep_search', 'search', { SearchPath: join(cwd, 'src'), Query: 'ok' }).outcome, { outcome: 'selected', optionId: 'allow' });
  assert.deepEqual(evaluate('list_dir', 'search', { DirectoryPath: join(cwd, 'src') }).outcome, { outcome: 'selected', optionId: 'allow' });
  assert.deepEqual(evaluate('read_file', 'read', { Path: envFile }).outcome, { outcome: 'selected', optionId: 'allow' });
  assert.deepEqual(evaluate('read_file', 'read', { Path: outside }).outcome, { outcome: 'selected', optionId: 'allow' });
  assert.deepEqual(evaluate('read_file', 'read', { Path: outsideEnv }).outcome, { outcome: 'selected', optionId: 'deny' });
  assert.deepEqual(evaluate('read_file', 'read', { Path: sshKey }).outcome, { outcome: 'selected', optionId: 'deny' });
  assert.deepEqual(evaluate('read_file', 'read', { Path: escapeLink }).outcome, { outcome: 'selected', optionId: 'deny' });
  assert.deepEqual(evaluate('write_file', 'edit', { TargetFile: srcFile, CodeContent: 'x' }).outcome, { outcome: 'selected', optionId: 'deny' });
  assert.deepEqual(evaluate('run_command', 'execute', { CommandLine: 'ls', Cwd: cwd }).outcome, { outcome: 'selected', optionId: 'allow' });
  assert.deepEqual(evaluate('run_command', 'execute', { CommandLine: 'ls', Cwd: cwd }, 'file-only').outcome, { outcome: 'selected', optionId: 'deny' });
  assert.deepEqual(evaluate('run_command', 'execute', { CommandLine: 'git push origin main', Cwd: cwd }).outcome, { outcome: 'selected', optionId: 'deny' });
});

test('host permissions omit read-only writable roots without mutating the source policy', async () => {
  const policies: FilePolicy[] = [];
  const host = hostPermissions({ sandbox: {
    async confine(argv: readonly string[], policy: FilePolicy) {
      policies.push(policy);
      return { argv: [...argv], enforcement: 'full' };
    },
  } } as PermissionHost);
  const file = { sessionId: 's', workspaceRoot: '/work', additionalWritableRoots: ['/extra'] };
  const readOnly = Object.freeze({ ...file, mode: 'read-only' as const });
  await host.prepareArgv([peer], readOnly);
  await host.prepareArgv([peer], { ...file, mode: 'workspace-write' });
  await host.prepareArgv([peer], { ...file, mode: 'danger-full-access' });
  assert.deepEqual(policies, [
    { sessionId: 's', workspaceRoot: '/work', mode: 'read-only' },
    { ...file, mode: 'workspace-write' },
  ]);
});

async function readOnlyHarness(t: TestContext, storeEnv?: (home: string) => Record<string, string>) {
  const h = await NativeHarness.create({ routing }, { mountRouter: false });
  t.after(() => h.close());
  // Keep managed state outside the delegated workspace and visible under a private /tmp.
  const stateDir = mkdtempSync(join(process.cwd(), '.agy-read-only-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const storage = join(stateDir, 'agy-acp');
  const homeA = join(storage, 'accounts', 'acct-a');
  mkdirSync(join(homeA, '.gemini', 'antigravity-cli'), { recursive: true, mode: 0o700 });
  writeFileSync(join(homeA, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), JSON.stringify({ token: { refresh_token: 'offline-fixture' } }), { mode: 0o600 });
  const cwd = h.directory;
  const useRealBwrap = process.platform === 'linux' &&
    spawnSync('/usr/bin/bwrap', ['--ro-bind', '/', '/', '--', '/usr/bin/true'], { stdio: 'ignore' }).status === 0;
  let bwrapBin = '/usr/bin/bwrap';
  if (process.platform === 'linux' && !useRealBwrap) {
    // The offline launcher must never see real host account stores.
    const original = process.env;
    process.env = { ...original, HOME: stateDir, DSH_HOME: join(stateDir, '.dsh') };
    t.after(() => { process.env = original; });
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
  const prepared: { argv: string[]; policy: FilePolicy }[] = [];
  const sandbox = { confine: async (argv: string[], policy: FilePolicy) => {
    prepared.push({ argv, policy });
    return {
      argv: process.platform === 'linux' && argv.includes('--settings')
        ? [bwrapBin, '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp',
            ...(policy.mode === 'workspace-write' ? [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])]
              .flatMap(path => ['--bind', path, path]) : []), '--', ...argv]
        : argv,
      enforcement: 'full',
    };
  } };
  h.ctx.provide('sandbox', sandbox);
  h.ctx.provide('sandboxPolicy', { resolve: ({ session }: { session: { id: string } }) => ({
    sessionId: session.id, workspaceRoot: cwd, mode: 'read-only', additionalWritableRoots: ['/configured'],
  }) });
  h.ctx.provide('approval', { overrideOf: () => 'never' });
  h.ctx.provide('permissionPresets', { current: () => 'custom' });
  const testRouting = structuredClone(routing);
  testRouting.localAgents!.agents.agy.command = peer;
  let runtime!: router.TeamRouter;
  h.routerFiber = await h.ctx.plugin({ ...router, apply: async (ctx: Context, cfg: router.Config) => {
    runtime = new router.TeamRouter(ctx, cfg);
    await runtime.start();
  } }, { routing: testRouting, stateDir, agyAcp: {
    accounts: [{ id: 'acct-a', homeDir: homeA, env: { SSH_CONNECTION: 'fixture', ...storeEnv?.(homeA) } }],
    credentialSlotDir: join(stateDir, 'slots'), agyBin: peer, geoFenceMode: 'off',
  } });
  const root = await h.lead();
  return { h, cwd, root, homeA, storage, bwrapBin, prepared, sandbox, stateDir, engine: runtime.agyEngine };
}

test('injected and fallback AGY confinement enforce the same delegated launch policies', async t => {
  const { cwd, homeA, engine, prepared, sandbox, stateDir } = await readOnlyHarness(t);
  assert.ok(engine.active && engine.canConfine());
  const confinement = createAgentConfinement({ hostSandbox: sandbox, stateDir });
  const prepare = t.mock.method(confinement, 'prepare');
  const additionalReadRoots = [join(stateDir, 'docs')];
  mkdirSync(additionalReadRoots[0]!);
  for (const injected of [true, false]) {
    const prepareArgv = t.mock.fn(async (argv: string[], policy: FilePolicy) => (await sandbox.confine(argv, policy)).argv);
    const pool = new AcpSessionPool({
      stateDir, accountProvider: engine.accounts, getConfig: engine.getConfig, resolveBin: engine.resolveBin,
      readPolicy: () => assert.fail('unexpected policy lookup'), prepareArgv,
      ...(injected && { confinement }),
    });
    t.after(() => pool.dispose());
    for (const mode of ['read-only', 'workspace-write'] as const) {
      const authority = () => ({ sessionId: 'child', workspaceRoot: cwd, mode, approval: 'never' as const,
        preset: 'custom', ...(mode === 'read-only' && { additionalWritableRoots: ['/configured'] }) });
      prepared.length = 0;
      const result = await pool.runDelegatedPrompt('acct-a', 'claude-opus', 'Report identity', authority, authority,
        new AbortController().signal, { additionalReadRoots });
      assert.equal(result.text, 'acct-a/claude-opus/child');
      const calls = prepared.filter(c => c.policy.sessionId === 'child');
      assert.equal(calls.length, 2);
      assert.equal(calls[0]!.argv[1], '--version');
      assert.equal(calls[0]!.policy.mode, 'read-only');
      assert.ok(!('additionalWritableRoots' in calls[0]!.policy));
      const launch = calls[1]!;
      assert.equal(launch.argv[1], '--settings');
      assert.equal(launch.policy.mode, mode);
      if (mode === 'read-only') assert.ok(!('additionalWritableRoots' in launch.policy));
      else assert.equal(launch.policy.additionalWritableRoots?.length, 9);
      assert.equal(prepareArgv.mock.callCount(), injected ? 1 : 2);
      assert.equal(prepare.mock.callCount(), injected ? 1 : 0);
      if (injected) {
        const [command, spec, signal] = prepare.mock.calls[0]!.arguments;
        assert.deepEqual(command, launch.argv);
        assert.ok(signal instanceof AbortSignal);
        assert.equal(spec.mode, mode);
        assert.equal(spec.activeAccountHome, homeA);
        assert.equal(spec.engineWritableRoots?.length, 9);
        assert.deepEqual(spec.additionalReadRoots, additionalReadRoots);
        assert.equal(spec.gitWritePolicy, 'safe-commit');
      }
      prepare.mock.resetCalls();
      prepareArgv.mock.resetCalls();
    }
    if (!injected && process.platform === 'linux') {
      const authority = () => ({ sessionId: 'child', workspaceRoot: cwd, mode: 'workspace-write' as const,
        approval: 'never' as const, preset: 'custom' });
      for (const [wrapper, error] of [['landlock', /requires Linux bwrap/], ['bwrap', /private \/tmp/]] as const) {
        prepareArgv.mock.mockImplementation(async argv => argv.includes('--settings') ? [wrapper, '--', ...argv] : argv);
        await assert.rejects(pool.runDelegatedPrompt('acct-a', 'claude-opus', 'Report identity', authority, authority,
          new AbortController().signal), error);
      }
    }
  }
});

test('confined read-only AGY delegation accepts default mode, downgrades auto mode, and surfaces sanitized failure details', async t => {
  const { h, cwd, root } = await readOnlyHarness(t);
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

async function checkReadOnlyMounts(t: TestContext, customStores: boolean) {
  const { h, cwd, root, homeA, storage, bwrapBin, prepared } = await readOnlyHarness(t, customStores ? home => ({
    ANTIGRAVITY_APP_DATA_DIR: join(home, '.gemini', 'antigravity-cli', 'cache'),
    GEMINI_HOME: join(home, '.gemini', 'config'),
  }) : undefined);
  const accounts = join(storage, 'accounts');
  const sibling = join(accounts, 'acct-b');
  mkdirSync(sibling);
  writeFileSync(join(cwd, 'tracked'), 'read only');
  const spawn = t.mock.method(ChildProcess.prototype, 'spawn');
  await h.tool<Receipt>(root, 'local_agent_delegate', {
    agent: 'agy', model: 'claude-opus', category: 'scout', cwd,
    description: 'Inspect read-only mounts', prompt: 'Report identity', run_in_background: false,
  });
  const launch = prepared.find(call => call.argv.includes('--settings'));
  assert.ok(launch);
  const turn = prepared.filter(call => call.policy.sessionId === launch.policy.sessionId);
  assert.ok(turn.some(call => call.argv.includes('--version')));
  for (const { argv, policy } of turn) {
    assert.equal(policy.mode, 'read-only');
    assert.ok(!('additionalWritableRoots' in policy), `Unexpected writable roots for ${argv[1]}`);
  }
  const argv = spawn.mock.calls
    .map(c => {
      const args = c.arguments[0].args as string[];
      return args[0] === '/bin/sh' && args[1] === '-c' && args[3] === 'acp-launch' ? args.slice(4) : args;
    })
    .find(args => args[0] === bwrapBin && args.includes('--settings'));
  assert.ok(argv);
  const mounts = argv.slice(1, argv.indexOf('--'));
  assert.deepEqual(mounts.slice(0, 3), ['--ro-bind', '/', '/']);
  if (cwd.startsWith('/tmp/')) {
    const index = mounts.indexOf(cwd);
    assert.deepEqual(mounts.slice(index - 1, index + 2), ['--ro-bind', cwd, cwd]);
  }
  const cli = join(homeA, '.gemini', 'antigravity-cli');
  const roots = ['brain', 'conversations', 'daemon', 'log', 'cache', 'mcp', 'implicit', 'annotations']
    .filter(name => !customStores || name !== 'cache').map(name => join(cli, name));
  if (!customStores) roots.push(join(homeA, '.gemini', 'config'));
  const writable = mounts.flatMap((flag, i) => flag === '--bind' ? [mounts.slice(i + 1, i + 3)] : []);
  assert.ok(writable.every(([src, dest]) => src === dest && roots.includes(src!)));
  assert.deepEqual(new Set(writable.map(pair => pair[0])), new Set(roots));
  assert.ok(!mounts.includes(sibling));
  // When the checkout itself is under /tmp, private tmpfs already hides the container.
  if (!accounts.startsWith('/tmp/')) {
    const start = mounts.indexOf(accounts) - 1;
    const scoped = ['--tmpfs', accounts, '--ro-bind', homeA, homeA,
      ...roots.flatMap(root => ['--bind', root, root]), '--remount-ro', accounts];
    assert.deepEqual(mounts.slice(start, start + scoped.length), scoped);
  } else {
    assert.deepEqual(mounts.slice(mounts.indexOf(homeA) - 1, mounts.indexOf(homeA) + 2), ['--ro-bind', homeA, homeA]);
  }
}

test('Linux read-only delegation drops inherited writable roots and binds only managed AGY state writable',
  { skip: process.platform !== 'linux' }, t => checkReadOnlyMounts(t, false));
test('Linux read-only delegation never binds custom credential stores writable',
  { skip: process.platform !== 'linux' }, t => checkReadOnlyMounts(t, true));

test('AGY replaces only missing native sessions with an authorized history prompt', async t => {
  const { engine, root, cwd, homeA } = await readOnlyHarness(t);
  assert.ok(engine.active && engine.delegation);
  const adapter = createEmbeddedAgyAdapter(engine);
  await adapter.probe({ enabled: true });
  const initial = {
    agent: 'agy' as const, parentAgent: root, accountId: 'acct-a', command: peer, cliModel: 'claude-opus',
    cwd, allowWrite: false, timeoutMs: 10000, signal: new AbortController().signal,
    systemInstructions: 'System rules', prompt: 'Current task',
  };
  const first = await adapter.executeTurn(initial);
  assert.equal(first.continuationMode, 'new_thread');
  assert.ok(first.threadId);
  const trajectory = join(homeA, '.gemini', 'antigravity-cli', 'conversations', first.threadId);
  assert.equal(readFileSync(trajectory, 'utf8'), cwd);
  const request = { ...initial, resumeThreadId: first.threadId };
  const withHistory = { ...request, fallbackHistoryContext: 'Prior report' };
  const run = t.mock.method(engine.delegation, 'runReadOnly');
  const create = t.mock.method(AcpClient.prototype, 'sessionNew');
  const send = t.mock.method(AcpClient.prototype, 'sessionPrompt');
  const executions: number[] = [];
  const native = await adapter.executeTurn({ ...withHistory, onAgyPhase(phase) {
    if (phase === 'execution') executions.push(send.mock.callCount());
  } });
  assert.deepEqual(executions, [0]);
  assert.equal(native.threadId, first.threadId);
  assert.equal(native.continuationMode, 'resumed_thread');
  assert.equal(native.resumedVia, 'load');
  assert.equal(send.mock.calls[0]!.arguments[0].prompt[0].text, 'System rules\n\nCurrent task');
  assert.equal(create.mock.callCount(), 0);

  rmSync(trajectory);
  const load = t.mock.method(AcpClient.prototype, 'sessionLoad');
  const restarted = await adapter.executeTurn(withHistory);
  assert.equal(load.mock.callCount(), 1);
  assert.equal(create.mock.callCount(), 1);
  const receipt = await run.mock.calls[1]!.result;
  assert.equal(receipt.restartedWithHistory, true);
  assert.ok(!('resumedVia' in receipt));
  assert.equal(restarted.continuationMode, 'restarted_with_history');
  assert.ok(!('resumedVia' in restarted));
  assert.notEqual(restarted.threadId, request.resumeThreadId);
  assert.equal(send.mock.calls[1]!.arguments[0].sessionId, restarted.threadId);
  assert.equal(send.mock.calls[1]!.arguments[0].prompt[0].text, 'System rules\n\nPrior report\n\nCurrent task');

  await assert.rejects(adapter.executeTurn({ ...withHistory, requireOriginalThread: true }), /-32002.*Session not found/);
  await assert.rejects(adapter.executeTurn(request), /-32002.*Session not found/);
  load.mock.mockImplementation(async () => { throw new AcpRpcError(-32603, 'EROFS: read-only file system'); });
  await assert.rejects(adapter.executeTurn(withHistory), /-32603.*EROFS/);
  load.mock.mockImplementation(async () => { throw new AcpRpcError(-32002, 'Authentication required'); });
  await assert.rejects(adapter.executeTurn(withHistory), /-32002.*Authentication required/);
  assert.equal(create.mock.callCount(), 1);
  assert.equal(send.mock.callCount(), 2);

  load.mock.mockImplementation(async () => { throw new AcpRpcError(-32601, 'Method not found'); });
  assert.equal((await adapter.executeTurn(withHistory)).continuationMode, 'restarted_with_history');
  assert.equal(create.mock.callCount(), 2);
});

test('AGY gates only the first prompt after replacing an expired session', async t => {
  const { engine, root, cwd } = await readOnlyHarness(t);
  const adapter = createEmbeddedAgyAdapter(engine);
  await adapter.probe({ enabled: true });
  const create = t.mock.method(AcpClient.prototype, 'sessionNew');
  const send = t.mock.method(AcpClient.prototype, 'sessionPrompt');
  const phases: string[] = [];
  const request = {
    agent: 'agy' as const, parentAgent: root, accountId: 'acct-a', command: peer, cliModel: 'claude-opus',
    cwd, allowWrite: false, timeoutMs: 10000, signal: new AbortController().signal,
    resumeThreadId: 'acct-a-expired', fallbackHistoryContext: 'Prior report', prompt: 'Latest request: receipt-case recover',
    onAgyPhase(phase: string) {
      if (phase === 'ready' || phase === 'execution') phases.push(phase);
      if (phase === 'execution') assert.equal(send.mock.callCount(), 0);
    },
  };

  // The discovery peer advertises gpt-stale, but the confined account does not.
  await assert.rejects(adapter.executeTurn({ ...request, cliModel: 'gpt-stale' }), /account-specific model selection.*gpt-stale/);
  assert.equal(create.mock.callCount(), 1);
  assert.deepEqual(phases, ['ready']);
  assert.equal(send.mock.callCount(), 0);

  await assert.rejects(adapter.executeTurn({ ...request, onAgyPhase(phase) {
    if (phase === 'execution') throw new Error('Could not persist acceptance');
  } }), /Could not persist acceptance/);
  assert.equal(send.mock.callCount(), 0);

  phases.length = 0;
  const result = await adapter.executeTurn(request);
  assert.equal(result.continuationMode, 'restarted_with_history');
  assert.deepEqual(phases, ['ready', 'execution']);
  assert.equal(send.mock.callCount(), 2);
  const [first, recovery] = send.mock.calls.map(call => call.arguments[0].prompt);
  assert.deepEqual(first, [{ type: 'text', text: `Prior report\n\n${request.prompt}` }]);
  assert.ok(recovery?.[0]?.type === 'text');
  assert.match(recovery[0].text, /^\[System notice\]/);
  assert.ok(recovery.every(block => block.type !== 'text' || !block.text.includes(request.prompt)));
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
        ...(id === 'acct-b' && { advertisedEfforts: { shared: ['low'] } }),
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
  assert.deepEqual(b?.advertisedEfforts, { shared: ['low'] });
  assert.deepEqual(unknown?.unsupportedModels, ['shared']);
  assert.ok(unknown && !('models' in unknown) && !('modelsComplete' in unknown) && !('modelEfforts' in unknown));
});

test('embedded discovery starts eligible quota reads together, then refreshes models despite an account failure', async () => {
  const signal = new AbortController().signal;
  const slow = Promise.withResolvers<void>();
  const events: string[] = [];
  const quotaOptions: Array<{ maxAgeMs: number; signal: AbortSignal }> = [];
  const accounts = ['slow', 'failed', 'disabled', 'signed-out', 'tos', 'verify', 'geo', 'blocked'].map(id => ({
    id, enabled: id !== 'disabled', authStatus: id === 'signed-out' ? 'not_logged_in' : 'logged_in', families: {},
    tosBlocked: id === 'tos', verificationRequired: id === 'verify',
    ...(id === 'geo' && { egress: { status: 'unsupported', expiresAt: Date.now() + 60_000 } }),
  }));
  const engine = {
    active: true, getConfig: () => ({ enabled: true }), resolveBin: () => peer,
    accounts: { getAccountStates: () => accounts, isAccountEligible: (id: string) => id !== 'blocked' },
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
  const status = await probing;
  assert.deepEqual(status.accounts?.filter(a => a.signedIn).map(a => a.accountId), ['slow', 'failed']);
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

test('main and delegated AGY prompts distinguish quoted warnings from fresh quota steps without replay', async t => {
  const { h, root, engine, cwd } = await readOnlyHarness(t);
  assert.ok(engine.active);
  const prompts = t.mock.method(AcpClient.prototype, 'sessionPrompt');
  const chat = (text: string) => Array.fromAsync(h.ctx.llm.stream({ provider, model: 'gemini-pro', sessionId: root.id,
    messages: [{ role: 'user', content: [{ type: 'text', text }] }] }));
  const authority = () => ({ sessionId: 'worker', workspaceRoot: cwd, mode: 'read-only' as const,
    approval: 'never' as const, preset: 'custom' });
  const delegate = (text: string) => engine.pool.runDelegatedPrompt('acct-a', 'claude-opus', text,
    authority, authority, new AbortController().signal);
  assert.match((await delegate('fixture-warning-quote')).text, /AI credits/);
  const quoted = await chat('fixture-warning-quote');
  assert.match(JSON.stringify(quoted), /AI credits/);
  assert.ok(quoted.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'stop'));
  const failed = await chat('fixture-warning-credits');
  assert.ok(failed.some(chunk => chunk.type === 'finish' && chunk.reason.kind === 'error' &&
    chunk.reason.failure?.code === 'QUOTA_EXHAUSTED'), JSON.stringify(failed));
  const before = Date.now();
  await assert.rejects(delegate('fixture-warning-limit'), { source: 'upstream', message: /QUOTA_EXHAUSTED/ });
  const health = engine.pool.getAccountHealthSnapshots()[0]!;
  assert.ok(health.families['gemini-pro']?.cooldownUntil);
  assert.ok(health.families.claude!.cooldownUntil! >= before + 3 * 3600_000);
  assert.equal(prompts.mock.callCount(), 4);
});

test('NativeAutoReviewer binds official AuxiliaryModel auto-review slot without conflict and dispatches via prepareCall(config, signal, configure)', async t => {
  const { AuxiliaryModel } = await import('@deepseek-ai/dsh-auxiliary-model');
  const { createNativeAutoReviewer, AUTO_REVIEW_AUXILIARY_SLOT_DESCRIPTOR } = await import('../src/adapter/engines/agy/runtime/native-auto-review.ts');
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  h.fibers.push(await h.ctx.plugin(AuxiliaryModel).await());
  // Binding the same official descriptor twice (e.g. alongside @deepseek-ai/dsh-experimental-auto-review) must not conflict.
  const hostSlot = AuxiliaryModel.bindSlot(h.ctx, AUTO_REVIEW_AUXILIARY_SLOT_DESCRIPTOR, 'builtin');
  const octoSlot = AuxiliaryModel.bindSlot(h.ctx, AUTO_REVIEW_AUXILIARY_SLOT_DESCRIPTOR, 'builtin');
  assert.ok(hostSlot && octoSlot);

  const preparedCalls: Array<{ config: unknown; isSignal: boolean; hasConfigure: boolean }> = [];
  const review = createNativeAutoReviewer({
    slot: octoSlot,
    prepareCall: async (config, signal, configure) => {
      preparedCalls.push({ config, isSignal: signal instanceof AbortSignal, hasConfigure: typeof configure === 'function' });
      return {
        config,
        stream: async function* () {
          yield { type: 'text-delta', text: '{"risk":"low","decision":"allow"}' };
          yield { type: 'finish', reason: { kind: 'stop' } };
        },
      } as never;
    },
  });
  const policy = { sessionId: 's1', workspaceRoot: h.directory, mode: 'workspace-write' as const, approval: 'ask' as const, preset: 'auto' as const };
  const agent = { session: { id: 's1', requestHeader: () => ({ config: { provider: 'offline', model: 'fast' } }) } };
  const decision = await review(
    agent,
    { sessionId: 'acp-1', toolCall: { toolCallId: 'c1', title: 'read', kind: 'read', rawInput: { Path: join(h.directory, 'a.txt') } }, options: [] } as never,
    policy,
    new AbortController().signal,
  );
  assert.equal(decision.decision, 'allow');
  assert.equal(decision.risk, 'low');
  assert.equal(preparedCalls.length, 1);
  assert.equal(preparedCalls[0]!.isSignal, true);
  assert.equal(preparedCalls[0]!.hasConfigure, true);
  assert.equal((preparedCalls[0]!.config as { provider?: string; model?: string; temperature?: number }).provider, 'offline');
  assert.equal((preparedCalls[0]!.config as { model?: string }).model, 'fast');
  assert.equal((preparedCalls[0]!.config as { temperature?: number }).temperature, 0);
});

test('AcpAdapter preserves genuine upstream traceId on finish/failure, omits fabricated traceId, and does not silently switch auxiliary models', async () => {
  const { AcpAdapter } = await import('../src/adapter/engines/agy/provider/adapter.ts');
  const { AcpRunStore } = await import('../src/adapter/engines/agy/provider/run-store.ts');
  const { resolveConfig } = await import('../src/core/agy-config.ts');
  const { resolveEffectiveMcpToolPolicy } = await import('../src/core/agy-mcp-tool-policy.ts');

  const auxModels: string[] = [];
  const fakePool = {
    getStatus: () => ({ models: [{ value: 'gemini-pro', name: 'Gemini Pro', efforts: ['high'] }] }),
    runAuxiliaryPrompt: async (opts: { model: string; onUpdate?: (u: unknown) => void }) => {
      auxModels.push(opts.model);
      opts.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'aux ok' } });
      return { stopReason: 'end_turn', traceId: 'trace-aux-1' };
    },
  };
  const runs = new AcpRunStore();
  const adapter = new AcpAdapter({
    getConfig: () => resolveConfig({ enabled: true }),
    getMcpPolicy: () => resolveEffectiveMcpToolPolicy(),
    prepareMcpDeclarations: () => {},
    pool: fakePool as never,
    runs,
  });

  // streamAuxiliary honors the exact requested model and forwards upstream traceId.
  const auxChunks = await Array.fromAsync(adapter.stream({
    provider, model: 'gemini-pro', purpose: 'auto-review',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Classify' }] }],
    signal: new AbortController().signal,
  }));
  assert.deepEqual(auxModels, ['gemini-pro']);
  const auxFinish = auxChunks.find(c => c.type === 'finish');
  assert.ok(auxFinish && auxFinish.type === 'finish' && auxFinish.reason.kind === 'stop');
  assert.equal(auxFinish.traceId, 'trace-aux-1');

  // When upstream does not return a traceId, finish.traceId is omitted (never fabricated).
  fakePool.runAuxiliaryPrompt = async (opts: { model: string; onUpdate?: (u: unknown) => void }) => {
    auxModels.push(opts.model);
    opts.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'no trace' } });
    return { stopReason: 'end_turn' } as never;
  };
  const noTraceChunks = await Array.fromAsync(adapter.stream({
    provider, model: 'gemini-pro', purpose: 'auto-review',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Classify' }] }],
    signal: new AbortController().signal,
  }));
  const noTraceFinish = noTraceChunks.find(c => c.type === 'finish');
  assert.ok(noTraceFinish && noTraceFinish.type === 'finish' && !('traceId' in noTraceFinish));

  // On AcpRpcError carrying upstream traceId, LlmFailure receives the exact traceId.
  fakePool.runAuxiliaryPrompt = async () => {
    throw new AcpRpcError(-32000, 'upstream failed', { traceId: 'trace-err-9' });
  };
  const errChunks = await Array.fromAsync(adapter.stream({
    provider, model: 'gemini-pro', purpose: 'auto-review',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Classify' }] }],
    signal: new AbortController().signal,
  }));
  const errFinish = errChunks.find(c => c.type === 'finish');
  assert.ok(errFinish && errFinish.type === 'finish' && errFinish.reason.kind === 'error');
  assert.equal(errFinish.reason.failure?.traceId, 'trace-err-9');
});

test('embedded AGY adapter reports live imageInput per account and aggregated model capabilities without static atlas', async () => {
  const engine = {
    active: true, getConfig: () => ({ enabled: true }), resolveBin: () => peer,
    accounts: { getAccountStates: () => [{ id: 'vision' }, { id: 'text-only' }] },
    pool: {
      getStatus: () => ({ models: [{ value: 'custom-model', name: 'Custom', efforts: ['high'] }] }),
      getAccountHealthSnapshots: () => [
        { id: 'vision', label: 'vision', authStatus: 'logged_in', enabled: true, families: {} },
        { id: 'text-only', label: 'text-only', authStatus: 'logged_in', enabled: true, families: {} },
      ],
      refreshAccountQuota: async () => {},
      refreshModels: async () => {},
      getAccountCatalogSnapshot: (id: string) => ({
        models: ['custom-model'], complete: true, unsupportedModels: [], modelEfforts: {},
        image: id === 'vision',
      }),
    },
  };
  const status = await createEmbeddedAgyAdapter(engine as unknown as AgyAcpEngine).probe({ enabled: true });
  assert.equal(status.models[0]?.imageInput, true);
  assert.equal(status.accounts?.find(a => a.accountId === 'vision')?.modelCapabilities?.['custom-model']?.imageInput, true);
  assert.equal(status.accounts?.find(a => a.accountId === 'text-only')?.modelCapabilities?.['custom-model']?.imageInput, false);
});

test('read-only AGY delegation allows cwd within additionalWritableRoots and rejects outside paths', async t => {
  const { h, engine, root, cwd } = await readOnlyHarness(t);
  assert.ok(engine.active && engine.delegation);
  const extraDir = await h.tempDir('dsh-octopus-extra-dir-');
  const outsideDir = await h.tempDir('dsh-octopus-outside-dir-');
  const origPolicy = engine.pool.policy.bind(engine.pool);
  engine.pool.policy = key => {
    const base = origPolicy(key);
    if (key === root.session.id) return { ...base, additionalWritableRoots: [extraDir] };
    return { ...base, workspaceRoot: extraDir, additionalWritableRoots: [] };
  };

  const allowed = await engine.delegation.runReadOnly({
    parent: root, accountId: 'acct-a', model: 'claude-opus', cwd: extraDir,
    prompt: 'Inspect extra dir', signal: new AbortController().signal,
  });
  assert.equal(allowed.cwd, extraDir);
  assert.equal(allowed.text, 'acct-a/claude-opus/child');

  await assert.rejects(
    engine.delegation.runReadOnly({
      parent: root, accountId: 'acct-a', model: 'claude-opus', cwd: outsideDir,
      prompt: 'Inspect outside dir', signal: new AbortController().signal,
    }),
    /must stay within the parent workspace/,
  );
  assert.ok(cwd);
});
