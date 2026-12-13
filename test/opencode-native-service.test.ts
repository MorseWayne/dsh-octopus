import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { registerHooks } from 'node:module';
import { Duplex, Readable } from 'node:stream';
import { test } from 'node:test';
import { verifyDigest, OPENCODE_ELF_SHA256 } from '../src/adapter/engines/opencode/pinned-cli.ts';
import { projectProviders } from '../src/adapter/engines/opencode/service-catalog.ts';
import { nativeSendMs } from '../src/core/opencode-native-text.ts';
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
    bodies: [...payloads] as unknown[], status: 200, type: 'application/json', extraHeader: '', hang: false, hangAt: -1, postStatus: 200,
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
          if (state.hang || index === state.hangAt) return;
          const body = JSON.stringify(state.bodies[index]);
          queueMicrotask(() => {
            socket.push('HTTP/1.1 ' + (String(chunk).startsWith('POST ') ? state.postStatus : state.status) + ' fixture\r\nContent-Type: ' + state.type +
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
const saved = Object.freeze({ enabled:true });
const enabled = () => saved;
const route = () => openCodeProviderRoute(() => listener, lifetime, undefined, enabled);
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
  assert.deepEqual(result, { partial: false, textEnabled: true, sources: ['google', 'google-ai-plan'].map((id, i) => ({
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
  assert.deepEqual(await (await handler.fetch(post())).json(), { partial: false, textEnabled: true, sources: [] });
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
  assert.deepEqual(await response.json(), { partial: false, textEnabled: false, sources: [] });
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

async function prepareTask(handler = route(), text = prompt, witness = witnesses[0]!) {
  const { ref, responses } = catalog(witness);
  mock.state.bodies = [...responses, ...responses, success];
  const snapshot = await (await handler.fetch(post())).json();
  assert.doesNotMatch(JSON.stringify(snapshot), /private-test|generativelanguage|settings|password|ticket|accountId/);
  assert.equal(snapshot.textEnabled, true);
  const offer = snapshot.sources[0].models[0].textOffer;
  assert.match(offer, /^[a-f0-9]{48}$/);
  const review = {action:'prepareText', model:ref, offer, prompt:text, review:true};
  const reply = await handler.fetch(post(review));
  assert.equal(reply.status, 200);
  const {ticket, model, expiresAt} = await reply.json();
  assert.equal(model, ref);
  assert.match(ticket, /^[a-f0-9]{48}$/);
  assert.notEqual(ticket, offer);
  assert.ok(expiresAt > Date.now() && expiresAt <= Date.now() + 60_000);
  assert.equal(mock.state.connects, 4);
  const send = { action:'sendText', ticket, model:ref, prompt:text, confirmSend:true, allowRetries:true, acceptMultipleCharges:true };
  return { handler, review, send };
}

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
  assert.equal(state.verified, 9);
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
  assert.equal(mock.state.connects, 4);
  assert.deepEqual(outbound(), []);
});

nativeTest('edited prompts or models consume the ticket and cannot be repaired into a replay', async () => {
  for (const patch of [{ prompt:prompt.trim() }, {model:'google/gemini-2.5-pro'}]) {
    mock = fixture();
    const {handler, send} = await prepareTask();
    assert.equal((await handler.fetch(post({...send,...patch}))).status, 409);
    assert.equal((await handler.fetch(post(send))).status, 409);
    assert.equal(mock.state.connects, 4);
  }
});

nativeTest('a new review supersedes the previous ticket and expiry is checked again at the final socket', async t => {
  const now = Date.now();
  t.mock.method(Date, 'now', () => mock.state.connects === 9 ? now + 60_000 : now);
  const {handler,review,send} = await prepareTask();
  const next = await (await handler.fetch(post(review))).json();
  assert.notEqual(next.ticket, send.ticket);
  assert.equal((await handler.fetch(post(send))).status, 409);
  assert.equal(mock.state.connects, 4);
  assert.equal((await handler.fetch(post({...send, ticket:next.ticket}))).status, 409);
  assert.equal(mock.state.verified, 9);
  assert.equal(outbound().length, 0);
});

nativeTest('a fresh catalog invalidates both the previous review and its offer', async () => {
  const {handler,review,send} = await prepareTask();
  const result = await (await handler.fetch(post())).json();
  assert.notEqual(result.sources[0].models[0].textOffer, review.offer);
  assert.equal((await handler.fetch(post(review))).status, 409);
  assert.equal((await handler.fetch(post(send))).status, 409);
  assert.equal(mock.state.connects, 8);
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
    assert.equal(mock.state.connects,4);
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

nativeTest('service replacement, project scope, lost listener trust or an unverified POST socket blocks the prompt', async () => {
  for (const reason of ['instance','password','peer','scope','listener','echo']) {
    mock = fixture();
    let checks = 0;
    const handler = openCodeProviderRoute(() => reason === 'listener' && ++checks > 3 ? undefined : listener, lifetime, undefined, enabled);
    const {send} = await prepareTask(handler, reason === 'echo' ? secret : prompt);
    if (reason === 'instance') mock.state.file.id = 'different';
    if (reason === 'password') mock.state.file.password = 'Y'.repeat(43);
    if (reason === 'peer') mock.state.failAt = 9;
    if (reason === 'scope') mock.state.bodies[7] = {location:{directory:'/project'}, data:[chat]};
    assert.equal((await handler.fetch(post(send))).status, 409, reason);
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
    const {handler,send} = await prepareTask(openCodeProviderRoute(() => listener,
      reason === 'unload' ? controller.signal : lifetime, undefined, enabled));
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
    await t.waitFor(() => assert.equal(mock.state.closeCount,9));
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
  const handler = openCodeProviderRoute(() => listener, lifetime, undefined, () => current);
  for (const readOnly of [handler, openCodeProviderRoute(() => listener, lifetime)]) {
    mock = fixture();
    mock.state.bodies = google;
    const result = await (await readOnly.fetch(post())).json();
    assert.equal(result.textEnabled,false);
    assert.equal(result.sources[0].models[0].ref,ref);
    assert.equal(result.sources[0].models[0].textOffer,undefined);
  }
  for (const change of ['disabled','re-enabled','before-prepare']) {
    mock = fixture();
    current = saved;
    const {review,send} = await prepareTask(handler);
    current = change === 're-enabled' ? {...saved} : undefined;
    if (change === 'before-prepare') assert.equal((await handler.fetch(post(review))).status,409);
    assert.equal((await handler.fetch(post(send))).status,409);
    current = saved;
    assert.equal((await handler.fetch(post(send))).status,409);
    assert.equal(mock.state.connects,4);
  }
});

nativeTest('last-moment disable, change of model definition and removal of the last key block before POST', async () => {
  for (const change of ['disable','pricing','last-key','package','endpoint','activation','custom','sibling']) {
    mock = fixture();
    const current = () => change === 'disable' && mock.state.connects === 9 ? undefined : saved;
    const handler = openCodeProviderRoute(() => listener,lifetime,undefined,current);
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
  assert.equal(mock.state.connects,0);
  assert.equal((await handler.fetch(padded(1024))).status,200);
  mock = fixture();
  const {send} = await prepareTask(handler, '文'.repeat(4000));
  assert.equal((await handler.fetch(post(send))).status,200);
  assert.equal(outbound().length,1);
});

nativeTest('withdrawal after submission withholds the answer and reports an unknown outcome', async () => {
  const handler = openCodeProviderRoute(() => listener,lifetime,undefined,() => outbound().length ? undefined : saved);
  const {send} = await prepareTask(handler);
  const reply = await handler.fetch(post(send));
  assert.equal(reply.status,502);
  assert.deepEqual(await reply.json(), {error:'outcome_unknown'});
  assert.equal((await handler.fetch(post(send))).status,409);
  assert.equal(outbound().length,1);
});
