import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import * as React from 'react';
import { resolveActiveRegistry } from "../core/active-registry.js";
import { effectiveLocalAgentsConfig, localDiscoveryKey } from "../core/local-agents.js";
import { isLocalAgentRunLive, } from "../core/local-agent-runs.js";
import { localStatusView } from "./local-agent-status.js";
import { previewWorkbenchRoute, startWorkbenchRun, useLocalAgentRuns } from "./local-agent-runs-client.js";
import { backToChat, openWorkbench, workbenchNavigation } from "./octopus-navigation.js";
import { AgyAcpSettingsSection } from "./agy/index.js";
import { LocalAgentSessionInner } from "./LocalAgentSessionView.js";
import { executionLabel, phaseLabel } from "./octopus-labels.js";
import { workbenchStyles } from "./octopus-styles.js";
const tabOrder = ['tasks', 'basics', 'agents', 'routing'];
const launchLabels = {
    tasks: 'octopusLaunchTasks',
    basics: 'octopusLaunchBasics',
    agents: 'octopusLaunchAgents',
    routing: 'octopusLaunchRouting',
};
const filterLabels = { all: 'octopusAll', live: 'octopusLive', changes: 'octopusPending' };
const tabs = { tasks: 'octopusTasks', basics: 'octopusBasics', agents: 'octopusAgents', routing: 'octopusRouting' };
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
export function ActiveRunsBadge() {
    const count = useLocalAgentRuns().runs.filter((r) => isLocalAgentRunLive(r.phase)).length;
    return count > 0 ? (_jsx("span", { style: {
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
function TaskForm({ simulator, config, agents, t, }) {
    const categories = React.useMemo(() => resolveActiveRegistry(config), [config]);
    const [agent, setAgent] = React.useState('');
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState('');
    const [selection, setSelection] = React.useState();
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
                openWorkbench('tasks', result.runId);
            }
        }
        catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        }
        finally {
            setBusy(false);
        }
    };
    const pins = (_jsxs(_Fragment, { children: [_jsxs("label", { children: [t('octopusExecutor'), _jsxs("select", { name: "agent", value: agent, onChange: (e) => setAgent(e.target.value), children: [_jsx("option", { value: "", children: t('octopusAuto') }), agents.map((a) => (_jsx("option", { value: a.id, children: a.label }, a.id)))] })] }), _jsxs("label", { children: [t('octopusAccount'), _jsxs("select", { name: "accountId", children: [_jsx("option", { value: "", children: t('octopusAuto') }), accounts.map((a) => (_jsx("option", { children: a }, a)))] }, agent)] })] }));
    return (_jsxs("form", { className: "oct-form", onSubmit: submit, onChange: () => {
            setSelection(undefined);
            setError('');
        }, children: [_jsxs("fieldset", { disabled: busy, children: [!simulator && (_jsxs("label", { children: [t('octopusGoal'), _jsx("textarea", { name: "prompt", required: true, rows: 3, placeholder: t('octopusPrompt') })] })), _jsxs("label", { children: [t('localAgentsFactCategory'), _jsx("select", { name: "category", defaultValue: categories.byId.has('deep') ? 'deep' : categories.entries[0]?.id, children: categories.entries.map((c) => (_jsx("option", { value: c.id, children: t('language') === 'zh' ? c.nameZh : c.nameEn }, c.id))) })] }), simulator ? (_jsxs(_Fragment, { children: [pins, _jsxs("label", { children: [t('octopusDepth'), _jsxs("select", { name: "depth", children: [_jsx("option", { value: "routine", children: t('octopusRoutine') }), _jsx("option", { value: "complex", children: t('octopusComplex') })] })] }), _jsxs("label", { children: [t('octopusWorkload'), _jsx("select", { name: "workload", children: ['repository-code', 'general', 'terminal', 'visual', 'prose'].map((w, i) => (_jsx("option", { value: w, children: t(['octopusWorkCode', 'octopusWorkGeneral', 'octopusWorkTerminal', 'octopusWorkVisual', 'octopusWorkProse'][i]) }, w))) })] }), _jsxs("label", { children: [_jsx("input", { type: "checkbox", name: "strict" }), t('octopusStrict')] }), _jsxs("label", { children: [_jsx("input", { type: "checkbox", name: "resume" }), t('octopusResume')] })] })) : (_jsxs("details", { children: [_jsx("summary", { children: t('octopusAdvanced') }), pins, _jsxs("label", { children: [t('localAgentsFactModel'), _jsx("input", { name: "model", placeholder: t('octopusAuto') })] }), _jsxs("label", { children: [t('octopusEffort'), _jsx("input", { name: "effort", placeholder: t('octopusAuto') })] }), _jsxs("label", { children: [t('localAgentsFactMode'), _jsxs("select", { name: "writeMode", children: [_jsx("option", { value: "", children: t('octopusDefaultWrite') }), ['worktree', 'read-only', 'workspace-write'].map((w) => (_jsx("option", { value: w, children: executionLabel(w, t) }, w)))] })] }), _jsxs("label", { children: [t('octopusApproval'), _jsxs("select", { name: "approvalPolicy", children: [_jsx("option", { value: "", children: t('octopusDefault') }), ['auto', 'review', 'file-only'].map((p) => (_jsx("option", { value: p, children: executionLabel(p, t) }, p)))] })] }), _jsxs("label", { children: [t('octopusCwd'), _jsx("input", { name: "cwd", placeholder: "cwd" })] })] })), _jsx("button", { className: "oct-primary", disabled: busy || !categories.entries.length, children: busy ? '…' : t(simulator ? 'octopusSimulate' : 'octopusStart') })] }), error && _jsx("p", { role: "alert", children: error }), selection && (_jsxs("section", { "aria-live": "polite", children: [_jsx("strong", { children: [selection.agentLabel, selection.accountId, selection.model, selection.effort]
                            .filter(Boolean)
                            .join(' · ') }), _jsx("p", { children: executionLabel(selection.explanation.summary, t) }), _jsxs("p", { children: [executionLabel(selection.writeBoundary, t), " \u00B7 ", executionLabel(selection.approvalPolicy, t)] }), selection.explanation.excluded.length > 0 && (_jsx("ul", { children: selection.explanation.excluded.map((e, i) => (_jsx("li", { children: [e.agent, e.accountId, e.reason, e.detail].filter(Boolean).join(' · ') }, i))) }))] }))] }));
}
export function OctopusWorkbench({ t, config, renderEditor }) {
    const { activeTab, selectedRunId } = React.useSyncExternalStore(workbenchNavigation.subscribe, workbenchNavigation.snapshot, workbenchNavigation.snapshot);
    const list = useLocalAgentRuns();
    const adapters = useAdapters(config);
    const [filter, setFilter] = React.useState('all');
    const [newTaskOpen, setNewTaskOpen] = React.useState(false);
    const [agentsVisited, setAgentsVisited] = React.useState(activeTab === 'agents');
    React.useEffect(() => { if (activeTab === 'agents')
        setAgentsVisited(true); }, [activeTab]);
    const counts = { all: list.runs.length, live: list.runs.filter(r => isLocalAgentRunLive(r.phase)).length, changes: list.runs.filter(r => r.worktree?.status === 'active' && !isLocalAgentRunLive(r.phase)).length };
    const runs = list.runs.filter((r) => filter === 'all' ||
        (filter === 'live'
            ? isLocalAgentRunLive(r.phase)
            : r.worktree?.status === 'active' && !isLocalAgentRunLive(r.phase)));
    const selected = selectedRunId ?? runs[0]?.runId;
    return (_jsxs("main", { className: "oct-workbench", children: [_jsx("style", { children: workbenchStyles }), _jsxs("header", { className: "oct-bar", children: [_jsxs("h1", { children: [_jsx(OctopusIcon, {}), " ", t('octopusWorkbenchTitle')] }), _jsx("nav", { className: "oct-tabs", "aria-label": t('octopusNavLabel'), children: tabOrder.map((tab) => (_jsx("button", { "aria-current": activeTab === tab ? 'page' : undefined, onClick: () => openWorkbench(tab), children: t(tabs[tab]) }, tab))) }), _jsx("button", { className: "oct-back", onClick: backToChat, children: t('octopusBack') })] }), activeTab === 'tasks' ? (_jsxs("div", { className: "oct-tasks", children: [_jsxs("aside", { className: "oct-rail", children: [_jsxs("button", { className: "oct-new oct-primary", type: "button", "aria-expanded": newTaskOpen, onClick: () => setNewTaskOpen(value => !value), children: ["+ ", t('octopusNew')] }), newTaskOpen && _jsx(TaskForm, { config: config, agents: adapters.agents ?? [], t: t }), _jsx("h3", { children: t('octopusParallel') }), _jsx("div", { className: "oct-filters", children: ['all', 'live', 'changes'].map((key) => (_jsxs("button", { "aria-pressed": filter === key, onClick: () => setFilter(key), children: [t(filterLabels[key]), " ", _jsx("span", { children: counts[key] })] }, key))) }), list.error && _jsx("p", { role: "alert", children: list.error }), adapters.error && _jsx("p", { role: "alert", children: adapters.error }), runs.map((run) => (_jsxs("button", { className: "oct-run", "aria-pressed": run.runId === selected, onClick: () => openWorkbench('tasks', run.runId), children: [_jsxs("small", { className: "oct-phase", "data-phase": run.phase, children: [_jsx("span", { "aria-hidden": "true" }), phaseLabel(run.phase, t)] }), _jsx("strong", { children: run.description }), _jsx("span", { children: [run.agentLabel, run.model].filter(Boolean).join(' · ') }), _jsx("small", { children: executionLabel(run.evidence?.writeBoundary ?? (run.worktree ? 'worktree' : undefined), t) })] }, run.runId)))] }), selected ? (_jsx(LocalAgentSessionInner, { workbench: true, runId: selected, t: t }, selected)) : (_jsx("p", { className: "oct-empty", children: t('octopusEmpty') }))] })) : null, _jsx("div", { className: "oct-page", hidden: activeTab === 'tasks', children: _jsxs("div", { className: "oct-page-inner", children: [renderEditor(activeTab, _jsx(TaskForm, { simulator: true, config: config, agents: adapters.agents ?? [], t: t })), agentsVisited && _jsx("div", { className: "oct-agy-section", hidden: activeTab !== 'agents', children: _jsx(AgyAcpSettingsSection, {}) })] }) })] }));
}
//# sourceMappingURL=OctopusWorkbench.js.map