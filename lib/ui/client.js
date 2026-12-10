import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { ScenarioRoutes } from "./ScenarioRoutes.js";
import { EFFORT_PRESETS } from "../core/scenario-routing.js";
import { AgyAcpSettingsSection } from "./agy/index.js";
import { OctopusWorkbench, ActiveRunsBadge, OctopusIcon, WorkbenchLauncher } from "./OctopusWorkbench.js";
import { bindOctopusLayout } from "./octopus-navigation.js";
import { apply as registerAgyConsole } from "./agy/index.js";
import * as React from 'react';
import { DELEGATION_MODES, routingConfigFingerprint } from "../core/routing-policy.js";
import { createCatalogReader } from "./catalog-reader.js";
import { indexCatalog } from "./catalog-index.js";
import { CustomCategoryEditor } from "./CustomCategoryEditor.js";
import { GrantDiagnostics } from "./GrantDiagnostics.js";
import { MODEL_AUTHORIZATION_ENTRY, planModelGrant, } from "./model-grants.js";
import { OctopusSelect } from "./OctopusSelect.js";
import { Icon } from "./ModelPicker.js";
import { RoutingEditor, routingSaveGrantRoutes, routingFormConfig } from "./routing-editor.js";
import { NS, en, zh } from "./settings-copy.js";
import {} from "./activation-request.js";
import { LocalAgentsPanel } from "./LocalAgentsPanel.js";
import { LocalAgentActivityBadge, LocalAgentActivitySection } from "./LocalAgentActivitySection.js";
import { LocalAgentSessionTabTitle, LocalAgentSessionView } from "./LocalAgentSessionView.js";
import { LocalAgentWorktreeDock } from "./LocalAgentWorktreeDock.js";
import { LocalAgentDelegateToolView, LocalAgentStatusToolView, LocalAgentWorktreeToolView } from "./LocalAgentToolViews.js";
import { LOCAL_AGENT_RUN_ADDRESS_PREFIX, LOCAL_AGENT_RUN_TAB_ID, LOCAL_AGENT_RUN_TAB_KIND, localAgentRunAddress, observeLocalAgentRunsList, parseLocalAgentRunAddress, registerLocalAgentSidebarOpener, } from "./local-agent-runs-client.js";
import { isLocalAgentRunLive } from "../core/local-agent-runs.js";
import { editorStyles } from "./settings-styles.js";
const DELEGATION_COPY = {
    passive: { label: 'delegationPassive', note: 'delegationPassiveNote' },
    'specialist-first': { label: 'delegationSpecialistFirst', note: 'delegationSpecialistNote' },
    orchestrator: { label: 'delegationOrchestrator', note: 'delegationOrchestratorNote' },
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
function DelegationSettings({ t, id, mode, onMode }) {
    return _jsxs("section", { className: "dtr-section", "aria-labelledby": `${id}-title`, children: [_jsx("h3", { id: `${id}-title`, children: t('behaviorTitle') }), _jsx("span", { id: `${id}-mode`, className: "dtr-sr-only", children: t('delegationMode') }), _jsx("div", { role: "radiogroup", "aria-labelledby": `${id}-mode`, className: "dtr-mode-grid", onKeyDown: event => {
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
                }) })] });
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
        React.useSyncExternalStore(subscribeInventory, inventory);
        const state = React.useSyncExternalStore(editor.subscribe, editor.getSnapshot);
        const { catalog, busy: catalogBusy, error: catalogError, revisionPending, confirmedRevision } = React.useSyncExternalStore(directory.subscribe, directory.getSnapshot);
        const awaitingRevision = revisionPending || (confirmedRevision !== undefined && (host.revision === undefined || host.revision < confirmedRevision));
        const instance = React.useId();
        const locale = t('language') === 'zh' ? 'zh' : 'en';
        const draft = state.draft;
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
        const disabled = hostDisabled || state.stale;
        const catalogReady = !!catalog && !catalogBusy && !catalogError;
        if (!draft)
            return _jsx("p", { role: "status", children: state.error?.detail || t(host.status === 'loading' ? 'loading' : 'unavailable') });
        if (view === 'tasks' || view === 'worktrees')
            return null;
        const profile = draft.effortProfile ?? { preset: 'balanced' };
        const agents = (panel) => _jsx(LocalAgentsPanel, { view: panel, t: t, locale: locale, draft: draft, savedAgents: host.value?.routing?.localAgents, disabled: disabled, instance: instance, onChange: localAgents => editor.edit({ ...draft, localAgents }) });
        return _jsxs("div", { className: "dtr-editor", children: [editorStyles, (!view || view === 'basics') && _jsxs("fieldset", { disabled: disabled, className: "dtr-section", children: [_jsx("h2", { children: t('workStyle') }), _jsx(DelegationSettings, { t: t, id: instance, mode: draft.behavior.delegationMode, onMode: delegationMode => editor.editBehavior({ delegationMode }) }), agents('basics'), _jsxs("label", { className: "dtr-field", children: [t('effortProfile'), _jsx(OctopusSelect, { value: profile.preset, disabled: disabled, options: [
                                        { value: 'balanced', label: t('effortBalanced') }, { value: 'fast', label: t('effortFast') }, { value: 'custom', label: t('effortCustom') }
                                    ], onChange: preset => editor.edit({ ...draft, effortProfile: { ...profile, preset: preset } }) })] }), profile.preset === 'custom' && _jsx("div", { className: "dtr-inline", children: ['light', 'standard', 'heavy'].map(tier => _jsxs("label", { children: [t(tier === 'light' ? 'effortLight' : tier === 'heavy' ? 'effortHeavy' : 'effortStandard'), _jsx("input", { value: profile[tier] ?? EFFORT_PRESETS.balanced[tier], onChange: e => editor.edit({ ...draft, effortProfile: { ...profile, [tier]: e.target.value } }) })] }, tier)) })] }), (!view || view === 'routing') && _jsx(ScenarioRoutes, { t: t, editor: editor, draft: draft, catalog: catalog, disabled: disabled, savedAgents: host.value?.routing?.localAgents, children: _jsx(CustomCategoryEditor, { hideTargets: true, t: t, locale: locale, custom: draft.custom, instance: instance, catalog: indexCatalog(catalog), catalogReady: catalogReady, catalogStatus: catalogError, defaultSummary: undefined, disabled: disabled, issue: state.issue, registerField: () => { }, onAdd: seed => editor.addCustomCategory(seed), onUpdate: (id, patch) => editor.updateCustomCategory(id, patch), onRemove: id => editor.removeCustomCategory(id), onModel: () => { }, onEffort: () => { } }) }), (!view || view === 'agents') && _jsxs("section", { className: "dtr-section", children: [_jsx("h2", { children: t('agentsShared') }), agents('agents'), !view && _jsx(AgyAcpSettingsSection, {})] }), (!view || view === 'routing') && _jsxs("details", { className: "dtr-section", children: [_jsx("summary", { children: t('routingAdvanced') }), _jsxs("label", { className: "dtr-check", children: [_jsx("input", { type: "checkbox", disabled: disabled, checked: draft.behavior.guidance, onChange: e => editor.editBehavior({ guidance: e.target.checked }) }), t('guidanceToggle')] }), _jsxs("label", { className: "dtr-field", children: [t('historyLimit'), _jsx("input", { type: "number", min: 1, max: 1000, value: draft.historyLimit, disabled: disabled, onChange: e => editor.edit({ ...draft, historyLimit: e.target.value }) })] }), simulator] }), grantProblem && _jsx(GrantDiagnostics, { id: instance + '-grants', problem: grantProblem, locale: locale, inventory: inventory, recheck: recheck, dirty: state.dirty, openBundle: navigation ? openBundle : undefined }), state.issue && _jsxs("p", { role: "alert", children: [state.issue.section, " \u00B7 ", fieldLabel(t, state.issue.field), " \u00B7 ", state.issue.detail ?? reasonLabel(t, state.issue.reason)] }), state.error && _jsx("p", { role: "alert", children: state.error.detail || t(state.error.kind === 'grantFailed' ? 'grantFailed' : 'refused') }), state.notice && _jsx("p", { role: "status", children: t('saved') }), state.stale && _jsx("p", { role: "status", children: t('stale') }), _jsxs("footer", { className: "dtr-footer", children: [_jsx("button", { type: "button", disabled: state.saving || (!state.stale && !state.dirty), onClick: () => editor.discard(), children: t(state.stale ? 'reload' : 'discardChanges') }), _jsx("button", { className: "dtr-primary", type: "button", disabled: disabled || !!grantProblem || (!needsGrant && !state.dirty), onClick: () => void editor.save({ ...(catalog && { catalog }), catalogReady }), children: t(state.saving ? 'saving' : needsGrant && !state.dirty ? 'repair' : 'save') })] })] });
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
//# sourceMappingURL=client.js.map