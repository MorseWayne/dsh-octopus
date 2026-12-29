import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { cleanupVerifications } from './delivery-publication.ts';
import { deliveryOpen, deliveryStatus, matchesVerification, verificationReported } from '../../core/delivery.ts';
import { MAX_MANUAL_MEMBERS } from '../../core/manual-merge.ts';
import type { PublishedDelivery, ManualCleanupItem, ManualMember, ManualMergeRequest, ManualMergeResult, ManualProof } from '../../core/manual-merge.ts';
import { hasCheckoutBackups, hasPublicationJournal, isLocalAgentRunLive, isMergeOid, pendingPublication,
  type LocalAgentRunSnapshot, type LocalAgentWorktreeInfo, type WorktreeAgentMerge } from '../../core/local-agent-runs.ts';
import { advanceTarget, CheckoutConflict, finishCheckoutSync, restoreCheckoutBackups, targetCheckout, verifyCommitOnly, verifyPublishedPlan, verifyRevertParent } from './checkout-sync.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';
import { writePrivateJson } from './local-agent-turn-history.ts';
import { CleanupIncomplete, markManualRetention, checkManualSource, commonGitDirectory, isStrictPhysicalChild, MergeDecisionRequired,
  recheckRootMerge, removeManualWorktree, verifyManagedWorktree, withManualCandidate } from './local-agent-worktree.ts';
import { localTargets, recordedTarget, targetHead, targetRef } from './smart-merge-target.ts';

export interface ManualHost {
  tracker: LocalAgentRunTracker;
  baseDir: string;
  signal: AbortSignal;
  authorize(member: ManualMember, tree: LocalAgentWorktreeInfo): Promise<{ createdAt: number | undefined; check(paths: string[]): void }>;
  lock<T>(keys: string[], task: () => Promise<T>): Promise<T>;
  logWarn?: ((message: string) => void) | undefined;
}

type Host = ManualHost;

function digest(...parts: unknown[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function identity(path: string) {
  const st = lstatSync(path, { bigint: true });
  if (!st.isDirectory() || realpathSync.native(path) !== path) throw new Error('checkout_changed');
  return st.dev + '/' + st.ino;
}

function checkoutId(w: LocalAgentWorktreeInfo) {
  return digest(w.repoRoot, identity(w.repoRoot), w.path, w.directoryIdentity, w.branch, w.baseBranch,
    w.baseCommit, w.baselineCommit, undefined, w.setup);
}

function reason(error: unknown) {
  if (error instanceof CheckoutConflict) return 'checkout_conflict';
  if (error instanceof Error && /cannot lock ref|Unable to create .*\.lock/.test(error.message)) return 'git_lock_busy';
  if (error instanceof Error && /^[a-z_]+$/.test(error.message)) return error.message;
  return 'verification_failed';
}

function select(host: Host, member: ManualMember, mode: 'merge' | 'cleanup' | 'recover', newMerge = mode === 'merge') {
  host.signal.throwIfAborted();
  const { runId, sessionId, turn } = member;
  const run = host.tracker.get(runId, false);
  const wt = run?.worktree;
  if (!run || !sessionId || run.sessionId !== sessionId || run.turns !== turn || run.sessionArchived ||
      !wt || wt.handedOffToRunId || wt.acknowledgedWithoutProof ||
      !wt.directoryIdentity || dirname(wt.path) !== host.baseDir || wt.branch !== 'octopus/' + basename(wt.path))
    throw new Error('selection_stale');
  if (isLocalAgentRunLive(run.phase) || run.queuedPrompts?.length) throw new Error('run_busy');
  const receipt = wt.agentMerge;
  if (mode === 'merge') {
    if (run.verification || run.returnedFromRunId || host.tracker.hasWorktreeReader(runId, wt.path)) throw new Error('run_busy');
    if (wt.status !== 'active' || wt.mergedAt || wt.mergeCommit || wt.mergedVia || wt.mergedSourceCommit ||
        wt.discardedAt || wt.directoryRemovedAt || receipt?.verified || receipt?.cleanup === 'removed' ||
        hasPublicationJournal(wt) || receipt?.status === 'merged' || (receipt && (receipt.turn !== turn ||
        (receipt.outcome && !['blocked', 'skipped', 'conflict', 'diverged'].includes(receipt.outcome)))))
      throw new Error('already_merged_or_pending');
  }
  if (mode === 'merge' || receipt?.manual) {
    const settled = host.tracker.turnResult(runId, turn);
    if (newMerge && (run.pendingQuestion || settled?.pendingQuestion)) throw new Error('run_ineligible');
    if (run.phase !== 'completed' || run.readOnly !== false || run.receipt?.source !== 'worker' ||
        !['answer', 'report'].includes(run.receipt.delivery) || run.receipt.policyDenials ||
        (run.evidence && run.evidence.writeBoundary !== 'worktree') ||
        settled?.status !== 'completed' || settled.runId !== runId || settled.turn !== turn ||
        !isDeepStrictEqual(settled.receipt, run.receipt) || !isDeepStrictEqual(settled.agentMerge, receipt))
      throw new Error('run_ineligible');
  }
  if (host.tracker.hasOtherWorktreeOwner(runId, wt))
    throw new Error('checkout_has_another_owner');
  host.tracker.assertRunPersisted(runId);
  return wt;
}

// The retired revert path persisted revertSync and plannedRevert together
// before sending update-ref. Only its pre-publication lock wait lacks both.
// A previous recovery refusal can move that wait to awaiting_decision.
function unsentRevertWait(wt: LocalAgentWorktreeInfo) {
  const r = wt.agentMerge;
  if (!r || r.manual || wt.status !== 'merged' || wt.mergedVia !== 'agent' || r.status !== 'merged' ||
      r.outcome !== 'newly_merged' || r.verified !== true || !isMergeOid(r.commit) || wt.mergeCommit !== r.commit ||
      r.revertedBy || r.plannedRevert !== undefined || r.revertSync !== undefined ||
      r.retryWhenIdle !== true || (r.stage !== 'syncing_checkout' && !(r.stage === 'awaiting_decision' && r.recoveryError)) ||
      (r.reason !== 'git_lock_busy' && r.reason !== 'git_operation_in_progress') ||
      (r.plannedCommit !== undefined && r.plannedCommit !== r.commit) ||
      (r.checkoutSync && r.checkoutSync.commit !== r.commit)) return false;
  const event = r.progress?.at(-1);
  return !event || (event.step === 'waiting' && event.reason === r.reason);
}

async function bind(host: Host, member: ManualMember, mode: Parameters<typeof select>[2]) {
  const wt = select(host, member, mode);
  let scope = await host.authorize(member, wt);
  scope.check([wt.repoRoot]);
  const createdAt = scope.createdAt;
  const started = host.tracker.get(member.runId, false)?.startedAt;
  if (createdAt !== undefined && (started === undefined || createdAt > started)) throw new Error('target_write_denied');
  if (wt.agentMerge?.manual?.ownerCreatedAt !== undefined && createdAt !== wt.agentMerge.manual.ownerCreatedAt)
    throw new Error('target_write_denied');
  async function renew() {
    const next = await host.authorize(member, wt);
    if (next.createdAt !== createdAt) throw new Error('target_write_denied');
    scope = next;
  }
  if (!isStrictPhysicalChild(host.baseDir, wt.path)) throw new Error('checkout_changed');
  // Some legacy reverts and local-edit backups outlive an explicitly cleaned
  // source. Only the recorded target checkout may be touched in that case.
  const old = wt.agentMerge;
  const targetPlan = old?.revertSync ?? old?.checkoutSync;
  const targetOnly = mode === 'recover' && wt.status === 'merged' && !old?.manual &&
    (old?.cleanup === 'removed' || !!wt.directoryRemovedAt) &&
    ((!!targetPlan?.checkout && !!targetPlan.identity) || unsentRevertWait(wt));
  const sameSource = () => targetOnly ? !lstatSync(wt.path, { throwIfNoEntry: false })
    : !wt.directoryRemovedAt && identity(wt.path) === wt.directoryIdentity;
  if (!sameSource()) throw new Error('checkout_changed');
  if (targetOnly) {
    if ((await targetCheckout(wt.repoRoot, 'refs/heads/' + wt.branch)).checkout) throw new Error('checkout_changed');
  } else {
    const active = { ...wt, status: 'active' as const };
    await verifyManagedWorktree(active);
  }
  const common = await commonGitDirectory(wt.repoRoot);
  const repoId = digest(common, identity(common));
  const id = checkoutId(wt);
  let expected = wt;
  function check(path?: string) {
    const live = select(host, member, mode === 'merge' && expected.agentMerge?.manual ? 'recover' : mode, mode === 'merge');
    if ((mode !== 'cleanup' && !sameSource()) || !isDeepStrictEqual(live, expected) ||
        digest(common, identity(common)) !== repoId || checkoutId(live) !== id)
      throw new Error('selection_stale');
    const paths = [wt.repoRoot, common, ...(path ? [path] : [])];
    scope.check(paths);
    for (const p of paths) accessSync(p, constants.W_OK);
  }
  check();
  function change(next: LocalAgentWorktreeInfo) {
    expected = next;
    return { runId: member.runId, worktree: next };
  }
  return { member, wt, common, repoId, id, createdAt, check, renew, change };
}
type Bound = Awaited<ReturnType<typeof bind>>;

function save(host: Host, changes: ReturnType<Bound['change']>[]) {
  host.tracker.updateWorktrees(changes);
  for (const { runId } of changes) host.tracker.assertRunPersisted(runId);
}

function complete(entry: Bound, receipt: WorktreeAgentMerge, commit: string) {
  const at = Date.now();
  const { recoveryError, retryWhenIdle, firstWaitAt, ...history } = receipt;
  return entry.change({ ...entry.wt, status: 'merged', mergedAt: at, mergeCommit: commit,
    ...(receipt.manual ? { mergedVia: 'ui', mergeStrategy: 'squash', mergedSourceCommit: receipt.manual.head } as const :
      { mergedVia: 'agent' as const }),
    agentMerge: { ...history, status: 'merged', stage: 'complete', stageAt: at, commit,
      ...(receipt.attempt && !receipt.attempt.finishedAt && { attempt: { ...receipt.attempt, finishedAt: at } }),
      verified: true, outcome: receipt.outcome === 'already_integrated' ? 'already_integrated' : 'newly_merged', cleanup: 'retained', reason: 'integration_verified' } });
}

function preference(host: Host, value?: boolean) {
  const file = join(dirname(host.baseDir), 'manual-merge.json');
  if (value !== undefined) {
    if (typeof value !== 'boolean') throw new Error('invalid_request');
    writePrivateJson(file, { autoCleanup: value });
  }
  try {
    const st = lstatSync(file);
    return st.isFile() && st.nlink === 1 && st.size < 1024 && realpathSync(file) === file &&
      (process.platform === 'win32' || (st.uid === process.getuid?.() && !(st.mode & 0o077))) &&
      JSON.parse(readFileSync(file, 'utf8')).autoCleanup === true;
  } catch { return false; }
}

function verifyProof(entry: Bound, proof: ManualProof) {
  const { runId, sessionId, turn } = entry.member;
  if (proof.repoId !== entry.repoId || proof.checkoutId !== entry.id || proof.runId !== runId ||
      proof.sessionId !== sessionId || proof.turn !== turn || !proof.adminId || !isMergeOid(proof.head) || !isMergeOid(proof.tree) || !isMergeOid(proof.index))
    throw new Error('receipt_changed');
}

async function cleanup(host: Host, member: ManualMember, batchId: string, commit: string, automatic: boolean, keepBranch = false): Promise<ManualCleanupItem> {
  let removed = false;
  let selected: LocalAgentWorktreeInfo | undefined;
  let authorized: LocalAgentWorktreeInfo | undefined;
  try {
    const tree = select(host, member, 'cleanup');
    const r = tree.agentMerge;
    if (tree.status !== 'merged' || tree.mergedVia !== 'ui' || tree.mergeCommit !== commit ||
        r?.stage !== 'complete' || !r.manual || !r.snapshot || r.actor !== 'user' || !r.verified || r.status !== 'merged' || r.turn !== member.turn ||
        r.batchId !== batchId || r.commit !== commit || r.plannedCommit !== commit || r.checkoutSync?.commit !== commit ||
        r.outcome !== 'newly_merged' || r.revertSync || r.plannedRevert || r.revertedBy || r.backupsRestored ||
        !r.targetBranch || r.manual.targetRef !== targetRef(recordedTarget(r)) ||
        !isDeepStrictEqual(host.tracker.turnResult(member.runId, member.turn)?.agentMerge, r))
      throw new Error('invalid_receipt');
    if (r.cleanup === 'removed' && tree.directoryRemovedAt) {
      (await host.authorize(member, tree)).check([tree.repoRoot]);
      host.tracker.assertRunPersisted(member.runId);
      return { ...member, status: 'removed' };
    }
    if (r.cleanup === 'partial') return { ...member, status: 'partial', reason: r.cleanupReason ?? 'cleanup_unconfirmed' };
    selected = tree;
    const entry = await bind(host, member, 'cleanup');
    verifyProof(entry, r.manual);
    if (tree.mergedSourceCommit !== r.manual.head || !isDeepStrictEqual(tree, entry.wt)) throw new Error('source_changed');
    const dest = await targetCheckout(tree.repoRoot, r.manual.targetRef);
    const authorize = () => {
      if (automatic && !preference(host)) throw new Error('cleanup_disabled');
      entry.check(dest.checkout ?? undefined);
      host.signal.throwIfAborted();
    };
    const check = async () => { await entry.renew(); authorize(); };
    if (dest.checkout !== r.checkoutSync.checkout || dest.identity !== r.checkoutSync.identity) throw new Error('checkout_changed');
    await verifyPublishedPlan(tree.repoRoot, r.checkoutSync);
    authorized = tree;
    await removeManualWorktree(tree, host.baseDir, r.manual, commit, check, authorize, () => {
      removed = true;
      const { cleanupReason: _cleared, ...cleanReceipt } = r;
      save(host, [entry.change({ ...tree, directoryRemovedAt: Date.now(), agentMerge: { ...cleanReceipt, cleanup: 'removed' } })]);
    }, keepBranch);
    return { ...member, status: 'removed' };
  } catch (error) {
    const result = cleanupFailure(host, member, error, removed);
    const live = host.tracker.get(member.runId, false)?.worktree;
    if (authorized && result.status === 'partial' && isDeepStrictEqual(live, authorized)) {
      const next: LocalAgentWorktreeInfo = { ...authorized,
        ...((removed || result.reason === 'cleanup_branch_pending') && { directoryRemovedAt: Date.now() }),
        agentMerge: { ...authorized.agentMerge!,
        cleanup: 'partial', cleanupReason: result.reason ?? 'cleanup_unconfirmed' } };
      // A failed manifest update must not convert a known removal into retention.
      try { save(host, [{ runId: member.runId, worktree: next }]); }
      catch { /* The durable removal journal remains available for inspection. */ }
    }
    return recordCleanupFailure(host, result, selected, batchId, commit, automatic);
  }
}

// Authorization and repository lock acquisition can fail before cleanup starts.
// Only annotate the exact selected receipt, even if an await allowed another edit.
function recordCleanupFailure(host: Host, result: ManualCleanupItem, selected: LocalAgentWorktreeInfo | undefined,
  batchId: string, commit: string, automatic: boolean): ManualCleanupItem {
  const { runId, sessionId, turn, reason } = result;
  const run = host.tracker.get(runId, false);
  const receipt = selected?.agentMerge;
  if (reason && result.status === 'retained' && run?.sessionId === sessionId && run.turns === turn &&
      selected?.mergedVia === 'ui' && selected.status === 'merged' && selected.mergeCommit === commit &&
      receipt?.manual && receipt.turn === turn && receipt.batchId === batchId && receipt.commit === commit &&
      receipt.cleanup === 'retained' && receipt.cleanupReason !== reason && isDeepStrictEqual(run.worktree, selected)) {
    try { save(host, [{ runId, worktree: { ...selected, agentMerge: { ...receipt, cleanupReason: reason } } }]); }
    catch { /* Keep the cleanup outcome available even if persistence failed. */ }
  }
  if (reason) host.logWarn?.(`Manual merge ${automatic ? 'auto-cleanup' : 'cleanup'} ${result.status} for ${runId}: ${reason}`);
  return result;
}

function cleanupFailure(host: Host, member: ManualMember, error: unknown, removed = false): ManualCleanupItem {
  if (removed) return { ...member, status: 'partial', reason: 'cleanup_receipt_pending' };
  if (error instanceof CleanupIncomplete) return { ...member, status: 'partial', reason: error.message };
  const tree = host.tracker.get(member.runId, false)?.worktree;
  try {
    if (tree?.directoryIdentity && identity(tree.path) === tree.directoryIdentity)
      return { ...member, status: 'retained', reason: reason(error) };
  } catch { /* A missing or replaced directory is not evidence of retention. */ }
  return { ...member, status: 'partial', reason: 'cleanup_unconfirmed' };
}

// Called only while the storage service owns the repository locks.
export async function cleanupStoredManual(host: Host, run: LocalAgentRunSnapshot, keepBranch = false) {
  const receipt = run.worktree?.agentMerge;
  if (!receipt?.manual || !receipt.commit || !receipt.batchId || !run.sessionId || !run.turns) throw new Error('invalid_receipt');
  const result = await cleanup(host, { runId: run.runId, sessionId: run.sessionId, turn: run.turns },
    receipt.batchId, receipt.commit, false, keepBranch);
  if (result.status !== 'removed') throw new Error(result.reason ?? 'cleanup_unconfirmed');
}

async function submit(host: Host, entries: Bound[], request: Extract<ManualMergeRequest, { action: 'commit' | 'preflight' }>): Promise<ManualMergeResult> {
  const first = entries[0]!;
  const repo = first.wt.repoRoot;
  const name = request.targetRef.slice('refs/heads/'.length);
  if (targetRef(name) !== request.targetRef) throw new Error('invalid_target');
  if (request.strategy !== 'squash') throw new Error('unsupported_strategy');
  if (entries.some(e => e.common !== first.common)) throw new Error('different_repositories');
  for (const other of host.tracker.list()) {
    const wt = other.worktree;
    if (!wt || !hasPublicationJournal(wt) || !pendingPublication(wt) || (wt.agentMerge?.targetBranch ?? 'main') !== name) continue;
    if (entries.some(e => e.wt.repoRoot === wt.repoRoot) || wt.agentMerge?.manual?.repoId === first.repoId ||
        await commonGitDirectory(wt.repoRoot).catch(() => undefined) === first.common)
      throw new Error('publication_pending');
  }
  let recordingBatch: string | undefined;
  const check = (path?: string) => {
    entries.forEach(e => e.check(path));
    if (!request.deliveryGroup) return;
    const session = first.member.sessionId;
    const members = new Set(entries.map(e => e.member.runId));
    const current = host.tracker.list(session).filter(r => deliveryOpen(r) && r.deliveryGroup === request.deliveryGroup &&
      (!r.worktree || r.worktree.repoRoot === repo) && deliveryStatus(r) !== 'empty');
    if (current.length !== members.size || current.some(r => !members.has(r.runId) ||
        (deliveryStatus(r) !== 'review' && (!recordingBatch || r.worktree?.agentMerge?.batchId !== recordingBatch))))
      throw new Error('selection_stale');
  };
  check((await targetCheckout(repo, request.targetRef)).checkout ?? undefined);
  if (request.action === 'commit' && await targetHead(repo, name) !== request.targetCommit) throw new Error('target_changed');
  const members = entries.map(e => e.member);
  return withManualCandidate<ManualMergeResult>(entries.map(e => ({ worktree: e.wt })), name, request.commitMessage,
    host.signal, async candidate => {
      const { main, commit, snapshots, destination } = candidate;
      if (candidate.common !== first.common) throw new Error('checkout_changed');
      check(destination.checkout ?? undefined);
      const autoCleanup = preference(host);
      const group = digest(request.deliveryGroup, members, snapshots, candidate.tree, request.commitMessage, autoCleanup, entries.map(e => [e.createdAt, e.wt.agentMerge]));
      const selected = members.map((m, i) => ({ ...m, snapshot: digest(group, snapshots[i]) }));
      if (request.action === 'preflight') {
        return { ok: true, action: 'preflight', plan: { ...(request.deliveryGroup && { deliveryGroup: request.deliveryGroup }), members: selected, targetRef: request.targetRef,
          targetCommit: main, strategy: 'squash', ...(request.commitMessage && { commitMessage: request.commitMessage }) },
          paths: candidate.paths, autoCleanup, candidateTree: candidate.tree,
          ...(request.includeDiff ? await candidate.review() : {}) };
      }
      if (request.targetCommit !== main || !isDeepStrictEqual(request.members, selected)) throw new Error('snapshot_changed');
      const batchId = randomUUID();
      const title = request.deliveryGroup;
      const delivery: PublishedDelivery | undefined = title ? {
        group: title, tree: candidate.tree, fileCount: candidate.paths.length, autoCleanup,
        ...await candidate.stats().catch(() => undefined),
        checks: host.tracker.list(first.member.sessionId)
          .filter(r => !r.sessionArchived && r.turns && matchesVerification(r, members, title, request.targetRef, main, candidate.tree, first.repoId))
          .sort((a, b) => b.startedAt - a.startedAt)
          .map(r => ({ runId: r.runId, turn: r.turns!, reported: verificationReported(r), status: 'retained',
            ...(r.receipt?.reportedTests && { tests: r.receipt.reportedTests }),
            ...(!verificationReported(r) && { reason: 'verification_unconfirmed' }) })),
      } : undefined;
      const receipts: WorktreeAgentMerge[] = [];
      let started = false;

      await Promise.all(entries.map(e => e.renew()));
      check(destination.checkout ?? undefined);
      await candidate.persist();
      try {
        await advanceTarget(repo, name, main, commit, () => check(), {
          authorizeCheckout: check,
          record(plan) {
            if (plan.identity !== destination.identity || plan.checkout !== destination.checkout) throw new Error('checkout_changed');
            for (const [i, e] of entries.entries()) {
              const receipt: WorktreeAgentMerge = { status: 'processing', stage: 'syncing_checkout', actor: 'user',
                turn: e.member.turn, batchId, stageAt: Date.now(), plannedCommit: commit, checkoutSync: plan,
                snapshot: selected[i]!.snapshot, targetBranch: name, targetSource: 'explicit',
                manual: { ...e.member, ...candidate.sources[i]!, ...(e.createdAt !== undefined && { ownerCreatedAt: e.createdAt }),
                  ...(delivery && { delivery }), memberCount: entries.length, repoId: e.repoId, checkoutId: e.id, targetRef: request.targetRef },
                ...(e.wt.agentMerge && { previousReview: e.wt.agentMerge }) };
              receipts.push(receipt);
            }
            recordingBatch = batchId;
            save(host, entries.map((e, i) => e.change({ ...e.wt, agentMerge: receipts[i]! })));
          },
          async beforePublish() {
            check();
            await Promise.all(entries.map((e, i) => recheckRootMerge(e.wt, snapshots[i]!, name)));
            check(destination.checkout ?? undefined);
          },
          async reauthorize() {
            await Promise.all(entries.map(e => e.renew()));
            check(destination.checkout ?? undefined);
          },
          onPublishStart() {
            check(destination.checkout ?? undefined);
            for (const entry of entries) markManualRetention(host.baseDir, entry.wt);
            started = true;
          },
        });
        for (const [i, e] of entries.entries()) await checkManualSource(e.wt, receipts[i]!.manual!, commit);
        if (await targetHead(repo, name) !== commit) throw new Error('target_changed');
        if (!isDeepStrictEqual(await targetCheckout(repo, request.targetRef), destination)) throw new Error('checkout_changed');
        await Promise.all(entries.map(e => e.renew()));
        check(destination.checkout ?? undefined);
        save(host, entries.map((e, i) => complete(e, receipts[i]!, commit)));
      } catch (error) {
        if (started) {
          if (entries.every(e => host.tracker.get(e.member.runId, false)?.worktree?.agentMerge?.batchId === batchId)) {
            try { recoveryFailure(host, members, error); }
            catch { /* The pre-CAS manifest already contains the recovery plan. */ }
          }
          return { ok: false, error: 'publication_unconfirmed', batchId, plannedCommit: commit,
            ...(error instanceof CheckoutConflict && { paths: error.paths }) };
        }
        // Git received no commit command. Do not infer that from an error or ref value.
        if (receipts.length) {
          const changes = entries.flatMap(e => {
            const live = host.tracker.get(e.member.runId, false)?.worktree;
            if (live?.agentMerge?.batchId !== batchId || live.status !== 'active') return [];
            return [e.change({ ...live, agentMerge: e.wt.agentMerge ?? { status: 'needs_attention', turn: e.member.turn,
              stage: 'awaiting_decision', outcome: 'blocked', reason: reason(error) } })];
          });
          save(host, changes);
        }
        throw error;
      }
      const items: ManualCleanupItem[] = [];
      for (const member of members) items.push(autoCleanup ? await cleanup(host, member, batchId, commit, true)
        : { ...member, status: 'retained' });
      const checks = autoCleanup && delivery?.checks.length
        ? await cleanupVerifications(host, first.member.sessionId, batchId, commit, () => preference(host))
        : delivery?.checks;
      return { ok: true, action: 'commit', batchId, commit, items, ...(checks?.length && { checks }) };
    });
}

// Explicit verification is independent from publication. The caller can check
// out this one candidate, but never receives a mutation capability for the target.
export async function verificationBase(host: Host, members: ManualMember[], target: string, expectedTree: string, expectedHead: string) {
  const entries: Bound[] = [];
  for (const member of members) entries.push(await bind(host, member, 'merge'));
  const first = entries[0]!;
  const name = target.slice('refs/heads/'.length);
  if (targetRef(name) !== target || entries.some(e => e.common !== first.common)) throw new Error('invalid_target');
  return host.lock(entries.flatMap(e => [e.wt.repoRoot, 'git:' + e.common]), () =>
    withManualCandidate(entries.map(e => ({ worktree: e.wt })), name, undefined, host.signal, async candidate => {
      if (candidate.tree !== expectedTree || candidate.main !== expectedHead) throw new Error('snapshot_changed');
      await Promise.all(entries.map(e => e.renew()));
      entries.forEach(e => e.check());
      await candidate.persist();
      entries.forEach(e => e.check());
      return { commit: candidate.commit, repo: first.wt.repoRoot, repoId: first.repoId, name };
    }));
}

export async function manualMerge(host: Host, request: ManualMergeRequest): Promise<ManualMergeResult> {
  try {
    host.signal.throwIfAborted();
    if (request.action === 'settings') {
      const autoCleanup = preference(host, request.autoCleanup);
      if (request.autoCleanup !== undefined && autoCleanup !== request.autoCleanup) throw new Error('settings_not_saved');
      return { ok: true, action: 'settings', autoCleanup };
    }
    if (request.action === 'restore_backups') {
      const entry = await bind(host, request.member, 'recover');
      const { wt, common } = entry;
      const r = wt.agentMerge;
      if (!r?.checkoutSync || !hasCheckoutBackups(wt) || pendingPublication(wt) || wt.status !== 'merged' ||
          r.status !== 'merged' || r.stage !== 'complete' || r.outcome !== 'newly_merged' || r.turn !== request.member.turn ||
          r.revertedBy || r.revertSync || r.plannedRevert || wt.mergeCommit !== request.commit || r.commit !== request.commit ||
          r.checkoutSync.commit !== request.commit || targetRef(recordedTarget(r)) !== request.targetRef ||
          !isDeepStrictEqual(host.tracker.turnResult(request.member.runId, request.member.turn)?.agentMerge, r))
        throw new Error('invalid_receipt');
      const plan = r.checkoutSync;
      await host.lock([wt.repoRoot, 'git:' + common], async () => {
        entry.check(plan.checkout ?? undefined);
        await restoreCheckoutBackups(wt.repoRoot, plan, async path => { await entry.renew(); entry.check(path); }, entry.check);
        entry.check(plan.checkout ?? undefined);
        save(host, [entry.change({ ...wt, agentMerge: { ...r, backupsRestored: true } })]);
      });
      return { ok: true, action: 'restore_backups', commit: request.commit };
    }
    const members = request.members.map(({ runId, sessionId, turn }) => ({ runId, sessionId, turn }));
    if (!members.length || members.length > MAX_MANUAL_MEMBERS || new Set(members.map(m => m.runId)).size !== members.length) throw new Error('invalid_selection');
    if (request.action === 'cleanup') {
      const items: ManualCleanupItem[] = [];
      for (const m of members) {
        let wt: LocalAgentWorktreeInfo | undefined;
        try {
          wt = select(host, m, 'cleanup');
          (await host.authorize(m, wt)).check([wt.repoRoot]);
          const common = await commonGitDirectory(wt.repoRoot);
          items.push(await host.lock([wt.repoRoot, 'git:' + common], () => cleanup(host, m, request.batchId, request.commit, false)));
        } catch (error) {
          items.push(recordCleanupFailure(host, cleanupFailure(host, m, error), wt, request.batchId, request.commit, false));
        }
      }
      const first = members[0]!;
      const w = host.tracker.get(first.runId, false)?.worktree;
      const checks = w?.agentMerge?.manual?.delivery?.checks.length && items.every(i => i.status === 'removed')
        ? await commonGitDirectory(w.repoRoot).then(common => host.lock([w.repoRoot, 'git:' + common],
          () => cleanupVerifications(host, first.sessionId, request.batchId, request.commit, () => true))).catch(() => undefined)
        : undefined;
      return { ok: true, action: 'cleanup', batchId: request.batchId, commit: request.commit, items, ...(checks?.length && { checks }) };
    }
    const entries: Bound[] = [];
    for (const m of members) entries.push(await bind(host, m, 'merge'));
    if (request.action === 'targets') {
      const targets = await Promise.all(entries.map(async e => {
        const { heads, preferred } = await localTargets(e.wt.repoRoot);
        e.check();
        return { ...e.member, repoId: e.repoId, refs: [...heads.keys()].map(targetRef), ...(preferred && { preferred: targetRef(preferred) }) };
      }));
      return { ok: true, action: 'targets', targets };
    }
    return await host.lock(entries.flatMap(e => [e.wt.repoRoot, 'git:' + e.common]), () => submit(host, entries, request));
  } catch (error) {
    return { ok: false, error: reason(error),
      ...(error instanceof MergeDecisionRequired && error.sourceIndices && 'members' in request &&
        { affectedRuns: error.sourceIndices.map(i => request.members[i]!.runId) }),
      ...((error instanceof MergeDecisionRequired || error instanceof CheckoutConflict) &&
      { paths: error.paths }) };
  }
}

// Preserve the exact journal and its historical outcome on any refusal.
// Never change a concurrently active publication or a newer turn.
export function recoveryFailure(host: Host, members: ManualMember[], error: unknown) {
  const code = reason(error);
  if (host.signal.aborted || code === 'repository_busy') return;
  const changes = members.flatMap(member => {
    const run = host.tracker.get(member.runId, false);
    const wt = run?.worktree, r = wt?.agentMerge;
    if (!run || run.sessionId !== member.sessionId || run.turns !== member.turn || !wt || !r ||
        r.turn !== member.turn || !pendingPublication(wt) || r.recoveryError === code) return [];
    const now = Date.now();
    const receipt: WorktreeAgentMerge = { ...r, recoveryError: code, stageAt: now,
      ...(r.stage !== 'complete' && { stage: 'awaiting_decision' }),
      ...(r.status === 'processing' && { status: 'needs_attention' }),
      ...(r.attempt && !r.attempt.finishedAt && { attempt: { ...r.attempt, finishedAt: now } }) };
    return [{ runId: member.runId, worktree: { ...wt, agentMerge: receipt } }];
  });
  if (changes.length) save(host, changes);
}

/** Recovery can only complete a sync witnessed by Git. It cannot publish or revert a ref. */
export async function recoverPublished(host: Host, members: ManualMember[]) {
  if (!members.length) return;
  const entries: Bound[] = [];
  for (const member of members) entries.push(await bind(host, member, 'recover'));
  const first = entries[0]!;
  const journal = first.wt.agentMerge;
  if (!journal || journal.revertedBy || journal.backupsRestored) throw new Error('invalid_journal');
  const name = recordedTarget(journal);
  if (entries.length === 1 && unsentRevertWait(first.wt)) {
    const { member, wt, common } = first;
    return host.lock([wt.repoRoot, 'git:' + common], async () => {
      if (journal.turn !== member.turn ||
          !isDeepStrictEqual(host.tracker.turnResult(member.runId, member.turn)?.agentMerge, journal))
        throw new Error('invalid_journal');
      if (await targetHead(wt.repoRoot, name) !== journal.commit) throw new Error('publication_unconfirmed');
      await first.renew();
      first.check();
      const { retryWhenIdle, firstWaitAt, recoveryError, ...history } = journal;
      // Only close the interrupted wait. Never replay either Git operation.
      save(host, [first.change({ ...wt, agentMerge: { ...history, stage: 'complete',
        stageAt: Date.now(), reason: 'revert_not_started' } })]);
    });
  }
  const reverting = !!(journal.plannedRevert || journal.revertSync);
  const plan = reverting ? journal.revertSync : journal.checkoutSync;
  const commit = (reverting ? journal.plannedRevert : journal.plannedCommit) ?? plan?.commit;
  if (!commit || !isMergeOid(commit) || (plan && plan.commit !== commit)) throw new Error('invalid_journal');
  for (const e of entries) {
    const { wt, member } = e;
    const r = wt.agentMerge;
    if (!r || !pendingPublication(wt) || r.turn !== member.turn || r.revertedBy || r.backupsRestored ||
        r.batchId !== journal.batchId || e.common !== first.common || recordedTarget(r) !== name ||
        !isDeepStrictEqual(reverting ? r.revertSync : r.checkoutSync, plan) ||
        !isDeepStrictEqual(host.tracker.turnResult(member.runId, member.turn)?.agentMerge, r)) throw new Error('invalid_journal');
    if (reverting) {
      if (wt.status !== 'merged' || r.manual || !isMergeOid(r.commit) || r.commit !== wt.mergeCommit ||
          r.outcome !== 'newly_merged' || (r.plannedRevert && r.plannedRevert !== commit)) throw new Error('invalid_journal');
    } else if (wt.status !== 'active' || r.stage === 'complete' ||
        ['acknowledged', 'ai_covered', 'skipped'].includes(r.outcome ?? '') || r.plannedRevert || r.revertSync ||
        (r.commit && r.commit !== commit) || (r.plannedCommit && r.plannedCommit !== commit)) throw new Error('invalid_journal');
    if (r.manual) {
      verifyProof(e, r.manual);
      if (!plan || r.manual.memberCount !== members.length || r.manual.targetRef !== targetRef(name) ||
          r.plannedCommit !== commit || !r.batchId || !r.snapshot) throw new Error('invalid_journal');
    } else if (journal.manual) throw new Error('invalid_journal');
  }
  const repo = first.wt.repoRoot;
  const check = (path?: string) => entries.forEach(e => e.check(path));
  const reauthorize = async () => {
    await Promise.all(entries.map(e => e.renew()));
    check(plan?.checkout ?? undefined);
  };
  await host.lock(entries.flatMap(e => [e.wt.repoRoot, 'git:' + e.common]), async () => {
    await reauthorize();
    if (await targetHead(repo, name) !== commit) throw new Error('publication_unconfirmed');
    if (reverting) await verifyRevertParent(repo, journal.commit!, commit);
    if (plan) await finishCheckoutSync(repo, plan, () => check(), check, journal.manual ? 'published' : 'legacy', undefined, undefined, reauthorize);
    else await verifyCommitOnly(repo, name, commit, check);
    for (const { wt } of entries) {
      const proof = wt.agentMerge?.manual;
      if (proof) await checkManualSource(wt, proof, commit);
    }
    if (await targetHead(repo, name) !== commit) throw new Error('target_changed');
    await reauthorize();
    save(host, entries.map(e => {
      if (!reverting) return complete(e, e.wt.agentMerge!, commit);
      const { recoveryError, retryWhenIdle, firstWaitAt, ...history } = e.wt.agentMerge!;
      return e.change({ ...e.wt, agentMerge: { ...history, revertedBy: commit, status: 'merged',
        stage: 'complete', stageAt: Date.now(), reason: 'reverted_by_user' } });
    }));
    if (!reverting && journal.manual?.delivery?.autoCleanup && journal.batchId && preference(host))
      await cleanupVerifications(host, members[0]!.sessionId, journal.batchId, commit, () => preference(host));
  });
}
