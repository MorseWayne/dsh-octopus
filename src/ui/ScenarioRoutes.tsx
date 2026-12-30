import * as React from 'react';
import { BUILTINS, BUILTIN_LIST, type BuiltinId } from '../core/categories.ts';
import { LOCAL_AGENT_IDS, automaticParticipation, effectiveLocalAgentsConfig, availableModelEfforts,
  localAgentEnabled, localDiscoveryKey, type LocalAgentsConfig } from '../core/local-agents.ts';
import { SCENARIO_GROUPS, scenarioGroup, type RouteEndpoint, type ScenarioRouteRule } from '../core/scenario-routing.ts';
import { deriveAgentTabTitle } from './local-agent-tabs.ts';
import { localStatusView } from './local-agent-status.ts';
import { displayAccount, namedOptions } from './account-options.ts';
import { localModelOptions, modelOnly } from './route-models.ts';
import { OctopusSelect } from './OctopusSelect.tsx';
import type { RoutingDraft, RoutingEditor } from './routing-editor.ts';
import type { Translate } from './settings-copy.ts';
import { RoleProfilesEditor } from './RoleProfilesEditor.tsx';

export function hasScenarioRuleOverride(rule: ScenarioRouteRule | undefined): boolean {
  return Boolean(rule && (rule.primary || rule.fallback || rule.effort || rule.profile || rule.needsLocalTarget));
}

export function groupCategoryOverrides(
  routes: Readonly<Record<string, ScenarioRouteRule>> | undefined,
  groupId: string,
): readonly BuiltinId[] {
  const group = SCENARIO_GROUPS.find(g => g.id === groupId);
  if (!group || !routes) return [];
  return group.categories.filter(catId => catId !== groupId && hasScenarioRuleOverride(routes[catId]));
}

export function editScenarioRule(rule:ScenarioRouteRule, key: "primary" | "fallback" | "effort", value:string,
  supported:(endpoint:RouteEndpoint | undefined)=>readonly string[]):ScenarioRouteRule {
  const next = {...rule};
  if (!value) delete next[key];
  else if (key === 'effort') next.effort = value;
  else {
    const endpoint = JSON.parse(value) as RouteEndpoint;
    if (endpoint.channel !== 'local') throw new Error('Choose a local agent.');
    if (next.needsLocalTarget && key === 'fallback') delete next.primary;
    delete next.needsLocalTarget;
    next[key] = endpoint;
  }
  const before = rule.primary ?? rule.fallback;
  const after = next.primary ?? next.fallback;
  if (before !== after && next.effort && !supported(after).includes(next.effort)) delete next.effort;
  return next;
}

export function ScenarioRoutes({ t, draft, editor, disabled, savedAgents,
  status = localStatusView(localDiscoveryKey(effectiveLocalAgentsConfig(savedAgents))), children, headingId }: {
  headingId?: string;
  t: Translate; draft: RoutingDraft; editor: RoutingEditor;
  disabled: boolean; children: React.ReactNode;
  savedAgents?: LocalAgentsConfig | undefined;
  status?: ReturnType<typeof localStatusView>;
}) {
  const locale = t('language') === 'zh' ? 'zh' : 'en';
  const discovery = React.useSyncExternalStore(status.subscribe,status.snapshot,status.snapshot);
  const { error } = discovery;
  React.useEffect(() => { void status.load(false); }, [status]);
  const config = effectiveLocalAgentsConfig(draft.localAgents);
  const saved = effectiveLocalAgentsConfig(savedAgents);
  const busy = discovery.busy;
  const refreshModels = () => status.load(true);
  const local = (discovery.error ? [] : discovery.agents ?? []).filter(s => localAgentEnabled(config, s.id, s.manifest));
  const options = localModelOptions(local);
  const byValue = new Map(options.map(o => [o.value, o]));
  const modelOptions = {
    primary: [{ value:'', label:t('octopusAuto') }, ...byValue.values()],
    fallback: [{ value:'', label:t('routeNone') }, ...byValue.values()],
  };
  const participationHint = React.useId();
  function efforts(endpoint:RouteEndpoint | undefined) {
    if (!endpoint) return [];
    if (endpoint.channel !== 'local') return [];
    const agentStatus = status.snapshot().agents?.find(s => s.id === endpoint.agent);
    const model = agentStatus?.models.find(m => m.id === endpoint.model);
    return model && agentStatus ? availableModelEfforts(agentStatus, model, endpoint.accountId) ?? [] : [];
  }
  const routes = draft.scenarioRoutes ?? {};
  const pending = Object.keys(routes).filter(id => routes[id]?.needsLocalTarget);
  const detailOverrideCount =
    BUILTIN_LIST.filter(c => c.id !== 'code-review' && hasScenarioRuleOverride(routes[c.id])).length +
    draft.custom.filter(c => hasScenarioRuleOverride(routes[c.id])).length;
  const profiles = Object.values(draft.profiles ?? {});

  const formatEndpointLabel = (e: RouteEndpoint | undefined, showAutoAccount = false, fallbackNone = false): string => {
    if (!e) return t(fallbackNone ? 'routeNone' : 'octopusAuto');
    if (e.channel === 'dsh') return (locale === 'zh' ? '旧路由，需重选 · ' : 'Legacy, reselect · ') + e.provider + ' / ' + e.model;
    const executor = local.find(a => a.id === e.agent);
    const agentName = executor?.label ?? e.agent;
    const accountSuffix = e.accountId
      ? ' · ' + displayAccount(e.accountId, executor?.accounts, t('octopusAccount'))
      : (showAutoAccount ? ' · ' + t('scenarioPreviewAutoAccount') : '');
    return agentName + ' / ' + e.model + accountSuffix;
  };

  function row(
    id: string,
    name: string,
    toggle?: React.ReactNode,
    badge?: React.ReactNode,
    meta?: React.ReactNode,
    clearable = false,
  ) {
    const rule = routes[id] ?? {};
    const hasOverride = hasScenarioRuleOverride(rule);
    const boundProfile = rule.profile ? draft.profiles?.[rule.profile] : undefined;
    const supported = efforts(rule.primary ?? rule.fallback);
    const savedLock = rule.effort && rule.effort!=='auto' && !supported.includes(rule.effort);
    function edit(key: "primary" | "fallback" | "effort", value: string) {
      editor.setScenarioRule(id,editScenarioRule(rule,key,value,efforts));
    }
    function editProfile(value: string) {
      const next = { ...rule };
      if (value) next.profile = value;
      else delete next.profile;
      editor.setScenarioRule(id, next);
    }
    return <div className="dtr-scenario-row" key={id}>
      <div className="dtr-scenario-name">
        <strong>{toggle}{name}{badge}
          {rule.needsLocalTarget && <span className="dtr-warning">
            {rule.primary ? (locale === 'zh' ? ' 原备选可能收费，请核对后启用。' : ' Former fallback may incur charges. Review before enabling.') :
              (locale === 'zh' ? ' 需重选' : ' Reselect')}
            {rule.primary && <button type="button" disabled={disabled}
              onClick={() => editor.setScenarioRule(id, {primary: rule.primary!, ...(rule.effort && {effort:rule.effort})})}>
              {locale === 'zh' ? '采用原备选' : 'Use former fallback'}
            </button>}
            <button type="button" disabled={disabled}
              onClick={() => editor.setScenarioRule(id, rule.effort ? {effort: rule.effort} : {})}>
              {locale === 'zh' ? '解除暂停，按本地规则选路' : 'Resume local routing'}
            </button>
          </span>}
        </strong>
        {(meta || (clearable && hasOverride) || profiles.length > 0) && (
          <div className="dtr-scenario-meta">
            {meta}
            {boundProfile && <span className="dtr-muted" data-role-profile={boundProfile.profileId}>
              {locale === 'zh' ? '角色' : 'Role'}: <code>{boundProfile.profileId}</code> · {boundProfile.name} · {boundProfile.memoryMode === 'disabled' ?
                (locale === 'zh' ? '记忆关闭' : 'memory off') : (locale === 'zh' ? 'Mnemon 只读' : 'Mnemon read-only')}
            </span>}
            {clearable && hasOverride && (
              <button
                type="button"
                className="dtr-link"
                disabled={disabled}
                data-clear-override={id}
                onClick={() => editor.setScenarioRule(id, {})}
              >
                {t('scenarioClearOverride')}
              </button>
            )}
            {profiles.length > 0 && <span className="dtr-scenario-profile-select">
              <OctopusSelect disabled={disabled} size="sm" aria-label={name + ' · ' + (locale === 'zh' ? '角色' : 'Role')}
                value={rule.profile ?? ''} onChange={editProfile}
                options={[{ value: '', label: locale === 'zh' ? '无角色' : 'No role' }, ...profiles.filter(profile => profile.enabled).map(profile => ({
                  value: profile.profileId, label: `${profile.name} (${profile.profileId})`,
                }))]}/>
            </span>}
          </div>
        )}
      </div>
      {(['primary','fallback'] as const).map(key => {
        const endpoint = rule[key];
        const target = endpoint?.channel === 'local' ? endpoint : undefined;
        const executor = target && local.find(a => a.id === target.agent);
        const choices = executor && target ? namedOptions(executor, locale === 'zh', target.model) : [];
        const value = endpoint ? JSON.stringify(modelOnly(endpoint)) : '';
        const option = byValue.get(value);
        const missing = !!endpoint && !option && !busy;
        const binding = target?.accountId;
        const stale = binding && !choices.some(c => c.value === binding);
        const title = t(key === 'primary' ? 'routePrimary' : 'routeFallback');
        const aria = name + ' · ' + title;
        function pickModel(value: string) {
          if (value && binding) {
            const next = JSON.parse(value) as RouteEndpoint;
            if (next.channel === 'local' && next.agent === target?.agent) {
              value = JSON.stringify({ ...next, accountId: binding });
            }
          }
          edit(key, value);
        }
        function pickAccount(accountId: string) {
          if (!target) return;
          edit(key, JSON.stringify({ ...modelOnly(target), ...(accountId && { accountId }) }));
        }
        return <div key={key} className="dtr-scenario-cell">
          <span className="dtr-scenario-label">{title}</span>
          <OctopusSelect disabled={disabled} aria-label={aria}
            value={value} onChange={pickModel} missingLabel={endpoint && formatEndpointLabel(modelOnly(endpoint))}
            searchable searchPlaceholder={t('searchModels')} emptyText={t('noModels')} allGroupsLabel={t('routeAllProviders')}
            minMenuWidth={320} aria-invalid={missing || !!option?.disabled}
            options={modelOptions[key]}/>
          {missing && <small className="dtr-text-warn">{t('routeStaleModel')}</small>}
          {!!choices.length && <OctopusSelect disabled={disabled || busy} size="sm"
            aria-label={aria + ' · ' + t('octopusAccount')} aria-invalid={!!stale}
            value={binding ?? ''} onChange={pickAccount} options={[
              {value:'', label: t('scenarioPreviewAutoAccount')},
              ...(stale ? [{value:binding, label:displayAccount(binding, executor?.accounts,t('octopusAccount')),disabled:true}] : []),
              ...choices,
            ]}/>}
          {stale && <span className="dtr-text-warn" role="status">
            {t('routeStaleAccount')}
            <button type="button" className="dtr-link" disabled={disabled} onClick={() => pickAccount('')}>
              {t('routeClearPin')}
            </button>
          </span>}
          {binding && !stale && <small>{choices.find(c => c.value === binding)?.detail}</small>}
        </div>;
      })}
      <div className="dtr-scenario-cell"><span className="dtr-scenario-label">{t('routeEffort')}</span>
        {!supported.length && !savedLock && (rule.primary || rule.fallback)
          ? <span className="dtr-muted">{locale==='zh'?'使用模型默认强度':'Use model default'}</span>
          : <OctopusSelect disabled={disabled || (!supported.length && !savedLock)} aria-label={name + ' · ' + t('routeEffort')} value={rule.effort ?? 'auto'}
        options={[{value:'auto',label:t('routeAuto')}, ...(savedLock ? [{value:rule.effort!,label:rule.effort+' · '+(locale==='zh'?'已保存':'saved'),disabled:true}] : []), ...supported.map(value => ({value,label:value}))]}
        onChange={v => edit('effort',v === 'auto' ? '' : v)}/>}</div>
    </div>;
  }
  return <section className="dtr-section">
    {pending.length > 0 && <p role="status" className="dtr-warning">
      {locale === 'zh' ? '旧 DSH 目标已暂停。请在下方或展开分类明细，选择本地模型或解除暂停。' :
        'Legacy DSH targets are paused. Choose local models or resume routing below, including in category details.'}
      {' '}{pending.join(', ')}
    </p>}
    <div className="dtr-local-cards-head"><h3 id={headingId} tabIndex={-1}>{t('scenarioRouting')}</h3>
      <div className="dtr-scenario-actions">
        <button type="button" disabled={busy} onClick={() => void refreshModels()}>{t('routeRefresh')}</button>
      </div>
    </div>
    {profiles.length > 0 && <details className="dtr-advanced" open>
      <summary>{locale === 'zh' ? '角色配置与记忆状态' : 'Role profiles and memory status'}</summary>
      <div className="dtr-muted">
        {locale === 'zh' ? '角色只补充职责和输出契约，模型与账号仍由下方路由决定。Mnemon 由宿主负责存储和写入。' :
          'Profiles add responsibilities and output contracts. Models and accounts remain controlled by the route below. DSH owns Mnemon storage and writes.'}
      </div>
      {profiles.map(profile => <div className="dtr-scenario-meta" key={profile.profileId} data-role-profile-card={profile.profileId}>
        <code>{profile.profileId}</code><span>{profile.name}</span><span>r{profile.revision}</span>
        <span className={profile.enabled ? 'dtr-pill' : 'dtr-pill dtr-pill-muted'}>{profile.enabled ?
          (locale === 'zh' ? '启用' : 'enabled') : (locale === 'zh' ? '停用' : 'disabled')}</span>
        <span className="dtr-pill">{profile.memoryMode === 'disabled' ?
          (locale === 'zh' ? 'Mnemon 关闭' : 'Mnemon off') : (locale === 'zh' ? 'Mnemon 只读' : 'Mnemon read-only')}</span>
      </div>)}
    </details>}
    <fieldset className="dtr-participants" aria-describedby={participationHint}>
      <legend>{t('routeParticipants')}</legend>
      <div className="dtr-participant-options">
        {LOCAL_AGENT_IDS.map(id => {
          const entry = config.agents[id];
          const label = deriveAgentTabTitle(id, undefined, t);
          const enabled = !!entry?.enabled;
          const selected = automaticParticipation(id, config);
          const pending = selected !== automaticParticipation(id, saved) || enabled !== localAgentEnabled(saved, id);
          return <label key={id} className="dtr-check">
            <input type="checkbox" data-auto-agent={id} disabled={disabled || !enabled}
              checked={enabled && selected} aria-label={label}
              onChange={event => {
                if (!entry?.enabled) return;
                editor.edit({...draft, localAgents: {...config, agents: {...config.agents,
                  [id]: {...entry, autoParticipate: event.currentTarget.checked}}}});
              }}/>
            {label}
            {!enabled && <span className="dtr-muted">{t('localAgentsStatusDisabled')}</span>}
            {pending && <span className="dtr-text-warn">{t('routePending')}</span>}
          </label>;
        })}
      </div>
      <div className="dtr-muted" id={participationHint}>
        {t('routeParticipationHint')}
      </div>
    </fieldset>
    {(routes['*']?.primary || routes['*']?.fallback) && <p className="dtr-muted">{locale==='zh'?'已设置全局兜底模型。没有更具体的规则时使用该模型。':'A global fallback model is configured. It applies when no more specific rule matches.'}</p>}
    {error && <p role="status">{t('localAgentsProbeUnavailable',{error})}</p>}
    <div className="dtr-scenario-row dtr-scenario-head"><span/><strong>{t('routePrimary')}</strong><strong>{t('routeFallback')}</strong><strong>{t('routeEffort')}</strong></div>
    {SCENARIO_GROUPS.map(g => {
      const overrides = groupCategoryOverrides(routes, g.id);
      const disabledBadge = g.id === 'code-review' && !draft.builtins['code-review'].enabled
        ? <span className="dtr-pill dtr-pill-muted">{t('disabledBadge')}</span>
        : null;
      const overrideBadge = overrides.length > 0
        ? <span className="dtr-pill dtr-pill-warn" data-group-overrides={overrides.join(',')}>
            {t('scenarioGroupOverrides', {
              count: overrides.length,
              names: overrides.map(catId => BUILTINS[catId][locale].name).join(locale === 'zh' ? '、' : ', '),
            })}
          </span>
        : null;
      return row(
        g.id,
        g[locale],
        undefined,
        disabledBadge || overrideBadge ? <>{disabledBadge}{overrideBadge}</> : undefined,
      );
    })}
    <details className="dtr-advanced"><summary>{t('scenarioDetail')}{detailOverrideCount > 0 && (
      <span className="dtr-pill dtr-pill-warn" data-detail-overrides={detailOverrideCount}>
        {t('scenarioDetailOverridesBadge', { count: detailOverrideCount })}
      </span>
    )}</summary>
      {row('*',t('routeGlobal'), undefined, undefined, undefined, true)}
      {BUILTIN_LIST.map(c => c.id === 'code-review'
        ? (
          <div className="dtr-scenario-toggle-only" key={c.id} data-category-toggle="code-review">
            <label className="dtr-check">
              <input
                type="checkbox"
                aria-label={c[locale].name}
                disabled={disabled}
                checked={draft.builtins[c.id].enabled}
                onChange={e => editor.setBuiltinEnabled(c.id, e.currentTarget.checked)}
              />
              <strong>{c[locale].name}</strong>
              {!draft.builtins[c.id].enabled && (
                <span className="dtr-pill dtr-pill-muted">{t('codeReviewDisabledBadge')}</span>
              )}
            </label>
            <span className="dtr-muted">{t('codeReviewGroupNote')}</span>
          </div>
        )
        : (() => {
            const parentGroup = scenarioGroup(c.id);
            const meta = (
              <span className="dtr-muted">
                <code>{c.id}</code>
                {parentGroup ? ` · ${t('scenarioMetaBelongsTo', { group: parentGroup[locale] })}` : ''}
              </span>
            );
            return row(
              c.id,
              c[locale].name,
              <input type="checkbox" aria-label={c[locale].name} disabled={disabled}
                checked={draft.builtins[c.id].enabled} onChange={e => editor.setBuiltinEnabled(c.id, e.target.checked)}/>,
              undefined,
              meta,
              true,
            );
          })()
      )}
      {draft.custom.map(c => row(c.id, c.name || c.id, undefined, undefined, <code className="dtr-muted">{c.id}</code>, true))}
      {children}
    </details>
    <RoleProfilesEditor draft={draft} editor={editor} disabled={disabled} locale={locale}/>
  </section>;
}
