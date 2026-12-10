import { jsx as _jsx, Fragment as _Fragment, jsxs as _jsxs } from "react/jsx-runtime";
import * as React from 'react';
import { isLocalAgentRunLive } from "../core/local-agent-runs.js";
import { canOpenLocalAgentRunInSidebar, discardLocalAgentWorktree, mergeLocalAgentWorktree, observeLocalAgentRunsList, openLocalAgentRunInSidebar, reconcileWorktrees, } from "./local-agent-runs-client.js";
export function hasPendingWorktree(run) {
    return !isLocalAgentRunLive(run.phase) && run.worktree?.status === 'active';
}
export const worktreeActionStyles = `
.wt-dock-shell {
  box-sizing: border-box;
  width: calc(100% - 2 * var(--dsh-composer-side-clearance, 16px) - 4 * var(--dsh-composer-dock-inset, 6px));
  margin: 6px auto 0;
  font-size: 13px;
  line-height: 20px;
  color: var(--dsw-alias-label-primary, CanvasText);
}
.wt-dock {
  position: relative;
  isolation: isolate;
  container-type: inline-size;
  box-sizing: border-box;
  max-width: calc(var(--dsh-composer-card-max-width, 760px) - 4 * var(--dsh-composer-dock-inset, 6px));
  margin: 0 auto;
  border: .5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  border-radius: var(--dsw-radius-md, 10px);
  background: var(--dsw-specific-menu, var(--dsw-alias-bg-layer-1, Canvas));
  backdrop-filter: var(--dsw-menu-backdrop-filter, blur(12px));
  box-shadow: var(--dsw-elevation-panel, 0 2px 8px rgba(0,0,0,.18));
  overflow: hidden;
}
.wt-actions, .wt-card-status, .wt-dock-row, .wt-dock-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.wt-actions {
  flex: none;
  flex-wrap: nowrap;
  max-width: 100%;
  font-size: 12px;
}
.wt-actions button, .wt-feedback button, .wt-dock button {
  flex-shrink: 0;
  white-space: nowrap;
  font: inherit;
  line-height: 18px;
  padding: 2px 8px;
  border-radius: 6px;
  border: .5px solid transparent;
  color: var(--dsw-alias-label-secondary, GrayText);
  background: transparent;
  cursor: pointer;
}
.wt-actions .wt-view { border-color: var(--dsw-alias-border-l2, rgba(128,128,128,.28)); }
.wt-actions .wt-merge, .wt-pill {
  color: var(--dsw-alias-brand-primary, LinkText);
  background: color-mix(in srgb, currentColor 10%, transparent);
}
.wt-pill { border-radius: 6px; padding: 1px 7px; font-size: 12px; }
.wt-actions button:enabled:hover, .wt-dock button:enabled:hover {
  background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 12%, transparent));
}
.wt-actions button:disabled, .wt-dock button:disabled { opacity: .55; cursor: default; }
.wt-actions .wt-destructive, .wt-feedback[role=alert] { color: var(--dsw-alias-state-error-primary, #bb514a); }
.wt-feedback {
  box-sizing: border-box;
  flex: 1 0 100%;
  min-width: 0;
  padding: 4px 8px;
  border-radius: 5px;
  background: color-mix(in srgb, currentColor 6%, transparent);
  color: var(--dsw-alias-label-secondary, GrayText);
  overflow-wrap: anywhere;
  font-size: 12px;
  line-height: 18px;
}
.wt-dock-head {
  box-sizing: border-box;
  min-height: 36px;
  padding: 4px 8px 4px 12px;
  gap: 8px;
  flex-wrap: nowrap;
}
.wt-dock .wt-toggle { display: inline-flex; align-items: center; gap: 5px; color: inherit; padding-inline: 0 4px; font-weight: 500; }
.wt-chevron { transition: transform 150ms ease-out; }
.wt-toggle[aria-expanded=true] .wt-chevron { transform: rotate(180deg); }
@media (prefers-reduced-motion: reduce) { .wt-chevron { transition: none; } }
.wt-dock-summary, .wt-dock-title, .wt-branch, .wt-confirm-prompt {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.wt-dock-summary, .wt-row-info { flex: 1 1 auto; min-width: 0; }
.wt-dock-summary, .wt-branch { color: var(--dsw-alias-label-secondary, GrayText); font-size: 12px; }
.wt-dock-row, .wt-card-status { flex-wrap: wrap; padding: 7px 12px; }
.wt-row-info { display: flex; flex-direction: column; flex-basis: 7em; }
.wt-dock-title { font-weight: 500; }
.wt-dock-list { max-height: min(34vh, 260px); overflow-y: auto; }
.wt-dock-list .wt-dock-row { border-top: .5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.18)); }
.wt-dock-list .wt-dock-row:hover { background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.06)); }
.wt-dock > .wt-feedback { margin: 4px 8px 6px; }
.wt-actions:has(.wt-confirm-prompt) { flex: 1 1 16em; }
@container (max-width: 440px) {
  .wt-dock-row .wt-actions { flex-wrap: wrap; }
}
`;
// A run can be visible in the dock, its tool card and the activity list at once.
const inFlight = new Map();
const listeners = new Set();
function subscribe(listener) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
async function performAction(runId, action, t) {
    if (inFlight.has(runId))
        return { ok: false, error: t('wtBusy') };
    inFlight.set(runId, action);
    for (const notify of listeners)
        notify();
    try {
        if (action === 'merge')
            return await mergeLocalAgentWorktree(runId);
        if (action === 'discard')
            return await discardLocalAgentWorktree(runId);
        return await reconcileWorktrees({ runId, autoClean: true });
    }
    finally {
        inFlight.delete(runId);
        for (const notify of listeners)
            notify();
    }
}
export function WorktreeActions({ run, t, mergeLabel = 'wtMerge', discard = false, reconcile = false, disabled = false, onView }) {
    const busy = React.useSyncExternalStore(subscribe, () => inFlight.get(run.runId), () => undefined);
    const [confirm, setConfirm] = React.useState(false);
    const [feedback, setFeedback] = React.useState();
    const view = onView ?? (() => openLocalAgentRunInSidebar(run.runId));
    const act = async (action) => {
        setFeedback(undefined);
        setConfirm(false);
        const result = await performAction(run.runId, action, t);
        if (!result.ok) {
            const conflict = 'conflict' in result && result.conflict === true;
            setFeedback({ text: conflict ? `${t('wtConflict')} · ${result.error}` : result.error, error: true, conflict });
        }
        else {
            setFeedback({ text: t(action === 'merge' ? 'localAgentsWorktreeMerged' : action === 'discard' ? 'localAgentsWorktreeDiscarded' : 'wtReconciled') });
        }
    };
    const prompt = t('wtDiscardPrompt', { branch: run.worktree.branch });
    return _jsxs(_Fragment, { children: [_jsx("div", { className: "wt-actions", "aria-busy": !!busy, children: confirm ? _jsxs(_Fragment, { children: [_jsx("span", { className: "wt-confirm-prompt", title: prompt, children: prompt }), _jsx("button", { type: "button", className: "wt-destructive", disabled: disabled || !!busy, onClick: () => void act('discard'), children: t('localAgentsWorktreeConfirmDiscard') }), _jsx("button", { type: "button", onClick: () => setConfirm(false), children: t('localAgentsWorktreeCancel') })] }) : _jsxs(_Fragment, { children: [_jsx("button", { type: "button", className: "wt-view", disabled: !canOpenLocalAgentRunInSidebar(), onClick: view, children: t('wtViewDiff') }), _jsx("button", { type: "button", className: "wt-merge", disabled: disabled || !!busy, onClick: () => void act('merge'), children: t(busy === 'merge' ? 'wtMerging' : mergeLabel) }), discard && _jsx("button", { type: "button", disabled: disabled || !!busy, onClick: () => setConfirm(true), children: t(busy === 'discard' ? 'octopusDeleting' : 'wtDiscard') }), reconcile && _jsx("button", { type: "button", disabled: disabled || !!busy, onClick: () => void act('reconcile'), children: t(busy === 'reconcile' ? 'localAgentsRefreshing' : 'wtReconcile') })] }) }), feedback && _jsxs("div", { className: "wt-feedback", role: feedback.error ? 'alert' : 'status', children: [feedback.text, " ", feedback.conflict && _jsx("button", { type: "button", disabled: !canOpenLocalAgentRunInSidebar(), onClick: view, children: t('wtInspect') })] })] });
}
export function LocalAgentWorktreeDock({ sessionId, t }) {
    return sessionId ? _jsx(SessionDock, { sessionId: sessionId, t: t }, sessionId) : null;
}
function SessionDock({ sessionId, t }) {
    const store = React.useMemo(() => observeLocalAgentRunsList(sessionId), [sessionId]);
    const { runs } = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
    const pending = runs.filter((run) => run.sessionId === sessionId && hasPendingWorktree(run));
    const [expanded, setExpanded] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [feedback, setFeedback] = React.useState();
    if (!pending.length)
        return null;
    const multiple = pending.length > 1;
    const reconcileSession = async () => {
        setBusy(true);
        setFeedback(undefined);
        const errors = [];
        for (const run of pending) {
            const result = await performAction(run.runId, 'reconcile', t);
            if (!result.ok)
                errors.push(`${run.description || run.runId}: ${result.error}`);
        }
        setFeedback({ text: errors.join(' · ') || t('wtReconciled'), error: errors.length > 0 });
        setBusy(false);
    };
    const latest = pending.reduce((newest, run) => (run.finishedAt ?? run.updatedAt) > (newest.finishedAt ?? newest.updatedAt) ? run : newest);
    const summary = latest.description.trim() || latest.worktree.branch;
    const rows = (!multiple || expanded) && pending.map(run => _jsxs("div", { className: "wt-dock-row", children: [_jsxs("div", { className: "wt-row-info", title: [run.description, run.worktree.branch].filter(Boolean).join(' · '), children: [_jsx("span", { className: "wt-dock-title", children: run.description.trim() || run.runId }), _jsx("span", { className: "wt-branch", children: run.worktree.branch })] }), _jsx(WorktreeActions, { run: run, t: t, discard: true, reconcile: !multiple, disabled: busy })] }, run.runId));
    return _jsxs("section", { className: "wt-dock-shell", "aria-label": t('wtWorktrees'), children: [_jsx("style", { children: worktreeActionStyles }), _jsxs("div", { className: "wt-dock", children: [multiple ? _jsxs(_Fragment, { children: [_jsxs("div", { className: "wt-dock-head", children: [_jsxs("button", { type: "button", className: "wt-toggle", "aria-expanded": expanded, onClick: () => setExpanded(!expanded), children: [_jsxs("svg", { width: "14", height: "14", viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: "1.4", "aria-hidden": true, children: [_jsx("circle", { cx: "4", cy: "3", r: "1.6" }), _jsx("circle", { cx: "4", cy: "13", r: "1.6" }), _jsx("circle", { cx: "12", cy: "5", r: "1.6" }), _jsx("path", { d: "M4 4.6v6.8M12 6.6c0 3-3 3.4-8 3.4" })] }), t('wtPendingCount', { count: pending.length }), _jsx("svg", { className: "wt-chevron", width: "12", height: "12", viewBox: "0 0 12 12", "aria-hidden": true, children: _jsx("path", { d: "m3 4.5 3 3 3-3", fill: "none", stroke: "currentColor", strokeWidth: "1.4" }) })] }), _jsx("span", { className: "wt-dock-summary", title: summary, children: summary }), _jsx("button", { type: "button", disabled: busy, onClick: () => void reconcileSession(), children: t(busy ? 'localAgentsRefreshing' : 'wtReconcile') })] }), expanded && _jsx("div", { className: "wt-dock-list", children: rows })] }) : rows, feedback && _jsx("div", { className: "wt-feedback", role: feedback.error ? 'alert' : 'status', children: feedback.text })] })] });
}
//# sourceMappingURL=LocalAgentWorktreeDock.js.map