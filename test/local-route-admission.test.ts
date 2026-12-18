import { UnsupportedModelError } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import { createEmbeddedAgyAdapter } from '../src/adapter/agents/agy-adapter.ts';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import type { AgentAdapter, LocalAgentExecutionRequest } from '../src/adapter/agents/types.ts';
import type { DelegatedTurnOptions } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { it } from 'node:test';
import * as router from '../src/index.ts';
import { hasOpenCodeExplicitTarget } from '../src/core/opencode.ts';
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
  const agy = endpoint('agy',neon), codex = endpoint('codex','gpt-6.2-sol'), opencode = endpoint('opencode','opencode/big-pickle');
  const adapter = (route: typeof codex): AgentAdapter => ({
    manifest: BUILTIN_AGENT_MANIFESTS[route.agent as 'codex' | 'opencode'],
    async probe(entry) {
      return {id:route.agent,label:route.agent,enabled:entry.enabled,available:true,command:'fixture',probedAt:1,
        ...(route.agent === 'opencode' && {version:'2.5.1'}),
        models:[{id:route.model,label:route.model,efforts:[],imageInput:true}]};
    },
    async executeTurn(req) { calls.push(req); return {response:'done',durationMs:1,threadId:'fixture-thread'}; },
  });
  const embedded = createEmbeddedAgyAdapter(engine as never);
  const registry = new AgentAdapterRegistry([adapter(codex), embedded, adapter(opencode)]);
  const discovery = new LocalAgentDiscovery({adapterRegistry:registry});
  const localAgents = createDefaultLocalAgentsConfig();
  localAgents.agents.opencode = {enabled:true};
  localAgents.hostCapabilities = { ...createDefaultHostCapabilitiesConfig(), enabled:false };
  return {calls,delegated,state,agy,codex,opencode,discovery,localAgents};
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

async function openCodeRoutes(t: import('node:test').TestContext) {
  const state = { price:'free' as 'free'|'paid'|'unknown', probes:0, fail:false, uncertain:false, revoked:false };
  const calls:LocalAgentExecutionRequest[]=[];
  const free='opencode/inspect', paid='opencode/review', accountId='oc-'+'1'.repeat(32);
  const adapter: AgentAdapter = {
    manifest: {...BUILTIN_AGENT_MANIFESTS.opencode,multiAccount:true},
    async probe() {
      state.probes++;
      if (state.uncertain) throw Error('inconclusive');
      const paidModels = state.price === 'paid' ? [paid, free] : [paid];
      return {id:'opencode',label:'OpenCode',enabled:true,available:true,command:process.execPath,version:'2.5.1',probedAt:Date.now(),
        models:[
          // A named-only option keeps the executor ready without being an automatic candidate.
          {id:'opencode/named',label:'Named',efforts:[],openCode:{anonymous:false,price:'free'}},
          {id:paid,label:'Review',efforts:[],openCode:{anonymous:false,price:'paid',origin:'zen'}},
          {id:free,label:'Inspect',efforts:[],openCode:{anonymous:state.price === 'free',price:state.price,
            ...(state.price === 'paid' && {origin:'zen' as const})}},
        ],accounts:state.revoked ? [] : [{accountId,explicitOnly:true,modelsComplete:true,models:[...paidModels,'opencode/named'],
          zenPaidUntil:Object.fromEntries(paidModels.map(id=>[id,Date.now()+60_000]))}]};
    },
    async executeTurn(req) {
      calls.push(req);
      if (state.fail) throw new Error('inconclusive after submission');
      return {threadId:'thread-'+calls.length,response:'done',durationMs:1};
    },
  };
  const discovery=new LocalAgentDiscovery({adapterRegistry:new AgentAdapterRegistry([adapter])});
  const f=await fixture(discovery);
  t.after(()=>f.h.close());
  const tools=f.runtime.localAgents;
  const localAgents=createDefaultLocalAgentsConfig();
  localAgents.writePolicy='read-only';
  localAgents.agents.opencode={enabled:true,command:process.execPath};
  const update=(rule?:import('../src/core/scenario-routing.ts').ScenarioRouteRule) =>
    f.h.updatePolicy({routing:{...config,localAgents,...(rule && {scenarioRoutes:{'frontend-visual':rule}})}});
  const finish=async (runId:string) => {
    await t.waitFor(()=>assert.ok(tools.tracker.turnResult(runId,1)));
    await f.h.idle(f.root);
    return tools.tracker.turnResult(runId,1)!;
  };
  return {...f,tools,discovery,update,finish,state,calls,free,paid,accountId,localAgents};
}

it('OpenCode manual HTTP preview and start require the same exact model and compatible key', async t=>{
  const {workbenchRoute}=await import('../src/adapter/dsh/local-agent-run-routes.ts');
  const {root,tools,update,calls,paid,free,accountId,finish}=await openCodeRoutes(t);
  update();
  const post=async (kind:'start'|'preview',args:object)=>{
    const route=workbenchRoute(kind,tools.routeActions());
    const body={category:task.category,agent:'opencode',model:paid,...args,
      ...(kind==='start' && {sessionId:root.id,prompt:'inspect'})};
    return (await route.fetch(new Request('https://offline.invalid'+route.path,{
      method:'POST',body:JSON.stringify(body),headers:{'content-type':'application/json'},
    }))).json();
  };
  for (const kind of ['preview','start'] as const) {
    for (const args of [{},{accountId:'missing'},{accountId,model:free},{accountId,model:'review'},{accountId,writeMode:'workspace-write'}])
      assert.equal((await post(kind,args)).ok,false);
  }
  assert.equal(calls.length,0);
  const preview=await post('preview',{accountId});
  assert.equal(preview.selection.accountId,accountId);
  assert.equal(preview.selection.model,paid);
  const result=await post('start',{accountId});
  assert.ok(result.ok,JSON.stringify(result));
  assert.equal((await finish(result.runId)).status,'completed');
  assert.deepEqual(calls.map(c=>[c.cliModel,c.accountId,c.allowWrite]),[[paid,accountId,false]]);
  assert.ok(hasOpenCodeExplicitTarget(calls[0]!,accountId,paid));
});
