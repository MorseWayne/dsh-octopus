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
import { createDefaultLocalAgentsConfig, WORKTREE_CHECK_DEFAULTS } from '../src/core/local-agents.ts';
import type { LocalAgentRunSnapshot, LocalAgentWorktreeInfo } from '../src/core/local-agent-runs.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import {
  LOCAL_AGENT_SMART_MERGE_PATH,
  requestSessionSmartMerge,
} from '../src/ui/local-agent-runs-client.ts';
import { routingConfigToDraft, routingDraftIssue, routingDraftToConfig } from '../src/ui/routing-editor.ts';
import { en, zh, type Translate } from '../src/ui/settings-copy.ts';
import {
  buildSessionSmartMergeHistory,
  clearSessionSmartMergeState,
  formatSessionSmartMergeSummary,
  latestSmartMerge,
  formatWorktreeAgentMergeSummary,
  readWorktreeAgentMerge,
  readWorktreeMergeSettings,
  updateWorktreeMergeSettings,
} from '../src/ui/worktree-agent-merge.ts';

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)));
const require = createRequire(import.meta.url);

test('a fresh page recovers only actionable automatic batches, skipping terminal-only, old, or foreign results', () => {
  const row = (runId: string, sessionId: string, batchId: string, batchStartedAt: number, status: 'merged' | 'needs_attention') =>
    makeRun({ runId, sessionId, turns: 1, worktree: makeWorktree({ status: status === 'merged' ? 'merged' : 'active', agentMerge: { status, turn: 1, batchId, batchStartedAt } }) });
  const state = latestSmartMerge([
    row('older', 'current', 'old', 1, 'merged'), row('new-a', 'current', 'new', 2, 'merged'),
    row('foreign', 'other', 'foreign', 3, 'merged'), row('new-b', 'current', 'new', 2, 'needs_attention'),
  ], 'current');
  assert.equal(formatSessionSmartMergeSummary(state, makeT(zh))?.text, '已合入 1 项，1 项需处理');
  // Terminal-only batch is NOT reconstructed on reload.
  assert.equal(latestSmartMerge([row('done-only', 'current', 'done-b', 5, 'merged')], 'current'), undefined);
  const outstanding = makeRun({ runId: 'waiting', sessionId: 'current', turns: 1, worktree: makeWorktree({
    agentMerge: { status: 'needs_attention', stage: 'awaiting_decision', outcome: 'diverged', decisionToken: 'original-token', turn: 1, batchId: 'old', batchStartedAt: 1 },
  }) });
  const recovered = latestSmartMerge([row('done', 'current', 'new', 2, 'merged'), outstanding], 'current');
  assert.equal(recovered?.batchId, 'new');
  assert.equal(recovered?.items?.find(i => i.runId === 'waiting')?.batchId, 'old');
  assert.equal(recovered?.items?.find(i => i.runId === 'waiting')?.decisionToken, 'original-token');
});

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

async function loadInteractiveUiModule(
  relPath: string,
  globals: Record<string, unknown> = {},
): Promise<{
  exports: Record<string, any>;
  buttons: RecordedButton[];
  clearButtons: () => void;
}> {
  const result = await build({
    entryPoints: [join(rootDir, relPath)],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    external: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom'],
  });
  const code = result.outputFiles[0]!.text;
  const buttons: RecordedButton[] = [];
  const realJsxRuntime = require('react/jsx-runtime');
  const wrapJsx = (fn: (...args: any[]) => any) => (type: any, props: any, key?: any) => {
    if (type === 'button' && props) {
      buttons.push({ text: flattenText(props.children).trim(), props });
    }
    return fn(type, props, key);
  };
  const customRequire = (specifier: string) => {
    if (specifier === 'react/jsx-runtime') {
      return {
        ...realJsxRuntime,
        jsx: wrapJsx(realJsxRuntime.jsx),
        jsxs: wrapJsx(realJsxRuntime.jsxs),
      };
    }
    return require(specifier);
  };
  const mod = { exports: {} as Record<string, any> };
  const sandbox = {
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
    ...globals,
  };
  runInNewContext(`(function(require, module, exports){${code}\n})`, sandbox)(
    customRequire,
    mod,
    mod.exports,
  );
  return {
    exports: mod.exports,
    buttons,
    clearButtons: () => { buttons.length = 0; },
  };
}

function makeWorktree(extra: Record<string, unknown> = {}): LocalAgentWorktreeInfo {
  return {
    path: '/repo/.worktrees/task-1',
    branch: 'octopus/task-1',
    baseBranch: 'main',
    baseCommit: '111111111111',
    repoRoot: '/repo',
    status: 'active',
    ...extra,
  } as LocalAgentWorktreeInfo;
}

function makeRun(extra: Partial<LocalAgentRunSnapshot> = {}): LocalAgentRunSnapshot {
  return {
    runId: 'run-smart-merge-1',
    sessionId: 'sess-1',
    background: false,
    category: 'deep',
    description: 'Polish worktree merge controls',
    readOnly: false,
    phase: 'completed',
    startedAt: 1000,
    updatedAt: 2000,
    finishedAt: 2000,
    turns: 3,
    events: [],
    canCancel: false,
    canResume: true,
    worktree: makeWorktree(),
    ...extra,
  };
}

test('requestSessionSmartMerge uses prefixed same-origin POST, validates sessionId, deduplicates in-flight per session, and parses batch items', async t => {
  const root = globalThis as unknown as { window?: unknown; document?: unknown; fetch: typeof fetch };
  const origWindow = root.window;
  const origDoc = root.document;
  t.after(() => {
    if (origWindow === undefined) delete root.window; else root.window = origWindow;
    if (origDoc === undefined) delete root.document; else root.document = origDoc;
  });
  root.window = { location: new URL('https://example.test/dsh/chat') };
  root.document = { baseURI: 'https://example.test/dsh/' };

  const requests: Array<{ url: string; method?: string; body: unknown }> = [];
  const deferredBySession = new Map<string, PromiseWithResolvers<Response>>();
  let nextResponse = Response.json({ ok: true, items: [] });

  const fetchMock = t.mock.method(root, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.cache, 'no-store');
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method: init.method, body });
    const deferred = body?.sessionId ? deferredBySession.get(body.sessionId) : undefined;
    if (deferred) return deferred.promise;
    return nextResponse.clone();
  });

  // Invalid / blank sessionId never triggers fetch.
  assert.deepEqual(await requestSessionSmartMerge(''), { ok: false, error: 'missing_session_id' });
  assert.deepEqual(await requestSessionSmartMerge('   '), { ok: false, error: 'missing_session_id' });
  assert.equal(requests.length, 0);

  // In-flight deduplication blocks duplicate POSTs for the same sessionId, while another session can proceed independently.
  const defA = Promise.withResolvers<Response>();
  deferredBySession.set('sess-a', defA);
  const firstPending = requestSessionSmartMerge('sess-a');
  const duplicatePending = await requestSessionSmartMerge('sess-a');
  assert.deepEqual(duplicatePending, {
    ok: false,
    code: 'already_processing',
    alreadyProcessing: true,
    duplicate: true,
    error: 'already_processing',
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.url, `https://example.test/dsh/${LOCAL_AGENT_SMART_MERGE_PATH}`);
  assert.equal(requests[0]!.method, 'POST');
  assert.deepEqual(requests[0]!.body, { sessionId: 'sess-a' });

  // Different session succeeds independently while sess-a is in flight.
  nextResponse = Response.json({
    ok: true,
    items: [{ runId: 'run-b1', turn: 1, status: 'merged' }],
  });
  assert.deepEqual(await requestSessionSmartMerge('sess-b'), {
    ok: true,
    items: [{ runId: 'run-b1', turn: 1, status: 'merged' }],
  });
  assert.equal(requests.length, 2);

  // Resolve sess-a with mixed result.
  defA.resolve(Response.json({
    ok: true,
    items: [
      { runId: 'run-a1', turn: 1, status: 'merged' },
      { runId: 'run-a2', turn: 2, status: 'needs_attention', reason: 'conflict' },
    ],
  }));
  deferredBySession.delete('sess-a');
  assert.deepEqual(await firstPending, {
    ok: true,
    items: [
      { runId: 'run-a1', turn: 1, status: 'merged' },
      { runId: 'run-a2', turn: 2, status: 'needs_attention', reason: 'conflict' },
    ],
  });

  // Empty items array is valid.
  nextResponse = Response.json({ ok: true, items: [] });
  assert.deepEqual(await requestSessionSmartMerge('sess-empty'), { ok: true, items: [] });

  // Malformed item shape is rejected.
  nextResponse = Response.json({ ok: true, items: [{ runId: 'bad', turn: 0, status: 'merged' }] });
  assert.deepEqual(await requestSessionSmartMerge('sess-bad'), {
    ok: false,
    status: 200,
    error: 'invalid_smart_merge_result',
  });

  // 409 already_processing.
  nextResponse = Response.json({ ok: false, code: 'already_processing', error: 'Already running' }, { status: 409 });
  const procConflict = await requestSessionSmartMerge('sess-proc');
  assert.equal(procConflict.ok, false);
  assert.equal(procConflict.alreadyProcessing, true);
  assert.equal(procConflict.status, 409);

  // HTTP 500 error & network exception release the lock for subsequent calls.
  nextResponse = Response.json({ ok: false, error: 'git merge refused' }, { status: 500 });
  assert.deepEqual(await requestSessionSmartMerge('sess-err'), {
    ok: false,
    status: 500,
    error: 'git merge refused',
  });

  fetchMock.mock.mockImplementationOnce(() => { throw new Error('network_down'); });
  assert.deepEqual(await requestSessionSmartMerge('sess-err'), {
    ok: false,
    error: 'network_down',
  });

  // Summary formatting covers zh/en mixed, all-merged, all-attention, empty, processing, and error.
  const tZh = makeT(zh);
  const tEn = makeT(en);
  assert.equal(
    formatSessionSmartMergeSummary({
      sessionId: 's',
      phase: 'result',
      updatedAt: 1,
      items: [
        { runId: 'r1', turn: 1, status: 'merged' },
        { runId: 'r2', turn: 1, status: 'needs_attention', reason: 'conflict' },
      ],
    }, tZh)?.text,
    '已合入 1 项，1 项需处理',
  );
  assert.equal(
    formatSessionSmartMergeSummary({
      sessionId: 's',
      phase: 'result',
      updatedAt: 1,
      items: [
        { runId: 'r1', turn: 1, status: 'merged' },
        { runId: 'r2', turn: 1, status: 'needs_attention', reason: 'conflict' },
      ],
    }, tEn)?.text,
    'Merged 1, 1 need attention',
  );
  clearSessionSmartMergeState();
});

test('the hover-only title slot keeps the badge; the section body owns the clickable toolbar', async () => {
  const clientBundle = await loadInteractiveUiModule('src/ui/client.tsx', {
    window: { location: new URL('https://example.test/dsh/') },
    document: {
      baseURI: 'https://example.test/dsh/',
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    },
    fetch: async () => Response.json({ runs: [] }),
  });
  const registeredSlots = new Map<string, unknown>();
  const cleanups: Array<() => void> = [];
  clientBundle.exports.apply({
    locale: { register: () => () => {}, bind: () => makeT(zh) },
    configForms: {
      get: () => ({ getSnapshot: () => ({ status: 'ready', writable: true, value: {}, revision: 1 }), subscribe: () => () => {} }),
      whileServed: (_ns: string[], fn: () => () => void) => fn(),
    },
    slots: {
      inject: (_key: string, fn: () => () => void) => fn(),
      register(opt: { name: string; key?: string; id?: string }, component: unknown) {
        registeredSlots.set(`${opt.name}/${opt.key ?? opt.id}`, component);
        return () => {};
      },
    },
    effect(fn: () => () => void) { cleanups.push(fn()); },
    inject() {},
    on() { return () => {}; },
    get() {},
    remote: { models: { catalog: async () => ({ ok: false, error: { message: 'none' } }) }, $on: () => () => {} },
  });
  try {
    const actionsSlot = registeredSlots.get('conversation.session.panel.section.actions/local-agents') as { name?: string };
    const sectionSlot = registeredSlots.get('conversation.session.panel.section/local-agents') as { name?: string };
    assert.equal(actionsSlot?.name, 'LocalAgentActivityBadge');
    assert.equal(sectionSlot?.name, 'LocalAgentActivitySection');
  } finally {
    for (const dispose of cleanups) dispose?.();
  }
});

test('LocalAgentSessionPanelActions end-to-end state machine: folded counts, mixed session filtering, zero-pending visibility, single POST, busy/error/processing distinction, and stale session isolation', async () => {
  const posts: Array<{ url: string; body: unknown }> = [];
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const streamReady = new Map<string, PromiseWithResolvers<ReadableStreamDefaultController<Uint8Array>>>();
  const getStreamReady = (sid: string) => {
    let p = streamReady.get(sid);
    if (!p) {
      p = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
      streamReady.set(sid, p);
    }
    return p;
  };
  const runsBySession = new Map<string, LocalAgentRunSnapshot[]>();
  const deferredPostBySession = new Map<string, PromiseWithResolvers<Response>>();
  let nextSmartMergeStatus = 200;
  let nextSmartMergeBody: Record<string, unknown> = { ok: true, items: [] };

  // Build a single virtual bundle that shares module state between LocalAgentActivitySection,
  // observeLocalAgentRunsList, and worktree-agent-merge helpers.
  const entrySource = `
    export { LocalAgentActivitySection, LocalAgentSessionPanelActions } from './src/ui/LocalAgentActivitySection.tsx';
    export { observeLocalAgentRunsList } from './src/ui/local-agent-runs-client.ts';
    export { clearSessionSmartMergeState, isSessionSmartMergeBusy } from './src/ui/worktree-agent-merge.ts';
    export { WorktreeActions, LocalAgentWorktreeDock } from './src/ui/LocalAgentWorktreeDock.tsx';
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
    window: { location: new URL('https://example.test/dsh/') },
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
      if (init.method === 'POST' && parsed.pathname.endsWith(`/${LOCAL_AGENT_SMART_MERGE_PATH}`)) {
        const body = JSON.parse(String(init.body));
        posts.push({ url, body });
        const deferred = body?.sessionId ? deferredPostBySession.get(body.sessionId) : undefined;
        if (deferred) return deferred.promise;
        return Response.json(nextSmartMergeBody, { status: nextSmartMergeStatus });
      }
      if (parsed.pathname.endsWith('/runs')) {
        const sid = parsed.searchParams.get('sessionId') ?? '__all__';
        return Response.json({ runs: runsBySession.get(sid) ?? [] });
      }
      return Response.json({ runs: [] });
    },
  })(customRequire, mod, mod.exports);

  const {
    LocalAgentActivitySection,
    LocalAgentSessionPanelActions,
    observeLocalAgentRunsList,
    clearSessionSmartMergeState,
  } = mod.exports;

  const tZh = makeT(zh);
  const tEn = makeT(en);
  const unsubscribers: Array<() => void> = [];
  const waitUpdates = new Map<string, PromiseWithResolvers<void>>();

  const subscribeSession = (sessionId: string) => {
    const obs = observeLocalAgentRunsList(sessionId);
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
    ctrl.enqueue(new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify({ runs })}\n\n`));
    await pending.promise;
  };

  try {
    // 1. Folded count + precise session filtering:
    // 6 pending runs in sess-folded (exceeding FOLD_LIMIT=5!), plus 1 live run, 1 merged run, and 2 foreign-session pending runs.
    subscribeSession('sess-folded');
    const foldedRuns: LocalAgentRunSnapshot[] = [
      ...Array.from({ length: 6 }, (_, i) => makeRun({
        runId: `f-${i + 1}`,
        sessionId: 'sess-folded',
        description: `Folded task ${i + 1}`,
        worktree: makeWorktree({ branch: `octopus/f-${i + 1}` }),
      })),
      makeRun({ runId: 'f-live', sessionId: 'sess-folded', phase: 'running', description: 'Still running' }),
      makeRun({ runId: 'f-merged', sessionId: 'sess-folded', description: 'Already merged', worktree: makeWorktree({ status: 'merged' }) }),
      makeRun({ runId: 'foreign-1', sessionId: 'sess-other', description: 'Foreign leak 1' }),
      makeRun({ runId: 'foreign-2', sessionId: 'sess-other', description: 'Foreign leak 2' }),
    ];
    await publish('sess-folded', foldedRuns);

    buttons.length = 0;
    const headerZh = renderToStaticMarkup(React.createElement(LocalAgentSessionPanelActions, { sessionId: 'sess-folded', t: tZh }));
    const headerEn = renderToStaticMarkup(React.createElement(LocalAgentSessionPanelActions, { sessionId: 'sess-folded', t: tEn }));
    assert.match(headerZh, />智能合入（6）</);
    assert.match(headerEn, />Smart merge \(6\)</);
    // Exactly one smart-merge button per render (2 renders -> 2 recorded smart-merge buttons total).
    const smartButtons = buttons.filter(b => b.props['data-smart-merge-action'] === 'session');
    assert.equal(smartButtons.length, 2);

    // Per-run rows in LocalAgentActivitySection preserve 查看变更 / 合入 and NEVER render agent-merge or smart-merge actions.
    buttons.length = 0;
    const bodyZh = renderToStaticMarkup(React.createElement(LocalAgentActivitySection, { sessionId: 'sess-folded', t: tZh }));
    assert.match(bodyZh, />查看变更</);
    assert.match(bodyZh, />合入</);
    assert.doesNotMatch(bodyZh, /交给 Agent 合入|Hand to Agent/);
    assert.ok(bodyZh.indexOf('data-smart-merge-action') < bodyZh.indexOf('Folded task 1'));
    assert.doesNotMatch(bodyZh, /Foreign leak/);
    assert.equal(bodyZh.split('>Folded task 6<').length - 1, 1);
    assert.equal(buttons.filter(b => b.props['data-smart-merge-action'] === 'session').length, 1);
    assert.equal(posts.length, 0, 'Mount, render, and snapshot refresh must never POST smart-merge');

    // 2. Zero pending hides batch button (and missing sessionId renders nothing).
    subscribeSession('sess-zero');
    await publish('sess-zero', [
      makeRun({ runId: 'z-1', sessionId: 'sess-zero', worktree: makeWorktree({ status: 'merged' }) }),
      makeRun({ runId: 'z-2', sessionId: 'sess-zero', phase: 'running' }),
    ]);
    const zeroHeader = renderToStaticMarkup(React.createElement(LocalAgentSessionPanelActions, { sessionId: 'sess-zero', t: tZh }));
    assert.doesNotMatch(zeroHeader, /data-smart-merge-action/);
    assert.equal(renderToStaticMarkup(React.createElement(LocalAgentSessionPanelActions, { t: tZh })), '');

    // 3. Explicit click triggers single POST, busy state blocks duplicates, mixed result displays '已合入 1 项，1 项需确认',
    // and all-merged summary stays visible even after pending drops to zero.
    subscribeSession('sess-main');
    subscribeSession('sess-other');
    const r1 = makeRun({ runId: 'm-1', sessionId: 'sess-main', turns: 1, description: 'Task one' });
    const r2 = makeRun({ runId: 'm-2', sessionId: 'sess-main', turns: 2, description: 'Task two' });
    await publish('sess-main', [r1, r2]);
    await publish('sess-other', [makeRun({ runId: 'o-1', sessionId: 'sess-other', description: 'Other session task' })]);

    buttons.length = 0;
    renderToStaticMarkup(React.createElement(LocalAgentSessionPanelActions, { sessionId: 'sess-main', t: tZh }));
    const triggerBtn = buttons.find(b => b.text === '智能合入（2）');
    assert.ok(triggerBtn, 'Expected header button 智能合入（2）');
    assert.equal(triggerBtn.props.disabled, false);
    assert.equal(triggerBtn.props['aria-busy'], false);

    const defMain = Promise.withResolvers<Response>();
    deferredPostBySession.set('sess-main', defMain);

    let stopPropCalled = false;
    triggerBtn.props.onClick({ stopPropagation: () => { stopPropCalled = true; } });
    assert.equal(stopPropCalled, true, 'Header action button must stop propagation');
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.url, `https://example.test/dsh/${LOCAL_AGENT_SMART_MERGE_PATH}`);
    assert.deepEqual(posts[0]!.body, { sessionId: 'sess-main' });

    // While in flight: header shows busy disabled state, duplicate click does NOT POST,
    // and another session ('sess-other') is NOT affected (no stale session leakage).
    buttons.length = 0;
    const busyHtml = renderToStaticMarkup(React.createElement(LocalAgentSessionPanelActions, { sessionId: 'sess-main', t: tZh }));
    assert.match(busyHtml, />智能合入中…</);
    assert.match(busyHtml, /aria-busy="true"/);
    assert.match(busyHtml, /data-state="busy"/);
    const busyBtn = buttons.find(b => b.text === '智能合入中…');
    assert.ok(busyBtn && busyBtn.props.disabled === true);
    // Calling the original captured onClick while in-flight must not trigger a second POST.
    triggerBtn.props.onClick();
    assert.equal(posts.length, 1);

    const otherWhileBusy = renderToStaticMarkup(React.createElement(LocalAgentSessionPanelActions, { sessionId: 'sess-other', t: tZh }));
    assert.match(otherWhileBusy, />智能合入（1）</);
    assert.doesNotMatch(otherWhileBusy, /智能合入中…/);

    // Resolve with mixed result: 1 merged, 1 needs_attention.
    const r1Merged = makeRun({
      ...r1,
      worktree: makeWorktree({ status: 'merged', mergedVia: 'agent', agentMerge: { status: 'merged', cleanup: 'removed' } }),
    });
    const r2Attention = makeRun({
      ...r2,
      worktree: makeWorktree({ status: 'active', agentMerge: { status: 'needs_attention', reason: 'conflict' } }),
    });
    runsBySession.set('sess-main', [r1Merged, r2Attention]);
    defMain.resolve(Response.json({
      ok: true,
      items: [
        { runId: 'm-1', turn: 1, status: 'merged' },
        { runId: 'm-2', turn: 2, status: 'needs_attention', reason: 'conflict' },
      ],
    }));
    deferredPostBySession.delete('sess-main');
    await new Promise(resolve => setTimeout(resolve, 20));
    await publish('sess-main', [r1Merged, r2Attention]);

    const mixedZh = renderToStaticMarkup(React.createElement(LocalAgentSessionPanelActions, { sessionId: 'sess-main', t: tZh }));
    const mixedEn = renderToStaticMarkup(React.createElement(LocalAgentSessionPanelActions, { sessionId: 'sess-main', t: tEn }));
    assert.match(mixedZh, /role="status"/);
    assert.match(mixedZh, /data-smart-merge-state="needs_attention"/);
    assert.match(mixedZh, /共2项 · 已处理1项/);
    assert.match(mixedZh, /1 项待处理/);
    assert.doesNotMatch(mixedZh, /data-run-id="m-1"/, 'Completed item leaves actionable inbox immediately');
    assert.match(mixedZh, /data-run-id="m-2"/);
    assert.match(mixedZh, />智能合入（1）</);
    assert.match(mixedEn, /1 of 2 handled/);
    assert.match(mixedEn, /1 need manual handling/);
    assert.match(mixedEn, />Smart merge \(1\)</);

    // Other session still has no stale summary from sess-main.
    const otherAfterMixed = renderToStaticMarkup(React.createElement(LocalAgentSessionPanelActions, { sessionId: 'sess-other', t: tZh }));
    assert.doesNotMatch(otherAfterMixed, /已合入 1 项/);
    assert.match(otherAfterMixed, />智能合入（1）</);

    // Second click merges remaining run -> pending drops to 0, batch button hides, summary STAYS VISIBLE!
    nextSmartMergeStatus = 200;
    nextSmartMergeBody = { ok: true, items: [{ runId: 'm-2', turn: 2, status: 'merged' }] };
    const r2Merged = makeRun({
      ...r2,
      worktree: makeWorktree({ status: 'merged', mergedVia: 'agent', agentMerge: { status: 'merged', cleanup: 'removed' } }),
    });
    runsBySession.set('sess-main', [r1Merged, r2Merged]);

    buttons.length = 0;
    renderToStaticMarkup(React.createElement(LocalAgentSessionPanelActions, { sessionId: 'sess-main', t: tZh }));
    const retryBtn = buttons.find(b => b.text === '智能合入（1）');
    assert.ok(retryBtn);
    retryBtn.props.onClick();
    await new Promise(resolve => setTimeout(resolve, 20));
    await publish('sess-main', [r1Merged, r2Merged]);
    assert.equal(posts.length, 2);

    const zeroPendingAfterMerge = renderToStaticMarkup(React.createElement(LocalAgentSessionPanelActions, { sessionId: 'sess-main', t: tZh }));
    assert.doesNotMatch(zeroPendingAfterMerge, /data-smart-merge-action/, 'Batch button must hide when pending drops to 0');
    assert.match(zeroPendingAfterMerge, /role="status"/);
    assert.match(zeroPendingAfterMerge, /data-smart-merge-toast=""/);
    assert.match(zeroPendingAfterMerge, /data-smart-merge-state="merged"/);
    assert.match(zeroPendingAfterMerge, />1 项已处理，目标 main</, 'Transition to complete renders bounded dismissible completion notice');

    // 4. Error failure state is distinct from busy/pending and allows explicit retry.
    nextSmartMergeStatus = 500;
    nextSmartMergeBody = { ok: false, error: 'owner_unavailable' };
    buttons.length = 0;
    renderToStaticMarkup(React.createElement(LocalAgentSessionPanelActions, { sessionId: 'sess-other', t: tZh }));
    const otherBtn = buttons.find(b => b.text === '智能合入（1）');
    assert.ok(otherBtn);
    otherBtn.props.onClick();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(posts.length, 3);

    buttons.length = 0;
    const errorHtml = renderToStaticMarkup(React.createElement(LocalAgentSessionPanelActions, { sessionId: 'sess-other', t: tZh }));
    assert.match(errorHtml, /role="alert"/);
    assert.match(errorHtml, /data-smart-merge-state="error"/);
    assert.match(errorHtml, /data-tone="error"/);
    assert.match(errorHtml, /智能合入失败：/);
    const afterErrBtn = buttons.find(b => b.text === '智能合入（1）');
    assert.ok(afterErrBtn && afterErrBtn.props.disabled === false, 'Button must re-enable after failure for retry');

    // 5. Server-side processing worktree disables header button and clicking does not POST.
    await publish('sess-other', [makeRun({
      runId: 'o-proc',
      sessionId: 'sess-other',
      worktree: makeWorktree({ status: 'active', agentMerge: { status: 'processing', reason: 'Agent reviewing' } }),
    })]);
    buttons.length = 0;
    const procHtml = renderToStaticMarkup(React.createElement(LocalAgentSessionPanelActions, { sessionId: 'sess-other', t: tZh }));
    assert.match(procHtml, />智能合入中…</);
    assert.match(procHtml, /aria-busy="true"/);
    const procBtn = buttons.find(b => b.props['data-smart-merge-action'] === 'session');
    assert.ok(procBtn && procBtn.props.disabled === true);
    procBtn.props.onClick();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(posts.length, 3, 'Clicking while server reports processing must not POST');

    await publish('sess-other', [makeRun({ sessionId: 'sess-other', turns: 1, worktree: makeWorktree({
      agentMerge: { rootReview: true, status: 'processing', stage: 'checking', reason: 'waiting_for_root', turn: 1 },
    }) })]);
    buttons.length = 0;
    renderToStaticMarkup(React.createElement(LocalAgentSessionPanelActions, { sessionId: 'sess-other', t: tZh }));
    const wake = buttons.find(b => b.props['data-smart-merge-action'] === 'session');
    assert.equal(wake?.props.disabled, false);
    await wake!.props.onClick();
    assert.equal(posts.length, 4);

    clearSessionSmartMergeState();
  } finally {
    for (const unsub of unsubscribers) unsub();
    for (const ctrl of streams.values()) ctrl.close();
  }
});

test('WorktreeAgentMergeNotice preserves existing result notices across processing, merged, kept, needs_attention, and zh/en copy', async () => {
  const { exports } = await loadInteractiveUiModule('src/ui/WorktreeMergeNotice.tsx');
  const { WorktreeAgentMergeNotice } = exports;

  for (const [lang, dict] of [['zh', zh], ['en', en]] as const) {
    const t = makeT(dict);

    const processingWt = makeWorktree({
      status: 'active',
      agentMerge: { status: 'processing', reason: 'Checking tests before merge' },
    });
    const processingHtml = renderToStaticMarkup(React.createElement(WorktreeAgentMergeNotice, { worktree: processingWt, t }));
    assert.match(processingHtml, /role="status"/);
    assert.match(processingHtml, /aria-live="polite"/);
    assert.match(processingHtml, /data-agent-merge-status="processing"/);
    assert.match(processingHtml, /Checking tests before merge/);
    assert.match(processingHtml, lang === 'zh' ? /Agent 合入处理中/ : /Agent merging/);

    const mergedCleanedWt = makeWorktree({
      status: 'merged',
      mergedVia: 'agent',
      agentMerge: { status: 'merged', commit: 'deadbeef1234567890', cleanup: 'removed' },
    });
    const mergedCleanedHtml = renderToStaticMarkup(React.createElement(WorktreeAgentMergeNotice, { worktree: mergedCleanedWt, t }));
    assert.match(mergedCleanedHtml, /data-agent-merge-status="merged"/);
    assert.match(mergedCleanedHtml, /data-worktree-kept="false"/);
    assert.match(mergedCleanedHtml, /deadbeef1234/);
    assert.match(mergedCleanedHtml, lang === 'zh' ? /已清理工作树/ : /worktree cleaned/);

    const mergedKeptWt = makeWorktree({
      status: 'active',
      agentMerge: {
        status: 'merged',
        commit: 'cafe0123456789ab',
        verified: false,
        extraChanges: true,
        reason: 'Untracked file docs/notes.md remains in worktree',
      },
    });
    const mergedKeptHtml = renderToStaticMarkup(React.createElement(WorktreeAgentMergeNotice, { worktree: mergedKeptWt, t }));
    assert.match(mergedKeptHtml, /data-agent-merge-status="needs_attention"/);
    assert.match(mergedKeptHtml, /data-worktree-kept="true"/);
    assert.match(mergedKeptHtml, /cafe01234567/);
    assert.match(mergedKeptHtml, /Untracked file docs\/notes\.md remains in worktree/);
    assert.match(mergedKeptHtml, lang === 'zh' ? /需要确认 · 保留工作树/ : /Needs attention · worktree kept/);

    const attentionWt = makeWorktree({
      status: 'active',
      agentMerge: {
        status: 'needs_attention',
        reason: 'Conflict in src/app.ts requires manual decision',
      },
    });
    const attentionHtml = renderToStaticMarkup(React.createElement(WorktreeAgentMergeNotice, { worktree: attentionWt, t }));
    assert.match(attentionHtml, /data-agent-merge-status="needs_attention"/);
    assert.match(attentionHtml, /data-worktree-kept="true"/);
    assert.match(attentionHtml, /Conflict in src\/app\.ts requires manual decision/);

    assert.equal(readWorktreeAgentMerge(makeWorktree()), undefined);
    assert.equal(formatWorktreeAgentMergeSummary(makeWorktree(), t), undefined);
    assert.equal(renderToStaticMarkup(React.createElement(WorktreeAgentMergeNotice, { worktree: makeWorktree(), t })), '');
  }
});

test('No per-task agent-merge actions anywhere across WorktreeActions, WorktreeDiffReviewer, and LocalAgentDelegateToolView while preserving ordinary merge, view diff, and result notices', async () => {
  const posts: string[] = [];
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;

  // 1. WorktreeActions (used by dock, activity rows, and tool cards)
  const dockMod = await loadInteractiveUiModule('src/ui/LocalAgentWorktreeDock.tsx', {
    window: { location: new URL('https://example.test/dsh/') },
    document: {
      baseURI: 'https://example.test/dsh/',
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    },
    fetch: async (url: string, init: RequestInit) => {
      if (init.method === 'POST') posts.push(url);
      return Response.json({ runs: [] });
    },
  });
  const { WorktreeActions } = dockMod.exports;
  const run = makeRun({
    runId: 'run-no-per-task',
    worktree: makeWorktree({ agentMerge: { status: 'needs_attention', reason: 'Needs review' } }),
  });

  dockMod.clearButtons();
  const actionsZh = renderToStaticMarkup(React.createElement(WorktreeActions, { run, t: makeT(zh), discard: true }));
  const actionsEn = renderToStaticMarkup(React.createElement(WorktreeActions, { run, t: makeT(en), discard: true }));
  assert.match(actionsZh, />查看变更</);
  assert.match(actionsZh, />合入主分支</);
  assert.match(actionsZh, />丢弃</);
  assert.doesNotMatch(actionsZh, />刷新对账</);
  assert.match(actionsZh, /Needs review/);
  assert.doesNotMatch(actionsZh, /交给 Agent 合入|智能合入|class="wt-agent-merge"/);
  assert.doesNotMatch(actionsEn, /Hand to Agent|Smart merge|class="wt-agent-merge"/);

  // Processing state still disables ordinary merge/discard on the run.
  dockMod.clearButtons();
  const procRun = makeRun({
    runId: 'run-proc-only',
    worktree: makeWorktree({ agentMerge: { status: 'processing', reason: 'Agent running git merge' } }),
  });
  const procActionsHtml = renderToStaticMarkup(React.createElement(WorktreeActions, { run: procRun, t: makeT(zh), discard: true }));
  assert.match(procActionsHtml, /Agent 合入处理中/);
  const mergeBtn = dockMod.buttons.find(b => b.props.className === 'wt-merge');
  assert.ok(mergeBtn && mergeBtn.props.disabled === true);

  // 2. WorktreeDiffReviewer (full-page diff inspector)
  const diffMod = await loadInteractiveUiModule('src/ui/WorktreeDiffReviewer.tsx');
  const { WorktreeDiffReviewer } = diffMod.exports;
  const worktree = makeWorktree({
    status: 'active',
    agentMerge: { status: 'needs_attention', reason: 'Extra unstaged changes in README.md; worktree kept' },
  });
  const diffHtml = renderToStaticMarkup(React.createElement(WorktreeDiffReviewer, {
    runId: 'run-diff-1',
    worktree,
    diffData: {
      runId: 'run-diff-1',
      worktree,
      files: [{ path: 'src/demo.ts', status: 'modified', additions: 2, deletions: 1 }],
      diff: '',
      truncated: false,
      hasChanges: true,
    },
    parsedFiles: [],
    loadingDiff: false,
    live: false,
    canResume: true,
    t: makeT(zh),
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
    confirmAction: null,
    onConfirmActionChange() {},
    mergeStrategy: 'merge',
    onMergeStrategyChange() {},
    commitMessage: '',
    onCommitMessageChange() {},
    busyAction: null,
    feedback: null,
    onMerge: async () => {},
    onDiscard: async () => {},
    onResolveConflict: async () => {},
  }));
  assert.match(diffHtml, />合并到主分支</);
  assert.match(diffHtml, />丢弃改动</);
  assert.match(diffHtml, /需要确认 · 保留工作树/);
  assert.match(diffHtml, /Extra unstaged changes in README\.md; worktree kept/);
  assert.doesNotMatch(diffHtml, /交给 Agent 合入|智能合入|仅影响本次任务/);

  // 3. LocalAgentDelegateToolView (settled card preserves notice, zero POSTs)
  const toolMod = await loadInteractiveUiModule('src/ui/LocalAgentToolViews.tsx', {
    window: { location: new URL('https://example.test/dsh/') },
    document: {
      baseURI: 'https://example.test/dsh/',
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    },
    fetch: async (url: string, init: RequestInit) => {
      if (url.includes('/runs/stream')) {
        return new Response(new ReadableStream({ start(controller) { streamController = controller; } }));
      }
      if (init.method === 'POST') posts.push(url);
      return Response.json({ runs: [] });
    },
  });
  const { LocalAgentDelegateToolView } = toolMod.exports;
  const settledHtml = renderToStaticMarkup(React.createElement(LocalAgentDelegateToolView, {
    t: makeT(zh),
    sessionId: 'sess-card',
    phase: 'result',
    useDisclosure: () => ({ expanded: false, toggle() {} }),
    block: {
      content: [{
        type: 'text',
        text: JSON.stringify({
          runId: 'run-settled-1',
          status: 'completed',
          worktree: {
            path: '/repo/.worktrees/s1',
            branch: 'octopus/s1',
            baseBranch: 'main',
            baseCommit: '1111111',
            repoRoot: '/repo',
            status: 'merged',
            mergedVia: 'agent',
            agentMerge: {
              status: 'merged',
              commit: '9988776655443322',
              cleaned: false,
              reason: 'Extra untracked artifact kept for inspection',
            },
          },
        }),
      }],
    },
  }));
  assert.match(settledHtml, />主助手已合并</);
  assert.match(settledHtml, /已合入（Git 核实）· 保留工作树/);
  assert.match(settledHtml, /data-tone="success"/);
  assert.match(settledHtml, /998877665544/);
  assert.match(settledHtml, /Extra untracked artifact kept for inspection/);
  assert.doesNotMatch(settledHtml, /交给 Agent 合入|智能合入/);

  // 4. Detail/inspector (LocalAgentSessionView.tsx) retains WorktreeAgentMergeNotice and has no per-task agent-merge actions or obsolete once-hint copy.
  const sessionViewSrc = readFileSync(join(rootDir, 'src/ui/LocalAgentSessionView.tsx'), 'utf8');
  assert.match(sessionViewSrc, /<WorktreeAgentMergeNotice/);
  assert.doesNotMatch(sessionViewSrc, /handleAgentMerge|onAgentMerge|wtAgentMergeOnceHint|wtAgentMergeSubmitting|wtAgentMerge'|requestLocalAgentWorktreeAgentMerge|'agent-merge'/);

  assert.equal(posts.length, 0);
  streamController?.close();
});

test('LocalAgentsPanel uses the shared worktree check defaults only for omitted limits', async () => {
  const { exports: { LocalAgentsPanel } } = await loadInteractiveUiModule('src/ui/LocalAgentsPanel.tsx');
  for (const limits of [{}, { worktreeCheckTimeoutSeconds: 23 }, { worktreeCheckBudgetSeconds: 500 }]) {
    const localAgents = { ...createDefaultLocalAgentsConfig(), ...limits };
    const draft = routingConfigToDraft({ ...createDefaultRoutingConfig(), localAgents });
    const html = renderToStaticMarkup(React.createElement(LocalAgentsPanel, {
      t: makeT(en), locale: 'en', draft, disabled: false, instance: 'limits', view: 'basics',
      onChange: () => assert.fail('Displaying defaults must leave the draft untouched'),
    }));
    const values = [...html.matchAll(/<input[^>]+max="7200"[^>]+value="(\d+)"/g)].map(match => Number(match[1]));
    const expected = { ...WORKTREE_CHECK_DEFAULTS, ...limits };
    assert.deepEqual(values, [expected.worktreeCheckTimeoutSeconds, expected.worktreeCheckBudgetSeconds]);
    assert.deepEqual(routingDraftToConfig(draft).localAgents, localAgents);
  }
});

test('LocalAgentsPanel uses updated 自动智能合入 / Auto smart merge label while keeping cleanup switch and config keys unchanged', async () => {
  const { exports, buttons, clearButtons } = await loadInteractiveUiModule('src/ui/LocalAgentsPanel.tsx');
  const { LocalAgentsPanel } = exports;

  const baseConfig = createDefaultRoutingConfig();
  baseConfig.localAgents = createDefaultLocalAgentsConfig();
  baseConfig.localAgents.worktreeAutoCleanDays = 14;
  const draft = routingConfigToDraft(baseConfig);

  assert.deepEqual(readWorktreeMergeSettings(draft.localAgents), {
    worktreeAutoAgentMerge: false,
    worktreeCleanupAfterMerge: false,
  });

  for (const [locale, dict] of [['zh', zh], ['en', en]] as const) {
    const t = makeT(dict);
    const changes: any[] = [];
    clearButtons();
    const html = renderToStaticMarkup(React.createElement(LocalAgentsPanel, {
      t,
      locale,
      draft,
      savedAgents: baseConfig.localAgents,
      disabled: false,
      instance: 'inst-1',
      onChange: (next: unknown) => { changes.push(next); },
      view: 'all',
    }));

    assert.equal(changes.length, 0, 'Rendering LocalAgentsPanel must not mutate user settings');
    assert.match(html, locale === 'zh' ? />自动智能合入</ : />Auto smart merge</);
    assert.match(html, locale === 'zh' ? />合入成功后，自动清理工作树</ : />Automatically clean up worktree after successful merge</);
    assert.match(html, locale === 'zh' ? /闲置工作树按天自动清理/ : /Auto-clean idle worktrees after \(days\)/);
    assert.doesNotMatch(html, /自动交给 Agent 合入|Automatically hand completed tasks to Agent/);

    const autoMergeSwitch = buttons.find(b => b.props['aria-labelledby'] === 'inst-1-wt-auto-merge-label');
    const cleanupSwitch = buttons.find(b => b.props['aria-labelledby'] === 'inst-1-wt-cleanup-after-merge-label');
    assert.ok(autoMergeSwitch && cleanupSwitch);
    assert.equal(autoMergeSwitch.props.role, 'switch');
    assert.equal(cleanupSwitch.props.role, 'switch');
    assert.equal(autoMergeSwitch.props['aria-checked'], false);
    assert.equal(cleanupSwitch.props['aria-checked'], false);

    autoMergeSwitch.props.onClick();
    assert.equal(changes.length, 1);
    assert.equal(changes[0].worktreeAutoAgentMerge, true);
    assert.equal(readWorktreeMergeSettings(changes[0]).worktreeCleanupAfterMerge, false);
    assert.equal(changes[0].worktreeAutoCleanDays, 14);

    cleanupSwitch.props.onClick();
    assert.equal(changes.length, 2);
    assert.equal(changes[1].worktreeCleanupAfterMerge, true);
    assert.equal(readWorktreeMergeSettings(changes[1]).worktreeAutoAgentMerge, false);
    assert.equal(changes[1].worktreeAutoCleanDays, 14);

    for (const [index, edited] of changes.entries()) {
      const saved = routingDraftToConfig({ ...draft, localAgents: JSON.parse(JSON.stringify(edited)) });
      const reopened = routingConfigToDraft(JSON.parse(JSON.stringify(saved)));
      assert.deepEqual(readWorktreeMergeSettings(reopened.localAgents), {
        worktreeAutoAgentMerge: index === 0,
        worktreeCleanupAfterMerge: index === 1,
      });
      assert.equal(reopened.localAgents?.worktreeAutoCleanDays, 14);
    }

    for (const [key, policy] of [['localAgentsWritePolicyWorktree', 'worktree'], ['localAgentsWritePolicyDirect', 'workspace-write']] as const) {
      const radio = buttons.find(b => b.props.role === 'radio' && b.text.startsWith(t(key)));
      assert.ok(radio);
      radio.props.onClick();
      assert.equal(changes.at(-1).writePolicy, policy);
      assert.ok(!Object.hasOwn(changes.at(-1), 'allowWrite'));
    }
  }

  const updated = updateWorktreeMergeSettings(baseConfig.localAgents, { worktreeAutoAgentMerge: true });
  assert.deepEqual(readWorktreeMergeSettings(updated), {
    worktreeAutoAgentMerge: true,
    worktreeCleanupAfterMerge: false,
  });
  const invalidDraft = structuredClone(draft);
  (invalidDraft.localAgents as unknown as Record<string, unknown>).worktreeAutoAgentMerge = 'yes';
  assert.equal(routingDraftIssue(invalidDraft)?.field, 'localAgents');
  const invalidDraft2 = structuredClone(draft);
  (invalidDraft2.localAgents as unknown as Record<string, unknown>).worktreeCleanupAfterMerge = 1;
  assert.equal(routingDraftIssue(invalidDraft2)?.field, 'localAgents');
});

test('LocalAgentWorktreeDock standalone styles and zero-HTTP mount/render behavior', async () => {
  const posts: Array<{ url: string; body: unknown }> = [];
  let streamCtrl: ReadableStreamDefaultController<Uint8Array> | undefined;
  const streamReady = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
  const dockOnly = await loadInteractiveUiModule('src/ui/LocalAgentWorktreeDock.tsx', {
    window: { location: new URL('https://example.test/dsh/') },
    document: {
      baseURI: 'https://example.test/dsh/',
      visibilityState: 'visible',
      addEventListener() {},
      removeEventListener() {},
    },
    fetch: async (url: string, init: RequestInit) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith('/runs/stream')) {
        return new Response(new ReadableStream({
          start(controller) {
            streamCtrl = controller;
            streamReady.resolve(controller);
          },
        }));
      }
      if (init.method === 'POST') posts.push({ url, body: init.body ? JSON.parse(String(init.body)) : undefined });
      return Response.json({ runs: [] });
    },
  });

  const { LocalAgentWorktreeDock, worktreeActionStyles } = dockOnly.exports;
  assert.match(worktreeActionStyles, /\.smw-row \.wt-actions/);
  assert.match(worktreeActionStyles, /\.smw-chip\[data-tone="warning"\]/);

  // Empty/blank sessionId renders nothing and triggers no POSTs.
  assert.equal(renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: '', t: makeT(zh) })), '');
  assert.equal(renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: '   ', t: makeT(zh) })), '');
  assert.equal(renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-empty', t: makeT(zh) })), '');
  assert.equal(posts.length, 0);
  streamCtrl?.close();
});

test('LocalAgentWorktreeDock and LocalAgentActivitySection share smart-merge state, single POST dedupe, single-card layouts, and ordinary controls', async () => {
  const smartPosts: Array<{ url: string; body: unknown }> = [];
  let refreshGate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  const refreshing = Promise.withResolvers<void>();
  const reconcilePosts: Array<{ url: string; body: unknown }> = [];
  const streams = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
  const streamReady = new Map<string, PromiseWithResolvers<ReadableStreamDefaultController<Uint8Array>>>();
  const getStreamReady = (sid: string) => {
    let p = streamReady.get(sid);
    if (!p) {
      p = Promise.withResolvers<ReadableStreamDefaultController<Uint8Array>>();
      streamReady.set(sid, p);
    }
    return p;
  };
  const runsBySession = new Map<string, LocalAgentRunSnapshot[]>();
  const deferredPostBySession = new Map<string, PromiseWithResolvers<Response>>();
  let nextSmartMergeStatus = 200;
  let nextSmartMergeBody: Record<string, unknown> = { ok: true, items: [] };

  const entrySource = `
    export { LocalAgentActivitySection, LocalAgentSessionPanelActions } from './src/ui/LocalAgentActivitySection.tsx';
    export { LocalAgentWorktreeDock, dockWorkflowIssues, dockSummary } from './src/ui/LocalAgentWorktreeDock.tsx';
    export { observeLocalAgentRunsList } from './src/ui/local-agent-runs-client.ts';
    export {
      clearSessionSmartMergeState,
      releaseWorktreeAction,
      tryAcquireWorktreeAction,
      dockIssueId, updateDockDisclosure, getSessionSmartMergeUiState, setSmartMergeHistoryOpen,
    } from './src/ui/worktree-agent-merge.ts';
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
    window: { location: new URL('https://example.test/dsh/') },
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
      if (init.method === 'POST' && parsed.pathname.endsWith(`/${LOCAL_AGENT_SMART_MERGE_PATH}`)) {
        const body = JSON.parse(String(init.body));
        smartPosts.push({ url, body });
        const deferred = body?.sessionId ? deferredPostBySession.get(body.sessionId) : undefined;
        if (deferred) return deferred.promise;
        return Response.json(nextSmartMergeBody, { status: nextSmartMergeStatus });
      }
      if (init.method === 'POST' && parsed.pathname.endsWith('/worktrees/reconcile')) {
        const body = JSON.parse(String(init.body));
        reconcilePosts.push({ url, body });
        return Response.json({ ok: true, reconciled: 1, cleaned: [], snapshot: { items: [] } });
      }
      if (parsed.pathname.endsWith('/runs')) {
        const sid = parsed.searchParams.get('sessionId') ?? '__all__';
        if (sid === 'sess-shared' && refreshGate) {
          refreshing.resolve();
          await refreshGate.promise;
        }
        return Response.json({ runs: runsBySession.get(sid) ?? [] });
      }
      return Response.json({ runs: [] });
    },
  })(customRequire, mod, mod.exports);

  const {
    LocalAgentActivitySection,
    LocalAgentWorktreeDock,
    dockWorkflowIssues, dockSummary, dockIssueId, updateDockDisclosure, getSessionSmartMergeUiState, setSmartMergeHistoryOpen,
    observeLocalAgentRunsList,
    clearSessionSmartMergeState,
    tryAcquireWorktreeAction,
    releaseWorktreeAction,
  } = mod.exports;

  const tZh = makeT(zh);
  const tEn = makeT(en);
  const receipt = (token: string) => JSON.stringify([...Array(17).fill(''), token]);
  const row = { runId: 'r', turn: 1, batchId: 'batch-a', disposition: 'exception', active: false, stage: 'awaiting_decision', outcome: 'blocked', paths: [], sourceFingerprint: receipt('secret-a') };
  const view = { kind: 'exceptions', batchKey: 'batch:batch-a', rows: [row], summary: { text: 'needs attention' } };
  const issueA = dockWorkflowIssues(view);
  assert.equal(issueA.length, 1, 'Tokenless/manual-inspection decisions are actionable too');
  assert.ok(!issueA[0].includes('secret-a'));
  assert.equal(dockWorkflowIssues({ ...view, kind: 'error' }).length, 0);
  assert.equal(dockWorkflowIssues({ ...view, kind: 'complete_notice' }).length, 0);
  assert.equal(dockWorkflowIssues({ ...view, rows: [{ ...row, disposition: 'active', active: true, stage: 'reviewing' }] }).length, 0);
  assert.equal(dockWorkflowIssues({ ...view, rows: [{ ...row, sourceFingerprint: receipt(''), outcome: 'diverged' }] }).length, 1);
  const sid = 'dock-transition';
  updateDockDisclosure(sid, { type: 'toggle' });
  assert.equal(getSessionSmartMergeUiState(sid).dockDisclosure.expanded, true);
  updateDockDisclosure(sid, { type: 'toggle' });
  assert.equal(getSessionSmartMergeUiState(sid).dockDisclosure.expanded, false);
  setSmartMergeHistoryOpen(sid, 'dock', true);
  setSmartMergeHistoryOpen(sid, 'sidebar', true);
  updateDockDisclosure(sid, { type: 'issues', ids: issueA });
  assert.equal(getSessionSmartMergeUiState(sid).dockDisclosure.expanded, true);
  assert.ok(!JSON.stringify(getSessionSmartMergeUiState(sid).dockDisclosure).includes('secret-a'));
  assert.equal(getSessionSmartMergeUiState(sid).historyOpenByVariant.dock, undefined);
  assert.equal(getSessionSmartMergeUiState(sid).historyOpenByVariant.sidebar, true);
  updateDockDisclosure(sid, { type: 'toggle' });
  const updatedReceipt = JSON.parse(receipt('secret-a'));
  updatedReceipt[15] = 12345;
  updatedReceipt[16] = 67890;
  updateDockDisclosure(sid, { type: 'issues', ids: dockWorkflowIssues({ ...view, rows: [{ ...row, sourceFingerprint: JSON.stringify(updatedReceipt) }] }) });
  assert.equal(getSessionSmartMergeUiState(sid).dockDisclosure.expanded, false, 'Identical update after remount stays folded');
  updateDockDisclosure(sid, { type: 'issues', ids: dockWorkflowIssues({ ...view, rows: [{ ...row, sourceFingerprint: receipt('secret-b') }] }) });
  assert.equal(getSessionSmartMergeUiState(sid).dockDisclosure.expanded, true, 'New receipt opens');
  updateDockDisclosure(sid, { type: 'toggle' });
  updateDockDisclosure(sid, { type: 'issues', ids: dockWorkflowIssues({ ...view, rows: [{ ...row, batchId: 'batch-b' }] }) });
  assert.equal(getSessionSmartMergeUiState(sid).dockDisclosure.expanded, true, 'New batch opens');
  const manual = dockIssueId(['manual', 'r', 1, 'conflict', ['a.ts']]);
  updateDockDisclosure(sid, { type: 'issues', ids: [manual] });
  updateDockDisclosure(sid, { type: 'toggle' });
  updateDockDisclosure(sid, { type: 'issues', ids: [manual] });
  assert.equal(getSessionSmartMergeUiState(sid).dockDisclosure.expanded, false, 'Repeated manual conflict stays folded');
  updateDockDisclosure('dock-other', { type: 'issues', ids: issueA });
  assert.equal(getSessionSmartMergeUiState('dock-other').dockDisclosure.expanded, true);
  assert.equal(getSessionSmartMergeUiState(sid).dockDisclosure.expanded, false);
  assert.equal(dockSummary(false, { text: 'merged', error: false }, undefined, '2 pending').text, '2 pending');
  assert.equal(dockSummary(false, { text: 'manual failed', error: true }, view, '2 pending').text, 'manual failed');
  assert.equal(dockSummary(true, { text: 'manual failed', error: true }, view, '2 pending').text, 'needs attention');
  const unsubscribers: Array<() => void> = [];
  const waitUpdates = new Map<string, PromiseWithResolvers<void>>();

  const subscribeSession = (sessionId: string) => {
    const obs = observeLocalAgentRunsList(sessionId);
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
    ctrl.enqueue(new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify({ runs })}\n\n`));
    await pending.promise;
  };

  try {
    // 1. 4 pending worktrees (screenshot scenario): collapsed & expanded placement and no row smart-merge.
    subscribeSession('sess-shared');
    subscribeSession('sess-single');
    subscribeSession('sess-isolated');
    subscribeSession('sess-empty-res');

    const fourRuns = Array.from({ length: 4 }, (_, i) => makeRun({
      runId: `d-${i + 1}`,
      sessionId: 'sess-shared',
      turns: 1,
      finishedAt: 2000 + i,
      description: `Task ${i + 1}`,
      worktree: makeWorktree({ branch: `octopus/d-${i + 1}` }),
    }));
    await publish('sess-shared', [
      ...fourRuns,
      makeRun({ runId: 'd-live', sessionId: 'sess-shared', phase: 'running', description: 'Running task' }),
      makeRun({ runId: 'd-merged', sessionId: 'sess-shared', description: 'Merged task', worktree: makeWorktree({ status: 'merged' }) }),
      makeRun({ runId: 'd-foreign', sessionId: 'sess-isolated', description: 'Foreign task' }),
    ]);
    await publish('sess-isolated', [
      makeRun({ runId: 'iso-1', sessionId: 'sess-isolated', turns: 1, description: 'Isolated task' }),
    ]);

    for (const [t, button, reconcile] of [[tZh, '智能合入（4）', '刷新对账'], [tEn, 'Smart merge (4)', 'Reconcile']] as const) {
      buttons.length = 0;
      const dock = renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-shared', t }));
      assert.equal((dock.match(/class="smw-card"/g) ?? []).length, 1);
      assert.doesNotMatch(dock, /class="wt-toggle"|Foreign task/);
      for (const run of fourRuns) assert.equal(dock.split('>' + run.description + '<').length - 1, 1);
      assert.equal(buttons.filter(b => b.text === button).length, 1);
      assert.equal(buttons.filter(b => b.text === reconcile).length, 1);
      for (const label of ['wtViewDiff', 'wtMerge', 'wtDiscard'] as const)
        assert.equal(buttons.filter(b => b.text === t(label)).length, 4);
    }

    await publish('sess-single', [
      makeRun({ runId: 's-1', sessionId: 'sess-single', turns: 1, description: 'Single task', worktree: makeWorktree({ branch: 'octopus/s-1' }) }),
      makeRun({ runId: 's-live', sessionId: 'sess-single', phase: 'running', description: 'Live task' }),
      makeRun({ runId: 's-foreign', sessionId: 'sess-other', description: 'Foreign leak' }),
    ]);
    buttons.length = 0;
    const singleZh = renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-single', t: tZh }));
    assert.match(singleZh, /class="smw-dock-disclosure" aria-expanded="false"/);
    assert.match(singleZh, /class="smw-dock-details" hidden=""/);
    assert.match(singleZh, /<li class="smw-row smw-pending-row" data-run-id="s-1">/);
    assert.match(singleZh, />查看变更</);
    assert.match(singleZh, />合入主分支</);
    assert.match(singleZh, />丢弃</);
    assert.match(singleZh, />智能合入（1）<\/button>/);
    assert.match(singleZh, />刷新对账<\/button>/);
    assert.doesNotMatch(singleZh, /Foreign leak/);
    assert.equal(buttons.filter(b => b.props['data-smart-merge-action'] === 'session').length, 1);

    const singleEn = renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-single', t: tEn }));
    assert.match(singleEn, />Smart merge \(1\)<\/button>/);
    assert.match(singleEn, />Reconcile<\/button>/);
    const disclosure = buttons.find(b => b.props.className === 'smw-dock-disclosure');
    assert.ok(disclosure && disclosure.props['aria-expanded'] === false && disclosure.props['aria-controls']);
    disclosure.props.onClick();
    assert.equal(smartPosts.length, 0, 'Disclosure must never start a merge');
    disclosure.props.onClick();

    // Ordinary reconcile button in dock still calls /worktrees/reconcile with autoClean:false and never touches smart-merge.
    buttons.length = 0;
    renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-shared', t: tZh }));
    const reconcileBtn = buttons.find(b => b.text === '刷新对账');
    assert.ok(reconcileBtn);
    reconcileBtn.props.onClick();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(reconcilePosts.length, 4);
    assert.deepEqual(reconcilePosts[0]!.body, { runId: 'd-1', autoClean: false });
    assert.equal(smartPosts.length, 0);

    // 3. Shared in-flight state & single POST across Dock + Sidebar clicks.
    buttons.length = 0;
    renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-shared', t: tZh }));
    const dockBtn = buttons.find(b => b.props['data-smart-merge-action'] === 'session');
    buttons.length = 0;
    renderToStaticMarkup(React.createElement(LocalAgentActivitySection, { sessionId: 'sess-shared', t: tZh }));
    const sidebarBtn = buttons.find(b => b.props['data-smart-merge-action'] === 'session');
    assert.ok(dockBtn && sidebarBtn);
    assert.equal(dockBtn.text, '智能合入（4）');
    assert.equal(sidebarBtn.text, '智能合入（4）');

    const defShared = Promise.withResolvers<Response>();
    deferredPostBySession.set('sess-shared', defShared);

    let dockStopProp = false;
    dockBtn.props.onClick({ stopPropagation: () => { dockStopProp = true; } });
    assert.equal(dockStopProp, true);
    // Immediate cross-surface click on Sidebar + repeat click on Dock must NOT trigger a second POST.
    sidebarBtn.props.onClick();
    dockBtn.props.onClick();
    assert.equal(smartPosts.length, 1);
    assert.equal(smartPosts[0]!.url, `https://example.test/dsh/${LOCAL_AGENT_SMART_MERGE_PATH}`);
    assert.deepEqual(smartPosts[0]!.body, { sessionId: 'sess-shared' });

    // Both Dock (collapsed + expanded) and Sidebar immediately reflect busy/disabled state; isolated session unaffected.
    buttons.length = 0;
    const dockBusyHtml = renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-shared', t: tZh }));
    const dockBusySmartBtn = buttons.find(b => b.props['data-smart-merge-action'] === 'session');
    const dockBusyReconcileBtn = buttons.find(b => b.text === '刷新对账');
    const dockBusyMergeBtns = buttons.filter(b => b.props.className === 'wt-merge');
    assert.match(dockBusyHtml, />智能合入中…</);
    assert.match(dockBusyHtml, /class="smw-dock-details" hidden=""/);
    assert.match(dockBusyHtml, /共4项 · 已处理0项/);
    assert.ok(dockBusySmartBtn && dockBusySmartBtn.props.disabled === true && dockBusySmartBtn.props['aria-busy'] === true);
    assert.ok(dockBusyReconcileBtn && dockBusyReconcileBtn.props.disabled === true);
    assert.ok(dockBusyMergeBtns.length === 0);

    buttons.length = 0;
    const sidebarBusyHtml = renderToStaticMarkup(React.createElement(LocalAgentActivitySection, { sessionId: 'sess-shared', t: tZh }));
    const sidebarBusySmartBtn = buttons.find(b => b.props['data-smart-merge-action'] === 'session');
    assert.match(sidebarBusyHtml, />智能合入中…</);
    assert.ok(sidebarBusySmartBtn && sidebarBusySmartBtn.props.disabled === true && sidebarBusySmartBtn.props['aria-busy'] === true);

    const isolatedDockHtml = renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-isolated', t: tZh }));
    assert.match(isolatedDockHtml, />智能合入（1）</);
    assert.doesNotMatch(isolatedDockHtml, /智能合入中…/);

    // 4. Resolve with mixed result (2 merged, 2 needs_attention): both Dock and Sidebar show exact same summary & updated count.
    const mergedRuns = fourRuns.slice(0, 2).map(r => makeRun({
      ...r,
      worktree: makeWorktree({ branch: r.worktree!.branch, status: 'merged', mergedVia: 'agent', agentMerge: { status: 'merged', cleanup: 'removed' } }),
    }));
    const attentionRuns = fourRuns.slice(2).map(r => makeRun({
      ...r,
      worktree: makeWorktree({ branch: r.worktree!.branch, status: 'active', agentMerge: { status: 'needs_attention', reason: 'conflict' } }),
    }));
    runsBySession.set('sess-shared', [...mergedRuns, ...attentionRuns]);
    refreshGate = Promise.withResolvers<void>();
    defShared.resolve(Response.json({
      ok: true,
      items: [
        { runId: 'd-1', turn: 1, status: 'merged' },
        { runId: 'd-2', turn: 1, status: 'merged' },
        { runId: 'd-3', turn: 1, status: 'needs_attention', reason: 'conflict' },
        { runId: 'd-4', turn: 1, status: 'needs_attention', reason: 'conflict' },
      ],
    }));
    deferredPostBySession.delete('sess-shared');
    await refreshing.promise;
    sidebarBtn.props.onClick();
    assert.equal(smartPosts.length, 1, 'No second batch while the accepted result is refreshing');
    refreshGate.resolve();
    refreshGate = undefined;
    await new Promise(resolve => setTimeout(resolve, 20));
    await publish('sess-shared', [...mergedRuns, ...attentionRuns]);

    const dockMixedHtml = renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-shared', t: tZh }));
    const sidebarMixedHtml = renderToStaticMarkup(React.createElement(LocalAgentActivitySection, { sessionId: 'sess-shared', t: tZh }));
    for (const html of [dockMixedHtml, sidebarMixedHtml]) {
      assert.match(html, />智能合入（2）</);
      assert.match(html, /data-smart-merge-state="needs_attention"/);
      assert.match(html, /data-tone="warning"/);
      assert.match(html, /共4项 · 已处理2项/);
      assert.match(html, /2 项待处理/);
      assert.match(html, /存在冲突/);
    }

    // 5. Trigger from Sidebar -> Dock reflects busy immediately, clicking Dock sends NO second POST;
    // then resolve all merged -> pending drops to 0, bulk button hides on BOTH surfaces, after-merge summary stays visible & usable!
    buttons.length = 0;
    renderToStaticMarkup(React.createElement(LocalAgentActivitySection, { sessionId: 'sess-shared', t: tZh }));
    const sidebarRetryBtn = buttons.find(b => b.text === '智能合入（2）');
    buttons.length = 0;
    renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-shared', t: tZh }));
    const dockRetryBtn = buttons.find(b => b.text === '智能合入（2）');
    assert.ok(sidebarRetryBtn && dockRetryBtn);

    const defSecond = Promise.withResolvers<Response>();
    deferredPostBySession.set('sess-shared', defSecond);
    sidebarRetryBtn.props.onClick();
    dockRetryBtn.props.onClick();
    assert.equal(smartPosts.length, 2);

    const dockBusyFromSidebar = renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-shared', t: tZh }));
    assert.match(dockBusyFromSidebar, />智能合入中…</);
    assert.match(dockBusyFromSidebar, /aria-busy="true"/);

    const allMerged = fourRuns.map(r => makeRun({
      ...r,
      worktree: makeWorktree({ branch: r.worktree!.branch, status: 'merged', mergedVia: 'agent', agentMerge: { status: 'merged', cleanup: 'removed' } }),
    }));
    runsBySession.set('sess-shared', allMerged);
    defSecond.resolve(Response.json({
      ok: true,
      items: [
        { runId: 'd-3', turn: 1, status: 'merged' },
        { runId: 'd-4', turn: 1, status: 'merged' },
      ],
    }));
    deferredPostBySession.delete('sess-shared');
    await new Promise(resolve => setTimeout(resolve, 20));
    await publish('sess-shared', allMerged);

    const dockZeroAfterMerge = renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-shared', t: tZh }));
    const sidebarZeroAfterMerge = renderToStaticMarkup(React.createElement(LocalAgentActivitySection, { sessionId: 'sess-shared', t: tZh }));
    for (const html of [dockZeroAfterMerge, sidebarZeroAfterMerge]) {
      assert.doesNotMatch(html, /data-smart-merge-action/, 'Zero pending must hide bulk button');
      assert.match(html, /data-smart-merge-toast=""/);
      assert.match(html, /data-smart-merge-state="merged"/);
      assert.match(html, /data-tone="success"/);
      assert.match(html, /role="status"/);
      assert.match(html, />2 项已处理，目标 main</);
      assert.match(html, /data-smart-merge-history-toggle=""/);
    }

    // 6. Empty result (items: []) with zero remaining pending keeps summary usable without bulk button.
    await publish('sess-empty-res', [
      makeRun({ runId: 'e-1', sessionId: 'sess-empty-res', turns: 1, description: 'Already settled' }),
    ]);
    nextSmartMergeStatus = 200;
    nextSmartMergeBody = { ok: true, items: [] };
    buttons.length = 0;
    renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-empty-res', t: tZh }));
    const emptyResBtn = buttons.find(b => b.text === '智能合入（1）');
    assert.ok(emptyResBtn);
    emptyResBtn.props.onClick();
    await new Promise(resolve => setTimeout(resolve, 20));
    await publish('sess-empty-res', [
      makeRun({ runId: 'e-1', sessionId: 'sess-empty-res', turns: 1, worktree: makeWorktree({ status: 'merged' }) }),
    ]);
    assert.equal(smartPosts.length, 3);
    const dockEmptyResult = renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-empty-res', t: tZh }));
    assert.doesNotMatch(dockEmptyResult, /data-smart-merge-action/);
    assert.match(dockEmptyResult, /data-smart-merge-state="empty"/);
    assert.match(dockEmptyResult, />暂无可处理项</);

    // 7. Manual worktree action lock and server-side processing disable Dock smart-merge button and block POST.
    assert.equal(tryAcquireWorktreeAction('iso-1', 'merge'), true);
    buttons.length = 0;
    renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-isolated', t: tZh }));
    const lockedByManual = buttons.find(b => b.props['data-smart-merge-action'] === 'session');
    assert.ok(lockedByManual && lockedByManual.props.disabled === true && lockedByManual.props.title === tZh('wtBusy'));
    lockedByManual.props.onClick();
    assert.equal(smartPosts.length, 3);
    releaseWorktreeAction('iso-1');

    // Error state shows role="alert" in Dock and re-enables retry.
    nextSmartMergeStatus = 500;
    nextSmartMergeBody = { ok: false, error: 'owner_unavailable' };
    buttons.length = 0;
    renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-isolated', t: tZh }));
    const isoBtn = buttons.find(b => b.text === '智能合入（1）');
    assert.ok(isoBtn && isoBtn.props.disabled === false);
    isoBtn.props.onClick();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(smartPosts.length, 4);

    buttons.length = 0;
    const dockErrHtml = renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-isolated', t: tZh }));
    assert.match(dockErrHtml, /role="alert"/);
    assert.match(dockErrHtml, /data-smart-merge-state="error"/);
    assert.match(dockErrHtml, /智能合入失败：/);
    const retryAfterErr = buttons.find(b => b.text === '智能合入（1）');
    assert.ok(retryAfterErr && retryAfterErr.props.disabled === false);

    // Server-side processing disables Dock smart-merge button and blocks POST.
    await publish('sess-isolated', [
      makeRun({
        runId: 'iso-1',
        sessionId: 'sess-isolated',
        turns: 1,
        worktree: makeWorktree({ status: 'active', agentMerge: { status: 'processing', reason: 'Agent reviewing' } }),
      }),
    ]);
    buttons.length = 0;
    const dockServerProc = renderToStaticMarkup(React.createElement(LocalAgentWorktreeDock, { sessionId: 'sess-isolated', t: tZh }));
    assert.match(dockServerProc, />智能合入中…</);
    const procBtn = buttons.find(b => b.props['data-smart-merge-action'] === 'session');
    assert.ok(procBtn && procBtn.props.disabled === true);
    procBtn.props.onClick();
    assert.equal(smartPosts.length, 4);

    clearSessionSmartMergeState();
  } finally {
    for (const unsub of unsubscribers) unsub();
    for (const ctrl of streams.values()) ctrl.close();
  }
});

test('root review cards and history show the current action, actor and final disposition in both languages', async () => {
  const { exports: { LocalAgentWorktreeToolView } } = await loadInteractiveUiModule('src/ui/LocalAgentToolViews.tsx');
  for (const dict of [en, zh]) {
    const t = makeT(dict);
    const card = (action: string, result: object) => renderToStaticMarkup(React.createElement(LocalAgentWorktreeToolView, {
      phase: 'result', t, block: { content: [{ type: 'text', text: JSON.stringify({ action, ...result }) }] },
    }));
    assert.ok(card('pending', { ok: true, items: [{}, {}] }).includes(t('rootPendingCount', { count: 2 })));
    const repair = card('repair', { ok: true, round: 2, handedBack: true });
    assert.ok(repair.includes(t('rootRepairSent', { round: 2 })));
    assert.ok(!repair.includes(t('repair_completed')));
    for (const [action, title, success] of [['covered', 'rootCoveredAction', 'wtSmartMergeOutcomeAiCovered'],
      ['retain', 'rootRetainAction', 'wtSmartMergeOutcomeSkipped']] as const) {
      const failed = card(action, { ok: false, error: 'decision_stale' });
      assert.ok(failed.includes(t(title)) && failed.includes(t('localAgentsPhaseFailed')) && !failed.includes(t(success)));
    }
    const review = { turn: 1, rootReview: true, status: 'processing', stage: 'checking', reason: 'waiting_for_root' };
    assert.equal(formatWorktreeAgentMergeSummary(makeWorktree({ agentMerge: review }), t)?.badge, t('waiting_for_root'));
    const history = (wt: LocalAgentWorktreeInfo) => buildSessionSmartMergeHistory({ sessionId: 'fixture', runs: [
      makeRun({ sessionId: 'fixture', turns: 1, worktree: wt })], canInspectRun: true, t })[0]!;
    const retained = makeWorktree({ agentMerge: { ...review, status: 'needs_attention', stage: 'complete',
      outcome: 'skipped', actor: 'root', reason: 'Missing acceptance criteria' } });
    assert.equal(history(retained).actorKind, 'agent');
    assert.equal(history(retained).actorLabel, t('rootRetained'));
    assert.equal(history(retained).reasonText, 'Missing acceptance criteria');
    assert.equal(formatWorktreeAgentMergeSummary(retained, t)?.detail, 'Missing acceptance criteria');
    const acknowledged = makeWorktree({ status: 'merged', acknowledgedWithoutProof: true, agentMerge: {
      turn: 1, status: 'needs_attention', outcome: 'blocked', stage: 'awaiting_decision', reason: 'coverage_uncertain' } });
    assert.equal(history(acknowledged).category, 'user_acknowledged');
    assert.equal(history(acknowledged).reasonText, t('wtAgentMergeAckHint'));
    assert.equal(formatWorktreeAgentMergeSummary(acknowledged, t)?.detail, t('wtAgentMergeAckHint'));
    assert.equal(history(acknowledged).progress?.at(-1)?.reason, 'coverage_uncertain');
  }
});
