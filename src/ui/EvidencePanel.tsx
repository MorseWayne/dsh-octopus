import * as React from 'react';
import { MODEL_EVIDENCE } from '../core/model-evidence.ts';
import { atlasForRoute } from '../core/capability-atlas.ts';
import type { ReviewedPolicy } from '../core/reviewed-routing.ts';
import { previewSample,samples,type GrantSnapshot } from './preview-evidence.ts';
import type { CatalogIndex } from './catalog-index.ts';
import { emptySampleReason } from './empty-sample.ts';
import type { Pool } from './pool-selection.ts';
import type { Translate } from './settings-copy.ts';

export function TaskPreview({t,catalog,ready,grants,priority,policy,candidatePool,smart,enabledCategories}:{candidatePool:Pool|undefined;t:Translate;catalog:CatalogIndex;ready:boolean;grants:GrantSnapshot;priority:ReviewedPolicy['priority'];policy:ReviewedPolicy|undefined;smart:boolean;enabledCategories:readonly string[]}) {
  const [sample,setSample]=React.useState<keyof typeof samples>('fix');
  const view=React.useMemo(()=>previewSample(sample,priority,catalog,ready,grants,policy,candidatePool,smart),[sample,priority,catalog,ready,grants,policy,candidatePool,smart]);
  const disabledCategory=!enabledCategories.includes(samples[sample].category);
  const undocumented=(candidatePool??[]).filter(r=>!(smart&&atlasForRoute(r.provider,r.model))&&!MODEL_EVIDENCE.some(c=>!c.retired&&c.provider===r.provider&&c.model===r.model&&(r.effort===undefined||c.effort===r.effort)));
  const unavailable=(smart?candidatePool??[]:[]).filter(r=> !undocumented.includes(r)&&!view.rows.some(row=>row.card.provider===r.provider&&row.card.model===r.model&&(r.effort===undefined||row.card.effort===r.effort)));
  const missingReason=(r:NonNullable<Pool>[number])=> !ready||catalog.get(r.provider)?.failed?'notVerified':!catalog.get(r.provider)?.models.has(r.model)?'notListed':'effortUnknown';
  const noNominee=unavailable.length&&!view.rows.length?missingReason(unavailable[0]!):emptySampleReason(view.rows,ready,candidatePool?.length===0,undocumented.length>0);
  const zh=t('language')==='zh', top=disabledCategory?undefined:view.top;
  const historical=(r:NonNullable<Pool>[number])=>smart&&atlasForRoute(r.provider,r.model)?.stage==='historical';
  const historyNote=zh?'该型号仅作历史参考，不自动提名。':'Historical reference only; not nominated automatically.';
  const historyOnly=unavailable.length>0&&unavailable.every(historical)&&!undocumented.length&&!view.rows.length;
  const score=sample==='terminal'?top?.benchmark?.terminalPct:top?.benchmark?.codingPct;
  return <section className="dtr-section dtr-bench"><h3>{t('tryTask')}</h3>
    <div className="dtr-sample"><label className="dtr-field">{t('sampleKnob')}<select value={sample} onChange={e=>setSample(e.currentTarget.value as keyof typeof samples)}>{(Object.keys(samples) as (keyof typeof samples)[]).map(s=><option key={s} value={s}>{t(s)}</option>)}</select></label>
    <div className="dtr-result" aria-live="polite"><small>{t('sampleNominee')}</small><strong>{disabledCategory?(zh?'此任务类别未启用':'This category is disabled'):top?`${top.provider} / ${top.model} · ${top.effort}`:historyOnly?historyNote:t(noNominee)}</strong></div></div>
    {top&&<p>{sample!=='prose'&&(score==null?(zh?'依据静态任务能力资料；此档没有对应的公开跑分。':'Based on documented task fit; no matching benchmark for this effort.'):t('sampleCodeReason',{suite:sample==='terminal'?'Terminal-Bench 4.1':'FrontierCode-AA 2.0',score:String(score)}))} {t('samplePoolReason',{priority:t(priority==='speed'?'reviewSpeed':priority==='quality'?'reviewQuality':priority==='cost'?'reviewCost':'reviewBalanced')})}</p>}
    <p className="dtr-muted">{t('sampleDraft')} {zh?'仅本地试选，不派单、不调用裁判。实际派单还会核验当前会话权限与渠道能力。':'Local preview only: no delegation or reviewer call. Dispatch rechecks this session’s permissions and live capabilities.'}</p>
    {!disabledCategory&&<details><summary>{t('seeReasons')}</summary><ul className="dtr-breakdown">{[...undocumented,...unavailable].map(r=><li key={JSON.stringify(r)}><span>{r.provider} / {r.model}{r.effort?` · ${r.effort}`:''}</span><span>{historical(r)?historyNote:t(undocumented.includes(r)?'poolUnknownPreview':missingReason(r))}</span></li>)}{view.rows.map(r=><li key={JSON.stringify([r.card.provider,r.card.model,r.card.effort])}><span>{r.card.provider} / {r.card.model} · {r.card.effort}</span><span>{t(r.reason)}</span></li>)}</ul></details>}
  </section>;
}
