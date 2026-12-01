import assert from 'node:assert/strict';
import { join } from 'node:path';
import { it } from 'node:test';
import * as nativeTool from '@deepseek-ai/dsh-tool-subagent';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import * as router from '../src/index.ts';
import { SMART_TOOL, REVIEWED_TOOL } from '../src/adapter/dsh/reviewed-dispatch.ts';
import { rc5Coverage } from '../src/adapter/dsh/reviewed-coverage.ts';
import { MODEL_EVIDENCE } from '../src/core/model-evidence.ts';
import { resolveActiveRegistry, requiredGrantPairs } from '../src/core/active-registry.ts';
import { parseRoutingConfig, routingConfigFingerprint } from '../src/core/routing-policy.ts';
import { NativeHarness, OfflineAdapter, safeRouting } from './helpers.ts';

const acp = 'antigravity-acp', neon = 'gemini-4-neon';
const chosen = {provider:acp,model:neon};
const reviewer = {provider:'offline',model:'review',allowScenarioData:true} as const;
const smart = {mode:'best-effort'} as const;
const config = {...safeRouting(), behavior:{...safeRouting().behavior,strict:true,delegationMode:'orchestrator' as const},
  defaultTarget:{mode:'explicit' as const,provider:'offline',model:'fast',reasoningEffort:'high'},candidatePool:[chosen],smart};
const task = {category:'visual-engineering',workload:'visual',depth:'routine',focus:'interaction',name:'visual-child',description:'Visual polish',prompt:'PRIVATE_CHILD_TASK'};

it('parses best-effort only with explicit selection and consent; saving it implies neither grants nor strict review',()=>{
  const parsed = parseRoutingConfig(config);
  assert.equal(parsed.reviewed,undefined); assert.deepEqual(parsed.smart,smart);
  assert.deepEqual(requiredGrantPairs(resolveActiveRegistry(parsed)),[]);
  assert.deepEqual(parsed.defaultTarget,config.defaultTarget);
  assert.notEqual(routingConfigFingerprint(parsed),routingConfigFingerprint({...parsed,smart:{...smart,reviewer}}));
  for(const invalid of [{...config,candidatePool:undefined},{...config,smart:{mode:'strict'}},{...config,smart:{...smart,allowScenarioData:true}},
    {...config,smart:{...smart,reviewer:{...reviewer,allowScenarioData:false}}},{...config,smart:{...smart,reviewer:{...reviewer,effort:'high'}}},
    {...config,reviewed:{mode:'required',reviewer,priority:'balanced'}}]) assert.throws(()=>parseRoutingConfig(invalid),TypeError);
});

// Real agent, tool guard, tool admission, Team, native spawn and authorization projection.
// No actual ACP/API calls: adapters expose controlled live inventory, capabilities and streams.
async function fixture(team:boolean, grants=[chosen], testReviewer=false) {
  const h=await NativeHarness.create({routing:config},team);
  try {
    const bridge=new OfflineAdapter();
    bridge.listModels=async provider=>['strong',neon,'unresearched'].map(id=>({provider,id,name:id,inputModalities:['text' as const]}));
    bridge.efforts.set(neon,['low']); // No measured card at this exact effort; the public qualitative recipe is required.
    h.ctx.llm.registerAdapter([acp],bridge);
    await h.unloadRouter(); h.fibers.push(await h.ctx.plugin(nativeTool,{provider:'spawn',modelSelection:true}));
    h.routerFiber=await h.ctx.plugin({...router,apply:async(ctx,c)=>{
      const coverage=rc5Coverage(ctx);
      if(testReviewer) coverage.assertReviewer=provider=>{assert.equal(provider,'offline');}; // only the synthetic verdict tests
      await new router.TeamRouter(ctx,c,{cards:MODEL_EVIDENCE,coverage}).start();
    }},{routing:config,stateDir:join(h.directory,'routes')});
    const root=await h.lead('mixed',undefined,acp);
    if(grants.length) root.session.append('subagent/model-selection-policy',{allowedModels:grants});
    const toolSet=await h.ctx.tools.resolve({agent:root,modelSelection:{provider:acp,model:'strong'},signal:h.signals.signal});
    let id=0;
    const invoke=async(name:string,args:object=task)=>{
      const out=await h.ctx.tools.execute({agent:root,toolSet,signal:h.signals.signal,calls:[{type:'tool-call',name,id:ToolCallId(`best-effort-${++id}`),arguments:JSON.stringify(args)}]});
      return out.results[0]!.result;
    };
    return {h,bridge,root,invoke,toolSet};
  } catch(error){await h.close();throw error;}
}
for(const team of [false,true]) it(`routes a mixed-ACP ${team?'Team':'ordinary'} child at a selected model's live low effort without calling any reviewer`,async()=>{
 const {h,bridge,root,invoke,toolSet}=await fixture(team);
 try {
  assert.equal(h.ctx.tools.executable(REVIEWED_TOOL,root,toolSet),undefined);
  assert.ok(h.ctx.tools.executable(SMART_TOOL,root,toolSet));
  assert.throws(()=>rc5Coverage(h.ctx).assertCaller(root,acp),/not a verified/);
  // An ordinary root step stays live with the actual unattested parent; legacy guidance does not prescribe the saved fixed route.
  await h.drive(root,'Normal unrelated turn');const parent=bridge.requests.find(r=>r.sessionId===root.id)!;
  assert.ok(parent);
  const assembly=await h.ctx.systemPrompt.assemble({scope:root,agent:root});
  assert.match(assembly.sections.find(s=>s.name==='team-router:policy')!.text,/smart_subagent/);
  if(team) assert.equal((await invoke('team_route_delegate',{category:task.category,prompt:task.prompt,description:task.description})).isError,true);
  const ok=await invoke(SMART_TOOL);assert.equal(ok.isError,false,JSON.stringify(ok));
  const audit=(ok.value as {review:{decision:{decision:string};reviewedCandidates:number;mode:string;selected:string}}).review;
  assert.equal(audit.mode,'best-effort');assert.equal(audit.decision.decision,'not-configured');assert.equal(audit.reviewedCandidates,0);
  assert.deepEqual(JSON.parse(audit.selected),[acp,neon,'low']);
  assert.equal(h.created.length,2);assert.equal(h.created[1]?.model.current()?.model,neon);
  assert.equal([...bridge.requests,...h.adapter.requests].filter(r=>r.purpose==='team-router-review').length,0);
  if(team){const status=await h.status(root);assert.equal(status.executions[0]?.source,'smart-pool');assert.equal(status.categories[0]?.source,'smart-pool');}
  else { // Other host-native calls are outside the best-effort wrapper; e.g. a user-chosen raw delegation remains host-authorized.
    const raw=await invoke('subagent',{description:'ordinary',prompt:'direct',name:'raw',provider:acp,model:neon,reasoning_effort:'low'});
    assert.equal(raw.isError,false,JSON.stringify(raw));assert.equal(h.created.length,3);
  }
 }finally{await h.close();}
});
it('never substitutes outside the list, authorization, current effort, local dossier or required capability',async()=>{
 const {h,bridge,invoke}=await fixture(false,[chosen,{provider:acp,model:'unresearched'},{provider:acp,model:'absent'}]);try{
  const refuse = async(reason:RegExp,attrs:object={})=>{
    const result=await invoke(SMART_TOOL,{...task,...attrs});assert.equal(result.isError,true);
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
it('revalidates a local-only nomination before minting the native receipt',async()=>{
 const {h,bridge,invoke}=await fixture(false);try{
  const original=bridge.resolveModel.bind(bridge);let resolutions=0;
  bridge.resolveModel=async(...args)=>{
    if(args[1]===neon && ++resolutions===2) bridge.efforts.set(neon,['high']);
    return original(...args);
  };
  const rejected=await invoke(SMART_TOOL);assert.equal(rejected.isError,true);assert.match(JSON.stringify(rejected),/capabilities changed/);
  assert.equal(h.created.length,1);assert.equal(h.adapter.requests.length,0);
 }finally{await h.close();}
});
it('refuses an unattested reviewer without touching the route or blocking unrelated root steps',async()=>{
 const {h,bridge,root,invoke}=await fixture(false);try{
  h.updatePolicy({routing:{...config,smart:{...smart,reviewer:{...reviewer,provider:acp,model:'strong'}}}});
  assert.equal((await invoke(SMART_TOOL)).isError,true);assert.equal(bridge.requests.length,0);assert.equal(h.created.length,1);
  await h.drive(root,'A separate normal step');assert.ok(bridge.requests.some(r=>r.sessionId===root.id));
 }finally{await h.close();}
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
