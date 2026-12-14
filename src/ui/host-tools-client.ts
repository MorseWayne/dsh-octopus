import {
  classifyShareableHostTool, HOST_TOOL_NAME_RE, isHostToolGroupId, isUnshareableHostTool,
  LOCAL_AGENT_HOST_TOOLS_PATH, type HostToolCatalogItem,
} from '../core/host-tool-policy.ts';

type FetchResult = { ok: true; tools: HostToolCatalogItem[] } | { ok: false; error: string };

function isLocalizedText(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (row.en === undefined || typeof row.en === 'string')
    && (row.zh === undefined || typeof row.zh === 'string');
}

function isCatalogItem(item: unknown): item is Omit<HostToolCatalogItem, 'groupId'> & { groupId?: HostToolCatalogItem['groupId'] } {
  if (!item || typeof item !== 'object') return false;
  const row = item as Record<string, unknown>;
  return typeof row.name === 'string' && HOST_TOOL_NAME_RE.test(row.name)
    && typeof row.description === 'string' && typeof row.groupLabel === 'string'
    && (row.groupId === undefined || isHostToolGroupId(row.groupId))
    && (row.sourceKind === 'dsh-builtin' || row.sourceKind === 'mcp' || row.sourceKind === 'plugin')
    && (row.preset === undefined || row.preset === 'skills' || row.preset === 'readOnlyHelpers')
    && (row.serverName === undefined || typeof row.serverName === 'string')
    && (row.packageName === undefined || (typeof row.packageName === 'string' && row.packageName.length > 0))
    && isLocalizedText(row.groupTitles)
    && isLocalizedText(row.groupDescriptions)
    && (row.readOnlySafe === undefined || typeof row.readOnlySafe === 'boolean')
    && (row.defaultRecommended === undefined || typeof row.defaultRecommended === 'boolean');
}

export async function fetchHostTools(options: {
  signal?: AbortSignal;
  resolveOrigins?: boolean;
  environment?: { baseURI: string; pageOrigin: string; fetch: typeof globalThis.fetch };
} = {}): Promise<FetchResult> {
  try {
    const source = options.environment ?? (typeof document !== 'undefined' && typeof location !== 'undefined'
      ? { baseURI: document.baseURI, pageOrigin: location.origin, fetch: globalThis.fetch.bind(globalThis) }
      : undefined);
    if (!source) return { ok: false, error: 'Browser environment unavailable' };
    const url = new URL(LOCAL_AGENT_HOST_TOOLS_PATH, source.baseURI);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== source.pageOrigin || url.username || url.password) {
      return { ok: false, error: 'Invalid catalog endpoint URL' };
    }
    if (options.resolveOrigins) url.searchParams.set('origins', '1');
    const init: RequestInit = {
      method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      ...(options.signal ? { signal: options.signal } : {}),
    };
    let response = await source.fetch(url, init);
    const rootUrl = new URL('/' + LOCAL_AGENT_HOST_TOOLS_PATH + url.search, url.origin);
    if (response.status === 404 && url.href !== rootUrl.href) response = await source.fetch(rootUrl, init);
    if (!response.ok) return { ok: false, error: `HTTP ${response.status}` };
    if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return { ok: false, error: 'Invalid catalog response' };
    }
    const payload = await response.json();
    if (!Array.isArray(payload?.tools) || !payload.tools.every(isCatalogItem)) return { ok: false, error: 'Invalid catalog response' };
    const unique = new Map<string, HostToolCatalogItem>();
    for (const item of payload.tools as Array<Omit<HostToolCatalogItem, 'groupId'> & { groupId?: HostToolCatalogItem['groupId'] }>) {
      if (isUnshareableHostTool(item.name)) continue;
      if (item.groupId) {
        unique.set(item.name, item as HostToolCatalogItem);
      } else {
        const classified = classifyShareableHostTool(item.name, item.description);
        if (classified) unique.set(item.name, { ...classified, ...item, groupId: classified.groupId });
      }
    }
    return { ok: true, tools: [...unique.values()] };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'Request failed' };
  }
}
