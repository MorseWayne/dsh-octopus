import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ATLAS_MODELS, atlasForRoute } from '../src/core/capability-atlas.ts';
import { smartCardsForRoute,rankSmartCandidates } from '../src/core/smart-evidence.ts';
import { tupleKey,scenarioSchema } from '../src/core/reviewed-routing.ts';
import { previewSample } from '../src/ui/preview-evidence.ts';
import { indexCatalog } from '../src/ui/catalog-index.ts';

const provider='antigravity-acp', model='gemini-4-neon';
test('bundled research covers upstream families, including products unavailable on an individual plan',()=>{
  assert.equal(new Set(ATLAS_MODELS.map(m=>m.id)).size,ATLAS_MODELS.length);
  for(const id of ['gemini-4-argon','gemini-3.8-flash','gemini-4-carbon','gemini-4-neon','gemini-4-hydrogen','gemini-3.5-flash-lite']){
    const spec=atlasForRoute(provider,id)!; assert.equal(spec.stage,'stable');assert.equal(spec.image,true);assert.match(spec.source,/^https:\/\/aistudio\.google\.com\/docs\/models\//);
  }
  assert.equal(atlasForRoute('google','gemini-3.1-pro-preview')?.stage,'preview');
  assert.equal(atlasForRoute('google','gemini-2.5-pro')?.stage,'historical');
  assert.equal(atlasForRoute('google','gemini-2.5-flash-lite')?.stage,'stable');
  assert.deepEqual(atlasForRoute('google','gemini-3.8-flash')?.efforts,['low','medium','high']);
});
test('GPT product specs and comparable measurements have independent exact-model sources', () => {
  const five = ['low', 'medium', 'high', 'xhigh', 'max'];
  const expected = [
    ['gpt-6.2-astra', five, ['high', 'xhigh']], ['gpt-6.2-sol', five, ['high']],
    ['gpt-6.1-sol', five, []], ['gpt-6.1-terra', ['none', ...five], ['high']],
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
  const id = 'gpt-6.1-terra';
  assert.deepEqual(smartCardsForRoute('openai-codex', id, []), []);
  const cards = smartCardsForRoute('openai-codex', id, ['low']);
  assert.deepEqual(cards.map(c => c.effort), ['low']);
  assert.equal(cards[0]!.benchmark, undefined);
  const caps = new Map([[tupleKey(cards[0]!), {efforts: ['low'], image: false, contextTokens: null}]]);
  const scenario = scenarioSchema.parse({workload: 'prose', depth: 'routine'});
  const rank = (s: typeof scenario) => rankSmartCandidates(cards, caps, {priority:'balanced'}, 'writing', s);
  assert.equal(rank(scenario).length, 1);
  assert.deepEqual(rank({...scenario, image:true}), []);
  assert.deepEqual(rank({...scenario, minContextTokens:1}), []);
});

test('smart draws unmeasured efforts from the live route and never copies a score or infers a different channel',()=>{
  const [low,high]=smartCardsForRoute(provider,model,['low','high','low']);
  assert.equal(low?.benchmark,undefined);assert.ok(high?.benchmark?.codingPct); assert.equal(low?.contextTokens,512_000);
  assert.deepEqual(smartCardsForRoute(provider,model,Array.from({length:129},(_,i)=>`effort-${i}`)),[]);
  assert.deepEqual(smartCardsForRoute('unmapped',model,['high']),[]);
  assert.deepEqual(smartCardsForRoute('google','gemini-2.5-pro',['high']),[]);
  assert.equal(smartCardsForRoute(provider,'gemini-4-argon',['high'])[0]?.retired,undefined);
  assert.equal(smartCardsForRoute('google',model,['high'])[0]?.benchmark,undefined);
});
test('qualitative fallback cannot invent scores, bypass a hard limit, or assume image transport',()=>{
  const cards=smartCardsForRoute(provider,model,['medium','low']);
  const caps=new Map(cards.map(c=>[tupleKey(c),{efforts:['medium','low'],contextTokens:1_000_000,image:false}]));
  const scenario=scenarioSchema.parse({workload:'repository-code',depth:'routine'});
  const run=(p={},s=scenario)=>rankSmartCandidates(cards,caps,{priority:'balanced',...p},'debugging',s);
  assert.equal(run()[0]?.card.effort,'low');assert.equal(run({}, {...scenario,depth:'complex'})[0]?.card.effort,'medium');
  for(const policy of [{minTaskBenchmarkPct:0},{maxEstimatedUsd:100},{maxEstimatedSeconds:1000}]) assert.deepEqual(run(policy),[]);
  assert.deepEqual(run({}, {...scenario,image:true}),[]);assert.deepEqual(run({}, {...scenario,minContextTokens:800_000}),[]);
});
test('best-effort preview consumes the same dynamic effort cards, explicit pool, and profile grant',()=>{
  const m='gemini-3.5-flash-lite', p='google';
  const catalog=indexCatalog({groups:[{id:p,name:p,models:[{id:m,name:m,reasoning:{efforts:[{id:'low',name:'Low'}]}}]}],failures:[]});
  const pool=[{provider:p,model:m}], grants={status:'ready' as const,writable:false,value:{enabled:true,allowedModels:pool}};
  assert.equal(previewSample('fix','balanced',catalog,true,grants,undefined,pool,true).top?.effort,'low');
  assert.equal(previewSample('fix','balanced',catalog,true,grants,undefined,[],true).top,undefined);
  assert.equal(previewSample('fix','balanced',catalog,true,{...grants,value:{enabled:true,allowedModels:[]}},undefined,pool,true).top,undefined);
  assert.equal(previewSample('fix','balanced',catalog,true,grants,undefined,[{...pool[0]!,effort:'high'}],true).top,undefined);
});
