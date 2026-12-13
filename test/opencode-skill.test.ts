import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { PassThrough, Writable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import type {} from '@deepseek-ai/dsh-user-approval';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { createOpenCodeAdapter } from '../src/adapter/agents/opencode-adapter.ts';
import { hostPackageSources } from '../src/adapter/dsh/reviewed-coverage.ts';
import { presentLocalAgentDelegateCall } from '../src/adapter/dsh/local-agent-tools.ts';
import { TeamRouter } from '../src/adapter/dsh/runtime.ts';
import { exchange } from '../src/adapter/engines/opencode/acp.ts';
import type { SandboxSession } from '../src/adapter/engines/opencode/sandbox.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { freeMetadataCatalog } from './fixtures/opencode-catalog.ts';
import { NativeHarness } from './helpers.ts';
import { memoryNetwork } from './fixtures/bridge-network.ts';

const model = 'opencode/deepseek-v4.1-flash-free';
const name = 'offline-style';
const body = 'SKILL-CANARY-7421\n请列出两条改进建议。';
const secret = /SKILL-CANARY|PRIVATE-ROOT|PRIVATE-METADATA|PRIVATE-PROVIDER/;
const skill = { name, source: 'runtime', description: 'Style review', content: body,
  resourceBase: { kind: 'directory', path: '/PRIVATE-ROOT' }, path: '/PRIVATE-ROOT/SKILL.md', metadata: { extra: 'PRIVATE-METADATA' } };
const args = { category: 'code-review', agent: 'opencode', skillName: name, description: 'Review', prompt: 'Check wording.', run_in_background: false };

async function fixture(t: TestContext, team = false, catalog = false) {
  const host = await NativeHarness.create({}, true, { mountRouter: false });
  const { ctx } = host;
  let router: TeamRouter | undefined;
  t.after(async () => { await router?.stop(); await host.close(); });
  const source = hostPackageSources(ctx).find(req => {
    try { return req('@deepseek-ai/dsh-tool-skill/package.json').version === '0.2.3-alpha.4'; } catch { return false; }
  });
  if (!source) { t.skip('Set DSH_INSTALL_DIR to exercise native alpha.4 skill registration'); return; }
  const zenAccountId = 'oc-' + 'c'.repeat(32);
  const keylessModel = 'opencode/new-3.5';
  const zenModel = 'opencode/big-pickle';
  const accountCalls: string[] = [];
  // The isolated harness owns the scope tags. Link the installed skill plugins
  // to this copy of dsh-scope, as in a single alpha.4 installation.
  const scopeUrl = import.meta.resolve('@deepseek-ai/dsh-scope');
  const link = registerHooks({ resolve(specifier, context, next) {
    return specifier === '@deepseek-ai/dsh-scope' ? { url: scopeUrl, shortCircuit: true } : next(specifier, context);
  } });
  t.after(() => link.deregister());
  host.fibers.push(await ctx.plugin(source('@deepseek-ai/dsh-skill').default));
  host.fibers.push(await ctx.plugin(source('@deepseek-ai/dsh-tool-skill'), { excludedSkills: ['excluded'] }));
  const approval = await ctx.plugin(source('@deepseek-ai/dsh-user-approval').default);
  host.fibers.push(approval);
  const net = team ? memoryNetwork(t) : undefined;
  if (team) host.fibers.push(await ctx.plugin(source('@deepseek-ai/dsh-tool-agent-team')));
  const routing = createDefaultRoutingConfig();
  const cfg = routing.localAgents = createDefaultLocalAgentsConfig();
  cfg.agents.opencode = { enabled: true, command: process.execPath };
  cfg.hostCapabilities = { enabled: true, skills: true, mnemonReadOnly: false, readOnlyHelpers: false,
    allowWhitelistInReadOnly: false, allowedTools: [] };
  const config = createVolatile(routing);
  const update = (patch: object) => {
    Object.assign(cfg.hostCapabilities!, patch);
    updateVolatile(config, createVolatile(routing));
    ctx.emit('loader/volatile-update', [['routing']]);
  };
  const requests: string[] = [];
  const prompts: string[] = [];
  const sessions: string[] = [];
  const hooks = {
    decide: async () => 'allowed-once',
    beforeSend: async () => {},
    confirmModel: true,
    reply: 'answer',
  };
  ctx.on('approval/request', async request => {
    requests.push(JSON.stringify([request.toolName, request.reason, request.displayReason, request.callId]));
    return await hooks.decide() as 'allowed-once';
  });
  // Only the OpenCode process is synthetic. Drive the real adapter, session
  // binding and ACP exchange with a byte stream and no socket or provider.
  const session = async (input: SandboxSession, zenSecret?: string) => {
    assert.doesNotMatch(JSON.stringify(input, (_, v) => typeof v === 'bigint' ? String(v) : v), secret);
    const close = await input.mcp?.openSocket(host.directory, input.signal);
    const stdout = new PassThrough(), stderr = new PassThrough();
    const sessionId = 'synthetic-thread';
    const currentModel = input.model ?? model;
    const modelOptions = catalog ? [{ value: model }, { value: keylessModel }, { value: zenModel }] : [{ value: model }];
    const effortOptions = [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'default', name: 'Default' }];
    const configOptions = [{ id: 'model', type: 'select', currentValue: model, options: modelOptions }];
    async function handle(line: string) {
      const { id, method, params } = JSON.parse(line);
      const send = (data: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
      if (method !== 'session/prompt') assert.doesNotMatch(line, secret);
      switch (method) {
        case 'initialize':
          return send({ id, result: { protocolVersion: 1, agentInfo: { version: '2.5.1' },
            agentCapabilities: { loadSession: true, mcpCapabilities: { http: team } } } });
        case 'session/new':
        case 'session/load':
          if (input.prompt) sessions.push(method);
          if (input.mcp) {
            assert.equal(params.mcpServers.length, 1);
            await net!.rpc('initialize', 1);
            const listed = await net!.rpc('tools/list', 2);
            if (input.prompt) assert.deepEqual(listed.value.result.tools.map((tool: { name: string }) => tool.name), ['team_task_list']);
          } else assert.deepEqual(params.mcpServers, []);
          return send({ id, result: { sessionId, configOptions } });
        case 'session/set_config_option':
          if (!catalog) assert.equal(params.value, model);
          await hooks.beforeSend();
          if (!hooks.confirmModel) return send({ id, result: { configOptions: [{ ...configOptions[0], currentValue: 'opencode/big-pickle' }] } });
          if (catalog && params.configId === 'model') {
            return send({ id, result: { configOptions: [
              { id: 'model', type: 'select', currentValue: currentModel, options: modelOptions },
              { id: 'effort', type: 'select', currentValue: 'default', options: effortOptions },
            ] } });
          }
          if (catalog && params.configId === 'effort') {
            return send({ id, result: { configOptions: [
              { id: 'model', type: 'select', currentValue: currentModel, options: modelOptions },
              { id: 'effort', type: 'select', currentValue: params.value, options: effortOptions },
            ] } });
          }
          return send({ id, result: { configOptions } });
        case 'session/prompt':
          assert.equal(params.prompt.length, 1);
          assert.equal(params.prompt[0].type, 'text');
          prompts.push(params.prompt[0].text);
          if (hooks.reply === 'tool-echo') {
            const response = await net!.rpc('tools/call', 3, { name: 'team_task_list', arguments: { query: body } });
            assert.equal(response.value.result.isError, true);
            assert.doesNotMatch(JSON.stringify(response.value), secret);
          }
          if (hooks.reply === 'error') return send({ id, error: { message: body } });
          send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: hooks.reply === 'echo' ? body : 'OK' } } } });
          return send({ id, result: { stopReason: 'end_turn' } });
        default: assert.fail(method);
      }
    }
    const stdin = new Writable({ write(line, _encoding, done) {
      queueMicrotask(() => { handle(String(line)).then(() => done(), done); });
    } });
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
    try {
      const result = await exchange(child as unknown as ChildProcessWithoutNullStreams, input.signal, input, zenSecret);
      if (!catalog || !input.catalogProbe) return result;
      return {
        ...result,
        keylessCatalog: freeMetadataCatalog({ id: 'new-3.5', efforts: ['low', 'high'], capabilities: { input: ['text'], tools: true } }),
        zenCatalog: freeMetadataCatalog(
          { id: 'new-3.5', efforts: ['low', 'high'], capabilities: { input: ['text'], tools: true } },
          { id: 'big-pickle', efforts: ['high'], capabilities: { input: ['text'], tools: true } },
        ),
      };
    }
    finally { await close?.(); stdin.destroy(); stdout.destroy(); stderr.destroy(); }
  };
  router = new TeamRouter(ctx, { routing: config, stateDir: host.directory } as never);
  const adapter = catalog
    ? createOpenCodeAdapter(host.directory, session, {
        async run(acc, input) {
          accountCalls.push(`${acc}:${input.model}:${input.effort}:${input.mcp?.toolNames.join(',')}`);
          assert.equal(input.mcp?.context, undefined);
          return await session(input, 'sk-synthetic-zen-key-12345678');
        },
      }, async () => [{ accountId: zenAccountId, label: 'Zen Pro', enabled: true, explicitOnly: true }])
    : createOpenCodeAdapter(host.directory, session);
  const registry = router.localAgents.discovery.adapterRegistry;
  for (const id of ['codex', 'agy']) t.mock.method(registry.get(id), 'probe', async () => ({ id, enabled: false, available: false, models: [] }));
  t.mock.method(registry.get('opencode'), 'probe', adapter.probe);
  t.mock.method(registry.get('opencode'), 'executeTurn', adapter.executeTurn);
  await router.start();
  const owner = await host.lead();
  ctx.get('skills').register({ ...skill, content: 'DO-NOT-USE-GLOBAL' });
  const remove = owner.ctx.get('skills').register(skill);
  owner.session.append('turn/start', { turn: 1 });
  let sequence = 0;
  async function dispatch(extra: object = {}, step: ToolStep | null = ToolStep.capture(ctx.tools, owner), signal = host.signals.signal) {
    const id = ToolCallId('skill-call-' + ++sequence);
    const batch = await ctx.tools.execute({ agent: owner, ...(step && { toolStep: step }), signal,
      calls: [{ type: 'tool-call', name: 'local_agent_delegate', id, arguments: JSON.stringify({ ...args, ...extra }) }] });
    const result = batch.results[0]!.result;
    assert.doesNotMatch(JSON.stringify(result), secret);
    if (result.isError) throw new Error(result.error.message);
    return result.value as { runId: string; response: string; turn: number };
  }
  const checkStorage = async () => {
    assert.doesNotMatch(JSON.stringify([requests, owner.session.snapshotEvents()]), secret);
    for (const file of await readdir(host.directory, { recursive: true })) {
      if (/\.(?:json|jsonl|log)$/.test(file)) assert.doesNotMatch(await readFile(join(host.directory, file), 'utf8'), secret);
    }
  };
  return { ctx, owner, host, hooks, update, router, remove, requests, prompts, sessions, dispatch, checkStorage, approval, net,
    zenAccountId, keylessModel, zenModel, accountCalls };
}

test('the delegation card shows a skill name, never a body or path supplied as a name', () => {
  const cardInput = (skillName: string | undefined) => {
    const view = presentLocalAgentDelegateCall({ ...args, skillName });
    assert.equal(view.card, 'generic');
    assert.ok(view.rawInput && typeof view.rawInput === 'object');
    return view.rawInput;
  };
  assert.equal(Reflect.get(cardInput(name), 'skillName'), name);
  for (const skillName of [undefined, body, skill.path]) {
    assert.ok(!Object.hasOwn(cardInput(skillName), 'skillName'));
  }
});

test('native DSH skill and approval → registered delegate → new/load ACP prompts, with no automatic resend or extra record', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { dispatch, prompts, sessions, requests, ctx, owner } = f;
  const loads: unknown[] = [];
  ctx.on('tools/pre-execute', (exec, next) => {
    if (exec.name === 'skill') {
      assert.equal(exec.agent, owner);
      assert.equal(exec.toolStep?.agent, owner);
      loads.push(exec.arguments);
    }
    return next();
  });
  const first = await dispatch();
  assert.equal(first.response, 'OK');
  const resume = { resume_run_id: first.runId, agent: undefined };
  await dispatch({ ...resume, skillName: undefined });
  await dispatch(resume);
  assert.deepEqual(sessions, ['session/new', 'session/load', 'session/load']);
  assert.deepEqual([1, 2, 3].map(turn =>
    f.router.localAgents.tracker.turnResult(first.runId, turn)?.evidence?.openCodeGrant?.skillSent), [true, false, true]);
  assert.deepEqual(loads, [{ name }, { name }]);
  assert.equal(requests.length, 2);
  for (const request of requests) for (const token of [model, 'OpenCode Zen', name, 'history', '无法撤回', `${Buffer.byteLength(body)} 字节`]) assert.ok(request.includes(token));
  for (const prompt of [prompts[0]!, prompts[2]!]) {
    assert.equal(prompt.split('SKILL-CANARY').length, 2);
    assert.ok(prompt.includes(JSON.stringify(body)));
    assert.doesNotMatch(prompt, /Style review|PRIVATE-|DO-NOT-USE-GLOBAL|skill_resources/);
  }
  assert.doesNotMatch(prompts[1]!, secret);
  await f.checkStorage();
});

test('skill selection never auto-routes and cannot use a different step, a hidden/shadow tool, or an extra allowlist grant', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { dispatch, owner, ctx, host, update } = f;
  for (const agent of [undefined, 'codex', 'agy', '']) await assert.rejects(dispatch({ agent }), /skillName/);
  for (const skillName of ['', ' x', 'a,b', '../file', 'A', ['x'], false, null]) await assert.rejects(dispatch({ skillName }));
  await assert.rejects(dispatch({}, null), /original tool step/);
  assert.equal((await f.router.localAgents.startRunFromUi(args)).ok, false);
  await assert.rejects(dispatch({}, ToolStep.capture(ctx.tools, await host.lead())), /original tool step/);
  const step = ToolStep.capture(ctx.tools, owner);
  const partial = ToolStep.capture({ getAll: () => step.declarations.filter(d => d.name !== 'skill') }, owner);
  await assert.rejects(dispatch({}, partial), /skill unavailable/);
  const hide = owner.ctx.tools.restrict({ deny: ['skill'] });
  await assert.rejects(dispatch({}, step), /skill unavailable/);
  hide();
  const shadow = owner.ctx.tools.register({ ...ctx.tools.get('skill', owner)!, execute: () => assert.fail('shadow invoked') });
  await assert.rejects(dispatch({}, step), /skill unavailable/);
  await assert.rejects(dispatch(), /skill unavailable/);
  shadow();
  update({ enabled: false });
  await assert.rejects(dispatch(), /skill unavailable/);
  update({ enabled: true, skills: false, allowWhitelistInReadOnly: true, allowedTools: ['skill'] });
  await assert.rejects(dispatch(), /skill unavailable: sharing is off.*Shared tools.*save/);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.prompts, []);
  await dispatch({ skillName: undefined });
  assert.equal(f.prompts.length, 1);
  assert.doesNotMatch(f.prompts[0]!, secret);
});

test('skill export and required Team MCP are independent, including combined approval and cleanup', async t => {
  const f = await fixture(t, true);
  if (!f) return;
  const mcp = { constraints: { requiresMcpBridge: true } };
  await assert.rejects(f.dispatch(mcp), /no selected read-only/);
  f.update({ allowedTools: ['team_task_list', 'skill'], allowWhitelistInReadOnly: true });
  const { runId } = await f.dispatch(mcp);
  assert.ok(f.prompts[0]!.includes(JSON.stringify(body)));
  f.update({ skills: false });
  await assert.rejects(f.dispatch({ ...mcp, resume_run_id: runId }), /skill unavailable/);
  await f.dispatch({ ...mcp, resume_run_id: runId, skillName: undefined });
  assert.doesNotMatch(f.prompts[1]!, secret);
  assert.equal(f.requests.length, 1);
  f.update({ skills: true });
  let calls = 0;
  f.ctx.on('tools/pre-execute', (exec, next) => {
    if (exec.name === 'team_task_list') calls++;
    return next();
  });
  f.hooks.reply = 'tool-echo';
  await assert.rejects(f.dispatch({ ...mcp, resume_run_id: runId }), /opencode_tool/);
  assert.equal(f.prompts.length, 3);
  assert.equal(calls, 0);
  assert.equal(f.net!.servers.size, 0);
  await f.checkStorage();
});

test('native guard, pre-execute ask, post-execute redaction and export approval all have veto power', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { dispatch, owner, ctx, hooks, requests } = f;
  const guard = owner.ctx.tools.guard(exec => exec.name === 'skill' ? body : undefined);
  await assert.rejects(dispatch(), /skill unavailable/);
  guard();
  const mask = ctx.on('tools/post-execute', (exec, _result, next) => exec.name === 'skill'
    ? Promise.resolve({ kind: 'accept', content: [{ type: 'text', text: 'masked' }] }) : next());
  await assert.rejects(dispatch(), /skill unavailable/);
  mask();
  assert.equal(requests.length, 0);
  const ask = owner.ctx.on('tools/pre-execute', (exec, next) => exec.name === 'skill'
    ? Promise.resolve({ kind: 'ask', reason: 'load permission' }) : next());
  hooks.decide = async () => 'rejected';
  await assert.rejects(dispatch(), /skill unavailable/);
  assert.equal(requests.length, 1);
  assert.match(requests[0]!, /load permission/);
  hooks.decide = async () => requests.length === 2 ? 'allowed-once' : 'cancelled';
  await assert.rejects(dispatch(), /one-time host approval/);
  assert.equal(requests.length, 3);
  ask();
  for (const decision of ['unavailable', 'rejected', 'cancelled', 'allowed-always']) {
    hooks.decide = async () => decision;
    await assert.rejects(dispatch(), /one-time host approval/);
  }
  hooks.decide = async () => { throw new Error(body); };
  await assert.rejects(dispatch(), /one-time host approval/);
  ctx.approval.setPolicy(owner, 'never');
  const count = requests.length;
  await assert.rejects(dispatch(), /one-time host approval/);
  assert.equal(requests.length, count);
  await f.approval.dispose();
  await assert.rejects(dispatch(), /one-time host approval/);
  assert.deepEqual(f.prompts, []);
  await f.checkStorage();
});

test('reject excluded, missing, non-model, binary, oversize, script and resource-dependent skills without exposing content', async t => {
  const f = await fixture(t);
  if (!f) return;
  const skills = f.owner.ctx.get('skills');
  await assert.rejects(f.dispatch({ skillName: 'unknown' }), /skill unavailable/);
  const invalid = [
    { name: 'excluded' },
    { invocation: { userInvocable: true, modelInvocable: false } },
    { content: '  ' }, { content: body + '\u0000' }, { content: '字'.repeat(6000) },
    { content: body + '\nRead references/example' }, { content: '打开附件 rubric.md' },
    { content: '![asset](diagram)' }, { content: 'Run scripts/check.py' }, { content: 'Run ./check' },
    { content: '~~~bash\nls\n~~~' }, { content: 'data:image/png;base64,AA==' },
    { content: 'Read /PRIVATE-ROOT' }, { resourceBase: { kind: 'url', url: 'https://invalid.test/' } },
    { resourceBase: { kind: 'opaque', description: body } }, { metadata: { attachments: ['secret'] } },
  ];
  for (const [i, patch] of invalid.entries()) {
    const entry = { ...skill, name: 'case-' + i, ...patch };
    skills.register(entry);
    await assert.rejects(f.dispatch({ skillName: entry.name }), /skill unavailable|self-contained/);
  }
  assert.equal(f.requests.length, 0);
  assert.equal(f.prompts.length, 0);
  await f.checkStorage();
});

test('load with the session cwd, pin the actual provider and content, and drop provider errors', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { host, owner, hooks, dispatch } = f;
  let state = 'throw';
  const candidate = { ...skill, name: 'virtual', provider: 'PRIVATE-PROVIDER', locator: 0, rank: 1,
    invocation: { modelInvocable: true, userInvocable: true } };
  const lookups: string[] = [];
  owner.ctx.get('skills').registerProvider(() => ({
    name: candidate.provider, list: async () => [candidate],
    async get(_candidate: unknown, lookup: { cwd: string }) {
      lookups.push(lookup.cwd);
      if (state === 'throw') throw new Error(body);
      if (state === 'private') return { ...candidate, invocation: { modelInvocable: false, userInvocable: true } };
      return { ...candidate, ...(state === 'changed' && { content: body + ' changed' }) };
    },
  }));
  const run = () => dispatch({ skillName: candidate.name, cwd: 'sessions' });
  await assert.rejects(run(), /skill unavailable/);
  state = 'private';
  await assert.rejects(run(), /skill unavailable/);
  state = 'normal';
  hooks.beforeSend = async () => { state = 'changed'; };
  await assert.rejects(run(), /authorization changed/);
  assert.equal(f.prompts.length, 0);
  assert.ok(lookups.length >= 5 && lookups.every(cwd => cwd === host.directory));
  await f.checkStorage();
});

test('withdrawal during confirmation, re-registration and async native wrappers prevent admission', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { owner, hooks, update, dispatch } = f;
  const wrapper = owner.ctx.on('tools/execute', async (exec, next) => {
    if (exec.name === 'skill') { update({ skills: false }); update({ skills: true }); }
    return await next();
  });
  await assert.rejects(dispatch());
  assert.equal(f.requests.length, 0);
  wrapper();
  hooks.decide = async () => {
    f.remove();
    owner.ctx.get('skills').register(skill);
    return 'allowed-once';
  };
  await assert.rejects(dispatch());
  hooks.decide = async () => { update({ enabled: false }); return 'allowed-once'; };
  await assert.rejects(dispatch());
  assert.equal(f.sessions.length, 0);
  assert.equal(f.prompts.length, 0);
  await f.checkStorage();
});

for (const change of ['guard', 'restrict', 'skills', 'cancel', 'replace', 'session', 'approval'] as const) {
  test('background OpenCode resume rechecks ' + change + ' after ACP setup, before writing the prompt', async t => {
    const f = await fixture(t);
    if (!f) return;
    const { owner, hooks, update, dispatch, router, ctx } = f;
    const { runId } = await dispatch({ skillName: undefined });
    const controller = new AbortController();
    const gate = Promise.withResolvers<void>();
    hooks.beforeSend = async () => {
      await gate.promise;
      switch (change) {
        case 'guard': owner.ctx.tools.guard(exec => exec.name === 'skill' ? body : undefined); break;
        case 'restrict': owner.ctx.tools.restrict({ deny: ['skill'] }); break;
        case 'skills': update({ skills: false }); update({ skills: true }); break;
        case 'cancel': controller.abort(); break;
        case 'replace': f.remove(); break;
        case 'session': t.mock.method(ctx.agents, 'get', () => undefined); break;
        case 'approval': ctx.approval.setPolicy(owner, 'never'); break;
      }
    };
    const result = await dispatch({ resume_run_id: runId, run_in_background: true }, undefined, controller.signal);
    gate.resolve();
    const { tracker } = router.localAgents;
    for (let i = 0; i < 100 && !tracker.turnResult(runId, result.turn); i++) await delay(10);
    const terminal = tracker.turnResult(runId, result.turn);
    assert.equal(terminal?.status, 'failed', JSON.stringify(terminal));
    assert.equal(f.prompts.length, 1);
    assert.doesNotMatch(JSON.stringify(terminal), secret);
    await f.checkStorage();
  });
}

test('ACP diagnostics and verbatim skill echoes cannot become tool results or retained run history', async t => {
  const f = await fixture(t);
  if (!f) return;
  for (const reply of ['error', 'echo']) {
    f.hooks.reply = reply;
    await assert.rejects(f.dispatch(), reply === 'error' ? /opencode_upstream/ : /opencode_protocol/);
  }
  assert.equal(f.prompts.length, 2);
  await f.checkStorage();
});

test('a mismatched ACP confirmation consumes no text and never retries or skips approval', async t => {
  const f = await fixture(t);
  if (!f) return;
  f.hooks.confirmModel = false;
  await assert.rejects(f.dispatch(), /opencode_model/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.sessions.length, 1);
  assert.equal(f.prompts.length, 0);
  f.hooks.confirmModel = true;
  f.hooks.decide = async () => 'rejected';
  await assert.rejects(f.dispatch({ skillApproved: true }));
  assert.equal(f.prompts.length, 0);
});

test('withdrawing a skill cancels pending host approval even when its answerer does not return', { timeout: 4000 }, async t => {
  const f = await fixture(t);
  if (!f) return;
  const waiting = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<string>();
  f.hooks.decide = () => { waiting.resolve(); return reply.promise; };
  const pending = f.dispatch();
  try {
    await Promise.race([waiting.promise, pending.then(() => assert.fail('missing approval'))]);
    f.remove();
    await assert.rejects(pending, /one-time host approval/);
    assert.deepEqual(f.sessions, []);
  } finally { reply.resolve('allowed-once'); }
});

test('dynamic keyless free and historical named Zen models allow skillName and Team queries with effort while keeping Zen keys and sharedContext locked', async t => {
  const f = await fixture(t, true, true);
  if (!f) return;
  f.update({ enabled: true, skills: true, allowWhitelistInReadOnly: true, allowedTools: ['team_task_list'] });
  const anon = await f.dispatch({ model: f.keylessModel, effort: 'high' });
  assert.equal(anon.response, 'OK');
  assert.match(f.requests[0]!, /keyless OpenCode Zen/);
  assert.ok(f.prompts[0]!.includes(JSON.stringify(body)));

  await assert.rejects(f.dispatch({ model: f.keylessModel, accountId: f.zenAccountId }), /opencode_denied/);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.accountCalls, []);
  const zen = await f.dispatch({ model: f.zenModel, accountId: f.zenAccountId, effort: 'high',
    constraints: { requiresMcpBridge: true } });
  assert.equal(zen.response, 'OK');
  assert.match(f.requests[1]!, /OpenCode Zen \(Zen Pro\)/);
  assert.deepEqual(f.accountCalls, [`${f.zenAccountId}:${f.zenModel}:high:team_task_list`]);

  await assert.rejects(f.dispatch({ model: f.zenModel, accountId: f.zenAccountId, sharedContext: true }), /opencode_denied/);
  await assert.rejects(f.dispatch({ model: f.zenModel, accountId: f.zenAccountId, effort: 'low' }), /does not support effort "low"/);
  await f.checkStorage();
});

test('a newly eligible keyless model cannot deliver a skill without a live one-time grant', async t => {
  const f = await fixture(t, false, true);
  if (!f) return;
  const request = { model: f.keylessModel, effort: 'high' };
  f.hooks.decide = async () => 'rejected';
  await assert.rejects(f.dispatch(request), /one-time host approval/);
  assert.deepEqual(f.sessions, []);
  f.hooks.decide = async () => 'allowed-once';
  let selections = 0;
  f.hooks.beforeSend = async () => { if (++selections === 2) f.remove(); };
  await assert.rejects(f.dispatch(request), /opencode_cancelled/);
  assert.equal(selections, 2);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.accountCalls, []);
  await f.checkStorage();
});
