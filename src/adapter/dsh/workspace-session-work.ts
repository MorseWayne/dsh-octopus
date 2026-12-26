import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionBindings, sameBinding, type SessionBinding } from './session-binding.ts';
import { randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { AgentHandle } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-workspace';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';

declare module '@deepseek-ai/dsh-workspace/types' {
  interface SessionActivityKindMap {
    octopus: true;
  }
}

type Work = { id: string; cancel: AbortController };
type OwnedRoot = { handle: Promise<AgentHandle>; closing?: Promise<void> };

/** Each operation retains its own cancellation signal through its last asynchronous
 * boundary. A failed deletion may admit new work but cannot revive old work. */
export class WorkspaceSessionWork {
  private readonly work = new Map<string, Set<Work>>();
  private readonly stopping = new Map<string, Promise<void>>();
  private readonly writeScopes = new Map<string, object>();
  readonly bindings: SessionBindings;
  private readonly revoked = new WeakSet<Agent>();
  private readonly stopped = new Map<string, SessionBinding>();
  private readonly deleted = new Map<string, SessionBinding | undefined>();
  private readonly roots = new Map<string, OwnedRoot>();
  private readonly ctx: Context;
  private readonly lifetime: AbortSignal;

  constructor(ctx: Context, lifetime: AbortSignal) {
    this.ctx = ctx;
    this.bindings = new SessionBindings(ctx);
    this.lifetime = lifetime;
  }

  blocked(id: string): boolean {
    const agent = this.ctx.agents?.get?.(SessionId(id));
    if (agent && this.revoked.has(agent)) return true;
    if (this.deleted.has(id)) {
      const prior = this.deleted.get(id);
      const current = this.bindings.capture(id);
      if (!current || (prior && sameBinding(prior, current))) return true;
      this.deleted.delete(id);
    }
    return this.lifetime.aborted || this.stopping.has(id) ||
      !!this.ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(SessionId(id));
  }

  /** A cached write check must fail even if a session is restored between checks. */
  writeGuard(id: string) {
    const scope = this.writeScopes.get(id) ?? {};
    this.writeScopes.set(id, scope);
    return () => {
      if (this.writeScopes.get(id) !== scope || this.blocked(id)) throw new Error('target_write_denied');
    };
  }

  begin(sessionId: string | undefined, runId?: string) {
    this.lifetime.throwIfAborted();
    if (!sessionId) return { signal: this.lifetime, [Symbol.dispose]() {} };
    if (this.blocked(sessionId)) throw new PreparationRefused('The owning session is stopped or archived.');
    const entries = this.work.get(sessionId) ?? new Set<Work>();
    this.work.set(sessionId, entries);
    const item = { id: runId ?? randomUUID(), cancel: new AbortController() };
    entries.add(item);
    return {
      signal: AbortSignal.any([this.lifetime, item.cancel.signal]),
      [Symbol.dispose]: () => {
        if (entries.delete(item) && !entries.size) this.work.delete(sessionId);
      },
    };
  }

  /** Claim the ID before awaiting creation. A concurrent stop must also drain a
   * writer whose create() has not returned yet. Borrowed chat roots never enter here. */
  async createRoot(id: SessionId, cwd: string, signal: AbortSignal) {
    if (this.roots.has(id)) throw new PreparationRefused('Session handle already held');
    const root: OwnedRoot = { handle: Promise.resolve().then(() => {
      signal.throwIfAborted();
      return this.ctx.agents.create({ sessionId: id, meta: { cwd }, signal });
    }) };
    this.roots.set(id, root);
    try {
      const handle = await root.handle;
      if (signal.aborted || root.closing || this.blocked(id)) {
        await this.releaseRoot(id);
        throw new PreparationRefused('The owning session stopped during creation.');
      }
      return handle.agent;
    } catch (error) {
      if (this.roots.get(id) === root && !root.closing) this.roots.delete(id);
      throw error;
    }
  }

  releaseRoot(id: string): Promise<void> {
    const root = this.roots.get(id);
    if (!root) return Promise.resolve();
    return root.closing ??= root.handle.then(handle => handle.dispose(), () => {}).finally(() => {
      if (this.roots.get(id) === root) this.roots.delete(id);
    });
  }

  async dispose() {
    await Promise.all([...this.roots.keys()].map(id => this.releaseRoot(id)));
  }

  install(onStop: (runs: ReadonlySet<string>) => void, onDeleted: (id: string, binding?: SessionBinding) => void) {
    this.ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
      const rest = await next();
      const ids = new Set(Array.from(this.work.get(sessionId) ?? [], item => item.id));
      if (!ids.size) return rest;
      return [{ kind: 'octopus' as const, items: [...ids].map(id => ({ id })) }, ...rest];
    });
    const stop = (sessionIds: readonly string[]) => {
      const ids = new Set(sessionIds);
      const pending = new Set<Promise<void>>();
      const batch = new Set<string>();
      const finished = Promise.withResolvers<void>();
      // Block the entire batch before aborting anything. Abort listeners can re-enter.
      for (const id of ids) {
        const previous = this.stopping.get(id);
        if (previous) pending.add(previous);
        else {
          batch.add(id);
          this.stopping.set(id, finished.promise);
        }
      }
      if (batch.size) {
        const runs = new Set<string>();
        for (const id of batch) {
          this.writeScopes.delete(id);
          for (const item of this.work.get(id) ?? []) {
            runs.add(item.id);
            item.cancel.abort(new PreparationRefused('The owning session was stopped.'));
          }
        }
        // Only wait for writers we own. CLI teardown and late results remain tracked.
        void Promise.allSettled([...batch].map(id => this.releaseRoot(id))).then(results => {
          for (const id of batch) this.stopping.delete(id);
          const failure = results.find(result => result.status === 'rejected');
          if (failure) finished.reject(failure.reason);
          else finished.resolve();
        });
        pending.add(finished.promise);
        try { onStop(runs); }
        catch (error) { pending.add(Promise.reject(error)); }
      }
      return Promise.all(pending).then(() => {});
    };
    this.ctx.on('workspace/session-stop', ({ sessionIds }) => {
      // The registry releases other holders in parallel. Finishing our callback
      // does not re-authorize an old live owner during deletion or after timeout.
      const archived = this.ctx.get('workspaceRegistry')?.archivedSessionIds;
      for (const id of sessionIds) {
        if (archived?.includes(id)) continue;
        const agent = this.ctx.agents.get(id);
        if (agent) this.revoked.add(agent);
        const binding = this.bindings.capture(id);
        if (binding) this.stopped.set(id, binding);
      }
      return stop(sessionIds);
    });
    this.ctx.on('workspace/session-archived', ({ sessionId }) => {
      // Admission can race the ordinary archive's durable write. Never hold its write queue.
      if (this.work.has(sessionId) || this.roots.has(sessionId) || this.writeScopes.has(sessionId))
        void stop([sessionId]).catch(() => this.ctx.logger.warn('Could not release an archived Octopus session.'));
    });
    this.ctx.on('workspace/session-deleted', ({ sessionIds }) => {
      const targets = [];
      for (const id of sessionIds) {
        const prior = this.stopped.get(id);
        this.stopped.delete(id);
        const current = this.bindings.capture(id);
        // A delayed acknowledgement must not release a replacement writer.
        if (!current || (prior && sameBinding(prior, current))) {
          this.deleted.set(id, prior);
          targets.push(id);
        }
        if (prior || !current) onDeleted(id, prior);
      }
      return stop(targets);
    });
  }
}
