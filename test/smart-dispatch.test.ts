import { bindScopeParent, createScope } from '@deepseek-ai/dsh-scope';
import {defineTool, type ToolExecution, type ToolEnvironmentId} from '@deepseek-ai/dsh-tools';
import { ToolExecutionPipeline, ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { it } from 'node:test';
import * as nativeTool from '@deepseek-ai/dsh-tool-subagent';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import * as router from '../src/index.ts';
import { SMART_TOOL, REVIEWED_TOOL } from '../src/adapter/dsh/reviewed-dispatch.ts';
import { alpha4Coverage, type VerifiedPtcRoot } from '../src/adapter/dsh/reviewed-coverage.ts';
import { MODEL_EVIDENCE } from '../src/core/model-evidence.ts';
import { PreparationRefused } from '../src/core/dispatch-receipt.ts';
import { resolveActiveRegistry, requiredGrantPairs } from '../src/core/active-registry.ts';
import {
  buildSmartSubagentGuidance, buildSmartSubagentReminder, REMINDER_SOURCE,
  shouldEmitNativeSubagentReminder, SMART_REMINDER_REFRESH_TURNS,
} from '../src/core/native-subagent.ts';
import { parseRoutingConfig, routingConfigFingerprint } from '../src/core/routing-policy.ts';
import { NativeHarness, OfflineAdapter, customCategory, safeRouting } from './helpers.ts';

const acp = 'antigravity-acp', neon = 'gemini-4-neon';
const chosen = {provider:acp,model:neon};
const reviewer = {provider:'offline',model:'review',allowScenarioData:true} as const;
const smart = {mode:'best-effort', reviewer} as const;
const config = {...safeRouting(), behavior:{...safeRouting().behavior,strict:true,delegationMode:'orchestrator' as const},
  defaultTarget:{mode:'explicit' as const,provider:'offline',model:'fast',reasoningEffort:'high'},candidatePool:[chosen],smart};
const task = {category:'visual-engineering',workload:'visual',depth:'routine',focus:'interaction',name:'visual-child',description:'Visual polish',prompt:'PRIVATE_CHILD_TASK'};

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
    {...config,candidatePool:undefined},
    {...config,smart:{mode:'best-effort',reviewer:undefined}},
    {...config,smart:{mode:'strict',reviewer}},
    {...config,smart:{...smart,allowScenarioData:true}},
    {...config,smart:{...smart,reviewer:{...reviewer,allowScenarioData:false}}},
    {...config,smart:{...smart,reviewer:{...reviewer,effort:'high'}}},
    {...config,reviewed:{mode:'required',reviewer,priority:'balanced'}},
  ]) assert.throws(()=>parseRoutingConfig(invalid),TypeError);
});

// Real agent, tool guard, tool admission, Team, native spawn and authorization projection.
// No actual ACP/API calls: adapters expose controlled live inventory, capabilities and streams.
async function fixture(team:boolean, grants=[chosen], testReviewer=true) {
  const h=await NativeHarness.create({routing:config},team);
  try {
    const bridge=new OfflineAdapter();
    bridge.listModels=async provider=>['strong',neon,'unresearched'].map(id=>({provider,id,name:id,inputModalities:['text' as const]}));
    bridge.efforts.set(neon,['low']); // No measured card at this exact effort; the public qualitative recipe is required.
    await h.unloadRouter();
    const registration = h.ctx.llm.registerAdapter([acp],bridge);
    h.fibers.push(await h.ctx.plugin(nativeTool,{provider:'spawn',modelSelection:true}));
    h.routerFiber=await h.ctx.plugin({...router,apply:async(ctx,c)=>{
      const coverage=alpha4Coverage(ctx);
      if(testReviewer) coverage.assertReviewer=provider=>{
        if (provider !== 'offline') throw new Error(`Provider ${provider} is not a verified reviewer`);
      };
      await new router.TeamRouter(ctx,c,{cards:MODEL_EVIDENCE,coverage}).start();
    }},{routing:config,stateDir:join(h.directory,'routes')});
    const root=await h.lead('mixed',undefined,acp);
    if(grants.length) h.setRoutes(grants);
    const toolStep=ToolStep.capture(h.ctx.tools, root);
    let id=0;
    const invoke=async(name:string,args:object=task)=>{
      const out=await h.ctx.tools.execute({agent:root,toolStep,signal:h.signals.signal,calls:[{type:'tool-call',name,id:ToolCallId(`best-effort-${++id}`),arguments:JSON.stringify(args)}]});
      return out.results[0]!.result;
    };
    return {h,bridge,root,invoke,toolStep,registration};
  } catch(error){await h.close();throw error;}
}
for(const team of [false,true]) it(`routes a mixed-ACP ${team?'Team':'ordinary'} default category via smart pool + required reviewer`,async()=>{
 const {h,bridge,root,invoke,toolStep}=await fixture(team);
 try {
  assert.equal(toolStep.declarations.find(t=>t.name===REVIEWED_TOOL),undefined);
  assert.ok(toolStep.declarations.find(t=>t.name===SMART_TOOL));
  assert.throws(()=>alpha4Coverage(h.ctx).assertCaller(root,acp),/not a verified/);
  // An ordinary root step stays live with the actual unattested parent.
  await h.drive(root,'Normal unrelated turn');const parent=bridge.requests.find(r=>r.sessionId===root.id)!;
  assert.ok(parent);
  const assembly=await h.ctx.systemPrompt.assemble({scope:root,agent:root});
  assert.match(assembly.sections.find(s=>s.name==='team-router:policy')!.text,/smart_subagent/);
  if(team) assert.equal((await invoke('team_route_delegate',{category:task.category,prompt:task.prompt,description:task.description})).isError,true);
  const ok=await invoke(SMART_TOOL);assert.equal(ok.isError,false,JSON.stringify(ok));
  const receipt=JSON.parse(ok.content[0]!.text);assert.equal(receipt.status,'accepted');assert.equal(receipt.name,task.name);
  assert.deepEqual(receipt.selectedTarget,{mode:'explicit',...chosen,reasoningEffort:'low'});
  assert.ok(receipt.nextAction);assert.doesNotMatch(JSON.stringify(receipt),/evidenceVersion|nominationReason|reviewedCandidates/);
  const audit=(ok.value as {review:{decision:{decision:string};reviewedCandidates:number;mode:string;selected:string}}).review;
  assert.equal(audit.mode,'best-effort');assert.equal(audit.decision.decision,'approve');assert.equal(audit.reviewedCandidates,1);
  assert.deepEqual(JSON.parse(audit.selected),[acp,neon,'low']);
  assert.equal(h.created.length,2);assert.equal(h.created[1]?.model.current()?.model,neon);
  assert.equal(h.adapter.requests.filter(r=>r.purpose==='team-router-review').length,1);
  if(team){const status=await h.status(root);assert.equal(status.executions[0]?.source,'smart-pool');assert.equal(status.categories[0]?.source,'smart-pool');}
  else { // Other host-native calls are outside the best-effort wrapper; e.g. a user-chosen raw delegation remains host-authorized.
    const raw=await invoke('subagent',{description:'ordinary',prompt:'direct',name:'raw',provider:acp,model:neon,reasoning_effort:'low'});
    assert.equal(raw.isError,false,JSON.stringify(raw));assert.equal(h.created.length,3);
  }
 }finally{await h.close();}
});

for(const team of [false,true]) it(`Mode A coexistence: honors per-category fixed preference directly while default categories use smart pool (${team?'Team':'ordinary'})`,async()=>{
 const fixedPair = {provider:'offline',model:'fast'};
 const {h,root,invoke}=await fixture(team,[chosen,fixedPair]);
 try {
  h.updatePolicy({routing:{
    ...config,
    builtins:{...config.builtins, quick:{binding:{mode:'explicit',provider:'offline',model:'fast',reasoningEffort:'high'}}},
  }});
  const fixedRes=await invoke(SMART_TOOL,{...task,category:'quick',name:'fixed-quick'});
  assert.equal(fixedRes.isError,false,JSON.stringify(fixedRes));
  const fixedAudit=(fixedRes.value as {review:{pool:string;decision:{decision:string};reviewedCandidates:number;selected:string}}).review;
  assert.equal(fixedAudit.pool,'fixed-rule');
  assert.equal(fixedAudit.decision.decision,'fixed-rule');
  assert.equal(fixedAudit.reviewedCandidates,0);
  assert.deepEqual(JSON.parse(fixedAudit.selected),['offline','fast','high']);
  assert.equal(h.adapter.requests.filter(r=>r.purpose==='team-router-review').length,0,'fixed category must not call reviewer');
  assert.equal(h.created[1]?.model.current()?.model,'fast');

  // Default category (visual-engineering) still uses smart candidate pool + required reviewer.
  const smartRes=await invoke(SMART_TOOL,{...task,name:'smart-visual'});
  assert.equal(smartRes.isError,false,JSON.stringify(smartRes));
  assert.equal(h.adapter.requests.filter(r=>r.purpose==='team-router-review').length,1);
  assert.equal(h.created[2]?.model.current()?.model,neon);

  if(team){
    const status=await h.status(root);
    const quickCat=status.categories.find(c=>c.id==='quick');
    const visualCat=status.categories.find(c=>c.id==='visual-engineering');
    assert.equal(quickCat?.source,'category');
    assert.deepEqual(quickCat?.target,{mode:'explicit',provider:'offline',model:'fast',reasoningEffort:'high'});
    assert.equal(visualCat?.source,'smart-pool');
    assert.equal(visualCat?.target,null);
    // Team lead can also call team_route_delegate directly for a fixed-preference category.
    const directTeam=await invoke('team_route_delegate',{category:'quick',prompt:'Direct fixed team task',description:'Quick fixed',name:'direct-fixed'});
    assert.equal(directTeam.isError,false,JSON.stringify(directTeam));
  }
 }finally{await h.close();}
});
it('loads a pre-upgrade smart config without a reviewer cleanly while blocking unreviewed smart dispatch',async()=>{
 const fixedPair = {provider:'offline',model:'fast'};
 const {h,root,invoke}=await fixture(false,[chosen,fixedPair]);
 try {
  h.updatePolicy({routing:{
    ...config,
    smart:{mode:'best-effort'},
    builtins:{...config.builtins, quick:{binding:{mode:'explicit',provider:'offline',model:'fast',reasoningEffort:'high'}}},
  }});
  const assembly = await h.ctx.systemPrompt.assemble({scope:root,agent:root});
  const prompt = assembly.sections.find(s=>s.name==='team-router:policy')!.text;
  assert.match(prompt, /requires a reviewer model to be selected in Team Router settings/i);
  const blocked = await invoke(SMART_TOOL, {...task, name:'missing-reviewer'});
  assert.equal(blocked.isError, true);
  assert.match(JSON.stringify(blocked), /reviewer model is required/);
  // Per-category fixed preference still works even before the user picks a reviewer.
  const fixedRes = await invoke(SMART_TOOL, {...task, category:'quick', name:'fixed-still-works'});
  assert.equal(fixedRes.isError, false, JSON.stringify(fixedRes));
 }finally{await h.close();}
});
it('never substitutes outside the list, authorization, current effort, local dossier or required capability',async()=>{
 const {h,bridge,invoke}=await fixture(false,[chosen,{provider:acp,model:'unresearched'},{provider:acp,model:'absent'}]);try{
  const refuse = async(reason:RegExp,attrs:object={})=>{
   const result=await invoke(SMART_TOOL,{...task,...attrs});assert.equal(result.isError,true);
    assert.match(result.error.message,/^not_started:.*do not substitute/i);
    const wire=JSON.stringify(result);assert.match(wire,reason);assert.doesNotMatch(wire,/PRIVATE_CHILD_TASK|SECRET_ADAPTER_DETAILS/);
  };
  const cases: [{provider:string;model:string;effort?:string}[],RegExp][] = [
    [[],/candidate list is empty/], [[{...chosen,effort:'high'}],/eligible reasoning effort/],
    [[{provider:'offline',model:neon}],/authorized for this session/], [[{provider:acp,model:'unresearched'}],/capability evidence/],
    [[{provider:acp,model:'absent'}],/found in the available catalogs/],
  ];
  for(const [rows,reason] of cases){h.updatePolicy({routing:{...config,candidatePool:rows}});await refuse(reason);}
  h.updatePolicy({routing:config});
  for(const attrs of [{image:true},{minContextTokens:65537}]) await refuse(/matched this task/,attrs);
  await refuse(/one-time target is not in the qualified group/,{requestedTarget:{...chosen,reasoningEffort:'high'}});
  // The Host rejects an explicitly empty effort advertisement during resolveModelInfo;
  // the plugin must not guess whether the missing capability was a policy mismatch.
  bridge.efforts.set(neon,[]);await refuse(/Live model capabilities could not be verified/);
  for (const badEfforts of [['not\na-safe-effort','x'.repeat(49),'*',' high'], Array.from({length:129},(_,i)=>`effort-${i}`)]) {
    bridge.efforts.set(neon,badEfforts);await refuse(/eligible reasoning effort/);
  }
  bridge.resolveModel=async()=>{throw Error('SECRET_ADAPTER_DETAILS');};await refuse(/Live model capabilities could not be verified/);
  bridge.listModels=async()=>{throw Error('SECRET_ADAPTER_DETAILS');};await refuse(/provider catalog could be read/);
  assert.equal(h.created.length,1);assert.equal(h.adapter.requests.length,0);
 }finally{await h.close();}
 const denied=await fixture(false,[]);try{assert.equal((await denied.invoke(SMART_TOOL)).isError,true);assert.equal(denied.h.created.length,1);}finally{await denied.h.close();}
});
it('resolves live capabilities once per authorized selection pair, not once per effort row',async()=>{
 const {h,bridge,invoke}=await fixture(false,[chosen]);try{
  const seen:string[]=[];const original=bridge.resolveModel.bind(bridge);
  bridge.resolveModel=async(...args)=>{seen.push(args[1]);return original(...args);};
  h.updatePolicy({routing:{...config,candidatePool:[{...chosen,effort:'high'},{...chosen,effort:'xhigh'},{provider:acp,model:'unresearched'}]}});
  assert.equal((await invoke(SMART_TOOL)).isError,true);assert.deepEqual(seen,[neon]);assert.equal(h.created.length,1);
 }finally{await h.close();}
});
it('revalidates a reviewed nomination before minting the native receipt',async()=>{
 const {h,bridge,invoke}=await fixture(false);try{
  const original=bridge.resolveModel.bind(bridge);let resolutions=0;
  bridge.resolveModel=async(...args)=>{
    if(args[1]===neon && ++resolutions===2) bridge.efforts.set(neon,['high']);
    return original(...args);
  };
  const rejected=await invoke(SMART_TOOL);assert.equal(rejected.isError,true);assert.match(JSON.stringify(rejected),/capabilities changed/);
  assert.equal(h.created.length,1);assert.equal(h.adapter.requests.filter(r=>r.purpose==='team-router-review').length,1);
 }finally{await h.close();}
});
it('refuses an unattested reviewer without touching the route or blocking unrelated root steps',async()=>{
 const {h,bridge,root,invoke}=await fixture(false);try{
  h.updatePolicy({routing:{...config,smart:{...smart,reviewer:{...reviewer,provider:acp,model:'strong'}}}});
  assert.equal((await invoke(SMART_TOOL)).isError,true);assert.equal(bridge.requests.length,0);assert.equal(h.created.length,1);
  await h.drive(root,'A separate normal step');assert.ok(bridge.requests.some(r=>r.sessionId===root.id));
 }finally{await h.close();}
});

it('redacts thrown provider and approval text while identifying the failed preparation stage',async t=>{
  const fixedPair={provider:'offline',model:'fast'};
  const {h,bridge,invoke}=await fixture(false,[chosen,fixedPair]); t.after(()=>h.close());
  const fail=(reason:string)=>()=>{throw new Error(`SECRET_PROVIDER_REQUEST_${reason}`);};
  const check=async(args:object,stage:RegExp)=>{
    const result=await invoke(SMART_TOOL,args); assert.equal(result.isError,true);
    assert.match(result.error.message,/^not_started:/); assert.match(result.error.message,stage);
    assert.doesNotMatch(JSON.stringify(result),/SECRET_PROVIDER_REQUEST|PRIVATE_CHILD_TASK/);
  };
  const reviewerStream=t.mock.method(h.adapter,'stream',fail('stream'));
  await check(task,/Reviewer did not complete/); reviewerStream.mock.restore();
  const reviewerPrepare=t.mock.method(h.ctx.llm,'prepareCall',fail('reviewer route'));
  await check(task,/Reviewer preparation failed/); reviewerPrepare.mock.restore();
  h.fibers.push(await h.ctx.plugin(ctx=>ctx.provide('approval',{request:fail('approval')} as never)));
  await check({...task,requestedTarget:{...chosen,reasoningEffort:'low'}},/target confirmation failed/);
  h.updatePolicy({routing:{...config,builtins:{...config.builtins,quick:{binding:{mode:'explicit',...chosen,reasoningEffort:'low'}}}}});
  t.mock.method(bridge,'listModels',fail('catalog'));
  await check({...task,category:'quick'},/Fixed target preflight failed/);
  assert.equal(h.created.length,1);
});
it('an explicitly enabled reviewer sees no task text, cannot abstain-and-fallback, and cannot approve a stale selection',async()=>{
 const {h,invoke}=await fixture(true,[chosen],true);try{
  const withJudge={...config,smart:{...smart,reviewer}};h.updatePolicy({routing:withJudge});
  h.adapter.reviewerReply='{"decision":"abstain"}';assert.equal((await invoke(SMART_TOOL)).isError,true);assert.equal(h.created.length,1);
  h.adapter.reviewerReply='{"decision":"approve"}';
  const gate=h.adapter.holdNextRequest(r=>r.purpose==='team-router-review');const pending=invoke(SMART_TOOL);await gate.started;
  h.updatePolicy({routing:{...withJudge,candidatePool:[]}});gate.release();assert.equal((await pending).isError,true);assert.equal(h.created.length,1);
  h.updatePolicy({routing:withJudge});const accepted=await invoke(SMART_TOOL);assert.equal(accepted.isError,false,JSON.stringify(accepted));assert.equal(h.created.length,2);
  const reviews=h.adapter.requests.filter(r=>r.purpose==='team-router-review');assert.equal(reviews.length,3);
  for(const review of reviews) {assert.deepEqual(review.tools,[]);assert.equal(review.sessionId,undefined);assert.doesNotMatch(JSON.stringify(review.messages),/PRIVATE_CHILD_TASK|visual-child/);}
 }finally{await h.close();}
});

for (const team of [false, true]) {
  it(`uses current grants and blocks revocation during final ${team ? 'Team preflight' : 'native approval'}`, async t => {
    const {h,bridge,invoke} = await fixture(team, []);
    t.after(() => h.close());
    assert.equal((await invoke(SMART_TOOL)).isError, true);
    h.setRoutes([chosen]);
    assert.equal((await invoke(SMART_TOOL, {...task, name:'permitted'})).isError, false);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    if (team) {
      const original = h.ctx.llm.resolveCallConfig.bind(h.ctx.llm);
      let checks = 0;
      t.mock.method(h.ctx.llm, 'resolveCallConfig', async (...args) => {
        if (++checks === 2) { entered.resolve(); await release.promise; }
        return original(...args);
      });
    } else {
      h.fibers.push(await h.ctx.plugin(ctx => ctx.provide('approval', {
        async request() { entered.resolve(); await release.promise; return 'allowed-once'; }
      } as never)));
      h.ctx.on('tools/pre-execute', (exec,next) => exec.name==='subagent' ? Promise.resolve({kind:'ask',reason:'offline approval'}) : next());
    }
    const result = invoke(SMART_TOOL);
    await Promise.race([entered.promise,result.then(r=>assert.fail(JSON.stringify(r)))]);
    h.setRoutes([{provider:'another-channel',model:neon}]);
    release.resolve();
    assert.equal((await result).isError,true);
    assert.equal(h.created.length,2);
    assert.equal(bridge.requests.filter(r=>r.purpose==='team-router-review').length,0);
  });

  it(`rechecks authorized candidates after a reviewer waits for ${team ? 'Team' : 'ordinary'} delegation`, async t => {
    const {h,invoke} = await fixture(team,[chosen],true);
    t.after(() => h.close());
    h.updatePolicy({routing:{...config,smart:{...smart,reviewer}}});
    const gate=h.adapter.holdNextRequest(r=>r.purpose==='team-router-review');
    const result=invoke(SMART_TOOL);
    await gate.started;
    h.setRoutes(undefined);
    gate.release();
    assert.equal((await result).isError,true);
    assert.equal(h.created.length,1);
  });
}

for (const change of ['unrelated','refreshed','removed','adapter','revocation'] as const) {
  it(`handles ${change} change while gathering smart candidates`,async t=>{
    const {h,bridge,invoke,registration}=await fixture(false);
    t.after(()=>h.close());
    const entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
    const list=bridge.listModels.bind(bridge);
    let first=true, removed=false;
    t.mock.method(bridge,'listModels',async provider=>{
      if(first){first=false;entered.resolve();await release.promise;}
      return removed?[]:list(provider);
    });
    const pending=invoke(SMART_TOOL);
    await entered.promise;
    if(change==='adapter') {registration();h.ctx.llm.registerAdapter([acp],new OfflineAdapter());}
    else if(change==='revocation') h.setRoutes(undefined);
    else {
      removed=change==='removed';
      h.ctx.emit('llm/models-updated',change==='unrelated'?'uninvolved-provider':acp);
    }
    release.resolve();
    const allowed=change==='unrelated'||change==='refreshed';
    assert.equal((await pending).isError,!allowed);
    assert.equal(h.created.length,allowed?2:1);
  });
}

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

for (const churn of ['reviewer-only','selected'] as const) it(`bounds nomination rereads under ${churn} directory churn`,async t=>{
  const {h,bridge,invoke}=await fixture(false); t.after(()=>h.close());
  const resolve=bridge.resolveModel.bind(bridge);
  let reads=0;
  t.mock.method(bridge,'resolveModel',async(...args)=>{
    if(args[1]===neon){ reads++; h.ctx.emit('llm/models-updated',churn==='selected'?acp:reviewer.provider); }
    return resolve(...args);
  });
  const result=await invoke(SMART_TOOL);
  if(churn==='selected') {
    assert.equal(result.isError,true); assert.match(result.error.message,/catalog_updated: antigravity-acp/);
    assert.equal(reads,3); assert.equal(h.created.length,1);
  } else {
    assert.equal(result.isError,false,JSON.stringify(result)); assert.equal(h.created.length,2);
  }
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
      if (change==='config') h.updatePolicy({routing:{...settings,candidatePool:[]}});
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

it('withdraws managed tools on a live settings change and never executes a removed native entry',async t=>{
  const {h,root,toolStep,invoke}=await fixture(false);t.after(()=>h.close());
  h.updatePolicy({routing:safeRouting()});
  assert.equal(h.ctx.tools.get(SMART_TOOL,root),undefined);
  assert.ok(toolStep.declarations.some(tool=>tool.name===SMART_TOOL));
  assert.equal((await invoke(SMART_TOOL)).isError,true);
  h.updatePolicy({routing:config});
  assert.ok(h.ctx.tools.get(SMART_TOOL,root));
  const native=h.fibers.find(f=>f.runtime?.name==='tool-subagent');
  assert.ok(native);await native.dispose();
  assert.equal((await invoke(SMART_TOOL)).isError,true);
  assert.equal(h.created.length,1);
  await h.unloadRouter();
  assert.equal(h.ctx.tools.get(SMART_TOOL,root),undefined);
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

it('builds balanced smart-routing guidance and restrained periodic reminders across delegation modes', async t => {
  const sf = parseRoutingConfig({
    ...config,
    behavior: { guidance: true, delegationMode: 'specialist-first', strict: false },
    builtins: { ...config.builtins, scout: { enabled: true }, quick: { binding: { mode: 'explicit', provider: 'offline', model: 'fast', reasoningEffort: 'high' } } },
    custom: [customCategory('custom-audit', { purpose: 'Check <system> boundaries', avoid: 'No routine edits' })],
  });
  const sfGuide = buildSmartSubagentGuidance(sf);
  assert.match(sfGuide, /^Specialist-first: Direct: simple, small, known/);
  assert.match(sfGuide, /delegate via `smart_subagent`/);
  assert.match(sfGuide, /Reuse fit existing agents via `send_message`/);
  assert.match(sfGuide, /never split trivial serial steps/);
  assert.match(sfGuide, /Broad unknowns\? May delegate read-only `scout`/);
  assert.match(sfGuide, /end the turn; child completion wakes you automatically.*Never poll with `wait_agent` or `list_agents`/);
  assert.match(sfGuide, /On-demand only \(prefer direct\): .*quick.*unspecified/);
  assert.doesNotMatch(sfGuide, /<system>/);
  assert.match(sfGuide, /\\u003csystem\\u003e/);

  const sfReminder = buildSmartSubagentReminder(sf);
  assert.match(sfReminder, /^\[team-router: smart\/specialist-first\] Direct:/);
  assert.match(sfReminder, /Reuse fit existing agents via `send_message`/);
  assert.match(sfReminder, /Proactive categories: .*scout/);
  assert.match(sfReminder, /\(on-demand only: .*quick.*unspecified\)/);
  assert.match(sfReminder, /Same-turn result required: one `wait_agent`, `timeout_ms` ≥ 180000/);
  assert.ok(Buffer.byteLength(sfReminder, 'utf8') < 700 + 183, `smart reminder should stay compact, got ${Buffer.byteLength(sfReminder, 'utf8')} bytes`);

  const orch = parseRoutingConfig({ ...sf, behavior: { guidance: true, delegationMode: 'orchestrator', strict: false } });
  assert.match(buildSmartSubagentGuidance(orch), /^Orchestrator: Delegate substantive work by default via `smart_subagent`/);
  assert.match(buildSmartSubagentReminder(orch), /^\[team-router: smart\/orchestrator\] Delegate substantive work by default via `smart_subagent`/);

  // Unified local-first guidance and reminders align with local_agent_delegate without contradicting smart_subagent.
  const localFirstOrch = parseRoutingConfig({
    ...orch,
    localAgents: {
      priority: 'local-first',
      agents: { codex: { enabled: true }, agy: { enabled: true } },
      exceptions: [],
      allowWrite: false,
      writePolicy: 'worktree',
      timeoutSeconds: 600,
    },
  });
  const localCtx = { readyAgents: ['codex', 'agy'] as const, writePolicy: 'worktree' as const };
  const lfGuide = buildSmartSubagentGuidance(localFirstOrch, localCtx);
  assert.match(lfGuide, /^Orchestrator: Delegate substantive work by default via `local_agent_delegate`/);
  assert.match(lfGuide, /Local-first \(codex, agy; auto-worktree for edits; code-review\/scout stay read-only\)/);
  assert.match(lfGuide, /resume_run_id/);
  assert.match(lfGuide, /Do not bypass plugin routing with raw `subagent`/);
  assert.doesNotMatch(lfGuide, /do not fall back to a different tool/);

  const lfReminder = buildSmartSubagentReminder(localFirstOrch, localCtx);
  assert.match(lfReminder, /^\[team-router: local-first\/orchestrator\] Delegate substantive work by default via `local_agent_delegate`/);
  assert.match(lfReminder, /Local-first \(codex, agy; auto-worktree for edits; code-review\/scout stay read-only\)/);
  assert.match(lfReminder, /resume_run_id/);
  assert.match(lfReminder, /Never fall back to raw `subagent`/);
  assert.ok(Buffer.byteLength(lfReminder, 'utf8') < 1024, `local-first smart reminder should stay compact, got ${Buffer.byteLength(lfReminder, 'utf8')} bytes`);

  // When no local agents are ready, local-first falls back cleanly to smart_subagent.
  const noReadyGuide = buildSmartSubagentGuidance(localFirstOrch, { readyAgents: [], writePolicy: 'worktree' });
  assert.match(noReadyGuide, /^Orchestrator: Delegate substantive work by default via `smart_subagent`/);
  assert.match(buildSmartSubagentReminder(localFirstOrch, { readyAgents: [], writePolicy: 'worktree' }), /^\[team-router: smart\/orchestrator\]/);

  // Even without a configured smart pool/reviewer, local-first with ready local agents stays runnable.
  const unrunnableWithLocal = parseRoutingConfig({
    ...localFirstOrch,
    smart: { mode: 'best-effort' },
    builtins: { quick: { binding: { mode: 'explicit', provider: 'offline', model: 'fast' } } },
    custom: [],
  });
  assert.match(buildSmartSubagentReminder(unrunnableWithLocal, localCtx), /^\[team-router: local-first\/orchestrator\]/);

  const passive = parseRoutingConfig({ ...sf, behavior: { guidance: true, delegationMode: 'passive', strict: false } });
  assert.doesNotMatch(buildSmartSubagentGuidance(passive), /Specialist-first:|Orchestrator:|never split trivial/);
  assert.match(buildSmartSubagentGuidance(passive), /smart_subagent/);
  assert.match(buildSmartSubagentGuidance(passive), /Never poll with `wait_agent` or `list_agents`/);
  assert.equal(buildSmartSubagentReminder(passive), '');

  const noGuidance = parseRoutingConfig({ ...sf, behavior: { guidance: false, delegationMode: 'orchestrator', strict: false } });
  const noGuidanceText = buildSmartSubagentGuidance(noGuidance);
  assert.doesNotMatch(noGuidanceText, /Orchestrator:|wait_agent|list_agents/);
  assert.match(noGuidanceText, /Active category IDs:.*custom-audit/);
  assert.doesNotMatch(noGuidanceText, /JSON \[id,purpose,avoid\?\]|boundaries|No routine edits/);
  assert.equal(buildSmartSubagentReminder(noGuidance), '');

  const unrunnable = parseRoutingConfig({ ...sf, smart: { mode: 'best-effort' }, builtins: { quick: { binding: { mode: 'explicit', provider: 'offline', model: 'fast' } } }, custom: [] });
  assert.equal(buildSmartSubagentReminder(unrunnable), '');

  assert.equal(SMART_REMINDER_REFRESH_TURNS, 4);
  const history: Array<{ role: string; sourceKind: string; text?: string }> = [];
  for (let turn = 1; turn <= 10; turn++) {
    const emit = shouldEmitNativeSubagentReminder(sfReminder, history, SMART_REMINDER_REFRESH_TURNS);
    assert.equal(emit, turn === 1 || turn === 5 || turn === 9, `turn ${turn}`);
    history.push({ role: 'user', sourceKind: 'user' }, ...(emit ? [{ role: 'user', sourceKind: REMINDER_SOURCE, text: sfReminder }] : []), { role: 'assistant', sourceKind: 'model' });
  }

  // Live session check: smart reminder emits on turn 1 and stays silent on turn 2.
  const { h, root } = await fixture(false);
  t.after(() => h.close());
  await h.drive(root, 'First question');
  await h.drive(root, 'Second question');
  const reminders = root.session.deriveMessages().filter(m => m.source.kind === REMINDER_SOURCE);
  assert.equal(reminders.length, 1);
  assert.match((reminders[0]!.content[0] as { text: string }).text, /\[team-router: smart\/orchestrator\]/);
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
  }, { routing: { ...config, builtins: { ...config.builtins, quick: { binding: { mode: 'explicit', provider: 'offline', model: 'fast', reasoningEffort: 'high' } } } }, stateDir: join(h.directory, 'routes') });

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
  assert.equal(smartRes.value.review.decision.decision,'approve');assert.equal(fixedRes.value.review.pool,'fixed-rule');
  assert.doesNotMatch(JSON.stringify(smartRes.content),/reviewedCandidates|nominationReason/);
  assert.equal(h.created.length, 3);
  assert.equal(h.adapter.requests.filter(r => r.purpose === 'team-router-review').length, 1);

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

it('keeps strict reviewed.required mode closed to PTC roots (B1)', async t => {
  const h = await NativeHarness.create({ routing: safeRouting() }, false);
  t.after(() => h.close());
  await h.unloadRouter();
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
  const ptcRoot: VerifiedPtcRoot = {
    declaredBy: step => step?.declares(runCodeEntry) === true,
    bindings: (_scope, step) => step !== undefined ? stepBindings : h.ctx.tools.getAll(rootAgent),
    binding: (name, scope, step) => {
      const live = h.ctx.tools.getAll(scope).find(tool => tool.name === name);
      if (!live || step === undefined) return live;
      return stepBindings.find(tool => tool.name === name) === live ? live : undefined;
    },
  };
  const strictConfig = {
    ...safeRouting(),
    defaultTarget: { mode: 'explicit' as const, provider: 'offline', model: 'fast', reasoningEffort: 'high' },
    reviewed: { mode: 'required' as const, reviewer, priority: 'balanced' as const },
  };
  h.routerFiber = await h.ctx.plugin({
    ...router,
    apply: async (ctx, c) => {
      const base = alpha4Coverage(ctx);
      await new router.TeamRouter(ctx, c, {
        cards: MODEL_EVIDENCE,
        coverage: {
          ...base,
          auditedRoot: () => ({ kind: 'ptc', root: ptcRoot }),
          assertNativeRegistry: () => { throw new Error('Reviewed routing requires an audited alpha.4 native tool registry.'); },
          assertCaller: () => { throw new PreparationRefused('Reviewed routing requires an audited alpha.4 native tool registry.'); },
        },
      }).start();
    },
  }, { routing: strictConfig, stateDir: join(h.directory, 'routes') });

  rootAgent = await h.lead('strict-ptc', undefined, 'offline');
  h.setRoutes([{ provider: 'offline', model: 'fast' }]);
  stepBindings = h.ctx.tools.getAll(rootAgent);
  const ptcStep = ToolStep.capture({ getAll: () => [runCodeEntry] }, rootAgent);
  const ptcPipeline = new ToolExecutionPipeline(h.ctx, {
    get: (name, scope, step) => scope === rootAgent && ptcRoot.declaredBy(step) ? ptcRoot.binding?.(name, rootAgent, step) : undefined,
  });
  const prep = await ptcPipeline.prepare({
    callId: ToolCallId('strict-ptc-1'),
    name: REVIEWED_TOOL,
    arguments: { ...task, category: 'quick' },
    agent: rootAgent,
    toolStep: ptcStep,
    signal: h.signals.signal,
  });
  assert.equal(prep.kind, 'dispatch');
  const disp = await ptcPipeline.dispatch(prep.exec);
  const res = await ptcPipeline.complete(prep.exec, disp);
  assert.equal(res.isError, true);
  assert.match(res.error.message, /native tool registry/);
  assert.equal(h.created.length, 1);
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
        const isTarget = lastText.includes(team ? '"name": "team_route_delegate"' : '"name": "subagent"');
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

    // 1. Auto Review allows BOTH smart_subagent AND nested subagent/team_route_delegate, even with an unrelated duplicate tool collision.
    const allowed = await runPtcCall({ ...task, name: 'ptc-e2e-child' }, true);
    assert.equal(allowed.isError, false, JSON.stringify(allowed));
    assert.equal(h.created.length, 2);
    assert.ok(autoReviewSeen.some(text => text.includes(`"name": "${SMART_TOOL}"`)), 'Auto Review saw outer smart_subagent');
    assert.ok(autoReviewSeen.some(text => text.includes(team ? '"name": "team_route_delegate"' : '"name": "subagent"')), 'Auto Review saw inner delegation tool with real arguments');

    // 2. When Auto Review denies the inner delegation tool, smart_subagent reports no child started and launches ZERO children.
    autoDenySubagent = true;
    const denied = await runPtcCall({ ...task, category: 'quick', name: 'ptc-e2e-denied' });
    assert.equal(denied.isError, true);
    assert.match(JSON.stringify(denied), /no child was started/);
    assert.equal(h.created.length, 2);

    autoDenySubagent = false;
    const append = root.session.append.bind(root.session);
    let rejectedWrites = 0;
    const targetTool = team ? 'team_route_delegate' : 'subagent';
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

for (const change of ['refreshed-chosen', 'refreshed-other', 'removed', 'adapter', 'revocation'] as const) {
  it(`handles ${change} while waiting on the smart reviewer stream`, async t => {
    const { h, bridge, invoke, registration } = await fixture(false);
    t.after(() => h.close());
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const list = bridge.listModels.bind(bridge);
    const stream = h.adapter.stream.bind(h.adapter);
    let removed = false;
    t.mock.method(bridge, 'listModels', async provider => removed ? [] : list(provider));
    t.mock.method(h.adapter, 'stream', async function* (options) {
      if (options.purpose === 'team-router-review') {
        entered.resolve();
        await release.promise;
      }
      yield* stream(options);
    });
    const pending = invoke(SMART_TOOL);
    await entered.promise;
    if (change === 'adapter') {
      registration();
      h.ctx.llm.registerAdapter([acp], new OfflineAdapter());
    } else if (change === 'revocation') {
      h.setRoutes(undefined);
    } else if (change === 'refreshed-other') {
      h.ctx.emit('llm/models-updated', 'offline');
    } else {
      removed = change === 'removed';
      h.ctx.emit('llm/models-updated', acp);
    }
    release.resolve();
    const res = await pending;
    const allowed = change === 'refreshed-chosen' || change === 'refreshed-other';
    assert.equal(res.isError, !allowed, JSON.stringify(res));
    assert.equal(h.created.length, allowed ? 2 : 1);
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
