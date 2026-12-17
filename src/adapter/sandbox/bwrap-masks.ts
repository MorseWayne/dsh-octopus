import { chmodSync, closeSync, constants, lstatSync, openSync, readdirSync, statSync, type Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ISOLATED_HOMES_DIRNAME,
  resolveActiveIsolatedAgent,
  siblingIsolatedAgentRoots,
} from './agent-homes.ts';
import {
  agyAccountRoots,
  canonicalIfExists,
  codexAccountRoots,
  codexStoreInUse,
  isSensitivePathSegment,
  isSubpath,
  isWithinDirectory,
  sessionContextRoots,
} from './paths.ts';
import type { DelegatedBwrapMaskOptions } from './types.ts';

const HOST_MASKED_DIRS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  path.join('.config', 'gh'),
  '.codex',
  path.join('.local', 'share', 'opencode'),
  '.gemini',
  '.claude',
] as const;

const HOST_MASKED_FILES = [
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
] as const;

const WORKSPACE_SCAN_SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.next', 'target', 'vendor']);
const MAX_WORKSPACE_MASK_DEPTH = 4;
const MAX_WORKSPACE_MASK_ENTRIES = 4_000;

const SYSTEM_BWRAP = '/usr/bin/bwrap';

/** Detects `bwrap ... --tmpfs /tmp ... -- <cmd>` where host `/tmp` is shadowed by a fresh tmpfs. */
export function hasPrivateTmpMount(argv: readonly string[] | undefined, hostTmpRoot: string): boolean {
  if (!argv?.length || path.basename(argv[0] ?? '') !== 'bwrap') return false;
  const resolvedHostTmp = path.resolve(hostTmpRoot);
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') break;
    if (arg === '--tmpfs' && i + 1 < argv.length) {
      const mountTarget = path.resolve(argv[++i]!);
      if (
        mountTarget === resolvedHostTmp ||
        resolvedHostTmp.startsWith(mountTarget === path.sep ? path.sep : mountTarget + path.sep)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function isSystemBwrapCommand(argv: readonly string[]): boolean {
  return (
    argv[0] === 'bwrap' ||
    argv[0] === SYSTEM_BWRAP ||
    (argv[0] === '/bin/bwrap' && canonicalIfExists(argv[0]) === SYSTEM_BWRAP)
  );
}

/** Verifies `/usr/bin/bwrap` is a root-owned system binary so an account's PATH cannot shadow it. */
export function trustedBwrap(): string {
  if (process.platform !== 'linux') throw new Error('Linux bwrap required for managed account isolation');
  for (const file of ['/', '/usr', '/usr/bin', SYSTEM_BWRAP]) {
    const st = lstatSync(file);
    if (
      st.uid !== 0 ||
      (st.mode & 0o022) ||
      (file === SYSTEM_BWRAP
        ? !st.isFile() || (st.mode & 0o6000) || !(st.mode & 0o001)
        : !st.isDirectory())
    ) {
      throw new Error('Untrusted system bwrap');
    }
  }
  return SYSTEM_BWRAP;
}

let cachedEmptyMaskFile: string | undefined;

/**
 * Returns a host-owned 0-byte read-only regular file used to shadow sensitive single files
 * (such as `.profile` or `.env*`) inside Linux `bwrap`.
 * Using a regular file instead of `/dev/null` avoids `EACCES` on `MS_NODEV` bind mounts.
 */
function emptyMaskFile(): string {
  const uid = process.getuid?.();
  if (cachedEmptyMaskFile) {
    const st = lstatSync(cachedEmptyMaskFile, { throwIfNoEntry: false });
    if (st && st.isFile() && !st.isSymbolicLink() && st.size === 0 && (uid === undefined || st.uid === uid)) {
      return cachedEmptyMaskFile;
    }
    cachedEmptyMaskFile = undefined;
  }
  const candidate = path.join(os.tmpdir(), `octopus-bwrap-empty-${uid ?? 'u'}`);
  try {
    const existing = lstatSync(candidate, { throwIfNoEntry: false });
    if (existing && existing.isFile() && !existing.isSymbolicLink() && existing.size === 0 && (uid === undefined || existing.uid === uid)) {
      cachedEmptyMaskFile = canonicalIfExists(candidate) ?? candidate;
      return cachedEmptyMaskFile;
    }
    if (!existing) {
      const fd = openSync(candidate, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o444);
      closeSync(fd);
      try { chmodSync(candidate, 0o444); } catch { /* best-effort */ }
      cachedEmptyMaskFile = canonicalIfExists(candidate) ?? candidate;
      return cachedEmptyMaskFile;
    }
  } catch { /* fall back to /dev/null if tmpdir cannot host a regular mask file */ }
  return '/dev/null';
}

/**
 * Masks an account container directory (`--tmpfs <container>`) while re-exposing only the active
 * account subtree (read-only by default, plus any explicitly requested writable roots inside it)
 * before remounting the outer container read-only. Avoids sibling directory enumeration TOCTOU
 * and prevents leaking sibling account IDs.
 */
function pushScopedContainerMask(
  args: string[],
  containerDir: string,
  activeRoot: string,
  writableRoots: readonly string[],
  readRoots: readonly string[],
): void {
  const activeWritable = writableRoots.some(w => w === activeRoot || isSubpath(activeRoot, w));
  args.push('--tmpfs', containerDir);
  args.push(activeWritable ? '--bind' : '--ro-bind', activeRoot, activeRoot);
  if (!activeWritable) {
    for (const w of writableRoots) {
      if (isSubpath(w, activeRoot)) {
        args.push('--bind', w, w);
      }
    }
  }
  for (const r of readRoots) {
    if (isSubpath(r, containerDir) && !isWithinDirectory(r, activeRoot)) {
      args.push('--ro-bind', r, r);
    }
  }
  args.push('--remount-ro', containerDir);
}

/** Masks private session storage so sibling agents cannot read credentials. */
export function codexAccountMasks(options: DelegatedBwrapMaskOptions): string[] {
  const writable = (options.additionalWritableRoots ?? [])
    .map(canonicalIfExists)
    .filter((p): p is string => p !== null);
  const readable = (options.additionalReadRoots ?? [])
    .map(canonicalIfExists)
    .filter((p): p is string => p !== null);
  const visible = [
    options.workspaceRoot,
    options.activeAccountHome,
    options.executablePath,
    ...writable,
    ...readable,
  ]
    .map(canonicalIfExists)
    .filter((p): p is string => p !== null);
  const tmp = canonicalIfExists(options.privateTmpRoot);
  const masks: string[] = [];
  const masked = new Set<string>();
  for (const root of codexAccountRoots(options.stateDir, options.hostHome)) {
    const isIsolatedRoot = path.basename(root) === ISOLATED_HOMES_DIRNAME;
    if (isIsolatedRoot ? !lstatSync(root, { throwIfNoEntry: false })?.isDirectory() : !codexStoreInUse(root)) continue;
    const store = canonicalIfExists(root);
    if (!store || masked.has(store)) continue;
    const active = canonicalIfExists(options.activeAccountHome);
    const activeLayout = isIsolatedRoot ? resolveActiveIsolatedAgent(store, active) : undefined;
    if (activeLayout) {
      // Allow any path under the active isolated agent's own root (data, config, cache, etc.);
      // only reject paths that cross into another agent's isolated root or the container itself.
      if (visible.some(p => !isWithinDirectory(p, activeLayout.root) && isWithinDirectory(p, store))) {
        throw new Error('Agent launch path overlaps isolated storage');
      }
      for (const sibling of siblingIsolatedAgentRoots(store, activeLayout.agent)) {
        if (lstatSync(sibling, { throwIfNoEntry: false }) &&
            !(tmp && isSubpath(sibling, tmp) && !visible.some(p => isSubpath(p, tmp) && isSubpath(sibling, p)))) {
          const realSibling = canonicalIfExists(sibling);
          if (realSibling) masks.push('--tmpfs', realSibling, '--remount-ro', realSibling);
        }
      }
      masked.add(store);
      continue;
    }
    if (!isIsolatedRoot && active && isSubpath(active, store)) {
      // Active managed Codex account under `<stateDir>/codex-accounts/<id>/...`:
      // ensure no other visible path crosses into sibling managed accounts or the container itself,
      // then shadow the whole `codex-accounts` container and re-expose only the active home.
      const rel = path.relative(store, active);
      const firstSegment = rel.split(path.sep)[0];
      const activeAccountDir = firstSegment ? path.join(store, firstSegment) : undefined;
      if (!activeAccountDir || visible.some(p => !isWithinDirectory(p, activeAccountDir) && isWithinDirectory(p, store))) {
        throw new Error('Agent launch path overlaps protected Codex account storage');
      }
      if (!(tmp && isSubpath(store, tmp) && !visible.some(p => isSubpath(p, tmp) && isWithinDirectory(store, p)))) {
        pushScopedContainerMask(masks, store, active, writable, readable);
      }
      masked.add(store);
      continue;
    }
    if (visible.some(p => p === store || isSubpath(p, store))) {
      throw new Error('Agent launch path overlaps protected Codex account storage');
    }
    if (tmp && isSubpath(store, tmp) && !visible.some(p => isSubpath(p, tmp) && isSubpath(store, p))) {
      continue;
    }
    masks.push('--tmpfs', store, '--remount-ro', store);
    masked.add(store);
  }
  return masks;
}

/**
 * Augments a bwrap argv so protected Codex account stores remain masked.
 * In `danger-full-access` mode, never force a bwrap wrapper around an unconfined launch.
 */
export function maskCodexAccounts(
  argv: string[],
  command: string[],
  options: DelegatedBwrapMaskOptions,
  delegated: boolean,
): string[] {
  if (!delegated && options.mode === 'danger-full-access') return argv;
  const masks = codexAccountMasks(options);
  if (!masks.length) return argv;
  const separator = argv.indexOf('--');
  if (separator < 1 || !isSystemBwrapCommand(argv)) {
    return argv;
  }
  try {
    return [trustedBwrap(), ...argv.slice(1, separator), ...masks, ...argv.slice(separator)];
  } catch {
    return argv;
  }
}

/**
 * Builds Linux bubblewrap mount arguments that hide host credential stores, sibling managed accounts,
 * and workspace sensitive files (such as `.env*`) inside the mount namespace, while remounting
 * workspace `.git` entries read-only in `workspace-write` mode.
 */
export function buildDelegatedBwrapMaskArgs(options: DelegatedBwrapMaskOptions): string[] {
  const keepVisible = [
    options.workspaceRoot,
    options.activeAccountHome,
    options.executablePath,
    ...(options.additionalWritableRoots ?? []),
    ...(options.additionalReadRoots ?? []),
  ]
    .map(canonicalIfExists)
    .filter((entry): entry is string => entry !== null);

  const realPrivateTmp = canonicalIfExists(options.privateTmpRoot);
  const mountedUnderTmp = [options.workspaceRoot, ...(options.additionalWritableRoots ?? [])]
    .map(canonicalIfExists)
    .filter((entry): entry is string => entry !== null);

  const blocksKeepVisible = (realTarget: string) =>
    keepVisible.some(root => realTarget === root || isSubpath(root, realTarget));

  const hiddenByPrivateTmp = (realTarget: string) =>
    Boolean(
      realPrivateTmp &&
        isSubpath(realTarget, realPrivateTmp) &&
        !mountedUnderTmp.some(root => realTarget === root || isSubpath(realTarget, root)),
    );

  const args = codexAccountMasks(options);
  const seen = new Set(args.filter(arg => path.isAbsolute(arg)));

  const canMount = (targetPath: string): { realPath: string; stats: Stats } | null => {
    const realPath = canonicalIfExists(targetPath);
    if (!realPath || seen.has(realPath) || blocksKeepVisible(realPath) || hiddenByPrivateTmp(realPath)) {
      return null;
    }
    try {
      return { realPath, stats: statSync(realPath) };
    } catch {
      return null;
    }
  };

  const maskEntry = (targetPath: string, expectedKind?: 'dir' | 'file') => {
    const resolved = canMount(targetPath);
    if (!resolved) return;
    const isDir = resolved.stats.isDirectory();
    if (expectedKind === 'dir' && !isDir) return;
    if (expectedKind === 'file' && isDir) return;
    seen.add(resolved.realPath);
    if (isDir) args.push('--tmpfs', resolved.realPath, '--remount-ro', resolved.realPath);
    else args.push('--ro-bind', emptyMaskFile(), resolved.realPath);
  };

  const protectReadOnly = (targetPath: string) => {
    const resolved = canMount(targetPath);
    if (!resolved) return;
    seen.add(resolved.realPath);
    args.push('--ro-bind', resolved.realPath, resolved.realPath);
  };

  const realActiveAccount = canonicalIfExists(options.activeAccountHome);
  const realWritableRoots = (options.additionalWritableRoots ?? [])
    .map(canonicalIfExists)
    .filter((entry): entry is string => entry !== null);
  const realReadRoots = (options.additionalReadRoots ?? [])
    .map(canonicalIfExists)
    .filter((entry): entry is string => entry !== null);

  const maskAgyRoot = (agyRoot: string) => {
    const realRoot = canonicalIfExists(agyRoot);
    if (!realRoot || seen.has(realRoot) || hiddenByPrivateTmp(realRoot)) return;
    try {
      if (!statSync(realRoot).isDirectory()) return;
    } catch {
      return;
    }
    // Non-AGY launches (or launches whose active account is outside this AGY root) mask the entire
    // AGY directory atomically so sibling account IDs and concurrent pending logins are never visible.
    if (!blocksKeepVisible(realRoot)) {
      seen.add(realRoot);
      args.push('--tmpfs', realRoot, '--remount-ro', realRoot);
      return;
    }
    try {
      for (const entry of readdirSync(realRoot, { withFileTypes: true })) {
        const entryPath = path.join(realRoot, entry.name);
        if (entry.name === 'accounts') {
          const accountsDir = canonicalIfExists(entryPath);
          if (!accountsDir || seen.has(accountsDir) || hiddenByPrivateTmp(accountsDir)) continue;
          if (realActiveAccount && isSubpath(realActiveAccount, accountsDir) &&
              !keepVisible.some(p => isWithinDirectory(p, accountsDir) && !isWithinDirectory(p, realActiveAccount))) {
            seen.add(accountsDir);
            pushScopedContainerMask(args, accountsDir, realActiveAccount, realWritableRoots, realReadRoots);
          } else {
            try {
              for (const acct of readdirSync(accountsDir, { withFileTypes: true })) {
                maskEntry(path.join(accountsDir, acct.name));
              }
            } catch { /* ignore unreadable accounts directory */ }
          }
          continue;
        }
        if (!entry.isDirectory()) maskEntry(entryPath, 'file');
      }
    } catch { /* ignore missing host agy-acp directory */ }
  };

  const hostHome = canonicalIfExists(options.hostHome ?? os.homedir());
  if (hostHome) {
    for (const rel of HOST_MASKED_DIRS) maskEntry(path.join(hostHome, rel), 'dir');
    for (const rel of HOST_MASKED_FILES) maskEntry(path.join(hostHome, rel), 'file');
  }
  if (process.env.XDG_DATA_HOME) maskEntry(path.join(process.env.XDG_DATA_HOME, 'opencode'), 'dir');
  const agyRoots = new Set(agyAccountRoots(options.stateDir, hostHome ?? os.homedir()));
  if (realActiveAccount && path.basename(path.dirname(realActiveAccount)) === 'accounts') {
    agyRoots.add(path.dirname(path.dirname(realActiveAccount)));
  }
  for (const agyRoot of agyRoots) {
    maskAgyRoot(agyRoot);
  }

  // Isolate `<stateDir>/session-context` atomically so sibling sessions' briefs and run projections
  // cannot be enumerated or read; re-expose only this session's mounted read-only directory (if any).
  const nonReadVisible = [
    options.workspaceRoot,
    options.activeAccountHome,
    options.executablePath,
    ...(options.additionalWritableRoots ?? []),
  ]
    .map(canonicalIfExists)
    .filter((entry): entry is string => entry !== null);
  for (const ctxRoot of sessionContextRoots(options.stateDir, hostHome ?? os.homedir())) {
    const realCtxRoot = canonicalIfExists(ctxRoot);
    if (!realCtxRoot || seen.has(realCtxRoot) || hiddenByPrivateTmp(realCtxRoot)) continue;
    try {
      if (!statSync(realCtxRoot).isDirectory()) continue;
    } catch {
      continue;
    }
    if (nonReadVisible.some(p => p === realCtxRoot || isSubpath(p, realCtxRoot) || isSubpath(realCtxRoot, p))) {
      continue;
    }
    const mountedSessionDirs = realReadRoots.filter(r => isSubpath(r, realCtxRoot));
    seen.add(realCtxRoot);
    if (mountedSessionDirs.length === 0) {
      args.push('--tmpfs', realCtxRoot, '--remount-ro', realCtxRoot);
    } else {
      args.push('--tmpfs', realCtxRoot);
      for (const dir of mountedSessionDirs) {
        args.push('--ro-bind', dir, dir);
      }
      args.push('--remount-ro', realCtxRoot);
    }
  }

  const realWorkspace = canonicalIfExists(options.workspaceRoot);
  if (realWorkspace) {
    if (options.mode === 'workspace-write') {
      protectReadOnly(path.join(realWorkspace, '.git'));
    }
    if (options.maskWorkspaceEnv !== false) {
      let remaining = MAX_WORKSPACE_MASK_ENTRIES;
      const scanWorkspace = (dir: string, depth: number) => {
        if (depth > MAX_WORKSPACE_MASK_DEPTH || remaining <= 0) return;
        let entries;
        try {
          entries = readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (--remaining < 0) return;
          const fullPath = path.join(dir, entry.name);
          if (entry.name === '.git') {
            if (options.mode === 'workspace-write') protectReadOnly(fullPath);
            continue;
          }
          if (isSensitivePathSegment(entry.name)) {
            maskEntry(fullPath);
            continue;
          }
          if (entry.isDirectory() && !entry.isSymbolicLink() && !WORKSPACE_SCAN_SKIP_DIRS.has(entry.name)) {
            scanWorkspace(fullPath, depth + 1);
          }
        }
      };
      scanWorkspace(realWorkspace, 0);
    }
  }

  return args;
}
