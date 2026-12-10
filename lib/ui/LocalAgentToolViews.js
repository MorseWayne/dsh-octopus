import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { hasWorkbench, openWorkbench } from "./octopus-navigation.js";
import * as React from 'react';
import { formatRunDuration, isLocalAgentRunLive, summarizeRunTokens, } from "../core/local-agent-runs.js";
import { formatLocalAgentLabel, isLocalAgentId } from "../core/local-agents.js";
import { canOpenLocalAgentRunInSidebar, openLocalAgentRunInSidebar, useLocalAgentRuns, } from "./local-agent-runs-client.js";
import { hasPendingWorktree, WorktreeActions, worktreeActionStyles } from "./LocalAgentWorktreeDock.js";
import { classificationLabels } from "./worktree-storage.js";
import { SimpleMarkdown } from "./SimpleMarkdown.js";
const TOOL_VIEW_STYLES = `
.dtr-tv {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.dtr-tv-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: 26px;
  padding: 2px 0;
  color: var(--dsw-alias-label-tertiary, #888);
  font-size: var(--dsh-content-font-size-secondary, 13px);
  line-height: calc(24px + var(--dsh-content-font-delta, 0px));
}
.dtr-tv-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dtr-tv-toggle:hover {
  color: var(--dsw-alias-label-primary, inherit);
}
.dtr-tv-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex: none;
}
.dtr-tv-title {
  flex: none;
  color: var(--dsw-alias-label-secondary, inherit);
  font-weight: 450;
}
.dtr-tv-sep {
  flex: none;
  width: 2px;
  height: 2px;
  border-radius: 50%;
  background: var(--dsw-alias-label-caption, currentColor);
  margin: 0 2px;
}
.dtr-tv-summary {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dtr-tv-summary[data-state="error"] {
  color: var(--dsw-alias-state-error-primary, #e5534b);
}
.dtr-tv-meta {
  flex: none;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, #888);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.dtr-tv-open-btn {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex: none;
  padding: 1px 7px;
  border-radius: var(--dsw-radius-xs, 4px);
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.25));
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 11.5px;
  line-height: 18px;
  cursor: pointer;
  white-space: nowrap;
}
.dtr-tv-open-btn:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128,128,128,.12));
  color: var(--dsw-alias-label-primary, inherit);
}
.dtr-tv-chev {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  flex: none;
  transition: transform 120ms ease;
}
.dtr-tv-chev[data-open="1"] { transform: rotate(90deg); }
.dtr-tv-card {
  margin: 4px 0 6px 22px;
  border: 0.5px solid var(--dsw-alias-border-l1, rgba(128,128,128,.22));
  border-radius: var(--dsw-radius-lg, 10px);
  background: var(--dsw-alias-markdown-code-block, rgba(128,128,128,.06));
  overflow: hidden;
}
.dtr-tv-card .wt-actions { flex-wrap: wrap; }
.dtr-tv-card > .dtr-tv-head { padding-inline: 12px; }
.dtr-tv-facts {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 14px;
  padding: 9px 14px;
  font-size: 12px;
  color: var(--dsw-alias-label-secondary, inherit);
  border-bottom: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.18));
}
.dtr-tv-fact-k {
  color: var(--dsw-alias-label-tertiary, #888);
  margin-right: 4px;
}
.dtr-tv-body {
  padding: 12px 14px;
  max-height: 360px;
  overflow-y: auto;
}
.dtr-tv-prompt {
  border-top: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.18));
  padding: 8px 14px;
  font-size: 12px;
  color: var(--dsw-alias-label-tertiary, #888);
}
.dtr-tv-prompt summary {
  cursor: pointer;
  user-select: none;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dtr-tv-prompt-text {
  margin-top: 6px;
  white-space: pre-wrap;
  word-break: break-word;
  line-height: 1.5;
  color: var(--dsw-alias-label-secondary, inherit);
}
.dtr-tv-error {
  padding: 10px 14px;
  color: var(--dsw-alias-state-error-primary, #e5534b);
  font-size: 12.5px;
  white-space: pre-wrap;
  word-break: break-word;
}
.dtr-tv-status-grid {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 14px;
}
.dtr-tv-agent-line {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
  font-size: 12.5px;
}
.dtr-tv-agent-models {
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary, #888);
  margin-top: 2px;
  line-height: 1.45;
}
.dtr-tv-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  display: inline-block;
  flex: none;
  background: var(--dsw-alias-label-tertiary, #888);
}
.dtr-tv-dot[data-state="ongoing"] {
  background: var(--dsw-alias-brand-primary, #58a6ff);
  animation: dtr-tv-pulse 1.5s ease-in-out infinite;
}
.dtr-tv-dot[data-state="done"] { background: var(--dsw-alias-state-success-primary, #3fb950); }
.dtr-tv-dot[data-state="error"] { background: var(--dsw-alias-state-error-primary, #e5534b); }
.dtr-tv-dot[data-state="warning"] { background: var(--dsw-alias-state-warn-label, #d29922); }
@keyframes dtr-tv-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
`;
function parseJsonObject(raw) {
    if (!raw || typeof raw !== 'string')
        return undefined;
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{'))
        return undefined;
    try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return parsed;
        }
    }
    catch { /* ignore partial/invalid json */ }
    return undefined;
}
function readBlockArgs(props) {
    if (props.phase === 'result') {
        return parseJsonObject(props.block.call?.argsRaw) ?? {};
    }
    if (props.phase === 'start') {
        return parseJsonObject(props.block.argsRaw) ?? {};
    }
    const desc = props.block.args?.text?.('description');
    const cat = props.block.args?.text?.('category');
    const resumeRunId = props.block.args?.text?.('resume_run_id');
    return {
        ...(desc ? { description: desc } : {}),
        ...(cat ? { category: cat } : {}),
        ...(resumeRunId ? { resume_run_id: resumeRunId } : {}),
    };
}
function readResultText(props) {
    if (props.phase !== 'result' || !Array.isArray(props.block.content))
        return undefined;
    const texts = props.block.content
        .filter((b) => b.type === 'text' && typeof b.text === 'string')
        .map(b => b.text);
    if (texts.length > 0)
        return texts.join('\n');
    if (props.block.error?.message)
        return props.block.error.message;
    if (props.block.error?.name)
        return `${props.block.error.name}: ${props.block.error.code ?? ''}`;
    return undefined;
}
function TerminalGlyph() {
    return (_jsxs("svg", { width: "14", height: "14", viewBox: "0 0 16 16", fill: "none", "aria-hidden": true, children: [_jsx("rect", { x: "1.75", y: "2.75", width: "12.5", height: "10.5", rx: "2", stroke: "currentColor", strokeWidth: "1.25" }), _jsx("path", { d: "M4.75 6.25L7 8.25L4.75 10.25M8.25 10.25H11.25", stroke: "currentColor", strokeWidth: "1.25", strokeLinecap: "round", strokeLinejoin: "round" })] }));
}
function ChevronSvg({ open }) {
    return (_jsx("span", { className: "dtr-tv-chev", "data-open": open ? '1' : '0', "aria-hidden": true, children: _jsx("svg", { width: "11", height: "11", viewBox: "0 0 12 12", fill: "none", children: _jsx("path", { d: "M4.5 2.5L8 6L4.5 9.5", stroke: "currentColor", strokeWidth: "1.4", strokeLinecap: "round", strokeLinejoin: "round" }) }) }));
}
function findMatchingRun(runs, runId, callId, description, running) {
    if (runId) {
        return runs.find(r => r.runId === runId);
    }
    if (callId) {
        const byCall = runs.find(r => r.callId === callId);
        if (byCall)
            return byCall;
    }
    if (!description)
        return undefined;
    const trimmed = description.trim();
    if (!trimmed)
        return undefined;
    // Never fall back to an unrelated active run; only match when description uniquely identifies one run.
    const candidates = running
        ? runs.filter(r => isLocalAgentRunLive(r.phase) && r.description.trim() === trimmed)
        : runs.filter(r => r.description.trim() === trimmed);
    return candidates.length === 1 ? candidates[0] : undefined;
}
export function LocalAgentDelegateToolView(props) {
    const { t, sessionId, phase, block, useDisclosure, openFile } = props;
    const { expanded, toggle } = useDisclosure();
    const { runs } = useLocalAgentRuns(sessionId);
    const args = readBlockArgs(props);
    const rawResult = readResultText(props);
    const data = parseJsonObject(rawResult);
    const isError = phase === 'result' && block.isError === true;
    const description = typeof data?.description === 'string' && data.description.trim()
        ? data.description.trim()
        : typeof args.description === 'string' && args.description.trim()
            ? args.description.trim()
            : '';
    const resultRunId = typeof data?.runId === 'string'
        ? data.runId
        : (typeof args.resume_run_id === 'string' && args.resume_run_id.trim() ? args.resume_run_id.trim() : undefined);
    const blockCallId = block.callId ?? block.call?.callId ?? block.id ?? block.call?.id;
    const runningCall = phase === 'preparing' || phase === 'start';
    const liveRun = findMatchingRun(runs, resultRunId, blockCallId, description, runningCall);
    const effectiveRunId = resultRunId ?? liveRun?.runId;
    const status = typeof data?.status === 'string' ? data.status : undefined;
    const isBackground = status === 'background' || (status !== 'completed' && args.run_in_background !== false);
    const turn = typeof data?.turn === 'number' ? data.turn : status === 'background' && data?.jobId ? 1 : undefined;
    const supersededTurn = turn !== undefined && typeof liveRun?.turns === 'number' && liveRun.turns > turn;
    const effectiveLive = runningCall || Boolean(liveRun && isLocalAgentRunLive(liveRun.phase) && !supersededTurn);
    const agentId = (typeof data?.agent === 'string' && isLocalAgentId(data.agent) ? data.agent : undefined)
        ?? liveRun?.agent
        ?? (typeof args.agent === 'string' && isLocalAgentId(args.agent) ? args.agent : undefined);
    const agentLabel = (typeof data?.agentLabel === 'string' ? data.agentLabel : undefined)
        ?? liveRun?.agentLabel
        ?? (agentId ? formatLocalAgentLabel(agentId) : t('localAgentsPanelSectionTitle'));
    const model = (typeof data?.model === 'string' ? data.model : undefined)
        ?? liveRun?.model
        ?? (typeof args.model === 'string' ? args.model : undefined);
    const effort = (typeof data?.effort === 'string' && data.effort ? data.effort : undefined)
        ?? (liveRun?.effort ?? undefined)
        ?? (typeof args.effort === 'string' ? args.effort : undefined);
    const category = (typeof data?.category === 'string' ? data.category : undefined)
        ?? liveRun?.category
        ?? (typeof args.category === 'string' ? args.category : undefined);
    const worktree = liveRun?.worktree ?? data?.worktree;
    const hasWorktree = Boolean(worktree);
    const readOnly = typeof data?.readOnly === 'boolean'
        ? data.readOnly
        : liveRun ? liveRun.readOnly : true;
    const durationMs = typeof data?.durationMs === 'number'
        ? data.durationMs
        : (!supersededTurn ? liveRun?.durationMs : undefined);
    const usage = (typeof data?.usage === 'object' && data.usage !== null
        ? data.usage
        : undefined) ?? (!supersededTurn ? liveRun?.usage : undefined);
    const tokensText = summarizeRunTokens(usage);
    const reviewObj = (typeof data?.review === 'object' && data.review !== null
        ? data.review
        : undefined) ?? liveRun?.review;
    const reviewReviewer = typeof reviewObj?.reviewer === 'string' ? reviewObj.reviewer : undefined;
    const reviewVerdict = reviewObj?.status === 'reviewed'
        ? (typeof reviewObj.decision?.decision === 'string'
            ? String(reviewObj.decision.decision)
            : 'approve')
        : undefined;
    const responseText = typeof data?.response === 'string' ? data.response : undefined;
    const promptText = typeof args.prompt === 'string' ? args.prompt : undefined;
    const dotState = isError || (!supersededTurn && liveRun?.phase === 'failed')
        ? 'error'
        : (!supersededTurn && liveRun?.phase === 'killed')
            ? 'warning'
            : effectiveLive
                ? 'ongoing'
                : 'done';
    const summary = isError
        ? (rawResult?.split('\n')[0] ?? t('localAgentsPhaseFailed'))
        : description || (category ?? t('localAgentsPanelSectionTitle'));
    const trailingMeta = [
        model ? `${model}${effort ? ` · ${effort}` : ''}` : '',
        durationMs !== undefined ? formatRunDuration(durationMs) : (effectiveLive ? t('localAgentsPhaseRunning') : ''),
    ].filter(Boolean).join(' · ');
    const canOpen = Boolean(effectiveRunId && canOpenLocalAgentRunInSidebar());
    return (_jsxs("div", { className: "dtr-tv", children: [_jsxs("style", { children: [TOOL_VIEW_STYLES, worktreeActionStyles] }), _jsxs("div", { className: "dtr-tv-head", children: [_jsxs("button", { type: "button", className: "dtr-tv-toggle", "aria-expanded": expanded, onClick: toggle, children: [_jsx("span", { className: "dtr-tv-icon", children: _jsx(TerminalGlyph, {}) }), _jsx("span", { className: "dtr-tv-dot", "data-state": dotState }), _jsx("span", { className: "dtr-tv-title", children: agentLabel }), summary && _jsxs(_Fragment, { children: [_jsx("span", { className: "dtr-tv-sep", "aria-hidden": true }), _jsx("span", { className: "dtr-tv-summary", "data-state": isError ? 'error' : undefined, children: summary })] }), trailingMeta && _jsx("span", { className: "dtr-tv-meta", children: trailingMeta }), _jsx(ChevronSvg, { open: expanded })] }), hasWorkbench() && effectiveRunId && _jsx("button", { type: "button", className: "dtr-tv-open-btn", onClick: () => openWorkbench('tasks', effectiveRunId), children: t('octopusJump') }), canOpen && effectiveRunId && (_jsx("button", { type: "button", className: "dtr-tv-open-btn", onClick: () => openLocalAgentRunInSidebar(effectiveRunId), children: effectiveLive ? t('localAgentsWatchLive') : t('localAgentsViewSession') }))] }), !supersededTurn && liveRun && hasPendingWorktree(liveRun) && _jsxs("div", { className: "dtr-tv-card wt-card-status", children: [_jsx("span", { className: "wt-pill", children: t('wtPending') }), (resultRunId || (blockCallId && liveRun.callId === blockCallId)) && _jsx(WorktreeActions, { run: liveRun, t: t, mergeLabel: "wtQuickMerge", discard: true }, liveRun.runId)] }), worktree?.status === 'merged' && _jsx("div", { className: "dtr-tv-meta", children: t(worktree.mergedVia === 'external' ? 'wtMergedExternal' : worktree.mergedVia === 'agent' ? 'wtMergedAgent' : 'localAgentsWorktreeMerged') }), expanded && (_jsxs("div", { className: "dtr-tv-card", children: [_jsxs("div", { className: "dtr-tv-facts", children: [_jsxs("span", { children: [_jsx("span", { className: "dtr-tv-fact-k", children: t('localAgentsFactAgent') }), agentLabel] }), model && (_jsxs("span", { children: [_jsx("span", { className: "dtr-tv-fact-k", children: t('localAgentsFactModel') }), model, effort ? ` (${effort})` : ''] })), [liveRun?.accountId ?? data?.accountId, liveRun?.evidence?.approvalPolicy ?? data?.evidence?.approvalPolicy,
                                liveRun?.routeSummary ?? data?.routeSummary].map((item, i) => typeof item === 'string' && _jsx("span", { children: item }, i)), category && _jsxs("span", { children: [_jsx("span", { className: "dtr-tv-fact-k", children: t('localAgentsFactCategory') }), category] }), _jsxs("span", { children: [_jsx("span", { className: "dtr-tv-fact-k", children: t('localAgentsFactMode') }), hasWorktree ? t('localAgentsWorktreeTag') : readOnly ? t('localAgentsReadOnlyTag') : t('localAgentsWriteTag'), isBackground ? ` · ${t('localAgentsBackgroundTag')}` : ''] }), reviewVerdict && (_jsxs("span", { children: [_jsx("span", { className: "dtr-tv-fact-k", children: t('localAgentsFactReview') }), reviewVerdict, reviewReviewer ? ` (${reviewReviewer})` : ''] })), tokensText && _jsxs("span", { children: [_jsx("span", { className: "dtr-tv-fact-k", children: "Token" }), tokensText] }), effectiveRunId && _jsxs("span", { children: [_jsx("span", { className: "dtr-tv-fact-k", children: t('localAgentsFactRun') }), _jsx("code", { children: effectiveRunId })] }), turn !== undefined && _jsxs("span", { children: [_jsx("span", { className: "dtr-tv-fact-k", children: t('localAgentsFactTurn') }), "#", turn] })] }), isError ? (_jsx("div", { className: "dtr-tv-error", children: rawResult ?? t('localAgentsPhaseFailed') })) : responseText ? (_jsx("div", { className: "dtr-tv-body", children: _jsx(SimpleMarkdown, { text: responseText, onOpenFile: openFile }) })) : isBackground ? (_jsx("div", { className: "dtr-tv-body", style: { fontSize: 12.5, color: 'var(--dsw-alias-label-secondary, inherit)' }, children: supersededTurn ? (_jsx("div", { children: t('localAgentsTurnFinishedHint', { turn }) })) : liveRun && !isLocalAgentRunLive(liveRun.phase)
                            ? (liveRun.responsePreview
                                ? _jsx(SimpleMarkdown, { text: liveRun.responsePreview, onOpenFile: openFile })
                                : _jsx("div", { children: liveRun.phaseDetail ?? t('localAgentsPhaseCompleted') }))
                            : _jsx("div", { children: liveRun?.phaseDetail ?? t('localAgentsBackgroundHint') }) })) : runningCall ? (_jsx("div", { className: "dtr-tv-body", style: { fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary, #888)' }, children: liveRun?.phaseDetail ?? t('localAgentsPhaseRunning') })) : null, promptText && (_jsxs("details", { className: "dtr-tv-prompt", children: [_jsx("summary", { children: t('localAgentsPromptLabel') }), _jsx("div", { className: "dtr-tv-prompt-text", children: promptText })] }))] }))] }));
}
export function LocalAgentStatusToolView(props) {
    const { t, phase, block, useDisclosure } = props;
    const { expanded, toggle } = useDisclosure();
    const rawResult = readResultText(props);
    const data = parseJsonObject(rawResult);
    const isError = phase === 'result' && block.isError === true;
    const running = phase === 'preparing' || phase === 'start';
    const priority = typeof data?.priority === 'string' ? data.priority : undefined;
    const writePolicy = data?.writePolicy === 'worktree'
        ? 'worktree'
        : (data?.writePolicy === 'workspace-write' || data?.allowWrite === true ? 'workspace-write' : 'read-only');
    const agents = Array.isArray(data?.agents) ? data.agents : [];
    const readyLabels = agents
        .filter(a => a.enabled !== false && a.available === true)
        .map(a => `${typeof a.label === 'string' ? a.label : String(a.id)} ✓`);
    const summary = isError
        ? (rawResult?.split('\n')[0] ?? t('localAgentsPhaseFailed'))
        : running
            ? t('localAgentsChecking')
            : [priority, ...readyLabels].filter(Boolean).join(' · ');
    return (_jsxs("div", { className: "dtr-tv", children: [_jsx("style", { children: TOOL_VIEW_STYLES }), _jsx("div", { className: "dtr-tv-head", children: _jsxs("button", { type: "button", className: "dtr-tv-toggle", "aria-expanded": expanded, onClick: toggle, children: [_jsx("span", { className: "dtr-tv-icon", children: _jsx(TerminalGlyph, {}) }), _jsx("span", { className: "dtr-tv-dot", "data-state": isError ? 'error' : running ? 'ongoing' : 'done' }), _jsx("span", { className: "dtr-tv-title", children: t('localAgentsStatusTitle') }), summary && _jsxs(_Fragment, { children: [_jsx("span", { className: "dtr-tv-sep", "aria-hidden": true }), _jsx("span", { className: "dtr-tv-summary", "data-state": isError ? 'error' : undefined, children: summary })] }), _jsx(ChevronSvg, { open: expanded })] }) }), expanded && (_jsx("div", { className: "dtr-tv-card", children: isError ? (_jsx("div", { className: "dtr-tv-error", children: rawResult })) : data ? (_jsxs(_Fragment, { children: [_jsxs("div", { className: "dtr-tv-facts", children: [priority && _jsxs("span", { children: [_jsx("span", { className: "dtr-tv-fact-k", children: t('localAgentsPriorityLabel') }), priority] }), _jsxs("span", { children: [_jsx("span", { className: "dtr-tv-fact-k", children: t('localAgentsFactMode') }), writePolicy === 'workspace-write'
                                            ? t('localAgentsWriteTag')
                                            : writePolicy === 'worktree'
                                                ? t('localAgentsWorktreeTag')
                                                : t('localAgentsReadOnlyTag')] })] }), _jsx("div", { className: "dtr-tv-status-grid", children: agents.map((agent, idx) => {
                                const id = String(agent.id ?? idx);
                                const label = typeof agent.label === 'string' ? agent.label : id;
                                const version = typeof agent.version === 'string' ? `v${agent.version}` : '';
                                const enabled = agent.enabled !== false;
                                const available = agent.available === true;
                                const models = Array.isArray(agent.models) ? agent.models : [];
                                const state = !enabled ? t('localAgentsDisabled') : available ? t('localAgentsReady') : t('localAgentsUnavailable');
                                return (_jsxs("div", { children: [_jsxs("div", { className: "dtr-tv-agent-line", children: [_jsxs("span", { style: { display: 'inline-flex', alignItems: 'center', gap: 6 }, children: [_jsx("span", { className: "dtr-tv-dot", "data-state": !enabled ? 'warning' : available ? 'done' : 'error' }), _jsx("strong", { children: label }), version && _jsx("span", { style: { color: 'var(--dsw-alias-label-tertiary, #888)', fontSize: 11.5 }, children: version })] }), _jsxs("span", { style: { color: 'var(--dsw-alias-label-tertiary, #888)', fontSize: 12 }, children: [state, available ? ` · ${models.length}` : ''] })] }), models.length > 0 && (_jsx("div", { className: "dtr-tv-agent-models", children: models.map(m => String(m.label ?? m.id)).join(' · ') }))] }, id));
                            }) })] })) : null }))] }));
}
const worktreeActionLabels = {
    merge: 'wtMerge', mark_merged: 'wtMarkMerged', discard: 'wtDiscard', reconcile: 'wtReconcile',
};
export function LocalAgentWorktreeToolView(props) {
    const { block, t, phase } = props;
    const args = readBlockArgs(props);
    const raw = readResultText(props);
    const data = parseJsonObject(raw);
    const action = data?.action ?? args.action ?? block.args?.text?.('action');
    const runId = data?.runId ?? args.run_id ?? block.args?.text?.('run_id');
    const title = typeof action === 'string' && Object.hasOwn(worktreeActionLabels, action)
        ? worktreeActionLabels[action] : 'wtWorktrees';
    const wt = data?.worktree;
    const rec = data?.reconcile;
    const error = data?.ok === false || block.isError || (phase === 'result' && data?.ok !== true);
    const summary = phase !== 'result' ? t('localAgentsPhaseRunning') : error
        ? t(data?.conflict ? 'wtConflict' : 'localAgentsPhaseFailed')
        : data?.alreadyMerged ? t('wtAlreadyMerged') : action === 'mark_merged' ? t(data?.verified ? 'wtVerified' : 'wtUnverified')
            : action === 'discard' ? t('localAgentsWorktreeDiscarded') : action === 'merge' ? t('wtMergedAgent') : t('wtReconciled');
    const detail = error ? (typeof data?.error === 'string' ? data.error : block.error?.message ?? raw)
        : rec?.detail ?? data?.result?.message;
    return _jsxs("div", { className: "dtr-tv", children: [_jsxs("style", { children: [TOOL_VIEW_STYLES, worktreeActionStyles] }), _jsxs("div", { className: "dtr-tv-card", children: [_jsxs("div", { className: "dtr-tv-head", children: [_jsx("span", { className: "dtr-tv-dot", "data-state": phase !== 'result' ? 'ongoing' : error ? 'error' : 'done' }), _jsx("strong", { children: t(title) }), _jsx("span", { children: summary })] }), _jsxs("div", { className: "dtr-tv-facts", children: [typeof runId === 'string' && _jsxs("span", { children: [_jsx("span", { className: "dtr-tv-fact-k", children: t('localAgentsFactRun') }), _jsx("code", { children: runId })] }), wt?.branch && _jsxs("code", { children: [wt.branch, wt.baseBranch && _jsxs(_Fragment, { children: [" \u2192 ", wt.baseBranch] })] }), wt?.mergeCommit && _jsx("code", { children: wt.mergeCommit.slice(0, 12) }), rec?.state && Object.hasOwn(classificationLabels, rec.state) && _jsx("span", { children: t(classificationLabels[rec.state]) }), data?.cleaned === true && _jsx("span", { children: t('wtCleaned') })] }), detail && _jsx("div", { className: error ? 'dtr-tv-error' : 'dtr-tv-body', children: detail }), typeof runId === 'string' && canOpenLocalAgentRunInSidebar() && _jsx("div", { className: "wt-card-status wt-actions", children: _jsx("button", { type: "button", className: "wt-view", onClick: () => openLocalAgentRunInSidebar(runId), children: t('wtInspect') }) })] })] });
}
//# sourceMappingURL=LocalAgentToolViews.js.map