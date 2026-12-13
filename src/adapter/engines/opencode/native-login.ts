import { loginModel, type NativeLoginStatus } from '../../../core/opencode-login.ts';
import type { LocalAgentModelEntry, LocalAgentStatus } from '../../../core/local-agents.ts';
import { isOpenCodeStateDirectoryError, OPEN_CODE_VERSION, OpenCodeFailure } from '../../../core/opencode.ts';
import { readLoginCatalog, readLoginHistory } from './native-service.ts';
import type { LoginHistory, LoginResult } from './login-history.ts';
import { textModel } from './catalog.ts';

type Workspace = { path: string; dev: bigint; ino: bigint };
type Resume = { run: string; owner: string; turn: number; thread: string };
type Binding = Resume & { model: string; mode: string; workspace: Workspace; data: string; history: LoginHistory };
type Scope = {
  controller: AbortController;
  current(): boolean;
  command: string;
  providers: string[];
  automaticProvider?: string;
  integrations: Map<string, string>;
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

// Only a Host-selected row has a lease. JSON, a cache entry and a previously
// serialized preview cannot carry it into a new grant.
const leases = new WeakMap<LocalAgentModelEntry, Scope>();
export function loginPreviewCurrent(row: LocalAgentModelEntry) {
  const lease = leases.get(row);
  return () => !!lease && !lease.controller.signal.aborted && lease.current();
}
export function loginSignal(row: LocalAgentModelEntry) {
  const scope = leases.get(row);
  if (!scope || scope.controller.signal.aborted || !scope.current() || !scope.models.has(row.id))
    throw new OpenCodeFailure('opencode_denied');
  return scope.controller.signal;
}
const intent = Symbol('OpenCode login turn');
export function loginIntent(row: LocalAgentModelEntry, automatic: boolean,
  workspace: Workspace, check: () => void, options: { resume?: Resume; skill?: boolean; proposal?: string; requireLoad?: boolean } = {}) {
  const scope = leases.get(row);
  if (!scope || scope.controller.signal.aborted) throw new OpenCodeFailure('opencode_denied');
  const { resume, skill, proposal } = options;
  const previous = resume && scope.threads.get(resume.run);
  if (resume && (!previous || previous.owner !== resume.owner || previous.turn !== resume.turn ||
      previous.thread !== resume.thread || previous.model !== row.id || previous.workspace.path !== workspace.path ||
      previous.workspace.dev !== workspace.dev || previous.workspace.ino !== workspace.ino))
    throw new OpenCodeFailure('opencode_session_mismatch');
  return { [intent]: { scope, model: row.id, automatic, workspace, check, previous, skill, proposal, requireLoad: options.requireLoad } };
}
export type LoginIntent = Partial<ReturnType<typeof loginIntent>>;
export const loginTurn = (request: LoginIntent) => request[intent];

export function createNativeLogin(command: () => string | undefined, invalidate: () => void,
  reservedLocalModels: (() => Promise<Set<string>>) | undefined) {
  async function read(signal: AbortSignal) {
    if (!reservedLocalModels) throw new Error('OpenCode binding index unavailable');
    const rows = await readLoginCatalog(signal);
    const reserved = await reservedLocalModels();
    return new Map([...rows].filter(([id]) => !reserved.has(id)));
  }
  let active: Scope | undefined;
  function revoke() {
    const prior = active;
    active = undefined;
    prior?.threads.clear();
    prior?.controller.abort();
    if (prior) invalidate();
  }
  function live() {
    if (active) {
      try {
        if (active.current() && active.command === command()) return active;
      } catch { /* Disposed listener or invalid Host settings. */ }
      revoke();
    }
  }
  function status(): NativeLoginStatus {
    const scope = live();
    return scope?.models.size ? { enabled: true, providers: scope.providers.slice(), models: [...scope.models.keys()],
      ...(scope.automaticProvider && { automaticProvider: scope.automaticProvider }) }
      : { enabled: false, providers: [], models: [] };
  }
  async function refresh(signal: AbortSignal, enable?: Pick<Scope, 'providers' | 'automaticProvider' | 'current'>) {
    const previous = live();
    const options = enable ?? previous;
    const cli = command();
    if (!options || !cli || !options.current()) throw new Error();
    revoke();
    const controller = new AbortController();
    const scope: Scope = { controller, command: cli, current: options.current, providers: options.providers.slice(),
      ...(options.automaticProvider && { automaticProvider: options.automaticProvider }), integrations: new Map(), models: new Map(),
      threads: new Map(), busy: new Set() };
    active = scope;
    try {
      const input = AbortSignal.any([signal, controller.signal]);
      const rows = await read(input);
      input.throwIfAborted();
      if (live() !== scope) throw new Error();
      for (const [ref, integration] of rows) {
        const id = ref.slice(0, ref.indexOf('/'));
        if (!loginModel(ref) || !scope.providers.includes(id)) continue;
        // Refresh never transfers a provider's consent to another integration.
        if ((!enable && previous?.integrations.get(id) !== integration) ||
            (scope.integrations.has(id) && scope.integrations.get(id) !== integration)) throw new Error();
        scope.integrations.set(id, integration);
        scope.models.set(ref, integration);
      }
      if (scope.integrations.size !== scope.providers.length) throw new Error();
      invalidate();
      return status();
    } catch (error) {
      if (active === scope) revoke();
      if (isOpenCodeStateDirectoryError(error)) throw error;
      throw new Error('OpenCode login unavailable');
    }
  }
  return {
    revoke, status, refresh,
    // A same-name model in a later grant cannot recover an old task.
    canResume(runId: string, turn: number) {
      return live()?.threads.get(runId)?.turn === turn;
    },
    checkSettings() { live(); },
    automatic: () => {
      const scope = live();
      return !!scope?.automaticProvider && scope.models.size > 0;
    },
    // Project only onto a routing request. No native rows in the shared CLI
    // inventory, GET status snapshots, account store or anonymous probes.
    project(base: LocalAgentStatus): LocalAgentStatus {
      const scope = live();
      if (!scope || base.id !== 'opencode' || !base.enabled || base.command !== scope.command || base.signedIn === false ||
          base.version !== OPEN_CODE_VERSION || base.coInstallConflict || (base.code && base.code !== 'opencode_model')) return base;
      const taken = new Set([...base.models.map(row => row.id), ...(base.accounts ?? []).flatMap(a => a.models ?? [])]);
      const models = base.models.slice();
      for (const id of scope.models.keys()) {
        if (taken.has(id)) continue;
        const row: LocalAgentModelEntry = { ...textModel(id, false), openCode: {
          origin: 'native', anonymous: false, price: 'unknown', automatic: id.split('/', 1)[0] === scope.automaticProvider,
        } };
        leases.set(row, scope);
        models.push(row);
      }
      if (base.models.length === models.length) return base;
      const { code, error, declared, ...status } = base;
      return { ...status, ...(declared && { declared: base.available ? declared : {
        loadSession: declared.loadSession, resume: false, fork: false, httpMcp: false, image: false,
      } }), available: true, models };
    },
    select(request: LoginIntent & { cliModel: string; command: string; runId?: string; ownerSessionId?: string;
      turnIndex?: number; resumeThreadId?: string }): LoginSelection {
      const turn = loginTurn(request);
      const scope = live();
      const model = request.cliModel;
      const integration = scope?.models.get(model);
      if (!turn || !scope || !integration || scope !== turn.scope || scope.command !== request.command || model !== turn.model ||
          (turn.automatic && scope.automaticProvider !== model.split('/', 1)[0])) throw new OpenCodeFailure('opencode_denied');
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
          scope.threads.set(run, { run, owner, model, turn: index, thread, mode, data, workspace: turn.workspace, history });
          return true;
        },
        invalidate() { if (active === scope) revoke(); },
        async revalidate(signal) {
          check();
          const current = await read(signal).catch(error => {
            if (isOpenCodeStateDirectoryError(error)) throw error;
          });
          signal.throwIfAborted();
          check();
          if (current?.get(model) !== integration) throw new OpenCodeFailure('opencode_auth');
          if (previous) await preflight(signal);
        },
      };
    },
  };
}
export type NativeLogin = ReturnType<typeof createNativeLogin>;
