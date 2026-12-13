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
    if ((type === 'button' || type === 'input' || type === 'form' || type === 'select') && props) {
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
  await ready('Manage existing bindings');
  assert.doesNotMatch(render().html, /Add account|Bind local provider|type="password"/);
  assert.deepEqual(mock.state.actions,['opencode/hasBindings']);
  assert.doesNotMatch(render().html,/Research|studio/);
  click('Manage existing bindings');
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

test('provider view is one-shot, handles stale responses, empty results and retries, and never offers native choices', async t => {
  const location = new URL('https://settings.test/');
  const calls: RequestInit[] = [];
  const pending = Promise.withResolvers<Response>();
  const aborted = Promise.withResolvers<Response>();
  const answer = () => Response.json({ partial:false, sources:[
    {integration:'google', providers:['google'], oauth:1, keys:2, env:1, settings:'private', models:[
      {ref:'google/alpha',enabled:true,text:true,image:true,tools:true,reasoning:true,token:'private'}]},
    {integration:'google-ai-plan',providers:['google-ai-plan'],oauth:0,keys:0,env:0,models:[
      {ref:'google-ai-plan/alpha',enabled:false,text:true,image:false,tools:false,reasoning:false}]},
  ]});
  const globals = { AbortSignal, location, document:{baseURI:location.href},
    fetch:async (url:URL, init:RequestInit) => {
      assert.equal(url.href, 'https://settings.test/api/octopus/opencode/providers');
      assert.deepEqual(JSON.parse(String(init.body)),{action:'readProviders',authorize:true});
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
  assert.match(render(true).html, /授权读取一次/);
  assert.equal(calls.length,0);
  const read = render().controls[0]!.props.onClick;
  const first = read();
  await read();
  assert.equal(calls.length,1);
  assert.equal(render().controls[0]!.props.disabled,true);
  pending.resolve(Response.json({error:'private'}, {status:409}));
  await first;
  assert.match(render().html,/unverified/);
  assert.doesNotMatch(render().html,/private/);
  await click('Allow and retry');
  assert.match(render().html,/Catalog not ready/);
  await click('Allow and retry');
  const result=render();
  assert.deepEqual(result.controls.map(c=>c.tag),['button']);
  assert.match(result.html,/Connected.*OAuth × 1.*API Key × 2.*Environment × 1/);
  assert.match(result.html,/google\/alpha.*Image input.*Tools.*Discovered.*google-ai-plan\/alpha.*Disabled/);
  assert.doesNotMatch(result.html,/private|Save|Add account|type="password"/);
  assert.match(render(true).html,/已连接.*已发现/);
  const late = click('Allow another read');
  assert.doesNotMatch(render().html,/google/);
  h.resetHooks();
  assert.equal(calls[3]!.signal?.aborted,true);
  assert.match(render().html,/Allow one read/);
  aborted.resolve(answer());
  await late;
  assert.doesNotMatch(render().html,/google/);
  assert.equal(calls.length,4);
  globals.document.baseURI='https://other.test/';
  await click('Allow one read');
  assert.match(render().html,/owner/);
  location.protocol='http:';
  assert.match(render().html,/listen only on loopback/);
  assert.match(render(true).html,/只监听回环地址/);
  assert.equal(render().controls.length,0);
  assert.equal(calls.length,4);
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
  assert.doesNotMatch(render().html,/private|Manage existing bindings/);
  assert.match(render({accounts:[{explicitOnly:true}]}).html,/Manage existing bindings/);
  await render().controls[0]!.props.onClick();
  assert.match(render().html,/Retry binding check/);
  await render().controls[0]!.props.onClick();
  assert.match(render().html,/Manage existing bindings/);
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
  const props = { agent:'opencode',zh:false,disabled:false,savedEnabled:true,live:true,status,
    bindings:()=>[],refresh:assert.fail,initialAdd:true };
  const render=()=>h.render(h.exports.ManagedAccounts,props);
  render();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(render().html,'');
  const controlled=h.render(h.exports.ControlledModels,props);
  assert.match(controlled.html,/opencode\/alpha/);
  assert.doesNotMatch(controlled.html,/named|google/);
  assert.match(h.render(h.exports.ControlledModels,{...props,status:undefined}).html,/No Octopus dispatch channel/);
  assert.deepEqual(calls,['/api/octopus/accounts/opencode {"action":"hasBindings"}']);
});
