// Checkout-only launcher and scripted model for the native Team get witness.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, open, readFile, readlink, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createConnection, createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { spawnOwnedProcess } from '../../src/adapter/engines/agy/acp/process-tree.ts';
import { exchange } from '../../src/adapter/engines/opencode/acp.ts';
import { parseModelMetadata } from '../../src/adapter/engines/opencode/catalog.ts';
import { mcpPort } from '../../src/adapter/engines/opencode/mcp.ts';
import { pinOpenCodeCli } from '../../src/adapter/engines/opencode/pinned-cli.ts';
import { projectWorkspace } from '../../src/adapter/engines/opencode/workspace.ts';

export const offlineCommand = '/tool/opencode';
const bwrap = '/usr/bin/bwrap';
const socat = '/usr/bin/socat';
const modelPort = 18445;
const slot = '/offline/turn';
const control = '/offline/control';
// Exercise an actual ACP model outside the historical two-item catalog.
const modelId = 'flint-40b-free';
export const offlineModel = `opencode/${modelId}`;
// History transfer has a narrower approval policy than ordinary Team queries.
export const offlineForkModel = 'opencode/deepseek-v4.1-flash-free';
// This sibling namespace has no model catalog service or provider credentials.
// Only the local scripted endpoint has a known zero price; ACP must ALSO list it.
export function offlineCatalog(model = offlineModel) {
  requireFixture(model === offlineModel || model === offlineForkModel, 'Unknown offline fixture model.');
  const id = model.slice('opencode/'.length);
  return parseModelMetadata([{ providerID: 'opencode', id, modelID: id, type: 'chat', enabled: true,
    cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
    capabilities: { tools: true, input: ['text'], output: ['text'] } }], 'keyless');
}
const getTool = 'dsh_octopus_team_task_get';
const modelPath = '/fixture/v1';
const callId = 'call_offline_team_get';
const challenge = /\bWITNESS-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/;
const namespaceFD = '/proc/self/ns/net';
const testSandbox = ['--unshare-all', '--unshare-user', '--disable-userns', '--unshare-net', '--new-session', '--die-with-parent',
  '--uid', '0', '--gid', '0', '--cap-drop', 'ALL', '--clearenv', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'];
const phases = {
  probe: { tools: [], mcp: false, model: false },
  'mcp-probe': { tools: ['octopus_probe_probe'], mcp: true, model: false },
  turn: { tools: [getTool], mcp: true, model: true },
};

export class OfflineWitnessFailure extends Error {}
function requireFixture(condition, message) {
  if (!condition) throw new OfflineWitnessFailure(message);
}

export async function launchOffline() {
  requireFixture(process.platform === 'linux' && process.arch === 'x64', 'The offline witness needs Linux x86-64.');
  const checkout = fileURLToPath(new URL('../../', import.meta.url));
  const cli = process.env.OPENCODE_SMOKE_BIN || join(process.env.HOME || '/', '.opencode/bin/opencode');
  for (const [file, label] of [[bwrap, 'bubblewrap'], [socat, 'socat'], [cli, 'OpenCode binary']]) {
    await access(file, constants.X_OK).catch(() => { throw new OfflineWitnessFailure(`Executable ${label} unavailable.`); });
  }
  const node = await realpath(process.execPath);
  const install = process.env.DSH_INSTALL_DIR || resolve(dirname(node), '../lib/node_modules/@deepseek-ai/dsh');
  const dsh = await readFile(join(install, 'package.json'), 'utf8').then(JSON.parse).catch(() => undefined);
  requireFixture(!process.env.DSH_INSTALL_DIR || dsh?.name === '@deepseek-ai/dsh',
    'DSH_INSTALL_DIR must point to the DSH installation, which supplies the official Team package.');
  const parentNamespace = await readlink(namespaceFD);
  const modules = await realpath(join(checkout, 'node_modules')).catch(() => {
    throw new OfflineWitnessFailure('Checkout node_modules is unavailable.');
  });
  const dir = await mkdtemp('/tmp/octo-offline-');
  const shared = join(dir, 'turn');
  const sockets = join(dir, 'control');
  let binary, controller;
  try {
    binary = await pinOpenCodeCli(cli);
    await Promise.all([
      mkdir(shared, { mode: 0o700 }), mkdir(sockets, { mode: 0o700 }),
      writeFile(join(dir, 'hosts'), '127.0.0.1 localhost\n'),
      writeFile(join(dir, 'passwd'), 'root:x:0:0:Octopus:/home/agent:/bin/sh\n'),
    ]);
    controller = await startAcpController(dir, shared, sockets, binary.fd).catch(error => {
      throw new OfflineWitnessFailure(`Offline ACP controller could not listen on its private Unix sockets (${error.code ?? 'unknown'}).`);
    });

    const args = [...testSandbox,
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib',
      '--symlink', 'usr/lib64', '/lib64', '--tmpfs', '/home/witness',
      '--ro-bind', node, '/tool/node', '--ro-bind', '/proc/self/fd/3', offlineCommand,
      '--ro-bind', sockets, control, '--bind', shared, slot,
      '--ro-bind', modules, '/checkout/node_modules', '--ro-bind', join(checkout, 'package.json'), '/checkout/package.json'];
    for (const name of ['src', 'scripts', 'test']) args.push('--ro-bind', join(checkout, name), '/checkout/' + name);
    if (dsh?.name === '@deepseek-ai/dsh') args.push('--ro-bind', await realpath(install), '/dsh', '--setenv', 'DSH_INSTALL_DIR', '/dsh');
    args.push('--setenv', 'HOME', '/home/witness', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'TMPDIR', '/tmp',
      '--setenv', 'OCTOPUS_SMOKE_PARENT_NET', parentNamespace, '--chdir', '/checkout', '--remount-ro', '/', '--',
      '/bin/sh', '-c', 'exec 3<&-; exec /tool/node --experimental-strip-types /checkout/scripts/smoke-opencode-routing.mjs --bridge-offline-worker');
    const { child, stop } = spawnOwnedProcess(bwrap, args, '/', {}, { useDelegation: false, pinnedFile: binary.fd });
    const closed = processClosed(child);
    child.stdin.end();
    child.stdout.pipe(process.stdout, { end: false });
    child.stderr.pipe(process.stderr, { end: false });
    const timer = setTimeout(stop, 155_000);
    try {
      const status = await closed;
      requireFixture(status === 0, `Offline DSH sandbox/witness exited (${status}); see preceding diagnostics.`);
      controller.assertHealthy();
    } finally { clearTimeout(timer); }
  } finally {
    try { await controller?.close(); }
    finally {
      try { await binary?.close(); }
      finally { await rm(dir, { recursive: true, force: true }); }
    }
  }
}

function processClosed(child) {
  return new Promise(resolve => {
    let launchError;
    child.once('error', error => { launchError = error.code; });
    child.once('close', (code, signal) => resolve(launchError ?? signal ?? code));
  });
}

export async function verifyOfflineNamespace() {
  const parent = process.env.OCTOPUS_SMOKE_PARENT_NET;
  requireFixture(process.cwd() === '/checkout' && process.execPath === '/tool/node' &&
    /^net:\[\d+\]$/.test(parent ?? '') && parent !== await readlink(namespaceFD),
    'The offline worker must start in its own bubblewrap network namespace.');
  const interfaces = (await readFile('/proc/net/dev', 'utf8')).split('\n').slice(2).filter(Boolean)
    .map(line => line.split(':')[0].trim());
  requireFixture(interfaces.length === 1 && interfaces[0] === 'lo', 'The offline network namespace must have only loopback.');
}

// Only the correlated tool result may supply the answer. Auxiliary calls such
// as title generation are handled here too and never receive a scripted tool.
export function scriptModelReply(request) {
  requireFixture(request?.model === modelId && Array.isArray(request.messages), 'Unexpected offline model request.');
  const userIndex = request.messages.findLastIndex(message => message.role === 'user');
  const messages = request.messages.slice(userIndex + 1);
  const toolMessage = messages.findLast(message => message.role === 'tool' && message.tool_call_id === callId);
  const hasGet = request.tools?.some(tool => tool.function?.name === getTool);
  if (!hasGet && !toolMessage) return { action: 'auxiliary', finish: 'stop', delta: { content: 'Offline Team witness' } };
  const source = request.messages.filter(message => message.role !== 'tool');
  requireFixture(!challenge.test(JSON.stringify(source)), 'The Team challenge leaked into a non-tool model message.');
  if (toolMessage) {
    const matches = JSON.stringify(toolMessage.content ?? '').match(new RegExp(challenge.source, 'g')) ?? [];
    requireFixture(new Set(matches).size === 1, 'The correlated Team tool result did not contain one challenge.');
    return { action: 'echo', finish: 'stop', delta: { content: matches[0] } };
  }
  const content = request.messages[userIndex]?.content;
  const text = typeof content === 'string' ? content : content?.filter(part => part.type === 'text').map(part => part.text).join('\n');
  const task = /task_id "([\w-]+)"/.exec(text ?? '')?.[1];
  requireFixture(task && !messages.some(message => message.role === 'tool'), 'Expected a Team get prompt without prior results.');
  return { action: 'call', finish: 'tool_calls', delta: { tool_calls: [{ id: callId, type: 'function',
    function: { name: getTool, arguments: JSON.stringify({ task_id: task }) },
  }] } };
}

async function startModel(path, evidence) {
  const server = createHttpServer(async (req, res) => {
    try {
      requireFixture(req.method === 'POST' && req.url === modelPath + '/chat/completions', 'Unexpected offline model endpoint.');
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        requireFixture(body.length <= 1_048_576, 'Offline model request exceeded the fixture limit.');
      }
      const request = JSON.parse(body);
      const { action, finish, delta } = scriptModelReply(request);
      requireFixture(action === 'auxiliary' || (action === 'call' ? evidence.call === 0 : evidence.call === 1 && evidence.echo === 0),
        'Unexpected Team call or echo sequence in the offline model fixture.');
      evidence[action]++;
      const id = `chatcmpl-offline-${++evidence.requests}`;
      const base = { id, created: Math.floor(Date.now() / 1000), model: modelId };
      const usage = { prompt_tokens: 16, completion_tokens: 8, total_tokens: 24 };
      const message = { role: 'assistant', ...delta };
      if (request.stream === true) {
        if (message.tool_calls) message.tool_calls[0].index = 0;
        const frames = [
          { choices: [{ index: 0, delta: message, finish_reason: null }] },
          { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
          { choices: [], usage },
        ];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(frames.map(frame => `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...frame })}\n\n`).join('') + 'data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finish }], usage }));
      }
    } catch (error) {
      evidence.rejected++;
      const message = error instanceof OfflineWitnessFailure ? error.message : 'Invalid offline model request.';
      console.error('Offline model fixture rejected a request. ' + message);
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message } }));
    }
  });
  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(path, ok);
  });
  return () => new Promise(ok => { server.close(ok); server.closeAllConnections(); });
}

function modelConfig(toolNames, selected) {
  const id = selected.slice('opencode/'.length);
  const provider = '@opencode/ai/providers/openai-compatible';
  const settings = { baseURL: `http://127.0.0.1:${modelPort}${modelPath}` };
  return {
    model: selected, small_model: selected, enabled_providers: ['opencode'],
    agents: Object.fromEntries(['title', 'summary', 'compaction'].map(name => [name, { model: selected }])),
    providers: { opencode: {
      package: provider, settings,
      models: { [id]: { modelID: id, package: provider, settings,
        capabilities: { tools: true, input: ['text'], output: ['text'] } } },
    } },
    policies: [{ action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: 'opencode', effect: 'allow' }],
    permissions: [{ action: '*', resource: '*', effect: 'deny' },
      ...toolNames.map(action => ({ action, resource: '*', effect: 'allow' }))],
  };
}

export async function mountOfflineRouter(host, routing, session) {
  const { createVolatile } = await import('@deepseek-ai/cosmokit');
  const { AgentAdapterRegistry, createOpenCodeAdapter, inject, TeamRouter } = await import('../../src/index.ts');
  const stateDir = join(host.directory, 'routes');
  const adapterRegistry = new AgentAdapterRegistry([createOpenCodeAdapter(stateDir, session)]);
  host.routerFiber = await host.ctx.plugin({ name: 'octopus-offline-smoke', inject, async apply(ctx) {
    await new TeamRouter(ctx, { routing: createVolatile(routing), stateDir }, { adapterRegistry }).start();
  } });
}

export function offlinePhase(input) {
  requireFixture(input.command === offlineCommand && !input.thread, 'Expected the pinned OpenCode CLI and a fresh ACP session.');
  const tools = input.mcp?.toolNames.map(name => input.mcp.serverName + '_' + name) ?? [];
  if (input.prompt !== undefined) {
    requireFixture(input.model === offlineModel && tools.length === 1 && tools[0] === getTool,
      'The offline prompt requires its fixture model and Team get grant.');
    return 'turn';
  }
  if (!input.mcp) return 'probe';
  requireFixture(tools.length === 1 && tools[0] === phases['mcp-probe'].tools[0], 'Expected the offline MCP discovery grant.');
  return 'mcp-probe';
}

export function offlineAcpLaunch(phase, dir, selected = offlineModel) {
  requireFixture(Object.hasOwn(phases, phase), 'Unknown offline ACP phase.');
  requireFixture(selected === offlineModel || (phase === 'probe' && selected === offlineForkModel), 'Unknown offline fixture model.');
  const { tools, mcp, model } = phases[phase];
  const names = ['workspace', 'rules', 'data'];
  if (mcp) names.push('mcp.sock');
  if (model) names.push('model.sock');
  const libs = '/lib/x86_64-linux-gnu';
  const loader = '/lib64/ld-linux-x86-64.so.2';
  const args = [...testSandbox, '--tmpfs', '/home/agent', '--perms', '0700', '--dir', '/tmp/runtime',
    '--ro-bind', '/proc/self/fd/3', '/bin/opencode', '--ro-bind', socat, '/bin/socat',
    '--ro-bind', '/usr/bin/dash', '/bin/sh', '--ro-bind', libs, libs, '--ro-bind', loader, loader,
    '--ro-bind', join(dir, 'hosts'), '/etc/hosts', '--ro-bind', join(dir, 'passwd'), '/etc/passwd'];
  const environment = {
    HOME: '/home/agent', PATH: '/bin', SHELL: '/bin/sh', TMPDIR: '/tmp', XDG_RUNTIME_DIR: '/tmp/runtime',
    OPENCODE_DB: '/data/opencode.db', OPENCODE_CONFIG_DIR: '/rules', OPENCODE_CONFIG_CONTENT: JSON.stringify(modelConfig(tools, selected)),
    OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
    OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1',
  };
  for (const [name, value] of Object.entries(environment)) args.push('--setenv', name, value);
  // Parent pins each scratch entry before spawn. Close the inherited descriptors
  // in the shell after bwrap has mounted them, including the writable data fd.
  let command = 'exec 3<&-';
  for (const [index, name] of names.entries()) {
    const fd = index + 4;
    args.push(name === 'data' ? '--bind' : '--ro-bind', '/proc/self/fd/' + fd, '/' + name);
    command += ` ${fd}<&-`;
  }
  command += '; ';
  for (const [port, socket] of [...(mcp ? [[mcpPort, '/mcp.sock']] : []), ...(model ? [[modelPort, '/model.sock']] : [])]) {
    command += `socat TCP4-LISTEN:${port},bind=127.0.0.1,reuseaddr,fork UNIX-CONNECT:${socket} </dev/null >&2 & ` +
      `socat -u STDIN TCP4:127.0.0.1:${port},retry=20,interval=0.05 </dev/null || exit 1; `;
  }
  args.push('--chdir', '/workspace', '--remount-ro', '/', '--', '/bin/sh', '-c', command + 'exec /bin/opencode acp');
  return { args, names };
}

export async function pinOfflineAsset(shared, name) {
  requireFixture(['workspace', 'rules', 'data', 'mcp.sock', 'model.sock'].includes(name), 'Unknown offline ACP asset.');
  // O_PATH keeps a stable inode without opening a socket, FIFO or device for IO.
  const handle = await open(join(shared, name), 0x200000 | constants.O_NOFOLLOW);
  try {
    const st = await handle.stat();
    requireFixture(name.endsWith('.sock') ? st.isSocket() : st.isDirectory(), 'Unexpected offline ACP asset type.');
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

async function runSibling(phase, socket, dir, shared, binaryFd) {
  const { args, names } = offlineAcpLaunch(phase, dir);
  const handles = [];
  try {
    for (const name of names) handles.push(await pinOfflineAsset(shared, name));
    if (socket.destroyed) return;
    const child = spawn(bwrap, args, { cwd: '/', env: {},
      stdio: ['pipe', 'pipe', 'pipe', binaryFd, ...handles.map(handle => handle.fd)] });
    await relayOfflineAcp(socket, child);
  } finally {
    await Promise.all(handles.map(handle => handle.close()));
  }
}

export async function relayOfflineAcp(socket, child) {
  const closed = processClosed(child);
  let stopping = false;
  const stop = () => {
    stopping = true;
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  socket.once('end', stop).once('close', stop);
  // The socket's path selected the launch phase before any ACP bytes arrived.
  child.stdin.on('error', () => {}); // The process exit supplies the diagnostic.
  child.stderr.resume();
  socket.pipe(child.stdin);
  child.stdout.pipe(socket, { end: false });
  const status = await closed;
  requireFixture(status === 0 || (stopping && status === 'SIGKILL'), `Exited (${status}) before completing the relay.`);
}

async function startAcpController(dir, shared, sockets, binaryFd) {
  const servers = [];
  const peers = new Set();
  let active, failed = false;
  async function close() {
    for (const peer of peers) peer.destroy();
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    await active;
  }
  try {
    for (const phase of Object.keys(phases)) {
      const server = createServer({ allowHalfOpen: true }, socket => {
        peers.add(socket);
        socket.on('error', () => socket.destroy());
        socket.once('close', () => peers.delete(socket));
        if (active) {
          failed = true;
          console.error('FAIL [offline ACP controller] simultaneous ACP request.');
          socket.destroy();
          return;
        }
        active = runSibling(phase, socket, dir, shared, binaryFd).catch(error => {
          failed = true;
          const message = error instanceof OfflineWitnessFailure ? error.message : 'Could not set up the fixed mounts or relay.';
          console.error(`FAIL [offline ACP ${phase} sandbox] ${message}`);
        }).finally(() => {
          active = undefined;
          socket.end();
        });
      });
      servers.push(server);
      await new Promise((ok, fail) => { server.once('error', fail); server.listen(join(sockets, phase + '.sock'), ok); });
    }
    return { close, assertHealthy() {
      requireFixture(!failed, 'The offline ACP controller recorded a failed sandbox or relay.');
    } };
  } catch (error) { await close(); throw error; }
}

// The isolated DSH worker stages only synthetic files and owns both production
// ACP exchange and its grant. The outer process launches each sibling bwrap.
export function createOfflineSession(onClosed) {
  const evidence = { requests: 0, call: 0, echo: 0, auxiliary: 0, rejected: 0, closed: 0 };
  async function session(input) {
    await verifyOfflineNamespace();
    const phase = offlinePhase(input);
    const workspace = join(slot, 'workspace');
    const rules = join(slot, 'rules');
    const data = join(slot, 'data');
    let closeModel, closeMcp;
    try {
      await Promise.all([mkdir(workspace), mkdir(rules), mkdir(data)]);
      if (input.workspace) await projectWorkspace(input.workspace, workspace, input.signal);
      await writeFile(join(rules, 'AGENTS.md'), 'The workspace is a read-only synthetic source snapshot.\n\n' + (input.instructions ?? '') + '\n');
      if (input.mcp) closeMcp = await input.mcp.openSocket(slot, input.signal);
      if (phase === 'turn') closeModel = await startModel(join(slot, 'model.sock'), evidence);
      input.signal.throwIfAborted();
      const socket = createConnection({ path: join(control, phase + '.sock'), allowHalfOpen: true });
      const peer = Object.assign(new EventEmitter(), { stdin: socket, stdout: socket, stderr: new PassThrough() });
      const closed = new Promise(resolve => socket.once('close', () => {
        peer.emit('close', 'offline ACP relay closed');
        resolve();
      }));
      socket.once('end', () => socket.end());
      try {
        const result = await exchange(peer, input.signal, input);
        return phase === 'probe' ? { ...result, keylessCatalog: offlineCatalog() } : result;
      }
      finally { socket.end(); await closed; }
    } finally {
      try {
        await closeMcp?.();
        if (phase === 'turn' && closeMcp) {
          await onClosed(join(slot, 'mcp.sock'));
          evidence.closed++;
        }
      } finally {
        try { await closeModel?.(); }
        finally { await Promise.all([workspace, rules, data].map(path => rm(path, { recursive: true, force: true }))); }
      }
    }
  }
  return { session, evidence };
}
