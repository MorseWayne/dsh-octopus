import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUILTIN_IDS } from '../src/core/categories.ts';
import { MODEL_EVIDENCE, MODEL_EVIDENCE_VERSION } from '../src/core/model-evidence.ts';
import { rankCandidates, scenarioSchema, tupleKey } from '../src/core/reviewed-routing.ts';

test('offline evidence has unique, exact routes and bounded non-secret summaries', () => {
  assert.match(MODEL_EVIDENCE_VERSION, /^\d{4}-\d\d-\d\d\.\d+$/);
  const keys = MODEL_EVIDENCE.map(c => `${c.provider}/${c.model}/${c.effort}`);
  assert.equal(new Set(keys).size, keys.length);
  for (const c of MODEL_EVIDENCE) {
    assert.ok(Object.isFrozen(c) && Object.isFrozen(c.strengths));
    assert.ok(c.summary.length > 0 && c.summary.length <= 240);
    assert.ok(c.strengths.length > 0 && c.strengths.every(s => (BUILTIN_IDS as readonly string[]).includes(s)));
    assert.ok(c.benchmark && Object.isFrozen(c.benchmark));
    assert.equal(new URL(c.benchmark.source).hostname, 'artificialanalysis.ai');
  }
});

test('research snapshot never represents external API estimates as route observations', () => {
  for (const c of MODEL_EVIDENCE) {
    assert.equal(c.costUsdPerTask, null);
    assert.equal(c.durationSeconds, null);
    assert.ok(c.benchmark!.inputUsdPerMillion > 0 && c.benchmark!.outputUsdPerMillion > 0);
  }
  const astra = MODEL_EVIDENCE.filter(c => c.model === 'gpt-6.2-astra');
  assert.deepEqual(astra.map(c => [c.effort, c.benchmark!.codingPct]), [['high', 47.1], ['xhigh', 49]]);
  const neon = MODEL_EVIDENCE.find(c => c.model === 'gemini-4-neon')!;
  assert.equal(neon.contextTokens, 512_000, 'adopt the lower Antigravity ceiling, not a generic 1M API default');
  const flash = MODEL_EVIDENCE.find(c => c.model === 'gemini-3.8-flash')!;
  assert.equal(flash.retired, true);
  assert.equal(flash.effort, 'low');
  assert.equal(flash.benchmark!.index, null, 'do not substitute the high-effort index');
});

test('the expanded snapshot adds only the three requested high-effort tuples', () => {
  const keys = MODEL_EVIDENCE.map(tupleKey);
  assert.equal(keys.length, 10);
  assert.equal(new Set(MODEL_EVIDENCE.map(c => c.model)).size, 9);
  assert.deepEqual(MODEL_EVIDENCE.filter(c => c.model.startsWith('gemini-3')).map(c => [c.model, c.effort]), [['gemini-3.8-flash', 'low']]);
  for (const [provider, model, expected] of [
    ['openai-codex', 'gpt-6.1-sol', [2, 10, null, null, null, null, null]],
    ['openai-codex', 'gpt-6.1-terra', [1, 5, 43, 42.9, 37.5, 4.3, 0.26]],
    ['antigravity-acp', 'gemini-4-argon', [4, 20, 51, null, null, 24.9, 7.06]],
  ] as const) {
    const matches = MODEL_EVIDENCE.filter(c => c.model === model);
    assert.deepEqual(matches.map(tupleKey), [JSON.stringify([provider, model, 'high'])]);
    const b = matches[0]!.benchmark!;
    assert.deepEqual([b.inputUsdPerMillion, b.outputUsdPerMillion, b.index, b.terminalPct, b.codingPct, b.minutesPerTask, b.usdPerTask], expected);
  }
});

test('personal routing refuses Argon even as the only advertised and otherwise suitable candidate', () => {
  const argon = MODEL_EVIDENCE.find(c => c.model === 'gemini-4-argon')!;
  assert.equal(argon.retired, true);
  const live = new Map([[tupleKey(argon), { image: true, contextTokens: 1_000_000, efforts: ['high'] }]]);
  const scenario = scenarioSchema.parse({ workload: 'general', depth: 'complex' });
  const policy = { mode: 'required', priority: 'balanced', reviewer: { provider: 'test', model: 'review', allowScenarioData: true } } as const;
  assert.equal(rankCandidates([argon], live, policy, 'deep', scenario).length, 0);
  const { retired: _personalPlanRestriction, ...unrestrictedControl } = argon;
  assert.equal(rankCandidates([unrestrictedControl], live, policy, 'deep', scenario).length, 1,
    'the plan restriction, not a missing score or effort, must block this case');
});
