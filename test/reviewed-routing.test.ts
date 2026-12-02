import assert from 'node:assert/strict';
import { it } from 'node:test';
import { MODEL_EVIDENCE, type ModelEvidence } from '../src/core/model-evidence.ts';
import { rankCandidates, applyVerdict, reviewerPayload, scenarioSchema, tupleKey, type ReviewedPolicy } from '../src/core/reviewed-routing.ts';
import { parseRoutingConfig, routingConfigFingerprint } from '../src/core/routing-policy.ts';
import { routingConfigToDraft, routingDraftToConfig } from '../src/ui/routing-editor.ts';
const policy:ReviewedPolicy={mode:'required', priority:'balanced', reviewer:{provider:'api',model:'small',allowScenarioData:true}};
const scenario=scenarioSchema.parse({depth:'routine',workload:'repository-code'});
const caps=(cards:readonly ModelEvidence[])=>new Map(cards.map(c=>[tupleKey(c),{image:true,contextTokens:1_000_000,efforts:[c.effort]}]));
const rank=(cards:readonly ModelEvidence[],cat='deep',p=policy)=>rankCandidates(cards,caps(cards),p,cat,scenario);
it('keeps V3 defaults and editor round trips; no implied consent or grant',()=>{
  const baseline=parseRoutingConfig({version:3});
  assert.equal(baseline.reviewed,undefined); const conf=parseRoutingConfig({...baseline,reviewed:policy});
  assert.notEqual(routingConfigFingerprint(conf),routingConfigFingerprint(baseline));
  assert.deepEqual(routingDraftToConfig(routingConfigToDraft(conf)),conf);
  assert.throws(()=>parseRoutingConfig({...baseline,reviewed:{...policy,reviewer:{provider:'a',model:'b'}}}));
});
it('requires relevant quality, not just availability or a low public price; unknown hard caps are not zero',()=>{
  const unmeasured=MODEL_EVIDENCE.find(x=>x.model==='gpt-6.1-sol')!;
  assert.deepEqual(rank([unmeasured]),[]); assert.deepEqual(rank(MODEL_EVIDENCE,'deep',{...policy,maxEstimatedUsd:3}),[]);
  assert.ok(rank(MODEL_EVIDENCE,'custom').every(c=>c.card.model!=='gpt-6.2-sol'));
  assert.deepEqual(rank([MODEL_EVIDENCE.find(c=>c.retired)!]),[]);
  assert.deepEqual(rank(MODEL_EVIDENCE,'deep',{...policy,minTaskBenchmarkPct:100}),[]);
});
it('ranks comparable observations deterministically, cost first; speed cannot justify overriding balanced cost',()=>{
  const base=MODEL_EVIDENCE[0]!;
  const a={...base,model:'A',costUsdPerTask:2,durationSeconds:10}, b={...base,model:'B',costUsdPerTask:1,durationSeconds:11};
  for(const cards of [[a,b],[b,a]]) {
    const peers=rank(cards,'custom'); assert.deepEqual(peers.map(c=>c.card.model),['B','A']);
    assert.throws(()=>applyVerdict('{"decision":"switch","id":"c2","reason":"speed"}',peers,'custom',scenario));
    assert.equal(rank(cards,'custom',{...policy,priority:'speed'})[0]?.card.model,'A');
  }
});
it('requires review for singletons, strict verdict and a supported comparative change',()=>{
  const b=MODEL_EVIDENCE[0]!; const a={...b,model:'a',strengths:['code-review'],costUsdPerTask:1};
  const c={...b,model:'c',strengths:[],costUsdPerTask:1,benchmark:{...b.benchmark!,codingPct:b.benchmark!.codingPct!+3}};
  const peers=rank([a,c],'code-review'); assert.equal(applyVerdict('{"decision":"approve"}',peers,'custom',scenario).candidate.card.model,'a');
  assert.equal(applyVerdict('{"decision":"switch","id":"c2","reason":"quality"}',peers,'custom',scenario).candidate.card.model,'c');
  for(const output of ['{}','```json','{"decision":"abstain"}','{"decision":"approve","extra":true}','{"decision":"switch","id":"c3","reason":"quality"}']) assert.throws(()=>applyVerdict(output,[peers[0]!],'custom',scenario));
});
it('scoped routine work selects a competent specialist, not the most expensive reasoning tier; a poor singleton still fails',()=>{
  const repo=rank(MODEL_EVIDENCE,'quick'); assert.equal(repo[0]?.card.model,'gpt-6.2-sol');
  const terminal=rankCandidates(MODEL_EVIDENCE,caps(MODEL_EVIDENCE),policy,'debugging',{...scenario,workload:'terminal'}); assert.equal(terminal[0]?.card.model,'gpt-6.2-sol');
  const weak={...MODEL_EVIDENCE[2]!,benchmark:{...MODEL_EVIDENCE[2]!.benchmark!,codingPct:15}}; assert.equal(rank([weak],'quick').length,0);
  const base=MODEL_EVIDENCE[0]!;
  const paired=rank([{...base,model:'a',strengths:[],costUsdPerTask:1,durationSeconds:11},{...base,model:'b',costUsdPerTask:2,durationSeconds:10,benchmark:{...base.benchmark!,codingPct:base.benchmark!.codingPct!-4}}],'code-review');
  assert.equal(paired.length,2);assert.throws(()=>applyVerdict('{"decision":"switch","id":"c2","reason":"task-fit"}',paired,'code-review',scenario));
  const astra=rank(MODEL_EVIDENCE.filter(c=>c.model==='gpt-6.2-astra'),'custom'); assert.equal(astra.length,2);assert.equal(astra[0]?.card.effort,'high');
  assert.throws(()=>applyVerdict('{"decision":"switch","id":"c2","reason":"quality"}',astra,'custom',scenario));
});
it('can correct a real-card visual nomination for the specific deliverable without inventing quality or bypassing cost',()=>{
  const s=scenarioSchema.parse({depth:'routine',workload:'visual',focus:'interaction'});
  const choices=rankCandidates(MODEL_EVIDENCE,caps(MODEL_EVIDENCE),policy,'custom',s);const neon=choices.find(x=>x.card.model==='gemini-4-neon')!;
  assert.notEqual(neon,choices[0]);assert.equal(applyVerdict(JSON.stringify({decision:'switch',id:neon.token,reason:'task-fit'}),choices,'custom',s).candidate.card.model,neon.card.model);
});
it('serializes only bounded fields even if callers pass extra task data/custom ids',()=>{
  const payload=reviewerPayload(rank(MODEL_EVIDENCE),'private-custom-label',{...scenario,...{task:'TASK_SENTINEL',cwd:'/private/work'}} ,'balanced');
  assert.equal(JSON.parse(payload).category,'custom'); assert.doesNotMatch(payload,/TASK_SENTINEL|private/);
});
