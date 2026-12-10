import { jsxs as _jsxs, jsx as _jsx } from "react/jsx-runtime";
import * as React from 'react';
import { BUILTIN_LIST } from "../core/categories.js";
import { effectiveLocalAgentsConfig, localDiscoveryKey, recommendScenarioRoutes } from "../core/local-agents.js";
import { SCENARIO_GROUPS } from "../core/scenario-routing.js";
import { localStatusView } from "./local-agent-status.js";
import { OctopusSelect } from "./OctopusSelect.js";
export function ScenarioRoutes({ t, draft, editor, catalog, disabled, savedAgents, children }) {
    const locale = t('language') === 'zh' ? 'zh' : 'en';
    const status = localStatusView(localDiscoveryKey(effectiveLocalAgentsConfig(savedAgents)));
    const { agents, busy, error } = React.useSyncExternalStore(status.subscribe, status.snapshot, status.snapshot);
    React.useEffect(() => { void status.load(false); }, [status]);
    const local = (agents ?? []).filter(s => draft.localAgents?.agents[s.id]?.enabled !== false);
    const endpoints = local.flatMap(s => s.models.map(m => ({ channel: 'local', agent: s.id, model: m.id })));
    for (const group of catalog?.groups ?? []) {
        for (const m of group.models)
            endpoints.push({ channel: 'dsh', provider: group.id, model: m.id });
    }
    const effortOptions = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
    for (const status of local)
        for (const model of status.models)
            for (const effort of model.efforts)
                effortOptions.add(effort);
    for (const group of catalog?.groups ?? [])
        for (const model of group.models) {
            for (const effort of model.reasoning?.efforts ?? [])
                effortOptions.add(effort.id);
        }
    const routes = draft.scenarioRoutes ?? {};
    const [fillNotice, setFillNotice] = React.useState(false);
    for (const rule of Object.values(routes)) {
        if (rule.primary)
            endpoints.push(rule.primary);
        if (rule.fallback)
            endpoints.push(rule.fallback);
    }
    const options = [...new Map(endpoints.map(e => [JSON.stringify(e), {
                value: JSON.stringify(e), label: (e.channel === 'dsh' ? 'DSH · ' + e.provider : e.agent === 'agy' ? 'AGY' : e.agent === 'codex' ? 'Codex' : e.agent)
                    + ' / ' + e.model + (e.channel === 'local' && e.accountId ? ' · ' + e.accountId : ''),
            }])).values()];
    function row(id, name, toggle) {
        const rule = routes[id] ?? {};
        function edit(key, value) {
            const next = { ...rule };
            if (!value)
                delete next[key];
            else if (key === 'effort')
                next.effort = value;
            else
                next[key] = JSON.parse(value);
            editor.setScenarioRule(id, next);
        }
        return _jsxs("div", { className: "dtr-scenario-row", children: [_jsxs("strong", { children: [toggle, name] }), ['primary', 'fallback'].map(key => _jsxs("div", { className: "dtr-scenario-cell", children: [_jsx("span", { className: "dtr-scenario-label", children: t(key === 'primary' ? 'routePrimary' : 'routeFallback') }), _jsx(OctopusSelect, { disabled: disabled, "aria-label": name + ' · ' + t(key === 'primary' ? 'routePrimary' : 'routeFallback'), value: rule[key] ? JSON.stringify(rule[key]) : '', onChange: v => edit(key, v), options: [{ value: '', label: t(key === 'primary' ? 'octopusAuto' : 'routeNone') }, ...options] })] }, key)), _jsxs("div", { className: "dtr-scenario-cell", children: [_jsx("span", { className: "dtr-scenario-label", children: t('routeEffort') }), _jsx(OctopusSelect, { disabled: disabled, "aria-label": name + ' · ' + t('routeEffort'), value: rule.effort ?? 'auto', options: [{ value: 'auto', label: t('routeAuto') }, ...[...new Set([...effortOptions, ...(rule.effort && rule.effort !== 'auto' ? [rule.effort] : [])])].map(value => ({ value, label: value }))], onChange: v => edit('effort', v === 'auto' ? '' : v) })] })] }, id);
    }
    return _jsxs("section", { className: "dtr-section", children: [_jsx("style", { children: '.dtr-scenario-row{display:grid;grid-template-columns:minmax(7em,1fr) repeat(2,minmax(0,1.6fr)) minmax(7em,.9fr);align-items:center;gap:.65rem;padding:.55rem 0;border-bottom:1px solid var(--dtr-border-soft)}.dtr-scenario-row>*{min-width:0}.dtr-scenario-cell{display:grid;gap:.25rem}.dtr-scenario-label{display:none}@media(max-width:640px){.dtr-scenario-row{grid-template-columns:1fr 1fr}.dtr-scenario-head{display:none}.dtr-scenario-label{display:block}}' }), _jsxs("div", { className: "dtr-local-cards-head", children: [_jsx("h3", { children: t('scenarioRouting') }), _jsx("button", { type: "button", disabled: disabled || busy, onClick: async () => {
                            setFillNotice(false);
                            const result = await editor.fillScenarioRoutes(async () => {
                                await status.load(true);
                                const localAgents = editor.getSnapshot().draft?.localAgents;
                                const available = (status.snapshot().error ? [] : status.snapshot().agents ?? []).filter(s => localAgents?.agents[s.id]?.enabled !== false);
                                return recommendScenarioRoutes(available, catalog);
                            });
                            setFillNotice(result === 'empty');
                        }, children: t('scenarioFill') })] }), fillNotice && _jsx("p", { role: "status", children: t('scenarioEmpty') }), error && _jsx("p", { role: "status", children: t('localAgentsProbeUnavailable', { error }) }), _jsxs("div", { className: "dtr-scenario-row dtr-scenario-head", children: [_jsx("span", {}), _jsx("strong", { children: t('routePrimary') }), _jsx("strong", { children: t('routeFallback') }), _jsx("strong", { children: t('routeEffort') })] }), SCENARIO_GROUPS.map(g => row(g.id, g[locale])), _jsxs("details", { className: "dtr-advanced", children: [_jsx("summary", { children: t('scenarioDetail') }), row('*', t('routeGlobal')), BUILTIN_LIST.map(c => row(c.id, c[locale].name, _jsx("input", { type: "checkbox", "aria-label": c[locale].name, disabled: disabled, checked: draft.builtins[c.id].enabled, onChange: e => editor.setBuiltinEnabled(c.id, e.target.checked) }))), draft.custom.map(c => row(c.id, c.name || c.id)), children] })] });
}
//# sourceMappingURL=ScenarioRoutes.js.map