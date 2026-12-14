import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import type { SandboxSession } from '../src/adapter/engines/opencode/sandbox.ts';
import { PassThrough, Writable } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { test } from 'node:test';
import { startLocalAgentCapabilityBridge, startOpenCodeProbeBridge } from '../src/adapter/dsh/local-agent-bridge.ts';
import { createOpenCodeAdapter } from '../src/adapter/agents/opencode-adapter.ts';
import { exchange } from '../src/adapter/engines/opencode/acp.ts';
import { sandboxMcpUrl } from '../src/adapter/engines/opencode/mcp.ts';
import { memoryNetwork } from './fixtures/bridge-network.ts';

const model = 'opencode/big-pickle';
const testPolicy = { enabled: true, readOnlyHelpers: true, skills: true, mnemonReadOnly: true,
  allowWhitelistInReadOnly: true, allowedTools: ['team_task_get', 'team_task_list', 'mnemon_remember', 'unverified', 'local_agent_delegate'] };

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
        assert.fail('A catalog probe must not send a prompt');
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
