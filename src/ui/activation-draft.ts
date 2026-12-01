import type {ReviewedPolicy} from '../core/reviewed-routing.ts';
import type {RoutingDraft} from './routing-editor.ts';
import { sameReviewerRoute, type ReviewerRoute } from './activation-request.ts';

export type SelectableRoutingMode = 'fixed' | 'smart';

export function routingEditorMode(draft: Pick<RoutingDraft, 'reviewed' | 'smart'>): SelectableRoutingMode | 'legacy-reviewed' {
  return draft.reviewed ? 'legacy-reviewed' : draft.smart ? 'smart' : 'fixed';
}

/** Changing modes is draft-only. Legacy review requires its own acknowledged
 * downgrade; its reviewer consent never carries over to best-effort review.
 * Smart mode requires a reviewer before saving, though the draft may temporarily
 * leave it unset right after toggling on so the user can pick one inline. */
export function stageRoutingMode(
  draft: RoutingDraft,
  mode: SelectableRoutingMode,
  confirmedLegacy = false,
  initialReviewer?: ReviewerRoute,
): RoutingDraft | undefined {
  const current = routingEditorMode(draft);
  if (current === mode || (current === 'legacy-reviewed' && !confirmedLegacy)) return undefined;
  const { reviewed: _legacy, smart: _smart, ...unchanged } = draft;
  if (mode === 'fixed') return unchanged;
  return {
    ...unchanged,
    smart: {
      mode: 'best-effort',
      ...(initialReviewer ? { reviewer: { provider: initialReviewer.provider, model: initialReviewer.model, allowScenarioData: true } } : {}),
    },
    candidatePool: draft.candidatePool ?? [],
  };
}

/** Update or clear the draft's smart-routing reviewer. Explicitly setting a reviewer records consent in the draft;
 * saving requires a selected reviewer whenever smart routing is enabled. */
export function stageSmartReviewer(draft: RoutingDraft, reviewer: ReviewerRoute | undefined, confirmed = true): RoutingDraft | undefined {
  if (!draft.smart || draft.reviewed || sameReviewerRoute(draft.smart.reviewer, reviewer) || (reviewer && !confirmed)) return undefined;
  return {
    ...draft,
    smart: {
      mode: 'best-effort',
      ...(reviewer ? { reviewer: { provider: reviewer.provider, model: reviewer.model, allowScenarioData: true } } : {}),
    },
  };
}

/** List only active category locks the automatic overlay would make dormant; do not mutate bindings. */
export function boundRows(draft:RoutingDraft) {
  const all=[...Object.entries(draft.builtins).map(([id,c])=>({...c,id,name:id})),...draft.custom];
  return all.filter(c=>c.enabled&&(c.binding.mode!=='default'||draft.defaultTarget.mode==='explicit'))
    .map(c=>({id:c.id,name:c.name,target:c.binding.mode==='default'?draft.defaultTarget:c.binding}));
}
export const reviewPlanId=(draft:RoutingDraft,choice:string)=>JSON.stringify([draft,choice]);
/** A local draft only. Caller must pass live readiness again and save using the host revision. */
export function stageAutomatic(draft:RoutingDraft, reviewer:{provider:string;model:string}|undefined, plan:string|undefined, confirmed:boolean):RoutingDraft|undefined {
  if(draft.smart||!confirmed||!reviewer||plan!==reviewPlanId(draft,JSON.stringify([reviewer.provider,reviewer.model]))) return undefined;
  const priority:ReviewedPolicy['priority']=draft.reviewed?.priority??draft.preference??'balanced';
  return {...draft,preference:priority,reviewed:{...draft.reviewed,mode:'required',priority,useAutomaticPool:true,reviewer:{provider:reviewer.provider,model:reviewer.model,allowScenarioData:true}}};
}
