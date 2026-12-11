import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ATLAS_MODELS, atlasForMappedRoute, atlasForModel, atlasForRoute } from '../src/core/capability-atlas.ts';

const provider = 'antigravity-acp';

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
