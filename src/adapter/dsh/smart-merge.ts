import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, posix, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import { isLocalAgentRunLive, type LocalAgentRunSnapshot, type LocalAgentWorktreeInfo,
  type SmartMergeItem, type WorktreeAgentMerge } from '../../core/local-agent-runs.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';
import { applySmartMerge, prepareSmartMerge, removeIntegratedWorktree } from './local-agent-worktree.ts';
import { mergeReviewInput, reviewMergeBatch, type MergeReviewInput, type MergeVerdict } from './reviewed-dispatch.ts';

interface MergeHost {
  ctx: Context;
  tracker: LocalAgentRunTracker;
  baseDir: string | undefined;
  signal: AbortSignal;
  isRoot(owner: Agent): boolean;
  allowed(runId: string): boolean;
  cleanup(): boolean;
  assertReviewer(provider: string): void;
}

interface Candidate {
  run: LocalAgentRunSnapshot;
  wt: LocalAgentWorktreeInfo;
  turn: number;
  receipt: WorktreeAgentMerge;
  plan?: Awaited<ReturnType<typeof prepareSmartMerge>>;
  input?: MergeReviewInput;
}

function eligible(run: LocalAgentRunSnapshot) {
  return run.phase === 'completed' && !run.readOnly && !!run.worktree?.directoryIdentity &&
    !run.queuedPrompts?.length && run.receipt?.source === 'worker' && !run.receipt.policyDenials &&
    (run.receipt.delivery === 'answer' || run.receipt.delivery === 'report') && run.receipt.acceptance !== 'incomplete';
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
export async function smartMergeBatch(host: MergeHost, sessionId: string, selected: LocalAgentRunSnapshot[]) {
  const { ctx, tracker } = host;
  const owner = ctx.agents?.get?.(SessionId(sessionId));
  const model = owner?.model.current();
  const route = model && { provider: model.provider, model: model.model };
  const items = new Map<string, SmartMergeItem>();
  const ready: Candidate[] = [];
  const heads = new Map<string, string>();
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
    if (!eligible(live) || !host.allowed(live.runId)) throw new Error('run_ineligible');
    if (!host.baseDir || dirname(c.wt.path) !== host.baseDir || c.wt.branch !== 'octopus/' + basename(c.wt.path))
      throw new Error('checkout_changed');
    if (!owner || ctx.agents.get(SessionId(sessionId)) !== owner || !host.isRoot(owner)) throw new Error('owner_unavailable');
    assertWritable(ctx, owner, [c.wt.repoRoot, ...(c.plan ? [c.plan.common] : [])]);
    const liveRoute = owner.model.current();
    if (!liveRoute || liveRoute.provider !== route?.provider || liveRoute.model !== route?.model) throw new Error('review_route_changed');
    if (c.input) {
      host.assertReviewer(liveRoute.provider);
      if (!isDeepStrictEqual(c.input, mergeReviewInput(live, c.input.snapshot, c.input.patch))) throw new Error('task_context_changed');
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
    tracker.upsertTranscript(runId, { id: 'agent-merge-' + c.turn, at: Date.now(), kind: 'status',
      title: receipt.status === 'merged' ? 'Local integration verified' : 'Integration requires attention',
      detail: [receipt.reason, receipt.commit, receipt.reviewer, receipt.snapshot].filter(Boolean).join('\n'),
      tone: receipt.status === 'merged' ? 'success' : 'warning' });
    tracker.assertRunPersisted(runId);
    items.set(runId, { ...receipt, runId });
  }

  function attention(c: Candidate, error: unknown) {
    const receipt = { ...c.receipt, status: 'needs_attention' as const,
      reason: (error instanceof Error ? error.message : String(error)).slice(0, 500) };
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
      items.set(runId, { runId, turn, status: 'needs_attention', reason: 'run_changed' });
      continue;
    }
    const prior = run.worktree.agentMerge;
    if (prior?.turn === turn) {
      tracker.assertRunPersisted(runId);
      items.set(runId, { ...prior, runId, status: prior.status === 'processing' ? 'needs_attention' : prior.status });
      continue;
    }
    const c: Candidate = { run, wt: run.worktree, turn, receipt: { ...batch, turn, status: 'processing' } };
    try {
      authorize(c);
      save(c);
      c.plan = await prepareSmartMerge(c.wt);
      const head = heads.get(c.wt.repoRoot);
      if (head !== undefined && head !== c.plan.main) throw new Error('target_changed');
      heads.set(c.wt.repoRoot, c.plan.main);
      if (!c.plan.external) c.input = mergeReviewInput(run, c.plan.snapshot, c.plan.patch);
      authorize(c);
      ready.push(c);
    } catch (err) { attention(c, err); }
  }

  const paths = new Map<string, string>();
  const overlaps = new Set<string>();
  for (const c of ready) {
    if (!c.input) continue;
    for (const path of c.plan!.changedPaths) {
      const key = JSON.stringify([c.wt.repoRoot, path]);
      const sharing = paths.get(key);
      if (sharing) {
        overlaps.add(c.run.runId);
        overlaps.add(sharing);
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
          overlaps.add(c.run.runId);
          overlaps.add(sharing);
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
    if (overlaps.has(c.run.runId)) { attention(c, 'overlapping_changes'); continue; }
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
      const decisions = await reviewMergeBatch(ctx, route, Array.from(inputs.values(), c => c.input!), host.signal, input => {
        const c = inputs.get(input.runId)!;
        try { authorize(c); return true; } catch (err) { attention(c, err); return false; }
      });
      for (const [id, verdict] of decisions) verdicts.set(id, verdict);
    } catch (err) {
      for (const c of inputs.values()) if (!items.has(c.run.runId)) attention(c, err);
    }
  }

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
        save(c);
      }
      const merged = await applySmartMerge(c.wt, plan, heads.get(c.wt.repoRoot)!, () => authorize(c));
      if (!merged.external) heads.set(c.wt.repoRoot, merged.commit);
      const wt = { ...c.wt, status: 'merged' as const, mergeCommit: merged.commit, mergedSourceCommit: merged.sourceCommit,
        mergedAt: Date.now(), mergedVia: merged.external ? 'external' as const : 'agent' as const };
      const receipt: Omit<SmartMergeItem, 'runId'> = { ...c.receipt, status: 'merged', commit: merged.commit,
        ...(merged.external ? { reason: 'verified_external' } : {}), cleanup: 'retained' };
      current(c, 'active');
      if (host.cleanup() && existsSync(wt.path)) {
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
  return { ok: true as const, items: selected.map(run => items.get(run.runId)!) };
}
