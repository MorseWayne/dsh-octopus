import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import type { LocalAgentTurnResult } from './local-agent-turn-history.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';
import type { MergeMember } from './root-merge.ts';
import { resultPage } from './local-agent-turn-driver.ts';
import { coordinatorChecks } from './root-review-pages.ts';

export const coordinatorWorktreeActions = ['pending', 'request_review', 'inspect', 'diff', 'file_diff', 'repair', 'integrate', 'status', 'retain', 'covered'] as const;

// Budget the escaped JSON value, not Unicode code units. Leave room for the
// tool envelope below the reverse MCP inline limit (6500 bytes).
const fits = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) <= 5100;

export function coordinatorResultPage(result: LocalAgentTurnResult, offset: number) {
  const page = resultPage(result, offset);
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
    review: (signal: AbortSignal) => Promise<unknown>, signal: AbortSignal, lifetime: AbortSignal, live: () => boolean) {
    signal.throwIfAborted();
    lifetime.throwIfAborted();
    if (!live() || !coordinatorWorktreeActions.some(a => a === action)) throw new PreparationRefused('Coordinator action unavailable.');
    if ((action !== 'pending' && !members.length) || members.length > 40 || new Set(members.map(m => m.runId)).size !== members.length)
      throw new PreparationRefused('Select distinct tasks by runId and turn.');

    const items = members.map(({ runId, turn, snapshot }) => {
      const run = tracker.get(runId, false);
      if (!run || !run.worktree || run.sessionId !== owner.id || !Number.isSafeInteger(turn) || turn < 1)
        throw new PreparationRefused('Review selection is stale or unavailable in this session.');
      const current = (run.turns ?? 1) === turn;
      const receipt = current ? run.worktree.agentMerge : action === 'status' ? tracker.turnResult(runId, turn)?.agentMerge : undefined;
      if (!current && receipt?.turn !== turn) throw new PreparationRefused('Review selection is stale or unavailable in this session.');
      if (action === 'integrate' && !this.running(runId) && (!snapshot || !receipt?.rootReview || receipt.turn !== turn ||
          receipt.snapshot !== snapshot || receipt.stage !== 'reviewing' || run.worktree.status !== 'active'))
        throw new PreparationRefused('Inspect the current task snapshot before integrating. For a prior submission use status.');
      const checks = receipt?.snapshot && receipt.progress?.findLast(event => event.checkedSnapshot === receipt.snapshot &&
        event.checkedTurn === turn && event.checks !== undefined)?.checks;
      return { runId, turn, running: current && this.active.has(runId), status: receipt?.status ?? run.worktree.status,
        stage: receipt?.stage, targetBranch: receipt && (receipt.targetBranch ?? 'main'), commit: receipt?.commit ?? (current ? run.worktree.mergeCommit : undefined), plannedCommit: receipt?.plannedCommit,
        outcome: receipt?.outcome, verified: receipt?.verified, reason: receipt?.reason?.slice(0, 300),
        ...(checks ? coordinatorChecks(checks) : { checksStatus: 'not_run' }) };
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
    const batches = members.map(({ runId }) => {
      const wt = tracker.get(runId, false)!.worktree!;
      const saved = wt.agentMerge!;
      tracker.updateWorktree(runId, { ...wt, agentMerge: { ...saved, stage: 'checking', reason: 'integration_queued' } });
      tracker.assertRunPersisted(runId);
      return saved.batchId;
    });
    const controller = this.owners.get(owner) ?? new AbortController();
    this.owners.set(owner, controller);
    const background = AbortSignal.any([controller.signal, lifetime]);
    const task = Promise.resolve().then(() => review(background)).then(
      result => {
        const r = result as { ok: boolean; commit?: string; reason?: string; checksStatus?: string };
        return { ok: r.ok, commit: r.commit, reason: r.reason, checksStatus: r.checksStatus ?? 'not_run' };
      }, error => {
        const reason = error instanceof Error ? error.message.slice(0, 300) : 'integration_failed';
        // Early refusal (e.g. changed HEAD before checks) has no candidate
        // receipt. Record it only if this exact admission is still current.
        members.forEach(({ runId, turn, snapshot }, i) => {
          const run = tracker.get(runId, false);
          const wt = run?.worktree, saved = wt?.agentMerge;
          if (!saved || !wt || run?.sessionId !== owner.id || run.turns !== turn || wt.status !== 'active' ||
              saved.turn !== turn || saved.batchId !== batches[i] || saved.snapshot !== snapshot || saved.checkoutSync ||
              saved.stage !== 'checking' || saved.reason !== 'integration_queued') return;
          tracker.updateWorktree(runId, { ...wt, agentMerge: { ...saved, status: 'needs_attention', stage: 'awaiting_decision', outcome: 'blocked', reason } });
        });
        return { ok: false, reason };
      },
    ).then(result => {
      if (background.aborted || !live()) return;
      const summary = 'Octopus integration ' + (result.ok ? 'completed' : 'requires attention');
      const notice = createUserMessage({ source: { kind: 'octopus-integration-result', form: 'notice', summary },
        content: [{ type: 'text', text: JSON.stringify({ type: 'integration', ...result, members: members.map(({runId,turn}) => ({runId,turn})),
          message: 'Use local_agent_worktree status to verify the commit and checks. Do not repeat integration.' }) }] });
      owner.followup(notice);
    }).catch(() => { /* Owner closed. The publication journal remains queryable. */ })
      .finally(() => { for (const id of ids) this.active.delete(id); });
    for (const id of ids) this.active.set(id, task);
    return { ok: true, action, status: 'background', runIds: ids, message: 'Wait for completion. If interrupted use status, not another integrate.' };
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'octopus-integration-result': { kind: 'octopus-integration-result'; form: 'notice'; summary: string };
  }
}
