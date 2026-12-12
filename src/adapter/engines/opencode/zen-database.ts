import { constants } from 'node:fs';
import { lstat, mkdtemp, open, rename, rm, statfs, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const databaseName = 'opencode.db';

async function databaseBytes(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await file.stat();
    if (!st.isFile() || st.nlink !== 1 || st.size > 64 * 1024 * 1024) throw new Error('Invalid OpenCode database');
    return await file.readFile();
  } finally { await file.close(); }
}

export async function checkedZenDatabase(path: string, secret: string) {
  const { DatabaseSync } = await import('node:sqlite');
  if (!(await lstat(path)).isFile()) throw new Error('Missing OpenCode database');
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA trusted_schema=OFF');
    if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()?.busy !== 0)
      throw new Error('OpenCode database still busy');
    // A value can span SQLite overflow pages, defeating a raw byte scan.
    for (const row of db.prepare("SELECT name FROM pragma_table_list WHERE schema='main' AND type IN ('table','shadow')").all()) {
      const name = String(row.name).replaceAll('"', '""');
      const statement = db.prepare('SELECT * FROM main."' + name + '"');
      statement.setReadBigInts(true);
      for (const record of statement.iterate()) {
        for (const value of Object.values(record)) {
          if (typeof value === 'string' ? value.includes(secret) : value instanceof Uint8Array && Buffer.from(value).includes(secret))
            throw new Error('Unsafe OpenCode database');
        }
      }
    }
  } finally { db.close(); }
  const bytes = await databaseBytes(path);
  if (!bytes.length || bytes.includes(secret)) throw new Error('Unsafe OpenCode database');
  return bytes;
}

// Never give a credentialed process a writable persistent mount. Discard the
// entire turn on failure, including SQLite journals and any other CLI files.
export async function stageZenDatabase(directory: string, resume: boolean) {
  const root = '/dev/shm';
  const st = await lstat(root);
  if (!st.isDirectory() || st.uid !== 0 || !(st.mode & 0o1000) || (await statfs(root)).type !== 0x01021994)
    throw new Error('OpenCode accounts require a trusted tmpfs');
  const data = await mkdtemp(join(root, 'octo-oc-'));
  const close = () => rm(data, { recursive: true, force: true });
  const staged = join(data, databaseName);
  const saved = join(directory, databaseName);
  try {
    if (resume) await writeFile(staged, await databaseBytes(saved), { flag: 'wx', mode: 0o600 });
    return {
      data, close,
      async commit(secret: string, signal: AbortSignal) {
        const bytes = await checkedZenDatabase(staged, secret);
        signal.throwIfAborted();
        const temp = saved + '.tmp';
        await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' });
        try {
          signal.throwIfAborted();
          await rename(temp, saved);
        } finally { await rm(temp, { force: true }); }
      },
    };
  } catch (error) { await close(); throw error; }
}
