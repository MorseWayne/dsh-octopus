import { lstatSync, opendirSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SENSITIVE_PATH_SEGMENTS = new Set([
  '.git',
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
]);

/** Checks whether a single path segment names a workspace `.env*` file (excluding `.env.example`/`.sample`/`.template`). */
export function isWorkspaceEnvSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return (
    lower === '.env' ||
    (lower.startsWith('.env.') && lower !== '.env.example' && lower !== '.env.sample' && lower !== '.env.template')
  );
}

/** Checks whether a single path segment names a sensitive config, repo-admin, or credential entry. */
export function isSensitivePathSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return SENSITIVE_PATH_SEGMENTS.has(lower) || isWorkspaceEnvSegment(segment);
}

export function canonicalIfExists(target: string | undefined): string | null {
  if (!target) return null;
  try {
    return realpathSync.native(target);
  } catch {
    return null;
  }
}

export function isSubpath(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '' && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

export function isWithinDirectory(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

export interface ProtectedRootOptions {
  readonly stateDir?: string | undefined;
  readonly hostHome?: string | undefined;
  readonly agyStorageDir?: string | undefined;
  readonly accountHomes?: readonly (string | undefined)[] | undefined;
  /** True when the owning DSH session explicitly grants `danger-full-access`. */
  readonly hostFullAccess?: boolean | undefined;
}

function octopusStateDirs(stateDir?: string, hostHome = os.homedir()): string[] {
  const custom = process.env.DSH_HOME?.trim();
  const states = [path.join(hostHome, '.dsh', 'storages', 'octopus')];
  if (custom) states.push(path.join(custom, 'storages', 'octopus'));
  if (stateDir) states.push(stateDir);
  return [...new Set(states.map(dir => path.resolve(dir)))];
}

export function managedCodexAccountRoots(stateDir?: string, hostHome = os.homedir()): string[] {
  return octopusStateDirs(stateDir, hostHome).map(dir => path.resolve(dir, 'codex-accounts'));
}

export function isolatedHomesRoots(stateDir?: string, hostHome = os.homedir()): string[] {
  return octopusStateDirs(stateDir, hostHome).map(dir => path.resolve(dir, 'isolated-homes'));
}

/** Session-scoped shared brief and run projection roots (`<stateDir>/session-context`). */
export function sessionContextRoots(stateDir?: string, hostHome = os.homedir()): string[] {
  return octopusStateDirs(stateDir, hostHome).map(dir => path.resolve(dir, 'session-context'));
}

/** Protected AGY account storage roots across default DSH home, custom DSH_HOME, stateDir, agyStorageDir, and env overrides. */
export function agyAccountRoots(stateDir?: string, hostHome = os.homedir(), agyStorageDir?: string): string[] {
  const customDsh = process.env.DSH_HOME?.trim();
  const customAccounts = process.env.DSH_AGY_ACP_ACCOUNTS_PATH?.trim();
  const roots = [
    path.join(hostHome, '.dsh', 'agy-acp'),
    path.join(hostHome, '.dsh', 'storages', 'octopus', 'agy-acp'),
  ];
  if (customDsh) {
    roots.push(path.join(customDsh, 'agy-acp'), path.join(customDsh, 'storages', 'octopus', 'agy-acp'));
  }
  if (stateDir) {
    roots.push(path.join(stateDir, 'agy-acp'));
  }
  if (agyStorageDir?.trim()) {
    roots.push(agyStorageDir.trim());
  }
  if (customAccounts) {
    const resolvedAccountsFile = path.resolve(customAccounts);
    roots.push(path.dirname(resolvedAccountsFile));
  }
  return [...new Set(roots.map(dir => path.resolve(dir)))];
}

/** Private storage roots for managed Codex accounts, isolated homes and persistent ACP state. */
export function codexAccountRoots(stateDir?: string, hostHome = os.homedir()): string[] {
  return [...new Set([
    ...managedCodexAccountRoots(stateDir, hostHome),
    ...isolatedHomesRoots(stateDir, hostHome),
    ...octopusStateDirs(stateDir, hostHome).map(dir => path.resolve(dir, 'acp-agents')),
  ])];
}

export const HOST_CREDENTIAL_DIR_RELS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  path.join('.config', 'gh'),
] as const;

export const HOST_CREDENTIAL_FILE_RELS = [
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

/** Host-level standard system/cloud credential directories beneath the user's HOME. */
export function hostCredentialDirs(hostHome = os.homedir()): string[] {
  const dirs: string[] = [];
  if (hostHome) {
    for (const rel of HOST_CREDENTIAL_DIR_RELS) {
      dirs.push(path.join(hostHome, rel));
    }
  }
  return [...new Set(dirs.map(dir => path.resolve(dir)))];
}

/**
 * Exact internal runtime container directories (`~/.dsh`, `$DSH_HOME`, `<stateDir>`, etc.) that must never
 * be used directly as a workspace root, while still permitting specific managed children such as
 * `<stateDir>/worktrees/<id>` or `~/.dsh/skills/<name>`.
 */
export function exactProtectedContainerDirs(options?: ProtectedRootOptions): string[] {
  const hostHome = options?.hostHome ?? os.homedir();
  const customDsh = process.env.DSH_HOME?.trim();
  const containers: string[] = [];
  if (hostHome) {
    const dsh = path.join(hostHome, '.dsh');
    containers.push(dsh, path.join(dsh, 'storages'), path.join(dsh, 'storages', 'octopus'));
  }
  if (customDsh) {
    containers.push(customDsh, path.join(customDsh, 'storages'), path.join(customDsh, 'storages', 'octopus'));
  }
  if (options?.stateDir?.trim()) {
    containers.push(options.stateDir.trim());
  }
  return [...new Set(containers.map(dir => path.resolve(dir)))];
}

/**
 * Unified set of protected credential, account, and internal session-context subtree roots across
 * default/custom DSH_HOME, stateDir, agyAcp.storageDir, active/known account HOMEs, Codex/isolated stores,
 * session-context, and host credential directories. Never infers arbitrary grandparent directories.
 */
export function protectedSubtreeRoots(options?: ProtectedRootOptions): string[] {
  const hostHome = options?.hostHome ?? os.homedir();
  const roots: string[] = [
    ...codexAccountRoots(options?.stateDir, hostHome),
    ...agyAccountRoots(options?.stateDir, hostHome, options?.agyStorageDir),
    ...sessionContextRoots(options?.stateDir, hostHome),
    ...hostCredentialDirs(hostHome),
  ];
  for (const rawAccountHome of options?.accountHomes ?? []) {
    const trimmed = rawAccountHome?.trim();
    if (!trimmed) continue;
    roots.push(path.resolve(trimmed));
  }
  return [...new Set(roots.map(dir => path.resolve(dir)))];
}

function entryExistsFailClosed(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

/**
 * Checks whether a protected storage directory exists and contains any entries (or is a non-directory /
 * unreadable entry, failing closed). Distinguishes real populated stores from empty/uncreated config candidates.
 */
export function storeRootInUse(root: string): boolean {
  let st;
  try {
    st = lstatSync(root);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
  if (!st.isDirectory()) return true;
  try {
    const dir = opendirSync(root, { bufferSize: 1 });
    try {
      return dir.readSync() !== null;
    } finally {
      dir.closeSync();
    }
  } catch {
    return true;
  }
}

/**
 * Protected subtree roots that actually contain sensitive/runtime data on disk (or fail closed when
 * unreadable). Used to identify broad ancestor roots without misclassifying ordinary projects that merely
 * hold an empty config-candidate directory.
 */
export function activeProtectedSubtreeRoots(
  options?: ProtectedRootOptions,
  includeSessionContext = true,
): string[] {
  const hostHome = options?.hostHome ?? os.homedir();
  const active: string[] = [];
  for (const root of [
    ...codexAccountRoots(options?.stateDir, hostHome),
    ...agyAccountRoots(options?.stateDir, hostHome, options?.agyStorageDir),
    ...(includeSessionContext ? sessionContextRoots(options?.stateDir, hostHome) : []),
  ]) {
    if (storeRootInUse(root)) active.push(root);
  }
  for (const dir of hostCredentialDirs(hostHome)) {
    if (entryExistsFailClosed(dir)) active.push(dir);
  }
  for (const rawAccountHome of options?.accountHomes ?? []) {
    const trimmed = rawAccountHome?.trim();
    if (!trimmed) continue;
    const resolved = path.resolve(trimmed);
    if (entryExistsFailClosed(resolved)) active.push(resolved);
  }
  const customAccountsFile = process.env.DSH_AGY_ACP_ACCOUNTS_PATH?.trim();
  if (customAccountsFile) {
    const resolvedFile = path.resolve(customAccountsFile);
    if (entryExistsFailClosed(resolvedFile)) active.push(resolvedFile);
  }
  return [...new Set(active.map(dir => path.resolve(dir)))];
}

// Reservations, disabled identities and unfinished removals all have entries.
// Never infer emptiness from the enabled account list or from a failed read.
export function codexStoreInUse(root: string): boolean {
  return storeRootInUse(root);
}
