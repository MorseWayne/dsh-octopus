import {
  LOCAL_AGENT_ANALYTICS_PATH,
  type AnalyticsDashboardSnapshot,
  type AnalyticsQuery,
  type AnalyticsSeriesPoint,
} from '../../../core/analytics.ts';
import { BUILTINS, type BuiltinId } from '../../../core/categories.ts';

export type AnalyticsLocale = 'en' | 'zh';

export async function fetchAnalyticsSnapshot(
  query: AnalyticsQuery,
  signal?: AbortSignal,
): Promise<AnalyticsDashboardSnapshot> {
  if (typeof window === 'undefined' || typeof fetch !== 'function') {
    throw new Error('unavailable');
  }
  const baseHref = typeof document !== 'undefined' && document.baseURI ? document.baseURI : window.location.href;
  const url = new URL(LOCAL_AGENT_ANALYTICS_PATH, baseHref);
  if (url.origin !== window.location.origin) {
    throw new Error('forbidden');
  }
  url.searchParams.set('range', query.range);
  if (query.range === 'custom') {
    url.searchParams.set('from', query.from);
    url.searchParams.set('to', query.to);
  }
  const agent = query.agent?.trim();
  const project = query.project?.trim();
  if (agent) url.searchParams.set('agent', agent);
  if (query.model?.trim()) url.searchParams.set('model', query.model.trim());
  if (project) url.searchParams.set('project', project);

  const response = await fetch(url.href, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: { accept: 'application/json' },
    ...(signal ? { signal } : {}),
  });

  const body = await response.json().catch(() => null) as (Partial<AnalyticsDashboardSnapshot> & { error?: string }) | null;
  if (!response.ok) {
    throw new Error(typeof body?.error === 'string' && body.error ? body.error : `HTTP ${response.status}`);
  }
  if (!body || typeof body !== 'object' || !body.overview || !Array.isArray(body.series)) {
    throw new Error('invalid_analytics_response');
  }
  return body as AnalyticsDashboardSnapshot;
}

function trimFixed(value: number, digits: number): string {
  const text = value.toFixed(digits);
  return text.includes('.') ? text.replace(/\.?0+$/, '') : text;
}

export function formatCompactNumber(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  if (abs < 1_000) return `${sign}${Math.round(abs).toLocaleString('en-US')}`;
  if (abs < 1_000_000) return `${sign}${trimFixed(abs / 1_000, abs < 10_000 ? 1 : abs < 100_000 ? 1 : 0)}K`;
  if (abs < 1_000_000_000) return `${sign}${trimFixed(abs / 1_000_000, abs < 10_000_000 ? 2 : 1)}M`;
  return `${sign}${trimFixed(abs / 1_000_000_000, 2)}B`;
}

export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  if (abs < 1_000) return `${sign}${Math.round(abs)}`;
  // Promote at the rounding boundary to avoid displaying 1000K or 1000M.
  if (abs < 999_500) return `${sign}${trimFixed(abs / 1_000, abs < 100_000 ? 1 : 0)}K`;
  if (abs < 999_950_000) return `${sign}${trimFixed(abs / 1_000_000, abs < 10_000_000 ? 2 : 1)}M`;
  return `${sign}${trimFixed(abs / 1_000_000_000, 2)}B`;
}

export function formatDurationCompact(ms: number | null | undefined, locale: AnalyticsLocale = 'en'): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  const zh = locale === 'zh';
  if (ms === 0) return zh ? '0秒' : '0s';
  if (ms < 1_000) return zh ? '<1秒' : '<1s';
  const totalSeconds = Math.round(ms / 1_000);
  if (totalSeconds < 60) return zh ? `${totalSeconds}秒` : `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (totalMinutes < 60) {
    if (seconds === 0) return zh ? `${totalMinutes}分` : `${totalMinutes}m`;
    return zh ? `${totalMinutes}分${seconds}秒` : `${totalMinutes}m ${seconds}s`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (totalHours < 48) {
    if (minutes === 0) return zh ? `${totalHours}小时` : `${totalHours}h`;
    return zh ? `${totalHours}时${minutes}分` : `${totalHours}h ${minutes}m`;
  }
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  if (hours === 0) return zh ? `${days}天` : `${days}d`;
  return zh ? `${days}天${hours}时` : `${days}d ${hours}h`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${trimFixed(kb, kb < 10 ? 1 : 0)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${trimFixed(mb, mb < 100 ? 1 : 0)} MB`;
  const gb = mb / 1024;
  return `${trimFixed(gb, 2)} GB`;
}

export function formatPercent(fraction: number | null | undefined, digits = 1): string {
  if (fraction === null || fraction === undefined || !Number.isFinite(fraction)) return '—';
  const pct = Math.max(0, Math.min(100, fraction * 100));
  return `${trimFixed(pct, digits)}%`;
}

export interface FormattedDelta {
  text: string;
  tone: 'up' | 'down' | 'flat';
}

export function formatSignedDelta(
  value: number | null | undefined,
  kind: 'count' | 'tokens' | 'duration' | 'pts',
  locale: AnalyticsLocale = 'en',
): FormattedDelta | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  if (kind === 'pts') {
    const pts = value * 100;
    if (Math.abs(pts) < 0.05) return { text: '0pp', tone: 'flat' };
    const sign = pts > 0 ? '+' : '-';
    return {
      text: `${sign}${trimFixed(Math.abs(pts), 1)}pp`,
      tone: pts > 0 ? 'up' : 'down',
    };
  }
  if (value === 0) return { text: '0', tone: 'flat' };
  const sign = value > 0 ? '+' : '-';
  const abs = Math.abs(value);
  const body = kind === 'tokens'
    ? formatTokenCount(abs)
    : kind === 'duration'
      ? formatDurationCompact(abs, locale)
      : formatCompactNumber(abs);
  return {
    text: `${sign}${body}`,
    tone: value > 0 ? 'up' : 'down',
  };
}

export function formatCostUsd(value: number | null): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (value > 0 && value < 0.0001) return '<$0.0001';
  return '$' + value.toFixed(value > 0 && value < 0.01 ? 4 : 2);
}

// Use the same calendar as the host, including for a remote browser.
export function analyticsClock(timeZone?: string) {
  const formatter = new Intl.DateTimeFormat('en-US', {
    ...(timeZone && { timeZone }), year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  return (ms: number) => {
    const { year, month, day, hour, minute } = Object.fromEntries(
      formatter.formatToParts(ms).map(part => [part.type, part.value]));
    return { date: `${year}-${month}-${day}`, short: `${month}/${day}`, time: `${hour}:${minute}` };
  };
}

export function formatBucketLabel(
  point: Pick<AnalyticsSeriesPoint, 'start' | 'end'>,
  bucket: 'hour' | 'day' | 'week',
  locale: AnalyticsLocale,
  detailed = false,
  clock = analyticsClock(),
): string {
  const start = clock(point.start);
  if (bucket === 'hour') return detailed
    ? `${start.short} ${start.time}–${clock(point.end).time}` : start.time;
  if (!detailed) return start.short;
  return formatWindowBounds(point.start, point.end, bucket, locale, clock);
}

export function formatWindowBounds(
  startMs: number,
  endMs: number,
  bucket: 'hour' | 'day' | 'week',
  locale: AnalyticsLocale,
  clock = analyticsClock(),
): string {
  const start = clock(startMs);
  const end = clock(Math.max(startMs, endMs - (bucket === 'hour' ? 0 : 1)));
  if (bucket === 'hour') return `${start.short} ${start.time} – ${end.short} ${end.time}`;
  const date = (iso: string) => locale === 'zh'
    ? iso.replace(/^(\d+)-0?(\d+)-0?(\d+)$/, '$1年$2月$3日') : iso;
  return start.date === end.date ? date(start.date) : `${date(start.date)} – ${date(end.date)}`;
}

export function formatCategoryName(key: string, locale: AnalyticsLocale): string {
  const builtin = BUILTINS[key as BuiltinId];
  if (builtin) return builtin[locale].name;
  return key;
}
