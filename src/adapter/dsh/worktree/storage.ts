import { verifyPublishedPlan, assertResolverGitConfig, checkoutFields } from "../checkout-sync.ts";
import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { type BigIntStats, closeSync, fstatSync, constants, openSync, readSync, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import { isLocalAgentRunLive, isMergeOid, pendingPublication, hasCheckoutBackups, currentStorageOwner, type LocalAgentRunSnapshot, type LocalAgentWorktreeInfo, type WorktreeCleanupResult, type WorktreeStorageClassification, type WorktreeStorageItem, type WorktreeStorageSnapshot } from "../../../core/local-agent-runs.ts";
import { RECONCILE_GIT_TIMEOUT_MS, MAX_COPY_TOTAL_ENTRIES, MAX_ABSORPTION_FILE_BYTES, MAX_DIR_SCAN_DEPTH, MAX_DIR_SCAN_ENTRIES, MAX_STORAGE_HASH_BYTES, WORKTREE_BRANCH_PREFIX, type WorktreeReconcileOutcome, type WorktreeStorageScanOptions, type WorktreeCleanupEntryInput, type WorktreeCleanupOptions, runNativeGit, runGit, runGitBuffer, runGitOk, sanitizeWorktreeId, isWithinRoot, directoryIdentity, verifyManagedWorktree, commonGitDirectory, isStrictPhysicalChild } from "./git-primitives.ts";
import { removeSessionWorktree, type DiscardReservation, type ObserveDirectory, deleteBranchAt, workspaceGitFlags, assertCleanupAllowed, coverageRetentionPath, withWorktreePathLock, assertSoleBranchCheckout, type CleanupCheck, inspectIntegratedWorktree, checkManualSource, removeIntegratedWorktree } from "./manual-ops.ts";
import { resolveBaseBranchRef, areCommitsPatchEquivalent, summarizeDiffFiles, collectChangedFilesAgainst, reconcileLocalAgentWorktree } from "./reconcile.ts";

export function computeDirectorySizeBytes(dirPath: string): number {
  let total = 0;
  let entriesSeen = 0;
  const walk = (current: string, depth: number) => {
    if (depth > MAX_DIR_SCAN_DEPTH || entriesSeen >= MAX_DIR_SCAN_ENTRIES) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      entriesSeen++;
      if (entriesSeen > MAX_DIR_SCAN_ENTRIES) return;
      if (entry.isSymbolicLink()) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        try {
          total += lstatSync(full).size;
        } catch { /* ignore disappearing entry */ }
      }
    }
  };
  walk(dirPath, 0);
  return total;
}

const MAX_GIT_POINTER_BYTES = 64 * 1024;

function samePointer(a: BigIntStats, b: BigIntStats) {
  return b.isFile() && b.nlink === 1n && a.dev === b.dev && a.ino === b.ino && a.mode === b.mode &&
    a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs;
}

function readPointer(path: string, stat: BigIntStats) {
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > MAX_GIT_POINTER_BYTES) throw new Error('unverified_directory');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!samePointer(stat, fstatSync(fd, { bigint: true }))) throw new Error('checkout_changed');
    const bytes = Buffer.alloc(Number(stat.size));
    if (readSync(fd, bytes) !== bytes.length || !samePointer(stat, fstatSync(fd, { bigint: true })))
      throw new Error('checkout_changed');
    return bytes;
  } finally { closeSync(fd); }
}

// Use the Git index as the content digest for unchanged tracked paths. Git's
// C rows identify working changes, even when the staged version differs too.
// Keep the manifest and all file bytes local to this inspection.
async function storageIndex(item: WorktreeStorageItem) {
  const root = item.path;
  const hash = createHash('sha256');
  const clean = new Set<string>();
  if (realpathSync.native(root) !== root || directoryIdentity(root) !== item.directoryIdentity)
    throw new Error('checkout_changed');
  const dotGit = join(root, '.git');
  const pointer = lstatSync(dotGit, { bigint: true, throwIfNoEntry: false });
  if (!pointer && !item.runId && !item.repoRoot && item.classification === 'orphan_clean')
    return { hash, clean, emptyOnly: true };
  if (!pointer || !item.repoRoot || !item.branch) throw new Error('unverified_directory');
  const pointerBytes = readPointer(dotGit, pointer);
  const [top, common, admin, index, head, ref] = await checkoutFields(root, [
    ['--show-toplevel'], ['--git-common-dir'], ['--absolute-git-dir'], ['--git-path', 'index'],
    ['HEAD'], ['--symbolic-full-name', 'HEAD'],
  ]);
  if (top !== root || !common || !admin || dirname(admin) !== join(common, 'worktrees') ||
      realpathSync.native(admin) !== admin || common !== await commonGitDirectory(item.repoRoot) ||
      index !== join(admin, 'index') || !lstatSync(index).isFile() || existsSync(index + '.lock') ||
      !isMergeOid(head) || ref !== 'refs/heads/' + item.branch) throw new Error('checkout_changed');
  const backlink = join(admin, 'gitdir');
  const backlinkStat = lstatSync(backlink, { bigint: true });
  if (resolve(admin, readPointer(backlink, backlinkStat).toString().replace(/\r?\n$/, '')) !== dotGit)
    throw new Error('checkout_changed');
  await assertResolverGitConfig(root);
  const start = lstatSync(index, { bigint: true });
  if (start.nlink !== 1n) throw new Error('unsupported_index');
  const listing = await runGitBuffer(root, [...workspaceGitFlags, '--no-optional-locks',
    '-c', 'core.trustctime=true', '-c', 'core.checkStat=default', 'ls-files', '--cached', '--modified', '--stage', '-v', '-z']);
  item.headOid = head;
  if (!isUtf8(listing)) throw new Error('unsupported_index');
  hash.update(JSON.stringify([common, directoryIdentity(common), admin, directoryIdentity(admin), head, ref,
    String(pointer.uid), String(pointer.gid), pointerBytes.length]))
    .update(pointerBytes).update(listing);
  for (const line of listing.toString().split('\0')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab < 0 || !/^[HC] (100644|100755|120000) (?:[a-f0-9]{40}|[a-f0-9]{64}) 0$/.test(line.slice(0, tab)))
      throw new Error('unsupported_index');
    const path = line.slice(tab + 1);
    if (line[0] === 'H') clean.add(path);
    else clean.delete(path);
  }
  const unchanged = () => {
    const end = lstatSync(index, { bigint: true });
    return samePointer(pointer, lstatSync(dotGit, { bigint: true })) &&
      samePointer(backlinkStat, lstatSync(backlink, { bigint: true })) &&
      start.dev === end.dev && start.ino === end.ino && start.ctimeNs === end.ctimeNs &&
      start.size === end.size && !existsSync(index + '.lock');
  };
  return { hash, clean, emptyOnly: false, pointer, unchanged };
}

// Piggyback on the existing size walk. Include ignored and untracked files,
// modes, links and empty directories. Never follow a link to collect bytes.
// A partial size estimate is useful for display but cannot authorize deletion.
async function storageInventory(root: string, source?: Awaited<ReturnType<typeof storageIndex>> | 'retain',
  observe?: ObserveDirectory, originalPointer?: BigIntStats) {
  // Open file descriptors survive Git's move. Re-stat earlier entries after
  // the last content walk, bounded by the same entry limit and batch size.
  const versions: Array<{ path: string; ino: bigint; ctime: bigint }> | undefined = observe ? [] : undefined;
  let total = 0, entriesSeen = 0, bytes = 0, files = 0;
  const metadataOnly = source === 'retain';
  const index = source === 'retain' ? undefined : source;
  let hash = metadataOnly ? createHash('sha256').update('retain:') : index?.hash;
  let buffer: Buffer | undefined;
  const walk = async (current: string, depth: number): Promise<void> => {
    if (depth > MAX_DIR_SCAN_DEPTH || entriesSeen >= MAX_DIR_SCAN_ENTRIES) { hash = undefined; return; }
    const dir = await lstat(current, { bigint: true });
    if (!dir.isDirectory() || realpathSync.native(current) !== current) throw new Error('checkout_changed');
    observe?.(current, dir.dev, dir.ino);
    if (depth === 0) versions?.push({ path: current, ino: dir.ino, ctime: dir.ctimeNs });
    const entries = await readdir(current, { withFileTypes: true, encoding: 'utf8' });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    if (entries.length && index?.emptyOnly) hash = undefined;
    const subdirs: string[] = [];
    for (let offset = 0; offset < entries.length; offset += 32) {
      const batch = entries.slice(offset, offset + 32);
      const stats = await Promise.all(batch.map(entry => lstat(join(current, entry.name), { bigint: true }).catch(() => undefined)));
      for (const [i, entry] of batch.entries()) {
        if (++entriesSeen > MAX_DIR_SCAN_ENTRIES) { hash = undefined; return; }
        const st = stats[i];
        if (!st || entry.name.includes('\uFFFD')) { hash = undefined; continue; }
        const full = join(current, entry.name);
        const path = full.slice(root.length + 1).split(sep).join('/');
        if (st.isDirectory() && st.dev === dir.dev) subdirs.push(full);
        if (st.dev !== dir.dev) { hash = undefined; continue; }
        if (st.isFile()) total += Number(st.size);
        if (!hash) continue;
        versions?.push({ path: full, ino: st.ino, ctime: st.ctimeNs });
        const times = path === '.git' && originalPointer ? originalPointer : st;
        hash.update(JSON.stringify([path, st.dev, st.ino, st.mode, st.size, times.mtimeNs, times.ctimeNs].map(String)));
        if (entry.name.toLowerCase() === '.git') {
          if (path !== '.git' || !st.isFile() || (index?.pointer && !samePointer(index.pointer, st))) hash = undefined;
          continue;
        }
        if (st.isDirectory() || metadataOnly) continue;
        if (st.isSymbolicLink()) {
          hash.update(readlinkSync(full, { encoding: 'buffer' })).update('\0');
          continue;
        }
        if (!st.isFile() || st.nlink !== 1n) { hash = undefined; continue; }
        if (index?.clean.has(path)) continue;
        bytes += Number(st.size);
        if (++files > MAX_COPY_TOTAL_ENTRIES || bytes > MAX_STORAGE_HASH_BYTES || st.size > MAX_ABSORPTION_FILE_BYTES ||
            realpathSync.native(current) !== current) { hash = undefined; continue; }
        const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const same = () => {
            const actual = fstatSync(fd, { bigint: true });
            return actual.isFile() && actual.dev === st.dev && actual.ino === st.ino && actual.nlink === 1n &&
              actual.size === st.size && actual.ctimeNs === st.ctimeNs && actual.mtimeNs === st.mtimeNs;
          };
          if (!same()) throw new Error('checkout_changed');
          buffer ??= Buffer.allocUnsafe(65536);
          for (let done = 0; done < Number(st.size);) {
            const n = readSync(fd, buffer, 0, Math.min(buffer.length, Number(st.size) - done), done);
            if (!n) throw new Error('checkout_changed');
            hash.update(buffer.subarray(0, n));
            done += n;
          }
          if (!same()) throw new Error('checkout_changed');
        } finally { closeSync(fd); }
      }
    }
    for (const subdir of subdirs) await walk(subdir, depth + 1);
    if (hash) {
      const end = await lstat(current, { bigint: true });
      if (end.dev !== dir.dev || end.ino !== dir.ino || end.ctimeNs !== dir.ctimeNs) hash = undefined;
    }
  };
  try {
    await walk(root, 0);
    if (hash && versions) {
      for (let offset = 0; offset < versions.length; offset += 32) {
        const stable = await Promise.all(versions.slice(offset, offset + 32).map(async entry => {
          const now = await lstat(entry.path, { bigint: true });
          return now.ino === entry.ino && now.ctimeNs === entry.ctime;
        }));
        if (stable.includes(false)) { hash = undefined; break; }
      }
    }
    if (index?.unchanged && !index.unchanged()) hash = undefined;
  } catch { hash = undefined; }
  return { sizeBytes: total, digest: hash?.digest('hex') };
}

// Cover tracked, ignored and temporary entries without opening their files.
// A complete metadata walk alone never authorizes Git cleanup.
export async function retainedDirectoryVersion(root: string, observe?: ObserveDirectory) {
  const { digest } = await storageInventory(root, 'retain', observe);
  if (!digest) throw new Error('checkout_changed');
  return digest;
}

export async function computeDirectorySizeBytesAsync(dirPath: string): Promise<number> {
  return (await storageInventory(dirPath)).sizeBytes;
}

interface OrphanInspectionResult {
  repoRoot?: string;
  baseBranch?: string;
  branch?: string;
  classification: 'orphan_clean' | 'orphan_dirty';
  hasChanges: boolean;
  changedFilesCount?: number;
  additions?: number;
  deletions?: number;
  detail?: string;
}

async function orphanRepository(root: string) {
  try {
    const top = await runGit(root, ['--no-optional-locks', 'rev-parse', '--show-toplevel'], RECONCILE_GIT_TIMEOUT_MS);
    const repoRoot = top.stdout.trim();
    if (!repoRoot) return;
    const branch = await runGit(repoRoot, ['--no-optional-locks', 'rev-parse', '--abbrev-ref', 'HEAD'], RECONCILE_GIT_TIMEOUT_MS)
      .catch(() => undefined);
    return { repoRoot, baseBranch: branch?.stdout.trim() || 'HEAD' };
  } catch { return; }
}

type OrphanRepositories = Map<string, ReturnType<typeof orphanRepository>>;

async function resolveWorktreeGitPointer(dirPath: string, repos: OrphanRepositories) {
  const dotGit = join(dirPath, '.git');
  const st = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.size > MAX_GIT_POINTER_BYTES) return undefined;
  let content: string;
  try {
    content = readFileSync(dotGit, 'utf8');
  } catch {
    return undefined;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(content);
  if (!match?.[1]) return undefined;
  const gitDir = resolve(dirPath, match[1].trim());
  if (!existsSync(gitDir)) return undefined;

  let branch: string | undefined;
  try {
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
    if (head.startsWith('ref: refs/heads/')) {
      const candidate = head.slice('ref: refs/heads/'.length).trim();
      if (candidate.startsWith(WORKTREE_BRANCH_PREFIX)) {
        branch = candidate;
      }
    }
  } catch { /* detached or unreadable HEAD */ }

  let commonDir = gitDir;
  const commonDirFile = join(gitDir, 'commondir');
  try {
    if (lstatSync(commonDirFile).isFile()) {
      commonDir = resolve(gitDir, readFileSync(commonDirFile, 'utf8').trim());
    }
  } catch { /* use gitDir */ }

  const root = dirname(commonDir);
  if (basename(commonDir) !== '.git' || !existsSync(root)) return { branch };
  // Sibling checkouts share one source checkout. Never reuse across scans.
  if (!repos.has(root)) repos.set(root, orphanRepository(root));
  const repo = await repos.get(root);
  return { branch, repoRoot: repo?.repoRoot, baseBranch: repo?.baseBranch };
}

function findLinkedRepoSymlinks(dirPath: string, repoRoot: string): Set<string> {
  const result = new Set<string>();
  let realRepo: string;
  try {
    realRepo = realpathSync(repoRoot);
  } catch {
    return result;
  }
  const entries = (() => {
    try { return readdirSync(dirPath, { withFileTypes: true }); } catch { return []; }
  })();
  for (const entry of entries) {
    if (!entry.isSymbolicLink() || entry.name === '.git') continue;
    try {
      const target = resolve(dirPath, readlinkSync(join(dirPath, entry.name)));
      if (isWithinRoot(realRepo, target)) result.add(entry.name);
    } catch { /* ignore dangling symlink */ }
  }
  return result;
}

async function inspectOrphanWorktree(dirPath: string, repos: OrphanRepositories): Promise<OrphanInspectionResult> {
  const pointer = await resolveWorktreeGitPointer(dirPath, repos);
  if (!pointer) {
    try {
      if (readdirSync(dirPath).length === 0) {
        return { classification: 'orphan_clean', hasChanges: false, detail: 'Empty orphan directory' };
      }
    } catch { /* fall through */ }
    return {
      classification: 'orphan_dirty',
      hasChanges: true,
      detail: 'Unrecognized directory (not a linked Git worktree)',
    };
  }
  const { repoRoot, branch } = pointer;
  const meta = { ...(repoRoot ? { repoRoot } : {}), ...(branch ? { branch } : {}) };
  if (!repoRoot || !existsSync(repoRoot)) {
    return {
      ...meta,
      classification: 'orphan_dirty',
      hasChanges: true,
      detail: 'Source repository no longer exists',
    };
  }
  try {
    const baseBranch = pointer.baseBranch ?? 'HEAD';
    const excludedSymlinks = findLinkedRepoSymlinks(dirPath, repoRoot);
    const dirtyFiles = await collectChangedFilesAgainst(dirPath, 'HEAD', excludedSymlinks);
    if (dirtyFiles.length > 0) {
      return {
        ...meta,
        baseBranch,
        classification: 'orphan_dirty',
        hasChanges: true,
        ...summarizeDiffFiles(dirtyFiles),
        detail: 'Orphan worktree has uncommitted changes',
      };
    }
    const mainRef = await resolveBaseBranchRef(repoRoot, baseBranch);
    if (!mainRef) {
      return {
        ...meta,
        baseBranch,
        classification: 'orphan_dirty',
        hasChanges: true,
        detail: 'Could not resolve base branch in source repository',
      };
    }
    const wtHead = (await runGit(dirPath, ['--no-optional-locks', 'rev-parse', 'HEAD'], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim();
    if (!wtHead) {
      return { ...meta, baseBranch, classification: 'orphan_dirty', hasChanges: true, detail: 'Could not resolve orphan HEAD commit' };
    }
    if (await runGitOk(repoRoot, ['--no-optional-locks', 'merge-base', '--is-ancestor', wtHead, mainRef])) {
      return {
        ...meta,
        baseBranch,
        classification: 'orphan_clean',
        hasChanges: false,
        changedFilesCount: 0,
        additions: 0,
        deletions: 0,
        detail: 'No uncommitted or unmerged changes',
      };
    }
    if (await areCommitsPatchEquivalent(repoRoot, mainRef, wtHead)) {
      return {
        ...meta,
        baseBranch,
        classification: 'orphan_clean',
        hasChanges: false,
        changedFilesCount: 0,
        additions: 0,
        deletions: 0,
        detail: 'All orphan commits are patch-equivalent in main branch',
      };
    }
    let summary = { changedFilesCount: 0, additions: 0, deletions: 0 };
    try {
      const mergeBase = (await runGit(repoRoot, ['--no-optional-locks', 'merge-base', mainRef, wtHead], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim();
      if (mergeBase) {
        summary = summarizeDiffFiles(await collectChangedFilesAgainst(dirPath, mergeBase, excludedSymlinks));
      }
    } catch { /* keep default counts */ }
    return {
      ...meta,
      baseBranch,
      classification: 'orphan_dirty',
      hasChanges: true,
      ...summary,
      detail: 'Orphan branch has unmerged commits',
    };
  } catch (err) {
    return {
      ...meta,
      classification: 'orphan_dirty',
      hasChanges: true,
      detail: `Could not inspect orphan worktree: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function runMatchPriority(run: LocalAgentRunSnapshot): number {
  if (isLocalAgentRunLive(run.phase)) return 3;
  if (run.worktree?.status === 'active') return 2;
  if (run.worktree?.status === 'handed_off') return 0;
  return 1;
}

function preferRun(current: LocalAgentRunSnapshot | undefined, candidate: LocalAgentRunSnapshot): LocalAgentRunSnapshot {
  if (!current) return candidate;
  const pDiff = runMatchPriority(candidate) - runMatchPriority(current);
  if (pDiff !== 0) return pDiff > 0 ? candidate : current;
  return (candidate.finishedAt ?? candidate.updatedAt) > (current.finishedAt ?? current.updatedAt) ? candidate : current;
}

const CLASSIFICATION_ORDER: Readonly<Record<WorktreeStorageClassification, number>> = {
  live: 0,
  pending_changes: 1,
  diverged: 2,
  orphan_dirty: 3,
  missing: 4,
  merged_external: 5,
  empty: 6,
  orphan_clean: 7,
};

// Bound subprocess fan-out and keep directory order deterministic. Drain all
// workers before releasing any caller's storage locks, including on failure.
// Session rows need byte counts only. Never inspect unregistered paths or mint cleanup tokens.
export async function sessionWorktreeSizes(base: string, rows: readonly {
  runId: string; worktreePath?: string; worktreeStatus?: string;
}[]) {
  const paths = new Map<string, string>();
  for (const row of rows) {
    const path = row.worktreePath;
    if (!path || row.worktreeStatus === 'handed_off' || dirname(path) !== base || resolve(path) !== path) continue;
    paths.set(path, row.runId);
  }
  const items = await mapStorage([...paths], async ([path, runId]) => {
    if (!(await lstat(path).catch(() => undefined))?.isDirectory()) return;
    return { runId, sizeBytes: await computeDirectorySizeBytesAsync(path) };
  });
  return { items: items.filter(item => item !== undefined), scannedAt: Date.now() };
}

async function mapStorage<T, R>(values: T[], visit: (value: T) => Promise<R>): Promise<R[]> {
  const result = new Array<R>(values.length);
  let next = 0;
  async function worker() {
    while (next < values.length) {
      const index = next++;
      result[index] = await visit(values[index]!);
    }
  }
  const done = await Promise.allSettled(Array.from({ length: Math.min(4, values.length) }, worker));
  for (const task of done) if (task.status === 'rejected') throw task.reason;
  return result;
}

function cleanupToken(item: WorktreeStorageItem, runs: readonly LocalAgentRunSnapshot[], digest: string, location = item.path) {
  if (!currentStorageOwner(item, runs) || item.detail === 'unpublished_baseline') return;
  const stat = lstatSync(location, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.dev + '/' + stat.ino !== item.directoryIdentity || realpathSync(location) !== location) return;
  const run = item.runId ? runs.find(r => r.runId === item.runId) : undefined;
  return createHash('sha256').update(JSON.stringify([digest, item.id, item.path, item.directoryIdentity, String(stat.birthtimeNs),
    item.repoRoot, item.branch, item.targetOid, item.runId, item.sessionId, item.runTurn, item.runPhase, item.worktreeStatus,
    item.classification, item.safeToAutoClean, item.hasChanges, item.changedFilesCount, run?.worktree?.baseCommit,
    run?.worktree?.baselineCommit, run?.deliveryGroup, run?.returnedFromRunId, run?.worktree?.agentMerge?.batchId, run?.worktree?.mergeCommit])).digest('hex');
}

// A direct discard must cover the same bytes as a storage cleanup, including
// ignored files. A review diff alone cannot authorize destructive removal.
export async function discardSelection(run: LocalAgentRunSnapshot, baseDir: string, readRuns: () => readonly LocalAgentRunSnapshot[],
    expected?: string, check: () => void = () => {}, reservation?: DiscardReservation) {
  const w = run.worktree;
  if (!w?.directoryIdentity || w.status !== 'active' || !run.turns ||
      !isStrictPhysicalChild(baseDir, w.path) || w.branch !== WORKTREE_BRANCH_PREFIX + basename(w.path))
    throw new Error('selection_stale');
  const id = basename(w.path);
  const item: WorktreeStorageItem = {
    id, dirName: id, path: w.path, branch: w.branch, repoRoot: w.repoRoot, directoryIdentity: w.directoryIdentity,
    runId: run.runId, runPhase: run.phase, runTurn: run.turns, worktreeStatus: w.status,
    ...(run.sessionId && { sessionId: run.sessionId }), classification: 'pending_changes',
    hasChanges: true, safeToAutoClean: false, sizeBytes: 0, updatedAt: run.updatedAt,
  };
  check();
  if (!currentStorageOwner(item, readRuns())) throw new Error('run_busy');
  await verifyManagedWorktree(w);
  assertCleanupAllowed(baseDir, w.path);
  if (expected !== undefined) {
    item.cleanupToken = expected;
    // Git may rewrite .git in place on move. Normalize only that transition,
    // keeping both scans at the moved path pinned to the first observed times.
    let before: BigIntStats | undefined, after: BigIntStats | undefined;
    const recheck = async (location = w.path, observe?: ObserveDirectory) => {
      const moved = location !== w.path;
      if (moved && !before) throw new Error('selection_stale');
      const pointer = await recheckStorageSelection(item, readRuns, location, observe, moved ? before : undefined);
      if (!pointer || (after && !samePointer(after, pointer))) throw new Error('selection_stale');
      if (moved) after = pointer;
      else before = pointer;
      check();
    };
    if (reservation) {
      await removeSessionWorktree(w, baseDir, reservation, recheck);
    } else {
      await cleanupWorktreeEntry({ path: w.path, repoRoot: w.repoRoot, branch: w.branch }, baseDir, recheck);
    }
    return expected;
  }
  const { digest } = await storageInventory(w.path, await storageIndex(item));
  check();
  const token = digest && cleanupToken(item, readRuns(), digest);
  if (!token) throw new Error('selection_stale');
  return token;
}

async function recheckStorageSelection(item: WorktreeStorageItem, readRuns: () => readonly LocalAgentRunSnapshot[],
  location = item.path, observe?: ObserveDirectory, originalPointer?: BigIntStats) {
  if (!item.cleanupToken || !currentStorageOwner(item, readRuns())) throw new Error('selection_stale');
  // Git moves the same directory. Compare bytes at its physical location
  // while keeping the original path and owner in the signed selection.
  const index = await storageIndex({ ...item, path: location });
  const { digest } = await storageInventory(location, index, observe, originalPointer);
  if (!digest || cleanupToken(item, readRuns(), digest, location) !== item.cleanupToken) throw new Error('selection_stale');
  return index.pointer;
}

// A missing task or merge timestamp cannot be replaced by directory mtime.
export function retentionStart(run: LocalAgentRunSnapshot): number | undefined {
  const tree = run.worktree;
  if (!tree || run.sessionArchived || !['completed', 'failed', 'killed'].includes(run.phase) || run.queuedPrompts?.length ||
      tree.directoryRemovedAt || tree.handedOffToRunId || tree.acknowledgedWithoutProof ||
      pendingPublication(tree) || hasCheckoutBackups(tree) || tree.agentMerge?.recoveryError) return;
  const at = tree.status === 'merged' ? tree.mergedAt :
    tree.status === 'active' && !tree.agentMerge && !tree.mergedAt && !tree.mergedSourceCommit ? run.finishedAt : undefined;
  return at && Number.isSafeInteger(at) && at > 0 ? at : undefined;
}

export async function scanWorktreeStorage(options: WorktreeStorageScanOptions): Promise<WorktreeStorageSnapshot> {
  const baseDir = options.baseDir ? resolve(options.baseDir) : '';
  const scannedAt = Date.now();
  const byPath = new Map<string, LocalAgentRunSnapshot>();
  for (const run of options.runs) {
    if (!run.worktree?.path) continue;
    const resolvedPath = resolve(run.worktree.path);
    byPath.set(resolvedPath, preferRun(byPath.get(resolvedPath), run));
  }

  const items: WorktreeStorageItem[] = [];
  const unverified = new Set<string>();
  async function inspect(run: LocalAgentRunSnapshot, info: LocalAgentWorktreeInfo): Promise<WorktreeReconcileOutcome> {
    try {
      return await options.inspectRun?.(run) ?? await reconcileLocalAgentWorktree(info);
    } catch (error) {
      // A quarantine can leave either the original path or only its journal.
      // Keep the row visible, without granting cleanup on a failed inspection.
      unverified.add(run.runId);
      return { state: 'pending_changes', hasChanges: true,
        detail: error instanceof Error ? error.message : 'worktree_inspection_failed' };
    }
  }
  const seenPaths = new Set<string>();
  const usedIds = new Set<string>();

  if (baseDir && existsSync(baseDir)) {
    let entries: import('node:fs').Dirent<string>[] = [];
    try {
      entries = await readdir(baseDir, { withFileTypes: true, encoding: 'utf8' });
    } catch { /* unreadable baseDir */ }
    const repos: OrphanRepositories = new Map();
    const dirs = entries.filter(entry => !entry.isSymbolicLink() && entry.isDirectory() &&
      !entry.name.startsWith('.manual-cleanup-') && !entry.name.startsWith('.opencode-publish-'));
    const rows = await mapStorage(dirs, async (entry): Promise<WorktreeStorageItem | undefined> => {
      const dirName = entry.name;
      const dirPath = join(baseDir, dirName);
      const resolvedPath = resolve(dirPath);
      seenPaths.add(resolvedPath);
      usedIds.add(dirName);

      const sizeBytes = 0; // Filled by the combined size and cleanup inspection below.
      const dirStat = await lstat(dirPath).catch(() => undefined);
      const dirMtime = dirStat ? Math.round(dirStat.mtimeMs) : scannedAt;

      const run = byPath.get(resolvedPath);
      const cutoff = options.cleanupCutoff;
      if (cutoff !== undefined) {
        if (options.incomplete || options.retained?.has(dirPath) || !dirStat?.isDirectory()) return;
        if (!run) {
          if (dirName.startsWith('.') || dirStat.mtimeMs > cutoff) return;
        } else {
          const start = retentionStart(run);
          if (!start || run.verification) return;
          if (start > cutoff) {
            // A fresh active task may have been merged outside the host.
            if (run.worktree?.status === 'active' && !options.cold?.has(run.runId)) await inspect(run, run.worktree);
            return;
          }
        }
      }
      if (run?.worktree) {
        const wt = run.worktree;
        const baseItem = {
          id: dirName,
          dirName,
          path: dirPath,
          ...(wt.branch ? { branch: wt.branch } : {}),
          ...(wt.baseBranch ? { baseBranch: wt.baseBranch } : {}),
          ...(wt.repoRoot ? { repoRoot: wt.repoRoot, repoName: basename(wt.repoRoot) } : {}),
          runId: run.runId,
          runDescription: run.description,
          runPhase: run.phase,
          ...(run.turns && { runTurn: run.turns }),
          ...(wt.directoryIdentity && { directoryIdentity: wt.directoryIdentity }),
          ...(run.sessionId ? { sessionId: run.sessionId } : {}),
          worktreeStatus: wt.status,
          sizeBytes,
          updatedAt: run.finishedAt ?? run.updatedAt ?? dirMtime,
        };
        if (isLocalAgentRunLive(run.phase)) {
          return { ...baseItem, classification: 'live', safeToAutoClean: false, hasChanges: false };
        } else if (wt.status === 'merged' || wt.status === 'discarded') {
          return {
            ...baseItem,
            classification: 'empty',
            safeToAutoClean: true,
            hasChanges: false,
            detail: `Lingering directory for ${wt.status} worktree`,
          };
        } else {
          const rec = await inspect(run, { ...wt, path: dirPath });
          // First detection of external integration starts a new retention period.
          if (cutoff !== undefined && rec.state !== 'empty') return;
          const safeToAutoClean = rec.state === 'empty'
            || rec.state === 'merged_external'
            || (rec.state === 'missing' && (rec.branchMerged === true || rec.branchExists !== true || rec.hasUnmergedCommits !== true));
          return {
            ...baseItem,
            classification: rec.state,
            safeToAutoClean,
            hasChanges: rec.hasChanges,
            ...(rec.changedFilesCount !== undefined ? { changedFilesCount: rec.changedFilesCount } : {}),
            ...(rec.additions !== undefined ? { additions: rec.additions } : {}),
            ...(rec.deletions !== undefined ? { deletions: rec.deletions } : {}),
            ...(rec.detail ? { detail: rec.detail } : {}),
          };
        }
      } else {
        const orphan = await inspectOrphanWorktree(dirPath, repos);
        return {
          id: dirName,
          dirName,
          path: dirPath,
          directoryIdentity: directoryIdentity(dirPath),
          ...(orphan.branch ? { branch: orphan.branch } : {}),
          ...(orphan.baseBranch ? { baseBranch: orphan.baseBranch } : {}),
          ...(orphan.repoRoot ? { repoRoot: orphan.repoRoot, repoName: basename(orphan.repoRoot) } : {}),
          classification: orphan.classification,
          safeToAutoClean: orphan.classification === 'orphan_clean',
          hasChanges: orphan.hasChanges,
          ...(orphan.changedFilesCount !== undefined ? { changedFilesCount: orphan.changedFilesCount } : {}),
          ...(orphan.additions !== undefined ? { additions: orphan.additions } : {}),
          ...(orphan.deletions !== undefined ? { deletions: orphan.deletions } : {}),
          sizeBytes,
          updatedAt: dirMtime,
          ...(orphan.detail ? { detail: orphan.detail } : {}),
        };
      }
    });
    items.push(...rows.filter(row => row !== undefined));
  }

  // Surface settled active runs whose directory is already missing from disk so callers can reconcile/clean them.
  for (const run of options.runs) {
    if (options.cleanupCutoff !== undefined && options.cold?.has(run.runId)) continue;
    const wt = run.worktree;
    if (!wt || wt.status !== 'active' || isLocalAgentRunLive(run.phase)) continue;
    const resolvedPath = resolve(wt.path);
    if (seenPaths.has(resolvedPath) || existsSync(resolvedPath)) continue;
    seenPaths.add(resolvedPath);
    const rec = await inspect(run, wt);
    if (options.cleanupCutoff !== undefined) continue;
    const dirName = basename(resolvedPath) || sanitizeWorktreeId(run.runId);
    const id = usedIds.has(dirName) ? run.runId : dirName;
    usedIds.add(id);
    items.push({
      id,
      dirName,
      path: wt.path,
      ...(wt.branch ? { branch: wt.branch } : {}),
      ...(wt.baseBranch ? { baseBranch: wt.baseBranch } : {}),
      ...(wt.repoRoot ? { repoRoot: wt.repoRoot, repoName: basename(wt.repoRoot) } : {}),
      runId: run.runId,
      runDescription: run.description,
      runPhase: run.phase,
      ...(run.sessionId ? { sessionId: run.sessionId } : {}),
      worktreeStatus: wt.status,
      classification: 'missing',
      safeToAutoClean: false,
      hasChanges: rec.hasChanges,
      sizeBytes: 0,
      updatedAt: run.finishedAt ?? run.updatedAt,
      ...(rec.detail ? { detail: rec.detail } : {}),
    });
  }

  // The storage preview and the mutation use identical safety criteria. Repeat
  // the inspection at removal because the filesystem can change after a scan.
  for (const item of items) {
    if (item.runId && options.cold?.has(item.runId)) item.cold = true;
    if (options.incomplete) item.protectedReason = 'history_unavailable';
    else if (!item.runId && options.retained?.has(item.path)) item.protectedReason = 'retained_by_user';
    if (item.protectedReason || options.summaryOnly) item.safeToAutoClean = false;
  }
  await mapStorage(items.filter(item => item.safeToAutoClean), async item => {
    try {
      const info = storageCleanupWorktree(item, byPath.get(resolve(item.path)));
      assertCleanupAllowed(baseDir, item.path, !!info?.agentMerge?.manual);
      if (info?.agentMerge?.manual) {
        const r = info.agentMerge;
        if ((options.cleanupCutoff !== undefined && r.cleanup !== 'retained') || !r.verified || !r.checkoutSync || !r.commit || r.commit !== info.mergeCommit ||
            r.revertedBy || r.revertSync || r.plannedRevert || r.stage !== 'complete') throw new Error('invalid_receipt');
        const tip = await verifyPublishedPlan(info.repoRoot, r.checkoutSync, false, true);
        await checkManualSource(info, info.agentMerge.manual, r.commit, true, true, tip);
        item.targetOid = tip;
      } else if (info) {
        const { head, main, targetRef } = await inspectIntegratedWorktree(info, baseDir);
        if (options.cleanupCutoff !== undefined) {
          if (!targetRef.startsWith('refs/heads/') || targetRef === 'refs/heads/' + info.branch)
            throw new Error('invalid_target');
          if (info.status === 'active' && item.runId && head !== (info.baselineCommit ?? info.baseCommit))
            throw new Error('source_changed');
          if (info.status === 'merged') {
            // A historical label (including legacy AI acknowledgement) is not proof.
            if (!isMergeOid(info.mergeCommit) || info.mergedSourceCommit !== head) throw new Error('invalid_receipt');
            if (info.mergedVia === 'agent') {
              const r = info.agentMerge;
              if (!r?.verified || r.stage !== 'complete' || r.turn !== item.runTurn || r.outcome !== 'newly_merged' ||
                  r.commit !== info.mergeCommit || r.plannedCommit !== r.commit || r.checkoutSync?.commit !== r.commit ||
                  r.cleanup !== 'retained' || r.backupsRestored) throw new Error('invalid_receipt');
              await verifyPublishedPlan(info.repoRoot, r.checkoutSync, true, true);
            } else if (info.mergedVia !== 'external' || info.agentMerge) throw new Error('invalid_receipt');
            const fresh = await reconcileLocalAgentWorktree({ ...info, status: 'active' });
            if (fresh.state !== 'merged_external' || fresh.sourceCommit !== head || fresh.targetCommit !== main)
              throw new Error('external_merge_unverified');
          }
        }
        item.targetOid = main;
      }
    } catch (error) {
      item.safeToAutoClean = false;
      item.detail = error instanceof Error ? error.message : 'unverified_directory';
      if (item.classification === 'empty' || item.classification === 'orphan_clean') {
        item.classification = item.runId ? 'pending_changes' : 'orphan_dirty';
        item.hasChanges = true;
      }
    }
  });
  await mapStorage(items, async item => {
    if (item.classification === 'missing') return;
    if (options.cleanupCutoff !== undefined && !item.safeToAutoClean) return;
    const eligible = !options.summaryOnly && !item.protectedReason && (!item.runId || !unverified.has(item.runId)) && currentStorageOwner(item, options.runs);
    const index = eligible ? await storageIndex(item).catch(() => undefined) : undefined;
    const { sizeBytes, digest } = await storageInventory(item.path, index);
    item.sizeBytes = sizeBytes;
    try {
      const token = eligible && digest && cleanupToken(item, options.runs, digest);
      if (token) {
        item.cleanupToken = token;
        if (item.safeToAutoClean) item.releaseToken = createHash('sha256').update('release:' + token).digest('hex');
        return;
      }
    } catch { /* Filesystem identity is no longer known. */ }
    item.safeToAutoClean = false;
    if (eligible && !digest) item.detail ??= 'cleanup_snapshot_unavailable';
  });
  items.sort((a, b) => {
    const orderDiff = CLASSIFICATION_ORDER[a.classification] - CLASSIFICATION_ORDER[b.classification];
    if (orderDiff !== 0) return orderDiff;
    return b.updatedAt - a.updatedAt;
  });

  let totalBytes = 0;
  let safeCleanCount = 0;
  let safeCleanBytes = 0;
  let pendingCount = 0;
  let orphanCount = 0;
  let liveCount = 0;
  for (const item of items) {
    totalBytes += item.sizeBytes;
    if (item.safeToAutoClean) {
      safeCleanCount++;
      safeCleanBytes += item.sizeBytes;
    }
    if (item.classification === 'pending_changes' || item.classification === 'diverged') {
      pendingCount++;
    } else if (item.classification === 'orphan_clean' || item.classification === 'orphan_dirty') {
      orphanCount++;
    } else if (item.classification === 'live') {
      liveCount++;
    }
  }

  return {
    baseDir,
    ...(options.incomplete && { incomplete: true }),
    totalCount: items.length,
    totalBytes,
    safeCleanCount,
    safeCleanBytes,
    pendingCount,
    orphanCount,
    liveCount,
    autoCleanDays: options.autoCleanDays,
    items,
    scannedAt,
  };
}


function storageCleanupWorktree(item: WorktreeStorageItem, run?: LocalAgentRunSnapshot): LocalAgentWorktreeInfo | undefined {
  if (run?.worktree) {
    if (item.path !== run.worktree.path || isLocalAgentRunLive(run.phase) || run.worktree.acknowledgedWithoutProof ||
        run.worktree.agentMerge?.outcome === 'ai_covered' || hasCheckoutBackups(run.worktree) ||
        (run.worktree.agentMerge && run.worktree.agentMerge.status !== 'merged'))
      throw new Error('run_changed');
    return run.worktree;
  }
  if (!item.repoRoot && item.classification === 'orphan_clean') return undefined;
  if (!item.repoRoot || !item.branch || !item.baseBranch || !item.directoryIdentity || item.classification !== 'orphan_clean')
    throw new Error('unverified_orphan');
  return { repoRoot: item.repoRoot, branch: item.branch, baseBranch: item.baseBranch, baseCommit: '',
    status: 'active', path: item.path, directoryIdentity: item.directoryIdentity };
}

export async function removeSafeStorageItem(item: WorktreeStorageItem, baseDir: string, run?: LocalAgentRunSnapshot,
  checkExpiry?: () => void, readRuns: () => readonly LocalAgentRunSnapshot[] = () => run ? [run] : [], keepBranch = false, guard = () => {}) {
  assertCleanupAllowed(baseDir, item.path);
  if (run?.worktree && pendingPublication(run.worktree)) throw new Error('publication_pending');
  const info = storageCleanupWorktree(item, run);
  if (info) {
    if (checkExpiry && !run) {
      // A merged checkout can outlive its run record. The independent age
      // policy may reclaim an unused orphan, never backfill a merge cleanup.
      const ref = 'refs/heads/' + info.branch;
      const log = await runGit(info.repoRoot, ['reflog', 'show', '-2', '--format=%H%x00%gs', ref]);
      const [head, creation] = log.stdout.trimEnd().split('\0');
      if (!head || creation !== 'branch: Created from ' + head) throw new Error('orphan_has_branch_history');
      info.mergedSourceCommit = head;
    }
    return removeIntegratedWorktree(info, baseDir, async () => {
      await recheckStorageSelection(item, readRuns);
      checkExpiry?.();
      guard();
    }, keepBranch, item.targetOid);
  }
  await recheckStorageSelection(item, readRuns);
  checkExpiry?.();
  guard();
  if (!isStrictPhysicalChild(baseDir, item.path) || directoryIdentity(item.path) !== item.directoryIdentity)
    throw new Error('unverified_directory');
  rmdirSync(item.path); // Atomic empty-directory removal.
}

export async function cleanupWorktreeEntry(entry: WorktreeCleanupEntryInput, baseDir: string, check: CleanupCheck = () => {}): Promise<void> {
  return withWorktreePathLock(entry.path, async () => {
    const resolvedTarget = resolve(entry.path);
    const insideBase = isStrictPhysicalChild(baseDir, resolvedTarget);
    if (!insideBase) throw new Error('Refusing cleanup outside managed storage');
    const repoExists = Boolean(entry.repoRoot && existsSync(entry.repoRoot));
    if (repoExists && entry.repoRoot) {
      const branch = entry.branch;
      if (!branch || branch !== WORKTREE_BRANCH_PREFIX + basename(resolvedTarget)) throw new Error('unverified_branch');
      const head = (await runNativeGit(resolvedTarget, ['rev-parse', '--verify', 'HEAD'])).stdout.trim();
      const ref = (await runNativeGit(resolvedTarget, ['symbolic-ref', '--quiet', 'HEAD'])).stdout.trim();
      if (!isMergeOid(head) || ref !== 'refs/heads/' + branch) throw new Error('checkout_changed');
      await assertSoleBranchCheckout(entry.repoRoot, branch, resolvedTarget);
      await check();
      assertCleanupAllowed(baseDir, resolvedTarget);
      await runNativeGit(entry.repoRoot, ['worktree', 'remove', '--force', resolvedTarget]);
      try { await deleteBranchAt(entry.repoRoot, branch, head); }
      catch { throw new Error('cleanup_branch_pending'); }
    } else {
      if (entry.repoRoot || entry.branch) throw new Error('repository_unavailable');
      await check();
      assertCleanupAllowed(baseDir, resolvedTarget);
      rmdirSync(resolvedTarget);
    }

    if (existsSync(resolvedTarget)) {
      throw new Error(`Could not remove worktree directory: ${entry.path}`);
    }
  });
}

export async function cleanupWorktrees(options: WorktreeCleanupOptions): Promise<WorktreeCleanupResult> {
  const readRuns = () => (typeof options.runs === 'function' ? options.runs() : options.runs);
  const initialRuns = readRuns();
  const initial = await scanWorktreeStorage({
    ...options, runs: initialRuns,
  });

  const cleaned: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  let freedBytes = 0;

  if (options.mode === 'safe') {
    for (const item of initial.items) {
      if (!item.safeToAutoClean) {
        skipped.push({
          id: item.id,
          reason: item.classification === 'live'
            ? 'Worktree belongs to a live run'
            : `Skipped ${item.classification} worktree with unverified or unmerged changes`,
        });
        continue;
      }
      try {
        if (!item.cleanupToken || !currentStorageOwner(item, readRuns())) throw new Error('selection_stale');
        const run = readRuns().find(run => run.runId === item.runId);
        const guard = run && await options.authorize?.(run);
        guard?.();
        if (run?.worktree?.agentMerge?.manual) {
          if (!options.cleanManual) throw new Error('manual_receipt_required');
          await options.cleanManual(run);
        } else await removeSafeStorageItem(item, options.baseDir, run, undefined, readRuns, false, guard);
        cleaned.push(item.id);
        freedBytes += item.sizeBytes;
        options.onItemCleaned?.(item);
      } catch (err) {
        skipped.push({ id: item.id, reason: err instanceof Error ? err.message : String(err) });
      }
    }
  } else {
    const byId = new Map(initial.items.map(item => [item.id, item]));
    const seenIds = new Set<string>();
    for (const { id: rawId, token } of options.selections ?? []) {
      if (seenIds.has(rawId)) continue;
      seenIds.add(rawId);
      const item = byId.get(rawId);
      if (!item) {
        skipped.push({ id: rawId, reason: 'not_found' });
        continue;
      }
      if (item.classification === 'live') {
        skipped.push({ id: rawId, reason: 'Worktree belongs to a live run' });
        continue;
      }
      const checkOwner = () => {
        if (!token || (options.mode === 'release' ? item.releaseToken : item.cleanupToken) !== token || !currentStorageOwner(item, readRuns())) throw new Error('selection_stale');
      };
      try {
        checkOwner();
        const owner = readRuns().find(run => run.runId === item.runId);
        if (!owner && item.repoRoot && options.authorize) throw new Error('target_write_denied');
        const guard = owner && await options.authorize?.(owner);
        guard?.();
        if (options.mode === 'release' && !owner?.worktree?.agentMerge?.manual) {
          if (!item.safeToAutoClean) throw new Error('selection_stale');
          await removeSafeStorageItem(item, options.baseDir, owner, undefined, readRuns, true, guard);
          cleaned.push(item.id);
          freedBytes += item.sizeBytes;
          options.onItemCleaned?.(item);
          continue;
        }
        if (item.runId) {
          const run = owner;
          if (!run?.worktree || pendingPublication(run.worktree) || hasCheckoutBackups(run.worktree) || isLocalAgentRunLive(run.phase) || run.worktree.path !== item.path) throw new Error('run_changed');
          const info = run.worktree;
          if (info.agentMerge?.revertedBy) throw new Error('reverted_by_user');
          if (info.acknowledgedWithoutProof || info.agentMerge?.outcome === 'ai_covered') throw new Error('ai_covered_retained');
          if (info.agentMerge?.manual) {
            if (!options.cleanManual) throw new Error('manual_receipt_required');
            await options.cleanManual(run);
            cleaned.push(item.id);
            freedBytes += item.sizeBytes;
            continue;
          }
          if (existsSync(item.path) && existsSync(run.worktree.repoRoot)) await verifyManagedWorktree({ ...run.worktree, status: 'active' });
        }
        checkOwner();
        assertCleanupAllowed(options.baseDir, item.path);
        await cleanupWorktreeEntry(
          {
            path: item.path,
            branch: item.branch,
            repoRoot: item.repoRoot,
          },
          options.baseDir, async () => {
            await recheckStorageSelection(item, readRuns);
            guard?.();
          },
        );
        cleaned.push(item.id);
        freedBytes += item.sizeBytes;
        options.onItemCleaned?.(item);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (reason === 'cleanup_branch_pending') {
          // The directory was removed before Git refused the branch operation.
          // A subsequent retry must concern only the surviving branch.
          cleaned.push(item.id);
          freedBytes += item.sizeBytes;
          if (item.runId) {
            try { options.onItemCleaned?.(item); }
            catch { skipped.push({ id: rawId, reason: 'cleanup_receipt_pending' }); continue; }
          }
        }
        skipped.push({ id: rawId, reason });
      }
    }
  }

  const snapshot = await scanWorktreeStorage({
    ...options, runs: readRuns(),
  });

  return {
    ok: true,
    cleaned,
    skipped,
    freedBytes,
    snapshot,
  };
}

const ORPHAN_ARTIFACT_GRACE_MS = 60 * 60_000;
const MARKER_HASH_RE = /^[a-f0-9]{64}$/;
const OPENCODE_SEAL_RE = /^\.opencode-owned-([a-zA-Z0-9._-]+)$/;

/**
 * Reclaims provably orphaned worktree retention marker directories (`ai-covered-worktrees/`,
 * `manual-merge-retained/`) and legacy `.opencode-owned-*` seals whose backing worktrees no
 * longer exist on disk or in tracked runs, after a grace window.
 * Uses strict physical checks (`realpathSync.native` + `lstatSync`) and atomic `rmdirSync`
 * for marker directories so symlinks or unexpected non-empty directories are never touched.
 */
export function reclaimOrphanWorktreeArtifacts(
  baseDir: string,
  runs: readonly LocalAgentRunSnapshot[],
  now = Date.now(),
  graceMs = ORPHAN_ARTIFACT_GRACE_MS,
): { markersRemoved: number; sealsRemoved: number } {
  const result = { markersRemoved: 0, sealsRemoved: 0 };
  if (!baseDir || !Number.isFinite(now) || !Number.isFinite(graceMs) || graceMs < 0) return result;
  const resolvedBase = resolve(baseDir);
  const stateDir = dirname(resolvedBase);
  const activeMarkerKeys = new Set<string>();
  const activeWorktreeIds = new Set<string>();
  function protect(path: string, identity: string) {
    activeMarkerKeys.add(basename(coverageRetentionPath(resolvedBase, path, identity)));
  }

  for (const { worktree } of runs) {
    if (!worktree) continue;
    activeWorktreeIds.add(basename(worktree.path));
    if (worktree.directoryIdentity) protect(worktree.path, worktree.directoryIdentity);
  }

  let baseEntries: import('node:fs').Dirent<string>[];
  try {
    if (!lstatSync(resolvedBase).isDirectory() || realpathSync.native(resolvedBase) !== resolvedBase) return result;
    baseEntries = readdirSync(resolvedBase, { withFileTypes: true });
    for (const entry of baseEntries) {
      activeWorktreeIds.add(entry.name);
      if (!entry.isDirectory()) continue;
      const full = join(resolvedBase, entry.name);
      protect(full, directoryIdentity(full));
      if (!entry.name.startsWith('.manual-cleanup-') && !entry.name.startsWith('.opencode-publish-')) continue;
      for (const inner of readdirSync(full, { withFileTypes: true })) {
        if (!inner.isDirectory()) continue;
        activeWorktreeIds.add(inner.name);
        const moved = join(full, inner.name);
        const identity = directoryIdentity(moved);
        protect(join(resolvedBase, inner.name), identity);
        protect(moved, identity);
      }
    }
  } catch {
    // An incomplete inventory cannot establish that a retention marker is orphaned.
    return result;
  }

  const cutoff = now - graceMs;
  for (const markerRootName of ['ai-covered-worktrees', 'manual-merge-retained'] as const) {
    const markerRoot = join(stateDir, markerRootName);
    try {
      if (!lstatSync(markerRoot).isDirectory() || realpathSync.native(markerRoot) !== markerRoot) continue;
      for (const entry of readdirSync(markerRoot, { withFileTypes: true, encoding: 'utf8' })) {
        if (!MARKER_HASH_RE.test(entry.name) || activeMarkerKeys.has(entry.name)) continue;
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        const full = join(markerRoot, entry.name);
        try {
          const st = lstatSync(full);
          if (st.isSymbolicLink() || !st.isDirectory() || st.mtimeMs >= cutoff) continue;
          if (realpathSync.native(full) !== full) continue;
          rmdirSync(full);
          result.markersRemoved++;
        } catch { /* non-empty or concurrent mutation: leave intact */ }
      }
    } catch { /* ignore unreadable marker root */ }
  }

  for (const entry of baseEntries) {
    const match = OPENCODE_SEAL_RE.exec(entry.name);
    if (!match?.[1] || activeWorktreeIds.has(match[1])) continue;
    if (entry.isSymbolicLink() || !entry.isFile()) continue;
    const full = join(resolvedBase, entry.name);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink() || !st.isFile() || st.mtimeMs >= cutoff) continue;
      if (realpathSync.native(full) !== full || lstatSync(join(resolvedBase, match[1]), { throwIfNoEntry: false })) continue;
      unlinkSync(full);
      result.sealsRemoved++;
    } catch { /* ignore concurrent removal */ }
  }

  return result;
}
