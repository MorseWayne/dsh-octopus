import pkg from '../package.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SkillRegistry } from '@deepseek-ai/dsh-skill';
import * as toolSkill from '@deepseek-ai/dsh-tool-skill';
import { defineTool, type ToolBatchInput } from '@deepseek-ai/dsh-tools';
import {
  listShareableHostToolsCatalog,
  scanShareableHostToolsCatalog, startLocalAgentCapabilityBridge,
  type LocalAgentCapabilityBridgeOptions, type BridgeToolSchema,
} from '../src/adapter/dsh/local-agent-bridge.ts';
import { ownsNativeSkill } from '../src/adapter/dsh/reviewed-coverage.ts';

import { agyReadOnlyGuidance } from '../src/core/local-task-capabilities.ts';
import { NativeHarness } from './helpers.ts';

const policy = { enabled: true, skills: true, mnemonReadOnly: true, readOnlyHelpers: true,
  allowWhitelistInReadOnly: false, allowedTools: ['lookup'] };
const expectedAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const tool = (name: string, properties = {}): BridgeToolSchema =>
  ({ name, description: 'Description of ' + name, inputSchema: { type: 'object', properties } });
const annotatedTool = (name: string, properties = {}): BridgeToolSchema =>
  ({ ...tool(name, properties), annotations: expectedAnnotations });
const ok = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: false });

async function fixture(t: TestContext, options: Partial<LocalAgentCapabilityBridgeOptions> = {}) {
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  const bridge = await startLocalAgentCapabilityBridge({
    ...(!options.ctx ? {
      listTools: () => ['skill', 'mnemon_recall', 'web_fetch', 'lookup'].map(name => tool(name)),
      callTool(name: string, args: Record<string, unknown>) { calls.push({ name, args }); return ok(name); },
    } : {}),
    policy, readOnlyRun: false, ...options,
  });
  t.after(() => bridge.dispose());
  const http = bridge.toAcpMcpServer({ preferHttp: true });
  assert.ok('url' in http);
  const headers = Object.fromEntries(http.headers.map(({ name, value }) => [name, value]));
  const post = (body: string, auth = headers) => fetch(http.url, { method: 'POST', headers: auth, body });
  const rpc = async (method: string, params = {}) => {
    const response = await post(JSON.stringify({ jsonrpc: '2.0', id: 'test', method, params }));
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.id, 'test');
    return payload;
  };
  const call = async (name: string, args = {}) => (await rpc('tools/call', { name, arguments: args })).result;
  const list = async (): Promise<BridgeToolSchema[]> => (await rpc('tools/list')).result.tools;
  return { bridge, post, rpc, call, list, calls, http };
}

test('loopback requires its bearer and validates MCP envelopes and size', async t => {
  const h = await fixture(t);
  assert.match(h.http.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
  assert.equal((await h.post('{}', {})).status, 401);
  assert.equal((await h.post('{}', { Authorization: 'Bearer ' + 'z'.repeat(64) })).status, 401);
  const initialized = (await h.rpc('initialize', { protocolVersion: '2025-03-26' })).result;
  assert.equal(initialized.protocolVersion, '2025-03-26');
  assert.deepEqual(initialized.serverInfo, { name: 'dsh_octopus', version: pkg.version });
  assert.deepEqual(initialized.capabilities.tools, {});
  const notification = await h.post(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.equal(notification.status, 202);
  assert.equal(await notification.text(), '');
  assert.deepEqual((await h.rpc('ping')).result, {});
  assert.equal((await h.rpc('unknown')).error.code, -32601);
  assert.equal((await (await h.post('{')).json()).error.code, -32700);
  assert.equal((await (await h.post('{}')).json()).error.code, -32600);
  assert.equal((await h.post('x'.repeat(2 * 1024 * 1024 + 1))).status, 413);
});

test('eager and lazy tools respect disclosure, schema budgets and toolSummary declarations', async t => {
  const huge = { ...tool('read_image'), description: '大'.repeat(14000) };
  const h = await fixture(t, { listTools: () => [tool('web_fetch'), tool('lookup', { toolSummary: { type: 'string' } }), huge] });
  assert.deepEqual((await h.list()).map(t => t.name), ['web_fetch', 'lookup', 'dsh_discover_tools', 'dsh_call_tool']);
  const prompt = h.bridge.buildCapabilityPromptSupplement();
  assert.match(prompt, /Use dsh_discover_tools and dsh_call_tool for 1 additional tool.*read_image/);
  assert.doesNotMatch(prompt, /toolSummary|Description of|大|more\)/);
  const guide = agyReadOnlyGuidance('/project', false, h.bridge);
  assert.match(guide, /read_image via dsh_discover_tools\/dsh_call_tool/);
  assert.match(guide, /web_fetch to read a known URL/);
  assert.doesNotMatch(guide, /mnemon_document_search/);
  assert.deepEqual(await h.call('lookup', { toolSummary: 'direct input' }), ok('lookup'));
  assert.deepEqual(await h.call('web_fetch', { url: 'test', toolSummary: 'synthetic' }), ok('web_fetch'));
  assert.deepEqual(JSON.parse((await h.call('dsh_discover_tools', { names: ['read_image'] })).content[0].text), [huge]);
  assert.deepEqual(await h.call('dsh_call_tool', { name: 'lookup', arguments: { toolSummary: 'real input' } }), ok('lookup'));
  assert.deepEqual(h.calls, [
    { name: 'lookup', args: { toolSummary: 'direct input' } },
    { name: 'web_fetch', args: { url: 'test' } },
    { name: 'lookup', args: { toolSummary: 'real input' } },
  ]);
  assert.equal((await h.call('dsh_call_tool', { name: 'lookup', arguments: [] })).isError, true);
});

test('lazy tool hints bound the list without truncating names or limiting discovery', async t => {
  const names = Array.from({ length: 41 }, (_, i) => 'lookup_' + i);
  const h = await fixture(t, {
    listTools: () => names.map(name => tool(name)),
    policy: { ...policy, allowedTools: names },
  });
  const prompt = h.bridge.buildCapabilityPromptSupplement();
  assert.match(prompt, /27 additional tools.*lookup_14, lookup_15, .*lookup_37 \(\+3 more\)/);
  assert.doesNotMatch(prompt, /lookup_38/);
  assert.deepEqual(await h.call('lookup_0'), ok('lookup_0'));
  assert.deepEqual(await h.call('dsh_call_tool', { name: 'lookup_40' }), ok('lookup_40'));

  const longNames = Array.from({ length: 23 }, (_, i) => 'x'.repeat(54) + i);
  const long = await fixture(t, {
    listTools: () => longNames.map(name => tool(name)),
    policy: { ...policy, allowedTools: longNames },
  });
  assert.ok(long.bridge.buildCapabilityPromptSupplement().includes(longNames.slice(14, 20).join(', ') + ' (+3 more)'));
});

test('hard blocks apply to discovery and every dispatch path even when explicitly whitelisted', async t => {
  const denied = ('mnemon_runtime_memory mnemon_remember mnemon_document_create mnemon_document_manage mnemon_memory_body_create ' +
    'mnemon_memory_body_update mnemon_memory_body_merge mnemon_link mnemon_forget mnemon_view_action mnemon_subagent_result ' +
    'team_task_get team_task_list team_task_update subagent_claude_code subagent_codex change_host list_host subagent smart_subagent reviewed_subagent subagent_fork local_agent_delegate octopus_delegate ask_user_question ' +
    'run_code job_future terminal_spawn user_terminal_input ops_replace read apply_patch').split(' ');
  const h = await fixture(t, {
    listTools: () => ['lookup', ...denied].map(name => tool(name)),
    policy: { ...policy, allowedTools: ['lookup', ...denied] },
  });
  assert.deepEqual((await h.list()).map(t => t.name), ['lookup']);
  for (const name of denied) {
    assert.equal((await h.call(name)).isError, true, name);
    assert.equal((await h.call('dsh_call_tool', { name })).isError, true, name);
  }
  assert.deepEqual(h.calls, []);
});

test('read-only whitelist needs explicit opt-in and disabled policy exposes nothing', async t => {
  const readOnly = await fixture(t, { readOnlyRun: true });
  assert.deepEqual((await readOnly.list()).map(t => t.name), ['skill', 'mnemon_recall', 'web_fetch']);
  assert.equal((await readOnly.call('dsh_call_tool', { name: 'lookup' })).isError, true);
  const override = await fixture(t, { readOnlyRun: true, policy: { ...policy, allowWhitelistInReadOnly: true } });
  assert.deepEqual(await override.call('dsh_call_tool', { name: 'lookup' }), ok('lookup'));
  const disabled = await fixture(t, { policy: { ...policy, enabled: false }, listTools() { assert.fail('disabled scan'); } });
  assert.deepEqual(await disabled.list(), []);
  assert.equal((await disabled.call('skill')).isError, true);
});

test('agent-scoped discovery, host execution without log, scoped skills and Codex collision name', async t => {
  const agent = {} as Agent;
  const cwd = '/project';
  const inputs: ToolBatchInput[] = [];
  const definitions = ['skill', 'mnemon_status', 'read'].map(name => ({ name, description: name, parameters: { type: 'object' } }));
  const ctx = {
    tools: {
      getRegistration: (name: string) => definitions.find(t => t.name === name),
      getAll(scope: Agent) { assert.equal(scope, agent); return definitions; },
      execute(input: ToolBatchInput) {
        inputs.push(input);
        return { results: [{ callId: input.calls[0]!.id, result: { content: [{ type: 'text', text: 'Denied by host' }], isError: true } }] };
      },
    },
    get(service: string) {
      assert.equal(service, 'skills');
      return { list(options: unknown) {
        assert.deepEqual(options, { cwd, scope: agent });
        return [
          { name: 'analyze', description: 'Inspect query plans', invocation: { modelInvocable: true } },
          { name: 'private', description: 'user only', invocation: { modelInvocable: false } },
          ...Array.from({ length: 50 }, (_, i) => ({ name: 'large' + i, description: '大'.repeat(300) })),
        ];
      } };
    },
  } as unknown as Context;
  assert.deepEqual(scanShareableHostToolsCatalog(ctx, agent).map(t => t.name), ['skill', 'mnemon_status']);
  const bridge = await startLocalAgentCapabilityBridge({ ctx, cwd, agent, policy, readOnlyRun: true });
  t.after(() => bridge.dispose());
  const http = bridge.toAcpMcpServer({ preferHttp: true });
  assert.ok('url' in http);
  const response = await fetch(http.url, { method: 'POST', headers: { Authorization: http.headers[0]!.value },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'skill', arguments: { name: 'analyze' } } }) });
  assert.deepEqual((await response.json()).result, { content: [{ type: 'text', text: 'Denied by host' }], isError: true });
  assert.equal(inputs.length, 1);
  const input = inputs[0]!;
  assert.deepEqual(Object.keys(input).sort(), ['agent', 'calls', 'signal']);
  assert.equal(input.agent, agent);
  assert.ok(input.signal instanceof AbortSignal);
  assert.deepEqual(input.calls, [{ type: 'tool-call', name: 'skill', id: input.calls[0]!.id, arguments: '{"name":"analyze"}' }]);
  assert.ok(input.calls[0]!.id);
  assert.equal(bridge.toCodexThreadConfig().serverName, bridge.serverName);
  const { serverName, config } = bridge.toCodexThreadConfig(new Set([bridge.serverName]));
  const token = http.headers[0]!.value.slice(7);
  assert.equal(serverName, 'dsh_octopus_' + token.slice(0, 6));
  const prefix = 'mcp_servers.' + serverName;
  const actualArgs = config[prefix + '.args'] as string[];
  assert.ok(
    Array.isArray(actualArgs) && (
      actualArgs[0] === '--experimental-strip-types'
        ? actualArgs.length === 2 && actualArgs[1]?.endsWith('local-agent-stdio-bridge.ts')
        : actualArgs.length === 1 && actualArgs[0]?.endsWith('local-agent-stdio-bridge.js')
    ),
  );
  assert.equal(config[prefix + '.command'], process.execPath);
  assert.deepEqual(config[prefix + '.env'], { DSH_OCTOPUS_MCP_URL: http.url, DSH_OCTOPUS_MCP_TOKEN: token });
  const prompt = bridge.buildCapabilityPromptSupplement();
  assert.ok(prompt.includes(serverName));
  assert.match(prompt, /- analyze — Inspect query plans/);
  assert.doesNotMatch(prompt, /private|large49/);
  assert.match(prompt, /READ-ONLY/);
  assert.match(prompt, /### Memory Candidates\n- \[project-doc \| runtime-rule \| memory-space\] <fact> \(evidence: <path:line>\)$/);
  assert.ok(Buffer.byteLength(prompt.split('\n').filter(l => l.includes(' — ')).join('\n')) <= 2560);
});

test('native DSH guard can deny a previously allowed call on the same bridge', async t => {
  const host = await NativeHarness.create();
  t.after(() => host.close());
  let executions = 0;
  host.ctx.tools.register(defineTool({
    name: 'lookup', description: 'Look up a test item', parameters: {},
    output: { schema: { type: 'json' }, render: () => [{ type: 'text', text: 'found' }] },
    execute: async () => ++executions,
  }));
  const agent = await host.lead('bridge-test');
  const h = await fixture(t, { ctx: host.ctx, agent, cwd: host.directory });
  assert.deepEqual(await h.call('dsh_call_tool', { name: 'lookup' }), ok('found'));
  host.ctx.tools.guard(call => call.name === 'lookup' ? 'Guard denied lookup' : undefined);
  const denied = await h.call('dsh_call_tool', { name: 'lookup' });
  assert.equal(denied.isError, true);
  assert.match(denied.content[0].text, /Guard denied lookup/);
  assert.equal(executions, 1);
});

test('optional audited PTC bindings are scoped and screened for the shareable catalog', () => {
  const ctx = { tools: { getAll: () => [tool('run_code')] } } as unknown as Context;
  const agent = {} as Agent;
  const definitions = ['read', 'skill'].map(name => ({ name, description: 'PTC', parameters: { type: 'object' } }));
  const tools = scanShareableHostToolsCatalog(ctx, agent, { kind: 'ptc', root: {
    declaredBy: () => true, bindings(scope) { assert.equal(scope, agent); return definitions; },
  } });
  assert.deepEqual(tools, [{ name: 'skill', description: 'PTC', inputSchema: { type: 'object' } }]);
});

test('discoverHostToolsForAgent merges unscoped registry fallback when scoped lookup is empty or PTC-only', () => {
  const agent = {} as Agent;
  const unscopedDefs = ['run_code', 'web_search', 'mcp__github__get_issue', 'read'].map(name => ({
    name, description: 'Unscoped ' + name, parameters: { type: 'object' },
  }));
  const ptcOnlyCtx = {
    tools: {
      getAll(scope?: Agent) {
        return scope ? [{ name: 'run_code', description: 'PTC', parameters: { type: 'object' } }] : unscopedDefs;
      },
    },
  } as unknown as Context;
  assert.deepEqual(
    scanShareableHostToolsCatalog(ptcOnlyCtx, agent).map(t => t.name),
    ['web_search', 'mcp__github__get_issue'],
  );

  const emptyScopedCtx = {
    tools: {
      getAll(scope?: Agent) {
        return scope ? [] : unscopedDefs;
      },
    },
  } as unknown as Context;
  assert.deepEqual(
    scanShareableHostToolsCatalog(emptyScopedCtx, agent).map(t => t.name),
    ['web_search', 'mcp__github__get_issue'],
  );
  assert.deepEqual(
    scanShareableHostToolsCatalog(emptyScopedCtx, undefined).map(t => t.name),
    ['web_search', 'mcp__github__get_issue'],
  );
});

test('listShareableHostToolsCatalog attributes external defineTool packages and locale metadata via V8 closure inspection', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dtr-pkg-attr-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dshToolsUrl = pathToFileURL(
    join(process.cwd(), 'node_modules/@deepseek-ai/dsh-tools/lib/index.js'),
  ).href;

  // 1. Optional/third-party plugin package with locale/en.json & locale/zh.json
  const pluginDir = join(root, 'node_modules', '@deepseek-ai', 'dsh-timeline');
  mkdirSync(join(pluginDir, 'locale'), { recursive: true });
  mkdirSync(join(pluginDir, 'lib'), { recursive: true });
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-timeline',
    type: 'module',
    description: 'Fallback manifest timeline description',
  }));
  writeFileSync(join(pluginDir, 'locale', 'en.json'), JSON.stringify({
    meta: { title: 'Timeline', description: 'Inspect team task timelines.' },
  }));
  writeFileSync(join(pluginDir, 'locale', 'zh.json'), JSON.stringify({
    meta: { title: '时间线', description: '查看团队任务树与进度时间线。' },
  }));
  const timelineModPath = join(pluginDir, 'lib', 'tools.mjs');
  writeFileSync(timelineModPath, `
import { defineTool } from ${JSON.stringify(dshToolsUrl)};
export const timelineReadTool = defineTool({
  name: 'timeline_read',
  description: 'Read timeline tree\\nSecond line ignored',
  parameters: {},
  output: { schema: { type: 'json' }, render: () => [] },
  execute: async () => ({ ok: true }),
});
`);

  // 2. Third-party plugin package without locale files (falls back to manifest.description)
  const billionDir = join(root, 'node_modules', 'billion-context');
  mkdirSync(join(billionDir, 'lib'), { recursive: true });
  writeFileSync(join(billionDir, 'package.json'), JSON.stringify({
    name: 'billion-context',
    type: 'module',
    description: 'Read very large PDF and office documents.',
  }));
  const billionModPath = join(billionDir, 'lib', 'pdf.mjs');
  writeFileSync(billionModPath, `
import { defineTool } from ${JSON.stringify(dshToolsUrl)};
export const pdfTool = defineTool({
  name: 'ops_read_pdf',
  description: 'Read PDF pages',
  parameters: {},
  output: { schema: { type: 'json' }, render: () => [] },
  execute: async () => ({ pages: 1 }),
});
`);

  // 3. Core DSH built-in package under @deepseek-ai/* -> attributed as dsh:builtin
  const builtinDir = join(root, 'node_modules', '@deepseek-ai', 'dsh-tool-custom-builtin');
  mkdirSync(join(builtinDir, 'lib'), { recursive: true });
  writeFileSync(join(builtinDir, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-tool-custom-builtin',
    type: 'module',
  }));
  const builtinModPath = join(builtinDir, 'lib', 'tool.mjs');
  writeFileSync(builtinModPath, `
import { defineTool } from ${JSON.stringify(dshToolsUrl)};
export const coreTool = defineTool({
  name: 'core_custom_helper',
  description: 'Built-in core helper',
  parameters: {},
  output: { schema: { type: 'json' }, render: () => [] },
  execute: async () => ({ ok: true }),
});
`);

  const [{ timelineReadTool }, { pdfTool }, { coreTool }] = await Promise.all([
    import(pathToFileURL(timelineModPath).href),
    import(pathToFileURL(billionModPath).href),
    import(pathToFileURL(builtinModPath).href),
  ]);

  // Also simulate a cordis-host-runner outer wrapper closing over `execute`
  const wrappedPdf = {
    ...pdfTool,
    execute: ((execute: typeof pdfTool.execute) => async (args: unknown, exec: unknown) => execute(args, exec))(pdfTool.execute),
  };

  // And an eval-created unattributed tool -> must fall back cleanly to other_plugins
  const localTestTool = defineTool({
    name: 'unattributed_test_tool',
    description: 'Defined without file package',
    parameters: {},
    output: { schema: { type: 'json' }, render: () => [] },
    execute: new Function('return Promise.resolve({ ok: true })') as () => Promise<{ ok: boolean }>,
  });

  const ctx = {
    tools: {
      getAll: () => [timelineReadTool, wrappedPdf, coreTool, localTestTool],
    },
  } as unknown as Context;

  const basic = listShareableHostToolsCatalog(ctx);
  assert.equal(basic.find(item => item.name === 'timeline_read')?.groupId, 'other_plugins');
  const catalog = listShareableHostToolsCatalog(ctx, undefined, undefined, { resolveOrigins: true });
  assert.deepEqual(basic.map(item => item.name).sort(), catalog.map(item => item.name).sort());
  const byName = new Map(catalog.map(item => [item.name, item]));

  assert.deepEqual(byName.get('timeline_read'), {
    name: 'timeline_read',
    description: 'Read timeline tree',
    sourceKind: 'plugin',
    packageName: '@deepseek-ai/dsh-timeline',
    groupId: 'plugin:@deepseek-ai/dsh-timeline',
    groupLabel: 'Timeline',
    groupTitles: { en: 'Timeline', zh: '时间线' },
    groupDescriptions: { en: 'Inspect team task timelines.', zh: '查看团队任务树与进度时间线。' },
  });

  assert.deepEqual(byName.get('ops_read_pdf'), {
    name: 'ops_read_pdf',
    description: 'Read PDF pages',
    sourceKind: 'plugin',
    packageName: 'billion-context',
    groupId: 'plugin:billion-context',
    groupLabel: 'billion-context',
    groupDescriptions: { en: 'Read very large PDF and office documents.' },
  });

  assert.deepEqual(byName.get('core_custom_helper'), {
    name: 'core_custom_helper',
    description: 'Built-in core helper',
    sourceKind: 'dsh-builtin',
    groupId: 'dsh:builtin',
    groupLabel: 'DSH Built-in',
  });

  assert.deepEqual(byName.get('unattributed_test_tool'), {
    name: 'unattributed_test_tool',
    description: 'Defined without file package',
    sourceKind: 'plugin',
    groupId: 'other_plugins',
    groupLabel: 'Other Extension Tools',
  });
});

test('concurrency is bounded and disposing aborts an in-flight host call', { timeout: 5000 }, async t => {
  const entered = Promise.withResolvers<AbortSignal>();
  const h = await fixture(t, { maxConcurrentCalls: 1, callTool: async (_name, _args, signal) => {
    entered.resolve(signal);
    await once(signal, 'abort');
    return ok('aborted');
  } });
  const pending = h.call('web_fetch').catch(() => undefined);
  const signal = await entered.promise;
  assert.match((await h.call('web_fetch')).content[0].text, /concurrency limit/);
  await h.bridge.dispose();
  assert.ok(signal.aborted);
  await pending;
});

test('source stdio child forwards MCP calls with hostile proxy settings and suppresses notification replies', { timeout: 10000 }, async t => {
  const h = await fixture(t, { serverName: 'custom_bridge' });
  const spec = h.bridge.toAcpMcpServer();
  assert.ok('command' in spec);
  assert.ok(
    spec.args[0] === '--experimental-strip-types'
      ? spec.args[1]?.endsWith('local-agent-stdio-bridge.ts')
      : spec.args[0]?.endsWith('local-agent-stdio-bridge.js'),
  );
  const proxy = 'http://127.0.0.1:1';
  const child = spawn(spec.command, spec.args, { env: {
    ...process.env, ...Object.fromEntries(spec.env.map(({ name, value }) => [name, value])),
    HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: '', NODE_USE_ENV_PROXY: '1',
    http_proxy: proxy, https_proxy: proxy, all_proxy: proxy, no_proxy: '',
  }, stdio: 'pipe' });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let output = '', errors = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { errors += chunk; });
  const closed = once(child, 'close');
  const message = (fields: object) => JSON.stringify({ jsonrpc: '2.0', ...fields });
  child.stdin.end([
    message({ method: 'notifications/initialized' }),
    message({ id: 'init', method: 'initialize' }),
    message({ id: 2, method: 'tools/call', params: { name: 'web_fetch', arguments: { toolSummary: 'drop' } } }),
  ].join('\n') + '\n');
  assert.equal((await closed)[0], 0, errors);
  const replies = output.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies.length, 2);
  assert.deepEqual(replies.find(r => r.id === 'init').result.serverInfo, { name: 'custom_bridge', version: pkg.version });
  assert.deepEqual(replies.find(r => r.id === 2).result, ok('web_fetch'));
  assert.deepEqual(h.calls, [{ name: 'web_fetch', args: {} }]);
});

test('native skill exclusions apply to both the prompt and skillReadRoots', async t => {
  const host = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => host.close());
  const { ctx, directory } = host;
  host.fibers.push(await ctx.plugin(SkillRegistry));
  host.fibers.push(await ctx.plugin(toolSkill, { excludedSkills: ['audit'] }));
  for (const name of ['audit', 'audit-ui']) {
    const path = join(directory, name);
    mkdirSync(path);
    ctx.skills.register({ name, description: 'Inspect ' + name, content: 'Instructions', source: 'runtime',
      resourceBase: { kind: 'directory', path } });
  }
  const agent = await host.lead();
  const { bridge } = await fixture(t, { ctx, agent, cwd: directory });
  const prompt = bridge.buildCapabilityPromptSupplement();
  assert.match(prompt, /- audit-ui — Inspect audit-ui/);
  assert.doesNotMatch(prompt, /- audit —/);
  assert.deepEqual(bridge.skillReadRoots, [join(directory, 'audit-ui')]);
  const definition = ctx.tools.get('skill', agent)!;
  assert.equal(ownsNativeSkill(ctx, agent, definition, 'audit'), false);
  assert.equal(ownsNativeSkill(ctx, agent, definition, 'audit-ui'), true);
});

test('capability bridge collects safe skillReadRoots and forwards MCP image blocks for read_image', async t => {
  const base = mkdtempSync(join(tmpdir(), 'dtr-bridge-skill-img-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const skillA = join(base, 'skills', 'impeccable');
  const skillB = join(base, 'skills', 'other');
  const blockedCred = join(base, '.dsh', 'agy-acp', 'accounts', 'acct');
  mkdirSync(skillA, { recursive: true });
  mkdirSync(skillB, { recursive: true });
  mkdirSync(blockedCred, { recursive: true });
  writeFileSync(join(skillA, 'SKILL.md'), '# impeccable\n');
  writeFileSync(join(skillB, 'SKILL.md'), '# other\n');
  writeFileSync(join(blockedCred, 'SKILL.md'), '# should-block\n');

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  const definitions = [
    defineTool({ name: 'skill', description: 'Load skill', parameters: {}, output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] }, execute: async () => ({ ok: true }) }),
    defineTool({ name: 'read_image', description: 'Read image', parameters: { file_path: { type: 'string', required: true } }, output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] }, execute: async () => ({ ok: true }) }),
  ];
  const fakeCtx = {
    get(service: string) {
      if (service === 'skills') {
        return {
          list: () => [
            { name: 'impeccable', description: 'UI audit', resourceBase: { kind: 'directory', path: skillA }, invocation: { modelInvocable: true } },
            { name: 'other', description: 'Other skill', path: join(skillB, 'SKILL.md'), invocation: { modelInvocable: true } },
            { name: 'hidden', description: 'Disabled', resourceBase: { kind: 'directory', path: base }, invocation: { modelInvocable: false } },
            { name: 'cred-leak', description: 'Blocked', resourceBase: { kind: 'directory', path: blockedCred }, invocation: { modelInvocable: true } },
          ],
        };
      }
      if (service === 'attachments') {
        return {
          readImage: async () => ({
            data: new Uint8Array(pngBytes),
            ref: { attachmentId: 'att-1', mediaType: 'image/png', bytes: pngBytes.length, width: 1, height: 1 },
          }),
        };
      }
      return undefined;
    },
    tools: {
      getRegistration: (name: string) => definitions.find(t => t.name === name),
      getAll: () => definitions,
      execute: async ({ calls }: ToolBatchInput) => ({
        results: calls.map(c => ({
          callId: c.id,
          result: {
            isError: false,
            content: [
              { type: 'text', text: '<path>/tmp/shot.png</path>' },
              { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png', bytes: pngBytes.length, width: 1, height: 1 } },
            ],
          },
        })),
      }),
    },
  } as unknown as Context;

  const agent = {} as Agent;
  const h = await fixture(t, { ctx: fakeCtx, agent, cwd: base, readOnlyRun: true });
  assert.equal(ownsNativeSkill(fakeCtx, agent, definitions[0]!, 'impeccable'), false);
  assert.match(h.bridge.buildCapabilityPromptSupplement(), /- impeccable — UI audit/);
  assert.equal(h.bridge.skillReadRoots.length, 2);
  assert.ok(h.bridge.skillReadRoots.some(r => r.endsWith('impeccable')));
  assert.ok(h.bridge.skillReadRoots.some(r => r.endsWith('other')));
  assert.ok(!h.bridge.skillReadRoots.some(r => r.includes('agy-acp')));

  const imgRes = await h.call('read_image', { file_path: '/tmp/shot.png' });
  assert.equal(imgRes.isError, false);
  assert.deepEqual(imgRes.content, [
    { type: 'text', text: '<path>/tmp/shot.png</path>' },
    { type: 'image', data: pngBytes.toString('base64'), mimeType: 'image/png' },
  ]);

  const noSkills = await fixture(t, { ctx: fakeCtx, cwd: base, readOnlyRun: true, policy: { ...policy, skills: false } });
  assert.deepEqual(noSkills.bridge.skillReadRoots, []);
});

test('extension hints survive forwarding without granting strict read-only access', async t => {
  const listTools = () => [tool('web_fetch'), annotatedTool('lookup'), tool('mnemon_status')];
  const config = { ...policy, allowWhitelistInReadOnly: true };
  const regular = await fixture(t, { listTools, policy: config, readOnlyRun: true });
  assert.deepEqual(await regular.list(), listTools());
  const strict = await fixture(t, { listTools, policy: config, readOnlyRun: true, strictReadOnly: true });
  assert.deepEqual(strict.bridge.hostToolNames, ['mnemon_status', 'web_fetch']);
  assert.match((await strict.call('dsh_call_tool', { name: 'lookup' })).content[0].text, /unavailable in this run/);
  assert.deepEqual(strict.calls, []);
});
