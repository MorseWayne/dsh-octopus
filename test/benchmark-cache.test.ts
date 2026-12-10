import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { BenchmarkStore, benchmarkRoute, frontierUrl, parseFrontier } from '../src/adapter/dsh/benchmark-store.ts';

const model = 'GPT-6.2 Astra';
const main = {new_score:0.61,correct:0.49,cost:3,tokens:42000};
const frontier = {models:[model],harness:{[model]:'Codex'},efforts:{[model]:['high']},subsets:{main:132},
  data:{[model]:{high:{main,other:{new_score:1}}}}};
const commit1='a'.repeat(40), commit2='b'.repeat(40), treeSha='3'.repeat(40);
const raw = {leaderboard:'4-1-0',source_filter:{agent:'antigravity-cli',agent_version:'1.0',model_name:'gemini/gemini-4-carbon',reasoning_effort:'high'},
  metadata:{date:'2026-11-10'}, metrics:{accuracy:67,accuracy_ci95_half_width:3.2,n_trials:20,total_cost_usd:15},trials:['DO_NOT_CACHE']};
const file = 'leaderboard/submissions/unversioned.json';

test('FrontierCode keeps each declared effort on main, weighted score and original harness',()=>{
  const models=['Claude Opus 5.5','Gemini 4 Neon',model];
  const rows=parseFrontier({...frontier,models,harness:{[models[0]]:'Claude Code',[models[1]]:'Antigravity CLI',[model]:'Codex'},
    efforts:Object.fromEntries(models.map(m=>[m,['high','max']])),
    data:Object.fromEntries(models.map(m=>[m,{high:{main},max:{main:{...main,new_score:0.23}}}]))});
  assert.deepEqual(rows.map(r=>[r.agent,r.model,r.effort,r.score,r.samples]),[
    ['claude-code','claude-opus-5-5','high',61,132],['claude-code','claude-opus-5-5','max',23,132],
    ['agy','gemini-4-neon','high',61,132],['agy','gemini-4-neon','max',23,132],
    ['codex','gpt-6.2-astra','high',61,132],['codex','gpt-6.2-astra','max',23,132]]);
  assert.equal(rows[0]?.correct,0.49);
  assert.throws(()=>parseFrontier({...frontier,subsets:{main:130}}));
});

test('manual refresh pins fresh commit, skips unassignable rows, coalesces fetches and preserves independent caches',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'octopus-sources-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let head=commit1, treeReads=0, mode='ok', active=0, peak=0;
  const requests:string[]=[];
  const files=[file,...Array.from({length:12},(_,i)=>`leaderboard/submissions/${i}.json`)];
  const fetcher:typeof fetch=async (input,init)=>{
    const url=String(input);
    requests.push(url);
    assert.equal(init?.credentials,'omit');
    assert.equal(init?.redirect,'error');
    assert.ok(init?.signal);
    if (mode==='offline') throw Error('offline');
    if (url===frontierUrl) return Response.json(frontier);
    if (url.includes('/commits/main')) return Response.json({sha:head,commit:{tree:{sha:treeSha}}});
    if (url.includes('/git/trees/'+treeSha)) {
      treeReads++;
      return Response.json({sha:mode==='mismatch'?head:treeSha,truncated:mode==='truncated',tree:files.map(path=>({type:'blob',path}))});
    }
    assert.ok(url.includes('/'+head+'/'));
    active++;
    peak=Math.max(active,peak);
    await new Promise<void>(resolve=>setImmediate(resolve));
    active--;
    if (mode==='oversize') return new Response('{}',{headers:{'content-length':String(2**22)}});
    if (mode==='malformed') return Response.json({...raw,metrics:{accuracy:-1}});
    if (url.endsWith(file)) return Response.json(raw);
    if (url.endsWith('/0.json')) return Response.json({...raw,source_filter:{...raw.source_filter,model_name:null}});
    return Response.json({...raw,leaderboard:'4-0-0'});
  };
  const store=new BenchmarkStore(dir,fetcher);
  const route=benchmarkRoute(store);
  const request=(method:string,source='terminal',headers?:Record<string,string>)=>
    route.fetch(new Request('https://owner.test'+route.path+'?source='+source,{method,headers}));
  assert.equal((await request('GET')).status,200);
  assert.equal((await request('POST','terminal')).status,400);
  assert.equal((await request('POST','other',{'x-octopus-refresh':'1'})).status,400);
  assert.equal(requests.length,0);
  const [first]=await Promise.all([store.refresh('terminal'),store.refresh('terminal')]);
  assert.equal(treeReads,1);
  assert.equal(peak,8);
  assert.equal(first.terminal.skipped,1);
  assert.deepEqual(first.terminal.rows.map(r=>[r.agent,r.model,r.effort,r.score]),[['agy','gemini-4-carbon','high',67]]);
  head=commit2;
  const updated=await (await request('POST','terminal',{'x-octopus-refresh':'1'})).json();
  assert.equal(treeReads,2);
  assert.equal(updated.terminal.revision,head);
  assert.ok(updated.terminal.rows[0].url.endsWith(head+'/'+file));
  const both=await store.refresh('frontier');
  assert.equal(both.frontier.rows.length,1);
  const disk=await readFile(join(dir,'benchmarks/terminal.json'),'utf8');
  assert.doesNotMatch(disk,/source_jobs|trials|DO_NOT_CACHE/);
  for (mode of ['offline','truncated','mismatch','oversize','malformed']) {
    const fail=await store.refresh('terminal');
    assert.ok(fail.terminal.error,mode);
    assert.deepEqual(fail.terminal.rows,both.terminal.rows);
    assert.equal(fail.terminal.fetchedAt,both.terminal.fetchedAt);
    assert.deepEqual(fail.frontier,both.frontier);
    assert.equal(await readFile(join(dir,'benchmarks/terminal.json'),'utf8'),disk);
  }
  mode='offline';
  const before=requests.length;
  assert.deepEqual(await new BenchmarkStore(dir,fetcher).snapshot(),both);
  assert.equal(requests.length,before);
  await writeFile(join(dir,'benchmarks/terminal.json'),disk.replace('raw.githubusercontent.com','untrusted.example'));
  const corrupt=await new BenchmarkStore(dir,fetcher).snapshot();
  assert.ok(corrupt.terminal.error);
  assert.equal(corrupt.terminal.rows.length,0);
  assert.deepEqual(corrupt.frontier,both.frontier);
  assert.deepEqual((await readdir(join(dir,'benchmarks'))).sort(),['frontier.json','terminal.json']);
});

test('timed out refresh retains FrontierCode cache on disk',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'octopus-timeout-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let timeout=false;
  const store=new BenchmarkStore(dir,async (_url,init)=>{
    if (!timeout) return Response.json(frontier);
    return new Promise<Response>((_,reject)=>init!.signal!.addEventListener('abort',()=>reject(init!.signal!.reason),{once:true}));
  });
  const before=(await store.refresh('frontier')).frontier;
  assert.equal(before.rows.length,1);
  timeout=true;
  const original=AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal,'timeout',(ms:number)=>original(ms===12000?5:ms));
  const keepAlive=setTimeout(()=>{},1000);
  try {
    const after=(await store.refresh('frontier')).frontier;
    assert.match(after.error!,/timeout/i);
    assert.deepEqual(after.rows,before.rows);
    assert.deepEqual((await new BenchmarkStore(dir).snapshot()).frontier,before);
  } finally {clearTimeout(keepAlive);}
});
