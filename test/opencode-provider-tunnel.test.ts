import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { constants } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair, type Duplex } from 'node:stream';
import { test, type TestContext } from 'node:test';
import * as tls from 'node:tls';
import { createProviderProxy, providerTunnel, proxyPort, proxyUrl } from '../src/adapter/engines/opencode/provider-tunnel.ts';

const request = 'CONNECT opencode.ai:443 HTTP/1.1\r\nHost: opencode.ai:443\r\n\r\n';
const established = 'HTTP/1.1 200 Connection Established\r\n\r\n';
const limits = { handshakeMs: 2000, connectMs: 2000, idleMs: 2000 };

function pair(t: TestContext) {
  const ends = duplexPair();
  t.after(() => ends.forEach(stream => stream.destroy()));
  return ends;
}

function fixture(t: TestContext, timeouts = limits) {
  const [client, peer] = pair(t);
  const [upstream, provider] = pair(t);
  const started = Promise.withResolvers<void>();
  const dial = t.mock.fn(() => { started.resolve(); return upstream; });
  const proxy = createProviderProxy(dial, timeouts);
  proxy.server.emit('connection', client); // Same Node HTTP parser used by the Unix server.
  t.after(proxy.disconnect);
  return { peer, client, provider, upstream, dial, proxy, started: started.promise };
}

async function bytes(stream: Duplex, length: number): Promise<Buffer> {
  let data;
  while ((data = stream.read(length)) === null) await once(stream, 'readable');
  return data;
}

test('split CONNECT, coalesced TLS bytes and bytes arriving during upstream connect retain order', { timeout: 4000 }, async t => {
  const { peer, provider, upstream, dial, started } = fixture(t);
  const hello = Buffer.from([22, 3, 3, 0, 4, 1, 0, 255, 128]);
  peer.write(request.slice(0, -1));
  assert.equal(dial.mock.callCount(), 0);
  peer.write(Buffer.concat([Buffer.from('\n'), hello]));
  peer.write(hello);
  await started;
  assert.deepEqual(dial.mock.calls.map(c => c.arguments), [[]]);
  upstream.emit('connect');
  assert.equal(String(await bytes(peer, established.length)), established);
  assert.deepEqual(await bytes(provider, hello.length * 2), Buffer.concat([hello, hello]));
  const reply = Buffer.from([23, 3, 3, 0, 3, 0, 128, 255]);
  provider.write(reply);
  assert.deepEqual(await bytes(peer, reply.length), reply);
});

test('an offline TLS peer can return 429 intact through a single CONNECT', { timeout: 4000 }, async t => {
  const { peer, provider, upstream, dial, started } = fixture(t);
  // TLS-PSK authenticates this synthetic peer without a certificate or network access.
  const psk = Buffer.alloc(32, 77);
  const common = { ciphers: 'PSK-AES128-GCM-SHA256', minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' } as const;
  const reply = 'HTTP/1.1 429 Too Many Requests\r\nRetry-After: 60\r\nContent-Length: 0\r\n\r\n';
  const origin = tls.createServer({ ...common, pskCallback: () => psk }, socket => {
    socket.once('data', () => socket.write(reply));
  });
  origin.emit('connection', provider);
  peer.write(request);
  await started;
  upstream.emit('connect');
  assert.equal(String(await bytes(peer, established.length)), established);
  const session = tls.connect({ ...common, socket: peer, checkServerIdentity: () => undefined, pskCallback: () => ({ psk, identity: 'offline' }) });
  t.after(() => session.destroy());
  await once(session, 'secureConnect');
  session.write('GET /test HTTP/1.1\r\nHost: opencode.ai\r\n\r\n');
  assert.equal(String(await bytes(session, reply.length)), reply);
  assert.equal(dial.mock.callCount(), 1);
});

test('other targets, methods, credentials, framing and oversized headers cannot open an upstream', { timeout: 4000 }, async t => {
  for (const [line, fields, code] of [
    ['CONNECT localhost:443', '', 403], ['CONNECT opencode.ai:444', '', 403],
    ['CONNECT opencode.ai:443@other', '', 403], ['CONNECT opencode.ai:443', 'Proxy-Authorization: Basic xyz\r\n', 403],
    ['CONNECT opencode.ai:443', 'Authorization: Bearer xyz\r\n', 403],
    ['CONNECT opencode.ai:443', 'Content-Length: 5\r\n', 403], ['GET /', '', 405],
  ] as const) {
    const { peer, dial } = fixture(t);
    peer.write(line + ' HTTP/1.1\r\nHost: opencode.ai:443\r\n' + fields + '\r\n');
    assert.equal(String(await bytes(peer, 12)), 'HTTP/1.1 ' + code);
    assert.equal(dial.mock.callCount(), 0);
  }
  const { peer, client, dial } = fixture(t);
  const closed = once(client, 'close');
  peer.write('CONNECT opencode.ai:443 HTTP/1.1\r\nX: ' + 'x'.repeat(9000));
  await closed;
  assert.equal(dial.mock.callCount(), 0);
});

test('bounds handshake, upstream connect and idle time; shutdown closes pending and established streams', { timeout: 4000 }, async t => {
  const partial = fixture(t, { ...limits, handshakeMs: 25 });
  const expired = once(partial.client, 'close');
  partial.peer.write('CONNECT ');
  await expired;
  assert.equal(partial.dial.mock.callCount(), 0);

  const waiting = fixture(t, { ...limits, connectMs: 25 });
  waiting.peer.write(request);
  assert.equal(String(await bytes(waiting.peer, 12)), 'HTTP/1.1 504');
  assert.ok(waiting.upstream.destroyed);

  const refused = fixture(t);
  refused.peer.write(request);
  await refused.started;
  refused.upstream.destroy(new Error('upstream refused'));
  assert.equal(String(await bytes(refused.peer, 12)), 'HTTP/1.1 502');
  assert.equal(refused.dial.mock.callCount(), 1);

  for (const mode of ['idle', 'pending shutdown', 'established shutdown']) {
    const connection = fixture(t, { ...limits, idleMs: 25 });
    const closed = once(connection.upstream, 'close');
    connection.peer.write(request);
    await connection.started;
    if (mode !== 'pending shutdown') {
      connection.upstream.emit('connect');
      await bytes(connection.peer, established.length);
    }
    if (mode !== 'idle') connection.proxy.disconnect();
    await closed;
    assert.ok(connection.client.destroyed);
  }
});

test('real socat accepts CONNECT on an unprivileged loopback port and relays over the private Unix socket', { timeout: 5000 }, async t => {
  if (process.platform !== 'linux' || !await access('/usr/bin/socat', constants.X_OK).then(() => true, () => false))
    return t.skip('The optional Linux OpenCode relay is not installed');
  assert.ok(proxyPort > 1023);
  assert.equal(proxyUrl, `http://127.0.0.1:${proxyPort}`);
  const dir = await mkdtemp(join(tmpdir(), 'octo-proxy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [upstream, provider] = pair(t);
  let close;
  try { close = await providerTunnel(dir, () => { queueMicrotask(() => upstream.emit('connect')); return upstream; }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    return t.skip('The execution sandbox denies socket creation (EPERM)');
  }
  try {
    // Port 0 reserves a fresh high port so this witness can run in the Host network namespace.
    const relay = spawn('/usr/bin/socat', ['-d', '-d', 'TCP4-LISTEN:0,bind=127.0.0.1,reuseaddr,fork', 'UNIX-CONNECT:provider.sock'],
      { cwd: dir, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    const stopped = new Promise<void>(resolve => relay.once('close', () => resolve()));
    try {
      const port = await new Promise<number>((resolve, reject) => {
        let log = '';
        relay.once('error', reject);
        relay.once('exit', () => reject(new Error(log)));
        relay.stderr.on('data', chunk => {
          log = (log + chunk).slice(-2048);
          const match = /listening on .*127\.0\.0\.1:(\d+)/i.exec(log);
          if (match) resolve(Number(match[1]));
        });
      });
      assert.ok(port > 1023);
      const client = connect(port, '127.0.0.1');
      try {
        await once(client, 'connect');
        const hello = Buffer.from([22, 3, 3, 0, 2, 0, 255]);
        client.write(Buffer.concat([Buffer.from(request), hello]));
        assert.equal(String(await bytes(client, established.length)), established);
        assert.deepEqual(await bytes(provider, hello.length), hello);
      } finally { client.destroy(); }
    } finally {
      if (relay.pid && relay.exitCode === null && relay.signalCode === null) process.kill(-relay.pid, 'SIGKILL');
      await stopped;
    }
  } finally { await close(); }
});
