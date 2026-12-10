import * as React from 'react';
import { BENCHMARK_PATH, basisCopy, exactMeasurement, workloadSuite, suites, suiteNames, type BenchmarkSnapshot, type SourceSnapshot, type Suite, type Measurement } from '../core/combination-benchmarks.ts';
import { SCENARIO_GROUPS } from '../core/scenario-routing.ts';
import { availableModelEfforts, previewWorkload, type ScenarioPreview, type LocalAgentStatus } from '../core/local-agents.ts';
import { OctopusSelect } from './OctopusSelect.tsx';

export function useBenchmarks() {
  const [snapshot,setSnapshot] = React.useState<BenchmarkSnapshot>({terminal:{rows:[]},frontier:{rows:[]}});
  const [busy,setBusy] = React.useState<Suite|'cache'>();
  const [error,setError] = React.useState('');
  const active = React.useRef<AbortController | undefined>(undefined);
  const load = React.useCallback(async (source?:Suite) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(source ?? 'cache');
    setError('');
    try {
      const url = new URL(BENCHMARK_PATH,document.baseURI);
      if (url.origin !== location.origin) throw new Error('Invalid host URL');
      if (source) url.searchParams.set('source',source);
      const init:RequestInit = {method:source ? 'POST':'GET',cache:'no-store',credentials:'same-origin',redirect:'error',
        headers:source ? {'x-octopus-refresh':'1'} : {},signal:AbortSignal.any([controller.signal,AbortSignal.timeout(130000)])};
      let response = await fetch(url,init);
      if (response.status===404 && url.pathname!=='/'+BENCHMARK_PATH) {
        url.pathname='/'+BENCHMARK_PATH;
        response=await fetch(url,init);
      }
      if (!response.ok) throw new Error('HTTP '+response.status);
      const next = await response.json() as BenchmarkSnapshot;
      if (!suites.every(s=>Array.isArray(next[s]?.rows))) throw new Error('Invalid benchmark snapshot');
      if (!controller.signal.aborted) setSnapshot(next);
    } catch (e) { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Offline'); }
    finally {if (active.current===controller) {active.current=undefined;setBusy(undefined);}}
  },[]);
  React.useEffect(()=>{
    void load();
    return ()=>{active.current?.abort();active.current=undefined;};
  },[load]);
  return {snapshot,busy,error,load};
}

type BoardProps = { locale:'en'|'zh'; source:ReturnType<typeof useBenchmarks>; local:readonly LocalAgentStatus[];
  recommendations:Record<string,ScenarioPreview>; disabled:boolean };
function metric(row:Measurement, cache:SourceSnapshot, zh:boolean) {
  const date = row.date ?? ((zh?'获取于 ':'retrieved ')+(cache.fetchedAt?.slice(0,10) ?? '—'));
  const ci = row.ci == null ? (zh?'误差未公布':'CI unavailable') : '95% CI ±'+row.ci+' pp';
  const unit = row.suite==='terminal' ? (zh?'总计':'total') : (zh?'每题':'per task');
  return <div key={row.url+row.agent+row.model+row.effort}>
    <div><b>{row.score.toFixed(1)}%</b> · n={row.samples} · {ci}</div>
    <meter aria-label={suiteNames[row.suite]+' '+row.agent+' '+row.model+' '+row.effort} min={0} max={100} value={row.score}/>
    <small><a href={row.url} target="_blank" rel="noreferrer">{date}</a> · {row.cost==null ? (zh?'成本未知':'cost unknown') : '$'+row.cost+' '+unit}
      {row.agentVersion && ' · v'+row.agentVersion}</small>
  </div>;
}

export function BenchmarkBoard({locale,source,local,recommendations,disabled}:BoardProps) {
  const zh = locale==='zh';
  const [group,setGroup]=React.useState('engineering');
  const [localOnly,setLocalOnly]=React.useState(true);
  const allRows = suites.flatMap(s=>source.snapshot[s].rows);
  const ready=local.flatMap(s=>s.models.flatMap(model=>{
    const efforts=availableModelEfforts(s,model);
    return efforts ? [{agent:s.id,model:model.id,efforts}] : [];
  }));
  const cacheLoaded=suites.every(s=>source.snapshot[s].fetchedAt);
  const routes = recommendations[group];
  const workload = previewWorkload(group);
  const routeLabel = (key:'primary'|'fallback') => {
    const choice=routes?.[key];
    const e=choice?.endpoint;
    return e ? (e.channel==='local'?e.agent:'DSH · '+e.provider)+' / '+e.model+' ('+(choice?.effort ?? (zh?'默认':'default'))+')' : '—';
  };
  const tuples=new Map<string,{agent:string;model:string;effort:string;exact:boolean;rows:Measurement[]}>();
  function add(agent:string,model:string,effort:string,exact:boolean,row?:Measurement) {
    const key=JSON.stringify([agent,model,effort]);
    const tuple=tuples.get(key) ?? {agent,model,effort,exact,rows:[]};
    if (row) tuple.rows.push(row);
    tuples.set(key,tuple);
  }
  for (const r of allRows) {
    const peers=ready.filter(m=>m.model===r.model && m.efforts.includes(r.effort));
    const exact=r.effort!=='unspecified' && peers.some(m=>m.agent===r.agent);
    if (!localOnly || peers.length) add(r.agent,r.model,r.effort,exact,r);
  }
  for (const m of ready) {
    if (!allRows.some(r=>r.agent===m.agent && r.model===m.model && m.efforts.includes(r.effort))) add(m.agent,m.model,'',false);
  }
  const relevant = workloadSuite(group,workload);
  const pair = relevant && routes?.primary && routes.fallback ? [routes.primary,routes.fallback]
    .map(c=>exactMeasurement(allRows,relevant,c.endpoint,c.effort)) : [];
  const columns = relevant==='frontier' ? ['frontier','terminal'] as const : suites;
  const groupModels = SCENARIO_GROUPS.find(g=>g.id===group)?.models ?? [];
  const entries=[...tuples.values()].filter(t=>groupModels.includes(t.model) || routes?.primary?.endpoint.model===t.model || routes?.fallback?.endpoint.model===t.model || group==='all')
    .sort((a,b)=>a.model.localeCompare(b.model)||a.agent.localeCompare(b.agent)||a.effort.localeCompare(b.effort));
  return <section className="dtr-section dtr-benchmark-board">
    <style>{'.dtr-benchmark-board meter{display:block;width:100%;height:.85rem;accent-color:var(--dtr-accent)}.dtr-bench-pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:1rem;margin:.4rem 0}.dtr-bench-pair>div,.dtr-benchmark-board li{overflow-wrap:anywhere}.dtr-benchmark-board ul{list-style:none;padding:0}.dtr-benchmark-board li{padding:.6rem 0;border-bottom:1px solid var(--dtr-border-soft)}'}</style>
    <h3>{zh?'代理与模型跑分':'Agent and model benchmarks'}</h3>
    <p className="dtr-muted">{zh?'成绩和费用来自公开评测，不是你的本机成功率或订阅账单。':'Scores and costs are from public evaluations, not your local success rate or subscription bill.'}</p>
    {suites.map(s=><div key={s} className="dtr-local-cards-head"><strong>{suiteNames[s]}</strong>
      <small role="status">{source.snapshot[s].error && (zh?'刷新失败 · ':'Refresh failed · ')+source.snapshot[s].error+' · '}
        {source.snapshot[s].fetchedAt ? (zh?'缓存于 ':'Cached ')+new Date(source.snapshot[s].fetchedAt!).toLocaleString(locale) : (zh?'无缓存':'No cache')}
        {!!source.snapshot[s].skipped && ' · '+(zh?'跳过无法归属的记录 ':'Unattributable records skipped: ')+source.snapshot[s].skipped}</small>
      <button type="button" aria-label={(zh?'刷新 ':'Refresh ')+suiteNames[s]} disabled={disabled || !!source.busy} onClick={()=>void source.load(s)}>
        {source.busy===s ? (zh?'刷新中…':'Refreshing…') : (zh?'刷新':'Refresh')}</button></div>)}
    {source.error && <p role="status">{zh?'无法连接主机':'Host unavailable'} · {source.error}</p>}
    <div className="dtr-inline"><OctopusSelect aria-label={zh?'筛选场景':'Filter scenario'} value={group} onChange={setGroup}
      options={[...SCENARIO_GROUPS.map(g=>({value:g.id,label:g[locale]})),{value:'all',label:zh?'全部场景':'All scenarios'}]}/>
      <label><input type="checkbox" checked={localOnly} onChange={e=>setLocalOnly(e.target.checked)}/>{zh?'仅本机可用模型':'Available local models'}</label></div>
    {group!=='all' && <><p>{zh?'开放选择预览':'Open-choice preview'} · {routes?.blocked ? (zh?'预检停止 · ':'Preflight stopped · ')+routes.blocked : routeLabel('primary')+' → '+routeLabel('fallback')}</p>
      {routes?.primary && <p>{basisCopy[routes.primary.basis][locale]} {routes.primary.comparison}</p>}
      {!relevant && routes?.primary && routes.primary.basis!=='uncovered' && <small>{(zh?'当前类别与工作类型没有对应评测。':'No suite covers this category and workload.')}</small>}
      {relevant && pair.length===2 && pair.every(r=>!!r) && <div className="dtr-bench-pair" aria-label={suiteNames[relevant]}>
        {pair.map(r=><div key={r.agent+'/'+r.model+'/'+r.effort}><strong>{r.agent} / {r.model} · {r.effort}</strong>
          {metric(r,source.snapshot[relevant],zh)}</div>)}
      </div>}
      <small>{zh?'假设常规文本任务、默认难度、当前强度配置，无额外工具需求。':'Routine text task, default difficulty, current effort profile, no additional tools.'}
        {' '}{workload} · {zh?'仅预览已知授权，派单时复核。':'Known grants only. Rechecked at dispatch.'}</small></>}
    {entries.length ? <ul>{entries.map(t=><li key={JSON.stringify([t.agent,t.model,t.effort])}>
      <strong>{t.model}</strong> · {t.agent} {t.effort} · {t.exact ? (zh?'组合匹配':'Exact combination') :
        !t.rows.length ? (cacheLoaded ? (zh?'未测':'Untested') : (zh?'尚无数据':'No data loaded')) : ready.some(m=>m.model===t.model) ? (zh?'同模型参考':'Same-model reference') : (zh?'公开记录':'Published result')}
      <div className="dtr-bench-pair">{columns.map(s=><div key={s}><small>{suiteNames[s]}</small>
        {t.rows.some(r=>r.suite===s) ? t.rows.filter(r=>r.suite===s).map(r=>metric(r,source.snapshot[s],zh)) : <div>{source.snapshot[s].fetchedAt ? (zh?'未测':'Untested') : (zh?'尚无数据':'No data loaded')}</div>}</div>)}</div>
    </li>)}</ul> : <p>{zh?'当前筛选无可显示的组合。':'No combinations match this filter.'}</p>}
  </section>;
}
