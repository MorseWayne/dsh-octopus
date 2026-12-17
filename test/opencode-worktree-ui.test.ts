import assert from 'node:assert/strict';
import { test } from 'node:test';
import { en, zh } from '../src/ui/settings-copy.ts';
import { type LocalAgentRunSnapshot, type LocalAgentWorktreeInfo } from '../src/core/local-agent-runs.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { parseUnifiedDiff } from '../src/core/diff-annotations.ts';
import { groupWorkbenchRuns } from '../src/ui/workbench-grouping.ts';
import { hasPendingWorktree, hasReviewOnlyWorktree, isOpenCodeEditWorktree, isRunPendingMerge, historySummary,
  manualMember, manualMergeBlockCopy, manualMergeBlockReason } from '../src/ui/worktree-state.ts';
import { makeRun, makeWorktree, makeOpenCodeEditWorktree } from './fixtures/opencode-ui.ts';
import { loadStatefulUiBundle } from './fixtures/stateful-ui.ts';
import { makeT } from './native-ui-helpers.ts';

const tZh = makeT('zh');
const tEn = makeT('en');
const receipt = { source: 'worker', delivery: 'answer', acceptance: 'not_requested', sideEffects: 'unknown' } as const;

test('isOpenCodeEditWorktree type guard and merge-list exclusion keep openCodeEdit out of manual merge while preserving Codex/AGY', () => {
  const ocWt = makeOpenCodeEditWorktree();
  const codexWt = makeWorktree({ directoryIdentity: '1/2' });
  assert.equal(isOpenCodeEditWorktree(ocWt), true);
  assert.equal(isOpenCodeEditWorktree(codexWt), false);
  assert.equal(isOpenCodeEditWorktree(undefined), false);
  assert.equal(isOpenCodeEditWorktree({ ...codexWt, openCodeEdit: { project: '/repo' } } as LocalAgentWorktreeInfo), true, 'partial metadata must still prevent publication');

  const ocWithFakeAgentMerge = makeOpenCodeEditWorktree({
    acknowledgedWithoutProof: true,
    agentMerge: { status: 'needs_attention', stage: 'awaiting_decision', outcome: 'conflict', turn: 1 },
  });
  assert.equal(historySummary(ocWithFakeAgentMerge, tEn), undefined);

  const ocRun = makeRun({ runId: 'oc-1', agent: 'opencode', worktree: ocWt });
  const codexRun = makeRun({ runId: 'cx-1', agent: 'codex', worktree: codexWt });
  assert.equal(hasPendingWorktree(ocRun), false);
  assert.equal(isRunPendingMerge(ocRun), false);
  assert.equal(hasReviewOnlyWorktree(ocRun), true);
  assert.equal(hasPendingWorktree(codexRun), true);
  assert.equal(isRunPendingMerge(codexRun), true);
  assert.equal(hasReviewOnlyWorktree(codexRun), false);

  const groups = groupWorkbenchRuns([ocRun, codexRun], undefined, { locale: 'zh' });
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.pendingMergeCount, 1);
});

test('LocalAgentWorktreeDock and WorktreeActions isolate openCodeEdit from manual merge, keep View Diff on success, and execute confirmed Discard only', async t => {
  const posts: Array<{ url: string; body: unknown }> = [];
  const openedSidebar: Array<{ runId: string; view?: string }> = [];
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const streamReady = new Map<string, PromiseWithResolvers<ReadableStreamDefaultController<Uint8Array>>>();
  const getReady = (sid: string) => {
    let p = streamReady.get(sid);
    if (!p) {
      p = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
      streamReady.set(sid, p);
    }
    return p;
  };

  const entrySource = `
    export { LocalAgentWorktreeDock, WorktreeActions } from './src/ui/LocalAgentWorktreeDock.tsx';
    export { LocalAgentActivityBadge, LocalAgentActivitySection } from './src/ui/LocalAgentActivitySection.tsx';
    export { LocalAgentDelegateToolView } from './src/ui/LocalAgentToolViews.tsx';
    export { observeLocalAgentRunsList, registerLocalAgentSidebarOpener } from './src/ui/local-agent-runs-client.ts';
  `;

  const h = await loadStatefulUiBundle(entrySource, {
    window: {
      location: new URL('https://example.test/dsh/chat'),
      addEventListener() {},
      removeEventListener() {},
    },
    document: {
      baseURI: 'https://example.test/dsh/',
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    },
    fetch: async (url: string, init: RequestInit) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/runs/stream')) {
        const detailRunId = parsed.searchParams.get('runId');
        if (detailRunId) {
          const found = allRuns.find(r => r.runId === detailRunId);
          return new Response(new ReadableStream({
            start(controller) {
              if (found) {
                controller.enqueue(encoder.encode(`event: snapshot\ndata: ${JSON.stringify({ run: found })}\n\n`));
              } else {
                controller.enqueue(encoder.encode('event: not_found\ndata: {}\n\n'));
              }
              controller.close();
            },
          }));
        }
        const sid = parsed.searchParams.get('sessionId') ?? '__all__';
        return new Response(new ReadableStream({
          start(controller) {
            streams.set(sid, controller);
            getReady(sid).resolve(controller);
          },
        }));
      }
      if (init.method === 'POST') {
        const body = init.body ? JSON.parse(String(init.body)) : undefined;
        posts.push({ url: parsed.pathname, body });
        if (parsed.pathname.endsWith('/discard')) {
          return Response.json({ ok: true });
        }
        return Response.json({ ok: false, error: 'unexpected_post' }, { status: 400 });
      }
      return Response.json({ runs: [] });
    },
  });

  t.after(() => {
    for (const c of streams.values()) c.close();
  });

  h.exports.registerLocalAgentSidebarOpener((runId: string, view?: string) => {
    openedSidebar.push({ runId, ...(view ? { view } : {}) });
  });

  const encoder = new TextEncoder();
  const publish = async (sid: string, runs: LocalAgentRunSnapshot[]) => {
    const obs = h.exports.observeLocalAgentRunsList(sid);
    const done = Promise.withResolvers<void>();
    const unsub = obs.subscribe(() => done.resolve());
    const ctrl = streams.get(sid) ?? await getReady(sid).promise;
    ctrl.enqueue(encoder.encode(`event: snapshot\ndata: ${JSON.stringify({ runs })}\n\n`));
    await done.promise;
    unsub();
  };

  // 1. Standalone completed openCodeEdit run in dock: no smart-merge, no merge, no reconcile; View Diff + Discard confirm work.
  const ocCompleted = makeRun({
    runId: 'oc-done',
    sessionId: 'sess-oc-only',
    agent: 'opencode',
    description: 'Edit single config file',
    phase: 'completed',
    worktree: makeOpenCodeEditWorktree(),
  });
  await publish('sess-oc-only', [ocCompleted]);

  const dockZh = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-oc-only', t: tZh });
  const dockEn = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-oc-only', t: tEn });
  assert.match(dockZh.html, /仅审阅，不写回原项目/);
  assert.match(dockEn.html, /Review only · not written back to project/);
  assert.match(dockZh.html, />查看变更</);
  assert.match(dockZh.html, />丢弃</);
  assert.doesNotMatch(dockZh.html, /智能合并|合入|刷新对账|确认已整合|Smart merge|Merge|Reconcile/);
  assert.doesNotMatch(dockEn.html, /Smart merge|Merge|Reconcile|Confirmed integrated/);

  const viewDiffBtn = dockZh.controls.find(c => c.tag === 'button' && c.text === '查看变更');
  assert.ok(viewDiffBtn);
  viewDiffBtn.props.onClick();
  assert.deepEqual(openedSidebar, [{ runId: 'oc-done', view: 'diff' }]);

  // 2. Interactive WorktreeActions on completed vs failed openCodeEdit run: Discard requires confirmation and calls /discard only.
  h.resetHooks();
  const act1 = h.render(h.exports.WorktreeActions, { run: ocCompleted, t: tZh, discard: true });
  assert.match(act1.html, /仅审阅，不写回原项目/);
  assert.match(act1.html, />查看变更</);
  assert.match(act1.html, />丢弃</);
  assert.doesNotMatch(act1.html, /合入/);
  const discardTrigger = act1.controls.find(c => c.tag === 'button' && c.text === '丢弃')!;
  discardTrigger.props.onClick();
  const actConfirm = h.render(h.exports.WorktreeActions, { run: ocCompleted, t: tZh, discard: true });
  assert.match(actConfirm.html, />确认丢弃</);
  assert.match(actConfirm.html, />取消</);
  const confirmDiscardBtn = actConfirm.controls.find(c => c.tag === 'button' && c.text === '确认丢弃')!;
  await confirmDiscardBtn.props.onClick();
  assert.equal(posts.length, 1);
  assert.match(posts[0]!.url, /\/runs\/discard$/);
  assert.deepEqual(posts[0]!.body, { runId: 'oc-done' });

  // Failed openCodeEdit run: View Diff is omitted, Discard (confirm) is retained.
  h.resetHooks();
  const ocFailed = makeRun({
    runId: 'oc-fail',
    sessionId: 'sess-oc-only',
    agent: 'opencode',
    phase: 'failed',
    worktree: makeOpenCodeEditWorktree(),
  });
  const actFailed = h.render(h.exports.WorktreeActions, { run: ocFailed, t: tZh, discard: true });
  assert.doesNotMatch(actFailed.html, />查看变更</);
  assert.doesNotMatch(actFailed.html, /合入/);
  assert.match(actFailed.html, />丢弃</);
  assert.match(actFailed.html, /仅审阅，不写回原项目/);

  // 3. Mixed session (Codex mergeable + OpenCode openCodeEdit): only the Codex row offers a merge.
  const codexPending = makeRun({
    runId: 'cx-pend',
    sessionId: 'sess-mix',
    agent: 'codex',
    description: 'Codex feature change',
    receipt, worktree: makeWorktree({ branch: 'octopus/cx-pend', directoryIdentity: '1/2' }),
  });
  const ocReview = makeRun({
    runId: 'oc-rev',
    sessionId: 'sess-mix',
    agent: 'opencode',
    description: 'OpenCode single file review',
    worktree: makeOpenCodeEditWorktree(),
  });
  await publish('sess-mix', [codexPending, ocReview]);

  h.resetHooks();
  const mixedDock = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-mix', t: tZh });
  assert.match(mixedDock.html, /仅审阅，不写回原项目/);
  assert.deepEqual(mixedDock.controls.filter(c => c.props['data-manual-merge']).map(c => c.props['data-manual-merge']), ['cx-pend']);
  assert.equal(posts.length, 1, 'no merge requests while rendering');

  // 4. Activity Badge & Section + ToolView respect review-only isolation.
  const badge = h.render(h.exports.LocalAgentActivityBadge, { sessionId: 'sess-mix', t: tZh });
  assert.match(badge.html, /1 个待合入/);
  assert.doesNotMatch(badge.html, /2 个待合入/);

  const activity = h.render(h.exports.LocalAgentActivitySection, { sessionId: 'sess-mix', t: tZh });
  assert.match(activity.html, /仅审阅，不写回原项目/);
  assert.match(activity.html, /Codex feature change/);

  const toolCard = h.render(h.exports.LocalAgentDelegateToolView, {
    t: tZh,
    sessionId: 'sess-mix',
    phase: 'result',
    block: {
      callId: 'c-oc',
      call: { argsRaw: JSON.stringify({ agent: 'opencode' }) },
      content: [{ type: 'text', text: JSON.stringify({ runId: 'oc-rev', status: 'completed', agent: 'opencode', worktree: ocReview.worktree }) }],
    },
    useDisclosure: () => ({ expanded: true, toggle() {} }),
  });
  assert.match(toolCard.html, /仅审阅，不写回原项目/);
  assert.doesNotMatch(toolCard.html, /待合并/);
  assert.doesNotMatch(toolCard.html, /快速合入|合入主分支/);
  assert.match(toolCard.html, />查看变更</);
  assert.match(toolCard.html, />丢弃</);
});

test('LocalAgentSessionView and WorktreeDiffReviewer hide unsupported merge/conflict/resume/queue/handoff for openCodeEdit while keeping View Diff and Discard confirm', async () => {
  const posts: string[] = [];
  const ocWt = makeOpenCodeEditWorktree();
  const ocCompleted = makeRun({
    runId: 'oc-sess-1',
    agent: 'opencode',
    phase: 'completed',
    canResume: true, // Even if a stale flag says true, UI must refuse resume/queue/notes/conflict resolution.
    queuedPrompts: [{ id: 'q1', prompt: 'should not render queue', createdAt: 1000 }],
    worktree: ocWt,
    transcript: [{ id: 'm1', kind: 'message', startedAt: 1000, updatedAt: 1500, text: 'Edited src/app.ts' }],
  });
  const ocLive = makeRun({
    runId: 'oc-sess-live',
    agent: 'opencode',
    phase: 'running',
    canCancel: true,
    canResume: false,
    worktree: ocWt,
  });
  const ocFailed = makeRun({
    runId: 'oc-sess-fail',
    agent: 'opencode',
    phase: 'failed',
    canResume: false,
    worktree: ocWt,
  });
  const codexCompleted = makeRun({
    runId: 'cx-sess-1',
    agent: 'codex',
    phase: 'completed',
    canResume: true,
    worktree: makeWorktree(),
  });

  const runsById = new Map<string, LocalAgentRunSnapshot>([
    [ocCompleted.runId, ocCompleted],
    [ocLive.runId, ocLive],
    [ocFailed.runId, ocFailed],
    [codexCompleted.runId, codexCompleted],
  ]);

  const entrySource = `
    export { LocalAgentSessionInner } from './src/ui/LocalAgentSessionView.tsx';
    export { WorktreeDiffReviewer } from './src/ui/WorktreeDiffReviewer.tsx';
  `;

  const h = await loadStatefulUiBundle(entrySource, {
    window: {
      location: new URL('https://example.test/dsh/chat'),
      addEventListener() {},
      removeEventListener() {},
    },
    document: {
      baseURI: 'https://example.test/dsh/',
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    },
    fetch: async (url: string, init: RequestInit) => {
      const parsed = new URL(url);
      if (init.method === 'POST') {
        posts.push(parsed.pathname);
        return Response.json({ ok: true });
      }
      if (parsed.pathname.endsWith('/agents/status')) {
        return Response.json({
          agents: [
            { id: 'codex', label: 'Codex', enabled: true, available: true, models: [{ id: 'gpt-5', label: 'GPT-5', efforts: [] }] },
          ],
        });
      }
      const match = parsed.pathname.match(/\/runs\/([^/]+)$/);
      if (match) {
        const run = runsById.get(match[1]!);
        return run ? Response.json({ run }) : new Response('not found', { status: 404 });
      }
      return Response.json({ runs: [] });
    },
  });

  // Render LocalAgentSessionInner via WorktreeDiffReviewer + direct snapshot injection?
  // Wait: initial render with fetch in SSR has loading=true until SSE/fetch resolves, so let's test WorktreeDiffReviewer directly
  // AND verify LocalAgentSessionInner source + mounted stream hydration!
  // Let's also check WorktreeDiffReviewer for openCodeEdit vs Codex:
  const diffPayload = {
    runId: 'oc-sess-1',
    worktree: ocWt,
    files: [{ path: 'src/app.ts', status: 'modified' as const, additions: 2, deletions: 1 }],
    diff: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,2 @@\n-old\n+new\n+extra\n',
    truncated: false,
    hasChanges: true,
  };

  h.resetHooks();
  const parsedFiles = parseUnifiedDiff(diffPayload.diff);
  const ocDiffView = h.render(h.exports.WorktreeDiffReviewer, {
    runId: 'oc-sess-1',
    worktree: ocWt,
    diffData: diffPayload,
    parsedFiles,
    loadingDiff: false,
    live: false,
    canResume: true,
    t: tZh,
    focusFile: null,
    onClose() {},
    onRefresh() {},
    diffMode: 'split',
    onDiffModeChange() {},
    wrapLines: false,
    onWrapLinesChange() {},
    ignoreWhitespace: false,
    onIgnoreWhitespaceChange() {},
    hideGenerated: true,
    onHideGeneratedChange() {},
    viewedFiles: new Set<string>(),
    onToggleViewed() {},
    annotations: [{ id: 'a1', file: 'src/app.ts', line: 1, side: 'new', code: 'new', note: 'note' }],
    onSaveAnnotation() {},
    onDeleteAnnotation() {},
    onClearAnnotations() {},
    onSendAnnotations: async () => {},
    confirmAction: 'merge', // Even if passed 'merge', openCodeEdit must never render merge confirmation banner.
    onConfirmActionChange() {},
    busyAction: null,
    feedback: { tone: 'error', text: 'conflict', conflict: true },
    onDiscard: async () => {},
  });

  assert.match(ocDiffView.html, /仅审阅，不写回原项目/);
  assert.match(ocDiffView.html, />丢弃改动</);
  assert.doesNotMatch(ocDiffView.html, />合入</);
  assert.doesNotMatch(ocDiffView.html, />确认合并</);
  assert.doesNotMatch(ocDiffView.html, />交给它自己解冲突</);
  assert.doesNotMatch(ocDiffView.html, /打包发送/);
  const gutterBtns = ocDiffView.controls.filter(c => c.tag === 'button' && c.props.className === 'oct-dv-gutter-btn');
  assert.ok(gutterBtns.length > 0);
  assert.equal(gutterBtns.every(btn => btn.props.disabled === true), true);

  // Confirm discard subbar still works for openCodeEdit in WorktreeDiffReviewer.
  let discarded = false;
  h.resetHooks();
  const ocDiscardView = h.render(h.exports.WorktreeDiffReviewer, {
    runId: 'oc-sess-1',
    worktree: ocWt,
    diffData: diffPayload,
    parsedFiles: [],
    loadingDiff: false,
    live: false,
    canResume: false,
    t: tZh,
    focusFile: null,
    onClose() {},
    onRefresh() {},
    diffMode: 'split',
    onDiffModeChange() {},
    wrapLines: false,
    onWrapLinesChange() {},
    ignoreWhitespace: false,
    onIgnoreWhitespaceChange() {},
    hideGenerated: true,
    onHideGeneratedChange() {},
    viewedFiles: new Set<string>(),
    onToggleViewed() {},
    annotations: [],
    onSaveAnnotation() {},
    onDeleteAnnotation() {},
    onClearAnnotations() {},
    onSendAnnotations: async () => {},
    confirmAction: 'discard',
    onConfirmActionChange() {},
    busyAction: null,
    feedback: null,
    onDiscard: async () => { discarded = true; },
  });
  assert.match(ocDiscardView.html, />确认丢弃</);
  const confirmBtn = ocDiscardView.controls.find(c => c.tag === 'button' && c.text === '确认丢弃')!;
  await confirmBtn.props.onClick();
  assert.equal(discarded, true);

  // Control: ordinary Codex worktree keeps Merge, Send Notes, and enabled gutter buttons.
  h.resetHooks();
  const codexWt = makeWorktree({ directoryIdentity: '1/2' });
  const cxDiffView = h.render(h.exports.WorktreeDiffReviewer, {
    runId: 'cx-sess-1',
    run: makeRun({ runId: 'cx-sess-1', receipt, worktree: codexWt }),
    worktree: codexWt,
    diffData: { ...diffPayload, runId: 'cx-sess-1', worktree: codexWt },
    parsedFiles,
    loadingDiff: false,
    live: false,
    canResume: true,
    t: tZh,
    focusFile: null,
    onClose() {},
    onRefresh() {},
    diffMode: 'split',
    onDiffModeChange() {},
    wrapLines: false,
    onWrapLinesChange() {},
    ignoreWhitespace: false,
    onIgnoreWhitespaceChange() {},
    hideGenerated: true,
    onHideGeneratedChange() {},
    viewedFiles: new Set<string>(),
    onToggleViewed() {},
    annotations: [{ id: 'a1', file: 'src/app.ts', line: 1, side: 'new', code: 'new', note: 'note' }],
    onSaveAnnotation() {},
    onDeleteAnnotation() {},
    onClearAnnotations() {},
    onSendAnnotations: async () => {},
    confirmAction: null,
    onConfirmActionChange() {},
    busyAction: null,
    feedback: { tone: 'error', text: 'conflict', conflict: true },
    onDiscard: async () => {},
  });
  assert.doesNotMatch(cxDiffView.html, /仅审阅，不写回原项目/);
  assert.match(cxDiffView.html, />合入</);
  assert.match(cxDiffView.html, />丢弃改动</);
  assert.doesNotMatch(cxDiffView.html, />交给它自己解冲突</);
  assert.match(cxDiffView.html, /打包发送 1 条批注/);
  assert.equal(posts.length, 0);
});

test('LocalAgentSessionInner (standalone & workbench) and OctopusWorkbench enforce openCodeEdit restrictions after run data loads', async t => {
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const streamReady = new Map<string, PromiseWithResolvers<ReadableStreamDefaultController<Uint8Array>>>();
  const getReady = (sid: string) => {
    let p = streamReady.get(sid);
    if (!p) {
      p = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
      streamReady.set(sid, p);
    }
    return p;
  };
  const posts: string[] = [];

  const ocWt = makeOpenCodeEditWorktree();
  const ocCompleted = makeRun({
    runId: 'oc-sv-done',
    sessionId: 'sess-wb',
    agent: 'opencode',
    description: 'OpenCode single file edit',
    phase: 'completed',
    canResume: true,
    queuedPrompts: [{ id: 'q1', prompt: 'queued-not-supported', createdAt: 1000 }],
    worktree: ocWt,
    transcript: [{ id: 'm1', kind: 'message', startedAt: 1000, updatedAt: 1500, text: 'Done' }],
  });
  const ocLive = makeRun({
    runId: 'oc-sv-live',
    sessionId: 'sess-wb',
    agent: 'opencode',
    description: 'OpenCode live edit',
    phase: 'running',
    canCancel: true,
    canResume: false,
    worktree: ocWt,
  });
  const ocFailed = makeRun({
    runId: 'oc-sv-fail',
    sessionId: 'sess-wb',
    agent: 'opencode',
    description: 'OpenCode failed edit',
    phase: 'failed',
    canResume: false,
    worktree: ocWt,
  });
  const codexDone = makeRun({
    runId: 'cx-sv-done',
    sessionId: 'sess-wb',
    agent: 'codex',
    description: 'Codex normal edit',
    phase: 'completed',
    canResume: true,
    receipt, worktree: makeWorktree({ branch: 'octopus/cx-sv', directoryIdentity: '1/2' }),
  });

  const entrySource = `
    export { LocalAgentSessionInner } from './src/ui/LocalAgentSessionView.tsx';
    export { OctopusWorkbench } from './src/ui/OctopusWorkbench.tsx';
    export { observeLocalAgentRunsList } from './src/ui/local-agent-runs-client.ts';
    export { openWorkbench } from './src/ui/octopus-navigation.ts';
  `;

  // Provide a minimal localStorage and window/document for LocalAgentSessionView + OctopusWorkbench.
  const storage = new Map<string, string>();
  const h = await loadStatefulUiBundle(entrySource, {
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
      removeItem: (k: string) => { storage.delete(k); },
    },
    window: {
      location: new URL('https://example.test/dsh/chat'),
      addEventListener() {},
      removeEventListener() {},
    },
    document: {
      baseURI: 'https://example.test/dsh/',
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    },
    fetch: async (url: string, init: RequestInit) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/runs/stream')) {
        const detailRunId = parsed.searchParams.get('runId');
        if (detailRunId) {
          const found = allRuns.find(r => r.runId === detailRunId);
          return new Response(new ReadableStream({
            start(controller) {
              streams.set(`detail:${detailRunId}`, controller);
              if (found) {
                controller.enqueue(encoder.encode(`event: snapshot\ndata: ${JSON.stringify({ run: found })}\n\n`));
              } else {
                controller.enqueue(encoder.encode('event: not_found\ndata: {}\n\n'));
              }
            },
          }));
        }
        const sid = parsed.searchParams.get('sessionId') ?? '__all__';
        return new Response(new ReadableStream({
          start(controller) {
            streams.set(sid, controller);
            getReady(sid).resolve(controller);
          },
        }));
      }
      if (init.method === 'POST') {
        posts.push(parsed.pathname);
        return Response.json({ ok: true });
      }
      if (parsed.pathname.endsWith('/agents/status')) {
        return Response.json({
          agents: [
            { id: 'codex', label: 'Codex', enabled: true, available: true, models: [{ id: 'gpt-5', label: 'GPT-5', efforts: [] }] },
          ],
        });
      }
      if (parsed.pathname.endsWith('/runs') && parsed.searchParams.has('runId')) {
        const found = allRuns.find(r => r.runId === parsed.searchParams.get('runId'));
        return found ? Response.json({ run: found }) : new Response('not found', { status: 404 });
      }
      if (parsed.pathname.endsWith('/diff')) {
        return Response.json({
          mode: 'summary',
          runId: parsed.searchParams.get('runId'),
          worktree: allRuns.find(r => r.runId === parsed.searchParams.get('runId'))?.worktree,
          files: [{ path: 'src/app.ts', status: 'modified', additions: 1, deletions: 0 }],
          diff: '',
          truncated: false,
          hasChanges: true,
        });
      }
      return Response.json({ runs: [] });
    },
  });

  t.after(() => {
    h.resetHooks();
    for (const c of streams.values()) c.close();
  });

  const encoder = new TextEncoder();
  const direct = { ...ocCompleted, readOnly:false, threadId:'legacy-thread',
    evidence:{writeBoundary:'workspace-write' as const,approvalPolicy:'auto' as const} };
  delete direct.worktree;
  const allRuns = [ocCompleted, ocLive, ocFailed, codexDone,
    {...direct,runId:'oc-direct-done'}, {...direct,runId:'oc-direct-live',phase:'running',canCancel:true}];
  const obs = h.exports.observeLocalAgentRunsList(undefined);
  const ready = Promise.withResolvers<void>();
  const unsub = obs.subscribe(() => ready.resolve());
  const ctrl = streams.get('__all__') ?? await getReady('__all__').promise;
  ctrl.enqueue(encoder.encode(`event: snapshot\ndata: ${JSON.stringify({ runs: allRuns })}\n\n`));
  await ready.promise;
  unsub();

  const flush = async () => {
    for (let i = 0; i < 6; i++) await new Promise(resolve => setTimeout(resolve, 10));
  };

  // 1. Standalone sidebar LocalAgentSessionInner for completed openCodeEdit run
  h.resetHooks();
  h.render(h.exports.LocalAgentSessionInner, { runId: 'oc-sv-done', t: tZh });
  await flush();
  const svDone = h.render(h.exports.LocalAgentSessionInner, { runId: 'oc-sv-done', t: tZh });
  assert.match(svDone.html, /仅审阅，不写回原项目/);
  assert.match(svDone.html, />查看 Diff</);
  assert.match(svDone.html, />丢弃改动</);
  assert.doesNotMatch(svDone.html, />合入</);
  assert.doesNotMatch(svDone.html, />交接给其他 Agent</);
  assert.doesNotMatch(svDone.html, /queued-not-supported/);
  assert.doesNotMatch(svDone.html, /class="dtr-sv-composer/);

  // 2. Workbench mode LocalAgentSessionInner for completed openCodeEdit run
  h.resetHooks();
  h.render(h.exports.LocalAgentSessionInner, { runId: 'oc-sv-done', workbench: true, t: tZh });
  await flush();
  const wbDone = h.render(h.exports.LocalAgentSessionInner, { runId: 'oc-sv-done', workbench: true, t: tZh });
  assert.match(wbDone.html, /仅审阅，不写回原项目/);
  assert.match(wbDone.html, />全屏审阅 Diff</);
  assert.match(wbDone.html, />丢弃改动</);
  assert.doesNotMatch(wbDone.html, />合入</);
  assert.doesNotMatch(wbDone.html, />交接给其他 Agent</);
  assert.doesNotMatch(wbDone.html, /class="dtr-sv-composer/);

  // 3. Live openCodeEdit run: no composer/queue, keeps Stop button in header
  h.resetHooks();
  h.render(h.exports.LocalAgentSessionInner, { runId: 'oc-sv-live', t: tZh });
  await flush();
  const svLive = h.render(h.exports.LocalAgentSessionInner, { runId: 'oc-sv-live', t: tZh });
  assert.doesNotMatch(svLive.html, /class="dtr-sv-composer/);
  assert.match(svLive.html, />停止</);

  // 4. Failed openCodeEdit run: hides View Diff, retains Discard (with confirm)
  h.resetHooks();
  h.render(h.exports.LocalAgentSessionInner, { runId: 'oc-sv-fail', t: tZh });
  await flush();
  const svFail = h.render(h.exports.LocalAgentSessionInner, { runId: 'oc-sv-fail', t: tZh });
  assert.match(svFail.html, /仅审阅，不写回原项目/);
  assert.doesNotMatch(svFail.html, />查看 Diff</);
  assert.match(svFail.html, />丢弃改动</);
  const failDiscardBtn = svFail.controls.find(c => c.tag === 'button' && c.text === '丢弃改动')!;
  failDiscardBtn.props.onClick();
  const svFailConfirm = h.render(h.exports.LocalAgentSessionInner, { runId: 'oc-sv-fail', t: tZh });
  assert.match(svFailConfirm.html, />确认丢弃</);
  const failConfirmDiscardBtn = svFailConfirm.controls.find(c => c.tag === 'button' && c.text === '确认丢弃')!;
  await failConfirmDiscardBtn.props.onClick();

  // 5. Control: normal Codex run retains Merge, Handoff, View Diff, Discard, Composer
  h.resetHooks();
  h.render(h.exports.LocalAgentSessionInner, { runId: 'cx-sv-done', t: tZh });
  await flush();
  const svCodex = h.render(h.exports.LocalAgentSessionInner, { runId: 'cx-sv-done', t: tZh });
  assert.doesNotMatch(svCodex.html, /仅审阅，不写回原项目/);
  assert.match(svCodex.html, />查看 Diff</);
  assert.match(svCodex.html, />合入</);
  assert.match(svCodex.html, />丢弃改动</);
  assert.match(svCodex.html, /class="dtr-sv-composer"/);

  // Direct writes cannot resume or queue, even with a stale canResume flag and thread.
  for (const runId of ['oc-direct-done','oc-direct-live']) {
    h.resetHooks();
    h.render(h.exports.LocalAgentSessionInner, {runId,t:tZh});
    await flush();
    const view=h.render(h.exports.LocalAgentSessionInner, {runId,t:tZh});
    assert.doesNotMatch(view.html,/class="dtr-sv-composer|queued-not-supported/);
    assert.match(view.html,/直接写入只执行一轮/);
    if (runId==='oc-direct-live') assert.match(view.html,/>停止</);
  }

  // 6. OctopusWorkbench: 'changes' ("待合并") filter counts only Codex (1), not openCodeEdit
  h.resetHooks();
  h.exports.openWorkbench('tasks', 'oc-sv-done');
  const wb = h.render(h.exports.OctopusWorkbench, {
    t: tZh,
    config: createDefaultRoutingConfig(),
    renderEditor: () => null,
  });
  assert.match(wb.html, /待合并 <span>1<\/span>/);
  assert.doesNotMatch(wb.html, /待合并 <span>2<\/span>/);
  assert.match(wb.html, /data-review-only="true"/);
  assert.equal(posts.length, 1);
  assert.match(posts[0]!, /\/runs\/discard$/);
});

test('native OpenCode worktrees expose one manual merge button per current task across the dock, session and diff views', async t => {
  const sessionId = 'native-owner';
  const native = makeRun({runId:'native', sessionId, agent:'opencode', description:'Native changes',
    receipt,worktree:makeWorktree({openCodeNative:true,directoryIdentity:'1/2'}), canResume:true, threadId:'test-thread'});
  const runs = [native,
    makeRun({runId:'other',sessionId,description:'Second pending task',agent:'codex'}),
    makeRun({runId:'external',sessionId:'other-owner',description:'Wrong session'}),
    makeRun({runId:'edit',sessionId,description:'Single-file proposal',worktree:makeOpenCodeEditWorktree()})];
  const posts: {path:string; body:unknown}[] = [];
  const reads:string[]=[];
  const h=await loadStatefulUiBundle(`
    export { WorktreeActions, LocalAgentWorktreeDock } from './src/ui/LocalAgentWorktreeDock.tsx';
    export { LocalAgentSessionInner } from './src/ui/LocalAgentSessionView.tsx';
    export { WorktreeDiffReviewer } from './src/ui/WorktreeDiffReviewer.tsx';
    export { observeLocalAgentRunsList } from './src/ui/local-agent-runs-client.ts';
  `,{
    window:{location:new URL('https://example.test/'),addEventListener(){},removeEventListener(){}},
    document:{baseURI:'https://example.test/',visibilityState:'visible',addEventListener(){},removeEventListener(){}},
    fetch:async (input:string,init:RequestInit)=>{
      const url=new URL(input);
      if (init.method==='POST') {
        posts.push({path:url.pathname,body:JSON.parse(String(init.body))});
        return Response.json({ok:true,items:[{runId:native.runId,turn:1,status:'processing',stage:'reviewing'}]});
      }
      reads.push(url.pathname);
      if (url.pathname.endsWith('/stream')) {
        const data=url.searchParams.has('runId') ? {run:native} : {runs};
        return new Response(new ReadableStream({start(controller) {
          controller.enqueue(new TextEncoder().encode('event: snapshot\ndata: '+JSON.stringify(data)+'\n\n'));
          init.signal?.addEventListener('abort',()=>controller.close(),{once:true});
        }}));
      }
      if (url.pathname.endsWith('/diff')) return Response.json({runId:native.runId,worktree:native.worktree,
        mode:'summary',files:[],diff:'',hasChanges:true,truncated:false});
      return Response.json({runs});
    },
  });
  const list=h.exports.observeLocalAgentRunsList(sessionId);
  const unsubscribe=list.subscribe(()=>{});
  t.after(()=>{unsubscribe();h.resetHooks();});
  await t.waitFor(()=>assert.equal(list.getSnapshot().loading,false));
  const safe = (html:string) => {
    assert.match(html,/data-manual-merge="native"/);
    assert.doesNotMatch(html,/>合并到主分支<|>合入主分支<|>一键合入<|>交给它自己解冲突<|name="(?:dtr|dv)-merge-/);
    assert.match(html,/>丢弃(?:改动)?</);
  };
  const sessionProps={runId:native.runId,t:tZh};
  for (const workbench of [false,true]) {
    h.resetHooks();
    const render=()=>h.render(h.exports.LocalAgentSessionInner,{...sessionProps,workbench});
    let view=render();
    await t.waitFor(()=>{
      view=render();
      assert.match(view.html,workbench ? /全屏审阅 Diff/ : /查看 Diff/);
    });
    safe(view.html);
    assert.match(view.html, /button\.dtr-sv-btn\[data-manual-merge\] \{ min-height: 44px/);
    assert.match(view.html,/class="dtr-sv-composer"/);
  }
  h.resetHooks();
  const diffProps = {
    ...sessionProps,run:native,worktree:native.worktree,live:false,canResume:true,diffMode:'split',focusFile:null,
    diffData:{runId:native.runId,worktree:native.worktree,files:[],diff:'',hasChanges:true,truncated:false},parsedFiles:[],loadingDiff:false,
    viewedFiles:new Set<string>(),annotations:[{id:'n',file:'a',line:1,side:'new',code:'line',note:'inspect'}],
    confirmAction:'merge',feedback:{tone:'error',text:'conflict',conflict:true},busyAction:null,
  };
  const diff = h.render(h.exports.WorktreeDiffReviewer, diffProps);
  safe(diff.html);
  for (const stale of [{ directoryIdentity: '2/3' }, { path: '/replacement' }, { repoRoot: '/different' }]) {
    const changed = { ...native.worktree, ...stale };
    for (const props of [{ ...diffProps, worktree: changed }, { ...diffProps, diffData: { ...diffProps.diffData, worktree: changed } }])
      assert.doesNotMatch(h.render(h.exports.WorktreeDiffReviewer, props).html, /data-manual-merge="native"/);
  }
  assert.match(diff.html,/打包发送 1 条批注/);
  h.resetHooks();
  const dock=h.render(h.exports.LocalAgentWorktreeDock,{sessionId,t:tZh});
  assert.deepEqual(dock.controls.filter(c => c.props['data-manual-merge']).map(c => c.props['data-manual-merge']), ['native']);
  assert.doesNotMatch(dock.html, /Wrong session/);
  assert.deepEqual(posts, []);
});

test('LocalAgentWorktreeDock adapts single-item tray vs multi-item collapsible panel and supports clickable title and inline confirm', async t => {
  const openedSidebar: Array<{ runId: string; view?: string }> = [];
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const streamReady = new Map<string, PromiseWithResolvers<ReadableStreamDefaultController<Uint8Array>>>();
  const getReady = (sid: string) => {
    let p = streamReady.get(sid);
    if (!p) {
      p = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
      streamReady.set(sid, p);
    }
    return p;
  };
  const h = await loadStatefulUiBundle(`
    export { LocalAgentWorktreeDock, SessionWorktrees } from './src/ui/LocalAgentWorktreeDock.tsx';
    export { observeLocalAgentRunsList, registerLocalAgentSidebarOpener } from './src/ui/local-agent-runs-client.ts';
  `, {
    window: { location: new URL('https://example.test/dsh/chat'), addEventListener() {}, removeEventListener() {} },
    document: { baseURI: 'https://example.test/dsh/', visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    fetch: async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/runs/stream')) {
        const sid = parsed.searchParams.get('sessionId') ?? '__all__';
        return new Response(new ReadableStream({
          start(controller) {
            streams.set(sid, controller);
            getReady(sid).resolve(controller);
          },
        }));
      }
      return Response.json({ runs: [] });
    },
  });
  t.after(() => {
    for (const c of streams.values()) c.close();
    h.resetHooks();
  });
  h.exports.registerLocalAgentSidebarOpener((runId: string, view?: string) => {
    openedSidebar.push({ runId, ...(view ? { view } : {}) });
  });
  const encoder = new TextEncoder();
  const publish = async (sid: string, runs: LocalAgentRunSnapshot[]) => {
    const obs = h.exports.observeLocalAgentRunsList(sid);
    const done = Promise.withResolvers<void>();
    const unsub = obs.subscribe(() => done.resolve());
    const ctrl = streams.get(sid) ?? await getReady(sid).promise;
    ctrl.enqueue(encoder.encode(`event: snapshot\ndata: ${JSON.stringify({ runs })}\n\n`));
    await done.promise;
    unsub();
  };

  const r1 = makeRun({
    runId: 'single-1',
    sessionId: 'sess-layout',
    agent: 'codex',
    agentLabel: 'Codex',
    description: 'Refine dock layout',
    receipt,
    worktree: makeWorktree({ branch: 'octopus/lar-single', baseBranch: 'main', directoryIdentity: '1/10' }),
  });
  const rHist = makeRun({
    runId: 'hist-1',
    sessionId: 'sess-layout',
    agent: 'codex',
    description: 'Merged cleanup',
    worktree: makeWorktree({ branch: 'octopus/lar-hist', status: 'merged', mergeCommit: 'a'.repeat(40) }),
  });
  await publish('sess-layout', [r1, rHist]);

  const singleDock = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-layout', t: tZh });
  assert.match(singleDock.html, /class="wt-tray"/);
  assert.match(singleDock.html, /class="wt-task wt-task-single" data-run-id="single-1"/);
  assert.doesNotMatch(singleDock.html, /<details class="wt-task-panel">/);
  assert.match(singleDock.html, /<details class="wt-task-panel wt-history-panel">/);
  assert.match(singleDock.html, /class="wt-chip wt-chip-agent">Codex<\/span>/);
  assert.match(singleDock.html, /octopus\/lar-single/);
  assert.match(singleDock.html, /→ main/);

  const titleBtn = singleDock.controls.find(c => c.tag === 'button' && c.text === 'Refine dock layout');
  assert.ok(titleBtn, 'single-item title is clickable when diff view is available');
  titleBtn.props.onClick();
  assert.deepEqual(openedSidebar, [{ runId: 'single-1', view: 'diff' }]);

  const discardBtn = singleDock.controls.find(c => c.tag === 'button' && c.text === '丢弃')!;
  discardBtn.props.onClick();
  const confirmDock = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-layout', t: tZh });
  assert.match(confirmDock.html, /class="wt-confirm-group"/);
  assert.match(confirmDock.html, /class="wt-confirm-prompt" title="丢弃 octopus\/lar-single 上的变更？"/);

  const r2 = makeRun({
    runId: 'multi-2',
    sessionId: 'sess-layout',
    agent: 'agy',
    agentLabel: 'AGY',
    description: 'Polish merge dialog',
    receipt,
    worktree: makeWorktree({ branch: 'octopus/lar-multi', baseBranch: 'main', directoryIdentity: '1/11' }),
  });
  await publish('sess-layout', [r1, r2]);
  h.resetHooks();
  const multiDock = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-layout', t: tZh });
  assert.match(multiDock.html, /<details class="wt-task-panel">/);
  assert.match(multiDock.html, /<span class="wt-count-pill">2<\/span>/);
  assert.doesNotMatch(multiDock.html, /wt-task-single/);
});

test('manualMergeBlockReason classifies every ineligible pending worktree cause without weakening manualMember', () => {
  const base = makeRun({
    runId: 'elig-1',
    sessionId: 'sess-1',
    phase: 'completed',
    readOnly: false,
    receipt,
    evidence: { writeBoundary: 'worktree', approvalPolicy: 'auto' },
    worktree: makeWorktree({ branch: 'octopus/elig-1', directoryIdentity: '1/100' }),
  });
  assert.ok(manualMember(base));
  assert.equal(manualMergeBlockReason(base), undefined);
  assert.equal(manualMergeBlockReason({ ...base, phase: 'running' }), undefined);
  assert.equal(manualMergeBlockReason({ ...base, worktree: makeOpenCodeEditWorktree() }), undefined);
  assert.equal(manualMergeBlockReason({ ...base, worktree: { ...base.worktree!, status: 'merged' } }), undefined);

  const killed = { ...base, phase: 'killed' as const };
  assert.equal(manualMember(killed), undefined);
  assert.equal(manualMergeBlockReason(killed), 'killed');
  assert.equal(manualMergeBlockCopy('killed', killed, tZh).label, '已中断 · 不可合入');
  assert.equal(manualMergeBlockCopy('killed', killed, tEn).label, 'Stopped · cannot merge');

  const failed = { ...base, phase: 'failed' as const };
  assert.equal(manualMember(failed), undefined);
  assert.equal(manualMergeBlockReason(failed), 'failed');

  const denied = { ...base, receipt: { ...receipt, policyDenials: 2 } };
  assert.equal(manualMember(denied), undefined);
  assert.equal(manualMergeBlockReason(denied), 'policy_denials');
  const deniedZh = manualMergeBlockCopy('policy_denials', denied, tZh);
  const deniedEn = manualMergeBlockCopy('policy_denials', denied, tEn);
  assert.equal(deniedZh.label, '策略拦截 · 不可合入');
  assert.match(deniedZh.title, /2/);
  assert.equal(deniedEn.label, 'Policy denied · cannot merge');
  assert.match(deniedEn.title, /2/);

  const queued = { ...base, queuedPrompts: [{ id: 'q1', prompt: 'next', createdAt: 1 }] };
  assert.equal(manualMember(queued), undefined);
  assert.equal(manualMergeBlockReason(queued), 'queued_prompts');

  const nonWorktree = { ...base, evidence: { writeBoundary: 'workspace-write' as const, approvalPolicy: 'auto' as const } };
  assert.equal(manualMember(nonWorktree), undefined);
  assert.equal(manualMergeBlockReason(nonWorktree), 'write_boundary');

  const badReceipt = { ...base, receipt: { ...receipt, source: 'host' as const, delivery: 'missing' as const } };
  assert.equal(manualMember(badReceipt), undefined);
  assert.equal(manualMergeBlockReason(badReceipt), 'invalid_receipt');

  const pubPending = {
    ...base,
    worktree: {
      ...base.worktree!,
      agentMerge: { status: 'processing' as const, turn: 1, plannedCommit: 'a'.repeat(40) },
    },
  };
  assert.equal(manualMember(pubPending), undefined);
  assert.equal(manualMergeBlockReason(pubPending), 'publication_pending');

  const handedOff = { ...base, worktree: { ...base.worktree!, handedOffToRunId: 'other-run' } };
  assert.equal(manualMember(handedOff), undefined);
  assert.equal(manualMergeBlockReason(handedOff), 'worktree_state');

  const noDirId = { ...base, worktree: { ...base.worktree!, directoryIdentity: undefined } };
  assert.equal(manualMember(noDirId), undefined);
  assert.equal(manualMergeBlockReason(noDirId), 'ineligible');
});

test('LocalAgentWorktreeDock, WorktreeActions and WorktreeMergeBlockedPill explain non-mergeable pending runs clearly', async t => {
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const streamReady = new Map<string, PromiseWithResolvers<ReadableStreamDefaultController<Uint8Array>>>();
  const getReady = (sid: string) => {
    let p = streamReady.get(sid);
    if (!p) {
      p = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
      streamReady.set(sid, p);
    }
    return p;
  };
  const h = await loadStatefulUiBundle(`
    export { LocalAgentWorktreeDock, WorktreeActions } from './src/ui/LocalAgentWorktreeDock.tsx';
    export { WorktreeMergeBlockedPill } from './src/ui/features/runs/WorktreePanel.tsx';
    export { observeLocalAgentRunsList, registerLocalAgentSidebarOpener } from './src/ui/local-agent-runs-client.ts';
  `, {
    window: { location: new URL('https://example.test/dsh/chat'), addEventListener() {}, removeEventListener() {} },
    document: { baseURI: 'https://example.test/dsh/', visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    fetch: async (url: string) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/runs/stream')) {
        const sid = parsed.searchParams.get('sessionId') ?? '__all__';
        return new Response(new ReadableStream({
          start(controller) {
            streams.set(sid, controller);
            getReady(sid).resolve(controller);
          },
        }));
      }
      return Response.json({ runs: [] });
    },
  });
  t.after(() => {
    for (const c of streams.values()) c.close();
    h.resetHooks();
  });
  h.exports.registerLocalAgentSidebarOpener(() => {});
  const encoder = new TextEncoder();
  const publish = async (sid: string, runs: LocalAgentRunSnapshot[]) => {
    const obs = h.exports.observeLocalAgentRunsList(sid);
    const done = Promise.withResolvers<void>();
    const unsub = obs.subscribe(() => done.resolve());
    const ctrl = streams.get(sid) ?? await getReady(sid).promise;
    ctrl.enqueue(encoder.encode(`event: snapshot\ndata: ${JSON.stringify({ runs })}\n\n`));
    await done.promise;
    unsub();
  };

  const killedRun = makeRun({
    runId: 'lar-killed',
    sessionId: 'sess-blocked',
    agent: 'codex',
    agentLabel: 'Codex',
    description: 'Redesign dock',
    phase: 'killed',
    receipt: { source: 'host_cancel', delivery: 'missing', acceptance: 'not_requested', sideEffects: 'unknown' },
    worktree: makeWorktree({ branch: 'octopus/lar-killed', baseBranch: 'main', directoryIdentity: '1/20' }),
  });
  const deniedRun = makeRun({
    runId: 'lar-denied',
    sessionId: 'sess-blocked',
    agent: 'codex',
    agentLabel: 'Codex',
    description: 'Redesign dock',
    phase: 'completed',
    receipt: { ...receipt, policyDenials: 2 },
    worktree: makeWorktree({ branch: 'octopus/lar-denied', baseBranch: 'main', directoryIdentity: '1/21' }),
  });

  await publish('sess-blocked', [killedRun, deniedRun]);

  const dockZh = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-blocked', t: tZh });
  assert.match(dockZh.html, /data-merge-blocked="killed"[^>]*data-tone="warn"[^>]*>已中断 · 不可合入<\/span>/);
  assert.match(dockZh.html, /data-merge-blocked="policy_denials"[^>]*data-tone="warn"[^>]*title="[^"]*2[^"]*"[^>]*>策略拦截 · 不可合入<\/span>/);
  assert.match(dockZh.html, /data-phase="killed"/);
  assert.match(dockZh.html, /octopus\/lar-killed/);
  assert.match(dockZh.html, /octopus\/lar-denied/);
  assert.equal(dockZh.controls.filter(c => c.props['data-manual-merge']).length, 0);
  assert.match(dockZh.html, />查看变更</);
  assert.match(dockZh.html, />丢弃</);

  const dockEn = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-blocked', t: tEn });
  assert.match(dockEn.html, />Stopped · cannot merge<\/span>/);
  assert.match(dockEn.html, />Policy denied · cannot merge<\/span>/);

  h.resetHooks();
  const pillDenied = h.render(h.exports.WorktreeMergeBlockedPill, { run: deniedRun, t: tZh });
  assert.match(pillDenied.html, /data-merge-blocked="policy_denials"[^>]*>策略拦截 · 不可合入<\/span>/);

  const eligibleRun = makeRun({
    runId: 'lar-clean',
    sessionId: 'sess-blocked',
    phase: 'completed',
    receipt,
    worktree: makeWorktree({ branch: 'octopus/lar-clean', baseBranch: 'main', directoryIdentity: '1/22' }),
  });
  h.resetHooks();
  assert.equal(h.render(h.exports.WorktreeMergeBlockedPill, { run: eligibleRun, t: tZh }).html, '');
});

test('worktreeActionStyles aligns .wt-dock-shell with DSH conversation.input.dock width and max-width constraints', async () => {
  const h = await loadStatefulUiBundle(`
    export { worktreeActionStyles } from './src/ui/LocalAgentWorktreeDock.tsx';
  `);
  const styles = String(h.exports.worktreeActionStyles);
  const dockRule = styles.match(/\.wt-dock-shell\s*\{([^}]+)\}/);
  assert.ok(dockRule, 'expected standalone .wt-dock-shell rule in worktreeActionStyles');
  const body = dockRule[1]!;
  assert.match(body, /width:\s*calc\(100% - 2 \* var\(--dsh-composer-side-clearance,\s*16px\) - 4 \* var\(--dsh-composer-dock-inset,\s*8px\)\);/);
  assert.match(body, /max-width:\s*calc\(var\(--dsh-composer-card-max-width,\s*760px\) - 4 \* var\(--dsh-composer-dock-inset,\s*8px\)\);/);
  assert.match(body, /margin:\s*0 auto;/);
});
