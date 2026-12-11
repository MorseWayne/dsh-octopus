import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LocalAgentRunSnapshot, LocalAgentWorktreeInfo } from '../src/core/local-agent-runs.ts';
import {
  LOCAL_AGENT_SMART_MERGE_DECISION_PATH,
  LOCAL_AGENT_SMART_MERGE_PATH,
  requestSessionSmartMerge,
  requestSmartMergeDecision,
} from '../src/ui/local-agent-runs-client.ts';
import { en, zh, type Translate } from '../src/ui/settings-copy.ts';
import {
  clearSessionSmartMergeState,
  formatSessionSmartMergeSummary,
  latestSmartMerge,
  parseSessionSmartMergeItem,
  readWorktreeAgentMerge,
} from '../src/ui/worktree-agent-merge.ts';

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const require = createRequire(import.meta.url);

const makeT = (dict: typeof en | typeof zh): Translate => ((key, params) => {
  let text = dict[key];
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}) as Translate;

interface RecordedButton {
  text: string;
  props: Record<string, any>;
}

function flattenText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(flattenText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return flattenText((node as { props?: { children?: unknown } }).props?.children);
  }
  return '';
}

function makeWorktree(extra: Record<string, unknown> = {}): LocalAgentWorktreeInfo {
  return {
    path: '/private/host/worktrees/secret-dir',
    branch: 'octopus/secret-dir',
    baseBranch: 'main',
    baseCommit: '111111111111',
    repoRoot: '/private/host/repo-root',
    status: 'active',
    ...extra,
  } as LocalAgentWorktreeInfo;
}

function makeRun(extra: Partial<LocalAgentRunSnapshot> = {}): LocalAgentRunSnapshot {
  return {
    runId: 'run-1',
    sessionId: 'sess-1',
    background: false,
    category: 'deep',
    description: 'Update auth middleware',
    readOnly: false,
    phase: 'completed',
    startedAt: 1000,
    updatedAt: 2000,
    finishedAt: 2000,
    turns: 1,
    events: [],
    canCancel: false,
    canResume: true,
    worktree: makeWorktree(),
    ...extra,
  };
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

async function createWorkflowHarness() {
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
    export { LocalAgentActivitySection, LocalAgentSessionPanelActions } from './src/ui/LocalAgentActivitySection.tsx';
    export { LocalAgentWorktreeDock } from './src/ui/LocalAgentWorktreeDock.tsx';
    export { sessionSmartMergeStyles } from './src/ui/SessionSmartMergeControls.tsx';
    export { observeLocalAgentRunsList, registerLocalAgentSidebarOpener } from './src/ui/local-agent-runs-client.ts';
    export { clearSessionSmartMergeState, setSessionSmartMergeState } from './src/ui/worktree-agent-merge.ts';
  `;
  const built = await build({
    stdin: { contents: entrySource, resolveDir: rootDir, loader: 'tsx' },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    external: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom'],
  });

  const buttons: RecordedButton[] = [];
  const realJsxRuntime = require('react/jsx-runtime');
  const wrapJsx = (fn: (...args: any[]) => any) => (type: any, props: any, key?: any) => {
    if (type === 'button' && props) buttons.push({ text: flattenText(props.children).trim(), props });
    return fn(type, props, key);
  };
  const customRequire = (specifier: string) => {
    if (specifier === 'react/jsx-runtime') {
      return { ...realJsxRuntime, jsx: wrapJsx(realJsxRuntime.jsx), jsxs: wrapJsx(realJsxRuntime.jsxs) };
    }
    return require(specifier);
  };

  const mod = { exports: {} as Record<string, any> };
  runInNewContext(`(function(require, module, exports){${built.outputFiles[0]!.text}\n})`, {
    URL,
    Request,
    Response,
    Headers,
    AbortController,
    ReadableStream,
    TextDecoder,
    TextEncoder,
    console,
    setTimeout,
    clearTimeout,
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
  })(customRequire, mod, mod.exports);

  const unsubscribers: Array<() => void> = [];
  const waitUpdates = new Map<string, PromiseWithResolvers<void>>();
  const encoder = new TextEncoder();

  const subscribe = (sessionId: string) => {
    const obs = mod.exports.observeLocalAgentRunsList(sessionId);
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
  };

  const render = (Component: any, props: Record<string, unknown>) => {
    buttons.length = 0;
    const html = renderToStaticMarkup(React.createElement(Component, props));
    return { html, buttons: [...buttons] };
  };

  const dispose = () => {
    mod.exports.clearSessionSmartMergeState();
    for (const unsub of unsubscribers) unsub();
    for (const ctrl of streams.values()) ctrl.close();
  };

  return {
    exports: mod.exports,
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

  // Manual acknowledgement is never counted as verified in formatSessionSmartMergeSummary.
  const ackSummaryZh = formatSessionSmartMergeSummary({
    sessionId: 's1',
    phase: 'result',
    updatedAt: 10,
    items: [
      { runId: 'r-1', turn: 1, status: 'merged', outcome: 'newly_merged' },
      { runId: 'r-2', turn: 1, status: 'merged', outcome: 'acknowledged' },
      { runId: 'r-3', turn: 1, status: 'merged', verified: false },
    ],
  }, makeT(zh));
  assert.equal(ackSummaryZh?.mergedCount, 1);
  assert.equal(ackSummaryZh?.acknowledgedCount, 1);
  assert.equal(ackSummaryZh?.attentionCount, 1);
  assert.match(ackSummaryZh?.text ?? '', /已核实合入 1 项/);
  assert.match(ackSummaryZh?.text ?? '', /1 项仅标记已整合（未核实）/);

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

test('live workflow card renders below dock and in sidebar, streams pending-POST host stages, gates and deduplicates conflict/divergence decisions across surfaces, keeps manual ack unverified, and preserves privacy', async () => {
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

    // Immediately shows honest queued rows below .wt-dock (no fake stage or <progress> element).
    const queuedDock = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-live', t: tZh });
    const dockEndIdx = queuedDock.html.indexOf('class="wt-dock"');
    const cardIdx = queuedDock.html.indexOf('data-smart-merge-workflow=""');
    assert.ok(dockEndIdx > -1 && cardIdx > dockEndIdx, 'Workflow card must appear below pending dock');
    assert.match(queuedDock.html, /Refactor token verifier/);
    assert.match(queuedDock.html, /Backport migration index/);
    assert.match(queuedDock.html, /Drop unused flag/);
    assert.match(queuedDock.html, /等待开始/);
    assert.match(queuedDock.html, /已核实合入 0\/3/);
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
      assert.match(view.html, /已核实合入 1\/3/);
      assert.match(view.html, /检查中/);
      assert.match(view.html, /审查中/);
      assert.match(view.html, /已在目标分支/);
      assert.match(view.html, /112233445566/);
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
    assert.match(dockAwaitingZh.html, /仅作用于本任务工作树并合入 release\/2\.4（不推送远程）；解决冲突将调用模型并可能额外耗时。/);
    assert.match(dockAwaitingZh.html, />让 Agent 解决冲突后合入</);
    assert.match(dockAwaitingZh.html, /只更新记录，不改代码、不删工作树/);
    assert.match(dockAwaitingZh.html, />查看差异</);
    assert.match(dockAwaitingZh.html, />确认已整合</);
    assert.match(dockAwaitingZh.html, />保留待处理</);
    assert.match(dockAwaitingEn.html, /target release\/2\.4/);
    assert.match(dockAwaitingEn.html, /Verified in target: 1\/3/);
    assert.match(dockAwaitingEn.html, /Have Agent resolve &amp; merge/);
    assert.match(dockAwaitingEn.html, /Uses the model and may take extra time/);
    assert.match(dockAwaitingEn.html, /not counted as verified/);
    assert.match(dockAwaitingEn.html, /Confirm integrated/);
    assert.match(dockAwaitingEn.html, /Keep pending/);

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
    const dAckBtn = dockMidResolve.buttons.find(
      b => b.props['data-smart-merge-decision-action'] === 'acknowledge' && b.props['data-run-id'] === 'run-d',
    );
    assert.ok(cBusyBtn && cBusyBtn.props.disabled === true && cBusyBtn.props['aria-busy'] === true);
    assert.ok(dAckBtn && dAckBtn.props.disabled === false, 'Sibling diverged row must stay interactive');

    // Submit acknowledge on sibling row run-d while run-c decision POST is still pending!
    const dAcknowledged = makeRun({
      ...rDiverged,
      worktree: makeWorktree({
        path: rDiverged.worktree!.path,
        repoRoot: rDiverged.worktree!.repoRoot,
        status: 'merged',
        mergedVia: 'agent',
        acknowledgedWithoutProof: true,
        agentMerge: {
          status: 'merged',
          turn: 2,
          batchId: 'batch-live-1',
          batchStartedAt: 100,
          stage: 'complete',
          outcome: 'acknowledged',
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
        action: 'acknowledge',
      });
      h.runsBySession.set('sess-live', [cAwaiting, dAcknowledged, stepAlreadyDone]);
      return Response.json({
        ok: true,
        item: {
          runId: 'run-d',
          turn: 2,
          batchId: 'batch-live-1',
          status: 'merged',
          stage: 'complete',
          outcome: 'acknowledged',
          targetBranch: 'release/2.4',
        },
      });
    });
    dAckBtn.props.onClick({ stopPropagation() {} });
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
    assert.match(resolvingView.html, /已标记整合（未核实）/);
    assert.match(resolvingView.html, /已核实合入 1\/3/);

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

    // Pending is now 0: bulk button hides, workflow stays visible in both Dock and Sidebar,
    // newly_merged + already_integrated count as 2/3 settled, manual ack is NOT counted as verified!
    for (const view of [
      h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-live', t: tZh }),
      h.render(h.exports.LocalAgentActivitySection, { sessionId: 'sess-live', t: tZh }),
    ]) {
      assert.doesNotMatch(view.html, /data-smart-merge-action="session"/);
      assert.match(view.html, /data-smart-merge-workflow=""/);
      assert.match(view.html, /已核实合入 2\/3/);
      assert.match(view.html, /新合入/);
      assert.match(view.html, /已在目标分支/);
      assert.match(view.html, /已标记整合（未核实）/);
      assert.match(view.html, /仅记录状态 · 保留工作树/);
      assert.match(view.html, /fedcba987654/);
      assert.match(view.html, /data-run-id="run-c"[^>]*data-verified="true"/);
      assert.match(view.html, /data-run-id="run-a"[^>]*data-verified="true"/);
      assert.match(view.html, /data-run-id="run-d"[^>]*data-verified="false"/);
    }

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
    // Skipped and blocked are rendered with distinct tones and outcomes.
    assert.match(initial.html, /data-run-id="r-6" data-tone="neutral"[^>]*data-outcome="skipped"/);
    assert.match(initial.html, /data-run-id="r-7" data-tone="error"[^>]*data-outcome="blocked"/);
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
    const r5Ack = after404.buttons.find(b => b.props['data-run-id'] === 'r-5' && b.props['data-smart-merge-decision-action'] === 'acknowledge');
    assert.ok(r5Ack);
    r5Ack.props.onClick({ stopPropagation() {} });
    await flushAsync();

    const afterErr = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-rec', t: tZh });
    assert.match(afterErr.html, /data-notice-kind="error"/);
    assert.ok(!afterErr.html.includes(tok3), 'Error notice must scrub echoed decisionToken');

    // 3b. Diverged "保留待处理" dispatches action: 'skip' and transitions row to skipped without counting as verified.
    h.setDecisionHandler(body => {
      assert.equal(body.runId, 'r-5');
      assert.equal(body.action, 'skip');
      return Response.json({
        ok: true,
        item: { runId: 'r-5', turn: 1, batchId: 'b-rec', status: 'needs_attention', stage: 'complete', outcome: 'skipped', targetBranch: 'main' },
      });
    });
    const r5Skip = afterErr.buttons.find(b => b.props['data-run-id'] === 'r-5' && b.props['data-smart-merge-decision-action'] === 'skip');
    assert.ok(r5Skip && r5Skip.text === '保留待处理');
    r5Skip.props.onClick({ stopPropagation() {} });
    await flushAsync();
    const afterR5Skip = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-rec', t: tZh });
    assert.match(afterR5Skip.html, /data-run-id="r-5" data-tone="neutral"[^>]*data-outcome="skipped" data-verified="false"/);

    // 4. Issuing a fresh rotated nonce for r-1 re-enables its decision cleanly; advancing r-1's turn removes it.
    await h.publishUpdate('sess-rec', makeRow('r-1', 'Stale conflict row', 'conflict', { decisionToken: tokFresh }));
    const afterFresh = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-rec', t: tZh });
    assert.equal(afterFresh.buttons.some(b => b.props['data-run-id'] === 'r-1' && b.props['data-smart-merge-decision-action'] === 'resolve'), true);
    assert.ok(!afterFresh.html.includes(tokFresh));

    await h.publishUpdate('sess-rec', { ...makeRow('r-1', 'Stale conflict row', 'conflict', { decisionToken: tokFresh }), turns: 2 });
    const afterTurnBump = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-rec', t: tZh });
    assert.equal(afterTurnBump.buttons.some(b => b.props['data-run-id'] === 'r-1' && b.props['data-smart-merge-decision-action'] === 'resolve'), false);

    // 5. Large cleanly settled batch (> 4 items) defaults to compact collapsed summary, expands and dismisses cleanly.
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

    const compactEn = h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-compact', t: tEn });
    assert.match(compactEn.html, /Verified in target: 5\/5/);
    assert.match(compactEn.html, /4 newly merged/);
    assert.match(compactEn.html, /1 already in target/);
    assert.doesNotMatch(compactEn.html, /Settled job 1/);
    const expandBtn = compactEn.buttons.find(b => b.props['data-smart-merge-toggle'] === 'details');
    assert.ok(expandBtn && expandBtn.props['aria-expanded'] === false);
    expandBtn.props.onClick({ stopPropagation() {} });

    const expandedSidebar = h.render(h.exports.LocalAgentActivitySection, { sessionId: 'sess-compact', t: tEn });
    assert.match(expandedSidebar.html, /Settled job 1/);
    assert.match(expandedSidebar.html, /Settled job 5/);

    const dismissBtn = expandedSidebar.buttons.find(b => b.props['data-smart-merge-dismiss'] === '');
    assert.ok(dismissBtn);
    dismissBtn.props.onClick({ stopPropagation() {} });
    assert.equal(h.render(h.exports.LocalAgentWorktreeDock, { sessionId: 'sess-compact', t: tEn }).html, '');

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
