/**
 * Temporary one-shot startup migration moving legacy default directories
 * (`<dshHome>/storages/team-router` and `<dshHome>/agy-acp`) into
 * `<dshHome>/storages/octopus`. Safe to remove once existing installs upgrade.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

export interface StorageMigrationLogger {
  info?(message: string): void;
  warn?(message: string): void;
}

const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
const GIT_REPAIR_TIMEOUT_MS = 10_000;

function isSameOrInside(candidate: string, parent: string): boolean {
  const normCandidate = resolve(candidate);
  const normParent = resolve(parent);
  return normCandidate === normParent || normCandidate.startsWith(normParent.endsWith(sep) ? normParent : `${normParent}${sep}`);
}

export function moveDirectoryOnce(from: string, to: string, logger?: StorageMigrationLogger): boolean {
  const src = resolve(from);
  const dst = resolve(to);
  if (src === dst || isSameOrInside(dst, src) || isSameOrInside(process.cwd(), src)) return false;

  const srcStat = lstatSync(src, { throwIfNoEntry: false });
  if (!srcStat || srcStat.isSymbolicLink() || !srcStat.isDirectory()) return false;
  if (lstatSync(dst, { throwIfNoEntry: false })) return false;

  let staging: string | undefined;
  try {
    mkdirSync(dirname(dst), { recursive: true, mode: PRIVATE_DIR_MODE });
    try {
      renameSync(src, dst);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EXDEV') throw err;
    }
    staging = `${dst}.migrating-${process.pid}-${randomBytes(4).toString('hex')}`;
    cpSync(src, staging, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    if (process.platform !== 'win32') chmodSync(staging, PRIVATE_DIR_MODE);
    renameSync(staging, dst);
    staging = undefined;
    rmSync(src, { recursive: true, force: true });
    return true;
  } catch (err) {
    if (staging) rmSync(staging, { recursive: true, force: true });
    logger?.warn?.(`[dsh-octopus] skipped migrating "${src}" to "${dst}": ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

function rewritePathString(value: string, oldVariants: readonly string[], newRoot: string): string {
  for (const prefix of oldVariants) {
    if (value === prefix) return newRoot;
    const next = value[prefix.length];
    if (value.startsWith(prefix) && (next === '/' || next === '\\')) {
      return `${newRoot}${value.slice(prefix.length)}`;
    }
  }
  return value;
}

function rewriteJsonPaths(
  value: unknown,
  oldVariants: readonly string[],
  newRoot: string,
  newWorktreesDir: string,
  repairs: Map<string, Set<string>>,
): { value: unknown; changed: boolean } {
  if (typeof value === 'string') {
    const next = rewritePathString(value, oldVariants, newRoot);
    return { value: next, changed: next !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map(item => {
      const res = rewriteJsonPaths(item, oldVariants, newRoot, newWorktreesDir, repairs);
      if (res.changed) changed = true;
      return res.value;
    });
    return changed ? { value: out, changed: true } : { value, changed: false };
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const res = rewriteJsonPaths(entry, oldVariants, newRoot, newWorktreesDir, repairs);
      if (res.changed) changed = true;
      out[key] = res.value;
    }
    if (
      typeof out.repoRoot === 'string' &&
      typeof out.path === 'string' &&
      isSameOrInside(out.path, newWorktreesDir) &&
      existsSync(out.repoRoot) &&
      existsSync(out.path)
    ) {
      let paths = repairs.get(out.repoRoot);
      if (!paths) {
        paths = new Set();
        repairs.set(out.repoRoot, paths);
      }
      paths.add(out.path);
    }
    return changed ? { value: out, changed: true } : { value, changed: false };
  }
  return { value, changed: false };
}

function rewriteJsonFile(
  filePath: string,
  oldVariants: readonly string[],
  newRoot: string,
  newWorktreesDir: string,
  repairs: Map<string, Set<string>>,
  logger?: StorageMigrationLogger,
): void {
  const stat = lstatSync(filePath, { throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return;
  let tmp: string | undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    const updated = rewriteJsonPaths(parsed, oldVariants, newRoot, newWorktreesDir, repairs);
    if (!updated.changed) return;
    tmp = `${filePath}.migrate-${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(tmp, JSON.stringify(updated.value, null, 2), { mode: PRIVATE_FILE_MODE });
    renameSync(tmp, filePath);
    tmp = undefined;
  } catch (err) {
    if (tmp) rmSync(tmp, { force: true });
    logger?.warn?.(`[dsh-octopus] could not rewrite migrated metadata "${filePath}": ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Moves `<dshHome>/storages/team-router` to `stateDir` once, updating stored run paths and Git worktree links. */
export function migrateLegacyOctopusState(dshHome: string, stateDir: string, logger?: StorageMigrationLogger): boolean {
  const oldRoot = resolve(dshHome, 'storages', 'team-router');
  const newRoot = resolve(stateDir);
  if (!moveDirectoryOnce(oldRoot, newRoot, logger)) return false;

  const posixOld = oldRoot.replaceAll('\\', '/');
  const oldVariants = posixOld === oldRoot ? [oldRoot] : [oldRoot, posixOld];
  const newWorktreesDir = join(newRoot, 'worktrees');
  const repairs = new Map<string, Set<string>>();

  const runsFile = join(newRoot, 'local-agent-runs.json');
  rewriteJsonFile(runsFile, oldVariants, newRoot, newWorktreesDir, repairs, logger);

  const shardsDir = `${runsFile}.runs`;
  const shardsStat = lstatSync(shardsDir, { throwIfNoEntry: false });
  if (shardsStat && !shardsStat.isSymbolicLink() && shardsStat.isDirectory()) {
    for (const entry of readdirSync(shardsDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.json')) {
        rewriteJsonFile(join(shardsDir, entry.name), oldVariants, newRoot, newWorktreesDir, repairs, logger);
      }
    }
  }

  for (const [repoRoot, worktreePaths] of repairs) {
    try {
      execFileSync('git', ['-C', repoRoot, 'worktree', 'repair', ...worktreePaths], {
        stdio: 'ignore',
        timeout: GIT_REPAIR_TIMEOUT_MS,
        windowsHide: true,
      });
    } catch (err) {
      logger?.warn?.(`[dsh-octopus] git worktree repair failed for "${repoRoot}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  logger?.info?.(`[dsh-octopus] migrated legacy state directory from "${oldRoot}" to "${newRoot}"`);
  return true;
}

/** Moves `legacyStorageDir` (e.g. `<dshHome>/agy-acp`) into `targetStorageDir` once when no target exists yet. */
export function migrateLegacyAgyStorage(legacyStorageDir: string, targetStorageDir: string, logger?: StorageMigrationLogger): boolean {
  const oldRoot = resolve(legacyStorageDir);
  const newRoot = resolve(targetStorageDir);
  if (!moveDirectoryOnce(oldRoot, newRoot, logger)) return false;
  logger?.info?.(`[dsh-octopus/agy] migrated legacy AGY storage from "${oldRoot}" to "${newRoot}"`);
  return true;
}
