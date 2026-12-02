import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUILTIN_IDS } from '../src/core/categories.ts';
import {
  benchmarkForModel,
  MODEL_BENCHMARKS,
  MODEL_EVIDENCE,
  MODEL_EVIDENCE_VERSION,
} from '../src/core/model-evidence.ts';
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

  const pubKeys = MODEL_BENCHMARKS.map(c => `${c.model}/${c.effort}`);
  assert.equal(new Set(pubKeys).size, pubKeys.length);
  assert.ok(MODEL_BENCHMARKS.length >= 50);
  for (const p of MODEL_BENCHMARKS) {
    assert.ok(Object.isFrozen(p) && Object.isFrozen(p.strengths) && Object.isFrozen(p.benchmark));
    assert.ok(p.summary.length > 0 && p.summary.length <= 240);
    assert.ok(p.strengths.length > 0 && p.strengths.every(s => (BUILTIN_IDS as readonly string[]).includes(s)));
    assert.equal(new URL(p.benchmark.source).hostname, 'artificialanalysis.ai');
    assert.ok(p.benchmark.inputUsdPerMillion > 0 && p.benchmark.outputUsdPerMillion > 0);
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

test('model-level AA v5.0.2 benchmarks cover major subscription families without cross-effort or cross-suite leakage', () => {
  // Multi-effort verification for GPT, Gemini, Claude, Grok, and domestic Coding Plans
  assert.equal(benchmarkForModel('gpt-6.2-astra', 'medium')?.benchmark.codingPct, 46.6);
  assert.equal(benchmarkForModel('gpt-6.2-sol', 'max')?.benchmark.terminalPct, 60.1);
  assert.equal(benchmarkForModel('gpt-6-luna', 'low')?.benchmark.index, 10);
  assert.equal(benchmarkForModel('gemini-4-carbon', 'high')?.benchmark.terminalPct, 66.2);
  assert.equal(benchmarkForModel('gemini-4-carbon', 'high')?.benchmark.codingPct, 40.6);
  assert.equal(benchmarkForModel('claude-fable-5-2', 'high')?.benchmark.codingPct, 49.1);
  assert.equal(benchmarkForModel('claude-opus-5-5', 'xhigh')?.benchmark.codingPct, 44.2);
  assert.equal(benchmarkForModel('claude-sonnet-5-5', 'max')?.benchmark.terminalPct, 65.2);
  assert.equal(benchmarkForModel('claude-haiku-5-5', 'max')?.benchmark.codingPct, 34.9);
  assert.equal(benchmarkForModel('grok-4.7', 'xhigh')?.benchmark.codingPct, 28.9);
  assert.equal(benchmarkForModel('kimi-k3.1-pro', 'default')?.benchmark.terminalPct, 68.2);
  assert.equal(benchmarkForModel('qwen4-max', 'default')?.benchmark.terminalPct, 47.5);
  assert.equal(benchmarkForModel('glm-5.3', 'max')?.benchmark.terminalPct, 40.9);
  assert.equal(benchmarkForModel('glm-5.3', 'medium'), undefined, 'unmeasured effort must remain absent');
  assert.equal(benchmarkForModel('deepseek-v4.1-flash', 'max')?.benchmark.codingPct, 28.2);
  assert.equal(benchmarkForModel('MiniMax-M3', 'default')?.benchmark.codingPct, 23.0);

  // Unmeasured v5.0.2 models remain absent/null (never inferred from older suites)
  assert.equal(benchmarkForModel('gpt-6.1-sol', 'high'), undefined);
  const sol61 = MODEL_EVIDENCE.find(c => c.model === 'gpt-6.1-sol')!;
  assert.deepEqual(
    [sol61.benchmark!.index, sol61.benchmark!.terminalPct, sol61.benchmark!.codingPct],
    [null, null, null],
  );
  const argon = MODEL_EVIDENCE.find(c => c.model === 'gemini-4-argon')!;
  assert.deepEqual([argon.benchmark!.index, argon.benchmark!.terminalPct, argon.benchmark!.codingPct], [51, null, null]);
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
