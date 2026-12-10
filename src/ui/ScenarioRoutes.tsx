import { BenchmarkBoard, useBenchmarks } from './BenchmarkBoard.tsx';
import * as React from 'react';
import { BUILTIN_LIST } from '../core/categories.ts';
import { effectiveLocalAgentsConfig, availableModelEfforts, localDiscoveryKey, scenarioPreviews, recommendScenarioRoutes, type LocalAgentsConfig } from '../core/local-agents.ts';
import type { ModelCatalog } from '../core/recommendations.ts';
import { SCENARIO_GROUPS, type RouteEndpoint, type ScenarioRouteRule } from '../core/scenario-routing.ts';
import { localStatusView } from './local-agent-status.ts';
import { OctopusSelect } from './OctopusSelect.tsx';
import type { RoutingDraft, RoutingEditor } from './routing-editor.ts';
import type { Translate } from './settings-copy.ts';

export function editScenarioRule(rule:ScenarioRouteRule, key:keyof ScenarioRouteRule, value:string,
  supported:(endpoint:RouteEndpoint | undefined)=>readonly string[]):ScenarioRouteRule {
  const next = {...rule};
  if (!value) delete next[key];
  else if (key === 'effort') next.effort = value;
  else next[key] = JSON.parse(value) as RouteEndpoint;
  const before = rule.primary ?? rule.fallback;
  const after = next.primary ?? next.fallback;
  if (before !== after && next.effort && !supported(after).includes(next.effort)) delete next.effort;
  return next;
}

export function ScenarioRoutes({ t, draft, editor, catalog, grants, disabled, savedAgents, children }: {
  t: Translate; draft: RoutingDraft; editor: RoutingEditor; catalog: ModelCatalog | undefined;
  grants: readonly {provider:string; model:string}[]; disabled: boolean; savedAgents: LocalAgentsConfig | undefined; children: React.ReactNode;
}) {
  const locale = t('language') === 'zh' ? 'zh' : 'en';
  const status = localStatusView(localDiscoveryKey(effectiveLocalAgentsConfig(savedAgents)));
  const {agents, busy, error} = React.useSyncExternalStore(status.subscribe,status.snapshot,status.snapshot);
  React.useEffect(() => { void status.load(false); }, [status]);
  const local = (agents ?? []).filter(s => draft.localAgents?.agents[s.id]?.enabled !== false);
  const endpoints: RouteEndpoint[] = local.flatMap(s => s.models.map(m => ({channel:'local' as const, agent:s.id, model:m.id})));
  for (const group of catalog?.groups ?? []) {
    for (const m of group.models) endpoints.push({channel:'dsh',provider:group.id,model:m.id});
  }
  const benchmarks=useBenchmarks();
  const config=effectiveLocalAgentsConfig(draft.localAgents);
  const rows=[...benchmarks.snapshot.terminal.rows,...benchmarks.snapshot.frontier.rows];
  const authorized=catalog && {...catalog,failures:catalog.failures.filter(f=>grants.some(p=>p.provider===f.id)),groups:catalog.groups.map(g=>({...g,models:g.models.filter(m=>grants.some(p=>p.provider===g.id && p.model===m.id))}))};
  const recommendations=scenarioPreviews(local,authorized,config,rows,draft.effortProfile,draft.scenarioRoutes,
    error || (!agents && (locale==='zh'?'等待本机探测':'Waiting for local discovery')) || undefined);
  function efforts(endpoint:RouteEndpoint | undefined) {
    if (!endpoint) return [];
    if (endpoint.channel==='dsh') return catalog?.groups.find(g=>g.id===endpoint.provider)?.models.find(m=>m.id===endpoint.model)?.reasoning?.efforts.map(e=>e.id) ?? [];
    const agentStatus=status.snapshot().agents?.find(s=>s.id===endpoint.agent);
    const model=agentStatus?.models.find(m=>m.id===endpoint.model);
    return model && agentStatus ? availableModelEfforts(agentStatus,model,endpoint.accountId) ?? [] : [];
  }
  const routes = draft.scenarioRoutes ?? {};
  const [fillNotice,setFillNotice] = React.useState(false);
  for (const rule of Object.values(routes)) {
    if (rule.primary) endpoints.push(rule.primary);
    if (rule.fallback) endpoints.push(rule.fallback);
  }
  const options = [...new Map(endpoints.map(e => [JSON.stringify(e), {
    value:JSON.stringify(e), label:(e.channel === 'dsh' ? 'DSH · ' + e.provider : e.agent === 'agy' ? 'AGY' : e.agent === 'codex' ? 'Codex' : e.agent)
      + ' / ' + e.model + (e.channel === 'local' && e.accountId ? ' · ' + e.accountId : ''),
  }])).values()];
  function row(id: string, name: string, toggle?: React.ReactNode) {
    const rule = routes[id] ?? {};
    const supported = efforts(rule.primary ?? rule.fallback);
    const savedLock = rule.effort && rule.effort!=='auto' && !supported.includes(rule.effort);
    function edit(key: keyof ScenarioRouteRule, value: string) {
      editor.setScenarioRule(id,editScenarioRule(rule,key,value,efforts));
    }
    return <div className="dtr-scenario-row" key={id}>
      <strong>{toggle}{name}</strong>
      {(['primary','fallback'] as const).map(key => <div key={key} className="dtr-scenario-cell">
        <span className="dtr-scenario-label">{t(key === 'primary' ? 'routePrimary' : 'routeFallback')}</span>
        <OctopusSelect disabled={disabled}
        aria-label={name + ' · ' + t(key === 'primary' ? 'routePrimary' : 'routeFallback')}
        value={rule[key] ? JSON.stringify(rule[key]) : ''} onChange={v => edit(key,v)}
        options={[{value:'',label:t(key === 'primary' ? 'octopusAuto' : 'routeNone')},...options]}/></div>)}
      <div className="dtr-scenario-cell"><span className="dtr-scenario-label">{t('routeEffort')}</span>
        {!supported.length && !savedLock && (rule.primary || rule.fallback)
          ? <span className="dtr-muted">{locale==='zh'?'使用模型默认强度':'Use model default'}</span>
          : <OctopusSelect disabled={disabled || (!supported.length && !savedLock)} aria-label={name + ' · ' + t('routeEffort')} value={rule.effort ?? 'auto'}
        options={[{value:'auto',label:t('routeAuto')}, ...(savedLock ? [{value:rule.effort!,label:rule.effort+' · '+(locale==='zh'?'已保存':'saved'),disabled:true}] : []), ...supported.map(value => ({value,label:value}))]}
        onChange={v => edit('effort',v === 'auto' ? '' : v)}/>}</div>
    </div>;
  }
  return <section className="dtr-section">
    <style>{'.dtr-scenario-row{display:grid;grid-template-columns:minmax(7em,1fr) repeat(2,minmax(0,1.6fr)) minmax(7em,.9fr);align-items:center;gap:.65rem;padding:.55rem 0;border-bottom:1px solid var(--dtr-border-soft)}.dtr-scenario-row>*{min-width:0}.dtr-scenario-cell{display:grid;gap:.25rem}.dtr-scenario-label{display:none}@media(max-width:640px){.dtr-scenario-row{grid-template-columns:1fr 1fr}.dtr-scenario-head{display:none}.dtr-scenario-label{display:block}}'}</style>
    <div className="dtr-local-cards-head"><h3>{t('scenarioRouting')}</h3>
      <button type="button" disabled={disabled || busy} onClick={async () => {
        setFillNotice(false);
        const result = await editor.fillScenarioRoutes(async () => {
          await status.load(true);
          const current = editor.getSnapshot().draft;
          const localAgents = current?.localAgents;
          const available = (status.snapshot().error ? [] : status.snapshot().agents ?? []).filter(s => localAgents?.agents[s.id]?.enabled !== false);
          return recommendScenarioRoutes(available,authorized,effectiveLocalAgentsConfig(localAgents),rows,current?.effortProfile,current?.scenarioRoutes,status.snapshot().error);
        },efforts);
        setFillNotice(result === 'empty');
      }}>{t('scenarioFill')}</button></div>
    <label className="dtr-field">{locale==='zh'?'未指定模型时':'When no model is specified'}
      <OctopusSelect aria-label={locale==='zh'?'未指定模型时':'When no model is specified'} disabled={disabled} value={config.priority} options={[
        {value:'local-first',label:t('localAgentsPriorityLocal')},{value:'dsh-first',label:t('localAgentsPriorityDsh')}]}
         onChange={value=>editor.edit({...draft,localAgents:{...config,priority:value==='local-first'?'local-first':'dsh-first'}})}/></label>
    {(routes['*']?.primary || routes['*']?.fallback) && <p className="dtr-muted">{locale==='zh'?'已设置全局兜底模型。没有更具体的规则时，使用该模型，而不是此通道偏好。':'A global fallback model is configured. It takes precedence over this channel preference when no more specific rule matches.'}</p>}
    {fillNotice && <p role="status">{t('scenarioEmpty')}</p>}
    {error && <p role="status">{t('localAgentsProbeUnavailable',{error})}</p>}
    <div className="dtr-scenario-row dtr-scenario-head"><span/><strong>{t('routePrimary')}</strong><strong>{t('routeFallback')}</strong><strong>{t('routeEffort')}</strong></div>
    {SCENARIO_GROUPS.map(g => row(g.id,g[locale]))}
    <BenchmarkBoard locale={locale} source={benchmarks} local={error ? [] : local} recommendations={recommendations} disabled={disabled} effortProfile={draft.effortProfile} scenarioRoutes={draft.scenarioRoutes}/>
    <details className="dtr-advanced"><summary>{t('scenarioDetail')}</summary>
      {row('*',t('routeGlobal'))}
      {BUILTIN_LIST.map(c => row(c.id,c[locale].name,<input type="checkbox" aria-label={c[locale].name} disabled={disabled}
        checked={draft.builtins[c.id].enabled} onChange={e => editor.setBuiltinEnabled(c.id,e.target.checked)}/>))}
      {draft.custom.map(c => row(c.id,c.name || c.id))}
      {children}
    </details>
  </section>;
}
