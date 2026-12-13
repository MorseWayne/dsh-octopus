import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createOfflineSession, mountOfflineRouter, offlineAcpLaunch, offlineCommand, offlineModel, offlinePhase, offlineCatalog,
  pinOfflineAsset, relayOfflineAcp, scriptModelReply, verifyOfflineNamespace } from '../scripts/fixtures/opencode-offline.mjs';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { openCodeInventory } from '../src/adapter/engines/opencode/catalog.ts';
import { NativeHarness, safeRouting } from './helpers.ts';

const model = offlineModel.split('/')[1];
const tool = 'dsh_octopus_team_task_get';
const tools = [{ type: 'function', function: { name: tool } }];
const prompt = { role: 'user', content: [{ type: 'text', text: 'Call the tool with task_id "task-1".' }] };
const challenge = 'WITNESS-7f6e6f32-f31a-4ca7-98da-594cbfeb88cf';

test('the synthetic catalog grants no other observed model a price or anonymous eligibility', () => {
  const rows = [offlineModel, 'opencode/unverified-free'].map(id => ({ id, label: id, efforts: [] }));
  const inventory = openCodeInventory({ models: rows, keylessCatalog: offlineCatalog() }, []);
  assert.deepEqual(inventory.models.filter(row => row.openCode?.anonymous).map(row => row.id), [offlineModel]);
  assert.equal(inventory.models.find(row => row.id === rows[1]!.id)?.openCode?.price, 'unknown');
  assert.deepEqual(inventory.accounts, []);
});

test('the offline model asks for the seeded task and echoes only its correlated tool result', () => {
  const first = scriptModelReply({ model, tools, messages: [prompt] });
  assert.equal(first.finish, 'tool_calls');
  const [call] = first.delta.tool_calls;
  assert.equal(call.function.name, tool);
  assert.deepEqual(JSON.parse(call.function.arguments), { task_id: 'task-1' });

  const reply = { role: 'tool', tool_call_id: call.id, content: JSON.stringify({ description: challenge }) };
  const next = scriptModelReply({ model, tools, messages: [prompt, { role: 'assistant', tool_calls: [call] }, reply] });
  assert.deepEqual(next, { action: 'echo', finish: 'stop', delta: { content: challenge } });
  assert.throws(() => scriptModelReply({ model, tools, messages: [prompt, { ...reply, tool_call_id: 'other-call' }] }), /prior results/i);
  assert.throws(() => scriptModelReply({ model, tools, messages: [prompt, { ...reply, content: 'missing' }] }), /one challenge/i);
  assert.throws(() => scriptModelReply({ model, tools, messages: [prompt, { role: 'system', content: challenge }, reply] }), /non-tool model message/i);
  assert.throws(() => scriptModelReply({ model, tools, messages: [{ role: 'user', content: `task_id "task-1" ${challenge}` }] }), /non-tool model message/i);
});

test('auxiliary requests use the fixture model and cannot issue a Team query', () => {
  const reply = scriptModelReply({ model, messages: [prompt] });
  assert.equal(reply.action, 'auxiliary');
  assert.ok(!('tool_calls' in reply.delta));
  assert.throws(() => scriptModelReply({ model: 'unexpected-model', tools, messages: [prompt] }), /unexpected offline model request/i);
});

test('the worker rejects an invocation from the checkout without its network namespace', async () => {
  await assert.rejects(verifyOfflineNamespace(), /own bubblewrap network namespace/i);
});

test('the worker selects only one of three fixed ACP phases', () => {
  const probe = { command: offlineCommand };
  const mcpProbe = { ...probe, mcp: { serverName: 'octopus_probe', toolNames: ['probe'] } };
  const turn = { ...probe, model: offlineModel, prompt: 'Read the task',
    mcp: { serverName: 'dsh_octopus', toolNames: ['team_task_get'] } };
  assert.equal(offlinePhase(probe), 'probe');
  assert.equal(offlinePhase(mcpProbe), 'mcp-probe');
  assert.equal(offlinePhase(turn), 'turn');
  assert.throws(() => offlinePhase({ ...probe, command: '/usr/bin/sh' }), /pinned OpenCode CLI/i);
  assert.throws(() => offlinePhase({ ...mcpProbe, mcp: turn.mcp }), /MCP discovery grant/i);
  assert.throws(() => offlinePhase({ ...turn, mcp: mcpProbe.mcp }), /Team get grant/i);
  assert.throws(() => offlinePhase({ ...turn, thread: 'existing' }), /fresh ACP session/i);
});

test('each first-layer ACP launch has a fixed binary, network and mount profile', () => {
  const common = ['workspace', 'rules', 'data'];
  for (const [phase, mounts] of [
    ['probe', common], ['mcp-probe', [...common, 'mcp.sock']], ['turn', [...common, 'mcp.sock', 'model.sock']],
  ] as const) {
    const { args, names } = offlineAcpLaunch(phase, '/host/fixture');
    assert.deepEqual(names, mounts);
    assert.ok(args.includes('--unshare-user') && args.includes('--disable-userns') && args.includes('--unshare-net') && args.includes('--clearenv'));
    for (const forbidden of ['--share-net', '/offline/control', '/checkout', 'HTTPS_PROXY']) {
      assert.ok(!args.includes(forbidden));
    }
    const writable = args.flatMap((item, index) => item === '--bind' ? [args[index + 2]] : []);
    assert.deepEqual(writable, ['/data']);
    const shell = args.at(-1);
    assert.match(shell, /exec \/bin\/opencode acp$/);
    assert.equal(shell.includes('UNIX-CONNECT:/mcp.sock'), mounts.includes('mcp.sock'));
    assert.equal(shell.includes('UNIX-CONNECT:/model.sock'), mounts.includes('model.sock'));
    const config = JSON.parse(args[args.indexOf('OPENCODE_CONFIG_CONTENT') + 1]);
    assert.match(config.providers.opencode.settings.baseURL, /^http:\/\/127\.0\.0\.1:/);
    assert.deepEqual(config.permissions.map(permission => permission.action),
      phase === 'turn' ? ['*', tool] : phase === 'mcp-probe' ? ['*', 'octopus_probe_probe'] : ['*']);
  }
  assert.throws(() => offlineAcpLaunch('../../bin/sh', '/host/fixture'), /unknown offline ACP phase/i);
});

test('shared ACP mounts reject symlinks and keep the pinned inode across replacements', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opencode-offline-pin-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'workspace');
  await symlink(dir, workspace);
  await assert.rejects(pinOfflineAsset(dir, 'workspace'), /asset type/i);
  await assert.rejects(pinOfflineAsset(dir, '../workspace'), /unknown offline ACP asset/i);
  await writeFile(join(dir, 'mcp.sock'), '');
  await assert.rejects(pinOfflineAsset(dir, 'mcp.sock'), /asset type/i);
  await rm(workspace);
  await mkdir(workspace);
  const pinned = await pinOfflineAsset(dir, 'workspace');
  try {
    const original = await pinned.stat();
    await rename(workspace, join(dir, 'original'));
    await mkdir(workspace);
    const replacement = await pinOfflineAsset(dir, 'workspace');
    try { assert.notEqual((await replacement.stat()).ino, original.ino); }
    finally { await replacement.close(); }
    assert.equal((await pinned.stat()).ino, original.ino);
  } finally { await pinned.close(); }
});

test('the parent forwards ACP bytes unchanged and waits for the child when the worker ends its stream', async () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null as string | null,
    kill(signal: string) {
      this.signalCode = signal;
      queueMicrotask(() => this.emit('close', null, signal));
    },
  });
  const responses: string[] = [];
  const socket = new Duplex({
    allowHalfOpen: true,
    read() {},
    write(chunk, _encoding, done) { responses.push(chunk.toString()); done(); },
  });
  const relayed = relayOfflineAcp(socket, child);
  const received = once(child.stdin, 'data');
  socket.push('{"method":"initialize"}\n');
  assert.equal(String((await received)[0]), '{"method":"initialize"}\n');
  child.stdout.write('{"result":{}}\n');
  assert.deepEqual(responses, ['{"result":{}}\n']);
  socket.push(null);
  await relayed;
  assert.equal(child.signalCode, 'SIGKILL');
  socket.destroy();
});

test('the offline launcher is registered through the native delegation tool', async t => {
  const host = await NativeHarness.create({}, true, { mountRouter: false });
  t.after(() => host.close());
  const routing = safeRouting();
  const local = routing.localAgents = createDefaultLocalAgentsConfig();
  local.priority = 'local-first';
  local.agents.opencode = { enabled: true, command: offlineCommand };
  const { session, evidence } = createOfflineSession(() => assert.fail('Registration launched a turn'));
  await mountOfflineRouter(host, routing, session);
  const owner = await host.lead();
  const delegate = host.ctx.tools.get('local_agent_delegate', owner);
  assert.deepEqual(delegate?.parameters.properties?.agent?.enum, ['opencode', '']);
  assert.equal(evidence.requests, 0);
});
