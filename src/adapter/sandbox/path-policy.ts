import { lstatSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  agyAccountRoots,
  canonicalIfExists,
  codexAccountRoots,
  codexStoreInUse,
  isSensitivePathSegment,
  sessionContextRoots,
} from './paths.ts';

export const MAX_EXPLICIT_READ_PATHS = 16;
const MAX_READ_PATH_CHARS = 4096;

export function normalizePathCase(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isSubpathOf(realTarget: string, realRoot: string): boolean {
  const rel = path.relative(normalizePathCase(realRoot), normalizePathCase(realTarget));
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

function canonicalOrLexical(target: string): string {
  return canonicalIfExists(target) ?? path.resolve(target);
}

/**
 * Resolve a path component-by-component without lexically collapsing `..` across symlinks,
 * and fail closed on dangling/broken symlinks so non-existent targets cannot escape via links.
 */
export function resolveRealPath(targetPath: string, baseDir?: string): string | null {
  if (!targetPath || targetPath.includes('\0')) return null;
  if (baseDir !== undefined && baseDir.includes('\0')) return null;

  let current: string;
  let rest: string;
  if (path.isAbsolute(targetPath)) {
    const parsedRoot = path.parse(targetPath).root;
    if (!parsedRoot) return null;
    try {
      current = realpathSync.native(parsedRoot);
    } catch {
      current = parsedRoot;
    }
    rest = targetPath.slice(parsedRoot.length);
  } else {
    const resolvedBase = resolveRealPath(path.resolve(baseDir ?? process.cwd()));
    if (!resolvedBase) return null;
    current = resolvedBase;
    rest = targetPath;
  }

  const segments = rest.split(/[\\/]+/);
  const missingTail: string[] = [];

  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (missingTail.length > 0) {
      // Fail closed when traversing `..` through a non-existent segment.
      if (seg === '..') return null;
      missingTail.push(seg);
      continue;
    }
    if (seg === '..') {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, seg);
    try {
      lstatSync(next);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        missingTail.push(seg);
        continue;
      }
      return null;
    }
    try {
      // Resolve existing entries (including symlinks) immediately so any following `..`
      // applies to the real target; dangling or cyclic symlinks fail here and return null.
      current = realpathSync.native(next);
    } catch {
      return null;
    }
  }

  const finalPath = missingTail.length > 0 ? path.join(current, ...missingTail) : current;
  return normalizePathCase(finalPath);
}

export function isCanonicalCodexAccountPath(real: string, stateDir?: string, includeParents = false): boolean {
  if (/(?:^|\/)\.dsh\/storages\/octopus\/(?:codex-accounts|isolated-homes)(?:\/|$)/i.test(real.split(path.sep).join('/'))) return true;
  const userHome = canonicalOrLexical(os.homedir());
  return codexAccountRoots(stateDir).some(root => {
    const existing = canonicalIfExists(root);
    const store = existing ?? path.join(canonicalOrLexical(path.dirname(root)), path.basename(root));
    const parentOverlap = includeParents && real !== userHome && real !== '/' && isSubpathOf(store, real) && codexStoreInUse(root);
    return isSubpathOf(real, store) || parentOverlap;
  });
}

export function isCodexAccountPath(target: string, stateDir?: string, includeParents = false): boolean {
  return isCanonicalCodexAccountPath(canonicalOrLexical(target), stateDir, includeParents);
}

/** Checks whether a path falls inside internal per-session context storage (`<stateDir>/session-context`). */
export function isSessionContextPath(target: string, stateDir?: string): boolean {
  const real = canonicalOrLexical(target);
  if (/(?:^|\/)\.dsh\/storages\/octopus\/session-context(?:\/|$)/i.test(real.split(path.sep).join('/'))) {
    return true;
  }
  return sessionContextRoots(stateDir).some(root => {
    const resolvedRoot = canonicalIfExists(root) ?? path.join(canonicalOrLexical(path.dirname(root)), path.basename(root));
    return isSubpathOf(real, resolvedRoot);
  });
}

export function isWithinRoots(
  targets: readonly string[],
  workspaceRoot: string,
  additionalRoots?: readonly string[],
): boolean {
  const resolvedRoots: string[] = [];
  for (const root of [workspaceRoot, ...(additionalRoots ?? [])]) {
    const realRoot = resolveRealPath(path.resolve(root));
    if (!realRoot) return false;
    resolvedRoots.push(realRoot);
  }
  if (resolvedRoots.length === 0) return false;

  return targets.every((target) => {
    const realTarget = resolveRealPath(target, workspaceRoot);
    if (!realTarget) return false;
    return resolvedRoots.some((root) => {
      const rel = path.relative(root, realTarget);
      return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
    });
  });
}

/**
 * Fail-closed check whether any resolved target path touches a sensitive segment (e.g. `.git/`, `.ssh/`,
 * shell RC files, or credential dotfiles) relative to the authorized workspace roots.
 */
export function hasSensitiveTargetInRoots(
  targets: readonly string[],
  workspaceRoot: string,
  additionalRoots?: readonly string[],
): boolean {
  const resolvedRoots: string[] = [];
  for (const root of [workspaceRoot, ...(additionalRoots ?? [])]) {
    const realRoot = resolveRealPath(path.resolve(root));
    if (!realRoot) return true;
    resolvedRoots.push(realRoot);
  }
  if (resolvedRoots.length === 0) return true;

  for (const target of targets) {
    const realTarget = resolveRealPath(target, workspaceRoot);
    if (!realTarget || isCodexAccountPath(realTarget)) return true;
    const matchingRoot = resolvedRoots.find((root) => {
      const rel = path.relative(root, realTarget);
      return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
    });
    if (!matchingRoot) return true;
    const rel = path.relative(matchingRoot, realTarget);
    const segments = rel.split(/[\\/]+/).filter(Boolean);
    if (segments.some(isSensitivePathSegment)) {
      return true;
    }
  }
  return false;
}

const STATIC_BLOCKED_SYSTEM_SUBTREES = ['/etc', '/private/etc', '/proc', '/sys', '/dev', '/root'];
const STATIC_BLOCKED_BROAD_DIRS = [
  '/var', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/opt',
  '/home', '/Users', '/tmp', '/var/tmp', '/private', '/private/var', '/private/tmp', '/System',
];
let cachedUnixProtectedPaths: { subtrees: string[]; broad: Set<string>; tmpNorm: string } | undefined;

function getUnixProtectedPaths() {
  if (!cachedUnixProtectedPaths) {
    const subtrees = [...new Set(STATIC_BLOCKED_SYSTEM_SUBTREES.flatMap(d => [d, canonicalOrLexical(d)]))];
    const broad = new Set<string>();
    for (const d of STATIC_BLOCKED_BROAD_DIRS) {
      broad.add(normalizePathCase(d));
      broad.add(normalizePathCase(canonicalOrLexical(d)));
    }
    const osTmp = os.tmpdir();
    const tmpNorm = osTmp ? normalizePathCase(canonicalOrLexical(osTmp)) : '';
    cachedUnixProtectedPaths = { subtrees, broad, tmpNorm };
  }
  return cachedUnixProtectedPaths;
}

/**
 * Checks whether a canonical absolute path hits a sensitive segment, protected credential
 * store, system directory, or overly broad root (such as `/`, `~`, or `~/.dsh` itself).
 * Used for any read path outside `workspaceRoot`.
 */
export function isProtectedExternalReadPath(realPath: string, stateDir?: string): boolean {
  if (!realPath || realPath.includes('\0') || !path.isAbsolute(realPath)) return true;
  const normalized = normalizePathCase(realPath);
  const parsedRoot = normalizePathCase(path.parse(realPath).root);
  if (!parsedRoot || normalized === parsedRoot || isCodexAccountPath(realPath, stateDir, true)) return true;

  // Check every path segment for sensitive files/directories (e.g. `.ssh`, `.env`, `.git`, private keys).
  const rest = realPath.slice(path.parse(realPath).root.length);
  const segments = rest.split(/[\\/]+/).filter(Boolean);
  if (segments.some(isSensitivePathSegment)) return true;
  // Always block `.dsh/agy-acp` and `.dsh/storages/octopus/agy-acp` (managed accounts & OAuth tokens).
  for (let i = 0; i + 1 < segments.length; i++) {
    if (segments[i]!.toLowerCase() !== '.dsh') continue;
    if (segments[i + 1]!.toLowerCase() === 'agy-acp') return true;
    if (
      i + 3 < segments.length &&
      segments[i + 1]!.toLowerCase() === 'storages' &&
      segments[i + 2]!.toLowerCase() === 'octopus' &&
      segments[i + 3]!.toLowerCase() === 'agy-acp'
    ) return true;
  }

  const customDshHome = process.env.DSH_HOME?.trim();
  if (customDshHome) {
    const resolvedDshHome = canonicalOrLexical(customDshHome);
    if (normalized === normalizePathCase(resolvedDshHome)) return true;
    if (isSubpathOf(realPath, canonicalOrLexical(path.join(customDshHome, 'agy-acp')))) return true;
    if (isSubpathOf(realPath, canonicalOrLexical(path.join(customDshHome, 'storages', 'octopus', 'agy-acp')))) return true;
  }

  const homeRaw = os.homedir();
  if (homeRaw) {
    const home = normalizePathCase(canonicalOrLexical(homeRaw));
    // Forbid granting the entire home directory or the entire `~/.dsh` directory,
    // while still permitting specific non-credential subdirs like `~/.dsh/skills/<name>`.
    if (normalized === home) return true;
    if (normalized === normalizePathCase(canonicalOrLexical(path.join(homeRaw, '.dsh')))) return true;

    const blockedHomeSubtrees = [
      path.join(homeRaw, '.dsh', 'agy-acp'),
      path.join(homeRaw, '.dsh', 'storages', 'octopus', 'agy-acp'),
      path.join(homeRaw, '.gemini'),
      path.join(homeRaw, '.codex'),
      path.join(homeRaw, '.local', 'share', 'opencode'),
      ...(process.env.XDG_DATA_HOME ? [path.join(process.env.XDG_DATA_HOME, 'opencode')] : []),
      path.join(homeRaw, '.config', 'gh'),
      path.join(homeRaw, '.docker'),
    ];
    for (const subtree of blockedHomeSubtrees) {
      const resolvedSubtree = canonicalOrLexical(subtree);
      if (isSubpathOf(realPath, resolvedSubtree)) return true;
    }
  }

  // Block all AGY credential storage roots (default ~/.dsh, custom DSH_HOME, custom stateDir, and env override).
  for (const agyRoot of agyAccountRoots(stateDir)) {
    if (isSubpathOf(realPath, canonicalOrLexical(agyRoot))) return true;
  }

  // Block custom AGY accounts store path and sibling accounts directory when overridden via env.
  const customAccountsFile = process.env.DSH_AGY_ACP_ACCOUNTS_PATH?.trim();
  if (customAccountsFile) {
    const resolvedFile = canonicalOrLexical(customAccountsFile);
    const resolvedAccountsDir = canonicalOrLexical(path.join(path.dirname(resolvedFile), 'accounts'));
    if (isSubpathOf(realPath, resolvedFile) || isSubpathOf(realPath, resolvedAccountsDir)) return true;
  }

  if (process.platform !== 'win32') {
    const unix = getUnixProtectedPaths();
    for (const sysDir of unix.subtrees) {
      if (isSubpathOf(realPath, sysDir)) return true;
    }
    if (unix.broad.has(normalized)) return true;
    if (unix.tmpNorm && normalized === unix.tmpNorm) return true;
  }

  return false;
}

/**
 * Resolve one candidate external read-only root (existing regular file or directory)
 * to its canonical path, failing closed on missing/dangling/protected paths.
 */
export function resolveAdditionalReadRoot(candidate: string, baseDir?: string, stateDir?: string): string | null {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.length > MAX_READ_PATH_CHARS || trimmed.includes('\0')) return null;
  const resolvedInput = path.isAbsolute(trimmed) ? trimmed : path.resolve(baseDir ?? process.cwd(), trimmed);
  let real: string;
  let st: ReturnType<typeof statSync>;
  try {
    real = realpathSync.native(resolvedInput);
    st = statSync(real);
  } catch {
    return null;
  }
  if (!st.isFile() && !st.isDirectory()) return null;
  if (isProtectedExternalReadPath(real, stateDir)) return null;
  return real;
}

/** Best-effort sanitization for additional read roots (e.g. discovered skill directories). */
export function sanitizeAdditionalReadRoots(
  candidates: readonly string[] | undefined,
  baseDir?: string,
  maxCount = 64,
  stateDir?: string,
): string[] {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    if (out.length >= maxCount) break;
    const resolved = resolveAdditionalReadRoot(raw, baseDir, stateDir);
    if (!resolved) continue;
    const key = normalizePathCase(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

/** Fail-closed validation for caller-supplied `read_paths`. Throws an Error on any invalid or protected path. */
export function validateExplicitReadPaths(value: unknown, baseDir: string, stateDir?: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('read_paths must be an array of file or directory paths.');
  if (value.length > MAX_EXPLICIT_READ_PATHS) {
    throw new Error(`read_paths supports at most ${MAX_EXPLICIT_READ_PATHS} paths per turn.`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !entry.trim() || entry.length > MAX_READ_PATH_CHARS || entry.includes('\0')) {
      throw new Error('Each entry in read_paths must be a non-empty path string.');
    }
    const trimmed = entry.trim();
    const resolvedInput = path.isAbsolute(trimmed) ? trimmed : path.resolve(baseDir, trimmed);
    let real: string;
    let st: ReturnType<typeof statSync>;
    try {
      real = realpathSync.native(resolvedInput);
      st = statSync(real);
    } catch {
      throw new Error('read_paths entry does not exist or is unreadable.');
    }
    if (!st.isFile() && !st.isDirectory()) {
      throw new Error('read_paths entry must be a regular file or directory.');
    }
    if (isProtectedExternalReadPath(real, stateDir) || isSessionContextPath(real, stateDir)) {
      throw new Error('read_paths entry points to a protected, sensitive, or overly broad path and is not permitted.');
    }
    const key = normalizePathCase(real);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(real);
    }
  }
  return out;
}

/**
 * Checks whether a single read target is strictly inside one of the validated
 * `additionalReadRoots` and free of any sensitive/protected path segments.
 */
export function isWithinAdditionalReadRoots(
  target: string,
  workspaceRoot: string,
  additionalReadRoots?: readonly string[],
  stateDir?: string,
): boolean {
  if (!additionalReadRoots?.length) return false;
  const realTarget = resolveRealPath(target, workspaceRoot);
  if (!realTarget || isProtectedExternalReadPath(realTarget, stateDir)) return false;
  for (const rawRoot of additionalReadRoots) {
    const realRoot = resolveAdditionalReadRoot(rawRoot, workspaceRoot, stateDir);
    if (!realRoot) continue;
    try {
      const rootStat = statSync(realRoot);
      if (rootStat.isFile()) {
        if (normalizePathCase(realTarget) === normalizePathCase(realRoot)) return true;
      } else if (rootStat.isDirectory()) {
        if (isSubpathOf(realTarget, realRoot)) return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

export function isSafeReadTarget(
  target: string,
  workspaceRoot: string,
  additionalWritableRoots?: readonly string[],
  additionalReadRoots?: readonly string[],
  stateDir?: string,
): boolean {
  if (
    isWithinRoots([target], workspaceRoot, additionalWritableRoots) &&
    !hasSensitiveTargetInRoots([target], workspaceRoot, additionalWritableRoots)
  ) {
    return true;
  }
  return isWithinAdditionalReadRoots(target, workspaceRoot, additionalReadRoots, stateDir);
}

/**
 * Fail-closed check for coordinator single-file access: requires a physical, non-symlink,
 * single-link regular file inside `workspaceRoot` with no sensitive or hidden segments
 * (except direct root `.github/workflows/*.ya?ml`) and outside managed account stores.
 */
export function isPhysicalWorkspaceFile(workspaceRoot: string, targetPath: string): boolean {
  if (
    !workspaceRoot ||
    typeof targetPath !== 'string' ||
    !targetPath.trim() ||
    /[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(targetPath) ||
    targetPath.endsWith(path.sep) ||
    targetPath.endsWith('/')
  ) {
    return false;
  }
  const resolvedRoot = path.resolve(workspaceRoot);
  let realRoot: string;
  try {
    realRoot = realpathSync(resolvedRoot);
  } catch {
    return false;
  }
  let candidate: string;
  if (path.isAbsolute(targetPath)) {
    const normalized = path.normalize(targetPath);
    if (normalized !== targetPath) return false;
    if (resolvedRoot !== realRoot && (normalized === resolvedRoot || normalized.startsWith(resolvedRoot + path.sep))) {
      candidate = realRoot + normalized.slice(resolvedRoot.length);
    } else {
      candidate = normalized;
    }
  } else {
    candidate = path.resolve(realRoot, targetPath);
  }
  const rel = path.relative(realRoot, candidate);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  const parts = rel.split(path.sep);
  const workflow =
    parts.length === 3 &&
    parts[0] === '.github' &&
    parts[1] === 'workflows' &&
    /^[\w-][\w.-]*\.ya?ml$/.test(parts[2]!);
  if (parts.some((part, i) => !part || part === '.' || part === '..' || isSensitivePathSegment(part) || (part.startsWith('.') && !(workflow && i === 0)))) {
    return false;
  }
  let current = realRoot;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]!);
    const expectFile = i === parts.length - 1;
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(current);
    } catch {
      return false;
    }
    if (info.isSymbolicLink() || (expectFile ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())) {
      return false;
    }
  }
  try {
    if (realpathSync(current) !== current) return false;
  } catch {
    return false;
  }
  return !isCodexAccountPath(current);
}

/**
 * Fail-closed check for coordinator read-only workspace search (`glob` / `grep`):
 * allows the workspace root (when omitted or ".") or a physical, non-symlink path
 * inside `workspaceRoot` with no sensitive/hidden segments (except `.github` / `.github/workflows`).
 */
export function isPhysicalWorkspaceSearchPath(
  workspaceRoot: string,
  targetPath: string | undefined,
  kind: 'glob' | 'grep',
): boolean {
  if (!workspaceRoot || /[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(workspaceRoot)) return false;
  const resolvedRoot = path.resolve(workspaceRoot);
  let realRoot: string;
  try {
    realRoot = realpathSync(resolvedRoot);
    if (!lstatSync(realRoot).isDirectory()) return false;
  } catch {
    return false;
  }
  if (isCodexAccountPath(realRoot)) return false;
  if (targetPath === undefined) return true;
  if (typeof targetPath !== 'string' || /[\x00-\x1f\x7f\uD800-\uDFFF]/u.test(targetPath)) return false;
  const trimmed = targetPath.trim();
  if (!trimmed || trimmed === '.') return true;

  const stripped = trimmed.length > 1 ? trimmed.replace(/[\\/]+$/, '') : trimmed;
  if (!stripped) return false;

  let candidate: string;
  if (path.isAbsolute(stripped)) {
    const normalized = path.normalize(stripped);
    if (normalized !== stripped) return false;
    if (resolvedRoot !== realRoot && (normalized === resolvedRoot || normalized.startsWith(resolvedRoot + path.sep))) {
      candidate = realRoot + normalized.slice(resolvedRoot.length);
    } else {
      candidate = normalized;
    }
  } else {
    candidate = path.resolve(realRoot, stripped);
  }
  const rel = path.relative(realRoot, candidate);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
  if (!rel || rel === '.') return true;

  const parts = rel.split(path.sep);
  const allowGithub =
    parts[0] === '.github' &&
    (parts.length === 1 || (parts[1] === 'workflows' && (parts.length === 2 || (parts.length === 3 && /^[\w-][\w.-]*\.ya?ml$/.test(parts[2]!)))));
  if (parts.some((part, i) => !part || part === '.' || part === '..' || isSensitivePathSegment(part) || (part.startsWith('.') && !(allowGithub && i === 0)))) {
    return false;
  }

  let current = realRoot;
  for (let i = 0; i < parts.length; i++) {
    current = path.join(current, parts[i]!);
    const isLast = i === parts.length - 1;
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(current);
    } catch {
      return false;
    }
    if (info.isSymbolicLink()) return false;
    if (!isLast) {
      if (!info.isDirectory()) return false;
    } else if (kind === 'glob') {
      if (!info.isDirectory()) return false;
    } else {
      if (!info.isDirectory() && !(info.isFile() && info.nlink === 1)) return false;
    }
  }
  try {
    if (realpathSync(current) !== current) return false;
  } catch {
    return false;
  }
  return !isCodexAccountPath(current);
}
