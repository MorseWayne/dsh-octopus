import { ScenarioRoutes } from './ScenarioRoutes.tsx';
import { EFFORT_PRESETS } from '../core/scenario-routing.ts';
import { AgyAcpSettingsSection } from './agy/index.ts';
import { OctopusWorkbench, ActiveRunsBadge, OctopusIcon, WorkbenchLauncher } from './OctopusWorkbench.tsx';
import type { WorkbenchSessions } from './workbench-grouping.ts';
import { bindOctopusLayout, type OctopusLayout, type OctopusTab } from './octopus-navigation.ts';
import { apply as registerAgyConsole } from './agy/index.ts';
import * as React from 'react';
import type { Context } from '@deepseek-ai/cordis';
import { DELEGATION_MODES, routingConfigFingerprint, type DelegationMode } from '../core/routing-policy.ts';
import { createCatalogReader } from './catalog-reader.ts';
import { indexCatalog } from './catalog-index.ts';
import { CustomCategoryEditor } from './CustomCategoryEditor.tsx';
import { GrantDiagnostics } from './GrantDiagnostics.tsx';
import type { InventoryReader } from './grant-diagnostics.ts';
import {
  MODEL_AUTHORIZATION_ENTRY, planModelGrant,
  type ModelAuthorizationForm,
} from './model-grants.ts';
import { OctopusSelect } from './OctopusSelect.tsx';
import { Icon } from './ModelPicker.tsx';
import {
  RoutingEditor, routingSaveGrantRoutes, routingFormConfig, type RoutingField, type RoutingForm, type RoutingFormValue, type RoutingIssueReason
} from './routing-editor.ts';
import { NS, en, zh, type Translate } from './settings-copy.ts';
import { type ProfileCatalog } from './activation-request.ts';
import { LocalAgentsPanel } from './LocalAgentsPanel.tsx';
import { LocalAgentActivityBadge, LocalAgentActivitySection } from './LocalAgentActivitySection.tsx';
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
    get(entry: typeof MODEL_AUTHORIZATION_ENTRY): ModelAuthorizationForm;
    get(entry: 'team-router'): RoutingForm;
    whileServed(namespaces: string[], register: () => () => void): () => void;
  };
  slots: {
    inject(key: string, register: () => () => void): () => void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    register(options: Record<string, unknown>, component: (props: any) => React.ReactNode): () => void;
  };
  get(key: 'layout'): OctopusLayout | undefined;
  get(key: 'pluginNavigation'): { openBundle(name: string): void } | undefined;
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
  ctx.effect(() => client.locale.register(NS, { en, zh }), 'team-router: editor dictionaries');
  const form = client.configForms.get('team-router');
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
    child.effect(() => () => setReader(undefined), 'team-router: release diagnostics reader');
  });
  let describe: (() => ReturnType<NonNullable<ClientServices['remote']['settings']>['describe']>) | undefined;
  optional.inject(['remote.settings'], child => {
    const settings = (child as unknown as ClientServices).remote.settings!;
    describe = () => settings.describe();
    child.effect(() => () => { describe = undefined; }, 'team-router: release settings probe');
  });
  const recheck = async (): Promise<'available' | 'unchanged' | 'unknown'> => {
    const reply = await describe?.();
    if (!reply?.ok) return 'unknown';
    const row = reply.value.namespaces.find(item => item.ns === MODEL_AUTHORIZATION_ENTRY);
    const v = row?.value as Partial<NonNullable<ReturnType<typeof grants.getSnapshot>['value']>> | undefined;
    return row && Number.isSafeInteger(row.revision) && typeof v?.enabled === 'boolean' && Array.isArray(v.allowedModels) && reply.value.writable ? 'available' : 'unchanged';
  };
  const readGrants = () => grants.getSnapshot();
  const subscribeGrants = (listener: () => void) => grants.subscribe(listener);
  const readForm = () => form.getSnapshot();
  const subscribeForm = (listener: () => void) => form.subscribe(listener);

  const directory = createCatalogReader(() => client.remote.models.catalog(), async () => {
    const reply = await describe?.();
    const row = reply?.ok ? reply.value.namespaces.find(row => row.ns === 'team-router') : undefined;
    const shown = form.getSnapshot();
    if (!row || !shown.value || shown.status !== 'ready' || row.revision !== shown.revision) return;
    if (routingConfigFingerprint(routingFormConfig(row.value as RoutingFormValue)) !== routingConfigFingerprint(routingFormConfig(shown.value))) return;
    return row.revision;
  }, (refresh, reconnect, verifyRevision) => [
    form.subscribe(verifyRevision),
    ...['plugin-manager/changed','llm/adapters-updated','llm/models-updated','settings/document-updated','credentials/record-updated','credentials/reference-updated']
      .map(event => client.remote.$on(event, refresh)),
    client.on('connection/reset', reconnect),
  ]);

  function Editor({ t, view, simulator }: { t: Translate; view?: OctopusTab; simulator?: React.ReactNode }): React.ReactNode {
    const [editor, setEditor] = React.useState<RoutingEditor>();
    React.useLayoutEffect(() => {
      const mounted = new RoutingEditor(form, grants);
      setEditor(mounted);
      return () => mounted.dispose();
    }, []);
    return editor ? <EditorForm t={t} editor={editor} view={view} simulator={simulator} /> : null;
  }

  function EditorForm({ t, editor, view, simulator }: { t: Translate; editor: RoutingEditor; view: OctopusTab | undefined; simulator?: React.ReactNode }): React.ReactNode {
    const host = React.useSyncExternalStore(subscribeForm, readForm);
    const grantSnapshot = React.useSyncExternalStore(subscribeGrants, readGrants);
    React.useSyncExternalStore(subscribeInventory, inventory);
    const state = React.useSyncExternalStore(editor.subscribe, editor.getSnapshot);
    const {catalog, busy:catalogBusy, error:catalogError, revisionPending, confirmedRevision} =
      React.useSyncExternalStore(directory.subscribe, directory.getSnapshot);
    const awaitingRevision = revisionPending || (confirmedRevision !== undefined && (host.revision === undefined || host.revision < confirmedRevision));
    const instance = React.useId();
    const locale: 'en' | 'zh' = t('language') === 'zh' ? 'zh' : 'en';
    const draft = state.draft;

    const grantPlan = React.useMemo(() => {
      if (!draft) return undefined;
      try {
        return planModelGrant(state.error?.retryRoutes ?? routingSaveGrantRoutes(draft,host.value ? routingFormConfig(host.value) : undefined), grantSnapshot);
      } catch {
        return undefined;
      }
    }, [draft, grantSnapshot, host.value, state.error]);
    const needsGrant = grantPlan !== undefined && grantPlan.kind !== 'complete';
    const grantProblem = grantPlan?.kind === 'unavailable' ? grantPlan.reason : grantPlan?.kind === 'readOnly' ? 'readOnly' : undefined;
    const navigation = grantProblem ? client.get('pluginNavigation') : undefined;
    const openBundle = React.useCallback((name: string) => navigation?.openBundle(name), [navigation]);
    const hostDisabled = awaitingRevision || state.saving || host.status !== 'ready' || !host.writable;
    const disabled = hostDisabled || state.stale;
    const catalogReady = !!catalog && !catalogBusy && !catalogError;
    if (!draft) return <p role="status">{state.error?.detail || t(host.status === 'loading' ? 'loading' : 'unavailable')}</p>;
    if (view === 'tasks' || view === 'worktrees') return null;
    const profile = draft.effortProfile ?? {preset:'balanced' as const};
    const agents = (panel: 'agents' | 'basics') => <LocalAgentsPanel view={panel} t={t} locale={locale} draft={draft}
      savedAgents={host.value?.routing?.localAgents} disabled={disabled} instance={instance} onChange={localAgents => editor.edit({...draft,localAgents})}/>;
    return <div className="dtr-editor">{editorStyles}
      {(!view || view === 'basics') && <fieldset disabled={disabled} className="dtr-section">
        <h2>{t('workStyle')}</h2>
        <DelegationSettings t={t} id={instance} mode={draft.behavior.delegationMode}
          onMode={delegationMode=>editor.editBehavior({delegationMode})}/>
        {agents('basics')}
        <label className="dtr-field">{t('effortProfile')}
          <OctopusSelect value={profile.preset} disabled={disabled} options={[
            {value:'balanced',label:t('effortBalanced')},{value:'fast',label:t('effortFast')},{value:'custom',label:t('effortCustom')}]}
            onChange={preset=>editor.edit({...draft,effortProfile:{...profile,preset:preset as typeof profile.preset}})}/>
        </label>
        {profile.preset === 'custom' && <div className="dtr-inline">{(['light','standard','heavy'] as const).map(tier=>
          <label key={tier}>{t(tier === 'light' ? 'effortLight' : tier === 'heavy' ? 'effortHeavy' : 'effortStandard')}
            <input value={profile[tier] ?? EFFORT_PRESETS.balanced[tier]} onChange={e=>editor.edit({...draft,effortProfile:{...profile,[tier]:e.target.value}})}/>
          </label>)}</div>}
      </fieldset>}
      {(!view || view === 'routing') && <ScenarioRoutes t={t} editor={editor} draft={draft} catalog={catalog} disabled={disabled}
        grants={grantSnapshot.status==='ready' && grantSnapshot.value?.enabled ? grantSnapshot.value.allowedModels : []}
        savedAgents={host.value?.routing?.localAgents}>
        <CustomCategoryEditor hideTargets t={t} locale={locale} custom={draft.custom} instance={instance} catalog={indexCatalog(catalog)}
          catalogReady={catalogReady} catalogStatus={catalogError} defaultSummary={undefined} disabled={disabled} issue={state.issue}
          registerField={()=>{}} onAdd={seed=>editor.addCustomCategory(seed)} onUpdate={(id,patch)=>editor.updateCustomCategory(id,patch)}
          onRemove={id=>editor.removeCustomCategory(id)} onModel={()=>{}} onEffort={()=>{}}/>
      </ScenarioRoutes>}
      {(!view || view === 'agents') && <section className="dtr-section"><h2>{t('agentsShared')}</h2>{agents('agents')}
        {!view && <AgyAcpSettingsSection/>}
      </section>}
      {(!view || view === 'routing') && <details className="dtr-section"><summary>{t('routingAdvanced')}</summary>
        <label className="dtr-check"><input type="checkbox" disabled={disabled} checked={draft.behavior.guidance}
          onChange={e=>editor.editBehavior({guidance:e.target.checked})}/>{t('guidanceToggle')}</label>
        <label className="dtr-field">{t('historyLimit')}<input type="number" min={1} max={1000} value={draft.historyLimit} disabled={disabled}
          onChange={e=>editor.edit({...draft,historyLimit:e.target.value})}/></label>
        {simulator}
      </details>}
      {grantProblem && <GrantDiagnostics id={instance+'-grants'} problem={grantProblem} locale={locale} inventory={inventory}
        recheck={recheck} dirty={state.dirty} openBundle={navigation ? openBundle : undefined}/>}
      {state.issue && <p role="alert">{state.issue.section} · {fieldLabel(t,state.issue.field)} · {state.issue.detail ?? reasonLabel(t,state.issue.reason)}</p>}
      {state.error && <p role="alert">{state.error.detail || t(state.error.kind === 'grantFailed' ? 'grantFailed' : 'refused')}</p>}
      {state.notice && <p role="status">{t('saved')}</p>}
      {state.stale && <p role="status">{t('stale')}</p>}
      <footer className="dtr-footer">
        <button type="button" disabled={state.saving || (!state.stale && !state.dirty)} onClick={()=>editor.discard()}>{t(state.stale?'reload':'discardChanges')}</button>
        <button className="dtr-primary" type="button" disabled={disabled || !!grantProblem || (!needsGrant && !state.dirty)}
          onClick={()=>void editor.save({...(catalog && {catalog}),catalogReady})}>{t(state.saving?'saving':needsGrant&&!state.dirty?'repair':'save')}</button>
      </footer>
    </div>;
  }

  const t = client.locale.bind(NS);
  const layout = client.get?.('layout') ?? (Object.hasOwn(client, 'layout') ? client.layout : undefined);
  const hasLayout = typeof layout?.selectPanel === 'function';
  function WorkbenchSurface({ launcher = false, useSessions }: { launcher?: boolean; useSessions?: (selector: (snapshot: SessionSnapshot) => SessionSnapshot) => SessionSnapshot | undefined }) {
    const snapshot = React.useSyncExternalStore(subscribeForm, readForm, readForm);
    const liveSessions = React.useSyncExternalStore(subscribeSessions, () => sessionList?.getSnapshot(), () => undefined);
    const slotSessions = useSessions?.(snapshot => snapshot);
    const config = React.useMemo(() => routingFormConfig(snapshot.value ?? {}), [snapshot.value]);
    return launcher ? <WorkbenchLauncher config={config} t={t} editor={<Editor t={t}/>}/> :
      <OctopusWorkbench config={config} t={t} sessionsById={(liveSessions ?? slotSessions)?.byId} renderEditor={(view, simulator) => <Editor t={t} view={view} simulator={simulator}/>}/>;
  }
  if (hasLayout) {
    ctx.effect(() => bindOctopusLayout(layout!), 'octopus: navigation');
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
  for (const key of ['dsh-octopus','dsh-team-router']) {
    ctx.effect(() => client.configForms.whileServed(['team-router'], () => client.slots.inject('plugins.bundle.config', () => client.slots.register({
      name: 'plugins.bundle.config', key, locale: NS,
    }, Editor))), 'team-router: bundle detail configuration');
  }
  ctx.effect(() => client.configForms.whileServed(['team-router'], () => client.slots.inject('settings.section', () => client.slots.register({
    name: 'settings.section', id: 'team-router', order: 35, label: () => t('title'), locale: NS,
  }, hasLayout ? () => <WorkbenchSurface launcher/> : Editor))), 'team-router: settings section');
  ctx.effect(() => client.slots.inject('conversation.session.panel.section', () => client.slots.register({
    name: 'conversation.session.panel.section',
    id: 'local-agents',
    order: 220,
    label: () => t('localAgentsPanelSectionTitle'),
    locale: NS,
  }, LocalAgentActivitySection)), 'team-router: local agents session panel section');
  ctx.effect(() => client.slots.inject('conversation.session.panel.section.actions', () => client.slots.register({
    name: 'conversation.session.panel.section.actions',
    key: 'local-agents',
    locale: NS,
  }, LocalAgentActivityBadge)), 'team-router: local agents session panel actions');
  ctx.effect(() => client.slots.inject('conversation.session.panel.activity.icon', () => client.slots.register({
    name: 'conversation.session.panel.activity.icon',
    key: 'local-agents',
  }, () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" stroke="currentColor" strokeWidth="1.25" />
      <path d="M4.75 6.25L7 8.25L4.75 10.25M8.25 10.25H11.25" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ))), 'team-router: local agents activity icon');

  ctx.effect(() => client.slots.inject('conversation.input.dock', () => client.slots.register({
    name: 'conversation.input.dock', id: 'local-agent-worktrees', order: 25, locale: NS,
  }, LocalAgentWorktreeDock)), 'team-router: pending worktrees');

  ctx.effect(() => client.slots.inject('tool.call.toolview', () => client.slots.register({
    name: 'tool.call.toolview', key: 'local_agent_worktree', locale: NS,
  }, LocalAgentWorktreeToolView)), 'team-router: local_agent_worktree toolview');
  ctx.effect(() => client.slots.inject('tool.call.toolview', () => client.slots.register({
    name: 'tool.call.toolview',
    key: 'local_agent_delegate',
    locale: NS,
  }, LocalAgentDelegateToolView)), 'team-router: local_agent_delegate toolview');
  ctx.effect(() => client.slots.inject('tool.call.toolview', () => client.slots.register({
    name: 'tool.call.toolview',
    key: 'local_agent_status',
    locale: NS,
  }, LocalAgentStatusToolView)), 'team-router: local_agent_status toolview');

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
    }), 'team-router: local agents activity source');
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
        if (!runId) throw new Error(`team-router: invalid local-agent resource address "${resourceAddress}"`);
        if (signal.aborted) return;
        yield { ok: true, value: { runId } };
        await new Promise<void>(resolve => {
          if (signal.aborted) { resolve(); return; }
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
    }), 'team-router: local-agent resource provider');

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
    }), 'team-router: local-agent sidebar tab definition');

    scope.effect(() => registerLocalAgentSidebarOpener((runId) => {
      svc.sidebarRight.openResource(localAgentRunAddress(runId), {
        kind: LOCAL_AGENT_RUN_TAB_KIND,
        preferNewPane: true,
      });
    }), 'team-router: local-agent sidebar opener');

    scope.effect(() => client.slots.inject('sidebar.right.pane.tab', () => client.slots.register({
      name: 'sidebar.right.pane.tab',
      key: LOCAL_AGENT_RUN_TAB_ID,
      locale: NS,
    }, LocalAgentSessionView)), 'team-router: local-agent sidebar tab body');

    scope.effect(() => client.slots.inject('sidebar.right.pane.tab.title', () => client.slots.register({
      name: 'sidebar.right.pane.tab.title',
      key: LOCAL_AGENT_RUN_TAB_ID,
      locale: NS,
    }, LocalAgentSessionTabTitle)), 'team-router: local-agent sidebar tab title');
  });
}
