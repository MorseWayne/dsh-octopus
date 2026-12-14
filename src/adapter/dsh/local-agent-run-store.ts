import { sessionSummary, type SessionSummary } from '../../core/agent-sessions.ts';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { LocalAgentRunSnapshot } from '../../core/local-agent-runs.ts';
import { persistenceWarning, writePrivateJson, type TurnReference } from './local-agent-turn-history.ts';

interface StoredRun {
  snapshot: LocalAgentRunSnapshot;
  turnIndex?: TurnReference[] | undefined;
}

interface LegacyIndex {
  version: 1 | 2;
  runs: LocalAgentRunSnapshot[];
  turnIndex?: Record<string, TurnReference[]>;
}

interface Manifest {
  version: 3;
  runs: { runId: string; file: string; savedSession?: SessionSummary }[];
}

// Only the writer chooses filenames. Imported run IDs are opaque map keys.
const shardName = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/;

/** Read one legacy binding without loading the tracker or cleaning saved state. */
export function readStoredRunSnapshot(path: string, runId: string): LocalAgentRunSnapshot | undefined {
  function read<T>(file: string): T {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.uid !== process.getuid?.() || st.nlink !== 1 || (st.mode & 0o077) ||
          st.size > 32 * 1024 * 1024 || realpathSync.native('/proc/self/fd/' + fd) !== file)
        throw new Error('Invalid saved run file');
      return JSON.parse(readFileSync(fd, 'utf8')) as T;
    } finally { closeSync(fd); }
  }
  const index = read<LegacyIndex | Manifest>(path);
  if (index.version === 1 || index.version === 2) return index.runs.find(row => row.runId === runId);
  if (index.version !== 3) throw new Error('Unsupported run index version');
  const row = index.runs.find(row => row.runId === runId);
  if (!row) return undefined;
  if (!shardName.test(row.file)) throw new Error('Invalid saved run filename');
  const dir = path + '.runs';
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077)) throw new Error('Invalid saved run directory');
  return read<StoredRun>(join(dir, row.file)).snapshot;
}

export class LocalAgentRunStore {
  private readonly path: string;
  private readonly dir: string;
  // Cold sessions keep their existing private shards. The manifest is the
  // atomic commit point for both eviction and loading a session on demand.
  readonly saved = new Map<string, SessionSummary>();
  private files = new Map<string, string>();

  constructor(path: string) {
    this.path = path;
    this.dir = path + '.runs';
  }

  private checkDirectory(): void {
    // Never stage files or clean up generations through a redirected detail directory.
    const info = lstatSync(this.dir, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new Error('Invalid run detail directory');
  }

  load(): { version: 1 | 2 | 3; runs: StoredRun[] } {
    let raw: string;
    try { raw = readFileSync(this.path, 'utf8'); }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 3, runs: [] };
      throw err;
    }
    const index: LegacyIndex | Manifest = JSON.parse(raw);
    if (!Array.isArray(index?.runs)) throw new Error('Invalid run index');
    if (index.version === 1 || index.version === 2) {
      return { version: index.version, runs: index.runs.map(snapshot => ({
        snapshot, turnIndex: index.version === 2 ? index.turnIndex?.[snapshot?.runId] : undefined,
      })) };
    }
    if (index.version !== 3) throw new Error('Unsupported run index version');
    this.checkDirectory();
    const runs: StoredRun[] = [];
    const referenced = new Set<string>();
    for (const { runId, file, savedSession } of index.runs) {
      if (typeof runId !== 'string' || !runId || typeof file !== 'string' || !shardName.test(file) ||
          this.files.has(runId) || referenced.has(file))
        throw new Error('Invalid run manifest entry');
      referenced.add(file);
      this.files.set(runId, file);
      if (savedSession && savedSession.runId === runId && typeof savedSession.title === 'string') {
        this.saved.set(runId, savedSession);
        continue;
      }
      try {
        const path = join(this.dir, file);
        if (!lstatSync(path).isFile()) throw new Error('Invalid run detail file');
        const run: StoredRun = JSON.parse(readFileSync(path, 'utf8'));
        if (run?.snapshot?.runId !== runId) throw new Error('Invalid run detail');
        runs.push(run);
      } catch (err) {
        // Keep its reference on future commits. Other runs remain accessible.
        console.warn(persistenceWarning('Could not load a saved run', err));
      }
    }
    // A stopped process may leave a staged shard or a superseded generation.
    try {
      for (const name of readdirSync(this.dir)) {
        if (shardName.test(name) && !referenced.has(name)) this.remove(name);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(persistenceWarning('Could not list saved run files', err));
    }
    return { version: 3, runs };
  }

  readSession(runId: string): StoredRun | undefined {
    if (!this.saved.has(runId)) return;
    this.checkDirectory();
    const path = join(this.dir, this.files.get(runId)!);
    if (!lstatSync(path).isFile()) throw new Error('Invalid run detail file');
    const run: StoredRun = JSON.parse(readFileSync(path, 'utf8'));
    if (run?.snapshot?.runId !== runId) throw new Error('Invalid saved session');
    return run;
  }

  commit(dirty: Set<string>, getRun: (id: string) => StoredRun | undefined, saveSession = false): void {
    this.checkDirectory();
    const next = new Map(this.files);
    const saved = new Map(this.saved);
    const staged: string[] = [];
    try {
      for (const id of dirty) {
        const run = getRun(id);
        if (run && saveSession) saved.set(id, sessionSummary(run.snapshot));
        else saved.delete(id);
        if (!run) { next.delete(id); continue; }
        const file = randomUUID() + '.json';
        writePrivateJson(join(this.dir, file), run);
        staged.push(file);
        next.set(id, file);
      }
      const manifest: Manifest = { version: 3, runs: Array.from(next, ([runId, file]) => {
        const savedSession = saved.get(runId);
        return { runId, file, ...(savedSession && { savedSession }) };
      }) };
      writePrivateJson(this.path, manifest);
    } catch (err) {
      for (const name of staged) this.remove(name);
      throw err;
    }
    for (const id of dirty) {
      const previous = this.files.get(id);
      if (previous) this.remove(previous);
    }
    this.files = next;
    for (const id of dirty) {
      const row = saved.get(id);
      if (row) this.saved.set(id, row);
      else this.saved.delete(id);
    }
  }

  private remove(name: string): void {
    try { rmSync(join(this.dir, name), { force: true }); }
    catch (err) { console.warn(persistenceWarning('Could not remove expired run detail', err)); }
  }
}
