// Run from the project root with Node 24 and --expose-gc. No external services.
import assert from 'node:assert/strict';
import { mkdtempDisposableSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { extractParentSessionMessages, bindTurnDelegatedContext } from '../src/adapter/dsh/delegation-context.ts';
import { SessionContextStore } from '../src/adapter/dsh/session-context-store.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { localAgentStreamRoute } from '../src/adapter/dsh/local-agent-run-routes.ts';
import { buildDelegatedContextBlock } from '../src/core/delegation-context.ts';

function p50(fn) {
  const sample = [];
  for (let i = 0; i < 23; i++) {
    const start = performance.now();
    fn();
    if (i >= 3) sample.push(performance.now() - start);
  }
  return +sample.sort((a, b) => a - b)[9].toFixed(3);
}

const messages = Array.from({ length: 1200 }, (_, i) => ({
  role: i % 2 ? 'assistant' : 'user', source: { kind: 'user' },
  content: [{ type: 'text', text: (i + ' Review src/core/action.ts and report tests. '.repeat(50)).slice(0, 2048) }],
}));
const session = { deriveMessages: () => [...messages] };
const extract = () => extractParentSessionMessages({ session });
assert.equal(extract().length, 12);
const mounted = buildDelegatedContextBlock({
  runs: Array.from({ length: 4 }, (_, i) => ({
    runId: 'lar-' + String(i).padStart(12, '0'), turn: 1, category: 'scout', description: 'report',
    response: 'evidence '.repeat(1600), mountedPath: '/fixture/runs/run-' + i + '.md',
  })),
  parentSession: { excerpt: 'U'.repeat(2200), turnCount: 12, mountedPath: '/fixture/session-overview.md' },
});
console.log({ parentMessages: messages.length, extractMs: p50(extract), inlineBytes: mounted.inlineBytes,
  parentRetained: mounted.text.includes('U'.repeat(2200)) });

const task = { category: 'scout', sessionId: 'owner', background: false, readOnly: true,
  description: 'fixture', agent: 'codex', prompt: 'review this module' };
const tracker = new LocalAgentRunTracker();
const id = tracker.start(task);
for (let i = 0; i < 60; i++) tracker.appendEvent(id, 'tool', 'Inspect file ' + i, 'x'.repeat(160));
const stream = localAgentStreamRoute(tracker);
const message = { kind: 'message', id: 'm', streaming: true, startedAt: 1 };
tracker.upsertTranscript(id, { ...message, text: 'next chunk', updatedAt: 1 });
await new Promise(resolve => setTimeout(resolve, 100));
const readers = [];
try {
  for (const query of ['delta=1', 'delta=1&omitEvents=1', 'delta=2&runId=' + id]) {
    const response = await stream.fetch(new Request('http://fixture' + stream.path + '?' + query));
    const reader = response.body.getReader();
    readers.push(reader);
    await reader.read();
  }
  const timeout = setTimeout(() => { throw new Error('Stream timeout'); }, 3000);
  tracker.upsertTranscript(id, { ...message, text: 'next chunk!', updatedAt: 2 });
  const [legacyBytes, listBytes, detailBytes] = await Promise.all(readers.map(async r => (await r.read()).value.length));
  clearTimeout(timeout);
  console.log({ legacyBytes, listBytes, detailBytes });
} finally {
  await Promise.all(readers.map(r => r.cancel()));
  await tracker.dispose();
}

const temp = mkdtempDisposableSync(join(tmpdir(), 'octopus-reload-'));
const storagePath = join(temp.path, 'runs.json');
async function seed() {
  const t = new LocalAgentRunTracker({ storagePath });
  const cold = t.start(task);
  t.finish(cold, { phase: 'completed', response: 'first', threadId: 'fixture' });
  for (let i = 2; i <= 32; i++) {
    assert.equal(t.prepareResume(cold, 'next').turn, i);
    t.finish(cold, { phase: 'failed', error: 'test failure' });
  }
  for (let i = 0; i < 40; i++) {
    const runId = t.start(task);
    for (let j = 0; j < 120; j++) t.upsertTranscript(runId,
      { kind: 'message', id: 'm' + j, text: 'x'.repeat(12000), startedAt: j, updatedAt: j });
    t.finish(runId, { phase: 'completed', response: 'done' });
  }
  await t.dispose();
  return cold;
}

async function measure(cold) {
  global.gc?.();
  const before = process.memoryUsage().heapUsed;
  const start = performance.now();
  const t = new LocalAgentRunTracker({ storagePath });
  const openMs = +(performance.now() - start).toFixed(2);
  global.gc?.();
  const heapMiB = global.gc ? +((process.memoryUsage().heapUsed - before) / 2 ** 20).toFixed(2) : undefined;
  const store = new SessionContextStore();
  const lookup = () => bindTurnDelegatedContext('owner', t, store,
    { contextFromRuns: [{ runId: cold }], includeDirectory: false });
  assert.equal(lookup().runs[0].turn, 1);
  const lookupMs = p50(lookup);
  assert.equal(t.list().length, 40);
  assert.equal(t.get(t.list()[0].runId).transcript.filter(r => r.kind === 'message' && r.text.length === 12000).length, 120);
  await t.dispose();
  return { openMs, heapMiB, lookupMs };
}
try {
  const cold = await seed();
  await measure(cold);
  for (let i = 0; i < 3; i++) console.log(await measure(cold));
} finally { temp.remove(); }
