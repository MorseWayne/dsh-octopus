// node --expose-gc scripts/bench-tool-usage.mjs [session-count] [prompt-bytes]
// Identical provider and fixtures, with and without the optional usage checkpoint.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { NativeHarness, route } from '../test/helpers.ts';
import { registerUsage, registerUsageSummary, readUsage } from '../src/adapter/dsh/tool-usage.ts';
import { SessionId } from '@deepseek-ai/dsh-session';
import Storage from '@deepseek-ai/dsh-storage';
import * as json from '@deepseek-ai/dsh-storage-json';
import * as domain from '@deepseek-ai/dsh-storage-domain';
import { SessionProjectionCache } from '@deepseek-ai/dsh-session-projection-cache';

const count = Number(process.argv[2] ?? 50), bytes = Number(process.argv[3] ?? 128);
assert(Number.isInteger(count) && count > 0 && count <= 1000);
assert(Number.isInteger(bytes) && bytes > 0 && bytes <= 100000);
for (const summary of [false, true]) {
  const h = await NativeHarness.create({}, { mountRouter: false });
  try {
    const { ctx } = h;
    h.fibers.push(await ctx.plugin(Storage));
    h.fibers.push(await ctx.plugin(json, { root: join(h.directory, 'cache') }));
    h.fibers.push(await ctx.plugin(domain, { backend: 'json' }));
    h.fibers.push(await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 200, writeIntervalMs: 5000 }));
    const handle = await registerUsage(ctx);
    if (summary) await registerUsageSummary(ctx, handle);
    const owner = await h.lead();
    const start = performance.now();
    for (let n = 0; n < count; n++) {
      const child = await ctx.agents.create({ sessionId: SessionId('bench-' + n),
        meta: { cwd: h.directory, agentPreset: 'octopus-coordinator' }, agentOptions: route('strong') });
      await h.drive(child.agent, 'x'.repeat(bytes));
      await ctx.sessionProjectionCache.write(child.agent.session);
      await child.dispose();
    }
    const setupMs = Math.round(performance.now() - start);
    global.gc?.();
    const heap = process.memoryUsage().heapUsed;
    const times = [];
    const cpu = process.cpuUsage();
    for (let i = 0; i < 10; i++) {
      const before = performance.now();
      const result = await readUsage(ctx, handle, owner, { range: '7', source: 'all' }, h.signals.signal);
      times.push(Number((performance.now() - before).toFixed(2)));
      assert.deepEqual([result.sessions, result.turns, result.partial], [count, count, false]);
    }
    const used = process.cpuUsage(cpu);
    global.gc?.();
    const first = times.shift();
    times.sort((a,b) => a-b);
    console.log(JSON.stringify({ summary, count, bytes, setupMs, first, p50: times[4], p95: times[8],
      cpuMs: (used.user + used.system) / 1000, heapDeltaKiB: Math.round((process.memoryUsage().heapUsed - heap)/1024) }));
  } finally { await h.close(); }
}
