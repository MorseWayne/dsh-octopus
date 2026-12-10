import assert from 'node:assert/strict';
import {test} from 'node:test';
import {boundRows,reviewPlanId,stageAutomatic} from '../src/ui/activation-draft.ts';
import {createDefaultRoutingConfig} from '../src/core/routing-policy.ts';
import {routingConfigToDraft} from '../src/ui/routing-editor.ts';
import {canRequestActivation} from '../src/ui/activation-request.ts';
import {indexCatalog} from '../src/ui/catalog-index.ts';
import {previewSample,type GrantSnapshot} from '../src/ui/preview-evidence.ts';
const provider='openai-codex'; const model='gpt-6.2-sol';
const catalog=indexCatalog({groups:[{id:provider,name:'Codex',models:[{id:model,name:'Sol',reasoning:{efforts:[{id:'high',name:'High'}]}}]}],failures:[]});
const grants:GrantSnapshot={status:'ready',writable:false,value:{enabled:true,allowedModels:[{provider,model}]}};
test('staging a migration requires a matching reviewed preview and leaves each old binding untouched',()=>{
  const draft=routingConfigToDraft(createDefaultRoutingConfig());
  assert.equal(boundRows(draft).length,0);
  draft.builtins.quick.binding={mode:'inherit'};draft.builtins.deep.binding={mode:'explicit',provider:'p',model:'legacy',reasoningEffort:'high'};
  draft.builtins.deep.enabled=false;
  const judge={provider:'api',model:'judge'};const plan=reviewPlanId(draft,JSON.stringify(['api','judge']));
  assert.deepEqual(boundRows(draft).map(r=>r.id),['quick']);
  assert.equal(stageAutomatic(draft,judge,plan,false),undefined);
  assert.equal(stageAutomatic(draft,{...judge,model:'other'},plan,true),undefined);
  assert.equal(stageAutomatic({...draft,preference:'speed'},judge,plan,true),undefined);
  const next=stageAutomatic(draft,judge,plan,true)!;
  assert.equal(draft.reviewed,undefined);assert.equal(next.reviewed?.useAutomaticPool,true);assert.deepEqual(next.builtins,draft.builtins);
});

test('activation cannot be requested with a missing default, known ACP route, provider failure, or stale catalog',()=>{
  const api={default:{provider:'api',model:'judge'},groups:[{id:'api',name:'api',models:[{id:'judge',name:'judge'}]}],failures:[]};
  assert.equal(canRequestActivation(api,true),true);
  const codex={id:provider,name:'Codex',models:[{id:model,name:'Sol'}]};
  const both={...api,groups:[...api.groups,codex],routableProviders:['api',provider]};
  assert.equal(canRequestActivation(both,true),true,'a child-only subscription is not an incompatible default');
  assert.equal(canRequestActivation({...both,default:{provider,model}},true),false,'listing a subscription does not verify a native parent');
  assert.equal(canRequestActivation(api,false),false);
  assert.equal(canRequestActivation({...api,default:{provider:'missing',model:'judge'}},true),false);
  assert.equal(canRequestActivation({...api,routableProviders:['antigravity-acp']},true),false);
  assert.equal(canRequestActivation({...api,failures:[{id:'broken',name:'broken',message:'unknown'}]},true),false);
});
test('selection intersects researched tuples, catalog, grants and scenario without borrowing another channel’s card',()=>{
  const run=(pool: {provider:string;model:string;effort?:string}[])=>previewSample('fix','balanced',catalog,true,grants,undefined,pool);
  for(const pool of [[], [{provider:'other',model}], [{provider,model:'unresearched'}], [{provider,model,effort:'low'}]]) {
    const preview=run(pool); assert.equal(preview.top,undefined);
    assert.equal(preview.rows.find(r=>r.card.provider===provider && r.card.model===model && r.card.effort==='high')!.reason,'notSelectedCandidate');
  }
  assert.equal(run([{provider,model}]).top?.effort,'high');
  assert.equal(run([{provider,model,effort:'high'}]).top?.effort,'high');
});
test('offline automatic-pool example: exact grants + advertised effort; absences never produce a nomination',()=>{
  assert.equal(previewSample('fix','balanced',catalog,true,grants).top?.model,model);
  assert.equal(previewSample('fix','balanced',catalog,false,grants).top,undefined);
  assert.equal(previewSample('fix','balanced',catalog,true,{status:'loading',writable:false}).top,undefined);
  assert.equal(previewSample('fix','balanced',catalog,true,{...grants,value:{enabled:false,allowedModels:[{provider,model}]}}).top,undefined);
  const prose=previewSample('prose','balanced',catalog,true,grants);
  assert.equal(prose.top?.model,model);assert.equal(prose.rows.find(r=>r.card.model===model)?.reason,'shortlisted');
  assert.equal(prose.rows.find(r=>r.card.model==='gemini-4-argon')?.reason,'personalUnavailable');
});
