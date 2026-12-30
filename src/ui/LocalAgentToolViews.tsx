import { AgentIcon, agentName } from './design/AgentIcon.tsx';
import { hasWorkbench, openWorkbench } from './octopus-navigation.ts';
import { preview } from './features/runs/task-evidence.ts';
import { receiptLabel, runDotState, taskState } from './octopus-labels.ts';
import * as React from 'react';
import {
  formatRunDuration, isMergeOid,
  hasCheckoutBackups, isLocalAgentRunLive, pendingPublication,
  summarizeRunTokens, truncateRunText,
  type LocalAgentRunSnapshot, type LocalAgentWorktreeInfo, type WorktreeAgentMerge,
} from '../core/local-agent-runs.ts';
import { isLocalAgentId } from '../core/local-agents.ts';
import {
  canOpenLocalAgentRunInSidebar,
  openLocalAgentRunInSidebar,
  useRunSummary,
} from './local-agent-runs-client.ts';
import { hasPendingWorktree, WorktreeActions, worktreeActionStyles } from './LocalAgentWorktreeDock.tsx';
import { WorktreeHistory } from './WorktreeMergeNotice.tsx';
import { historySummary } from './worktree-state.ts';
import { pendingFor, pendingMerges, subscribePending } from './pending-merge.ts';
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
  gap: 8px;
  flex: 1 1 auto;
  min-width: 0;
  padding: .3em .45em;
  border-radius: 8px;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dtr-tv-toggle:hover {
  background: var(--dsw-alias-interactive-bg-hover, #8881);
  color: var(--dsw-alias-label-primary, inherit);
}
.dtr-tv-toggle:focus-visible, .dtr-tv-open-btn:focus-visible {
  outline: 2px solid var(--dsw-alias-brand-primary, #58a6ff);
  outline-offset: 2px;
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
  max-width: 40%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--dsw-alias-label-secondary, inherit);
  font-weight: 550;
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
.dtr-tv-summary[data-state="warning"] {
  color: var(--dsw-alias-state-warn-label, #d29922);
}
.dtr-tv-summary:is([data-state="warning"], [data-state="error"]) {
  white-space: normal;
  overflow-wrap: anywhere;
}
.dtr-tv-rows { max-height: 360px; overflow: auto; }
.dtr-tv-rows .dtr-tv-body { max-height: none; }
.dtr-tv-rows > div + div { border-top: 0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.18)); }
.dtr-tv-rows .dtr-tv-facts { border: 0; }
.dtr-tv-meta {
  flex: 0 1 auto;
  max-width: 38%;
  overflow: hidden;
  text-overflow: ellipsis;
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
.dtr-tv-card > .dtr-tv-head { padding-inline: 12px; flex-wrap: wrap; overflow-wrap: anywhere; }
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
@media (prefers-reduced-motion: reduce) { .dtr-tv-dot[data-state="ongoing"] { animation: none; } }
@keyframes dtr-tv-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
`;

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
  if (props.phase !== 'result') return undefined;
  const texts = (Array.isArray(props.block.content) ? props.block.content : [])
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

type ToolData = Record<string, unknown>;
type Tone = ReturnType<typeof runDotState> | 'inactive';

function ToolHeader({ title, summary, state, meta, actor, expanded, toggle }: {
  actor?: string | undefined;
  title: string; summary: string; state: Tone; meta?: string | undefined;
} & ReturnType<ToolCallSlotProps['useDisclosure']>) {
  return <div className="dtr-tv-head">
    <button type="button" className="dtr-tv-toggle" aria-expanded={expanded} onClick={toggle}>
      {actor !== undefined ? <AgentIcon id={actor} size="tile"/>
        : <span className="dtr-tv-icon"><TerminalGlyph /></span>}
      <span className="dtr-tv-dot" data-state={state} />
      <span className="dtr-tv-title">{title}</span>
      <span className="dtr-tv-sep" aria-hidden />
      <span className="dtr-tv-summary" data-state={state}>{summary}</span>
      {meta && <span className="dtr-tv-meta">{meta}</span>}
      <ChevronSvg open={expanded} />
    </button>
  </div>;
}

function questionText(value: unknown) {
  const question = (value as { question?: unknown } | undefined)?.question;
  return typeof question === 'string' ? question : undefined;
}

function turnNotices(t: Translate, receipt: unknown, needsReply: boolean, merge: unknown) {
  const r = receipt as LocalAgentRunSnapshot['receipt'];
  const review = merge as WorktreeAgentMerge | undefined;
  const labels: string[] = [];
  if (needsReply) labels.push(t('localAgentsReplyNeeded'));
  if (r?.policyDenials || r?.source === 'host_policy') labels.push(t('localAgentsPolicyDenied'));
  if (review?.outcome === 'conflict') labels.push(t('wtConflict'));
  else if (review?.status === 'needs_attention') labels.push(t('dlBlocked'));
  if (!needsReply && r?.delivery === 'answer' && r.acceptance === 'incomplete') labels.push(t('dlBlocked'));
  if (!needsReply && r?.delivery !== 'answer') {
    const delivery = receiptLabel(r, t);
    if (delivery) labels.push(delivery);
  }
  return labels;
}

function DelegateHistory({ run, worktree, expanded, t }: {
  run: LocalAgentRunSnapshot | undefined; worktree: LocalAgentWorktreeInfo; expanded: boolean; t: Translate;
}) {
  // Recovery, pending confirmation and backups must stay accessible while collapsed.
  React.useSyncExternalStore(subscribePending, pendingMerges, pendingMerges);
  if (!expanded && !pendingPublication(worktree) && !pendingFor(run) && !hasCheckoutBackups(worktree)
    && worktree.agentMerge?.cleanup !== 'partial' && worktree.agentMerge?.status !== 'needs_attention') return null;
  return <WorktreeHistory worktree={worktree} t={t}/>;
}

export function LocalAgentDelegateToolView(props: ToolCallSlotProps) {
  const toolStylesMounted = ensureStyleTag('dtr-tool-view-styles', TOOL_VIEW_STYLES + worktreeActionStyles);
  const { t, sessionId, phase, block, useDisclosure, openFile } = props;
  const { expanded, toggle } = useDisclosure();


  const args = readBlockArgs(props);
  const rawResult = readResultText(props);
  const toolError = phase === 'result' && (block.isError === true || !!block.error);
  // Thrown tool errors may carry a text prefix before the JSON receipt.
  const data = parseJsonObject(toolError ? rawResult?.replace(/^Error: /, '') : rawResult);
  const isError = toolError || data?.ok === false || data?.status === 'failed';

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
  const match = useRunSummary(resultRunId, sessionId, runs => blockCallId
    ? runs.find(run => run.callId === blockCallId || run.turnCallId === blockCallId) : undefined);
  const ownedRun = sessionId && match?.sessionId === sessionId && !match.sessionArchived ? match : undefined;

  const status = typeof data?.status === 'string' ? data.status : undefined;
  const isBackground = status === 'background' || (!status && args.run_in_background !== false);
  const resumed = Boolean(args.resume_run_id) || data?.resumed === true;
  const turn = typeof data?.turn === 'number' && Number.isSafeInteger(data.turn) && data.turn > 0 ? data.turn
    : blockCallId && ownedRun?.turnCallId === blockCallId ? ownedRun.turns
    : !resumed && data?.turn === undefined ? 1 : undefined;
  const supersededTurn = !!turn && !!ownedRun?.turns && ownedRun.turns > turn;
  const liveRun = turn && ownedRun?.turns === turn && (!resumed || turn > 1 || status === 'steered' || status === 'queued')
    ? ownedRun : undefined;
  const effectiveRunId = liveRun?.runId;
  const effectiveLive = runningCall || Boolean(liveRun && isLocalAgentRunLive(liveRun.phase));

  const agentId = (typeof data?.agent === 'string' && isLocalAgentId(data.agent) ? data.agent : undefined)
    ?? liveRun?.agent
    ?? (typeof args.agent === 'string' && isLocalAgentId(args.agent) ? args.agent : undefined);
  const agentLabel = preview(agentName(agentId, typeof data?.agentLabel === 'string' ? data.agentLabel : liveRun?.agentLabel), 60)
    || t('taskUnnamed');
  const model = (typeof data?.model === 'string' ? data.model : undefined)
    ?? liveRun?.model
    ?? (typeof args.model === 'string' ? args.model : undefined);
  const effort = (typeof data?.effort === 'string' && data.effort ? data.effort : undefined)
    ?? (liveRun?.effort ?? undefined)
    ?? (typeof args.effort === 'string' ? args.effort : undefined);
  const category = (typeof data?.category === 'string' ? data.category : undefined)
    ?? liveRun?.category
    ?? (typeof args.category === 'string' ? args.category : undefined);
  const profileId = (typeof data?.profileId === 'string' ? data.profileId : undefined) ?? liveRun?.profileId;
  const profileRevision = (typeof data?.profileRevision === 'number' ? data.profileRevision : undefined) ?? liveRun?.profileRevision;
  const memoryMode = (typeof data?.memoryMode === 'string' ? data.memoryMode : undefined) ?? liveRun?.memoryMode;
  const memoryToolNames = (Array.isArray(data?.memoryToolNames) ? data.memoryToolNames.filter((item): item is string => typeof item === 'string') : undefined)
    ?? liveRun?.memoryToolNames;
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
  const settledPhase = status === 'failed' || status === 'killed' || status === 'completed' ? status : liveRun?.phase;
  // Async questions belong to the recorded return row. Synchronous results still stand alone.
  const question = questionText(data?.pendingQuestion);
  const history = !supersededTurn && historySummary(worktree, t);
  const notice = liveRun?.pendingQuestion && !question ? t('taskQuestion')
    : turnNotices(t, receipt, !!question || data?.needsCoordinatorReply === true, worktree?.agentMerge ?? data?.agentMerge).join(' · ');
  const failed = isError || settledPhase === 'failed';
  const snapshot = liveRun && taskState(liveRun, t);
  const baseState = settledPhase ? runDotState(settledPhase, receipt) : effectiveLive ? 'ongoing' : 'inactive';
  const dotState = failed ? 'error' : !runningCall && supersededTurn && isBackground ? 'inactive'
    : notice || settledPhase === 'killed' ? 'warning' : snapshot?.tone ?? baseState;
  const mode = hasWorktree || savedBoundary === 'worktree' || (boundarySource === data && !savedBoundary && data?.worktreeRequested === true)
    ? t('localAgentsWorktreeTag') : readOnly === undefined ? '' : t(readOnly ? 'localAgentsReadOnlyTag' : 'localAgentsWriteTag');
  const errorText = typeof data?.error === 'string' ? data.error : toolError ? rawResult : undefined;
  const task = preview(description || liveRun?.description || category, 120) || t('noticeWorker');
  const stateLabel = failed ? t('localAgentsPhaseFailed')
    : settledPhase === 'killed' ? t('octopusStopped')
    : status === 'queued' ? t('localAgentsQueueTitle', { count: Number(data?.queuedPromptsCount ?? 1) })
    : status === 'steered' ? t('octopusLiveSteer')
    : supersededTurn && turn && isBackground ? t('noticePast', { turn })
    : notice ? '' : snapshot?.label ?? (effectiveLive ? t('octopusRunning')
    : !settledPhase && isBackground ? t('noticeSent') : '');
  const summary = [task, stateLabel, notice].filter(Boolean).join(' · ');
  const trailingMeta = [!supersededTurn && turn && t('taskTurn', { turn }), mode, history && history.badge, isPaged && '…']
    .filter(Boolean).join(' · ');

  return (
    <div className="dtr-tv">
      {!toolStylesMounted && <style>{TOOL_VIEW_STYLES}{worktreeActionStyles}</style>}
      <ToolHeader actor={agentId} title={t(resumed ? 'noticeResume' : 'noticeDispatch') + ' ' + agentLabel} summary={summary} state={dotState} meta={trailingMeta} expanded={expanded} toggle={toggle} />
      {question && <div className="dtr-tv-facts"><span>{question}</span></div>}
      {!expanded && errorText && <div className="dtr-tv-error">{truncateRunText(errorText, 180)}</div>}

      {expanded && !runningCall && !isError && status !== 'queued' && status !== 'steered' && liveRun && hasPendingWorktree(liveRun) && <div className="dtr-tv-card wt-card-status">
        {!liveRun.pendingQuestion && <span className="wt-pill">{t('wtPending')}</span>}
        <WorktreeActions key={liveRun.runId + ':' + turn} run={liveRun} t={t} discard/>
      </div>}
      {liveRun && worktree && !hasPendingWorktree(liveRun) &&
        <DelegateHistory run={liveRun} worktree={worktree} expanded={expanded} t={t}/>}

      {expanded && (
        <div className="dtr-tv-card">
          <div className="dtr-tv-facts">
            {description && <span>{description}</span>}
            <span><span className="dtr-tv-fact-k">{t('localAgentsFactAgent')}</span>{agentLabel}</span>
            {model && (
              <span>
                <span className="dtr-tv-fact-k">{t('localAgentsFactModel')}</span>
                {model}{effort ? ` (${effort})` : ''}
              </span>
            )}
            {[liveRun?.accountId ?? data?.accountId, liveRun?.evidence?.approvalPolicy ?? (data?.evidence as { approvalPolicy?: unknown })?.approvalPolicy].map((item, i) => typeof item === 'string' && <span key={i}>{item}</span>)}
            {category && <span><span className="dtr-tv-fact-k">{t('localAgentsFactCategory')}</span>{category}</span>}
            {profileId && <span><span className="dtr-tv-fact-k">{t('localAgentsFactRole')}</span>{profileId}{profileRevision !== undefined ? ` · r${profileRevision}` : ''}</span>}
            {profileId && <span><span className="dtr-tv-fact-k">{t('localAgentsFactMemory')}</span>{memoryMode === 'disabled' ? 'disabled' : memoryToolNames?.length ? `read-only · ${memoryToolNames.join(', ')}` : 'read-only policy'}</span>}
            {(mode || isBackground) && <span>
              <span className="dtr-tv-fact-k">{t('localAgentsFactMode')}</span>
              {[mode, isBackground && t('localAgentsBackgroundTag')].filter(Boolean).join(' · ')}
            </span>}
            {reviewVerdict && (
              <span>
                <span className="dtr-tv-fact-k">{t('localAgentsFactReview')}</span>
                {reviewVerdict}{reviewReviewer ? ` (${reviewReviewer})` : ''}
              </span>
            )}
            {durationMs !== undefined && <span>{formatRunDuration(durationMs)}</span>}
            {!question && !liveRun?.pendingQuestion && !!receipt && <span>{receiptLabel(receipt, t)}</span>}
            {tokensText && <span><span className="dtr-tv-fact-k">Token</span>{tokensText}</span>}
            {(effectiveRunId || resultRunId) && <span><span className="dtr-tv-fact-k">{t('localAgentsFactRun')}</span><code>{effectiveRunId || resultRunId}</code></span>}
            {turn !== undefined && <span><span className="dtr-tv-fact-k">{t('localAgentsFactTurn')}</span>#{turn}</span>}
            {hasWorkbench() && effectiveRunId && <button type="button" className="dtr-tv-open-btn"
              onClick={() => openWorkbench('tasks', effectiveRunId, sessionId)}>{t('octopusJump')}</button>}
            {effectiveRunId && canOpenLocalAgentRunInSidebar() && <button type="button" className="dtr-tv-open-btn"
              onClick={() => openLocalAgentRunInSidebar(effectiveRunId)}>
              {effectiveLive ? t('localAgentsWatchLive') : t('localAgentsViewSession')}
            </button>}
            {isPaged && <span>{t('localAgentsOutputPagedShort', { returned: pagedReturned, total: pagedTotal })}</span>}
          </div>

          {isError ? (
            <div className="dtr-tv-error">{rawResult ?? t('localAgentsPhaseFailed')}</div>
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
              {supersededTurn && turn ? t('localAgentsTurnFinishedHint', { turn })
                : snapshot?.label ?? (runningCall ? t('localAgentsPhaseRunning') : t('noticeSent'))}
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
  const running = phase !== 'result';
  const isError = !running && (block.isError || !!block.error || data?.ok === false || !Array.isArray(data?.agents));

  const writePolicy = data?.writePolicy === 'worktree'
    ? 'worktree'
    : (data?.writePolicy === 'workspace-write' || data?.allowWrite === true ? 'workspace-write' : 'read-only');
  const agents = Array.isArray(data?.agents) ? data.agents as Record<string, unknown>[] : [];
  const enabled = agents.filter(a => a.enabled !== false);
  const ready = enabled.filter(a => a.available === true).length;
  const active = (data?.sessionRuns as { activeCount?: unknown } | undefined)?.activeCount;
  const summary = isError ? t('localAgentsPhaseFailed') : running ? t('localAgentsChecking')
    : [enabled.length ? t('localAgentsTabUsableCount', { usable: ready, total: enabled.length }) : t('localAgentsDisabled'),
        ready < enabled.length && t('localAgentsUnavailable'),
        typeof active === 'number' && t('localAgentsRunLiveCount', { count: active })].filter(Boolean).join(' · ');
  const mode = t(writePolicy === 'workspace-write' ? 'localAgentsWriteTag'
    : writePolicy === 'worktree' ? 'localAgentsWorktreeTag' : 'localAgentsReadOnlyTag');

  const statusStylesMounted = ensureStyleTag('dtr-tool-view-styles', TOOL_VIEW_STYLES + worktreeActionStyles);
  return (
    <div className="dtr-tv">
      {!statusStylesMounted && <style>{TOOL_VIEW_STYLES}</style>}
      <ToolHeader title={t('localAgentsStatusTitle')} summary={summary} expanded={expanded} toggle={toggle}
        state={isError ? 'error' : running ? 'ongoing' : !ready || ready < enabled.length ? 'warning' : 'done'}
        meta={isError || running ? undefined : mode} />

      {expanded && (
        <div className="dtr-tv-card">
          {isError ? (
            <div className="dtr-tv-error">{t('localAgentsDetailProbeError')}</div>
          ) : data ? (
            <>
              <div className="dtr-tv-facts">
                <span>
                  <span className="dtr-tv-fact-k">{t('localAgentsFactMode')}</span>
                  {mode}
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
                  const label = agentName(id, typeof agent.label === 'string' ? agent.label : undefined);
                  const version = typeof agent.version === 'string' ? `v${agent.version}` : '';
                  const enabled = agent.enabled !== false;
                  const available = agent.available === true;
                  const models = Array.isArray(agent.models) ? agent.models as Record<string, unknown>[] : [];
                  const modelCount = typeof agent.modelCount === 'number' ? agent.modelCount : models.length;
                  // Unknown CLI diagnostics may contain credentials. Render only known messages.
                  const errText = agent.error === 'Codex account status timed out before identity could be confirmed'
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
                          <AgentIcon id={id}/><strong>{label}</strong>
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
                          {models.map(m => String(m.label ?? m.id)).join(' · ')}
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
  pending: 'rootPendingAction', inspect: 'mmReview', diff: 'wtViewDiff', file_diff: 'wtViewDiff', status: 'wtWorktrees', preflight: 'mmCheck',
  integrate: 'mmHistory', covered: 'mmHistory', retain: 'mmHistory', repair: 'mmPrevious',
  merge: 'wtMerge', mark_merged: 'wtMarkMerged', discard: 'wtDiscard', reconcile: 'wtReconcile',
} as const;

export function LocalAgentWorktreeToolView(props: ToolCallSlotProps) {
  const { block, t, phase } = props;
  const args = readBlockArgs(props);
  const raw = readResultText(props);
  const data = parseJsonObject(raw);
  const disclosure = props.useDisclosure();
  const action = data?.action ?? args.action ?? block.args?.text?.('action');
  const members = Array.isArray(args.members) ? args.members as Record<string, unknown>[] : [];
  const runId = data?.runId ?? args.run_id ?? members[0]?.run_id ?? block.args?.text?.('run_id');
  const title = typeof action === 'string' && Object.hasOwn(worktreeActionLabels, action)
    ? worktreeActionLabels[action as keyof typeof worktreeActionLabels] : 'wtWorktrees';
  const wt = data?.worktree as { branch?: string; baseBranch?: string; mergeCommit?: string } | undefined;
  const rec = data?.reconcile as { state?: string; detail?: string } | undefined;
  const conflict = data?.conflict || data?.error === 'conflict' || data?.error === 'checkout_conflict';
  const error = conflict || data?.ok === false || block.isError || (phase === 'result' && data?.ok !== true);
  const confirming = action === 'discard' && data?.confirmationRequired === true;
  const totalFiles = typeof data?.totalFiles === 'number' ? data.totalFiles : undefined;
  const inlineCount = Array.isArray(data?.inlineDiffs) ? data.inlineDiffs.length : 0;
  const summary = phase !== 'result' ? t('localAgentsPhaseRunning') : error
    ? t(conflict ? 'wtConflict' : 'localAgentsPhaseFailed')
    : confirming ? t('wtSmartConfirm')
    : action === 'preflight' ? t(data?.ready ? 'dlReady' : 'dlBlocked')
    : action === 'pending' ? t('rootPendingCount', { count: Array.isArray(data?.items) ? data.items.length : 0 })
    : ['inspect', 'diff', 'file_diff', 'status'].includes(String(action)) ? t('mmReview') : action === 'repair' ? t('mmPrevious')
    : action === 'integrate' || action === 'merge' ? t(isMergeOid(data?.commit ?? wt?.mergeCommit) ? 'wtMergedAgent' : 'wtUnverified')
    : action === 'covered' ? t('mmCovered')
    : action === 'retain' ? t('mmRetained') : data?.alreadyMerged ? t('wtAlreadyMerged') : action === 'mark_merged' ? t(data?.verified ? 'wtVerified' : 'wtUnverified')
    : action === 'discard' ? t('localAgentsWorktreeDiscarded') : t('wtReconciled');
  const detail = error ? (typeof data?.error === 'string' ? data.error : block.error?.message ?? raw)
    : typeof data?.reason === 'string' ? data.reason : typeof data?.commit === 'string' ? data.commit : rec?.detail ?? (data?.result as { message?: string } | undefined)?.message;
  const wtStylesMounted = ensureStyleTag('dtr-tool-view-styles', TOOL_VIEW_STYLES + worktreeActionStyles);
  if (!error && (action === 'status' || action === 'pending') && Array.isArray(data?.items)) {
    return <div className="dtr-tv">
      {!wtStylesMounted && <style>{TOOL_VIEW_STYLES}{worktreeActionStyles}</style>}
      <ResultList data={data} title={t(title)} props={props} />
    </div>;
  }
  return <div className="dtr-tv">
    {!wtStylesMounted && <style>{TOOL_VIEW_STYLES}{worktreeActionStyles}</style>}
    <ToolHeader title={t(title)} summary={summary} meta={wt?.branch}
      state={phase !== 'result' ? 'ongoing' : error ? 'error' : confirming ? 'warning' : 'done'} {...disclosure}/>
    {(disclosure.expanded || error || confirming) && <div className="dtr-tv-card">
      <div className="dtr-tv-facts">
        {typeof runId === 'string' && <span><span className="dtr-tv-fact-k">{t('localAgentsFactRun')}</span><code>{runId}</code></span>}
        {members.slice(1).map((m, i) => typeof m.run_id === 'string' && <span key={i}><code>{m.run_id}</code></span>)}
        {typeof data?.targetRef === 'string' && <span>{data.targetRef}</span>}
        {Array.isArray(data?.conflictPaths) && data.conflictPaths.map((path, i) => typeof path === 'string' && <span key={i}>{path}</span>)}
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
    </div>}
  </div>;
}

function describeResult(row: ToolData, t: Translate) {
  const status = row.status ?? row.phase;
  const question = questionText(row.pendingQuestion);
  const needsReply = !!question || row.needsCoordinatorReply === true;
  const notices = turnNotices(t, row.receipt, needsReply, row.agentMerge ?? row);
  const receipt = row.receipt as LocalAgentRunSnapshot['receipt'];
  const failed = row.ok === false || !!row.error || status === 'failed' || status === 'killed' || row.checksStatus === 'failed'
    || (!needsReply && (receipt?.delivery === 'invalid_report' || receipt?.delivery === 'missing'));
  const live = status === 'running' || status === 'selecting' || status === 'reviewing' || status === 'processing';
  const pending = !live && (row.worktreeStatus === 'active' || status === 'active');
  if (pending) notices.push(t('wtPending'));
  if (row.deferred) notices.push(t('localAgentsReadDeferred'));
  if (row.persistenceWarning) notices.push(t('dlBlocked'));
  if (row.reason === 'publication_unconfirmed') notices.push(t('wtUnverified'));
  const known = ['completed', 'merged', 'discarded', 'reverted'].includes(String(status));
  const state: Tone = failed ? 'error' : notices.length ? 'warning' : live ? 'ongoing' : known ? 'done' : 'inactive';
  const label = status === 'killed' ? t('octopusStopped')
    : failed ? t('localAgentsPhaseFailed')
    : live ? t('octopusRunning')
    : status === 'merged' ? t('localAgentsWorktreeMerged')
    : status === 'discarded' ? t('localAgentsWorktreeDiscarded')
    : status === 'reverted' ? t('mmReverted')
    : status === 'completed' ? t('localAgentsPhaseCompleted') : t('octopusUnknown');
  return {
    row, state, question, notices, stopped: status === 'killed',
    label: notices.length ? [failed && label, ...notices].filter(Boolean).join(' · ') : label,
    runId: typeof row.runId === 'string' ? row.runId : undefined,
    turn: typeof row.turn === 'number' ? row.turn : undefined,
  } as const;
}

type ResultRow = ReturnType<typeof describeResult>;

function ResultDetail({ result, t, openFile, sessionId }: {
  result: ResultRow; sessionId: string | undefined; t: Translate; openFile: ToolCallSlotProps['openFile'];
}) {
  const { row, state, label, runId, turn, question } = result;
  const current = useRunSummary(runId, sessionId);
  const canInspect = sessionId && turn && current?.sessionId === sessionId && !current.sessionArchived && current.turns === turn;
  const progress = row.progress as { phaseDetail?: unknown; silentSeconds?: unknown } | undefined;
  const body = typeof row.response === 'string' ? row.response : typeof row.preview === 'string' ? row.preview : '';
  const error = typeof row.error === 'string' ? row.error : '';
  const returned = typeof row.returnedChars === 'number' ? row.returnedChars : body.length || error.length;
  const total = typeof row.totalChars === 'number' ? row.totalChars : returned;
  const paged = row.hasMore === true || returned < total;
  const evidence = row.evidence as { approvalPolicy?: unknown; writeBoundary?: unknown } | undefined;
  return <div>
    <div className="dtr-tv-facts">
      <span className="dtr-tv-dot" data-state={state} />
      <span>{label}</span>
      {runId && <span><code>{runId}</code>{turn && ` #${turn}`}</span>}
      {typeof row.description === 'string' && <span>{row.description}</span>}
      {typeof row.reason === 'string' && <span>{row.reason}</span>}
      {typeof evidence?.writeBoundary === 'string' && <span>{evidence.writeBoundary}</span>}
      {typeof evidence?.approvalPolicy === 'string' && <span>{evidence.approvalPolicy}</span>}
      {typeof row.status === 'string' && typeof row.returnedChars === 'number' && <span>{t('language') === 'zh'
        ? `${returned}/${total}${row.hasMore ? '…' : ''}`
        : `${row.status} · ${returned}/${total} chars${row.hasMore ? '…' : ''}`}</span>}
      {typeof progress?.phaseDetail === 'string' && <span>{progress.phaseDetail}
        {typeof progress.silentSeconds === 'number' && ` (${progress.silentSeconds}s)`}</span>}
      {canInspect && runId && canOpenLocalAgentRunInSidebar() && <button type="button" className="dtr-tv-open-btn"
        onClick={() => openLocalAgentRunInSidebar(runId)}>{t('wtInspect')}</button>}
    </div>
    {question && <div className="dtr-tv-facts"><span>{question}</span></div>}
    {error && <div className="dtr-tv-error">{error}</div>}
    {typeof row.persistenceWarning === 'string' && <div className="dtr-tv-error">{row.persistenceWarning}</div>}
    {body && <div className="dtr-tv-body"><SimpleMarkdown text={body} onOpenFile={openFile} /></div>}
    {paged && <div className="dtr-tv-paged">
      {typeof row.nextOffset === 'number'
        ? t('localAgentsOutputPaged', { returned, total, nextOffset: row.nextOffset })
        : t('localAgentsOutputPagedShort', { returned, total })}
    </div>}
  </div>;
}

// DSH provides one disclosure per tool call. Only group rows in this result envelope.
function ResultList({ data, title, props }: { data: ToolData; title: string; props: ToolCallSlotProps }) {
  const { t, useDisclosure } = props;
  const disclosure = useDisclosure();
  const items = data.mode === 'batch' ? data.results : data.items;
  const rows = Array.isArray(items) ? items.map(row => describeResult(data.action === 'pending'
    ? { ...row, worktreeStatus: 'active' } : row ?? {}, t)) : [];
  const stopped = rows.filter(r => r.stopped).length;
  const failures = rows.filter(r => r.state === 'error' && !r.stopped).length;
  const notices = new Map<string, number>();
  for (const r of rows) {
    const primary = r.state === 'warning' && r.notices[0];
    if (primary) notices.set(primary, (notices.get(primary) ?? 0) + 1);
  }
  const active = rows.filter(r => r.state === 'ongoing').length;
  const completed = rows.filter(r => r.state === 'done').length;
  const summary = [
    t('localAgentsRunTotalCount', { count: rows.length }),
    failures > 0 && t('localAgentsProgressFailed', { count: failures }),
    stopped > 0 && t('localAgentsProgressStopped', { count: stopped }),
    ...Array.from(notices, ([label, count]) => count > 1 ? `${label} ×${count}` : label),
    (active > 0 || data.mode === 'list') && t('localAgentsRunLiveCount', { count: active }),
    completed > 0 && t('localAgentsProgressCompleted', { count: completed }),
    data.hasMore === true && '…',
  ].filter(Boolean).join(' · ');
  return <>
    <ToolHeader title={title} summary={summary} {...disclosure}
      state={failures ? 'error' : notices.size || stopped ? 'warning' : active ? 'ongoing' : completed ? 'done' : 'inactive'} />
    {disclosure.expanded && <div className="dtr-tv-card">
      <div className="dtr-tv-rows">
        {rows.map((result, i) => <ResultDetail key={i} result={result} t={t} sessionId={props.sessionId} openFile={props.openFile} />)}
        {!rows.length && <div className="dtr-tv-facts">{t('localAgentsRunTotalCount', { count: 0 })}</div>}
      </div>
      {(typeof data.maxConcurrent === 'number' || typeof data.nextOffset === 'number') && <div className="dtr-tv-facts">
        {typeof data.maxConcurrent === 'number' && <span>{t('octopusRunning')} {active}/{data.maxConcurrent}</span>}
        {typeof data.nextOffset === 'number' && <span>nextOffset {data.nextOffset}</span>}
      </div>}
    </div>}
  </>;
}

export function LocalAgentResultToolView(props: ToolCallSlotProps) {
  const { block, t, phase } = props;
  const raw = readResultText(props);
  const data = parseJsonObject(raw);
  const stylesMounted = ensureStyleTag('dtr-tool-view-styles', TOOL_VIEW_STYLES + worktreeActionStyles);
  const toolError = block.isError || !!block.error || data?.ok === false || (phase === 'result' && !data);
  const list = !toolError && (data?.mode === 'batch' || data?.mode === 'list');
  return <div className="dtr-tv">
    {!stylesMounted && <style>{TOOL_VIEW_STYLES}</style>}
    {list ? <ResultList data={data} title={t('localAgentsResultTitle')} props={props} />
      : <SingleResult props={props} data={toolError
        ? { ...data, ok: false, error: data?.error ?? block.error?.message ?? raw } : data ?? {}} />}
  </div>;
}

function SingleResult({ props, data }: { props: ToolCallSlotProps; data: ToolData }) {
  const { block, phase, t, useDisclosure } = props;
  const disclosure = useDisclosure();
  const args = readBlockArgs(props);
  const result = describeResult({
    runId: args.run_id ?? block.args?.text?.('run_id'), turn: args.turn, ...data,
  }, t);
  const { state, label, runId, turn, question } = result;
  const running = phase !== 'result';
  const snapshot = useRunSummary(runId, props.sessionId);
  const current = props.sessionId && snapshot?.sessionId === props.sessionId && !snapshot.sessionArchived && turn && snapshot.turns === turn
    ? snapshot : undefined;
  const task = preview(data.description || current?.description, 100);
  const report = data.taskReport as { summary?: string; runId?: string; turn?: number } | undefined;
  const conclusion = !running && !question && !data.error && data.hasMore !== true &&
    preview(report && report.runId === runId && report.turn === turn ? report.summary : data.response ?? data.preview, 110);
  const summary = [
    running ? t('localAgentsPhaseRunning') : label,
    task || (!conclusion && runId && (runId + (turn ? ' #' + turn : ''))),
    (task || conclusion) && turn && t('taskTurn', { turn }), conclusion,
    Array.isArray(args.runs) && t('localAgentsRunTotalCount', { count: args.runs.length }),
    data.hasMore === true && '…',
  ].filter(Boolean).join(' · ');
  return <>
    <ToolHeader title={t('localAgentsResultTitle')} summary={summary} state={running ? 'ongoing' : state} {...disclosure} />
    {!disclosure.expanded && question && <div className="dtr-tv-facts"><span>{question}</span></div>}
    {!disclosure.expanded && typeof data.error === 'string' && <div className="dtr-tv-error">{truncateRunText(data.error, 180)}</div>}
    {disclosure.expanded && <div className="dtr-tv-card">
      <ResultDetail result={result} t={t} sessionId={props.sessionId} openFile={props.openFile} />
    </div>}
  </>;
}

export function LocalAgentCancelToolView(props: ToolCallSlotProps) {
  const { block, t, phase } = props;
  const args = readBlockArgs(props);
  const raw = readResultText(props);
  const data = parseJsonObject(raw);
  const stylesMounted = ensureStyleTag('dtr-tool-view-styles', TOOL_VIEW_STYLES + worktreeActionStyles);
  const isError = block.isError || !!block.error || data?.ok === false || (phase === 'result' && !data);
  const running = phase !== 'result';
  const runId = typeof data?.runId === 'string'
    ? data.runId
    : typeof args.run_id === 'string' ? args.run_id : block.args?.text?.('run_id');
  const results = Array.isArray(data?.results) ? data.results as Record<string, unknown>[] : undefined;
  const rows = results ?? (data ? [data] : []);
  const disclosure = props.useDisclosure();
  const failed = rows.filter(row => row.status !== 'requested' && row.status !== 'already-finished');
  const summary = running ? t('localAgentsPhaseRunning') : isError ? t('localAgentsPhaseFailed')
    : results ? [t('localAgentsRunTotalCount', { count: results.length }),
      failed.length && t('localAgentsProgressFailed', { count: failed.length })].filter(Boolean).join(' · ')
    : data?.status === 'requested' ? t('localAgentsStopping') : String(data?.status ?? '');
  return (
    <div className="dtr-tv">
      {!stylesMounted && <style>{TOOL_VIEW_STYLES}</style>}
      <ToolHeader title={t('localAgentsStop')} summary={summary}
        state={isError || failed.length ? 'error' : running ? 'ongoing' : 'warning'} {...disclosure}/>
      {(disclosure.expanded || isError || failed.length > 0 || rows.some(row => row.queuePaused)) && <div className="dtr-tv-card">
        {runId && <div className="dtr-tv-facts"><code>{runId}</code></div>}
        {results && <div className="dtr-tv-facts">{results.map((row, i) =>
          <span key={i}><code>{String(row.runId)}</code> · {String(row.status ?? row.error)}</span>)}</div>}
        {rows.some(row => row.queuePaused) && <div className="dtr-tv-facts">{t('localAgentsQueuePaused')}</div>}
        {isError && (block.error?.message || raw) && (
          <div className="dtr-tv-error">{block.error?.message ?? raw}</div>
        )}
      </div>}
    </div>
  );
}
