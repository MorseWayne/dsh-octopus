import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ATLAS_MODELS, atlasForMappedRoute, atlasForModel, atlasForRoute } from '../src/core/capability-atlas.ts';
import { smartCardsForRoute, rankSmartCandidates } from '../src/core/smart-evidence.ts';
import { tupleKey, scenarioSchema } from '../src/core/reviewed-routing.ts';
import { previewSample } from '../src/ui/preview-evidence.ts';
import { indexCatalog } from '../src/ui/catalog-index.ts';

const provider = 'antigravity-acp', model = 'gemini-4-neon';

test('bundled research covers active non-API subscription families, including products unavailable on an individual plan', () => {
  assert.equal(new Set(ATLAS_MODELS.map(m => m.id)).size, ATLAS_MODELS.length);
  for (const id of ['gemini-4-argon', 'gemini-3.8-flash', 'gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.5-flash-lite']) {
    const spec = atlasForRoute(provider, id)!;
    assert.equal(spec.stage, 'stable');
    assert.equal(spec.image, true);
    assert.match(spec.source, /^https:\/\/aistudio\.google\.com\/docs\/models\//);
  }
  assert.equal(atlasForRoute('google', 'gemini-3.1-pro-preview')?.stage, 'preview');
  assert.equal(atlasForRoute('google', 'gemini-2.5-pro')?.stage, 'historical');
  assert.equal(atlasForRoute('google', 'gemini-3.7-flash')?.stage, 'historical');
  assert.equal(atlasForRoute('google', 'gemini-2.5-flash-lite')?.stage, 'stable');
  assert.deepEqual(atlasForRoute('google', 'gemini-3.8-flash')?.efforts, ['low', 'medium', 'high']);

  // New non-API subscription families: Claude, Grok, GLM, Kimi, MiniMax, Qwen, DeepSeek, Doubao, MAI
  assert.equal(atlasForRoute('claude-code', 'claude-opus-5-5')?.family, 'Claude');
  assert.equal(atlasForRoute('antigravity-acp', 'claude-sonnet-5-5')?.family, 'Claude');
  assert.equal(atlasForRoute('github-copilot', 'grok-4.7')?.family, 'Grok');
  assert.equal(atlasForRoute('glm-coding', 'glm-5.3')?.image, false);
  assert.equal(atlasForRoute('glm-coding', 'glm-5.3-flash')?.image, true);
  assert.equal(atlasForRoute('kimi-code', 'kimi-k3.1-pro')?.family, 'Kimi');
  assert.equal(atlasForRoute('minimax-coding', 'MiniMax-M3')?.family, 'MiniMax');
  assert.equal(atlasForRoute('bailian', 'qwen4-max')?.family, 'Qwen');
  assert.equal(atlasForRoute('deepseek', 'deepseek-v4.1-flash')?.image, true);
  assert.equal(atlasForRoute('deepseek', 'deepseek-v4-pro')?.image, false);
  assert.equal(atlasForRoute('volcengine', 'doubao-seed-code')?.family, 'Doubao');

  // Exact documented alias lookup works, while substring/prefix lookups never match.
  assert.equal(atlasForModel('deepseek-flash')?.id, 'deepseek-v4.1-flash');
  assert.equal(atlasForModel('gemini-4-neon-fake'), undefined);
  assert.equal(atlasForMappedRoute('custom-unmapped-proxy', 'gemini-4-neon'), undefined);
  assert.equal(atlasForRoute('custom-unmapped-proxy', 'gemini-4-neon')?.id, 'gemini-4-neon');
});

test('GPT product specs and comparable measurements have independent exact-model sources', () => {
  const five = ['low', 'medium', 'high', 'xhigh', 'max'];
  const six = ['none', ...five];
  const expected = [
    ['gpt-6.2-astra', five, ['max', 'xhigh', 'high', 'medium', 'low']],
    ['gpt-6.2-sol', five, ['max', 'xhigh', 'high', 'medium', 'low']],
    ['gpt-6.1-sol', five, []],
    ['gpt-6.1-terra', six, ['max', 'xhigh', 'high', 'medium', 'low', 'none']],
    ['gpt-6-luna', six, ['max', 'xhigh', 'high', 'medium', 'low', 'none']],
  ] as const;
  for (const [id, levels, measured] of expected) {
    const spec = atlasForRoute('openai', id)!;
    assert.equal(spec.context, 1_050_000, id);
    assert.equal(spec.image, true, id);
    assert.equal(spec.source, `https://developers.openai.com/api/docs/models/${id}`);
    if (id.startsWith('gpt-6.2-')) assert.equal(spec.effortSource, 'https://developers.openai.com/api/docs/models');
    assert.deepEqual(spec.efforts, levels, id);
    assert.deepEqual([...new Set(spec.measurements.map(m => m.effort))], measured, id);
    assert.ok(spec.measurements.every(m => m.source && new URL(m.source).hostname === 'artificialanalysis.ai'));
  }
});

test('verified GPT product specs do not invent channel levels, scores, image delivery or usable context', () => {
  const id = 'gpt-6.1-sol';
  assert.deepEqual(smartCardsForRoute('openai-codex', id, []), []);
  const cards = smartCardsForRoute('openai-codex', id, ['low']);
  assert.deepEqual(cards.map(c => c.effort), ['low']);
  assert.equal(cards[0]!.benchmark, undefined);
  const caps = new Map([[tupleKey(cards[0]!), { efforts: ['low'], image: false, contextTokens: null }]]);
  const scenario = scenarioSchema.parse({ workload: 'repository-code', depth: 'routine' });
  const rank = (s: typeof scenario) => rankSmartCandidates(cards, caps, { priority: 'balanced' }, 'backend-data', s);
  assert.equal(rank(scenario).length, 1);
  assert.deepEqual(rank({ ...scenario, image: true }), []);
  assert.deepEqual(rank({ ...scenario, minContextTokens: 1 }), []);
});

test('smart shares verified model benchmarks across subscription channels while keeping route caps and exact efforts strict', () => {
  // Route-specific cap (Antigravity 512K) applies to every effort generated for antigravity-acp/gemini-4-neon.
  const [low, high, xhigh] = smartCardsForRoute(provider, model, ['low', 'high', 'xhigh', 'low']);
  assert.equal(low?.benchmark?.codingPct, 26.9);
  assert.equal(high?.benchmark?.codingPct, 43.3);
  assert.equal(xhigh?.benchmark?.codingPct, 44.4);
  assert.equal(low?.contextTokens, 512_000);
  assert.equal(xhigh?.contextTokens, 512_000);

  // Custom subscription gateways (e.g. aisub2api, my-glm-plan) share public benchmarks by exact (model, effort)
  // without copying scores to unmeasured efforts or matching unknown models.
  const proxiedAstra = smartCardsForRoute('aisub2api', 'gpt-6.2-astra', ['high', 'xhigh']);
  assert.deepEqual(proxiedAstra.map(c => [c.effort, c.benchmark?.codingPct]), [['high', 47.1], ['xhigh', 49.0]]);
  assert.equal(proxiedAstra[0]!.costUsdPerTask, null);
  assert.equal(proxiedAstra[0]!.durationSeconds, null);

  const glmCards = smartCardsForRoute('my-glm-plan', 'glm-5.3', ['max', 'medium']);
  assert.equal(glmCards[0]!.benchmark?.terminalPct, 40.9);
  assert.equal(glmCards[1]!.benchmark, undefined, 'must never copy max benchmark onto unmeasured medium effort');

  // Guardrails still hold: >128 efforts rejected, unknown model rejected, historical models rejected.
  assert.deepEqual(smartCardsForRoute(provider, model, Array.from({ length: 129 }, (_, i) => `effort-${i}`)), []);
  assert.deepEqual(smartCardsForRoute('aisub2api', 'unknown-custom-model', ['high']), []);
  assert.deepEqual(smartCardsForRoute('google', 'gemini-2.5-pro', ['high']), []);
  assert.deepEqual(smartCardsForRoute('google', 'gemini-3.7-flash', ['high']), []);
  assert.equal(smartCardsForRoute(provider, 'gemini-4-argon', ['high'])[0]?.retired, undefined);
});

test('qualitative fallback cannot invent scores, bypass a hard limit, or assume image transport', () => {
  const cards = smartCardsForRoute('openai-codex', 'gpt-6.1-sol', ['medium', 'low']);
  assert.ok(cards.every(c => c.benchmark === undefined));
  const caps = new Map(cards.map(c => [tupleKey(c), { efforts: ['medium', 'low'], contextTokens: 500_000, image: false }]));
  const scenario = scenarioSchema.parse({ workload: 'repository-code', depth: 'routine' });
  const run = (p = {}, s = scenario) => rankSmartCandidates(cards, caps, { priority: 'balanced', ...p }, 'backend-data', s);
  assert.equal(run()[0]?.card.effort, 'medium');
  assert.equal(run({}, { ...scenario, depth: 'complex' })[0]?.card.effort, 'medium');
  for (const policy of [{ minTaskBenchmarkPct: 0 }, { maxEstimatedUsd: 100 }, { maxEstimatedSeconds: 1000 }]) {
    assert.deepEqual(run(policy), run());
  }
  assert.deepEqual(run({}, { ...scenario, image: true }), []);
  assert.deepEqual(run({}, { ...scenario, minContextTokens: 800_000 }), []);
});

test('best-effort preview consumes the same dynamic effort cards, explicit pool, and profile grant', () => {
  const m = 'gemini-3.5-flash-lite', p = 'google';
  const catalog = indexCatalog({ groups: [{ id: p, name: p, models: [{ id: m, name: m, reasoning: { efforts: [{ id: 'low', name: 'Low' }] } }] }], failures: [] });
  const pool = [{ provider: p, model: m }], grants = { status: 'ready' as const, writable: false, value: { enabled: true, allowedModels: pool } };
  assert.equal(previewSample('fix', 'balanced', catalog, true, grants, undefined, pool, true).top?.effort, 'low');
  assert.equal(previewSample('fix', 'balanced', catalog, true, grants, undefined, [], true).top, undefined);
  assert.equal(previewSample('fix', 'balanced', catalog, true, { ...grants, value: { enabled: true, allowedModels: [] } }, undefined, pool, true).top, undefined);
  assert.equal(previewSample('fix', 'balanced', catalog, true, grants, undefined, [{ ...pool[0]!, effort: 'high' }], true).top, undefined);
});
