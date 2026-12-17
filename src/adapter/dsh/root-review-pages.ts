import { COORDINATOR_WORKTREE_PAGE_BYTES } from '../../core/local-agent-delivery.ts';
import { isMergeOid, syncInProgress, safeMergeReason, currentMergeProgress, safeChecks, type WorktreeAgentMerge, safeSlice, type FinalCheck, type LocalAgentRunSnapshot } from '../../core/local-agent-runs.ts';
import type { inspectRootMerge, rootReviewDiff } from './local-agent-worktree.ts';

// Leave space for the tool envelope. Measure escaped JSON, including cursors.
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

type ReviewDiff = Awaited<ReturnType<typeof rootReviewDiff>>;
type BatchDiff = Extract<ReviewDiff, { fileDiffs: unknown[] }>;

export function reviewPage(
  runId: string,
  turn: number,
  diff: ReviewDiff | (Pick<BatchDiff, 'pin' | 'fileDiffs'> & { totalFiles?: number; fileDiffsOffset?: number }),
  offset: number,
  budgetBytes = COORDINATOR_WORKTREE_PAGE_BYTES,
) {
  const header = { runId, turn, ...diff.pin, offset };
  if ('files' in diff && diff.files) {
    const { files } = diff;
    const totalFiles = files.length;
    if (offset > totalFiles) throw new Error('invalid_offset');
    const page = (count: number) => {
      const next = offset + count;
      const hasMore = next < totalFiles;
      return {
        ...header,
        totalFiles,
        remainingFiles: totalFiles - next,
        hasMore,
        files: files.slice(offset, next),
        ...(hasMore && { nextOffset: next }),
      };
    };
    const count = fit(Math.min(totalFiles - offset, budgetBytes), n => size(page(n)) <= budgetBytes);
    if (!count && offset < totalFiles) throw new Error('review_path_too_long');
    return page(count);
  }

  if ('fileDiffs' in diff && diff.fileDiffs) {
    const { fileDiffs } = diff;
    const startOffset = diff.fileDiffsOffset ?? 0;
    const totalFiles = diff.totalFiles ?? (startOffset + fileDiffs.length);
    if (offset < startOffset || offset > totalFiles) throw new Error('invalid_offset');
    const renderEntry = (entry: (typeof fileDiffs)[number], compact: boolean) => compact
      ? {
          path: entry.path,
          targetBinary: entry.target.binary,
          workerBinary: entry.worker.binary,
          targetTooLarge: entry.target.tooLarge,
          workerTooLarge: entry.worker.tooLarge,
          tooLargeForBatch: true,
          targetBytes: entry.target.bytes.length,
          workerBytes: entry.worker.bytes.length,
          hint: 'Use file_diff with path to paginate this file.',
        }
      : {
          path: entry.path,
          targetBinary: entry.target.binary,
          workerBinary: entry.worker.binary,
          targetTooLarge: entry.target.tooLarge,
          workerTooLarge: entry.worker.tooLarge,
          targetDiff: entry.target.bytes.toString('utf8'),
          workerDiff: entry.worker.bytes.toString('utf8'),
        };
    const batch: unknown[] = [];
    const makeBatch = (entries: unknown[]) => {
      const next = offset + entries.length;
      const hasMore = next < totalFiles;
      return {
        ...header,
        totalFiles,
        remainingFiles: totalFiles - next,
        hasMore,
        fileDiffs: entries,
        ...(hasMore && { nextOffset: next }),
      };
    };
    for (const entry of fileDiffs.slice(offset - startOffset)) {
      const full = renderEntry(entry, false);
      if (size(makeBatch([...batch, full])) <= budgetBytes) {
        batch.push(full);
        continue;
      }
      if (batch.length > 0) break;
      const compact = renderEntry(entry, true);
      if (size(makeBatch([compact])) <= budgetBytes) {
        batch.push(compact);
        break;
      }
      throw new Error('review_path_too_long');
    }
    return makeBatch(batch);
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
    const hasMore = end < total;
    return {
      ...header,
      path,
      targetBinary: target.binary,
      workerBinary: worker.binary,
      targetTooLarge: target.tooLarge,
      workerTooLarge: worker.tooLarge,
      totalBytes: total,
      returnedBytes: end - offset,
      remainingBytes: total - end,
      hasMore,
      targetDiff: target.bytes.toString('utf8', offset, Math.min(split, end)),
      workerDiff: worker.bytes.toString('utf8', Math.max(0, offset - split), Math.max(0, end - split)),
      ...(hasMore && { nextOffset: end }),
    };
  }
  const result = page(fit(Math.min(total - offset, budgetBytes), n => size(page(n)) <= budgetBytes));
  if (result.nextOffset === offset || size(result) > budgetBytes) throw new Error('review_path_too_long');
  return result;
}

function preview(text: string, bytes: number) {
  const length = fit(Math.min(text.length, bytes), n => size(safeSlice(text, n)) <= bytes);
  return safeSlice(text, length);
}

export function coordinatorInspection(
  run: LocalAgentRunSnapshot,
  pin: Awaited<ReturnType<typeof inspectRootMerge>>,
  budgetBytes = COORDINATOR_WORKTREE_PAGE_BYTES,
) {
  const prompt = run.transcript?.find(item => item.id === 'user-turn-1');
  const originalRequest = run.prompt ?? (prompt?.kind === 'user' ? prompt.text : run.description);
  const latestCorrection = run.latestDeliveredCorrection;
  const report = run.taskReport;
  const { changedPaths, files, inlineDiffs, ...identity } = pin;
  const header = {
    runId: run.runId,
    turn: run.turns ?? 1,
    ...identity,
    totalFiles: changedPaths.length,
    diffGuide: inlineDiffs?.length
      ? 'Small diff is already included in inlineDiffs. For larger or per-file views use diff or file_diff (path or paths) with run_id, turn and snapshot. Reinspect after changes.'
      : 'Use diff for the full file manifest, or file_diff with path / paths for patches. Pass run_id, turn and snapshot on every page and continue with nextOffset as offset. Reinspect after changes.',
  };
  // Keep request and report intact whenever they fit comfortably inside the budget.
  const full = { ...header, repo: run.worktree!.repoRoot, originalRequest, latestCorrection, report };
  const compact = size({ ...full, truncated: true, changedPaths: [] }) <= Math.floor(budgetBytes * 0.6) ? full : {
    ...header,
    originalRequest: preview(originalRequest, 2400),
    latestCorrection: latestCorrection && preview(latestCorrection, 1000),
    report: report && { outcome: report.outcome, summary: preview(report.summary, 1000) },
  };

  // Try including full changedPaths + numstat files + small inlineDiffs in one round-trip.
  if (inlineDiffs?.length) {
    const withInline = { ...compact, changedPaths, files, inlineDiffs };
    if (size(withInline) <= budgetBytes) {
      return { ...withInline, ...(compact !== full && { truncated: true }) };
    }
  }
  const withFiles = { ...compact, changedPaths, files };
  if (size(withFiles) <= budgetBytes) {
    return { ...withFiles, ...(compact !== full && { truncated: true }) };
  }
  // Fall back to fitting as many file entries (with numstat) + changedPaths as possible.
  const count = fit(Math.min(changedPaths.length, budgetBytes), n =>
    size({ ...compact, truncated: true, changedPaths: changedPaths.slice(0, n), files: files.slice(0, n) }) <= budgetBytes);
  if (count > 0 || changedPaths.length === 0) {
    return {
      ...compact,
      changedPaths: changedPaths.slice(0, count),
      files: files.slice(0, count),
      ...((compact !== full || count < changedPaths.length) && { truncated: true }),
    };
  }
  const pathCount = fit(Math.min(changedPaths.length, budgetBytes), n =>
    size({ ...compact, truncated: true, changedPaths: changedPaths.slice(0, n) }) <= budgetBytes);
  return {
    ...compact,
    changedPaths: changedPaths.slice(0, pathCount),
    ...((compact !== full || pathCount < changedPaths.length) && { truncated: true }),
  };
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
  const pending = stage === 'syncing_checkout' || (!!plannedRevert && !receipt.revertedBy) || (stage !== 'complete' &&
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
