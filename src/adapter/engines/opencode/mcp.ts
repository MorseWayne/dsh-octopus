import { createServer, request } from 'node:http';
import { open } from 'node:fs/promises';
import { allowedOpenCodeModel } from '../../../core/opencode.ts';
import { checkSelection, modelSettings, type OpenCodeSelection } from './catalog.ts';

export const mcpPort = 18444;
const sandboxOrigin = `http://127.0.0.1:${mcpPort}`;
export const sandboxMcpUrl = sandboxOrigin + '/mcp';

/** Only the sandbox with this socket inode mounted can use this turn. Credentials
 * stay in the host process, including when OpenCode saves or logs ACP parameters. */
export async function openMcpSocket(directory: string, port: number, bearer: Buffer, signal: AbortSignal,
  delivered: (method: string) => void, current: () => boolean) {
  signal.throwIfAborted();
  const server = createServer({ maxHeaderSize: 8192 }, (req, res) => {
    if (signal.aborted || req.url !== '/mcp' || req.headers.authorization !== undefined ||
        (req.headers.origin !== undefined && req.headers.origin !== sandboxOrigin)) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    // Construct a new POST. Never forward the request target, Host, CONNECT,
    // Upgrade or user headers to the network. The upstream belongs to this turn.
    const upstream = request({ hostname: '127.0.0.1', port, path: '/mcp', method: 'POST', agent: false,
      headers: { authorization: bearer.toString(), 'content-type': 'application/json' } }, response => {
      if (!current()) {
        response.destroy();
        res.writeHead(403).end();
        return;
      }
      const method = response.headers['x-octopus-mcp-handshake'];
      if (response.statusCode === 200 && typeof method === 'string') res.once('finish', () => delivered(method));
      res.writeHead(response.statusCode ?? 502, { 'content-type': 'application/json' });
      response.on('error', () => res.destroy());
      response.pipe(res);
    });
    upstream.on('error', () => res.destroy());
    res.once('close', () => upstream.destroy());
    req.once('error', () => upstream.destroy());
    req.pipe(upstream);
  });
  server.maxConnections = 32;
  const folder = await open(directory);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen('/proc/self/fd/' + folder.fd + '/mcp.sock', resolve);
    });
  } catch (error) { await folder.close(); throw error; }
  let closing: Promise<void> | undefined;
  const close = () => closing ??= new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }).finally(() => folder.close());
  const abort = () => { void close().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  return async () => { signal.removeEventListener('abort', abort); await close(); };
}

export interface OpenCodeMcpGrant {
  context?: {
    bind(model: string, account: string | undefined, owner: string, path: string, verify: () => void): void;
    addFile(path: string, bytes: Buffer): void;
  };
  workspaceIdentity?: { path: string; dev: bigint; ino: bigint };
  revoke(): void;
  serverName: string;
  toolNames: readonly string[];
  openLogin?(): { type: 'http'; name: string; url: string; headers: {name:string;value:string}[] };
  openSocket(directory: string, signal: AbortSignal): Promise<() => Promise<void>>;
  waitUntilReady(signal: AbortSignal): Promise<void>;
  beginPrompt(rejectArguments?: (json: string) => boolean, model?: string): void;
  assertSucceeded(answer?: string): void;
}

// Enumeration has no model. Every actual shared prompt pins its auxiliary models.
export function keylessMcpConfig(
  grant: OpenCodeMcpGrant | undefined,
  model?: string,
  selection?: OpenCodeSelection,
  effort?: string,
) {
  const names = grant?.toolNames.map(name => grant.serverName + '_' + name) ?? [];
  const permissions = [
    { action: '*', resource: '*', effect: 'deny' },
    ...names.map(action => ({ action, resource: '*', effect: 'allow' })),
  ];
  if (grant && !grant.context && model === undefined) return { permissions };
  if (!grant) {
    if (!allowedOpenCodeModel(model) || effort !== undefined) throw new Error('Invalid OpenCode model');
  } else {
    checkSelection(model, selection, false, effort);
  }
  return {
    ...modelSettings(model!),
    policies: [
      { action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: 'opencode', effect: 'allow' },
      ...['plugin.use', 'skill.use', 'websearch.use', 'integration.connect', 'tool.use'].map(action =>
        ({ action, resource: '*', effect: 'deny' })),
      ...names.map(name => ({ action: 'tool.use', resource: name + ':*', effect: 'allow' })),
    ],
    permissions,
  };
}
