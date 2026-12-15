import { recordedTarget } from './smart-merge-target.ts';
import { realpathSync } from 'node:fs';
import { basename, dirname, sep } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import { isLocalAgentRunLive, type LocalAgentRunSnapshot, type LocalAgentWorktreeInfo,
  type CheckoutSync, type MergeProgress, type SmartMergeDecision, type WorktreeAgentMerge } from '../../core/local-agent-runs.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';
import { commonGitDirectory, revertSmartMerge, isPublishedOnTarget, checkMergeDecision } from './local-agent-worktree.ts';
import { finishCheckoutSync, restoreCheckoutBackups } from './checkout-sync.ts';
import type { FinalCheckOptions } from './final-code-checks.ts';

export const MERGE_POLICY_VERSION = 2;
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;
export interface MergeHost {
  ctx: Context;
  tracker: LocalAgentRunTracker;
  baseDir: string | undefined;
  signal: AbortSignal;
  isRoot(owner: Agent): boolean;
  allowed(runId: string): boolean;
  cleanupAfterMerge(): boolean;
  autoMergeEnabled(): boolean;
  maxRepairs(): number;
  repair(run: LocalAgentRunSnapshot, owner: Agent, prompt: string, receipt: WorktreeAgentMerge,
    checkRepair: () => Promise<void>): Promise<number>;
  finalChecks: FinalCheckOptions;
}

function recordMergeNotice(tracker: LocalAgentRunTracker, runId: string, receipt: WorktreeAgentMerge) {
  let title = 'Integration requires attention';
  if (receipt.stage === 'resolving') title = 'Resolving integration conflict';
  else if (receipt.outcome === 'ai_covered') title = 'Reviewer found task coverage on target';
  else if (receipt.outcome === 'acknowledged') title = 'Integration acknowledged by user';
  else if (receipt.outcome === 'skipped') title = 'Integration skipped by user';
  else if (receipt.status === 'merged') title = 'Local integration verified';
  tracker.upsertTranscript(runId, { id: 'agent-merge-' + receipt.turn, at: Date.now(), kind: 'status', title,
    detail: [receipt.reason, receipt.commit, receipt.reviewer, receipt.snapshot].filter(Boolean).join('\n'),
    tone: receipt.stage === 'complete' || receipt.stage === 'resolving' ? 'info' : 'warning' });
  tracker.assertRunPersisted(runId);
}

export function eligible(run: LocalAgentRunSnapshot) {
  return run.phase === 'completed' && !run.readOnly && !!run.worktree?.directoryIdentity &&
    !run.queuedPrompts?.length && run.receipt?.source === 'worker' && !run.receipt.policyDenials &&
    (run.receipt.delivery === 'answer' || run.receipt.delivery === 'report');
}

export function assertCheckoutOwner(host: MergeHost, runId: string, wt: LocalAgentWorktreeInfo) {
  if (!host.baseDir || dirname(wt.path) !== host.baseDir || wt.branch !== 'octopus/' + basename(wt.path))
    throw new Error('checkout_changed');
  if (host.tracker.list().some(other => other.runId !== runId && other.worktree?.status === 'active' &&
      (other.worktree.path === wt.path || other.worktree.directoryIdentity === wt.directoryIdentity ||
        (other.worktree.repoRoot === wt.repoRoot && other.worktree.branch === wt.branch))))
    throw new Error('checkout_has_another_owner');
}

export function assertWritable(ctx: Context, owner: Agent, paths: string[]) {
  const policy = (owner.ctx ?? ctx).get('sandboxPolicy')?.resolve({ session: owner.session });
  if (policy?.mode === 'danger-full-access') return;
  if (policy?.mode !== 'workspace-write') throw new Error('target_write_denied');
  const roots = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])];
  if (!paths.every(path => roots.some(root => root === realpathSync(root) &&
      (path === root || path.startsWith(root.endsWith(sep) ? root : root + sep))))) throw new Error('target_write_denied');
}

function progress(receipt: WorktreeAgentMerge, step: MergeProgress['step'], reason: string,
  fields: Pick<MergeProgress, 'detail' | 'modelText' | 'checks' | 'files'> = {}) {
  const event: MergeProgress = { at: Date.now(), step, reason, ...fields };
  if (step === 'repair' && receipt.repairRounds) event.round = receipt.repairRounds;
  receipt.progress = [...(receipt.progress ?? []).slice(-95), event];
}

export async function decideSmartMerge(host: MergeHost, request: SmartMergeDecision) {
  const { sessionId, runId, turn, action, decisionToken, batchId } = request;
  const { tracker } = host;
  const stale = { ok: false as const, error: 'decision_stale' };
  const run = tracker.get(runId);
  const wt = run?.worktree;
  const prior = wt?.agentMerge;
  if (!run || run.sessionId !== sessionId || !wt || !prior || !decisionToken || prior.batchId !== batchId)
    return stale;
  const reply = (receipt: WorktreeAgentMerge) => ({ ok: true as const, item: { ...receipt, runId } });
  const owner = host.ctx.agents?.get(SessionId(sessionId));
  if (!owner || owner.session.id !== sessionId || !host.isRoot(owner)) return { ok: false as const, error: 'owner_unavailable' };
  tracker.assertRunPersisted(runId);
  if (action === 'resolve') return { ok: false as const, error: 'unsupported_action' };
  if (prior.turn !== turn || (run.turns ?? 1) !== turn || prior.decisionToken !== decisionToken) return stale;
  if (action === 'revert' || action === 'restore_backups') {
    if (prior.outcome !== 'newly_merged' || !prior.commit || wt.status !== 'merged' || wt.mergeCommit !== prior.commit) return stale;
    const target = recordedTarget(prior);
    if (prior.revertedBy) return action === 'revert' ? reply(prior) : stale;
    const authorize = (common: string) => {
      host.signal.throwIfAborted();
      const live = tracker.get(runId, false)?.worktree;
      if (!live || live.repoRoot !== wt.repoRoot || live.mergeCommit !== prior.commit ||
          !live.agentMerge || recordedTarget(live.agentMerge) !== target || live.agentMerge.decisionToken !== decisionToken ||
          host.ctx.agents.get(SessionId(sessionId)) !== owner || !host.isRoot(owner) || !host.allowed(runId))
        throw new Error('decision_stale');
      assertWritable(host.ctx, owner, [wt.repoRoot, common]);
    };
    if (action === 'restore_backups') {
      if (prior.backupsRestored) return reply(prior);
      if (!prior.checkoutSync?.files.some(f => f.result === 'merged' && f.before) || prior.stage !== 'complete' || prior.revertSync) return stale;
      const common = await commonGitDirectory(wt.repoRoot);
      await restoreCheckoutBackups(wt.repoRoot, prior.checkoutSync, path => {
        authorize(common);
        assertWritable(host.ctx, owner, [path]);
      });
      return save({ ...prior, backupsRestored: true });
    }
    let sync = prior.revertSync;
    const hooks = { authorizeCheckout: (path: string) => assertWritable(host.ctx, owner, [path]),
      record(plan: CheckoutSync) {
        sync = plan;
        save({ ...prior, stage: 'syncing_checkout', plannedRevert: plan.commit, revertSync: plan });
      } };
    let revertedBy;
    try {
      if (sync) {
        const common = await commonGitDirectory(wt.repoRoot);
        await finishCheckoutSync(wt.repoRoot, sync, () => authorize(common), hooks.authorizeCheckout);
        revertedBy = sync.commit;
      } else if (prior.plannedRevert && await isPublishedOnTarget(wt.repoRoot, target, prior.plannedRevert)) {
        revertedBy = prior.plannedRevert;
      } else {
        revertedBy = await revertSmartMerge(wt.repoRoot, target, prior.commit, authorize, () => {}, hooks);
      }
    } catch (error) {
      let reason = error instanceof Error ? error.message : String(error);
      if (reason === 'receipt_persistence_failed') throw error;
      const transient = reason === 'git_lock_busy' || reason === 'git_operation_in_progress';
      const firstWaitAt = prior.retryWhenIdle ? prior.firstWaitAt ?? Date.now() : Date.now();
      if (transient && Date.now() - firstWaitAt >= MAX_WAIT_MS) reason = 'waiting_timeout';
      const waiting = transient && reason !== 'waiting_timeout';
      const receipt: WorktreeAgentMerge = { ...prior, reason, stage: waiting ? 'syncing_checkout' : 'complete',
        ...(sync && { revertSync: sync, plannedRevert: sync.commit }), retryWhenIdle: waiting, firstWaitAt };
      progress(receipt, waiting ? 'waiting' : 'exception', reason);
      save(receipt);
      return { ok: false as const, error: reason };
    }
    const receipt: WorktreeAgentMerge = { ...prior, stage: 'complete', revertedBy, ...(sync && { revertSync: sync, plannedRevert: sync.commit }) };
    delete receipt.retryWhenIdle;
    delete receipt.firstWaitAt;
    if (sync) progress(receipt, 'sync', 'syncing_checkout', { files: sync.files.map(({ path, result }) => ({ path, result })) });
    progress(receipt, 'reverted', 'reverted_by_user', { detail: revertedBy });
    return save(receipt);
  }
  if ((action === 'acknowledge' && prior.outcome === 'acknowledged') || (action === 'skip' && prior.outcome === 'skipped'))
    return reply(prior);
  if (wt.status !== 'active' || isLocalAgentRunLive(run.phase) || prior.stage !== 'awaiting_decision' || (action === 'acknowledge' && prior.outcome !== 'diverged'))
    return stale;

  let common: string | undefined;
  function authorize(expectedTurn: number) {
    host.signal.throwIfAborted();
    const live = tracker.get(runId, false);
    const tree = live?.worktree;
    if (host.ctx.agents.get(SessionId(sessionId)) !== owner || !host.isRoot(owner!) || !host.allowed(runId) ||
        live?.sessionId !== sessionId || (live.turns ?? 1) !== expectedTurn || live.queuedPrompts?.length ||
        !tree || tree.status !== 'active' || tree.path !== wt!.path || tree.directoryIdentity !== wt!.directoryIdentity ||
        tree.repoRoot !== wt!.repoRoot || tree.branch !== wt!.branch || tree.baseBranch !== wt!.baseBranch ||
        tree.baseCommit !== wt!.baseCommit || tree.baselineCommit !== wt!.baselineCommit || tree.agentMerge?.batchId !== batchId || tree.agentMerge.targetBranch !== prior!.targetBranch)
      throw new Error('decision_stale');
    if (prior!.outcome === 'conflict' || prior!.outcome === 'diverged') {
      assertCheckoutOwner(host, runId, wt!);
      assertWritable(host.ctx, owner!, [wt!.repoRoot, ...(common ? [common] : [])]);
    }
    tracker.assertRunPersisted(runId);
  }
  function save(receipt: WorktreeAgentMerge, tree = wt!) {
    tracker.updateWorktree(runId, { ...tree, agentMerge: receipt });
    tracker.assertRunPersisted(runId);
    recordMergeNotice(tracker, runId, receipt);
    return reply(receipt);
  }
  try {
    authorize(turn);
    if (prior.outcome === 'conflict' || prior.outcome === 'diverged') {
      const decision = await checkMergeDecision(wt, prior.snapshot!);
      if (decision.outcome !== prior.outcome) return stale;
      common = decision.common;
      authorize(turn);
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'receipt_persistence_failed') throw err;
    return stale;
  }
  const { suggestedAction: _suggestion, ...decided } = prior;
  if (action === 'skip') return save({ ...decided, outcome: 'skipped', actor: 'user', reason: 'user_skipped', stage: 'complete', cleanup: 'retained' });
  if (action === 'acknowledge') return save({ ...decided, verified: false, status: 'merged', outcome: 'acknowledged', actor: 'user', reason: 'user_acknowledged',
    stage: 'complete', cleanup: 'retained' }, { ...wt, status: 'merged', acknowledgedWithoutProof: true, mergedAt: Date.now() });

  return { ok: false as const, error: 'unsupported_action' };
}
