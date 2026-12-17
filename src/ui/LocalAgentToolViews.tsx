import { formatOpenCodeDiagnostic, isOpenCodeCode, openCodeMessage } from '../core/opencode.ts';
import { openCodeModelDetail } from './route-models.ts';
import { hasWorkbench, openWorkbench } from './octopus-navigation.ts';
import { RouteEvidence, routeEvidenceStyles } from './RouteEvidence.tsx';
import { phaseLabel, receiptLabel, runDotState } from './octopus-labels.ts';
import * as React from 'react';
import {
  formatRunDuration, isMergeOid,
  isLocalAgentRunLive,
  summarizeRunTokens,
  type LocalAgentRunSnapshot,
} from '../core/local-agent-runs.ts';
import { formatLocalAgentLabel, isLocalAgentId } from '../core/local-agents.ts';
import {
  canOpenLocalAgentRunInSidebar,
  openLocalAgentRunInSidebar,
  useLocalAgentRuns,
} from './local-agent-runs-client.ts';
import { hasPendingWorktree, WorktreeActions, worktreeActionStyles } from './LocalAgentWorktreeDock.tsx';
import { WorktreeHistory } from './WorktreeMergeNotice.tsx';
import { hasReviewOnlyWorktree, isOpenCodeEditWorktree } from './worktree-state.ts';
import { classificationLabels } from './worktree-storage.ts';
import { SimpleMarkdown } from './SimpleMarkdown.tsx';
import type { Translate } from './settings-copy.ts';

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
.dtr-tv-facts > span { min-width: 0; overflow-wrap: anywhere; }
.dtr-tv-toggle .dtr-tv-meta { min-width: 0; max-width: 45%; overflow: hidden; text-overflow: ellipsis; }
.dtr-tv-fact-k {
  color: var(--dsw-alias-label-tertiary, #888);
  margin-right: 4px;
}
.dtr-tv-body {
  padding: 12px 14px;
  max-height: 360px;
  overflow-y: auto;
}
.dtr-tv-paged {
  padding: 6px 14px;
  border-top: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.18));
  font-size: 11.5px;
  color: var(--dsw-alias-label-tertiary, #888);
  font-variant-numeric: tabular-nums;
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
` + routeEvidenceStyles;

export interface ToolCallSlotProps {
  t: Translate;
  sessionId?: string;
  phase: 'preparing' | 'start' | 'result';
  block: {
    id?: string;
    callId?: string;
    argsRaw?: string;
    args?: { text?(key: string): string | undefined };
    call?: { id?: string; callId?: string; argsRaw?: string; name?: string } | null;
    content?: readonly { type: string; text?: string }[];
    isError?: boolean;
    error?: { name?: string; code?: string; message?: string };
  };
  useDisclosure: () => { expanded: boolean; toggle: () => void };
  openFile?: (path: string, options?: { line?: number }) => void;
}

function parseJsonObject(raw?: string): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch { /* ignore partial/invalid json */ }
  return undefined;
}

function readBlockArgs(props: ToolCallSlotProps): Record<string, unknown> {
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

function readResultText(props: ToolCallSlotProps): string | undefined {
  if (props.phase !== 'result' || !Array.isArray(props.block.content)) return undefined;
  const texts = props.block.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text' && typeof b.text === 'string')
    .map(b => b.text);
  if (texts.length > 0) return texts.join('\n');
  if (props.block.error?.message) return props.block.error.message;
  if (props.block.error?.name) return `${props.block.error.name}: ${props.block.error.code ?? ''}`;
  return undefined;
}

function TerminalGlyph() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden>
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" stroke="currentColor" strokeWidth="1.25" />
      <path d="M4.75 6.25L7 8.25L4.75 10.25M8.25 10.25H11.25" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ChevronSvg({ open }: { open: boolean }) {
  return (
    <span className="dtr-tv-chev" data-open={open ? '1' : '0'} aria-hidden>
      <svg width="11" height="11" viewBox="0 0 12 12" fill="none">
        <path d="M4.5 2.5L8 6L4.5 9.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}

function findMatchingRun(
  runs: readonly LocalAgentRunSnapshot[],
  runId: string | undefined,
  callId: string | undefined,
  description: string | undefined,
  running: boolean,
): LocalAgentRunSnapshot | undefined {
  if (runId) {
    return runs.find(r => r.runId === runId);
  }
  if (callId) {
    const byCall = runs.find(r => r.callId === callId);
    if (byCall) return byCall;
  }
  if (!description) return undefined;
  const trimmed = description.trim();
  if (!trimmed) return undefined;
  // Never fall back to an unrelated active run; only match when description uniquely identifies one run.
  const candidates = running
    ? runs.filter(r => isLocalAgentRunLive(r.phase) && r.description.trim() === trimmed)
    : runs.filter(r => r.description.trim() === trimmed);
  return candidates.length === 1 ? candidates[0] : undefined;
}

function ensureStyleTag(id: string, css: string): boolean {
  if (typeof document === 'undefined' || !document.head) return false;
  if (!document.getElementById(id)) {
    const el = document.createElement('style');
    el.id = id;
    el.textContent = css;
    document.head.appendChild(el);
  }
  return true;
}

export function LocalAgentDelegateToolView(props: ToolCallSlotProps) {
  const toolStylesMounted = ensureStyleTag('dtr-tool-view-styles', TOOL_VIEW_STYLES + worktreeActionStyles);
  const { t, sessionId, phase, block, useDisclosure, openFile } = props;
  const { expanded, toggle } = useDisclosure();
  const { runs } = useLocalAgentRuns(sessionId);

  const args = readBlockArgs(props);
  const rawResult = readResultText(props);
  const isError = phase === 'result' && block.isError === true;
  // DSH alpha.4 prefixes thrown tool messages in the text block.
  const data = parseJsonObject(isError ? rawResult?.replace(/^Error: /, '') : rawResult);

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
  const match = findMatchingRun(runs, resultRunId, blockCallId, description, runningCall);
  const ownedRun = match?.sessionId === sessionId ? match : undefined;
  const effectiveRunId = match && !ownedRun ? undefined : resultRunId ?? ownedRun?.runId;

  const status = typeof data?.status === 'string' ? data.status : undefined;
  const isBackground = status === 'background' || (!status && args.run_in_background !== false);
  const resumed = Boolean(args.resume_run_id) || data?.resumed === true;
  const turn = typeof data?.turn === 'number' ? data.turn : !resumed && status === 'background' && data?.jobId ? 1 : undefined;
  const supersededTurn = !runningCall && typeof ownedRun?.turns === 'number' && ownedRun.turns > (turn ?? 1);
  // Only the immutable first decision can cross turns, and only by the result's run ID.
  const firstDispatch = !resumed && Boolean(resultRunId) &&
    (data?.turn === 1 || (data?.turn === undefined && !supersededTurn));
  const firstDecision = firstDispatch && ownedRun?.runId === resultRunId ? ownedRun?.routeDecision : undefined;
  const cardTurn = resumed ? (turn && turn > 1 ? turn : undefined) : turn ?? 1;
  const latestRun = (ownedRun?.turns ?? 1) === cardTurn ? ownedRun : undefined;
  // The snapshot belongs to the latest turn. Never borrow its account, receipt,
  // actions or permissions for an older card when the same run was resumed.
  const liveRun = supersededTurn || latestRun?.sessionId !== sessionId ? undefined : latestRun;
  const effectiveLive = runningCall || Boolean(liveRun && isLocalAgentRunLive(liveRun.phase));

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
  // A background receipt can precede a worktree downgrade. Use one boundary source,
  // including the absence of a worktree, instead of combining two points in time.
  const boundarySource = isBackground && resultRunId && liveRun?.runId === resultRunId ? liveRun : data;
  const worktree = liveRun?.worktree ?? (boundarySource?.worktree as LocalAgentRunSnapshot['worktree']);
  const hasWorktree = Boolean(worktree);
  const savedBoundary = (boundarySource?.evidence as { writeBoundary?: unknown } | undefined)?.writeBoundary;
  const readOnly = typeof boundarySource?.readOnly === 'boolean' ? boundarySource.readOnly : liveRun?.readOnly ??
    (savedBoundary === 'read-only' ? true : savedBoundary === 'workspace-write' || savedBoundary === 'worktree' ? false : undefined);
  const durationMs = typeof data?.durationMs === 'number'
    ? data.durationMs
    : (!supersededTurn ? liveRun?.durationMs : undefined);
  const usage = (typeof data?.usage === 'object' && data.usage !== null
    ? data.usage as Record<string, unknown>
    : undefined) ?? (!supersededTurn ? liveRun?.usage : undefined);
  const tokensText = summarizeRunTokens(usage);
  const reviewObj = (typeof data?.review === 'object' && data.review !== null
    ? data.review as Record<string, unknown>
    : undefined) ?? (liveRun?.review as Record<string, unknown> | undefined);
  const reviewReviewer = typeof reviewObj?.reviewer === 'string' ? reviewObj.reviewer : undefined;
  const reviewVerdict = reviewObj?.status === 'reviewed'
    ? (typeof (reviewObj.decision as { decision?: unknown } | undefined)?.decision === 'string'
      ? String((reviewObj.decision as { decision: string }).decision)
      : 'approve')
    : undefined;
  const responseText = typeof data?.response === 'string' ? data.response : undefined;
  const hasMore = data?.hasMore === true;
  const returnedChars = typeof data?.returnedChars === 'number' ? data.returnedChars : undefined;
  const totalChars = typeof data?.totalChars === 'number' ? data.totalChars : undefined;
  const nextOffset = typeof data?.nextOffset === 'number' ? data.nextOffset : undefined;
  const isPaged = !isError && (hasMore || (returnedChars !== undefined && totalChars !== undefined && returnedChars < totalChars));
  const pagedReturned = returnedChars ?? responseText?.length ?? 0;
  const pagedTotal = totalChars ?? pagedReturned;
  const promptText = typeof args.prompt === 'string' ? args.prompt : undefined;

  const receipt = data?.receipt ?? (isError ? undefined : liveRun?.receipt);
  const code = (receipt as { code?: unknown } | undefined)?.code;
  const diagnostic = isOpenCodeCode(code)
    ? formatOpenCodeDiagnostic(code, data?.error ?? liveRun?.error, t('language') === 'zh')
    : undefined;
  const settledPhase = status === 'failed' || status === 'killed' || status === 'completed' ? status : liveRun?.phase;
  const dotState = settledPhase === 'killed'
    ? 'warning'
    : isError || settledPhase === 'failed'
      ? 'error'
      : runDotState(settledPhase ?? (effectiveLive ? 'running' : 'completed'), receipt);

  const summary = diagnostic ?? (isError
    ? (typeof data?.error === 'string' ? data.error : rawResult?.split('\n')[0] ?? t('localAgentsPhaseFailed'))
    : description || (category ?? t('localAgentsPanelSectionTitle')));
  const trailingMeta = [
    settledPhase === 'killed' ? phaseLabel(settledPhase, t) : receiptLabel(receipt, t),
    model ? `${model}${effort ? ` · ${effort}` : ''}` : '',
    durationMs !== undefined ? formatRunDuration(durationMs) : (effectiveLive ? t('localAgentsPhaseRunning') : ''),
    isPaged ? t('localAgentsOutputPagedShort', { returned: pagedReturned, total: pagedTotal }) : '',
  ].filter(Boolean).join(' · ');

  const canOpen = Boolean(effectiveRunId && canOpenLocalAgentRunInSidebar());

  return (
    <div className="dtr-tv">
      {!toolStylesMounted && <style>{TOOL_VIEW_STYLES}{worktreeActionStyles}</style>}
      <div className="dtr-tv-head">
        <button
          type="button"
          className="dtr-tv-toggle"
          aria-expanded={expanded}
          onClick={toggle}
        >
          <span className="dtr-tv-icon"><TerminalGlyph /></span>
          <span className="dtr-tv-dot" data-state={dotState} />
          <span className="dtr-tv-title">{agentLabel}</span>
          {summary && <>
            <span className="dtr-tv-sep" aria-hidden />
            <span className="dtr-tv-summary" data-state={isError ? 'error' : undefined}>{summary}</span>
          </>}
          {trailingMeta && <span className="dtr-tv-meta">{trailingMeta}</span>}
          <ChevronSvg open={expanded} />
        </button>
        {hasWorkbench() && effectiveRunId && <button type="button" className="dtr-tv-open-btn" onClick={() => openWorkbench('tasks', effectiveRunId, sessionId)}>{t('octopusJump')}</button>}
        {canOpen && effectiveRunId && (
          <button
            type="button"
            className="dtr-tv-open-btn"
            onClick={() => openLocalAgentRunInSidebar(effectiveRunId)}
          >
            {effectiveLive ? t('localAgentsWatchLive') : t('localAgentsViewSession')}
          </button>
        )}
      </div>

      {!supersededTurn && liveRun && hasPendingWorktree(liveRun) && <div className="dtr-tv-card wt-card-status">
        <span className="wt-pill">{t('wtPending')}</span>
        {(resultRunId || (blockCallId && liveRun.callId === blockCallId))
          ? <WorktreeActions key={liveRun.runId} run={liveRun} t={t} discard/>
          : <WorktreeHistory worktree={liveRun.worktree} t={t} className="wt-feedback-agent"/>}
      </div>}
      {!supersededTurn && liveRun && hasReviewOnlyWorktree(liveRun) && <div className="dtr-tv-card wt-card-status" data-review-only="true">
        <span className="wt-pill" data-review-only="true">{t('wtReviewOnlyLabel')}</span>
        {(resultRunId || (blockCallId && liveRun.callId === blockCallId))
          ? <WorktreeActions key={liveRun.runId} run={liveRun} t={t} discard reviewOnlyLabel={false}/>
          : null}
      </div>}
      {!supersededTurn && worktree && !liveRun?.worktree?.openCodeEdit && !(liveRun && hasPendingWorktree(liveRun)) &&
        <WorktreeHistory worktree={worktree} t={t}/>}

      {expanded && (
        <div className="dtr-tv-card">
          <div className="dtr-tv-facts">
            <span><span className="dtr-tv-fact-k">{t('localAgentsFactAgent')}</span>{agentLabel}</span>
            {model && (
              <span>
                <span className="dtr-tv-fact-k">{t('localAgentsFactModel')}</span>
                {model}{effort ? ` (${effort})` : ''}
              </span>
            )}
            {[liveRun?.accountId ?? data?.accountId, liveRun?.evidence?.approvalPolicy ?? (data?.evidence as { approvalPolicy?: unknown })?.approvalPolicy].map((item, i) => typeof item === 'string' && <span key={i}>{item}</span>)}
            {category && <span><span className="dtr-tv-fact-k">{t('localAgentsFactCategory')}</span>{category}</span>}
             {(hasWorktree || readOnly !== undefined || isBackground) && <span>
               <span className="dtr-tv-fact-k">{t('localAgentsFactMode')}</span>
               {isOpenCodeEditWorktree(worktree) ? t('wtReviewOnlyLabel') : hasWorktree || savedBoundary === 'worktree' ? t('localAgentsWorktreeTag') : readOnly === undefined ? '' : readOnly ? t('localAgentsReadOnlyTag') : t('localAgentsWriteTag')}
               {isBackground ? ` · ${t('localAgentsBackgroundTag')}` : ''}
             </span>}
            {reviewVerdict && (
              <span>
                <span className="dtr-tv-fact-k">{t('localAgentsFactReview')}</span>
                {reviewVerdict}{reviewReviewer ? ` (${reviewReviewer})` : ''}
              </span>
            )}
            {tokensText && <span><span className="dtr-tv-fact-k">Token</span>{tokensText}</span>}
            {effectiveRunId && <span><span className="dtr-tv-fact-k">{t('localAgentsFactRun')}</span><code>{effectiveRunId}</code></span>}
            {turn !== undefined && <span><span className="dtr-tv-fact-k">{t('localAgentsFactTurn')}</span>#{turn}</span>}
            {isPaged && <span>{t('localAgentsOutputPagedShort', { returned: pagedReturned, total: pagedTotal })}</span>}
          </div>

          {firstDispatch && <RouteEvidence decision={firstDecision} t={t} compact />}
          {isError || diagnostic ? (
            <div className="dtr-tv-error">{diagnostic ?? rawResult ?? t('localAgentsPhaseFailed')}</div>
          ) : responseText ? (
            <>
              <div className="dtr-tv-body">
                <SimpleMarkdown text={responseText} onOpenFile={openFile} />
              </div>
              {isPaged && (
                <div className="dtr-tv-paged">
                  {nextOffset !== undefined
                    ? t('localAgentsOutputPaged', { returned: pagedReturned, total: pagedTotal, nextOffset })
                    : t('localAgentsOutputPagedShort', { returned: pagedReturned, total: pagedTotal })}
                </div>
              )}
            </>
          ) : isBackground ? (
            <div className="dtr-tv-body" style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-secondary, inherit)' }}>
              {supersededTurn ? (
                 <div>{turn !== undefined ? t('localAgentsTurnFinishedHint', { turn }) : t('localAgentsViewSession')}</div>
              ) : liveRun && !isLocalAgentRunLive(liveRun.phase)
                ? (liveRun.responsePreview
                  ? <SimpleMarkdown text={liveRun.responsePreview} onOpenFile={openFile} />
                   : <div>{liveRun.phaseDetail ?? phaseLabel(liveRun.phase, t, receipt)}</div>)
                : <div>{liveRun?.phaseDetail ?? t('localAgentsBackgroundHint')}</div>}
            </div>
          ) : runningCall ? (
            <div className="dtr-tv-body" style={{ fontSize: 12.5, color: 'var(--dsw-alias-label-tertiary, #888)' }}>
              {liveRun?.phaseDetail ?? t('localAgentsPhaseRunning')}
            </div>
          ) : null}

          {promptText && (
            <details className="dtr-tv-prompt">
              <summary>{t('localAgentsPromptLabel')}</summary>
              <div className="dtr-tv-prompt-text">{promptText}</div>
            </details>
          )}
        </div>
      )}
    </div>
  );
}

export function LocalAgentStatusToolView(props: ToolCallSlotProps) {
  const { t, phase, block, useDisclosure } = props;
  const { expanded, toggle } = useDisclosure();
  const rawResult = readResultText(props);
  const data = parseJsonObject(rawResult);
  const isError = phase === 'result' && block.isError === true;
  const running = phase === 'preparing' || phase === 'start';

  const writePolicy = data?.writePolicy === 'worktree'
    ? 'worktree'
    : (data?.writePolicy === 'workspace-write' || data?.allowWrite === true ? 'workspace-write' : 'read-only');
  const agents = Array.isArray(data?.agents) ? data.agents as Record<string, unknown>[] : [];
  const readyLabels = agents
    .filter(a => a.enabled !== false && a.available === true)
    .map(a => `${typeof a.label === 'string' ? a.label : String(a.id)} ✓`);
  const summary = isError
    ? t('localAgentsPhaseFailed')
    : running
      ? t('localAgentsChecking')
      : readyLabels.join(' · ');

  const statusStylesMounted = ensureStyleTag('dtr-tool-view-styles', TOOL_VIEW_STYLES + worktreeActionStyles);
  return (
    <div className="dtr-tv">
      {!statusStylesMounted && <style>{TOOL_VIEW_STYLES}</style>}
      <div className="dtr-tv-head">
        <button
          type="button"
          className="dtr-tv-toggle"
          aria-expanded={expanded}
          onClick={toggle}
        >
          <span className="dtr-tv-icon"><TerminalGlyph /></span>
          <span className="dtr-tv-dot" data-state={isError ? 'error' : running ? 'ongoing' : 'done'} />
          <span className="dtr-tv-title">{t('localAgentsStatusTitle')}</span>
          {summary && <>
            <span className="dtr-tv-sep" aria-hidden />
            <span className="dtr-tv-summary" data-state={isError ? 'error' : undefined}>{summary}</span>
          </>}
          <ChevronSvg open={expanded} />
        </button>
      </div>

      {expanded && (
        <div className="dtr-tv-card">
          {isError ? (
            <div className="dtr-tv-error">{t('localAgentsDetailProbeError')}</div>
          ) : data ? (
            <>
              <div className="dtr-tv-facts">
                <span>
                  <span className="dtr-tv-fact-k">{t('localAgentsFactMode')}</span>
                  {writePolicy === 'workspace-write'
                    ? t('localAgentsWriteTag')
                    : writePolicy === 'worktree'
                      ? t('localAgentsWorktreeTag')
                      : t('localAgentsReadOnlyTag')}
                </span>
                {typeof data.sessionRuns === 'object' && data.sessionRuns !== null &&
                  typeof (data.sessionRuns as { activeCount?: unknown }).activeCount === 'number' &&
                  typeof (data.sessionRuns as { maxConcurrent?: unknown }).maxConcurrent === 'number' && (
                  <span>
                    <span className="dtr-tv-fact-k">{t('localAgentsPhaseRunning')}</span>
                    {String((data.sessionRuns as { activeCount: number }).activeCount)}/{String((data.sessionRuns as { maxConcurrent: number }).maxConcurrent)}
                  </span>
                )}
              </div>
              <div className="dtr-tv-status-grid">
                {agents.map((agent, idx) => {
                  const id = String(agent.id ?? idx);
                  const label = typeof agent.label === 'string' ? agent.label : id;
                  const version = typeof agent.version === 'string' ? `v${agent.version}` : '';
                  const enabled = agent.enabled !== false;
                  const available = agent.available === true;
                  const models = Array.isArray(agent.models) ? agent.models as Record<string, unknown>[] : [];
                  const modelCount = typeof agent.modelCount === 'number' ? agent.modelCount : models.length;
                  // Unknown CLI diagnostics may contain credentials. Render only known messages.
                  const errText = id === 'opencode' && isOpenCodeCode(agent.code) ? openCodeMessage(agent.code, t('language') === 'zh')
                    : agent.error === 'Codex account status timed out before identity could be confirmed'
                    || agent.error === 'AGY has no active account' ? agent.error
                    : agent.error ? t('localAgentsDetailProbeError') : '';
                  const state = !enabled
                    ? t('localAgentsDisabled')
                    : available
                      ? t('localAgentsReady')
                      : agent.signedIn === false
                        ? t('localAgentsSignedOut')
                        : t('localAgentsUnavailable');
                  return (
                    <div key={id}>
                      <div className="dtr-tv-agent-line">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <span className="dtr-tv-dot" data-state={!enabled ? 'warning' : available ? 'done' : 'error'} />
                          <strong>{label}</strong>
                          {version && <span style={{ color: 'var(--dsw-alias-label-tertiary, #888)', fontSize: 11.5 }}>{version}</span>}
                        </span>
                        <span style={{ color: 'var(--dsw-alias-label-tertiary, #888)', fontSize: 12 }}>
                          {state}{available ? ` · ${modelCount}` : ''}
                          {enabled && typeof agent.autoParticipate === 'boolean' &&
                            ' · ' + t(agent.autoParticipate ? 'routeAutomatic' : 'routeExplicit')}
                        </span>
                      </div>
                      {!available && enabled && errText && (
                        <div className="dtr-tv-agent-models">{errText}</div>
                      )}
                      {models.length > 0 && (
                        <div className="dtr-tv-agent-models">
                          {models.map(m => {
                            if (id !== 'opencode' || typeof m.id !== 'string') return String(m.label ?? m.id);
                            const meta = m.openCode;
                            if (!meta || typeof meta !== 'object' || !('anonymous' in meta) || !('price' in meta))
                              return m.id + ' · ' + openCodeModelDetail({id:m.id},t);
                            const price = meta.price === 'free' || meta.price === 'paid' ? meta.price : 'unknown';
                            const origin = 'origin' in meta && (meta.origin === 'native' || meta.origin === 'zen' || meta.origin === 'local')
                              ? meta.origin : undefined;
                            return m.id + ' · ' + openCodeModelDetail({id:m.id,openCode:{anonymous:meta.anonymous === true,price,
                              ...(origin && {origin}),
                              ...('nativeChat' in meta && meta.nativeChat === true && {nativeChat:true})}},t);
                          }).join(' · ')}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          ) : null}
        </div>
      )}
    </div>
  );
}

const worktreeActionLabels = {
  pending: 'rootPendingAction', inspect: 'mmReview', diff: 'wtViewDiff', file_diff: 'wtViewDiff', status: 'wtWorktrees',
  integrate: 'mmHistory', covered: 'mmHistory', retain: 'mmHistory', repair: 'mmPrevious',
  merge: 'wtMerge', mark_merged: 'wtMarkMerged', discard: 'wtDiscard', reconcile: 'wtReconcile',
} as const;

export function LocalAgentWorktreeToolView(props: ToolCallSlotProps) {
  const { block, t, phase } = props;
  const args = readBlockArgs(props);
  const raw = readResultText(props);
  const data = parseJsonObject(raw);
  const action = data?.action ?? args.action ?? block.args?.text?.('action');
  const members = Array.isArray(args.members) ? args.members as Record<string, unknown>[] : [];
  const runId = data?.runId ?? args.run_id ?? members[0]?.run_id ?? block.args?.text?.('run_id');
  const title = typeof action === 'string' && Object.hasOwn(worktreeActionLabels, action)
    ? worktreeActionLabels[action as keyof typeof worktreeActionLabels] : 'wtWorktrees';
  const wt = data?.worktree as { branch?: string; baseBranch?: string; mergeCommit?: string } | undefined;
  const rec = data?.reconcile as { state?: string; detail?: string } | undefined;
  const error = data?.ok === false || block.isError || (phase === 'result' && data?.ok !== true);
  const totalFiles = typeof data?.totalFiles === 'number' ? data.totalFiles : undefined;
  const inlineCount = Array.isArray(data?.inlineDiffs) ? data.inlineDiffs.length : 0;
  const summary = phase !== 'result' ? t('localAgentsPhaseRunning') : error
    ? t(data?.conflict ? 'wtConflict' : 'localAgentsPhaseFailed')
    : action === 'pending' ? t('rootPendingCount', { count: Array.isArray(data?.items) ? data.items.length : 0 })
    : ['inspect', 'diff', 'file_diff', 'status'].includes(String(action)) ? t('mmReview') : action === 'repair' ? t('mmPrevious')
    : action === 'integrate' || action === 'merge' ? t(isMergeOid(data?.commit ?? wt?.mergeCommit) ? 'wtMergedAgent' : 'wtUnverified')
    : action === 'covered' ? t('mmCovered')
    : action === 'retain' ? t('mmRetained') : data?.alreadyMerged ? t('wtAlreadyMerged') : action === 'mark_merged' ? t(data?.verified ? 'wtVerified' : 'wtUnverified')
    : action === 'discard' ? t('localAgentsWorktreeDiscarded') : t('wtReconciled');
  const detail = error ? (typeof data?.error === 'string' ? data.error : block.error?.message ?? raw)
    : typeof data?.reason === 'string' ? data.reason : typeof data?.commit === 'string' ? data.commit : rec?.detail ?? (data?.result as { message?: string } | undefined)?.message;
  const wtStylesMounted = ensureStyleTag('dtr-tool-view-styles', TOOL_VIEW_STYLES + worktreeActionStyles);
  return <div className="dtr-tv">
    {!wtStylesMounted && <style>{TOOL_VIEW_STYLES}{worktreeActionStyles}</style>}
    <div className="dtr-tv-card">
      <div className="dtr-tv-head"><span className="dtr-tv-dot" data-state={phase !== 'result' ? 'ongoing' : error ? 'error' : 'done'}/>
        <strong>{t(title)}</strong><span>{summary}</span>
      </div>
      <div className="dtr-tv-facts">
        {typeof runId === 'string' && <span><span className="dtr-tv-fact-k">{t('localAgentsFactRun')}</span><code>{runId}</code></span>}
        {totalFiles !== undefined && <span><code>{totalFiles}</code> files{inlineCount > 0 ? ` (${inlineCount} inline)` : ''}</span>}
        {wt?.branch && <code>{wt.branch}{wt.baseBranch && <> → {wt.baseBranch}</>}</code>}
        {wt?.mergeCommit && <code>{wt.mergeCommit.slice(0, 12)}</code>}
        {rec?.state && Object.hasOwn(classificationLabels, rec.state) && <span>{t(classificationLabels[rec.state as keyof typeof classificationLabels])}</span>}
        {data?.cleaned === true && <span>{t('wtCleaned')}</span>}
      </div>
      {detail && <div className={error ? 'dtr-tv-error' : 'dtr-tv-body'}>{detail}</div>}
      {typeof runId === 'string' && canOpenLocalAgentRunInSidebar() && <div className="wt-card-status wt-actions">
        <button type="button" className="wt-view" onClick={() => openLocalAgentRunInSidebar(runId)}>{t('wtInspect')}</button>
      </div>}
    </div>
  </div>;
}

export function LocalAgentResultToolView(props: ToolCallSlotProps) {
  const { block, t, phase } = props;
  const args = readBlockArgs(props);
  const raw = readResultText(props);
  const data = parseJsonObject(raw);
  const stylesMounted = ensureStyleTag('dtr-tool-view-styles', TOOL_VIEW_STYLES);
  const toolError = block.isError === true || data?.ok === false;
  const running = phase !== 'result';
  const mode = typeof data?.mode === 'string' ? data.mode : undefined;
  const runId = typeof data?.runId === 'string'
    ? data.runId
    : typeof args.run_id === 'string' ? args.run_id : block.args?.text?.('run_id');
  const runsArg = Array.isArray(args.runs) ? args.runs : undefined;
  const status = typeof data?.status === 'string' ? data.status : undefined;
  const turnFailed = !toolError && !running && (status === 'failed' || status === 'killed');
  const turn = typeof data?.turn === 'number' ? data.turn : typeof args.turn === 'number' ? args.turn : undefined;
  const summary = running
    ? t('localAgentsPhaseRunning')
    : toolError
      ? t('localAgentsPhaseFailed')
      : mode === 'list'
        ? `${String(data?.activeCount ?? 0)}/${String(data?.maxConcurrent ?? 0)} active · ${String(Array.isArray(data?.items) ? data.items.length : 0)} shown`
        : mode === 'batch'
          ? `${String(data?.count ?? 0)} runs`
          : [status, typeof data?.returnedChars === 'number' && typeof data?.totalChars === 'number'
              ? `${data.returnedChars}/${data.totalChars} chars${data.hasMore ? '…' : ''}` : undefined].filter(Boolean).join(' · ');
  const label = runId
    ? `local_agent_result · ${runId}${turn ? ` #${turn}` : ''}`
    : runsArg?.length
      ? `local_agent_result (${runsArg.length})`
      : 'local_agent_result';
  const progress = data?.progress && typeof data.progress === 'object'
    ? data.progress as { phaseDetail?: unknown; silentSeconds?: unknown }
    : undefined;
  const progressText = !toolError && typeof progress?.phaseDetail === 'string' && progress.phaseDetail
    ? `${progress.phaseDetail}${typeof progress.silentSeconds === 'number' ? ` (${progress.silentSeconds}s)` : ''}`
    : undefined;
  const rawBody = typeof data?.response === 'string'
    ? data.response
    : typeof data?.preview === 'string'
      ? data.preview
      : undefined;
  const responseBody = !toolError && rawBody ? rawBody : undefined;
  const savedTurnError = !toolError && typeof data?.error === 'string' && data.error
    ? data.error
    : undefined;
  const hasMore = data?.hasMore === true;
  const returnedChars = typeof data?.returnedChars === 'number' ? data.returnedChars : undefined;
  const totalChars = typeof data?.totalChars === 'number' ? data.totalChars : undefined;
  const nextOffset = typeof data?.nextOffset === 'number' ? data.nextOffset : undefined;
  const isPaged = !toolError && (hasMore || (returnedChars !== undefined && totalChars !== undefined && returnedChars < totalChars));
  const pagedReturned = returnedChars ?? responseBody?.length ?? savedTurnError?.length ?? 0;
  const pagedTotal = totalChars ?? pagedReturned;
  const errorDetail = toolError
    ? (typeof data?.error === 'string' ? data.error : block.error?.message ?? raw)
    : savedTurnError;
  const dotState = toolError || turnFailed ? 'error' : running ? 'ongoing' : 'done';
  return (
    <div className="dtr-tv">
      {!stylesMounted && <style>{TOOL_VIEW_STYLES}</style>}
      <div className="dtr-tv-card">
        <div className="dtr-tv-head">
          <span className="dtr-tv-dot" data-state={dotState} />
          <strong>{label}</strong>
          {summary && <span>{summary}</span>}
        </div>
        {errorDetail && <div className="dtr-tv-error">{errorDetail}</div>}
        {progressText && !responseBody && !errorDetail && <div className="dtr-tv-body">{progressText}</div>}
        {progressText && (responseBody || errorDetail) && <div className="dtr-tv-facts"><span>{progressText}</span></div>}
        {responseBody && (
          <div className="dtr-tv-body">
            <SimpleMarkdown text={responseBody} onOpenFile={props.openFile} />
          </div>
        )}
        {isPaged && (
          <div className="dtr-tv-paged">
            {nextOffset !== undefined
              ? t('localAgentsOutputPaged', {
                  returned: pagedReturned,
                  total: pagedTotal,
                  nextOffset,
                })
              : t('localAgentsOutputPagedShort', {
                  returned: pagedReturned,
                  total: pagedTotal,
                })}
          </div>
        )}
        {typeof runId === 'string' && canOpenLocalAgentRunInSidebar() && (
          <div className="wt-card-status wt-actions">
            <button type="button" className="wt-view" onClick={() => openLocalAgentRunInSidebar(runId)}>{t('wtInspect')}</button>
          </div>
        )}
      </div>
    </div>
  );
}

export function LocalAgentCancelToolView(props: ToolCallSlotProps) {
  const { block, t, phase } = props;
  const args = readBlockArgs(props);
  const raw = readResultText(props);
  const data = parseJsonObject(raw);
  const stylesMounted = ensureStyleTag('dtr-tool-view-styles', TOOL_VIEW_STYLES);
  const isError = block.isError === true;
  const running = phase !== 'result';
  const runId = typeof data?.runId === 'string'
    ? data.runId
    : typeof args.run_id === 'string' ? args.run_id : block.args?.text?.('run_id');
  const results = Array.isArray(data?.results) ? data.results as Record<string, unknown>[] : undefined;
  const summary = running
    ? t('localAgentsPhaseRunning')
    : isError
      ? t('localAgentsPhaseFailed')
      : results
        ? `${results.length} runs`
        : typeof data?.status === 'string' ? data.status : '';
  return (
    <div className="dtr-tv">
      {!stylesMounted && <style>{TOOL_VIEW_STYLES}</style>}
      <div className="dtr-tv-card">
        <div className="dtr-tv-head">
          <span className="dtr-tv-dot" data-state={isError ? 'error' : running ? 'ongoing' : 'warning'} />
          <strong>{runId ? `local_agent_cancel · ${runId}` : 'local_agent_cancel'}</strong>
          {summary && <span>{summary}</span>}
        </div>
        {isError && (block.error?.message || raw) && (
          <div className="dtr-tv-error">{block.error?.message ?? raw}</div>
        )}
      </div>
    </div>
  );
}
