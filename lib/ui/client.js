import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { OctopusWorkbench, ActiveRunsBadge, OctopusIcon, WorkbenchLauncher } from "./OctopusWorkbench.js";
import { bindOctopusLayout, openWorkbench } from "./octopus-navigation.js";
import { apply as registerAgyConsole } from "./agy/index.js";
import * as React from 'react';
import { resolveActiveRegistry } from "../core/active-registry.js";
import { BUILTIN_GROUPS, BUILTIN_IDS, BUILTIN_LIST, BUILTINS, isBuiltinId, } from "../core/categories.js";
import { previewRecommendations, RECOMMENDATION_VERSION, } from "../core/recommendations.js";
import { DELEGATION_MODES, routingConfigFingerprint } from "../core/routing-policy.js";
import { createCatalogReader } from "./catalog-reader.js";
import { indexCatalog } from "./catalog-index.js";
import { CategoryGroup } from "./CategoryGroup.js";
import { CustomCategoryEditor } from "./CustomCategoryEditor.js";
import { ProviderAvailability } from "./ProviderAvailability.js";
import { GrantDiagnostics } from "./GrantDiagnostics.js";
import { MODEL_AUTHORIZATION_ENTRY, planModelGrant, } from "./model-grants.js";
import { OctopusSelect } from "./OctopusSelect.js";
import { Icon } from "./ModelPicker.js";
import { fieldKey, RouteRow, targetSummary } from "./RouteRow.js";
import { RoutingEditor, routingDraftToConfig, routingSaveGrantRoutes, routingFormConfig, } from "./routing-editor.js";
import { NS, en, zh } from "./settings-copy.js";
import { CapabilityAtlas } from "./CapabilityAtlas.js";
import { checkActivationCatalog, possibleReviewer } from "./activation-request.js";
import { activationCatalogFeedback, activationFormBlock, activationSaveFeedback } from "./activation-feedback.js";
import { selectedModelPairs } from "./pool-selection.js";
import { CandidatePoolPanel } from "./CandidatePoolPanel.js";
import { describeSelection } from "./selection-status.js";
import { TaskPreview } from "./EvidencePanel.js";
import { LocalAgentsPanel } from "./LocalAgentsPanel.js";
import { LocalAgentActivityBadge, LocalAgentActivitySection } from "./LocalAgentActivitySection.js";
import { LocalAgentSessionTabTitle, LocalAgentSessionView } from "./LocalAgentSessionView.js";
import { LocalAgentWorktreeDock } from "./LocalAgentWorktreeDock.js";
import { LocalAgentDelegateToolView, LocalAgentStatusToolView, LocalAgentWorktreeToolView } from "./LocalAgentToolViews.js";
import { LOCAL_AGENT_RUN_ADDRESS_PREFIX, LOCAL_AGENT_RUN_TAB_ID, LOCAL_AGENT_RUN_TAB_KIND, localAgentRunAddress, observeLocalAgentRunsList, parseLocalAgentRunAddress, registerLocalAgentSidebarOpener, } from "./local-agent-runs-client.js";
import { isLocalAgentRunLive } from "../core/local-agent-runs.js";
import { SmartControls } from "./SmartControls.js";
import { editorStyles } from "./settings-styles.js";
const DELEGATION_COPY = {
    passive: { label: 'delegationPassive', note: 'delegationPassiveNote' },
    'specialist-first': { label: 'delegationSpecialistFirst', note: 'delegationSpecialistNote' },
    orchestrator: { label: 'delegationOrchestrator', note: 'delegationOrchestratorNote' },
};
const GROUP_ORDER = ['implementation', 'quality', 'analysis', 'general'];
const GROUP_ENTRIES = {
    implementation: BUILTIN_LIST.filter(entry => entry.group === 'implementation'),
    quality: BUILTIN_LIST.filter(entry => entry.group === 'quality'),
    analysis: BUILTIN_LIST.filter(entry => entry.group === 'analysis'),
    general: BUILTIN_LIST.filter(entry => entry.group === 'general'),
};
function fieldLabel(t, field) {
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
function reasonLabel(t, reason) {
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
function DelegationSettings({ t, id, mode, strict, summary, onMode, onToggleStrict, compact = false }) {
    const scope = mode !== 'passive';
    return _jsxs("section", { className: "dtr-section", "aria-labelledby": `${id}-title`, children: [_jsx("h3", { id: `${id}-title`, children: t('behaviorTitle') }), _jsx("span", { id: `${id}-mode`, className: "dtr-sr-only", children: t('delegationMode') }), _jsx("div", { role: "radiogroup", "aria-labelledby": `${id}-mode`, "aria-describedby": scope ? `${id}-scope` : undefined, className: "dtr-mode-grid", onKeyDown: event => {
                    if (event.nativeEvent.isComposing)
                        return;
                    const index = DELEGATION_MODES.indexOf(mode);
                    const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
                    const step = event.key === 'ArrowDown' || event.key === (rtl ? 'ArrowLeft' : 'ArrowRight') ? 1
                        : event.key === 'ArrowUp' || event.key === (rtl ? 'ArrowRight' : 'ArrowLeft') ? -1 : 0;
                    const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? DELEGATION_MODES.length - 1
                        : step !== 0 ? (index + step + DELEGATION_MODES.length) % DELEGATION_MODES.length : -1;
                    const next = DELEGATION_MODES[nextIndex];
                    if (next === undefined)
                        return;
                    event.preventDefault();
                    onMode(next);
                    event.currentTarget.querySelectorAll('[role="radio"]')[nextIndex]?.focus();
                }, children: DELEGATION_MODES.map(option => {
                    const active = mode === option;
                    const label = `${id}-${option}`;
                    return _jsxs("button", { type: "button", role: "radio", "aria-checked": active, "aria-labelledby": label, "aria-describedby": `${label}-note`, tabIndex: active ? 0 : -1, className: "dtr-mode", onClick: () => { if (!active)
                            onMode(option); }, children: [_jsx("span", { className: "dtr-mode-icon", children: _jsx(Icon, { name: option }) }), active && _jsx("span", { className: "dtr-mode-check", children: _jsx(Icon, { name: "check" }) }), _jsx("span", { className: "dtr-mode-title", id: label, children: t(DELEGATION_COPY[option].label) }), _jsx("span", { className: "dtr-mode-copy", id: `${label}-note`, children: t(DELEGATION_COPY[option].note) })] }, option);
                }) }), !compact && _jsxs("p", { className: "dtr-summary-bar", role: "status", children: [_jsx(Icon, { name: "info" }), _jsx("span", { children: summary })] }), !compact && scope && _jsxs("p", { className: "dtr-muted dtr-scope", id: `${id}-scope`, children: [_jsx(Icon, { name: "info" }), t('delegationScope')] }), !compact && _jsxs("div", { className: "dtr-card dtr-toggle-row", children: [_jsxs("div", { children: [_jsx("strong", { id: `${id}-switch`, children: t('enforceRouting') }), _jsx("p", { id: `${id}-switch-hint`, className: "dtr-muted", children: t('enforceHint') })] }), _jsx("button", { type: "button", role: "switch", "aria-checked": strict, "aria-labelledby": `${id}-switch`, "aria-describedby": `${id}-switch-hint`, className: "dtr-switch", onClick: onToggleStrict })] })] });
}
export const inject = ['slots', 'locale', 'configForms', 'remote', 'remote.models'];
export function apply(ctx) {
    registerAgyConsole(ctx);
    const client = ctx;
    ctx.effect(() => client.locale.register(NS, { en, zh }), 'team-router: editor dictionaries');
    const form = client.configForms.get('team-router');
    const grants = client.configForms.get(MODEL_AUTHORIZATION_ENTRY);
    let reader;
    const inventory = () => reader;
    const readerListeners = new Set();
    const subscribeInventory = (listener) => {
        readerListeners.add(listener);
        return () => { readerListeners.delete(listener); };
    };
    const setReader = (value) => {
        reader = value;
        for (const listener of readerListeners)
            listener();
    };
    const optional = ctx;
    let sessionList;
    const sessionListeners = new Set();
    const notifySessions = () => { for (const listener of sessionListeners)
        listener(); };
    const subscribeSessions = (listener) => { sessionListeners.add(listener); return () => { sessionListeners.delete(listener); }; };
    optional.inject(['sessions'], child => {
        const list = child.sessions?.list;
        if (!list || typeof list.getSnapshot !== 'function' || typeof list.subscribe !== 'function')
            return;
        sessionList = list;
        const unsubscribe = list.subscribe(notifySessions);
        notifySessions();
        child.effect(() => () => { unsubscribe(); if (sessionList === list)
            sessionList = undefined; notifySessions(); }, 'octopus: sessions');
    });
    optional.inject(['remote.pluginManager'], child => {
        setReader(child.remote.pluginManager);
        child.effect(() => () => setReader(undefined), 'team-router: release diagnostics reader');
    });
    let describe;
    optional.inject(['remote.settings'], child => {
        const settings = child.remote.settings;
        describe = () => settings.describe();
        child.effect(() => () => { describe = undefined; }, 'team-router: release settings probe');
    });
    const recheck = async () => {
        const reply = await describe?.();
        if (!reply?.ok)
            return 'unknown';
        const row = reply.value.namespaces.find(item => item.ns === MODEL_AUTHORIZATION_ENTRY);
        const v = row?.value;
        return row && Number.isSafeInteger(row.revision) && typeof v?.enabled === 'boolean' && Array.isArray(v.allowedModels) && reply.value.writable ? 'available' : 'unchanged';
    };
    const readGrants = () => grants.getSnapshot();
    const subscribeGrants = (listener) => grants.subscribe(listener);
    const readForm = () => form.getSnapshot();
    const subscribeForm = (listener) => form.subscribe(listener);
    const directory = createCatalogReader(() => client.remote.models.catalog(), async () => {
        const reply = await describe?.();
        const row = reply?.ok ? reply.value.namespaces.find(row => row.ns === 'team-router') : undefined;
        const shown = form.getSnapshot();
        if (!row || !shown.value || shown.status !== 'ready' || row.revision !== shown.revision)
            return;
        if (routingConfigFingerprint(routingFormConfig(row.value)) !== routingConfigFingerprint(routingFormConfig(shown.value)))
            return;
        return row.revision;
    }, (refresh, reconnect, verifyRevision) => [
        form.subscribe(verifyRevision),
        ...['plugin-manager/changed', 'llm/adapters-updated', 'llm/models-updated', 'settings/document-updated', 'credentials/record-updated', 'credentials/reference-updated']
            .map(event => client.remote.$on(event, refresh)),
        client.on('connection/reset', reconnect),
    ]);
    function Editor({ t, view, simulator }) {
        const [editor, setEditor] = React.useState();
        React.useLayoutEffect(() => {
            const mounted = new RoutingEditor(form, grants);
            setEditor(mounted);
            return () => mounted.dispose();
        }, []);
        return editor ? _jsx(EditorForm, { t: t, editor: editor, view: view, simulator: simulator }) : null;
    }
    function EditorForm({ t, editor, view, simulator }) {
        const host = React.useSyncExternalStore(subscribeForm, readForm);
        const grantSnapshot = React.useSyncExternalStore(subscribeGrants, readGrants);
        const inventoryReader = React.useSyncExternalStore(subscribeInventory, inventory);
        const state = React.useSyncExternalStore(editor.subscribe, editor.getSnapshot);
        const { catalog, busy: catalogBusy, error: catalogError, revisionPending, confirmedRevision } = React.useSyncExternalStore(directory.subscribe, directory.getSnapshot);
        const awaitingRevision = revisionPending || (confirmedRevision !== undefined && (host.revision === undefined || host.revision < confirmedRevision));
        const [overwrite, setOverwrite] = React.useState(false);
        const [scope, setScope] = React.useState('all');
        const [preview, setPreview] = React.useState();
        const [previewError, setPreviewError] = React.useState();
        const [focus, setFocus] = React.useState();
        const fields = React.useRef(new Map());
        const issueSummary = React.useRef(null);
        const previewButton = React.useRef(null);
        const restorePreviewFocus = React.useRef(false);
        const instance = React.useId();
        const locale = t('language') === 'zh' ? 'zh' : 'en';
        const draft = state.draft;
        const [tab, setTab] = React.useState('routing');
        const editorTabs = ['routing', 'localAgents', 'atlas'];
        const active = view ?? tab;
        const grantPlan = React.useMemo(() => {
            if (!draft)
                return undefined;
            try {
                return planModelGrant(state.error?.retryRoutes ?? routingSaveGrantRoutes(draft, host.value ? routingFormConfig(host.value) : undefined), grantSnapshot);
            }
            catch {
                return undefined;
            }
        }, [draft, grantSnapshot, host.value, state.error]);
        const needsGrant = grantPlan !== undefined && grantPlan.kind !== 'complete';
        const grantProblem = grantPlan?.kind === 'unavailable' ? grantPlan.reason : grantPlan?.kind === 'readOnly' ? 'readOnly' : undefined;
        const navigation = grantProblem ? client.get('pluginNavigation') : undefined;
        const openBundle = React.useCallback((name) => navigation?.openBundle(name), [navigation]);
        const hostDisabled = awaitingRevision || state.saving || host.status !== 'ready' || !host.writable;
        const savedReviewed = host.value?.routing?.reviewed;
        const savedReviewer = savedReviewed?.reviewer ?? host.value?.routing?.smart?.reviewer;
        const disabled = hostDisabled || preview !== undefined || state.stale;
        const catalogReady = catalog !== undefined && !catalogBusy && catalogError === undefined;
        const catalogIndex = React.useMemo(() => indexCatalog(catalog), [catalog]);
        const catalogStatus = catalogBusy ? t('catalogLoading') : catalogError === undefined ? undefined : t('catalogError', { message: catalogError });
        const defaultSummary = draft && targetSummary(t, draft.defaultTarget, catalogIndex, catalogReady);
        let reviewerStatus;
        if (savedReviewer) {
            const provider = catalogIndex.get(savedReviewer.provider);
            if (!possibleReviewer(savedReviewer.provider))
                reviewerStatus = t('reviewerUnsupported');
            else if (catalogReady && (!provider || (!provider.failed && !provider.models.has(savedReviewer.model)))) {
                reviewerStatus = t('reviewerMissing');
            }
            else if (savedReviewed && catalogReady) {
                reviewerStatus = activationCatalogFeedback(checkActivationCatalog(catalog, catalogReady), t);
            }
            reviewerStatus ??= t('reviewIdentityUnknown');
        }
        const activeSummaryText = React.useMemo(() => {
            if (!draft)
                return '';
            try {
                const registry = resolveActiveRegistry(routingDraftToConfig(draft));
                const builtinEnabled = registry.entries.filter(entry => entry.origin === 'builtin').length;
                const customEnabled = registry.entries.filter(entry => entry.origin === 'custom').length;
                const proactive = registry.entries.filter(entry => entry.proactive).length;
                return t('activeSummary', {
                    builtinEnabled, builtinTotal: BUILTIN_IDS.length,
                    customEnabled, customTotal: draft.custom.length, proactive,
                });
            }
            catch {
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
            if (!focus)
                return;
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
                if (previewButton.current?.matches(':enabled'))
                    previewButton.current.focus({ preventScroll: true });
            }
        }, [preview]);
        const registerField = React.useCallback((section, field, node) => {
            const key = fieldKey(section, field);
            if (node)
                fields.current.set(key, node);
            else
                fields.current.delete(key);
        }, []);
        const registerHistory = React.useCallback((node) => registerField('default', 'historyLimit', node), [registerField]);
        const revision = state.revision;
        const chooseModel = React.useCallback((section, choice) => {
            if (choice.mode === 'default') {
                if (section !== 'default')
                    editor.setCategoryMode(section, 'default', revision);
            }
            else if (choice.mode === 'inherit') {
                editor.setNativeModelMode(section, 'inherit', revision);
            }
            else {
                editor.setNativeModelMode(section, 'explicit', revision, { provider: choice.provider, model: choice.id });
            }
        }, [editor, revision]);
        const chooseEffort = React.useCallback((section, provider, model, effort) => {
            editor.setSectionEffort(section, provider, model, effort, revision);
        }, [editor, revision]);
        const toggleBuiltin = React.useCallback((id, enabled) => {
            editor.setBuiltinEnabled(id, enabled, revision);
        }, [editor, revision]);
        const applyPreset = React.useCallback((preset) => {
            editor.applyBuiltinPreset(preset, revision);
        }, [editor, revision]);
        const addCustom = React.useCallback((seed) => editor.addCustomCategory(seed, revision), [editor, revision]);
        const updateCustom = React.useCallback((id, patch) => {
            editor.updateCustomCategory(id, patch, revision);
        }, [editor, revision]);
        const removeCustom = React.useCallback((id) => editor.removeCustomCategory(id, revision), [editor, revision]);
        const save = () => {
            const latest = directory.getSnapshot();
            const currentRevision = form.getSnapshot().revision;
            if (latest.revisionPending || (latest.confirmedRevision !== undefined &&
                (currentRevision === undefined || currentRevision < latest.confirmedRevision)))
                return;
            void editor.save({ ...(latest.catalog ? { catalog: latest.catalog } : {}), catalogReady: !!latest.catalog && !latest.busy && latest.error === undefined }).then(() => {
                const issue = editor.getSnapshot().issue;
                if (issue)
                    setFocus(fieldKey(issue.section, issue.field));
            });
        };
        const makePreview = () => {
            if (!draft || !catalog || !catalogReady)
                return;
            try {
                setPreview({
                    value: previewRecommendations(routingDraftToConfig(draft), catalog, {
                        overwrite,
                        ...(scope === 'all' ? {} : { group: scope }),
                    }),
                    revision,
                });
                setPreviewError(undefined);
            }
            catch (error) {
                setPreviewError(error instanceof Error ? error.message : String(error));
            }
        };
        const closePreview = () => { restorePreviewFocus.current = true; setPreview(undefined); };
        const previewStale = preview !== undefined && (preview.revision !== host.revision || preview.revision !== revision);
        const status = needsGrant ? 'needsGrant' : state.dirty ? 'dirty' : state.notice ?? 'current';
        const historyInvalid = state.issue?.section === 'default' && state.issue.field === 'historyLimit';
        const catalogPartial = catalog?.failures.length
            ? t('catalogPartial', { message: catalog.failures.map(failure => `${failure.name}: ${failure.message}`).join('; ') })
            : undefined;
        const issueSectionName = (section) => {
            if (section === 'default')
                return t('defaults');
            if (isBuiltinId(section))
                return BUILTINS[section][locale].name;
            return draft?.custom.find(entry => entry.id === section)?.name || section;
        };
        const defaultExplicit = draft?.defaultTarget.mode === 'explicit' ? draft.defaultTarget : undefined;
        const evidenceProps = { t, catalog: catalogIndex, ready: catalogReady, grants: grantSnapshot, priority: draft?.reviewed?.priority ?? draft?.preference ?? 'balanced', policy: draft?.reviewed, candidatePool: draft?.candidatePool, smart: !!draft?.smart };
        const smartActive = !!draft?.smart;
        const showFixedSection = !draft?.reviewed?.useAutomaticPool;
        const missingReviewer = !!draft?.smart && !draft.smart.reviewer;
        const reviewerInvalid = state.issue?.section === 'default' && state.issue.field === 'reviewer';
        const formBlock = activationFormBlock(host, { saving: state.saving, stale: state.stale, previewOpen: preview !== undefined, staged: false });
        const modeChange = !!draft && (JSON.stringify(host.value?.routing?.smart) !== JSON.stringify(draft.smart) || (!!savedReviewed !== !!draft.reviewed));
        const activationFailure = modeChange ? activationSaveFeedback(state.error?.kind, revision, host.revision, 'mode') : undefined;
        const savedSelection = React.useMemo(() => {
            if (host.status !== 'ready' || !host.value)
                return;
            try {
                return describeSelection(routingFormConfig(host.value));
            }
            catch {
                return;
            }
        }, [host.status, host.value]);
        const draftSelection = React.useMemo(() => {
            if (!draft || !state.dirty)
                return;
            try {
                return describeSelection(routingDraftToConfig(draft));
            }
            catch {
                return;
            }
        }, [draft, state.dirty]);
        const activeFixedCount = React.useMemo(() => {
            if (!draft)
                return 0;
            let count = 0;
            for (const id of BUILTIN_IDS) {
                if (draft.builtins[id].enabled && draft.builtins[id].binding.mode !== 'default')
                    count++;
            }
            for (const entry of draft.custom) {
                if (entry.enabled && entry.binding.mode !== 'default')
                    count++;
            }
            return count;
        }, [draft]);
        const saveBar = draft && (!view || state.dirty || needsGrant || state.stale || state.issue || state.error || state.saving || state.notice === 'saved') && (_jsxs("footer", { className: "dtr-footer", children: [_jsxs("div", { className: "dtr-footer-meta", children: [_jsx("span", { className: "dtr-status dtr-muted", "data-status": missingReviewer ? 'dirty' : status, role: "status", children: missingReviewer ? t('smartReviewerNone') : t(status) }), draft.smart && draft.candidatePool?.length === 0 && _jsx("span", { className: "dtr-footer-warn", children: t('poolEmpty') }), grantPlan?.kind === 'write' && grantSnapshot.value?.enabled === false && _jsx("span", { className: "dtr-footer-warn", children: t('enableModelGrants') }), state.error?.kind === 'grantFailed' && needsGrant && _jsx("span", { role: "alert", className: "dtr-error", children: t('grantFailed') }), grantProblem && _jsx("button", { type: "button", onClick: () => document.getElementById(`dtr-${instance}-grants`)?.focus(), children: t('showGrantProblem') }), awaitingRevision && _jsx("span", { className: "dtr-muted", role: "status", children: t('checkingConnection') })] }), _jsxs("div", { className: "dtr-inline dtr-footer-actions", children: [_jsx("button", { type: "button", disabled: state.saving || preview !== undefined || (!state.dirty && !state.stale), onClick: () => { setPreviewError(undefined); editor.discard(); }, children: t(state.stale ? 'reload' : 'discardChanges') }), _jsx("button", { type: "button", className: "dtr-primary", disabled: hostDisabled || preview !== undefined || !!grantProblem || (!state.dirty && !needsGrant) || state.stale, onClick: save, children: t(state.saving ? 'saving' : !state.dirty && needsGrant ? 'repair' : 'save') })] })] }));
        const feedbackAndSave = _jsxs(_Fragment, { children: [_jsxs("div", { className: "dtr-feedback", "aria-live": "polite", children: [state.stale && _jsx("p", { className: "dtr-muted dtr-warning", children: t('stale') }), state.issue && _jsxs("p", { ref: issueSummary, tabIndex: -1, id: `dtr-${instance}-issue`, role: "alert", className: "dtr-error", children: [issueSectionName(state.issue.section), " \u00B7 ", fieldLabel(t, state.issue.field), ": ", state.issue.detail ?? reasonLabel(t, state.issue.reason)] }), previewError && _jsx("p", { role: "alert", className: "dtr-error", children: t('validationError', { message: previewError }) }), grantProblem && _jsx(GrantDiagnostics, { id: `dtr-${instance}-grants`, problem: grantProblem, locale: locale, inventory: inventory, recheck: recheck, dirty: state.dirty, openBundle: navigation ? openBundle : undefined }, grantProblem), state.error && state.error.kind !== 'grantUnavailable' && state.error.kind !== 'grantReadOnly' && state.error.kind !== 'grantFailed' && _jsx("p", { role: "alert", className: "dtr-error", children: state.error.kind === 'smartReviewerUnavailable' ? t('smartReviewerUnavailable') : activationFailure ? t(activationFailure)
                                : state.error.kind === 'refused' ? t('refused')
                                    : state.error.kind === 'previewChanged' ? t('previewChanged')
                                        : t(state.error.kind === 'validation' ? 'validationError' : 'transportError', { message: state.error.detail }) })] }), saveBar] });
        return _jsxs("div", { className: "dtr-editor", "aria-busy": state.saving, children: [editorStyles, !view && _jsxs("div", { className: "dtr-topbar", children: [_jsx("div", { className: "dtr-tabs", role: "tablist", "aria-label": t('title'), onKeyDown: e => {
                                const order = editorTabs;
                                const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
                                if (!keys.includes(e.key))
                                    return;
                                e.preventDefault();
                                const idx = order.indexOf(tab);
                                const next = e.key === 'Home' ? order[0] : e.key === 'End' ? order[order.length - 1]
                                    : order[(idx + (e.key === 'ArrowRight' ? 1 : -1) + order.length) % order.length];
                                setTab(next);
                                document.getElementById(`${instance}-${next}-tab`)?.focus();
                            }, children: editorTabs.map(key => (_jsx("button", { type: "button", role: "tab", "aria-selected": tab === key, tabIndex: tab === key ? 0 : -1, id: `${instance}-${key}-tab`, "aria-controls": `${instance}-${key}-pane`, onClick: () => setTab(key), children: key === 'atlas' ? t('modelLibrary') : key === 'localAgents' ? t('tabLocalAgents') : t('tabRouting') }, key))) }), _jsxs("div", { className: "dtr-policy-status", role: "status", children: [_jsx("span", { className: "dtr-status-dot", "data-active": host.value?.routing?.smart ? (host.value.routing.smart.reviewer ? 'true' : 'warn') : savedReviewed ? 'true' : 'false', "aria-hidden": "true" }), _jsx("strong", { children: savedSelection ? t(savedSelection.mode) : t(state.saving ? 'saving' : 'selectionUnknown') }), savedReviewer && _jsxs("span", { className: "dtr-status-chip", children: [t('savedReviewer'), ": ", savedReviewer.model] }), savedSelection && host.value?.routing?.smart && (_jsx("span", { className: "dtr-status-chip", children: t('poolCount', { count: selectedModelPairs(host.value.routing.candidatePool ?? []).length }) })), savedSelection && savedSelection.count > 0 && (_jsx("span", { className: "dtr-status-chip", children: t(savedSelection.bindings, { count: savedSelection.count }) })), savedReviewed && _jsx("span", { className: "dtr-status-chip", children: t('legacyMode') }), draftSelection && savedSelection && draftSelection.mode !== savedSelection.mode && (_jsx("span", { className: "dtr-status-chip dtr-status-chip-warn", children: t('draftSelection', { mode: t(draftSelection.mode) }) }))] })] }), _jsx("section", { role: "tabpanel", id: `${instance}-atlas-pane`, "aria-labelledby": `${instance}-atlas-tab`, hidden: active !== 'atlas', children: active === 'atlas' && _jsx(CapabilityAtlas, { t: t, catalog: catalogIndex, ready: catalogReady }) }), _jsxs("section", { role: "tabpanel", id: `${instance}-localAgents-pane`, "aria-labelledby": view ? undefined : `${instance}-localAgents-tab`, "aria-label": view ? t('octopusAgents') : undefined, hidden: active !== 'localAgents' && active !== 'agents', children: [(active === 'localAgents' || active === 'agents') && draft && _jsx(LocalAgentsPanel, { savedAgents: host.value?.routing?.localAgents, view: view === 'agents' ? 'agents' : 'all', t: t, locale: locale, draft: draft, disabled: disabled, instance: instance, onChange: localAgents => editor.edit({ ...draft, localAgents }, revision) }), (active === 'localAgents' || active === 'agents') && feedbackAndSave] }), active === 'basics' && draft && _jsxs(_Fragment, { children: [_jsx(LocalAgentsPanel, { savedAgents: host.value?.routing?.localAgents, view: "basics", t: t, locale: locale, draft: draft, disabled: disabled, instance: instance, onChange: localAgents => editor.edit({ ...draft, localAgents }, revision) }), _jsx("fieldset", { disabled: disabled, children: _jsx(DelegationSettings, { compact: true, t: t, id: `dtr-${instance}-behavior`, mode: draft.behavior.delegationMode, strict: draft.behavior.strict, summary: activeSummaryText, onMode: delegationMode => editor.editBehavior({ delegationMode }, revision), onToggleStrict: () => editor.editBehavior({ strict: !draft.behavior.strict }, revision) }) }), _jsx(SmartControls, { t: t, draft: draft, catalog: catalogIndex, catalogReady: catalogReady, catalogBusy: catalogBusy, formBlock: formBlock, reviewerInvalid: reviewerInvalid, reviewerIssueId: reviewerInvalid ? `dtr-${instance}-issue` : undefined, registerField: registerField, onEdit: d => editor.edit(d, revision) }, `${revision}:${savedReviewed?.reviewer.model ?? ''}`), _jsxs("p", { className: "dtr-quick-footer", children: [t('quickRoutingHint'), " ", _jsxs("button", { type: "button", className: "dtr-link", onClick: () => openWorkbench('routing'), children: [t('octopusRouting'), " \u2192"] })] }), feedbackAndSave] }), _jsxs("section", { role: "tabpanel", id: `${instance}-routing-pane`, "aria-labelledby": view ? undefined : `${instance}-routing-tab`, "aria-label": view ? t('octopusRouting') : undefined, hidden: active !== 'routing', children: [(host.status !== 'ready' || !host.writable || reviewerStatus) && _jsxs("div", { className: "dtr-host-notices", children: [host.status === 'loading' && _jsx("p", { role: "status", className: "dtr-muted", children: t('loading') }), host.status === 'unavailable' && _jsx("p", { role: "status", className: "dtr-muted", children: t('unavailable') }), host.status === 'ready' && !host.writable && _jsx("p", { className: "dtr-muted dtr-warning", role: "status", children: t('readOnly') }), reviewerStatus && savedReviewer && reviewerStatus !== t('reviewIdentityUnknown') && _jsx("p", { className: "dtr-muted dtr-warning", role: "status", children: reviewerStatus })] }), draft && _jsxs(_Fragment, { children: [view === 'routing' && _jsxs(_Fragment, { children: [_jsx(LocalAgentsPanel, { savedAgents: host.value?.routing?.localAgents, view: "routing", t: t, locale: locale, draft: draft, disabled: disabled, instance: instance, onChange: localAgents => editor.edit({ ...draft, localAgents }, revision) }), _jsxs("section", { className: "dtr-section", children: [_jsx("h3", { children: t('quickDshPoolTitle') }), _jsx("p", { className: "dtr-muted", children: t('quickDshPoolScope') }), (draft.smart || draft.reviewed) && _jsx(CandidatePoolPanel, { t: t, catalog: catalogIndex, ready: catalogReady, busy: catalogBusy, onRetry: directory.retry, grants: grantSnapshot, selection: draft.candidatePool, disabled: disabled, onChange: selection => { const { candidatePool: _pool, ...rest } = draft; editor.edit(selection === undefined ? rest : { ...rest, candidatePool: selection }, revision); } })] })] }), catalogReady && _jsx(ProviderAvailability, { draft: draft, catalog: catalogIndex, reader: inventoryReader, t: t }), !view && _jsxs(SmartControls, { t: t, draft: draft, catalog: catalogIndex, catalogReady: catalogReady, catalogBusy: catalogBusy, formBlock: formBlock, reviewerInvalid: reviewerInvalid, reviewerIssueId: reviewerInvalid ? `dtr-${instance}-issue` : undefined, registerField: registerField, onEdit: d => editor.edit(d, revision), children: [(draft.smart || draft.reviewed) && _jsx(CandidatePoolPanel, { t: t, catalog: catalogIndex, ready: catalogReady, busy: catalogBusy, onRetry: directory.retry, grants: grantSnapshot, selection: draft.candidatePool, disabled: disabled, onChange: selection => { const { candidatePool: _pool, ...rest } = draft; editor.edit(selection === undefined ? rest : { ...rest, candidatePool: selection }, revision); } }), (draft.smart || draft.reviewed) && _jsxs("details", { className: "dtr-try-fold", children: [_jsx("summary", { children: t('sampleTask') }), _jsx(TaskPreview, { ...evidenceProps, enabledCategories: BUILTIN_IDS.filter(id => draft.builtins[id].enabled) })] })] }, `${revision}:${savedReviewed?.reviewer.model ?? ''}`), showFixedSection && _jsxs("section", { className: "dtr-section dtr-fixed-panel", "aria-labelledby": `dtr-${instance}-fixed-title`, children: [_jsxs("div", { className: "dtr-section-head", children: [_jsxs("div", { className: "dtr-inline", children: [_jsx("h3", { id: `dtr-${instance}-fixed-title`, children: t(view === 'routing' ? 'quickBindings' : 'selectionFixed') }), activeFixedCount > 0 && _jsx("span", { className: "dtr-pill dtr-pill-brand", children: t('fixedCount', { count: activeFixedCount }) })] }), _jsx("p", { className: "dtr-muted", children: t(smartActive ? 'fixedRulesCoexistHint' : 'fixedRulesOnlyHint') })] }), !view && _jsx("fieldset", { disabled: disabled, children: _jsx(DelegationSettings, { t: t, id: `dtr-${instance}-behavior`, mode: draft.behavior.delegationMode, strict: draft.behavior.strict, summary: activeSummaryText, onMode: delegationMode => editor.editBehavior({ delegationMode }, revision), onToggleStrict: () => editor.editBehavior({ strict: !draft.behavior.strict }, revision) }) }), _jsxs("section", { className: "dtr-section dtr-routing-list", "aria-labelledby": `dtr-${instance}-routing`, children: [_jsx("div", { className: "dtr-section-subhead", children: _jsx("h3", { id: `dtr-${instance}-routing`, children: t('routingTitle') }) }), _jsx("fieldset", { disabled: disabled, children: _jsx(RouteRow, { t: t, section: "default", name: t('defaults'), purpose: t('defaultPurpose'), instance: instance, catalog: catalogIndex, catalogReady: catalogReady, catalogStatus: catalogStatus, provider: defaultExplicit?.provider, model: defaultExplicit?.model, effort: defaultExplicit?.reasoningEffort, followsDefault: false, defaultSummary: undefined, disabled: disabled, smartActive: smartActive, issueField: state.issue?.section === 'default' ? state.issue.field : undefined, registerField: registerField, onModel: chooseModel, onEffort: chooseEffort }) }), _jsxs("fieldset", { disabled: disabled, children: [_jsxs("div", { className: "dtr-inline dtr-toolbar", children: [_jsxs("div", { className: "dtr-inline dtr-preset-bar", children: [_jsx("span", { className: "dtr-muted", children: t('presetLabel') }), _jsx("button", { type: "button", onClick: () => applyPreset('all'), children: t('presetAll', { count: BUILTIN_IDS.length }) }), _jsx("button", { type: "button", onClick: () => applyPreset('classic7'), children: t('presetClassic7') })] }), _jsxs("div", { className: "dtr-inline dtr-toolset", children: [_jsx(OctopusSelect, { "aria-label": t('recommendationScope'), className: "dtr-scope-select", variant: "inline", searchable: false, disabled: disabled, value: scope, onChange: next => setScope(next), options: [
                                                                                { value: 'all', label: t('scopeAll') },
                                                                                ...GROUP_ORDER.map(groupId => ({ value: groupId, label: BUILTIN_GROUPS[groupId][locale] })),
                                                                            ] }), _jsx("button", { type: "button", ref: previewButton, disabled: !catalogReady || state.stale, onClick: makePreview, "aria-describedby": `dtr-${instance}-recommendation-help`, children: t('recommendations') }), _jsx("span", { id: `dtr-${instance}-recommendation-help`, className: "dtr-sr-only", children: t('recommendationHint', { version: RECOMMENDATION_VERSION }) }), _jsxs("label", { className: "dtr-inline dtr-check dtr-muted", children: [_jsx("input", { type: "checkbox", checked: overwrite, onChange: event => setOverwrite(event.currentTarget.checked) }), t('overwrite')] })] }), (catalogBusy || catalogError !== undefined || catalogPartial) && _jsxs("div", { className: "dtr-inline dtr-catalog-status", children: [_jsx("p", { className: `dtr-muted${catalogBusy ? '' : ' dtr-warning'}`, role: "status", children: catalogStatus ?? catalogPartial }), !catalogBusy && _jsx("button", { type: "button", onClick: directory.retry, children: t('retry') })] })] }), _jsx("p", { className: "dtr-muted dtr-preset-note", children: t('presetHint') })] }), preview && _jsxs("section", { className: "dtr-card dtr-note", "aria-labelledby": `dtr-${instance}-preview-title`, children: [_jsx("h4", { id: `dtr-${instance}-preview-title`, children: t('previewTitle') }), _jsx("p", { className: "dtr-muted", children: t('previewHint') }), _jsx("p", { className: "dtr-muted", children: t('recommendationHint', { version: RECOMMENDATION_VERSION }) }), preview.value.changes.length ? _jsx("ul", { className: "dtr-preview-list", children: preview.value.changes.map(change => _jsxs("li", { children: [_jsx("strong", { children: BUILTINS[change.category][locale].name }), _jsxs("div", { className: "dtr-inline dtr-diff", children: [_jsxs("span", { className: "dtr-pill", children: [_jsxs("span", { className: "dtr-sr-only", children: [t('before'), " "] }), change.before.mode === 'default' ? `${t('useDefault')} · ${defaultSummary}` : previewTarget(change.before, t)] }), _jsx(Icon, { name: "arrow" }), _jsxs("span", { className: "dtr-pill dtr-pill-brand", children: [_jsxs("span", { className: "dtr-sr-only", children: [t('after'), " "] }), previewTarget(change.after, t)] })] })] }, change.category)) }) : _jsx("p", { children: t('noChanges') }), previewStale && _jsx("p", { className: "dtr-muted dtr-warning", role: "status", children: t('previewChanged') }), _jsxs("p", { className: "dtr-muted", children: [t('preserved', { count: preview.value.preserved.length }), " \u00B7 ", t('unmatched', { count: preview.value.unavailable.length }), " \u00B7 ", t('skippedDisabled', { count: preview.value.skippedDisabled.length })] }), _jsxs("div", { className: "dtr-inline", children: [_jsx("button", { type: "button", autoFocus: true, onClick: closePreview, children: t('cancelPreview') }), _jsx("button", { type: "button", className: "dtr-primary", disabled: hostDisabled || state.stale || preview.value.changes.length === 0 || previewStale, onClick: () => { if (editor.applyRecommendations(preview.value, preview.revision))
                                                                        closePreview(); }, children: t('applyPreview') })] })] }), _jsx("fieldset", { disabled: disabled, children: _jsxs("div", { className: "dtr-groups-stack", children: [GROUP_ORDER.map(groupId => _jsx(CategoryGroup, { t: t, locale: locale, groupId: groupId, entries: GROUP_ENTRIES[groupId], draftBuiltins: draft.builtins, instance: instance, catalog: catalogIndex, catalogReady: catalogReady, catalogStatus: catalogStatus, defaultSummary: defaultSummary, disabled: disabled, smartActive: smartActive, compactDefaults: view === 'routing', issue: state.issue, registerField: registerField, onToggleEnabled: toggleBuiltin, onModel: chooseModel, onEffort: chooseEffort }, groupId)), _jsx(CustomCategoryEditor, { t: t, locale: locale, custom: draft.custom, instance: instance, catalog: catalogIndex, catalogReady: catalogReady, catalogStatus: catalogStatus, defaultSummary: defaultSummary, disabled: disabled, smartActive: smartActive, issue: state.issue, registerField: registerField, onAdd: addCustom, onUpdate: updateCustom, onRemove: removeCustom, onModel: chooseModel, onEffort: chooseEffort })] }) })] })] }), view === 'routing' && _jsxs(_Fragment, { children: [_jsxs("details", { className: "dtr-section dtr-advanced", children: [_jsx("summary", { children: t('quickSimulation') }), simulator] }), _jsxs("details", { className: "dtr-section dtr-advanced", children: [_jsx("summary", { children: t('quickAtlas') }), _jsx(CapabilityAtlas, { t: t, catalog: catalogIndex, ready: catalogReady })] })] }), _jsxs("details", { className: "dtr-section dtr-card dtr-advanced", children: [_jsx("summary", { children: t(view ? 'quickAdvanced' : 'advanced') }), _jsxs("div", { className: "dtr-advanced-body", children: [!showFixedSection && _jsxs(_Fragment, { children: [_jsxs("fieldset", { className: "dtr-category-choices", disabled: disabled, children: [_jsx("legend", { children: t('categoryControls') }), _jsx("p", { className: "dtr-muted", children: locale === 'zh' ? '两种选模方式共用。沿用现有类别即可，不必为智能选模重新勾选。' : 'Both modes share these categories. There is no need to select them again for smart routing.' }), _jsx("div", { className: "dtr-inline", children: BUILTIN_LIST.map(b => _jsxs("label", { className: "dtr-check dtr-check-line", children: [_jsx("input", { type: "checkbox", checked: draft.builtins[b.id].enabled, onChange: e => toggleBuiltin(b.id, e.currentTarget.checked) }), _jsx("span", { children: b[locale].name })] }, b.id)) })] }), _jsx(CustomCategoryEditor, { hideTargets: true, t: t, locale: locale, custom: draft.custom, instance: instance, catalog: catalogIndex, catalogReady: catalogReady, catalogStatus: catalogStatus, defaultSummary: defaultSummary, disabled: disabled, issue: state.issue, registerField: registerField, onAdd: addCustom, onUpdate: updateCustom, onRemove: removeCustom, onModel: chooseModel, onEffort: chooseEffort })] }), _jsx("div", { className: "dtr-inline", children: _jsx("button", { type: "button", disabled: catalogBusy, onClick: directory.retry, children: t('checkAgain') }) }), view === 'routing' && _jsxs("div", { className: "dtr-toggle-row", children: [_jsxs("div", { children: [_jsx("strong", { id: `dtr-${instance}-strict`, children: t('enforceRouting') }), _jsx("p", { className: "dtr-muted", children: t('enforceHint') })] }), _jsx("button", { type: "button", role: "switch", "aria-checked": draft.behavior.strict, "aria-labelledby": `dtr-${instance}-strict`, className: "dtr-switch", disabled: disabled, onClick: () => editor.editBehavior({ strict: !draft.behavior.strict }, revision) })] }), (showFixedSection || view === 'routing') && _jsxs("div", { className: "dtr-toggle-row", children: [_jsxs("div", { children: [_jsx("strong", { id: `dtr-${instance}-guidance`, children: t('guidanceToggle') }), _jsx("p", { id: `dtr-${instance}-guidance-hint`, className: "dtr-muted", children: t('guidanceHint') })] }), _jsx("button", { type: "button", role: "switch", "aria-checked": draft.behavior.guidance, "aria-labelledby": `dtr-${instance}-guidance`, "aria-describedby": `dtr-${instance}-guidance-hint`, className: "dtr-switch", disabled: disabled, onClick: () => editor.editBehavior({ guidance: !draft.behavior.guidance }, revision) })] }), _jsxs("label", { className: "dtr-field dtr-history", children: [t('historyLimit'), _jsx("input", { ref: registerHistory, id: `dtr-${instance}-history`, "aria-invalid": historyInvalid || undefined, "aria-describedby": historyInvalid ? `dtr-${instance}-issue` : undefined, type: "number", min: 1, max: 1000, step: 1, disabled: disabled, value: draft.historyLimit, onChange: event => editor.edit({ ...draft, historyLimit: event.currentTarget.value }, revision) })] })] })] })] }), active === 'routing' && feedbackAndSave] })] });
    }
    const t = client.locale.bind(NS);
    const layout = client.get?.('layout') ?? (Object.hasOwn(client, 'layout') ? client.layout : undefined);
    const hasLayout = typeof layout?.selectPanel === 'function';
    function WorkbenchSurface({ launcher = false, useSessions }) {
        const snapshot = React.useSyncExternalStore(subscribeForm, readForm, readForm);
        const liveSessions = React.useSyncExternalStore(subscribeSessions, () => sessionList?.getSnapshot(), () => undefined);
        const slotSessions = useSessions?.(snapshot => snapshot);
        const config = React.useMemo(() => routingFormConfig(snapshot.value ?? {}), [snapshot.value]);
        return launcher ? _jsx(WorkbenchLauncher, { config: config, t: t, editor: _jsx(Editor, { t: t }) }) :
            _jsx(OctopusWorkbench, { config: config, t: t, sessionsById: (liveSessions ?? slotSessions)?.byId, renderEditor: (view, simulator) => _jsx(Editor, { t: t, view: view, simulator: simulator }) });
    }
    if (hasLayout) {
        ctx.effect(() => bindOctopusLayout(layout), 'octopus: navigation');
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
    for (const key of ['dsh-octopus', 'dsh-team-router']) {
        ctx.effect(() => client.configForms.whileServed(['team-router'], () => client.slots.inject('plugins.bundle.config', () => client.slots.register({
            name: 'plugins.bundle.config', key, locale: NS,
        }, Editor))), 'team-router: bundle detail configuration');
    }
    ctx.effect(() => client.configForms.whileServed(['team-router'], () => client.slots.inject('settings.section', () => client.slots.register({
        name: 'settings.section', id: 'team-router', order: 35, label: () => t('title'), locale: NS,
    }, hasLayout ? () => _jsx(WorkbenchSurface, { launcher: true }) : Editor))), 'team-router: settings section');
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
    }, () => (_jsxs("svg", { width: "16", height: "16", viewBox: "0 0 16 16", fill: "none", "aria-hidden": true, children: [_jsx("rect", { x: "1.75", y: "2.75", width: "12.5", height: "10.5", rx: "2", stroke: "currentColor", strokeWidth: "1.25" }), _jsx("path", { d: "M4.75 6.25L7 8.25L4.75 10.25M8.25 10.25H11.25", stroke: "currentColor", strokeWidth: "1.25", strokeLinecap: "round", strokeLinejoin: "round" })] })))), 'team-router: local agents activity icon');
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
    ctx.inject(['sessionActivities'], (scope) => {
        const activities = scope.sessionActivities;
        scope.effect(() => activities.registerSource({
            id: 'local-agents',
            title: () => t('localAgentsPanelSectionTitle'),
            observe: (sessionId) => {
                const listObs = observeLocalAgentRunsList(sessionId);
                let cachedRuns;
                let cachedItems = [];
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
    ctx.inject(['resources', 'sidebarRight', 'sidebarRightTabs'], (scope) => {
        const svc = scope;
        scope.effect(() => svc.resources.register({
            protocol: 'local-agent',
            async *open(resourceAddress, { signal }) {
                const runId = parseLocalAgentRunAddress(resourceAddress);
                if (!runId)
                    throw new Error(`team-router: invalid local-agent resource address "${resourceAddress}"`);
                if (signal.aborted)
                    return;
                yield { ok: true, value: { runId } };
                await new Promise(resolve => {
                    if (signal.aborted) {
                        resolve();
                        return;
                    }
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
                if (!runId)
                    return t('localAgentsPanelSectionTitle');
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
function previewTarget(target, t) {
    if (target.mode === 'inherit')
        return t('inherit');
    return `${target.provider} / ${target.model}${target.reasoningEffort ? ` · ${t('effort')}: ${target.reasoningEffort}` : ''}`;
}
//# sourceMappingURL=client.js.map