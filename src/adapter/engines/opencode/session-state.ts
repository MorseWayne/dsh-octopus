import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { OpenCodeFailure } from '../../../core/opencode.ts';

export function sessionDirectory(root: string, owner: string, run: string) {
  return join(root, createHash('sha256').update(JSON.stringify([owner, run])).digest('hex'));
}

export function sessionLease(SQLite: typeof DatabaseSync, directory: string, existing = false) {
  const path = join(directory, 'lease.sqlite');
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const file = lstatSync(path + suffix, { throwIfNoEntry: false });
    if (file ? !file.isFile() || file.nlink !== 1 || file.uid !== process.getuid?.() : existing && !suffix)
      throw new OpenCodeFailure('opencode_session_mismatch');
  }
  const db = new SQLite(path);
  try { db.exec('BEGIN IMMEDIATE'); }
  catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) throw new OpenCodeFailure('opencode_busy');
    throw error;
  }
  return db;
}

export interface ForkSource {
  run: string;
  owner: string;
  turn: number;
  thread: string;
  cwd: string;
  dev: string;
  ino: string;
  model: string;
  answerHash: string;
}

// Capture the exact generation presented for approval. Recheck under the
// source lease and at the final ACP write, including changes made by other hosts.
export function sourceGeneration(root: string, source: ForkSource) {
  const directory = sessionDirectory(root, source.owner, source.run);
  const mismatch = (): never => { throw new OpenCodeFailure('opencode_session_mismatch'); };
  try {
    const stamp = (path: string, dir = false, optional = false) => {
      const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!st) return optional ? '-' : mismatch();
      if (Number(st.uid) !== process.getuid?.() ||
          (dir ? !st.isDirectory() || (st.mode & 0o077n) : !st.isFile() || st.nlink !== 1n)) mismatch();
      return [st.dev, st.ino, ...(dir ? [] : [st.size, st.ctimeNs, st.mtimeNs])].join('/');
    };
    const meta = join(directory, 'session.json');
    const db = join(directory, 'db', 'opencode.db');
    const generation = [stamp(root, true), stamp(directory, true), stamp(join(directory, 'db'), true),
      stamp(meta), stamp(join(directory, 'lease.sqlite')), stamp(db), stamp(db + '-wal', false, true),
      stamp(db + '-shm', false, true)];
    if (lstatSync(db + '-journal', { throwIfNoEntry: false })) mismatch();
    const fd = openSync(meta, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1 || st.size > 16384) mismatch();
      const binding = JSON.parse(readFileSync(fd, 'utf8'));
      if (binding.accountId !== undefined || binding.run !== source.run || binding.owner !== source.owner ||
          binding.thread !== source.thread || binding.cwd !== source.cwd || binding.dev !== source.dev ||
          binding.ino !== source.ino) mismatch();
    } finally { closeSync(fd); }
    return generation.join(':');
  } catch { return mismatch(); }
}
