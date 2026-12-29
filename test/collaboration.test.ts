import assert from 'node:assert/strict';
import test from 'node:test';
import { collaborationStores, collaborationTasks } from '../src/ui/store/collaboration.ts';
import { taskState } from '../src/ui/octopus-labels.ts';
import { manualMember, manualMergeBlockReason } from '../src/ui/worktree-state.ts';
import { zh, type Translate } from '../src/ui/settings-copy.ts';
import { worktreeFixtures } from './fixtures/worktree-ui.ts';

test('the overview moves only after the current panel is measured and returns on fold or unmount', () => {
  const key = {};
  const stores = collaborationStores(() => key, () => assert.fail('no sidebar should open'));
  const store = stores('a')!;
  const panel = {};
  const remove = store.attach('panel', panel);
  store.toggle();
  assert.equal(store.show(), true);
  assert.equal(store.get().visible, false);
  store.measure('panel', panel, true);
  assert.equal(store.get().visible, true);
  store.measure('panel', panel, false);
  assert.equal(store.get().visible, false);
  assert.equal(store.get().expanded, true);
  store.show('worker');
  store.measure('panel', panel, true);
  store.toggle();
  assert.equal(store.get().selected, 'worker');
  remove();
  assert.equal(store.get().selected, undefined);
  const next = {};
  store.attach('panel', next);
  store.show();
  store.measure('panel', panel, true);
  assert.equal(store.get().visible, false, 'ignore measurements from detached panels');
});

test('a folded panel can fall back to a tab without bouncing back, and sessions cannot inherit selection', () => {
  const bindings = new Map([['one', {}], ['two', {}]]);
  const opened: string[] = [];
  const stores = collaborationStores(id => bindings.get(id), id => { opened.push(id); return true; });
  assert.equal(stores('missing'), undefined);
  const a = stores('one')!;
  const panel = {}, tab = {};
  const release = a.attach('panel', panel);
  a.show('worker');
  a.measure('panel', panel, false);
  assert.deepEqual(opened, ['one']);
  release();
  const hide = a.attach('tab', tab);
  a.measure('tab', tab, true);
  a.attach('panel', {});
  a.show('different');
  assert.equal(a.get().target, 'tab');
  assert.equal(stores('one')!.get().selected, 'different');
  assert.equal(stores('two')!.get().selected, undefined);
  hide();
  assert.equal(a.get().visible, false);
  bindings.set('one', {});
  assert.notEqual(a.instance, stores('one')!.instance);
  assert.equal(a.show('stale'), false);
  assert.deepEqual(opened, ['one']);
});

test('one primary task state precedes receipt text and pending questions block review', () => {
  const { makeRun, makeWorktree } = worktreeFixtures({ directoryIdentity: '1/2' }, {
    receipt: { source: 'worker', delivery: 'answer', acceptance: 'not_requested', sideEffects: 'unknown' },
  });
  const t = ((key: keyof typeof zh) => zh[key]) as Translate;
  const question = makeRun({ pendingQuestion: { source: 'ask_coordinator', question: 'Retry?', askedAt: 1 } });
  assert.equal(manualMember(question), undefined);
  assert.equal(manualMergeBlockReason(question), 'pending_question');
  for (const [run, status, label] of [
    [question, 'waiting', '等总控回复'],
    [makeRun(), 'attention', '待验收'],
    [makeRun({ phase: 'failed' }), 'failed', '失败'],
    [makeRun({ phase: 'running', cancelRequested: true }), 'running', '停止中…'],
    [makeRun({ worktree: makeWorktree({ status: 'handed_off' }) }), 'inactive', '已交接'],
    [makeRun({ phase: 'killed' }), 'canceled', '已停止'],
    [makeRun({ worktree: undefined, readOnly: true }), 'done', '已返回'],
  ] as const) {
    assert.equal(taskState(run, t).status, status);
    assert.equal(taskState(run, t).label, label);
  }
});

test('acknowledged results remain beside active tasks until the next human prompt', () => {
  const { makeRun } = worktreeFixtures({}, { worktree: undefined, readOnly: true });
  const finished = makeRun({ turns: 2, startedAt: 100, finishedAt: 2000 });
  const live = makeRun({ runId: 'live', phase: 'running', finishedAt: undefined });
  const waiting = makeRun({ runId: 'waiting', resultPendingTurn: 1 });
  const history = makeRun({ runId: 'old', finishedAt: 1200, updatedAt: 4000 });
  const list = [finished, live, history, waiting];
  assert.deepEqual(collaborationTasks(list, 'sess-1', 1500).runs, [live, waiting, finished]);
  assert.deepEqual(collaborationTasks(list, 'sess-1', 2100).runs, [live, waiting]);
  assert.deepEqual(collaborationTasks(list, 'sess-1', undefined).runs, [live, waiting]);
  assert.deepEqual(collaborationTasks([finished], 'sess-1', 1500), { runs: [finished], latest: 2000, recap: true });
  assert.equal(collaborationTasks(list, 'sess-1', 1500).recap, false);
  assert.deepEqual(collaborationTasks([finished], 'sess-1', 2100).runs, []);
});

test('dismissal affects only displayed completions, never a new turn or outstanding work', () => {
  const key = {};
  const store = collaborationStores(() => key, () => false)('sess-1')!;
  const { makeRun } = worktreeFixtures({}, { readOnly: true, worktree: undefined });
  const run = makeRun();
  store.toggle();
  store.dismiss(run.finishedAt!);
  store.reset();
  assert.equal(store.get().expanded, false);
  const project = (item: typeof run) => collaborationTasks([item], store.sessionId, 1000, store.get().hiddenThrough).runs.length;
  assert.equal(project({ ...run, updatedAt: 9999 }), 0);
  assert.equal(project({ ...run, turns: 2, finishedAt: 2001 }), 1);
  assert.equal(project({ ...run, phase: 'running' }), 1);
  assert.equal(project({ ...run, pendingQuestion: { question: 'Retry?', askedAt: 1500, source: 'ask_coordinator' } }), 1);
});

test('recap excludes unrelated, archived, inaccessible or transferred results', () => {
  const { makeRun, makeWorktree } = worktreeFixtures({}, { worktree: undefined, readOnly: true });
  const items = [makeRun({ sessionId: 'other' }), makeRun({ sessionArchived: true }),
    makeRun({ resumeBlocked: 'owner_mismatch' }), makeRun({ finishedAt: undefined }),
    makeRun({ worktree: makeWorktree({ status: 'handed_off' }) })];
  assert.deepEqual(collaborationTasks(items, 'sess-1', 1000).runs, []);
  const review = makeRun({ worktree: makeWorktree(), readOnly: false });
  assert.deepEqual(collaborationTasks([review], 'sess-1', 3000, 4000).runs, [review]);
});
