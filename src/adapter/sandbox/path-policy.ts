import { lstatSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  activeProtectedSubtreeRoots,
  agyAccountRoots,
  canonicalIfExists,
  codexAccountRoots,
  codexStoreInUse,
  exactProtectedContainerDirs,
  hostCredentialDirs,
  isSensitivePathSegment,
  isWorkspaceEnvSegment,
  protectedSubtreeRoots,
  sessionContextRoots,
  type ProtectedRootOptions,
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
  if (/(?:^|\/)\.dsh\/storages\/octopus\/(?:codex-accounts|isolated-homes|acp-agents)(?:\/|$)/i.test(real.split(path.sep).join('/'))) return true;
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
  options?: { readonly allowWorkspaceEnvRead?: boolean | undefined },
): boolean {
  const resolvedRoots: string[] = [];
  for (const root of [workspaceRoot, ...(additionalRoots ?? [])]) {
    const realRoot = resolveRealPath(path.resolve(root));
    if (!realRoot) return true;
    resolvedRoots.push(realRoot);
  }
  if (resolvedRoots.length === 0) return true;

  const isBlockedSegment = options?.allowWorkspaceEnvRead
    ? (seg: string) => isSensitivePathSegment(seg) && !isWorkspaceEnvSegment(seg)
    : isSensitivePathSegment;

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
    if (segments.some(isBlockedSegment)) {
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

function resolveForPolicyComparison(target: string): string {
  const resolved = path.resolve(target);
  try {
    return normalizePathCase(realpathSync.native(resolved));
  } catch {
    return resolveRealPath(resolved) ?? normalizePathCase(resolved);
  }
}

function toProtectedRootOptions(
  stateDirOrOptions?: string | ProtectedRootOptions,
  extra?: ProtectedRootOptions,
): ProtectedRootOptions | undefined {
  if (typeof stateDirOrOptions === 'string') {
    return extra ? { stateDir: stateDirOrOptions, ...extra } : { stateDir: stateDirOrOptions };
  }
  if (stateDirOrOptions && extra) return { ...stateDirOrOptions, ...extra };
  return stateDirOrOptions ?? extra;
}

const STATIC_PROTECTED_DSH_RE =
  /(?:^|\/)\.dsh\/(?:agy-acp|storages\/octopus\/(?:codex-accounts|isolated-homes|acp-agents|agy-acp|session-context))(?:\/|$)/i;

/**
 * Checks whether `target` equals or falls inside any protected credential/account/session-context
 * subtree root, or equals an exact internal DSH/Octopus runtime container (`~/.dsh`, `$DSH_HOME`, `<stateDir>`).
 */
export function isInsideProtectedRoot(target: string, options?: ProtectedRootOptions): boolean {
  if (!target || target.includes('\0')) return true;
  const realTarget = resolveForPolicyComparison(target);
  if (STATIC_PROTECTED_DSH_RE.test(realTarget.split(path.sep).join('/'))) return true;

  for (const container of exactProtectedContainerDirs(options)) {
    if (realTarget === resolveForPolicyComparison(container)) return true;
  }
  for (const root of protectedSubtreeRoots(options)) {
    if (isSubpathOf(realTarget, resolveForPolicyComparison(root))) return true;
  }

  const customAccountsFile = process.env.DSH_AGY_ACP_ACCOUNTS_PATH?.trim();
  if (customAccountsFile) {
    const resolvedFile = resolveForPolicyComparison(customAccountsFile);
    const resolvedAccountsDir = resolveForPolicyComparison(path.join(path.dirname(path.resolve(customAccountsFile)), 'accounts'));
    if (isSubpathOf(realTarget, resolvedFile) || isSubpathOf(realTarget, resolvedAccountsDir)) return true;
  }
  return false;
}

/**
 * Checks whether `target` is a strict ancestor of any populated/existing protected credential,
 * account, or (optionally) session-context root.
 */
export function isAncestorOfProtectedRoot(
  target: string,
  options?: ProtectedRootOptions,
  includeSessionContext = true,
): boolean {
  if (!target || target.includes('\0')) return false;
  const realTarget = resolveForPolicyComparison(target);

  for (const root of activeProtectedSubtreeRoots(options, includeSessionContext)) {
    const resolvedRoot = resolveForPolicyComparison(root);
    if (realTarget !== resolvedRoot && isSubpathOf(resolvedRoot, realTarget)) return true;
  }
  return false;
}

export type WorkspaceRootClassification =
  | 'unverifiable'
  | 'system-root'
  | 'inside-protected'
  | 'coordination-root'
  | 'project';

function isSystemOrBroadOsRoot(realPath: string): boolean {
  const normalized = normalizePathCase(realPath);
  const parsedRoot = normalizePathCase(path.parse(realPath).root);
  if (!parsedRoot || normalized === parsedRoot) return true;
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
 * Single source of truth for workspace-root safety classification shared across AGY coordinator
 * startup, host coordinator tool guards, delegated dispatch preflight, and worktree authorization.
 *
 * - `'unverifiable'`: missing, non-directory, malformed, or non-physical (when `requirePhysical !== false`).
 * - `'system-root'`: filesystem root (`/`), sensitive OS subtrees (`/etc`, `/proc`, ...), or overly broad OS dirs (`/tmp`, `/var`, `/home`, ...).
 * - `'inside-protected'`: inside or equal to protected credential/account/session-context stores, internal runtime containers, or sensitive segments.
 * - `'coordination-root'`: physical directory that is `$HOME` or a strict ancestor of one or more populated/existing protected stores.
 * - `'project'`: ordinary physical project directory disjoint from all active protected roots.
 */
export function classifyWorkspaceRoot(
  workspaceRoot: string,
  options?: ProtectedRootOptions & { readonly requirePhysical?: boolean | undefined },
): WorkspaceRootClassification {
  if (
    typeof workspaceRoot !== 'string' ||
    workspaceRoot.length === 0 ||
    workspaceRoot.trim() !== workspaceRoot ||
    /[\x00\uD800-\uDFFF]/u.test(workspaceRoot) ||
    !path.isAbsolute(workspaceRoot)
  ) {
    return 'unverifiable';
  }
  const resolved = path.resolve(workspaceRoot);
  let real: string;
  try {
    const lst = lstatSync(resolved);
    if (options?.requirePhysical !== false && lst.isSymbolicLink()) return 'unverifiable';
    real = realpathSync.native(resolved);
    if (options?.requirePhysical !== false && real !== resolved) return 'unverifiable';
    if (!statSync(real).isDirectory()) return 'unverifiable';
  } catch {
    return 'unverifiable';
  }

  if (isSystemOrBroadOsRoot(real)) return 'system-root';

  const rootPrefix = path.parse(real).root;
  const segments = real.slice(rootPrefix.length).split(/[\\/]+/).filter(Boolean);
  if (segments.some(isSensitivePathSegment)) return 'inside-protected';

  if (isInsideProtectedRoot(real, options)) return 'inside-protected';

  const hostHome = options?.hostHome ?? os.homedir();
  if (hostHome && normalizePathCase(real) === resolveForPolicyComparison(hostHome)) {
    return 'coordination-root';
  }

  if (isAncestorOfProtectedRoot(real, options, true)) return 'coordination-root';

  return 'project';
}

/**
 * Checks whether a canonical absolute path falls inside Octopus-managed multi-account credential
 * stores or internal runtime containers (never ordinary host user directories).
 */
export function isPluginInternalProtectedPath(
  realPath: string,
  stateDirOrOptions?: string | ProtectedRootOptions,
  includeSessionContext = false,
): boolean {
  if (!realPath || realPath.includes('\0') || !path.isAbsolute(realPath)) return true;
  const opts = toProtectedRootOptions(stateDirOrOptions);
  const effectiveStateDir = opts?.stateDir;
  const normalized = normalizePathCase(realPath);
  const homeRaw = opts?.hostHome ?? os.homedir();

  if (isCodexAccountPath(realPath, effectiveStateDir, false)) return true;
  if (includeSessionContext && isSessionContextPath(realPath, effectiveStateDir)) return true;

  const rest = realPath.slice(path.parse(realPath).root.length);
  const segments = rest.split(/[\\/]+/).filter(Boolean);
  for (let i = 0; i + 1 < segments.length; i++) {
    if (segments[i]!.toLowerCase() !== '.dsh') continue;
    if (segments[i + 1]!.toLowerCase() === 'agy-acp') return true;
    if (
      i + 3 < segments.length &&
      segments[i + 1]!.toLowerCase() === 'storages' &&
      segments[i + 2]!.toLowerCase() === 'octopus' &&
      (segments[i + 3]!.toLowerCase() === 'agy-acp' ||
        (includeSessionContext && segments[i + 3]!.toLowerCase() === 'session-context'))
    ) return true;
  }

  for (const container of exactProtectedContainerDirs(opts)) {
    if (normalized === normalizePathCase(canonicalOrLexical(container))) return true;
  }

  for (const agyRoot of agyAccountRoots(effectiveStateDir, homeRaw, opts?.agyStorageDir)) {
    if (isSubpathOf(realPath, canonicalOrLexical(agyRoot))) return true;
  }

  if (opts?.accountHomes?.length) {
    for (const rawAccountHome of opts.accountHomes) {
      if (rawAccountHome?.trim() && isSubpathOf(realPath, canonicalOrLexical(rawAccountHome.trim()))) return true;
    }
  }

  const customAccountsFile = process.env.DSH_AGY_ACP_ACCOUNTS_PATH?.trim();
  if (customAccountsFile) {
    const resolvedFile = canonicalOrLexical(customAccountsFile);
    const resolvedAccountsDir = canonicalOrLexical(path.join(path.dirname(resolvedFile), 'accounts'));
    if (isSubpathOf(realPath, resolvedFile) || isSubpathOf(realPath, resolvedAccountsDir)) return true;
  }

  return false;
}

/**
 * Checks whether a canonical absolute path hits a sensitive segment, protected credential
 * store, ancestor of an active credential store, system directory, or overly broad root
 * (such as `/`, `~`, or `~/.dsh` itself). Used for any read path outside `workspaceRoot`.
 * When `hostFullAccess` is enabled, only Octopus internal multi-account/runtime stores are blocked.
 */
export function isProtectedExternalReadPath(
  realPath: string,
  stateDirOrOptions?: string | ProtectedRootOptions,
  extraOptions?: ProtectedRootOptions,
): boolean {
  if (!realPath || realPath.includes('\0') || !path.isAbsolute(realPath)) return true;
  const opts = toProtectedRootOptions(stateDirOrOptions, extraOptions);
  if (opts?.hostFullAccess) {
    return isPluginInternalProtectedPath(realPath, opts, false);
  }
  const effectiveStateDir = opts?.stateDir;
  const normalized = normalizePathCase(realPath);
  const parsedRoot = normalizePathCase(path.parse(realPath).root);
  if (!parsedRoot || normalized === parsedRoot || isCodexAccountPath(realPath, effectiveStateDir, true)) return true;

  // Check every path segment for sensitive files/directories (e.g. `.ssh`, `.env`, `.git`, private keys).
  const rest = realPath.slice(path.parse(realPath).root.length);
  const segments = rest.split(/[\\/]+/).filter(Boolean);
  if (segments.some(isSensitivePathSegment)) return true;
  if (isPluginInternalProtectedPath(realPath, opts, false)) return true;

  const homeRaw = opts?.hostHome ?? os.homedir();
  if (homeRaw) {
    const home = normalizePathCase(canonicalOrLexical(homeRaw));
    // Forbid granting the entire home directory or the entire `~/.dsh` directory,
    // while still permitting specific non-credential subdirs like `~/.dsh/skills/<name>`.
    if (normalized === home) return true;
    if (normalized === normalizePathCase(canonicalOrLexical(path.join(homeRaw, '.dsh')))) return true;

    for (const subtree of hostCredentialDirs(homeRaw)) {
      const resolvedSubtree = canonicalOrLexical(subtree);
      if (isSubpathOf(realPath, resolvedSubtree)) return true;
    }
  }

  // Refuse granting any strict ancestor of an active credential store (excluding session-context so controlled
  // `<stateDir>/session-context/<sessionId>` mounts remain permitted while explicit user paths check session-context separately).
  if (isAncestorOfProtectedRoot(realPath, opts, false)) return true;

  if (isSystemOrBroadOsRoot(realPath)) return true;

  return false;
}

/**
 * Resolve one candidate external read-only root (existing regular file or directory)
 * to its canonical path, failing closed on missing/dangling/protected paths.
 */
export function resolveAdditionalReadRoot(
  candidate: string,
  baseDir?: string,
  stateDirOrOptions?: string | ProtectedRootOptions,
): string | null {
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
  if (isProtectedExternalReadPath(real, stateDirOrOptions)) return null;
  return real;
}

/** Best-effort sanitization for additional read roots (e.g. discovered skill directories). */
export function sanitizeAdditionalReadRoots(
  candidates: readonly string[] | undefined,
  baseDir?: string,
  maxCount = 64,
  stateDirOrOptions?: string | ProtectedRootOptions,
): string[] {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    if (out.length >= maxCount) break;
    const resolved = resolveAdditionalReadRoot(raw, baseDir, stateDirOrOptions);
    if (!resolved) continue;
    const key = normalizePathCase(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}

/** Fail-closed validation for caller-supplied `read_paths`. Throws an Error on any invalid or protected path. */
export function validateExplicitReadPaths(
  value: unknown,
  baseDir: string,
  stateDirOrOptions?: string | ProtectedRootOptions,
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error('read_paths must be an array of file or directory paths.');
  if (value.length > MAX_EXPLICIT_READ_PATHS) {
    throw new Error(`read_paths supports at most ${MAX_EXPLICIT_READ_PATHS} paths per turn.`);
  }
  const opts = toProtectedRootOptions(stateDirOrOptions);
  const seen = new Set<string>();
  const out: string[] = [];
  const missing: string[] = [];
  for (const [index, entry] of value.entries()) {
    if (typeof entry !== 'string' || !entry.trim() || entry.length > MAX_READ_PATH_CHARS || entry.includes('\0')) {
      throw new Error(`read_paths[${index}] must be a non-empty path string.`);
    }
    const trimmed = entry.trim();
    const resolvedInput = path.isAbsolute(trimmed) ? trimmed : path.resolve(baseDir, trimmed);
    let real: string;
    let st: ReturnType<typeof statSync>;
    try {
      real = realpathSync.native(resolvedInput);
      st = statSync(real);
    } catch {
      missing.push(`read_paths[${index}]`);
      continue;
    }
    if (!st.isFile() && !st.isDirectory()) {
      throw new Error(`read_paths[${index}] must be a regular file or directory.`);
    }
    const blocked = opts?.hostFullAccess
      ? isPluginInternalProtectedPath(real, opts, true)
      : isProtectedExternalReadPath(real, opts) ||
        isSessionContextPath(real, opts?.stateDir) ||
        isAncestorOfProtectedRoot(real, opts, true);
    if (blocked) {
      throw new Error(`read_paths[${index}] points to a protected, sensitive, or overly broad path and is not permitted.`);
    }
    const key = normalizePathCase(real);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(real);
    }
  }
  if (missing.length) {
    throw new Error(`${missing.join(', ')} ${missing.length === 1 ? 'does not exist or is' : 'do not exist or are'} unreadable. Verify the paths or omit optional entries.`);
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
  stateDirOrOptions?: string | ProtectedRootOptions,
): boolean {
  if (!additionalReadRoots?.length) return false;
  const realTarget = resolveRealPath(target, workspaceRoot);
  if (!realTarget || isProtectedExternalReadPath(realTarget, stateDirOrOptions)) return false;
  for (const rawRoot of additionalReadRoots) {
    const realRoot = resolveAdditionalReadRoot(rawRoot, workspaceRoot, stateDirOrOptions);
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
  stateDirOrOptions?: string | ProtectedRootOptions,
): boolean {
  if (isWithinRoots([target], workspaceRoot, additionalWritableRoots)) {
    return !hasSensitiveTargetInRoots([target], workspaceRoot, additionalWritableRoots, {
      allowWorkspaceEnvRead: true,
    });
  }
  const realTarget = resolveRealPath(target, workspaceRoot);
  if (!realTarget) return false;
  const opts = toProtectedRootOptions(stateDirOrOptions);
  if (isSessionContextPath(realTarget, opts?.stateDir)) {
    return isWithinAdditionalReadRoots(target, workspaceRoot, additionalReadRoots, opts);
  }
  return !isProtectedExternalReadPath(realTarget, opts);
}
