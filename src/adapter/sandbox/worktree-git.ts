import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { isWithinDirectory } from './paths.ts';

const POINTER_BYTES = 8192;

export interface LinkedWorktreeGitLayout {
  /** Canonical path of `<worktree>/.git` pointer file. */
  readonly gitFile: string;
  /** Canonical path of `<common>/worktrees/<name>`. */
  readonly adminDir: string;
  /** Canonical path of `<main>/.git`. */
  readonly commonDir: string;
  /** Symbolic branch name if HEAD points to `refs/heads/<branch>`, else undefined (e.g. detached HEAD). */
  readonly branch?: string | undefined;
}

function readSmallFile(filePath: string): string | undefined {
  let entry;
  try {
    entry = lstatSync(filePath);
  } catch {
    return undefined;
  }
  if (!entry.isFile() || entry.size > POINTER_BYTES) return undefined;
  const fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > POINTER_BYTES) return undefined;
    const buffer = Buffer.alloc(POINTER_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const bytes = readSync(fd, buffer, size, buffer.length - size, null);
      if (!bytes) break;
      size += bytes;
    }
    return size <= POINTER_BYTES ? buffer.toString('utf8', 0, size).trim() || undefined : undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * Verifies and resolves a Git linked worktree's administrative and common directories.
 * Returns undefined for normal repositories (where `.git` is a directory) or invalid/forged layouts.
 */
export function resolveLinkedWorktreeGit(workspaceRoot: string): LinkedWorktreeGitLayout | undefined {
  try {
    const cwd = realpathSync.native(workspaceRoot);
    const gitFile = join(cwd, '.git');
    const pointer = /^gitdir:[ \t]*(.+?)[ \t\r]*$/m.exec(readSmallFile(gitFile) ?? '')?.[1];
    if (!pointer) return undefined;
    const adminDir = realpathSync.native(resolve(cwd, pointer));
    if (!statSync(adminDir).isDirectory() || basename(dirname(adminDir)) !== 'worktrees') return undefined;
    const commonDir = realpathSync.native(dirname(dirname(adminDir)));
    if (!statSync(commonDir).isDirectory() || isWithinDirectory(cwd, commonDir) || isWithinDirectory(commonDir, cwd)) {
      return undefined;
    }
    const commondir = readSmallFile(join(adminDir, 'commondir'));
    const gitdir = readSmallFile(join(adminDir, 'gitdir'));
    if (
      !commondir ||
      !gitdir ||
      realpathSync.native(resolve(adminDir, commondir)) !== commonDir ||
      realpathSync.native(resolve(adminDir, gitdir)) !== gitFile
    ) {
      return undefined;
    }
    if (
      !lstatSync(join(commonDir, 'HEAD')).isFile() ||
      !lstatSync(join(commonDir, 'objects')).isDirectory() ||
      !lstatSync(join(commonDir, 'refs')).isDirectory()
    ) {
      return undefined;
    }
    const headText = readSmallFile(join(adminDir, 'HEAD'));
    const branchMatch = headText ? /^ref:[ \t]*refs\/heads\/(.+)$/.exec(headText) : null;
    const branch = branchMatch?.[1]?.trim() || undefined;
    return { gitFile, adminDir, commonDir, ...(branch ? { branch } : {}) };
  } catch {
    return undefined;
  }
}

const SAFE_BRANCH_PREFIX = 'octopus/';

/**
 * Returns the minimal set of Git directories inside `<commonDir>` that must be writable to allow
 * safe local `git add` / `git commit` inside a linked `octopus/*` worktree, while keeping
 * `<worktree>/.git`, `<common>/config`, `<common>/hooks`, `<common>/HEAD`, `<common>/index`,
 * `<common>/packed-refs`, and `refs/heads/main` strictly read-only.
 *
 * Shared by both Linux `bwrap` confinement (AGY / OpenCode) and Codex `workspaceWrite` `writableRoots`.
 */
export function resolveSafeWorktreeGitWritableDirs(
  workspaceRoot: string,
  allowedBranchPrefix = SAFE_BRANCH_PREFIX,
): string[] {
  const layout = resolveLinkedWorktreeGit(workspaceRoot);
  if (!layout) return [];

  const objectsDir = join(layout.commonDir, 'objects');
  const writableDirs: string[] = [layout.adminDir, objectsDir];

  // If the worktree checks out an isolated `octopus/*` branch, also open only that
  // namespace under `refs/heads/` and `logs/refs/heads/` so `git commit` can advance its ref.
  if (layout.branch && layout.branch.startsWith(allowedBranchPrefix)) {
    const namespace = allowedBranchPrefix.replace(/\/+$/, '');
    if (namespace && !namespace.includes('..') && !namespace.includes('/')) {
      const refsNamespace = join(layout.commonDir, 'refs', 'heads', namespace);
      const logsNamespace = join(layout.commonDir, 'logs', 'refs', 'heads', namespace);
      try {
        mkdirSync(refsNamespace, { recursive: true });
        if (statSync(refsNamespace).isDirectory() && realpathSync.native(refsNamespace) === refsNamespace) {
          writableDirs.push(refsNamespace);
        }
      } catch { /* keep refs read-only if directory cannot be prepared */ }
      try {
        mkdirSync(logsNamespace, { recursive: true });
        if (statSync(logsNamespace).isDirectory() && realpathSync.native(logsNamespace) === logsNamespace) {
          writableDirs.push(logsNamespace);
        }
      } catch { /* reflog directory is optional */ }
    }
  }
  return writableDirs;
}

/**
 * Builds Linux `bwrap` bind arguments enabling safe local `git add` / `git commit` inside a
 * linked worktree while keeping `<worktree>/.git`, `<common>/config`, `<common>/hooks`,
 * `<common>/HEAD`, `<common>/index`, `<common>/packed-refs`, and `refs/heads/main` strictly read-only.
 */
export function buildSafeWorktreeGitBindArgs(
  workspaceRoot: string,
  allowedBranchPrefix = SAFE_BRANCH_PREFIX,
): string[] {
  const layout = resolveLinkedWorktreeGit(workspaceRoot);
  if (!layout) return [];
  const writableDirs = resolveSafeWorktreeGitWritableDirs(workspaceRoot, allowedBranchPrefix);
  // Mount `<commonDir>` read-only first so linked worktrees under private `/tmp` can still
  // read `config`/`HEAD`/`packed-refs`, then selectively open only safe writable subtrees.
  const args: string[] = ['--ro-bind', layout.commonDir, layout.commonDir];
  for (const dir of writableDirs) {
    args.push('--bind', dir, dir);
  }
  return args;
}
