import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { spawnOwnedProcess as spawn } from '../src/adapter/engines/agy/acp/process-tree.ts';

const version = process.env.OPENCODE_SMOKE_VERSION ?? '2.5.1';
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
    capabilities:{tools:true,input:['text','image'],output:['text']}}}} };
  args[index] = JSON.stringify(config);
  return spawn(bin,args,...rest);
}

// The offline provider has a catalog entry but no resumable history.
let reads = 0;
export async function readLoginCatalog(signal: AbortSignal, managed: import('../src/adapter/engines/opencode/managed-service.ts').ManagedService) {
  if (!managed?.use) throw new Error('Expected the runtime-owned OpenCode service');
  signal.throwIfAborted();
  reads++;
  return Object.assign(new Map([['studio/alpha', 'studio']]), { version });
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
    const { inspectRootMerge } = await import('../src/adapter/dsh/local-agent-worktree.ts');
    return { loginSession, after, base, files, fixture, inspectRootMerge };
  } finally { hooks.deregister(); }
}

async function offlineProvider(t: TestContext, command: string, onCall?: (index: number, messages: unknown[]) => Promise<void>) {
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
  const pictures: string[] = [];
  const server = createServer(async (req,res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = JSON.parse(Buffer.concat(chunks).toString());
    const tools = data.tools?.map((item:any)=>item.function?.name) ?? [];
    const images = data.messages.flatMap((m:any) => Array.isArray(m.content) ? m.content.filter((p:any) => p.type === 'image_url') : []);
    for (const image of images) pictures.push(image.image_url.url);
    const projection = tools.includes('octopus_workspace_search');
    const main = projection || tools.includes('octopus_workspace');
    const output = data.messages.find((m:any)=>m.role==='tool');
    const useTool = main && !output;
    const shell = tools.includes('octopus_workspace_shell');
    if (projection) {
      assert.equal(shell, !!command);
      assert.ok(tools.includes('octopus_workspace_list'));
      assert.ok(!tools.includes('octopus_workspace') && !tools.includes('bash'));
    }
    if (main) await onCall?.(++calls, data.messages);
    if (main && output && JSON.stringify(output).includes('CHECK-PASSED')) completed = true;
    const answer = useTool ? {role:'assistant',tool_calls:[{index:0,id:'call_fixture',type:'function',
      function:shell ? {name:'octopus_workspace_shell',arguments:JSON.stringify({command})}
        : projection ? {name:'octopus_workspace_search',arguments:JSON.stringify({query:'lookupMarker'})}
        : {name:'octopus_workspace',arguments:JSON.stringify({command})}}]}
      : {role:'assistant',content:main ? 'Workspace verified' : images.length ? 'Images verified' : 'A test title'};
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
  return { root, pictures, check() {
    assert.ok(completed, 'the isolated workspace command must return its verification marker');
  } };
}

const isolated = 'set -e; test ! -e /native; test ! -e /bin/opencode; test ! -e .git; test ! -e .env; test ! -e opencode.json';

test('real signed-in steer reaches the next model call once, without a new turn or stale inbox item', {
  skip: process.env.OCTOPUS_NATIVE_REAL_OFFLINE !== '1', timeout: 60000,
}, async t => {
  const { fixture } = await loadSignedCli();
  const correction = 'Also verify both files before finishing';
  const command = process.env.OPENCODE_SMOKE_BIN || join(homedir(), '.opencode/bin/opencode');
  const f = await fixture(t, command);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const { root, check } = await offlineProvider(t, isolated + '; echo CHECK-PASSED', async (index, messages) => {
    calls++;
    const seen = messages.filter((m: any) => m.role === 'user' && JSON.stringify(m.content).includes(correction));
    assert.equal(seen.length, index === 1 ? 0 : 1);
    if (index === 1) {
      started.resolve();
      await release.promise;
    }
  });
  const task = f.dispatch({agent:'opencode',model:'studio/alpha'});
  await Promise.race([started.promise, task.then(() => assert.fail('no model request'))]);
  const session = f.local.tracker.list().find(run => run.phase === 'running')!;
  const steer = {action:'steer' as const, prompt:correction, expectedTurn:1};
  const send = (overrides: object = {}) => f.local.queueActionFromUi(session.runId, {...steer,...overrides});
  const db = new DatabaseSync(join(root,'data','opencode','opencode.db'),{readOnly:true});
  t.after(() => db.close());
  const inbox = () => db.prepare("SELECT delivery,wake_on_restart FROM session_inbox WHERE type='user'").all();
  try {
    assert.equal(session.evidence?.openCodeGrant?.liveSteer, true);
    for (const fields of [{expectedTurn:2},{model:'studio/alpha'},{effort:'high'},{itemId:'stale'}])
      assert.equal((await send(fields)).ok,false);
    const receipt = send();
    assert.equal((await send()).ok,false);
    await t.waitFor(() => {
      const items = inbox();
      assert.equal(items.length,1);
      assert.equal(items[0]?.delivery,'steer');
      assert.equal(items[0]?.wake_on_restart,0);
    }, {timeout:12000});
    release.resolve();
    assert.deepEqual(await receipt,{ok:true,runId:session.runId,steered:true,turn:1});
  } finally { release.resolve(); }
  const result = await task;
  assert.equal(result.runId, session.runId);
  assert.equal(result.turn, 1);
  assert.equal(inbox().length, 0);
  assert.equal(calls,2);
  assert.equal((await send()).ok,false);
  check();
});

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
    checkout, direct:true, signal, checkWorkspace(){}, login:{version,model:'studio/alpha',integration:'studio',signal,
      check(){},release(){},invalidate(){},async preflight(){},async bind(){return false;},async revalidate(){verified=true;}} });
  assert.equal(verified,true);
  check();
  assert.equal(result.answer,'Workspace verified');
  assert.equal(await readFile(join(checkout,'a'),'utf8'),'hello\n');
  assert.equal(await readFile(join(checkout,'b'),'utf8'),'world\n');
});

test('real read-only OpenCode discovers projected text without a writable workspace or shared context', {
  skip: process.env.OCTOPUS_NATIVE_REAL_OFFLINE !== '1', timeout: 45000,
}, async t => {
  const { fixture } = await loadSignedCli();
  const { check } = await offlineProvider(t, '');
  const f = await fixture(t, process.env.OPENCODE_SMOKE_BIN || join(homedir(), '.opencode/bin/opencode'));
  await mkdir(join(f.project,'src'));
  await writeFile(join(f.project,'src/marker.ts'), 'const lookupMarker = "CHECK-PASSED";');
  const result = await f.dispatch({ agent:'opencode', model:'studio/alpha', category:'scout', prompt:'Find lookupMarker',
    constraints:{writeMode:'read-only', requiresDirectoryListing:true, requiresWorkspaceSearch:true} });
  assert.equal(result.status,'completed');
  assert.equal(f.local.tracker.get(result.runId)?.readOnly,true);
  check();
});

test('real signed-in read-only shell gets only the filtered snapshot', {
  skip: process.env.OCTOPUS_NATIVE_REAL_OFFLINE !== '1', timeout:45000,
}, async t => {
  const {fixture} = await loadSignedCli();
  const {check} = await offlineProvider(t, [
    'set -e', 'test ! -e .git', 'test ! -e /native', 'test ! -e /proc', 'test ! -e /bin/git',
    'test ! -e src/credentials.ts', 'test ! -e src/hidden.ts',
    'test -z "${HOME+x}${OPENCODE_CONFIG_CONTENT+x}${XDG_DATA_HOME+x}"',
    'if (echo bad >src/marker.ts) 2>/dev/null; then exit 1; fi',
    'cat src/marker.ts >/tmp/marker', 'cat /tmp/marker',
  ].join('\n'));
  const f = await fixture(t, process.env.OPENCODE_SMOKE_BIN || join(homedir(), '.opencode/bin/opencode'));
  await mkdir(join(f.project,'src'));
  await writeFile(join(f.project,'src/marker.ts'), 'CHECK-PASSED');
  await writeFile(join(f.project,'src/credentials.ts'), 'private');
  await writeFile(join(f.project,'src/hidden.ts'), 'password = "hidden"');
  const result = await f.dispatch({agent:'opencode',model:'studio/alpha',category:'scout',prompt:'Inspect the projection',
    constraints:{writeMode:'read-only',requiresShell:true}});
  assert.equal(result.status,'completed');
  assert.equal(f.local.tracker.get(result.runId)?.readOnly,true);
  assert.equal(await readFile(join(f.project,'src/marker.ts'),'utf8'),'CHECK-PASSED');
  check();
});

test('three concurrent signed-in worktrees can run their first workspace command independently', {
  skip: process.env.OCTOPUS_NATIVE_REAL_OFFLINE !== '1', timeout: 90000,
}, async t => {
  const { fixture } = await loadSignedCli();
  const gate = Promise.withResolvers<void>();
  let verified = 0;
  await offlineProvider(t, `${isolated}; ls -la; echo CHECK-PASSED`, async (index, messages) => {
    if (index === 3) gate.resolve();
    if (index <= 3) await gate.promise;
    if (JSON.stringify(messages).includes('CHECK-PASSED')) verified++;
  });
  const f = await fixture(t, process.env.OPENCODE_SMOKE_BIN || join(homedir(), '.opencode/bin/opencode'));
  // A signed-in user already has a database. Initialize the disposable one
  // once, so concurrent CLI migrations don't race before the MCP handshake.
  const initial = await f.dispatch({ agent:'opencode', model:'studio/alpha', category:'scout', worktree:false });
  assert.equal(initial.status, 'completed');
  const results = await Promise.allSettled([1,2,3].map(async n => {
    try {
      return await f.dispatch({ agent:'opencode', model:'studio/alpha', description:`List files ${n}`,
        constraints:{ writeMode:'worktree', requiresShell:true } });
    } finally { gate.resolve(); }
  }));
  const runs = results.map(r => {
    if (r.status === 'rejected') throw r.reason;
    assert.equal(r.value.status,'completed');
    return r.value.runId;
  });
  assert.equal(new Set(runs).size, 3);
  assert.equal(verified, 3);
});

for (const mode of ['worktree', 'workspace-write'] as const) {
  test('real signed-in OpenCode dispatch and publication under ' + mode, {
    skip: process.env.OCTOPUS_NATIVE_REAL_OFFLINE !== '1', timeout: 90_000,
  }, async t => {
    const command = process.env.OPENCODE_SMOKE_BIN || join(homedir(), '.opencode/bin/opencode');
    const { after, base, files, fixture, inspectRootMerge } = await loadSignedCli();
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
      const plan = await f.local.routeActions().manualMerge!({ action: 'preflight', strategy: 'squash',
        targetRef: 'refs/heads/main', members: [{ sessionId: String(f.owner.id), runId: result.runId, turn: 1 }] });
      assert.ok(plan.ok && plan.action === 'preflight', JSON.stringify(plan));
      assert.deepEqual(plan.paths, files);
    }
    for (const file of files) {
      if (run.worktree) assert.equal(await readFile(join(run.worktree.path, file), 'utf8'), after);
      assert.equal(await readFile(join(f.project, file), 'utf8'), run.worktree ? base : after);
    }
  });
}

test('cancelling the active turn withdraws its unconsumed live instruction', {
  skip: process.env.OCTOPUS_NATIVE_REAL_OFFLINE !== '1', timeout: 45000,
}, async t => {
  const {loginSession} = await loadSignedCli();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const {root} = await offlineProvider(t, isolated, async () => {
    started.resolve();
    await release.promise;
  });
  const checkout = join(root,'checkout');
  await mkdir(checkout);
  await mkdir(join(root,'source'));
  const workspace = await open(join(root,'source'));
  t.after(() => workspace.close());
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(25000)]);
  let control: import('../src/adapter/dsh/local-agent-codex-rpc.ts').CodexLiveTurnHandle | undefined;
  const task = loginSession({
    command: process.env.OPENCODE_SMOKE_BIN || join(homedir(),'.opencode/bin/opencode'),
    checkout, workspace, signal, prompt:'Send only one tool call',
    onLiveControl: next => { control=next; }, checkWorkspace(){},
    login:{version,model:'studio/alpha',integration:'studio',signal,check(){},release(){},invalidate(){},
      async preflight(){},async bind(){return false;},async revalidate(){}},
  });
  await Promise.race([started.promise,task.then(()=>assert.fail('missing provider request'))]);
  const db = new DatabaseSync(join(root,'data','opencode','opencode.db'),{readOnly:true});
  t.after(() => db.close());
  const inbox = () => db.prepare("SELECT id FROM session_inbox WHERE type='user'").all();
  try {
    assert.ok(control);
    const delivery = control.steer('This correction must not be carried into the next turn');
    await t.waitFor(() => assert.equal(inbox().length,1),{timeout:12000});
    controller.abort();
    const [stopped,delivered] = await Promise.allSettled([task,delivery]);
    assert.equal(stopped.status,'rejected');
    assert.deepEqual(delivered,{status:'fulfilled',value:false});
    assert.equal(inbox().length,0);
    assert.equal(control,undefined);
  } finally {
    release.resolve();
    controller.abort();
  }
});

test('signed-in ACP delivers both inline images to the offline provider without binding a thread', {
  skip: !process.env.OPENCODE_SMOKE_BIN, timeout: 45000,
}, async t => {
  const { loginSession } = await loadSignedCli();
  const { root, pictures } = await offlineProvider(t, '');
  await mkdir(join(root, 'source'));
  const workspace = await open(join(root, 'source'));
  t.after(() => workspace.close());
  const signal = AbortSignal.timeout(30000);
  const parts = [
    { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgZGIGAAAOAAfXb+R4AAAAAElFTkSuQmCC' },
    { mimeType: 'image/gif', data: 'R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' },
  ];
  const result = await loginSession({ command: process.env.OPENCODE_SMOKE_BIN!, prompt: 'Compare both images', workspace,
    signal, checkWorkspace() {}, image: { take() { return parts; }, echoes() { return false; } },
    login: { version, model: 'studio/alpha', integration: 'studio', signal, check() {}, release() {}, invalidate() {},
      async preflight() {}, async bind() { assert.fail('no continuation'); }, async revalidate() {} } });
  assert.equal(result.answer, 'Images verified');
  assert.equal(result.bound, false);
  assert.deepEqual(pictures, parts.map(({ mimeType, data }) => 'data:' + mimeType + ';base64,' + data));
});
