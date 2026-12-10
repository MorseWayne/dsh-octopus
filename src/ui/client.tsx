import { OctopusWorkbench, ActiveRunsBadge, OctopusIcon, WorkbenchLauncher } from './OctopusWorkbench.tsx';
import type { WorkbenchSessions } from './workbench-grouping.ts';
import { bindOctopusLayout, openWorkbench, type OctopusLayout, type OctopusTab } from './octopus-navigation.ts';
import { apply as registerAgyConsole } from './agy/index.ts';
import * as React from 'react';
import type { Context } from '@deepseek-ai/cordis';
import { resolveActiveRegistry } from '../core/active-registry.ts';
import {
  BUILTIN_GROUPS, BUILTIN_IDS, BUILTIN_LIST, BUILTINS, isBuiltinId,
  type BuiltinGroupId, type BuiltinId,
} from '../core/categories.ts';
import {
  previewRecommendations, RECOMMENDATION_VERSION,
  type RecommendationPreview,
} from '../core/recommendations.ts';
import { DELEGATION_MODES, routingConfigFingerprint, type DelegationMode, type Target } from '../core/routing-policy.ts';
import { createCatalogReader } from './catalog-reader.ts';
import { indexCatalog } from './catalog-index.ts';
import { CategoryGroup } from './CategoryGroup.tsx';
import { CustomCategoryEditor } from './CustomCategoryEditor.tsx';
import { ProviderAvailability } from './ProviderAvailability.tsx';
import { GrantDiagnostics } from './GrantDiagnostics.tsx';
import type { InventoryReader } from './grant-diagnostics.ts';
import {
  MODEL_AUTHORIZATION_ENTRY, planModelGrant,
  type ModelAuthorizationForm,
} from './model-grants.ts';
import { OctopusSelect } from './OctopusSelect.tsx';
import { Icon, type ModelChoice } from './ModelPicker.tsx';
import { fieldKey, RouteRow, targetSummary, type FieldNode, type RegisterField } from './RouteRow.tsx';
import {
  RoutingEditor, routingDraftToConfig, routingSaveGrantRoutes, routingFormConfig,
  type BuiltinPreset, type CustomCategoryDraft, type CustomCategorySeed,
  type RoutingField, type RoutingForm, type RoutingFormValue, type RoutingIssueReason, type RoutingSection,
} from './routing-editor.ts';
import { NS, en, zh, type Translate } from './settings-copy.ts';
import { CapabilityAtlas } from './CapabilityAtlas.tsx';
import { checkActivationCatalog, possibleReviewer, type ProfileCatalog } from './activation-request.ts';
import { activationCatalogFeedback, activationFormBlock, activationSaveFeedback } from './activation-feedback.ts';
import { selectedModelPairs } from './pool-selection.ts';
import { CandidatePoolPanel } from './CandidatePoolPanel.tsx';
import { describeSelection } from './selection-status.ts';
import { TaskPreview } from './EvidencePanel.tsx';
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
import { SmartControls } from './SmartControls.tsx';
import { editorStyles } from './settings-styles.tsx';

const DELEGATION_COPY = {
  passive: { label: 'delegationPassive', note: 'delegationPassiveNote' },
  'specialist-first': { label: 'delegationSpecialistFirst', note: 'delegationSpecialistNote' },
  orchestrator: { label: 'delegationOrchestrator', note: 'delegationOrchestratorNote' },
} as const;

const GROUP_ORDER: readonly BuiltinGroupId[] = ['implementation', 'quality', 'analysis', 'general'];
const GROUP_ENTRIES: Readonly<Record<BuiltinGroupId, typeof BUILTIN_LIST>> = {
  implementation: BUILTIN_LIST.filter(entry => entry.group === 'implementation'),
  quality: BUILTIN_LIST.filter(entry => entry.group === 'quality'),
  analysis: BUILTIN_LIST.filter(entry => entry.group === 'analysis'),
  general: BUILTIN_LIST.filter(entry => entry.group === 'general'),
};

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

function DelegationSettings({ t, id, mode, strict, summary, onMode, onToggleStrict, compact = false }: {
  t: Translate; id: string; mode: DelegationMode; strict: boolean; summary: string;
  onMode(mode: DelegationMode): void; onToggleStrict(): void; compact?: boolean;
}) {
  const scope = mode !== 'passive';
  return <section className="dtr-section" aria-labelledby={`${id}-title`}>
    <h3 id={`${id}-title`}>{t('behaviorTitle')}</h3>
    <span id={`${id}-mode`} className="dtr-sr-only">{t('delegationMode')}</span>
    <div role="radiogroup" aria-labelledby={`${id}-mode`} aria-describedby={scope ? `${id}-scope` : undefined} className="dtr-mode-grid" onKeyDown={event => {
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
    {!compact && <p className="dtr-summary-bar" role="status"><Icon name="info" /><span>{summary}</span></p>}
    {!compact && scope && <p className="dtr-muted dtr-scope" id={`${id}-scope`}><Icon name="info" />{t('delegationScope')}</p>}
    {!compact && <div className="dtr-card dtr-toggle-row">
      <div><strong id={`${id}-switch`}>{t('enforceRouting')}</strong><p id={`${id}-switch-hint`} className="dtr-muted">{t('enforceHint')}</p></div>
      <button type="button" role="switch" aria-checked={strict} aria-labelledby={`${id}-switch`} aria-describedby={`${id}-switch-hint`} className="dtr-switch" onClick={onToggleStrict} />
    </div>}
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
    const inventoryReader = React.useSyncExternalStore(subscribeInventory, inventory);
    const state = React.useSyncExternalStore(editor.subscribe, editor.getSnapshot);
    const {catalog, busy:catalogBusy, error:catalogError, revisionPending, confirmedRevision} =
      React.useSyncExternalStore(directory.subscribe, directory.getSnapshot);
    const awaitingRevision = revisionPending || (confirmedRevision !== undefined && (host.revision === undefined || host.revision < confirmedRevision));
    const [overwrite, setOverwrite] = React.useState(false);
    const [scope, setScope] = React.useState<'all' | BuiltinGroupId>('all');
    const [preview, setPreview] = React.useState<{ value: RecommendationPreview; revision: number | undefined }>();
    const [previewError, setPreviewError] = React.useState<string>();
    const [focus, setFocus] = React.useState<string>();
    const fields = React.useRef(new Map<string, FieldNode>());
    const issueSummary = React.useRef<HTMLParagraphElement>(null);
    const previewButton = React.useRef<HTMLButtonElement>(null);
    const restorePreviewFocus = React.useRef(false);
    const instance = React.useId();
    const locale: 'en' | 'zh' = t('language') === 'zh' ? 'zh' : 'en';
    const draft = state.draft;

    const [tab, setTab] = React.useState<'routing'|'localAgents'|'atlas'>('routing');
    const editorTabs = ['routing','localAgents','atlas'] as const;
    const active = view ?? tab;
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
    const savedReviewed = host.value?.routing?.reviewed;
    const savedReviewer = savedReviewed?.reviewer ?? host.value?.routing?.smart?.reviewer;
    const disabled = hostDisabled || preview !== undefined || state.stale;
    const catalogReady = catalog !== undefined && !catalogBusy && catalogError === undefined;
    const catalogIndex = React.useMemo(() => indexCatalog(catalog), [catalog]);
    const catalogStatus = catalogBusy ? t('catalogLoading') : catalogError === undefined ? undefined : t('catalogError', { message: catalogError });
    const defaultSummary = draft && targetSummary(t, draft.defaultTarget, catalogIndex, catalogReady);

    let reviewerStatus: string | undefined;
    if (savedReviewer) {
      const provider = catalogIndex.get(savedReviewer.provider);
      if (!possibleReviewer(savedReviewer.provider)) reviewerStatus = t('reviewerUnsupported');
      else if (catalogReady && (!provider || (!provider.failed && !provider.models.has(savedReviewer.model)))) {
        reviewerStatus = t('reviewerMissing');
      } else if (savedReviewed && catalogReady) {
        reviewerStatus = activationCatalogFeedback(checkActivationCatalog(catalog, catalogReady), t);
      }
      reviewerStatus ??= t('reviewIdentityUnknown');
    }

    const activeSummaryText = React.useMemo(() => {
      if (!draft) return '';
      try {
        const registry = resolveActiveRegistry(routingDraftToConfig(draft));
        const builtinEnabled = registry.entries.filter(entry => entry.origin === 'builtin').length;
        const customEnabled = registry.entries.filter(entry => entry.origin === 'custom').length;
        const proactive = registry.entries.filter(entry => entry.proactive).length;
        return t('activeSummary', {
          builtinEnabled, builtinTotal: BUILTIN_IDS.length,
          customEnabled, customTotal: draft.custom.length, proactive,
        });
      } catch {
        const builtinEnabled = BUILTIN_IDS.filter(id => draft.builtins[id].enabled).length;
        const customEnabled = draft.custom.filter(entry => entry.enabled).length;
        const proactive = BUILTIN_IDS.filter(id => draft.builtins[id].enabled && BUILTINS[id].proactive).length
          + draft.custom.filter(entry => entry.enabled && entry.proactive).length;
        return t('activeSummary', {
          builtinEnabled, builtinTotal: BUILTIN_IDS.length,
          customEnabled, customTotal: draft.custom.length, proactive,
        });
      }
    }, [draft, t]);

    React.useLayoutEffect(() => {
      if (!focus) return;
      const field = fields.current.get(focus);
      const target = field && !field.matches(':disabled') ? field : issueSummary.current;
      if (target) {
        let details = target.closest('details');
        while (details) {
          details.open = true;
          details = details.parentElement?.closest('details') ?? null;
        }
        target.scrollIntoView({ block: 'nearest' });
        target.focus({ preventScroll: true });
      }
      setFocus(undefined);
    }, [focus, state.issue, draft]);

    React.useLayoutEffect(() => {
      if (!preview && restorePreviewFocus.current) {
        restorePreviewFocus.current = false;
        if (previewButton.current?.matches(':enabled')) previewButton.current.focus({ preventScroll: true });
      }
    }, [preview]);

    const registerField = React.useCallback<RegisterField>((section, field, node) => {
      const key = fieldKey(section, field);
      if (node) fields.current.set(key, node); else fields.current.delete(key);
    }, []);
    const registerHistory = React.useCallback((node: HTMLInputElement | null) => registerField('default', 'historyLimit', node), [registerField]);
    const revision = state.revision;

    const chooseModel = React.useCallback((section: RoutingSection, choice: ModelChoice) => {
      if (choice.mode === 'default') {
        if (section !== 'default') editor.setCategoryMode(section, 'default', revision);
      } else if (choice.mode === 'inherit') {
        editor.setNativeModelMode(section, 'inherit', revision);
      } else {
        editor.setNativeModelMode(section, 'explicit', revision, { provider: choice.provider, model: choice.id });
      }
    }, [editor, revision]);

    const chooseEffort = React.useCallback((section: RoutingSection, provider: string, model: string, effort: string) => {
      editor.setSectionEffort(section, provider, model, effort, revision);
    }, [editor, revision]);

    const toggleBuiltin = React.useCallback((id: BuiltinId, enabled: boolean) => {
      editor.setBuiltinEnabled(id, enabled, revision);
    }, [editor, revision]);

    const applyPreset = React.useCallback((preset: BuiltinPreset) => {
      editor.applyBuiltinPreset(preset, revision);
    }, [editor, revision]);

    const addCustom = React.useCallback((seed?: CustomCategorySeed) => editor.addCustomCategory(seed, revision), [editor, revision]);
    const updateCustom = React.useCallback(
      (id: string, patch: Partial<Pick<CustomCategoryDraft, 'id' | 'name' | 'purpose' | 'avoid' | 'enabled' | 'proactive'>>) => {
        editor.updateCustomCategory(id, patch, revision);
      },
      [editor, revision],
    );
    const removeCustom = React.useCallback((id: string) => editor.removeCustomCategory(id, revision), [editor, revision]);

    const save = (): void => {
      const latest = directory.getSnapshot();
      const currentRevision = form.getSnapshot().revision;
      if (latest.revisionPending || (latest.confirmedRevision !== undefined &&
          (currentRevision === undefined || currentRevision < latest.confirmedRevision))) return;
      void editor.save({ ...(latest.catalog ? {catalog:latest.catalog} : {}), catalogReady: !!latest.catalog && !latest.busy && latest.error === undefined }).then(() => {
        const issue = editor.getSnapshot().issue;
        if (issue) setFocus(fieldKey(issue.section, issue.field));
      });
    };
    const makePreview = (): void => {
      if (!draft || !catalog || !catalogReady) return;
      try {
        setPreview({
          value: previewRecommendations(routingDraftToConfig(draft), catalog, {
            overwrite,
            ...(scope === 'all' ? {} : { group: scope }),
          }),
          revision,
        });
        setPreviewError(undefined);
      } catch (error) { setPreviewError(error instanceof Error ? error.message : String(error)); }
    };
    const closePreview = (): void => { restorePreviewFocus.current = true; setPreview(undefined); };
    const previewStale = preview !== undefined && (preview.revision !== host.revision || preview.revision !== revision);
    const status = needsGrant ? 'needsGrant' : state.dirty ? 'dirty' : state.notice ?? 'current';
    const historyInvalid = state.issue?.section === 'default' && state.issue.field === 'historyLimit';
    const catalogPartial = catalog?.failures.length
      ? t('catalogPartial', { message: catalog.failures.map(failure => `${failure.name}: ${failure.message}`).join('; ') })
      : undefined;

    const issueSectionName = (section: RoutingSection): string => {
      if (section === 'default') return t('defaults');
      if (isBuiltinId(section)) return BUILTINS[section][locale].name;
      return draft?.custom.find(entry => entry.id === section)?.name || section;
    };

    const defaultExplicit = draft?.defaultTarget.mode === 'explicit' ? draft.defaultTarget : undefined;

    const evidenceProps={t,catalog:catalogIndex,ready:catalogReady,grants:grantSnapshot,priority:draft?.reviewed?.priority??draft?.preference??'balanced' as const,policy:draft?.reviewed,candidatePool:draft?.candidatePool,smart:!!draft?.smart};
    const smartActive = !!draft?.smart;
    const showFixedSection = !draft?.reviewed?.useAutomaticPool;
    const missingReviewer = !!draft?.smart && !draft.smart.reviewer;
    const reviewerInvalid = state.issue?.section === 'default' && state.issue.field === 'reviewer';
    const formBlock = activationFormBlock(host, {saving:state.saving,stale:state.stale,previewOpen:preview!==undefined,staged:false});
    const modeChange = !!draft && (JSON.stringify(host.value?.routing?.smart)!==JSON.stringify(draft.smart) || (!!savedReviewed !== !!draft.reviewed));
    const activationFailure = modeChange ? activationSaveFeedback(state.error?.kind,revision,host.revision,'mode') : undefined;
    const savedSelection = React.useMemo(() => {
      if (host.status !== 'ready' || !host.value) return;
      try { return describeSelection(routingFormConfig(host.value)); } catch { return; }
    }, [host.status, host.value]);
    const draftSelection = React.useMemo(() => {
      if (!draft || !state.dirty) return;
      try { return describeSelection(routingDraftToConfig(draft)); } catch { return; }
    }, [draft,state.dirty]);
    const activeFixedCount = React.useMemo(() => {
      if (!draft) return 0;
      let count = 0;
      for (const id of BUILTIN_IDS) {
        if (draft.builtins[id].enabled && draft.builtins[id].binding.mode !== 'default') count++;
      }
      for (const entry of draft.custom) {
        if (entry.enabled && entry.binding.mode !== 'default') count++;
      }
      return count;
    }, [draft]);
    const saveBar = draft && (!view || state.dirty || needsGrant || state.stale || state.issue || state.error || state.saving || state.notice === 'saved') && (<footer className="dtr-footer">
        <div className="dtr-footer-meta">
          <span className="dtr-status dtr-muted" data-status={missingReviewer ? 'dirty' : status} role="status">
            {missingReviewer ? t('smartReviewerNone') : t(status)}
          </span>
          {draft.smart && draft.candidatePool?.length === 0 && <span className="dtr-footer-warn">{t('poolEmpty')}</span>}
          {grantPlan?.kind === 'write' && grantSnapshot.value?.enabled === false && <span className="dtr-footer-warn">{t('enableModelGrants')}</span>}
          {state.error?.kind === 'grantFailed' && needsGrant && <span role="alert" className="dtr-error">{t('grantFailed')}</span>}
          {grantProblem && <button type="button" onClick={() => document.getElementById(`dtr-${instance}-grants`)?.focus()}>{t('showGrantProblem')}</button>}
          {awaitingRevision && <span className="dtr-muted" role="status">{t('checkingConnection')}</span>}
        </div>
        <div className="dtr-inline dtr-footer-actions">
          <button type="button" disabled={state.saving || preview !== undefined || (!state.dirty && !state.stale)}
            onClick={() => { setPreviewError(undefined); editor.discard(); }}>{t(state.stale ? 'reload' : 'discardChanges')}</button>
          <button type="button" className="dtr-primary" disabled={hostDisabled || preview!==undefined || !!grantProblem || (!state.dirty && !needsGrant) || state.stale}
            onClick={save}>{t(state.saving?'saving':!state.dirty&&needsGrant?'repair':'save')}</button>
        </div>
      </footer>);
    const feedbackAndSave = <>
      <div className="dtr-feedback" aria-live="polite">
        {state.stale && <p className="dtr-muted dtr-warning">{t('stale')}</p>}
        {state.issue && <p ref={issueSummary} tabIndex={-1} id={`dtr-${instance}-issue`} role="alert" className="dtr-error">
          {issueSectionName(state.issue.section)} · {fieldLabel(t, state.issue.field)}: {state.issue.detail ?? reasonLabel(t, state.issue.reason)}
        </p>}
        {previewError && <p role="alert" className="dtr-error">{t('validationError', { message: previewError })}</p>}
        {grantProblem && <GrantDiagnostics id={`dtr-${instance}-grants`} key={grantProblem} problem={grantProblem} locale={locale} inventory={inventory} recheck={recheck} dirty={state.dirty} openBundle={navigation ? openBundle : undefined} />}
        {state.error && state.error.kind !== 'grantUnavailable' && state.error.kind !== 'grantReadOnly' && state.error.kind !== 'grantFailed' && <p role="alert" className="dtr-error">
          {state.error.kind === 'smartReviewerUnavailable' ? t('smartReviewerUnavailable') : activationFailure ? t(activationFailure)
            : state.error.kind === 'refused' ? t('refused')
              : state.error.kind === 'previewChanged' ? t('previewChanged')
                : t(state.error.kind === 'validation' ? 'validationError' : 'transportError', { message: state.error.detail })}
        </p>}
      </div>

      {saveBar}
    </>;
    return <div className="dtr-editor" aria-busy={state.saving}>
      {editorStyles}
      {!view && <div className="dtr-topbar">
        <div className="dtr-tabs" role="tablist" aria-label={t('title')} onKeyDown={e=>{
          const order: readonly (typeof tab)[] = editorTabs;
          const keys=['ArrowLeft','ArrowRight','Home','End']; if(!keys.includes(e.key)) return;
          e.preventDefault();
          const idx = order.indexOf(tab);
          const next = e.key==='Home' ? order[0]! : e.key==='End' ? order[order.length - 1]!
            : order[(idx + (e.key==='ArrowRight' ? 1 : -1) + order.length) % order.length]!;
          setTab(next); document.getElementById(`${instance}-${next}-tab`)?.focus();
        }}>
          {editorTabs.map(key=>(
            <button type="button" role="tab" key={key} aria-selected={tab===key} tabIndex={tab===key?0:-1}
              id={`${instance}-${key}-tab`} aria-controls={`${instance}-${key}-pane`} onClick={()=>setTab(key)}>
              {key==='atlas'?t('modelLibrary'):key==='localAgents'?t('tabLocalAgents'):t('tabRouting')}
            </button>
          ))}
        </div>
        <div className="dtr-policy-status" role="status">
          <span className="dtr-status-dot" data-active={host.value?.routing?.smart ? (host.value.routing.smart.reviewer ? 'true' : 'warn') : savedReviewed ? 'true' : 'false'} aria-hidden="true" />
          <strong>{savedSelection ? t(savedSelection.mode) : t(state.saving ? 'saving' : 'selectionUnknown')}</strong>
          {savedReviewer && <span className="dtr-status-chip">{t('savedReviewer')}: {savedReviewer.model}</span>}
          {savedSelection && host.value?.routing?.smart && (
            <span className="dtr-status-chip">{t('poolCount',{count:selectedModelPairs(host.value.routing.candidatePool ?? []).length})}</span>
          )}
          {savedSelection && savedSelection.count > 0 && (
            <span className="dtr-status-chip">{t(savedSelection.bindings, {count:savedSelection.count})}</span>
          )}
          {savedReviewed && <span className="dtr-status-chip">{t('legacyMode')}</span>}
          {draftSelection && savedSelection && draftSelection.mode !== savedSelection.mode && (
            <span className="dtr-status-chip dtr-status-chip-warn">{t('draftSelection', {mode:t(draftSelection.mode)})}</span>
          )}
        </div>
      </div>}

      <section role="tabpanel" id={`${instance}-atlas-pane`} aria-labelledby={`${instance}-atlas-tab`} hidden={active!=='atlas'}>{active==='atlas'&&<CapabilityAtlas t={t} catalog={catalogIndex} ready={catalogReady}/>}</section>
      <section role="tabpanel" id={`${instance}-localAgents-pane`} aria-labelledby={view ? undefined : `${instance}-localAgents-tab`} aria-label={view ? t('octopusAgents') : undefined} hidden={active!=='localAgents' && active!=='agents'}>
        {(active==='localAgents' || active==='agents') && draft && <LocalAgentsPanel
          savedAgents={host.value?.routing?.localAgents} view={view === 'agents' ? 'agents' : 'all'}
          t={t} locale={locale} draft={draft} disabled={disabled} instance={instance}
          onChange={localAgents => editor.edit({ ...draft, localAgents }, revision)}
        />}
        {(active==='localAgents' || active==='agents') && feedbackAndSave}
      </section>
      {active === 'basics' && draft && <>
        <LocalAgentsPanel savedAgents={host.value?.routing?.localAgents} view="basics" t={t} locale={locale} draft={draft} disabled={disabled} instance={instance}
          onChange={localAgents => editor.edit({ ...draft, localAgents }, revision)} />
        <fieldset disabled={disabled}><DelegationSettings compact t={t} id={`dtr-${instance}-behavior`} mode={draft.behavior.delegationMode} strict={draft.behavior.strict} summary={activeSummaryText} onMode={delegationMode=>editor.editBehavior({delegationMode},revision)} onToggleStrict={()=>editor.editBehavior({strict:!draft.behavior.strict},revision)}/></fieldset>
        <SmartControls key={`${revision}:${savedReviewed?.reviewer.model??''}`} t={t} draft={draft} catalog={catalogIndex} catalogReady={catalogReady} catalogBusy={catalogBusy}
          formBlock={formBlock} reviewerInvalid={reviewerInvalid} reviewerIssueId={reviewerInvalid ? `dtr-${instance}-issue` : undefined}
          registerField={registerField} onEdit={d=>editor.edit(d,revision)} />
        <p className="dtr-quick-footer">{t('quickRoutingHint')} <button type="button" className="dtr-link" onClick={() => openWorkbench('routing')}>{t('octopusRouting')} →</button></p>
        {feedbackAndSave}
      </>}
      <section role="tabpanel" id={`${instance}-routing-pane`} aria-labelledby={view ? undefined : `${instance}-routing-tab`} aria-label={view ? t('octopusRouting') : undefined} hidden={active!=='routing'}>
      {(host.status !== 'ready' || !host.writable || reviewerStatus) && <div className="dtr-host-notices">
        {host.status === 'loading' && <p role="status" className="dtr-muted">{t('loading')}</p>}
        {host.status === 'unavailable' && <p role="status" className="dtr-muted">{t('unavailable')}</p>}
        {host.status === 'ready' && !host.writable && <p className="dtr-muted dtr-warning" role="status">{t('readOnly')}</p>}
        {reviewerStatus && savedReviewer && reviewerStatus !== t('reviewIdentityUnknown') && <p className="dtr-muted dtr-warning" role="status">{reviewerStatus}</p>}
      </div>}

      {draft && <>
        {view === 'routing' && <>
          <LocalAgentsPanel savedAgents={host.value?.routing?.localAgents} view="routing" t={t} locale={locale} draft={draft} disabled={disabled} instance={instance}
            onChange={localAgents => editor.edit({ ...draft, localAgents }, revision)} />
          <section className="dtr-section"><h3>{t('quickDshPoolTitle')}</h3><p className="dtr-muted">{t('quickDshPoolScope')}</p>
            {(draft.smart || draft.reviewed) && <CandidatePoolPanel t={t} catalog={catalogIndex} ready={catalogReady} busy={catalogBusy} onRetry={directory.retry} grants={grantSnapshot} selection={draft.candidatePool} disabled={disabled}
              onChange={selection => { const {candidatePool: _pool, ...rest} = draft; editor.edit(selection === undefined ? rest : {...rest, candidatePool: selection}, revision); }}/>}</section>
        </>}
        {catalogReady && <ProviderAvailability draft={draft} catalog={catalogIndex} reader={inventoryReader} t={t}/>}
        {!view && <SmartControls
          key={`${revision}:${savedReviewed?.reviewer.model??''}`}
          t={t} draft={draft} catalog={catalogIndex} catalogReady={catalogReady} catalogBusy={catalogBusy}
          formBlock={formBlock} reviewerInvalid={reviewerInvalid}
          reviewerIssueId={reviewerInvalid ? `dtr-${instance}-issue` : undefined}
          registerField={registerField}
          onEdit={d=>editor.edit(d,revision)}
        >
          {(draft.smart || draft.reviewed) && <CandidatePoolPanel t={t} catalog={catalogIndex} ready={catalogReady} busy={catalogBusy} onRetry={directory.retry} grants={grantSnapshot} selection={draft.candidatePool} disabled={disabled}
            onChange={selection => { const {candidatePool: _pool, ...rest} = draft; editor.edit(selection === undefined ? rest : {...rest, candidatePool: selection}, revision); }}/>}
          {(draft.smart || draft.reviewed) && <details className="dtr-try-fold">
            <summary>{t('sampleTask')}</summary>
            <TaskPreview {...evidenceProps} enabledCategories={BUILTIN_IDS.filter(id=>draft.builtins[id].enabled)}/>
          </details>}
        </SmartControls>}

        {showFixedSection && <section className="dtr-section dtr-fixed-panel" aria-labelledby={`dtr-${instance}-fixed-title`}>
          <div className="dtr-section-head">
            <div className="dtr-inline">
              <h3 id={`dtr-${instance}-fixed-title`}>{t(view === 'routing' ? 'quickBindings' : 'selectionFixed')}</h3>
              {activeFixedCount > 0 && <span className="dtr-pill dtr-pill-brand">{t('fixedCount', { count: activeFixedCount })}</span>}
            </div>
            <p className="dtr-muted">{t(smartActive ? 'fixedRulesCoexistHint' : 'fixedRulesOnlyHint')}</p>
          </div>

          {!view && <fieldset disabled={disabled}><DelegationSettings t={t} id={`dtr-${instance}-behavior`} mode={draft.behavior.delegationMode} strict={draft.behavior.strict} summary={activeSummaryText} onMode={delegationMode=>editor.editBehavior({delegationMode},revision)} onToggleStrict={()=>editor.editBehavior({strict:!draft.behavior.strict},revision)}/></fieldset>}

          <section className="dtr-section dtr-routing-list" aria-labelledby={`dtr-${instance}-routing`}>
            <div className="dtr-section-subhead">
              <h3 id={`dtr-${instance}-routing`}>{t('routingTitle')}</h3>
            </div>
            <fieldset disabled={disabled}>
              <RouteRow
                t={t} section="default" name={t('defaults')} purpose={t('defaultPurpose')} instance={instance}
                catalog={catalogIndex} catalogReady={catalogReady} catalogStatus={catalogStatus}
                provider={defaultExplicit?.provider} model={defaultExplicit?.model} effort={defaultExplicit?.reasoningEffort}
                followsDefault={false} defaultSummary={undefined} disabled={disabled} smartActive={smartActive}
                issueField={state.issue?.section === 'default' ? state.issue.field : undefined}
                registerField={registerField} onModel={chooseModel} onEffort={chooseEffort}
              />
            </fieldset>

            <fieldset disabled={disabled}>
              <div className="dtr-inline dtr-toolbar">
                <div className="dtr-inline dtr-preset-bar">
                  <span className="dtr-muted">{t('presetLabel')}</span>
                  <button type="button" onClick={() => applyPreset('all')}>{t('presetAll', { count: BUILTIN_IDS.length })}</button>
                  <button type="button" onClick={() => applyPreset('classic7')}>{t('presetClassic7')}</button>
                </div>
                <div className="dtr-inline dtr-toolset">
                  <OctopusSelect
                    aria-label={t('recommendationScope')}
                    className="dtr-scope-select"
                    variant="inline"
                    searchable={false}
                    disabled={disabled}
                    value={scope}
                    onChange={next => setScope(next as 'all' | BuiltinGroupId)}
                    options={[
                      { value: 'all', label: t('scopeAll') },
                      ...GROUP_ORDER.map(groupId => ({ value: groupId, label: BUILTIN_GROUPS[groupId][locale] })),
                    ]}
                  />
                  <button type="button" ref={previewButton} disabled={!catalogReady || state.stale} onClick={makePreview}
                    aria-describedby={`dtr-${instance}-recommendation-help`}>{t('recommendations')}</button>
                  <span id={`dtr-${instance}-recommendation-help`} className="dtr-sr-only">{t('recommendationHint', { version: RECOMMENDATION_VERSION })}</span>
                  <label className="dtr-inline dtr-check dtr-muted">
                    <input type="checkbox" checked={overwrite} onChange={event => setOverwrite(event.currentTarget.checked)} />
                    {t('overwrite')}
                  </label>
                </div>
                {(catalogBusy || catalogError !== undefined || catalogPartial) && <div className="dtr-inline dtr-catalog-status">
                  <p className={`dtr-muted${catalogBusy ? '' : ' dtr-warning'}`} role="status">{catalogStatus ?? catalogPartial}</p>
                  {!catalogBusy && <button type="button" onClick={directory.retry}>{t('retry')}</button>}
                </div>}
              </div>
              <p className="dtr-muted dtr-preset-note">{t('presetHint')}</p>
            </fieldset>

            {preview && <section className="dtr-card dtr-note" aria-labelledby={`dtr-${instance}-preview-title`}>
              <h4 id={`dtr-${instance}-preview-title`}>{t('previewTitle')}</h4>
              <p className="dtr-muted">{t('previewHint')}</p>
              <p className="dtr-muted">{t('recommendationHint', { version: RECOMMENDATION_VERSION })}</p>
              {preview.value.changes.length ? <ul className="dtr-preview-list">{preview.value.changes.map(change => <li key={change.category}>
                <strong>{BUILTINS[change.category][locale].name}</strong>
                <div className="dtr-inline dtr-diff">
                  <span className="dtr-pill">
                    <span className="dtr-sr-only">{t('before')} </span>
                    {change.before.mode === 'default' ? `${t('useDefault')} · ${defaultSummary}` : previewTarget(change.before, t)}
                  </span>
                  <Icon name="arrow" />
                  <span className="dtr-pill dtr-pill-brand">
                    <span className="dtr-sr-only">{t('after')} </span>
                    {previewTarget(change.after, t)}
                  </span>
                </div>
              </li>)}</ul> : <p>{t('noChanges')}</p>}
              {previewStale && <p className="dtr-muted dtr-warning" role="status">{t('previewChanged')}</p>}
              <p className="dtr-muted">
                {t('preserved', { count: preview.value.preserved.length })} · {t('unmatched', { count: preview.value.unavailable.length })} · {t('skippedDisabled', { count: preview.value.skippedDisabled.length })}
              </p>
              <div className="dtr-inline">
                <button type="button" autoFocus onClick={closePreview}>{t('cancelPreview')}</button>
                <button type="button" className="dtr-primary" disabled={hostDisabled || state.stale || preview.value.changes.length === 0 || previewStale}
                  onClick={() => { if (editor.applyRecommendations(preview.value, preview.revision)) closePreview(); }}>{t('applyPreview')}</button>
              </div>
            </section>}

            <fieldset disabled={disabled}>
              <div className="dtr-groups-stack">
                {GROUP_ORDER.map(groupId => <CategoryGroup
                  key={groupId} t={t} locale={locale} groupId={groupId} entries={GROUP_ENTRIES[groupId]}
                  draftBuiltins={draft.builtins} instance={instance}
                  catalog={catalogIndex} catalogReady={catalogReady} catalogStatus={catalogStatus}
                  defaultSummary={defaultSummary} disabled={disabled} smartActive={smartActive} compactDefaults={view === 'routing'} issue={state.issue}
                  registerField={registerField} onToggleEnabled={toggleBuiltin} onModel={chooseModel} onEffort={chooseEffort}
                />)}
                <CustomCategoryEditor
                  t={t} locale={locale} custom={draft.custom} instance={instance}
                  catalog={catalogIndex} catalogReady={catalogReady} catalogStatus={catalogStatus}
                  defaultSummary={defaultSummary} disabled={disabled} smartActive={smartActive} issue={state.issue}
                  registerField={registerField} onAdd={addCustom} onUpdate={updateCustom} onRemove={removeCustom}
                  onModel={chooseModel} onEffort={chooseEffort}
                />
              </div>
            </fieldset>
          </section>
        </section>}

        {view === 'routing' && <>
          <details className="dtr-section dtr-advanced"><summary>{t('quickSimulation')}</summary>{simulator}</details>
          <details className="dtr-section dtr-advanced"><summary>{t('quickAtlas')}</summary><CapabilityAtlas t={t} catalog={catalogIndex} ready={catalogReady}/></details>
        </>}
        <details className="dtr-section dtr-card dtr-advanced"><summary>{t(view ? 'quickAdvanced' : 'advanced')}</summary>
          <div className="dtr-advanced-body">
            {!showFixedSection && <>
              <fieldset className="dtr-category-choices" disabled={disabled}><legend>{t('categoryControls')}</legend><p className="dtr-muted">{locale==='zh'?'两种选模方式共用。沿用现有类别即可，不必为智能选模重新勾选。':'Both modes share these categories. There is no need to select them again for smart routing.'}</p><div className="dtr-inline">{BUILTIN_LIST.map(b=><label className="dtr-check dtr-check-line" key={b.id}><input type="checkbox" checked={draft.builtins[b.id].enabled} onChange={e=>toggleBuiltin(b.id,e.currentTarget.checked)}/><span>{b[locale].name}</span></label>)}</div></fieldset>
              <CustomCategoryEditor hideTargets t={t} locale={locale} custom={draft.custom} instance={instance} catalog={catalogIndex} catalogReady={catalogReady} catalogStatus={catalogStatus} defaultSummary={defaultSummary} disabled={disabled} issue={state.issue} registerField={registerField} onAdd={addCustom} onUpdate={updateCustom} onRemove={removeCustom} onModel={chooseModel} onEffort={chooseEffort}/>
            </>}
            <div className="dtr-inline">
              <button type="button" disabled={catalogBusy} onClick={directory.retry}>{t('checkAgain')}</button>
            </div>
            {view === 'routing' && <div className="dtr-toggle-row">
              <div><strong id={`dtr-${instance}-strict`}>{t('enforceRouting')}</strong><p className="dtr-muted">{t('enforceHint')}</p></div>
              <button type="button" role="switch" aria-checked={draft.behavior.strict} aria-labelledby={`dtr-${instance}-strict`} className="dtr-switch" disabled={disabled} onClick={() => editor.editBehavior({ strict: !draft.behavior.strict }, revision)} />
            </div>}
            {(showFixedSection || view === 'routing') && <div className="dtr-toggle-row">
              <div>
                <strong id={`dtr-${instance}-guidance`}>{t('guidanceToggle')}</strong>
                <p id={`dtr-${instance}-guidance-hint`} className="dtr-muted">{t('guidanceHint')}</p>
              </div>
              <button type="button" role="switch" aria-checked={draft.behavior.guidance}
                aria-labelledby={`dtr-${instance}-guidance`} aria-describedby={`dtr-${instance}-guidance-hint`}
                className="dtr-switch" disabled={disabled}
                onClick={() => editor.editBehavior({ guidance: !draft.behavior.guidance }, revision)} />
            </div>}
            <label className="dtr-field dtr-history">{t('historyLimit')}
              <input ref={registerHistory} id={`dtr-${instance}-history`} aria-invalid={historyInvalid || undefined}
                aria-describedby={historyInvalid ? `dtr-${instance}-issue` : undefined}
                type="number" min={1} max={1000} step={1} disabled={disabled} value={draft.historyLimit}
                onChange={event => editor.edit({ ...draft, historyLimit: event.currentTarget.value }, revision)} />
            </label>
          </div>
        </details>
      </>}

        {active==='routing' && feedbackAndSave}
      </section>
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

function previewTarget(target: Target, t: Translate): string {
  if (target.mode === 'inherit') return t('inherit');
  return `${target.provider} / ${target.model}${target.reasoningEffort ? ` · ${t('effort')}: ${target.reasoningEffort}` : ''}`;
}
