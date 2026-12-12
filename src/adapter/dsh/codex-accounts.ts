import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { isCodexVerificationUrl, type AccountAction, type CodexDeviceLogin, type CodexLoginStatus } from '../../core/local-agent-accounts.ts';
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
  inspect: (rpc: CodexConnection) => Promise<T>) {
  signal.throwIfAborted();
  const rpc = connectCodex({ command, cwd: home, signal, timeoutMs: 12_000 }, () => {}, home);
  try { return await Promise.race([rpc.failure, rpc.initialize().then(() => inspect(rpc))]); }
  finally { await rpc.close(); }
}

const loginErrors = {
  unsafe_account_location: 'Move Octopus stateDir outside the project and its read roots before adding a Codex account.',
  account_isolation_busy: 'Close existing AGY sessions and wait for active probes to finish before adding a Codex account.',
  account_isolation_unavailable: 'Managed Codex login requires working system bubblewrap isolation for AGY. Check Linux user namespaces and the DSH sandbox.',
};

export class CodexLoginBlocked extends Error {
  readonly code: keyof typeof loginErrors;
  constructor(code: keyof typeof loginErrors) {
    super(loginErrors[code]);
    this.code = code;
  }
}

interface LoginGuard {
  checkWorkspace(): void;
  canIsolate(signal: AbortSignal): Promise<boolean>;
}

interface Operation {
  id: string;
  status: CodexLoginStatus;
  abort: AbortController;
  done: Promise<void>;
}

function unavailable() { return new Error('Codex account operation unavailable'); }

// One short-lived login per plugin. The public operation ID is independent of the
// account ID and the server's loginId. Never retain or replay the device code.
export class CodexAccounts {
  readonly store: CodexAccountStore;
  readonly lifetime = new AbortController();
  private readonly command: () => string | undefined;
  private readonly changed: () => void;
  private readonly ttl: number;
  private readonly guard: LoginGuard | undefined;
  private operation?: Operation;

  constructor(stateDir: string, command: () => string | undefined, changed: () => void, ttlMs = 5 * 60_000, guard?: LoginGuard) {
    this.store = new CodexAccountStore(stateDir);
    this.command = command;
    this.changed = changed;
    this.ttl = ttlMs;
    this.guard = guard;
  }

  manage(action: AccountAction) {
    this.lifetime.signal.throwIfAborted();
    if (action.action !== 'list') {
      this.store.change(action);
      this.changed();
    }
    return this.store.list();
  }

  async start(signal: AbortSignal): Promise<CodexDeviceLogin> {
    signal.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    if (this.guard) {
      this.guard.checkWorkspace();
      const ready = await this.guard.canIsolate(AbortSignal.any([this.lifetime.signal, signal]));
      signal.throwIfAborted();
      this.lifetime.signal.throwIfAborted();
      if (!ready) throw new CodexLoginBlocked('account_isolation_unavailable');
      // The project and live clients can change during the functional probe.
      this.guard.checkWorkspace();
    }
    const command = this.command();
    if (!command || this.operation?.status === 'pending') throw unavailable();
    const { accountId, home } = this.store.reserve();
    const op: Operation = {
      id: randomBytes(16).toString('hex'), status: 'pending', abort: new AbortController(), done: Promise.resolve(),
    };
    this.operation = op;
    const started = Promise.withResolvers<CodexDeviceLogin>();
    const abort = () => op.abort.abort();
    signal.addEventListener('abort', abort, { once: true });
    const expiresAt = Date.now() + this.ttl;
    const timer = setTimeout(abort, Math.min(12_000, this.ttl));
    const deadline = setTimeout(abort, this.ttl);
    op.done = (async () => {
      try {
        const identity = await this.login(command, home, op.abort.signal, device => {
          clearTimeout(timer);
          started.resolve({ operationId: op.id, expiresAt, ...device });
        });
        // Confirm the official client persisted the same identity across processes.
        const persisted = await inspectCodex(command, this.store.home(accountId), op.abort.signal, readCodexIdentity);
        if (op.abort.signal.aborted || Date.now() >= expiresAt || persisted !== identity || this.command() !== command)
          throw unavailable();
        this.store.activate(accountId, identity, command);
        op.status = 'succeeded';
        this.changed();
      } catch {
        if (op.status !== 'succeeded') {
          try { this.store.discard(accountId); } catch { /* inaccessible directories stay unregistered */ }
          op.status = Date.now() >= expiresAt ? 'expired' : op.abort.signal.aborted ? 'cancelled' : 'failed';
        }
        started.reject(unavailable());
      } finally {
        clearTimeout(timer);
        clearTimeout(deadline);
        signal.removeEventListener('abort', abort);
      }
    })();
    return started.promise;
  }

  private async login(command: string, home: string, signal: AbortSignal,
    ready: (device: Pick<CodexDeviceLogin, 'verificationUrl' | 'userCode'>) => void) {
    const completed = Promise.withResolvers<boolean>();
    let loginId: string | undefined;
    // The start reply and completion notification can share one stdout chunk.
    const early = new Map<string, boolean>();
    // Keep the transport open long enough to cancel the exact login on teardown.
    const rpc = connectCodex({ command, cwd: home, timeoutMs: this.ttl + 1000 },
      (method, params) => {
        if (method !== 'account/login/completed' || typeof params.loginId !== 'string') return;
        const ok = params.success === true && params.error == null;
        if (loginId === params.loginId) completed.resolve(ok);
        else if (!loginId && early.size < 4) early.set(params.loginId, ok);
      }, home);
    const run = async () => {
      await rpc.initialize();
      signal.throwIfAborted();
      const result = await rpc.call('account/login/start', { type: 'chatgptDeviceCode' });
      if (typeof result.loginId !== 'string' || !result.loginId || result.loginId.length > 256) throw unavailable();
      loginId = result.loginId;
      if (result.type !== 'chatgptDeviceCode' || !isCodexVerificationUrl(result.verificationUrl)
        || typeof result.userCode !== 'string' || !/^[A-Z0-9-]{4,32}$/.test(result.userCode)) throw unavailable();
      signal.throwIfAborted();
      ready({ verificationUrl: result.verificationUrl, userCode: result.userCode });
      if (!(early.get(loginId) ?? await completed.promise)) throw unavailable();
      signal.throwIfAborted();
      return readCodexIdentity(rpc);
    };
    const cancelled = Promise.withResolvers<void>();
    const stop = () => cancelled.resolve();
    signal.addEventListener('abort', stop, { once: true });
    try {
      return await Promise.race([run(), rpc.failure, cancelled.promise.then(() => { throw unavailable(); })]);
    } catch {
      if (loginId) {
        await Promise.race([rpc.call('account/login/cancel', { loginId }).catch(() => {}), delay(300)]);
      }
      throw unavailable();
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
