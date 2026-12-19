import pkg from '../package.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AcpClient } from '../src/adapter/acp/client.ts';
import {
  buildGenericAcpEnv,
  createGenericAcpAdapter,
  extractAcpModels,
} from '../src/adapter/agents/generic-acp-adapter.ts';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import { suggestedHandoffTarget } from '../src/ui/route-models.ts';
import type { AgentConfinement } from '../src/adapter/sandbox/types.ts';
import {
  GENERIC_ACP_TEMPLATES,
  parseGenericAcpAgents,
  type GenericAcpAgentConfig,
} from '../src/core/generic-acp.ts';
import {
  effectiveLocalAgentsConfig,
  parseLocalAgentsConfig,
  participatesInRoute,
  selectLocalAgentTarget,
} from '../src/core/local-agents.ts';
import { routingConfigFingerprint } from '../src/core/routing-policy.ts';

function createPassthroughConfinement(canConfine = true): AgentConfinement {
  return {
    backend: 'bwrap',
    canConfine: () => canConfine,
    async prepare(command, spec) {
      if (!canConfine) throw new Error('sandbox unavailable');
      return {
        argv: [...command],
        cwd: spec.workspaceRoot,
        backend: 'bwrap',
      };
    },
  };
}

async function createFakeAcpCli(dir: string, options: {
  version?: string;
  httpMcp?: boolean;
  image?: boolean;
  denyTestCmd?: boolean;
  cancelAfterDenial?: boolean;
  legacyModels?: boolean;
  needsLogin?: boolean;
  noCatalog?: boolean;
  ignoreEffort?: boolean;
} = {}): Promise<string> {
  const scriptPath = join(dir, 'fake-acp-cli.mjs');
  const version = options.version ?? '2.1.0';
  const httpMcp = options.httpMcp ?? true;
  const image = options.image ?? true;
  const denyTestCmd = options.denyTestCmd ?? false;

  const source = `#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
let currentModel = 'alpha-pro';
let currentEffort = 'medium';
let nextReqId = 1000;
let cancelAfterDenial = ${JSON.stringify(options.cancelAfterDenial === true)};
const pending = new Map();

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

function request(method, params) {
  const id = nextReqId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    const waiter = pending.get(msg.id);
    if (waiter) {
      pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message));
      else waiter.resolve(msg.result);
    }
    return;
  }
  const { id, method, params } = msg;
  try {
    if (method === 'initialize') {
      assert.deepEqual(params.clientInfo, ${JSON.stringify({ name: pkg.name, version: pkg.version })});
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'fake-acp', version: ${JSON.stringify(version)} },
          agentCapabilities: {
            loadSession: true,
            promptCapabilities: { image: ${JSON.stringify(image)} },
            mcpCapabilities: { http: ${JSON.stringify(httpMcp)} },
          },
        },
      });
    } else if (method === 'session/new' && ${JSON.stringify(options.needsLogin === true)}) {
      send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Authentication required' } });
    } else if (method === 'session/new' && ${JSON.stringify(options.noCatalog === true)}) {
      send({ jsonrpc: '2.0', id, result: { sessionId: 'no-catalog' } });
    } else if (method === 'session/new' && ${JSON.stringify(options.legacyModels === true)}) {
      send({ jsonrpc: '2.0', id, result: { sessionId: 'legacy', models: {
        currentModelId: currentModel, availableModels: ['alpha-pro', 'alpha-fast'].map(modelId => ({ modelId, name: modelId })),
      } } });
    } else if (method === 'session/set_model') {
      currentModel = params.modelId;
      send({ jsonrpc: '2.0', id, result: {} });
    } else if (method === 'session/new') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          sessionId: 'sess-generic-1',
          configOptions: [
            {
              id: 'mode',
              name: 'Mode',
              category: 'mode',
              type: 'select',
              currentValue: 'default',
              options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }],
            },
            {
              id: 'model',
              name: 'Model',
              category: 'model',
              type: 'select',
              currentValue: currentModel,
              options: [
                { value: 'alpha-pro', name: 'Alpha Pro' },
                { value: 'alpha-fast', name: 'Alpha Fast' },
              ],
            },
            {
              id: 'thought_level',
              name: 'Effort',
              category: 'thought_level',
              type: 'select',
              currentValue: currentEffort,
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
              ],
            },
          ],
        },
      });
    } else if (method === 'session/load') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          sessionId: params.sessionId,
          configOptions: [
            { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: currentModel, options: [{ value: 'alpha-pro', name: 'Alpha Pro' }, { value: 'alpha-fast', name: 'Alpha Fast' }] },
          ],
        },
      });
    } else if (method === 'session/set_config_option') {
      if (params.configId === 'model') currentModel = params.value;
      if (params.configId === 'thought_level' && !${JSON.stringify(options.ignoreEffort === true)}) currentEffort = params.value;
      send({
        jsonrpc: '2.0',
        id,
        result: {
          configOptions: [
            { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: currentModel, options: [{ value: 'alpha-pro', name: 'Alpha Pro' }, { value: 'alpha-fast', name: 'Alpha Fast' }] },
            { id: 'thought_level', name: 'Effort', category: 'thought_level', type: 'select', currentValue: currentEffort, options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
          ],
        },
      });
    } else if (method === 'session/prompt') {
      let deniedNote = '';
      if (${JSON.stringify(denyTestCmd)}) {
        const perm = await request('session/request_permission', {
          sessionId: params.sessionId,
          toolCall: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc-push-1',
            name: 'bash',
            kind: 'execute',
            rawInput: { command: 'git push --force origin main' },
          },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
          ],
        });
        deniedNote = ' perm=' + (perm?.outcome?.optionId ?? perm?.outcome?.outcome ?? 'unknown');
        if (cancelAfterDenial) {
          cancelAfterDenial = false;
          return send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
        }
      }
      const promptText = params.prompt.filter(b => b.type === 'text').map(b => b.text).join(' ');
      const envTag = process.env.ALLOWED_ACP_KEY ?? 'none';
      const leakedTag = process.env.SECRET_UNALLOWED_KEY ?? 'blocked';
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: {
              type: 'text',
              text: 'model=' + currentModel + ' effort=' + currentEffort + ' env=' + envTag + ' secret=' + leakedTag + deniedNote + ' echo=' + promptText,
            },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 24, totalTokens: 36 } },
      });
    } else {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
    }
  } catch (err) {
    send({ jsonrpc: '2.0', id, error: { code: -32000, message: String(err) } });
  }
});
`;
  await writeFile(scriptPath, source, 'utf8');
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

test('GENERIC_ACP_TEMPLATES are valid, exclude Claude Code, and keep default routing fingerprint unchanged', () => {
  assert.ok(GENERIC_ACP_TEMPLATES.length >= 2);
  assert.ok(GENERIC_ACP_TEMPLATES.every(t => !/claude/i.test(t.templateId) && !/claude/i.test(t.config.id)));
  const parsed = parseGenericAcpAgents(GENERIC_ACP_TEMPLATES.map(t => t.config));
  assert.equal(parsed.length, GENERIC_ACP_TEMPLATES.length);

  // Absence or empty customAcpAgents produces identical canonical fingerprint
  const baseFp = routingConfigFingerprint({ version: 3 });
  const emptyCustomFp = routingConfigFingerprint({
    version: 3,
    localAgents: {
      agents: { codex: { enabled: true }, agy: { enabled: true } },
      customAcpAgents: [],
      exceptions: [],
      writePolicy: 'read-only',
      timeoutSeconds: 600,
    },
  });
  const withDefaultLocalFp = routingConfigFingerprint({
    version: 3,
    localAgents: {
      agents: { codex: { enabled: true }, agy: { enabled: true } },
      exceptions: [],
      writePolicy: 'read-only',
      timeoutSeconds: 600,
    },
  });
  assert.equal(emptyCustomFp, withDefaultLocalFp);
  assert.notEqual(baseFp, '');
});

test('parseGenericAcpAgents rejects built-in collisions, accepts opencode preset, and validates duplicates/env/semver', () => {
  assert.throws(() => parseGenericAcpAgents([{ id: 'codex', label: 'X', command: 'x', args: [] }]), /built-in/);
  assert.throws(() => parseGenericAcpAgents([{ id: 'agy', label: 'X', command: 'x', args: [] }]), /built-in/);
  assert.equal(GENERIC_ACP_TEMPLATES[0]?.templateId, 'opencode');
  assert.deepEqual(
    parseGenericAcpAgents([{ id: 'opencode', label: 'OpenCode (ACP)', command: 'opencode', args: ['acp'] }])[0]?.id,
    'opencode',
  );
  assert.throws(() => parseGenericAcpAgents([
    { id: 'my-acp', label: 'A', command: 'a', args: [] },
    { id: 'my-acp', label: 'B', command: 'b', args: [] },
  ]), /duplicate/);
  assert.throws(() => parseGenericAcpAgents([
    { id: 'my-acp', label: 'A', command: 'a', args: [], envAllowlist: ['BAD-NAME'] },
  ]), /environment variable/);
  assert.throws(() => parseGenericAcpAgents([
    { id: 'my-acp', label: 'A', command: 'a', args: [], minimumVersion: 'v1' },
  ]), /semver/);
});

test('parseLocalAgentsConfig auto-migrates legacy agents.opencode.enabled=true into customAcpAgents', () => {
  const migrated = parseLocalAgentsConfig({
    agents: {
      codex: { enabled: true },
      agy: { enabled: true },
      opencode: { enabled: true, command: '/opt/bin/opencode', autoParticipate: true },
    },
    exceptions: [],
    writePolicy: 'read-only',
    timeoutSeconds: 600,
  });
  assert.equal(migrated.customAcpAgents?.length, 1);
  assert.equal(migrated.customAcpAgents![0]!.id, 'opencode');
  assert.equal(migrated.customAcpAgents![0]!.command, '/opt/bin/opencode');
  assert.deepEqual(migrated.customAcpAgents![0]!.args, ['acp']);
  assert.equal(migrated.customAcpAgents![0]!.envAllowlist, undefined);
  assert.equal(migrated.agents.opencode?.enabled, true);
  assert.equal(migrated.agents.opencode?.autoParticipate, true);

  // Disabled legacy opencode entry does not inject a customAcpAgents row
  const disabledLegacy = parseLocalAgentsConfig({
    agents: {
      codex: { enabled: true },
      agy: { enabled: true },
      opencode: { enabled: false },
    },
    exceptions: [],
    writePolicy: 'read-only',
    timeoutSeconds: 600,
  });
  assert.equal(disabledLegacy.customAcpAgents, undefined);
});

test('buildGenericAcpEnv forwards only safe base variables and explicit envAllowlist', () => {
  const spec: GenericAcpAgentConfig = {
    id: 'goose',
    label: 'Goose',
    command: 'goose',
    args: ['acp'],
    envAllowlist: ['GOOSE_MODEL'],
  };
  const env = buildGenericAcpEnv(spec, '/usr/bin/goose', {
    PATH: '/usr/bin',
    HOME: '/home/test',
    GOOSE_MODEL: 'gpt-4.1',
    AWS_SECRET_ACCESS_KEY: 'super-secret',
    RANDOM_HOST_TOKEN: 'leaked',
  });
  assert.equal(env.GOOSE_MODEL, 'gpt-4.1');
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.RANDOM_HOST_TOKEN, undefined);
  assert.ok(env.PATH?.includes('/usr/bin'));
});

test('extractAcpModels falls back to defaultModel when peer advertises no catalog', () => {
  const fallback = extractAcpModels(undefined, 'gemini-2.5-pro');
  assert.equal(fallback.length, 1);
  assert.equal(fallback[0]!.id, 'gemini-2.5-pro');
  assert.equal(fallback[0]!.isDefault, true);
});

test('a default ACP model covers a missing catalog only after session creation succeeds', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'octo-probe-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const command = await createFakeAcpCli(dir, { needsLogin: true });
  const adapter = createGenericAcpAdapter({
    id: 'fake-acp', label: 'Fake ACP', command, args: [], defaultModel: 'fallback',
  }, { confinement: createPassthroughConfinement() });
  const failed = await adapter.probe({ enabled: true });
  assert.equal(failed.available, false);
  assert.equal(failed.unavailableReason, 'signed-out');
  assert.deepEqual(failed.models, []);
  assert.equal(failed.verifiedMcpBridge, undefined);
  await createFakeAcpCli(dir, { noCatalog: true });
  const ready = await adapter.probe({ enabled: true });
  assert.equal(ready.available, true);
  assert.deepEqual(ready.models.map(m => m.id), ['fallback']);
  const request = { agent: 'fake-acp', command, cwd: dir, prompt: 'inspect', allowWrite: false,
    timeoutMs: 10000, signal: AbortSignal.timeout(15000) };
  await assert.rejects(adapter.executeTurn({ ...request, cliModel: 'alpha-fast' }), /no longer advertises model/);
  assert.match((await adapter.executeTurn({ ...request, cliModel: 'fallback' })).response, /echo=inspect/);
});

test('generic ACP rechecks required capabilities and effort before sending a prompt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'octo-acp-contract-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const command = await createFakeAcpCli(dir);
  const adapter = createGenericAcpAdapter({ id: 'fake-acp', label: 'Fake ACP', command, args: [] },
    { confinement: createPassthroughConfinement() });
  const probed = await adapter.probe({ enabled: true });
  assert.equal(probed.verifiedMcpBridge, 'http');
  const request = { agent: 'fake-acp', command, cliModel: 'alpha-pro', cwd: dir, prompt: 'inspect',
    signal: AbortSignal.timeout(15000), timeoutMs: 10000, allowWrite: false };
  const capabilityBridge = { serverName: 'dsh-tools', toAcpMcpServer: () => assert.fail(), toCodexServerConfig: () => assert.fail() };
  await createFakeAcpCli(dir, { httpMcp: false, image: false, ignoreEffort: true });
  await assert.rejects(adapter.executeTurn({ ...request, requiresMcpBridge: true, capabilityBridge }), /HTTP MCP/);
  await assert.rejects(adapter.executeTurn({ ...request, requiresImage: true }), /image/);
  await assert.rejects(adapter.executeTurn({ ...request, cliEffort: 'high' }), /did not confirm.*high/);
  await assert.rejects(adapter.executeTurn({ ...request, cliEffort: 'removed' }), /no longer advertises.*removed/);
  assert.match((await adapter.executeTurn({ ...request, capabilityBridge })).response, /echo=inspect/);
});

test('Generic ACP aborts before session/prompt on model or pending prompt failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'octo-acp-pending-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const command = await createFakeAcpCli(dir);
  const adapter = createGenericAcpAdapter({ id: 'fake-acp', label: 'Fake ACP', command, args: [] },
    { confinement: createPassthroughConfinement() });
  const prompts = t.mock.method(AcpClient.prototype, 'sessionPrompt');
  const failure = new Error('cannot persist prompt');
  let sending = 0;
  const request = {
    agent: 'fake-acp', command, cwd: dir, prompt: 'inspect', allowWrite: false,
    signal: AbortSignal.timeout(15000), timeoutMs: 10000,
    onPromptSending() { sending++; throw failure; },
  };
  await assert.rejects(adapter.executeTurn({ ...request, cliModel: 'removed' }), /no longer advertises model/);
  assert.equal(sending, 0);
  await assert.rejects(adapter.executeTurn({ ...request, cliModel: 'alpha-fast' }), error => error === failure);
  assert.equal(sending, 1);
  assert.equal(prompts.mock.callCount(), 0);
});

test('Generic ACP offers only interrupt and signals sending once before the first prompt, including denial recovery', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'octo-acp-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const command = await createFakeAcpCli(dir, { denyTestCmd: true, cancelAfterDenial: true });
  const adapter = createGenericAcpAdapter({ id: 'fake-acp', label: 'Fake ACP', command, args: [] },
    { confinement: createPassthroughConfinement() });
  const prompts = t.mock.method(AcpClient.prototype, 'sessionPrompt');
  const phases: string[] = [];
  const result = await adapter.executeTurn({
    agent: 'fake-acp', command, cwd: dir, cliModel: 'alpha-fast', prompt: 'inspect', allowWrite: false,
    signal: AbortSignal.timeout(15000), timeoutMs: 10000,
    onLiveControl(control) {
      if (control) {
        assert.equal(typeof control.interrupt, 'function');
        assert.equal('steer' in control, false);
      }
      phases.push(control ? 'ready' : 'closed');
    },
    onPromptSending() {
      assert.equal(prompts.mock.callCount(), 0);
      phases.push('sending');
    },
  });
  assert.deepEqual(phases, ['ready', 'sending', 'closed']);
  assert.equal(prompts.mock.callCount(), 2);
  assert.match(result.response, /earlier tool denial/);
});

test('GenericAcpAdapter probes, executes turns with model/effort selection, enforces delegated redlines, and resumes sessions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'octo-generic-acp-test-'));
  const workspace = join(dir, 'repo');
  await mkdir(workspace, { recursive: true });
  try {
    const cli = await createFakeAcpCli(dir, { version: '2.1.0', httpMcp: true, image: true, denyTestCmd: true });
    const spec: GenericAcpAgentConfig = {
      id: 'fake-acp',
      label: 'Fake ACP',
      command: cli,
      args: [],
      minimumVersion: '2.0.0',
      envAllowlist: ['ALLOWED_ACP_KEY'],
      mcpBridge: 'http',
    };
    const adapter = createGenericAcpAdapter(spec, {
      confinement: createPassthroughConfinement(true),
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        ALLOWED_ACP_KEY: 'ok-val',
        SECRET_UNALLOWED_KEY: 'must-not-leak',
      },
    });

    const status = await adapter.probe({ enabled: true });
    assert.equal(status.available, true);
    assert.equal(status.version, '2.1.0');
    assert.equal(status.verifiedMcpBridge, 'http');
    assert.deepEqual(status.models.map(m => m.id), ['alpha-pro', 'alpha-fast']);
    assert.deepEqual(status.models[0]!.efforts, ['low', 'medium', 'high']);
    assert.equal(status.models[0]!.imageInput, true);

    // Execute turn: model switch + effort switch + env filtering + delegated redline denial (`git push --force`)
    const turn1 = await adapter.executeTurn({
      agent: 'fake-acp',
      command: cli,
      cliModel: 'alpha-fast',
      cliEffort: 'high',
      prompt: 'inspect code',
      cwd: workspace,
      allowWrite: false,
      timeoutMs: 15_000,
      signal: new AbortController().signal,
    });
    assert.equal(turn1.threadId, 'sess-generic-1');
    assert.equal(turn1.continuationMode, 'new_thread');
    assert.equal(turn1.policyDenials, 1);
    assert.match(turn1.response, /model=alpha-fast/);
    assert.match(turn1.response, /effort=high/);
    assert.match(turn1.response, /env=ok-val/);
    assert.match(turn1.response, /secret=blocked/);
    assert.match(turn1.response, /perm=reject/);
    assert.match(turn1.response, /echo=inspect code/);

    // Resume via session/load
    const turn2 = await adapter.executeTurn({
      agent: 'fake-acp',
      command: cli,
      cliModel: 'alpha-fast',
      prompt: 'follow up',
      cwd: workspace,
      allowWrite: false,
      resumeThreadId: 'sess-generic-1',
      turnIndex: 2,
      timeoutMs: 15_000,
      signal: new AbortController().signal,
    });
    assert.equal(turn2.resumedVia, 'load');
    assert.equal(turn2.continuationMode, 'resumed_thread');
    assert.match(turn2.response, /echo=follow up/);

    await assert.rejects(adapter.executeTurn({
      agent: 'fake-acp', command: cli, cliModel: 'removed-model', prompt: 'never use the default model',
      cwd: workspace, allowWrite: false, timeoutMs: 15_000, signal: new AbortController().signal,
    }), /no longer advertises model/);

    // Minimum version floor failure
    const strictAdapter = createGenericAcpAdapter({ ...spec, minimumVersion: '3.0.0' }, {
      confinement: createPassthroughConfinement(true),
      env: { PATH: process.env.PATH, HOME: dir },
    });
    const failedProbe = await strictAdapter.probe({ enabled: true });
    assert.equal(failedProbe.available, false);
    assert.match(failedProbe.error ?? '', /below minimum 3\.0\.0/);

    // Missing sandbox fails closed
    const unconfinedAdapter = createGenericAcpAdapter(spec, {
      confinement: createPassthroughConfinement(false),
      env: { PATH: process.env.PATH, HOME: dir },
    });
    const unconfinedStatus = await unconfinedAdapter.probe({ enabled: true });
    assert.equal(unconfinedStatus.available, false);
    assert.match(unconfinedStatus.error ?? '', /sandbox confinement/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('AgentAdapterRegistry.syncManaged and routing participation support custom ACP agents safely', async () => {
  const registry = new AgentAdapterRegistry([]);
  const managed = new Set<string>();
  const specA: GenericAcpAgentConfig = { id: 'goose', label: 'Goose', command: 'goose', args: ['acp'] };
  const specB: GenericAcpAgentConfig = { id: 'gemini-cli', label: 'Gemini CLI', command: 'gemini', args: ['--experimental-acp'] };
  const confinement = createPassthroughConfinement(true);

  let notifications = 0;
  registry.onRegister(() => { notifications++; });

  assert.equal(registry.syncManaged(managed, [createGenericAcpAdapter(specA, { confinement })]), true);
  assert.deepEqual(registry.ids(), ['goose']);
  assert.equal(notifications, 1);

  assert.equal(registry.syncManaged(managed, [createGenericAcpAdapter(specB, { confinement })]), true);
  assert.deepEqual(registry.ids(), ['gemini-cli']);
  assert.equal(notifications, 2);

  // Explicit by default, automatic when autoParticipate=true
  const cfgExplicit = effectiveLocalAgentsConfig(parseLocalAgentsConfig({
    agents: {
      codex: { enabled: false },
      agy: { enabled: false },
      'gemini-cli': { enabled: true },
    },
    customAcpAgents: [specB],
    exceptions: [],
    writePolicy: 'read-only',
    timeoutSeconds: 600,
  }));
  const manifest = registry.manifest('gemini-cli')!;
  assert.equal(participatesInRoute('gemini-cli', manifest, {}, cfgExplicit), false);
  assert.equal(participatesInRoute('gemini-cli', manifest, { agent: 'gemini-cli' }, cfgExplicit), true);

  const cfgAuto = effectiveLocalAgentsConfig(parseLocalAgentsConfig({
    agents: {
      codex: { enabled: false },
      agy: { enabled: false },
      'gemini-cli': { enabled: true, autoParticipate: true },
    },
    customAcpAgents: [specB],
    exceptions: [],
    writePolicy: 'read-only',
    timeoutSeconds: 600,
  }));
  assert.equal(participatesInRoute('gemini-cli', manifest, {}, cfgAuto), true);

  const discovery = new LocalAgentDiscovery({ adapterRegistry: registry, probeFn: async id => ({
    id, label: id, enabled: true, available: true, probedAt: Date.now(), manifest,
    models: [{ id: 'gemini-2.5-pro', label: 'Gemini', efforts: [] }],
  }) });
  for (const config of [cfgExplicit, cfgAuto, cfgExplicit]) {
    const inventory = await discovery.probeAll(config);
    assert.equal(inventory[0]?.autoParticipate, config === cfgAuto);
    assert.equal(suggestedHandoffTarget(inventory, 'codex'), config === cfgAuto ? 'gemini-cli' : '');
  }

  const selected = selectLocalAgentTarget(cfgAuto, [{
    id: 'gemini-cli',
    label: 'Gemini CLI',
    enabled: true,
    available: true,
    command: '/usr/bin/gemini',
    probedAt: Date.now(),
    manifest,
    models: [{ id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro', cliModel: 'gemini-2.5-pro', efforts: [] }],
  }], {
    category: 'scout',
    writeBoundary: 'read-only',
    scenario: { workload: 'repository-code', depth: 'routine', focus: 'none', image: false, minContextTokens: 0 },
  });
    assert.equal(selected.agent, 'gemini-cli');
    assert.equal(selected.model, 'gemini-2.5-pro');
});

test('GenericAcpAdapter uses persistent stateDir/acp-agents/<id> and OPENCODE_DB for opencode preset', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'octo-oc-acp-state-'));
  const stateDir = join(dir, 'dsh-state');
  const workspace = join(stateDir, 'worktrees', 'lar-example');
  await mkdir(workspace, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  try {
    const cli = await createFakeAcpCli(dir, { version: '2.5.1' });
    let capturedWritableRoots: readonly string[] = [];
    let capturedEnv: Record<string, string | undefined> = {};
    const confinement: AgentConfinement = {
      backend: 'bwrap',
      canConfine: () => true,
      async prepare(command, spec) {
        capturedWritableRoots = spec.engineWritableRoots ?? [];
        return { argv: [...command], cwd: spec.workspaceRoot, backend: 'bwrap' };
      },
    };
    const envInspectCli = join(dir, 'opencode');
    const wrapperSource = `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(dir, 'env-dump.json'))}, JSON.stringify({
  OPENCODE_DB: process.env.OPENCODE_DB,
  OPENCODE_CLIENT: process.env.OPENCODE_CLIENT,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  XDG_STATE_HOME: process.env.XDG_STATE_HOME,
}));
await import(${JSON.stringify(cli)});
`;
    await writeFile(envInspectCli, wrapperSource, 'utf8');
    await chmod(envInspectCli, 0o755);

    const adapter = createGenericAcpAdapter(
      { id: 'opencode', label: 'OpenCode (ACP)', command: envInspectCli, args: ['acp'], mcpBridge: 'http' },
      { confinement, stateDir, env: { PATH: process.env.PATH, HOME: dir } },
    );
    const turn = await adapter.executeTurn({
      agent: 'opencode',
      command: envInspectCli,
      prompt: 'hello opencode acp',
      cwd: workspace,
      allowWrite: false,
      timeoutMs: 15_000,
      signal: new AbortController().signal,
    });
    assert.match(turn.response, /echo=hello opencode acp/);
    const { readFile } = await import('node:fs/promises');
    capturedEnv = JSON.parse(await readFile(join(dir, 'env-dump.json'), 'utf8'));
    assert.equal(capturedEnv.OPENCODE_CLIENT, 'acp');
    assert.ok(capturedEnv.XDG_CACHE_HOME?.endsWith('/acp-agents/opencode/cache'));
    assert.ok(capturedEnv.XDG_STATE_HOME?.endsWith('/acp-agents/opencode/state'));
    assert.ok(capturedEnv.OPENCODE_DB?.endsWith('/acp-agents/opencode/state/opencode.db'));
    assert.equal(capturedWritableRoots.length, 1);
    assert.ok(capturedWritableRoots[0]?.endsWith('/acp-agents/opencode'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('ACP peers with a legacy model list receive the exact selected model before the prompt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'acp-models-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const command = await createFakeAcpCli(dir, { legacyModels: true });
  const adapter = createGenericAcpAdapter({ id: 'legacy-cli', label: 'Legacy', command, args: [] },
    { confinement: createPassthroughConfinement() });
  const turn = await adapter.executeTurn({
    agent: 'legacy-cli', command, cliModel: 'alpha-fast', prompt: 'model test', cwd: dir,
    allowWrite: false, timeoutMs: 15_000, signal: new AbortController().signal,
  });
  assert.match(turn.response, /model=alpha-fast/);
});
