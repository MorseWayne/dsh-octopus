import assert from 'node:assert/strict';
import {test} from 'node:test';
import {join} from 'node:path';
import {createVolatile} from '@deepseek-ai/cosmokit';
import {ToolCallId} from '@deepseek-ai/dsh-llm';
import {ToolStep} from '@deepseek-ai/dsh-tools/pipeline';
import {SessionId} from '@deepseek-ai/dsh-session';
import {NativeHarness} from './helpers.ts';
import {TeamRouter} from '../src/index.ts';
import {AgentAdapterRegistry} from '../src/adapter/agents/registry.ts';
import {BUILTIN_AGENT_MANIFESTS,createDefaultLocalAgentsConfig,createDefaultHostCapabilitiesConfig,resolvePermittedBridgeToolNames,scenarioPreviews} from '../src/core/local-agents.ts';
import {createDefaultRoutingConfig,resolveRoutingConfig} from '../src/core/routing-policy.ts';
import {resolveEffectiveMcpToolPolicy,resolveToolExposure} from '../src/core/agy-mcp-tool-policy.ts';

const a={channel:'local',agent:'codex',model:'gpt-6.2-sol'};
const b={channel:'local',agent:'agy',model:'gemini-4-neon'};
const d={channel:'dsh',provider:'offline',model:'fast'};
const args={category:'code-review',description:'review',prompt:'review the fixtures',run_in_background:false};
const retired=['octopus_status','octopus_cancel','octopus_delegate','reviewed_subagent','smart_subagent','team_task_list','team_task_get','team_task_create','team_task_update','subagent','subagent_fork','subagent_codex','subagent_claude_code','list_agents','wait_agent','send_message','list_subagent_models'];
async function setup(t,rule?,unavailable=[],fail=false,legacy=false){
 const h=await NativeHarness.create({}, { mountRouter: false });
 const cfg=createDefaultRoutingConfig();
 cfg.localAgents=createDefaultLocalAgentsConfig();
 cfg.localAgents.priority='dsh-first';
 cfg.localAgents.hostCapabilities={...createDefaultHostCapabilitiesConfig(),enabled:false};
 if(rule)cfg.scenarioRoutes={'code-review':rule};
 if(legacy)cfg.defaultTarget={mode:'explicit',provider:d.provider,model:d.model};
 const calls=[],probes=[];
 const registry=new AgentAdapterRegistry([a,b].map(({agent:id,model})=>({
    manifest:BUILTIN_AGENT_MANIFESTS[id],
    async probe(){probes.push(id);const live=!unavailable.includes(id);return {id,label:id,enabled:true,available:live,probedAt:Date.now(),signedIn:live,
      ...(live?{}:{unavailableReason:'missing-executable'}),models:live?[{id:model,label:model,efforts:['high','low']}]:[]}},
    async executeTurn(req){calls.push(req);if(fail)throw Error('executor stopped');return {durationMs:5,response:'mock ok',threadId:'fixture-'+id}}
 })));
 const router = new TeamRouter(h.ctx,{routing:createVolatile(cfg),stateDir:join(h.directory,'state')},{adapterRegistry:registry});
 t.after(async()=>{router.stop();await h.close()});
 await router.start();
 const root=await h.lead('root');
 assert.equal(h.ctx.get('agentTeams'),undefined);
 assert.equal(h.ctx.get('subagents'),undefined);
 assert.equal(h.ctx.get('subagentModelSelection'),undefined);
 let n=0;
 const send=async (input={},callId='test-'+(++n))=>{
  const r=await h.ctx.tools.execute({agent:root,signal:h.signals.signal,toolStep:ToolStep.capture(h.ctx.tools,root),
    calls:[{name:'local_agent_delegate',type:'tool-call',id:ToolCallId(callId),arguments:JSON.stringify({...args,...input})}]});
  return r.results[0].result;
 };
 return {h,router,root,send,calls,probes,cfg};
}
test('no Team or subagent services, only five local task tools and no native guidance',async t=>{
 const {h,root,cfg}=await setup(t);
 const names=h.ctx.tools.getAll(root).map(x=>x.name);
 assert.deepEqual(names.filter(n=>n.startsWith('local_agent_')).sort(),['local_agent_cancel','local_agent_delegate','local_agent_result','local_agent_status','local_agent_worktree']);
 assert.ok(retired.every(n=>!names.includes(n)));
 assert.ok(!('priority' in resolveRoutingConfig(cfg).localAgents));
 const {sections}=await h.ctx.systemPrompt.assemble({scope:root,agent:root});
 const s=sections.filter(x=>x.name.startsWith('octopus:'));assert.equal(s.length,1);assert.match(s[0].text,/local_agent_delegate/);
 assert.doesNotMatch(s[0].text,/smart_subagent|dsh-first|octopus_delegate|send_message/);
 const child=await h.ctx.agents.create({sessionId:SessionId('child'),meta:{origin:'subagent',parentSession:root.id,cwd:h.directory},agentOptions:{provider:'offline',model:'fast'}});
 h.handles.push(child);
 assert.ok(!h.ctx.tools.get('local_agent_delegate',child.agent));
});
for(const [title,rule,unavailable,expected] of [
 ['configured primary',{primary:a,fallback:b},[],a],
 ['local fallback if primary executable missing',{primary:a,fallback:b},['codex'],b],
 ['legacy mixed rule keeps only local alternative',{primary:d,fallback:b},[],b],
 ['legacy mixed rule cannot fall back to DSH',{primary:a,fallback:d},['codex'],null],
 ['old DSH-only rule requires re-selection',{primary:d},[],null],
 ['no candidates',undefined,['codex','agy'],null],
 ['old fixed DSH target',undefined,[],null],
 ['open auto-routing',undefined,['agy'],a],
])test(title,async t=>{
 const {h,router,send,calls,probes,root}=await setup(t,rule,unavailable,false,title==='old fixed DSH target');
 const pre=await router.localAgents.previewRoute({category:args.category},h.signals.signal,root);
 const r=await send();
 assert.equal(pre.ok,!!expected,JSON.stringify(pre));
 assert.equal(r.isError,!expected,JSON.stringify(r));
 if(expected){
  assert.equal(pre.selection.agent,expected.agent);
  assert.equal(pre.selection.model,expected.model);
  assert.equal(r.value.agent,expected.agent);
  assert.equal(r.value.model,expected.model);
  assert.equal(r.value.status,'completed');
  assert.equal(calls.length,1);assert.equal(calls[0].allowWrite,false);
 } else {assert.equal(calls.length,0);assert.equal(router.localAgents.tracker.list().length,0)}
 assert.equal(h.adapter.requests.length,0);
 if(title.startsWith('old'))assert.equal(probes.length,0)
});
test('an accepted run never retries a second executor after failure',async t=>{
 const {send,calls,h}=await setup(t,{primary:a,fallback:b},[],true);
 const r=await send();
 assert.ok(r.isError); assert.equal(calls.length,1);assert.equal(calls[0].agent,'codex');assert.equal(h.adapter.requests.length,0)
});
test('real DSH agent loop calls local tool, local result consumed by root',async t=>{
 const {h,root,calls}=await setup(t,{primary:a});
 h.adapter.callToolOnNextRequest(root.id,'local_agent_delegate',args);
 await h.drive(root,'Run the fixture.',2);
 assert.equal(calls.length,1);assert.equal(h.created.length,1);
 assert.match(JSON.stringify(h.requests(root).at(-1).messages),/mock ok/);
});
test('owner and turn remain bound across resume; duplicate call ID does not repeat work',async t=>{
 const {send,calls,h}=await setup(t,{primary:a});
 const r=await send({},'same');assert.equal(r.isError,false);
 const replay=await send({},'same');
 assert.equal(calls.length,1); assert.equal(replay.value.runId,r.value.runId);
 const next=await send({resume_run_id:r.value.runId,prompt:'continue'});
 assert.equal(next.isError,false,JSON.stringify(next)); assert.equal(next.value.turn,2); assert.equal(calls.length,2);
 const other=await h.lead('other');await assert.rejects(h.tool(other,'local_agent_result',{run_id:r.value.runId,turn:1}),/not found/)
});
test('remote root refused before any probe',async t=>{
 const {h,root,probes,calls,send}=await setup(t);
 root.session.append('workspace-root/change',{cwd:h.directory,host:{id:'fixture',cwd:'/remote'}});
 const r=await send();assert.equal(r.isError,true);assert.match(r.error.message,/local session workspace/);
 assert.equal(probes.length+calls.length,0);
});
test('Team and native delegation tools denied even with a previous allowlist or override',()=>{
 assert.equal(resolvePermittedBridgeToolNames(retired,{...createDefaultHostCapabilitiesConfig(),allowedTools:retired},true).size,0);
 const policy=resolveEffectiveMcpToolPolicy({overrides:Object.fromEntries(retired.map(n=>[n,'eager']))});
 for(const name of retired)assert.equal(resolveToolExposure(name,policy).mode,'off',name);
 assert.equal(resolveToolExposure('local_agent_delegate',policy).mode,'eager');
});
test('no DSH model in recommendations even when catalog is available',()=>{
 const catalog={groups:[{id:'offline',name:'D',models:[{id:'fast',name:'F'}]}],failures:[]};
 assert.ok(Object.values(scenarioPreviews([],catalog)).every(r=>!r.primary && !r.fallback));
});
test('real PTC registry resolves local delegation directly without smart dispatch',async t=>{
 const {h,root,calls}=await setup(t,{primary:a});
 const {PtcToolRegistry}=await import('@deepseek-ai/dsh-tool-registry-ptc');
 let received;
 const runtime={language:'typescript',isolation:'in-process-test',programFormat:'function-body',retainsState:false,release:async()=>{},
  resolve:r=>({...r,timeoutMs:60_000}),run:async spec=>{
  received=await spec.bindings[0].functions.local_agent_delegate(args);
  return {output:[{type:'text',text:JSON.stringify(received)}],outputTruncated:false};
 }};
 const ptc=new PtcToolRegistry(root.ctx,{name:'run_code',runtime});
 ptc.mountRoot();
 const step=ToolStep.capture(h.ctx.tools,root);
 assert.deepEqual(step.declarations.map(d=>d.name),['run_code']);
 const names=ptc.bindings(root,step).map(d=>d.name);
 assert.ok(names.includes('local_agent_delegate')&&!names.includes('smart_subagent'));
 const out=await h.ctx.tools.execute({agent:root,toolStep:step,signal:h.signals.signal,calls:[{type:'tool-call',id:ToolCallId('program'),name:'run_code',arguments:JSON.stringify({code:'return await tools.local_agent_delegate(args)',description:'local review'})}]});
 assert.equal(calls.length,1,JSON.stringify(out.results[0].result));assert.equal(received.value.status,'completed');
});
test('DSH Team mode remains the host’s own choice; native tools coexist without Octopus delegation hooks', async t=>{
 const nativeTool=await import('@deepseek-ai/dsh-tool-subagent');
 const h=await NativeHarness.create({}, { mountRouter: false });
 const {SubagentRuntime}=await import('@deepseek-ai/dsh-subagent');
 const spawn=await import('@deepseek-ai/dsh-subagent-spawn-in-process');
 const {TeamService}=await import('@deepseek-ai/dsh-agent-team');
 h.fibers.push(await h.ctx.plugin(SubagentRuntime).await());
 h.fibers.push(await h.ctx.plugin(spawn).await());
 h.fibers.push(await h.ctx.plugin(TeamService,{defaultEnabled:true}).await());
 h.fibers.push(await h.ctx.plugin(nativeTool,{provider:'spawn',modelSelection:true}));
 const root=await h.lead('team-coexist');
 const native=h.ctx.tools.get('subagent',root);
 assert.ok(native);
 const octopus=await import('../src/index.ts');
 h.routerFiber=await h.ctx.plugin(octopus,{stateDir:join(h.directory,'octo')}).await();
 t.after(()=>h.close());
 for(const enabled of [true,false,true]){
  await h.ctx.agentTeams.setEnabled(root,enabled,h.signals.signal);
  assert.equal(h.ctx.agentTeams.isEnabled(root),enabled);
  assert.equal(h.ctx.tools.get('subagent',root),native);
  assert.ok(h.ctx.tools.get('local_agent_delegate',root));
  for(const name of ['smart_subagent','octopus_status','octopus_delegate','octopus_cancel'])assert.equal(h.ctx.tools.get(name,root),undefined);
 }
 const activation=await h.ctx.subagents.startActivation({parent:root,provider:'spawn', name:'child',label:'review',prompt:[{type:'text',text:'Review task'}],delivery:'caller',signal:h.signals.signal});
 const child=h.ctx.agents.get(activation.childId);
 assert.ok(child);
 assert.equal(h.ctx.tools.get('local_agent_delegate',child),undefined);
 await activation.dispose();
});
test('unavailable explicit local pin do not force an alternative model',async t=>{
 const {send,calls}=await setup(t,{primary:a,fallback:b},['codex']);
 const r=await send({agent:'codex',model:a.model});
 assert.ok(r.isError);assert.equal(calls.length,0)
});
test('a saved opt-out prevents auto dispatch but permits explicit local selection',async t=>{
 const {cfg,send,calls,h,router}=await setup(t);
 for(const key of ['codex','agy'])cfg.localAgents.agents[key].autoParticipate=false;
 const {updateVolatile}=await import('@deepseek-ai/cosmokit');
 updateVolatile(router.configuration.routing,createVolatile(cfg));h.ctx.emit('loader/volatile-update',[['routing']]);
 assert.ok((await send()).isError);assert.equal(calls.length,0);
 const r=await send({agent:'codex',model:a.model});assert.equal(r.isError,false,JSON.stringify(r));assert.equal(calls.length,1)
});
test('only changes in delegation visibility refresh all live assistants', async t => {
  const {cfg,h,root,router} = await setup(t);
  const {updateVolatile} = await import('@deepseek-ai/cosmokit');
  const refresh = t.mock.method(router.localAgents, 'refresh');
  const save = () => {
    updateVolatile(router.configuration.routing,createVolatile(structuredClone(cfg)));
    h.ctx.emit('loader/volatile-update',[['routing']]);
  };
  cfg.localAgents.agents.codex.autoParticipate = false;
  save();
  cfg.localAgents.agents.codex.enabled = false;
  save();
  assert.equal(refresh.mock.callCount(), 0);
  cfg.localAgents.agents.agy.enabled = false;
  save();
  assert.equal(h.ctx.tools.get('local_agent_delegate', root), undefined);
  cfg.localAgents.agents.codex.enabled = true;
  save();
  assert.ok(h.ctx.tools.get('local_agent_delegate', root));
  assert.equal(refresh.mock.callCount(), 2);
});

test('temporary absence of local executors does not create a DSH task or expose alternate delegation',async t=>{
 const {cfg,h,root,router,calls}=await setup(t);
 for(const key of ['codex','agy'])cfg.localAgents.agents[key].enabled=false;
 const {updateVolatile}=await import('@deepseek-ai/cosmokit');
 updateVolatile(router.configuration.routing,createVolatile(cfg));h.ctx.emit('loader/volatile-update',[['routing']]);
 const visible=h.ctx.tools.getAll(root).map(d=>d.name);
 assert.ok(!visible.includes('local_agent_delegate') && retired.every(n=>!visible.includes(n)));
 const pre=await router.localAgents.previewRoute({category:args.category},h.signals.signal,root);
 assert.equal(pre.ok,false);assert.equal(calls.length,0);assert.equal(h.created.length,1);
});
test('an explicit executor probes only the requested adapter', async t => {
  const {send,probes} = await setup(t);
  const result = await send({agent:'codex',model:a.model});
  assert.equal(result.isError,false,JSON.stringify(result));
  assert.deepEqual(probes,['codex']);
});

test('a signed-in fallback previously behind a DSH target is paused before discovery',async t=>{
  const {send,probes,calls} = await setup(t,{primary:d,fallback:{channel:'local',agent:'opencode',model:'studio/chat'}});
  const result = await send();
  assert.equal(result.isError,true);
  assert.match(result.error.message,/legacy route/);
  assert.deepEqual(probes,[]);
  assert.deepEqual(calls,[]);
});

test('guidance distinguishes manual and proactive modes and respects the saved switch', async t => {
  const h=await NativeHarness.create();
  t.after(()=>h.close());
  const root=await h.lead();
  const cfg=createDefaultRoutingConfig();
  const render=async()=>{
    h.updatePolicy({routing:cfg});
    const result=await h.ctx.systemPrompt.assemble({scope:root,agent:root});
    return result.sections.find(s=>s.name==='octopus:local-agents')?.text;
  };
  assert.match(await render(),/only when requested/);
  cfg.behavior.delegationMode='specialist-first';
  assert.match(await render(),/specialist work proactively/);
  cfg.behavior.delegationMode='orchestrator';
  const orch = await render() ?? '';
  assert.match(orch,/lead coordinator by default/);
  assert.match(orch,/in parallel with local_agent_delegate/);
  assert.match(orch,/verify the results/);
  cfg.behavior.guidance=false;
  assert.equal(await render(),'');
});
