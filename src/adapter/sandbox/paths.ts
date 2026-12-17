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

/** Checks whether a single path segment names a sensitive config, repo-admin, or credential entry. */
export function isSensitivePathSegment(segment: string): boolean {
  const lower = segment.toLowerCase();
  return (
    SENSITIVE_PATH_SEGMENTS.has(lower) ||
    lower === '.env' ||
    (lower.startsWith('.env.') && lower !== '.env.example' && lower !== '.env.sample' && lower !== '.env.template')
  );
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

/** Protected AGY account storage roots across default DSH home, custom DSH_HOME, stateDir, and env overrides. */
export function agyAccountRoots(stateDir?: string, hostHome = os.homedir()): string[] {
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
  if (customAccounts) {
    roots.push(path.dirname(path.resolve(customAccounts)));
  }
  return [...new Set(roots.map(dir => path.resolve(dir)))];
}

/** Protected agent credential storage roots (both managed Codex accounts and per-agent isolated homes). */
export function codexAccountRoots(stateDir?: string, hostHome = os.homedir()): string[] {
  return [...new Set([
    ...managedCodexAccountRoots(stateDir, hostHome),
    ...isolatedHomesRoots(stateDir, hostHome),
  ])];
}

// Reservations, disabled identities and unfinished removals all have entries.
// Never infer emptiness from the enabled account list or from a failed read.
export function codexStoreInUse(root: string): boolean {
  const st = lstatSync(root, { throwIfNoEntry: false });
  if (!st) return false;
  if (!st.isDirectory()) return true;
  const dir = opendirSync(root, { bufferSize: 1 });
  try {
    return dir.readSync() !== null;
  } finally {
    dir.closeSync();
  }
}
