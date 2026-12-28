import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { analyticsRecordFromRun, analyticsRecordFromSummary, type AnalyticsRunRecord } from '../../core/analytics.ts';
import { isLocalAgentRunLive } from '../../core/local-agent-runs.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';
import { persistenceWarning, writePrivateJsonAsync } from './local-agent-turn-history.ts';

export const MAX_ANALYTICS_RUNS = 4000;
const MAX_BYTES = 8 * 1024 * 1024;
const count = z.number().int().nonnegative();
const time = z.number().nonnegative().max(8640000000000000);
const label = z.string().optional();
const recordSchema = z.strictObject({
  runId: z.string().min(1), startedAt: time, finishedAt: time.optional(), updatedAt: time,
  durationMs: z.number().nonnegative(), turns: count,
  phase: z.enum(['selecting', 'reviewing', 'running', 'completed', 'failed', 'killed']),
  agent: z.string(), agentLabel: label, model: label, category: label, accountId: label, project: label,
  projectName: label, readOnly: z.boolean(),
  worktreeOutcome: z.enum(['none', 'active', 'merged', 'discarded', 'handed_off', 'cleaned_empty', 'failed']),
  tokens: z.strictObject({
    input: count, cachedRead: count, cachedWrite: count, output: count, reasoning: count, total: count, reported: z.boolean(),
  }),
});
const ledgerSchema = z.strictObject({ version: z.literal(1), updatedAt: time, runs: z.record(z.string(), z.unknown()) });

function validRecord(value: unknown): value is AnalyticsRunRecord {
  return recordSchema.safeParse(value).success;
}

function readLedger(path: string): unknown {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('Invalid analytics file');
    const buffer = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < buffer.length) {
      const bytes = readSync(fd, buffer, offset, buffer.length - offset, null);
      if (!bytes) throw new Error('Incomplete analytics file');
      offset += bytes;
    }
    return JSON.parse(buffer.toString('utf8'));
  } finally { closeSync(fd); }
}

export class OctopusAnalyticsStore {
  private readonly path: string;
  private readonly records = new Map<string, AnalyticsRunRecord>();
  private unsubscribe: (() => void) | undefined;
  private timer: NodeJS.Timeout | undefined;
  private writing: Promise<void> | undefined;
  private dirty = false;
  private loadFailed = false;

  constructor(stateDir: string) {
    this.path = join(stateDir, 'octopus-analytics.json');
    try {
      const ledger = ledgerSchema.parse(readLedger(this.path));
      for (const [id, record] of Object.entries(ledger.runs)) {
        if (validRecord(record) && record.runId === id) this.records.set(id, record);
      }
      this.trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      // Never replace an unreadable or newer ledger with a partial backfill.
      this.loadFailed = true;
      console.warn(persistenceWarning('Could not load analytics', error));
    }
  }

  backfillFromTracker(tracker: LocalAgentRunTracker): void {
    for (const item of tracker.listSavedSnapshots()) {
      try {
        if ('readOnly' in item) this.upsert(analyticsRecordFromRun(item));
        else if (!this.records.has(item.runId)) this.upsert(analyticsRecordFromSummary(item));
      } catch { /* Ignore malformed legacy metadata without losing other history. */ }
    }
    for (const run of tracker.list(undefined, true)) this.upsert(analyticsRecordFromRun(run));
    this.schedule();
  }

  attachTracker(tracker: LocalAgentRunTracker): void {
    this.unsubscribe?.();
    this.unsubscribe = tracker.subscribe(change => {
      for (const { type, runId } of change.batch ?? [change]) {
        if (type === 'delete') continue;
        const run = tracker.get(runId, false, true);
        if (!run) continue;
        // Hot snapshots supply streaming metrics. Only persist lifecycle transitions.
        if (isLocalAgentRunLive(run.phase) && (!run.worktree ||
            run.worktree.status === this.records.get(runId)?.worktreeOutcome)) continue;
        this.upsert(analyticsRecordFromRun(run));
      }
      this.schedule();
    });
  }

  getMergedRecords(tracker: LocalAgentRunTracker): AnalyticsRunRecord[] {
    const merged = new Map(this.records);
    for (const run of tracker.list(undefined, true)) merged.set(run.runId, analyticsRecordFromRun(run));
    return [...merged.values()];
  }

  private upsert(record: AnalyticsRunRecord) {
    if (!validRecord(record) || isDeepStrictEqual(this.records.get(record.runId), record)) return;
    this.records.set(record.runId, record);
    this.dirty = true;
  }

  private trim() {
    if (this.records.size <= MAX_ANALYTICS_RUNS) return;
    const oldest = [...this.records.values()].sort((a, b) => a.updatedAt - b.updatedAt);
    for (const record of oldest.slice(0, oldest.length - MAX_ANALYTICS_RUNS)) this.records.delete(record.runId);
    this.dirty = true;
  }

  private schedule() {
    if (!this.dirty) return;
    this.trim();
    if (this.timer || this.loadFailed) return;
    this.timer = setTimeout(() => void this.flush(), 250);
    this.timer.unref();
  }

  private snapshot() {
    // Keep unusually long labels/paths from making our own file unreadable.
    const ledger = { version: 1, updatedAt: Date.now(), runs: Object.create(null) as Record<string, AnalyticsRunRecord> };
    let bytes = Buffer.byteLength(JSON.stringify(ledger));
    const newest = [...this.records.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    for (const record of newest) {
      const size = Buffer.byteLength(JSON.stringify({ [record.runId]: record })) - 1;
      if (bytes + size > MAX_BYTES) continue;
      ledger.runs[record.runId] = record;
      bytes += size;
    }
    return ledger;
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.loadFailed) return;
    while (this.writing) await this.writing;
    if (!this.dirty) return;
    this.dirty = false;
    this.writing = writePrivateJsonAsync(this.path, this.snapshot()).then(() => {}, error => {
      this.dirty = true;
      console.warn(persistenceWarning('Could not save analytics', error));
    }).finally(() => { this.writing = undefined; });
    await this.writing;
  }

  async dispose(): Promise<void> {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await this.flush();
  }
}
