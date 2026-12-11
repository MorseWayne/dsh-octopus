// Offline comparison: one streamed update with 1 vs. 40 retained runs.
// Run from the repository with `node scripts/bench-run-persistence.mjs` (Node 24).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

// Count logical payload bytes given to the synchronous writer, not filesystem
// blocks or unrelated setup/cleanup writes. Only patched in this CLI process.
const original = fs.writeFileSync;
let sample;
fs.writeFileSync = function (path, data, ...args) {
  const result = original.call(this, path, data, ...args);
  if (sample) {
    sample.writes++;
    sample.bytes += typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
  }
  return result;
};
syncBuiltinESMExports();
try {
  const { LocalAgentRunTracker } = await import('../src/adapter/dsh/local-agent-tracker.ts');
  for (const runs of [1, 40]) {
    const temp = fs.mkdtempDisposableSync(join(tmpdir(), 'dsh-checkpoint-bench-'));
    try {
      const tracker = new LocalAgentRunTracker({ storagePath: join(temp.path, 'runs.json') });
      let id;
      for (let i = 0; i < runs; i++) {
        id = tracker.start({ category: 'scout', description: 'fixture', background: true, readOnly: true });
        for (let j = 0; j < 16; j++) {
          tracker.upsertTranscript(id, { id: String(j), kind: 'message', text: 'x'.repeat(12_000), startedAt: 1, updatedAt: 1 });
        }
        if (i + 1 < runs) tracker.finish(id, { phase: 'completed', response: 'done' });
      }
      tracker.flushToDisk();
      const measured = { writes: 0, bytes: 0 };
      sample = measured;
      const start = performance.now();
      tracker.upsertTranscript(id, { id: 'latest', kind: 'message', text: 'next chunk', startedAt: 2, updatedAt: 2 });
      tracker.flushToDisk();
      const flushMs = Number((performance.now() - start).toFixed(2));
      sample = undefined;
      assert.ok(measured.bytes > 0, 'no synchronous checkpoint write observed');
      console.log(JSON.stringify({ retainedRuns: runs, ...measured, flushMs }));
    } finally { sample = undefined; temp.remove(); }
  }
} finally { fs.writeFileSync = original; syncBuiltinESMExports(); }
