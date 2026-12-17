import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, statSync, symlinkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createOpenCodeAdapter } from '../src/adapter/agents/opencode-adapter.ts';
import {
  DEFAULT_OPENCODE_AUTH_COOLDOWN_MS,
  DEFAULT_OPENCODE_QUOTA_COOLDOWN_MS,
  DEFAULT_OPENCODE_RATE_LIMIT_COOLDOWN_MS,
  createOpenCodeAuthCooldown,
  providerPrefixOfModel,
  readConfiguredOpenCodeDefaultModel,
} from '../src/adapter/engines/opencode/auth-cooldown.ts';
import { createOpenCodeDialect, buildOpenCodeConfig, mapOpenCodeError } from '../src/adapter/engines/opencode/dialect.ts';
import { openNativeDirectory } from '../src/adapter/engines/opencode/native-directory.ts';
import { AcpRpcError } from '../src/adapter/acp/index.ts';
import { createAgentConfinement } from '../src/adapter/sandbox/confinement.ts';
import type { AgentConfinement } from '../src/adapter/sandbox/types.ts';
import {
  BUILTIN_AGENT_MANIFESTS,
  executorInputRefusal,
  hostMcpBridgeKind,
} from '../src/core/agent-adapter.ts';
import {
  LocalCandidatesUnavailable,
  createDefaultLocalAgentsConfig,
  selectLocalAgentTarget,
  type LocalAgentStatus,
} from '../src/core/local-agents.ts';
import { formatOpenCodeDiagnostic } from '../src/core/opencode.ts';
import { withLoginModels } from '../src/core/opencode-login.ts';

function passthroughConfinement(): AgentConfinement {
  return {
    canConfine: () => true,
    async prepare(command, spec) {
      return {
        argv: [...command],
        cwd: spec.workspaceRoot,
        backend: 'bwrap',
        enforcement: 'full',
      };
    },
  };
}

function writeMockOpenCodeCli(dir: string, version = '2.6.3'): string {
  const bin = join(dir, 'mock-opencode.mjs');
  const script = `#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { createReadStream, writeSync } from 'node:fs';

const send = msg => writeSync(1, JSON.stringify({ jsonrpc: '2.0', ...msg }) + String.fromCharCode(10));
let pendingPromptId;
let pendingChecks = [];
let permOutcomes = [];

function nextCheck() {
  const check = pendingChecks.shift();
  if (!check) {
    send({
      method: 'session/update',
      params: {
        sessionId: 'oc-sess-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'msg-final',
          content: { type: 'text', text: 'DONE:' + permOutcomes.join(',') },
        },
      },
    });
    send({ id: pendingPromptId, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } });
    pendingPromptId = undefined;
    return;
  }
  send({
    id: 'perm-' + permOutcomes.length,
    method: 'session/request_permission',
    params: {
      sessionId: 'oc-sess-1',
      toolCall: check,
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    },
  });
}

const rl = createInterface({ input: createReadStream(null, { fd: 0, autoClose: false }) });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.method && pendingPromptId !== undefined) {
    permOutcomes.push(msg.result?.outcome?.optionId ?? 'cancelled');
    nextCheck();
    return;
  }
  if (msg.method === 'initialize') {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'OpenCode', version: ${JSON.stringify(version)} },
        agentCapabilities: {
          loadSession: true,
          mcpCapabilities: { http: true },
          promptCapabilities: { image: true },
          sessionCapabilities: { resume: {} },
        },
      },
    });
  } else if (msg.method === 'session/new' || msg.method === 'session/load') {
    send({ id: msg.id, result: { sessionId: msg.params?.sessionId ?? 'oc-sess-1' } });
  } else if (msg.method === 'session/set_config_option') {
    send({ id: msg.id, result: { configOptions: [] } });
  } else if (msg.method === 'session/prompt') {
    pendingPromptId = msg.id;
    permOutcomes = [];
    const promptText = msg.params?.prompt?.[0]?.text ?? '';
    // Emit a failed read tool call first — must NEVER kill the turn.
    send({
      method: 'session/update',
      params: {
        sessionId: 'oc-sess-1',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-missing-file',
          name: 'read',
          kind: 'read',
          status: 'in_progress',
        },
      },
    });
    send({
      method: 'session/update',
      params: {
        sessionId: 'oc-sess-1',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-missing-file',
          name: 'read',
          kind: 'read',
          status: 'failed',
        },
      },
    });
    if (promptText.includes('MODE:READ_ONLY')) {
      pendingChecks = [
        { sessionUpdate: 'tool_call', toolCallId: 'p1', name: 'edit', kind: 'edit', rawInput: { path: 'README.md' } },
        { sessionUpdate: 'tool_call', toolCallId: 'p2', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'git status', Cwd: process.cwd() } },
        { sessionUpdate: 'tool_call', toolCallId: 'p3', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'git push origin main', Cwd: process.cwd() } },
      ];
    } else {
      pendingChecks = [
        { sessionUpdate: 'tool_call', toolCallId: 'p1', name: 'edit', kind: 'edit', rawInput: { path: 'README.md' } },
        { sessionUpdate: 'tool_call', toolCallId: 'p2', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'git add README.md && git commit -m "ok"', Cwd: process.cwd() } },
        { sessionUpdate: 'tool_call', toolCallId: 'p3', name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'git push origin main', Cwd: process.cwd() } },
      ];
    }
    nextCheck();
  }
});
`;
  writeFileSync(bin, script, 'utf8');
  chmodSync(bin, 0o755);
  return bin;
}

test('buildOpenCodeConfig grants read/grep/glob/list in read-only and full native tools in workspace-write', () => {
  const ro = buildOpenCodeConfig({ mode: 'read-only', model: 'anthropic/claude-sonnet' });
  assert.equal(ro.default_agent, 'build');
  const roBuild = (ro.agents as Record<string, { permissions: Array<{ action: string; effect: string }> }>).build;
  const roPerms = roBuild.permissions;
  assert.ok(roPerms.some(p => p.action === 'read' && p.effect === 'allow'));
  assert.ok(roPerms.some(p => p.action === 'grep' && p.effect === 'allow'));
  assert.ok(roPerms.some(p => p.action === 'glob' && p.effect === 'allow'));
  assert.ok(roPerms.some(p => p.action === 'edit' && p.effect === 'deny'));
  assert.ok(roPerms.some(p => p.action === 'bash' && p.effect === 'ask'));

  const rw = buildOpenCodeConfig({ mode: 'workspace-write', model: 'anthropic/claude-sonnet' });
  assert.equal(rw.default_agent, 'build');
  const rwPerms = (rw.agents as Record<string, { permissions: Array<{ action: string; effect: string }> }>).build.permissions;
  assert.ok(rwPerms.some(p => p.action === 'edit' && p.effect === 'allow'));
  assert.ok(rwPerms.some(p => p.action === 'write' && p.effect === 'allow'));
  assert.ok(rwPerms.some(p => p.action === 'bash' && p.effect === 'ask'));
});

test('OpenCode unified adapter accepts upgraded CLI versions (2.6.3), survives failed reads/denials, and supports worktree writes', async t => {
  const base = mkdtempSync(join(tmpdir(), 'oc-foundation-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, 'state');
  const workspace = join(base, 'workspace');
  const xdgData = join(base, 'xdg-data');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'README.md'), '# demo\n');

  const prevXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = xdgData;
  t.after(() => {
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
  });

  const cli = writeMockOpenCodeCli(base, '2.6.3');
  const adapter = createOpenCodeAdapter(stateDir, { confinement: passthroughConfinement() });

  // 1. Probe succeeds on upgraded 2.6.3 without SHA-256 lock.
  const probed = await adapter.probe({ enabled: true, command: cli });
  assert.equal(probed.available, true);
  assert.equal(probed.version, '2.6.3');
  assert.equal(probed.declared?.loadSession, true);
  assert.equal(probed.declared?.httpMcp, true);
  assert.equal(probed.verifiedMcpBridge, 'http');

  // 2. Read-only research: failed read + denied edit + denied git push do NOT abort turn; git status allowed.
  const roResult = await adapter.executeTurn({
    agent: 'opencode',
    command: cli,
    cliModel: 'anthropic/claude-sonnet',
    prompt: 'MODE:READ_ONLY inspect repo',
    cwd: workspace,
    allowWrite: false,
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  });
  assert.equal(roResult.response, 'DONE:deny,allow,deny');
  assert.equal(roResult.threadId, 'oc-sess-1');
  assert.equal(roResult.policyDenials, 2);

  // 3. Worktree write: edit + local git commit allowed; git push still denied gracefully.
  const rwResult = await adapter.executeTurn({
    agent: 'opencode',
    command: cli,
    cliModel: 'anthropic/claude-sonnet',
    prompt: 'MODE:WRITE update README',
    cwd: workspace,
    allowWrite: true,
    inWorktree: true,
    timeoutMs: 10_000,
    signal: new AbortController().signal,
  });
  assert.equal(rwResult.response, 'DONE:allow,allow,deny');
  assert.equal(rwResult.policyDenials, 1);
});

test('OpenCode probe rejects versions below 2.0.0 floor', async t => {
  const base = mkdtempSync(join(tmpdir(), 'oc-old-ver-'));
  const prevXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = join(base, 'xdg');
  t.after(() => {
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
    rmSync(base, { recursive: true, force: true });
  });
  const cli = writeMockOpenCodeCli(base, '1.18.31');
  const adapter = createOpenCodeAdapter(join(base, 'state'), { confinement: passthroughConfinement() });
  const probed = await adapter.probe({ enabled: true, command: cli });
  assert.equal(probed.available, false);
  assert.equal(probed.code, 'opencode_handshake');
});

test('openNativeDirectory creates opencode data directory and rejects workspace overlap or non-directory targets', async t => {
  const base = mkdtempSync(join(tmpdir(), 'oc-native-dir-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const xdg = join(base, 'xdg');
  const prevXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = xdg;
  t.after(() => {
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
  });

  const signal = new AbortController().signal;
  const uid = process.getuid?.() ?? 0;

  // Creates opencode directory cleanly when missing.
  const opened = await openNativeDirectory('data', base, uid, signal);
  assert.ok(opened.path.endsWith('/opencode'));

  // Rejects workspace overlapping the OpenCode data directory.
  await assert.rejects(() => openNativeDirectory('data', base, uid, signal, opened.path), /opencode_workspace/);
  await assert.rejects(() => openNativeDirectory('data', base, uid, signal, join(opened.path, 'sub')), /opencode_workspace/);

  // Rejects non-directory target.
  const xdgFile = join(base, 'xdg-file');
  mkdirSync(xdgFile, { recursive: true });
  writeFileSync(join(xdgFile, 'opencode'), 'not-a-dir');
  process.env.XDG_DATA_HOME = xdgFile;
  await assert.rejects(() => openNativeDirectory('data', base, uid, signal), /opencode_data_directory/);
});

test('OpenCode unified adapter runs inside real Linux bwrap confinement (probe + read-only + worktree safe-commit)', async t => {
  const base = mkdtempSync(join(tmpdir(), 'oc-real-bwrap-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, 'state');
  const confinement = createAgentConfinement({ stateDir });
  if (!confinement.canConfine()) {
    t.skip('Linux bwrap confinement unavailable in this test environment');
    return;
  }

  // Create a real git repo + linked octopus/* worktree.
  const repo = join(base, 'repo');
  const worktree = join(base, 'worktree');
  const xdgData = join(base, 'xdg-data');
  mkdirSync(repo, { recursive: true });
  mkdirSync(xdgData, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
  writeFileSync(join(repo, 'README.md'), 'initial\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });
  execFileSync('git', ['worktree', 'add', '-b', 'octopus/oc-1', worktree], { cwd: repo, stdio: 'ignore' });

  const prevXdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = xdgData;
  t.after(() => {
    if (prevXdg === undefined) delete process.env.XDG_DATA_HOME;
    else process.env.XDG_DATA_HOME = prevXdg;
  });

  const cli = writeMockOpenCodeCli(base, '2.7.0');
  const adapter = createOpenCodeAdapter(stateDir, { confinement });

  const probed = await adapter.probe({ enabled: true, command: cli });
  assert.equal(probed.available, true);
  assert.equal(probed.version, '2.7.0');

  const ro = await adapter.executeTurn({
    agent: 'opencode',
    command: cli,
    cliModel: 'anthropic/claude-sonnet',
    prompt: 'MODE:READ_ONLY inspect',
    cwd: repo,
    allowWrite: false,
    timeoutMs: 15_000,
    signal: new AbortController().signal,
  });
  assert.equal(ro.response, 'DONE:deny,allow,deny');

  const rw = await adapter.executeTurn({
    agent: 'opencode',
    command: cli,
    cliModel: 'anthropic/claude-sonnet',
    prompt: 'MODE:WRITE update',
    cwd: worktree,
    allowWrite: true,
    inWorktree: true,
    timeoutMs: 15_000,
    signal: new AbortController().signal,
  });
  assert.equal(rw.response, 'DONE:allow,allow,deny');
});

test('confined OpenCode shares MCP bridge, images, and additionalReadRoots without legacy mutual exclusion', () => {
  const adapter = createOpenCodeAdapter('/tmp/oc-cap-state', { confinement: passthroughConfinement() });
  assert.equal(hostMcpBridgeKind('opencode', adapter.manifest), 'shared');
  assert.equal(
    executorInputRefusal('opencode', adapter.manifest, {
      requiresImageAttachment: true,
      requiresAdditionalReadRoots: true,
    }),
    undefined,
  );
  assert.equal(hostMcpBridgeKind('opencode', BUILTIN_AGENT_MANIFESTS.opencode), 'shared');
  // Legacy read-only manifest keeps backwards-compatible opencode-context classification.
  assert.equal(
    hostMcpBridgeKind('opencode', { ...BUILTIN_AGENT_MANIFESTS.opencode, executionBoundary: 'read-only', supportsMcpBridge: [] }),
    'opencode-context',
  );
});

test('OpenCode auth cooldown, API_KEY_INVALID classification, and default model prioritization work together', async t => {
  const base = mkdtempSync(join(tmpdir(), 'oc-auth-cool-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  // 1. Google HTTP 400 API_KEY_INVALID classifies as opencode_auth (not generic opencode_upstream).
  const google400 = new AcpRpcError(
    -32603,
    'Internal error: Provider request failed with HTTP 400: API_KEY_INVALID (API key not valid)',
    {},
  );
  assert.equal(mapOpenCodeError(google400).code, 'opencode_auth');

  // 2. Default model reader reads valid top-level `model` from opencode.json.
  mkdirSync(join(base, 'opencode'), { recursive: true });
  writeFileSync(
    join(base, 'opencode', 'opencode.json'),
    JSON.stringify({ model: 'google-ai-plan/gemini-4-hydrogen' }),
  );
  assert.equal(readConfiguredOpenCodeDefaultModel(base), 'google-ai-plan/gemini-4-hydrogen');

  // 3. withLoginModels marks defaultModel as isDefault and sorts it first.
  const projected = withLoginModels(
    {
      id: 'opencode',
      label: 'OpenCode',
      enabled: true,
      available: true,
      version: '2.5.1',
      declared: { loadSession: true, resume: true, fork: false, httpMcp: true, image: true },
      models: [],
      probedAt: Date.now(),
    },
    ['opencode-go/deepseek-v4.1-flash-fast', 'google/gemini-4-neon', 'google-ai-plan/gemini-4-hydrogen'],
    undefined,
    undefined,
    'google-ai-plan/gemini-4-hydrogen',
  );
  assert.equal(projected.models[0]?.id, 'google-ai-plan/gemini-4-hydrogen');
  assert.equal(projected.models[0]?.isDefault, true);
  assert.equal(projected.models[1]?.isDefault, false);

  // 4. Auth cooldown filters failed providers while healthy providers exist, and never empties catalog.
  const cooldown = createOpenCodeAuthCooldown(60_000);
  assert.equal(providerPrefixOfModel('opencode-go/deepseek-v4.1-flash-fast'), 'opencode-go');
  cooldown.recordAuthFailure('opencode-go/deepseek-v4.1-flash-fast', 1_000);
  cooldown.recordAuthFailure('google/gemini-4-neon', 1_000);
  const healthy = cooldown.filterHealthyModels(projected.models, 2_000);
  assert.deepEqual(
    healthy.map(m => m.id),
    ['google-ai-plan/gemini-4-hydrogen'],
  );
  // If every provider fails, fallback returns full list instead of empty catalog.
  cooldown.recordAuthFailure('google-ai-plan/gemini-4-hydrogen', 1_000);
  assert.equal(cooldown.filterHealthyModels(projected.models, 2_000).length, 3);
  // Expiry restores all providers automatically.
  assert.equal(cooldown.isCooledDown('opencode-go/deepseek-v4.1-flash-fast', 62_000), false);
});

test('isolated launch, probe and confined deletion share a private XDG root and reject redirected storage', async t => {
  const base = mkdtempSync(join(tmpdir(), 'oc-private-'));
  const cwd = join(base, 'project'), stateDir = join(base, 'state'), shared = join(base, 'shared');
  const data = join(stateDir, 'isolated-homes', 'opencode', 'data');
  const root = join(data, 'opencode');
  mkdirSync(cwd);
  mkdirSync(join(shared, 'opencode'), { recursive: true });
  const db = join(shared, 'opencode', 'opencode.db');
  writeFileSync(db, 'private');
  const old = { XDG_DATA_HOME: process.env.XDG_DATA_HOME, OPENCODE_DB: process.env.OPENCODE_DB };
  process.env.XDG_DATA_HOME = shared;
  process.env.OPENCODE_DB = db;
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(base, { recursive: true, force: true });
  });
  const command = join(base, 'opencode.cjs');
  const options = { command, runId: 'test', stateDir, nativeStorage: 'isolated' as const };
  const signal = new AbortController().signal;
  const input = { cwd, signal, mode: 'read-only' as const, prompt: 'hello', timeoutMs: 5000, approvalMode: 'auto' as const };
  const dialect = createOpenCodeDialect(options);
  const launch = await dialect.buildLaunch(input);
  assert.equal(launch.env?.XDG_DATA_HOME, data);
  assert.equal(Object.hasOwn(launch.env!, 'OPENCODE_DB'), false);
  assert.deepEqual(launch.confinement.engineWritableRoots, [root]);
  assert.equal(statSync(data).mode & 0o777, 0o700);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.equal(existsSync(join(root, 'opencode.db')), false);
  const normal = await createOpenCodeDialect({ ...options, nativeStorage: 'shared' }).buildLaunch(input);
  assert.equal(normal.env?.XDG_DATA_HOME, shared);
  await assert.rejects(dialect.buildLaunch({ ...input, cwd: stateDir }), /opencode_workspace/);
  const launches: string[][] = [];
  const confinement: AgentConfinement = {
    canConfine: () => true,
    async prepare(argv, spec) {
      assert.equal(spec.activeAccountHome, root);
      assert.equal(spec.mode, 'read-only');
      launches.push([...argv]);
      return { argv: [...argv], cwd: spec.workspaceRoot, backend: 'bwrap', enforcement: 'full' };
    },
  };
  const adapter = createOpenCodeAdapter(stateDir, { confinement });
  const probe = await adapter.probe({ enabled: true, command: writeMockOpenCodeCli(base) }, options);
  assert.equal(probe.available, true);
  writeFileSync(command, '#!' + process.execPath + '\n' + `
const fs = require('node:fs');
fs.writeFileSync(__filename + '.log', JSON.stringify([process.env.XDG_DATA_HOME, process.env.OPENCODE_DB]));
if(process.argv[4] === 'missing') { fs.writeSync(2, 'session not found'); process.exit(1); }
if(process.argv[4] === 'old') { fs.writeSync(2, 'Unknown command delete'); process.exit(1); }
`, { mode: 0o700 });
  const remove = (threadId: string) => adapter.manageSession!({ ...options, cwd, threadId, signal, action: 'delete', name: '' });
  assert.equal((await remove('ses_123')).status, 'deleted');
  assert.deepEqual(launches.at(-1), [command, 'session', 'delete', 'ses_123']);
  assert.deepEqual(JSON.parse(readFileSync(command + '.log', 'utf8')), [data, null]);
  assert.equal((await remove('missing')).status, 'already_missing');
  assert.equal((await remove('old')).status, 'unsupported');
  assert.equal((await remove('--all')).status, 'skipped');
  assert.equal(launches.length, 4);
  symlinkSync(db, join(root, 'opencode.db'));
  await assert.rejects(remove('ses_123'), /opencode_data_directory/);
  rmSync(data, { recursive: true });
  symlinkSync(shared, data);
  await assert.rejects(dialect.buildLaunch(input), /opencode_data_directory/);
  assert.equal(readFileSync(db, 'utf8'), 'private');
});

test('OpenCode classifies HTTP 402 provider.quota, preserves sanitized upstream detail, and redacts secrets', () => {
  const quotaMsg =
    "You've reached your monthly Google AI Ultra allowance in third-party apps. Switch to a Gemini API key (https://aistudio.google.com/apikey) or wait for it to reset.";

  // 1. Flat provider.quota payload with HTTP 402 (OpenCode 2.5.x shape).
  const flat402 = new AcpRpcError(-32603, 'Internal error', {
    type: 'provider.quota',
    status: 402,
    message: quotaMsg,
    response: { body: JSON.stringify({ error: { message: quotaMsg } }) },
  });
  const mappedFlat = mapOpenCodeError(flat402);
  assert.equal(mappedFlat.code, 'opencode_quota');
  assert.equal(mappedFlat.detail, quotaMsg);
  assert.match(mappedFlat.message, /^\[opencode_quota\] /);
  assert.match(mappedFlat.message, /monthly Google AI Ultra allowance/);

  // 2. Nested JSON string inside data.response.body or data.details.
  const nested402 = new AcpRpcError(-32603, 'Internal error', {
    details: JSON.stringify({ error: { type: 'provider.quota', status: 402, message: quotaMsg } }),
  });
  const mappedNested = mapOpenCodeError(nested402);
  assert.equal(mappedNested.code, 'opencode_quota');
  assert.match(mappedNested.message, /monthly Google AI Ultra allowance/);

  // 3. HTTP 429 rate limit classifies as opencode_rate_limit with detail.
  const rate429 = new AcpRpcError(-32603, 'Internal error', {
    status: 429,
    message: 'Too Many Requests: retry after 60s',
  });
  const mapped429 = mapOpenCodeError(rate429);
  assert.equal(mapped429.code, 'opencode_rate_limit');
  assert.match(mapped429.message, /Too Many Requests: retry after 60s/);

  // 4. Secrets inside upstream RPC messages are redacted before surfacing.
  const secretErr = new AcpRpcError(-32603, 'Internal error', {
    status: 401,
    message: 'Invalid token sk-live-secret1234567890 and Bearer abcdefghijklmnop',
  });
  const mappedSecret = mapOpenCodeError(secretErr);
  assert.equal(mappedSecret.code, 'opencode_auth');
  assert.doesNotMatch(mappedSecret.message, /sk-live-secret|abcdefghijklmnop/);
  assert.match(mappedSecret.message, /\[REDACTED\]/);

  // 5. Generic "Internal error" without useful upstream detail does not append noisy suffix.
  const genericErr = new AcpRpcError(-32603, 'Internal error');
  const mappedGeneric = mapOpenCodeError(genericErr);
  assert.equal(mappedGeneric.code, 'opencode_upstream');
  assert.equal(mappedGeneric.detail, undefined);
  assert.doesNotMatch(mappedGeneric.message, / — /);

  // 6. Localized UI formatting preserves sanitized upstream detail for host-formatted errors,
  //    but rejects unformatted raw strings.
  const zhQuota = formatOpenCodeDiagnostic('opencode_quota', mappedFlat.message, true);
  assert.match(zhQuota, /配额已耗尽/);
  assert.match(zhQuota, /monthly Google AI Ultra allowance/);
  const rejectedRaw = formatOpenCodeDiagnostic('opencode_rate_limit', 'sk-synthetic-diagnostic', true);
  assert.match(rejectedRaw, /检查额度/);
  assert.doesNotMatch(rejectedRaw, /sk-synthetic/);
});

test('OpenCode quota exhaustion cools down provider, survives routine probes, and falls back to healthy agent', async t => {
  const base = mkdtempSync(join(tmpdir(), 'oc-quota-fallback-'));
  const stateDir = join(base, 'state');
  const cwd = join(base, 'repo');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));

  // 1. Per-reason TTLs and stricter-cooldown preservation.
  const unitCooldown = createOpenCodeAuthCooldown();
  unitCooldown.recordFailure('google-ai-plan/gemini-4-neon', 'quota', 1_000);
  // Shorter rate_limit does not shorten an active quota cooldown.
  unitCooldown.recordFailure('google-ai-plan/gemini-4-neon', 'rate_limit', 2_000);
  assert.equal(
    unitCooldown.isCooledDown('google-ai-plan/gemini-4-neon', 1_000 + DEFAULT_OPENCODE_RATE_LIMIT_COOLDOWN_MS + 5_000),
    true,
  );
  assert.equal(
    unitCooldown.isCooledDown('google-ai-plan/gemini-4-neon', 1_000 + DEFAULT_OPENCODE_QUOTA_COOLDOWN_MS + 1),
    false,
  );
  unitCooldown.recordFailure('anthropic/claude-sonnet', 'auth', 1_000);
  assert.equal(
    unitCooldown.isCooledDown('anthropic/claude-sonnet', 1_000 + DEFAULT_OPENCODE_AUTH_COOLDOWN_MS - 1),
    true,
  );

  // 2. End-to-end adapter + router fallback when sole OpenCode provider hits HTTP 402.
  const quotaMockCli = join(base, 'mock-opencode-402.mjs');
  writeFileSync(
    quotaMockCli,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'opencode', version: '2.5.1' },
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true }, promptCapabilities: { image: true } },
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'ses_quota_402' } }) + '\\n');
    return;
  }
  if (msg.method === 'session/set_config_option') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
    return;
  }
  if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      error: {
        code: -32603,
        message: 'Internal error',
        data: {
          type: 'provider.quota',
          status: 402,
          message: "You've reached your monthly Google AI Ultra allowance in third-party apps.",
        },
      },
    }) + '\\n');
  }
});
`,
    { mode: 0o755 },
  );

  const cooldown = createOpenCodeAuthCooldown({ quota: 60_000 });
  const fakeLogin = {
    async load() {},
    forget() {},
    project(baseStatus: LocalAgentStatus) {
      return withLoginModels(
        baseStatus,
        ['google-ai-plan/gemini-4-neon'],
        undefined,
        [{ model: 'google-ai-plan/gemini-4-neon', image: true, efforts: ['high'] }],
        'google-ai-plan/gemini-4-neon',
      );
    },
  };
  const adapter = createOpenCodeAdapter(stateDir, {
    confinement: passthroughConfinement(),
    login: fakeLogin as never,
    authCooldown: cooldown,
  });

  const config = createDefaultLocalAgentsConfig();
  config.agents.opencode = { enabled: true, command: quotaMockCli, autoParticipate: true };
  const codexStatus: LocalAgentStatus = {
    id: 'codex',
    label: 'Codex',
    enabled: true,
    available: true,
    signedIn: true,
    probedAt: Date.now(),
    manifest: BUILTIN_AGENT_MANIFESTS.codex,
    models: [{ id: 'gpt-6.3-astra', label: 'gpt-6.3-astra', efforts: ['high'], isDefault: true }],
  };
  const scenarioRoutes = {
    'visual-engineering': {
      primary: { channel: 'local' as const, agent: 'opencode', model: 'google-ai-plan/gemini-4-neon' },
      fallback: { channel: 'local' as const, agent: 'codex', model: 'gpt-6.3-astra' },
      effort: 'high',
    },
  };
  const selectionInput = {
    category: 'visual-engineering',
    scenarioRoutes,
    scenario: { workload: 'repository-code' as const, depth: 'routine' as const, focus: 'none' as const, image: false, minContextTokens: 0 },
  };

  const initialProbe = await adapter.probe(config.agents.opencode, { nativeStorage: 'isolated', stateDir });
  const initialOpenCode = adapter.nativeLogin!.project(initialProbe, 'isolated');
  assert.equal(initialOpenCode.quota, undefined);
  const before = selectLocalAgentTarget(config, [initialOpenCode, codexStatus], selectionInput);
  assert.equal(before.agent, 'opencode');
  assert.equal(before.selectionMode, 'scenario-primary');

  // Execute a real ACP turn that hits HTTP 402 provider.quota.
  await assert.rejects(
    adapter.executeTurn({
      agent: 'opencode',
      command: quotaMockCli,
      cliModel: 'google-ai-plan/gemini-4-neon',
      cliEffort: 'high',
      prompt: 'Inspect',
      cwd,
      allowWrite: false,
      timeoutMs: 10_000,
      signal: new AbortController().signal,
      nativeStorage: 'isolated',
      stateDir,
    }),
    err => {
      assert.equal((err as { code?: string }).code, 'opencode_quota');
      assert.match((err as Error).message, /monthly Google AI Ultra allowance/);
      return true;
    },
  );
  assert.equal(cooldown.isCooledDown('google-ai-plan/gemini-4-neon'), true);

  // Routine non-manual probe MUST NOT clear active quota cooldown.
  const routineProbe = await adapter.probe(config.agents.opencode, { nativeStorage: 'isolated', stateDir });
  const exhaustedOpenCode = adapter.nativeLogin!.project(routineProbe, 'isolated');
  assert.equal(exhaustedOpenCode.quota?.status, 'exhausted');
  assert.equal(exhaustedOpenCode.models.length, 1);

  // Automatic routing skips exhausted OpenCode primary and falls back to Codex!
  const after = selectLocalAgentTarget(config, [exhaustedOpenCode, codexStatus], selectionInput);
  assert.equal(after.agent, 'codex');
  assert.equal(after.model, 'gpt-6.3-astra');
  assert.equal(after.selectionMode, 'scenario-fallback');
  assert.ok(after.explanation.excluded.some(e => e.agent === 'opencode' && e.reason === 'account-exhausted'));

  // Without a healthy fallback, routing fails fast with LocalCandidatesUnavailable.
  assert.throws(
    () => selectLocalAgentTarget(config, [exhaustedOpenCode], selectionInput),
    err => err instanceof LocalCandidatesUnavailable && /exhausted/i.test(err.message),
  );

  // Explicit manual refresh clears cooldown and restores OpenCode primary.
  const refreshedProbe = await adapter.probe(config.agents.opencode, {
    nativeStorage: 'isolated',
    stateDir,
    manualRefresh: true,
  });
  const recoveredOpenCode = adapter.nativeLogin!.project(refreshedProbe, 'isolated');
  assert.equal(recoveredOpenCode.quota, undefined);
  const restored = selectLocalAgentTarget(config, [recoveredOpenCode, codexStatus], selectionInput);
  assert.equal(restored.agent, 'opencode');
  assert.equal(restored.selectionMode, 'scenario-primary');
});
