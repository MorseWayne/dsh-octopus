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

test('V3 edits keep channel priority, scenario endpoints and local exception precedence separate', () => {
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
    assert.equal(localAgents.priority, priority);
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
    assert.equal(preview.engineering?.primary?.channel, priority === 'local-first' ? 'local' : 'dsh');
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
test('fill uses live routes, diversifies backups and supports DSH-only catalogs',()=>{
  const catalog = {groups:[{id:'native',name:'Native',models:[{id:'gpt-6.2-sol',name:'Sol'}]}],failures:[]};
  const routes = recommendScenarioRoutes(both,catalog,{...localConfig,priority:'local-first'});
  assert.equal(recommendScenarioRoutes(both,catalog,localConfig).engineering?.primary?.channel,'dsh');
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

test('live effort, category and workload gate comparison equally for previews, fill and dispatch', async () => {
  const {scenarioPreviews} = await import('../src/core/local-agents.ts');
  const {exactMeasurement} = await import('../src/core/combination-benchmarks.ts');
  const config = {...localConfig,priority:'local-first' as const};
  const statuses=[status('codex',[primary.model]),status('agy',[fallback.model])];
  const row = (agent:string,model:string,score:number,effort='high') => ({
    suite:'frontier' as const,agent,model,score,effort,samples:132,url:'https://cognition.com/data/frontier-code-2.0/data.json',
  });
  const measured=[row(primary.agent,primary.model,41),row(fallback.agent,fallback.model,60)] as const;
  for (const [rows,basis,winner] of [
    [[], 'no-data', primary], [[measured[1]],'insufficient',primary],
    [[measured[0],row('agy',fallback.model,42)],'close',primary],
    [[measured[0],row('claude code',fallback.model,99)],'insufficient',primary],
    [[measured[0],row('agy',fallback.model,99,'max')],'insufficient',primary],
    [measured,'benchmark',fallback],
  ] as const) {
    const choice=selectLocalAgentTarget(config,statuses,{category:'deep',scenario,benchmarks:rows});
    const preview=scenarioPreviews(statuses,undefined,config,rows).engineering!;
    assert.equal(preview.primary?.basis,basis);
    assert.equal(choice.basis,basis);
    assert.equal(choice.effort,preview.primary?.effort);
    assert.deepEqual(preview.primary?.endpoint,winner);
    assert.deepEqual(recommendScenarioRoutes(statuses,undefined,config,rows).engineering?.primary,winner);
  }
  for (const category of ['code-review','visual-engineering','frontend-engineering','ultrabrain','writing','artistry','custom-doc']) {
    const result=selectLocalAgentTarget(config,statuses,{category,scenario,benchmarks:measured});
    assert.equal(result.basis,'uncovered',category);
    assert.match(result.explanation.summary,/do not cover/);
  }
  const heavy=selectLocalAgentTarget(config,statuses,{category:'deep',scenario,benchmarks:measured,difficulty:'heavy'});
  assert.equal(heavy.model,primary.model);
  assert.equal(heavy.effort,'xhigh');
  assert.equal(heavy.basis,'insufficient');
  assert.equal(exactMeasurement(measured,'frontier',{channel:'dsh',provider:'codex',model:primary.model},'high'),undefined);
  const locked=selectLocalAgentTarget(config,statuses,{category:'deep',scenario,benchmarks:measured,scenarioRoutes:{engineering:{primary}}});
  assert.equal(locked.model,primary.model);
  const withLock=scenarioPreviews(statuses,undefined,config,measured,undefined,{engineering:{effort:'low'}});
  assert.equal(withLock.engineering?.primary?.effort,'low');
  assert.equal(withLock.engineering?.primary?.basis,'insufficient');
});

test('incompatible preferred effort blocks preview and fill before channel fallback', async () => {
  const {scenarioPreviews} = await import('../src/core/local-agents.ts');
  const local=[status('codex',[primary.model])];
  local[0]!.models[0]!.efforts=['xhigh'];
  const native:import('../src/core/recommendations.ts').ModelCatalog={groups:[{id:'native',name:'N',models:[{id:'ready',name:'Ready'}]}],failures:[]};
  const config={...localConfig,priority:'local-first' as const};
  assert.match(scenarioPreviews(local,native,config).engineering!.blocked!,/No compatible automatic effort/);
  assert.deepEqual(recommendScenarioRoutes(local,native,config).engineering,{});
  assert.throws(()=>selectLocalAgentTarget(config,local,{category:'deep',scenario}),/No compatible automatic effort/);
  assert.equal(scenarioPreviews(local,native,localConfig).engineering!.primary!.endpoint.channel,'dsh');
  native.groups[0]!.models[0]!.reasoning={efforts:[{id:'xhigh',name:'Extra high'}]};
  assert.match(scenarioPreviews(local,native,localConfig).engineering!.blocked!,/No compatible automatic effort/);
});

test('terminal comparison preserves preset across overlapping confidence intervals and missing candidates',()=>{
  const statuses=[status('codex',[primary.model,'gpt-6.2-sol']),status('agy',[fallback.model])];
  const rows=statuses.flatMap(s=>s.models.map(m=>({suite:'terminal' as const,agent:s.id,model:m.id,effort:'high',
    score:s.id==='agy'?52:46,ci:4,samples:300,url:'fixture'})));
  const request={category:'deep',scenario:{...scenario,workload:'terminal' as const},benchmarks:rows};
  assert.equal(selectLocalAgentTarget(localConfig,statuses,request).basis,'close');
  assert.equal(selectLocalAgentTarget(localConfig,statuses,{...request,benchmarks:rows.filter(r=>r.model!=='gpt-6.2-sol')}).model,primary.model);
  assert.equal(selectLocalAgentTarget(localConfig,statuses,{...request,benchmarks:rows.map(r=>({...r,ci:1}))}).agent,'agy');
  assert.equal(selectLocalAgentTarget(localConfig,statuses,{...request,category:'writing'}).basis,'uncovered');
});

test('an unmeasured Opus between scored candidates does not hide Neon from dispatch, preview or fill', async () => {
  const {scenarioPreviews} = await import('../src/core/local-agents.ts');
  const config = {...localConfig,priority:'local-first' as const};
  const opus = 'claude-opus-5-5', sol = 'gpt-6.2-sol';
  const statuses = [status('codex',[primary.model,sol]),status('agy',[opus,fallback.model])];
  const row = (agent:string,model:string,score:number,effort='high') => ({suite:'frontier' as const,
    agent,model,effort,score,samples:132,url:'fixture'});
  const rows = [row('codex',primary.model,43.56),row('codex',sol,39.72),row('claude-code',opus,99),
    row('agy',opus,100,'max'),row('agy',fallback.model,46.24)];
  const choice = selectLocalAgentTarget(config,statuses,{category:'deep',scenario,benchmarks:rows});
  assert.equal(choice.model,fallback.model);
  assert.deepEqual(choice.explanation.benchmarkCoverage,{suite:'frontier',matched:3,eligible:4});
  const preview = scenarioPreviews(statuses,undefined,config,rows).engineering!;
  assert.deepEqual(preview.primary?.endpoint,fallback);
  assert.deepEqual(preview.primary?.benchmarkCoverage,choice.explanation.benchmarkCoverage);
  assert.deepEqual(preview.fallback?.endpoint,primary);
  assert.equal(preview.fallback?.basis,'preset');
  assert.deepEqual(recommendScenarioRoutes(statuses,undefined,config,rows).engineering, {primary:fallback,fallback:primary});
});

test('missing scores are not zero and retaining preset order remains the tie breaker', async () => {
  const {benchmarkOrder} = await import('../src/core/combination-benchmarks.ts');
  const candidate=(model:string)=>({endpoint:{channel:'local' as const,agent:'codex',model},effort:'high'});
  const preset=['unmeasured','first','second','unmeasured-tail'].map(candidate);
  const rows=[{model:'first',score:10},{model:'second',score:20}].map(r=>({...r,suite:'frontier' as const,agent:'codex',effort:'high',samples:132,url:'fixture'}));
  const rank=(scores:typeof rows)=>benchmarkOrder(preset,scores,'deep','repository-code');
  assert.deepEqual(rank(rows).ordered.map(r=>r.endpoint.model),['second','unmeasured','first','unmeasured-tail']);
  assert.deepEqual(rank([rows[0]!]).ordered,preset);
  const tie = rank(rows.map(r=>({...r,score:20})));
  assert.equal(tie.basis,'close');
  assert.deepEqual(tie.ordered,preset);
  assert.deepEqual(tie.coverage,{suite:'frontier',matched:2,eligible:4});
});

test('fallback uses only its supported account efforts and high benchmark scores cannot restore exhausted capacity',()=>{
  const statuses=[{...both[0]!,available:false,unavailableReason:'missing-executable' as const},{...both[1]!,
    accounts:[{accountId:'ok',signedIn:true,quotaState:'ok' as const,modelEfforts:{[fallback.model]:['low']}}]}];
  const selected=pick('deep',{scenarioRoutes:{engineering:{primary,fallback,effort:'xhigh'}}},statuses);
  assert.equal(selected.effort,'low');
  assert.equal(selected.cliEffort,'low');
  const exhausted=[both[0]!,{...both[1]!,accounts:[{accountId:'empty',signedIn:true,quotaState:'exhausted' as const}]}];
  const benchmarks=[{suite:'frontier' as const,agent:'agy',model:fallback.model,effort:'high',score:100,samples:132,url:'fixture'}];
  assert.equal(pick('deep',{benchmarks},exhausted).agent,'codex');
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
