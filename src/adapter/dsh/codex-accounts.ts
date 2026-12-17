import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import {
  isCodexVerificationUrl,
  parseCodexOAuthUrl,
  type AccountAction,
  type CodexIsolatedAuthStatus,
  type CodexLoginMethod,
  type CodexLoginStart,
  type CodexLoginStatus,
} from '../../core/local-agent-accounts.ts';
import { agentHomeLayout } from '../sandbox/agent-homes.ts';
import { isolatedHome } from '../sandbox/isolated-home.ts';
import { CodexAccountStore, fingerprint } from './codex-account-store.ts';
import { connectCodex, type CodexConnection } from './local-agent-codex-rpc.ts';

const identityResponse = z.object({
  requiresOpenaiAuth: z.literal(true),
  account: z.object({
    type: z.literal('chatgpt'), email: z.string().trim().max(320).regex(/^[^@\s]+@[^@\s]+$/),
    workspaceName: z.string().max(512).nullish(),
  }),
  userId: z.string().trim().min(1).max(512).nullish(),
});

export async function readCodexIdentity(rpc: CodexConnection) {
  const { account, userId } = identityResponse.parse(await rpc.call('account/read', { refreshToken: false }));
  return fingerprint(JSON.stringify([userId ?? null, account.email.toLowerCase(), account.workspaceName ?? null]));
}

export async function inspectCodex<T>(command: string, home: string, signal: AbortSignal,
  inspect: (rpc: CodexConnection) => Promise<T>, inheritHostConfig = true, enforceManagedConfig = true) {
  signal.throwIfAborted();
  const rpc = connectCodex({ command, cwd: home, signal, timeoutMs: 12_000, inheritHostConfig, enforceManagedConfig }, () => {}, home);
  try { return await Promise.race([rpc.failure, rpc.initialize().then(() => inspect(rpc))]); }
  finally { await rpc.close(); }
}

const loginErrors = {
  unsafe_account_location: 'Move Octopus stateDir outside the project and its read roots before adding a Codex account.',
  account_isolation_busy: 'Close existing AGY sessions and wait for active probes to finish before adding a Codex account.',
  account_isolation_unavailable: 'Managed Codex login requires working system bubblewrap isolation for AGY. Check Linux user namespaces and the DSH sandbox.',
  network_forbidden: 'OpenAI rejected the login request (HTTP 403). Check proxy settings on the DSH host or try OAuth / API Key.',
  network_error: 'Could not reach OpenAI authentication servers from the DSH host. Check network or proxy settings.',
  config_rejected: 'Managed Codex account configuration was rejected. Check custom OpenAI endpoint overrides in ~/.codex/config.toml.',
  invalid_callback: 'Invalid OAuth callback URL or state mismatch. Paste the full redirect URL from your browser address bar.',
};

function classifyCodexLoginError(error: unknown): CodexLoginBlocked | undefined {
  if (error instanceof CodexLoginBlocked) return error;
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/403|forbidden|cloudflare/i.test(message)) return new CodexLoginBlocked('network_forbidden');
  if (/Unexpected managed Codex configuration/i.test(message)) return new CodexLoginBlocked('config_rejected');
  if (/ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNRESET|fetch failed|certificate|tls|ssl|timed out|network/i.test(message)) {
    return new CodexLoginBlocked('network_error');
  }
  return undefined;
}

export class CodexLoginBlocked extends Error {
  readonly code: keyof typeof loginErrors;
  constructor(code: keyof typeof loginErrors) {
    super(loginErrors[code]);
    this.code = code;
  }
}

interface LoginGuard {
  checkWorkspace(target?: 'managed' | 'isolated'): void;
  canIsolate?(signal: AbortSignal): Promise<boolean>;
  inheritHostConfig?(): boolean;
}

interface Operation {
  id: string;
  status: CodexLoginStatus;
  abort: AbortController;
  done: Promise<void>;
  oauth?: { redirectUri: string; state: string } | undefined;
}

function unavailable() { return new Error('Codex account operation unavailable'); }

// One short-lived login per plugin. The public operation ID is independent of the
// account ID and the server's loginId. Never retain or replay the device code.
export class CodexAccounts {
  readonly store: CodexAccountStore;
  readonly lifetime = new AbortController();
  private readonly stateDir: string;
  private readonly command: () => string | undefined;
  private readonly changed: () => void;
  private readonly ttl: number;
  private readonly guard: LoginGuard | undefined;
  private operation?: Operation;

  constructor(stateDir: string, command: () => string | undefined, changed: () => void, ttlMs = 5 * 60_000, guard?: LoginGuard) {
    this.stateDir = stateDir;
    this.store = new CodexAccountStore(stateDir);
    this.command = command;
    this.changed = changed;
    this.ttl = ttlMs;
    this.guard = guard;
  }

  isolatedStatus(): CodexIsolatedAuthStatus {
    this.lifetime.signal.throwIfAborted();
    // Avoid creating directories on a read-only status inspection when isolated storage has not been initialized yet.
    const rawHome = agentHomeLayout(resolve(this.stateDir), 'codex').dataDir;
    if (!existsSync(rawHome)) return { home: rawHome, signedIn: false };
    const home = isolatedHome(this.stateDir, 'codex');
    const authFile = join(home, 'auth.json');
    if (!existsSync(authFile)) return { home, signedIn: false };
    try {
      const raw = JSON.parse(readFileSync(authFile, 'utf8')) as Record<string, unknown>;
      if (typeof raw?.OPENAI_API_KEY === 'string' && raw.OPENAI_API_KEY.trim()) {
        return { home, signedIn: true, authMode: 'apiKey' };
      }
      if (raw?.tokens && typeof raw.tokens === 'object') {
        return { home, signedIn: true, authMode: 'chatgpt' };
      }
      if (raw && Object.keys(raw).length > 0) {
        return { home, signedIn: true, authMode: 'unknown' };
      }
    } catch { /* unreadable auth.json treated as signed out */ }
    return { home, signedIn: false };
  }

  async setIsolatedApiKey(apiKey: string, signal: AbortSignal): Promise<CodexIsolatedAuthStatus> {
    signal.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    const trimmed = apiKey.trim();
    if (!trimmed || trimmed.length > 512 || /[\r\n\0]/.test(trimmed)) {
      throw new Error('Invalid Codex API key');
    }
    this.guard?.checkWorkspace('isolated');
    const home = isolatedHome(this.stateDir, 'codex');
    const command = this.command();
    let storedViaRpc = false;
    if (command) {
      const inheritHostConfig = this.guard?.inheritHostConfig?.() ?? true;
      const rpc = connectCodex({ command, cwd: home, signal, timeoutMs: 12_000, nativeStorage: 'isolated', stateDir: this.stateDir, inheritHostConfig }, () => {});
      try {
        await Promise.race([
          rpc.failure,
          rpc.initialize().then(() => rpc.call('account/login/start', { type: 'apiKey', apiKey: trimmed })),
        ]);
        storedViaRpc = true;
      } catch {
        // Fall back to writing auth.json directly when CLI version does not expose apiKey login RPC.
      } finally {
        await rpc.close();
      }
    }
    if (!storedViaRpc) {
      writeFileSync(join(home, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: trimmed }, null, 2) + '\n', { mode: 0o600 });
    }
    this.changed();
    return this.isolatedStatus();
  }

  async logoutIsolated(signal: AbortSignal): Promise<CodexIsolatedAuthStatus> {
    signal.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    const home = isolatedHome(this.stateDir, 'codex');
    const command = this.command();
    if (command) {
      const inheritHostConfig = this.guard?.inheritHostConfig?.() ?? true;
      const rpc = connectCodex({ command, cwd: home, signal, timeoutMs: 8_000, nativeStorage: 'isolated', stateDir: this.stateDir, inheritHostConfig }, () => {});
      try {
        await Promise.race([
          rpc.failure,
          rpc.initialize().then(() => rpc.call('account/logout', {})),
        ]);
      } catch { /* best-effort logout RPC */ }
      finally { await rpc.close(); }
    }
    rmSync(join(home, 'auth.json'), { force: true });
    this.changed();
    return this.isolatedStatus();
  }

  manage(action: AccountAction) {
    this.lifetime.signal.throwIfAborted();
    if (action.action !== 'list') {
      this.store.change(action);
      this.changed();
    }
    return this.store.list();
  }

  async start(
    signal: AbortSignal,
    target: 'managed' | 'isolated' = 'managed',
    method: CodexLoginMethod = 'deviceCode',
  ): Promise<CodexLoginStart> {
    signal.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    if (this.guard) {
      this.guard.checkWorkspace(target);
      if (this.guard.canIsolate) {
        const ready = await this.guard.canIsolate(AbortSignal.any([this.lifetime.signal, signal]));
        signal.throwIfAborted();
        this.lifetime.signal.throwIfAborted();
        if (!ready) throw new CodexLoginBlocked('account_isolation_unavailable');
        // The project and live clients can change during the functional probe.
        this.guard.checkWorkspace(target);
      }
    }
    const command = this.command();
    if (!command || this.operation?.status === 'pending') throw unavailable();
    const reserved = target === 'managed' ? this.store.reserve() : undefined;
    const home = reserved ? reserved.home : isolatedHome(this.stateDir, 'codex');
    const enforceManagedConfig = target === 'managed';
    const inheritHostConfig = this.guard?.inheritHostConfig?.() ?? true;
    const op: Operation = {
      id: randomBytes(16).toString('hex'), status: 'pending', abort: new AbortController(), done: Promise.resolve(),
    };
    this.operation = op;
    const started = Promise.withResolvers<CodexLoginStart>();
    let startTimedOut = false;
    const abort = () => op.abort.abort();
    const onRequestAbort = () => abort();
    signal.addEventListener('abort', onRequestAbort, { once: true });
    const expiresAt = Date.now() + this.ttl;
    const timer = setTimeout(() => {
      startTimedOut = true;
      abort();
    }, Math.min(12_000, this.ttl));
    const deadline = setTimeout(abort, this.ttl);
    op.done = (async () => {
      try {
        const identity = await this.login(command, home, method, enforceManagedConfig, inheritHostConfig, op.abort.signal, payload => {
          clearTimeout(timer);
          // Detach the HTTP start-request abort listener once the login URL/code is ready:
          // closing the initial HTTP response must never cancel the background OAuth/device-code wait.
          signal.removeEventListener('abort', onRequestAbort);
          if (payload.method === 'oauth') {
            op.oauth = { redirectUri: payload.redirectUri, state: payload.state };
            started.resolve({
              operationId: op.id,
              expiresAt,
              method: 'oauth',
              authUrl: payload.authUrl,
              redirectUri: payload.redirectUri,
            });
          } else {
            started.resolve({
              operationId: op.id,
              expiresAt,
              verificationUrl: payload.verificationUrl,
              userCode: payload.userCode,
            });
          }
        });
        // Confirm the official client persisted the same identity across processes.
        const verifyHome = reserved ? this.store.home(reserved.accountId) : home;
        const persisted = await inspectCodex(command, verifyHome, op.abort.signal, readCodexIdentity, inheritHostConfig, enforceManagedConfig);
        if (op.abort.signal.aborted || Date.now() >= expiresAt || persisted !== identity || this.command() !== command)
          throw unavailable();
        if (reserved) this.store.activate(reserved.accountId, identity, command);
        op.status = 'succeeded';
        this.changed();
      } catch (error) {
        if (op.status !== 'succeeded') {
          if (reserved) {
            try { this.store.discard(reserved.accountId); } catch { /* inaccessible directories stay unregistered */ }
          }
          op.status = Date.now() >= expiresAt
            ? 'expired'
            : startTimedOut
              ? 'failed'
              : op.abort.signal.aborted
                ? 'cancelled'
                : 'failed';
        }
        started.reject(startTimedOut ? new CodexLoginBlocked('network_error') : classifyCodexLoginError(error) ?? unavailable());
      } finally {
        clearTimeout(timer);
        clearTimeout(deadline);
        signal.removeEventListener('abort', onRequestAbort);
      }
    })();
    return started.promise;
  }

  /**
   * Relays a browser-pasted OAuth callback URL to the local Codex app-server callback listener.
   * Reconstructs the loopback target strictly from server-recorded `redirectUri` and verified `state`
   * so user input can never redirect requests to an arbitrary host or port.
   */
  async completeCallback(operationId: string, callbackUrl: string, signal: AbortSignal): Promise<{ status: CodexLoginStatus }> {
    signal.throwIfAborted();
    const op = this.operation;
    if (this.lifetime.signal.aborted || !op || op.id !== operationId || op.status !== 'pending' || !op.oauth) {
      throw new CodexLoginBlocked('invalid_callback');
    }
    const trimmed = callbackUrl.trim();
    if (!trimmed || trimmed.length > 4096 || /[\r\n\0]/.test(trimmed)) {
      throw new CodexLoginBlocked('invalid_callback');
    }
    let parsed: URL;
    try {
      parsed = trimmed.startsWith('?') ? new URL(op.oauth.redirectUri + trimmed) : new URL(trimmed);
    } catch {
      throw new CodexLoginBlocked('invalid_callback');
    }
    const code = parsed.searchParams.get('code')?.trim() ?? '';
    const state = parsed.searchParams.get('state')?.trim() ?? '';
    const oauthError = parsed.searchParams.get('error')?.trim();
    if (oauthError || !code || code.length > 2048 || state !== op.oauth.state) {
      throw new CodexLoginBlocked('invalid_callback');
    }
    const target = new URL(op.oauth.redirectUri);
    target.searchParams.set('code', code);
    target.searchParams.set('state', op.oauth.state);
    try {
      // Connect directly to loopback without any global HTTP proxy (`agent: false`).
      await new Promise<void>((resolveReq, rejectReq) => {
        const reqSignal = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
        const req = httpRequest(
          {
            hostname: target.hostname.replace(/^\[|\]$/g, ''),
            port: target.port ? Number(target.port) : 80,
            path: target.pathname + target.search,
            method: 'GET',
            agent: false,
            signal: reqSignal,
          },
          res => {
            res.resume();
            res.once('end', () => resolveReq());
            res.once('error', rejectReq);
          },
        );
        req.once('error', rejectReq);
        req.end();
      });
    } catch {
      throw new CodexLoginBlocked('network_error');
    }
    // Give the app-server a brief moment to emit account/login/completed and verify identity.
    await Promise.race([op.done.catch(() => {}), delay(800)]);
    return { status: op.status };
  }

  private async login(
    command: string,
    home: string,
    method: CodexLoginMethod,
    enforceManagedConfig: boolean,
    inheritHostConfig: boolean,
    signal: AbortSignal,
    ready: (payload:
      | { method: 'deviceCode'; verificationUrl: string; userCode: string }
      | { method: 'oauth'; authUrl: string; redirectUri: string; state: string }
    ) => void,
  ) {
    const completed = Promise.withResolvers<{ ok: boolean; error?: string }>();
    let loginId: string | undefined;
    // The start reply and completion notification can share one stdout chunk.
    const early = new Map<string, { ok: boolean; error?: string }>();
    // Keep the transport open long enough to cancel the exact login on teardown.
    const rpc = connectCodex({ command, cwd: home, timeoutMs: this.ttl + 1000, inheritHostConfig, enforceManagedConfig },
      (rpcMethod, params) => {
        if (rpcMethod !== 'account/login/completed' || typeof params.loginId !== 'string') return;
        const ok = params.success === true && params.error == null;
        const errText = typeof params.error === 'string' ? params.error : undefined;
        const outcome = { ok, ...(errText ? { error: errText } : {}) };
        if (loginId === params.loginId) completed.resolve(outcome);
        else if (!loginId && early.size < 4) early.set(params.loginId, outcome);
      }, home);
    const run = async () => {
      await rpc.initialize();
      signal.throwIfAborted();
      if (method === 'oauth') {
        const result = await rpc.call('account/login/start', { type: 'chatgpt' });
        if (typeof result.loginId !== 'string' || !result.loginId || result.loginId.length > 256) throw unavailable();
        loginId = result.loginId;
        const parsed = result.type === 'chatgpt' ? parseCodexOAuthUrl(result.authUrl) : undefined;
        if (!parsed) throw unavailable();
        signal.throwIfAborted();
        ready({ method: 'oauth', ...parsed });
      } else {
        const result = await rpc.call('account/login/start', { type: 'chatgptDeviceCode' });
        if (typeof result.loginId !== 'string' || !result.loginId || result.loginId.length > 256) throw unavailable();
        loginId = result.loginId;
        if (result.type !== 'chatgptDeviceCode' || !isCodexVerificationUrl(result.verificationUrl)
          || typeof result.userCode !== 'string' || !/^[A-Z0-9-]{4,32}$/.test(result.userCode)) throw unavailable();
        signal.throwIfAborted();
        ready({ method: 'deviceCode', verificationUrl: result.verificationUrl, userCode: result.userCode });
      }
      const outcome = early.get(loginId) ?? await completed.promise;
      if (!outcome.ok) throw new Error(outcome.error ?? 'Codex login did not complete');
      signal.throwIfAborted();
      return readCodexIdentity(rpc);
    };
    const cancelled = Promise.withResolvers<void>();
    const stop = () => cancelled.resolve();
    signal.addEventListener('abort', stop, { once: true });
    try {
      return await Promise.race([run(), rpc.failure, cancelled.promise.then(() => { throw unavailable(); })]);
    } catch (error) {
      if (loginId) {
        await Promise.race([rpc.call('account/login/cancel', { loginId }).catch(() => {}), delay(300)]);
      }
      throw classifyCodexLoginError(error) ?? unavailable();
    } finally {
      signal.removeEventListener('abort', stop);
      await rpc.close();
    }
  }

  async status(operationId: string, cancel = false) {
    const op = this.operation;
    if (this.lifetime.signal.aborted || !op || op.id !== operationId) throw unavailable();
    if (cancel) {
      if (op.status !== 'pending') throw unavailable();
      op.abort.abort();
      await op.done;
    }
    return { status: op.status };
  }

  async cancelLogin() {
    const op = this.operation;
    op?.abort.abort();
    await op?.done;
  }

  async dispose() {
    const cleanup = this.cancelLogin();
    this.lifetime.abort();
    await cleanup;
  }
}
