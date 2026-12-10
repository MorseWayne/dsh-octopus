import * as React from 'react';
import { BUILTIN_LIST } from '../core/categories.ts';
import { effectiveLocalAgentsConfig, localDiscoveryKey, recommendScenarioRoutes, type LocalAgentsConfig } from '../core/local-agents.ts';
import type { ModelCatalog } from '../core/recommendations.ts';
import { SCENARIO_GROUPS, type RouteEndpoint, type ScenarioRouteRule } from '../core/scenario-routing.ts';
import { localStatusView } from './local-agent-status.ts';
import { OctopusSelect } from './OctopusSelect.tsx';
import type { RoutingDraft, RoutingEditor } from './routing-editor.ts';
import type { Translate } from './settings-copy.ts';

export function ScenarioRoutes({ t, draft, editor, catalog, disabled, savedAgents, children }: {
  t: Translate; draft: RoutingDraft; editor: RoutingEditor; catalog: ModelCatalog | undefined;
  disabled: boolean; savedAgents: LocalAgentsConfig | undefined; children: React.ReactNode;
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
  const effortOptions = new Set(['low','medium','high','xhigh','max']);
  for (const status of local) for (const model of status.models) for (const effort of model.efforts) effortOptions.add(effort);
  for (const group of catalog?.groups ?? []) for (const model of group.models) {
    for (const effort of model.reasoning?.efforts ?? []) effortOptions.add(effort.id);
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
    function edit(key: keyof ScenarioRouteRule, value: string) {
      const next = {...rule};
      if (!value) delete next[key];
      else if (key === 'effort') next.effort = value;
      else next[key] = JSON.parse(value) as RouteEndpoint;
      editor.setScenarioRule(id,next);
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
        <OctopusSelect disabled={disabled} aria-label={name + ' · ' + t('routeEffort')} value={rule.effort ?? 'auto'}
        options={[{value:'auto',label:t('routeAuto')}, ...[...new Set([...effortOptions, ...(rule.effort && rule.effort !== 'auto' ? [rule.effort] : [])])].map(value => ({value,label:value}))]}
        onChange={v => edit('effort',v === 'auto' ? '' : v)}/></div>
    </div>;
  }
  return <section className="dtr-section">
    <style>{'.dtr-scenario-row{display:grid;grid-template-columns:minmax(7em,1fr) repeat(2,minmax(0,1.6fr)) minmax(7em,.9fr);align-items:center;gap:.65rem;padding:.55rem 0;border-bottom:1px solid var(--dtr-border-soft)}.dtr-scenario-row>*{min-width:0}.dtr-scenario-cell{display:grid;gap:.25rem}.dtr-scenario-label{display:none}@media(max-width:640px){.dtr-scenario-row{grid-template-columns:1fr 1fr}.dtr-scenario-head{display:none}.dtr-scenario-label{display:block}}'}</style>
    <div className="dtr-local-cards-head"><h3>{t('scenarioRouting')}</h3>
      <button type="button" disabled={disabled || busy} onClick={async () => {
        setFillNotice(false);
        const result = await editor.fillScenarioRoutes(async () => {
          await status.load(true);
          const localAgents = editor.getSnapshot().draft?.localAgents;
          const available = (status.snapshot().error ? [] : status.snapshot().agents ?? []).filter(s => localAgents?.agents[s.id]?.enabled !== false);
          return recommendScenarioRoutes(available,catalog);
        });
        setFillNotice(result === 'empty');
      }}>{t('scenarioFill')}</button></div>
    {fillNotice && <p role="status">{t('scenarioEmpty')}</p>}
    {error && <p role="status">{t('localAgentsProbeUnavailable',{error})}</p>}
    <div className="dtr-scenario-row dtr-scenario-head"><span/><strong>{t('routePrimary')}</strong><strong>{t('routeFallback')}</strong><strong>{t('routeEffort')}</strong></div>
    {SCENARIO_GROUPS.map(g => row(g.id,g[locale]))}
    <details className="dtr-advanced"><summary>{t('scenarioDetail')}</summary>
      {row('*',t('routeGlobal'))}
      {BUILTIN_LIST.map(c => row(c.id,c[locale].name,<input type="checkbox" aria-label={c[locale].name} disabled={disabled}
        checked={draft.builtins[c.id].enabled} onChange={e => editor.setBuiltinEnabled(c.id,e.target.checked)}/>))}
      {draft.custom.map(c => row(c.id,c.name || c.id))}
      {children}
    </details>
  </section>;
}
