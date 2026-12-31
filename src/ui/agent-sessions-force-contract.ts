/**
 * Force-delete contract mirror, client wrapper, validation, and pure formatting helpers.
 *
 * Integration note for parent session:
 * When merging with backend's updated `src/core/agent-sessions.ts` (which exports
 * `ForceDeleteItem` and adds `previewForceDelete` / `confirmForceDelete` to `SessionAction`
 * and `forceItems?: ForceDeleteItem[]` to `SessionResult`):
 *   1. Replace the local `ForceDeleteItem` / `ForceDeleteAction` / `ForceDeleteSessionResult`
 *      type definitions below with direct imports from `../core/agent-sessions.ts`.
 *   2. Remove the single `as unknown as SessionAction` / `as Promise<ForceDeleteSessionResult>`
 *      cast inside `requestForceDelete`.
 */
import { isSessionSafelyDeletable, type SessionAction, type SessionResult, type SessionSummary } from '../core/agent-sessions.ts';
import { sessionRequest } from './local-agent-runs-client.ts';
import type { Translate } from './settings-copy.ts';

export type ForceDeleteMode = 'keep' | 'discard';

export type ForceDeleteItem = {
  runId: string;
  turn: number;
  token?: string;
  reason?: string;
  path?: string;
  branch?: string;
  changedFiles?: number;
  unmergedCommits?: number;
  recordDeleted?: boolean;
  worktreeDeleted?: boolean;
  branchDeleted?: boolean;
};

export type ForceDeleteTarget = { runId: string; turn: number };
export type ForceDeleteConfirmTarget = { runId: string; turn: number; token: string };

export type ForceDeleteAction =
  | { action: 'previewForceDelete'; mode: ForceDeleteMode; targets: ForceDeleteTarget[]; runId?: never }
  | { action: 'confirmForceDelete'; mode: ForceDeleteMode; targets: ForceDeleteConfirmTarget[]; runId?: never };

export type ForceDeleteSessionResult = SessionResult & { forceItems?: ForceDeleteItem[] };

export type RegularSessionAction = Exclude<SessionAction, { action: 'previewForceDelete' | 'confirmForceDelete' }>;
export type RegularBatchAction = Extract<RegularSessionAction, { action: 'batchForget' | 'batchArchive' | 'batchRestore' }>;

export function isRegularBatchAction(action: RegularSessionAction): action is RegularBatchAction {
  return action.action === 'batchForget' || action.action === 'batchArchive' || action.action === 'batchRestore';
}

// Single centralized cast to bridge pre-merge SessionAction/SessionResult with the agreed contract.
export async function requestForceDelete(
  action: ForceDeleteAction,
  signal?: AbortSignal,
): Promise<ForceDeleteSessionResult> {
  return sessionRequest(action as unknown as SessionAction, signal) as Promise<ForceDeleteSessionResult>;
}

export const FORCE_MAX_TARGETS = 250;
export const FORCE_MAX_BODY_BYTES = 56 * 1024;

export function isForceDeleteCandidate(
  row: Pick<SessionSummary, 'live' | 'pending' | 'activeWorktree' | 'recovery' | 'outstanding' | 'archived'>,
): boolean {
  return !row.archived && !row.live && !row.pending && !row.recovery && !row.outstanding && row.activeWorktree;
}

export function rowSnapshotKey(row?: SessionSummary): string {
  if (!row) return '';
  return JSON.stringify([
    row.turns, row.archived, row.live, row.pending, row.activeWorktree,
    row.recovery, row.outstanding, row.ownerState, row.worktreeStatus, row.branch,
  ]);
}

export function chunkForceTargets<T>(
  action: 'previewForceDelete' | 'confirmForceDelete',
  mode: ForceDeleteMode,
  targets: readonly T[],
): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  const encoder = new TextEncoder();
  const overhead = encoder.encode(JSON.stringify({ action, mode, targets: [] })).length;
  let bytes = overhead;
  for (const item of targets) {
    const encodedLen = encoder.encode(JSON.stringify(item)).length;
    const nextBytes = bytes + encodedLen + (current.length ? 1 : 0);
    if (current.length >= FORCE_MAX_TARGETS || (current.length > 0 && nextBytes > FORCE_MAX_BODY_BYTES)) {
      chunks.push(current);
      current = [item];
      bytes = overhead + encodedLen;
    } else {
      current.push(item);
      bytes = nextBytes;
    }
  }
  if (current.length) chunks.push(current);
  return chunks;
}

function validCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function hasCompleteDiscardMetadata(item: ForceDeleteItem): boolean {
  return nonEmptyString(item.path) &&
    nonEmptyString(item.branch) &&
    validCount(item.changedFiles) &&
    validCount(item.unmergedCommits);
}

/**
 * Strictly validate server preflight items against the immutable requested `{ runId, turn }`:
 * - Reject any item whose `runId` or `turn` does not match the original request (treat as `stale`).
 * - In `discard` mode, require non-empty `path`, `branch`, `changedFiles`, and `unmergedCommits`.
 * - Strip `token` on any rejected/skipped item so it can never be submitted.
 */
export function normalizeForcePreview(
  mode: ForceDeleteMode,
  requested: readonly ForceDeleteTarget[],
  rawItems: readonly ForceDeleteItem[],
): { eligible: ForceDeleteItem[]; skipped: ForceDeleteItem[] } {
  const byId = new Map<string, ForceDeleteItem>();
  for (const item of rawItems) {
    if (item && typeof item.runId === 'string' && !byId.has(item.runId)) {
      byId.set(item.runId, item);
    }
  }
  const eligible: ForceDeleteItem[] = [];
  const skipped: ForceDeleteItem[] = [];
  for (const req of requested) {
    const item = byId.get(req.runId);
    if (!item) {
      skipped.push({ runId: req.runId, turn: req.turn, reason: 'missing' });
      continue;
    }
    const { token, ...withoutToken } = item;
    if (item.runId !== req.runId || item.turn !== req.turn) {
      skipped.push({ ...withoutToken, runId: req.runId, turn: req.turn, reason: 'stale' });
      continue;
    }
    if (item.reason || !nonEmptyString(token)) {
      skipped.push({ ...withoutToken, reason: item.reason ?? 'unsafe' });
      continue;
    }
    if (mode === 'discard' && !hasCompleteDiscardMetadata(item)) {
      skipped.push({ ...withoutToken, reason: 'incomplete_discard' });
      continue;
    }
    eligible.push({ ...withoutToken, token });
  }
  return { eligible, skipped };
}

export type ForceExecutionEntry =
  | { kind: 'executed'; item: ForceDeleteItem }
  | { kind: 'unknown'; item: ForceDeleteItem; error?: string }
  | { kind: 'unsent'; item: ForceDeleteItem };

export function entryHasUncertainFacts(mode: ForceDeleteMode, entry: ForceExecutionEntry): boolean {
  if (entry.kind === 'unknown') return true;
  if (entry.kind !== 'executed') return false;
  const { item } = entry;
  if (typeof item.recordDeleted !== 'boolean') return true;
  const checkTree = mode === 'discard' || item.reason === 'partial' ||
    item.worktreeDeleted !== undefined || item.branchDeleted !== undefined;
  if (checkTree && (typeof item.worktreeDeleted !== 'boolean' || typeof item.branchDeleted !== 'boolean')) {
    return true;
  }
  return false;
}

const forceReasonLabels = {
  missing: 'sessionMissing',
  stale: 'sessionForceReasonStale',
  live: 'sessionStopFailed',
  pending: 'sessionPendingReason',
  active_worktree: 'sessionReviewTree',
  busy: 'sessionOccupied',
  worktree_failed: 'sessionTreeFailed',
  unreadable: 'sessionUnreadable',
  recovery: 'sessionRecovery',
  outstanding: 'sessionOutstanding',
  unsafe: 'sessionForceReasonUnsafe',
  unauthorized: 'sessionForceReasonUnauthorized',
  shared: 'sessionForceReasonShared',
  changed: 'sessionForceReasonChanged',
  branch_in_use: 'sessionForceReasonBranchInUse',
  partial: 'sessionForceReasonPartial',
  unsupported: 'sessionForceReasonUnsupported',
  incomplete_discard: 'sessionForceReasonIncompleteDiscard',
  unavailable: 'sessionFailed',
} as const;

export function forceReasonLabel(
  t: Translate,
  code?: string,
  row?: Pick<SessionSummary, 'archived' | 'live' | 'pending' | 'activeWorktree' | 'recovery' | 'outstanding' | 'worktreeStatus' | 'branch'>,
): string {
  if (code === 'unsupported' && row) {
    if (row.archived) return t('sessionForceReasonUnsupportedArchived');
    if (row.worktreeStatus && row.worktreeStatus !== 'active') return t('sessionForceReasonUnsupportedResidual');
    if (isSessionSafelyDeletable(row) && !row.worktreeStatus && !row.branch) return t('sessionForceReasonUnsupportedNormal');
  }
  if (code && Object.hasOwn(forceReasonLabels, code)) {
    return t(forceReasonLabels[code as keyof typeof forceReasonLabels]);
  }
  return t('sessionForceReasonUnknown');
}

export function forceReceiptSummary(
  t: Translate,
  mode: ForceDeleteMode,
  entries: readonly ForceExecutionEntry[],
  preflightSkipped: readonly ForceDeleteItem[],
): string {
  let deleted = 0;
  let notDeleted = 0;
  let unknown = 0;
  let unsent = 0;
  let freedWorktrees = 0;
  let freedBranches = 0;

  for (const entry of entries) {
    if (entry.kind === 'unsent') { unsent++; continue; }
    if (entry.kind === 'unknown') { unknown++; continue; }
    const { item } = entry;
    if (item.recordDeleted === true) deleted++;
    else if (item.recordDeleted === false) notDeleted++;
    else unknown++;
    if (item.worktreeDeleted === true) freedWorktrees++;
    if (item.branchDeleted === true) freedBranches++;
    if (typeof item.recordDeleted === 'boolean' && entryHasUncertainFacts(mode, entry)) {
      unknown++;
    }
  }

  const parts: string[] = [];
  if (deleted > 0 || (notDeleted === 0 && unknown === 0 && unsent === 0)) {
    parts.push(t('sessionForceResultSummary', { deleted }));
  }
  if (freedWorktrees) parts.push(t('sessionFreedTrees', { count: freedWorktrees }));
  if (freedBranches) parts.push(t('sessionForceResultBranches', { count: freedBranches }));
  if (notDeleted) parts.push(t('sessionForceResultNotDeleted', { count: notDeleted }));
  if (unknown) parts.push(t('sessionForceResultUnknown', { count: unknown }));
  if (unsent) parts.push(t('sessionForceResultUnsent', { count: unsent }));
  if (preflightSkipped.length) parts.push(t('sessionSkipped', { count: preflightSkipped.length }));
  return parts.join(' · ');
}
