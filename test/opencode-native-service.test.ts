import assert from 'node:assert/strict';
import { spawn as spawnChild, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { Agent, request } from 'node:http';
import { constants, existsSync, statSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { Duplex, PassThrough } from 'node:stream';
import { test } from 'node:test';
import { loginReplay } from '../src/adapter/engines/opencode/login-history.ts';
import { projectProviders } from '../src/adapter/engines/opencode/service-catalog.ts';
import { nativeSendMs } from '../src/core/opencode-native-text.ts';
import { OpenCodeFailure, openCodeMessage } from '../src/core/opencode.ts';
import { OPENCODE_LOGIN_PATH } from '../src/core/opencode-login.ts';
import { publicSnapshot, OPENCODE_PROVIDERS_PATH } from '../src/core/opencode-providers.ts';

const home = '/fixture';
const secret = 'X'.repeat(43);
const privateData = 'private-test-marker';
const model = (providerID: string, id = 'org/gemini:fast') => ({ id, providerID, modelID: id, enabled: true,
  capabilities: { input: ['text', 'image'], tools: true, reasoning: true, other: privateData },
  settings: { apiKey: privateData }, label: privateData });
const methods = [
  { type: 'credential', id: privateData, label: privateData, method: 'oauth' },
  { type: 'credential', id: privateData, label: privateData, method: 'key' },
  { type: 'credential', id: privateData, label: privateData, method: 'key' },
  { type: 'env', name: privateData },
];
const scope = (data: unknown[]) => ({ location: { directory: home }, data });
const info = { pid: 123, version: '2.5.1', paths: { secret: privateData }, hostname: privateData };
const integrations = ['google', 'google-ai-plan'].map((id, i) => ({ id, name: privateData, connections: i ? [] : methods }));
const providers = integrations.map(({ id }) => ({ id, integrationID: id, name: privateData, settings: { key: privateData } }));
const models = providers.map(({ id }) => model(id));
const payloads = [info, scope(integrations), scope(providers), scope(models)];
const action = { action: 'readProviders' };
const path = '/' + OPENCODE_PROVIDERS_PATH;
const lifetime = new AbortController().signal;
const lan = { origin: 'http://192.168.31.130:3080', host: '192.168.31.130:3080' };
const https = { origin: 'https://settings.test:8443', host: 'settings.test:8443' };
const origin = 'http://127.0.0.1:3080';
function post(body: unknown = action, url = 'http://dsh.internal' + path, headers = {}) {
  return new Request(url, { method: 'POST', headers: { origin, host: '127.0.0.1:3080',
    'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

// Only substitute the OS boundaries. Node's HTTP parser and keep-alive agent,
// the private temporary directory and the full service lifetime are real.
function fixture() {
  const uid = process.getuid?.() ?? 0;
  const state = {
    dirMode: 0o700, directoryOwner: uid,
    directories: new Map<string, { uid?: number; mode?: number; notDirectory?: boolean; link?: boolean; errno?: string }>(),
    mounts: new Map<string, string>(), paths: [] as string[], sent: [] as string[], sockets: 0, closeCount: 0,
    bodies: [...payloads] as unknown[], status: 200, type: 'application/json', extraHeader: '', hangAt: -1, postStatus: 200,
    version: '2.5.1', realStdio: false, child: undefined as ChildProcess | undefined,
    launches: 0, stops: 0, killed: 0, cwd: '', password: '', warm: 0, emptyPolls: 0, warming: false, postConnected: false,
    command: '/fixture/bin/opencode', url: 'http://127.0.0.1:8192', failure: '', warnings: [] as any[],
    beforePost: undefined as (() => void) | undefined, dirs: [] as string[],
  };
  let next = 50;
  const handles = new Map<number, string>();
  const fs = {
    async open(raw: string, flags: number) {
      assert.ok(flags & 0x200000 && flags & constants.O_NOFOLLOW && flags & constants.O_DIRECTORY);
      const p = raw.replace(/^\/proc\/self\/fd\/(\d+)/, (_, n) => handles.get(Number(n))!).replace(/^\/\//, '/');
      state.paths.push(p);
      if (p !== '/') assert.match(raw, /^\/proc\/self\/fd\/\d+\/[^/]+$/);
      const entry = state.directories.get(p);
      if (entry?.link || entry?.errno) throw new Error(privateData + ' ' + p);
      const fd = next++;
      handles.set(fd, p);
      return { fd, async close() { handles.delete(fd); },
        async stat() {
          return { uid: BigInt(entry?.uid ?? (p === '/' ? 0 : state.directoryOwner)), dev: 1n, ino: 2n,
            mode: BigInt(entry?.mode ?? (p.endsWith('/opencode') ? state.dirMode : 0o755)),
            isDirectory: () => !entry?.notDirectory };
        },
      };
    },
    async readFile(path: string) {
      const fd = /^\/proc\/self\/fdinfo\/(\d+)$/.exec(path)?.[1];
      const target = handles.get(Number(fd));
      assert.ok(target);
      return 'mnt_id:\t' + (state.mounts.get(target) ?? '10') + '\n';
    },
  };
  function spawn(file: string, args: string[], { cwd, env, stdio }: any) {
    assert.equal(file, '/proc/self/fd/3');
    assert.deepEqual(stdio, ['pipe','pipe','ignore',31]);
    assert.deepEqual(args, ['serve','--stdio','--hostname','127.0.0.1','--port','0']);
    assert.equal(statSync(cwd).mode & 0o777, 0o700);
    state.dirs.push(cwd);
    state.cwd = cwd;
    state.password = env.OPENCODE_SERVER_PASSWORD;
    assert.match(state.password, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(env, { HOME: cwd, PWD: cwd, TMPDIR: cwd, XDG_CONFIG_HOME: cwd, XDG_CACHE_HOME: cwd, XDG_STATE_HOME: cwd,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME, OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_SERVER_PASSWORD: state.password });
    state.launches++;
    state.warming = true;
    if (state.failure === 'no-pid') {
      writeFileSync(cwd + '/.service-bin', 'fixture');
      const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
      queueMicrotask(() => child.emit('error', new Error(privateData)));
      return child;
    }
    if (state.realStdio) {
      const child = spawnChild('/bin/sh', ['-c', `echo '{"url":"http://127.0.0.1:8192"}'; read line || exit 0`],
        { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] });
      state.bodies[0] = { ...info, pid: child.pid };
      state.child = child;
      return child;
    }
    const child = Object.assign(new EventEmitter(), {
      pid: info.pid, exitCode: null as number | null, signalCode: null, stdin: new PassThrough(), stdout: new PassThrough(),
      kill(signal: string) { assert.equal(signal, 'SIGKILL'); state.killed++; exit(); },
    });
    function exit() {
      if (child.exitCode !== null) return;
      child.exitCode = 17;
      child.emit('exit', 17);
      child.emit('close', 17);
    }
    child.stdin.on('finish', () => { state.stops++; if (state.failure !== 'ignore-end') exit(); });
    queueMicrotask(() => {
      if (state.failure === 'spawn_failed') child.emit('error', new Error(privateData));
      else if (state.failure === 'process_exited') exit();
      else if (state.failure !== 'startup_timeout') {
        child.stdout.write('{"url":');
        child.stdout.write(JSON.stringify(state.url) + '}\nignored\n');
      }
    });
    return child;
  }
  function connect(send: boolean) {
    state.sockets++;
    if (send) { state.postConnected = true; state.beforePost?.(); }
    const socket = Object.assign(new Duplex({
      read() {},
      write(chunk, _, callback) {
        const raw = String(chunk);
        assert.equal(raw.startsWith('POST '), send);
        assert.ok(raw.includes('Authorization: Basic ' + Buffer.from('opencode:' + state.password).toString('base64')));
        const warm = state.warming && raw.startsWith('GET /api/integration ');
        if (warm && ++state.warm > state.emptyPolls) state.warming = false;
        const index = state.sent.length;
        if (!warm) state.sent.push(raw);
        callback();
        if (index === state.hangAt) return;
        const value = warm ? scope(state.warming ? [] : integrations) : state.bodies[index];
        const body = JSON.stringify(value ?? null).replaceAll('"directory":"/fixture"', '"directory":' + JSON.stringify(state.cwd))
          .replaceAll(secret, state.password).replaceAll(Buffer.from('opencode:' + secret).toString('base64'),
            Buffer.from('opencode:' + state.password).toString('base64'));
        queueMicrotask(() => {
          socket.push('HTTP/1.1 ' + (send ? state.postStatus : state.status) + ' fixture\r\nContent-Type: ' + state.type +
            '\r\nConnection: ' + (send ? 'close' : 'keep-alive') + '\r\n' + state.extraHeader +
            'Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
          if (send) socket.push(null);
        });
      },
    }), { setKeepAlive() {}, setTimeout() {}, ref() {}, unref() {} });
    socket.on('close', () => state.closeCount++);
    return socket;
  }
  return { state, fs, handles, spawn, connect };
}
let mock = fixture();
const slot = Symbol.for('octopus.synthetic.service');
Reflect.set(globalThis, slot, {
  open: (...args: Parameters<typeof mock.fs.open>) => mock.fs.open(...args),
  readFile: (path: string) => mock.fs.readFile(path),
  spawn: (...args: Parameters<typeof mock.spawn>) => mock.spawn(...args),
  async snapshotServiceCli(command: string) {
    assert.equal(command, mock.state.command);
    if (mock.state.failure === 'binary_unverified') throw new Error(privateData);
    if (mock.state.failure === 'swap-data') mock.state.dirMode = 0o777;
    return { file: { fd: 31, async close() {} }, version: mock.state.version };
  },
  Agent: class extends Agent {
    createConnection() { return mock.connect(false); }
  },
  request(options: any) {
    assert.deepEqual([options.host, options.port, options.family], ['127.0.0.1',8192,4]);
    if (options.method === 'GET') {
      assert.equal(options.agent.maxSockets, 4);
      assert.equal(options.agent.keepAliveMsecs, 4000);
      return request(options);
    }
    assert.equal(options.agent, false);
    return request({ ...options, agent: undefined, createConnection: () => mock.connect(true) });
  },
});
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const caller = context.parentURL ?? '';
    const use = (names: string, extra = '') => ({ shortCircuit: true, url: 'data:text/javascript,' +
      encodeURIComponent(extra + 'export const {' + names + '}=globalThis[Symbol.for("octopus.synthetic.service")]') });
    if (caller.endsWith('/opencode/workspace.ts') && specifier === 'node:fs/promises')
      return use('readFile', 'export * from "node:fs/promises";');
    if (caller.endsWith('/opencode/native-directory.ts') && specifier === 'node:fs/promises') return use('open');
    if (caller.endsWith('/opencode/managed-service.ts') && specifier === './pinned-cli.ts') return use('snapshotServiceCli');
    if (caller.endsWith('/opencode/managed-service.ts') && specifier === 'node:child_process') return use('spawn');
    if (/opencode\/(managed-service|service-http)\.ts$/.test(caller) && specifier === 'node:http') return use('Agent,request');
    return next(specifier, context);
  },
});
const { createManagedService } = await import('../src/adapter/engines/opencode/managed-service.ts');
const { readNativeProviders, readLoginHistory } = await import('../src/adapter/engines/opencode/native-service.ts');
const { openNativeDirectory } = await import('../src/adapter/engines/opencode/native-directory.ts');
const { createNativeLogin } = await import('../src/adapter/engines/opencode/native-login.ts');
const { openCodeLoginRoute, openCodeProviderRoute } = await import('../src/adapter/dsh/opencode-account-route.ts');
hooks.deregister();
Reflect.deleteProperty(globalThis, slot);
const linux = { skip: process.platform !== 'linux' || process.arch !== 'x64' };
const saved = Object.freeze({ enabled:true });
const enabled = () => saved;
const instances: { dispose(): void }[] = [];
const directories: string[][] = [];
function manager(options = {}) {
  const { state } = mock;
  const service = createManagedService(() => state.command, { warn: event => state.warnings.push(event), ...options });
  instances.push(service);
  directories.push(state.dirs);
  return service;
}
const route = (service = manager(), policy: () => object | undefined = enabled, signal = lifetime) =>
  openCodeProviderRoute(signal, undefined, policy, service);
const nativeTest = (name: string, run: (t: import('node:test').TestContext) => Promise<void>) => test(name, linux, async t => {
  const old = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = '/fixture/.local/share';
  // The in-memory streams, unlike child stdio, do not keep timeout tests alive.
  const keepAlive = setInterval(() => {}, 5000);
  t.after(async () => {
    clearInterval(keepAlive);
    if (old === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = old;
    for (const service of instances.splice(0)) service.dispose();
    const dirs = directories.splice(0).flat();
    await t.waitFor(() => assert.ok(!dirs.some(path => existsSync(path))));
  });
  mock = fixture();
  await run(t);
});

nativeTest('explicit owner read uses a single authenticated keep-alive connection and projects just the provider catalog', async () => {
  const { state, handles } = mock;
  const response = await route().fetch(post());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(handles.size, 0);
  assert.equal(state.sockets, 1);
  assert.deepEqual(state.sent.map(s => s.split('\r\n')[0]), ['info', 'integration', 'provider', 'model'].map(p => 'GET /api/' + p + ' HTTP/1.1'));
  for (const s of state.sent) {
    assert.ok(s.includes('Authorization: Basic ' + Buffer.from('opencode:' + state.password).toString('base64')));
    assert.doesNotMatch(s, /directory|workspace|proxy|cookie/i);
  }
  const text = await response.text();
  assert.doesNotMatch(text, /fixture|private|settings|token|credential|password|paths|hostname|XXX|label|apiKey/);
  const result = JSON.parse(text);
  assert.deepEqual(result, { partial: false, textEnabled: true, sources: ['google', 'google-ai-plan'].map((id, i) => ({
    integration: id, oauth: i ? 0 : 1, keys: i ? 0 : 2, env: i ? 0 : 1, providers: [id],
    models: [{ ref: id + '/org/gemini:fast', text: true, image: true, tools: true, reasoning: true, enabled: true }],
  })) });
});

nativeTest('one verified provider read updates all signed-in choices without another probe or exporting the join', async () => {
  const login = createNativeLogin(() => 'fixture', () => false, undefined, manager());
  const handler = openCodeProviderRoute(lifetime, login.providerReader(readNativeProviders(login.managed)), enabled, login.managed);
  const service = [info, scope([{ id: 'private-source', connections: [methods[0]] }]),
    scope(['first', 'second'].map(id => ({ id, integrationID: 'private-source' }))),
    scope([['first', 'same'], ['second', 'same'], ['second', 'reserved']].map(([provider, id]) => ({
      ...model(provider!, id), type: 'chat', status: 'active', capabilities: { input: ['text'], output: ['text'], tools: true },
    })))];
  mock.state.bodies = [...service, info, scope([{ id: 'builtin', connections: [] }]), scope([]), scope([])];
  assert.equal((await handler.fetch(post())).status, 200);
  assert.deepEqual(await login.status(), { enabled: true, providers: ['first', 'second'], models: ['first/same', 'second/same', 'second/reserved'] });
  assert.equal(mock.state.sent.length, 4);
  assert.equal((await handler.fetch(post())).status, 200);
  assert.deepEqual((await login.status()).models, []);
  assert.equal(mock.state.sent.length, 8);
});

nativeTest('native data requires a trusted path and a same-mount private ancestor for 0775', async () => {
  const uid = 1234;
  const key = 'XDG_DATA_HOME';
  const root = home + '/.local/share';
  const leaf = root + '/opencode';
  const code = 'opencode_data_directory';
  const check = async (allowed: boolean) => {
    mock.state.directoryOwner = uid;
    const opened = openNativeDirectory('data', home, uid, lifetime);
    if (allowed) {
      const result = await opened;
      await result.directory.close();
      assert.equal(result.privateMount, mock.state.dirMode & 0o020 ? '10' : undefined);
    } else await assert.rejects(opened, error => {
      assert.ok(error instanceof OpenCodeFailure);
      assert.equal(error.code, code);
      assert.equal(error.message, openCodeMessage(code));
      return true;
    });
    assert.equal(mock.handles.size, 0);
  };
  assert.match(openCodeMessage(code, true), /数据目录/);
  assert.match(openCodeMessage(code), /data directory/);
  delete process.env[key];
  mock = fixture();
  const { directories, mounts } = mock.state;
  await check(true); // 0700 needs no private parent.
  assert.equal(mock.state.paths.at(-1), leaf);
  for (const mode of [0o711, 0o750, 0o751, 0o755]) {
    mock.state.dirMode = mode;
    await check(true);
  }
  for (const mode of [0o1700, 0o2750, 0o4755]) {
    mock.state.dirMode = mode;
    await check(true);
  }
  for (const mode of [0o770, 0o775]) {
    mock.state.dirMode = mode;
    await check(false);
  }
  for (const entry of [{ mode: 0o750 }, { mode: 0o1700 }, { mode: 0o700, uid: 0 }]) {
    directories.set(root, entry);
    await check(false);
  }
  directories.set(root, { mode: 0o700 });
  for (const mode of [0o750, 0o755, 0o770, 0o775]) {
    mock.state.dirMode = mode;
    await check(true);
  }
  directories.set(leaf, { uid: 0 });
  await check(false);
  for (const mode of [0o777, 0o772, 0o675, 0o1775, 0o2775, 0o4775]) {
    directories.set(leaf, { mode });
    await check(false);
  }
  directories.delete(leaf);
  for (const path of ['/', home, home + '/.local', leaf]) {
    for (const entry of [{ mode: 0o775 }, { uid: 999 }, { link: true }, { notDirectory: true }]) {
      if (path === leaf && entry.mode === 0o775) continue;
      directories.set(path, entry);
      await check(false);
      directories.delete(path);
    }
  }
  for (const id of ['', '11']) {
    mounts.set(leaf, id);
    await check(false);
  }
  mounts.clear();
  directories.clear();
  directories.set(home, { mode: 0o700 });
  await check(true); // A private ancestor need not be the immediate parent.
  mounts.set(home + '/.local', '11');
  await check(false);
  directories.set(root, { mode: 0o700 });
  await check(true); // A new barrier can establish protection again.
  mounts.set(root, '');
  await check(false);
  for (const mode of [0o700, 0o750, 0o755]) {
    mock.state.dirMode = mode;
    await check(true); // No private mount evidence required.
  }
  mock = fixture();
  mock.state.dirMode = 0o775;
  mock.state.directories.set('/tmp', { uid: 0, mode: 0o1777 });
  process.env[key] = '/tmp/tree';
  await check(false);
  mock.state.directories.set('/tmp/tree', { mode: 0o700 });
  await check(true);
  mock.state.directories.set('/tmp', { uid: 0, mode: 0o777 });
  await check(false);
  for (const bad of ['relative', '/a/../b', '/a/./b', '/a//b', '/a\nb', '/a'.repeat(65)]) {
    process.env[key] = bad;
    mock.state.paths.length = 0;
    await check(false);
    assert.deepEqual(mock.state.paths, []);
  }
  delete process.env[key];
  await assert.rejects(openNativeDirectory('data', home + '/../escape', uid, lifetime), { code });
  await assert.rejects(openNativeDirectory('data', home + '\0suffix', uid, lifetime), { code });
});

test('providers require a same-origin owner POST over HTTP or HTTPS, independent of the DSH listener', async () => {
  let reads = 0;
  const read = async () => { reads++; return { partial: false, sources: [] }; };
  const handler = openCodeProviderRoute(lifetime, read);
  assert.deepEqual([handler.auth, handler.methods, handler.path], ['required', ['POST'], path]);
  for (const request of [new Request(origin + path), post({}), post({ action: 'list' }), post({ action: 'readProviders', authorize: true }),
    post({ ...action, authorize: 1 }), post({ ...action, url: origin }), post({ ...action, directory: '/' }),
    post(action, origin + path + '?x=1'), post(action, origin + path, { 'sec-fetch-site': 'cross-site' }),
    post(action, origin + path, { host: 'other.test' }), post(action, origin + path, { origin: '' }),
    post(action, undefined, { 'content-type': 'text/plain' }), post(action, undefined, { 'content-length': '1025' }),
    post(action, lan.origin + path, https), post(action, undefined, { ...lan, origin: 'http://user:pass@' + lan.host }),
    post(action, undefined, { ...lan, origin: 'http://' + lan.host + '/' }),
    post(action, undefined, { ...lan, origin: 'ftp://' + lan.host }),
    post(action, undefined, { ...lan, host: 'other.test', forwarded: 'host=' + lan.host, 'x-forwarded-host': lan.host }),
    post(action, undefined, { ...lan, origin: '', 'x-forwarded-proto': 'https' })])
    assert.ok([400, 403].includes((await handler.fetch(request)).status));
  for (const target of [origin + path, 'http://dsh.internal' + path]) {
    const missingHost = post(action, target);
    missingHost.headers.delete('host');
    assert.equal((await handler.fetch(missingHost)).status, 403);
  }
  assert.equal(reads, 0);
  for (const page of [lan, https, { origin, host: new URL(origin).host }]) {
    for (const target of ['http://dsh.internal', page.origin]) {
      const response = await handler.fetch(post(action, target + path, { ...page, 'sec-fetch-site': 'same-origin' }));
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { partial: false, textEnabled: false, sources: [] });
    }
  }
  assert.equal(reads, 6);
});

test('a read in flight is never shared and unloading invalidates even a late success', async t => {
  const pending = Promise.withResolvers<void>();
  let reads = 0;
  const controller = new AbortController();
  const handler = openCodeProviderRoute(controller.signal, async () => {
    reads++;
    await pending.promise;
    return { partial: false, sources: [] };
  });
  const task = handler.fetch(post());
  await t.waitFor(() => assert.equal(reads, 1));
  assert.equal((await handler.fetch(post())).status, 409);
  controller.abort();
  pending.resolve();
  assert.equal((await task).status, 409);
  assert.equal((await handler.fetch(post())).status, 409);
  assert.equal(reads, 1);
});

test('show standalone catalogs but not unused sign-in options or guessed account links', () => {
  const sources = [{ id: 'unused', connections: [] }, { id: 'standalone', connections: [] }, ...integrations];
  const snapshot = projectProviders(sources, [{ id: 'standalone', settings: { apiKey: privateData } }], [model('standalone')]);
  assert.equal(snapshot.partial, false);
  assert.deepEqual(snapshot.sources.map(s => s.integration), ['google', 'standalone']);
  assert.equal(snapshot.sources[1]!.models[0]!.ref, 'standalone/org/gemini:fast');
  assert.equal(snapshot.sources[1]!.keys, 0);
  assert.ok(!JSON.stringify(snapshot).includes(privateData));
  const ambiguous = projectProviders(sources, [{ id: 'google' }], [model('google')]);
  assert.equal(ambiguous.partial, true);
  assert.deepEqual(ambiguous.sources[0]!.models, []);
});

test('projection only joins explicit integration IDs, rejects ambiguity and drops sensitive fields at both boundaries', () => {
  const snapshot = projectProviders(integrations, [{ id: 'alias', integrationID: 'google' }], [
    model('alias'), model('orphan'), model('alias', 'sk-test-secret'), model('alias', '/private/file'),
    { ...model('alias', 'disabled'), enabled: false, capabilities: { tools: 'true' } },
  ]);
  assert.equal(snapshot.partial, true);
  assert.equal(snapshot.sources[0]!.keys, 2);
  assert.deepEqual(snapshot.sources[0]!.models.map(m => m.ref), ['alias/org/gemini:fast', 'alias/disabled']);
  assert.equal(snapshot.sources[0]!.models[1]!.tools, false);
  assert.throws(() => projectProviders(integrations, providers, [...models, ...models]));
  assert.throws(() => projectProviders(integrations, [...providers, ...providers], models));
  assert.throws(() => projectProviders([...integrations, ...integrations], providers, models));
  const tainted = JSON.parse(JSON.stringify(snapshot));
  Object.assign(tainted.sources[0], { settings: privateData, label: privateData, token: privateData });
  assert.deepEqual(publicSnapshot(tainted), snapshot);
  tainted.sources[0].models[0].ref = 'other/model';
  assert.throws(() => publicSnapshot(tainted));
});

// Independent synthetic projection of the four 2.5.1 offline witnesses.
const witnesses = [
  { id:'google', name:'Google', pkg:'@opencode/ai/providers/google/interactions',
    root:'https://generativelanguage.googleapis.com/v1beta', model:'gemini-4-neon', compatibility:{supportsSystemUpdates:true} },
  { id:'deepseek', name:'DeepSeek', pkg:'@opencode/ai/providers/deepseek', root:'https://api.deepseek.com',
    model:'deepseek-v4-pro', compatibility:{reasoningField:'reasoning_content',maxTokensField:'max_tokens'} },
  { id:'groq', name:'Groq', pkg:'@opencode/ai/providers/groq', root:'https://api.groq.com/openai/v1', model:'openai/gpt-oss-120b' },
  { id:'mistral', name:'Mistral', pkg:'@opencode/ai/providers/mistral', root:'https://api.mistral.ai/v1', model:'zai-glm-5-4' },
];
const prompt = '  Summarize the following text.\n只处理这段文字。  ';
const connection = { type:'credential', method:'key', id:privateData, label:'fixture-private-label' };
function catalog({id, name, pkg, root, model, compatibility}: typeof witnesses[number]) {
  const integration = { id, name, methods:[{type:'key', ...(id === 'google' && { label:'Gemini API key' })},
    {type:'env',names:[id.toUpperCase() + '_API_KEY']}], connections:[connection] };
  const provider = { id, integrationID:id, name, activation:'auto', package:pkg, settings:{baseURL:root} };
  const chat = { id:model, modelID:model, providerID:id, name:model, enabled:true, type:'chat', status:'active',
    package:pkg, settings:{baseURL:root}, family:'text', cost:[], limit:{context:128000}, time:{},
    capabilities:{input:['text','image'],output:['text'],tools:true}, variants:[{id:'fast',settings:{reasoningEffort:'low'}}],
    ...(compatibility && { compatibility }) };
  return { ref:id+'/'+model, integration, provider, chat, responses:[info, scope([integration]), scope([provider]), scope([chat])] };
}
const {ref,integration,provider,chat,responses:google} = catalog(witnesses[0]!);
const success = { data:{ text:'Offline answer 一次' } };
const outbound = () => mock.state.sent.filter(s => s.startsWith('POST '));

async function prepareTask(handler = route(), text = prompt, witness = witnesses[0]!, headers = {}) {
  const { ref, responses } = catalog(witness);
  mock.state.bodies = [...responses, ...responses, success];
  const snapshot = await (await handler.fetch(post(action, undefined, headers))).json();
  assert.doesNotMatch(JSON.stringify(snapshot), /private-test|generativelanguage|settings|password|ticket|accountId/);
  assert.equal(snapshot.textEnabled, true);
  const offer = snapshot.sources[0].models[0].textOffer;
  assert.match(offer, /^[a-f0-9]{48}$/);
  const review = {action:'prepareText', model:ref, offer, prompt:text, review:true};
  const reply = await handler.fetch(post(review, undefined, headers));
  assert.equal(reply.status, 200);
  const {ticket, model, expiresAt} = await reply.json();
  assert.equal(model, ref);
  assert.match(ticket, /^[a-f0-9]{48}$/);
  assert.notEqual(ticket, offer);
  assert.ok(expiresAt > Date.now() && expiresAt <= Date.now() + 60_000);
  assert.equal(mock.state.sent.length, 4);
  const send = { action:'sendText', ticket, model:ref, prompt:text, confirmSend:true, allowRetries:true, acceptMultipleCharges:true };
  return { handler, review, send };
}

nativeTest('LAN HTTP and HTTPS text tickets stay bound to the reviewing origin and a verified loopback service', async () => {
  for (const page of [lan, https]) {
    mock = fixture();
    const { handler, review, send } = await prepareTask(route(), prompt, witnesses[0]!, page);
    const other = page === lan ? https : lan;
    assert.equal((await handler.fetch(post(review, undefined, other))).status, 409);
    assert.equal((await handler.fetch(post(send, undefined, other))).status, 409);
    assert.equal(outbound().length, 0);
    const result = await handler.fetch(post(send, undefined, page));
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), success.data);
    assert.equal(mock.state.sockets, 2);
    assert.equal(outbound().length, 1);
  }
});

nativeTest('a separate owner confirmation sends the exact text once through the reverified native service', async () => {
  const { handler, send, review } = await prepareTask();
  const { state, handles } = mock;
  // Selection of the current API key belongs to OpenCode.
  state.bodies[5] = scope([{...integration, connections:[{...connection, id:'other-key'}]}]);
  const [first, second] = await Promise.all([handler.fetch(post(send)), handler.fetch(post(send))]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 409);
  assert.deepEqual(await first.json(), { text:success.data.text });
  assert.equal(first.headers.get('cache-control'), 'no-store');
  assert.equal((await handler.fetch(post(send))).status, 409);
  assert.equal((await handler.fetch(post(review))).status, 409);
  assert.equal(state.sockets, 2);
  assert.equal(handles.size, 0);
  assert.equal(outbound().length, 1);
  const [header, body] = outbound()[0]!.split('\r\n\r\n');
  assert.match(header!, /^POST \/api\/experimental\/generate\/text HTTP\/1.1/);
  assert.match(header!, /Content-Type: application\/json/i);
  assert.doesNotMatch(header!, /cookie|proxy|directory|workspace|model|key/i);
  assert.deepEqual(JSON.parse(body!), {model:{providerID:'google',id:chat.id},prompt});
  assert.ok(!state.sent.slice(0,8).some(s => /Summarize|ticket|private-test/.test(s)));
  assert.ok(!state.paths.some(p => /auth\.json|opencode\.json|\.db/.test(p)));
});

nativeTest('no generation without a matching owner, fresh view, exact review and all three confirmations', async t => {
  const { handler, review, send } = await prepareTask();
  for (const key of ['confirmSend','allowRetries','acceptMultipleCharges']) {
    for (const value of [false, undefined, 1, 'true'])
      assert.equal((await handler.fetch(post({...send,[key]:value}))).status, 400);
  }
  for (const extra of [{accountId:'a'}, {url:origin}, {headers:{}}, {tools:[]}, {location:{}}, {variant:'x'},
    {prompt:' '}, {prompt:'a'.repeat(4001)}, {prompt:'x\0'}, {prompt:'sk-test-privatekey'}, {prompt:{text:prompt}},
    {model:'custom/gemini-2.5-flash'}, {model:'google-ai-plan/gemini-2.5-flash'}]) {
    for (const body of [review, send]) assert.equal((await handler.fetch(post({...body,...extra}))).status, 400);
  }
  assert.equal((await handler.fetch(post({...review,review:false}))).status, 400);
  assert.equal((await handler.fetch(post({...review,model:'google/gemini-other'}))).status, 409);
  assert.equal((await handler.fetch(post({...send,ticket:review.offer}))).status, 409);
  assert.equal((await route().fetch(post(send))).status, 409);
  assert.equal((await handler.fetch(post(send,undefined,{origin:'http://localhost:3080',host:'localhost:3080'}))).status, 409);
  assert.equal((await handler.fetch(post(send,undefined,{'sec-fetch-site':'cross-site'}))).status, 403);
  const now = Date.now();
  t.mock.method(Date,'now',()=>now+60_001);
  assert.equal((await handler.fetch(post(send))).status, 409);
  assert.equal(mock.state.sent.length, 4);
  assert.deepEqual(outbound(), []);
});

nativeTest('edited prompts or models consume the ticket and cannot be repaired into a replay', async () => {
  for (const patch of [{ prompt:prompt.trim() }, {model:'google/gemini-2.5-pro'}]) {
    mock = fixture();
    const {handler, send} = await prepareTask();
    assert.equal((await handler.fetch(post({...send,...patch}))).status, 409);
    assert.equal((await handler.fetch(post(send))).status, 409);
    assert.equal(mock.state.sent.length, 4);
  }
});

nativeTest('a new review supersedes the previous ticket and expiry is checked again at the final socket', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => mock.state.postConnected ? now + 60_000 : now);
  const {handler,review,send} = await prepareTask();
  const next = await (await handler.fetch(post(review))).json();
  assert.notEqual(next.ticket, send.ticket);
  assert.equal((await handler.fetch(post(send))).status, 409);
  assert.equal(mock.state.sent.length, 4);
  assert.equal((await handler.fetch(post({...send, ticket:next.ticket}))).status, 409);
  assert.equal(mock.state.sockets, 2);
  assert.equal(outbound().length, 0);
});

nativeTest('a fresh catalog invalidates both the previous review and its offer', async () => {
  const {handler,review,send} = await prepareTask();
  const result = await (await handler.fetch(post())).json();
  assert.notEqual(result.sources[0].models[0].textOffer, review.offer);
  assert.equal((await handler.fetch(post(review))).status, 409);
  assert.equal((await handler.fetch(post(send))).status, 409);
  assert.equal(mock.state.sent.length, 8);
  assert.equal(outbound().length, 0);
});

nativeTest('same-name AI Plan and Google key require an exact offer, including after loss and recovery of the key', async () => {
  const plan = 'google-ai-plan';
  const oauth = {...connection, id:'private-plan-login', method:'oauth'};
  const planIntegration = {...integration, id:plan, methods:[{type:'oauth'}], connections:[oauth]};
  const planProvider = {...provider, id:plan, integrationID:plan};
  const planChat = {...chat, providerID:plan};
  const both = [info, scope([planIntegration,integration]), scope([planProvider,provider]), scope([planChat,chat])];
  const onlyPlan = [info, scope([planIntegration]), scope([planProvider]), scope([planChat])];
  const mixed = [info, scope([planIntegration,{...integration,connections:[connection,oauth]}]), ...both.slice(2)];
  for (const changed of [onlyPlan, mixed]) {
    mock = fixture();
    const handler = route();
    mock.state.bodies = [...both, ...changed, ...changed, ...both, ...both, success];
    const readOffers = async () => {
      const data = await (await handler.fetch(post())).json();
      assert.doesNotMatch(JSON.stringify(data), /private|credential|settings|ticket/);
      const rows = data.sources.flatMap((s:any) => s.models);
      assert.ok(rows.some((m:any) => m.ref === plan + '/' + chat.id && !m.textOffer));
      return rows.filter((m:any) => m.textOffer);
    };
    const offers = await readOffers();
    assert.deepEqual(offers.map((m:any) => m.ref), [ref]);
    const review = {action:'prepareText', model:ref, prompt, offer:offers[0].textOffer, review:true};
    const {ticket} = await (await handler.fetch(post(review))).json();
    const send = {action:'sendText', model:ref, prompt, ticket, confirmSend:true, allowRetries:true, acceptMultipleCharges:true};
    for (const body of [review, send])
      assert.equal((await handler.fetch(post({...body,model:plan+'/'+chat.id}))).status,400);
    assert.equal(mock.state.sent.length,4);
    const denied = await handler.fetch(post(send));
    assert.equal(denied.status,409);
    assert.deepEqual(await denied.json(),{error:'text_unavailable'});
    assert.deepEqual(await readOffers(),[]);
    const [restored] = await readOffers();
    assert.notEqual(restored.textOffer,review.offer);
    assert.equal((await handler.fetch(post(review))).status,409);
    assert.equal((await handler.fetch(post(send))).status,409);
    assert.deepEqual(outbound(),[]);
    const fresh = await (await handler.fetch(post({...review,offer:restored.textOffer}))).json();
    assert.equal((await handler.fetch(post({...send,ticket:fresh.ticket}))).status,200);
    assert.equal(outbound().length,1);
    assert.deepEqual(JSON.parse(outbound()[0]!.split('\r\n\r\n')[1]!),{model:{providerID:'google',id:chat.id},prompt});
  }
});

nativeTest('custom, missing, disabled, needs_auth, OAuth, environment, plugin and override rows never authorize sending', async () => {
  const mutations: [number, unknown][] = [
    [1,scope([])], [1,scope([{...integration, connections:[]}])],
    [1,scope([{...integration, methods:[{type:'external'}]}])], [1,scope([{...integration,status:{needs_auth:true}}])],
    [1,scope([integration,integration])], [2,scope([provider,provider])], [3,scope([chat,chat])],
    ...[[{...connection,method:'oauth'}], [{type:'env'}], [connection,{type:'env'}], [connection,connection],
      [{...connection,type:'external'}], [{...connection,method:'unknown'}],
      [{...connection,id:''}], [{...connection,status:'needs_auth'}], [{...connection,plugin:'extra'}]].map(connections =>
      [1,scope([{...integration,connections}])] as [number,unknown]),
    ...[{activation:'enabled'}, {activation:undefined}, {package:'@opencode/ai/providers/google'},
      {integrationID:undefined}, {integrationID:'other'}, {enabled:false}, {status:'needs_auth'}, {source:'custom'},
      {plugin:'extra'}, {settings:{headers:{}}}, {settings:{baseURL:'https://other.example'}}].map(patch =>
      [2,scope([{...provider,...patch}])] as [number,unknown]),
    ...[{status:undefined}, {status:'needs_auth'}, {status:'inactive'}, {enabled:false}, {modelID:'alias'},
      {compatibility:{supportsSystemUpdates:true, headers:{}}}, {package:'@opencode/ai/providers/google'}, {type:'embedding'}, {package:'@opencode/ai/providers/openai-compatible'},
      {settings:{}}, {settings:{baseURL:'https://other.example'}}, {settings:{...chat.settings,apiKey:privateData}},
      {settings:{...chat.settings,headers:{}}}, {variants:[{id:'fast',settings:{headers:{}}}]}, {capabilities:{input:['image']}},
      {capabilities:{input:['text'],output:['text','image']}}, {request:{}}].map(patch =>
      [3,scope([{...chat,...patch}])] as [number,unknown]),
  ];
  for (const [index, body] of mutations) {
    mock = fixture();
    mock.state.bodies = [...google];
    mock.state.bodies[index] = body;
    const listing = await route().fetch(post());
    assert.doesNotMatch(await listing.text(), /textOffer|private-test/);
    mock = fixture();
    const {handler,send} = await prepareTask();
    mock.state.bodies[4 + index] = body;
    assert.equal((await handler.fetch(post(send))).status, 409);
    assert.equal(outbound().length, 0);
    assert.equal(mock.handles.size, 0);
  }
});

nativeTest('service replacement, project scope and changed request origin block the prompt', async () => {
  for (const reason of ['instance','scope','origin']) {
    mock = fixture();
    const managed = manager();
    const {handler, send} = await prepareTask(route(managed));
    if (reason === 'instance') managed.dispose();
    if (reason === 'scope') mock.state.bodies[7] = {location:{directory:'/project'}, data:[chat]};
    const request = post(send);
    if (reason === 'origin') mock.state.beforePost = () => {
      request.headers.set('origin', lan.origin);
      request.headers.set('host', lan.host);
    };
    assert.equal((await handler.fetch(request)).status, 409, reason);
    assert.equal(outbound().length, 0);
    assert.equal(mock.handles.size, 0);
  }
});

nativeTest('ambiguous results never return provider errors, sensitive echoes or retry a POST', async () => {
  for (const body of [{error:privateData}, {data:{text:'safe', apiKey:privateData}}, {data:{text:['array']}},
    ...[secret, Buffer.from('opencode:' + secret).toString('base64'), 'AIza'+'x'.repeat(35), 'Bearer fake-long-token',
      'sk-' + 'B'.repeat(32), 'gsk_' + 'A'.repeat(48), 'hello 7aM3d2KwGVE2z5w7C8e4M1pHh6ekfAH6',
      'credentialID: hidden', 'id ' + privateData, 'label ' + connection.label, 'f'.repeat(48), '{"settings":{"baseURL":"hidden"}}',
      '{"refresh_token":"hidden"}', '{"key":"private"}', 'a'.repeat(32769), ''].map(text=>({data:{text}})), 307, 401, 429, 503]) {
    mock = fixture();
    const {handler,send} = await prepareTask();
    if (typeof body === 'number') mock.state.postStatus = body;
    else mock.state.bodies[8] = body;
    const reply = await handler.fetch(post(send));
    assert.equal(reply.status, 502);
    assert.deepEqual(await reply.json(), {error:'outcome_unknown'});
    assert.equal((await handler.fetch(post(send))).status, 409);
    assert.equal(outbound().length, 1);
    assert.equal(mock.handles.size, 0);
  }
});

nativeTest('cancellation, unload and timeouts close the outstanding POST without replay', async t => {
  for (const reason of ['cancel','unload','deadline']) {
    mock = fixture();
    const controller = new AbortController();
    const {handler,send} = await prepareTask(route(manager(), enabled, reason === 'unload' ? controller.signal : lifetime));
    mock.state.hangAt = 8;
    const signal = reason === 'cancel' ? controller.signal : lifetime;
    const timeout = AbortSignal.timeout;
    const timer = t.mock.method(AbortSignal,'timeout', (ms: number) => reason === 'deadline' && ms === nativeSendMs
      ? controller.signal : timeout(ms));
    const running = handler.fetch(new Request(post(send),{signal}));
    await t.waitFor(() => assert.equal(outbound().length,1));
    controller.abort(new Error(privateData));
    const reply = await running;
    timer.mock.restore();
    assert.equal(reply.status, 502);
    assert.deepEqual(await reply.json(), {error:'outcome_unknown'});
    await t.waitFor(() => assert.equal(mock.state.closeCount,1));
    assert.equal((await handler.fetch(post(send))).status, 409);
    assert.equal(outbound().length,1);
    assert.equal(mock.handles.size,0);
  }
});

nativeTest('all four observed transports preserve exact nested IDs, with no variant or credential selection', async () => {
  for (const witness of [...witnesses,
    {...witnesses[1]!,model:'deepseek-flash'}, {...witnesses[2]!,model:'openai/gpt-oss-20b'},
    {...witnesses[3]!,model:'mistral-large-latest'}]) {
    mock = fixture();
    const {handler,send} = await prepareTask(route(), prompt, witness);
    const current = catalog(witness);
    // The env method is a capability, not an active environment connection.
    mock.state.bodies[5] = scope([{...current.integration,connections:[connection,{...connection,id:'another-key'}]}]);
    const result = await handler.fetch(post(send));
    assert.deepEqual(await result.json(), {text:success.data.text}, current.ref);
    assert.equal(outbound().length, 1);
    assert.deepEqual(JSON.parse(outbound()[0]!.split('\r\n\r\n')[1]!), {
      model:{providerID:witness.id,id:witness.model}, prompt,
    });
  }
});

nativeTest('a mixed catalog exposes offers only on eligible rows and never for legacy Google or aliased models', async () => {
  const rows = witnesses.map(catalog);
  const {compatibility, ...noCompatibility} = chat;
  const old = {...noCompatibility, id:'gemini-2.5-flash-lite', modelID:'gemini-2.5-flash-lite', package:'@opencode/ai/providers/google'};
  mock.state.bodies = [info, scope(rows.map(r=>r.integration)), scope(rows.map(r=>r.provider)),
    scope([old, noCompatibility, ...rows.slice(1).map(r=>r.chat), {...chat,id:'other-alias'}])];
  const result = await (await route().fetch(post())).json();
  const models = result.sources.flatMap((s:any)=>s.models);
  const offered = models.filter((m:any)=>m.textOffer);
  assert.deepEqual(offered.map((m:any)=>m.ref).sort(), rows.map(r=>r.ref).sort());
  assert.equal(new Set(offered.map((m:any)=>m.textOffer)).size,4);
  assert.equal(models.length,6);
  assert.equal(outbound().length,0);
});

nativeTest('only the 34 clean 2.5.1 provider/model pairs get offers, even with identical custom transports', async () => {
  const clean: Record<string, string[]> = {
    google: ['gemini-3-flash-preview','gemini-3.1-pro-preview','gemini-3.1-pro-preview-customtools',
      'gemini-3.5-flash-lite','gemini-3.6-flash','gemini-3.8-flash','gemini-4-carbon','gemini-4-hydrogen',
      'gemini-4-neon','gemini-flash-latest','gemini-flash-lite-latest','gemini-pro-latest','gemma-4-26b-a4b-it','gemma-4-31b-it'],
    deepseek: ['deepseek-flash','deepseek-v4-pro'],
    groq: ['allam-2-7b','openai/gpt-oss-120b','openai/gpt-oss-20b'],
    mistral: ['ministral-14b-2512','ministral-14b-latest','ministral-3b-2512','ministral-3b-latest',
      'ministral-8b-2512','ministral-8b-latest','mistral-large-4','mistral-large-latest','mistral-small-2603',
      'mistral-small-latest','voxtral-small-2507','voxtral-small-latest','zai-glm-5-3','zai-glm-5-3-flash','zai-glm-5-4'],
  };
  const rows = witnesses.map(catalog);
  const expected = Object.entries(clean).flatMap(([provider,ids]) => ids.map(id => provider+'/'+id));
  const models = rows.flatMap(({chat},index) => {
    const foreign = witnesses[(index+1) % witnesses.length]!.model;
    return [...clean[chat.providerID]!, chat.id+'-custom', foreign].map(id => ({...chat, id, modelID:id, name:id}));
  });
  mock.state.bodies = [info, scope(rows.map(r=>r.integration)), scope(rows.map(r=>r.provider)), scope(models)];
  const handler = route();
  const snapshot = await (await handler.fetch(post())).json();
  const displayed = snapshot.sources.flatMap((s:any) => s.models);
  assert.equal(displayed.length, 42);
  const eligible = displayed.filter((m:any) => m.textOffer);
  assert.equal(eligible.length, 34);
  assert.deepEqual(eligible.map((m:any) => m.ref).sort(), expected.sort());
  const forged = {action:'prepareText', review:true, model:ref+'-custom', prompt, offer:eligible[0].textOffer};
  assert.equal((await handler.fetch(post(forged))).status,409);
  assert.equal(outbound().length,0);
});

nativeTest('missing, disabled or changed saved policy cannot create or reuse an offer or ticket', async () => {
  let current: object | undefined;
  for (const policy of [() => current, () => undefined]) {
    mock = fixture();
    const readOnly = route(manager(), policy);
    mock.state.bodies = google;
    const result = await (await readOnly.fetch(post())).json();
    assert.equal(result.textEnabled,false);
    assert.equal(result.sources[0].models[0].ref,ref);
    assert.equal(result.sources[0].models[0].textOffer,undefined);
  }
  for (const change of ['disabled','re-enabled','before-prepare']) {
    mock = fixture();
    current = saved;
    const handler = route(manager(), () => current);
    const {review,send} = await prepareTask(handler);
    current = change === 're-enabled' ? {...saved} : undefined;
    if (change === 'before-prepare') assert.equal((await handler.fetch(post(review))).status,409);
    assert.equal((await handler.fetch(post(send))).status,409);
    current = saved;
    assert.equal((await handler.fetch(post(send))).status,409);
    assert.equal(mock.state.sent.length,4);
  }
});

nativeTest('last-moment disable, change of model definition and removal of the last key block before POST', async () => {
  for (const change of ['disable','pricing','last-key','package','endpoint','activation','custom','sibling']) {
    mock = fixture();
    const current = () => change === 'disable' && mock.state.postConnected ? undefined : saved;
    const handler = route(manager(), current);
    const {send} = await prepareTask(handler, prompt, witnesses[1]!);
    const source = catalog(witnesses[1]!);
    if (change === 'pricing') mock.state.bodies[7] = scope([{...source.chat,cost:[{input:2}]}]);
    if (change === 'last-key') mock.state.bodies[5] = scope([{...source.integration,connections:[]}]);
    if (change === 'package') mock.state.bodies[6] = scope([{...source.provider,package:chat.package}]);
    if (change === 'endpoint') mock.state.bodies[7] = scope([{...source.chat,settings:{baseURL:'https://api.deepseek.com/v1'}}]);
    if (change === 'activation') mock.state.bodies[6] = scope([{...source.provider,activation:'enabled'}]);
    if (change === 'custom' || change === 'sibling') {
      const id = change === 'custom' ? 'deepseek-v4-pro-custom' : 'deepseek-flash';
      mock.state.bodies[7] = scope([{...source.chat,id,modelID:id,name:id}]);
    }
    assert.equal((await handler.fetch(post(send))).status,409,change);
    assert.equal(outbound().length,0);
  }
});

nativeTest('readProviders retains the 1 KiB cap, independent of the larger text payload limit', async () => {
  const handler = route();
  const padded = (length:number) => new Request(post(), {body:JSON.stringify(action).padEnd(length,' ')});
  assert.equal((await handler.fetch(padded(1025))).status,400);
  assert.equal(mock.state.sent.length,0);
  assert.equal((await handler.fetch(padded(1024))).status,200);
  mock = fixture();
  const {send, handler: next} = await prepareTask(route(), '文'.repeat(4000));
  assert.equal((await next.fetch(post(send))).status,200);
  assert.equal(outbound().length,1);
});

nativeTest('withdrawal after submission withholds the answer and reports an unknown outcome', async () => {
  const handler = route(manager(), () => outbound().length ? undefined : saved);
  const {send} = await prepareTask(handler);
  const reply = await handler.fetch(post(send));
  assert.equal(reply.status,502);
  assert.deepEqual(await reply.json(), {error:'outcome_unknown'});
  assert.equal((await handler.fetch(post(send))).status,409);
  assert.equal(outbound().length,1);
});

nativeTest('Console usage is owner-only, explicit and returns only bounded usage summaries', async () => {
  const meter = {percent:32,limited:false,resetsAt:1800000000000};
  const report = {location:{directory:home},data:{
    workspace:{id:privateData,name:privateData,usageURL:'https://private.invalid'},
    go:{rolling:{...meter,internal:privateData},weekly:meter,monthly:meter},
    budgets:[{id:privateData,spent:10,limit:10},{id:privateData,spent:1,limit:20}],
  }};
  const request = {action:'readUsage'};
  const handler = route();
  assert.equal((await handler.fetch(post(request,undefined,{origin:'https://other.invalid'}))).status,403);
  assert.equal((await handler.fetch(post({...request,provider:'custom'}))).status,400);
  assert.equal((await openCodeProviderRoute(lifetime).fetch(post(request))).status,409);
  assert.equal(mock.state.sent.length,0);
  mock.state.bodies = [info,report,info,{...report,data:null},info,{...report,location:{directory:'/project'}},
    info,{...report,data:{...report.data,budgets:[{spent:-1,limit:1}]}}];
  const response = await handler.fetch(post(request));
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{budgets:2,reached:1,go:{rolling:meter,weekly:meter,monthly:meter}});
  assert.deepEqual(mock.state.sent.map(s=>s.split('\r\n')[0]),['GET /api/info HTTP/1.1','GET /api/experimental/usage/limits HTTP/1.1']);
  assert.equal(await (await handler.fetch(post(request))).json(),null);
  for (let i=0;i<2;i++) assert.equal((await handler.fetch(post(request))).status,409);
});

nativeTest('cold callers share one warmup, cancellation cannot stop the surviving caller or a busy instance', async t => {
  const { state } = mock;
  state.emptyPolls = 2;
  const service = manager({ idleMs: 20 });
  const cancel = new AbortController();
  const first = readNativeProviders(service)(cancel.signal);
  const second = readNativeProviders(service)(lifetime);
  await t.waitFor(() => assert.ok(state.warm >= 1));
  cancel.abort(new Error(privateData));
  await assert.rejects(first, { code: 'opencode_cancelled' });
  assert.equal(state.stops, 0);
  assert.ok((await second).sources.length);
  assert.equal(state.launches, 1);
  assert.equal(state.warm, 3);
  assert.equal(state.stops, 0);
  assert.deepEqual(state.warnings, []);
  await t.waitFor(() => assert.equal(state.stops, 1));
});

nativeTest('idle restart invalidates old text tickets and changes the service password', async t => {
  const { state } = mock;
  const managed = manager({ idleMs: 25 });
  const { handler, send } = await prepareTask(route(managed));
  const { cwd, password } = state;
  await t.waitFor(() => assert.equal(existsSync(cwd), false));
  assert.equal((await handler.fetch(post(send))).status, 409);
  assert.equal(outbound().length, 0);
  assert.equal(state.launches, 2);
  assert.notEqual(state.password, password);
  assert.notEqual(state.cwd, cwd);
  assert.deepEqual(state.warnings, []);
});

nativeTest('disabled dispatch still resolves a read-only service, settings changes and disposal close it immediately', async t => {
  const { state } = mock;
  const managed = manager();
  const login = createNativeLogin(() => undefined, () => false, undefined, managed);
  const handler = openCodeProviderRoute(lifetime, login.providerReader(readNativeProviders(managed)), undefined, managed);
  assert.equal((await login.status()).enabled, false);
  assert.equal((await (await handler.fetch(post())).json()).textEnabled, false);
  const initial = state.cwd;
  state.command += '-new';
  login.checkSettings();
  await t.waitFor(() => assert.ok(!existsSync(initial)));
  state.bodies.push(...payloads);
  assert.equal((await handler.fetch(post())).status, 200);
  assert.equal(state.launches, 2);
  login.dispose();
  await t.waitFor(() => assert.ok(!existsSync(state.cwd)));
  assert.equal(state.stops, 2);
  assert.equal(state.killed, 0);
});

nativeTest('a child ignoring EOF is killed after the grace period and its directory is removed', async t => {
  mock.state.failure = 'ignore-end';
  const managed = manager();
  await readNativeProviders(managed)(lifetime);
  managed.dispose();
  assert.equal(mock.state.killed, 0);
  await t.waitFor(() => assert.ok(!existsSync(mock.state.cwd)), { timeout: 3500 });
  assert.equal(mock.state.killed, 1);
});

nativeTest('history uses the same authenticated service and returns only a verified replay seal', async () => {
  const managed = manager();
  const replay = loginReplay();
  replay.submitted('question');
  replay.chunk('a', 'response');
  const model = { providerID: 'studio', id: 'chat' };
  const session = { id: 'session1', agent: 'read', model, location: { directory: '/workspace' },
    time: { created: 1 }, outcome: 'succeeded' };
  const history = [info, { data: session }, { data: [
    { id: 'u', type: 'user', text: 'question' },
    { id: 'a', type: 'assistant', model, agent: 'read', content: [{ type: 'text', text: 'response' }] },
  ] }, { data: [] }, { data: [] }];
  mock.state.bodies = [...history, ...history];
  const seal = await readLoginHistory(lifetime, 'session1', 'read', 'studio/chat', managed, undefined, replay.result('a', 'response'));
  assert.equal(seal.count, 2);
  assert.doesNotMatch(JSON.stringify(seal), /response|question/);
  assert.deepEqual(await readLoginHistory(lifetime, 'session1', 'read', 'studio/chat', managed, seal), seal);
  assert.equal(mock.state.launches, 1);
  assert.ok(mock.state.sockets <= 4);
});

nativeTest('spawn error without PID or close removes the private directory before rejection', async () => {
  mock.state.failure = 'no-pid';
  await assert.rejects(readNativeProviders(manager())(lifetime), { code: 'opencode_service', serviceReason: 'spawn_failed' });
  assert.ok(mock.state.cwd);
  assert.equal(existsSync(mock.state.cwd), false);
});

nativeTest('service diagnostics use only fixed fields and numeric counters, including failed startup and delayed catalog', async () => {
  for (const reason of ['binary_unverified', 'spawn_failed', 'startup_timeout', 'process_exited',
    'catalog_not_ready', 'timeout', 'http', 'protocol']) {
    mock = fixture();
    const { state } = mock;
    state.failure = reason;
    const service = manager({ startupMs: reason === 'startup_timeout' ? 40 : 1000, warmupMs: 125 });
    if (reason === 'catalog_not_ready') state.emptyPolls = Infinity;
    if (reason === 'http') state.status = 503;
    if (reason === 'protocol') state.bodies[0] = { ...info, pid: 456 };
    if (reason === 'timeout') {
      await readNativeProviders(service)(lifetime);
      state.hangAt = 4;
    }
    const operation = reason === 'timeout' ? service.use(lifetime, async () => {}, 50) : readNativeProviders(service)(lifetime);
    await assert.rejects(operation, { code: 'opencode_service', serviceReason: reason, source: 'host' });
    assert.ok(state.warnings.some(event => event.reason === reason), reason);
    for (const event of state.warnings) {
      for (const [key, value] of Object.entries(event)) {
        if (['stage', 'resource', 'reason'].includes(key)) continue;
        assert.ok(['httpStatus', 'attempt', 'elapsedMs', 'exitCode'].includes(key));
        assert.equal(typeof value, 'number');
      }
      const log = JSON.stringify(event);
      assert.doesNotMatch(log, /private|fixture|Authorization|password|8192|pid|hostname|paths|stack|message/i);
      if (state.password) {
        assert.ok(!log.includes(state.password));
        assert.ok(!log.includes(Buffer.from('opencode:' + state.password).toString('base64')));
      }
    }
    if (reason === 'catalog_not_ready') {
      assert.ok(state.warm >= 1);
      assert.equal(state.sent.length, 1);
    }
    if (reason === 'http') assert.equal(state.warnings[0].httpStatus, 503);
    if (reason === 'process_exited') assert.equal(state.warnings[0].exitCode, 17);
    if (reason === 'binary_unverified') assert.equal(state.launches, 0);
  }
});

nativeTest('only canonical loopback origins and the expected CLI version and PID are accepted', async () => {
  for (const url of ['https://127.0.0.1:8192', 'http://localhost:8192', 'http://192.168.1.2:8192',
    'http://127.0.0.1:8192@evil.test', 'http://127.0.0.1:8192/', 'http://127.0.0.1:0', 'http://127.0.0.1:65536']) {
    mock = fixture();
    mock.state.url = url;
    await assert.rejects(readNativeProviders(manager())(lifetime), { serviceReason: 'protocol' });
    assert.equal(mock.state.sockets, 0);
  }
  for (const patch of [{ version: '2.5.0' }, { version: '2.5.2' }, { pid: 321 }]) {
    mock = fixture();
    mock.state.bodies[0] = { ...info, ...patch };
    await assert.rejects(readNativeProviders(manager())(lifetime), { serviceReason: 'protocol' });
    assert.equal(mock.state.sent.length, 1);
  }
});

nativeTest('no redirects, partial snapshots, scope substitution or credential echoes on malformed responses', async () => {
  for (const patch of [{ status: 302, extraHeader: 'Location: https://example.test/\r\n' }, { status: 401 },
    { type: 'text/html' }, { extraHeader: 'Content-Encoding: gzip\r\n' }, { bodies: [{ ...info, x: 'x'.repeat(65537) }] },
    { bodies: [info, { location: { directory: '/project' }, data: [] }] },
    { bodies: [info, scope(integrations), { location: { directory: home, workspace: 'other' }, data: [] }] },
    { bodies: [info, scope(integrations), scope(providers), { data: [] }] },
    { bodies: [info, scope(integrations), scope(providers), scope([model('google', secret)])] }]) {
    mock = fixture();
    Object.assign(mock.state, patch);
    const response = await route().fetch(post());
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), patch.status === 401 ? { error: 'opencode_auth' } :
      { error: 'opencode_service', reason: patch.status ? 'http' : 'protocol' });
    assert.equal(mock.state.sockets, 1);
  }
});

nativeTest('invalid data paths fail before spawn and reach both owner routes without private details', async () => {
  const managed = manager();
  mock.state.dirMode = 0o777;
  const login = createNativeLogin(() => 'fixture', () => false, undefined, managed);
  const status = post({ action: 'status' }, 'http://dsh.internal/' + OPENCODE_LOGIN_PATH);
  for (const response of [await route(managed).fetch(post()), await openCodeLoginRoute(lifetime, login).fetch(status)]) {
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: 'opencode_data_directory' });
  }
  assert.equal(mock.state.launches, 0);
});

nativeTest('real child stdin is closed synchronously on disposal and the private directory follows its exit', async t => {
  const { state } = mock;
  state.realStdio = true;
  const service = manager();
  await readNativeProviders(service)(lifetime);
  assert.equal(state.child!.stdin!.writableEnded, false);
  service.dispose();
  assert.equal(state.child!.stdin!.writableEnded, true);
  await t.waitFor(() => assert.equal(state.child!.exitCode, 0));
  await t.waitFor(() => assert.ok(!existsSync(state.cwd)));
});

nativeTest('revalidate data after digest verification and rotate the instance on an XDG change', async () => {
  const { state } = mock;
  const service = manager();
  state.failure = 'swap-data';
  await assert.rejects(readNativeProviders(service)(lifetime), { code: 'opencode_data_directory' });
  assert.equal(state.launches, 0);
  state.failure = '';
  state.dirMode = 0o700;
  state.version = '2.5.0';
  state.bodies = [{ ...info, version: '2.5.0' }, ...payloads.slice(1), ...payloads];
  await readNativeProviders(service)(lifetime);
  state.version = '2.5.1';
  process.env.XDG_DATA_HOME = '/fixture/other';
  await readNativeProviders(service)(lifetime);
  assert.equal(state.launches, 2);
  assert.equal(state.stops, 1);
});

nativeTest('cancelling a stalled GET drops only that connection and permits an explicit retry', async t => {
  const { state } = mock;
  const service = manager();
  const read = readNativeProviders(service);
  await read(lifetime);
  state.hangAt = 4;
  const controller = new AbortController();
  const pending = read(controller.signal);
  await t.waitFor(() => assert.equal(state.sent.length, 5));
  controller.abort();
  await assert.rejects(pending, { code: 'opencode_cancelled' });
  await t.waitFor(() => assert.equal(state.closeCount, 1));
  state.bodies = [...payloads, null, ...payloads];
  assert.ok((await read(lifetime)).sources.length);
  assert.equal(state.launches, 1);
  assert.equal(state.sockets, 2);
});
