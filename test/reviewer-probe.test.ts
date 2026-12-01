import assert from 'node:assert/strict';
import {it} from 'node:test';
import {runReviewerProbe} from '../src/adapter/dsh/reviewed-dispatch.ts';
import {NativeHarness} from './helpers.ts';

const target={provider:'offline',model:'review'};
const secret='DO_NOT_RELAY_PRIVATE_CONTENT';

it('probes exactly one prepared Host stream using only the fixed sample, without an Agent or child',async t=>{
  const h=await NativeHarness.create();try {
    const prepare=t.mock.method(h.ctx.llm,'prepareCall',h.ctx.llm.prepareCall.bind(h.ctx.llm));
    const result=await runReviewerProbe(h.ctx,{...target,...{prompt:secret,sessionId:secret,tools:[secret]}},h.signals.signal);
    assert.deepEqual(result,{prepared:true,streamInvoked:true,responseObserved:true,outcome:'approved'});
    assert.equal(prepare.mock.callCount(),1);assert.deepEqual(prepare.mock.calls[0]!.arguments[0],{...target,maxTokens:160});
    assert.equal(h.adapter.requests.length,1);const req=h.adapter.requests[0]!;
    assert.deepEqual(Object.keys(req).sort(),['maxTokens','messages','model','provider','purpose','signal','system','tools']);
    assert.equal(req.provider,target.provider);assert.equal(req.model,target.model);assert.equal(req.maxTokens,160);
    assert.equal(req.purpose,'team-router-review');assert.deepEqual(req.tools,[]);assert.match(req.system!,/^Review one proposed new child model\./);
    assert.equal(req.messages.length,1);const message=req.messages[0]!;assert.equal(message.role,'user');assert.deepEqual(Object.keys(message).sort(),['content','role']);
    assert.equal(message.content.length,1);const block=message.content[0]!;if(block.type!=='text')assert.fail('Expected one text block');
    const sample=JSON.parse(block.text);assert.equal(sample.category,'quick');assert.equal(sample.nomination,'c1');assert.equal(sample.candidates.length,1);assert.match(sample.candidates[0].summary,/Synthetic example/);
    assert.equal(JSON.stringify(req).includes(secret),false);assert.equal(JSON.stringify(result).includes(secret),false);
    assert.equal(h.created.length,0);assert.equal(h.activations.size,0);
  }finally{await h.close();}
});

it('distinguishes strict abstention from invalid text/switch, transport failure and preparation failure without echoing their content',async()=>{
  const h=await NativeHarness.create();try {
    const missing=await runReviewerProbe(h.ctx,{provider:'not-registered',model:secret},h.signals.signal);
    assert.deepEqual(missing,{prepared:false,streamInvoked:false,responseObserved:false,outcome:'prepare-failed'});assert.equal(h.adapter.requests.length,0);
    for(const [answer,outcome] of [
      [' { "decision" : "abstain" } ','abstained'],
      ['{"decision":"approve","deci\\u0073ion":"abstain"}','invalid-response'],
      ['{"decision":"switch","id":"c1","reason":"quality"}','invalid-response'],
      [JSON.stringify({decision:'abstain',explanation:secret}),'invalid-response'],
      [`Refused: ${secret}`,'invalid-response'],
    ] as const){
      h.adapter.reviewerReply=answer;const before=h.adapter.requests.length;
      assert.deepEqual(await runReviewerProbe(h.ctx,target,h.signals.signal),{prepared:true,streamInvoked:true,responseObserved:true,outcome});
      assert.equal(h.adapter.requests.length,before+1);
    }
    let attempts=0;
    h.adapter.stream=async function*(){attempts++;throw new Error(secret);};
    assert.deepEqual(await runReviewerProbe(h.ctx,target,h.signals.signal),{prepared:true,streamInvoked:true,responseObserved:false,outcome:'stream-failed'});
    h.adapter.stream=async function*(){attempts++;yield {type:'finish',reason:{kind:'tool-calls'}};};
    assert.deepEqual(await runReviewerProbe(h.ctx,target,h.signals.signal),{prepared:true,streamInvoked:true,responseObserved:false,outcome:'invalid-response'});
    assert.equal(attempts,2);assert.equal(h.created.length,0);
  }finally{await h.close();}
});

it('marks entry to a synchronously failing stream without claiming delivery or a verdict',async()=>{
  let attempts=0;const ctx={llm:{async prepareCall(){return {config:{...target,maxTokens:160},stream(){attempts++;throw new Error(secret);}};}}};
  assert.deepEqual(await runReviewerProbe(ctx as never,target,new AbortController().signal),{prepared:true,streamInvoked:true,responseObserved:false,outcome:'stream-failed'});
  assert.equal(attempts,1);
});

it('refuses changed prepared routes/stop data before stream and suppresses preparer errors',async()=>{
  let prepares=0,streams=0;
  for(const config of [{...target,maxTokens:160,stop:[secret]},{...target,model:'other',maxTokens:160},undefined]){
    const ctx={llm:{async prepareCall(){prepares++;if(!config)throw new Error(secret);return {config,stream(){streams++;throw Error(secret);}};}}};
    assert.deepEqual(await runReviewerProbe(ctx as never,target,new AbortController().signal),{prepared:false,streamInvoked:false,responseObserved:false,outcome:'prepare-failed'});
  }
  assert.equal(prepares,3);assert.equal(streams,0);
});

it('respects pre-abort and one deadline covering preparation and streaming, even when transport ignores cancellation',async t=>{
  const clock=AbortSignal.timeout.bind(AbortSignal);let deadline=new AbortController(),timers=0;
  t.mock.method(AbortSignal,'timeout',(ms:number)=>{if(ms!==20_000)return clock(ms);timers++;return deadline.signal;});
  let prepares=0,streams=0;
  const latePrepare=Promise.withResolvers<void>();const started=Promise.withResolvers<void>();const lateStream=Promise.withResolvers<void>();const drained=Promise.withResolvers<void>();
  const ctx={llm:{async prepareCall(){prepares++;await latePrepare.promise;return {config:{...target,maxTokens:160},async *stream(){streams++;started.resolve();try{await lateStream.promise;
    yield {type:'block-start',index:0,blockType:'text'};yield {type:'block-end',index:0,block:{type:'text',text:'{"decision":"approve"}'}};yield {type:'finish',reason:{kind:'stop'}};
  }finally{drained.resolve();}}};}}};
  const signal=new AbortController().signal;
  assert.deepEqual(await runReviewerProbe(ctx as never,target,AbortSignal.abort(secret)),{prepared:false,streamInvoked:false,responseObserved:false,outcome:'cancelled'});assert.equal(prepares,0);
  const before=timers;
  const preparing=runReviewerProbe(ctx as never,target,signal);deadline.abort(new DOMException('synthetic deadline','TimeoutError'));
  assert.deepEqual(await preparing,{prepared:false,streamInvoked:false,responseObserved:false,outcome:'timeout'});latePrepare.resolve();assert.equal(prepares,1);assert.equal(streams,0);
  deadline=new AbortController();const streaming=runReviewerProbe(ctx as never,target,signal);await started.promise;
  deadline.abort(new DOMException('synthetic deadline','TimeoutError'));const snapshot=await streaming;
  assert.deepEqual(snapshot,{prepared:true,streamInvoked:true,responseObserved:false,outcome:'timeout'});
  lateStream.resolve();await drained.promise;assert.equal(snapshot.responseObserved,false);assert.equal(streams,1);assert.equal(prepares,2);assert.equal(timers-before,2);
});

it('records partial Host content independently of a verdict and never counts empty/control chunks',async()=>{
  for(const [type,channel,content] of [['text','delta','not JSON'],['reasoning','delta',secret],['text','end','not JSON'],['reasoning','end',secret],['text','delta',''],['reasoning','end','']] as const){
    const ctx={llm:{async prepareCall(){return {config:{...target,maxTokens:160},async *stream(){
      yield {type:'block-start',index:0,blockType:type};
      if(channel==='delta')yield {type:type+'-delta',index:0,text:content};
      else yield {type:'block-end',index:0,block:{type,text:content}};
      yield {type:'finish',reason:{kind:'stop'}};
    }};}}};
    assert.deepEqual(await runReviewerProbe(ctx as never,target,new AbortController().signal),{prepared:true,streamInvoked:true,responseObserved:content.length>0,outcome:'invalid-response'});
  }
});

it('reports content seen before the deadline even when completion comes too late',async t=>{
  const deadline=new AbortController();t.mock.method(AbortSignal,'timeout',()=>deadline.signal);
  const stalled=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),drained=Promise.withResolvers<void>();
  const ctx={llm:{async prepareCall(){return {config:{...target,maxTokens:160},async *stream(){try{
    yield {type:'block-start',index:0,blockType:'text'};yield {type:'text-delta',index:0,text:'{"decision":'};
    stalled.resolve();await release.promise;yield {type:'text-delta',index:0,text:'"approve"}'};
  }finally{drained.resolve();}}};}}};
  const pending=runReviewerProbe(ctx as never,target,new AbortController().signal);await stalled.promise;
  deadline.abort(new DOMException('synthetic deadline','TimeoutError'));const snapshot=await pending;
  const expected={prepared:true,streamInvoked:true,responseObserved:true,outcome:'timeout'};
  assert.deepEqual(snapshot,expected);release.resolve();await drained.promise;assert.deepEqual(snapshot,expected);
});
