import { LOCAL_AGENT_STATUS_PATH, type LocalAgentStatus } from '../core/local-agents.ts';

export interface LocalAgentStatusFetchResult {
  ok: boolean;
  agents: LocalAgentStatus[];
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

  const rootFallbackUrl = () => {
    try {
      const u = new URL(`/${LOCAL_AGENT_STATUS_PATH}`, source.pageOrigin);
      if (options.refresh === true) u.searchParams.set('refresh', '1');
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
    const payload = await response.json() as { agents?: unknown; error?: unknown };
    if (!Array.isArray(payload?.agents)) {
      return {
        ok: false,
        agents: [],
        error: typeof payload?.error === 'string' ? payload.error : 'Invalid status response',
      };
    }
    return { ok: true, agents: payload.agents as LocalAgentStatus[] };
  } catch (error) {
    return { ok: false, agents: [], error: error instanceof Error ? error.message : 'Request failed' };
  }
}
