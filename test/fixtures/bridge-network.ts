import { Agent as HttpAgent, Server, request } from 'node:http';
import { duplexPair } from 'node:stream';
import type { TestContext } from 'node:test';

// Exercise Node's HTTP client, parser and both production listeners on stream pairs.
// The OS bind/mount and real CLI are separate integration witnesses.
export function memoryNetwork(t: TestContext) {
  const servers = new Map<string | number, Server>();
  const bindings = new Map<Server, string | number>();
  const credentials: string[] = [];
  let unix: string;
  let next = 21000;
  t.mock.method(Server.prototype, 'listen', function(this: Server, ...args: unknown[]) {
    const key = typeof args[0] === 'string' ? args[0] : ++next;
    if (typeof key === 'string') unix = key;
    else this.prependListener('request', req => { if (req.headers.authorization) credentials.push(req.headers.authorization); });
    servers.set(key, this);
    bindings.set(this, key);
    queueMicrotask(args.at(-1) as () => void);
    return this;
  });
  t.mock.method(Server.prototype, 'address', function(this: Server) { return { port: bindings.get(this) }; });
  t.mock.method(Server.prototype, 'close', function(this: Server, done: () => void) {
    servers.delete(bindings.get(this)!);
    queueMicrotask(done);
    return this;
  });
  t.mock.method(HttpAgent.prototype, 'createConnection', (options: { port?: number; socketPath?: string; path?: string }) => {
    const server = servers.get(options.socketPath ?? options.path ?? Number(options.port));
    if (!server) throw new Error('Closed fixture endpoint');
    const [client, peer] = duplexPair();
    server.emit('connection', peer);
    return client;
  });
  function post(body: unknown, options: { port?: number; path?: string; headers?: Record<string,string> } = {}) {
    const content = JSON.stringify(body);
    return new Promise<{ status: number; value: any }>((resolve, reject) => {
      const req = request({ ...(options.port ? { port: options.port } : { socketPath: unix }),
        agent: false, method: 'POST', path: '/mcp', ...options,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(content), ...options.headers } }, res => {
        let text = '';
        res.setEncoding('utf8').on('data', data => { text += data; });
        res.on('end', () => resolve({ status: res.statusCode!, value: text ? JSON.parse(text) : undefined }));
      });
      req.on('error', reject).end(content);
    });
  }
  const rpc = (method: string, id?: number | string, params = {}) => post({ jsonrpc: '2.0', method, id, params });
  return { post, rpc, credentials, servers };
}
