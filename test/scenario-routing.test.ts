import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUILTIN_IDS } from '../src/core/categories.ts';
import { SCENARIO_GROUPS, resolveScenarioEffort, scenarioRule } from '../src/core/scenario-routing.ts';
import { parseRoutingConfig, routingConfigFingerprint } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig, parseCodexRateLimits, recommendScenarioRoutes, selectLocalAgentTarget,
  type LocalAgentSelectionRequest, type LocalAgentStatus } from '../src/core/local-agents.ts';

const levels = ['low','medium','high','xhigh','ultra'];
const localConfig = createDefaultLocalAgentsConfig();
const primary = {channel:'local' as const,agent:'codex',model:'gpt-6.2-astra'};
const fallback = {channel:'local' as const,agent:'agy',model:'gemini-4-neon'};
const scenario = {workload:'repository-code' as const,depth:'routine' as const,image:false,focus:'none' as const,minContextTokens:0};
function status(id: string, ids: string[]): LocalAgentStatus {
  return {id,label:id,enabled:true,available:true,signedIn:true,probedAt:1,
    models:ids.map(model => ({id:model,label:model,efforts:levels,imageInput:true}))};
}
const both = [status('codex',['gpt-6.2-astra','gpt-6.2-sol','gpt-6-luna']),status('agy',['gemini-4-neon','gemini-4-hydrogen'])];
const pick = (category: string, request: Partial<LocalAgentSelectionRequest> = {}, statuses = both) =>
  selectLocalAgentTarget(localConfig,statuses,{category,scenario,...request});

test('the seven groups partition all builtins and provide deterministic default owners',()=>{
  assert.equal(SCENARIO_GROUPS.length,7);
  assert.deepEqual(SCENARIO_GROUPS.flatMap(g=>g.categories).sort(),[...BUILTIN_IDS].sort());
  for (const g of SCENARIO_GROUPS) for (const id of g.categories) {
    assert.equal(pick(id).model,g.models[0],id);
  }
  assert.equal(pick('code-review').agent,'codex');
  assert.equal(pick('ultrabrain').model,'gpt-6.2-astra');
  assert.equal(pick('scout').effort,'low');
});

test('v3 legacy fields load with custom, category, group and wildcard routes; key order is immaterial',()=>{
  const custom = {id:'custom-doc',name:'Doc',purpose:'Write',enabled:true,proactive:false,binding:{mode:'default'}};
  const routes = {'*':{primary}, engineering:{primary:fallback,effort:'medium'}, deep:{primary,effort:'auto'}, 'custom-doc':{fallback}};
  const cfg = {version:3,custom:[custom],preference:'cost',smart:{mode:'best-effort'},candidatePool:[],
    builtins:{quick:{binding:{mode:'explicit',provider:'native',model:'legacy'}}},localAgents:{...localConfig,exceptions:[{agent:'agy',model:fallback.model,scope:'*'}]},
    scenarioRoutes:routes};
  const parsed = parseRoutingConfig(cfg);
  assert.deepEqual(parsed.scenarioRoutes,routes);
  assert.deepEqual(scenarioRule(routes,'deep'),routes.deep);
  assert.deepEqual(scenarioRule(routes,'backend-data'),routes.engineering);
  assert.deepEqual(scenarioRule(routes,'custom-doc'),routes['custom-doc']);
  assert.deepEqual(scenarioRule(routes,'writing'),routes['*']);
  assert.equal(pick('deep',{scenarioRoutes:routes,requestedModel:fallback.model}).agent,'agy');
  assert.equal(routingConfigFingerprint(cfg),routingConfigFingerprint({...cfg,scenarioRoutes:Object.fromEntries(Object.entries(routes).reverse())}));
  assert.throws(()=>parseRoutingConfig({...cfg,scenarioRoutes:{typo:{primary}}}),/unknown scenario/);
});

test('effort follows difficulty after selection and explicit overrides are validated',()=>{
  assert.equal(resolveScenarioEffort(levels,'deep','routine','light'),'low');
  assert.equal(resolveScenarioEffort(levels,'deep','routine'),'high');
  assert.equal(resolveScenarioEffort(levels,'quick','complex'),'xhigh');
  assert.equal(resolveScenarioEffort(levels,'deep','routine','heavy'),'xhigh');
  assert.equal(resolveScenarioEffort(['medium','xhigh'],'deep','routine'),'medium');
  assert.equal(resolveScenarioEffort(['xhigh','ultra'],'deep','routine'),undefined);
  assert.equal(resolveScenarioEffort(levels,'deep','routine',undefined,{preset:'fast'}),'medium');
  assert.equal(resolveScenarioEffort(levels,'deep','complex',undefined,{preset:'fast'}),'high');
  assert.equal(resolveScenarioEffort(['xhigh','ultra'],'deep','complex',undefined,{preset:'fast'}),undefined);
  assert.equal(resolveScenarioEffort(levels,'deep','routine',undefined,{preset:'custom',standard:'low'}),'low');
  assert.equal(pick('deep',{scenarioRoutes:{engineering:{effort:'low'}}}).effort,'low');
  assert.equal(pick('deep',{scenarioRoutes:{engineering:{effort:'low'}},requestedEffort:'high'}).effort,'high');
  assert.equal(resolveScenarioEffort(['low','medium'],'deep','complex',undefined,undefined,'xhigh'),'medium');
  assert.throws(()=>pick('deep',{requestedEffort:'unavailable'}),/not supported/);
});

test('only unavailable primary endpoints roll over; warning and spendable credits stay eligible',()=>{
  const warning = parseCodexRateLimits({rateLimits:{secondary:{usedPercent:100,windowDurationMins:10080},credits:{hasCredits:true,balance:'12'}}})!;
  assert.equal(warning.status,'warning');
  const req = {scenarioRoutes:{engineering:{primary,fallback}},constraints:{requiresImage:true}};
  assert.equal(pick('deep',req,[{...both[0]!,quota:warning},both[1]!]).agent,'codex');
  for (const change of [{quota:{...warning,status:'exhausted' as const}}, {available:false},{signedIn:false},{enabled:false},
    {models:both[0]!.models.map(m=>({...m,imageInput:false}))},{models:[]}]) {
    const selected = pick('deep',req,[{...both[0]!,...change},both[1]!]);
    assert.equal(selected.selectionMode,'scenario-fallback');
    assert.equal(selected.agent,'agy');
    assert.ok(selected.explanation.excluded.some(e=>e.agent==='codex'));
  }
});
test('fill uses live routes, diversifies backups and supports DSH-only catalogs',()=>{
  const catalog = {groups:[{id:'native',name:'Native',models:[{id:'gpt-6.2-sol',name:'Sol'}]}],failures:[]};
  const routes = recommendScenarioRoutes(both,catalog);
  assert.equal(Object.keys(routes).length,7);
  assert.deepEqual(routes['frontend-visual']?.primary,fallback);
  assert.equal(routes['frontend-visual']?.fallback?.channel,'local');
  assert.equal(recommendScenarioRoutes([],catalog).engineering?.primary?.channel,'dsh');
  assert.deepEqual(recommendScenarioRoutes([]).engineering,{});
});

test('explicit difficulty overrides category and depth, and only an explicit ultra lock permits ultra', () => {
  assert.equal(resolveScenarioEffort(levels,'deep','complex','standard'),'high');
  assert.equal(resolveScenarioEffort(levels,'quick','routine','standard'),'high');
  assert.equal(resolveScenarioEffort(levels,'deep','complex','light'),'low');
  assert.equal(resolveScenarioEffort(['ultra'],'deep','complex',undefined,undefined,'high'),undefined);
  assert.equal(resolveScenarioEffort(['ultra'],'deep','routine',undefined,undefined,'ultra'),'ultra');
  assert.equal(resolveScenarioEffort(['ultra'],'deep','routine',undefined,undefined,undefined,'ultra'),'ultra');
});

test('closed local chains never pick an unrelated ready model after a failed primary', () => {
  const unavailable = {...primary,model:'missing'};
  assert.throws(()=>pick('deep',{scenarioRoutes:{engineering:{primary:unavailable}}}),/does not advertise missing/);
  assert.equal(pick('deep',{scenarioRoutes:{engineering:{primary:unavailable,fallback}}}).model,fallback.model);
  assert.equal(pick('deep',{scenarioRoutes:{engineering:{primary:unavailable}},requestedModel:'gpt-6.2-sol'}).model,'gpt-6.2-sol');
});

test('empty scenario maps and cleared rules have the same v3 fingerprint as absence', () => {
  const baseline = {version:3};
  for (const routes of [{},{engineering:{}}]) {
    assert.equal(parseRoutingConfig({...baseline,scenarioRoutes:routes}).scenarioRoutes,undefined);
    assert.equal(routingConfigFingerprint({...baseline,scenarioRoutes:routes}),routingConfigFingerprint(baseline));
  }
});

test('profile compatibility is resolved on the chosen local model', () => {
  const constrained = [status('codex',[primary.model]),both[1]!];
  constrained[0]!.models[0]!.efforts = ['xhigh'];
  const req = {scenario:{...scenario,depth:'complex' as const},scenarioRoutes:{engineering:{primary,fallback}}};
  assert.equal(pick('deep',req,constrained).model,primary.model);
  assert.throws(()=>pick('deep',{...req,effortProfile:{preset:'fast'}},constrained),/No compatible automatic effort.*gpt-6.2-astra/);
  assert.equal(resolveScenarioEffort(['high','xhigh'],'deep','routine','standard',{preset:'fast'}),'high');
});
