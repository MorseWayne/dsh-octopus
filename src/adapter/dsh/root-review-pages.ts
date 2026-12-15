import { randomUUID } from 'node:crypto';
import { isMergeOid, syncInProgress, safeMergeReason, currentMergeProgress, safeChecks, type WorktreeAgentMerge, type MergeAttempt, safeSlice, type FinalCheck, type LocalAgentRunSnapshot } from '../../core/local-agent-runs.ts';
import type { inspectRootMerge, rootReviewDiff } from './local-agent-worktree.ts';

// Leave space for the tool envelope. Measure escaped JSON, including cursors.
const budget = 4800;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function fit(max: number, fits: (end: number) => boolean) {
  let min = 0;
  while (min < max) {
    const mid = Math.ceil((min + max) / 2);
    if (fits(mid)) min = mid;
    else max = mid - 1;
  }
  return min;
}

export function reviewPage(runId: string, turn: number, diff: Awaited<ReturnType<typeof rootReviewDiff>>, offset: number) {
  const header = { runId, turn, ...diff.pin, offset };
  if (diff.files) {
    const { files } = diff;
    const totalFiles = files.length;
    if (offset > totalFiles) throw new Error('invalid_offset');
    const page = (count: number) => ({ ...header, totalFiles, files: files.slice(offset, offset + count),
      ...(offset + count < totalFiles && { nextOffset: offset + count }) });
    const count = fit(Math.min(totalFiles - offset, budget), n => size(page(n)) <= budget);
    if (!count && offset < totalFiles) throw new Error('review_path_too_long');
    return page(count);
  }

  // One byte cursor covers target first, then worker. Each field can be
  // concatenated independently, even when a page straddles the boundary.
  const { target, worker, path } = diff;
  const split = target.bytes.length;
  const total = split + worker.bytes.length;
  const continuation = (at: number) => {
    const byte = at < split ? target.bytes[at] : worker.bytes[at - split];
    return byte !== undefined && (byte & 0xc0) === 0x80;
  };
  if (offset > total || continuation(offset)) throw new Error('invalid_offset');
  function page(length: number) {
    let end = offset + length;
    while (continuation(end)) end--;
    return { ...header, path, targetBinary: target.binary, workerBinary: worker.binary,
      targetTooLarge: target.tooLarge, workerTooLarge: worker.tooLarge,
      targetDiff: target.bytes.toString('utf8', offset, Math.min(split, end)),
      workerDiff: worker.bytes.toString('utf8', Math.max(0, offset - split), Math.max(0, end - split)),
      ...(end < total && { nextOffset: end }) };
  }
  const result = page(fit(Math.min(total - offset, budget), n => size(page(n)) <= budget));
  if (result.nextOffset === offset || size(result) > budget) throw new Error('review_path_too_long');
  return result;
}

function preview(text: string, bytes: number) {
  const length = fit(Math.min(text.length, bytes), n => size(safeSlice(text, n)) <= bytes);
  return safeSlice(text, length);
}

export function coordinatorInspection(run: LocalAgentRunSnapshot, pin: Awaited<ReturnType<typeof inspectRootMerge>>,
  repairRounds: number, maxRepairs: number) {
  const prompt = run.transcript?.find(item => item.id === 'user-turn-1');
  const originalRequest = run.prompt ?? (prompt?.kind === 'user' ? prompt.text : run.description);
  const latestCorrection = run.latestDeliveredCorrection;
  const report = run.taskReport;
  const { changedPaths, ...identity } = pin;
  const header = { runId: run.runId, turn: run.turns ?? 1, ...identity, repairRounds, maxRepairs,
    totalFiles: changedPaths.length,
    diffGuide: 'Use diff for the manifest, then file_diff with an exact path. Pass runId, turn and snapshot on every page. Continue with nextOffset as offset. Reinspect after changes.' };
  // Paths have their own paged manifest. Keep the request and report intact
  // whenever they fit by themselves.
  const full = { ...header, repo: run.worktree!.repoRoot, originalRequest, latestCorrection, report };
  const compact = size({ ...full, truncated: true, changedPaths: [] }) <= budget ? full : {
    ...header, originalRequest: preview(originalRequest, 1600), latestCorrection: latestCorrection && preview(latestCorrection, 800),
    report: report && { outcome: report.outcome, summary: preview(report.summary, 600) },
  };
  const count = fit(Math.min(changedPaths.length, budget), n =>
    size({ ...compact, truncated: true, changedPaths: changedPaths.slice(0, n) }) <= budget);
  return { ...compact, changedPaths: changedPaths.slice(0, count),
    ...((compact !== full || count < changedPaths.length) && { truncated: true }) };
}

export function startMergeAttempt(memberCount: number): MergeAttempt {
  const startedAt = Date.now();
  return { id: randomUUID(), memberCount, startedAt, phase: 'queued', phaseAt: startedAt };
}

export function coordinatorChecks(raw: FinalCheck[]) {
  const checks = safeChecks(raw);
  const checksStatus = !checks.length ? 'not_run' : checks.every(c => c.status === 'passed') ? 'passed'
    : checks.some(c => c.status === 'regression') ? 'failed' : 'unverified';
  return { checksStatus, checks, ...(checks.some(c => c.status !== 'passed') && { diagnosticsUntrusted: true }) };
}

export function reviewStatus(receipt: WorktreeAgentMerge) {
  const { attempt, stage, status, outcome, verified, commit } = receipt;
  const plannedCommit = receipt.plannedCommit ?? receipt.checkoutSync?.commit;
  const plannedRevert = receipt.plannedRevert ?? receipt.revertSync?.commit;
  const checks = currentMergeProgress(receipt)?.findLast(event => event.checks &&
    (attempt || (receipt.snapshot && event.checkedSnapshot === receipt.snapshot && event.checkedTurn === receipt.turn)))?.checks;
  const pending = stage === 'syncing_checkout' || (stage !== 'complete' &&
    !!(plannedCommit || receipt.checkoutSync || receipt.plannedRevert || receipt.revertSync));
  const revertedBy = isMergeOid(receipt.revertedBy) ? receipt.revertedBy : undefined;
  const reason = pending ? (syncInProgress(receipt) ? 'syncing_checkout' : 'publication_unconfirmed')
    : revertedBy ? 'reverted_by_user' : outcome === 'skipped' && receipt.actor === 'root' ? 'retained' : safeMergeReason(receipt.reason);
  const checking = attempt && !checks && ['typecheck', 'build', 'test'].includes(attempt.phase);
  return { status: revertedBy ? 'reverted' : status, ...(stage && { stage }),
    ...(revertedBy ? { revertedBy, originalVerified: verified === true } : {
      ...(!pending && outcome && { outcome }), ...(verified !== undefined && { verified }) }),
    ...(isMergeOid(commit) && { commit }), ...(isMergeOid(plannedCommit) && { plannedCommit }),
    ...(isMergeOid(plannedRevert) && { plannedRevert }), ...(reason && { reason }),
    ...(attempt && { attemptId: attempt.id, memberCount: attempt.memberCount, phase: attempt.phase, baseline: !!attempt.baseline,
      phaseAt: attempt.phaseAt, ...(attempt.finishedAt && { finishedAt: attempt.finishedAt }) }),
    ...coordinatorChecks(checks ?? []),
    ...(checking && { checksStatus: attempt.finishedAt ? 'unverified' : 'running' }),
    ...(attempt && attempt.memberCount > 1 && status === 'needs_attention' &&
      { scope: 'combined_candidate', individualFailuresConfirmed: false }) };
}
