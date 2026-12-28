import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer as createNetServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { createAccountCodexAdapter } from '../src/adapter/agents/codex-account-adapter.ts';
import { AccountModelUnsupportedError } from '../src/core/agent-adapter.ts';
import { LocalTurnFailure } from '../src/core/local-turn-failure.ts';
import { createCodexAdapter } from '../src/adapter/agents/codex-adapter.ts';
import { CodexAccounts } from '../src/adapter/dsh/codex-accounts.ts';
import { codexAccountRoute, installCodexAccounts } from '../src/adapter/dsh/codex-account-route.ts';
import { CODEX_ACCOUNTS_PATH, CODEX_ACCOUNT_LIMIT } from '../src/core/local-agent-accounts.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultHostCapabilitiesConfig, createDefaultLocalAgentsConfig, type LocalAgentStatus } from '../src/core/local-agents.ts';
import * as plugin from '../src/index.ts';
import { AcpSessionPool } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import { NativeHarness } from './helpers.ts';

const origin = 'https://octopus.test';
const path = '/' + CODEX_ACCOUNTS_PATH;
const secret = /SECRET|DEVICE-77|@example\.invalid|private-workspace|login-abc/;
const server = String.raw`
const fs = require('node:fs');
const net = require('node:net');
const file = name => require('node:path').join(__dirname, name);
const read = name => fs.readFileSync(file(name), 'utf8');
const mode = read('mode');
if (process.argv[2] === '--version') { console.log('0.177.1'); process.exit(0); }
if (process.argv[2] !== 'app-server') process.exit(9);
const managed = process.argv.includes('cli_auth_credentials_store="file"');
const home = managed ? process.env.CODEX_HOME : '';
const id = managed ? require('node:path').basename(require('node:path').dirname(home)) : 'cli';
let useSocket = false;
let sock = null;
let sockBuf = '';
let sockConnecting = null;
const waiters = [];
const openSocket = () => {
  if (sock && !sock.destroyed) return Promise.resolve(sock);
  if (sockConnecting) return sockConnecting;
  const port = Number(read('events-port').trim());
  sockConnecting = new Promise((resolve, reject) => {
    const s = net.createConnection({ host: '127.0.0.1', port }, () => {
      sock = s;
      sockConnecting = null;
      resolve(s);
    });
    s.setEncoding('utf8');
    s.on('data', chunk => {
      sockBuf += chunk;
      let idx;
      while ((idx = sockBuf.indexOf('\n')) !== -1) {
        sockBuf = sockBuf.slice(idx + 1);
        const next = waiters.shift();
        if (next) next();
      }
    });
    s.on('error', err => {
      const pendingConnect = sockConnecting;
      sockConnecting = null;
      while (waiters.length) waiters.shift()();
      if (pendingConnect) reject(err);
    });
    s.on('close', () => {
      if (sock === s) sock = null;
      while (waiters.length) waiters.shift()();
    });
  });
  return sockConnecting;
};
const record = data => {
  const line = JSON.stringify({ pid: process.pid, id, ...data }) + '\n';
  if (!useSocket) {
    try { fs.appendFileSync(file('events'), line); return; }
    catch (err) {
      if (err.code !== 'EROFS' && err.code !== 'EACCES' && err.code !== 'EPERM') throw err;
      useSocket = true;
    }
  }
  return openSocket().then(s => new Promise(resolve => {
    waiters.push(resolve);
    s.write(line);
  }));
};
let chain = record({method:'spawn', home, cwd:process.cwd(), keys:managed?Object.keys(process.env):[],
  isolated: managed && process.env.HOME===home && process.cwd()===home && process.argv[3]==='-c',
  inherited: !managed && process.env.HOME === read('default-home')});
if (mode==='resist') { process.on('SIGTERM', () => {}); setInterval(() => {},1000); }
if (managed) fs.writeSync(2,'SECRET-in-stderr');
const send = obj => fs.writeSync(1, JSON.stringify(obj)+'\n');
const tell = (method, params) => send({method,params});
const loginId='login-abc';
let loggedIn=false;
const rl = require('node:readline').createInterface({input:fs.createReadStream(null,{fd:0,autoClose:false})});
rl.on('close', () => {
  const closeSock = () => { if (sock) sock.destroy(); };
  if (chain) chain.finally(closeSock);
  else closeSock();
});
const handleLine = line => {
  const frame=JSON.parse(line);
  const {method,params}=frame;
  const result = result => send({id:frame.id,result});
  const error = () => send({id:frame.id,error:{message:'SECRET-in-rpc'}});
  const afterRecord = () => {
    if(method==='initialize') {
      if(mode==='crash') process.exit(3);
      if(mode!=='hang') result({});
    } else if(method==='account/login/start') {
      if(!managed || params.type!=='chatgptDeviceCode' || mode==='error') return error();
      loggedIn=true;
      result({type:'chatgptDeviceCode',loginId,userCode:'DEVICE-77',
        verificationUrl:mode==='bad-url'?'https://auth.openai.com.evil.test/codex/device':'https://auth.openai.com/codex/device'});
      tell('account/login/completed',{loginId:'unrelated',success:true});
      if(!['wait','resist'].includes(mode)) tell('account/login/completed',{loginId, success:mode!=='fail',
        ...(mode==='fail'?{error:'SECRET-in-notice'}:{})});
    } else if(method==='account/login/cancel') result({});
    else if(method==='account/read') {
      if(managed && mode==='read-error') return error();
      if(managed && mode==='read-hang') return;
      if(managed && mode==='ambiguous') return result({account:null,requiresOpenaiAuth:false});
      if(managed && mode==='out-'+id) return result({account:null,requiresOpenaiAuth:true});
      if((managed && (mode==='no-identity'||(mode==='not-persisted' && !loggedIn))) || (!managed && mode==='cli-out'))
        return result({account:null,requiresOpenaiAuth:true});
      const uid=managed && mode==='changed'?'other':mode==='duplicate'?'duplicate':id;
      result({account:{type:'chatgpt',email:uid+'@example.invalid',workspaceName:'private-workspace',
        planType:'plus',accessToken:'SECRET-token'},userId:uid,requiresOpenaiAuth:true});
    } else if(method==='config/read') result({config:{sandbox_workspace_write:{network_access:true},
      ...(mode==='wrong-store'?{cli_auth_credentials_store:'keyring'}:{}),
      chatgpt_base_url:mode==='wrong-endpoint'?'https://example.invalid/':'https://chatgpt.com/backend-api/'}});
    else if(method==='model/list') {
      if(managed && mode==='model-error') return error();
      const capable = mode.startsWith(managed ? 'managed-vision' : 'cli-vision');
      const unknown = mode === (managed ? 'cli-vision' : 'managed-vision') + '-unknown';
      const row = (id, effort) => ({id, displayName:managed?'SECRET-name':id,
        supportedReasoningEfforts:[{reasoningEffort:effort}],
        ...(!unknown && {inputModalities:capable?['text','image']:['text'], serviceTiers:[capable?'priority':'standard']})});
      result({data:[row('shared','high'),row('only-'+id,managed?'low':'high')]});
    } else if(method==='account/rateLimits/read') {
      if(mode==='marker' || (!managed && mode.startsWith('dispatch-')))
        return result({rateLimits:{rateLimitReachedType:'SECRET-limit'}});
      if(mode==='switch') tell('account/updated',{});
      const exhausted=mode==='exhaust-'+id;
      result({rateLimits:{primary:{usedPercent:exhausted?100:managed?33:10,windowDurationMins:300},
        ...(managed?{planType:'SECRET-plan',credits:{balance:'SECRET-balance'}}:{})}});
    } else if(method==='thread/start' || method==='thread/resume') {
      if(method==='thread/resume' && params.threadId!=='thread-'+id) return error();
      result({thread:{id:'thread-'+id},approvalPolicy:params.approvalPolicy,approvalsReviewer:params.approvalsReviewer});
    } else if(method==='mcpServerStatus/list') {
      if(mode==='bridge-lost') return process.kill(process.pid, 'SIGKILL');
      result({data:[{name:'dsh',runtimeStatus:'disabled',toolsError:'SECRET discovery failure'}]});
    } else if(method==='thread/read') {
      if(params.threadId !== 'thread-'+id) return error();
      result({thread:{id:params.threadId,name:'named'}});
    } else if(method==='thread/name/set' || method==='thread/delete' || method==='thread/archive') {
      if(params.threadId !== 'thread-'+id) return error();
      result({});
    } else if(method==='turn/start') {
      // A synchronous process.exit can wait on the fixture's outstanding stdin read
      // while loopback event recording is in use. Simulate actual transport loss.
      if(mode==='dispatch-lost') return process.kill(process.pid, 'SIGKILL');
      result({turn:{id:'turn'}});
      if(mode==='hold') return;
      if(mode==='dispatch-limit' || mode==='text-only') {
        const error = {message:mode==='text-only'?'SECRET usageLimitExceeded signed out':'SECRET',additionalDetails:'SECRET-detail',
          codexErrorInfo:mode==='dispatch-limit'?'usageLimitExceeded':'SECRET-unknown'};
        return tell('turn/completed',{turn:{id:'turn',status:'failed',error}});
      }
      tell('item/completed',{item:{type:'agentMessage',id:'output',text:'executed '+id}});
      tell('turn/completed',{turn:{id:'turn',status:'completed'}});
    }
  };
  const pending = record({method,refresh:params?.refreshToken,kind:params?.type,correct:params?.loginId===loginId,
    approvalPolicy:params?.approvalPolicy,approvalsReviewer:params?.approvalsReviewer,
    threadId:params?.threadId,model:params?.model,sandbox:params?.sandboxPolicy,tier:params?.serviceTier});
  return pending ? pending.then(afterRecord) : afterRecord();
};
rl.on('line', line => {
  chain = chain ? chain.then(() => handleLine(line)) : handleLine(line);
});
`;

function request(body: unknown, headers: Record<string, string> = {}, base = origin) {
  return new Request(base + path, { method: 'POST', headers: { 'content-type': 'application/json', origin, ...headers },
    body: JSON.stringify(body) });
}

type Route = ReturnType<typeof codexAccountRoute>;
async function call(route: Route, body: unknown, status = 200) {
  const response = await route.fetch(request(body));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.status, status);
  const result = await response.json();
  if ((body as any)?.action !== 'start' || status !== 200) assert.doesNotMatch(JSON.stringify(result), secret);
  return result;
}

async function until<T>(fn: () => Promise<T>, ready: (value: T) => boolean) {
  const end = Date.now() + 6000;
  for (;;) {
    const value = await fn();
    if (ready(value)) return value;
    if (Date.now() >= end) assert.fail('Timed out waiting for fake app-server');
    await delay(15);
  }
}

async function login(route: Route, expected = 'succeeded') {
  const start = await call(route, { action: 'start' });
  assert.deepEqual(Object.keys(start).sort(), ['expiresAt', 'operationId', 'userCode', 'verificationUrl']);
  assert.equal(start.userCode, 'DEVICE-77');
  const value = await until(() => call(route, { action: 'status', operationId: start.operationId }), v => v.status !== 'pending');
  assert.deepEqual(value, { status: expected, phase: 'completed' });
}

async function fixture(t: TestContext, ttl?: number) {
  const dir = await mkdtemp(join(process.cwd(), '.test-codex-accounts-'));
  const command = join(dir, 'server.cjs');
  const mode = (name: string) => writeFile(join(dir, 'mode'), name);
  await writeFile(command, '#!' + process.execPath + '\n' + server, { mode: 0o700 });
  await writeFile(join(dir, 'default-home'), process.env.HOME ?? '');
  await writeFile(join(dir, 'events'), '');
  // Read-only bwrap confinement mounts the repo read-only; accept spy events over loopback when appendFileSync hits EROFS.
  const eventSockets = new Set<Socket>();
  const eventServer = createNetServer(socket => {
    eventSockets.add(socket);
    socket.on('close', () => eventSockets.delete(socket));
    let buf = '';
    // A terminated fake CLI can reset the loopback spy before reading its ACK.
    // Never mask a truncated event or an unrelated socket error.
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ECONNRESET' || buf.length || !socket.bytesWritten) throw error;
    });
    socket.setEncoding('utf8');
    socket.on('data', chunk => {
      buf += chunk;
      let idx: number;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line) appendFileSync(join(dir, 'events'), line + '\n');
        socket.write('ok\n');
      }
    });
  });
  await new Promise<void>(resolve => eventServer.listen(0, '127.0.0.1', resolve));
  const eventPort = (eventServer.address() as { port: number }).port;
  await writeFile(join(dir, 'events-port'), String(eventPort));
  await mode('normal');
  const root = join(dir, 'codex-accounts');
  const events = async () => (await readFile(join(dir, 'events'), 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const manager = new CodexAccounts(dir, () => command, () => {}, ttl);
  const adapter = createAccountCodexAdapter(manager);
  const route = codexAccountRoute(manager);
  const controller = new AbortController();
  const turn = { command, agent: 'codex', cwd: dir, allowWrite: false, prompt: 'offline', cliModel: 'shared',
    timeoutMs: 5000, signal: controller.signal };
  const exited = async () => {
    for (const { pid } of (await events()).filter(e => e.method === 'spawn'))
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  };
  // TestContext runs after hooks in registration order. Drain plugin-owned
  // analytics before removing the directory shared by the host fixture.
  let host: NativeHarness | undefined;
  const mountHost = async (routing: ReturnType<typeof createDefaultRoutingConfig>) =>
    host = await NativeHarness.create({ routing }, { mountRouter: false });
  t.after(async () => {
    controller.abort();
    await host?.close();
    await manager.dispose();
    for (const sock of eventSockets) sock.destroy();
    await new Promise<void>(resolve => eventServer.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  return { manager, route, command, adapter, mode, events, dir, root, controller, turn, exited, mountHost };
}

test('owner actions validate exact route, Host bridge, bounded body and operation correlation', async t => {
  const { route, mode, events, exited, root } = await fixture(t);
  assert.equal(route.auth, 'required');
  assert.deepEqual(route.methods, ['POST']);
  assert.equal(route.path, path);
  const list = { action: 'list' };
  for (const req of [
    new Request(origin + path), request(list, { origin: 'null' }), request(list, { origin: 'https://other.test' }),
    request(list, { 'sec-fetch-site': 'cross-site' }), request(list, { host: 'wrong.test' }),
    new Request(origin + path + '?action=start', { method: 'POST', headers: { origin } }),
  ]) assert.equal((await route.fetch(req)).status, 403);
  assert.equal((await route.fetch(request(list, { host: 'octopus.test' }, 'http://dsh.internal'))).status, 200);
  assert.equal((await route.fetch(request(list, { 'content-type': 'text/plain' }))).status, 400);
  for (const body of [null, [], { action: 'login' }, { action: 'start', home: '..' }, { action: 'start', token: 'SECRET' },
    { action: 'remove', accountId: '../default' }, { action: 'status', operationId: {} },
    { action: 'setEnabled', accountId: 'cx-' + 'a'.repeat(32), enabled: 1 },
    { action: 'rename', accountId: 'cx-' + 'a'.repeat(32), label: 'bad\nname' }, { name: 'x'.repeat(1025) }])
    await call(route, body, 400);
  assert.deepEqual(await events(), []);
  assert.deepEqual(await call(route, { action: 'active' }), { active: null });
  await mode('wait');
  const { operationId, expiresAt } = await call(route, { action: 'start' });
  await call(route, { action: 'start' }, 409);
  const activeSnap = await call(route, { action: 'active' });
  assert.deepEqual(activeSnap, {
    active: { operationId, target: 'managed', method: 'deviceCode', phase: 'awaiting_auth', expiresAt },
  });
  assert.ok(!('userCode' in activeSnap.active));
  for (const action of ['cancel', 'status']) await call(route, { action, operationId: '1'.repeat(32) }, 409);
  assert.deepEqual(await call(route, list), { accounts: [], limit: CODEX_ACCOUNT_LIMIT });
  assert.deepEqual(await call(route, { action: 'status', operationId }), { status: 'pending', phase: 'awaiting_auth' });
  assert.deepEqual(await call(route, { action: 'cancel', operationId }), { status: 'cancelled', phase: 'completed' });
  assert.deepEqual(await call(route, { action: 'active' }), { active: null });
  await call(route, { action: 'cancel', operationId }, 409);
  assert.ok((await events()).some(e => e.method === 'account/login/cancel' && e.correct));
  assert.deepEqual(await readdir(root), []);
  await exited();
});

test('invalid domains, RPC errors, sign-out, negative completion, duplicate identities and forced termination', async t => {
  const { route, mode, exited, root, manager, events } = await fixture(t);
  for (const name of ['wrong-store', 'wrong-endpoint', 'bad-url', 'error', 'crash']) {
    await mode(name);
    await call(route, { action: 'start' }, 409);
  }
  for (const name of ['no-identity', 'not-persisted', 'read-error', 'fail']) {
    await mode(name);
    await login(route, 'failed');
  }
  assert.deepEqual(await readdir(root), []);
  await mode('duplicate');
  await login(route);
  await login(route, 'failed');
  assert.equal((await readdir(root)).length, 1);
  await mode('resist');
  await call(route, { action: 'start' });
  await manager.dispose();
  assert.equal((await events()).at(-1).method, 'account/login/cancel');
  await call(route, { action: 'list' }, 409);
  await exited();
  assert.equal((await readdir(root)).length, 1);
});

test('login expires and cleans up without a poller', async t => {
  const { mode, route, exited, root } = await fixture(t, 600);
  await mode('wait');
  const { operationId } = await call(route, { action: 'start' });
  await until(() => readdir(root), files => !files.length);
  assert.deepEqual(await call(route, { action: 'status', operationId }), { status: 'expired', phase: 'completed' });
  await exited();
});

test('a disconnected caller cancels its login even when initialize hangs', async t => {
  const { mode, route, events, root, exited } = await fixture(t);
  await mode('hang');
  const controller = new AbortController();
  const result = route.fetch(new Request(request({ action: 'start' }), { signal: controller.signal }));
  await until(events, rows => rows.some(row => row.method === 'initialize'));
  controller.abort();
  assert.equal((await result).status, 409);
  assert.deepEqual(await readdir(root), []);
  await exited();
});

test('default environment is unchanged, named credentials never fall back, and concurrent turns retain separate homes', async t => {
  const { adapter, command, manager, controller, route, mode, events, turn, exited, root, dir } = await fixture(t);
  const entry = { enabled: true, command };
  const original = await adapter.probe(entry);
  assert.ok(original.available, original.error);
  assert.equal(original.accounts, undefined);
  assert.equal(original.quota?.tightestUsedPercent, 10);
  assert.equal((await adapter.executeTurn(turn)).response, 'executed cli');
  await assert.rejects(stat(root), { code: 'ENOENT' });
  await login(route);
  await login(route);
  const [a, b] = (await call(route, { action: 'list' })).accounts.map((row: any) => row.accountId);
  assert.match(a, /^cx-[0-9a-f]{32}$/);
  assert.notEqual(a, b);
  const status = await adapter.probe(entry);
  assert.equal(status.quota, undefined);
  assert.doesNotMatch(JSON.stringify(status), secret);
  assert.equal(status.accounts?.find(row => row.accountId === a)?.quota?.tightestUsedPercent, 33);
  assert.deepEqual(status.accounts?.find(row => row.accountId === b)?.modelEfforts?.['only-'+b], ['low']);
  await mode('cli-out');
  const signedOut = await adapter.probe(entry);
  assert.equal(signedOut.available, true);
  assert.ok(!signedOut.models.some(model => model.id === 'only-cli'));
  assert.equal(signedOut.accounts?.find(row => row.accountId === b)?.signedIn, true);
  assert.equal(signedOut.accounts?.find(row => row.implicit)?.signedIn, false);
  await mode('read-error');
  const unconfirmed = await adapter.probe(entry);
  assert.equal(unconfirmed.accounts?.find(row => row.accountId === a)?.signedIn, undefined);
  assert.deepEqual(unconfirmed.accounts?.find(row => row.accountId === a)?.models, []);
  assert.doesNotMatch(JSON.stringify(unconfirmed), secret);
  await mode('no-identity');
  assert.equal((await adapter.probe(entry)).accounts?.find(row => row.accountId === a)?.signedIn, false);
  await mode('normal');
  const run = (accountId: string) => adapter.executeTurn({ ...turn, accountId, allowWrite: true });
  const results = await Promise.all([run(a), run(b), adapter.executeTurn(turn), adapter.probe(entry)]);
  assert.deepEqual(results.slice(0, 3).map((r: any) => r.response), ['executed '+a, 'executed '+b, 'executed cli']);
  assert.equal(new CodexAccounts(dir, () => command, () => {}).manage({ action: 'list' }).accounts.length, 2);
  for (const id of [a,b]) {
    const accountDir = join(root, id);
    assert.equal((await stat(join(accountDir, 'home'))).mode & 0o777, 0o700);
    assert.equal((await stat(join(accountDir, 'account.json'))).mode & 0o777, 0o600);
    const raw = await readFile(join(accountDir, 'account.json'), 'utf8');
    assert.doesNotMatch(raw, secret);
    assert.match(JSON.parse(raw).identity, /^[a-f0-9]{64}$/);
    const frames = (await events()).filter(e => e.id === id);
    for (const event of frames.filter(e => e.method === 'spawn')) {
      assert.equal(event.isolated, true);
      assert.equal(event.home, join(accountDir, 'home'));
      for (const required of ['CODEX_HOME', 'HOME', 'NO_PROXY', 'PATH', 'USERPROFILE', 'no_proxy']) {
        assert.ok(event.keys.includes(required), `missing required env key ${required}`);
      }
      assert.ok(
        event.keys.every((k: string) => !/^(?:OPENAI_|CHATGPT_|ANTHROPIC_|GEMINI_|CODEX_API_KEY|OPENCODE_)/i.test(k)
          && !/(?:^|_)(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_KEY|PASSWORD|CREDENTIALS?)$/i.test(k)),
        `credential env leaked: ${event.keys.join(', ')}`,
      );
    }
    assert.ok(frames.filter(e => e.method === 'account/read').every(e => e.refresh === false));
    const actual = frames.find(e => e.method === 'turn/start');
    assert.deepEqual(actual.sandbox, { type: 'workspaceWrite', writableRoots: [dir] });
    const processMethods = frames.filter(e => e.pid === actual.pid).map(e => e.method);
    for (const method of ['account/read','account/rateLimits/read','model/list']) assert.ok(processMethods.includes(method));
  }
  assert.ok((await events()).filter(e => e.id === 'cli' && e.method === 'spawn').every(e => e.inherited));
  await assert.rejects(createCodexAdapter().executeTurn({ ...turn, accountId: a }));
  await assert.rejects(adapter.executeTurn({ ...turn, accountId: a, cliModel: 'only-'+b }));
  await assert.rejects(adapter.executeTurn({ ...turn, accountId: a, cliEffort: 'low' }));
  for (const name of ['changed','switch','wrong-store','wrong-endpoint','model-error','no-identity','read-error','exhaust-'+a]) {
    await mode(name);
    await assert.rejects(run(a), (e: Error) => !secret.test(e.message));
  }
  assert.equal((await events()).filter(e => e.method === 'turn/start').length, 4);
  await mode('hold');
  const active = run(a);
  const cancelled = assert.rejects(active, /cancelled/);
  await until(events, frames => frames.filter(e => e.method === 'turn/start').length === 5);
  assert.equal(manager.manage({ action: 'list' }).accounts.find(row => row.accountId === a)?.busy, true);
  await call(route, { action: 'remove', accountId: a }, 409);
  await call(route, { action: 'setEnabled', accountId: a, enabled: false }, 409);
  controller.abort();
  await cancelled;
  await exited();
});

test('managed Codex exposes only fixed diagnostics and certifies just pre-prompt account rejections', async t => {
  const { adapter, route, mode, turn, events } = await fixture(t);
  await login(route);
  const [{ accountId }] = (await call(route, { action: 'list' })).accounts;
  for (const [scenario, code, submitted] of [
    ['no-identity', 'SIGNED_OUT', false], ['marker', 'QUOTA_EXHAUSTED', false],
    ['ambiguous', 'CODEX_IDENTITY_UNCONFIRMED', false], ['read-error', 'CODEX_IDENTITY_UNCONFIRMED', false],
    ['read-hang', 'CODEX_IDENTITY_TIMEOUT', false], ['model-error', 'CODEX_RPC_FAILED', false],
    ['changed', 'CODEX_IDENTITY_CHANGED', false], ['switch', 'CODEX_IDENTITY_CHANGED', false],
    ['hang', 'CODEX_TIMEOUT', false], ['bridge', 'CODEX_BRIDGE_UNAVAILABLE', false],
    ['bridge-lost', 'CODEX_TRANSPORT', false],
    ['dispatch-limit', 'QUOTA_EXHAUSTED', true], ['text-only', 'CODEX_TURN_FAILED', true],
    ['dispatch-lost', 'CODEX_TRANSPORT', true],
  ] as const) {
    await mode(scenario);
    const stream: unknown[] = [];
    let sending = 0;
    await assert.rejects(adapter.executeTurn({
      ...turn, accountId, timeoutMs: scenario.endsWith('hang') ? 750 : 5000,
      onPromptSending() { sending++; }, onEvent(event) { stream.push(event); },
      ...(scenario.startsWith('bridge') && { requiresMcpBridge: true, capabilityBridge: {
        serverName: 'dsh', toAcpMcpServer() { throw Error(); },
        toCodexServerConfig() { return { command: 'fake-bridge' }; },
      } }),
    }), (error: Error & { code?: string }) => {
      assert.equal(error.code, code, scenario);
      assert.doesNotMatch([error.stack, JSON.stringify(error), JSON.stringify(stream)].join(' '), secret);
      assert.equal(error.cause, undefined);
      if (scenario === 'no-identity' || scenario === 'marker') {
        assert.ok(error instanceof AccountModelUnsupportedError && error.beforePrompt);
        assert.equal(error.accountId, accountId);
        assert.equal(error.model, turn.cliModel);
      } else assert.ok(!(error instanceof AccountModelUnsupportedError));
      if (scenario === 'dispatch-limit') assert.ok(error instanceof LocalTurnFailure && error.source === 'upstream');
      return true;
    });
    assert.equal(sending, Number(submitted), scenario);
  }
  assert.equal((await events()).filter(e => e.method === 'turn/start').length, 3);
  await mode('dispatch-limit');
  await assert.rejects(adapter.executeTurn(turn), (err: Error) =>
    err instanceof LocalTurnFailure && err.code === 'QUOTA_EXHAUSTED' && !secret.test(err.message));
  await rm(turn.command);
  await assert.rejects(adapter.executeTurn({ ...turn, accountId }), (err: Error) =>
    err instanceof LocalTurnFailure && err.code === 'CODEX_START_FAILED' && !err.message.includes(turn.command));
});

async function runtimeFixture(t: TestContext) {
  const { command, mode, events, dir, mountHost } = await fixture(t);
  const routing = createDefaultRoutingConfig();
  const local = createDefaultLocalAgentsConfig();
  local.codexSessionStorage = 'shared';
  local.agents.codex.command = command;
  local.agents.agy.enabled = false;
  local.hostCapabilities = { ...createDefaultHostCapabilitiesConfig(), enabled: false };
  routing.localAgents = local;
  const h = await mountHost(routing);
  h.ctx.provide('permissionPresets', { current: () => 'auto' });
  const routes = new Map<string, Route>();
  h.ctx.provide('connection', {
    fetch: { register(route: Route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
  });
  const stateDir = join(dir, 'state');
  const reload = async () => { h.routerFiber = await h.ctx.plugin(plugin, { routing, stateDir }); };
  const isolation = t.mock.method(AcpSessionPool.prototype, 'canIsolateCodexAccounts', async () => true);
  await reload();
  const lead = await h.lead();
  // Keep the test project separate from the host's private account storage.
  const cwd = await mkdtemp(join(h.directory, 'project-'));
  const route = () => routes.get(path)!;
  assert.equal(route().auth, 'required');
  const delegate = (args: Record<string, unknown>) => h.tool<{
    runId: string; accountId?: string; threadId: string; response: string; continuationMode: string;
    evidence: { adapterEvidence: { codex: Record<string, string> } };
  }>(lead, 'local_agent_delegate', {
    prompt: 'Check fixture', category: 'deep', description: 'Codex offline', run_in_background: false,
    ...(!args.resume_run_id && { cwd }), ...args,
  });
  const status = async () => (await h.tool<{agents: LocalAgentStatus[]}>(lead, 'local_agent_status')).agents.find(a => a.id === 'codex')!;
  return { h, mode, events, reload, route, delegate, status };
}

test('Codex dispatch switches only on fresh unpinned sign-out and never replays a submitted prompt', async t => {
  const { route, delegate, mode, events } = await runtimeFixture(t);
  await login(route());
  await login(route());
  const request = { agent: 'codex', model: 'shared' };
  const starts = async () => (await events()).filter(e => e.method === 'turn/start').map(e => e.id);
  await mode('dispatch-ready');
  const first = await delegate({ ...request, refresh: true });
  assert.ok(first.accountId);
  // Discovery still has two healthy accounts. The execution process sees the sign-out.
  await mode('out-' + first.accountId);
  const next = await delegate(request);
  assert.ok(next.accountId && first.accountId !== next.accountId);
  assert.deepEqual(await starts(), [first.accountId, next.accountId]);
  // A normal dispatch must re-probe and see the restored implicit CLI.
  assert.equal((await delegate(request)).accountId, undefined);
  await mode('dispatch-ready');
  await delegate({ ...request, refresh: true });
  await mode('out-' + first.accountId);
  await assert.rejects(delegate({ ...request, account_id: first.accountId }), /SIGNED_OUT/);
  await assert.rejects(delegate({ resume_run_id: first.runId }));
  assert.equal((await starts()).length, 4);
  for (const [scenario, code] of [['dispatch-limit', 'QUOTA_EXHAUSTED'], ['dispatch-lost', 'CODEX_TRANSPORT']] as const) {
    await mode(scenario);
    const count = (await starts()).length;
    await assert.rejects(delegate({ ...request, refresh: true }), (error: Error) => {
      assert.doesNotMatch(error.message, secret);
      const { receipt } = JSON.parse(error.message);
      assert.equal(receipt.code, code);
      assert.equal(receipt.source, scenario === 'dispatch-limit' ? 'upstream' : 'host');
      return true;
    });
    assert.equal((await starts()).length, count + 1);
    if (scenario === 'dispatch-limit') {
      await mode('normal');
      assert.equal((await delegate(request)).accountId, undefined);
    }
  }
});

test('runtime owner route → discovery → common selection → real adapter → persisted resume never changes accounts', async t => {
  const { h, mode, events, reload, route, delegate, status } = await runtimeFixture(t);
  const before = await delegate({ agent: 'codex', model: 'shared' });
  assert.equal(before.accountId, undefined);
  assert.equal(before.response, 'executed cli');
  const autoArchived = (await events()).filter(e => e.method === 'thread/archive');
  assert.deepEqual(autoArchived.map(e => e.threadId), ['thread-cli']);
  await login(route());
  const a = (await call(route(), { action: 'list' })).accounts[0].accountId;
  const cli = { agent: 'codex', model: 'shared', account_id: 'codex-cli' };
  assert.equal((await delegate(cli)).accountId, undefined);
  const first = await delegate({ agent: 'codex', model: 'only-' + a });
  assert.equal(first.accountId, a);
  assert.equal(first.response, 'executed '+a);
  const turns = (await events()).filter(e => e.method === 'turn/start');
  const approval = turns[0].sandbox.type === 'externalSandbox'
    ? { approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' }
    : { approvalPolicy: 'never' };
  assert.deepEqual(before.evidence.adapterEvidence.codex, approval);
  assert.deepEqual(first.evidence.adapterEvidence.codex, approval);
  const implicit = await delegate({ agent: 'codex', model: 'shared' });
  assert.equal(implicit.accountId, undefined);
  await login(route());
  const b = (await call(route(), { action: 'list' })).accounts.find((r: any) => r.accountId !== a).accountId;
  const inventory = await status();
  assert.doesNotMatch(JSON.stringify(inventory), secret);
  assert.equal(inventory.accounts?.length, 3);
  assert.ok(inventory.manifest?.multiAccount);
  await assert.rejects(delegate({ agent: 'codex', model: 'only-'+a, account_id: b }), /does not advertise|unavailable/);
  const pinned = await delegate({ agent: 'codex', model: 'shared', account_id: b });
  assert.equal(pinned.response, 'executed '+b);
  await assert.rejects(delegate({ resume_run_id: first.runId, account_id: b }), /account/i);
  await call(route(), { action: 'rename', accountId: a, label: '工作' });
  assert.equal((await status()).accounts?.find(row => row.accountId === a)?.label, '工作');
  await h.unloadRouter();
  await reload();
  for (const run of [before, implicit, first, pinned]) {
    const result = await delegate({ resume_run_id: run.runId });
    assert.equal(result.accountId, run.accountId);
    assert.equal(result.response, run.response);
    assert.equal(result.continuationMode, 'resumed_thread');
    assert.deepEqual(result.evidence.adapterEvidence.codex, approval);
  }
  await mode('exhaust-cli');
  await assert.rejects(delegate({ resume_run_id: implicit.runId }), /account|exhausted/i);
  const next = await delegate({ agent: 'codex', model: 'shared' });
  assert.ok([a, b].includes(next.accountId));
  await mode('exhaust-'+a);
  await assert.rejects(delegate({ resume_run_id: first.runId }), /exhausted/i);
  await mode('normal');
  await call(route(), { action: 'setEnabled', accountId: a, enabled: false });
  assert.ok(!(await status()).accounts?.some(row => row.accountId === a));
  await assert.rejects(delegate({ resume_run_id: first.runId }));
  await call(route(), { action: 'setEnabled', accountId: a, enabled: true });
  assert.equal((await delegate({ resume_run_id: first.runId })).accountId, a);
  await call(route(), { action: 'remove', accountId: a });
  await assert.rejects(delegate({ resume_run_id: first.runId }));
  await assert.rejects(delegate({ agent: 'codex', account_id: a, model: 'shared' }));
  assert.equal((await delegate({ resume_run_id: pinned.runId })).accountId, b);
  const resumes = (await events()).filter(e => e.method === 'thread/resume');
  assert.equal(resumes.length, 6);
  assert.ok(resumes.every(e => e.threadId === 'thread-'+e.id));
  for (const event of (await events()).filter(e => ['thread/start', 'thread/resume', 'turn/start'].includes(e.method))) {
    assert.equal(event.approvalPolicy, approval.approvalPolicy);
    assert.equal(event.approvalsReviewer, approval.approvalsReviewer);
  }
  assert.doesNotMatch(JSON.stringify(h.ctx.logger.buffer.map(log => log.args.map(String))), secret);
  await call(route(), { action: 'setEnabled', accountId: b, enabled: false });
  assert.equal((await delegate(cli)).response, 'executed cli');
  assert.equal((await delegate({ resume_run_id: before.runId, account_id: 'codex-cli' })).accountId, undefined);
  await call(route(), { action: 'remove', accountId: b });
  assert.equal((await delegate(cli)).response, 'executed cli');
  await assert.rejects(delegate({ resume_run_id: pinned.runId, account_id: 'codex-cli' }), /account/);
  assert.equal(h.adapter.requests.length, 0);
});

test('login refuses a nested stateDir before spawning or creating any credential directory', async t => {
  const { command, events, mountHost } = await fixture(t);
  const routing = createDefaultRoutingConfig();
  const local = routing.localAgents = createDefaultLocalAgentsConfig();
  local.codexSessionStorage = 'shared';
  local.agents.codex.command = command;
  local.agents.agy.enabled = false;
  const h = await mountHost(routing);
  const routes = new Map<string, Route>();
  h.ctx.provide('connection', { fetch: { register(route: Route) { routes.set(route.path, route); return () => routes.delete(route.path); } } });
  await h.reloadRouter();
  const lead = await h.lead();
  const check = t.mock.method(AcpSessionPool.prototype, 'canIsolateCodexAccounts', async () => true);
  const result = await call(routes.get(path)!, { action: 'start' }, 409);
  assert.equal(result.error, 'unsafe_account_location');
  assert.match(result.message, /stateDir/);
  assert.ok(!result.message.includes(h.directory));
  assert.equal(check.mock.callCount(), 0);
  assert.deepEqual(await events(), []);
  await assert.rejects(stat(join(h.directory, 'routes', 'codex-accounts')), { code: 'ENOENT' });
  const original = await h.tool<{ response: string }>(lead, 'local_agent_delegate', {
    category: 'code-review', description: 'offline', prompt: 'check', agent: 'codex', model: 'shared', run_in_background: false,
  });
  assert.equal(original.response, 'executed cli');
});

test('image and priority eligibility come from the selected account and are rechecked on the managed connection', async t => {
  const { command, mode, dir, route, adapter, turn, events, mountHost } = await fixture(t);
  await login(route);
  const [{ accountId }] = (await call(route, { action: 'list' })).accounts;
  const image = join(dir, 'image.png');
  await writeFile(image, Buffer.from('iVBORw0KGgo=', 'base64'));
  const routing = createDefaultRoutingConfig();
  const local = routing.localAgents = createDefaultLocalAgentsConfig();
  local.codexSessionStorage = 'shared';
  local.agents.codex.command = command;
  local.agents.agy.enabled = false;
  const h = await mountHost(routing);
  h.routerFiber = await h.ctx.plugin(plugin, { routing, stateDir: dir });
  const lead = await h.lead();
  const delegate = (args: object) => h.tool<{ response: string; runId: string; fastApplied: boolean; accountId?: string }>(
    lead, 'local_agent_delegate', { category: 'code-review', description: 'offline', prompt: 'check',
      agent: 'codex', model: 'shared', fast: true, run_in_background: false, ...args });
  const images = { image_paths: [image] };
  for (const name of ['cli-vision', 'cli-vision-unknown', 'managed-vision', 'managed-vision-unknown']) {
    await mode(name);
    await h.tool(lead, 'local_agent_status', { refresh: true });
    const managed = name.startsWith('managed');
    const auto = await delegate(images);
    assert.equal(auto.accountId, managed ? accountId : undefined);
    assert.equal(auto.fastApplied, true);
    assert.equal((await events()).findLast(e => e.method === 'turn/start').tier, 'priority');
    const other = { account_id: managed ? 'codex-cli' : accountId };
    await assert.rejects(delegate({ ...images, ...other }), /image input/);
    const text = await delegate(other);
    assert.equal(text.fastApplied, name === 'managed-vision-unknown', 'legacy CLI without tier reporting retains its prior fast behavior');
    assert.equal((await events()).findLast(e => e.method === 'turn/start').tier, text.fastApplied ? 'priority' : undefined);
    const resumed = await delegate({ ...images, resume_run_id: auto.runId });
    assert.equal(resumed.accountId, auto.accountId);
    assert.equal(resumed.fastApplied, true);
    await assert.rejects(delegate({ ...images, resume_run_id: text.runId }), /image input/);
  }
  await mode('cli-vision-unknown');
  const count = (await events()).filter(e => e.method === 'turn/start').length;
  await assert.rejects(adapter.executeTurn({ ...turn, accountId, images: [{ mimeType: 'image/png', dataBase64: 'iVBORw0KGgo=' }] }));
  await assert.rejects(adapter.executeTurn({ ...turn, accountId, fastMode: true, modelSupportsFastTier: true }));
  assert.equal((await events()).filter(e => e.method === 'turn/start').length, count);
});

test('directory redirects, missing homes, linked state and full stores never select a substitute', async t => {
  const { adapter, route, command, turn, root, dir, manager, events } = await fixture(t);
  await symlink(dir, root);
  await call(route, { action: 'start' }, 409);
  await rm(root);
  await login(route);
  const [{ accountId }] = (await call(route, { action: 'list' })).accounts;
  const home = join(root, accountId, 'home');
  const run = () => adapter.executeTurn({ ...turn, accountId });
  await symlink(join(dir, 'mode'), join(home, 'auth.json'));
  await assert.rejects(run());
  await rm(home, { recursive: true });
  await assert.rejects(run());
  await symlink(dir, home);
  await assert.rejects(run());
  assert.equal((await adapter.probe({ command, enabled: true })).accounts?.find(a => a.accountId === accountId)?.signedIn, false);
  await call(route, { action: 'remove', accountId });
  await assert.rejects(run());
  assert.ok((await stat(command)).isFile());
  assert.ok(!(await events()).some(e => e.method === 'thread/start'));
  for (let i = 0; i < CODEX_ACCOUNT_LIMIT; ++i) manager.store.reserve();
  await call(route, { action: 'start' }, 409);
  assert.equal((await readdir(root)).length, CODEX_ACCOUNT_LIMIT);
});

test('installed DSH Connection rejects guests and releases the route and active login on unload',
  { skip: !process.env.DSH_INSTALL_DIR }, async t => {
    const { manager, mode, root, exited } = await fixture(t);
    const require = createRequire(join(process.env.DSH_INSTALL_DIR!, 'package.json'));
    const { Context } = require('@deepseek-ai/cordis');
    const { ConnectionAuthentication, HostConnectionService } = require('@deepseek-ai/dsh-client-connection');
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    await ctx.plugin(ConnectionAuthentication);
    let connection: any;
    await ctx.plugin({ inject: ['connection.authentication'], apply(scope: any) { connection = new HostConnectionService(scope, []); } });
    const plugin = await ctx.plugin({ apply(scope: any) { installCodexAccounts(scope, manager); } });
    const fetch = connection.createSharedFetchHandler('/api').fetch;
    const guest = connection.createPeer({ principal: { kind: 'guest' } });
    const owner = connection.browserPeer;
    await mode('wait');
    assert.equal((await fetch(request({ action: 'start' }), guest)).status, 403);
    await assert.rejects(stat(root), { code: 'ENOENT' });
    assert.equal((await fetch(request({ action: 'start' }), owner)).status, 200);
    await plugin.dispose();
    assert.equal((await fetch(request({ action: 'list' }), owner)).status, 404);
    assert.deepEqual(await readdir(root), []);
    await exited();
  });

test('managed session operations recheck the original identity and never fall back to the CLI account', async t => {
  const { command, controller, route, adapter, mode, events } = await fixture(t);
  await login(route);
  const [{ accountId }] = (await call(route, { action: 'list' })).accounts;
  const request = { command, accountId, signal: controller.signal, threadId: 'thread-' + accountId, name: 'new' };
  assert.deepEqual(await adapter.manageSession!({ ...request, action: 'sync' }), { name: 'named' });
  await adapter.manageSession!({ ...request, action: 'rename' });
  await adapter.manageSession!({ ...request, action: 'delete', nativeStorage: 'isolated' });
  await mode('changed');
  await assert.rejects(adapter.manageSession!({ ...request, action: 'rename' }));
  await call(route, { action: 'setEnabled', accountId, enabled: false });
  await assert.rejects(adapter.manageSession!({ ...request, action: 'sync' }));
  const operations = (await events()).filter(e => e.method?.startsWith('thread/'));
  assert.deepEqual(operations.map(e => e.method), ['thread/read', 'thread/read', 'thread/name/set', 'thread/delete']);
  assert.ok(operations.every(e => e.id === accountId && e.threadId === request.threadId));
});

test('CodexAccounts state machine: verifying phase, idempotent completeCallback, active() privacy, errorCode propagation, and non-cancel on start disconnect', async t => {
  const { createServer } = await import('node:http');
  const dir = await mkdtemp(join(process.cwd(), '.test-codex-state-machine-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let callbackHits = 0;
  let failNextCallback = true;
  const triggerFile = join(dir, 'trigger-complete');
  const modeFile = join(dir, 'mode');
  await writeFile(modeFile, 'oauth-ok');
  const callbackServer = createServer((req, res) => {
    callbackHits++;
    if (failNextCallback) {
      failNextCallback = false;
      req.socket.destroy();
      return;
    }
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    }, 60);
  });
  await new Promise<void>(resolve => callbackServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => callbackServer.close(() => resolve())));
  const port = (callbackServer.address() as { port: number }).port;
  const oauthState = 'state-verify-123';
  const authUrl = `https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_test&redirect_uri=${encodeURIComponent(`http://127.0.0.1:${port}/auth/callback`)}&state=${oauthState}`;

  const fakeCodex = join(dir, 'fake-codex.mjs');
  await writeFile(fakeCodex, `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';
const mode = () => fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const msg = JSON.parse(line);
  if (msg.id == null) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
  } else if (msg.method === 'config/read') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { config: {} } }) + '\\n');
  } else if (msg.method === 'account/login/start') {
    if (msg.params?.type === 'chatgpt') {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { type: 'chatgpt', loginId: 'login-o1', authUrl: ${JSON.stringify(authUrl)} } }) + '\\n');
      const poll = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(triggerFile)})) {
          clearInterval(poll);
          const m = mode();
          if (m === 'oauth-403') {
            process.stdout.write(JSON.stringify({ method: 'account/login/completed', params: { loginId: 'login-o1', success: false, error: 'HTTP 403 Cloudflare SECRET' } }) + '\\n');
          } else {
            process.stdout.write(JSON.stringify({ method: 'account/login/completed', params: { loginId: 'login-o1', success: true, error: null } }) + '\\n');
          }
        }
      }, 25);
    } else {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { type: 'chatgptDeviceCode', loginId: 'login-d1', userCode: 'DEVICE-77', verificationUrl: 'https://auth.openai.com/codex/device' } }) + '\\n');
    }
  } else if (msg.method === 'account/read') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: { requiresOpenaiAuth: true, account: { type: 'chatgpt', email: 'u@example.invalid' }, userId: 'u-1' } }) + '\\n');
  } else if (msg.method === 'account/login/cancel') {
    process.stdout.write(JSON.stringify({ id: msg.id, result: {} }) + '\\n');
  }
});
`, { mode: 0o755 });

  let changedCalls = 0;
  const manager = new CodexAccounts(dir, () => fakeCodex, () => { changedCalls++; }, 30_000);
  t.after(() => manager.dispose());
  const route = codexAccountRoute(manager);

  // 1. OAuth start -> disconnect start signal does not cancel -> active() returns oauth metadata.
  const startAbort = new AbortController();
  const started = await manager.start(startAbort.signal, 'isolated', 'oauth');
  assert.equal(started.method, 'oauth');
  startAbort.abort();
  await delay(40);
  assert.deepEqual(await call(route, { action: 'status', operationId: started.operationId }), {
    status: 'pending',
    phase: 'awaiting_auth',
  });
  const activeBeforeCb = await call(route, { action: 'active' });
  assert.deepEqual(activeBeforeCb, {
    active: {
      operationId: started.operationId,
      target: 'isolated',
      method: 'oauth',
      phase: 'awaiting_auth',
      expiresAt: started.expiresAt,
      authUrl,
      redirectUri: `http://127.0.0.1:${port}/auth/callback`,
    },
  });

  // 2. Failed loopback relay leaves callbackReceived=false so retry succeeds, and concurrent double-submit relays only once.
  const cbUrl = `http://localhost:${port}/auth/callback?code=code-1&state=${oauthState}`;
  const failedRelay = await call(route, { action: 'completeCallback', operationId: started.operationId, callbackUrl: cbUrl }, 409);
  assert.equal(failedRelay.error, 'network_error');
  assert.deepEqual(await call(route, { action: 'status', operationId: started.operationId }), {
    status: 'pending',
    phase: 'awaiting_auth',
  });
  const [firstCb, concurrentCb] = await Promise.all([
    call(route, { action: 'completeCallback', operationId: started.operationId, callbackUrl: cbUrl }),
    call(route, { action: 'completeCallback', operationId: started.operationId, callbackUrl: cbUrl }),
  ]);
  assert.deepEqual(firstCb, { status: 'pending', phase: 'verifying', callbackReceived: true });
  assert.deepEqual(concurrentCb, { status: 'pending', phase: 'verifying', callbackReceived: true });
  assert.equal(callbackHits, 2, 'One failed relay + one coalesced concurrent relay');

  const activeVerifying = await call(route, { action: 'active' });
  assert.equal(activeVerifying.active.phase, 'verifying');
  assert.equal(activeVerifying.active.callbackReceived, true);

  const secondCb = await call(route, { action: 'completeCallback', operationId: started.operationId, callbackUrl: cbUrl });
  assert.deepEqual(secondCb, { status: 'pending', phase: 'verifying', callbackReceived: true });
  assert.equal(callbackHits, 2, 'Idempotent completeCallback must not re-send loopback GET');

  // 3. Completing OAuth transitions cleanly to succeeded/completed and clears active().
  await writeFile(triggerFile, 'go');
  const finished = await until(
    () => call(route, { action: 'status', operationId: started.operationId }),
    v => v.status !== 'pending',
  );
  assert.deepEqual(finished, { status: 'succeeded', phase: 'completed', callbackReceived: true });
  assert.deepEqual(await call(route, { action: 'active' }), { active: null });
  assert.equal(changedCalls, 1);

  // 4. Async failure propagates structured errorCode without leaking raw error text.
  await rm(triggerFile, { force: true });
  await writeFile(modeFile, 'oauth-403');
  const startedFail = await call(route, { action: 'start', target: 'isolated', method: 'oauth' });
  await writeFile(triggerFile, 'go');
  const failed = await until(
    () => call(route, { action: 'status', operationId: startedFail.operationId }),
    v => v.status !== 'pending',
  );
  assert.deepEqual(failed, { status: 'failed', phase: 'completed', errorCode: 'network_forbidden' });

  // 5. Device code active() never stores or replays userCode.
  const deviceStarted = await call(route, { action: 'start', target: 'isolated', method: 'deviceCode' });
  assert.equal(deviceStarted.userCode, 'DEVICE-77');
  const activeDevice = await call(route, { action: 'active' });
  assert.deepEqual(activeDevice, {
    active: {
      operationId: deviceStarted.operationId,
      target: 'isolated',
      method: 'deviceCode',
      phase: 'awaiting_auth',
      expiresAt: deviceStarted.expiresAt,
    },
  });
  assert.ok(!('userCode' in activeDevice.active));
  await call(route, { action: 'cancel', operationId: deviceStarted.operationId });
});

test('managed Codex account adapter reflects live outer confinement on manifest and probe', async t => {
  const { manager } = await fixture(t);
  let confined = true;
  const adapter = createAccountCodexAdapter(manager, undefined, undefined, undefined, {
    canConfine: () => confined,
    async prepare(argv, spec) {
      return { argv: [...argv], cwd: spec.workspaceRoot, backend: 'bwrap', enforcement: 'full' };
    },
  });
  assert.equal(adapter.manifest.multiAccount, true);
  assert.equal(adapter.manifest.supportsAdditionalReadRoots, process.platform === 'linux');
  assert.equal((await adapter.probe({ enabled: false })).manifest?.supportsAdditionalReadRoots, process.platform === 'linux');
  confined = false;
  assert.equal(adapter.manifest.supportsAdditionalReadRoots, false);
  assert.equal((await adapter.probe({ enabled: false })).manifest?.supportsAdditionalReadRoots, false);
});
