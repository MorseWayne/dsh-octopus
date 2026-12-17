import { DEFAULT_NATIVE_STORAGE, type NativeStorage } from '../../../core/local-agents.ts';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { Agent } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { OpenCodeFailure, supportedOpenCodeVersion, type ServiceDiagnosticReason } from '../../../core/opencode.ts';
import { providerLimit } from '../../../core/opencode-providers.ts';
import { spawnOwnedProcess } from '../../acp/process-tree.ts';
import { buildIsolatedAgentEnv, envForLocalAgent } from '../../agents/cli.ts';
import type { AgentConfinement } from '../../sandbox/types.ts';
import { openNativeDirectory } from './native-directory.ts';
import { prepareOpenCodeConfigHomeWithFingerprint } from './host-config.ts';
import { serviceRows } from './service-catalog.ts';
import { exchange, type Service, type ServiceWarning } from './service-http.ts';

const failure = (reason: ServiceDiagnosticReason) => new OpenCodeFailure('opencode_service', reason);
const host = '127.0.0.1';
const MANAGED_SERVICE_CONFIG = JSON.stringify({
  update: 'disable',
  share: 'disabled',
  snapshots: false,
  automations: false,
  warming: false,
});

function firstPort(child: ChildProcess, signal: AbortSignal) {
  return new Promise<number>((resolve, reject) => {
    const stdout = child.stdout!;
    let line = Buffer.alloc(0);
    const abort = () => finish();
    function finish(port?: number) {
      signal.removeEventListener('abort', abort);
      stdout.off('data', read);
      stdout.resume();
      if (port) resolve(port);
      else reject(failure('protocol'));
    }
    function read(chunk: Buffer) {
      const end = chunk.indexOf(10);
      const part = end < 0 ? chunk : chunk.subarray(0, end);
      if (line.length + part.length > 4096) return finish();
      line = Buffer.concat([line, part]);
      if (end < 0) return;
      try {
        const { url } = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
        const match = typeof url === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})$/.exec(url);
        const port = match && Number(match[1]);
        finish(port && port <= 65535 ? port : undefined);
      } catch { finish(); }
    }
    signal.addEventListener('abort', abort, { once: true });
    stdout.on('data', read);
    if (signal.aborted) abort();
  });
}

function resolveStorage(options: Options): NativeStorage {
  return options.nativeStorage ?? (options.stateDir ? DEFAULT_NATIVE_STORAGE : 'shared');
}

async function dataDirectory(uid: number, signal: AbortSignal, options: Options) {
  const nativeStorage = resolveStorage(options);
  if (nativeStorage === 'isolated') options.checkWorkspace?.();
  const { directory, path, st } = await openNativeDirectory('data', homedir(), uid, signal, undefined, {
    stateDir: options.stateDir,
    nativeStorage,
  });
  await directory.close();
  const inheritHostConfig = options.inheritHostConfig?.() ?? true;
  const { configHome, fingerprint } = prepareOpenCodeConfigHomeWithFingerprint({
    stateDir: options.stateDir,
    nativeStorage,
    inheritHostConfig,
  });
  return {
    dir: path,
    home: dirname(path),
    configHome,
    nativeStorage,
    key: JSON.stringify([path, String(st.dev), String(st.ino), inheritHostConfig, configHome ?? '', fingerprint]),
  };
}

async function verifyInfo(service: Service, signal: AbortSignal, confined: boolean): Promise<string> {
  const info = await exchange(service, 'info', signal) as { version?: unknown; pid?: unknown };
  const pidValid = confined
    ? typeof info?.pid === 'number' && Number.isSafeInteger(info.pid) && info.pid > 0
    : Number.isSafeInteger(service.pid) && service.pid > 0 && info.pid === service.pid;
  if (!supportedOpenCodeVersion(info?.version) || !pidValid)
    throw failure('protocol');
  return info.version;
}

async function warmup(service: Service, parent: AbortSignal, ms: number) {
  const timeout = AbortSignal.timeout(ms);
  const signal = AbortSignal.any([parent, timeout]);
  for (let attempt = 0; ; attempt++) {
    try {
      if (serviceRows(await exchange(service, 'integration', signal), service.cwd, providerLimit).length) return;
      await delay([100, 150][attempt] ?? 250, undefined, { signal });
    } catch (error) {
      if (timeout.aborted) {
        service.warn({ stage: 'warmup', resource: 'integration', reason: 'catalog_not_ready', attempt: attempt + 1, elapsedMs: ms });
        throw failure('catalog_not_ready');
      }
      throw error;
    }
  }
}

function waitForStart(start: Promise<Service>, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<Service>((resolve, reject) => {
    const cancel = () => reject(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    start.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}

type Options = {
  stateDir?: string | undefined;
  nativeStorage?: NativeStorage;
  inheritHostConfig?: () => boolean;
  confinement?: AgentConfinement | undefined;
  checkWorkspace?: () => void;
  warn?: (event: ServiceWarning) => void;
  idleMs?: number;
  startupMs?: number;
  warmupMs?: number;
};

type Instance = {
  command: string;
  key: string;
  controller: AbortController;
  agent: Agent;
  ready: Promise<Service>;
  child?: ChildProcess;
  stopProcess?: () => void;
  confined: boolean;
  idle?: NodeJS.Timeout;
  established: boolean;
  inFlight: number;
};

export function createManagedService(command: () => string | undefined, options: Options = {}) {
  let active: Instance | undefined;
  let revision = 0;
  function warn(event: ServiceWarning) {
    try { options.warn?.(event); } catch { /* Diagnostics cannot affect a request. */ }
  }
  function stop(slot: Instance, reason: ServiceDiagnosticReason = 'process_exited') {
    if (active === slot) active = undefined;
    if (slot.controller.signal.aborted) return;
    clearTimeout(slot.idle);
    slot.controller.abort(failure(reason));
    slot.agent.destroy();
    const child = slot.child;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.stdin?.end();
      const timer = setTimeout(() => {
        if (slot.stopProcess) slot.stopProcess();
        else child.kill('SIGKILL');
      }, 2000).unref();
      child.once('close', () => clearTimeout(timer));
    } else {
      slot.stopProcess?.();
    }
  }
  function dispose() {
    revision++;
    if (active) stop(active);
  }
  function resolveCommand() {
    let cli: string | undefined;
    try { cli = command(); } catch { /* Invalid saved settings. */ }
    if (active && active.command !== cli) dispose();
    return cli;
  }

  // Only disposal, a process exit or the launch deadline can cancel startup.
  // Each reader waits on the same promise with a separate request deadline.
  async function start(slot: Instance, uid: number) {
    const started = Date.now();
    const timeout = AbortSignal.timeout(options.startupMs ?? 8000);
    const signal = AbortSignal.any([slot.controller.signal, timeout]);
    let stage: ServiceWarning['stage'] = 'start';
    let cwd: string | undefined;
    let removal: Promise<void> | undefined;
    function cleanup() {
      if (cwd) removal ??= rm(cwd, { recursive: true, force: true }).catch(() => {});
      return removal;
    }
    try {
      signal.throwIfAborted();
      cwd = await mkdtemp(resolve(tmpdir(), 'octopus-opencode-'));
      signal.throwIfAborted();
      stage = 'verify';
      if (!isAbsolute(slot.command)) throw failure('binary_unverified');
      const binStat = await stat(slot.command).catch(() => undefined);
      if (!binStat?.isFile()) throw failure('binary_unverified');
      const password = randomBytes(32).toString('base64url');
      const token = Buffer.from('opencode:' + password).toString('base64');
      const unpadded = token.replace(/=+$/, '');
      const encoded = Buffer.from(password).toString('base64').replace(/=+$/, '');
      stage = 'start';
      const data = await dataDirectory(uid, signal, options);
      if (data.key !== slot.key) throw new OpenCodeFailure('opencode_data_directory');
      signal.throwIfAborted();
      const overrides: NodeJS.ProcessEnv = {
        HOME: cwd, PWD: cwd, TMPDIR: cwd,
        XDG_CONFIG_HOME: data.configHome ?? cwd,
        XDG_CACHE_HOME: cwd,
        XDG_STATE_HOME: cwd,
        XDG_DATA_HOME: data.home,
        OPENCODE_DISABLE_PROJECT_CONFIG: '1',
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        OPENCODE_DISABLE_CLAUDE_CODE: '1',
        OPENCODE_DISABLE_MODELS_FETCH: '1',
        OPENCODE_DISABLE_LSP: '1',
        OPENCODE_CONFIG_CONTENT: MANAGED_SERVICE_CONFIG,
        OPENCODE_SERVER_PASSWORD: password,
      };
      const baseEnv = data.nativeStorage === 'isolated'
        ? buildIsolatedAgentEnv(overrides)
        : envForLocalAgent('opencode', slot.command, { ...process.env, ...overrides });
      const rawCommand = [slot.command, 'serve', '--stdio', '--hostname', host, '--port', '0'];
      let launchBin = slot.command;
      let launchArgs = rawCommand.slice(1);
      let launchCwd = cwd;
      let confined = false;
      if (options.confinement && process.platform === 'linux' && options.confinement.canConfine()) {
        const prepared = await options.confinement.prepare(
          rawCommand,
          {
            sessionId: 'opencode-managed-service',
            mode: 'workspace-write',
            workspaceRoot: cwd,
            ...(options.stateDir ? { stateDir: options.stateDir } : {}),
            activeAccountHome: data.dir,
            engineWritableRoots: [data.dir],
            ...(data.configHome ? { additionalReadRoots: [data.configHome] } : {}),
            executablePath: slot.command,
            gitWritePolicy: 'read-only',
          },
          signal,
        );
        if (!prepared.argv[0]) throw failure('spawn_failed');
        launchBin = prepared.argv[0];
        launchArgs = prepared.argv.slice(1);
        launchCwd = prepared.cwd;
        confined = true;
      }
      slot.confined = confined;
      const owned = spawnOwnedProcess(launchBin, launchArgs, launchCwd, baseEnv);
      const child = slot.child = owned.child;
      slot.stopProcess = owned.stop;
      child.stderr.resume();
      child.stdin.on('error', () => {});
      child.stdout.on('error', () => stop(slot));
      child.on('error', () => {
        stop(slot, 'spawn_failed');
        if (!child.pid) void cleanup();
      });
      child.once('exit', code => {
        if (!slot.controller.signal.aborted) {
          warn({ stage: 'exit', reason: 'process_exited', ...(typeof code === 'number' && { exitCode: code }) });
          stop(slot);
        }
      });
      child.once('close', cleanup);
      const port = await firstPort(child, signal);
      const service: Service = {
        cwd, port, pid: slot.child.pid!, version: '', agent: slot.agent, warn, instance: randomBytes(24).toString('hex'),
        authorization: 'Basic ' + token,
        checkOutput(text) {
          if (text.includes(password) || text.includes(unpadded) || text.includes(encoded)) throw failure('protocol');
        },
      };
      stage = 'warmup';
      const version = await verifyInfo(service, signal, confined);
      (service as { version: string }).version = version;
      await warmup(service, signal, options.warmupMs ?? 3000);
      signal.throwIfAborted();
      slot.established = true;
      return service;
    } catch (error) {
      const cause: OpenCodeFailure = slot.controller.signal.aborted ? slot.controller.signal.reason : timeout.aborted ? failure('startup_timeout')
        : error instanceof OpenCodeFailure ? error : failure(stage === 'verify' ? 'binary_unverified' : stage === 'start' ? 'spawn_failed' : 'protocol');
      stop(slot);
      if (!slot.child?.pid) await cleanup();
      if (cause.serviceReason && !['process_exited', 'http', 'catalog_not_ready'].includes(cause.serviceReason))
        warn({ stage, reason: cause.serviceReason, elapsedMs: Date.now() - started });
      throw cause;
    }
  }

  async function use<T>(caller: AbortSignal, run: (service: Service, signal: AbortSignal) => Promise<T>, ms = 12_000) {
    caller.throwIfAborted();
    const cli = resolveCommand();
    const before = revision;
    const uid = process.getuid?.() ?? 0;
    if (!cli) {
      warn({ stage: 'verify', reason: 'binary_unverified' });
      throw failure('binary_unverified');
    }
    const { key } = await dataDirectory(uid, caller, options);
    caller.throwIfAborted();
    if (before !== revision || resolveCommand() !== cli) throw failure('process_exited');
    if (active && active.key !== key) stop(active);
    const recheck = active?.established;
    if (!active) {
      const slot: Instance = {
        command: cli, key, controller: new AbortController(), established: false, confined: false, inFlight: 0,
        agent: new Agent({ keepAlive: true, maxSockets: 4, keepAliveMsecs: 4000 }),
        ready: Promise.resolve().then(() => start(slot, uid)),
      };
      active = slot;
    }
    const slot = active;
    clearTimeout(slot.idle);
    slot.inFlight++;
    const timeout = AbortSignal.timeout(ms);
    // The caller can leave a shared launch without owning its cancellation.
    // End sibling history reads if one part of a page fails.
    const operation = new AbortController();
    const signal = AbortSignal.any([caller, timeout, slot.controller.signal, operation.signal]);
    try {
      const service = await waitForStart(slot.ready, AbortSignal.any([caller, timeout]));
      signal.throwIfAborted();
      if (recheck) await verifyInfo(service, signal, slot.confined);
      return await run(service, signal);
    } catch (error) {
      if (caller.aborted) throw new OpenCodeFailure('opencode_cancelled');
      if (error instanceof OpenCodeFailure) {
        if (error.serviceReason && error.serviceReason !== 'http' && !slot.controller.signal.aborted)
          warn({ stage: 'request', reason: error.serviceReason });
        throw error;
      }
      if (slot.controller.signal.aborted) throw slot.controller.signal.reason;
      const reason = timeout.aborted ? 'timeout' : 'protocol';
      warn({ stage: 'request', reason });
      throw failure(reason);
    } finally {
      operation.abort();
      slot.inFlight--;
      if (!slot.inFlight && active === slot)
        slot.idle = setTimeout(() => stop(slot), options.idleMs ?? 60_000).unref();
    }
  }
  return { use, dispose, checkSettings: resolveCommand };
}
export type ManagedService = ReturnType<typeof createManagedService>;
