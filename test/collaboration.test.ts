import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canDismissFailedRun,
  collaborationStores,
  collaborationTasks,
  observeSessionWorkingSet,
  shouldAutoHideFailedRun,
  type CollaborationBinding,
  type FailedDismissalStorage,
} from '../src/ui/store/collaboration.ts';
import { taskState } from '../src/ui/octopus-labels.ts';
import { manualMember, manualMergeBlockReason } from '../src/ui/worktree-state.ts';
import { zh, type Translate } from '../src/ui/settings-copy.ts';
import { worktreeFixtures } from './fixtures/worktree-ui.ts';

function memoryStorage(initial: Record<string, string> = {}): FailedDismissalStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, value); },
  };
}

function promptFixture(initial: number | null = null) {
  let snapshot: { lastPromptAt: number | null } = { lastPromptAt: initial };
  const listeners = new Set<() => void>();
  return {
    source: {
      getSnapshot: () => snapshot,
      subscribe(listener: () => void) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
    set(lastPromptAt: number | null) {
      snapshot = { lastPromptAt };
      for (const listener of listeners) listener();
    },
    emitSame() {
      snapshot = { ...snapshot };
      for (const listener of listeners) listener();
    },
    size: () => listeners.size,
  };
}

function bindingWithPrompt(source: ReturnType<typeof promptFixture>['source']): CollaborationBinding {
  return { session: { projections: { faceOf: () => source } } };
}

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

test('canDismissFailedRun permits settled failed turns with changes while blocking active or owed work', () => {
  const { makeRun, makeWorktree } = worktreeFixtures({ directoryIdentity: '1/2' }, {});
  assert.equal(canDismissFailedRun(makeRun({ phase: 'failed' })), true);
  assert.equal(canDismissFailedRun(makeRun({
    phase: 'failed',
    worktree: makeWorktree({ reconcileState: 'pending_changes' }),
    evidence: { changedFiles: ['src/app.ts'] },
  })), true);
  assert.equal(canDismissFailedRun(makeRun({ phase: 'failed', resultPendingTurn: 1 })), true);
  assert.equal(canDismissFailedRun(makeRun({ phase: 'failed', deliveryGroup: 'batch-1' })), true);

  for (const run of [
    makeRun({ phase: 'running' }),
    makeRun({ phase: 'selecting' }),
    makeRun({ phase: 'reviewing' }),
    makeRun({ phase: 'completed' }),
    makeRun({ phase: 'killed' }),
    makeRun({ phase: 'failed', sessionArchived: true }),
    makeRun({ phase: 'failed', queuedPrompts: [{ id: 'q1', prompt: 'retry', createdAt: 1 }] }),
    makeRun({ phase: 'failed', pendingQuestion: { source: 'ask_coordinator', question: 'Retry?', askedAt: 1 } }),
    makeRun({ phase: 'failed', returnedFromRunId: 'child-1' }),
    makeRun({ phase: 'failed', worktree: makeWorktree({ mergeCommit: 'abc1234' }) }),
    makeRun({ phase: 'failed', worktree: makeWorktree({ agentMerge: { status: 'pending', stage: 'merging', commit: 'abc1234' } as never }) }),
    makeRun({ phase: 'failed', worktree: makeWorktree({ status: 'handed_off' }) }),
    makeRun({ phase: 'failed', worktree: makeWorktree({ handedOffToRunId: 'next-1' }) }),
  ]) {
    assert.equal(canDismissFailedRun(run), false, `expected non-dismissible: ${JSON.stringify({ phase: run.phase, runId: run.runId })}`);
  }
});

test('manual failed dismissal updates view, survives reset/refresh, isolates sessions, and reappears on rerun', () => {
  const storage = memoryStorage();
  const bindings = new Map<string, CollaborationBinding>([['sess-1', {}], ['sess-2', {}]]);
  const stores = collaborationStores(id => bindings.get(id), () => false, { storage });
  const store1 = stores('sess-1')!;
  const store2 = stores('sess-2')!;
  const { makeRun, makeWorktree } = worktreeFixtures({ directoryIdentity: '1/2' }, {});

  const review = makeRun({ runId: 'codex-review', phase: 'completed' });
  const failA = makeRun({ runId: 'agy-fail-1', phase: 'failed', worktree: makeWorktree({ reconcileState: 'pending_changes' }) });
  const failB = makeRun({ runId: 'agy-fail-2', phase: 'failed', worktree: makeWorktree({ reconcileState: undefined }) });
  const otherSessionFail = makeRun({ runId: 'agy-fail-1', sessionId: 'sess-2', phase: 'failed' });
  const all = [review, failA, failB, otherSessionFail];

  assert.deepEqual(store1.tasks(all, 1500).runs.map(r => r.runId), ['codex-review', 'agy-fail-1', 'agy-fail-2']);

  let notifications = 0;
  store1.subscribe(() => { notifications++; });
  store1.toggle();
  const beforeDismissView = store1.get();
  const beforeNotifications = notifications;

  // Mixed list: only dismissible failed runs in sess-1 are hidden; review and sess-2 stay untouched.
  store1.dismissFailed([review, failA, failB, otherSessionFail]);
  assert.equal(notifications, beforeNotifications + 1);
  assert.notEqual(store1.get(), beforeDismissView);
  assert.equal(store1.get().expanded, true);
  assert.deepEqual(store1.tasks(all, 1500).runs.map(r => r.runId), ['codex-review']);
  assert.deepEqual(store2.tasks(all, 1500).runs.map(r => r.runId), ['agy-fail-1']);

  // Repeating dismissal for the same turn is a no-op.
  const viewAfterDismiss = store1.get();
  store1.dismissFailed([failA, review]);
  assert.equal(store1.get(), viewAfterDismiss);
  assert.equal(notifications, beforeNotifications + 1);

  // reset() and recap dismiss() must never wipe manual failed dismissals.
  store1.reset();
  assert.equal(store1.get().expanded, false);
  assert.deepEqual(store1.tasks([failA, failB], 1500).runs, []);
  store1.dismiss(2000);
  assert.deepEqual(store1.tasks([failA, failB], 1500).runs, []);

  // Re-initializing stores with the same storage simulates page refresh: dismissed failed turns stay hidden.
  const reloaded = collaborationStores(id => bindings.get(id), () => false, { storage })('sess-1')!;
  assert.deepEqual(reloaded.tasks(all, 1500).runs.map(r => r.runId), ['codex-review']);
  assert.deepEqual(reloaded.tasks([{ ...failA, updatedAt: 9999 }], 1500).runs, []);

  // Re-running (live phase, next turn, new finishedAt, or new pending work) brings the run back.
  assert.equal(reloaded.tasks([{ ...failA, phase: 'running', finishedAt: undefined }], 1500).runs.length, 1);
  assert.equal(reloaded.tasks([{ ...failA, turns: 2, finishedAt: 2500 }], 1500).runs.length, 1);
  assert.equal(reloaded.tasks([{ ...failA, finishedAt: 2500 }], 1500).runs.length, 1);
  assert.equal(reloaded.tasks([{ ...failA, queuedPrompts: [{ id: 'q', prompt: 'go', createdAt: 1 }] }], 1500).runs.length, 1);

  // Dismissing the currently selected failed run clears selection; stale binding cannot mutate state.
  const selectedFail = makeRun({ runId: 'agy-fail-3', phase: 'failed' });
  const panel = {};
  reloaded.attach('panel', panel);
  reloaded.show(selectedFail.runId);
  reloaded.measure('panel', panel, true);
  reloaded.dismissFailed([selectedFail]);
  assert.equal(reloaded.get().selected, undefined);
  assert.equal(reloaded.get().visible, false);

  bindings.set('sess-1', {});
  const reboundFail = makeRun({ runId: 'agy-fail-4', phase: 'failed' });
  reloaded.dismissFailed([reboundFail]);
  const fresh = collaborationStores(id => bindings.get(id), () => false, { storage })('sess-1')!;
  assert.equal(fresh.tasks([reboundFail], 1500).runs.length, 1);
});

test('auto-collapse hides only confirmed-empty obligation-free failed runs on the next user prompt', () => {
  const { makeRun, makeWorktree } = worktreeFixtures({ directoryIdentity: '1/2' }, {});
  const cleanActive = makeRun({
    runId: 'clean-active',
    phase: 'failed',
    finishedAt: 2000,
    worktree: makeWorktree({ status: 'active', reconcileState: 'empty', reconciledAt: 2050 }),
    receipt: { source: 'worker', delivery: 'missing', acceptance: 'incomplete', sideEffects: 'unknown' },
  });

  // Current turn: kept visible. Missing prompt timestamp: kept visible.
  assert.equal(shouldAutoHideFailedRun(cleanActive, 1500), false);
  assert.equal(shouldAutoHideFailedRun(cleanActive, 2000), false);
  assert.equal(shouldAutoHideFailedRun(cleanActive, null), false);
  assert.equal(shouldAutoHideFailedRun(cleanActive, undefined), false);
  assert.deepEqual(collaborationTasks([cleanActive], 'sess-1', 1500).runs, [cleanActive]);

  // Next user prompt: real positive case auto-hides.
  assert.equal(shouldAutoHideFailedRun(cleanActive, 2500), true);
  assert.deepEqual(collaborationTasks([cleanActive], 'sess-1', 2500).runs, []);

  // Re-run in the new turn reappears.
  assert.equal(collaborationTasks([{ ...cleanActive, turns: 2, finishedAt: 2600, worktree: makeWorktree({ status: 'active', reconcileState: 'empty', reconciledAt: 2650 }) }], 'sess-1', 2500).runs.length, 1);

  // Unknown, changed, missing/stale-reconciled, recovery-artifact, or obligation-bearing failures must never auto-hide.
  const backupSync = {
    head: '1'.repeat(40),
    commit: '2'.repeat(40),
    checkout: '/repo',
    identity: '1/2',
    files: [{ path: 'src/a.ts', before: { blob: '3'.repeat(40), mode: '100644' as const }, index: null, after: null, target: null, result: 'merged' as const }],
  };
  const kept = [
    makeRun({ runId: 'unreconciled', phase: 'failed', finishedAt: 2000, worktree: makeWorktree({ status: 'active', reconcileState: undefined }) }),
    makeRun({ runId: 'missing-reconciled-at', phase: 'failed', finishedAt: 2000, worktree: makeWorktree({ status: 'active', reconcileState: 'empty', reconciledAt: undefined }) }),
    makeRun({ runId: 'pending-changes', phase: 'failed', finishedAt: 2000, worktree: makeWorktree({ status: 'active', reconcileState: 'pending_changes', reconciledAt: 2050 }) }),
    makeRun({ runId: 'diverged', phase: 'failed', finishedAt: 2000, worktree: makeWorktree({ status: 'active', reconcileState: 'diverged', reconciledAt: 2050 }) }),
    makeRun({ runId: 'missing-tree', phase: 'failed', finishedAt: 2000, worktree: makeWorktree({ status: 'active', reconcileState: 'missing', reconciledAt: 2050 }) }),
    makeRun({ runId: 'stale-empty', phase: 'failed', turns: 2, finishedAt: 3000, worktree: makeWorktree({ status: 'active', reconcileState: 'empty', reconciledAt: 2050 }) }),
    makeRun({ runId: 'checkout-backup', phase: 'failed', finishedAt: 2000, worktree: makeWorktree({ status: 'discarded', reconcileState: 'empty', agentMerge: { status: 'merged', turn: 1, stage: 'complete', checkoutSync: backupSync } }) }),
    makeRun({ runId: 'partial-cleanup', phase: 'failed', finishedAt: 2000, worktree: makeWorktree({ status: 'active', reconcileState: 'empty', reconciledAt: 2050, agentMerge: { status: 'needs_attention', turn: 1, cleanup: 'partial' } }) }),
    makeRun({ runId: 'pending-review', phase: 'failed', finishedAt: 2000, worktree: makeWorktree({ status: 'active', reconcileState: 'empty', reconciledAt: 2050 }), receipt: { source: 'worker', delivery: 'report', acceptance: 'pending_review', sideEffects: 'unknown' } }),
    makeRun({ runId: 'evidence-files', phase: 'failed', finishedAt: 2000, worktree: makeWorktree({ status: 'active', reconcileState: 'empty', reconciledAt: 2050 }), evidence: { changedFiles: ['a.ts'] } }),
    makeRun({ runId: 'evidence-truncated', phase: 'failed', finishedAt: 2000, worktree: makeWorktree({ status: 'active', reconcileState: 'empty', reconciledAt: 2050 }), evidence: { changedFilesTruncated: true } }),
    makeRun({ runId: 'pending-coord', phase: 'failed', finishedAt: 2000, resultPendingTurn: 1, worktree: makeWorktree({ status: 'active', reconcileState: 'empty', reconciledAt: 2050 }) }),
    makeRun({ runId: 'delivery-member', phase: 'failed', finishedAt: 2000, deliveryGroup: 'grp-1', worktree: makeWorktree({ status: 'active', reconcileState: 'empty', reconciledAt: 2050 }) }),
    makeRun({ runId: 'queued', phase: 'failed', finishedAt: 2000, queuedPrompts: [{ id: 'q1', prompt: 'again', createdAt: 2100 }], worktree: makeWorktree({ status: 'active', reconcileState: 'empty', reconciledAt: 2050 }) }),
    makeRun({ runId: 'question', phase: 'failed', finishedAt: 2000, pendingQuestion: { source: 'ask_coordinator', question: 'Continue?', askedAt: 2000 }, worktree: makeWorktree({ status: 'active', reconcileState: 'empty', reconciledAt: 2050 }) }),
    makeRun({ runId: 'no-finish', phase: 'failed', finishedAt: undefined, worktree: makeWorktree({ status: 'active', reconcileState: 'empty', reconciledAt: 2050 }) }),
    makeRun({ runId: 'direct-write', phase: 'failed', finishedAt: 2000, readOnly: false, worktree: undefined, evidence: { changedFiles: ['b.ts'] } }),
  ];
  for (const run of kept) {
    assert.equal(shouldAutoHideFailedRun(run, 5000), false, `should keep ${run.runId}`);
  }
  const activeKept = kept.filter(r => r.runId !== 'checkout-backup');
  assert.deepEqual(collaborationTasks(activeKept, 'sess-1', 5000).runs.map(r => r.runId), activeKept.map(r => r.runId));
});

test('sidebar activity projection refreshes immediately on manual dismiss, next prompt, and session rebind', () => {
  const storage = memoryStorage();
  const prompt1 = promptFixture(1500);
  const prompt2 = promptFixture(1500);
  let activeBinding: CollaborationBinding | undefined = bindingWithPrompt(prompt1.source);
  const bindingListeners = new Set<() => void>();
  const notifyBindings = () => { for (const fn of bindingListeners) fn(); };
  const subscribeBinding = (fn: () => void) => {
    bindingListeners.add(fn);
    return () => { bindingListeners.delete(fn); };
  };
  const stores = collaborationStores(id => (id === 'sess-1' ? activeBinding : undefined), () => false, { storage });

  const { makeRun, makeWorktree } = worktreeFixtures({ directoryIdentity: '1/2' }, {});
  const review = makeRun({ runId: 'review', phase: 'completed', finishedAt: 1800 });
  const dirtyFail = makeRun({ runId: 'dirty-fail', phase: 'failed', finishedAt: 1900, worktree: makeWorktree({ reconcileState: 'pending_changes', reconciledAt: 1950 }) });
  const cleanFail = makeRun({ runId: 'clean-fail', phase: 'failed', finishedAt: 2000, worktree: makeWorktree({ reconcileState: 'empty', reconciledAt: 2050 }) });
  const deliveryFail = makeRun({ runId: 'delivery-fail', phase: 'failed', finishedAt: 2000, deliveryGroup: 'g1', worktree: makeWorktree({ reconcileState: 'empty', reconciledAt: 2050 }) });
  const foreignOwnerFail = makeRun({ runId: 'mismatch-fail', phase: 'failed', finishedAt: 2000, resumeBlocked: 'owner_mismatch' });

  let currentRuns = [review, dirtyFail, cleanFail, deliveryFail, foreignOwnerFail];
  const listListeners = new Set<() => void>();
  const list = {
    getSnapshot: () => ({ runs: currentRuns }),
    subscribe(fn: () => void) {
      listListeners.add(fn);
      return () => { listListeners.delete(fn); };
    },
  };

  const activity = observeSessionWorkingSet('sess-1', list, () => stores('sess-1'), subscribeBinding);
  let updates = 0;
  const unsubscribe = activity.subscribe(() => { updates++; });

  const initial = activity.getSnapshot();
  assert.equal(activity.getSnapshot(), initial, 'snapshot reference stays stable when inputs do not change');
  assert.deepEqual(initial.map(r => r.runId), ['review', 'dirty-fail', 'clean-fail', 'delivery-fail']);

  // Transient UI state toggles must not churn the sidebar activity source.
  const store1 = stores('sess-1')!;
  store1.toggle();
  prompt1.emitSame();
  assert.equal(updates, 0);
  assert.equal(activity.getSnapshot(), initial);

  // Manual dismissal notifies sidebar activity immediately.
  store1.dismissFailed([dirtyFail]);
  assert.equal(updates, 1);
  assert.deepEqual(activity.getSnapshot().map(r => r.runId), ['review', 'clean-fail', 'delivery-fail']);

  // Next user prompt auto-collapses only confirmed-empty cleanFail, keeping deliveryFail and review.
  prompt1.set(2500);
  assert.equal(updates, 2);
  assert.deepEqual(activity.getSnapshot().map(r => r.runId), ['review', 'delivery-fail']);

  // Rebinding the session swaps subscriptions to the new prompt source while keeping persisted dismissals.
  activeBinding = bindingWithPrompt(prompt2.source);
  notifyBindings();
  assert.equal(updates, 3);
  assert.deepEqual(activity.getSnapshot().map(r => r.runId), ['review', 'clean-fail', 'delivery-fail']);
  prompt2.set(2600);
  assert.equal(updates, 4);
  assert.deepEqual(activity.getSnapshot().map(r => r.runId), ['review', 'delivery-fail']);

  // Clean unsubscribe releases all underlying subscriptions.
  unsubscribe();
  assert.equal(listListeners.size, 0);
  assert.equal(bindingListeners.size, 0);
  assert.equal(prompt1.size(), 0);
  assert.equal(prompt2.size(), 0);
});

test('failed dismissal storage merges across windows, keeps large batches hidden, and tolerates errors', () => {
  const shared = memoryStorage({ 'dtr:local-agent-dismissed-failed:v1': '{not-json' });
  const keyA = {}, keyB = {};
  const winA = collaborationStores(() => keyA, () => false, { storage: shared })('sess-1')!;
  const winB = collaborationStores(() => keyB, () => false, { storage: shared })('sess-2')!;
  const { makeRun } = worktreeFixtures({ directoryIdentity: '1/2' }, {});
  const runA = makeRun({ runId: 'fail-a', sessionId: 'sess-1', phase: 'failed', finishedAt: 1001 });
  const runB = makeRun({ runId: 'fail-b', sessionId: 'sess-2', phase: 'failed', finishedAt: 1002 });
  const blocked = makeRun({ runId: 'blocked', sessionId: 'sess-1', phase: 'failed', resumeBlocked: 'owner_mismatch' });

  winA.dismissFailed([runA, blocked]);
  assert.equal(winA.isHiddenFailed(blocked, 5000), false);
  winB.dismissFailed([runB]);
  const reloadedA = collaborationStores(() => keyA, () => false, { storage: shared })('sess-1')!;
  const reloadedB = collaborationStores(() => keyB, () => false, { storage: shared })('sess-2')!;
  assert.deepEqual(reloadedA.tasks([runA], 1500).runs, []);
  assert.deepEqual(reloadedB.tasks([runB], 1500).runs, []);

  // A single batch larger than 120 stays hidden in-session while persisted storage caps at 120.
  const batchStorage = memoryStorage();
  const batchStore = collaborationStores(() => keyA, () => false, { storage: batchStorage })('sess-1')!;
  const batch = Array.from({ length: 130 }, (_, i) => makeRun({ runId: `fail-${i}`, phase: 'failed', finishedAt: 1000 + i }));
  batchStore.dismissFailed(batch);
  assert.equal(batchStore.tasks(batch, 1500).runs.length, 0);
  const saved = JSON.parse(batchStorage.data.get('dtr:local-agent-dismissed-failed:v1') ?? '[]') as unknown[];
  assert.equal(saved.length, 120);

  const throwingStorage: FailedDismissalStorage = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('quota'); },
  };
  const safeStore = collaborationStores(() => keyA, () => false, { storage: throwingStorage })('sess-1')!;
  assert.doesNotThrow(() => safeStore.dismissFailed([batch[0]!]));
  assert.equal(safeStore.tasks([batch[0]!], 1500).runs.length, 0);
});
