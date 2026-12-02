import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ATLAS_FAMILIES, ATLAS_MODELS, SUBSCRIPTION_PLANS, type AtlasModel } from '../src/core/capability-atlas.ts';
import { BUILTIN_IDS, BUILTINS } from '../src/core/categories.ts';
import { indexCatalog } from '../src/ui/catalog-index.ts';
import { atlasEn, atlasZh, formatAtlasCopy } from '../src/ui/capability-atlas-copy.ts';
import {
  availableAtlasFamilies,
  availableAtlasSubscriptions,
  availableAtlasSuites,
  availableAtlasTasks,
  buildSuiteComparison,
  countSubscriptionsForContext,
  countTasksForContext,
  DEFAULT_ATLAS_FILTERS,
  failedMappedProviders,
  filterAtlasModels,
  formatContextWindow,
  formatScore,
  formatTaskLabel,
  groupModelMeasurements,
  isFilterActive,
  resolveEffortProfile,
  resolveModelConnection,
  resolveRouteStatus,
  safeExternalUrl,
  selectActiveModel,
  summarizeConnectionCounts,
} from '../src/ui/capability-atlas-view.ts';

function sampleModel(overrides: Partial<AtlasModel> = {}): AtlasModel {
  return {
    id: 'test-model',
    label: 'Test Model',
    family: 'GPT',
    stage: 'stable',
    tasks: ['debugging', 'backend-data'],
    image: true,
    context: 512_000,
    efforts: ['low', 'high'],
    source: 'https://example.com/models/test',
    updated: '2026-12-01',
    routes: [{ provider: 'openai', model: 'test-model' }],
    measurements: [{ suite: 'Suite A', effort: 'high', score: 61.5 }],
    notes: { en: 'Test note', zh: '测试说明' },
    ...overrides,
  };
}

test('atlas copy has complete en/zh keys, matching placeholders, and non-retirement wording', () => {
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
  const enKeys = Object.keys(atlasEn) as (keyof typeof atlasEn)[];
  const zhKeys = Object.keys(atlasZh) as (keyof typeof atlasZh)[];
  assert.deepEqual([...zhKeys].sort(), [...enKeys].sort());

  for (const key of enKeys) {
    assert.ok(typeof atlasEn[key] === 'string' && atlasEn[key].length > 0, `empty en copy for ${key}`);
    assert.ok(typeof atlasZh[key] === 'string' && atlasZh[key].length > 0, `empty zh copy for ${key}`);
    assert.deepEqual(placeholders(atlasZh[key]), placeholders(atlasEn[key]), `placeholder mismatch for ${key}`);
  }

  assert.equal(formatAtlasCopy('en', 'showingCount', { shown: 3, total: 9 }), 'Showing 3 of 9 models');
  assert.equal(formatAtlasCopy('zh', 'showingCount', { shown: 3, total: 9 }), '显示 3 / 9 个型号');
  assert.equal(formatAtlasCopy('en', 'showingCount', { shown: 3 }), 'Showing 3 of {total} models');

  assert.doesNotMatch(atlasEn.statusNotConnected, /retire|deprecat/i);
  assert.doesNotMatch(atlasZh.statusNotConnected, /退役|下线|停用/);
  assert.match(atlasEn.statusNotConnectedHint, /does not mean the model is retired/i);
  assert.match(atlasZh.statusNotConnectedHint, /不代表该模型已退役/);

  // Documented image: true means text + image, never image-only.
  assert.match(atlasEn.imageSupportedShort, /text/i);
  assert.match(atlasEn.imageSupportedShort, /image/i);
  assert.match(atlasZh.imageSupportedShort, /文本/);
  assert.match(atlasZh.imageSupportedShort, /图像/);
  assert.match(atlasEn.imageSupportedDetail, /text/i);
  assert.match(atlasEn.imageSupportedDetail, /image/i);
  assert.match(atlasZh.imageSupportedDetail, /文本/);
  assert.match(atlasZh.imageSupportedDetail, /图像/);

  // Unknown specs must be marked unverified, never mislabeled unsupported or inferred from benchmarks/routes.
  assert.match(atlasEn.specUnverified, /unverified/i);
  assert.match(atlasZh.specUnverified, /未核实/);
  assert.match(atlasEn.imageUnverifiedDetail, /unverified/i);
  assert.match(atlasZh.imageUnverifiedDetail, /未核实/);
  assert.match(atlasZh.imageUnverifiedDetail, /不代表不支持/);
  assert.match(atlasEn.effortsUnverifiedDetail, /unverified/i);
  assert.match(atlasZh.effortsUnverifiedDetail, /未核实/);
  assert.match(atlasZh.effortsUnverifiedDetail, /公开评测|宿主渠道/);
  assert.notEqual(atlasEn.specProductEfforts, atlasEn.specBenchmarkedEfforts);
  assert.notEqual(atlasZh.specProductEfforts, atlasZh.specBenchmarkedEfforts);
});

test('filters separate family, subscription channel, built-in task categories, and strict documented image support', () => {
  assert.equal(isFilterActive(DEFAULT_ATLAS_FILTERS), false);
  assert.equal(filterAtlasModels(ATLAS_MODELS, DEFAULT_ATLAS_FILTERS).length, ATLAS_MODELS.length);

  const families = availableAtlasFamilies(ATLAS_MODELS);
  assert.deepEqual(families, ATLAS_FAMILIES);
  const totalByFamily = families.reduce((sum, family) => {
    const subset = filterAtlasModels(ATLAS_MODELS, { ...DEFAULT_ATLAS_FILTERS, family });
    assert.ok(subset.length > 0, `expected models for ${family}`);
    assert.ok(subset.every(m => m.family === family));
    return sum + subset.length;
  }, 0);
  assert.equal(totalByFamily, ATLAS_MODELS.length);

  const gptOnly = filterAtlasModels(ATLAS_MODELS, { ...DEFAULT_ATLAS_FILTERS, family: 'GPT' });

  const subscriptions = availableAtlasSubscriptions(ATLAS_MODELS);
  assert.deepEqual(subscriptions, SUBSCRIPTION_PLANS);
  const subCounts = countSubscriptionsForContext(ATLAS_MODELS, DEFAULT_ATLAS_FILTERS, subscriptions);
  for (const plan of subscriptions) {
    const matched = filterAtlasModels(ATLAS_MODELS, { ...DEFAULT_ATLAS_FILTERS, subscription: plan });
    assert.ok(matched.length > 0, `expected models for subscription ${plan}`);
    assert.equal(subCounts.get(plan), matched.length);
  }
  assert.equal(isFilterActive({ ...DEFAULT_ATLAS_FILTERS, subscription: 'claude-subscription' }), true);

  const frontend = filterAtlasModels(ATLAS_MODELS, { ...DEFAULT_ATLAS_FILTERS, task: 'frontend-engineering' });
  assert.ok(frontend.length > 0);
  assert.ok(frontend.every(m => m.tasks.includes('frontend-engineering')));

  // Strict image === true check: null (unknown) and false must both be excluded.
  const synthetic: readonly AtlasModel[] = [
    sampleModel({ id: 'img-yes', image: true }),
    sampleModel({ id: 'img-no', image: false }),
    sampleModel({ id: 'img-unknown', image: null }),
  ];
  assert.deepEqual(
    filterAtlasModels(synthetic, { ...DEFAULT_ATLAS_FILTERS, imageOnly: true }).map(m => m.id),
    ['img-yes'],
  );

  // In bundled ATLAS_MODELS, imageOnly must match strictly image === true entries (e.g. text-only GLM-5.3 excluded).
  const glmImage = filterAtlasModels(ATLAS_MODELS, { family: 'GLM', task: 'all', imageOnly: true });
  assert.equal(glmImage.some(m => m.id === 'glm-5.3'), false);
  assert.equal(glmImage.some(m => m.id === 'glm-5.3-flash'), true);
  const gptWithImage = filterAtlasModels(ATLAS_MODELS, { family: 'GPT', task: 'all', imageOnly: true });
  assert.equal(gptWithImage.length, gptOnly.filter(m => m.image === true).length);
  assert.ok(gptWithImage.every(m => m.image === true));

  const tasks = availableAtlasTasks(ATLAS_MODELS);
  const builtinIndices = tasks
    .filter(id => (BUILTIN_IDS as readonly string[]).includes(id))
    .map(id => (BUILTIN_IDS as readonly string[]).indexOf(id));
  assert.deepEqual(builtinIndices, [...builtinIndices].sort((a, b) => a - b));

  const taskCounts = countTasksForContext(ATLAS_MODELS, { family: 'GPT', imageOnly: false }, tasks);
  assert.equal(
    taskCounts.get('backend-data'),
    gptOnly.filter(m => m.tasks.includes('backend-data')).length,
  );
  assert.equal(isFilterActive({ family: 'all', task: 'all', imageOnly: true }), true);
});

test('same-suite comparison isolates one suite, keeps efforts distinct, and never zero-fills missing scores', () => {
  const suites = availableAtlasSuites(ATLAS_MODELS);
  assert.ok(suites.includes('FrontierCode-AA 2.0'));
  assert.ok(suites.includes('Terminal-Bench 4.1'));
  assert.ok(suites.includes('AA Intelligence Index v5.0.2'));

  const terminal = buildSuiteComparison(ATLAS_MODELS, 'Terminal-Bench 4.1');
  assert.equal(terminal.scaleMax, 100);
  assert.ok(terminal.measured.length > 0);
  assert.ok(terminal.unmeasured.length > 0);

  // Multiple efforts on gpt-6.2-astra remain separate entries, never averaged.
  const astraRows = terminal.measured.filter(r => r.model.id === 'gpt-6.2-astra');
  assert.deepEqual(astraRows.map(r => r.effort), ['xhigh', 'max', 'high', 'medium', 'low']);
  assert.ok(astraRows[0]!.score > astraRows[1]!.score);

  // Sorted descending by score within the single suite.
  for (let i = 1; i < terminal.measured.length; i++) {
    assert.ok(terminal.measured[i - 1]!.score >= terminal.measured[i]!.score);
  }

  // Models without a figure in this suite stay in unmeasured and never appear as 0 in measured.
  assert.ok(terminal.unmeasured.some(m => m.id === 'gemini-4-argon'));
  assert.ok(terminal.unmeasured.some(m => m.id === 'gpt-6.1-sol'));
  assert.equal(terminal.measured.some(r => r.model.id === 'gemini-4-argon'), false);
  assert.equal(terminal.measured.some(r => r.model.id === 'gpt-6.1-sol'), false);

  // Non-100 scale and invalid scores are handled cleanly without zero-filling.
  const customModels: readonly AtlasModel[] = [
    sampleModel({
      id: 'elo-high',
      measurements: [
        { suite: 'Elo Arena', effort: 'high', score: 1400 },
        { suite: 'Other Suite', effort: 'high', score: 9999 },
      ],
    }),
    sampleModel({
      id: 'elo-mid',
      measurements: [{ suite: 'Elo Arena', effort: 'high', score: 700 }],
    }),
    sampleModel({
      id: 'elo-missing',
      measurements: [
        { suite: 'Other Suite', effort: 'high', score: 95 },
        { suite: 'Elo Arena', effort: 'high', score: Number.NaN },
      ],
    }),
  ];
  const elo = buildSuiteComparison(customModels, 'Elo Arena');
  assert.equal(elo.scaleMax, 1400);
  assert.deepEqual(elo.measured.map(r => [r.model.id, r.score, r.barPct]), [
    ['elo-high', 1400, 100],
    ['elo-mid', 700, 50],
  ]);
  assert.deepEqual(elo.unmeasured.map(m => m.id), ['elo-missing']);

  const grouped = groupModelMeasurements(ATLAS_MODELS.find(m => m.id === 'gpt-6.2-astra')!);
  assert.deepEqual(grouped.map(g => g.suite), ['FrontierCode-AA 2.0', 'Terminal-Bench 4.1', 'AA Intelligence Index v5.0.2']);
  assert.equal(grouped[0]!.entries.length, 5);
});

test('effort profile distinguishes product-supported efforts, benchmarked efforts, Gemini 2.5 no-named levels, and unverified specs', () => {
  const neon = ATLAS_MODELS.find(m => m.id === 'gemini-4-neon')!;
  const argon = ATLAS_MODELS.find(m => m.id === 'gemini-4-argon')!;
  const flashLite25 = ATLAS_MODELS.find(m => m.id === 'gemini-2.5-flash-lite')!;
  const pro25 = ATLAS_MODELS.find(m => m.id === 'gemini-2.5-pro')!;
  const astra = ATLAS_MODELS.find(m => m.id === 'gpt-6.2-astra')!;
  const sol61 = ATLAS_MODELS.find(m => m.id === 'gpt-6.1-sol')!;
  const terra = ATLAS_MODELS.find(m => m.id === 'gpt-6.1-terra')!;
  const glm53 = ATLAS_MODELS.find(m => m.id === 'glm-5.3')!;
  const haiku45 = ATLAS_MODELS.find(m => m.id === 'claude-haiku-4-5')!;

  assert.deepEqual(resolveEffortProfile(neon), {
    productKind: 'verified',
    productEfforts: ['low', 'medium', 'high', 'xhigh'],
    benchmarkedEfforts: ['xhigh', 'high', 'medium', 'low'],
  });

  // GPT 6.2 Astra: 5 verified product levels, all 5 benchmarked, plus effortSource reference.
  assert.deepEqual(resolveEffortProfile(astra), {
    productKind: 'verified',
    productEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    benchmarkedEfforts: ['max', 'xhigh', 'high', 'medium', 'low'],
  });
  assert.ok(astra.effortSource && safeExternalUrl(astra.effortSource));

  // GPT 6.1 Sol: 5 verified product levels, zero scores in current bundled suites -> benchmarkedEfforts: [].
  assert.deepEqual(resolveEffortProfile(sol61), {
    productKind: 'verified',
    productEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    benchmarkedEfforts: [],
  });
  assert.equal(sol61.effortSource, undefined);

  // GPT 6.1 Terra: 6 verified product levels including 'none', all 6 benchmarked.
  assert.deepEqual(resolveEffortProfile(terra), {
    productKind: 'verified',
    productEfforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
    benchmarkedEfforts: ['max', 'xhigh', 'high', 'medium', 'low', 'none'],
  });
  assert.equal(terra.effortSource, undefined);

  // Argon has 3 product efforts and AA index benchmarks on high/medium only.
  assert.deepEqual(resolveEffortProfile(argon), {
    productKind: 'verified',
    productEfforts: ['low', 'medium', 'high'],
    benchmarkedEfforts: ['high', 'medium'],
  });

  // GLM-5.3 has unverified product named levels even though AA benchmarked max & low.
  assert.deepEqual(resolveEffortProfile(glm53), {
    productKind: 'unverified',
    productEfforts: [],
    benchmarkedEfforts: ['max', 'low'],
  });

  // Gemini 2.5 and Claude Haiku 4.5 have empty efforts without effortStatus:'unverified' -> verified no named levels.
  assert.deepEqual(resolveEffortProfile(flashLite25), {
    productKind: 'noneNamed',
    productEfforts: [],
    benchmarkedEfforts: [],
  });
  assert.deepEqual(resolveEffortProfile(pro25), {
    productKind: 'noneNamed',
    productEfforts: [],
    benchmarkedEfforts: [],
  });
  assert.deepEqual(resolveEffortProfile(haiku45), {
    productKind: 'noneNamed',
    productEfforts: [],
    benchmarkedEfforts: [],
  });

  // Unverified product efforts with public benchmarks must NEVER promote benchmarked efforts into product support.
  const unverifiedWithBench = sampleModel({
    id: 'gpt-unverified-efforts',
    efforts: [],
    effortStatus: 'unverified',
    routes: [{ provider: 'openai-codex', model: 'gpt-unverified-efforts' }],
    measurements: [
      { suite: 'FrontierCode-AA 2.0', effort: 'high', score: 40.2 },
      { suite: 'Terminal-Bench 4.1', effort: 'high', score: 58.1 },
      { suite: 'Terminal-Bench 4.1', effort: 'xhigh', score: Number.NaN },
      { suite: '', effort: 'low', score: 50 },
    ],
  });
  assert.deepEqual(resolveEffortProfile(unverifiedWithBench), {
    productKind: 'unverified',
    productEfforts: [],
    benchmarkedEfforts: ['high'],
  });

  // Live host route advertisedEfforts stay strictly on route evaluation and never substitute product specs.
  const liveCatalog = indexCatalog({
    groups: [{
      id: 'openai-codex',
      name: 'OpenAI Codex',
      models: [{
        id: 'gpt-unverified-efforts',
        name: 'GPT Unverified',
        reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] },
      }],
    }],
    failures: [],
  });
  const liveConn = resolveModelConnection(unverifiedWithBench, liveCatalog, true);
  assert.deepEqual(liveConn.connectedRoutes[0]!.advertisedEfforts, ['low', 'high']);
  assert.equal(resolveEffortProfile(unverifiedWithBench).productKind, 'unverified');
  assert.deepEqual(resolveEffortProfile(unverifiedWithBench).productEfforts, []);

  // Even defensively if effortStatus:'unverified' is paired with non-empty efforts, product support stays unverified.
  const defensiveUnverified = sampleModel({
    efforts: ['high'],
    effortStatus: 'unverified',
    measurements: [],
  });
  assert.deepEqual(resolveEffortProfile(defensiveUnverified), {
    productKind: 'unverified',
    productEfforts: [],
    benchmarkedEfforts: [],
  });
});

test('connection status distinguishes connected, discovered custom proxies, notConnected, and unverified without inferring retirement', () => {
  const neon = ATLAS_MODELS.find(m => m.id === 'gemini-4-neon')!;
  const carbon = ATLAS_MODELS.find(m => m.id === 'gemini-4-carbon')!;
  const astra = ATLAS_MODELS.find(m => m.id === 'gpt-6.2-astra')!;
  const legacyPro = ATLAS_MODELS.find(m => m.id === 'gemini-2.5-pro')!;

  const catalog = indexCatalog({
    groups: [
      {
        id: 'openai-codex',
        name: 'OpenAI Codex',
        models: [
          {
            id: 'gpt-6.2-astra',
            name: 'GPT-6.2 Astra',
            reasoning: { efforts: [{ id: 'high', name: 'High' }, { id: 'xhigh', name: 'XHigh' }] },
          },
        ],
      },
      {
        id: 'third-party-proxy',
        name: 'Third-Party Proxy',
        models: [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { id: 'gemini-4-carbon-custom', name: 'Custom Carbon' },
        ],
      },
      {
        id: 'google',
        name: 'Google AI',
        models: [{ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
      },
    ],
    failures: [{ id: 'aisub2api', name: 'AI Sub2API', message: 'timeout' }],
  });

  // Catalog not ready -> everything unverified.
  assert.equal(resolveModelConnection(astra, catalog, false).status, 'unverified');
  assert.equal(resolveRouteStatus({ provider: 'openai-codex', model: 'gpt-6.2-astra' }, catalog, false).reason, 'catalogNotReady');

  // Connected on openai-codex, unverified on failed aisub2api, notConnected on unlisted mapped providers.
  const astraConn = resolveModelConnection(astra, catalog, true);
  assert.equal(astraConn.status, 'connected');
  assert.deepEqual(astraConn.connectedRoutes.map(r => r.provider), ['openai-codex']);
  assert.deepEqual(astraConn.connectedRoutes[0]!.advertisedEfforts, ['high', 'xhigh']);
  assert.deepEqual(astraConn.unverifiedRoutes.map(r => r.provider), ['aisub2api']);
  assert.ok(astraConn.notConnectedRoutes.some(r => r.provider === 'openai'));

  // Exact canonical model ID on a custom provider is discovered as connected (with discovered: true).
  const neonConn = resolveModelConnection(neon, catalog, true);
  assert.equal(neonConn.status, 'connected');
  assert.deepEqual(neonConn.connectedRoutes.map(r => r.provider), ['third-party-proxy']);
  assert.equal(neonConn.connectedRoutes[0]!.discovered, true);
  assert.deepEqual(neonConn.unverifiedRoutes.map(r => r.provider), ['aisub2api']);

  // Non-exact substring model ID ('gemini-4-carbon-custom') MUST NEVER match; failed aisub2api leaves carbon unverified.
  const carbonConn = resolveModelConnection(carbon, catalog, true);
  assert.equal(carbonConn.status, 'unverified');
  assert.equal(carbonConn.connectedRoutes.length, 0);

  // Without failed providers, a non-exact model ID stays strictly notConnected.
  const cleanSubstringOnly = indexCatalog({
    groups: [{ id: 'third-party-proxy', name: 'Proxy', models: [{ id: 'gemini-4-neon-custom', name: 'Custom Neon' }] }],
    failures: [],
  });
  const neonSubstring = resolveModelConnection(neon, cleanSubstringOnly, true);
  assert.equal(neonSubstring.status, 'notConnected');
  assert.equal(neonSubstring.connectedRoutes.length, 0);

  // Historical stage does NOT block live connected status when a mapped provider lists it.
  assert.equal(legacyPro.stage, 'historical');
  const legacyConn = resolveModelConnection(legacyPro, catalog, true);
  assert.equal(legacyConn.status, 'connected');
  assert.deepEqual(legacyConn.connectedRoutes.map(r => r.provider), ['google']);

  // Empty routes array: unverified while !ready, notConnected with noMappedRoutes when ready.
  const noRoutes = sampleModel({ routes: [] });
  assert.equal(resolveModelConnection(noRoutes, catalog, false).status, 'unverified');
  const noRoutesReady = resolveModelConnection(noRoutes, catalog, true);
  assert.equal(noRoutesReady.status, 'notConnected');
  assert.equal(noRoutesReady.noMappedRoutes, true);

  assert.deepEqual(failedMappedProviders(ATLAS_MODELS, catalog, true), ['AI Sub2API']);
  assert.deepEqual(failedMappedProviders(ATLAS_MODELS, catalog, false), []);

  const counts = summarizeConnectionCounts([astra, carbon, legacyPro], catalog, true);
  assert.deepEqual(counts, { connected: 2, unverified: 1, notConnected: 0 });
});

test('formatting, URL validation, task labels, and active selection handle edge cases cleanly', () => {
  assert.deepEqual(formatContextWindow(1_048_576), { compact: '1M', exact: '1,048,576' });
  assert.deepEqual(formatContextWindow(1_050_000), { compact: '1.05M', exact: '1,050,000' });
  assert.deepEqual(formatContextWindow(512_000), { compact: '512K', exact: '512,000' });
  assert.deepEqual(formatContextWindow(200_000), { compact: '200K', exact: '200,000' });
  assert.equal(formatContextWindow(null), null);
  assert.equal(formatContextWindow(0), null);
  assert.equal(formatContextWindow(-100), null);

  assert.equal(formatScore(60), '60');
  assert.equal(formatScore(62.1), '62.1');
  assert.equal(formatScore(43.333), '43.33');

  assert.deepEqual(safeExternalUrl('https://aistudio.google.com/docs/models/gemini-4-neon'), {
    href: 'https://aistudio.google.com/docs/models/gemini-4-neon',
    host: 'aistudio.google.com',
  });
  assert.equal(safeExternalUrl('javascript:alert(1)'), null);
  assert.equal(safeExternalUrl('data:text/html,hi'), null);
  assert.equal(safeExternalUrl('Vendor release notes'), null);
  assert.equal(safeExternalUrl('   '), null);

  assert.equal(formatTaskLabel('visual-engineering', 'en'), BUILTINS['visual-engineering'].en.name);
  assert.equal(formatTaskLabel('visual-engineering', 'zh'), BUILTINS['visual-engineering'].zh.name);
  assert.equal(formatTaskLabel('custom-unlisted', 'en'), 'custom-unlisted');

  assert.equal(selectActiveModel([], 'gemini-4-neon'), undefined);
  assert.equal(selectActiveModel(ATLAS_MODELS, 'gpt-6.2-sol')?.id, 'gpt-6.2-sol');
  assert.equal(selectActiveModel(ATLAS_MODELS, 'nonexistent-id')?.id, ATLAS_MODELS[0]!.id);
});

test('CapabilityAtlas source is read-only, network-free, zero-external-dep, and theme-token styled', () => {
  const uiDir = fileURLToPath(process.env.DTR_TEST_UI_SOURCE_URL ?? new URL('../src/ui/', import.meta.url));
  const componentSrc = readFileSync(`${uiDir}CapabilityAtlas.tsx`, 'utf8');
  const stylesSrc = readFileSync(`${uiDir}capability-atlas-styles.tsx`, 'utf8');
  const viewSrc = readFileSync(`${uiDir}capability-atlas-view.ts`, 'utf8');
  const copySrc = readFileSync(`${uiDir}capability-atlas-copy.ts`, 'utf8');

  assert.match(componentSrc, /export function CapabilityAtlas\(\{\s*t,\s*catalog,\s*ready\s*\}:/);
  assert.match(componentSrc, /t:\s*Translate;/);
  assert.match(componentSrc, /catalog:\s*CatalogIndex;/);
  assert.match(componentSrc, /ready:\s*boolean;/);
  assert.match(componentSrc, /resolveEffortProfile\(/);
  assert.match(componentSrc, /copy\('specProductEfforts'\)/);
  assert.match(componentSrc, /copy\('specBenchmarkedEfforts'\)/);
  assert.match(componentSrc, /copy\('ledgerProductEfforts'/);
  assert.match(componentSrc, /copy\('ledgerBenchEfforts'/);
  assert.match(componentSrc, /copy\('specNotes'\)/);
  assert.match(componentSrc, /model\.effortSource\s*\?\s*safeExternalUrl\(model\.effortSource\)/);
  assert.match(componentSrc, /copy\('effortSourceLink'/);
  assert.match(componentSrc, /<section className="dtr-atlas-block" aria-labelledby=\{measurementsHeadingId\}>/);
  assert.doesNotMatch(componentSrc, /model\.efforts\b/, 'CapabilityAtlas.tsx must read efforts through resolveEffortProfile');

  for (const [name, src] of [
    ['CapabilityAtlas.tsx', componentSrc],
    ['capability-atlas-styles.tsx', stylesSrc],
    ['capability-atlas-view.ts', viewSrc],
    ['capability-atlas-copy.ts', copySrc],
  ] as const) {
    assert.doesNotMatch(src, /\b(fetch|XMLHttpRequest|WebSocket|sendBeacon)\b/, `${name} must not perform network calls`);
  }

  // Verify imports across all four files stay strictly within react and relative modules.
  for (const [name, src] of [
    ['CapabilityAtlas.tsx', componentSrc],
    ['capability-atlas-styles.tsx', stylesSrc],
    ['capability-atlas-view.ts', viewSrc],
    ['capability-atlas-copy.ts', copySrc],
  ] as const) {
    const specifiers = [...src.matchAll(/(?:^|\n)\s*(?:import|export)\b[^'"]*?from\s+['"]([^'"]+)['"]/g)].map(m => m[1]!);
    for (const specifier of specifiers) {
      assert.ok(
        specifier === 'react' || specifier.startsWith('./') || specifier.startsWith('../core/'),
        `${name} has disallowed import: ${specifier}`,
      );
    }
  }

  // Private styles must use theme tokens (no hardcoded hex colors) and responsive container rules.
  assert.doesNotMatch(stylesSrc, /#[0-9a-fA-F]{3,8}\b/, 'capability-atlas-styles.tsx must use theme tokens instead of hex colors');
  assert.match(stylesSrc, /--dsw-alias-/);
  assert.match(stylesSrc, /@container\s+dtr-atlas\s+\(min-width:\s*64rem\)/);
  assert.match(stylesSrc, /@container\s+dtr-atlas\s+\(max-width:\s*39\.99rem\)/);
  assert.match(stylesSrc, /prefers-reduced-motion:\s*reduce/);

  // Workbench must default to single-column so medium containers (~780px) never clip the 6-column ledger.
  const baseWorkbench = stylesSrc.match(/\.dtr-atlas-workbench\s*\{([^}]*)\}/);
  assert.ok(baseWorkbench, 'missing base .dtr-atlas-workbench rule');
  assert.match(baseWorkbench[1]!, /grid-template-columns:\s*minmax\(0,\s*1fr\)/);

  // Bar fills are empty <span> elements and must be block-level so inline-size/block-size render non-zero bars.
  const fillRule = stylesSrc.match(/\.dtr-atlas-fill\s*\{([^}]*)\}/);
  assert.ok(fillRule, 'missing .dtr-atlas-fill rule');
  assert.match(fillRule[1]!, /display:\s*block\s*;/);

  // Sum of 6-column ledger track minimums must stay well within both 40rem (medium) and >=64rem dual-column left pane.
  const ledgerHead = stylesSrc.match(/\.dtr-atlas-ledger-head\s*\{([^}]*)\}/);
  const ledgerRow = stylesSrc.match(/\.dtr-atlas\s+\.dtr-atlas-row\s*\{([^}]*)\}/);
  assert.ok(ledgerHead && ledgerRow, 'missing ledger grid rules');
  const headTracks = ledgerHead[1]!.match(/grid-template-columns:\s*([^;]+);/)?.[1]?.trim();
  const rowTracks = ledgerRow[1]!.match(/grid-template-columns:\s*([^;]+);/)?.[1]?.trim();
  assert.equal(headTracks, rowTracks, 'ledger header and row columns must stay aligned');
  const minRems = [...(headTracks ?? '').matchAll(/minmax\(\s*([\d.]+)rem\s*,/g)].map(m => Number(m[1]));
  assert.equal(minRems.length, 6, 'wide ledger must define 6 column tracks');
  const totalMinRem = minRems.reduce((sum, v) => sum + v, 0);
  assert.ok(totalMinRem <= 33, `6-column ledger min width (${totalMinRem}rem) risks clipping host status column`);
});
