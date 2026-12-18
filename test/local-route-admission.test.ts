import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import { createEmbeddedAgyAdapter } from '../src/adapter/agents/agy-adapter.ts';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import type { AgentAdapter, LocalAgentExecutionRequest } from '../src/adapter/agents/types.ts';
import type { DelegatedTurnOptions } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import * as router from '../src/index.ts';
import { BUILTIN_AGENT_MANIFESTS, createDefaultHostCapabilitiesConfig, createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { NativeHarness, safeRouting } from './helpers.ts';

const neon = 'gemini-4-neon';
const task = {category:'visual-engineering',description:'Polish',prompt:'Review layout'};
const config = safeRouting();
async function fixture(discovery: LocalAgentDiscovery) {
  const h = await NativeHarness.create({}, { mountRouter: false });
  let runtime!: router.TeamRouter;
  const stateDir = await h.tempDir('dsh-octopus-lra-state-');
  h.routerFiber = await h.ctx.plugin({...router, apply:async(ctx,c)=>{
    runtime = new router.TeamRouter(ctx,c,{localAgentDiscovery:discovery});
    await runtime.start();
  }},{routing:config,stateDir}).await();
  const root = await h.lead();
  return {h,root,runtime};
}

function localInputsFixture() {
  const calls: LocalAgentExecutionRequest[] = [];
  const delegated: DelegatedTurnOptions[] = [];
  const state = { confined: true, probes: 0, image: true };
  const engine = {
    active: true, getConfig: () => ({enabled:true}), resolveBin: () => 'fixture', canConfine: () => state.confined,
    accounts: { getAccountStates: () => [{id:'one'}], isAccountEligible: () => true },
    pool: {
      getAccountHealthSnapshots: () => [{id:'one',label:'One',enabled:true,authStatus:'logged_in',families:{}}],
      refreshAccountQuota: async () => {}, refreshModels: async () => { state.probes++; },
      getStatus: () => ({models:[{value:neon,name:'Neon',efforts:[]}]}),
      getAccountCatalogSnapshot: () => ({models:[neon],complete:true,unsupportedModels:[],modelEfforts:{},image:state.image}),
    },
    delegation: { runReadOnly: async (_req: unknown, opts: DelegatedTurnOptions) => {
      delegated.push(opts);
      return {text:'done',acpSessionId:'fixture-acp'};
    } },
  };
  const endpoint = (agent: string, model: string) => ({channel:'local' as const,agent,model});
  const agy = endpoint('agy',neon), codex = endpoint('codex','gpt-6.2-sol');
  const adapter = (route: typeof codex): AgentAdapter => ({
    manifest: BUILTIN_AGENT_MANIFESTS.codex,
    async probe(entry) {
      return {id:route.agent,label:route.agent,enabled:entry.enabled,available:true,command:'fixture',probedAt:1,
        models:[{id:route.model,label:route.model,efforts:[],imageInput:true}]};
    },
    async executeTurn(req) { calls.push(req); return {response:'done',durationMs:1,threadId:'fixture-thread'}; },
  });
  const embedded = createEmbeddedAgyAdapter(engine as never);
  const registry = new AgentAdapterRegistry([adapter(codex), embedded]);
  const discovery = new LocalAgentDiscovery({adapterRegistry:registry});
  const localAgents = createDefaultLocalAgentsConfig();
  localAgents.hostCapabilities = { ...createDefaultHostCapabilitiesConfig(), enabled:false };
  return {calls,delegated,state,agy,codex,discovery,localAgents};
}

it('manual workbench starts still use either opted-out agent, while automatic starts find neither', async t => {
  const {calls,delegated,discovery,localAgents} = localInputsFixture();
  const {h,runtime,root} = await fixture(discovery);
  t.after(() => h.close());
  localAgents.agents.codex.autoParticipate = false;
  localAgents.agents.agy.autoParticipate = false;
  h.updatePolicy({routing:{...config,localAgents}});
  const tools = runtime.localAgents;
  const start = {sessionId:String(root.id),category:task.category,prompt:task.prompt};
  assert.equal((await tools.startRunFromUi(start)).ok,false);
  assert.equal(tools.tracker.list().length,0);
  for (const agent of ['codex','agy']) {
    const result = await tools.startRunFromUi({...start,agent});
    assert.ok(result.ok,JSON.stringify(result));
    await t.waitFor(() => assert.ok(tools.tracker.turnResult(result.runId,1)));
    assert.equal(tools.tracker.turnResult(result.runId,1)?.status,'completed');
    await h.idle(root);
  }
  assert.deepEqual([calls.length,delegated.length],[1,1]);
});
