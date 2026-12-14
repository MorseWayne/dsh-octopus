import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { mkdir, mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { spawnOwnedProcess as spawn } from '../src/adapter/engines/agy/acp/process-tree.ts';

let baseURL = '';
// Only substitute a loopback provider with a fake key in the standalone CLI's
// disposable configuration. The MCP endpoint, commands and both bwrap launches are real.
export function spawnOwnedProcess(bin: string, args: string[], ...rest: Parameters<typeof spawn> extends [any, any, ...infer R] ? R : never) {
  const index = args.indexOf('OPENCODE_CONFIG_CONTENT') + 1;
  assert.ok(index);
  const config = JSON.parse(args[index]!);
  const pkg = '@opencode/ai/providers/openai-compatible';
  const settings = {baseURL,apiKey:'offline-only'};
  config.providers = { studio: {package:pkg,settings,models:{alpha:{modelID:'alpha',package:pkg,settings,
    capabilities:{tools:true,input:['text'],output:['text']}}}} };
  args[index] = JSON.stringify(config);
  return spawn(bin,args,...rest);
}

test('real ACP calls only the isolated workspace tool and receives the check result', {
  skip: !process.env.OPENCODE_SMOKE_BIN, timeout: 45000,
}, async t => {
  const hooks = registerHooks({resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/opencode/login-session.ts') && specifier.endsWith('/process-tree.ts'))
      return {shortCircuit:true,url:import.meta.url};
    return next(specifier,context);
  }});
  const {loginSession} = await import('../src/adapter/engines/opencode/login-session.ts').finally(()=>hooks.deregister());
  const root = await mkdtemp(join(tmpdir(),'signed-workspace-'));
  const checkout = join(root,'checkout');
  const old = process.env.XDG_DATA_HOME;
  t.after(async () => {
    if (old === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME=old;
    await rm(root,{recursive:true,force:true});
  });
  process.env.XDG_DATA_HOME = join(root,'data');
  await mkdir(join(root,'data','opencode'),{recursive:true,mode:0o700});
  await mkdir(checkout);
  await mkdir(join(root,'source'));
  const workspace = await open(join(root,'source'));
  t.after(() => workspace.close());
  let calls = 0, completed = false, verified = false;
  const server = createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = JSON.parse(Buffer.concat(chunks).toString());
    const tools = data.tools?.map((item:any)=>item.function?.name) ?? [];
    const main = tools.includes('octopus_workspace');
    const useTool = main && !calls++;
    const output = data.messages.find((m:any)=>m.role==='tool');
    if (main && output && JSON.stringify(output).includes('CHECK-PASSED')) completed = true;
    const answer = useTool ? {role:'assistant',tool_calls:[{index:0,id:'call_fixture',type:'function',
      function:{name:'octopus_workspace',arguments:JSON.stringify({command:
        'set -e; test ! -e /native; test ! -e /bin/opencode; echo hello > a; echo world > b; grep hello a; echo CHECK-PASSED'})}}]}
      : {role:'assistant',content:main ? 'Workspace verified' : 'A test title'};
    const base = {id:'chatcmpl-fixture',model:'alpha',created:1700000000};
    if (data.stream) {
      res.writeHead(200,{'content-type':'text/event-stream'});
      for (const [delta,finish_reason] of [[answer,null],[{},useTool?'tool_calls':'stop']])
        res.write('data: '+JSON.stringify({...base,object:'chat.completion.chunk',choices:[{index:0,delta,finish_reason}]})+'\n\n');
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200,{'content-type':'application/json'});
      res.end(JSON.stringify({...base,object:'chat.completion',choices:[{index:0,message:answer,finish_reason:'stop'}]}));
    }
  });
  server.listen(0,'127.0.0.1');
  t.after(()=>{server.close();server.closeAllConnections();});
  await once(server,'listening');
  const address=server.address();
  assert.ok(address && typeof address==='object');
  baseURL='http://127.0.0.1:'+address.port+'/v1';
  const signal = AbortSignal.timeout(30000);
  const result = await loginSession({ command:process.env.OPENCODE_SMOKE_BIN!, prompt:'Exercise the isolated tool', workspace,
    checkout, direct:true, signal, checkWorkspace(){}, login:{model:'studio/alpha',integration:'studio',signal,
      check(){},release(){},invalidate(){},async preflight(){},async bind(){return false;},async revalidate(){verified=true;}} });
  assert.equal(verified,true);
  assert.equal(completed,true);
  assert.equal(result.answer,'Workspace verified');
  assert.equal(await readFile(join(checkout,'a'),'utf8'),'hello\n');
  assert.equal(await readFile(join(checkout,'b'),'utf8'),'world\n');
});
