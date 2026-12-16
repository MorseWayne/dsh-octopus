import assert from 'node:assert/strict';
import { Agent, createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { Duplex, PassThrough, Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig, parseRoutingConfig } from '../src/core/routing-policy.ts';
import { OPENCODE_LOGIN_PATH } from '../src/core/opencode-login.ts';
import { OpenCodeFailure } from '../src/core/opencode.ts';
import { LOCAL_AGENT_START_PATH, LOCAL_AGENT_PREVIEW_PATH } from '../src/core/local-agent-runs.ts';
import { loginCatalog, projectProviders } from '../src/adapter/engines/opencode/service-catalog.ts';
import type { LocalAgentExecutionRequest } from '../src/adapter/agents/types.ts';

const provider = 'studio-new';
const model = provider + '/lab/org/types/v1:chat';
const target = { agent: 'opencode', model };
const primary = { channel: 'local', ...target };
const status = { action: 'status' };
const refresh = { action: 'refresh' };
const path = '/' + OPENCODE_LOGIN_PATH;
const origin = 'http://127.0.0.1:3080';
const lan = { origin: 'http://192.168.31.130:3080', host: '192.168.31.130:3080' };
const https = { origin: 'https://example.test:8443', host: 'example.test:8443' };
const forged = { host: 'other.test', forwarded: 'host=' + lan.host + ';proto=https', 'x-forwarded-host': lan.host };
const marker = 'SOURCE_WITNESS';
const modelRef = { providerID: provider, id: model.slice(provider.length + 1) };
const skillText = 'SKILL-WITNESS Use concise sentences.';
const pin = '68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b';

function reset() {
  return {
    isolated: false, shellProbes: 0, commands: [] as string[], duringCommand: undefined as (() => Promise<void>) | undefined,
    realProbe: undefined as ((signal:AbortSignal) => Promise<boolean>) | undefined,
    onProbe: undefined as (() => Promise<void>) | undefined,
    onSelect: undefined as (() => Promise<void>) | undefined,
    onCleanup: undefined as (() => void) | undefined,
    stageEdit: undefined as ((checkout: string) => void) | undefined,
    serviceVersion: '2.5.1', models: new Map([[model, 'studio-auth']]), probes: 0, reads: 0, starts: 0, prompts: 0,
    images: [] as string[], image:false, effort:false, selectedEffort:'', editable: false, resumable: false, sessions: new Map<string, { mode: string; messages: any[] }>(),
    sent: [] as string[], loads: 0, proposals: 0, afterPrompt: undefined as (() => void) | undefined,
    failure: '', duringRead: undefined as (() => Promise<void>) | undefined, projected: '',
    afterSubmit: undefined as (() => void) | undefined,
    hold: undefined as Promise<void> | undefined,
    steers: [] as { type:'user'; id:string; text:string }[],
  };
}
let peer = reset();

// Exercise the HTTP request handler in process in the shell fixtures. The
// other integration cases keep their real loopback server.
let requestHandler: Function | undefined;
async function workspaceFetch(url: string, init: RequestInit) {
  if (!requestHandler) return fetch(url, init);
  const req = Object.assign(Readable.from([Buffer.from(String(init.body))]), {
    url: '/mcp', method: init.method, socket: { localPort: 8081 }, headers: { ...init.headers, host: new URL(url).host },
  });
  const response = Promise.withResolvers<Response>();
  const res = Object.assign(new EventEmitter(), {
    status: 0,
    writeHead(status: number) { this.status = status; },
    end(body?: string) { res.emit('finish'); response.resolve(new Response(body, { status: this.status })); },
  });
  await requestHandler(req, res);
  return response.promise;
}

const stubs = {
  // Only the directory-replacement fixtures substitute the writable tool.
  // The adapter owns the real staging, cleanup, publication and binding.
  editBridge(checkout: string, signal: AbortSignal, check: () => void) {
    const stage = peer.stageEdit;
    if (!stage) return;
    return {
      readOnly:false, descriptor:{name:'octopus'}, async waitUntilReady() {},
      arm() { signal.throwIfAborted(); check(); stage(checkout); },
      finish() { check(); }, async close() {},
    };
  },
  createServer(options: object, handler: Function) {
    if (!peer.isolated) return createServer(options, handler as never);
    assert.equal(requestHandler, undefined);
    requestHandler = handler;
    const server = Object.assign(new EventEmitter(), {
      listen() { queueMicrotask(() => server.emit('listening')); },
      address: () => ({ port: 8081 }),
      close() { requestHandler = undefined; },
      closeAllConnections() {},
    });
    return server;
  },
  async probeReadOnlyShell(signal: AbortSignal) {
    peer.shellProbes++;
    return peer.realProbe ? peer.realProbe(signal) : peer.isolated;
  },
  async readOnlyShell(snapshot: string) {
    assert.equal(peer.isolated, true);
    return async (command: string, signal: AbortSignal) => {
      signal.throwIfAborted();
      assert.equal(snapshot, peer.projected);
      assert.deepEqual(readdirSync(join(snapshot, 'src')), ['sample.ts']);
      assert.equal(command, 'cat src/sample.ts');
      peer.commands.push(command);
      await peer.duringCommand?.();
      return JSON.stringify({ exitCode: 0, stdout: readFileSync(join(snapshot, 'src/sample.ts'), 'utf8'), stderr: '' });
    };
  },
  async steerLogin(input: { check():void }, text: string) {
    input.check();
    if (peer.failure === 'late-steer') return;
    if (peer.failure === 'ambiguous-steer') throw new Error('private diagnostics');
    const id = 'msg_steer' + peer.steers.length;
    peer.steers.push({ type:'user', id, text });
    return id;
  },
  createManagedService() {
    const agent = new Agent();
    Object.assign(agent, { createConnection: stubs.connect });
    return {
      checkSettings() {}, dispose() { agent.destroy(); },
      use(signal: AbortSignal, run: Function) {
        return run({ agent, authorization: 'Basic synthetic', port: 8192, checkOutput() {} }, signal);
      },
    };
  },
  connect({ host, port }: { host: string; port: number }) {
    assert.deepEqual([host, port], ['127.0.0.1', 8192]);
    const socket = new Duplex({ read() {}, write(chunk, _, done) {
      const request = String(chunk);
      assert.match(request, /^GET /);
      assert.match(request, /Authorization: Basic synthetic/i);
      const path = request.split(' ')[1]!;
      const match = /^\/api\/(?:experimental\/)?session\/(session-\d+)(.*)$/.exec(path);
      const thread = match?.[1] ?? '';
      const record = peer.sessions.get(thread);
      if (path !== '/api/info') assert.ok(record, path);
      let body: unknown;
      if (path === '/api/info') body = { pid: 4100, version: '2.5.1' };
      else if (path === '/api/session/' + thread) body = { data: {
        id: thread, agent: peer.failure === 'foreign-mode' ? 'different-owner' : record!.mode, model: modelRef, location: { directory: '/workspace' },
        permissions: peer.failure === 'extra-grant' ? [{ action: 'shell', effect: 'allow' }] : [],
        outcome: 'succeeded', time: { created: 10 },
      } };
      else if (path === '/api/session/' + thread + '/message?limit=200&order=asc') body = { data: record!.messages };
      else if (path === '/api/session/' + thread + '/inbox') body = { data: peer.failure === 'inbox' ? [{ text: 'foreign' }] : [] };
      else if (path === '/api/experimental/session/' + thread + '/instructions/entries')
        body = { data: peer.failure === 'instructions' ? [{ key: 'outside' }] : [] };
      else assert.fail(path);
      done();
      queueMicrotask(() => {
        socket.push('HTTP/1.1 200 fixture\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n' + JSON.stringify(body));
        socket.push(null);
      });
    } });
    queueMicrotask(() => socket.emit('connect'));
    return socket;
  },
  async readLoginCatalog(signal: AbortSignal) {
    peer.reads++;
    await peer.duringRead?.();
    signal.throwIfAborted();
    if (peer.failure === 'data-directory') throw new OpenCodeFailure('opencode_data_directory');
    if (peer.failure === 'service') throw new OpenCodeFailure('opencode_service', 'catalog_not_ready');
    if (peer.failure === 'auth') throw new OpenCodeFailure('opencode_auth');
    if (peer.failure === 'unexpected') throw new Error('private-service-body');
    const rows = Object.assign(new Map(peer.models), { version: peer.serviceVersion });
    if (peer.image || peer.effort) Object.assign(rows, {capabilities:new Map([[model,{
      model,image:peer.image,efforts:peer.effort?['high']:[],
    }]])});
    return rows;
  },
  async sandboxSession(input: { catalogProbe?: boolean }) {
    assert.equal(input.catalogProbe, true);
    peer.probes++;
    await peer.onProbe?.();
    return { models: [], version: '2.5.1', declared: { httpMcp: peer.editable, image:peer.image, loadSession: peer.resumable } };
  },
  async trustedFile(path: string) { return path; },
  async openCodeCliFingerprint(_command: string, digest: string) { assert.equal(digest, pin); return 'binding'; },
  async snapshotOpenCodeCli(_command: string, digest: string, binding: string) {
    assert.deepEqual([digest, binding], [pin, 'binding']);
    if (peer.failure === 'swap-data') {
      const data = join(process.env.XDG_DATA_HOME!, 'opencode');
      await rename(data, data + '-old');
      await mkdir(data, { mode: 0o700 });
    }
    return { fd: 27, async close() { peer.onCleanup?.(); } };
  },
  spawnOwnedProcess(bin: string, args: string[], cwd: string, env: object, options: object) {
    peer.starts++;
    assert.deepEqual([bin, cwd, env, options], ['/usr/bin/bwrap', '/', {}, { useDelegation: false, pinnedFile: 27 }]);
    assert.deepEqual(args.slice(-3), ['--', '/bin/opencode', 'acp']);
    assert.ok(args.includes('--clearenv'));
    assert.ok(!args.includes('/bin/sh') && !args.includes('/bin/bash'));
    assert.deepEqual(args.slice(args.indexOf('--bind'), args.indexOf('--bind') + 3),
      ['--bind', join(process.env.XDG_DATA_HOME!, 'opencode'), '/native/opencode']);
    const mountIndex = args.indexOf('/workspace');
    assert.equal(args[mountIndex-2], '--ro-bind');
    const root = peer.projected = args[mountIndex-1]!;
    for (const p of ['.env', 'AGENTS.md', 'src/link.ts', '.opencode', 'sessions']) assert.equal(existsSync(join(root,p)), false);
    const config = JSON.parse(args[args.indexOf('OPENCODE_CONFIG_CONTENT') + 1]!);
    const mode = config.default_agent;
    const editing = mode.startsWith('octopus-edit-');
    const sharing = config.permissions.some((p:any)=>p.action==='dsh_octopus_workspace_list');
    const projection = config.permissions.some((p:any)=>p.action==='octopus_workspace_list');
    const shell = config.permissions.some((p:any)=>p.action==='octopus_workspace_shell');
    if (shell) assert.match(config.agents[mode].system, /No network, Git history/);
    let rpc: (method:string, params?:object) => Promise<any>;
    assert.match(mode, /^octopus-(read|edit)-[a-f0-9]+$/);
    assert.deepEqual(config.enabled_providers, [provider]);
    assert.ok(Object.values(config.agents).every((a: any) => a.model === model));
    assert.equal(config.small_model, model);
    assert.ok(config.permissions.every((p: any) => p.effect === 'deny' || (sharing ? p.action.startsWith('dsh_octopus_') :
      projection ? ['read','octopus_workspace_list','octopus_workspace_search', ...(peer.isolated ? ['octopus_workspace_shell'] : [])].includes(p.action) : p.action === (editing ? 'octopus_workspace' : 'read'))));
    assert.ok(config.policies.some((p: any) => p.action === 'tool.use' && p.effect === 'deny' && p.resource === '*'));
    assert.deepEqual(config.policies.filter((p: any) => p.action === 'provider.use' && p.effect === 'allow')
      .map((p: any) => p.resource), [provider]);
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const send = (data: object) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n');
    let sessionId = 'session-' + peer.starts;
    const update = (update: object, session = sessionId) => send({ method: 'session/update', params: { sessionId: session, update } });
    const optionsFor = (selected: string) => [
      { id: 'model', type: 'select', currentValue: selected, options: peer.failure === 'missing' ? [] : [
        { value: model }, ...(peer.failure === 'conflict' ? [{ value: model }] : []),
        ...(peer.failure === 'other-provider' ? [{ value: 'other/free' }] : [])] },
      ...(peer.effort ? [{id:'effort',type:'select',currentValue:peer.selectedEffort,options:[{value:'high'}]}] : []),
      { id: 'mode', type: 'select', currentValue: peer.failure === 'mode' ? 'build' : mode, options: [{ value: mode }] },
    ];
    child.stdin.on('data', async chunk => {
      const { id, method, params } = JSON.parse(chunk.toString());
      if (!method || method === 'session/cancel') return;
      const reply = (result: object) => send({ id, result });
      if (method === 'initialize') return reply({ protocolVersion: 1, agentInfo: { name: 'OpenCode', version: '2.5.1' },
        agentCapabilities: { promptCapabilities:{image:peer.image}, mcpCapabilities:{http:peer.editable}, loadSession: peer.resumable && peer.failure !== 'no-load', sessionCapabilities: { resume: {} } } });
      if (editing && peer.stageEdit && method === 'session/new') {
        assert.deepEqual(params.mcpServers,[{name:'octopus'}]);
        params.mcpServers = [];
      } else if ((editing || sharing || projection) && (method === 'session/new' || method === 'session/load')) {
        const [bridge] = params.mcpServers;
        assert.equal(bridge.name, sharing ? 'dsh_octopus' : 'octopus');
        rpc = async (method, data={}) => {
          const r = await workspaceFetch(bridge.url, {method:'POST',headers:{authorization:bridge.headers[0].value,'content-type':'application/json'},
            body:JSON.stringify({ jsonrpc:'2.0',id:1,method,params:data })});
          return r.ok ? (await r.json()).result : r.status;
        };
        await rpc('initialize',{protocolVersion:'2025-06-18'});
        if (!sharing) assert.equal(await rpc('tools/call',{name:'workspace',arguments:{command:'exit 0'}}),403);
        const tools = (await rpc('tools/list')).tools;
        if (projection) assert.deepEqual(tools.map((tool:any) => tool.name),
          ['workspace_list','workspace_search', ...(shell ? ['workspace_shell'] : [])]);
        else assert.equal(tools[0].name,sharing ? 'workspace_list' : 'workspace');
        params.mcpServers=[];
      }
      if (method === 'session/new') {
        assert.deepEqual(params, { cwd: '/workspace', mcpServers: [] });
        peer.sessions.set(sessionId, { mode, messages: [] });
        return reply({ sessionId, configOptions: optionsFor(model) });
      }
      if (method === 'session/load') {
        sessionId = params.sessionId;
        assert.deepEqual(params, { sessionId, cwd: '/workspace', mcpServers: [] });
        peer.loads++;
        const record = peer.sessions.get(sessionId)!;
        assert.equal(record.mode, mode);
        if (peer.failure === 'missing-thread') return send({ id, error: { code: -32602 } });
        for (const msg of record.messages) {
          if (['idle', 'agent-switched', 'model-switched'].includes(msg.type)) continue;
          if (msg.type === 'user') {
            update({ sessionUpdate: 'user_message_chunk', messageId: msg.id,
              content: { type: 'text', text: peer.failure === 'changed-replay' ? 'altered' : msg.text } });
            continue;
          }
          for (const part of msg.content) {
            if (part.type === 'tool') {
              update({ sessionUpdate: 'tool_call', kind: part.name === 'read' ? 'read' : 'other', name: part.name, toolCallId: part.id,
                status: 'pending', rawInput: part.state.input });
              update({ sessionUpdate: 'tool_call_update', toolCallId: part.id, status: 'completed',
                locations: part.name === 'read' ? [{ path: part.state.input.path }] : [], ...(peer.failure === 'changed-tool' && { content: ['foreign'] }) });
            } else update({ sessionUpdate: 'agent_message_chunk', messageId: msg.id, content: part });
          }
        }
        return reply({ configOptions: optionsFor(peer.failure === 'wrong-model' ? provider + '/wrong' : model),
          ...(peer.failure === 'foreign-thread' && { sessionId: 'foreign' }) });
      }
      assert.equal(params.sessionId, sessionId);
      if (method === 'session/set_config_option') {
        if (params.configId === 'mode') {
          assert.equal(params.value, mode);
          peer.sessions.get(sessionId)!.messages.push({ type: 'agent-switched', agent: mode, id: 'switch' });
          return reply({ configOptions: optionsFor(model) });
        }
        if (params.configId === 'effort') {
          assert.equal(params.value,'high');
          peer.selectedEffort = peer.failure === 'effort' ? 'low' : params.value;
          return reply({configOptions:optionsFor(model)});
        }
        assert.deepEqual(params, { sessionId, configId: 'model', value: model });
        await peer.onSelect?.();
        if (peer.failure === 'permission') return send({ method: 'session/request_permission', id: 99, params: { sessionId } });
        if (peer.failure === 'replay') update({ sessionUpdate: 'agent_message_chunk', messageId: 'old', content: { type: 'text', text: 'private-history' } });
        if (peer.failure === 'directories') return reply({ configOptions: optionsFor(model), additionalDirectories: ['/native'] });
        return reply({ configOptions: optionsFor(peer.failure === 'model' ? 'studio-new/changed' : model) });
      }
      assert.equal(method, 'session/prompt');
      peer.prompts++;
      peer.afterSubmit?.();
      if (peer.hold) await peer.hold;
      peer.sent.push(params.prompt[0].text);
      assert.match(params.prompt[0].text, /Inspect src\/sample.ts/);
      const messageId = 'msg' + peer.prompts;
      const message = (text: string) => ({ sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text } });
      if (params.prompt[1]?.type==='image') {
        peer.images = params.prompt.slice(1).map((part:any) => part.mimeType);
        assert.equal(params.prompt[1].mimeType,'image/png');
        assert.deepEqual(readdirSync(root),[]);
        assert.ok(config.permissions.every((p:any)=>p.effect==='deny'));
        update(message('Picture inspected'));
        return reply({stopReason:'end_turn'});
      }
      if (projection) {
        const parts = [];
        for (const tool of ['workspace_list','workspace_search', ...(shell ? ['workspace_shell'] : [])]) {
          const call = `${tool}-${peer.prompts}`;
          const input = tool === 'workspace_shell' ? {command:'cat src/sample.ts'} : tool === 'workspace_list' ? {} : { query: marker };
          const name = 'octopus_' + tool;
          update({sessionUpdate:'tool_call',name,kind:'other',status:'pending',toolCallId:call,rawInput:input});
          update({sessionUpdate:'tool_call_update',kind:'other',status:'in_progress',toolCallId:call,rawInput:input});
          if (peer.failure === 'workspace-failed' || peer.failure === 'workspace-input') {
            if (peer.failure === 'workspace-input') await rpc!('tools/call',{name:tool,arguments:{command:'never execute'}});
            update({sessionUpdate:'tool_call_update',toolCallId:call,status:'failed',rawOutput:'PRIVATE-CONFIG'});
            return;
          }
          const result = await rpc!('tools/call',{name:tool,arguments:input});
          if (!result) {
            update({sessionUpdate:'tool_call_update',toolCallId:call,status:'failed',rawOutput:'PRIVATE-CONFIG'});
            return;
          }
          const output = JSON.parse(result.content[0].text);
          if (tool === 'workspace_shell') assert.deepEqual(output, {exitCode:0, stdout:marker, stderr:''});
          else {
            assert.deepEqual(output.items.map((i:any) => i.path), ['src/sample.ts']);
            if (tool === 'workspace_search') assert.deepEqual(output.items[0], { path:'src/sample.ts', line:1, excerpt:marker });
          }
          update({sessionUpdate:'tool_call_update',toolCallId:call,status:'completed',locations:[]});
          parts.push({type:'tool',id:call,name,state:{input,status:'completed'}});
        }
        update(message('Projection verified'));
        peer.sessions.get(sessionId)!.messages.push({type:'user',id:'user'+peer.prompts,text:params.prompt[0].text},
          {type:'assistant',id:messageId,agent:mode,model:modelRef,content:[...parts,{type:'text',text:'Projection verified'}]},
          {type:'idle',outcome:'succeeded',id:'idle'+peer.prompts});
        return reply({stopReason:'end_turn'});
      }
      if (sharing) {
        const call='shared-'+peer.prompts;
        const name='dsh_octopus_workspace_list';
        update({sessionUpdate:'tool_call',name,kind:'other',status:'pending',toolCallId:call,rawInput:{}});
        const result=await rpc!('tools/call',{name:'workspace_list',arguments:{}});
        assert.match(result.content[0].text,/sample.ts/);
        update({sessionUpdate:'tool_call_update',toolCallId:call,status:'completed',locations:[]});
        update(message('Approved context verified'));
        return reply({stopReason:'end_turn'});
      }
      if (editing && peer.stageEdit) {
        update(message('Staged edit'));
        peer.sessions.get(sessionId)!.messages.push({type:'user',id:'user',text:params.prompt[0].text},
          {type:'assistant',id:messageId,agent:mode,model:modelRef,content:[{type:'text',text:'Staged edit'}]},
          {type:'idle',outcome:'succeeded',id:'idle'});
        return reply({stopReason:'end_turn'});
      }
      if (editing) {
        assert.deepEqual(readdirSync(root), []);
        const call = 'workspace-' + peer.prompts;
        const input = {command: 'set -e; test ! -e /native; test ! -e .git; test ! -e /bin/opencode; ' +
          'printf revised > src/sample.ts; printf added > src/new.ts; grep revised src/sample.ts'};
        update({sessionUpdate:'tool_call',name:'octopus_workspace',kind:'other',status:'pending',toolCallId:call,rawInput:input});
        update({sessionUpdate:'tool_call_update',kind:'other',status:'in_progress',toolCallId:call,rawInput:input});
        if (peer.failure === 'invalid-command') {
          await rpc!('tools/call',{name:'workspace', arguments:{...input,unexpected:'PRIVATE-CONFIG'}});
          update({sessionUpdate:'tool_call_update',toolCallId:call,status:'failed',rawOutput:'PRIVATE-CONFIG'});
          return;
        }
        const nonzero = await rpc!('tools/call',{name:'workspace', arguments:{command:'exit 7'}});
        assert.equal(JSON.parse(nonzero.content[0].text).exitCode,7);
        const result = await rpc!('tools/call',{name:'workspace', arguments:input});
        assert.equal(JSON.parse(result.content[0].text).exitCode,0,result.content[0].text);
        update({sessionUpdate:'tool_call_update',toolCallId:call,status:'completed',locations:[]});
        update(message('Checked edits'));
        peer.sessions.get(sessionId)!.messages.push({ type:'user', id:'user'+peer.prompts, text:params.prompt[0].text },
          {type:'assistant',id:messageId,agent:mode,model:modelRef,content:[
            { type:'tool',id:call,name:'octopus_workspace',state:{input,status:'completed'} },
            {type:'text',text:'Checked edits'}]}, {type:'idle',outcome:'succeeded',id:'idle'+peer.prompts});
        peer.afterPrompt?.();
        return reply({stopReason:'end_turn'});
      }
      if (!config.permissions.some((p: any) => p.effect === 'allow')) {
        peer.proposals++;
        assert.deepEqual(readdirSync(root), []);
        assert.doesNotMatch(peer.sent.at(-1)!, /UNAPPROVED|PRIVATE-CONFIG/);
        assert.match(peer.sent.at(-1)!, /SOURCE_WITNESS/);
        assert.ok(!config.policies.some((p: any) => p.action === 'tool.use' && p.effect === 'allow'));
        if (peer.failure === 'proposal-tool') update({ sessionUpdate: 'tool_call', kind: 'read', toolCallId: 't' });
        update(message(JSON.stringify({ path: peer.failure === 'proposal-path' ? 'src/other.ts' : 'src/sample.ts', content: 'REPLACED\n' })));
        peer.afterPrompt?.();
        return reply({ stopReason: 'end_turn' });
      }
      if (!peer.resumable) update(message('private-history'), 'other-session');
      const toolCallId = 'tool' + peer.prompts;
      update({ sessionUpdate: 'tool_call', name: 'read', kind: peer.failure === 'shell' ? 'execute' : 'read', toolCallId, status: 'pending' });
      const path = peer.failure === 'escape' ? '/workspace/../native/opencode' : '/workspace/src/sample.ts';
      update({ sessionUpdate: 'tool_call_update', toolCallId, kind: 'read', rawInput: { path }, status: 'in_progress' });
      update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', locations: [{ path }] });
      const answer = peer.failure === 'secret' ? 'sk-synthetic-credential' : peer.failure === 'skill-echo'
        ? skillText : readFileSync(join(root, 'src/sample.ts'), 'utf8');
      update(message(answer));
      peer.sessions.get(sessionId)!.messages.push({ type: 'user', id: 'user' + peer.prompts, text: params.prompt[0].text },
        ...peer.steers.splice(0),
        { type: 'assistant', id: messageId, agent: mode, model: modelRef, content: [
          { type: 'tool', id: toolCallId, name: 'read', state: { input: { path }, status: 'completed' } },
          { type: 'text', text: answer }] }, { type: 'idle', outcome: 'succeeded', id: 'idle' + peer.prompts });
      peer.afterPrompt?.();
      return reply({ stopReason: 'end_turn', usage: { totalTokens: 20 } });
    });
    return { child, stop() { child.emit('close'); } };
  },
};

const key = Symbol.for('octopus.login-fixture');
Reflect.set(globalThis, key, stubs);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const caller = context.parentURL ?? '';
    const mock = (names: string, other = '') => ({ shortCircuit: true,
      url: 'data:text/javascript,' + encodeURIComponent(other + 'export const {' + names + '}=globalThis[Symbol.for("octopus.login-fixture")]') });
    // User namespaces may map the system owner to nobody. Normalize only
    // system ancestors outside the fixture, never the data directory itself.
    if (caller.endsWith('/opencode/native-directory.ts') && specifier === 'node:fs/promises' && statSync('/').uid === 65534)
      return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(`
        import { open as original, realpath } from 'node:fs/promises';
        import { tmpdir } from 'node:os';
        export async function open(...args) {
          const file = await original(...args);
          const path = await realpath('/proc/self/fd/' + file.fd);
          if (path === '/' || tmpdir().startsWith(path + '/')) {
            const stat = file.stat.bind(file);
            file.stat = async options => {
              const result = await stat(options);
              if (result.uid === 65534n) result.uid = 0n;
              return result;
            };
          }
          return file;
        }
      `) };
    if ((caller.endsWith('/opencode/native-login.ts') && specifier === './managed-service.ts') ||
        (caller.endsWith('/dsh/runtime.ts') && specifier.endsWith('/managed-service.ts'))) return mock('createManagedService');
    if (caller.endsWith('/opencode/native-login.ts') && specifier === './native-service.ts')
      return mock('readLoginCatalog', 'export {readLoginHistory} from "' + new URL(specifier, caller) + '";');
    if (caller.endsWith('/opencode/login-workspace.ts') && specifier === 'node:http') return mock('createServer');
    if (specifier.endsWith('/read-only-shell.ts')) return mock('readOnlyShell,probeReadOnlyShell');
    if (caller.endsWith('/agents/opencode-adapter.ts') && specifier.endsWith('/sandbox.ts'))
      return mock('sandboxSession', 'export {assertTrustedDirectory} from "' + new URL(specifier, caller) + '";');
    if (caller.endsWith('/opencode/login-session.ts')) {
      if (specifier === './login-workspace.ts') return mock('editBridge', `
        import * as real from "${new URL(specifier,caller)}";
        export const {workspaceTool,openProjectionWorkspace} = real;
        export const openLoginWorkspace = (...args) => editBridge(...args) ?? real.openLoginWorkspace(...args);
      `);
      if (specifier === './login-steer.ts') return mock('steerLogin');
      if (specifier === 'node:fs/promises') return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(
        'export * from "node:fs/promises";export const lstat=async()=>({isSymbolicLink:()=>false})') };
      if (specifier === './sandbox.ts') return mock('trustedFile', 'import {assertTrustedDirectory as verify} from "' + new URL(specifier, caller) +
        '"; import {statSync} from "node:fs"; export const assertTrustedDirectory=(dir,uid)=>verify(dir,uid,statSync("/").uid);');
      if (specifier.endsWith('/process-tree.ts')) return mock('spawnOwnedProcess');
      if (specifier === './pinned-cli.ts') return mock('openCodeCliFingerprint,snapshotOpenCodeCli', 'export const OPENCODE_ELF_SHA256="' + pin + '";');
    }
    return next(specifier, context);
  },
});
const { NativeHarness } = await import('./helpers.ts');
const { TeamRouter } = await import('../src/adapter/dsh/runtime.ts');
const { createNativeLogin } = await import('../src/adapter/engines/opencode/native-login.ts');
const { workbenchRoute, localAgentResumeRoute, localAgentQueueRoute } = await import('../src/adapter/dsh/local-agent-run-routes.ts');
const { hostPackageSources, VERIFIED_DSH } = await import('../src/adapter/dsh/reviewed-coverage.ts');
hooks.deregister();
Reflect.deleteProperty(globalThis, key);

async function fixture(t: TestContext, capability?: 'skill' | 'edit') {
  peer = reset();
  const h = await NativeHarness.create({}, { mountRouter: false });
  const approvals: string[] = [];
  const hooks = { decide: () => 'allowed-once' };
  if (capability) {
    const source = hostPackageSources(h.ctx).find(req => {
      try { return req('@deepseek-ai/dsh-' + (capability === 'edit' ? 'sandbox-policy' : 'tool-skill') + '/package.json').version === VERIFIED_DSH; } catch { return false; }
    });
    assert.ok(source, 'Provide the offline RC.2 DSH_INSTALL_DIR for approval tests');
    if (capability === 'skill') {
      const url = import.meta.resolve('@deepseek-ai/dsh-scope');
      const link = registerHooks({ resolve(specifier, context, next) {
        return specifier === '@deepseek-ai/dsh-scope' ? { url, shortCircuit: true } : next(specifier, context);
      } });
      t.after(() => link.deregister());
      h.fibers.push(await h.ctx.plugin(source('@deepseek-ai/dsh-skill').default));
      h.fibers.push(await h.ctx.plugin(source('@deepseek-ai/dsh-tool-skill'), { excludedSkills: [] }));
    } else {
      h.fibers.push(await h.ctx.plugin(source('@deepseek-ai/dsh-sandbox-policy').default, { mode: 'workspace-write' }));
    }
    h.fibers.push(await h.ctx.plugin(source('@deepseek-ai/dsh-user-approval').default, { policy: 'ask' }));
    h.ctx.on('approval/request', async req => {
      approvals.push(JSON.stringify([req.reason, req.displayReason]));
      return hooks.decide() as 'allowed-once';
    });
  }
  const data = await mkdtemp(join(tmpdir(), 'fake-data-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  await mkdir(join(data, 'opencode'), { recursive: true, mode: 0o700 });
  const prior = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = data;
  t.after(() => { if (prior === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = prior; });
  await mkdir(join(h.directory,'src'));
  await writeFile(join(h.directory,'src/sample.ts'), marker);
  await writeFile(join(h.directory,'.env'), 'private');
  await symlink('../.env', join(h.directory,'src/link.ts'));
  const routes = new Map<string, { path: string; auth: string; fetch(r: Request): Promise<Response> }>();
  const listener = { protocol: 'http:', host: '127.0.0.1', port: 3080 };
  h.ctx.provide('webServer', listener);
  h.ctx.provide('credentials', {
    async readRecord(key: string) {
      assert.equal(key, 'octopus/opencode-zen');
      if (peer.failure === 'index') throw new Error('private-index-error');
      return undefined;
    },
    async modifyRecord() { assert.fail('no binding write'); },
    async deleteRecord() { assert.fail('no binding deletion'); },
  });
  h.ctx.provide('connection', { fetch: { register(route: any) { routes.set(route.path, route); return () => routes.delete(route.path); } } });
  const config = createDefaultRoutingConfig();
  const local = config.localAgents = createDefaultLocalAgentsConfig();
  if (capability === 'edit') local.writePolicy = 'worktree';
  if (capability === 'skill') local.hostCapabilities = { enabled: true, skills: false, allowedTools: [], allowWhitelistInReadOnly: false, mnemonReadOnly: false, readOnlyHelpers: false };
  local.agents.opencode = { enabled: true, command: process.execPath };
  local.agents.codex.enabled = local.agents.agy.enabled = false;
  local.agents.codex.command = join(h.directory, 'missing-codex');
  local.agents.agy.command = join(h.directory, 'missing-agy');
  const routing = createVolatile({ ...config, smart: { mode: 'best-effort' } });
  const router = new TeamRouter(h.ctx, { routing, stateDir: join(h.directory, 'state') } as never);
  await router.start();
  t.after(async () => { router.stop(); await h.close(); });
  const owner = await h.lead();
  if (capability === 'skill') {
    owner.ctx.get('skills').register({ name: 'offline-style', source: 'runtime', description: 'Style', content: skillText });
  }
  const project = join(h.directory, 'project');
  if (capability === 'edit') {
    await mkdir(join(h.directory, 'state'), { mode: 0o700, recursive: true });
    await mkdir(join(project, 'src'), { recursive: true });
    await writeFile(join(project, 'src/sample.ts'), marker + '\n');
    await writeFile(join(project, 'src/other.ts'), 'UNAPPROVED');
    await writeFile(join(project, 'opencode.json'), 'PRIVATE-CONFIG');
    const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: project, stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '/usr/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_ALLOW_PROTOCOL: '' } });
    git('init', '--template=', '-b', 'main');
    git('add', 'src');
    git('-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', 'commit', '-m', 'baseline');
    owner.session.append('workspace-root/change', { cwd: project });
  }
  if (capability) owner.session.append('turn/start', { turn: 1 });
  assert.equal(routes.get(path)?.auth, 'required');
  const post = async (action: object, status = 200, extra = {}) => {
    const response = await routes.get(path)!.fetch(new Request('http://dsh.internal' + path, { method: 'POST',
      headers: { origin, host: '127.0.0.1:3080', 'content-type': 'application/json', ...extra }, body: JSON.stringify(action) }));
    const body = await response.text();
    assert.equal(response.status, status, body);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(body, /private|studio-auth|credential|fake-data/);
    return JSON.parse(body);
  };
  const update = (rule?: object) => updateVolatile(routing, createVolatile({ ...config, smart: { mode: 'best-effort' },
    ...(rule && { scenarioRoutes: { 'code-review': rule } }) }));
  const task = { category: 'code-review', description: 'Offline review', prompt: 'Inspect src/sample.ts' };
  const delegate = (options: object) => h.tool<any>(owner, 'local_agent_delegate', { ...task, run_in_background: false, ...options });
  let serial = 0;
  async function dispatch(options: object) {
    const batch = await h.ctx.tools.execute({ agent: owner, toolStep: ToolStep.capture(h.ctx.tools, owner),
      signal: h.signals.signal, calls: [{ type: 'tool-call', id: ToolCallId('approval-' + ++serial), name: 'local_agent_delegate',
        arguments: JSON.stringify({ ...task, run_in_background: false, ...options }) }] });
    const result = batch.results[0]!.result;
    assert.doesNotMatch(JSON.stringify(result), /SKILL-WITNESS|UNAPPROVED|PRIVATE-CONFIG/);
    if (result.isError) throw new Error(result.error.message);
    return result.value as any;
  }
  async function smart(options: object) {
    const result = await h.ctx.tools.execute({ agent: owner, toolStep: ToolStep.capture(h.ctx.tools, owner),
      signal: h.signals.signal, calls: [{ type: 'tool-call', id: ToolCallId('smart-' + ++serial), name: 'local_agent_delegate',
        arguments: JSON.stringify({ ...task, workload: 'general', depth: 'routine', ...options }) }] });
    const out = result.results[0]!.result;
    assert.equal(out.isError, false, JSON.stringify(out));
    const runId = (out.value as any).runId;
    const tracker = router.localAgents.tracker;
    await t.waitFor(() => assert.equal(tracker.turnResult(runId, 1)?.status, 'completed'));
    assert.equal(tracker.get(runId)?.cliModel, model);
  }
  return { router, local, config, update, listener, post, delegate, smart, directory: h.directory, dispatch,
    approvals, hooks, project, owner, h, agents: h.ctx.agents,
    settingsChanged: () => h.ctx.emit('loader/volatile-update', [['routing']]),
    setEnabled(enabled: boolean) {
      local.agents.opencode!.enabled = enabled;
      update();
      h.ctx.emit('loader/volatile-update', [['routing']]);
    } };
}

for (const page of [lan, https]) test('workbench preview and start discover on cold start and require a same-origin owner at ' + page.origin, async t => {
  const f = await fixture(t);
  const request = async (path: string, extra = {}, fields = {}) => {
    const route = workbenchRoute(path === LOCAL_AGENT_START_PATH ? 'start' : 'preview', f.router.localAgents.routeActions());
    assert.equal(route.auth, 'required');
    const response = await route.fetch(new Request('http://dsh.internal/' + path, { method: 'POST',
      headers: { ...page, 'content-type': 'application/json', ...extra },
      body: JSON.stringify({ ...target, category: 'code-review', ...fields, ...(path === LOCAL_AGENT_START_PATH && { prompt: 'Inspect src/sample.ts' }) }),
    }));
    assert.notEqual(response.status, 400);
    return await response.json();
  };
  assert.equal((await request(LOCAL_AGENT_PREVIEW_PATH)).ok, true);
  for (const path of [LOCAL_AGENT_PREVIEW_PATH, LOCAL_AGENT_START_PATH]) {
    assert.equal((await request(path, { 'sec-fetch-site': 'cross-site' })).ok, false);
    assert.equal((await request(path, { origin: 'http://other.test:3080' })).ok, false);
    assert.equal((await request(path, forged)).ok, false);
    assert.equal((await request(path, { 'content-type': 'text/plain' })).ok, false);
    assert.equal((await request(path, {}, { requireFreeOpenCode: true })).ok, false);
  }
  const roots = t.mock.method(f.agents, 'list', () => []);
  try { assert.equal((await request(LOCAL_AGENT_PREVIEW_PATH)).ok, false); }
  finally { roots.mock.restore(); }
  assert.equal(peer.starts, 0);
  const preview = await request(LOCAL_AGENT_PREVIEW_PATH);
  assert.equal(preview.selection?.nativeLogin, 'explicit', JSON.stringify(preview));
  assert.equal(peer.starts, 0);
  const started = await request(LOCAL_AGENT_START_PATH);
  assert.equal(started.ok, true, JSON.stringify(started));
  await t.waitFor(() => assert.equal(f.router.localAgents.tracker.turnResult(started.runId, 1)?.status, 'completed'));
  f.setEnabled(false);
  assert.equal((await request(LOCAL_AGENT_START_PATH)).ok, false);
  assert.equal(peer.prompts, 1);
});

test('native login ignores the retired binding index and invalidates a disabled preview', async t => {
  const f = await fixture(t);
  peer.failure = 'index';
  assert.deepEqual((await f.post(status)).models, [model]);
  const preview = await f.router.localAgents.previewRoute({ ...target, category: 'code-review' }, undefined, f.owner);
  assert.ok(preview.ok && preview.loginCurrent?.());
  await f.post(refresh);
  assert.equal(preview.loginCurrent?.(), true);
  f.setEnabled(false);
  f.setEnabled(true);
  assert.deepEqual((await f.post(status)).models, [model]);
  assert.equal(preview.loginCurrent?.(), false);
  assert.equal(peer.prompts, 0);
});

test('retired OpenCode routes and free-only requests never spend a signed-in fallback', async t => {
  const f = await fixture(t);
  const old = { channel: 'local', agent: 'opencode', model: 'opencode/big-pickle' };
  f.update({primary: old, fallback: primary});
  await assert.rejects(f.delegate({}), /opencode_retired/);
  await assert.rejects(f.delegate({agent:'opencode', model:old.model}));
  await assert.rejects(f.delegate({...target, constraints:{requireFreeOpenCode:true}}), /opencode_retired/);
  f.update({primary:{...primary,accountId:'oc-'+'1'.repeat(32)},fallback:primary});
  await assert.rejects(f.delegate({}));
  assert.equal(peer.prompts, 0);
});

test('an expired probe cannot discard an answer already submitted while enabled', async t => {
  const f = await fixture(t);
  const now = Date.now;
  peer.afterSubmit = () => { t.mock.method(Date, 'now', () => now() + 6 * 60_000); };
  assert.equal((await f.delegate(target)).response, marker);
  assert.equal((await f.post({ action: 'status' })).enabled, true);
  assert.equal(peer.prompts, 1);
});

test('native login joins saved connections by explicit foreign key and preserves nested model IDs', () => {
  const connection = { type: 'credential', method: 'oauth', label: 'private-account' };
  const integration = { id: 'studio-auth', connections: [connection] };
  const p = { id: provider, integrationID: integration.id };
  const m = { id: model.slice(provider.length + 1), modelID: 'upstream', providerID: provider, type: 'chat',
    status: 'active', enabled: true, capabilities: { tools: true, input: ['text'], output: ['text'] } };
  assert.deepEqual([...loginCatalog([integration], [p], [m])], [[model, integration.id]]);
  const expired = {...connection, status:{status:'needs_auth',message:'private failure',url:'https://private.invalid'}};
  for (const connections of [[expired],[connection,expired]]) {
    const input = [{...integration,connections}];
    assert.equal(loginCatalog(input,[p],[m]).size,0);
    const snapshot = projectProviders(input,[p],[m]);
    assert.equal(snapshot.sources[0]?.needsAuth,1);
    assert.equal(snapshot.sources[0]?.oauth,connections.length-1);
    assert.doesNotMatch(JSON.stringify(snapshot), /private/);
  }
  assert.equal(loginCatalog([integration],[{...p,activation:'disabled'}],[m]).size,0);
  assert.throws(() => projectProviders([integration], [p], [m, m]));
  for (const connections of [[], [{ type: 'env' }], [connection, { type: 'env' }], [{ type: 'credential', method: 'unknown' }]])
    assert.equal(loginCatalog([{ ...integration, connections }], [p], [m]).size, 0);
  for (const patch of [{ enabled: false }, { capabilities: {} }, { id: 'sk-synthetic' }, { providerID: 'other' }])
    assert.equal(loginCatalog([integration], [p], [{ ...m, ...patch }]).size, 0);
  assert.equal(loginCatalog([integration], [{ id: provider }], [m]).size, 0);
  assert.deepEqual(parseRoutingConfig({ version: 3, scenarioRoutes: { engineering: { primary } } }).scenarioRoutes?.engineering?.primary, primary);
});

test('native login accepts same-origin LAN and proxied HTTPS without trusting forwarded headers', async t => {
  const f = await fixture(t);
  f.listener.host = '0.0.0.0';
  for (const bad of [forged, { origin: '' }, { host: '' }, { origin: 'null' }, { 'sec-fetch-site': 'same-site' },
    { origin: 'http://user:pass@' + lan.host }, { origin: lan.origin + '/' }, { origin: 'ftp://' + lan.host }])
    await f.post(status, 403, { ...lan, ...bad });
  await f.post(status, 400, { ...lan, 'content-type': 'text/plain' });
  assert.equal(peer.reads, 0);
  for (const page of [lan, https]) {
    const grant = await f.post(status, 200, page);
    assert.deepEqual(grant, { enabled: true, providers: [provider], models: [model] });
    await f.post(refresh, 403, { ...page, ...forged });
    assert.deepEqual(await f.post({ action: 'status' }, 200, page), grant);
    assert.deepEqual(await f.post({ action: 'refresh' }, 200, page), grant);
    await f.post({ action: 'revoke' }, 400, page);
  }
  assert.equal(peer.prompts, 0);
});

test('cold owner discovery coalesces, excludes shared snapshots and needs no provider action', async t => {
  const f = await fixture(t);
  const discovery = f.router.localAgents.discovery;
  await f.post({ action: 'enable', providers: [provider] }, 400);
  await f.post({ action: 'revoke' }, 400);
  await discovery.probeAll(f.local);
  await assert.rejects(f.delegate({}));
  assert.equal(peer.reads, 0);
  const results = await Promise.all([f.post(status), f.post(status), f.post(refresh)]);
  assert.ok(results.every(r => r.enabled && r.models[0] === model));
  assert.equal(peer.reads, 1);
  const [oc] = await discovery.probeAll(f.local, { boundAgent: 'opencode', includeNativeLogin: true });
  assert.equal(oc?.models[0]?.openCode?.origin, 'native');
  assert.doesNotMatch(JSON.stringify(discovery.snapshot(f.local)), /studio-new/);
  assert.equal((await f.delegate(target)).response, marker);
  assert.equal(peer.probes, 1);
  assert.equal(peer.reads, 3, 'submission and final commit each require a fresh login');
});

test('the root /octo preview command discovers cold automatic models without starting a turn', async t => {
  const f = await fixture(t);
  const { default: Commands } = await import('@deepseek-ai/dsh-commands');
  f.h.fibers.push(await f.h.ctx.plugin(Commands));
  f.local.agents.opencode!.autoParticipate = true;
  f.update();
  const run = (command: string) => f.h.ctx.commands.execute(f.owner, '/octo ' + command, [], f.h.signals.signal);
  const preview = await run('preview code-review');
  assert.ok(preview?.result.text?.includes(model), JSON.stringify(preview));
  assert.match((await run('status'))!.result.text!, /signed-in models.*charges/);
  assert.equal(peer.probes, 1);
  assert.equal(peer.reads, 1);
  assert.equal(peer.starts, 0);
});

test('catalog expiry and new exact targets refresh only native discovery, with no stale recovery on failure', async t => {
  const f = await fixture(t);
  const preview = (id: string) => f.router.localAgents.previewRoute({ agent: 'opencode', model: id,
    category: 'code-review' }, undefined, f.owner);
  assert.ok((await preview(model)).ok);
  const next = 'new/target';
  peer.models.set(next, 'second-auth');
  assert.ok((await preview(next)).ok);
  assert.equal(peer.reads, 2);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 30_000);
  peer.failure = 'service';
  assert.equal((await preview(next)).ok, false);
  peer.failure = '';
  peer.models.delete(next);
  assert.equal((await preview(next)).ok, false);
  assert.ok((await preview(model)).ok);
  assert.deepEqual([peer.reads, peer.probes, peer.prompts], [4, 1, 0]);
});

test('a saved scenario discovers its signed-in model on the first local dispatch', async t => {
  const f = await fixture(t);
  f.update({ primary });
  await f.smart({});
  assert.equal(peer.prompts, 1);
  assert.equal(peer.probes, 1);
  assert.equal(peer.reads, 3);
});

test('registered delegate reads only the projection in a new session, saved primary and local fallback use the same model', async t => {
  const f = await fixture(t);
  const first = await f.delegate({ ...target, constraints: { requiresStrictReadOnly: true } });
  assert.equal(first.response, marker, JSON.stringify(first));
  assert.equal(first.threadId, undefined);
  assert.equal(first.readOnly, true);
  assert.equal(first.usage.totalTokens, 20);
  assert.equal(first.evidence.openCodeGrant.nativeLogin, true);
  assert.equal(existsSync(peer.projected), false);
  await assert.rejects(f.delegate({ resume_run_id: first.runId }));
  await f.smart(target);
  f.update({ primary });
  assert.equal((await f.delegate({})).response, marker);
  await f.smart({});
  f.update({ primary: { ...primary, model: provider + '/absent' }, fallback: primary });
  assert.equal((await f.delegate({})).response, marker);
  await f.smart({});
  assert.equal(peer.prompts, 6);
  assert.equal(peer.reads, 15, 'cold discovery, two missing-primary checks and two live reads per turn');
  assert.equal(peer.probes, 1, 'native routes reuse the isolated CLI handshake');
});

test('read-only shell requires a fresh probe, exact login and explicit request on every turn', async t => {
  const f = await fixture(t);
  peer.isolated = peer.editable = peer.resumable = true;
  await writeFile(join(f.directory,'src/credentials.ts'), 'sensitive');
  await writeFile(join(f.directory,'src/config.ts'), `const password = 'PRIVATE-CONFIG';`);
  const constraints = { writeMode: 'read-only' as const, requiresShell: true };
  const preview = () => f.router.localAgents.previewRoute({...target, category:'code-review', ...constraints}, t.signal, f.owner);
  const plan = await preview();
  assert.ok(plan.ok && plan.selection.workspaceOperations?.includes('requiresShell'), JSON.stringify(plan));
  const queryPlan = await f.router.localAgents.previewRoute({...target, category:'code-review', requiresWorkspaceSearch:true}, t.signal, f.owner);
  assert.ok(queryPlan.ok && !queryPlan.selection.workspaceOperations?.includes('requiresShell'));
  assert.equal(peer.starts, 0);
  const first = await f.delegate({...target, constraints});
  assert.equal(first.response, 'Projection verified');
  assert.equal(first.readOnly, true);
  assert.deepEqual(peer.commands, ['cat src/sample.ts']);
  assert.ok(first.threadId);
  const resume = {resume_run_id:first.runId};
  const query = await f.delegate({...resume, constraints:{requiresWorkspaceSearch:true}});
  assert.equal(query.response,'Projection verified');
  assert.equal((await f.delegate(resume)).response,marker);
  assert.equal(peer.commands.length,1);
  assert.equal((await f.delegate({...resume, constraints})).threadId, first.threadId);
  assert.equal(peer.commands.length,2);
  peer.isolated = false;
  await assert.rejects(f.delegate({...resume, constraints}), /requiresShell/);
  assert.equal((await preview()).ok, false);
  await assert.rejects(f.delegate({...target, constraints}), /requiresShell/);
  assert.equal(peer.starts,4);
  assert.ok(peer.shellProbes >= 5);
});

test('shell MCP rejects unarmed calls, malformed commands and query-only escalation', async t => {
  peer = reset();
  peer.isolated = true;
  const {openProjectionWorkspace} = await import('../src/adapter/engines/opencode/login-workspace.ts');
  const {contextProjection} = await import('../src/adapter/dsh/opencode-projection.ts');
  for (const granted of [true,false]) {
    let invoked = false;
    const bridge = await openProjectionWorkspace(contextProjection(), t.signal, () => {},
      granted ? async () => { invoked = true; return ''; } : undefined);
    try {
      const rpc = (method:string,params = {}) => workspaceFetch(bridge.descriptor.url, {
        method:'POST', headers:{authorization:bridge.descriptor.headers[0]!.value},
        body:JSON.stringify({jsonrpc:'2.0', id:1, method, params}),
      });
      const call = {name:'workspace_shell',arguments:{command:'PRIVATE-CONFIG'}};
      await rpc('initialize');
      await rpc('tools/list');
      assert.equal((await rpc('tools/call',call)).status,403);
      bridge.arm();
      const result = await rpc('tools/call',granted ? {...call,arguments:{...call.arguments,cwd:'/'}} : call);
      assert.equal(result.status,granted ? 200 : 403);
      assert.doesNotMatch(await result.text(), /PRIVATE-CONFIG/);
      assert.equal(invoked,false);
      assert.throws(() => bridge.finish(), {code:granted ? 'opencode_workspace_request' : 'opencode_denied'});
    } finally { await bridge.close(); }
  }
  peer = reset();
});

test('owner root changed after arm prevents the first MCP operation without disclosing paths', async t => {
  const f = await fixture(t);
  peer.isolated = peer.editable = true;
  peer.afterSubmit = () => f.owner.session.append('workspace-root/change', {cwd:join(f.directory, 'src')});
  await assert.rejects(f.delegate({...target, constraints:{requiresShell:true}}), (e: Error) => {
    const failed = JSON.parse(e.message);
    assert.equal(failed.receipt.code,'opencode_workspace');
    assert.match(failed.error, /before_tool\/workspace/);
    assert.ok(!e.message.includes(f.directory));
    assert.doesNotMatch(e.message,/PRIVATE-CONFIG|SOURCE_WITNESS/);
    return true;
  });
  assert.deepEqual(peer.commands, []);
});

test('unrelated changes survive a tool call, a changed login blocks its output and binding', async t => {
  const f = await fixture(t);
  peer.isolated = peer.editable = peer.resumable = true;
  const options = {...target, constraints:{requiresShell:true}};
  peer.duringCommand = async () => {
    f.local.codexTitlePrefix = 'different';
    f.update();
    peer.models.set('other/chat', 'other-auth');
  };
  assert.equal((await f.delegate(options)).response, 'Projection verified');
  peer.duringCommand = async () => {
    peer.models.set(model, 'other-auth');
  };
  await assert.rejects(f.delegate(options), (e: Error) => {
    const failed = JSON.parse(e.message);
    assert.equal(failed.receipt.code,'opencode_auth');
    assert.match(failed.error, /after_tool\/login/);
    assert.doesNotMatch(e.message,/other-auth|PRIVATE-CONFIG|SOURCE_WITNESS/);
    return true;
  });
});

for (const phase of ['before_tool','commit']) test('live login revocation without a status refresh at ' + phase, async t => {
  const f = await fixture(t);
  peer.isolated = peer.editable = peer.resumable = true;
  const revoke = () => { peer.models.delete(model); };
  if (phase === 'before_tool') peer.afterSubmit = revoke;
  else peer.onCleanup = revoke;
  await assert.rejects(f.delegate({...target, constraints:{requiresShell:true}}), (e: Error) => {
    const failed = JSON.parse(e.message);
    assert.equal(failed.receipt.code,'opencode_auth');
    assert.ok(failed.error.includes(phase + '/login'));
    assert.doesNotMatch(e.message,/studio-auth|PRIVATE-CONFIG|SOURCE_WITNESS/);
    return true;
  });
  assert.equal(peer.commands.length,phase === 'before_tool' ? 0 : 1);
  assert.ok(!existsSync(join(f.directory,'state','opencode-threads.json')));
});

for (const slot of ['primary','fallback']) test('removing the saved ' + slot + ' during ACP selection stops submission', async t => {
  const f = await fixture(t);
  const missing = {...primary,model:provider + '/missing'};
  f.update(slot === 'primary' ? {primary} : {primary:missing,fallback:primary});
  const plan = await f.router.localAgents.previewRoute({category:'code-review'}, t.signal, f.owner);
  assert.ok(plan.ok && plan.loginCurrent?.());
  peer.onSelect = async () => f.update(slot === 'primary' ? undefined : {primary});
  await assert.rejects(f.delegate({}), /opencode_workspace_guard/);
  assert.equal(plan.loginCurrent?.(),false);
  assert.equal(peer.starts,1);
  assert.equal(peer.prompts,0);
});

for (const change of ['model','enabled','command']) test('scenario fallback depends on primary ' + change + ' during probing', async t => {
  const f = await fixture(t);
  const codex = f.router.localAgents.adapterRegistry.get('codex');
  const ready = {channel:'local',agent:'codex',model:'ready'};
  f.local.agents.codex = {enabled:change !== 'enabled', command:change === 'command' ? 'old-cli' : process.execPath};
  t.mock.method(codex,'probe',async (entry: Parameters<typeof codex.probe>[0]) => ({
    id:'codex',label:'Codex',enabled:true,available:true,command:entry.command ?? process.execPath,probedAt:Date.now(),
    models:[{id:entry.command === process.execPath ? 'ready' : 'old',label:'Codex',efforts:[]}],
  }));
  const execute = t.mock.method(codex,'executeTurn',async () => assert.fail('unexpected redispatch'));
  f.update({primary:change === 'model' ? {...ready,model:'missing'} : ready, fallback:primary});
  peer.onProbe = async () => {
    peer.onProbe = undefined;
    f.local.agents.codex = {enabled:true, command:process.execPath};
    f.update({primary:ready,fallback:primary});
  };
  await assert.rejects(f.delegate({}), /policy changed during preflight/);
  const fresh = await f.router.localAgents.previewRoute({category:'code-review'}, t.signal, f.owner);
  assert.ok(fresh.ok && fresh.selection.agent === 'codex' && fresh.selection.model === 'ready');
  assert.equal(execute.mock.callCount(),0);
  assert.equal(peer.starts,0);
  assert.equal(peer.prompts,0);
});

test('scenario fallback ignores unrelated Codex settings but loses authorization if the primary changes', async t => {
  const f = await fixture(t);
  f.local.agents.codex = {enabled:true,command:process.execPath};
  t.mock.method(f.router.localAgents.adapterRegistry.get('codex'),'probe',async () => ({
    id:'codex',label:'Codex',enabled:true,available:true,command:process.execPath,probedAt:Date.now(),
    models:[{id:'other',label:'Other',efforts:[]}],
  }));
  const rule = {primary:{channel:'local',agent:'codex',model:'missing'},fallback:primary};
  f.update(rule);
  const plan = await f.router.localAgents.previewRoute({category:'code-review'},t.signal,f.owner);
  assert.ok(plan.ok && plan.selection.selectionMode === 'scenario-fallback' && plan.loginCurrent?.());
  peer.onSelect = async () => {
    f.local.codexTitlePrefix = 'updated';
    f.local.agents.codex.fastMode = true;
    f.local.agents.codex.autoParticipate = false;
    f.update(rule);
  };
  assert.equal((await f.delegate({})).response,marker);
  assert.ok(plan.loginCurrent?.());
  peer.onSelect = async () => f.update({...rule,primary:{...rule.primary,model:'replacement'}});
  await assert.rejects(f.delegate({}),/opencode_workspace_guard/);
  assert.equal(plan.loginCurrent?.(),false);
  assert.equal(peer.prompts,1);
});

test('named and resumed logins remain independent of a changed scenario primary', async t => {
  const f = await fixture(t);
  peer.resumable = true;
  const route = (id:string) => f.update({primary:{channel:'local',agent:'codex',model:id},fallback:primary});
  route('initial');
  peer.onSelect = async () => route('second');
  const first = await f.delegate(target);
  assert.ok(first.threadId);
  peer.onSelect = async () => route('third');
  const next = await f.delegate({resume_run_id:first.runId});
  assert.equal(next.threadId,first.threadId);
  assert.equal(peer.prompts,2);
});

test('saved target survives unrelated history and Codex changes, but not a mode switch', async t => {
  const f = await fixture(t);
  f.update({primary});
  peer.onSelect = async () => {
    f.config.historyLimit++;
    f.local.agents.codex.command = join(f.directory,'different');
    f.update({primary});
  };
  assert.equal((await f.delegate({})).response,marker);
  peer.onSelect = async () => {
    t.mock.method((f.router.localAgents as any).access,'mode',() => 'coordinator');
  };
  await assert.rejects(f.delegate({}), /opencode_workspace_guard/);
  assert.equal(peer.prompts,1);
});

for (const kind of ['preview','resume','revoked','failed']) test('interleaved forced native probe during ACP selection: ' + kind,
  {timeout:10000}, async t => {
    const f = await fixture(t);
    peer.resumable = true;
    const original = await f.delegate(target);
    const selected = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const probing = Promise.withResolvers<void>(), settle = Promise.withResolvers<void>();
    peer.onSelect = async () => { peer.onSelect = undefined; selected.resolve(); await release.promise; };
    const running = f.delegate(target);
    await selected.promise;
    peer.onProbe = async () => {
      probing.resolve();
      await settle.promise;
      if (kind === 'failed') throw new Error('PRIVATE-CONFIG');
    };
    const other = kind === 'resume' ? f.delegate({resume_run_id:original.runId})
      : f.router.localAgents.previewRoute({...target,category:'code-review',refresh:true},t.signal,f.owner);
    await probing.promise;
    if (kind === 'revoked') peer.models.delete(model);
    try {
      if (kind === 'failed') {
        settle.resolve();
        assert.equal((await other).ok,false);
      }
      release.resolve();
      if (kind === 'failed' || kind === 'revoked') {
        await assert.rejects(running, kind === 'failed' ? /opencode_model/ : /opencode_auth/);
        assert.equal(peer.prompts,1);
      } else assert.equal((await running).response,marker);
    } finally { release.resolve(); settle.resolve(); }
    const result = await other;
    if (kind === 'resume') assert.equal(result.threadId,original.threadId);
    else assert.equal(result.ok,kind === 'preview');
  });

test('shell isolation failure selects the compatible fallback for preview and actual submission', async t => {
  const f = await fixture(t);
  peer.editable = true;
  const {probeReadOnlyShell} = await import('../src/adapter/engines/opencode/read-only-shell.ts');
  if (!await probeReadOnlyShell(t.signal)) {
    peer.realProbe = probeReadOnlyShell;
    t.diagnostic('Using the actual failed isolation probe for routing.');
  } else t.diagnostic('Isolation is available. Simulating a failed probe for the fallback case.');
  f.local.agents.codex = {enabled:true,command:process.execPath};
  const codex = f.router.localAgents.adapterRegistry.get('codex');
  t.mock.method(codex,'probe',async () => ({id:'codex',label:'Codex',enabled:true,available:true,
    command:process.execPath,probedAt:Date.now(),models:[{id:'test',label:'test',efforts:[]}]}));
  t.mock.method(codex,'executeTurn',async (req: LocalAgentExecutionRequest) => {
    assert.equal(req.allowWrite,false);
    return {response:'fallback',durationMs:1,threadId:'test-codex'};
  });
  f.update({primary,fallback:{channel:'local',agent:'codex',model:'test'}});
  const constraints = {writeMode:'read-only' as const,requiresShell:true};
  const plan = await f.router.localAgents.previewRoute({category:'code-review', ...constraints},t.signal,f.owner);
  assert.ok(plan.ok && plan.selection.agent === 'codex', JSON.stringify(plan));
  assert.equal((await f.delegate({constraints})).response,'fallback');
  assert.ok(peer.shellProbes >= 2);
  assert.equal(peer.starts,0);
});

test('owner workspace change during cleanup prevents the deferred binding commit', async t => {
  const f = await fixture(t);
  peer.resumable = true;
  peer.onCleanup = () => f.owner.session.append('workspace-root/change', {cwd:join(f.directory,'src')});
  await assert.rejects(f.delegate(target), (e: Error) => {
    const failed = JSON.parse(e.message);
    assert.equal(failed.receipt.code,'opencode_workspace');
    assert.match(failed.error,/commit\/workspace/);
    assert.ok(!existsSync(join(f.directory,'state','opencode-threads.json')));
    return true;
  });
});

test('projected listing and search are opt-in, read-only, resumable and isolated from shared context', async t => {
  const f = await fixture(t);
  peer.editable = peer.resumable = true;
  f.update({ primary });
  await writeFile(join(f.directory,'src/credentials.ts'),marker);
  await writeFile(join(f.directory,'src/config.ts'),`const password = 'PRIVATE-CONFIG';`);
  const constraints = { writeMode:'read-only', requiresDirectoryListing:true, requiresWorkspaceSearch:true };
  const preview = await f.router.localAgents.previewRoute({category:'code-review', ...constraints}, t.signal, f.owner);
  assert.ok(preview.ok, JSON.stringify(preview));
  assert.deepEqual(preview.selection.workspaceOperations, ['requiresDirectoryListing','requiresWorkspaceSearch']);
  await assert.rejects(f.delegate({ ...target, constraints:{...constraints,requiresShell:true} }), /requiresShell/);
  assert.equal(peer.starts,0);
  const first = await f.delegate({ constraints });
  assert.equal(first.response, 'Projection verified',JSON.stringify(first));
  assert.equal(first.readOnly, true);
  assert.equal(first.evidence.openCodeGrant.contextTools, undefined);
  assert.equal(first.threadId,'session-1');
  const second = await f.delegate({resume_run_id:first.runId, constraints:{requiresWorkspaceSearch:true}});
  assert.equal(second.response,'Projection verified');
  assert.equal(second.threadId,first.threadId);
  const plain = await f.delegate({resume_run_id:first.runId});
  assert.equal(plain.response,marker);
  assert.equal(plain.threadId,first.threadId);
  assert.equal(peer.loads,2);
});

test('read-only workspace operations are rejected before submission without native HTTP MCP', async t => {
  const f = await fixture(t);
  for (const constraints of [{requiresWorkspaceSearch:true},{requiresDirectoryListing:true}])
    await assert.rejects(f.delegate({...target,constraints}),/no verified path/);
  assert.equal(peer.starts,0);
});

test('native workspace failures retain the host stage and never forward peer errors', async t => {
  const f = await fixture(t);
  peer.editable = true;
  for (const [failure, code] of [['workspace-failed','opencode_workspace_tool'],['workspace-input','opencode_workspace_request']]) {
    peer.failure = failure!;
    await assert.rejects(f.delegate({...target,constraints:{requiresWorkspaceSearch:true}}), (error: Error) => {
      const result = JSON.parse(error.message);
      assert.equal(result.status,'failed');
      assert.equal(result.receipt.code,code);
      assert.doesNotMatch(error.message, /PRIVATE-CONFIG|never execute/);
      return true;
    });
  }
});

test('read-only index validates the grant before and after each query, failing closed without leaking errors', async t => {
  const {openProjectionWorkspace} = await import('../src/adapter/engines/opencode/login-workspace.ts');
  const {contextProjection} = await import('../src/adapter/dsh/opencode-projection.ts');
  for (const phase of ['before','after','invalid','forbidden']) {
    const index = contextProjection();
    index.add('src/a.ts', Buffer.from('SOURCE_WITNESS'));
    let checks = 0;
    const bridge = await openProjectionWorkspace(index,t.signal,() => {
      checks++;
      if ((phase === 'before' && checks === 2) || (phase === 'after' && checks === 3)) throw Error('PRIVATE-CONFIG');
    });
    try {
      const rpc = async (method:string, params:object = {}) => fetch(bridge.descriptor.url, {
        method:'POST', headers:{authorization:bridge.descriptor.headers[0]!.value,'content-type':'application/json'},
        body:JSON.stringify({ jsonrpc:'2.0',id:1,method,params }),
      });
      await rpc('initialize');
      await rpc('tools/list');
      await bridge.waitUntilReady(t.signal);
      bridge.arm();
      const response = await rpc('tools/call', {name:phase === 'forbidden' ? 'workspace' : 'workspace_search',
        arguments:phase === 'invalid' ? {query:'SOURCE',path:'/native'} : {query:'SOURCE'}});
      const text = await response.text();
      assert.doesNotMatch(text,/PRIVATE-CONFIG|SOURCE_WITNESS|src\/a.ts/);
      if (phase === 'forbidden') assert.equal(response.status,403);
      else assert.equal(JSON.parse(text).error.code,phase === 'invalid' ? -32602 : -32603);
      if (phase === 'before' || phase === 'after') {
        assert.equal(bridge.failure?.guardStage, phase + '_tool');
        assert.equal(bridge.failure?.guardReason, 'policy');
        assert.doesNotMatch(bridge.failure!.message, /PRIVATE-CONFIG/);
      }
      assert.throws(() => bridge.finish(), {code: phase === 'forbidden' ? 'opencode_denied'
        : phase === 'invalid' ? 'opencode_workspace_request' : 'opencode_workspace_guard'});
    } finally { await bridge.close(); }
    assert.deepEqual(JSON.parse(index.query('workspace_list',{},()=>{})).items,[]);
  }
});

test('the single automatic switch covers multiple providers, survives local narrowing and cannot bypass free-only or capability constraints', async t => {
  const f = await fixture(t);
  peer.models.set('other/same', 'other-auth');
  f.local.agents.opencode!.autoParticipate = true;
  f.update();
  assert.deepEqual(f.router.localAgents.activeAgents('automatic'), ['opencode']);
  for (const constraints of [{ requireFreeOpenCode: true }, { requiresShell: true }, { requiresWorktree: true },
    { requiresResume: true }, { requiresMcpBridge: true }, { writeMode: 'worktree' }, { requiresImage: true }])
    await assert.rejects(f.delegate({ ...target, constraints }));
  for (const extra of [{ cwd: '..' }, { accountId: 'oc-' + '1'.repeat(32) }, { effort: 'high' }])
    await assert.rejects(f.delegate({ ...target, ...extra }));
  assert.equal(peer.starts, 0);
  assert.equal((await f.delegate({})).response, marker);
  await f.smart({});
  assert.deepEqual((await f.post(status)).providers, [provider, 'other']);
  assert.equal(f.router.localAgents.discovery.automaticReady(f.local, 'opencode'), true);
  f.local.agents.opencode!.autoParticipate = false;
  f.update();
  await assert.rejects(f.delegate({}));
  await assert.rejects(f.delegate({ ...target, constraints: { requireAutomaticNativeOpenCode: true } }));
  assert.equal(peer.prompts, 2);
});

test('native login accepts protected 0775 data only, rechecks before launch and keeps sandbox checks strict', async t => {
  const f = await fixture(t);
  const dir = join(process.env.XDG_DATA_HOME!, 'opencode');
  const { assertTrustedDirectory } = await import('../src/adapter/engines/opencode/sandbox.ts');
  await chmod(dir, 0o775);
  await assert.rejects(assertTrustedDirectory(dir, process.getuid!()), /Untrusted OpenCode directory/);
  assert.equal((await f.delegate(target)).response, marker);
  assert.equal((await stat(dir)).mode & 0o7777, 0o775);
  await chmod(dir, 0o777);
  await assert.rejects(f.delegate(target), error => {
    assert.match(String(error), /opencode_data_directory/);
    assert.doesNotMatch(String(error), /fake-data|EACCES|ENOENT/);
    return true;
  });
  await chmod(dir, 0o755);
  assert.equal((await f.delegate(target)).response, marker);
  peer.failure = 'swap-data';
  await assert.rejects(f.delegate(target), /opencode_session_mismatch/);
  await rename(dir, dir + '-new');
  await symlink(dir + '-new', dir);
  await assert.rejects(f.delegate(target), /opencode_data_directory/);
  assert.equal(peer.starts, 2);
  assert.equal(peer.prompts, 2);
});

test('a data directory failure during revalidation drops stale rows before submitting a prompt', async t => {
  const f = await fixture(t);
  await f.post(status);
  peer.failure = 'data-directory';
  await assert.rejects(f.delegate(target), /opencode_data_directory/);
  assert.equal(peer.prompts, 0);
  assert.deepEqual(await f.post(status, 409), { error: 'opencode_data_directory' });
  peer.failure = 'service';
  assert.deepEqual(await f.post(status, 409), { error: 'opencode_service', reason: 'catalog_not_ready' });
  peer.failure = 'unexpected';
  assert.deepEqual(await f.post(status, 409), { error: 'opencode_service', reason: 'protocol' });
});

test('HTTPS owner, strict read-only under a worktree policy and overlap with native storage', async t => {
  const f = await fixture(t);
  f.listener.host = '0.0.0.0';
  f.listener.protocol = 'https:';
  const headers = { origin: 'https://example.test:3080', host: 'example.test:3080' };
  await f.post(status, 403, { ...headers, host: 'other.test:3080' });
  await f.post(status, 200, headers);
  f.local.writePolicy = 'worktree';
  f.update();
  const strict = { ...target, category: 'deep', constraints: { requiresStrictReadOnly: true } };
  assert.equal((await f.delegate(strict)).response, marker);
  await f.smart(strict);
  await assert.rejects(f.delegate({ ...target, category: 'deep', worktree: true }));
  const data = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = join(f.directory, 'src');
  try { await assert.rejects(f.delegate(strict), /opencode_workspace/); }
  finally { process.env.XDG_DATA_HOME = data; }
  assert.equal(peer.prompts, 2);
});

test('ACP refuses unconfirmed mode/model, conflicting menu, external reads, shell and secret echoes', async t => {
  const f = await fixture(t);
  for (const failure of ['mode', 'missing', 'model', 'conflict', 'other-provider', 'permission', 'directories', 'replay', 'shell', 'escape', 'secret']) {
    peer.failure = failure;
    const result = await f.delegate(target).catch(e => String(e));
    assert.doesNotMatch(JSON.stringify(result), /SOURCE_WITNESS|private-history|sk-synthetic/);
    assert.match(JSON.stringify(result), /opencode_(model|denied|protocol|workspace)/, JSON.stringify(result));
  }
  assert.equal(peer.prompts, 3);
});

test('refresh follows all providers, drops missing models and retries after service errors', async t => {
  const f = await fixture(t);
  const preview = await f.router.localAgents.previewRoute({ ...target, category: 'code-review' }, undefined, f.owner);
  assert.ok(preview.ok && preview.loginCurrent?.());
  peer.models.set('other/foo', 'other');
  peer.models.set(provider + '/new', 'studio-auth');
  peer.models.delete(model);
  assert.deepEqual((await f.post(refresh)).models, ['other/foo', provider + '/new']);
  assert.equal(preview.loginCurrent?.(), false);
  await assert.rejects(f.delegate(target));
  peer.failure = 'service';
  await f.post(refresh, 409);
  await f.post(status, 409);
  peer.failure = '';
  peer.models.set(model, 'studio-auth');
  assert.equal((await f.delegate(target)).response, marker);
  assert.equal(peer.starts, 1);
});

test('legacy collisions and disabling during ACP revalidation cannot lend authority', async t => {
  const f = await fixture(t);
  await f.post(status);
  const login = f.router.localAgents.discovery.adapterRegistry.get('opencode').nativeLogin!;
  const legacy = { id: 'opencode', enabled: true, available: true, version: '2.5.1', label: 'OpenCode',
    probedAt: Date.now(), command: process.execPath, models: [{ id: model, label: model, efforts: [],
      openCode: { origin: 'local' as const, price: 'unknown' as const, anonymous: false } }] };
  assert.deepEqual(login.project(legacy), legacy);
  peer.duringRead = async () => f.setEnabled(false);
  await assert.rejects(f.delegate(target));
  assert.equal(peer.starts, 1);
  assert.equal((await f.post(status)).enabled, false);
  assert.equal(peer.prompts, 0);
});

test('logout and changed integration after preview refuse the exact target without same-name fallback', async t => {
  const f = await fixture(t);
  for (const replacement of [undefined, 'other-auth']) {
    peer.models.set(model, 'studio-auth');
    await f.post(refresh);
    peer.models.clear();
    peer.models.set('other/' + modelRef.id, 'other-auth');
    if (replacement) peer.models.set(model, replacement);
    await assert.rejects(f.delegate(target), /opencode_auth/);
    assert.equal(peer.prompts, 0);
  }
  peer.duringRead = async () => f.setEnabled(false);
  await f.post(refresh, 409);
  assert.equal((await f.post(status)).enabled, false);
  assert.equal(peer.starts, 2);
});

test('refresh during submission and after a completed turn retains the original thread', async t => {
  const f = await fixture(t);
  peer.resumable = true;
  let pending: Promise<unknown> | undefined;
  peer.afterSubmit = () => { pending = f.post(refresh); };
  const first = await f.delegate(target);
  await pending;
  peer.afterSubmit = undefined;
  peer.failure = 'service';
  await f.post(refresh, 409);
  peer.failure = '';
  await f.post(refresh);
  assert.deepEqual(await f.post({ action: 'canResume', runId: first.runId, turn: 1 }), { available: true });
  const next = await f.delegate({ resume_run_id: first.runId });
  assert.equal(next.threadId, first.threadId);
  assert.equal(peer.prompts, 2);
});

for (const page of [lan, https]) test('native sidebar continuation and queue require same-origin owner at ' + page.origin, async t => {
  const f = await fixture(t);
  peer.resumable = true;
  const { runId } = await f.delegate(target);
  const actions = f.router.localAgents.routeActions();
  const resume = localAgentResumeRoute(actions), queue = localAgentQueueRoute(actions);
  const send = (route: typeof resume | typeof queue, body: object, headers = {}) => route.fetch(
    new Request('http://dsh.internal' + route.path, { method: 'POST',
      headers: { ...page, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ runId, ...body }) }));
  const prompt = 'Inspect src/sample.ts';
  for (const [route, body] of [[resume, { prompt }], [queue, { action: 'enqueue', prompt }], [queue, { action: 'resume-queue' }]] as const) {
    assert.equal(route.auth, 'required');
    assert.equal((await send(route, body, { 'sec-fetch-site': 'cross-site' })).status, 403);
    assert.equal((await send(route, body, forged)).status, 403);
    assert.equal((await send(route, body, { 'content-type': 'text/plain' })).status, 403);
  }
  assert.equal(peer.prompts, 1);
  assert.equal((await send(resume, { prompt })).status, 200);
  await t.waitFor(() => assert.equal(f.router.localAgents.tracker.turnResult(runId, 2)?.status, 'completed'));
  assert.equal(peer.loads, 1);
  assert.deepEqual(await f.post({ action: 'canResume', runId, turn: 2 }, 200, page), { available: true });
  const first = f.router.localAgents.tracker.enqueuePrompt(runId, { prompt })!;
  f.router.localAgents.tracker.setQueuePaused(runId, true);
  const queued = await send(queue, { action: 'enqueue', prompt });
  assert.equal((await queued.json()).queued, 2);
  const removed = await send(queue, { action: 'remove', itemId: first.id });
  assert.equal((await removed.json()).queued, 1);
  const resumed = await send(queue, { action: 'resume-queue' });
  assert.equal((await resumed.json()).turn, 3);
  await t.waitFor(() => assert.equal(f.router.localAgents.tracker.turnResult(runId, 3)?.status, 'completed'));
  assert.equal(peer.loads, 2);
});

test('native continuation is load-only, uses the same random mode and filters historical reads and answers', async t => {
  const f = await fixture(t);
  peer.resumable = true;
  const first = await f.delegate({ ...target, constraints: { requiresResume: true } });
  assert.equal(first.threadId, 'session-1');
  await assert.rejects(f.delegate({ resume_run_id: first.runId, model: 'opencode/big-pickle' }));
  await assert.rejects(f.delegate({ resume_run_id: first.runId, accountId: 'oc-' + '1'.repeat(32) }));
  await assert.rejects(f.delegate({ resume_run_id: first.runId, constraints: { requireFreeOpenCode: true } }));
  const other = await f.h.lead('other');
  await assert.rejects(f.h.tool(other, 'local_agent_delegate', { category: 'code-review', description: 'foreign',
    prompt: 'Inspect src/sample.ts', resume_run_id: first.runId, run_in_background: false }));
  for (let index = 2; index <= 3; index++) {
    await writeFile(join(f.directory, 'src/sample.ts'), 'New answer ' + index);
    const follow = await f.delegate({ resume_run_id: first.runId, constraints: { requiresStrictReadOnly: true } });
    assert.equal(follow.threadId, first.threadId);
    assert.equal(follow.turn, index);
    assert.equal(follow.response, 'New answer ' + index);
    assert.equal(follow.evidence.resumedVia, 'load');
  }
  assert.equal(peer.loads, 2);
  assert.equal(peer.sessions.size, 1);
  const binding = { action: 'canResume', runId: first.runId, turn: 3 };
  assert.deepEqual(await f.post(binding), { available: true });
  assert.deepEqual(await f.post({ ...binding, turn: 2 }), { available: false });
  await f.post(binding, 403, { 'sec-fetch-site': 'cross-site' });
  f.setEnabled(false);
  f.setEnabled(true);
  assert.deepEqual(await f.post(binding), { available: false });
  await assert.rejects(f.delegate({ resume_run_id: first.runId }));
  assert.equal(peer.prompts, 3);
});

test('changed native history, foreign permissions or wrong ACP replay never cause a second prompt or replacement', async t => {
  const f = await fixture(t);
  peer.resumable = true;
  for (const failure of ['changed-record', 'extra-grant', 'inbox', 'instructions', 'foreign-mode', 'changed-replay', 'changed-tool',
    'foreign-thread', 'no-load', 'wrong-model', 'missing-thread']) {
    peer.failure = '';
    const first = await f.delegate(target);
    const prompts = peer.prompts;
    const count = peer.sessions.size;
    peer.failure = failure;
    if (failure === 'changed-record') peer.sessions.get(first.threadId)!.messages[1].text = 'unrelated';
    await assert.rejects(f.delegate({ resume_run_id: first.runId }), /opencode_/, failure);
    assert.equal(peer.prompts, prompts, failure);
    assert.equal(peer.sessions.size, count, failure);
  }
});

test('native resume refuses another run, a replaced directory and a history edit after loading', async t => {
  const f = await fixture(t);
  peer.resumable = true;
  const first = await f.delegate(target);
  const second = await f.delegate(target);
  const tracker = f.router.localAgents.tracker;
  tracker.updateMeta(first.runId, { threadId: second.threadId });
  await assert.rejects(f.delegate({ resume_run_id: first.runId }));
  const cwd = join(f.directory, 'nested');
  await mkdir(join(cwd, 'src'), { recursive: true });
  await writeFile(join(cwd, 'src/sample.ts'), marker);
  const third = await f.delegate({ ...target, cwd });
  await rename(cwd, cwd + '-old');
  await mkdir(cwd);
  await assert.rejects(f.delegate({ resume_run_id: third.runId }));
  assert.equal(peer.starts, 3);
  peer.duringRead = async () => { if (peer.loads) peer.sessions.get(second.threadId)!.messages[1].text = 'changed after load'; };
  await assert.rejects(f.delegate({ resume_run_id: second.runId }), /opencode_session_mismatch/);
  assert.equal(peer.loads, 1);
  assert.equal(peer.prompts, 3);
});

for (const route of ['primary', 'fallback', 'effort-only']) test('named login rechecks inherited effort from ' + route, async t => {
  const f = await fixture(t);
  peer.effort = true;
  const endpoints = route === 'primary' ? {primary} : route === 'fallback'
    ? {primary: {...primary, model: provider + '/missing'}, fallback: primary} : {};
  f.update({...endpoints, effort: 'high'});
  const plan = await f.router.localAgents.previewRoute({...target, category:'code-review'}, t.signal, f.owner);
  assert.ok(plan.ok && plan.loginCurrent?.());
  assert.equal(plan.selection.cliEffort, 'high');
  peer.onSelect = async () => f.update(route === 'effort-only' ? undefined : {...endpoints, effort:'low'});
  await assert.rejects(f.delegate(target), /opencode_workspace_guard/);
  assert.equal(peer.selectedEffort, 'high');
  assert.equal(peer.prompts, 0);
  assert.equal(plan.loginCurrent?.(), false);
});

test('named login keeps an inherited effort across unrelated scenario changes', async t => {
  const f = await fixture(t);
  peer.effort = true;
  f.config.scenarioRoutes = {'code-review': {effort:'high'}, deep: {effort:'low'}};
  f.update();
  peer.onSelect = async () => {
    f.config.scenarioRoutes = {'code-review': {effort:'high'}, deep: {effort:'medium'}};
    f.update();
  };
  assert.equal((await f.delegate(target)).response, marker);
  assert.equal(peer.selectedEffort, 'high');
  assert.equal(peer.prompts, 1);
});

test('named login does not pin an overridden or unsupported scenario effort', async t => {
  const f = await fixture(t);
  peer.effort = true;
  peer.onSelect = async () => f.update();
  f.update({effort:'high'});
  assert.equal((await f.delegate({...target,effort:'high'})).response, marker);
  f.update({effort:'xhigh'});
  assert.equal((await f.delegate(target)).response, marker);
  assert.equal(peer.prompts, 2);
});

test('signed-in reasoning effort must be advertised and echoed before submission', async t=>{
  const f=await fixture(t);
  peer.effort=true;
  await assert.rejects(f.delegate({...target,effort:'low'}));
  peer.failure='effort';
  await assert.rejects(f.delegate({...target,effort:'high'}));
  assert.equal(peer.prompts,0);
  peer.failure='';
  assert.equal((await f.delegate({...target,effort:'high'})).response, marker);
  assert.equal(peer.selectedEffort,'high');
});

test('signed-in image needs capability and one-time approval and uses an empty projection',async t=>{
  const f=await fixture(t,'skill');
  peer.image=true;
  const {crc32,deflateSync}=await import('node:zlib');
  const chunk=(name:string,data:Buffer)=>{
    const bytes=Buffer.alloc(data.length+12);
    bytes.writeUInt32BE(data.length);
    bytes.write(name,4);
    data.copy(bytes,8);
    bytes.writeUInt32BE(crc32(bytes.subarray(4,-4)),bytes.length-4);
    return bytes;
  };
  const png=Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',Buffer.from('00000001000000010802000000','hex')),
    chunk('IDAT',deflateSync(Buffer.from([0,1,2,3]))),chunk('IEND',Buffer.alloc(0))]);
  await writeFile(join(f.directory,'sample.png'),png);
  await writeFile(join(f.directory,'second.png'),png);
  const request={...target,image_paths:['sample.png','second.png'],run_in_background:false};
  f.hooks.decide=()=> 'denied';
  await assert.rejects(f.dispatch(request));
  assert.equal(peer.prompts,0);
  f.hooks.decide=()=> 'allowed-once';
  const result=await f.dispatch(request);
  assert.equal(result.response,'Picture inspected');
  assert.deepEqual(peer.images,['image/png','image/png']);
  assert.equal(result.threadId,undefined);
  assert.doesNotMatch(JSON.stringify(f.router.localAgents.tracker.get(result.runId)),/iVBORw0KGgo/);
});

test('signed-in model uses only the approved shared context over HTTP MCP',async t=>{
  const f = await fixture(t,'skill');
  peer.editable = true;
  f.local.hostCapabilities = {enabled:true,skills:true,allowedTools:[],allowWhitelistInReadOnly:false,
    mnemonReadOnly:false,readOnlyHelpers:true};
  f.update();
  f.settingsChanged();
  f.hooks.decide=()=> 'denied';
  await assert.rejects(f.dispatch({...target,sharedContext:true}));
  assert.equal(peer.prompts,0);
  f.hooks.decide=()=> 'allowed-once';
  const result=await f.dispatch({...target,sharedContext:true,run_in_background:false});
  assert.equal(result.response,'Approved context verified');
  const common = await f.dispatch({...target, constraints: { requiresMcpBridge: true }, run_in_background:false});
  assert.equal(common.response, 'Approved context verified');
  await assert.rejects(f.dispatch({...target, sharedContext:false, constraints:{requiresMcpBridge:true}}));
  assert.ok(f.router.localAgents.tracker.get(result.runId)?.evidence?.openCodeGrant?.contextTools?.includes('workspace_list'));
});

test('full native binding store protects active resumes and reserves deferred commits until release', async t => {
  peer = reset();
  const { loginBindings } = await import('../src/adapter/engines/opencode/login-bindings.ts');
  const { loginReplay } = await import('../src/adapter/engines/opencode/login-history.ts');
  const { loginIntent } = await import('../src/adapter/engines/opencode/native-login.ts');
  const dir = await mkdtemp(join(tmpdir(),'binding-slots-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const store = loginBindings(dir);
  const command = process.execPath;
  const workspace = {path:dir,dev:1n,ino:1n};
  const mode = 'octopus-read-' + 'a'.repeat(24);
  const run = (i:number) => 'lar-' + i.toString(16).padStart(12,'0');
  const digest = 'a'.repeat(64);
  store.save(command, new Map(Array.from({length:512}, (_,i) => [run(i), {
    run:run(i), owner:'owner', model, integration:'studio-auth', write:false, turn:1, thread:'session-'+i,
    mode, data:dir, workspace, history:{digest,count:1,replay:digest,output:''},
  }])));
  const login = createNativeLogin(() => command, () => false, dir);
  t.after(() => login.dispose());
  await login.status();
  const row = login.project({id:'opencode',label:'OpenCode',enabled:true,available:true,command,
    probedAt:Date.now(),version:'2.5.1',models:[]}).models[0]!;
  const select = (i:number, resume = i < 512) => {
    const thread = 'session-' + i;
    const intent = loginIntent(row,false,workspace,() => {},resume ? {resume:{run:run(i),owner:'owner',turn:1,thread}} : {});
    return login.select({...intent,command,cliModel:model,runId:run(i),ownerSessionId:'owner',
      turnIndex:resume ? 2 : 1,...(resume && {resumeThreadId:thread})});
  };
  const bind = async (selection: ReturnType<typeof select>, i:number) => {
    const thread = 'session-' + i;
    peer.sessions.set(thread,{mode,messages:[
      {id:'u',type:'user',text:'prompt'},
      {id:'m',type:'assistant',agent:mode,model:modelRef,content:[{type:'text',text:'reply'}]},
      {id:'end',type:'idle',outcome:'succeeded'},
    ]});
    const replay = loginReplay();
    replay.submitted('prompt');
    replay.chunk('m','reply');
    const commit = await selection.bind(t.signal,thread,mode,dir,replay.result('m','reply'),{deferCommit:true});
    assert.ok(typeof commit === 'function');
    return commit;
  };
  const resumes = Array.from({length:512},(_,i) => select(i));
  const a = select(512), b = select(513);
  await assert.rejects(bind(a,512),{code:'opencode_busy'});
  resumes[511]!.release();
  const results = await Promise.allSettled([bind(a,512),bind(b,513)]);
  const winner = results.findIndex(result => result.status === 'fulfilled');
  const held = results[winner], blocked = results[1-winner];
  assert.ok(held?.status === 'fulfilled' && blocked?.status === 'rejected');
  assert.equal(blocked.reason.code,'opencode_busy');
  assert.throws(() => select(511),{code:'opencode_busy'});
  const abandoned = winner === 0 ? a : b;
  abandoned.release();
  const replacement = select(512 + winner);
  abandoned.release();
  assert.throws(() => held.value(),{code:'opencode_session_mismatch'});
  assert.equal(login.canResume(run(511),1),true);
  const commit = await bind(replacement,512 + winner);
  commit();
  assert.throws(() => commit(),{code:'opencode_session_mismatch'});
  const restored = store.read(command)!;
  assert.equal(restored.size,512);
  assert.ok(restored.has(run(0)) && restored.has(run(512 + winner)) && !restored.has(run(511)));
  resumes[0]!.check();
  login.forget(run(0));
  assert.throws(() => resumes[0]!.check(),{code:'opencode_session_mismatch'});
  await assert.rejects(resumes[0]!.revalidate(t.signal,'commit'),{code:'opencode_session_mismatch'});
  for (const selection of [...resumes,a,b,replacement]) selection.release();
});

test('signed-in bindings survive host restart, but not disable or tampering', async t => {
  const f = await fixture(t);
  peer.resumable=true;
  const first=await f.delegate(target);
  const dir=join(f.directory,'state');
  const stored=join(dir,'opencode-threads.json');
  assert.doesNotMatch(readFileSync(stored,'utf8'),/SOURCE_WITNESS|Inspect src|private-history/);
  assert.equal(statSync(stored).mode & 0o777,0o600);
  let enabled=true;
  const reopen=()=>createNativeLogin(()=>enabled ? process.execPath : undefined,()=>false,dir);
  const restored=reopen();
  assert.equal(restored.canResume(first.runId,1),true);
  assert.equal(restored.canResume(first.runId,2),false);
  await chmod(stored,0o644);
  assert.equal(reopen().canResume(first.runId,1),false);
  await chmod(stored,0o600);
  enabled=false;
  restored.checkSettings();
  enabled=true;
  assert.equal(reopen().canResume(first.runId,1),false);
});

test('one named native skill uses native approval on each export, including a loaded thread', async t => {
  const f = await fixture(t, 'skill');
  peer.resumable = true;
  const request = { ...target, skillName: 'offline-style' };
  await assert.rejects(f.dispatch(request));
  assert.equal(peer.starts, 0);
  f.local.hostCapabilities = { enabled: true, skills: true, allowedTools: [], allowWhitelistInReadOnly: false,
    mnemonReadOnly: false, readOnlyHelpers: false };
  f.update();
  f.settingsChanged();
  f.hooks.decide = () => 'denied';
  await assert.rejects(f.dispatch(request));
  assert.equal(peer.starts, 0);
  f.hooks.decide = () => 'allowed-once';
  const first = await f.dispatch(request);
  const resume = { resume_run_id: first.runId };
  await f.dispatch(resume);
  await f.dispatch({ ...resume, skillName: request.skillName });
  assert.deepEqual(peer.sent.map(text => text.includes(skillText)), [true, false, true]);
  assert.equal(f.approvals.length, 3);
  assert.ok(f.approvals.every(text => text.includes(model) && text.includes('native OpenCode login') && text.includes('history')));
  assert.doesNotMatch(JSON.stringify([f.approvals, f.router.localAgents.tracker.get(first.runId), f.owner.session.snapshotEvents()]), /SKILL-WITNESS/);
  assert.deepEqual([1, 2, 3].map(i => f.router.localAgents.tracker.turnResult(first.runId, i)?.evidence?.openCodeGrant?.skillSent),
    [true, false, true]);
  assert.equal(peer.loads, 2);
  peer.failure = 'skill-echo';
  await assert.rejects(f.dispatch(resume), /opencode_protocol/);
  assert.doesNotMatch(JSON.stringify(f.router.localAgents.tracker.get(first.runId)), /SKILL-WITNESS/);
});

for (const mode of ['worktree','workspace-write'] as const) {
  test('same-model login directory replacement stops publication and binding under ' + mode, async t => {
    const f = await fixture(t,'edit');
    peer.editable = peer.resumable = true;
    f.local.writePolicy = mode;
    f.update();
    let staged = false, swapped = false;
    peer.stageEdit = checkout => {
      assert.notEqual(checkout,f.project);
      writeFileSync(join(checkout,'src/sample.ts'),'staged');
      staged = true;
    };
    const data = join(process.env.XDG_DATA_HOME!,'opencode');
    const replace = () => {
      renameSync(data,data+'-original');
      mkdirSync(data,{mode:0o700});
      swapped = true;
    };
    peer.onCleanup = () => {
      if (mode === 'workspace-write') replace();
      else peer.duringRead = async () => replace();
    };
    await assert.rejects(f.delegate({...target,category:'deep'}), (error:Error) => {
      const failed = JSON.parse(error.message);
      assert.equal(failed.receipt.code,'opencode_session_mismatch');
      assert.doesNotMatch(error.message,/fake-data|studio-auth/);
      const run = f.router.localAgents.tracker.get(failed.runId)!;
      const repo = run.worktree?.path ?? f.project;
      assert.equal(readFileSync(join(repo,'src/sample.ts'),'utf8'),marker+'\n');
      return true;
    });
    assert.ok(staged && swapped);
    assert.equal(readFileSync(join(f.project,'src/sample.ts'),'utf8'),marker+'\n');
    assert.ok(!existsSync(join(f.directory,'state','opencode-threads.json')));
    // A new turn can bind the new directory and publish its own staged bytes.
    peer.onCleanup = peer.duringRead = undefined;
    const next = await f.delegate({...target,category:'deep'});
    assert.ok(next.threadId);
    const repo = f.router.localAgents.tracker.get(next.runId)!.worktree?.path ?? f.project;
    assert.equal(readFileSync(join(repo,'src/sample.ts'),'utf8'),'staged');
  });
}

test('a malformed workspace command is not executed, published or labeled permission denied', {
  skip: process.env.OCTOPUS_NATIVE_REAL_OFFLINE !== '1',
}, async t => {
  const f = await fixture(t,'edit');
  peer.editable = true;
  peer.failure = 'invalid-command';
  await assert.rejects(f.delegate({...target,category:'deep',worktree:true}), (error:Error) => {
    const failed = JSON.parse(error.message);
    assert.equal(failed.receipt.code,'opencode_workspace_request');
    assert.equal(failed.receipt.source,'host');
    assert.deepEqual(failed.evidence.changedFiles,[]);
    assert.doesNotMatch(error.message,/PRIVATE-CONFIG/);
    return true;
  });
  assert.equal(readFileSync(join(f.project,'src/sample.ts'),'utf8'),marker+'\n');
  assert.equal(peer.prompts,1);
});

for (const mode of ['worktree','workspace-write'] as const) test('signed-in isolated edits and shell checks under ' + mode, {
  skip: process.env.OCTOPUS_NATIVE_REAL_OFFLINE !== '1',
}, async t => {
  const f = await fixture(t,'edit');
  peer.editable = true;
  peer.resumable = true;
  f.local.writePolicy = mode;
  f.update();
  if (mode === 'worktree') {
    await writeFile(join(f.project, 'src/uncommitted.ts'), 'local only');
    await mkdir(join(f.project, 'deps'));
    await writeFile(join(f.project, 'deps/value'), 'shared');
    const modules = join(f.project, 'node_modules');
    await mkdir(join(modules, '@org/probe/node_modules/sub'), { recursive: true });
    await mkdir(join(modules, '.bin'));
    await writeFile(join(modules, '@org/probe/node_modules/sub/index.js'), 'module.exports = 42');
    await writeFile(join(modules, '@org/probe/index.js'), '#!/usr/bin/env node\nconsole.log(require("sub"))', { mode: 0o755 });
    await symlink('../@org/probe/index.js', join(modules, '.bin/probe'));
    await writeFile(join(modules, '.env'), 'excluded');
    await writeFile(join(f.project, '.gitignore'), 'deps/\nnode_modules/\n');
    f.local.worktreeSyncUncommitted = true;
    f.local.worktreeSharedDirs = ['deps', 'node_modules'];
    f.local.worktreeSetupCommand = [
      'test -f src/uncommitted.ts', 'grep shared deps/value', '! (echo changed > deps/value)',
      'test ! -e node_modules/.env', 'test "$(probe)" = 42', 'npm --version', 'echo ready > setup.txt',
    ].join(' && ');
    f.update();
  }
  const task = {...target, category:'deep'};
  const { runId } = await f.delegate(task);
  const run = f.router.localAgents.tracker.get(runId)!;
  assert.equal(run.evidence?.openCodeGrant?.nativeLogin,true);
  const root = run.worktree?.path ?? f.project;
  assert.equal(readFileSync(join(root,'src/sample.ts'),'utf8'),'revised');
  assert.equal(readFileSync(join(root,'src/new.ts'),'utf8'),'added');
  if (mode === 'worktree') {
    assert.equal(run.worktree?.openCodeNative,true);
    assert.ok(run.worktree?.baselineCommit);
    assert.equal(readFileSync(join(root,'setup.txt'),'utf8'),'ready\n');
    assert.equal(readFileSync(join(f.project,'deps/value'),'utf8'),'shared');
    assert.equal(existsSync(join(root,'deps')),false);
    assert.equal(readFileSync(join(f.project,'src/sample.ts'),'utf8'),marker+'\n');
    assert.ok(run.threadId);
    await f.delegate({resume_run_id:runId});
    assert.equal(peer.loads,1);
  }
  else {
    assert.ok(run.threadId);
    await f.delegate({resume_run_id:runId});
    assert.equal(peer.loads,1);
    await writeFile(join(f.project,'src/new.ts'),'user edit');
    await assert.rejects(f.delegate({resume_run_id:runId}), /previous output changed/);
    assert.equal(readFileSync(join(f.project,'src/new.ts'),'utf8'),'user edit');
  }
  assert.equal(peer.prompts,2);
});

test('native edit approval sends only approved bytes, host replaces one private file and supports review and discard', async t => {
  const f = await fixture(t, 'edit');
  const file = 'src/sample.ts';
  const request = { ...target, worktree: true, editPaths: [file] };
  await assert.rejects(f.delegate(request));
  await assert.rejects(f.dispatch({ ...request, editPaths: [file, 'src/other.ts'] }));
  await assert.rejects(f.dispatch({ ...request, editPaths: ['../outside.ts'] }));
  await assert.rejects(f.dispatch({ ...request, skillName: 'offline-style' }));
  f.hooks.decide = () => 'denied';
  await assert.rejects(f.dispatch(request));
  assert.equal(peer.prompts, 0);
  f.hooks.decide = () => 'allowed-once';
  const { runId, response } = await f.dispatch(request);
  assert.match(response, /Verified host edit/);
  const run = f.router.localAgents.tracker.get(runId)!;
  const wt = run.worktree!;
  assert.equal(run.threadId, undefined);
  assert.equal(run.canResume, false);
  assert.equal(wt.openCodeEdit?.file, file);
  assert.equal(wt.agentMerge, undefined);
  assert.equal(readFileSync(join(wt.path, file), 'utf8'), 'REPLACED\n');
  assert.equal(readFileSync(join(f.project, file), 'utf8'), marker + '\n');
  assert.equal(existsSync(join(wt.path, 'src/other.ts')), false);
  assert.equal(f.approvals.length, 2);
  assert.ok(f.approvals.every(a => a.includes(model) && a.includes('OpenCode history') && a.includes(file)));
  assert.equal(peer.proposals, 1);
  const actions = f.router.localAgents.routeActions();
  const diff = await actions.diff!(runId);
  assert.ok(diff.ok);
  assert.match(diff.diff.diff, /-SOURCE_WITNESS\n\+REPLACED/);
  assert.equal((await actions.manualMerge!({ action: 'preflight', strategy: 'squash', targetRef: 'refs/heads/main',
    members: [{ sessionId: String(f.owner.id), runId, turn: 1 }] })).ok, false);
  assert.equal((await actions.resume!(runId, 'again')).ok, false);
  assert.ok((await actions.discard!(runId)).ok);
  assert.equal(existsSync(wt.path), false);
});

test('invalid native proposals, unexpected tool calls and revocation leave the original untouched', async t => {
  const f = await fixture(t, 'edit');
  const file = 'src/sample.ts';
  for (const failure of ['proposal-path', 'proposal-tool', 'revoked']) {
    peer.failure = failure;
    if (failure === 'revoked') peer.afterPrompt = () => {
      f.local.agents.opencode!.enabled = false;
      f.update();
      f.settingsChanged();
    };
    await assert.rejects(f.dispatch({ ...target, worktree: true, editPaths: [file] }));
    assert.equal(readFileSync(join(f.project, file), 'utf8'), marker + '\n');
    for (const run of f.router.localAgents.tracker.list())
      if (run.worktree) assert.equal(readFileSync(join(run.worktree.path, file), 'utf8'), marker + '\n');
  }
  assert.equal(peer.proposals, 3);
  assert.equal((await f.post({ action: 'status' })).enabled, false);
});

test('mixed catalog refuses native-primary fallback when native discovery fails, while allowing confirmed absence and independent routes', async t => {
  const f = await fixture(t);
  const zenFree = 'opencode/big-pickle';
  const zenPaid = 'opencode/paid-pro';
  const paidAccountId = 'oc-' + 'a'.repeat(32);
  const now = Date.now();
  const discovery = f.router.localAgents.discovery;
  const ocAdapter = discovery.adapterRegistry.get('opencode');
  t.mock.method(ocAdapter, 'probe', async () => ({
    id: 'opencode', label: 'OpenCode', enabled: true, available: true, version: '2.5.1',
    command: process.execPath, probedAt: Date.now(), declared: { httpMcp: false, loadSession: false },
    models: [
      { id: zenFree, label: 'Big Pickle', efforts: [], openCode: { origin: 'zen' as const, anonymous: true, price: 'free' as const } },
      { id: zenPaid, label: 'Paid Pro', efforts: [], openCode: { origin: 'zen' as const, anonymous: false, price: 'paid' as const } },
    ],
    accounts: [{
      accountId: paidAccountId, label: 'Paid Zen', explicitOnly: true as const, origin: 'zen' as const,
      modelsComplete: true, models: [zenFree, zenPaid], zenPaidUntil: { [zenPaid]: now + 3_600_000 },
    }],
  }));
  const paidFallback = { channel: 'local', agent: 'opencode', model: zenPaid, accountId: paidAccountId };
  const freeEndpoint = { channel: 'local', agent: 'opencode', model: zenFree };

  // 1. Native primary + Zen paid fallback: native failure must report unconfirmed, never fall back to paid Zen.
  f.update({ primary, fallback: paidFallback });
  for (const [failure, expected] of [['service', /opencode_service/], ['data-directory', /opencode_data_directory/],
    ['auth', /opencode_auth/]] as const) {
    peer.failure = failure;
    const preview = await f.router.localAgents.previewRoute({ category: 'code-review', refresh: true }, undefined, f.owner);
    assert.equal(preview.ok, false, failure);
    assert.equal(preview.reason, undefined, 'must be unconfirmed refusal, not confirmed unavailable: ' + JSON.stringify(preview));
    assert.match(preview.error, expected);
    await assert.rejects(f.delegate({}), expected);
  }
  assert.equal(peer.starts, 0);

  // 2. Native catalog succeeds but primary model is truly absent -> fallback to Zen paid is allowed.
  peer.failure = '';
  peer.models.clear();
  peer.models.set('other/available', 'other-auth');
  const fallbackPreview = await f.router.localAgents.previewRoute({ category: 'code-review', refresh: true }, undefined, f.owner);
  assert.equal(fallbackPreview.ok, true, JSON.stringify(fallbackPreview));
  if (fallbackPreview.ok) {
    assert.equal(fallbackPreview.selection.model, zenPaid);
    assert.equal(fallbackPreview.selection.accountId, paidAccountId);
  }

  // 3. Independent Zen/keyless route succeeds even while native service is failing.
  peer.failure = 'service';
  f.update();
  f.local.agents.opencode!.autoParticipate = true;
  f.update();
  const autoZen = await f.router.localAgents.previewRoute({ category: 'code-review', refresh: true }, undefined, f.owner);
  assert.equal(autoZen.ok, true, JSON.stringify(autoZen));
  if (autoZen.ok) assert.equal(autoZen.selection.model, zenFree);
  const explicitZen = await f.router.localAgents.previewRoute({ agent: 'opencode', model: zenFree, category: 'code-review', refresh: true }, undefined, f.owner);
  assert.equal(explicitZen.ok, true, JSON.stringify(explicitZen));
  if (explicitZen.ok) assert.equal(explicitZen.selection.model, zenFree);

  // 4. Usable non-native primary + failing native fallback is unaffected.
  f.local.agents.opencode!.autoParticipate = false;
  f.update({ primary: freeEndpoint, fallback: primary });
  const zenPrimary = await f.router.localAgents.previewRoute({ category: 'code-review', refresh: true }, undefined, f.owner);
  assert.equal(zenPrimary.ok, true, JSON.stringify(zenPrimary));
  if (zenPrimary.ok) assert.equal(zenPrimary.selection.model, zenFree);

  // Also test usable non-OpenCode (Codex) primary + failing native OpenCode fallback.
  f.local.agents.codex.enabled = true;
  const codexAdapter = discovery.adapterRegistry.get('codex');
  t.mock.method(codexAdapter, 'probe', async () => ({
    id: 'codex', label: 'Codex', enabled: true, available: true, command: process.execPath, probedAt: Date.now(),
    models: [{ id: 'gpt-5', label: 'GPT-5', efforts: ['high'], defaultEffort: 'high' }],
  }));
  f.update({ primary: { channel: 'local', agent: 'codex', model: 'gpt-5' }, fallback: primary });
  const codexPrimary = await f.router.localAgents.previewRoute({ category: 'code-review', refresh: true }, undefined, f.owner);
  assert.equal(codexPrimary.ok, true, JSON.stringify(codexPrimary));
  if (codexPrimary.ok) assert.deepEqual([codexPrimary.selection.agent, codexPrimary.selection.model], ['codex', 'gpt-5']);
});

test('concurrent cold-start status and providerReader coordinate without returning empty or stale catalogs', async t => {
  const f = await fixture(t);
  let enabled = true;
  const login = createNativeLogin(() => enabled ? process.execPath : undefined, () => false);
  t.after(() => login.dispose());

  // Direction 1: status starts first (rev 1), providerReader starts second (rev 2), status read finishes first.
  const statusGate = Promise.withResolvers<void>();
  const readerGate = Promise.withResolvers<void>();
  const statusStarted = Promise.withResolvers<void>();
  const readerStarted = Promise.withResolvers<void>();
  peer.models = new Map([['old/stale', 'old-auth']]);
  peer.duringRead = async () => {
    statusStarted.resolve();
    await statusGate.promise;
  };
  const statusPromise = login.status(false);
  await statusStarted.promise;

  const reader = login.providerReader((async (_signal, _observe, onModels) => {
    readerStarted.resolve();
    await readerGate.promise;
    onModels?.(new Map([[model, 'studio-auth']]));
    return { partial: false, textEnabled: false, sources: [] };
  }) as any);
  const readerPromise = reader(new AbortController().signal);
  await readerStarted.promise;

  statusGate.resolve();
  await new Promise(resolve => setTimeout(resolve, 15));
  readerGate.resolve();

  const [statusResult] = await Promise.all([statusPromise, readerPromise]);
  assert.deepEqual(statusResult.models, [model]);
  assert.deepEqual((await login.status(false)).models, [model]);

  // Direction 2: cold start where providerReader starts first and status joins it (single read, no empty result).
  login.invalidateCatalog();
  peer.duringRead = undefined;
  const readsBefore = peer.reads;
  const reverseGate = Promise.withResolvers<void>();
  const reverseStarted = Promise.withResolvers<void>();
  const reverseReader = login.providerReader((async (_signal, _observe, onModels) => {
    reverseStarted.resolve();
    await reverseGate.promise;
    onModels?.(new Map([['fresh/joined', 'fresh-auth']]));
    return { partial: false, textEnabled: false, sources: [] };
  }) as any);
  const r2 = reverseReader(new AbortController().signal);
  await reverseStarted.promise;
  const s2 = login.status(false);
  reverseGate.resolve();
  const [, s2Result] = await Promise.all([r2, s2]);
  assert.deepEqual(s2Result.models, ['fresh/joined']);
  assert.equal(peer.reads, readsBefore, 'status coalesced with in-flight providerReader');

  // Direction 3: status starts first (slow, stale), providerReader starts second and finishes first (fresh).
  login.invalidateCatalog();
  const slowGate = Promise.withResolvers<void>();
  const slowStarted = Promise.withResolvers<void>();
  peer.models = new Map([['slow/stale', 'stale-auth']]);
  peer.duringRead = async () => {
    slowStarted.resolve();
    await slowGate.promise;
  };
  const s3 = login.status(false);
  await slowStarted.promise;
  const fastReader = login.providerReader((async (_signal, _observe, onModels) => {
    onModels?.(new Map([['fast/newest', 'newest-auth']]));
    return { partial: false, textEnabled: false, sources: [] };
  }) as any);
  await fastReader(new AbortController().signal);
  slowGate.resolve();
  assert.deepEqual((await s3).models, ['fast/newest']);
  assert.deepEqual((await login.status(false)).models, ['fast/newest']);

  login.invalidateCatalog();
  peer.duringRead = undefined;
  // Direction 5: caller-aborted providerReader does not leave status empty; status recovers with its own live read.
  peer.failure = '';
  peer.models = new Map([[model, 'studio-auth']]);
  const abortController = new AbortController();
  const abortStarted = Promise.withResolvers<void>();
  const abortReader = login.providerReader((async (signal, _observe, onModels) => {
    abortStarted.resolve();
    await new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    onModels?.(new Map());
    return { partial: false, textEnabled: false, sources: [] };
  }) as any);
  const r5 = abortReader(abortController.signal);
  await abortStarted.promise;
  const s5 = login.status(false);
  abortController.abort(new Error('tab-closed'));
  await assert.rejects(r5);
  assert.deepEqual((await s5).models, [model]);

  // Direction 6: disabling mid-flight refuses status without publishing stale models.
  login.invalidateCatalog();
  const disableGate = Promise.withResolvers<void>();
  const disableStarted = Promise.withResolvers<void>();
  peer.duringRead = async () => {
    disableStarted.resolve();
    await disableGate.promise;
  };
  const s6 = login.status(false);
  await disableStarted.promise;
  enabled = false;
  login.checkSettings();
  disableGate.resolve();
  await assert.rejects(s6, /opencode_denied/);
  assert.deepEqual(await login.status(false), { enabled: false, providers: [], models: [] });

  // Independent live revalidation before submission still executes a separate read.
  peer.duringRead = undefined;
  await f.post(status);
  const readsBeforeSubmit = peer.reads;
  assert.equal((await f.delegate(target)).response, marker);
  assert.equal(peer.reads, readsBeforeSubmit + 2);
});

test('workbench preview with multiple active root sessions requires on-demand owner choice and never misuses fallback', async t => {
  const f = await fixture(t);
  const secondOwner = await f.h.lead('second-owner');
  const zenFree = 'opencode/big-pickle';
  const zenPaid = 'opencode/paid-pro';
  const paidAccountId = 'oc-' + 'b'.repeat(32);
  const now = Date.now();
  const ocAdapter = f.router.localAgents.discovery.adapterRegistry.get('opencode');
  t.mock.method(ocAdapter, 'probe', async () => ({
    id: 'opencode', label: 'OpenCode', enabled: true, available: true, version: '2.5.1',
    command: process.execPath, probedAt: Date.now(), declared: { httpMcp: false, loadSession: false },
    models: [
      { id: zenFree, label: 'Big Pickle', efforts: [], openCode: { origin: 'zen' as const, anonymous: true, price: 'free' as const } },
      { id: zenPaid, label: 'Paid Pro', efforts: [], openCode: { origin: 'zen' as const, anonymous: false, price: 'paid' as const } },
    ],
    accounts: [{
      accountId: paidAccountId, label: 'Paid Zen', explicitOnly: true as const, origin: 'zen' as const,
      modelsComplete: true, models: [zenFree, zenPaid], zenPaidUntil: { [zenPaid]: now + 3_600_000 },
    }],
  }));
  f.update({ primary, fallback: { channel: 'local', agent: 'opencode', model: zenPaid, accountId: paidAccountId } });

  const route = workbenchRoute('preview', f.router.localAgents.routeActions());
  const preview = async (body: object, extraHeaders = {}) => {
    const res = await route.fetch(new Request('http://dsh.internal/' + LOCAL_AGENT_PREVIEW_PATH, {
      method: 'POST',
      headers: { ...lan, 'content-type': 'application/json', ...extraHeaders },
      body: JSON.stringify({ category: 'code-review', ...body }),
    }));
    return { status: res.status, body: await res.json() };
  };

  // Multiple live roots without sessionId -> 409 asking user to choose owner, never falling back to paid Zen.
  const ambiguous = await preview({});
  assert.equal(ambiguous.status, 409);
  assert.equal(ambiguous.body.ok, false);
  assert.deepEqual(new Set(ambiguous.body.sessionIds), new Set([String(f.owner.id), String(secondOwner.id)]));

  // Choosing a valid live root succeeds and resolves the native primary.
  const chosen = await preview({ sessionId: String(secondOwner.id) });
  assert.equal(chosen.status, 200);
  assert.equal(chosen.body.ok, true, JSON.stringify(chosen.body));
  assert.equal(chosen.body.selection.model, model);
  assert.equal(chosen.body.selection.nativeLogin, 'explicit');

  // Unknown or non-root sessionId is refused with 409 + live root choices.
  const badOwner = await preview({ sessionId: 'non-existent-session' });
  assert.equal(badOwner.status, 409);
  assert.equal(badOwner.body.ok, false);
  assert.equal(Array.isArray(badOwner.body.sessionIds), true);

  // Cross-site request with sessionId is refused without leaking sessionIds or falling back to paid Zen.
  const crossSite = await preview({ sessionId: String(secondOwner.id) }, { 'sec-fetch-site': 'cross-site' });
  assert.equal(crossSite.body.ok, false);
  assert.equal(crossSite.body.sessionIds, undefined);

  // Zero root sessions refuses without falling back to paid Zen.
  const noRoots = t.mock.method(f.agents, 'list', () => []);
  try {
    const empty = await preview({});
    assert.equal(empty.status, 409);
    assert.equal(empty.body.ok, false);
    assert.deepEqual(empty.body.sessionIds, []);
  } finally {
    noRoots.mock.restore();
  }

  // Non-native preview still succeeds immediately even when multiple root sessions are open.
  const nonNative = await preview({ agent: 'opencode', model: zenFree });
  assert.equal(nonNative.status, 200);
  assert.equal(nonNative.body.ok, true);
  assert.equal(nonNative.body.selection.model, zenFree);
  assert.equal(peer.starts, 0);
});

test('signed-in handoff retains worktree isolation across Codex and rejects a missing owner origin', {
  skip: process.env.OCTOPUS_NATIVE_REAL_OFFLINE !== '1',
}, async t => {
  const f = await fixture(t, 'edit');
  peer.editable = true;
  peer.resumable = true;
  f.local.agents.codex = { enabled: true, command: process.execPath };
  f.update();
  const tools = f.router.localAgents;
  const codex = tools.adapterRegistry.get('codex');
  t.mock.method(codex,'probe', async () => ({id:'codex',label:'Codex',available:true,enabled:true,command:process.execPath,
    probedAt:Date.now(),models:[{id:'test',label:'test',efforts:[]}]}));
  t.mock.method(codex,'executeTurn',async req => {
    assert.equal(req.allowWrite,true);
    assert.equal(readFileSync(join(req.cwd,'src/new.ts'),'utf8'),'added');
    await writeFile(join(req.cwd,'src/codex.ts'),'from Codex');
    return {response:'success',durationMs:1,threadId:'test-codex'};
  });
  const first = await f.delegate({...target, category:'deep'});
  const wt = tools.tracker.get(first.runId)!.worktree!;
  const next=await tools.handoffRunFromUi(first.runId,{targetAgent:'codex',shareWorktree:true});
  assert.ok(next.ok,JSON.stringify(next));
  await t.waitFor(()=>assert.equal(tools.tracker.get(next.runId)?.phase,'completed'));
  assert.equal(readFileSync(join(wt.path,'src/codex.ts'),'utf8'),'from Codex');
  const options={targetAgent:'opencode',model,shareWorktree:true,prompt:'Inspect src/sample.ts'};
  assert.equal((await tools.handoffRunFromUi(next.runId,options)).ok,false);
  const request=new Request(origin+'/api/octopus/runs/handoff',{method:'POST',headers:{
    origin,host:'127.0.0.1:3080','content-type':'application/json'}});
  const last=await tools.handoffRunFromUi(next.runId,options,request);
  assert.ok(last.ok,JSON.stringify(last));
  await t.waitFor(()=>assert.equal(tools.tracker.get(last.runId)?.phase,'completed'));
  assert.equal(tools.tracker.get(last.runId)?.worktree?.path,wt.path);
  assert.equal(existsSync(join(f.project,'src/codex.ts')),false);
});

test('live steering is owner- and turn-bound, verifies history and never restarts a prompt', async t => {
  const f = await fixture(t);
  peer.resumable = true;
  const pending = Promise.withResolvers<void>();
  peer.hold = pending.promise;
  const {runId} = await f.delegate({...target, run_in_background:true});
  const tools = f.router.localAgents;
  const endpoint = localAgentQueueRoute(tools.routeActions());
  const send = (override = {}, headers = {}) => endpoint.fetch(new Request('http://dsh.internal' + endpoint.path, {
    method:'POST', headers:{...lan, 'content-type':'application/json', ...headers},
    body:JSON.stringify({runId,action:'steer',prompt:'Review the edge cases',expectedTurn:1,...override}),
  }));
  try {
    await t.waitFor(() => assert.equal(tools.tracker.get(runId)?.evidence?.openCodeGrant?.liveSteer,true));
    assert.equal((await send({},forged)).status,403);
    assert.equal((await send({expectedTurn:2})).status,409);
    assert.equal((await send({expectedTurn:0})).status,400);
    assert.equal((await send({expectedTurn:undefined})).status,409);
    assert.equal((await send({action:'enqueue'})).status,400);
    assert.equal((await send({model})).status,400);
    peer.failure='late-steer';
    assert.equal((await send()).status,409);
    peer.failure='ambiguous-steer';
    const ambiguous=await send();
    assert.equal(ambiguous.status,409);
    assert.doesNotMatch(await ambiguous.text(),/private/);
    peer.failure='';
    assert.equal(peer.steers.length,0);
    assert.equal((await send()).status,200);
    const current = tools.tracker.get(runId,true)!;
    assert.equal(current.phase,'running');
    assert.equal(current.transcript?.filter(m=>m.kind==='user' && m.text==='Review the edge cases').length,1);
    assert.equal(current.queuedPrompts?.length ?? 0,0);
    assert.equal(peer.prompts,1);
  } finally {
    pending.resolve();
  }
  await t.waitFor(()=>assert.equal(tools.tracker.get(runId)?.phase,'completed'));
  assert.equal((await send()).status,409);
  assert.equal(peer.prompts,1);
  assert.equal((await f.delegate({resume_run_id:runId})).turn,2);
  assert.equal(peer.loads,1);
  assert.equal(peer.prompts,2);
});

test('workbench sends multiple signed-in image parts only for an explicit owner and read-only model', async t => {
  const f = await fixture(t);
  peer.image = true;
  const route = workbenchRoute('start', f.router.localAgents.routeActions());
  const images = [
    { mimeType: 'image/png', dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGIGAAAOAAfXb+R4AAAAAElFTkSuQmCC' },
    { mimeType: 'image/gif', dataBase64: 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' },
  ];
  const start = async (extra = {}, headers = {}) => (await route.fetch(new Request('http://dsh.internal/' + LOCAL_AGENT_START_PATH, {
    method: 'POST', headers: { ...https, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ ...target, prompt: 'Inspect src/sample.ts', category: 'code-review', writeMode: 'read-only',
      requiresImage: true, images, ...extra }),
  }))).json();
  assert.equal((await start({ model: undefined })).ok, false);
  assert.equal((await start({ writeMode: 'worktree' })).ok, false);
  assert.equal((await start({ requiresResume: true })).ok, false);
  assert.equal((await start({ images: [{ ...images[1], mimeType: 'image/jpeg' }] })).ok, false);
  assert.equal((await start({}, { 'sec-fetch-site': 'cross-site' })).ok, false);
  assert.equal(peer.starts, 0);
  const started = await start();
  assert.equal(started.ok, true, JSON.stringify(started));
  await t.waitFor(() => assert.equal(f.router.localAgents.tracker.turnResult(started.runId, 1)?.status, 'completed'));
  assert.deepEqual(peer.images, ['image/png','image/gif']);
  const run = f.router.localAgents.tracker.get(started.runId, true);
  assert.equal(run?.threadId, undefined);
  assert.equal(run?.evidence?.openCodeGrant?.imageSent, true);
  assert.doesNotMatch(JSON.stringify(run), /iVBORw0KGgo|R0lGODlh/);
});

test('an approved service release cannot be paired with a different CLI release', async t => {
  const f = await fixture(t);
  peer.serviceVersion = '2.5.0';
  await assert.rejects(f.delegate(target), /opencode_handshake/);
  assert.equal(peer.starts, 0);
});

test('loginProxyEnv forwards valid host proxy vars, mirrors casing, merges loopback NO_PROXY, and ignores secrets', async () => {
  const { loginProxyEnv } = await import('../src/adapter/engines/opencode/login-session.ts');
  assert.deepEqual(loginProxyEnv({ OPENAI_API_KEY: 'sk-secret', GEMINI_API_KEY: 'gk-secret' }), {});
  assert.deepEqual(loginProxyEnv({
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    ALL_PROXY: 'socks5h://127.0.0.1:7891',
    HTTP_PROXY: 'file:///etc/passwd',
    NO_PROXY: 'example.internal, localhost',
    OPENAI_API_KEY: 'sk-secret',
  }), {
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    https_proxy: 'http://127.0.0.1:7890',
    ALL_PROXY: 'socks5h://127.0.0.1:7891',
    all_proxy: 'socks5h://127.0.0.1:7891',
    NO_PROXY: 'example.internal,localhost,127.0.0.1,::1',
    no_proxy: 'example.internal,localhost,127.0.0.1,::1',
  });
  assert.deepEqual(loginProxyEnv({ https_proxy: 'http://proxy.local:8080\ninjected=1' }), {});
});

test('createAcpTranscript translates standard ACP thinking, messageId splits, and incremental tool updates', async () => {
  const { createAcpTranscript } = await import('../src/adapter/dsh/acp-transcript.ts');
  const events: Array<{ kind: string; transcript?: Record<string, unknown> }> = [];
  const t = createAcpTranscript({
    turnIndex: 2,
    onEvent: e => events.push({ kind: e.kind, ...(e.transcript ? { transcript: e.transcript as Record<string, unknown> } : {}) }),
  });
  t.update({ sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: 'Inspecting ' } });
  t.update({ sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: 'config' } });
  t.update({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'read', kind: 'read', status: 'pending' });
  t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'in_progress', rawInput: { path: '/workspace/package.json' } });
  t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', locations: [{ path: '/workspace/package.json', line: 3 }],
    content: [{ type: 'content', content: { type: 'text', text: '{"version":"3.0.0"}' } }] });
  t.update({ sessionUpdate: 'tool_call', toolCallId: 'c2', name: 'octopus_workspace', kind: 'other', status: 'in_progress', rawInput: { command: 'npm test' } });
  t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c2', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: JSON.stringify({ exitCode: 0, stdout: 'ok', stderr: '' }) } }] });
  t.update({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'First ' } });
  t.update({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: 'part' } });
  t.update({ sessionUpdate: 'agent_message_chunk', messageId: 'm3', content: { type: 'text', text: 'Second part' } });
  t.finishText();

  const settled = new Map<string, Record<string, unknown>>();
  for (const e of events) if (e.transcript) settled.set(String(e.transcript.id), e.transcript);
  assert.equal(settled.get('t2-thinking-1')?.text, 'Inspecting config');
  assert.equal(settled.get('t2-thinking-1')?.streaming, false);
  assert.equal(settled.get('t2-tool-c1')?.title, 'read package.json:3');
  assert.equal(settled.get('t2-tool-c1')?.status, 'completed');
  assert.equal(settled.get('t2-tool-c1')?.input, '{"path":"/workspace/package.json"}');
  assert.equal(settled.get('t2-tool-c1')?.output, '{"version":"3.0.0"}');
  assert.equal(settled.get('t2-tool-c2')?.command, 'npm test');
  assert.equal(settled.get('t2-tool-c2')?.output, 'ok');
  assert.equal(settled.get('t2-tool-c2')?.exitCode, 0);
  assert.equal(settled.get('t2-message-2')?.text, 'First part');
  assert.equal(settled.get('t2-message-3')?.text, 'Second part');
  assert.equal(settled.get('t2-message-3')?.streaming, false);
});

test('native login runs record tool call details and streamed answers in transcript', async t => {
  const f = await fixture(t);
  const { runId } = await f.delegate(target);
  const run = f.router.localAgents.tracker.get(runId, true)!;
  const tool = run.transcript?.find(item => item.kind === 'tool');
  assert.ok(tool && tool.kind === 'tool');
  assert.equal(tool.toolName, 'read');
  assert.equal(tool.title, 'read src/sample.ts');
  assert.equal(tool.status, 'completed');
  assert.equal(typeof tool.durationMs, 'number');
  const messages = run.transcript?.filter(item => item.kind === 'message') ?? [];
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.text, 'SOURCE_WITNESS');
});
