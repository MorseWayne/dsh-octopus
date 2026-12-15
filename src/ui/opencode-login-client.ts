import * as React from 'react';
import type { LocalAgentStatus } from '../core/local-agents.ts';
import {
  OPENCODE_LOGIN_PATH,
  loginModel, withLoginModels,
  loginProvider,
  type NativeLoginStatus,
} from '../core/opencode-login.ts';
import { canProjectLogin, isOpenCodeEffortId, nativeCatalogDiagnostic, isServiceDiagnosticReason,
  OpenCodeFailure, type ServiceDiagnosticReason } from '../core/opencode.ts';
import { OPENCODE_PROVIDERS_PATH, modelLimit, providerLimit } from '../core/opencode-providers.ts';
import { AccountRequestError } from './account-client.ts';

const NATIVE_LOGIN_TIMEOUT_MS = 20_000;
export type NativeLoginAction = { action: 'status' | 'refresh' };

export type NativeRequestError = 'denied' | 'failed' | 'opencode_service' | 'opencode_data_directory' | 'opencode_auth';
export type NativeRequestFailure = { error: NativeRequestError; reason?: ServiceDiagnosticReason };

export interface NativeLoginState {
  status?: NativeLoginStatus;
  busy: boolean;
  error?: NativeRequestError;
  reason?: ServiceDiagnosticReason;
  loaded: boolean;
}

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
  if (raw.providers.length > providerLimit || raw.models.length > modelLimit) {
    failInvalidStatus();
  }
  const providers: string[] = [];
  const providerSet = new Set<string>();
  for (const item of raw.providers) {
    if (!loginProvider(item) || providerSet.has(item)) failInvalidStatus();
    providerSet.add(item);
    providers.push(item);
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
  if (!raw.enabled && (providers.length || models.length)) failInvalidStatus();
  const details = new Set<string>();
  if (raw.capabilities !== undefined && (!Array.isArray(raw.capabilities) || raw.capabilities.length > models.length)) failInvalidStatus();
  const capabilities = raw.capabilities?.map(row => {
    if (!row || !modelSet.has(row.model) || details.has(row.model) || typeof row.image !== 'boolean' ||
        !Array.isArray(row.efforts) || row.efforts.length > 64 || !row.efforts.every(isOpenCodeEffortId) ||
        new Set(row.efforts).size !== row.efforts.length) failInvalidStatus();
    details.add(row.model);
    return {model:row.model,image:row.image,efforts:row.efforts.slice()};
  });
  return { enabled: raw.enabled, providers, models, ...(capabilities?.length && {capabilities}) };
}

// Never display the response text.
export async function nativeResponse(response: Response, json: boolean, deadline: AbortSignal) {
  if (!response.ok || !json) {
    if (json && response.status === 409) {
      const body = await response.json().catch(() => undefined);
      if (body?.error === 'opencode_service' || body?.error === 'opencode_data_directory' || body?.error === 'opencode_auth')
        throw new OpenCodeFailure(body.error, isServiceDiagnosticReason(body.reason) ? body.reason : undefined);
    }
    throw new AccountRequestError(response.status || 502);
  }
  const body = await response.json();
  deadline.throwIfAborted();
  return body;
}

export function nativeRequestError(error: unknown): NativeRequestError {
  return nativeCatalogDiagnostic(error) ??
    (error instanceof AccountRequestError && [401, 403].includes(error.status) ? 'denied' : 'failed');
}

export function nativeRequestFailure(cause: unknown): NativeRequestFailure {
  const error = nativeRequestError(cause);
  const reason = cause instanceof OpenCodeFailure ? cause.serviceReason : undefined;
  return { error, ...(error === 'opencode_service' && isServiceDiagnosticReason(reason) && { reason }) };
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
  if (action?.action !== 'status' && action?.action !== 'refresh') throw new AccountRequestError(400);
  return publicNativeLoginStatus(await requestLogin({ action: action.action }, signal));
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
    setState({ ...state, busy: true });
    try {
      const status = await send(action, controller.signal);
      if (controller.signal.aborted || myEpoch !== epoch) return false;
      setState({ status, busy: false, loaded: true });
      return true;
    } catch (error) {
      if (controller.signal.aborted || myEpoch !== epoch) return false;
      setState({
        busy: false,
        loaded: true,
        ...nativeRequestFailure(error),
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
    loadStatus: () => run({ action: 'status' }),
    refresh: () => run({ action: 'refresh' }),
    reset() {
      active?.abort();
      active = undefined;
      epoch++;
      if (state.status !== undefined || state.busy || state.error !== undefined || state.loaded) {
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

export function isTrustedOpenCodeStatus(
  status: LocalAgentStatus | undefined,
  options: { savedEnabled?: boolean; baseURI?: string; origin?: string } = {},
): boolean {
  const env = options.baseURI !== undefined && options.origin !== undefined
    ? { baseURI: options.baseURI, origin: options.origin }
    : envOrigin();
  if (!hasNativeOrigin(env)) return false;
  if (options.savedEnabled === false) return false;
  return !!status && canProjectLogin(status);
}

export function mergeOpenCodeLoginStatus(
  agents: readonly LocalAgentStatus[] | undefined,
  nativeLogin: NativeLoginStatus | undefined,
  options: { savedEnabled?: boolean; baseURI?: string; origin?: string } = {},
): readonly LocalAgentStatus[] | undefined {
  if (!agents?.length || !nativeLogin?.enabled) return agents;
  const openCode = agents.find(agent => agent.id === 'opencode');
  if (!isTrustedOpenCodeStatus(openCode, options)) return agents;
  const providers = new Set(nativeLogin.providers.filter(loginProvider));
  const models = nativeLogin.models.filter(ref => loginModel(ref) && providers.has(ref.split('/', 1)[0]!));
  const merged = withLoginModels(openCode!, models, undefined, nativeLogin.capabilities);
  return merged === openCode ? agents : agents.map(agent => agent === openCode ? merged : agent);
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
    isTrustedOpenCodeStatus(openCode, { savedEnabled: savedOpenCodeEnabled });

  const loadedProbedAtRef = React.useRef<number | undefined>(undefined);
  React.useEffect(() => {
    if (!sameOrigin || savedOpenCodeEnabled === false) {
      loadedProbedAtRef.current = undefined;
      store.reset();
      return;
    }
    if (eligibleToQuery) {
      const snap = store.snapshot();
      if (snap.loaded && !snap.error && loadedProbedAtRef.current === openCode?.probedAt) return;
      loadedProbedAtRef.current = openCode?.probedAt;
      void store.loadStatus();
    }
  }, [store, sameOrigin, savedOpenCodeEnabled, eligibleToQuery, openCode?.probedAt]);

  const agents = React.useMemo(
    () => mergeOpenCodeLoginStatus(statuses, loginState.status, {
      ...(savedOpenCodeEnabled !== undefined ? { savedEnabled: savedOpenCodeEnabled } : {}),
    }),
    [statuses, loginState.status, savedOpenCodeEnabled],
  );

  return { agents, loginState, store, sameOrigin };
}
