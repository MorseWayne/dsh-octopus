/** Only local heads are selectable. repoId is for grouping, never a filesystem input. */
export const MAX_MANUAL_MEMBERS = 100;
export const MANUAL_MERGE_PATH = 'api/octopus/worktrees/manual-merge';
export type ManualMember = { sessionId: string; runId: string; turn: number };
export type ManualSelection = ManualMember & { snapshot: string };
export type ManualPlan = {
  members: ManualSelection[];
  targetRef: string;
  targetCommit: string;
  strategy: 'squash';
  commitMessage?: string | undefined;
};
export type ManualMergeRequest =
  | { action: 'settings'; autoCleanup?: boolean | undefined }
  | { action: 'targets'; members: ManualMember[] }
  | { action: 'preflight'; members: ManualMember[]; targetRef: string; strategy: 'squash'; commitMessage?: string | undefined }
  | ({ action: 'commit' } & ManualPlan)
  | { action: 'restore_backups'; member: ManualMember; commit: string; targetRef: string }
  | { action: 'cleanup'; batchId: string; commit: string; members: ManualMember[] };

export type ManualCleanupItem = ManualMember & { status: 'removed' | 'retained' | 'partial'; reason?: string };
export type ManualMergeResult =
  | { ok: false; error: string; paths?: string[]; batchId?: string; plannedCommit?: string }
  | { ok: true; action: 'restore_backups'; commit: string }
  | { ok: true; action: 'settings'; autoCleanup: boolean }
  | { ok: true; action: 'targets'; targets: (ManualMember & { repoId: string; refs: string[]; preferred?: string })[] }
  | { ok: true; action: 'preflight'; plan: ManualPlan; paths: string[]; autoCleanup: boolean }
  | { ok: true; action: 'commit' | 'cleanup'; batchId: string; commit: string; items: ManualCleanupItem[] };

/** Host-only evidence persisted in the turn journal before the single ref update. */
export type ManualProof = ManualMember & {
  repoId: string;
  targetRef: string;
  checkoutId: string;
  adminId: string;
  memberCount: number;
  ownerCreatedAt?: number;
  head: string;
  tree: string;
  index: string;
  seal?: string;
};
