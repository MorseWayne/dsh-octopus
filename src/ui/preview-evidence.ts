import { MODEL_EVIDENCE, type ModelEvidence } from '../core/model-evidence.ts';
import { rankCandidates, tupleKey, type LiveCapability, type ReviewedPolicy, type Scenario } from '../core/reviewed-routing.ts';
import type { CatalogIndex } from './catalog-index.ts';
import { isAllowedModelArray, type ModelAuthorizationForm } from './model-grants.ts';
export type GrantSnapshot = ReturnType<ModelAuthorizationForm['getSnapshot']>;
export function catalogStatus(c:ModelEvidence,catalog:CatalogIndex,ready:boolean) {
  if(c.retired) return 'personalUnavailable';
  const group=catalog.get(c.provider);
  if(!ready || group?.failed) return 'notVerified';
  const model=group?.models.get(c.model)?.model;
  if(!model) return 'notListed';
  return model.reasoning?.efforts.some(e=>e.id===c.effort)?'listed':'effortUnknown';
}
export function grantStatus(c:ModelEvidence,g:GrantSnapshot) {
  if(g.status!=='ready'||!isAllowedModelArray(g.value?.allowedModels)) return 'grantUnknown';
  return g.value?.enabled && g.value.allowedModels.some(r=>r.model===c.model && r.provider===c.provider)?'profileListed':'profileMissing';
}
export const samples = {
  fix:{category:'quick',workload:'repository-code',depth:'routine',focus:'debugging'}, complex:{category:'deep',workload:'repository-code',depth:'complex',focus:'cross-module'},
  terminal:{category:'verification-automation',workload:'terminal',depth:'routine',focus:'verification'}, prose:{category:'writing',workload:'prose',depth:'routine',focus:'explanation'},
} as const;
// Example of a future automatic pool; never a session authorization check. No transports.
export function previewSample(sample:keyof typeof samples,priority:ReviewedPolicy['priority'],catalog:CatalogIndex,ready:boolean,grants:GrantSnapshot,policy?:ReviewedPolicy) {
  const {category,...attrs}=samples[sample]; const scenario:Scenario={...attrs,image:false,minContextTokens:0};
  const caps=new Map<string,LiveCapability>();
  const rows=MODEL_EVIDENCE.map(card=>{const status=catalogStatus(card,catalog,ready), grant=grantStatus(card,grants);
    if(status==='listed' && grant==='profileListed') caps.set(tupleKey(card),{image:false,contextTokens:null,efforts:[card.effort]});
    return {card,status,grant} as const;});
  const options:ReviewedPolicy={mode:'required',reviewer:{provider:'offline',model:'offline',allowScenarioData:true},...policy,priority};
  const ranked=rankCandidates(MODEL_EVIDENCE,caps,options,category,scenario);
  const keys=new Set(ranked.map(r=>tupleKey(r.card)));
  return {top:ranked[0]?.card,rows:rows.map(r=>({...r,reason:r.status!=='listed'?r.status:r.grant!=='profileListed'?r.grant:keys.has(tupleKey(r.card))?'shortlisted' as const:rankCandidates([r.card],caps,options,category,scenario).length?'outsidePeers' as const:'taskUnsuitable' as const}))};
}
