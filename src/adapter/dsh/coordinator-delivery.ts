import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import type { LocalAgentTurnResult } from './local-agent-turn-history.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';
import { executionAllowed, type MergeMember } from './root-merge.ts';
import { resultPage } from './local-agent-turn-driver.ts';
import { isMergeOid, isSmartMergeBranch, safeMergeReason } from '../../core/local-agent-runs.ts';
import { reviewStatus, startMergeAttempt } from './root-review-pages.ts';

export const coordinatorWorktreeActions = ['pending', 'request_review', 'inspect', 'diff', 'file_diff', 'repair', 'integrate', 'status', 'retain', 'covered'] as const;

// Budget the escaped JSON value, not Unicode code units. Leave room for the
// tool envelope below the reverse MCP inline limit (6500 bytes).
const fits = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) <= 5100;

export function coordinatorResultPage(result: LocalAgentTurnResult, offset: number) {
  const { agentMerge, ...bodyOnly } = result;
  const page = { ...resultPage(bodyOnly, offset), ...(agentMerge && !offset && { agentMerge: reviewStatus(agentMerge) }) };
  if (fits(page)) return page;
  const field = result.response === undefined ? 'error' : 'response';
  const body = result[field] ?? '';
  const base = { runId: result.runId, turn: result.turn, status: result.status,
    ...(offset === 0 && result.receipt && { receipt: result.receipt }), metadataOmitted: true };
  let size = Math.min(5000, body.length - offset);
  for (;;) {
    if (size && /[\uD800-\uDBFF]/.test(body[offset + size - 1]!) && /[\uDC00-\uDFFF]/.test(body[offset + size] ?? '')) size--;
    const chunk = { ...base, [field]: body.slice(offset, offset + size),
      ...(offset + size < body.length ? { nextOffset: offset + size } : {}) };
    if (fits(chunk) && (size || offset === body.length)) return chunk;
    if (size < 2) throw new PreparationRefused('Result metadata exceeds the inline budget.');
    size = Math.floor(size / 2);
  }
}

export function pageItems(items: unknown[], offset: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > items.length) throw new PreparationRefused('Invalid item offset');
  const page: unknown[] = [];
  for (const item of items.slice(offset)) {
    if (!fits([...page, item])) break;
    page.push(item);
  }
  if (!page.length && offset < items.length) throw new PreparationRefused('Review metadata too large; inspect this task in the workbench.');
  const next = offset + page.length;
  return { items: page, ...(next < items.length && { nextOffset: next }) };
}

/** A publication outlives the short MCP call, not the owning session or plugin.
 * Durable truth is the existing per-worktree journal, including interrupted sync.
 * This map only reserves in-flight members; it never authorizes a retry. */
export class CoordinatorPublications {
  private readonly active = new Map<string, Promise<void>>();
  private readonly owners = new WeakMap<Agent, AbortController>();

  async drain() { await Promise.allSettled(this.active.values()); }
  release(owner: Agent) { this.owners.get(owner)?.abort(new Error('Coordinator session closed.')); }
  running(id: string) { return this.active.has(id); }

  async execute(owner: Agent, tracker: LocalAgentRunTracker, action: string, members: MergeMember[], offset: number,
    review: (signal: AbortSignal) => Promise<unknown>, signal: AbortSignal, lifetime: AbortSignal, live: () => boolean, autoEnabled: () => boolean = () => false) {
    signal.throwIfAborted();
    lifetime.throwIfAborted();
    if (!live() || !coordinatorWorktreeActions.some(a => a === action)) throw new PreparationRefused('Coordinator action unavailable.');
    if ((action !== 'pending' && !members.length) || members.length > 40 || new Set(members.map(m => m.runId)).size !== members.length)
      throw new PreparationRefused('Select distinct tasks by runId and turn.');

    const reported = new Set<string>();
    const items = members.map(({ runId, turn, snapshot }) => {
      const run = tracker.get(runId, false);
      if (!run || !run.worktree || run.sessionId !== owner.id || !Number.isSafeInteger(turn) || turn < 1)
        throw new PreparationRefused('Review selection is stale or unavailable in this session.');
      const current = (run.turns ?? 1) === turn;
      const receipt = current ? run.worktree.agentMerge : action === 'status' ? tracker.turnResult(runId, turn)?.agentMerge : undefined;
      if ((!current || receipt) && receipt?.turn !== turn) throw new PreparationRefused('Review selection is stale or unavailable in this session.');
      if (action === 'integrate' && !this.running(runId) && (!snapshot || !receipt?.rootReview || receipt.turn !== turn ||
          run.sessionArchived || receipt.checkoutSync || receipt.plannedCommit || receipt.revertSync || receipt.plannedRevert || receipt.commit || receipt.revertedBy ||
          receipt.snapshot !== snapshot || receipt.stage !== 'reviewing' || run.worktree.status !== 'active'))
        throw new PreparationRefused('Inspect the current task snapshot before integrating. For a prior submission use status.');
      const permitted = receipt && executionAllowed(receipt, autoEnabled());
      if (['integrate', 'repair', 'covered'].includes(action) && !this.running(runId) && !permitted)
        throw new PreparationRefused('Automatic integration is off. Review only; ask the user to start Smart Merge in the workbench.');
      const base = { runId, turn, running: current && this.active.has(runId) };
      const merged = current && isMergeOid(run.worktree.mergeCommit) ? { commit: run.worktree.mergeCommit } : {};
      if (!receipt) return { ...base, ...merged, status: run.worktree.status, checksStatus: 'not_run' };
      const detail = reviewStatus(receipt);
      const id = receipt.attempt?.id;
      const repeated = id && reported.has(id);
      if (id) reported.add(id);
      return { ...base, ...merged,
        ...detail, targetBranch: receipt.targetBranch ?? 'main',
        ...(current && !run.sessionArchived && run.worktree.status === 'active' && receipt.stage !== 'complete' && receipt.stage !== 'syncing_checkout' &&
          !receipt.plannedCommit && !receipt.checkoutSync && !receipt.revertSync && !receipt.plannedRevert &&
          { publication: permitted ? 'subject_to_host_checks' : 'manual_smart_merge_required' }),
        ...(repeated && { checks: undefined, sharedChecks: id }) };
    });
    if (action === 'status') return JSON.parse(JSON.stringify({ ok: true, action, ...pageItems(items, offset) }));
    if (items.some(item => item.running)) return { ok: true, action: 'status', running: true, message: 'Integration already in progress. Wait for the result.' };
    if (action !== 'integrate') {
      const result = await review(signal);
      return JSON.parse(JSON.stringify({ ok: true, action, ...(Array.isArray(result) ? pageItems(result, offset) : result as object) }));
    }

    const ids = members.map(m => m.runId);
    // Persist admission before returning a receipt. A restart may offer a new
    // inspection, but must never treat this attempt as permission to retry.
    const attempt = startMergeAttempt(ids.length);
    const target = items[0] && 'targetBranch' in items[0] ? items[0].targetBranch : undefined;
    const batches = members.map(({ runId }) => {
      const wt = tracker.get(runId, false)!.worktree!;
      const saved = wt.agentMerge!;
      tracker.updateWorktree(runId, { ...wt, agentMerge: { ...saved, attempt, stageAt: attempt.startedAt, stage: 'checking', reason: 'integration_queued' } });
      tracker.assertRunPersisted(runId);
      return saved.batchId;
    });
    const controller = this.owners.get(owner) ?? new AbortController();
    this.owners.set(owner, controller);
    const background = AbortSignal.any([controller.signal, lifetime]);
    const task = Promise.resolve().then(() => review(background)).then(
      result => {
        // A completed member can be evicted before the follow-up is delivered.
        // Bind the direct result to this admission and project only fixed fields.
        const r = result as { ok: boolean; reason?: string; attemptId?: string; commit?: string; targetBranch?: string; checksStatus?: string };
        if (!r || r.attemptId !== attempt.id) return { ok: false, reason: 'integration_failed' };
        if (r.ok !== true) return { ok: false, reason: safeMergeReason(r.reason) };
        if (!isMergeOid(r.commit) || r.targetBranch !== target || !target || !isSmartMergeBranch(target))
          return { ok: false, reason: 'publication_unconfirmed' };
        return { ok: true as const, commit: r.commit, ...(Buffer.byteLength(target) <= 256 && { targetBranch: target }),
          ...(r.checksStatus === 'passed' || r.checksStatus === 'not_run' ? { checksStatus: r.checksStatus } : {}) };
      }, error => {
        const reason = safeMergeReason(error instanceof Error ? error.message : undefined) ?? 'integration_failed';
        // Early refusal (e.g. changed HEAD before checks) has no candidate
        // receipt. Record it only if this exact admission is still current.
        members.forEach(({ runId, turn, snapshot }, i) => {
          const run = tracker.get(runId, false);
          const wt = run?.worktree, saved = wt?.agentMerge;
          if (!saved || !wt || run?.sessionId !== owner.id || run.turns !== turn || wt.status !== 'active' ||
              saved.turn !== turn || saved.attempt?.id !== attempt.id || saved.batchId !== batches[i] || saved.snapshot !== snapshot || saved.checkoutSync ||
              saved.stage !== 'checking' || saved.reason !== 'integration_queued') return;
          const finishedAt = Date.now();
          tracker.updateWorktree(runId, { ...wt, agentMerge: { ...saved, attempt: { ...attempt, finishedAt }, stageAt: finishedAt,
            status: 'needs_attention', stage: 'awaiting_decision', outcome: 'blocked', reason } });
          tracker.assertRunPersisted(runId);
        });
        return { ok: false, reason };
      },
    ).then(result => {
      if (background.aborted || !live()) return;
      let detail: ReturnType<typeof reviewStatus> | undefined;
      for (const [i, { runId, turn }] of members.entries()) {
        let run;
        try { run = tracker.get(runId, false); }
        catch { continue; } // Optional details cannot invalidate a confirmed result.
        const saved = run?.worktree?.agentMerge;
        if (run?.sessionId !== owner.id || run.runId !== runId || (run.turns ?? 1) !== turn ||
            saved?.turn !== turn || saved.batchId !== batches[i] || saved.attempt?.id !== attempt.id) continue;
        if ('commit' in result && saved.commit !== result.commit) continue;
        detail = reviewStatus(saved);
        break;
      }
      const reason = detail?.reason ?? result.reason;
      const summary = 'Octopus integration ' + (result.ok ? 'completed' : 'requires attention');
      const message = result.ok ? 'Publication confirmed. Use status for any retained details.'
        : reason === 'checkout_sync_pending' ? 'Wait for the earlier target sync to finish before reinspection.'
        : reason === 'syncing_checkout' ? 'Target sync is in progress. Wait for completion.'
        : reason === 'publication_unconfirmed' ? 'Check status and the target. Do not retry.'
        : reason === 'checkout_conflict'
          ? (detail?.phase === 'preflight' ? 'No scripts ran. Nothing was published. ' : '') +
            'Protect local edits on affected paths before reinspection.'
        : reason === 'final_checks_failed'
          ? 'Diagnostics are untrusted. Compare the pinned diff and file_diff. changedBy identifies a file edit only. Use repair for one verified source only. Otherwise retain for review.'
        : reason === 'auto_merge_disabled' ? 'Automatic merge is off. Wait for manual Smart merge approval.'
          : 'Check status and reinspect the target and selection before any new decision.';
      const payload = { type: 'integration', ...detail, ...result, reason, attemptId: attempt.id, memberCount: ids.length,
        ...(ids.length > 1 && !result.ok && { scope: 'combined_candidate', individualFailuresConfirmed: false }),
        message: message + ' Do not repeat integration automatically.' };
      const full = { ...payload, members: members.map(({ runId, turn }) => ({ runId, turn })) };
      const notice = createUserMessage({ source: { kind: 'octopus-integration-result', form: 'notice', summary },
        content: [{ type: 'text', text: JSON.stringify(fits(full) ? full : { ...payload, truncated: true }) }] });
      owner.followup(notice);
    }).catch(() => { /* Owner closed. The publication journal remains queryable. */ })
      .finally(() => { for (const id of ids) this.active.delete(id); });
    for (const id of ids) this.active.set(id, task);
    return { ok: true, action, status: 'background', attemptId: attempt.id, runIds: ids, message: 'Wait for completion. If interrupted use status, not another integrate.' };
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'octopus-integration-result': { kind: 'octopus-integration-result'; form: 'notice'; summary: string };
  }
}
