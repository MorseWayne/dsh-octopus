import * as React from 'react';
import {
  formatLocalAgentLabel,
  LOCAL_AGENT_MAX_TIMEOUT_SECONDS,
  LOCAL_AGENT_MIN_TIMEOUT_SECONDS,
  DEFAULT_WORKTREE_AUTO_CLEAN_DAYS, MAX_WORKTREE_AUTO_CLEAN_DAYS, MIN_WORKTREE_AUTO_CLEAN_DAYS,
  MAX_WORKTREE_SETUP_COMMAND_CHARS,
  MAX_WORKTREE_SHARED_DIRS,
  effectiveLocalAgentWritePolicy,
  effectiveLocalAgentsConfig, localAgentEnabled,
  localDiscoveryKey,
  normalizeWorktreeRelativePath, type LocalAgentId, type LocalAgentStatus,
  type LocalAgentWritePolicy,
  type LocalAgentsConfig
} from '../core/local-agents.ts';
import { Icon } from './ModelPicker.tsx';
import { HostCapabilitiesSection } from './HostCapabilitiesSection.tsx';
import { LocalAgentRunsCard } from './LocalAgentActivitySection.tsx';
import { executionLabel } from './octopus-labels.ts';
import { localStatusView } from './local-agent-status.ts';
import type { RoutingDraft } from './routing-editor.ts';
import type { Translate } from './settings-copy.ts';
import { readWorktreeMergeSettings, updateWorktreeMergeSettings } from './worktree-agent-merge.ts';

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

  const agentIds = [...new Set([...Object.keys(localCfg.agents), ...statusById.keys()])];
  const entryFor = (id: string) => localCfg.agents[id] ?? { enabled: localAgentEnabled(localCfg, id) };

  const update = (patch: Partial<LocalAgentsConfig>) => {
    onChange({ ...localCfg, ...patch });
  };

  const writePolicy = effectiveLocalAgentWritePolicy(localCfg);
  const mergeSettings = readWorktreeMergeSettings(localCfg);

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

  return <div className="dtr-local-pane">
    {probeError && <p className="dtr-muted dtr-warning" role="status">{t('localAgentsProbeUnavailable', { error: probeError })}</p>}

    {(view === 'basics' || view === 'all') && <fieldset disabled={disabled}>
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

      <section className="dtr-section" aria-labelledby={`${instance}-wt-automation`}>
        <div className="dtr-section-head">
          <h3 id={`${instance}-wt-automation`}>{t('wtAutomationTitle')}</h3>
          <p className="dtr-muted">{t('wtAutomationHint')}</p>
        </div>
        <div className="dtr-card dtr-wt-automation-card">
          <div className="dtr-toggle-row">
            <div className="dtr-toggle-copy">
              <strong id={`${instance}-wt-auto-merge-label`}>{t('wtAutoAgentMerge')}</strong>
              <span id={`${instance}-wt-auto-merge-desc`} className="dtr-muted">{t('wtAutoAgentMergeHint')}</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={mergeSettings.worktreeAutoAgentMerge}
              aria-labelledby={`${instance}-wt-auto-merge-label`}
              aria-describedby={`${instance}-wt-auto-merge-desc`}
              className="dtr-switch dtr-switch-sm"
              disabled={disabled}
              onClick={() => onChange(updateWorktreeMergeSettings(localCfg, {
                worktreeAutoAgentMerge: !mergeSettings.worktreeAutoAgentMerge,
              }))}
            />
          </div>
          <label className="dtr-toggle-row">{t('mergeRounds')}
            <input type="number" min={0} max={3} step={1} disabled={disabled} value={localCfg.worktreeMergeRepairRounds ?? 2}
              onChange={event => {
                const rounds = event.currentTarget.valueAsNumber;
                if (Number.isInteger(rounds) && rounds >= 0 && rounds <= 3) onChange({ ...localCfg, worktreeMergeRepairRounds: rounds });
              }}/>

          </label>
          {(['worktreeCheckTimeoutSeconds', 'worktreeCheckBudgetSeconds'] as const).map(key =>
            <label key={key} className="dtr-toggle-row">{t(key === 'worktreeCheckTimeoutSeconds' ? 'checkTimeoutSetting' : 'checkBudgetSetting')}
              <input type="number" min={1} max={7200} step={1} disabled={disabled}
                value={localCfg[key] ?? (key === 'worktreeCheckTimeoutSeconds' ? 600 : 3600)}
                onChange={event => {
                  const seconds = event.currentTarget.valueAsNumber;
                  if (Number.isInteger(seconds) && seconds >= 1 && seconds <= 7200) onChange({ ...localCfg, [key]: seconds });
                }}/>
            </label>)}
          <div className="dtr-toggle-row">
            <div className="dtr-toggle-copy">
              <strong id={`${instance}-wt-cleanup-after-merge-label`}>{t('wtCleanupAfterMerge')}</strong>
              <span id={`${instance}-wt-cleanup-after-merge-desc`} className="dtr-muted">{t('wtCleanupAfterMergeHint')}</span>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={mergeSettings.worktreeCleanupAfterMerge}
              aria-labelledby={`${instance}-wt-cleanup-after-merge-label`}
              aria-describedby={`${instance}-wt-cleanup-after-merge-desc`}
              className="dtr-switch dtr-switch-sm"
              disabled={disabled}
              onClick={() => onChange(updateWorktreeMergeSettings(localCfg, {
                worktreeCleanupAfterMerge: !mergeSettings.worktreeCleanupAfterMerge,
              }))}
            />
          </div>
          <label className="dtr-toggle-row">
            {t('worktreeSyncUncommitted')}
            <input type="checkbox" role="switch" checked={localCfg.worktreeSyncUncommitted === true} disabled={disabled}
              onChange={event => onChange({ ...localCfg, worktreeSyncUncommitted: event.currentTarget.checked })}/>
          </label>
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
              <span>{status?.models.map(m => m.label).join(' · ')}</span>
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
