import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit';
import { TeamRouter } from '../src/adapter/dsh/runtime.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import type { SandboxSession } from '../src/adapter/engines/opencode/sandbox.ts';
import { PassThrough, Writable } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { test } from 'node:test';
import { ToolStep, NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { startLocalAgentCapabilityBridge, startOpenCodeProbeBridge } from '../src/adapter/dsh/local-agent-bridge.ts';
import { alpha4Coverage, alpha4ToolsModule, hostPackageSources } from '../src/adapter/dsh/reviewed-coverage.ts';
import { createOpenCodeAdapter } from '../src/adapter/agents/opencode-adapter.ts';
import { exchange } from '../src/adapter/engines/opencode/acp.ts';
import { sandboxMcpUrl } from '../src/adapter/engines/opencode/mcp.ts';
import { zenConfig } from '../src/adapter/engines/opencode/zen.ts';
import { freeMetadataCatalog } from './fixtures/opencode-catalog.ts';
import { NativeHarness } from './helpers.ts';
import { memoryNetwork } from './fixtures/bridge-network.ts';

const model = 'opencode/big-pickle';
const testPolicy = { enabled: true, readOnlyHelpers: true, skills: true, mnemonReadOnly: true,
  allowWhitelistInReadOnly: true, allowedTools: ['team_task_get', 'team_task_list', 'mnemon_remember', 'unverified', 'local_agent_delegate'] };

function queryTool(name: string, execute: (signal: AbortSignal) => Promise<string>) {
  return defineTool({ name, description: name, parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    execute: (_args, exec) => execute(exec.signal) });
}

test('scoped turn grant lists selected definitions, rejects forged methods and aborts only the notified request', async t => {
  const host = await NativeHarness.create();
  t.after(() => host.close());
  const owner = await host.lead();
  const net = memoryNetwork(t);
  const entered = Promise.withResolvers<AbortSignal>();
  const tool = queryTool('team_task_list', async signal => {
    entered.resolve(signal);
    await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }));
    return 'stopped';
  });
  owner.ctx.tools.register(tool);
  for (const name of ['unverified', 'mnemon_remember']) owner.ctx.tools.register(queryTool(name, async () => assert.fail(name)));
  const options = { ctx: host.ctx, agent: owner, originatingStep: ToolStep.capture(host.ctx.tools, owner), readOnlyRun: true, policy: testPolicy, openCodeAuthorized: def => def === tool } as const;
  const bridge = await startLocalAgentCapabilityBridge(options);
  t.after(() => bridge.dispose());
  const grant = bridge.openCode!;
  const signal = AbortSignal.timeout(10000);
  const close = await grant.openSocket(host.directory, signal);
  assert.deepEqual(grant.toolNames, ['team_task_list']);
  assert.deepEqual(bridge.skillReadRoots, []);
  assert.throws(() => bridge.toAcpMcpServer({ preferHttp: true }), /no reusable/);
  const init = { jsonrpc: '2.0', method: 'initialize', id: 1 };
  const port = Number(new URL(bridge.url).port);
  assert.equal((await net.post(init, { port })).status, 401);
  assert.equal((await net.post(init, { headers: { authorization: 'wrong' } })).status, 403);
  assert.equal((await net.post(init, { path: 'http://localhost:1234/mcp' })).status, 403);
  assert.equal((await net.post(init)).status, 200);
  const token = net.credentials.at(-1)!;
  assert.match(token, /^Bearer [0-9a-f]{64}$/);
  assert.ok(!bridge.buildCapabilityPromptSupplement().includes(token.slice(7)));
  const listed = await net.rpc('tools/list', 2);
  assert.deepEqual(listed.value.result.tools.map(v => v.name), grant.toolNames);
  await grant.waitUntilReady(signal);
  grant.beginPrompt();
  for (const name of ['mnemon_remember', 'skill', 'web_fetch', 'read_image', 'dsh_call_tool', 'local_agent_delegate', 'unverified'])
    assert.equal((await net.rpc('tools/call', 3, { name })).value.result.isError, true);
  const call = net.rpc('tools/call', '4', { name: tool.name });
  const running = await entered.promise;
  await net.rpc('notifications/cancelled', undefined, { requestId: 4 });
  assert.equal(running.aborted, false);
  assert.equal((await net.rpc('notifications/cancelled', undefined, { requestId: '4' })).status, 202);
  assert.equal(running.aborted, true);
  await call;
  assert.throws(() => grant.assertSucceeded(), /denied/);
  await close();
  assert.equal((await net.post(init, { port, headers: { authorization: token } })).status, 401);
  await assert.rejects(grant.openSocket(host.directory, signal), /unavailable/);
  await bridge.dispose();
  assert.equal(net.servers.size, 0);
  const next = await startLocalAgentCapabilityBridge(options);
  t.after(() => next.dispose());
  assert.equal((await net.post(init, { port: Number(new URL(next.url).port), headers: { authorization: token } })).status, 401);
});

test('empty and program-only owner views never consult the unscoped tool registry', async t => {
  memoryNetwork(t);
  const host = await NativeHarness.create();
  t.after(() => host.close());
  const owner = await host.lead();
  const unscoped = queryTool('team_task_list', async () => 'hidden');
  host.ctx.tools.register(unscoped);
  for (const scoped of [[], [queryTool('run_code', async () => '')]]) {
    const step = ToolStep.capture({ getAll(scope) { assert.equal(scope, owner); return scoped; } }, owner);
    await assert.rejects(startLocalAgentCapabilityBridge({ ctx: host.ctx, agent: owner, originatingStep: step,
      policy: testPolicy, readOnlyRun: true, openCodeAuthorized: def => def === unscoped }), /no selected and authorized/);
  }
});

test('alpha.4 provenance admits mounted Team queries, rejects a scoped same-name replacement and honors agent restriction', async t => {
  const host = await NativeHarness.create();
  t.after(() => host.close());
  const agent = await host.lead();
  const coverage = alpha4Coverage(host.ctx);
  const shadow = queryTool('team_task_get', async () => assert.fail('shadow executed'));
  assert.equal(coverage.ownsTeamQuery!(agent, shadow), false);
  let pkg;
  for (const req of hostPackageSources(host.ctx)) {
    try { pkg = req('@deepseek-ai/dsh-tool-agent-team'); break; } catch { /* optional DSH installation */ }
  }
  if (!pkg) return t.skip('Set DSH_INSTALL_DIR to a DSH alpha.4 installation to exercise the shipped Team plugin');
  const fiber = await host.ctx.plugin(pkg);
  t.after(() => fiber.dispose());
  const def = host.ctx.tools.get('team_task_list', agent)!;
  assert.ok(def);
  assert.equal(coverage.ownsTeamQuery!(agent, def), true);
  const get = host.ctx.tools.get('team_task_get', agent)!;
  assert.equal(coverage.ownsTeamQuery!(agent, get), true);
  const remove = agent.ctx.tools.register(shadow);
  assert.equal(coverage.ownsTeamQuery!(agent, shadow), false);
  assert.equal(coverage.ownsTeamQuery!(agent, get), false);
  remove();
  agent.ctx.tools.restrict({ deny: ['team_task_list'] });
  assert.equal(coverage.ownsTeamQuery!(agent, def), false);
});

test('official Team mount scope and lifetime follow the host ToolsService across module graphs', async t => {
  const host = await NativeHarness.create();
  t.after(() => host.close());
  const owner = await host.lead('owner');
  const other = await host.lead('other');
  const hostReq = alpha4ToolsModule(host.ctx)!;
  let teamReq;
  for (const source of hostPackageSources(host.ctx)) {
    try { teamReq = createRequire(source.resolve('@deepseek-ai/dsh-tool-agent-team')); break; } catch { /* optional package */ }
  }
  if (!teamReq) return t.skip('Set DSH_INSTALL_DIR to exercise the official Team package');
  const pkg = teamReq('@deepseek-ai/dsh-tool-agent-team');
  const owns = alpha4Coverage(host.ctx).ownsTeamQuery!;
  const mounted = await other.ctx.plugin(pkg);
  const otherTool = host.ctx.tools.get('team_task_get', other)!;
  assert.equal(owns(other, otherTool), true);
  const replacement = queryTool('team_task_get', async () => assert.fail('unrelated registry'));
  const registry = new NativeToolRegistry();
  registry.register(replacement);
  const remove = host.ctx.tools.include(registry);
  assert.equal(host.ctx.tools.get(replacement.name, owner), replacement);
  assert.equal(owns(owner, replacement), false);
  remove();
  const global = await host.ctx.plugin(pkg);
  const globalTool = host.ctx.tools.get('team_task_get', owner)!;
  assert.equal(owns(owner, globalTool), true);
  assert.equal(owns(other, otherTool), false, 'two applicable Team mounts');
  await global.dispose();
  assert.equal(owns(owner, globalTool), false);
  assert.equal(owns(other, otherTool), true);
  await mounted.dispose();
  const renewed = await other.ctx.plugin(pkg);
  const newTool = host.ctx.tools.get('team_task_get', other)!;
  assert.notEqual(otherTool, newTool);
  assert.equal(owns(other, otherTool), false);
  assert.equal(owns(other, newTool), true);
  const alternateRoot = new (class extends NativeToolRegistry {})();
  other.ctx.tools.setRoot(alternateRoot);
  assert.equal(host.ctx.tools.get('team_task_get', other), newTool);
  assert.equal(owns(other, newTool), false, 'a different root cannot attest the same definition');
  await renewed.dispose();

  const foreign = teamReq('@deepseek-ai/dsh-scope');
  if (foreign.scopeOf !== hostReq('@deepseek-ai/dsh-scope').scopeOf) {
    t.diagnostic('Exercised distinct installed-Team and host scope module identities');
    const foreignScope = foreign.createScope(host.ctx, other);
    try {
      const mixed = await foreignScope.ctx.plugin(pkg);
      const candidate = host.ctx.tools.get('team_task_get', owner);
      assert.ok(candidate, 'the host interprets the foreign tag as unscoped');
      assert.equal(owns(owner, candidate), false);
      await mixed.dispose();
    } finally { await foreignScope.dispose(); }
  }
});

function acpFixture(net: ReturnType<typeof memoryNetwork>, directory: string) {
  const sessions: { method: string; tools: string[]; token?: string; prompts: number; toolReply?: string }[] = [];
  let behavior: 'ready' | 'no-list' | 'no-http' | 'denied' = 'ready';
  async function session(input: SandboxSession) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const close = await input.mcp?.openSocket(directory, input.signal);
    const record: typeof sessions[number] = { method: '', tools: [], prompts: 0 };
    sessions.push(record);
    const message = (body: unknown) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body as object }) + '\n');
    const configOptions = [{ id: 'model', type: 'select', currentValue: model, options: [{ value: model }] }];
    const sessionId = 'fixture-thread';
    async function handle(line: string) {
      const { id, method, params } = JSON.parse(line);
      let result;
      if (method === 'initialize') {
        result = { protocolVersion: 1, agentInfo: { version: '2.5.1' }, agentCapabilities: {
          loadSession: true, mcpCapabilities: { http: behavior !== 'no-http' } } };
      } else if (method === 'session/new' || method === 'session/load') {
        record.method = method;
        if (method === 'session/load') assert.equal(params.sessionId, sessionId);
        if (input.mcp) {
          assert.deepEqual(params.mcpServers, [{ type: 'http', name: input.mcp.serverName, url: sandboxMcpUrl, headers: [] }]);
          assert.equal((await net.rpc('initialize', 1)).status, 200);
          record.token = net.credentials.at(-1);
          if (behavior !== 'no-list') {
            const reply = await net.rpc('tools/list', 2);
            record.tools = reply.value.result.tools.map(t => t.name);
          }
        } else assert.deepEqual(params.mcpServers, []);
        result = { sessionId, configOptions };
      } else if (method === 'session/set_config_option') {
        assert.equal(params.value, model);
        result = { configOptions };
      } else if (method === 'session/prompt') {
        record.prompts++;
        assert.equal(input.prompt !== undefined, true);
        let answer = 'text';
        if (input.mcp) {
          assert.ok(!JSON.stringify([params, input.instructions]).includes(record.token!.slice(7)));
          const name = behavior === 'denied' ? 'mnemon_remember' : record.tools[0];
          const reply = await net.rpc('tools/call', 3, { name, arguments: name === 'team_task_get' ? { task_id: 'task-1' } : {} });
          answer = record.toolReply = reply.value?.result?.content[0]?.text ?? 'MCP access refused';
        }
        message({ method: 'session/update', params: { sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } } } });
        result = { stopReason: 'end_turn' };
      } else assert.fail(method);
      message({ id, result });
    }
    const stdin = new Writable({ write(line, _encoding, done) {
      // ACP updates and replies arrive after completing the client write.
      queueMicrotask(() => { handle(String(line)).then(() => done(), done); });
    } });
    const peer = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
    try { return await exchange(peer as ChildProcessWithoutNullStreams, input.signal, input); }
    finally { await close?.(); stdin.destroy(); stdout.destroy(); stderr.destroy(); }
  }
  return { session, sessions, setBehavior(value: typeof behavior) { behavior = value; } };
}

test('no-prompt probe advertises HTTP only after successful separate sandbox enumeration', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-mcp-probe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const net = memoryNetwork(t);
  const peer = acpFixture(net, dir);
  const adapter = createOpenCodeAdapter(dir, peer.session);
  const entry = { enabled: true, command: process.execPath };
  assert.deepEqual((await adapter.probe(entry)).manifest?.supportsMcpBridge, ['http']);
  peer.setBehavior('no-list');
  const partial = await adapter.probe(entry);
  assert.equal(partial.available, true);
  assert.equal(partial.declared?.httpMcp, true);
  assert.equal(partial.verifiedMcpBridge, undefined);
  assert.deepEqual(partial.manifest?.supportsMcpBridge, []);
  peer.setBehavior('no-http');
  const plain = await adapter.probe(entry);
  assert.equal(plain.available, true);
  assert.equal(plain.declared?.httpMcp, false);
  assert.deepEqual(plain.manifest?.supportsMcpBridge, []);
  assert.equal(net.servers.size, 0);
  assert.equal(peer.sessions.length, 5);
  assert.ok(peer.sessions.every(s => !s.prompts));
});

test('registered delegate and native DSH guards on fresh and loaded OpenCode turns', async t => {
  const host = await NativeHarness.create({}, true, { mountRouter: false });
  t.after(() => host.close());
  let pkg;
  for (const req of hostPackageSources(host.ctx)) {
    try { pkg = req('@deepseek-ai/dsh-tool-agent-team'); break; } catch { /* optional peer */ }
  }
  if (!pkg) return t.skip('Set DSH_INSTALL_DIR to exercise the real alpha.4 Team tools');
  const fiber = await host.ctx.plugin(pkg);
  t.after(() => fiber.dispose());
  const routing = createDefaultRoutingConfig();
  const cfg = routing.localAgents = createDefaultLocalAgentsConfig();
  cfg.hostCapabilities = { ...testPolicy, allowedTools: ['team_task_list', 'team_task_get', 'mnemon_remember', 'unverified'] };
  cfg.agents.opencode = { enabled: true, command: process.execPath };
  const config = createVolatile(routing);
  const router = new TeamRouter(host.ctx, { routing: config, stateDir: host.directory } as never);
  const net = memoryNetwork(t);
  const peer = acpFixture(net, host.directory);
  const adapter = createOpenCodeAdapter(host.directory, peer.session);
  const registry = router.localAgents.discovery.adapterRegistry;
  for (const id of ['codex', 'agy'])
    t.mock.method(registry.get(id), 'probe', async () => ({ id, enabled: true, available: false, models: [] }));
  t.mock.method(registry.get('opencode'), 'probe', adapter.probe);
  t.mock.method(registry.get('opencode'), 'executeTurn', adapter.executeTurn);
  await router.start();
  t.after(() => router.stop());
  const owner = await host.lead();
  await host.ctx.agentTeams.createTask(owner, { subject: 'fixture challenge', description: 'offline' }, host.signals.signal);
  owner.ctx.tools.register(queryTool('unverified', async () => assert.fail('unverified')));
  const args = { agent: 'opencode', category: 'code-review', description: 'Inspect', prompt: 'Inspect',
    run_in_background: false, constraints: { requiresMcpBridge: true } };
  let sequence = 0;
  async function dispatch(extra = {}, toolStep: ToolStep | null = ToolStep.capture(host.ctx.tools, owner)) {
    const id = ToolCallId('offline-opencode-' + ++sequence);
    const batch = await host.ctx.tools.execute({ agent: owner, ...(toolStep && { toolStep }), signal: host.signals.signal,
      calls: [{ type: 'tool-call', name: 'local_agent_delegate', id, arguments: JSON.stringify({ ...args, ...extra }) }] });
    const result = batch.results.find(entry => entry.callId === id)!.result;
    if (result.isError) throw new Error(result.error.message);
    return result.value as { runId: string; response: string; evidence: { resumedVia?: string; openCodeGrant?: unknown } };
  }
  const delegateOnly = ToolStep.capture({ getAll: () => [host.ctx.tools.get('local_agent_delegate', owner)!] }, owner);
  await assert.rejects(dispatch({}, null), /original tool step/);
  await assert.rejects(dispatch({}, delegateOnly), /no selected and authorized/);
  await assert.rejects(host.tool(owner, 'local_agent_delegate', args), /original tool step/);
  for (const binding of [{}, { sessionId: String(owner.id) }]) {
    const ui = await router.localAgents.startRunFromUi({ ...args, ...binding, requiresMcpBridge: true });
    assert.equal(ui.ok, false);
    assert.match(ui.error, /owning session/);
  }
  assert.ok(peer.sessions.every(s => !s.prompts));
  const uiText = await router.localAgents.startRunFromUi({ agent: 'opencode', category: args.category, prompt: 'Plain text' });
  assert.ok(uiText.ok, JSON.stringify(uiText));
  for (let i = 0; i < 100 && !router.localAgents.tracker.turnResult(uiText.runId, 1); i++) await delay(20);
  assert.equal(router.localAgents.tracker.turnResult(uiText.runId, 1)?.response, 'text');
  assert.deepEqual(peer.sessions.at(-1)?.tools, []);
  const other = await host.lead('separate-owner');
  await assert.rejects(dispatch({}, ToolStep.capture(host.ctx.tools, other)), /original tool step/);
  const listOnly = ToolStep.capture({ getAll: () => host.ctx.tools.getAll(owner).filter(def => def.name !== 'team_task_get') }, owner);
  const first = await dispatch({}, listOnly);
  assert.match(first.response, /fixture challenge/);
  const resume = { resume_run_id: first.runId };
  const fromSource = await router.localAgents.startRunFromUi({ ...args, sourceRunId: first.runId, requiresMcpBridge: true });
  assert.equal(fromSource.ok, false);
  assert.match(fromSource.error, /owning session/);
  cfg.hostCapabilities.allowedTools = ['team_task_get'];
  updateVolatile(config, createVolatile(routing));
  await assert.rejects(dispatch(resume, null), /original tool step/);
  await assert.rejects(dispatch(resume, delegateOnly), /no selected and authorized/);
  const uiResume = await router.localAgents.resumeRunFromUi(first.runId, 'inspect', { constraints: { requiresMcpBridge: true } });
  assert.equal(uiResume.ok, false);
  const next = await dispatch(resume);
  assert.match(next.response, /fixture challenge/);
  assert.equal(next.evidence.resumedVia, 'load');
  const executed = peer.sessions.filter(s => s.prompts && s.token);
  assert.deepEqual(executed.map(s => [s.method, s.tools]), [
    ['session/new', ['team_task_list']], ['session/load', ['team_task_get']],
  ]);
  assert.notEqual(executed[0].token, executed[1].token);
  const plain = await dispatch({ ...resume, constraints: {} });
  assert.equal(plain.response, 'text');
  assert.deepEqual([first, next, plain].map(r => r.evidence.openCodeGrant), [
    { teamQueries: ['team_task_list'], skillSent: false }, { teamQueries: ['team_task_get'], skillSent: false },
    { teamQueries: [], skillSent: false },
  ]);
  assert.deepEqual(peer.sessions.at(-1)?.tools, []);
  assert.equal(net.servers.size, 0);

  // The managed Team route starts a background local delegation with the outer
  // step still attached. Its accepted receipt and terminal result are separate.
  routing.scenarioRoutes = { 'code-review': { primary: { channel: 'local', agent: 'opencode', model } } };
  updateVolatile(config, createVolatile(routing));
  const routedArgs = { category: args.category, prompt: args.prompt, description: args.description,
    workload: 'repository-code', depth: 'routine', constraints: args.constraints };
  const route = async (step: ToolStep) => {
    const batch = await host.ctx.tools.execute({ agent: owner, toolStep: step, signal: host.signals.signal,
      calls: [{ type: 'tool-call', name: 'smart_subagent', id: ToolCallId('route-' + ++sequence), arguments: JSON.stringify(routedArgs) }] });
    return batch.results[0]!.result;
  };
  const fullStep = ToolStep.capture(host.ctx.tools, owner);
  const limited = ToolStep.capture({ getAll: () => fullStep.declarations.filter(d => d.name !== 'team_task_get') }, owner);
  assert.equal((await route(limited)).isError, true);
  const receipt = await route(fullStep);
  assert.equal(receipt.isError, false, JSON.stringify(receipt));
  assert.equal(receipt.value.channel, 'local');
  for (let i = 0; i < 100 && !router.localAgents.tracker.turnResult(receipt.value.runId, 1); i++) await delay(20);
  const terminal = router.localAgents.tracker.turnResult(receipt.value.runId, 1);
  assert.equal(terminal?.status, 'completed', JSON.stringify(terminal));
  assert.deepEqual(terminal.evidence?.openCodeGrant, { teamQueries: ['team_task_get'], skillSent: false });
  assert.match(terminal.response, /fixture challenge/);
  assert.equal(peer.sessions.at(-1)?.method, 'session/new');

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const removeDelay = owner.ctx.on('tools/post-execute', async (exec, result, next) => {
    if (exec.name === 'team_task_get') {
      assert.match(JSON.stringify(result.content), /fixture challenge/);
      entered.resolve();
      await release.promise;
    }
    return next();
  });
  const inFlight = dispatch(resume);
  try {
    await Promise.race([entered.promise, inFlight.then(() => assert.fail('host result was not held'))]);
    cfg.hostCapabilities.allowedTools = [];
    updateVolatile(config, createVolatile(routing));
    release.resolve();
    await assert.rejects(inFlight, /denied or failed/);
    assert.equal(peer.sessions.at(-1)?.toolReply, 'MCP access refused');
  } finally {
    release.resolve();
    removeDelay();
    cfg.hostCapabilities.allowedTools = ['team_task_get'];
    updateVolatile(config, createVolatile(routing));
  }

  const removeGuard = owner.ctx.tools.guard(call => call.name === 'team_task_get' ? 'fixture host denial' : undefined);
  await assert.rejects(dispatch(resume), /denied or failed/);
  removeGuard();
  assert.equal(net.servers.size, 0);
  peer.setBehavior('no-list');
  await assert.rejects(dispatch(resume), /handshake failed/);
  assert.equal(peer.sessions.at(-1)?.prompts, 0);
  peer.setBehavior('ready');
  const beforeRestriction = ToolStep.capture(host.ctx.tools, owner);
  const hide = owner.ctx.tools.restrict({ deny: ['team_task_get'] });
  await assert.rejects(dispatch(resume, beforeRestriction), /no selected and authorized/);
  hide();
  await assert.rejects(dispatch({ cwd: join(host.directory, '..') }), /outside the owning session workspace/);
  const externalLink = join(host.directory, 'external-project');
  await symlink(join(host.directory, '..'), externalLink);
  await assert.rejects(dispatch({ cwd: externalLink }), /outside the owning session workspace/);
  await assert.rejects(dispatch({ read_paths: ['/outside/private'] }), /external read paths/);
  cfg.hostCapabilities.allowWhitelistInReadOnly = false;
  updateVolatile(config, createVolatile(routing));
  await assert.rejects(dispatch(), /no selected read-only/);
  cfg.hostCapabilities.enabled = false;
  updateVolatile(config, createVolatile(routing));
  await assert.rejects(dispatch(), /disabled in settings/);
  await assert.rejects(dispatch(resume), /disabled in settings/);
  assert.equal((await dispatch({ ...resume, constraints: {} })).response, 'text');
  assert.equal(net.servers.size, 0);
});

test('turn cancellation and deadline revoke the credential and abort a still-running DSH tool', { timeout: 8000 }, async t => {
  const host = await NativeHarness.create();
  t.after(() => host.close());
  const owner = await host.lead();
  const net = memoryNetwork(t);
  for (const timeout of [false, true]) {
    const entered = Promise.withResolvers<AbortSignal>();
    const finished = Promise.withResolvers<void>();
    const tool = queryTool('team_task_list', async signal => {
      entered.resolve(signal);
      await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }));
      finished.resolve();
      return 'stopped';
    });
    const remove = owner.ctx.tools.register(tool);
    const bridge = await startLocalAgentCapabilityBridge({ ctx: host.ctx, agent: owner, policy: testPolicy,
      originatingStep: ToolStep.capture(host.ctx.tools, owner), readOnlyRun: true, openCodeAuthorized: def => def === tool });
    const controller = new AbortController();
    const signal = timeout ? AbortSignal.timeout(300) : controller.signal;
    try {
      const grant = bridge.openCode!;
      await grant.openSocket(host.directory, signal);
      await net.rpc('initialize', 1);
      await net.rpc('tools/list', 2);
      await grant.waitUntilReady(signal);
      grant.beginPrompt();
      const token = net.credentials.at(-1);
      const call = net.rpc('tools/call', 3, { name: tool.name }).catch(() => undefined);
      const running = await entered.promise;
      if (!timeout) controller.abort();
      await finished.promise;
      assert.ok(running.aborted);
      const old = await net.post({ jsonrpc: '2.0', id: 4, method: 'tools/list' },
        { port: Number(new URL(bridge.url).port), headers: { authorization: token! } });
      assert.equal(old.status, 401);
      await call;
    } finally { await bridge.dispose(); remove(); }
    assert.equal(net.servers.size, 0);
  }
});

for (const phase of ['approval', 'wrapper', 'body', 'post-result'] as const) {
  test('withdrawn OpenCode grant during ' + phase + ' cannot return board data', { timeout: 5000 }, async t => {
    const host = await NativeHarness.create();
    t.after(() => host.close());
    const owner = await host.lead();
    const net = memoryNetwork(t);
    const pending = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let allowed = true;
    let executions = 0;
    let bodySignal: AbortSignal | undefined;
    const privateValue = 'fixture-only withheld result';
    const pause = () => { pending.resolve(); return release.promise; };
    const tool = queryTool('team_task_list', async signal => {
      executions++;
      bodySignal = signal;
      if (phase === 'body') await pause();
      return privateValue;
    });
    owner.ctx.tools.register(tool);
    if (phase === 'approval') {
      host.ctx.on('tools/pre-execute', (exec, next) => exec.name === tool.name ? Promise.resolve({ kind: 'ask' }) : next());
      host.fibers.push(await host.ctx.plugin(ctx => ctx.provide('approval', { async request() {
        await pause();
        return 'allowed-once';
      } } as never)));
    }
    if (phase === 'wrapper') host.ctx.on('tools/execute', async (exec, next) => {
      if (exec.name === tool.name) await pause();
      return next();
    });
    if (phase === 'post-result') host.ctx.on('tools/post-execute', async (exec, _result, next) => {
      if (exec.name === tool.name) await pause();
      return next();
    });
    const step = ToolStep.capture(host.ctx.tools, owner);
    const effectLabels = () => host.ctx.fiber.getEffects().map(e => e.label).filter(label =>
      ['ctx.on("tools/change")', 'ctx.on("loader/volatile-update")', 'ctx.on("agent/disposed")', 'ctx.on("session/event")', 'tools.guard()'].includes(label)).sort();
    const originalEffects = effectLabels();
    let checks = 0;
    const bridge = await startLocalAgentCapabilityBridge({ ctx: host.ctx, agent: owner, originatingStep: step,
      policy: testPolicy, readOnlyRun: true, openCodeAuthorized: def => { checks++; return allowed && def === tool; } });
    try {
      const grant = bridge.openCode!;
      const signal = AbortSignal.timeout(4000);
      await grant.openSocket(host.directory, signal);
      await net.rpc('initialize', 1);
      await net.rpc('tools/list', 2);
      await grant.waitUntilReady(signal);
      assert.equal(effectLabels().length, originalEffects.length + 4);
      grant.beginPrompt();
      const query = { jsonrpc: '2.0', method: 'tools/call', id: 3, params: { name: tool.name } };
      const endpoint = phase === 'post-result'
        ? { port: Number(new URL(bridge.url).port), headers: { authorization: net.credentials.at(-1)! } } : {};
      const call = net.post(query, endpoint).catch(() => ({ status: 0, value: undefined }));
      await pending.promise;
      allowed = false;
      if (phase === 'body') {
        host.ctx.emit('loader/volatile-update', []);
        assert.equal(bodySignal!.aborted, true);
      }
      // The other cases deliberately omit an event, exercising the body and delivery checks independently.
      release.resolve();
      const response = await call;
      assert.doesNotMatch(JSON.stringify(response), new RegExp(privateValue));
      if (phase === 'post-result') {
        assert.equal(response.status, 200);
        assert.equal(response.value.result.isError, true);
        allowed = true;
        const retry = await net.post({ ...query, id: 4 }, endpoint);
        assert.equal(retry.value.result.isError, true);
      } else assert.ok(response.status !== 200 || response.value.result.isError);
      assert.equal(executions, phase === 'body' || phase === 'post-result' ? 1 : 0);
      assert.throws(() => grant.assertSucceeded(), /denied or failed/);
    } finally { release.resolve(); await bridge.dispose(); }
    assert.deepEqual(effectLabels(), originalEffects, 'all change listeners removed; no guard left registered');
    const afterCleanup = checks;
    host.ctx.emit('loader/volatile-update', []);
    host.ctx.emit('tools/change');
    assert.equal(checks, afterCleanup);
  });
}

test('Unix MCP socket delivers a real HTTP tools/list when the kernel allows local listeners', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'oc-sock-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  try {
    const bridge = await startOpenCodeProbeBridge();
    try {
      const signal = AbortSignal.timeout(4000);
      const grant = bridge.openCode!;
      await grant.openSocket(dir, signal);
      for (const method of ['initialize', 'tools/list']) {
        const result = await new Promise<string>((resolve, reject) => {
          const req = request({ socketPath: join(dir, 'mcp.sock'), path: '/mcp', method: 'POST' }, res => {
            let body = '';
            res.setEncoding('utf8').on('data', part => { body += part; });
            res.on('end', () => resolve(body));
          });
          req.on('error', reject).end(JSON.stringify({ jsonrpc: '2.0', id: 1, method }));
        });
        if (method === 'tools/list') assert.equal(JSON.parse(result).result.tools[0].name, 'probe');
      }
      await grant.waitUntilReady(signal);
    } finally { await bridge.dispose(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    t.skip('OS denied local listener creation (EPERM)');
  }
});

test('existing AGY HTTP and Codex stdio configurations retain their shared whitelist gateway', async t => {
  const net = memoryNetwork(t);
  const bridge = await startLocalAgentCapabilityBridge({
    policy: { ...testPolicy, allowedTools: ['unverified'] }, readOnlyRun: true,
    listTools: () => ['skill', 'unverified'].map(name => ({ name, description: name, inputSchema: { type: 'object' } })),
    callTool: async name => ({ content: [{ type: 'text', text: name }], isError: false }),
  });
  try {
    assert.equal(bridge.openCode, undefined);
    const http = bridge.toAcpMcpServer({ preferHttp: true });
    assert.ok('url' in http);
    const codex = bridge.toCodexServerConfig();
    const env = codex.env as Record<string, string>;
    assert.equal(env.DSH_OCTOPUS_MCP_URL, http.url);
    assert.equal('Bearer ' + env.DSH_OCTOPUS_MCP_TOKEN, http.headers[0].value);
    const options = { port: Number(new URL(http.url).port), headers: { authorization: http.headers[0].value } };
    const listed = await net.post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, options);
    assert.deepEqual(listed.value.result.tools.map(t => t.name), ['skill', 'dsh_discover_tools', 'dsh_call_tool']);
    const called = await net.post({ jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'dsh_call_tool', arguments: { name: 'unverified' } } }, options);
    assert.deepEqual(called.value.result, { content: [{ type: 'text', text: 'unverified' }], isError: false });
  } finally { await bridge.dispose(); }
});

test('dynamic keyless and historical named Zen free models use Team queries with effort while blocking tools=false and keeping Zen keys isolated', async t => {
  const host = await NativeHarness.create({}, true, { mountRouter: false });
  t.after(() => host.close());
  let pkg;
  for (const req of hostPackageSources(host.ctx)) {
    try { pkg = req('@deepseek-ai/dsh-tool-agent-team'); break; } catch { /* optional peer */ }
  }
  if (!pkg) return t.skip('Set DSH_INSTALL_DIR to exercise the real alpha.4 Team tools');
  const fiber = await host.ctx.plugin(pkg);
  t.after(() => fiber.dispose());
  const routing = createDefaultRoutingConfig();
  const cfg = routing.localAgents = createDefaultLocalAgentsConfig();
  cfg.hostCapabilities = { ...testPolicy, allowedTools: ['team_task_list', 'team_task_get'] };
  cfg.agents.opencode = { enabled: true, command: process.execPath };
  const net = memoryNetwork(t);
  const keylessModel = 'opencode/new-3.5';
  const noToolsModel = 'opencode/deepseek-v4.1-flash-free';
  const zenModel = 'opencode/big-pickle';
  const zenAccountId = 'oc-' + 'd'.repeat(32);
  const syntheticZenKey = 'sk-synthetic-zen-secret-123456';
  const modelOptions = [keylessModel, noToolsModel, zenModel].map(value => ({ value }));
  const effortOptions = [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'default', name: 'Default' }];
  const accountConfigs: unknown[] = [];
  const session = async (input: SandboxSession, zenSecret?: string) => {
    if (zenSecret && input.mcp) {
      const cfgOut = zenConfig(input.model!, zenSecret, input.mcp, input.selection, input.effort);
      accountConfigs.push(cfgOut);
      assert.deepEqual(cfgOut.policies.filter(p => p.action === 'tool.use'), [
        { action: 'tool.use', resource: '*', effect: 'deny' },
        { action: 'tool.use', resource: 'dsh_octopus_team_task_get:*', effect: 'allow' },
      ]);
      assert.deepEqual(cfgOut.permissions, [
        { action: '*', resource: '*', effect: 'deny' },
        { action: 'dsh_octopus_team_task_get', resource: '*', effect: 'allow' },
      ]);
    }
    const close = await input.mcp?.openSocket(host.directory, input.signal);
    const stdout = new PassThrough(), stderr = new PassThrough();
    const sessionId = 'dyn-mcp-thread';
    const currentModel = input.model ?? keylessModel;
    async function handle(line: string) {
      const { id, method, params } = JSON.parse(line);
      const send = (data: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
      if (method === 'initialize') {
        return send({ id, result: { protocolVersion: 1, agentInfo: { version: '2.5.1' },
          agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } } });
      }
      if (method === 'session/new') {
        if (input.mcp) {
          assert.equal((await net.rpc('initialize', 1)).status, 200);
          await net.rpc('tools/list', 2);
        }
        return send({ id, result: { sessionId, configOptions: [{ id: 'model', type: 'select', currentValue: keylessModel, options: modelOptions }] } });
      }
      if (method === 'session/set_config_option') {
        if (params.configId === 'model') {
          return send({ id, result: { configOptions: [
            { id: 'model', type: 'select', currentValue: currentModel, options: modelOptions },
            { id: 'effort', type: 'select', currentValue: 'default', options: effortOptions },
          ] } });
        }
        return send({ id, result: { configOptions: [
          { id: 'model', type: 'select', currentValue: currentModel, options: modelOptions },
          { id: 'effort', type: 'select', currentValue: params.value, options: effortOptions },
        ] } });
      }
      if (method === 'session/prompt') {
        let answer = 'plain';
        if (input.mcp) {
          const toolName = input.mcp.toolNames[0]!;
          const reply = await net.rpc('tools/call', 3, {
            name: toolName,
            arguments: toolName === 'team_task_get' ? { task_id: 'task-1' } : {},
          });
          assert.equal(reply.value.result.isError, false);
          answer = reply.value.result.content[0].text;
        }
        stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update',
          params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } } } }) + '\n');
        return send({ id, result: { stopReason: 'end_turn' } });
      }
      assert.fail(method);
    }
    const stdin = new Writable({ write(line, _encoding, done) {
      queueMicrotask(() => { handle(String(line)).then(() => done(), done); });
    } });
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
    try {
      const result = await exchange(child as unknown as ChildProcessWithoutNullStreams, input.signal, input, zenSecret);
      if (!input.catalogProbe) return result;
      return {
        ...result,
        keylessCatalog: freeMetadataCatalog(
          { id: 'new-3.5', efforts: ['low', 'high'], capabilities: { input: ['text'], tools: true } },
          { id: 'deepseek-v4.1-flash-free', efforts: ['high'], capabilities: { input: ['text'], tools: false } },
        ),
        zenCatalog: freeMetadataCatalog(
          { id: 'big-pickle', efforts: ['high'], capabilities: { input: ['text'], tools: true } },
          { id: 'zen-only', efforts: ['high'], capabilities: { input: ['text'], tools: true } },
        ),
      };
    } finally { await close?.(); stdin.destroy(); stdout.destroy(); stderr.destroy(); }
  };
  const router = new TeamRouter(host.ctx, { routing: createVolatile(routing), stateDir: host.directory } as never);
  const adapter = createOpenCodeAdapter(host.directory, session, {
    async run(_acc, input) { return await session(input, syntheticZenKey); },
  }, async () => [{ accountId: zenAccountId, label: 'Zen Team', enabled: true, explicitOnly: true }]);
  const registry = router.localAgents.discovery.adapterRegistry;
  for (const id of ['codex', 'agy']) t.mock.method(registry.get(id), 'probe', async () => ({ id, enabled: false, available: false, models: [] }));
  t.mock.method(registry.get('opencode'), 'probe', adapter.probe);
  t.mock.method(registry.get('opencode'), 'executeTurn', adapter.executeTurn);
  await router.start();
  t.after(() => router.stop());
  const owner = await host.lead();
  await host.ctx.agentTeams.createTask(owner, { subject: 'Dynamic board task', description: 'Dynamic Zen board' }, host.signals.signal);
  const dispatch = async (extra: object, step: ToolStep) => {
    const batch = await host.ctx.tools.execute({ agent: owner, toolStep: step, signal: host.signals.signal,
      calls: [{ type: 'tool-call', name: 'local_agent_delegate', id: ToolCallId('dyn-mcp-' + Math.random()),
        arguments: JSON.stringify({ agent: 'opencode', category: 'code-review', description: 'Team check',
          prompt: 'Inspect board', run_in_background: false, constraints: { requiresMcpBridge: true }, ...extra }) }] });
    const res = batch.results[0]!.result;
    if (res.isError) throw new Error(res.error.message);
    return res.value as { response: string };
  };
  const listOnly = ToolStep.capture({ getAll: () => host.ctx.tools.getAll(owner).filter(d => d.name !== 'team_task_get') }, owner);
  const getOnly = ToolStep.capture({ getAll: () => host.ctx.tools.getAll(owner).filter(d => d.name !== 'team_task_list') }, owner);

  const anon = await dispatch({ model: keylessModel, effort: 'high' }, listOnly);
  assert.match(anon.response, /Dynamic board task/);

  await assert.rejects(dispatch({ model: 'opencode/zen-only', accountId: zenAccountId }, getOnly), /opencode_denied/);
  assert.deepEqual(accountConfigs, []);
  const zen = await dispatch({ model: zenModel, accountId: zenAccountId, effort: 'high' }, getOnly);
  assert.match(zen.response, /Dynamic Zen board/);
  assert.equal(accountConfigs.length, 1);

  await assert.rejects(dispatch({ model: noToolsModel, effort: 'high' }, listOnly), /opencode_denied/);
});
