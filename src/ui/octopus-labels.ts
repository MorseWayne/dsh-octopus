import { isLocalAgentRunLive, pendingPublication, type LocalAgentRunSnapshot, type LocalAgentRunPhase } from '../core/local-agent-runs.ts';
import { manualMember } from './worktree-state.ts';
import type { Translate } from './settings-copy.ts';

const zhTokens: Record<string, string> = {
  new_thread: '新会话', resume_native: '原生续聊', resume_replay: '上下文续跑',
  worktree: '隔离分支', 'read-only': '只读', 'workspace-write': '直接写入',
  auto: '自动策略', review: '仅文件操作', 'file-only': '仅文件操作',
};
const enTokens: Record<string, string> = {
  new_thread: 'New session', resume_native: 'Native continuation', resume_replay: 'Context continuation',
  worktree: 'Isolated branch', 'read-only': 'Read-only', 'workspace-write': 'Direct write',
  auto: 'Automatic', review: 'Files only', 'file-only': 'Files only',
};
export function executionLabel(value: string | undefined, t: Translate): string {
  if (!value) return '';
  const labels = t('language') === 'zh' ? zhTokens : enTokens;
  return value.replace(/\b(?:new_thread|resume_native|resume_replay|worktree|read-only|workspace-write|auto|review|file-only)\b/g, token => labels[token] ?? token);
}
// Tool results may be legacy JSON. Don't infer a delivery when there was no receipt.
export function receiptLabel(receipt: unknown, t: Translate): string | undefined {
  if (typeof receipt !== 'object' || !receipt) return;
  const { delivery, acceptance, workerOutcome } = receipt as Record<string, unknown>;
  switch (delivery) {
    case 'answer': return t('receiptAnswer');
    case 'missing': return t('receiptMissing');
    case 'invalid_report': return t('receiptInvalid');
    case 'report': return t(acceptance === 'pending_review' ? 'receiptPending' : workerOutcome === 'blocked' ? 'receiptBlocked' : 'receiptPartial');
  }
}
export function phaseLabel(phase: LocalAgentRunPhase, t: Translate, receipt?: unknown): string {
  if (phase !== 'killed') {
    const label = receiptLabel(receipt, t);
    if (label) return label;
  }
  return t(phase === 'completed' ? 'localAgentsPhaseCompleted' : phase === 'failed' ? 'localAgentsPhaseFailed' : phase === 'killed' ? 'octopusStopped' : 'octopusRunning');
}

export const routeMethods = {
  'scenario-primary': 'dispatchPrimary',
  'scenario-fallback': 'dispatchFallback',
  'requested-once': 'dispatchPinned',
  'exception-category': 'dispatchCategoryRule',
  'exception-agent': 'dispatchAgentRule',
  'auto-ranked': 'dispatchRanked',
  'fallback-default': 'dispatchDefault',
} as const;

export function runDotState(phase: LocalAgentRunPhase | undefined, receipt?: unknown) {
  if (phase === 'killed') return 'warning';
  if (phase === 'failed') return 'error';
  if (phase !== 'completed') return 'ongoing';
  const delivery = (receipt as { delivery?: unknown } | undefined)?.delivery;
  if (delivery === 'missing' || delivery === 'invalid_report') return 'error';
  return delivery === 'report' ? 'warning' : 'done';
}

// Snapshot projection only. Eligibility for a write is always checked separately.
export function taskState(run: LocalAgentRunSnapshot, t: Translate) {
  const state = (label: string, status: 'attention' | 'inactive' | 'waiting' | 'running' | 'failed' | 'canceled' | 'done') => ({
    label, status, tone: status === 'running' ? 'ongoing' : status === 'failed' ? 'error'
      : status === 'done' ? 'done' : status === 'inactive' ? 'inactive' : 'warning',
  } as const);
  const { worktree, receipt } = run;
  if (worktree?.handedOffToRunId || worktree?.status === 'handed_off') return state(t('taskTransferred'), 'inactive');
  if (run.returnedFromRunId) return state(t('taskReturned'), 'attention');
  if (worktree && pendingPublication(worktree)) return state(t('taskPublishing'), 'attention');
  if (isLocalAgentRunLive(run.phase)) return state(t(run.cancelRequested ? 'localAgentsStopping'
    : run.phase === 'selecting' ? 'taskSelecting' : run.phase === 'reviewing' ? 'taskChecking' : 'octopusRunning'), 'running');
  if (run.phase === 'failed') return state(t('localAgentsPhaseFailed'), 'failed');
  if (run.phase === 'killed') return state(t('octopusStopped'), 'canceled');
  if (run.pendingQuestion) return state(t('taskQuestion'), 'waiting');
  if (run.queuePaused && run.queuedPrompts?.length) return state(t('taskPaused'), 'waiting');
  if (receipt?.policyDenials) return state(t('taskDenied'), 'waiting');
  if (receipt?.acceptance === 'incomplete' || receipt?.delivery === 'missing' || receipt?.delivery === 'invalid_report')
    return state(t('taskIncomplete'), 'waiting');
  if (!receipt) return state(t('octopusUnknown'), 'inactive');
  if (run.worktree?.reconcileState !== 'empty' && manualMember(run)) return state(t('taskReview'), 'attention');
  return state(t('taskAnswered'), 'done');
}
