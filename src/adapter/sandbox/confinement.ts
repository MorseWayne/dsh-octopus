import { spawnSync } from 'node:child_process';
import { basename, resolve } from 'node:path';
import {
  buildDelegatedBwrapMaskArgs,
  codexAccountMasks,
  hasPrivateTmpMount,
  isSystemBwrapCommand,
  trustedBwrap,
} from './bwrap-masks.ts';
import { canonicalIfExists, codexAccountRoots, codexStoreInUse, isSubpath } from './paths.ts';
import type {
  AgentConfinement,
  ConfinedLaunch,
  ConfinementBackend,
  ConfinementSpec,
  HostSandboxConfine,
} from './types.ts';
import { buildSafeWorktreeGitBindArgs } from './worktree-git.ts';

function detectBackend(argv: readonly string[]): ConfinementBackend {
  const bin = basename(argv[0] ?? '');
  if (bin === 'bwrap') return 'bwrap';
  if (bin === 'sandbox-exec') return 'seatbelt';
  if (bin.includes('landlock')) return 'landlock';
  return 'windows-acl';
}

let cachedBwrapUsable: boolean | undefined;

function probeStandaloneBwrap(): boolean {
  if (process.platform !== 'linux') return false;
  if (cachedBwrapUsable !== undefined) return cachedBwrapUsable;
  try {
    const bwrap = trustedBwrap();
    const res = spawnSync(
      bwrap,
      ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--tmpfs', '/tmp', '--', '/usr/bin/true'],
      { stdio: 'ignore', timeout: 3000 },
    );
    cachedBwrapUsable = res.status === 0;
  } catch {
    cachedBwrapUsable = false;
  }
  return cachedBwrapUsable;
}

/**
 * Builds a standard Linux `bwrap` base command using `--ro-bind / /` (preserving the full local
 * developer toolchain) when no DSH host `sandbox.confine` service is injected.
 */
export function buildStandaloneBwrapArgv(command: readonly string[], spec: ConfinementSpec): string[] {
  const bwrap = trustedBwrap();
  const args: string[] = [
    bwrap,
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--unshare-pid',
    '--proc',
    '/proc',
    '--die-with-parent',
  ];
  if (spec.network === 'none') {
    args.push('--unshare-net');
  }
  args.push('--tmpfs', '/tmp');
  const realTmp = canonicalIfExists('/tmp') ?? '/tmp';
  const isUnderTmp = (target: string) => target.startsWith(realTmp === '/' ? '/' : `${realTmp}/`);
  const workspace = canonicalIfExists(spec.workspaceRoot) ?? resolve(spec.workspaceRoot);
  if (spec.mode === 'workspace-write') {
    args.push('--bind', workspace, workspace);
  } else if (isUnderTmp(workspace)) {
    args.push('--ro-bind', workspace, workspace);
  }
  for (const extra of spec.engineWritableRoots ?? []) {
    const realExtra = canonicalIfExists(extra);
    if (realExtra && realExtra !== workspace && !isSubpath(realExtra, workspace) && !isSubpath(workspace, realExtra)) {
      args.push('--bind', realExtra, realExtra);
    }
  }
  // Keep read-only paths that happen to live under host /tmp visible inside private /tmp.
  const roUnderTmp = [
    spec.activeAccountHome,
    spec.executablePath,
    ...(spec.additionalReadRoots ?? []),
  ];
  const seenRo = new Set<string>([workspace, ...(spec.engineWritableRoots ?? []).map(p => canonicalIfExists(p) ?? p)]);
  for (const raw of roUnderTmp) {
    if (!raw) continue;
    const real = canonicalIfExists(raw);
    if (real && isUnderTmp(real) && !seenRo.has(real)) {
      seenRo.add(real);
      args.push('--ro-bind', real, real);
    }
  }
  args.push('--', ...command);
  return args;
}

function accountMaskOptions(spec: ConfinementSpec) {
  return {
    workspaceRoot: spec.workspaceRoot,
    mode: spec.mode,
    stateDir: spec.stateDir,
    agyStorageDir: spec.agyStorageDir,
    hostHome: spec.hostHome,
    activeAccountHome: spec.activeAccountHome,
    accountHomes: spec.accountHomes,
    executablePath: spec.executablePath,
    additionalWritableRoots: spec.engineWritableRoots,
    additionalReadRoots: spec.additionalReadRoots,
    ...(spec.hostFullAccess ? { hostFullAccess: true } : {}),
  };
}

/**
 * Augments a Linux `bwrap` argv with private `/tmp` re-binds, credential/sibling-account/`.env*`
 * masks, optional safe worktree Git commit binds (Option A), and `--chdir`.
 */
export function augmentLinuxBwrapArgv(argv: string[], spec: ConfinementSpec): string[] {
  const separator = argv.indexOf('--');
  if (separator < 0) {
    throw new Error('Confined Linux bwrap invocation is missing "--" command separator');
  }

  const realTmp = canonicalIfExists('/tmp') ?? '/tmp';
  const isUnderTmp = (target: string) => target.startsWith(realTmp === '/' ? '/' : `${realTmp}/`);
  const hasTmp = hasPrivateTmpMount(argv, '/tmp');
  const needsReadOnlyTmp =
    spec.mode === 'read-only' && !hasTmp && canonicalIfExists(spec.workspaceRoot) !== realTmp;
  const privateTmp = hasTmp || needsReadOnlyTmp;

  if (spec.mode === 'workspace-write' && !privateTmp) {
    throw new Error('Delegated workspace-write requires Linux bwrap confinement with a private /tmp');
  }

  const extraPrefixArgs: string[] = [];
  if (spec.network === 'none' && !argv.slice(1, separator).includes('--unshare-net')) {
    extraPrefixArgs.push('--unshare-net');
  }

  let baseArgv = argv;
  if (codexAccountRoots(spec.stateDir, spec.hostHome).some(codexStoreInUse)) {
    if (!isSystemBwrapCommand(baseArgv)) throw new Error('Untrusted sandbox isolation command');
    baseArgv = [trustedBwrap(), ...baseArgv.slice(1)];
  }

  const existingBinds = new Set<string>();
  const existingRoBinds = new Set<string>();
  for (let i = 1; i + 2 < separator; i++) {
    if (baseArgv[i] === '--bind' && baseArgv[i + 1] && baseArgv[i + 2]) {
      existingBinds.add(baseArgv[i + 2]!);
    } else if (baseArgv[i] === '--ro-bind' && baseArgv[i + 1] && baseArgv[i + 2]) {
      existingRoBinds.add(baseArgv[i + 2]!);
    }
  }

  if (needsReadOnlyTmp) {
    extraPrefixArgs.push('--tmpfs', '/tmp');
  }

  // Whenever `/tmp` is shadowed by a private tmpfs (whether mounted by host sandbox or standalone bwrap,
  // and in both read-only and workspace-write modes), ensure read-only roots living under host `/tmp`
  // remain visible without overriding already-mounted writable directories.
  if (privateTmp) {
    const writableSet = new Set<string>(existingBinds);
    if (spec.mode === 'workspace-write') {
      const wsReal = canonicalIfExists(spec.workspaceRoot) ?? resolve(spec.workspaceRoot);
      writableSet.add(resolve(spec.workspaceRoot));
      writableSet.add(wsReal);
    }
    for (const extra of spec.engineWritableRoots ?? []) {
      const resolvedExtra = resolve(extra);
      writableSet.add(resolvedExtra);
      const realExtra = canonicalIfExists(resolvedExtra);
      if (realExtra) writableSet.add(realExtra);
    }
    const seenTmp = new Set<string>(existingRoBinds);
    const rootsToKeep = [
      ...(spec.mode === 'read-only' ? [spec.workspaceRoot] : []),
      spec.activeAccountHome,
      spec.executablePath,
      ...(spec.additionalReadRoots ?? []),
    ];
    for (const raw of rootsToKeep) {
      if (!raw) continue;
      const resolved = resolve(raw);
      const real = canonicalIfExists(resolved);
      if (!real) continue;
      for (const mountPoint of [resolved, real]) {
        if (
          isUnderTmp(mountPoint) &&
          !seenTmp.has(mountPoint) &&
          !writableSet.has(mountPoint) &&
          ![...writableSet].some(w => isSubpath(mountPoint, w))
        ) {
          seenTmp.add(mountPoint);
          extraPrefixArgs.push('--ro-bind', real, mountPoint);
        }
      }
    }
  }

  const masks = buildDelegatedBwrapMaskArgs({
    ...accountMaskOptions(spec),
    ...(privateTmp ? { privateTmpRoot: '/tmp' } : {}),
  });

  // Option A (default): allow safe local `git commit` inside linked `octopus/*` worktrees
  // while `<worktree>/.git`, `<main>/.git/config`, `hooks/`, `HEAD`, `index`, `packed-refs`,
  // and `refs/heads/main` remain strictly read-only.
  const gitWritePolicy = spec.gitWritePolicy ?? 'safe-commit';
  const gitBinds =
    spec.mode === 'workspace-write' && gitWritePolicy === 'safe-commit'
      ? buildSafeWorktreeGitBindArgs(spec.workspaceRoot)
      : [];

  if (spec.mode === 'read-only' && spec.engineWritableRoots?.length) {
    const realWs = canonicalIfExists(spec.workspaceRoot) ?? resolve(spec.workspaceRoot);
    for (const extra of spec.engineWritableRoots) {
      const realExtra = canonicalIfExists(extra);
      if (
        realExtra &&
        !existingBinds.has(realExtra) &&
        realExtra !== realWs &&
        !isSubpath(realExtra, realWs) &&
        !isSubpath(realWs, realExtra)
      ) {
        existingBinds.add(realExtra);
        extraPrefixArgs.push('--bind', realExtra, realExtra);
      }
    }
  }

  const chdirArgs =
    spec.mode === 'workspace-write' || needsReadOnlyTmp ? ['--chdir', spec.workspaceRoot] : [];

  return [
    ...baseArgv.slice(0, separator),
    ...extraPrefixArgs,
    ...gitBinds,
    ...masks,
    ...chdirArgs,
    ...baseArgv.slice(separator),
  ];
}

export interface AgentConfinementDeps {
  readonly hostSandbox?: HostSandboxConfine | (() => HostSandboxConfine | undefined) | undefined;
  readonly stateDir?: string | undefined;
  readonly agyStorageDir?: string | undefined;
  readonly accountHomes?: (() => readonly string[]) | readonly string[] | undefined;
}

/**
 * Unified OS-level confinement layer shared by delegated AGY and OpenCode executions.
 * Prefers the DSH host's `sandbox.confine` service (cross-platform: bwrap/landlock/seatbelt/windows-acl)
 * and falls back to standalone Linux `bwrap` (`--ro-bind / /`) when invoked outside a full host.
 */
export function createAgentConfinement(deps: AgentConfinementDeps = {}): AgentConfinement {
  const resolveHostSandbox = () => typeof deps.hostSandbox === 'function' ? deps.hostSandbox() : deps.hostSandbox;
  const resolveAccountHomes = () =>
    typeof deps.accountHomes === 'function' ? deps.accountHomes() : deps.accountHomes;
  return {
    canConfine(): boolean {
      return Boolean(resolveHostSandbox()) || probeStandaloneBwrap();
    },
    async prepare(
      command: readonly string[],
      spec: ConfinementSpec,
      signal?: AbortSignal,
    ): Promise<ConfinedLaunch> {
      const depHomes = resolveAccountHomes() ?? [];
      const mergedHomes = [...new Set([...depHomes, ...(spec.accountHomes ?? [])])];
      const effectiveSpec: ConfinementSpec = {
        ...spec,
        ...(spec.stateDir === undefined && deps.stateDir !== undefined ? { stateDir: deps.stateDir } : {}),
        ...(spec.agyStorageDir === undefined && deps.agyStorageDir !== undefined ? { agyStorageDir: deps.agyStorageDir } : {}),
        ...(mergedHomes.length ? { accountHomes: mergedHomes } : {}),
      };
      let argv: string[];
      let enforcement: 'full' | 'partial' = 'full';

      const hostSandbox = resolveHostSandbox();
      if (hostSandbox) {
        const confined = await hostSandbox.confine(
          command,
          {
            sessionId: effectiveSpec.sessionId,
            mode: effectiveSpec.mode,
            workspaceRoot: effectiveSpec.workspaceRoot,
            ...(effectiveSpec.mode === 'workspace-write' && effectiveSpec.engineWritableRoots?.length
              ? { additionalWritableRoots: effectiveSpec.engineWritableRoots }
              : {}),
          },
          signal,
        );
        if (!confined?.argv?.length || confined.enforcement !== 'full') {
          throw new Error(`Cannot enforce ${effectiveSpec.mode} confinement; refusing unconfined startup`);
        }
        argv = [...confined.argv];
      } else if (process.platform === 'linux') {
        argv = buildStandaloneBwrapArgv(command, effectiveSpec);
      } else {
        throw new Error(`OS confinement unavailable on ${process.platform}; refusing unconfined startup`);
      }

      const backend = detectBackend(argv);
      if (process.platform === 'linux') {
        if (backend !== 'bwrap') {
          throw new Error(`Delegated ${effectiveSpec.mode} confinement requires Linux bwrap for credential masking`);
        }
        argv = augmentLinuxBwrapArgv(argv, effectiveSpec);
      } else {
        // Other backends still need the protected-storage overlap checks, without bwrap mounts.
        codexAccountMasks(accountMaskOptions(effectiveSpec));
      }

      return {
        argv,
        cwd: effectiveSpec.workspaceRoot,
        backend,
        enforcement,
      };
    },
  };
}
