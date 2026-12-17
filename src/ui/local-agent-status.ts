import { LOCAL_AGENT_STATUS_PATH, LOCAL_AGENT_STATUS_TTL_MS, type LocalAgentId, type LocalAgentStatus, type LocalAgentStatusSnapshot } from '../core/local-agents.ts';

export interface LocalAgentStatusFetchResult extends LocalAgentStatusSnapshot {
  ok: boolean;
  error?: string;
}

export function localAgentStatusUrl(baseURI: string, pageOrigin: string, refresh = false, agent?: LocalAgentId): URL | undefined {
  try {
    const url = new URL(LOCAL_AGENT_STATUS_PATH, baseURI);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== pageOrigin || url.username || url.password) {
      return undefined;
    }
    if (refresh) url.searchParams.set('refresh', '1');
    if (agent) url.searchParams.set('agent', agent);
    return url;
  } catch {
    return undefined;
  }
}

export async function fetchLocalAgentStatuses(
  options: {
    refresh?: boolean;
    agent?: LocalAgentId;
    snapshotOnly?: boolean;
    signal?: AbortSignal;
    environment?: { baseURI: string; pageOrigin: string; fetch: typeof globalThis.fetch };
  } = {},
): Promise<LocalAgentStatusFetchResult> {
  const source = options.environment ?? (typeof document !== 'undefined' && typeof location !== 'undefined'
    ? { baseURI: document.baseURI, pageOrigin: location.origin, fetch: globalThis.fetch.bind(globalThis) }
    : undefined);
  if (!source) return { ok: false, agents: [], error: 'Browser environment unavailable' };
  if (options.signal?.aborted) return { ok: false, agents: [], error: 'Cancelled' };
  const url = localAgentStatusUrl(source.baseURI, source.pageOrigin, options.refresh === true, options.agent);
  if (!url) return { ok: false, agents: [], error: 'Invalid status endpoint URL' };
  if (options.snapshotOnly) url.searchParams.set('snapshot', '1');

  const rootFallbackUrl = () => {
    try {
      const u = new URL(`/${LOCAL_AGENT_STATUS_PATH}`, source.pageOrigin);
      if (options.refresh === true) u.searchParams.set('refresh', '1');
      if (options.agent) u.searchParams.set('agent', options.agent);
      if (options.snapshotOnly) u.searchParams.set('snapshot', '1');
      return u.origin === source.pageOrigin && u.href !== url.href ? u : undefined;
    } catch {
      return undefined;
    }
  };

  try {
    const init: RequestInit = {
      method: 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      ...(options.signal ? { signal: options.signal } : {}),
    };
    let response = await source.fetch(url, init);
    if (response.status === 404) {
      const fallback = rootFallbackUrl();
      if (fallback) response = await source.fetch(fallback, init);
    }
    if (!response.ok || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return { ok: false, agents: [], error: `HTTP ${response.status}` };
    }
    const payload = await response.json() as Partial<LocalAgentStatusSnapshot>;
    if (!Array.isArray(payload?.agents)) {
      return {
        ok: false,
        agents: [],
        error: 'Invalid status response',
      };
    }
    return { ok: true, agents: payload.agents as LocalAgentStatus[],
      ...(typeof payload.partial === 'boolean' ? { partial: payload.partial } : {}),
      ...(typeof payload.refreshing === 'boolean' ? { refreshing: payload.refreshing } : {}),
      ...(typeof payload.fresh === 'boolean' ? { fresh: payload.fresh } : {}),
      ...(Number.isFinite(payload.checkedAt) ? { checkedAt:payload.checkedAt! } : {}),
      ...(Number.isFinite(payload.expiresAt) ? { expiresAt:payload.expiresAt! } : {}) };
  } catch (error) {
    return { ok: false, agents: [], error: 'Request failed' };
  }
}

type View = { agents?: LocalAgentStatus[]; checkedAt?: number; expiresAt?: number; fresh?: boolean; busy: boolean; error?: string | undefined };
export type LocalAgentStatusView = View;
/** In-memory projection for one saved config/host, never browser storage.
 * Unmount only unsubscribes; other tabs/consumers may still want this request. */
export function createStatusView(fetchStatus = fetchLocalAgentStatuses) {
  let view: View = { busy: false };
  const listeners = new Set<() => void>();
  const publish = (next: View) => { view = next; for (const listener of listeners) listener(); };
  const delays = [100, 300, 700, 1500, 3000, 6000, 10000];
  let active: { controller: AbortController; promise: Promise<void>; forced: boolean; agent?: LocalAgentId | undefined } | undefined;

  function load(refresh: boolean, agent?: LocalAgentId): Promise<void> {
    if (active && (!refresh || (active.forced && active.agent === agent))) return active.promise;
    active?.controller.abort();
    const controller = new AbortController();
    const { signal } = controller;
    const update = async () => {
      let result = await fetchStatus(refresh ? { refresh: true, ...(agent ? { agent } : {}), signal } : { snapshotOnly: true, signal });
      // Legacy hosts and one-shot callers have no later subscription update.
      if (!signal.aborted && !refresh && result.ok &&
          (!result.agents.length || result.fresh === false) &&
          (!listeners.size || (!result.partial && !result.refreshing))) {
        if (result.agents.length) publish({ ...result, busy: true });
        result = await fetchStatus({ signal });
      }
      for (let attempt = 0; !signal.aborted; attempt++) {
        if (!result.ok) throw new Error(result.error ?? 'unavailable');
        const waiting = !!(result.partial || result.refreshing);
        const delay = delays[attempt];
        const busy = waiting && delay !== undefined && listeners.size > 0;
        if (result.agents.length) {
          const checkedAt = result.checkedAt ?? Math.max(...result.agents.map(s => s.probedAt));
          const expiresAt = result.expiresAt ?? checkedAt + LOCAL_AGENT_STATUS_TTL_MS;
          publish({ agents: result.agents, checkedAt, expiresAt,
            fresh: !waiting && (result.fresh ?? expiresAt > Date.now()), busy });
        } else if (waiting) publish({ ...view, fresh: false, busy });
        else throw new Error('No detection snapshot available');
        if (!busy || signal.aborted) return;
        await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            resolve();
          };
          const timer = setTimeout(finish, delay);
          signal.addEventListener('abort', finish, { once: true });
        });
        if (signal.aborted) return;
        result = await fetchStatus({ snapshotOnly: true, signal });
      }
    };
    if (!view.agents || refresh || (view.expiresAt ?? 0) <= Date.now()) publish({ ...view, busy: true, error: undefined });
    const promise = update().catch(e => {
      if (!signal.aborted) publish({ ...view, busy: false, error: e instanceof Error ? e.message : 'unavailable' });
    }).finally(() => { if (active?.controller === controller) active = undefined; });
    active = { controller, promise, forced: refresh, agent };
    return promise;
  }
  async function refreshAfterChange(agent?: LocalAgentId) {
    // An account mutation needs a new read even if a force refresh was already underway.
    if (active?.forced && (!agent || active.agent === agent)) await active.promise;
    await load(true, agent);
  }
  function refreshAgent(id: LocalAgentId) {
    return refreshAfterChange(id);
  }
  function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size && active && !active.forced) {
        active.controller.abort();
        active = undefined;
      }
    };
  }
  return { load, refreshAgent, refreshAfterChange, snapshot: () => view, subscribe };
}

let lastView: {key:string; store:ReturnType<typeof createStatusView>} | undefined;
export function localStatusView(configKey: string) {
  const key = JSON.stringify([typeof document === 'undefined' ? '' : document.baseURI, configKey]);
  if (lastView?.key !== key) lastView = {key, store:createStatusView()};
  return lastView.store;
}
