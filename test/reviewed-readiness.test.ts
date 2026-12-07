import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import { boot, readProfilePatches } from '@deepseek-ai/dsh-app-boot';
import { ConfigEditor } from '@deepseek-ai/dsh-config-editor';
import { SettingsForms } from '@deepseek-ai/dsh-settings';
import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native';
import { Config, installConfigValidation } from '../src/adapter/dsh/config.ts';
import { alpha4Coverage } from '../src/adapter/dsh/reviewed-coverage.ts';
import { assertReviewedReadiness, installReviewedReadiness, needsReviewedReadiness } from '../src/adapter/dsh/reviewed-readiness.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';

const selection = (provider: string) => ({ provider, model: 'example' });
const reviewed = (provider = 'api') => ({ mode: 'required', priority: 'balanced', reviewer: { ...selection(provider), allowScenarioData: true } } as const);
const enabled = { ...createDefaultRoutingConfig(), reviewed: reviewed() };
const automatic = { ...enabled, reviewed: { ...enabled.reviewed, useAutomaticPool: true as const } };

it('checks transitions affecting reviewed routes, not unrelated edits or recovery', () => {
  assert.equal(needsReviewedReadiness(undefined, createDefaultRoutingConfig()), false);
  assert.equal(needsReviewedReadiness(createDefaultRoutingConfig(), enabled), true);
  assert.equal(needsReviewedReadiness(enabled, automatic), true);
  assert.equal(needsReviewedReadiness(automatic, enabled), false);
  assert.equal(needsReviewedReadiness(automatic, createDefaultRoutingConfig()), false);
  const one = { ...automatic, candidatePool: [{...selection('child'), effort:'high'}] };
  const all = { ...automatic, candidatePool: [selection('child')] };
  assert.equal(needsReviewedReadiness(one, all), true); // Exact effort -> any qualified effort.
  assert.equal(needsReviewedReadiness(all, automatic), true); // Restore unrestricted research pool.
  const fixedOnly = { ...enabled, defaultTarget: { mode: 'explicit' as const, ...selection('fixed') } };
  assert.equal(needsReviewedReadiness({ ...fixedOnly, candidatePool: [] }, fixedOnly), false);
  assert.equal(needsReviewedReadiness(all, one), false);
  assert.equal(needsReviewedReadiness(one, { ...one, candidatePool: [] }), false);
  assert.equal(needsReviewedReadiness(createDefaultRoutingConfig(), { ...createDefaultRoutingConfig(), candidatePool: all.candidatePool }), false);
  assert.equal(needsReviewedReadiness(enabled, { ...enabled, historyLimit: 17 }), false);
  assert.equal(needsReviewedReadiness(automatic, { ...enabled, reviewed: reviewed('new-reviewer') }), true);
  assert.equal(needsReviewedReadiness(enabled, { ...enabled, defaultTarget: { mode: 'explicit', ...selection('child') } }), true);
});

function fixture(adapter: object) {
  const adapters = new Map<string, object>([['api', adapter]]);
  const root = (id: string, child = false) => ({ status: 'idle', session: { header: child ? { origin: 'subagent' } : {} }, model: { current: () => selection(id) } });
  const agents = [root('api')];
  const state = { defaultSelection: selection('api'), executor: new NativeToolRegistry() as object };
  const llm = {
    listProviders: () => [...adapters.keys()].map(id => ({ id, name: 'Compatible API adapter' })),
    registration: (id: string) => ({ adapter: adapters.get(id) }),
    listModels() { assert.fail('pre-save transport checks must not call upstream discovery'); },
  };
  const ctx = { llm, agents: { list: () => agents }, tools: { selectRoot: () => state.executor },
    get: (key: string) => key === 'agentDefaultModel' ? { currentSelection: () => state.defaultSelection } : undefined } as unknown as Context;
  return { state, adapters, agents, root, ctx };
}

it('rejects unregistered defaults/reviewers and uncovers mislabeled unknown transports without model I/O', () => {
  const h = fixture({});
  h.state.defaultSelection = selection('gone');
  assert.throws(() => assertReviewedReadiness(h.ctx, reviewed()), /default is unknown or unregistered/);
  h.state.defaultSelection = selection('api');
  assert.throws(() => assertReviewedReadiness(h.ctx, reviewed('gone')), /reviewer provider is not registered/);
  assert.throws(() => assertReviewedReadiness(h.ctx, reviewed()), /not a verified/);
});

// The package is optional in a plugin-only checkout; a released alpha.4 DSH installation
// (or its first-party optional adapter installed locally) enables the real transport tests.
const local = createRequire(import.meta.url);
const anchor = process.env.DSH_INSTALL_DIR;
const sources = anchor ? [createRequire(join(anchor, 'package.json'))] : [local];
function makeApiFixture(): object | undefined {
  for (const req of sources) {
    const pkg = '@deepseek-ai/dsh-llm-pi-ai';
    let manifest;
    try { manifest = req.resolve(`${pkg}/package.json`); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error;
      continue;
    }
    if (req(manifest).version !== '0.2.3-alpha.4') continue;
    const { PiAiAdapter } = req(pkg);
    return new PiAiAdapter({ profiles() { assert.fail('no profile resolution should run'); } });
  }
  return undefined;
}
const api = makeApiFixture();
if (anchor) assert.ok(api, 'The specified Host must supply its alpha.4 Pi adapter');
const missing = api === undefined ? 'requires the optional first-party alpha.4 Pi adapter; set DSH_INSTALL_DIR to test the deployed runtime' : false;

it('admits a real API default, reviewer and native root, with a child-only subscription route', { skip: missing }, () => {
  const h = fixture(api!);
  assert.doesNotThrow(() => assertReviewedReadiness(h.ctx, reviewed()));
  h.adapters.set('openai-codex', {});
  h.agents.push(h.root('openai-codex', true));
  assert.doesNotThrow(() => assertReviewedReadiness(h.ctx, reviewed()));
  assert.throws(() => assertReviewedReadiness(h.ctx, reviewed('openai-codex')), /not a verified/);
  h.state.defaultSelection = selection('openai-codex');
  assert.throws(() => assertReviewedReadiness(h.ctx, reviewed()), /not a verified/);
  h.state.defaultSelection = selection('api');
  h.agents.push(h.root('openai-codex'));
  assert.throws(() => assertReviewedReadiness(h.ctx, reviewed()), /not a verified/);
});

it('rejects mixed or unverifiable roots, including unknown active adapters hidden from GUI groups', { skip: missing }, () => {
  const h = fixture(api!);
  h.adapters.set('antigravity-acp', {});
  assert.throws(() => assertReviewedReadiness(h.ctx, reviewed()), /not a verified/);
  h.adapters.delete('antigravity-acp');
  h.adapters.set('unfamiliar-route', {});
  assert.throws(() => assertReviewedReadiness(h.ctx, reviewed()), /not a verified/);
  h.adapters.delete('unfamiliar-route');
  h.agents[0]!.status = 'running';
  assert.throws(() => assertReviewedReadiness(h.ctx, reviewed()), /not idle/);
  h.agents[0]!.status = 'idle';
  h.state.executor = {};
  assert.throws(() => assertReviewedReadiness(h.ctx, reviewed()), /native tool registry/);
});

it('keeps an unattested subscription registration child-only regardless of its apparent API class', { skip: missing }, () => {
  const h = fixture(api!);
  const coverage = alpha4Coverage(h.ctx);
  for (const candidate of [api!, new Proxy(api!, {})]) {
    h.state.defaultSelection = selection('api');
    h.adapters.set('openai-codex', candidate);
    assert.doesNotThrow(() => assertReviewedReadiness(h.ctx, reviewed()));
    assert.throws(() => assertReviewedReadiness(h.ctx, reviewed('openai-codex')), /reviewer.*no owner attestation/);
    assert.throws(() => coverage.assertReviewer('openai-codex'), /reviewer.*no owner attestation/);
    h.state.defaultSelection = selection('openai-codex');
    assert.throws(() => assertReviewedReadiness(h.ctx, reviewed()), /not a verified parent transport/);
    assert.throws(() => coverage.assertCaller(h.agents[0]!, 'openai-codex'), /not a verified parent transport/);
  }
});

it('requires a direct live API instance in both roles, not a decorated adapter under another id', { skip: missing }, () => {
  const h = fixture(api!);
  const coverage = alpha4Coverage(h.ctx);
  const former = h.adapters.get('api')!;
  coverage.assertParentTransport('api');
  coverage.assertReviewer('api');
  h.adapters.set('api', new Proxy(former, {}));
  assert.throws(() => coverage.assertParentTransport('api'), /not a verified/);
  assert.throws(() => coverage.assertReviewer('api'), /not a verified/);
  h.adapters.set('api', former);
  assert.doesNotThrow(() => coverage.assertReviewer('api'));
});

it('native Settings refuses an unsafe activation before writing, preserves CAS, and can recover an old mixed profile', async t => {
  const root = await mkdtemp(join(tmpdir(), 'team-router-readiness-'));
  const dir = join(root, 'profile'), home = join(root, 'home');
  const patchPath = join(dir, 'cordis.patch.yml'), base = join(root, 'cordis.yml');
  const ns = 'router-readiness-fixture';
  const profile = { name: ns, dir, home, patchPath, cwd: root, installAnchor: fileURLToPath(new URL('../package.json', import.meta.url)), startedBundles: [], overlayPaths: [], telemetryDisabledEnv: '1' };
  let ctx: Context | undefined;
  t.after(async () => {
    await ctx?.fiber.dispose();
    assert.ok(root.startsWith(join(tmpdir(), 'team-router-readiness-')));
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([mkdir(dir), mkdir(home)]);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: ns, private: true, type: 'module', dsh: { profile: { bundles: [] } } }));
  await writeFile(base, '[]\n');
  await writeFile(patchPath, JSON.stringify([{ insert: [{ id: ns, name: 'cordis:router-readiness-fixture', config: { routing: automatic } }] }]));
  const h = fixture({});
  ctx = await boot(ns, base, readProfilePatches('test', profile), async owner => {
    owner.provide('profileContext', profile);
    owner.provide('llm', h.ctx.llm);
    owner.provide('agents', h.ctx.agents);
    owner.provide('agentDefaultModel', h.ctx.get('agentDefaultModel'));
    owner.loader.builtins[ns] = { name: ns, Config, inject: ['llm', 'agents'], apply(c: Context) { installConfigValidation(c); installReviewedReadiness(c); } };
    await owner.plugin(ConfigEditor);
    await owner.plugin(SettingsForms);
  });
  const descriptor = () => ctx!.settings.describe().find(row => row.ns === ns)!;
  const save = (value: unknown) => ctx!.settings.mutate(ns, [{ op: 'set', path: ['routing'], value }], descriptor().revision);
  assert.ok(descriptor(), 'initial unsafe enabled installation must keep its settings entry');
  await save(enabled); // Roll back the automatic pool, even with an unverified adapter.
  await save(createDefaultRoutingConfig()); // Full restoration is not subject to compatibility checks.
  const dormant = {...createDefaultRoutingConfig(),candidatePool:[{provider:'api',model:'unknown',effort:'high'}]};
  await save(dormant);
  assert.deepEqual(descriptor().value.routing, dormant);
  assert.match(await readFile(patchPath,'utf8'), /candidatePool/);
  const managed = {...dormant, smart:{mode:'best-effort', reviewer:{provider:'api',model:'judge',allowScenarioData:true}}};
  h.adapters.set('antigravity-acp',{});
  await assert.rejects(save({...dormant, smart:{mode:'best-effort'}}), /reviewer model is required/);
  await assert.rejects(save({...managed,smart:{...managed.smart,reviewer:{provider:'antigravity-acp',model:'judge',allowScenarioData:true}}}),/not a verified/);
  if (api) {
    h.adapters.set('api',api);
    await save(managed); // No whole-profile transport or idle-root gate in best-effort mode when reviewer is verified.
    assert.deepEqual(descriptor().value.routing.smart,managed.smart);
    await save(dormant); // Turning off smart routing always succeeds without repairing anything.
    h.adapters.set('api',{});
  }
  h.adapters.delete('antigravity-acp');
  const descriptorBefore = descriptor(), bytesBefore = await readFile(patchPath);
  await assert.rejects(save({...dormant,candidatePool:[...dormant.candidatePool,...dormant.candidatePool]}), /duplicate candidate/);
  await assert.rejects(save(automatic), /not a verified/);
  assert.deepEqual(await readFile(patchPath), bytesBefore);
  // alpha.4 allocates fresh Schemastery node ids on describe(); compare the persisted
  // layers, effective runtime form and CAS revision, not transient schema references.
  const unchanged = descriptor();
  assert.equal(unchanged.revision, descriptorBefore.revision);
  assert.deepEqual(unchanged.value, descriptorBefore.value);
  assert.deepEqual(unchanged.user, descriptorBefore.user);
  assert.deepEqual(unchanged.base, descriptorBefore.base);
  if (api) {
    h.adapters.set('api', api);
    h.adapters.set('openai-codex', {});
    h.agents.length = 0;
    await save(automatic);
    assert.equal(descriptor().value.routing.reviewed.useAutomaticPool, true);
  }
});

it('boots a pre-upgrade smart config without a reviewer for recovery, then requires a reviewer or disable on save', async t => {
  const root = await mkdtemp(join(tmpdir(), 'team-router-smart-recovery-'));
  const dir = join(root, 'profile'), home = join(root, 'home');
  const patchPath = join(dir, 'cordis.patch.yml'), base = join(root, 'cordis.yml');
  const ns = 'router-smart-recovery-fixture';
  const profile = { name: ns, dir, home, patchPath, cwd: root, installAnchor: fileURLToPath(new URL('../package.json', import.meta.url)), startedBundles: [], overlayPaths: [], telemetryDisabledEnv: '1' };
  const legacySmart = { ...createDefaultRoutingConfig(), candidatePool: [{ provider: 'api', model: 'child' }], smart: { mode: 'best-effort' as const } };
  let ctx: Context | undefined;
  t.after(async () => {
    await ctx?.fiber.dispose();
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([mkdir(dir), mkdir(home)]);
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: ns, private: true, type: 'module', dsh: { profile: { bundles: [] } } }));
  await writeFile(base, '[]\n');
  await writeFile(patchPath, JSON.stringify([{ insert: [{ id: ns, name: `cordis:${ns}`, config: { routing: legacySmart } }] }]));
  const h = fixture({});
  ctx = await boot(ns, base, readProfilePatches('test', profile), async owner => {
    owner.provide('profileContext', profile);
    owner.provide('llm', h.ctx.llm);
    owner.provide('agents', h.ctx.agents);
    owner.provide('agentDefaultModel', h.ctx.get('agentDefaultModel'));
    owner.loader.builtins[ns] = { name: ns, Config, inject: ['llm', 'agents'], apply(c: Context) { installConfigValidation(c); installReviewedReadiness(c); } };
    await owner.plugin(ConfigEditor);
    await owner.plugin(SettingsForms);
  });
  const descriptor = () => ctx!.settings.describe().find(row => row.ns === ns)!;
  const save = (value: unknown) => ctx!.settings.mutate(ns, [{ op: 'set', path: ['routing'], value }], descriptor().revision);
  assert.ok(descriptor(), 'legacy smart config without reviewer must still mount Settings for recovery');
  assert.deepEqual(descriptor().value.routing.smart, { mode: 'best-effort' });
  await assert.rejects(save({ ...legacySmart, historyLimit: 50 }), /reviewer model is required/);
  await save({ ...createDefaultRoutingConfig(), candidatePool: legacySmart.candidatePool });
  assert.equal(descriptor().value.routing.smart, undefined);
});
