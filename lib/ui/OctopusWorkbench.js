import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import * as React from 'react';
import { resolveActiveRegistry } from "../core/active-registry.js";
import { effectiveLocalAgentsConfig, localDiscoveryKey } from "../core/local-agents.js";
import { isLocalAgentRunLive, formatRunDuration, } from "../core/local-agent-runs.js";
import { localStatusView } from "./local-agent-status.js";
import { previewWorkbenchRoute, startWorkbenchRun, useLocalAgentRuns } from "./local-agent-runs-client.js";
import { backToChat, openWorkbench, selectWorkbenchRun, workbenchNavigation } from "./octopus-navigation.js";
import { AgyAcpSettingsSection } from "./agy/index.js";
import { LocalAgentSessionInner } from "./LocalAgentSessionView.js";
import { WorktreeStoragePanel } from "./WorktreeStoragePanel.js";
import { hasPendingWorktree } from "./LocalAgentWorktreeDock.js";
import { OctopusSelect } from "./OctopusSelect.js";
import { executionLabel, phaseLabel } from "./octopus-labels.js";
import { workbenchStyles } from "./octopus-styles.js";
import { formatCompactRelativeTime, groupWorkbenchRuns } from "./workbench-grouping.js";
import { clampRailWidth, RAIL_DEFAULT_WIDTH, RAIL_MAX_WIDTH, RAIL_MIN_WIDTH, readStoredBoolean, readStoredNumber, shouldToggleRailOnKeydown, STORAGE_RAIL_COLLAPSED, STORAGE_RAIL_WIDTH, writeStoredBoolean, writeStoredNumber, } from "./workbench-layout.js";
import { useLocalAgentUnread } from "./local-agent-unread.js";
const tabOrder = ['tasks', 'worktrees', 'basics', 'agents', 'routing'];
const launchLabels = {
    tasks: 'octopusLaunchTasks', worktrees: 'wtWorktrees',
    basics: 'octopusLaunchBasics',
    agents: 'octopusLaunchAgents',
    routing: 'octopusLaunchRouting',
};
const filterLabels = { all: 'octopusAll', live: 'octopusLive', changes: 'octopusPending' };
const tabs = { worktrees: 'wtWorktrees', tasks: 'octopusTasks', basics: 'octopusBasics', agents: 'octopusAgents', routing: 'octopusRouting' };
function useAdapters(config) {
    const store = localStatusView(localDiscoveryKey(effectiveLocalAgentsConfig(config.localAgents)));
    const state = React.useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
    React.useEffect(() => {
        void store.load(false);
    }, [store]);
    return state;
}
export function OctopusIcon() {
    return (_jsxs("svg", { width: "16", height: "16", viewBox: "0 0 20 20", fill: "none", stroke: "currentColor", strokeWidth: "1.5", strokeLinecap: "round", "aria-hidden": true, children: [_jsx("path", { d: "M4.5 10V8a5.5 5.5 0 0111 0v2c0 2 2 3 3 1M5 9.5c0 3-2 4.5-3.5 3M7 12c0 4-2 5-3.5 4M10 12.5v4M13 12c0 4 2 5 3.5 4" }), _jsx("path", { d: "M8 8h.1M12 8h.1", strokeWidth: "2" })] }));
}
export function ActiveRunsBadge({ t }) {
    const { runs } = useLocalAgentRuns();
    const count = runs.filter(r => isLocalAgentRunLive(r.phase)).length;
    const summary = count ? t('octopusActive', { count }) : '';
    return count > 0 ? (_jsx("span", { title: summary, "aria-label": summary, style: {
            fontVariantNumeric: 'tabular-nums',
            fontSize: 12,
            padding: '1px 6px',
            borderRadius: 8,
            background: 'var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.15))',
        }, children: count })) : null;
}
export function WorkbenchLauncher({ t, config, editor }) {
    const adapters = useAdapters(config);
    const runs = useLocalAgentRuns();
    const [inline, setInline] = React.useState(false);
    const ready = adapters.agents?.filter((a) => a.enabled && a.available);
    return (_jsxs("section", { className: "oct-launch", children: [_jsx("style", { children: workbenchStyles }), _jsx("h2", { children: t('title') }), _jsxs("p", { children: [config.reviewed ? t('legacyMode') : config.smart ? t('octopusSmart') : t('octopusFixed'), " \u00B7", ' ', t(effectiveLocalAgentsConfig(config.localAgents).priority === 'local-first' ? 'localAgentsPriorityLocal' : 'localAgentsPriorityDsh')] }), _jsxs("p", { children: [adapters.error ??
                        (ready
                            ? t('octopusReady', {
                                adapters: ready.length,
                                accounts: ready.flatMap((a) => a.accounts ?? []).filter((a) => a.signedIn).length,
                            })
                            : t('localAgentsRefreshing')), ' · ', runs.error ?? t('octopusActive', { count: runs.runs.filter((r) => isLocalAgentRunLive(r.phase)).length })] }), _jsx("nav", { children: tabOrder.map((tab, index) => (_jsx("button", { className: index === 0 ? 'oct-primary' : undefined, onClick: () => openWorkbench(tab), children: t(launchLabels[tab]) }, tab))) }), _jsxs("details", { onToggle: (e) => setInline(e.currentTarget.open), children: [_jsx("summary", { children: t('octopusInline') }), inline && editor] })] }));
}
function TaskForm({ simulator, config, agents, t, onStarted, }) {
    const categories = React.useMemo(() => resolveActiveRegistry(config), [config]);
    const [agent, setAgent] = React.useState('');
    const [resetEpoch, setResetEpoch] = React.useState(0);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState('');
    const [selection, setSelection] = React.useState();
    const clearFeedback = React.useCallback(() => {
        setSelection(undefined);
        setError('');
    }, []);
    const accounts = [
        ...new Set(agents.filter((a) => !agent || a.id === agent).flatMap((a) => a.accounts?.map((ac) => ac.accountId) ?? [])),
    ];
    const submit = async (event) => {
        event.preventDefault();
        const form = event.currentTarget;
        const fields = new FormData(form);
        const value = (key) => String(fields.get(key) ?? '').trim();
        const args = {};
        for (const key of ['agent', 'accountId', 'model', 'effort', 'category', 'workload'])
            if (value(key))
                args[key] = value(key);
        const depth = value('depth');
        if (depth === 'complex' || depth === 'routine')
            args.depth = depth;
        const writeMode = value('writeMode');
        if (writeMode === 'workspace-write' || writeMode === 'read-only' || writeMode === 'worktree')
            args.writeMode = writeMode;
        const approval = value('approvalPolicy');
        if (approval === 'auto' || approval === 'review' || approval === 'file-only')
            args.approvalPolicy = approval;
        if (fields.has('strict'))
            args.requiresStrictReadOnly = true;
        if (fields.has('resume'))
            args.requiresResume = true;
        setBusy(true);
        setError('');
        setSelection(undefined);
        try {
            if (simulator)
                setSelection((await previewWorkbenchRoute(args)).selection);
            else {
                const result = await startWorkbenchRun({
                    ...args,
                    prompt: value('prompt'),
                    ...(value('cwd') ? { cwd: value('cwd') } : {}),
                });
                form.reset();
                setAgent('');
                setResetEpoch((n) => n + 1);
                openWorkbench('tasks', result.runId);
                onStarted?.();
            }
        }
        catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        }
        finally {
            setBusy(false);
        }
    };
    const pins = (_jsxs(_Fragment, { children: [_jsxs("label", { children: [t('octopusExecutor'), _jsx(OctopusSelect, { name: "agent", "aria-label": t('octopusExecutor'), disabled: busy, searchable: false, value: agent, onChange: (next) => {
                            setAgent(next);
                            clearFeedback();
                        }, options: [
                            { value: '', label: t('octopusAuto') },
                            ...agents.map((a) => ({ value: a.id, label: a.label })),
                        ] })] }), _jsxs("label", { children: [t('octopusAccount'), _jsx(OctopusSelect, { name: "accountId", "aria-label": t('octopusAccount'), disabled: busy, defaultValue: "", onChange: clearFeedback, options: [
                            { value: '', label: t('octopusAuto') },
                            ...accounts.map((a) => ({ value: a, label: a })),
                        ] }, `${resetEpoch}:${agent}`)] })] }));
    const defaultCategory = categories.byId.has('deep') ? 'deep' : (categories.entries[0]?.id ?? '');
    return (_jsxs("form", { className: "oct-form", onSubmit: submit, onChange: clearFeedback, children: [_jsxs("fieldset", { disabled: busy, children: [!simulator && (_jsxs("label", { children: [t('octopusGoal'), _jsx("textarea", { name: "prompt", required: true, rows: 3, placeholder: t('octopusPrompt') })] })), _jsxs("label", { children: [t('localAgentsFactCategory'), _jsx(OctopusSelect, { name: "category", "aria-label": t('localAgentsFactCategory'), disabled: busy, defaultValue: defaultCategory, minMenuWidth: 210, onChange: clearFeedback, options: categories.entries.map((c) => ({
                                    value: c.id,
                                    label: t('language') === 'zh' ? c.nameZh : c.nameEn,
                                    detail: c.id,
                                })) }, `cat:${resetEpoch}`)] }), simulator ? (_jsxs(_Fragment, { children: [pins, _jsxs("label", { children: [t('octopusDepth'), _jsx(OctopusSelect, { name: "depth", "aria-label": t('octopusDepth'), disabled: busy, searchable: false, defaultValue: "routine", onChange: clearFeedback, options: [
                                            { value: 'routine', label: t('octopusRoutine') },
                                            { value: 'complex', label: t('octopusComplex') },
                                        ] }, `depth:${resetEpoch}`)] }), _jsxs("label", { children: [t('octopusWorkload'), _jsx(OctopusSelect, { name: "workload", "aria-label": t('octopusWorkload'), disabled: busy, searchable: false, defaultValue: "repository-code", onChange: clearFeedback, options: ['repository-code', 'general', 'terminal', 'visual', 'prose'].map((w, i) => ({
                                            value: w,
                                            label: t(['octopusWorkCode', 'octopusWorkGeneral', 'octopusWorkTerminal', 'octopusWorkVisual', 'octopusWorkProse'][i]),
                                        })) }, `workload:${resetEpoch}`)] }), _jsxs("label", { children: [_jsx("input", { type: "checkbox", name: "strict" }), t('octopusStrict')] }), _jsxs("label", { children: [_jsx("input", { type: "checkbox", name: "resume" }), t('octopusResume')] })] })) : (_jsxs("details", { children: [_jsx("summary", { children: t('octopusAdvanced') }), pins, _jsxs("label", { children: [t('localAgentsFactModel'), _jsx("input", { name: "model", placeholder: t('octopusAuto') })] }), _jsxs("label", { children: [t('octopusEffort'), _jsx("input", { name: "effort", placeholder: t('octopusAuto') })] }), _jsxs("label", { children: [t('localAgentsFactMode'), _jsx(OctopusSelect, { name: "writeMode", "aria-label": t('localAgentsFactMode'), disabled: busy, searchable: false, defaultValue: "", onChange: clearFeedback, options: [
                                            { value: '', label: t('octopusDefaultWrite') },
                                            ...['worktree', 'read-only', 'workspace-write'].map((w) => ({
                                                value: w,
                                                label: executionLabel(w, t),
                                            })),
                                        ] }, `write:${resetEpoch}`)] }), _jsxs("label", { children: [t('octopusApproval'), _jsx(OctopusSelect, { name: "approvalPolicy", "aria-label": t('octopusApproval'), disabled: busy, searchable: false, defaultValue: "", onChange: clearFeedback, options: [
                                            { value: '', label: t('octopusDefault') },
                                            ...['auto', 'review', 'file-only'].map((p) => ({
                                                value: p,
                                                label: executionLabel(p, t),
                                            })),
                                        ] }, `approval:${resetEpoch}`)] }), _jsxs("label", { children: [t('octopusCwd'), _jsx("input", { name: "cwd", placeholder: "cwd" })] })] })), _jsx("button", { className: "oct-primary", disabled: busy || !categories.entries.length, children: busy ? '…' : t(simulator ? 'octopusSimulate' : 'octopusStart') })] }), error && _jsx("p", { role: "alert", children: error }), selection && (_jsxs("section", { "aria-live": "polite", children: [_jsx("strong", { children: [selection.agentLabel, selection.accountId, selection.model, selection.effort]
                            .filter(Boolean)
                            .join(' · ') }), _jsx("p", { children: executionLabel(selection.explanation.summary, t) }), _jsxs("p", { children: [executionLabel(selection.writeBoundary, t), " \u00B7 ", executionLabel(selection.approvalPolicy, t)] }), selection.explanation.excluded.length > 0 && (_jsx("ul", { children: selection.explanation.excluded.map((e, i) => (_jsx("li", { children: [e.agent, e.accountId, e.reason, e.detail].filter(Boolean).join(' · ') }, i))) }))] }))] }));
}
function WorkbenchIcon({ name }) {
    const paths = {
        search: _jsxs(_Fragment, { children: [_jsx("circle", { cx: "7", cy: "7", r: "4.5" }), _jsx("path", { d: "m10.5 10.5 3.2 3.2" })] }),
        branch: _jsxs(_Fragment, { children: [_jsx("circle", { cx: "4", cy: "3", r: "1.5" }), _jsx("circle", { cx: "12", cy: "4", r: "1.5" }), _jsx("circle", { cx: "4", cy: "13", r: "1.5" }), _jsx("path", { d: "M4 4.5v7M12 5.5c0 4-8 2-8 6" })] }),
        trash: _jsx(_Fragment, { children: _jsx("path", { d: "M3 4.5h10M6 4.5V3h4v1.5M5 6.5v6h6v-6M7 7.5v3.5M9 7.5v3.5" }) }),
        chevron: _jsx("path", { d: "m6 4 4 4-4 4" }),
        session: _jsx("path", { d: "M3 3.5h10v7H8l-3 2v-2H3z" }),
        sidebar: _jsxs(_Fragment, { children: [_jsx("rect", { x: "2", y: "2.75", width: "12", height: "10.5", rx: "1.8" }), _jsx("path", { d: "M6 2.75v10.5" })] }),
    };
    return _jsx("svg", { viewBox: "0 0 16 16", width: "16", height: "16", fill: "none", stroke: "currentColor", strokeWidth: "1.35", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", children: paths[name] });
}
function WorkbenchModal({ title, close, children }) {
    const ref = React.useRef(null);
    const closeRef = React.useRef(close);
    closeRef.current = close;
    React.useEffect(() => {
        const previous = document.activeElement;
        const modal = ref.current;
        modal?.querySelector('button, input, textarea')?.focus();
        const keydown = (event) => {
            if (event.key === 'Escape') {
                if (event.defaultPrevented)
                    return;
                event.preventDefault();
                closeRef.current();
            }
            if (event.key !== 'Tab' || !modal)
                return;
            const focusable = Array.from(modal.querySelectorAll('button:not(:disabled), input:not(:disabled), textarea:not(:disabled), [tabindex="0"]'));
            if (!focusable.length) {
                event.preventDefault();
                modal.focus();
                return;
            }
            const first = focusable[0], last = focusable[focusable.length - 1];
            if (!modal.contains(document.activeElement)) {
                event.preventDefault();
                first.focus();
            }
            else if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            }
            else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        };
        document.addEventListener('keydown', keydown);
        return () => { document.removeEventListener('keydown', keydown); previous?.focus(); };
    }, []);
    return _jsx("div", { className: "oct-modal-backdrop", onMouseDown: event => { if (event.target === event.currentTarget)
            close(); }, children: _jsx("div", { ref: ref, className: "oct-modal", role: "dialog", "aria-modal": "true", "aria-label": title, tabIndex: -1, children: children }) });
}
export function OctopusWorkbench({ t, config, renderEditor, sessionsById }) {
    const { activeTab, selectedRunId } = React.useSyncExternalStore(workbenchNavigation.subscribe, workbenchNavigation.snapshot, workbenchNavigation.snapshot);
    const list = useLocalAgentRuns();
    const unread = useLocalAgentUnread();
    const adapters = useAdapters(config);
    const [filter, setFilter] = React.useState('all');
    const [query, setQuery] = React.useState('');
    const [newTaskOpen, setNewTaskOpen] = React.useState(false);
    const [target, setTarget] = React.useState(null);
    const [discardBranch, setDiscardBranch] = React.useState('');
    const [deleting, setDeleting] = React.useState(false);
    const [deleteError, setDeleteError] = React.useState('');
    const [collapsed, setCollapsed] = React.useState({});
    const [railCollapsed, setRailCollapsed] = React.useState(() => readStoredBoolean(STORAGE_RAIL_COLLAPSED, false));
    const [railWidth, setRailWidth] = React.useState(() => readStoredNumber(STORAGE_RAIL_WIDTH, RAIL_MIN_WIDTH, RAIL_MAX_WIDTH, RAIL_DEFAULT_WIDTH));
    const [draggingRail, setDraggingRail] = React.useState(false);
    const [fullDiffOpen, setFullDiffOpen] = React.useState(false);
    const [fullDiffFocusFile, setFullDiffFocusFile] = React.useState(null);
    const [now, setNow] = React.useState(() => Date.now());
    const [agentsVisited, setAgentsVisited] = React.useState(activeTab === 'agents');
    React.useEffect(() => {
        if (activeTab === 'agents')
            setAgentsVisited(true);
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
        if (typeof window === 'undefined')
            return;
        const onKeyDown = (event) => {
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
    const startRailResize = (event) => {
        if (event.button !== 0 || railCollapsed)
            return;
        event.preventDefault();
        const startX = event.clientX;
        const startWidth = railWidth;
        let latest = startWidth;
        setDraggingRail(true);
        document.body.style.userSelect = 'none';
        document.body.style.cursor = 'col-resize';
        const onMove = (moveEvent) => {
            latest = clampRailWidth(startWidth + (moveEvent.clientX - startX));
            setRailWidth(latest);
        };
        const onUp = () => {
            setDraggingRail(false);
            document.body.style.userSelect = '';
            document.body.style.cursor = '';
            writeStoredNumber(STORAGE_RAIL_WIDTH, latest);
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
        };
        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onUp);
    };
    const closeNew = React.useCallback(() => setNewTaskOpen(false), []);
    const closeDelete = React.useCallback(() => { if (!deleting) {
        setTarget(null);
        setDeleteError('');
    } }, [deleting]);
    const requestDelete = (next) => { setDiscardBranch(''); setDeleteError(''); setTarget(next); };
    const openFullDiff = React.useCallback((file) => {
        setFullDiffFocusFile(file ?? null);
        setFullDiffOpen(true);
    }, []);
    const closeFullDiff = React.useCallback(() => {
        setFullDiffOpen(false);
    }, []);
    const clearFullDiffFocus = React.useCallback(() => {
        setFullDiffFocusFile(null);
    }, []);
    const counts = { all: list.runs.length, live: list.runs.filter(r => isLocalAgentRunLive(r.phase)).length, changes: list.runs.filter(hasPendingWorktree).length };
    const filteredRuns = list.runs.filter(r => filter === 'all' || (filter === 'live' ? isLocalAgentRunLive(r.phase) : hasPendingWorktree(r)));
    const options = { locale: t('language'), unreadIds: unread.unreadIds };
    const allGroups = groupWorkbenchRuns(list.runs, sessionsById, options);
    const groups = groupWorkbenchRuns(filteredRuns, sessionsById, { ...options, query });
    const recentGroups = new Set([...allGroups].sort((a, b) => b.latestActivityAt - a.latestActivityAt).slice(0, 3).map(group => group.key));
    const selected = selectedRunId && (list.loading || list.runs.some(run => run.runId === selectedRunId)) ? selectedRunId : list.runs[0]?.runId;
    React.useEffect(() => {
        setFullDiffOpen(false);
        setFullDiffFocusFile(null);
    }, [selected]);
    const selectedGroup = allGroups.find(group => group.runs.some(run => run.runId === selected));
    const targetRun = target?.kind === 'run' ? list.runs.find(run => run.runId === target.run.runId) ?? target.run : undefined;
    const confirmDelete = async () => {
        if (!target || deleting)
            return;
        setDeleting(true);
        setDeleteError('');
        const ids = target.kind === 'run' ? [target.run.runId] : target.group.settledDeletableIds;
        const deleted = new Set();
        const failures = [];
        for (const id of ids) {
            const result = await list.deleteRun(id, target.kind === 'run' ? { discardWorktree: Boolean(discardBranch && targetRun?.worktree?.status === 'active' && targetRun.worktree.branch === discardBranch) } : { onlySettled: true });
            if (result.ok)
                deleted.add(id);
            else
                failures.push(result.error);
        }
        if (selected && deleted.has(selected))
            selectWorkbenchRun(list.runs.find(run => !deleted.has(run.runId))?.runId);
        setDeleting(false);
        if (failures.length) {
            setDeleteError(failures.join(' · '));
            if (target.kind === 'group')
                setTarget({ kind: 'group', group: { ...target.group, settledDeletableIds: ids.filter(id => !deleted.has(id)) } });
        }
        else
            setTarget(null);
    };
    const showFullDiff = Boolean(fullDiffOpen && selected);
    return _jsxs("main", { className: "oct-workbench", children: [_jsx("style", { children: workbenchStyles }), _jsxs("header", { className: "oct-bar", children: [_jsxs("div", { className: "oct-bar-brand", children: [activeTab === 'tasks' && !showFullDiff && (_jsx("button", { type: "button", className: "oct-rail-toggle", "aria-label": t('octopusToggleSidebar'), title: t('octopusToggleSidebar'), "aria-expanded": !railCollapsed, onClick: toggleRail, children: _jsx(WorkbenchIcon, { name: "sidebar" }) })), _jsxs("h1", { children: [_jsx(OctopusIcon, {}), " ", t('octopusWorkbenchTitle')] })] }), _jsx("nav", { className: "oct-tabs", "aria-label": t('octopusNavLabel'), children: tabOrder.map(tab => _jsx("button", { "aria-current": activeTab === tab ? 'page' : undefined, onClick: () => { setFullDiffOpen(false); openWorkbench(tab); }, children: t(tabs[tab]) }, tab)) }), _jsx("button", { className: "oct-back", onClick: backToChat, children: t('octopusBack') })] }), activeTab === 'tasks' ? _jsxs("div", { className: "oct-tasks", "data-rail-collapsed": railCollapsed, "data-full-diff": showFullDiff, style: { '--oct-rail-width': `${railWidth}px` }, children: [_jsxs("aside", { className: "oct-rail", hidden: railCollapsed || showFullDiff, children: [_jsxs("div", { className: "oct-rail-toolbar", children: [_jsxs("label", { className: "oct-search", children: [_jsx(WorkbenchIcon, { name: "search" }), _jsx("input", { "aria-label": t('octopusSearchRuns'), placeholder: t('octopusSearchRuns'), value: query, onChange: event => setQuery(event.currentTarget.value) }), query && _jsx("button", { type: "button", "aria-label": t('octopusClearSearch'), onClick: () => setQuery(''), children: "\u00D7" })] }), _jsxs("button", { className: "oct-new", type: "button", "aria-expanded": newTaskOpen, onClick: () => setNewTaskOpen(true), children: ["+ ", t('octopusNew')] })] }), _jsx("div", { className: "oct-filters", children: ['all', 'live', 'changes'].map(key => _jsxs("button", { type: "button", "aria-pressed": filter === key, onClick: () => setFilter(key), children: [t(filterLabels[key]), " ", _jsx("span", { children: counts[key] })] }, key)) }), list.error && _jsx("p", { role: "alert", children: list.error }), adapters.error && _jsx("p", { role: "alert", children: adapters.error }), !groups.length && query && _jsx("p", { className: "oct-no-matches", children: t('octopusNoMatches') }), groups.map(group => {
                                const fullGroup = allGroups.find(item => item.key === group.key) ?? group;
                                const expanded = query.trim() ? true : !(collapsed[group.key] ?? !(group.runs.some(run => run.runId === selected) || group.liveCount > 0 || recentGroups.has(group.key)));
                                const status = group.liveCount ? 'live' : group.pendingMergeCount ? 'pending' : group.hasUnread ? 'unread' : '';
                                return _jsxs("section", { className: "oct-group", children: [_jsxs("div", { className: "oct-group-header", children: [_jsxs("button", { type: "button", className: "oct-group-toggle", "aria-expanded": expanded, onClick: () => setCollapsed(prev => ({ ...prev, [group.key]: expanded })), children: [_jsx("span", { className: "oct-chevron", "data-expanded": expanded, children: _jsx(WorkbenchIcon, { name: "chevron" }) }), _jsx(WorkbenchIcon, { name: "session" }), _jsx("span", { className: "oct-group-title", title: group.title, children: group.title }), _jsx("span", { className: "oct-group-count", children: group.totalCount }), !expanded && status && _jsx("span", { className: "oct-group-status", "data-status": status })] }), fullGroup.settledDeletableIds.length > 0 && _jsx("button", { type: "button", className: "oct-group-clear oct-icon-button oct-icon-danger", "aria-label": t('octopusClearSettled'), title: t('octopusClearSettled'), onClick: () => requestDelete({ kind: 'group', group: fullGroup }), children: _jsx(WorkbenchIcon, { name: "trash" }) })] }), expanded && _jsx("div", { className: "oct-group-runs", children: group.runs.map(run => {
                                                const tooltip = [run.description, [run.agentLabel, run.model, run.effort].filter(Boolean).join(' · '), executionLabel(run.evidence?.writeBoundary ?? (run.worktree ? 'worktree' : run.readOnly ? 'read-only' : 'workspace-write'), t), formatRunDuration(run.durationMs ?? ((run.finishedAt ?? now) - run.startedAt)), run.worktree?.branch].filter(Boolean).join('\n');
                                                return _jsxs("div", { className: "oct-run", "data-selected": run.runId === selected, children: [_jsxs("button", { type: "button", className: "oct-run-main", "aria-pressed": run.runId === selected, title: tooltip, onClick: () => openWorkbench('tasks', run.runId), children: [_jsx("span", { className: "oct-run-dot", "data-phase": run.phase, "data-unread": unread.unreadIds.has(run.runId), "aria-label": phaseLabel(run.phase, t) }), _jsx("span", { className: "oct-run-title", children: run.description }), _jsxs("span", { className: "oct-run-rest", children: [run.worktree?.status === 'active' && _jsx("span", { className: "oct-branch-icon", children: _jsx(WorkbenchIcon, { name: "branch" }) }), _jsx("time", { children: formatCompactRelativeTime(run.finishedAt ?? run.updatedAt ?? run.startedAt, now, t('language')) })] })] }), _jsx("button", { type: "button", className: "oct-run-delete oct-icon-button oct-icon-danger", "aria-label": t('octopusDelete'), title: t('octopusDelete'), onClick: event => { event.stopPropagation(); requestDelete({ kind: 'run', run }); }, children: _jsx(WorkbenchIcon, { name: "trash" }) })] }, run.runId);
                                            }) })] }, group.key);
                            }), !railCollapsed && !showFullDiff && (_jsx("div", { className: "oct-rail-resizer", role: "separator", tabIndex: 0, "aria-orientation": "vertical", "aria-label": t('octopusResizeSidebar'), "aria-valuenow": railWidth, "aria-valuemin": RAIL_MIN_WIDTH, "aria-valuemax": RAIL_MAX_WIDTH, "data-dragging": draggingRail, onPointerDown: startRailResize, onDoubleClick: () => {
                                    setRailWidth(RAIL_DEFAULT_WIDTH);
                                    writeStoredNumber(STORAGE_RAIL_WIDTH, RAIL_DEFAULT_WIDTH);
                                }, onKeyDown: (event) => {
                                    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                                        event.preventDefault();
                                        const next = clampRailWidth(railWidth + (event.key === 'ArrowRight' ? 12 : -12));
                                        setRailWidth(next);
                                        writeStoredNumber(STORAGE_RAIL_WIDTH, next);
                                    }
                                } }))] }), selected ? (_jsx(LocalAgentSessionInner, { workbench: true, runId: selected, t: t, parentSessionTitle: selectedGroup?.title, onRequestDelete: run => requestDelete({ kind: 'run', run }), fullDiffOpen: showFullDiff, fullDiffFocusFile: fullDiffFocusFile, onOpenFullDiff: openFullDiff, onCloseFullDiff: closeFullDiff, onFullDiffFocusHandled: clearFullDiffFocus }, selected)) : (_jsx("p", { className: "oct-empty", children: t('octopusEmpty') }))] }) : null, activeTab === 'worktrees' && _jsx("div", { className: "oct-page", children: _jsx("div", { className: "oct-page-inner", children: _jsx(WorktreeStoragePanel, { t: t, sessionsById: sessionsById }) }) }), _jsx("div", { className: "oct-page", hidden: activeTab === 'tasks' || activeTab === 'worktrees', children: _jsxs("div", { className: "oct-page-inner", children: [renderEditor(activeTab, _jsx(TaskForm, { simulator: true, config: config, agents: adapters.agents ?? [], t: t })), agentsVisited && _jsx("div", { className: "oct-agy-section", hidden: activeTab !== 'agents', children: _jsx(AgyAcpSettingsSection, {}) })] }) }), newTaskOpen && _jsxs(WorkbenchModal, { title: t('octopusNew'), close: closeNew, children: [_jsxs("div", { className: "oct-modal-head", children: [_jsx("h2", { children: t('octopusNew') }), _jsx("button", { type: "button", className: "oct-icon-button", "aria-label": t('octopusClose'), onClick: closeNew, children: "\u00D7" })] }), _jsx(TaskForm, { config: config, agents: adapters.agents ?? [], t: t, onStarted: closeNew })] }), target && _jsxs(WorkbenchModal, { title: t(target.kind === 'run' ? 'octopusDeleteConfirm' : 'octopusClearConfirm'), close: closeDelete, children: [_jsxs("div", { className: "oct-modal-head", children: [_jsx("h2", { children: t(target.kind === 'run' ? 'octopusDeleteConfirm' : 'octopusClearConfirm') }), _jsx("button", { type: "button", className: "oct-icon-button", "aria-label": t('octopusClose'), disabled: deleting, onClick: closeDelete, children: "\u00D7" })] }), target.kind === 'run' && targetRun ? _jsxs(_Fragment, { children: [_jsx("p", { children: t('octopusDeleteDescription') }), _jsxs("p", { className: "oct-delete-title", children: [_jsx("strong", { children: targetRun.description }), _jsx("br", {}), _jsx("span", { children: [targetRun.agentLabel, targetRun.model, targetRun.effort].filter(Boolean).join(' · ') })] }), isLocalAgentRunLive(targetRun.phase) && _jsx("p", { className: "oct-delete-warning", children: t('octopusDeleteLive') }), targetRun.worktree?.status === 'active' && _jsxs(_Fragment, { children: [_jsxs("code", { className: "oct-branch-pill", children: [_jsx(WorkbenchIcon, { name: "branch" }), targetRun.worktree.branch] }), _jsxs("label", { className: "oct-discard-option", children: [_jsx("input", { type: "checkbox", checked: discardBranch === targetRun.worktree.branch, disabled: deleting, onChange: event => setDiscardBranch(event.currentTarget.checked ? targetRun.worktree.branch : '') }), t('octopusDiscardWithDelete')] })] })] }) : target.kind === 'group' && _jsx("p", { children: t('octopusClearDescription', { title: target.group.title, count: target.group.settledDeletableIds.length }) }), deleteError && _jsx("p", { role: "alert", children: deleteError }), _jsxs("div", { className: "oct-modal-actions", children: [_jsx("button", { type: "button", disabled: deleting, onClick: closeDelete, children: t('localAgentsWorktreeCancel') }), _jsx("button", { type: "button", className: "oct-danger", disabled: deleting, onClick: event => { event.currentTarget.closest('[role="dialog"]')?.focus(); void confirmDelete(); }, children: deleting ? t('octopusDeleting') : t('octopusDeleteAction') })] })] })] });
}
//# sourceMappingURL=OctopusWorkbench.js.map