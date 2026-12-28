import { LocalAgentTurnHistory } from '../src/adapter/dsh/local-agent-turn-history.ts';
import { runDetailPath } from './run-store-fixture.ts';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { localAgentCancelRoute, localAgentStreamRoute } from '../src/adapter/dsh/local-agent-run-routes.ts';

const missing = { source: 'worker', delivery: 'missing', acceptance: 'not_requested', sideEffects: 'unknown' };
const answer = { ...missing, delivery: 'answer' };
const failed = { ...missing, source: 'host' };
const interrupted = { ...missing, source: 'host_restart' };
const task = { category: 'scout', description: 'test', background: true, readOnly: true, sessionId: 'owner' };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-turns-'));
  const storagePath = join(dir, 'runs.json');
  const tracker = new LocalAgentRunTracker({ storagePath });
  t.after(() => { tracker.flushToDisk(); rmSync(dir, { recursive: true, force: true }); });
  return { storagePath, tracker };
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

test('volatile and disk-backed reads share immutable history and isolate merge updates', t => {
  const { storagePath } = fixture(t);
  for (const path of [undefined, storagePath]) {
    const history = new LocalAgentTurnHistory('demo', path);
    const receipt = { ...answer } as const;
    history.save({ runId: 'demo', turn: 1, status: 'completed', response: 'answer', receipt });
    const first = history.get(1)!;
    assert.equal(history.get(1), first);
    assert.equal(Reflect.set(first, 'response', 'changed'), false);
    assert.equal(Reflect.set(first.receipt!, 'delivery', 'missing'), false);
    assert.ok(!Object.isFrozen(receipt));
    const reviewGaps = ['original'];
    history.recordMerge({ turn: 1, status: 'needs_attention', reviewGaps });
    reviewGaps.push('caller mutation');
    const merged = history.get(1)!;
    assert.equal(merged.receipt, first.receipt);
    assert.equal(first.agentMerge, undefined);
    assert.throws(() => merged.agentMerge!.reviewGaps!.push('changed'), TypeError);
    assert.deepEqual(history.get(1)?.agentMerge?.reviewGaps, ['original']);
    assert.equal(history.get(1)?.response, 'answer');
    assert.deepEqual(history.get(1)?.receipt, answer);
  }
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
  assert.ok(!readFileSync(runDetailPath(storagePath, runId), 'utf8').includes(tail));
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
  const runId = tracker.start({ ...task, notifyCoordinator: true });
  const inFlightShard = readFileSync(runDetailPath(storagePath, runId));
  tracker.finish(runId, { phase: 'completed', response: 'already committed' }, 1);
  writeFileSync(runDetailPath(storagePath, runId), inFlightShard);
  for (let i = 0; i < 2; i++) {
    const restored = new LocalAgentRunTracker({ storagePath });
    assert.equal(restored.get(runId)?.phase, 'completed');
    assert.equal(restored.listWorkingSet(task.sessionId)[0]?.resultPendingTurn, 1);
    assert.equal(restored.turnResult(runId, 1)?.response, 'already committed');
  }
});

test('v1 UI data stays browsable, but is never presented as an exact result', t => {
  const { tracker, storagePath } = fixture(t);
  const id = tracker.start(task);
  const base = { ...tracker.get(id), turns: 3, response: 'unattributed slot', responsePreview: 'unattributed slot' };
  writeFileSync(storagePath, JSON.stringify({ version: 1, runs: [
    { ...base, runId: 'legacy-done', phase: 'completed', threadId: 'original' },
    { ...base, runId: 'legacy-unbound', phase: 'completed' },
    { ...base, runId: 'legacy-active', phase: 'running' },
  ] }));
  const fresh = new LocalAgentRunTracker({ storagePath });
  assert.equal(fresh.get('legacy-done')?.response, 'unattributed slot');
  assert.equal(fresh.turnResult('legacy-done', 3), undefined);
  assert.equal(fresh.turnResult('legacy-active', 2), undefined);
  assert.deepEqual(fresh.turnResult('legacy-active', 3),
    { runId: 'legacy-active', turn: 3, status: 'killed', receipt: interrupted, error: 'Interrupted by DSH restart' });
  assert.equal(fresh.prepareResume('legacy-unbound', 'new'), undefined);
  assert.equal(fresh.prepareResume('legacy-active', 'new'), undefined);
  assert.ok(fresh.requiresOriginalThread('legacy-done'));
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
  rmSync(storagePath, { recursive: true });
  tracker.flushToDisk();
  const restored = new LocalAgentRunTracker({ storagePath });
  assert.equal(restored.turnResult(runId, 1)?.response, 'result');
  assert.equal(restored.turnResult(runId, 1)?.persistenceWarning, undefined);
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
  const bytes = readdirSync(join(dir, runDir)).reduce((sum, name) => sum + statSync(join(dir, runDir, name)).size, 0);
  assert.equal(tracker.sessions()[0]?.turnsBytes, bytes);
  assert.equal(tracker.turnResult(runId, 1), undefined);
  const fresh = new LocalAgentRunTracker({ storagePath });
  assert.equal(fresh.turnResult(runId, 1), undefined);
  assert.equal(fresh.turnResult(runId, 2)?.response, '2');
  assert.equal(fresh.sessions()[0]?.turnsBytes, bytes);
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

test('stream flushes replace only the dirty detail file and recover the latest event and transcript', async t => {
  const { tracker, storagePath } = fixture(t);
  const idle = tracker.start(task);
  tracker.finish(idle, { phase: 'completed', response: 'retained answer' });
  const live = tracker.start(task);
  const idlePath = runDetailPath(storagePath, idle);
  const initial = runDetailPath(storagePath, live);
  utimesSync(idlePath, 1000, 1000);
  tracker.upsertTranscript(live, {
    id: 'message', kind: 'message', startedAt: 1, updatedAt: 2, text: 'in progress', streaming: true,
  });
  tracker.appendEvent(live, 'message', 'latest event');
  const serialize = t.mock.method(LocalAgentTurnHistory.prototype, 'index');
  await t.waitFor(() => assert.notEqual(runDetailPath(storagePath, live), initial));
  assert.equal(tracker.sessions().find(row => row.runId === live)?.runBytes, statSync(runDetailPath(storagePath, live)).size);
  assert.equal(serialize.mock.callCount(), 1);
  serialize.mock.restore();
  assert.equal(runDetailPath(storagePath, idle), idlePath);
  assert.equal(statSync(idlePath).mtimeMs, 1_000_000);
  if (process.platform !== 'win32') {
    assert.equal(statSync(storagePath).mode & 0o777, 0o600);
    assert.equal(statSync(idlePath).mode & 0o777, 0o600);
    assert.equal(statSync(storagePath + '.runs').mode & 0o777, 0o700);
  }
  await t.waitFor(() => assert.equal(readdirSync(storagePath + '.runs').length, 2));
  const before = statSync(storagePath, { bigint: true });
  tracker.flushToDisk();
  assert.equal(statSync(storagePath, { bigint: true }).ino, before.ino);
  const fresh = new LocalAgentRunTracker({ storagePath });
  assert.equal(fresh.turnResult(idle, 1)?.response, 'retained answer');
  assert.equal(fresh.turnResult(live, 1)?.status, 'killed');
  assert.equal(fresh.get(live)?.events.at(-1)?.summary, 'latest event');
  assert.ok(fresh.get(live)?.transcript?.some(item => item.kind === 'message' && item.text === 'in progress' && !item.streaming));
  assert.equal(runDetailPath(storagePath, idle), idlePath);
});

test('failed v2 migration preserves the old index and canonical answers through deletion and retry', t => {
  const { storagePath } = fixture(t);
  const memory = new LocalAgentRunTracker();
  const baseId = memory.start(task);
  memory.finish(baseId, { phase: 'completed' });
  const base = memory.get(baseId)!;
  const ids = ['../../legacy-run', '__proto__'] as const;
  const bodyPath = (id: string) => join(storagePath + '.turns', createHash('sha256').update(id).digest('hex'));
  for (const runId of ids) {
    mkdirSync(bodyPath(runId), { recursive: true });
    writeFileSync(join(bodyPath(runId), '1.json'), JSON.stringify({ runId, turn: 1, status: 'completed', response: runId }));
  }
  const legacy = JSON.stringify({ version: 2, runs: ids.map(runId => ({ ...base, runId })),
    turnIndex: Object.fromEntries(ids.map(id => [id, [{ turn: 1, status: 'completed' }]])) });
  writeFileSync(storagePath, legacy);
  writeFileSync(storagePath + '.runs', 'blocked');
  const fresh = new LocalAgentRunTracker({ storagePath });
  const [removed, retained] = ids;
  assert.equal(fresh.turnResult(removed, 1)?.response, removed);
  assert.throws(() => fresh.delete(removed), /Invalid run detail directory/);
  assert.equal(fresh.turnResult(removed, 1)?.response, removed);
  assert.equal(readFileSync(storagePath, 'utf8'), legacy);
  assert.equal(new LocalAgentRunTracker({ storagePath }).turnResult(removed, 1)?.response, removed);
  rmSync(storagePath + '.runs');
  assert.equal(fresh.delete(removed), true);
  fresh.flushToDisk();
  const restored = new LocalAgentRunTracker({ storagePath });
  assert.equal(restored.get(removed), undefined);
  assert.equal(restored.turnResult(retained, 1)?.response, retained);
  assert.equal(restored.turnResult(retained, 1)?.persistenceWarning, undefined);
  assert.deepEqual(readdirSync(storagePath + '.turns'), [createHash('sha256').update(retained).digest('hex')]);
  assert.equal(readdirSync(storagePath + '.runs').length, 1);
});

test('flush retries failed canonical turn writes with the original full response', t => {
  const { storagePath, tracker } = fixture(t);
  const id = tracker.start(task);
  writeFileSync(storagePath + '.turns', 'blocked');
  const response = 'long answer '.repeat(10_000);
  assert.ok(tracker.finish(id, { phase: 'completed', response })?.persistenceWarning);
  assert.equal(tracker.sessions()[0]?.turnsBytes, 0);
  const beforeRetry = readFileSync(runDetailPath(storagePath, id));
  rmSync(storagePath + '.turns');
  tracker.flushToDisk();
  // Restart between the canonical rename and publication of the cleared warning.
  const dir = storagePath + '.turns';
  assert.equal(tracker.sessions()[0]?.turnsBytes, statSync(join(dir, readdirSync(dir)[0]!, '1.json')).size);
  writeFileSync(runDetailPath(storagePath, id), beforeRetry);
  const result = new LocalAgentRunTracker({ storagePath }).turnResult(id, 1);
  assert.equal(result?.response, response);
  assert.equal(result?.persistenceWarning, undefined);
});

test('handoff publishes both owners together and a failed shard leaves the prior owner readable', t => {
  const { storagePath, tracker } = fixture(t);
  const worktree = { path: '/tree', repoRoot: '/repo', branch: 'task', baseBranch: 'main', baseCommit: 'abc', status: 'active' as const };
  const owner = tracker.start({ ...task, worktree });
  tracker.finish(owner, { phase: 'completed', response: 'handoff ready' });
  const oldManifest = readFileSync(storagePath, 'utf8');
  const index = LocalAgentTurnHistory.prototype.index;
  let writes = 0;
  const fault = t.mock.method(LocalAgentTurnHistory.prototype, 'index', function (this: LocalAgentTurnHistory) {
    if (++writes === 2) throw new Error('second shard unavailable');
    return index.call(this);
  });
  assert.throws(() => tracker.start({ ...task, worktree, handoffFromRunId: owner }), /persist the run index/);
  fault.mock.restore();
  assert.equal(readFileSync(storagePath, 'utf8'), oldManifest);
  assert.equal(readdirSync(storagePath + '.runs').length, 1);
  const fresh = new LocalAgentRunTracker({ storagePath });
  assert.equal(fresh.list().length, 1);
  assert.equal(fresh.get(owner)?.worktree?.status, 'active');
  assert.equal(fresh.turnResult(owner, 1)?.response, 'handoff ready');
  const child = tracker.start({ ...task, worktree, handoffFromRunId: owner });
  const restored = new LocalAgentRunTracker({ storagePath });
  assert.equal(restored.get(owner)?.worktree?.handedOffToRunId, child);
  assert.equal(restored.get(child)?.worktree?.status, 'active');
});

test('migration recovers an exact committed v2 turn with a stale running index', t => {
  const { storagePath, tracker } = fixture(t);
  const runId = tracker.start(task);
  const live = tracker.get(runId);
  tracker.finish(runId, { phase: 'completed', response: 'committed before migration' });
  writeFileSync(storagePath, JSON.stringify({ version: 2, runs: [live], turnIndex: {} }));
  for (let restart = 0; restart < 2; restart++) {
    const fresh = new LocalAgentRunTracker({ storagePath });
    assert.equal(fresh.get(runId)?.phase, 'completed');
    assert.equal(fresh.turnResult(runId, 1)?.response, 'committed before migration');
  }
});

function longTranscript(tracker: LocalAgentRunTracker, id: string) {
  for (let i = 0; i < 12; i++) {
    tracker.upsertTranscript(id, { id: 'm' + i, kind: 'message', text: String(i).repeat(9000), startedAt: i, updatedAt: i });
    if (i === 4) tracker.upsertTranscript(id, { id: 'note', kind: 'status', title: 'preserve order', at: i });
  }
}

test('large stream checkpoints reuse the stable block, invalidate early replacements and recover interruptions', async t => {
  const { storagePath, tracker } = fixture(t);
  const id = tracker.start(task);
  longTranscript(tracker, id);
  tracker.flushToDisk();
  const manifest = () => JSON.parse(readFileSync(storagePath, 'utf8'));
  const block = () => join(storagePath + '.runs', manifest().runs[0].block);
  const first = block();
  const initial = runDetailPath(storagePath, id);
  assert.equal(manifest().version, 4);
  assert.ok(statSync(first).size > 65536);
  tracker.upsertTranscript(id, { id: 'tail', kind: 'message', text: 'delta', streaming: true, startedAt: 12, updatedAt: 12 });
  await t.waitFor(() => assert.notEqual(runDetailPath(storagePath, id), initial));
  assert.equal(block(), first);
  assert.equal(tracker.sessions()[0]!.runBytes, statSync(first).size + statSync(runDetailPath(storagePath, id)).size);
  tracker.upsertTranscript(id, { id: 'm1', kind: 'message', text: 'edited', startedAt: 1, updatedAt: 15 });
  tracker.flushToDisk();
  assert.notEqual(block(), first);
  assert.equal(statSync(first, { throwIfNoEntry: false }), undefined);
  const restored = new LocalAgentRunTracker({ storagePath });
  const run = restored.get(id)!;
  assert.equal(run.phase, 'killed');
  assert.ok(run.transcript!.some(row => row.kind === 'message' && row.text === 'edited'));
  assert.ok(run.transcript!.some(row => row.id === 'tail' && !row.streaming));
  assert.equal(run.transcript!.findIndex(row => row.id === 'note'), run.transcript!.findIndex(row => row.id === 'm4') + 1);
});

test('deferred transcript survives metadata edits, cold storage, rollback and explicit deletion', async t => {
  const { LocalAgentRunStore } = await import('../src/adapter/dsh/local-agent-run-store.ts');
  const { storagePath, tracker } = fixture(t);
  const id = tracker.start({ ...task, agent: 'codex', prompt: 'run' });
  longTranscript(tracker, id);
  tracker.finish(id, { phase: 'completed', response: 'done', threadId: 'thread' });
  const check = t.mock.method(LocalAgentRunStore.prototype, 'restoreTranscript');
  const restored = new LocalAgentRunTracker({ storagePath });
  await restored.editSession(id, 1, async () => ({ title: 'new', result: undefined }));
  assert.equal(restored.list()[0]!.sessionTitle, 'new');
  assert.equal(restored.turnResult(id, 1)?.response, 'done');
  assert.equal(check.mock.callCount(), 0);
  const before = restored.get(id)!.transcript!;
  assert.equal(check.mock.callCount(), 1);
  assert.equal(before.filter(row => row.kind === 'message').length, 13);
  for (let i = 0; i < 40; i++) restored.finish(restored.start(task), { phase: 'completed' });
  assert.equal(restored.get(id), undefined);
  const store = new LocalAgentRunStore(storagePath);
  store.inlineTranscriptBlocks(store.load().runs);
  assert.equal(JSON.parse(readFileSync(storagePath, 'utf8')).version, 3);
  const after = new LocalAgentRunTracker({ storagePath });
  after.openSession(id);
  assert.deepEqual(after.get(id)!.transcript, before);
  const bytes = after.sessions().find(row => row.runId === id)!.storageBytes;
  const { batch } = await after.batchEditSessions('batchForget', [{ runId: id, turn: 1 }]);
  assert.equal(batch.freedBytes, bytes);
  assert.equal(after.get(id), undefined);
});

test('unavailable display block protects its manifest references and leaves unrelated history readable', t => {
  const { storagePath, tracker } = fixture(t);
  const id = tracker.start(task);
  longTranscript(tracker, id);
  tracker.finish(id, { phase: 'completed', response: 'answer' });
  const other = tracker.start(task);
  tracker.finish(other, { phase: 'completed', response: 'other' });
  const row = JSON.parse(readFileSync(storagePath, 'utf8')).runs.find(row => row.runId === id);
  rmSync(join(storagePath + '.runs', row.block));
  const restored = new LocalAgentRunTracker({ storagePath });
  assert.equal(restored.worktreeInventory().incomplete, true);
  assert.equal(restored.turnResult(other, 1)!.response, 'other');
  restored.start(task);
  assert.deepEqual(JSON.parse(readFileSync(storagePath, 'utf8')).runs.find(item => item.runId === id), row);
});

test('explicit archived references read a shard once, skip failed turns and never cross owners', async t => {
  const { LocalAgentRunStore } = await import('../src/adapter/dsh/local-agent-run-store.ts');
  const { bindTurnDelegatedContext } = await import('../src/adapter/dsh/delegation-context.ts');
  const { SessionContextStore } = await import('../src/adapter/dsh/session-context-store.ts');
  const { tracker } = fixture(t);
  const id = tracker.start({ ...task, agent: 'codex', prompt: 'initial' });
  tracker.finish(id, { phase: 'completed', response: 'one', threadId: 'thread' });
  for (let i = 2; i <= 8; i++) {
    assert.equal(tracker.prepareResume(id, 'next')!.turn, i);
    tracker.finish(id, { phase: 'failed', error: 'failed' });
  }
  for (let i = 0; i < 40; i++) tracker.finish(tracker.start(task), { phase: 'completed' });
  assert.equal(tracker.get(id), undefined);
  const read = t.mock.method(LocalAgentRunStore.prototype, 'readSession');
  const body = t.mock.method(LocalAgentTurnHistory.prototype, 'get');
  const lookup = (owner: string, turn?: number) => bindTurnDelegatedContext(owner, tracker, new SessionContextStore(),
    { contextFromRuns: [{ runId: id, turn }, { runId: id, turn: 1 }], includeDirectory: false });
  assert.throws(() => lookup('someone-else'), /not found/);
  assert.equal(read.mock.callCount(), 0);
  assert.equal(lookup('owner').runs[0]!.response, 'one');
  assert.equal(read.mock.callCount(), 1);
  assert.ok(body.mock.calls.every(call => call.arguments[0] === 1));
  assert.throws(() => lookup('owner', 7), /no completed result/);
});
