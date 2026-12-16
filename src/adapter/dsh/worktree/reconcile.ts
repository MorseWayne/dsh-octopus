import { reviewTarget } from "../smart-merge-target.ts";
import { assertNativePublicationSettled, validateNativeCheckout } from "../opencode-native-worktree.ts";
import { closeSync, constants, openSync, readSync, existsSync, lstatSync, readlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { LocalAgentDiffFile, LocalAgentWorktreeInfo } from "../../../core/local-agent-runs.ts";
import { execFileAsync, RECONCILE_GIT_TIMEOUT_MS, MAX_ABSORPTION_CHECK_FILES, MAX_ABSORPTION_FILE_BYTES, type WorktreeReconcileOutcome, runGit, runGitBuffer, runGitOk, isWithinRoot, verifyManagedWorktree } from "./git-primitives.ts";
import { activeLinkedSymlinks, gitPathspecWithExcludes, collectChangeManifest } from "./diff.ts";
import { withMergeWorkspace, reviewPlan } from "./manual-ops.ts";

type TreeFileState =
  | { kind: 'file' | 'symlink'; content: Buffer }
  | 'missing'
  | 'unreadable';

function treeFileStatesEqual(a: TreeFileState, b: TreeFileState): boolean {
  if (a === 'unreadable' || b === 'unreadable') return false;
  if (a === 'missing' || b === 'missing') return a === b;
  return a.kind === b.kind && a.content.equals(b.content);
}

function inspectParentChain(root: string, candidate: string): 'ok' | 'missing' | 'unsafe' {
  const resolvedRoot = resolve(root);
  const parent = dirname(resolve(candidate));
  if (parent === resolvedRoot) return 'ok';
  if (!isWithinRoot(resolvedRoot, parent)) return 'unsafe';
  const ancestor = inspectParentChain(resolvedRoot, parent);
  if (ancestor !== 'ok') return ancestor;
  const st = lstatSync(parent, { throwIfNoEntry: false });
  if (!st) return 'missing';
  if (st.isSymbolicLink()) return 'unsafe';
  return st.isDirectory() ? 'ok' : 'missing';
}

function readWorkingTreeEntry(root: string, relPath: string): TreeFileState {
  if (!relPath || relPath.includes('\0') || relPath.split('/').some(seg => seg === '..' || seg.toLowerCase() === '.git')) {
    return 'unreadable';
  }
  const full = resolve(root, relPath);
  if (!isWithinRoot(root, full)) return 'unreadable';
  const parentState = inspectParentChain(root, full);
  if (parentState === 'unsafe') return 'unreadable';
  if (parentState === 'missing') return 'missing';
  const st = lstatSync(full, { throwIfNoEntry: false });
  if (!st) return 'missing';
  try {
    if (st.isSymbolicLink()) {
      return { kind: 'symlink', content: Buffer.from(readlinkSync(full), 'utf8') };
    }
    if (st.isFile()) {
      if (st.nlink !== 1 || st.size > MAX_ABSORPTION_FILE_BYTES) return 'unreadable';
      const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const buf = Buffer.allocUnsafe(st.size);
        let offset = 0;
        while (offset < st.size) {
          const read = readSync(fd, buf, offset, st.size - offset, offset);
          if (read <= 0) break;
          offset += read;
        }
        return { kind: 'file', content: offset === st.size ? buf : buf.subarray(0, offset) };
      } finally {
        closeSync(fd);
      }
    }
    return 'unreadable';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

async function readGitTreeEntry(repoDir: string, ref: string, relPath: string, env?: NodeJS.ProcessEnv): Promise<TreeFileState> {
  try {
    const listed = await runGit(
      repoDir,
      ['--no-optional-locks', '--literal-pathspecs', 'ls-tree', '-l', '-z', ref, '--', relPath],
      RECONCILE_GIT_TIMEOUT_MS, env,
    );
    if (!listed.stdout) return 'missing';
    const first = listed.stdout.split('\0')[0];
    if (!first) return 'missing';
    const tab = first.indexOf('\t');
    if (tab < 0) return 'unreadable';
    const parts = first.slice(0, tab).trim().split(/\s+/);
    const [mode, type, oid, sizeRaw] = parts;
    if (type !== 'blob' || !oid) return 'unreadable';
    const size = Number(sizeRaw);
    if (!Number.isFinite(size) || size < 0 || size > MAX_ABSORPTION_FILE_BYTES) return 'unreadable';
    const content = await runGitBuffer(repoDir, ['--no-optional-locks', 'cat-file', 'blob', oid], RECONCILE_GIT_TIMEOUT_MS, env);
    return { kind: mode === '120000' ? 'symlink' : 'file', content };
  } catch {
    return 'unreadable';
  }
}

// Batch by path count and byte size. A listing that cannot be matched exactly
// (e.g. a file/directory replacement) falls back to literal single-path reads.
async function readTreeBatch(repo: string, ref: string, paths: string[]): Promise<Map<string, TreeFileState> | undefined> {
  if (paths.length < 2 || paths.some(path => path.includes('\uFFFD'))) return;
  try {
    const { stdout } = await runGit(repo, ['--no-optional-locks', '--literal-pathspecs',
      'ls-tree', '-l', '-z', ref, '--', ...paths], RECONCILE_GIT_TIMEOUT_MS);
    const entries = new Map<string, TreeFileState>(paths.map(path => [path, 'missing']));
    const blobs: Array<{ path: string; oid: string; size: number; kind: 'symlink' | 'file' }> = [];
    let bytes = 0;
    for (const record of stdout.split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      const path = record.slice(tab + 1);
      if (tab < 0 || entries.get(path) !== 'missing') return;
      const [mode, type, oid, sizeText] = record.slice(0, tab).split(/\s+/);
      if (type !== 'blob' || !oid || !/^[a-f0-9]{40,64}$/.test(oid)) return;
      const size = Number(sizeText);
      entries.set(path, 'unreadable');
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_ABSORPTION_FILE_BYTES) continue;
      bytes += size;
      if (bytes > MAX_ABSORPTION_FILE_BYTES) return;
      blobs.push({ path, oid, size, kind: mode === '120000' ? 'symlink' : 'file' });
    }
    if (!blobs.length) return entries;

    const batch = execFileAsync('git', ['--no-optional-locks', 'cat-file', '--batch'], {
      cwd: repo, encoding: 'buffer', windowsHide: true, timeout: RECONCILE_GIT_TIMEOUT_MS,
      maxBuffer: MAX_ABSORPTION_FILE_BYTES + 64 * 1024,
    });
    batch.child.stdin!.on('error', () => {}); // Exit status and framing detect early closure.
    batch.child.stdin!.end(blobs.map(blob => blob.oid + '\n').join(''));
    const data = (await batch).stdout;
    let offset = 0;
    for (const { path, oid, size, kind } of blobs) {
      const header = data.indexOf(10, offset);
      if (header < 0 || data.toString('utf8', offset, header) !== oid + ' blob ' + size) return;
      const end = header + 1 + size;
      if (data[end] !== 10) return;
      entries.set(path, { kind, content: data.subarray(header + 1, end) });
      offset = end + 1;
    }
    if (offset === data.length) return entries;
  } catch { /* Keep the existing per-file missing/unreadable handling. */ }
}

export async function resolveBaseBranchRef(repoRoot: string, baseBranch: string): Promise<string | undefined> {
  if (baseBranch && baseBranch !== 'HEAD') {
    const candidate = `refs/heads/${baseBranch}`;
    if (await runGitOk(repoRoot, ['--no-optional-locks', 'show-ref', '--verify', '--quiet', candidate])) {
      return candidate;
    }
  }
  if (await runGitOk(repoRoot, ['--no-optional-locks', 'rev-parse', '--verify', '--quiet', 'HEAD'])) {
    return 'HEAD';
  }
  return undefined;
}

export async function areCommitsPatchEquivalent(cwd: string, upstreamRef: string, headRef: string, limitRef?: string): Promise<boolean> {
  try {
    const args = limitRef
      ? ['--no-optional-locks', 'cherry', upstreamRef, headRef, limitRef]
      : ['--no-optional-locks', 'cherry', upstreamRef, headRef];
    const out = (await runGit(cwd, args, RECONCILE_GIT_TIMEOUT_MS)).stdout;
    const lines = out.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    return lines.length > 0 && !lines.some(line => line.startsWith('+ '));
  } catch {
    return false;
  }
}

export function summarizeDiffFiles(files: readonly LocalAgentDiffFile[]): { changedFilesCount: number; additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { changedFilesCount: files.length, additions, deletions };
}

export function collectChangedFilesAgainst(
  worktreePath: string,
  baseRef: string,
  excludedSymlinks: ReadonlySet<string>,
): Promise<LocalAgentDiffFile[]> {
  return collectChangeManifest(worktreePath, baseRef,
    args => runGit(worktreePath, ['--no-optional-locks', ...args], RECONCILE_GIT_TIMEOUT_MS),
    () => excludedSymlinks);
}

export async function reconcileLocalAgentWorktree(info: LocalAgentWorktreeInfo): Promise<WorktreeReconcileOutcome> {
  const publication = assertNativePublicationSettled(info);
  if (info.openCodeNative && info.status === 'active' && existsSync(info.path)) {
    await verifyManagedWorktree(info);
    await validateNativeCheckout(info);
  }
  let outcome: WorktreeReconcileOutcome;
  try { outcome = await inspectWorktreeChanges(info); }
  catch (error) {
    // A missing historical target must not block scans or authorize cleanup.
    if (!info.agentMerge || !(error instanceof Error) || !['target_changed', 'invalid_target'].includes(error.message)) throw error;
    outcome = { state: 'pending_changes', hasChanges: true, detail: error.message };
  }
  assertNativePublicationSettled(info, publication);
  if (outcome.state !== 'merged_external') return outcome;
  try {
    const plan = await withMergeWorkspace(info.repoRoot, true, opts => reviewPlan(info, opts));
    assertNativePublicationSettled(info, publication);
    if (plan.external) return { ...outcome, branchMerged: true, sourceCommit: plan.worker, targetCommit: plan.main };
  } catch { /* File-copy and patch-equivalence observations alone cannot close a run. */ }
  assertNativePublicationSettled(info, publication);
  return { ...outcome, state: 'pending_changes', hasChanges: true, branchMerged: false, detail: 'Committed integration could not be verified' };
}

async function inspectWorktreeChanges(info: LocalAgentWorktreeInfo): Promise<WorktreeReconcileOutcome> {
  const baseRef = info.baselineCommit ?? info.baseCommit;
  const repoExists = Boolean(info.repoRoot && existsSync(info.repoRoot));

  // Case 1: Directory missing on disk.
  if (!existsSync(info.path)) {
    if (!repoExists) {
      return {
        state: 'missing',
        hasChanges: false,
        branchMerged: false,
        branchExists: false,
        hasUnmergedCommits: false,
        detail: 'Worktree directory and source repository no longer exist',
      };
    }
    const branchRef = `refs/heads/${info.branch}`;
    const branchExists = Boolean(info.branch) && await runGitOk(info.repoRoot, ['--no-optional-locks', 'show-ref', '--verify', '--quiet', branchRef]);
    if (!branchExists) {
      return {
        state: 'missing',
        hasChanges: false,
        branchMerged: false,
        branchExists: false,
        hasUnmergedCommits: false,
        detail: 'Worktree directory and branch ref are no longer present',
      };
    }
    const baseBranchRef = info.agentMerge ? (await reviewTarget(info)).oid : await resolveBaseBranchRef(info.repoRoot, info.baseBranch);
    let aheadCount = 0;
    try {
      aheadCount = Number((await runGit(info.repoRoot, ['--no-optional-locks', 'rev-list', '--count', `${baseRef}..${branchRef}`], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim()) || 0;
    } catch {
      aheadCount = 1;
    }
    if (aheadCount === 0) {
      return {
        state: 'missing',
        hasChanges: false,
        branchMerged: false,
        branchExists: true,
        hasUnmergedCommits: false,
        detail: 'Worktree directory is missing; branch has no commits ahead of baseline',
      };
    }
    if (baseBranchRef) {
      if (await runGitOk(info.repoRoot, ['--no-optional-locks', 'merge-base', '--is-ancestor', branchRef, baseBranchRef])) {
        return {
          state: 'missing',
          hasChanges: false,
          branchMerged: true,
          branchExists: true,
          hasUnmergedCommits: false,
          detail: 'Worktree directory is missing; branch is already merged into base branch',
        };
      }
    }
    return {
      state: 'missing',
      hasChanges: true,
      branchMerged: false,
      branchExists: true,
      hasUnmergedCommits: true,
      detail: 'Worktree directory is missing; branch still contains unmerged commits',
    };
  }

  // Case 2: Directory exists on disk.
  const linked = activeLinkedSymlinks(info);
  let files: LocalAgentDiffFile[];
  try {
    files = await collectChangedFilesAgainst(info.path, baseRef, linked);
  } catch (err) {
    return {
      state: 'pending_changes',
      hasChanges: true,
      detail: `Could not inspect Git worktree state: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (files.length === 0) {
    return {
      state: 'empty',
      hasChanges: false,
      changedFilesCount: 0,
      additions: 0,
      deletions: 0,
    };
  }

  const summary = summarizeDiffFiles(files);
  if (!repoExists) {
    return {
      state: 'pending_changes',
      hasChanges: true,
      ...summary,
      detail: 'Source repository no longer exists on disk',
    };
  }

  const baseBranchRef = info.agentMerge ? (await reviewTarget(info)).oid : await resolveBaseBranchRef(info.repoRoot, info.baseBranch);

  // Ancestry & patch-equivalence checks when worktree has only clean commits ahead of baseRef.
  try {
    const linkedExcludes = gitPathspecWithExcludes(linked);
    const porcelain = (await runGit(info.path, ['--no-optional-locks', 'status', '--porcelain', ...linkedExcludes], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim();
    if (!porcelain && baseBranchRef) {
      const wtHead = (await runGit(info.path, ['--no-optional-locks', 'rev-parse', 'HEAD'], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim();
      const aheadCount = Number((await runGit(info.path, ['--no-optional-locks', 'rev-list', '--count', `${baseRef}..${wtHead}`], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim()) || 0;
      if (aheadCount > 0 && wtHead) {
        if (await runGitOk(info.repoRoot, ['--no-optional-locks', 'merge-base', '--is-ancestor', wtHead, baseBranchRef])) {
          return {
            state: 'merged_external',
            hasChanges: false,
            branchMerged: true,
            detail: 'Branch commits are merged into base branch',
          };
        }
        if (await areCommitsPatchEquivalent(info.repoRoot, baseBranchRef, wtHead, baseRef)) {
          return {
            state: 'merged_external',
            hasChanges: false,
            branchMerged: true,
            detail: 'All commits are patch-equivalent in base branch',
          };
        }
      }
    }
  } catch { /* fall through to content comparison */ }

  // External git apply / file-copy absorption & divergence check (handles committed and uncommitted edits).
  const targetPaths = new Set<string>();
  for (const file of files) {
    targetPaths.add(file.path);
    if (file.oldPath) targetPaths.add(file.oldPath);
  }
  if (targetPaths.size > MAX_ABSORPTION_CHECK_FILES) {
    return { state: 'pending_changes', hasChanges: true, ...summary };
  }

  let mainCurrentBranch = '';
  try {
    mainCurrentBranch = (await runGit(info.repoRoot, ['--no-optional-locks', 'rev-parse', '--abbrev-ref', 'HEAD'], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim();
  } catch { /* ignore */ }
  const branch = info.agentMerge ? info.agentMerge.targetBranch ?? 'main' : info.baseBranch;
  const checkMainWorkingTree = !baseBranchRef || branch === 'HEAD' || mainCurrentBranch === branch;

  const paths = [...targetPaths];
  let allAbsorbed = true;
  for (let offset = 0; offset < paths.length; offset += 64) {
    const chunk = paths.slice(offset, offset + 64);
    const main = baseBranchRef ? await readTreeBatch(info.repoRoot, baseBranchRef, chunk) : undefined;
    let base: Map<string, TreeFileState> | undefined;
    let loadedBase = false;
    for (const relPath of chunk) {
      const wtEntry = readWorkingTreeEntry(info.path, relPath);
      if (wtEntry === 'unreadable') return { state: 'pending_changes', hasChanges: true, ...summary };
      const mainWtEntry = checkMainWorkingTree ? readWorkingTreeEntry(info.repoRoot, relPath) : 'unreadable';
      if (treeFileStatesEqual(wtEntry, mainWtEntry)) continue;
      const mainHeadEntry = baseBranchRef
        ? main?.get(relPath) ?? await readGitTreeEntry(info.repoRoot, baseBranchRef, relPath) : 'unreadable';
      if (treeFileStatesEqual(wtEntry, mainHeadEntry)) continue;
      allAbsorbed = false;
      if (!loadedBase) {
        base = await readTreeBatch(info.path, baseRef, chunk);
        loadedBase = true;
      }
      const baseEntry = base?.get(relPath) ?? await readGitTreeEntry(info.path, baseRef, relPath);
      const comparisonMain = checkMainWorkingTree ? mainWtEntry : mainHeadEntry;
      // One unabsorbed path unchanged on main rules out both merge and divergence.
      if (baseEntry === 'unreadable' || comparisonMain === 'unreadable' || treeFileStatesEqual(comparisonMain, baseEntry)) {
        return { state: 'pending_changes', hasChanges: true, ...summary };
      }
    }
  }

  if (allAbsorbed) {
    return {
      state: 'merged_external',
      hasChanges: false,
      detail: 'All changed files are already present on the target',
    };
  }
  return {
    state: 'diverged',
    hasChanges: true,
    ...summary,
    detail: 'The target branch has newer changes in overlapping files',
  };
}

/** Computes total regular-file bytes inside a directory without ever traversing or counting symlinks. */
