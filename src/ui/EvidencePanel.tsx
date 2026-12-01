import * as React from 'react';
import {MODEL_EVIDENCE, MODEL_EVIDENCE_VERSION} from '../core/model-evidence.ts';
import {BUILTINS,isBuiltinId} from '../core/categories.ts';
import type {ReviewedPolicy} from '../core/reviewed-routing.ts';
import {catalogStatus,grantStatus,previewSample,samples,type GrantSnapshot} from './preview-evidence.ts';
import type {CatalogIndex} from './catalog-index.ts';
import type {Translate} from './settings-copy.ts';

const groups=Array.from(new Set(MODEL_EVIDENCE.map(c=>c.model))).map(id=>MODEL_EVIDENCE.filter(c=>c.model===id));
export function PreviewAndLibrary({t,catalog,ready,grants,priority,policy,part}:{part:'preview'|'library';t:Translate;catalog:CatalogIndex;ready:boolean;grants:GrantSnapshot;priority:ReviewedPolicy['priority'];policy:ReviewedPolicy|undefined}) {
  const [sample,setSample]=React.useState<keyof typeof samples>('fix');
  const view=React.useMemo(()=>previewSample(sample,priority,catalog,ready,grants,policy),[sample,priority,catalog,ready,grants,policy]);
  const lang=t('language')==='zh'?'zh':'en';
  const fmt=(n:number|null|undefined)=>n==null?t('unknownValue'):String(n);
  return part==='preview'?<section className="dtr-section dtr-bench"><h3>{t('tryTask')}</h3>
    <div className="dtr-sample"><label className="dtr-field">{t('sampleKnob')}<select value={sample} onChange={e=>setSample(e.currentTarget.value as keyof typeof samples)}>{(Object.keys(samples) as (keyof typeof samples)[]).map(s=><option key={s} value={s}>{t(s)}</option>)}</select></label>
    <div className="dtr-result" aria-live="polite"><small>{t('sampleNominee')}</small><strong>{view.top?`${view.top.model} · ${view.top.effort}`:t(!ready?'notVerified':view.rows.every(r=>r.grant==='grantUnknown')?'grantUnknown':view.rows.some(r=>r.status==='notVerified')?'incompletePool':'sampleEmpty')}</strong></div></div>
    {view.top&&<p>{sample!=='prose'&&t('sampleCodeReason',{suite:sample==='terminal'?'Terminal-Bench 4.1':'FrontierCode-AA 2.0',score:fmt(sample==='terminal'?view.top.benchmark?.terminalPct:view.top.benchmark?.codingPct)})} {t('samplePoolReason',{priority:t(priority==='speed'?'reviewSpeed':priority==='quality'?'reviewQuality':priority==='cost'?'reviewCost':'reviewBalanced')})}</p>}
    <p className="dtr-muted">{t('sampleHint')}</p>
    <details><summary>{t('seeReasons')}</summary><ul className="dtr-breakdown">{view.rows.map(r=><li key={`${r.card.provider}/${r.card.model}/${r.card.effort}`}><span>{r.card.model} · {r.card.effort}</span><span>{t(r.reason)}</span></li>)}</ul></details>
  </section>:<section className="dtr-section dtr-library"><div className="dtr-inline"><h3>{t('modelLibrary')}</h3><span className="dtr-count">{t('libraryCount',{models:groups.length,cards:MODEL_EVIDENCE.length})}</span></div>
    <p className="dtr-muted">{t('libraryHint')}</p>{groups.map(cards=>{const first=cards[0]!;return <details key={first.model} className="dtr-evidence-row"><summary><strong>{first.model}</strong><span className="dtr-muted">{first.provider} · {cards.map(c=>c.effort).join(' / ')}</span></summary>
      {cards.map(c=><div key={c.effort} className="dtr-evidence-body"><b>{c.effort}</b><span>{t(catalogStatus(c,catalog,ready))} · {t(grantStatus(c,grants))}</span><small>{t('noSession')}</small>
        <dl><dt>{t('strengthsLabel')}</dt><dd>{c.strengths.map(s=>isBuiltinId(s)?BUILTINS[s][lang].name:s).join(' / ')}</dd>
        <dt>{t('refRates')}</dt><dd>{fmt(c.benchmark?.inputUsdPerMillion)} / {fmt(c.benchmark?.outputUsdPerMillion)}</dd>
        <dt>{t('refCode')}</dt><dd>{fmt(c.benchmark?.codingPct)} / {fmt(c.benchmark?.terminalPct)}</dd>
        <dt>{t('refTask')}</dt><dd>{fmt(c.benchmark?.usdPerTask)} / {fmt(c.benchmark?.minutesPerTask)}</dd></dl>
        {c.benchmark&&<a href={c.benchmark.source} target="_blank" rel="noreferrer">{t('benchmark')} · {MODEL_EVIDENCE_VERSION}</a>}</div>)}
      </details>;})}<p className="dtr-muted">{t('observedHint')}</p></section>;
}
