import { chmodSync, lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { isWithinDirectory } from './paths.ts';
import { resolveRealPath } from './path-policy.ts';

export class StorageOverlap extends Error {}

// A fresh home is deliberately empty of credentials. Never seed it from the interactive login.
export function isolatedHome(stateDir: string | undefined, agent: 'codex' | 'opencode', workspace?: string) {
  if (!stateDir || !isAbsolute(stateDir))
    throw new Error('Invalid isolated storage root');
  const resolvedState = resolve(stateDir);
  if (!lstatSync(resolvedState, { throwIfNoEntry: false })) {
    mkdirSync(resolvedState, { recursive: true, mode: 0o700 });
  }
  const canonicalState = resolveRealPath(resolvedState);
  if (!canonicalState) throw new Error('Invalid isolated storage root');
  const root = join(canonicalState, 'isolated-homes');
  const parts = agent === 'codex' ? ['codex'] : ['opencode', 'data', 'opencode'];
  const shared = agent === 'codex' ? process.env.CODEX_HOME || join(homedir(), '.codex')
    : join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode');
  for (const target of [shared, workspace]) {
    if (!target) continue;
    const real = resolveRealPath(target);
    if (!real) continue;
    // Refuse placing the isolated store inside shared storage, or putting a workspace inside the isolated store.
    if (target === shared && (isWithinDirectory(root, real) || isWithinDirectory(real, root)))
      throw new StorageOverlap('Isolated storage overlaps shared storage');
    if (target === workspace && (isWithinDirectory(real, root) || isWithinDirectory(root, real)))
      throw new StorageOverlap('Isolated storage overlaps workspace');
  }
  let dir = canonicalState;
  for (const part of ['isolated-homes', ...parts]) {
    dir = join(dir, part);
    const existing = lstatSync(dir, { throwIfNoEntry: false });
    if (!existing) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      try { chmodSync(dir, 0o700); } catch { /* best-effort permission tightening */ }
    } else if (!existing.isDirectory() || existing.isSymbolicLink()) {
      throw new Error('Unsafe isolated directory');
    } else if (process.getuid && existing.uid !== process.getuid()) {
      throw new Error('Unsafe isolated directory');
    } else if ((existing.mode & 0o777) !== 0o700) {
      try { chmodSync(dir, 0o700); } catch { throw new Error('Unsafe isolated directory'); }
    }
    const st = lstatSync(dir);
    if (!st.isDirectory() || realpathSync.native(dir) !== dir) throw new Error('Unsafe isolated directory');
  }
  for (const file of agent === 'codex' ? ['auth.json'] : ['opencode.db', 'opencode.db-wal', 'opencode.db-shm', 'auth.json']) {
    const st = lstatSync(join(dir, file), { throwIfNoEntry: false });
    if (st && (!st.isFile() || st.nlink !== 1)) throw new Error('Unsafe isolated storage file');
  }
  return dir;
}
