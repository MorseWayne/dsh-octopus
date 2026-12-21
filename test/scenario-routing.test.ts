import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUILTIN_IDS } from '../src/core/categories.ts';
import { SCENARIO_GROUPS, resolveScenarioEffort, scenarioRule } from '../src/core/scenario-routing.ts';
import { parseRoutingConfig, routingConfigFingerprint } from '../src/core/routing-policy.ts';
import { routingConfigToDraft, routingDraftToConfig } from '../src/ui/routing-editor.ts';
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

test('V3 edits retire channel priority and keep local exception precedence', () => {
  const catalog = { groups: [{ id: 'native', name: 'Native', models: [{ id: 'native-model', name: 'Native' }] }], failures: [] };
  const exact = { ...primary, model: 'gpt-6.2-sol' };
  const global = { ...primary, model: 'gpt-6-luna' };
  for (const priority of ['dsh-first', 'local-first'] as const) {
    const draft = routingConfigToDraft({
      version: 3, localAgents: {
        priority, allowWrite: false,
        exceptions: [{ ...global, scope: '*' }, { ...exact, scope: 'deep' }].map(({ agent, model, scope }) => ({ agent, model, scope })),
      },
      scenarioRoutes: { '*': { primary: fallback }, engineering: { effort: 'medium' }, deep: { effort: 'low' } },
    });
    draft.historyLimit = '21';
    const { localAgents, scenarioRoutes } = routingDraftToConfig(draft);
    assert.ok(localAgents && scenarioRoutes);
    assert.ok(!Object.hasOwn(localAgents, 'priority'));
    assert.equal(localAgents.writePolicy, 'read-only');
    assert.ok(!Object.hasOwn(localAgents, 'allowWrite'));
    const choose = (category: string, routes = scenarioRoutes) =>
      selectLocalAgentTarget(localAgents, both, { category, scenario, scenarioRoutes: routes });
    // An effort-only row inherits the global endpoint, ahead of both local exceptions.
    assert.equal(choose('deep').model, fallback.model);
    assert.equal(choose('deep').effort, 'low');
    assert.equal(choose('backend-data').effort, 'medium');
    assert.equal(choose('deep', { engineering: { primary } }).model, primary.model);
    assert.equal(choose('deep', { deep: { primary }, engineering: { primary: fallback } }).model, primary.model);
    assert.equal(choose('deep', { deep: { effort: 'high' } }).model, exact.model);
    assert.equal(choose('writing', {}).model, global.model);
    const preview = recommendScenarioRoutes(both, catalog, localAgents);
    assert.equal(preview.engineering?.primary?.channel, 'local');
  }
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
test('fill uses live routes, diversifies backups and ignores DSH-only catalogs',()=>{
  const catalog = {groups:[{id:'native',name:'Native',models:[{id:'gpt-6.2-sol',name:'Sol'}]}],failures:[]};
  const routes = recommendScenarioRoutes(both,catalog,localConfig);
  assert.equal(routes.engineering?.primary?.channel,'local');
  assert.equal(Object.keys(routes).length,7);
  assert.deepEqual(routes['frontend-visual']?.primary,fallback);
  assert.equal(routes['frontend-visual']?.fallback?.channel,'local');
  assert.deepEqual(recommendScenarioRoutes([],catalog).engineering,{});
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

test('incompatible preferred effort blocks preview and fill before channel fallback', async () => {
  const {scenarioPreviews} = await import('../src/core/local-agents.ts');
  const local=[status('codex',[primary.model])];
  local[0]!.models[0]!.efforts=['xhigh'];
  const native={groups:[{id:'native',name:'N',models:[{id:'ready',name:'Ready'}]}],failures:[]};
  const config=localConfig;
  assert.match(scenarioPreviews(local,native,config).engineering!.blocked!,/No compatible automatic effort/);
  assert.deepEqual(recommendScenarioRoutes(local,native,config).engineering,{});
  assert.throws(()=>selectLocalAgentTarget(config,local,{category:'deep',scenario}),/No compatible automatic effort/);
  assert.match(scenarioPreviews(local,native,localConfig).engineering!.blocked!,/No compatible automatic effort/);
});

test('fallback uses only its supported account efforts and skips exhausted accounts',()=>{
  const statuses=[{...both[0]!,available:false,unavailableReason:'missing-executable' as const},{...both[1]!,
    accounts:[{accountId:'ok',signedIn:true,quotaState:'ok' as const,modelEfforts:{[fallback.model]:['low']}}]}];
  const selected=pick('deep',{scenarioRoutes:{engineering:{primary,fallback,effort:'xhigh'}}},statuses);
  assert.equal(selected.effort,'low');
  assert.equal(selected.cliEffort,'low');
  const exhausted=[both[0]!,{...both[1]!,accounts:[{accountId:'empty',signedIn:true,quotaState:'exhausted' as const}]}];
  assert.equal(pick('deep',{},exhausted).agent,'codex');
});

test('a saved effort prefers an eligible account on the same model without changing auto, overrides or pins', () => {
  const model = fallback.model;
  const account = (accountId: string, effort: string) => ({
    accountId, signedIn: true, models: [model], modelEfforts: { [model]: [effort] },
  });
  const a = { ...account('A', 'low'), preferred: true };
  const b = account('B', 'high');
  const catalog = { ...both[1]!, accounts: [a, b] };
  const route = { scenarioRoutes: { engineering: { primary: fallback, effort: 'high' } } };
  const choose = (changes = {}, s: LocalAgentStatus = catalog) => pick('deep', { ...route, ...changes }, [s]);
  assert.equal(choose().accountId, 'B');
  assert.equal(choose().effort, 'high');
  assert.equal(choose({ requestedModel: model }).accountId, 'B');
  assert.equal(choose({ requestedEffort: 'low' }).accountId, 'A');
  assert.equal(choose({ scenarioRoutes: { engineering: { primary: fallback, effort: 'auto' } } }).accountId, 'A');
  assert.equal(choose({ accountId: 'A' }).accountId, 'A');
  assert.throws(() => choose({ accountId: 'A', requestedEffort: 'high' }), /does not support effort/);
  const pinned = { requestedModel: model, scenarioRoutes: { engineering: { primary: { ...fallback, accountId: 'A' }, effort: 'high' } } };
  assert.equal(choose(pinned).accountId, 'A');
  assert.throws(() => choose({ ...pinned, requestedEffort: 'high' }), /does not support effort/);
  const unknown = { ...catalog, accounts: [{ accountId: 'unknown', preferred: true, signedIn: true, models: [model] }, b] };
  assert.equal(choose({}, unknown).accountId, 'B');
  assert.equal(choose({ requestedModel: model, requestedEffort: 'high' }, unknown).accountId, 'B');
  const blocked = [
    { ...b, signedIn: false }, { ...b, modelGroupQuotas: { gemini: 'exhausted' as const } },
    { ...b, modelsComplete: true, models: [] }, { ...b, unsupportedModels: [model] },
    { ...b, supportsImageAttachments: false },
  ];
  for (const other of blocked) {
    const s = { ...catalog, accounts: [a, other] };
    const constraints = { requiresImageAttachment: true };
    const result = choose({ constraints }, s);
    assert.equal(result.accountId, 'A');
    assert.equal(result.effort, 'low');
    assert.match(result.explanation.summary, /saved effort "high" unavailable.*using low/);
    assert.throws(() => choose({ constraints, requestedEffort: 'high' }, s), /does not support effort/);
  }
});

test('AGY explicit effort uses positive account evidence before preferences, with unknowns as backups', () => {
  const model = fallback.model;
  const preferred = { accountId: 'A', signedIn: true, preferred: true, preferredModels: [model], models: [model],
    advertisedEfforts: { [model]: ['low'] } };
  const other = { accountId: 'B', signedIn: true, models: [model] };
  const high = { [model]: ['high'] };
  const choose = (accounts: NonNullable<LocalAgentStatus['accounts']>, changes = {}) =>
    pick('deep', { requestedModel: model, requestedEffort: 'high', ...changes }, [{ ...both[1]!, accounts }]);
  for (const b of [{ ...other, modelEfforts: high }, { ...other, advertisedEfforts: high }]) {
    assert.equal(choose([preferred, b]).accountId, 'B');
    assert.equal(choose([preferred, b], { requestedEffort: undefined,
      scenarioRoutes: { engineering: { primary: fallback, effort: 'high' } } }).accountId, 'B');
    assert.equal(choose([{ ...preferred, advertisedEfforts: high }, b]).accountId, 'A');
    assert.equal(choose([preferred, b], { accountId: 'A' }).cliEffort, 'high');
    const backup = choose([preferred, { ...b, quotaState: 'exhausted' }]);
    assert.equal(backup.accountId, 'A');
    assert.equal(backup.cliEffort, 'high');
  }
  assert.throws(() => choose([{ ...preferred, modelEfforts: { [model]: ['low'] }, advertisedEfforts: high }]), /does not support effort/);
  const codex = { ...status('codex', [model]), accounts: [preferred, { ...other, modelEfforts: high }] };
  assert.equal(pick('deep', { requestedModel: model, requestedEffort: 'high' }, [codex]).accountId, 'A');
});

test('AGY automatic effort stays local to the chosen account even when other accounts advertise high', () => {
  const model = fallback.model;
  const a = { accountId: 'A', signedIn: true, models: [model], preferred: true };
  const b = { accountId: 'B', signedIn: true, models: [model], modelEfforts: { [model]: ['high'] } };
  const choose = (first: typeof a & { advertisedEfforts?: Record<string, string[]> }) =>
    pick('deep', { requestedModel: model }, [{ ...both[1]!, accounts: [first, b] }]);
  assert.equal(choose(a).accountId, 'A');
  assert.equal(choose(a).cliEffort, undefined);
  assert.equal(choose({ ...a, advertisedEfforts: { [model]: ['low'] } }).cliEffort, 'low');
});
