import assert from 'node:assert/strict';
import { closeSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import {
  ANALYTICS_RANGES, LOCAL_AGENT_ANALYTICS_PATH, analyticsRecordFromRun, buildAnalyticsSnapshot,
  computeMedian, computeParallelTimeStats, type AnalyticsQuery, type AnalyticsRunRecord,
} from '../src/core/analytics.ts';
import type { LocalAgentRunSnapshot, LocalAgentWorktreeInfo } from '../src/core/local-agent-runs.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { MAX_ANALYTICS_RUNS, OctopusAnalyticsStore } from '../src/adapter/dsh/analytics-store.ts';
import { LocalAgentRunStore } from '../src/adapter/dsh/local-agent-run-store.ts';
import type { LocalAgentFetchRoute } from '../src/adapter/dsh/local-agent-fetch.ts';
import { installLocalAgentRunRoutes, localAgentAnalyticsRoute } from '../src/adapter/dsh/local-agent-run-routes.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';

const now = new Date(2026, 2, 10, 12).getTime();
const hour = 3600000;
const day = (offset: number) => new Date(2026, 2, 10 + offset).getTime();
const input = { background: true, agent: 'codex', category: 'backend', readOnly: false, description: 'private title' } as const;
const tree: LocalAgentWorktreeInfo = {
  status: 'active', repoRoot: '/projects/app', branch: 'work', baseBranch: 'main', baseCommit: 'base', path: '/tree',
};
function run(runId: string, startedAt = now - 1000, durationMs = 100): LocalAgentRunSnapshot {
  return { ...input, runId, startedAt, updatedAt: startedAt + durationMs, finishedAt: startedAt + durationMs,
    phase: 'completed', events: [], canCancel: false };
}
function record(...args: Parameters<typeof run>) {
  return analyticsRecordFromRun(run(...args));
}
function dashboard(query: AnalyticsQuery, records: AnalyticsRunRecord[] = []) {
  return buildAnalyticsSnapshot({ now, query, records });
}
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-analytics-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, 'octopus-analytics.json') };
}

test('interval union ignores invalid intervals, merges nested and overlapping spans and excludes idle time', () => {
  const stats = (...pairs: number[][]) => computeParallelTimeStats(pairs.map(([start, end]) => ({ start, end })));
  const zero = { totalDurationMs: 0, wallClockMs: 0, parallelSavedMs: 0 };
  assert.deepEqual(stats(), zero);
  assert.deepEqual(stats([5, 1], [0, 0], [NaN, 6], [1, Infinity]), zero);
  assert.deepEqual(stats([10, 12], [0, 3]), { totalDurationMs: 5, wallClockMs: 5, parallelSavedMs: 0 });
  assert.deepEqual(stats([4, 8], [0, 6], [1, 2]), { totalDurationMs: 11, wallClockMs: 8, parallelSavedMs: 3 });
  assert.equal(computeMedian([]), null);
  assert.equal(computeMedian([7, 2, 3]), 3);
  assert.equal(computeMedian([1, 4]), 2.5);
});

test('telemetry distinguishes unknown, explicit zero, legacy usage and exclusive cumulative buckets', () => {
  const base = run('a');
  assert.equal(record('a').tokens.reported, false);
  assert.equal(analyticsRecordFromRun({ ...base, usage: { total_tokens: 0 } }).tokens.reported, true);
  const legacy = analyticsRecordFromRun({ ...base, usage: { input_tokens: 20, cached_input_tokens: 8, output_tokens: 4 } });
  assert.deepEqual(legacy.tokens, { input: 12, cachedRead: 8, cachedWrite: 0, output: 4, reasoning: 0, total: 24, reported: true });
  assert.equal(analyticsRecordFromRun({ ...base, finishedAt: 1, durationMs: 50 }).durationMs, 0);
  const merged = analyticsRecordFromRun({
    ...base, turns: 3, worktree: { ...tree, status: 'merged' }, usage: { total_tokens: 1 },
    telemetry: { precision: 'reported', cumulative: { input: 5, cachedRead: 4, cachedWrite: 1, output: 8, reasoning: 2, total: 20 } },
  });
  const empty = analyticsRecordFromRun({ ...run('b', now - 950, 200), readOnly: true, phase: 'failed',
    worktree: { ...tree, status: 'discarded', reconcileState: 'empty' } });
  const { overview: o } = dashboard({ range: '7d' }, [merged, empty]);
  assert.equal(o.worktrees.cleaned_empty, 1);
  assert.equal(o.mergeRate, 0.5);
  assert.equal(o.successRate, 0.5);
  assert.equal(o.readOnlyRuns, 1);
  assert.equal(o.turns, 4);
  assert.equal(o.tokenReportedRuns, 1);
  assert.equal(o.tokens.total, 20);
  assert.equal(o.cacheHitRate, 0.4);
  assert.equal(o.medianDurationMs, 150);
  assert.equal(o.avgDurationMs, 150);
  assert.equal(o.parallelSavedMs, 50);
  assert.equal(o.wallClockMs, 250);
  assert.equal(merged.projectName, 'app');
});

test('rolling day and local calendar windows include zeros and compare the preceding window', () => {
  const rolling = dashboard({ range: '1d' }, [record('a', now - 24 * hour), record('b', now),
    record('prev', now - 48 * hour), record('old', now - 48 * hour - 1), record('future', now + 1)]);
  assert.equal(rolling.series.length, 24);
  assert.equal(rolling.series[0].runs, 1);
  assert.equal(rolling.series.at(-1).runs, 1);
  assert.equal(rolling.delta?.runs, 1);
  for (const range of ['7d', '30d', '90d'] as const) {
    const days = parseInt(range);
    const snapshot = dashboard({ range }, [record('first', day(1 - days), 50), record('last', now - 60, 60),
      record('prev', day(1 - days * 2), 70), record('old', day(1 - days * 2) - 1)]);
    assert.equal(snapshot.start, day(1 - days));
    assert.equal(snapshot.end, day(1));
    assert.equal(snapshot.series.length, days);
    assert.equal(snapshot.series[1].runs, 0);
    assert.equal(snapshot.overview.runs, 2);
    assert.equal(snapshot.delta?.totalDurationMs, 40);
    assert.equal(snapshot.delta?.runs, 1);
  }
});

test('today and inclusive custom dates follow host midnight with filtered comparisons and daily models', () => {
  const model = 'gpt-6.2-sol';
  const sample = (id: string, at: number) => ({ ...record(id, at), model, project: '/p' });
  const rows = [
    sample('before', day(-4) - 1), sample('previous', day(-4)),
    { ...sample('excluded', day(-3)), model: 'other' },
    sample('a', day(-2)), sample('b', day(0) - 1), sample('c', day(0)),
    { ...sample('d', day(-2)), model: 'other' },
    { ...sample('e', day(-2)), project: '/q' },
    { ...sample('f', day(-2)), agent: 'agy' },
  ];
  const today = dashboard({ range: 'today' }, rows);
  assert.equal(today.start, day(0));
  assert.equal(today.overview.runs, 1);
  const result = dashboard({ range: 'custom', from: '2026-03-08', to: '2026-03-09', model, project: '/p', agent: 'codex' }, rows);
  assert.equal(result.start, day(-2));
  assert.equal(result.end, day(0));
  assert.equal(result.delta?.runs, 1);
  assert.deepEqual(result.series.map(p => p.runs), [1, 1]);
  assert.deepEqual(result.daily.map(p => p.date), ['2026-03-09', '2026-03-08']);
  assert.deepEqual(result.filters.models.map(p => p.key), [model, 'other']);
  assert.deepEqual(result.models.map(p => p.key), [model]);
  const single = dashboard({ range: 'custom', from: '2026-03-08', to: '2026-03-08' }, rows);
  assert.equal(single.series.length, 1);
  assert.equal(single.overview.runs, 4);
  assert.equal(single.daily[0].models.length, 2);
  const history = dashboard({ range: 'custom', from: '2025-03-01', to: '2026-03-10' }, rows);
  assert.equal(history.bucket, 'week');
  assert.equal(history.daily.length, 6);
});

test('cost uses exclusive input/cache/output/reasoning buckets and exposes partial pricing coverage', () => {
  const tokens = { input: 1000000, cachedRead: 1000000, cachedWrite: 1000000, output: 800000,
    reasoning: 200000, total: 4000000, reported: true };
  const a = { ...record('a'), model: 'gpt-6.3-astra', tokens };
  const b = { ...record('b'), model: 'gemini-4-neon', tokens };
  const records = [a, b, { ...a, runId: 'unknown', model: 'other' }, { ...record('missing'), model: a.model },
    { ...a, runId: 'legacy', tokens: { ...record('legacy').tokens, reported: true, total: 42 } }];
  const result = dashboard({ range: 'today' }, records);
  for (const summary of [result.overview, result.daily[0], result.series[0]]) {
    assert.equal(summary.runs, 5);
    assert.equal(summary.pricedRuns, 2);
    assert.equal(summary.tokenReportedRuns, 4);
    assert.equal(summary.tokens.total, 12000042);
    assert.equal(summary.estimatedCostUsd, 79.55);
  }
  for (const models of [result.models, result.daily[0].models]) {
    assert.equal(models.find(row => row.key === a.model)?.estimatedCostUsd, 58.4);
    assert.equal(models.find(row => row.key === b.model)?.estimatedCostUsd, 21.15);
    assert.equal(models.find(row => row.key === 'other')?.estimatedCostUsd, null);
  }
  assert.equal(dashboard({ range: 'today', model: 'other' }, records).overview.estimatedCostUsd, null);
  const zero = { ...a, tokens: { ...record('zero').tokens, reported: true } };
  assert.equal(dashboard({ range: 'today' }, [zero]).overview.estimatedCostUsd, 0);
});

test('all history switches after 120 calendar days, empty data has no fabricated ratios', () => {
  const empty = dashboard({ range: 'all' });
  assert.equal(empty.delta, null);
  assert.equal(empty.overview.cacheHitRate, null);
  assert.equal(empty.overview.medianDurationMs, null);
  assert.equal(empty.overview.successRate, null);
  assert.equal(empty.overview.mergeRate, null);
  assert.equal(empty.overview.tokens.reported, false);
  assert.equal(empty.agyUsage, undefined);
  assert.deepEqual(empty.agents, []);
  assert.equal(dashboard({ range: 'all' }, [record('a', day(-119))]).series.length, 120);
  const weekly = dashboard({ range: 'all' }, [record('a', day(-120)), record('b')]);
  assert.equal(weekly.bucket, 'week');
  assert.equal(weekly.series.length, 18);
  assert.equal(weekly.series.reduce((n, row) => n + row.runs, 0), 2);
});

test('agent and project filters also apply to deltas but leave all in-range options available', () => {
  const selected = { ...record('a'), project: '/p', category: '  ', model: '' };
  const snapshot = dashboard({ range: '7d', agent: 'codex', project: '/p' }, [
    selected, { ...record('b'), agent: 'agy', project: '/p' }, record('c'),
    { ...record('prev', day(-7)), agent: 'agy', project: '/p' }, { ...record('old', day(-8)), agent: 'other' },
  ]);
  assert.equal(snapshot.overview.runs, 1);
  assert.equal(snapshot.delta?.runs, 1);
  assert.equal(snapshot.models[0].key, 'unknown');
  assert.equal(snapshot.categories[0].label, 'unknown');
  assert.deepEqual(snapshot.filters.agents.map(a => a.key), ['agy', 'codex']);
  assert.deepEqual(snapshot.filters.projects.map(p => p.key).sort(), ['/p', 'unknown']);
  assert.equal(dashboard({ range: '7d', project: 'unknown' }, [record('c')]).overview.runs, 1);
});

function usageWindow(requests: number) {
  const totals = { requests, rateLimited: 1, failed: 1, totalTokens: 12, inputTokens: 5, cachedReadTokens: 4,
    cachedWriteTokens: 1, outputTokens: 2, reasoningTokens: 1 };
  return { totals, accounts: [{ accountId: 'archive', historical: true, totals, families: {}, lastUsedAt: null }] };
}
const accountUsage = { today: usageWindow(2), last7Days: usageWindow(7), allTime: usageWindow(20), updatedAt: now, retentionDays: 30 };

test('AGY uses its own usage windows and preserves historical ownership', () => {
  for (const range of ANALYTICS_RANGES) {
    const result = buildAnalyticsSnapshot({ query: { range }, now, records: [], accountUsage });
    const usage = result.agyUsage!;
    assert.equal(usage.totals.requests, range === 'today' || range === '1d' ? 2 : range === '7d' ? 7 : 20);
    assert.equal(usage.accounts[0].cacheHitRate, 0.4);
    assert.equal(usage.accounts[0].historical, true);
    assert.equal(result.overview.tokens.total, 0);
  }
});

test('backfill reads hot and cold snapshots with manifest fallback and no activation', async t => {
  const { dir, path } = fixture(t);
  const storagePath = join(dir, 'local-agent-runs.json');
  const runs = new LocalAgentRunStore(storagePath);
  runs.commit(new Set(['cold', 'missing']), id => ({ snapshot: { ...run(id), usage: { total_tokens: 12 } } }), true);
  const manifest = JSON.parse(readFileSync(storagePath, 'utf8'));
  rmSync(join(storagePath + '.runs', manifest.runs[1].file));
  const tracker = new LocalAgentRunTracker({ storagePath });
  const hot = tracker.start(input);
  tracker.finish(hot, { phase: 'completed', response: 'private response' });
  const store = new OctopusAnalyticsStore(dir);
  store.backfillFromTracker(tracker);
  store.backfillFromTracker(tracker);
  await store.dispose();
  assert.equal(tracker.list().length, 1);
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(Object.keys(saved.runs).length, 3);
  assert.equal(saved.runs.cold.category, 'backend');
  assert.equal(saved.runs.missing.category, undefined);
  assert.equal(saved.runs.missing.tokens.total, 12);
  assert.equal(saved.runs[hot].phase, 'completed');
  assert.doesNotMatch(JSON.stringify(saved), /private title|private response/);
  await tracker.dispose();
});

test('live overrides, resumed telemetry, atomic saves and worktree updates survive tracker deletion', async t => {
  const { dir, path } = fixture(t);
  const tracker = new LocalAgentRunTracker();
  const store = new OctopusAnalyticsStore(dir);
  store.attachTracker(tracker);
  const id = tracker.start({ ...input, worktree: tree });
  tracker.finish(id, { phase: 'completed', usage: { total_tokens: 10 } });
  await store.flush();
  const original = openSync(path, 'r');
  t.after(() => closeSync(original));
  const first = statSync(path);
  if (process.platform !== 'win32') assert.equal(first.mode & 0o777, 0o600);
  assert.equal(tracker.prepareResume(id, 'more')?.turn, 2);
  assert.equal(store.getMergedRecords(tracker)[0].phase, 'running');
  tracker.finish(id, { phase: 'completed', usage: { total_tokens: 20 } });
  const writing = store.flush();
  tracker.updateWorktree(id, { ...tree, status: 'merged' });
  assert.ok(tracker.delete(id));
  await Promise.all([writing, store.dispose()]);
  assert.equal(JSON.parse(readFileSync(original, 'utf8')).runs[id].turns, 1);
  assert.deepEqual(readdirSync(dir), ['octopus-analytics.json']);
  const restored = new OctopusAnalyticsStore(dir).getMergedRecords(tracker);
  assert.equal(restored.length, 1);
  assert.equal(restored[0].turns, 2);
  assert.equal(restored[0].worktreeOutcome, 'merged');
  assert.equal(restored[0].tokens.total, 30);
  await tracker.dispose();
});

test('ledger rejects invalid rows, retains the newest 4000, and never replaces oversized or unknown files', async t => {
  const { dir, path } = fixture(t);
  const tracker = new LocalAgentRunTracker();
  const runs: Record<string, unknown> = Object.fromEntries(Array.from({ length: MAX_ANALYTICS_RUNS + 1 }, (_, i) => [String(i), record(String(i), i)]));
  runs.invalid = { ...record('invalid'), tokens: null };
  runs.mismatch = record('other');
  writeFileSync(path, JSON.stringify({ version: 1, updatedAt: now, runs }));
  const store = new OctopusAnalyticsStore(dir);
  const records = store.getMergedRecords(tracker);
  assert.equal(records.length, MAX_ANALYTICS_RUNS);
  assert.ok(!records.some(r => ['0', 'other', 'invalid'].includes(r.runId)));
  assert.ok(records.some(r => r.runId === '1'));
  await store.dispose();
  t.mock.method(console, 'warn', () => {});
  for (const size of [128, 8 * 1024 * 1024 + 1]) {
    writeFileSync(path, JSON.stringify({ version: 2, updatedAt: now, runs: {} }).padEnd(128));
    truncateSync(path, size);
    const unreadable = new OctopusAnalyticsStore(dir);
    assert.deepEqual(unreadable.getMergedRecords(tracker), []);
    unreadable.backfillFromTracker(tracker);
    await unreadable.dispose();
    assert.equal(statSync(path).size, size);
  }
});

test('analytics GET validates origin, range and filters, returns no-store and hides internal failures', async () => {
  const route = localAgentAnalyticsRoute(async query => dashboard(query, [record('a')]));
  const url = 'http://fixture/' + LOCAL_AGENT_ANALYTICS_PATH;
  const get = (params: string, headers: Record<string, string> = { origin: 'http://fixture' }) =>
    route.fetch(new Request(url + params, { headers }));
  assert.equal(route.auth, 'required');
  assert.equal(route.path, '/api/octopus/analytics');
  const response = await get('?range=30d&agent=codex&project=unknown');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const json = await response.json();
  assert.equal(json.series.length, 30);
  assert.equal(json.overview.runs, 1);
  assert.equal(json.agent, 'codex');
  assert.equal(json.project, 'unknown');
  assert.equal((await (await get('', { 'sec-fetch-site': 'same-origin' })).json()).range, '7d');
  const custom = await get('?range=custom&from=2026-03-10&to=2026-03-10&model=unknown');
  assert.equal(custom.status, 200);
  assert.equal((await custom.json()).daily[0].runs, 1);
  for (const params of ['?model=%20', '?model=a&model=b', '?model=x%00', '?range=custom&from=2026-03-10',
    '?range=7d&to=2026-03-10', '?range=custom&from=2026-02-29&to=2026-03-10',
    '?range=custom&from=2026-03-10&to=2026-03-09', '?range=custom&from=1900-01-01&to=9999-12-31', '?range=2d', '?range=all&range=1d', '?agent=%20', '?project=x%00', '?extra=x']) {
    const invalid = await get(params);
    assert.equal(invalid.status, 400);
    assert.equal(invalid.headers.get('cache-control'), 'no-store');
  }
  assert.equal((await get('', {})).status, 200);
  assert.equal((await get('', { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await get('', { origin: 'http://other', 'sec-fetch-site': 'same-origin' })).status, 403);
  const failed = await localAgentAnalyticsRoute(async () => { throw new Error('private'); })
    .fetch(new Request(url, { headers: { origin: 'http://fixture' } }));
  assert.equal(failed.status, 500);
  assert.doesNotMatch(await failed.text(), /private/);
});

test('tools action caches worktree health, tolerates unavailable sources and flushes on shutdown', async t => {
  const { dir, path } = fixture(t);
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const tools = new LocalAgentTools(ctx, { config: createDefaultRoutingConfig, root: () => true }, {
    stateDir: dir, analytics: { store: new OctopusAnalyticsStore(dir), accountUsage: () => accountUsage },
  });
  const inspect = t.mock.method(tools, 'inspectWorktrees', async () => ({
    totalCount: 4, totalBytes: 123, pendingCount: 2, orphanCount: 1, safeCleanBytes: 30,
  }));
  const id = tools.tracker.start(input);
  tools.tracker.finish(id, { phase: 'completed' });
  tools.tracker.flushToDisk();
  const actions = tools.routeActions();
  const routes = new Map<string, LocalAgentFetchRoute>();
  ctx.provide('connection', { fetch: { register(route: LocalAgentFetchRoute) {
    routes.set(route.path, route);
    return () => routes.delete(route.path);
  } } });
  const plugin = ctx.use({ apply(scope: Context) { installLocalAgentRunRoutes(scope, tools.tracker, actions); } });
  await plugin;
  const route = routes.get('/' + LOCAL_AGENT_ANALYTICS_PATH)!;
  const response = await route.fetch(new Request('http://fixture' + route.path + '?range=7d', { headers: { origin: 'http://fixture' } }));
  const result = await response.json();
  assert.equal(result.workspace?.worktreeBytes, 123);
  assert.equal(result.workspace?.sessionCount, 1);
  assert.ok(result.workspace!.sessionBytes > 0);
  assert.equal(result.agyUsage?.totals.requests, 7);
  await actions.analytics!({ range: '1d' });
  assert.equal(inspect.mock.callCount(), 1);
  inspect.mock.mockImplementation(async () => { throw new Error('no git'); });
  const fallback = await tools.routeActions().analytics!({ range: 'all' });
  assert.equal(fallback.workspace?.worktreesAvailable, false);
  assert.equal(fallback.overview.runs, 1);
  await plugin.dispose();
  assert.equal(routes.size, 0);
  await tools.dispose();
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).runs[id].phase, 'completed');
});

test('a stalled git scan cannot block analytics when AGY is inactive', async t => {
  const { dir } = fixture(t);
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const tools = new LocalAgentTools(ctx, { config: createDefaultRoutingConfig, root: () => true }, {
    analytics: { store: new OctopusAnalyticsStore(dir) },
  });
  t.mock.method(tools, 'inspectWorktrees', () => new Promise(() => {}));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = tools.routeActions().analytics!({ range: '1d' });
  t.mock.timers.tick(1000);
  const snapshot = await pending;
  assert.equal(snapshot.workspace?.worktreesAvailable, false);
  assert.equal(snapshot.agyUsage, undefined);
  assert.equal(snapshot.overview.runs, 0);
  await tools.dispose();
});
