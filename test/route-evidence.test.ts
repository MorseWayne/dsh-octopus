import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LocalAgentRunSnapshot, RouteDecision } from '../src/core/local-agent-runs.ts';
import { basisCopy } from '../src/core/combination-benchmarks.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { dispatchStats } from '../src/ui/dispatch-stats.ts';
import { loadUiModule } from './fixtures/ui-bundle.ts';
import { makeT } from './native-ui-helpers.ts';

const primary = { agent: 'agy', model: 'original-model' };
const fallback = { agent: 'codex', model: 'selected-model' };
const decision: RouteDecision = {
  version: 1, source: 'coordinator', selectionMode: 'scenario-fallback', requested: [], configDigest: 'a'.repeat(64),
  category: 'scout', workload: 'repository-code', depth: 'routine', difficulty: 'light',
  constraints: ['requiresShell', 'requiresDirectoryListing'], writeBoundary: 'read-only',
  scenario: { primary, fallback, effort: 'high' }, chosen: { ...fallback, effort: 'high', accountPinned: false },
  excluded: [{ ...primary, reason: 'missing-capability', missingOperations: ['requiresShell'] }], excludedOmitted: 0,
};
function run(runId: string, extra: Partial<LocalAgentRunSnapshot> = {}): LocalAgentRunSnapshot {
  return { runId, sessionId: 'chat', description: 'Inspect project', agent: 'codex', category: 'scout', readOnly: true,
    phase: 'completed', startedAt: 1, updatedAt: 2, finishedAt: 2, turns: 1, background: true, canCancel: false,
    events: [], ...extra };
}

test('recent stats count one first dispatch per run and separate later turns, handoffs and missing evidence', () => {
  const resumed = run('fallback', { routeDecision: { ...decision, excluded: [...decision.excluded, ...decision.excluded,
    { ...fallback, reason: 'account-exhausted' }] }, turns: 3, phase: 'failed' });
  const stats = dispatchStats([
    resumed, run('fallback', { updatedAt: 1 }), run('fallback', { turns: 3, updatedAt: 1 }),
    run('hit', { sessionId: 'other', routeDecision: { ...decision, selectionMode: 'scenario-primary',
      chosen: { ...primary, accountPinned: true }, excluded: [] } }),
    run('manual', { routeDecision: { ...decision, source: 'workbench', selectionMode: 'requested-once', requested: ['agent'] } }),
    run('ranked', { routeDecision: { ...decision, source: 'standard', selectionMode: 'auto-ranked', scenario: {}, excluded: [] } }),
    run('legacy', { selectionMode: 'scenario-primary', routeSummary: 'scenario-primary: agy', turns: 2, phase: 'running' }),
    run('maintenance', { routeDecision: { ...decision, source: 'maintenance' } }),
    run('handoff', { routeDecision: { ...decision, source: 'handoff' }, turns: 2 }),
    run('legacy-handoff', { handoffFromRunId: 'other' }), run('archived', { sessionArchived: true }),
  ]);
  assert.deepEqual(stats.total, { fresh: 5, automatic: 3, requested: 1, unknown: 1, completed: 3 });
  assert.deepEqual(stats.agents.map(([id, counts]) => [id, counts.fresh, counts.completed]), [['agy', 1, 1], ['codex', 4, 2]]);
  assert.deepEqual([stats.resumes, stats.handoffs, stats.failed, stats.running], [4, 2, 1, 1]);
  assert.deepEqual([stats.withPrimary, stats.primaryHits, stats.fallbacks, stats.missing], [2, 1, 1, 1]);
  assert.deepEqual([...stats.fallbackReasons], [['missing-capability', 1]]);
  assert.deepEqual([...stats.missingOperations], [['requiresShell', 1]]);
});

test('a legacy capability gap never implies a specific missing operation or an unrelated fallback cause', () => {
  const stats = dispatchStats([run('old', { routeDecision: { ...decision, excluded: [
    { ...primary, reason: 'missing-capability' },
  ] } }), run('unknown', { routeDecision: { ...decision, excluded: [{ ...fallback, reason: 'quota-avoided' }] } })]);
  assert.equal(stats.missingOperations.size, 0);
  assert.deepEqual([...stats.fallbackReasons], [['missing-capability', 1], ['unknown', 1]]);
});

test('truncated exclusions affect only the relevant automatic dispatch counts', () => {
  const partial = { ...decision, excludedOmitted: 3 };
  const ranked = run('ranked', { routeDecision: { ...partial, selectionMode: 'auto-ranked', scenario: {} } });
  const stats = dispatchStats([
    ranked, ranked, run('fallback', { routeDecision: decision }),
    run('manual', { routeDecision: { ...partial, selectionMode: 'requested-once', requested: ['agent'] } }),
    run('archived', { sessionArchived: true, routeDecision: partial }),
    run('handoff', { routeDecision: { ...partial, source: 'handoff' } }),
    run('maintenance', { routeDecision: { ...partial, source: 'maintenance' } }),
  ]);
  assert.equal(stats.incompleteRuns, 1);
  assert.equal(stats.incompleteFallbacks, 0);
  assert.equal(stats.missing, 2);
  assert.equal(stats.fallbacks, 1);
  assert.equal(dispatchStats([run('partial', { routeDecision: partial })]).incompleteFallbacks, 1);
});

test('truncated stats label lower bounds, keep exact dispatch totals and avoid claiming zero gaps', async () => {
  const { DispatchStats } = await loadUiModule('src/ui/RouteEvidence.tsx');
  for (const locale of ['en', 'zh'] as const) {
    const t = makeT(locale);
    const partial = { ...decision, excludedOmitted: 5 };
    const stats = (d: RouteDecision) => renderToStaticMarkup(
      React.createElement(DispatchStats, { t, runs: [run('partial', { routeDecision: d })], loading: false }),
    );
    const lowerBounds = stats(partial);
    assert.ok(lowerBounds.includes(t('dispatchIncomplete', { count: 1 })));
    assert.ok(lowerBounds.includes(t('dispatchGaps') + '</span><b>≥1 / 1'));
    assert.ok(lowerBounds.includes(t('dispatchShell') + '</span><b>≥1'));
    assert.ok(lowerBounds.includes(t('dispatchMissing') + '</span><b>≥1'));
    assert.ok(lowerBounds.includes(t('dispatchFallbacks') + '</span><b>1 / 1'));
    const unconfirmed = stats({ ...partial, excluded: Array.from({ length: 24 }, () => ({ ...primary, reason: 'unavailable' })) });
    assert.ok(unconfirmed.includes(t('dispatchGaps') + '</span><b>' + t('dispatchUnknown')));
    assert.ok(!stats(decision).includes('≥'));
  }
});

test('workbench, session tray and tool cards render the recorded decision in both languages without borrowing another turn', async () => {
  let current = run('selected', { routeDecision: decision, model: 'selected-model', callId: 'call-1' });
  // Substitute only the two initial channel snapshots. Server rendering runs no effects or network requests.
  const views = await loadUiModule({ source: `
    export { OctopusWorkbench } from './src/ui/OctopusWorkbench.tsx';
    export { LocalAgentDelegateToolView } from './src/ui/LocalAgentToolViews.tsx';
    export { DispatchStats } from './src/ui/RouteEvidence.tsx';
  ` }, {}, { react: {
    ...React,
    useSyncExternalStore(_subscribe: unknown, get: () => any) {
      const snapshot = get();
      return snapshot?.runs && snapshot.loading ? { loading: false, runs: [current] } : snapshot;
    },
    useState(initial: any) {
      const value = typeof initial === 'function' ? initial() : initial;
      return React.useState(() => value?.loading && value.notFound === false ? { run: current, loading: false, notFound: false } : value);
    },
  } });
  for (const locale of ['en', 'zh'] as const) {
    const t = makeT(locale);
    const render = (component: string, props: object) => renderToStaticMarkup(React.createElement(views[component], { t, ...props }))
      .replace(/<style>[\s\S]*?<\/style>/g, '');
    const workbench = () => render('OctopusWorkbench', { config: createDefaultRoutingConfig(), renderEditor: () => null });
    const card = (turn: number | undefined, data: object = {}, args: object = {}) =>
      render('LocalAgentDelegateToolView', { sessionId: 'chat', phase: 'result',
        useDisclosure: () => ({ expanded: true, toggle() {} }),
        block: { call: { argsRaw: JSON.stringify(args) },
          content: [{ type: 'text', text: JSON.stringify({ runId: 'selected', turn, status: 'background', ...data }) }] } });
    current = run('selected', { routeDecision: decision, model: 'selected-model' });
    const html = workbench();
    assert.match(html, /<details class="oct-dispatch-stats">/);
    for (const copy of ['dispatchStats', 'dispatchScope', 'dispatchHit', 'dispatchReasons', 'dispatchGaps', 'dispatchLatest'] as const)
      assert.ok(html.includes(t(copy)), copy);
    for (const section of [html.slice(html.indexOf('oct-routing-tray')), card(1)]) {
      for (const copy of ['dispatchSource', 'coordinatorMode', 'dispatchMethod', 'dispatchFallback', 'dispatchMissing',
        'dispatchShell', 'dispatchList', 'dispatchBoundary'] as const) assert.ok(section.includes(t(copy)), copy);
      assert.match(section, /original-model/);
      assert.match(section, /selected-model/);
      assert.doesNotMatch(section, /requiresShell|scenario-fallback|missing-capability/);
    }
    current = { ...current, turns: 2, model: 'later-model', accountId: 'later-account', routeSummary: 'later-summary',
      responsePreview: 'later-answer', effort: 'later-effort', receipt: { source: 'worker', delivery: 'answer',
        acceptance: 'not_requested', sideEffects: 'unknown' }, evidence: { writeBoundary: 'worktree', approvalPolicy: 'file-only' } };
    const previous = card(1);
    assert.match(previous, /original-model/);
    assert.match(previous, /selected-model/);
    assert.doesNotMatch(previous, /later-|file-only/);
    assert.ok(!previous.includes(t('receiptAnswer')));
    assert.ok(!previous.includes(t('localAgentsWorktreeTag')));
    assert.match(card(2), /later-model/);
    assert.doesNotMatch(card(2), /original-model|oct-card-decision/);
    assert.doesNotMatch(card(undefined, { resumed: true }), /original-model|oct-card-decision/);
    assert.doesNotMatch(card(1, {}, { resume_run_id: 'selected' }), /original-model|oct-card-decision/);
    assert.doesNotMatch(card(1, { runId: 'other' }), /original-model/);
    assert.doesNotMatch(card(1, { runId: undefined, description: current.description }), /original-model/);
    assert.match(workbench(), /original-model/);
    const pending = run('selected', { routeDecision: decision, turns: 2, model: 'later-model', readOnly: false,
      receipt: { source: 'worker', delivery: 'answer', acceptance: 'not_requested', sideEffects: 'unknown' },
      evidence: { writeBoundary: 'worktree', approvalPolicy: 'auto' },
      worktree: { status: 'active', repoRoot: '/repo', path: '/managed/selected', branch: 'octopus/selected',
        baseCommit: 'a'.repeat(40), baseBranch: 'main', directoryIdentity: '1/2' } });
    current = pending;
    assert.match(card(1), /original-model/);
    assert.doesNotMatch(card(1), /later-model|wt-actions|data-manual-merge/);
    const currentCard = card(2, { resumed: true }, { resume_run_id: 'selected' });
    assert.match(currentCard, /wt-actions/);
    assert.match(currentCard, /class="wt-merge"/);
    assert.doesNotMatch(card(3), /later-model|wt-actions|data-manual-merge/);
    assert.doesNotMatch(card(undefined, { resumed: true }), /later-model|wt-actions|data-manual-merge/);
    current = { ...pending, sessionId: 'foreign' };
    for (const turn of [1, 2]) {
      assert.doesNotMatch(card(turn), /original-model|selected-model|later-model|wt-actions|data-manual-merge/);
    }
    current = pending;
    const stale = { readOnly: false, worktreeRequested: true, worktree: { status: 'active' }, evidence: { writeBoundary: 'worktree' } };
    assert.ok(card(1, stale).includes(t('localAgentsWorktreeTag')));
    current = run('selected', { readOnly: true, evidence: { writeBoundary: 'read-only', approvalPolicy: 'auto' } });
    const downgraded = card(1, stale);
    assert.ok(downgraded.includes(t('localAgentsReadOnlyTag')));
    assert.ok(!downgraded.includes(t('localAgentsWorktreeTag')));
    assert.ok(card(2, stale, { resume_run_id: 'selected' }).includes(t('localAgentsWorktreeTag')));
    current = { ...current, turns: 2 };
    assert.ok(card(2, stale, { resume_run_id: 'selected' }).includes(t('localAgentsReadOnlyTag')));
    current = run('selected', { routeDecision: { ...decision, selectionMode: 'auto-ranked', scenario: {},
      excluded: [], basis: 'close' } });
    assert.ok(workbench().includes(basisCopy.close[locale]));
    assert.ok(card(1).includes(basisCopy.close[locale]));
    current = run('selected', { routeDecision: { ...decision, source: 'workbench', selectionMode: 'requested-once',
      requested: ['agent', 'model'], excluded: [] } });
    const named = card(1);
    assert.ok(named.includes(t('dispatchWorkbench')) && named.includes(t('dispatchPinned')));
    assert.ok(!named.includes(t('dispatchFallback')));
    current = run('selected', { routeSummary: 'scenario-primary: legacy-model' });
    assert.ok(workbench().includes(t('dispatchUnknown')));
    assert.doesNotMatch(card(1), /legacy-model|scenario-primary/);
    for (const [props, key] of [[{ runs: [] }, 'dispatchEmpty'], [{ loading: true }, 'hostToolsLoading'],
      [{ error: 'failed' }, 'dispatchError']] as const) {
      const state = render('DispatchStats', { runs: [current], loading: false, ...props });
      assert.ok(state.includes(t(key)));
      assert.doesNotMatch(state, /oct-stat-line|oct-stat-ways|0 \/ 0/);
    }
  }
});
