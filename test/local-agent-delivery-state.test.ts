import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { runDetailPath } from './run-store-fixture.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'delivery-'));
  const storagePath = join(dir, 'runs.json');
  const tracker = new LocalAgentRunTracker({ storagePath });
  t.after(async () => {
    await tracker.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  return { tracker, storagePath };
}

const input = { agent: 'codex', background: true, category: 'scout', description: 'fixture', readOnly: true };

test('private delivery survives async writes, transcript eviction and cold session edits without exposing recovery text', async t => {
  const { tracker, storagePath } = fixture(t);
  const prompt = 'A'.repeat(70_000) + 'private tail';
  const context = 'specific rule'.repeat(700);
  const id = tracker.start({ ...input, prompt, context, constraints: { requiresStrictReadOnly: true } });
  tracker.finish(id, { phase: 'completed', threadId: 'native' });
  tracker.prepareResume(id, 'B\r\nraw', { context: 'next rule' });
  tracker.confirmTurnPrompt(id, 2);
  tracker.finish(id, { phase: 'failed' });
  tracker.prepareResume(id, 'C', { context: 'not accepted' });
  tracker.confirmTurnPrompt(id, 2, 'obsolete');
  tracker.finish(id, { phase: 'failed', threadId: 'never accepted' });
  const queued = tracker.enqueuePrompt(id, { prompt: 'D' })!;
  const expected = tracker.deliveryState(id)!;
  assert.deepEqual(expected.inputs.map(i => i.prompt), [prompt, 'B\r\nraw']);
  assert.deepEqual(expected.inputs.map(i => i.context), [context, 'next rule']);
  assert.deepEqual(expected.inputs[0]?.constraints, { requiresStrictReadOnly: true });
  assert.equal(tracker.get(id)?.threadId, 'native');
  assert.doesNotMatch(JSON.stringify(tracker.get(id)), /private tail|specific rule|next rule|"delivery":\{/);
  const oldPath = runDetailPath(storagePath, id);
  for (let i = 0; i < 250; i++)
    tracker.upsertTranscript(id, { kind: 'status', id: 'entry-' + i, at: i, title: 'progress' });
  await t.waitFor(() => assert.notEqual(runDetailPath(storagePath, id), oldPath));
  const shard = readFileSync(runDetailPath(storagePath, id), 'utf8');
  assert.equal(shard.split('private tail').length, 2);
  assert.deepEqual(new LocalAgentRunTracker({ storagePath }).deliveryState(id), expected);
  tracker.removeQueuedPrompt(id, queued.id);
  const target = [{ runId: id, turn: 3 }];
  await tracker.batchEditSessions('batchArchive', target);
  for (let i = 0; i < 40; i++) tracker.finish(tracker.start(input), { phase: 'completed' });
  assert.equal(tracker.get(id), undefined);
  const restored = new LocalAgentRunTracker({ storagePath });
  await restored.batchEditSessions('batchRestore', target);
  assert.ok(restored.openSession(id));
  assert.deepEqual(restored.deliveryState(id), expected);
  await restored.dispose();
});

test('queue rejects oversized text and only confirmed overflow disables recovery', t => {
  const { tracker } = fixture(t);
  const id = tracker.start({ ...input, prompt: 'a'.repeat(199_999), context: 'b' });
  tracker.finish(id, { phase: 'completed', threadId: 'native' });
  assert.equal(tracker.enqueuePrompt(id, { prompt: 'x'.repeat(65_537) }), undefined);
  assert.equal(tracker.get(id)?.queuedPrompts, undefined);
  tracker.prepareResume(id, 'not sent');
  tracker.finish(id, { phase: 'failed' });
  assert.equal(tracker.deliveryState(id)?.nativeOnly, undefined);
  tracker.prepareResume(id, 'accepted');
  tracker.finish(id, { phase: 'completed' });
  assert.equal(tracker.deliveryState(id)?.nativeOnly, true);
  assert.equal(tracker.get(id)?.canResume, true);
});

test('private delivery redacts inline credentials before the first checkpoint and ignores transcript edits', t => {
  const { tracker, storagePath } = fixture(t);
  const context = 'keep this\n-----BEGIN PRIVATE KEY-----\nprivate-marker\n-----END PRIVATE KEY-----';
  const id = tracker.start({ ...input, prompt: 'original', context });
  assert.doesNotMatch(readFileSync(runDetailPath(storagePath, id), 'utf8'), /private-marker/);
  tracker.finish(id, { phase: 'completed', threadId: 'native' });
  tracker.prepareResume(id, 'confirmed', { context });
  tracker.finish(id, { phase: 'completed' });
  tracker.upsertTranscript(id, { id: 'user-turn-2', kind: 'user', at: 1, text: 'forged', turn: 2 });
  tracker.upsertTranscript(id, { id: 'steer-123', kind: 'user', at: 2, text: 'forged', turn: 2 });
  tracker.flushToDisk();
  const shard = readFileSync(runDetailPath(storagePath, id), 'utf8');
  assert.doesNotMatch(shard, /private-marker/);
  assert.ok(JSON.parse(shard).delivery.version);
  const fresh = new LocalAgentRunTracker({ storagePath });
  assert.equal(fresh.handoffCorrection(id), 'confirmed');
  assert.deepEqual(fresh.deliveryState(id)?.inputs.map(item => item.prompt), ['original', 'confirmed']);
  for (const item of fresh.deliveryState(id)!.inputs) assert.match(item.context!, /keep this.*REDACTED/s);
});

test('a damaged or newer private record isolates the run and cannot unlock replay on restart', t => {
  const { tracker, storagePath } = fixture(t);
  const ids = [0, 1, 2, 3].map(() => {
    const id = tracker.start({ ...input, prompt: 'intact' });
    tracker.finish(id, { phase: 'completed', threadId: 'safe' });
    return id;
  });
  tracker.flushToDisk();
  for (const [i, id] of ids.slice(0, 3).entries()) {
    const file = runDetailPath(storagePath, id);
    const stored = JSON.parse(readFileSync(file, 'utf8'));
    if (!i) stored.delivery.inputs = [null];
    if (i === 1) stored.delivery.version = 999;
    if (i === 2) delete stored.delivery.inputs[0].prompt;
    writeFileSync(file, JSON.stringify(stored));
  }
  const fresh = new LocalAgentRunTracker({ storagePath });
  assert.equal(fresh.deliveryState(ids[3]!)?.inputs[0]?.prompt, 'intact');
  for (const id of ids.slice(0, 3)) {
    assert.ok(fresh.get(id));
    assert.ok(fresh.deliveryBlocker(id));
    assert.equal(fresh.prepareResume(id, 'continue'), undefined);
  }
  fresh.assertRunPersisted(ids[3]!);
});

test('native-only delivery stays bounded over subsequent accepted turns', () => {
  const tracker = new LocalAgentRunTracker();
  const id = tracker.start({ ...input, prompt: 'x'.repeat(200_000) });
  tracker.finish(id, { phase: 'completed', threadId: 'native' });
  for (let i = 0; i < 40; i++) {
    assert.ok(tracker.prepareResume(id, 'more'));
    tracker.finish(id, { phase: 'completed' });
  }
  assert.ok(tracker.requiresOriginalThread(id));
  assert.ok(tracker.deliveryState(id)!.inputs.length <= 2);
});

test('only accepted pins and constraints cross restarts, archive and a second transfer', async t => {
  const { tracker, storagePath } = fixture(t);
  const pins = (name: string) => ({ sessionId: 'owner', briefs: [{ name, instanceId: 'instance', version: 1,
    title: 'title', digest: 'digest', content: 'private-' + name }], runs: [], focusFiles: ['file.ts'] });
  const task = { ...input, sessionId: 'owner' };
  const materials = pins('first.md');
  const id = tracker.start({ ...task, prompt: 'start', materials });
  materials.briefs[0]!.content = 'mutation';
  tracker.finish(id, { phase: 'completed', threadId: 'native' });
  tracker.prepareResume(id, 'continue', { materials: pins('next.md'), constraints: { requiresDirectoryListing: true } });
  tracker.confirmTurnPrompt(id, 2);
  tracker.finish(id, { phase: 'failed' });
  tracker.prepareResume(id, 'unsent', { materials: pins('rejected.md'), constraints: { requiresShell: true } });
  tracker.finish(id, { phase: 'failed' });
  const target = [{ runId: id, turn: 3 }];
  await tracker.batchEditSessions('batchArchive', target);
  for (let i = 0; i < 40; i++) tracker.finish(tracker.start(input), { phase: 'completed' });
  assert.equal(tracker.get(id), undefined);
  const fresh = new LocalAgentRunTracker({ storagePath });
  await fresh.batchEditSessions('batchRestore', target);
  assert.ok(fresh.openSession(id));
  const first = fresh.start({ ...task, handoffFromRunId: id, prompt: 'transfer1' });
  fresh.finish(first, { phase: 'completed' });
  const second = fresh.start({ ...task, handoffFromRunId: first, prompt: 'transfer2' });
  fresh.finish(second, { phase: 'completed' });
  await fresh.dispose();
  const final = new LocalAgentRunTracker({ storagePath });
  const inputs = final.deliveryState(second)!.inputs;
  assert.deepEqual(inputs.map(i => i.prompt), ['start', 'continue', 'transfer1', 'transfer2']);
  assert.deepEqual(inputs.map(i => i.sourceRunId), [id, id, first, undefined]);
  assert.deepEqual(inputs[0]?.materials, pins('first.md'));
  assert.deepEqual(inputs[1]?.materials, pins('next.md'));
  assert.deepEqual(inputs[1]?.constraints, { requiresDirectoryListing: true });
  assert.doesNotMatch(JSON.stringify(final.get(second)), /private-|digest|requiresDirectoryListing/);
  await final.dispose();
});

test('a committed result resolves a stale sending checkpoint without replaying a queued correction', t => {
  const { tracker, storagePath } = fixture(t);
  const id = tracker.start({ ...input, prompt: 'original' });
  tracker.finish(id, { phase: 'completed', threadId: 'native' });
  const item = tracker.enqueuePrompt(id, { prompt: 'only once' })!;
  tracker.prepareResume(id, item.prompt, { queuedItemId: item.id, context: 'accepted rule' });
  const prepared = readFileSync(runDetailPath(storagePath, id), 'utf8');
  assert.doesNotMatch(prepared, /accepted rule/);
  tracker.promptSending(id, 2);
  const sending = readFileSync(runDetailPath(storagePath, id));
  tracker.finish(id, { phase: 'completed', response: 'saved' });
  writeFileSync(runDetailPath(storagePath, id), sending);
  for (let i = 0; i < 2; i++) {
    const fresh = new LocalAgentRunTracker({ storagePath });
    assert.equal(fresh.get(id)?.queuedPrompts, undefined);
    assert.equal(fresh.turnResult(id, 2)?.response, 'saved');
    assert.equal(fresh.deliveryBlocker(id), undefined);
    assert.deepEqual(fresh.deliveryState(id)?.inputs.map(item => item.prompt), ['original', 'only once']);
    assert.equal(fresh.deliveryState(id)?.inputs[1]?.context, 'accepted rule');
  }
});

test('native-only keeps a bounded set of confirmed delivery identities and never upgrades a lost acknowledgement', t => {
  const { tracker, storagePath } = fixture(t);
  const runId = tracker.start({ ...input, prompt: 'x'.repeat(200_000) });
  tracker.finish(runId, { phase: 'completed', threadId: 'thread' });
  const queued = tracker.enqueuePrompt(runId, { prompt: 'queued-body' })!;
  tracker.prepareResume(runId, queued.prompt, { queuedItemId: queued.id });
  tracker.confirmTurnPrompt(runId, 2);
  const steer = tracker.beginSteer(runId, 2, 'steer-body');
  tracker.settleSteer(runId, 2, steer, 'accepted');
  const rejected = tracker.beginSteer(runId, 2, 'rejected-body');
  tracker.settleSteer(runId, 2, rejected, 'not_sent');
  const uncertain = tracker.beginSteer(runId, 2, 'unknown-body');
  tracker.settleSteer(runId, 2, uncertain, 'unknown');
  tracker.finish(runId, { phase: 'failed' });
  const restored = new LocalAgentRunTracker({ storagePath });
  const items = restored.deliveryState(runId)!.inputs;
  assert.equal(items.find(item => item.queuedItemId === queued.id)?.status, 'accepted');
  assert.equal(items.find(item => item.id === steer)?.status, 'accepted');
  assert.equal(items.find(item => item.id === rejected), undefined);
  assert.equal(items.find(item => item.id === uncertain)?.status, 'unknown');
  assert.doesNotMatch(JSON.stringify(items), /-body/);
  assert.match(restored.deliveryBlocker(runId)!, /unknown/i);

  const other = new LocalAgentRunTracker();
  const id = other.start({ ...input, prompt: 'y'.repeat(200_000) });
  other.confirmTurnPrompt(id, 1, 'live');
  const ids: string[] = [];
  for (let i = 0; i < 80; i++) {
    const key = other.beginSteer(id, 1, 'payload');
    ids.push(key);
    other.settleSteer(id, 1, key, 'accepted');
  }
  assert.deepEqual(other.deliveryState(id)?.inputs.map(item => item.id), ids.slice(-32));
});

test('completed legacy native threads accept background-only summaries but refuse unresolved references', t => {
  const { tracker, storagePath } = fixture(t);
  const id = tracker.start(input);
  tracker.finish(id, { phase: 'completed', threadId: 'original' });
  const base = tracker.get(id)!;
  const summaries = [
    { inlineBytes: 200, parentSessionMounted: true }, { contextExcerpt: 'already sent', contextBytes: 12, briefs: [], fromRuns: [] },
    { briefs: ['old.md'] }, { fromRuns: ['old:1'] }, { inspectRunId: 'old' }, { directoryMounted: true },
    { briefs: null }, { unexpectedReference: true },
  ];
  writeFileSync(storagePath, JSON.stringify({ version: 1, runs: summaries.map((delegatedContext, i) =>
    ({ ...base, runId: 'legacy-' + i, delegatedContext })) }));
  for (let restart = 0; restart < 2; restart++) {
    const fresh = new LocalAgentRunTracker({ storagePath });
    for (const [i] of summaries.entries()) {
      const key = 'legacy-' + i;
      assert.ok(fresh.requiresOriginalThread(key));
      assert.equal(!!fresh.deliveryBlocker(key), i >= 2);
      if (i >= 2) assert.equal(fresh.prepareResume(key, 'continue'), undefined);
    }
  }
});
