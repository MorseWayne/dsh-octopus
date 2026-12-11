import { randomUUID, randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, dirname, posix, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import { isLocalAgentRunLive, type LocalAgentRunSnapshot, type LocalAgentWorktreeInfo,
  type CheckoutSync, type MergeProgress, type SmartMergeDecision, type SmartMergeItem, type WorktreeAgentMerge } from '../../core/local-agent-runs.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';
import { commonGitDirectory, syncedBaselinePaths, applySmartMerge, prepareSmartMerge, verifyFinalCode, revertSmartMerge, isPublishedOnMain, MergeDecisionRequired, checkMergeDecision, refreshSiblingDecision,
  removeIntegratedWorktree, prepareCoverage, retainCoveredWorktree, preparePinnedResolution, verifyPreparedResolution, verifyResolutionPlan, type PinnedResolution } from './local-agent-worktree.ts';
import { assessCoverage, coverageTask, mergeReviewInput, reviewMergeBatch, type MergeReviewInput, type MergeVerdict } from './reviewed-dispatch.ts';

import { checkMainAvailable, finishCheckoutSync, restoreCheckoutBackups } from './checkout-sync.ts';
import type { FinalCheckOptions } from './final-code-checks.ts';

export const MERGE_POLICY_VERSION = 2;
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;
export function needsPolicyReview(receipt: WorktreeAgentMerge) {
  return (receipt.policyVersion ?? 0) < MERGE_POLICY_VERSION && receipt.status !== 'merged' && receipt.outcome !== 'skipped';
}

export interface MergeHost {
  ctx: Context;
  tracker: LocalAgentRunTracker;
  baseDir: string | undefined;
  signal: AbortSignal;
  isRoot(owner: Agent): boolean;
  allowed(runId: string): boolean;
  automatic: boolean;
  background: boolean;
  cleanupAfterMerge(): boolean;
  maxRepairs(): number;
  repair(run: LocalAgentRunSnapshot, owner: Agent, prompt: string, receipt: WorktreeAgentMerge): Promise<void>;
  finalChecks: FinalCheckOptions;
  assertReviewer(provider: string): void;
  resolver(run: LocalAgentRunSnapshot, owner: Agent, fragmentOnly: boolean): {
    /** A fragment-only proposal is not a new local worker turn. */
    sameTurn?: boolean;
    allowed(): boolean;
    execute(copy: PinnedResolution, authorize: () => void): Promise<void>;
  };
}

interface Candidate {
  run: LocalAgentRunSnapshot;
  wt: LocalAgentWorktreeInfo;
  turn: number;
  receipt: WorktreeAgentMerge;
  plan?: Awaited<ReturnType<typeof prepareSmartMerge>>;
  input?: MergeReviewInput;
  verified?: Awaited<ReturnType<typeof verifyFinalCode>>;
  decision?: MergeDecisionRequired;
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

function eligible(run: LocalAgentRunSnapshot) {
  return run.phase === 'completed' && !run.readOnly && !!run.worktree?.directoryIdentity &&
    !run.queuedPrompts?.length && run.receipt?.source === 'worker' && !run.receipt.policyDenials &&
    (run.receipt.delivery === 'answer' || run.receipt.delivery === 'report');
}

function assertCheckoutOwner(host: MergeHost, runId: string, wt: LocalAgentWorktreeInfo) {
  if (!host.baseDir || dirname(wt.path) !== host.baseDir || wt.branch !== 'octopus/' + basename(wt.path))
    throw new Error('checkout_changed');
  if (host.tracker.list().some(other => other.runId !== runId && other.worktree?.status === 'active' &&
      (other.worktree.path === wt.path || other.worktree.directoryIdentity === wt.directoryIdentity ||
        (other.worktree.repoRoot === wt.repoRoot && other.worktree.branch === wt.branch))))
    throw new Error('checkout_has_another_owner');
}

function assertWritable(ctx: Context, owner: Agent, paths: string[]) {
  const policy = (owner.ctx ?? ctx).get('sandboxPolicy')?.resolve({ session: owner.session });
  if (policy?.mode === 'danger-full-access') return;
  if (policy?.mode !== 'workspace-write') throw new Error('target_write_denied');
  const roots = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])];
  if (!paths.every(path => roots.some(root => root === realpathSync(root) &&
      (path === root || path.startsWith(root.endsWith(sep) ? root : root + sep))))) throw new Error('target_write_denied');
}

function retryableHostReason(reason?: string) {
  return ['owner_unavailable', 'owner_model_unavailable', 'review_route_changed', 'run_changed',
    'task_context_changed', 'worker_git_operation_in_progress'].includes(reason ?? '');
}

// A manual click restarts items that stopped on a host-side error (for example a
// reviewer route that was rejected before any review happened). Reviewer verdicts,
// conflicts and deliberate stops keep their existing handling.
const DELIBERATE_STOPS = ['run_ineligible', 'review_interrupted', 'coverage_uncertain', 'final_check_regression',
  'diff_check_failed', 'unresolved_markers', 'recovered_commit'];
function hostFailure(receipt: WorktreeAgentMerge) {
  return receipt.stage === 'awaiting_decision' && receipt.status === 'needs_attention' && receipt.actor === 'host' &&
    receipt.outcome === 'blocked' && !receipt.snapshot && !receipt.checkoutSync && !!receipt.reason &&
    !DELIBERATE_STOPS.includes(receipt.reason) && !receipt.reason.startsWith('review_rejected') &&
    !receipt.reason.startsWith('coverage_missing');
}

// Size and history limits of the coverage check (older versions stopped on these).
// A manual click checks such items again instead of replaying the stop.
const COVERAGE_LIMITS = ['coverage_scope_unsupported', 'coverage_input_too_large', 'target_history_requires_review',
  'diff_requires_manual_review', 'invalid_coverage'];

function canRepair(receipt: WorktreeAgentMerge) {
  if (receipt.reason?.startsWith('checkout_conflict') || receipt.checkoutSync) return false;
  return receipt.reason === 'final_check_regression' || receipt.reason?.startsWith('review_rejected:') ||
    receipt.reason?.startsWith('coverage_missing:') ||
    ['diff_check_failed', 'coverage_uncertain', 'unresolved_markers'].includes(receipt.reason ?? '') ||
    (receipt.outcome === 'conflict' && !['review_interrupted', 'run_ineligible'].includes(receipt.reason ?? ''));
}

function progress(receipt: WorktreeAgentMerge, step: MergeProgress['step'], reason: string,
  fields: Pick<MergeProgress, 'detail' | 'modelText' | 'checks' | 'files'> = {}) {
  const event: MergeProgress = { at: Date.now(), step, reason, ...fields };
  if (step === 'repair' && receipt.repairRounds) event.round = receipt.repairRounds;
  receipt.progress = [...(receipt.progress ?? []).slice(-95), event];
}

// The caller holds every selected repo's Host write lock through persistence and cleanup.
export async function smartMergeBatch(host: MergeHost, sessionId: string, selected: LocalAgentRunSnapshot[],
  resolution?: { pinned: PinnedResolution; receipt: WorktreeAgentMerge; checkOriginal: () => Promise<void>;
    conflict: Pick<MergeDecisionRequired, 'outcome' | 'snapshot' | 'paths'> }, continuation?: WorktreeAgentMerge, attempt = 1) {
  const { ctx, tracker } = host;
  const owner = ctx.agents?.get?.(SessionId(sessionId));
  const ownerAvailable = () => !!owner && owner.session.id === sessionId &&
    ctx.agents?.get?.(SessionId(sessionId)) === owner && host.isRoot(owner);
  const model = ownerAvailable() ? owner!.model.current() : undefined;
  const route = model && { provider: model.provider, model: model.model };
  const items = new Map<string, SmartMergeItem>();
  const ready: Candidate[] = [];
  const heads = new Map<string, string>();
  const decisions: Candidate[] = [];
  const batch = { batchId: randomUUID(), batchStartedAt: Date.now() };

  function current(c: Candidate, status: LocalAgentWorktreeInfo['status'], detail = false) {
    const live = tracker.get(c.run.runId, detail);
    const wt = live?.worktree;
    if (!live || live.sessionId !== sessionId || (live.turns ?? 1) !== c.turn || isLocalAgentRunLive(live.phase) ||
        !wt || wt.status !== status || wt.path !== c.wt.path || wt.directoryIdentity !== c.wt.directoryIdentity ||
        wt.repoRoot !== c.wt.repoRoot || wt.baseCommit !== c.wt.baseCommit || wt.baselineCommit !== c.wt.baselineCommit ||
        wt.baseBranch !== c.wt.baseBranch || wt.branch !== c.wt.branch) throw new Error('run_changed');
    return live;
  }

  function authorize(c: Candidate, status: LocalAgentWorktreeInfo['status'] = 'active') {
    host.signal.throwIfAborted();
    const live = current(c, status, !!c.input);
    // Inspection can prove that committed main already contains the task changes.
    const inspectOnly = !resolution && !c.input && live.phase === 'completed' && !live.readOnly &&
      !!live.worktree?.directoryIdentity && !live.queuedPrompts?.length;
    if ((!eligible(live) && !inspectOnly) || !host.allowed(live.runId)) throw new Error('run_ineligible');
    assertCheckoutOwner(host, c.run.runId, c.wt);
    if (!owner || !ownerAvailable()) throw new Error('owner_unavailable');
    assertWritable(ctx, owner, [c.wt.repoRoot, ...(c.plan ? [c.plan.common] : [])]);
    if (c.input) {
      const liveRoute = owner.model.current();
      if (!liveRoute || liveRoute.provider !== route?.provider || liveRoute.model !== route?.model) throw new Error('review_route_changed');
      host.assertReviewer(liveRoute.provider);
      if (!isDeepStrictEqual(c.input, mergeReviewInput(live, c.input.snapshot, c.input.patch, resolution?.pinned.originalPatch, c.verified?.checks, c.receipt.reviewGaps))) throw new Error('task_context_changed');
    }
    tracker.assertRunPersisted(live.runId);
  }

  function save(c: Candidate, wt = c.wt) {
    tracker.updateWorktree(c.run.runId, { ...wt, agentMerge: c.receipt });
    tracker.assertRunPersisted(c.run.runId);
  }

  async function verifyCandidate(c: Candidate, checkout: LocalAgentWorktreeInfo, plan: NonNullable<Candidate['plan']>) {
    c.verified = await verifyFinalCode(checkout, plan, c.run.description + ' (' + c.run.runId + ')', host.signal, host.finalChecks);
    const checks = c.verified.checks;
    const regressed = checks.some(check => check.status === 'regression');
    progress(c.receipt, 'review', regressed ? 'final_check_regression' : 'independent_review', { checks });
    if (regressed && c.wt.syncedDirtyFiles && c.wt.baselineCommit) {
      const files = await syncedBaselinePaths(c.wt);
      c.receipt.suggestedAction = 'Check dependencies on uncommitted files copied from the main checkout: ' + files.join(', ');
    }
    save(c);
    if (regressed) throw new Error('final_check_regression');
    c.input = mergeReviewInput(c.run, plan.snapshot, plan.patch, resolution?.pinned.originalPatch, checks, c.receipt.reviewGaps);
  }

  function finish(c: Candidate, receipt: Omit<SmartMergeItem, 'runId'>, wt = c.wt) {
    const runId = c.run.runId;
    if (receipt.status === 'merged') {
      const covered = receipt.outcome === 'ai_covered';
      const commit = receipt.commit ?? receipt.inspectedTargetCommit;
      let reason = 'integration_verified';
      if (covered) reason = 'target_covers_task';
      else if (receipt.outcome === 'already_integrated') reason = 'verified_external';
      else if (receipt.reason === 'recovered_commit') reason = 'recovered_commit';
      progress(receipt, covered ? 'covered' : 'committed', reason, {
        ...(commit && { detail: commit }), ...(covered && receipt.evidence && { modelText: receipt.evidence }),
      });
    }
    c.receipt = receipt;
    save(c, wt);
    recordMergeNotice(tracker, runId, receipt);
    items.set(runId, { ...receipt, runId });
  }

  async function finishVerified(c: Candidate, receipt: WorktreeAgentMerge, wt: LocalAgentWorktreeInfo) {
    finish(c, receipt, wt);
    if (!host.cleanupAfterMerge() || !host.baseDir) return;
    const tree = { ...wt, agentMerge: receipt };
    let common: string;
    const check = () => {
      host.signal.throwIfAborted();
      const live = current(c, 'merged');
      if (live.worktree?.agentMerge?.batchId !== receipt.batchId || live.queuedPrompts?.length ||
          !host.allowed(c.run.runId)) throw new Error('run_changed');
      if (!owner || !ownerAvailable()) throw new Error('owner_unavailable');
      assertWritable(ctx, owner, [tree.repoRoot, common]);
      assertCheckoutOwner(host, c.run.runId, tree);
      if (!host.cleanupAfterMerge()) throw new Error('cleanup_disabled');
      tracker.assertRunPersisted(c.run.runId);
    };
    // The outer repository write lock is already held. The remover takes only the path lock.
    const updated = { ...receipt };
    try {
      common = await commonGitDirectory(tree.repoRoot);
      check();
      await removeIntegratedWorktree(tree, host.baseDir, check, resolution ? { pinnedResolution: true } : { ...(c.plan && { plan: c.plan }) });
      updated.cleanup = 'removed';
    } catch (error) {
      updated.cleanupReason = (error instanceof Error ? error.message : String(error)).slice(0, 500);
    }
    const live = tracker.get(c.run.runId, false);
    if (!live?.worktree || live.worktree.status !== 'merged' || (live.turns ?? 1) !== c.turn ||
        !isDeepStrictEqual(live.worktree.agentMerge, receipt)) return;
    c.receipt = updated;
    save(c, live.worktree);
    items.set(c.run.runId, { ...updated, runId: c.run.runId });
  }

  function attention(c: Candidate, error: unknown, fallback?: MergeDecisionRequired) {
    if (host.background && !ownerAvailable()) error = new Error('owner_unavailable');
    if (error instanceof MergeDecisionRequired && !eligible(c.run)) error = new Error('run_ineligible');
    const checkoutError = error instanceof Error && (error.message.startsWith('checkout_conflict:') ||
      ['git_lock_busy', 'git_operation_in_progress', 'target_changed'].includes(error.message));
    const decision = checkoutError ? undefined : fallback ?? resolution?.conflict ?? (error instanceof MergeDecisionRequired ? error : undefined);
    const receipt: WorktreeAgentMerge = { ...c.receipt, status: 'needs_attention', stage: 'awaiting_decision',
      outcome: decision?.outcome ?? 'blocked', decisionToken: randomBytes(16).toString('base64url'),
      ...(decision && { paths: decision.paths.slice(0, 32).map(path => path.slice(0, 512)), snapshot: decision.snapshot }),
      actor: c.receipt.reviewer ? 'reviewer' : 'host',
      suggestedAction: decision?.outcome === 'diverged'
        ? 'Inspect the conflicting requirements and resume the task with a correction.'
        : 'Inspect the reported issue and update the task or checkout before retrying.',
      reason: (error instanceof Error ? error.message : String(error)).slice(0, 3000) };
    if (receipt.reason === 'final_check_regression' && c.receipt.suggestedAction)
      receipt.suggestedAction = c.receipt.suggestedAction;
    delete receipt.retryWhenIdle;
    const ownerWait = host.background && receipt.reason === 'owner_unavailable';
    const waiting = ownerWait || ['git_operation_in_progress', 'git_lock_busy'].includes(receipt.reason!);
    if (waiting) receipt.firstWaitAt ??= Date.now();
    if (waiting && !ownerWait && Date.now() - receipt.firstWaitAt! >= MAX_WAIT_MS) receipt.reason = 'waiting_timeout';
    if (waiting && receipt.reason !== 'waiting_timeout') {
      receipt.retryWhenIdle = true;
      receipt.stage = receipt.checkoutSync ? 'syncing_checkout' : 'checking';
      receipt.suggestedAction = ownerWait ? 'Retry when the session owner is available.' : 'Retry after the main checkout is available.';
      progress(receipt, 'waiting', receipt.reason!);
    } else if (canRepair(receipt) && c.run.threadId && eligible(c.run) && (receipt.repairRounds ?? 0) < host.maxRepairs() && !resolution) {
      receipt.status = 'processing';
      receipt.stage = 'checking';
      progress(receipt, 'review', 'repair_required', { detail: receipt.reason! });
    } else {
      if (canRepair(receipt) && !c.run.threadId && !c.receipt.suggestedAction) receipt.suggestedAction = 'Original agent thread unavailable. Inspect the retained checkout and resume the task manually.';
      else if (receipt.reason?.startsWith('validation_sandbox_unavailable'))
        receipt.suggestedAction = 'Enable the Linux Bubblewrap validation sandbox and retry the task.';
      progress(receipt, 'exception', 'merge_exception', { detail: receipt.reason! });
    }
    // A closed checkout or a newer turn owns its own receipt.
    try { current(c, 'active'); } catch {
      items.set(c.run.runId, { ...receipt, runId: c.run.runId });
      return;
    }

    finish(c, receipt);
  }

  for (const selectedRun of selected) {
    const { runId } = selectedRun;
    const turn = selectedRun.turns ?? 1;
    const run = tracker.get(runId);
    if (run?.sessionId !== sessionId || (run.turns ?? 1) !== turn || run.worktree?.path !== selectedRun.worktree?.path ||
        !run.worktree || run.worktree.repoRoot !== selectedRun.worktree?.repoRoot ||
        run.worktree.directoryIdentity !== selectedRun.worktree.directoryIdentity || isLocalAgentRunLive(run.phase)) {
      items.set(runId, { runId, turn, status: 'needs_attention', stage: 'complete', outcome: 'blocked', reason: 'run_changed' });
      continue;
    }
    const prior = run.worktree.agentMerge;
    if (host.background && !ownerAvailable() && !continuation && !resolution) {
      // This admission never started. Do not feed a prior conflict back into the repair loop.
      items.set(runId, { runId, turn, status: 'needs_attention', reason: 'owner_unavailable' });
      continue;
    }
    const manualHostRetry = !host.background && (retryableHostReason(prior?.reason) || (!host.automatic && !!prior && hostFailure(prior)));
    const stalePolicy = prior && needsPolicyReview(prior);
    const interruptedMerge = prior?.turn === turn && prior.stage === 'merging' && !!prior.plannedCommit;
    const syncing = prior?.turn === turn && prior.checkoutSync && (prior.stage === 'syncing_checkout' ||
      (!host.automatic && !continuation && prior.stage === 'awaiting_decision' && prior.reason !== 'target_changed'));
    const resumedBatch = syncing ? prior : !stalePolicy && prior?.retryWhenIdle && prior.turn === turn ? {
      ...(prior.firstWaitAt !== undefined && { firstWaitAt: prior.firstWaitAt }),
      batchId: prior.batchId ?? batch.batchId, batchStartedAt: prior.batchStartedAt ?? batch.batchStartedAt,
      reviewGaps: prior.reviewGaps ?? [], progress: prior.progress ?? [], repairRounds: prior.repairRounds ?? 0,
    } : batch;
    const c: Candidate = { run, wt: run.worktree, turn, receipt: { ...(resolution?.receipt ?? continuation ?? resumedBatch),
      policyVersion: MERGE_POLICY_VERSION, automatic: host.automatic, targetBranch: 'main', turn, status: 'processing', stage: 'checking' } };
    if (prior?.turn === turn && !resolution && !continuation && !prior.retryWhenIdle && !syncing && !interruptedMerge) {
      tracker.assertRunPersisted(runId);
      if (!isDeepStrictEqual(prior, selectedRun.worktree.agentMerge)) {
        // A concurrent admission completed under this lock while this request waited.
        items.set(runId, { ...prior, runId });
        continue;
      }
      // Old attention receipts had no decision identity. Upgrade the selected
      // row on demand so it can be skipped without replaying a rejected review.
      const legacy = prior.status === 'needs_attention' && !prior.stage;
      if (!stalePolicy && legacy && !manualHostRetry && !['uncertain_baseline', 'target_dirty', 'conflict', 'diverged', 'run_ineligible', 'external_merge_unverified', 'overlapping_changes'].includes(prior.reason ?? '')) {
        finish(c, { ...batch, ...prior, targetBranch: c.wt.baseBranch, stage: 'awaiting_decision',
          outcome: 'blocked', decisionToken: randomBytes(16).toString('base64url') });
        continue;
      }
      const retryLegacyScript = !host.automatic && prior.reason?.startsWith('npm run ');
      const refreshable = prior.stage === 'awaiting_decision' && (retryLegacyScript || prior.reason?.startsWith('validation_sandbox_unavailable') || prior.outcome === 'diverged' || prior.outcome === 'conflict' ||
        (prior.attemptedSnapshot && prior.reason !== 'review_interrupted'));
      const explicitRetry = !host.automatic && !prior.checkoutSync && (prior.reason?.startsWith('checkout_conflict') ||
        prior.reason === 'waiting_timeout' || prior.reason === 'target_changed');
      if (!stalePolicy && !legacy && !refreshable && !explicitRetry && !manualHostRetry) {
        items.set(runId, { ...prior, runId });
        continue;
      }
    }
    try {
      current(c, 'active');
      if (syncing) {
        c.receipt = { ...prior, stage: 'syncing_checkout' };
        delete c.receipt.retryWhenIdle;
        const sync = prior.checkoutSync!;
        const common = await commonGitDirectory(c.wt.repoRoot);
        await finishCheckoutSync(c.wt.repoRoot, sync, () => {
          authorize(c);
          assertWritable(ctx, owner!, [common]);
        }, path => assertWritable(ctx, owner!, [path]));
        await finishVerified(c, { ...c.receipt, status: 'merged', stage: 'complete', outcome: 'newly_merged', commit: sync.commit,
          reason: 'recovered_commit', cleanup: 'retained', decisionToken: randomBytes(16).toString('base64url') },
          { ...c.wt, status: 'merged', mergeCommit: sync.commit, mergedAt: Date.now(), mergedVia: 'agent' });
        continue;
      }
      if (stalePolicy) progress(c.receipt, 'queued', 'policy_reevaluation');
      if (prior?.turn === turn && !prior.checkoutSync && prior.plannedCommit && (interruptedMerge || prior.retryWhenIdle) && await isPublishedOnMain(c.wt.repoRoot, prior.plannedCommit)) {
        authorize(c);
        const commit = prior.plannedCommit;
        await finishVerified(c, { ...c.receipt, status: 'merged', stage: 'complete', outcome: 'newly_merged', commit,
          actor: 'host', reason: 'recovered_commit', cleanup: 'retained', decisionToken: randomBytes(16).toString('base64url') },
          { ...c.wt, status: 'merged', mergeCommit: commit, mergedAt: Date.now(), mergedVia: 'agent' });
        continue;
      }
      if (!c.receipt.progress?.length) {
        progress(c.receipt, 'queued', 'queued_for_main');
        save(c);
      }
      progress(c.receipt, 'review', 'checking_candidate');
      save(c);
      authorize(c);
      await resolution?.checkOriginal();
      c.plan = await prepareSmartMerge(resolution?.pinned.checkout ?? c.wt);
      if (!c.plan.external && !eligible(run)) throw new Error('run_ineligible');
      if (resolution) await verifyResolutionPlan(resolution.pinned, c.plan);
      const head = heads.get(c.wt.repoRoot);
      if (head !== undefined && head !== c.plan.main) throw new Error('target_changed');
      heads.set(c.wt.repoRoot, c.plan.main);
      if (!c.plan.external) {
        if (!route) throw new Error('owner_model_unavailable');
        authorize(c);
        await checkMainAvailable(c.wt.repoRoot);
        await verifyCandidate(c, resolution?.pinned.checkout ?? c.wt, c.plan);
      }
      authorize(c);
      ready.push(c);
    } catch (err) {
      if (!resolution && err instanceof MergeDecisionRequired && eligible(run)) {
        const head = heads.get(c.wt.repoRoot);
        if (head !== undefined && head !== err.main) { attention(c, 'target_changed'); continue; }
        heads.set(c.wt.repoRoot, err.main);
        c.decision = err;
        decisions.push(c);
      } else attention(c, err);
    }
  }

  const paths = new Map<string, string>();
  const deferred = new Set<string>();
  for (const c of [...ready, ...decisions]) {
    if (!c.input && !c.decision) continue;
    for (const path of (c.decision ?? c.plan!).changedPaths) {
      const key = JSON.stringify([c.wt.repoRoot, path]);
      const sharing = paths.get(key);
      if (sharing) {
        deferred.add(c.run.runId);
        deferred.add(sharing);
      } else paths.set(key, c.run.runId);
    }
  }
  // Git paths can collide even when one patch adds a file and another adds its child.
  for (const c of [...ready, ...decisions]) {
    if (!c.input && !c.decision) continue;
    for (const path of (c.decision ?? c.plan!).changedPaths) {
      for (let parent = posix.dirname(path); parent !== '.'; parent = posix.dirname(parent)) {
        const sharing = paths.get(JSON.stringify([c.wt.repoRoot, parent]));
        if (sharing && sharing !== c.run.runId) {
          deferred.add(c.run.runId);
          deferred.add(sharing);
        }
      }
    }
  }
  const verdicts = new Map<string, MergeVerdict>();
  // A large session may need more than one bounded review request, but it is
  // still one operation: never truncate the list or strand the overflow.
  const groups: Map<string, Candidate>[] = [];
  let bytes = 0;
  for (const c of ready) {
    if (!c.input || deferred.has(c.run.runId)) continue;
    const size = Buffer.byteLength(JSON.stringify(c.input)) + 1;
    let group = groups.at(-1);
    if (!group || group.size === 12 || bytes + size > 320_000) {
      group = new Map();
      groups.push(group);
      bytes = Buffer.byteLength('{"items":[]}');
    }
    group.set(c.run.runId, c);
    bytes += size;
  }
  for (const inputs of groups) {
    if (!route) break;
    try {
      for (const c of inputs.values()) {
        try { authorize(c); } catch (error) { attention(c, error); continue; }
        c.receipt = { ...c.receipt, stage: 'reviewing', snapshot: c.plan!.snapshot };
        save(c);
      }
      const reviewing = Array.from(inputs.values()).filter(c => !items.has(c.run.runId));
      if (!reviewing.length) continue;
      const decisions = await reviewMergeBatch(ctx, route, reviewing.map(c => c.input!), host.signal, input => {
        const c = inputs.get(input.runId)!;
        try { authorize(c); return true; } catch (err) { attention(c, err); return false; }
      });
      for (const [id, verdict] of decisions) verdicts.set(id, verdict);
    } catch (err) {
      for (const c of inputs.values()) if (!items.has(c.run.runId)) attention(c, err);
    }
  }

  const advanced = new Set<string>();
  for (const c of ready) {
    const runId = c.run.runId;
    if (items.has(runId) || deferred.has(runId)) continue;
    try {
      authorize(c);
      let plan = c.plan!;
      if (c.input && verdicts.get(runId)?.approved && heads.get(c.wt.repoRoot) !== plan.main) {
        const next = await prepareSmartMerge(c.wt);
        if (next.main !== heads.get(c.wt.repoRoot)) throw new Error('target_changed');
        if (next.patch !== plan.patch || next.tree !== plan.tree || next.index !== plan.index) throw new Error('snapshot_changed');
        plan = c.plan = next;
        await verifyCandidate(c, c.wt, next);
        const reviewed = await reviewMergeBatch(ctx, route!, [c.input], host.signal, () => { authorize(c); return true; });
        const verdict = reviewed.get(runId);
        if (!verdict) throw new Error('invalid_review');
        verdicts.set(runId, verdict);
      }
      if (c.input) {
        const verdict = verdicts.get(runId);
        if (!verdict) throw new Error('invalid_review');
        c.receipt = { ...c.receipt, reviewer: route!.provider + '/' + route!.model, snapshot: plan.snapshot,
          reason: verdict.reason, evidence: verdict.evidence };
        if (!verdict.approved) throw new Error('review_rejected: ' + verdict.reason);
        progress(c.receipt, 'passed', 'review_approved', { modelText: verdict.reason });
        c.receipt.stage = 'merging';
        c.receipt.plannedCommit = c.verified!.commit;
        save(c);
      }
      const merged = await applySmartMerge(resolution?.pinned.checkout ?? c.wt, plan, heads.get(c.wt.repoRoot)!,
        () => authorize(c), resolution?.checkOriginal, c.verified?.commit, {
          authorizeCheckout: path => assertWritable(ctx, owner!, [path]),
          record(sync) {
            c.receipt.stage = 'syncing_checkout';
            c.receipt.checkoutSync = sync;
            progress(c.receipt, 'sync', 'syncing_checkout', { files: sync.files.map(({ path, result }) => ({ path, result })) });
            save(c);
          },
        });
      if (!merged.external) {
        heads.set(c.wt.repoRoot, merged.commit);
        advanced.add(c.wt.repoRoot);
      }
      const wt = { ...c.wt, status: 'merged' as const, mergeCommit: merged.commit, mergedSourceCommit: merged.sourceCommit,
        mergedAt: Date.now(), mergedVia: merged.external ? 'external' as const : 'agent' as const };
      const receipt: Omit<SmartMergeItem, 'runId'> = { ...c.receipt, status: 'merged', stage: 'complete',
        actor: merged.external ? 'host' : 'reviewer', outcome: merged.external ? 'already_integrated' : 'newly_merged', commit: merged.commit,
        ...(merged.external ? { reason: 'verified_external' } : {}), cleanup: 'retained' };
      current(c, 'active');
      if (!merged.external) receipt.decisionToken = randomBytes(16).toString('base64url');
      await finishVerified(c, receipt, wt);
    } catch (err) { attention(c, err); }
  }
  for (const c of decisions) {
    const runId = c.run.runId;
    if (deferred.has(runId)) continue;
    let decision = c.decision!;
    const prior = c.wt.agentMerge;
    try {
      authorize(c);
      // Only this batch's reviewed, disjoint siblings may advance the pin.
      if (advanced.has(c.wt.repoRoot)) {
        decision = await refreshSiblingDecision(c.wt, decision, heads.get(c.wt.repoRoot)!);
        c.decision = decision;
      }
      if (prior?.turn === c.turn && !needsPolicyReview(prior) && prior.attemptedSnapshot && prior.snapshot === decision.snapshot &&
          !(!host.background && COVERAGE_LIMITS.includes(prior.reason ?? '')) &&
          (!retryableHostReason(prior.reason) || (host.background && !prior.retryWhenIdle))) {
        c.receipt = prior;
        save(c);
        items.set(runId, { ...prior, runId });
        continue;
      }
      const validate = () => {
        authorize(c);
        if (!eligible(current(c, 'active'))) throw new Error('run_ineligible');
        const liveRoute = owner?.model.current();
        if (!route || route.provider !== liveRoute?.provider || route.model !== liveRoute?.model)
          throw new Error('review_route_changed');
        host.assertReviewer(route.provider);
        assertWritable(ctx, owner!, [c.wt.repoRoot, decision.common]);
      };
      validate();
      c.receipt = { ...c.receipt, attemptedSnapshot: decision.snapshot, snapshot: decision.snapshot,
        paths: decision.paths.slice(0, 32).map(p => p.slice(0, 512)), outcome: decision.outcome,
        decisionToken: randomBytes(16).toString('base64url') };
      if (decision.outcome === 'conflict') {
        if (!isDeepStrictEqual(coverageTask(c.run, decision.snapshot, c.receipt.reviewGaps), coverageTask(current(c, 'active', true), decision.snapshot, c.receipt.reviewGaps)))
          throw new Error('task_context_changed');
        save(c);
        const response = await decideSmartMerge(host, { sessionId, runId, turn: c.turn, action: 'resolve',
          batchId: c.receipt.batchId!, decisionToken: c.receipt.decisionToken! }, true);
        if (!response.ok) throw new Error(response.error);
        items.set(runId, response.item);
        if (response.item.outcome === 'newly_merged') {
          heads.set(c.wt.repoRoot, response.item.commit!);
          advanced.add(c.wt.repoRoot);
        }
      } else {
        c.receipt = { ...c.receipt, stage: 'reviewing', reviewer: route!.provider + '/' + route!.model };
        save(c);
        const task = coverageTask(c.run, decision.snapshot, c.receipt.reviewGaps);
        const validateTask = () => {
          validate();
          if (!isDeepStrictEqual(task, coverageTask(current(c, 'active', true), decision.snapshot, c.receipt.reviewGaps)))
            throw new Error('task_context_changed');
        };
        const source = await prepareCoverage(c.wt, decision.snapshot);
        const { citations, rationale, usedModel } = await assessCoverage(ctx, route!, task, source, host.signal, validateTask);
        await checkMergeDecision(c.wt, decision.snapshot);
        validateTask();
        retainCoveredWorktree(c.wt, host.baseDir!);
        const { decisionToken: _token, ...receipt } = c.receipt;
        if (!usedModel) delete receipt.reviewer;
        finish(c, { ...receipt, status: 'merged', stage: 'complete', outcome: 'ai_covered', actor: usedModel ? 'reviewer' : 'host',
          reason: 'target_covers_task', verified: false, inspectedTargetCommit: source.targetCommit,
          evidence: rationale, coverageEvidence: citations, cleanup: 'retained' },
          { ...c.wt, status: 'merged', mergedAt: Date.now() });
      }
    } catch (error) {
      // Preserve a pinned manual fallback. Its token is checked again by the decision endpoint.
      attention(c, error, decision.outcome === 'diverged' && c.receipt.attemptedSnapshot ? decision : undefined);
    }
  }
  // Rebuild overlapping candidates one at a time on the actual destination.
  for (const c of [...ready, ...decisions]) {
    if (!deferred.has(c.run.runId)) continue;
    const result = await smartMergeBatch(host, sessionId, [c.run], undefined, c.receipt);
    const item = result.items[0]!;
    items.set(c.run.runId, item);
    if (item.outcome === 'newly_merged') {
      heads.set(c.wt.repoRoot, item.commit!);
      advanced.add(c.wt.repoRoot);
    }
  }
  // A later resolution may advance the target after an earlier exception. Keep its
  // manual action usable without repeating the failed proposal or coverage review.
  for (const c of decisions) {
    const previous = c.decision!;
    const head = heads.get(c.wt.repoRoot)!;
    const receipt = tracker.get(c.run.runId, false)?.worktree?.agentMerge;
    if (!advanced.has(c.wt.repoRoot) || head === previous.main || receipt?.stage !== 'awaiting_decision' ||
        receipt.outcome !== previous.outcome || receipt.snapshot !== previous.snapshot) continue;
    try {
      authorize(c);
      const next = await refreshSiblingDecision(c.wt, previous, head);
      authorize(c);
      finish(c, { ...receipt, snapshot: next.snapshot,
        decisionToken: randomBytes(16).toString('base64url') });
    } catch (error) { attention(c, error); }
  }
  if (!resolution) for (const selectedRun of selected) {
    const id = selectedRun.runId;
    const item = items.get(id);
    const run = tracker.get(id);
    if (deferred.has(id) || !item || !run?.worktree || item.retryWhenIdle || !canRepair(item) || item.stage === 'complete' ||
        run.worktree.agentMerge?.decisionToken !== item.decisionToken || isLocalAgentRunLive(run.phase)) continue;
    const round = (item.repairRounds ?? 0) + 1;
    const { runId: _, ...previous } = item;
    if (host.background && !ownerAvailable()) {
      attention({ run, wt: run.worktree, turn: item.turn, receipt: previous }, new Error('owner_unavailable'));
      continue;
    }
    if (!eligible(run) || !owner || !host.allowed(id) || !run.threadId || round > host.maxRepairs()) {
      if (item.status === 'processing') {
        const stopped: WorktreeAgentMerge = { ...previous, status: 'needs_attention', stage: 'awaiting_decision' };
        progress(stopped, 'exception', 'repair_unavailable', stopped.reason ? { detail: stopped.reason } : {});
        tracker.updateWorktree(id, { ...run.worktree, agentMerge: stopped });
        tracker.assertRunPersisted(id);
        items.set(id, { ...stopped, runId: id });
      }
      continue;
    }
    const receipt: WorktreeAgentMerge = { ...previous, status: 'processing', stage: 'resolving', repairRounds: round };
    const regressions = item.progress?.findLast(event => event.checks)?.checks?.filter(check => check.status === 'regression') ?? [];
    const failure = [item.reason, item.suggestedAction, ...regressions.map(check => 'npm run ' + check.script + ' — ' +
      [check.newFailures?.join(', '), check.output].filter(Boolean).join('\n')), item.evidence, ...(item.paths ?? []), ...(run.taskReport?.gaps ?? [])].filter(Boolean).join('\n');
    const prompt = (item.reason?.startsWith('coverage_missing:')
      ? 'Local main already contains most of this task, partly in newer form. Merge the latest local main into your worker branch first, keep main\'s newer code, ' +
        'and only add the parts listed below that main still lacks. '
      : '') +
      'Repair the final code in this original worktree against the latest local main. For conflicts integrate main into your worker branch and resolve there. ' +
      'Preserve the original task and target edits. Do not modify main or push. Verification findings:\n' + failure;
    progress(receipt, 'repair', 'resuming_agent', { detail: failure });
    tracker.updateWorktree(id, { ...run.worktree!, agentMerge: receipt });
    tracker.assertRunPersisted(id);
    try {
      assertCheckoutOwner(host, id, run.worktree!);
      assertWritable(ctx, owner, [run.worktree!.repoRoot]);
      if (ctx.agents.get(SessionId(sessionId)) !== owner || !host.isRoot(owner)) throw new Error('owner_unavailable');
      await host.repair(run, owner, prompt, receipt);
      const next = tracker.get(id)!;
      if ((next.turns ?? 1) !== (run.turns ?? 1) + 1 || !eligible(next)) throw new Error(next.error ?? 'repair_incomplete');
      const summary = next.taskReport?.summary ?? next.response?.slice(0, 1200);
      progress(receipt, 'repair', 'repair_completed', summary ? { modelText: summary } : {});
      const result = await smartMergeBatch(host, sessionId, [next], undefined, {
        batchId: item.batchId!, batchStartedAt: item.batchStartedAt!, turn: next.turns!, status: 'processing',
        repairRounds: round, progress: receipt.progress!, reviewGaps: [...new Set([...(item.reviewGaps ?? []), ...(run.taskReport?.gaps ?? [])])] });
      items.set(id, result.items[0]!);
    } catch (error) {
      const live = tracker.get(id);
      if (!live?.worktree || isLocalAgentRunLive(live.phase) || live.worktree.agentMerge?.batchId !== receipt.batchId) continue;
      if (host.background && !ownerAvailable()) {
        attention({ run: live, wt: live.worktree, turn: live.turns ?? 1, receipt }, new Error('owner_unavailable'));
        continue;
      }
      const failed: WorktreeAgentMerge = { ...previous, stage: 'awaiting_decision', status: 'needs_attention', turn: live.turns ?? 1, reason: error instanceof Error ? error.message : String(error), progress: receipt.progress!, repairRounds: round };
      progress(failed, 'exception', 'repair_failed', { detail: String(error) });
      tracker.updateWorktree(id, { ...live.worktree, agentMerge: failed });
      tracker.assertRunPersisted(id);
      items.set(id, { ...failed, runId: id });
    }
  }
  for (const selectedRun of selected) {
    const item = items.get(selectedRun.runId);
    if (item?.reason !== 'target_changed') continue;
    const nextAttempt = Math.max(attempt, item.targetAttempt ?? 1) + 1;
    if (nextAttempt > 3) continue;
    const live = tracker.get(selectedRun.runId);
    if (!live || live.turns !== selectedRun.turns || live.worktree?.status !== 'active') continue;
    const result = await smartMergeBatch(host, sessionId, [live], resolution, {
      ...batch, targetAttempt: nextAttempt, turn: item.turn, status: 'processing', ...(item.progress && { progress: item.progress }),
    }, nextAttempt);
    items.set(live.runId, result.items[0]!);
  }
  return { ok: true as const, items: selected.map(run => items.get(run.runId)!) };
}

/** Both entry points already hold the repository lock. */
export async function decideSmartMerge(host: MergeHost, request: SmartMergeDecision, batchResolution = false) {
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
  if (action === 'resolve' && run.turns === turn + 1 && prior.turn === run.turns) {
    const original = tracker.turnResult(runId, turn)?.agentMerge;
    if (original?.batchId === batchId && original.decisionToken === decisionToken && original.reason === 'resolution_requested')
      return reply(prior);
  }
  if (prior.turn !== turn || (run.turns ?? 1) !== turn || prior.decisionToken !== decisionToken) return stale;
  if (action === 'revert' || action === 'restore_backups') {
    if (prior.outcome !== 'newly_merged' || !prior.commit || wt.status !== 'merged' || wt.mergeCommit !== prior.commit) return stale;
    if (prior.revertedBy) return action === 'revert' ? reply(prior) : stale;
    const authorize = (common: string) => {
      host.signal.throwIfAborted();
      if (host.ctx.agents.get(SessionId(sessionId)) !== owner || !host.isRoot(owner) || !host.allowed(runId) ||
          tracker.get(runId, false)?.worktree?.agentMerge?.decisionToken !== decisionToken) throw new Error('decision_stale');
      assertWritable(host.ctx, owner, [wt.repoRoot, common]);
    };
    if (action === 'restore_backups') {
      if (prior.backupsRestored) return reply(prior);
      if (!prior.checkoutSync || prior.stage !== 'complete' || prior.revertSync) return stale;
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
      } else if (prior.plannedRevert && await isPublishedOnMain(wt.repoRoot, prior.plannedRevert)) {
        revertedBy = prior.plannedRevert;
      } else {
        revertedBy = await revertSmartMerge(wt.repoRoot, prior.commit, authorize, () => {}, hooks);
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
  if (wt.status !== 'active' || isLocalAgentRunLive(run.phase) || prior.stage !== (batchResolution ? 'checking' : 'awaiting_decision') ||
      (action === 'resolve' && prior.outcome !== 'conflict') || (action === 'acknowledge' && prior.outcome !== 'diverged'))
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
        tree.baseCommit !== wt!.baseCommit || tree.baselineCommit !== wt!.baselineCommit || tree.agentMerge?.batchId !== batchId)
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

  let expectedTurn = turn;
  try {
    if (!eligible(run)) throw new Error('run_ineligible');
    const route = owner.model.current();
    if (!route) throw new Error('owner_model_unavailable');
    host.assertReviewer(route.provider);
    const resolver = host.resolver(run, owner, batchResolution);
    save({ ...prior, stage: 'resolving', status: 'processing', reason: 'resolution_requested' });
    const pinned = await preparePinnedResolution(wt, prior.snapshot!, () => authorize(turn));
    const original = mergeReviewInput(run, prior.snapshot!, pinned.originalPatch);
    const checkOriginal = async () => {
      if (resolver.sameTurn) {
        const live = tracker.get(runId);
        if (!live || !eligible(live) || !isDeepStrictEqual(original, mergeReviewInput(live, prior.snapshot!, pinned.originalPatch)))
          throw new Error('task_context_changed');
      }
      if (!resolver.allowed()) throw new Error('resolver_authority_changed');
      authorize(expectedTurn);
      const decision = await checkMergeDecision(wt, prior.snapshot!);
      assertWritable(host.ctx, owner, [wt.repoRoot, decision.common]);
      if (decision.outcome !== 'conflict') throw new Error('snapshot_changed');
      authorize(expectedTurn);
    };
    await checkOriginal();
    const startResolver = () => {
      authorize(turn);
      const live = tracker.get(runId)!;
      if (!eligible(live) || !isDeepStrictEqual(original, mergeReviewInput(live, prior.snapshot!, pinned.originalPatch)))
        throw new Error('task_context_changed');
    };
    await verifyPreparedResolution(pinned);
    await resolver.execute(pinned, startResolver);
    expectedTurn = resolver.sameTurn ? turn : turn + 1;
    await checkOriginal();
    const settled = tracker.get(runId)!;
    if (!eligible(settled)) throw new Error('resolution_incomplete');
    const receipt: WorktreeAgentMerge = { policyVersion: MERGE_POLICY_VERSION, batchId, ...(prior.reviewGaps && { reviewGaps: prior.reviewGaps }), ...(prior.progress && { progress: prior.progress }), ...(prior.repairRounds && { repairRounds: prior.repairRounds }), ...(prior.batchStartedAt && { batchStartedAt: prior.batchStartedAt }),
      attemptedSnapshot: prior.snapshot!, targetBranch: wt.baseBranch, turn: expectedTurn, status: 'processing', stage: 'checking' };
    const result = await smartMergeBatch(host, sessionId, [settled], { receipt, pinned, checkOriginal,
      conflict: { outcome: 'conflict', snapshot: prior.snapshot!, paths: pinned.conflictPaths } });
    return { ok: true as const, item: result.items[0]! };
  } catch (error) {
    const live = tracker.get(runId, false);
    if (!live || live.sessionId !== sessionId || isLocalAgentRunLive(live.phase) || live.worktree?.status !== 'active' ||
        live.worktree.agentMerge?.batchId !== batchId || live.worktree.path !== wt.path ||
        live.worktree.directoryIdentity !== wt.directoryIdentity || live.worktree.branch !== wt.branch ||
        live.worktree.repoRoot !== wt.repoRoot || live.worktree.baseBranch !== wt.baseBranch ||
        (live.turns !== turn && (live.turns !== turn + 1 || live.worktree.agentMerge.stage !== 'resolving'))) return stale;
    if (batchResolution && host.background && (host.ctx.agents?.get?.(SessionId(sessionId)) !== owner || !host.isRoot(owner)))
      throw new Error('owner_unavailable');
    return save({ ...prior, turn: live.turns ?? turn, status: 'needs_attention', stage: 'awaiting_decision', outcome: 'conflict', actor: 'host',
      suggestedAction: 'Inspect the conflict and correct the reported issue before explicitly retrying resolution.',
      reason: String(error instanceof Error ? error.message : error).slice(0, 500), decisionToken: randomBytes(16).toString('base64url') }, live.worktree);
  }
}
