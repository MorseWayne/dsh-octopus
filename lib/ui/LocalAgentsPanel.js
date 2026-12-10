import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import * as React from 'react';
import { formatLocalAgentLabel, LOCAL_AGENT_MAX_TIMEOUT_SECONDS, LOCAL_AGENT_MIN_TIMEOUT_SECONDS, DEFAULT_WORKTREE_AUTO_CLEAN_DAYS, MAX_WORKTREE_AUTO_CLEAN_DAYS, MIN_WORKTREE_AUTO_CLEAN_DAYS, MAX_WORKTREE_SETUP_COMMAND_CHARS, MAX_WORKTREE_SHARED_DIRS, effectiveLocalAgentWritePolicy, effectiveLocalAgentsConfig, localDiscoveryKey, normalizeWorktreeRelativePath } from "../core/local-agents.js";
import { Icon } from "./ModelPicker.js";
import { HostCapabilitiesSection } from "./HostCapabilitiesSection.js";
import { LocalAgentRunsCard } from "./LocalAgentActivitySection.js";
import { executionLabel } from "./octopus-labels.js";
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
    const agentIds = [...new Set([...Object.keys(localCfg.agents), ...statusById.keys()])];
    const entryFor = (id) => localCfg.agents[id] ?? { enabled: true };
    const update = (patch) => {
        onChange({ ...localCfg, ...patch });
    };
    const writePolicy = effectiveLocalAgentWritePolicy(localCfg);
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
    return _jsxs("div", { className: "dtr-local-pane", children: [probeError && _jsx("p", { className: "dtr-muted dtr-warning", role: "status", children: t('localAgentsProbeUnavailable', { error: probeError }) }), (view === 'basics' || view === 'all') && _jsx("fieldset", { disabled: disabled, children: _jsxs("section", { className: "dtr-section", "aria-labelledby": `${instance}-local-write-policy`, children: [_jsx("h3", { id: `${instance}-local-write-policy`, children: t('localAgentsWritePolicyLabel') }), _jsx("div", { role: "radiogroup", "aria-labelledby": `${instance}-local-write-policy`, className: "dtr-local-write-grid", onKeyDown: e => radioKeys(e, ['worktree', 'read-only', 'workspace-write'], writePolicy, setWritePolicy), children: [
                                { id: 'worktree', title: t('localAgentsWritePolicyWorktree'), note: t('localAgentsWritePolicyWorktreeHint') },
                                { id: 'read-only', title: t('localAgentsWritePolicyReadOnly'), note: t('localAgentsWritePolicyReadOnlyHint') },
                                { id: 'workspace-write', title: t('localAgentsWritePolicyDirect'), note: t('localAgentsWritePolicyDirectHint') },
                            ].map(opt => {
                                const active = writePolicy === opt.id;
                                return _jsxs("button", { type: "button", role: "radio", "aria-checked": active, tabIndex: active ? 0 : -1, className: "dtr-mode", onClick: () => setWritePolicy(opt.id), children: [_jsx("span", { className: "dtr-mode-title", children: opt.title }), active && _jsx("span", { className: "dtr-mode-check", children: _jsx(Icon, { name: "check" }) }), _jsx("span", { className: "dtr-mode-copy", children: opt.note })] }, opt.id);
                            }) })] }) }), (view === 'agents' || view === 'all') && _jsxs("section", { className: "dtr-section", "aria-labelledby": `${instance}-local-cards`, children: [_jsxs("div", { className: "dtr-local-cards-head", children: [_jsx("h3", { id: `${instance}-local-cards`, children: t('localAgentsTitle') }), checkedAt !== undefined && _jsx("small", { children: t('localAgentsCheckedAt', { time: new Date(checkedAt).toLocaleString(locale) }) }), _jsx("button", { type: "button", disabled: busy, onClick: () => void store.load(true), children: busy ? t(statuses ? 'localAgentsUpdating' : 'localAgentsRefreshing') : t('localAgentsRefresh') })] }), _jsx("div", { className: "dtr-local-grid", children: agentIds.map(id => {
                            const entry = entryFor(id);
                            const status = statusById.get(id);
                            const effectiveFast = entry.fastMode ?? (status?.defaultServiceTier === 'priority');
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
                                            status.manifest.supportsMcpBridge.length > 0 && 'MCP ' + status.manifest.supportsMcpBridge.join('/')].filter(Boolean).join(' · ') }), status?.accounts?.map(account => _jsxs("div", { className: "dtr-local-card-meta", children: [_jsx("strong", { children: account.label ?? account.accountId }), account.signedIn ? (account.quotaState === 'ok' ? t('localAgentsStatusReady') : account.quotaState === 'exhausted' ? t('localAgentsQuotaExhausted') : t('octopusUnknown')) : t('localAgentsSignedOut')] }, account.accountId)), _jsxs("div", { className: "dtr-local-card-meta", children: [status?.available ? (_jsxs("span", { children: [status.signedIn === true ? `${t('localAgentsSignedIn')} · ` : '', t('localAgentsModelsCount', { count: status.models.length })] })) : status?.error ? (_jsx("span", { className: "dtr-text-warn", children: status.error })) : !status && probeError ? (_jsxs("span", { className: "dtr-text-warn", children: [t('localAgentsStatusDisconnected'), " (", probeError, ")"] })) : (_jsx("span", { children: busy ? t('localAgentsStatusLoading') : t('localAgentsStatusMissing') })), _jsx("span", { children: status?.models.map(m => m.label).join(' · ') })] }), id === 'codex' && _jsxs("div", { className: "dtr-local-fast dtr-local-card-head", children: [_jsxs("div", { className: "dtr-stack", children: [_jsx("strong", { id: `${instance}-fast-mode`, children: t('localAgentsFastMode') }), _jsx("span", { className: "dtr-muted", children: t('localAgentsFastModeSpeed') }), status && _jsx("span", { className: "dtr-muted", children: t('localAgentsPriorityModels', {
                                                            count: status.models.filter(model => model.serviceTiers?.includes('priority')).length,
                                                        }) })] }), _jsx("button", { type: "button", role: "switch", "aria-labelledby": `${instance}-fast-mode`, "aria-checked": effectiveFast, disabled: disabled, className: "dtr-switch dtr-switch-sm", onClick: () => update({ agents: { ...localCfg.agents, codex: { ...entry, fastMode: !effectiveFast } } }) })] })] }, id);
                        }) })] }), (view === 'agents' || view === 'all') && _jsxs(_Fragment, { children: [_jsx(HostCapabilitiesSection, { config: localCfg.hostCapabilities, disabled: disabled, t: t, locale: locale, onChange: hostCapabilities => update({ hostCapabilities }) }), _jsxs("details", { className: "dtr-section dtr-card dtr-advanced", children: [_jsx("summary", { children: t('quickEnvironment') }), _jsxs("div", { className: "dtr-advanced-body", children: [_jsxs("label", { className: "dtr-field dtr-history", children: [t('localAgentsTimeout'), _jsx("input", { type: "number", min: LOCAL_AGENT_MIN_TIMEOUT_SECONDS, max: LOCAL_AGENT_MAX_TIMEOUT_SECONDS, step: 10, disabled: disabled, value: timeoutText, onChange: e => {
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