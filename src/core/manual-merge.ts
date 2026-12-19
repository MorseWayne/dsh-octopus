/** Only local heads are selectable. repoId is for grouping, never a filesystem input. */
export const MAX_MANUAL_MEMBERS = 100;
export const MANUAL_MERGE_PATH = 'api/octopus/worktrees/manual-merge';
export type ManualMember = { sessionId: string; runId: string; turn: number };
export type ManualSelection = ManualMember & { snapshot: string };
export type ManualPlan = {
  deliveryGroup?: string | undefined;
  members: ManualSelection[];
  targetRef: string;
  targetCommit: string;
  strategy: 'squash';
  commitMessage?: string | undefined;
};
export type ManualMergeRequest =
  | { action: 'settings'; autoCleanup?: boolean | undefined }
  | { action: 'targets'; members: ManualMember[] }
  | { action: 'preflight'; includeDiff?: boolean | undefined; deliveryGroup?: string | undefined; members: ManualMember[]; targetRef: string; strategy: 'squash'; commitMessage?: string | undefined }
  | ({ action: 'commit' } & ManualPlan)
  | { action: 'restore_backups'; member: ManualMember; commit: string; targetRef: string }
  | { action: 'cleanup'; batchId: string; commit: string; members: ManualMember[] };

export type VerificationCleanup = {
  runId: string; turn: number; reported: boolean;
  tests?: NonNullable<import('./local-turn-receipt.ts').LocalTaskReport['tests']>;
  status: 'removed' | 'retained' | 'partial'; reason?: string;
};
export type PublishedDelivery = {
  group: string; tree: string; fileCount: number; additions?: number; deletions?: number;
  autoCleanup: boolean; checks: VerificationCleanup[];
};
export type ManualCleanupItem = ManualMember & { status: 'removed' | 'retained' | 'partial'; reason?: string };
export type ManualMergeResult =
  | { ok: false; error: string; affectedRuns?: string[]; paths?: string[]; batchId?: string; plannedCommit?: string }
  | { ok: true; action: 'restore_backups'; commit: string }
  | { ok: true; action: 'settings'; autoCleanup: boolean }
  | { ok: true; action: 'targets'; targets: (ManualMember & { repoId: string; refs: string[]; preferred?: string })[] }
  | { ok: true; action: 'preflight'; plan: ManualPlan; paths: string[]; autoCleanup: boolean; candidateTree?: string; diff?: string; diffOmitted?: boolean }
  | { ok: true; action: 'commit' | 'cleanup'; batchId: string; commit: string; items: ManualCleanupItem[]; checks?: VerificationCleanup[] };

/** Host-only evidence persisted in the turn journal before the single ref update. */
export type ManualProof = ManualMember & {
  repoId: string;
  targetRef: string;
  checkoutId: string;
  adminId: string;
  memberCount: number;
  ownerCreatedAt?: number;
  delivery?: PublishedDelivery;
  head: string;
  tree: string;
  index: string;
  seal?: string;
};
