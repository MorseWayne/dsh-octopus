import { isMergeOid, type LocalAgentRunSnapshot as Run } from '../core/local-agent-runs.ts';
import { pendingFor, pendingMerges, replacePending, validBatch, validRef, validPin, type PendingMerge } from './pending-merge.ts';
import { MAX_MANUAL_MEMBERS } from '../core/manual-merge.ts';
import type { ManualMember, ManualMergeRequest, ManualMergeResult, ManualCleanupItem } from '../core/manual-merge.ts';
import { fetchLocalAgentRuns, refreshMergeRuns, requestManualMerge } from './local-agent-runs-client.ts';
import { manualMember, revision } from './worktree-state.ts';
import type { Translate } from './settings-copy.ts';

type Failure = Extract<ManualMergeResult, { ok: false }>;
type Ready = Extract<ManualMergeResult, { action: 'preflight' }>;
type Success = Extract<ManualMergeResult, { items: ManualCleanupItem[] }>;
export type Target = Extract<ManualMergeResult, { action: 'targets' }>['targets'][number];
const same = (a: ManualMember, b: ManualMember) => !!a && a.runId === b.runId && a.turn === b.turn && a.sessionId === b.sessionId;
const invalid: Failure = { ok: false, error: 'invalid_response' };

export async function sendManual(input: ManualMergeRequest, signal?: AbortSignal): Promise<ManualMergeResult> {
  try {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, input.action === 'settings' || input.action === 'targets' ? 15000 : 120000);
    const body = await requestManualMerge(input, controller.signal).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }) as ManualMergeResult;
    if (body?.ok === false) {
      if (typeof body.error !== 'string' || !body.error.trim())
        return 'batchId' in body || 'plannedCommit' in body ? { ok: false, error: 'invalid_receipt_response' } : invalid;
      const failure: Failure = { ok: false, error: body.error,
        ...(Array.isArray(body.affectedRuns) && { affectedRuns: body.affectedRuns.filter(id => typeof id === 'string') }),
        ...(Array.isArray(body.paths) && { paths: body.paths.filter(p => typeof p === 'string') }) };
      if ('batchId' in body || 'plannedCommit' in body || body.error === 'publication_unconfirmed') {
        if (input.action !== 'commit' || body.error !== 'publication_unconfirmed' || !validBatch(body.batchId) ||
            !isMergeOid(body.plannedCommit) || body.plannedCommit === input.targetCommit ||
            body.plannedCommit.length !== input.targetCommit.length) return { ok: false, error: 'invalid_receipt_response' };
        return { ...failure, batchId: body.batchId, plannedCommit: body.plannedCommit };
      }
      if (input.action === 'commit' && /timeout|timed_out|unknown|unconfirmed/i.test(body.error)) return invalid;
      return failure;
    }
    if (body?.ok !== true || body.action !== input.action) return invalid;
    if (input.action === 'settings' && body.action === 'settings' && typeof body.autoCleanup === 'boolean' &&
        (input.autoCleanup === undefined || body.autoCleanup === input.autoCleanup)) return body;
    if (input.action === 'restore_backups')
      return body.action === 'restore_backups' && body.commit === input.commit ? body : invalid;
    if (input.action === 'settings') return invalid;
    const matches = (list: ManualMember[]) => Array.isArray(list) && list.length === input.members.length &&
      list.every((m, i) => same(m, input.members[i]!));
    if (body.action === 'targets' && matches(body.targets) && body.targets.every(target =>
        typeof target.repoId === 'string' && target.repoId && Array.isArray(target.refs) && target.refs.every(validRef) &&
        (target.preferred === undefined || target.refs.includes(target.preferred)))) return body;
    if (body.action === 'preflight' && input.action === 'preflight') {
      const p = body.plan;
      if ((body.diff === undefined || typeof body.diff === 'string') &&
          (body.candidateTree === undefined || isMergeOid(body.candidateTree)) &&
          p?.deliveryGroup === input.deliveryGroup && p?.targetRef === input.targetRef && isMergeOid(p.targetCommit) && p.strategy === 'squash' &&
          p.commitMessage === input.commitMessage && matches(p.members) && p.members.every(m => validPin(m.snapshot)) &&
          typeof body.autoCleanup === 'boolean' && Array.isArray(body.paths) && body.paths.length &&
          body.paths.every(path => typeof path === 'string')) return body;
    }
    if ('checks' in body && (!Array.isArray(body.checks) || body.checks.some(c => !c || typeof c.runId !== 'string' ||
        !Number.isSafeInteger(c.turn) || typeof c.reported !== 'boolean' || !['removed','retained','partial'].includes(c.status) ||
        (c.reason !== undefined && typeof c.reason !== 'string')))) return invalid;
    if ('items' in body && isMergeOid(body.commit) && validBatch(body.batchId) &&
        ((input.action === 'commit' && body.commit !== input.targetCommit && body.commit.length === input.targetCommit.length) || (input.action === 'cleanup' && body.batchId === input.batchId && body.commit === input.commit)) &&
        matches(body.items) && body.items.every(i => (i.status === 'retained' || i.status === 'removed' || i.status === 'partial') &&
          (i.reason === undefined || typeof i.reason === 'string'))) return body;
    return invalid;
  } catch { return { ok: false, error: 'connection' }; }
}

export function mergeError(code: string, t: Translate) {
  switch (code) {
    case 'legacy_backup_unverified': return t('mmLegacyBackup');
    case 'cleanup_quarantined': return t('mmQuarantined');
    case 'cleanup_receipt_pending': return t('mmReceiptPending');
    case 'cleanup_branch_pending': return t('mmBranchPending');
    case 'cleanup_unconfirmed': return t('mmCleanUnknown');
    case 'branch_checked_out_elsewhere': return t('mmOtherCheckout');
    case 'review_interrupted': return t('mmInterrupted');
    case 'connection': return t('mmConnection');
    case 'publication_unconfirmed': case 'publication_pending': return t('mmPending');
    case 'target_write_denied': case 'native_unauthorized': case 'forbidden': return t('mmDenied');
    case 'run_busy': case 'repository_busy': case 'git_lock_busy': case 'git_operation_in_progress':
    case 'worker_git_operation_in_progress': return t('mmBusy');
    case 'checkout_conflict': return t('mmDirty');
    case 'conflict': return t('mmConflict');
    case 'diverged': case 'unrelated_target': return t('wtDiverged');
    case 'different_repositories': return t('mmDifferentRepos');
    case 'partial_staging': return t('mmPartial');
    case 'native_verification_failed': return t('mmNative');
    case 'no_changes': return t('mmNoChanges');
    case 'already_merged': return t('wtAlreadyMerged');
    case 'target_changed': case 'invalid_target': return t('mmTarget');
    case 'source_changed': return t('mmSource');
    case 'snapshot_changed': return t('mmChanged');
    case 'invalid_receipt': case 'receipt_changed': case 'checkout_changed': case 'selection_stale': return t('mmStale');
    case 'run_ineligible': case 'already_merged_or_pending': case 'checkout_has_another_owner': return t('mmIneligible');
    case 'checkout_has_local_files': case 'unpublished_baseline': return t('mmUpdated');
    case 'resolution_requires_builtin_git': case 'repository_checks_required': return t('mmHook');
    case 'git_identity_missing': case 'git_identity_mismatch': return t('mmGitIdentity');
    case 'diff_check_failed': return t('mmCheckFailed');
    default: return t('mmVerification');
  }
}

type Preference = { value?: boolean; pending?: 'read' | 'write'; error?: boolean };
let preference: Preference = {};
const listeners = new Set<() => void>();
const notify = (next: Preference) => { preference = next; listeners.forEach(f => f()); };
export const cleanupPreference = {
  get: () => preference,
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  async update(value?: boolean) {
    if (preference.pending || (value !== undefined && preference.value === undefined)) return;
    notify({ ...preference, pending: value === undefined ? 'read' : 'write', error: false });
    const result = await sendManual({ action: 'settings', autoCleanup: value });
    notify(result.ok && result.action === 'settings' ? { value: result.autoCleanup } : { error: true });
  },
};

type Phase = 'targets' | 'choose' | 'checking' | 'ready' | 'error' | 'committing' | 'unknown' | 'refreshing' |
  'ask' | 'cleaning' | 'retained' | 'cleaned';
interface FlowState {
  phase: Phase;
  refs: string[];
  targetRef: string;
  message: string;
  ready?: Ready | undefined;
  pending?: PendingMerge | undefined;
  canRecheck?: boolean;
  failure?: Failure | undefined;
  result?: Success;
  remaining?: ManualCleanupItem[];
  partial?: ManualCleanupItem[];
}
export type DeliveryReview = { name: string; ref: string; tree: string | undefined; head: string; reported: boolean };

export class ManualFlow {
  readonly members: ManualMember[];
  readonly delivery: DeliveryReview | undefined;
  runs: Run[];
  private repoId = '';
  private state: FlowState;
  private readonly callbacks = new Set<() => void>();
  private request?: AbortController;
  private invalidated = false;
  private submitted: PendingMerge | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  constructor(runs: Run[], targetRef = '', pending = runs.map(pendingFor).find(Boolean), delivery?: DeliveryReview) {
    this.delivery = delivery;
    this.runs = runs;
    this.submitted = pending;
    this.members = pending ? pending.members.map(({ runId, turn, sessionId }) => ({ runId, turn, sessionId }))
      : runs.flatMap(r => manualMember(r) ?? []);
    this.state = { phase: pending ? 'unknown' : 'targets', refs: [], targetRef: pending?.targetRef ?? targetRef, message: '', pending };
  }
  get = () => this.state;
  subscribe = (fn: () => void) => { this.callbacks.add(fn); return () => { this.callbacks.delete(fn); }; };
  private patch(update: Partial<FlowState>) {
    this.state = { ...this.state, ...update };
    this.callbacks.forEach(f => f());
  }
  private cancelRead() {
    this.request?.abort();
    clearTimeout(this.timer);
  }
  dispose() { this.invalidated = true; this.cancelRead(); this.callbacks.clear(); }
  disconnect() {
    if (this.submitted || this.invalidated || this.state.result) return;
    this.cancelRead();
    this.fail({ ok: false, error: 'connection' });
  }
  private fail(failure: Failure) { this.patch({ phase: 'error', failure, ready: undefined }); }
  invalidate() {
    if (this.submitted || this.state.result) return;
    this.invalidated = true;
    this.cancelRead();
    this.fail({ ok: false, error: 'selection_stale' });
  }
  observe(latest: readonly Run[]) {
    if (this.runs.some(r => {
      const current = latest.find(row => row.runId === r.runId);
      return !current || revision(current) !== revision(r);
    })) this.invalidate();
  }
  async load() {
    if (this.submitted || this.invalidated || this.state.result) return;
    if (!this.members.length || this.members.length > MAX_MANUAL_MEMBERS || this.members.length !== this.runs.length ||
        new Set(this.members.map(m => m.runId)).size !== this.members.length) return this.invalidate();
    this.cancelRead();
    const controller = this.request = new AbortController();
    this.patch({ phase: 'targets', refs: [], failure: undefined, ready: undefined });
    const res = await sendManual({ action: 'targets', members: this.members }, controller.signal);
    if (controller.signal.aborted) return;
    if (!res.ok) return this.fail(res);
    if (res.action !== 'targets') return this.fail(invalid);
    const first = res.targets[0]!;
    this.repoId = first.repoId;
    if (res.targets.some(row => row.repoId !== first.repoId)) return this.invalidate();
    const refs = first.refs.filter(ref => res.targets.every(row => row.refs.includes(ref)));
    const selected = this.state.targetRef;
    const targetRef = selected ? (refs.includes(selected) ? selected : '') :
      (first.preferred && refs.includes(first.preferred) ? first.preferred : refs.length === 1 ? refs[0]! : '');
    this.patch({ refs, targetRef, phase: 'choose' });
    if (targetRef) await this.edit(targetRef, this.state.message);
  }
  async edit(targetRef: string, message: string, debounce = false) {
    if (this.submitted || this.invalidated || this.state.result || this.state.phase === 'targets') return;
    this.cancelRead();
    this.patch({ targetRef, message, phase: targetRef ? 'checking' : 'choose', ready: undefined, failure: undefined });
    if (!targetRef || !this.state.refs.includes(targetRef)) return;
    if (debounce) {
      this.timer = setTimeout(() => void this.edit(targetRef, message), 300);
      return;
    }
    const controller = this.request = new AbortController();
    const ready = await sendManual({ action: 'preflight', includeDiff: true, ...(this.delivery && { deliveryGroup: this.delivery.name }), members: this.members, strategy: 'squash', targetRef,
      ...(message.trim() && { commitMessage: message.trim() }) }, controller.signal);
    if (controller.signal.aborted) return;
    if (!ready.ok) return this.fail(ready);
    if (ready.action !== 'preflight') return this.fail(invalid);
    this.patch({ ready, phase: 'ready' });
  }
  async commit(expected = this.state.ready) {
    const { ready, phase } = this.state;
    if (phase !== 'ready' || !ready || ready !== expected || this.submitted || this.invalidated) return;
    if (this.runs.some(pendingFor)) return this.invalidate();
    const pending: PendingMerge = {
      targetRef: ready.plan.targetRef, targetCommit: ready.plan.targetCommit, autoCleanup: ready.autoCleanup, repoId: this.repoId,
      members: ready.plan.members.map((m, i) => {
        const tree = this.runs[i]!.worktree!;
        return { runId: m.runId, sessionId: m.sessionId, turn: m.turn, snapshot: m.snapshot,
          directoryIdentity: tree.directoryIdentity!, branch: tree.branch, baseCommit: tree.baseCommit };
      }),
    };
    const prior = pendingMerges().find(p => p.repoId === pending.repoId && p.targetRef === pending.targetRef &&
      p.targetCommit === pending.targetCommit && p.members.length === pending.members.length &&
      p.members.every((m, i) => same(m, pending.members[i]!) && m.snapshot === pending.members[i]!.snapshot));
    if (prior) {
      this.submitted = prior;
      return this.patch({ phase: 'unknown', pending: prior, ready: undefined });
    }
    this.submitted = pending;
    replacePending(undefined, pending);
    this.patch({ phase: 'committing', ready: undefined });
    const result = await sendManual({ ...ready.plan, action: 'commit' });
    refreshMergeRuns(this.members);
    if (result.ok && result.action === 'commit') {
      replacePending(pending);
      return this.accept(result, ready.autoCleanup);
    }
    if (result.ok || ['connection', 'invalid_response', 'publication_unconfirmed', 'invalid_receipt_response'].includes(result.error)) {
      const witness = { ...pending,
        ...(!result.ok && result.batchId && result.plannedCommit && { batchId: result.batchId, plannedCommit: result.plannedCommit }),
        ...(!result.ok && result.error === 'invalid_receipt_response' && { invalidReceipt: true }) };
      replacePending(pending, witness);
      this.submitted = witness;
      return this.patch({ phase: 'unknown', pending: witness, failure: !result.ok && result.paths?.length ? result : undefined });
    }
    replacePending(pending);
    this.submitted = undefined;
    this.fail(result);
  }

  // A dropped reply is not a failed merge. Only server records from the
  // original group can unlock cleanup. No refresh path calls commit.
  async refresh() {
    if (this.state.phase !== 'unknown' || !this.submitted || this.invalidated) return;
    const sent = this.submitted;
    this.patch({ phase: 'refreshing', canRecheck: false, failure: undefined });
    const controller = this.request = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    const { runs, error } = await fetchLocalAgentRuns(undefined, controller.signal).finally(() => clearTimeout(timer));
    if (this.invalidated) return;
    const unknown = (error: string) => this.patch({ phase: 'unknown', failure: { ok: false, error } });
    if (error || controller.signal.aborted) return unknown('connection');
    if (!pendingMerges().includes(sent)) return unknown('selection_stale');
    const matched: Run[] = [];
    for (const m of sent.members) {
      const rows = runs.filter(r => r.runId === m.runId);
      const run = rows[0], w = run?.worktree;
      if (rows.length !== 1 || !run || run.sessionId !== m.sessionId || run.turns !== m.turn || !w ||
          w.directoryIdentity !== m.directoryIdentity || w.branch !== m.branch || w.baseCommit !== m.baseCommit ||
          w.status === 'handed_off') {
        // A newer turn or completed handoff makes this exact group impossible.
        // Missing records and transport failures alone never release a selection.
        if (!sent.superseded && rows.length === 1 && run?.sessionId === m.sessionId &&
            ((run.turns ?? 0) > m.turn || w?.status === 'handed_off')) {
          this.submitted = { ...sent, superseded: true };
          replacePending(sent, this.submitted);
          this.patch({ pending: this.submitted });
        }
        return unknown('selection_stale');
      }
      matched.push(run);
    }
    this.runs = matched;
    if (!sent.superseded && !sent.batchId && matched.every(run => !!manualMember(run))) {
      // No journal or receipt. Require a deliberate new check. The server
      // validates eligibility again before a new preflight can be submitted.
      return this.patch({ phase: 'unknown', canRecheck: true });
    }
    if (sent.invalidReceipt) return unknown('invalid_receipt');
    const items: ManualCleanupItem[] = [];
    let batchId = sent.batchId ?? '', commit = sent.plannedCommit ?? '';
    for (const [i, member] of sent.members.entries()) {
      const w = matched[i]!.worktree!, r = w.agentMerge;
      if (w.status !== 'merged' || w.mergedVia !== 'ui' || !r?.manual || !same(r.manual, member) ||
          w.mergeStrategy !== 'squash' || !isMergeOid(r.manual.head) || w.mergedSourceCommit !== r.manual.head ||
          r.manual.repoId !== sent.repoId || r.snapshot !== member.snapshot || r.manual.targetRef !== sent.targetRef ||
          'refs/heads/' + r.targetBranch !== sent.targetRef || 'refs/heads/' + r.checkoutSync?.targetBranch !== sent.targetRef ||
          r.verified !== true || r.actor !== 'user' || r.revertedBy || r.manual.memberCount !== this.members.length ||
          r.outcome !== 'newly_merged' || r.status !== 'merged' || r.revertSync || r.plannedRevert || r.turn !== member.turn ||
          r.checkoutSync?.head !== sent.targetCommit || r.checkoutSync.commit !== r.commit || r.plannedCommit !== r.commit ||
          !validBatch(r.batchId) || !isMergeOid(r.commit) || r.commit.length !== sent.targetCommit.length || r.commit === sent.targetCommit || r.commit !== w.mergeCommit ||
          r.stage !== 'complete' || !r.cleanup || !['removed', 'retained', 'partial'].includes(r.cleanup) ||
          (batchId && (r.batchId !== batchId || r.commit !== commit))) return unknown('publication_pending');
      batchId = r.batchId;
      commit = r.commit;
      items.push({ ...this.members[i]!, status: r.cleanup, ...(r.cleanupReason && { reason: r.cleanupReason }) });
    }
    replacePending(sent);
    const checks = matched[0]?.worktree?.agentMerge?.manual?.delivery?.checks;
    this.accept({ ok: true, action: 'commit', batchId, commit, items, ...(checks && { checks }) }, sent.autoCleanup);
  }

  async recheck() {
    const sent = this.submitted;
    if (this.invalidated || !sent || !this.state.canRecheck || this.state.phase !== 'unknown') return;
    this.patch({ phase: 'refreshing', canRecheck: false });
    const controller = this.request = new AbortController();
    const res = await sendManual({ action: 'targets', members: this.members }, controller.signal);
    if (this.invalidated) return;
    if (!res.ok || res.action !== 'targets' || !pendingMerges().includes(sent) ||
        res.targets.some(row => row.repoId !== sent.repoId))
      return this.patch({ phase: 'unknown', failure: res.ok ? { ok: false, error: 'selection_stale' } : res });
    const refs = res.targets[0]!.refs.filter(ref => res.targets.every(row => row.refs.includes(ref)));
    const targetRef = refs.includes(sent.targetRef) ? sent.targetRef : '';
    replacePending(sent);
    this.submitted = undefined;
    this.repoId = sent.repoId;
    this.patch({ phase: 'choose', refs, targetRef, pending: undefined, failure: undefined, message: '' });
    if (targetRef) await this.edit(targetRef, '');
  }
  private accept(result: Success, automatic: boolean) {
    const remaining = result.items.filter(i => i.status === 'retained');
    const partial = [...(this.state.partial ?? []), ...result.items.filter(i => i.status === 'partial')];
    this.patch({ result, remaining, partial, pending: undefined, failure: undefined, phase: partial.length ? 'retained' : !remaining.length ? 'cleaned'
      : automatic || remaining.some(i => i.reason) ? 'retained' : 'ask' });
  }
  async clean() {
    const { phase, remaining, result } = this.state;
    if (this.invalidated || !result || !remaining?.length || (phase !== 'ask' && phase !== 'retained')) return;
    this.patch({ phase: 'cleaning', failure: undefined });
    const members = remaining.map(({ sessionId, runId, turn }) => ({ sessionId, runId, turn }));
    const res = await sendManual({ action: 'cleanup', members, batchId: result.batchId, commit: result.commit });
    refreshMergeRuns(members);
    if (!res.ok || res.action !== 'cleanup') return this.patch({ phase: 'retained', failure: res.ok ? invalid : res });
    this.accept(res, true);
  }
}
