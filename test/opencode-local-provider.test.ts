import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer as httpServer, type Server } from 'node:http';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventEmitter, once } from 'node:events';
import { duplexPair, PassThrough, Readable } from 'node:stream';
import { openCodeAccountRoute } from '../src/adapter/dsh/opencode-account-route.ts';
import { createOpenCodeIdentities } from '../src/adapter/engines/opencode/identities.ts';
import { localProviderConfig } from '../src/adapter/engines/opencode/local-provider.ts';
import { compatiblePackage, localBindingKey } from '../src/adapter/engines/opencode/local-source.ts';
import { openCodeInventory } from '../src/adapter/engines/opencode/catalog.ts';
import { freeCatalog } from './fixtures/opencode-catalog.ts';
import { exchange } from '../src/adapter/engines/opencode/acp.ts';
import { previewLocalProviders, manageAccounts } from '../src/ui/account-client.ts';

const key = 'synthetic-key-0123456789';
const baseURL = 'https://model.example/compatible-mode/v1';
const source = { provider: 'studio', baseURL, models: ['studio/alpha', 'studio/v2.5'], source: 'config' as const };
const provider = { package: compatiblePackage, settings: { baseURL, apiKey: key }, models: { alpha: {}, 'v2.5': { modelID: 'v2.5' } } };
const config = { providers: { studio: provider }, plugin: ['do-not-execute'], instructions: ['{file:never}'] };
const preview = { action: 'previewLocal', authorize: true };
const bind = (token: string) => ({ action: 'bindLocal', token, label: 'Studio', acceptCharges: true } as const);
const linux = { skip: process.platform !== 'linux' };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'oc-source-'));
  const home = join(dir, 'synthetic-home');
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
    await rm(dir, { recursive: true, force: true });
  });
  const configDir = join(home, '.config/opencode');
  const loginDir = join(home, '.local/share/opencode');
  for (const path of [configDir, loginDir]) await mkdir(path, { mode: 0o700, recursive: true });
  const path = join(configDir, 'opencode.json');
  const auth = join(loginDir, 'auth.json');
  const put = (body: unknown) => writeFile(path, JSON.stringify(body), { mode: 0o600 });
  await put(config);
  const command = join(dir, 'synthetic-cli');
  const content = 'inert test file';
  await writeFile(command, content, { mode: 0o700 });
  const probe = { id: 'opencode', label: 'OpenCode', enabled: true, available: true, version: '2.5.1', command,
    models: [{ id: 'opencode/big-pickle', efforts: [], label: 'Big Pickle' }], probedAt: 1 };
  const records = new Map<string, unknown>();
  const owner = Symbol('owner');
  const host = { isUser: (caller: unknown) => caller === owner, currentProbe: () => probe,
    trustedCliSha256: createHash('sha256').update(content).digest('hex') };
  const store = {
    async readRecord(id: string) { return structuredClone(records.get(id)); },
    async modifyRecord(id: string, mutate: (value: unknown) => Promise<unknown>) {
      records.set(id, await mutate(structuredClone(records.get(id))));
    },
    async deleteRecord(id: string) { records.delete(id); },
  };
  const create = () => createOpenCodeIdentities({ get: () => store }, host)!;
  const manager = create();
  const change = t.mock.fn();
  const scan = t.mock.fn((action: unknown) => manager.previewLocal(owner, action));
  const listener = { protocol: 'http:', host: '127.0.0.1', port: 8080 };
  const route = openCodeAccountRoute({ previewLocal: scan, manage: a => manager.manage(owner, a), busy: manager.busy, changed: change }, () => listener);
  const origin = 'http://127.0.0.1:8080';
  const post = async (action: unknown, expected = 200, from = origin) => {
    const reply = await route.fetch(new Request(origin + route.path, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: from }, body: JSON.stringify(action),
    }));
    assert.equal(reply.status, expected);
    assert.equal(reply.headers.get('cache-control'), 'no-store');
    const text = await reply.text();
    assert.doesNotMatch(text, /apiKey|sourceHash|binding"|keyHash|synthetic-key|do-not-execute|file:never|synthetic-home/);
    return JSON.parse(text);
  };
  return { dir, path, put, auth, command, manager, owner, probe, route, post, records, create, scan, change, listener };
}

test('list, discovery and revocation never open local files, even for a saved identity', linux, async t => {
  const f = await fixture(t);
  const reads: string[] = [];
  const original = fs.open;
  const watch = t.mock.method(fs, 'open', (path: string, flags: number) => {
    if (path === process.env.HOME || /\/(?:auth|opencode)\.json$/.test(path)) reads.push(path);
    return original(path, flags);
  });
  syncBuiltinESMExports();
  try {
    await f.post({ action: 'list' });
    await f.manager.routingAccounts(f.command);
    assert.deepEqual(reads, []);
    const result = await f.post(preview);
    assert.equal(reads.length, 2);
    assert.ok(reads.at(-1)!.endsWith('/opencode.json'));
    const { accounts: [{ accountId }] } = await f.post(bind(result.providers[0].token));
    reads.length = 0;
    await f.create().routingAccounts(f.command);
    await f.post({ action: 'list' });
    await f.post({ action: 'setEnabled', accountId, enabled: false });
    await f.post({ action: 'remove', accountId });
    assert.deepEqual(reads, []);
  } finally { watch.mock.restore(); syncBuiltinESMExports(); }
});

test('only a secure owner POST previews fixed sources, with single-use consent for an unchanged binding', linux, async t => {
  const f = await fixture(t);
  const { route, post, scan, change, manager, listener } = f;
  assert.equal(route.auth, 'required');
  await assert.rejects(manager.previewLocal({}, preview));
  await assert.rejects(manager.previewLocal(f.owner, { ...preview, path: f.path }));
  await post({ action: 'list' });
  assert.deepEqual(await manager.routingAccounts(), []);
  await post(preview, 403, 'https://untrusted.example');
  listener.host = '0.0.0.0';
  await post(preview, 403);
  listener.host = '127.0.0.1';
  for (const action of [{ action: 'previewLocal' }, { ...preview, authorize: false }, { ...preview, path: f.path },
    { ...preview, home: f.dir }, { ...preview, apiKey: key }, { ...preview, baseURL }]) await post(action, 400);
  assert.equal(scan.mock.callCount(), 0);
  const { providers: [{ token, ...details }], issues } = await post(preview);
  assert.deepEqual(details, source);
  assert.deepEqual(issues, ['ignored']);
  assert.equal(change.mock.callCount(), 0);
  assert.equal(f.records.size, 0);
  for (const patch of [{ acceptCharges: false }, { acceptCharges: undefined }, { provider: 'studio' },
    { apiKey: key }, { baseURL }, { models: source.models }, { accountId: 'oc-other' }])
    await post({ ...bind(token), ...patch }, 400);
  listener.host = '0.0.0.0';
  await post(bind(token), 403);
  listener.host = '127.0.0.1';
  await post(bind('0'.repeat(48)), 409);
  await f.put({ ...config, changed: true });
  await post(bind(token), 409);
  await f.put(config);
  await post(bind(token), 409);
  const next = (await post(preview)).providers[0].token;
  const { accounts: [account] } = await post(bind(next));
  await post(bind(next), 409);
  assert.equal(f.records.size, 1);
  assert.ok(!JSON.stringify([...f.records]).includes(key));
  const { accountId } = account;
  assert.deepEqual(account.local, source);
  assert.equal(account.explicitOnly, true);
  await post({ action: 'rename', accountId, label: 'copy ' + key }, 409);
  const grant = (f.records.get('octopus/opencode-zen') as any).payload.accounts[0].origin;
  assert.equal(await localBindingKey(grant), key);
  await f.put({ providers: { studio: { ...provider, settings: { ...provider.settings, baseURL: 'https://other.example' } } } });
  await assert.rejects(localBindingKey(grant));
  await unlink(f.path);
  const restarted = f.create();
  assert.deepEqual((await restarted.routingAccounts())[0]?.local, source);
  await post({ action: 'setEnabled', accountId, enabled: false });
  assert.deepEqual(await restarted.routingAccounts(), []);
  assert.deepEqual((await post({ action: 'remove', accountId })).accounts, []);
});

test('preview expires and rejects changed CLI bytes, source links, oversized files, private data and incompatible shapes', linux, async t => {
  const { post, put, path, auth, command, records } = await fixture(t);
  const token = (await post(preview)).providers[0].token;
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now + 300001);
  await post(bind(token), 409);
  clock.mock.restore();
  const other = (await post(preview)).providers[0].token;
  await writeFile(command, 'unapproved binary');
  await post(bind(other), 409);
  assert.equal(records.size, 0);
  const rejected = async (reason: string) => {
    const response = await post(preview);
    assert.deepEqual(response.providers, []);
    assert.ok(response.issues.includes(reason), JSON.stringify(response.issues));
  };
  await chmod(path, 0o644);
  await rejected('unsafe');
  await chmod(path, 0o600);
  await link(path, auth);
  await rejected('unsafe');
  await unlink(path);
  await symlink(auth, path);
  await rejected('unsafe');
  await unlink(path);
  await rejected('config');
  await writeFile(path, '{' + key, { mode: 0o600 });
  await rejected('format');
  await writeFile(path, 'x'.repeat(524289));
  await rejected('unsafe');
  for (const baseURL of ['http://model.example', 'https://localhost', 'https://127.0.0.1', 'https://2130706433',
    'https://[::1]', 'https://a.internal', 'https://user@host.example', 'https://model.example:444',
    'https://model.example/v1?key=x', 'https://model.example/a/../v1', 'https://model.example/{env:PATH}',
    'https://model.example/%2F', 'https://model.example/v1#info']) {
    await put({ providers: { studio: { ...provider, settings: { baseURL, apiKey: key } } } });
    await rejected('target');
  }
  for (const [patch, reason] of [
    [{ package: 'user-script' }, 'package'], [{ settings: { baseURL, headers: {}, apiKey: key } }, 'format'],
    [{ settings: { baseURL, apiKey: '{env:MY_KEY}' } }, 'credential'], [{ models: { [key]: {} } }, 'credential'],
    [{ models: { alias: { modelID: 'other' } } }, 'models'], [{ models: { alpha: { package: 'script' } } }, 'models'],
    [{ models: { 'other/../path': {} } }, 'models'], [{ models: {} }, 'models'], [{ plugin: 'script' }, 'format'],
  ] as const) {
    await put({ providers: { studio: { ...provider, ...patch } } });
    await rejected(reason);
  }
  await put({ providers: { opencode: provider } });
  await rejected('format');
  await put({ providers: { studio: { ...provider, models: { 'org/beta:free': {} } } } });
  assert.deepEqual((await post(preview)).providers[0].models, ['studio/org/beta:free']);
  await put({ ...config, disabled_providers: ['studio'] });
  await rejected('disabled');
  await put({ providers: { other: { ...provider, package: 'other' }, studio: {
    ...provider, settings: { baseURL, apiKey: 'other-synthetic-bearer' }, models: { [key]: {} },
  } } });
  await rejected('credential');
  await put({ provider: { studio: { npm: '@ai-sdk/openai-compatible', options: { baseURL }, models: provider.models } } });
  await writeFile(auth, JSON.stringify({ studio: { type: 'oauth', access: key, refresh: key } }));
  await rejected('credential');
  await writeFile(auth, JSON.stringify({ studio: { type: 'api', key } }));
  assert.equal((await post(preview)).providers[0].source, 'login');
});

test('UI sends no local key or paths, drops unexpected fields and rejects stale detection', linux, async t => {
  const { post, probe } = await fixture(t);
  const page = { baseURI: 'http://127.0.0.1:8080/', origin: 'http://127.0.0.1:8080' };
  const previous = ['document', 'location'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
  Object.assign(globalThis, { document: page, location: page });
  t.after(() => {
    for (const [name, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name);
    }
  });
  const signal = AbortSignal.timeout(5000);
  const access = { list: { accounts: [], limit: 16, canSubmitApiKey: true }, status: probe, savedEnabled: true, live: true, expiresAt: undefined };
  const mock = t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    assert.equal(url.href, page.baseURI + 'api/octopus/accounts/opencode');
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'same-origin');
    assert.doesNotMatch(String(init.body), /baseURL|path|apiKey|synthetic-key|model\.example/);
    const result = await post(JSON.parse(String(init.body)));
    if (result.providers) {
      result.providers[0].apiKey = key;
      result.issues.push(key);
    } else result.accounts[0].local.apiKey = key;
    return Response.json({ ...result, raw: key });
  });
  await assert.rejects(previewLocalProviders(signal, { ...access, live: false }));
  assert.equal(mock.mock.callCount(), 0);
  const shown = await previewLocalProviders(signal, access);
  const action = bind(shown.providers[0]!.token);
  await assert.rejects(manageAccounts('opencode', action, signal, { ...access, expiresAt: 1 }));
  const list = await manageAccounts('opencode', action, signal, access);
  assert.deepEqual(list.accounts[0]?.local, source);
  assert.ok(!JSON.stringify([shown, list]).includes(key));
  assert.equal(mock.mock.callCount(), 2);
});

test('isolated config and model union only include the authorized IDs, with no user options or inherited keys', () => {
  const model = source.models[0]!;
  const settings = localProviderConfig(source, model);
  assert.ok(!JSON.stringify(settings).includes(key));
  assert.ok(!JSON.stringify(settings).includes(baseURL));
  assert.equal(settings.small_model, model);
  assert.deepEqual(settings.enabled_providers, ['studio']);
  assert.deepEqual(Object.keys(settings.providers.studio!.models), ['alpha']);
  assert.equal(settings.providers.studio!.package, compatiblePackage);
  assert.equal(settings.providers.studio!.settings.baseURL, 'http://127.0.0.1:18443/v1');
  assert.deepEqual(settings.permissions, [{ action: '*', resource: '*', effect: 'deny' }]);
  assert.deepEqual(settings.policies.filter(p => p.effect === 'allow').map(p => p.resource), ['studio']);
  assert.throws(() => localProviderConfig(source, 'studio/beta'));
  assert.throws(() => localProviderConfig({ ...source, baseURL: 'http://127.0.0.1' }, model));
  const zen = { accountId: 'a', label: 'A', explicitOnly: true as const, enabled: true };
  const { models, accounts } = openCodeInventory({ models: [{ id: 'opencode/big-pickle', label: 'anon', efforts: [] }],
    keylessCatalog: freeCatalog('big-pickle'), zenCatalog: freeCatalog('big-pickle') }, [
    zen, { ...zen, accountId: 'b', local: source }, { ...zen, accountId: 'c', local: { ...source, models: [model] } },
  ]);
  assert.deepEqual(models.map(m => m.id), ['opencode/big-pickle', ...source.models]);
  assert.deepEqual(accounts.map(a => a.models), [['opencode/big-pickle'], source.models, [model]]);
});

// This test environment cannot bind sockets. Exercise the actual request
// listener with in-memory streams and intercept both DNS and HTTPS.
let socket: Server;
export function createServer(...args: Parameters<typeof httpServer>) {
  socket = httpServer(...args);
  socket.listen = ((path: string, ready: () => void) => {
    assert.match(path, /^\/proc\/self\/fd\/\d+\/provider\.sock$/);
    ready();
    return socket;
  }) as typeof socket.listen;
  return socket;
}
const upstream: { options: any; body: string }[] = [];
let upstreamStatus = 200;
let echo = false;
let resolutions = 0;
let addresses = ['8.8.8.8'];
export async function lookup(hostname: string) {
  assert.equal(hostname, 'model.example');
  resolutions++;
  return addresses.map(address => ({ address }));
}
export function request(options: any, receive: (response: Readable) => void) {
  return Object.assign(new EventEmitter(), {
    setTimeout() {}, destroy() {},
    end(body: Buffer) {
      upstream.push({ options, body: String(body) });
      const chunks = echo ? [key.slice(0, 5), key.slice(5)] : ['data: offline', '-answer\n\n'];
      receive(Object.assign(Readable.from(chunks.map(text => Buffer.from(text))), {
        statusCode: upstreamStatus,
        headers: { 'content-type': 'text/event-stream', 'set-cookie': key, location: 'https://other.example' },
      }));
    },
  });
}

test('private turn socket opens on confirmed ACP selection and never becomes a forwarding proxy', linux, async t => {
  const path = new URL('../src/adapter/engines/opencode/local-provider.ts?fixture', import.meta.url).href;
  const replaced = new Set<string>();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === path && ['node:dns/promises', 'node:https', 'node:http'].includes(specifier)) {
        replaced.add(specifier);
        return { url: import.meta.url, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  const { openLocalProvider } = await import(path).finally(() => hooks.deregister());
  assert.equal(replaced.size, 3);
  const f = await fixture(t);
  const controller = new AbortController();
  const model = 'studio/alpha';
  const selection = { model, accountId: 'oc-' + 'a'.repeat(32), check() {} };
  const chat = { model: 'alpha', messages: [{ role: 'user', content: 'offline request' }], stream: true };
  function send(body: any = chat, path = '/v1/chat/completions', headers = {}, method = 'POST') {
    return new Promise<number>((resolve, reject) => {
      const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { method, url: path,
        headers: { host: '127.0.0.1:18443', 'content-type': 'application/json', 'x-untrusted': 'ignore', ...headers } });
      const res = Object.assign(new PassThrough(), {
        statusCode: 0, headersSent: false, headers: {} as Record<string, string>,
        writeHead(status: number, fields = {}) {
          this.statusCode = status;
          this.headersSent = true;
          this.headers = fields;
          return this;
        },
      });
      let text = '';
      res.on('data', data => { text += data; });
      res.on('error', reject);
      res.on('end', () => {
        assert.ok(!res.headers.location && !res.headers['set-cookie']);
        assert.equal(text, res.statusCode === 200 ? 'data: offline-answer\n\n' : '');
        resolve(res.statusCode);
      });
      socket.emit('request', req, res);
    });
  }

  for (const address of ['10.0.0.1', '127.0.0.1', '169.254.169.254', '::1', '100.64.0.1', '192.168.0.1', '224.0.0.1']) {
    addresses = ['8.8.8.8', address];
    const gate = await openLocalProvider(f.dir, source, model, key, controller.signal);
    try {
      gate.submit();
      assert.equal(await send(), 502);
      assert.equal(upstream.length, 0);
    } finally { await gate.close(); }
  }
  addresses = ['8.8.8.8'];
  resolutions = 0;
  const gate = await openLocalProvider(f.dir, source, model, key, controller.signal);
  try {
    assert.equal(await send(), 403);
    for (const mode of ['other', 'duplicate', 'mismatch']) {
      await assert.rejects(exchange(peer(mode), controller.signal, { model, prompt: 'test', selection }, key, gate), /opencode_model/);
      assert.equal(await send(), 403);
    }
    assert.equal(resolutions, 0);
    await assert.rejects(exchange(peer('ok'), controller.signal, { model, prompt: 'test' }, key, gate), /opencode_model/);
    const result = await exchange(peer('ok'), controller.signal, { model, prompt: 'test', selection }, key, gate);
    assert.equal(result.answer, 'safe answer');
    const [client, remote] = duplexPair();
    socket.emit('connection', client);
    const closed = once(client, 'close');
    remote.write('CONNECT other.example:443 HTTP/1.1\r\nHost: other.example:443\r\n\r\n');
    await closed;
    remote.destroy();
    for (const body of [{ ...chat, model: 'v2.5' }, { ...chat, models: ['other'] }, { ...chat, provider: 'other' },
      { ...chat, messages: [{ content: [{ type: 'image_url', image_url: { url: 'https://other.example' } }] }] }])
      assert.equal(await send(body), 403);
    for (const path of ['https://other.example/v1/chat/completions', '/v1/responses', '/v1/chat/completions?other=1'])
      assert.equal(await send(chat, path), 403);
    for (const headers of [{ host: 'other.example' }, { authorization: 'Bearer bad' }, { 'proxy-authorization': 'bad' }])
      assert.equal(await send(chat, undefined, headers), 403);
    assert.equal(await send(chat, undefined, {}, 'PUT'), 403);
    assert.equal(resolutions, 0);
    assert.equal(await send(chat, undefined, { authorization: 'Bearer octopus-sandbox-only' }), 200);
    assert.equal(upstream.length, 1);
    const { options, body } = upstream[0]!;
    assert.deepEqual(JSON.parse(body), chat);
    assert.equal(options.hostname, '8.8.8.8');
    assert.equal(options.servername, 'model.example');
    assert.equal(options.path, '/compatible-mode/v1/chat/completions');
    assert.equal(options.port, 443);
    assert.equal(options.rejectUnauthorized, true);
    assert.deepEqual(options.headers, { host: 'model.example', authorization: 'Bearer ' + key,
      'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    addresses = ['127.0.0.1'];
    upstreamStatus = 307;
    assert.equal(await send(), 502);
    assert.equal(resolutions, 1);
    assert.equal(upstream.length, 2);
    assert.equal(upstream.at(-1)!.options.hostname, '8.8.8.8');
    upstreamStatus = 200;
    echo = true;
    await assert.rejects(send(), /Invalid provider response/);
    controller.abort();
    assert.equal(await send(), 403);
    assert.equal(upstream.length, 3);
  } finally { await gate.close(); }
});

function peer(mode: string) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  const reply = (body: object) => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\n');
  child.stdin.on('data', data => {
    const { id, method } = JSON.parse(String(data));
    const model = mode === 'other' ? 'other/model' : 'studio/alpha';
    const configOptions = [{ id: 'model', type: 'select', currentValue: mode === 'mismatch' ? 'wrong' : model,
      options: mode === 'duplicate' ? [{ value: model }, { value: model }] : [{ value: model }] }];
    const sessionId = 'ses_fixture';
    if (method === 'initialize') reply({ id, result: { protocolVersion: 1, agentInfo: { version: '2.5.1' } } });
    else if (method === 'session/prompt') {
      reply({ method: 'session/update', params: { sessionId, update: {
        sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'safe answer' },
      } } });
      reply({ id, result: { stopReason: 'end_turn' } });
    } else reply({ id, result: { sessionId, configOptions } });
  });
  return child as any;
}
