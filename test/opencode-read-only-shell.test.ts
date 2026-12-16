import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, open, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { contextProjection, safeText } from '../src/adapter/dsh/opencode-projection.ts';
import { projectWorkspace } from '../src/adapter/engines/opencode/workspace.ts';
import { probeReadOnlyShell, readOnlyShell } from '../src/adapter/engines/opencode/read-only-shell.ts';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'oc-filter-'));
  t.after(() => rm(root, {recursive:true, force:true}));
  const snapshot = join(root, 'snapshot');
  await mkdir(snapshot);
  for (const path of ['.git', 'src/secrets', 'src/nested', 'src/empty']) await mkdir(join(root,path),{recursive:true});
  for (const [path, text] of Object.entries({
    '.git/config':'fake', '.env':'fake', 'src/secrets/a.ts':'private', 'src/credentials.ts':'private',
    'src/nested/bad.ts':'const password = "sensitive"', 'src/nested/data.md':'a\0b',
    'src/nested/id_rsa.md':'sensitive', 'src/nested/auth.ts':'const token = "sensitive";',
    'src/nested/db.ts':'const DB_PASSWORD = "hidden-password";',
    'src/nested/ci.ts':"export const GITLAB_TOKEN = 'hidden-token';",
    'src/nested/sdk.ts':'const settings = {clientSecret: `hidden-secret`};',
    'src/nested/config.md':'{"serviceApiKey": "hidden-key"}',
    'src/nested/typed.ts':"const TOKEN: string = 'hidden-token';",
    'src/nested/client.ts':'const clientSecret: string = `hidden-client`;',
    'src/nested/settings.py':'password: str = "hidden-password"',
    'src/nested/raw.md':'password=hidden-unquoted',
    'src/nested/fallback.ts':'const password = process.env.DB_PASSWORD || "hidden-fallback"',
    'src/nested/template.ts':'const TOKEN: string = `\nhidden-template\n`;',
    'src/nested/single.py':"clientSecret: str = '''hidden-single'''",
    'src/nested/double.py':'API_KEY = """\nhidden-double\n"""',
    'src/nested/or.ts':"const password: string = process.env.DB_PASSWORD\n  || 'hidden-or';",
    'src/nested/nullish.ts':"const password: string = process.env.DB_PASSWORD\r\n  ?? 'hidden-nullish';",
    'src/nested/env.md':'password: process.env.DB_PASSWORD',
    'src/nested/plain.md':'password: string',
    'src/nested/param.md':'password: string)',
    'src/nested/union.md':'password: string | null',
    'src/nested/connect.ts':'function connect(password: string) {}',
    'src/nested/nullable.ts':'interface Config { password: string | null }',
    'src/nested/types.ts':'interface Config { password: string }\nconst password = process.env.DB_PASSWORD;',
    'src/nested/code.ts':'const DB_PASSWORD = process.env.DB_PASSWORD; const tokenCount = 1; if (clientSecret === "missing") return;',
    'src/nested/good.ts':'witness\n', 'src/empty/key.ts':'-----BEGIN RSA PRIVATE KEY-----',
  })) await writeFile(join(root,path),text);
  const index = contextProjection();
  await using dir = await open(root);
  await projectWorkspace(dir, snapshot, t.signal, index.add);
  return { snapshot, index };
}

test('physical projection and index contain exactly the admitted paths and bytes', async t => {
  const { snapshot, index } = await fixture(t);
  const allowed = ['src/nested/code.ts','src/nested/connect.ts','src/nested/good.ts','src/nested/nullable.ts','src/nested/types.ts'];
  assert.deepEqual((await readdir(snapshot, {recursive:true})).sort(), ['src','src/nested',...allowed]);
  const {items} = JSON.parse(index.query('workspace_list',{},()=>{}));
  assert.deepEqual(items.map((i: {path:string}) => i.path).sort(),allowed);
  assert.deepEqual(JSON.parse(index.query('workspace_search',{query:'hidden-'},()=>{})).items,[]);
  for (const item of items) {
    const excerpt = index.query('workspace_excerpt', item, ()=>{});
    assert.ok(safeText(excerpt),item.path);
    const {text} = JSON.parse(excerpt);
    assert.equal(text, await readFile(join(snapshot,item.path),'utf8'));
  }
});

test('shared context rejects multiline credentials on direct indexing and text export', () => {
  const index = contextProjection();
  for (const [path, text] of Object.entries({
    'src/a.ts':'const clientSecret = `\r\nhidden-template\n`;',
    'src/b.py':"TOKEN = '''\nhidden-token\n'''",
    'src/c.py':'password: str = """hidden-password"""',
    'src/d.ts':"const password: string = process.env.DB_PASSWORD\n\n || 'hidden-or';",
    'src/e.ts':"const password: string = process.env.DB_PASSWORD\n ?? 'hidden-nullish';",
    'src/f.ts':"const API_TOKEN = process.env.API_TOKEN\n ?? 'hidden-token';",
  })) {
    index.add(path,Buffer.from(text));
    assert.equal(safeText(text),false,path);
  }
  assert.deepEqual(JSON.parse(index.query('workspace_list',{},()=>{})).items,[]);
  assert.deepEqual(JSON.parse(index.query('workspace_search',{query:'hidden-'},()=>{})).items,[]);
});

test('credential screening only exempts complete types and environment references', () => {
  for (const text of ['password=string', 'password: stringValue', 'api_key: private-value',
    'password: string) {}', 'password: string | null }', 'const password: string | null = "fixture"',
    'password: string = "fixture"', 'password: str = fixture', 'clientSecret: string = "fixture"',
    'const TOKEN: string = `fixture`', 'password = "process.env.DB_PASSWORD"', 'secret: process.env.KEY ?? fallback',
    'authorization: Bearer abcdefghi', 'sk-abcdefghijkl', '-----BEGIN RSA PRIVATE KEY-----'])
    assert.equal(safeText(text),false,text);
  assert.ok(safeText('interface Config { password: string; apiKey: string }'));
  assert.ok(safeText('const password: string = process.env.DB_PASSWORD;'));
  assert.ok(safeText('const password: string = process.env.DB_PASSWORD\n'));
});

test('real bwrap protects the projection, isolates scratch and omits host resources', async t => {
  if (!await probeReadOnlyShell(t.signal)) {
    if (process.env.OCTOPUS_NATIVE_REAL_OFFLINE === '1') assert.fail('Read-only bwrap probe failed');
    return t.skip('Trusted runtime or user namespaces unavailable');
  }
  const { snapshot } = await fixture(t);
  const run = await readOnlyShell(snapshot);
  const result = JSON.parse(await run([
    'set -e', 'test -z "${HOME+x}${HTTPS_PROXY+x}${XDG_DATA_HOME+x}${OPENCODE_CONFIG_CONTENT+x}"',
    'for p in /native /home /proc /sys /data /mcp.sock /provider.sock /bin/git /bin/opencode .git src/secrets src/nested/bad.ts; do test ! -e "$p"; done',
    'if (echo bad >src/nested/good.ts) 2>/dev/null; then exit 1; fi',
    'if (echo bad >new) 2>/dev/null; then exit 1; fi',
    'echo tmp >/tmp/unique', 'cat src/nested/good.ts',
  ].join('\n'), t.signal));
  assert.deepEqual(result, {exitCode:0, stdout:'witness\n', stderr:''});
  assert.equal(JSON.parse(await run('test ! -e /tmp/unique',t.signal)).exitCode,0);
  assert.equal(await readFile(join(snapshot,'src/nested/good.ts'),'utf8'),'witness\n');
});

test('production command plan, probe failure, nonzero exits, output limit and cancellation', async t => {
  const launches: {bin:string; args:string[]; options:object}[] = [];
  let kills = 0;
  const key = Symbol.for('octopus.shell-fixture');
  Reflect.set(globalThis, key, (bin:string, args:string[], options:object) => {
    launches.push({bin, args, options});
    const child = Object.assign(new EventEmitter(), {
      stdout:new PassThrough(), stderr:new PassThrough(),
      kill() { kills++; queueMicrotask(() => child.emit('close', null)); },
    });
    queueMicrotask(() => {
      const script = args.at(-1);
      if (script === 'hold') return;
      if (script?.startsWith('set -e')) {
        child.stderr.write('launcher failed /private/path');
        child.emit('close',1);
        return;
      }
      child.stdout.write('octopus-shell-ready\n');
      if (script === 'flood') { child.stderr.write('x'.repeat(64 * 1024)); return; }
      child.stdout.write('ok');
      child.emit('close',7);
    });
    return child;
  });
  const hook = registerHooks({resolve(specifier,context,next) {
    if (context.parentURL?.endsWith('read-only-shell.ts?fixture')) {
      const code = specifier === 'node:child_process' ? 'export const spawn = globalThis[Symbol.for("octopus.shell-fixture")]'
        : specifier === './sandbox.ts' ? 'export const trustedFile=async p=>p, assertTrustedDirectory=async()=>{}' : '';
      if (code) return {shortCircuit:true, url:'data:text/javascript,'+encodeURIComponent(code)};
    }
    return next(specifier,context);
  }});
  const moduleUrl = new URL('../src/adapter/engines/opencode/read-only-shell.ts?fixture', import.meta.url);
  const fake: typeof import('../src/adapter/engines/opencode/read-only-shell.ts') = await import(moduleUrl.href)
    .finally(() => { hook.deregister(); Reflect.deleteProperty(globalThis,key); });
  assert.equal(await fake.probeReadOnlyShell(t.signal),false);
  assert.equal(launches.length,1);
  const probe = launches[0]!.args;
  assert.match(probe.at(-1)!, /--nproc=1:1/);
  assert.match(probe.at(-1)!, /test "\$proof" = entered/);
  await assert.rejects(readdir(probe[probe.indexOf('/workspace')-1]!), {code:'ENOENT'});
  const run = await fake.readOnlyShell('/filtered-copy');
  assert.deepEqual(JSON.parse(await run('exit 7',t.signal)), {exitCode:7, stdout:'ok', stderr:''});
  const {bin,args,options} = launches[1]!;
  assert.equal(bin, '/usr/bin/prlimit');
  assert.deepEqual(options,{cwd:'/',env:{},stdio:['ignore','pipe','pipe']});
  for (const flag of ['/usr/bin/bwrap','--unshare-net','--unshare-pid','--disable-userns','--clearenv','--die-with-parent',
    '--cap-drop','ALL','--remount-ro','--size','--tmpfs']) assert.ok(args.includes(flag));
  const confined = args.indexOf('--remount-ro') + 3;
  assert.ok(!args.slice(0, confined).some(arg => arg.startsWith('--nproc')));
  assert.deepEqual(args.slice(confined,confined + 4), ['/bin/prlimit','--nproc=32:32','--','/bin/sh']);
  assert.deepEqual(args.slice(0,-1),probe.slice(0,-1).map(arg => arg === probe[probe.indexOf('/workspace')-1] ? '/filtered-copy' : arg));
  assert.deepEqual(args.slice(args.indexOf('/workspace')-2,args.indexOf('/workspace')+1), ['--ro-bind','/filtered-copy','/workspace']);
  assert.ok(!args.some(a => ['--bind','--share-net','--proc','HOME','/home','/native','/bin/git','/lib/x86_64-linux-gnu'].includes(a)));
  for (const limit of ['as','cpu','fsize','nproc','nofile']) assert.ok(args.some(a => a.startsWith('--'+limit+'=')));
  const flood = JSON.parse(await run('flood',t.signal));
  assert.ok(flood.truncated && flood.stderr.length <= 16384);
  const controller = new AbortController();
  const held = run('hold',controller.signal);
  controller.abort();
  await assert.rejects(held, {code:'opencode_workspace_execution'});
  t.mock.timers.enable({apis:['setTimeout']});
  const slow = run('hold',t.signal);
  t.mock.timers.tick(10001);
  await assert.rejects(slow, {code:'opencode_workspace_execution'});
  assert.equal(kills,3);
  assert.equal(launches.length,5);
});
