import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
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
