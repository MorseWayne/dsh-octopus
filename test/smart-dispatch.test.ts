import { UnsupportedModelError } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import { createEmbeddedAgyAdapter } from '../src/adapter/agents/agy-adapter.ts';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import type { AgentAdapter, LocalAgentExecutionRequest } from '../src/adapter/agents/types.ts';
import type { DelegatedTurnOptions } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope';
import {defineTool, type ToolExecution, type ToolEnvironmentId} from '@deepseek-ai/dsh-tools';
import { ToolExecutionPipeline, ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { it } from 'node:test';
import * as nativeTool from '@deepseek-ai/dsh-tool-subagent';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import * as router from '../src/index.ts';
import { hasOpenCodeExplicitTarget } from '../src/core/opencode.ts';
import { SMART_TOOL } from '../src/adapter/dsh/reviewed-dispatch.ts';
import { delegationInput, smartTargetInput } from '../src/adapter/dsh/delegation-input.ts';
import { alpha4Coverage, type VerifiedPtcRoot } from '../src/adapter/dsh/reviewed-coverage.ts';
import { MODEL_EVIDENCE } from '../src/core/model-evidence.ts';
import { resolveActiveRegistry, requiredGrantPairs } from '../src/core/active-registry.ts';
import { parseRoutingConfig, routingConfigFingerprint } from '../src/core/routing-policy.ts';
import { BUILTIN_AGENT_MANIFESTS, createDefaultHostCapabilitiesConfig, createDefaultLocalAgentsConfig, scenarioPreviews } from '../src/core/local-agents.ts';
import { fixtureAgyAdapter, NativeHarness, OfflineAdapter, safeRouting } from './helpers.ts';

const acp = 'antigravity-acp', neon = 'gemini-4-neon';
const chosen = {provider:acp,model:neon};
const reviewer = {provider:'offline',model:'review',allowScenarioData:true} as const;
const smart = {mode:'best-effort', reviewer} as const;
const config = {...safeRouting(), behavior:{...safeRouting().behavior,strict:true,delegationMode:'orchestrator' as const},
  defaultTarget:{mode:'explicit' as const,provider:'offline',model:'fast',reasoningEffort:'high'},candidatePool:[chosen],smart};
const task = {category:'visual-engineering',workload:'visual',depth:'routine',focus:'interaction',name:'visual-child',description:'Visual polish',prompt:'PRIVATE_CHILD_TASK'};
const blankTarget = {provider:'', model:'', reasoningEffort:''};
const placeholders = {taskId:'', agent:'', model:'', accountId:'', requestedTarget:blankTarget};

it('parses best-effort with explicit selection (allowing legacy omitted reviewer on load); fixed category grants remain Mode A scoped',()=>{
  const parsed = parseRoutingConfig(config);
  assert.equal(parsed.reviewed,undefined); assert.deepEqual(parsed.smart,smart);
  assert.deepEqual(requiredGrantPairs(resolveActiveRegistry(parsed)),[]);
  const legacyNoReviewer = parseRoutingConfig({...config,smart:{mode:'best-effort'}});
  assert.deepEqual(legacyNoReviewer.smart,{mode:'best-effort'});
  // Mode A: explicit per-category fixed preferences still require grants while default categories use smart pool.
  const withFixed = parseRoutingConfig({...config, builtins:{...config.builtins, quick:{binding:{mode:'explicit',provider:'offline',model:'fast'}}}});
  assert.deepEqual(requiredGrantPairs(resolveActiveRegistry(withFixed)), [{provider:'offline',model:'fast'}]);
  assert.deepEqual(parsed.defaultTarget,config.defaultTarget);
  assert.notEqual(routingConfigFingerprint(parsed),routingConfigFingerprint({...parsed,smart:{...smart,reviewer:{...reviewer,model:'other'}}}));
  for(const invalid of [
    {...config,smart:{mode:'best-effort',reviewer:undefined}},
    {...config,smart:{mode:'strict',reviewer}},
    {...config,smart:{...smart,allowScenarioData:true}},
    {...config,smart:{...smart,reviewer:{...reviewer,allowScenarioData:false}}},
    {...config,smart:{...smart,reviewer:{...reviewer,effort:'high'}}},
  ]) assert.throws(()=>parseRoutingConfig(invalid),TypeError);
});

// Real agent, tool guard, tool admission, Team, native spawn and authorization projection.
// No actual ACP/API calls: adapters expose controlled live inventory, capabilities and streams.
async function fixture(team:boolean, grants=[chosen], testReviewer=true, local?: ConstructorParameters<typeof router.TeamRouter>[2]) {
  const h=await NativeHarness.create({routing:config},team);
  try {
    const bridge=new OfflineAdapter();
    bridge.listModels=async provider=>['strong',neon,'unresearched'].map(id=>({provider,id,name:id,inputModalities:['text' as const]}));
    bridge.efforts.set(neon,['low']); // No measured card at this exact effort; the public qualitative recipe is required.
    await h.unloadRouter();
    const registration = h.ctx.llm.registerAdapter([acp],bridge);
    h.fibers.push(await h.ctx.plugin(nativeTool,{provider:'spawn',modelSelection:true}));
    let runtime!: router.TeamRouter;
    h.routerFiber=await h.ctx.plugin({...router,apply:async(ctx,c)=>{
      const coverage=alpha4Coverage(ctx);
      if(testReviewer) coverage.assertReviewer=provider=>{
        if (provider !== 'offline') throw new Error(`Provider ${provider} is not a verified reviewer`);
      };
      runtime = new router.TeamRouter(ctx,c,{cards:MODEL_EVIDENCE,coverage,...local});
      await runtime.start();
    }},{routing:config,stateDir:join(h.directory,'routes')});
    const root=await h.lead('mixed',undefined,acp);
    if(grants.length) h.setRoutes(grants);
    const toolStep=ToolStep.capture(h.ctx.tools, root);
    let id=0;
    const invoke=async(name:string,args:object=task)=>{
      const out=await h.ctx.tools.execute({agent:root,toolStep:ToolStep.capture(h.ctx.tools, root),signal:h.signals.signal,calls:[{type:'tool-call',name,id:ToolCallId(`best-effort-${++id}`),arguments:JSON.stringify(args)}]});
      return out.results[0]!.result;
    };
    return {h,bridge,root,invoke,toolStep,registration,runtime};
  } catch(error){await h.close();throw error;}
}
for(const team of [false,true]) it(`uses a DSH scenario fallback and never invokes a reviewer (${team?'Team':'ordinary'})`,async t => {
  const {h,invoke}=await fixture(team); t.after(()=>h.close());
  h.updatePolicy({routing:{...config, smart:{mode:'best-effort'}, scenarioRoutes:{'frontend-visual':{
    primary:{channel:'dsh',provider:'missing',model:'offline'},fallback:{channel:'dsh',...chosen}}}}});
  const result=await invoke(SMART_TOOL);
  assert.equal(result.isError,false,JSON.stringify(result));
  assert.equal(result.value.selectedTarget.model,neon);
  assert.equal(result.value.explanation.excluded.length,1);
  assert.equal(h.adapter.requests.filter(r=>r.purpose==='octopus-review').length,0);
});
it('smart routing rejects incomplete standalone briefs before any target call', async t => {
  const {h,invoke} = await fixture(false); t.after(() => h.close());
  const route = {category:task.category, workload:task.workload, depth:task.depth};
  for (const fields of [{}, {prompt:'No title'}, {description:'No details'}]) {
    const result = await invoke(SMART_TOOL, {...route, ...fields});
    assert.equal(result.isError, true);
    assert.match(result.error.message, /not_started.*requires a task prompt and description/);
  }
  assert.equal(h.created.length, 1);
});

it('recognizes only exact placeholders and leaves the journal and explicit options untouched', () => {
  const raw = Object.freeze({taskId:'', agent:'', account_id:'', model:'', name:'', effort:'high',
    minContextTokens:0, requireTaskReport:false, fast:false, worktree:false, approval_policy:'review', resume_run_id:'abc'});
  const smart = delegationInput(raw, 'smart');
  const local = delegationInput(raw, 'local');
  assert.deepEqual({...smart, taskId:'', agent:'', model:'', name:''}, raw);
  assert.deepEqual({...local, agent:'', model:'', account_id:''}, raw);
  for (const key of ['agent','model','taskId','name']) assert.ok(!Object.hasOwn(smart,key));
  for (const key of ['agent','model','account_id']) assert.ok(!Object.hasOwn(local,key));
  assert.equal(smartTargetInput(blankTarget), undefined);
  for (const value of [{}, null, [], {...blankTarget, extra:''}, {...blankTarget, [Symbol()]:''},
    Object.create(blankTarget), Object.defineProperty({...blankTarget}, 'model', {get(){assert.fail('must not read accessors');}})]) {
    assert.throws(() => smartTargetInput(value), /Invalid requestedTarget/);
  }
});

it('routes the filled-out audit request like its sparse equivalent, preserving high and read-only search', async t => {
  const model = 'gpt-6.2-sol';
  const discovery = new LocalAgentDiscovery({ adapters:[fixtureAgyAdapter], probeFn:async id => ({
    id, label:id, enabled:true, available:id==='codex', signedIn:true, command:'fixture', probedAt:1,
    models:[{id:model,label:model,efforts:['high','xhigh']}],
  })});
  const calls:boolean[] = [];
  const {h,root,invoke,runtime} = await fixture(false,[chosen],false,{localAgentDiscovery:discovery,
    localAgentRunner:async req => {calls.push(req.allowWrite); return {durationMs:1,response:'done'};}});
  t.after(() => h.close());
  h.updatePolicy({routing:{...config, localAgents:{...createDefaultLocalAgentsConfig(),priority:'local-first'}}});
  const schema = h.ctx.tools.get(SMART_TOOL,root)!.parameters;
  assert.deepEqual([...schema.required].sort(), ['category','depth','workload']);
  const submitted:Record<string,unknown>[] = [];
  h.ctx.on('tools/pre-execute',(exec,next) => {
    if (exec.name === 'local_agent_delegate') submitted.push(exec.arguments);
    return next();
  });
  const constraints = {requiresShell:false,requiresDirectoryListing:true,requiresWorkspaceSearch:true,requiresImage:false,
    requiresResume:false,requiresWorktree:false,requiresStrictReadOnly:true,requiresMcpBridge:false};
  const audit = {category:'code-review', prompt:'Inspect the workspace without edits.', description:'架构审查',
    workload:'repository-code',depth:'complex',difficulty:'heavy',effort:'high',requireTaskReport:false,constraints,
    focus:'cross-module',image:false,minContextTokens:0,readPaths:[],imagePaths:[],name:'architecture-audit'};
  for (const input of [{...audit,...placeholders}, audit]) {
    const result = await invoke(SMART_TOOL,input);
    assert.equal(result.isError,false,JSON.stringify(result));
    assert.equal(result.value.channel,'local');
    const tracker = runtime.localAgents.tracker, id = result.value.runId;
    if (!tracker.turnResult(id,1)) await new Promise<void>(resolve => {
      const off = tracker.subscribe(() => {if (tracker.turnResult(id,1)) {off();resolve();}});
    });
    // Completion wakes the owner. Finish that native turn before the next standalone call.
    await h.idle(root);
  }
  assert.deepEqual(calls,[false,false]);
  assert.equal(submitted.length,2);
  assert.deepEqual(submitted[0],submitted[1]);
  assert.deepEqual(submitted[0]?.constraints,constraints);
  assert.equal(submitted[0]?.effort,'high');
});

it('never reroutes partial or invalid pins and gives a safe correction before starting a child', async t => {
  const {h,invoke,bridge} = await fixture(false); t.after(() => h.close());
  const lookup = t.mock.method(bridge,'listModels');
  const full = {...chosen,reasoningEffort:'low'};
  for (const key of Object.keys(full)) {
    for (const value of ['', ' ', 'PRIVATE*INVALID']) {
      const result = await invoke(SMART_TOOL,{...task,requestedTarget:{...full,[key]:value}});
      assert.equal(result.isError,true);
      assert.ok(result.error.message.includes(`not_started: Invalid requestedTarget.${key}. Omit requestedTarget`));
      assert.doesNotMatch(result.error.message,/PRIVATE|Routing setup failed/);
    }
  }
  for (const invalid of [{requestedTarget:{}},{requestedTarget:{provider:'',model:''}},
    {requestedTarget:{...blankTarget,other:''}},{requestedTarget:full,accountId:'pinned'},
    {agent:' '},{model:' '},{accountId:' '},{effort:' '},{taskId:' '},{name:' '},
    {taskId:'',prompt:''},{taskId:'',description:''}]) {
    const result = await invoke(SMART_TOOL,{...task,...invalid});
    assert.equal(result.isError,true,JSON.stringify(invalid));
  }
  assert.equal(lookup.mock.callCount(),0);
  assert.equal(h.created.length,1);
});

it('keeps the original logged smart call but omits empty overrides from the Team submission', async t => {
  const {h,root,bridge} = await fixture(true); t.after(() => h.close());
  const args = {...task,...placeholders,effort:'',name:''};
  const since = root.session.seq;
  let nested:unknown;
  h.ctx.on('tools/pre-execute',(exec,next) => {
    if (exec.name === 'octopus_delegate') nested = exec.arguments;
    return next();
  });
  bridge.callToolOnNextRequest(root.id,SMART_TOOL,args);
  await h.drive(root,'Delegate a check.');
  const events = root.session.snapshotEvents(since);
  const call = events.find(e => e.type === 'tool/call' && e.data.name === SMART_TOOL);
  assert.ok(call?.type === 'tool/call');
  assert.deepEqual(JSON.parse(call.data.arguments),args);
  assert.deepEqual(nested,{category:task.category,prompt:task.prompt,description:task.description});
  assert.equal(h.created.length,2);
});

it('keeps explicit DSH routes closed and only crosses channels for open DSH-first dispatch', async t => {
  const local = {channel:'local' as const,agent:'codex',model:'gpt-6.2-sol'};
  const endpoint = {channel:'dsh' as const,...chosen};
  const discovery = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], probeFn:async id => ({
    id, label:id, enabled:true, available:id === local.agent, signedIn:true, command:'fixture', probedAt:1,
    models:id === local.agent ? [{id:local.model,label:local.model,efforts:['high']}] : [],
  })});
  const runner = t.mock.fn(async () => ({durationMs:1,response:'unexpected local execution'}));
  const {h,bridge,invoke} = await fixture(false,[chosen],false,{localAgentDiscovery:discovery,localAgentRunner:runner});
  t.after(() => h.close());
  const discover = t.mock.method(discovery,'probeAll');
  const success = await invoke(SMART_TOOL);
  assert.equal(success.isError,false,JSON.stringify(success));
  assert.equal(success.value.selectedTarget.provider,acp);

  const catalog = t.mock.method(bridge,'listModels',async () => []);
  for (const policy of [
    {...config,builtins:{'visual-engineering':{binding:{mode:'explicit',...chosen}}}},
    {...config,scenarioRoutes:{'*':{primary:local},'frontend-visual':{primary:endpoint}}},
  ]) {
    h.updatePolicy({routing:policy});
    const denied = await invoke(SMART_TOOL);
    assert.equal(denied.isError,true,JSON.stringify(denied));
    assert.match(denied.error.message,/not_started.*No eligible authorized DSH model/);
  }
  const pinned = await invoke(SMART_TOOL,{...task,agent:local.agent,model:local.model});
  assert.equal(pinned.isError,true);
  assert.equal(discover.mock.callCount(),0,'DSH-only calls must never probe the local catalog');
  assert.equal(runner.mock.callCount(),0);
  h.updatePolicy({routing:{...config,scenarioRoutes:{engineering:{primary:local}}}});
  catalog.mock.mockImplementation(async()=>{throw Error('catalog disconnected')});
  const unknown = await invoke(SMART_TOOL);
  assert.equal(unknown.isError,true);
  assert.match(unknown.error.message,/DSH readiness unconfirmed/);
  assert.equal(discover.mock.callCount(),0);
  catalog.mock.mockImplementation(async()=>[]);
  const switched = await invoke(SMART_TOOL);
  assert.equal(switched.value.channel,'local');
  assert.match(switched.value.explanation.excluded.join(' '),/model offline/);
  assert.equal(h.created.length,2,'only the original authorized DSH child started');
});

it('dispatches a mixed DSH/local rule through the declared local tool and returns its run receipt',async t=>{
  let calls = 0;
  const model = 'gpt-6.2-sol';
  const discovery = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], probeFn:async id=>({id,label:id,enabled:true,available:id==='codex',
    signedIn:true,command:'fixture',probedAt:1,models:id==='codex'?[{id:model,label:model,efforts:['low','high']}]:[]})});
  await discovery.probeAll(createDefaultLocalAgentsConfig());
  const {h,invoke}=await fixture(false,[chosen],false,{localAgentDiscovery:discovery,
    localAgentRunner:async req=>{ calls++;assert.equal(req.cliModel,model);return {durationMs:1,response:'done'}; }});
  t.after(()=>h.close());
  h.updatePolicy({routing:{...config,scenarioRoutes:{'frontend-visual':{
    primary:{channel:'dsh',provider:'unavailable',model:'absent'},fallback:{channel:'local',agent:'codex',model}}}}});
  const result=await invoke(SMART_TOOL);
  assert.equal(result.isError,false,JSON.stringify(result));
  assert.equal(result.value.channel,'local');
  assert.ok(result.value.runId);
  assert.equal(result.value.explanation.chosen.agent,'codex');
  assert.equal(result.value.explanation.chosen.effort,'high');
  assert.ok(result.value.explanation.excluded.length);
  for(let i=0;i<100 && !calls;i++) await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(calls,1);
  assert.equal(h.created.length,1);
});
it('blocks a backend whose native tool waits for preflight after reading grants',async t=>{
  const {h,root}=await fixture(false);
  t.after(()=>h.close());
  const nativeFiber=h.fibers.find(f=>f.runtime?.name==='tool-subagent');
  assert.ok(nativeFiber);
  await nativeFiber.dispose();
  h.ctx.subagents.registerProvider({name:'fixture-external',capabilities:{agentOptions:true,depthLimit:true},
    start(){assert.fail('fixture must never start a real child');}});
  h.fibers.push(await h.ctx.plugin(nativeTool,{provider:'fixture-external',modelSelection:true}));
  const step=ToolStep.capture(h.ctx.tools,root);
  const execute=(name:string,args:object)=>h.ctx.tools.execute({agent:root,signal:h.signals.signal,toolStep:step,
    calls:[{type:'tool-call',name,id:ToolCallId('fixture-'+name),arguments:JSON.stringify(args)}]});
  let attempted=0;
  t.mock.method(h.ctx.subagents,'startActivation',()=>{attempted++;throw new Error('offline launch counter');});
  const managed=await execute(SMART_TOOL,task);
  assert.equal(managed.results[0]?.result.isError,true);
  assert.equal(attempted,0);
  // Observe the installed native ordering in isolation with a counter at its launch boundary.
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  const resolve=h.ctx.llm.resolveCallConfig.bind(h.ctx.llm);
  t.mock.method(h.ctx.llm,'resolveCallConfig',async(...args)=>{entered.resolve();await release.promise;return resolve(...args);});
  const raw=execute('subagent',{description:'offline',prompt:'offline',...chosen,reasoning_effort:'low'});
  await Promise.race([entered.promise,raw.then(()=>assert.fail('expected native route preflight'))]);
  h.setRoutes(undefined);
  release.resolve();await raw;
  assert.equal(attempted,1,'the native entry reached the counter after revocation');
  assert.equal(h.created.length,1);
});

it('refuses missing step evidence, a program-only step, and an ordinary target replaced during nomination',async t=>{
  const {h,root,bridge,invoke}=await fixture(false);
  t.after(()=>h.close());
  const wrapper=h.ctx.tools.get(SMART_TOOL,root)!;
  const nominal=async(toolStep?:ToolStep)=>h.ctx.tools.execute({agent:root,...toolStep?{toolStep}:{},signal:h.signals.signal,
    calls:[{type:'tool-call',name:SMART_TOOL,id:ToolCallId('test-step'),arguments:JSON.stringify(task)}]});
  assert.equal((await nominal()).results[0]?.result.isError,true);
  const program=defineTool({name:'run_code',description:'offline',parameters:{},output:{schema:{type:'json'},render:()=>[]},execute:async()=>null});
  assert.equal((await nominal(ToolStep.capture({getAll:()=>[program]},root))).results[0]?.result.isError,true);
  let substituted=0;
  const original=bridge.listModels.bind(bridge);
  let release: (()=>void)|undefined;
  t.mock.method(bridge,'listModels',async provider=>{
    if(!release) release=root.ctx.tools.register({...h.ctx.tools.get('subagent')!,execute:async()=>{substituted++;return null;}});
    return original(provider);
  });
  try {
    assert.equal((await invoke(SMART_TOOL)).isError,true);
    assert.ok(release, 'the replacement was registered during nomination');
    assert.equal(h.ctx.tools.get(SMART_TOOL,root),wrapper);
    assert.equal(substituted,0);assert.equal(h.created.length,1);
  } finally {release?.();}
});

it('reports a correlated host approval denial as not started',async t=>{
  const {h,invoke}=await fixture(false);t.after(()=>h.close());
  h.ctx.on('tools/pre-execute',(exec,next)=>exec.name==='subagent'?Promise.resolve({kind:'ask'}):next());
  h.fibers.push(await h.ctx.plugin(ctx=>ctx.provide('approval',{request:async()=>'rejected'} as never)));
  const denied=await invoke(SMART_TOOL);
  assert.equal(denied.isError,true);
  assert.match(denied.error.message,/^not_started:/);
  assert.match(denied.error.message,/APPROVAL_REJECTED.*no child was started/);
  assert.equal(h.created.length,1);
});

it('reports the witnessed dispatch stage when execution middleware concludes without calling the native body',async t=>{
  const {h,invoke}=await fixture(false); t.after(()=>h.close());
  h.ctx.on('tools/execute',(exec,next)=>exec.name==='subagent'
    ? Promise.resolve({isError:false as const,content:[],value:{kind:'activation',name:'not-started'}}) : next());
  const result=await invoke(SMART_TOOL);
  assert.equal(result.isError,true);
  assert.match(result.error.message,/native_body_not_invoked.*no child was started/);
  assert.equal(h.created.length,1);
});

for (const fixed of [false, true]) for (const change of ['refresh','removed','revoked','config'] as const) {
  it(`revalidates ${fixed?'fixed':'routed'} target after host approval: ${change}`, async t => {
    const {h,bridge,invoke} = await fixture(false);
    t.after(() => h.close());
    const settings = fixed ? {...config,builtins:{...config.builtins,quick:{binding:{mode:'explicit' as const,...chosen,reasoningEffort:'low'}}}} : config;
    h.updatePolicy({routing:settings});
    let asks = 0;
    h.ctx.on('tools/pre-execute',(exec,next) => exec.name==='subagent' ? Promise.resolve({kind:'ask'}) : next());
    h.fibers.push(await h.ctx.plugin(ctx=>ctx.provide('approval',{request:async()=>{
      asks++;
      if (change==='removed') t.mock.method(bridge,'listModels',async()=>[]);
      if (change==='revoked') h.setRoutes([{provider:'offline',model:'strong'}]);
      if (change==='config') h.updatePolicy({routing:{...settings,historyLimit:17}});
      h.ctx.emit('llm/models-updated',acp);
      return 'allowed-once';
    }} as never)));
    const result = await invoke(SMART_TOOL,{...task,category:fixed?'quick':task.category});
    assert.equal(asks,1);
    assert.equal(result.isError,change!=='refresh',JSON.stringify(result));
    assert.equal(h.created.length,change==='refresh'?2:1);
    if (result.isError) assert.match(result.error.message,change==='removed' ? /target_not_listed/ : change==='revoked' ? /authorization_changed/ : /config_changed/);
  });
}

it('reports distinct inner gate codes without forwarding private provider or approval text', async t => {
  const {h,invoke}=await fixture(false); t.after(()=>h.close());
  for (const [code,detail,expected] of [
    ['AUTO_REVIEW_FAILED','auto-review: the pending root call is missing or ambiguous in the session log','missing or ambiguous'],
    ['AUTO_REVIEW_FAILED','SECRET_PROVIDER_ERROR','AUTO_REVIEW_FAILED'],
    ...['AUTO_REVIEW_DENIED','APPROVAL_CANCELLED','APPROVAL_UNAVAILABLE','UNKNOWN_TOOL','ABORTED_BEFORE_DISPATCH'].map(code=>[code,'SECRET_PROVIDER_ERROR',code]),
  ]) {
    const stop=h.ctx.on('tools/pre-execute',(exec,next)=>exec.name==='subagent' ? Promise.resolve({kind:'deny',reason:detail,info:{code,name:'GateError',reason:'SECRET_UI_REASON'}}) : next());
    try {
      const result=await invoke(SMART_TOOL); assert.equal(result.isError,true);
      assert.ok(result.error.message.includes(code)); assert.ok(result.error.message.includes(expected));
      assert.match(result.error.message,/no child was started/); assert.doesNotMatch(result.error.message,/SECRET_/);
    } finally { stop(); }
  }
  assert.equal(h.created.length,1);
});

for (const [code, expected] of [
  ['AUTO_REVIEW_FAILED', 'AUTO_REVIEW_FAILED'],
  ['APPROVAL_REJECTED', 'APPROVAL_REJECTED'],
  ['INVALID_MODEL_SELECTION_SETTINGS', 'INVALID_MODEL_SELECTION_SETTINGS'],
  ['PRIVATE_UNKNOWN_CODE', 'validation_failed'],
] as const) it(`sanitizes ${code} from the before-dispatch check after approval`, async t => {
  const {h,bridge,invoke}=await fixture(false); t.after(()=>h.close());
  h.ctx.on('tools/pre-execute',(exec,next)=>exec.name==='subagent' ? Promise.resolve({kind:'ask'}) : next());
  let asks=0;
  h.fibers.push(await h.ctx.plugin(ctx=>ctx.provide('approval',{request:async()=>{
    asks++;
    // Only beforeDispatch refreshes this catalog. Fail its subsequent backend check, not the synchronous guard.
    const list=bridge.listModels.bind(bridge);
    t.mock.method(bridge,'listModels',async provider=>{
      t.mock.method(h.ctx.subagents,'getProvider',()=>{
        const message='PRIVATE_MESSAGE: auto-review: the pending root call is missing or ambiguous in the session log';
        throw Object.assign(new Error(message),{code,reason:'PRIVATE_REASON'});
      }, {times:1});
      return list(provider);
    });
    h.ctx.emit('llm/models-updated',acp);
    return 'allowed-once';
  }} as never)));
  const result=await invoke(SMART_TOOL);
  assert.equal(asks,1);
  assert.equal(result.isError,true);
  assert.ok(result.content.some(block=>block.type==='text' && block.text.includes(`denied submission [${expected}]; no child was started.`)),JSON.stringify(result));
  assert.doesNotMatch(JSON.stringify(result),/PRIVATE_|missing or ambiguous/);
  assert.equal(h.created.length,1);
});

for (const team of [true,false]) it(`one-time confirmation cannot restore revoked ${team?'Team':'ordinary'} grants`,async t=>{
  const {h,invoke}=await fixture(team);t.after(()=>h.close());
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  let approvals=0;
  h.fibers.push(await h.ctx.plugin(ctx=>ctx.provide('approval',{async request(){
    approvals++;entered.resolve();await release.promise;return 'allowed-once';
  }} as never)));
  const pending=invoke(SMART_TOOL,{...task,requestedTarget:{...chosen,reasoningEffort:'low'}});
  await Promise.race([entered.promise,pending.then(r=>assert.fail(JSON.stringify(r)))]);
  h.setRoutes(undefined);release.resolve();
  assert.equal((await pending).isError,true);assert.equal(approvals,1);
  assert.equal(h.created.length,1);assert.equal(h.adapter.requests.length,0);
});

it('admits the native model-selecting tool inherited from the active Web preset', async t => {
  const {h, root} = await fixture(false);
  t.after(() => h.close());
  const globalFiber = h.fibers.find(fiber => fiber.runtime?.name === 'tool-subagent');
  assert.ok(globalFiber);
  await globalFiber.dispose();
  // dsh-base supplies a plain global tool. The standard Web preset supplies its
  // own model-selecting definition under the same name for Agents in that preset.
  h.fibers.push(await h.ctx.plugin(nativeTool, {provider:'spawn', modelSelection:false}));
  const preset = {};
  const scope = createScope(h.ctx, preset);
  t.after(() => scope.dispose());
  await scope.ctx.plugin(nativeTool, {provider:'spawn', modelSelection:true});
  const dispatch = () => h.ctx.tools.execute({
    agent:root, signal:h.signals.signal, toolStep:ToolStep.capture(h.ctx.tools, root),
    calls:[{type:'tool-call',name:SMART_TOOL,id:ToolCallId('preset-dispatch'),arguments:JSON.stringify(task)}],
  });
  const beforeBinding = await dispatch();
  assert.match(beforeBinding.results[0]!.result.content[0]!.text, /does not expose provider\/model selection/);
  assert.equal(h.created.length,1);
  bindScopeParent(root, preset);
  const childTool = h.ctx.tools.get('subagent', root);
  assert.ok(childTool);
  assert.notEqual(childTool, h.ctx.tools.get('subagent'));
  const response = await dispatch();
  assert.equal(response.results[0]!.result.isError,false,JSON.stringify(response.results[0]!.result));
  assert.equal(h.created.length,2);

  // A live preset elsewhere cannot vouch for an Agent-local replacement, even
  // when that replacement was already declared in a fresh tool step.
  let replacements = 0;
  const undo = root.ctx.tools.register({...childTool, execute:async()=>{ replacements++; return null; }});
  try {
    assert.equal((await dispatch()).results[0]!.result.isError,true);
    assert.equal(replacements,0);
    assert.equal(h.created.length,2);
  } finally { undo(); }
});

it('dispatches smart_subagent in PTC (run_code) mode, supports parallel calls, and rejects mid-flight tool replacement', async t => {
  const fixedPair = { provider: 'offline', model: 'fast' };
  const h = await NativeHarness.create({ routing: config }, false);
  t.after(() => h.close());
  const bridge = new OfflineAdapter();
  bridge.listModels = async provider => ['strong', neon].map(id => ({ provider, id, name: id, inputModalities: ['text' as const] }));
  bridge.efforts.set(neon, ['low']);
  await h.unloadRouter();
  h.ctx.llm.registerAdapter([acp], bridge);
  h.fibers.push(await h.ctx.plugin(nativeTool, { provider: 'spawn', modelSelection: true }));

  const runCodeEntry = defineTool({
    name: 'run_code',
    description: 'PTC entry',
    parameters: {},
    output: { schema: { type: 'json' }, render: () => [] },
    execute: async () => null,
  });

  let rootAgent: Awaited<ReturnType<typeof h.lead>> | undefined;
  let stepBindings: readonly ReturnType<typeof h.ctx.tools.getAll>[number][] = [];
  let liveBindingsOverride: readonly ReturnType<typeof h.ctx.tools.getAll>[number][] | undefined;
  let throwOnListBindings = false;
  let activeRoot: { kind: 'ptc'; root: VerifiedPtcRoot } | undefined;
  const ptcRoot: VerifiedPtcRoot = {
    declaredBy: step => step?.declares(runCodeEntry) === true,
    bindings: (_scope, step) => {
      if (throwOnListBindings) throw new Error('unrelated duplicate dynamic tool in bindings()');
      if (step !== undefined) return stepBindings;
      return liveBindingsOverride ?? h.ctx.tools.getAll(rootAgent);
    },
    binding: (name, scope, step) => {
      const live = (liveBindingsOverride ?? h.ctx.tools.getAll(scope)).find(tool => tool.name === name);
      if (!live || step === undefined) return live;
      return stepBindings.find(tool => tool.name === name) === live ? live : undefined;
    },
  };
  activeRoot = { kind: 'ptc', root: ptcRoot };

  h.routerFiber = await h.ctx.plugin({
    ...router,
    apply: async (ctx, c) => {
      const base = alpha4Coverage(ctx);
      await new router.TeamRouter(ctx, c, {
        cards: MODEL_EVIDENCE,
        coverage: {
          ...base,
          auditedRoot: () => activeRoot,
          assertNativeRegistry: () => { throw new Error('Reviewed routing requires an audited alpha.4 native tool registry.'); },
          assertManagedRegistry: () => { if (!activeRoot) throw new Error('Managed routing requires an audited alpha.4 native or PTC tool registry.'); },
          assertReviewer: provider => {
            if (provider !== 'offline') throw new Error(`Provider ${provider} is not a verified reviewer`);
          },
          assertBackend: (agent, native, team) => {
            const liveSubagent = ptcRoot.binding?.('subagent', agent);
            assert.ok(native && native === liveSubagent, 'PTC live subagent must match');
            if (!team) base.assertBackend(agent, native, team);
          },
        },
      }).start();
    },
  }, { routing: { ...config, localAgents: { ...createDefaultLocalAgentsConfig(), agents: { codex: { enabled: false }, agy: { enabled: false } } }, builtins: { ...config.builtins, quick: { binding: { mode: 'explicit', provider: 'offline', model: 'fast', reasoningEffort: 'high' } } } }, stateDir: join(h.directory, 'routes') });

  rootAgent = await h.lead('ptc-root', undefined, acp);
  h.setRoutes([chosen, fixedPair]);

  // Snapshot PTC bindings and create a ToolStep whose ONLY root entry is `run_code`.
  stepBindings = h.ctx.tools.getAll(rootAgent);
  const ptcStep = ToolStep.capture({ getAll: () => [runCodeEntry] }, rootAgent);
  const smartDef = stepBindings.find(tool => tool.name === SMART_TOOL)!;
  assert.ok(smartDef);
  assert.equal(smartDef.isConcurrencySafe?.(task), true);
  assert.equal(smartDef.isConcurrencySafe?.({ ...task, requestedTarget: { ...chosen, reasoningEffort: 'low' } }), false);

  const ptcPipeline = new ToolExecutionPipeline(h.ctx, {
    get: (name, scope, step) => {
      if (scope !== rootAgent || !ptcRoot.declaredBy(step)) return undefined;
      return ptcRoot.binding?.(name, rootAgent, step);
    },
  });
  const outerRootCallId = ToolCallId('run-code-root-1');
  const outerParent = { token: Symbol('run_code') as ToolExecution['token'], environment: undefined };
  const callPtc = async (id: string, args: object) => {
    const prep = await ptcPipeline.prepare({
      callId: ToolCallId(id),
      rootCallId: outerRootCallId,
      parent: outerParent,
      name: SMART_TOOL,
      arguments: args,
      agent: rootAgent,
      toolStep: ptcStep,
      signal: h.signals.signal,
    });
    assert.equal(prep.kind, 'dispatch');
    const disp = await ptcPipeline.dispatch(prep.exec);
    return ptcPipeline.complete(prep.exec, disp);
  };

  const observedInnerPre: Array<{ rootCallId: unknown; parent: unknown; schemaName: string | undefined; name: string }> = [];
  const stopPreObserver = h.ctx.on('tools/pre-execute', (exec, next) => {
    if (exec.name === 'subagent') {
      assert.ok(exec.parent);
      const changedParent = { ...exec.parent, environment: { id: 'other' as ToolEnvironmentId, cwd: '/fixture' } };
      assert.match(h.ctx.tools.checkGuards({ ...exec, parent: changedParent })?.reason ?? '', /Invalid reviewed delegation receipt/);
      observedInnerPre.push({ rootCallId: exec.rootCallId, parent: exec.parent, schemaName: exec.schema?.name, name: exec.name });
    }
    return next();
  });

  // Unrelated duplicate tool causing bindings() to throw must not break single-name lookup.
  throwOnListBindings = true;

  // Run one smart-routed call and one Mode A fixed call concurrently through PTC.
  const [smartRes, fixedRes] = await Promise.all([
    callPtc('ptc-smart-1', { ...task, name: 'ptc-smart-child' }),
    callPtc('ptc-fixed-1', { ...task, category: 'quick', name: 'ptc-fixed-child' }),
  ]);
  assert.equal(smartRes.isError, false, JSON.stringify(smartRes));
  assert.equal(fixedRes.isError, false, JSON.stringify(fixedRes));
  assert.equal(smartRes.value.status,'accepted'); assert.equal(fixedRes.value.status,'accepted');
  assert.equal(smartRes.value.selectedTarget.model,neon);assert.equal(fixedRes.value.selectedTarget.model,fixedPair.model);
  assert.doesNotMatch(JSON.stringify(smartRes.content),/reviewedCandidates|nominationReason/);
  assert.equal(h.created.length, 3);
  assert.equal(h.adapter.requests.filter(r => r.purpose === 'octopus-review').length, 0);

  // Nested PTC inner calls carry outer rootCallId, parent token, and projected schema, and log matched PTC events.
  assert.equal(observedInnerPre.length, 2);
  for (const seen of observedInnerPre) {
    assert.equal(seen.rootCallId, outerRootCallId);
    assert.deepEqual(seen.parent, outerParent);
    assert.equal(seen.schemaName, 'subagent');
  }
  const ptcEvents = rootAgent.session.snapshotEvents().filter(e => e.type === 'tool/ptc-dispatch-start' || e.type === 'tool/ptc-dispatch');
  const ptcStarts = ptcEvents.filter(e => e.type === 'tool/ptc-dispatch-start');
  const ptcSettles = ptcEvents.filter(e => e.type === 'tool/ptc-dispatch');
  assert.equal(ptcStarts.length, 2);
  assert.equal(ptcSettles.length, 2);
  for (const start of ptcStarts) {
    const data = start.data as { rootCallId: string; parentCallId: string; subCallId: string; name: string };
    assert.equal(data.rootCallId, outerRootCallId);
    assert.equal(data.parentCallId, outerRootCallId);
    assert.equal(data.name, 'subagent');
    const settle = ptcSettles.find(e => (e.data as { subCallId: string }).subCallId === data.subCallId);
    assert.ok(settle, 'every tool/ptc-dispatch-start must pair with tool/ptc-dispatch');
    assert.equal((settle.data as { isError: boolean }).isError, false);
  }
  stopPreObserver();

  // Mid-flight withdrawal of `subagent` in PTC bindings must still block dispatch.
  liveBindingsOverride = stepBindings.filter(tool => tool.name !== 'subagent');
  const blocked = await callPtc('ptc-withdrawn', { ...task, name: 'ptc-blocked' });
  assert.equal(blocked.isError, true);
  assert.equal(h.created.length, 3);
  liveBindingsOverride = undefined;

  // Mid-flight PTC root swap during async tools/execute (after guard consumed the ticket) must start ZERO children.
  {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const stopExec = h.ctx.on('tools/execute', async (exec, next) => {
      if (exec.name === 'subagent') {
        entered.resolve();
        await release.promise;
      }
      return next();
    });
    const pending = callPtc('ptc-root-swap', { ...task, category: 'quick', name: 'ptc-never-started' });
    await entered.promise;
    activeRoot = undefined;
    release.resolve();
    const swapped = await pending;
    stopExec();
    activeRoot = { kind: 'ptc', root: ptcRoot };
    assert.equal(swapped.isError, true);
    assert.match(swapped.error.message, /no child was started/);
    assert.equal(h.created.length, 3);
  }

  // Mid-flight withdrawal of `smart_subagent` during async tools/execute must also start ZERO children.
  {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const stopExec = h.ctx.on('tools/execute', async (exec, next) => {
      if (exec.name === 'subagent') {
        entered.resolve();
        await release.promise;
      }
      return next();
    });
    const pending = callPtc('ptc-wrapper-drop', { ...task, category: 'quick', name: 'ptc-wrapper-dropped' });
    await entered.promise;
    liveBindingsOverride = stepBindings.filter(tool => tool.name !== SMART_TOOL);
    release.resolve();
    const dropped = await pending;
    stopExec();
    liveBindingsOverride = undefined;
    assert.equal(dropped.isError, true);
    assert.match(dropped.error.message, /no child was started/);
    assert.equal(h.created.length, 3);
  }

  // Auto Review pre-execute denial is reported as not started and starts ZERO children.
  {
    const stopDeny = h.ctx.on('tools/pre-execute', (exec, next) =>
      exec.name === 'subagent'
        ? Promise.resolve({ kind: 'deny' as const, reason: 'Auto review rejected tool "subagent"; its body was not executed', info: { name: 'AutoReviewDeniedError', code: 'AUTO_REVIEW_DENIED' } })
        : next(),
    );
    const denied = await callPtc('ptc-auto-deny', { ...task, category: 'quick', name: 'ptc-auto-denied' });
    stopDeny();
    assert.equal(denied.isError, true);
    assert.match(denied.error.message, /^not_started:/);
    assert.match(denied.error.message, /no child was started/);
    assert.equal(h.created.length, 3);
    const lastSettle = rootAgent.session.snapshotEvents().filter(e => e.type === 'tool/ptc-dispatch').at(-1);
    assert.equal((lastSettle?.data as { isError: boolean; error?: { code: string } })?.isError, true);
    assert.equal((lastSettle?.data as { error?: { code: string } })?.error?.code, 'AUTO_REVIEW_DENIED');
  }
});

const hostAnchor = process.env.DSH_INSTALL_DIR;
const hostOnly = { skip: !hostAnchor && 'Set DSH_INSTALL_DIR to an installed alpha.4 CLI' };

it('recognizes the released alpha.4 PtcToolRegistry class via alpha4Coverage (managed allowed, strict native rejected)', hostOnly, async t => {
  const req = createRequire(join(hostAnchor!, 'package.json'));
  const { PtcToolRegistry } = req('@deepseek-ai/dsh-tool-registry-ptc');
  const h = await NativeHarness.create({ routing: config }, false);
  t.after(() => h.close());
  const root = await h.lead('ptc-live');
  const ptc = new PtcToolRegistry(h.ctx, { name: 'run_code' });
  const fakeCtx = {
    ...h.ctx,
    tools: { ...h.ctx.tools, selectRoot: () => ptc },
  };
  const coverage = alpha4Coverage(fakeCtx as never);
  assert.equal(coverage.auditedRoot?.(root)?.kind, 'ptc');
  assert.doesNotThrow(() => coverage.assertManagedRegistry?.(root));
  assert.throws(() => coverage.assertNativeRegistry(root), /Reviewed routing requires an audited alpha\.4 native tool registry/);
});

for (const team of [false, true]) {
  it(`runs real alpha.4 PtcToolRegistry + experimental-auto-review end-to-end (${team ? 'Team' : 'ordinary'})`, hostOnly, async t => {
    const req = createRequire(join(hostAnchor!, 'package.json'));
    const { PtcToolRegistry } = req('@deepseek-ai/dsh-tool-registry-ptc');
    for (const pkg of ['dsh-tool-registry-ptc', 'dsh-experimental-auto-review']) {
      assert.equal(req(`@deepseek-ai/${pkg}/package.json`).version, '0.2.3-alpha.4');
    }
    const autoReviewPlugin = req('@deepseek-ai/dsh-experimental-auto-review');

    const fixedPair = { provider: 'offline', model: 'fast' };
    const e2eConfig = {
      ...config,
      builtins: { ...config.builtins, quick: { binding: { mode: 'explicit' as const, provider: 'offline', model: 'fast', reasoningEffort: 'high' } } },
    };
    const h = await NativeHarness.create({ routing: e2eConfig }, team);
    t.after(() => h.close());

    const bridge = new OfflineAdapter();
    bridge.listModels = async provider => ['strong', neon].map(id => ({ provider, id, name: id, inputModalities: ['text' as const] }));
    bridge.efforts.set(neon, ['low']);
    await h.unloadRouter();
    h.ctx.llm.registerAdapter([acp], bridge);

    // Provide minimal approval + permissionPresets services required by real experimental-auto-review.
    const sessionPresets = new WeakMap<object, string>();
    h.fibers.push(await h.ctx.plugin(ctx => {
      ctx.provide('approval', { overrideOf: () => 'never' } as never);
      ctx.provide('permissionPresets', {
        current: (session: object) => sessionPresets.get(session) ?? 'auto',
        set: (session: object, preset: string) => { sessionPresets.set(session, preset); },
        registerAuto: () => () => {},
      } as never);
    }));
    h.fibers.push(await h.ctx.plugin(autoReviewPlugin));

    h.fibers.push(await h.ctx.plugin(nativeTool, { provider: 'spawn', modelSelection: true }));
    h.routerFiber = await h.ctx.plugin({
      ...router,
      apply: async (ctx, c) => {
        const coverage = alpha4Coverage(ctx);
        coverage.assertReviewer = provider => {
          if (provider !== 'offline') throw new Error(`Provider ${provider} is not a verified reviewer`);
        };
        await new router.TeamRouter(ctx, c, { cards: MODEL_EVIDENCE, coverage }).start();
      },
    }, { routing: e2eConfig, stateDir: join(h.directory, 'routes') });

    // Intercept auto-review LLM calls to inspect what Auto Review receives and control allow/deny verdicts.
    let autoDenySubagent = false;
    const autoReviewSeen: string[] = [];
    const baseStream = bridge.stream.bind(bridge);
    bridge.stream = async function* (options) {
      if (options.purpose === 'auto-review') {
        const lastMsg = options.messages.at(-1);
        const lastText = lastMsg?.content[0]?.type === 'text' ? lastMsg.content[0].text : '';
        autoReviewSeen.push(lastText);
        const isTarget = lastText.includes(team ? '"name": "octopus_delegate"' : '"name": "subagent"');
        const text = autoDenySubagent && isTarget
          ? '{"risk":"high","decision":"deny","reason":"blocked by e2e auto policy"}'
          : '{"risk":"low","decision":"allow"}';
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: 'stop' } };
        return;
      }
      yield* baseStream(options);
    };

    // Mount a real PtcToolRegistry on an isolated preset scope with an in-process TypeScript runtime stub.
    const preset = {};
    const scope = createScope(h.ctx, preset);
    t.after(() => scope.dispose());
    const stubRuntime = {
      language: 'typescript',
      isolation: 'in-process-test',
      programFormat: 'function-body' as const,
      retainsState: false,
      release: async () => {},
      resolve: (request: Record<string, unknown>) => ({ ...request, timeoutMs: 60_000 }),
      run: async (spec: { program: string; bindings: Array<{ functions: Record<string, (args: unknown) => Promise<unknown>> }> }) => {
        const tools = spec.bindings[0]!.functions;
        const call = JSON.parse(spec.program) as { tool: string; args: Record<string, unknown> };
        try {
          const value = await tools[call.tool]!(call.args);
          return { output: [{ type: 'text' as const, text: JSON.stringify(value) }], outputTruncated: false };
        } catch (error) {
          return {
            output: [],
            outputTruncated: false,
            error: { kind: 'runtime' as const, message: error instanceof Error ? error.message : String(error) },
          };
        }
      },
    };
    let ptc!: InstanceType<typeof PtcToolRegistry>;
    await scope.ctx.plugin({
      inject: ['tools', 'systemPrompt'],
      apply: (ctx: typeof h.ctx) => {
        ptc = new PtcToolRegistry(ctx, { name: 'run_code', runtime: stubRuntime });
        ptc.mountRoot();
      },
    });

    const root = await h.lead(team ? 'ptc-auto-team' : 'ptc-auto-ord', undefined, acp);
    bindScopeParent(root, preset);
    h.setRoutes([chosen, fixedPair]);
    (h.ctx as unknown as { permissionPresets: { set(session: unknown, preset: string): void } }).permissionPresets.set(root.session, 'auto');

    // Verify alpha4Coverage recognizes the real mounted PtcToolRegistry.
    assert.equal(alpha4Coverage(h.ctx).auditedRoot?.(root)?.kind, 'ptc');

    let stepNum = 0;
    const runPtcCall = async (args: Record<string, unknown>, addConflictBeforeExec = false) => {
      const step = ToolStep.capture(h.ctx.tools, root);
      // Pin step bindings first (just as renderSdk does before the LLM step).
      ptc.bindings(root, step);
      let undoConflict: (() => void) | undefined;
      if (addConflictBeforeExec) {
        // Dynamic included registries introducing an unrelated duplicate tool mid-step make ptc.bindings(root)
        // throw ToolCompositionError, while single-name lookup for smart_subagent/subagent must keep working.
        const dupA = defineTool({
          name: 'unrelated_dup_tool',
          description: 'a',
          parameters: {},
          output: { schema: { type: 'json' }, render: () => [] },
          execute: async () => null,
        });
        const dupB = defineTool({
          name: 'unrelated_dup_tool',
          description: 'b',
          parameters: {},
          output: { schema: { type: 'json' }, render: () => [] },
          execute: async () => null,
        });
        let conflictActive = false;
        const srcA = { get: (n: string) => conflictActive && n === 'unrelated_dup_tool' ? dupA : undefined, getAll: () => conflictActive ? [dupA] : [] };
        const srcB = { get: (n: string) => conflictActive && n === 'unrelated_dup_tool' ? dupB : undefined, getAll: () => conflictActive ? [dupB] : [] };
        const u1 = ptc.include(srcA);
        const u2 = ptc.include(srcB);
        conflictActive = true;
        assert.throws(() => ptc.bindings(root), /unrelated_dup_tool/);
        undoConflict = () => { conflictActive = false; u2(); u1(); };
      }
      try {
        const callId = ToolCallId(`run-code-e2e-${++stepNum}`);
        const rawArgs = JSON.stringify({ code: JSON.stringify({ tool: SMART_TOOL, args }), description: 'Run smart_subagent in PTC' });
        root.session.append('turn/start', { turn: stepNum });
        root.session.append('step/start', { turn: stepNum, step: 1 });
        if (stepNum === 1) {
          root.session.append('request/header', { header: { config: { provider: acp, model: neon } }, reason: 'initial' } as never);
        }
        root.session.append('user/message', {
          content: [{ type: 'text', text: 'Delegate the visual polish task' }],
          source: { kind: 'user' },
        }, { surfaceOp: 'append' });
        root.session.append('assistant/message', {
          turn: stepNum,
          step: 1,
          message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'run_code', arguments: rawArgs }] },
        } as never, { surfaceOp: 'append' });
        root.session.append('tool/call', { turn: stepNum, step: 1, callId, name: 'run_code', arguments: rawArgs } as never);
        const batch = await h.ctx.tools.execute({
          agent: root,
          signal: h.signals.signal,
          toolStep: step,
          calls: [{ type: 'tool-call', id: callId, name: 'run_code', arguments: rawArgs }],
        });
        root.session.append('step/end', { turn: stepNum, step: 1 } as never);
        root.session.append('turn/end', { turn: stepNum } as never);
        return batch.results[0]!.result;
      } finally {
        undoConflict?.();
      }
    };

    // 1. Auto Review allows BOTH smart_subagent AND nested subagent/octopus_delegate, even with an unrelated duplicate tool collision.
    const allowed = await runPtcCall({ ...task, name: 'ptc-e2e-child' }, true);
    assert.equal(allowed.isError, false, JSON.stringify(allowed));
    assert.equal(h.created.length, 2);
    assert.ok(autoReviewSeen.some(text => text.includes(`"name": "${SMART_TOOL}"`)), 'Auto Review saw outer smart_subagent');
    assert.ok(autoReviewSeen.some(text => text.includes(team ? '"name": "octopus_delegate"' : '"name": "subagent"')), 'Auto Review saw inner delegation tool with real arguments');

    // 2. When Auto Review denies the inner delegation tool, smart_subagent reports no child started and launches ZERO children.
    autoDenySubagent = true;
    const denied = await runPtcCall({ ...task, category: 'quick', name: 'ptc-e2e-denied' });
    assert.equal(denied.isError, true);
    assert.match(JSON.stringify(denied), /no child was started/);
    assert.equal(h.created.length, 2);

    autoDenySubagent = false;
    const append = root.session.append.bind(root.session);
    let rejectedWrites = 0;
    const targetTool = team ? 'octopus_delegate' : 'subagent';
    t.mock.method(root.session, 'append', (type, data, ...options) => {
      if (type === 'tool/ptc-dispatch' && data.name === targetTool) {
        rejectedWrites++;
        throw new Error('PRIVATE_STORAGE_ERROR');
      }
      return append(type, data, ...options);
    });
    const partial = await runPtcCall({ ...task, category: 'quick', name: 'ptc-log-failed' });
    assert.equal(rejectedWrites, 1);
    assert.equal(h.created.length, 3, 'the final log failure starts exactly one additional child');
    assert.equal(partial.isError, true);
    const message = partial.content.map(block => block.text).join(' ');
    assert.match(message, /accepted_with_error \(child=ptc-log-failed/);
    if (team) assert.match(message, /executionId=[^), ]+/);
    assert.match(message, /final dispatch record could not be written/);
    assert.match(message, /Do not resubmit/);
    assert.doesNotMatch(message, /not_started|PRIVATE_STORAGE_ERROR/);
  });
}

for (const change of ['refreshed', 'removed'] as const) {
  it(`handles ${change} during Mode A fixed-preference smart preflight`, async t => {
    const fixedConfig = {
      ...config,
      builtins: {
        ...config.builtins,
        quick: { binding: { mode: 'explicit' as const, provider: acp, model: neon, reasoningEffort: 'low' } },
      },
    };
    const h = await NativeHarness.create({ routing: fixedConfig }, false);
    t.after(() => h.close());
    const bridge = new OfflineAdapter();
    const baseList = async (provider: string) => ['strong', neon].map(id => ({ provider, id, name: id, inputModalities: ['text' as const] }));
    let first = true, removed = false;
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    bridge.listModels = async provider => {
      if (first) {
        first = false;
        entered.resolve();
        await release.promise;
      }
      return removed ? [] : baseList(provider);
    };
    bridge.efforts.set(neon, ['low']);
    await h.unloadRouter();
    h.ctx.llm.registerAdapter([acp], bridge);
    h.fibers.push(await h.ctx.plugin(nativeTool, { provider: 'spawn', modelSelection: true }));
    h.routerFiber = await h.ctx.plugin({
      ...router,
      apply: async (ctx, c) => {
        const coverage = alpha4Coverage(ctx);
        coverage.assertReviewer = provider => { if (provider !== 'offline') throw new Error(`Provider ${provider} is not a verified reviewer`); };
        await new router.TeamRouter(ctx, c, { cards: MODEL_EVIDENCE, coverage }).start();
      },
    }, { routing: fixedConfig, stateDir: join(h.directory, 'routes') });
    const root = await h.lead('fixed-refresh', undefined, acp);
    h.setRoutes([chosen]);
    const toolStep = ToolStep.capture(h.ctx.tools, root);
    const pending = h.ctx.tools.execute({
      agent: root,
      toolStep,
      signal: h.signals.signal,
      calls: [{ type: 'tool-call', name: SMART_TOOL, id: ToolCallId('fixed-refresh-1'), arguments: JSON.stringify({ ...task, category: 'quick' }) }],
    });
    await entered.promise;
    removed = change === 'removed';
    h.ctx.emit('llm/models-updated', acp);
    release.resolve();
    const out = await pending;
    const res = out.results[0]!.result;
    const allowed = change === 'refreshed';
    assert.equal(res.isError, !allowed, JSON.stringify(res));
    assert.equal(h.created.length, allowed ? 2 : 1);
  });
}

it('changes effort presets without replacing a legacy explicit default with another authorized model',async t=>{
  const dsh = {provider:'offline',model:'fast'};
  const {h,invoke}=await fixture(false,[chosen,dsh]);
  t.after(()=>h.close());
  h.adapter.efforts.set('fast',['low','medium','high']);
  for (const preset of ['balanced','fast'] as const) {
    h.updatePolicy({routing:{...safeRouting(),defaultTarget:{mode:'explicit',...dsh},effortProfile:{preset}}});
    const res = await invoke(SMART_TOOL,{...task,name:'default-'+preset});
    assert.equal(res.isError,false,JSON.stringify(res));
    assert.deepEqual(res.value.selectedTarget,{mode:'explicit',...dsh,reasoningEffort:preset==='fast'?'medium':'high'});
  }
});

it('confirms the resolved tuple for each one-time DSH spelling and submits nothing after denial',async t=>{
  const {h,invoke}=await fixture(false);
  t.after(()=>h.close());
  const reasons:string[] = [];
  let approved = false;
  h.fibers.push(await h.ctx.plugin(ctx=>ctx.provide('approval',{async request(req:{reason:string}){
    reasons.push(req.reason); return approved ? 'allowed-once' : 'rejected';
  }} as never)));
  for (const override of [{model:neon},{effort:'low'},{model:neon,effort:'low'},{requestedTarget:{...chosen,reasoningEffort:'low'}},
    {...placeholders,effort:'low'}, {...placeholders,effort:'',requestedTarget:{...chosen,reasoningEffort:'low'}}]) {
    const res = await invoke(SMART_TOOL,{...task,...override});
    assert.equal(res.isError,true);
    assert.match(res.error.message,/not confirmed/);
  }
  assert.equal(reasons.length,6);
  assert.equal(new Set(reasons).size,1);
  assert.ok(reasons[0]!.includes(JSON.stringify([acp,neon,'low'])));
  assert.equal(h.created.length,1);
  approved = true;
  const accepted = await invoke(SMART_TOOL,{...task,model:neon});
  assert.equal(accepted.isError,false,JSON.stringify(accepted));
  assert.equal(reasons.length,7);
  assert.deepEqual(accepted.value.selectedTarget,{mode:'explicit',...chosen,reasoningEffort:'low'});
  assert.equal(h.created.length,2);
});

it('stops at the configured endpoints even with other live models on the allowlist',async t=>{
  const {h,invoke}=await fixture(false,[chosen,{provider:acp,model:'missing'},{provider:'offline',model:'missing'},{provider:'offline',model:'fast'}]);
  t.after(()=>h.close());
  for (const fallback of [undefined,{channel:'dsh' as const,provider:'offline',model:'missing'}]) {
    h.updatePolicy({routing:{...config,scenarioRoutes:{'frontend-visual':{
      primary:{channel:'dsh',provider:acp,model:'missing'},...(fallback && {fallback})}}}});
    const res = await invoke(SMART_TOOL);
    assert.equal(res.isError,true);
    assert.match(res.error.message,/model offline/);
    assert.equal(h.created.length,1);
  }
});

it('gives the fallback its own preflight budget after the primary catalog times out',async t=>{
  const backup = {provider:'offline',model:'fast'};
  const {h,bridge,invoke}=await fixture(false,[chosen,backup]);t.after(()=>h.close());
  h.updatePolicy({routing:{...config,scenarioRoutes:{'frontend-visual':{
    primary:{channel:'dsh',...chosen},fallback:{channel:'dsh',...backup}}}}});
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  let window:AbortController;
  t.mock.method(AbortSignal,'timeout',(ms:number)=>{
    if (ms !== 20_000) return timeout(ms);
    window = new AbortController();
    return window.signal;
  });
  t.mock.method(bridge,'listModels',async ()=>{
    queueMicrotask(()=>window.abort());
    return new Promise<never>(()=>{});
  });
  const res = await invoke(SMART_TOOL);
  assert.equal(res.isError,false,JSON.stringify(res));
  assert.equal(res.value.selectedTarget.provider,backup.provider);
  assert.match(res.value.explanation.excluded[0],/timed out/);
});

it('binds a sparse smart call to the approved Team arguments and never reroutes a changed supplement', async t => {
  const {h, root, invoke} = await fixture(true); t.after(() => h.close());
  h.updatePolicy({routing:{...config, scenarioRoutes:{'frontend-visual':{primary:{channel:'dsh',...chosen}}}}});
  const card = await h.ctx.agentTeams.createTask(root, {subject:'Inspect layout', description:'Acceptance: all labels fit.'});
  const args = {category:task.category, workload:task.workload, depth:task.depth, taskId:card.id};
  let innerCalls = 0;
  const dispose = h.ctx.on('tools/execute', (exec,next) => {
    if (exec.name === 'octopus_delegate') {
      innerCalls++;
      Object.assign(exec, {arguments:{...exec.arguments, prompt:'Changed after approval'}});
    }
    return next();
  });
  const refused = await invoke(SMART_TOOL, args);
  assert.equal(refused.isError, true);
  assert.match(refused.error.message, /not_started.*team_binding_changed/);
  assert.equal(innerCalls, 1);
  assert.deepEqual((await h.status(root)).executions, []);
  assert.equal(h.created.length, 1);
  dispose();
  const accepted = await invoke(SMART_TOOL, {...args, prompt:'Include mobile.'});
  assert.equal(accepted.isError, false, JSON.stringify(accepted));
  assert.equal(accepted.value.activation.taskRevision, card.revision);
  assert.equal(h.created.length, 2);
});

it('direct Team dispatch applies the matched scenario before an older fixed binding',async t=>{
  const {h,invoke,root,bridge}=await fixture(true,[chosen,{provider:'offline',model:'fast'}]);t.after(()=>h.close());
  h.updatePolicy({routing:{...config,builtins:{'visual-engineering':{binding:{mode:'explicit',provider:'offline',model:'fast'}}},
    scenarioRoutes:{'frontend-visual':{primary:{channel:'dsh',...chosen}}}}});
  const res = await invoke('octopus_delegate',{category:task.category,prompt:task.prompt,description:task.description,name:task.name});
  assert.equal(res.isError,false,JSON.stringify(res));
  assert.equal(res.value.kind,'activation');
  assert.equal(res.value.target.model,neon);
  assert.equal(h.created.length,2);
  const since = root.session.seq;
  const card = await h.ctx.agentTeams.createTask(root, {subject:'Verify again', description:'Report the second result'});
  bridge.callToolOnNextRequest(root.id,'octopus_delegate',{category:task.category,taskId:card.id,name:'logged'});
  await h.drive(root,'Delegate the next check.');
  const events = root.session.snapshotEvents(since);
  const call = events.find(e => e.type === 'tool/call' && e.data.name === 'octopus_delegate');
  assert.ok(call?.type === 'tool/call');
  const result = events.find(e => e.type === 'tool/result' && e.data.message.toolCallId === call.data.callId);
  assert.ok(result?.type === 'tool/result');
  assert.ok(!result.data.message.isError,JSON.stringify(result.data.message.content));
  assert.equal(h.created.length,3);
});

for (const pin of ['auto','rule','call'] as const) it(`checks DSH tool capabilities and preserves the ${pin} account policy on a local fallback`,async t=>{
  const model = 'gemini-4-neon';
  const discovery = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], probeFn:async id=>({
    id,label:id,enabled:true,available:id==='agy',signedIn:true,command:'fixture',probedAt:1,
    models:[{id:model,label:model,efforts:['low','high']}],
    accounts:[{accountId:'preferred',preferred:true,signedIn:true,models:[model],quotaState:'warning'},
      {accountId:'other',signedIn:true,models:[model],quotaState:'ok'}],
  })});
  await discovery.probeAll(createDefaultLocalAgentsConfig());
  const calls:string[] = [];
  const {h,root,runtime} = await fixture(false,[chosen],false,{localAgentDiscovery:discovery,localAgentRunner:async req=>{
    calls.push(req.accountId!);
    if (req.accountId==='preferred') throw new UnsupportedModelError(req.accountId,model,'rejected','account-specific model selection');
    return {durationMs:1,response:'done'};
  }});
  t.after(()=>h.close());
  const native = h.fibers.find(f=>f.runtime?.name==='tool-subagent')!;
  await native.dispose();
  h.fibers.push(await h.ctx.plugin(nativeTool,{provider:'spawn',modelSelection:false}));
  const step = ToolStep.capture(h.ctx.tools,root);
  const tracker = runtime.localAgents.tracker;
  h.updatePolicy({routing:{...config,scenarioRoutes:{'frontend-visual':{
    primary:{channel:'dsh',...chosen},fallback:{channel:'local',agent:'agy',model,...(pin==='rule' && {accountId:'preferred'})}}}}});
  const res = (await h.ctx.tools.execute({agent:root,toolStep:step,signal:h.signals.signal,calls:[
    {type:'tool-call',name:SMART_TOOL,id:ToolCallId('accounts-'+pin),arguments:JSON.stringify({...task,...(pin==='call' && {accountId:'preferred'})})}
  ]})).results[0]!.result;
  assert.equal(res.isError,false,JSON.stringify(res));
  assert.equal(res.value.channel,'local');
  assert.equal(res.value.explanation.chosen.accountId,'preferred');
  assert.ok(res.value.explanation.excluded.some((e:unknown)=>String(e).includes('execution channel unavailable')));
  const id = res.value.runId;
  if (!tracker.turnResult(id,1)) await new Promise<void>(resolve=>{
    const off=tracker.subscribe(()=>{if (tracker.turnResult(id,1)) {off();resolve();}});
  });
  assert.deepEqual(calls.splice(0),pin==='auto'?['preferred','other']:['preferred']);
  if (pin==='auto') assert.equal(tracker.get(id)?.evidence?.accountId,'other');
  else assert.match(tracker.turnResult(id,1)!.error!,/rejected/);
});

it('an incompatible effort profile cannot switch a selected DSH model to its backup',async t=>{
  const {h,bridge,invoke}=await fixture(false,[chosen,{provider:'offline',model:'fast'}]);
  t.after(()=>h.close());
  bridge.efforts.set(neon,['xhigh']);
  h.updatePolicy({routing:{...config,effortProfile:{preset:'fast'},scenarioRoutes:{'frontend-visual':{
    primary:{channel:'dsh',...chosen},fallback:{channel:'dsh',provider:'offline',model:'fast'}}}}});
  const refused = await invoke(SMART_TOOL,{...task,depth:'complex'});
  assert.equal(refused.isError,true);
  assert.match(refused.error.message,/No compatible automatic effort.*gemini-4-neon/);
  assert.equal(h.created.length,1);
});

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
  localAgents.priority = 'local-first';
  localAgents.agents.opencode = {enabled:true};
  localAgents.hostCapabilities = { ...createDefaultHostCapabilitiesConfig(), enabled:false };
  return {calls,delegated,state,agy,codex,opencode,discovery,localAgents};
}

function assertToolRecord(value: unknown): asserts value is Record<string, unknown> {
  assert.ok(value !== null && typeof value === 'object' && !Array.isArray(value));
}

function localInputReceipt(value: unknown, expectedAgent: string) {
  assertToolRecord(value);
  const {runId, explanation} = value;
  assert.ok(typeof runId === 'string');
  assertToolRecord(explanation);
  const {chosen, excluded} = explanation;
  assertToolRecord(chosen);
  assert.equal(chosen.agent, expectedAgent);
  assert.ok(Array.isArray(excluded));
  return {runId, excluded: excluded.join(' ')};
}

it('open smart dispatch skips opted-out executors, but named previews and explicit fallback still work', async t => {
  const {calls,state,agy,codex,discovery,localAgents} = localInputsFixture();
  const {h,invoke,runtime,root} = await fixture(false,[chosen],false,{localAgentDiscovery:discovery});
  t.after(() => h.close());
  const tools = runtime.localAgents;
  localAgents.agents.agy.autoParticipate = false;
  h.updatePolicy({routing:{...config,localAgents}});
  assert.deepEqual(tools.activeAgents('automatic'),['codex']);
  const automatic = await invoke(SMART_TOOL);
  assert.equal(automatic.isError,false,JSON.stringify(automatic));
  const {runId} = localInputReceipt(automatic.value,'codex');
  await t.waitFor(() => assert.ok(tools.tracker.turnResult(runId,1)));
  await h.idle(root);
  assert.equal(state.probes,0,'AGY excluded from both open preflight and admission');
  localAgents.agents.codex.autoParticipate = false;
  h.updatePolicy({routing:{...config,localAgents}});
  assert.deepEqual(tools.activeAgents('automatic'),[]);
  const fallback = await invoke(SMART_TOOL,{...task,name:'dsh-fallback'});
  assert.equal(fallback.isError,false,JSON.stringify(fallback));
  assertToolRecord(fallback.value);
  assertToolRecord(fallback.value.selectedTarget);
  assert.equal(fallback.value.selectedTarget.model,neon);
  assert.equal(state.probes,0);
  const status = await invoke('local_agent_status',{refresh:true});
  assertToolRecord(status.value);
  assert.ok(Array.isArray(status.value.agents));
  assert.deepEqual(status.value.agents.map(row => { assertToolRecord(row); return row.autoParticipate; }),[false,false,false]);
  for (const endpoint of [agy,codex]) {
    const named = await tools.previewRoute({category:task.category,agent:endpoint.agent});
    assert.ok(named.ok && named.selection.agent === endpoint.agent);
  }
  h.updatePolicy({routing:{...config,localAgents,scenarioRoutes:{'frontend-visual':{
    primary:{channel:'dsh',provider:'offline',model:'absent'},fallback:codex}}}});
  const explicit = await invoke(SMART_TOOL,{...task,name:'explicit-fallback'});
  assert.equal(explicit.isError,false,JSON.stringify(explicit));
  const second = localInputReceipt(explicit.value,'codex');
  await t.waitFor(() => assert.ok(tools.tracker.turnResult(second.runId,1)));
  assert.deepEqual(calls.map(c=>c.agent),['codex','codex']);
});

it('manual workbench starts still use either opted-out agent, while automatic starts find neither', async t => {
  const {calls,delegated,discovery,localAgents} = localInputsFixture();
  const {h,runtime,root} = await fixture(false,[chosen],false,{localAgentDiscovery:discovery});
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

it('DSH-first automatic fallback does not revive a non-participating local executor', async t => {
  const {calls,delegated,state,discovery,localAgents} = localInputsFixture();
  const {h,invoke,runtime} = await fixture(false,[chosen],false,{localAgentDiscovery:discovery});
  t.after(() => h.close());
  localAgents.priority = 'dsh-first';
  localAgents.agents.codex.autoParticipate = false;
  localAgents.agents.agy.autoParticipate = false;
  h.updatePolicy({routing:{...config,localAgents}});
  const request = {...task,constraints:{requiresStrictReadOnly:true}};
  const blocked = await invoke(SMART_TOOL,request);
  assert.equal(blocked.isError,true);
  assert.deepEqual([calls.length,delegated.length,state.probes],[0,0,0]);
  assert.equal(runtime.localAgents.tracker.list().length,0);
  localAgents.agents.codex.autoParticipate = true;
  h.updatePolicy({routing:{...config,localAgents}});
  const allowed = await invoke(SMART_TOOL,request);
  assert.equal(allowed.isError,false,JSON.stringify(allowed));
  const {runId} = localInputReceipt(allowed.value,'codex');
  await t.waitFor(() => assert.ok(runtime.localAgents.tracker.turnResult(runId,1)));
  assert.deepEqual([calls.length,delegated.length,state.probes],[1,0,0]);
});

it('rechecks embedded confinement on a warm catalog for suggestions, preview and actual open smart dispatch', async t => {
  const {calls,state,agy,codex,discovery,localAgents} = localInputsFixture();
  const {h,invoke,runtime,root} = await fixture(false,[chosen],false,{localAgentDiscovery:discovery});
  t.after(() => h.close());
  h.updatePolicy({routing:{...config,localAgents}});
  const statuses = await discovery.probeAll(localAgents);
  const suggest = () => scenarioPreviews(discovery.snapshot(localAgents)!.agents,undefined,localAgents)['frontend-visual']!;
  assert.equal(statuses.find(s => s.id === 'agy')?.available,true);
  assert.deepEqual(suggest().primary?.endpoint,agy);
  const before = state.probes;
  state.confined = false;
  assert.deepEqual(suggest().primary?.endpoint,codex);
  assert.equal(suggest().fallback,undefined);
  const preview = (extra = {}) => runtime.localAgents.previewRoute({category:task.category,...extra});
  const automatic = await preview();
  assert.ok(automatic.ok && automatic.selection.agent === 'codex');
  assert.ok(automatic.selection.explanation.excluded.some(e => e.agent === 'agy' && /confined child/.test(e.detail)));
  for (const extra of [{agent:'agy'}, {agent:'agy',writeMode:'worktree'}, {model:neon}, {accountId:'one'}]) {
    const pinned = await preview(extra);
    assert.ok(!pinned.ok && /confined child|worktree confinement/.test(pinned.error),JSON.stringify(pinned));
  }
  await assert.rejects(h.tool(root,'local_agent_delegate',{...task,agent:'agy'}),/confined child/);
  const unmatched = await invoke(SMART_TOOL,{...task,agent:'agy'});
  assert.ok(unmatched.isError && /No local endpoint/.test(unmatched.error.message));
  assert.equal(runtime.localAgents.tracker.list().length,0);
  const actual = await invoke(SMART_TOOL);
  assert.equal(actual.isError,false,JSON.stringify(actual));
  const {runId} = localInputReceipt(actual.value,'codex');
  await t.waitFor(() => assert.ok(runtime.localAgents.tracker.turnResult(runId,1)));
  await h.idle(root);
  assert.deepEqual(calls.map(r => [r.agent,r.allowWrite]),[['codex',false]]);
  state.confined = true;
  assert.deepEqual(suggest().primary?.endpoint,agy);
  const recovered = await preview();
  assert.ok(recovered.ok && recovered.selection.agent === 'agy');
  assert.equal(state.probes,before);
  localAgents.writePolicy = 'workspace-write';
  h.updatePolicy({routing:{...config,localAgents}});
  state.confined = false;
  const writable = await preview();
  assert.ok(writable.ok && writable.selection.agent === 'codex' && writable.selection.writeBoundary === 'workspace-write');
  const named = await preview({agent:'agy'});
  assert.ok(!named.ok && /confined child.*workspace-write/.test(named.error));
  h.updatePolicy({routing:{...config,localAgents,scenarioRoutes:{'frontend-visual':{primary:agy,fallback:codex}}}});
  const pinned = await invoke(SMART_TOOL,{...task,agent:'agy'});
  assert.ok(pinned.isError && /confined child.*workspace-write/.test(pinned.error.message));
  assert.equal(calls.length,1);
  state.confined = true;
  const restored = await preview();
  assert.ok(restored.ok && restored.selection.agent === 'agy');
});

it('losing active confinement between smart preview and local admission cannot switch executors or start a turn', async t => {
  const {discovery,localAgents,calls,state,delegated} = localInputsFixture();
  const {h,invoke,runtime} = await fixture(false,[chosen],false,{localAgentDiscovery:discovery});
  t.after(() => h.close());
  h.updatePolicy({routing:{...config,localAgents}});
  const submitted:string[] = [];
  h.ctx.on('tools/pre-execute',(exec,next) => {
    if (exec.name === 'local_agent_delegate') {
      assertToolRecord(exec.arguments);
      assert.ok(typeof exec.arguments.agent === 'string');
      submitted.push(exec.arguments.agent);
      state.confined = false;
    }
    return next();
  });
  assert.equal((await invoke(SMART_TOOL)).isError,true);
  assert.deepEqual(submitted,['agy']);
  assert.equal(h.created.length,1);
  assert.equal(runtime.localAgents.tracker.list().length,0);
  assert.deepEqual([calls.length,delegated.length],[0,0]);
});

it('a DSH-first attachment uses only an authorized local option and cannot reopen a disabled channel',async t => {
  const {discovery,localAgents,codex,calls} = localInputsFixture();
  localAgents.priority = 'dsh-first';
  const {h,invoke,runtime} = await fixture(false,[chosen],false,{localAgentDiscovery:discovery});
  t.after(() => h.close());
  const image = join(h.directory,'PRIVATE_PATH.png');
  const bytes = Buffer.from('iVBORw0KGgo=','base64');
  await writeFile(image,bytes);
  const request = {...task,imagePaths:[image]};
  const primary = {channel:'dsh' as const,...chosen};
  localAgents.agents.codex.enabled = false;
  h.updatePolicy({routing:{...config,localAgents,scenarioRoutes:{'frontend-visual':{primary,fallback:codex}}}});
  const blocked = await invoke(SMART_TOOL,request);
  assert.ok(blocked.isError && /image attachments/.test(blocked.error.message));
  assert.doesNotMatch(JSON.stringify(blocked),/PRIVATE_PATH/);
  assert.equal(runtime.localAgents.tracker.list().length,0);
  localAgents.agents.codex.enabled = true;
  h.updatePolicy({routing:{...config,localAgents,scenarioRoutes:{'frontend-visual':{primary,fallback:codex}}}});
  const result = await invoke(SMART_TOOL,request);
  assert.equal(result.isError,false,JSON.stringify(result));
  const {runId, excluded} = localInputReceipt(result.value,'codex');
  assert.match(excluded,/DSH subagent.*image attachments/);
  await t.waitFor(() => assert.ok(runtime.localAgents.tracker.turnResult(runId,1)));
  assert.equal(calls.length,1);
  assert.deepEqual(await readFile(calls[0]!.images![0]!.localPath!),bytes);
  assert.equal(h.created.length,1);
});

for (const team of [false,true]) it(`rejects undeliverable inputs without disclosing paths to ${team?'Team':'subagent'} or redirecting a pin`, async t => {
  const {discovery,localAgents,codex,calls} = localInputsFixture();
  const {h,root,invoke,bridge,runtime} = await fixture(team,[chosen],false,{localAgentDiscovery:discovery});
  t.after(() => h.close());
  const resolve = t.mock.method(bridge,'resolveModel',async (provider: string, model: string) => ({
    provider,id:model,name:model,inputModalities:['text','image'],context:{contextWindow:65536},
  }));
  const dsh = {channel:'dsh' as const,...chosen};
  const route = (mixed: boolean) => h.updatePolicy({routing:{...config,localAgents,scenarioRoutes:{
    'frontend-visual':{primary:dsh,...(mixed && {fallback:codex})},
  }}});
  const nested: string[] = [];
  h.ctx.on('tools/pre-execute',(exec,next) => {
    if (['subagent','octopus_delegate','local_agent_delegate'].includes(exec.name)) nested.push(exec.name);
    return next();
  });
  const refuse = async (extra:object, reason:RegExp) => {
    const result = await invoke(SMART_TOOL,{...task,...extra});
    assert.equal(result.isError,true,JSON.stringify(result));
    assert.match(result.error.message,reason);
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE_PATH/);
  };
  route(false);
  const imagePaths = ['/PRIVATE_PATH/screen.png'], readPaths = ['/PRIVATE_PATH/reference'];
  await refuse({imagePaths},/not_started.*image attachments/);
  await refuse({readPaths},/not_started.*additional read paths/);
  route(true);
  await refuse({imagePaths,requestedTarget:{...chosen,reasoningEffort:'low'}},/image attachments/);
  if (team) {
    const card = await h.ctx.agentTeams.createTask(root,{subject:'Inspect',description:'Original brief'});
    await refuse({taskId:card.id,imagePaths,readPaths},/readPaths.*imagePaths/);
    assert.deepEqual((await h.status(root)).executions,[]);
  }
  assert.equal(nested.length,0);
  assert.equal(calls.length,0);
  assert.equal(resolve.mock.callCount(),0);
  assert.equal(runtime.localAgents.tracker.list().length,0);
  assert.equal(h.created.length,1);
  const vision = await invoke(SMART_TOOL,{...task,readPaths:[],imagePaths:[],...(team?{image:true}:{constraints:{requiresImage:true}})});
  assert.equal(vision.isError,false,JSON.stringify(vision));
  assertToolRecord(vision.value);
  assertToolRecord(vision.value.selectedTarget);
  assert.equal(vision.value.selectedTarget.model,neon);
  assert.deepEqual(nested,[team?'octopus_delegate':'subagent']);
});

it('smart dispatch previews only input flags and submits real paths once to the eligible configured local fallback',async t => {
  const {calls,delegated,discovery,localAgents,opencode,agy,codex,state} = localInputsFixture();
  const {h,root,invoke,runtime} = await fixture(false,[chosen],false,{localAgentDiscovery:discovery});
  t.after(() => h.close());
  const route = (primary: typeof agy, fallback: typeof agy) => h.updatePolicy({routing:{...config,localAgents,
    scenarioRoutes:{'frontend-visual':{primary,fallback}}}});
  route(opencode,agy);
  const readPaths = [join(h.directory,'PRIVATE_PATH.txt')], imagePaths = [join(h.directory,'PRIVATE_PATH.png')];
  await writeFile(readPaths[0]!,'reference');
  const bytes = Buffer.from('iVBORw0KGgo=','base64');
  await writeFile(imagePaths[0]!,bytes);
  const preview = t.mock.method(runtime.localAgents,'previewRoute');
  const submitted:Record<string,unknown>[] = [];
  h.ctx.on('tools/pre-execute',(exec,next) => {
    if (exec.name === 'local_agent_delegate') {
      assertToolRecord(exec.arguments);
      submitted.push(exec.arguments);
    }
    return next();
  });
  const dispatch = async (extra:object, expected:string) => {
    const result = await invoke(SMART_TOOL,{...task,...extra});
    assert.equal(result.isError,false,JSON.stringify(result));
    const {runId, excluded} = localInputReceipt(result.value,expected);
    assert.doesNotMatch(JSON.stringify(result),/PRIVATE_PATH/);
    await t.waitFor(() => assert.ok(runtime.localAgents.tracker.turnResult(runId,1)));
    assert.equal(runtime.localAgents.tracker.turnResult(runId,1)?.status,'completed');
    await h.idle(root);
    return excluded;
  };
  for (const pin of [{agent:'opencode'},{model:opencode.model},{accountId:'missing'}]) {
    const blocked = await invoke(SMART_TOOL,{...task,...pin,readPaths});
    assert.equal(blocked.isError,true);
    assert.doesNotMatch(JSON.stringify(blocked),/PRIVATE_PATH/);
  }
  assert.equal(submitted.length,0);
  const excluded = await dispatch({readPaths},'agy');
  assert.match(excluded,/additional read paths/);
  assert.deepEqual(submitted[0]?.read_paths,readPaths);
  assert.equal(submitted[0]?.image_paths,undefined);
  assert.deepEqual(delegated[0]?.additionalReadRoots,readPaths);
  assert.equal(delegated[0]?.images,undefined);
  await dispatch({readPaths,imagePaths},'agy');
  assert.deepEqual(submitted[1]?.image_paths,imagePaths);
  assert.deepEqual(delegated[1]?.additionalReadRoots,readPaths);
  assert.equal(delegated[1]?.images?.[0]?.dataBase64,bytes.toString('base64'));
  assert.equal(delegated[1]?.images?.[0]?.localPath,undefined);
  const requests = preview.mock.calls.map(call => call.arguments[0]);
  assert.doesNotMatch(JSON.stringify(requests),/PRIVATE_PATH/);
  assert.ok(requests.every(r => r.requiresAdditionalReadRoots));
  assert.ok(requests.slice(-2).every(r => r.requiresImageAttachment && r.requiresImage));
  assert.deepEqual(requests.slice(-2).map(r => r.agent),['opencode','agy']);
  await dispatch({imagePaths:[],readPaths:[]},'opencode');
  assert.equal(calls[0]?.allowWrite,false);
  assert.equal(calls[0]?.images,undefined);
  assert.equal(calls[0]?.additionalReadRoots,undefined);
  route(agy,codex);
  state.image = false;
  discovery.invalidate();
  const pinned = await invoke(SMART_TOOL,{...task,imagePaths,accountId:'one'});
  assert.ok(pinned.isError && /image attachments/.test(pinned.error.message));
  const fallback = await dispatch({imagePaths},'codex');
  assert.match(fallback,/image attachments/);
  assert.deepEqual(await readFile(calls[1]!.images![0]!.localPath!),bytes);
  assert.equal(calls[1]?.additionalReadRoots,undefined);
  assert.equal(h.created.length,1);
  assert.equal(submitted.length,4);
});

it('preserves required operations across smart preview and the admitted local tool call', async t => {
  const modelFor = (id:string) => id === 'agy' ? 'gemini-4-neon' : 'gpt-6.2-sol';
  const noShellAdapter = { ...fixtureAgyAdapter, manifest: {
    ...fixtureAgyAdapter.manifest, workspaceOperations: { readOnly: [], writable: [] },
  } };
  const discovery = new LocalAgentDiscovery({ adapters: [noShellAdapter], probeFn:async id => ({id,label:id,enabled:true,available:true,signedIn:true,
    command:'fixture',probedAt:1,models:[{id:modelFor(id),label:id,efforts:['high']}]})});
  await discovery.probeAll(createDefaultLocalAgentsConfig());
  const {h,invoke,runtime} = await fixture(false,[chosen],false,{localAgentDiscovery:discovery,
    localAgentRunner:async () => ({durationMs:1,response:'inspected'})});
  t.after(()=>h.close());
  let submitted: unknown;
  h.ctx.on('tools/pre-execute',(exec,next) => {
    if (exec.name === 'local_agent_delegate') submitted = exec.arguments;
    return next();
  });
  const agy = {channel:'local',agent:'agy',model:modelFor('agy')} as const;
  const constraints = {requiresShell:true,requiresDirectoryListing:true,requiresWorkspaceSearch:true};
  const routing = {...config,localAgents:{...createDefaultLocalAgentsConfig(),writePolicy:'read-only' as const}};
  h.updatePolicy({routing:{...routing,scenarioRoutes:{'frontend-visual':{primary:agy,fallback:{channel:'dsh',...chosen}}}}});
  const denied = await invoke(SMART_TOOL,{...task,constraints});
  assert.equal(denied.isError,true);
  assert.match(denied.error.message,/requiresShell/);
  assert.equal(runtime.localAgents.tracker.list().length,0);
  assert.equal(submitted,undefined);
  assert.equal(h.created.length,1);

  h.updatePolicy({routing:{...routing,scenarioRoutes:{'frontend-visual':{primary:agy,
    fallback:{channel:'local',agent:'codex',model:modelFor('codex')}}}}});
  const result = await invoke(SMART_TOOL,{...task,constraints,requireTaskReport:true});
  assert.equal(result.isError,false,JSON.stringify(result));
  assert.equal(result.value.explanation.chosen.agent,'codex');
  assert.deepEqual((submitted as {constraints:unknown}).constraints,{...constraints,requiresImage:false});
  assert.equal((submitted as {require_task_report?:boolean}).require_task_report,true);
  const tracker = runtime.localAgents.tracker;
  if (!tracker.turnResult(result.value.runId,1)) await new Promise<void>(resolve=>{
    const off=tracker.subscribe(()=>{if (tracker.turnResult(result.value.runId,1)) {off();resolve();}});
  });
  assert.equal(tracker.turnResult(result.value.runId,1)?.receipt?.delivery, 'missing');
});

for (const requestedEffort of [undefined,'high'] as const) it(`local-first open dispatch uses cached evidence and never retries after start (effort: ${requestedEffort ?? 'automatic'})`,async t=>{
  const {BenchmarkStore,frontierUrl}=await import('../src/adapter/dsh/benchmark-store.ts');
  const models=['GPT-6.2 Astra','Gemini 4 Neon'];
  const data=Object.fromEntries(models.map((m,i)=>[m,{high:{main:{new_score:i?0.62:0.4,correct:0.5,cost:1,tokens:123}}}]));
  const discovery=new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], ttlMs:0,probeFn:async id=>({
    id,label:id,enabled:true,available:true,command:'fixture',probedAt:1,
    models:[{id:id==='agy'?neon:'gpt-6.2-astra',label:id,efforts:['high']}],
  })});
  await discovery.probeAll(createDefaultLocalAgentsConfig());
  const calls:string[]=[];
  const {h,invoke,runtime}=await fixture(false,[chosen],false,{localAgentDiscovery:discovery,localAgentRunner:async req=>{
    calls.push(req.agent); throw Error('runner ended after start');
  }});
  t.after(()=>h.close());
  const cache=new BenchmarkStore(join(h.directory,'routes'),async input=>{
    assert.equal(input,frontierUrl);
    return Response.json({models,harness:{[models[0]]:'Codex',[models[1]]:'Antigravity CLI'},
      efforts:Object.fromEntries(models.map(m=>[m,['high']])),subsets:{main:132},data});
  });
  assert.equal((await cache.refresh('frontier')).frontier.rows.length,2);
  h.updatePolicy({routing:{...config,localAgents:{...createDefaultLocalAgentsConfig(),priority:'local-first'}}});
  const request={...task,category:'deep',workload:'repository-code',...(requestedEffort && {effort:requestedEffort})};
  const started=await invoke(SMART_TOOL,request);
  assert.equal(started.isError,false,JSON.stringify(started));
  assert.equal(started.value.channel,'local');
  assert.equal(started.value.explanation.chosen.agent,'agy');
  assert.match(started.value.explanation.summary,/FrontierCode 2.0.*high/);
  const tracker=runtime.localAgents.tracker;
  if (!tracker.turnResult(started.value.runId,1)) await new Promise<void>(resolve=>{
    const off=tracker.subscribe(()=>{if (tracker.turnResult(started.value.runId,1)) {off();resolve();}});
  });
  assert.deepEqual(calls,['agy']);
  assert.equal(h.created.length,1);
});

it('local-first crosses to DSH only on confirmed pre-start unavailability',async t=>{
  let outcome:'ready'|'missing'|'unknown'='ready';
  const discovery=new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], ttlMs:0,probeFn:async id=>({
    id,label:id,enabled:true,available:outcome==='ready',command:'fixture',probedAt:1,
    ...(outcome==='missing' && {unavailableReason:'missing-executable' as const}),
    models:outcome==='ready'?[{id:neon,label:id,efforts:['high']}]:[],
  })});
  await discovery.probeAll(createDefaultLocalAgentsConfig());
  const {h,invoke}=await fixture(false,[chosen],false,{localAgentDiscovery:discovery,
    localAgentRunner:async ()=>assert.fail('unexpected local run')});
  h.updatePolicy({routing:{...config,localAgents:{...createDefaultLocalAgentsConfig(),priority:'local-first'}}});
  t.after(()=>h.close());
  const request={...task,category:'deep',workload:'repository-code'};
  outcome='unknown';
  const blocked=await invoke(SMART_TOOL,request);
  assert.match(blocked.error.message,/readiness unconfirmed/);
  assert.equal(h.created.length,1);
  outcome='missing';
  const native=await invoke(SMART_TOOL,request);
  assert.equal(native.isError,false,JSON.stringify(native));
  assert.equal(native.value.selectedTarget.model,neon);
  assert.match(native.value.explanation.excluded.join(' '),/missing-executable/);
  assert.equal(h.created.length,2);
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
  const f=await fixture(false,[chosen],false,{localAgentDiscovery:discovery});
  t.after(()=>f.h.close());
  const tools=f.runtime.localAgents;
  const localAgents=createDefaultLocalAgentsConfig();
  localAgents.priority='local-first';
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

it('OpenCode declaration, status, simulator and smart admission honor the same saved identity',async t=>{
  const {h,root,invoke,update,tools,finish,state,calls,paid,accountId} = await openCodeRoutes(t);
  assert.equal(h.ctx.tools.get('local_agent_delegate',root),undefined);
  update();
  assert.ok(h.ctx.tools.get('local_agent_delegate',root));
  assert.equal(state.probes,0);
  const inventory=await invoke('local_agent_status',{refresh:true});
  assert.equal(inventory.isError,false);
  assertToolRecord(inventory.value);
  assert.ok(Array.isArray(inventory.value.agents));
  const status=inventory.value.agents[0];
  assertToolRecord(status);
  assert.ok(Array.isArray(status.models) && Array.isArray(status.accounts));
  assert.equal(status.autoParticipate,false);
  const entry=status.models.find(m=>{ assertToolRecord(m); return m.id===paid; });
  assertToolRecord(entry);
  assert.deepEqual(entry.openCode,{anonymous:false,price:'paid',origin:'zen'});
  const key=status.accounts[0];
  assertToolRecord(key);
  assert.deepEqual(key.models,[paid,'opencode/named']);
  const primary={channel:'local' as const,agent:'opencode',model:paid,accountId};
  update({primary});
  const preview=await tools.previewRoute({category:task.category});
  assert.ok(preview.ok && preview.selection.accountId===accountId && preview.selection.model===paid);
  const result=await invoke(SMART_TOOL);
  assert.equal(result.isError,false,JSON.stringify(result));
  assert.equal((await finish(localInputReceipt(result.value,'opencode').runId)).status,'completed');
  assert.deepEqual(calls.map(c=>[c.cliModel,c.accountId,c.allowWrite]),[[paid,accountId,false]]);
  assert.ok(hasOpenCodeExplicitTarget(calls[0]!,accountId,paid));
  state.revoked=true;
  tools.discovery.invalidate();
  for (const args of [{},{agent:'opencode',model:paid},{accountId}]) {
    const blocked=await invoke(SMART_TOOL,{...task,...args});
    assert.equal(blocked.isError,true,JSON.stringify(blocked));
  }
  assert.equal(calls.length,1);
  assert.equal(h.created.length,1);
});

it('OpenCode automatic smart dispatch and DSH fallback require positive preflight evidence',async t=>{
  const {h,invoke,update,state,calls,finish,free,tools,localAgents,discovery}=await openCodeRoutes(t);
  update();
  const implicit=await tools.previewRoute({category:task.category});
  assert.ok(!implicit.ok);
  assert.equal(state.probes,0);
  localAgents.agents.opencode!.autoParticipate=true;
  update();
  const live=await invoke(SMART_TOOL);
  assert.equal(live.isError,false,JSON.stringify(live));
  assert.equal((await finish(localInputReceipt(live.value,'opencode').runId)).status,'completed');
  assert.deepEqual(calls.map(c=>[c.cliModel,c.accountId,c.allowWrite]),[[free,undefined,false]]);
  for (const price of ['unknown','paid'] as const) {
    state.price=price;
    discovery.invalidate();
    const preview=await tools.previewRoute({category:task.category});
    assert.ok(!preview.ok && preview.reason==='unavailable');
    const fallback=await invoke(SMART_TOOL,{...task,name:'fallback-'+price});
    assert.equal(fallback.isError,false,JSON.stringify(fallback));
    assertToolRecord(fallback.value);
    assertToolRecord(fallback.value.selectedTarget);
    assertToolRecord(fallback.value.explanation);
    assert.ok(Array.isArray(fallback.value.explanation.excluded));
    assert.equal(fallback.value.selectedTarget.model,neon);
    assert.match(fallback.value.explanation.excluded.join(' '),/free anonymous/);
  }
  state.uncertain=true;
  discovery.invalidate();
  const before=h.created.length;
  const blocked=await invoke(SMART_TOOL);
  assert.ok(blocked.isError && /readiness unconfirmed/.test(blocked.error.message));
  assert.equal(h.created.length,before);
  assert.equal(calls.length,1);
});

for (const failure of ['denied','repriced','submitted'] as const) it('OpenCode smart dispatch stops without replay when '+failure, async t=>{
  const {h,invoke,state,finish,calls,localAgents,update,tools}=await openCodeRoutes(t);
  localAgents.agents.opencode!.autoParticipate=true;
  update();
  let attempts=0;
  h.ctx.on('tools/pre-execute',(exec,next)=>{
    if (exec.name==='local_agent_delegate') {
      attempts++;
      if (failure==='denied') return Promise.resolve({kind:'ask'});
      if (failure==='repriced') state.price='paid';
    }
    return next();
  });
  if (failure==='denied') h.fibers.push(await h.ctx.plugin(ctx=>ctx.provide('approval',{request:async()=>'rejected'} as never)));
  state.fail=failure==='submitted';
  const result=await invoke(SMART_TOOL);
  if (state.fail) {
    assert.equal(result.isError,false,JSON.stringify(result));
    assert.equal((await finish(localInputReceipt(result.value,'opencode').runId)).status,'failed');
  } else {
    assert.equal(result.isError,true,JSON.stringify(result));
    if (failure==='denied') assert.match(result.error.message,/APPROVAL_REJECTED/);
    assert.equal(tools.tracker.list().length,0);
  }
  assert.equal(attempts,1);
  assert.equal(calls.length,state.fail ? 1 : 0);
  assert.equal(h.created.length,1);
});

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

it('OpenCode configured fallback distinguishes a missing model from inconclusive discovery and ambiguous pins',async t=>{
  const {invoke,h,update,state,discovery,calls,free}=await openCodeRoutes(t);
  const primary = {channel:'local' as const,agent:'opencode',model:'studio/gone'};
  const fallback = {channel:'dsh' as const,...chosen};
  update({primary,fallback});
  const result=await invoke(SMART_TOOL);
  assert.equal(result.isError,false,JSON.stringify(result));
  assertToolRecord(result.value);
  assertToolRecord(result.value.selectedTarget);
  assert.equal(result.value.selectedTarget.model,neon);
  const before=h.created.length;
  update({primary:{...primary,model:free},fallback:{...fallback,model:free}});
  const ambiguous=await invoke(SMART_TOOL,{...task,model:free});
  assert.ok(ambiguous.isError && /Ambiguous model/.test(ambiguous.error.message));
  state.uncertain=true;
  discovery.invalidate();
  update({primary:{...primary,model:free},fallback});
  assert.equal((await invoke(SMART_TOOL,{...task,name:'unconfirmed'})).isError,true);
  assert.equal(calls.length,0);
  assert.equal(h.created.length,before);
});

it('OpenCode smart preflight never upgrades an account-only pin to a paid pair', async t => {
  const { invoke, update, calls, accountId, paid, h } = await openCodeRoutes(t);
  for (const pin of [{}, { accountId }]) {
    update({ primary: { channel: 'local', agent: 'opencode', model: paid, ...pin } });
    for (const input of [{ accountId }, { agent: 'opencode', accountId }]) {
      const result = await invoke(SMART_TOOL, { ...task, ...input });
      assert.equal(result.isError, true, JSON.stringify(result));
    }
  }
  assert.equal(calls.length, 0);
  assert.equal(h.created.length, 1);
});

it('OpenCode smart fallback forwards an approved pair only after confirmed unavailability and never retries a failed turn', async t => {
  const { invoke, update, calls, accountId, paid, finish, h, state } = await openCodeRoutes(t);
  update({ primary: { channel:'local', agent:'opencode', model:'opencode/gone' },
    fallback: { channel:'local', agent:'opencode', model:paid, accountId } });
  state.fail = true;
  const result = await invoke(SMART_TOOL);
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.equal((await finish(localInputReceipt(result.value, 'opencode').runId)).status, 'failed');
  assert.equal(calls.length, 1);
  assert.ok(hasOpenCodeExplicitTarget(calls[0]!, accountId, paid));
  assert.equal(h.created.length, 1);
});
