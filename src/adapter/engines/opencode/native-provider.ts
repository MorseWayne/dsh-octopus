import { createServer } from 'node:http';
import { request } from 'node:https';
import { open } from 'node:fs/promises';
import { isOpenCodeModelId } from '../../../core/opencode.ts';
import { modelSettings, nativeChatBase, nativeChatPackage } from './catalog.ts';

export const nativeProviderPort = 18445;
const upstream = new URL(nativeChatBase + '/chat/completions');
// This is only the private socket path, never a client-provided destination.
const path = '/zen/v1/chat/completions';
const maxRequest = 2 * 1024 * 1024;

export function nativeProviderConfig(model: string) {
  if (!isOpenCodeModelId(model)) throw new Error('Invalid OpenCode native model');
  const tools = ['read', 'glob', 'grep', 'list', 'edit', 'write', 'shell'];
  const id = model.slice('opencode/'.length);
  const settings = { baseURL: `http://127.0.0.1:${nativeProviderPort}/zen/v1`, apiKey: 'public' };
  const pkg = nativeChatPackage;
  return {
    ...modelSettings(model),
    providers: { opencode: {
      package: pkg, settings, models: { [id]: {
        modelID: id, package: pkg, settings, capabilities: { tools: true, input: ['text'], output: ['text'] },
      } },
    } },
    permissions: [{ action: '*', resource: '*', effect: 'deny' }, ...tools.map(action => ({ action, resource: '*', effect: 'allow' }))],
    policies: [
      { action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: 'opencode', effect: 'allow' },
      ...['plugin.use', 'skill.use', 'websearch.use', 'integration.connect', 'tool.use'].map(action =>
        ({ action, resource: '*', effect: 'deny' })),
      ...tools.map(tool => ({ action: 'tool.use', resource: tool + ':*', effect: 'allow' }))],
  };
}

const allowedFields = new Set([
  'model', 'messages', 'tools', 'tool_choice', 'stream', 'stream_options', 'temperature', 'top_p',
  'max_tokens', 'max_completion_tokens', 'frequency_penalty', 'presence_penalty', 'stop', 'seed',
  'parallel_tool_calls', 'response_format', 'reasoning_effort',
]);

export function nativeCompletion(bytes: Buffer, model: string) {
  if (!isOpenCodeModelId(model) || bytes.length > maxRequest) throw new Error('invalid native completion');
  const body = JSON.parse(bytes.toString());
  if (!body || typeof body !== 'object' || body.model !== model.slice('opencode/'.length) ||
      Object.keys(body).some(key => !allowedFields.has(key)) || !Array.isArray(body.messages) ||
      !body.messages.every((message: Record<string, unknown>) => message &&
        ['system', 'developer', 'user', 'assistant', 'tool'].includes(String(message.role)) &&
        (typeof message.content === 'string' || (message.content == null && message.role === 'assistant') ||
          (Array.isArray(message.content) && message.content.every(part => part?.type === 'text' &&
            typeof part.text === 'string' && Object.keys(part).every(key => key === 'type' || key === 'text'))))) ||
      (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.some((tool: { type?: string }) => tool?.type !== 'function'))))
    throw new Error('invalid native completion');
  return Buffer.from(JSON.stringify(body));
}

/** One unauthenticated HTTPS request shape, no CONNECT, redirect, proxy or host headers. */
export async function nativeProviderRelay(directory: string, model: string, signal: AbortSignal, check: () => void) {
  const folder = await open(directory);
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10000 }, async (incoming, outgoing) => {
    if (incoming.method !== 'POST' || incoming.url !== path || incoming.headers.host !== `127.0.0.1:${nativeProviderPort}` ||
        (incoming.headers.authorization !== undefined && incoming.headers.authorization !== 'Bearer public') ||
        incoming.headers['proxy-authorization'] !== undefined || incoming.headers.origin !== undefined) {
      outgoing.writeHead(403).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let length = 0;
      for await (const chunk of incoming) {
        if ((length += chunk.length) > maxRequest) {
          incoming.destroy();
          return;
        }
        chunks.push(chunk);
      }
      const bytes = nativeCompletion(Buffer.concat(chunks), model);
      signal.throwIfAborted();
      check();
      const outbound = request({ hostname: upstream.hostname, port: 443, path: upstream.pathname, method: 'POST', agent: false,
        signal, timeout: 120000, headers: { authorization: 'Bearer public', 'content-type': 'application/json', 'content-length': bytes.length } }, response => {
        if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400) {
          response.destroy();
          outgoing.writeHead(502).end();
          return;
        }
        response.on('error', () => outgoing.destroy());
        outgoing.writeHead(response.statusCode ?? 502, {
          'content-type': response.headers['content-type'] ?? 'application/json',
        });
        response.pipe(outgoing);
      });
      outbound.on('timeout', () => outbound.destroy());
      outbound.on('error', () => {
        if (!outgoing.headersSent) outgoing.writeHead(502).end();
        else outgoing.destroy();
      });
      outgoing.on('close', () => outbound.destroy());
      outbound.end(bytes);
    } catch {
      if (!outgoing.headersSent && !outgoing.destroyed) outgoing.writeHead(400).end();
      else if (!outgoing.destroyed) outgoing.destroy();
    }
  });
  server.maxConnections = 8;
  server.on('connect', (_request, client) => client.destroy());
  server.on('upgrade', (_request, client) => client.destroy());
  try {
    signal.throwIfAborted();
    await new Promise<void>((yes, no) => {
      server.once('error', no);
      server.listen('/proc/self/fd/' + folder.fd + '/provider.sock', yes);
    });
  } catch (error) { await folder.close(); throw error; }
  return async () => {
    try {
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    } finally { await folder.close(); }
  };
}
