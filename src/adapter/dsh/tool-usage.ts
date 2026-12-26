import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionLogOffset, type SessionEvent, type SessionHeader } from '@deepseek-ai/dsh-session';
import type { SessionStateHandle } from '@deepseek-ai/dsh-session-data';
import { assertSessionHeadersCompatible } from '@deepseek-ai/dsh-session-query';
import type {} from '@deepseek-ai/dsh-session-projection-cache';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { PROVIDER_ID, isMirrorToolName } from '../../core/agy-types.ts';
import { SHOW_TOOLS_NAME } from '../../core/host-tool-policy.ts';
import type { BridgeDisplay, DisplayCounts, ExposureHistory } from '../../core/lazy-tool-policy.ts';
import type { ToolSchema } from '@deepseek-ai/dsh-llm';
import { COORDINATOR_PRESET } from '../../core/coordinator.ts';
import { HOST_TOOL_NAME_RE } from '../../core/host-tool-policy.ts';
import type { UsageQuery, UsageReport, UsageCount, UsageRecord, WorkerSource } from '../../core/tool-usage.ts';
import { verifiedToolsModule } from './reviewed-coverage.ts';

const PUBLISHED_RECORD = 'plugin:octopus/bridge-display';
const WORKER_RECORD = 'plugin:octopus/worker-usage';
const DAY = 86_400_000;
const PAGE = 10;

interface WorkerEvent {
  source: WorkerSource;
  turn: string;
  call?: { name: string; time: number; failed: boolean };
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [WORKER_RECORD]: WorkerEvent;
    [PUBLISHED_RECORD]: DisplayCounts;
  }
}

/** Worker batches run outside the owner's model log. Use only the owning
 * store's ignorable log records, never model messages or raw MCP payloads. */
export function workerUsage(ctx: Context, agent: Agent, executor: string) {
  try {
    const store: typeof import('@deepseek-ai/dsh-session-store') | undefined =
      verifiedToolsModule(ctx)?.('@deepseek-ai/dsh-session-store');
    if (!store?.appendPluginRecord || !(agent.session instanceof store.Session)) return;
    const event: WorkerEvent = {
      source: executor === 'codex' || executor === 'agy' ? executor : 'other',
      turn: randomUUID(),
    };
    const append = (record: WorkerEvent) => {
      try {
        if (ctx.agents.get(agent.id) === agent) store.appendPluginRecord(agent.session, WORKER_RECORD, record);
      } catch { /* Best-effort telemetry must not alter the tool outcome. */ }
    };
    let started = false;
    const start = () => {
      if (!started) { append(event); started = true; }
    };
    return { start, result(name: string, time: number, failed: boolean) {
      if (isMirrorToolName(name)) return;
      start();
      append({ ...event, call: { name, time, failed } });
    } };
  } catch { return; }
}

interface Declaration {
  engine: 'native' | 'agy';
  time: number;
  seq: number;
  names: string[];
  published?: DisplayCounts;
}

function publishedCounts(display: BridgeDisplay): DisplayCounts {
  return { host: display.direct.length + display.deferred.length,
    direct: display.direct.length, deferred: display.deferred.length, gateways: display.gateways.length,
    bytes: display.estimatedBytes, catalogBytes: display.catalogBytes };
}

/** Acknowledges a completed tools/list response, never just a preflight. */
export function recordPublication(ctx: Context, agent: Agent, display: BridgeDisplay) {
  const store: typeof import('@deepseek-ai/dsh-session-store') | undefined =
    verifiedToolsModule(ctx)?.('@deepseek-ai/dsh-session-store');
  if (store?.appendPluginRecord && agent.session instanceof store.Session && ctx.agents.get(agent.id) === agent)
    store.appendPluginRecord(agent.session, PUBLISHED_RECORD, publishedCounts(display));
}

type Fact = { engine?: Declaration['engine'] | undefined; time: number; source: UsageRecord['source']; turn: string;
  name?: string | undefined; outcome?: UsageRecord['outcome'] | undefined };
interface UsageState {
  inherited: number;
  preset?: string;
  previous?: Declaration;
  current?: Declaration;
  stepTime?: number;
  // Immutable, newest first. No copies of arguments, results or conversation text.
  head?: { fact: Fact; prev?: UsageState['head'] };
  pending: ReadonlyMap<string, Fact>;
}

function withFact(state: UsageState, fact: Fact): UsageState {
  return { ...state, head: { fact, prev: state.head } };
}

function fold(state: UsageState, event: SessionEvent): UsageState {
  if (String(event.type) === 'agent-preset/selected') {
    const preset = (event.data as { agentPreset?: string } | undefined)?.agentPreset;
    return typeof preset === 'string' ? { ...state, preset } : state;
  }
  if (event.seq < state.inherited || (state.preset && state.preset !== COORDINATOR_PRESET)) return state;
  const time = event.time;
  if (String(event.type) === PUBLISHED_RECORD && event.ignorable && state.current?.engine === 'agy') {
    const metrics = event.data as unknown as DisplayCounts;
    if (!metrics || ![metrics.host, metrics.direct, metrics.deferred, metrics.gateways, metrics.bytes, metrics.catalogBytes]
      .every(n => Number.isSafeInteger(n) && n >= 0)) return state;
    const { host, direct, deferred, gateways, bytes, catalogBytes } = metrics;
    const published = { host, direct, deferred, gateways, bytes, catalogBytes };
    const before = state.current.published;
    const changed = before && JSON.stringify(before) !== JSON.stringify(published);
    return { ...state, ...(changed && { previous: state.current }), current: { ...state.current, published, time } };
  }
  if (String(event.type) === WORKER_RECORD && event.ignorable === true) {
    const data = event.data as unknown as WorkerEvent;
    if (!data || !['agy','codex','other'].includes(data.source) || typeof data.turn !== 'string'
        || data.turn.length > 64) return state;
    const { source, turn, call } = data;
    if (call === undefined) return withFact(state, { source, turn, time });
    if (!call || typeof call.name !== 'string' || !HOST_TOOL_NAME_RE.test(call.name) || isMirrorToolName(call.name)
      || !Number.isSafeInteger(call.time) || call.time < 0 || typeof call.failed !== 'boolean') return state;
    return withFact(state, { source, turn, time: call.time, name: call.name,
      outcome: call.failed ? 'failed' : 'success' });
  }
  switch (event.type) {
    case 'request/header': {
      const { header } = event.data;
      const engine = header.config.provider === PROVIDER_ID ? 'agy' : 'native';
      const names = (header.tools ?? []).map(t => t.name).filter(n => HOST_TOOL_NAME_RE.test(n));
      const last = state.current;
      if (last && last.engine === engine && names.length === last.names.length && names.every((n, i) => n === last.names[i]))
        return state;
      return { ...state, ...(last && { previous: last }), current: { seq: event.seq, engine, names, time } };
    }
    case 'step/start': return { ...state, stepTime: time };
    case 'step/end':
      // The resolved provider is recorded after step/start. A model switch
      // within a turn counts once per engine, once in the combined view.
      return withFact(state, { time: state.stepTime ?? time, source: 'main',
        ...(state.current && { engine: state.current.engine }), turn: String(event.data.turn) });
    case 'tool/call': {
      const { name, turn, step, callId } = event.data;
      if (!HOST_TOOL_NAME_RE.test(name) || isMirrorToolName(name)) return state;
      const pending = new Map(state.pending);
      pending.set([turn, step, callId].join('/'), { time, source: 'main', turn: String(turn), name, ...(state.current && { engine: state.current.engine }) });
      return { ...state, pending };
    }
    case 'tool/result': {
      const { turn, step, message } = event.data;
      const key = [turn, step, message.source.callId].join('/');
      const call = state.pending.get(key);
      if (!call) return state;
      const pending = new Map(state.pending);
      pending.delete(key);
      return withFact({ ...state, pending }, { ...call, outcome: message.isError ? 'failed' : 'success' });
    }
    case 'turn/end': {
      if (!state.pending.size) return state;
      for (const call of state.pending.values()) state = withFact(state, call);
      return { ...state, pending: new Map() };
    }
    default: return state;
  }
}

// A small checkpoint for aggregate queries only. Keep the full in-memory fold
// authoritative for detail pages, long sessions and unsettled or repaired tails.
const summaryKey = 'octopus.usageSummary';
const maxFacts = 64;
const engineSchema = z.enum(['native', 'agy']);
const factSchema = z.object({
  engine: engineSchema.optional(), time: z.number(), turn: z.string().max(64),
  source: z.enum(['main', 'codex', 'agy', 'other']),
  name: z.string().max(256).optional(), outcome: z.enum(['success', 'failed', 'unknown']).optional(),
});
const summarySchema = z.object({
  inherited: z.number().int().nonnegative(), preset: z.string().optional(),
  engine: engineSchema.optional(), stepTime: z.number().optional(),
  facts: z.array(factSchema).max(maxFacts),
  pending: z.array(z.tuple([z.string().max(256), factSchema])).max(maxFacts),
}).nullable();
type Summary = z.infer<typeof summarySchema>;

function foldSummary(state: Summary, event: SessionEvent): Summary {
  if (!state) return null;
  const before: UsageState = {
    inherited: state.inherited, pending: new Map(state.pending),
    ...(state.preset && { preset: state.preset }),
    ...(state.engine && { current: { engine: state.engine, seq: 0, time: 0, names: [] } }),
    ...(state.stepTime !== undefined && { stepTime: state.stepTime }),
  };
  const next = fold(before, event);
  if (next === before) return state;
  const added: Fact[] = [];
  for (let item = next.head; item; item = item.prev) added.push(item.fact);
  if (added.length + state.facts.length + next.pending.size > maxFacts) return null;
  const pending = [...next.pending];
  if (pending.some(([id, fact]) => id.length > 256 || (fact.name?.length ?? 0) > 256)) return null;
  return {
    inherited: next.inherited, pending, facts: added.length ? [...added, ...state.facts] : state.facts,
    ...(next.preset && { preset: next.preset }), ...(next.current && { engine: next.current.engine }),
    ...(next.stepTime !== undefined && { stepTime: next.stepTime }),
  };
}

// JSONL stat may omit eventCount. Remember only a proven cursor for that exact
// revision, never the log, tool arguments or authorization. Missing proof means read.
type Proof = { identity: symbol; revision: string; seq: number };
const proofs = new WeakMap<SessionStateHandle<UsageState>, Map<string, Proof>>();

export async function registerUsageSummary(ctx: Context, handle: SessionStateHandle<UsageState>) {
  if (!ctx.get('sessionProjectionCache')) return;
  await ctx.sessionData.register({
    key: summaryKey, stateVersion: 1, stateSchema: summarySchema,
    init: (header: SessionHeader, inherited: number): Summary => ({
      inherited, facts: [], pending: [], ...(header.agentPreset && { preset: header.agentPreset }),
    }),
    apply: foldSummary,
  });
  proofs.set(handle, new Map());
}

async function checkpoint(ctx: Context, header: SessionHeader, proof: Proof, signal: AbortSignal) {
  const storage = ctx.get('sessionPersistence');
  if (!storage || storage.identity !== proof.identity || ctx.sessions.get(header.id)) return;
  const stat = await storage.stat(header.id, { signal });
  signal.throwIfAborted();
  if (!stat || stat.revision !== proof.revision || ctx.sessions.get(header.id) ||
      ctx.get('sessionPersistence')?.identity !== proof.identity) return;
  assertSessionHeadersCompatible(header, stat.header);
  if (header.origin !== stat.header.origin || stat.formatStatus === 'migration-required') return;
  const snapshot = ctx.sessionData.getStatesFromCache(stat.header, [summaryKey]);
  const meta = snapshot?.meta[summaryKey];
  if (!snapshot || !meta?.registered || meta.error || meta.stateVersion !== 1 ||
      meta.seq !== proof.seq || snapshot.asOfSeq !== proof.seq) return;
  const summary = snapshot.states[summaryKey] as Summary | undefined;
  if (!summary || summary.pending.length) return;
  return summary;
}

export function registerUsage(ctx: Context) {
  return ctx.get('sessionData')!.register({
    key: 'octopus.toolUsage',
    init: (header: SessionHeader, inherited: number): UsageState => ({
      inherited, pending: new Map(), ...(header.agentPreset && { preset: header.agentPreset }),
    }),
    apply: fold,
  });
}

export async function readUsage(ctx: Context, handle: SessionStateHandle<UsageState>,
  agent: Agent, query: UsageQuery, signal: AbortSignal): Promise<UsageReport> {
  const now = Date.now();
  const days = query.range === 'session' ? 0 : Number(query.range);
  const cutoff = days ? now - days * DAY : 0;
  const report: UsageReport = { sessions: 0, partial: false, turns: 0, since: null, workerSince: null, tools: [] };
  const counts = new Map<string, UsageCount>();
  const records: UsageRecord[] = [];
  const daily = Array<number>(days).fill(0);
  function add(sessionId: string, state: UsageState | NonNullable<Summary>) {
    const turns = new Set<string>();
    const perTool = new Map<string, Set<string>>();
    function visit(fact: Fact) {
      const { source, time, name } = fact;
      if (time < cutoff || time > now || (query.source !== 'all' && source !== query.source)) return;
      if (query.engine && query.engine !== 'all' && query.engine !== fact.engine) return;
      if (source !== 'main') report.workerSince = Math.min(report.workerSince ?? time, time);
      report.since = Math.min(report.since ?? time, time);
      const turn = source + '/' + fact.turn;
      turns.add(turn);
      if (!name) return;
      let count = counts.get(name);
      if (!count) {
        count = { name, calls: 0, turns: 0, success: 0, failed: 0, last: time };
        counts.set(name, count);
      }
      count.calls++;
      count.last = Math.max(count.last, time);
      if (fact.outcome === 'success') count.success++;
      if (fact.outcome === 'failed') count.failed++;
      let used = perTool.get(name);
      if (!used) { used = new Set(); perTool.set(name, used); }
      if (!used.has(turn)) { count.turns++; used.add(turn); }
      if (name === query.name) {
        records.push({ source, time, ...(fact.engine && { engine: fact.engine }), outcome: fact.outcome ?? 'unknown', sessionId });
        if (days) {
          const i = Math.max(0, Math.min(days - 1, Math.floor((now - time) / DAY)));
          daily[i] = daily[i]! + 1;
        }
      }
    }
    if ('facts' in state) {
      for (const fact of state.facts) visit(fact);
    } else {
      for (let item = state.head; item; item = item.prev) visit(item.fact);
      for (const fact of state.pending.values()) visit(fact);
    }
    if (turns.size || !days) report.sessions++;
    report.turns += turns.size;
  }
  const { session } = agent;
  add(session.id, handle.stateOf(session));
  if (days) {
    // Same immutable cwd authorization as DSH's session-query tools. Recheck
    // the exact observation, exclude subagents and don't replay fork prefixes.
    const cwd = session.header.cwd;
    const engine = ctx.get('sessionQuery');
    if (!cwd || !engine?.observeSession) report.partial = true;
    else try {
      const sessions = await engine.filterSessions([{ kind: 'cwd', values: [cwd] }], signal);
      const cursors = !query.name ? proofs.get(handle) : undefined;
      for (const { header, live } of sessions) {
        if (header.id === session.id || header.cwd !== cwd || header.origin === 'subagent' || header.delegationDepth) continue;
        signal.throwIfAborted();
        try {
          const proof = !live && cursors?.get(header.id);
          if (proof) {
            const summary = await checkpoint(ctx, header, proof, signal).catch(() => undefined);
            signal.throwIfAborted();
            if (summary) {
              if (summary.preset === COORDINATOR_PRESET) add(header.id, summary);
              continue;
            }
            cursors?.delete(header.id);
          }
          const storage = cursors && ctx.get('sessionPersistence');
          const cut = await engine.observeSession(header.id, { signal, projectionMode: 'none' });
          try {
            if (cut.header.id !== header.id || cut.header.cwd !== cwd || cut.header.origin === 'subagent'
                || cut.header.delegationDepth) continue;
            assertSessionHeadersCompatible(header, cut.header);
            const state = handle.stateOf(cut.data);
            if (cursors && storage && cut.source === 'prepared' && cut.revision &&
                cut.persistedEventCount === cut.cursor + 1 && !state.pending.size &&
                storage.identity === ctx.get('sessionPersistence')?.identity) {
              if (cursors.size >= 512) cursors.delete(cursors.keys().next().value!);
              cursors.set(header.id, { identity: storage.identity, revision: cut.revision, seq: cut.cursor });
            }
            if (state.preset === COORDINATOR_PRESET) add(header.id, state);
          } finally { cut[Symbol.dispose](); }
        } catch { signal.throwIfAborted(); report.partial = true; }
      }
    } catch { signal.throwIfAborted(); report.partial = true; }
  }
  report.tools = [...counts.values()];
  if (query.name) {
    const offset = query.offset ?? 0;
    records.sort((a, b) => b.time - a.time);
    report.details = { name: query.name, daily, records: records.slice(offset, offset + PAGE),
      ...(records.length > offset + PAGE && { next: offset + PAGE }) };
  }
  return report;
}


// Only two log positions are needed. Do not keep old schemas or scan the session on each refresh.
export async function exposureHistory(agent: Agent, state: UsageState,
  preview: (tools: readonly ToolSchema[]) => { display: BridgeDisplay }): Promise<ExposureHistory | undefined> {
  const { previous, current } = state;
  if (!previous || !current) return;
  const metrics = async (item: Declaration): Promise<DisplayCounts | undefined> => {
    if (item.published) return { ...item.published, host: item.names.length };
    const [event] = await agent.session.readEvents(SessionLogOffset(item.seq), SessionLogOffset(item.seq + 1));
    if (event?.type !== 'request/header') return;
    const tools = event.data.header.tools ?? [];
    if (item.engine === 'agy') return { ...publishedCounts(preview(tools).display), host: item.names.length };
    const gateways = Number(item.names.includes(SHOW_TOOLS_NAME));
    return { host: item.names.length, direct: item.names.length - gateways, deferred: 0, gateways,
      bytes: Buffer.byteLength(JSON.stringify(tools)), catalogBytes: 0 };
  };
  const [before, after] = await Promise.all([metrics(previous), metrics(current)]);
  if (!before || !after) return;
  return {
    before, after, time: current.time, engine: current.engine, previousEngine: previous.engine,
    added: current.names.filter(n => !previous.names.includes(n)),
    removed: previous.names.filter(n => !current.names.includes(n)),
    replay: [previous, current].some(d => d.engine === 'agy' && !d.published),
  };
}
