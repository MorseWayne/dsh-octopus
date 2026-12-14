import { loginModel, withLoginModels, type NativeLoginStatus } from '../../../core/opencode-login.ts';
import type { LocalAgentModelEntry, LocalAgentStatus } from '../../../core/local-agents.ts';
import { canProjectLogin, isOpenCodeStateDirectoryError, nativeCatalogDiagnostic, OpenCodeFailure } from '../../../core/opencode.ts';
import { readLoginCatalog, readLoginHistory, type readNativeProviders } from './native-service.ts';
import type { LoginHistory, LoginResult } from './login-history.ts';

type Workspace = { path: string; dev: bigint; ino: bigint };
type Resume = { run: string; owner: string; turn: number; thread: string };
type Binding = Resume & { model: string; integration: string; mode: string; workspace: Workspace; data: string; history: LoginHistory };
type PendingRead = {
  revision: number;
  promise: Promise<Map<string, string>>;
  callerSignal?: AbortSignal;
};
type Scope = {
  controller: AbortController;
  current(): boolean;
  command: string;
  checkedAt: number;
  pending?: PendingRead;
  revision: number;
  publishedRevision: number;
  models: Map<string, string>;
  threads: Map<string, Binding>;
  busy: Set<string>;
};

export interface LoginSelection {
  model: string;
  integration: string;
  signal: AbortSignal;
  previous?: Binding;
  release(): void;
  preflight(signal: AbortSignal): Promise<void>;
  bind(signal: AbortSignal, thread: string, mode: string, data: string, result: LoginResult): Promise<boolean>;
  check(): void;
  invalidate(): void;
  revalidate(signal: AbortSignal): Promise<void>;
}

// A projected row pins its exact provider, model and integration even if
// another catalog arrives during a preview, approval or ACP handshake.
const leases = new WeakMap<LocalAgentModelEntry, { scope: Scope; model: string; integration: string }>();
export function loginPreviewCurrent(row: LocalAgentModelEntry) {
  const lease = leases.get(row);
  return () => !!lease && lease.model === row.id && lease.scope.current() &&
    lease.scope.models.get(row.id) === lease.integration;
}
export function loginSignal(row: LocalAgentModelEntry) {
  if (!loginPreviewCurrent(row)()) throw new OpenCodeFailure('opencode_denied');
  return leases.get(row)!.scope.controller.signal;
}
const intent = Symbol('OpenCode login turn');
export function loginIntent(row: LocalAgentModelEntry, automatic: boolean,
  workspace: Workspace, check: () => void, options: { resume?: Resume; skill?: boolean; proposal?: string; requireLoad?: boolean } = {}) {
  loginSignal(row);
  const { scope, integration } = leases.get(row)!;
  const { resume, skill, proposal } = options;
  const previous = resume && scope.threads.get(resume.run);
  if (resume && (!previous || previous.owner !== resume.owner || previous.turn !== resume.turn ||
      previous.thread !== resume.thread || previous.model !== row.id || previous.integration !== integration || previous.workspace.path !== workspace.path ||
      previous.workspace.dev !== workspace.dev || previous.workspace.ino !== workspace.ino))
    throw new OpenCodeFailure('opencode_session_mismatch');
  return { [intent]: { scope, integration, model: row.id, automatic, workspace, check, previous, skill, proposal, requireLoad: options.requireLoad } };
}
export type LoginIntent = Partial<ReturnType<typeof loginIntent>>;
export const loginTurn = (request: LoginIntent) => request[intent];

// Cache only the non-secret join for nearby route decisions. Every submission
// still makes an independent live read after ACP confirms the exact model.
const catalogMs = 15_000;
export function createNativeLogin(command: () => string | undefined, automatic: () => boolean,
  reservedLocalModels: (() => Promise<Set<string>>) | undefined) {
  let active: Scope | undefined;
  function dispose() {
    const prior = active;
    active = undefined;
    prior?.threads.clear();
    prior?.controller.abort();
  }
  function live(): Scope | undefined {
    let cli: string | undefined;
    try { cli = command(); } catch { /* Invalid Host settings. */ }
    if (active && active.command !== cli) dispose();
    if (cli && !active) {
      const controller = new AbortController();
      active = { command: cli, controller, current: () => !controller.signal.aborted && live()?.controller === controller,
        models: new Map(), checkedAt: 0, revision: 0, publishedRevision: 0, threads: new Map(), busy: new Set() };
    }
    return active;
  }
  function clearCatalog(scope: Scope) {
    scope.revision++;
    scope.publishedRevision = 0;
    scope.models.clear();
    scope.checkedAt = 0;
    delete scope.pending;
  }
  function startRead(scope: Scope, signal: AbortSignal, source = readLoginCatalog) {
    const revision = ++scope.revision;
    // Defer even synchronous failures until the pending read is registered.
    const promise = Promise.resolve().then(async () => {
      try {
        if (!reservedLocalModels) throw new OpenCodeFailure('opencode_binding_index');
        const rows = await source(signal);
        let reserved: Set<string>;
        try { reserved = await reservedLocalModels(); }
        catch { throw new OpenCodeFailure('opencode_binding_index'); }
        signal.throwIfAborted();
        if (!scope.current()) throw new Error();
        const models = new Map([...rows].filter(([id]) => loginModel(id) && !reserved.has(id)));
        // Never publish an older snapshot over a newer read or settings change.
        if (revision === scope.revision) {
          scope.models = models;
          scope.checkedAt = Date.now();
          scope.publishedRevision = revision;
        }
        return models;
      } catch (error) {
        if (revision === scope.revision) clearCatalog(scope);
        if (nativeCatalogDiagnostic(error)) throw error;
        throw new OpenCodeFailure('opencode_auth');
      } finally {
        if (scope.pending?.revision === revision) delete scope.pending;
      }
    });
    return scope.pending = { revision, promise, ...(signal !== scope.controller.signal && { callerSignal: signal }) };
  }
  function fresh(scope: Scope) {
    const age = Date.now() - scope.checkedAt;
    return scope.checkedAt > 0 && age >= 0 && age < catalogMs;
  }
  async function discover(force = false, requested?: string) {
    const scope = live();
    if (!scope) return;
    if (!scope.pending && !force && fresh(scope) && (!loginModel(requested) || scope.models.has(requested))) return scope;
    // A detailed provider read or a pre-submit recheck can supersede a
    // status read. Wait for the newest one instead of exposing an empty join.
    while (true) {
      const current = scope.pending ?? startRead(scope, scope.controller.signal);
      try {
        await current.promise;
      } catch (error) {
        if (!scope.current()) throw new OpenCodeFailure('opencode_denied');
        if (scope.pending) continue;
        if (scope.publishedRevision > current.revision && fresh(scope)) return scope;
        if (current.callerSignal?.aborted) continue;
        throw error;
      }
      if (!scope.current()) throw new OpenCodeFailure('opencode_denied');
      if (scope.pending) continue;
      if (scope.publishedRevision >= current.revision && fresh(scope)) return scope;
    }
  }
  return {
    dispose,
    checkSettings() { if (active) live(); },
    invalidateCatalog() { if (active) clearCatalog(active); },
    // The detailed view already reads the same authenticated service. Join
    // that observation against reserved IDs once, without caching text offers.
    providerReader(source: typeof readNativeProviders): typeof readNativeProviders {
      return async (signal, observe) => {
        const scope = live();
        if (!scope || !reservedLocalModels) return source(signal, observe);
        let snapshot: Awaited<ReturnType<typeof source>> | undefined;
        try {
          await startRead(scope, signal, async () => {
            let models: Map<string, string> | undefined;
            snapshot = await source(signal, observe, rows => { models = rows; });
            if (!models) throw new Error();
            return models;
          }).promise;
        } catch (error) {
          // An unavailable legacy index blocks routing but not catalog viewing.
          if (!snapshot) throw error;
        }
        return snapshot!;
      };
    },
    async status(force = false): Promise<NativeLoginStatus> {
      const scope = await discover(force);
      const models = scope ? [...scope.models.keys()] : [];
      return { enabled: !!scope, providers: [...new Set(models.map(id => id.split('/', 1)[0]!))], models };
    },
    canResume(runId: string, turn: number) {
      return live()?.threads.get(runId)?.turn === turn;
    },
    async load(base: LocalAgentStatus, force: boolean, requested?: string) {
      if (!canProjectLogin(base) || !base.command || base.command !== live()?.command) return;
      await discover(force || !active?.models.size, requested);
    },
    // Never put native rows into shared CLI inventory or GET snapshots.
    project(base: LocalAgentStatus): LocalAgentStatus {
      if (!canProjectLogin(base)) return base;
      const scope = live();
      if (!scope || base.command !== scope.command || !fresh(scope)) return base;
      return withLoginModels(base, scope.models.keys(), row => {
        leases.set(row, { scope, model: row.id, integration: scope.models.get(row.id)! });
      });
    },
    select(request: LoginIntent & { cliModel: string; command: string; runId?: string; ownerSessionId?: string;
      turnIndex?: number; resumeThreadId?: string }): LoginSelection {
      const turn = loginTurn(request);
      const scope = live();
      const model = request.cliModel;
      const integration = scope?.models.get(model);
      if (!turn || !scope || !integration || scope !== turn.scope || scope.command !== request.command || model !== turn.model ||
          turn.integration !== integration || (turn.automatic && !automatic())) throw new OpenCodeFailure('opencode_denied');
      const { runId: run, ownerSessionId: owner, turnIndex: index } = request;
      const previous = turn.previous;
      if (!run || !owner || !index || index !== (previous?.turn ?? 0) + 1 ||
          scope.threads.get(run) !== previous || previous?.thread !== request.resumeThreadId ||
          (previous && (previous.run !== run || previous.owner !== owner))) throw new OpenCodeFailure('opencode_session_mismatch');
      if (scope.busy.has(run)) throw new OpenCodeFailure('opencode_busy');
      scope.busy.add(run);
      const check = () => {
        if (live() !== scope || scope.controller.signal.aborted) throw new OpenCodeFailure('opencode_denied');
        turn.check();
      };
      const preflight = async (signal: AbortSignal) => {
        check();
        if (!previous) return;
        if (scope.threads.get(run) !== previous) throw new OpenCodeFailure('opencode_session_mismatch');
        try { await readLoginHistory(signal, previous.thread, previous.mode, model, previous.history); }
        catch (error) {
          if (isOpenCodeStateDirectoryError(error)) throw error;
          throw new OpenCodeFailure('opencode_session_mismatch');
        }
        signal.throwIfAborted();
        check();
      };
      return { model, integration, signal: scope.controller.signal, check, preflight, ...(previous && { previous }),
        release() { scope.busy.delete(run); },
        async bind(signal, thread, mode, data, result) {
          check();
          if (turn.proposal || (previous && (previous.thread !== thread || previous.mode !== mode || previous.data !== data)) ||
              [...scope.threads.values()].some(b => b.thread === thread && b.run !== run))
            throw new OpenCodeFailure('opencode_session_mismatch');
          const history = await readLoginHistory(signal, thread, mode, model, previous?.history, result).catch(() => undefined);
          signal.throwIfAborted();
          check();
          if (!history) {
            scope.threads.delete(run);
            if (previous) throw new OpenCodeFailure('opencode_session_mismatch');
            return false;
          }
          if (scope.threads.size >= 512 && !previous) scope.threads.delete(scope.threads.keys().next().value!);
          scope.threads.set(run, { run, owner, model, integration, turn: index, thread, mode, data, workspace: turn.workspace, history });
          return true;
        },
        invalidate() { if (active === scope && scope.models.get(model) === integration) clearCatalog(scope); },
        async revalidate(signal) {
          check();
          const current = await startRead(scope, signal).promise;
          signal.throwIfAborted();
          check();
          if (current.get(model) !== integration) throw new OpenCodeFailure('opencode_auth');
          if (previous) await preflight(signal);
          if (scope.models.get(model) !== integration) throw new OpenCodeFailure('opencode_auth');
        },
      };
    },
  };
}
export type NativeLogin = ReturnType<typeof createNativeLogin>;
