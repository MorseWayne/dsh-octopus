import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function nativeDatabaseBytes(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64 * 1024 * 1024) throw new Error('Invalid native session database');
    return await file.readFile();
  } finally { await file.close(); }
}

export async function stageNativeState(temp: string, directory: string, resume: boolean) {
  const name = 'opencode.db', data = join(temp, 'native-data'), saved = join(directory, name);
  await mkdir(data, { mode: 0o700 });
  const staged = join(data, name);
  if (resume) await writeFile(staged, await nativeDatabaseBytes(saved), { flag: 'wx', mode: 0o600 });
  return { data, async commit(signal: AbortSignal, check: () => void) {
    // SQLite may leave a WAL after process teardown. Inspect each possible input
    // before opening the private database with the host library.
    for (const path of [staged, ...['-wal', '-shm', '-journal'].map(suffix => staged + suffix)]) {
      const st = await lstat(path).catch((error: NodeJS.ErrnoException) => {
        if (path !== staged && error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (st && (!st.isFile() || st.nlink !== 1 || st.size > 64 * 1024 * 1024))
        throw new Error('Invalid native session database component');
    }
    const { DatabaseSync } = await import('node:sqlite');
    const sqlite = new DatabaseSync(staged, { allowExtension: false });
    try {
      sqlite.exec('PRAGMA trusted_schema=OFF');
      if (sqlite.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0)
        throw new Error('Native session database is busy');
    } finally { sqlite.close(); }
    const pending = saved + '.native-tmp';
    await writeFile(pending, await nativeDatabaseBytes(staged), { flag: 'wx', mode: 0o600 });
    try {
      signal.throwIfAborted();
      check();
      await rename(pending, saved);
    } finally { await rm(pending, { force: true }); }
  } };
}
