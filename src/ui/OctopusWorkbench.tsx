import * as React from 'react';
import { resolveActiveRegistry } from '../core/active-registry.ts';
import { displayAccount, namedOptions } from './account-options.ts';
import { scenarioRule } from '../core/scenario-routing.ts';
import type { RoutingConfig } from '../core/routing-policy.ts';
import { automaticParticipation, effectiveLocalAgentsConfig, findModelInAgent, isLocalAgentWritePolicy, localDiscoveryKey,
  localTurnWriteBoundary, openCodeAnonymous, openCodeWriteAllowed, type LocalAgentStatus, type LocalAgentWritePolicy } from '../core/local-agents.ts';
import { mayUseNativeLogin, nativeLoginModel } from '../core/opencode-login.ts';
import { zenGrantExpiresAt } from '../core/opencode.ts';
import { localModelOptions, openCodeAccess, openCodeIssue, openCodeModelDetail, openCodeWriteHint, useZenGrantExpiry } from './route-models.ts';
import { useMergedLocalStatuses } from './opencode-login-client.ts';
import {
  isLocalAgentRunLive,
  type LocalAgentPreviewSelection,
  type LocalAgentPreviewRequest,
  type LocalAgentRunSnapshot,
  formatRunDuration,
} from '../core/local-agent-runs.ts';
import { localStatusView } from './local-agent-status.ts';
import { createWorktreeStorageView, previewWorkbenchRoute, startWorkbenchRun, WorkbenchOwnerRequired, useLocalAgentRuns } from './local-agent-runs-client.ts';
import { ImageStrip, useImageAttachments } from './image-attachments.tsx';
import { backToChat, openSharedToolsSettings, openWorkbench, selectWorkbenchRun, workbenchNavigation } from './octopus-navigation.ts';
import { leaveAgy, type AgyUnsavedGuard } from './agy/index.ts';
import { DispatchStats } from './RouteEvidence.tsx';
import { LocalAgentSessionInner } from './LocalAgentSessionView.tsx';
import { AgentSessions } from './AgentSessions.tsx';
import { WorktreeStoragePanel } from './WorktreeStoragePanel.tsx';
import {
  historySummary,
  isOpenCodeEditWorktree,
  isRunPendingMerge,
} from './worktree-state.ts';
import { OctopusSelect } from './OctopusSelect.tsx';
import type { Translate } from './settings-copy.ts';
import { executionLabel, phaseLabel, runDotState } from './octopus-labels.ts';
import type { OctopusTab } from './octopus-navigation.ts';
import { workbenchStyles } from './octopus-styles.ts';
import { formatCompactRelativeTime, groupWorkbenchRuns, type WorkbenchSessionGroup, type WorkbenchSessions } from './workbench-grouping.ts';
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

const tabOrder = ['tasks', 'sessions', 'worktrees', 'basics', 'agents', 'routing'] as const;
const launchLabels = {
  tasks: 'octopusLaunchTasks', sessions: 'sessionTab', worktrees: 'wtWorktrees',
  basics: 'octopusLaunchBasics',
  agents: 'octopusLaunchAgents',
  routing: 'octopusLaunchRouting',
} as const;
const filterLabels = { all: 'octopusAll', live: 'octopusLive', changes: 'octopusPending' } as const;
const tabs = { sessions: 'sessionTab', worktrees: 'wtWorktrees', tasks: 'octopusTasks', basics: 'octopusBasics', agents: 'octopusAgents', routing: 'octopusRouting' } as const;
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
  const { agents } = useMergedLocalStatuses(state.agents, localCfg.agents.opencode?.enabled === true);
  return { ...state, agents };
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
  const count = runs.filter(r => isLocalAgentRunLive(r.phase)).length;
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
        {runs.error ?? t('octopusActive', { count: runs.runs.filter((r) => isLocalAgentRunLive(r.phase)).length })}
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
    config: RoutingConfig; selection: LocalAgentPreviewSelection; grantUntil: number | undefined;
  }>();
  const clearFeedback = React.useCallback(() => {
    setPreview(undefined);
    setError('');
  }, []);
  const zh = t('language') === 'zh';
  const ocStatus = agents.find(s => s.id === 'opencode');
  const nextGrantExpiry = useZenGrantExpiry(!agent || agent === 'opencode' ? ocStatus : undefined);
  const hasBinding = (model: string, id: string) =>
    ocStatus && namedOptions(ocStatus, zh, model).some(a => a.value === id);
  const grantUntil = (s: LocalAgentPreviewSelection) => s.agent === 'opencode' && s.accountId && ocStatus
    ? zenGrantExpiresAt(ocStatus, s.accountId, s.model) : undefined;
  // A late preview must still match the saved policy and the exact live grant.
  const result = preview?.config === config ? preview.selection : undefined;
  const selection = result?.agent === 'opencode' && (
    (result.accountId && (!hasBinding(result.model, result.accountId) || preview?.grantUntil !== grantUntil(result))) ||
    (result.nativeLogin && !ocStatus?.models.some(m => m.id === result.model && nativeLoginModel(m)))
  ) ? undefined : result;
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
    agents.filter(s => s.enabled && (!agent || s.id === agent)), t), [agent, agents, t, nextGrantExpiry]);
  const modelValue = model ? JSON.stringify({ channel: 'local', agent, model }) : '';
  const ocModel = agent === 'opencode' ? ocStatus?.models.find(m => m.id === model && openCodeAccess(ocStatus, m)) : undefined;
  const isNativeModel = !!ocModel && nativeLoginModel(ocModel);
  const imageTurn = agent === 'opencode' && attachments.images.length > 0;
  const nativeReadOnly = imageTurn || (isNativeModel && !ocModel?.openCode?.workspaceTool);
  const modelIssue = agent === 'opencode' && (openCodeIssue(ocStatus, t) || (model && !ocModel && t('routeStaleModel')));
  const unavailable = !!pin && (!selected || agent !== pin.agent || !accountsReady);
  const accountLabel = t(agent === 'opencode' ? 'routeLegacyBinding' : 'octopusAccount');
  const chooseAgain = agent === 'opencode'
    ? (zh ? '旧绑定不可用或属于其他执行器。请明确清除或更换选择。' : 'The binding is unavailable or belongs to another executor. Clear or change the selection.')
    : zh ? '原账号不可用或与执行器不匹配。请重新选择账号或明确改回自动。'
    : 'The selected account is unavailable or belongs to another executor. Choose an account or switch back to automatic.';
  const accountName = (executor: string, id: string) => displayAccount(id,
    agents.find(s => s.id === executor)?.accounts, t('octopusAccount'));
  const rule = scenarioRule(config.scenarioRoutes, selectedCategory);
  const policy = effectiveLocalAgentsConfig(config.localAgents);
  const boundary = nativeReadOnly ? 'read-only' : mode || (strict ? 'read-only' : localTurnWriteBoundary(policy.writePolicy, selectedCategory));
  const preferred = rule?.primary ?? rule?.fallback;
  // The Host never appends an unbound copy of a pinned provider/model. Keep
  // stale routes visible without blocking a matching primary or fallback.
  const matching = [rule?.primary, rule?.fallback].flatMap(e =>
    e?.channel === 'local' && (!agent || e.agent === agent) && (!model.trim() || e.model === model.trim()) ? [e] : []);
  const candidates = matching.filter(e => e.agent !== 'opencode' || !e.accountId || !ocStatus || hasBinding(e.model, e.accountId));
  const staleBinding = matching.length > 0 && !candidates.length;
  const paused = rule?.needsLocalTarget && !agent && !model.trim();
  const blocked = staleBinding && !pin;
  const active = agent === 'opencode' ? candidates[0] ?? matching[0] : preferred;
  const ocRule = active?.channel === 'local' && active.agent === 'opencode' &&
    (!model || active.model === model) ? active : undefined;
  const showOpenCode = agent === 'opencode' || (!agent && !!ocRule);
  const hintedModel = ocModel ?? ocStatus?.models.find(m => m.id === ocRule?.model);
  const namedOpenCode = !isNativeModel && (!!pin || !!ocRule?.accountId);
  const modeHint = (choice: LocalAgentWritePolicy) => showOpenCode && !modelIssue
    ? openCodeWriteHint(policy, choice, t, ocStatus, hintedModel, namedOpenCode) : undefined;
  const automaticOpenCode = automaticParticipation('opencode', policy);
  const possibleNativeAuto = agent === 'opencode' && !model && boundary === 'read-only' &&
    policy.agents.opencode?.enabled === true && mayUseNativeLogin(agent, model, rule, automaticOpenCode);
  const savedPins = candidates.flatMap(endpoint => endpoint.accountId
    ? [endpoint.agent + ' · ' + accountName(endpoint.agent, endpoint.accountId)] : []);
  const needsKey = !!ocModel && !openCodeAnonymous(ocModel) && !isNativeModel && !savedPins.length;
  const defaultAccount = staleBinding ? t('routeStaleBinding') : savedPins.length ? (zh ? '遵循场景绑定' : 'Use scenario bindings')
    : needsKey ? t('routeNeedsAccount') : isNativeModel ? t('routeNativeDefault')
    : possibleNativeAuto ? `${t('octopusAuto')} · ${t('routeNativeCost')}`
    : t(agent === 'opencode' ? 'routeKeylessDefault' : 'octopusAuto');
  const readable = (executor: string, value: string) => value.replace(/(?:cx|oc)-[0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/gi,
    id => accountName(executor, id));
  const submit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (paused || blocked || modelIssue || (needsKey && !selected)) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    const value = (key: string) => String(fields.get(key) ?? '').trim();
    const args: LocalAgentPreviewRequest = {};
    for (const key of ['agent', 'accountId', 'model', 'effort', 'category', 'workload'] as const)
      if (value(key)) args[key] = value(key);
    if (pin) {
      if (unavailable || args.agent !== pin.agent || isNativeModel) { setError(chooseAgain); return; }
      args.accountId = pin.id;
    }
    if (isNativeModel && !ocModel?.efforts.length) delete args.effort;
    const depth = value('depth');
    if (depth === 'complex' || depth === 'routine') args.depth = depth;
    // Only an explicit selection overrides the saved policy. A disabled selector
    // has no FormData entry; the controlled value also covers that case.
    const selectedMode = nativeReadOnly || fields.has('strict') ? 'read-only' : (fields.get('writeMode') ?? mode);
    if (isLocalAgentWritePolicy(selectedMode)) args.writeMode = selectedMode;
    const approval = value('approvalPolicy');
    if (args.agent === 'agy' && (approval === 'auto' || approval === 'review' || approval === 'file-only')) args.approvalPolicy = approval;
    if (fields.has('strict')) args.requiresStrictReadOnly = true;
    if (fields.has('resume')) args.requiresResume = true;
    if (ownerChoices.length && !ownerChoices.includes(ownerId)) { setError(t('octopusChooseSession')); return; }
    if (!simulator && !value('prompt') && !attachments.images.length) { setError(t('octopusPrompt')); return; }
    if (attachments.readingImages) return;
    if (attachments.images.length) args.requiresImage = true;
    if (args.requiresImage && agent === 'opencode') {
      if (!isNativeModel || !ocModel?.imageInput || args.requiresResume) {
        setError(zh ? '请选择支持图片的已登录模型，使用全新只读任务并关闭续聊。'
          : 'Choose a signed-in image model and a new read-only task without resume.');
        return;
      }
      args.writeMode = 'read-only';
      delete args.effort;
    }
    setBusy(true);
    setError('');
    setPreview(undefined);
    try {
      if (simulator) {
        const { selection } = await previewWorkbenchRoute({
          ...args,
          ...(ownerId ? { sessionId: ownerId } : {}),
        });
        setPreview({ config, selection, grantUntil: grantUntil(selection) });
      } else {
        // A new signed-in task or direct write uses only the selected task's
        // owner. A source run cannot supply a native thread or workspace.
        const targetCategory = args.category ?? selectedCategory;
        const targetRule = scenarioRule(config.scenarioRoutes, targetCategory);
        const signedIn = !args.accountId &&
          mayUseNativeLogin(args.agent, args.model, targetRule, automaticOpenCode);
        const autoOpenCode = !agent && !preferred && automaticOpenCode;
        const direct = boundary === 'workspace-write' && openCodeWriteAllowed(policy, boundary) && (showOpenCode || autoOpenCode);
        const taskOwner = policy.agents.opencode?.enabled && (direct || signedIn) &&
          sourceRun?.sessionId && sourceRun.runId === source?.sourceRunId &&
          (!source.sessionId || source.sessionId === sourceRun.sessionId) && !isOpenCodeEditWorktree(sourceRun.worktree)
          ? sourceRun.sessionId : undefined;
        const sessionId = ownerId || taskOwner;
        const result = await startWorkbenchRun({
          ...args, ...(sessionId ? { sessionId } : source),
          prompt: value('prompt'),
          ...(value('description') && { description: value('description') }),
          ...(attachments.images.length ? { images: attachments.images } : {}),
          ...(value('cwd') ? { cwd: value('cwd') } : {}),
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
        {simulator || agent === 'opencode' ? <>
          <input type="hidden" name="model" value={model}/>
          <OctopusSelect aria-label={t('localAgentsFactModel')} disabled={busy} value={modelValue}
            searchable searchPlaceholder={t('searchModels')} emptyText={t('noModels')} allGroupsLabel={t('routeAllProviders')}
            minMenuWidth={320} missingLabel={model} aria-invalid={!!modelIssue}
            options={[{ value: '', label: t('octopusAuto') }, ...modelOptions]}
            onChange={value => {
              if (value) {
                const endpoint = JSON.parse(value) as {agent:string; model:string};
                setAgent(endpoint.agent);
                setModel(endpoint.model);
                const chosen = endpoint.agent === 'opencode' ? ocStatus?.models.find(m => m.id === endpoint.model) : undefined;
                if (chosen && nativeLoginModel(chosen)) {
                  if (pin?.agent === 'opencode') setPin(undefined);
                  if (!chosen.openCode?.workspaceTool) setMode('read-only');
                }
              } else setModel('');
              clearFeedback();
            }}/>
        </> : <input name="model" value={model} onChange={e => setModel(e.currentTarget.value)} placeholder={t('octopusAuto')} />}
        {ocModel && <small>{openCodeModelDetail(ocModel, t, namedOpenCode)}</small>}
        {modelIssue && <span role="alert">{modelIssue}</span>}
        {needsKey && !selected && !blocked && <span role="alert">{t(accounts.length ? 'routeNeedsAccount' : 'routeNoAccount')}</span>}
      </label>
      {(accounts.length > 0 || pin || savedPins.length > 0) && <label>
        {accountLabel}
        <OctopusSelect
          aria-label={accountLabel}
          aria-invalid={unavailable || blocked}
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
            { value: '', label: defaultAccount, disabled: needsKey },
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
        <OctopusSelect name="writeMode" aria-label={t('localAgentsFactMode')} disabled={busy || strict || nativeReadOnly}
          searchable={false} value={nativeReadOnly ? 'read-only' : mode}
          onChange={next => { setMode(isLocalAgentWritePolicy(next) ? next : ''); clearFeedback(); }}
          options={[
            { value: '', label: strict ? t('octopusStrict') : policy.writePolicy === 'workspace-write' ? t('octopusDefaultWrite')
              : t('octopusDefaultWrite') + ' · ' + executionLabel(localTurnWriteBoundary(policy.writePolicy, selectedCategory), t) },
            ...(['worktree', 'read-only', 'workspace-write'] as const).map(w => ({
              value:w, label:executionLabel(w,t), detail:modeHint(w),
              disabled: (w === 'workspace-write' && policy.writePolicy !== w) || (isNativeModel && w !== 'read-only' && (nativeReadOnly || w !== policy.writePolicy)),
            })),
          ]}/>
        {policy.writePolicy === 'workspace-write' && <small>{zh
          ? '直接写入仅适用于标准会话。总控会话请用隔离工作树。'
          : 'Direct writes are for standard sessions only. Use a worktree with a coordinator.'}</small>}
        {showOpenCode && !modelIssue && (boundary !== 'workspace-write' || mode) && <small>
          OpenCode · {modeHint(boundary)}
        </small>}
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
        {!simulator && (
          <div>
            {!ownerChoices.length && <p>{formOwner ? `${t('octopusOwner')}: ${owner?.displayTitle || owner?.title || formOwner}`
              : sourceRun ? t('octopusDirectOwner') : t('octopusAutoOwner')}</p>}
            <label>{t('octopusCwd')}
              <input name="cwd" placeholder={baseDir || t(formOwner ? 'octopusSessionDirectory' : 'octopusDirectDirectory')} />
            </label>
            <label>{t('sessionNewTitle')}<input name="description" maxLength={200}/></label>
            <label>{t('octopusGoal')}
            <textarea name="prompt" rows={3} placeholder={t('octopusPrompt')} onPaste={attachments.onPaste} onDragOver={event => { if (!busy) event.preventDefault(); }} onDrop={attachments.onDrop} /></label>
            {attachments.images.length > 0 && <ImageStrip images={attachments.images} t={t} onRemove={attachments.remove} />}
            {agent === 'opencode' && attachments.images.length > 0 && <p>{zh
              ? '将原图发送给所选模型，可能产生费用。仅本轮分析图片，不共享项目或工具，不续聊。'
              : 'Sends original images to the selected model. Charges may apply. One turn only, without project access, tools or resume.'}</p>}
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
              <input key={`resume:${resetEpoch}:${isNativeModel ? 'no' : 'yes'}`} type="checkbox" name="resume"
                disabled={busy || (isNativeModel && !ocStatus?.declared?.loadSession)} />
              {t('octopusResume')}
            </label>
          </>
        ) : (
          <details>
            <summary>{t('octopusAdvanced')}</summary>
            {pins}
            <label>
              {t('octopusEffort')}
              {imageTurn || (isNativeModel && !ocModel?.efforts.length)
                ? <input key={`effort-native:${resetEpoch}`} disabled value="" placeholder={t('routeDefaultEffort')} />
                : <input key={`effort-default:${resetEpoch}`} name="effort" placeholder={t('octopusAuto')} />}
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
                  ...['auto', 'review', 'file-only'].map((p) => ({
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
        {blocked && <span role="alert">{zh
          ? '此场景的 OpenCode 旧绑定不可用。请在「场景路由」解除或修复旧绑定，或为本次任务另选模型或绑定。'
          : 'The saved OpenCode binding is unavailable. Clear or repair it in Scenario routing, or choose a different model or binding for this task.'}</span>}
        <button className="oct-primary" disabled={busy || unavailable || paused || blocked || !!modelIssue || (needsKey && !selected) || !categories.entries.length}>
          {busy ? '…' : t(simulator ? 'octopusSimulate' : 'octopusStart')}
        </button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      {result?.nativeLogin && !selection && <p role="status">{t('routeStaleModel')}</p>}
      {selection && (
        <section aria-live="polite">
          <strong>
            {[selection.agentLabel, selection.accountId && accountName(selection.agent, selection.accountId), selection.model, selection.effort]
              .filter(Boolean)
              .join(' · ')}
          </strong>
          {selection.nativeLogin && <p>{t('routeNativeLogin')} · {t('routeNativeCost')}</p>}
          <p>{readable(selection.agent, executionLabel(selection.explanation.summary, t))}</p>
          <p>
            {executionLabel(selection.writeBoundary, t)} · {executionLabel(selection.approvalPolicy, t)}
          </p>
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

function WorkbenchIcon({ name }: { name: 'search' | 'branch' | 'trash' | 'chevron' | 'session' | 'sidebar' }) {
  const paths = {
    search: <><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3.2 3.2"/></>,
    branch: <><circle cx="4" cy="3" r="1.5"/><circle cx="12" cy="4" r="1.5"/><circle cx="4" cy="13" r="1.5"/><path d="M4 4.5v7M12 5.5c0 4-8 2-8 6"/></>,
    trash: <><path d="M3 4.5h10M6 4.5V3h4v1.5M5 6.5v6h6v-6M7 7.5v3.5M9 7.5v3.5"/></>,
    chevron: <path d="m6 4 4 4-4 4"/>,
    session: <path d="M3 3.5h10v7H8l-3 2v-2H3z"/>,
    sidebar: <><rect x="2" y="2.75" width="12" height="10.5" rx="1.8"/><path d="M6 2.75v10.5"/></>,
  };
  return <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[name]}</svg>;
}

function WorkbenchModal({ title, close, children }: { title: string; close: () => void; children: React.ReactNode }) {
  const ref = React.useRef<HTMLDivElement>(null);
  const closeRef = React.useRef(close);
  React.useLayoutEffect(() => { closeRef.current = close; }, [close]);
  React.useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const modal = ref.current;
    modal?.querySelector<HTMLElement>('button, input, textarea')?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (event.defaultPrevented) return;
        event.preventDefault();
        closeRef.current();
      }
      if (event.key !== 'Tab' || !modal) return;
      const focusable = Array.from(modal.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex="0"]'));
      if (!focusable.length) { event.preventDefault(); modal.focus(); return; }
      const first = focusable[0]!, last = focusable[focusable.length - 1]!;
      if (!modal.contains(document.activeElement)) { event.preventDefault(); first.focus(); }
      else if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', keydown);
    return () => { document.removeEventListener('keydown', keydown); previous?.focus(); };
  }, []);
  return <div className="oct-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) close(); }}>
    <div ref={ref} className="oct-modal" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
      {children}
    </div>
  </div>;
}

type DeleteTarget = { kind: 'run'; run: LocalAgentRunSnapshot } | { kind: 'group'; group: WorkbenchSessionGroup };

export function OctopusWorkbench({ t, config, renderEditor, sessionsById, draftDirtySections, agyGuardRef }: Omit<Props, 'editor'> & {
  renderEditor: (view: OctopusTab, simulator: React.ReactNode) => React.ReactNode;
  sessionsById?: WorkbenchSessions | undefined;
}) {
  const [storageView] = React.useState(createWorktreeStorageView);
  const { activeTab, selectedRunId, sessionId } = React.useSyncExternalStore(workbenchNavigation.subscribe, workbenchNavigation.snapshot, workbenchNavigation.snapshot);
  const list = useLocalAgentRuns();
  const unread = useLocalAgentUnread();
  const adapters = useAdapters(config);
  const [filter, setFilter] = React.useState<'all' | 'live' | 'changes'>('all');
  const [query, setQuery] = React.useState('');
  const [startSource, setStartSource] = React.useState<StartSource>();
  const newTaskOpen = !!startSource;
  const [target, setTarget] = React.useState<DeleteTarget | null>(null);
  const [discardBranch, setDiscardBranch] = React.useState('');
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
  const requestDelete = (next: DeleteTarget) => { setDiscardBranch(''); setDeleteError(''); setTarget(next); };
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
  const currentRuns = React.useMemo(() => list.runs.filter(run => !run.sessionArchived), [list.runs]);
  const counts = React.useMemo(() => ({
    all: currentRuns.length,
    live: currentRuns.filter(r => isLocalAgentRunLive(r.phase)).length,
    changes: currentRuns.filter(r => isRunPendingMerge(r)).length,
  }), [currentRuns]);
  const filteredRuns = React.useMemo(
    () => currentRuns.filter(r => filter === 'all' || (filter === 'live' ? isLocalAgentRunLive(r.phase) : isRunPendingMerge(r))),
    [currentRuns, filter],
  );
  const allGroups = React.useMemo(
    () => groupWorkbenchRuns(currentRuns, sessionsById, { locale, unreadIds: unread.unreadIds }),
    [currentRuns, sessionsById, locale, unread.unreadIds],
  );
  const groups = React.useMemo(
    () => groupWorkbenchRuns(filteredRuns, sessionsById, { locale, unreadIds: unread.unreadIds, query }),
    [filteredRuns, sessionsById, locale, unread.unreadIds, query],
  );
  const recentGroups = React.useMemo(
    () => new Set([...allGroups].sort((a, b) => b.latestActivityAt - a.latestActivityAt).slice(0, 3).map(group => group.key)),
    [allGroups],
  );
  const currentSessions = Object.entries(sessionsById ?? {}).filter(([, session]) => (session.retainedBy?.mainView ?? 0) > 0);
  const currentSession = currentSessions.length === 1 ? currentSessions[0]![0] : undefined;
  const selected = selectedRunId ?? (currentSession && currentRuns.find(run => run.sessionId === currentSession)?.runId) ?? currentRuns[0]?.runId;
  React.useEffect(() => {
    setFullDiffOpen(false);
    setFullDiffFocusFile(null);
  }, [selected]);
  const selectedGroup = allGroups.find(group => group.runs.some(run => run.runId === selected));
  const targetRun = target?.kind === 'run' ? list.runs.find(run => run.runId === target.run.runId) ?? target.run : undefined;
  const confirmDelete = async () => {
    if (!target || deleting) return;
    setDeleting(true); setDeleteError('');
    const ids = target.kind === 'run' ? [target.run.runId] : target.group.settledDeletableIds;
    const deleted = new Set<string>();
    const failures: string[] = [];
    for (const id of ids) {
      const result = await list.deleteRun(id, target.kind === 'run' ? { discardWorktree: Boolean(discardBranch && targetRun?.worktree?.status === 'active' && targetRun.worktree.branch === discardBranch) } : { onlySettled: true });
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
        <div className="oct-filters">{(['all', 'live', 'changes'] as const).map(key => <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>{t(filterLabels[key])} <span>{(list.loading || list.error) && !currentRuns.length ? '—' : counts[key]}</span></button>)}</div>
        {list.error && <p role="alert">{list.error}</p>}{adapters.error && <p role="alert">{adapters.error}</p>}
        <DispatchStats runs={currentRuns} loading={list.loading} error={list.error} t={t} />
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
              const reviewOnly = isOpenCodeEditWorktree(run.worktree);
              const agentMergeSummary = historySummary(run.worktree, t);
              const branchBadgeTitle = reviewOnly ? t('wtReviewOnlyLabel') : agentMergeSummary?.badge;
              const showBranchIcon = isLocalAgentRunLive(run.phase)
                ? run.worktree?.status === 'active'
                : isRunPendingMerge(run) || (reviewOnly && run.worktree?.status === 'active');
              const tooltip = [
                run.sessionTitle || run.description,
                [run.agentLabel, run.model, run.effort].filter(Boolean).join(' · '),
                reviewOnly ? t('wtReviewOnlyLabel') : executionLabel(run.evidence?.writeBoundary ?? (run.worktree ? 'worktree' : run.readOnly ? 'read-only' : 'workspace-write'), t),
                formatRunDuration(run.durationMs ?? ((run.finishedAt ?? now) - run.startedAt)),
                run.worktree?.branch,
                agentMergeSummary ? [agentMergeSummary.badge, agentMergeSummary.detail].filter(Boolean).join(' · ') : '',
              ].filter(Boolean).join('\n');
              return <div key={run.runId} className="oct-run" data-selected={run.runId === selected}>
                <button type="button" className="oct-run-main" aria-pressed={run.runId === selected} title={tooltip} onClick={() => openWorkbench('tasks', run.runId)}>
                  <span className="oct-run-dot" data-state={runDotState(run.phase, run.receipt)} data-unread={unread.unreadIds.has(run.runId)} title={phaseLabel(run.phase, t, run.receipt)} aria-label={phaseLabel(run.phase, t, run.receipt)}/><span className="oct-run-title">{run.sessionTitle || run.description}</span>
                  <span className="oct-run-rest">{showBranchIcon && <span className="oct-branch-icon" data-agent-merge={agentMergeSummary?.status} data-review-only={reviewOnly ? 'true' : undefined} title={branchBadgeTitle} aria-label={branchBadgeTitle}><WorkbenchIcon name="branch"/></span>}<time>{formatCompactRelativeTime(run.finishedAt ?? run.updatedAt ?? run.startedAt, now, t('language'))}</time></span>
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
        <p className="oct-empty">{t(list.error ? 'dispatchError' : list.loading ? 'hostToolsLoading' : 'octopusEmpty')}</p>
      )}
    </div> : null}
    {activeTab === 'sessions' && <div className="oct-page"><div className="oct-page-inner">
      <AgentSessions t={t} runs={list.runs} refresh={list.refresh}/>
    </div></div>}
    {activeTab === 'worktrees' && <div className="oct-page"><div className="oct-page-inner"><WorktreeStoragePanel runs={list.runs} disconnected={!!list.error} refreshRuns={list.refresh} view={storageView} t={t} sessionsById={sessionsById}/></div></div>}
    <div className="oct-page" hidden={activeTab === 'tasks' || activeTab === 'sessions' || activeTab === 'worktrees'}>
      <div className="oct-page-inner">
        {renderEditor(activeTab, <TaskForm simulator sessionsById={sessionsById} dirtySectionLabels={draftDirtySections}
          config={config} agents={adapters.agents ?? []} accountsReady={!adapters.error && !adapters.busy && adapters.fresh !== false} t={t} />)}
      </div>
    </div>
    {newTaskOpen && <WorkbenchModal title={t('octopusNew')} close={closeNew}><div className="oct-modal-head"><h2>{t('octopusNew')}</h2><button type="button" className="oct-icon-button" aria-label={t('octopusClose')} onClick={closeNew}>×</button></div><TaskForm source={startSource!} sourceRun={list.runs.find(run => run.runId === startSource?.sourceRunId)} sessionsById={sessionsById} config={config} agents={adapters.agents ?? []} accountsReady={!adapters.error && !adapters.busy && adapters.fresh !== false} t={t} onStarted={closeNew}/></WorkbenchModal>}
    {target && <WorkbenchModal title={t(target.kind === 'run' ? 'octopusDeleteConfirm' : 'octopusClearConfirm')} close={closeDelete}>
      <div className="oct-modal-head"><h2>{t(target.kind === 'run' ? 'octopusDeleteConfirm' : 'octopusClearConfirm')}</h2><button type="button" className="oct-icon-button" aria-label={t('octopusClose')} disabled={deleting} onClick={closeDelete}>×</button></div>
      {target.kind === 'run' && targetRun ? <><p>{t('octopusDeleteDescription')}</p><p className="oct-delete-title"><strong>{targetRun.sessionTitle || targetRun.description}</strong><br/><span>{[targetRun.agentLabel, targetRun.model, targetRun.effort].filter(Boolean).join(' · ')}</span></p>{isLocalAgentRunLive(targetRun.phase) && <p className="oct-delete-warning">{t('octopusDeleteLive')}</p>}{targetRun.worktree?.status === 'active' && <><code className="oct-branch-pill"><WorkbenchIcon name="branch"/>{targetRun.worktree.branch}</code><label className="oct-discard-option"><input type="checkbox" checked={discardBranch === targetRun.worktree.branch} disabled={deleting} onChange={event => setDiscardBranch(event.currentTarget.checked ? targetRun.worktree!.branch : '')}/>{t('octopusDiscardWithDelete')}</label></>}</> : target.kind === 'group' && <p>{t('octopusClearDescription', { title: target.group.title, count: target.group.settledDeletableIds.length })}</p>}
      {deleteError && <p role="alert">{deleteError}</p>}<div className="oct-modal-actions"><button type="button" disabled={deleting} onClick={closeDelete}>{t('localAgentsWorktreeCancel')}</button><button type="button" className="oct-danger" disabled={deleting} onClick={event => { event.currentTarget.closest<HTMLElement>('[role="dialog"]')?.focus(); void confirmDelete(); }}>{deleting ? t('octopusDeleting') : t('octopusDeleteAction')}</button></div>
    </WorkbenchModal>}
  </main>;
}
