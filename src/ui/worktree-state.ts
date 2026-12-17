import {
  hasPublicationJournal, isLocalAgentRunLive, pendingPublication,
  type LocalAgentRunSnapshot as Run, type LocalAgentWorktreeInfo as Tree,
} from '../core/local-agent-runs.ts';
import type { ManualMember } from '../core/manual-merge.ts';
import type { Translate } from './settings-copy.ts';

export function isOpenCodeEditWorktree(tree?: Tree): tree is Tree & { openCodeEdit: NonNullable<Tree['openCodeEdit']> } {
  return !!tree?.openCodeEdit;
}

export function hasReviewOnlyWorktree(run: Run): run is Run & { worktree: Tree } {
  return !isLocalAgentRunLive(run.phase) && run.worktree?.status === 'active' && isOpenCodeEditWorktree(run.worktree);
}

export function hasPendingWorktree(run: Run): run is Run & { worktree: Tree } {
  const w = run.worktree;
  return !!w && w.status === 'active' && !w.openCodeEdit && !run.sessionArchived && !isLocalAgentRunLive(run.phase) &&
    !w.mergeCommit && !w.acknowledgedWithoutProof && w.agentMerge?.status !== 'merged';
}

export const isRunPendingMerge = hasPendingWorktree;

export type ManualMergeBlockReason =
  | 'killed'
  | 'failed'
  | 'incomplete'
  | 'policy_denials'
  | 'queued_prompts'
  | 'write_boundary'
  | 'invalid_receipt'
  | 'publication_pending'
  | 'worktree_state'
  | 'ineligible';

/**
 * Explains why a pending worktree cannot be manually merged.
 * Returns undefined when the run is not a pending worktree or is eligible for manual merge.
 */
export function manualMergeBlockReason(run: Run): ManualMergeBlockReason | undefined {
  if (!hasPendingWorktree(run) || manualMember(run)) return undefined;
  if (run.phase === 'killed') return 'killed';
  if (run.phase === 'failed') return 'failed';
  if (run.phase !== 'completed') return 'incomplete';
  if (run.queuedPrompts?.length) return 'queued_prompts';
  if (run.receipt?.policyDenials) return 'policy_denials';
  if (run.readOnly !== false || (run.evidence && run.evidence.writeBoundary !== 'worktree')) return 'write_boundary';
  if (run.receipt?.source !== 'worker' || !['answer', 'report'].includes(run.receipt.delivery)) return 'invalid_receipt';
  const w = run.worktree, prior = w.agentMerge;
  if (hasPublicationJournal(w) || pendingPublication(w)) return 'publication_pending';
  if (w.handedOffToRunId || w.directoryRemovedAt || w.mergedAt || w.mergedVia ||
      w.mergedSourceCommit || w.discardedAt || prior?.verified || prior?.cleanup === 'removed' ||
      (prior && (prior.turn !== run.turns || (prior.outcome && !['blocked', 'conflict', 'diverged', 'skipped'].includes(prior.outcome))))) {
    return 'worktree_state';
  }
  return 'ineligible';
}

export function manualMergeBlockCopy(
  reason: ManualMergeBlockReason,
  run: Run,
  t: Translate,
): { label: string; title: string; tone: 'warn' | 'muted' } {
  switch (reason) {
    case 'killed':
      return { label: t('wtMergeBlockedKilled'), title: t('wtMergeBlockedKilledHint'), tone: 'warn' };
    case 'failed':
      return { label: t('wtMergeBlockedFailed'), title: t('wtMergeBlockedFailedHint'), tone: 'warn' };
    case 'policy_denials':
      return {
        label: t('wtMergeBlockedPolicy'),
        title: t('wtMergeBlockedPolicyHint', { count: run.receipt?.policyDenials ?? 1 }),
        tone: 'warn',
      };
    case 'queued_prompts':
      return { label: t('wtMergeBlockedQueued'), title: t('wtMergeBlockedQueuedHint'), tone: 'muted' };
    case 'invalid_receipt':
      return { label: t('wtMergeBlockedReceipt'), title: t('wtMergeBlockedReceiptHint'), tone: 'muted' };
    case 'write_boundary':
      return { label: t('wtMergeBlockedBoundary'), title: t('wtMergeBlockedBoundaryHint'), tone: 'muted' };
    case 'publication_pending':
      return { label: t('wtMergeBlockedPublication'), title: t('wtMergeBlockedPublicationHint'), tone: 'warn' };
    case 'worktree_state':
      return { label: t('wtMergeBlockedState'), title: t('wtMergeBlockedStateHint'), tone: 'muted' };
    case 'incomplete':
    case 'ineligible':
    default:
      return { label: t('wtMergeBlockedGeneric'), title: t('wtMergeBlockedGenericHint'), tone: 'muted' };
  }
}

// Only a preliminary filter. Ownership, repository identity and permissions come from targets.
export function manualMember(run: Run): ManualMember | undefined {
  if (!hasPendingWorktree(run) || run.phase !== 'completed' || run.readOnly !== false || !run.sessionId?.trim() ||
      !run.turns || !Number.isSafeInteger(run.turns) || run.turns < 1 || run.queuedPrompts?.length ||
      run.receipt?.source !== 'worker' || run.receipt.policyDenials || !['answer', 'report'].includes(run.receipt.delivery) ||
      (run.evidence && run.evidence.writeBoundary !== 'worktree')) return;
  const w = run.worktree, prior = w.agentMerge;
  if (!w.directoryIdentity || w.handedOffToRunId || w.directoryRemovedAt || w.mergedAt || w.mergedVia ||
      w.mergedSourceCommit || w.discardedAt || hasPublicationJournal(w) || prior?.verified || prior?.cleanup === 'removed' ||
      (prior && (prior.turn !== run.turns || (prior.outcome && !['blocked','conflict','diverged','skipped'].includes(prior.outcome))))) return;
  return { runId: run.runId, sessionId: run.sessionId, turn: run.turns };
}

export function sameReviewTree(a: Tree | undefined, b: Tree | undefined) {
  return !!a?.directoryIdentity && !!b && a.directoryIdentity === b.directoryIdentity &&
    a.path === b.path && a.repoRoot === b.repoRoot && a.branch === b.branch && a.status === b.status &&
    a.baseCommit === b.baseCommit && a.baselineCommit === b.baselineCommit && a.baseBranch === b.baseBranch &&
    a.openCodeNative === b.openCodeNative && !a.openCodeEdit && !b.openCodeEdit;
}

export function revision(run: Run) {
  const w = run.worktree;
  return JSON.stringify([manualMember(run), run.updatedAt, w?.status, w?.branch, w?.repoRoot, w?.path, w?.directoryIdentity, w?.baseBranch, w?.openCodeNative,
    w?.baseCommit, w?.baselineCommit, w?.agentMerge?.batchId, w?.agentMerge?.snapshot, run.evidence?.changedFiles]);
}

export function historySummary(tree: Tree | undefined, t: Translate) {
  if (!tree || tree.openCodeEdit) return;
  const r = tree.agentMerge;
  if (!r && tree.status !== 'merged' && !tree.acknowledgedWithoutProof) return;
  const badge = r?.revertedBy ? t('mmReverted')
    : r?.outcome === 'ai_covered' ? t('mmCovered')
    : tree.acknowledgedWithoutProof || r?.outcome === 'acknowledged' ? t('mmAcknowledged')
    : pendingPublication(tree) ? t('mmPending')
    : r?.reason === 'review_interrupted' ? t('mmInterrupted')
    : tree.status !== 'merged' ? t('mmPrevious')
    : tree.mergedVia === 'external' ? t('wtMergedExternal')
    : tree.mergedVia === 'agent' ? t('wtMergedAgent') : t('localAgentsWorktreeMerged');
  const detail = [r?.targetBranch, (tree.mergeCommit ?? r?.commit ?? r?.plannedCommit)?.slice(0, 12),
    r?.cleanup === 'partial' ? t('mmPartialCleanup') : tree.directoryRemovedAt || r?.cleanup === 'removed' ? t('wtCleaned') : tree.status === 'merged' ? t('mmRetained') : ''].filter(Boolean).join(' · ');
  return { badge, detail, status: pendingPublication(tree) ? 'needs_attention' : tree.status };
}

const actions = new Map<string, 'merge' | 'discard'>();
const listeners = new Set<() => void>();
export function subscribeWorktreeAction(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function getActiveWorktreeAction(id: string) { return actions.get(id); }
export function tryAcquireWorktreeAction(id: string, action: 'merge' | 'discard') {
  if (!id || actions.has(id)) return false;
  actions.set(id, action);
  listeners.forEach(f => f());
  return true;
}
export function releaseWorktreeAction(id: string) {
  if (actions.delete(id)) listeners.forEach(f => f());
}
