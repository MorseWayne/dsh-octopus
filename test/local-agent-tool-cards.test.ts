import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { formatResultPage } from '../src/adapter/dsh/coordinator-delivery.ts';
import { presentLocalAgentCancelResult, presentLocalAgentWorktreeResult } from '../src/adapter/dsh/local-agent-presenters.ts';
import { loadInteractiveUiModule } from './fixtures/ui-bundle.ts';
import { makeRun, makeWorktree } from './fixtures/opencode-ui.ts';
import { makeT } from './native-ui-helpers.ts';

const source = `
  export * from './src/ui/LocalAgentToolViews.tsx';
  export { bindOctopusLayout, workbenchNavigation } from './src/ui/octopus-navigation.ts';
  export { registerLocalAgentSidebarOpener, observeLocalAgentRunsList } from './src/ui/local-agent-runs-client.ts';
`;
const content = (data: unknown) => [{ type: 'text' as const, text: JSON.stringify(data) }];

async function cards(locale: 'zh' | 'en' = 'en') {
  const ui = await loadInteractiveUiModule({ source }, { fetch() { assert.fail('Unexpected card request'); } });
  let expanded = false;
  function render(tool: string, data: unknown, args = {}, block = {}) {
    ui.clearButtons();
    const html = renderToStaticMarkup(React.createElement(ui.exports[`LocalAgent${tool}ToolView`], {
      t: makeT(locale), phase: 'result', sessionId: 'sess-p4',
      block: { call: { argsRaw: JSON.stringify(args) }, content: content(data), ...block },
      useDisclosure: () => ({ expanded, toggle() { expanded = !expanded; } }),
    }));
    return html.replace(/<style>[^]*?<\/style>/g, '');
  }
  function toggle() {
    const button = ui.buttons.find(b => b.props.className === 'dtr-tv-toggle');
    assert.equal(button?.props.type, 'button');
    assert.equal(button?.props['aria-expanded'], expanded);
    button!.props.onClick();
  }
  return { ...ui, render, toggle };
}

test('single result uses host disclosure and retains the entire delivered body, paging and sidebar', async () => {
  const h = await cards();
  h.exports.observeLocalAgentRunsList().getSnapshot().runs = [makeRun({ runId: 'lar-1', turns: 3, description: 'Review billing' })];
  const opened: string[] = [];
  h.exports.registerLocalAgentSidebarOpener((id: string) => opened.push(id));
  const response = 'START' + 'x'.repeat(8000) + 'END';
  const page = formatResultPage({ runId: 'lar-1', turn: 3, status: 'completed', response: response + 'NEXT_PAGE' },
    0, { limit: response.length, budgetBytes: 16000 });
  const render = () => h.render('Result', page);
  const closed = render();
  assert.match(closed, /Completed · Review billing · Turn 3/);
  assert.doesNotMatch(closed, /lar-1/);
  assert.doesNotMatch(closed, /START|dtr-tv-card|Inspect in sidebar/);
  h.toggle();
  const open = render();
  assert.match(open, /aria-expanded="true"/);
  assert.match(open, /lar-1/);
  assert.ok(open.includes(response));
  assert.doesNotMatch(open, /NEXT_PAGE/);
  assert.ok(open.includes('next offset: ' + response.length));
  h.buttons.find(b => b.text === 'Inspect in sidebar')!.props.onClick();
  assert.deepEqual(opened, ['lar-1']);
  h.toggle();
  assert.equal(render(), closed);
});

test('each list keeps one header, including an empty list and repeated live status', async () => {
  const h = await cards('zh');
  const list = { mode: 'list', activeCount: 0, maxConcurrent: 4, items: [] };
  assert.match(h.render('Result', list), /0 条记录/);
  const pending = h.render('Result', { ...list, items: [{ phase: 'completed', needsCoordinatorReply: true,
    receipt: { delivery: 'missing' } }] });
  assert.match(pending, /子任务结果.*待回复/);
  assert.doesNotMatch(pending, /失败/);
  const items = Array.from({ length: 8 }, (_, i) => ({
    runId: 'lar-' + i, turn: 2, phase: 'running', description: '重复进度', progress: { phaseDetail: '读取项目', silentSeconds: 4 },
  }));
  const render = () => h.render('Result', { ...list, activeCount: 8, items, hasMore: true, nextOffset: 8 });
  for (const closed of [render(), render()]) {
    assert.match(closed, /8 条记录/);
    assert.doesNotMatch(closed, /读取项目|重复进度|dtr-tv-card/);
    assert.equal(h.buttons.length, 1);
  }
  h.toggle();
  assert.match(render(), /lar-7.*重复进度.*读取项目.*4s.*nextOffset 8/);
});

test('one batch summarizes errors, deferred reads, questions and pending review without dropping successes', async () => {
  const h = await cards();
  const render = () => h.render('Result', { mode: 'batch', results: [
    { runId: 'one', status: 'completed', response: 'Successful output' },
    { runId: 'two', ok: false, error: 'Unavailable turn' },
    { runId: 'three', status: 'failed', error: 'Saved failure' },
    { runId: 'four', status: 'completed', receipt: { delivery: 'answer' }, pendingQuestion: { question: 'Which branch?' } },
    { runId: 'five', deferred: true, reason: 'batch_budget_exhausted' },
    { runId: 'six', status: 'completed', receipt: { delivery: 'report', acceptance: 'pending_review' } },
  ] });
  const closed = render();
  assert.match(closed, /data-state="error".*6 runs.*2 failed.*Reply needed.*Read deferred.*awaiting review/);
  assert.doesNotMatch(closed, /Successful output|dtr-tv-card/);
  assert.equal(h.buttons.length, 1);
  h.toggle();
  assert.match(render(), /Successful output.*Unavailable turn.*Saved failure.*Which branch.*batch_budget_exhausted.*six/);
});

test('ordinary batch and single live queries keep progress off the main line', async () => {
  const h = await cards();
  const live = { runId: 'live', turn: 1, status: 'running', progress: { phaseDetail: 'Indexing files', silentSeconds: 9 } };
  const batch = { mode: 'batch', results: [live, { runId: 'done', status: 'completed', response: 'Complete text' }] };
  assert.match(h.render('Result', live), /data-state="ongoing".*Running/);
  const closed = h.render('Result', batch);
  assert.match(closed, /2 runs.*1 running/);
  assert.doesNotMatch(closed, /Indexing files|Complete text|dtr-tv-card/);
  h.toggle();
  assert.match(h.render('Result', batch), /Indexing files.*9s.*Complete text/);
});

test('failed turns, policy denial, partial deliveries and pending replies stay explicit when collapsed', async () => {
  const h = await cards('zh');
  assert.match(h.render('Result', { status: 'failed', error: '保存的错误' }), /失败.*保存的错误/);
  assert.match(h.render('Result', {}, { run_id: 'lar-error' }, {
    isError: true, content: undefined, error: { message: '工具错误' },
  }), /失败.*lar-error.*工具错误/);
  const receipt = { delivery: 'report', workerOutcome: 'partial', acceptance: 'incomplete', policyDenials: 1 };
  for (const view of ['Delegate', 'Result']) {
    assert.match(h.render(view, { status: 'completed', receipt }), /策略拦截.*已交部分结果/);
    const paused = h.render(view, { status: 'completed', pendingQuestion: { question: '选择哪个分支？' },
      receipt: { delivery: 'answer' } });
    assert.match(paused, /待回复.*选择哪个分支/);
    assert.doesNotMatch(paused, /已返回答复|已完成/);
  }
});

test('English delegate keeps task and mode in the only collapsed button when both launchers are available', async () => {
  const h = await cards();
  const events: string[] = [];
  h.exports.observeLocalAgentRunsList().getSnapshot().runs = [{ ...makeRun({ runId: 'lar-card' }), worktree: undefined, readOnly: true }];
  h.exports.bindOctopusLayout({ selectPanel(panel: string) { events.push(panel); } });
  h.exports.registerLocalAgentSidebarOpener((runId: string) => events.push(runId));
  const render = () => h.render('Delegate', { agentLabel: 'Codex', runId: 'lar-card', status: 'completed',
    description: 'Inspect billing', model: 'long-model-id', readOnly: true, response: 'Full delegate output' },
    { prompt: 'Original task' });
  const closed = render();
  assert.match(closed, /Codex.*Inspect billing.*Read-only/);
  assert.doesNotMatch(closed, /Dispatch Center|Open session|long-model-id|Full delegate output|Original task/);
  assert.equal(h.buttons.length, 1);
  h.toggle();
  assert.match(render(), /long-model-id.*Full delegate output.*Original task/);
  h.buttons.find(b => b.text === 'Open in Dispatch Center')!.props.onClick();
  h.buttons.find(b => b.text.includes('Open session'))!.props.onClick();
  assert.deepEqual(events, ['octopus', 'lar-card']);
  assert.equal(h.exports.workbenchNavigation.snapshot().sessionId, 'sess-p4');
});

test('only the current delegate turn exposes worktree controls, settled history is expandable', async () => {
  const h = await cards();
  // Seed the private test bundle's snapshot without starting the host stream.
  const snapshot = h.exports.observeLocalAgentRunsList().getSnapshot();
  snapshot.runs = [makeRun({ turns: 2 })];
  const render = (turn: number) => h.render('Delegate', { runId: 'run-1', status: 'background', turn, readOnly: true });
  assert.doesNotMatch(render(1), /Pending merge|Discard|Worktree/);
  assert.match(render(1), /Turn 1 ended/);
  assert.doesNotMatch(render(2), /Discard|data-manual-merge/);
  h.toggle();
  assert.doesNotMatch(render(1), /Pending merge|Discard|Open session/);
  assert.match(render(2), /Pending merge.*Discard/);
  h.toggle();
  snapshot.runs = [makeRun({ turns: 2, worktree: makeWorktree({ status: 'merged', mergedVia: 'external' }) })];
  const merged = render(2);
  assert.match(merged, /Merged externally/);
  assert.doesNotMatch(merged, /wt-history|Discard/);
  h.toggle();
  assert.match(render(2), /wt-history/);
});

test('status uses counts and keeps model details and safe diagnostics behind disclosure', async () => {
  const h = await cards();
  const render = () => h.render('Status', { writePolicy: 'worktree', sessionRuns: { activeCount: 2, maxConcurrent: 4 },
    agents: [{ id: 'one', available: true, models: [{ id: 'model-a' }] },
      { id: 'two', available: false, error: 'sk-secret' }, { id: 'three', enabled: false }] });
  const closed = render();
  assert.match(closed, /1\/2 usable.*Unavailable.*2 running.*Worktree/);
  assert.doesNotMatch(closed, /model-a|sk-secret|dtr-tv-card/);
  h.toggle();
  const open = render();
  assert.match(open, /model-a.*Could not query.*Disabled/);
  assert.doesNotMatch(open, /sk-secret/);
});

test('worktree conflicts, discard preview and mixed stop outcomes remain unambiguous', async () => {
  const h = await cards();
  assert.match(h.render('Worktree', { action: 'status', ok: true, items: [
    { runId: 'one', status: 'needs_attention', outcome: 'conflict' },
  ] }), /Merge conflict/);
  assert.match(h.render('Worktree', { action: 'merge', ok: false, error: 'conflict', conflictPaths: ['a.ts'] }), /Merge conflict.*a.ts/);
  const preview = { action: 'discard', confirmationRequired: true, ok: true };
  const card = h.render('Worktree', preview, { run_id: 'lar-preview' });
  assert.match(card, /Needs confirmation.*lar-preview/);
  assert.doesNotMatch(card, /Discarded/);
  assert.match(presentLocalAgentWorktreeResult({}, { isError: false, content: content(preview) })!.title!, /confirmation required/);
  const cancelled = { results: [{ runId: 'one', status: 'requested' }, { runId: 'two', status: 'turn-mismatch' }] };
  assert.match(h.render('Cancel', cancelled), /2 runs.*1 failed.*two.*turn-mismatch/);
  assert.match(presentLocalAgentCancelResult({}, { isError: false, content: content(cancelled) })!.title!, /1\/2/);
});

test('a shared title cannot attach unrelated worktree actions and old launch receipts stay neutral', async () => {
  const h = await cards();
  h.exports.observeLocalAgentRunsList().getSnapshot().runs = [
    makeRun({ runId: 'unrelated', description: 'Same name', callId: 'someone-else' }),
  ];
  const render = () => h.render('Delegate', { status: 'background', description: 'Same name' }, {}, { callId: 'unknown' });
  assert.match(render(), /data-state="inactive".*Dispatched, status unavailable/);
  h.toggle();
  assert.doesNotMatch(render(), /unrelated|Discard|Pending merge/);
});

test('single result favors a supported conclusion and old results never link to a newer turn', async () => {
  const h = await cards();
  h.exports.registerLocalAgentSidebarOpener(() => assert.fail('stale launch'));
  h.exports.observeLocalAgentRunsList().getSnapshot().runs = [makeRun({ runId: 'old', turns: 3, description: 'New task' })];
  const render = () => h.render('Result', { status: 'completed', runId: 'old', turn: 2, description: 'Original task',
    response: 'Long raw reply', taskReport: { runId: 'old', turn: 2, summary: 'Retry confirmed' } });
  assert.match(render(), /Original task.*Turn 2.*Retry confirmed/);
  assert.doesNotMatch(render(), /New task|Long raw reply/);
  h.toggle();
  assert.match(render(), /Long raw reply/);
  assert.doesNotMatch(render(), /Inspect in sidebar/);
});

test('agent marks follow the executor ID across states without relabeling custom agents', async () => {
  const h = await cards();
  for (const status of ['background', 'completed', 'failed']) {
    const card = h.render('Delegate', { agent: 'agy', agentLabel: 'Antigravity (AGY)', status, model: 'codex' });
    assert.match(card, /class="oct-agent-icon" data-agent="agy"/);
    assert.match(card, /Delegated Antigravity</);
    assert.doesNotMatch(card, /Antigravity \(AGY\)/);
  }
  const custom = h.render('Delegate', { agent: 'custom-cli', agentLabel: 'Research', model: 'codex' });
  assert.match(custom, /data-agent="custom-cli"[^>]*><svg/);
  assert.match(custom, /Delegated Research/);
  assert.doesNotMatch(custom, /data-agent="codex"/);
});
