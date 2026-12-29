import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import {
  buildAnalyticsSnapshot,
  type AnalyticsRange,
  type AnalyticsRunRecord,
  type AnalyticsWorkspaceHealth,
} from '../src/core/analytics.ts';
import type { AccountUsageSnapshot } from '../src/core/agy-types.ts';
import {
  analyticsClock,
  formatCostUsd,
  formatBucketLabel,
  formatBytes,
  formatCategoryName,
  formatCompactNumber,
  formatDurationCompact,
  formatPercent,
  formatSignedDelta,
  formatTokenCount,
  formatWindowBounds,
} from '../src/ui/features/analytics/analytics-client.ts';
import { ANALYTICS_CSS, ANALYTICS_STYLE_ID } from '../src/ui/features/analytics/analytics-styles.ts';
import { en, zh, type Translate } from '../src/ui/settings-copy.ts';
import { loadStatefulUiBundle, type RecordedControl } from './fixtures/stateful-ui.ts';

const entry = `
  export { AnalyticsDashboard } from './src/ui/features/analytics/AnalyticsDashboard.tsx';
`;

function makeTranslator(locale: 'en' | 'zh'): Translate {
  const dict = locale === 'zh' ? zh : en;
  return (key, params) => {
    const raw = dict[key];
    assert.equal(typeof raw, 'string', `Missing locale key: ${key}`);
    return raw.replace(/\{(\w+)\}/g, (match, name) => String(params?.[name] ?? match));
  };
}

function controlByAttr(controls: RecordedControl[], attr: string, value: string): RecordedControl {
  const found = controls.find(c => c.props[attr] === value);
  assert.ok(found, `Missing control with ${attr}="${value}"`);
  return found;
}

function sampleRecords(now: number): AnalyticsRunRecord[] {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  return [
    {
      runId: 'r1',
      startedAt: now - 2 * HOUR,
      finishedAt: now - 2 * HOUR + 90_000,
      updatedAt: now - 2 * HOUR + 90_000,
      durationMs: 90_000,
      turns: 3,
      phase: 'completed',
      agent: 'codex',
      agentLabel: 'Codex',
      model: 'gpt-5.4',
      category: 'frontend-engineering',
      project: '/repo/dsh-octopus',
      projectName: 'dsh-octopus',
      readOnly: false,
      worktreeOutcome: 'merged',
      tokens: { input: 12_000, cachedRead: 36_000, cachedWrite: 2_000, output: 5_000, reasoning: 1_500, total: 56_500, reported: true },
    },
    {
      runId: 'r2',
      startedAt: now - 2 * HOUR + 30_000,
      finishedAt: now - 2 * HOUR + 120_000,
      updatedAt: now - 2 * HOUR + 120_000,
      durationMs: 90_000,
      turns: 2,
      phase: 'completed',
      agent: 'agy',
      agentLabel: 'AGY',
      model: 'gemini-3-pro',
      category: 'scout',
      project: '/repo/orca-core',
      projectName: 'orca-core',
      readOnly: true,
      worktreeOutcome: 'none',
      tokens: { input: 8_000, cachedRead: 22_000, cachedWrite: 1_000, output: 3_000, reasoning: 0, total: 34_000, reported: true },
    },
    {
      runId: 'r3',
      startedAt: now - 1 * DAY,
      finishedAt: now - 1 * DAY + 45_000,
      updatedAt: now - 1 * DAY + 45_000,
      durationMs: 45_000,
      turns: 1,
      phase: 'failed',
      agent: 'codex',
      agentLabel: 'Codex',
      model: 'gpt-5.4',
      category: 'backend-data',
      project: '/repo/dsh-octopus',
      projectName: 'dsh-octopus',
      readOnly: false,
      worktreeOutcome: 'active',
      tokens: { input: 0, cachedRead: 0, cachedWrite: 0, output: 0, reasoning: 0, total: 0, reported: false },
    },
    {
      runId: 'r4-old',
      startedAt: now - 12 * DAY,
      finishedAt: now - 12 * DAY + 60_000,
      updatedAt: now - 12 * DAY + 60_000,
      durationMs: 60_000,
      turns: 2,
      phase: 'completed',
      agent: 'codex',
      agentLabel: 'Codex',
      model: 'gpt-5.4',
      category: 'code-review',
      project: '/repo/dsh-octopus',
      projectName: 'dsh-octopus',
      readOnly: true,
      worktreeOutcome: 'none',
      tokens: { input: 5_000, cachedRead: 15_000, cachedWrite: 0, output: 2_000, reasoning: 0, total: 22_000, reported: true },
    },
  ];
}

function sampleAgyUsage(now: number): AccountUsageSnapshot {
  const totals = {
    requests: 25,
    rateLimited: 2,
    failed: 1,
    inputTokens: 80_000,
    cachedReadTokens: 240_000,
    cachedWriteTokens: 10_000,
    outputTokens: 45_000,
    reasoningTokens: 0,
    totalTokens: 375_000,
  };
  const accounts = [
    { accountId: 'acc-1', accountLabel: 'Primary AGY', totals, families: {}, lastUsedAt: now - 300_000 },
  ];
  return {
    retentionDays: 90,
    updatedAt: now,
    today: { totals, accounts },
    last7Days: { totals, accounts },
    allTime: { totals, accounts },
  };
}

const sampleWorkspace: AnalyticsWorkspaceHealth = {
  worktreesAvailable: true,
  worktreeCount: 4,
  worktreeBytes: 24_000_000,
  pendingCount: 1,
  orphanCount: 0,
  safeCleanBytes: 8_000_000,
  sessionCount: 12,
  sessionBytes: 3_200_000,
};

test('analytics formatters produce compact, tabular, null-safe outputs', () => {
  assert.equal(formatCostUsd(null), '—');
  assert.equal(formatCostUsd(0), '$0.00');
  assert.equal(formatCostUsd(0.000002), '<$0.0001');
  assert.equal(formatCostUsd(0.005), '$0.0050');
  assert.equal(formatCostUsd(10.129), '$10.13');
  const clock = analyticsClock('Asia/Shanghai');
  assert.equal(clock(Date.parse('2026-12-31T16:00:00Z')).date, '2027-01-01');
  assert.equal(formatCompactNumber(0), '0');
  assert.equal(formatCompactNumber(1_250), '1.3K');
  assert.equal(formatCompactNumber(1_450_000), '1.45M');
  assert.equal(formatTokenCount(840), '840');
  assert.equal(formatTokenCount(1_000), '1K');
  assert.equal(formatTokenCount(519_302), '519K');
  assert.equal(formatTokenCount(999_500), '1M');
  assert.equal(formatTokenCount(23_653_343), '23.7M');
  assert.equal(formatTokenCount(999_950_000), '1B');
  assert.equal(formatTokenCount(1_230_000_000), '1.23B');
  assert.equal(formatTokenCount(12_400), '12.4K');
  assert.equal(formatTokenCount(3_850_000), '3.85M');
  assert.equal(formatDurationCompact(null, 'en'), '—');
  assert.equal(formatDurationCompact(400, 'en'), '<1s');
  assert.equal(formatDurationCompact(134_000, 'en'), '2m 14s');
  assert.equal(formatDurationCompact(134_000, 'zh'), '2分14秒');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2_500_000), '2.4 MB');
  assert.equal(formatPercent(null), '—');
  assert.equal(formatPercent(0.924), '92.4%');
  assert.deepEqual(formatSignedDelta(12, 'count', 'en'), { text: '+12', tone: 'up' });
  assert.deepEqual(formatSignedDelta(-0.042, 'pts', 'en'), { text: '-4.2pp', tone: 'down' });
  assert.equal(formatCategoryName('frontend-engineering', 'zh'), '前端工程');
  assert.equal(formatCategoryName('frontend-engineering', 'en'), 'Frontend engineering');
  assert.equal(formatCategoryName('custom-ops', 'en'), 'custom-ops');
  const start = new Date('2026-12-20T00:00:00Z').getTime();
  const end = new Date('2026-12-21T00:00:00Z').getTime();
  assert.ok(formatBucketLabel({ start, end }, 'day', 'en').length > 0);
  assert.ok(formatWindowBounds(start, end, 'day', 'zh').length > 0);
});

test('ANALYTICS_CSS inherits --oct-* tokens without hardcoded light/dark surfaces', () => {
  assert.equal(ANALYTICS_STYLE_ID, 'oct-analytics-styles');
  assert.doesNotMatch(ANALYTICS_CSS, /(?:^|[\s,}])\:root\b/);
  assert.doesNotMatch(ANALYTICS_CSS, /background\s*:\s*#(?:fff|ffffff|000|000000)\b/i);
  assert.match(ANALYTICS_CSS, /\.oct-ds-root\.oct-an\b/);
  assert.match(ANALYTICS_CSS, /font-variant-numeric:\s*tabular-nums/);
  assert.match(ANALYTICS_CSS, /@media\s*\(max-width:\s*960px\)/);
  assert.match(ANALYTICS_CSS, /@media\s*\(max-width:\s*640px\)/);
});

test('AnalyticsDashboard renders KPIs, charts, filters, cancellations, empty states, and errors', async t => {
  const now = new Date('2026-12-21T16:00:00Z').getTime();
  const records = sampleRecords(now);
  const agyUsage = sampleAgyUsage(now);
  const requests: Array<{ url: string; aborted: boolean }> = [];
  let failNext = false;
  let holdFirst30d: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
  let includeAgy = true;

  const h = await loadStatefulUiBundle(entry, {
    window: { location: { origin: 'https://settings.test', href: 'https://settings.test/' } },
    document: { baseURI: 'https://settings.test/' },
    fetch: async (rawUrl: string, init?: RequestInit) => {
      const url = new URL(rawUrl, 'https://settings.test/');
      const entryLog = { url: url.pathname + url.search, aborted: false };
      requests.push(entryLog);
      init?.signal?.addEventListener('abort', () => { entryLog.aborted = true; });
      if (failNext) {
        failNext = false;
        return Response.json({ error: 'analytics_unavailable' }, { status: 500 });
      }
      const range = (url.searchParams.get('range') || '7d') as AnalyticsRange;
      const agent = url.searchParams.get('agent') || undefined;
      const project = url.searchParams.get('project') || undefined;
      const snapshot = buildAnalyticsSnapshot({
        query: { range, ...(agent ? { agent } : {}), ...(project ? { project } : {}) },
        records,
        now,
        ...(includeAgy ? { accountUsage: agyUsage } : {}),
        workspace: sampleWorkspace,
      });
      if (range === '30d' && !holdFirst30d) {
        holdFirst30d = Promise.withResolvers<Response>();
        const res = await holdFirst30d.promise;
        return res;
      }
      return Response.json(snapshot);
    },
  });
  t.after(h.resetHooks);

  const openedTabs: string[] = [];
  const translate = makeTranslator('zh');
  const render = () => h.render(h.exports.AnalyticsDashboard, {
    t: translate,
    onOpenTab: (tab: string) => openedTabs.push(tab),
  });

  // Initial mount renders loading skeleton and fetches default 7d range
  const initial = render();
  assert.match(initial.html, /aria-busy="true"/);
  await setImmediate();
  await setImmediate();

  const loaded = render();
  assert.equal(requests[0]?.url, '/api/octopus/analytics?range=7d');
  assert.match(loaded.html, /数据看板/);
  assert.match(loaded.html, /并行节省/);
  assert.match(loaded.html, /429 × 2/);
  assert.match(loaded.html, /前端工程/);
  assert.match(loaded.html, /2\/3 次任务上报了 Token/);

  // Rapid range switch: start 30d (held) then switch to 1d -> 30d must abort and stale response ignored
  controlByAttr(loaded.controls, 'data-range', '30d').props.onClick();
  const mid = render();
  assert.equal(requests.at(-1)?.url, '/api/octopus/analytics?range=30d');
  controlByAttr(mid.controls, 'data-range', '1d').props.onClick();
  render();
  assert.equal(requests.find(r => r.url.includes('range=30d'))?.aborted, true);
  holdFirst30d?.resolve(Response.json(buildAnalyticsSnapshot({ query: { range: '30d' }, records, now })));
  await setImmediate();
  await setImmediate();
  const after1d = render();
  assert.match(after1d.html, /按小时聚合/);

  // Switch back to 7d and test trend metric toggle + model toggle + agent filter click
  controlByAttr(after1d.controls, 'data-range', '7d').props.onClick();
  render();
  await setImmediate();
  await setImmediate();
  let view = render();

  controlByAttr(view.controls, 'data-trend-metric', 'tokens').props.onClick();
  view = render();
  assert.equal(controlByAttr(view.controls, 'data-trend-metric', 'tokens').props['aria-selected'], true);

  controlByAttr(view.controls, 'data-trend-metric', 'duration').props.onClick();
  view = render();
  assert.equal(controlByAttr(view.controls, 'data-trend-metric', 'duration').props['aria-selected'], true);

  controlByAttr(view.controls, 'data-breakdown-mode', 'model').props.onClick();
  view = render();
  assert.match(view.html, /gpt-5\.4/);

  controlByAttr(view.controls, 'data-breakdown-mode', 'agent').props.onClick();
  view = render();
  controlByAttr(view.controls, 'data-agent-row', 'codex').props.onClick();
  render();
  await setImmediate();
  await setImmediate();
  view = render();
  assert.equal(requests.at(-1)?.url, '/api/octopus/analytics?range=7d&agent=codex');
  assert.match(view.html, /data-filter-chip="agent"/);

  // Clear filter chip
  controlByAttr(view.controls, 'data-filter-chip', 'agent').props.onClick();
  render();
  await setImmediate();
  await setImmediate();
  view = render();
  assert.doesNotMatch(view.html, /data-filter-chip="agent"/);

  // Workspace action buttons navigate to worktrees and sessions tabs
  const wtBtn = view.controls.find(c => c.tag === 'button' && c.text.includes(zh.wtWorktrees));
  const sessBtn = view.controls.find(c => c.tag === 'button' && c.text.includes(zh.sessionTab));
  assert.ok(wtBtn && sessBtn);
  wtBtn.props.onClick();
  sessBtn.props.onClick();
  assert.deepEqual(openedTabs, ['worktrees', 'sessions']);

  // Inactive AGY state renders informative non-alarming card
  includeAgy = false;
  const refreshBtn = view.controls.find(c => c.props['aria-label'] === zh.anRefresh);
  assert.ok(refreshBtn);
  refreshBtn.props.onClick();
  render();
  await setImmediate();
  await setImmediate();
  view = render();
  assert.match(view.html, new RegExp(zh.anAgyInactiveDesc));

  // Error banner with Retry recovers cleanly
  failNext = true;
  const retryTrigger = view.controls.find(c => c.props['aria-label'] === zh.anRefresh);
  assert.ok(retryTrigger);
  retryTrigger.props.onClick();
  render();
  await setImmediate();
  await setImmediate();
  view = render();
  assert.match(view.html, /analytics_unavailable/);
  const retryBtn = view.controls.find(c => c.tag === 'button' && c.text === zh.anRetry);
  assert.ok(retryBtn);
  retryBtn.props.onClick();
  render();
  await setImmediate();
  await setImmediate();
  view = render();
  assert.doesNotMatch(view.html, /analytics_unavailable/);
});

test('AnalyticsDashboard shows distinct empty state when zero runs exist', async t => {
  const now = new Date('2026-12-21T16:00:00Z').getTime();
  const h = await loadStatefulUiBundle(entry, {
    window: { location: { origin: 'https://settings.test', href: 'https://settings.test/' } },
    document: { baseURI: 'https://settings.test/' },
    fetch: async (rawUrl: string) => {
      const url = new URL(rawUrl, 'https://settings.test/');
      const range = (url.searchParams.get('range') || '7d') as AnalyticsRange;
      return Response.json(buildAnalyticsSnapshot({ query: { range }, records: [], now }));
    },
  });
  t.after(h.resetHooks);
  const translate = makeTranslator('en');
  const render = () => h.render(h.exports.AnalyticsDashboard, { t: translate });
  render();
  await setImmediate();
  await setImmediate();
  const empty7d = render();
  assert.match(empty7d.html, /data-analytics-empty="true"/);
  assert.match(empty7d.html, new RegExp(en.anEmptyFilteredTitle));
  const viewAllBtn = empty7d.controls.find(c => c.tag === 'button' && c.text === en.anViewAllTime);
  assert.ok(viewAllBtn);
  viewAllBtn.props.onClick();
  render();
  await setImmediate();
  await setImmediate();
  const emptyAll = render();
  assert.match(emptyAll.html, new RegExp(en.anEmptyFreshTitle));
});
