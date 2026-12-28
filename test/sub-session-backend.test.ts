import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { createAcpTranscript } from '../src/adapter/acp/transcript.ts';
import { AcpSessionPool } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import { agyTranscript } from '../src/adapter/dsh/agy-transcript.ts';
import { codexUsage } from '../src/adapter/dsh/local-agent-codex-rpc.ts';
import { LocalAgentDiscovery, localAgentStatusRoute } from '../src/adapter/dsh/local-agent-discovery.ts';
import { localAgentRunsRoute, localAgentStreamRoute } from '../src/adapter/dsh/local-agent-run-routes.ts';
import { LocalAgentTurnDriver } from '../src/adapter/dsh/local-agent-turn-driver.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { runTokenCount, type LocalAgentStreamEvent } from '../src/core/local-agent-runs.ts';
import { turnTelemetry } from '../src/core/local-agent-telemetry.ts';
import { groupTranscriptEntries } from '../src/core/transcript-folding.ts';
import { fixtureAgyAdapter } from './helpers.ts';

const task = { background: true, category: 'test', description: 'session', readOnly: true, agent: 'codex' };
const url = 'http://fixture/api/octopus/runs';
const codex = { input_tokens: 80, cached_input_tokens: 25, output_tokens: 10, reasoning_output_tokens: 4 };

test('partial inventory returns immediately and shares one revalidation with dispatch and manual refresh', { timeout: 2000 }, async () => {
  const config = createDefaultLocalAgentsConfig();
  config.agents.agy.enabled = true;
  const gate = Promise.withResolvers<void>();
  const probes: string[] = [];
  const discovery = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], probeFn: async id => {
    probes.push(id);
    if (id === 'agy') await gate.promise;
    return { id, label: id, enabled: true, available: true, probedAt: Date.now(), command: process.execPath,
      models: [{ id: 'known', label: 'known', efforts: [] }] };
  } });
  const route = localAgentStatusRoute(() => config, discovery);
  const get = async (query = '') => (await route.fetch(new Request('http://fixture/api/octopus/status' + query))).json();
  await discovery.probeAll(config, { boundAgent: 'codex' });
  for (const status of await Promise.all([get('?snapshot=1'), get('?snapshot=1'), get()])) {
    assert.equal(status.partial, true);
    assert.equal(status.refreshing, true);
    assert.equal(status.fresh, false);
    assert.equal(status.agents.length, 1);
    assert.equal(status.agents[0].models[0].id, 'known');
  }
  await tick();
  assert.deepEqual(probes, ['codex', 'agy']);
  const dispatch = discovery.probeAll(config, { boundAgent: 'agy' });
  const manual = get('?refresh=1');
  gate.resolve();
  await Promise.all([dispatch, manual]);
  const full = await get('?snapshot=1');
  assert.equal(full.agents.length, 2);
  assert.equal(full.fresh, true);
  assert.equal(full.refreshing, false);
  assert.deepEqual(probes, ['codex', 'agy', 'codex']);
});

test('cold session status is bounded and an invalidated background probe cannot repopulate it', { timeout: 2000 }, async () => {
  const config = createDefaultLocalAgentsConfig();
  const gate = Promise.withResolvers<void>();
  let probes = 0;
  const discovery = new LocalAgentDiscovery({ probeFn: async id => {
    probes++;
    await gate.promise;
    throw new Error(id);
  } });
  const route = localAgentStatusRoute(() => config, discovery);
  const get = () => route.fetch(new Request('http://fixture/api/octopus/status'));
  const responses = await Promise.all([get(), get()]);
  for (const response of responses) assert.deepEqual(await response.json(),
    { agents: [], partial: true, fresh: false, refreshing: true });
  assert.equal(probes, 1);
  discovery.invalidate();
  gate.resolve();
  await tick();
  assert.equal(discovery.snapshot(config), undefined);
});

test('Codex thread deltas exclude pre-resume history, cache and reasoning never overlap', () => {
  const baseline = {};
  const frame = (n: number) => ({
    last: { inputTokens: 80, cachedInputTokens: 25, outputTokens: 10, reasoningOutputTokens: 4 },
    total: { inputTokens: 900 + n * 80, cachedInputTokens: 200 + n * 25, outputTokens: 50 + n * 10,
      reasoningOutputTokens: 7 + n * 4, totalTokens: 950 + n * 90 },
    modelContextWindow: 50000,
  });
  const first = codexUsage(frame(1), true, baseline);
  assert.deepEqual(first, { ...codex, contextWindow: 50000 });
  const next = codexUsage(frame(2), true, baseline)!;
  assert.deepEqual(codexUsage(frame(2), true, baseline), next);
  assert.deepEqual(turnTelemetry('codex', 2, next), { turn: 2, input: 110, cachedRead: 50, output: 12, reasoning: 8,
    total: 180, precision: 'reported', contextTokens: 80, contextPrecision: 'reported', contextWindow: 50000 });
  assert.equal(codexUsage({ total: frame(2).total }, true, {}), undefined);
  assert.equal(turnTelemetry('codex', 1, { input_tokens: 3, cached_input_tokens: 10 })?.input, undefined);
});

test('ACP reports occupancy independently, AGY uncached input stays intact and missing data stays absent', () => {
  const events: LocalAgentStreamEvent[] = [];
  const agy = agyTranscript({ onEvent: event => events.push(event) });
  agy.update({ sessionUpdate: 'usage_update', used: 300, size: 2000 });
  assert.equal(events[0]?.usageOnly, true);
  const live = turnTelemetry('agy', 1, events[0]!.usage!);
  assert.equal(live?.input, undefined);
  const usage = { inputTokens: 1000, cachedReadTokens: 50, cachedWriteTokens: 3, outputTokens: 20, thoughtTokens: 7, totalTokens: 1073 };
  assert.deepEqual(turnTelemetry('agy', 1, usage, live), { turn: 1, input: 1000, cachedRead: 50, cachedWrite: 3,
    output: 13, reasoning: 7, total: 1073, precision: 'reported', contextTokens: 300, contextWindow: 2000, contextPrecision: 'reported' });
  const separate = turnTelemetry('opencode', 1, { ...usage, totalTokens: 1080 });
  assert.equal(separate?.output, 20);
  assert.equal(runTokenCount({ inputTokens: 5, outputTokens: 7, thoughtTokens: 3 }), 12);
  const inclusive = turnTelemetry('opencode', 1, { ...usage, totalTokens: 1020 });
  assert.equal(inclusive?.input, 947);
  assert.equal(inclusive?.contextTokens, 1000);
  const ambiguous = turnTelemetry('custom', 1, { inputTokens: 100, cachedReadTokens: 20, outputTokens: 5 });
  assert.equal(ambiguous?.input, undefined);
  assert.equal(ambiguous?.total, undefined);
  assert.equal(ambiguous?.precision, 'partial');
  assert.equal(separate?.contextTokens, 1053);
  assert.equal(separate?.contextPrecision, 'estimated');
  assert.equal(turnTelemetry('other', 1, { inputTokens: '3', outputTokens: NaN, totalTokens: -1 }), undefined);
  assert.deepEqual(turnTelemetry('other', 1, { totalTokens: 0 }), { turn: 1, total: 0, precision: 'partial' });
});

test('live samples replace, failed turns persist, and owner HTTP reads do not leak into tool results', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oct-telemetry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storagePath = join(dir, 'runs.json');
  const tracker = new LocalAgentRunTracker({ storagePath });
  const id = tracker.start(task);
  tracker.updateMeta(id, { usage: codex });
  tracker.updateMeta(id, { usage: codex });
  const result = tracker.finish(id, { phase: 'completed', usage: codex, response: 'ok' });
  assert.ok(result && !('telemetry' in result));
  assert.equal(tracker.get(id)?.telemetry?.cumulative.total, 90);
  tracker.prepareResume(id, 'more');
  assert.equal(tracker.get(id)?.telemetry?.latest, undefined);
  assert.equal(tracker.get(id)?.usage, undefined);
  tracker.updateMeta(id, { usage: { ...codex, input_tokens: 50 } });
  tracker.finish(id, { phase: 'failed', error: 'interrupted' });
  tracker.flushToDisk();
  const restored = new LocalAgentRunTracker({ storagePath });
  assert.ok(!('telemetry' in restored.turnResult(id, 1)!));
  const route = localAgentRunsRoute(restored);
  const get = (query = '') => route.fetch(new Request(url + '?runId=' + id + query));
  const { run } = await (await get()).json();
  assert.deepEqual(run.telemetry.cumulative, { input: 80, cachedRead: 50, output: 12, reasoning: 8, total: 150 });
  assert.equal(run.telemetry.latest.contextTokens, 50);
  assert.equal((await (await get('&turn=1')).json()).telemetry.total, 90);
  assert.equal((await (await get('&turn=2')).json()).telemetry.total, 60);
  assert.equal((await get('&turn=0')).status, 400);
  assert.equal((await get('&turn=3')).status, 404);
  restored.prepareResume(id, 'unknown');
  restored.finish(id, { phase: 'completed' });
  assert.equal(restored.get(id)?.telemetry?.precision, 'partial');
  assert.equal(restored.get(id)?.telemetry?.latest, undefined);
  assert.equal(restored.sessions()[0]?.totalTokens, 150);
});

async function subscribe(tracker: LocalAgentRunTracker, query: string) {
  const response = await localAgentStreamRoute(tracker).fetch(new Request(url + '/stream?' + query));
  const reader = response.body!.getReader();
  return {
    cancel: () => reader.cancel(),
    async read() {
      const frame = new TextDecoder().decode((await reader.read()).value);
      return JSON.parse(frame.split('data: ')[1]!);
    },
  };
}

test('compact SSE coalesces blocked writes, rolls bounded windows and sends only text suffixes and changed metadata', { timeout: 3000 }, async t => {
  const tracker = new LocalAgentRunTracker();
  const id = tracker.start({ ...task, prompt: 'do not repeat '.repeat(100) });
  const message = (text: string) => tracker.upsertTranscript(id, {
    kind: 'message', id: 'answer', text, startedAt: 1, updatedAt: text.length, streaming: true,
  });
  for (let i = 0; i < 300; i++) {
    tracker.upsertTranscript(id, { kind: 'status', id: 's' + i, at: i, title: 'old' });
    tracker.appendEvent(id, 'phase', String(i));
  }
  message('🐙');
  const stream = await subscribe(tracker, 'runId=' + id + '&delta=2');
  t.after(stream.cancel);
  message('🐙ok');
  tracker.upsertTranscript(id, { kind: 'status', id: 'new', at: 301, title: 'new' });
  tracker.appendEvent(id, 'phase', 'latest');
  tracker.setCancel(id, () => {});
  tracker.updateMeta(id, { usage: codex });
  tracker.setCancel(id, undefined);
  assert.equal((await stream.read()).seq, 0);
  const patch = await stream.read();
  assert.equal(patch.seq, 1);
  assert.equal(patch.transcriptDrop, 1);
  assert.deepEqual(patch.transcriptUpserts.map((item: { id: string }) => item.id), ['new']);
  assert.deepEqual(patch.textDeltas, [{ id: 'answer', offset: 2, text: 'ok', updatedAt: 4 }]);
  assert.equal(patch.eventsDrop, 1);
  assert.equal(patch.eventsUpserts[0].seq, tracker.get(id)?.events.at(-1)?.seq);
  assert.equal(patch.base.telemetry.cumulative.total, 90);
  assert.equal(patch.base.prompt, undefined);
  tracker.updateMeta(id, { usage: { ...codex, output_tokens: 11 } });
  tracker.setCancel(id, undefined);
  const telemetry = await stream.read();
  assert.equal(telemetry.seq, 2);
  assert.equal(telemetry.base.telemetry.latest.total, 91);
  assert.equal(telemetry.transcriptUpserts, undefined);
  assert.equal(telemetry.eventsUpserts, undefined);
});

test('legacy delta readers catch up to terminal state and detach without another change', { timeout: 2000 }, async t => {
  const tracker = new LocalAgentRunTracker();
  const id = tracker.start(task);
  const unsubscribe = t.mock.fn();
  const subscribeTracker = tracker.subscribe.bind(tracker);
  t.mock.method(tracker, 'subscribe', listener => {
    const off = subscribeTracker(listener);
    return () => { off(); unsubscribe(); };
  });
  const stream = await subscribe(tracker, 'runId=' + id + '&delta=1');
  tracker.setPhase(id, 'running', 'working');
  tracker.finish(id, { phase: 'completed', response: 'answer', usage: codex });
  await stream.read();
  const patch = await stream.read();
  assert.equal(patch.base.phase, 'completed');
  assert.equal(patch.base.telemetry.latest.total, 90);
  assert.equal(patch.transcriptUpserts.at(-1).text, 'answer');
  await stream.cancel();
  assert.equal(unsubscribe.mock.callCount(), 1);
});

test('tool labels, arguments, failed commands, and collapsed step counts stay distinct', () => {
  const events: LocalAgentStreamEvent[] = [];
  const acp = createAcpTranscript({ onEvent: event => events.push(event) });
  acp.update({ sessionUpdate: 'tool_call', toolCallId: '1', kind: 'execute', title: 'Runls', rawInput: { command: 'ls' } });
  acp.update({ sessionUpdate: 'tool_call_update', toolCallId: '1', status: 'completed', durationMs: 14, rawOutput: { exitCode: 2 } });
  acp.update({ sessionUpdate: 'tool_call', toolCallId: '2', kind: 'search', rawInput: { query: 'hello\nworld' }, status: 'completed', durationMs: 7 });
  acp.update({ sessionUpdate: 'tool_call', toolCallId: '3', kind: 'read', locations: [{ path: 'src/file.ts', line: 2 }], status: 'completed', durationMs: 4 });
  assert.equal(events[1]?.summary, 'Run · ls');
  const steps = events.slice(1).map(event => event.transcript!);
  assert.equal(steps[0]?.kind === 'tool' && steps[0].status, 'failed');
  assert.equal(steps[1]?.kind === 'tool' && steps[1].summary, 'hello world');
  assert.equal(steps[2]?.kind === 'tool' && steps[2].summary, 'src/file.ts:2');
  const group = groupTranscriptEntries(steps, false)[0]!;
  assert.equal(group.kind, 'step-group');
  assert.deepEqual(group.categoryCounts, { command: 1, search: 1, read: 1 });
  assert.equal(group.durationMs, 25);
});

test('foreground tool receipts keep both raw and normalized telemetry out of parent accounting', async () => {
  const tracker = new LocalAgentRunTracker();
  const runId = tracker.start({ ...task, background: false });
  const driver = new LocalAgentTurnDriver(tracker, () => true, {}, assert.fail);
  const reply = await driver.launch(undefined, runId, 1, false, async () => ({
    status: 'completed', runId, turn: 1, response: 'ok', durationMs: 1, usage: codex,
  }));
  assert.equal('usage' in reply, false);
  assert.equal('telemetry' in reply, false);
  assert.equal(tracker.turnTelemetry(runId, 1)?.total, 90);
  await driver.dispose();
});

test('AGY cancellation publishes reported counters once without changing quota attribution', async t => {
  const accountProvider = { isAccountEligible: () => true,
    acquireQuotaLease: async () => ({ accountId: 'a', env: {}, release: async () => {} }) };
  const pool = new AcpSessionPool({ accountProvider, resolveBin: () => process.execPath,
    getConfig: () => ({ enabled: true, requestTimeoutMs: 5000 }), log() {} } as never);
  t.after(() => pool.dispose());
  const usage = { inputTokens: 22, cachedReadTokens: 100, outputTokens: 8, thoughtTokens: 4 };
  const quota = t.mock.fn();
  const reported = t.mock.fn();
  Object.assign(pool, {
    recordTurnUsage: quota,
    selectAdvertisedModel: async () => ({ currentModel: 'model', route: { kind: 'model' }, configOptions: [] }),
    newClient: async () => ({ closed: Promise.resolve(), initResult: {}, client: {
      sessionNew: async () => ({ sessionId: 'session', configOptions: [] }),
      onSessionUpdate() {}, dispose() {},
      sessionPrompt: async () => ({ stopReason: 'cancelled', usage }),
    } }),
  });
  const policy = () => ({ workspaceRoot: process.cwd(), mode: 'workspace-write', approval: 'never' });
  await assert.rejects(pool.runDelegatedPrompt('a', 'model', 'task', policy as never, policy as never,
    new AbortController().signal, { onUsage: reported }), /cancelled/);
  assert.equal(quota.mock.callCount(), 1);
  assert.equal(quota.mock.calls[0]!.arguments[0], usage);
  assert.equal(quota.mock.calls[0]!.arguments[1].accountId, 'a');
  assert.deepEqual(reported.mock.calls.map(call => call.arguments), [[usage]]);
});

test('blocked list streams coalesce by run and replace an oversized backlog with one scoped snapshot', async t => {
  const tracker = new LocalAgentRunTracker();
  const stream = await subscribe(tracker, 'sessionId=owner&delta=1');
  t.after(stream.cancel);
  tracker.start({ ...task, sessionId: 'other' });
  for (let i = 0; i < 35; i++) tracker.start({ ...task, sessionId: 'owner' });
  assert.deepEqual((await stream.read()).runs, []);
  const next = await stream.read();
  assert.equal(next.runs.length, 35);
  assert.ok(next.runs.every((run: { sessionId: string }) => run.sessionId === 'owner'));
});

test('run totals outlive the 32-turn history window and incomplete legacy snapshots stay unknown', () => {
  const tracker = new LocalAgentRunTracker();
  const id = tracker.start(task);
  assert.equal(tracker.get(id)?.telemetry, undefined);
  for (let turn = 1; turn <= 35; turn++) {
    if (turn > 1) tracker.prepareResume(id, 'next');
    tracker.finish(id, { phase: 'completed', usage: codex }, turn);
  }
  assert.equal(tracker.turnTelemetry(id, 3), undefined);
  assert.equal(tracker.turnTelemetry(id, 4)?.total, 90);
  assert.equal(tracker.get(id)?.telemetry?.cumulative.total, 3150);
  const custom = tracker.start({ ...task, agent: 'custom' });
  tracker.finish(custom, { phase: 'completed', usage: { inputTokens: 8, cachedReadTokens: 5 } });
  assert.equal(tracker.sessions().find(row => row.runId === custom)?.totalTokens, undefined);
});

test('Neon display budget is distinct from reported ACP capacity and token totals', async () => {
  const { estimatedAgyBudget } = await import('../src/adapter/engines/agy/runtime/session-pool-helpers.ts');
  const { formatSessionTelemetry } = await import('../src/ui/features/runs/session-format.ts');
  const size = 1_048_576;
  const estimatedBudget = estimatedAgyBudget('gemini-4-neon-high', size, false);
  assert.equal(estimatedBudget, 512_000);
  for (const override of [true, undefined]) assert.equal(estimatedAgyBudget('gemini-4-neon', size, override), undefined);
  assert.equal(estimatedAgyBudget('gateway/gemini-4-neon', size, false), undefined);
  assert.equal(estimatedAgyBudget('gemini-4-neon', 600000, false), undefined);
  const live = turnTelemetry('agy', 1, { contextTokens: 488921, contextWindow: size, estimatedBudget });
  const latest = turnTelemetry('agy', 1, { inputTokens: 100, outputTokens: 30, totalTokens: 130 }, live)!;
  assert.equal(latest.contextWindow, size);
  assert.equal(latest.total, 130);
  const display = formatSessionTelemetry({ cumulative: {}, precision: 'partial', latest }, true);
  assert.equal(display.context, '估算 95%');
  assert.equal(turnTelemetry('agy', 1, { contextWindow: 600000 }, latest)?.estimatedBudget, undefined);
});
