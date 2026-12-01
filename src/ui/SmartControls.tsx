import * as React from 'react';
import type {ReviewedPolicy} from '../core/reviewed-routing.ts';
import {BUILTINS,isBuiltinId} from '../core/categories.ts';
import type {CatalogIndex} from './catalog-index.ts';
import type {RoutingDraft} from './routing-editor.ts';
import type {Translate} from './settings-copy.ts';

import {possibleReviewer} from './activation-request.ts';
import {boundRows,reviewPlanId,stageAutomatic} from './activation-draft.ts';
export function SmartControls({t,draft,catalog,blocked,disabled,onEdit,onStaged}:{onStaged():void;t:Translate;draft:RoutingDraft;catalog:CatalogIndex;blocked:boolean;disabled:boolean;onEdit(d:RoutingDraft):void}) {
  const policy=draft.reviewed, priority=policy?.priority??draft.preference??'balanced';
  const [choice,setChoice]=React.useState(policy?JSON.stringify([policy.reviewer.provider,policy.reviewer.model]):'');
  const [consent,setConsent]=React.useState(false); const [plan,setPlan]=React.useState<string>();
  const previewButton=React.useRef<HTMLButtonElement>(null);
  const reviewers=[...catalog.values()].filter(p=>!p.failed&&possibleReviewer(p.id)).flatMap(p=>[...p.models.keys()].map(model=>({provider:p.id,model,key:JSON.stringify([p.id,model])})));
  const selected=reviewers.find(r=>r.key===choice), locks=boundRows(draft), fingerprint=reviewPlanId(draft,choice);
  const ok=!blocked&&!disabled&&Boolean(selected)&&consent;
  const lang=t('language')==='zh'?'zh':'en';
  function stage() {
    const next=stageAutomatic(draft,selected,plan,ok);
    if(!next)return;
    onEdit(next);setPlan(undefined);setConsent(false);onStaged();
  }
  return <><section className="dtr-section"><h3>{t('preferenceTitle')}</h3><p className="dtr-muted">{t('preferenceHint')}</p>
    <label className="dtr-field">{t('reviewPolicy')}<select disabled={disabled} value={priority} onChange={e=>{const v=e.currentTarget.value as ReviewedPolicy['priority'];onEdit({...draft,preference:v,...(policy?{reviewed:{...policy,priority:v}}:{})});}}>{(['balanced','speed','quality',...(priority==='cost'?['cost' as const]:[])] as const).map(v=><option key={v} value={v}>{t(v==='speed'?'reviewSpeed':v==='quality'?'reviewQuality':v==='cost'?'reviewCost':'reviewBalanced')}</option>)}</select></label></section>
    <section className="dtr-section"><h3>{t('smartSetup')}</h3><p>{t('setupHint')}</p><p className="dtr-muted">{t('reviewerRoles')}</p>
    {catalog.has('openai-codex')&&!possibleReviewer('openai-codex')&&<p className="dtr-muted">{t('codexReviewerUnavailable')}</p>}
    {policy&&<div className="dtr-inline"><span>{t('reviewSelect')}: {policy.reviewer.provider} / {policy.reviewer.model}</span><button type="button" disabled={disabled} onClick={()=>{const {reviewed,...rest}=draft;onEdit({...rest,preference:priority});setPlan(undefined);setConsent(false);}}>{t('restoreRules')}</button></div>}
    {blocked?<p role="status" className="dtr-warning">{t('profileRisk')}</p>:<fieldset disabled={disabled}><label className="dtr-field">{t('reviewSelect')}<select value={choice} onChange={e=>{setChoice(e.currentTarget.value);setConsent(false);setPlan(undefined);}}><option value="">{t('reviewOff')}</option>{reviewers.map(r=><option value={r.key} key={r.key}>{r.provider} / {r.model}</option>)}</select></label>
      <label className="dtr-inline"><input type="checkbox" checked={consent} disabled={!selected} onChange={e=>{setConsent(e.currentTarget.checked);setPlan(undefined);}}/>{t('reviewerConsent')}</label></fieldset>}
    <div><button type="button" ref={previewButton} disabled={!ok} onClick={()=>setPlan(fingerprint)}>{t('reviewMigration')}</button></div>
    {plan===fingerprint&&ok&&<div className="dtr-dialog"><h4>{t('migrationTitle')}</h4><p>{locks.length?t('perCategory',{count:locks.length}):t('noLocks')}</p><ul>{locks.map(r=><li key={r.id}>{isBuiltinId(r.id)?BUILTINS[r.id][lang].name:r.name}: {r.target.mode==='inherit'?t('inherit'):`${r.target.provider} / ${r.target.model} · ${r.target.reasoningEffort??t('modelDefault')}`} → {t('toAuto')}</li>)}</ul><p>{t('keepOld')}</p><div className="dtr-inline"><button type="button" onClick={()=>{setPlan(undefined);previewButton.current?.focus();}}>{t('cancel')}</button><button type="button" onClick={stage}>{t('confirmEnable')}</button></div></div>}
    </section><details className="dtr-section dtr-fold"><summary>{t('singleTitle')}</summary><p>{t('singleHint')}</p></details></>;
}
