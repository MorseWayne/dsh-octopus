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
  const agent = query.agent?.trim();
  const project = query.project?.trim();
  if (agent) url.searchParams.set('agent', agent);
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
  if (abs < 1_000_000) return `${sign}${trimFixed(abs / 1_000, abs < 100_000 ? 1 : 0)}K`;
  if (abs < 1_000_000_000) return `${sign}${trimFixed(abs / 1_000_000, abs < 10_000_000 ? 2 : 1)}M`;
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

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

export function formatBucketLabel(
  point: Pick<AnalyticsSeriesPoint, 'start' | 'end'>,
  bucket: 'hour' | 'day' | 'week',
  locale: AnalyticsLocale,
  detailed = false,
): string {
  const start = new Date(point.start);
  const end = new Date(Math.max(point.start, point.end - 1));
  const mm = pad2(start.getMonth() + 1);
  const dd = pad2(start.getDate());
  const hh = pad2(start.getHours());
  if (bucket === 'hour') {
    if (!detailed) return `${hh}:00`;
    const endDate = new Date(point.end);
    const endHh = pad2(endDate.getHours());
    return locale === 'zh'
      ? `${start.getMonth() + 1}月${start.getDate()}日 ${hh}:00–${endHh}:00`
      : `${mm}/${dd} ${hh}:00–${endHh}:00`;
  }
  if (bucket === 'week') {
    const endMm = pad2(end.getMonth() + 1);
    const endDd = pad2(end.getDate());
    if (!detailed) return `${mm}/${dd}`;
    return locale === 'zh'
      ? `${start.getMonth() + 1}月${start.getDate()}日 – ${end.getMonth() + 1}月${end.getDate()}日`
      : `${mm}/${dd} – ${endMm}/${endDd}`;
  }
  if (!detailed) return `${mm}/${dd}`;
  return locale === 'zh'
    ? `${start.getFullYear()}年${start.getMonth() + 1}月${start.getDate()}日`
    : `${start.getFullYear()}-${mm}-${dd}`;
}

export function formatWindowBounds(
  startMs: number,
  endMs: number,
  bucket: 'hour' | 'day' | 'week',
  locale: AnalyticsLocale,
): string {
  const start = new Date(startMs);
  const end = new Date(Math.max(startMs, endMs - (bucket === 'hour' ? 0 : 1)));
  if (bucket === 'hour') {
    const fmt = (d: Date) => `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
    return `${fmt(start)} – ${fmt(end)}`;
  }
  const sameYear = start.getFullYear() === end.getFullYear();
  if (locale === 'zh') {
    const left = sameYear
      ? `${start.getMonth() + 1}月${start.getDate()}日`
      : `${start.getFullYear()}年${start.getMonth() + 1}月${start.getDate()}日`;
    const right = `${end.getMonth() + 1}月${end.getDate()}日`;
    return left === right ? left : `${left} – ${right}`;
  }
  const fmt = (d: Date, withYear: boolean) =>
    withYear ? `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}` : `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())}`;
  const left = fmt(start, !sameYear);
  const right = fmt(end, !sameYear);
  return left === right ? left : `${left} – ${right}`;
}

export function formatCategoryName(key: string, locale: AnalyticsLocale): string {
  const builtin = BUILTINS[key as BuiltinId];
  if (builtin) return builtin[locale].name;
  return key;
}
