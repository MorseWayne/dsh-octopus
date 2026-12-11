import { open } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import type { Duplex } from 'node:stream';

export const proxyPort = 18443;
export const proxyUrl = `http://127.0.0.1:${proxyPort}`;
const authority = 'opencode.ai:443';
const defaultLimits = { handshakeMs: 5000, connectMs: 10000, idleMs: 120000 };

function permitted(request: IncomingMessage) {
  const h = request.headers;
  return request.url === authority &&
    (h.host === undefined || h.host === authority || h.host === 'opencode.ai') &&
    h['proxy-authorization'] === undefined && h.authorization === undefined &&
    h['transfer-encoding'] === undefined && (h['content-length'] ?? '0') === '0';
}

// The dialer receives no client-supplied arguments. Production always opens one
// direct TCP connection to the fixed provider, independent of the Host's proxy env.
export function createProviderProxy(dial: () => Duplex = () => connect(443, 'opencode.ai'), limits = defaultLimits) {
  const clients = new Set<Duplex>();
  const deadlines = new WeakMap<Duplex, NodeJS.Timeout>();
  const server = createServer({ maxHeaderSize: 8192 });
  server.maxConnections = 12;
  server.maxHeadersCount = 0; // Parse every field within the byte limit, including credentials.

  const clearDeadline = (client: Duplex) => clearTimeout(deadlines.get(client));
  const deadline = (client: Duplex, ms: number, expire: () => void) => {
    clearDeadline(client);
    const timer = setTimeout(expire, ms);
    deadlines.set(client, timer);
    return timer;
  };
  function reject(client: Duplex, status: string) {
    // Retain a short close deadline even if the requester never reads the response.
    deadline(client, limits.handshakeMs, () => client.destroy());
    client.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`, () => client.destroy());
  }

  server.on('connection', client => {
    clients.add(client);
    deadline(client, limits.handshakeMs, () => client.destroy());
    client.once('error', () => client.destroy());
    client.once('close', () => { clearDeadline(client); clients.delete(client); });
  });
  server.on('request', (_req, res) => {
    res.writeHead(405, { Connection: 'close', 'Content-Length': 0 }).end();
  });
  server.on('upgrade', (_req, client) => reject(client, '405 Method Not Allowed'));
  server.on('clientError', (_err, client) => client.destroy());
  server.on('connect', (request, client, head) => {
    if (!permitted(request)) return reject(client, '403 Forbidden');
    client.pause();
    let upstream: Duplex;
    try { upstream = dial(); }
    catch { return reject(client, '502 Bad Gateway'); }
    let established = false;
    const timer = deadline(client, limits.connectMs, () => {
      upstream.destroy();
      reject(client, '504 Gateway Timeout');
    });
    client.once('close', () => upstream.destroy());
    upstream.on('error', () => {
      if (established) client.destroy();
      else if (!client.destroyed && !client.writableEnded) reject(client, '502 Bad Gateway');
    });
    upstream.once('close', () => {
      if (!client.destroyed && !client.writableEnded) client.destroy();
    });
    upstream.once('connect', () => {
      if (client.destroyed || client.writableEnded || upstream.destroyed) return upstream.destroy();
      clearTimeout(timer);
      established = true;
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const idle = deadline(client, limits.idleMs, () => client.destroy());
      upstream.on('data', () => idle.refresh());
      client.on('data', () => idle.refresh());
      // Node's HTTP parser may already have read part of the TLS ClientHello.
      if (head.length) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });
  });
  return { server, disconnect() { for (const client of clients) client.destroy(); } };
}

export async function providerTunnel(directory: string, dial?: () => Duplex) {
  const { server, disconnect } = createProviderProxy(dial);
  const folder = await open(directory);
  try {
    // sockaddr_un also has a short pathname limit when DSH uses a long TMPDIR.
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen('/proc/self/fd/' + folder.fd + '/provider.sock', resolve);
    });
  } catch (error) {
    await folder.close();
    throw error;
  }
  return async () => {
    disconnect();
    try { await new Promise<void>(resolve => server.close(() => resolve())); }
    finally { await folder.close(); }
  };
}
