import assert from 'node:assert/strict';
import { readFile, realpath, rm, mkdtemp, mkdir, writeFile, watch } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { it, type TestContext } from 'node:test';
import { boot, loadOverlayPatches, readProfilePatches } from '@deepseek-ai/dsh-app-boot';
import { prepare, runOnce } from '../scripts/reviewer-probe.mjs';

const cases = {
  codex: { provider: 'openai-codex', model: 'gpt-6.2-sol', pkg: 'dsh-codex-subscription' },
  acp: { provider: 'antigravity-acp', model: 'gemini-4-hydrogen', pkg: '@morsewayne/dsh-agy-acp' },
};
async function fixture(t: TestContext, key: keyof typeof cases = 'codex') {
  const path = await prepare(['prepare', 'test', key, '--confirm-one-host-stream']);
  const dir = await realpath(dirname(path)), base = await realpath(tmpdir());
  // Only the per-test private grant path just returned by prepare may be removed.
  assert.equal(dirname(dir), base); assert.match(dir.slice(base.length + 1), /^dsh-reviewer-probe-[0-9a-f-]{36}$/);
  t.after(() => rm(dir, { recursive: true, force: true }));
  const overlays = loadOverlayPatches('dsh', path); // Actual released rc.5 launcher parser.
  const config = overlays[0]!.insert![0]!.config;
  const tuple = cases[key]; let registration = { adapter: {} }, calls = 0;
  const ctx = {
    profileContext: { name: 'test', overlays },
    loader: { entries: () => [{ options: { name: tuple.pkg }, fiber: { state: 2 } }] },
    llm: { registration: () => registration, listProviders: () => [{ id: tuple.provider }],
      listModels: async () => [{ provider: tuple.provider, id: tuple.model }] },
  };
  const deps = { audit: async () => {}, versions: () => true,
    probe: async (_ctx: unknown, route: unknown) => {
      calls++; assert.deepEqual(route, { provider: tuple.provider, model: tuple.model });
      return { outcome: 'approved', prepared: true, streamInvoked: true, responseObserved: true, irrelevant: 'DO NOT PRINT' };
    },
  };
  const controller = new AbortController();
  const run = () => runOnce(ctx, config, controller.signal, deps);
  return { dir, ctx, deps, controller, calls: () => calls, run, change: () => { registration = { adapter: {} }; } };
}

it('alpha.3 really loads the CLI overlay and closes without discovery or inference on an unauthorised fixture', async t => {
  const h = await fixture(t), base = await realpath(tmpdir());
  const root = await mkdtemp(join(base,'dsh-probe-boot-'));
  assert.equal(dirname(root),base); assert.ok(root.startsWith(join(base,'dsh-probe-boot-')));
  let ctx: Awaited<ReturnType<typeof boot>> | undefined;
  t.after(async () => { await ctx?.fiber.dispose(); await rm(root,{recursive:true,force:true}); });
  const dir = join(root,'profile'), home = join(root,'home'), patchPath = join(dir,'cordis.patch.yml'), conf = join(root,'cordis.yml');
  await Promise.all([mkdir(dir),mkdir(home)]);
  await writeFile(join(dir,'package.json'),JSON.stringify({name:'test',private:true,type:'module',dsh:{profile:{bundles:[]}}}));
  await Promise.all([writeFile(patchPath,'[]\n'),writeFile(conf,'[]\n')]);
  const profile = {name:'test',dir,home,patchPath,installAnchor:fileURLToPath(new URL('../package.json',import.meta.url)),cwd:root,startedBundles:[],overlayPaths:[join(h.dir,"once.yml")],telemetryDisabledEnv:'1'};
  const lifetime = new AbortController();
  const events = watch(h.dir,{signal:AbortSignal.any([lifetime.signal,AbortSignal.timeout(5000)])});
  const resultExists = (async () => {
    for await (const event of events) if (event.filename === 'result.json') {
      const bytes = await readFile(join(h.dir,'result.json'),'utf8');
      if (bytes.endsWith('\n')) return JSON.parse(bytes);
    }
    assert.fail('overlay did not write a completed receipt');
  })();
  try {
    ctx = await boot('test',conf,readProfilePatches('test',profile),async owner=>{
      owner.provide('profileContext',profile);
      owner.provide('llm',{listProviders(){assert.fail('unregistered fixture must not perform any live action');}});
    });
    const receipt = await resultExists;
    // A checkout without built artifacts fails at startup; a built fixture is still missing the real adapter.
    assert.ok(['startup','unsupported-installation'].includes(receipt.outcome)); assert.equal(receipt.attemptedProbe,false);
    assert.equal(await readFile(patchPath,'utf8'),'[]\n');
  } finally { lifetime.abort(); await resultExists.catch(()=>{}); }
});

it('only prepares one of the fixed targets with explicit operator consent', async () => {
  for (const args of [['prepare','test','codex'], ['prepare','test','other','--confirm-one-host-stream'],
    ['prepare','../test','codex','--confirm-one-host-stream'], ['prepare','test','acp','--confirm-one-host-stream','prompt']]) {
    await assert.rejects(prepare(args), /Usage/);
  }
});
for (const key of ['codex','acp'] as const) it(`admits one explicit ${key} host action and cannot replay an overlay`, async t => {
  const h = await fixture(t, key);
  const results = await Promise.allSettled([h.run(),h.run()]);
  assert.equal(h.calls(),1); assert.equal(results.filter(r => r.status === 'fulfilled').length,1);
  await assert.rejects(h.run(), { code: 'EEXIST' });
  const receipt = await readFile(join(h.dir,'result.json'),'utf8');
  assert.doesNotMatch(receipt,/DO NOT PRINT/);
  const { provider, model } = cases[key];
  assert.deepEqual(JSON.parse(receipt),{ target:{provider,model}, outcome:'approved', prepared:true,streamInvoked:true,responseObserved:true });
});
it('never spends on a permanent profile row, stale model, unverified version or replaced registration', async t => {
  const h = await fixture(t);
  h.ctx.profileContext.overlays = [];
  await assert.rejects(h.run(), /not-a-launch-overlay/); assert.equal(h.calls(),0);
  const v = await fixture(t); v.deps.versions = () => false;
  assert.equal((await v.run()).outcome,'unsupported-installation'); assert.equal(v.calls(),0);
  const m = await fixture(t); m.ctx.llm.listModels = async () => [];
  assert.equal((await m.run()).outcome,'missing-exact-model'); assert.equal(m.calls(),0);
  const r = await fixture(t); const list = r.ctx.llm.listModels;
  r.ctx.llm.listModels = async () => { r.change(); return list(); };
  assert.equal((await r.run()).outcome,'missing-exact-model'); assert.equal(r.calls(),0);
});
it('late catalogue settlement after cancellation cannot resume a probe', async t => {
  const h = await fixture(t), started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const list = h.ctx.llm.listModels;
  h.ctx.llm.listModels = async () => { started.resolve(); await release.promise; return list(); };
  const done = h.run(); await started.promise; h.controller.abort();
  assert.equal((await done).outcome,'interrupted'); release.resolve(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.calls(),0); await assert.rejects(h.run(), {code:'EEXIST'});
});
