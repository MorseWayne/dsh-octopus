import pkg from '../package.json' with { type: 'json' };
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ReverseMcpBridge, type BridgeToolResult } from '../src/adapter/engines/agy/mcp/server.ts';
import { buildActiveReplacementGuidance, resolveEffectiveMcpToolPolicy } from '../src/core/agy-mcp-tool-policy.ts';
import { sessionMcpPolicy } from '../src/adapter/engines/agy/mcp/session-policy.ts';

async function tempDirectory(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'agy-preview-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function call(bridge: ReverseMcpBridge, name: string, args = {}) {
  return bridge['dispatchRpc']('tools/call', { name, arguments: args }, new AbortController().signal) as Promise<BridgeToolResult>;
}

test('reverse MCP initialize preserves the configured server name and reports the package version', async () => {
  for (const options of [{}, { serverName: 'custom-tools' }]) {
    const bridge = new ReverseMcpBridge({
      ...options, listTools: () => [], callTool: async () => ({ content: [] }),
    });
    const result = await bridge['dispatchRpc']('initialize', {}, new AbortController().signal);
    assert.partialDeepStrictEqual(result, { serverInfo: { name: options.serverName ?? 'dsh-tools', version: pkg.version } });
  }
});

test('host calls and gateway calls share a byte-bounded UTF-8 preview and private full output', async t => {
  const directory = join(await tempDirectory(t), 'spill');
  const name = 'fixture/tool';
  const a = 'HEAD' + '😀'.repeat(1550), b = '界'.repeat(2000) + 'TAIL';
  const image = { type: 'image' as const, data: 'AQ==', mimeType: 'image/png' };
  const result: BridgeToolResult = { content: [{ type: 'text', text: a }, image, { type: 'text', text: b }], isError: true };
  const bridge = new ReverseMcpBridge({
    spilloverDir: directory, listTools: () => [{ name }], toolPolicy: { overrides: { [name]: 'lazy' } },
    callTool: async target => { assert.equal(target, name); return result; },
  });
  const files = new Set<string>();
  for (const route of [name, 'dsh_call_tool']) {
    const response = await call(bridge, route, route === name ? {} : { name });
    assert.equal(response.isError, true);
    const [block, ...rest] = response.content;
    assert.deepEqual(rest, [image]);
    assert.ok(block?.type === 'text');
    assert.ok(Buffer.byteLength(block.text) <= 9_000);
    const match = /^(HEAD😀+)\n\[Omitted (\d+) of (\d+) UTF-8 bytes\..*strict JSON parsing: (.+)\]\n(界+TAIL)$/u.exec(block.text);
    assert.ok(match);
    const [, head, omitted, total, path, tail] = match;
    assert.equal(Number(total), Buffer.byteLength(a + b));
    assert.equal(Number(omitted), Number(total) - Buffer.byteLength(head!) - Buffer.byteLength(tail!));
    assert.ok(Buffer.byteLength(head!) / Buffer.byteLength(head! + tail!) > 0.55);
    assert.ok(Buffer.byteLength(head!) / Buffer.byteLength(head! + tail!) < 0.60);
    assert.ok(path!.startsWith(join(directory, 'dsh-octopus-agy-fixture_tool-')));
    files.add(path!);
  }
  await bridge.dispose();
  assert.equal(files.size, 2);
  for (const path of files) {
    assert.equal(await readFile(path, 'utf8'), a + b);
    if (process.getuid) assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
  if (process.getuid) assert.equal((await stat(directory)).mode & 0o777, 0o700);
});

test('discover keeps its full schema and an unavailable spill directory preserves the host result', async t => {
  const root = await tempDirectory(t);
  const description = '詳細'.repeat(100);
  const result: BridgeToolResult = { content: [{ type: 'text', text: description }], isError: false };
  const bridge = new ReverseMcpBridge({ listTools: () => [{ name: 'lookup', description }], callTool: async () => result,
    toolPolicy: { overrides: { lookup: 'lazy' } }, spilloverDir: join(root, 'spill'), maxInlineTextBytes: 100 });
  const [block] = (await call(bridge, 'dsh_discover_tools', { names: ['lookup'] })).content;
  assert.ok(block?.type === 'text');
  assert.equal(JSON.parse(block.text).tools[0].description, description);
  assert.deepEqual(await readdir(root), []);
  await writeFile(join(root, 'spill'), '');
  assert.deepEqual(await call(bridge, 'lookup'), result);
});

test('coordinator replaces host spill instructions before inline and oversized previews', async t => {
  const directory = await tempDirectory(t);
  const standard = resolveEffectiveMcpToolPolicy({ overrides: { web_fetch: 'lazy' } });
  const coordinator = sessionMcpPolicy(standard, true);
  const image = { type: 'image' as const, data: 'AQ==', mimeType: 'image/png' };
  const notice = (path: string) => `(Omitted 86727 bytes. Full formatted result stored at: ${path}. Use read with offset/limit, or grep this path to search within it.)`;
  const invoke = (result: BridgeToolResult, maxInlineTextBytes: number, toolPolicy = coordinator) =>
    call(new ReverseMcpBridge({ toolPolicy, maxInlineTextBytes, spilloverDir: directory,
      listTools: () => [{ name: 'web_fetch' }], callTool: async () => result }), 'dsh_call_tool', { name: 'web_fetch' });
  for (const path of ['/tmp/dsh-spill-c0N2Nl/session-9b99a5fd7606/95db04ad43e6-web_fetch.txt',
    String.raw`C:\Users\Example User\AppData\Local\Temp\dsh-spill-2H3\session-123\web_fetch.txt`]) {
    const tail = '\n' + notice(path);
    const result: BridgeToolResult = { content: [{ type: 'text', text: 'HEAD' }, image, { type: 'text', text: tail }] };
    for (const limit of [650, 0]) {
      const { content } = await invoke(result, limit);
      assert.deepEqual(content.slice(0, 2), result.content.slice(0, 2));
      const block = content[2];
      assert.ok(block?.type === 'text');
      assert.match(block.text, /Omitted 86727 bytes at host layer.*outside the coordinator workspace/);
      assert.doesNotMatch(block.text, /dsh-spill-|Use read|grep this path/);
    }
    assert.deepEqual(await invoke(result, 650, standard), result);
    assert.deepEqual(result.content[2], { type: 'text', text: tail });
    const large: BridgeToolResult = { content: [{ type: 'text', text: 'HEAD' + '界'.repeat(2000) + tail }, image] };
    const [preview, ...rest] = (await invoke(large, 650)).content;
    assert.ok(preview?.type === 'text' && Buffer.byteLength(preview.text) <= 650);
    assert.match(preview.text, /^HEAD.*pagination.*Omitted 86727 bytes at host layer/su);
    assert.doesNotMatch(preview.text, /dsh-spill-|Use read|grep this path|\uFFFD/);
    assert.deepEqual(rest, [image]);
  }
  const ordinary: BridgeToolResult = { content: [{ type: 'text', text: '/tmp/dsh-spill-example\n' + notice('/project/file.txt') }] };
  assert.deepEqual(await invoke(ordinary, 650), ordinary);
  assert.deepEqual(await readdir(directory), []);
});

test('a single long JSON block keeps both ends and the exact parseable document', async t => {
  const directory = await tempDirectory(t);
  const text = JSON.stringify({ value: '🍊'.repeat(1_000) }, null, 2) + '\n';
  const bridge = new ReverseMcpBridge({ spilloverDir: directory, maxInlineTextBytes: 650, listTools: () => [],
    callTool: async () => ({ content: [{ type: 'text', text }] }) });
  const [block] = (await call(bridge, 'lookup')).content;
  assert.ok(block?.type === 'text');
  const [path] = await readdir(directory);
  const fullPath = join(directory, path!);
  assert.ok(block.text.startsWith('{\n  "value": "🍊') && block.text.endsWith('🍊"\n}\n'));
  assert.ok(block.text.includes(fullPath));
  assert.ok(!block.text.includes('\uFFFD') && Buffer.byteLength(block.text) <= 650);
  assert.equal(await readFile(fullPath, 'utf8'), text);
});

test('inline budget boundaries, disabled limits and expiry cleanup', async t => {
  const directory = join(await tempDirectory(t), 'spill');
  const result: BridgeToolResult = { content: [{ type: 'text', text: '😀'.repeat(100) }] };
  const invoke = (maxInlineTextBytes: number) => call(new ReverseMcpBridge({ listTools: () => [],
    callTool: async () => result, spilloverDir: directory, maxInlineTextBytes }), 'lookup');
  for (const limit of [0, Infinity, NaN, 400]) assert.deepEqual(await invoke(limit), result);
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, 'dsh-lookup-1-123456abcdef.txt'), 'expired');
  await writeFile(join(directory, 'dsh-octopus-agy-lookup-1-123456abcdef.txt'), 'expired');
  await writeFile(join(directory, 'other-lookup-1-123456abcdef.txt'), 'keep');
  const [tiny] = (await invoke(1)).content;
  assert.ok(tiny?.type === 'text' && Buffer.byteLength(tiny.text) <= 1);
  const files = await readdir(directory);
  assert.ok(files.includes('other-lookup-1-123456abcdef.txt'));
  assert.equal(files.length, 2);
  const spill = files.find(file => file.startsWith('dsh-'))!;
  assert.match(spill, /^dsh-octopus-agy-lookup-\d{10,}-/);
  assert.equal(await readFile(join(directory, spill), 'utf8'), '😀'.repeat(100));
});

test('shell_jobs routes ordinary local commands to run_command and host-dependent operations to DSH', () => {
  const policy = resolveEffectiveMcpToolPolicy();
  assert.equal(policy.replace.shell_jobs, 'replace');
  const [withJobs] = buildActiveReplacementGuidance(policy, new Set(['bash', 'job_output', 'job_list', 'job_kill']));
  assert.match(withJobs!, /run_command.*ordinary local or read-only/);
  assert.match(withJobs!, /Git commits or pushes.*authenticated remote.*HOME credentials.*runtime environment variables.*mcp_dsh-tools_bash.*project working directory/);
  assert.match(withJobs!, /mcp_dsh-tools_job_.*DSH-managed background jobs/);
  assert.match(withJobs!, /isolated account HOME/);

  const [bashOnly] = buildActiveReplacementGuidance(policy, new Set(['bash']));
  assert.match(bashOnly!, /run_command.*ordinary local or read-only/);
  assert.match(bashOnly!, /mcp_dsh-tools_bash.*project working directory/);
  assert.doesNotMatch(bashOnly!, /mcp_dsh-tools_job_/);
  assert.match(bashOnly!, /isolated account HOME/);

  const [pwshOnly] = buildActiveReplacementGuidance(policy, new Set(['pwsh']));
  assert.match(pwshOnly!, /mcp_dsh-tools_pwsh.*project working directory/);
  assert.doesNotMatch(pwshOnly!, /mcp_dsh-tools_bash|mcp_dsh-tools_job_/);

  const filePolicy = resolveEffectiveMcpToolPolicy({
    replace: { file_ops: 'replace', planning_schedule: 'replace', shell_jobs: 'native', subagents: 'native' },
  });
  const fileReadOnly = buildActiveReplacementGuidance(filePolicy, new Set(['read']));
  assert.equal(fileReadOnly.length, 1);
  assert.match(fileReadOnly[0]!, /mcp_dsh-tools_read.*read_file/);
  assert.doesNotMatch(fileReadOnly[0]!, /write|edit|glob|grep|ops_/);

  const planPartial = buildActiveReplacementGuidance(filePolicy, new Set(['todo_write']));
  assert.equal(planPartial.length, 1);
  assert.match(planPartial[0]!, /mcp_dsh-tools_todo_write.*update_steps/);
  assert.doesNotMatch(planPartial[0]!, /ask_user_question|schedule/);
});
