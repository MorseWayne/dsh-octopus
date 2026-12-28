import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import type { StreamTopic } from '../src/ui/shared-stream.ts';
import { loadUiModule } from './fixtures/ui-bundle.ts';
import { makeRun } from './fixtures/opencode-ui.ts';

const location = new URL('http://fixture.test/host/');
const worker = new URL('plugins/dsh-octopus/client.streams.js?rev=123', location);
const window = { location, __DSH_BOOT__: { entries: [{ id: 'dsh-octopus', rev: '123' }] } };
const document = { baseURI: location.href };

async function setup(t: TestContext, clock: Record<string, unknown> = {}) {
  const self = Object.assign(new EventTarget(), { location: worker });
  const requests: Array<{
    url: URL;
    signal: AbortSignal;
    emit(event: string, data: unknown): void;
    close(): void;
  }> = [];
  await loadUiModule('src/ui/stream-worker.ts', {
    self, Date, ...clock,
    fetch: async (url: URL, { signal }: { signal: AbortSignal }) =>
      new Response(new ReadableStream({
        start(controller) {
          const close = () => controller.close();
          signal.addEventListener('abort', close, { once: true });
          requests.push({ url, signal, close, emit(event, data) {
            controller.enqueue(new TextEncoder().encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'));
          } });
        },
      })),
  });
  const clients: MessagePort[] = [];
  class Worker {
    port: MessagePort;
    constructor(url: URL) {
      assert.equal(url.href, worker.href);
      const { port1, port2 } = new MessageChannel();
      this.port = port1;
      clients.push(port1);
      self.dispatchEvent(Object.assign(new Event('connect'), { ports: [port2] }));
    }
  }
  const api = await loadUiModule('src/ui/shared-stream.ts', { window, document, SharedWorker: Worker });
  function subscribe(topic: StreamTopic) {
    const controller = new AbortController();
    const events: Array<{ event: string; data: any }> = [];
    const result = api.consumeSharedStream(topic, controller.signal, {
      onEvent(event: string, data: unknown) { events.push({ event, data }); },
    });
    const stop = () => controller.abort();
    t.after(stop);
    return { stop, result, events, port: clients.at(-1)! };
  }
  return { requests, subscribe };
}

test('a new page joins the current list, survives the first page closing and reconnects after EOF', async t => {
  const { subscribe, requests } = await setup(t);
  const first = subscribe({ kind: 'list' });
  await t.waitFor(() => assert.equal(requests.length, 1));
  const stream = requests[0]!;
  assert.equal(stream.url.href, 'http://fixture.test/host/api/octopus/runs/stream?omitEvents=1&delta=1');
  stream.emit('snapshot', { runs: [makeRun()] });
  stream.emit('upsert', { run: makeRun({ description: 'changed' }) });
  await t.waitFor(() => assert.equal(first.events.length, 2));
  const second = subscribe({ kind: 'list' });
  await t.waitFor(() => assert.equal(second.events[0]?.data.runs[0].description, 'changed'));
  assert.equal(requests.length, 1);
  first.port.close(); // renderer closed without sending leave
  await tick();
  assert.equal(stream.signal.aborted, false);
  stream.emit('delete', { runId: 'run-1' });
  await t.waitFor(() => assert.equal(second.events.at(-1)?.event, 'delete'));
  stream.close();
  assert.equal(await second.result, 'ended');
  const returning = subscribe({ kind: 'list' });
  await t.waitFor(() => assert.equal(requests.length, 2));
  returning.stop();
  await t.waitFor(() => assert.ok(requests[1]!.signal.aborted));
});

test('shared detail replays the latest cursor, forwards patches and drops a broken generation', async t => {
  const { subscribe, requests } = await setup(t);
  const topic = { kind: 'detail', runId: 'run-1' } as const;
  const first = subscribe(topic);
  await t.waitFor(() => assert.equal(requests.length, 1));
  const stream = requests[0]!;
  stream.emit('snapshot', { run: makeRun(), seq: 0 });
  stream.emit('patch', { seq: 1, base: { description: 'updated' } });
  await t.waitFor(() => assert.equal(first.events.length, 2));
  const second = subscribe(topic);
  await t.waitFor(() => assert.equal(second.events[0]?.event, 'resume'));
  assert.equal(second.events[0]!.data.seq, 1);
  assert.equal(second.events[0]!.data.run.description, 'updated');
  stream.emit('patch', { seq: 2, base: { description: 'new' } });
  await t.waitFor(() => assert.equal(second.events[1]?.event, 'patch'));
  assert.equal(requests.length, 1);
  stream.emit('patch', { seq: 4, base: {} });
  assert.equal(await first.result, 'error');
  assert.equal(await second.result, 'error');
});

test('many tabs share AGY and the list, limit distinct details and release the last port', async t => {
  const { subscribe, requests } = await setup(t);
  for (let i = 0; i < 6; i++) {
    subscribe({ kind: 'list' });
    subscribe({ kind: 'agy' });
    subscribe({ kind: 'detail', runId: 'a' });
  }
  await t.waitFor(() => assert.equal(requests.length, 3));
  const b = subscribe({ kind: 'detail', runId: 'b' });
  await t.waitFor(() => assert.equal(requests.length, 4));
  const extra = subscribe({ kind: 'detail', runId: 'c' });
  assert.equal(await extra.result, 'poll');
  assert.equal(requests.length, 4);
  assert.equal(requests.filter(r => r.url.pathname === '/host/plugins/agy-acp/events').length, 1);
  b.stop();
  await t.waitFor(() => assert.ok(requests[3]!.signal.aborted));
  const c = subscribe({ kind: 'detail', runId: 'c' });
  await t.waitFor(() => assert.equal(requests.length, 5));
  c.port.close();
  await t.waitFor(() => assert.ok(requests[4]!.signal.aborted));
});

test('a web host without SharedWorker uses short requests instead of opening per-page streams', async () => {
  const api = await loadUiModule('src/ui/shared-stream.ts', { window, document });
  assert.equal(await api.consumeSharedStream({ kind: 'list' }, new AbortController().signal, {}), 'poll');
});

test('a lost network connection times out even if the browser port is still alive', async t => {
  let now = 0;
  const intervals = new Map<number, () => void>();
  const { subscribe, requests } = await setup(t, {
    Date: { now: () => now },
    setInterval(fn: () => void, delay: number) { intervals.set(delay, fn); return delay; },
    clearInterval(id: number) { intervals.delete(id); },
  });
  const page = subscribe({ kind: 'list' });
  await t.waitFor(() => assert.equal(requests.length, 1));
  now = 61_000;
  intervals.get(10_000)!();
  assert.equal(await page.result, 'error');
  assert.ok(requests[0]!.signal.aborted);
  assert.equal(intervals.size, 0);
});
