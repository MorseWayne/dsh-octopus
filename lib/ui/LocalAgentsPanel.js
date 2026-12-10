import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import * as React from 'react';
import { BUILTINS, BUILTIN_IDS } from "../core/categories.js";
import { formatLocalAgentLabel, LOCAL_AGENT_MAX_TIMEOUT_SECONDS, LOCAL_AGENT_MIN_TIMEOUT_SECONDS, MAX_LOCAL_AGENT_EXCEPTIONS, DEFAULT_WORKTREE_AUTO_CLEAN_DAYS, MAX_WORKTREE_AUTO_CLEAN_DAYS, MIN_WORKTREE_AUTO_CLEAN_DAYS, MAX_WORKTREE_SETUP_COMMAND_CHARS, MAX_WORKTREE_SHARED_DIRS, effectiveLocalAgentWritePolicy, effectiveLocalAgentsConfig, localDiscoveryKey, normalizeWorktreeRelativePath, } from "../core/local-agents.js";
import { Icon } from "./ModelPicker.js";
import { OctopusSelect } from "./OctopusSelect.js";
import { HostCapabilitiesSection } from "./HostCapabilitiesSection.js";
import { LocalAgentRunsCard } from "./LocalAgentActivitySection.js";
import { executionLabel } from "./octopus-labels.js";
import { openWorkbench } from "./octopus-navigation.js";
import { localStatusView } from "./local-agent-status.js";
export function LocalAgentsPanel({ t, locale, draft, savedAgents, disabled, instance, onChange, view = 'all' }) {
    const localCfg = React.useMemo(() => effectiveLocalAgentsConfig(draft.localAgents), [draft.localAgents]);
    const store = localStatusView(localDiscoveryKey(effectiveLocalAgentsConfig(savedAgents)));
    const { agents: statuses, checkedAt, busy, error: probeError } = React.useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
    const [timeoutText, setTimeoutText] = React.useState(String(localCfg.timeoutSeconds));
    const [sharedDirsText, setSharedDirsText] = React.useState(() => (localCfg.worktreeSharedDirs ?? []).join(', '));
    const [setupCommandText, setSetupCommandText] = React.useState(() => localCfg.worktreeSetupCommand ?? '');
    React.useEffect(() => {
        setTimeoutText(String(localCfg.timeoutSeconds));
    }, [localCfg.timeoutSeconds]);
    React.useEffect(() => {
        setSharedDirsText((localCfg.worktreeSharedDirs ?? []).join(', '));
    }, [localCfg.worktreeSharedDirs]);
    React.useEffect(() => {
        setSetupCommandText(localCfg.worktreeSetupCommand ?? '');
    }, [localCfg.worktreeSetupCommand]);
    React.useEffect(() => { void store.load(false); }, [store]);
    const statusById = React.useMemo(() => new Map((statuses ?? []).map(s => [s.id, s])), [statuses]);
    const agentIds = [...new Set([...Object.keys(localCfg.agents), ...statusById.keys(), ...localCfg.exceptions.map(rule => rule.agent)])];
    const entryFor = (id) => localCfg.agents[id] ?? { enabled: true };
    const scopeOptions = React.useMemo(() => {
        const items = [{ id: '*', label: t('localAgentsScopeAll') }];
        for (const id of BUILTIN_IDS) {
            if (draft.builtins[id]?.enabled) {
                items.push({ id, label: BUILTINS[id][locale].name });
            }
        }
        for (const custom of draft.custom) {
            if (custom.enabled) {
                items.push({ id: custom.id, label: custom.name || custom.id });
            }
        }
        return items;
    }, [draft.builtins, draft.custom, locale, t]);
    const duplicateKeys = React.useMemo(() => {
        const counts = new Map();
        for (const rule of localCfg.exceptions) {
            const key = `${rule.agent}:${rule.scope}`;
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        return new Set([...counts.entries()].filter(([, n]) => n > 1).map(([k]) => k));
    }, [localCfg.exceptions]);
    const update = (patch) => {
        onChange({ ...localCfg, ...patch });
    };
    const writePolicy = effectiveLocalAgentWritePolicy(localCfg);
    const setPriority = (priority) => {
        if (priority !== localCfg.priority)
            update({ priority });
    };
    const setWritePolicy = (next) => {
        if (next !== writePolicy || localCfg.writePolicy !== next) {
            update({ writePolicy: next, allowWrite: next === 'workspace-write' });
        }
    };
    const radioKeys = (event, options, current, choose) => {
        const direction = getComputedStyle(event.currentTarget).direction;
        const step = event.key === 'ArrowDown' || event.key === (direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight') ? 1
            : event.key === 'ArrowUp' || event.key === (direction === 'rtl' ? 'ArrowRight' : 'ArrowLeft') ? -1 : 0;
        const index = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
            : step ? (options.indexOf(current) + step + options.length) % options.length : -1;
        if (index < 0)
            return;
        event.preventDefault();
        choose(options[index]);
        event.currentTarget.querySelectorAll('[role="radio"]')[index]?.focus();
    };
    const toggleAgent = (id) => {
        update({
            agents: {
                ...localCfg.agents,
                [id]: { ...entryFor(id), enabled: !entryFor(id).enabled },
            },
        });
    };
    const setAgentCommand = (id, value) => {
        const trimmed = value.trim();
        const { command: _previous, ...current } = entryFor(id);
        const nextEntry = trimmed ? { ...current, command: trimmed } : current;
        update({ agents: { ...localCfg.agents, [id]: nextEntry } });
    };
    const modelsFor = (id) => statusById.get(id)?.models ?? [];
    const addException = () => {
        if (localCfg.exceptions.length >= MAX_LOCAL_AGENT_EXCEPTIONS)
            return;
        const taken = new Set(localCfg.exceptions.map(r => `${r.agent}:${r.scope}`));
        const preferredAgents = [
            ...agentIds.filter(id => entryFor(id).enabled && (statusById.get(id)?.models.length ?? 0) > 0),
            ...agentIds,
        ];
        let chosenAgent = preferredAgents[0] ?? 'codex';
        let chosenScope = scopeOptions[1]?.id ?? '*';
        outer: for (const agentId of new Set(preferredAgents)) {
            for (const scopeOpt of [scopeOptions[1], ...scopeOptions].filter((x) => Boolean(x))) {
                if (!taken.has(`${agentId}:${scopeOpt.id}`)) {
                    chosenAgent = agentId;
                    chosenScope = scopeOpt.id;
                    break outer;
                }
            }
        }
        const firstModel = modelsFor(chosenAgent)[0];
        const nextRule = {
            agent: chosenAgent,
            scope: chosenScope,
            model: firstModel?.id ?? (chosenAgent === 'codex' ? 'gpt-6.2-sol' : chosenAgent === 'agy' ? 'gemini-4-neon' : ''),
            ...(firstModel?.defaultEffort ? { effort: firstModel.defaultEffort } : {}),
        };
        update({ exceptions: [...localCfg.exceptions, nextRule] });
    };
    const updateException = (index, next) => {
        const rows = [...localCfg.exceptions];
        rows[index] = next;
        update({ exceptions: rows });
    };
    const removeException = (index) => {
        update({ exceptions: localCfg.exceptions.filter((_, i) => i !== index) });
    };
    return _jsxs("div", { className: "dtr-local-pane", children: [draft.reviewed && _jsx("p", { className: "dtr-warning", role: "status", children: t('localAgentsStrictBlocked') }), probeError && _jsx("p", { className: "dtr-muted dtr-warning", role: "status", children: t('localAgentsProbeUnavailable', { error: probeError }) }), view === 'basics' && _jsxs("div", { className: "dtr-readiness", role: "status", children: [_jsxs("span", { children: [_jsx("i", { className: "dtr-status-dot", "data-active": statuses?.some(a => a.available && entryFor(a.id).enabled) ? 'true' : 'warn' }), statuses ? t('quickReady', { count: statuses.filter(a => a.available && entryFor(a.id).enabled).length }) : t('localAgentsRefreshing')] }), _jsx("span", { children: t(writePolicy === 'worktree' ? 'localAgentsWritePolicyWorktree' : writePolicy === 'read-only' ? 'localAgentsWritePolicyReadOnly' : 'localAgentsWritePolicyDirect') }), _jsx("span", { children: t(draft.behavior.delegationMode === 'orchestrator' ? 'delegationOrchestrator' : draft.behavior.delegationMode === 'specialist-first' ? 'delegationSpecialistFirst' : 'delegationPassive') }), _jsxs("span", { children: [_jsx("i", { className: "dtr-status-dot", "data-active": draft.smart ? 'true' : 'false' }), t(draft.smart ? 'octopusSmartOn' : 'octopusSmartOff')] })] }), (view === 'basics' || view === 'all') && _jsxs("fieldset", { disabled: disabled, children: [_jsxs("section", { className: "dtr-section", style: { marginBlockStart: 0 }, "aria-labelledby": `${instance}-local-priority`, children: [_jsx("h3", { id: `${instance}-local-priority`, children: t('localAgentsPriorityLabel') }), _jsx("div", { role: "radiogroup", "aria-labelledby": `${instance}-local-priority`, className: "dtr-local-priority-grid", onKeyDown: e => radioKeys(e, ['local-first', 'dsh-first'], localCfg.priority, setPriority), children: [
                                    { id: 'local-first', title: t('localAgentsPriorityLocal'), note: t('localAgentsPriorityLocalHint') },
                                    { id: 'dsh-first', title: t('localAgentsPriorityDsh'), note: t('localAgentsPriorityDshHint') },
                                ].map(opt => {
                                    const active = localCfg.priority === opt.id;
                                    return _jsxs("button", { type: "button", role: "radio", "aria-checked": active, tabIndex: active ? 0 : -1, className: "dtr-mode", onClick: () => setPriority(opt.id), children: [_jsx("span", { className: "dtr-mode-title", children: opt.title }), active && _jsx("span", { className: "dtr-mode-check", children: _jsx(Icon, { name: "check" }) }), _jsx("span", { className: "dtr-mode-copy", children: opt.note })] }, opt.id);
                                }) }), view === 'basics' && _jsxs("div", { className: "dtr-quick-agents", children: [['codex', 'agy'].map(id => {
                                        const status = statusById.get(id);
                                        const enabled = entryFor(id).enabled;
                                        return _jsxs("div", { className: "dtr-quick-agent", children: [_jsx("i", { className: "dtr-status-dot", "data-active": enabled && status?.available ? 'true' : 'false' }), _jsx("strong", { children: formatLocalAgentLabel(id, status?.label) }), _jsx("span", { className: "dtr-muted", children: t(!enabled ? 'localAgentsStatusDisabled' : status?.available ? 'localAgentsStatusReady' : busy ? 'localAgentsStatusLoading' : 'localAgentsUnconfirmed') }), _jsx("button", { type: "button", role: "switch", "aria-label": t('localAgentsEnableToggle', { agent: formatLocalAgentLabel(id, status?.label) }), "aria-checked": enabled, className: "dtr-switch dtr-switch-sm", disabled: disabled, onClick: () => toggleAgent(id) })] }, id);
                                    }), _jsxs("button", { type: "button", className: "dtr-link", onClick: () => openWorkbench('agents'), children: [t('quickManage'), " \u2192"] })] })] }), _jsxs("section", { className: "dtr-section", "aria-labelledby": `${instance}-local-write-policy`, children: [_jsx("h3", { id: `${instance}-local-write-policy`, children: t('localAgentsWritePolicyLabel') }), _jsx("div", { role: "radiogroup", "aria-labelledby": `${instance}-local-write-policy`, className: "dtr-local-write-grid", onKeyDown: e => radioKeys(e, ['worktree', 'read-only', 'workspace-write'], writePolicy, setWritePolicy), children: [
                                    { id: 'worktree', title: t('localAgentsWritePolicyWorktree'), note: t('localAgentsWritePolicyWorktreeHint') },
                                    { id: 'read-only', title: t('localAgentsWritePolicyReadOnly'), note: t('localAgentsWritePolicyReadOnlyHint') },
                                    { id: 'workspace-write', title: t('localAgentsWritePolicyDirect'), note: t('localAgentsWritePolicyDirectHint') },
                                ].map(opt => {
                                    const active = writePolicy === opt.id;
                                    return _jsxs("button", { type: "button", role: "radio", "aria-checked": active, tabIndex: active ? 0 : -1, className: "dtr-mode", onClick: () => setWritePolicy(opt.id), children: [_jsx("span", { className: "dtr-mode-title", children: opt.title }), active && _jsx("span", { className: "dtr-mode-check", children: _jsx(Icon, { name: "check" }) }), _jsx("span", { className: "dtr-mode-copy", children: opt.note })] }, opt.id);
                                }) })] })] }), (view === 'agents' || view === 'all') && _jsxs("section", { className: "dtr-section", "aria-labelledby": `${instance}-local-cards`, children: [_jsxs("div", { className: "dtr-local-cards-head", children: [_jsx("h3", { id: `${instance}-local-cards`, children: t('localAgentsTitle') }), checkedAt !== undefined && _jsx("small", { children: t('localAgentsCheckedAt', { time: new Date(checkedAt).toLocaleString(locale) }) }), _jsx("button", { type: "button", disabled: busy, onClick: () => void store.load(true), children: busy ? t(statuses ? 'localAgentsUpdating' : 'localAgentsRefreshing') : t('localAgentsRefresh') })] }), _jsx("div", { className: "dtr-local-grid", children: agentIds.map(id => {
                            const entry = entryFor(id);
                            const status = statusById.get(id);
                            const effectiveFast = entry.fastMode ?? (status?.defaultServiceTier === 'priority');
                            const ruleCount = localCfg.exceptions.filter(r => r.agent === id).length;
                            const badge = !entry.enabled
                                ? { label: t('localAgentsStatusDisabled'), cls: 'dtr-pill-muted' }
                                : busy && !status
                                    ? { label: t('localAgentsStatusLoading'), cls: 'dtr-pill-muted' }
                                    : !status && probeError
                                        ? { label: t('localAgentsStatusDisconnected'), cls: 'dtr-pill-warn' }
                                        : status?.available
                                            ? { label: t('localAgentsStatusReady'), cls: 'dtr-pill-success' }
                                            : status?.unavailableReason === 'missing-executable'
                                                ? { label: t('localAgentsStatusMissing'), cls: 'dtr-pill-muted' }
                                                : { label: t(status?.unavailableReason === 'signed-out' ? 'localAgentsSignedOut' : 'localAgentsUnconfirmed'), cls: 'dtr-pill-warn' };
                            const cardClass = !entry.enabled
                                ? 'dtr-local-card dtr-local-card-off'
                                : status?.available
                                    ? 'dtr-local-card dtr-local-card-ready'
                                    : 'dtr-local-card';
                            return _jsxs("article", { className: cardClass, children: [_jsxs("div", { className: "dtr-local-card-head", children: [_jsxs("div", { className: "dtr-local-card-title", children: [_jsx("h4", { children: formatLocalAgentLabel(id, statusById.get(id)?.label) }), _jsx("span", { className: `dtr-pill ${badge.cls}`, children: badge.label }), status?.version && _jsxs("span", { className: "dtr-muted", children: ["v", status.version] }), status?.quota && status.manifest?.quotaGranularity !== 'none' && (() => {
                                                        const q = status.quota;
                                                        const cls = q.status === 'exhausted' ? 'dtr-pill-err' : q.status === 'warning' ? 'dtr-pill-warn' : 'dtr-pill-ok';
                                                        const label = q.status === 'exhausted'
                                                            ? t('localAgentsQuotaExhausted')
                                                            : (q.creditsBalance && (q.ordinaryUsageAllowed === false || (q.tightestUsedPercent ?? 0) >= 100))
                                                                ? t('localAgentsQuotaCredits', { credits: q.creditsBalance })
                                                                : q.status === 'warning'
                                                                    ? t('localAgentsQuotaWarn', { used: q.tightestUsedPercent ?? 80 })
                                                                    : t('localAgentsQuotaOk', { used: q.tightestUsedPercent ?? 0 });
                                                        const titleLines = q.windows.map(w => `${w.group ? `${w.group} · ` : ''}${w.label}: ${w.usedPercent}% used (${w.remainingPercent}% left)${w.resetsAt ? ` · resets ${new Date(w.resetsAt).toLocaleString()}` : ''}`);
                                                        return _jsx("span", { className: `dtr-pill ${cls}`, title: titleLines.join('\n') || label, children: label });
                                                    })()] }), _jsx("button", { type: "button", role: "switch", "aria-checked": entry.enabled, "aria-label": t('localAgentsEnableToggle', { agent: formatLocalAgentLabel(id, statusById.get(id)?.label) }), className: "dtr-switch dtr-switch-sm", disabled: disabled, onClick: () => toggleAgent(id) })] }), status?.manifest && _jsx("div", { className: "dtr-local-card-meta", children: [status.manifest.supportsStrictReadOnly && t('octopusStrictCapability'),
                                            status.manifest.supportsWorktreeConfinement && executionLabel('worktree', t),
                                            status.manifest.supportsNativeResume && t('octopusResumeCapability'),
                                            status.manifest.supportsLiveSteer && t('octopusLiveSteer'),
                                            status.manifest.supportsMcpBridge.length > 0 && 'MCP ' + status.manifest.supportsMcpBridge.join('/')].filter(Boolean).join(' · ') }), status?.accounts?.map(account => _jsxs("div", { className: "dtr-local-card-meta", children: [_jsx("strong", { children: account.label ?? account.accountId }), account.signedIn ? (account.quotaState === 'ok' ? t('localAgentsStatusReady') : account.quotaState === 'exhausted' ? t('localAgentsQuotaExhausted') : t('octopusUnknown')) : t('localAgentsSignedOut')] }, account.accountId)), _jsxs("div", { className: "dtr-local-card-meta", children: [status?.available ? (_jsxs("span", { children: [status.signedIn === true ? `${t('localAgentsSignedIn')} · ` : '', t('localAgentsModelsCount', { count: status.models.length })] })) : status?.error ? (_jsx("span", { className: "dtr-text-warn", children: status.error })) : !status && probeError ? (_jsxs("span", { className: "dtr-text-warn", children: [t('localAgentsStatusDisconnected'), " (", probeError, ")"] })) : (_jsx("span", { children: busy ? t('localAgentsStatusLoading') : t('localAgentsStatusMissing') })), _jsx("span", { children: ruleCount > 0
                                                    ? t('localAgentsStrategyExceptions', { count: ruleCount })
                                                    : t('localAgentsStrategyAuto') })] }), id === 'codex' && _jsxs("div", { className: "dtr-local-fast dtr-local-card-head", children: [_jsxs("div", { className: "dtr-stack", children: [_jsx("strong", { id: `${instance}-fast-mode`, children: t('localAgentsFastMode') }), _jsx("span", { className: "dtr-muted", children: t('localAgentsFastModeSpeed') }), status && _jsx("span", { className: "dtr-muted", children: t('localAgentsPriorityModels', {
                                                            count: status.models.filter(model => model.serviceTiers?.includes('priority')).length,
                                                        }) })] }), _jsx("button", { type: "button", role: "switch", "aria-labelledby": `${instance}-fast-mode`, "aria-checked": effectiveFast, disabled: disabled, className: "dtr-switch dtr-switch-sm", onClick: () => update({ agents: { ...localCfg.agents, codex: { ...entry, fastMode: !effectiveFast } } }) })] })] }, id);
                        }) })] }), (view === 'routing' || view === 'all') && _jsx("fieldset", { disabled: disabled, children: _jsxs("section", { className: "dtr-section", "aria-labelledby": `${instance}-local-exceptions`, children: [_jsxs("div", { className: "dtr-local-cards-head", children: [_jsxs("div", { className: "dtr-stack", children: [_jsxs("div", { className: "dtr-inline", children: [_jsx("h3", { id: `${instance}-local-exceptions`, children: t('localAgentsExceptionsTitle') }), localCfg.exceptions.length > 0 && _jsx("span", { className: "dtr-pill dtr-pill-brand", children: localCfg.exceptions.length })] }), _jsx("p", { className: "dtr-muted", children: t('localAgentsExceptionsPriority') })] }), _jsx("button", { type: "button", disabled: disabled || localCfg.exceptions.length >= MAX_LOCAL_AGENT_EXCEPTIONS, onClick: addException, children: t('localAgentsAddException') })] }), duplicateKeys.size > 0 && _jsx("p", { role: "alert", className: "dtr-error", children: t('localAgentsDuplicateRule') }), localCfg.exceptions.length === 0 ? (_jsx("div", { className: "dtr-exception-empty", children: _jsx("p", { className: "dtr-muted", children: t('localAgentsExceptionsEmpty') }) })) : (_jsx("div", { className: "dtr-exception-list", children: localCfg.exceptions.map((rule, index) => {
                                const liveModels = modelsFor(rule.agent);
                                const matchedModel = liveModels.find(m => m.id === rule.model);
                                const efforts = matchedModel?.efforts ?? [];
                                const isDup = duplicateKeys.has(`${rule.agent}:${rule.scope}`);
                                const scopeInList = scopeOptions.some(opt => opt.id === rule.scope);
                                return _jsxs("div", { className: `dtr-exception-row${isDup ? ' dtr-exception-row-dup' : ''}`, children: [_jsx(OctopusSelect, { "aria-label": t('localAgentsAgentLabel'), disabled: disabled, searchable: false, value: rule.agent, onChange: next => {
                                                const nextAgent = next;
                                                const first = modelsFor(nextAgent)[0];
                                                updateException(index, {
                                                    agent: nextAgent,
                                                    scope: rule.scope,
                                                    model: first?.id ?? (nextAgent === 'codex' ? 'gpt-6.2-sol' : nextAgent === 'agy' ? 'gemini-4-neon' : ''),
                                                    ...(first?.defaultEffort ? { effort: first.defaultEffort } : {}),
                                                });
                                            }, options: agentIds.map(id => ({ value: id, label: formatLocalAgentLabel(id, statusById.get(id)?.label) })) }), _jsx(OctopusSelect, { "aria-label": t('localAgentsScopeLabel'), disabled: disabled, minMenuWidth: 200, value: rule.scope, onChange: next => {
                                                updateException(index, { ...rule, scope: next });
                                            }, options: [
                                                ...(!scopeInList ? [{ value: rule.scope, label: rule.scope }] : []),
                                                ...scopeOptions.map(opt => ({ value: opt.id, label: opt.label })),
                                            ] }), liveModels.length > 0 ? (_jsx(OctopusSelect, { "aria-label": t('localAgentsModelLabel'), disabled: disabled, minMenuWidth: 240, searchPlaceholder: t('searchModels'), emptyText: t('noModels'), value: rule.model, onChange: nextModelId => {
                                                const found = liveModels.find(m => m.id === nextModelId);
                                                const nextEffort = found?.efforts.length
                                                    ? (rule.effort && found.efforts.includes(rule.effort) ? rule.effort : found.defaultEffort ?? found.efforts[0])
                                                    : undefined;
                                                updateException(index, {
                                                    agent: rule.agent,
                                                    scope: rule.scope,
                                                    model: nextModelId,
                                                    ...(nextEffort ? { effort: nextEffort } : {}),
                                                });
                                            }, options: [
                                                ...(!matchedModel ? [{ value: rule.model, label: t('localAgentsModelNotLive', { model: rule.model }) }] : []),
                                                ...liveModels.map(m => ({
                                                    value: m.id,
                                                    label: m.label,
                                                    detail: m.label === m.id ? undefined : m.id,
                                                })),
                                            ] })) : (_jsx("input", { type: "text", "aria-label": t('localAgentsModelLabel'), value: rule.model, onChange: e => updateException(index, { ...rule, model: e.currentTarget.value }) })), _jsx(OctopusSelect, { "aria-label": t('localAgentsEffortLabel'), searchable: false, value: rule.effort ?? '', disabled: disabled || (liveModels.length > 0 && matchedModel !== undefined && efforts.length === 0), onChange: val => {
                                                const { effort: _prev, ...rest } = rule;
                                                updateException(index, val ? { ...rest, effort: val } : rest);
                                            }, options: [
                                                { value: '', label: t('localAgentsEffortDefault') },
                                                ...(rule.effort && efforts.length > 0 && !efforts.includes(rule.effort) ? [{ value: rule.effort, label: rule.effort }] : []),
                                                ...(efforts.length > 0 ? efforts : ['low', 'medium', 'high', 'xhigh', 'max']).map(level => ({ value: level, label: level })),
                                            ] }), _jsx("button", { type: "button", className: "dtr-icon-button dtr-danger-button", "aria-label": t('localAgentsRemoveException'), title: t('localAgentsRemoveException'), onClick: () => removeException(index), children: "\u2715" })] }, `${rule.agent}-${rule.scope}-${index}`);
                            }) }))] }) }), (view === 'agents' || view === 'all') && _jsxs(_Fragment, { children: [_jsx(HostCapabilitiesSection, { config: localCfg.hostCapabilities, disabled: disabled, t: t, locale: locale, onChange: hostCapabilities => update({ hostCapabilities }) }), _jsxs("details", { className: "dtr-section dtr-card dtr-advanced", children: [_jsx("summary", { children: t('quickEnvironment') }), _jsxs("div", { className: "dtr-advanced-body", children: [_jsxs("label", { className: "dtr-field dtr-history", children: [t('localAgentsTimeout'), _jsx("input", { type: "number", min: LOCAL_AGENT_MIN_TIMEOUT_SECONDS, max: LOCAL_AGENT_MAX_TIMEOUT_SECONDS, step: 10, disabled: disabled, value: timeoutText, onChange: e => {
                                                    const raw = e.currentTarget.value;
                                                    setTimeoutText(raw);
                                                    const parsed = Number(raw);
                                                    if (raw.trim() !== '' && Number.isSafeInteger(parsed)) {
                                                        update({ timeoutSeconds: parsed });
                                                    }
                                                } })] }), _jsx("div", { className: "dtr-local-paths-grid", children: agentIds.map(id => {
                                            const detected = statusById.get(id)?.command;
                                            return _jsxs("label", { className: "dtr-field", children: [t('localAgentsCommandPath', { agent: formatLocalAgentLabel(id, statusById.get(id)?.label) }), _jsx("input", { type: "text", disabled: disabled, value: entryFor(id).command ?? '', placeholder: detected ? t('localAgentsCommandAuto', { detected }) : t('localAgentsCommandAutoNone'), onChange: e => setAgentCommand(id, e.currentTarget.value) })] }, id);
                                        }) }), _jsxs("label", { className: "dtr-field", children: [t('wtDays'), _jsx("input", { type: "number", min: MIN_WORKTREE_AUTO_CLEAN_DAYS, max: MAX_WORKTREE_AUTO_CLEAN_DAYS, step: 1, disabled: disabled, value: Number.isNaN(localCfg.worktreeAutoCleanDays) ? '' : localCfg.worktreeAutoCleanDays ?? DEFAULT_WORKTREE_AUTO_CLEAN_DAYS, onChange: event => update({ worktreeAutoCleanDays: event.currentTarget.valueAsNumber }) }), _jsx("span", { className: "dtr-muted", children: t('wtDaysHint') })] }), _jsxs("label", { className: "dtr-field", children: [t('localAgentsWorktreeSharedDirs'), _jsx("input", { type: "text", disabled: disabled, value: sharedDirsText, placeholder: t('localAgentsWorktreeSharedDirsPlaceholder'), onChange: e => {
                                                    const raw = e.currentTarget.value;
                                                    setSharedDirsText(raw);
                                                    const parsed = raw
                                                        .split(/[,\n]/)
                                                        .map(s => normalizeWorktreeRelativePath(s))
                                                        .filter((s) => Boolean(s));
                                                    const deduped = [...new Set(parsed)].slice(0, MAX_WORKTREE_SHARED_DIRS);
                                                    const { worktreeSharedDirs: _prev, ...rest } = localCfg;
                                                    onChange(deduped.length > 0 ? { ...rest, worktreeSharedDirs: deduped } : rest);
                                                } }), _jsx("span", { className: "dtr-muted", children: t('localAgentsWorktreeSharedDirsHint') })] }), _jsxs("label", { className: "dtr-field", children: [t('localAgentsWorktreeSetupCommand'), _jsx("input", { type: "text", disabled: disabled, maxLength: MAX_WORKTREE_SETUP_COMMAND_CHARS, value: setupCommandText, placeholder: t('localAgentsWorktreeSetupCommandPlaceholder'), onChange: e => {
                                                    const raw = e.currentTarget.value;
                                                    setSetupCommandText(raw);
                                                    const trimmed = raw.trim();
                                                    const { worktreeSetupCommand: _prev, ...rest } = localCfg;
                                                    onChange(trimmed ? { ...rest, worktreeSetupCommand: trimmed } : rest);
                                                } }), _jsx("span", { className: "dtr-muted", children: t('localAgentsWorktreeSetupCommandHint') })] })] })] }), view === 'all' && _jsx(LocalAgentRunsCard, { t: t })] })] });
}
//# sourceMappingURL=LocalAgentsPanel.js.map