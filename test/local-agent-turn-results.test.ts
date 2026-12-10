import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { LocalAgentRunTracker, localAgentCancelRoute, localAgentStreamRoute } from '../src/adapter/dsh/local-agent-tracker.ts';

const missing = { source: 'worker', delivery: 'missing', acceptance: 'not_requested', sideEffects: 'unknown' };
const answer = { ...missing, delivery: 'answer' };
const failed = { ...missing, source: 'host' };
const interrupted = { ...missing, source: 'host_restart' };
const task = { category: 'scout', description: 'test', background: true, readOnly: true, sessionId: 'owner' };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-turns-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storagePath = join(dir, 'runs.json');
  return { storagePath, tracker: new LocalAgentRunTracker({ storagePath }) };
}

test('only the first terminal outcome for the expected live turn has any side effects', () => {
  const tracker = new LocalAgentRunTracker();
  const runId = tracker.start(task);
  let events = 0;
  tracker.subscribe(() => { events++; });
  const result = tracker.finish(runId, { phase: 'completed', response: '' }, 1);
  assert.deepEqual(result, { runId, turn: 1, status: 'completed', receipt: missing, response: '' });
  result!.response = 'caller mutation';
  assert.equal(tracker.turnResult(runId, 1)?.response, '');
  const count = events;
  const before = tracker.get(runId);
  assert.equal(tracker.finish(runId, { phase: 'failed', error: 'late' }, 1), undefined);
  assert.equal(events, count);
  assert.deepEqual(tracker.get(runId), before);

  assert.equal(tracker.prepareResume(runId, 'next')?.turn, 2);
  assert.equal(tracker.turnResult(runId, 2), undefined);
  const resumedCount = events;
  const resumed = tracker.get(runId);
  assert.equal(resumed?.response, undefined);
  assert.equal(resumed?.responsePreview, undefined);
  assert.equal(tracker.finish(runId, { phase: 'completed', response: 'wrong turn' }, 1), undefined);
  assert.equal(events, resumedCount);
  assert.deepEqual(tracker.get(runId), resumed);
  assert.deepEqual(tracker.finish(runId, { phase: 'failed', error: 'second failed' }, 2),
    { runId, turn: 2, status: 'failed', receipt: failed, error: 'second failed' });
});

test('full Unicode/CRLF answer survives restart without inflating UI/SSE or rewriting old turn files', async t => {
  const { tracker, storagePath } = fixture(t);
  const runId = tracker.start(task);
  const tail = 'end-only-marker';
  const response = ` \r\n${'🦚'.repeat(200_000)}\u0000\ud800${tail}\r\n `;
  tracker.upsertTranscript(runId, { id: 'streamed', kind: 'message', startedAt: 1, updatedAt: 2, text: response, streaming: true });
  assert.equal(tracker.finish(runId, { phase: 'completed', response }, 1)?.response, response);
  const ui = tracker.get(runId)!;
  assert.ok(ui.response!.length < 17_000);
  assert.equal(ui.transcript!.filter(x => x.kind === 'message').length, 1);
  assert.ok(!JSON.stringify(ui).includes(tail));
  assert.ok(!readFileSync(storagePath, 'utf8').includes(tail));
  const stream = await localAgentStreamRoute(tracker).fetch(new Request(`http://dsh.test/stream?runId=${runId}`));
  const reader = stream.body!.getReader();
  try {
    const snapshot = new TextDecoder().decode((await reader.read()).value);
    assert.match(snapshot, /event: snapshot/);
    assert.ok(snapshot.length < 40_000);
    assert.ok(!snapshot.includes(tail));
  } finally { await reader.cancel(); }

  const archive = `${storagePath}.turns`;
  const sidecar = join(archive, readdirSync(archive)[0]!, '1.json');
  utimesSync(sidecar, 1000, 1000);
  tracker.prepareResume(runId, 'second');
  const error = 'failed\r\n' + '诊断'.repeat(20_000);
  tracker.finish(runId, { phase: 'failed', error }, 2);
  tracker.flushToDisk();
  assert.equal(statSync(sidecar).mtimeMs, 1_000_000);
  const fresh = new LocalAgentRunTracker({ storagePath });
  assert.deepEqual(fresh.turnResult(runId, 1), { runId, turn: 1, status: 'completed', receipt: answer, response });
  assert.deepEqual(fresh.turnResult(runId, 2), { runId, turn: 2, status: 'failed', receipt: failed, error });
});

test('interrupted resumes reconcile once without ever attributing an old answer to the interrupted turn', t => {
  const { tracker, storagePath } = fixture(t);
  const runId = tracker.start(task);
  tracker.finish(runId, { phase: 'completed', response: 'old' });
  tracker.prepareResume(runId, 'still working');
  for (let restart = 0; restart < 2; restart++) {
    const fresh = new LocalAgentRunTracker({ storagePath });
    assert.equal(fresh.get(runId)?.response, undefined);
    assert.equal(fresh.turnResult(runId, 1)?.response, 'old');
    assert.deepEqual(fresh.turnResult(runId, 2), { runId, turn: 2, status: 'killed', receipt: interrupted, error: 'Interrupted by DSH restart' });
    assert.equal(fresh.get(runId)?.transcript?.filter(x => x.kind === 'status' && x.title.includes('restart')).length, 1);
  }
});

test('a committed turn survives a crash between the result and index renames', t => {
  const { tracker, storagePath } = fixture(t);
  const runId = tracker.start(task);
  const inFlightIndex = readFileSync(storagePath);
  tracker.finish(runId, { phase: 'completed', response: 'already committed' }, 1);
  writeFileSync(storagePath, inFlightIndex);
  for (let i = 0; i < 2; i++) {
    const restored = new LocalAgentRunTracker({ storagePath });
    assert.equal(restored.get(runId)?.phase, 'completed');
    assert.equal(restored.turnResult(runId, 1)?.response, 'already committed');
  }
});

test('v1 UI data stays browsable, but is never presented as an exact result', t => {
  const { tracker, storagePath } = fixture(t);
  const id = tracker.start(task);
  const base = { ...tracker.get(id), turns: 3, response: 'unattributed slot', responsePreview: 'unattributed slot' };
  writeFileSync(storagePath, JSON.stringify({ version: 1, runs: [
    { ...base, runId: 'legacy-done', phase: 'completed' },
    { ...base, runId: 'legacy-active', phase: 'running' },
  ] }));
  const fresh = new LocalAgentRunTracker({ storagePath });
  assert.equal(fresh.get('legacy-done')?.response, 'unattributed slot');
  assert.equal(fresh.turnResult('legacy-done', 3), undefined);
  assert.equal(fresh.turnResult('legacy-active', 2), undefined);
  assert.deepEqual(fresh.turnResult('legacy-active', 3),
    { runId: 'legacy-active', turn: 3, status: 'killed', receipt: interrupted, error: 'Interrupted by DSH restart' });
  assert.equal(fresh.prepareResume('legacy-done', 'new')?.turn, 4);
  assert.equal(fresh.finish('legacy-done', { phase: 'completed', response: 'new exact answer' }, 4)?.response, 'new exact answer');
});

test('disk write/read failures are explicit; memory preserves the full answer until restart', t => {
  const { tracker, storagePath } = fixture(t);
  const runId = tracker.start(task);
  const dir = `${storagePath}.turns`;
  writeFileSync(dir, 'not a directory');
  const result = tracker.finish(runId, { phase: 'completed', response: 'full answer' });
  assert.match(result!.persistenceWarning!, /persist.*turn result/i);
  assert.deepEqual(tracker.turnResult(runId, 1), result);
  const fresh = new LocalAgentRunTracker({ storagePath });
  assert.equal(fresh.turnResult(runId, 1)?.response, undefined);
  assert.equal(fresh.turnResult(runId, 1)?.persistenceWarning, result!.persistenceWarning);
  assert.deepEqual(fresh.turnResult(runId, 1)?.receipt, result!.receipt);
  rmSync(dir);
  fresh.prepareResume(runId, 'retry');
  fresh.finish(runId, { phase: 'completed', response: 'second answer' });
  const path = join(dir, readdirSync(dir)[0]!, '2.json');
  writeFileSync(path, JSON.stringify({ runId: 'another', turn: 2, status: 'completed', response: 'wrong' }));
  const corrupt = new LocalAgentRunTracker({ storagePath }).turnResult(runId, 2);
  assert.match(corrupt!.persistenceWarning!, /read.*result/i);
  assert.equal(corrupt!.response, undefined);
});

test('index write failures are reported independently of successful sidecar writes', t => {
  const { tracker, storagePath } = fixture(t);
  const runId = tracker.start(task);
  rmSync(storagePath);
  mkdirSync(storagePath);
  const saved = tracker.finish(runId, { phase: 'completed', response: 'result' });
  assert.equal(saved?.response, 'result');
  assert.match(saved!.persistenceWarning!, /persist.*run index/i);
  assert.deepEqual(tracker.turnResult(runId, 1), saved);
});

test('turn and run eviction remove the associated persisted bodies', t => {
  const { tracker, storagePath } = fixture(t);
  const runId = tracker.start(task);
  for (let turn = 1; turn <= 33; turn++) {
    if (turn > 1) tracker.prepareResume(runId, String(turn));
    tracker.finish(runId, { phase: 'completed', response: String(turn) }, turn);
  }
  const dir = `${storagePath}.turns`;
  const runDir = readdirSync(dir)[0]!;
  assert.equal(readdirSync(join(dir, runDir)).length, 32);
  assert.equal(tracker.turnResult(runId, 1), undefined);
  const fresh = new LocalAgentRunTracker({ storagePath });
  assert.equal(fresh.turnResult(runId, 1), undefined);
  assert.equal(fresh.turnResult(runId, 2)?.response, '2');
  for (let n = 0; n < 40; n++) fresh.start(task);
  assert.equal(fresh.get(runId), undefined);
  assert.ok(!readdirSync(dir).includes(runDir));
});

test('the turn just committed remains retrievable even if all other runs are still live', () => {
  const tracker = new LocalAgentRunTracker();
  const runId = tracker.start(task);
  for (let i = 0; i < 40; i++) tracker.start(task);
  let notifiedResult: string | undefined;
  tracker.subscribe(event => {
    if (event.runId === runId && event.type === 'upsert') notifiedResult = tracker.turnResult(runId, 1)?.response;
  });
  assert.equal(tracker.finish(runId, { phase: 'completed', response: 'ready' })?.response, 'ready');
  assert.equal(notifiedResult, 'ready');
  assert.equal(tracker.turnResult(runId, 1)?.response, 'ready');
});

test('cancel route rejects invalid and stale turns without touching the new run, and accepts legacy callers', async () => {
  const tracker = new LocalAgentRunTracker();
  const runId = tracker.start(task);
  tracker.finish(runId, { phase: 'completed', response: 'done' }, 1);
  tracker.prepareResume(runId, 'new active turn');
  let cancels = 0;
  tracker.setCancel(runId, () => { cancels++; });
  const route = localAgentCancelRoute(tracker);
  const post = (data: object) => route.fetch(new Request('http://dsh.test/cancel', {
    method: 'POST', body: JSON.stringify({ runId, ...data }),
  }));
  const before = tracker.get(runId);
  for (const turn of [0, -1, 2.5, '2', null, 2 ** 53]) assert.equal((await post({ turn })).status, 400);
  const stale = await post({ turn: 1 });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).status, 'turn-mismatch');
  assert.equal(cancels, 0);
  assert.deepEqual(tracker.get(runId), before);
  assert.equal((await post({ turn: 2 })).status, 200);
  assert.equal(cancels, 1);
  tracker.finish(runId, { phase: 'killed' }, 2);
  tracker.prepareResume(runId, 'legacy client');
  tracker.setCancel(runId, () => { cancels++; });
  assert.equal((await post({})).status, 200);
  assert.equal(cancels, 2);
});

test('a reentrant cancel observer cannot redirect cancellation to the replacement turn', () => {
  const tracker = new LocalAgentRunTracker();
  const runId = tracker.start(task);
  const stopped: number[] = [];
  tracker.setCancel(runId, () => stopped.push(1));
  const off = tracker.subscribe(() => {
    off();
    tracker.finish(runId, { phase: 'completed' }, 1);
    tracker.prepareResume(runId, 'replacement');
    tracker.setCancel(runId, () => stopped.push(2));
  });
  assert.equal(tracker.cancel(runId, 'stop first', 1), 'requested');
  assert.equal(tracker.turnResult(runId, 1)?.status, 'killed');
  assert.equal(tracker.turnResult(runId, 1)?.receipt?.source, 'host_cancel');
  assert.deepEqual(stopped, [1]);
  assert.equal(tracker.get(runId)?.phase, 'running');
});

test('reports distinguish worker claims, missing checks and observed worktree paths', () => {
  const tracker = new LocalAgentRunTracker();
  for (const [change, expected, acceptance] of [
    [{}, 'report', 'pending_review'],
    [{ evidence: [] }, 'invalid_report', 'incomplete'],
    [{ changedFiles: ['invented.txt'] }, 'invalid_report', 'incomplete'],
    [{ outcome: 'blocked', gaps: ['Build unavailable'] }, 'report', 'incomplete'],
    [{ outcome: 'partial' }, 'invalid_report', 'incomplete'],
    [{ turn: 2 }, 'invalid_report', 'incomplete'],
    [{ acceptance: 'accepted' }, 'invalid_report', 'incomplete'],
  ] as const) {
    const runId = tracker.start({ ...task, requireTaskReport: true });
    tracker.updateMeta(runId, { evidence: { writeBoundary: 'worktree', approvalPolicy: 'auto', changedFiles: ['a.txt'] } });
    const report = { runId, turn: 1, outcome: 'completed', summary: 'Updated a.txt', changedFiles: ['a.txt'],
      evidence: ['Worker says check passed'], gaps: [], ...change };
    const response = '```task-report\n' + JSON.stringify(report) + '\n```';
    const result = tracker.finish(runId, { phase: 'completed', response }, 1)!;
    assert.equal(result.receipt?.delivery, expected);
    assert.equal(result.receipt?.acceptance, acceptance);
    assert.equal(result.status, 'completed');
    assert.equal(result.response, response);
  }
});

test('a checkpointed cancellation wins over a late committed answer during restart', t => {
  const { tracker, storagePath } = fixture(t);
  const runId = tracker.start({ ...task, readOnly: false, requireTaskReport: true });
  tracker.setCancel(runId, () => {});
  tracker.cancel(runId, 'stop', 1);
  const dir = join(storagePath + '.turns', createHash('sha256').update(runId).digest('hex'));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '1.json'), JSON.stringify({ runId, turn: 1, status: 'completed', response: 'late success' }));
  for (let i = 0; i < 2; i++) {
    const restored = new LocalAgentRunTracker({ storagePath });
    const result = restored.turnResult(runId, 1);
    assert.equal(result?.status, 'killed');
    assert.equal(result.receipt?.source, 'host_cancel');
    assert.equal(result.response, undefined);
    assert.equal(restored.get(runId)?.responsePreview, undefined);
  }
});
