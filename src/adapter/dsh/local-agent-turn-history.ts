import type { LocalAgentRunTelemetry, WorktreeAgentMerge } from '../../core/local-agent-runs.ts';
import type { LocalPendingQuestion, LocalTaskReport, LocalTurnReceipt } from '../../core/local-turn-receipt.ts';
import type { MemoryCandidate } from '../../core/memory-candidates.ts';
import type { LocalAgentRunEvidence } from '../../core/agent-adapter.ts';
import type { SessionStorage } from '../../core/agent-sessions.ts';
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export interface StoredTurn extends LocalAgentTurnResult {
  /** Private checkpoint for recovery and the owner-only telemetry endpoint. */
  telemetry?: LocalAgentRunTelemetry;
}

export interface LocalAgentTurnResult {
  agentMerge?: WorktreeAgentMerge;
  receipt?: LocalTurnReceipt;
  taskReport?: LocalTaskReport;
  memoryCandidates?: MemoryCandidate[];
  pendingQuestion?: LocalPendingQuestion;
  callId?: string;
  evidence?: LocalAgentRunEvidence;
  runId: string;
  turn: number;
  status: 'completed' | 'failed' | 'killed';
  response?: string;
  routeSummary?: string;
  accountId?: string;
  error?: string;
  persistenceWarning?: string;
}

// The run index contains only these small references, never raw CLI output.
export type TurnReference = Pick<LocalAgentTurnResult, 'turn' | 'status' | 'agentMerge' | 'receipt' | 'pendingQuestion' | 'callId' | 'persistenceWarning'>;
const MAX_RETAINED_TURNS = 32;

const ensuredDirs = new Set<string>();

export function writePrivateJson(path: string, data: unknown): number {
  const dir = dirname(path);
  if (!ensuredDirs.has(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    ensuredDirs.add(dir);
  }
  const temp = `${path}.${randomUUID()}.tmp`;
  const serialized = JSON.stringify(data);
  try {
    try {
      writeFileSync(temp, serialized, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(temp, serialized, { flag: 'wx', mode: 0o600 });
      } else {
        throw err;
      }
    }
    renameSync(temp, path);
    return Buffer.byteLength(serialized);
  } catch (err) {
    ensuredDirs.delete(dir);
    try { rmSync(temp, { force: true }); } catch { /* ignore cleanup error */ }
    throw err;
  }
}

export async function writePrivateJsonAsync(path: string, data: unknown, current?: () => boolean): Promise<number> {
  const dir = dirname(path);
  if (!ensuredDirs.has(dir)) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    ensuredDirs.add(dir);
  }
  const temp = `${path}.${randomUUID()}.tmp`;
  const serialized = JSON.stringify(data);
  try {
    try {
      await writeFile(temp, serialized, { flag: 'wx', mode: 0o600 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(temp, serialized, { flag: 'wx', mode: 0o600 });
      } else {
        throw err;
      }
    }
    // A synchronous session edit can supersede a streaming flush during staging.
    // Keep the version check and the manifest rename in the same event-loop turn.
    if (!current) await rename(temp, path);
    else if (current()) renameSync(temp, path);
    else { await rm(temp, { force: true }); return 0; }
    return Buffer.byteLength(serialized);
  } catch (err) {
    ensuredDirs.delete(dir);
    try { await rm(temp, { force: true }); } catch { /* ignore cleanup error */ }
    throw err;
  }
}

export function persistenceWarning(message: string, error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return `${message}${code ? ` (${code})` : ''}.`;
}

// Legacy/imported run ids are not necessarily safe path components.
function turnDirectory(storagePath: string, runId: string) {
  return join(storagePath + '.turns', createHash('sha256').update(runId).digest('hex'));
}

function fileBytes(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  return stat?.isFile() ? stat.size : 0;
}

export function readTurnBytes(storagePath: string, runId: string): number {
  const dir = turnDirectory(storagePath, runId);
  try {
    if (!lstatSync(dirname(dir), { throwIfNoEntry: false })?.isDirectory() ||
        !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return 0;
    return readdirSync(dir).reduce((bytes, name) => bytes + fileBytes(join(dir, name)), 0);
  } catch (err) {
    console.warn(persistenceWarning('Could not measure saved turns', err));
    return 0;
  }
}

export function discardTurns(storagePath: string, runId: string): boolean {
  return removeTurnDirectory(turnDirectory(storagePath, runId));
}

function removeTurnDirectory(dir: string): boolean {
  try {
    if (!lstatSync(dirname(dir), { throwIfNoEntry: false })?.isDirectory() ||
        !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
    rmSync(dir, { recursive: true, force: true });
    ensuredDirs.delete(dir);
    return true;
  } catch (err) {
    console.warn(persistenceWarning('Could not remove expired turn data', err));
    return false;
  }
}

// Freeze owned JSON once so even nested metadata can be shared across page reads.
function freezeStored<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeStored(child);
  }
  return value;
}

/** Full answers are written once and read on demand, independently of UI snapshots. */
export class LocalAgentTurnHistory {
  private readonly runId: string;
  private readonly dir: string | undefined;
  private readonly storage: SessionStorage | undefined;
  private readonly refs = new Map<number, TurnReference>();
  // Used only without a backing store or if a write failed.
  private readonly volatile = new Map<number, StoredTurn>();
  // Paging sequentially through one answer must not parse its JSON for every page.
  private readonly expired = new Set<number>();
  private cached: StoredTurn | undefined;

  constructor(runId: string, storagePath?: string, refs?: TurnReference[], storage?: SessionStorage) {
    this.runId = runId;
    this.dir = storagePath ? turnDirectory(storagePath, runId) : undefined;
    this.storage = storage;
    if (Array.isArray(refs)) {
      for (const ref of refs.slice(-MAX_RETAINED_TURNS)) {
        if (!ref || !Number.isSafeInteger(ref.turn) || ref.turn < 1 ||
            (ref.status !== 'completed' && ref.status !== 'failed' && ref.status !== 'killed')) continue;
        this.refs.set(ref.turn, {
          turn: ref.turn, status: ref.status, ...(ref.agentMerge && { agentMerge: freezeStored(structuredClone(ref.agentMerge)) }),
          ...(ref.receipt ? { receipt: ref.receipt } : {}),
          ...(ref.pendingQuestion ? { pendingQuestion: freezeStored(structuredClone(ref.pendingQuestion)) } : {}),
          ...(ref.callId ? { callId: ref.callId } : {}),
          ...(typeof ref.persistenceWarning === 'string' ? { persistenceWarning: ref.persistenceWarning } : {}),
        });
      }
    }
  }

  recordMerge(receipt: WorktreeAgentMerge) {
    const ref = this.refs.get(receipt.turn);
    if (ref) ref.agentMerge = freezeStored(structuredClone(receipt));
  }

  latestCompleted(maxTurn: number) {
    let latest = 0;
    for (const { turn, status } of this.refs.values()) {
      if (status === 'completed' && turn <= maxTurn && turn > latest) latest = turn;
    }
    return latest || undefined;
  }

  index(): TurnReference[] { return [...this.refs.values()]; }

  // A crash can leave the atomic turn file committed while the run index still
  // says "running". Only reconcile the exact admitted turn, never guess from logs.
  recoverCommitted(turn: number): StoredTurn | undefined {
    if (!this.dir) return undefined;
    try {
      const result = this.readFile(turn);
      this.remember({ turn, status: result.status, ...(result.receipt ? { receipt: result.receipt } : {}),
        ...(result.pendingQuestion ? { pendingQuestion: result.pendingQuestion } : {}),
        ...(result.callId ? { callId: result.callId } : {}) });
      return result;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(persistenceWarning('Cannot recover the turn result', err));
      return undefined;
    }
  }

  private readFile(turn: number): StoredTurn {
    const data = JSON.parse(readFileSync(join(this.dir!, `${turn}.json`), 'utf8')) as StoredTurn;
    if (data?.runId !== this.runId || data.turn !== turn || !['completed', 'failed', 'killed'].includes(data.status) ||
        (data.response !== undefined && typeof data.response !== 'string') ||
        (data.error !== undefined && typeof data.error !== 'string')) throw new Error('Invalid turn result');
    return { runId: this.runId, turn, status: data.status,
      ...(data.agentMerge?.rootReview && data.agentMerge.turn === turn ? { agentMerge: data.agentMerge } : {}),
      ...(data.telemetry ? { telemetry: data.telemetry } : {}),
      ...(data.callId ? { callId: data.callId } : {}),
      ...(data.taskReport ? { taskReport: data.taskReport } : {}),
      ...(data.memoryCandidates ? { memoryCandidates: data.memoryCandidates } : {}),
      ...(data.pendingQuestion ? { pendingQuestion: data.pendingQuestion } : {}),
      ...(data.receipt ? { receipt: data.receipt } : {}),
      ...(data.evidence ? { evidence: data.evidence } : {}),
      ...(typeof data.routeSummary === 'string' ? { routeSummary: data.routeSummary } : {}),
      ...(typeof data.accountId === 'string' ? { accountId: data.accountId } : {}),
      ...(data.response !== undefined ? { response: data.response } : {}), ...(data.error !== undefined ? { error: data.error } : {}) };
  }

  private write(result: StoredTurn) {
    const path = join(this.dir!, `${result.turn}.json`);
    const previous = fileBytes(path);
    const bytes = writePrivateJson(path, result);
    if (this.storage) this.storage.turnsBytes += bytes - previous;
  }

  save(result: StoredTurn): StoredTurn {
    const { turn, status } = result;
    const ref: TurnReference = { turn, status, ...(result.agentMerge && { agentMerge: freezeStored(structuredClone(result.agentMerge)) }),
      ...(result.receipt ? { receipt: result.receipt } : {}),
      ...(result.pendingQuestion ? { pendingQuestion: freezeStored(structuredClone(result.pendingQuestion)) } : {}),
      ...(result.callId ? { callId: result.callId } : {}) };
    if (this.dir) {
      try {
        this.write(result);
      } catch (err) {
        ref.persistenceWarning = persistenceWarning('Could not persist the full turn result', err);
        console.warn(ref.persistenceWarning);
      }
    }
    const saved = { ...result, ...ref };
    if (!this.dir || ref.persistenceWarning) {
      // Only metadata needs an owned copy. The unbounded answer and error are strings.
      const { response: _response, error: _error, ...metadata } = saved;
      this.volatile.set(turn, freezeStored({ ...saved, ...structuredClone(metadata) }));
    }
    this.remember(ref);
    return structuredClone(saved);
  }

  private remember(ref: TurnReference): void {
    this.refs.set(ref.turn, ref);
    if (this.refs.size > MAX_RETAINED_TURNS) {
      const oldest = this.refs.keys().next().value!;
      this.refs.delete(oldest);
      this.volatile.delete(oldest);
      if (this.cached?.turn === oldest) this.cached = undefined;
      if (this.dir) this.expired.add(oldest);
    }
  }

  hasPendingWrites(): boolean { return !!this.dir && this.volatile.size > 0; }

  retryPendingWrites(): boolean {
    if (!this.dir) return false;
    let changed = false;
    for (const [turn, saved] of this.volatile) {
      const { persistenceWarning: _warning, ...result } = saved;
      try { this.write(result); }
      catch { continue; } // The original warning and full in-memory answer remain available.
      this.volatile.delete(turn);
      delete this.refs.get(turn)!.persistenceWarning;
      changed = true;
    }
    return changed;
  }

  // Until publication, the previous index may still reference these bodies.
  discardExpired(): void {
    if (this.dir) for (const turn of this.expired) {
      const path = join(this.dir, `${turn}.json`);
      try {
        const bytes = fileBytes(path);
        rmSync(path, { force: true });
        if (this.storage) this.storage.turnsBytes -= bytes;
      } catch (err) { console.warn(persistenceWarning('Could not remove expired turn data', err)); }
    }
    this.expired.clear();
  }

  discard(): void {
    if (this.dir && removeTurnDirectory(this.dir) && this.storage) this.storage.turnsBytes = 0;
  }

  get(turn: number): Readonly<StoredTurn> | undefined {
    const ref = this.refs.get(turn);
    if (!ref) return undefined;
    const withMerge = (data: StoredTurn) => ref.agentMerge ? { ...data, agentMerge: ref.agentMerge } : data;
    const inMemory = this.volatile.get(turn) ?? (this.cached?.turn === turn ? this.cached : undefined);
    if (inMemory) return withMerge(inMemory);
    const metadata = () => ({ runId: this.runId, ...structuredClone(ref) });
    if (!this.dir) return metadata();
    try {
      const data = this.readFile(turn);
      if (data.status !== ref.status) throw new Error('Turn status does not match index');
      // A retried body can reach disk just before its warning is cleared in the index.
      if (ref.persistenceWarning && (data.callId !== ref.callId || data.receipt?.source !== ref.receipt?.source))
        return metadata();
      this.cached = freezeStored(data);
      return withMerge(this.cached);
    } catch (err) {
      if (ref.persistenceWarning) return metadata();
      return { ...metadata(), persistenceWarning: persistenceWarning('Could not read the saved turn result', err) };
    }
  }
}
