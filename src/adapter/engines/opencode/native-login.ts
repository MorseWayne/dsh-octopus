import { createManagedService } from './managed-service.ts';
import { loginModel, withLoginModels, type NativeLoginStatus } from '../../../core/opencode-login.ts';
import { DEFAULT_NATIVE_STORAGE, type NativeStorage, type LocalAgentModelEntry, type LocalAgentStatus } from '../../../core/local-agents.ts';
import {
  canProjectLogin,
  type OpenCodeVersion,
  supportedOpenCodeVersion,
  nativeCatalogDiagnostic,
  OpenCodeFailure,
} from '../../../core/opencode.ts';
import { readLoginCatalog, type ProviderReader } from './native-service.ts';
import type { LoginCatalog } from './service-catalog.ts';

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
};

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
export function loginIntent(
  row: LocalAgentModelEntry,
  automatic: boolean,
  workspace: Workspace,
  check: () => void,
  options: {
    image?: boolean;
    shell?: boolean;
    projection?: boolean;
    setup?: { sharedDirs?: readonly string[]; command?: string };
    write?: boolean;
    resume?: Resume;
    skill?: boolean;
    proposal?: string;
    requireLoad?: boolean;
  } = {},
) {
  loginSignal(row);
  const { scope, integration, version } = leases.get(row)!;
  const { resume, skill, proposal, write = false, image = false } = options;
  const shell = options.shell === true;
  if (image && !row.imageInput) throw new OpenCodeFailure('opencode_image_model');
  if (write && proposal) throw new OpenCodeFailure('opencode_denied');
  return {
    [intent]: {
      scope,
      integration,
      version,
      model: row.id,
      automatic,
      workspace,
      check,
      resume,
      skill,
      proposal,
      write,
      image,
      shell,
      projection: options.projection,
      setup: options.setup,
      requireLoad: options.requireLoad,
    } as const,
  };
}
export type LoginIntent = Partial<ReturnType<typeof loginIntent>>;
export const loginTurn = (request: LoginIntent) => request[intent];

// Cache only the non-secret join for nearby route decisions.
const catalogMs = 15_000;
export function createNativeLogin(
  command: () => string | undefined,
  _automatic: () => boolean,
  stateDir?: string,
  shared = createManagedService(command, { nativeStorage: 'shared' }),
  storage: () => NativeStorage = () => stateDir ? DEFAULT_NATIVE_STORAGE : 'shared',
  isolated = createManagedService(command, { stateDir, nativeStorage: 'isolated' }),
  inheritHostConfig: () => boolean = () => true,
) {
  const scopes = { shared: createLoginScope(command, shared), isolated: createLoginScope(command, isolated) };
  let current = storage();
  let currentInherit = inheritHostConfig();
  function dispose() {
    scopes.shared.dispose();
    scopes.isolated.dispose();
  }
  function select(mode?: NativeStorage) {
    const next = storage();
    const nextInherit = inheritHostConfig();
    if (next !== current || nextInherit !== currentInherit) {
      dispose();
      current = next;
      currentInherit = nextInherit;
    }
    return scopes[mode ?? current];
  }
  // Owner routes follow settings. Resume probes explicitly select the original
  // catalog without publishing those credentials or model leases to the owner.
  const managed: typeof shared = {
    use: (caller, run, ms) => select().managed.use(caller, run, ms),
    checkSettings: () => select().managed.checkSettings(),
    dispose,
  };
  return {
    managed, dispose,
    checkSettings() { select(); scopes.shared.checkSettings(); scopes.isolated.checkSettings(); },
    invalidateCatalog() { select().invalidateCatalog(); },
    providerReader: (source: ProviderReader): ProviderReader => (...args) => select().providerReader(source)(...args),
    status: (force = false) => select().status(force),
    canResume: (runId: string, turn: number) => select().canResume(runId, turn),
    forget: scopes.shared.forget,
    load: (base: LocalAgentStatus, force: boolean, requested?: string, mode?: NativeStorage) =>
      select(mode).load(base, force, requested),
    project: (base: LocalAgentStatus, defaultModel?: string, mode?: NativeStorage) =>
      select(mode).project(base, defaultModel),
  };
}

function createLoginScope(command: () => string | undefined, managed: ReturnType<typeof createManagedService>) {
  let active: Scope | undefined;
  function dispose() {
    managed.dispose();
    const prior = active;
    active = undefined;
    prior?.controller.abort();
  }
  function live(): Scope | undefined {
    let cli: string | undefined;
    try { cli = command(); } catch { /* Invalid Host settings. */ }
    if (active && active.command !== cli) {
      dispose();
    }
    if (cli && !active) {
      const controller = new AbortController();
      active = {
        command: cli,
        controller,
        current: () => !controller.signal.aborted && live()?.controller === controller,
        models: new Map(),
        checkedAt: 0,
        revision: 0,
        publishedRevision: 0,
      };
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
    managed,
    dispose,
    checkSettings() { managed.checkSettings(); live(); },
    forget(_runId: string) { /* no-op: resume state is tracked by LocalAgentRunTracker + ACP session/load */ },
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
      return { enabled: !!scope, ...(capabilities.length && { capabilities }), providers: [...new Set(models.map(id => id.split('/', 1)[0]!))], models };
    },
    canResume(_runId: string, _turn: number) {
      return Boolean(live());
    },
    async load(base: LocalAgentStatus, force: boolean, requested?: string) {
      if (!canProjectLogin(base) || !base.command || base.command !== live()?.command) return;
      await discover(force || !active?.models.size, requested);
    },
    // Never put native rows into shared CLI inventory or GET snapshots.
    project(base: LocalAgentStatus, defaultModel?: string): LocalAgentStatus {
      if (!canProjectLogin(base)) return base;
      const scope = live();
      if (!scope || base.command !== scope.command || !fresh(scope)) return base;
      const version = base.version;
      if (!supportedOpenCodeVersion(version) || (scope.models.version && scope.models.version !== version))
        return { ...base, available: false, code: 'opencode_handshake' };
      return withLoginModels(base, scope.models.keys(), row => {
        leases.set(row, { scope, version, shell: base.verifiedReadOnlyShell === true, model: row.id, integration: scope.models.get(row.id)! });
      }, [...(scope.models.capabilities?.values() ?? [])], defaultModel);
    },
  };
}
export type NativeLogin = ReturnType<typeof createNativeLogin>;
