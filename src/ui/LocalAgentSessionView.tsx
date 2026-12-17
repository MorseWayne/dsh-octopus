import { formatOpenCodeDiagnostic, isOpenCodeCode, isPaidZenModel } from '../core/opencode.ts';
import { WorktreeHistory, worktreeHistoryStyles } from './WorktreeMergeNotice.tsx';
import { ManualMergeButton } from './ManualMerge.tsx';
import { pendingPublication } from '../core/local-agent-runs.ts';
import { getActiveWorktreeAction, sameReviewTree, isOpenCodeEditWorktree, releaseWorktreeAction,
  subscribeWorktreeAction, tryAcquireWorktreeAction } from './worktree-state.ts';
import { SessionMetrics, useDismissibleDetails } from './features/runs/SessionMetrics.tsx';
import { RouteEvidence, methods as routeMethods } from './RouteEvidence.tsx';
import { executionLabel, phaseLabel, runDotState } from './octopus-labels.ts';
import { hasWorkbench, openWorkbench } from './octopus-navigation.ts';
import type { DelegatedApprovalPolicy } from '../core/agent-adapter.ts';
import * as React from 'react';
import {
  formatDiffAnnotationsPrompt,
  parseUnifiedDiff,
  type DiffAnnotation,
  type ParsedDiffFile,
  type ParsedDiffLine,
} from '../core/diff-annotations.ts';
import {
  buildDiffFileTree,
  buildDiffFileViewModel,
  diffstatSegments,
  partitionDiffFiles,
  type DiffTreeNode,
} from '../core/diff-view-model.ts';
import {
  formatRunDuration,
  type LocalAgentImageAttachment,
  isLocalAgentRunLive,
  type LocalAgentDiffResponse,
  type LocalAgentRunSnapshot,
  type LocalAgentTranscriptItem,
  type LocalAgentWorktreeInfo,
} from '../core/local-agent-runs.ts';
import {
  formatLocalAgentLabel,
  type LocalAgentId,
  type LocalAgentStatus,
} from '../core/local-agents.ts';
import {
  groupTranscriptEntries,
  type TranscriptStepGroup,
} from '../core/transcript-folding.ts';
import {
  discardLocalAgentWorktree,
  fetchLocalAgentDiff,
  fetchLocalAgentFileDiff,
  openLocalAgentRunInSidebar,
  parseLocalAgentRunAddress,
  useLocalAgentRunDetail,
} from './local-agent-runs-client.ts';
import { availableModelEfforts, openCodeAnonymous } from '../core/local-agents.ts';
import { nativeLoginModel } from '../core/opencode-login.ts';
import { displayAccount, namedOptions } from './account-options.ts';
import { openCodeAccess, openCodeModelDetail, suggestedHandoffTarget, useZenGrantExpiry } from './route-models.ts';
import { createStatusView } from './local-agent-status.ts';
import { useMergedLocalStatuses } from './opencode-login-client.ts';
import { useRunDraft } from './run-drafts.ts';
import { sharedLocalAgentUnread } from './local-agent-unread.ts';
import { OctopusSelect } from './OctopusSelect.tsx';
import { ImageStrip, useImageAttachments } from './image-attachments.tsx';
import type { Translate } from './settings-copy.ts';
import {
  readStoredBoolean,
  readStoredDiffMode,
  STORAGE_DIFF_HIDE_GENERATED,
  STORAGE_DIFF_WRAP,
  writeStoredBoolean,
  writeStoredDiffMode,
} from './workbench-layout.ts';
import { FileDiffLoadNotice, statusInitial, WorktreeDiffReviewer, type WorktreeFileDiffState } from './WorktreeDiffReviewer.tsx';

import { ensureSessionViewStyles, SESSION_VIEW_STYLES } from "./features/runs/session-view-styles.ts";
import { AssistantMessage, ChevronSvg, ExpandDiffIcon, MessageCopy, PromptBubble, SendArrow, StepGroupRow, ThinkingRow, ToolItemRow } from "./features/runs/TranscriptRows.tsx";
import { findHydratableMessageTurns, useTurnFullOutputs, type TurnFullOutputEntry } from "./features/runs/full-output.ts";
import { useWorktreeReview, WorktreeInspectorOverview, WorktreeMergeBlockedPill, WorktreePanel } from "./features/runs/WorktreePanel.tsx";

export interface LocalAgentSidebarTabProps {
  t: Translate;
  useTabInfo: () => { tab: { contentId: string } };
}

export function LocalAgentSessionTabTitle({ t, useTabInfo }: LocalAgentSidebarTabProps) {
  const { tab } = useTabInfo();
  const runId = parseLocalAgentRunAddress(tab.contentId);
  const { run } = useLocalAgentRunDetail(runId);
  const label = run?.sessionTitle || run?.description
    || (run?.agent ? formatLocalAgentLabel(run.agent) : t('localAgentsPanelSectionTitle'));
  return (
    <span className="dtr-sv-tabtitle">
      <span className="dtr-sv-dot" data-state={runDotState(run?.phase, run?.receipt)} />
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
  const initialDiffOpen = new URL(tab.contentId).searchParams.get('view') === 'diff';
  return <LocalAgentSessionInner key={tab.contentId} runId={runId} initialDiffOpen={initialDiffOpen} t={t} />;
}

export interface LocalAgentSessionInnerProps {
  runId: string;
  initialDiffOpen?: boolean;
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


const SessionStatus = React.memo(function SessionStatus({ item, t }: {
  item: Extract<LocalAgentTranscriptItem, { kind: 'status' }>; t: Translate;
}) {
  return <div className="dtr-sv-status" data-tone={item.tone ?? 'neutral'}>
    <span>▸ {item.title}</span>
    {item.detail && <span className="dtr-sv-status-detail">
      {isOpenCodeCode(item.code) ? formatOpenCodeDiagnostic(item.code, item.detail, t('language') === 'zh') : item.detail}
    </span>}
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
  onRetryFullOutput,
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
            onExpandHuge={() => onExpandHuge(expandKey)}
            onRetryFullOutput={hydratedTurn !== undefined ? () => onRetryFullOutput(hydratedTurn) : undefined}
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
          onExpandHuge={() => onExpandHuge('fallback')}
          onRetryFullOutput={fallbackTurn !== undefined ? () => onRetryFullOutput(fallbackTurn) : undefined}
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
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);
  const elapsedMs = durationMs ?? Math.max(0, (finishedAt ?? now) - startedAt);
  return <>{formatRunDuration(elapsedMs)}</>;
});

const emptyStatuses: LocalAgentStatus[] = [];

export function LocalAgentSessionInner({
  runId,
  initialDiffOpen = false,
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
  const { draft, setDraft, sendDraft, pending, error: draftError } = useRunDraft(runId);
  const [steeringQueued, setSteeringQueued] = React.useState(false);
  const sending = pending === 'send';
  const openCode = run?.agent === 'opencode';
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
  const savedOpenCodeEnabled = rawAgentStatuses.find(s => s.id === 'opencode')?.enabled;
  const { agents: mergedStatuses, loginState, sameOrigin } = useMergedLocalStatuses(rawAgentStatuses, savedOpenCodeEnabled);
  const agentStatuses = mergedStatuses ?? rawAgentStatuses;
  const [selectedModel, setSelectedModel] = React.useState('');
  const [paidResume, setPaidResume] = React.useState<{ runId: string; accountId: string; model: string; turn: number }>();
  const [selectedEffort, setSelectedEffort] = React.useState('');
  const [handoffOpen, setHandoffOpen] = React.useState(false);
  const [handoffTarget, setHandoffTarget] = React.useState<LocalAgentId>('');
  const [handoffModel, setHandoffModel] = React.useState('');
  const [handoffAccount, setHandoffAccount] = React.useState('');
  const [handoffEffort, setHandoffEffort] = React.useState('');
  const [handoffApproval, setHandoffApproval] = React.useState<DelegatedApprovalPolicy | ''>('');
  const [handoffShareWorktree, setHandoffShareWorktree] = React.useState(false);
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
  const reviewOnlyWorktree = isOpenCodeEditWorktree(run?.worktree);
  const directOpenCode = openCode && !run?.evidence?.openCodeGrant?.nativeLogin && !run?.worktree &&
    (run?.evidence?.writeBoundary === 'workspace-write' || (!run?.evidence?.writeBoundary && run?.readOnly === false));
  const nativeOpenCodeRun = openCode && run?.evidence?.openCodeGrant?.nativeLogin === true;
  const nativeAllowed = sameOrigin && !!run?.model && !!loginState.status?.models.includes(run.model);
  const canSteer = !openCode;
  const effectiveCanResume = Boolean(run?.canResume) && !reviewOnlyWorktree && !directOpenCode &&
    (!nativeOpenCodeRun || (nativeAllowed && run?.phase === 'completed' && !!run.threadId && run.threadId === run.evidence?.threadId));
  const canViewWorktreeDiff = !reviewOnlyWorktree || run?.phase === 'completed';

  const sendReviewFollowUp = React.useCallback(async (promptText: string): Promise<{ ok: true } | { ok: false; error: string }> => {
    if (isOpenCodeEditWorktree(run?.worktree)) return { ok: false, error: t('wtReviewOnlyLabel') };
    pinnedRef.current = true;
    setResumeError(null);
    const res = await resume(promptText);
    if (!res.ok) {
      setResumeError(res.error);
      return { ok: false, error: res.error };
    }
    return { ok: true };
  }, [resume, run?.worktree, t]);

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
    if (!run?.agent || handoffOpen) return;
    setHandoffTarget(suggestedHandoffTarget(rawAgentStatuses, run.agent));
    setHandoffApproval('');
    setHandoffShareWorktree(false);
    setHandoffModel('');
    setHandoffAccount('');
    setHandoffEffort('');
  }, [run?.agent, run?.runId, run?.turns, rawAgentStatuses, handoffOpen]);

  React.useEffect(() => {
    if (!live) {
      setStopping(false);
      setSteeringQueued(false);
    }
  }, [live]);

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
    if (directOpenCode || (nativeOpenCodeRun && !nativeAllowed) || isOpenCodeEditWorktree(run?.worktree)) return;
    const text = draft.trim();
    if ((!text && !images.length) || sending || steering || readingImages) return;
    if (!live && !effectiveCanResume) return;
    setResumeError(null);
    if (!live) pinnedRef.current = true;
    // Only the explicit paid option names the original account. The default
    // "keep" option and queued prompts must not synthesize a billing request.
    const paid = openCode && paidResume && paidResume.runId === run?.runId && paidResume.turn === (run.turns ?? 1) &&
      paidResume.accountId === run.accountId && paidResume.model === selectedModel &&
      currentAgentModels.some(m => m.id === selectedModel && isPaidZenModel(m));
    const options = { ...(!nativeOpenCodeRun && overrideOptions()), ...(images.length ? { images } : {}),
      ...(paid && !live && { accountId: paidResume.accountId }) };
    if (paidResume) { setPaidResume(undefined); setSelectedModel(''); }
    const res = await sendDraft('send', () => live
      ? queueAction({ action: 'enqueue', prompt: text, ...options })
      : resume(text, options));
    if (res?.ok) clearImages();
  };

  const handleSteerNow = async (overridePrompt?: string, itemId?: string, itemModel?: string, itemEffort?: string, itemImages?: LocalAgentImageAttachment[]) => {
    if (!canSteer || isOpenCodeEditWorktree(run?.worktree)) return;
    const text = (overridePrompt ?? draft).trim();
    const activeImages = overridePrompt !== undefined ? itemImages ?? [] : images;
    if ((!text && !activeImages.length) || sending || steering || readingImages) return;
    if (overridePrompt !== undefined) setSteeringQueued(true);
    setResumeError(null);
    pinnedRef.current = true;
    const opts = overridePrompt !== undefined
      ? { ...(itemModel ? { model: itemModel } : {}), ...(itemEffort ? { effort: itemEffort } : {}) }
      : overrideOptions();
    const steer = () => queueAction({
      action: 'steer',
      prompt: text,
      ...(activeImages.length && !itemId ? { images: activeImages } : {}),
      ...(itemId ? { itemId } : {}),
      ...opts,
    });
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
  const handoffOpenCode = handoffTargetStatus?.id === 'opencode' ? handoffTargetStatus : undefined;
  useZenGrantExpiry(openCode ? currentAgentStatus : handoffOpen ? handoffOpenCode : undefined);
  const handoffKeys = handoffOpenCode && handoffModel ? namedOptions(handoffOpenCode, t('language') === 'zh', handoffModel) : [];
  const requiresKey = !!handoffOpenCode?.models.some(m => m.id === handoffModel && !nativeLoginModel(m) && !openCodeAnonymous(m));
  const invalidKey = handoffOpenCode && !handoffModel ? true : handoffAccount ? !handoffKeys.some(k => k.value === handoffAccount) : requiresKey;
  const canTransferWorktree = run?.worktree?.status === 'active' && !reviewOnlyWorktree && !pendingPublication(run.worktree) &&
    (handoffOpenCode ? handoffOpenCode.models.some(m => m.id === handoffModel && m.openCode?.workspaceTool)
      : handoffTargetStatus?.manifest?.supportsWorktreeConfinement === true);
  const handleConfirmHandoff = async () => {
    if (!run || live || handoffBusy || !handoffTarget || invalidKey || isOpenCodeEditWorktree(run.worktree)) return;
    setHandoffBusy(true);
    setHandoffError(null);
    const res = await handoff({
      targetAgent: handoffTarget,
      ...(handoffAccount && {accountId: handoffAccount}),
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
  const { entries: fullOutputs, retry: retryFullOutput } = useTurnFullOutputs(run?.runId ?? '', hydration.turnsToFetch);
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

  const agentName = run.agentLabel ?? (run.agent ? formatLocalAgentLabel(run.agent) : t('localAgentsPanelSectionTitle'));
  const zh = t('language') === 'zh';
  const mode = run.routeDecision?.selectionMode ?? run.selectionMode;
  const routeLabel = mode && Object.hasOwn(routeMethods, mode)
    ? t(routeMethods[mode as keyof typeof routeMethods]) : undefined;
  const modelSpec = run.model ? `${run.model}${run.effort ? ` (${run.effort})` : ''}` : undefined;
  const account = run.accountId && displayAccount(run.accountId, currentAgentStatus?.accounts, t('octopusAccount'));
  const workspace = run.worktree ? (reviewOnlyWorktree ? t('wtReviewOnlyLabel') : 'Worktree')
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
  const currentAgentModels = nativeOpenCodeRun ? [] : currentAgentStatus?.models.filter(m => !openCode ||
    (!nativeLoginModel(m) && (!isPaidZenModel(m) || (!live && m.id === run.model && m.id === run.cliModel)) &&
      availableModelEfforts(currentAgentStatus, m, run.accountId))) ?? [];
  const activeModelId = selectedModel || run.model || '';
  const activeModelEntry = currentAgentModels.find(m => m.id === activeModelId);
  const currentEfforts = activeModelEntry?.efforts ?? [];

  const readyHandoffAgents = agentStatuses.filter(s => s.enabled && s.available && s.models.length > 0);
  const handoffModels = handoffTargetStatus?.models.filter(m => !handoffOpenCode || (nativeLoginModel(m) && openCodeAccess(handoffOpenCode, m))) ?? [];
  const handoffModelEntry = handoffModels.find(m => m.id === handoffModel);
  const handoffEfforts = handoffModelEntry?.efforts ?? [];
  const queuedPrompts = run.queuedPrompts ?? [];
  const checkingLogin = nativeOpenCodeRun && sameOrigin && !nativeAllowed &&
    (discovery.busy || (!discovery.agents && !discovery.error) || (savedOpenCodeEnabled && !loginState.loaded) || loginState.busy) &&
    (live || (run.canResume && run.phase === 'completed' &&
      !!run.threadId && run.threadId === run.evidence?.threadId));
  const showComposer = !directOpenCode && !reviewOnlyWorktree &&
    (effectiveCanResume || checkingLogin || (live && (!nativeOpenCodeRun || nativeAllowed)));
  const worktreeDiff = review.diffData;

  const inspector = run.worktree ? (
    workbench ? (
      <WorktreeInspectorOverview
        runId={run.runId}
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
        runId={run.runId}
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
          <span className="dtr-sv-dot" role="img" aria-label={phaseLabel(run.phase, t, run.receipt)} data-state={runDotState(run.phase, run.receipt)} />
          <span className="dtr-sv-title" title={run.description}>{run.sessionTitle || run.description}</span>
          <div className="dtr-sv-actions">
            {!live && !reviewOnlyWorktree && readyHandoffAgents.length > 0 && (
              <button
                type="button"
                className="dtr-sv-btn"
                onClick={() => {
                  setHandoffApproval('');
                  setHandoffShareWorktree(false);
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
                onClick={() => {
                  setStopping(true);
                  void cancel().then(ok => {
                    if (!ok) setStopping(false);
                  });
                }}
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
              <p>{[phaseLabel(run.phase, t, run.receipt), agentName, modelSpec, workspace].filter(Boolean).join(' · ')}</p>
              {(parentSessionTitle || run.sessionId) && <p>{t('octopusParentSession')} · {parentSessionTitle || run.sessionId}</p>}
              {account && <p>{t(openCode ? 'routeLegacyBinding' : 'octopusAccount')} · {account}</p>}
              {run.evidence?.approvalPolicy && <p>{t('octopusApproval')}: {executionLabel(run.evidence.approvalPolicy, t)}</p>}
              <RouteEvidence decision={run.routeDecision} t={t} />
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

      {handoffOpen && !live && !reviewOnlyWorktree && (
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
                setHandoffShareWorktree(false);
                setHandoffApproval('');
                setHandoffModel('');
                setHandoffAccount('');
                setHandoffEffort('');
              }}
              options={agentStatuses.map(({ id, label, enabled }) => ({
                disabled: !enabled,
                value: id,
                label: formatLocalAgentLabel(id, label),
              }))}
            />

            <OctopusSelect
              className="dtr-sv-select"
              variant="inline"
              size="sm"
              minMenuWidth={240}
              searchable={handoffOpenCode ? true : 'auto'}
              allGroupsLabel={handoffOpenCode && t('routeAllProviders')}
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
                  label: handoffOpenCode ? m.id : m.label,
                  group: handoffOpenCode && m.id.split('/')[0],
                  detail: handoffOpenCode ? openCodeModelDetail(m,t) : m.label === m.id ? undefined : m.id,
                })),
              ]}
            />

            {(handoffKeys.length > 0 || invalidKey) && <OctopusSelect
              variant="inline" size="sm" aria-label={t('routeLegacyBinding')} aria-invalid={invalidKey}
              value={handoffAccount} onChange={setHandoffAccount} disabled={handoffBusy}
              missingLabel={t('routeStaleBinding')}
              options={[
                {value:'', disabled:requiresKey, label:requiresKey ? t(handoffKeys.length ? 'routeNeedsAccount' : 'routeNoAccount') : t('routeKeylessDefault')},
                ...handoffKeys,
              ]}/>}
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
              disabled={handoffBusy || !handoffTarget || invalidKey}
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
            onRetryFullOutput={retryFullOutput}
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

      {showComposer ? (
        <div className="dtr-sv-composer-shell"><div className="dtr-sv-composer">
          {queuedPrompts.length > 0 && (
            <div className="dtr-sv-queue-strip">
              <div className="dtr-sv-queue-head">
                <span>
                  {run.queuePaused
                    ? t('localAgentsQueuePaused')
                    : t('localAgentsQueueTitle', { count: queuedPrompts.length })}
                </span>
                <div className="dtr-sv-wt-actions" style={{ marginLeft: 0 }}>
                  {run.queuePaused && (
                    <button
                      type="button"
                      className="dtr-sv-btn dtr-sv-btn-primary"
                      onClick={() => { void queueAction({ action: 'resume-queue' }); }}
                    >
                      {t('localAgentsQueueResume')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="dtr-sv-btn"
                    onClick={() => { void queueAction({ action: 'clear' }); }}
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
                  <button
                    type="button"
                    className="dtr-sv-btn"
                    disabled={openCode || steering}
                    onClick={() => { void handleSteerNow(item.prompt, item.id, item.model, item.effort, item.images); }}
                  >
                    {t('localAgentsQueueSteer')}
                  </button>
                  <button
                    type="button"
                    className="dtr-sv-btn dtr-sv-btn-danger"
                    aria-label={t('localAgentsDiffDeleteNote')}
                    onClick={() => { void queueAction({ action: 'remove', itemId: item.id }); }}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          {(resumeError || draftError) && <div role="alert" className="dtr-sv-wt-msg" data-tone="error">{resumeError || draftError}</div>}

          <div className="dtr-sv-composer-row">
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
                  searchable={openCode ? true : 'auto'}
                  allGroupsLabel={openCode ? t('routeAllProviders') : undefined}
                  searchPlaceholder={t('searchModels')}
                  emptyText={t('noModels')}
                  aria-label={t('localAgentsModelLabel')}
                  value={selectedModel}
                  onChange={next => {
                    setSelectedModel(next);
                    setPaidResume(openCode && run.accountId && currentAgentModels.some(m => m.id === next && isPaidZenModel(m))
                      ? { runId: run.runId, accountId: run.accountId, model: next, turn: run.turns ?? 1 } : undefined);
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
                      label: openCode ? m.id : m.label,
                      group: openCode ? m.id.split('/')[0] : undefined,
                      detail: openCode ? [openCodeModelDetail(m,t,!!run.accountId), isPaidZenModel(m) && run.accountId &&
                        displayAccount(run.accountId, currentAgentStatus?.accounts, t('octopusAccount'))].filter(Boolean).join(' · ')
                        : m.label === m.id ? undefined : m.id,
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
              {live && !draft.trim() && images.length === 0 ? <button type="button" className="dtr-sv-btn dtr-sv-btn-danger" disabled={stopping || !run.canCancel} onClick={() => { setStopping(true); void cancel().then(ok => { if (!ok) setStopping(false); }); }}>{t('localAgentsStop')}</button> : live ? (
                <div className="dtr-sv-send-actions">
                  <button aria-label={sending ? t('localAgentsResumeSending') : t('localAgentsQueueAdd')} title={sending ? t('localAgentsResumeSending') : t('localAgentsQueueAdd')}
                    type="button"
                    className="dtr-sv-btn dtr-sv-btn-primary"
                    disabled={checkingLogin || sending || steering || readingImages || (!draft.trim() && !images.length)}
                    onClick={() => { void handleSendFollowUp(); }}
                  >
                    <span className="dtr-send-label">{sending ? t('localAgentsResumeSending') : t('localAgentsQueueAdd')}</span><SendArrow/>
                  </button>
                  <button
                    type="button"
                    className="dtr-sv-btn"
                    aria-label={steering ? t('localAgentsQueueSteering') : t('localAgentsQueueSteer')}
                    title={openCode ? (t('language') === 'zh'
                      ? '在本轮下一次模型调用前补充文字。若本轮已结束，不会自动重发。'
                      : 'Send text before the next model call in this turn. No automatic retry if the turn ends.') : t('localAgentsQueueSteer')}
                    disabled={!canSteer || sending || steering || readingImages || (!draft.trim() && !images.length)}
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
                  disabled={checkingLogin || sending || readingImages || (!draft.trim() && !images.length)}
                  onClick={() => { void handleSendFollowUp(); }}
                >
                  <span className="dtr-send-label">{sending ? t('localAgentsResumeSending') : t('localAgentsResumeSend')}</span><SendArrow/>
                </button>
              )}
            </div>
          </div>
        </div></div>
      ) : (
        <div className="dtr-sv-footer">
          {run.telemetry && <SessionMetrics telemetry={run.telemetry} zh={zh} />}
          <span>
            {live
              ? t('localAgentsFooterRunning', { agent: agentName })
              : run.receipt ? `${phaseLabel(run.phase, t, run.receipt)} · ${formatRunDuration(elapsedMs)}`
              : run.phase === 'completed'
                ? t('localAgentsFooterCompleted', { duration: formatRunDuration(elapsedMs) })
                : run.phase === 'killed'
                  ? t('localAgentsFooterKilled')
                  : t('localAgentsFooterFailed')}
            {directOpenCode && ' · ' + t('ocDirectEnd')}
            {nativeOpenCodeRun && !reviewOnlyWorktree && !live && !effectiveCanResume && ' · ' + t('ocNativeNoResume')}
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
