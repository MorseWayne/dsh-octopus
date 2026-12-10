import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import * as React from 'react';
import { formatRunDuration, isLocalAgentRunLive, summarizeRunTokens, } from "../core/local-agent-runs.js";
import { formatLocalAgentLabel } from "../core/local-agents.js";
import { canOpenLocalAgentRunInSidebar, openLocalAgentRunInSidebar, useLocalAgentRuns, } from "./local-agent-runs-client.js";
import { useLocalAgentUnread } from "./local-agent-unread.js";
import { hasPendingWorktree, WorktreeActions, worktreeActionStyles } from "./LocalAgentWorktreeDock.js";
const FOLD_LIMIT = 5;
const PANEL_STYLES = `
.dtr-la-list {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.dtr-la-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 2px;
  box-sizing: border-box;
  width: 100%;
  min-height: 28px;
  border-radius: var(--dsw-radius-sm, 6px);
}
.dtr-la-wt-subrow {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 0 6px 6px 30px;
}
.dtr-la-wt-subrow .wt-actions button {
  padding: 1px 8px;
  font-size: 11.5px;
  line-height: 18px;
  border-radius: 5px;
}
.dtr-la-wt-subrow .wt-feedback { font-size: 11.5px; }
.dtr-la-row:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.1));
}
.dtr-la-row-main {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 28px;
  padding: 4px 6px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 13px;
  line-height: 20px;
  text-align: left;
  cursor: pointer;
}
.dtr-la-row-main:focus-visible {
  outline: 1.5px solid var(--dsw-alias-brand-primary, #58a6ff);
  outline-offset: -1px;
}
.dtr-la-wt-tag {
  flex: none;
  font-size: 10.5px;
  line-height: 16px;
  padding: 0 4px;
  border-radius: 3px;
  background: color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 14%, transparent);
  color: var(--dsw-alias-brand-primary, #58a6ff);
}
.dtr-la-unread-tag {
  flex: none;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 16px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--dsw-alias-brand-primary, #58a6ff);
  color: #fff;
}
.dtr-la-row[data-unread="1"] .dtr-la-label {
  font-weight: 600;
}
.dtr-la-dot-slot {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 20px;
  flex: none;
}
.dtr-la-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  flex: none;
  background: var(--dsw-alias-label-tertiary, #888);
}
.dtr-la-dot[data-state="ongoing"] {
  background: var(--dsw-alias-brand-primary, #58a6ff);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--dsw-alias-brand-primary, #58a6ff) 24%, transparent);
  animation: dtr-la-pulse 1.6s ease-in-out infinite;
}
.dtr-la-dot[data-state="done"] {
  background: var(--dsw-alias-state-success-primary, #3fb950);
}
.dtr-la-dot[data-state="error"] {
  background: var(--dsw-alias-state-error-primary, #e5534b);
}
.dtr-la-dot[data-state="warning"] {
  background: var(--dsw-alias-state-warn-label, #d29922);
}
@keyframes dtr-la-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}
.dtr-la-label {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13px;
  line-height: 20px;
  font-weight: 400;
}
.dtr-la-dur {
  flex: none;
  color: var(--dsw-alias-label-tertiary, #888);
  font-size: 12px;
  line-height: 20px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dtr-la-stop {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  margin: -1px 0;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs, 4px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #888);
  cursor: pointer;
  flex: none;
}
.dtr-la-stop:hover:not(:disabled) {
  color: var(--dsw-alias-state-error-primary, #e5534b);
  background: color-mix(in srgb, var(--dsw-alias-state-error-primary, #e5534b) 12%, transparent);
}
.dtr-la-stop:disabled { opacity: 0.4; cursor: default; }
.dtr-la-open {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  margin: -2px -4px -2px 0;
  padding: 0;
  border: 0;
  border-radius: var(--dsw-radius-xs, 4px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #888);
  cursor: pointer;
  flex: none;
}
.dtr-la-row:hover .dtr-la-open,
.dtr-la-open:hover {
  color: var(--dsw-alias-label-primary, inherit);
}
.dtr-la-progress {
  min-width: 0;
  overflow: hidden;
  color: var(--dsw-alias-label-tertiary, #888);
  font: var(--dsw-font-xxs-12, 12px/18px inherit);
  font-variant-numeric: tabular-nums;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dtr-la-fold {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 28px;
  padding: 4px 6px;
  border: 0;
  border-radius: var(--dsw-radius-sm, 6px);
  background: transparent;
  color: var(--dsw-alias-label-tertiary, #888);
  font-size: 12px;
  line-height: 20px;
  cursor: pointer;
  text-align: left;
}
.dtr-la-fold:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.1));
  color: var(--dsw-alias-label-primary, inherit);
}
.dtr-la-settings-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm, 6px);
}
.dtr-la-settings-row:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.08));
}
.dtr-la-settings-sub {
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary, #888);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
`;
function dotState(phase) {
    if (isLocalAgentRunLive(phase))
        return 'ongoing';
    if (phase === 'completed')
        return 'done';
    if (phase === 'killed')
        return 'warning';
    return 'error';
}
function buildRowTooltip(run, duration, t) {
    const agent = run.agentLabel ?? (run.agent ? formatLocalAgentLabel(run.agent) : '');
    const model = run.model ? `${run.model}${run.effort ? ` (${run.effort})` : ''}` : '';
    const tokens = summarizeRunTokens(run.usage);
    const parts = [
        run.description,
        [agent, model, run.category].filter(Boolean).join(' · '),
        [
            run.readOnly ? t('localAgentsReadOnlyTag') : t('localAgentsWriteTag'),
            run.background ? t('localAgentsBackgroundTag') : '',
            tokens ?? '',
            duration,
        ].filter(Boolean).join(' · '),
        run.phaseDetail ?? '',
    ].filter(Boolean);
    return parts.join('\n');
}
function ChevronRightIcon() {
    return (_jsx("svg", { width: "14", height: "14", viewBox: "0 0 16 16", fill: "none", "aria-hidden": true, children: _jsx("path", { d: "M6 4L10 8L6 12", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round", strokeLinejoin: "round" }) }));
}
function StopIcon() {
    return (_jsx("svg", { width: "10", height: "10", viewBox: "0 0 12 12", fill: "currentColor", "aria-hidden": true, children: _jsx("rect", { x: "2", y: "2", width: "8", height: "8", rx: "1.5" }) }));
}
export function LocalAgentActivitySection({ t, sessionId, dismissOverlay }) {
    const { runs: rawRuns, cancelRun } = useLocalAgentRuns(sessionId);
    const runs = React.useMemo(() => (sessionId ? rawRuns.filter(r => r.sessionId === sessionId) : rawRuns), [rawRuns, sessionId]);
    const { unreadIds, markRead } = useLocalAgentUnread();
    const [unfolded, setUnfolded] = React.useState(false);
    const [stoppingIds, setStoppingIds] = React.useState({});
    const [now, setNow] = React.useState(() => Date.now());
    const hasLive = runs.some(r => isLocalAgentRunLive(r.phase));
    React.useEffect(() => {
        if (!hasLive)
            return;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [hasLive]);
    // Clear stopping flag only once the run is no longer live.
    React.useEffect(() => {
        setStoppingIds(prev => {
            const keys = Object.keys(prev);
            if (keys.length === 0)
                return prev;
            let changed = false;
            const next = {};
            for (const id of keys) {
                const match = runs.find(r => r.runId === id);
                if (match && (match.turns ?? 1) === prev[id] && isLocalAgentRunLive(match.phase)) {
                    next[id] = match.turns ?? 1;
                }
                else {
                    changed = true;
                }
            }
            return changed ? next : prev;
        });
    }, [runs]);
    if (runs.length === 0)
        return null;
    const foldable = runs.length > FOLD_LIMIT + 1;
    const shown = foldable && !unfolded ? runs.slice(0, FOLD_LIMIT) : runs;
    const openRun = (run) => {
        markRead(run.runId, run.finishedAt ?? run.updatedAt);
        if (openLocalAgentRunInSidebar(run.runId)) {
            dismissOverlay?.();
        }
    };
    const stopRun = (runId, turn) => {
        setStoppingIds(prev => ({ ...prev, [runId]: turn }));
        void cancelRun(runId, turn).then(ok => {
            if (!ok) {
                setStoppingIds(prev => {
                    if (prev[runId] !== turn)
                        return prev;
                    const next = { ...prev };
                    delete next[runId];
                    return next;
                });
            }
        });
    };
    return (_jsxs("div", { className: "dtr-la-list", "data-local-agents-section": "", children: [_jsxs("style", { children: [PANEL_STYLES, worktreeActionStyles] }), shown.map(run => {
                const live = isLocalAgentRunLive(run.phase);
                const elapsedMs = run.durationMs ?? Math.max(0, (run.finishedAt ?? now) - run.startedAt);
                const duration = formatRunDuration(elapsedMs);
                const tooltip = buildRowTooltip(run, duration, t);
                const stopping = stoppingIds[run.runId] === (run.turns ?? 1);
                const unread = unreadIds.has(run.runId);
                return (_jsxs("div", { children: [_jsxs("div", { className: "dtr-la-row", "data-unread": unread ? '1' : '0', children: [_jsxs("button", { type: "button", className: "dtr-la-row-main", title: tooltip, "aria-label": `${run.description} (${duration})`, onClick: () => openRun(run), children: [_jsx("span", { className: "dtr-la-dot-slot", children: _jsx("span", { className: "dtr-la-dot", "data-state": dotState(run.phase) }) }), _jsx("span", { className: "dtr-la-label", children: run.description }), unread && (_jsx("span", { className: "dtr-la-unread-tag", children: t('localAgentsUnreadBadge') })), run.worktree?.status === 'active' && (_jsx("span", { className: "dtr-la-wt-tag", title: run.worktree.branch, children: "wt" })), _jsx("span", { className: "dtr-la-dur", children: duration }), _jsx("span", { className: "dtr-la-open", "aria-hidden": true, children: _jsx(ChevronRightIcon, {}) })] }), live && run.canCancel && (_jsx("button", { type: "button", className: "dtr-la-stop", title: t('localAgentsStop'), "aria-label": t('localAgentsStop'), disabled: stopping, onClick: () => stopRun(run.runId, run.turns ?? 1), children: _jsx(StopIcon, {}) }))] }), hasPendingWorktree(run) && _jsx("div", { className: "dtr-la-wt-subrow", children: _jsx(WorktreeActions, { run: run, t: t, mergeLabel: "wtMergeShort", onView: () => openRun(run) }) })] }, run.runId));
            }), foldable && (_jsx("button", { type: "button", className: "dtr-la-fold", onClick: () => setUnfolded(v => !v), children: unfolded
                    ? t('localAgentsFoldLess')
                    : t('localAgentsFoldMore', { count: runs.length - FOLD_LIMIT }) }))] }));
}
export function LocalAgentActivityBadge({ t, sessionId }) {
    const { runs: rawRuns } = useLocalAgentRuns(sessionId);
    const runs = sessionId ? rawRuns.filter(r => r.sessionId === sessionId) : rawRuns;
    const { unreadIds } = useLocalAgentUnread();
    if (runs.length === 0)
        return null;
    let active = 0;
    let completed = 0;
    let failed = 0;
    let unread = 0;
    for (const run of runs) {
        if (unreadIds.has(run.runId))
            unread++;
        if (isLocalAgentRunLive(run.phase))
            active++;
        else if (run.phase === 'completed')
            completed++;
        else
            failed++;
    }
    const parts = [];
    const pending = runs.filter(hasPendingWorktree).length;
    if (pending)
        parts.push(t('wtPendingCount', { count: pending }));
    if (unread > 0)
        parts.push(t('localAgentsProgressUnread', { count: unread }));
    if (completed > 0)
        parts.push(t('localAgentsProgressCompleted', { count: completed }));
    if (active > 0)
        parts.push(t('localAgentsProgressActive', { count: active }));
    if (failed > 0 && active === 0 && completed === 0)
        parts.push(t('localAgentsProgressFailed', { count: failed }));
    if (parts.length === 0)
        return null;
    return (_jsxs(_Fragment, { children: [_jsx("style", { children: PANEL_STYLES }), _jsx("span", { className: "dtr-la-progress", children: parts.join('\u2002·\u2002') })] }));
}
export function LocalAgentRunsCard({ t }) {
    const { runs, loading, refresh, cancelRun } = useLocalAgentRuns(undefined);
    const { unreadIds, soundEnabled, setSoundEnabled, markRead } = useLocalAgentUnread();
    const [now, setNow] = React.useState(() => Date.now());
    const hasLive = runs.some(r => isLocalAgentRunLive(r.phase));
    const canOpen = canOpenLocalAgentRunInSidebar();
    React.useEffect(() => {
        if (!hasLive)
            return;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [hasLive]);
    return (_jsxs("div", { className: "dtr-la-card", children: [_jsx("style", { children: PANEL_STYLES }), _jsxs("div", { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }, children: [_jsxs("div", { children: [_jsx("strong", { style: { fontSize: 13 }, children: t('localAgentsRunsTitle') }), _jsx("p", { className: "dtr-muted", style: { margin: '2px 0 0', fontSize: 12 }, children: t('localAgentsRunsHint') })] }), _jsxs("div", { style: { display: 'inline-flex', alignItems: 'center', gap: 6 }, children: [_jsx("button", { type: "button", className: "dtr-btn", title: t('localAgentsSoundTitle'), onClick: () => setSoundEnabled(!soundEnabled), children: soundEnabled ? t('localAgentsSoundOn') : t('localAgentsSoundOff') }), _jsx("button", { type: "button", className: "dtr-btn", onClick: refresh, disabled: loading, children: t('localAgentsRefresh') })] })] }), runs.length === 0 ? (_jsx("p", { className: "dtr-muted", style: { margin: '10px 0 0', fontSize: 12 }, children: t('localAgentsRunsEmpty') })) : (_jsx("div", { className: "dtr-la-list", style: { marginTop: 8 }, children: runs.slice(0, 10).map(run => {
                    const live = isLocalAgentRunLive(run.phase);
                    const elapsedMs = run.durationMs ?? Math.max(0, (run.finishedAt ?? now) - run.startedAt);
                    const duration = formatRunDuration(elapsedMs);
                    const agent = run.agentLabel ?? (run.agent ? formatLocalAgentLabel(run.agent) : '');
                    const model = run.model ? `${run.model}${run.effort ? ` (${run.effort})` : ''}` : '';
                    const tokens = summarizeRunTokens(run.usage);
                    const sub = [agent, model, run.category, tokens].filter(Boolean).join(' · ');
                    return (_jsxs("div", { className: "dtr-la-settings-row", style: { cursor: canOpen ? 'pointer' : 'default' }, onClick: () => {
                            markRead(run.runId, run.finishedAt ?? run.updatedAt);
                            if (canOpen)
                                openLocalAgentRunInSidebar(run.runId);
                        }, children: [_jsx("span", { className: "dtr-la-dot-slot", children: _jsx("span", { className: "dtr-la-dot", "data-state": dotState(run.phase) }) }), _jsxs("div", { style: { flex: 1, minWidth: 0 }, children: [_jsx("div", { className: "dtr-la-label", style: unreadIds.has(run.runId) ? { fontWeight: 600 } : undefined, children: run.description }), sub && _jsx("div", { className: "dtr-la-settings-sub", children: sub })] }), unreadIds.has(run.runId) && (_jsx("span", { className: "dtr-la-unread-tag", children: t('localAgentsUnreadBadge') })), _jsx("span", { className: "dtr-la-dur", children: duration }), live && run.canCancel && (_jsx("button", { type: "button", className: "dtr-la-stop", title: t('localAgentsStop'), onClick: e => {
                                    e.stopPropagation();
                                    void cancelRun(run.runId, run.turns ?? 1);
                                }, children: _jsx(StopIcon, {}) }))] }, run.runId));
                }) }))] }));
}
//# sourceMappingURL=LocalAgentActivitySection.js.map