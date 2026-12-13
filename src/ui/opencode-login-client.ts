import * as React from 'react';
import type { LocalAgentModelEntry, LocalAgentStatus } from '../core/local-agents.ts';
import {
  OPENCODE_LOGIN_PATH,
  loginModel,
  loginProvider,
  type NativeLoginStatus,
} from '../core/opencode-login.ts';
import { isOpenCodeStateDirectoryError, OPEN_CODE_VERSION, OpenCodeFailure } from '../core/opencode.ts';
import { OPENCODE_PROVIDERS_PATH, type ProviderSnapshot } from '../core/opencode-providers.ts';
import { AccountRequestError } from './account-client.ts';

export const MAX_NATIVE_LOGIN_PROVIDERS = 32;
const MAX_NATIVE_LOGIN_MODELS = 8192;
const NATIVE_LOGIN_TIMEOUT_MS = 20_000;

export type NativeLoginAction =
  | { action: 'status' }
  | { action: 'refresh' }
  | { action: 'revoke' }
  | {
      action: 'enable';
      providers: string[];
      acceptNativeHistory: true;
      acceptNativeConfig: true;
      acceptChargesAndRetries: true;
      automaticProvider?: string;
    };

export type NativeRequestError = 'denied' | 'failed' | 'opencode_state_directory';

export interface NativeLoginState {
  status?: NativeLoginStatus;
  busy: boolean;
  activeAction?: NativeLoginAction['action'];
  error?: NativeRequestError;
  notice?: 'revoked';
  loaded: boolean;
}

export type SourceEligibility =
  | { kind: 'eligible'; providers: string[] }
  | { kind: 'builtin-zen' }
  | { kind: 'env-only' }
  | { kind: 'disconnected' }
  | { kind: 'no-models' };

function envOrigin(): { baseURI: string; origin: string } | undefined {
  if (typeof document === 'undefined' || typeof location === 'undefined') return undefined;
  return { baseURI: document.baseURI, origin: location.origin };
}

export function nativeOpenCodeURL(path: typeof OPENCODE_LOGIN_PATH | typeof OPENCODE_PROVIDERS_PATH, env = envOrigin()): URL {
  if (!env || !URL.canParse(path, env.baseURI)) throw new AccountRequestError(403);
  const url = new URL(path, env.baseURI);
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== env.origin || url.username || url.password) {
    throw new AccountRequestError(403);
  }
  return url;
}

export function nativeLoginURL(baseURI: string, origin: string) {
  return nativeOpenCodeURL(OPENCODE_LOGIN_PATH, { baseURI, origin });
}

export function hasNativeOrigin(env = envOrigin()) {
  if (!env) return false;
  try {
    nativeLoginURL(env.baseURI, env.origin);
    return true;
  } catch {
    return false;
  }
}

function failInvalidStatus(): never {
  throw new AccountRequestError(502);
}

/** Validate and project only public NativeLoginStatus fields at the client boundary. */
export function publicNativeLoginStatus(value: unknown): NativeLoginStatus {
  if (!value || typeof value !== 'object' || Array.isArray(value)) failInvalidStatus();
  const raw = value as Record<string, unknown>;
  if (typeof raw.enabled !== 'boolean' || !Array.isArray(raw.providers) || !Array.isArray(raw.models)) {
    failInvalidStatus();
  }
  if (raw.providers.length > MAX_NATIVE_LOGIN_PROVIDERS || raw.models.length > MAX_NATIVE_LOGIN_MODELS) {
    failInvalidStatus();
  }
  const providers: string[] = [];
  const providerSet = new Set<string>();
  for (const item of raw.providers) {
    if (!loginProvider(item) || providerSet.has(item)) failInvalidStatus();
    providerSet.add(item);
    providers.push(item);
  }
  let automaticProvider: string | undefined;
  if (raw.automaticProvider !== undefined) {
    if (typeof raw.automaticProvider !== 'string' || !loginProvider(raw.automaticProvider) || !providerSet.has(raw.automaticProvider)) {
      failInvalidStatus();
    }
    automaticProvider = raw.automaticProvider;
  }
  const models: string[] = [];
  const modelSet = new Set<string>();
  for (const ref of raw.models) {
    if (!loginModel(ref) || modelSet.has(ref)) failInvalidStatus();
    const slash = ref.indexOf('/');
    const provider = slash > 0 ? ref.slice(0, slash) : '';
    if (!providerSet.has(provider)) failInvalidStatus();
    modelSet.add(ref);
    models.push(ref);
  }
  if (!raw.enabled) {
    if (providers.length > 0 || models.length > 0 || automaticProvider !== undefined) failInvalidStatus();
    return { enabled: false, providers: [], models: [] };
  }
  return {
    enabled: true,
    providers,
    ...(automaticProvider !== undefined ? { automaticProvider } : {}),
    models,
  };
}

function validateOutgoingAction(action: NativeLoginAction): NativeLoginAction {
  if (!action || typeof action !== 'object' || 'toJSON' in action) throw new AccountRequestError(400);
  if (action.action === 'status' || action.action === 'refresh' || action.action === 'revoke') {
    if (Object.keys(action).length !== 1) throw new AccountRequestError(400);
    return { action: action.action };
  }
  if (action.action === 'enable') {
    const keys = Object.keys(action);
    const allowedKeys = new Set(['action', 'providers', 'acceptNativeHistory', 'acceptNativeConfig', 'acceptChargesAndRetries', 'automaticProvider']);
    if (!keys.every(k => allowedKeys.has(k))) throw new AccountRequestError(400);
    if (!Array.isArray(action.providers) || action.providers.length < 1 || action.providers.length > MAX_NATIVE_LOGIN_PROVIDERS) {
      throw new AccountRequestError(400);
    }
    const unique = new Set<string>();
    const providers: string[] = [];
    for (const p of action.providers) {
      if (!loginProvider(p) || unique.has(p)) throw new AccountRequestError(400);
      unique.add(p);
      providers.push(p);
    }
    if (action.acceptNativeHistory !== true || action.acceptNativeConfig !== true || action.acceptChargesAndRetries !== true) {
      throw new AccountRequestError(403);
    }
    let automaticProvider: string | undefined;
    if (action.automaticProvider !== undefined) {
      if (!loginProvider(action.automaticProvider) || !unique.has(action.automaticProvider)) {
        throw new AccountRequestError(400);
      }
      automaticProvider = action.automaticProvider;
    }
    return {
      action: 'enable',
      providers,
      acceptNativeHistory: true,
      acceptNativeConfig: true,
      acceptChargesAndRetries: true,
      ...(automaticProvider !== undefined ? { automaticProvider } : {}),
    };
  }
  throw new AccountRequestError(400);
}

// Catalog and login share a single public filesystem error. Never display the response text.
export async function nativeResponse(response: Response, json: boolean, deadline: AbortSignal) {
  if (!response.ok || !json) {
    if (json && response.status === 409) {
      const body = await response.json().catch(() => undefined);
      if (body?.error === 'opencode_state_directory') throw new OpenCodeFailure('opencode_state_directory');
    }
    throw new AccountRequestError(response.status || 502);
  }
  const body = await response.json();
  deadline.throwIfAborted();
  return body;
}

export function nativeRequestError(error: unknown): NativeRequestError {
  if (isOpenCodeStateDirectoryError(error)) return 'opencode_state_directory';
  return error instanceof AccountRequestError && [401, 403].includes(error.status) ? 'denied' : 'failed';
}

async function requestLogin(payload: NativeLoginAction | { action: 'canResume'; runId: string; turn: number }, signal: AbortSignal) {
  const url = nativeOpenCodeURL(OPENCODE_LOGIN_PATH);
  signal.throwIfAborted();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(NATIVE_LOGIN_TIMEOUT_MS)]);
  const response = await fetch(url, {
    method: 'POST',
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    referrerPolicy: 'strict-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: deadline,
  });
  const json = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/json';
  return nativeResponse(response, json, deadline);
}

export async function postNativeLogin(action: NativeLoginAction, signal: AbortSignal): Promise<NativeLoginStatus> {
  return publicNativeLoginStatus(await requestLogin(validateOutgoingAction(action), signal));
}

// A model can remain available after the Host dropped its old thread leases.
// Ask about this run only. Do not export the Host's thread IDs or history.
export function useNativeContinuation(status: NativeLoginStatus | undefined, runId: string, turn: number | undefined) {
  const [bound, setBound] = React.useState<{ status: NativeLoginStatus; runId: string; turn: number }>();
  React.useEffect(() => {
    if (!status?.enabled || !turn) return;
    const controller = new AbortController();
    void requestLogin({ action: 'canResume', runId, turn }, controller.signal).then(result => {
      if (!controller.signal.aborted && result?.available === true) setBound({ status, runId, turn });
    }).catch(() => {});
    return () => controller.abort();
  }, [status, runId, turn]);
  return !!bound && bound.runId === runId && bound.turn === turn && bound.status === status;
}

export function classifyNativeSource(source: ProviderSnapshot['sources'][number]): SourceEligibility {
  const validProviders = source.providers.filter(id => loginProvider(id));
  if (source.integration === 'opencode' && validProviders.length === 0) {
    return { kind: 'builtin-zen' };
  }
  if (source.env > 0 || (source.oauth === 0 && source.keys === 0)) {
    return source.env > 0 ? { kind: 'env-only' } : { kind: 'disconnected' };
  }
  if (validProviders.length === 0) return { kind: 'builtin-zen' };
  const readyProviders = validProviders.filter(provider =>
    source.models.some(m => m.enabled && m.text && m.tools && loginModel(m.ref) && m.ref.startsWith(provider + '/')),
  );
  if (readyProviders.length === 0) return { kind: 'no-models' };
  return { kind: 'eligible', providers: readyProviders };
}

export function createNativeLoginStore(
  send: (action: NativeLoginAction, signal: AbortSignal) => Promise<NativeLoginStatus> = postNativeLogin,
) {
  let state: NativeLoginState = { busy: false, loaded: false };
  let epoch = 0;
  let active: AbortController | undefined;
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const setState = (next: NativeLoginState) => {
    state = next;
    emit();
  };

  async function run(action: NativeLoginAction): Promise<boolean> {
    if (action.action === 'status' && state.busy) return false;
    active?.abort();
    const controller = new AbortController();
    active = controller;
    const myEpoch = ++epoch;
    // Clear prior active choices before refresh/revoke/enable so a failure never leaves stale selection active.
    const nextBase: NativeLoginState = action.action === 'status'
      ? {
          busy: true,
          activeAction: action.action,
          loaded: state.loaded,
          ...(state.status ? { status: state.status } : {}),
        }
      : { busy: true, activeAction: action.action, loaded: state.loaded };
    setState(nextBase);
    try {
      const status = await send(action, controller.signal);
      if (controller.signal.aborted || myEpoch !== epoch) return false;
      setState({
        status,
        busy: false,
        loaded: true,
        ...(action.action === 'revoke' && !status.enabled ? { notice: 'revoked' as const } : {}),
      });
      return true;
    } catch (error) {
      if (controller.signal.aborted || myEpoch !== epoch) return false;
      setState({
        busy: false,
        loaded: true,
        error: nativeRequestError(error),
      });
      return false;
    } finally {
      if (active === controller) active = undefined;
    }
  }

  return {
    snapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    ensureStatus() {
      if (state.loaded || state.busy) return Promise.resolve(false);
      return run({ action: 'status' });
    },
    loadStatus: () => run({ action: 'status' }),
    clearDirectoryError() {
      if (state.error === 'opencode_state_directory') setState({ busy: false, loaded: true });
    },
    enable: (req: Extract<NativeLoginAction, { action: 'enable' }>) => run(req),
    refresh: () => run({ action: 'refresh' }),
    revoke: () => run({ action: 'revoke' }),
    reset() {
      active?.abort();
      active = undefined;
      epoch++;
      if (state.status !== undefined || state.busy || state.error !== undefined || state.notice !== undefined || state.loaded) {
        setState({ busy: false, loaded: false });
      }
    },
  };
}

let cachedStore: { key: string; store: ReturnType<typeof createNativeLoginStore> } | undefined;

export function nativeLoginStore() {
  const env = envOrigin();
  const key = env ? JSON.stringify([env.baseURI, env.origin]) : 'ssr';
  if (cachedStore?.key !== key) {
    cachedStore?.store.reset();
    cachedStore = { key, store: createNativeLoginStore() };
  }
  return cachedStore.store;
}

export function resetNativeLoginStoreForTests() {
  cachedStore?.store.reset();
  cachedStore = undefined;
}

export function isTrustedOpenCodeStatus(
  status: LocalAgentStatus | undefined,
  options: { savedEnabled?: boolean; baseURI?: string; origin?: string } = {},
): boolean {
  const env = options.baseURI !== undefined && options.origin !== undefined
    ? { baseURI: options.baseURI, origin: options.origin }
    : envOrigin();
  if (!hasNativeOrigin(env)) return false;
  if (options.savedEnabled === false) return false;
  if (!status || status.id !== 'opencode') return false;
  return status.enabled === true &&
    ((status.available === true && !status.code) || status.code === 'opencode_model') &&
    status.version === OPEN_CODE_VERSION &&
    status.signedIn !== false &&
    !status.coInstallConflict?.detected;
}

export function buildNativeLoginModelEntry(ref: string, automatic: boolean): LocalAgentModelEntry {
  return {
    id: ref,
    label: ref,
    efforts: [],
    imageInput: false,
    isDefault: false,
    openCode: {
      origin: 'native',
      anonymous: false,
      price: 'unknown',
      automatic,
    },
  };
}

/** Merge authorized native login models into an enabled, trusted OpenCode status without overwriting existing routes or models. */
export function mergeOpenCodeLoginStatus(
  agents: readonly LocalAgentStatus[] | undefined,
  nativeLogin: NativeLoginStatus | undefined,
  options: { savedEnabled?: boolean; baseURI?: string; origin?: string } = {},
): readonly LocalAgentStatus[] | undefined {
  if (!agents?.length || !nativeLogin?.enabled) return agents;
  const openCode = agents.find(agent => agent.id === 'opencode');
  if (!isTrustedOpenCodeStatus(openCode, options)) return agents;
  const existingIds = new Set([...openCode!.models.map(m => m.id), ...(openCode!.accounts ?? []).flatMap(a => a.models ?? [])]);
  const allowedProviders = new Set(nativeLogin.providers.filter((p: string) => loginProvider(p)));
  const autoProvider = nativeLogin.automaticProvider && allowedProviders.has(nativeLogin.automaticProvider)
    ? nativeLogin.automaticProvider : undefined;
  const added: LocalAgentModelEntry[] = [];
  for (const ref of nativeLogin.models) {
    if (!loginModel(ref) || existingIds.has(ref)) continue;
    const slash = ref.indexOf('/');
    const provider = slash > 0 ? ref.slice(0, slash) : '';
    if (!allowedProviders.has(provider)) continue;
    existingIds.add(ref);
    added.push(buildNativeLoginModelEntry(ref, autoProvider === provider));
  }
  if (!added.length) return agents;
  return agents.map(agent => {
    if (agent.id !== 'opencode') return agent;
    const { code, error, declared, ...rest } = agent;
    return { ...rest, ...(agent.available && declared && { declared }), available: true, models: [...agent.models, ...added] };
  });
}

export function useMergedLocalStatuses(
  statuses: readonly LocalAgentStatus[] | undefined,
  savedOpenCodeEnabled?: boolean,
) {
  const store = nativeLoginStore();
  const loginState = React.useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const sameOrigin = hasNativeOrigin();
  const openCode = statuses?.find(s => s.id === 'opencode');
  const eligibleToQuery = sameOrigin && savedOpenCodeEnabled === true &&
    (!openCode || isTrustedOpenCodeStatus(openCode, { savedEnabled: savedOpenCodeEnabled }));

  React.useEffect(() => {
    if (!sameOrigin || savedOpenCodeEnabled === false) {
      store.reset();
      return;
    }
    if (eligibleToQuery) {
      void store.ensureStatus();
    }
  }, [store, sameOrigin, savedOpenCodeEnabled, eligibleToQuery]);

  const agents = React.useMemo(
    () => mergeOpenCodeLoginStatus(statuses, loginState.status, {
      ...(savedOpenCodeEnabled !== undefined ? { savedEnabled: savedOpenCodeEnabled } : {}),
    }),
    [statuses, loginState.status, savedOpenCodeEnabled],
  );

  return { agents, loginState, store, sameOrigin };
}
