import { setImmediate } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { SessionHeader } from '@deepseek-ai/dsh-session';
import type { KvTable } from '@deepseek-ai/dsh-storage-domain';
import { z } from 'zod';
import { isMirrorToolName } from '../../core/agy-types.ts';
import { HOST_TOOL_NAME_RE } from '../../core/host-tool-policy.ts';
import type { WorkerSource } from '../../core/tool-usage.ts';
import type { DisplayCounts } from '../../core/lazy-tool-policy.ts';
import { SessionBindings, type SessionBinding } from './session-binding.ts';

const count = z.number().int().nonnegative();
const publication = z.object({
  seq: count, time: count,
  published: z.object({ host: count, direct: count, deferred: count, gateways: count, bytes: count, catalogBytes: count }),
});
type Publication = z.infer<typeof publication>;
const pageSize = 128;
const calls = z.array(z.tuple([count, z.string().max(256).regex(HOST_TOOL_NAME_RE), z.boolean()])).max(pageSize);
type Call = z.infer<typeof calls>[number];
const record = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('turn'), source: z.enum(['codex','agy','other']), turn: z.string().uuid(),
    time: count, first: z.boolean(), calls: z.string().max(64 * 1024) }),
  z.object({ kind: z.literal('display'), entries: z.array(publication).max(2) }),
]);
type Row = z.infer<typeof record>;
type PendingRow = () => Row;
type WorkerFact = { source: WorkerSource; turn: string; time: number; name?: string; outcome?: 'success' | 'failed' };

type Storage = { scope: Context; table: KvTable<string, Row> };
const stores = new WeakMap<Context, BridgeUsage>();

// Only the storage domain owns committed pages. Keep their keys indexed by
// binding, plus the latest value while a put is pending or storage is absent.
export class BridgeUsage {
  private readonly bindings: SessionBindings;
  private readonly keys = new Map<string, Set<string>>();
  private readonly pending = new Map<string, PendingRow>();
  private readonly retired = new Set<string>();
  private readonly writer = randomUUID();
  private storage: Storage | undefined;
  private readonly scheduled = new Map<string, Promise<void>>();
  private readonly ephemeral = new Set<string>();
  private failed = false;
  private readonly ctx: Context;
  private readonly sequence: (agent: Agent) => number | undefined;

  constructor(ctx: Context, sequence: (agent: Agent) => number | undefined) {
    this.ctx = ctx;
    this.sequence = sequence;
    this.bindings = new SessionBindings(ctx);
  }

  async install() {
    const ctx = this.ctx;
    ctx.effect(() => {
      stores.set(ctx, this);
      return () => { stores.delete(ctx); };
    });
    const binding = ctx.inject(['storageDomain'], async scope => {
      try {
        const { defineDomain, domainTable } = await import('@deepseek-ai/dsh-storage-domain');
        const domain = await scope.storageDomain.open(defineDomain({
          name: 'octopus_usage', version: 1, layout: 'per-record',
          tables: { pages: domainTable<string, Row>(record) },
        }));
        const storage = { scope, table: domain.table('pages') };
        scope.effect(() => async () => {
          if (this.storage === storage) this.storage = undefined;
          await domain.close();
        }, 'octopus.usage');
        this.storage = storage;
        for (const key of storage.table.keys()) {
          const owner = key.slice(0, 64);
          if (/^[a-f0-9]{64}_/.test(key) && !this.retired.has(owner)) this.index(owner, key);
        }
        for (const [key, row] of this.pending) this.put(key, row);
      } catch { this.failure(); }
    });
    // Keep the injection live for a late provider. Awaiting a pending Fiber
    // rejects on Cordis alpha.2, but an available domain must finish opening.
    if (ctx.get('storageDomain')) await binding;
  }

  private failure() {
    if (!this.failed) this.ctx.logger.warn('Octopus bridge statistics are incomplete. Tool execution is unaffected.');
    this.failed = true;
  }

  private index(owner: string, key: string) {
    let keys = this.keys.get(owner);
    if (!keys) this.keys.set(owner, keys = new Set());
    keys.add(key);
  }

  private digest(binding: SessionBinding) {
    return createHash('sha256').update(this.bindings.key(binding)).digest('hex');
  }

  private owner(agent: Agent) {
    if (this.ctx.fiber.signal.aborted || this.ctx.get('agents')?.get(agent.id) !== agent) return;
    const binding = this.bindings.capture(agent.id);
    if (!binding) return;
    const id = this.digest(binding);
    if (!this.ctx.get('sessionPersistence')?.persistenceId) this.ephemeral.add(id);
    return this.retired.has(id) ? undefined : id;
  }

  private put(key: string, row: PendingRow) {
    this.pending.set(key, row);
    const storage = this.storage;
    if (!storage || this.ephemeral.has(key.slice(0, 64)) || storage.scope.fiber.signal.aborted || this.scheduled.has(key)) return;
    // Collapse bursts without a separate write queue. A page is owned by one
    // random turn ID, so concurrent processes never replace each other's data.
    const task = storage.scope.fiber.task<void>(async () => {
      try {
        await setImmediate();
        for (;;) {
          const latest = this.pending.get(key);
          if (!latest) break;
          await storage.table.put(key, latest());
          if (this.pending.get(key) === latest) {
            this.pending.delete(key);
            break;
          }
        }
      } catch { this.failure(); }
      finally { this.scheduled.delete(key); }
    });
    this.scheduled.set(key, task);
  }

  async flush() {
    await Promise.allSettled(this.scheduled.values());
  }

  private write(owner: string, suffix: string, row: PendingRow) {
    if (this.retired.has(owner)) return;
    const key = owner + '_' + suffix;
    // Without a backend, retain only a bounded live view and mark it partial.
    if (!this.pending.has(key) && this.pending.size >= 512 &&
        (!this.storage || this.failed || this.ephemeral.has(owner))) {
      this.failure();
      return;
    }
    this.index(owner, key);
    this.put(key, row);
  }

  worker(agent: Agent, source: WorkerSource) {
    const owner = this.owner(agent);
    if (!owner) return;
    const turn = randomUUID();
    let time: number | undefined;
    let page = 0;
    let batch: Call[] = [];
    const save = () => {
      if (time === undefined || this.owner(agent) !== owner) return;
      const first = page === 0, values = batch, started = time;
      // Encode once per durable snapshot, not on every tool result.
      this.write(owner, turn + '_' + page, () => ({ kind: 'turn', source, turn, time: started, first,
        calls: JSON.stringify(values) }));
    };
    return {
      start: () => {
        if (time !== undefined) return;
        time = Date.now();
        save();
      },
      result: (name: string, started: number, failed: boolean) => {
        if (isMirrorToolName(name) || !HOST_TOOL_NAME_RE.test(name) || name.length > 256) return;
        time ??= started;
        if (batch.length === pageSize) { batch = []; page++; }
        batch.push([started, name, failed]);
        save();
      },
    };
  }

  publish(agent: Agent, published: DisplayCounts) {
    const owner = this.owner(agent);
    const seq = this.sequence(agent);
    if (!owner || seq === undefined) return;
    const entries = this.publications(agent);
    if (entries[0]?.seq === seq && JSON.stringify(entries[0].published) === JSON.stringify(published)) return;
    const time = Date.now();
    this.write(owner, this.writer, () => ({ kind: 'display', entries: [{ time, seq, published }, ...entries.slice(0, 1)] }));
  }

  private *rows(owner: string) {
    for (const key of this.keys.get(owner) ?? []) {
      const row = this.pending.get(key)?.() ?? this.storage?.table.get(key);
      if (row) yield row;
    }
  }

  publications(agent: Agent): Publication[] {
    const owner = this.owner(agent);
    if (!owner) return [];
    const entries: Publication[] = [];
    for (const row of this.rows(owner)) if (row.kind === 'display') entries.push(...row.entries);
    return entries.sort((a, b) => b.seq - a.seq || b.time - a.time)
      .filter((entry, i, all) => !i || JSON.stringify(entry) !== JSON.stringify(all[i - 1])).slice(0, 2);
  }

  visit(header: SessionHeader, inherited: number, live: object | undefined, visit: (fact: WorkerFact) => void) {
    try {
      const binding = this.bindings.fromHeader(header, inherited, live);
      if (!binding) return false;
      const owner = this.digest(binding);
      if (this.retired.has(owner)) return false;
      for (const row of this.rows(owner)) {
        if (row.kind !== 'turn') continue;
        const { source, turn, time } = row;
        if (row.first) visit({ source, turn, time });
        for (const [stamp, name, failed] of calls.parse(JSON.parse(row.calls))) {
          if (!isMirrorToolName(name)) visit({ source, turn, time: stamp, name, outcome: failed ? 'failed' : 'success' });
        }
      }
      return !this.failed && !!this.storage;
    } catch { this.failure(); return false; }
  }

  forget(binding: SessionBinding) {
    const owner = this.digest(binding);
    this.retired.add(owner);
    this.ephemeral.delete(owner);
    const keys = [...this.keys.get(owner) ?? []];
    this.keys.delete(owner);
    for (const key of keys) this.pending.delete(key);
    const storage = this.storage;
    if (keys.length && storage && !storage.scope.fiber.signal.aborted) {
      void storage.scope.fiber.task(() => storage.table.deleteMany(keys)).catch(() => this.failure());
    }
  }
}

export function bridgeUsage(ctx: Context) { return stores.get(ctx); }
