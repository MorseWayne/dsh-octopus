import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createVolatile } from '@deepseek-ai/cosmokit';
import { createDefaultLocalAgentsConfig, type LocalAgentId, type LocalAgentStatus } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig, type ParsedRoutingConfig } from '../src/core/routing-policy.ts';
import { deriveExecutorDiagnostics } from '../src/core/executor-diagnostics.ts';
import { LocalAgentDiscovery, localAgentStatusRoute } from '../src/adapter/dsh/local-agent-discovery.ts';
import { TeamRouter } from '../src/adapter/dsh/runtime.ts';
import { createStatusView, fetchLocalAgentStatuses } from '../src/ui/local-agent-status.ts';
import { fixtureAgyAdapter, NativeHarness } from './helpers.ts';

function config() {
  const c = createDefaultLocalAgentsConfig();
  c.agents.agy.enabled = true;
  c.agents.codex.enabled = false;
  return c;
}
type Outcome = 'ready' | 'timeout' | 'missing';
function status(id: LocalAgentId, outcome: Outcome): LocalAgentStatus {
  return { id, label:id, available:outcome === 'ready', enabled:true, probedAt:Date.now(),
    ...(outcome === 'missing' ? {unavailableReason:'missing-executable'} : {command:process.execPath}),
    ...(outcome === 'timeout' ? {error:'timeout'} : {}),
    models:outcome === 'ready' ? [{id:'test-model', label:'test', efforts:[]}] : [] };
}

test('status page, forced refresh and dispatch share one probe; aborting one consumer does not poison it', async () => {
  const c = config();
  const gate = Promise.withResolvers<void>();
  let probes = 0;
  const d = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], probeFn:async id => { probes++; await gate.promise; return status(id,'ready'); }});
  const cancel = new AbortController();
  const page = d.probeAll(c, {signal:cancel.signal});
  const manual = d.probeAll(c, {forceRefresh:true});
  const dispatch = d.probeAll(c, {dispatch:'auto'});
  cancel.abort();
  await assert.rejects(page, {name:'AbortError'});
  assert.equal(probes, 2);
  gate.resolve();
  assert.deepEqual(await manual, await dispatch);
  assert.ok(d.snapshot(c)?.checkedAt);
  await d.probeAll(c, {dispatch:'auto'});
  assert.equal(probes, 2);
});

test('a targeted Codex refresh stays current when another executor expires', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const savedConfig = createDefaultLocalAgentsConfig();
  const discovery = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], ttlMs: 60_000,
    probeFn: async id => ({ ...status(id, 'ready'), signedIn: true }) });
  await discovery.probeAll(savedConfig);
  now += 55_000;
  await discovery.revalidateAgent(savedConfig, 'codex', { forceRefresh: true });
  now += 5_000;
  const snapshot = discovery.snapshot(savedConfig)!;
  assert.equal(snapshot.fresh, false);
  const freshness = (id: string) => deriveExecutorDiagnostics({
    id, savedConfig, status: snapshot.agents.find(a => a.id === id)!, probeMeta: { ...snapshot, now },
  }).freshness;
  assert.equal(freshness('agy'), 'expired');
  assert.equal(freshness('codex'), 'live');
  now += 55_000;
  assert.equal(freshness('codex'), 'expired');
});

test('a late old-config completion cannot replace the newer snapshot', async () => {
  const a = config(), b = config(); b.agents.agy.command = 'different';
  const gate = Promise.withResolvers<void>();
  const d = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], probeFn:async (id,c) => {
    if (c === a) await gate.promise;
    return status(id, c === a ? 'timeout' : 'ready');
  }});
  const old = d.probeAll(a);
  await d.probeAll(b);
  gate.resolve(); await old;
  assert.equal(d.snapshot(a), undefined);
  assert.equal(d.snapshot(b)?.agents[1]?.available,true);
});

test('panel remount keeps the timestamp and cards; status route does not run a new probe until stale or forced', async () => {
  const c = config(); let probes = 0;
  const gate = Promise.withResolvers<void>();
  const d = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], probeFn:async id => {
    if (++probes > 2) await gate.promise;
    return status(id,'ready');
  }});
  const route = localAgentStatusRoute(()=>c,d);
  const view = createStatusView(options => fetchLocalAgentStatuses({...options, environment:{
    baseURI:'http://example.test/', pageOrigin:'http://example.test', fetch:(input,init)=>route.fetch(new Request(input,init)),
  }}));
  const unmount = view.subscribe(()=>{});
  await view.load(false);
  const first = view.snapshot(); assert.ok(first.checkedAt); assert.equal(probes,2);
  unmount();
  const remount = view.load(false);
  assert.equal(view.snapshot().busy,false); assert.equal(view.snapshot().checkedAt,first.checkedAt);
  await remount; assert.equal(probes,2);
  const manual = view.load(true); assert.equal(view.snapshot().busy,true);
  assert.deepEqual(view.snapshot().agents, first.agents);
  gate.resolve(); await manual; assert.equal(probes,4);
});

test('expired host snapshot is shown during panel refresh, even on a cold mount', async () => {
  const c = config(); const gate = Promise.withResolvers<void>(), started = Promise.withResolvers<void>(); let probes = 0;
  const d = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], ttlMs:0, probeFn: async id => {
    if (++probes > 2) { started.resolve(); await gate.promise; }
    return status(id,'ready');
  }});
  await d.probeAll(c);
  const route = localAgentStatusRoute(()=>c,d);
  const view = createStatusView(options => fetchLocalAgentStatuses({...options, environment:{ baseURI:'http://example.test/',pageOrigin:'http://example.test',fetch:(i,o)=>route.fetch(new Request(i,o)) }}));
  const load = view.load(false); await started.promise;
  assert.equal(view.snapshot().checkedAt,d.snapshot(c)?.checkedAt); assert.equal(view.snapshot().agents?.length,2); assert.equal(view.snapshot().busy,true);
  const delegate = d.probeAll(c,{dispatch:'auto'}); gate.resolve(); await Promise.all([load,delegate]);
  assert.equal(probes,4);
});

test('registered local delegate recovers without opening settings and distinguishes pre-start from post-start failures', async t => {
  const h = await NativeHarness.create();
  try {
    await h.unloadRouter();
    const cfg: ParsedRoutingConfig = createDefaultRoutingConfig(); cfg.localAgents = config();
    cfg.behavior.delegationMode = 'orchestrator';
    cfg.smart = { mode:'best-effort', reviewer:{provider:'offline', model:'review', allowScenarioData:true} };
    cfg.candidatePool = [];
    let outcome: Outcome = 'timeout', runs = 0, probes = 0, fail = false;
    const discovery = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], probeFn:async id => {probes++;return status(id,outcome);}});
    await discovery.probeAll(cfg.localAgents); // Prior negative observation, still within its five minutes.
    const stateDir = mkdtempSync(join(tmpdir(), 'dsh-la-recovery-'));
    t.after(() => rmSync(stateDir, { recursive: true, force: true }));
    const router = new TeamRouter(h.ctx, {routing:createVolatile(cfg),stateDir} as never, {
      localAgentDiscovery:discovery, localAgentRunner:async () => {
        runs++; if (fail) throw Error('ACP ended without a text response');
        return {response:'ok', durationMs:1};
      },
    });
    await router.start();
    try {
      const root = await h.lead('recovery');
      const {sections} = await h.ctx.systemPrompt.assemble({scope:root,agent:root});
      assert.match(sections.find(s=>s.name==='octopus:local-agents')?.text ?? '', /local_agent_delegate/);
      assert.ok(!sections.some(s => s.name === 'octopus:policy'));
      assert.equal(probes,2);
      const delegate = (extra = {}) => h.tool(root,'local_agent_delegate',{category:'scout',description:'local test',prompt:'inspect',run_in_background:false,...extra});
      await assert.rejects(delegate(),/readiness unconfirmed.*Report the blocker/); assert.equal(runs,0);
      outcome = 'missing'; await assert.rejects(delegate(),/No CLI task started.*missing-executable.*Report the blocker/);
      await assert.rejects(delegate({agent:'agy'}),/missing-executable.*Report the blocker/);
      outcome = 'ready'; await delegate(); assert.equal(runs,1);
      const before = probes;
      fail = true; await assert.rejects(delegate(),/ACP ended without a text response/);
      assert.equal(runs,2); assert.equal(before,probes);
    } finally { await router.stop(); }
  } finally { await h.close(); }
});

test('per-agent invalidateAgent/revalidateAgent and /status?refresh=1&agent=codex never re-probe or abort AGY/OpenCode', async () => {
  const { createGenericAcpAdapter } = await import('../src/adapter/agents/generic-acp-adapter.ts');
  const { createOpenCodeGenericAcpConfig } = await import('../src/core/generic-acp.ts');
  const fixtureOpenCodeAdapter = createGenericAcpAdapter(createOpenCodeGenericAcpConfig());
  const c = createDefaultLocalAgentsConfig();
  c.agents.codex.enabled = true;
  c.agents.agy.enabled = true;
  c.agents.opencode = { enabled: true };
  const counts: Record<string, number> = { codex: 0, agy: 0, opencode: 0 };
  let codexVersion = 1;
  const d = new LocalAgentDiscovery({
    adapters: [fixtureAgyAdapter, fixtureOpenCodeAdapter],
    probeFn: async id => {
      counts[id] = (counts[id] ?? 0) + 1;
      const base = status(id, 'ready');
      return id === 'codex'
        ? { ...base, version: `1.0.${codexVersion}` }
        : { ...base, version: `kept-${id}` };
    },
  });

  // Initial full probe populates all three agents.
  await d.probeAll(c);
  assert.deepEqual(counts, { codex: 1, agy: 1, opencode: 1 });
  assert.equal(d.snapshot(c)?.agents.find(a => a.id === 'codex')?.version, '1.0.1');

  // Targeted Codex invalidation + revalidation updates only Codex.
  codexVersion = 2;
  d.invalidateAgent('codex');
  await d.revalidateAgent(c, 'codex');
  assert.deepEqual(counts, { codex: 2, agy: 1, opencode: 1 });
  const afterTargeted = d.snapshot(c);
  assert.equal(afterTargeted?.agents.find(a => a.id === 'codex')?.version, '1.0.2');
  assert.equal(afterTargeted?.agents.find(a => a.id === 'agy')?.version, 'kept-agy');
  assert.equal(afterTargeted?.agents.find(a => a.id === 'opencode')?.version, 'kept-opencode');

  // Status route ?refresh=1&agent=codex force-refreshes only Codex and returns full snapshot.
  const route = localAgentStatusRoute(() => c, d);
  codexVersion = 3;
  const res = await route.fetch(new Request('http://example.test/api/octopus/status?refresh=1&agent=codex'));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(counts, { codex: 3, agy: 1, opencode: 1 });
  assert.equal(body.agents.find((a: LocalAgentStatus) => a.id === 'codex')?.version, '1.0.3');
  assert.equal(body.agents.find((a: LocalAgentStatus) => a.id === 'agy')?.version, 'kept-agy');
  assert.equal(body.agents.find((a: LocalAgentStatus) => a.id === 'opencode')?.version, 'kept-opencode');

  // Non-blocking ?refresh=1&snapshot=1&agent=codex kicks off Codex revalidation without blocking or re-probing others.
  codexVersion = 4;
  const snapRes = await route.fetch(new Request('http://example.test/api/octopus/status?refresh=1&snapshot=1&agent=codex'));
  assert.equal(snapRes.status, 200);
  const snapBody = await snapRes.json();
  assert.equal(snapBody.refreshing, true);
  await d.revalidateAgent(c, 'codex');
  assert.deepEqual(counts, { codex: 4, agy: 1, opencode: 1 });
  assert.equal(d.snapshot(c)?.agents.find(a => a.id === 'codex')?.version, '1.0.4');

  // Invalid agent query returns 400 without probing.
  const bad = await route.fetch(new Request('http://example.test/api/octopus/status?refresh=1&agent=nonexistent'));
  assert.equal(bad.status, 400);
  assert.deepEqual(counts, { codex: 4, agy: 1, opencode: 1 });
});

test('invalidateAgent aborts only the target agent inflight probe while preserving unrelated agents', async () => {
  const c = createDefaultLocalAgentsConfig();
  c.agents.codex.enabled = true;
  c.agents.agy.enabled = true;
  c.agents.opencode = { enabled: false };
  let codexAborted = false;
  let agyAborted = false;
  const agyGate = Promise.withResolvers<void>();
  const codexStarted = Promise.withResolvers<void>();
  const agyStarted = Promise.withResolvers<void>();
  let codexCalls = 0;
  let agyCalls = 0;

  const d = new LocalAgentDiscovery({
    adapters: [fixtureAgyAdapter],
    probeFn: async (id, _cfg, signal) => {
      if (id === 'codex') {
        codexCalls++;
        if (codexCalls === 1) {
          codexStarted.resolve();
          await new Promise<void>((_, reject) => {
            signal?.addEventListener('abort', () => {
              codexAborted = true;
              reject(new Error('aborted'));
            }, { once: true });
          });
        }
        return { ...status(id, 'ready'), version: 'codex-v2' };
      }
      if (id === 'agy') {
        agyCalls++;
        agyStarted.resolve();
        signal?.addEventListener('abort', () => { agyAborted = true; }, { once: true });
        await agyGate.promise;
        return { ...status(id, 'ready'), version: 'agy-v1' };
      }
      return status(id, 'ready');
    },
  });

  const all = d.probeAll(c).catch(() => {});
  await Promise.all([codexStarted.promise, agyStarted.promise]);
  d.invalidateAgent('codex');
  assert.equal(codexAborted, true);
  assert.equal(agyAborted, false);
  const revalidated = await d.revalidateAgent(c, 'codex');
  assert.equal(revalidated?.version, 'codex-v2');
  const agyJoin = d.revalidateAgent(c, 'agy');
  agyGate.resolve();
  await Promise.all([all, agyJoin]);
  assert.equal(agyAborted, false);
  assert.equal(agyCalls, 1, 'AGY inflight probe must be joined, never aborted or restarted');
  const snap = d.snapshot(c);
  assert.equal(snap?.agents.find(a => a.id === 'codex')?.version, 'codex-v2');
  assert.equal(snap?.agents.find(a => a.id === 'agy')?.version, 'agy-v1');
});
