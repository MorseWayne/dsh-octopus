import { LOCAL_AGENT_STATUS_PATH, LOCAL_AGENT_STATUS_TTL_MS, type LocalAgentStatus } from '../core/local-agents.ts';

export interface LocalAgentStatusFetchResult {
  ok: boolean;
  agents: LocalAgentStatus[];
  checkedAt?: number;
  expiresAt?: number;
  fresh?: boolean;
  error?: string;
}

export function localAgentStatusUrl(baseURI: string, pageOrigin: string, refresh = false): URL | undefined {
  try {
    const url = new URL(LOCAL_AGENT_STATUS_PATH, baseURI);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== pageOrigin || url.username || url.password) {
      return undefined;
    }
    if (refresh) url.searchParams.set('refresh', '1');
    return url;
  } catch {
    return undefined;
  }
}

export async function fetchLocalAgentStatuses(
  options: {
    refresh?: boolean;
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
  const url = localAgentStatusUrl(source.baseURI, source.pageOrigin, options.refresh === true);
  if (!url) return { ok: false, agents: [], error: 'Invalid status endpoint URL' };
  if (options.snapshotOnly) url.searchParams.set('snapshot', '1');

  const rootFallbackUrl = () => {
    try {
      const u = new URL(`/${LOCAL_AGENT_STATUS_PATH}`, source.pageOrigin);
      if (options.refresh === true) u.searchParams.set('refresh', '1');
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
    const payload = await response.json() as { agents?: unknown; error?: unknown; checkedAt?: number; expiresAt?: number; fresh?: boolean };
    if (!Array.isArray(payload?.agents)) {
      return {
        ok: false,
        agents: [],
        error: 'Invalid status response',
      };
    }
    return { ok: true, agents: payload.agents as LocalAgentStatus[],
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
  let pending: Promise<void> | undefined;
  let force = false;
  const listeners = new Set<() => void>();
  const publish = (next: View) => { view = next; for (const listener of listeners) listener(); };
  function load(refresh: boolean) {
    force ||= refresh;
    if (pending) return pending;
    const update = async () => {
      const accept = (r: LocalAgentStatusFetchResult) => {
        if (!r.ok) throw new Error(r.error ?? 'unavailable');
        if (r.agents.length) {
          const checkedAt = r.checkedAt ?? Math.max(...r.agents.map(s => s.probedAt));
          const expiresAt = r.expiresAt ?? checkedAt + LOCAL_AGENT_STATUS_TTL_MS;
          publish({ agents: r.agents, checkedAt, expiresAt, fresh: r.fresh ?? (expiresAt > Date.now()), busy: false });
        }
      };
      if (!force) {
        // Cheap read, never launches a CLI. Also sees newer dispatch-side probes.
        const snapshot = await fetchStatus({snapshotOnly:true});
        accept(snapshot);
        // Prefer the host's clock (the browser may be on another machine).
        if (!force && snapshot.agents.length && (snapshot.fresh ?? ((view.expiresAt ?? 0) > Date.now()))) return;
      }
      publish({ ...view, busy:true, error:undefined });
      const result = await fetchStatus({refresh:force});
      if (result.ok && !result.agents.length) throw new Error('No detection snapshot available');
      accept(result);
    };
    if (!view.agents || refresh || (view.expiresAt ?? 0) <= Date.now()) publish({...view, busy:true, error:undefined});
    pending = update().catch(e => publish({ ...view, busy:false, error:e instanceof Error ? e.message : 'unavailable' }))
      .finally(() => { force = false; pending = undefined; });
    return pending;
  }
  // A probe started before an account mutation cannot attest the new state.
  async function refreshAfterChange() {
    if (pending) await pending;
    await load(true);
  }
  return { load, refreshAfterChange, snapshot: () => view, subscribe: (f: () => void) => { listeners.add(f); return () => { listeners.delete(f); }; } };
}

let lastView: {key:string; store:ReturnType<typeof createStatusView>} | undefined;
export function localStatusView(configKey: string) {
  const key = JSON.stringify([typeof document === 'undefined' ? '' : document.baseURI, configKey]);
  if (lastView?.key !== key) lastView = {key, store:createStatusView()};
  return lastView.store;
}
