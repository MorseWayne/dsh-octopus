import assert from 'node:assert/strict';
import { it } from 'node:test';
import { MODEL_EVIDENCE, type ModelEvidence } from '../src/core/model-evidence.ts';
import { rankCandidates, scenarioSchema, tupleKey, type ReviewedPolicy } from '../src/core/reviewed-routing.ts';
import { parseRoutingConfig, routingConfigFingerprint } from '../src/core/routing-policy.ts';
import { routingConfigToDraft, routingDraftToConfig } from '../src/ui/routing-editor.ts';
const policy:ReviewedPolicy={mode:'required', priority:'balanced', reviewer:{provider:'api',model:'small',allowScenarioData:true}};
const scenario=scenarioSchema.parse({depth:'routine',workload:'repository-code'});
const caps=(cards:readonly ModelEvidence[])=>new Map(cards.map(c=>[tupleKey(c),{image:true,contextTokens:1_000_000,efforts:[c.effort]}]));
const rank=(cards:readonly ModelEvidence[],cat='deep',p=policy)=>rankCandidates(cards,caps(cards),p,cat,scenario);
it('keeps legacy source fingerprints and projects only the effective automatic default into the editor',()=>{
  const baseline=parseRoutingConfig({version:3});
  assert.equal(baseline.reviewed,undefined); const conf=parseRoutingConfig({...baseline,reviewed:policy});
  assert.notEqual(routingConfigFingerprint(conf),routingConfigFingerprint(baseline));
  assert.deepEqual(routingDraftToConfig(routingConfigToDraft(conf)),{...baseline,smart:{mode:'best-effort'}});
  assert.throws(()=>parseRoutingConfig({...baseline,reviewed:{...policy,reviewer:{provider:'a',model:'b'}}}));
});
it('ignores legacy budget, benchmark and priority inputs when ordering live models',()=>{
  const base = MODEL_EVIDENCE.find(c=>!c.retired)!;
  const cards = [{...base,model:'gpt-6.2-astra',costUsdPerTask:900}, {...base,model:'gpt-6.2-sol',costUsdPerTask:0}];
  assert.equal(rank(cards,'deep',{...policy,priority:'cost',maxEstimatedUsd:0})[0]?.card.model,'gpt-6.2-astra');
  assert.equal(rank(cards,'quick',{...policy,minTaskBenchmarkPct:100})[0]?.card.model,'gpt-6.2-sol');
  assert.deepEqual(rank([{...base,retired:true}]),[]);
});
