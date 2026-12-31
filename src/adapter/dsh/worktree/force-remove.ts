import { lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { LocalAgentRunSnapshot, LocalAgentWorktreeInfo } from '../../../core/local-agent-runs.ts';
import { checkoutBackup } from '../checkout-sync.ts';
import type { LocalAgentRunTracker } from '../local-agent-tracker.ts';
import { directoryIdentity, isWithinRoot, nativeGitFlags, runGit, WORKTREE_BRANCH_PREFIX } from './git-primitives.ts';
import { deleteBranchAt, assertSoleBranchCheckout, coverageRetentionPath, retentionPath, withWorktreePathLock } from './manual-ops.ts';

type Storage = {
  stateDir: string | undefined;
  worktreeBaseDir: string | undefined;
  tracker: LocalAgentRunTracker;
};

function stat(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

// Check every existing ancestor, even when the final component is missing.
// A symlink in place of worktrees/ or a marker directory must never redirect rm.
function physical(path: string) {
  const info = stat(path);
  if (info && (info.isSymbolicLink() || realpathSync.native(path) !== path)) throw new Error('unsafe_storage');
  return info;
}

function remove(path: string) {
  if (!physical(dirname(path)) || !physical(path)) return false;
  rmSync(path, { recursive: true, force: true });
  return true;
}

function quarantineNames(base: string) {
  return readdirSync(base, { withFileTypes: true })
    .filter(entry => entry.isDirectory() &&
      (entry.name.startsWith('.manual-cleanup-') || entry.name.startsWith('.opencode-publish-')))
    .map(entry => entry.name);
}

// Cache only candidate names for this managed root. A new quarantine
// changes the parent directory. Always check the actual receipt/identity:
// files inside a quarantine can change without touching its parent.
export function checkoutRecoveryCheck(base?: string) {
  let generation: string | undefined;
  let names: string[] = [];
  return (tree: RecoveryIdentity) => {
    if (!base || dirname(tree.path) !== base) return false;
    try {
      const root = lstatSync(base, { bigint: true, throwIfNoEntry: false });
      if (!root) { generation = undefined; return false; }
      if (!root.isDirectory() || realpathSync.native(base) !== base) return true;
      const current = [root.dev, root.ino, root.ctimeNs, root.mtimeNs, root.nlink].join('/');
      if (generation !== current) {
        names = quarantineNames(base);
        generation = current;
      }
      return checkoutQuarantines(base, tree, names).length > 0;
    } catch { return true; }
  };
}

type RecoveryIdentity = { path: string; branch?: string; directoryIdentity?: string | undefined };

function checkoutQuarantines(base: string, tree: RecoveryIdentity, candidates?: string[]) {
  const dirs: string[] = [];
  if (!physical(base)) return dirs;
  for (const name of candidates ?? quarantineNames(base)) {
    if (name.startsWith('.opencode-publish-') && name !== '.opencode-publish-' + basename(tree.path)) continue;
    const dir = join(base, name);
    if (!physical(dir)?.isDirectory()) continue;
    const log = join(dir, 'cleanup.json');
    const info = stat(log);
    // The journal may have been lost after the move. Only the original
    // directory identity proves ownership in that case.
    const moved = join(dir, basename(tree.path));
    if (tree.directoryIdentity && stat(moved)?.isDirectory() && directoryIdentity(moved) === tree.directoryIdentity) {
      dirs.push(dir);
      continue;
    }
    if (!info?.isFile() || info.size > 65536) continue;
    let receipt;
    const raw = readFileSync(log, 'utf8');
    try { receipt = JSON.parse(raw); }
    catch { continue; }
    if (receipt?.original !== tree.path) continue;
    if (receipt.branch !== tree.branch || receipt.identity !== tree.directoryIdentity ||
        receipt.quarantined !== moved) throw new Error('checkout_changed');
    dirs.push(dir);
  }
  return dirs;
}

function backupRefs(tree: LocalAgentWorktreeInfo) {
  const refs = new Map<string, string>();
  for (const plan of [tree.agentMerge?.checkoutSync, tree.agentMerge?.revertSync]) {
    if (!plan?.files?.some(file => file.result === 'merged')) continue;
    const backup = checkoutBackup(plan);
    if (backup) refs.set(backup.ref, backup.tree);
  }
  return refs;
}

async function removeCheckout(tree: LocalAgentWorktreeInfo, base: string, backups: Map<string, string>) {
  const { repoRoot, branch, path } = tree;
  const id = basename(path);
  if (path !== join(base, id) || !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(id) ||
      branch !== WORKTREE_BRANCH_PREFIX + id || isWithinRoot(base, repoRoot)) throw new Error('unsafe_checkout');
  const dirs = checkoutQuarantines(base, tree);
  const paths = [path, ...dirs.map(dir => join(dir, id))];
  const existing = paths.filter(candidate => {
    if (!physical(dirname(candidate)) || !physical(candidate)) return false;
    if (!stat(candidate)?.isDirectory() || stat(join(candidate, '.git'))?.isDirectory())
      throw new Error('checkout_changed');
    return true;
  });
  const identity = existing[0] && directoryIdentity(existing[0]);
  if (identity && tree.directoryIdentity && identity !== tree.directoryIdentity) throw new Error('checkout_changed');
  const markerIdentity = tree.directoryIdentity ?? identity;
  const artifacts = [...dirs];
  if ('openCodeNative' in tree && tree.openCodeNative === true) {
    artifacts.push(join(base, '.opencode-owned-' + id));
  }
  if (markerIdentity) {
    artifacts.push(retentionPath(base, path, markerIdentity), coverageRetentionPath(base, path, markerIdentity));
  }
  // Refuse redirected artifacts before destroying any part of the checkout.
  for (const artifact of artifacts) {
    physical(dirname(artifact));
    physical(artifact);
  }
  function recheck(candidate: string) {
    physical(dirname(candidate));
    if (physical(candidate) && (directoryIdentity(candidate) !== identity || stat(join(candidate, '.git'))?.isDirectory()))
      throw new Error('checkout_changed');
  }
  if (existing.length > 1) throw new Error('ambiguous_checkout');
  let removed = false;
  if (physical(repoRoot)) {
    const git = async (...args: string[]) => (await runGit(repoRoot, [...nativeGitFlags, ...args])).stdout;
    if ((await git('rev-parse', '--show-toplevel')).trimEnd() !== repoRoot) throw new Error('repository_changed');
    const listing = async () => (await git('worktree', 'list', '--porcelain', '-z'))
      .split('\0\0').filter(Boolean).map(row => row.split('\0'));
    const rows = await listing();
    const registrations = rows.filter(row => paths.includes(row[0]!.slice('worktree '.length)));
    const registered = registrations[0];
    const target = registered?.[0]!.slice('worktree '.length) ?? existing[0];
    if (registrations.length > 1 || (registered && registered === rows[0])) throw new Error('unsafe_checkout');
    if (registered?.some(field => field.startsWith('locked') ||
        field.startsWith('branch ') && field !== 'branch refs/heads/' + branch)) throw new Error('checkout_changed');
    if (existing.length && (existing[0] !== target || !registered && !tree.directoryIdentity))
      throw new Error('checkout_changed');
    await assertSoleBranchCheckout(repoRoot, branch, target ?? null);
    const branchRef = 'refs/heads/' + branch;
    const refs = (await git('for-each-ref', '--format=%(refname) %(objectname) %(symref)', branchRef, ...backups.keys()))
      .trimEnd().split('\n').map(row => row.split(' '));
    const head = refs.find(([ref]) => ref === branchRef);
    if (head?.[2]) throw new Error('symbolic_branch');
    if (head && head[1] !== (tree.mergedSourceCommit ?? tree.baselineCommit ?? tree.baseCommit))
      throw new Error('source_changed');
    for (const [ref, oid] of backups) {
      const saved = refs.find(row => row[0] === ref);
      if (saved && (saved[1] !== oid || saved[2])) throw new Error('backup_changed');
    }
    if (target) {
      recheck(target);
      if (registered) {
        await git('worktree', 'remove', '--force', target);
      } else {
        // Git has already pruned it. Only a matching recorded inode is eligible.
        remove(target);
      }
      if (stat(target) || (await listing()).some(row => row[0] === 'worktree ' + target))
        throw new Error('checkout_removal_failed');
      removed = !!existing.length;
    }
    if (head) {
      await deleteBranchAt(repoRoot, branch, head[1]!);
      removed = true;
    }
    for (const [ref, oid] of backups) {
      if (refs.some(row => row[0] === ref)) await git('update-ref', '--no-deref', '-d', ref, oid);
    }
  } else if (existing.length) {
    throw new Error('repository_missing');
  }

  for (const artifact of artifacts) remove(artifact);
  return removed;
}

// Called under the repository and session locks. Never follow a handoff into
// another run's checkout, or drop a content-addressed backup it still needs.
export async function forceRemoveRunWorktree(storage: Storage, run: LocalAgentRunSnapshot,
  forgotten: (id: string) => boolean): Promise<{ removed: boolean }> {
  const { stateDir, worktreeBaseDir, tracker } = storage;
  const { worktree: tree, runId } = run;
  if (tree && tracker.hasWorktreeReader(runId, tree.path)) throw new Error('run_busy');
  if (!stateDir) {
    if (tree) throw new Error('storage_unavailable');
    return { removed: false };
  }
  const state = resolve(stateDir);
  physical(state);
  if (!/^lar-[a-f0-9]{12}$/.test(runId)) throw new Error('invalid_run_id');
  // Only explicit force-forget can reclaim private checkouts from pre-ACP versions.
  // Never derive the deletion target from paths in the persisted record.
  const edit = join(state, 'opencode-edit-' + runId);
  if (tree && 'openCodeEdit' in tree) {
    const legacy = tree.openCodeEdit;
    if (run.agent !== 'opencode' || !legacy || typeof legacy !== 'object' ||
        !('project' in legacy) || typeof legacy.project !== 'string' ||
        tree.path !== join(edit, 'checkout') || tree.repoRoot !== join(edit, 'store.git') ||
        isWithinRoot(edit, legacy.project) || (physical(edit) && stat(join(edit, '.git')))) throw new Error('unsafe_edit');
    return { removed: remove(edit) };
  }
  let removed = false;
  if (tree) {
    if (!worktreeBaseDir || resolve(worktreeBaseDir) !== join(state, 'worktrees') ||
        [edit, join(state, 'ai-covered-worktrees'), join(state, 'manual-merge-retained')]
          .some(path => isWithinRoot(path, tree.repoRoot))) throw new Error('unsafe_storage');
    const backups = backupRefs(tree);
    for (const row of tracker.sessions()) {
      if (row.runId === runId || forgotten(row.runId) || !row.branch ||
          (row.branch !== tree.branch && (!backups.size || row.project !== tree.repoRoot))) continue;
      const other = tracker.sessionWorktree(row.runId);
      if (!other) continue;
      if (other.path === tree.path && other.status !== 'handed_off') {
        if (tree.status === 'handed_off') return { removed: false };
        throw new Error('shared_checkout');
      }
      if (backups.size && other.repoRoot === tree.repoRoot)
        for (const ref of backupRefs(other).keys()) backups.delete(ref);
    }
    await withWorktreePathLock(tree.path, async () => {
      removed = await removeCheckout(tree, resolve(worktreeBaseDir), backups);
    });
  }
  return { removed };
}
