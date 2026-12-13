import { ScenarioRoutes } from './ScenarioRoutes.tsx';
import { effectiveLocalAgentsConfig, localDiscoveryKey } from '../core/local-agents.ts';
import { localStatusView } from './local-agent-status.ts';
import { useMergedLocalStatuses } from './opencode-login-client.ts';
import { invalidOpenCodeChange, useZenGrantExpiry } from './route-models.ts';
import { DEFAULT_EFFORT_PROFILE, EFFORT_PRESETS } from '../core/scenario-routing.ts';
import { AgyAcpSettingsSection, leaveAgy, type AgyUnsavedGuard } from './agy/index.ts';
import type { AgentToolTabId } from './local-agent-tabs.ts';
import { OctopusWorkbench, ActiveRunsBadge, OctopusIcon, WorkbenchLauncher } from './OctopusWorkbench.tsx';
import type { WorkbenchSessions } from './workbench-grouping.ts';
import { bindOctopusLayout, openWorkbench, type OctopusLayout, type OctopusTab } from './octopus-navigation.ts';
import { apply as registerAgyConsole } from './agy/index.ts';
import * as React from 'react';
import type { Context } from '@deepseek-ai/cordis';
import { DELEGATION_MODES, type DelegationMode } from '../core/routing-policy.ts';
import { createCatalogReader } from './catalog-reader.ts';
import { indexCatalog } from './catalog-index.ts';
import { CustomCategoryEditor } from './CustomCategoryEditor.tsx';
import { GrantDiagnostics, type GrantNoticeStatus, type RecheckOutcome } from './GrantDiagnostics.tsx';
import type { InventoryReader } from './grant-diagnostics.ts';
import {
  MODEL_AUTHORIZATION_ENTRY, activeModelGrants, inspectModelGrants,
  type ModelAuthorizationReader, type Route,
} from './model-grants.ts';
import { OctopusSelect } from './OctopusSelect.tsx';
import { Icon } from './ModelPicker.tsx';
import {
  RoutingEditor, routingRequiredGrantRoutes, routingFormConfig, routingFormFingerprint, type RoutingDirtySection, type RoutingField, type RoutingForm, type RoutingFormValue, type RoutingIssueReason
} from './routing-editor.ts';
import { NS, en, zh, type Translate } from './settings-copy.ts';
import { type ProfileCatalog } from './activation-request.ts';
import { LocalAgentsPanel } from './LocalAgentsPanel.tsx';
import { LocalAgentActivitySection, LocalAgentActivityBadge } from './LocalAgentActivitySection.tsx';
import { LocalAgentSessionTabTitle, LocalAgentSessionView } from './LocalAgentSessionView.tsx';
import { LocalAgentWorktreeDock } from './LocalAgentWorktreeDock.tsx';
import { LocalAgentDelegateToolView, LocalAgentStatusToolView, LocalAgentWorktreeToolView } from './LocalAgentToolViews.tsx';
import {
  LOCAL_AGENT_RUN_ADDRESS_PREFIX,
  LOCAL_AGENT_RUN_TAB_ID,
  LOCAL_AGENT_RUN_TAB_KIND,
  localAgentRunAddress,
  observeLocalAgentRunsList,
  parseLocalAgentRunAddress,
  registerLocalAgentSidebarOpener,
} from './local-agent-runs-client.ts';
import { isLocalAgentRunLive } from '../core/local-agent-runs.ts';
import { editorStyles } from './settings-styles.tsx';

const DELEGATION_COPY = {
  passive: { label: 'delegationPassive', note: 'delegationPassiveNote' },
  'specialist-first': { label: 'delegationSpecialistFirst', note: 'delegationSpecialistNote' },
  orchestrator: { label: 'delegationOrchestrator', note: 'delegationOrchestratorNote' },
} as const;

interface ClientServices {
  layout?: OctopusLayout;
  locale: { register(ns: string, dictionaries: { en: typeof en; zh: typeof zh }): () => void; bind(ns: string): Translate };
  configForms: {
    get(entry: typeof MODEL_AUTHORIZATION_ENTRY): ModelAuthorizationReader;
    get(entry: 'octopus'): RoutingForm;
    whileServed(namespaces: string[], register: () => () => void): () => void;
  };
  slots: {
    inject(key: string, register: () => () => void): () => void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    register(options: Record<string, unknown>, component: (props: any) => React.ReactNode): () => void;
  };
  get(key: 'layout'): OctopusLayout | undefined;
  get(key: 'pluginNavigation'): { openBundle(name: string): void; openList?(): void } | undefined;
  remote: {
    pluginManager?: InventoryReader;
    settings?: { describe(): Promise<{ ok: true; value: { writable: boolean; namespaces: { ns: string; revision: number; value: unknown }[] } } | { ok: false }> };
    models: { catalog(): Promise<{ ok: true; value: ProfileCatalog } | { ok: false; error: { message: string } }> };
    $on(event: string, listener: () => void): () => void;
  };
  on(event: string, listener: () => void): () => void;
}

function fieldLabel(t: Translate, field: RoutingField): string {
  switch (field) {
    case 'id': return t('fieldId');
    case 'name': return t('fieldName');
    case 'purpose': return t('fieldPurpose');
    case 'avoid': return t('fieldAvoid');
    case 'provider': return t('provider');
    case 'model': return t('model');
    case 'effort': return t('effort');
    case 'reviewer': return t('fieldReviewer');
    case 'historyLimit': return t('historyLimit');
    case 'localAgents': return t('fieldLocalAgents');
  }
}

function reasonLabel(t: Translate, reason: RoutingIssueReason): string {
  switch (reason) {
    case 'customId': return t('customIdError');
    case 'customDuplicate': return t('customDuplicate');
    case 'customLimit': return t('customLimit');
    case 'text': return t('textError');
    case 'required': return t('required');
    case 'history': return t('history');
    case 'worktreeDays': return t('wtDaysError');
    case 'catalog': return t('catalog');
    case 'catalogRequired': return t('catalogRequired');
    case 'structure': return t('structure');
  }
}

function DelegationSettings({t,id,mode,onMode}: {
  t: Translate; id: string; mode: DelegationMode; onMode(mode: DelegationMode): void;
}) {
  return <section className="dtr-section" aria-labelledby={`${id}-title`}>
    <h3 id={`${id}-title`}>{t('behaviorTitle')}</h3>
    <span id={`${id}-mode`} className="dtr-sr-only">{t('delegationMode')}</span>
    <div role="radiogroup" aria-labelledby={`${id}-mode`} className="dtr-mode-grid" onKeyDown={event => {
      if (event.nativeEvent.isComposing) return;
      const index = DELEGATION_MODES.indexOf(mode);
      const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
      const step = event.key === 'ArrowDown' || event.key === (rtl ? 'ArrowLeft' : 'ArrowRight') ? 1
        : event.key === 'ArrowUp' || event.key === (rtl ? 'ArrowRight' : 'ArrowLeft') ? -1 : 0;
      const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? DELEGATION_MODES.length - 1
        : step !== 0 ? (index + step + DELEGATION_MODES.length) % DELEGATION_MODES.length : -1;
      const next = DELEGATION_MODES[nextIndex];
      if (next === undefined) return;
      event.preventDefault();
      onMode(next);
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[nextIndex]?.focus();
    }}>
      {DELEGATION_MODES.map(option => {
        const active = mode === option;
        const label = `${id}-${option}`;
        return <button key={option} type="button" role="radio" aria-checked={active} aria-labelledby={label} aria-describedby={`${label}-note`} tabIndex={active ? 0 : -1} className="dtr-mode" onClick={() => { if (!active) onMode(option); }}>
          <span className="dtr-mode-icon"><Icon name={option} /></span>
          {active && <span className="dtr-mode-check"><Icon name="check" /></span>}
          <span className="dtr-mode-title" id={label}>{t(DELEGATION_COPY[option].label)}</span>
          <span className="dtr-mode-copy" id={`${label}-note`}>{t(DELEGATION_COPY[option].note)}</span>
        </button>;
      })}
    </div>
  </section>;
}

export const inject = ['slots', 'locale', 'configForms', 'remote', 'remote.models'];
export function apply(ctx: Context): void {
  registerAgyConsole(ctx as Parameters<typeof registerAgyConsole>[0]);
  const client = ctx as unknown as ClientServices;
  ctx.effect(() => client.locale.register(NS, { en, zh }), 'octopus: editor dictionaries');
  const form = client.configForms.get('octopus');
  const grants = client.configForms.get(MODEL_AUTHORIZATION_ENTRY);
  let reader: InventoryReader | undefined;
  const inventory = () => reader;
  const readerListeners = new Set<() => void>();
  const subscribeInventory = (listener: () => void) => {
    readerListeners.add(listener);
    return () => { readerListeners.delete(listener); };
  };
  const setReader = (value: InventoryReader | undefined) => {
    reader = value;
    for (const listener of readerListeners) listener();
  };
  const optional = ctx as unknown as { inject(keys: string[], callback: (child: Context) => void): void };
  type SessionSnapshot = { ids: string[]; byId: WorkbenchSessions };
  type SessionList = { getSnapshot(): SessionSnapshot; subscribe(listener: () => void): () => void };
  let sessionList: SessionList | undefined;
  const sessionListeners = new Set<() => void>();
  const notifySessions = () => { for (const listener of sessionListeners) listener(); };
  const subscribeSessions = (listener: () => void) => { sessionListeners.add(listener); return () => { sessionListeners.delete(listener); }; };
  optional.inject(['sessions'], child => {
    const list = (child as unknown as { sessions?: { list?: SessionList } }).sessions?.list;
    if (!list || typeof list.getSnapshot !== 'function' || typeof list.subscribe !== 'function') return;
    sessionList = list;
    const unsubscribe = list.subscribe(notifySessions);
    notifySessions();
    child.effect(() => () => { unsubscribe(); if (sessionList === list) sessionList = undefined; notifySessions(); }, 'octopus: sessions');
  });
  optional.inject(['remote.pluginManager'], child => {
    setReader((child as unknown as ClientServices).remote.pluginManager);
    child.effect(() => () => setReader(undefined), 'octopus: release diagnostics reader');
  });
  let describe: (() => ReturnType<NonNullable<ClientServices['remote']['settings']>['describe']>) | undefined;
  optional.inject(['remote.settings'], child => {
    const settings = (child as unknown as ClientServices).remote.settings!;
    describe = () => settings.describe();
    child.effect(() => () => { describe = undefined; }, 'octopus: release settings probe');
  });
  const recheck = async (required: readonly Route[]): Promise<RecheckOutcome> => {
    const reply = await describe?.();
    if (!reply?.ok) return 'unknown';
    const row = reply.value.namespaces.find(item => item.ns === MODEL_AUTHORIZATION_ENTRY);
    const v = row?.value as Partial<NonNullable<ReturnType<typeof grants.getSnapshot>['value']>> | undefined;
    const next = inspectModelGrants(required, {
      status: row ? 'ready' : 'unavailable',
      writable: reply.value.writable,
      revision: row?.revision,
      value: v && typeof v.enabled === 'boolean' && Array.isArray(v.allowedModels)
        ? { enabled: v.enabled, allowedModels: v.allowedModels }
        : undefined,
    });
    if (next.kind === 'none' || next.kind === 'authorized') return 'available';
    return next.kind === 'unserved' || next.kind === 'invalid' ? 'unchanged' : 'served';
  };
  const readGrants = () => grants.getSnapshot();
  const subscribeGrants = (listener: () => void) => grants.subscribe(listener);
  const readForm = () => form.getSnapshot();
  const subscribeForm = (listener: () => void) => form.subscribe(listener);

  const directory = createCatalogReader(() => client.remote.models.catalog(), async () => {
    const reply = await describe?.();
    const row = reply?.ok ? reply.value.namespaces.find(row => row.ns === 'octopus') : undefined;
    const shown = form.getSnapshot();
    if (!row || !shown.value || shown.status !== 'ready' || row.revision !== shown.revision) return;
    if (routingFormFingerprint(row.value as RoutingFormValue) !== routingFormFingerprint(shown.value)) return;
    return row.revision;
  }, (refresh, verifyRevision) => [
    form.subscribe(verifyRevision),
    ...['plugin-manager/changed','llm/adapters-updated','llm/models-updated','settings/document-updated','credentials/record-updated','credentials/reference-updated']
      .map(event => client.remote.$on(event, refresh)),
  ]);

  // A plugin instance owns one in-memory draft. A reconnect must be verified
  // even if all editors were collapsed when the connection reset.
  const shared = new RoutingEditor(form, { suspendWhenUnmounted: true });
  let rememberedToolTab: AgentToolTabId | undefined;
  ctx.effect(() => client.on('connection/reset', directory.reconnect), 'octopus: verify settings on reconnect');
  ctx.effect(() => () => shared.dispose(), 'octopus: dispose routing editor');

  const dirtySectionLabel = (section: RoutingDirtySection): string =>
    section === 'basics' ? t('octopusBasics') : section === 'agents' ? t('octopusAgents') : t('octopusRouting');

  function Editor({ t, view, simulator, close, agyGuardRef }: {
    t: Translate;
    view?: OctopusTab;
    simulator?: React.ReactNode;
    close?: (() => void) | undefined;
    agyGuardRef?: React.MutableRefObject<AgyUnsavedGuard | null> | undefined;
  }): React.ReactNode {
    const [editor, setEditor] = React.useState<RoutingEditor>();
    React.useLayoutEffect(() => {
      const release = shared.retain();
      setEditor(shared);
      return release;
    }, []);
    return editor ? <EditorForm t={t} editor={editor} view={view} simulator={simulator} close={close} agyGuardRef={agyGuardRef} /> : null;
  }

  function EditorForm({ t, editor, view, simulator, close, agyGuardRef }: {
    t: Translate;
    editor: RoutingEditor;
    view: OctopusTab | undefined;
    simulator?: React.ReactNode;
    close?: (() => void) | undefined;
    agyGuardRef?: React.MutableRefObject<AgyUnsavedGuard | null> | undefined;
  }): React.ReactNode {
    const host = React.useSyncExternalStore(subscribeForm, readForm);
    const grantSnapshot = React.useSyncExternalStore(subscribeGrants, readGrants);
    React.useSyncExternalStore(subscribeInventory, inventory);
    const state = React.useSyncExternalStore(editor.subscribe, editor.getSnapshot);
    const directorySnapshot = React.useSyncExternalStore(directory.subscribe, directory.getSnapshot);
    const {catalog, busy:catalogBusy, error:catalogError, revisionPending, confirmedRevision} = directorySnapshot;
    const sourcesCurrent = React.useCallback(() =>
      readGrants() === grantSnapshot && directory.getSnapshot() === directorySnapshot, [grantSnapshot, directorySnapshot]);
    const awaitingRevision = revisionPending || (confirmedRevision !== undefined && (host.revision === undefined || host.revision < confirmedRevision));
    const instance = React.useId();
    const locale: 'en' | 'zh' = t('language') === 'zh' ? 'zh' : 'en';
    const localAgyGuardRef = React.useRef<AgyUnsavedGuard | null>(null);
    const effectiveAgyGuardRef = agyGuardRef ?? localAgyGuardRef;
    const [inlineSharedFocusToken, setInlineSharedFocusToken] = React.useState(0);
    const focusInlineSharedTools = React.useCallback(() => {
      setInlineSharedFocusToken(value => value + 1);
    }, []);
    const draft = state.draft;

    const requiredRoutes = React.useMemo(() => {
      if (!draft) return [];
      try {
        return routingRequiredGrantRoutes(draft);
      } catch {
        return [];
      }
    }, [draft]);
    const savedRouting = React.useMemo(() => {
      try { return host.value && routingFormConfig(host.value); }
      catch { return undefined; } // Invalid settings are reported by the editor.
    }, [host.value]);
    const savedAgents = savedRouting?.localAgents;
    const status = localStatusView(localDiscoveryKey(effectiveLocalAgentsConfig(savedAgents)));
    const discovery = React.useSyncExternalStore(status.subscribe, status.snapshot, status.snapshot);
    const { agents: mergedAgents } = useMergedLocalStatuses(discovery.agents, savedAgents?.agents.opencode?.enabled === true);
    const openCode = draft?.localAgents?.agents.opencode;
    const ocStatus = openCode?.enabled ? mergedAgents?.find(s => s.id === 'opencode') : undefined;
    // Invalidate ScenarioRoutes and its parent Save button together.
    useZenGrantExpiry(ocStatus);
    const hasInvalidBinding = () => invalidOpenCodeChange(savedRouting?.scenarioRoutes, draft?.scenarioRoutes,
      !discovery.error && !discovery.busy && discovery.fresh !== false &&
        openCode?.command === savedAgents?.agents.opencode?.command ? ocStatus : undefined);
    const invalidBinding = hasInvalidBinding();
    const grantStatus = React.useMemo(
      () => inspectModelGrants(requiredRoutes, grantSnapshot),
      [requiredRoutes, grantSnapshot],
    );
    const grantNotice: GrantNoticeStatus | undefined = grantStatus.kind === 'none' || grantStatus.kind === 'authorized' ? undefined : grantStatus;
    const recheckGrants = React.useCallback(() => recheck(requiredRoutes), [requiredRoutes]);
    const navigation = grantNotice ? client.get('pluginNavigation') : undefined;
    const runWithAgyGuard = React.useCallback((proceed: () => void) => {
      leaveAgy(effectiveAgyGuardRef.current, proceed);
    }, [effectiveAgyGuardRef]);
    const openBundle = React.useMemo(
      () => typeof navigation?.openBundle === 'function'
        ? (name: string) => runWithAgyGuard(() => { close?.(); navigation.openBundle(name); })
        : undefined,
      [navigation, close, runWithAgyGuard],
    );
    const openPlugins = React.useMemo(
      () => typeof navigation?.openList === 'function'
        ? () => runWithAgyGuard(() => { close?.(); navigation.openList!(); })
        : undefined,
      [navigation, close, runWithAgyGuard],
    );
    const hostDisabled = awaitingRevision || state.saving || host.status !== 'ready' || !host.writable;
    const disabled = hostDisabled || state.stale;
    const catalogReady = !!catalog && !catalogBusy && !catalogError;
    if (!draft) return <p role="status">{state.error?.detail || t(host.status === 'loading' ? 'loading' : 'unavailable')}</p>;
    if (view === 'tasks' || view === 'worktrees') return null;
    const profile: NonNullable<typeof draft.effortProfile> = draft.effortProfile ?? DEFAULT_EFFORT_PROFILE;
    const effortControl = (
      <section className="dtr-section" aria-label={t('effortProfile')}>
        <label className="dtr-field">{t('effortProfile')}
          <OctopusSelect value={profile.preset} disabled={disabled} options={[
            {value:'balanced',label:t('effortBalanced')},{value:'fast',label:t('effortFast')},{value:'custom',label:t('effortCustom')}]}
            onChange={preset => editor.edit({ ...draft, effortProfile: { ...profile, preset: preset as typeof profile.preset } })}/>
        </label>
        {profile.preset === 'custom' && <div className="dtr-inline">{(['light','standard','heavy'] as const).map(tier=>
          <label key={tier}>{t(tier === 'light' ? 'effortLight' : tier === 'heavy' ? 'effortHeavy' : 'effortStandard')}
            <input disabled={disabled} value={profile[tier] ?? EFFORT_PRESETS[DEFAULT_EFFORT_PROFILE.preset][tier]} onChange={e=>editor.edit({...draft,effortProfile:{...profile,[tier]:e.target.value}})}/>
          </label>)}</div>}
      </section>
    );
    const agents = (panel: 'agents' | 'basics') => <LocalAgentsPanel view={panel} t={t} locale={locale} draft={draft}
      savedAgents={savedAgents} savedRoutes={savedRouting?.scenarioRoutes} disabled={disabled} instance={instance}
      effortSlot={panel === 'basics' ? effortControl : undefined}
      onNavigateSharedTools={!view ? focusInlineSharedTools : undefined}
      externalSharedFocusToken={!view ? inlineSharedFocusToken : 0}
      listenGlobalSharedFocus={Boolean(view)}
      agyGuardRef={effectiveAgyGuardRef}
      initialToolTab={panel === 'agents' ? rememberedToolTab : undefined}
      onToolTabChange={panel === 'agents' ? (next => { rememberedToolTab = next; }) : undefined}
      renderAgyConsole={panel === 'agents' ? ({ onOpenDelegationSharedTools, pendingTarget, onTargetHandled, onDirtyChange }) => (
        <AgyAcpSettingsSection
          embedded
          locale={locale}
          onOpenDelegationSharedTools={onOpenDelegationSharedTools}
          guardRef={effectiveAgyGuardRef}
          pendingTarget={pendingTarget}
          onTargetHandled={onTargetHandled}
          onDirtyChange={onDirtyChange}
        />
      ) : undefined}
      onOpenRouting={() => {
        if (view) return openWorkbench('routing');
        const target = document.getElementById(instance + '-scenario-routing');
        target?.focus({ preventScroll: true });
        target?.scrollIntoView({ block: 'start' });
      }}
      onChange={localAgents => editor.edit({...draft,localAgents})}/>;
    const dirtyLabels = state.dirtySections.map(dirtySectionLabel);
    const dirtySeparator = locale === 'zh' ? '、' : ', ';
    const settings = <div className="dtr-editor">{editorStyles}
      {(!view || view === 'basics') && <fieldset disabled={disabled} className="dtr-section">
        <h2>{t('workStyle')}</h2>
        <DelegationSettings t={t} id={instance} mode={draft.behavior.delegationMode}
          onMode={delegationMode=>editor.editBehavior({delegationMode})}/>
        {agents('basics')}
      </fieldset>}
      {(!view || view === 'routing') && <ScenarioRoutes headingId={instance + '-scenario-routing'} t={t} editor={editor} draft={draft} catalog={catalogError ? undefined : catalog} disabled={disabled}
        savedAgents={savedAgents} grants={activeModelGrants(grantSnapshot)} catalogBusy={catalogBusy}
        sourcesCurrent={sourcesCurrent}
        status={status}>
        <CustomCategoryEditor hideTargets t={t} locale={locale} custom={draft.custom} instance={instance} catalog={indexCatalog(catalog)}
          catalogReady={catalogReady} catalogStatus={catalogError} defaultSummary={undefined} disabled={disabled} issue={state.issue}
          registerField={()=>{}} onAdd={seed=>editor.addCustomCategory(seed)} onUpdate={(id,patch)=>editor.updateCustomCategory(id,patch)}
          onRemove={id=>editor.removeCustomCategory(id)} onModel={()=>{}} onEffort={()=>{}}/>
      </ScenarioRoutes>}
      {(!view || view === 'agents') && <section className="dtr-section" aria-label={view ? t('tabLocalAgents') : undefined}>
        {!view && <h2>{t('tabLocalAgents')}</h2>}
        {agents('agents')}
      </section>}
      {(!view || view === 'routing') && <details className="dtr-section"><summary>{t('routingAdvanced')}</summary>
        <label className="dtr-check"><input type="checkbox" disabled={disabled} checked={draft.behavior.guidance}
          onChange={e=>editor.editBehavior({guidance:e.target.checked})}/>{t('guidanceToggle')}</label>
        <label className="dtr-field">{t('historyLimit')}<input type="number" min={1} max={1000} value={draft.historyLimit} disabled={disabled}
          onChange={e=>editor.edit({...draft,historyLimit:e.target.value})}/></label>
        {simulator}
      </details>}
      {grantNotice && <GrantDiagnostics id={instance+'-grants'} status={grantNotice} locale={locale} catalog={catalog} inventory={inventory}
        recheck={recheckGrants} dirty={state.dirty} openPlugins={openPlugins} openBundle={openBundle}/>}
      {state.issue && <p role="alert">{state.issue.section} · {fieldLabel(t,state.issue.field)} · {state.issue.detail ?? reasonLabel(t,state.issue.reason)}</p>}
      {state.error && <p role="alert">{state.error.detail || t(state.error.kind === 'previewChanged' ? 'previewChanged' : 'refused')}</p>}
      {state.stale && <p role="status" className="dtr-warning">{t('stale')}</p>}
      {invalidBinding && <p role="alert" className="dtr-warning">{t('routeOpenCodeSave')}</p>}
      <footer className="dtr-footer">
        <div className="dtr-footer-meta">
          <span
            className="dtr-status"
            role="status"
            data-status={state.dirty ? 'dirty' : state.notice === 'saved' ? 'saved' : 'clean'}
          >
            {state.dirty
              ? t('dirtySectionsPrefix', { sections: dirtyLabels.join(dirtySeparator) })
              : t(state.notice === 'saved' ? 'saved' : 'current')}
          </span>
          <span className="dtr-footer-scope">
            {t('footerScope')}
          </span>
        </div>
        <div className="dtr-footer-actions">
          <button type="button" disabled={state.saving || (!state.stale && !state.dirty)} onClick={()=>editor.discard()}>{t(state.stale?'reload':'discardChanges')}</button>
          <button className="dtr-primary" type="button" disabled={disabled || !state.dirty || invalidBinding}
            onClick={() => {
              if (directory.getSnapshot() === directorySnapshot && !hasInvalidBinding())
                void editor.save({ ...(catalog && { catalog }), catalogReady });
            }}>{t(state.saving?'saving':'save')}</button>
        </div>
      </footer>
    </div>;
    return settings;
  }

  const t = client.locale.bind(NS);
  const layout = client.get?.('layout') ?? (Object.hasOwn(client, 'layout') ? client.layout : undefined);
  const hasLayout = typeof layout?.selectPanel === 'function';
  const workbenchGuard = React.createRef<AgyUnsavedGuard>();
  function WorkbenchSurface({ launcher = false, useSessions, close }: { launcher?: boolean; useSessions?: (selector: (snapshot: SessionSnapshot) => SessionSnapshot) => SessionSnapshot | undefined; close?: (() => void) | undefined }) {
    const snapshot = React.useSyncExternalStore(subscribeForm, readForm, readForm);
    const liveSessions = React.useSyncExternalStore(subscribeSessions, () => sessionList?.getSnapshot(), () => undefined);
    const slotSessions = useSessions?.(snapshot => snapshot);
    const config = React.useMemo(() => routingFormConfig(snapshot.value ?? {}), [snapshot.value]);
    const launcherAgyGuardRef = React.useRef<AgyUnsavedGuard | null>(null);
    const editorSnap = React.useSyncExternalStore(shared.subscribe, shared.getSnapshot, shared.getSnapshot);
    const draftDirtySections = React.useMemo(
      () => editorSnap.dirtySections.map(dirtySectionLabel),
      [editorSnap.dirtySections],
    );
    if (launcher) return <WorkbenchLauncher config={config} t={t} draftDirtySections={draftDirtySections}
      agyGuardRef={launcherAgyGuardRef} editor={<Editor t={t} close={close} agyGuardRef={launcherAgyGuardRef}/>}/>;
    return <OctopusWorkbench config={config} t={t} sessionsById={(liveSessions ?? slotSessions)?.byId}
      draftDirtySections={draftDirtySections} agyGuardRef={workbenchGuard}
      renderEditor={(view, simulator) => <Editor t={t} view={view} simulator={simulator} agyGuardRef={workbenchGuard}/>}/>;
  }
  if (hasLayout) {
    ctx.effect(() => bindOctopusLayout(layout!, proceed => leaveAgy(workbenchGuard.current, proceed)), 'octopus: navigation');
    ctx.effect(() => client.slots.inject('main', () => client.slots.register({
      name: 'main', key: 'octopus', locale: NS,
    }, WorkbenchSurface)), 'octopus: workbench');
    ctx.effect(() => client.slots.inject('sidebar.panellist', () => client.slots.register({
      name: 'sidebar.panellist', id: 'octopus', order: 12, label: () => t('octopusNavLabel'), locale: NS,
    }, OctopusIcon)), 'octopus: sidebar');
    ctx.effect(() => client.slots.inject('sidebar.panellist.trailing', () => client.slots.register({
      name: 'sidebar.panellist.trailing', id: 'octopus', locale: NS,
    }, ActiveRunsBadge)), 'octopus: active runs');
  }
  // Both standalone slots show the full editor. The host's view="page" is not a workbench tab.
  function SettingsEditor({ close }: { close?: (() => void) | undefined }) {
    return <Editor t={t} close={close}/>;
  }
  ctx.effect(() => client.configForms.whileServed(['octopus'], () => client.slots.inject('plugins.bundle.config', () => client.slots.register({
    name: 'plugins.bundle.config', key: 'dsh-octopus', locale: NS,
  }, SettingsEditor))), 'octopus: bundle detail configuration');
  ctx.effect(() => client.configForms.whileServed(['octopus'], () => client.slots.inject('settings.section', () => client.slots.register({
    name: 'settings.section', id: 'octopus', order: 35, label: () => t('title'), locale: NS,
  }, hasLayout ? ({ close }: { close?: (() => void) | undefined }) => <WorkbenchSurface launcher close={close}/> : SettingsEditor))), 'octopus: settings section');
  ctx.effect(() => client.slots.inject('conversation.session.panel.section', () => client.slots.register({
    name: 'conversation.session.panel.section',
    id: 'local-agents',
    order: 220,
    label: () => t('localAgentsPanelSectionTitle'),
    locale: NS,
  }, LocalAgentActivitySection)), 'octopus: local agents session panel section');
  ctx.effect(() => client.slots.inject('conversation.session.panel.section.actions', () => client.slots.register({
    name: 'conversation.session.panel.section.actions',
    key: 'local-agents',
    locale: NS,
  }, LocalAgentActivityBadge)), 'octopus: local agents session panel actions');
  ctx.effect(() => client.slots.inject('conversation.session.panel.activity.icon', () => client.slots.register({
    name: 'conversation.session.panel.activity.icon',
    key: 'local-agents',
  }, () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" stroke="currentColor" strokeWidth="1.25" />
      <path d="M4.75 6.25L7 8.25L4.75 10.25M8.25 10.25H11.25" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ))), 'octopus: local agents activity icon');

  ctx.effect(() => client.slots.inject('conversation.input.dock', () => client.slots.register({
    name: 'conversation.input.dock', id: 'local-agent-worktrees', order: 25, locale: NS,
  }, LocalAgentWorktreeDock)), 'octopus: pending worktrees');

  ctx.effect(() => client.slots.inject('tool.call.toolview', () => client.slots.register({
    name: 'tool.call.toolview', key: 'local_agent_worktree', locale: NS,
  }, LocalAgentWorktreeToolView)), 'octopus: local_agent_worktree toolview');
  ctx.effect(() => client.slots.inject('tool.call.toolview', () => client.slots.register({
    name: 'tool.call.toolview',
    key: 'local_agent_delegate',
    locale: NS,
  }, LocalAgentDelegateToolView)), 'octopus: local_agent_delegate toolview');
  ctx.effect(() => client.slots.inject('tool.call.toolview', () => client.slots.register({
    name: 'tool.call.toolview',
    key: 'local_agent_status',
    locale: NS,
  }, LocalAgentStatusToolView)), 'octopus: local_agent_status toolview');

  // Optional Session activity island source (keeps top status island synced with live local agent runs).
  (ctx as unknown as {
    inject(deps: string[], cb: (scope: Context) => void): void;
  }).inject(['sessionActivities'], (scope) => {
    const activities = (scope as unknown as {
      sessionActivities: {
        registerSource(source: {
          id: string;
          title: () => string;
          observe: (sessionId: string) => {
            getSnapshot: () => readonly { id: string; status: 'running' | 'done' | 'failed' }[];
            subscribe: (listener: () => void) => () => void;
          };
        }): () => void;
      };
    }).sessionActivities;
    scope.effect(() => activities.registerSource({
      id: 'local-agents',
      title: () => t('localAgentsPanelSectionTitle'),
      observe: (sessionId) => {
        const listObs = observeLocalAgentRunsList(sessionId);
        let cachedRuns: unknown;
        let cachedItems: readonly { id: string; status: 'running' | 'done' | 'failed' }[] = [];
        return {
          getSnapshot: () => {
            const snap = listObs.getSnapshot();
            if (snap.runs !== cachedRuns) {
              cachedRuns = snap.runs;
              cachedItems = snap.runs.map(run => ({
                id: run.runId,
                status: isLocalAgentRunLive(run.phase)
                  ? 'running'
                  : run.phase === 'failed'
                    ? 'failed'
                    : 'done',
              }));
            }
            return cachedItems;
          },
          subscribe: listObs.subscribe,
        };
      },
    }), 'octopus: local agents activity source');
  });

  // Optional Right-Sidebar live session viewer tab (opens full real-time Codex / AGY transcript like Subagent SidebarChat).
  (ctx as unknown as {
    inject(deps: string[], cb: (scope: Context) => void): void;
  }).inject(['resources', 'sidebarRight', 'sidebarRightTabs'], (scope) => {
    const svc = scope as unknown as {
      resources: {
        register(provider: {
          protocol: string;
          open(address: string, ctx: { signal: AbortSignal }): AsyncGenerator<{ ok: true; value: { runId: string } }>;
        }): () => void;
      };
      sidebarRight: {
        openResource(address: string, options?: { kind?: string; preferNewPane?: boolean }): void;
      };
      sidebarRightTabs: {
        register(def: {
          id: string;
          kind: string;
          patterns: readonly string[];
          priority: 'extension';
          canOpen: (address: string) => boolean;
          title: (address: string) => string;
        }): () => void;
      };
    };

    scope.effect(() => svc.resources.register({
      protocol: 'local-agent',
      async *open(resourceAddress, { signal }) {
        const runId = parseLocalAgentRunAddress(resourceAddress);
        if (!runId) throw new Error(`octopus: invalid local-agent resource address "${resourceAddress}"`);
        if (signal.aborted) return;
        yield { ok: true, value: { runId } };
        await new Promise<void>(resolve => {
          if (signal.aborted) { resolve(); return; }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    }), 'octopus: local-agent resource provider');

    scope.effect(() => svc.sidebarRightTabs.register({
      id: LOCAL_AGENT_RUN_TAB_ID,
      kind: LOCAL_AGENT_RUN_TAB_KIND,
      patterns: [`${LOCAL_AGENT_RUN_ADDRESS_PREFIX}**`],
      priority: 'extension',
      canOpen: address => parseLocalAgentRunAddress(address) !== undefined,
      title: address => {
        const runId = parseLocalAgentRunAddress(address);
        if (!runId) return t('localAgentsPanelSectionTitle');
        const all = observeLocalAgentRunsList(undefined).getSnapshot().runs;
        const match = all.find(r => r.runId === runId);
        return match?.description || t('localAgentsPanelSectionTitle');
      },
    }), 'octopus: local-agent sidebar tab definition');

    scope.effect(() => registerLocalAgentSidebarOpener((runId, view) => {
      svc.sidebarRight.openResource(localAgentRunAddress(runId, view), {
        kind: LOCAL_AGENT_RUN_TAB_KIND,
        preferNewPane: true,
      });
    }), 'octopus: local-agent sidebar opener');

    scope.effect(() => client.slots.inject('sidebar.right.pane.tab', () => client.slots.register({
      name: 'sidebar.right.pane.tab',
      key: LOCAL_AGENT_RUN_TAB_ID,
      locale: NS,
    }, LocalAgentSessionView)), 'octopus: local-agent sidebar tab body');

    scope.effect(() => client.slots.inject('sidebar.right.pane.tab.title', () => client.slots.register({
      name: 'sidebar.right.pane.tab.title',
      key: LOCAL_AGENT_RUN_TAB_ID,
      locale: NS,
    }, LocalAgentSessionTabTitle)), 'octopus: local-agent sidebar tab title');
  });
}
