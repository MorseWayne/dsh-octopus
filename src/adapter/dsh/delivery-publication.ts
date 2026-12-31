import { isDeepStrictEqual } from 'node:util';
import { deliveryBatches, deliveryMember, matchesVerification, verificationReported, type DeliveryBatch, type DeliveryRequest } from '../../core/delivery.ts';
import type { VerificationCleanup } from '../../core/manual-merge.ts';
import { hasCheckoutBackups, isMergeOid, pendingPublication } from '../../core/local-agent-runs.ts';
import type { ManualHost } from './manual-merge.ts';
import { commonGitDirectory, readCombinedPatch, removeVerificationCheckout, CleanupIncomplete } from './local-agent-worktree.ts';
import { verifyPublishedPlan } from './checkout-sync.ts';

function checkBatch(host: ManualHost, batch: DeliveryBatch) {
  host.signal.throwIfAborted();
  for (const source of batch.members) {
    const current = host.tracker.get(source.runId, false);
    const receipt = source.worktree!.agentMerge!;
    if (!current || current.sessionArchived || current.sessionId !== batch.sessionId || current.turns !== source.turns ||
        !isDeepStrictEqual(current.worktree, source.worktree) ||
        !isDeepStrictEqual(receipt.manual?.delivery, batch.delivery) ||
        !isDeepStrictEqual(host.tracker.turnResult(source.runId, source.turns!)?.agentMerge, receipt))
      throw new Error('receipt_changed');
    host.tracker.assertRunPersisted(source.runId);
  }
}

export async function deliveryDiff(host: ManualHost, input: Extract<DeliveryRequest, { action: 'diff' }>) {
  const batch = deliveryBatches(host.tracker.list(input.sessionId)).find(b => b.batchId === input.batchId);
  if (!batch || input.members.length !== batch.members.length ||
      !batch.members.every(r => input.members.some(m => m.runId === r.runId && m.turn === r.turns)))
    throw new Error('selection_stale');
  const first = batch.members[0]!, wt = first.worktree!;
  const scope = await host.authorize(deliveryMember(first), wt);
  const common = await commonGitDirectory(wt.repoRoot);
  const guard = () => {
    checkBatch(host, batch);
    if (scope.createdAt !== wt.agentMerge!.manual!.ownerCreatedAt) throw new Error('target_write_denied');
    scope.check([wt.repoRoot, common]);
  };
  guard();
  const patch = await readCombinedPatch(wt.repoRoot, batch.head, batch.commit);
  guard();
  return { ok: true as const, ...patch };
}

async function release(host: ManualHost, batch: DeliveryBatch, check: VerificationCleanup, allowed: () => boolean, allowDescendant: boolean) {
  const run = host.tracker.get(check.runId, false);
  const w = run?.worktree, source = batch.members[0]!.worktree!;
  const metadata = run?.verification;
  if (!run || !w || !metadata || !isMergeOid(metadata.candidateCommit) || !check.reported ||
      !verificationReported(run) || run.sessionArchived || run.turns !== check.turn || run.turns !== 1 ||
      run.sessionId !== batch.sessionId || run.queuedPrompts?.length || run.readOnly !== false ||
      w.repoRoot !== source.repoRoot || w.handedOffToRunId || w.acknowledgedWithoutProof || w.mergedAt ||
      w.mergeCommit || w.status !== 'active' || w.directoryRemovedAt || pendingPublication(w) || hasCheckoutBackups(w) ||
      !matchesVerification(run, batch.members.map(deliveryMember), batch.delivery.group, batch.targetRef,
        batch.head, batch.delivery.tree, batch.repoId)) throw new Error('verification_unconfirmed');
  const member = deliveryMember(run);
  const common = await commonGitDirectory(w.repoRoot);
  const renew = () => host.authorize(member, w);
  let scope = await renew();
  const guard = () => {
    checkBatch(host, batch);
    if (!allowed()) throw new Error('cleanup_disabled');
    if (scope.createdAt !== source.agentMerge!.manual!.ownerCreatedAt ||
        (scope.createdAt !== undefined && scope.createdAt > run.startedAt)) throw new Error('target_write_denied');
    scope.check([w.repoRoot, common]);
    const current = host.tracker.get(run.runId, false);
    const result = host.tracker.turnResult(run.runId, check.turn);
    if (!current || current.phase !== 'completed' || current.turns !== check.turn || current.sessionArchived ||
        current.queuedPrompts?.length || !isDeepStrictEqual(current.worktree, w) ||
        !isDeepStrictEqual(current.verification, metadata) || !isDeepStrictEqual(result?.receipt, run.receipt) ||
        result?.status !== 'completed' || !result.taskReport || result.taskReport.outcome !== 'completed' ||
        host.tracker.hasOtherWorktreeOwner(run.runId, w) || host.tracker.hasWorktreeReader(run.runId, w.path))
      throw new Error('run_busy');
    host.tracker.assertRunPersisted(run.runId);
  };
  guard();
  const tip = await verifyPublishedPlan(w.repoRoot, source.agentMerge!.checkoutSync!, false, allowDescendant);
  await removeVerificationCheckout(w, host.baseDir, {
    targetRef: batch.targetRef, head: batch.head, tree: batch.delivery.tree,
    commit: batch.commit, tip, candidate: metadata.candidateCommit,
  }, async () => { scope = await renew(); guard(); }, guard, () => {
    const now = Date.now();
    host.tracker.updateWorktree(run.runId, {
      ...w, status: 'discarded', directoryRemovedAt: now, discardedAt: now,
      reconcileState: undefined, reconcileDetail: undefined,
    });
    host.tracker.assertRunPersisted(run.runId);
  });
}

// Called under the same repository lock as publication. Cleanup can fail
// independently, including after the target and source receipts were committed.
export async function cleanupVerifications(host: ManualHost, sessionId: string, batchId: string, commit: string,
    allowed: () => boolean, selected?: ReadonlySet<string>) {
  const batch = deliveryBatches(host.tracker.list(sessionId)).find(b => b.batchId === batchId && b.commit === commit);
  if (!batch?.delivery.checks.length) return;
  const checks: VerificationCleanup[] = [];
  for (const item of batch.delivery.checks) {
    if (item.status !== 'retained' || !item.reported || (selected && !selected.has(item.runId))) { checks.push(item); continue; }
    try {
      await release(host, batch, item, allowed, !!selected);
      const { reason: _reason, ...record } = item;
      checks.push({ ...record, status: 'removed' });
    } catch (error) {
      const reason = error instanceof Error && /^[a-z_]+$/.test(error.message) ? error.message : 'cleanup_unconfirmed';
      checks.push({ ...item, status: error instanceof CleanupIncomplete ? 'partial' : 'retained', reason });
    }
  }
  if (!isDeepStrictEqual(checks, batch.delivery.checks)) {
    try {
      checkBatch(host, batch);
      host.tracker.updateWorktrees(batch.members.map(r => {
        const w = r.worktree!, receipt = w.agentMerge!;
        return { runId: r.runId, worktree: { ...w, agentMerge: { ...receipt,
          manual: { ...receipt.manual!, delivery: { ...batch.delivery, checks } } } } };
      }));
      for (const r of batch.members) host.tracker.assertRunPersisted(r.runId);
    } catch { return checks.map(c => ({ ...c, status: 'partial' as const, reason: 'cleanup_receipt_pending' })); }
  }
  return checks;
}
