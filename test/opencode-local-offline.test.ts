// OPENCODE_SMOKE_BIN=/absolute/path/to/opencode node --experimental-strip-types --test test/opencode-local-offline.test.ts
// Run in its own test process. Only the host relay's DNS and HTTPS imports
// are synthetic. The CLI, ACP, config pipe, socat, Unix socket and DB are real.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, open, readdir, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, Server } from 'node:http';
import type { RequestOptions } from 'node:https';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { bindOpenCodeCli, OPENCODE_ELF_SHA256 } from '../src/adapter/engines/opencode/pinned-cli.ts';

const digest = '68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b';
const model = 'studio/alpha';
const hostname = 'studio.offline.invalid';
// The production IP filter rejects documentation subnets. This value is
// compared in memory by request() and is never passed to a network API.
const address = '93.184.216.34';
const local = { provider: 'studio', baseURL: 'https://' + hostname + '/compatible-mode/v1',
  models: [model], source: 'login' as const };
const nonce = () => randomBytes(16).toString('hex');
const marker = 'sk-synthetic-' + nonce();
const stop = new AbortController();
let violation: string | undefined;
let sequence = 0;
function turn(previous?: { prompt: string; answer: string }) {
  return { prompt: 'Offline check ' + nonce(), answer: 'offline-' + nonce(), previous,
    reads: 0, dns: 0, incoming: 0, streams: 0, completions: 0, matched: 0 };
}
let active: ReturnType<typeof turn>;

// The relay converts exceptions to HTTP errors. Preserve a closed diagnostic
// and stop the turn even if the CLI would otherwise retry an invalid request.
function requireOffline(ok: unknown, reason: string): asserts ok {
  if (ok) return;
  violation ??= reason;
  stop.abort();
  throw new Error(reason);
}

export async function lookup(host: string, options: { family: number; all: boolean }) {
  requireOffline(host === hostname && options.family === 4 && options.all === true && ++active.dns === 1,
    'Unexpected DNS lookup outside the single approved destination');
  return [{ address, family: 4 }];
}

function reply(body: Buffer) {
  requireOffline(body.length > 0 && body.length <= 4 * 1024 * 1024 && !body.includes(marker) &&
    !body.includes(hostname), 'Unexpected model request size or host-only data in the body');
  const input = JSON.parse(body.toString('utf8'));
  requireOffline(input.model === 'alpha' && Array.isArray(input.messages) && input.messages.length &&
    (input.stream === undefined || typeof input.stream === 'boolean'), 'Expected an alpha chat completion');
  const contains = (role: string, text: string) => input.messages.some((message: { role: string; content: unknown }) =>
    message.role === role && JSON.stringify(message.content ?? '').includes(text));
  // Title and summary calls can share the selected model. Only the actual
  // conversation, including its restored history, can earn this turn's nonce.
  const previous = active.previous;
  const main = contains('user', active.prompt) && (!previous ||
    (contains('user', previous.prompt) && contains('assistant', previous.answer)));
  if (main) active.matched++;
  const message = { role: 'assistant', content: main ? active.answer : 'Offline auxiliary response' };
  const base = { id: 'chatcmpl-offline-' + ++sequence, model: 'alpha', created: Math.floor(Date.now() / 1000) };
  const usage = { prompt_tokens: 16, completion_tokens: 8, total_tokens: 24 };
  const stream = input.stream === true;
  if (stream) active.streams++;
  else active.completions++;
  const chunks = stream ? [
    { choices: [{ index: 0, delta: message, finish_reason: null }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage },
  ].map(frame => 'data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk', ...frame }) + '\n\n')
    .concat('data: [DONE]\n\n') : [JSON.stringify({ ...base, object: 'chat.completion', usage,
      choices: [{ index: 0, message, finish_reason: 'stop' }] })];
  return Object.assign(Readable.from(chunks.map(chunk => Buffer.from(chunk)), { objectMode: false }), {
    statusCode: 200, headers: { 'content-type': stream ? 'text/event-stream' : 'application/json' },
  });
}

export function request(options: RequestOptions, receive: (response: Readable) => void) {
  const headers = options.headers as Record<string, unknown>;
  requireOffline(active.dns === 1 && options.hostname === address && options.port === 443 &&
    options.servername === hostname && options.rejectUnauthorized === true && options.agent === false &&
    options.method === 'POST' && options.path === '/compatible-mode/v1/chat/completions',
    'Unexpected HTTPS destination, method or TLS policy');
  requireOffline(headers.host === hostname && headers.authorization === 'Bearer ' + marker &&
    headers['content-type'] === 'application/json' && Object.keys(headers).length === 4,
    'Missing synthetic host authorization or unexpected forwarded headers');
  return Object.assign(new EventEmitter(), {
    setTimeout() {}, destroy() {},
    end(body: Buffer) {
      requireOffline(Buffer.isBuffer(body) && body.length === headers['content-length'], 'Invalid request framing');
      receive(reply(body));
    },
  });
}

test('pinned OpenCode 2.5.1 uses the private compatible-provider relay and restores the original conversation', {
  skip: !process.env.OPENCODE_SMOKE_BIN || process.platform !== 'linux' || process.arch !== 'x64',
  timeout: 70_000,
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'oc-local-offline-'));
  const home = join(root, 'home');
  const dataDir = join(root, 'db');
  const project = join(root, 'project');
  const oldHome = process.env.HOME;
  t.after(async () => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    await rm(root, { recursive: true, force: true });
  });
  for (const path of [home, dataDir, project]) await mkdir(path, { mode: 0o700 });
  process.env.HOME = home;

  const sandbox = new URL('../src/adapter/engines/opencode/sandbox.ts?offlineLocal', import.meta.url);
  const provider = new URL('./local-provider.ts', sandbox).href;
  const replaced = new Set<string>();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === provider && (specifier === 'node:dns/promises' || specifier === 'node:https')) {
        replaced.add(specifier);
        return { url: import.meta.url, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  const { sandboxSession } = await import(sandbox.href).finally(() => hooks.deregister()) as
    typeof import('../src/adapter/engines/opencode/sandbox.ts');
  // A cached provider or a changed import graph must fail before launching anything.
  assert.deepEqual(replaced, new Set(['node:dns/promises', 'node:https']));
  assert.equal(OPENCODE_ELF_SHA256, digest);
  const { localProviderConfig } = await import('../src/adapter/engines/opencode/local-provider.ts');
  const config = localProviderConfig(local, model);
  assert.deepEqual(config.enabled_providers, ['studio']);
  assert.equal(config.providers.studio!.package, '@opencode/ai/providers/openai-compatible');
  assert.equal(config.providers.studio!.settings.baseURL, 'http://127.0.0.1:18443/v1');
  assert.ok(!JSON.stringify(config).includes(marker) && !JSON.stringify(config).includes(hostname));
  const command = process.env.OPENCODE_SMOKE_BIN!;
  const binding = await bindOpenCodeCli(command, digest);
  const signal = AbortSignal.any([t.signal, stop.signal, AbortSignal.timeout(55_000)]);
  const workspace = await open(project);
  const selection = { model, accountId: 'oc-' + nonce(), check() { signal.throwIfAborted(); } };
  const identity = { digest, binding, local, async readKey() { active.reads++; return marker; } };

  // Observe the real HTTP parser before the relay replaces client headers.
  // Subscribers must not throw, even on a rejected request.
  const incoming = channel('http.server.request.start');
  const inspect = (event: unknown) => {
    const { request: req, server } = event as { request: IncomingMessage; server: Server };
    const socket = server.address();
    active.incoming++;
    if (typeof socket !== 'string' || !socket.endsWith('/provider.sock') || req.method !== 'POST' ||
        req.url !== '/v1/chat/completions' || req.headers.host !== '127.0.0.1:18443' ||
        JSON.stringify(req.rawHeaders).includes(marker)) {
      violation ??= 'Unexpected CLI request or host credential on the private socket';
      stop.abort();
    }
  };
  async function run(thread?: string) {
    active = turn(thread ? active : undefined);
    const input = { command, workspace, dataDir, signal, selection, identity, model, prompt: active.prompt,
      ...(thread && { thread }), checkWorkspace() { signal.throwIfAborted(); } };
    const result = await sandboxSession(input);
    assert.ok(!JSON.stringify(result).includes(marker));
    assert.equal(result.version, '2.5.1');
    assert.ok(result.thread);
    assert.equal(active.reads, 1);
    assert.equal(active.dns, 1);
    assert.equal(active.incoming, active.streams + active.completions);
    assert.ok(active.matched > 0, 'No upstream request contained the current prompt and expected history');
    assert.equal(result.answer, active.answer);
    assert.ok(!(await readFile(join(dataDir, 'opencode.db'))).includes(marker));
    assert.deepEqual(await readdir(home), []);
    t.diagnostic(`${thread ? 'Resume' : 'New session'} received ${active.streams} SSE and ${active.completions} JSON requests`);
    return result;
  }
  incoming.subscribe(inspect);
  try {
    const first = await run();
    assert.equal(first.resumedVia, undefined);
    const next = await run(first.thread);
    assert.equal(next.thread, first.thread);
    assert.ok(next.resumedVia === 'load' || next.resumedVia === 'resume');
  } finally {
    incoming.unsubscribe(inspect);
    await workspace.close();
    if (violation) assert.fail(violation);
  }
});
