// Barrel re-export for the modularized worktree subsystem under ./worktree/.
export { DEFAULT_WORKTREE_SHARED_DIRS, runNativeGit, verifyManagedWorktree, commonGitDirectory, isStrictPhysicalChild } from "./worktree/git-primitives.ts";
export type { WorktreeReconcileOutcome, WorktreeStorageScanOptions, WorktreeCleanupEntryInput, WorktreeCleanupOptions, WorktreeCreateOptions } from "./worktree/git-primitives.ts";
export { InvalidDiffPath, getLocalAgentWorktreeDiff, getLocalAgentWorktreeFileDiff } from "./worktree/diff.ts";
export { readCombinedPatch, removeVerificationCheckout, MergeDecisionRequired, inspectRootMerge, rootReviewDiff, withRootReviewBatch, type RootReviewBatch, recheckRootMerge, markManualRetention, withManualCandidate, CleanupIncomplete, discardLocalAgentWorktree, checkManualSource, removeManualWorktree, removeIntegratedWorktree } from "./worktree/manual-ops.ts";
export { parseWorktreeIncludeFile, createLocalAgentWorktree } from "./worktree/env-setup.ts";
export { reconcileLocalAgentWorktree } from "./worktree/reconcile.ts";
export { computeDirectorySizeBytes, computeDirectorySizeBytesAsync, scanWorktreeStorage, removeSafeStorageItem, cleanupWorktreeEntry, cleanupWorktrees, reclaimOrphanWorktreeArtifacts } from "./worktree/storage.ts";
