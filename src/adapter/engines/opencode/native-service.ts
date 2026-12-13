import { once } from 'node:events';
import { request, type IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import { OPEN_CODE_VERSION } from '../../../core/opencode.ts';
import { modelLimit, providerLimit, type ProviderSnapshot } from '../../../core/opencode-providers.ts';
import { lockService } from './service-peer.ts';
import { projectProviders, serviceRows } from './service-catalog.ts';

const limits = { info: 64 * 1024, integration: 1024 * 1024, provider: 2 * 1024 * 1024, model: 16 * 1024 * 1024 };
type Service = Awaited<ReturnType<typeof lockService>>;

// One direct socket per GET. Supplying createConnection without an agent
// prevents pooling, proxy resolution and any fallback dial after verification.
async function read(service: Service, resource: keyof typeof limits, signal: AbortSignal) {
  signal.throwIfAborted();
  const host = '127.0.0.1';
  const socket = connect({ host, port: service.port, family: 4, signal });
  socket.on('error', () => socket.destroy());
  try {
    await once(socket, 'connect', { signal });
    const authorization = await service.authorize(socket);
    signal.throwIfAborted();
    if (socket.destroyed || !socket.writable) throw new Error();
    const req = request({ host, port: service.port, method: 'GET', path: '/api/' + resource, signal,
      maxHeaderSize: 8192, createConnection: () => socket });
    req.on('error', () => socket.destroy());
    req.setHeader('Authorization', authorization);
    req.setHeader('Accept', 'application/json');
    req.setHeader('Connection', 'close');
    const response = once(req, 'response', { signal });
    req.end();
    const [res] = await response as [IncomingMessage];
    if (res.statusCode !== 200 || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(res.headers['content-type'] ?? '') ||
        res.headers['content-encoding'] || Number(res.headers['content-length']) > limits[resource]) throw new Error();
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of res) {
      signal.throwIfAborted();
      bytes += chunk.length;
      if (bytes > limits[resource]) throw new Error();
      chunks.push(chunk);
    }
    if (!res.complete) throw new Error();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
  } finally { socket.destroy(); }
}

export async function readNativeProviders(caller: AbortSignal): Promise<ProviderSnapshot> {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(12_000)]);
  try {
    const service = await lockService(signal);
    try {
      const info = await read(service, 'info', signal) as { version?: unknown; pid?: unknown };
      if (info?.version !== OPEN_CODE_VERSION || info.pid !== service.pid) throw new Error();
      const rows = async (name: 'integration' | 'provider' | 'model', limit: number) =>
        serviceRows(await read(service, name, signal), service.home, limit);
      const result = projectProviders(await rows('integration', providerLimit), await rows('provider', providerLimit),
        await rows('model', modelLimit));
      service.checkOutput(JSON.stringify(result));
      signal.throwIfAborted();
      return result;
    } finally { await service.close(); }
  } catch {
    // Filesystem errors, native response bodies and parser diagnostics are private.
    throw new Error('OpenCode service unavailable');
  }
}
