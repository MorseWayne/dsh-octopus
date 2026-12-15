import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { exchange } from '../src/adapter/engines/opencode/acp.ts';
import { keylessMcpConfig } from '../src/adapter/engines/opencode/mcp.ts';
import { projectWorkspace } from '../src/adapter/engines/opencode/workspace.ts';
import type { SandboxSession } from '../src/adapter/engines/opencode/sandbox.ts';
import { hostPackageSources, VERIFIED_DSH } from '../src/adapter/dsh/reviewed-coverage.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { summarizeRunTokens } from '../src/core/local-agent-runs.ts';
import { freeMetadataCatalog } from './fixtures/opencode-catalog.ts';
import { registerProjectSources } from './fixtures/opencode-context-mnemon.ts';
import { memoryNetwork } from './fixtures/bridge-network.ts';

// No runtime override or test-only entry point in the production plugin.
const link = registerHooks({ resolve(specifier, context, next) {
  if (specifier === './opencode-mnemon.ts' && context.parentURL?.endsWith('/opencode-context.ts'))
    return { url: import.meta.resolve('./fixtures/opencode-context-mnemon.ts'), shortCircuit: true };
  return next(specifier, context);
} });
const { NativeHarness } = await import('./helpers.ts');
const { TeamRouter } = await import('../src/adapter/dsh/runtime.ts');
const { createOpenCodeAdapter } = await import('../src/adapter/agents/opencode-adapter.ts');
link.deregister();

const model = 'opencode/big-pickle';
const prompt = { agent: 'opencode', category: 'deep', description: 'Inspect', prompt: 'Investigate the index.',
  sharedContext: true, run_in_background: false };
const workspace = ['workspace_list', 'workspace_search', 'workspace_excerpt'];
const all = [...workspace, 'skill_list', 'skill', 'mnemon_document_search', 'mnemon_recall'];
const privatePattern = /CANARY-|PRIVATE-|\.env|\/hidden-root/;
type Row = Record<string, any>;

async function fixture(t: TestContext, catalog = false) {
  const host = await NativeHarness.create({}, { mountRouter: false });
  const { ctx, directory } = host;
  let router: InstanceType<typeof TeamRouter> | undefined;
  t.after(async () => { await router?.stop(); await host.close(); });
  const source = hostPackageSources(ctx).find(req => {
    try { return req('@deepseek-ai/dsh-tool-skill/package.json').version === VERIFIED_DSH; } catch { return false; }
  });
  if (!source) { t.skip('Requires DSH_INSTALL_DIR with native RC.2 plugins'); return; }
  const dynamicModel = 'opencode/new-3.5';
  const noToolsModel = 'opencode/deepseek-v4.1-flash-free';
  const zenModel = 'opencode/zen-only';
  const zenAccountId = 'oc-' + 'b'.repeat(32);
  const scopeUrl = import.meta.resolve('@deepseek-ai/dsh-scope');
  const hook = registerHooks({ resolve(specifier, context, next) {
    return specifier === '@deepseek-ai/dsh-scope' ? { url: scopeUrl, shortCircuit: true } : next(specifier, context);
  } });
  t.after(() => hook.deregister());
  host.fibers.push(await ctx.plugin(source('@deepseek-ai/dsh-skill').default));
  host.fibers.push(await ctx.plugin(source('@deepseek-ai/dsh-tool-skill'), { excludedSkills: ['excluded'] }));
  host.fibers.push(await ctx.plugin(source('@deepseek-ai/dsh-user-approval').default));
  const routing = createDefaultRoutingConfig();
  const cfg = routing.localAgents = createDefaultLocalAgentsConfig();
  cfg.agents.opencode = { enabled: true, command: process.execPath };
  cfg.hostCapabilities = { enabled: true, skills: true, mnemonReadOnly: true, readOnlyHelpers: true,
    allowWhitelistInReadOnly: true, allowedTools: ['team_task_get', 'team_task_list', 'team_task_create', 'read', 'bash',
      'web_fetch', 'mnemon_remember', 'mnemon_memory_bodies', 'mnemon_recall', 'skill', 'third_party'] };
  const config = createVolatile(routing);
  const update = (patch: object) => {
    Object.assign(cfg.hostCapabilities!, patch);
    updateVolatile(config, createVolatile(routing));
    ctx.emit('loader/volatile-update', [['routing']]);
  };
  const net = memoryNetwork(t);
  const requests: string[] = [], prompts: string[] = [], sessions: string[] = [];
  const lists: string[][] = [];
  const configSteps: string[] = [];
  const accountRunCalls: string[] = [];
  const replies: Row[] = [];
  const errors: unknown[] = [];
  const hooks = {
    decide: async () => 'allowed-once',
    beforeSend: async () => {},
    query: async () => {},
    answer: 'Reviewed.',
    confirm: true,
    namedSkill: false,
    http: true,
  };
  ctx.on('approval/request', async request => {
    requests.push(JSON.stringify([request.reason, request.displayReason, request.callId]));
    return await hooks.decide() as 'allowed-once';
  });
  let requestId = 2;
  const invoke = async (name: string, args: object = {}) => {
    const reply = await net.rpc('tools/call', ++requestId, { name, arguments: args });
    replies.push(reply);
    return reply.value?.result;
  };
  const call = async (name: string, args: object = {}) => {
    const result = await invoke(name, args);
    assert.equal(result?.isError, false, name + ' ' + JSON.stringify(result));
    assert.doesNotMatch(result.content[0].text, /PRIVATE-/);
    return result.content[0].text as string;
  };

  // Real production adapter, ACP exchange, native registry, workspace copy
  // and both HTTP handlers. No CLI, network, provider or real user data.
  const session = async (input: SandboxSession) => {
    if (input.mcp?.context) {
      const config = keylessMcpConfig(input.mcp, input.model, input.selection, input.effort);
      assert.equal(config.model, input.model);
      assert.equal(config.small_model, input.model);
      assert.equal(config.agents?.summary.model, input.model);
      assert.deepEqual(config.enabled_providers, ['opencode']);
      assert.deepEqual(config.permissions, [
        { action: '*', resource: '*', effect: 'deny' },
        ...input.mcp.toolNames.map(name => ({ action: 'dsh_octopus_' + name, resource: '*', effect: 'allow' })),
      ]);
      assert.ok(!JSON.stringify(config).includes('apiKey'));
      const dest = await mkdtemp(join(directory, 'copy-'));
      await projectWorkspace(input.workspace!, dest, input.signal, input.mcp.context.addFile);
    }
    const close = await input.mcp?.openSocket(directory, input.signal);
    const stdout = new PassThrough(), stderr = new PassThrough();
    const sessionId = 'offline-thread';
    const currentModel = input.model ?? model;
    const modelOptions = catalog
      ? [model, noToolsModel, dynamicModel].map(value => ({ value }))
      : [{ value: model }];
    const effortOptions = [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'default', name: 'Default' }];
    const configOptions = [{ id: 'model', type: 'select', currentValue: model, options: modelOptions }];
    async function handle(line: string) {
      const { id, method, params } = JSON.parse(line);
      const send = (data: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
      assert.doesNotMatch(method === 'session/prompt' && hooks.namedSkill ? line.replace('CANARY-SKILL', '') : line, privatePattern);
      switch (method) {
        case 'initialize':
          return send({ id, result: { protocolVersion: 1, agentInfo: { version: '2.5.1' },
            agentCapabilities: { loadSession: true, ...(catalog && { promptCapabilities: { image: true } }),
              mcpCapabilities: { http: hooks.http } } } });
        case 'session/new':
        case 'session/load': {
          const names = [];
          if (input.mcp) {
            assert.deepEqual(params.mcpServers[0].headers, []);
            await net.rpc('initialize', 1);
            const listed = await net.rpc('tools/list', 2);
            assert.doesNotMatch(JSON.stringify(listed), privatePattern);
            for (const tool of listed.value.result.tools) {
              assert.equal(tool.annotations.readOnlyHint, tool.name !== 'dsh_call_tool');
              names.push(tool.name);
            }
          } else assert.deepEqual(params.mcpServers, []);
          if (input.prompt) {
            assert.doesNotMatch(input.instructions ?? '', privatePattern);
            lists.push(names);
            sessions.push(method);
          }
          return send({ id, result: { sessionId, configOptions } });
        }
        case 'session/set_config_option':
          if (catalog && input.prompt !== undefined) configSteps.push(`${params.configId}:${params.value}`);
          await hooks.beforeSend();
          if (!hooks.confirm) return send({ id, result: { configOptions: [] } });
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
          prompts.push(params.prompt[0].text);
          await hooks.query();
          for (const text of [hooks.answer.slice(0, 4), hooks.answer.slice(4)]) {
            send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text } } } });
          }
          return send({ id, result: { stopReason: 'end_turn',
            ...(catalog && { usage: { inputTokens: 1500, cachedReadTokens: 200, outputTokens: 300, totalTokens: 2000 } }) } });
        default: assert.fail(method);
      }
    }
    const stdin = new Writable({ write(line, _encoding, done) {
      queueMicrotask(() => { handle(String(line)).then(() => done(), error => { errors.push(error); done(error); }); });
    } });
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
    try {
      const result = await exchange(child as unknown as ChildProcessWithoutNullStreams, input.signal, input);
      if (!catalog || !input.catalogProbe) return result;
      return {
        ...result,
        keylessCatalog: freeMetadataCatalog(
          { id: 'big-pickle', efforts: ['low', 'high'], capabilities: { input: ['text'], tools: true } },
          { id: 'deepseek-v4.1-flash-free', efforts: ['low', 'high'], capabilities: { input: ['text'], tools: false } },
          { id: 'new-3.5', efforts: ['low', 'high'], capabilities: { input: ['text', 'image'], tools: true } },
        ),
        zenCatalog: freeMetadataCatalog(
          { id: 'zen-only', efforts: ['high'], capabilities: { input: ['text'], tools: true } },
        ),
      };
    }
    finally { await close?.(); stdin.destroy(); stdout.destroy(); stderr.destroy(); }
  };

  router = new TeamRouter(ctx, { routing: config, stateDir: directory } as never);
  const adapter = catalog
    ? createOpenCodeAdapter(directory, session, {
        async run(acc, input) { accountRunCalls.push(`${acc}:${input.model}`); return await session(input); },
      }, async () => [{ accountId: zenAccountId, label: 'Zen', enabled: true, explicitOnly: true }])
    : createOpenCodeAdapter(directory, session);
  const registry = router.localAgents.discovery.adapterRegistry;
  for (const id of ['codex', 'agy']) t.mock.method(registry.get(id), 'probe', async () => ({ id, enabled: false, available: false, models: [] }));
  t.mock.method(registry.get('opencode'), 'probe', adapter.probe);
  t.mock.method(registry.get('opencode'), 'executeTurn', adapter.executeTurn);
  await router.start();
  const owner = await host.lead();
  const mnemon = registerProjectSources(ctx, owner);
  const skill = { name: 'review-index', source: 'runtime', description: 'Index guidance', content: 'CANARY-SKILL',
    resourceBase: { kind: 'directory', path: '/hidden-root' }, path: '/hidden-root/SKILL.md' };
  owner.ctx.get('skills').register(skill);
  owner.ctx.get('skills').register({ ...skill, name: 'excluded' });
  owner.ctx.get('skills').register({ ...skill, name: 'hidden', invocation: { modelInvocable: false, userInvocable: true } });
  owner.ctx.get('skills').register({ ...skill, name: 'script', description: 'Run scripts/check.py', content: 'Run scripts/check.py' });
  owner.ctx.get('skills').register({ ...skill, name: 'unsafe', description: 'Lint guidance', content: 'Run scripts/check.py' });
  await mkdir(join(directory, 'src'));
  await mkdir(join(directory, 'docs'));
  await writeFile(join(directory, 'src/index.ts'), 'export const index = 42;\n// CANARY-CODE');
  await writeFile(join(directory, 'docs/guide.md'), '# Index\nCANARY-DOC');
  await writeFile(join(directory, 'private.md'), 'PRIVATE-UNPROJECTED');
  await writeFile(join(directory, '.env'), 'PRIVATE-HIDDEN');
  await writeFile(join(directory, 'src/secret.ts'), 'PRIVATE-SECRET');
  await symlink(join(directory, 'private.md'), join(directory, 'docs/link.md'));
  owner.session.append('turn/start', { turn: 1 });
  let sequence = 0;
  async function dispatch(extra: Row = {}, step: ToolStep | null = ToolStep.capture(ctx.tools, owner), callId?: string) {
    const id = ToolCallId(callId ?? 'context-' + ++sequence);
    const batch = await ctx.tools.execute({ agent: owner, ...(step && { toolStep: step }), signal: host.signals.signal,
      calls: [{ type: 'tool-call', name: 'local_agent_delegate', id, arguments: JSON.stringify({ ...prompt, ...extra }) }] });
    if (errors.length) throw errors.shift();
    const result = batch.results[0]!.result;
    assert.doesNotMatch(JSON.stringify(result), privatePattern);
    if (result.isError) throw new Error(result.error.message);
    return result.value as Row;
  }
  async function checkStorage() {
    assert.doesNotMatch(JSON.stringify([requests, prompts]), privatePattern);
    for (const file of await readdir(directory, { recursive: true })) {
      if (/\.(?:json|jsonl|log)$/.test(file)) {
        const data = await readFile(join(directory, file), 'utf8');
        assert.doesNotMatch(data.replaceAll('CANARY-TEAM', ''), privatePattern);
      }
    }
    assert.equal(net.servers.size, 0);
    assert.deepEqual(errors, []);
  }
  return { ctx, host, owner, router, dispatch, hooks, call, invoke, mnemon, requests, prompts, sessions, update,
    lists, net, replies, checkStorage, dynamicModel, noToolsModel, zenModel, zenAccountId, configSteps, accountRunCalls };
}

test('registered sharedContext drives workspace, skills and memory on demand, one native thread, no implicit grant or replay', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { hooks, call, lists, requests, prompts, dispatch } = f;
  const native: string[] = [];
  f.ctx.on('tools/pre-execute', (exec, next) => {
    if (all.includes(exec.name)) {
      assert.equal(exec.agent, f.owner);
      assert.equal(exec.toolStep?.agent, f.owner);
      assert.ok(exec.parent && exec.rootCallId === 'original');
      native.push(exec.name);
    }
    return next();
  });
  hooks.query = async () => {
    assert.deepEqual(lists.at(-1), all);
    const files = JSON.parse(await call('workspace_list')).items;
    assert.deepEqual(files.map((item: Row) => item.path).sort(), ['docs/guide.md', 'src/index.ts']);
    const found = JSON.parse(await call('workspace_search', { query: 'index' })).items;
    assert.equal(found.length, 2);
    for (const hit of found) {
      const part = JSON.parse(await call('workspace_excerpt', { path: hit.path, line: hit.line }));
      assert.match(part.text, hit.path.startsWith('docs') ? /CANARY-DOC/ : /CANARY-CODE/);
    }
    const skills = JSON.parse(await call('skill_list')).items;
    assert.deepEqual(skills.map((s: Row) => s.name).sort(), ['review-index', 'unsafe']);
    assert.equal(await call('skill', { name: skills.find((s: Row) => s.description.includes('Index'))?.name }), 'CANARY-SKILL');
    for (const name of ['mnemon_document_search', 'mnemon_recall'])
      assert.equal(await call(name, { query: 'index' }), 'CANARY-' + name);
  };
  const first = await dispatch({ run_in_background: undefined }, undefined, 'original');
  assert.equal(first.response, 'Reviewed.');
  assert.deepEqual(first.evidence.openCodeGrant.contextTools, all);
  assert.deepEqual(native, ['skill', 'mnemon_document_search', 'mnemon_recall']);
  assert.deepEqual(f.mnemon.calls, ['mnemon_document_search/index', 'mnemon_recall/index']);
  assert.equal(requests.length, 1);
  for (const token of [model, 'via OpenCode', 'history', '无法撤回', ...all]) assert.ok(requests[0]!.toLowerCase().includes(token.toLowerCase()));
  hooks.query = async () => {};
  const replay = await dispatch({}, undefined, 'original');
  assert.equal(replay.runId, first.runId);
  assert.equal(prompts.length, 1);
  const resume = { resume_run_id: first.runId, agent: undefined };
  await dispatch({ ...resume, sharedContext: undefined });
  assert.deepEqual(lists.at(-1), []);
  assert.equal(requests.length, 1);
  hooks.query = async () => { assert.equal(JSON.parse(await call('workspace_list')).items.length, 2); };
  await assert.rejects(dispatch({ ...resume, constraints: { requiresMcpBridge: true } }),/opencode_denied/);
  assert.equal(requests.length,1);
  await dispatch({ ...resume });
  assert.deepEqual(f.sessions, ['session/new', 'session/load', 'session/load']);
  assert.equal(requests.length, 2);
  await f.checkStorage();
});

test('one-time export consent fails closed before submission, including disabled approval, policy change and model mismatch', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { hooks, dispatch, ctx, owner, update, requests } = f;
  for (const decision of ['rejected', 'cancelled', 'unavailable', 'allowed-always']) {
    hooks.decide = async () => decision;
    await assert.rejects(dispatch(), /one-time approval/);
  }
  hooks.decide = async () => { throw new Error('PRIVATE-ERROR'); };
  await assert.rejects(dispatch(), /one-time approval/);
  const count = requests.length;
  ctx.approval.setPolicy(owner, 'never');
  await assert.rejects(dispatch(), /one-time approval/);
  ctx.approval.setPolicy(owner, 'ask');
  update({ enabled: false });
  await assert.rejects(dispatch(), /one-time approval/);
  update({ enabled: true });
  assert.equal(requests.length, count);
  hooks.decide = async () => {
    update({ mnemonReadOnly: false });
    update({ mnemonReadOnly: true });
    return 'allowed-once';
  };
  await assert.rejects(dispatch(), /one-time approval/);
  hooks.decide = async () => 'allowed-once';
  hooks.confirm = false;
  await assert.rejects(dispatch(), /opencode_model/);
  hooks.confirm = true;
  hooks.beforeSend = async () => { ctx.approval.setPolicy(owner, 'never'); };
  await assert.rejects(dispatch(), /opencode_denied/);
  assert.deepEqual(f.prompts, []);
  await f.checkStorage();
});

test('configuration, native visibility and the captured step are ceilings. removed board queries stay unavailable', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { ctx, owner, dispatch, update, lists } = f;
  update({ allowWhitelistInReadOnly: false, mnemonReadOnly: false, skills: false });
  await dispatch();
  assert.deepEqual(lists.at(-1), workspace);
  await assert.rejects(dispatch({ constraints: { requiresMcpBridge: true } }), /opencode_denied/);
  update({ skills: true, mnemonReadOnly: true, allowWhitelistInReadOnly: true, allowedTools: ['team_task_list'] });
  const partial = ToolStep.capture({ getAll: () => ctx.tools.getAll(owner).filter(d =>
    ['local_agent_delegate', 'team_task_list', 'mnemon_recall'].includes(d.name)) }, owner);
  await dispatch({}, partial);
  assert.deepEqual(lists.at(-1), [...workspace, 'mnemon_recall']);
  const previous = ToolStep.capture(ctx.tools, owner);
  const undo = owner.ctx.tools.restrict({ deny: ['skill', 'mnemon_recall'] });
  await dispatch({}, previous);
  assert.deepEqual(lists.at(-1), [...workspace, 'mnemon_document_search']);
  undo();
  const shadow = owner.ctx.tools.register({ ...ctx.tools.get('skill', owner)!, execute: () => assert.fail('shadow invoked') });
  await dispatch();
  assert.ok(!lists.at(-1)!.includes('skill_list'));
  shadow();
  await assert.rejects(dispatch({ sharedContext: false, constraints: { requiresMcpBridge: true } }), /opencode_denied/);
  assert.equal(f.requests.length, 4);
  await f.checkStorage();
});

test('wrong entry, external roots, unverified HTTP, writes, shell, images, credentials and other executors never dispatch', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { host, ctx, dispatch, hooks } = f;
  for (const extra of [{ agent: undefined }, { agent: 'codex' }, { agent: 'agy' }, { worktree: true },
    { constraints: { writeMode: 'workspace-write' } }, { constraints: { requiresShell: true } },
    { constraints: { requiresImage: true } }, { fast: true }, { effort: 'high' }, { read_paths: ['/outside'] },
    { image_paths: ['/outside/image.png'] }, { cwd: '..' }, { account_id: 'oc-' + 'a'.repeat(32) },
    { fork_run_id: 'lar-abc123456789' }, { worktree: true, editPaths: ['src/index.ts'] }, { editPaths: ['src/index.ts'] }]) {
    await assert.rejects(dispatch(extra), undefined, JSON.stringify(extra));
  }
  await assert.rejects(dispatch({}, null), /original tool step/);
  await assert.rejects(dispatch({}, ToolStep.capture(ctx.tools, await host.lead('other'))), /original tool step/);
  assert.equal((await f.router.localAgents.startRunFromUi(prompt)).ok, false);
  hooks.http = false;
  await assert.rejects(dispatch(), /opencode_mcp_handshake/);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.prompts, []);
  await f.checkStorage();
});

test('directory changes while approving or before ACP submit permanently invalidate this turn', async t => {
  const f = await fixture(t);
  if (!f) return;
  const change = async () => {
    await f.ctx.workingDirectory.set(f.owner, join(f.host.directory, 'src'));
    await f.ctx.workingDirectory.set(f.owner, f.host.directory);
  };
  let moved: Promise<void> | undefined;
  f.hooks.decide = async () => { moved = change(); await moved; return 'allowed-once'; };
  await assert.rejects(f.dispatch(), /one-time approval/);
  await moved;
  f.hooks.decide = async () => 'allowed-once';
  f.hooks.beforeSend = change;
  await assert.rejects(f.dispatch(), /opencode_denied/);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.prompts, []);
  await f.checkStorage();
});

test('native guards, native ask, post-execute redaction and native failures never return an unapproved value', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { ctx, owner, hooks, dispatch, invoke, call, mnemon } = f;
  const guarded = owner.ctx.tools.guard(exec => exec.name === 'mnemon_recall' ? 'PRIVATE-DENIED' : undefined);
  hooks.query = async () => { await invoke('mnemon_recall', { query: 'index' }); };
  await assert.rejects(dispatch(), /opencode_tool/);
  assert.ok(!f.lists.at(-1)?.includes('mnemon_recall'));
  guarded();
  assert.deepEqual(mnemon.calls, []);
  const redact = ctx.on('tools/post-execute', (exec, _result, next) => exec.name === 'mnemon_recall'
    ? Promise.resolve({ kind: 'accept', content: [{ type: 'text', text: 'masked' }] }) : next());
  await assert.rejects(dispatch(), /opencode_tool/);
  redact();
  mnemon.state.fail = true;
  await assert.rejects(dispatch(), /opencode_tool/);
  assert.deepEqual(mnemon.calls, ['mnemon_recall/index', 'mnemon_recall/index']);
  const ask = owner.ctx.on('tools/pre-execute', (exec, next) => exec.name === 'skill'
    ? Promise.resolve({ kind: 'ask', reason: 'Read one skill?' }) : next());
  hooks.decide = async () => f.requests.at(-1)?.includes('Read one skill?') ? 'rejected' : 'allowed-once';
  hooks.query = async () => { await call('skill_list'); await invoke('skill', { name: 'review-index' }); };
  await assert.rejects(dispatch(), /opencode_tool/);
  assert.match(f.requests.at(-1)!, /Read one skill/);
  ask();
  hooks.query = async () => { await call('skill_list'); await invoke('skill', { name: 'unsafe' }); };
  await assert.rejects(dispatch(), /opencode_tool/);
  assert.doesNotMatch(JSON.stringify(f.replies), /PRIVATE-|CANARY-|scripts\//);
  await f.checkStorage();
});

test('in-flight withdrawal aborts the native call, drops late data, closes channels and never re-grants', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { ctx, dispatch, hooks, invoke, mnemon } = f;
  let aborted = false;
  ctx.on('tools/post-execute', async (exec, _result, next) => {
    if (exec.name === 'mnemon_document_search') {
      assert.deepEqual(mnemon.calls, ['mnemon_document_search/index']);
      mnemon.invalidate();
      ctx.emit('tools/change');
      aborted = exec.signal.aborted;
    }
    return next();
  });
  hooks.query = async () => {
    await invoke('mnemon_document_search', { query: 'index' }).catch(() => {});
    assert.equal(f.net.servers.size, 0, 'both endpoints close before the ACP answer');
    await invoke('workspace_list').catch(() => {});
  };
  await assert.rejects(dispatch(), /opencode_tool/);
  assert.equal(aborted, true);
  assert.doesNotMatch(JSON.stringify(f.replies), privatePattern);
  assert.equal(f.prompts.length, 1);
  await f.checkStorage();
});

test('fixed read-only schemas block arbitrary tools, unsafe paths, scope overrides, repeated calls and excess output', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { hooks, invoke, dispatch, mnemon } = f;
  for (const [name, args] of [
    ['bash', {}], ['read', { path: '/etc' }], ['dsh_call_tool', { name: 'third_party' }],
    ['team_task_create', {}], ['mnemon_remember', {}], ['mnemon_recall', { query: 'query', scope: 'personal' }],
    ['workspace_excerpt', { path: '../private.md' }], ['workspace_excerpt', { path: 'src/index.ts' }],
    ['workspace_search', { query: 'x'.repeat(161) }], ['skill', { name: 'review-index' }],
  ] as const) {
    hooks.query = async () => {
      assert.equal((await invoke(name, args)).isError, true);
      assert.equal((await invoke('mnemon_recall', { query: 'retry' })).isError, true);
    };
    await assert.rejects(dispatch(), /opencode_tool/);
  }
  assert.equal(mnemon.calls.length, 0);
  hooks.query = async () => {
    for (let n = 1; n <= 25; n++) assert.equal((await invoke('workspace_list')).isError, n > 24);
  };
  await assert.rejects(dispatch(), /opencode_tool/);
  mnemon.state.large = true;
  hooks.query = async () => {
    for (let i = 0; i < 5; i++) {
      const result = await invoke('mnemon_recall', { query: 'index' });
      assert.equal(result.isError, i === 4);
    }
  };
  await assert.rejects(dispatch(), /opencode_tool/);
  assert.doesNotMatch(JSON.stringify(f.replies), privatePattern);
  await f.checkStorage();
});

test('split answer and cross-tool argument echoes are withheld without private tracker records', async t => {
  const f = await fixture(t);
  if (!f) return;
  f.hooks.query = async () => { await f.call('mnemon_recall', { query: 'index' }); };
  f.hooks.answer = 'The result is CANARY-mnemon_recall.';
  await assert.rejects(f.dispatch(), /opencode_tool/);
  f.hooks.answer = 'Reviewed.';
  f.hooks.query = async () => {
    await f.call('skill_list');
    const body = await f.call('skill', { name: 'review-index' });
    assert.equal((await f.invoke('mnemon_recall', { query: body })).isError, true);
  };
  await assert.rejects(f.dispatch(), /opencode_tool/);
  assert.deepEqual(f.mnemon.calls, ['mnemon_recall/index']);
  await f.checkStorage();
});

test('expired grants reject calls and cannot release data', async t => {
  const f = await fixture(t);
  if (!f) return;
  const now = Date.now;
  f.hooks.query = async () => {
    const clock = t.mock.method(Date, 'now', () => now() + 600_001);
    try { await f.invoke('mnemon_recall', { query: 'index' }).catch(() => {}); }
    finally { clock.mock.restore(); }
  };
  await assert.rejects(f.dispatch(), /opencode_tool/);
  assert.deepEqual(f.mnemon.calls, []);
  assert.doesNotMatch(JSON.stringify(f.replies), privatePattern);
  await f.checkStorage();
});

test('bridge limits simultaneous calls, and a rejected call cannot be followed by a successful retry', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  if (!f) return;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let count = 0;
  f.ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'mnemon_recall') {
      if (++count === 2) entered.resolve();
      await release.promise;
    }
    return next();
  });
  f.hooks.query = async () => {
    const pending = [f.invoke('mnemon_recall', {query:'index'}), f.invoke('mnemon_recall', {query:'index'})];
    await entered.promise;
    try {
      const result = await f.invoke('workspace_list');
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /concurrency/);
    } finally { release.resolve(); }
    for (const result of await Promise.all(pending)) assert.equal(result.isError, true);
  };
  await assert.rejects(f.dispatch(), /opencode_tool/);
  assert.equal(count, 2);
  await f.checkStorage();
});

test('background admission returns a receipt, performs the approved call and releases all resources', async t => {
  const f = await fixture(t);
  if (!f) return;
  f.hooks.query = async () => { await f.call('mnemon_document_search', { query: 'index' }); };
  const start = await f.dispatch({ run_in_background: true });
  assert.equal(start.status, 'background');
  for (let i = 0; i < 100 && !f.router.localAgents.tracker.turnResult(start.runId, 1); i++) await delay(20);
  assert.equal(f.router.localAgents.tracker.turnResult(start.runId, 1)?.response, 'Reviewed.');
  assert.deepEqual(f.mnemon.calls, ['mnemon_document_search/index']);
  assert.equal(f.requests.length, 1);
  await f.checkStorage();
});

test('concurrent duplicate call cannot open a second approval or prompt', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  if (!f) return;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.hooks.decide = async () => { entered.resolve(); await release.promise; return 'allowed-once'; };
  const first = f.dispatch({}, undefined, 'same-call');
  await entered.promise;
  try { await assert.rejects(f.dispatch({}, undefined, 'same-call'), /already pending/); }
  finally { release.resolve(); }
  assert.equal((await first).status, 'completed');
  assert.equal(f.requests.length, 1);
  assert.equal(f.prompts.length, 1);
  await f.checkStorage();
});

test('the native body rechecks ownership after asynchronous wrappers, even without a change notification', async t => {
  const f = await fixture(t);
  if (!f) return;
  f.ctx.on('tools/execute', async (exec, next) => {
    if (exec.name === 'mnemon_recall') {
      await delay(1);
      f.mnemon.invalidate();
    }
    return next();
  });
  f.hooks.query = async () => { await f.invoke('mnemon_recall', { query: 'index' }).catch(() => {}); };
  await assert.rejects(f.dispatch(), /opencode_tool/);
  assert.deepEqual(f.mnemon.calls, []);
  assert.doesNotMatch(JSON.stringify(f.replies), privatePattern);
  await f.checkStorage();
});

test('explicit skillName still has its own consent and can accompany sharedContext', async t => {
  const f = await fixture(t);
  if (!f) return;
  f.hooks.namedSkill = true;
  f.hooks.query = async () => { await f.call('workspace_list'); };
  const result = await f.dispatch({ skillName: 'review-index' });
  assert.equal(result.evidence.openCodeGrant.skillSent, true);
  assert.deepEqual(f.lists, [all]);
  assert.equal(f.requests.length, 2);
  assert.match(f.requests[0]!, /review-index/);
  assert.equal(f.prompts.pop()!.split('CANARY-SKILL').length, 2);
  await f.checkStorage();
});

test('dynamic keyless free model uses sharedContext sources, skillName, effort and resume while preserving edit, fork, image and auto-route boundaries', async t => {
  const f = await fixture(t, true);
  if (!f) return;
  const { ctx, owner, dynamicModel, noToolsModel, zenModel, zenAccountId, configSteps, accountRunCalls } = f;
  const statusRes = await ctx.tools.execute({ agent: owner, toolStep: ToolStep.capture(ctx.tools, owner), signal: f.host.signals.signal,
    calls: [{ type: 'tool-call', name: 'local_agent_status', id: ToolCallId('dyn-status'), arguments: '{}' }] });
  const ocStatus = (statusRes.results[0]!.result as { value: { agents: Array<{ id: string; models: Array<Record<string, unknown>> }> } }).value.agents.find(a => a.id === 'opencode')!;
  const dynEntry = ocStatus.models.find(m => m.id === dynamicModel)! as { imageInput: boolean; openCode?: { declared?: { imageInput: boolean; tools?: boolean } } };
  assert.equal(dynEntry.imageInput, false);
  assert.deepEqual(dynEntry.openCode?.declared, { imageInput: true, tools: true });

  const queries: string[] = [];
  f.hooks.namedSkill = true;
  f.hooks.query = async () => {
    queries.push(await f.call('workspace_list'));
    queries.push(await f.call('workspace_search', { query: 'CANARY-CODE' }));
    queries.push(await f.call('workspace_excerpt', { path: 'src/index.ts' }));
    queries.push(await f.call('skill_list'));
    queries.push(await f.call('skill', { name: 'review-index' }));
    queries.push(await f.call('mnemon_document_search', { query: 'index' }));
    queries.push(await f.call('mnemon_recall', { query: 'index' }));
  };
  const first = await f.dispatch({ model: dynamicModel, effort: 'high', skillName: 'review-index' });
  assert.equal(first.response, 'Reviewed.');
  assert.deepEqual(configSteps, [`model:${dynamicModel}`, 'effort:high']);
  assert.equal(summarizeRunTokens(f.router.localAgents.tracker.get(first.runId, false)?.usage), '2.0k tok');
  assert.equal(f.requests.length, 2);
  assert.ok(f.requests.every(r => r.includes(dynamicModel)));
  assert.equal(queries.length, 7);
  assert.equal(f.prompts.pop()!.split('CANARY-SKILL').length, 2);

  f.hooks.query = async () => {};
  const resumed = await f.dispatch({ resume_run_id: first.runId, agent: undefined, model: undefined, effort: 'low' });
  assert.equal(resumed.response, 'Reviewed.');
  assert.deepEqual(configSteps.slice(-2), [`model:${dynamicModel}`, 'effort:low']);

  // Automatic routing (agent omitted) never silently attaches sharedContext or selects OpenCode.
  await assert.rejects(f.dispatch({ agent: undefined, model: undefined }), /sharedContext/);

  // tools=false, Zen accountId, forged sharedContext type, editPaths, and requiresImage stay blocked cleanly.
  await assert.rejects(f.dispatch({ model: noToolsModel, effort: 'high' }), /opencode_denied/);
  await assert.rejects(f.dispatch({ model: zenModel, accountId: zenAccountId, effort: 'high' }), /opencode_denied/);
  await assert.rejects(f.dispatch({ sharedContext: 'yes' }), /boolean/);
  await assert.rejects(f.dispatch({ sharedContext: false, editPaths: ['src/index.ts'], worktree: true }), /opencode_denied|worktree/);
  await assert.rejects(f.dispatch({ sharedContext: false, constraints: { requiresImage: true }, image_paths: ['x.png'] }), /opencode_image_model/);
  assert.deepEqual(accountRunCalls, []);

  // Revoking shared tool permission (skills off) blocks subsequent sharedContext skill load cleanly.
  f.update({ skills: false });
  await assert.rejects(f.dispatch({ model: dynamicModel, skillName: 'review-index' }), /skill unavailable|opencode_skill/);
  await f.checkStorage();
});

test('dynamic sharedContext rejects denied approval and withdrawal during effort selection before any prompt', async t => {
  const f = await fixture(t, true);
  if (!f) return;
  const turn = { model: f.dynamicModel, effort: 'high' };
  f.hooks.decide = async () => 'rejected';
  await assert.rejects(f.dispatch(turn), /one-time approval/);
  assert.deepEqual(f.configSteps, []);
  f.hooks.decide = async () => 'allowed-once';
  f.hooks.beforeSend = async () => {
    if (f.configSteps.at(-1) === 'effort:high') f.update({ enabled: false });
  };
  await assert.rejects(f.dispatch(turn), /opencode_denied|opencode_cancelled/);
  assert.deepEqual(f.configSteps, ['model:' + f.dynamicModel, 'effort:high']);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.prompts, []);
  assert.deepEqual(f.accountRunCalls, []);
  await f.checkStorage();
});

test('unmodified MCP turns leave the CLI default intact, an explicit tier survives the next native resume', async t => {
  const f = await fixture(t, true);
  if (!f) return;
  const first = await f.dispatch({ model: f.dynamicModel });
  assert.deepEqual(f.configSteps, ['model:' + f.dynamicModel]);
  const resume = { resume_run_id: first.runId, agent: undefined, model: undefined };
  await f.dispatch({ ...resume, effort: 'low' });
  await f.dispatch(resume);
  assert.deepEqual(f.configSteps.slice(1), ['model:' + f.dynamicModel, 'effort:low', 'model:' + f.dynamicModel, 'effort:low']);
  assert.equal(f.router.localAgents.tracker.get(first.runId)?.cliEffort, 'low');
  assert.equal(f.requests.length, 3);
  assert.equal(f.prompts.length, 3);
  await f.checkStorage();
});

test('normal route effort, recorded tier and ACP selection agree without a tool grant', async t => {
  const f = await fixture(t, true);
  if (!f) return;
  const args = { sharedContext: false, model: f.dynamicModel };
  const preview = await f.router.localAgents.previewRoute({ agent: 'opencode', model: f.dynamicModel, category: 'deep' });
  assert.ok(preview.ok);
  assert.equal(preview.selection.cliEffort, 'high');
  const result = await f.dispatch(args);
  assert.deepEqual(f.configSteps, ['model:' + f.dynamicModel, 'effort:high']);
  assert.equal(f.router.localAgents.tracker.get(result.runId)?.cliEffort, 'high');
  await assert.rejects(f.dispatch({ ...args, effort: 'max' }), /not supported|unsupported/);
  assert.equal(f.prompts.length, 1);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.accountRunCalls, []);
  await f.checkStorage();
});

test('shared MCP tools require the owner allowlist, current native definition and exact call approval', async t => {
  const f = await fixture(t);
  if (!f) return;
  const { defineTool } = await import('@deepseek-ai/dsh-tools');
  const name = 'mcp__docs__lookup';
  const calls: string[] = [];
  f.ctx.tools.register(defineTool({
    name, description: 'Look up documentation', parameters: { query: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'Rendered documentation' }] },
    async execute(args) { calls.push(args.query); return 'PRIVATE-unrendered'; },
  }));
  f.update({ allowedTools: [name], allowWhitelistInReadOnly: false });
  await f.dispatch();
  assert.ok(!f.lists.at(-1)?.includes('dsh_call_tool'));
  f.update({ allowWhitelistInReadOnly: true });
  f.hooks.query = async () => {
    const page = JSON.parse(await f.call('dsh_discover_tools', { query: 'lookup' }));
    assert.equal(page.items[0].name, name);
    assert.equal(await f.call('dsh_call_tool', { name, arguments: { query: 'widgets' } }), 'Rendered documentation');
  };
  await f.dispatch();
  assert.deepEqual(calls, ['widgets']);
  assert.match(f.requests.at(-1)!, /widgets/);
  f.hooks.query = async () => {
    f.hooks.decide = async () => 'denied';
    assert.ok((await f.invoke('dsh_call_tool', { name, arguments: { query: 'private' } })).isError);
  };
  await assert.rejects(f.dispatch());
  assert.deepEqual(calls, ['widgets']);
});
