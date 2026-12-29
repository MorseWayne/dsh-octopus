import { AgentIcon, agentName as agentDisplayName } from './design/AgentIcon.tsx';
import { useVisibleTime } from './features/runs/visible-time.ts';
import { WorktreeHistory } from './WorktreeMergeNotice.tsx';
import { ManualMergeButton } from './ManualMerge.tsx';
import { pendingPublication } from '../core/local-agent-runs.ts';
import { SessionMetrics, useDismissibleDetails } from './features/runs/SessionMetrics.tsx';
import { executionLabel, taskState, routeMethods } from './octopus-labels.ts';
import { hasWorkbench, openWorkbench } from './octopus-navigation.ts';
import type { DelegatedApprovalPolicy } from '../core/agent-adapter.ts';
import * as React from 'react';
import {
  formatRunDuration,
  type LocalAgentImageAttachment,
  isLocalAgentRunLive,
  type LocalAgentRunSnapshot,
  type LocalAgentTranscriptItem,
} from '../core/local-agent-runs.ts';
import {
  type LocalAgentId,
  type LocalAgentStatus,
} from '../core/local-agents.ts';
import {
  groupTranscriptEntries,
} from '../core/transcript-folding.ts';
import {
  openLocalAgentRunInSidebar,
  parseLocalAgentRunAddress,
  useLocalAgentRunDetail,
  useRunSummary,
} from './local-agent-runs-client.ts';
import { availableModelEfforts } from '../core/local-agents.ts';
import { displayAccount } from './account-options.ts';
import { suggestedHandoffTarget } from './route-models.ts';
import { createStatusView } from './local-agent-status.ts';
import { useRunDraft } from './run-drafts.ts';
import { sharedLocalAgentUnread } from './local-agent-unread.ts';
import { OctopusSelect } from './OctopusSelect.tsx';
import { ImageStrip, useImageAttachments } from './image-attachments.tsx';
import type { Translate } from './settings-copy.ts';
import { statusInitial, WorktreeDiffReviewer } from './WorktreeDiffReviewer.tsx';

import { ensureSessionViewStyles, SESSION_VIEW_STYLES } from "./features/runs/session-view-styles.ts";
import { AssistantMessage, ChevronSvg, PromptBubble, SendArrow, StepGroupRow, ThinkingRow, ToolItemRow } from "./features/runs/TranscriptRows.tsx";
import { findHydratableMessageTurns, useTurnFullOutputs, type TurnFullOutputEntry } from "./features/runs/full-output.ts";
import { useWorktreeReview, WorktreeInspectorOverview, WorktreeMergeBlockedPill, WorktreePanel } from "./features/runs/WorktreePanel.tsx";

export interface LocalAgentSidebarTabProps {
  t: Translate;
  useTabInfo: () => { tab: { contentId: string } };
}

export function LocalAgentSessionTabTitle({ t, useTabInfo }: LocalAgentSidebarTabProps) {
  const { tab } = useTabInfo();
  const runId = parseLocalAgentRunAddress(tab.contentId);
  const run = useRunSummary(runId);
  const label = run?.sessionTitle || run?.description
    || agentDisplayName(run?.agent, run?.agentLabel) || t('localAgentsPanelSectionTitle');
  return (
    <span className="dtr-sv-tabtitle">
      <span className="dtr-sv-dot" data-state={run ? taskState(run, t).tone : 'inactive'} />
      {run && <AgentIcon id={run.agent} label={agentDisplayName(run.agent, run.agentLabel)}/>}
      <span className="dtr-sv-tabtitle-text">{label}</span>
    </span>
  );
}


export function LocalAgentSessionView({ t, useTabInfo }: LocalAgentSidebarTabProps) {
  const { tab } = useTabInfo();
  const runId = parseLocalAgentRunAddress(tab.contentId);
  if (!runId) {
    return (
      <div className="dtr-sv">
        <style>{SESSION_VIEW_STYLES}</style>
        <div className="dtr-sv-empty">{t('localAgentsSessionNotFound')}</div>
      </div>
    );
  }
  // Key by runId so tab reuse never leaks scroll pin, stopping, composer, or diff state across runs.
  const view = new URL(tab.contentId).searchParams.get('view');
  return <LocalAgentSessionInner key={tab.contentId} runId={runId} initialDiffOpen={view === 'diff'} initialHandoff={view === 'handoff'} t={t} />;
}

export interface LocalAgentSessionInnerProps {
  runId: string;
  initialDiffOpen?: boolean;
  initialHandoff?: boolean;
  t: Translate;
  workbench?: boolean;
  statusStore?: ReturnType<typeof createStatusView>;
  onRequestDelete?: (run: LocalAgentRunSnapshot) => void;
  parentSessionTitle?: string | undefined;
  fullDiffOpen?: boolean;
  fullDiffFocusFile?: string | null;
  onOpenFullDiff?: (file?: string | null) => void;
  onCloseFullDiff?: () => void;
  onFullDiffFocusHandled?: () => void;
}


const SessionStatus = React.memo(function SessionStatus({ item }: {
  item: Extract<LocalAgentTranscriptItem, { kind: 'status' }>; t: Translate;
}) {
  return <div className="dtr-sv-status" data-tone={item.tone ?? 'neutral'}>
    <span>▸ {item.title}</span>
    {item.detail && <span className="dtr-sv-status-detail">{item.detail}</span>}
  </div>;
});

const SessionTranscriptList = React.memo(function SessionTranscriptList({
  groupedEntries,
  runId,
  live,
  hasMessageInTranscript,
  fallbackResponse,
  messageTurnById,
  fallbackTurn,
  fullOutputs,
  expandedHugeKeys,
  onExpandHuge,
  onRetryFullOutput, onRequestOutput,
  t,
}: {
  groupedEntries: ReturnType<typeof groupTranscriptEntries>;
  runId: string;
  live: boolean;
  hasMessageInTranscript: boolean;
  fallbackResponse?: string | undefined;
  messageTurnById: ReadonlyMap<string, number>;
  fallbackTurn?: number | undefined;
  fullOutputs: ReadonlyMap<number, TurnFullOutputEntry>;
  expandedHugeKeys: Readonly<Record<string, boolean>>;
  onExpandHuge: (key: string) => void;
  onRetryFullOutput: (turn: number) => void;
  onRequestOutput: (turn: number) => void;
  t: Translate;
}) {
  return (
    <>
      {groupedEntries.map(entry => {
        if (entry.kind === 'step-group') {
          return <StepGroupRow key={entry.id} group={entry} t={t} />;
        }
        const item = entry.item;
        if (item.kind === 'user') {
          return <PromptBubble key={item.id} prompt={item.text} images={item.images} runId={runId} t={t} />;
        }
        if (item.kind === 'status') return <SessionStatus key={item.id} item={item} t={t} />;
        if (item.kind === 'thinking') {
          return <ThinkingRow key={item.id} item={item} t={t} />;
        }
        if (item.kind === 'tool') {
          return <ToolItemRow key={item.id} item={item} t={t} />;
        }
        const hydratedTurn = messageTurnById.get(item.id);
        const fullOutput = hydratedTurn !== undefined ? fullOutputs.get(hydratedTurn) : undefined;
        const expandKey = `msg:${item.id}`;
        return (
          <AssistantMessage
            key={item.id}
            text={item.text}
            streaming={Boolean(item.streaming && live)}
            fullOutput={fullOutput}
            hugeExpanded={Boolean(expandedHugeKeys[expandKey])}
            expandKey={expandKey} outputTurn={hydratedTurn}
            onExpandHuge={onExpandHuge} onRetryFullOutput={onRetryFullOutput} onRequestOutput={onRequestOutput}
            t={t}
          />
        );
      })}

      {!hasMessageInTranscript && fallbackResponse && (
        <AssistantMessage
          text={fallbackResponse}
          streaming={false}
          fullOutput={fallbackTurn !== undefined ? fullOutputs.get(fallbackTurn) : undefined}
          hugeExpanded={Boolean(expandedHugeKeys['fallback'])}
          expandKey={'fallback'} outputTurn={fallbackTurn}
          onExpandHuge={onExpandHuge} onRetryFullOutput={onRetryFullOutput} onRequestOutput={onRequestOutput}
          t={t}
        />
      )}
    </>
  );
});

const LiveDuration = React.memo(function LiveDuration({
  startedAt,
  finishedAt,
  durationMs,
  live,
}: {
  startedAt: number;
  finishedAt?: number | undefined;
  durationMs?: number | undefined;
  live: boolean;
}) {
  const now = useVisibleTime(live);
  const elapsedMs = durationMs ?? Math.max(0, (finishedAt ?? now) - startedAt);
  return <>{formatRunDuration(elapsedMs)}</>;
});

const emptyStatuses: LocalAgentStatus[] = [];

export function LocalAgentSessionInner({
  runId,
  initialDiffOpen = false,
  initialHandoff = false,
  t,
  workbench = false,
  statusStore,
  onRequestDelete,
  parentSessionTitle,
  fullDiffOpen = false,
  fullDiffFocusFile = null,
  onOpenFullDiff,
  onCloseFullDiff,
  onFullDiffFocusHandled,
}: LocalAgentSessionInnerProps) {
  const stylesMounted = ensureSessionViewStyles();
  const { run, loading, notFound, error, refresh, cancel, resume, queueAction, handoff } = useLocalAgentRunDetail(runId);
  const routeDetails = useDismissibleDetails(!!run);
  const [stopping, setStopping] = React.useState(false);
  const [queueBusy, setQueueBusy] = React.useState(false);
  const [feedback, setFeedback] = React.useState('');
  const { draft, setDraft, sendDraft, pending, stale, error: draftError } = useRunDraft(runId, run?.turns ?? 1);
  const [steeringQueued, setSteeringQueued] = React.useState(false);
  const sending = pending === 'send';
  const steering = pending === 'steer' || steeringQueued;
  const draftInputRef = React.useRef<HTMLTextAreaElement | null>(null);
  React.useLayoutEffect(() => {
    const node = draftInputRef.current;
    if (!node) return;
    node.style.height = 'auto';
    if (draft) node.style.height = `${node.scrollHeight}px`;
  }, [draft]);
  const { images, imageError, readingImages, addImages, onPaste, onDrop, clear: clearImages, remove: removeImage } = useImageAttachments(sending || steering);
  const [showScrollBottom, setShowScrollBottom] = React.useState(false);
  const fileInputRef = React.useRef<HTMLInputElement>(null);
  const [resumeError, setResumeError] = React.useState<string | null>(null);
  const inventory = React.useMemo(() => statusStore ?? createStatusView(), [statusStore]);
  const discovery = React.useSyncExternalStore(inventory.subscribe, inventory.snapshot, inventory.snapshot);
  const rawAgentStatuses = discovery.agents ?? emptyStatuses;
  React.useEffect(() => { void inventory.load(false); }, [inventory]);
  const agentStatuses = rawAgentStatuses;
  const [selectedModel, setSelectedModel] = React.useState('');
  const [selectedEffort, setSelectedEffort] = React.useState('');
  const preferTransfer = run?.worktree?.status === 'active' && !run.verification &&
    (run.phase === 'failed' || run.phase === 'killed' || !!run.returnedFromRunId);
  const [handoffOpen, setHandoffOpen] = React.useState(initialHandoff);
  const [handoffTarget, setHandoffTarget] = React.useState<LocalAgentId>('');
  const [handoffModel, setHandoffModel] = React.useState('');
  const [handoffEffort, setHandoffEffort] = React.useState('');
  const [handoffApproval, setHandoffApproval] = React.useState<DelegatedApprovalPolicy | ''>('');
  const [handoffShareWorktree, setHandoffShareWorktree] = React.useState(initialHandoff);
  const [handoffNote, setHandoffNote] = React.useState('');
  const [handoffBusy, setHandoffBusy] = React.useState(false);
  const [handoffError, setHandoffError] = React.useState<string | null>(null);
  const [diffOpen, setDiffOpen] = React.useState(initialDiffOpen);
  const [selectedDiffFile, setSelectedDiffFile] = React.useState<string | null>(null);
  const [inspectorChoice, setInspectorChoice] = React.useState<boolean | null>(null);
  const inspectorOpen = inspectorChoice ?? (run?.worktree?.status === 'active');
  React.useEffect(() => { setInspectorChoice(null); }, [runId]);
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const pinnedRef = React.useRef(true);

  const live = run ? isLocalAgentRunLive(run.phase) : false;
  const canSteer = !run?.resumeBlocked && !run?.pendingQuestion && (live || !!run?.canResume);
  const effectiveCanResume = Boolean(run?.canResume);
  const canViewWorktreeDiff = true;

  const sendReviewFollowUp = React.useCallback(async (promptText: string): Promise<{ ok: true } | { ok: false; error: string }> => {
    pinnedRef.current = true;
    setResumeError(null);
    const res = await resume(promptText, { expectedTurn: run?.turns ?? 1 });
    if (!res.ok) {
      setResumeError(res.error);
      return { ok: false, error: res.error };
    }
    return { ok: true };
  }, [resume, run?.turns]);

  const closeReviewViews = React.useCallback(() => {
    setDiffOpen(false);
    onCloseFullDiff?.();
  }, [onCloseFullDiff]);

  const review = useWorktreeReview({
    runId,
    run,
    worktree: run?.worktree,
    live,
    canViewDiff: canViewWorktreeDiff,
    canResume: effectiveCanResume,
    t,
    onMutated: refresh,
    onSendFollowUp: sendReviewFollowUp,
    onCloseViews: closeReviewViews,
  });

  React.useEffect(() => {
    sharedLocalAgentUnread.setActiveRun(runId);
    return () => {
      sharedLocalAgentUnread.setActiveRun(null);
    };
  }, [runId]);

  React.useEffect(() => {
    if (run && !live) {
      sharedLocalAgentUnread.markRead(run.runId, run.finishedAt ?? run.updatedAt);
    }
  }, [run, live]);

  React.useEffect(() => {
    if (!run?.agent) return;
    if (handoffOpen) {
      if (initialHandoff && !handoffTarget) setHandoffTarget(suggestedHandoffTarget(
        rawAgentStatuses.filter(s => s.manifest?.supportsWorktreeConfinement), run.agent));
      return;
    }
    setHandoffTarget(suggestedHandoffTarget(rawAgentStatuses, run.agent));
    setHandoffApproval('');
    setHandoffShareWorktree(preferTransfer);
    setHandoffModel('');
    setHandoffEffort('');
  }, [run?.agent, run?.runId, run?.turns, rawAgentStatuses, handoffOpen, initialHandoff, handoffTarget, preferTransfer]);

  React.useEffect(() => {
    setStopping(false);
    setSteeringQueued(false);
    setFeedback('');
  }, [live, run?.turns]);

  const transcriptCount = run?.transcript?.length ?? 0;
  const lastUpdatedAt = run?.updatedAt ?? 0;

  React.useEffect(() => {
    const el = scrollRef.current;
    if (!el || !pinnedRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [transcriptCount, lastUpdatedAt, run?.response]);

  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    pinnedRef.current = distance < 64;
    setShowScrollBottom(distance >= 64);
  };

  const overrideOptions = () => ({
    ...(selectedModel ? { model: selectedModel } : {}),
    ...(selectedEffort ? { effort: selectedEffort } : {}),
  });

  const handleSendFollowUp = async () => {
    const text = draft.trim();
    if (stale || (!text && !images.length) || sending || steering || readingImages) return;
    if (!live && !effectiveCanResume) return;
    setResumeError(null);
    setFeedback('');
    if (!live) pinnedRef.current = true;
    const options = { ...overrideOptions(), ...(images.length ? { images } : {}) };
    const res = await sendDraft('send', () => live
      ? queueAction({ action: 'enqueue', prompt: text, ...options })
      : resume(text, { ...options, expectedTurn: run?.turns ?? 1 }));
    if (res?.ok) clearImages();
  };

  const handleSteerNow = async (overridePrompt?: string, itemId?: string, itemModel?: string, itemEffort?: string, itemImages?: LocalAgentImageAttachment[]) => {
    if (!canSteer || (stale && overridePrompt === undefined)) return;
    const text = (overridePrompt ?? draft).trim();
    const activeImages = overridePrompt !== undefined ? itemImages ?? [] : images;
    if ((!text && !activeImages.length) || sending || steering || readingImages) return;
    if (overridePrompt !== undefined) setSteeringQueued(true);
    setResumeError(null);
    pinnedRef.current = true;
    const opts = overridePrompt !== undefined
      ? { ...(itemModel ? { model: itemModel } : {}), ...(itemEffort ? { effort: itemEffort } : {}) }
      : overrideOptions();
    setFeedback('');
    const turn = run?.turns ?? 1;
    const steer = async () => {
      const result = await queueAction({
        action: 'steer', expectedTurn: turn,
        prompt: text,
        ...(activeImages.length && !itemId ? { images: activeImages } : {}),
        ...(itemId ? { itemId } : {}),
        ...opts,
      });
      if (result.ok) setFeedback(t(!result.turn ? 'taskSteerWaiting' : result.turn === turn ? 'taskSteerLive' : 'taskSteerNext'));
      return result;
    };
    if (overridePrompt === undefined) {
      const res = await sendDraft('steer', steer);
      if (res?.ok) clearImages();
    } else {
      const res = await steer();
      setSteeringQueued(false);
      if (!res.ok) setResumeError(res.error);
    }
  };

  const currentAgentStatus = run?.agent ? agentStatuses.find(s => s.id === run.agent) : undefined;
  // Handoff does not export a native session to another task.
  const handoffTargetStatus = agentStatuses.find(s => s.id === handoffTarget);
  const canTransferWorktree = !run?.verification && run?.worktree?.status === 'active' && !pendingPublication(run.worktree) &&
    handoffTargetStatus?.manifest?.supportsWorktreeConfinement === true;
  const handleConfirmHandoff = async () => {
    if (!run || live || handoffBusy || !handoffTarget || (handoffShareWorktree && !canTransferWorktree)) return;
    setHandoffBusy(true);
    setHandoffError(null);
    const res = await handoff({
      targetAgent: handoffTarget,
      ...(run.turns && { expectedTurn: run.turns }),
      ...(handoffModel ? { model: handoffModel } : {}),
      ...(handoffEffort ? { effort: handoffEffort } : {}),
      ...(handoffNote.trim() ? { prompt: handoffNote.trim() } : {}),
      ...(handoffTarget === 'agy' && handoffApproval ? { approvalPolicy: handoffApproval } : {}),
      shareWorktree: canTransferWorktree && handoffShareWorktree,
    });
    setHandoffBusy(false);
    if (res.ok) {
      setHandoffOpen(false);
      setHandoffNote('');
      if (workbench) openWorkbench('tasks', res.runId);
      else openLocalAgentRunInSidebar(res.runId);
    } else {
      setHandoffError(res.error);
    }
  };

  const transcript = run?.transcript ?? [];
  const groupedEntries = React.useMemo(
    () => groupTranscriptEntries(transcript, live),
    [transcript, live],
  );
  const hasMessageInTranscript = transcript.some(item => item.kind === 'message');
  const fallbackResponse = run?.response ?? run?.responsePreview;
  const hydration = React.useMemo(
    () => run
      ? findHydratableMessageTurns(transcript, run, live, hasMessageInTranscript, fallbackResponse)
      : { messageTurnById: new Map<string, number>(), turnsToFetch: [] as number[] },
    [transcript, run, live, hasMessageInTranscript, fallbackResponse],
  );
  const { entries: fullOutputs, retry: retryFullOutput, request: requestOutput } = useTurnFullOutputs(run?.runId ?? '', hydration.turnsToFetch);
  const [expandedHugeKeys, setExpandedHugeKeys] = React.useState<Record<string, boolean>>({});
  React.useEffect(() => { setExpandedHugeKeys({}); }, [runId]);
  const handleExpandHuge = React.useCallback((key: string) => {
    setExpandedHugeKeys(prev => (prev[key] ? prev : { ...prev, [key]: true }));
  }, []);

  if (loading && !run) {
    return (
      <div className="dtr-sv">
        {!stylesMounted && <style>{SESSION_VIEW_STYLES}</style>}
        <div className="dtr-sv-empty">{t('localAgentsSessionLoading')}</div>
      </div>
    );
  }

  if (notFound || !run) {
    return (
      <div className="dtr-sv">
        {!stylesMounted && <style>{SESSION_VIEW_STYLES}</style>}
        <div className="dtr-sv-empty">{error ? `${t('localAgentsSessionNotFound')} (${error})` : t('localAgentsSessionNotFound')}</div>
      </div>
    );
  }

  const state = taskState(run, t);
  const message = resumeError || draftError;
  const actionError = message === 'selection_stale' ? t('taskStale')
    : message === 'pending_question' ? t('taskQuestion')
    : message === 'run_busy' ? t('taskBusy') : message?.startsWith('Delivery unknown') ? t('taskConflict') : message;
  const manageQueue = async (action: 'clear' | 'remove' | 'resume-queue', itemId?: string) => {
    if (queueBusy) return;
    setQueueBusy(true);
    setFeedback('');
    setResumeError(null);
    const result = await queueAction({ action, ...(itemId && { itemId }) });
    setQueueBusy(false);
    if (!result.ok) setResumeError(t('taskQueueError'));
  };
  const stop = async () => {
    setStopping(true);
    setResumeError(null);
    if (!await cancel()) {
      setStopping(false);
      setResumeError(t('taskStopError'));
    }
  };
  const agentName = agentDisplayName(run.agent, run.agentLabel) || t('localAgentsPanelSectionTitle');
  const zh = t('language') === 'zh';
  const mode = run.routeDecision?.selectionMode ?? run.selectionMode;
  const routeLabel = mode && Object.hasOwn(routeMethods, mode)
    ? t(routeMethods[mode as keyof typeof routeMethods]) : undefined;
  const modelSpec = run.model ? `${run.model}${run.effort ? ` (${run.effort})` : ''}` : undefined;
  const account = run.accountId && displayAccount(run.accountId, currentAgentStatus?.accounts, t('octopusAccount'));
  const workspace = run.worktree ? executionLabel('worktree', t)
    : run.readOnly ? t('localAgentsReadOnlyTag') : t('localAgentsWriteTag');
  const elapsedMs = run.durationMs ?? Math.max(0, (run.finishedAt ?? run.updatedAt) - run.startedAt);
  const reviewVerdict = run.review?.status === 'reviewed'
    ? (typeof (run.review.decision as { decision?: unknown } | undefined)?.decision === 'string'
      ? String((run.review.decision as { decision: string }).decision)
      : 'approve')
    : undefined;
  const hasUserItemInTranscript = transcript.some(item => item.kind === 'user');
  const activeStep = transcript.some(item => item.kind === 'tool' ? item.status === 'running'
    : (item.kind === 'thinking' || item.kind === 'message') && item.streaming);
  const currentAgentModels = currentAgentStatus?.models.filter(m =>
    Boolean(availableModelEfforts(currentAgentStatus, m, run.accountId))) ?? [];
  const activeModelId = selectedModel || run.model || '';
  const activeModelEntry = currentAgentModels.find(m => m.id === activeModelId);
  const currentEfforts = activeModelEntry?.efforts ?? [];

  const readyHandoffAgents = agentStatuses.filter(s => s.enabled && s.available && s.models.length > 0);
  const handoffModels = handoffTargetStatus?.models ?? [];
  const handoffModelEntry = handoffModels.find(m => m.id === handoffModel);
  const handoffEfforts = handoffModelEntry?.efforts ?? [];
  const queuedPrompts = run.queuedPrompts ?? [];
  const showComposer = effectiveCanResume || live;
  const worktreeDiff = review.diffData;

  const inspector = run.worktree ? (
    workbench ? (
      <WorktreeInspectorOverview
        worktree={run.worktree}
        live={live}
        canResume={effectiveCanResume}
        canViewDiff={canViewWorktreeDiff}
        t={t}
        review={review}
        onOpenFullDiff={(file) => onOpenFullDiff?.(file ?? null)}
      />
    ) : (
      <WorktreePanel
        worktree={run.worktree}
        live={live}
        canResume={effectiveCanResume}
        canViewDiff={canViewWorktreeDiff}
        t={t}
        review={review}
        diffOpen={diffOpen}
        onDiffOpenChange={setDiffOpen}
        selectedFile={selectedDiffFile}
        onSelectedFileChange={setSelectedDiffFile}
      />
    )
  ) : workbench ? (
    <p className="oct-inspector-empty">{run.readOnly ? t('octopusReadOnly') : t('octopusDirectWrite')}</p>
  ) : null;

  const session = (
    <div className="dtr-sv">
      {!stylesMounted && <style>{SESSION_VIEW_STYLES}</style>}

      <div className="dtr-sv-header">
        <div className="dtr-sv-top">
          <span className="dtr-sv-dot" role="img" aria-label={state.label} data-state={state.tone} />
          <AgentIcon id={run.agent}/>
          <span className="dtr-sv-title" title={run.description}>{run.sessionTitle || run.description}</span>
          <div className="dtr-sv-actions">
            {!live && !run.resumeBlocked && readyHandoffAgents.length > 0 && (
              <button
                type="button"
                className="dtr-sv-btn"
                onClick={() => {
                  setHandoffApproval('');
                  setHandoffShareWorktree(preferTransfer);
                  setHandoffOpen(v => !v);
                  setHandoffError(null);
                }}
              >
                {t('localAgentsHandoffBtn')}
              </button>
            )}
            {live && run.canCancel && (!showComposer || Boolean(draft.trim() || images.length)) && (
              <button
                type="button"
                className="dtr-sv-btn dtr-sv-btn-danger"
                disabled={stopping}
                onClick={stop}
              >
                {stopping ? t('localAgentsStopping') : t('localAgentsStop')}
              </button>
            )}
            {workbench && !inspectorOpen && run.worktree?.status === 'active' && <>
              <ManualMergeButton run={review.run} t={t} className="dtr-sv-btn" onChange={review.merged}
                disabled={review.busyAction !== null || review.confirmAction !== null || review.diffData?.hasChanges === false}/>
              {!live && <WorktreeMergeBlockedPill run={review.run} t={t} />}
            </>}
            {(workbench || (worktreeDiff?.hasChanges && canViewWorktreeDiff)) && <button type="button" className="dtr-sv-btn oct-inspector-toggle"
              aria-expanded={workbench ? inspectorOpen : diffOpen}
              onClick={() => workbench ? setInspectorChoice(!inspectorOpen) : setDiffOpen(!diffOpen)}>
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true"><circle cx="4" cy="3" r="1.5"/><circle cx="12" cy="4" r="1.5"/><circle cx="4" cy="13" r="1.5"/><path d="M4 4.5v7M12 5.5c0 4-8 2-8 6"/></svg>
              {t('octopusInspector')}{!!worktreeDiff?.files.length && <span className="oct-inspector-indicator">{worktreeDiff.files.length}</span>}
            </button>}
            <button type="button" className="dtr-sv-btn" onClick={() => refresh()}>
              {t('sessionRefresh')}
            </button>
            {workbench && onRequestDelete && <button type="button" className="dtr-sv-btn oct-header-delete" aria-label={t('octopusDelete')} title={t('octopusDelete')} onClick={() => onRequestDelete(run)}><svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" aria-hidden="true"><path d="M3 4.5h10M6 4.5V3h4v1.5M5 6.5v6h6v-6M7 7.5v3.5M9 7.5v3.5"/></svg></button>}
          </div>
        </div>
        {run.resumeBlocked && <div className="dtr-sv-wt-msg" role="status">
          {{
            owner_deleted: zh ? '原会话已删除，已保留任务记录。' : 'The original session was deleted. Task history is retained.',
            owner_mismatch: zh ? '会话来源已变更，请切回原存储和会话。' : 'Session identity changed. Reopen the original store and session.',
            owner_unavailable: zh ? '请打开原会话后再继续。' : 'Open the original session to continue.',
            legacy_unverified: zh ? '旧记录缺少会话依据，请新建任务。' : 'Cannot verify this older record. Start a new task.',
            owner_archived: zh ? '请先恢复已归档的原会话。' : 'Restore the archived session first.',
            owner_stopped: zh ? '会话已停止，重新打开原会话后再试。' : 'Session stopped. Reopen the original session before retrying.',
          }[run.resumeBlocked]}
        </div>}
        <div className="dtr-sv-route">
          <div className="dtr-sv-route-info">
            <span>{[routeLabel, run.category].filter(Boolean).join(' · ')}</span>
            <span>{[agentName, account, modelSpec].filter(Boolean).join(' · ')}</span>
            <span>{workspace}</span>
            <span><LiveDuration startedAt={run.startedAt} finishedAt={run.finishedAt} durationMs={run.durationMs} live={live} /></span>
          </div>
          <details ref={routeDetails} className="oct-routing-details">
            <summary>{zh ? '选路依据' : 'Route details'}<ChevronSvg open={false}/></summary>
            <div className="oct-routing-tray oct-session-meta">
              <p>{[state.label, agentName, modelSpec, workspace].filter(Boolean).join(' · ')}</p>
              {(parentSessionTitle || run.sessionId) && <p>{t('octopusParentSession')} · {parentSessionTitle || run.sessionId}</p>}
              {account && <p>{t('octopusAccount')} · {account}</p>}
              {run.evidence?.approvalPolicy && <p>{t('octopusApproval')}: {executionLabel(run.evidence.approvalPolicy, t)}</p>}
              {run.evidence?.sharedHostTools && (
                <p style={{ overflowWrap: 'anywhere' }}>
                  {zh ? '本轮启动时共享的宿主工具' : 'Host tools granted at turn start'} · {run.evidence.sharedHostTools.join(', ')}
                </p>
              )}
              {run.background && <p>{t('localAgentsBackgroundTag')}</p>}
              {reviewVerdict && <p>✓ {reviewVerdict}{run.review?.reviewer ? ` (${run.review.reviewer})` : ''}</p>}
              {(worktreeDiff || run.evidence?.changedFiles) && <p>{t('octopusFileCount', { count: worktreeDiff?.files.length ?? run.evidence?.changedFiles?.length ?? 0 })}</p>}
              {hasWorkbench() && !workbench && <button type="button" className="dtr-sv-btn" onClick={() => openWorkbench('tasks', runId, run.sessionId)}>{t('octopusJump')}</button>}
            </div>
          </details>
        </div>
        {workbench && !inspectorOpen && run.worktree && (
          <WorktreeHistory run={run} worktree={run.worktree} t={t} />
        )}
        {workbench && !inspectorOpen && review.feedback?.tone === 'success' && (
          <div role="status" className="dtr-sv-wt-msg">{review.feedback.text}</div>
        )}

      </div>

      {handoffOpen && !live && !run.resumeBlocked && (
        <div className="dtr-sv-handoff-bar">
          <div className="dtr-sv-wt-row" style={{ fontWeight: 550 }}>
            <span>{t('localAgentsHandoffTitle')}</span>
          </div>
          <div className="dtr-sv-merge-row">
            <OctopusSelect
              className="dtr-sv-select"
              variant="inline"
              size="sm"
              searchable={false}
              aria-label={t('localAgentsHandoffTarget')}
              placeholder={t('localAgentsHandoffTarget')}
              value={handoffTarget}
              disabled={handoffBusy}
              onChange={next => {
                setHandoffTarget(next as LocalAgentId);
                setHandoffShareWorktree(preferTransfer);
                setHandoffApproval('');
                setHandoffModel('');
                setHandoffEffort('');
              }}
              options={agentStatuses.map(({ id, label, enabled }) => ({
                disabled: !enabled,
                value: id,
                label: agentDisplayName(id, label),
              }))}
            />

            <OctopusSelect
              className="dtr-sv-select"
              variant="inline"
              size="sm"
              minMenuWidth={240}
              searchable="auto"
              searchPlaceholder={t('searchModels')}
              emptyText={t('noModels')}
              aria-label={t('localAgentsModelLabel')}
              value={handoffModel}
              onChange={next => {
                setHandoffModel(next);
                setHandoffEffort('');
              }}
              options={[
                { value: '', label: t('localAgentsHandoffModelAuto') },
                ...handoffModels.map(m => ({
                  value: m.id,
                  label: m.label,
                  detail: m.label === m.id ? undefined : m.id,
                })),
              ]}
            />
            {handoffModel && handoffEfforts.length > 0 && (
              <OctopusSelect
                className="dtr-sv-select"
                variant="inline"
                size="sm"
                searchable={false}
                aria-label={t('localAgentsEffortLabel')}
                value={handoffEffort}
                onChange={setHandoffEffort}
                options={[
                  { value: '', label: t('localAgentsSwitchEffortKeep') },
                  ...handoffEfforts.map(level => ({ value: level, label: level })),
                ]}
              />
            )}
          </div>

          {handoffShareWorktree && !canTransferWorktree && <small role="alert">{t('wtCannotTransfer')}</small>}
          {canTransferWorktree && (
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                disabled={handoffBusy}
                checked={handoffShareWorktree}
                onChange={e => setHandoffShareWorktree(e.currentTarget.checked)}
              />
              {t('localAgentsHandoffShareWorktree')}
            </label>
          )}

          {handoffTarget === 'agy' && (
            <label className="dtr-sv-handoff-approval">
              <span>{t('octopusApproval')}</span>
              <OctopusSelect variant="inline" size="sm" searchable={false} disabled={handoffBusy}
                aria-label={t('octopusApproval')} value={handoffApproval}
                onChange={next => setHandoffApproval(next as DelegatedApprovalPolicy | '')}
                options={[{ value: '', label: t('octopusDefault') },
                  ...(['auto', 'file-only'] as const).map(p => ({ value: p, label: executionLabel(p, t), detail: p }))]}
              />
            </label>
          )}
          <div className="dtr-sv-merge-row">
            <input
              type="text"
              className="dtr-sv-merge-input"
              value={handoffNote}
              disabled={handoffBusy}
              placeholder={t('localAgentsHandoffNotePlaceholder')}
              onChange={e => setHandoffNote(e.currentTarget.value)}
            />
            <button
              type="button"
              className="dtr-sv-btn dtr-sv-btn-primary"
              disabled={handoffBusy || !handoffTarget || (handoffShareWorktree && !canTransferWorktree)}
              onClick={() => { void handleConfirmHandoff(); }}
            >
              {handoffBusy ? t('localAgentsHandoffBusy') : t('localAgentsHandoffConfirm')}
            </button>
            <button
              type="button"
              className="dtr-sv-btn"
              disabled={handoffBusy}
              onClick={() => setHandoffOpen(false)}
            >
              {t('localAgentsWorktreeCancel')}
            </button>
          </div>
          {handoffError && <div role="alert" className="dtr-sv-wt-msg" data-tone="error">{handoffError}</div>}
        </div>
      )}

      {!workbench && inspector}

      <div className="dtr-sv-scroll-wrap"><div ref={scrollRef} className="dtr-sv-scroll" onScroll={handleScroll}>
        {run.prompt && !hasUserItemInTranscript && <PromptBubble prompt={run.prompt} t={t} />}

        <div className="dtr-sv-stream">
          <SessionTranscriptList
            groupedEntries={groupedEntries}
            runId={runId}
            live={live}
            hasMessageInTranscript={hasMessageInTranscript}
            fallbackResponse={fallbackResponse}
            messageTurnById={hydration.messageTurnById}
            fallbackTurn={hydration.fallbackTurn}
            fullOutputs={fullOutputs}
            expandedHugeKeys={expandedHugeKeys}
            onExpandHuge={handleExpandHuge}
            onRetryFullOutput={retryFullOutput} onRequestOutput={requestOutput}
            t={t}
          />

          {!workbench && !live && run.worktree?.status === 'active' && canViewWorktreeDiff && worktreeDiff?.hasChanges && (
            <div className="dtr-sv-changes-card">
              <div className="dtr-sv-changes-head">
                <span className="dtr-sv-wt-stats">
                  <strong>
                    {worktreeDiff.files.length === 1
                      ? t('localAgentsChangesSummarySingle')
                      : t('localAgentsChangesSummaryTitle', { count: worktreeDiff.files.length })}
                  </strong>
                  {(() => {
                    const add = worktreeDiff.files.reduce((s, f) => s + f.additions, 0);
                    const del = worktreeDiff.files.reduce((s, f) => s + f.deletions, 0);
                    return (
                      <>
                        {add > 0 && <span className="dtr-sv-add">+{add}</span>}
                        {del > 0 && <span className="dtr-sv-del">-{del}</span>}
                      </>
                    );
                  })()}
                </span>
                <button
                  type="button"
                  className="dtr-sv-btn dtr-sv-btn-primary"
                  onClick={() => {
                    setSelectedDiffFile(null);
                    setDiffOpen(true);
                  }}
                >
                  {t('localAgentsChangesSummaryOpen')}
                </button>
              </div>
              <div className="dtr-sv-diff-files" style={{ padding: 0, borderBottom: 0 }}>
                {worktreeDiff.files.slice(0, 8).map(file => (
                  <button
                    key={file.path}
                    type="button"
                    className="dtr-sv-diff-file-chip"
                    onClick={() => {
                      setSelectedDiffFile(file.path);
                      setDiffOpen(true);
                    }}
                  >
                    <strong>[{statusInitial(file.status)}]</strong> {file.path}{' '}
                    {file.additions > 0 && <span className="dtr-sv-add">+{file.additions}</span>}
                    {file.deletions > 0 && <span className="dtr-sv-del">-{file.deletions}</span>}
                  </button>
                ))}
              </div>
            </div>
          )}

          {live && !activeStep && (
            <div className="dtr-sv-status" data-tone="info">
              <span className="dtr-sv-dot" data-state="ongoing" />
              <span>{run.phaseDetail ?? t('localAgentsPhaseRunning')}</span>
            </div>
          )}
        </div>
      </div>

      {showScrollBottom && <button type="button" className="dtr-sv-btn dtr-sv-scroll-bottom" aria-label={t('localAgentsScrollBottom')} onClick={() => { const el = scrollRef.current; if (el) el.scrollTop = el.scrollHeight; pinnedRef.current = true; setShowScrollBottom(false); }}>↓</button>}
      </div>

      {run.pendingQuestion && effectiveCanResume && <div role="status" className="dtr-sv-wt-msg">
        <strong>{t('taskQuestion')}</strong> · {run.pendingQuestion.question}
      </div>}
      {stale && showComposer && <div role="alert" className="dtr-sv-wt-msg" data-tone="warning">
        {t('taskStale')} <button className="dtr-sv-btn" type="button" onClick={() => setDraft(draft)}>{t('taskKeepDraft')}</button>
      </div>}
      {!stale && actionError && <div role="alert" className="dtr-sv-wt-msg" data-tone="error">{actionError}</div>}
      {feedback && <div role="status" className="dtr-sv-wt-msg">{feedback}</div>}
      {(showComposer || queuedPrompts.length > 0) && (
        <div className="dtr-sv-composer-shell"><div className="dtr-sv-composer">
          {queuedPrompts.length > 0 && (
            <div className="dtr-sv-queue-strip">
              <div className="dtr-sv-queue-head">
                <span>
                  {run.worktree?.status === 'handed_off' ? t('taskQueueLocked') : run.queuePaused
                    ? t('localAgentsQueuePaused')
                    : t('localAgentsQueueTitle', { count: queuedPrompts.length })}
                </span>
                <div className="dtr-sv-wt-actions" style={{ marginLeft: 0 }}>
                  {run.queuePaused && canSteer && (
                    <button
                      type="button"
                      className="dtr-sv-btn dtr-sv-btn-primary"
                      disabled={queueBusy}
                      onClick={() => { void manageQueue('resume-queue'); }}
                    >
                      {t('localAgentsQueueResume')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="dtr-sv-btn"
                    disabled={queueBusy}
                    onClick={() => { void manageQueue('clear'); }}
                  >
                    {t('localAgentsQueueClear')}
                  </button>
                </div>
              </div>
              {queuedPrompts.map(item => (
                <div key={item.id} className="dtr-sv-queue-item">
                  <span className="dtr-sv-queue-text" title={item.prompt}>{item.prompt}</span>
                  {item.images?.length ? <span className="dtr-sv-pill">{t('localAgentsImageCount', { count: item.images.length })} {item.images.map(image => image.name).filter(Boolean).join(', ')}</span> : null}
                  {(item.model || item.effort) && (
                    <span className="dtr-sv-pill">
                      {[item.model, item.effort].filter(Boolean).join(' · ')}
                    </span>
                  )}
                  {canSteer && <button
                    type="button"
                    className="dtr-sv-btn"
                    disabled={steering || queueBusy}
                    onClick={() => { void handleSteerNow(item.prompt, item.id, item.model, item.effort, item.images); }}
                  >
                    {t('localAgentsQueueSteer')}
                  </button>}
                  <button
                    type="button"
                    className="dtr-sv-btn dtr-sv-btn-danger"
                    aria-label={t('taskRemove')}
                    disabled={queueBusy}
                    onClick={() => { void manageQueue('remove', item.id); }}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          {showComposer && <div className="dtr-sv-composer-row">
            {(images.length > 0 || imageError) && <div style={{ gridColumn: '1 / -1' }}>{images.length > 0 && <ImageStrip images={images} t={t} onRemove={removeImage} />}{imageError && <div role="alert">{t('localAgentsImageInvalid')}</div>}</div>}
            <textarea
              className="dtr-sv-textarea"
              rows={2}
              ref={draftInputRef}
              value={draft}
              disabled={sending || steering}
              placeholder={live ? t('localAgentsQueuePlaceholder') : t('localAgentsResumePlaceholder')}
              onChange={e => setDraft(e.currentTarget.value)}
              onPaste={onPaste}
              onDragOver={e => { if (!sending && !steering) e.preventDefault(); }}
              onDrop={onDrop}
              onKeyDown={e => {
                if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (live) {
                    if (canSteer) void handleSteerNow();
                  } else {
                    void handleSendFollowUp();
                  }
                } else if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void handleSendFollowUp();
                }
              }}
            />
              <div className="dtr-sv-composer-controls">
                <input ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden onChange={e => { void addImages(Array.from(e.currentTarget.files ?? [])); e.currentTarget.value = ''; }} />
                <button type="button" className="dtr-sv-btn" aria-label={t('localAgentsImageAdd')} title={t('localAgentsImageAdd')} disabled={readingImages || sending || steering} onClick={() => fileInputRef.current?.click()}>＋</button>
                {(run.model || currentAgentModels.length > 0) && <>
                <OctopusSelect
                  disabled={!currentAgentModels.length}
                  className="dtr-sv-model"
                  variant="compact"
                  size="sm"
                  minMenuWidth={250}
                  searchable="auto"
                  searchPlaceholder={t('searchModels')}
                  emptyText={t('noModels')}
                  aria-label={t('localAgentsModelLabel')}
                  value={selectedModel}
                  onChange={next => {
                    setSelectedModel(next);
                    setSelectedEffort('');
                  }}
                  options={[
                    {
                      value: '',
                      label: run.model ? (currentAgentModels.find(m => m.id === run.model)?.label ?? run.model) : t('localAgentsSwitchModelKeep'),
                      detail: run.model ? `${t('localAgentsSwitchModelKeep')} · ${run.model}` : undefined,
                    },
                    ...currentAgentModels.map(m => ({
                      value: m.id,
                      label: m.label,
                      detail: m.label === m.id ? undefined : m.id,
                    })),
                  ]}
                />
                {(currentEfforts.length > 0 || (!selectedModel && run.effort)) && (
                  <OctopusSelect
                    disabled={!currentEfforts.length}
                    className="dtr-sv-effort"
                    variant="compact"
                    size="sm"
                    minMenuWidth={148}
                    searchable={false}
                    aria-label={t('localAgentsEffortLabel')}
                    value={selectedEffort}
                    onChange={setSelectedEffort}
                    options={[
                      {
                        value: '',
                        label: !selectedModel && run.effort ? run.effort : t('localAgentsSwitchEffortKeep'),
                        detail: !selectedModel && run.effort ? t('localAgentsSwitchEffortKeep') : undefined,
                      },
                      ...currentEfforts.map(level => ({ value: level, label: level })),
                    ]}
                  />
                )}
                </>}
              </div>

            {run.telemetry && <SessionMetrics telemetry={run.telemetry} zh={zh} />}
            <div className="dtr-sv-composer-actions">
              {live && !draft.trim() && images.length === 0 ? <button type="button" className="dtr-sv-btn dtr-sv-btn-danger" disabled={stopping || !run.canCancel} onClick={stop}>{t('localAgentsStop')}</button> : live ? (
                <div className="dtr-sv-send-actions">
                  <button aria-label={sending ? t('localAgentsResumeSending') : t('localAgentsQueueAdd')} title={sending ? t('localAgentsResumeSending') : t('localAgentsQueueAdd')}
                    type="button"
                    className="dtr-sv-btn dtr-sv-btn-primary"
                    disabled={stale || sending || steering || readingImages || (!draft.trim() && !images.length)}
                    onClick={() => { void handleSendFollowUp(); }}
                  >
                    <span className="dtr-send-label">{sending ? t('localAgentsResumeSending') : t('localAgentsQueueAdd')}</span><SendArrow/>
                  </button>
                  <button
                    type="button"
                    className="dtr-sv-btn"
                    aria-label={steering ? t('localAgentsQueueSteering') : t('localAgentsQueueSteer')}
                    title={t('localAgentsQueueSteer')}
                    disabled={stale || !canSteer || sending || steering || readingImages || (!draft.trim() && !images.length)}
                    onClick={() => { void handleSteerNow(); }}
                  >
                    <span className="dtr-send-label">{steering ? t('localAgentsQueueSteering') : t('localAgentsQueueSteer')}</span>
                    <svg className="dtr-steer-icon" aria-hidden="true" width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"><path d="M3 14V9q0-4 4-4h6m-4-4 4 4-4 4"/></svg>
                  </button>
                </div>
              ) : (
                <button aria-label={sending ? t('localAgentsResumeSending') : t('localAgentsResumeSend')} title={sending ? t('localAgentsResumeSending') : t('localAgentsResumeSend')}
                  type="button"
                  className="dtr-sv-btn dtr-sv-btn-primary"
                  disabled={stale || sending || readingImages || (!draft.trim() && !images.length)}
                  onClick={() => { void handleSendFollowUp(); }}
                >
                  <span className="dtr-send-label">{sending ? t('localAgentsResumeSending') : t('localAgentsResumeSend')}</span><SendArrow/>
                </button>
              )}
            </div>
          </div>}
        </div></div>
      )}
      {!showComposer && (
        <div className="dtr-sv-footer">
          {run.telemetry && <SessionMetrics telemetry={run.telemetry} zh={zh} />}
          <span>
            {live
              ? t('localAgentsFooterRunning', { agent: agentName })
              : run.receipt ? `${state.label} · ${formatRunDuration(elapsedMs)}`
              : run.phase === 'completed'
                ? t('localAgentsFooterCompleted', { duration: formatRunDuration(elapsedMs) })
                : run.phase === 'killed'
                  ? t('localAgentsFooterKilled')
                  : t('localAgentsFooterFailed')}
          </span>
          {run.threadId && (
            <span className="dtr-sv-status-detail" title={run.threadId}>
              {run.threadId.length > 18 ? `${run.threadId.slice(0, 18)}…` : run.threadId}
            </span>
          )}
        </div>
      )}
    </div>
  );

  if (!workbench) return session;

  const showingFullDiff = Boolean(fullDiffOpen && run.worktree && canViewWorktreeDiff);

  return (
    <>
      <div className="oct-session" data-inspector-open={inspectorOpen} hidden={showingFullDiff}>
        <section className="oct-control">{session}</section>
        <aside className="oct-inspector" hidden={!inspectorOpen}>
          <div className="oct-inspector-head">
            <h3>{t('octopusChanges')}</h3>
            <button type="button" className="oct-icon-button" aria-label={t('octopusClose')} onClick={() => setInspectorChoice(false)}>×</button>
          </div>
          {inspector}
        </aside>
      </div>
      {showingFullDiff && run.worktree && (
        <WorktreeDiffReviewer
          runId={run.runId}
          run={run}
          onMerged={review.merged}
          worktree={run.worktree}
          diffData={review.diffData}
          parsedFiles={review.parsedFiles}
          fileDiffStates={review.fileDiffStates}
          loadFileDiff={review.loadFileDiff}
          loadingDiff={review.loadingDiff}
          live={live}
          canResume={effectiveCanResume}
          t={t}
          focusFile={fullDiffFocusFile}
          onFocusFileHandled={onFullDiffFocusHandled}
          onClose={() => onCloseFullDiff?.()}
          onRefresh={() => { void review.loadDiff(); }}
          diffMode={review.diffMode}
          onDiffModeChange={review.setDiffMode}
          wrapLines={review.wrapLines}
          onWrapLinesChange={review.setWrapLines}
          ignoreWhitespace={review.ignoreWhitespace}
          onIgnoreWhitespaceChange={review.setIgnoreWhitespace}
          hideGenerated={review.hideGenerated}
          onHideGeneratedChange={review.setHideGenerated}
          viewedFiles={review.viewedFiles}
          onToggleViewed={review.toggleViewed}
          annotations={review.annotations}
          onSaveAnnotation={review.saveAnnotation}
          onDeleteAnnotation={review.deleteAnnotation}
          onClearAnnotations={review.clearAnnotations}
          onSendAnnotations={review.handleSendAnnotations}
          confirmAction={review.confirmAction}
          onConfirmActionChange={review.setConfirmAction}
          busyAction={review.busyAction}
          feedback={review.feedback}
          onDiscard={review.handleDiscard}
        />
      )}
    </>
  );
}
