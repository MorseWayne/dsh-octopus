import type {ReviewedPolicy} from '../core/reviewed-routing.ts';
import type {RoutingDraft} from './routing-editor.ts';

/** List only active category locks the automatic overlay would make dormant; do not mutate bindings. */
export function boundRows(draft:RoutingDraft) {
  const all=[...Object.entries(draft.builtins).map(([id,c])=>({...c,id,name:id})),...draft.custom];
  return all.filter(c=>c.enabled&&(c.binding.mode!=='default'||draft.defaultTarget.mode==='explicit'))
    .map(c=>({id:c.id,name:c.name,target:c.binding.mode==='default'?draft.defaultTarget:c.binding}));
}
export const reviewPlanId=(draft:RoutingDraft,choice:string)=>JSON.stringify([draft,choice]);
/** A local draft only. Caller must pass live readiness again and save using the host revision. */
export function stageAutomatic(draft:RoutingDraft, reviewer:{provider:string;model:string}|undefined, plan:string|undefined, confirmed:boolean):RoutingDraft|undefined {
  if(!confirmed||!reviewer||plan!==reviewPlanId(draft,JSON.stringify([reviewer.provider,reviewer.model]))) return undefined;
  const priority:ReviewedPolicy['priority']=draft.reviewed?.priority??draft.preference??'balanced';
  return {...draft,preference:priority,reviewed:{...draft.reviewed,mode:'required',priority,useAutomaticPool:true,reviewer:{provider:reviewer.provider,model:reviewer.model,allowScenarioData:true}}};
}
