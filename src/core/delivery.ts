import { isMergeOid, isLocalAgentRunLive, pendingPublication, type LocalAgentRunSnapshot as Run } from './local-agent-runs.ts';
import type { ManualMember, PublishedDelivery } from './manual-merge.ts';

export const DELIVERY_PATH = 'api/octopus/runs/delivery';

export type DeliveryRequest = { sessionId: string; members: { runId: string; turn: number }[] } & (
  | { action: 'group'; title: string }
  | { action: 'diff'; batchId: string }
  | { action: 'coordinate'; targetRef?: string | undefined }
  | { action: 'verify'; targetRef: string; head: string; tree: string }
);

export type DeliveryResponse = { ok: true; runId?: string; diff?: string; diffOmitted?: boolean } | { ok: false; error: string };

export function deliveryOpen(run: Run) {
  if (!run.deliveryGroup || run.verification || run.sessionArchived) return false;
  return run.worktree ? run.worktree.status === 'active' || pendingPublication(run.worktree)
    : isLocalAgentRunLive(run.phase) || run.phase !== 'completed';
}

export function deliveryStatus(r: Run) {
  if (isLocalAgentRunLive(r.phase)) return 'live';
  if (r.queuedPrompts?.length || (r.worktree && pendingPublication(r.worktree))) return 'busy';
  if (r.returnedFromRunId || r.phase === 'killed' || r.phase === 'failed') return 'interrupted';
  if (r.pendingQuestion || r.receipt?.acceptance === 'incomplete' || r.receipt?.policyDenials ||
      r.receipt?.source !== 'worker' || r.worktree?.status !== 'active') return 'blocked';
  return r.worktree.reconcileState === 'empty' ? 'empty' : 'review';
}

export function deliveryMember(r: Run): ManualMember {
  return { sessionId: r.sessionId!, runId: r.runId, turn: r.turns! };
}

export function verificationReported(run: Run) {
  return run.phase === 'completed' && run.receipt?.source === 'worker' && run.receipt.delivery === 'report' &&
    run.receipt.workerOutcome === 'completed' && run.receipt.acceptance === 'pending_review' &&
    !run.receipt.policyDenials && run.evidence?.changedFiles?.length === 0 && !run.evidence.changedFilesTruncated;
}

// Matching a name or just one shared task cannot attribute a verification.
export function matchesVerification(run: Run, members: readonly ManualMember[], group: string,
    ref: string, head: string, tree: string, repoId?: string) {
  const v = run.verification;
  return !!v && v.group === group && v.targetRef === ref && v.head === head && v.tree === tree &&
    (!repoId || repoId === v.repoId) && v.sources.length === members.length &&
    v.sourceTurns?.length === members.length && new Set(v.sources).size === members.length &&
    members.every(m => m.sessionId === run.sessionId && v.sourceTurns?.[v.sources.indexOf(m.runId)] === m.turn);
}

export type DeliveryBatch = {
  batchId: string; sessionId: string; repoId: string; targetRef: string; head: string;
  commit: string; delivery: PublishedDelivery; members: Run[]; removed: number; at: number;
};

/** A full, confirmed local batch is the boundary shared by history and the coordinator. */
export function deliveryBatches(runs: readonly Run[]): DeliveryBatch[] {
  const groups = new Map<string, Run[]>();
  for (const r of runs) {
    const w = r.worktree, m = w?.agentMerge, proof = m?.manual;
    if (!r.sessionId || r.sessionArchived || !w || w.status !== 'merged' || pendingPublication(w) ||
        !proof?.delivery || proof.runId !== r.runId || proof.turn !== r.turns || proof.sessionId !== r.sessionId ||
        !m?.verified || m.status !== 'merged' || m.stage !== 'complete' || m.revertedBy || m.plannedRevert ||
        m.outcome !== 'newly_merged' || !m.batchId || !isMergeOid(m.commit) || m.commit !== w.mergeCommit ||
        m.plannedCommit !== m.commit || !isMergeOid(m.checkoutSync?.head) || m.checkoutSync?.commit !== m.commit ||
        !isMergeOid(proof.delivery.tree) || !Array.isArray(proof.delivery.checks)) continue;
    const id = JSON.stringify([r.sessionId, proof.repoId, m.batchId]);
    const group = groups.get(id) ?? [];
    group.push(r);
    groups.set(id, group);
  }
  const result: DeliveryBatch[] = [];
  for (const members of groups.values()) {
    const first = members[0]!, receipt = first.worktree!.agentMerge!, proof = receipt.manual!;
    if (members.length !== proof.memberCount || members.some(r => {
      const m = r.worktree!.agentMerge!;
      return m.commit !== receipt.commit || m.manual?.memberCount !== members.length ||
        m.manual.targetRef !== proof.targetRef || m.checkoutSync?.head !== receipt.checkoutSync?.head ||
        m.manual.delivery?.group !== proof.delivery!.group || m.manual.delivery.tree !== proof.delivery!.tree;
    })) continue;
    result.push({ batchId: receipt.batchId!, sessionId: first.sessionId!, repoId: proof.repoId,
      targetRef: proof.targetRef, head: receipt.checkoutSync!.head, commit: receipt.commit!, delivery: proof.delivery!,
      members, at: first.worktree!.mergedAt ?? first.updatedAt,
      removed: members.filter(r => !!r.worktree?.directoryRemovedAt && r.worktree.agentMerge?.cleanup === 'removed').length });
  }
  return result.sort((a,b) => b.at - a.at);
}
