import { loadUiModule as loadBundle } from './fixtures/ui-bundle.ts';
import { makeT } from './native-ui-helpers.ts';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseUnifiedDiff } from '../src/core/diff-annotations.ts';
import { en, zh } from '../src/ui/settings-copy.ts';
import {
  clampDiffTreeWidth,
  clampRailWidth,
  DIFF_TREE_MAX_WIDTH,
  DIFF_TREE_MIN_WIDTH,
  RAIL_DEFAULT_WIDTH,
  RAIL_MAX_WIDTH,
  RAIL_MIN_WIDTH,
  readStoredBoolean,
  readStoredDiffMode,
  readStoredNumber,
  shouldCloseFullDiffOnKeydown,
  shouldToggleRailOnKeydown,
  STORAGE_RAIL_COLLAPSED,
  STORAGE_RAIL_WIDTH,
  workbenchTasksGridColumns,
  writeStoredBoolean,
  writeStoredDiffMode,
  writeStoredNumber,
} from '../src/ui/workbench-layout.ts';

const uiDir = fileURLToPath(process.env.DTR_TEST_UI_SOURCE_URL ?? new URL('../src/ui/', import.meta.url));
const rootDir = resolve(uiDir, '..', '..');

function walkSourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory()
      ? walkSourceFiles(full)
      : /\.(?:ts|tsx)$/.test(name)
        ? [full]
        : [];
  });
}

async function loadUiModule(relPath: string): Promise<Record<string, any>> {
  return loadBundle(join(rootDir, relPath));
}

test('zero native <select> elements remain anywhere under src/ui/', () => {
  const offenders: string[] = [];
  for (const file of walkSourceFiles(uiDir)) {
    const text = readFileSync(file, 'utf8');
    if (/<select\b/.test(text) || /\bh\(\s*['"]select['"]/.test(text) || /createElement\(\s*['"]select['"]/.test(text)) {
      offenders.push(relative(rootDir, file));
    }
  }
  assert.deepEqual(offenders, [], `Found native select usage in: ${offenders.join(', ')}`);
});

test('en and zh settings dictionaries retain full key parity including workbench upgrade labels', () => {
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
});

test('workbench-layout clamps widths, handles keyboard guards, and persists safely to localStorage', () => {
  assert.equal(clampRailWidth(100), RAIL_MIN_WIDTH);
  assert.equal(clampRailWidth(999), RAIL_MAX_WIDTH);
  assert.equal(clampRailWidth(Number.NaN), RAIL_DEFAULT_WIDTH);
  assert.equal(clampDiffTreeWidth(80), DIFF_TREE_MIN_WIDTH);
  assert.equal(clampDiffTreeWidth(900), DIFF_TREE_MAX_WIDTH);

  assert.equal(workbenchTasksGridColumns(false, 300, false), '300px minmax(0, 1fr)');
  assert.equal(workbenchTasksGridColumns(true, 300, false), 'minmax(0, 1fr)');
  assert.equal(workbenchTasksGridColumns(false, 300, true), 'minmax(0, 1fr)');

  assert.equal(shouldToggleRailOnKeydown({ key: '[' }, { tasksActive: true, fullDiffOpen: false, modalOpen: false }), true);
  assert.equal(shouldToggleRailOnKeydown({ key: '[', metaKey: true }, { tasksActive: true, fullDiffOpen: false, modalOpen: false }), false);
  assert.equal(shouldToggleRailOnKeydown({ key: '[', target: { tagName: 'TEXTAREA' } }, { tasksActive: true, fullDiffOpen: false, modalOpen: false }), false);
  assert.equal(shouldToggleRailOnKeydown({ key: '[', target: { isContentEditable: true } }, { tasksActive: true, fullDiffOpen: false, modalOpen: false }), false);
  assert.equal(shouldToggleRailOnKeydown({ key: '[' }, { tasksActive: true, fullDiffOpen: true, modalOpen: false }), false);
  assert.equal(shouldToggleRailOnKeydown({ key: '[' }, { tasksActive: false, fullDiffOpen: false, modalOpen: false }), false);

  assert.equal(shouldCloseFullDiffOnKeydown({ key: 'Escape' }, { fullDiffOpen: true, editingNote: false }), true);
  assert.equal(shouldCloseFullDiffOnKeydown({ key: 'Escape' }, { fullDiffOpen: true, editingNote: true }), false);
  assert.equal(shouldCloseFullDiffOnKeydown({ key: 'Escape', target: { tagName: 'INPUT' } }, { fullDiffOpen: true, editingNote: false }), false);
  assert.equal(shouldCloseFullDiffOnKeydown({ key: 'Escape', defaultPrevented: true }, { fullDiffOpen: true, editingNote: false }), false);

  // Without window.localStorage, getters return safe defaults.
  const prevWindow = (globalThis as { window?: unknown }).window;
  try {
    const store = new Map<string, string>();
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { store.set(k, v); },
      },
    };
    writeStoredBoolean(STORAGE_RAIL_COLLAPSED, true);
    writeStoredNumber(STORAGE_RAIL_WIDTH, 340);
    writeStoredDiffMode('unified');
    assert.equal(readStoredBoolean(STORAGE_RAIL_COLLAPSED, false), true);
    assert.equal(readStoredNumber(STORAGE_RAIL_WIDTH, RAIL_MIN_WIDTH, RAIL_MAX_WIDTH, RAIL_DEFAULT_WIDTH), 340);
    assert.equal(readStoredDiffMode('split'), 'unified');
  } finally {
    if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = prevWindow;
  }
});

test('OctopusSelect positioning, filtering, keyboard helpers, and accessible SSR markup', async () => {
  const {
    OctopusSelect,
    computeSelectPopoverPosition,
    filterSelectOptions,
    findEdgeEnabledIndex,
    findNextEnabledIndex,
    findTypeaheadIndex,
  } = await loadUiModule('src/ui/OctopusSelect.tsx');

  // Opens below when room exists; flips upward near bottom edge; clamps left within viewport.
  const below = computeSelectPopoverPosition(
    { top: 100, bottom: 132, left: 24, right: 204, width: 180, height: 32 },
    { width: 1024, height: 768 },
  );
  assert.equal(below.placement, 'bottom');
  assert.equal(below.top, 137);
  assert.equal(below.left, 24);

  const above = computeSelectPopoverPosition(
    { top: 700, bottom: 730, left: 950, right: 1018, width: 68, height: 30 },
    { width: 1024, height: 768 },
    { preferredMinWidth: 240 },
  );
  assert.equal(above.placement, 'top');
  assert.ok(above.bottom !== undefined && above.bottom >= 40);
  assert.ok(above.left + above.minWidth <= 1024 - 8);

  const options = [
    { value: 'gemini-4-neon', label: 'Gemini 4 Neon', detail: 'gemini-4-neon', group: 'Google' },
    { value: 'disabled-item', label: 'Disabled Option', disabled: true, group: 'Google' },
    { value: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', detail: 'gpt-6.2-sol', group: 'OpenAI' },
  ];
  assert.equal(filterSelectOptions(options, 'openai').length, 1);
  assert.equal(filterSelectOptions(options, 'neon')[0]?.value, 'gemini-4-neon');
  assert.equal(findNextEnabledIndex(options, 0, 1), 2);
  assert.equal(findNextEnabledIndex(options, 2, 1), 0);
  assert.equal(findNextEnabledIndex(options, 0, -1), 2);
  assert.equal(findEdgeEnabledIndex(options, 'first'), 0);
  assert.equal(findEdgeEnabledIndex(options, 'last'), 2);
  assert.equal(findTypeaheadIndex(options, 'gpt', 0), 2);

  // Renders combobox button + hidden form input (compatible with React.createElement & FormData).
  const markup = renderToStaticMarkup(
    React.createElement(OctopusSelect, {
      name: 'model',
      'aria-label': 'Model selector',
      variant: 'compact',
      defaultValue: undefined,
      options,
    }),
  );
  assert.doesNotMatch(markup, /<select\b/);
  assert.match(markup, /<input type="hidden" name="model" value="gemini-4-neon"\/>/);
  assert.match(markup, /role="combobox"/);
  assert.match(markup, /aria-haspopup="listbox"/);
  assert.match(markup, /aria-expanded="false"/);
  assert.match(markup, /data-variant="compact"/);
  assert.match(markup, /Gemini 4 Neon/);
});

test('WorktreeDiffReviewer renders split & unified views cleanly without raw git headers and preserves annotations', async () => {
  const { WorktreeDiffReviewer } = await loadUiModule('src/ui/WorktreeDiffReviewer.tsx');
  const diffText = [
    'diff --git a/src/adapter/dsh/demo.ts b/src/adapter/dsh/demo.ts',
    'index abc1234..def5678 100644',
    '--- a/src/adapter/dsh/demo.ts',
    '+++ b/src/adapter/dsh/demo.ts',
    '@@ -4,3 +4,3 @@ export function run() {',
    ' const ok = true;',
    '-const retries = 2;',
    '+const retries = 5;',
    ' return ok;',
    'diff --git a/lib/client.js b/lib/client.js',
    'index 1111111..2222222 100644',
    '--- a/lib/client.js',
    '+++ b/lib/client.js',
    '@@ -1,1 +1,1 @@',
    '-old();',
    '+new();',
  ].join('\n');
  const parsedFiles = parseUnifiedDiff(diffText);
  const worktree = {
    path: '/repo/.worktrees/demo',
    branch: 'octopus/demo',
    baseBranch: 'main',
    baseCommit: 'abc1234',
    repoRoot: '/repo',
    status: 'active' as const,
  };
  const diffData = {
    runId: 'run-1',
    worktree,
    files: [
      { path: 'src/adapter/dsh/demo.ts', status: 'modified' as const, additions: 1, deletions: 1 },
      { path: 'lib/client.js', status: 'modified' as const, additions: 1, deletions: 1 },
    ],
    diff: diffText,
    truncated: false,
    hasChanges: true,
  };
  const baseProps = {
    runId: 'run-1',
    worktree,
    diffData,
    parsedFiles,
    loadingDiff: false,
    live: false,
    canResume: true,
    t: makeT(zh),
    focusFile: null,
    onClose() {},
    onRefresh() {},
    diffMode: 'split' as const,
    onDiffModeChange() {},
    wrapLines: false,
    onWrapLinesChange() {},
    ignoreWhitespace: false,
    onIgnoreWhitespaceChange() {},
    hideGenerated: true,
    onHideGeneratedChange() {},
    viewedFiles: new Set<string>(),
    onToggleViewed() {},
    annotations: [
      { id: 'n1', file: 'src/adapter/dsh/demo.ts', line: 5, side: 'new' as const, code: 'const retries = 5;', note: 'Extract constant' },
    ],
    onSaveAnnotation() {},
    onDeleteAnnotation() {},
    onClearAnnotations() {},
    onSendAnnotations: async () => {},
    confirmAction: null,
    onConfirmActionChange() {},
    busyAction: null,
    feedback: { tone: 'error' as const, text: 'Merge conflict in demo.ts', conflict: true },
    onDiscard: async () => {},
  };

  const splitHtml = renderToStaticMarkup(React.createElement(WorktreeDiffReviewer, baseProps));
  assert.match(splitHtml, /data-mode="split"/);
  assert.match(splitHtml, /返回对话/);
  assert.match(splitHtml, /octopus\/demo/);
  assert.match(splitHtml, /src\/adapter\/dsh/);
  assert.match(splitHtml, /已隐藏 1 个生成文件/);
  assert.doesNotMatch(splitHtml, /diff --git/);
  assert.doesNotMatch(splitHtml, /index abc1234/);
  assert.doesNotMatch(splitHtml, /--- a\/src/);
  assert.doesNotMatch(splitHtml, /\+\+\+ b\/src/);
  assert.match(splitHtml, /oct-dv-t-keyword/);
  assert.match(splitHtml, /oct-dv-chg-del/);
  assert.match(splitHtml, /oct-dv-chg-add/);
  assert.match(splitHtml, /Extract constant/);
  assert.match(splitHtml, /打包发送 1 条批注给 Agent 修改/);
  assert.match(splitHtml, /0\/1 已审阅/);

  assert.match(splitHtml, /Merge conflict in demo.ts/);
  assert.doesNotMatch(splitHtml, /name="dv-merge-|交给它自己解冲突/);
  const unifiedHtml = renderToStaticMarkup(React.createElement(WorktreeDiffReviewer, { ...baseProps, diffMode: 'unified', hideGenerated: false }));
  assert.match(unifiedHtml, /data-mode="unified"/);
  assert.match(unifiedHtml, /oct-dv-u-row/);
  assert.match(unifiedHtml, /client\.js/);

  const path = diffData.files[0]!.path;
  const summaryHtml = (state: object, extra: object = {}) => renderToStaticMarkup(React.createElement(WorktreeDiffReviewer, {
    ...baseProps, parsedFiles: [], diffData: { ...diffData, mode: 'summary', truncated: true, diff: '', files: [
      { ...diffData.files[0], additions: 3100, ...extra }, { ...diffData.files[1], deletions: 115648 },
    ] }, fileDiffStates: { [path]: state }, loadFileDiff: async () => {},
  }));
  const idle = summaryHtml({ status: 'idle' });
  assert.match(idle, /隐藏已审阅/);
  assert.match(idle, /1 个源码文件/);
  assert.match(idle, /该文件改动较大（\+3100 \/ -1）/);
  assert.match(idle, /加载此文件 Diff/);
  assert.doesNotMatch(idle, /Diff 已截断|115648/);
  assert.match(summaryHtml({ status: 'idle' }, { sizeBytes: 800_000 }), /782 KiB/);
  assert.match(summaryHtml({ status: 'loading' }), /正在加载该文件 Diff/);
  assert.match(summaryHtml({ status: 'loaded', tooLarge: true, truncated: true }), /强制加载更大范围/);
  assert.doesNotMatch(summaryHtml({ status: 'loaded', truncated: true, forced: true }), /强制加载更大范围/);
  assert.match(summaryHtml({ status: 'error', error: 'load failed' }), /load failed[\s\S]+重试/);
  assert.match(summaryHtml({ status: 'loaded', binary: true }), /二进制文件/);
  assert.match(summaryHtml({ status: 'loaded', parsed: parsedFiles[0] }), /Extract constant/);

  // Generated-only changeset surfaces one-click reveal button instead of a blank view.
  const onlyGenHtml = renderToStaticMarkup(
    React.createElement(WorktreeDiffReviewer, {
      ...baseProps,
      diffData: { ...diffData, files: [diffData.files[1]!] },
      hideGenerated: true,
    }),
  );
  assert.match(onlyGenHtml, /显示全部 1 个生成文件/);
});

test('scenario editor renders seven primary rows, removes duplicate code-review model controls, and keeps all category toggles', async () => {
  const { ScenarioRoutes } = await loadUiModule('src/ui/ScenarioRoutes.tsx');
  const { routingConfigToDraft } = await import('../src/ui/routing-editor.ts');
  const { editorStyles } = await loadUiModule('src/ui/settings-styles.tsx');
  const draft = routingConfigToDraft({version:3,scenarioRoutes:{engineering:{effort:'max'},architecture:{primary:{channel:'local',agent:'agy',model:'unknown-efforts'}},'*':{fallback:{channel:'local',agent:'codex',model:'gpt-6.2-astra'}}}});
  for (const dict of [en, zh]) {
    const html = renderToStaticMarkup(React.createElement(ScenarioRoutes, {t:makeT(dict), draft, editor:{}, disabled:false}));
    const [visible, details] = html.split('<details');
    assert.equal((visible!.match(/role="combobox"/g) ?? []).length, 20);
    assert.doesNotMatch(visible!, /dsh-first|local-first|DSH 子助手优先|DSH subagents first/);
    assert.match(visible!, /Use model default|使用模型默认强度/);
    assert.match(visible!, /global fallback model is configured|已设置全局兜底模型/);
    assert.match(visible!, /max · (saved|已保存)/);
    assert.equal(visible!.includes(dict.scenarioFill), false);
    assert.equal(visible!.includes(dict.scenarioPreviewReplace), false);
    assert.ok(visible!.includes(dict.routeRefresh));
    for (const label of [dict.routePrimary,dict.routeFallback,dict.routeEffort]) {
      assert.equal(visible!.split(`class="dtr-scenario-label">${label}</span>`).length-1,7);
    }
    assert.match(renderToStaticMarkup(editorStyles), /@container dtr-editor \(max-width: 640px\)[\s\S]*?\.dtr-scenario-label \{ display: block; \}/);

    assert.ok(details!.includes(dict.scenarioDetail));
    assert.equal((details!.match(/type="checkbox"/g) ?? []).length, 13);
    assert.match(details!, /data-category-toggle="code-review"/);
    assert.ok(details!.includes(dict.codeReviewGroupNote));
    // Global (*) + 12 non-code-review builtins = 13 rows inside details (code-review has no duplicate model row).
    assert.equal((details!.match(/class="dtr-scenario-row"/g) ?? []).length, 13);
  }
});

test('code-review exposes its only role picker on the primary row before and after binding', async () => {
  const { ScenarioRoutes } = await loadUiModule('src/ui/ScenarioRoutes.tsx');
  const { routingConfigToDraft } = await import('../src/ui/routing-editor.ts');
  const reviewer = { profileId: 'reviewer', name: 'Reviewer', revision: 1, purpose: 'Review',
    responsibilities: ['Verify'], memoryMode: 'enabled', enabled: true };
  for (const dict of [en, zh]) for (const bound of [false, true]) {
    const draft = routingConfigToDraft({ version: 3, profiles: { reviewer },
      scenarioRoutes: { 'code-review': { effort: 'high', ...(bound && { profile: 'reviewer' }) } } });
    const html = renderToStaticMarkup(React.createElement(ScenarioRoutes, { t: makeT(dict), draft, editor: {}, disabled: false }));
    const label = dict === zh ? '代码审查 · 角色' : 'Code review · Role';
    assert.equal(html.split('aria-label="' + label + '"').length - 1, 1);
    const [main, detail] = html.split('<summary>' + dict.scenarioDetail);
    assert.ok(main!.includes(label));
    assert.equal(main!.includes('data-role-profile="reviewer"'), bound);
    assert.ok(!detail!.includes(label));
  }
});

test('editing a scenario clears only an incompatible lock on a changed selection, including unknown models',async ()=>{
  const {editScenarioRule}=await loadUiModule('src/ui/ScenarioRoutes.tsx');
  const endpoint=(model:string)=>({channel:'local',agent:'codex',model});
  const supported=(e:{model:string}|undefined)=>e?.model==='strong'?['high','max']:e?.model==='light'?['low']:[];
  const original={primary:endpoint('strong'),effort:'max'};
  assert.equal(editScenarioRule(original,'primary',JSON.stringify(endpoint('light')),supported).effort,undefined);
  assert.equal(editScenarioRule(original,'primary',JSON.stringify(endpoint('unknown')),supported).effort,undefined);
  assert.equal(editScenarioRule(original,'fallback',JSON.stringify(endpoint('light')),supported).effort,'max');
  assert.equal(editScenarioRule({effort:'max'},'effort','',supported).effort,undefined);
});

test('ScenarioRoutes omits auto-recommendation buttons and shows disabled code-review badge with kept rule in en/zh', async () => {
  const { ScenarioRoutes } = await loadUiModule('src/ui/ScenarioRoutes.tsx');
  const { routingConfigToDraft } = await import('../src/ui/routing-editor.ts');
  const draft = routingConfigToDraft({
    version: 3,
    scenarioRoutes: {
      'code-review': {
        primary: { channel: 'dsh', provider: 'openai', model: 'gpt-5' },
      },
    },
    builtins: {
      'code-review': { enabled: false, binding: { mode: 'inherit' } },
    },
  });
  const enHtml = renderToStaticMarkup(React.createElement(ScenarioRoutes, { t: makeT(en), draft, editor: {}, disabled: false }));
  const zhHtml = renderToStaticMarkup(React.createElement(ScenarioRoutes, { t: makeT(zh), draft, editor: {}, disabled: false }));
  for (const [html, dict] of [[enHtml, en], [zhHtml, zh]] as const) {
    assert.equal(html.includes(dict.scenarioFill), false);
    assert.equal(html.includes(dict.scenarioPreviewReplace), false);
    assert.ok(html.includes(dict.routeRefresh));
    assert.ok(html.includes(dict.codeReviewDisabledBadge));
    assert.ok(html.includes(dict.codeReviewGroupNote));
    assert.equal(html.includes('code-review" disabled'), false);
  }
});

test('ScenarioRoutes highlights category overrides on parent groups, summary count, metadata and clear action', async () => {
  const { ScenarioRoutes, groupCategoryOverrides, hasScenarioRuleOverride } = await loadUiModule('src/ui/ScenarioRoutes.tsx');
  const { routingConfigToDraft } = await import('../src/ui/routing-editor.ts');
  assert.equal(hasScenarioRuleOverride(undefined), false);
  assert.equal(hasScenarioRuleOverride({}), false);
  assert.equal(hasScenarioRuleOverride({ effort: 'xhigh' }), true);
  const routes = {
    engineering: { primary: { channel: 'local' as const, agent: 'codex', model: 'gpt-5' } },
    deep: { fallback: { channel: 'local' as const, agent: 'agy', model: 'gemini-4-carbon' }, effort: 'xhigh' },
    'code-review': { primary: { channel: 'local' as const, agent: 'codex', model: 'gpt-5' } },
  };
  assert.deepEqual([...groupCategoryOverrides(routes, 'engineering')], ['deep']);
  assert.deepEqual([...groupCategoryOverrides(routes, 'code-review')], []);
  assert.deepEqual([...groupCategoryOverrides(routes, 'architecture')], []);

  const draft = routingConfigToDraft({ version: 3, scenarioRoutes: routes });
  const enHtml = renderToStaticMarkup(React.createElement(ScenarioRoutes, { t: makeT(en), draft, editor: {}, disabled: false }));
  const zhHtml = renderToStaticMarkup(React.createElement(ScenarioRoutes, { t: makeT(zh), draft, editor: {}, disabled: false }));
  for (const [html, groupName, catName, clearLabel] of [
    [enHtml, 'Development &amp; refactoring', 'Integrated engineering', en.scenarioClearOverride],
    [zhHtml, '开发与重构', '综合工程实施', zh.scenarioClearOverride],
  ] as const) {
    const [visible, details] = html.split('<details');
    assert.match(visible!, /data-group-overrides="deep"/);
    assert.ok(visible!.includes(catName));
    assert.match(details!, /data-detail-overrides="1"/);
    assert.ok(details!.includes('<code>deep</code>'));
    assert.ok(details!.includes(groupName));
    assert.match(details!, /data-clear-override="deep"/);
    assert.ok(details!.includes(clearLabel));
  }
});

test('concurrent AGY surfaces share the initial read without EventSource, including remount during the grace period', async () => {
  const { createStatusStore, isValidSnapshot } = await import('../src/ui/store/agy/status-store.ts');
  let reads = 0;
  const store = createStatusStore({
    createEventSource: () => null,
    fetchStatus: async () => {
      reads++;
      const snapshot = { updatedAt: 42, accounts: [], sessions: [] };
      assert.ok(isValidSnapshot(snapshot));
      return snapshot;
    },
  });
  try {
    store.subscribe(() => {})();
    const detach = store.subscribe(() => {});
    const second = store.subscribe(() => {});
    await Promise.resolve();
    assert.equal(reads, 1);
    assert.equal(store.getSnapshot().status?.updatedAt, 42);
    detach();
    second();
  } finally { store.dispose(); }
});
