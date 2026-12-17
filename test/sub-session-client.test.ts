import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { groupTranscriptEntries } from '../src/core/transcript-folding.ts';
import type { LocalAgentDetailPatch, LocalAgentRunTelemetry } from '../src/core/local-agent-runs.ts';
import { createStatusView, fetchLocalAgentStatuses } from '../src/ui/local-agent-status.ts';
import { applyLocalAgentDetailPatch } from '../src/ui/features/runs/detail-patch.ts';
import { formatSessionTelemetry, reportedTotal, stepSummary } from '../src/ui/features/runs/session-format.ts';
import { makeRun } from './fixtures/opencode-ui.ts';

const telemetry: LocalAgentRunTelemetry = {
  cumulative: { total: 126000, cachedRead: 100000 }, precision: 'reported',
  latest: { turn: 3, precision: 'reported', contextTokens: 420, contextWindow: 1000,
    contextPrecision: 'estimated', input: 10, cachedRead: 88, cachedWrite: 2, output: 6, reasoning: 3 },
};

const cursor = { seq: 7, run: makeRun({
  transcript: [
    { kind: 'user', id: 'old', at: 1, text: 'old' },
    { kind: 'user', id: 'u', at: 2, text: 'prompt' },
    { kind: 'message', id: 'm', startedAt: 3, updatedAt: 4, text: '🐙', streaming: true },
  ],
  events: [1, 2, 3].map(seq => ({ seq, kind: 'phase' as const, summary: String(seq), at: seq })),
}) };

test('v2 drops prefixes before upserts and applies UTF-16 suffixes to the new baseline', () => {
  const patch: LocalAgentDetailPatch = {
    seq: 8, base: { telemetry, phase: 'running', finishedAt: 5 }, unset: ['finishedAt'],
    transcriptDrop: 1, eventsDrop: 1,
    transcriptUpserts: [
      { kind: 'message', id: 'm', startedAt: 3, updatedAt: 5, text: '🐙a', streaming: true },
      { kind: 'thinking', id: 't', startedAt: 5, updatedAt: 5, text: '' },
    ],
    eventsUpserts: [3, 4].map(seq => ({ seq, at: 10, kind: 'message', summary: 'changed' })),
    textDeltas: [
      { id: 'm', offset: 3, text: 'b', updatedAt: 6 },
      { id: 't', offset: 0, text: 'plan', updatedAt: 7 },
    ],
  };
  const next = applyLocalAgentDetailPatch(cursor, patch)!;
  assert.equal(next.seq, 8);
  assert.equal('finishedAt' in next.run, false);
  assert.equal(next.run.telemetry, telemetry);
  assert.deepEqual(next.run.transcript?.map(i => 'text' in i && i.text), ['prompt', '🐙ab', 'plan']);
  assert.deepEqual(next.run.events.map(i => i.seq), [2, 3, 4]);
  assert.equal(next.run.events[1]?.summary, 'changed');
  assert.equal(next.run.transcript?.[0], cursor.run.transcript?.[1]);
  assert.equal(next.run.events[0], cursor.run.events[1]);
  assert.equal(cursor.run.events[2]?.summary, '3');
  assert.equal(cursor.run.finishedAt, 2000);
});

test('telemetry-only patches preserve array identity and bad cursors require a fresh snapshot atomically', () => {
  const next = applyLocalAgentDetailPatch(cursor, { seq: 8, base: { telemetry } })!;
  assert.equal(next.run.transcript, cursor.run.transcript);
  assert.equal(next.run.events, cursor.run.events);
  const delta = { id: 'm', offset: 2, text: 'ok', updatedAt: 5 };
  const before = structuredClone(cursor);
  for (const invalid of [{ seq: 7 }, { seq: 9 }, { eventsDrop: -1 }, { transcriptDrop: 4 },
    { base: { runId: 'other' } }, { textDeltas: [{ ...delta, offset: 1 }] },
    { textDeltas: [delta, delta] }, { textDeltas: [{ ...delta, id: 'missing' }] }]) {
    assert.equal(applyLocalAgentDetailPatch(cursor, { seq: 8, base: {}, ...invalid }), undefined);
  }
  assert.deepEqual(cursor, before);
});

test('latest cache includes writes, estimated occupancy is labelled and totals use disjoint buckets only once', () => {
  assert.deepEqual(formatSessionTelemetry(telemetry, true), { context: '估算 42%', percent: 42, cache: '88%', tokens: '126k tok' });
  assert.equal(reportedTotal(telemetry.latest), 109);
  assert.equal(reportedTotal({ total: 0, input: 10 }), 0);
  assert.equal(reportedTotal({}), undefined);
  const partial = { precision: 'partial', cumulative: { input: 2, cachedRead: 8, reasoning: 1 } } as const;
  assert.deepEqual(formatSessionTelemetry(partial, false), { context: '—', cache: '—', percent: undefined, tokens: '11 tok' });
  const latest = { turn: 1, precision: 'partial', contextTokens: 300, cachedRead: 0 } as const;
  const noWindow = formatSessionTelemetry({ ...partial, latest }, false);
  assert.equal(noWindow.context, '300 tok');
  assert.equal(noWindow.cache, '—');
  assert.equal(formatSessionTelemetry({ ...partial, latest: { ...latest, input: 7 } }, false).cache, '0%');
});

test('historical summary counts structured categories and suppresses incomplete duration', () => {
  const items = (['command', 'command', 'search', 'read', 'edit', 'tool'] as const).map((category, i) => ({
    kind: 'tool' as const, category, id: String(i), toolName: 'opaque', title: 'opaque', status: 'completed' as const,
    startedAt: 0, updatedAt: 1, durationMs: i ? 3000 : 3400,
  }));
  const group = groupTranscriptEntries(items, false)[0]!;
  assert.equal(group.kind, 'step-group');
  assert.equal(group.defaultCollapsed, true);
  assert.equal(stepSummary(group, true), '已完成 6 个步骤（2 次命令 · 1 次搜索 · 1 次读取 · 1 次编辑 · 1 次工具调用） · 18.4s');
  const { durationMs, ...noDuration } = group;
  assert.equal(stepSummary(noDuration, false), '6 steps completed (2 commands · 1 search · 1 read · 1 edit · 1 tool call)');
});

test('SWR shares a snapshot flight, publishes partial agents and stops after fresh inventory', async () => {
  let reads = 0;
  const environment = { baseURI: 'https://host.test/', pageOrigin: 'https://host.test',
    fetch: async (input: URL | RequestInfo) => {
      assert.equal(String(input), 'https://host.test/api/octopus/status?snapshot=1');
      const partial = ++reads === 1;
      return Response.json({ partial, refreshing: partial, fresh: !partial, checkedAt: 100, expiresAt: 200,
        agents: partial ? [{ id: 'codex' }] : [{ id: 'codex' }, { id: 'agy' }] });
    } };
  const store = createStatusView(options => fetchLocalAgentStatuses({ ...options, environment }));
  const off = store.subscribe(() => {});
  const first = store.load(false);
  assert.equal(store.load(false), first);
  await tick();
  assert.equal(store.snapshot().agents?.length, 1);
  assert.equal(store.snapshot().busy, true);
  await first;
  assert.equal(reads, 2);
  assert.equal(store.snapshot().agents?.length, 2);
  assert.equal(store.snapshot().fresh, true);
  assert.equal(store.snapshot().busy, false);
  off();
});

test('last unmount aborts discovery and clears the scheduled reread', async () => {
  let signal: AbortSignal | undefined;
  let calls = 0;
  const store = createStatusView(async options => {
    calls++;
    signal = options?.signal;
    return { ok: true, agents: [], refreshing: true };
  });
  const one = store.subscribe(() => {});
  const two = store.subscribe(() => {});
  const request = store.load(false);
  await tick();
  one();
  assert.equal(signal?.aborted, false);
  two();
  await request;
  assert.equal(signal?.aborted, true);
  assert.equal(calls, 1);
});

test('a permanently partial catalog stops polling without upgrading readiness', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reads = 0;
  const store = createStatusView(async () => {
    reads++;
    return { ok: true, agents: [], partial: true };
  });
  const off = store.subscribe(() => {});
  const request = store.load(false);
  for (let i = 0; i < 12; i++) {
    await tick();
    t.mock.timers.tick(30000);
  }
  await request;
  assert.equal(reads, 8);
  assert.equal(store.snapshot().busy, false);
  assert.equal(store.snapshot().fresh, false);
  off();
});

test('session renders before discovery, consumes compact telemetry and resyncs once on a gap', async t => {
  const { loadStatefulUiBundle } = await import('./fixtures/stateful-ui.ts');
  const { makeT } = await import('./native-ui-helpers.ts');
  const location = new URL('https://fixture.test/');
  const run = makeRun({ agent: 'codex', model: 'saved-model', effort: 'high', selectionMode: 'scenario-primary',
    transcript: [{ kind: 'message', id: 'tail', startedAt: 1, updatedAt: 2, text: '🐙', streaming: true }] });
  delete run.worktree;
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let reads = 0;
  let cancelled = 0;
  const urls: string[] = [];
  const emit = (event: string, data: unknown) => {
    controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  };
  const pending = Promise.withResolvers<Response>();
  const h = await loadStatefulUiBundle(
    "export { LocalAgentSessionInner } from './src/ui/LocalAgentSessionView.tsx';", {
      window: { location }, location, document: { baseURI: location.href },
      fetch: async (input: string | URL) => {
        const url = new URL(input);
        urls.push(url.pathname + url.search);
        if (url.pathname.endsWith('/status')) return pending.promise;
        if (url.pathname.endsWith('/stream')) return new Response(new ReadableStream({
          start(c) { controller = c; emit('snapshot', { seq: 0, run }); },
          cancel() { cancelled++; },
        }));
        reads++;
        return Response.json({ run: { ...run, description: 'resynchronized' } });
      },
    });
  t.after(h.resetHooks);
  const props = { runId: run.runId, t: makeT('en') };
  const render = () => h.render(h.exports.LocalAgentSessionInner, props).html.replace(/<style>[\s\S]*?<\/style>/g, '');
  render();
  await tick();
  const initial = render();
  assert.match(initial, /Scenario primary · deep/);
  assert.match(initial, /saved-model \(high\)/);
  assert.match(initial, /dtr-sv-composer-row/);
  assert.match(initial, /🐙/);
  assert.doesNotMatch(initial, /dtr-sv-metrics/);
  assert.ok(urls.includes('/api/octopus/status?snapshot=1'));
  assert.ok(urls.includes('/api/octopus/runs/stream?runId=run-1&delta=2'));
  emit('patch', { seq: 1, base: { telemetry }, textDeltas: [{ id: 'tail', offset: 2, text: 'ok', updatedAt: 3 }] });
  await tick();
  const updated = render();
  assert.match(updated, /126k tok/);
  assert.match(updated, /🐙ok/);
  assert.equal(reads, 0);
  emit('patch', { seq: 3, base: { description: 'invalid' } });
  await tick();
  assert.equal(cancelled, 1);
  assert.equal(reads, 1);
  assert.match(render(), /resynchronized/);
  pending.resolve(Response.json({ agents: [], fresh: true }));
});
