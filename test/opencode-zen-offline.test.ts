// Opt-in witness: OPENCODE_SMOKE_BIN=/path/to/the/pinned/opencode node --experimental-strip-types test/opencode-zen-offline.test.ts
// No provider dialer is available to this test's sandbox. Its only upstream is a
// synthetic server on the private Unix socket mounted by the real launcher.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { lstat, mkdir, mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { test } from 'node:test';
import { bindOpenCodeCli } from '../src/adapter/engines/opencode/pinned-cli.ts';
import { zenConfig as productionConfig } from '../src/adapter/engines/opencode/zen.ts';
export { deliverZenConfig, zenMount, zenTools } from '../src/adapter/engines/opencode/zen.ts';

const build = '68a16c6e3c1ee6d1872bfdc8d5f42aeedfed863cfff3fc4a69e895678d9e025b';
const model = 'opencode/deepseek-v4.1-flash-free';
const marker = 'sk-synthetic-' + randomBytes(24).toString('hex');
const evidence = { accepted: 0, rejected: 0 };
export const proxyPort = 18443;
export const proxyUrl = 'http://127.0.0.1:' + proxyPort;

// Only this checkout fixture adds the loopback URL. Use the same model, config
// FD, permissions, IPC and DB code as an authenticated turn.
export function zenConfig(...args: Parameters<typeof productionConfig>) {
  const config = productionConfig(...args);
  Object.assign(config.providers.opencode.settings, { baseURL: proxyUrl + '/fixture/v1' });
  return config;
}

export async function providerTunnel(directory: string) {
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST');
      assert.equal(req.url, '/fixture/v1/chat/completions');
      assert.ok(req.headers.authorization === 'Bearer ' + marker);
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        assert.ok(body.length <= 1_048_576);
      }
      assert.ok(!body.includes(marker));
      const request = JSON.parse(body);
      assert.equal(request.model, model.split('/')[1]);
      const base = { id: 'chatcmpl-offline-' + ++evidence.accepted, model: request.model, created: 1 };
      const message = { role: 'assistant', content: 'offline-success' };
      if (request.stream) {
        const frames = [{ delta: message, finish_reason: null }, { delta: {}, finish_reason: 'stop' }];
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(frames.map(choice => 'data: ' + JSON.stringify({ ...base, object: 'chat.completion.chunk',
          choices: [{ index: 0, ...choice }] }) + '\n\n').join('') + 'data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: 'stop' }] }));
      }
    } catch { evidence.rejected++; res.writeHead(400).end(); }
  });
  const dir = await open(directory);
  try {
    await new Promise<void>((ok, fail) => {
      server.once('error', fail);
      server.listen('/proc/self/fd/' + dir.fd + '/provider.sock', ok);
    });
  } catch (error) { await dir.close(); throw error; }
  return async () => {
    await new Promise<void>(ok => { server.close(() => ok()); server.closeAllConnections(); });
    await dir.close();
  };
}

test('2.5.1 offline Zen witness requires the exact synthetic Authorization on every request and a clean resume', {
  skip: !process.env.OPENCODE_SMOKE_BIN || process.platform !== 'linux', timeout: 60_000,
}, async t => {
  const path = new URL('../src/adapter/engines/opencode/sandbox.ts?offlineZen', import.meta.url).href;
  const replaced = new Set<string>();
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === path && ['./zen.ts', './provider-tunnel.ts'].includes(specifier)) {
        replaced.add(specifier);
        return { url: import.meta.url, shortCircuit: true };
      }
      return next(specifier, context);
    },
  });
  const { sandboxSession } = await import(path).finally(() => hooks.deregister()) as
    typeof import('../src/adapter/engines/opencode/sandbox.ts');
  assert.equal(replaced.size, 2);
  const command = process.env.OPENCODE_SMOKE_BIN!;
  const binding = await bindOpenCodeCli(command, build);
  const root = await mkdtemp(join(tmpdir(), 'oc-witness-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'db');
  await mkdir(dataDir, { mode: 0o700 });
  const workspace = await open(root);
  t.after(() => workspace.close());
  let reads = 0;
  const input = { command, workspace, dataDir, signal: AbortSignal.timeout(45_000), prompt: 'offline check', model,
    identity: { digest: build, binding, async readKey() { reads++; return marker; } } };
  if ((await lstat('/usr/bin/bwrap').catch(() => undefined))?.uid !== 0) {
    await assert.rejects(sandboxSession(input), /Untrusted|ENOENT/);
    assert.equal(reads, 0);
    t.skip('No trusted system bwrap. Verified rejection before the credential read.');
    return;
  }
  const first = await sandboxSession(input);
  assert.equal(first.answer, 'offline-success');
  const count = evidence.accepted;
  assert.ok(count > 0);
  const next = await sandboxSession({ ...input, thread: first.thread });
  assert.equal(next.answer, 'offline-success');
  assert.equal(next.thread, first.thread);
  assert.equal(reads, 2);
  assert.ok(evidence.accepted > count);
  assert.equal(evidence.rejected, 0);
  assert.ok(!(await readFile(join(dataDir, 'opencode.db'))).includes(marker));
});
