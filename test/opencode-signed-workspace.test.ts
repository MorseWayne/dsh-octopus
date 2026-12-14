import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { mkdir, mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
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

// The offline provider has a catalog entry but no resumable history.
let reads = 0;
export async function readLoginCatalog(signal: AbortSignal) {
  signal.throwIfAborted();
  reads++;
  return new Map([['studio/alpha', 'studio']]);
}
export async function readLoginHistory() { return undefined; }

async function loadSignedCli() {
  const hooks = registerHooks({ resolve(specifier, context, next) {
    const caller = context.parentURL ?? '';
    if ((caller.endsWith('/opencode/login-session.ts') && specifier.endsWith('/process-tree.ts')) ||
        (caller.endsWith('/opencode/native-login.ts') && specifier === './native-service.ts'))
      return { shortCircuit: true, url: import.meta.url };
    return next(specifier, context);
  }});
  try {
    const { loginSession } = await import('../src/adapter/engines/opencode/login-session.ts');
    const { after, base, files, fixture } = await import('./fixtures/opencode-native-worktree.ts');
    const { inspectRootMerge, verifyRootMerge } = await import('../src/adapter/dsh/local-agent-worktree.ts');
    return { loginSession, after, base, files, fixture, inspectRootMerge, verifyRootMerge };
  } finally { hooks.deregister(); }
}

async function offlineProvider(t: TestContext, command: string) {
  reads = 0;
  const root = await mkdtemp(join(tmpdir(),'signed-workspace-'));
  const old = process.env.XDG_DATA_HOME;
  t.after(async () => {
    if (old === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME=old;
    await rm(root,{recursive:true,force:true});
  });
  process.env.XDG_DATA_HOME = join(root,'data');
  await mkdir(join(root,'data','opencode'),{recursive:true,mode:0o700});
  let calls = 0, completed = false;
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
      function:{name:'octopus_workspace',arguments:JSON.stringify({command})}}]}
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
  return { root, check() {
    assert.ok(completed, 'the isolated workspace command must return its verification marker');
  } };
}

const isolated = 'set -e; test ! -e /native; test ! -e /bin/opencode; test ! -e .git; test ! -e .env; test ! -e opencode.json';

test('real ACP calls only the isolated workspace tool and receives the check result', {
  skip: !process.env.OPENCODE_SMOKE_BIN, timeout: 45000,
}, async t => {
  const { loginSession } = await loadSignedCli();
  const { root, check } = await offlineProvider(t, isolated + '; echo hello > a; echo world > b; grep hello a; echo CHECK-PASSED');
  const checkout = join(root, 'checkout');
  await mkdir(checkout);
  await mkdir(join(root, 'source'));
  const workspace = await open(join(root, 'source'));
  t.after(() => workspace.close());
  let verified = false;
  const signal = AbortSignal.timeout(30000);
  const result = await loginSession({ command:process.env.OPENCODE_SMOKE_BIN!, prompt:'Exercise the isolated tool', workspace,
    checkout, direct:true, signal, checkWorkspace(){}, login:{model:'studio/alpha',integration:'studio',signal,
      check(){},release(){},invalidate(){},async preflight(){},async bind(){return false;},async revalidate(){verified=true;}} });
  assert.equal(verified,true);
  check();
  assert.equal(result.answer,'Workspace verified');
  assert.equal(await readFile(join(checkout,'a'),'utf8'),'hello\n');
  assert.equal(await readFile(join(checkout,'b'),'utf8'),'world\n');
});

for (const mode of ['worktree', 'workspace-write'] as const) {
  test('real signed-in OpenCode dispatch and publication under ' + mode, {
    skip: process.env.OCTOPUS_NATIVE_REAL_OFFLINE !== '1', timeout: 90_000,
  }, async t => {
    const command = process.env.OPENCODE_SMOKE_BIN || join(homedir(), '.opencode/bin/opencode');
    const { after, base, files, fixture, inspectRootMerge, verifyRootMerge } = await loadSignedCli();
    const { check } = await offlineProvider(t, [
      isolated,
      ...files.map(file => `grep -Fx '${base.trim()}' ${file}`),
      ...files.map(file => `echo '${after.trim()}' > ${file}`),
      ...files.map(file => `grep -Fx '${after.trim()}' ${file}`),
      'echo CHECK-PASSED',
    ].join('; '));
    const f = await fixture(t, command);
    f.config.writePolicy = mode;
    f.update();
    const index = await readFile(join(f.project, '.git/index'));
    const result = await f.dispatch({ agent: 'opencode', model: 'studio/alpha' });
    assert.equal(result.status, 'completed');
    check();
    assert.ok(reads >= 2, 'submission must revalidate the projected login');
    const run = f.local.tracker.get(result.runId)!;
    assert.equal(run.evidence?.openCodeGrant?.nativeLogin, true);
    assert.equal(f.local.tracker.turnResult(result.runId, 1)?.response, 'Workspace verified');
    assert.deepEqual(run.evidence?.changedFiles, files);
    if (mode === 'workspace-write') {
      assert.equal(run.worktree, undefined);
      assert.deepEqual(await readFile(join(f.project, '.git/index')), index);
    } else {
      assert.ok(run.worktree?.openCodeNative);
      const review = await inspectRootMerge(run.worktree);
      assert.deepEqual(review.changedPaths, files);
      const plan = await verifyRootMerge([{ worktree: run.worktree, snapshot: review.snapshot }], t.signal);
      assert.deepEqual(plan.checks.map(c => [c.script, c.status]), [['test', 'passed']], JSON.stringify(plan.checks));
      assert.match(plan.checks[0]!.output, /\nverified-both-edits$/);
    }
    for (const file of files) {
      if (run.worktree) assert.equal(await readFile(join(run.worktree.path, file), 'utf8'), after);
      assert.equal(await readFile(join(f.project, file), 'utf8'), run.worktree ? base : after);
    }
  });
}
