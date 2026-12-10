import * as React from 'react';
import { BUILTINS, BUILTIN_IDS } from '../core/categories.ts';
import {
  formatLocalAgentLabel,
  LOCAL_AGENT_MAX_TIMEOUT_SECONDS,
  LOCAL_AGENT_MIN_TIMEOUT_SECONDS,
  MAX_LOCAL_AGENT_EXCEPTIONS,
  DEFAULT_WORKTREE_AUTO_CLEAN_DAYS, MAX_WORKTREE_AUTO_CLEAN_DAYS, MIN_WORKTREE_AUTO_CLEAN_DAYS,
  MAX_WORKTREE_SETUP_COMMAND_CHARS,
  MAX_WORKTREE_SHARED_DIRS,
  effectiveLocalAgentWritePolicy,
  effectiveLocalAgentsConfig,
  localDiscoveryKey,
  normalizeWorktreeRelativePath,
  type LocalAgentException,
  type LocalAgentId,
  type LocalAgentModelEntry,
  type LocalAgentPriority,
  type LocalAgentStatus,
  type LocalAgentWritePolicy,
  type LocalAgentsConfig,
} from '../core/local-agents.ts';
import { Icon } from './ModelPicker.tsx';
import { OctopusSelect } from './OctopusSelect.tsx';
import { HostCapabilitiesSection } from './HostCapabilitiesSection.tsx';
import { LocalAgentRunsCard } from './LocalAgentActivitySection.tsx';
import { executionLabel } from './octopus-labels.ts';
import { openWorkbench } from './octopus-navigation.ts';
import { localStatusView } from './local-agent-status.ts';
import type { RoutingDraft } from './routing-editor.ts';
import type { Translate } from './settings-copy.ts';

interface LocalAgentsPanelProps {
  t: Translate;
  locale: 'en' | 'zh';
  draft: RoutingDraft;
  savedAgents?: LocalAgentsConfig | undefined;
  disabled: boolean;
  instance: string;
  onChange: (next: LocalAgentsConfig) => void;
  view?: 'basics' | 'agents' | 'routing' | 'all';
}

export function LocalAgentsPanel({ t, locale, draft, savedAgents, disabled, instance, onChange, view = 'all' }: LocalAgentsPanelProps): React.ReactNode {
  const localCfg = React.useMemo(() => effectiveLocalAgentsConfig(draft.localAgents), [draft.localAgents]);
  const store = localStatusView(localDiscoveryKey(effectiveLocalAgentsConfig(savedAgents)));
  const {agents:statuses, checkedAt, busy, error:probeError} = React.useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const [timeoutText, setTimeoutText] = React.useState(String(localCfg.timeoutSeconds));
  const [sharedDirsText, setSharedDirsText] = React.useState(() => (localCfg.worktreeSharedDirs ?? []).join(', '));
  const [setupCommandText, setSetupCommandText] = React.useState(() => localCfg.worktreeSetupCommand ?? '');

  React.useEffect(() => {
    setTimeoutText(String(localCfg.timeoutSeconds));
  }, [localCfg.timeoutSeconds]);

  React.useEffect(() => {
    setSharedDirsText((localCfg.worktreeSharedDirs ?? []).join(', '));
  }, [localCfg.worktreeSharedDirs]);

  React.useEffect(() => {
    setSetupCommandText(localCfg.worktreeSetupCommand ?? '');
  }, [localCfg.worktreeSetupCommand]);

  React.useEffect(() => { void store.load(false); }, [store]);

  const statusById = React.useMemo(
    () => new Map<LocalAgentId, LocalAgentStatus>((statuses ?? []).map(s => [s.id, s])),
    [statuses],
  );

  const agentIds = [...new Set([...Object.keys(localCfg.agents), ...statusById.keys(), ...localCfg.exceptions.map(rule => rule.agent)])];
  const entryFor = (id: string) => localCfg.agents[id] ?? { enabled: true };

  const scopeOptions = React.useMemo(() => {
    const items: Array<{ id: string; label: string }> = [{ id: '*', label: t('localAgentsScopeAll') }];
    for (const id of BUILTIN_IDS) {
      if (draft.builtins[id]?.enabled) {
        items.push({ id, label: BUILTINS[id][locale].name });
      }
    }
    for (const custom of draft.custom) {
      if (custom.enabled) {
        items.push({ id: custom.id, label: custom.name || custom.id });
      }
    }
    return items;
  }, [draft.builtins, draft.custom, locale, t]);

  const duplicateKeys = React.useMemo(() => {
    const counts = new Map<string, number>();
    for (const rule of localCfg.exceptions) {
      const key = `${rule.agent}:${rule.scope}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return new Set([...counts.entries()].filter(([, n]) => n > 1).map(([k]) => k));
  }, [localCfg.exceptions]);


  const update = (patch: Partial<LocalAgentsConfig>) => {
    onChange({ ...localCfg, ...patch });
  };

  const writePolicy = effectiveLocalAgentWritePolicy(localCfg);

  const setPriority = (priority: LocalAgentPriority) => {
    if (priority !== localCfg.priority) update({ priority });
  };

  const setWritePolicy = (next: LocalAgentWritePolicy) => {
    if (next !== writePolicy || localCfg.writePolicy !== next) {
      update({ writePolicy: next, allowWrite: next === 'workspace-write' });
    }
  };

  const radioKeys = <T extends string,>(event: React.KeyboardEvent<HTMLDivElement>, options: readonly T[], current: T, choose: (value: T) => void) => {
    const direction = getComputedStyle(event.currentTarget).direction;
    const step = event.key === 'ArrowDown' || event.key === (direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight') ? 1
      : event.key === 'ArrowUp' || event.key === (direction === 'rtl' ? 'ArrowRight' : 'ArrowLeft') ? -1 : 0;
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : step ? (options.indexOf(current) + step + options.length) % options.length : -1;
    if (index < 0) return;
    event.preventDefault();
    choose(options[index]!);
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[index]?.focus();
  };

  const toggleAgent = (id: LocalAgentId) => {
    update({
      agents: {
        ...localCfg.agents,
        [id]: { ...entryFor(id), enabled: !entryFor(id).enabled },
      },
    });
  };

  const setAgentCommand = (id: LocalAgentId, value: string) => {
    const trimmed = value.trim();
    const { command: _previous, ...current } = entryFor(id);
    const nextEntry = trimmed ? { ...current, command: trimmed } : current;
    update({ agents: { ...localCfg.agents, [id]: nextEntry } });
  };

  const modelsFor = (id: LocalAgentId): LocalAgentModelEntry[] => statusById.get(id)?.models ?? [];

  const addException = () => {
    if (localCfg.exceptions.length >= MAX_LOCAL_AGENT_EXCEPTIONS) return;
    const taken = new Set(localCfg.exceptions.map(r => `${r.agent}:${r.scope}`));
    const preferredAgents: LocalAgentId[] = [
      ...agentIds.filter(id => entryFor(id).enabled && (statusById.get(id)?.models.length ?? 0) > 0),
      ...agentIds,
    ];
    let chosenAgent: LocalAgentId = preferredAgents[0] ?? 'codex';
    let chosenScope = scopeOptions[1]?.id ?? '*';
    outer: for (const agentId of new Set(preferredAgents)) {
      for (const scopeOpt of [scopeOptions[1], ...scopeOptions].filter((x): x is { id: string; label: string } => Boolean(x))) {
        if (!taken.has(`${agentId}:${scopeOpt.id}`)) {
          chosenAgent = agentId;
          chosenScope = scopeOpt.id;
          break outer;
        }
      }
    }
    const firstModel = modelsFor(chosenAgent)[0];
    const nextRule: LocalAgentException = {
      agent: chosenAgent,
      scope: chosenScope,
      model: firstModel?.id ?? (chosenAgent === 'codex' ? 'gpt-6.2-sol' : chosenAgent === 'agy' ? 'gemini-4-neon' : ''),
      ...(firstModel?.defaultEffort ? { effort: firstModel.defaultEffort } : {}),
    };
    update({ exceptions: [...localCfg.exceptions, nextRule] });
  };

  const updateException = (index: number, next: LocalAgentException) => {
    const rows = [...localCfg.exceptions];
    rows[index] = next;
    update({ exceptions: rows });
  };

  const removeException = (index: number) => {
    update({ exceptions: localCfg.exceptions.filter((_, i) => i !== index) });
  };

  return <div className="dtr-local-pane">
    {draft.reviewed && <p className="dtr-warning" role="status">{t('localAgentsStrictBlocked')}</p>}
    {probeError && <p className="dtr-muted dtr-warning" role="status">{t('localAgentsProbeUnavailable', { error: probeError })}</p>}

    {view === 'basics' && <div className="dtr-readiness" role="status">
      <span><i className="dtr-status-dot" data-active={statuses?.some(a => a.available && entryFor(a.id).enabled) ? 'true' : 'warn'} />{statuses ? t('quickReady', { count: statuses.filter(a => a.available && entryFor(a.id).enabled).length }) : t('localAgentsRefreshing')}</span>
      <span>{t(writePolicy === 'worktree' ? 'localAgentsWritePolicyWorktree' : writePolicy === 'read-only' ? 'localAgentsWritePolicyReadOnly' : 'localAgentsWritePolicyDirect')}</span>
      <span>{t(draft.behavior.delegationMode === 'orchestrator' ? 'delegationOrchestrator' : draft.behavior.delegationMode === 'specialist-first' ? 'delegationSpecialistFirst' : 'delegationPassive')}</span>
      <span><i className="dtr-status-dot" data-active={draft.smart ? 'true' : 'false'} />{t(draft.smart ? 'octopusSmartOn' : 'octopusSmartOff')}</span>
    </div>}
    {/* Priority and write safety */}
    {(view === 'basics' || view === 'all') && <fieldset disabled={disabled}>
      <section className="dtr-section" style={{ marginBlockStart: 0 }} aria-labelledby={`${instance}-local-priority`}>
        <h3 id={`${instance}-local-priority`}>{t('localAgentsPriorityLabel')}</h3>
        <div role="radiogroup" aria-labelledby={`${instance}-local-priority`} className="dtr-local-priority-grid" onKeyDown={e => radioKeys(e, ['local-first', 'dsh-first'] as const, localCfg.priority, setPriority)}>
          {([
            { id: 'local-first', title: t('localAgentsPriorityLocal'), note: t('localAgentsPriorityLocalHint') },
            { id: 'dsh-first', title: t('localAgentsPriorityDsh'), note: t('localAgentsPriorityDshHint') },
          ] as const).map(opt => {
            const active = localCfg.priority === opt.id;
            return <button key={opt.id} type="button" role="radio" aria-checked={active} tabIndex={active ? 0 : -1} className="dtr-mode"
              onClick={() => setPriority(opt.id)}>
              <span className="dtr-mode-title">{opt.title}</span>
              {active && <span className="dtr-mode-check"><Icon name="check" /></span>}
              <span className="dtr-mode-copy">{opt.note}</span>
            </button>;
          })}
        </div>
        {view === 'basics' && <div className="dtr-quick-agents">
          {(['codex', 'agy'] as const).map(id => {
            const status = statusById.get(id);
            const enabled = entryFor(id).enabled;
            return <div key={id} className="dtr-quick-agent">
              <i className="dtr-status-dot" data-active={enabled && status?.available ? 'true' : 'false'} />
              <strong>{formatLocalAgentLabel(id, status?.label)}</strong>
              <span className="dtr-muted">{t(!enabled ? 'localAgentsStatusDisabled' : status?.available ? 'localAgentsStatusReady' : busy ? 'localAgentsStatusLoading' : 'localAgentsUnconfirmed')}</span>
              <button type="button" role="switch" aria-label={t('localAgentsEnableToggle', { agent: formatLocalAgentLabel(id, status?.label) })} aria-checked={enabled} className="dtr-switch dtr-switch-sm" disabled={disabled} onClick={() => toggleAgent(id)} />
            </div>;
          })}
          <button type="button" className="dtr-link" onClick={() => openWorkbench('agents')}>{t('quickManage')} →</button>
        </div>}
      </section>

      {/* 1b. File write policy: read-only / isolated worktree / direct workspace write */}
      <section className="dtr-section" aria-labelledby={`${instance}-local-write-policy`}>
        <h3 id={`${instance}-local-write-policy`}>{t('localAgentsWritePolicyLabel')}</h3>
        <div role="radiogroup" aria-labelledby={`${instance}-local-write-policy`} className="dtr-local-write-grid" onKeyDown={e => radioKeys(e, ['worktree', 'read-only', 'workspace-write'] as const, writePolicy, setWritePolicy)}>
          {([
            { id: 'worktree', title: t('localAgentsWritePolicyWorktree'), note: t('localAgentsWritePolicyWorktreeHint') },
            { id: 'read-only', title: t('localAgentsWritePolicyReadOnly'), note: t('localAgentsWritePolicyReadOnlyHint') },
            { id: 'workspace-write', title: t('localAgentsWritePolicyDirect'), note: t('localAgentsWritePolicyDirectHint') },
          ] as const).map(opt => {
            const active = writePolicy === opt.id;
            return <button key={opt.id} type="button" role="radio" aria-checked={active} tabIndex={active ? 0 : -1} className="dtr-mode"
              onClick={() => setWritePolicy(opt.id)}>
              <span className="dtr-mode-title">{opt.title}</span>
              {active && <span className="dtr-mode-check"><Icon name="check" /></span>}
              <span className="dtr-mode-copy">{opt.note}</span>
            </button>;
          })}
        </div>
      </section>
    </fieldset>}

    {/* Local agent status cards */}
    {(view === 'agents' || view === 'all') && <section className="dtr-section" aria-labelledby={`${instance}-local-cards`}>
      <div className="dtr-local-cards-head">
        <h3 id={`${instance}-local-cards`}>{t('localAgentsTitle')}</h3>
        {checkedAt !== undefined && <small>{t('localAgentsCheckedAt', {time:new Date(checkedAt).toLocaleString(locale)})}</small>}
        <button type="button" disabled={busy} onClick={() => void store.load(true)}>
          {busy ? t(statuses ? 'localAgentsUpdating' : 'localAgentsRefreshing') : t('localAgentsRefresh')}
        </button>
      </div>
      <div className="dtr-local-grid">
        {agentIds.map(id => {
          const entry = entryFor(id);
          const status = statusById.get(id);
          const effectiveFast = entry.fastMode ?? (status?.defaultServiceTier === 'priority');
          const ruleCount = localCfg.exceptions.filter(r => r.agent === id).length;
          const badge = !entry.enabled
            ? { label: t('localAgentsStatusDisabled'), cls: 'dtr-pill-muted' }
            : busy && !status
              ? { label: t('localAgentsStatusLoading'), cls: 'dtr-pill-muted' }
              : !status && probeError
                ? { label: t('localAgentsStatusDisconnected'), cls: 'dtr-pill-warn' }
                : status?.available
                  ? { label: t('localAgentsStatusReady'), cls: 'dtr-pill-success' }
                  : status?.unavailableReason === 'missing-executable'
                    ? { label: t('localAgentsStatusMissing'), cls: 'dtr-pill-muted' }
                    : { label: t(status?.unavailableReason === 'signed-out' ? 'localAgentsSignedOut' : 'localAgentsUnconfirmed'), cls: 'dtr-pill-warn' };

          const cardClass = !entry.enabled
            ? 'dtr-local-card dtr-local-card-off'
            : status?.available
              ? 'dtr-local-card dtr-local-card-ready'
              : 'dtr-local-card';

          return <article key={id} className={cardClass}>
            <div className="dtr-local-card-head">
              <div className="dtr-local-card-title">
                <h4>{formatLocalAgentLabel(id, statusById.get(id)?.label)}</h4>
                <span className={`dtr-pill ${badge.cls}`}>{badge.label}</span>
                {status?.version && <span className="dtr-muted">v{status.version}</span>}
                {status?.quota && status.manifest?.quotaGranularity !== 'none' && (() => {
                  const q = status.quota;
                  const cls = q.status === 'exhausted' ? 'dtr-pill-err' : q.status === 'warning' ? 'dtr-pill-warn' : 'dtr-pill-ok';
                  const label = q.status === 'exhausted'
                    ? t('localAgentsQuotaExhausted')
                    : (q.creditsBalance && (q.ordinaryUsageAllowed === false || (q.tightestUsedPercent ?? 0) >= 100))
                      ? t('localAgentsQuotaCredits', { credits: q.creditsBalance })
                      : q.status === 'warning'
                        ? t('localAgentsQuotaWarn', { used: q.tightestUsedPercent ?? 80 })
                        : t('localAgentsQuotaOk', { used: q.tightestUsedPercent ?? 0 });
                  const titleLines = q.windows.map(w => `${w.group ? `${w.group} · ` : ''}${w.label}: ${w.usedPercent}% used (${w.remainingPercent}% left)${w.resetsAt ? ` · resets ${new Date(w.resetsAt).toLocaleString()}` : ''}`);
                  return <span className={`dtr-pill ${cls}`} title={titleLines.join('\n') || label}>{label}</span>;
                })()}
              </div>
              <button type="button" role="switch" aria-checked={entry.enabled}
                aria-label={t('localAgentsEnableToggle', { agent: formatLocalAgentLabel(id, statusById.get(id)?.label) })}
                className="dtr-switch dtr-switch-sm" disabled={disabled}
                onClick={() => toggleAgent(id)} />
            </div>
            {status?.manifest && <div className="dtr-local-card-meta">
              {[status.manifest.supportsStrictReadOnly && t('octopusStrictCapability'),
                status.manifest.supportsWorktreeConfinement && executionLabel('worktree', t),
                status.manifest.supportsNativeResume && t('octopusResumeCapability'),
                status.manifest.supportsLiveSteer && t('octopusLiveSteer'),
                status.manifest.supportsMcpBridge.length > 0 && 'MCP ' + status.manifest.supportsMcpBridge.join('/')].filter(Boolean).join(' · ')}
            </div>}
            {status?.accounts?.map(account => <div className="dtr-local-card-meta" key={account.accountId}>
              <strong>{account.label ?? account.accountId}</strong>
              {account.signedIn ? (account.quotaState === 'ok' ? t('localAgentsStatusReady') : account.quotaState === 'exhausted' ? t('localAgentsQuotaExhausted') : t('octopusUnknown')) : t('localAgentsSignedOut')}
            </div>)}
            <div className="dtr-local-card-meta">
              {status?.available ? (
                <span>
                  {status.signedIn === true ? `${t('localAgentsSignedIn')} · ` : ''}
                  {t('localAgentsModelsCount', { count: status.models.length })}
                </span>
              ) : status?.error ? (
                <span className="dtr-text-warn">{status.error}</span>
              ) : !status && probeError ? (
                <span className="dtr-text-warn">{t('localAgentsStatusDisconnected')} ({probeError})</span>
              ) : (
                <span>{busy ? t('localAgentsStatusLoading') : t('localAgentsStatusMissing')}</span>
              )}
              <span>
                {ruleCount > 0
                  ? t('localAgentsStrategyExceptions', { count: ruleCount })
                  : t('localAgentsStrategyAuto')}
              </span>
            </div>
            {id === 'codex' && <div className="dtr-local-fast dtr-local-card-head">
              <div className="dtr-stack">
                <strong id={`${instance}-fast-mode`}>{t('localAgentsFastMode')}</strong>
                <span className="dtr-muted">{t('localAgentsFastModeSpeed')}</span>
                {status && <span className="dtr-muted">{t('localAgentsPriorityModels', {
                  count: status.models.filter(model => model.serviceTiers?.includes('priority')).length,
                })}</span>}
              </div>
              <button type="button" role="switch" aria-labelledby={`${instance}-fast-mode`}
                aria-checked={effectiveFast} disabled={disabled} className="dtr-switch dtr-switch-sm"
                onClick={() => update({ agents: { ...localCfg.agents, codex: { ...entry, fastMode: !effectiveFast } } })} />
            </div>}
          </article>;
        })}
      </div>
    </section>}

    {/* Incremental model exception rules */}
    {(view === 'routing' || view === 'all') && <fieldset disabled={disabled}>
      <section className="dtr-section" aria-labelledby={`${instance}-local-exceptions`}>
        <div className="dtr-local-cards-head">
          <div className="dtr-stack">
            <div className="dtr-inline">
              <h3 id={`${instance}-local-exceptions`}>{t('localAgentsExceptionsTitle')}</h3>
              {localCfg.exceptions.length > 0 && <span className="dtr-pill dtr-pill-brand">{localCfg.exceptions.length}</span>}
            </div>
            <p className="dtr-muted">{t('localAgentsExceptionsPriority')}</p>
          </div>
          <button type="button" disabled={disabled || localCfg.exceptions.length >= MAX_LOCAL_AGENT_EXCEPTIONS} onClick={addException}>
            {t('localAgentsAddException')}
          </button>
        </div>

        {duplicateKeys.size > 0 && <p role="alert" className="dtr-error">{t('localAgentsDuplicateRule')}</p>}

        {localCfg.exceptions.length === 0 ? (
          <div className="dtr-exception-empty">
            <p className="dtr-muted">{t('localAgentsExceptionsEmpty')}</p>
          </div>
        ) : (
          <div className="dtr-exception-list">
            {localCfg.exceptions.map((rule, index) => {
              const liveModels = modelsFor(rule.agent);
              const matchedModel = liveModels.find(m => m.id === rule.model);
              const efforts = matchedModel?.efforts ?? [];
              const isDup = duplicateKeys.has(`${rule.agent}:${rule.scope}`);
              const scopeInList = scopeOptions.some(opt => opt.id === rule.scope);

              return <div key={`${rule.agent}-${rule.scope}-${index}`} className={`dtr-exception-row${isDup ? ' dtr-exception-row-dup' : ''}`}>
                <OctopusSelect
                  aria-label={t('localAgentsAgentLabel')}
                  disabled={disabled}
                  searchable={false}
                  value={rule.agent}
                  onChange={next => {
                    const nextAgent = next as LocalAgentId;
                    const first = modelsFor(nextAgent)[0];
                    updateException(index, {
                      agent: nextAgent,
                      scope: rule.scope,
                      model: first?.id ?? (nextAgent === 'codex' ? 'gpt-6.2-sol' : nextAgent === 'agy' ? 'gemini-4-neon' : ''),
                      ...(first?.defaultEffort ? { effort: first.defaultEffort } : {}),
                    });
                  }}
                  options={agentIds.map(id => ({ value: id, label: formatLocalAgentLabel(id, statusById.get(id)?.label) }))}
                />

                <OctopusSelect
                  aria-label={t('localAgentsScopeLabel')}
                  disabled={disabled}
                  minMenuWidth={200}
                  value={rule.scope}
                  onChange={next => {
                    updateException(index, { ...rule, scope: next });
                  }}
                  options={[
                    ...(!scopeInList ? [{ value: rule.scope, label: rule.scope }] : []),
                    ...scopeOptions.map(opt => ({ value: opt.id, label: opt.label })),
                  ]}
                />

                {liveModels.length > 0 ? (
                  <OctopusSelect
                    aria-label={t('localAgentsModelLabel')}
                    disabled={disabled}
                    minMenuWidth={240}
                    searchPlaceholder={t('searchModels')}
                    emptyText={t('noModels')}
                    value={rule.model}
                    onChange={nextModelId => {
                      const found = liveModels.find(m => m.id === nextModelId);
                      const nextEffort = found?.efforts.length
                        ? (rule.effort && found.efforts.includes(rule.effort) ? rule.effort : found.defaultEffort ?? found.efforts[0])
                        : undefined;
                      updateException(index, {
                        agent: rule.agent,
                        scope: rule.scope,
                        model: nextModelId,
                        ...(nextEffort ? { effort: nextEffort } : {}),
                      });
                    }}
                    options={[
                      ...(!matchedModel ? [{ value: rule.model, label: t('localAgentsModelNotLive', { model: rule.model }) }] : []),
                      ...liveModels.map(m => ({
                        value: m.id,
                        label: m.label,
                        detail: m.label === m.id ? undefined : m.id,
                      })),
                    ]}
                  />
                ) : (
                  <input type="text" aria-label={t('localAgentsModelLabel')} value={rule.model}
                    onChange={e => updateException(index, { ...rule, model: e.currentTarget.value })} />
                )}

                <OctopusSelect
                  aria-label={t('localAgentsEffortLabel')}
                  searchable={false}
                  value={rule.effort ?? ''}
                  disabled={disabled || (liveModels.length > 0 && matchedModel !== undefined && efforts.length === 0)}
                  onChange={val => {
                    const { effort: _prev, ...rest } = rule;
                    updateException(index, val ? { ...rest, effort: val } : rest);
                  }}
                  options={[
                    { value: '', label: t('localAgentsEffortDefault') },
                    ...(rule.effort && efforts.length > 0 && !efforts.includes(rule.effort) ? [{ value: rule.effort, label: rule.effort }] : []),
                    ...(efforts.length > 0 ? efforts : ['low', 'medium', 'high', 'xhigh', 'max']).map(level => ({ value: level, label: level })),
                  ]}
                />

                <button type="button" className="dtr-icon-button dtr-danger-button"
                  aria-label={t('localAgentsRemoveException')} title={t('localAgentsRemoveException')}
                  onClick={() => removeException(index)}>
                  ✕
                </button>
              </div>;
            })}
          </div>
        )}
      </section>
    </fieldset>}

    {(view === 'agents' || view === 'all') && <>
    <HostCapabilitiesSection config={localCfg.hostCapabilities} disabled={disabled} t={t} locale={locale}
      onChange={hostCapabilities => update({ hostCapabilities })} />

    {/* 4. Collapsible advanced settings */}
    <details className="dtr-section dtr-card dtr-advanced">
      <summary>
        {t('quickEnvironment')}
      </summary>
      <div className="dtr-advanced-body">
        <label className="dtr-field dtr-history">
          {t('localAgentsTimeout')}
          <input type="number" min={LOCAL_AGENT_MIN_TIMEOUT_SECONDS} max={LOCAL_AGENT_MAX_TIMEOUT_SECONDS} step={10}
            disabled={disabled} value={timeoutText}
            onChange={e => {
              const raw = e.currentTarget.value;
              setTimeoutText(raw);
              const parsed = Number(raw);
              if (raw.trim() !== '' && Number.isSafeInteger(parsed)) {
                update({ timeoutSeconds: parsed });
              }
            }} />
        </label>

        <div className="dtr-local-paths-grid">
          {agentIds.map(id => {
            const detected = statusById.get(id)?.command;
            return <label key={id} className="dtr-field">
              {t('localAgentsCommandPath', { agent: formatLocalAgentLabel(id, statusById.get(id)?.label) })}
              <input type="text" disabled={disabled}
                value={entryFor(id).command ?? ''}
                placeholder={detected ? t('localAgentsCommandAuto', { detected }) : t('localAgentsCommandAutoNone')}
                onChange={e => setAgentCommand(id, e.currentTarget.value)} />
            </label>;
          })}
        </div>

        <label className="dtr-field">
          {t('wtDays')}
          <input type="number" min={MIN_WORKTREE_AUTO_CLEAN_DAYS} max={MAX_WORKTREE_AUTO_CLEAN_DAYS} step={1}
            disabled={disabled} value={Number.isNaN(localCfg.worktreeAutoCleanDays) ? '' : localCfg.worktreeAutoCleanDays ?? DEFAULT_WORKTREE_AUTO_CLEAN_DAYS}
            onChange={event => update({ worktreeAutoCleanDays: event.currentTarget.valueAsNumber })}/>
          <span className="dtr-muted">{t('wtDaysHint')}</span>
        </label>
        <label className="dtr-field">
          {t('localAgentsWorktreeSharedDirs')}
          <input type="text" disabled={disabled}
            value={sharedDirsText}
            placeholder={t('localAgentsWorktreeSharedDirsPlaceholder')}
            onChange={e => {
              const raw = e.currentTarget.value;
              setSharedDirsText(raw);
              const parsed = raw
                .split(/[,\n]/)
                .map(s => normalizeWorktreeRelativePath(s))
                .filter((s): s is string => Boolean(s));
              const deduped = [...new Set(parsed)].slice(0, MAX_WORKTREE_SHARED_DIRS);
              const { worktreeSharedDirs: _prev, ...rest } = localCfg;
              onChange(deduped.length > 0 ? { ...rest, worktreeSharedDirs: deduped } : rest);
            }} />
          <span className="dtr-muted">{t('localAgentsWorktreeSharedDirsHint')}</span>
        </label>

        <label className="dtr-field">
          {t('localAgentsWorktreeSetupCommand')}
          <input type="text" disabled={disabled}
            maxLength={MAX_WORKTREE_SETUP_COMMAND_CHARS}
            value={setupCommandText}
            placeholder={t('localAgentsWorktreeSetupCommandPlaceholder')}
            onChange={e => {
              const raw = e.currentTarget.value;
              setSetupCommandText(raw);
              const trimmed = raw.trim();
              const { worktreeSetupCommand: _prev, ...rest } = localCfg;
              onChange(trimmed ? { ...rest, worktreeSetupCommand: trimmed } : rest);
            }} />
          <span className="dtr-muted">{t('localAgentsWorktreeSetupCommandHint')}</span>
        </label>
      </div>
    </details>

    {/* 5. Live and recent runs */}
    {view === 'all' && <LocalAgentRunsCard t={t} />}
    </>}
  </div>;
}
