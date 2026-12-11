import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs';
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
  runs: { runId: string; file: string }[];
}

// Only the writer chooses filenames. Imported run IDs are opaque map keys.
const shardName = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/;

export class LocalAgentRunStore {
  private readonly path: string;
  private readonly dir: string;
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
    for (const { runId, file } of index.runs) {
      if (typeof runId !== 'string' || !runId || typeof file !== 'string' || !shardName.test(file) ||
          this.files.has(runId) || referenced.has(file))
        throw new Error('Invalid run manifest entry');
      referenced.add(file);
      this.files.set(runId, file);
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

  commit(dirty: Set<string>, getRun: (id: string) => StoredRun | undefined): void {
    this.checkDirectory();
    const next = new Map(this.files);
    const staged: string[] = [];
    try {
      for (const id of dirty) {
        const run = getRun(id);
        if (!run) { next.delete(id); continue; }
        const file = randomUUID() + '.json';
        writePrivateJson(join(this.dir, file), run);
        staged.push(file);
        next.set(id, file);
      }
      const manifest: Manifest = { version: 3, runs: Array.from(next, ([runId, file]) => ({ runId, file })) };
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
  }

  private remove(name: string): void {
    try { rmSync(join(this.dir, name), { force: true }); }
    catch (err) { console.warn(persistenceWarning('Could not remove expired run detail', err)); }
  }
}
