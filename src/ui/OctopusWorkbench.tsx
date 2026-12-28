import type { HostSearch } from './session-search.ts';
import * as React from 'react';
import { resolveActiveRegistry } from '../core/active-registry.ts';
import { displayAccount, namedOptions } from './account-options.ts';
import { scenarioRule } from '../core/scenario-routing.ts';
import type { RoutingConfig } from '../core/routing-policy.ts';
import { effectiveLocalAgentsConfig, findModelInAgent, isLocalAgentWritePolicy, localDiscoveryKey,
  localTurnWriteBoundary, type LocalAgentStatus, type LocalAgentWritePolicy } from '../core/local-agents.ts';
import { localModelOptions } from './route-models.ts';
import {
  visibleInSession, isLocalAgentRunInWorkingSet,
  isLocalAgentRunLive,
  type LocalAgentPreviewSelection,
  type LocalAgentPreviewRequest,
  type LocalAgentRunSnapshot,
  formatRunDuration,
} from '../core/local-agent-runs.ts';
import { localStatusView } from './local-agent-status.ts';
import { useDiscardConfirmation, createWorktreeStorageView, previewWorkbenchRoute, startWorkbenchRun, WorkbenchOwnerRequired, useLocalAgentRuns } from './local-agent-runs-client.ts';
import { ImageStrip, useImageAttachments } from './image-attachments.tsx';
import { backToChat, openSharedToolsSettings, openWorkbench, selectWorkbenchRun, workbenchNavigation } from './octopus-navigation.ts';
import { leaveAgy, type AgyUnsavedGuard } from './features/agy/AgyConsoleSection.tsx';
import { LocalAgentSessionInner } from './LocalAgentSessionView.tsx';
import { WorkbenchIcon, WorkbenchModal } from './WorkbenchControls.tsx';
import { nativeCleanupHint } from './NativeCleanupSelect.tsx';
import { AgentSessions } from './AgentSessions.tsx';
import { WorktreeStoragePanel } from './WorktreeStoragePanel.tsx';
import { AnalyticsDashboard } from './features/analytics/AnalyticsDashboard.tsx';
import {
  historySummary,
  isRunPendingMerge,
} from './worktree-state.ts';
import { OctopusSelect } from './OctopusSelect.tsx';
import type { Translate } from './settings-copy.ts';
import { executionLabel, phaseLabel, runDotState } from './octopus-labels.ts';
import type { OctopusTab } from './octopus-navigation.ts';
import { workbenchStyles } from './octopus-styles.ts';
import { formatCompactRelativeTime, groupWorkbenchRuns, workbenchGroupKey, type WorkbenchSessionGroup, type WorkbenchSessions } from './workbench-grouping.ts';
import {
  clampRailWidth,
  RAIL_DEFAULT_WIDTH,
  RAIL_MAX_WIDTH,
  RAIL_MIN_WIDTH,
  readStoredBoolean,
  readStoredNumber,
  shouldToggleRailOnKeydown,
  STORAGE_RAIL_COLLAPSED,
  STORAGE_RAIL_WIDTH,
  writeStoredBoolean,
  writeStoredNumber,
} from './workbench-layout.ts';
import { useLocalAgentUnread } from './local-agent-unread.ts';

const tabOrder = ['tasks', 'sessions', 'worktrees', 'analytics', 'basics', 'agents', 'routing'] as const;
const launchLabels = {
  tasks: 'octopusLaunchTasks', sessions: 'sessionTab', worktrees: 'wtWorktrees', analytics: 'octopusLaunchAnalytics',
  basics: 'octopusLaunchBasics',
  agents: 'octopusLaunchAgents',
  routing: 'octopusLaunchRouting',
} as const;
const filterLabels = { current: 'octopusCurrent', live: 'octopusLive', changes: 'octopusReview', all: 'octopusAll' } as const;
type TaskFilter = keyof typeof filterLabels;
const taskFilters = Object.keys(filterLabels) as TaskFilter[];
const tabs = { sessions: 'sessionTab', worktrees: 'wtWorktrees', analytics: 'octopusAnalytics', tasks: 'octopusTasks', basics: 'octopusBasics', agents: 'octopusAgents', routing: 'octopusRouting' } as const;

function activeRunCount(runs: readonly LocalAgentRunSnapshot[]) {
  return runs.filter(run => isLocalAgentRunLive(run.phase) && isLocalAgentRunInWorkingSet(run)).length;
}

type Props = {
  t: Translate;
  config: RoutingConfig;
  editor: React.ReactNode;
  agyGuardRef?: React.MutableRefObject<AgyUnsavedGuard | null> | undefined;
  draftDirtySections?: readonly string[] | undefined;
};
function useAdapters(config: RoutingConfig) {
  const localCfg = effectiveLocalAgentsConfig(config.localAgents);
  const store = localStatusView(localDiscoveryKey(localCfg));
  const state = React.useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  React.useEffect(() => {
    void store.load(false);
  }, [store]);
  return { ...state, store };
}

export function OctopusIcon() {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      aria-hidden
    >
      <path d="M4.5 10V8a5.5 5.5 0 0111 0v2c0 2 2 3 3 1M5 9.5c0 3-2 4.5-3.5 3M7 12c0 4-2 5-3.5 4M10 12.5v4M13 12c0 4 2 5 3.5 4" />
      <path d="M8 8h.1M12 8h.1" strokeWidth="2" />
    </svg>
  );
}
export function ActiveRunsBadge({ t }: { t: Translate }) {
  const { runs } = useLocalAgentRuns();
  const count = activeRunCount(runs);
  const summary = count ? t('octopusActive', { count }) : '';
  return count > 0 ? (
    <span
      title={summary} aria-label={summary}
      style={{
        fontVariantNumeric: 'tabular-nums',
        fontSize: 12,
        padding: '1px 6px',
        borderRadius: 8,
        background: 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.15))',
      }}
    >
      {count}
    </span>
  ) : null;
}

export function WorkbenchLauncher({ t, config, editor, agyGuardRef, draftDirtySections }: Props) {
  const adapters = useAdapters(config);
  const runs = useLocalAgentRuns();
  const [inline, setInline] = React.useState(false);
  const ready = adapters.agents?.filter((a) => a.enabled && a.available);
  const guardInlineAction = (proceed: () => void) => leaveAgy(agyGuardRef?.current, proceed);
  const summary = React.useRef<HTMLElement>(null);
  const collapse = () => guardInlineAction(() => {
    setInline(false);
    summary.current?.focus();
  });
  return (
    <section className="oct-launch">
      <style>{workbenchStyles}</style>
      <h2>{t('title')}</h2>
      <p>
        {adapters.error ??
          (ready
            ? t('octopusReady', {
                adapters: ready.length,
                accounts: ready.flatMap((a) => a.accounts ?? []).filter((a) => a.signedIn).length,
              })
            : t('localAgentsRefreshing'))}
        {' · '}
        {runs.error ?? t('octopusActive', { count: activeRunCount(runs.runs) })}
      </p>
      <nav>
        {tabOrder.map((tab, index) => (
          <button key={tab} className={index === 0 ? 'oct-primary' : undefined} onClick={() => guardInlineAction(() => openWorkbench(tab))}>
            {t(launchLabels[tab])}
          </button>
        ))}
        <button
          type="button"
          aria-label={t('hostLauncherSharedToolsAria')}
          onClick={() => guardInlineAction(() => { openSharedToolsSettings(); })}
        >
          {t('hostLauncherSharedTools')}
        </button>
      </nav>
      {!inline && !!draftDirtySections?.length && <p role="status">
        {t('dirtySectionsPrefix', { sections: draftDirtySections.join(t('language') === 'zh' ? '、' : ', ') })}
      </p>}
      <details open={inline} onToggle={event => {
        // Also protect programmatic collapse of the native disclosure.
        if (event.currentTarget.open === inline) return;
        if (inline) { event.currentTarget.open = true; collapse(); }
        else setInline(true);
      }}>
        <summary ref={summary} onClick={event => {
          event.preventDefault();
          if (inline) collapse();
          else setInline(true);
        }}>{t('octopusInline')}</summary>
        {inline && editor}
      </details>
    </section>
  );
}

type StartSource = { sourceRunId?: string; sessionId?: string };

export function TaskForm({
  source, sourceRun, sessionsById,
  simulator,
  dirtySectionLabels,
  config,
  agents, accountsReady = true,
  t,
  onStarted,
}: {
  source?: StartSource;
  sourceRun?: LocalAgentRunSnapshot | undefined;
  sessionsById?: WorkbenchSessions | undefined;
  simulator?: boolean;
  dirtySectionLabels?: readonly string[] | undefined;
  config: RoutingConfig;
  agents: readonly LocalAgentStatus[];
  accountsReady?: boolean;
  t: Translate;
  onStarted?: () => void;
}) {
  const categories = React.useMemo(() => resolveActiveRegistry(config), [config]);
  const [ownerChoices, setOwnerChoices] = React.useState<string[]>([]);
  const [ownerId, setOwnerId] = React.useState('');
  const ownerTrigger = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => { if (ownerChoices.length) ownerTrigger.current?.focus(); }, [ownerChoices]);
  const formOwner = ownerId || (!ownerChoices.length && (source?.sessionId || sourceRun?.sessionId)) || '';
  const owner = formOwner ? sessionsById?.[formOwner] : undefined;
  const baseDir = owner?.cwd || (!formOwner && !ownerChoices.length && (sourceRun?.worktree?.repoRoot || sourceRun?.cwd));
  const defaultCategory = categories.byId.has('deep') ? 'deep' : (categories.entries[0]?.id ?? '');
  const [category, setCategory] = React.useState('');
  const selectedCategory = categories.byId.has(category) ? category : defaultCategory;
  const [model, setModel] = React.useState('');
  const [agent, setAgent] = React.useState('');
  const [mode, setMode] = React.useState<LocalAgentWritePolicy | ''>('');
  const [strict, setStrict] = React.useState(false);
  const [resetEpoch, setResetEpoch] = React.useState(0);
  const [busy, setBusy] = React.useState(false);
  const attachments = useImageAttachments(busy);
  const imagePicker = React.useRef<HTMLInputElement>(null);
  const [error, setError] = React.useState('');
  const [preview, setPreview] = React.useState<{
    config: RoutingConfig; selection: LocalAgentPreviewSelection;
  }>();
  const clearFeedback = React.useCallback(() => {
    setPreview(undefined);
    setError('');
  }, []);
  const zh = t('language') === 'zh';
  const selection = preview?.config === config ? preview.selection : undefined;
  // Keep the executor in the selection even when two adapters publish the same ID.
  const [pin, setPin] = React.useState<{ agent: string; id: string; label: string }>();
  const accounts = agents.flatMap(status => {
    if (agent && agent !== status.id) return [];
    const modelId = model.trim() && (findModelInAgent(status, model.trim())?.entry.id ?? model.trim());
    return namedOptions(status, zh, modelId).map(option => ({
      agent: status.id, id: option.value, value: JSON.stringify([status.id, option.value]),
      label: status.label + ' · ' + option.label, detail: option.detail,
    }));
  });
  const selected = pin && accounts.find(a => a.agent === pin.agent && a.id === pin.id);
  const modelOptions = React.useMemo(() => localModelOptions(
    agents.filter(s => s.enabled && (!agent || s.id === agent))), [agent, agents]);
  const modelValue = model ? JSON.stringify({ channel: 'local', agent, model }) : '';
  const unavailable = !!pin && (!selected || agent !== pin.agent || !accountsReady);
  const accountLabel = t('octopusAccount');
  const chooseAgain = zh ? '原账号不可用或与执行器不匹配。请重新选择账号或明确改回自动。'
    : 'The selected account is unavailable or belongs to another executor. Choose an account or switch back to automatic.';
  const accountName = (executor: string, id: string) => displayAccount(id,
    agents.find(s => s.id === executor)?.accounts, t('octopusAccount'));
  const rule = scenarioRule(config.scenarioRoutes, selectedCategory);
  const policy = effectiveLocalAgentsConfig(config.localAgents);
  const matching = [rule?.primary, rule?.fallback].flatMap(e =>
    e?.channel === 'local' && (!agent || e.agent === agent) && (!model.trim() || e.model === model.trim()) ? [e] : []);
  const paused = rule?.needsLocalTarget && !agent && !model.trim();
  const savedPins = matching.flatMap(endpoint => endpoint.accountId
    ? [endpoint.agent + ' · ' + accountName(endpoint.agent, endpoint.accountId)] : []);
  const defaultAccount = savedPins.length ? (zh ? '遵循场景绑定' : 'Use scenario bindings') : t('octopusAuto');
  const readable = (executor: string, value: string) => value.replace(/(?:cx|oc)-[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi,
    id => accountName(executor, id));
  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (paused) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const value = (key: string) => String(fields.get(key) ?? '').trim();
    const args: LocalAgentPreviewRequest = {};
    for (const key of ['agent', 'accountId', 'model', 'effort', 'category', 'workload', 'cwd'] as const)
      if (value(key)) args[key] = value(key);
    if (pin) {
      if (unavailable || args.agent !== pin.agent) { setError(chooseAgain); return; }
      args.accountId = pin.id;
    }
    const depth = value('depth');
    if (depth === 'complex' || depth === 'routine') args.depth = depth;
    // Only an explicit selection overrides the saved policy. A disabled selector
    // has no FormData entry; the controlled value also covers that case.
    const selectedMode = fields.has('strict') ? 'read-only' : (fields.get('writeMode') ?? mode);
    if (isLocalAgentWritePolicy(selectedMode)) args.writeMode = selectedMode;
    const approval = value('approvalPolicy');
    if (args.agent === 'agy' && (approval === 'auto' || approval === 'review' || approval === 'file-only')) args.approvalPolicy = approval;
    if (fields.has('strict')) args.requiresStrictReadOnly = true;
    if (fields.has('resume')) args.requiresResume = true;
    if (ownerChoices.length && !ownerChoices.includes(ownerId)) { setError(t('octopusChooseSession')); return; }
    if (!simulator && !value('prompt') && !attachments.images.length) { setError(t('octopusPrompt')); return; }
    if (attachments.readingImages) return;
    if (attachments.images.length) args.requiresImage = true;
    setBusy(true);
    setError('');
    setPreview(undefined);
    try {
      if (simulator) {
        const { selection } = await previewWorkbenchRoute({
          ...args,
          ...(formOwner ? { sessionId: formOwner } : {}),
        });
        setPreview({ config, selection });
      } else {
        const result = await startWorkbenchRun({
          ...args, ...(ownerId ? { sessionId: ownerId } : source),
          prompt: value('prompt'),
          ...(value('description') && { description: value('description') }),
          ...(attachments.images.length ? { images: attachments.images } : {}),
        });
        form.reset();
        attachments.clear();
        setAgent('');
        setPin(undefined);
        setCategory('');
        setModel('');
        setMode('');
        setResetEpoch((n) => n + 1);
        openWorkbench('tasks', result.runId);
        onStarted?.();
      }
    } catch (e) {
      if (e instanceof WorkbenchOwnerRequired) { setOwnerChoices(e.sessionIds); setOwnerId(''); setError(t(e.sessionIds.length ? 'octopusChooseSession' : 'octopusOpenOwner')); }
      else setError(readable(agent, e instanceof Error ? e.message : String(e)));
    } finally {
      setBusy(false);
    }
  };
  const pins = (
    <>
      <label>
        {t('octopusExecutor')}
        <OctopusSelect
          name="agent"
          aria-label={t('octopusExecutor')}
          disabled={busy}
          searchable={false}
          value={agent}
          onChange={(next) => {
            setAgent(next);
            setModel('');
            clearFeedback();
          }}
          options={[
            { value: '', label: t('octopusAuto') },
            ...agents.map((a) => ({ value: a.id, label: a.label, disabled: !a.enabled })),
          ]}
        />
      </label>
      <label>
        {t('localAgentsFactModel')}
        {simulator ? <>
          <input type="hidden" name="model" value={model}/>
          <OctopusSelect aria-label={t('localAgentsFactModel')} disabled={busy} value={modelValue}
            searchable searchPlaceholder={t('searchModels')} emptyText={t('noModels')} allGroupsLabel={t('routeAllProviders')}
            minMenuWidth={320} missingLabel={model}
            options={[{ value: '', label: t('octopusAuto') }, ...modelOptions]}
            onChange={value => {
              if (value) {
                const endpoint = JSON.parse(value) as {agent:string; model:string};
                setAgent(endpoint.agent);
                setModel(endpoint.model);
              } else setModel('');
              clearFeedback();
            }}/>
        </> : <input name="model" value={model} onChange={e => setModel(e.currentTarget.value)} placeholder={t('octopusAuto')} />}
      </label>
      {(accounts.length > 0 || pin || savedPins.length > 0) && <label>
        {accountLabel}
        <OctopusSelect
          aria-label={accountLabel}
          aria-invalid={unavailable}
          disabled={busy}
          value={pin ? JSON.stringify([pin.agent, pin.id]) : ''}
          onChange={value => {
            const choice = accounts.find(a => a.value === value);
            if (value && !choice) return;
            if (choice) setAgent(choice.agent);
            setPin(choice);
            clearFeedback();
          }}
          options={[
            { value: '', label: defaultAccount },
            ...(pin && !selected ? [{ value: JSON.stringify([pin.agent, pin.id]), label: pin.label, disabled: true }] : []),
            ...accounts,
          ]}
        />
        {unavailable && <span role="alert">{chooseAgain}</span>}
        {!pin && !!savedPins.length && <small>{savedPins.join(' / ')}</small>}
        {!unavailable && selected?.detail && <small>{selected.detail}</small>}
      </label>}
      <label>
        {t('localAgentsFactMode')}
        <OctopusSelect name="writeMode" aria-label={t('localAgentsFactMode')} disabled={busy || strict}
          searchable={false} value={mode}
          onChange={next => { setMode(isLocalAgentWritePolicy(next) ? next : ''); clearFeedback(); }}
          options={[
            { value: '', label: strict ? t('octopusStrict') : policy.writePolicy === 'workspace-write' ? t('octopusDefaultWrite')
              : t('octopusDefaultWrite') + ' · ' + executionLabel(localTurnWriteBoundary(policy.writePolicy, selectedCategory), t) },
            ...(['worktree', 'read-only', 'workspace-write'] as const).map(w => ({
              value:w, label:executionLabel(w,t),
              disabled: w === 'workspace-write' && policy.writePolicy !== w,
            })),
          ]}/>
        {policy.writePolicy === 'workspace-write' && <small>{zh
          ? '直接写入仅适用于标准会话。总控会话请用隔离工作树。'
          : 'Direct writes are for standard sessions only. Use a worktree with a coordinator.'}</small>}
      </label>
    </>
  );
  return (
    <form
      className="oct-form"
      onSubmit={submit}
      onChange={clearFeedback}
    >
      <fieldset disabled={busy}>
        {simulator && (
          <div className="oct-sim-notice" role="note" data-dirty={dirtySectionLabels?.length ? 'true' : undefined}>
            <span>{t('simulatorSavedOnlyNotice')}</span>
            {dirtySectionLabels && dirtySectionLabels.length > 0 && (
              <div>
                <strong>
                  {t('simulatorDirtyWarning', {
                    sections: dirtySectionLabels.join(t('language') === 'zh' ? '、' : ', '),
                  })}
                </strong>
              </div>
            )}
          </div>
        )}
        {ownerChoices.length > 0 && <label>{t('octopusChooseSession')}
          <OctopusSelect triggerRef={ownerTrigger} showDetailInTrigger aria-label={t('octopusChooseSession')} aria-required="true" disabled={busy}
            value={ownerId} placeholder={t('octopusChooseSession')}
            onChange={id => { setOwnerId(id); clearFeedback(); }}
            options={ownerChoices.map(id => ({ value: id, label: sessionsById?.[id]?.displayTitle || sessionsById?.[id]?.title || id,
              detail: [sessionsById?.[id]?.cwd, id].filter(Boolean).join(' · ') }))} />
        </label>}
        {!simulator && !ownerChoices.length && <p>{formOwner ? `${t('octopusOwner')}: ${owner?.displayTitle || owner?.title || formOwner}`
              : sourceRun ? t('octopusDirectOwner') : t('octopusAutoOwner')}</p>}
        <label>{t('octopusCwd')}
          <input name="cwd" placeholder={baseDir || t(formOwner ? 'octopusSessionDirectory' : 'octopusDirectDirectory')} />
        </label>
        {!simulator && (
          <div>
            <label>{t('sessionNewTitle')}<input name="description" maxLength={200}/></label>
            <label>{t('octopusGoal')}
            <textarea name="prompt" rows={3} placeholder={t('octopusPrompt')} onPaste={attachments.onPaste} onDragOver={event => { if (!busy) event.preventDefault(); }} onDrop={attachments.onDrop} /></label>
            {attachments.images.length > 0 && <ImageStrip images={attachments.images} t={t} onRemove={attachments.remove} />}
            {attachments.imageError && <span role="alert">{t('localAgentsImageInvalid')}</span>}
            <input ref={imagePicker} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden onChange={event => { void attachments.addImages(Array.from(event.currentTarget.files ?? [])); event.currentTarget.value = ''; }} />
            <button type="button" disabled={busy || attachments.readingImages} onClick={() => imagePicker.current?.click()}>{t('localAgentsImageAdd')}</button>
          </div>
        )}
        <label>
          {t('localAgentsFactCategory')}
          <OctopusSelect
            name="category"
            aria-label={t('localAgentsFactCategory')}
            disabled={busy}
            value={selectedCategory}
            minMenuWidth={210}
            onChange={next => { setCategory(next); clearFeedback(); }}
            options={categories.entries.map((c) => ({
              value: c.id,
              label: t('language') === 'zh' ? c.nameZh : c.nameEn,
              detail: c.id,
            }))}
          />
        </label>
        {simulator ? (
          <>
            {pins}
            <label>
              {t('octopusDepth')}
              <OctopusSelect
                key={`depth:${resetEpoch}`}
                name="depth"
                aria-label={t('octopusDepth')}
                disabled={busy}
                searchable={false}
                defaultValue="routine"
                onChange={clearFeedback}
                options={[
                  { value: 'routine', label: t('octopusRoutine') },
                  { value: 'complex', label: t('octopusComplex') },
                ]}
              />
            </label>
            <label>
              {t('octopusWorkload')}
              <OctopusSelect
                key={`workload:${resetEpoch}`}
                name="workload"
                aria-label={t('octopusWorkload')}
                disabled={busy}
                searchable={false}
                defaultValue="repository-code"
                onChange={clearFeedback}
                options={(['repository-code', 'general', 'terminal', 'visual', 'prose'] as const).map((w, i) => ({
                  value: w,
                  label: t((['octopusWorkCode', 'octopusWorkGeneral', 'octopusWorkTerminal', 'octopusWorkVisual', 'octopusWorkProse'] as const)[i]!),
                }))}
              />
            </label>
            <label>
              <input type="checkbox" name="strict" checked={strict} disabled={!!mode && mode !== 'read-only'}
                onChange={event => setStrict(event.currentTarget.checked)}/>
              {t('octopusStrict')}
            </label>
            <label>
              <input key={`resume:${resetEpoch}`} type="checkbox" name="resume" disabled={busy} />
              {t('octopusResume')}
            </label>
          </>
        ) : (
          <details>
            <summary>{t('octopusAdvanced')}</summary>
            {pins}
            <label>
              {t('octopusEffort')}
              <input key={`effort-default:${resetEpoch}`} name="effort" placeholder={t('octopusAuto')} />
            </label>
            {agent === 'agy' && <label>
              {t('octopusApproval')}
              <OctopusSelect
                key={`approval:${resetEpoch}`}
                name="approvalPolicy"
                aria-label={t('octopusApproval')}
                disabled={busy}
                searchable={false}
                defaultValue=""
                onChange={clearFeedback}
                options={[
                  { value: '', label: t('octopusDefault') },
                  ...['auto', 'file-only'].map((p) => ({
                    value: p,
                    label: executionLabel(p, t),
                  })),
                ]}
              />
            </label>}
          </details>
        )}
        {paused && <span role="alert">{zh
          ? '旧 DSH 路由已暂停。请指定本地代理，或在场景路由中确认新目标。'
          : 'This legacy DSH route is paused. Choose a local agent or confirm a replacement in Scenario routing.'}</span>}
        <button className="oct-primary" disabled={busy || unavailable || paused || !categories.entries.length}>
          {busy ? '…' : t(simulator ? 'octopusSimulate' : 'octopusStart')}
        </button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      {selection && (
        <section aria-live="polite">
          <strong>
            {[selection.agentLabel, selection.accountId && accountName(selection.agent, selection.accountId), selection.model, selection.effort]
              .filter(Boolean)
              .join(' · ')}
          </strong>
          <p>{readable(selection.agent, executionLabel(selection.explanation.summary, t))}</p>
          <p>
            {executionLabel(selection.writeBoundary, t)} · {executionLabel(selection.approvalPolicy, t)}
          </p>
          {selection.sharedHostTools && (
            <details>
              <summary>{zh ? '预计共享的宿主工具' : 'Expected host tools'} · {selection.sharedHostTools.length}</summary>
              <p style={{ overflowWrap: 'anywhere' }}>{selection.sharedHostTools.join(', ') || (zh ? '无' : 'None')}</p>
            </details>
          )}
          {selection.explanation.excluded.length > 0 && (
            <ul>
              {selection.explanation.excluded.map((e, i) => (
                <li key={i}>{[e.agent, e.accountId && accountName(e.agent, e.accountId), e.reason, e.detail && readable(e.agent, e.detail)].filter(Boolean).join(' · ')}</li>
              ))}
            </ul>
          )}
        </section>
      )}
    </form>
  );
}

type DeleteTarget = { kind: 'run'; run: LocalAgentRunSnapshot } | { kind: 'group'; group: WorkbenchSessionGroup };

export function OctopusWorkbench({ t, config, renderEditor, sessionsById, draftDirtySections, search }: Omit<Props, 'editor'> & {
  search?: HostSearch | undefined;
  renderEditor: (view: OctopusTab, simulator: React.ReactNode) => React.ReactNode;
  sessionsById?: WorkbenchSessions | undefined;
}) {
  const [storageView] = React.useState(createWorktreeStorageView);
  const navigation = React.useSyncExternalStore(workbenchNavigation.subscribe, workbenchNavigation.snapshot, workbenchNavigation.snapshot);
  const { activeTab, selectedRunId, sessionId } = navigation;
  const list = useLocalAgentRuns();
  const unread = useLocalAgentUnread();
  const adapters = useAdapters(config);
  const [filter, setFilter] = React.useState<TaskFilter>('current');
  const [query, setQuery] = React.useState('');
  const [startSource, setStartSource] = React.useState<StartSource>();
  const newTaskOpen = !!startSource;
  const [target, setTarget] = React.useState<DeleteTarget | null>(null);

  const [deleting, setDeleting] = React.useState(false);
  const [deleteError, setDeleteError] = React.useState('');
  const [collapsed, setCollapsed] = React.useState<Record<string, boolean>>({});
  const [railCollapsed, setRailCollapsed] = React.useState(() => readStoredBoolean(STORAGE_RAIL_COLLAPSED, false));
  const [railWidth, setRailWidth] = React.useState(() => readStoredNumber(STORAGE_RAIL_WIDTH, RAIL_MIN_WIDTH, RAIL_MAX_WIDTH, RAIL_DEFAULT_WIDTH));
  const [draggingRail, setDraggingRail] = React.useState(false);
  const [fullDiffOpen, setFullDiffOpen] = React.useState(false);
  const [fullDiffFocusFile, setFullDiffFocusFile] = React.useState<string | null>(null);
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (activeTab !== 'tasks') {
      setFullDiffOpen(false);
      setFullDiffFocusFile(null);
    }
  }, [activeTab]);
  React.useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 60_000); return () => clearInterval(timer); }, []);
  const toggleRail = React.useCallback(() => {
    setRailCollapsed((prev) => {
      const next = !prev;
      writeStoredBoolean(STORAGE_RAIL_COLLAPSED, next);
      return next;
    });
  }, []);
  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (shouldToggleRailOnKeydown(event, {
        tasksActive: activeTab === 'tasks',
        fullDiffOpen,
        modalOpen: newTaskOpen || target !== null,
      })) {
        event.preventDefault();
        toggleRail();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, fullDiffOpen, newTaskOpen, target, toggleRail]);
  const railDragCleanupRef = React.useRef<(() => void) | null>(null);
  React.useEffect(() => () => { railDragCleanupRef.current?.(); }, []);
  const startRailResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || railCollapsed) return;
    event.preventDefault();
    railDragCleanupRef.current?.();
    const startX = event.clientX;
    const startWidth = railWidth;
    let latest = startWidth;
    setDraggingRail(true);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    const onMove = (moveEvent: PointerEvent) => {
      latest = clampRailWidth(startWidth + (moveEvent.clientX - startX));
      setRailWidth(latest);
    };
    const cleanup = (persist: boolean) => {
      railDragCleanupRef.current = null;
      setDraggingRail(false);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      if (persist) writeStoredNumber(STORAGE_RAIL_WIDTH, latest);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    const onUp = () => cleanup(true);
    railDragCleanupRef.current = () => cleanup(false);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };
  const closeNew = React.useCallback(() => setStartSource(undefined), []);
  const closeDelete = React.useCallback(() => { if (!deleting) { setTarget(null); setDeleteError(''); } }, [deleting]);
  const requestDelete = (next: DeleteTarget) => { discard.cancel(); setDeleteError(''); setTarget(next); };
  const openFullDiff = React.useCallback((file?: string | null) => {
    setFullDiffFocusFile(file ?? null);
    setFullDiffOpen(true);
  }, []);
  const closeFullDiff = React.useCallback(() => {
    setFullDiffOpen(false);
  }, []);
  const clearFullDiffFocus = React.useCallback(() => {
    setFullDiffFocusFile(null);
  }, []);
  const locale = t('language');
  const scopes = React.useMemo(() => {
    const all = list.runs.filter(run => !run.sessionArchived);
    const current = all.filter(isLocalAgentRunInWorkingSet);
    return { current, live: current.filter(r => isLocalAgentRunLive(r.phase)), changes: current.filter(isRunPendingMerge), all };
  }, [list.runs]);
  // A direct result has no coordinator inbox. Signal it on All without
  // bringing completed tasks back into the shared working set.
  const unreadResults = unread.unreadIds.size > 0 && scopes.all.some(run => unread.unreadIds.has(run.runId) &&
    run.routeDecision?.source === 'workbench' && !run.turnCallId && !isLocalAgentRunInWorkingSet(run));
  const filteredRuns: LocalAgentRunSnapshot[] = scopes[filter];
  const allGroups = React.useMemo(
    () => groupWorkbenchRuns(filteredRuns, sessionsById, { locale, unreadIds: unread.unreadIds }),
    [filteredRuns, sessionsById, locale, unread.unreadIds],
  );
  const groups = React.useMemo(
    () => query.trim() ? groupWorkbenchRuns(filteredRuns, sessionsById, { locale, unreadIds: unread.unreadIds, query }) : allGroups,
    [filteredRuns, sessionsById, locale, unread.unreadIds, query, allGroups],
  );
  const recentGroups = React.useMemo(
    () => new Set([...allGroups].sort((a, b) => b.latestActivityAt - a.latestActivityAt).slice(0, 3).map(group => group.key)),
    [allGroups],
  );
  const currentSessions = Object.entries(sessionsById ?? {}).filter(([, session]) => (session.retainedBy?.mainView ?? 0) > 0);
  const currentSession = currentSessions.length === 1 ? currentSessions[0]![0] : undefined;
  const fallback = (currentSession ? filteredRuns.find(run => visibleInSession(run, currentSession)) : undefined)
    ?? filteredRuns.find(run => !run.sessionId || visibleInSession(run, run.sessionId));
  // An automatically opened direct task is already marked read. Keep its
  // detail mounted when it finishes, without changing the next task's owner.
  const [directDetail, setDirectDetail] = React.useState<string>();
  const viewed = directDetail ? scopes.all.find(r => r.runId === directDetail) : undefined;
  const selected = selectedRunId ?? (viewed ?? fallback)?.runId;
  React.useEffect(() => {
    if (selectedRunId || activeTab !== 'tasks') setDirectDetail(undefined);
    else if (!viewed) {
      const direct = fallback?.routeDecision?.source === 'workbench' && !fallback.turnCallId;
      setDirectDetail(direct && isLocalAgentRunLive(fallback.phase) ? fallback.runId : undefined);
    }
  }, [activeTab, selectedRunId, viewed, fallback]);

  // Reveal an explicit jump once, including when its first list snapshot
  // arrives late. A later completion should leave the open detail intact.
  const located = React.useRef<typeof navigation | undefined>(undefined);
  React.useEffect(() => {
    if (activeTab !== 'tasks' || !selectedRunId || located.current === navigation) return;
    const run = scopes.all.find(r => r.runId === selectedRunId);
    if (!run) return;
    located.current = navigation;
    if (!filteredRuns.includes(run)) setFilter(scopes.current.includes(run) ? 'current' : 'all');
    if (query && !groups.some(group => group.runs.includes(run))) setQuery('');
    const key = workbenchGroupKey(run);
    if (collapsed[key]) setCollapsed(prev => ({ ...prev, [key]: false }));
  }, [navigation, activeTab, selectedRunId, scopes, filteredRuns, query, groups, collapsed]);
  const changeFilter = (next: TaskFilter) => {
    if (selectedRunId && !scopes[next].some(r => r.runId === selectedRunId)) selectWorkbenchRun();
    setDirectDetail(undefined);
    setFilter(next);
  };
  React.useEffect(() => {
    setFullDiffOpen(false);
    setFullDiffFocusFile(null);
  }, [selected]);
  const selectedGroup = React.useMemo(() => {
    const group = allGroups.find(g => g.runs.some(run => run.runId === selected));
    if (group || !selected) return group;
    const run = scopes.all.find(r => r.runId === selected);
    return run && groupWorkbenchRuns([run], sessionsById, { locale })[0];
  }, [allGroups, selected, scopes.all, sessionsById, locale]);
  const targetRun = target?.kind === 'run' ? list.runs.find(run => run.runId === target.run.runId) ?? target.run : undefined;
  const discard = useDiscardConfirmation(targetRun);
  const confirmDelete = async () => {
    if (!target || deleting) return;
    setDeleting(true); setDeleteError('');
    const ids = target.kind === 'run' ? [target.run.runId] : target.group.settledDeletableIds;
    const deleted = new Set<string>();
    const failures: string[] = [];
    for (const id of ids) {
      const result = await list.deleteRun(id, target.kind === 'run' ? { discardWorktree: !!discard.pin, ...(discard.pin && { pin: discard.pin }) } : { onlySettled: true });
      if (result.ok) deleted.add(id); else failures.push(result.error);
    }
    if (selected && deleted.has(selected)) selectWorkbenchRun();
    setDeleting(false);
    if (failures.length) {
      setDeleteError(failures.join(' · '));
      if (target.kind === 'group') setTarget({ kind: 'group', group: { ...target.group, settledDeletableIds: ids.filter(id => !deleted.has(id)) } });
    } else setTarget(null);
  };
  const showFullDiff = Boolean(fullDiffOpen && selected);
  return <main className="oct-workbench">
    <style>{workbenchStyles}</style>
    <header className="oct-bar">
      <div className="oct-bar-brand">
        {activeTab === 'tasks' && !showFullDiff && (
          <button
            type="button"
            className="oct-rail-toggle"
            aria-label={t('octopusToggleSidebar')}
            title={t('octopusToggleSidebar')}
            aria-expanded={!railCollapsed}
            onClick={toggleRail}
          >
            <WorkbenchIcon name="sidebar" />
          </button>
        )}
        <h1><OctopusIcon /> {t('octopusWorkbenchTitle')}</h1>
      </div>
      <nav className="oct-tabs" aria-label={t('octopusNavLabel')}>
        {tabOrder.map(tab => <button key={tab} aria-current={activeTab === tab ? 'page' : undefined} onClick={() => {
          if (tab === activeTab) setFullDiffOpen(false);
          else openWorkbench(tab);
        }}>{t(tabs[tab])}</button>)}
      </nav>
      <button className="oct-back" onClick={backToChat}>
        {t('octopusBack')}
      </button>
    </header>
    {activeTab === 'tasks' ? <div
      className="oct-tasks"
      data-rail-collapsed={railCollapsed}
      data-full-diff={showFullDiff}
      style={{ '--oct-rail-width': `${railWidth}px` } as React.CSSProperties}
    >
      <aside className="oct-rail" hidden={railCollapsed || showFullDiff}>
        <div className="oct-rail-toolbar">
          <label className="oct-search"><WorkbenchIcon name="search"/><input aria-label={t('octopusSearchRuns')} placeholder={t('octopusSearchRuns')} value={query} onChange={event => setQuery(event.currentTarget.value)}/>{query && <button type="button" aria-label={t('octopusClearSearch')} onClick={() => setQuery('')}>×</button>}</label>
          <button className="oct-new" type="button" aria-expanded={newTaskOpen} onClick={() => {
             setStartSource(selectedRunId ? { sourceRunId: selectedRunId, ...(sessionId ? { sessionId } : {}) }
               : currentSession ? { sessionId: currentSession } : {});
          }}>+ {t('octopusNew')}</button>
        </div>
        <div className="oct-filters">{taskFilters.map(key => {
          const label = t(key === 'changes' ? 'octopusPending' : filterLabels[key]);
          const hint = key === 'all' && unreadResults ? label + ' · ' + t('octopusUnreadResults') : label;
          return <button key={key} type="button" title={hint} aria-pressed={filter === key} onClick={() => changeFilter(key)}>
            {t(filterLabels[key])} {key === 'all' ? unreadResults && <span role="img" aria-label={t('octopusUnreadResults')}>●</span>
              : <span>{(list.loading || list.error) && !scopes.all.length ? '—' : scopes[key].length}</span>}
          </button>;
        })}</div>
        {list.error && <p role="alert">{list.error}</p>}{adapters.error && <p role="alert">{adapters.error}</p>}
        {!list.loading && !list.error && !groups.length && query && <p className="oct-no-matches">{t('octopusNoMatches')}</p>}
        {groups.map(group => {
          const fullGroup = allGroups.find(item => item.key === group.key) ?? group;
          const expanded = query.trim() ? true : !(collapsed[group.key] ?? !(group.runs.some(run => run.runId === selected) || group.liveCount > 0 || recentGroups.has(group.key)));
          const status = group.liveCount ? 'live' : group.pendingMergeCount ? 'pending' : group.hasUnread ? 'unread' : '';
          return <section className="oct-group" key={group.key}>
            <div className="oct-group-header">
              <button type="button" className="oct-group-toggle" aria-expanded={expanded} onClick={() => setCollapsed(prev => ({ ...prev, [group.key]: expanded }))}>
                <span className="oct-chevron" data-expanded={expanded}><WorkbenchIcon name="chevron"/></span><WorkbenchIcon name="session"/><span className="oct-group-title" title={group.title}>{group.title}</span><span className="oct-group-count">{group.totalCount}</span>{!expanded && status && <span className="oct-group-status" data-status={status}/>}</button>
              {fullGroup.settledDeletableIds.length > 0 && <button type="button" className="oct-group-clear oct-icon-button oct-icon-danger" aria-label={t('octopusClearSettled')} title={t('octopusClearSettled')} onClick={() => requestDelete({ kind: 'group', group: fullGroup })}><WorkbenchIcon name="trash"/></button>}
            </div>
            {expanded && <div className="oct-group-runs">{group.runs.map(run => {
              const agentMergeSummary = historySummary(run.worktree, t);
              const branchBadgeTitle = agentMergeSummary?.badge;
              const showBranchIcon = isLocalAgentRunLive(run.phase)
                ? run.worktree?.status === 'active'
                : isRunPendingMerge(run);
              const tooltip = [
                run.sessionTitle || run.description,
                [run.agentLabel, run.model, run.effort].filter(Boolean).join(' · '),
                executionLabel(run.evidence?.writeBoundary ?? (run.worktree ? 'worktree' : run.readOnly ? 'read-only' : 'workspace-write'), t),
                formatRunDuration(run.durationMs ?? ((run.finishedAt ?? now) - run.startedAt)),
                run.worktree?.branch,
                agentMergeSummary ? [agentMergeSummary.badge, agentMergeSummary.detail].filter(Boolean).join(' · ') : '',
              ].filter(Boolean).join('\n');
              return <div key={run.runId} className="oct-run" data-selected={run.runId === selected}>
                <button type="button" className="oct-run-main" aria-pressed={run.runId === selected} title={tooltip} onClick={() => openWorkbench('tasks', run.runId)}>
                  <span className="oct-run-dot" data-state={runDotState(run.phase, run.receipt)} data-unread={unread.unreadIds.has(run.runId)} title={phaseLabel(run.phase, t, run.receipt)} aria-label={phaseLabel(run.phase, t, run.receipt)}/><span className="oct-run-title">{run.sessionTitle || run.description}</span>
                  <span className="oct-run-rest">{showBranchIcon && <span className="oct-branch-icon" data-agent-merge={agentMergeSummary?.status} title={branchBadgeTitle} aria-label={branchBadgeTitle}><WorkbenchIcon name="branch"/></span>}<time>{formatCompactRelativeTime(run.finishedAt ?? run.updatedAt ?? run.startedAt, now, t('language'))}</time></span>
                </button>
                <button type="button" className="oct-run-delete oct-icon-button oct-icon-danger" aria-label={t('octopusDelete')} title={t('octopusDelete')} onClick={event => { event.stopPropagation(); requestDelete({ kind: 'run', run }); }}><WorkbenchIcon name="trash"/></button>
              </div>;
            })}</div>}
          </section>;
        })}
        {!railCollapsed && !showFullDiff && (
          <div
            className="oct-rail-resizer"
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t('octopusResizeSidebar')}
            aria-valuenow={railWidth}
            aria-valuemin={RAIL_MIN_WIDTH}
            aria-valuemax={RAIL_MAX_WIDTH}
            data-dragging={draggingRail}
            onPointerDown={startRailResize}
            onDoubleClick={() => {
              setRailWidth(RAIL_DEFAULT_WIDTH);
              writeStoredNumber(STORAGE_RAIL_WIDTH, RAIL_DEFAULT_WIDTH);
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                event.preventDefault();
                const next = clampRailWidth(railWidth + (event.key === 'ArrowRight' ? 12 : -12));
                setRailWidth(next);
                writeStoredNumber(STORAGE_RAIL_WIDTH, next);
              }
            }}
          />
        )}
      </aside>
      {selected ? (
        <LocalAgentSessionInner
          workbench
          statusStore={adapters.store}
          key={selected}
          runId={selected}
          t={t}
          parentSessionTitle={selectedGroup?.title}
          onRequestDelete={run => requestDelete({ kind: 'run', run })}
          fullDiffOpen={showFullDiff}
          fullDiffFocusFile={fullDiffFocusFile}
          onOpenFullDiff={openFullDiff}
          onCloseFullDiff={closeFullDiff}
          onFullDiffFocusHandled={clearFullDiffFocus}
        />
      ) : (
        <p className="oct-empty">{t(list.error ? 'dispatchError' : list.loading ? 'hostToolsLoading' :
          !scopes.all.length ? 'octopusEmpty' : filter === 'current' ? 'octopusCurrentEmpty' : 'octopusNoMatches')}</p>
      )}
    </div> : null}
    {activeTab === 'sessions' && <div className="oct-page"><div className="oct-page-inner oct-page-wide">
      <AgentSessions search={search} t={t} localAgentsConfig={config?.localAgents} runs={list.runs} refresh={list.refresh} sessionsById={sessionsById} storageView={storageView}/>
    </div></div>}
    {activeTab === 'worktrees' && <div className="oct-page"><div className="oct-page-inner"><WorktreeStoragePanel runs={list.runs} disconnected={!!list.error} refreshRuns={list.refresh} view={storageView} t={t} sessionsById={sessionsById}/></div></div>}
    {activeTab === 'analytics' && <div className="oct-page"><div className="oct-page-inner oct-page-wide"><AnalyticsDashboard t={t} /></div></div>}
    <div className="oct-page" hidden={activeTab === 'tasks' || activeTab === 'sessions' || activeTab === 'worktrees' || activeTab === 'analytics'}>
      <div className="oct-page-inner">
        {renderEditor(activeTab, <TaskForm simulator sessionsById={sessionsById} dirtySectionLabels={draftDirtySections}
          config={config} agents={adapters.agents ?? []} accountsReady={!adapters.error && !adapters.busy && adapters.fresh !== false} t={t} />)}
      </div>
    </div>
    {newTaskOpen && <WorkbenchModal title={t('octopusNew')} close={closeNew}><div className="oct-modal-head"><h2>{t('octopusNew')}</h2><button type="button" className="oct-icon-button" aria-label={t('octopusClose')} onClick={closeNew}>×</button></div><TaskForm source={startSource!} sourceRun={list.runs.find(run => run.runId === startSource?.sourceRunId)} sessionsById={sessionsById} config={config} agents={adapters.agents ?? []} accountsReady={!adapters.error && !adapters.busy && adapters.fresh !== false} t={t} onStarted={closeNew}/></WorkbenchModal>}
    {target && <WorkbenchModal title={t(target.kind === 'run' ? 'octopusDeleteConfirm' : 'octopusClearConfirm')} close={closeDelete}>
      <div className="oct-modal-head"><h2>{t(target.kind === 'run' ? 'octopusDeleteConfirm' : 'octopusClearConfirm')}</h2><button type="button" className="oct-icon-button" aria-label={t('octopusClose')} disabled={deleting} onClick={closeDelete}>×</button></div>
      {target.kind === 'run' && targetRun ? <><p>{t('octopusDeleteDescription')}</p><p className="oct-delete-title"><strong>{targetRun.sessionTitle || targetRun.description}</strong><br/><span>{[targetRun.agentLabel, targetRun.model, targetRun.effort].filter(Boolean).join(' · ')}</span></p>{isLocalAgentRunLive(targetRun.phase) && <p className="oct-delete-warning">{t('octopusDeleteLive')}</p>}{targetRun.worktree?.status === 'active' && <><code className="oct-branch-pill"><WorkbenchIcon name="branch"/>{targetRun.worktree.branch}</code><label className="oct-discard-option"><input type="checkbox" checked={!!discard.pin} disabled={deleting || discard.preparing || isLocalAgentRunLive(targetRun.phase)} onChange={event => event.currentTarget.checked ? void discard.prepare() : discard.cancel()}/>{t('octopusDiscardWithDelete')}</label></>}</> : target.kind === 'group' && <p>{t('octopusClearDescription', { title: target.group.title, count: target.group.settledDeletableIds.length })}</p>}
      <p className="oct-native-delete-note" data-cleanup={config?.localAgents?.nativeCleanupOnForget ?? 'archive'}>
        {nativeCleanupHint(t, config?.localAgents?.nativeCleanupOnForget ?? 'archive')}
      </p>
      {discard.error && <p role="alert">{t('wtDiscardBlocked')}</p>}{deleteError && <p role="alert">{deleteError}</p>}<div className="oct-modal-actions"><button type="button" disabled={deleting} onClick={closeDelete}>{t('localAgentsWorktreeCancel')}</button><button type="button" className="oct-danger" disabled={deleting || discard.preparing} onClick={event => { event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus(); void confirmDelete(); }}>{deleting ? t('octopusDeleting') : t('octopusDeleteAction')}</button></div>
    </WorkbenchModal>}
  </main>;
}
