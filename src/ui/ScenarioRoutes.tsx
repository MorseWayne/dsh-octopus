import { BenchmarkBoard, useBenchmarks } from './BenchmarkBoard.tsx';
import * as React from 'react';
import { BUILTIN_LIST } from '../core/categories.ts';
import { LOCAL_AGENT_IDS, automaticParticipation, effectiveLocalAgentsConfig, hasAutomaticOpenCodeModel, availableModelEfforts, openCodeAnonymous, localTurnWriteBoundary,
  localAgentEnabled, localDiscoveryKey, scenarioPreviews, recommendScenarioRoutes, type LocalAgentsConfig } from '../core/local-agents.ts';
import { nativeLoginModel } from '../core/opencode-login.ts';
import { openCodeDescription } from '../core/opencode.ts';
import { SCENARIO_GROUPS, type RouteEndpoint, type ScenarioRouteRule } from '../core/scenario-routing.ts';
import { deriveAgentTabTitle } from './local-agent-tabs.ts';
import { localStatusView } from './local-agent-status.ts';
import { displayAccount, namedOptions } from './account-options.ts';
import { localModelOptions, modelOnly, openCodeIssue, openCodeModelDetail, openCodeWriteHint } from './route-models.ts';
import { mergeOpenCodeLoginStatus, useMergedLocalStatuses } from './opencode-login-client.ts';
import { OctopusSelect } from './OctopusSelect.tsx';
import type { RoutingDraft, RoutingEditor, ScenarioReplacePreview } from './routing-editor.ts';
import type { Translate } from './settings-copy.ts';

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
  status = localStatusView(localDiscoveryKey(effectiveLocalAgentsConfig(savedAgents))), children, sourcesCurrent, headingId }: {
  headingId?: string;
  sourcesCurrent(): boolean;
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
  const savedOpenCodeEnabled = saved.agents.opencode?.enabled === true;
  const { agents: mergedAgents, loginState, store: loginStore, sameOrigin } = useMergedLocalStatuses(discovery.agents, savedOpenCodeEnabled);
  const busy = discovery.busy || (savedOpenCodeEnabled && loginState.busy);
  const refreshModels = () => Promise.all([status.load(true), savedOpenCodeEnabled && sameOrigin && loginStore.refresh()]);
  function currentAgents(snapshot: typeof discovery) {
    const current = loginStore.snapshot().status;
    if (snapshot === discovery && current === loginState.status) return mergedAgents;
    return mergeOpenCodeLoginStatus(snapshot.agents, current, { savedEnabled: savedOpenCodeEnabled });
  }
  function inputs(snapshot: typeof discovery) {
    const merged = currentAgents(snapshot);
    const available = (snapshot.error ? [] : merged ?? []).filter(s => localAgentEnabled(config, s.id, s.manifest));
    const failure = snapshot.error || (!snapshot.agents ? (locale === 'zh' ? '等待本机探测' : 'Waiting for local discovery') : undefined);
    return [available, undefined, config, rows, draft.effortProfile, draft.scenarioRoutes, failure] as const;
  }
  const benchmarks = useBenchmarks();
  const rows = [...benchmarks.snapshot.terminal.rows, ...benchmarks.snapshot.frontier.rows];
  const conditions = inputs(discovery);
  const local = conditions[0];
  const recommendations = scenarioPreviews(...conditions);
  const options = localModelOptions(local, t);
  const byValue = new Map(options.map(o => [o.value, o]));
  const modelOptions = {
    primary: [{ value:'', label:t('octopusAuto') }, ...byValue.values()],
    fallback: [{ value:'', label:t('routeNone') }, ...byValue.values()],
  };
  const participationHint = React.useId();
  const ocAuto = config.agents.opencode?.enabled && automaticParticipation('opencode', config);
  const ocStatus = local.find(s => s.id === 'opencode');
  const ocIssue = ocAuto && !busy && !error && !loginState.error &&
    ((ocStatus?.code !== 'opencode_model' && openCodeIssue(ocStatus, t)) ||
      (!hasAutomaticOpenCodeModel(ocStatus) && t('routeOpenCodeExcluded')));
  function efforts(endpoint:RouteEndpoint | undefined) {
    if (!endpoint) return [];
    if (endpoint.channel !== 'local') return [];
    const agentStatus = currentAgents(status.snapshot())?.find(s => s.id === endpoint.agent);
    const model = agentStatus?.models.find(m => m.id === endpoint.model);
    return model && agentStatus ? availableModelEfforts(agentStatus, model, endpoint.accountId) ?? [] : [];
  }
  const routes = draft.scenarioRoutes ?? {};
  const pending = Object.keys(routes).filter(id => routes[id]?.needsLocalTarget);
  const [fillNotice, setFillNotice] = React.useState<{ tone: 'info' | 'warn'; text: string } | null>(null);
  const [replacePreview, setReplacePreview] = React.useState<ScenarioReplacePreview | null>(null);
  const [actionBusy, setActionBusy] = React.useState(false);

  const previewValid = replacePreview && editor.isScenarioReplacePreviewValid(replacePreview);
  const heading = React.useRef<HTMLHeadingElement>(null);
  const previewButton = React.useRef<HTMLButtonElement>(null);
  const previewRegion = React.useRef<HTMLElement>(null);
  const active = React.useRef<AbortController | null>(null);
  React.useLayoutEffect(() => {
    const controller = new AbortController();
    active.current = controller;
    return () => controller.abort();
  }, [status, benchmarks.snapshot, sourcesCurrent]);
  React.useLayoutEffect(() => {
    if (!replacePreview) return;
    previewRegion.current?.focus();
    return () => editor.cancelScenarioReplace(replacePreview);
  }, [editor, replacePreview]);

  function closePreview() {
    setReplacePreview(null);
    if (previewButton.current?.disabled) heading.current?.focus();
    else previewButton.current?.focus();
  }

  const formatEndpointLabel = (e: RouteEndpoint | undefined, showAutoAccount = false, fallbackNone = false): string => {
    if (!e) return t(fallbackNone ? 'routeNone' : 'octopusAuto');
    if (e.channel === 'dsh') return (locale === 'zh' ? '旧路由，需重选 · ' : 'Legacy, reselect · ') + e.provider + ' / ' + e.model;
    const executor = local.find(a => a.id === e.agent);
    const agentName = executor?.label ?? e.agent;
    const isNative = e.agent === 'opencode' && !!executor?.models.some(m => m.id === e.model && nativeLoginModel(m));
    const accountSuffix = e.accountId
      ? ' · ' + (e.agent === 'opencode' ? t('routeLegacyBinding') + ' · ' : '') +
          displayAccount(e.accountId, executor?.accounts, t('octopusAccount'))
      : (showAutoAccount ? ' · ' + t(e.agent === 'opencode' ? (isNative ? 'routeNativeLogin' : 'routeKeylessDefault') : 'scenarioPreviewAutoAccount') : '');
    return agentName + ' / ' + e.model + accountSuffix;
  };

  const groupTitle = (id: string): string => SCENARIO_GROUPS.find(g => g.id === id)?.[locale] ?? id;
  const actionDisabled = disabled || busy || actionBusy || Boolean(benchmarks.busy);

  async function suggest(mode: 'fill' | 'replace') {
    const signal = active.current!.signal;
    let snapshot = discovery;
    let loginModels = JSON.stringify(loginState.status?.models);
    const load = async () => {
      await refreshModels();
      snapshot = status.snapshot();
      loginModels = JSON.stringify(loginStore.snapshot().status?.models);
      return recommendScenarioRoutes(...inputs(snapshot));
    };
    const current = () => !signal.aborted && sourcesCurrent() && status.snapshot() === snapshot &&
      JSON.stringify(loginStore.snapshot().status?.models) === loginModels;
    setActionBusy(true);
    setFillNotice(null);
    setReplacePreview(null);
    try {
      if (mode === 'replace') {
        const result = await editor.prepareScenarioReplace(load, efforts, current);
        if (result.status === 'ready') setReplacePreview(result.preview);
        else setFillNotice({
          tone: result.status === 'stale' ? 'warn' : 'info',
          text: t(result.status === 'stale' ? 'previewChanged' : result.status === 'unchanged' ? 'scenarioPreviewUnchanged' : 'scenarioEmpty'),
        });
        return;
      }
      const report = await editor.fillScenarioRoutesDetailed(load, efforts, current);
      const groups = report.skippedIncompatibleIds.map(groupTitle).join(locale === 'zh' ? '、' : ', ');
      const summary = report.filledIds.length ? t('scenarioFillSummary', { filled: report.filledIds.length }) : '';
      const skipped = groups ? t('scenarioFillIncompatible', { groups }) : '';
      setFillNotice({
        tone: skipped || report.status === 'stale' ? 'warn' : 'info',
        text: [summary, skipped].filter(Boolean).join(' ') ||
          t(report.status === 'stale' ? 'previewChanged' : report.status === 'noEmpty' ? 'scenarioFillNoEmpty' : 'scenarioEmpty'),
      });
    } finally {
      setActionBusy(false);
    }
  }

  function row(id: string, name: string, toggle?: React.ReactNode, badge?: React.ReactNode) {
    const rule = routes[id] ?? {};
    const supported = efforts(rule.primary ?? rule.fallback);
    const savedLock = rule.effort && rule.effort!=='auto' && !supported.includes(rule.effort);
    function edit(key: "primary" | "fallback" | "effort", value: string) {
      editor.setScenarioRule(id,editScenarioRule(rule,key,value,efforts));
    }
    return <div className="dtr-scenario-row" key={id}>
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
      {(['primary','fallback'] as const).map(key => {
        const endpoint = rule[key];
        const target = endpoint?.channel === 'local' ? endpoint : undefined;
        const executor = target && local.find(a => a.id === target.agent);
        const choices = executor && target ? namedOptions(executor, locale === 'zh', target.model) : [];
        const value = endpoint ? JSON.stringify(modelOnly(endpoint)) : '';
        const option = byValue.get(value);
        const ocModel = target?.agent === 'opencode' && executor?.models.find(m => m.id === target.model);
        const isNative = !!ocModel && nativeLoginModel(ocModel);
        const needsKey = !!ocModel && !openCodeAnonymous(ocModel) && !isNative;
        const missing = !!endpoint && !option && !busy;
        const mixed = id === '*' || id === 'scout-quick';
        const boundary = localTurnWriteBoundary(config.writePolicy, id);
        const binding = target?.accountId;
        const stale = binding && !choices.some(c => c.value === binding);
        const title = t(key === 'primary' ? 'routePrimary' : 'routeFallback');
        const aria = name + ' · ' + title;
        function pickModel(value: string) {
          if (value && binding) {
            const next = JSON.parse(value) as RouteEndpoint;
            const nextExecutor = next.channel === 'local' ? local.find(a => a.id === next.agent) : undefined;
            const nextModel = next.channel === 'local' ? nextExecutor?.models.find(m => m.id === next.model) : undefined;
            if (next.channel === 'local' && next.agent === target?.agent && (!nextModel || !nativeLoginModel(nextModel))) {
              value = JSON.stringify({ ...next, accountId: binding });
            }
          }
          edit(key, value);
        }
        function pickAccount(accountId: string) {
          if (!target) return;
          // Clearing a legacy pin must not silently convert it into a paid native route.
          if (isNative) { if (!accountId && binding) edit(key, ''); return; }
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
          {ocModel && option && <small className="dtr-muted">
            {openCodeModelDetail(ocModel, t, !!binding && !isNative)}
          </small>}
          {ocModel && option && !stale && <small className="dtr-muted">
            {openCodeWriteHint(config, boundary, t, executor, ocModel, !!binding && !isNative)}
            {mixed && boundary !== 'read-only' && ' ' + t('ocReadCategories')}
          </small>}
          {!!choices.length && <OctopusSelect disabled={disabled || busy} size="sm"
            aria-label={aria + ' · ' + t(target?.agent === 'opencode' ? 'routeLegacyBinding' : 'octopusAccount')} aria-invalid={!!stale || (needsKey && !binding)}
            value={binding ?? ''} onChange={pickAccount} options={[
              {value:'', disabled: needsKey, label: needsKey ? t('routeNeedsAccount') : isNative ? t('routeNativeDefault') : t(target?.agent === 'opencode' ? 'routeKeylessDefault' : 'scenarioPreviewAutoAccount')},
              ...(stale ? [{value:binding, label:displayAccount(binding, executor?.accounts,t('octopusAccount')),disabled:true}] : []),
              ...choices,
            ]}/>}
          {stale && <span className="dtr-text-warn" role="status">
            {t(target?.agent === 'opencode' ? 'routeStaleBinding' : 'routeStaleAccount')}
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
    <div className="dtr-local-cards-head"><h3 id={headingId} ref={heading} tabIndex={-1}>{t('scenarioRouting')}</h3>
      <div className="dtr-scenario-actions" aria-busy={actionBusy}>
        <button type="button" disabled={busy || actionBusy} onClick={() => void refreshModels()}>{t('routeRefresh')}</button>
        <button type="button" disabled={actionDisabled} onClick={() => void suggest('fill')}>{t('scenarioFill')}</button>
        <button type="button" ref={previewButton} disabled={actionDisabled} onClick={() => void suggest('replace')}>{t('scenarioPreviewReplace')}</button>
      </div>
    </div>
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
        {t('routeParticipationHint')}{config.agents.opencode?.enabled && ' ' + t('routeOpenCodeLimit')}
      </div>
      {savedOpenCodeEnabled && loginState.error && !busy && <span role="alert" className="dtr-text-warn">
        {loginState.error === 'opencode_binding_index' || loginState.error === 'opencode_state_directory'
          ? openCodeDescription(loginState.error, locale === 'zh')
          : locale === 'zh' ? '无法读取原生模型。请核对 DSH 所有者登录和 OpenCode 本机服务，再刷新模型。'
          : 'Cannot load signed-in models. Check DSH owner sign-in and the local OpenCode service, then refresh models.'}
      </span>}
      {ocIssue && <span role="status" className="dtr-text-warn">OpenCode · {ocIssue}</span>}
    </fieldset>
    {(routes['*']?.primary || routes['*']?.fallback) && <p className="dtr-muted">{locale==='zh'?'已设置全局兜底模型。没有更具体的规则时使用该模型。':'A global fallback model is configured. It applies when no more specific rule matches.'}</p>}
    {fillNotice && <p role="status" className={fillNotice.tone === 'warn' ? 'dtr-warning' : 'dtr-muted'}>{fillNotice.text}</p>}
    {error && <p role="status">{t('localAgentsProbeUnavailable',{error})}</p>}
    {replacePreview && (
      <section ref={previewRegion} tabIndex={-1} className="dtr-replace-preview" role="region" aria-label={t('scenarioPreviewTitle')}
        onKeyDown={event => {
          if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closePreview(); }
        }}>
        <div className="dtr-stack">
          <strong>{t('scenarioPreviewTitle')}</strong>
          <p className="dtr-muted">{t('scenarioPreviewHint')}</p>
        </div>
        {!previewValid && <p role="alert" className="dtr-warning">{t('previewChanged')}</p>}
        <ul className="dtr-replace-list">
          {replacePreview.items.map(({ groupId, before, after, effortCleared }) => (
            <li key={groupId} className="dtr-replace-item">
              <strong>{groupTitle(groupId)}</strong>
              {(['primary', 'fallback'] as const).map(key => {
                if (!before[key] && !after[key]) return null;
                return <div key={key} className="dtr-replace-diff-line">
                  <span>{t(key === 'primary' ? 'routePrimary' : 'routeFallback')}</span>
                  <span>{formatEndpointLabel(before[key], true, key === 'fallback')}</span>
                  <span>→</span>
                  <strong>{formatEndpointLabel(after[key], true, key === 'fallback')}</strong>
                </div>;
              })}
              {before.effort && <div className="dtr-replace-diff-line">
                <span>{t('routeEffort')}</span>
                <span className={effortCleared ? 'dtr-warning' : undefined}>
                  {effortCleared ? t('scenarioPreviewEffortCleared', { before: effortCleared })
                    : t('scenarioPreviewEffortKept', { effort: before.effort === 'auto' ? t('routeAuto') : before.effort })}
                </span>
              </div>}
            </li>
          ))}
        </ul>
        <div className="dtr-replace-actions">
          <button type="button" onClick={closePreview}>{t('scenarioPreviewCancel')}</button>
          <button
            type="button"
            className="dtr-primary"
            disabled={disabled || !previewValid}
            onClick={() => {
              const count = replacePreview.items.length;
              if (editor.applyScenarioReplace(replacePreview)) {
                closePreview();
                setFillNotice({ tone: 'info', text: t('scenarioPreviewApplied', { count }) });
              }
            }}
          >
            {t('scenarioPreviewApply')}
          </button>
        </div>
      </section>
    )}
    <div className="dtr-scenario-row dtr-scenario-head"><span/><strong>{t('routePrimary')}</strong><strong>{t('routeFallback')}</strong><strong>{t('routeEffort')}</strong></div>
    {SCENARIO_GROUPS.map(g => row(
      g.id,
      g[locale],
      undefined,
      g.id === 'code-review' && !draft.builtins['code-review'].enabled
        ? <span className="dtr-pill dtr-pill-muted">{t('disabledBadge')}</span>
        : undefined,
    ))}
    <BenchmarkBoard collapsible locale={locale} source={benchmarks} local={local} recommendations={recommendations} disabled={disabled} effortProfile={draft.effortProfile} scenarioRoutes={draft.scenarioRoutes}/>
    <details className="dtr-advanced"><summary>{t('scenarioDetail')}</summary>
      {row('*',t('routeGlobal'))}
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
        : row(c.id,c[locale].name,<input type="checkbox" aria-label={c[locale].name} disabled={disabled}
            checked={draft.builtins[c.id].enabled} onChange={e => editor.setBuiltinEnabled(c.id,e.target.checked)}/>)
      )}
      {draft.custom.map(c => row(c.id,c.name || c.id))}
      {children}
    </details>
  </section>;
}
