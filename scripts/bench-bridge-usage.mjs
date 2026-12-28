// node --expose-gc scripts/bench-bridge-usage.mjs [sessions] [calls per session]
// Offline synthetic bursts. Measure the domain, excluding agent creation and
// the host's own projection cache. Re-open from disk before measuring queries.
import assert from 'node:assert/strict';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import Storage from '@deepseek-ai/dsh-storage';
import * as json from '@deepseek-ai/dsh-storage-json';
import * as domain from '@deepseek-ai/dsh-storage-domain';
import { NativeHarness } from '../test/helpers.ts';
import { BridgeUsage } from '../src/adapter/dsh/bridge-usage.ts';

const n = Number(process.argv[2] ?? 100), calls = Number(process.argv[3] ?? 64);
assert(Number.isInteger(n) && n > 0 && n <= 1000);
assert(Number.isInteger(calls) && calls > 0 && calls <= 10000);
const h = await NativeHarness.create({}, { mountRouter: false });
const root = join(h.directory, 'usage');
const { ctx } = h;
try {
  h.fibers.push(await ctx.plugin(Storage));
  h.fibers.push(await ctx.plugin(json, { root }));
  h.fibers.push(await ctx.plugin(domain, { backend: 'json' }));
  const agents = [];
  for (let i = 0; i < n; i++) agents.push(await h.lead());
  async function mount() {
    let store;
    const fiber = await ctx.plugin({ inject: ['agents'], async apply(scope) {
      store = new BridgeUsage(scope, () => undefined);
      await store.install();
    } });
    return { store, fiber };
  }
  const start = performance.now();
  const first = await mount();
  for (const agent of agents) {
    const turn = first.store.worker(agent, 'codex');
    turn.start();
    for (let i = 0; i < calls; i++) turn.result('search_issues', Date.now() - calls + i, false);
  }
  await first.store.flush();
  await first.fiber.dispose();
  const writeMs = Math.round(performance.now() - start);
  const dir = join(root, 'octopus_usage', 'pages');
  const files = await readdir(dir);
  const bytes = (await Promise.all(files.map(name => stat(join(dir, name))))).reduce((sum, s) => sum + s.size, 0);
  for (let iteration = 0; iteration < 3; iteration++) {
    global.gc?.();
    const heap = process.memoryUsage().heapUsed;
    const t = performance.now();
    const next = await mount();
    const openMs = performance.now() - t;
    global.gc?.();
    const delta = process.memoryUsage().heapUsed - heap;
    const times = [];
    for (let i = 0; i < 20; i++) {
      const now = performance.now();
      let total = 0;
      for (const { session } of agents) {
        assert.ok(next.store.visit(session.header, session.inheritedEventCount, session, fact => {
          if (fact.name) total++;
        }));
      }
      assert.equal(total, n * calls);
      times.push(performance.now() - now);
    }
    times.sort((a, b) => a - b);
    console.log(JSON.stringify({ n, calls, files: files.length, bytes, writeMs, openMs: +openMs.toFixed(2),
      heapKiB: Math.round(delta / 1024), p50: +times[9].toFixed(2), p95: +times[18].toFixed(2) }));
    await next.fiber.dispose();
  }
} finally {
  await h.close();
}
