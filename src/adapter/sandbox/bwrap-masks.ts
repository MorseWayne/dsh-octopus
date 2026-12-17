import { execFile } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync, statSync, type Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  ISOLATED_HOMES_DIRNAME,
  isolatedHomesContainer,
  resolveActiveIsolatedAgent,
  siblingIsolatedAgentRoots,
} from './agent-homes.ts';
import {
  canonicalIfExists,
  codexAccountRoots,
  codexStoreInUse,
  isSensitivePathSegment,
  isSubpath,
  isWithinDirectory,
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
const ISOLATION_ARGS = [
  '--unshare-user',
  '--disable-userns',
  '--cap-drop',
  'ALL',
  '--unshare-pid',
  '--proc',
  '/proc',
  '--die-with-parent',
];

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

export async function probeCodexIsolation(signal?: AbortSignal): Promise<void> {
  await promisify(execFile)(
    trustedBwrap(),
    ['--ro-bind', '/', '/', ...ISOLATION_ARGS, '--tmpfs', '/tmp', '--remount-ro', '/tmp', '--', '/usr/bin/true'],
    { cwd: '/', env: {}, timeout: 3000, ...(signal ? { signal } : {}), maxBuffer: 4096 },
  );
}

/** Codex applies its own write policy inside the app server. Hide inactive
 * storage from that server and all its children on a best-effort basis on Linux. */
export function maskCodexTurn(command: string, args: string[], stateDir?: string, isolated = false) {
  if (!stateDir || process.platform !== 'linux') return { command, args };
  const root = isolatedHomesContainer(path.resolve(stateDir));
  const targets = isolated ? siblingIsolatedAgentRoots(root, 'codex') : [root];
  const maskArgs: string[] = [];
  for (const target of targets) {
    if (!lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) continue;
    const realTarget = canonicalIfExists(target);
    if (realTarget) maskArgs.push('--tmpfs', realTarget, '--remount-ro', realTarget);
  }
  if (!maskArgs.length) return { command, args };
  try {
    return {
      command: trustedBwrap(),
      args: ['--bind', '/', '/', '--unshare-pid', '--proc', '/proc', '--die-with-parent',
        ...maskArgs, '--', command, ...args],
    };
  } catch {
    return { command, args };
  }
}

/** Masks private session storage so sibling agents cannot read credentials. */
export function codexAccountMasks(options: DelegatedBwrapMaskOptions): string[] {
  const visible = [
    options.workspaceRoot,
    options.activeAccountHome,
    options.executablePath,
    ...(options.additionalWritableRoots ?? []),
    ...(options.additionalReadRoots ?? []),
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
    else args.push('--ro-bind', '/dev/null', resolved.realPath);
  };

  const protectReadOnly = (targetPath: string) => {
    const resolved = canMount(targetPath);
    if (!resolved) return;
    seen.add(resolved.realPath);
    args.push('--ro-bind', resolved.realPath, resolved.realPath);
  };

  const maskAgyRoot = (agyRoot: string) => {
    try {
      for (const entry of readdirSync(agyRoot, { withFileTypes: true })) {
        const entryPath = path.join(agyRoot, entry.name);
        if (entry.name === 'accounts') {
          try {
            for (const acct of readdirSync(entryPath, { withFileTypes: true })) {
              maskEntry(path.join(entryPath, acct.name));
            }
          } catch { /* ignore unreadable accounts directory */ }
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
    maskAgyRoot(path.join(hostHome, '.dsh', 'agy-acp'));
    maskAgyRoot(path.join(hostHome, '.dsh', 'storages', 'octopus', 'agy-acp'));
  }
  if (process.env.XDG_DATA_HOME) maskEntry(path.join(process.env.XDG_DATA_HOME, 'opencode'), 'dir');
  const customDshHome = canonicalIfExists(process.env.DSH_HOME?.trim());
  if (customDshHome) {
    maskAgyRoot(path.join(customDshHome, 'agy-acp'));
    maskAgyRoot(path.join(customDshHome, 'storages', 'octopus', 'agy-acp'));
  }
  const realActiveAccount = canonicalIfExists(options.activeAccountHome);
  if (realActiveAccount && path.basename(path.dirname(realActiveAccount)) === 'accounts') {
    maskAgyRoot(path.dirname(path.dirname(realActiveAccount)));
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
