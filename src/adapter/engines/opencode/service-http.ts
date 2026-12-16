import { once } from 'node:events';
import { request, type Agent, type IncomingMessage } from 'node:http';
import { OpenCodeFailure, type OpenCodeVersion, type ServiceDiagnosticReason } from '../../../core/opencode.ts';

const limits = { info: 64 * 1024, integration: 1024 * 1024, provider: 2 * 1024 * 1024, model: 16 * 1024 * 1024,
  'experimental/usage/limits': 512 * 1024 };
type Send = { model: {providerID: string; id: string}; prompt: string; beforeSend(): void };
export type SessionRead = { thread: string; part: 'info' | 'messages' | 'inbox' | 'instructions'; cursor?: string };
export const SAFE_CURSOR_RE = /^[a-zA-Z0-9_.:-]{1,256}$/;
function sessionPath({ thread, part, cursor }: SessionRead) {
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(thread)) throw new Error();
  const path = '/session/' + thread;
  if (part === 'instructions') return '/api/experimental' + path + '/instructions/entries';
  if (part === 'messages') {
    if (cursor !== undefined) {
      if (!SAFE_CURSOR_RE.test(cursor)) throw new Error();
      return '/api' + path + '/message?limit=200&order=asc&cursor=' + encodeURIComponent(cursor);
    }
    return '/api' + path + '/message?limit=200&order=asc';
  }
  return '/api' + path + (part === 'inbox' ? '/inbox' : '');
}

type Resource = keyof typeof limits | 'session' | 'generate';
export type ServiceWarning = {
  stage: 'verify' | 'start' | 'warmup' | 'request' | 'exit';
  resource?: Resource;
  reason: ServiceDiagnosticReason;
  httpStatus?: number;
  attempt?: number;
  elapsedMs?: number;
  exitCode?: number;
};

export type Service = {
  cwd: string;
  instance: string;
  version: OpenCodeVersion;
  pid: number;
  port: number;
  authorization: string;
  agent: Agent;
  checkOutput(text: string): void;
  warn(event: ServiceWarning): void;
};

// GETs share a bounded pool. A generation has its own socket and exactly one
// write, after the last policy check. No redirects, proxy or retry path.
export async function exchange(service: Service, resource: keyof typeof limits | Send | SessionRead, signal: AbortSignal) {
  signal.throwIfAborted();
  const send = typeof resource !== 'string' && 'prompt' in resource;
  const limit = send ? 192 * 1024 : typeof resource === 'string' ? limits[resource]
    : resource.part === 'messages' ? 8 * 1024 * 1024 : limits.info;
  const path = send ? '/api/experimental/generate/text' : typeof resource === 'string' ? '/api/' + resource : sessionPath(resource);
  const payload = send ? JSON.stringify({ model: resource.model, prompt: resource.prompt }) : undefined;
  if (send) service.checkOutput(resource.prompt.replace(/[\s\u200b-\u200f\ufeff]/g, ''));
  const req = request({ host: '127.0.0.1', family: 4, port: service.port, method: send ? 'POST' : 'GET', path,
    signal, maxHeaderSize: 8192, agent: send ? false : service.agent });
  // Late socket errors after cancellation must never reach the host logger.
  req.on('error', () => {});
  let complete = false;
  const started = Date.now();
  try {
    req.setHeader('Authorization', service.authorization);
    req.setHeader('Accept', 'application/json');
    if (send && payload) {
      req.setHeader('Content-Type', 'application/json');
      req.setHeader('Content-Length', Buffer.byteLength(payload));
      const [socket] = await once(req, 'socket', { signal });
      if (socket.connecting) await once(socket, 'connect', { signal });
      signal.throwIfAborted();
      if (socket.destroyed || !socket.writable) throw new Error();
      resource.beforeSend();
    }
    const response = once(req, 'response', { signal });
    req.end(payload);
    const [res] = await response as [IncomingMessage];
    if (res.statusCode !== 200) {
      service.warn({ stage: 'request', resource: typeof resource === 'string' ? resource : send ? 'generate' : 'session',
        reason: 'http', ...(Number.isInteger(res.statusCode) && { httpStatus: res.statusCode! }), elapsedMs: Date.now() - started });
      throw res.statusCode === 401 ? new OpenCodeFailure('opencode_auth') : new OpenCodeFailure('opencode_service', 'http');
    }
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(res.headers['content-type'] ?? '') ||
        res.headers['content-encoding'] || Number(res.headers['content-length']) > limit) throw new Error();
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of res) {
      signal.throwIfAborted();
      bytes += chunk.length;
      if (bytes > limit) throw new Error();
      chunks.push(chunk);
    }
    if (!res.complete) throw new Error();
    complete = true;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    service.checkOutput(text);
    return JSON.parse(text) as unknown;
  } finally { if (!complete) req.destroy(); }
}

export async function apiRequest(
  service: Service,
  options: { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; path: string; body?: unknown; limit?: number },
  signal: AbortSignal,
): Promise<unknown> {
  signal.throwIfAborted();
  const limit = options.limit ?? 1024 * 1024;
  const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  const req = request({
    host: '127.0.0.1',
    family: 4,
    port: service.port,
    method: options.method,
    path: options.path,
    signal,
    maxHeaderSize: 8192,
    agent: options.method === 'GET' ? service.agent : false,
  });
  req.on('error', () => {});
  let complete = false;
  try {
    req.setHeader('Authorization', service.authorization);
    req.setHeader('Accept', 'application/json');
    if (payload !== undefined) {
      req.setHeader('Content-Type', 'application/json');
      req.setHeader('Content-Length', Buffer.byteLength(payload));
    }
    const response = once(req, 'response', { signal });
    req.end(payload);
    const [res] = await response as [IncomingMessage];
    if (res.statusCode === 204) {
      res.resume();
      complete = true;
      return undefined;
    }
    if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
      const errChunks: Buffer[] = [];
      let errBytes = 0;
      for await (const chunk of res) {
        if (errBytes < 4096) {
          errChunks.push(chunk);
          errBytes += chunk.length;
        }
      }
      complete = true;
      if (res.statusCode === 401) throw new OpenCodeFailure('opencode_auth');
      throw new OpenCodeFailure('opencode_service', 'http');
    }
    if (res.headers['content-encoding'] || Number(res.headers['content-length']) > limit) {
      throw new Error('Oversized OpenCode API response');
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of res) {
      signal.throwIfAborted();
      bytes += chunk.length;
      if (bytes > limit) throw new Error('Oversized OpenCode API response');
      chunks.push(chunk);
    }
    if (!res.complete) throw new Error('Truncated OpenCode API response');
    complete = true;
    if (!bytes) return undefined;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    service.checkOutput(text);
    return JSON.parse(text) as unknown;
  } finally {
    if (!complete) req.destroy();
  }
}
