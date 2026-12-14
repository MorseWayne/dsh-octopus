import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseUnifiedDiff } from '../src/core/diff-annotations.ts';
import { en, zh, type Translate } from '../src/ui/settings-copy.ts';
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
const require = createRequire(import.meta.url);
const uiBundles = new Map<string, Promise<string>>();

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
  const entry = join(rootDir, relPath);
  let bundle = uiBundles.get(entry);
  if (!bundle) {
    bundle = build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'browser',
      target: 'es2022',
      external: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom'],
    }).then(result => result.outputFiles[0]!.text);
    uiBundles.set(entry, bundle);
  }
  const code = await bundle;
  const mod = { exports: {} as Record<string, any> };
  runInNewContext(`(function(require, module, exports){${code}\n})`, { URL, console, setTimeout, clearTimeout })(
    require,
    mod,
    mod.exports,
  );
  return mod.exports;
}

const makeT = (dict: typeof en | typeof zh): Translate => ((key, params) => {
  let text = dict[key];
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      text = text.replaceAll(`{${k}}`, String(v));
    }
  }
  return text;
}) as Translate;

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
    mergeStrategy: 'merge' as const,
    onMergeStrategyChange() {},
    commitMessage: '',
    onCommitMessageChange() {},
    busyAction: null,
    feedback: { tone: 'error' as const, text: 'Merge conflict in demo.ts', conflict: true },
    onMerge: async () => {},
    onDiscard: async () => {},
    onResolveConflict: async () => {},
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

  for (const [source, label] of [[['src/demo.ts'], '1 个源文件存在冲突'], [[], '仅需重新生成构建产物']] as const) {
    const html = renderToStaticMarkup(React.createElement(WorktreeDiffReviewer, {
      ...baseProps, confirmAction: 'merge', feedback: null,
      preflight: { status: 'conflict', conflicts: { source, generated: ['dist/output.js'], onlyGenerated: !source.length } },
    }));
    assert.match(html, new RegExp(label));
    assert.match(html, /<details><summary>1 个生成产物<\/summary>.*dist\/output.js/);
  }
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

test('scenario editor renders seven primary rows, folds benchmarks on demand, removes duplicate code-review model controls, and keeps all category toggles', async () => {
  const { ScenarioRoutes } = await loadUiModule('src/ui/ScenarioRoutes.tsx');
  const { routingConfigToDraft } = await import('../src/ui/routing-editor.ts');
  const { editorStyles } = await loadUiModule('src/ui/settings-styles.tsx');
  const draft = routingConfigToDraft({version:3,scenarioRoutes:{engineering:{effort:'max'},architecture:{primary:{channel:'local',agent:'agy',model:'unknown-efforts'}},'*':{fallback:{channel:'local',agent:'codex',model:'gpt-6.2-astra'}}}});
  for (const dict of [en, zh]) {
    const html = renderToStaticMarkup(React.createElement(ScenarioRoutes, {t:makeT(dict), draft, editor:{}, disabled:false}));
    const [visible, details] = html.split('<details');
    assert.equal((visible!.match(/role="combobox"/g) ?? []).length, 20);
    assert.doesNotMatch(visible!, /dsh-first|local-first|DSH 子助手优先|DSH subagents first/);
    assert.match(visible!, /aria-expanded="false"[^>]*>(?:Expand benchmarks|展开跑分)/);
    assert.match(visible!, /Use model default|使用模型默认强度/);
    assert.match(visible!, /global fallback model is configured|已设置全局兜底模型/);
    assert.match(visible!, /max · (saved|已保存)/);
    assert.ok(visible!.includes(dict.scenarioFill));
    assert.ok(visible!.includes(dict.scenarioPreviewReplace));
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

test('benchmark board shows source-specific controls, aligned score bars and account-eligible combinations', async () => {
  const {BenchmarkBoard}=await loadUiModule('src/ui/BenchmarkBoard.tsx');
  const id='gpt-6.2-astra';
  const date='2026-11-01T00:00:00.000Z';
  const mkRow=(suite:string,effort:string,score:number)=>({suite,agent:'codex',model:id,effort,score,samples:132,url:'https://example.test/data',cost:2});
  const local=[{id:'codex',enabled:true,available:true,models:[{id,efforts:['high','max']},{id:'gpt-6.2-sol',efforts:['low']}],
    accounts:[{accountId:'usable',modelsComplete:true,signedIn:true,models:[id],modelEfforts:{[id]:['high']},quotaState:'ok'},
      {accountId:'exhausted',signedIn:true,quotaState:'exhausted'}]}];
  const render=(snapshot:unknown)=>renderToStaticMarkup(React.createElement(BenchmarkBoard,{locale:'en',local,disabled:false,
    recommendations:{engineering:{primary:{endpoint:{channel:'local',agent:'codex',model:id},effort:'high',basis:'insufficient'}}},
    source:{snapshot,load:async()=>{},error:''}}));
  const cold=render({terminal:{rows:[]},frontier:{rows:[]}});
  assert.doesNotMatch(cold,/Untested/);
  assert.match(cold,/No data loaded/);
  const html=render({terminal:{fetchedAt:date,skipped:1,rows:[mkRow('terminal','high',61)]},
    frontier:{fetchedAt:date,rows:[mkRow('frontier','high',43),mkRow('frontier','max',99)]}});
  assert.match(html,/aria-label="Refresh Terminal-Bench 4.1.0"/);
  assert.match(html,/aria-label="Refresh FrontierCode 2.0 · main"/);
  assert.match(html,/Unattributable records skipped: 1/);
  assert.match(html,/fewer than two comparable/);
  assert.match(html,/gpt-6.2-astra \(high\)/);
  assert.equal((html.match(/<meter /g) ?? []).length,2);
  assert.match(html,/61.0%/);
  assert.match(html,/43.0%/);
  assert.doesNotMatch(html,/99.0%|gpt-6.2-sol/);
});

test('benchmark board surfaces backend preview coverage, distinguishes comparison from fallback, and stays truthful in zh and en', async () => {
  const { BenchmarkBoard } = await loadUiModule('src/ui/BenchmarkBoard.tsx');
  const date = '2026-12-10T10:45:00.000Z';
  const local = [
    { id: 'codex', label: 'Codex CLI', enabled: true, available: true, models: [
      { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', efforts: ['high', 'xhigh'] },
      { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ['high'] },
    ], probedAt: 1 },
    { id: 'agy', label: 'Antigravity (AGY)', enabled: true, available: true, models: [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', efforts: ['high'] },
      { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'high'] },
    ], probedAt: 1 },
  ];
  const snapshot = {
    terminal: {
      fetchedAt: date,
      rows: [
        { suite: 'terminal', agent: 'agy', model: 'gemini-4-neon', effort: 'xhigh', score: 61.2, samples: 89, ci: 3.4, cost: 18.5, agentVersion: '2.1', date: '2026-12-09', url: 'https://example.test/tb-neon' },
        { suite: 'terminal', agent: 'claude-code', model: 'claude-opus-5-5', effort: 'high', score: 70.4, samples: 89, url: 'https://example.test/tb-cc-opus' },
      ],
    },
    frontier: {
      fetchedAt: date,
      rows: [
        { suite: 'frontier', agent: 'agy', model: 'gemini-4-neon', effort: 'high', score: 46.2, samples: 132, cost: 4.382, url: 'https://example.test/fc-neon-high' },
        { suite: 'frontier', agent: 'agy', model: 'gemini-4-neon', effort: 'low', score: 24.5, samples: 132, cost: 1.1, url: 'https://example.test/fc-neon-low' },
        { suite: 'frontier', agent: 'codex', model: 'gpt-6.2-astra', effort: 'high', score: 43.6, samples: 132, cost: 3.2, url: 'https://example.test/fc-astra' },
        { suite: 'frontier', agent: 'codex', model: 'gpt-6.2-sol', effort: 'high', score: 39.7, samples: 132, cost: 1.9, url: 'https://example.test/fc-sol' },
        { suite: 'frontier', agent: 'claude-code', model: 'claude-opus-5-5', effort: 'high', score: 36.3, samples: 132, cost: 2.423, url: 'https://example.test/fc-cc-opus' },
      ],
    },
  };
  const recommendations = {
    engineering: {
      primary: {
        endpoint: { channel: 'local', agent: 'agy', model: 'gemini-4-neon' },
        effort: 'high',
        basis: 'benchmark',
        comparison: 'FrontierCode 2.0 · main · agy/gemini-4-neon (high) 46.2% / codex/gpt-6.2-astra (high) 43.6%',
        benchmarkCoverage: { suite: 'frontier', matched: 3, eligible: 4 },
      },
      fallback: {
        endpoint: { channel: 'local', agent: 'codex', model: 'gpt-6.2-sol' },
        effort: 'high',
        basis: 'preset',
      },
    },
    'writing-creative': {
      primary: {
        endpoint: { channel: 'local', agent: 'agy', model: 'gemini-4-neon' },
        effort: 'high',
        basis: 'uncovered',
      },
    },
    architecture: {
      blocked: 'Waiting for local discovery',
    },
    'code-review': {
      primary: {
        endpoint: { channel: 'dsh', provider: 'openai', model: 'gpt-6.2-astra' },
        effort: 'high',
        basis: 'dsh',
      },
    },
  };
  const source = { snapshot, load: async () => {}, error: '' };

  const zhHtml = renderToStaticMarkup(React.createElement(BenchmarkBoard, { locale: 'zh', local, recommendations, source, disabled: false }));
  assert.match(zhHtml, /不代表本机成功率或订阅账单/);
  assert.match(zhHtml, /FrontierCode 2\.0 · main：4 个就绪组合，3 个有同档成绩/);
  assert.match(zhHtml, /实测前两名（不一定是首选和备选）/);
  assert.match(zhHtml, /场景预设顺序/);
  assert.match(zhHtml, /2 条记录/);
  assert.match(zhHtml, /5 条记录/);
  // Missing target effort shows alternate same-agent effort without borrowing it as a meter bar.
  assert.match(zhHtml, /high 无记录；xhigh 61\.2%/);
  assert.match(zhHtml, /同代理其他档位，不作为本档成绩/);
  assert.equal((zhHtml.match(/<meter /g) ?? []).length, 3);
  // Extra effort (24.5%) and same-model peer agent (claude-code 36.3% / 70.4%) stay folded by default.
  assert.match(zhHtml, /data-drawer="extra-efforts"[\s\S]*?aria-expanded="false"/);
  assert.match(zhHtml, /data-drawer="peer-agents"[\s\S]*?aria-expanded="false"/);
  assert.doesNotMatch(zhHtml, /24\.5%|36\.3%|70\.4%|claude-code/);
  // Recommended primary precedes fallback ahead of unmeasured local entry inside tbody.
  const tbody = zhHtml.split('<tbody>')[1] ?? '';
  assert.ok(tbody.indexOf('gemini-4-neon') < tbody.indexOf('gpt-6.2-sol'));
  assert.ok(tbody.indexOf('gpt-6.2-sol') < tbody.indexOf('gpt-6.2-astra'));
  assert.ok(tbody.indexOf('gpt-6.2-astra') < tbody.indexOf('claude-opus-5-5'));
  // Provenance links, sample count, CI label, cost and unit preserved.
  assert.match(zhHtml, /href="https:\/\/example\.test\/fc-neon-high"[^>]*>获取于 2026-12-10<\/a> · \$4\.382 每题/);
  assert.match(zhHtml, /n=132 · 误差未公布/);

  // English coverage + public reference mode clearly distinguished and reveals published cross-agent rows.
  const enHtml = renderToStaticMarkup(React.createElement(BenchmarkBoard, { locale: 'en', local, recommendations, source, disabled: false }));
  assert.match(enHtml, /not your local success rate or subscription bill/);
  assert.match(enHtml, /FrontierCode 2\.0 · main: 4 ready combinations, 3 with exact-effort scores/);
  assert.match(enHtml, /Top two measured scores \(not necessarily the primary and fallback\)/);
  assert.match(enHtml, /No high record; xhigh 61\.2%/);
  assert.match(enHtml, /data-scope="local"/);

  const publicHtml = renderToStaticMarkup(React.createElement(BenchmarkBoard, {
    locale: 'en', local, recommendations, source, disabled: false, initialLocalOnly: false,
  }));
  assert.match(publicHtml, /data-scope="public"/);
  assert.match(publicHtml, /Public reference view/);
  assert.match(publicHtml, /claude-code/);
  assert.match(publicHtml, /36\.3%/);
  assert.match(publicHtml, /70\.4%/);
  const closeHtml = renderToStaticMarkup(React.createElement(BenchmarkBoard, {
    locale:'zh', local, source, disabled:false, recommendations:{engineering:{primary:{
      endpoint:{channel:'local',agent:'agy',model:'claude-opus-5-5'}, effort:'high',basis:'close',comparison:'A 80% / B 79%'}}},
  }));
  assert.match(closeHtml,/实测前两名分差不足，仍按预设选择/);
  assert.doesNotMatch(closeHtml,/说明主推荐分差/);

  // Uncovered, blocked, DSH preset, and all-scenarios preview states.
  const uncovered = renderToStaticMarkup(React.createElement(BenchmarkBoard, {
    locale: 'zh', local, recommendations, source, disabled: false, initialGroup: 'writing-creative',
  }));
  assert.match(uncovered, /评测未覆盖/);
  assert.match(uncovered, /两项评测均未覆盖此类别与工作类型/);

  const blocked = renderToStaticMarkup(React.createElement(BenchmarkBoard, {
    locale: 'en', local, recommendations, source, disabled: false, initialGroup: 'architecture',
  }));
  assert.match(blocked, /Preflight stopped/);
  assert.match(blocked, /Waiting for local discovery/);
  assert.doesNotMatch(blocked, /data-slot="primary"/);

  const dsh = renderToStaticMarkup(React.createElement(BenchmarkBoard, {
    locale: 'en', local, recommendations, source, disabled: false, initialGroup: 'code-review',
  }));
  assert.match(dsh, /DSH · openai/);
  assert.match(dsh, /CLI scores apply only to tested harnesses, not DSH/);

  const allView = renderToStaticMarkup(React.createElement(BenchmarkBoard, {
    locale: 'zh', local, recommendations, source, disabled: false, initialGroup: 'all',
  }));
  assert.match(allView, /当前查看全部场景/);
});

test('benchmark source state preserves stale cache on refresh failure and isolates missing vs empty vs error cells', async () => {
  const {
    benchmarkSourceReducer,
    buildBenchmarkBoardModel,
    createInitialBenchmarkState,
    mergeBenchmarkSnapshot,
    safeExternalUrl,
  } = await import('../src/ui/benchmark-board-model.ts');
  const { BenchmarkBoard } = await loadUiModule('src/ui/BenchmarkBoard.tsx');

  const fetchedAt = '2026-12-10T10:00:00.000Z';
  const tbRow = { suite: 'terminal' as const, agent: 'codex', model: 'gpt-6.2-astra', effort: 'high', score: 58.4, samples: 89, ci: 2.1, cost: 12.4, url: 'https://example.test/tb' };
  const fcRow = { suite: 'frontier' as const, agent: 'codex', model: 'gpt-6.2-astra', effort: 'high', score: 43.6, samples: 132, cost: 3.1, url: 'https://example.test/fc' };

  const failedHost = benchmarkSourceReducer(createInitialBenchmarkState(),{type:'failure',scope:'cache',message:'HTTP 404'});
  const recovered = benchmarkSourceReducer(failedHost,{type:'success',scope:'frontier',snapshot:{terminal:{rows:[]},frontier:{fetchedAt,rows:[fcRow]}}});
  assert.equal(recovered.cacheError,undefined);
  assert.equal(recovered.error,'');

  let state = createInitialBenchmarkState();
  state = benchmarkSourceReducer(state, { type: 'start', scope: 'cache' });
  state = benchmarkSourceReducer(state, { type: 'success', scope: 'cache', snapshot: { terminal: { fetchedAt, rows: [tbRow] }, frontier: { rows: [] } } });
  state = benchmarkSourceReducer(state, { type: 'finish' });
  // Failed refresh of terminal keeps cached rows & marks only terminal in sourceErrors.
  state = benchmarkSourceReducer(state, { type: 'start', scope: 'terminal' });
  state = benchmarkSourceReducer(state, { type: 'failure', scope: 'terminal', message: 'HTTP 502' });
  state = benchmarkSourceReducer(state, { type: 'finish' });
  assert.equal(state.snapshot.terminal.rows.length, 1);
  assert.equal(state.snapshot.terminal.fetchedAt, fetchedAt);
  assert.equal(state.sourceErrors.terminal, 'HTTP 502');
  // Successful refresh of frontier does not clear terminal's independent error.
  state = benchmarkSourceReducer(state, { type: 'start', scope: 'frontier' });
  state = benchmarkSourceReducer(state, { type: 'success', scope: 'frontier', snapshot: { terminal: state.snapshot.terminal, frontier: { fetchedAt, rows: [fcRow] } } });
  state = benchmarkSourceReducer(state, { type: 'finish' });
  assert.equal(state.sourceErrors.terminal, 'HTTP 502');
  assert.equal(state.sourceErrors.frontier, undefined);
  assert.equal(state.snapshot.frontier.rows.length, 1);

  // Server error payload omitting rows still keeps previous cached snapshot.
  const merged = mergeBenchmarkSnapshot(state.snapshot, {
    terminal: { rows: [], error: 'Upstream timeout' },
    frontier: state.snapshot.frontier,
  });
  assert.equal(merged.terminal.rows.length, 1);
  assert.equal(merged.terminal.fetchedAt, fetchedAt);
  assert.equal(merged.terminal.error, 'Upstream timeout');

  const local = [{ id: 'codex', label: 'Codex', enabled: true, available: true, models: [{ id: 'gpt-6.2-astra', label: 'Astra', efforts: ['high'] }], probedAt: 1 }];
  const coldPublic = buildBenchmarkBoardModel({group:'engineering',localOnly:false,local,source:createInitialBenchmarkState()});
  assert.equal(coldPublic.localCount,1);
  assert.equal(coldPublic.publicCount,0);
  assert.equal(coldPublic.primaryRows.length,0);
  const staleHtml = renderToStaticMarkup(React.createElement(BenchmarkBoard, {
    locale: 'zh',
    local,
    recommendations: {},
    disabled: false,
    source: { ...state, load: async () => {} },
  }));
  assert.match(staleHtml, /data-suite="terminal" data-state="stale-error"/);
  assert.match(staleHtml, /刷新失败，保留旧缓存/);
  assert.match(staleHtml, /HTTP 502/);
  assert.match(staleHtml, /aria-label="重试 Terminal-Bench 4\.1\.0"/);
  assert.match(staleHtml, /58\.4%/);
  assert.match(staleHtml, /data-suite="frontier" data-state="loaded"/);

  // Cold failed load (no cache) reports Load failed with distinct Retry label rather than Untested or No data loaded.
  const failedCold = renderToStaticMarkup(React.createElement(BenchmarkBoard, {
    locale: 'en',
    local,
    recommendations: {},
    disabled: false,
    source: { snapshot: { terminal: { rows: [], error: 'DNS failure' }, frontier: { rows: [] } }, error: '', load: async () => {} },
  }));
  assert.match(failedCold, /data-suite="terminal" data-state="error"/);
  assert.match(failedCold, /aria-label="Retry Terminal-Bench 4\.1\.0"/);
  assert.match(failedCold, /data-kind="error"[\s\S]*?Load failed/);
  assert.match(failedCold, /data-suite="frontier" data-state="empty"/);
  assert.match(failedCold, /data-kind="not-loaded"[\s\S]*?No data loaded/);
  assert.doesNotMatch(failedCold, /Untested/);

  // Same-date conflict is flagged instead of picking one row, cross-agent records never leak into otherEfforts, and unsafe URLs are dropped.
  const model = buildBenchmarkBoardModel({
    group: 'engineering',
    localOnly: true,
    local: [
      { id: 'codex', label: 'Codex', enabled: true, available: true, models: [{ id: 'gpt-6.2-astra', label: 'Astra', efforts: ['low', 'high'] }], probedAt: 1 },
      { id: 'agy', label: 'AGY', enabled: true, available: true, models: [{ id: 'claude-opus-5-5', label: 'Opus', efforts: ['high'] }], probedAt: 1 },
    ],
    source: {
      error: '',
      snapshot: {
        terminal: {
          fetchedAt,
          rows: [
            { ...tbRow, date: '2026-12-09', score: 50 },
            { ...tbRow, date: '2026-12-09', score: 62 },
            { suite: 'terminal', agent: 'claude-code', model: 'claude-opus-5-5', effort: 'high', score: 88, samples: 89, agentVersion: '1.0', url: 'https://example.test/peer' },
          ],
        },
        frontier: {
          fetchedAt,
          rows: [{ ...fcRow, effort: 'low', score: 29, agentVersion: '0.9' }],
        },
      },
    },
  });
  const codexRow = model.primaryRows.find(r => r.agent === 'codex')!;
  const agyOpusRow = model.primaryRows.find(r => r.agent === 'agy')!;
  assert.equal(codexRow.cells.terminal.kind, 'conflict');
  assert.equal(codexRow.cells.frontier.kind, 'missing');
  assert.equal(codexRow.cells.frontier.nearestOther?.effort, 'low');
  assert.equal(codexRow.cells.frontier.nearestOther?.readyOnAccount, true);
  assert.equal(agyOpusRow.cells.terminal.kind, 'missing');
  assert.deepEqual(agyOpusRow.cells.terminal.otherEfforts, []);
  assert.equal(model.extraEffortRows.length, 1);
  assert.equal(model.peerAgentRows.length, 1);
  assert.equal(model.peerAgentRows[0]?.cells.terminal.kind, 'exact');
  assert.equal(model.peerAgentRows[0]?.cells.terminal.row.agentVersion, '1.0');
  assert.equal(safeExternalUrl('https://example.test/ok'), 'https://example.test/ok');
  assert.equal(safeExternalUrl('javascript:alert(1)'), undefined);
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

test('ScenarioRoutes shows fill + preview replace buttons, disabled code-review badge with kept rule, and foldable BenchmarkBoard in en/zh', async () => {
  const { ScenarioRoutes } = await loadUiModule('src/ui/ScenarioRoutes.tsx');
  const { BenchmarkBoard } = await loadUiModule('src/ui/BenchmarkBoard.tsx');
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
    assert.ok(html.includes(dict.scenarioFill));
    assert.ok(html.includes(dict.scenarioPreviewReplace));
    assert.ok(html.includes(dict.codeReviewDisabledBadge));
    assert.ok(html.includes(dict.codeReviewGroupNote));
    assert.equal(html.includes('code-review" disabled'), false);
  }
  const source = {
    status: 'ready' as const,
    snapshot: {
      terminal: { rows: [] },
      frontier: { rows: [] },
    },
    refreshing: false,
    stale: false,
  };
  const foldedZh = renderToStaticMarkup(React.createElement(BenchmarkBoard, { locale: 'zh', local: [], recommendations: {}, source, disabled: false, collapsible: true }));
  const expandedZh = renderToStaticMarkup(React.createElement(BenchmarkBoard, { locale: 'zh', local: [], recommendations: {}, source, disabled: false, collapsible: true, initialExpanded: true }));
  const foldedEn = renderToStaticMarkup(React.createElement(BenchmarkBoard, { locale: 'en', local: [], recommendations: {}, source, disabled: false, collapsible: true }));
  assert.ok(foldedZh.includes(zh.benchmarkFoldTitle));
  assert.ok(foldedZh.includes(zh.benchmarkToggleExpand));
  assert.ok(foldedZh.includes('aria-expanded="false"'));
  assert.ok(expandedZh.includes(zh.benchmarkToggleCollapse));
  assert.ok(expandedZh.includes('aria-expanded="true"'));
  assert.ok(foldedEn.includes(en.benchmarkFoldTitle.replace('&', '&amp;')));
  assert.ok(foldedEn.includes(en.benchmarkToggleExpand));
});

test('concurrent AGY surfaces share the initial read without EventSource, including remount during the grace period', async () => {
  const { createStatusStore, isValidSnapshot } = await import('../src/ui/agy/status-store.ts');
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
