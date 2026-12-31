import type { HostSearch } from './session-search.ts';
import { closeManualMerge } from './ManualMerge.tsx';
import { ScenarioRoutes } from './ScenarioRoutes.tsx';
import { effectiveLocalAgentsConfig, localDiscoveryKey } from '../core/local-agents.ts';
import { localStatusView } from './local-agent-status.ts';
import { DEFAULT_EFFORT_PROFILE, EFFORT_PRESETS } from '../core/scenario-routing.ts';
import { AgyAcpSettingsSection, leaveAgy, type AgyUnsavedGuard } from './features/agy/AgyConsoleSection.tsx';
import type { AgentToolTabId } from './local-agent-tabs.ts';
import { OctopusWorkbench, ActiveRunsBadge, OctopusIcon, WorkbenchLauncher } from './OctopusWorkbench.tsx';
import type { WorkbenchSessions } from './workbench-grouping.ts';
import { bindOctopusLayout, bindSettingsNavigation, type OctopusLayout, type OctopusTab } from './octopus-navigation.ts';
import { registerAgyConsole } from './features/agy/AgySlots.tsx';
import { ensureUnifiedDesignStyles } from './design/styles.ts';
import * as React from 'react';
import type { Context } from '@deepseek-ai/cordis';
import { createRevisionGuard } from './revision-guard.ts';
import { CustomCategoryEditor } from './CustomCategoryEditor.tsx';
import { OctopusSelect } from './OctopusSelect.tsx';
import {
  RoutingEditor, routingFormConfig, routingFormFingerprint, type RoutingDirtySection, type RoutingField, type RoutingForm, type RoutingFormValue, type RoutingIssueReason
} from './routing-editor.ts';
import { NS, en, zh, type Translate } from './settings-copy.ts';
import { validateToolDisplay } from './ToolDisplaySummary.tsx';
import { ToolExposure } from './ToolExposure.tsx';
import { PresetModes } from './PresetModes.tsx';
import { createPresetDefault } from './preset-default.ts';
import { createPresetSession } from './preset-session.ts';
import { LocalAgentsPanel } from './LocalAgentsPanel.tsx';
import { LocalAgentActivitySection, LocalAgentActivityBadge, observeLocalAgentActivity } from './LocalAgentActivitySection.tsx';
import { LocalAgentSessionTabTitle, LocalAgentSessionView } from './LocalAgentSessionView.tsx';
import { AgentNotice } from './features/runs/AgentNotice.tsx';
import { NOTICE, noticeDefinition } from './features/runs/agent-notice.ts';
import { CollaborationDock, CollaborationSide } from './features/runs/CollaborationDock.tsx';
import { collaborationStores, type Collaboration, type CollaborationBinding } from './store/collaboration.ts';
import { LocalAgentWorktreeDock } from './LocalAgentWorktreeDock.tsx';
import {
  LocalAgentCancelToolView,
  LocalAgentDelegateToolView,
  LocalAgentResultToolView,
  LocalAgentStatusToolView,
  LocalAgentWorktreeToolView,
} from './LocalAgentToolViews.tsx';
import {
  LOCAL_AGENT_RUN_ADDRESS_PREFIX,
  LOCAL_AGENT_RUN_TAB_ID,
  LOCAL_AGENT_RUN_TAB_KIND,
  localAgentRunAddress,
  observeLocalAgentRunsList,
  parseLocalAgentRunAddress,
  registerLocalAgentSidebarOpener,
} from './local-agent-runs-client.ts';
import { editorStyles } from './settings-styles.tsx';

interface ClientServices {
  layout?: OctopusLayout;
  locale: { register(ns: string, dictionaries: { en: typeof en; zh: typeof zh }): () => void; bind(ns: string): Translate };
  configForms: {
    get(entry: 'octopus'): RoutingForm;
    whileServed(namespaces: string[], register: () => () => void): () => void;
  };
  slots: {
    inject(key: string, register: () => () => void): () => void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    register(options: Record<string, unknown>, component: (props: any) => React.ReactNode): () => void;
  };
  get(key: 'layout'): OctopusLayout | undefined;
  remote: {
    settings?: { describe(): Promise<{ ok: true; value: { writable: boolean; namespaces: { ns: string; revision: number; value: unknown }[] } } | { ok: false }> };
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

export const inject = ['slots', 'locale', 'configForms', 'remote'];
export function apply(ctx: Context): void {
  ensureUnifiedDesignStyles();
  registerAgyConsole(ctx as Parameters<typeof registerAgyConsole>[0]);
  const client = ctx as unknown as ClientServices;
  ctx.effect(() => client.locale.register(NS, { en, zh }), 'octopus: editor dictionaries');
  const form = client.configForms.get('octopus');
  const defaults = createPresetDefault(ctx);
  const conversation = createPresetSession(ctx);
  ctx.effect(() => () => defaults.dispose(), 'octopus: preset defaults');
  const optional = ctx as unknown as { inject(keys: string[], callback: (child: Context) => void): void };
  type SessionSnapshot = { ids: string[]; byId: WorkbenchSessions };
  type SessionList = { getSnapshot(): SessionSnapshot; subscribe(listener: () => void): () => void };
  type Sessions = { list?: SessionList; searchStream?: HostSearch; binding?(id: string): CollaborationBinding | undefined };
  let sessions: Sessions | undefined;
  let sessionList: SessionList | undefined;
  let search: HostSearch | undefined;
  const sessionListeners = new Set<() => void>();
  const notifySessions = () => { for (const listener of sessionListeners) listener(); };
  const subscribeSessions = (listener: () => void) => { sessionListeners.add(listener); return () => { sessionListeners.delete(listener); }; };
  optional.inject(['settingsNavigation'], child => {
    const service = child.get('settingsNavigation') as Parameters<typeof bindSettingsNavigation>[0] | undefined;
    if (service) child.effect(() => bindSettingsNavigation(service), 'octopus: settings navigation');
  });
  let describe: (() => ReturnType<NonNullable<ClientServices['remote']['settings']>['describe']>) | undefined;
  optional.inject(['remote:settings'], child => {
    const settings = (child as unknown as ClientServices).remote.settings!;
    describe = () => settings.describe();
    child.effect(() => () => { describe = undefined; }, 'octopus: release settings probe');
  });
  const readForm = () => form.getSnapshot();
  const subscribeForm = (listener: () => void) => form.subscribe(listener);

  const revisions = createRevisionGuard(async () => {
    const reply = await describe?.();
    const row = reply?.ok ? reply.value.namespaces.find(row => row.ns === 'octopus') : undefined;
    const shown = form.getSnapshot();
    if (!row || !shown.value || shown.status !== 'ready' || row.revision !== shown.revision) return;
    if (routingFormFingerprint(row.value as RoutingFormValue) !== routingFormFingerprint(shown.value)) return;
    return row.revision;
  }, verifyRevision => [
    form.subscribe(verifyRevision),
    client.remote.$on('settings/document-updated', verifyRevision),
  ]);

  // A plugin instance owns one in-memory draft. A reconnect must be verified
  // even if all editors were collapsed when the connection reset.
  const shared = new RoutingEditor(form, {
    suspendWhenUnmounted: true,
    validateDisplay: draft => validateToolDisplay(conversation.getSnapshot().seat?.id ?? '', draft, t('language') === 'zh'),
  });
  let rememberedToolTab: AgentToolTabId | undefined;
  ctx.effect(() => client.on('connection/reset', revisions.reconnect), 'octopus: verify settings on reconnect');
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
    const state = React.useSyncExternalStore(editor.subscribe, editor.getSnapshot);
    const revisionSnapshot = React.useSyncExternalStore(revisions.subscribe, revisions.getSnapshot);
    const {revisionPending, confirmedRevision} = revisionSnapshot;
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

    const savedRouting = React.useMemo(() => {
      try { return host.value && routingFormConfig(host.value); }
      catch { return undefined; } // Invalid settings are reported by the editor.
    }, [host.value]);
    const savedAgents = savedRouting?.localAgents;
    const status = localStatusView(localDiscoveryKey(effectiveLocalAgentsConfig(savedAgents)));
    const hostDisabled = awaitingRevision || state.saving || host.status !== 'ready' || !host.writable;
    const disabled = hostDisabled || state.stale;
    if (!draft) return <p role="status">{state.error?.detail || t(host.status === 'loading' ? 'loading' : 'unavailable')}</p>;
    if (view === 'tasks' || view === 'sessions' || view === 'worktrees' || view === 'analytics') return null;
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
      renderAgyConsole={panel === 'agents' ? ({ onOpenDelegationSharedTools, pendingTarget, onTargetHandled, onDirtyChange, onAccountsChanged }) => (
        <AgyAcpSettingsSection
          embedded
          locale={locale}
          onOpenDelegationSharedTools={onOpenDelegationSharedTools}
          guardRef={effectiveAgyGuardRef}
          pendingTarget={pendingTarget}
          onTargetHandled={onTargetHandled}
          onDirtyChange={onDirtyChange}
          onAccountsChanged={onAccountsChanged}
        />
      ) : undefined}
      onChange={localAgents => editor.edit({...draft,localAgents})}/>;
    const dirtyLabels = state.dirtySections.map(dirtySectionLabel);
    const dirtySeparator = locale === 'zh' ? '、' : ', ';
    const settings = <div className="dtr-editor">{editorStyles}
      {(!view || view === 'basics') && <div className="dtr-section dtr-work-style">
        <h2>{t('workStyle')}</h2>
        <PresetModes t={t} defaults={defaults} session={conversation} onStart={id => leaveAgy(effectiveAgyGuardRef.current, () => {
          if (conversation.start(id)) close?.();
        })}/>
        <ToolExposure session={conversation} zh={locale === 'zh'} disabled={disabled} revision={state.revision}
          saved={savedRouting?.toolExposure} config={draft.toolExposure ?? { mode: 'adaptive' }} onChange={toolExposure => editor.edit({ ...draft, toolExposure })}
          onNavigate={() => { if (!state.dirty) close?.(); }} />
        <fieldset disabled={disabled}>{agents('basics')}</fieldset>
      </div>}
      {(!view || view === 'routing') && <ScenarioRoutes headingId={instance + '-scenario-routing'} t={t} editor={editor} draft={draft} disabled={disabled}
        savedAgents={savedAgents}
        status={status}>
        <CustomCategoryEditor t={t} locale={locale} custom={draft.custom} instance={instance}
          disabled={disabled} issue={state.issue}
          onAdd={seed=>editor.addCustomCategory(seed)} onUpdate={(id,patch)=>editor.updateCustomCategory(id,patch)}
          onRemove={id=>editor.removeCustomCategory(id)} />
      </ScenarioRoutes>}
      {(!view || view === 'agents') && <section className="dtr-section" aria-label={view ? t('tabLocalAgents') : undefined}>
        {!view && <h2>{t('tabLocalAgents')}</h2>}
        {agents('agents')}
      </section>}
      {(!view || view === 'routing') && <details className="dtr-section"><summary>{t('routingAdvanced')}</summary>
        <label className="dtr-check"><input type="checkbox" disabled={disabled} checked={draft.behavior.guidance}
          onChange={e=>editor.editBehavior({guidance:e.target.checked})}/>{t('guidanceToggle')}</label>
        <p className="dtr-muted">{t('guidanceHint')}</p>
        {simulator}
      </details>}
      {state.issue && <p role="alert">{state.issue.section} · {fieldLabel(t,state.issue.field)} · {state.issue.detail ?? reasonLabel(t,state.issue.reason)}</p>}
      {state.error && <p role="alert">{state.error.detail || t('refused')}</p>}
      {state.stale && <p role="status" className="dtr-warning">{t('stale')}</p>}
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
          <button className="dtr-primary" type="button" disabled={disabled || !state.dirty}
            onClick={() => {
              if (revisions.getSnapshot() === revisionSnapshot)
                void editor.save();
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
    return <OctopusWorkbench search={search} config={config} t={t} sessionsById={(liveSessions ?? slotSessions)?.byId}
      draftDirtySections={draftDirtySections}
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
  optional.inject(['uiConversation'], child => {
    const { uiConversation } = child as unknown as { uiConversation: { events: {
      register(definition: typeof noticeDefinition): () => void;
    } } };
    child.effect(() => client.slots.inject('conversation.chat.node', () => {
      const dispose = client.slots.register({ name: 'conversation.chat.node', key: NOTICE, locale: NS }, AgentNotice);
      try {
        const unregister = uiConversation.events.register(noticeDefinition);
        return () => { unregister(); dispose(); };
      } catch {
        // Keep the host's ordinary trigger row when the definition key is already taken.
        dispose();
        return () => {};
      }
    }), 'octopus: chat notices');
  });
  const kind = 'octopus-task-inspector';
  type Params = { sessionId: string; instance: number };
  type Right = {
    mounted: { getSnapshot(): string | undefined };
    openContent(kind: string, params: Params, options: { key: string; destination: 'sidebar' }): void;
  };
  let right: Right | undefined;
  const bindingListeners = new Set<() => void>();
  const notifyBindings = () => { for (const listener of bindingListeners) listener(); };
  const subscribeBindings = (listener: () => void) => {
    bindingListeners.add(listener);
    return () => { bindingListeners.delete(listener); };
  };
  const stores = collaborationStores(id => sessions?.binding?.(id), (sessionId, instance) => {
    if (!right || right.mounted.getSnapshot() !== sessionId) return false;
    try {
      right.openContent(kind, { sessionId, instance }, { key: kind, destination: 'sidebar' });
      return true;
    } catch { return false; }
  });
  type Slot = { useSessionStatus?: import('./features/runs/CollaborationDock.tsx').SessionStatusHook; t: Translate; sessionId: string; store?: Collaboration; dismissOverlay?: () => void };
  const injectCollaboration = (sessionId: string) => ({ store: sessionId ? stores(sessionId) : undefined });
  optional.inject(['sessions'], child => {
    const service = (child as unknown as { sessions?: Sessions }).sessions;
    sessions = service;
    notifyBindings();
    child.effect(() => () => { if (sessions === service) { sessions = undefined; notifyBindings(); } }, 'octopus: conversation bindings');
    if (service?.binding) child.effect(() => client.slots.inject('conversation.session.panel.section', () => client.slots.register({
      name: 'conversation.session.panel.section', id: 'local-agents', order: 1, locale: NS,
      label: () => t('taskBar'), inject: injectCollaboration,
    }, ({ store, t }: Slot) => store ? <CollaborationSide key={store.instance} store={store} surface="panel" t={t}/> : null)),
      'octopus: collaboration panel');
    const list = service?.list;
    if (!list || typeof list.getSnapshot !== 'function' || typeof list.subscribe !== 'function') return;
    sessionList = list;
    search = service?.searchStream?.bind(service);
    const unsubscribe = list.subscribe(notifySessions);
    notifySessions();
    child.effect(() => () => { unsubscribe(); if (sessionList === list) { sessionList = undefined; search = undefined; } notifySessions(); }, 'octopus: sessions');
  });
  optional.inject(['sidebarRight', 'sidebarRightTabs'], scope => {
    const svc = scope as unknown as { sidebarRight: Right; sidebarRightTabs: {
      register(def: { id: string; kind: string; title(): string }): () => void;
    } };
    if (typeof svc.sidebarRight.openContent !== 'function' || !svc.sidebarRight.mounted) return;
    scope.effect(() => svc.sidebarRightTabs.register({ id: kind, kind, title: () => t('taskBar') }), 'octopus: task tab');
    right = svc.sidebarRight;
    scope.effect(() => () => { if (right === svc.sidebarRight) right = undefined; }, 'octopus: release task tab');
    scope.effect(() => client.slots.inject('sidebar.right.pane.tab', () => client.slots.register({
      name: 'sidebar.right.pane.tab', key: kind, locale: NS,
    }, ({ useTabInfo }: { useTabInfo(): { tab: { visible: boolean; navigation: { params?: Params }; actions: { close(): void } } } }) => {
      const { tab } = useTabInfo();
      const params = tab.navigation.params;
      if (!tab.visible || !params || right?.mounted.getSnapshot() !== params.sessionId) return null;
      const store = stores(params.sessionId);
      return store?.instance === params.instance
        ? <CollaborationSide key={store.instance} store={store} surface="tab" t={t} closeTab={() => tab.actions.close()}/> : null;
    })), 'octopus: transient task inspector');
  });
  ctx.effect(() => client.slots.inject('conversation.session.panel.section', () => client.slots.register({
    name: 'conversation.session.panel.section',
    id: 'local-agent-review', inject: injectCollaboration,
    order: 221,
    label: () => t('localAgentsReviewSectionTitle'),
    locale: NS,
  }, (props: Slot) => sessions?.binding && !props.store ? null : <LocalAgentActivitySection {...props} historyOnly={!!props.store}/>)), 'octopus: local agents session panel section');
  ctx.effect(() => client.slots.inject('conversation.session.panel.section.actions', () => client.slots.register({
    name: 'conversation.session.panel.section.actions',
    key: 'local-agents',
    locale: NS,
  }, (props: Slot) => sessions?.binding ? null : <LocalAgentActivityBadge {...props}/>)), 'octopus: local agents session panel actions');
  ctx.effect(() => client.slots.inject('conversation.session.panel.activity.icon', () => client.slots.register({
    name: 'conversation.session.panel.activity.icon',
    key: 'local-agents',
  }, () => (
    <svg width="16" height="16" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" stroke="currentColor" strokeWidth="1.25" />
      <path d="M4.75 6.25L7 8.25L4.75 10.25M8.25 10.25H11.25" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  ))), 'octopus: local agents activity icon');

  ctx.effect(() => closeManualMerge, 'octopus: manual merge dialog');
  ctx.effect(() => client.slots.inject('conversation.input.dock', () => client.slots.register({
    name: 'conversation.input.dock', id: 'local-agent-worktrees', order: 25, locale: NS, inject: injectCollaboration,
  }, (props: Slot) => props.store ? <CollaborationDock key={props.store.instance} store={props.store} useSessionStatus={props.useSessionStatus} t={props.t}/>
    : sessions?.binding ? <LocalAgentActivityBadge {...props}/> : <LocalAgentWorktreeDock {...props}/>)), 'octopus: pending worktrees');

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
  ctx.effect(() => client.slots.inject('tool.call.toolview', () => client.slots.register({
    name: 'tool.call.toolview',
    key: 'local_agent_result',
    locale: NS,
  }, LocalAgentResultToolView)), 'octopus: local_agent_result toolview');
  ctx.effect(() => client.slots.inject('tool.call.toolview', () => client.slots.register({
    name: 'tool.call.toolview',
    key: 'local_agent_cancel',
    locale: NS,
  }, LocalAgentCancelToolView)), 'octopus: local_agent_cancel toolview');

  // Optional Session activity island source (keeps top status island synced with live local agent runs).
  (ctx as unknown as {
    inject(deps: string[], cb: (scope: Context) => void): void;
  }).inject(['sessionPanelActivities'], (scope) => {
    const activities = (scope as unknown as {
      sessionPanelActivities: {
        register(source: {
          id: string;
          title: () => string;
          order: number;
          observe: (sessionId: string) => ReturnType<typeof observeLocalAgentActivity>;
        }): () => void;
      };
    }).sessionPanelActivities;
    scope.effect(() => activities.register({
      id: 'local-agents',
      title: () => t('localAgentsPanelSectionTitle'),
      order: 220,
      observe: sessionId => observeLocalAgentActivity(sessionId, t, {
        store: () => stores(sessionId),
        subscribeBinding: subscribeBindings,
      }),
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
