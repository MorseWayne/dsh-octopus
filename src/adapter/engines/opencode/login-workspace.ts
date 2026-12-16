import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { lstatSync, mkdirSync, realpathSync, rmdirSync } from 'node:fs';
import { normalizeWorktreeRelativePath } from '../../../core/local-agents.ts';
import { PreparationRefused } from '../../../core/dispatch-receipt.ts';
import { nativeExcludedName, snapshotDependencies, withNativeParent } from '../../dsh/opencode-native-worktree.ts';
import { DEFAULT_WORKTREE_SHARED_DIRS, runNativeGit } from '../../dsh/local-agent-worktree.ts';
import { type contextProjection, projectionTools, schema } from '../../dsh/opencode-projection.ts';
import { z } from 'zod';
import { OpenCodeFailure, workspaceGuard, type OpenCodeCode } from '../../../core/opencode.ts';
import type { LoginSelection } from './native-login.ts';
import { assertTrustedDirectory, trustedFile } from './sandbox.ts';

const name = 'octopus';
export const workspaceTool = name + '_workspace';
const command = z.strictObject({ command: z.string().min(1).max(65536).refine(s => !s.includes('\0')) });
const limit = 128 * 1024;
const maxOutputBytes = 16 * 1024;
const maxOutputKeepHead = 8 * 1024;
const maxOutputKeepTail = 6 * 1024;
const commandTimeoutMs = 60_000;
const denied = () => new OpenCodeFailure('opencode_denied');

function createBoundedStreamCollector(maxBytes = maxOutputBytes) {
  const headChunks: Buffer[] = [];
  let headBytes = 0;
  let tail = Buffer.alloc(0);
  let totalBytes = 0;
  let truncated = false;
  return {
    push(chunk: Buffer) {
      totalBytes += chunk.length;
      if (!truncated && headBytes + chunk.length <= maxBytes) {
        headChunks.push(chunk);
        headBytes += chunk.length;
        return;
      }
      if (!truncated) {
        const joined = Buffer.concat([...headChunks, chunk]);
        headChunks.length = 0;
        headChunks.push(joined.subarray(0, maxOutputKeepHead));
        headBytes = headChunks[0]!.length;
        tail = joined.subarray(Math.max(headBytes, joined.length - maxOutputKeepTail));
        truncated = true;
        return;
      }
      if (chunk.length >= maxOutputKeepTail) {
        tail = Buffer.from(chunk.subarray(chunk.length - maxOutputKeepTail));
      } else {
        const combined = Buffer.concat([tail, chunk]);
        tail = combined.subarray(Math.max(0, combined.length - maxOutputKeepTail));
      }
    },
    finish() {
      if (!truncated) return { text: Buffer.concat(headChunks).toString('utf8'), truncated: false };
      const omitted = Math.max(0, totalBytes - headBytes - tail.length);
      const text = `${Buffer.concat(headChunks).toString('utf8')}\n...[truncated ${omitted} bytes]...\n${tail.toString('utf8')}`;
      return { text, truncated: true };
    },
  };
}

// The authenticated ACP process never sees this writable mount. Commands have
// no OpenCode binary, credential directory, repository metadata or network.
async function commandRunner(checkout: string, shares: Map<string,string>, temp: string, signal: AbortSignal) {
  const bwrap = await trustedFile('/usr/bin/bwrap');
  const args = ['--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session',
    '--uid', '0', '--gid', '0', '--cap-drop', 'ALL', '--clearenv', '--proc', '/proc', '--dev', '/dev',
    '--tmpfs', '/tmp', '--tmpfs', '/home/agent', '--setenv', 'HOME', '/home/agent',
    '--setenv', 'PATH', '/bin:/workspace/node_modules/.bin', '--setenv', 'SHELL', '/bin/sh', '--setenv', 'TMPDIR', '/tmp',
    '--bind', checkout, '/workspace'];
  const lib = '/lib/x86_64-linux-gnu';
  const libs = await realpath(lib);
  await assertTrustedDirectory(libs, 0);
  const loader = '/lib64/ld-linux-x86-64.so.2';
  args.push('--ro-bind', libs, lib, '--ro-bind', await trustedFile(loader), loader);
  for (const bin of ['bash', 'cat', 'ls', 'sed', 'grep', 'mkdir', 'rm', 'find', 'env', 'cp', 'mv', 'wc', 'head', 'tail', 'sort', 'diff']) {
    args.push('--ro-bind', await trustedFile('/usr/bin/' + bin), '/bin/' + bin);
  }
  args.push('--symlink', '/bin/bash', '/bin/sh', '--symlink', '/bin/env', '/usr/bin/env');
  if (process.release.name === 'node' && !process.versions.electron) {
    // NVM prefixes can be group writable. Copy the running executable, never
    // resolve a fresh binary through PATH or mount the user's install prefix.
    const node = join(temp, 'node');
    await copyFile('/proc/self/exe', node);
    args.push('--ro-bind', node, '/bin/node');
    const npm = join(dirname(dirname(process.execPath)), 'lib/node_modules/npm');
    if (lstatSync(npm, { throwIfNoEntry: false })?.isDirectory() && realpathSync.native(npm) === npm) {
      const copy = join(temp, 'npm');
      mkdirSync(copy, { mode: 0o700 });
      snapshotDependencies(npm, copy, signal);
      args.push('--ro-bind', copy, '/runtime/npm', '--symlink', '/runtime/npm/bin/npm-cli.js', '/bin/npm',
        '--setenv', 'npm_config_offline', 'true', '--setenv', 'npm_config_update_notifier', 'false');
    }
  }
  const python = await trustedFile('/usr/bin/python3').catch(() => undefined);
  if (python) {
    const library = '/usr/lib/' + basename(python);
    await assertTrustedDirectory(library, 0);
    args.push('--ro-bind', library, library, '--ro-bind', python, '/bin/python3');
  }
  for (const [path, snapshot] of shares) args.push('--ro-bind', snapshot, '/workspace/' + path);
  args.push('--chdir', '/workspace', '--remount-ro', '/', '--', '/bin/bash', '-c');
  return (script: string, signal: AbortSignal) => new Promise<string>((resolve, reject) => {
    signal.throwIfAborted();
    for (const path of shares.keys()) {
      const dest = join(checkout, path);
      if (realpathSync.native(dest) !== dest || !lstatSync(dest).isDirectory()) throw new OpenCodeFailure('opencode_workspace');
    }
    const child = spawn(bwrap, [...args, script], {
      cwd: '/', env: {}, stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = createBoundedStreamCollector();
    const stderr = createBoundedStreamCollector();
    let timedOut = false;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      fn();
    };
    const cancel = () => { child.kill('SIGKILL'); };
    signal.addEventListener('abort', cancel, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, commandTimeoutMs);
    timer.unref?.();
    child.once('error', () => finish(() => reject(new OpenCodeFailure('opencode_workspace_execution'))));
    child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('close', (code) => finish(() => {
      if (signal.aborted) return reject(denied());
      const out = stdout.finish();
      const err = stderr.finish();
      const exitCode = timedOut ? 124 : (typeof code === 'number' ? code : 1);
      resolve(JSON.stringify({
        exitCode,
        stdout: out.text,
        stderr: err.text,
        ...(timedOut ? { timedOut: true } : {}),
        ...(out.truncated || err.truncated ? { truncated: true } : {}),
      }));
    }));
    child.stdin?.end();
  });
}

// One authenticated loopback MCP endpoint per turn. Discovery is harmless
// during session/load. No command can run until the exact model is confirmed.
export interface WorkspaceSetup {
  sharedDirs?: readonly string[];
  command?: string;
}

export async function openLoginWorkspace(checkout: string, signal: AbortSignal, check: () => void,
  source: string, temp: string, setup?: WorkspaceSetup, revalidate?: LoginSelection['revalidate']) {
  const shares = new Map<string,string>();
  // Apply the global defaults only to isolated worktrees. Never give a shell a
  // symlink to the user's checkout. Each turn gets a new read-only snapshot.
  for (const raw of setup ? setup.sharedDirs ?? DEFAULT_WORKTREE_SHARED_DIRS : []) {
    const path = normalizeWorktreeRelativePath(raw);
    if (!path || path.split('/').some(part => part !== 'node_modules' && part !== 'vendor' && nativeExcludedName(part)) ||
        [...shares.keys()].some(p => p.startsWith(path + '/') || path.startsWith(p + '/'))) throw denied();
    if (shares.has(path)) continue;
    const dir = join(source, path);
    if (!lstatSync(dir, {throwIfNoEntry:false})) continue;
    if (realpathSync.native(dir) !== dir || !lstatSync(dir).isDirectory()) throw denied();
    try { await runNativeGit(source, ['check-ignore', '--', path]); }
    catch (error) {
      if (!setup?.sharedDirs && (error as { code?: number }).code === 1) continue;
      throw new PreparationRefused('OpenCode shared directories must be ignored by Git.');
    }
    const snapshot = join(temp, 'shared-' + shares.size);
    mkdirSync(snapshot,{mode:0o700});
    snapshotDependencies(dir, snapshot, signal);
    withNativeParent(checkout, path, true, [], destination => mkdirSync(destination,{mode:0o700}));
    shares.set(path,snapshot);
  }
  const run = await commandRunner(checkout, shares, temp, signal);
  if (setup?.command) {
    await revalidate?.(signal, 'before_tool');
    workspaceGuard('before_tool', check);
    const result = JSON.parse(await run(setup.command, signal));
    await revalidate?.(signal, 'after_tool');
    workspaceGuard('after_tool', check);
    if (result.exitCode !== 0) throw new PreparationRefused('OpenCode isolated worktree setup failed.');
  }
  const tools = [schema('workspace', 'Run one Bash command in the isolated writable /workspace. Use cat, find, sed, Python or Node to inspect, edit files and test. No network, Git or host credentials.',
    { command: { type: 'string', minLength: 1, maxLength: 65536 } }, ['command'])];
  return openWorkspaceServer(signal, check, tools, false, (_, args, active) => {
    const input = command.safeParse(args);
    if (!input.success) throw new OpenCodeFailure('opencode_workspace_request');
    return run(input.data.command, active);
  }, () => {
    for (const path of shares.keys())
      withNativeParent(checkout, path, false, [], destination => rmdirSync(destination));
  }, revalidate);
}

export function openProjectionWorkspace(index: ReturnType<typeof contextProjection>, signal: AbortSignal, check: () => void,
  shell?: (script: string, active: AbortSignal) => Promise<string>, revalidate?: LoginSelection['revalidate']) {
  const tools = shell ? [...projectionTools, schema('workspace_shell',
    'Inspect filtered read-only /workspace with POSIX sh, cat, find, grep, sed, ls, head, tail, wc and sort. Private temporary /tmp per call. No network, Git history or credentials.',
    { command: { type: 'string', minLength: 1, maxLength: 65536 } }, ['command'])] : projectionTools;
  return openWorkspaceServer(signal, check, tools, true, async (tool, args, active) => {
    if (tool === 'workspace_shell' && shell) {
      const input = command.safeParse(args);
      if (!input.success) throw new OpenCodeFailure('opencode_workspace_request');
      return shell(input.data.command, active);
    }
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).some(k => k !== 'query' && k !== 'offset'))
      throw new OpenCodeFailure('opencode_workspace_request');
    try { return index.query(tool, args as Record<string, unknown>, () => {}); }
    catch { throw new OpenCodeFailure('opencode_workspace_request'); }
  }, index.clear, revalidate);
}

async function openWorkspaceServer(signal: AbortSignal, check: () => void, tools: ReturnType<typeof schema>[], readOnly: boolean,
  run: (tool: string, args: unknown, signal: AbortSignal) => Promise<string>, cleanup: () => void,
  revalidate?: LoginSelection['revalidate']) {
  signal.throwIfAborted();
  const token = 'Bearer ' + randomBytes(32).toString('hex');
  const lifetime = new AbortController();
  const active = AbortSignal.any([signal, lifetime.signal]);
  let armed = false, initialized = false, listed = false, calls = 0;
  const ready = Promise.withResolvers<void>();
  let pending: Promise<string> | undefined;
  // The client may collapse a local MCP error to an opaque failed ACP event.
  // Preserve only the first host-authored diagnostic, never the request or peer error.
  let failure: OpenCodeFailure | undefined;
  const record = (code: OpenCodeCode) => failure ??= new OpenCodeFailure(code);
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 10000 }, async (req, res) => {
    const reply = (status: number, body?: unknown) => {
      if (res.headersSent || res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (active.aborted || req.headers.authorization !== token || req.url !== '/mcp' ||
        req.headers.host !== '127.0.0.1:' + req.socket.localPort || req.headers.origin) return reply(403);
    if (req.method !== 'POST') return reply(405);
    let stage: OpenCodeCode = 'opencode_workspace_request';
    let requestId: string | number | undefined;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > limit) {
          if (armed) record('opencode_workspace_request');
          return reply(413);
        }
        chunks.push(chunk);
      }
      const { id, jsonrpc, method, params } = JSON.parse(Buffer.concat(chunks).toString());
      if (jsonrpc !== '2.0' || typeof method !== 'string') throw new Error();
      if (id === undefined && method.startsWith('notifications/')) return reply(202);
      if (typeof id !== 'string' && !Number.isSafeInteger(id)) throw new Error();
      requestId = id;
      const ok = (result: unknown) => reply(200, { jsonrpc, id, result });
      if (method === 'initialize') {
        initialized = true;
        const version = ['2025-11-25','2025-06-18','2025-03-26','2024-11-05'].includes(params?.protocolVersion)
          ? params.protocolVersion : '2025-06-18';
        return ok({ protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name, version: '1.0.0' } });
      }
      if (method === 'ping') return ok({});
      if (!initialized && method === 'tools/list') return reply(403);
      if (method === 'tools/list') {
        res.once('finish', () => { listed = true; ready.resolve(); });
        return ok({ tools });
      }
      if (method !== 'tools/call') return reply(200, { jsonrpc, id, error: { code: -32601, message: 'Unavailable' } });
      if (!armed || active.aborted || failure) return reply(403);
      if (pending) { record('opencode_busy'); return reply(409); }
      if (++calls > 128 || !tools.some(t => t.name === params?.name)) {
        record('opencode_denied');
        return reply(403);
      }
      stage = 'opencode_workspace_execution';
      // Reserve the single call slot through both asynchronous login checks.
      pending = (async () => {
        await revalidate?.(active, 'before_tool');
        active.throwIfAborted();
        if (!armed || failure) throw denied();
        workspaceGuard('before_tool', check);
        const text = await run(params.name, params.arguments === undefined ? {} : params.arguments, active);
        await revalidate?.(active, 'after_tool');
        return text;
      })();
      try {
        const text = await pending;
        active.throwIfAborted();
        if (!armed || failure) throw denied();
        workspaceGuard('after_tool', check);
        return ok({ content: [{ type: 'text', text }] });
      } finally { pending = undefined; }
    } catch (error) {
      const code = error instanceof OpenCodeFailure ? error.code : stage;
      if (armed && !active.aborted) {
        if (error instanceof OpenCodeFailure && error.guardStage) failure ??= error;
        else record(code);
      }
      if (requestId === undefined) return reply(400);
      const invalid = code === 'opencode_workspace_request';
      reply(200, { jsonrpc: '2.0', id: requestId, error: {
        code: invalid ? -32602 : -32603, message: invalid ? 'Invalid workspace tool arguments' : 'Workspace tool failed',
      } });
    }
  });
  server.maxConnections = 8;
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening', { signal: active });
    const address = server.address();
    if (!address || typeof address === 'string') throw denied();
    return {
      readOnly,
      toolNames: tools.map(tool => name + '_' + tool.name),
      get failure() { return failure; },
      descriptor: { type: 'http', name, url: 'http://127.0.0.1:' + address.port + '/mcp',
        headers: [{ name: 'Authorization', value: token }] },
      async waitUntilReady(disconnected: AbortSignal) {
        const deadline = AbortSignal.any([active, disconnected, AbortSignal.timeout(6000)]);
        const stopped = Promise.withResolvers<void>();
        const abort = () => stopped.resolve();
        deadline.addEventListener('abort', abort, {once:true});
        try {
          if (!deadline.aborted) await Promise.race([ready.promise, stopped.promise]);
          if (deadline.aborted || !listed) throw new OpenCodeFailure('opencode_mcp_handshake');
        } finally { deadline.removeEventListener('abort', abort); }
      },
      arm() {
        if (!listed || armed || active.aborted) throw new OpenCodeFailure('opencode_mcp_handshake');
        workspaceGuard('arm', check);
        armed = true;
      },
      finish() {
        if (failure) throw failure;
        if (!armed || pending || active.aborted) throw denied();
        armed = false;
        workspaceGuard('finish', check);
      },
      async close() {
        armed = false;
        lifetime.abort();
        server.close();
        server.closeAllConnections();
        await pending?.catch(() => {});
        cleanup();
      },
    };
  } catch (error) { server.close(); throw error; }
}

export type LoginWorkspace = Awaited<ReturnType<typeof openLoginWorkspace>>;
