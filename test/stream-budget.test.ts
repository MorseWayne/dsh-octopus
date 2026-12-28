import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { loadUiModule } from './fixtures/ui-bundle.ts';
import { makeRun } from './fixtures/opencode-ui.ts';

const source = `
  export { observeLocalAgentRunsList, useRunSummary, useLocalAgentRunDetail } from './src/ui/local-agent-runs-client.ts';
  export { createStatusStore } from './src/ui/store/agy/status-store.ts';
`;

async function setup() {
  const location = new URL('http://fixture.test/');
  const document = Object.assign(new EventTarget(), { baseURI: location.href, hidden: false });
  const streams: Array<{ url: URL; signal: AbortSignal; send(event: string, data: unknown): void }> = [];
  const reads: URL[] = [];
  const effects: Array<() => void> = [];
  const api = await loadUiModule({ source }, {
    window: { location }, document,
    fetch: async (path: string, init: RequestInit) => {
      const url = new URL(path);
      if (url.pathname.endsWith('/runs/stream')) {
        return new Response(new ReadableStream({
          start(controller) {
            const signal = init.signal!;
            signal.addEventListener('abort', () => controller.close(), { once: true });
            streams.push({ url, signal, send(event, data) {
              controller.enqueue(new TextEncoder().encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'));
            } });
          },
        }));
      }
      reads.push(url);
      const runId = url.searchParams.get('runId');
      return Response.json(runId ? { run: makeRun({ runId }) } : { runs: [] });
    },
  }, { react: {
    useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
    useMemo: (create: () => unknown) => create(),
    useState: (create: () => unknown) => [create(), () => {}],
    useEffect: (effect: () => () => void) => effects.push(effect()),
    useCallback: (fn: unknown) => fn,
  } });
  return {
    api, streams, reads,
    active: () => streams.filter(s => !s.signal.aborted).map(s => s.url.searchParams.get('runId') ?? 'list'),
    open(id: string) { api.useLocalAgentRunDetail(id); return effects.pop()!; },
    hide(value: boolean) { document.hidden = value; document.dispatchEvent(new Event('visibilitychange')); },
  };
}

test('all sessions share one list and scoped snapshots retain identity on unrelated deltas', async t => {
  const h = await setup();
  const all = h.api.observeLocalAgentRunsList();
  const a = h.api.observeLocalAgentRunsList('a');
  const b = h.api.observeLocalAgentRunsList('b');
  const listener = () => {};
  const dispose = [all, a, b].map(view => view.subscribe(listener));
  t.after(() => dispose.forEach(off => off()));
  assert.equal(h.streams.length, 1);
  const list = h.streams[0]!;
  assert.equal(list.url.search, '?delta=1&omitEvents=1');
  const first = makeRun({ runId: '1', sessionId: 'a' });
  const other = makeRun({ runId: '2', sessionId: 'b' });
  list.send('snapshot', { runs: [first, other] });
  await tick();
  const prev = a.getSnapshot();
  assert.deepEqual(Array.from(prev.runs, (r: any) => r.runId), ['1']);
  assert.equal(b.getSnapshot().runs[0].runId, '2');
  list.send('upsert', { run: { ...other, description: 'changed' } });
  await tick();
  assert.equal(a.getSnapshot(), prev);
  assert.equal(b.getSnapshot().runs[0].description, 'changed');
  list.send('delete', { runId: '1' });
  await tick();
  assert.equal(a.getSnapshot().runs.length, 0);
  assert.equal(all.getSnapshot().runs.length, 1);
  dispose[0]!();
  dispose[1]!();
  assert.deepEqual(h.active(), ['list']);
  await b.refresh();
  assert.equal(h.reads[0]!.search, '?omitEvents=1');
  dispose[2]!();
  assert.deepEqual(h.active(), []);
});

test('detail, AGY and background transitions release streams and resume fresh snapshots', async t => {
  const h = await setup();
  let agy = 0;
  const store = h.api.createStatusStore({
    createEventSource: () => {
      agy++;
      return { addEventListener() {}, removeEventListener() {}, close() { agy--; } };
    },
    fetchStatus: async () => ({ updatedAt: 1, sessions: [], accounts: [] }),
  });
  t.after(() => store.dispose());
  h.hide(true);
  const list = h.api.observeLocalAgentRunsList();
  const off = list.subscribe(() => {});
  t.after(off);
  store.subscribe(() => {});
  assert.equal(agy, 0);
  assert.deepEqual(h.active(), []);
  h.hide(false);
  assert.equal(agy, 1);
  assert.deepEqual(h.active(), ['list']);
  const first = h.open('a');
  t.after(first);
  await tick();
  assert.equal(agy, 0);
  assert.equal(store.getSnapshot().stream, 'polling');
  assert.deepEqual(h.active(), ['list', 'a']);
  const second = h.open('b');
  t.after(second);
  assert.deepEqual(h.active(), ['list', 'b']);
  assert.equal(h.reads.at(-1)?.searchParams.get('runId'), 'a');
  h.hide(true);
  assert.deepEqual(h.active(), []);
  h.hide(false);
  assert.deepEqual(h.active(), ['list', 'b']);
  h.streams.findLast(s => !s.url.searchParams.has('runId'))!.send('snapshot', { runs: [makeRun()] });
  await tick();
  assert.equal(list.getSnapshot().runs.length, 1);
  second();
  assert.deepEqual(h.active(), ['list', 'a']);
  first();
  assert.deepEqual(h.active(), ['list']);
  assert.equal(agy, 1);
  h.hide(true);
  assert.equal(agy, 0);
  assert.deepEqual(h.active(), []);
  off();
  store.dispose();
  h.hide(false);
  assert.equal(agy, 0);
  assert.deepEqual(h.active(), []);
});

test('a deleted detail releases its slot even if its tab remains mounted', async t => {
  const h = await setup();
  const first = h.open('first');
  const next = h.open('next');
  t.after(first);
  t.after(next);
  assert.deepEqual(h.active(), ['next']);
  h.streams.at(-1)!.send('not_found', { runId: 'next' });
  await tick();
  assert.deepEqual(h.active(), ['first']);
  h.hide(true);
  h.hide(false);
  assert.deepEqual(h.active(), ['first']);
});

test('background list checks stop on visibility restore and final unsubscribe', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const h = await setup();
  const off = h.api.observeLocalAgentRunsList().subscribe(() => {});
  t.after(off);
  h.hide(true);
  t.mock.timers.tick(30_000);
  await tick();
  assert.equal(h.reads.length, 1);
  assert.deepEqual(h.active(), []);
  h.hide(false);
  t.mock.timers.tick(30_000);
  await tick();
  assert.equal(h.reads.length, 1);
  assert.deepEqual(h.active(), ['list']);
  h.hide(true);
  off();
  t.mock.timers.tick(30_000);
  await tick();
  assert.equal(h.reads.length, 1);
  assert.deepEqual(h.active(), []);
});

test('scoped projections hide stale owners, index only the selected card and sort reviewing as live', async t => {
  const h = await setup();
  const all = h.api.observeLocalAgentRunsList();
  const scoped = h.api.observeLocalAgentRunsList('a');
  t.after(scoped.subscribe(() => {}));
  const send = h.streams[0]!.send;
  const phases = ['owner_mismatch','owner_unavailable','owner_deleted','legacy_unverified','owner_stopped','owner_archived','future'];
  const completed = makeRun({ sessionId: 'a', runId: 'completed', phase: 'completed', startedAt: 2, finishedAt: 5 });
  send('snapshot', { runs: [completed, ...phases.map(reason => ({ ...completed, runId: reason, resumeBlocked: reason }))] });
  await tick();
  assert.equal(all.getSnapshot().runs.length, 8);
  assert.deepEqual(Array.from(scoped.getSnapshot().runs, (r: any) => r.runId), ['completed','owner_stopped','owner_archived']);
  assert.equal(h.api.useRunSummary('owner_deleted', 'a', () => completed), undefined);
  assert.equal(h.api.useRunSummary('completed', 'b'), undefined);
  const card = h.api.useRunSummary('completed', 'a');
  send('upsert', { run: { ...completed, runId: 'review', startedAt: 1, phase: 'reviewing' } });
  await tick();
  assert.equal(scoped.getSnapshot().runs[0].runId, 'review');
  assert.equal(h.api.useRunSummary('completed', 'a'), card);
  send('upsert', { run: { ...completed, resumeBlocked: 'owner_mismatch' } });
  await tick();
  assert.equal(h.api.useRunSummary('completed', 'a'), undefined);
  assert.equal(h.api.useRunSummary('completed').resumeBlocked, 'owner_mismatch');
});
