import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createVolatile } from '@deepseek-ai/cosmokit';
import { createDefaultLocalAgentsConfig, type LocalAgentId, type LocalAgentStatus } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig, type ParsedRoutingConfig } from '../src/core/routing-policy.ts';
import { LocalAgentDiscovery, localAgentStatusRoute } from '../src/adapter/dsh/local-agent-discovery.ts';
import { TeamRouter } from '../src/adapter/dsh/runtime.ts';
import { createStatusView, fetchLocalAgentStatuses } from '../src/ui/local-agent-status.ts';
import { fixtureAgyAdapter, NativeHarness } from './helpers.ts';

function config() {
  const c = createDefaultLocalAgentsConfig();
  c.priority = 'local-first';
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

test('actual registered local-first delegate recovers without opening settings and distinguishes pre-start from post-start failures', async () => {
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
    const router = new TeamRouter(h.ctx, {routing:createVolatile(cfg),stateDir:`${h.directory}/recovery`} as never, {
      localAgentDiscovery:discovery, localAgentRunner:async () => {
        runs++; if (fail) throw Error('ACP ended without a text response');
        return {response:'ok', durationMs:1};
      },
    });
    await router.start();
    try {
      const root = await h.lead('recovery');
      const {sections} = await h.ctx.systemPrompt.assemble({scope:root,agent:root});
      assert.match(sections.find(s=>s.name==='octopus:local-agents')?.text ?? '', /local-first/);
      assert.match(sections.find(s=>s.name==='octopus:policy')?.text ?? '', /by default via `smart_subagent`/);
      assert.equal(probes,2);
      const delegate = (extra = {}) => h.tool(root,'local_agent_delegate',{category:'scout',description:'local test',prompt:'inspect',run_in_background:false,...extra});
      await assert.rejects(delegate(),/readiness unconfirmed.*Do not switch/); assert.equal(runs,0);
      outcome = 'missing'; await assert.rejects(delegate(),/No CLI task started.*missing-executable.*Report the reason/);
      await assert.rejects(delegate({agent:'agy'}),/missing-executable.*Do not switch/);
      outcome = 'ready'; await delegate(); assert.equal(runs,1);
      const before = probes;
      fail = true; await assert.rejects(delegate(),/ACP ended without a text response/);
      assert.equal(runs,2); assert.equal(before,probes);
    } finally { router.stop(); }
  } finally { await h.close(); }
});
