import type { NativeDescriptor } from './native-cleanup.ts';
import type { SessionBinding } from './session-binding.ts';
import type { RunDelivery } from './local-agent-delivery.ts';
import { sessionSummary, type SessionStorage, type SessionSummary } from '../../core/agent-sessions.ts';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { LocalAgentRunSnapshot } from '../../core/local-agent-runs.ts';
import { discardTurns, persistenceWarning, readTurnBytes, writePrivateJson, writePrivateJsonAsync, type TurnReference } from './local-agent-turn-history.ts';

export interface StoredRun {
  binding?: SessionBinding;
  ownerDeleted?: boolean;
  delivery?: RunDelivery;
  snapshot: LocalAgentRunSnapshot;
  turnIndex?: TurnReference[] | undefined;
}

interface LegacyIndex {
  version: 1 | 2;
  runs: LocalAgentRunSnapshot[];
  turnIndex?: Record<string, TurnReference[]>;
}

// A deletion can intentionally leave Git resources behind. This index only
// protects/discovers those resources. It cannot grant access to a repository.
export type RetainedResource = { repoRoot: string; path: string; branch: string };
export type NativeOperation = {
  id: string; descriptor: NativeDescriptor; action: 'archive' | 'delete'; owner?: string; bindingKey?: string;
};
interface Manifest {
  pendingNative?: NativeOperation[];
  retained?: RetainedResource[];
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
  readonly pendingNative = new Map<string, NativeOperation>();
  readonly retained = new Map<string, RetainedResource>();
  incomplete = false;
  private readonly sizes = new Map<string, SessionStorage>();
  private files = new Map<string, string>();
  private writeVersion = 0;

  constructor(path: string) {
    this.path = path;
    this.dir = path + '.runs';
  }

  // The live history and store share this entry. Polling never touches disk.
  storage(runId: string): SessionStorage {
    let size = this.sizes.get(runId);
    if (!size) {
      size = { runBytes: 0, turnsBytes: 0 };
      this.sizes.set(runId, size);
    }
    return size;
  }

  private checkDirectory(): void {
    // Never stage files or clean up generations through a redirected detail directory.
    const info = lstatSync(this.dir, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new Error('Invalid run detail directory');
  }

  private async checkDirectoryAsync(): Promise<void> {
    try {
      const info = await lstat(this.dir);
      if (!info.isDirectory()) throw new Error('Invalid run detail directory');
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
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
      for (const run of index.runs) {
        if (typeof run?.runId === 'string') this.storage(run.runId).turnsBytes = readTurnBytes(this.path, run.runId);
      }
      return { version: index.version, runs: index.runs.map(snapshot => ({
        snapshot, turnIndex: index.version === 2 ? index.turnIndex?.[snapshot?.runId] : undefined,
      })) };
    }
    if (index.version !== 3) throw new Error('Unsupported run index version');
    for (const operation of index.pendingNative ?? []) {
      const d = operation?.descriptor;
      if (!d || typeof operation.id !== 'string' || !shardName.test(operation.id + '.json') ||
          !['archive', 'delete'].includes(operation.action) || !/^lar-[a-f0-9]{12}$/.test(d.runId) ||
          (d.agent !== 'codex' && d.agent !== 'agy') || typeof d.threadId !== 'string' ||
          !['shared', 'isolated'].includes(d.nativeStorage) ||
          (d.cwd !== undefined && typeof d.cwd !== 'string') || (d.accountId !== undefined && typeof d.accountId !== 'string'))
        throw new Error('Invalid native receipt');
      this.pendingNative.set(operation.id, operation);
    }
    if (index.retained !== undefined) {
      if (!Array.isArray(index.retained)) throw new Error('Invalid retention index');
      for (const item of index.retained) {
        if (!item || ![item.path, item.repoRoot, item.branch].every(field => typeof field === 'string' && field))
          throw new Error('Invalid retained resource');
        this.retained.set(item.path, { path: item.path, repoRoot: item.repoRoot, branch: item.branch });
      }
    }
    this.checkDirectory();
    const runs: StoredRun[] = [];
    const referenced = new Set<string>();
    for (const { runId, file, savedSession } of index.runs) {
      if (typeof runId !== 'string' || !runId || typeof file !== 'string' || !shardName.test(file) ||
          this.files.has(runId) || referenced.has(file))
        throw new Error('Invalid run manifest entry');
      referenced.add(file);
      this.files.set(runId, file);
      const cold = savedSession && savedSession.runId === runId && typeof savedSession.title === 'string';
      const size = this.storage(runId);
      if (cold && (!savedSession.branch || (savedSession.worktreeStatus && savedSession.worktreePath)) && typeof savedSession.runBytes === 'number' && typeof savedSession.turnsBytes === 'number' &&
          Number.isSafeInteger(savedSession.runBytes) && savedSession.runBytes > 0 &&
          Number.isSafeInteger(savedSession.turnsBytes) && savedSession.turnsBytes >= 0) {
        size.runBytes = savedSession.runBytes;
        size.turnsBytes = savedSession.turnsBytes;
        this.saved.set(runId, { ...savedSession, storageBytes: size.runBytes + size.turnsBytes });
        continue;
      }
      // Older v3 manifests lack sizes or checkout metadata. Backfill once, preserving the cold
      // reference even when its detail file is temporarily unavailable.
      size.turnsBytes = readTurnBytes(this.path, runId);
      try {
        const path = join(this.dir, file);
        const stat = lstatSync(path);
        if (!stat.isFile()) throw new Error('Invalid run detail file');
        size.runBytes = stat.size;
        const run: StoredRun = JSON.parse(readFileSync(path, 'utf8'));
        if (run?.snapshot?.runId !== runId) throw new Error('Invalid run detail');
        if (cold) this.saved.set(runId, { ...sessionSummary(run.snapshot, size),
          ...(run.ownerDeleted && { ownerState: 'owner_deleted' as const }) });
        else runs.push(run);
      } catch (err) {
        if (!cold) this.incomplete = true;
        // Keep its reference on future commits. Other runs remain accessible.
        if (cold) this.saved.set(runId, { ...savedSession, ...size, storageBytes: size.runBytes + size.turnsBytes });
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
    if (run?.snapshot?.runId !== runId ||
        (run.snapshot.nativeStorage ?? 'shared') !== (this.saved.get(runId)?.nativeStorage ?? 'shared'))
      throw new Error('Invalid saved session');
    return run;
  }

  commit(dirty: Set<string>, getRun: (id: string) => StoredRun | undefined,
    saveSession: boolean | 'preserve' = false, keep: RetainedResource[] = []): Map<string, number> {
    this.writeVersion++;
    this.checkDirectory();
    const next = new Map(this.files);
    const saved = new Map(this.saved);
    const retained = new Map(this.retained);
    for (const item of keep) retained.set(item.path, item);
    const staged: string[] = [];
    const sizes = new Map<string, number>();
    try {
      for (const id of dirty) {
        const run = getRun(id);
        saved.delete(id);
        if (!run) { next.delete(id); continue; }
        const file = randomUUID() + '.json';
        const runBytes = writePrivateJson(join(this.dir, file), run);
        staged.push(file);
        sizes.set(id, runBytes);
        if (saveSession === true || (saveSession === 'preserve' && this.saved.has(id)))
          saved.set(id, { ...sessionSummary(run.snapshot, { ...this.storage(id), runBytes }),
            ...(run.ownerDeleted && { ownerState: 'owner_deleted' as const }) });
        next.set(id, file);
      }
      const manifest: Manifest = { version: 3,
        ...(this.pendingNative.size && { pendingNative: [...this.pendingNative.values()] }),
        ...(retained.size && { retained: [...retained.values()] }), runs: Array.from(next, ([runId, file]) => {
        const savedSession = saved.get(runId);
        return { runId, file, ...(savedSession && { savedSession }) };
      }) };
      writePrivateJson(this.path, manifest);
    } catch (err) {
      for (const name of staged) this.remove(name);
      throw err;
    }
    for (const item of keep) this.retained.set(item.path, item);
    const freedBytes = new Map<string, number>();
    for (const id of dirty) {
      const previous = this.files.get(id);
      const removed = previous && this.remove(previous);
      const size = this.storage(id);
      if (next.has(id)) size.runBytes = sizes.get(id)!;
      else {
        const turnsRemoved = discardTurns(this.path, id);
        freedBytes.set(id, (removed ? size.runBytes : 0) + (turnsRemoved ? size.turnsBytes : 0));
        this.sizes.delete(id);
      }
    }
    this.files = next;
    for (const id of dirty) {
      const row = saved.get(id);
      if (row) this.saved.set(id, row);
      else this.saved.delete(id);
    }
    return freedBytes;
  }

  /**
   * Non-blocking persistence for routine streaming flushes. Snapshots inputs before I/O
   * and aborts safely if a synchronous `commit()` supersedes this generation mid-flight.
   */
  async commitAsync(
    dirty: Set<string>,
    getRun: (id: string) => StoredRun | undefined,
    saveSession = false,
  ): Promise<{ superseded: boolean; cleanup?: Promise<void[]> }> {
    const startVersion = this.writeVersion;
    const captured: Array<[string, StoredRun | undefined]> = [];
    for (const id of dirty) captured.push([id, getRun(id)]);

    await this.checkDirectoryAsync();
    if (this.writeVersion !== startVersion) return { superseded: true };

    const stagedFiles = new Map<string, string>();
    const sizes = new Map<string, number>();
    const stagedList: string[] = [];
    try {
      await Promise.all(captured.map(async ([id, run]) => {
        if (!run) return;
        const file = randomUUID() + '.json';
        stagedList.push(file);
        sizes.set(id, await writePrivateJsonAsync(join(this.dir, file), run));
        stagedFiles.set(id, file);
      }));

      if (this.writeVersion !== startVersion) {
        await Promise.all(stagedList.map(name => this.removeAsync(name)));
        return { superseded: true };
      }

      const next = new Map(this.files);
      const saved = new Map(this.saved);
      for (const [id, run] of captured) {
        if (run && saveSession) saved.set(id, { ...sessionSummary(run.snapshot, { ...this.storage(id), runBytes: sizes.get(id)! }),
          ...(run.ownerDeleted && { ownerState: 'owner_deleted' as const }) });
        else saved.delete(id);
        if (!run) { next.delete(id); continue; }
        next.set(id, stagedFiles.get(id)!);
      }

      const manifest: Manifest = { version: 3,
        ...(this.pendingNative.size && { pendingNative: [...this.pendingNative.values()] }),
        ...(this.retained.size && { retained: [...this.retained.values()] }), runs: Array.from(next, ([runId, file]) => {
        const savedSession = saved.get(runId);
        return { runId, file, ...(savedSession && { savedSession }) };
      }) };

      await writePrivateJsonAsync(this.path, manifest, () => this.writeVersion === startVersion);
      if (this.writeVersion !== startVersion) {
        await Promise.all(stagedList.map(name => this.removeAsync(name)));
        return { superseded: true };
      }

      const previousFiles: string[] = [];
      for (const [id] of captured) {
        const previous = this.files.get(id);
        if (previous) previousFiles.push(previous);
      }
      this.files = next;
      for (const [id] of captured) {
        if (next.has(id)) this.storage(id).runBytes = sizes.get(id)!;
        else {
          discardTurns(this.path, id);
          this.sizes.delete(id);
        }
        const row = saved.get(id);
        if (row) this.saved.set(id, row);
        else this.saved.delete(id);
      }
      this.writeVersion++;
      // The manifest is committed. Let the tracker clear its in-flight dirty
      // flags before yielding for unlink, or a sync flush rewrites this generation.
      return { superseded: false, cleanup: Promise.all(previousFiles.map(name => this.removeAsync(name))) };
    } catch (err) {
      await Promise.all(stagedList.map(name => this.removeAsync(name)));
      throw err;
    }
  }

  private remove(name: string): boolean {
    try { rmSync(join(this.dir, name)); return true; }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
        console.warn(persistenceWarning('Could not remove expired run detail', err));
      return false;
    }
  }

  private async removeAsync(name: string): Promise<void> {
    try { await rm(join(this.dir, name), { force: true }); }
    catch (err) { console.warn(persistenceWarning('Could not remove expired run detail', err)); }
  }
}
