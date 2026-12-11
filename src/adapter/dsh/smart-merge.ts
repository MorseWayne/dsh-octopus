import { randomUUID, randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, posix, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import { isLocalAgentRunLive, type LocalAgentRunSnapshot, type LocalAgentWorktreeInfo,
  type SmartMergeDecision, type SmartMergeItem, type WorktreeAgentMerge } from '../../core/local-agent-runs.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';
import { applySmartMerge, prepareSmartMerge, removeIntegratedWorktree, MergeDecisionRequired, checkMergeDecision,
  preparePinnedResolution, verifyPreparedResolution, verifyResolutionPlan, type PinnedResolution } from './local-agent-worktree.ts';
import { mergeReviewInput, reviewMergeBatch, type MergeReviewInput, type MergeVerdict } from './reviewed-dispatch.ts';

export interface MergeHost {
  ctx: Context;
  tracker: LocalAgentRunTracker;
  baseDir: string | undefined;
  signal: AbortSignal;
  isRoot(owner: Agent): boolean;
  allowed(runId: string): boolean;
  cleanup(): boolean;
  assertReviewer(provider: string): void;
  resolver(run: LocalAgentRunSnapshot, owner: Agent): {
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
}

function recordMergeNotice(tracker: LocalAgentRunTracker, runId: string, receipt: WorktreeAgentMerge) {
  let title = 'Integration requires attention';
  if (receipt.stage === 'resolving') title = 'Resolving integration conflict';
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
    (run.receipt.delivery === 'answer' || run.receipt.delivery === 'report') && run.receipt.acceptance !== 'incomplete';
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

// The caller holds every selected repo's Host write lock through persistence and cleanup.
export async function smartMergeBatch(host: MergeHost, sessionId: string, selected: LocalAgentRunSnapshot[],
  resolution?: { pinned: PinnedResolution; receipt: WorktreeAgentMerge; checkOriginal: () => Promise<void> }) {
  const { ctx, tracker } = host;
  const owner = ctx.agents?.get?.(SessionId(sessionId));
  const model = owner?.model.current();
  const route = model && { provider: model.provider, model: model.model };
  const items = new Map<string, SmartMergeItem>();
  const ready: Candidate[] = [];
  const heads = new Map<string, string>();
  const decisions = new Map<string, Candidate>();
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
    // A missing/incomplete worker report is not permission to merge code, but
    // it need not hide verifiable commits or a legitimate human acknowledgement.
    const inspectOnly = !resolution && !c.input && live.phase === 'completed' && !live.readOnly &&
      !!live.worktree?.directoryIdentity && !live.queuedPrompts?.length;
    if ((!eligible(live) && !inspectOnly) || !host.allowed(live.runId)) throw new Error('run_ineligible');
    assertCheckoutOwner(host, c.run.runId, c.wt);
    if (!owner || owner.session.id !== sessionId || ctx.agents.get(SessionId(sessionId)) !== owner || !host.isRoot(owner)) throw new Error('owner_unavailable');
    assertWritable(ctx, owner, [c.wt.repoRoot, ...(c.plan ? [c.plan.common] : [])]);
    if (c.input) {
      const liveRoute = owner.model.current();
      if (!liveRoute || liveRoute.provider !== route?.provider || liveRoute.model !== route?.model) throw new Error('review_route_changed');
      host.assertReviewer(liveRoute.provider);
      if (!isDeepStrictEqual(c.input, mergeReviewInput(live, c.input.snapshot, c.input.patch, resolution?.pinned.originalPatch))) throw new Error('task_context_changed');
    }
    tracker.assertRunPersisted(live.runId);
  }

  function save(c: Candidate, wt = c.wt) {
    tracker.updateWorktree(c.run.runId, { ...wt, agentMerge: c.receipt });
    tracker.assertRunPersisted(c.run.runId);
  }

  function finish(c: Candidate, receipt: Omit<SmartMergeItem, 'runId'>, wt = c.wt) {
    const runId = c.run.runId;
    c.receipt = receipt;
    save(c, wt);
    recordMergeNotice(tracker, runId, receipt);
    items.set(runId, { ...receipt, runId });
  }

  function attention(c: Candidate, error: unknown) {
    const unsafeConflict = error instanceof MergeDecisionRequired && error.outcome === 'conflict' && !eligible(c.run);
    if (unsafeConflict) error = new Error('run_ineligible');
    const decision = error instanceof MergeDecisionRequired && !resolution ? error : undefined;
    const receipt: WorktreeAgentMerge = { ...c.receipt, status: 'needs_attention', stage: 'awaiting_decision',
      outcome: decision?.outcome ?? 'blocked', decisionToken: randomBytes(16).toString('base64url'),
      ...(decision && { paths: decision.paths.slice(0, 32).map(path => path.slice(0, 512)), snapshot: decision.snapshot }),
      reason: (error instanceof Error ? error.message : String(error)).slice(0, 500) };
    // A closed checkout or a newer turn owns its own receipt.
    try { current(c, 'active'); } catch {
      items.set(c.run.runId, { ...receipt, runId: c.run.runId });
      return;
    }
    if (decision) decisions.set(c.run.runId, c);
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
    const c: Candidate = { run, wt: run.worktree, turn, receipt: { ...(resolution?.receipt ?? batch),
      targetBranch: run.worktree.baseBranch, turn, status: 'processing', stage: 'checking' } };
    if (prior?.turn === turn && !resolution) {
      tracker.assertRunPersisted(runId);
      // Old attention receipts had no decision identity. Upgrade the selected
      // row on demand so it can be skipped without replaying a rejected review.
      const legacy = prior.status === 'needs_attention' && !prior.stage;
      if (legacy && !['uncertain_baseline', 'target_dirty', 'conflict', 'diverged', 'run_ineligible', 'external_merge_unverified', 'overlapping_changes'].includes(prior.reason ?? '')) {
        finish(c, { ...batch, ...prior, targetBranch: c.wt.baseBranch, stage: 'awaiting_decision',
          outcome: 'blocked', decisionToken: randomBytes(16).toString('base64url') });
        continue;
      }
      if (!legacy && (prior.stage !== 'awaiting_decision' || (prior.outcome !== 'diverged' && prior.outcome !== 'conflict'))) {
        items.set(runId, { ...prior, runId });
        continue;
      }
      // Explicit refresh can discover a subsequent external integration.
      try {
        authorize(c);
        c.plan = await prepareSmartMerge(c.wt);
      } catch (err) {
        if (err instanceof MergeDecisionRequired && err.snapshot === prior.snapshot && err.outcome === prior.outcome) {
          items.set(runId, { ...prior, runId });
          c.receipt = prior;
          decisions.set(runId, c);
        } else attention(c, err);
        continue;
      }
    }
    try {
      current(c, 'active');
      save(c);
      authorize(c);
      await resolution?.checkOriginal();
      c.plan ??= await prepareSmartMerge(resolution?.pinned.checkout ?? c.wt);
      if (!c.plan.external && !eligible(run)) throw new Error('run_ineligible');
      if (resolution) await verifyResolutionPlan(resolution.pinned, c.plan);
      const head = heads.get(c.wt.repoRoot);
      if (head !== undefined && head !== c.plan.main) throw new Error('target_changed');
      heads.set(c.wt.repoRoot, c.plan.main);
      if (!c.plan.external) c.input = mergeReviewInput(run, c.plan.snapshot, c.plan.patch, resolution?.pinned.originalPatch);
      authorize(c);
      ready.push(c);
    } catch (err) { attention(c, err); }
  }

  const paths = new Map<string, string>();
  const overlaps = new Map<string, Set<string>>();
  const recordOverlap = (id: string, path: string) => {
    const affected = overlaps.get(id) ?? new Set<string>();
    affected.add(path);
    overlaps.set(id, affected);
  };
  for (const c of ready) {
    if (!c.input) continue;
    for (const path of c.plan!.changedPaths) {
      const key = JSON.stringify([c.wt.repoRoot, path]);
      const sharing = paths.get(key);
      if (sharing) {
        recordOverlap(c.run.runId, path);
        recordOverlap(sharing, path);
      } else paths.set(key, c.run.runId);
    }
  }
  // Git paths can collide even when one patch adds a file and another adds its child.
  for (const c of ready) {
    if (!c.input) continue;
    for (const path of c.plan!.changedPaths) {
      for (let parent = posix.dirname(path); parent !== '.'; parent = posix.dirname(parent)) {
        const sharing = paths.get(JSON.stringify([c.wt.repoRoot, parent]));
        if (sharing && sharing !== c.run.runId) {
          recordOverlap(c.run.runId, path);
          recordOverlap(sharing, parent);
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
    if (!c.input) continue;
    const affected = overlaps.get(c.run.runId);
    if (affected) {
      c.receipt.paths = [...affected].slice(0, 32).map(path => path.slice(0, 512));
      attention(c, 'overlapping_changes');
      continue;
    }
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
    if (items.has(runId)) continue;
    try {
      authorize(c);
      const plan = c.plan!;
      if (c.input) {
        const verdict = verdicts.get(runId);
        if (!verdict) throw new Error('invalid_review');
        c.receipt = { ...c.receipt, reviewer: route!.provider + '/' + route!.model, snapshot: plan.snapshot,
          reason: verdict.reason, evidence: verdict.evidence };
        if (!verdict.approved) throw new Error(verdict.reason);
        c.receipt.stage = 'merging';
        save(c);
      }
      const merged = await applySmartMerge(resolution?.pinned.checkout ?? c.wt, plan, heads.get(c.wt.repoRoot)!,
        () => authorize(c), resolution?.checkOriginal);
      if (!merged.external) {
        heads.set(c.wt.repoRoot, merged.commit);
        advanced.add(c.wt.repoRoot);
      }
      const wt = { ...c.wt, status: 'merged' as const, mergeCommit: merged.commit, mergedSourceCommit: merged.sourceCommit,
        mergedAt: Date.now(), mergedVia: merged.external ? 'external' as const : 'agent' as const };
      const receipt: Omit<SmartMergeItem, 'runId'> = { ...c.receipt, status: 'merged', stage: 'complete',
        outcome: merged.external ? 'already_integrated' : 'newly_merged', commit: merged.commit,
        ...(merged.external ? { reason: 'verified_external' } : {}), cleanup: 'retained' };
      current(c, 'active');
      if (!resolution && host.cleanup() && existsSync(wt.path)) {
        // Persist proof before any deletion. A crash here leaves a verified, retained checkout.
        c.receipt = receipt;
        save(c, wt);
        try {
          await removeIntegratedWorktree(wt, host.baseDir!, () => {
            authorize(c, 'merged');
            if (!host.cleanup()) throw new Error('cleanup_disabled');
          });
          receipt.cleanup = 'removed';
        } catch { /* Keep the verified merge and its checkout. */ }
        current(c, 'merged');
      }
      finish(c, receipt, wt);
    } catch (err) { attention(c, err); }
  }
  // A verified sibling may have advanced the destination while this item
  // waited. Issue a fresh token only after inspecting the current checkout.
  for (const c of [...decisions.values()]) {
    if (!advanced.has(c.wt.repoRoot)) continue;
    try {
      authorize(c);
      await prepareSmartMerge(c.wt);
      attention(c, 'decision_stale');
    } catch (error) {
      if (!(error instanceof MergeDecisionRequired) || error.snapshot !== c.receipt.snapshot) attention(c, error);
    }
  }
  return { ok: true as const, items: selected.map(run => items.get(run.runId)!) };
}

/** The authenticated UI is the sole caller. The caller holds the repository lock. */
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
  if (action === 'resolve' && run.turns === turn + 1 && prior.turn === run.turns) {
    const original = tracker.turnResult(runId, turn)?.agentMerge;
    if (original?.batchId === batchId && original.decisionToken === decisionToken && original.reason === 'resolution_requested')
      return reply(prior);
  }
  if (prior.turn !== turn || (run.turns ?? 1) !== turn || prior.decisionToken !== decisionToken) return stale;
  if ((action === 'acknowledge' && prior.outcome === 'acknowledged') || (action === 'skip' && prior.outcome === 'skipped'))
    return reply(prior);
  if (wt.status !== 'active' || isLocalAgentRunLive(run.phase) || prior.stage !== 'awaiting_decision' ||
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
  if (action === 'skip') return save({ ...prior, outcome: 'skipped', reason: 'user_skipped', stage: 'complete', cleanup: 'retained' });
  if (action === 'acknowledge') return save({ ...prior, status: 'merged', outcome: 'acknowledged', reason: 'user_acknowledged',
    stage: 'complete', cleanup: 'retained' }, { ...wt, status: 'merged', acknowledgedWithoutProof: true, mergedAt: Date.now() });

  let expectedTurn = turn;
  try {
    if (!eligible(run)) throw new Error('run_ineligible');
    const route = owner.model.current();
    if (!route) throw new Error('owner_model_unavailable');
    host.assertReviewer(route.provider);
    const resolver = host.resolver(run, owner);
    save({ ...prior, stage: 'resolving', status: 'processing', reason: 'resolution_requested' });
    const pinned = await preparePinnedResolution(wt, prior.snapshot!, () => authorize(turn));
    const checkOriginal = async () => {
      if (!resolver.allowed()) throw new Error('resolver_authority_changed');
      authorize(expectedTurn);
      const decision = await checkMergeDecision(wt, prior.snapshot!);
      assertWritable(host.ctx, owner, [wt.repoRoot, decision.common]);
      if (decision.outcome !== 'conflict') throw new Error('snapshot_changed');
      authorize(expectedTurn);
    };
    await checkOriginal();
    const original = mergeReviewInput(run, prior.snapshot!, pinned.originalPatch);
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
    const receipt: WorktreeAgentMerge = { batchId, ...(prior.batchStartedAt && { batchStartedAt: prior.batchStartedAt }),
      targetBranch: wt.baseBranch, turn: expectedTurn, status: 'processing', stage: 'checking' };
    const result = await smartMergeBatch(host, sessionId, [settled], { receipt, pinned, checkOriginal });
    return { ok: true as const, item: result.items[0]! };
  } catch (error) {
    const live = tracker.get(runId, false);
    if (!live || live.sessionId !== sessionId || isLocalAgentRunLive(live.phase) || live.worktree?.status !== 'active' ||
        live.worktree.agentMerge?.batchId !== batchId || live.worktree.path !== wt.path ||
        live.worktree.directoryIdentity !== wt.directoryIdentity || live.worktree.branch !== wt.branch ||
        live.worktree.repoRoot !== wt.repoRoot || live.worktree.baseBranch !== wt.baseBranch ||
        (live.turns !== turn && (live.turns !== turn + 1 || live.worktree.agentMerge.stage !== 'resolving'))) return stale;
    return save({ ...prior, turn: live.turns ?? turn, status: 'needs_attention', stage: 'awaiting_decision', outcome: 'blocked',
      reason: String(error instanceof Error ? error.message : error).slice(0, 500), decisionToken: randomBytes(16).toString('base64url') }, live.worktree);
  }
}
