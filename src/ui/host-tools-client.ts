import type { ToolExposureConfig } from '../core/routing-policy.ts';
import { USAGE_ENGINES, USAGE_SOURCES, type UsageReport, type UsageQuery } from '../core/tool-usage.ts';
import {
  classifyShareableHostTool, HOST_TOOL_NAME_RE, isHostToolGroupId, isUnshareableHostTool,
  LOCAL_AGENT_HOST_TOOLS_PATH, type HostToolCatalogItem,
} from '../core/host-tool-policy.ts';
import { EXPOSURE_REASONS, EXPOSURE_STATES, type ExposureReport, type BridgeDisplay } from '../core/lazy-tool-policy.ts';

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

interface CatalogOptions {
  signal?: AbortSignal;
  resolveOrigins?: boolean;
  environment?: { baseURI: string; pageOrigin: string; fetch: typeof globalThis.fetch };
}

async function readCatalog(options: CatalogOptions, sessionId?: string, query?: UsageQuery, draft?: ToolExposureConfig) {
  try {
    const source = options.environment ?? (typeof document !== 'undefined' && typeof location !== 'undefined'
      ? { baseURI: document.baseURI, pageOrigin: location.origin, fetch: globalThis.fetch.bind(globalThis) }
      : undefined);
    if (!source) return { ok: false as const, error: 'Browser environment unavailable' };
    const url = new URL(LOCAL_AGENT_HOST_TOOLS_PATH, source.baseURI);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== source.pageOrigin || url.username || url.password) {
      return { ok: false as const, error: 'Invalid catalog endpoint URL' };
    }
    if (sessionId !== undefined) url.searchParams.set('exposure', sessionId);
    if (query) {
      url.searchParams.set('usage', query.range);
      url.searchParams.set('source', query.source);
      if (query.engine) url.searchParams.set('engine', query.engine);
      if (query.name) url.searchParams.set('tool', query.name);
      if (query.offset) url.searchParams.set('offset', String(query.offset));
    }
    if (options.resolveOrigins) url.searchParams.set('origins', '1');
    const init: RequestInit = {
      method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      ...(options.signal ? { signal: options.signal } : {}),
      ...(draft && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(draft) }),
    };
    let response = await source.fetch(url, init);
    const rootUrl = new URL('/' + LOCAL_AGENT_HOST_TOOLS_PATH + url.search, url.origin);
    if (response.status === 404 && url.href !== rootUrl.href) response = await source.fetch(rootUrl, init);
    if (!response.ok) return { ok: false as const, error: `HTTP ${response.status}` };
    if (response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
      return { ok: false as const, error: 'Invalid catalog response' };
    }
    return { ok: true as const, payload: await response.json() };
  } catch (error) {
    return { ok: false as const, error: error instanceof Error ? error.message : 'Request failed' };
  }
}

export async function fetchToolUsage(sessionId: string, query: UsageQuery, options: CatalogOptions = {}): Promise<UsageReport | undefined> {
  const result = await readCatalog(options, sessionId, query);
  const report: UsageReport | undefined = result.ok ? result.payload?.usage : undefined;
  if (!report || !natural(report.turns) || !natural(report.sessions) || typeof report.partial !== 'boolean'
    || !(report.since === null || natural(report.since)) || !(report.workerSince === null || natural(report.workerSince))
    || !Array.isArray(report.tools) || !report.tools.every(t => t && typeof t.name === 'string'
      && HOST_TOOL_NAME_RE.test(t.name) && [t.calls, t.turns, t.success, t.failed, t.last].every(natural))) return;
  const d = report.details;
  if (d && (d.name !== query.name || !Array.isArray(d.daily) || !d.daily.every(natural)
    || (d.next !== undefined && !natural(d.next))
    || !Array.isArray(d.records) || !d.records.every(r => r && natural(r.time) && typeof r.sessionId === 'string'
      && (!r.engine || USAGE_ENGINES.includes(r.engine)) && USAGE_SOURCES.includes(r.source) && ['success', 'failed', 'unknown'].includes(r.outcome)))) return;
  return report;
}

const natural = (value: number) => Number.isSafeInteger(value) && value >= 0;
const names = (list: string[]) => Array.isArray(list) && list.every(n => typeof n === 'string' && HOST_TOOL_NAME_RE.test(n));
function validBridge(b: BridgeDisplay) {
  return b && [b.direct, b.deferred, b.gateways, b.compressed, b.conflicts].every(names)
    && [b.originalBytes, b.estimatedBytes, b.budget, b.catalogBytes].every(natural) && b.budget > 0
    && (b.time === undefined || natural(b.time));
}
export async function fetchToolExposure(sessionId: string, options: CatalogOptions & { draft?: ToolExposureConfig } = {}): Promise<ExposureReport | undefined> {
  const result = await readCatalog(options, sessionId, undefined, options.draft);
  const report: ExposureReport | undefined = result.ok ? result.payload?.exposure : undefined;
  if (!report || !natural(report.originalBytes) || !natural(report.visibleBytes)
    || (report.selectorBytes !== undefined && !natural(report.selectorBytes))
    || !EXPOSURE_REASONS.includes(report.reason)) return;
  for (const list of [report.tools, report.catalog ?? []])
    if (!Array.isArray(list) || !list.every(t => t && typeof t.name === 'string' && HOST_TOOL_NAME_RE.test(t.name)
      && natural(t.bytes) && EXPOSURE_STATES.includes(t.state))) return;
  if ((report.agy && !validBridge(report.agy)) || (report.published && !validBridge(report.published))
    || (report.agyDefaultDirect && !names(report.agyDefaultDirect))
    || (report.lastNative && (!names(report.lastNative.names) || !natural(report.lastNative.time)))) return;
  const h = report.history;
  if (h && (!natural(h.time) || !names(h.added) || !names(h.removed)
    || ![h.before, h.after].every(m => m && [m.host, m.direct, m.deferred, m.gateways, m.bytes, m.catalogBytes].every(natural)))) return;
  return report;
}

export async function fetchHostTools(options: CatalogOptions = {}): Promise<FetchResult> {
  const result = await readCatalog(options);
  if (!result.ok) return result;
  const { payload } = result;
  if (!Array.isArray(payload?.tools) || !payload.tools.every(isCatalogItem)) return { ok: false as const, error: 'Invalid catalog response' };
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
}
