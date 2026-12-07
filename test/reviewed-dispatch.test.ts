import { NativeToolRegistry, ToolExecutionPipeline, ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import assert from 'node:assert/strict';
import {it} from 'node:test';
import {join} from 'node:path';
import * as nativeTool from '@deepseek-ai/dsh-tool-subagent';
import { ToolCallId, type StreamChunk } from '@deepseek-ai/dsh-llm';
import {defineTool, ToolBatchExecutionError, type ToolExecution} from '@deepseek-ai/dsh-tools';
import { ApprovalService } from '@deepseek-ai/dsh-user-approval';
import {NativeHarness, OfflineAdapter, customCategory, safeRouting, route} from './helpers.ts';
import * as router from '../src/index.ts';
import { bounded, NativeOuterStep, REVIEWED_TOOL } from '../src/adapter/dsh/reviewed-dispatch.ts';
import {alpha4Coverage} from '../src/adapter/dsh/reviewed-coverage.ts';
import {MODEL_EVIDENCE} from '../src/core/model-evidence.ts';
import {ExecutionStore} from '../src/core/execution-store.ts';
const policy={mode:'required',reviewer:{provider:'offline',model:'review',allowScenarioData:true},priority:'balanced'} as const;
const card={...MODEL_EVIDENCE[0]!,provider:'offline',model:'fast'};
async function fixture(team:boolean, candidates=[card], grants=['fast'], parentEffort?: string) {
 const config=safeRouting(); config.reviewed=policy;
 const h=await NativeHarness.create({routing:config},team);
 try {
  await h.unloadRouter(); h.fibers.push(await h.ctx.plugin(nativeTool,{provider:'spawn',modelSelection:true}));
  h.routerFiber=await h.ctx.plugin({...router,apply:async(ctx,c)=>{
    // Offline fixture attests only the no-I/O synthetic adapter; use the production backend check and actual handler.
    const coverage=alpha4Coverage(ctx);
    await new router.TeamRouter(ctx,c,{cards:candidates,coverage:{...coverage,
      assertCaller:(_a,p)=>assert.equal(p,'offline'),assertReviewer:p=>assert.equal(p,'offline')}}).start();
  }},{routing:config,stateDir:join(h.directory,'routes')});
  const root=await h.lead('lead',parentEffort); h.authorize(root,grants);
  const toolStep=ToolStep.capture(h.ctx.tools, root);
  let n=0;
  const exec=async(name:string,args:object, signal=h.signals.signal)=>{
    const b=await h.ctx.tools.execute({agent:root,toolStep,signal,calls:[{type:'tool-call',name,id:ToolCallId(`offline-reviewed-${++n}`),arguments:JSON.stringify(args)}]});
    return b.results[0]!.result;
  };
  return {h,config,root,exec,toolStep, review:(name:string)=>exec(REVIEWED_TOOL,{category:'quick',depth:'routine',workload:'repository-code',prompt:'TASK_SENTINEL',description:'SECRET_LABEL',name})};
 } catch(e) {await h.close();throw e;}
}
for(const team of [false,true]) it(`runs an actual reviewed ${team?'Team':'ordinary'} child; singleton review and no raw delegation`,async()=>{
 const {h,root,review,exec}=await fixture(team);
 try {
  assert.throws(()=>alpha4Coverage(h.ctx).assertCaller(root,'offline'),/not a verified/);
  const denied=await exec('subagent',{prompt:'TASK_SENTINEL',description:'work'}); assert.equal(denied.isError,true);
   const result=await review('checked'); assert.equal(result.isError,false,JSON.stringify(result));
   const shown=JSON.parse(result.content[0]!.text);
   assert.equal(shown.status,'accepted'); assert.equal(shown.name,'checked'); assert.match(shown.nextAction,/end the turn/);
   assert.equal(shown.executionId,team ? result.value.activation.executionId : undefined);
   assert.doesNotMatch(JSON.stringify(shown),/review|nomination|evidenceVersion|TASK_SENTINEL/);
   assert.equal(result.meta.review.decision.decision,'approve','full audit retained outside model-facing content');
  const calls=h.adapter.requests.filter(r=>r.purpose==='team-router-review');assert.equal(calls.length,1);assert.equal(calls[0]!.sessionId,undefined);assert.deepEqual(calls[0]!.tools,[]);
  assert.doesNotMatch(JSON.stringify(calls[0]!.messages),/TASK_SENTINEL|SECRET_LABEL/);
  assert.equal(h.created.length,2);if(team)assert.equal((await h.status(root)).executions.length,1);
 } finally {await h.close();}
});
for(const team of [false,true]) it(`review approval cannot override an independently denied ${team?'Team':'ordinary'} native tool`,async()=>{
 const {h,review}=await fixture(team);try {
  h.ctx.tools.guard(exec=>exec.name===(team?'team_route_delegate':'subagent')?'separate host approval denied':undefined);
   const denied=await review('denied');assert.equal(denied.isError,true);assert.match(denied.error.message,/^not_started:.*correct the blocker/);assert.equal(h.created.length,1);assert.equal(h.adapter.requests.filter(r=>r.purpose==='team-router-review').length,1);
 }finally{await h.close();}
});
it('abstention, unsound output, unknown reviewer, missing consent and late policy changes never submit',async()=>{
 const {h,config,review}=await fixture(true);
 try {
  for(const answer of ['{"decision":"abstain"}','not JSON','{"decision":"switch","id":"c42","reason":"quality"}']){h.adapter.reviewerReply=answer;assert.equal((await review('no-launch')).isError,true);}
  assert.equal(h.adapter.requests.filter(r=>r.purpose==='team-router-review').length,3);
  h.adapter.reviewerReply='{"decision":"approve"}'; const gate=h.adapter.holdNextRequest(r=>r.purpose==='team-router-review');const pending=review('stale');await gate.started;
  h.updatePolicy({routing:{...config,reviewed:{...policy,priority:'speed'}}});gate.release();assert.equal((await pending).isError,true);
  h.updatePolicy({routing:{...config,reviewed:{...policy,reviewer:{...policy.reviewer,model:'missing'}}}});assert.equal((await review('missing')).isError,true); assert.equal(h.created.length,1);
 } finally {await h.close();}
});
it('empty shortlist and custom workflow alias perform zero reviews and zero starts',async()=>{
 const {h,review,root}=await fixture(false,[]);try {
  let executed=0;
  h.fibers.push(await h.ctx.plugin({name:'tool-workflow',inject:['tools'],apply(ctx,config:{toolName:string}) {ctx.tools.register(defineTool({name:config.toolName,description:'Synthetic new workflow',parameters:{},output:{schema:{type:'json'},render:()=>[]},execute:async()=>++executed}));}}, {toolName:'unusual_batch'}));
  assert.equal((await review('no-cards')).isError,true);
  const b=await h.ctx.tools.execute({agent:root,signal:h.signals.signal,calls:[{type:'tool-call',name:'unusual_batch',id:ToolCallId('alias'),arguments:'{}'}]});
  assert.equal(b.results[0]?.result.isError,true);assert.equal(executed,0);assert.equal(h.adapter.requests.length,0);assert.equal(h.created.length,1);
 }finally{await h.close();}
});
it('an omitted effort lock requires an advertised matching default, not the parent effort or an invented high',async()=>{
 const {h,config,review}=await fixture(true);try {
  h.updatePolicy({routing:{...config,builtins:{...config.builtins,quick:{enabled:true,binding:{mode:'explicit',provider:'offline',model:'fast'}}}}});
  assert.equal((await review('unknown-default')).isError,true);assert.equal(h.adapter.requests.length,0);
  const original=h.adapter.resolveModel.bind(h.adapter);const {ReasoningEffortId}=await import('@deepseek-ai/dsh-llm');
  h.adapter.resolveModel=async(...args)=>{const info=await original(...args);return {...info,reasoning:{...info.reasoning!,defaultEffort:ReasoningEffortId('high')}};};
  assert.equal((await review('known-default')).isError,false);assert.equal(h.created.length,2);
 } finally{await h.close();}
});
const pin = {provider:'offline',model:'strong',reasoningEffort:'high'};
const exactTask = {category:'quick',depth:'routine',workload:'repository-code',prompt:'PIN_TASK_SECRET',description:'bounded task',requestedTarget:pin};
for(const team of [false,true]) it(`only an explicit reversible migration relaxes fixed bindings in reviewed ${team?'Team':'ordinary'} routing`,async()=>{
 const {h,config,root,review}=await fixture(team);
 try {
  for(const binding of [{mode:'inherit'},{mode:'explicit',provider:'offline',model:'strong'},{mode:'default'}] as const) {
    const locked={...config,defaultTarget:{mode:'explicit',provider:'offline',model:'strong',reasoningEffort:'high'} as const,builtins:{...config.builtins,quick:{binding}}};
    h.updatePolicy({routing:locked}); assert.equal((await review('locked')).isError,true);
    h.updatePolicy({routing:{...locked,reviewed:{...policy,useAutomaticPool:true}}});
    const ok=await review(`auto-${binding.mode}`); assert.equal(ok.isError,false,JSON.stringify(ok));
    if(team){const status=await h.status(root);const cat=status.categories.find(c=>c.id==='quick')!;assert.equal(cat.source,'automatic-pool');assert.equal(cat.target,null);assert.equal(status.executions.at(-1)!.source,'automatic-pool');}
    h.updatePolicy({routing:locked}); assert.equal((await review('restored')).isError,true);
  }
  assert.equal(h.adapter.requests.filter(r=>r.purpose==='team-router-review').length,3); assert.equal(h.created.length,4);
 } finally{await h.close();}
});
for(const team of [false,true]) it(`disabling reviewed mode restores the actual ${team?'Team':'ordinary strict'} fixed route`,async()=>{
 const {h,config,exec,review}=await fixture(team,[card],['fast','strong']);
 try {
  const {reviewed:_disabled,...legacy}=config;
  const fixed={...legacy,behavior:{...config.behavior,strict:true},defaultTarget:{mode:'explicit' as const,...pin}};
  h.updatePolicy({routing:{...fixed,reviewed:{...policy,useAutomaticPool:true}}});
  assert.equal((await review('pooled')).isError,false);assert.equal(h.created[1]!.model?.current()?.model,'fast');
  h.updatePolicy({routing:{...fixed,preference:'speed'}});assert.equal((await review('not-enabled')).isError,true);
  const basic={description:'restore original',prompt:'verify legacy routing',name:'restored'};
  if(!team){const denied=await exec('subagent',{...basic,provider:'offline',model:'fast',reasoning_effort:'high'});assert.equal(denied.isError,true);}
  const ok=await exec(team?'team_route_delegate':'subagent',team?{...basic,category:'quick'}:{...basic,provider:'offline',model:'strong',reasoning_effort:'high'});
  assert.equal(ok.isError,false,JSON.stringify(ok));assert.equal(h.created[2]!.model?.current()?.model,'strong');
  assert.equal(h.adapter.requests.filter(r=>r.purpose==='team-router-review').length,1);
 }finally{await h.close();}
});
it('a child stream arriving before its parent cannot consume the scripted root tool call',async()=>{
 const adapter=new OfflineAdapter();
 adapter.callToolOnNextRequest('root',REVIEWED_TOOL, exactTask);
 const blocks=async(sessionId:string)=>Array.fromAsync(adapter.stream({provider:'offline',model:'strong',sessionId,messages:[]}));
 const hasTool=(chunks:StreamChunk[])=>chunks.some(c=>c.type==='block-start' && c.blockType==='tool-call');
 assert.equal(hasTool(await blocks('active-child')),false);
 assert.equal(hasTool(await blocks('root')),true);
 assert.equal(hasTool(await blocks('root')),false);
});
for(const team of [false,true]) it(`requires host confirmation for each exact ${team?'Team':'ordinary'} request; no persistent pin or fallback`,async()=>{
 const strong={...card,model:'strong',costUsdPerTask:2};
 const {h,config,root,exec,review}=await fixture(team,[{...card,costUsdPerTask:1},strong],['fast','strong']);
 try {
  const auto={...config,reviewed:{...policy,useAutomaticPool:true as const}}; h.updatePolicy({routing:auto});
  const count=()=>h.adapter.requests.filter(r=>r.purpose==='team-router-review').length;
  const none=await exec(REVIEWED_TOOL,exactTask); assert.equal(none.isError,true); assert.equal(count(),0);assert.equal(h.created.length,1);
  h.fibers.push(await h.ctx.plugin(ApprovalService,{policy:'ask'}));
  let allowed=true;const asks:string[]=[];h.ctx.on('approval/request',async req=>{assert.equal(req.toolName,REVIEWED_TOOL);assert.ok(req.callId);asks.push(req.reason!);return allowed?'allowed-once':'rejected';});
  const drivePin=async()=>{h.adapter.callToolOnNextRequest(root.id,REVIEWED_TOOL,exactTask);await h.drive(root,'Use the specified exact target once.');};
  await drivePin(); assert.equal(count(),1);assert.equal(h.created.length,2);assert.equal(h.created[1]!.model?.current()?.model,'strong');
  assert.match(asks[0]!,/\["offline","strong","high"\]/); assert.doesNotMatch(asks[0]!,/PIN_TASK_SECRET/);
  const payload=JSON.parse((h.adapter.requests.find(r=>r.purpose==='team-router-review')!.messages[0]!.content[0] as {text:string}).text);
  assert.equal(payload.candidates.length,1); assert.doesNotMatch(JSON.stringify(payload),/PIN_TASK_SECRET|requestedTarget/);
  allowed=false;await drivePin();assert.equal(asks.length,2);assert.equal(count(),1);assert.equal(h.created.length,2);
  allowed=true;h.adapter.reviewerReply='{"decision":"abstain"}';await drivePin();assert.equal(asks.length,3);assert.equal(count(),2);assert.equal(h.created.length,2);
  h.adapter.reviewerReply='{"decision":"approve"}'; assert.equal((await review('next-auto')).isError,false);assert.equal(h.created[2]!.model?.current()?.model,'fast');assert.equal(asks.length,3);
 } finally{await h.close();}
});
it('refuses an exact target on a policy change during confirmation or effort loss after review',async()=>{
 const {h,config,root}=await fixture(false);try {
  h.fibers.push(await h.ctx.plugin(ApprovalService,{policy:'ask'}));
  let phase:'revert'|'lose-effort'='revert';let asked=0;
  h.ctx.on('approval/request',async()=>{asked++;if(phase==='revert')h.updatePolicy({routing:config});return 'allowed-once';});
  h.ctx.on('llm/stream',(opt,next)=>{if(opt.purpose==='team-router-review' && phase==='lose-effort')h.adapter.efforts.set('fast',['low']);return next();});
  for(const p of ['revert','lose-effort'] as const){phase=p;h.updatePolicy({routing:{...config,reviewed:{...policy,useAutomaticPool:true}}});
   h.adapter.callToolOnNextRequest(root.id,REVIEWED_TOOL,{...exactTask,requestedTarget:{...pin,model:'fast'}});
   await h.drive(root,'Confirm this exact model and effort once.');assert.equal(h.created.length,1);
  }
  assert.equal(asked,2);assert.equal(h.adapter.requests.filter(r=>r.purpose==='team-router-review').length,1);
 }finally{await h.close();}
});
it('requestedTarget cannot invent grants, revive old models, loosen a category, skip quality, or change the effort',async()=>{
 const weak={...card,effort:'low',benchmark:{...card.benchmark!,codingPct:40.2}};
 const {h,config,exec}=await fixture(false,[card,weak,{...card,model:'strong'},{...card,model:'review',retired:true}],['fast','review']);
 try {
  const run=(requestedTarget:unknown,extra:object={})=>exec(REVIEWED_TOOL,{...exactTask,requestedTarget,...extra});
  const good={...pin,model:'fast'};
  const refused=async(t:unknown,extra:object={})=>{const r=await run(t,extra);assert.equal(r.isError,true);assert.doesNotMatch(JSON.stringify(r),/no approval service/,'must fail before confirmation');};
  await refused(pin);await refused({...pin,model:'review'});await refused({...good,reasoningEffort:'low'}); // viable alone but outside the full quality band
  await refused({...good,reasoningEffort:'xhigh'});await refused({...good,yes:true});await refused({model:'fast'});await refused({...good,model:' fast'});
  h.updatePolicy({routing:{...config,builtins:{quick:{binding:{mode:'inherit'}}}}});await refused(good);
  h.updatePolicy({routing:{...config,reviewed:{...policy,useAutomaticPool:true},builtins:{quick:{enabled:false}}}});await refused(good);
  h.updatePolicy({routing:{...config,reviewed:{...policy,useAutomaticPool:true,maxEstimatedUsd:0}}});await refused(good);
  h.updatePolicy({routing:{...config,reviewed:{...policy,useAutomaticPool:true}}});await refused(good,{image:true});
  assert.equal(h.adapter.requests.length,0);assert.equal(h.created.length,1);
 } finally{await h.close();}
});
it('an empty selection affects open choices, never old fixed or category-inherit targets',async()=>{
 const {h,config,exec,review}=await fixture(false,[card,{...card,model:'strong'}],['fast','strong'],'high');
 try {
  const empty={...config,candidatePool:[]};
  h.updatePolicy({routing:empty});
  assert.equal((await review('old-open')).isError,true);assert.equal(h.created.length,1);
  const fast={mode:'explicit' as const,provider:'offline',model:'fast',reasoningEffort:'high'};
  const cases=[{defaultTarget:fast}, {builtins:{quick:{binding:fast}}}, {builtins:{quick:{binding:{mode:'inherit' as const}}}}];
  for(const [i,fixed] of cases.entries()) {
   const route={...empty,...fixed};h.updatePolicy({routing:route});
   const expected=i===2?'strong':'fast';
   const alternate=await exec(REVIEWED_TOOL,{...exactTask,requestedTarget:{...pin,model:i===2?'fast':'strong'}});
   assert.equal(alternate.isError,true);assert.match(JSON.stringify(alternate),/No qualified exact/);
   const ok=await review(`fixed-${i}`);assert.equal(ok.isError,false,JSON.stringify(ok));
   assert.equal(h.created.at(-1)?.model.current()?.model,expected);
   h.updatePolicy({routing:{...route,reviewed:{...policy,useAutomaticPool:true}}});
   assert.equal((await review('now-open')).isError,true);
  }
  assert.equal(h.created.length,4);assert.equal(h.adapter.requests.filter(r=>r.purpose==='team-router-review').length,3);
 }finally{await h.close();}
});
it('restricts both reviewed and one-off targets to the saved exact candidate selection',async()=>{
 const {h,config,exec,review}=await fixture(false,[card,{...card,model:'strong'}],['fast','strong','review']);
 try {
  const auto={...config,reviewed:{...policy,useAutomaticPool:true as const}};
  const count=()=>h.adapter.requests.filter(r=>r.purpose==='team-router-review').length;
  for(const pool of [[],[{provider:'other',model:'fast'}],[{provider:'offline',model:'review'}],[{provider:'offline',model:'fast',effort:'low'}]]) {
   h.updatePolicy({routing:{...auto,candidatePool:pool}});
   assert.equal((await review('excluded')).isError,true);
  }
  assert.equal(count(),0);assert.equal(h.created.length,1);
  h.updatePolicy({routing:{...auto,candidatePool:[{provider:'offline',model:'fast'}]}});
  const denied=await exec(REVIEWED_TOOL,exactTask);
  assert.equal(denied.isError,true);assert.match(JSON.stringify(denied),/No qualified exact/);
  assert.equal(count(),0);assert.equal(h.created.length,1);
  // Reviewer need not belong to this child-only set. Model-only selects advertised, researched effort.
  assert.equal((await review('chosen')).isError,false);assert.equal(h.created[1]?.model.current()?.model,'fast');
  const gate=h.adapter.holdNextRequest(r=>r.purpose==='team-router-review');const pending=review('stale-selection');await gate.started;
  h.updatePolicy({routing:{...auto,candidatePool:[]}});gate.release();assert.equal((await pending).isError,true);
  assert.equal(count(),2);assert.equal(h.created.length,2);
 }finally{await h.close();}
});
it('two parallel approvals stay call-bound; no replay on a native post-admission error',async()=>{
 const {h,review}=await fixture(false);try {
  const [one,two]=await Promise.all([review('first'),review('second')]);assert.equal(one.isError,false);assert.equal(two.isError,false);
  assert.equal(h.created.length,3);assert.equal(h.adapter.requests.filter(r=>r.purpose==='team-router-review').length,2);
  const start=h.ctx.subagents.startActivation.bind(h.ctx.subagents);let accepted=0;
  h.ctx.subagents.startActivation=async(...args)=>{const result=await start(...args);accepted++;throw new Error('publication error');};
   const unknown=await review('uncertain');assert.equal(unknown.isError,true);assert.match(unknown.error.message,/^unconfirmed:.*Do not resubmit/);assert.equal(accepted,1);assert.equal(h.created.length,4);
 }finally{await h.close();}
});
it('guards a fresh supported parent at stream submission and refuses a generation replaced after pre-step',async()=>{
 const {h,root}=await fixture(false);try {
  await h.drive(root,'Initial request',1);
  h.ctx.on('agent/pre-step',async(_event,next)=>{const d=await next();h.ctx.emit('llm/adapters-updated');return d;},{prepend:true});
  root.inbox.clear();const {createUserMessage}=await import('@deepseek-ai/dsh-llm');root.followup(createUserMessage({content:[{type:'text',text:'Changed adapter topology'}],source:{kind:'user'}}));
  await root.whenIdle();assert.equal(h.requests(root).length,1);assert.equal(h.created.length,1);
 }finally{await h.close();}
});
it('sends only the standalone reviewer envelope, even with private root history and a custom category',async()=>{
 const {h,root,config,exec}=await fixture(false);try {
  await h.drive(root,'PRIVATE_EARLIER_HISTORY');
  const custom=customCategory('custom-private-category-id',{name:'PRIVATE_LABEL',purpose:'PRIVATE_PURPOSE',avoid:'PRIVATE_AVOID'});
  h.updatePolicy({routing:{...config,custom:[custom]}});
  h.adapter.reviewerReply='{"decision":"abstain"}';
  const denied=await exec(REVIEWED_TOOL,{category:custom.id,depth:'routine',workload:'repository-code',focus:'verification',minContextTokens:100,
   prompt:'PRIVATE_CHILD_BRIEF',description:'PRIVATE_DESCRIPTION',name:'private-child-name'});
  assert.equal(denied.isError,true);assert.match(JSON.stringify(denied),/abstained/);
  assert.ok(h.requests(root).some(r=>JSON.stringify(r.messages).includes('PRIVATE_EARLIER_HISTORY')));
  const calls=h.adapter.requests.filter(r=>r.purpose==='team-router-review');assert.equal(calls.length,1);
  const request=calls[0]!;assert.deepEqual(Object.keys(request).sort(),['maxTokens','messages','model','provider','purpose','signal','system','tools']);
  assert.equal(request.provider,'offline');assert.equal(request.model,'review');assert.equal(request.maxTokens,160);assert.deepEqual(request.tools,[]);
  assert.ok(request.signal instanceof AbortSignal);assert.match(request.system!,/^Review one proposed new child model\./);
  assert.doesNotMatch(JSON.stringify(request),/PRIVATE_|custom-private-category-id|private-child-name|"replayState"|"toolHistory"/);
  assert.equal(request.messages.length,1);const message=request.messages[0]!;assert.equal(message.role,'user');
  assert.deepEqual(Object.keys(message).sort(),['content','role']);assert.equal(message.content.length,1);
  const block=message.content[0]!;assert.equal(block.type,'text');if(block.type!=='text')assert.fail('Only text is allowed');
  assert.deepEqual(Object.keys(block).sort(),['text','type']);
  const bench=card.benchmark;assert.deepEqual(JSON.parse(block.text),{category:'custom',workload:'repository-code',depth:'routine',focus:'verification',image:false,minContextTokens:100,priority:'balanced',nomination:'c1',
   candidates:[{id:'c1',evidence:card.evidence,summary:card.summary.slice(0,280),capabilities:card.strengths,effort:card.effort,estimatedTaskUsd:card.costUsdPerTask,estimatedTaskSeconds:card.durationSeconds,
    externalBenchmarkNotAccountData:bench?{index:bench.index,coding:bench.codingPct,terminal:bench.terminalPct,minutes:bench.minutesPerTask,usd:bench.usdPerTask}:null}]});
  assert.equal(h.created.length,1);
 }finally{await h.close();}
});
it('does not dispatch on refusal, non-stop finish, incomplete or contradictory reviewer streams',async()=>{
 const {h,root,review}=await fixture(true);try {
  const approval='{"decision":"approve"}';const frame=(s:string):StreamChunk[]=>[
   {type:'block-start',index:0,blockType:'text'},{type:'text-delta',index:0,text:s},{type:'block-end',index:0,block:{type:'text',text:s}}];
  const stop:StreamChunk={type:'finish',reason:{kind:'stop'}};
  const failures:StreamChunk[][]=[ [...frame('I cannot approve this request.'),stop], [...frame('{"decision":"abstain","deci\\u0073ion":"approve"}'),stop],
   [...frame(approval),{type:'finish',reason:{kind:'max-tokens'}}],
   [...frame(approval),{type:'finish',reason:{kind:'error',failure:{message:'Provider denied this request',code:'AUTH'}}}],
   [...frame(approval),{type:'finish',reason:{kind:'tool-calls'}}],frame(approval),[...frame(approval),stop,stop],
   [{type:'block-start',index:0,blockType:'tool-call'},...frame(approval),stop],
   [{type:'block-start',index:0,blockType:'text'},{type:'text-delta',index:0,text:'I refuse.'},{type:'block-end',index:0,block:{type:'text',text:approval}},stop],
   [...frame(approval),{type:'block-start',index:1,blockType:'text'},stop]];
  let script:StreamChunk[]=[];let attempts=0;
  h.adapter.stream=async function*(o){assert.equal(o.purpose,'team-router-review');attempts++;yield* script;};
  for(const [i,failure] of failures.entries()){script=failure;assert.equal((await review('failed')).isError,true,`script ${i}`);}
  assert.equal(attempts,failures.length);assert.equal(h.created.length,1);assert.equal((await h.status(root)).executions.length,0);
 }finally{await h.close();}
});
it('a reviewer deadline rejects before an uncooperative transport returns; a late approval cannot start a child',async t=>{
 const {h,root,review}=await fixture(true);const release=Promise.withResolvers<void>();const started=Promise.withResolvers<void>();const done=Promise.withResolvers<void>();try {
  const deadline=new AbortController();const timeout=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',(ms:number)=>ms===20_000?deadline.signal:timeout(ms));
  let calls=0;h.adapter.stream=async function*(o){assert.equal(o.purpose,'team-router-review');calls++;started.resolve();try {await release.promise;
   yield {type:'block-start',index:0,blockType:'text'};yield {type:'block-end',index:0,block:{type:'text',text:'{"decision":"approve"}'}};yield {type:'finish',reason:{kind:'stop'}};
  }finally{done.resolve();}};
  const pending=review('late-approval');await started.promise;deadline.abort(new DOMException('Review deadline','TimeoutError'));
  const denied=await pending;assert.equal(denied.isError,true);assert.match(JSON.stringify(denied),/timed out/);release.resolve();await done.promise;
  assert.equal(calls,1);assert.equal(h.created.length,1);assert.equal((await h.status(root)).executions.length,0);
 }finally{release.resolve();await h.close();}
});
it('cancellation races a non-cooperating catalog and late results cannot resume dispatch',async()=>{
  const controller=new AbortController();const deferred=Promise.withResolvers<number>();const result=bounded(controller.signal,deferred.promise);controller.abort();await assert.rejects(result,/cancelled|timed out/);deferred.resolve(1);
});

it('refuses a native root replacement after guards even if the exact definitions are still visible',async t=>{
  const {h,root,review}=await fixture(false); t.after(()=>h.close());
  const original=h.ctx.tools.get('subagent',root);
  let swapped=false;
  h.ctx.on('tools/execute',async(exec,next)=>{
    if (exec.name==='subagent') {
      root.ctx.tools.setRoot(new NativeToolRegistry());
      assert.equal(h.ctx.tools.get('subagent',root),original);
      swapped=true;
    }
    return next();
  });
  const result=await review('no-replacement');
  assert.ok(swapped); assert.equal(result.isError,true); assert.match(JSON.stringify(result),/no child was started/);
  assert.equal(h.created.length,1);
});

it('does not log orphan inner calls for standalone execution or borrow another open turn',async t=>{
  const {h,root,review}=await fixture(false); t.after(()=>h.close());
  const gate=h.adapter.holdNextRequest(req=>req.sessionId===root.id);
  const running=h.drive(root,'Unrelated active request'); await gate.started;
  try {
    const unrelated=await review('not-part-of-turn');
    assert.equal(unrelated.isError,true); assert.match(JSON.stringify(unrelated),/no child was started/);
    assert.equal(h.created.length,1);
  } finally {gate.release(); await running;}
  const standalone=await review('standalone');
  assert.equal(standalone.isError,false); assert.equal(h.created.length,2);
  const nestedEvents=root.session.snapshotEvents().filter(e=>e.type==='tool/ptc-dispatch-start' || e.type==='tool/ptc-dispatch');
  assert.equal(nestedEvents.length,0);
});

it('binds one exact logged action to its execution token and step only once',async t=>{
  const {h,root,toolStep}=await fixture(false); t.after(()=>h.close());
  const log=new NativeOuterStep(1,2,7), callId=ToolCallId('recorded-action');
  const record={turn:1,step:2,callId,name:REVIEWED_TOOL,arguments:'{ "name": "original" }'};
  const call={callId,name:REVIEWED_TOOL,arguments:{name:'original'},token:Symbol() as ToolExecution['token'],toolStep};
  log.record(record);
  assert.equal(log.claim({...call,arguments:{name:'different'}}),false);
  assert.equal(log.claim({...call,name:'another-tool'}),false);
  assert.equal(log.claim(call),true);
  assert.equal(log.claim(call),false);
  const otherToken={...call,token:Symbol() as ToolExecution['token']};
  assert.equal(log.claim(otherToken),false);
  assert.equal(log.holds(otherToken),false);
  assert.equal(log.holds({...call,toolStep:ToolStep.capture(h.ctx.tools,root)}),false);
  assert.equal(log.holds(call),true);
  log.close(callId);
  assert.equal(log.holds(call),false);
  log.record(record);
  assert.equal(log.claim(call),false,'repeated id is ambiguous, not a fresh action');
  const next=new NativeOuterStep(1,3,9); next.record(record);
  assert.equal(next.claim(call),false,'prior step cannot authorize a current action');
});

it('never downgrades a logged native call to standalone when its turn closes during review',async t=>{
  const {h,root}=await fixture(false); t.after(()=>h.close());
  h.adapter.callToolOnNextRequest(root.id,REVIEWED_TOOL,{category:'quick',depth:'routine',workload:'repository-code',prompt:'Check the fixture',description:'fixture'});
  const review=h.adapter.holdNextRequest(req=>req.purpose==='team-router-review');
  const running=h.drive(root,'Delegate the fixture check.'); await review.started;
  const current=h.ctx.agents.turnBoundaryOf.bind(h.ctx.agents);
  // Inject a closed boundary at the read seam rather than corrupting a real session log.
  t.mock.method(h.ctx.agents,'turnBoundaryOf',(session:typeof root.session)=>{
    const boundary=current(session);
    return session===root.session ? {...boundary,openTurnStartSeq:null} : boundary;
  });
  review.release(); await running;
  const results=root.session.snapshotEvents().filter(e=>e.type==='tool/result');
  assert.equal(results.length,1); assert.equal(results[0]!.data.message.isError,true);
  assert.match(JSON.stringify(results[0]!.data.message.content),/native_outer_call_changed/);
  assert.equal(h.created.length,1);
});

for (const receipt of ['matching','wrong','missing'] as const) {
  it(`correlates ${receipt} partial activation receipt and stops after one submission`,async t=>{
    const {h, review}=await fixture(false);
    t.after(()=>h.close());
    const complete=ToolExecutionPipeline.prototype.complete;
    let submitted=0;
    t.mock.method(ToolExecutionPipeline.prototype,'complete', async function(this:ToolExecutionPipeline,...args:Parameters<typeof complete>){
      const result=await complete.apply(this,args);
      const [exec]=args;
      if(exec.name!=='subagent') return result;
      submitted++;
      const results=receipt==='missing'?[]:[{callId:receipt==='matching'?exec.callId:ToolCallId('other-call'),result}];
      throw new ToolBatchExecutionError(new Error('offline batch commit failed'),{results,additionalContexts:[],concluded:false});
    });
    const result=await review('partial');
    assert.equal(result.isError,true);
    assert.match(result.error.message,receipt==='matching'?/^accepted_with_error \(child=partial\).*accepted, but the tool batch failed/:/^unconfirmed.*batch failed/);
    assert.match(result.error.message,/Do not resubmit/);
    assert.equal(submitted,1);
    assert.equal(h.created.length,2);
  });
}

for (const team of [false,true]) for (const outer of [false,true]) it(`retains acknowledged ${team?'Team':'ordinary'} child and host error on ${outer?'outer':'inner'} postprocessing failure`,async t=>{
  const {h,review}=await fixture(team); t.after(()=>h.close());
  const scope=outer ? REVIEWED_TOOL : team ? 'team_route_delegate' : 'subagent';
  h.ctx.on('tools/post-execute',(exec,_res,next)=>exec.name===scope
    ? Promise.resolve({kind:'block',feedback:[{type:'text',text:'fixture host block'}],info:{name:'PostError',code:'POST_BLOCK'}}) : next());
  const name=outer?'outer-failed':'inner-failed';
  const result=await review(name); assert.equal(result.isError,true);
  const content=result.content.map(b=>b.text).join(' ');
  assert.match(content,/accepted_with_error/); assert.ok(content.includes(name)); assert.match(content,/Do not resubmit/);
  if (team) assert.match(content,/executionId=/);
  if (outer) {
    assert.equal(result.error.message,'fixture host block'); assert.equal(result.error.info.code,'POST_BLOCK');
    assert.match(content,/fixture host block/);
  }
  assert.equal(h.created.length,2,'exactly one child; no replay');
});

it('carries the witnessed Team activation across a flattened inner audit failure',async t=>{
  const {h,review}=await fixture(true); t.after(()=>h.close());
  const update=ExecutionStore.prototype.update;
  const failRecord=t.mock.method(ExecutionStore.prototype,'update',function(this:ExecutionStore,...args:Parameters<typeof update>){
    if(args[2].state==='running') throw Error('PRIVATE_FS_PATH');
    return update.apply(this,args);
  });
  const known=await review('record-failed');failRecord.mock.restore();
  assert.equal(known.isError,true);assert.match(known.error.message,/^accepted_with_error \(child=record-failed, executionId=.*Audit write failed/);
  assert.match(known.error.message,/teardown finished.*Do not resubmit/);
  assert.doesNotMatch(JSON.stringify(known),/PRIVATE_FS_PATH/);
  assert.equal(h.created.length,2);
});

it('keeps the Team attempt ID on an unconfirmed inner startup',async t=>{
  const {h,review,root}=await fixture(true); t.after(()=>h.close());
  const start=h.ctx.subagents.startActivation.bind(h.ctx.subagents);
  let admitted:Awaited<ReturnType<typeof start>>|undefined;
  const startup=t.mock.method(h.ctx.subagents,'startActivation',async(...args:Parameters<typeof start>)=>{
    admitted=await start(...args);throw Error('PRIVATE_START_ERROR');
  });
  try {
    const uncertain=await review('no-ack'); assert.equal(uncertain.isError,true);
    assert.match(uncertain.error.message,/^unconfirmed \(executionId=.*Do not resubmit/);
    assert.doesNotMatch(JSON.stringify(uncertain),/no child was started|PRIVATE_START_ERROR/);
    assert.equal(startup.mock.callCount(),1);assert.equal(h.created.length,2);
    assert.ok((await h.status(root)).executions.some(row=>row.state==='unknown'));
  } finally {startup.mock.restore(); await admitted?.dispose();}
});

for (const change of ['executionId','taskId','taskRevision','native'] as const) it(`rejects same-name activation rewritten at ${change} after execution`,async t=>{
  const team=change!=='native';
  const {h,root,exec}=await fixture(team); t.after(()=>h.close());
  const task=team ? await h.ctx.agentTeams.createTask(root,{subject:'Bound task',description:'Verify exactly this item'}) : undefined;
  const inner=team?'team_route_delegate':'subagent';
  h.ctx.on('tools/post-execute',(e,r,next)=>e.name===inner && !r.isError
    ? Promise.resolve({kind:'accept',value:{...r.value,...(team ? {[change]:change==='taskRevision'?424242:'forged-id'} : {executionId:'forged-id',taskId:'forged-task'})}}) : next());
  const result=await exec(REVIEWED_TOOL,{category:'quick',depth:'routine',workload:'repository-code',prompt:'Bounded change',description:'Validate activation',name:'real-child',...(task?{taskId:task.id}:{})});
  assert.equal(result.isError,true);assert.match(result.error.message,/^accepted_with_error \(child=real-child/);
  assert.match(result.error.message,team ? /inconsistent.*Do not resubmit/ : /INVALID_TOOL_OUTPUT.*Do not resubmit/);
  assert.doesNotMatch(JSON.stringify(result),/forged-|424242/);
  if (task) {
    const records=(await h.status(root)).executions;assert.equal(records.length,1);
    assert.ok(result.error.message.includes(`executionId=${records[0]!.id}`));assert.ok(result.error.message.includes(`taskId=${task.id}`));
  } else assert.doesNotMatch(result.error.message,/executionId=|taskId=/);
  assert.equal(h.created.length,2);
});
