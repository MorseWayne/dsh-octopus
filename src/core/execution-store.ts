import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, openSync, writeFileSync, fsyncSync, closeSync, renameSync, unlinkSync, statSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { parseTarget } from './routing-policy.ts';
import { isTeamTaskId } from './team-task.ts';

const LIMIT = 4 * 1024 * 1024;
// Stable across plugin hot reloads in one Node process, different after a restart
// even when the OS reuses a PID. This is an identity tag, not a liveness probe.
const PROCESS_EPOCH = `${process.pid}:${performance.timeOrigin}`;
const recordSchema = z.object({
  id: z.string().min(1), categoryId: z.string().min(1).max(64), categoryNameAtStart: z.string().min(1).max(80),
  categoryOrigin: z.enum(['builtin', 'custom']), source: z.enum(['default', 'category', 'automatic-pool', 'smart-pool', 'scenario']),
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/), target: z.unknown().transform(parseTarget), ownerProcess: z.string().optional(),
  state: z.enum(['preparing', 'running', 'completed', 'failed', 'cancelling', 'cancelled', 'unknown']),
  createdAt: z.string(), updatedAt: z.string(), childId: z.string().optional(), name: z.string().optional(),
  stopReason: z.string().optional(), diagnostic: z.string().max(4096).optional(),
  // Historical submission cut, not the current native owner/status/scope.
  task: z.object({ id: z.string().refine(isTeamTaskId), revision: z.number().int().positive(),
    writeScopes: z.array(z.string()) }).strict().optional(),
}).strict();
export type ExecutionRecord = z.infer<typeof recordSchema>;
export type ExecutionState = ExecutionRecord['state'];
const baseFile = z.object({ teamId: z.string() }).strict();
const nativeFile = baseFile.extend({ format: z.literal(1), records: z.array(recordSchema.omit({task: true})) });
const linkedFile = baseFile.extend({ format: z.literal(2), records: z.array(recordSchema.required({task: true})) });
const terminal = new Set<ExecutionState>(['completed', 'failed', 'cancelled', 'unknown']);
// A bound attempt with unknown admission/outcome may still be writing. Never
// discard it just to make room for other history, even after restart.
const trimmable = (row: ExecutionRecord) => terminal.has(row.state) && !(row.task && row.state === 'unknown');
export const policyDigest = (policy: unknown): string => createHash('sha256').update(JSON.stringify(policy)).digest('hex');

/** Separate execution files; older state formats are not reinterpreted. */
export class ExecutionStore {
  readonly directory: string;
  private readonly owned = new Map<string, boolean>(); // id -> bound ledger, for this instance's live receipts
  constructor(directory: string) { this.directory = resolve(directory); }
  private path(teamId: string, linked: boolean): string {
    if (typeof teamId !== 'string' || teamId.trim().length === 0) throw new Error('Invalid routing team ID');
    return join(this.directory, linked ? 'task-executions-v2' : 'executions', `${policyDigest(teamId)}.json`);
  }

  private atomic(path: string, value: unknown, directory: string): void {
    const content = `${JSON.stringify(value, null, 2)}\n`;
    if (Buffer.byteLength(content) > LIMIT) throw new Error('Routing state exceeds 4 MiB');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = `${path}.${randomUUID()}.tmp`;
    let fd: number | undefined;
    try {
      fd = openSync(temporary, 'wx', 0o600);
      writeFileSync(fd, content, 'utf8'); fsyncSync(fd); closeSync(fd); fd = undefined;
      renameSync(temporary, path);
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (existsSync(temporary)) unlinkSync(temporary);
    }
  }

  private records(teamId: string, linked: boolean): ExecutionRecord[] {
    const path = this.path(teamId, linked);
    let records: ExecutionRecord[] = [];
    if (existsSync(path)) {
      if (statSync(path).size > LIMIT) throw new Error('Routing state exceeds 4 MiB');
      const saved = (linked ? linkedFile : nativeFile).parse(JSON.parse(readFileSync(path, 'utf8')));
      if (saved.teamId !== teamId) throw new Error('Routing state team identity mismatch');
      records = saved.records.map(record => terminal.has(record.state) || record.ownerProcess === PROCESS_EPOCH
        ? record : { ...record, state: 'unknown' as const });
    }
    return records;
  }
  private visible(teamId: string, linked: boolean): ExecutionRecord[] {
    // After reload there is no trustworthy local activation handle. Keep the disk
    // record intact so the previous plugin's native completion callback can settle
    // it without erasing newly admitted runs. All mutations merge a fresh disk cut.
    return this.records(teamId, linked).map(record => terminal.has(record.state) || this.owned.has(record.id)
      ? record : { ...record, state: 'unknown' });
  }

  listLinked(teamId: string) { return this.visible(teamId, true); }
  list(teamId: string): ExecutionRecord[] {
    return [...this.visible(teamId, false), ...this.listLinked(teamId)].sort((a,b) => a.createdAt.localeCompare(b.createdAt));
  }

  private commit(teamId: string, linked: boolean, records: ExecutionRecord[], historyLimit: number): void {
    if (!Number.isSafeInteger(historyLimit) || historyLimit < 1 || historyLimit > 1000) throw new Error('Invalid history limit');
    let finished = records.filter(trimmable).length;
    const next = records.filter(record => !trimmable(record) || finished-- <= historyLimit);
    const value = { format: linked ? 2 : 1, teamId, records: next };
    while (Buffer.byteLength(JSON.stringify(value, null, 2)) + 1 > LIMIT) {
      const index = next.findIndex(trimmable);
      if (index < 0) throw new Error('Active routing state exceeds 4 MiB');
      next.splice(index, 1);
    }
    const path = this.path(teamId, linked);
    this.atomic(path, value, dirname(path));
  }
  begin(teamId: string, input: Pick<ExecutionRecord, 'categoryId' | 'categoryNameAtStart' | 'categoryOrigin' | 'source' | 'target' | 'policyDigest' | 'task'>, limit: number): ExecutionRecord {
    const now = new Date().toISOString();
    const record = recordSchema.parse({ ...input, ownerProcess: PROCESS_EPOCH, id: randomUUID(), state: 'preparing', createdAt: now, updatedAt: now });
    const linked = record.task !== undefined;
    this.commit(teamId, linked, [...this.records(teamId, linked), record], limit);
    this.owned.set(record.id, linked);
    return structuredClone(record);
  }
  update(teamId: string, id: string, patch: Partial<Pick<ExecutionRecord, 'state' | 'childId' | 'name' | 'stopReason' | 'diagnostic'>>, limit: number): void {
    try {
      let linked = this.owned.get(id) ?? false;
      let records = this.records(teamId, linked);
      if (!this.owned.has(id) && !records.some(r => r.id === id)) {
        linked = true; records = this.records(teamId, linked);
      }
      if (!records.some(record => record.id === id)) throw new Error('Execution record not found');
      this.commit(teamId, linked, records.map(record => record.id !== id ? record : recordSchema.parse({ ...record, ...patch, updatedAt: new Date().toISOString() })), limit);
    } finally {
      if (patch.state !== undefined && terminal.has(patch.state)) this.owned.delete(id);
    }
  }
}
