import { lookup } from 'node:dns/promises';
import { open } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { request } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { OpenCodeLocalProvider } from '../../../core/local-agent-accounts.ts';
import { validLocalProvider } from '../../../core/opencode-local.ts';
import { OpenCodeFailure } from '../../../core/opencode.ts';
import { compatiblePackage } from './local-source.ts';
import { proxyUrl } from './provider-tunnel.ts';
import { validZenKey } from './zen.ts';

const loopback = new URL(proxyUrl).host;
const apiKey = 'octopus-sandbox-only';
const route = '/v1/chat/completions';

function selected(scope: OpenCodeLocalProvider, model: string) {
  if (!validLocalProvider(scope) || !scope.models.includes(model)) throw new OpenCodeFailure('opencode_model');
  return model.slice(scope.provider.length + 1);
}

// No source options, remote URL or real bearer token enter the sandbox.
export function localProviderConfig(scope: OpenCodeLocalProvider, model: string) {
  const modelID = selected(scope, model);
  const settings = { baseURL: proxyUrl + '/v1', apiKey };
  return {
    model, small_model: model, enabled_providers: [scope.provider],
    agents: { title: { model }, summary: { model }, compaction: { model } },
    providers: { [scope.provider]: {
      package: compatiblePackage, settings,
      models: { [modelID]: { modelID, package: compatiblePackage, settings,
        capabilities: { tools: true, input: ['text'], output: ['text'] } } },
    } },
    policies: [
      { action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: scope.provider, effect: 'allow' },
      ...['plugin.use', 'skill.use', 'websearch.use', 'integration.connect', 'tool.use'].map(action =>
        ({ action, resource: '*', effect: 'deny' })),
    ],
    permissions: [{ action: '*', resource: '*', effect: 'deny' }],
  };
}

const special = new BlockList();
for (const [base, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) special.addSubnet(base, prefix);

async function destination(hostname: string) {
  const addresses = await lookup(hostname, { family: 4, all: true });
  if (!addresses.length || addresses.some(row => !isIPv4(row.address) || special.check(row.address)))
    throw new OpenCodeFailure('opencode_denied');
  return addresses[0]!.address;
}

const fields = new Set(['model', 'messages', 'stream', 'stream_options', 'temperature', 'top_p', 'stop',
  'max_tokens', 'max_completion_tokens', 'presence_penalty', 'frequency_penalty', 'seed', 'response_format',
  'tools', 'tool_choice', 'parallel_tool_calls', 'reasoning_effort']);
async function chatBody(req: IncomingMessage, id: string) {
  if (req.method !== 'POST' || req.url !== route || req.headers.host !== loopback ||
      req.headers['proxy-authorization'] !== undefined || req.headers.origin !== undefined ||
      (req.headers.authorization !== undefined && req.headers.authorization !== 'Bearer ' + apiKey) ||
      !/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) return;
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const part of req) {
    if ((length += part.length) > 4 * 1024 * 1024) return;
    chunks.push(part);
  }
  // Re-encode to remove duplicate JSON names. Reject provider routing extensions,
  // alternate model lists and remote media references.
  const body = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)));
  if (body?.model !== id || !Array.isArray(body.messages) || !body.messages.length ||
      Object.keys(body).some(key => !fields.has(key)) ||
      body.messages.some((m: { content?: unknown }) => !m || (m.content != null && typeof m.content !== 'string' &&
        !(Array.isArray(m.content) && m.content.every(part => part?.type === 'text' && typeof part.text === 'string'))))) return;
  return Buffer.from(JSON.stringify(body));
}

// Keep a suffix between chunks so even a fragmented raw echo is held back.
function protectResponse(key: string) {
  let tail = Buffer.alloc(0);
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _, done) {
      const data = Buffer.concat([tail, chunk]);
      if ((bytes += chunk.length) > 16 * 1024 * 1024 || data.includes(key)) return done(new Error('Invalid provider response'));
      const split = Math.max(0, data.length - key.length + 1);
      tail = data.subarray(split);
      done(null, data.subarray(0, split));
    },
    flush(done) { done(null, tail); },
  });
}

async function relay(req: IncomingMessage, res: ServerResponse, url: URL, id: string,
  key: string, signal: AbortSignal, resolve: () => Promise<string>) {
  const body = await chatBody(req, id);
  if (!body || signal.aborted) return res.writeHead(403).end();
  const address = await resolve();
  if (signal.aborted || res.destroyed) return res.destroy();
  // Pin the resolved IPv4 for this turn. SNI, certificate verification and Host
  // use the approved hostname. No proxy environment, URL from the child or redirect.
  const upstream = request({
    method: 'POST', hostname: address, port: 443, servername: url.hostname, rejectUnauthorized: true,
    agent: false, signal, path: (url.pathname === '/' ? '' : url.pathname) + '/chat/completions',
    headers: { host: url.hostname, authorization: 'Bearer ' + key, 'content-type': 'application/json', 'content-length': body.length },
  }, response => {
    const status = response.statusCode ?? 502;
    const type = response.headers['content-type']?.split(';')[0]?.trim();
    if (status !== 200 || (type !== 'application/json' && type !== 'text/event-stream')) {
      res.writeHead([401, 403, 408, 429, 504].includes(status) ? status : 502).end();
      response.destroy();
      return;
    }
    res.writeHead(200, { 'content-type': type });
    void pipeline(response, protectResponse(key), res, { signal }).catch(() => res.destroy());
  });
  upstream.setTimeout(120_000, () => upstream.destroy());
  upstream.on('error', () => res.headersSent ? res.destroy() : res.writeHead(502).end());
  res.once('close', () => upstream.destroy());
  upstream.end(body);
}

/** Private Unix socket mounted in place of the Zen CONNECT tunnel. The gate
 * opens only after ACP confirms the exact model and the workspace is checked. */
export async function openLocalProvider(directory: string, scope: OpenCodeLocalProvider, model: string, key: string, signal: AbortSignal) {
  const id = selected(scope, model);
  if (!validZenKey(key)) throw new OpenCodeFailure('opencode_account');
  const url = new URL(scope.baseURL);
  let pinned: Promise<string> | undefined;
  let submitted = false;
  const resolve = () => pinned ??= destination(url.hostname);
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 30_000 }, (req, res) => {
    if (!submitted || signal.aborted) { res.writeHead(403).end(); return; }
    void relay(req, res, url, id, key, signal, resolve).catch(() => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
  });
  server.maxConnections = 8;
  server.on('connect', (_req, socket) => socket.destroy());
  server.on('upgrade', (_req, socket) => socket.destroy());
  const folder = await open(directory);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen('/proc/self/fd/' + folder.fd + '/provider.sock', resolve);
    });
  } catch (error) { await folder.close(); throw error; }
  return {
    model,
    submit() { signal.throwIfAborted(); submitted = true; },
    async close() {
      submitted = false;
      try {
        await new Promise<void>(resolve => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      } finally { await folder.close(); }
    },
  };
}
