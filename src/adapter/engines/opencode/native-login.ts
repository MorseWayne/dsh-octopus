import { createManagedService } from './managed-service.ts';
import { loginModel, withLoginModels, type NativeLoginStatus } from '../../../core/opencode-login.ts';
import type { LocalAgentModelEntry, LocalAgentStatus } from '../../../core/local-agents.ts';
import { canProjectLogin, type OpenCodeVersion, supportedOpenCodeVersion, nativeCatalogDiagnostic, OpenCodeFailure, workspaceGuard, workspaceGuardFailure } from '../../../core/opencode.ts';
import { readLoginCatalog, readLoginHistory, type ProviderReader } from './native-service.ts';
import type { LoginCatalog } from './service-catalog.ts';
import { loginBindingLimit, loginBindings, type LoginBinding as Binding } from './login-bindings.ts';
import type { LoginResult } from './login-history.ts';

type Workspace = { path: string; dev: bigint; ino: bigint };
type Resume = { run: string; owner: string; turn: number; thread: string };
type PendingRead = {
  revision: number;
  promise: Promise<LoginCatalog>;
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
  models: LoginCatalog;
  threads: Map<string, Binding>;
  busy: Set<string>;
  // Each active resume and each verified pending insertion owns one slot.
  reserved: Set<string>;
};

export interface LoginSelection {
  version: OpenCodeVersion;
  model: string;
  integration: string;
  signal: AbortSignal;
  previous?: Binding;
  directPublished?(outputs: [string,string][]): void;
  release(): void;
  preflight(signal: AbortSignal): Promise<void>;
  bind(signal: AbortSignal, thread: string, mode: string, data: string, result: LoginResult,
    options?: { deferCommit?: boolean }): Promise<boolean | ((directFiles?: [string, string][]) => void)>;
  check(): void;
  invalidate(): void;
  revalidate(signal: AbortSignal, stage?: 'before_tool' | 'after_tool' | 'commit'): Promise<void>;
}

// A projected row pins its exact provider, model and integration even if
// another catalog arrives during a preview, approval or ACP handshake.
const leases = new WeakMap<LocalAgentModelEntry, { version: OpenCodeVersion; scope: Scope; model: string; integration: string; shell: boolean }>();
export function loginPreviewCurrent(row: LocalAgentModelEntry) {
  const lease = leases.get(row);
  return () => !!lease && lease.model === row.id && lease.scope.current() &&
    (!lease.scope.models.version || lease.scope.models.version === lease.version) && lease.scope.models.get(row.id) === lease.integration;
}
export function loginSignal(row: LocalAgentModelEntry) {
  if (!loginPreviewCurrent(row)()) throw new OpenCodeFailure('opencode_denied');
  return leases.get(row)!.scope.controller.signal;
}
const intent = Symbol('OpenCode login turn');
export function loginIntent(row: LocalAgentModelEntry, automatic: boolean,
  workspace: Workspace, check: () => void, options: { image?: boolean; shell?: boolean; projection?: boolean; setup?: { sharedDirs?: readonly string[]; command?: string }; write?: boolean; resume?: Resume; skill?: boolean; proposal?: string; requireLoad?: boolean } = {}) {
  loginSignal(row);
  const { scope, integration, version, shell: verified } = leases.get(row)!;
  const { resume, skill, proposal, write = false, image = false } = options;
  const shell = options.shell === true;
  if (shell && (!verified || !options.projection || skill || options.setup)) throw new OpenCodeFailure('opencode_denied');
  if (options.projection && (write || image || proposal || !row.openCode?.workspaceTool)) throw new OpenCodeFailure('opencode_denied');
  if (image && (!row.imageInput || write || skill || proposal || resume)) throw new OpenCodeFailure('opencode_image_scope');
  if (write && (!row.openCode?.workspaceTool || skill || proposal)) throw new OpenCodeFailure('opencode_denied');
  const previous = resume && scope.threads.get(resume.run);
  if (resume && (!previous || previous.write !== write || previous.owner !== resume.owner || previous.turn !== resume.turn ||
      previous.thread !== resume.thread || previous.model !== row.id || previous.integration !== integration || previous.workspace.path !== workspace.path ||
      previous.workspace.dev !== workspace.dev || previous.workspace.ino !== workspace.ino))
    throw new OpenCodeFailure('opencode_session_mismatch');
  return { [intent]: { scope, integration, version, model: row.id, automatic, workspace, check, previous, skill, proposal, write, image, shell, projection: options.projection, setup: options.setup, requireLoad: options.requireLoad } as const };
}
export type LoginIntent = Partial<ReturnType<typeof loginIntent>>;
export const loginTurn = (request: LoginIntent) => request[intent];

// Cache only the non-secret join for nearby route decisions. Every submission
// still makes an independent live read after ACP confirms the exact model.
const catalogMs = 15_000;
export function createNativeLogin(command: () => string | undefined, automatic: () => boolean, stateDir?: string,
  managed = createManagedService(command)) {
  const store = stateDir ? loginBindings(stateDir) : undefined;
  let active: Scope | undefined;
  function dispose() {
    managed.dispose();
    const prior = active;
    active = undefined;
    prior?.threads.clear();
    prior?.controller.abort();
  }
  function live(): Scope | undefined {
    let cli: string | undefined;
    try { cli = command(); } catch { /* Invalid Host settings. */ }
    if (active && active.command !== cli) {
      store?.clear();
      dispose();
    }
    if (cli && !active) {
      const controller = new AbortController();
      active = { command: cli, controller, current: () => !controller.signal.aborted && live()?.controller === controller,
        models: new Map(), checkedAt: 0, revision: 0, publishedRevision: 0, threads: store?.read(cli) ?? new Map(),
        busy: new Set(), reserved: new Set() };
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
        const rows = await source(signal, managed);
        signal.throwIfAborted();
        if (!scope.current()) throw new Error();
        const models: LoginCatalog = new Map([...rows].filter(([id]) => loginModel(id)));
        if (rows.version) models.version = rows.version;
        if (rows.capabilities) models.capabilities = new Map([...rows.capabilities].filter(([id]) => models.has(id)));
        // Never publish an older snapshot over a newer read or settings change.
        if (revision === scope.revision) {
          scope.models = models;
          scope.checkedAt = Date.now();
          scope.publishedRevision = revision;
        }
        return models;
      } catch (error) {
        const callerAborted = signal !== scope.controller.signal && signal.aborted && !scope.controller.signal.aborted;
        if (revision === scope.revision && !callerAborted) clearCatalog(scope);
        if (callerAborted) throw new OpenCodeFailure('opencode_cancelled');
        if (nativeCatalogDiagnostic(error)) throw error;
        throw new OpenCodeFailure('opencode_service', 'protocol');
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
    managed, dispose,
    checkSettings() { managed.checkSettings(); if (!live()) store?.clear(); },
    forget(runId: string) {
      const scope = live();
      if (scope?.threads.delete(runId)) store?.save(scope.command, scope.threads);
    },
    invalidateCatalog() { if (active) clearCatalog(active); },
    // Reuse the authenticated catalog observation without retaining text offers.
    providerReader(source: ProviderReader): ProviderReader {
      return async (signal, observe) => {
        const scope = live();
        if (!scope) return source(signal, observe);
        let snapshot: Awaited<ReturnType<typeof source>> | undefined;
        try {
          await startRead(scope, signal, async () => {
            let models: LoginCatalog | undefined;
            snapshot = await source(signal, observe, rows => { models = rows; });
            if (!models) throw new Error();
            return models;
          }).promise;
        } catch (error) {
          // A failed login projection must not hide a valid provider snapshot.
          if (!snapshot) throw error;
        }
        return snapshot!;
      };
    },
    async status(force = false): Promise<NativeLoginStatus> {
      const scope = await discover(force);
      const models = scope ? [...scope.models.keys()] : [];
      const capabilities = [...(scope?.models.capabilities?.values() ?? [])];
      return { enabled: !!scope, ...(capabilities.length && {capabilities}), providers: [...new Set(models.map(id => id.split('/', 1)[0]!))], models };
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
      const version = base.version;
      if (!supportedOpenCodeVersion(version) || (scope.models.version && scope.models.version !== version))
        return { ...base, available: false, code: 'opencode_handshake' };
      return withLoginModels(base, scope.models.keys(), row => {
        leases.set(row, { scope, version, shell: base.verifiedReadOnlyShell === true, model: row.id, integration: scope.models.get(row.id)! });
      }, [...(scope.models.capabilities?.values() ?? [])]);
    },
    select(request: LoginIntent & { cliEffort?: string; cliModel: string; command: string; runId?: string; ownerSessionId?: string;
      turnIndex?: number; resumeThreadId?: string }): LoginSelection {
      const turn = loginTurn(request);
      const scope = live();
      const model = request.cliModel;
      const integration = scope?.models.get(model);
      if (!turn || !scope || !integration || scope !== turn.scope || scope.command !== request.command || model !== turn.model ||
          turn.integration !== integration || (turn.automatic && !automatic())) throw new OpenCodeFailure('opencode_denied');
      const { runId: run, ownerSessionId: owner, turnIndex: index } = request;
      const previous = turn.previous;
      const effort = request.cliEffort;
      const supports = (catalog: LoginCatalog) => (!catalog.version || catalog.version === turn.version) &&
        (!effort || catalog.capabilities?.get(model)?.efforts.includes(effort)) &&
        (!turn.image || catalog.capabilities?.get(model)?.image);
      if (!supports(scope.models) || (previous && previous.effort !== effort)) throw new OpenCodeFailure('opencode_model');
      if (!run || !owner || !index || index !== (previous?.turn ?? 0) + 1 ||
          scope.threads.get(run) !== previous || previous?.thread !== request.resumeThreadId ||
          (previous && (previous.run !== run || previous.owner !== owner))) throw new OpenCodeFailure('opencode_session_mismatch');
      if (scope.busy.has(run)) throw new OpenCodeFailure('opencode_busy');
      let released = false;
      let expected = previous;
      let reserved: string | undefined;
      const reserve = (thread: string) => {
        if (reserved !== undefined || scope.reserved.has(thread) || scope.reserved.size >= loginBindingLimit)
          throw new OpenCodeFailure('opencode_busy');
        scope.reserved.add(thread);
        reserved = thread;
      };
      if (previous) reserve(previous.thread);
      scope.busy.add(run);
      const check = () => {
        if (live() !== scope || scope.controller.signal.aborted || (turn.automatic && !automatic()))
          throw new OpenCodeFailure('opencode_denied');
        // A refresh of other providers or mere catalog ageing cannot revoke a
        // submitted turn. A changed exact binding or lost capability can.
        if (scope.models.get(model) !== integration || !supports(scope.models))
          throw new OpenCodeFailure('opencode_auth');
        turn.check();
        if (released || scope.threads.get(run) !== expected)
          throw new OpenCodeFailure('opencode_session_mismatch');
      };
      const preflight = async (signal: AbortSignal) => {
        check();
        if (!previous) return;
        if (scope.threads.get(run) !== previous) throw new OpenCodeFailure('opencode_session_mismatch');
        try { await readLoginHistory(signal, previous.thread, previous.mode, model, managed, previous.history, undefined, effort); }
        catch (error) {
          if (nativeCatalogDiagnostic(error)) throw error;
          throw new OpenCodeFailure('opencode_session_mismatch');
        }
        signal.throwIfAborted();
        check();
      };
      return { model, integration, version: turn.version, signal: scope.controller.signal, check, preflight, ...(previous && { previous }),
        directPublished(outputs) {
          const binding = scope.threads.get(run);
          if (binding?.turn !== index || !binding.write) return;
          binding.directFiles = outputs;
          store?.save(scope.command, scope.threads);
        },
        release() {
          if (released) return;
          released = true;
          if (reserved !== undefined) scope.reserved.delete(reserved);
          scope.busy.delete(run);
        },
        async bind(signal, thread, mode, data, result, options) {
          check();
          if (turn.proposal || (previous && (previous.thread !== thread || previous.mode !== mode || previous.data !== data)) ||
              [...scope.threads.values()].some(b => b.thread === thread && b.run !== run))
            throw new OpenCodeFailure('opencode_session_mismatch');
          const history = await readLoginHistory(signal, thread, mode, model, managed, previous?.history, result, effort).catch(() => undefined);
          signal.throwIfAborted();
          workspaceGuard('commit', check);
          if (!history) {
            scope.threads.delete(run);
            store?.save(scope.command, scope.threads);
            if (previous) throw new OpenCodeFailure('opencode_session_mismatch');
            return false;
          }
          // Claim capacity and the thread before the adapter publishes files.
          // Failed publication releases the claim without evicting anything.
          if (!previous) {
            if ([...scope.threads.values()].some(b => b.thread === thread))
              throw new OpenCodeFailure('opencode_session_mismatch');
            reserve(thread);
          }
          const commit = (directFiles?: [string, string][]) => {
            signal.throwIfAborted();
            workspaceGuard('commit', check);
            if (scope.threads.get(run) !== previous || [...scope.threads.values()].some(b => b.thread === thread && b.run !== run))
              throw new OpenCodeFailure('opencode_session_mismatch');
            if (!previous && scope.threads.size >= loginBindingLimit) {
              const idle = [...scope.threads.keys()].find(id => !scope.busy.has(id));
              if (idle === undefined) throw new OpenCodeFailure('opencode_busy');
              scope.threads.delete(idle);
            }
            expected = {
              run, owner, model, integration, write: turn.write,
              ...(effort && { effort }),
              ...(directFiles && { directFiles }),
              turn: index, thread, mode, data, workspace: turn.workspace, history,
            };
            scope.threads.set(run, expected);
            store?.save(scope.command, scope.threads);
          };
          if (options?.deferCommit) return commit;
          commit();
          return true;
        },
        invalidate() { if (active === scope && scope.models.get(model) === integration) clearCatalog(scope); },
        async revalidate(signal, stage) {
          try {
            signal.throwIfAborted();
            check();
            // A cached status or a read started before this boundary cannot
            // certify that the exact login is still authorized.
            const current = await startRead(scope, signal).promise;
            signal.throwIfAborted();
            check();
            if (!supports(current) || current.get(model) !== integration) throw new OpenCodeFailure('opencode_auth');
            // Only the pre-submit check may compare against the old history.
            // During tool calls the running prompt has already changed it.
            if (!stage && previous) await preflight(signal);
          } catch (error) {
            throw workspaceGuardFailure(stage ?? 'submit', error);
          }
        },
      };
    },
  };
}
export type NativeLogin = ReturnType<typeof createNativeLogin>;
