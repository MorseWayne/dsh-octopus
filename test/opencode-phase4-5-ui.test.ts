import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { LocalAgentRunSnapshot, LocalAgentWorktreeInfo } from '../src/core/local-agent-runs.ts';
import { routingConfigToDraft } from '../src/ui/routing-editor.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { parseUnifiedDiff } from '../src/core/diff-annotations.ts';
import { en, zh, type Translate } from '../src/ui/settings-copy.ts';
import { groupWorkbenchRuns } from '../src/ui/workbench-grouping.ts';
import {
  clearSessionSmartMergeState,
  hasPendingWorktree,
  hasReviewOnlyWorktree,
  isOpenCodeEditWorktree,
  isRunPendingMerge,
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

const tZh = makeT(zh);
const tEn = makeT(en);

type OpenCodeEditMeta = { project: string; head: string; file: string; seal: string };

function makeWorktree(extra: Record<string, unknown> = {}): LocalAgentWorktreeInfo {
  return {
    path: '/repo/.worktrees/wt-1',
    branch: 'octopus/wt-1',
    baseBranch: 'main',
    baseCommit: '111111111111',
    repoRoot: '/repo',
    status: 'active',
    ...extra,
  } as LocalAgentWorktreeInfo;
}

function makeOpenCodeEditWorktree(
  extra: Record<string, unknown> = {},
  edit: OpenCodeEditMeta = { project: '/repo', head: 'abc123', file: 'src/app.ts', seal: 'seal-1' },
): LocalAgentWorktreeInfo {
  return makeWorktree({
    branch: 'opencode/edit-src-app',
    openCodeEdit: edit,
    ...extra,
  });
}

function makeRun(extra: Partial<LocalAgentRunSnapshot> = {}): LocalAgentRunSnapshot {
  return {
    runId: 'run-1',
    sessionId: 'sess-p4',
    background: false,
    category: 'deep',
    description: 'Review single-file edit',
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

interface RecordedControl {
  tag: string;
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

async function loadStatefulUiBundle(
  entrySource: string,
  globals: Record<string, unknown> = {},
): Promise<{
  exports: Record<string, any>;
  controls: RecordedControl[];
  clearControls: () => void;
  resetHooks: () => void;
  render: (Component: any, props: Record<string, unknown>) => { html: string; controls: RecordedControl[] };
}> {
  const result = await build({
    stdin: { contents: entrySource, resolveDir: rootDir, loader: 'tsx' },
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: 'es2022',
    external: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom'],
  });
  const code = result.outputFiles[0]!.text;
  const controls: RecordedControl[] = [];
  const realJsxRuntime = require('react/jsx-runtime');
  const hookStore = new Map<string, {
    states: unknown[];
    refs: Array<{ current: unknown }>;
    memos: Array<{ deps?: readonly unknown[]; value: unknown }>;
    effects: Array<{ deps?: readonly unknown[] }>;
  }>();
  let currentComponentKey = 'root';
  let stateCursor = 0;
  let refCursor = 0;
  let memoCursor = 0;
  let effectCursor = 0;
  let pendingEffects: Array<() => void> = [];
  const cleanups: Array<() => void> = [];

  const bucket = () => {
    let entry = hookStore.get(currentComponentKey);
    if (!entry) {
      entry = { states: [], refs: [], memos: [], effects: [] };
      hookStore.set(currentComponentKey, entry);
    }
    return entry;
  };

  const record = (type: unknown, props: Record<string, any> | null, children?: unknown) => {
    if (typeof type === 'function' && props?.options) controls.push({tag:'picker', text:'', props});
    if (type === 'section' && props?.onKeyDown) controls.push({tag:'section', text:'', props});
    if ((type === 'button' || type === 'input' || type === 'textarea' || type === 'form' || type === 'select') && props) {
      controls.push({
        tag: type,
        text: flattenText(children !== undefined ? children : props.children).trim(),
        props,
      });
    }
  };

  const wrapJsx = (fn: (...args: any[]) => any) => (type: any, props: any, key?: any) => {
    record(type, props);
    return fn(type, props, key);
  };

  const statefulReact = {
    ...React,
    createElement(type: any, props: Record<string, any> | null, ...children: unknown[]) {
      record(type, props, children.length === 1 ? children[0] : children);
      return (React.createElement as (...args: unknown[]) => unknown)(type, props, ...children);
    },
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const b = bucket();
      const idx = stateCursor++;
      if (!(idx in b.states)) {
        b.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setter = (next: T | ((prev: T) => T)) => {
        b.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(b.states[idx] as T) : next;
      };
      return [b.states[idx] as T, setter];
    },
    useReducer<S, A>(reduce: (state: S, action: A) => S, initial: undefined, init: () => S) {
      const [state, set] = statefulReact.useState(init);
      return [state, (action: A) => set(prev => reduce(prev, action))];
    },
    useRef<T>(initial: T) {
      const b = bucket();
      const idx = refCursor++;
      if (!(idx in b.refs)) b.refs[idx] = { current: initial };
      return b.refs[idx] as { current: T };
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
      const b = bucket();
      const idx = memoCursor++;
      const prev = b.memos[idx];
      if (!prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]))) {
        const value = factory();
        b.memos[idx] = { deps, value };
        return value;
      }
      return prev.value as T;
    },
    useCallback<T extends Function>(fn: T): T {
      return fn;
    },
    useEffect(fn: () => void | (() => void), deps?: readonly unknown[]) {
      const b = bucket();
      const idx = effectCursor++;
      const prev = b.effects[idx];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        b.effects[idx] = { ...(deps ? { deps } : {}) };
        pendingEffects.push(() => {
          const cleanup = fn();
          if (typeof cleanup === 'function') cleanups.push(cleanup);
        });
      }
    },
    useLayoutEffect() {},
    useId() {
      return `uid-${stateCursor}-${memoCursor}`;
    },
    useSyncExternalStore<T>(_sub: unknown, getSnapshot: () => T): T {
      return getSnapshot();
    },
  };

  const customRequire = (specifier: string) => {
    if (specifier === 'react') return statefulReact;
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
    queueMicrotask,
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

  const expandTree = (node: unknown, path = 'root', slot = 0): unknown => {
    if (Array.isArray(node)) return node.map((child, idx) => expandTree(child, path, idx));
    if (!React.isValidElement(node)) return node;
    const type = node.type as unknown;
    if (type === React.Fragment) {
      const children = (node.props as { children?: unknown } | undefined)?.children;
      const expanded = expandTree(children, `${path}>frag:${slot}`, 0);
      return React.createElement(React.Fragment, { key: node.key ?? slot },
        ...(Array.isArray(expanded) ? expanded : [expanded]) as React.ReactNode[]);
    }
    if (typeof type === 'function') {
      const prevKey = currentComponentKey;
      const prevState = stateCursor;
      const prevRef = refCursor;
      const prevMemo = memoCursor;
      const prevEffect = effectCursor;
      const compName = (type as { name?: string }).name || 'fn';
      currentComponentKey = `${path}>${compName}:${String(node.key ?? slot)}`;
      stateCursor = 0;
      refCursor = 0;
      memoCursor = 0;
      effectCursor = 0;
      const rendered = (type as (props: any) => unknown)(node.props);
      const expanded = expandTree(rendered, currentComponentKey, 0);
      currentComponentKey = prevKey;
      stateCursor = prevState;
      refCursor = prevRef;
      memoCursor = prevMemo;
      effectCursor = prevEffect;
      // Keep the component key when the synthetic renderer inlines a list item.
      return node.key !== null && React.isValidElement(expanded) ? React.cloneElement(expanded, {key:node.key}) : expanded;
    }
    const props = node.props as { children?: unknown } | undefined;
    if (props && 'children' in props && props.children !== undefined) {
      const nextChildren = expandTree(props.children, `${path}>${String(type)}:${slot}`, 0);
      return React.cloneElement(
        node as React.ReactElement<any>,
        undefined,
        ...(Array.isArray(nextChildren) ? nextChildren : [nextChildren]),
      );
    }
    return node;
  };

  const render = (Component: any, props: Record<string, unknown>) => {
    controls.length = 0;
    pendingEffects = [];
    const tree = expandTree(React.createElement(Component, props), typeof Component === 'function' ? (Component.name || 'root') : 'root', 0);
    for (const effect of pendingEffects) effect();
    const html = renderToStaticMarkup(tree as React.ReactElement);
    return { html, controls: [...controls] };
  };

  return {
    exports: mod.exports,
    controls,
    clearControls: () => { controls.length = 0; },
    resetHooks: () => {
      while (cleanups.length) {
        try { cleanups.pop()!(); } catch { /* ignore */ }
      }
      hookStore.clear();
    },
    render,
  };
}

test('isOpenCodeEditWorktree type guard and merge-list exclusion keep openCodeEdit out of smart/auto merge while preserving Codex/AGY', () => {
  const ocWt = makeOpenCodeEditWorktree();
  const codexWt = makeWorktree();
  assert.equal(isOpenCodeEditWorktree(ocWt), true);
  assert.equal(isOpenCodeEditWorktree(codexWt), false);
  assert.equal(isOpenCodeEditWorktree(undefined), false);
  assert.equal(isOpenCodeEditWorktree({ ...codexWt, openCodeEdit: { project: '/repo' } } as LocalAgentWorktreeInfo), false);

  const ocWithFakeAgentMerge = makeOpenCodeEditWorktree({
    acknowledgedWithoutProof: true,
    agentMerge: { status: 'needs_attention', stage: 'awaiting_decision', outcome: 'conflict', turn: 1 },
  });
  assert.equal(readWorktreeAgentMerge(ocWithFakeAgentMerge), undefined);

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

test('LocalAgentWorktreeDock and WorktreeActions isolate openCodeEdit from smart/generic merge, keep View Diff on success, and execute confirmed Discard only', async t => {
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
    export { clearSessionSmartMergeState } from './src/ui/worktree-agent-merge.ts';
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
        if (parsed.pathname.endsWith('/smart-merge')) {
          return Response.json({ ok: true, batchId: 'b-1', items: [] });
        }
        return Response.json({ ok: false, error: 'unexpected_post' }, { status: 400 });
      }
      return Response.json({ runs: [] });
    },
  });

  t.after(() => {
    h.exports.clearSessionSmartMergeState();
    clearSessionSmartMergeState();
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

  // 3. Mixed session (Codex mergeable + OpenCode openCodeEdit): smart merge only counts Codex (1), never includes openCodeEdit.
  const codexPending = makeRun({
    runId: 'cx-pend',
    sessionId: 'sess-mix',
    agent: 'codex',
    description: 'Codex feature change',
    worktree: makeWorktree({ branch: 'octopus/cx-pend' }),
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
  assert.match(mixedDock.html, /智能合入（1）/);
  assert.doesNotMatch(mixedDock.html, /智能合入（2）/);
  assert.match(mixedDock.html, /仅审阅，不写回原项目/);
  const smartBtn = mixedDock.controls.find(c => c.tag === 'button' && c.props['data-smart-merge-action'] === 'session')!;
  await smartBtn.props.onClick({});
  assert.equal(posts.some(p => p.url.endsWith('/smart-merge')), true);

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
    mergeStrategy: 'merge',
    onMergeStrategyChange() {},
    commitMessage: '',
    onCommitMessageChange() {},
    busyAction: null,
    feedback: { tone: 'error', text: 'conflict', conflict: true },
    onMerge: async () => {},
    onDiscard: async () => {},
    onResolveConflict: async () => {},
  });

  assert.match(ocDiffView.html, /仅审阅，不写回原项目/);
  assert.match(ocDiffView.html, />丢弃改动</);
  assert.doesNotMatch(ocDiffView.html, />合并到主分支</);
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
    mergeStrategy: 'merge',
    onMergeStrategyChange() {},
    commitMessage: '',
    onCommitMessageChange() {},
    busyAction: null,
    feedback: null,
    onMerge: async () => {},
    onDiscard: async () => { discarded = true; },
    onResolveConflict: async () => {},
  });
  assert.match(ocDiscardView.html, />确认丢弃</);
  const confirmBtn = ocDiscardView.controls.find(c => c.tag === 'button' && c.text === '确认丢弃')!;
  await confirmBtn.props.onClick();
  assert.equal(discarded, true);

  // Control: ordinary Codex worktree keeps Merge, Resolve Conflict, Send Notes, and enabled gutter buttons.
  h.resetHooks();
  const codexWt = makeWorktree();
  const cxDiffView = h.render(h.exports.WorktreeDiffReviewer, {
    runId: 'cx-sess-1',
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
    mergeStrategy: 'merge',
    onMergeStrategyChange() {},
    commitMessage: '',
    onCommitMessageChange() {},
    busyAction: null,
    feedback: { tone: 'error', text: 'conflict', conflict: true },
    onMerge: async () => {},
    onDiscard: async () => {},
    onResolveConflict: async () => {},
  });
  assert.doesNotMatch(cxDiffView.html, /仅审阅，不写回原项目/);
  assert.match(cxDiffView.html, />合并到主分支</);
  assert.match(cxDiffView.html, />丢弃改动</);
  assert.match(cxDiffView.html, />交给它自己解冲突</);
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
    worktree: makeWorktree({ branch: 'octopus/cx-sv' }),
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
          runId: 'oc-sv-done',
          worktree: ocWt,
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
  assert.doesNotMatch(svDone.html, />合并到主分支</);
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
  assert.doesNotMatch(wbDone.html, />合并到主分支</);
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
  assert.match(svCodex.html, />合并到主分支</);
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

test('the shared accounts disclosure respects the AGY leave guard and returns focus without editing routing', async t => {
  let focused = '';
  const h = await loadStatefulUiBundle(`
    export { LocalAgentsPanel } from './src/ui/LocalAgentsPanel.tsx';
    import { createDefaultLocalAgentsConfig } from './src/core/local-agents.ts';
    export const localAgents = createDefaultLocalAgentsConfig();
  `, { document:{getElementById:(id:string) => ({focus(){ focused=id; }})} });
  t.after(h.resetHooks);
  let leave: (() => void) | undefined;
  const render = () => h.render(h.exports.LocalAgentsPanel,{
    t:tEn,locale:'en',instance:'fixture',view:'agents',initialToolTab:'agy',disabled:false,
    savedAgents:h.exports.localAgents,draft:{localAgents:h.exports.localAgents,custom:[]},
    agyStatus:null,statusSnapshot:{agents:[],busy:false},
    onChange:()=>assert.fail('Account actions must not write the Octopus draft'),
    agyGuardRef:{current:{requestLeave(proceed:()=>void){ leave=proceed; }}},
    renderAgyConsole:()=>React.createElement('div',{'data-test-agy-console':true}),
  });
  const toggle = () => h.controls.find(c=>c.props['data-account-toggle']==='agy')!.props.onClick();
  assert.doesNotMatch(render().html,/data-test-agy-console/);
  toggle();
  assert.match(render().html,/data-test-agy-console/);
  toggle();
  assert.ok(leave);
  assert.match(render().html,/data-test-agy-console/);
  assert.equal(focused,'');
  leave();
  assert.doesNotMatch(render().html,/data-test-agy-console/);
  assert.equal(focused,'fixture-agy-accounts-toggle');
});

test('Workbench preview and new tasks use saved OpenCode policy unless explicitly overridden', async t => {
  const calls: Array<{path:string; body:Record<string,unknown>}> = [];
  const id='opencode/fixture-code-free';
  const h=await loadStatefulUiBundle(`
    export { TaskForm } from './src/ui/OctopusWorkbench.tsx';
    import { createDefaultRoutingConfig } from './src/core/routing-policy.ts';
    import { createDefaultLocalAgentsConfig } from './src/core/local-agents.ts';
    export const config = createDefaultRoutingConfig();
    config.localAgents = createDefaultLocalAgentsConfig();
    config.localAgents.agents.opencode = {enabled:true, nativeWrite:true, directWrite:true};
    export function changedConfig() {
      const changed = JSON.parse(JSON.stringify(config));
      changed.localAgents.agents.codex.autoParticipate = false;
      return changed;
    }
  `, {
    window:{location:new URL('https://fixture.invalid/')},
    FormData: class extends Map<string,string> {
      constructor() { super([['agent','opencode'],['model',id],['category','deep'],['prompt','fixture']]); }
    },
    fetch:async (url:string,init:RequestInit)=>{
      calls.push({path:new URL(url).pathname,body:JSON.parse(String(init.body))});
      return Response.json({ok:true,runId:'next',selection:{agent:'opencode',agentLabel:'OpenCode',model:id,
        writeBoundary:'worktree',approvalPolicy:'auto',explanation:{summary:'fixture',excluded:[]}}});
    },
  });
  t.after(h.resetHooks);
  const {config}=h.exports;
  config.localAgents.writePolicy='worktree';
  const agents=[{id:'opencode',label:'OpenCode',version:'2.5.1',enabled:true,available:true,
    models:[{id,label:'Code',imageInput:false,efforts:[],openCode:{anonymous:true,price:'free',nativeChat:true}}]}];
  const render=(simulator:boolean)=>h.render(h.exports.TaskForm,{
    t:tEn,config,agents,simulator,...(!simulator && {source:{sourceRunId:'prev'},sourceRun:{runId:'prev',sessionId:'owner'}}),
  });
  const choose=(label:string,value:string)=>{
    const picker=h.controls.find(c=>c.tag==='picker' && c.props['aria-label']===label)!;
    assert.ok(picker.props.options.some((o:{value:string;disabled?:boolean})=>o.value===value && !o.disabled));
    picker.props.onChange(value);
  };
  const submit=async()=>h.controls.find(c=>c.tag==='form')!.props.onSubmit({preventDefault(){},currentTarget:{reset(){}}});
  render(true);
  choose(en.localAgentsFactModel,JSON.stringify({channel:'local',agent:'opencode',model:id}));
  assert.ok(render(true).html.includes(en.ocTreeTurn));
  await submit();
  assert.match(calls[0]!.path,/routing\/preview$/);
  assert.equal(calls[0]!.body.writeMode,undefined);
  assert.equal(calls[0]!.body.requiresStrictReadOnly,undefined);
  assert.ok(render(true).html.includes('<p>fixture</p>'));
  const next = h.render(h.exports.TaskForm,{t:tEn,config:h.exports.changedConfig(),agents,simulator:true});
  assert.ok(!next.html.includes('<p>fixture</p>'), 'a previous policy cannot supply the current preview');
  choose(en.localAgentsFactMode,'read-only');
  assert.ok(render(true).html.includes(en.ocReadOnlyTurn));
  await submit();
  assert.equal(calls[1]!.body.writeMode,'read-only');
  h.resetHooks();
  config.localAgents.writePolicy='workspace-write';
  render(false);
  choose(en.octopusExecutor,'opencode');
  render(false);
  choose(en.localAgentsFactModel,JSON.stringify({channel:'local',agent:'opencode',model:id}));
  assert.ok(render(false).html.includes(en.ocDirectTurn));
  await submit();
  assert.match(calls[2]!.path,/start$/);
  assert.equal(calls[2]!.body.sessionId,'owner');
  assert.equal(calls[2]!.body.sourceRunId,undefined);
  assert.equal(calls[2]!.body.writeMode,undefined);
  assert.equal(calls[2]!.body.accountId,undefined);
});

const bindingForm = `
  export { TaskForm } from './src/ui/OctopusWorkbench.tsx';
  import { createDefaultRoutingConfig } from './src/core/routing-policy.ts';
  import { createDefaultLocalAgentsConfig } from './src/core/local-agents.ts';
  export function config(rule) {
    const localAgents = createDefaultLocalAgentsConfig();
    localAgents.agents.opencode = { enabled:true };
    return { ...createDefaultRoutingConfig(), localAgents, scenarioRoutes:{engineering:JSON.parse(JSON.stringify(rule))} };
  }
`;

test('Workbench keeps a revoked same-model scenario pin distinct from keyless and respects explicit alternatives', async t => {
  const h = await loadStatefulUiBundle(bindingForm);
  t.after(h.resetHooks);
  const agent = 'opencode', model = 'opencode/free', other = 'opencode/other';
  const stale = 'oc-' + '1'.repeat(32), valid = 'oc-' + '2'.repeat(32);
  const endpoint = { channel: 'local', agent, model };
  const pinned = { ...endpoint, accountId: stale };
  const alternate = { ...endpoint, accountId: valid };
  const agents = [{ id:agent, label:'OpenCode', enabled:true, available:true, version:'2.5.1',
    models:[model, other].map(id => ({ id, label:id, efforts:[], openCode:{ anonymous:true, price:'free' } })),
    accounts:[{accountId:valid, label:'Backup', explicitOnly:true, modelsComplete:true, models:[model]}] },
    ...['codex','agy'].map(id => ({id, label:id, enabled:true, available:true, models:[],
      accounts:[{accountId:id, label:'Local', signedIn:true}]}))];
  const render = (rule: object, translate = tEn, simulator = true) => h.render(h.exports.TaskForm, {
    agents, t:translate, simulator, config:h.exports.config(rule),
  }).html;
  const picker = (label: string) => h.controls.find(c => c.tag === 'picker' && c.props['aria-label'] === label)!.props;
  const disabled = () => h.controls.find(c => c.props.className === 'oct-primary')!.props.disabled;
  const only = { primary:pinned };
  const config = h.exports.config(only);
  assert.doesNotMatch(h.render(h.exports.TaskForm, { t:tEn, config, simulator:true, agents:[], accountsReady:false }).html,
    /Clear or repair|Default without a key/);
  assert.match(render(only, tZh, false), /场景路由.*解除或修复/);
  assert.ok(disabled());
  render(only);
  picker(en.localAgentsFactModel).onChange(JSON.stringify(endpoint));
  const blocked = render(only);
  assert.match(blocked, /Clear or repair it in Scenario routing/);
  assert.ok(!blocked.includes(stale) && !blocked.includes(en.routeKeylessDefault));
  assert.equal(picker(en.routeLegacyBinding).options[0].label, en.routeStaleBinding);
  assert.ok(disabled());
  await h.controls.find(c => c.tag === 'form')!.props.onSubmit({ preventDefault(){} });
  const noBindings = [{...agents[0], accounts:[]}];
  const removed = h.render(h.exports.TaskForm, { t:tEn, config, simulator:true, agents:noBindings }).html;
  assert.match(removed, /Clear or repair it in Scenario routing/);
  assert.ok(!removed.includes(en.routeKeylessDefault) && disabled());
  const clean = h.render(h.exports.TaskForm, { t:tEn, config:h.exports.config({primary:endpoint}), simulator:true, agents:noBindings });
  assert.ok(!disabled() && !clean.controls.some(c => c.props['aria-label'] === en.routeLegacyBinding));
  for (const rule of [{primary:pinned, fallback:alternate}, {primary:alternate, fallback:pinned}]) {
    assert.match(render(rule), /Use scenario bindings.*Backup/);
    assert.ok(!disabled());
  }
  assert.ok(render({primary:pinned, fallback:endpoint}).includes(en.routeKeylessDefault));
  assert.ok(!disabled());
  assert.ok(render({primary:endpoint}).includes(en.routeKeylessDefault));
  render(only);
  picker(en.routeLegacyBinding).onChange(JSON.stringify([agent,valid]));
  assert.doesNotMatch(render(only), /Clear or repair/);
  assert.ok(!disabled());
  picker(en.routeLegacyBinding).onChange('');
  render(only);
  assert.ok(disabled());
  picker(en.localAgentsFactModel).onChange(JSON.stringify({...endpoint, model:other}));
  assert.doesNotMatch(render(only), /Clear or repair/);
  assert.ok(!disabled());
  for (const id of ['codex','agy']) {
    picker(en.octopusExecutor).onChange(id);
    assert.doesNotMatch(render(only), /Clear or repair/);
    assert.equal(picker(en.octopusAccount).options[0].label, en.octopusAuto);
    assert.ok(!disabled());
  }
});

test('Zen deadlines refresh memoized choices and invalidate only the expired binding’s preview, including late replies', async t => {
  let now = 100_000;
  const timers = new Map<() => void, number>();
  const advance = (ms: number) => {
    assert.deepEqual([...timers.values()], [ms]);
    const fire = [...timers.keys()][0]!;
    timers.delete(fire);
    now += ms;
    fire();
  };
  const agent = 'opencode', model = 'opencode/paid', earlier = 'opencode/earlier';
  const accountId = 'oc-' + '1'.repeat(32), backup = 'oc-' + '2'.repeat(32);
  const primary = { channel:'local', agent, model, accountId };
  const agents = [{ id:agent, label:'OpenCode', enabled:true, available:true, version:'2.5.1',
    models:[model, earlier].map(id => ({id, label:id, efforts:[], openCode:{anonymous:false,price:'paid',origin:'zen'}})),
    accounts:[
      {accountId, label:'First', explicitOnly:true, modelsComplete:true, models:[model,earlier],
        zenPaidUntil:{[model]:now+300, [earlier]:now+100}},
      {accountId:backup, label:'Backup', explicitOnly:true, modelsComplete:true, models:[model],
        zenPaidUntil:{[model]:now+600}},
    ] }];
  const late = Promise.withResolvers<Response>();
  const response = () => Response.json({ok:true, selection:{agent,agentLabel:'OpenCode',model,accountId,
    writeBoundary:'read-only',approvalPolicy:'auto',explanation:{summary:'paid preview',excluded:[]}}});
  const fetch = t.mock.fn(async () => response());
  const h = await loadStatefulUiBundle(bindingForm, {
    window:{location:new URL('https://fixture.invalid/')}, fetch,
    Date:class extends Date { static now(){ return now; } },
    setTimeout(fn:()=>void, ms:number) { timers.set(fn, ms); return fn; },
    clearTimeout(fn:()=>void) { timers.delete(fn); },
    setInterval:assert.fail,
    FormData:class extends Map<string,string> {
      constructor(){ super([['agent',agent],['model',model],['category','deep']]); }
    },
  });
  t.after(h.resetHooks);
  const config = h.exports.config({primary});
  const render = () => h.render(h.exports.TaskForm, { t:tEn, config, agents, simulator:true }).html;
  const models = () => h.controls.find(c => c.tag === 'picker' && c.props['aria-label'] === en.localAgentsFactModel)!.props;
  const offered = (id:string) => models().options.some((o:{value:string}) => o.value && JSON.parse(o.value).model === id);
  const submit = () => h.controls.find(c => c.tag === 'form')!.props.onSubmit({preventDefault(){}, currentTarget:{}});
  render();
  models().onChange(JSON.stringify({channel:'local',agent,model}));
  render();
  assert.ok(offered(earlier) && offered(model));
  await submit();
  assert.match(render(), /paid preview/);
  advance(100);
  assert.match(render(), /paid preview/);
  assert.ok(!offered(earlier) && offered(model));
  advance(200);
  assert.doesNotMatch(render(), /paid preview/);
  assert.ok(offered(model), 'the backup still has a live grant');
  assert.equal(h.controls.find(c => c.props.className === 'oct-primary')!.props.disabled, true);
  advance(300);
  assert.doesNotMatch(render(), /paid preview/);
  assert.ok(!offered(model));
  assert.equal(timers.size, 0);
  assert.equal(fetch.mock.callCount(), 1);
  h.resetHooks();
  now = 100_000;
  fetch.mock.mockImplementation(() => late.promise);
  render();
  const pending = submit();
  advance(100);
  render();
  advance(200);
  late.resolve(response());
  await pending;
  assert.doesNotMatch(render(), /paid preview/);
  h.resetHooks();
  assert.equal(timers.size, 0);
  assert.equal(fetch.mock.callCount(), 2);
});

test('native OpenCode worktrees open a scoped review before any Smart merge POST across the dock, session and diff views', async t => {
  const sessionId = 'native-owner';
  const native = makeRun({runId:'native', sessionId, agent:'opencode', description:'Native changes',
    worktree:makeWorktree({openCodeNative:true}), canResume:true, threadId:'test-thread'});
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
    export { clearSessionSmartMergeState, updateDockDisclosure } from './src/ui/worktree-agent-merge.ts';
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
  t.after(()=>{unsubscribe();h.resetHooks();h.exports.clearSessionSmartMergeState();});
  await t.waitFor(()=>assert.equal(list.getSnapshot().loading,false));
  const safe = (html:string) => {
    assert.match(html,/进入智能合入/);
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
    assert.match(view.html,/class="dtr-sv-composer"/);
  }
  h.resetHooks();
  const diff=h.render(h.exports.WorktreeDiffReviewer,{
    ...sessionProps,sessionId,worktree:native.worktree,live:false,canResume:true,diffMode:'split',focusFile:null,
    diffData:{files:[],diff:'',hasChanges:true,truncated:false},parsedFiles:[],loadingDiff:false,
    viewedFiles:new Set<string>(),annotations:[{id:'n',file:'a',line:1,side:'new',code:'line',note:'inspect'}],
    confirmAction:'merge',feedback:{tone:'error',text:'conflict',conflict:true},busyAction:null,
    onMerge:assert.fail,onResolveConflict:assert.fail,onConfirmActionChange:assert.fail,
  });
  safe(diff.html);
  assert.match(diff.html,/打包发送 1 条批注/);
  h.resetHooks();
  h.exports.updateDockDisclosure(sessionId,{type:'toggle'});
  const dock=h.render(h.exports.LocalAgentWorktreeDock,{sessionId,t:tZh});
  assert.ok(dock.controls.some(c=>c.props['data-smart-merge-open']==='native'));
  assert.equal(dock.controls.filter(c=>c.text===zh.wtMerge).length,1,'only the Codex row has a generic merge');
  h.resetHooks();
  const ownerless=h.render(h.exports.WorktreeActions,{run:{...native,sessionId:undefined},t:tEn});
  assert.ok(ownerless.html.includes(en.wtSmartMergeNextOwner));
  assert.ok(!ownerless.controls.some(c=>c.props['data-smart-merge-open'] || c.props['data-smart-merge-action']));
  const stale=()=>h.render(h.exports.WorktreeActions,{run:{...native,runId:'gone'},t:tEn});
  stale().controls.find(c=>c.props['data-smart-merge-open'])!.props.onClick();
  assert.ok(stale().html.includes(en.wtNativeSmartMissing));
  assert.ok(!stale().controls.some(c=>c.props['data-smart-merge-action']));
  h.resetHooks();
  const render=()=>h.render(h.exports.WorktreeActions,{run:native,t:tZh,mergeLabel:'wtQuickMerge'});
  const quick=render();
  safe(quick.html);
  quick.controls.find(c=>c.props['data-smart-merge-open']==='native')!.props.onClick();
  const scope=render();
  assert.match(scope.html,/全部 2 个待合入工作树/);
  assert.match(scope.html,/Second pending task/);
  assert.doesNotMatch(scope.html,/Wrong session|Single-file proposal/);
  assert.equal(posts.length,0,'opening only inspects the session scope');
  assert.ok(!reads.some(path=>/preflight|conflict/.test(path)));
  const start=scope.controls.find(c=>c.props['data-smart-merge-action']==='session')!;
  assert.equal(start.props.disabled,false);
  start.props.onClick();
  start.props.onClick();
  await t.waitFor(()=>assert.equal(posts.length,1));
  assert.deepEqual(posts,[{path:'/api/octopus/runs/smart-merge',body:{sessionId}}]);
  assert.ok(!posts.some(p=>/decision|prepare|preflight/.test(p.path)));
});

test('only pre-existing OpenCode bindings retain revocation and account-scoped Zen consent controls', async t => {
  const {accountService}=await import('./ui-flow-settings.browser.ts');
  const mock=accountService(false,true);
  const location=new URL('https://settings.test/');
  const h=await loadStatefulUiBundle(`
    export { ManagedAccounts } from './src/ui/ManagedAccounts.tsx';
  `, {
    AbortSignal, location, window:{location}, document:{baseURI:location.href},
    fetch:async (url:URL,init:RequestInit)=>mock.handle(url.href,init),
  });
  t.after(h.resetHooks);
  const inventory=async()=> (await mock.handle('https://settings.test/api/octopus/status')!.json()).agents[2];
  const props={agent:'opencode',zh:false,disabled:false,savedEnabled:true,live:true,status:await inventory(),
    expiresAt:Date.now()+60_000,bindings:()=>[],refresh:()=>{}};
  const render=()=>h.render(h.exports.ManagedAccounts,props);
  const button=(label:string,index=0)=>render().controls.filter(c=>c.tag==='button' && (c.props['aria-label']??c.text)===label)[index]!.props;
  const input=(type:string)=>render().controls.find(c=>c.tag==='input' && c.props.type===type)!.props;
  const click=(label:string,index=0)=>{
    const b=button(label,index);
    assert.ok(!b.disabled,label);
    b.onClick({currentTarget:{}});
  };
  const ready=async (text:string)=>t.waitFor(()=>assert.ok(render().html.includes(text),text));
  await ready('Manage legacy bindings');
  assert.doesNotMatch(render().html, /Add account|Bind local provider|type="password"/);
  assert.deepEqual(mock.state.actions,['opencode/hasBindings']);
  assert.doesNotMatch(render().html,/Research|studio/);
  click('Manage legacy bindings');
  await ready('Revoke binding');
  assert.doesNotMatch(render().html, /Add account|Bind local provider|type="password"/);
  assert.ok(props.status.models.some((m:{id:string})=>m.id==='studio/org/model:variant'));
  click('Revoke binding');
  click('Confirm removal');
  await ready('Removed. Review pinned scenarios.');
  props.status=await inventory();
  assert.ok(!props.status.models.some((m:{id:string})=>m.id==='studio/org/model:variant'));
  click('Paid models',1);
  assert.equal(button('Authorize for 24 hours').disabled,true);
  const paid='opencode/review-pro';
  const picker = render().controls.find(c=>c.tag==='picker' && c.props['aria-label']==='Choose a paid model')!;
  assert.equal(picker.props.value, '');
  assert.ok(picker.props.options.some((o:{value:string})=>o.value===paid));
  picker.props.onChange(paid);
  assert.equal(button('Authorize for 24 hours').disabled,true);
  input('checkbox').onChange({currentTarget:{checked:true}});
  click('Authorize for 24 hours');
  await ready('Authorized for 24 hours.');
  props.status=await inventory();
  const holders=()=>props.status.accounts.filter((a:{models:string[]})=>a.models.includes(paid)).map((a:{label:string})=>a.label);
  assert.deepEqual(holders(),['Research']);
  click('Paid models (1)');
  click('Revoke '+paid);
  await ready('Authorization revoked.');
  props.status=await inventory();
  assert.deepEqual(holders(),[]);
  assert.deepEqual(mock.state.actions,['hasBindings','list','remove','grantPaid','revokePaid'].map(a=>'opencode/'+a));
  assert.equal(mock.state.invalid,false);
});

test('provider view loads on mount, handles stale responses, empty results and retry, with no dispatch controls', async t => {
  const location = new URL('https://settings.test/');
  const calls: RequestInit[] = [];
  const pending = Promise.withResolvers<Response>();
  const aborted = Promise.withResolvers<Response>();
  const answer = () => Response.json({ partial:false, textEnabled:true, sources:[
    {integration:'google', providers:['google'], oauth:1, keys:2, env:1, settings:'private', models:[
      {ref:'google/alpha',enabled:true,text:true,image:true,tools:true,reasoning:true,token:'private'}]},
    {integration:'google-ai-plan',providers:['google-ai-plan'],oauth:0,keys:0,env:0,models:[
      {ref:'google-ai-plan/alpha',enabled:false,text:true,image:false,tools:false,reasoning:false}]},
  ]});
  const globals = { AbortSignal, location, document:{baseURI:location.href},
    fetch:async (url:URL, init:RequestInit) => {
      assert.equal(url.href, 'https://settings.test/api/octopus/opencode/providers');
      assert.deepEqual(JSON.parse(String(init.body)),{action:'readProviders'});
      assert.deepEqual([init.method,init.mode,init.credentials,init.cache,init.redirect],
        ['POST','same-origin','same-origin','no-store','error']);
      calls.push(init);
      if (calls.length === 1) return pending.promise;
      if (calls.length === 2) return Response.json({partial:false,sources:[]});
      if (calls.length === 4) return aborted.promise;
      return answer();
    } };
  const h = await loadStatefulUiBundle(`
    export { OpenCodeProviders, ControlledModels } from './src/ui/OpenCodeProviders.tsx';
    export { ManagedAccounts } from './src/ui/ManagedAccounts.tsx';
  `, globals);
  t.after(h.resetHooks);
  const render = (zh=false) => h.render(h.exports.OpenCodeProviders, {zh,disabled:false});
  const click = (label:string) => {
    const b=render().controls.find(c=>c.text===label)!;
    assert.ok(b && !b.props.disabled,label);
    return b.props.onClick();
  };
  assert.match(render(true).html, /刷新供应商/);
  assert.equal(calls.length, 1);
  assert.equal(render().controls[0]!.props.disabled,true);
  pending.resolve(Response.json({error:'private'}, {status:409}));
  await t.waitFor(() => assert.match(render().html,/unverified/));
  assert.match(render().html,/unverified/);
  assert.doesNotMatch(render().html,/private/);
  await click('Refresh providers');
  assert.match(render().html,/Catalog not ready/);
  await click('Refresh providers');
  const result=render();
  assert.deepEqual(result.controls.map(c=>c.tag),['button', 'input']);
  assert.equal(result.controls[1]?.props.type, 'search');
  assert.equal(result.controls.some(c=>c.props.type==='checkbox'),false,'Mixed environment credentials cannot be authorized');
  assert.match(result.html,/Connected.*OAuth × 1.*API Key × 2.*Environment × 1/);
  assert.match(result.html,/No one-time text.*Mixed connections.*then refresh/);
  assert.match(result.html,/google\/alpha.*Image input.*Tools.*Discovered.*google-ai-plan\/alpha.*Disabled/);
  assert.doesNotMatch(result.html,/private|Save|Add account|type="password"/);
  assert.match(render(true).html,/已连接.*已发现/);
  const search = (value:string) => {
    render().controls.find(c => c.props.type === 'search')!.props.onChange({currentTarget:{value}});
    return render().html;
  };
  assert.match(search(' PLAN '), /google-ai-plan\/alpha/);
  assert.doesNotMatch(render().html, /google\/alpha/);
  assert.match(search('GOOGLE/ALP'), /google\/alpha/);
  assert.doesNotMatch(render().html, /google-ai-plan/);
  assert.match(search('missing'), /No matching providers or models/);
  assert.match(render(true).html, /未找到匹配的供应商或模型/);
  assert.match(search('alpha'), /Matching models · 2/);
  assert.equal(calls.length,3);
  const late = click('Refresh providers');
  assert.doesNotMatch(render().html,/google/);
  h.resetHooks();
  assert.equal(calls[3]!.signal?.aborted,true);
  aborted.resolve(answer());
  await late;
  assert.equal(calls.length,4);
  for (const base of ['https://other.test/', 'https://user:pass@settings.test/', 'file:///settings/']) {
    globals.document.baseURI=base;
    assert.match(render().html,/DSH owner.*same origin/);
    assert.match(render(true).html,/所有者.*同源/);
    assert.equal(render().controls.length,0);
  }
  assert.equal(calls.length,4);
});

test('native directory errors explain the protection requirement, hide private details and clear on retry', async t => {
  const location = new URL('http://192.168.1.50:3080/');
  let attempts = 0;
  const h = await loadStatefulUiBundle(`export { OpenCodeProviders } from './src/ui/OpenCodeProviders.tsx';`, {
    AbortSignal, location, document: { baseURI: location.href },
    fetch: async () => ++attempts === 1
      ? Response.json({ error: 'opencode_state_directory', message: 'EACCES /private/secret' }, {status:409})
      : Response.json({ partial: false, sources: [] }),
  });
  t.after(h.resetHooks);
  const render = (zh: boolean) => h.render(h.exports.OpenCodeProviders, { zh, disabled: false });
  await t.waitFor(() => assert.match(render(true).html, /无法验证/));
  const error = render(true);
  assert.match(error.html, /role="alert"[^>]*>无法验证 OpenCode 状态目录.*700/);
  assert.match(render(false).html, /Cannot verify the OpenCode state directory/);
  assert.doesNotMatch(error.html, /EACCES|private|opencode_state_directory|服务不可用或未通过校验/);
  assert.equal(attempts, 1);
  await error.controls.find(c => c.text === '刷新供应商')!.props.onClick();
  assert.match(render(true).html, /目录暂未就绪/);
  assert.doesNotMatch(render(true).html, /无法验证 OpenCode 状态目录/);
  assert.equal(attempts, 2);
});

test('provider view distinguishes a failed DSH binding check from a failed OpenCode connection', async t => {
  const location = new URL('https://settings.test/');
  let unavailable = true;
  const h = await loadStatefulUiBundle(`export { OpenCodeProviders } from './src/ui/OpenCodeProviders.tsx';`, {
    AbortSignal, location, document: { baseURI: location.href },
    fetch: async (url: URL) => {
      if (url.pathname.endsWith('/providers')) return Response.json({ partial: false, sources: [] });
      assert.match(url.pathname, /native-login$/);
      return unavailable
        ? Response.json({ error: 'opencode_binding_index', message: 'private details' }, { status: 409 })
        : Response.json({ enabled: true, providers: [], models: [] });
    },
  });
  t.after(h.resetHooks);
  const render = (zh: boolean) => h.render(h.exports.OpenCodeProviders, { zh, disabled: false, savedEnabled: true });
  await t.waitFor(() => assert.match(render(true).html, /DSH 凭据服务/));
  assert.doesNotMatch(render(true).html, /private|opencode_binding_index|检查 OpenCode 的连接/);
  assert.match(render(false).html, /DSH credentials service/);
  unavailable = false;
  await render(true).controls.find(c => c.text === '刷新供应商')!.props.onClick();
  await t.waitFor(() => assert.doesNotMatch(render(true).html, /role="alert"|正在读取/));
});

test('a failed legacy binding check can recover without reading the native service or account details', async t => {
  const location = new URL('https://settings.test/');
  const calls: string[] = [];
  const h = await loadStatefulUiBundle(`export { ManagedAccounts } from './src/ui/ManagedAccounts.tsx';`, {
    AbortSignal, location, document:{baseURI:location.href}, fetch:async (url:URL,init:RequestInit) => {
      calls.push(url.pathname+' '+String(init.body));
      if (calls.length === 1) return Response.json({error:'private'}, {status:409});
      if (calls.length === 2) return Response.json({});
      return Response.json({hasBindings:true});
    },
  });
  t.after(h.resetHooks);
  const render = (status?:unknown) => h.render(h.exports.ManagedAccounts, {
    agent:'opencode',zh:false,disabled:false,status,bindings:()=>[],refresh:assert.fail,
  });
  render();
  await t.waitFor(() => assert.match(render().html,/Retry binding check/));
  assert.doesNotMatch(render().html,/private|Manage legacy bindings/);
  assert.match(render({accounts:[{explicitOnly:true}]}).html,/Manage legacy bindings/);
  await render().controls[0]!.props.onClick();
  assert.match(render().html,/Retry binding check/);
  await render().controls[0]!.props.onClick();
  assert.match(render().html,/Manage legacy bindings/);
  assert.deepEqual(calls,Array(3).fill('/api/octopus/accounts/opencode {"action":"hasBindings"}'));
});

test('no legacy management for an empty index, including when a public model has the same name', async t => {
  const location = new URL('https://settings.test/');
  const calls:string[] = [];
  const h=await loadStatefulUiBundle(`
    export { ManagedAccounts } from './src/ui/ManagedAccounts.tsx';
    export { ControlledModels } from './src/ui/OpenCodeProviders.tsx';
  `, { AbortSignal, location, document:{baseURI:location.href}, fetch:async (url:URL,init:RequestInit)=>{
    calls.push(url.pathname+' '+String(init.body));
    return Response.json({hasBindings:false});
  }});
  t.after(h.resetHooks);
  const entry = (id:string,anonymous=true) => ({id,label:id,efforts:[],openCode:{price:'free',anonymous}});
  const status={id:'opencode',enabled:true,available:true,version:'2.5.1',command:'inert',
    models:[entry('opencode/alpha'),entry('opencode/named',false)]};
  const props = { agent:'opencode',zh:false,t:tEn,disabled:false,savedEnabled:true,live:true,status,
    bindings:()=>[],refresh:assert.fail,initialAdd:true };
  const render=()=>h.render(h.exports.ManagedAccounts,props);
  render();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(render().html,'');
  const openRouting = t.mock.fn();
  const controlled=h.render(h.exports.ControlledModels,{...props,onOpenRouting:openRouting});
  assert.match(controlled.html,/opencode\/alpha/);
  assert.doesNotMatch(controlled.html,/named|google|[Aa]ccount|[Bb]inding/);
  assert.equal(controlled.controls.length, 1);
  assert.equal(controlled.controls[0]!.text, 'Go to Scenario routing');
  controlled.controls[0]!.props.onClick();
  assert.equal(openRouting.mock.callCount(), 1);
  assert.match(h.render(h.exports.ControlledModels,{...props,status:undefined}).html,/No Octopus dispatch channel/);
  assert.deepEqual(calls,['/api/octopus/accounts/opencode {"action":"hasBindings"}']);
});

test('a keyless Host without credential storage has no legacy management prompt', async t => {
  const location = new URL('https://settings.test/');
  const h = await loadStatefulUiBundle(`export { ManagedAccounts } from './src/ui/ManagedAccounts.tsx';`, {
    AbortSignal, location, document:{baseURI:location.href}, fetch: async () => Response.json({}, { status:404 }),
  });
  t.after(h.resetHooks);
  const render = () => h.render(h.exports.ManagedAccounts, { agent:'opencode', zh:true, disabled:false,
    status:{manifest:{multiAccount:false}}, bindings:()=>[], refresh:assert.fail });
  render();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(render().html, '');
});

function escapeTextTask(controls: RecordedControl[], isComposing = false) {
  const section = controls.find(c => c.tag === 'section' && c.props.className.includes('dtr-native-text'))!;
  let prevented = false, stopped = false;
  section.props.onKeyDown({ key:'Escape', nativeEvent:{isComposing},
    preventDefault(){ prevented = true; }, stopPropagation(){ stopped = true; } });
  assert.equal(prevented, !isComposing);
  assert.equal(stopped, !isComposing);
}

test('manual native text reviews exact input, requires both consents, clears on close and never replays after stop', async t => {
  const location = new URL('http://192.168.31.130:3080/');
  const model = 'groq/openai/gpt-oss-120b', prompt = '  One request.\n原文  ';
  const offer = 'a'.repeat(48), ticket = 'b'.repeat(48);
  const calls: Array<{action:string; [key:string]:unknown}> = [];
  const copy = t.mock.fn(async (_text:string) => {});
  const answer = '<script>offline</script>';
  let pending: ReturnType<typeof Promise.withResolvers<Response>> | undefined;
  let active: AbortSignal | undefined;
  const h = await loadStatefulUiBundle("export { OpenCodeProviders } from './src/ui/OpenCodeProviders.tsx';", {
    AbortSignal, location, document:{baseURI:location.href}, navigator:{clipboard:{writeText:copy}},
    fetch:async (url:URL, init:RequestInit) => {
      assert.equal(url.href, location.href + 'api/octopus/opencode/providers');
      assert.deepEqual([init.method,init.credentials,init.mode,init.cache,init.redirect],
        ['POST','same-origin','same-origin','no-store','error']);
      const body = JSON.parse(String(init.body));
      calls.push(body);
      if (body.action === 'readProviders') return Response.json({ partial:false, textEnabled:true, sources:[
        {integration:'groq',providers:['groq'],keys:1,env:0,oauth:0,models:[
          {ref:model,textOffer:offer,enabled:true,text:true,image:false,tools:false,reasoning:false}]},
        {integration:'google-ai-plan',providers:['google-ai-plan'],keys:0,env:0,oauth:1,models:[
          {ref:'google-ai-plan/gemini-4-neon',textOffer:offer,enabled:true,text:true,image:false,tools:false,reasoning:false}]},
      ] });
      if (body.action === 'prepareText') {
        assert.deepEqual(body,{action:'prepareText',review:true,model,prompt,offer});
        return Response.json({model,ticket,expiresAt:Date.now()+60_000});
      }
      assert.deepEqual(body,{action:'sendText',model,prompt,ticket,confirmSend:true,allowRetries:true,acceptMultipleCharges:true});
      active = init.signal!;
      return pending ? pending.promise : Response.json({text:answer});
    },
  });
  t.after(h.resetHooks);
  const render = (zh=false) => h.render(h.exports.OpenCodeProviders,{zh,disabled:false});
  const button = (name:string) => render().controls.find(c => c.tag==='button' && (c.props['aria-label'] ?? c.text)===name)!.props;
  const textarea = () => render().controls.find(c => c.tag==='textarea')!.props;
  const checkboxes = () => render().controls.filter(c => c.props.type==='checkbox');
  const consent = (i:number) => checkboxes()[i]!.props.onChange({currentTarget:{checked:true}});
  const prepare = async () => {
    await t.waitFor(() => assert.ok(render().controls.some(c => c.props.type === 'search')));
    assert.equal(render().controls.filter(c => c.text==='One-time text').length, 1);
    button('One-time text · '+model).onClick();
    textarea().onChange({currentTarget:{value:'apiKey: private-key'}});
    assert.equal(button('Review text').disabled,true);
    textarea().onChange({currentTarget:{value:prompt}});
    await button('Review text').onClick();
    assert.equal(textarea().value,prompt);
    assert.equal(textarea().readOnly,true);
    assert.match(render(true).html,/Groq.*OpenCode 选择当前 API Key.*自动重试.*3 次.*多次费用/s);
    assert.ok(render().html.includes(model));
    assert.equal(checkboxes().length,2);
    assert.ok(checkboxes().every(c=>!c.props.checked));
    assert.doesNotMatch(render().html, /aaaaaaaaaaaaa|bbbbbbbbbbbb/);
  };
  const send = () => button('Confirm and send this task');
  await prepare();
  await send().onClick();
  consent(0);
  await send().onClick();
  assert.deepEqual(calls.map(c=>c.action),['readProviders','prepareText']);
  consent(1);
  button('Edit text').onClick();
  await button('Review text').onClick();
  assert.ok(checkboxes().every(c=>!c.props.checked));
  consent(1);
  assert.ok(send().disabled);
  consent(0);
  const start = send().onClick;
  await Promise.all([start(), start()]);
  assert.equal(calls.filter(c=>c.action==='sendText').length,1);
  assert.equal(textarea().value,answer);
  assert.doesNotMatch(render().html, /<script>|原文/);
  await button('Copy result').onClick();
  assert.equal(copy.mock.calls[0]!.arguments[0],answer);
  button('Close and clear').onClick();
  assert.doesNotMatch(render().html,/offline|原文|gpt-oss/);

  for (const reason of ['stop','escape','unmount','error','ambiguous','refused']) {
    h.resetHooks();
    pending = Promise.withResolvers<Response>();
    await prepare();
    consent(0); consent(1);
    const started = send().onClick();
    assert.ok(active && !active.aborted);
    if (reason === 'escape') {
      escapeTextTask(render().controls, true);
      assert.ok(!active.aborted);
      escapeTextTask(render().controls);
      assert.match(render(true).html, /结果未知.*计费/);
    }
    if (reason === 'stop') button('Stop').onClick();
    if (reason === 'unmount') h.resetHooks();
    if (reason === 'stop' || reason === 'unmount' || reason === 'escape') assert.ok(active.aborted);
    pending.resolve(reason === 'ambiguous' ? Response.json({error:'private upstream'}, {status:409})
      : reason === 'refused' ? Response.json({error:'text_unavailable'}, {status:409})
      : reason === 'error'
      ? Response.json({error:'private upstream'}, {status:502})
      : Response.json({text:'late answer'}));
    await started;
    assert.doesNotMatch(render().html,/late answer|private upstream|原文|Confirm and send/);
    assert.deepEqual(render().controls.filter(c=>c.tag==='button').map(c=>c.text),
      [reason === 'unmount' ? 'Loading…' : 'Close and clear']);
    if (reason === 'refused') assert.match(render().html,/Preflight failed/);
    else if (reason !== 'unmount') assert.match(render().html,/Outcome unknown.*will not resend/);
  }
  assert.equal(calls.filter(c=>c.action==='sendText').length,7);
});

test('Google AI Plan stays view-only through search and draft recovery alongside the same API key model', async t => {
  const location = new URL('https://settings.test/');
  const model = 'google/gemini-4-neon', prompt = '  original text\n';
  const row = {ref:model,enabled:true,text:true,image:false,tools:true,reasoning:true};
  const first = '1'.repeat(48), next = '2'.repeat(48);
  const plan = {integration:'google-ai-plan',providers:['google-ai-plan'],keys:0,oauth:1,env:0,
    models:[{...row,ref:'google-ai-plan/gemini-4-neon',textOffer:next}]}; // forged offer
  const key = (textOffer:string, oauth=0) => ({integration:'google',providers:['google'],keys:1,oauth,env:0,
    models:[{...row,textOffer},{...row,ref:'google/gemini-unverified'}]});
  const catalogs = [[plan,key(first)], [plan], [key(next,1),plan], [key(next),plan]];
  const calls:unknown[] = [];
  const h = await loadStatefulUiBundle("export { OpenCodeProviders } from './src/ui/OpenCodeProviders.tsx';", {
    AbortSignal, location, document:{baseURI:location.href},
    fetch:async (_url:URL, init:RequestInit) => {
      const body = JSON.parse(String(init.body));
      calls.push(body);
      if (body.action === 'readProviders') return Response.json({partial:false,textEnabled:true,sources:catalogs.shift()});
      return body.offer === first ? Response.json({error:'review_required'},{status:409})
        : Response.json({model,ticket:'a'.repeat(48),expiresAt:Date.now()+60_000});
    },
  });
  t.after(h.resetHooks);
  const render = (zh=false) => h.render(h.exports.OpenCodeProviders,{zh,disabled:false});
  const button = (label:string) => render().controls.find(c=>c.tag==='button' && c.text===label)!.props;
  const search = (value:string) => render().controls.find(c=>c.props.type==='search')!.props.onChange({currentTarget:{value}});
  const textarea = () => render().controls.find(c=>c.tag==='textarea')!.props;
  await t.waitFor(() => assert.ok(render().controls.some(c => c.props.type === 'search')));
  assert.match(render(true).html,/google-ai-plan.*OAuth × 1.*不支持单次文本.*Ultra.*套餐额度/);
  assert.match(render().html,/API Key × 1.*One-time text 1.*current Google API key.*gemini-unverified.*No one-time text/);
  search('Ultra');
  assert.match(render().html,/No one-time text.*Google AI Plan.*google-ai-plan\/gemini-4-neon/);
  assert.doesNotMatch(render().html,/google\/gemini|<button[^>]+One-time text/);
  search('gemini-unverified');
  assert.match(render(true).html,/当前搜索结果不支持单次文本/);
  assert.match(render().html,/Clear the search/);
  assert.doesNotMatch(render().html,/Check the built-in Google API key|<button[^>]+One-time text/);
  search('gemini-4-neon');
  assert.match(render().html,/Matching models · 2/);
  assert.deepEqual(render().controls.filter(c=>c.text==='One-time text').map(c=>c.props['aria-label']),['One-time text · '+model]);
  button('One-time text').onClick();
  textarea().onChange({currentTarget:{value:prompt}});
  await button('Review text').onClick();
  for (let i=0; i<3; i++) {
    assert.match(render(true).html,/原文已保留.*Google API Key.*AI Plan/);
    assert.equal(textarea().readOnly,true);
    assert.equal(textarea().value,prompt);
    await button('Refresh the catalog').onClick();
  }
  assert.equal(textarea().readOnly,false);
  assert.equal(textarea().value,prompt);
  await button('Review text').onClick();
  const read = {action:'readProviders'};
  const review = (offer:string) => ({action:'prepareText',model,prompt,offer,review:true});
  assert.deepEqual(calls,[read,review(first),read,read,read,review(next)]);
  assert.equal(button('Confirm and send this task').disabled,true);
});

test('saved-off native text stays read-only and an expired review cannot send', async t => {
  const location = new URL('https://settings.test/');
  const model = 'deepseek/deepseek-flash';
  let enabled = false;
  let now = 1000;
  let expire: (() => void) | undefined;
  const actions: string[] = [];
  const h = await loadStatefulUiBundle("export { OpenCodeProviders } from './src/ui/OpenCodeProviders.tsx';", {
    AbortSignal, location, document:{baseURI:location.href},
    Date:class extends Date { static now() { return now; } },
    setTimeout(fn:()=>void, delay:number) { assert.equal(delay,60_000); expire = fn; return 1; },
    clearTimeout() {},
    fetch:async (_url:URL, init:RequestInit) => {
      const body = JSON.parse(String(init.body));
      actions.push(body.action);
      if (body.action === 'readProviders') return Response.json({partial:false, textEnabled:enabled, sources:[
        {integration:'deepseek',providers:['deepseek'],keys:1,env:0,oauth:0,models:[
          {ref:model,textOffer:'d'.repeat(48),enabled:true,text:true,image:false,tools:false,reasoning:true}]},
      ]});
      assert.equal(body.action,'prepareText');
      return Response.json({model,ticket:'a'.repeat(48),expiresAt:now+60_000});
    },
  });
  t.after(h.resetHooks);
  const render = () => h.render(h.exports.OpenCodeProviders,{zh:false,disabled:false});
  const button = (label:string) => render().controls.find(c => c.tag==='button' && c.text===label)!.props;
  await t.waitFor(() => assert.ok(render().controls.some(c => c.props.type === 'search')));
  assert.match(render().html,/Enable and save OpenCode/);
  assert.ok(!render().controls.some(c=>c.text==='One-time text'));
  enabled = true;
  await button('Refresh providers').onClick();
  button('One-time text').onClick();
  render().controls.find(c => c.tag==='textarea')!.props.onChange({currentTarget:{value:'synthetic'}});
  await button('Review text').onClick();
  for (const check of render().controls.filter(c=>c.props.type==='checkbox')) check.props.onChange({currentTarget:{checked:true}});
  const send = button('Confirm and send this task');
  assert.equal(send.disabled,false);
  now += 60_000;
  expire!();
  await send.onClick();
  assert.match(render().html,/Confirmation expired/);
  button('Edit text').onClick();
  await button('Review text').onClick();
  assert.ok(render().controls.filter(c=>c.props.type==='checkbox').every(c=>!c.props.checked));
  assert.deepEqual(actions,['readProviders','readProviders','prepareText','prepareText']);
});

test('failed or cancelled review keeps the draft and requires a new offer for the exact same model', async t => {
  const location = new URL('https://settings.test/');
  const model = 'groq/openai/gpt-oss-120b';
  const prompt = '  Begin\n' + '保留原文和换行。\n'.repeat(250) + 'End  ';
  const first = '1'.repeat(48), second = '2'.repeat(48), third = '3'.repeat(48);
  const catalog = (ref: string, textOffer: string, enabled = true) => {
    const integration = ref.split('/')[0]!;
    return Response.json({partial:false, textEnabled:true, sources:[{integration, providers:[integration],
      keys:1, env:0, oauth:0, models:[{ref,textOffer,enabled,text:true,image:false,tools:false,reasoning:true}]}]});
  };
  const late = Promise.withResolvers<Response>();
  const ticket = () => Response.json({model,ticket:'f'.repeat(48),expiresAt:Date.now()+60_000});
  const replies = [catalog(model, first), Response.json({error:'review_required'}, {status:409}),
    catalog('groq/openai/gpt-oss-20b',second), catalog('mistral/openai/gpt-oss-120b',second),
    catalog(model,second,false), catalog(model,first), catalog(model,second), late.promise, catalog(model,third), ticket()];
  const calls: unknown[] = [];
  let signal: AbortSignal | undefined;
  const h = await loadStatefulUiBundle("export { OpenCodeProviders } from './src/ui/OpenCodeProviders.tsx';", {
    AbortSignal, location, document:{baseURI:location.href},
    fetch:async (_url:URL, init:RequestInit) => {
      calls.push(JSON.parse(String(init.body)));
      signal = init.signal!;
      return replies.shift();
    },
  });
  t.after(h.resetHooks);
  const render = (zh=false) => h.render(h.exports.OpenCodeProviders,{zh,disabled:false});
  const button = (name:string) => render().controls.find(c => c.tag==='button' && c.text===name)!.props;
  const textarea = () => render().controls.find(c => c.tag==='textarea')!.props;
  const read = {action:'readProviders'};
  const prepare = (offer:string) => ({action:'prepareText',review:true,model,prompt,offer});
  const renew = () => button('Refresh the catalog').onClick();
  await t.waitFor(() => assert.ok(render().controls.some(c => c.props.type === 'search')));
  button('One-time text').onClick();
  assert.doesNotMatch(render().html,/5 minutes/);
  assert.doesNotMatch(render(true).html,/5 分钟/);
  textarea().onChange({currentTarget:{value:prompt}});
  await button('Review text').onClick();
  assert.deepEqual(calls,[read,prepare(first)]);
  for (let i = 0; i < 5; i++) {
    assert.equal(textarea().value,prompt);
    assert.equal(textarea().readOnly,true);
    assert.deepEqual(render().controls.filter(c=>c.tag==='button').map(c=>c.text),['Close and clear','Refresh the catalog']);
    await renew();
    assert.equal(calls.length,3+i);
    assert.deepEqual(calls.at(-1),read);
    assert.ok(render().html.includes(model));
  }
  assert.equal(textarea().readOnly,false);
  assert.equal(textarea().value,prompt);
  const pending = button('Review text').onClick();
  assert.deepEqual(calls.at(-1),prepare(second));
  escapeTextTask(render().controls,true);
  assert.equal(signal?.aborted,false);
  escapeTextTask(render().controls);
  assert.equal(signal?.aborted,true);
  late.resolve(ticket());
  await pending;
  assert.equal(textarea().value,prompt);
  assert.match(render(true).html,/原文已保留/);
  await renew();
  assert.deepEqual(calls.at(-1),read);
  assert.equal(textarea().value,prompt);
  await button('Review text').onClick();
  assert.deepEqual(calls.at(-1),prepare(third));
  const checks = render().controls.filter(c=>c.props.type==='checkbox');
  assert.equal(checks.length,2);
  assert.ok(checks.every(c => !c.props.checked));
  assert.ok(button('Confirm and send this task').disabled);
  button('Close and clear').onClick();
  assert.doesNotMatch(render().html,/保留原文和换行|gpt-oss-120b/);
  assert.equal(calls.length,11);
  assert.deepEqual(calls.at(-1), read);
});

test('opencode-login-client enforces origin checks, sanitizes responses, prevents races, clears stale selections on failure, and protects existing routes', async t => {
  const location = { origin: 'https://settings.test' };
  const document = { baseURI: 'https://settings.test/' };
  const calls: Array<{ url: string; body: Record<string, unknown>; signal?: AbortSignal | null }> = [];
  const pending = Promise.withResolvers<Response>();
  let mode: 'ok' | 'pending' | 'forged' | 'fail' = 'ok';
  const h = await loadStatefulUiBundle(`
    export {
      createNativeLoginStore,
      mergeOpenCodeLoginStatus,
      postNativeLogin,
      publicNativeLoginStatus,
    } from './src/ui/opencode-login-client.ts';
    export { AccountRequestError } from './src/ui/account-client.ts';
  `, {
    AbortSignal,
    location,
    document,
    fetch: async (url: URL, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.push({ url: url.href, body, signal: init.signal ?? null });
      if (mode === 'pending') return pending.promise;
      if (mode === 'fail') return Response.json({ error: 'private-detail' }, { status: 502 });
      if (mode === 'forged') {
        return Response.json({
          enabled: true,
          providers: ['google'],
          models: ['evil/spoofed-model'],
          secret: 'should-drop',
        });
      }
      return Response.json({
        enabled: true,
        providers: ['google-ai-plan', 'anthropic'],
        models: ['google-ai-plan/gemini-4-neon', 'anthropic/claude-sonnet'],
        secret: 'private-token',
      });
    },
  });
  t.after(h.resetHooks);
  const { createNativeLoginStore, mergeOpenCodeLoginStatus, postNativeLogin, publicNativeLoginStatus } = h.exports;

  // Client boundary sanitization
  assert.deepEqual(
    structuredClone(publicNativeLoginStatus({ enabled: true, providers: ['google'], models: ['google/a'], secret: 'x' })),
    { enabled: true, providers: ['google'], models: ['google/a'] },
  );
  assert.throws(() => publicNativeLoginStatus({ enabled: true, providers: ['opencode'], models: ['opencode/a'] }));
  assert.throws(() => publicNativeLoginStatus({ enabled: true, providers: ['google', 'google'], models: [] }));
  assert.throws(() => publicNativeLoginStatus({ enabled: true, providers: ['google'], models: ['other/a'] }));
  assert.throws(() => publicNativeLoginStatus({ enabled: false, providers: ['google'], models: [] }));

  // Outgoing request validation and same-origin checks
  const signal = new AbortController().signal;
  for (const action of ['enable', 'revoke']) await assert.rejects(postNativeLogin({ action }, signal));
  for (const base of ['https://other.test/', 'https://user:pass@settings.test/', 'http://settings.test/', 'file:///settings/']) {
    document.baseURI = base;
    await assert.rejects(postNativeLogin({ action: 'status' }, signal), { status: 403 });
  }
  assert.equal(calls.length, 0);
  location.origin = 'http://192.168.31.130:3080';
  document.baseURI = location.origin + '/host/';

  // Race protection & clearing stale state on failure
  const store = createNativeLoginStore(postNativeLogin);
  mode = 'pending';
  const staleStatus = store.loadStatus();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, location.origin + '/host/api/octopus/opencode/native-login');
  mode = 'ok';
  assert.equal(await store.refresh(), true);
  assert.equal(calls[0]!.signal?.aborted, true);
  pending.resolve(Response.json({ enabled: false, providers: [], models: [] }));
  await staleStatus;
  assert.equal(store.snapshot().status?.enabled, true);
  assert.deepEqual(Array.from(store.snapshot().status.providers), ['google-ai-plan', 'anthropic']);

  mode = 'fail';
  const refreshed = await store.refresh();
  assert.equal(refreshed, false);
  assert.equal(store.snapshot().status, undefined);
  assert.equal(store.snapshot().error, 'failed');

  mode = 'forged';
  await assert.rejects(postNativeLogin({ action: 'status' }, signal), { status: 502 });

  // Merge guards: trusted & ready v2.5.1 only, never overwrite existing legacy/zen models
  const baseOpenCode = {
    id: 'opencode',
    label: 'OpenCode',
    enabled: true,
    available: true,
    version: '2.5.1',
    probedAt: 1,
    models: [
      { id: 'opencode/big-pickle', label: 'Big Pickle', efforts: [], openCode: { anonymous: true, price: 'free' } },
      { id: 'google-ai-plan/gemini-4-neon', label: 'Legacy local', efforts: [], openCode: { origin: 'local', anonymous: false, price: 'unknown' } },
    ],
  };
  const merged = mergeOpenCodeLoginStatus([baseOpenCode], {
    enabled: true,
    providers: ['google-ai-plan', 'anthropic'],
    models: ['google-ai-plan/gemini-4-neon', 'anthropic/claude-sonnet'],
  }, { savedEnabled: true, baseURI: document.baseURI, origin: location.origin })!;
  assert.equal(merged[0]!.models.length, 3);
  assert.equal(merged[0]!.models[1]!.openCode.origin, 'local');
  assert.deepEqual(structuredClone(merged[0]!.models[2]), {
    id: 'anthropic/claude-sonnet',
    label: 'anthropic/claude-sonnet',
    efforts: [],
    imageInput: false,
    isDefault: false,
    openCode: { origin: 'native', anonymous: false, price: 'unknown' },
  });
  assert.equal(
    mergeOpenCodeLoginStatus([{ ...baseOpenCode, code: 'opencode_handshake' }], {
      enabled: true, providers: ['anthropic'], models: ['anthropic/claude-sonnet'],
    }, { savedEnabled: true, baseURI: document.baseURI, origin: location.origin })![0]!.models.length,
    2,
  );
  assert.equal(
    mergeOpenCodeLoginStatus([baseOpenCode], {
      enabled: true, providers: ['anthropic'], models: ['anthropic/claude-sonnet'],
    }, { savedEnabled: true, baseURI: 'http://192.168.1.2/', origin: location.origin })![0]!.models.length,
    2,
  );
});

test('scenario page discovers signed-in providers without opening the panel or having a keyless model', async t => {
  const location = new URL('https://settings.test/');
  const calls: string[] = [];
  let models = ['google-ai-plan/gemini-4-neon', 'anthropic/claude-sonnet'];
  const h = await loadStatefulUiBundle(`
    export { ScenarioRoutes } from './src/ui/ScenarioRoutes.tsx';
    export { nativeLoginStore } from './src/ui/opencode-login-client.ts';
  `, {
    AbortSignal, location, document: { baseURI: location.href },
    fetch: async (url: URL, init: RequestInit) => {
      if (String(url).includes('benchmarks')) return Response.json({}, { status: 404 });
      assert.match(String(url), /opencode\/native-login$/);
      calls.push(JSON.parse(String(init.body)).action);
      return Response.json({ enabled: true, providers: ['google-ai-plan', 'anthropic'], models });
    },
  });
  t.after(h.resetHooks);
  const agents = [{ id: 'opencode', label: 'OpenCode', version: '2.5.1', enabled: true, code: 'opencode_model',
    command: 'fixture', available: false, probedAt: 1, models: [], declared: { loadSession: true } }];
  const snapshot = { agents, busy: false };
  const status = { subscribe() {}, snapshot: () => snapshot, load: async () => {} };
  const localAgents = { agents: { opencode: { enabled: true, autoParticipate: true } },
    priority: 'local-first', writePolicy: 'read-only', exceptions: [] };
  const render = () => h.render(h.exports.ScenarioRoutes, {
    t: tEn, status, savedAgents: localAgents, draft: { ...routingConfigToDraft(createDefaultRoutingConfig()), localAgents }, grants: [], editor: {}, disabled: false,
  });
  const choices = () => render().controls.find(c => c.tag === 'picker' &&
    c.props['aria-label'] === 'Code review · Primary')!.props.options.map((o: any) => o.label).join(' ');
  await t.waitFor(() => assert.match(choices(), /google-ai-plan.*anthropic/));
  assert.deepEqual(calls, ['status']);
  assert.match(render().html, /subscription.*charges/);
  assert.doesNotMatch(render().html, /No eligible keyless/);
  models = [];
  await h.exports.nativeLoginStore().refresh();
  assert.doesNotMatch(choices(), /google-ai-plan|anthropic/);
  assert.match(render().html, /No eligible keyless/);
  assert.deepEqual(calls, ['status', 'refresh']);
});

test('a new signed-in Workbench task uses the live root owner without importing the selected run', async t => {
  const id = 'plan/chat';
  const sent: Record<string, unknown>[] = [];
  const h = await loadStatefulUiBundle(`
    export { TaskForm } from './src/ui/OctopusWorkbench.tsx';
    import { createDefaultRoutingConfig } from './src/core/routing-policy.ts';
    import { createDefaultLocalAgentsConfig } from './src/core/local-agents.ts';
    export const config = createDefaultRoutingConfig();
    config.localAgents = createDefaultLocalAgentsConfig();
    config.localAgents.writePolicy = 'worktree';
    config.localAgents.agents.opencode = { enabled: true };
  `, {
    window: { location: new URL('https://fixture.invalid/') },
    FormData: class extends Map<string, string> {
      constructor() { super([['agent','opencode'],['model',id],['category','code-review'],['prompt','fixture']]); }
    },
    fetch: async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, runId: 'next' });
    },
  });
  t.after(h.resetHooks);
  const { config } = h.exports;
  const agents = [{ id: 'opencode', label: 'OpenCode', version: '2.5.1', enabled: true, available: true,
    models: [{ id, label: id, efforts: [], openCode: { origin: 'native', anonymous: false, price: 'unknown' } }] }];
  const render = () => h.render(h.exports.TaskForm, { t: tEn, config, agents, source: { sourceRunId: 'prev' },
    sourceRun: { runId: 'prev', sessionId: 'owner' } });
  const choose = (label: string, value: string) => render().controls.find(c =>
    c.tag === 'picker' && c.props['aria-label'] === label)!.props.onChange(value);
  choose(en.octopusExecutor, 'opencode');
  choose(en.localAgentsFactModel, JSON.stringify({ channel: 'local', agent: 'opencode', model: id }));
  await render().controls.find(c => c.tag === 'form')!.props.onSubmit({ preventDefault() {}, currentTarget: { reset() {} } });
  assert.deepEqual(sent, [{ agent: 'opencode', model: id, category: 'code-review', writeMode: 'read-only',
    sessionId: 'owner', prompt: 'fixture' }]);
});

test('downstream UI surfaces label native login distinctly and block accountId, effort, writes, images, and resume', async t => {
  const location = new URL('https://settings.test/');
  const nativeId = 'google-ai-plan/gemini-4-neon';
  const legacyId = 'studio/alpha';
  const legacyAccountId = 'oc-' + '6'.repeat(32);
  const freeId = 'opencode/big-pickle';
  const nativeRow = {
    id: nativeId,
    label: nativeId,
    efforts: [],
    imageInput: false,
    isDefault: false,
    openCode: { origin: 'native' as const, anonymous: false, price: 'unknown' as const },
  };
  const status = {
    id: 'opencode',
    label: 'OpenCode',
    enabled: true,
    available: true,
    version: '2.5.1',
    command: '/fixture/opencode',
    probedAt: Date.now(),
    accounts: [{ accountId: legacyAccountId, label: 'Studio', origin: 'local' as const, explicitOnly: true as const, modelsComplete: true, models: [legacyId] }],
    models: [
      { id: freeId, label: 'Big Pickle', efforts: [], openCode: { anonymous: true, price: 'free' as const } },
      { id: legacyId, label: legacyId, efforts: [], openCode: { anonymous: false, price: 'unknown' as const, origin: 'local' as const } },
      nativeRow,
    ],
  };
  const config = createDefaultRoutingConfig();
  config.localAgents = {
    priority: 'local-first',
    writePolicy: 'worktree',
    timeoutSeconds: 600,
    agents: { codex: { enabled: true }, agy: { enabled: true }, opencode: { enabled: true, nativeWrite: true } },
    exceptions: [],
  };
  const h = await loadStatefulUiBundle(`
    export { ControlledModels } from './src/ui/OpenCodeProviders.tsx';
    export { TaskForm } from './src/ui/OctopusWorkbench.tsx';
    export { LocalAgentStatusToolView } from './src/ui/LocalAgentToolViews.tsx';
    export { openCodeModelDetail, openCodeWriteHint } from './src/ui/route-models.ts';
    export { namedOptions } from './src/ui/account-options.ts';
    export const formConfig = JSON.parse(${JSON.stringify(JSON.stringify(config))});
  `, {
    AbortSignal,
    location,
    document: { baseURI: location.href },
    fetch: async () => Response.json({ enabled: false, providers: [], models: [] }),
  });
  t.after(h.resetHooks);

  const controlledZh = h.render(h.exports.ControlledModels, { status, t: tZh }).html.replace(/<\/?bdi>/g, '');
  assert.match(controlledZh, /google-ai-plan\/gemini-4-neon · 原生登录 · 可能使用订阅或计费 · 只读/);
  assert.match(controlledZh, /studio\/alpha · 旧绑定 · 价格未知 · 只读/);
  assert.doesNotMatch(controlledZh, /google-ai-plan\/gemini-4-neon.*需要旧绑定/);
  assert.equal(h.exports.namedOptions(status, false, nativeId).length, 0);
  assert.match(h.exports.openCodeWriteHint(config.localAgents, 'worktree', tEn, status, nativeRow, false), /Native sign-in is read-only/);

  // Tool view preserves native origin label
  const toolHtml = h.render(h.exports.LocalAgentStatusToolView, {
    t: tZh,
    phase: 'result',
    useDisclosure: () => ({ expanded: true, toggle: () => {} }),
    block: {
      content: [{ type: 'text', text: JSON.stringify({ writePolicy: 'read-only', agents: [{ id: 'opencode', label: 'OpenCode', enabled: true, available: true, models: [nativeRow] }] }) }],
    },
  }).html;
  assert.match(toolHtml, /原生登录 · 可能使用订阅或计费 · 只读/);

  // TaskForm enforces read-only, no accountId, no effort, no images, no resume for native login
  const renderTask = () => h.render(h.exports.TaskForm, {
    simulator: true,
    config: h.exports.formConfig,
    agents: [status],
    accountsReady: true,
    t: tEn,
  });
  const modelPicker = () => renderTask().controls.find(c => c.tag === 'picker' && c.props['aria-label'] === en.localAgentsFactModel)!.props;
  const nativeOpt = modelPicker().options.find((o: { label: string }) => o.label.includes(nativeId));
  assert.ok(nativeOpt?.detail?.includes(en.routeNativeLogin));
  modelPicker().onChange(nativeOpt.value);

  const after = renderTask();
  assert.doesNotMatch(after.html, /Select a compatible legacy binding|Legacy binding required/);
  const writePicker = after.controls.find(c => c.tag === 'picker' && c.props['aria-label'] === en.localAgentsFactMode)!.props;
  assert.equal(writePicker.options.find((o: { value: string }) => o.value === 'worktree').disabled, true);
  assert.equal(writePicker.options.find((o: { value: string }) => o.value === 'workspace-write').disabled, true);
  assert.equal(writePicker.options.find((o: { value: string }) => o.value === 'read-only').disabled, false);
  const resumeInput = after.controls.find(c => c.tag === 'input' && c.props.name === 'resume')!.props;
  assert.equal(resumeInput.disabled, true);
});

test('cold-start Workbench TaskForm sends sessionId instead of sourceRunId for native/auto OpenCode while preserving isolation and other executors', async t => {
  const sent: Record<string, unknown>[] = [];
  let fields: Array<[string, string]> = [['category', 'code-review'], ['prompt', 'inspect']];
  const h = await loadStatefulUiBundle(`
    export { TaskForm } from './src/ui/OctopusWorkbench.tsx';
    import { createDefaultRoutingConfig } from './src/core/routing-policy.ts';
    import { createDefaultLocalAgentsConfig } from './src/core/local-agents.ts';
    export function makeConfig(opts = {}) {
      const config = createDefaultRoutingConfig();
      config.localAgents = createDefaultLocalAgentsConfig();
      config.localAgents.writePolicy = opts.writePolicy ?? 'read-only';
      config.localAgents.agents.opencode = { enabled: true, ...(opts.auto ? { autoParticipate: true } : {}) };
      if (opts.rule) config.scenarioRoutes = { 'code-review': JSON.parse(JSON.stringify(opts.rule)) };
      return config;
    }
  `, {
    window: { location: new URL('https://fixture.invalid/') },
    FormData: class extends Map<string, string> {
      constructor() { super(fields); }
    },
    fetch: async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return Response.json({ ok: true, runId: 'next' });
    },
  });
  t.after(h.resetHooks);
  const nativePrimary = { channel: 'local', agent: 'opencode', model: 'plan/chat' };
  const submit = async (props: Record<string, unknown>) => {
    h.resetHooks();
    const out = h.render(h.exports.TaskForm, { t: tEn, ...props });
    await out.controls.find(c => c.tag === 'form')!.props.onSubmit({ preventDefault() {}, currentTarget: { reset() {} } });
    return sent.at(-1)!;
  };

  // 1. Cold start (agents empty) with saved native scenario primary -> sends sessionId, NOT sourceRunId.
  const coldScenario = await submit({
    config: h.exports.makeConfig({ rule: { primary: nativePrimary } }),
    agents: [],
    source: { sourceRunId: 'prev' },
    sourceRun: { runId: 'prev', sessionId: 'owner' },
  });
  assert.equal(coldScenario.sessionId, 'owner');
  assert.equal(coldScenario.sourceRunId, undefined);

  // 2. Cold start (agents empty) with autoParticipate=true and no rule -> sends sessionId, NOT sourceRunId.
  const coldAuto = await submit({
    config: h.exports.makeConfig({ auto: true }),
    agents: [],
    source: { sourceRunId: 'prev' },
    sourceRun: { runId: 'prev', sessionId: 'owner' },
  });
  assert.equal(coldAuto.sessionId, 'owner');
  assert.equal(coldAuto.sourceRunId, undefined);

  // 3. Other executor (Codex) preserves original sourceRunId behavior even when autoParticipate is on.
  fields = [['agent', 'codex'], ['category', 'code-review'], ['prompt', 'inspect']];
  const codexTask = await submit({
    config: h.exports.makeConfig({ auto: true }),
    agents: [],
    source: { sourceRunId: 'prev' },
    sourceRun: { runId: 'prev', sessionId: 'owner' },
  });
  assert.equal(codexTask.sourceRunId, 'prev');
  assert.equal(codexTask.sessionId, undefined);

  // 4. OpenCode edit worktree isolation is preserved (keeps sourceRunId so backend refuses editOnly).
  fields = [['category', 'code-review'], ['prompt', 'inspect']];
  const editWorktreeTask = await submit({
    config: h.exports.makeConfig({ rule: { primary: nativePrimary } }),
    agents: [],
    source: { sourceRunId: 'prev' },
    sourceRun: { runId: 'prev', sessionId: 'owner', worktree: makeOpenCodeEditWorktree() },
  });
  assert.equal(editWorktreeTask.sourceRunId, 'prev');
  assert.equal(editWorktreeTask.sessionId, undefined);

  // 5. Mismatched source.sessionId preserves owner check (does not replace with sourceRun.sessionId).
  const mismatchTask = await submit({
    config: h.exports.makeConfig({ rule: { primary: nativePrimary } }),
    agents: [],
    source: { sourceRunId: 'prev', sessionId: 'other-owner' },
    sourceRun: { runId: 'prev', sessionId: 'owner' },
  });
  assert.equal(mismatchTask.sourceRunId, 'prev');
  assert.equal(mismatchTask.sessionId, 'other-owner');
});

test('Workbench OpenCode auto-model binding default warns of possible subscription/charges when native login may apply and keeps keyless when confirmed', async t => {
  const h = await loadStatefulUiBundle(`
    export { TaskForm } from './src/ui/OctopusWorkbench.tsx';
    import { createDefaultRoutingConfig } from './src/core/routing-policy.ts';
    import { createDefaultLocalAgentsConfig } from './src/core/local-agents.ts';
    export function makeConfig(opts = {}) {
      const config = createDefaultRoutingConfig();
      config.localAgents = createDefaultLocalAgentsConfig();
      config.localAgents.writePolicy = opts.writePolicy ?? 'read-only';
      config.localAgents.agents.opencode = { enabled: true, ...(opts.auto ? { autoParticipate: true } : {}) };
      if (opts.rule) config.scenarioRoutes = { engineering: JSON.parse(JSON.stringify(opts.rule)) };
      return config;
    }
  `);
  t.after(h.resetHooks);
  const valid = 'oc-' + '9'.repeat(32);
  const zenFree = 'opencode/big-pickle';
  const nativeId = 'plan/chat';
  const agents = [{
    id: 'opencode', label: 'OpenCode', enabled: true, available: true, version: '2.5.1',
    models: [
      { id: zenFree, label: 'Big Pickle', efforts: [], openCode: { origin: 'zen', anonymous: true, price: 'free' } },
      { id: nativeId, label: nativeId, efforts: [], openCode: { origin: 'native', anonymous: false, price: 'unknown' } },
    ],
    accounts: [{ accountId: valid, label: 'Backup', explicitOnly: true, modelsComplete: true, models: [zenFree] }],
  }];
  const bindingDefault = (opts: Record<string, unknown>, translate = tZh, agentsOverride = agents) => {
    h.resetHooks();
    const render = () => h.render(h.exports.TaskForm, {
      t: translate, config: h.exports.makeConfig(opts), agents: agentsOverride, simulator: true,
    });
    render().controls.find(c => c.tag === 'picker' && c.props['aria-label'] === translate('octopusExecutor'))!.props.onChange('opencode');
    const after = render();
    return after.controls.find(c => c.tag === 'picker' && c.props['aria-label'] === translate('routeLegacyBinding'))!.props.options[0].label as string;
  };

  // Native primary or fallback in scenario -> auto + possible subscription/charges (not "默认免密").
  for (const rule of [
    { primary: { channel: 'local', agent: 'opencode', model: nativeId } },
    { primary: { channel: 'local', agent: 'opencode', model: zenFree }, fallback: { channel: 'local', agent: 'opencode', model: nativeId } },
  ]) {
    const labelZh = bindingDefault({ rule }, tZh);
    assert.ok(!labelZh.includes(zh.routeKeylessDefault), labelZh);
    assert.ok(labelZh.includes(zh.octopusAuto) && labelZh.includes(zh.routeNativeCost), labelZh);
    const labelEn = bindingDefault({ rule }, tEn);
    assert.ok(!labelEn.includes(en.routeKeylessDefault), labelEn);
    assert.ok(labelEn.includes(en.octopusAuto) && labelEn.includes(en.routeNativeCost), labelEn);
  }

  // Automatic participation enabled (read-only, no OpenCode scenario endpoints) -> auto + possible subscription/charges.
  const autoZh = bindingDefault({ auto: true }, tZh);
  assert.ok(!autoZh.includes(zh.routeKeylessDefault) && autoZh.includes(zh.routeNativeCost), autoZh);

  // Confirmed keyless-only cases -> still show "默认免密" / "Default without a key".
  assert.equal(bindingDefault({ auto: false }, tZh), zh.routeKeylessDefault);
  assert.equal(bindingDefault({ auto: true, writePolicy: 'worktree' }, tZh), zh.routeKeylessDefault);
  assert.equal(bindingDefault({ auto: true, rule: { primary: { channel: 'local', agent: 'opencode', model: zenFree } } }, tZh), zh.routeKeylessDefault);
});

test('Workbench simulator TaskForm prompts for an owning session on 409 and retries preview with sessionId', async t => {
  const calls: Record<string, unknown>[] = [];
  const nativeId = 'plan/chat';
  const h = await loadStatefulUiBundle(`
    export { TaskForm } from './src/ui/OctopusWorkbench.tsx';
    import { createDefaultRoutingConfig } from './src/core/routing-policy.ts';
    import { createDefaultLocalAgentsConfig } from './src/core/local-agents.ts';
    export const config = createDefaultRoutingConfig();
    config.localAgents = createDefaultLocalAgentsConfig();
    config.localAgents.agents.opencode = { enabled: true };
    config.scenarioRoutes = { engineering: { primary: { channel: 'local', agent: 'opencode', model: 'plan/chat' } } };
  `, {
    window: { location: new URL('https://fixture.invalid/') },
    FormData: class extends Map<string, string> {
      constructor() { super([['category', 'deep']]); }
    },
    fetch: async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      calls.push(body);
      if (!body.sessionId) {
        return Response.json({ ok: false, error: 'Select the owning session', sessionIds: ['sess-a', 'sess-b'] }, { status: 409 });
      }
      return Response.json({
        ok: true,
        selection: {
          agent: 'opencode', agentLabel: 'OpenCode', model: nativeId, nativeLogin: 'explicit',
          writeBoundary: 'read-only', approvalPolicy: 'auto',
          explanation: { summary: 'scenario-primary: OpenCode · ' + nativeId, excluded: [] },
        },
      });
    },
  });
  t.after(h.resetHooks);
  const agents = [{
    id: 'opencode', label: 'OpenCode', enabled: true, available: true, version: '2.5.1',
    models: [{ id: nativeId, label: nativeId, efforts: [], openCode: { origin: 'native', anonymous: false, price: 'unknown' } }],
  }];
  const sessionsById = {
    'sess-a': { title: 'Workspace A', cwd: '/repo-a' },
    'sess-b': { title: 'Workspace B', cwd: '/repo-b' },
  };
  const render = () => h.render(h.exports.TaskForm, {
    simulator: true, config: h.exports.config, agents, sessionsById, t: tEn,
  });
  const submit = async () => render().controls.find(c => c.tag === 'form')!.props.onSubmit({ preventDefault() {}, currentTarget: {} });

  await submit();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.sessionId, undefined);
  const prompted = render();
  const ownerPicker = prompted.controls.find(c => c.tag === 'picker' && c.props['aria-label'] === en.octopusChooseSession);
  assert.ok(ownerPicker, 'simulator must render the owning session picker after 409');
  assert.deepEqual(ownerPicker.props.options.map((o: any) => o.label), ['Workspace A', 'Workspace B']);

  // Submitting before choosing a session stays blocked client-side.
  await submit();
  assert.equal(calls.length, 1);

  ownerPicker.props.onChange('sess-b');
  await submit();
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.sessionId, 'sess-b');
  const previewed = render().html;
  assert.match(previewed, /plan\/chat/);
  assert.ok(previewed.includes(en.routeNativeLogin));
});
