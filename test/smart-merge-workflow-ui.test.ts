import { loadInteractiveUiModule } from './fixtures/ui-bundle.ts';
import { worktreeFixtures } from './fixtures/worktree-ui.ts';
import { makeT } from './native-ui-helpers.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LocalAgentRunSnapshot, LocalAgentWorktreeInfo } from '../src/core/local-agent-runs.ts';
import {
  LOCAL_AGENT_SMART_MERGE_DECISION_PATH,
  LOCAL_AGENT_SMART_MERGE_PATH,
  requestSessionSmartMerge,
  requestSmartMergeDecision,
} from '../src/ui/local-agent-runs-client.ts';
import { en, zh } from '../src/ui/settings-copy.ts';
import {
  SMART_MERGE_TOAST_DURATION_MS,
  buildSessionSmartMergeHistory,
  completeSessionSmartMerge,
  getSessionSmartMergeUiState,
  clearSessionSmartMergeState,
  formatSessionSmartMergeSummary,
  formatWorktreeAgentMergeSummary,
  hasPendingWorktree,
  isPrimarySmartMergeSurface,
  latestSmartMerge,
  parseSessionSmartMergeItem,
  readWorktreeAgentMerge,
  registerSmartMergeSurface,
} from '../src/ui/worktree-agent-merge.ts';
import { groupWorkbenchRuns } from '../src/ui/workbench-grouping.ts';

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const { makeWorktree, makeRun } = worktreeFixtures({
  path: '/private/host/worktrees/secret-dir', branch: 'octopus/secret-dir', repoRoot: '/private/host/repo-root',
}, {});

async function flushAsync(): Promise<void> {
  // Drain the mocked fetch and stream microtasks before the next render.
  await new Promise<void>(resolve => setImmediate(resolve));
}

async function createWorkflowHarness(options?: {
  now?: () => number;
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
}) {
  const batchPosts: Array<{ url: string; body: any }> = [];
  const decisionPosts: Array<{ url: string; body: any }> = [];
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const streamReady = new Map<string, PromiseWithResolvers<ReadableStreamDefaultController<Uint8Array>>>();
  const runsBySession = new Map<string, LocalAgentRunSnapshot[]>();
  const deferredBatchBySession = new Map<string, PromiseWithResolvers<Response>>();
  const deferredDecisionByRun = new Map<string, PromiseWithResolvers<Response>>();
  let nextBatchHandler: (body: any) => Response = () => Response.json({ ok: true, items: [] });
  let nextDecisionHandler: (body: any) => Response = () => Response.json({ ok: false, error: 'unexpected' }, { status: 500 });

  const getStreamReady = (sid: string) => {
    let p = streamReady.get(sid);
    if (!p) {
      p = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
      streamReady.set(sid, p);
    }
    return p;
  };

  const entrySource = `
    export { LocalAgentActivityBadge, LocalAgentActivitySection } from './src/ui/LocalAgentActivitySection.tsx';
    export { MergeTimeline } from './src/ui/WorktreeMergeNotice.tsx';
    export { LocalAgentWorktreeDock } from './src/ui/LocalAgentWorktreeDock.tsx';
    export { LocalAgentDelegateToolView } from './src/ui/LocalAgentToolViews.tsx';
    export { resolveFocusIndexAfterRemoval, sessionSmartMergeStyles } from './src/ui/SessionSmartMergeControls.tsx';
    export { observeLocalAgentRunsList, registerLocalAgentSidebarOpener } from './src/ui/local-agent-runs-client.ts';
    export { groupWorkbenchRuns } from './src/ui/workbench-grouping.ts';
    export {
      SMART_MERGE_TOAST_DURATION_MS,
      clearSessionSmartMergeState,
      isRunPendingMerge,
      observeSessionSmartMergeRuns,
      registerSmartMergeSurface,
      setSmartMergeBatchExpanded, getSessionSmartMergeUiState,
      setSessionSmartMergeState,
      tryAcquireWorktreeAction,
      releaseWorktreeAction,
    } from './src/ui/worktree-agent-merge.ts';
  `;
  const { buttons, exports } = await loadInteractiveUiModule({ source: entrySource }, {
    Date: options?.now ? new Proxy(Date, { get: (target, prop) => (prop === 'now' ? options.now : Reflect.get(target, prop)) }) : Date,
    setTimeout: options?.setTimeoutFn ?? setTimeout,
    clearTimeout: options?.clearTimeoutFn ?? clearTimeout,
    setInterval,
    clearInterval,
    window: { location: new URL('https://example.test/dsh/chat') },
    document: {
      baseURI: 'https://example.test/dsh/',
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    },
    fetch: async (url: string, init: RequestInit) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/runs/stream')) {
        const sid = parsed.searchParams.get('sessionId') ?? '__all__';
        return new Response(new ReadableStream({
          start(controller) {
            streams.set(sid, controller);
            getStreamReady(sid).resolve(controller);
          },
        }));
      }
      if (init.method === 'POST' && parsed.pathname.endsWith(`/${LOCAL_AGENT_SMART_MERGE_DECISION_PATH}`)) {
        assert.equal(init.credentials, 'same-origin');
        assert.equal(init.cache, 'no-store');
        const body = JSON.parse(String(init.body));
        decisionPosts.push({ url, body });
        const deferred = body?.runId ? deferredDecisionByRun.get(body.runId) : undefined;
        if (deferred) return deferred.promise;
        return nextDecisionHandler(body);
      }
      if (init.method === 'GET' && parsed.pathname.endsWith(`/${LOCAL_AGENT_SMART_MERGE_PATH}`)) {
        const sid = parsed.searchParams.get('sessionId');
        const roots = new Set((runsBySession.get(sid!) ?? []).filter(r => r.sessionId === sid).map(r => r.worktree?.repoRoot));
        return Response.json({ ok: true, targets: [...roots].map(repoRoot => ({ repoRoot, preferred: 'main', branches: ['main'] })) });
      }
      if (init.method === 'POST' && parsed.pathname.endsWith(`/${LOCAL_AGENT_SMART_MERGE_PATH}`)) {
        assert.equal(init.credentials, 'same-origin');
        assert.equal(init.cache, 'no-store');
        const body = JSON.parse(String(init.body));
        batchPosts.push({ url, body });
        const deferred = body?.sessionId ? deferredBatchBySession.get(body.sessionId) : undefined;
        if (deferred) return deferred.promise;
        return nextBatchHandler(body);
      }
      if (parsed.pathname.endsWith('/runs')) {
        const sid = parsed.searchParams.get('sessionId') ?? '__all__';
        return Response.json({ runs: runsBySession.get(sid) ?? [] });
      }
      return Response.json({ runs: [] });
    },
  });

  const unsubscribers: Array<() => void> = [];
  const waitUpdates = new Map<string, PromiseWithResolvers<void>>();
  const encoder = new TextEncoder();

  const subscribe = (sessionId: string) => {
    const obs = exports.observeLocalAgentRunsList(sessionId);
    unsubscribers.push(obs.subscribe(() => {
      const w = waitUpdates.get(sessionId);
      if (w) {
        waitUpdates.delete(sessionId);
        w.resolve();
      }
    }));
  };

  const publish = async (sessionId: string, runs: LocalAgentRunSnapshot[]) => {
    runsBySession.set(sessionId, runs);
    const ctrl = streams.get(sessionId) ?? await getStreamReady(sessionId).promise;
    const pending = Promise.withResolvers<void>();
    waitUpdates.set(sessionId, pending);
    ctrl.enqueue(encoder.encode(`event: snapshot\ndata: ${JSON.stringify({ runs })}\n\n`));
    await pending.promise;
    await exports.observeLocalAgentRunsList(sessionId).refreshTargets();
  };

  const publishUpdate = async (sessionId: string, run: LocalAgentRunSnapshot) => {
    const prev = runsBySession.get(sessionId) ?? [];
    const idx = prev.findIndex(r => r.runId === run.runId);
    runsBySession.set(sessionId, idx >= 0 ? prev.map((r, i) => (i === idx ? run : r)) : [run, ...prev]);
    const ctrl = streams.get(sessionId) ?? await getStreamReady(sessionId).promise;
    const pending = Promise.withResolvers<void>();
    waitUpdates.set(sessionId, pending);
    ctrl.enqueue(encoder.encode(`event: update\ndata: ${JSON.stringify({ run })}\n\n`));
    await pending.promise;
    await exports.observeLocalAgentRunsList(sessionId).refreshTargets();
  };

  const render = (Component: any, props: Record<string, unknown>) => {
    buttons.length = 0;
    const html = renderToStaticMarkup(React.createElement(Component, props));
    return { html, buttons: [...buttons] };
  };

  const dispose = () => {
    exports.clearSessionSmartMergeState();
    for (const unsub of unsubscribers) unsub();
    for (const ctrl of streams.values()) ctrl.close();
  };

  return {
    exports,
    batchPosts,
    decisionPosts,
    runsBySession,
    deferredBatchBySession,
    deferredDecisionByRun,
    setBatchHandler(fn: (body: any) => Response) { nextBatchHandler = fn; },
    setDecisionHandler(fn: (body: any) => Response) { nextDecisionHandler = fn; },
    subscribe,
    publish,
    publishUpdate,
    render,
    dispose,
  };
}

test('extended smart-merge DTO parsers preserve fields, drop unknown optional enums safely, preserve acknowledgedWithoutProof batch info, and validate/dedup decision requests', async t => {
  const full = parseSessionSmartMergeItem({
    runId: 'r-1',
    turn: 2,
    status: 'needs_attention',
    batchId: 'batch-42',
    batchStartedAt: 500,
    stage: 'awaiting_decision',
    outcome: 'conflict',
    reason: 'conflict',
    commit: 'abcdef1234567890',
    targetBranch: 'release/2.4',
    paths: ['src/a.ts', ' src/b.ts ', 'src/a.ts', ''],
    decisionToken: 'nonce-secret-42',
    cleanup: 'retained',
    updatedAt: 550,
  });
  assert.deepEqual(full, {
    runId: 'r-1',
    turn: 2,
    status: 'needs_attention',
    batchId: 'batch-42',
    batchStartedAt: 500,
    stage: 'awaiting_decision',
    outcome: 'conflict',
    reason: 'conflict',
    commit: 'abcdef1234567890',
    targetBranch: 'release/2.4',
    paths: ['src/a.ts', 'src/b.ts'],
    decisionToken: 'nonce-secret-42',
    cleanup: 'retained',
    updatedAt: 550,
  });

  // Unknown optional stage/outcome are ignored cleanly rather than failing the item.
  assert.deepEqual(parseSessionSmartMergeItem({
    runId: 'r-2',
    turn: 1,
    status: 'processing',
    stage: 'future_stage',
    outcome: 'future_outcome',
  }), {
    runId: 'r-2',
    turn: 1,
    status: 'processing',
  });
  assert.equal(parseSessionSmartMergeItem({ runId: 'r-2', turn: 0, status: 'merged' }), undefined);
  assert.equal(parseSessionSmartMergeItem({ runId: 'r-2', turn: 1, status: 'bogus' }), undefined);

  // acknowledgedWithoutProof retains batch metadata so the workflow card keeps the row while clearing decisionToken.
  const ackInfo = readWorktreeAgentMerge(makeWorktree({
    status: 'merged',
    acknowledgedWithoutProof: true,
    agentMerge: {
      status: 'merged',
      turn: 1,
      batchId: 'batch-ack',
      batchStartedAt: 12,
      stage: 'complete',
      outcome: 'newly_merged',
      targetBranch: 'main',
      decisionToken: 'must-strip',
    },
  }));
  assert.equal(ackInfo?.batchId, 'batch-ack');
  assert.equal(ackInfo?.outcome, 'acknowledged');
  assert.equal(ackInfo?.verified, false);
  assert.equal(ackInfo?.keptWorktree, true);
  assert.equal(ackInfo?.targetBranch, 'main');
  assert.equal(ackInfo?.decisionToken, undefined);

  // latestSmartMerge keeps in-flight processing & awaiting_decision items and ignores stale turns and foreign sessions.
  const latest = latestSmartMerge([
    makeRun({
      runId: 'r-old',
      sessionId: 's1',
      turns: 1,
      worktree: makeWorktree({ agentMerge: { status: 'merged', turn: 1, batchId: 'b1', batchStartedAt: 1 } }),
    }),
    makeRun({
      runId: 'r-proc',
      sessionId: 's1',
      turns: 2,
      worktree: makeWorktree({
        agentMerge: {
          status: 'processing',
          turn: 2,
          batchId: 'b2',
          batchStartedAt: 2,
          stage: 'reviewing',
          targetBranch: 'release/2.4',
        },
      }),
    }),
    makeRun({
      runId: 'r-stale-turn',
      sessionId: 's1',
      turns: 3,
      worktree: makeWorktree({
        agentMerge: { status: 'merged', turn: 2, batchId: 'b2', batchStartedAt: 2 },
      }),
    }),
    makeRun({
      runId: 'r-foreign',
      sessionId: 's2',
      turns: 1,
      worktree: makeWorktree({
        agentMerge: { status: 'merged', turn: 1, batchId: 'b3', batchStartedAt: 99 },
      }),
    }),
  ], 's1');
  assert.equal(latest?.phase, 'processing');
  assert.equal(latest?.batchId, 'b2');
  assert.equal(latest?.items?.length, 1);
  assert.equal(latest?.items?.[0]?.stage, 'reviewing');
  assert.equal(latest?.items?.[0]?.targetBranch, 'release/2.4');

  // Manual acknowledgement and ai_covered are never counted as Git-verified in formatSessionSmartMergeSummary.
  const ackSummaryZh = formatSessionSmartMergeSummary({
    sessionId: 's1',
    phase: 'result',
    updatedAt: 10,
    items: [
      { runId: 'r-1', turn: 1, status: 'merged', outcome: 'newly_merged' },
      { runId: 'r-2', turn: 1, status: 'merged', outcome: 'acknowledged' },
      { runId: 'r-3', turn: 1, status: 'merged', verified: false },
      { runId: 'r-4', turn: 1, status: 'merged', outcome: 'ai_covered', reviewer: 'openai/gpt-5' },
    ],
  }, makeT(zh));
  assert.equal(ackSummaryZh?.mergedCount, 1);
  assert.equal(ackSummaryZh?.aiCoveredCount, 1);
  assert.equal(ackSummaryZh?.acknowledgedCount, 1);
  assert.equal(ackSummaryZh?.attentionCount, 1);
  assert.match(ackSummaryZh?.text ?? '', /Git 核实 1 项/);
  assert.match(ackSummaryZh?.text ?? '', /AI 判定已覆盖 1 项/);
  assert.match(ackSummaryZh?.text ?? '', /1 项人工确认已整合（未核实）/);

  // Explicit ai_covered survives even when acknowledgedWithoutProof is set as a checkout-retention safeguard.
  const aiCoveredInfo = readWorktreeAgentMerge(makeWorktree({
    status: 'merged',
    acknowledgedWithoutProof: true,
    agentMerge: {
      status: 'merged',
      turn: 1,
      stage: 'complete',
      outcome: 'ai_covered',
      reviewer: 'openai/gpt-5',
      reason: 'Covered by refactor commit',
      decisionToken: 'strip-me',
    },
  }));
  assert.equal(aiCoveredInfo?.outcome, 'ai_covered');
  assert.equal(aiCoveredInfo?.verified, false);
  assert.equal(aiCoveredInfo?.decisionToken, undefined);
  assert.equal(parseSessionSmartMergeItem({ runId: 'r-ai', turn: 1, status: 'merged', outcome: 'ai_covered' })?.outcome, 'ai_covered');

  // requestSessionSmartMerge & requestSmartMergeDecision HTTP semantics + per-run dedup.
  const root = globalThis as unknown as { window?: unknown; document?: unknown; fetch: typeof fetch };
  const origWindow = root.window;
  const origDoc = root.document;
  t.after(() => {
    if (origWindow === undefined) delete root.window; else root.window = origWindow;
    if (origDoc === undefined) delete root.document; else root.document = origDoc;
    clearSessionSmartMergeState();
  });
  root.window = { location: new URL('https://example.test/dsh/chat') };
  root.document = { baseURI: 'https://example.test/dsh/' };

  const calls: Array<{ url: string; body: any }> = [];
  const defR1 = Promise.withResolvers<Response>();
  let nextRes: Response = Response.json({ ok: true, items: [] });

  t.mock.method(root, 'fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body });
    if (url.endsWith(`/${LOCAL_AGENT_SMART_MERGE_DECISION_PATH}`) && body.runId === 'r-1') {
      return defR1.promise;
    }
    return nextRes.clone();
  });

  // Invalid decision payloads never trigger fetch.
  assert.deepEqual(await requestSmartMergeDecision({
    sessionId: 's1',
    runId: 'r-1',
    turn: 1,
    batchId: 'b1',
    decisionToken: '   ',
    action: 'resolve',
  }), { ok: false, error: 'invalid_decision_request' });
  assert.equal(calls.length, 0);

  // Batch response retains full DTO fields.
  nextRes = Response.json({
    ok: true,
    batchId: 'b1',
    items: [{
      runId: 'r-1',
      turn: 1,
      batchId: 'b1',
      status: 'needs_attention',
      stage: 'awaiting_decision',
      outcome: 'conflict',
      targetBranch: 'release/2.4',
      paths: ['src/auth.ts'],
      decisionToken: 'tok-1',
    }],
  });
  const batchRes = await requestSessionSmartMerge('s1');
  assert.equal(batchRes.ok, true);
  if (batchRes.ok) {
    assert.equal(batchRes.batchId, 'b1');
    assert.equal(batchRes.items[0]?.targetBranch, 'release/2.4');
    assert.deepEqual(batchRes.items[0]?.paths, ['src/auth.ts']);
    assert.equal(batchRes.items[0]?.decisionToken, 'tok-1');
  }

  // Concurrent decision calls dedup per (sessionId, runId) while another run succeeds immediately.
  const first = requestSmartMergeDecision({
    sessionId: 's1',
    runId: 'r-1',
    turn: 1,
    batchId: 'b1',
    decisionToken: 'tok-1',
    action: 'resolve',
  });
  const dup = await requestSmartMergeDecision({
    sessionId: 's1',
    runId: 'r-1',
    turn: 1,
    batchId: 'b1',
    decisionToken: 'tok-1',
    action: 'skip',
  });
  assert.equal(dup.ok, false);
  if (!dup.ok) assert.equal(dup.duplicate, true);

  nextRes = Response.json({
    ok: true,
    item: { runId: 'r-2', turn: 1, batchId: 'b1', status: 'needs_attention', stage: 'complete', outcome: 'skipped' },
  });
  const sibling = await requestSmartMergeDecision({
    sessionId: 's1',
    runId: 'r-2',
    turn: 1,
    batchId: 'b1',
    decisionToken: 'tok-2',
    action: 'skip',
  });
  assert.equal(sibling.ok, true);

  defR1.resolve(Response.json({
    ok: true,
    item: { runId: 'r-1', turn: 1, batchId: 'b1', status: 'processing', stage: 'resolving', targetBranch: 'release/2.4' },
  }));
  const resolved = await first;
  assert.equal(resolved.ok, true);
  if (resolved.ok) assert.equal(resolved.item.stage, 'resolving');

  // 409 stale decision and 404 unsupported classification.
  nextRes = Response.json({ ok: false, error: 'stale_decision' }, { status: 409 });
  const staleRes = await requestSmartMergeDecision({
    sessionId: 's1',
    runId: 'r-3',
    turn: 1,
    batchId: 'b1',
    decisionToken: 'tok-3',
    action: 'acknowledge',
  });
  assert.equal(staleRes.ok, false);
  if (!staleRes.ok) {
    assert.equal(staleRes.stale, true);
    assert.equal(staleRes.status, 409);
  }

  nextRes = Response.json({ ok: false, error: 'not_found' }, { status: 404 });
  const unsupRes = await requestSmartMergeDecision({
    sessionId: 's1',
    runId: 'r-3',
    turn: 1,
    batchId: 'b1',
    decisionToken: 'tok-3',
    action: 'acknowledge',
  });
  assert.equal(unsupRes.ok, false);
  if (!unsupRes.ok) assert.equal(unsupRes.unsupported, true);

  // Mismatched item identity in 200 response is rejected.
  nextRes = Response.json({
    ok: true,
    item: { runId: 'wrong-run', turn: 1, batchId: 'b1', status: 'merged' },
  });
  const mismatch = await requestSmartMergeDecision({
    sessionId: 's1',
    runId: 'r-3',
    turn: 1,
    batchId: 'b1',
    decisionToken: 'tok-3',
    action: 'skip',
  });
  assert.deepEqual(mismatch, { ok: false, status: 200, error: 'invalid_smart_merge_result' });
});

test('live workflow card renders once in dock and sidebar, streams pending-POST host stages, gates and deduplicates conflict/divergence decisions across surfaces, keeps manual ack unverified, and preserves privacy', async () => {
  const h = await createWorkflowHarness();
  const openedInSidebar: string[] = [];
  let dismissedOverlayCount = 0;
  const unregisterOpener = h.exports.registerLocalAgentSidebarOpener((runId: string) => {
    openedInSidebar.push(runId);
  });
  const tZh = makeT(zh);
  const tEn = makeT(en);
  const conflictToken = 'secret-conflict-nonce-9981';
  const divergedToken = 'secret-diverged-nonce-7742';

  try {
    h.subscribe('sess-live');
    h.subscribe('sess-foreign');

    const rConflict = makeRun({
      runId: 'run-c',
      sessionId: 'sess-live',
      turns: 1,
      description: 'Refactor token verifier',
      worktree: makeWorktree({ path: '/Users/alice/secret/wt-c', repoRoot: '/Users/alice/secret/repo', branch: 'octopus/c' }),
    });
    const rDiverged = makeRun({
      runId: 'run-d',
      sessionId: 'sess-live',
      turns: 2,
      description: 'Backport migration index',
      worktree: makeWorktree({ path: '/Users/alice/secret/wt-d', repoRoot: '/Users/alice/secret/repo', branch: 'octopus/d' }),
    });
    const rAlready = makeRun({
      runId: 'run-a',
      sessionId: 'sess-live',
      turns: 1,
      description: 'Drop unused flag',
      worktree: makeWorktree({ path: '/Users/alice/secret/wt-a', repoRoot: '/Users/alice/secret/repo', branch: 'octopus/a' }),
    });
    const rForeign = makeRun({
      runId: 'run-x',
      sessionId: 'sess-foreign',
      turns: 1,
      description: 'Confidential foreign payroll fix',
      worktree: makeWorktree({
        branch: 'octopus/foreign',
        agentMerge: {
          status: 'needs_attention',
          turn: 1,
          batchId: 'batch-foreign',
          batchStartedAt: 999,
          stage: 'awaiting_decision',
          outcome: 'conflict',
          targetBranch: 'secret-branch',
          paths: ['payroll/salaries.csv'],
          decisionToken: 'foreign-nonce-0001',
        },
      }),
    });

    await h.publish('sess-live', [rConflict, rDiverged, rAlready, rForeign]);
    await h.publish('sess-foreign', [rForeign]);

    // Initial render fires zero POSTs and zero sidebar navigation callbacks, and shows no workflow card yet.
    const initialDock = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-live', t: tZh });
    assert.doesNotMatch(initialDock.html, /data-smart-merge-workflow/);
    assert.doesNotMatch(initialDock.html, /Confidential foreign payroll fix/);
    assert.equal(h.batchPosts.length, 0);
    assert.equal(h.decisionPosts.length, 0);
    assert.equal(openedInSidebar.length, 0);

    // Click 智能合入（3） with batch POST held pending.
    const deferredBatch = Promise.withResolvers<Response>();
    h.deferredBatchBySession.set('sess-live', deferredBatch);
    const startBtn = initialDock.buttons.find(b => b.props['data-smart-merge-action'] === 'session');
    assert.ok(startBtn);
    startBtn.props.onClick({ stopPropagation() {} });
    assert.equal(h.batchPosts.length, 1);

    const queuedDock = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-live', t: tZh });
    const cardIdx = queuedDock.html.indexOf('data-smart-merge-workflow=""');
    assert.equal((queuedDock.html.match(/class="smw-card"/g) ?? []).length, 1);
    assert.doesNotMatch(queuedDock.html, /class="wt-dock"/);
    for (const title of ['Refactor token verifier', 'Backport migration index', 'Drop unused flag']) {
      assert.equal(queuedDock.html.split('>' + title + '<').length - 1, 1);
    }
    assert.match(queuedDock.html, /等待开始/);
    assert.match(queuedDock.html, /共3项 · 已处理0项/);
    assert.doesNotMatch(queuedDock.html.slice(cardIdx), /<progress|检查中|审查中|合入中|解决冲突中/);

    // While batch POST is STILL pending, host streams per-item stages over SSE (using synthetic low batchStartedAt).
    const stepConflictChecking = makeRun({
      ...rConflict,
      worktree: makeWorktree({
        path: rConflict.worktree!.path,
        repoRoot: rConflict.worktree!.repoRoot,
        agentMerge: {
          status: 'processing',
          turn: 1,
          batchId: 'batch-live-1',
          batchStartedAt: 100,
          stage: 'checking',
          targetBranch: 'release/2.4',
        },
      }),
    });
    const stepDivergedReviewing = makeRun({
      ...rDiverged,
      worktree: makeWorktree({
        path: rDiverged.worktree!.path,
        repoRoot: rDiverged.worktree!.repoRoot,
        agentMerge: {
          status: 'processing',
          turn: 2,
          batchId: 'batch-live-1',
          batchStartedAt: 100,
          stage: 'reviewing',
          targetBranch: 'release/2.4',
        },
      }),
    });
    const stepAlreadyDone = makeRun({
      ...rAlready,
      worktree: makeWorktree({
        path: rAlready.worktree!.path,
        repoRoot: rAlready.worktree!.repoRoot,
        status: 'merged',
        mergedVia: 'external',
        agentMerge: {
          status: 'merged',
          turn: 1,
          batchId: 'batch-live-1',
          batchStartedAt: 100,
          stage: 'complete',
          outcome: 'already_integrated',
          targetBranch: 'release/2.4',
          commit: '1122334455667788',
          cleanup: 'removed',
        },
      }),
    });
    await h.publish('sess-live', [stepConflictChecking, stepDivergedReviewing, stepAlreadyDone]);

    for (const view of [
      h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-live', t: tZh }),
      h.render(h.exports.LocalAgentActivitySection, { sessionId: 'sess-live', t: tZh }),
    ]) {
      assert.match(view.html, /目标 release\/2\.4/);
      assert.match(view.html, /共3项 · 已处理1项/);
      assert.match(view.html, /data-disposed="1" data-total="3" data-verified="1"/);
      assert.match(view.html, /检查中/);
      assert.match(view.html, /审查中/);
      // Partial success leaves the actionable inbox immediately instead of lingering as a row.
      assert.doesNotMatch(view.html, /data-run-id="run-a"/);
      assert.doesNotMatch(view.html, /\/Users\/alice\/secret/);
      assert.doesNotMatch(view.html, /Confidential foreign payroll fix|payroll\/salaries\.csv|foreign-nonce-0001/);
    }

    // Batch resolves with one conflict awaiting decision, one diverged awaiting decision, and one already_integrated.
    const cAwaiting = makeRun({
      ...rConflict,
      worktree: makeWorktree({
        path: rConflict.worktree!.path,
        repoRoot: rConflict.worktree!.repoRoot,
        status: 'active',
        agentMerge: {
          status: 'needs_attention',
          turn: 1,
          batchId: 'batch-live-1',
          batchStartedAt: 100,
          stage: 'awaiting_decision',
          outcome: 'conflict',
          reason: 'conflict',
          targetBranch: 'release/2.4',
          paths: ['src/auth/verify.ts', 'test/auth.test.ts'],
          decisionToken: conflictToken,
        },
      }),
    });
    const dAwaiting = makeRun({
      ...rDiverged,
      worktree: makeWorktree({
        path: rDiverged.worktree!.path,
        repoRoot: rDiverged.worktree!.repoRoot,
        status: 'active',
        agentMerge: {
          status: 'needs_attention',
          turn: 2,
          batchId: 'batch-live-1',
          batchStartedAt: 100,
          stage: 'awaiting_decision',
          outcome: 'diverged',
          reason: 'diverged',
          targetBranch: 'release/2.4',
          decisionToken: divergedToken,
        },
      }),
    });
    h.runsBySession.set('sess-live', [cAwaiting, dAwaiting, stepAlreadyDone]);
    deferredBatch.resolve(Response.json({
      ok: true,
      batchId: 'batch-live-1',
      items: [
        { runId: 'run-c', ...(cAwaiting.worktree!.agentMerge as object) },
        { runId: 'run-d', ...(dAwaiting.worktree!.agentMerge as object) },
        { runId: 'run-a', ...(stepAlreadyDone.worktree!.agentMerge as object) },
      ],
    }));
    h.deferredBatchBySession.delete('sess-live');
    await flushAsync();
    await h.publish('sess-live', [cAwaiting, dAwaiting, stepAlreadyDone]);

    // Check zh + en rendering, consent disclosures, collapsed conflict paths, one decision group per task, and zero token leakage.
    const dockAwaitingZh = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-live', t: tZh });
    const dockAwaitingEn = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-live', t: tEn });
    const sidebarAwaitingZh = h.render(h.exports.LocalAgentActivitySection, {
      sessionId: 'sess-live',
      t: tZh,
      dismissOverlay: () => { dismissedOverlayCount++; },
    });

    assert.equal((dockAwaitingZh.html.match(/data-smart-merge-decision=/g) ?? []).length, 2);
    assert.match(dockAwaitingZh.html, /共3项 · 已处理1项/);
    assert.match(dockAwaitingZh.html, /2 项待处理/);
    assert.doesNotMatch(dockAwaitingZh.html, /data-run-id="run-a"/);
    assert.match(dockAwaitingZh.html, /合入 release\/2\.4（可能额外耗时，不推送远程）/);
    assert.match(dockAwaitingZh.html, />解决冲突并合入</);
    assert.match(dockAwaitingZh.html, /可续写修正或暂缓处理/);
    assert.match(dockAwaitingZh.html, />查看差异</);
    assert.doesNotMatch(dockAwaitingZh.html, />确认已整合</);
    assert.match(dockAwaitingZh.html, />暂缓处理</);
    assert.match(dockAwaitingEn.html, /target release\/2\.4/);
    assert.match(dockAwaitingEn.html, /1 of 3 handled/);
    assert.match(dockAwaitingEn.html, /Resolve conflict &amp; merge/);
    assert.match(dockAwaitingEn.html, /uses current model, may take extra time, never pushes/);
    assert.match(dockAwaitingEn.html, /Resume the task/);
    assert.doesNotMatch(dockAwaitingEn.html, /Confirm integrated/);
    assert.match(dockAwaitingEn.html, /Defer/);

    h.exports.setSmartMergeBatchExpanded('sess-live', 'batch:batch-live-1', false);
    const dockWithCollapsedSharedDetails = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-live', t: tZh });
    const sidebarWithCollapsedDetails = h.render(h.exports.LocalAgentActivitySection, { sessionId: 'sess-live', t: tZh });
    assert.match(dockWithCollapsedSharedDetails.html, />解决冲突并合入</);
    assert.doesNotMatch(dockWithCollapsedSharedDetails.html, /data-smart-merge-toggle="details"/);
    assert.doesNotMatch(sidebarWithCollapsedDetails.html, />解决冲突并合入</);
    assert.equal(h.exports.getSessionSmartMergeUiState('sess-live').expandedByBatch['batch:batch-live-1'], false);
    h.exports.setSmartMergeBatchExpanded('sess-live', 'batch:batch-live-1', true);

    for (const html of [dockAwaitingZh.html, dockAwaitingEn.html, sidebarAwaitingZh.html]) {
      assert.ok(!html.includes(conflictToken), 'Conflict decisionToken must never appear in HTML');
      assert.ok(!html.includes(divergedToken), 'Diverged decisionToken must never appear in HTML');
      assert.ok(!html.includes('/Users/alice/secret'), 'Host checkout paths must never appear in HTML');
    }
    // No decision POSTs or sidebar opens occurred automatically.
    assert.equal(h.decisionPosts.length, 0);
    assert.equal(openedInSidebar.length, 0);

    // Conflict paths start collapsed and expand cleanly on toggle across both Dock and Sidebar.
    assert.doesNotMatch(dockAwaitingZh.html, /src\/auth\/verify\.ts/);
    const pathsToggle = dockAwaitingZh.buttons.find(b => b.props['data-smart-merge-paths-toggle'] === 'run-c');
    assert.ok(pathsToggle && pathsToggle.props['aria-expanded'] === false);
    pathsToggle.props.onClick({ stopPropagation() {} });
    const dockPathsOpen = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-live', t: tZh });
    assert.match(dockPathsOpen.html, /src\/auth\/verify\.ts/);
    assert.match(dockPathsOpen.html, /test\/auth\.test\.ts/);

    // Clicking 查看差异 on diverged row in sidebar calls registered opener + dismissOverlay with zero POSTs.
    const inspectBtn = sidebarAwaitingZh.buttons.find(
      b => b.props['data-smart-merge-decision-action'] === 'inspect' && b.props['data-run-id'] === 'run-d',
    );
    assert.ok(inspectBtn && inspectBtn.props.disabled === false);
    inspectBtn.props.onClick({ stopPropagation() {} });
    assert.deepEqual(openedInSidebar, ['run-d']);
    assert.equal(dismissedOverlayCount, 1);
    assert.equal(h.decisionPosts.length, 0);

    // Clicking resolve on run-c in Dock deduplicates across repeat Dock + Sidebar clicks while run-d stays actionable!
    const defResolve = Promise.withResolvers<Response>();
    h.deferredDecisionByRun.set('run-c', defResolve);
    const dockResolveBtn = dockAwaitingZh.buttons.find(
      b => b.props['data-smart-merge-decision-action'] === 'resolve' && b.props['data-run-id'] === 'run-c',
    );
    const sidebarResolveBtn = sidebarAwaitingZh.buttons.find(
      b => b.props['data-smart-merge-decision-action'] === 'resolve' && b.props['data-run-id'] === 'run-c',
    );
    assert.ok(dockResolveBtn && sidebarResolveBtn);
    dockResolveBtn.props.onClick({ stopPropagation() {} });
    dockResolveBtn.props.onClick({ stopPropagation() {} });
    sidebarResolveBtn.props.onClick({ stopPropagation() {} });
    assert.equal(h.decisionPosts.length, 1);
    assert.deepEqual(h.decisionPosts[0]!.body, {
      sessionId: 'sess-live',
      runId: 'run-c',
      turn: 1,
      batchId: 'batch-live-1',
      decisionToken: conflictToken,
      action: 'resolve',
    });

    const dockMidResolve = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-live', t: tZh });
    const cBusyBtn = dockMidResolve.buttons.find(
      b => b.props['data-smart-merge-decision-action'] === 'resolve' && b.props['data-run-id'] === 'run-c',
    );
    const dDeferBtn = dockMidResolve.buttons.find(
      b => b.props['data-smart-merge-decision-action'] === 'skip' && b.props['data-run-id'] === 'run-d',
    );
    assert.ok(cBusyBtn && cBusyBtn.props.disabled === true && cBusyBtn.props['aria-busy'] === true);
    assert.ok(dDeferBtn && dDeferBtn.props.disabled === false, 'Sibling diverged row must stay interactive');

    // Defer on sibling row run-d while run-c decision POST is still pending!
    const dDeferred = makeRun({
      ...rDiverged,
      worktree: makeWorktree({
        path: rDiverged.worktree!.path,
        repoRoot: rDiverged.worktree!.repoRoot,
        status: 'active',
        agentMerge: {
          status: 'needs_attention',
          turn: 2,
          batchId: 'batch-live-1',
          batchStartedAt: 100,
          stage: 'complete',
          outcome: 'skipped',
          targetBranch: 'release/2.4',
        },
      }),
    });
    h.setDecisionHandler(body => {
      assert.deepEqual(body, {
        sessionId: 'sess-live',
        runId: 'run-d',
        turn: 2,
        batchId: 'batch-live-1',
        decisionToken: divergedToken,
        action: 'skip',
      });
      h.runsBySession.set('sess-live', [cAwaiting, dDeferred, stepAlreadyDone]);
      return Response.json({
        ok: true,
        item: {
          runId: 'run-d',
          turn: 2,
          batchId: 'batch-live-1',
          status: 'needs_attention',
          stage: 'complete',
          outcome: 'skipped',
          targetBranch: 'release/2.4',
        },
      });
    });
    dDeferBtn.props.onClick({ stopPropagation() {} });
    await flushAsync();
    assert.equal(h.decisionPosts.length, 2);

    // Resolve run-c decision with immediate post-decision processing item (stage: resolving) before SSE advances.
    defResolve.resolve(Response.json({
      ok: true,
      item: {
        runId: 'run-c',
        turn: 1,
        batchId: 'batch-live-1',
        status: 'processing',
        stage: 'resolving',
        targetBranch: 'release/2.4',
      },
    }));
    h.deferredDecisionByRun.delete('sess-live');
    h.deferredDecisionByRun.delete('run-c');
    await flushAsync();

    const resolvingView = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-live', t: tZh });
    assert.match(resolvingView.html, /解决冲突中/);
    assert.doesNotMatch(resolvingView.html, /data-smart-merge-decision-action="resolve"/);
    // Acknowledged run-d immediately leaves the actionable inbox and increments disposed count (2/3), NOT Git-verified (1).
    assert.doesNotMatch(resolvingView.html, /data-run-id="run-d"/);
    assert.match(resolvingView.html, /共3项 · 已处理2项/);
    assert.match(resolvingView.html, /data-disposed="2" data-total="3" data-verified="1" data-ai-covered="0" data-acknowledged="0"/);

    // Push single-run SSE update advancing run-c to merging, then newly_merged (with low batchStartedAt!).
    await h.publishUpdate('sess-live', makeRun({
      ...rConflict,
      worktree: makeWorktree({
        status: 'active',
        agentMerge: {
          status: 'processing',
          turn: 1,
          batchId: 'batch-live-1',
          batchStartedAt: 100,
          stage: 'merging',
          targetBranch: 'release/2.4',
        },
      }),
    }));
    const mergingView = h.render(h.exports.LocalAgentActivitySection, { sessionId: 'sess-live', t: tZh });
    assert.match(mergingView.html, /合入中/);

    await h.publishUpdate('sess-live', makeRun({
      ...rConflict,
      worktree: makeWorktree({
        status: 'merged',
        mergedVia: 'agent',
        agentMerge: {
          status: 'merged',
          turn: 1,
          batchId: 'batch-live-1',
          batchStartedAt: 100,
          stage: 'complete',
          outcome: 'newly_merged',
          targetBranch: 'release/2.4',
          commit: 'fedcba9876543210',
          cleanup: 'removed',
        },
      }),
    }));

    // Pending is now 0: bulk button hides and live->complete transition shows one concise dismissible notice
    // distinguishing Git-verified (2) from user-confirmed (1), with 查看记录 opening durable history.
    const toastDock = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-live', t: tZh });
    assert.doesNotMatch(toastDock.html, /data-smart-merge-action="session"/);
    assert.match(toastDock.html, /data-smart-merge-toast=""/);
    assert.match(toastDock.html, /2 项已处理，1 项已暂缓/);

    assert.doesNotMatch(toastDock.html, /人工确认 1/);
    const stripStyles = (html: string) => html.replace(/<style>[\s\S]*?<\/style>/g, '');
    assert.doesNotMatch(stripStyles(toastDock.html), /data-tone="warning"|data-tone="error"/);
    const openHistoryBtn = toastDock.buttons.find(b => b.props['data-smart-merge-history-toggle'] === '');
    assert.ok(openHistoryBtn);
    openHistoryBtn.props.onClick({ stopPropagation() {} });
    const historyDock = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-live', t: tZh });
    assert.doesNotMatch(historyDock.html, /data-smart-merge-toast=""/, 'Opening history dismisses the transient toast');
    assert.match(historyDock.html, /data-smart-merge-history=""/);
    assert.match(historyDock.html, /fedcba987654/);
    assert.match(historyDock.html, /data-run-id="run-c"[^>]*data-history-category="git_newly_merged"[^>]*data-verified="true"[^>]*data-tone="success"/);
    assert.match(historyDock.html, /data-run-id="run-a"[^>]*data-history-category="git_already_integrated"[^>]*data-verified="true"[^>]*data-tone="success"/);
    assert.match(historyDock.html, /data-run-id="run-d"[^>]*data-history-category="deferred"[^>]*data-verified="false"[^>]*data-tone="neutral"/);

    // Foreign session stayed isolated and never gained sess-live's results.
    const foreignDock = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-foreign', t: tZh });
    assert.match(foreignDock.html, /Confidential foreign payroll fix/);
    assert.doesNotMatch(foreignDock.html, /Refactor token verifier|fedcba987654|release\/2\.4/);
  } finally {
    unregisterOpener();
    h.dispose();
  }
});

test('stale 409, partial unsupported_action, token-echoing error sanitization, missing-nonce gating, compact large completion, auto-merge remount, and multi-target branches recover cleanly', async () => {
  const h = await createWorkflowHarness();
  const tZh = makeT(zh);
  const tEn = makeT(en);
  const tok1 = 'tok-stale-111';
  const tok2 = 'tok-unsup-222';
  const tok3 = 'tok-err-333';
  const tokFresh = 'tok-fresh-444';

  try {
    h.subscribe('sess-rec');
    const makeRow = (id: string, title: string, outcome: string, extra: Record<string, unknown> = {}) => makeRun({
      runId: id,
      sessionId: 'sess-rec',
      turns: 1,
      description: title,
      worktree: makeWorktree({
        status: 'active',
        agentMerge: {
          status: 'needs_attention',
          turn: 1,
          batchId: 'b-rec',
          batchStartedAt: 50,
          stage: 'awaiting_decision',
          outcome,
          targetBranch: id === 'r-2' ? 'develop' : 'main',
          ...extra,
        },
      }),
    });

    const r1 = makeRow('r-1', 'Stale conflict row', 'conflict', { decisionToken: tok1 });
    const r2 = makeRow('r-2', 'Unsupported conflict row', 'conflict', { decisionToken: tok2 });
    const r3 = makeRow('r-3', 'No nonce conflict row', 'conflict');
    const r4 = makeRow('r-4', 'Wrong stage diverged row', 'diverged', { stage: 'complete', decisionToken: 'tok-ignored' });
    const r5 = makeRow('r-5', 'Error echo row', 'diverged', { decisionToken: tok3 });
    const r6 = makeRow('r-6', 'Skipped row', 'skipped', { stage: 'complete' });
    const r7 = makeRow('r-7', 'Blocked row', 'blocked', { stage: 'complete', reason: 'turn_check_failed' });
    await h.publish('sess-rec', [r1, r2, r3, r4, r5, r6, r7]);

    // Recovered straight from SSE (auto-merge / remount scenario) with zero POSTs.
    const initial = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-rec', t: tZh });
    assert.equal(h.batchPosts.length, 0);
    // Mixed target branches omit ambiguous single header target chip and display per-row targets.
    assert.doesNotMatch(initial.html, /class="smw-branch-chip"/);
    assert.match(initial.html, /→ main/);
    assert.match(initial.html, /→ develop/);
    // Skipped row r-6 stays out of the actionable inbox (it is deferred and shown in history / pending worktree actions);
    // blocked row r-7 stays visible as a genuine unresolved exception with specific reason + next step.
    assert.doesNotMatch(initial.html, /data-run-id="r-6"/);
    assert.match(initial.html, /data-run-id="r-7"[^>]*data-tone="error"[^>]*data-outcome="blocked"/);
    assert.match(initial.html, /校验未通过或审查证据不足/);
    assert.match(initial.html, /下一步：/);
    // Rows lacking decisionToken or stage=awaiting_decision NEVER render mutating buttons.
    assert.equal(initial.buttons.some(b => b.props['data-run-id'] === 'r-3' && b.props['data-smart-merge-decision-action'] === 'resolve'), false);
    assert.equal(initial.buttons.some(b => b.props['data-run-id'] === 'r-4' && b.props['data-smart-merge-decision-action'] === 'acknowledge'), false);
    // Without a registered sidebar opener, inspect button is disabled.
    const disabledInspect = initial.buttons.find(b => b.props['data-run-id'] === 'r-5' && b.props['data-smart-merge-decision-action'] === 'inspect');
    assert.ok(disabledInspect && disabledInspect.props.disabled === true);

    // 1. Stale 409 on r-1 drops its stale CTA, keeps r-2 intact, shows calm status notice.
    h.setDecisionHandler(() => Response.json({ ok: false, error: 'stale_decision' }, { status: 409 }));
    const r1Resolve = initial.buttons.find(b => b.props['data-run-id'] === 'r-1' && b.props['data-smart-merge-decision-action'] === 'resolve');
    assert.ok(r1Resolve);
    r1Resolve.props.onClick({ stopPropagation() {} });
    await flushAsync();

    const afterStale = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-rec', t: tZh });
    assert.equal(afterStale.buttons.some(b => b.props['data-run-id'] === 'r-1' && b.props['data-smart-merge-decision-action'] === 'resolve'), false);
    assert.match(afterStale.html, /data-notice-kind="stale"/);
    assert.equal(afterStale.buttons.some(b => b.props['data-run-id'] === 'r-2' && b.props['data-smart-merge-decision-action'] === 'resolve'), true);

    // 2. Partial unsupported_action on r-2 suppresses only resolve while skip stays usable.
    h.setDecisionHandler(() => Response.json({ ok: false, code: 'unsupported_action', error: 'unsupported_action' }, { status: 400 }));
    const r2Resolve = afterStale.buttons.find(b => b.props['data-run-id'] === 'r-2' && b.props['data-smart-merge-decision-action'] === 'resolve');
    assert.ok(r2Resolve);
    r2Resolve.props.onClick({ stopPropagation() {} });
    await flushAsync();

    const afterUnsup = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-rec', t: tZh });
    assert.equal(afterUnsup.buttons.some(b => b.props['data-run-id'] === 'r-2' && b.props['data-smart-merge-decision-action'] === 'resolve'), false);
    assert.equal(afterUnsup.buttons.some(b => b.props['data-run-id'] === 'r-2' && b.props['data-smart-merge-decision-action'] === 'skip'), true);
    assert.match(afterUnsup.html, /data-notice-kind="unsupported"/);

    // 2b. Endpoint-level 404 hides remaining mutating actions on r-2 while leaving sibling r-5 interactive.
    h.setDecisionHandler(() => Response.json({ ok: false, error: 'not_found' }, { status: 404 }));
    const r2Skip = afterUnsup.buttons.find(b => b.props['data-run-id'] === 'r-2' && b.props['data-smart-merge-decision-action'] === 'skip');
    assert.ok(r2Skip);
    r2Skip.props.onClick({ stopPropagation() {} });
    await flushAsync();
    const after404 = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-rec', t: tZh });
    assert.equal(after404.buttons.some(b => b.props['data-run-id'] === 'r-2' && b.props['data-smart-merge-decision-action'] === 'skip'), false);

    // 3. Transient 500 error that echoes decisionToken strips the secret nonce from rendered output.
    h.setDecisionHandler(() => Response.json({ ok: false, error: `rejected token ${tok3} temporarily` }, { status: 500 }));
    const r5Defer = after404.buttons.find(b => b.props['data-run-id'] === 'r-5' && b.props['data-smart-merge-decision-action'] === 'skip');
    assert.ok(r5Defer);
    r5Defer.props.onClick({ stopPropagation() {} });
    await flushAsync();

    const afterErr = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-rec', t: tZh });
    assert.match(afterErr.html, /data-notice-kind="error"/);
    assert.ok(!afterErr.html.includes(tok3), 'Error notice must scrub echoed decisionToken');

    // 3b. Diverged "暂缓处理" dispatches action: 'skip' and immediately removes the row from the exception inbox.
    h.setDecisionHandler(body => {
      assert.equal(body.runId, 'r-5');
      assert.equal(body.action, 'skip');
      return Response.json({
        ok: true,
        item: { runId: 'r-5', turn: 1, batchId: 'b-rec', status: 'needs_attention', stage: 'complete', outcome: 'skipped', targetBranch: 'main' },
      });
    });
    const r5Skip = afterErr.buttons.find(b => b.props['data-run-id'] === 'r-5' && b.props['data-smart-merge-decision-action'] === 'skip');
    assert.ok(r5Skip && r5Skip.text === '暂缓处理');
    r5Skip.props.onClick({ stopPropagation() {} });
    await flushAsync();
    const afterR5Skip = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-rec', t: tZh });
    assert.doesNotMatch(afterR5Skip.html, /data-run-id="r-5"/);
    assert.match(afterR5Skip.html, /data-skipped="2"/);

    // 4. Issuing a fresh rotated nonce for r-1 re-enables its decision cleanly; advancing r-1's turn removes it.
    await h.publishUpdate('sess-rec', makeRow('r-1', 'Stale conflict row', 'conflict', { decisionToken: tokFresh }));
    const afterFresh = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-rec', t: tZh });
    assert.equal(afterFresh.buttons.some(b => b.props['data-run-id'] === 'r-1' && b.props['data-smart-merge-decision-action'] === 'resolve'), true);
    assert.ok(!afterFresh.html.includes(tokFresh));

    await h.publishUpdate('sess-rec', { ...makeRow('r-1', 'Stale conflict row', 'conflict', { decisionToken: tokFresh }), turns: 2 });
    const afterTurnBump = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-rec', t: tZh });
    assert.equal(afterTurnBump.buttons.some(b => b.props['data-run-id'] === 'r-1' && b.props['data-smart-merge-decision-action'] === 'resolve'), false);

    // 5. Large terminal-only batch on initial load is NOT reconstructed in the dock, and is inspectable via sidebar Merge history.
    h.subscribe('sess-compact');
    const settledFive = Array.from({ length: 5 }, (_, i) => makeRun({
      runId: `c-${i + 1}`,
      sessionId: 'sess-compact',
      turns: 1,
      description: `Settled job ${i + 1}`,
      worktree: makeWorktree({
        status: 'merged',
        mergedVia: 'agent',
        agentMerge: {
          status: 'merged',
          turn: 1,
          batchId: 'b-compact',
          batchStartedAt: 70,
          stage: 'complete',
          outcome: i === 0 ? 'already_integrated' : 'newly_merged',
          targetBranch: 'main',
          commit: `aaa00000000${i}`,
          cleanup: 'removed',
        },
      }),
    }));
    await h.publish('sess-compact', settledFive);

    assert.equal(h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-compact', t: tEn }).html, '');
    const collapsedSidebar = h.render(h.exports.LocalAgentActivitySection, { sessionId: 'sess-compact', t: tEn });
    assert.doesNotMatch(collapsedSidebar.html, /data-smart-merge-workflow/);
    const historyToggle = collapsedSidebar.buttons.find(b => b.props['data-smart-merge-history-toggle'] === '');
    assert.ok(historyToggle && historyToggle.props['aria-expanded'] === false && historyToggle.text === 'Merge history (5)');
    historyToggle.props.onClick({ stopPropagation() {} });
    const expandedSidebar = h.render(h.exports.LocalAgentActivitySection, { sessionId: 'sess-compact', t: tEn });
    assert.match(expandedSidebar.html, /data-smart-merge-history=""/);
    assert.match(expandedSidebar.html, /Settled job 1/);
    assert.match(expandedSidebar.html, /Settled job 5/);
    const closeHistoryBtn = expandedSidebar.buttons.find(b => b.props['data-smart-merge-history-close'] === '');
    assert.ok(closeHistoryBtn);
    closeHistoryBtn.props.onClick({ stopPropagation() {} });
    assert.doesNotMatch(h.render(h.exports.LocalAgentActivitySection, { sessionId: 'sess-compact', t: tEn }).html, /data-smart-merge-history=""/);

    // 6. Cached POST result with a token that is absent in live host snapshot never mounts a mutating CTA.
    h.subscribe('sess-nocache');
    await h.publish('sess-nocache', [makeRun({ runId: 'nc-1', sessionId: 'sess-nocache', turns: 1 })]);
    h.exports.setSessionSmartMergeState('sess-nocache', {
      phase: 'result',
      batchId: 'b-nc',
      items: [{
        runId: 'nc-1',
        turn: 1,
        batchId: 'b-nc',
        status: 'needs_attention',
        stage: 'awaiting_decision',
        outcome: 'conflict',
        decisionToken: 'cached-only-nonce',
      }],
    });
    const noCacheView = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-nocache', t: tZh });
    assert.equal(noCacheView.buttons.some(b => b.props['data-smart-merge-decision-action'] === 'resolve'), false);
    assert.ok(!noCacheView.html.includes('cached-only-nonce'));

    // 7. Sidebar stays mounted at zero total runs while a manual smart-merge result is visible, then unmounts cleanly on dismiss.
    h.subscribe('sess-empty-runs');
    await h.publish('sess-empty-runs', []);
    h.exports.setSessionSmartMergeState('sess-empty-runs', {
      phase: 'result',
      batchId: 'b-empty-runs',
      items: [],
    });
    const sidebarEmptyVisible = h.render(h.exports.LocalAgentActivitySection, { sessionId: 'sess-empty-runs', t: tZh });
    assert.match(sidebarEmptyVisible.html, /data-smart-merge-workflow=""/);
    const emptyDismiss = sidebarEmptyVisible.buttons.find(b => b.props['data-smart-merge-dismiss'] === '');
    assert.ok(emptyDismiss);
    emptyDismiss.props.onClick({ stopPropagation() {} });
    assert.equal(h.render(h.exports.LocalAgentActivitySection, { sessionId: 'sess-empty-runs', t: tZh }).html, '');
  } finally {
    h.dispose();
  }
});

test('workflow CSS and source preserve compact small-width wrapping, accessible focus/touch targets, reduced motion, and zero fake progress bars', async () => {
  const h = await createWorkflowHarness();
  try {
    const styles: string = h.exports.sessionSmartMergeStyles;
    assert.match(styles, /container-type:\s*inline-size/);
    assert.match(styles, /@container \(max-width: 380px\)/);
    assert.match(styles, /:focus-visible/);
    assert.match(styles, /@media \(pointer: coarse\)/);
    assert.match(styles, /@media \(prefers-reduced-motion: reduce\)/);
  } finally {
    h.dispose();
  }

  const controlsSrc = readFileSync(join(rootDir, 'src/ui/SessionSmartMergeControls.tsx'), 'utf8');
  assert.doesNotMatch(controlsSrc, /<progress\b|setInterval\(/);
  assert.doesNotMatch(controlsSrc, /data-decision-token/);
});

test('7 legacy/terminal acknowledged rows hide immediately on fresh load without backend writes and stay inspectable in history', async () => {
  const h = await createWorkflowHarness();
  const tZh = makeT(zh);
  const tEn = makeT(en);
  try {
    h.subscribe('sess-legacy-7');
    const legacySeven = Array.from({ length: 7 }, (_, i) => makeRun({
      runId: `ack-${i + 1}`,
      sessionId: 'sess-legacy-7',
      turns: 1,
      description: `Legacy acknowledged task ${i + 1}`,
      worktree: makeWorktree({
        // Mix persisted status:'merged' and legacy status:'active' with acknowledgedWithoutProof.
        status: i < 5 ? 'merged' : 'active',
        acknowledgedWithoutProof: true,
        mergedAt: 5000 + i,
        agentMerge: {
          status: 'merged',
          turn: 1,
          batchId: 'batch-legacy-7',
          batchStartedAt: 4900,
          stage: 'complete',
          outcome: 'acknowledged',
          targetBranch: 'main',
          cleanup: 'retained',
        },
      }),
    }));

    assert.equal(latestSmartMerge(legacySeven, 'sess-legacy-7'), undefined);
    assert.equal(legacySeven.filter(hasPendingWorktree).length, 0);
    assert.equal(groupWorkbenchRuns(legacySeven)[0]?.pendingMergeCount, 0);

    await h.publish('sess-legacy-7', legacySeven);
    assert.equal(h.batchPosts.length, 0);
    assert.equal(h.decisionPosts.length, 0);

    // No archive-only dock on reload.
    assert.equal(h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-legacy-7', t: tZh }).html, '');
    assert.equal(h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-legacy-7', t: tEn }).html, '');

    // Activity badge reports zero pending merges.
    const badgeZh = h.render(h.exports.LocalAgentActivityBadge, { sessionId: 'sess-legacy-7', t: tZh });
    assert.doesNotMatch(badgeZh.html, /待合入/);

    // Sidebar renders normal runs with no workflow inbox, no toast, no orange/red badges, no 已核实合入 0/7, and a collapsed history toggle.
    const sidebarZh = h.render(h.exports.LocalAgentActivitySection, { sessionId: 'sess-legacy-7', t: tZh });
    assert.doesNotMatch(sidebarZh.html, /data-smart-merge-workflow|data-smart-merge-toast|data-smart-merge-history=""/);
    assert.doesNotMatch(sidebarZh.html, /已核实合入/);
    const stripStyles = (html: string) => html.replace(/<style>[\s\S]*?<\/style>/g, '');
    assert.doesNotMatch(stripStyles(sidebarZh.html), /data-tone="warning"|data-tone="error"/);
    assert.doesNotMatch(stripStyles(sidebarZh.html), /dtr-la-wt-subrow|dtr-la-wt-tag/);

    const toggleBtn = sidebarZh.buttons.find(b => b.props['data-smart-merge-history-toggle'] === '');
    assert.ok(toggleBtn && toggleBtn.props['aria-expanded'] === false && toggleBtn.text === '合入记录（7）');
    toggleBtn.props.onClick({ stopPropagation() {} });

    const historyOpen = h.render(h.exports.LocalAgentActivitySection, { sessionId: 'sess-legacy-7', t: tZh });
    assert.match(historyOpen.html, /data-smart-merge-history=""/);
    assert.equal((historyOpen.html.match(/<li [^>]*data-history-category="user_acknowledged"/g) ?? []).length, 7);
    assert.doesNotMatch(stripStyles(historyOpen.html), /data-tone="warning"|data-tone="error"/);
    assert.match(historyOpen.html, /人工确认（未核实）/);
    assert.equal(h.batchPosts.length, 0);
    assert.equal(h.decisionPosts.length, 0);
  } finally {
    h.dispose();
  }
});

test('mixed 7-item progressing batch counts all disposed items, hides partial completions immediately, distinguishes ai_covered and deferred, expires toast after bounded interval, and never reappears on reload', async () => {
  let fakeNow = 10_000;
  let nextTimerId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const fakeSetTimeout = ((fn: () => void, ms = 0) => {
    const id = nextTimerId++;
    timers.set(id, { at: fakeNow + ms, fn });
    return { id, unref() {} } as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  const fakeClearTimeout = ((handle: unknown) => {
    const id = typeof handle === 'number' ? handle : (handle as { id?: number } | undefined)?.id;
    if (id !== undefined) timers.delete(id);
  }) as typeof clearTimeout;
  const advanceTime = (ms: number) => {
    fakeNow += ms;
    for (const [id, entry] of [...timers.entries()]) {
      if (entry.at <= fakeNow) {
        timers.delete(id);
        entry.fn();
      }
    }
  };

  const h = await createWorkflowHarness({ now: () => fakeNow, setTimeoutFn: fakeSetTimeout, clearTimeoutFn: fakeClearTimeout });
  const tZh = makeT(zh);
  const tEn = makeT(en);
  const itemRun = (id: string, title: string, wtStatus: LocalAgentWorktreeInfo['status'], agentMerge: Record<string, unknown>, extraWt: Record<string, unknown> = {}) =>
    makeRun({
      runId: id,
      sessionId: 'sess-mix7',
      turns: 1,
      description: title,
      worktree: makeWorktree({ status: wtStatus, ...extraWt, agentMerge: { turn: 1, batchId: 'b-mix7', batchStartedAt: 9_000, targetBranch: 'main', ...agentMerge } }),
    });

  try {
    h.subscribe('sess-mix7');
    const midBatch = [
      itemRun('m1', 'Git newly merged', 'merged', { status: 'merged', stage: 'complete', outcome: 'newly_merged', commit: '1111aaaa2222' }, { mergedVia: 'agent' }),
      itemRun('m2', 'Git already in main', 'merged', { status: 'merged', stage: 'complete', outcome: 'already_integrated', commit: '3333bbbb4444' }, { mergedVia: 'external' }),
      itemRun('m3', 'AI covered task', 'merged', { status: 'merged', stage: 'complete', outcome: 'ai_covered', reviewer: 'openai/gpt-5', reason: 'Equivalent fix landed on main' }),
      itemRun('m4', 'User confirmed task', 'merged', { status: 'merged', stage: 'complete', outcome: 'acknowledged' }, { acknowledgedWithoutProof: true }),
      itemRun('m5', 'Deferred task', 'active', { status: 'needs_attention', stage: 'complete', outcome: 'skipped', reason: 'user_skipped' }),
      itemRun('m6', 'Currently merging', 'active', { status: 'processing', stage: 'merging' }),
      itemRun('m7', 'Currently checking', 'active', { status: 'processing', stage: 'checking' }),
    ];
    await h.publish('sess-mix7', midBatch);

    const midZh = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-mix7', t: tZh });
    const midEn = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-mix7', t: tEn });
    assert.match(midZh.html, /共7项 · 已处理5项/);
    assert.match(midEn.html, /5 of 7 handled/);
    assert.match(midZh.html, /role="progressbar"[^>]*aria-valuenow="5"[^>]*aria-valuemin="0"[^>]*aria-valuemax="7"/);
    assert.match(midZh.html, /data-disposed="5" data-total="7" data-verified="2" data-ai-covered="1" data-acknowledged="1" data-skipped="1"/);
    for (const hiddenId of ['m1', 'm2', 'm3', 'm4', 'm5']) {
      assert.doesNotMatch(midZh.html, new RegExp(`data-run-id="${hiddenId}"`), `${hiddenId} must leave default inbox immediately`);
    }
    assert.match(midZh.html, /data-run-id="m6"[^>]*data-disposition="active"/);
    assert.match(midZh.html, /data-run-id="m7"[^>]*data-disposition="active"/);

    // Finish m6 (ai_covered) and m7 (newly_merged) -> live batch transitions to terminal with 6 completed + 1 deferred (NOT reported as all merged).
    const doneWithDefer = [
      ...midBatch.slice(0, 5),
      itemRun('m6', 'AI covered second', 'merged', { status: 'merged', stage: 'complete', outcome: 'ai_covered', reviewer: 'openai/gpt-5', reason: 'Superseded by helper' }),
      itemRun('m7', 'Git merged second', 'merged', { status: 'merged', stage: 'complete', outcome: 'newly_merged', commit: '5555cccc6666' }, { mergedVia: 'agent' }),
    ];
    await h.publish('sess-mix7', doneWithDefer);

    const toastZh = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-mix7', t: tZh });
    const toastEn = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-mix7', t: tEn });
    assert.match(toastZh.html, /data-smart-merge-toast=""[^>]*data-tone="neutral"/);
    assert.match(toastZh.html, /6 项已处理，1 项已暂缓（未合入）· 目标 main/);
    assert.match(toastEn.html, /6 handled, 1 deferred \(not merged\) · target main/);
    assert.match(toastZh.html, /Git 核实 3/);
    assert.match(toastZh.html, /AI 已覆盖 2/);
    assert.match(toastZh.html, /人工确认 1/);
    // Deferred is not a merge, and does not remain in the batch admission count.
    assert.equal(doneWithDefer.filter(run => h.exports.isRunPendingMerge(run)).length, 0);

    // Registering a dock suppresses the duplicate toast and live-region announcement on sidebar; releasing promotes sidebar.
    const unregisterDock = h.exports.registerSmartMergeSurface('sess-mix7', 'dock-primary', 'dock');
    const sidebarSuppressed = h.render(h.exports.LocalAgentActivitySection, { sessionId: 'sess-mix7', t: tZh });
    assert.doesNotMatch(sidebarSuppressed.html, /data-smart-merge-toast=""/);
    unregisterDock();
    const sidebarPromoted = h.render(h.exports.LocalAgentActivitySection, { sessionId: 'sess-mix7', t: tZh });
    assert.match(sidebarPromoted.html, /data-smart-merge-toast=""[^>]*data-live-owner="primary"/);

    // Durable history distinguishes Git-verified, AI-covered, human-acknowledged, and deferred with actor, commit, and reason.
    const history = buildSessionSmartMergeHistory({ sessionId: 'sess-mix7', runs: doneWithDefer, t: tZh, canInspectRun: true });
    assert.equal(history.length, 7);
    const byId = new Map(history.map(entry => [entry.runId, entry]));
    assert.equal(byId.get('m1')?.category, 'git_newly_merged');
    assert.equal(byId.get('m1')?.verified, true);
    assert.equal(byId.get('m1')?.commit, '1111aaaa2222');
    assert.equal(byId.get('m2')?.category, 'git_already_integrated');
    assert.equal(byId.get('m3')?.category, 'ai_covered');
    assert.equal(byId.get('m3')?.verified, false);
    assert.equal(byId.get('m3')?.actorKind, 'ai');
    assert.match(byId.get('m3')?.actorLabel ?? '', /openai\/gpt-5/);
    assert.match(byId.get('m3')?.reasonText ?? '', /Equivalent fix landed on main/);
    assert.equal(byId.get('m4')?.category, 'user_acknowledged');
    assert.equal(byId.get('m4')?.actorKind, 'user');
    assert.equal(byId.get('m5')?.category, 'deferred');
    assert.ok(history.every(entry => entry.tone === 'success' || entry.tone === 'neutral'));

    // Bounded timer expires the completion notice cleanly, and re-receiving the same terminal SSE snapshot never brings it back.
    advanceTime(SMART_MERGE_TOAST_DURATION_MS - 1);
    assert.match(h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-mix7', t: tZh }).html, /data-smart-merge-toast=""/);
    advanceTime(1);
    assert.doesNotMatch(h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-mix7', t: tZh }).html, /data-smart-merge-toast=""/);
    await h.publish('sess-mix7', doneWithDefer);
    assert.doesNotMatch(h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-mix7', t: tZh }).html, /data-smart-merge-toast=""/);

    // Pure all-completed transition renders concise '7 项已处理，目标 main' with tone="success".
    h.subscribe('sess-all7');
    const all7Start = Array.from({ length: 7 }, (_, i) => makeRun({
      runId: `a${i + 1}`,
      sessionId: 'sess-all7',
      turns: 1,
      worktree: makeWorktree({ status: 'active', agentMerge: { turn: 1, batchId: 'b-all7', batchStartedAt: fakeNow, status: 'processing', stage: 'checking', targetBranch: 'main' } }),
    }));
    const all7Done = all7Start.map(r => makeRun({
      ...r,
      worktree: makeWorktree({ status: 'merged', mergedVia: 'agent', agentMerge: { turn: 1, batchId: 'b-all7', batchStartedAt: fakeNow, status: 'merged', stage: 'complete', outcome: 'newly_merged', targetBranch: 'main', commit: `deadbeef000${r.runId}` } }),
    }));
    await h.publish('sess-all7', all7Start);
    await h.publish('sess-all7', all7Done);
    const all7Toast = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-all7', t: tZh });
    assert.match(all7Toast.html, /data-smart-merge-toast=""[^>]*data-tone="success"/);
    assert.match(all7Toast.html, />7 项已处理，目标 main</);

    // Simulating a page refresh (fresh runtime harness) never replays the terminal completion toast.
    const reloaded = await createWorkflowHarness();
    try {
      reloaded.subscribe('sess-all7');
      await reloaded.publish('sess-all7', all7Done);
      assert.equal(reloaded.render(reloaded.exports.LocalAgentWorktreeDock, { sessionId: 'sess-all7', t: tZh }).html, '');
      assert.equal(reloaded.batchPosts.length, 0);
    } finally {
      reloaded.dispose();
    }
  } finally {
    h.dispose();
  }
});

test('cross-surface pending counts agree for mixed auto/manual runs, blocked awaiting_decision exposes only skip, mixed sessions preserve new batches, focus helper tracks removals, and zh/en copy preserves merge guarantees', async () => {
  const h = await createWorkflowHarness();
  const tZh = makeT(zh);
  try {
    // Primary surface arbiter promotes sidebar only after dock unmounts.
    const uDock = registerSmartMergeSurface('s-arb', 'd1', 'dock');
    const uSide = registerSmartMergeSurface('s-arb', 's1', 'sidebar');
    assert.equal(isPrimarySmartMergeSurface('s-arb', 'd1', 'dock'), true);
    assert.equal(isPrimarySmartMergeSurface('s-arb', 's1', 'sidebar'), false);
    uDock();
    assert.equal(isPrimarySmartMergeSurface('s-arb', 's1', 'sidebar'), true);
    uSide();

    // Mixed automatic + manual + ai_covered + acknowledged + skipped + live runs agree across dock, badge, sidebar, and workbench grouping.
    h.subscribe('sess-counts');
    h.subscribe('sess-b');
    const mixedRuns: LocalAgentRunSnapshot[] = [
      makeRun({ runId: 'p-plain', sessionId: 'sess-counts', description: 'Plain pending' }),
      makeRun({
        runId: 'p-blocked',
        sessionId: 'sess-counts',
        description: 'Blocked overlap',
        worktree: makeWorktree({
          status: 'active',
          agentMerge: { turn: 1, batchId: 'b-cnt', batchStartedAt: 100, status: 'needs_attention', stage: 'awaiting_decision', outcome: 'blocked', reason: 'overlapping_changes', decisionToken: 'tok-blk' },
        }),
      }),
      makeRun({
        runId: 'p-skipped',
        sessionId: 'sess-counts',
        description: 'Deferred branch',
        worktree: makeWorktree({
          status: 'active',
          agentMerge: { turn: 1, batchId: 'b-cnt', batchStartedAt: 100, status: 'needs_attention', stage: 'complete', outcome: 'skipped', reason: 'user_skipped' },
        }),
      }),
      makeRun({ runId: 'done-manual', sessionId: 'sess-counts', description: 'Manual UI merge', worktree: makeWorktree({ status: 'merged', mergedVia: 'ui', mergeCommit: 'abc123456789' }) }),
      makeRun({ runId: 'done-ai', sessionId: 'sess-counts', description: 'AI covered active flag', worktree: makeWorktree({ status: 'active', agentMerge: { turn: 1, status: 'merged', stage: 'complete', outcome: 'ai_covered' } }) }),
      makeRun({ runId: 'done-ack', sessionId: 'sess-counts', description: 'Legacy ack', worktree: makeWorktree({ status: 'active', acknowledgedWithoutProof: true }) }),
      makeRun({ runId: 'live-run', sessionId: 'sess-counts', phase: 'running', description: 'Still executing' }),
    ];
    await h.publish('sess-counts', mixedRuns);

    const dock = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-counts', t: tZh });
    const badge = h.render(h.exports.LocalAgentActivityBadge, { sessionId: 'sess-counts', t: tZh });
    const sidebar = h.render(h.exports.LocalAgentActivitySection, { sessionId: 'sess-counts', t: tZh });
    const grouped = h.exports.groupWorkbenchRuns(mixedRuns);
    assert.equal(grouped[0].pendingMergeCount, 2);
    assert.doesNotMatch(dock.html, /class="wt-toggle"/);
    assert.match(dock.html, />智能合入（2）</);
    assert.match(badge.html, /2 个待合入/);
    assert.match(sidebar.html, />智能合入（2）</);
    assert.equal((sidebar.html.match(/class="dtr-la-wt-subrow"/g) ?? []).length, 0);
    assert.equal((sidebar.html.match(/class="smw-card"/g) ?? []).length, 1);

    for (const surface of [dock, sidebar]) {
      for (const title of ['Plain pending', 'Blocked overlap']) {
        assert.equal(surface.html.split('>' + title + '<').length - 1, 1);
      }
      assert.equal(surface.buttons.filter(button => button.props.className === 'wt-view').length, 1);
      assert.equal(surface.buttons.filter(button => button.props.className === 'wt-merge').length, 1);
      assert.equal(surface.buttons.filter(button => button.text === tZh('wtDiscard')).length, 1);
    }

    // Blocked awaiting_decision offers only skip (no resolve / acknowledge) and explains overlapping_changes + next step.
    const blkActions = dock.buttons.filter(b => b.props['data-run-id'] === 'p-blocked').map(b => b.props['data-smart-merge-decision-action']);
    assert.deepEqual(blkActions, ['skip', 'inspect']);
    assert.match(dock.html, /多个任务修改了相同文件路径/);
    assert.match(dock.html, /先合入其中一项后重试/);

    // Cross-action manual lock disables the per-row decision button and blocks POST.
    assert.equal(h.exports.tryAcquireWorktreeAction('p-blocked', 'merge'), true);
    const lockedDock = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-counts', t: tZh });
    const lockedSkip = lockedDock.buttons.find(b => b.props['data-run-id'] === 'p-blocked' && b.props['data-smart-merge-decision-action'] === 'skip');
    assert.ok(lockedSkip && lockedSkip.props.disabled === true);
    lockedSkip.props.onClick({ stopPropagation() {} });
    assert.equal(h.decisionPosts.length, 0);
    h.exports.releaseWorktreeAction('p-blocked');

    // New batch on sess-b while sess-counts has open work stays completely preserved across alternating renders.
    const sessBProc = makeRun({
      runId: 'sb-1',
      sessionId: 'sess-b',
      description: 'Session B merge',
      worktree: makeWorktree({ status: 'active', agentMerge: { turn: 1, batchId: 'b-sess-b', batchStartedAt: 200, status: 'processing', stage: 'merging', targetBranch: 'release/3.0' } }),
    });
    await h.publish('sess-b', [sessBProc]);
    const bDock = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-b', t: tZh });
    assert.match(bDock.html, /Session B merge/);
    assert.match(bDock.html, /目标 release\/3\.0/);
    assert.doesNotMatch(bDock.html, /Blocked overlap/);
    assert.match(h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-counts', t: tZh }).html, /Blocked overlap/);

    // WorktreeAgentMergeNotice renders calm neutral tones (never warning/error) for ai_covered, acknowledged, and skipped.
    const aiNotice = formatWorktreeAgentMergeSummary(makeWorktree({ status: 'merged', agentMerge: { status: 'merged', outcome: 'ai_covered', reviewer: 'openai/gpt-5' } }), tZh);
    const ackNotice = formatWorktreeAgentMergeSummary(makeWorktree({ status: 'merged', acknowledgedWithoutProof: true }), tZh);
    const skipNotice = formatWorktreeAgentMergeSummary(makeWorktree({ status: 'active', agentMerge: { status: 'needs_attention', outcome: 'skipped', stage: 'complete' } }), tZh);
    assert.equal(aiNotice?.tone, 'neutral');
    assert.equal(aiNotice?.outcome, 'ai_covered');
    assert.equal(ackNotice?.tone, 'neutral');
    assert.equal(skipNotice?.tone, 'neutral');

    // Focus-index helper picks next sibling on removal, clamps on tail removal, and ignores untouched rows.
    const resolveIdx = h.exports.resolveFocusIndexAfterRemoval;
    assert.equal(resolveIdx(['a', 'b', 'c'], ['a', 'c'], 'b'), 1);
    assert.equal(resolveIdx(['a', 'b', 'c'], ['a', 'b'], 'c'), 1);
    assert.equal(resolveIdx(['a'], [], 'a'), -1);
    assert.equal(resolveIdx(['a', 'b'], ['a', 'c'], 'a'), -1);

    // Opt-in, no-push, and Git-verified cleanup copy.
    assert.match(en.wtAutoAgentMergeHint, /Opt-in/i);
    assert.match(en.wtAutoAgentMergeHint, /never replays backlog or pushes to remote/i);
    assert.match(en.wtSmartMergeTitle, /never pushes to remote/i);
    assert.match(en.wtCleanupAfterMergeHint, /Git-verified/i);
    assert.match(zh.wtAutoAgentMergeHint, /绝不推送远程/);
    assert.match(zh.wtSmartMergeTitle, /绝不推送远程/);
    assert.match(zh.wtCleanupAfterMergeHint, /Git 核实合入/);
  } finally {
    h.dispose();
  }
});

test('history reconstructs progress, repair count, batch summary and revert affordance from persisted rows', () => {
  const progress = [
    { at: 1, step: 'queued', reason: 'queued_for_main' },
    { at: 2, step: 'repair', reason: 'resuming_agent', detail: 'npm run test failed' },
    { at: 3, step: 'passed', reason: 'Matches task', checks: [{ script: 'test', durationMs: 91_000, status: 'unverified', reason: 'existing_failure', output: 'test output' }] },
    { at: 4, step: 'committed', reason: 'Merged', detail: 'abcd1234' },
  ];
  const receipt = { turn: 1, batchId: 'batch-progress', stage: 'complete', status: 'merged',
    outcome: 'newly_merged', decisionToken: 'revert-token-1', progress, repairRounds: 1, commit: 'abcd1234' };
  const rows = [
    makeRun({ runId: 'committed', sessionId: 'owner', worktree: makeWorktree({ status: 'merged', agentMerge: receipt }) }),
    makeRun({ runId: 'exception', sessionId: 'owner', worktree: makeWorktree({ agentMerge: { ...receipt,
      stage: 'awaiting_decision', status: 'needs_attention', outcome: 'blocked', progress: [{ at: 5, step: 'exception', reason: 'test failed' }] } }) }),
  ];
  const entries = buildSessionSmartMergeHistory({ sessionId: 'owner', runs: rows, t: makeT(zh), canInspectRun: true });
  const committed = entries.find(entry => entry.runId === 'committed')!;
  assert.deepEqual(committed.progress, progress);
  assert.equal(committed.repairRounds, 1);
  assert.equal(committed.revertToken, receipt.decisionToken);
  assert.deepEqual(entries.filter(entry => entry.batchSummary).map(entry => entry.batchSummary), [{ merged: 1, covered: 0, exceptions: 1, spotChecks: 1 }]);
});

test('expanded timeline translates host reasons and check results but preserves the review text', async t => {
  const h = await createWorkflowHarness();
  t.after(h.dispose);
  const steps = [
    { at: 1, step: 'queued', reason: 'queued_for_main' },
    { at: 2, step: 'review', reason: 'independent_review', checks: [
      { script: 'test', durationMs: 91_000, status: 'unverified', reason: 'timeout', output: 'last test output' },
    ] },
    { at: 3, step: 'passed', reason: 'review_approved', modelText: 'The patch preserves existing results.' },
  ];
  const render = (dict: typeof en | typeof zh) => h.render(h.exports.MergeTimeline, { steps, rounds: 0, t: makeT(dict) }).html;
  for (const label of ['已排队，等待合入本地目标分支', '建议抽查', '未能验证', '命令超时', '91000 ms', 'The patch preserves existing results.'])
    assert.ok(render(zh).includes(label), label);
  assert.match(render(en), /Spot check recommended/);
});

test('the batch completion notice counts unverified items directly from the response before SSE refresh', t => {
  const sessionId = 'before-refresh';
  t.after(() => clearSessionSmartMergeState());
  completeSessionSmartMerge(sessionId, { runs: [], batchId: 'batch-checks', items: [
    { runId: 'run-1', turn: 1, status: 'merged', stage: 'complete', outcome: 'newly_merged', progress: [
      { at: 1, step: 'review', reason: 'independent_review', checks: [
        { script: 'build', durationMs: 12, status: 'unverified', reason: 'sandbox_unavailable', output: '' },
        { script: 'test', durationMs: 14, status: 'unverified', reason: 'sandbox_unavailable', output: '' },
      ] },
    ] },
  ] });
  assert.equal(getSessionSmartMergeUiState(sessionId)?.completionNotice?.spotCheckCount, 1);
});

test('review, distinct attempts, shared failure and uncertain sync recover in the offline workbench', async t => {
  const h = await createWorkflowHarness({ now: () => 12_000 });
  t.after(h.dispose);
  const sessionId = 'attempts';
  h.subscribe(sessionId);
  const show = (dict: typeof zh | typeof en) => h.render(h.exports.LocalAgentWorktreeDock, { sessionId, t: makeT(dict) });
  const trigger = (view: ReturnType<typeof show>) => view.buttons.find(b => b.props['data-smart-merge-action'] === 'session')!;
  const row = (runId: string, extra: Record<string, unknown>) => makeRun({ runId, sessionId, turns: 1,
    description: runId + '中'.repeat(150), worktree: makeWorktree({ status: 'active', agentMerge: {
      rootReview: true, automatic: true, turn: 1, batchId: 'batch-' + runId, batchStartedAt: 100, targetBranch: 'main',
      stage: 'reviewing', status: 'processing', reason: 'waiting_for_authorization', ...extra,
    } }) });
  await h.publish(sessionId, [row('one', {})]);
  const waiting = show(zh);
  assert.match(waiting.html, /等待授权合入/);
  assert.equal(trigger(waiting).props.disabled, false);
  const progress = [{ step: 'review', at: 1000, reason: 'checking_candidate', attemptId: 'previous',
    checks: [{ script: 'test', reason: 'baseline_passed', status: 'regression', durationMs: 3, output: '/private/log',
      newFailures: ['SECRET'], failureCount: 1, locations: [{ path: 'feature.test.ts', line: 8 }] }] }];
  const attempt = { id: 'current', phase: 'build', memberCount: 2, startedAt: 2000, phaseAt: 5000 };
  await h.publish(sessionId, [row('one', { stage: 'checking', reason: 'checking_candidate', attempt, progress })]);
  const building = show(en);
  assert.equal(trigger(building).props.disabled, true);
  assert.match(building.html, /Building/);
  assert.match(building.html, /PT7S/);
  assert.doesNotMatch(building.html, /feature.test|baseline_passed|SECRET|private/);
  const failed = { attempt: { ...attempt, id: 'previous', phase: 'test', finishedAt: 11_000 },
    stage: 'awaiting_decision', status: 'needs_attention', outcome: 'blocked', reason: 'final_checks_failed', progress };
  await h.publish(sessionId, [row('one', failed), row('two', failed)]);
  for (const dict of [zh, en]) {
    const view = show(dict);
    assert.equal(trigger(view).props.disabled, false);
    assert.equal(view.html.split('feature.test.ts:8').length - 1, 1);
    assert.ok(view.html.includes(dict.mergeUntrusted));
    assert.match(view.html, /PT9S/);
    assert.ok(view.html.includes(dict.mergeCombined.replace('{count}', '2')));
    assert.doesNotMatch(view.html, /private|SECRET|<select/);
  }
  const conflict = { ...failed, attempt: { ...failed.attempt, phase: 'preflight', id: 'conflict' },
    reason: 'checkout_conflict: PRIVATE', paths: ['src/one, two.ts', 'src/中文.ts', '/private', '../escape', 'bad\\file'] };
  await h.publish(sessionId, [row('one', conflict), row('two', conflict)]);
  for (const dict of [zh, en]) {
    const { html } = show(dict);
    assert.ok(html.includes(dict.mergeNotRun));
    assert.equal(html.split('src/one, two.ts').length - 1, 1);
    assert.equal(html.split('src/中文.ts').length - 1, 1);
    assert.doesNotMatch(html, /private|escape|bad\\file|feature.test/i);
  }
  for (const script of ['build', 'typecheck']) {
    const checks = [{ ...progress[0]!.checks[0], script, reason: 'new_failures' }];
    await h.publish(sessionId, [row('one', { ...failed, progress: [{ ...progress[0], checks }] })]);
    assert.ok(show(en).html.includes('npm run ' + script));
    assert.doesNotMatch(show(zh).html, /测试|feature.test|SECRET/);
  }
  await h.publish(sessionId, [row('one', { ...conflict, reason: 'checkout_sync_pending' })]);
  assert.ok(show(zh).html.includes(zh.mergeWaitSyncHint));
  assert.doesNotMatch(show(en).html, /synchronization unconfirmed|Do not retry/);
  await h.publish(sessionId, [row('one', { stage: 'syncing_checkout', reason: 'syncing_checkout',
    plannedCommit: 'a'.repeat(40), attempt: { ...attempt, phase: 'sync' } })]);
  assert.ok(show(en).html.includes(en.syncing_checkout));
  assert.doesNotMatch(show(en).html, /synchronization unconfirmed|Do not retry/);
  assert.equal(trigger(show(en)).props.disabled, true);
  await h.publish(sessionId, [row('one', { stage: 'syncing_checkout', reason: 'git_lock_busy',
    plannedCommit: 'a'.repeat(40), attempt: { ...attempt, phase: 'sync', finishedAt: 11_000 } })]);
  const interrupted = show(en);
  assert.equal(trigger(interrupted).props.disabled, true);
  assert.match(interrupted.html, /Do not retry/);
  assert.equal(h.batchPosts.length, 0);
  assert.equal(h.decisionPosts.length, 0);
});
