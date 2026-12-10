import { NativeToolRegistry, ToolExecutionPipeline, ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import assert from 'node:assert/strict';
import {it} from 'node:test';
import {join} from 'node:path';
import * as nativeTool from '@deepseek-ai/dsh-tool-subagent';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { ToolBatchExecutionError, type ToolExecution } from '@deepseek-ai/dsh-tools';
import { NativeHarness, safeRouting } from './helpers.ts';
import * as router from '../src/index.ts';
import { bounded, NativeOuterStep, SMART_TOOL } from '../src/adapter/dsh/reviewed-dispatch.ts';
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
  return {h,config,root,exec,toolStep, review:(name:string)=>exec(SMART_TOOL,{category:'quick',depth:'routine',workload:'repository-code',prompt:'TASK_SENTINEL',description:'SECRET_LABEL',name})};
 } catch(e) {await h.close();throw e;}
}
for (const team of [false,true]) it(`legacy reviewed profile dispatches via smart_subagent (${team?'Team':'ordinary'}) without a reviewer`,async t => {
  const {h,review} = await fixture(team);
  t.after(()=>h.close());
  const receipt = await review('direct');
  assert.equal(receipt.isError,false,JSON.stringify(receipt));
  assert.equal(h.created.length,2);
  assert.equal(h.adapter.requests.filter(r => r.purpose === 'team-router-review').length,0);
});

it('two parallel approvals stay call-bound; no replay on a native post-admission error',async()=>{
 const {h,review}=await fixture(false);try {
  const [one,two]=await Promise.all([review('first'),review('second')]);assert.equal(one.isError,false);assert.equal(two.isError,false);
  assert.equal(h.created.length,3);assert.equal(h.adapter.requests.filter(r=>r.purpose==='team-router-review').length,0);
  const start=h.ctx.subagents.startActivation.bind(h.ctx.subagents);let accepted=0;
  h.ctx.subagents.startActivation=async(...args)=>{const result=await start(...args);accepted++;throw new Error('publication error');};
   const unknown=await review('uncertain');assert.equal(unknown.isError,true);assert.match(unknown.error.message,/^unconfirmed:.*Do not resubmit/);assert.equal(accepted,1);assert.equal(h.created.length,4);
 }finally{await h.close();}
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
  const record={turn:1,step:2,callId,name:SMART_TOOL,arguments:'{ "name": "original" }'};
  const call={callId,name:SMART_TOOL,arguments:{name:'original'},token:Symbol() as ToolExecution['token'],toolStep};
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
  const scope=outer ? SMART_TOOL : team ? 'team_route_delegate' : 'subagent';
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
  const result=await exec(SMART_TOOL,{category:'quick',depth:'routine',workload:'repository-code',prompt:'Bounded change',description:'Validate activation',name:'real-child',...(task?{taskId:task.id}:{})});
  assert.equal(result.isError,true);assert.match(result.error.message,/^accepted_with_error \(child=real-child/);
  assert.match(result.error.message,team ? /inconsistent.*Do not resubmit/ : /INVALID_TOOL_OUTPUT.*Do not resubmit/);
  assert.doesNotMatch(JSON.stringify(result),/forged-|424242/);
  if (task) {
    const records=(await h.status(root)).executions;assert.equal(records.length,1);
    assert.ok(result.error.message.includes(`executionId=${records[0]!.id}`));assert.ok(result.error.message.includes(`taskId=${task.id}`));
  } else assert.doesNotMatch(result.error.message,/executionId=|taskId=/);
  assert.equal(h.created.length,2);
});
