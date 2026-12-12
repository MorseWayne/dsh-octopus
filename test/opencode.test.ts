import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, mkdir, readFile, writeFile, rm, open, readdir, link, symlink, chmod, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVolatile } from '@deepseek-ai/cosmokit';
import { createOpenCodeAdapter } from '../src/adapter/agents/opencode-adapter.ts';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import type { LocalAgentExecutionRequest } from '../src/adapter/agents/types.ts';
import { candidateBinaryPaths } from '../src/adapter/agents/cli.ts';
import { exchange } from '../src/adapter/engines/opencode/acp.ts';
import { sandboxSession, type SandboxSession } from '../src/adapter/engines/opencode/sandbox.ts';
import { projectWorkspace } from '../src/adapter/engines/opencode/workspace.ts';
import { spawnOwnedProcess } from '../src/adapter/engines/agy/acp/process-tree.ts';
import { TeamRouter } from '../src/adapter/dsh/runtime.ts';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import { createDefaultLocalAgentsConfig, selectLocalAgentTarget } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { NativeHarness } from './helpers.ts';

const model = 'opencode/big-pickle';
const linuxOnly = { skip: process.platform !== 'linux' };
const peer = fileURLToPath(new URL('./fixtures/opencode-acp.mjs', import.meta.url));
const choose = { category: 'deep', scenario: { workload: 'general', depth: 'routine', image: false, focus: 'none', minContextTokens: 0 } } as const;

async function directory(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'oc-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
function controlled(mode = 'normal', pidFile = '') {
  return async (input: SandboxSession) => {
    const { child, stop } = spawnOwnedProcess(process.execPath, [peer, mode, pidFile], '/', {}, { useDelegation: false });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    try { return await exchange(child, input.signal, input); }
    finally { stop(); await closed; }
  };
}
function request(cwd: string): LocalAgentExecutionRequest {
  return { agent: 'opencode', command: process.execPath, cliModel: model, cwd, allowWrite: false, prompt: 'Inspect',
    timeoutMs: 5000, signal: new AbortController().signal, ownerSessionId: 'owner', runId: 'run' };
}

test('OpenCode default stays dormant, including model-only selection, ambiguous names and capability fallback', async t => {
  const cfg = createDefaultLocalAgentsConfig();
  const adapter = createOpenCodeAdapter(await directory(t), controlled());
  const registry = new AgentAdapterRegistry([adapter]);
  const probe = t.mock.method(adapter, 'probe');
  const discovery = new LocalAgentDiscovery({ adapterRegistry: registry });
  assert.equal((await discovery.probeAll(cfg))[0]?.enabled, false);
  assert.deepEqual(discovery.detectActiveAgents(cfg), []);
  assert.equal(probe.mock.callCount(), 0);
  cfg.agents.opencode = { enabled: true, command: process.execPath };
  assert.deepEqual(await discovery.probeAll(cfg, { includeOpenCode: false }), []);
  assert.equal(probe.mock.callCount(), 0);
  const statuses = await discovery.probeAll(cfg);
  assert.deepEqual(statuses[0]?.models.map(m => m.id), [model]);
  const chooseFrom = (extra = {}) => selectLocalAgentTarget(cfg, statuses, { ...choose, ...extra });
  assert.throws(() => chooseFrom({}), /No enabled/);
  assert.throws(() => chooseFrom({ requestedModel: model }), /not available/);
  cfg.exceptions.push({ agent: 'opencode', scope: '*', model });
  assert.throws(() => chooseFrom({}), /No enabled/);
  assert.equal(chooseFrom({ agent: 'opencode' }).agent, 'opencode');
  assert.equal(chooseFrom({ scenarioRoutes: { deep: { primary: { channel: 'local', agent: 'opencode', model } } } }).agent, 'opencode');
  const other = { ...statuses[0]!, id: 'other', manifest: { ...adapter.manifest, supportsStrictReadOnly: false } };
  const candidates = [...statuses, other];
  assert.equal(selectLocalAgentTarget(cfg, candidates, { ...choose, requestedModel: model }).agent, 'other');
  assert.throws(() => selectLocalAgentTarget(cfg, candidates, { ...choose, constraints: { requiresStrictReadOnly: true } }), /cannot satisfy/);
  for (const extra of [{ constraints: { requiresWorktree: true } }, { writeBoundary: 'workspace-write' }, { constraints: { requiresImage: true } },
    { constraints: { requiresMcpBridge: true } }, { accountId: 'account' }, { requestedEffort: 'high' }]) {
    assert.throws(() => chooseFrom({ agent: 'opencode', ...extra }));
  }
  assert.deepEqual(candidateBinaryPaths('opencode', { HOME: '/user', PATH: '/p' }), ['/p/opencode', '/user/.opencode/bin/opencode']);
});

test('automatic dispatch shares ordinary probes and never waits for an ongoing OpenCode status refresh', async t => {
  const cfg = createDefaultLocalAgentsConfig();
  cfg.agents.opencode = { enabled: true };
  const adapter = createOpenCodeAdapter(await directory(t), controlled());
  const registry = new AgentAdapterRegistry();
  registry.register(adapter);
  const pending = Promise.withResolvers<void>();
  let codexProbes = 0;
  const discovery = new LocalAgentDiscovery({ adapterRegistry: registry, probeFn: async id => {
    if (id === 'opencode') await pending.promise;
    else codexProbes++;
    return { id, label: id, enabled: true, available: true, probedAt: Date.now(), models: [{ id: model, label: model, efforts: [] }] };
  } });
  const all = discovery.probeAll(cfg);
  try {
    const regular = await discovery.probeAll(cfg, { dispatch: 'auto', includeOpenCode: false, signal: AbortSignal.timeout(1500) });
    assert.deepEqual(regular.map(s => s.id), ['codex']);
    assert.equal(codexProbes, 1);
  } finally { pending.resolve(); await all; }
  await discovery.probeAll(cfg, { includeOpenCode: false });
  assert.equal(codexProbes, 1);
});

test('ACP verifies model selection, separates drafts and load replay, persists native ownership across adapter instances', linuxOnly, async t => {
  const dir = await directory(t);
  const adapter = createOpenCodeAdapter(dir, controlled());
  const req = request(dir);
  const first = await adapter.executeTurn(req);
  assert.equal(first.response, 'final');
  assert.deepEqual(first.usage, { inputTokens: 10, cachedReadTokens: 0, outputTokens: 3, totalTokens: 13 });
  assert.equal(first.threadId, 'ses_test');
  const resume = { ...req, resumeThreadId: first.threadId! };
  for (const mode of ['load', 'resume']) {
    const result = await createOpenCodeAdapter(dir, controlled(mode)).executeTurn(resume);
    assert.equal(result.resumedVia, mode);
    assert.equal(result.response, 'final');
    assert.equal(result.continuationMode, 'resumed_thread');
  }
  const other = join(dir, 'other');
  await mkdir(other);
  for (const patch of [{ cwd: other }, { ownerSessionId: 'elsewhere' }, { runId: 'other' }, { resumeThreadId: '../bad' }])
    await assert.rejects(adapter.executeTurn({ ...resume, ...patch }), /mismatch/);
  for (const [mode, reason] of [['mismatch', /did not confirm/], ['empty', /no final answer/]] as const)
    await assert.rejects(createOpenCodeAdapter(dir, controlled(mode)).executeTurn(resume), reason);
  await assert.rejects(adapter.executeTurn({ ...resume, cliModel: 'paid/example' }), /unavailable/);
});

test('only the owning turn can use its private database; concurrent resume cannot acquire the run lease', linuxOnly, async t => {
  const dir = await directory(t);
  const req = request(dir);
  const data: string[] = [];
  const adapter = createOpenCodeAdapter(dir, async input => {
    data.push(input.dataDir!);
    assert.equal((await stat(input.dataDir!)).mode & 0o777, 0o700);
    return controlled()(input);
  });
  const first = await adapter.executeTurn(req);
  await adapter.executeTurn({ ...req, runId: 'another' });
  assert.notEqual(data[0], data[1]);
  const resume = { ...req, resumeThreadId: first.threadId! };
  const controller = new AbortController();
  const ready = Promise.withResolvers<void>();
  const pending = createOpenCodeAdapter(dir, controlled('hang', join(dir, 'children'))).executeTurn({
    ...resume, signal: controller.signal, onEvent: e => { if (e.kind === 'thinking') ready.resolve(); },
  });
  try {
    await Promise.race([ready.promise, pending]);
    await assert.rejects(adapter.executeTurn(resume), /locked/);
  } finally { controller.abort(); await assert.rejects(pending); }
  assert.equal((await adapter.executeTurn(resume)).response, 'final');
  assert.equal(data.at(-1), data[0]);
});

test('timeout and cancellation terminate the ACP leader and its helper in their own process group', linuxOnly, async t => {
  const dir = await directory(t);
  for (const timeout of [false, true]) {
    const pidFile = join(dir, 'pids-' + timeout);
    const adapter = createOpenCodeAdapter(dir, controlled('hang', pidFile));
    const controller = new AbortController();
    const result = adapter.executeTurn({ ...request(dir), runId: String(timeout), signal: controller.signal,
      timeoutMs: timeout ? 900 : 8000, onEvent: e => { if (!timeout && e.kind === 'thinking') controller.abort(); } });
    await assert.rejects(result, /abort|timeout/i);
    for (const pid of JSON.parse(await readFile(pidFile, 'utf8')) as number[]) {
      // Waiting for the direct child does not wait for its helper to finish exiting
      // after the same process-group signal. Still fail if either stays alive.
      await t.waitFor(async () => {
        try {
          const status = await readFile('/proc/' + pid + '/stat', 'utf8');
          assert.match(status, /\) [ZX] /, `fixture process ${pid} is still running`);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code !== 'ENOENT' && code !== 'ESRCH') throw err;
        }
      }, { interval: 20, timeout: 2000 });
    }
  }
});

test('a responsive OpenCode peer receives protocol cancel before sandbox teardown', linuxOnly, async t => {
  const dir = await directory(t);
  const marker = join(dir, 'cancel-notice');
  const abort = new AbortController();
  const adapter = createOpenCodeAdapter(dir, controlled('ack-cancel', marker));
  await assert.rejects(adapter.executeTurn({ ...request(dir), signal: abort.signal,
    onEvent: e => { if (e.kind === 'thinking') abort.abort(); } }), /abort/i);
  assert.equal(await readFile(marker, 'utf8'), 'cancel-received');
});

test('workspace projection excludes links, special files, project config and non-source trees', linuxOnly, async t => {
  const dir = await directory(t);
  const src = join(dir, 'src');
  const dest = join(dir, 'projection');
  await mkdir(src);
  await mkdir(dest);
  await writeFile(join(dir, 'token.md'), 'private');
  await writeFile(join(dir, 'opencode.json'), '{}');
  await writeFile(join(src, 'AGENTS.md'), 'injected');
  await writeFile(join(src, 'file.ts'), 'code');
  await symlink(join(dir, 'token.md'), join(src, 'link.md'));
  await link(join(dir, 'token.md'), join(src, 'hard.md'));
  await promisify(execFile)('mkfifo', [join(src, 'fifo.ts')]);
  const root = await open(dir);
  try { await projectWorkspace(root, dest, new AbortController().signal); }
  finally { await root.close(); }
  assert.deepEqual(await readdir(dest), ['src']);
  assert.deepEqual(await readdir(join(dest, 'src')), ['file.ts']);
  assert.equal(await readFile(join(dest, 'src/file.ts'), 'utf8'), 'code');
});

test('registered DSH tools deliver an OpenCode background receipt, final result and owned resume', linuxOnly, async t => {
  const h = await NativeHarness.create();
  t.after(() => h.close());
  await h.unloadRouter();
  const pids = join(h.directory, 'pending-pids');
  const adapter = createOpenCodeAdapter(h.directory, input =>
    controlled(input.prompt?.includes('wait-for-cancel') ? 'hang' : 'normal', pids)(input));
  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = createDefaultLocalAgentsConfig();
  cfg.localAgents.agents.opencode = { enabled: true, command: process.execPath };
  const router = new TeamRouter(h.ctx, { routing: createVolatile(cfg), stateDir: h.directory } as never);
  const registry = router.localAgents.discovery.adapterRegistry;
  const installed = registry.get('opencode');
  assert.deepEqual(installed.manifest, adapter.manifest);
  t.mock.method(installed, 'probe', adapter.probe);
  t.mock.method(installed, 'executeTurn', adapter.executeTurn);
  for (const id of ['codex', 'agy']) {
    t.mock.method(registry.get(id), 'probe', async () => ({ id, label: id, enabled: true, available: false, models: [], probedAt: 1 }));
  }
  await router.start();
  t.after(() => router.stop());
  const root = await h.lead();
  const args = { agent: 'opencode', description: 'Inspect', category: 'code-review', prompt: 'Inspect', cwd: h.directory };
  const start = await h.tool<{ runId: string; turn: number; status: string }>(root, 'local_agent_delegate', args);
  assert.equal(start.status, 'background');
  for (let i = 0; i < 100 && !router.localAgents.tracker.turnResult(start.runId, 1); i++) await delay(40);
  const done = await h.tool<{ response: string }>(root, 'local_agent_result', { run_id: start.runId, turn: start.turn });
  assert.equal(done.response, 'final');
  const next = await h.tool<{ response: string; evidence: { resumedVia: string } }>(root, 'local_agent_delegate',
    { ...args, resume_run_id: start.runId, run_in_background: false });
  assert.equal(next.response, 'final');
  assert.equal(next.evidence.resumedVia, 'load');
  const denied = await router.localAgents.previewRoute({ agent: 'opencode', requiresMcpBridge: true });
  assert.equal(denied.ok, false);
  const pending = await h.tool<{ runId: string; turn: number }>(root, 'local_agent_delegate', { ...args, prompt: 'wait-for-cancel' });
  for (let i = 0; i < 100 && !(await stat(pids).catch(() => null)); i++) await delay(40);
  assert.ok(await stat(pids));
  await h.tool(root, 'local_agent_cancel', { run_id: pending.runId, turn: pending.turn });
  for (let i = 0; i < 100 && !router.localAgents.tracker.turnResult(pending.runId, 1); i++) await delay(40);
  assert.equal(router.localAgents.tracker.turnResult(pending.runId, 1)?.status, 'killed');
});

test('installed sandbox runs an offline isolation witness or fails closed before executing it', async t => {
  const dir = await directory(t);
  const command = join(dir, 'witness');
  await writeFile(command, `#!/bin/sh
test "$HOME" = /home/agent && test "$OPENCODE_CONFIG_DIR" = /rules || exit 22
test -z "$SSH_AUTH_SOCK$OPENAI_API_KEY$HTTP_PROXY$OCTOPUS_ISOLATION_WITNESS" || exit 23
test -r /rules/AGENTS.md && test ! -e /run/user && test ! -e /home/wayne || exit 24
if (echo change > /workspace/writable) 2>/dev/null; then exit 25; fi
IFS= read -r line || exit 26
echo '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":1,"agentInfo":{"version":"2.5.1"}}}'
IFS= read -r line || exit 27
echo '{"jsonrpc":"2.0","id":2,"result":{"sessionId":"witness","configOptions":[{"id":"model","type":"select","currentValue":"opencode/big-pickle","options":[{"value":"opencode/big-pickle"}]}]}}'
if [ -S /provider.sock ]; then
  IFS= read -r line || exit 28
  echo '{"jsonrpc":"2.0","id":3,"result":{"configOptions":[{"id":"model","type":"select","currentValue":"opencode/big-pickle"}]}}'
  IFS= read -r line || exit 29
  IFS= read -r text < /workspace/README.md || exit 30
  test "$text" = projected && test ! -f /workspace/.env || exit 31
  found=0
  while IFS= read -r rule; do
    if [ "$rule" = "turn-specific rule" ]; then found=1; fi
  done < "$OPENCODE_CONFIG_DIR/AGENTS.md"
  test "$found" = 1 || exit 34
  if (echo tainted >> /rules/AGENTS.md) 2>/dev/null; then exit 32; fi
  echo state > /data/test-state || exit 33
  echo '{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"witness","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"isolated"}}}}'
  echo '{"jsonrpc":"2.0","id":4,"result":{"stopReason":"end_turn"}}'
fi
while IFS= read -r line; do :; done
`);
  await chmod(command, 0o700);
  const options = { command, signal: AbortSignal.timeout(8000) };
  // Check kernel support separately so a broken launch on a supported host fails the suite.
  const bwrap = '/usr/bin/bwrap';
  const helperFiles = ['/usr/bin/socat', '/usr/bin/dash', '/etc/ssl/certs/ca-certificates.crt',
    '/lib/x86_64-linux-gnu/libssl.so.3', '/lib/x86_64-linux-gnu/libcrypto.so.3'];
  const usable = process.platform === 'linux' && process.arch === 'x64' &&
    (await Promise.all(helperFiles.map(p => stat(p).then(() => true, () => false)))).every(Boolean) &&
    (await stat(bwrap).catch(() => undefined))?.uid === 0 &&
    await promisify(execFile)(bwrap, ['--unshare-all', '--unshare-user', '--disable-userns',
      '--ro-bind', '/usr/bin/true', '/true', '--ro-bind', '/lib64/ld-linux-x86-64.so.2', '/lib64/ld-linux-x86-64.so.2',
      '--ro-bind', '/lib/x86_64-linux-gnu/libc.so.6', '/lib/x86_64-linux-gnu/libc.so.6', '--', '/true']).then(() => true, () => false);
  if (!usable) {
    await assert.rejects(sandboxSession(options), /untrusted|sandbox|ENOENT|requires Linux/i);
    t.diagnostic('Required OpenCode helpers/platform or trusted bwrap namespace support unavailable; checked refusal.');
    return;
  }
  const original = process.env.OCTOPUS_ISOLATION_WITNESS;
  process.env.OCTOPUS_ISOLATION_WITNESS = 'host-only';
  t.after(() => { if (original === undefined) delete process.env.OCTOPUS_ISOLATION_WITNESS; else process.env.OCTOPUS_ISOLATION_WITNESS = original; });
  assert.equal((await sandboxSession(options)).thread, 'witness');
  await writeFile(join(dir, 'README.md'), 'projected\n');
  await writeFile(join(dir, '.env'), 'private');
  const workspace = await open(dir);
  try {
    const answer = await sandboxSession({ ...options, workspace, model, prompt: 'offline witness', instructions: 'turn-specific rule' });
    assert.equal(answer.answer, 'isolated');
    assert.equal(await readFile(join(dir, 'README.md'), 'utf8'), 'projected\n');
  } finally { await workspace.close(); }
});
