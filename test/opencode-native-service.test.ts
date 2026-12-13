import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { registerHooks } from 'node:module';
import { Duplex, Readable } from 'node:stream';
import { test } from 'node:test';
import { verifyDigest, OPENCODE_ELF_SHA256 } from '../src/adapter/engines/opencode/pinned-cli.ts';
import { projectProviders } from '../src/adapter/engines/opencode/service-catalog.ts';
import { publicSnapshot, OPENCODE_PROVIDERS_PATH } from '../src/core/opencode-providers.ts';

const home = '/fixture';
const secret = 'X'.repeat(43);
const privateData = 'private-test-marker';
const descriptor = { id: 'synthetic', pid: 123, password: secret, url: 'http://127.0.0.1:8192', version: '2.5.1' };
const image = { isFile: () => true, size: 10n, dev: 1n, ino: 2n, ctimeNs: 3n, mode: 0o755n, uid: 0n };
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
const action = { action: 'readProviders', authorize: true };
const path = '/' + OPENCODE_PROVIDERS_PATH;
const lifetime = new AbortController().signal;
const listener = { protocol: 'http:', host: '127.0.0.1', port: 3080 };
const origin = 'http://127.0.0.1:3080';
function post(body: unknown = action, url = 'http://dsh.internal' + path, headers = {}) {
  return new Request(url, { method: 'POST', headers: { origin, host: '127.0.0.1:3080',
    'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}

// No process, state, network or CLI access. Node's actual HTTP parser reads a
// synthetic Duplex. File hooks affect only the native service reader.
function fixture() {
  const uid = process.getuid?.() ?? 0;
  const tcp = '  1: 0100007F:2000 0100007F:4000 01 0:0 00:0 0 ' + uid + ' 0 777';
  const state = {
    file: { ...descriptor }, mode: 0o600, dirMode: 0o700, owner: uid, links: 1, symlink: false,
    exe: 'verified', current: image, procOwner: uid, tcp, peer: 'socket:[777]', verified: 0,
    initialTcp: [] as string[],
    sent: [] as string[], connects: 0, closeCount: 0, paths: [] as string[], failAt: -1,
    bodies: [...payloads] as unknown[], status: 200, type: 'application/json', extraHeader: '', hang: false,
  };
  let next = 50;
  const handles = new Map<number, string>();
  const resolve = (p: string) => p.replace(/^\/proc\/self\/fd\/(\d+)/, (_, n) => handles.get(Number(n))!).replace(/^\/\//, '/');
  const fs = {
    async open(raw: string, flags: number) {
      const p = resolve(raw);
      state.paths.push(p);
      const fd = next++;
      const config = home + '/.local/state/opencode/service.json';
      const directory = !!(flags & constants.O_DIRECTORY);
      if (directory || flags & 0x200000) assert.ok(flags & constants.O_NOFOLLOW);
      const data = Buffer.from(p === config ? JSON.stringify(state.file) : p === '/proc/net/tcp' ? state.initialTcp.shift() ?? state.tcp :
        p === '/proc/123/status' ? 'Uid:\t' + [uid,uid,uid,uid].join('\t') + '\n' : '');
      handles.set(fd, p);
      return { fd, async close() { handles.delete(fd); },
        async stat() {
          if (p === '/proc/123/exe') return image;
          if (directory) return { uid: p === '/proc/123' ? state.procOwner : uid, mode: state.dirMode, isDirectory: () => true };
          assert.equal(p, config);
          return { uid: BigInt(state.owner), mode: BigInt(state.mode), nlink: BigInt(state.links),
            isFile: () => !state.symlink, size: BigInt(data.length), ctimeNs: 1n };
        },
        async read(buffer: Buffer, offset: number) { return { bytesRead: data.copy(buffer, offset, offset) }; },
        createReadStream() { return Readable.from([state.exe]); },
      };
    },
    async stat(p: string) { assert.equal(resolve(p), '/proc/123/exe'); return state.current; },
    async *opendir(p: string) { assert.equal(resolve(p), '/proc/123/fd'); yield { name: '10' }; },
    async readlink(p: string) {
      assert.equal(resolve(p), '/proc/123/fd/10');
      state.verified++;
      return state.connects === state.failAt ? 'socket:[1234]' : state.peer;
    },
    homedir: () => home,
    OPENCODE_ELF_SHA256,
    async verifyDigest(file: any, digest: string, signal: AbortSignal) {
      assert.equal(digest, '68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b');
      await verifyDigest(file, createHash('sha256').update('verified').digest('hex'), signal);
    },
    connect({ host, port, family }: { host: string; port: number; family: number }) {
      assert.deepEqual([host, port, family], ['127.0.0.1', 8192, 4]);
      const index = state.connects++;
      const socket = Object.assign(new Duplex({
        read() {},
        write(chunk, _, callback) {
          assert.equal(state.verified, index + 1);
          state.sent.push(String(chunk));
          callback();
          if (state.hang) return;
          const body = JSON.stringify(state.bodies[index]);
          queueMicrotask(() => {
            socket.push('HTTP/1.1 ' + state.status + ' fixture\r\nContent-Type: ' + state.type +
              '\r\nConnection: close\r\n' + state.extraHeader + '\r\n' + body);
            socket.push(null);
          });
        },
      }), { localAddress: host, remoteAddress: host, remotePort: port, localPort: 16384 });
      socket.on('close', () => state.closeCount++);
      queueMicrotask(() => socket.emit('connect'));
      return socket;
    },
  };
  return { fs, state, handles };
}
let mock = fixture();
const slot = Symbol.for('octopus.synthetic.service');
Reflect.set(globalThis, slot, new Proxy({}, { get: (_, name) => (...args: any[]) => (mock.fs as any)[name](...args) }));
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const caller = context.parentURL ?? '';
    if ((caller.endsWith('/opencode/service-peer.ts') && ['node:fs/promises', 'node:os', './pinned-cli.ts'].includes(specifier)) ||
        (caller.endsWith('/opencode/native-service.ts') && specifier === 'node:net'))
      return { shortCircuit: true, url: 'data:text/javascript,export const {open,opendir,readlink,stat,connect,homedir,verifyDigest}=globalThis[Symbol.for("octopus.synthetic.service")];export const OPENCODE_ELF_SHA256="' + OPENCODE_ELF_SHA256 + '"' };
    return next(specifier, context);
  },
});
const { readNativeProviders } = await import('../src/adapter/engines/opencode/native-service.ts');
const { openCodeProviderRoute } = await import('../src/adapter/dsh/opencode-account-route.ts');
hooks.deregister();
Reflect.deleteProperty(globalThis, slot);
const linux = { skip: process.platform !== 'linux' || process.arch !== 'x64' };
const route = () => openCodeProviderRoute(() => listener, lifetime);
const nativeTest = (name: string, run: (t: import('node:test').TestContext) => Promise<void>) => test(name, linux, async t => {
  const old = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = home + '/.local/state';
  t.after(() => { if (old === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = old; });
  mock = fixture();
  await run(t);
});

nativeTest('explicit owner read verifies every peer before Basic auth and projects just the provider catalog', async () => {
  delete process.env.XDG_STATE_HOME;
  const { state, handles } = mock;
  const response = await route().fetch(post());
  assert.equal(response.status, 200, JSON.stringify({ paths: state.paths, connects: state.connects, verified: state.verified }));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(handles.size, 0);
  assert.equal(state.verified, 4);
  assert.deepEqual(state.sent.map(s => s.split('\r\n')[0]), ['info', 'integration', 'provider', 'model'].map(p => 'GET /api/' + p + ' HTTP/1.1'));
  for (const s of state.sent) {
    assert.ok(s.includes('Authorization: Basic ' + Buffer.from('opencode:' + secret).toString('base64')));
    assert.doesNotMatch(s, /directory|workspace|proxy|cookie/i);
  }
  const text = await response.text();
  assert.doesNotMatch(text, /fixture|private|settings|token|credential|password|paths|hostname|XXX|label|apiKey/);
  const result = JSON.parse(text);
  assert.deepEqual(result, { partial: false, sources: ['google', 'google-ai-plan'].map((id, i) => ({
    integration: id, oauth: i ? 0 : 1, keys: i ? 0 : 2, env: i ? 0 : 1, providers: [id],
    models: [{ ref: id + '/org/gemini:fast', text: true, image: true, tools: true, reasoning: true, enabled: true }],
  })) });
});

nativeTest('server accept may lag connect but a half-open peer never authorizes a request', async () => {
  const { state } = mock;
  const pending = state.tcp.replace(' 01 ', ' 03 ').replace(/ 777$/, ' 0');
  state.initialTcp.push(pending);
  assert.equal((await route().fetch(post())).status, 200);
  assert.equal(state.paths.filter(p => p === '/proc/net/tcp').length, 5);
  assert.equal(state.verified, 4);
  mock = fixture();
  mock.state.tcp = pending;
  assert.equal((await route().fetch(post())).status, 409);
  assert.equal(mock.state.sent.length, 0);
});

nativeTest('unsafe files, substituted executable, foreign server socket or a missing exact peer fail before credentials', async () => {
  for (const patch of [{ mode: 0o644 }, { dirMode: 0o750 }, { links: 2 }, { symlink: true },
    { owner: -1 }, { procOwner: -1 }, { exe: 'changed' }, { current: { ...image, ino: 99n } },
    { peer: 'socket:[999]' }, { tcp: mock.state.tcp.replace(' 01 ', ' 0A ') },
    { tcp: mock.state.tcp.replace(':4000', ':9999') }, { tcp: mock.state.tcp.replace(/ \d+ 0 777$/, ' 99999999 0 777') },
    ...[{ version: '2.5.2' }, { pid: -1 }, { password: 'bad' }, { url: 'http://127.0.0.1:8192/' },
      { url: 'http://localhost:8192' }, { url: 'http://127.0.0.1:8192@evil.test' }].map(p => ({ file: { ...descriptor, ...p } }))]) {
    mock = fixture();
    Object.assign(mock.state, patch);
    await assert.rejects(readNativeProviders(lifetime), { message: 'OpenCode service unavailable' });
    assert.deepEqual(mock.state.sent, []);
    assert.equal(mock.handles.size, 0);
  }
});

nativeTest('no redirects, replay, partial snapshot or private diagnostics on HTTP, protocol, scope or peer failure', async () => {
  const reflected = 'abc-'.repeat(10) + 'xyz';
  for (const [expected, patch] of [
    [1, { status: 302, extraHeader: 'Location: https://example.test/\r\n' }], [1, { status: 401 }],
    [1, { type: 'text/html' }], [1, { extraHeader: 'Content-Length: 65537\r\n' }],
    [1, { bodies: [{ ...info, x: secret.repeat(1800) }] }], [1, { bodies: [{ ...info, version: '2.5.2' }] }],
    [1, { bodies: [{ ...info, pid: 321 }] }], [2, { bodies: [info, { location: { directory: '/project' }, data: [] }] }],
    [3, { bodies: [info, scope([]), { location: { directory: home, workspace: 'other' }, data: [] }] }],
    [4, { bodies: [info, scope([]), scope([]), { data: [] }] }], [2, { failAt: 3 }],
    [4, { file: { ...descriptor, password: reflected },
      bodies: [info, scope(integrations), scope(providers), scope([model('google', reflected)])] }],
  ] as const) {
    mock = fixture();
    Object.assign(mock.state, patch);
    const response = await route().fetch(post());
    assert.equal(response.status, 409);
    assert.equal(mock.state.sent.length, expected);
    assert.deepEqual(await response.json(), { error: 'service_unavailable' });
    assert.equal(mock.handles.size, 0);
  }
});

nativeTest('cancelling a stalled read drops its socket, releases the process pin and allows an explicit retry', async () => {
  const controller = new AbortController();
  const handler = route();
  const { state, handles } = mock;
  state.hang = true;
  const task = handler.fetch(new Request(post(), { signal: controller.signal }));
  for (let i = 0; i < 100 && !state.sent.length; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.sent.length, 1);
  controller.abort();
  assert.equal((await task).status, 409);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(handles.size, 0);
  assert.equal(state.closeCount, 1);
  mock = fixture();
  mock.state.bodies = [info, scope([]), scope([]), scope([])];
  assert.deepEqual(await (await handler.fetch(post())).json(), { partial: false, sources: [] });
});

nativeTest('one deadline covers all four responses and does not silently reconnect on timeout', async t => {
  const timeout = new AbortController();
  const timer = t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  mock.state.hang = true;
  const task = readNativeProviders(lifetime);
  await t.waitFor(() => assert.equal(mock.state.sent.length, 1));
  timeout.abort();
  await assert.rejects(task, { message: 'OpenCode service unavailable' });
  assert.equal(timer.mock.callCount(), 1);
  assert.equal(timer.mock.calls[0]!.arguments[0], 12_000);
  assert.equal(mock.state.connects, 1);
  assert.equal(mock.handles.size, 0);
});

test('providers use an independent strict action and actual listener, never caller-supplied targets or forwarded TLS', async () => {
  let reads = 0;
  const read = async () => { reads++; return { partial: false, sources: [] }; };
  const handler = openCodeProviderRoute(() => listener, lifetime, read);
  assert.deepEqual([handler.auth, handler.methods, handler.path], ['required', ['POST'], path]);
  for (const request of [new Request(origin + path), post({}), post({ action: 'list' }), post({ action: 'readProviders' }),
    post({ ...action, authorize: 1 }), post({ ...action, url: origin }), post({ ...action, directory: '/' }),
    post(action, origin + path + '?x=1'), post(action, origin + path, { 'sec-fetch-site': 'cross-site' }),
    post(action, origin + path, { host: 'other.test' }), post(action, origin + path, { origin: '' }),
    post(action, undefined, { 'content-type': 'text/plain' }), post(action, undefined, { 'content-length': '1025' }),
    post(action, undefined, { host: 'remote.test:3080', origin: 'http://remote.test:3080' }),
    post(action, undefined, { host: 'remote.test:3080', origin: 'https://remote.test:3080', 'x-forwarded-proto': 'https' })])
    assert.ok([400, 403].includes((await handler.fetch(request)).status));
  for (const server of [undefined, { ...listener, host: '0.0.0.0' }, { ...listener, port: 9999 }, { ...listener, port: undefined }])
    assert.equal((await openCodeProviderRoute(() => server, lifetime, read).fetch(post())).status, 403);
  assert.equal(reads, 0);
  const tls = openCodeProviderRoute(() => ({ host: '192.0.2.1', port: 443, protocol: 'https:' }), lifetime, read);
  const response = await tls.fetch(post(action, undefined, { host: 'settings.test', origin: 'https://settings.test' }));
  assert.deepEqual(await response.json(), { partial: false, sources: [] });
  assert.equal(reads, 1);
});

test('a read in flight is never shared and unloading invalidates even a late success', async t => {
  const pending = Promise.withResolvers<void>();
  let reads = 0;
  const controller = new AbortController();
  const handler = openCodeProviderRoute(() => listener, controller.signal, async () => {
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
