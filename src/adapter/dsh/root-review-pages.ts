import { COORDINATOR_WORKTREE_PAGE_BYTES } from '../../core/local-agent-delivery.ts';
import { isMergeOid, syncInProgress, safeMergeReason, currentMergeProgress, safeChecks, type WorktreeAgentMerge, safeSlice, type FinalCheck, type LocalAgentRunSnapshot } from '../../core/local-agent-runs.ts';
import type { inspectRootMerge, RootReviewBatch, rootReviewDiff } from './local-agent-worktree.ts';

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
type FileDiff = Awaited<ReturnType<RootReviewBatch['readFile']>>;

function batchPageBuilder(runId: string, turn: number, pin: RootReviewBatch['pin'], totalFiles: number,
  offset: number, budgetBytes: number) {
  if (!Number.isInteger(offset) || offset < 0 || offset > totalFiles) throw new Error('invalid_offset');
  const entries: unknown[] = [];
  function page(fileDiffs = entries) {
    const next = offset + fileDiffs.length;
    const hasMore = next < totalFiles;
    const envelope = {
      runId, turn, ...pin, offset, totalFiles,
      remainingFiles: totalFiles - next,
      hasMore, fileDiffs,
      ...(hasMore && { nextOffset: next }),
    };
    // Non-empty pages are measured by append. A terminal page has no append.
    if (!fileDiffs.length && size(envelope) > budgetBytes) throw new Error('review_path_too_long');
    return envelope;
  }

  // Only the first entry may fall back to a compact hint. Never skip an overflow.
  function append({ path, target, worker }: FileDiff) {
    const flags = { path, targetBinary: target.binary, workerBinary: worker.binary,
      targetTooLarge: target.tooLarge, workerTooLarge: worker.tooLarge };
    const full = { ...flags, targetDiff: target.bytes.toString('utf8'), workerDiff: worker.bytes.toString('utf8') };
    if (size(page([...entries, full])) <= budgetBytes) {
      entries.push(full);
      return true;
    }
    if (!entries.length) {
      const compact = { ...flags, tooLargeForBatch: true, targetBytes: target.bytes.length, workerBytes: worker.bytes.length,
        hint: 'Use file_diff with path to paginate this file.' };
      if (size(page([compact])) > budgetBytes) throw new Error('review_path_too_long');
      entries.push(compact);
    }
    return false;
  }
  return { append, page };
}

export async function reviewBatchPage(
  runId: string,
  turn: number,
  batch: RootReviewBatch,
  offset: number,
  budgetBytes = COORDINATOR_WORKTREE_PAGE_BYTES,
) {
  const builder = batchPageBuilder(runId, turn, batch.pin, batch.paths.length, offset, budgetBytes);
  for (const path of batch.paths.slice(offset)) {
    if (!builder.append(await batch.readFile(path))) break;
  }
  return builder.page();
}

export function reviewPage(
  runId: string,
  turn: number,
  diff: ReviewDiff,
  offset: number,
  budgetBytes = COORDINATOR_WORKTREE_PAGE_BYTES,
) {
  const header = { runId, turn, ...diff.pin, offset };
  if ('files' in diff) {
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

  if (diff.fileDiffs) {
    const { fileDiffs } = diff;
    const builder = batchPageBuilder(runId, turn, diff.pin, fileDiffs.length, offset, budgetBytes);
    for (const entry of fileDiffs.slice(offset)) {
      if (!builder.append(entry)) break;
    }
    return builder.page();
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
  summaryOnly = false,
) {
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
  if (summaryOnly) {
    // files already contains literal paths. Keep the pins and current correction even on overflow.
    const correction = latestCorrection && preview(latestCorrection, 1000);
    const summary = {
      ...header,
      diffGuide: 'Use diff for all files, file_diff for patches with run_id, turn and snapshot. Reinspect after changes.',
      repo: run.worktree!.repoRoot,
      ...(correction && { latestCorrection: correction }),
      ...(correction !== latestCorrection && { correctionTruncated: true }),
      ...(report && { outcome: report.outcome, gaps: report.gaps.length }),
    };
    const page = (count: number) => ({
      ...summary, files: files.slice(0, count),
      ...(count < changedPaths.length && { truncated: true }),
    });
    if (size(page(0)) > budgetBytes) throw new Error('review_path_too_long');
    const fullPage = page(files.length);
    if (size(fullPage) <= budgetBytes) return fullPage;
    return page(fit(Math.min(files.length, budgetBytes), n => size(page(n)) <= budgetBytes));
  }
  const prompt = run.transcript?.find(item => item.id === 'user-turn-1');
  const originalRequest = run.prompt ?? (prompt?.kind === 'user' ? prompt.text : run.description);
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
