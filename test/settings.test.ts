import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import type { TestContext } from 'node:test';
import type { Context } from '@deepseek-ai/cordis';
import { boot, readProfilePatches } from '@deepseek-ai/dsh-app-boot';
import type { ProfileContext } from '@deepseek-ai/dsh-app-boot';
import { ConfigEditor } from '@deepseek-ai/dsh-config-editor';
import { SettingsConflictError, SettingsForms } from '@deepseek-ai/dsh-settings';
import { Config, installConfigValidation, readRoutingConfig } from '../src/adapter/dsh/config.ts';
import { resolveRoutingConfig, createDefaultRoutingConfig, type ParsedRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig, selectLocalAgentTarget, type LocalAgentStatus } from '../src/core/local-agents.ts';
import { RoutingEditor, type RoutingFormValue } from '../src/ui/routing-editor.ts';
import { en, zh } from '../src/ui/settings-copy.ts';
import { NativeHarness, customCategory, explicitTarget } from './helpers.ts';

const namespace = 'octopus-routing-test';
/** Real native Loader entry, with production Config and the same pre-save validation. */
const probe = {
  name: namespace, Config,
  apply(ctx: Context, config: Config) {
    readRoutingConfig(config);
    installConfigValidation(ctx);
  },
};

/** All persistence goes through native ConfigEditor into a disposable profile. */
async function settingsFixture(t: TestContext, inheritFromBase = false) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-octopus-settings-'));
  const dir = join(root, 'profile');
  const home = join(root, 'home');
  const basePath = join(root, 'cordis.yml');
  const patchPath = join(dir, 'cordis.patch.yml');
  const stateDir = join(root, 'router-state');
  const staticValue = { untouched: 'preserve unknown static configuration' };
  const profile: ProfileContext = {
    name: 'octopus-settings-test', dir, home, patchPath,
    installAnchor: fileURLToPath(new URL('../package.json', import.meta.url)),
    cwd: root, startedBundles: [], overlayPaths: [], telemetryDisabledEnv: '1',
  };
  let current: Context | undefined;
  const stop = async () => { await current?.fiber.dispose(); current = undefined; };
  t.after(async () => {
    await stop();
    assert.ok(root.startsWith(join(tmpdir(), 'dsh-octopus-settings-')));
    await rm(root, { recursive: true, force: true });
  });
  await mkdir(dir);
  await mkdir(home);
  await writeFile(join(dir, 'package.json'), JSON.stringify({
    name: 'octopus-settings-test-profile', private: true, type: 'module',
    dsh: { profile: { bundles: inheritFromBase ? ['settings-test-base'] : [] } },
  }));
  const inherited = createDefaultRoutingConfig();
  inherited.defaultTarget = explicitTarget('fast');
  const initial = [{ insert: [{
    id: namespace, name: 'cordis:router-routing-test',
    config: { stateDir, unknownStatic: staticValue, ...(inheritFromBase ? { routing: inherited } : {}) },
  }] }];
  if (inheritFromBase) {
    // A lower-layer default must come from an actual bundle layer.
    const bundleDir = join(dir, 'node_modules', 'settings-test-base');
    await mkdir(bundleDir, { recursive: true });
    await writeFile(join(bundleDir, 'package.json'), JSON.stringify({
      name: 'settings-test-base', version: '1.0.0', private: true, dsh: { bundle: { patch: './cordis.patch.yml' } },
    }));
    await writeFile(join(bundleDir, 'cordis.patch.yml'), JSON.stringify(initial, null, 2) + '\n');
  }
  await writeFile(basePath, '[]\n');
  await writeFile(patchPath, '# Preserve this profile comment.\n' + JSON.stringify(inheritFromBase ? [] : initial, null, 2) + '\n');

  const start = async () => {
    assert.equal(current, undefined);
    current = await boot('octopus-settings-test', basePath, readProfilePatches('test', profile), async (ctx) => {
      ctx.provide('profileContext', profile);
      ctx.loader.builtins['router-routing-test'] = probe;
      await ctx.plugin(ConfigEditor);
      await ctx.plugin(SettingsForms);
    });
    assert.ok(current.settings.describe().find(row => row.ns === namespace), 'Settings discovers the native Loader entry');
  };
  const ctx = () => { assert.ok(current); return current; };
  const entry = () => {
    const result = ctx().configEditor.entries().find(row => row.options.id === namespace);
    assert.ok(result?.fiber);
    return result;
  };
  const descriptor = () => {
    const result = ctx().settings.describe().find(row => row.ns === namespace);
    assert.ok(result);
    return result;
  };
  const live = () => entry().fiber!.effectiveConfig as Config;
  const save = (value: unknown, revision = descriptor().revision) => ctx().settings.mutate(namespace, [{ op: 'set', path: ['routing'], value }], revision);
  const editor = () => new RoutingEditor({
    getSnapshot() {
      const { value, revision } = descriptor();
      return { status: 'ready', value: value as RoutingFormValue, revision, writable: true };
    },
    subscribe: () => () => {},
    async mutate(ops, revision) {
      assert.deepEqual(ops.map(op => [op.op, op.path]), [['set', ['routing']]]);
      await save(ops[0]!.value, revision);
      return true;
    },
  });
  await start();
  return { ctx, entry, descriptor, live, save, editor, start, stop, patchPath, stateDir, staticValue, inherited };
}

it('explains the two session modes and optional guidance in both locales', () => {
  assert.match(en.standardModeNote, /on request/);
  assert.match(en.coordinatorModeNote, /review.*Host shell.*Git.*No code edits.*Plan mode disables shell/);
  assert.match(zh.standardModeNote, /只在你要求时派单/);
  assert.match(zh.coordinatorModeNote, /验收.*宿主 Shell.*Git.*禁止借此改代码.*计划模式下禁用 Shell/);
  assert.match(zh.presetScope, /立即保存.*不影响已有会话/);
  assert.match(en.presetScope, /immediately.*Existing sessions stay unchanged/);
  assert.match(en.guidanceHint, /responsibilities remain unchanged/);
  assert.match(zh.guidanceHint, /不影响总控职责/);
});

describe('native V3 Settings persistence and CAS', { concurrency: false, timeout: 30_000 }, () => {
  it('persists a paused legacy rule only on an explicit save and preserves unrelated local settings', async t => {
    const h = await settingsFixture(t);
    const original = {
      version: 3,
      reviewed: { mode: 'required', priority: 'quality', reviewer: { provider: 'offline', model: 'review', allowScenarioData: true } },
      preference: 'cost', candidatePool: [],
      scenarioRoutes: { writing: { primary: { channel: 'dsh', provider: 'offline', model: 'fast' } } },
      localAgents: {
        priority: 'local-first', allowWrite: true, writePolicy: 'worktree',
        worktreeAutoCleanDays: 0, worktreeMergeRepairRounds: 0, worktreeSyncUncommitted: false,
        worktreeAutoAgentMerge: true, worktreeCleanupAfterMerge: true, worktreeCheckTimeoutSeconds: 20, worktreeCheckBudgetSeconds: 60,
        agents: { codex: { enabled: false, fastMode: false }, agy: { enabled: true, fastMode: true } },
        exceptions: [{ agent: 'agy', scope: '*', model: 'legacy-model' }],
      },
    };
    await h.save(original);
    const before = await readFile(h.patchPath);
    const editor = h.editor();
    const draft = editor.getSnapshot().draft!;
    assert.equal(draft.localAgents!.writePolicy, 'worktree');
    assert.ok(!Object.hasOwn(draft.localAgents!, 'allowWrite'));
    assert.equal(await editor.save(), false);
    assert.deepEqual(h.live().routing.get(), original);
    assert.deepEqual(await readFile(h.patchPath), before);
    editor.edit({ ...draft, historyLimit: '42' });
    assert.equal(await editor.save(), true);
    const revision = h.descriptor().revision;
    assert.equal(await editor.save(), false);
    assert.equal(h.descriptor().revision, revision);
    editor.dispose();
    await h.stop();
    await h.start();
    const saved = h.live().routing.get();
    assert.equal(saved.smart, undefined);
    assert.deepEqual(saved.scenarioRoutes.writing, { needsLocalTarget: true });
    assert.equal(saved.historyLimit, 42);
    assert.deepEqual(saved.localAgents.agents, original.localAgents.agents);
    assert.deepEqual(saved.localAgents.exceptions, original.localAgents.exceptions);
    assert.equal(saved.localAgents.priority, undefined);
    assert.equal(saved.localAgents.worktreeAutoCleanDays, 0);
    for (const key of ['worktreeMergeRepairRounds', 'worktreeAutoAgentMerge', 'worktreeCleanupAfterMerge',
      'worktreeCheckTimeoutSeconds', 'worktreeCheckBudgetSeconds']) assert.ok(!Object.hasOwn(saved.localAgents, key));
    assert.equal(saved.localAgents.worktreeSyncUncommitted, false);
    assert.equal(saved.localAgents.writePolicy, 'worktree');
    assert.doesNotMatch(await readFile(h.patchPath, 'utf8'), /allowWrite|reviewed|reviewer|candidatePool|preference|subagent-model-selection-settings/);
    assert.ok(readRoutingConfig(h.live()).scenarioRoutes?.writing?.needsLocalTarget);
  });

  it('commits routes and behavior together on the same Fiber/ref and persists on reboot', async t => {
    const h = await settingsFixture(t);
    const entry = h.entry(), fiber = entry.fiber!, ref = h.live().routing;
    const descriptor = h.descriptor();
    assert.equal(Object.hasOwn(descriptor.value as object, 'stateDir'), false);
    assert.equal(Object.hasOwn(descriptor.value as object, 'unknownStatic'), false);
    assert.deepEqual(readRoutingConfig(h.live()), createDefaultRoutingConfig());
    const routing = createDefaultRoutingConfig();
    routing.behavior = { guidance: false, delegationMode: 'orchestrator', strict: true };
    routing.builtins = { writing: { enabled: false }, quick: { binding: explicitTarget('fast') } };
    routing.custom = [customCategory('custom-settings')];
    routing.historyLimit = 8;
    await h.save(routing, descriptor.revision);
    assert.equal(h.entry(), entry);
    assert.equal(h.entry().fiber, fiber);
    assert.equal(h.live().routing, ref);
    assert.deepEqual(readRoutingConfig(h.live()), resolveRoutingConfig(routing));
    assert.ok(h.descriptor().revision > descriptor.revision);
    assert.equal(h.live().stateDir, h.stateDir);
    assert.deepEqual(h.live().unknownStatic, h.staticValue);
    assert.match(await readFile(h.patchPath, 'utf8'), /Preserve this profile comment/);
    await h.stop(); await h.start();
    assert.deepEqual(readRoutingConfig(h.live()), resolveRoutingConfig(routing));
    assert.deepEqual(h.live().unknownStatic, h.staticValue);
  });

  it('reopens and edits a saved smart policy without a reviewer', async t => {
    const h = await settingsFixture(t);
    const routing: ParsedRoutingConfig = createDefaultRoutingConfig();
    routing.candidatePool = [{ provider: 'api', model: 'child' }];
    routing.smart = { mode: 'best-effort' };
    await h.save(routing);
    await h.stop();
    await h.start();
    assert.equal(readRoutingConfig(h.live()).smart, undefined);
    await h.save({ ...routing, historyLimit: 50 });
    assert.equal(readRoutingConfig(h.live()).historyLimit, 50);
    await h.save(createDefaultRoutingConfig());
    assert.equal(readRoutingConfig(h.live()).smart, undefined);
  });

  it('loads legacy OpenCode write flags without carrying them into a new settings revision', async t => {
    const h = await settingsFixture(t);
    const localAgents = createDefaultLocalAgentsConfig();
    localAgents.writePolicy = 'worktree';
    localAgents.agents.opencode = { enabled: true, autoParticipate: true };
    const legacy = structuredClone(localAgents);
    Object.assign(legacy.agents.opencode!, { nativeWrite: false, directWrite: true });
    await h.save({ ...createDefaultRoutingConfig(), localAgents: legacy });
    assert.deepEqual(readRoutingConfig(h.live()).localAgents, localAgents);
    const editor = h.editor();
    const draft = editor.getSnapshot().draft!;
    assert.deepEqual(draft.localAgents, localAgents);
    editor.edit({ ...draft, localAgents: { ...localAgents, writePolicy: 'read-only' } });
    assert.equal(await editor.save(), true);
    editor.dispose();
    assert.doesNotMatch(await readFile(h.patchPath, 'utf8'), /nativeWrite|directWrite/);
    assert.equal(readRoutingConfig(h.live()).localAgents!.writePolicy, 'read-only');
  });

  it('saves session storage and linked cleanup through the native form and restores them on restart', async t => {
    const h = await settingsFixture(t);
    const editor = h.editor();
    const localAgents = {
      ...createDefaultLocalAgentsConfig(),
      codexSessionStorage: 'shared' as const,
      opencodeSessionStorage: 'shared' as const,
      codexInheritHostConfig: false,
      codexAutoArchive: false,
      nativeCleanupOnForget: 'none' as const,
      codexTitlePrefix: '',
    };
    editor.edit({ ...editor.getSnapshot().draft!, localAgents });
    assert.deepEqual(editor.getSnapshot().dirtySections, ['agents']);
    assert.ok(await editor.save());
    editor.dispose();
    assert.deepEqual(readRoutingConfig(h.live()).localAgents, localAgents);
    await h.stop();
    await h.start();
    const reopened = h.editor();
    assert.deepEqual(reopened.getSnapshot().draft?.localAgents, localAgents);
    assert.equal(reopened.getSnapshot().dirty, false);
    reopened.dispose();
  });

  it('separates participation, global write policy and enablement across native save and reload', async t => {
    const h = await settingsFixture(t);
    const localAgents = createDefaultLocalAgentsConfig();
    localAgents.agents.opencode = {enabled:true,command:'/fixture/opencode'};
    localAgents.agents.codex.fastMode = true;
    await h.save({...createDefaultRoutingConfig(),localAgents});
    const editor = h.editor();
    const edit = () => editor.edit({...editor.getSnapshot().draft!,localAgents});
    for (const id of ['codex','agy','opencode'] as const) {
      const entry = localAgents.agents[id]!;
      entry.autoParticipate = id === 'opencode';
      edit();
      assert.deepEqual(editor.getSnapshot().dirtySections,['routing']);
      entry.autoParticipate = id !== 'opencode';
      edit();
      assert.equal(editor.getSnapshot().dirty,false);
      assert.equal(editor.getSnapshot().draft!.localAgents!.agents[id]!.autoParticipate,undefined);
    }
    localAgents.agents.codex.autoParticipate = false;
    localAgents.agents.agy.autoParticipate = false;
    localAgents.agents.opencode.autoParticipate = true;
    edit();
    assert.equal(await editor.save(),true);
    localAgents.writePolicy = 'read-only';
    edit();
    assert.deepEqual(editor.getSnapshot().dirtySections,['basics']);
    assert.equal(await editor.save(),true);
    assert.deepEqual(readRoutingConfig(h.live()).localAgents!.agents.opencode,localAgents.agents.opencode);
    editor.dispose();
    await h.stop(); await h.start();
    assert.deepEqual(readRoutingConfig(h.live()).localAgents,localAgents);
    const reopened = h.editor();
    const draft = reopened.getSnapshot().draft!;
    assert.deepEqual(draft.localAgents,localAgents);
    const next = structuredClone(draft.localAgents!);
    next.writePolicy = 'worktree';
    reopened.edit({...draft,localAgents:next});
    assert.deepEqual(reopened.getSnapshot().dirtySections,['basics']);
    assert.equal(await reopened.save(),true);
    assert.deepEqual(readRoutingConfig(h.live()).localAgents,next);
    reopened.dispose();
  });

  it('saves full OpenCode model identifiers, reboots, and selects the reloaded scenario', async t => {
    const h = await settingsFixture(t);
    const editor = h.editor();
    const localAgents = createDefaultLocalAgentsConfig();
    localAgents.agents.opencode = { enabled: true };
    editor.edit({ ...editor.getSnapshot().draft!, localAgents });
    const id = `${'p'.repeat(48)}/${'a'.repeat(70)}/org/${'b'.repeat(53)}`;
    assert.equal(id.length, 177);
    const accountId = 'oc-' + '1'.repeat(32);
    const primary = { channel: 'local', agent: 'opencode', model: id, accountId } as const;
    const fallback = { channel: 'local', agent: 'opencode', model: 'opencode/' + 'm'.repeat(120) } as const;
    editor.setScenarioRule('engineering', { primary, fallback });
    assert.equal(await editor.save(), true, JSON.stringify(editor.getSnapshot().error));
    editor.dispose();
    assert.ok((await readFile(h.patchPath, 'utf8')).includes(id));
    await h.stop(); await h.start();
    const reopened = h.editor();
    const scenarioRoutes = reopened.getSnapshot().draft!.scenarioRoutes!;
    assert.deepEqual(scenarioRoutes, { engineering: { primary, fallback } });
    const status: LocalAgentStatus = { id: 'opencode', label: 'OpenCode', enabled: true, available: true, version: '2.5.1', probedAt: Date.now(),
      models: [{ id, label: 'Fixture', efforts: [], openCode: { origin: 'local', anonymous: false, price: 'unknown' } }],
      accounts: [{ accountId, origin: 'local', explicitOnly: true, modelsComplete: true, models: [id] }] };
    const result = selectLocalAgentTarget(readRoutingConfig(h.live()).localAgents!, [status], { category: 'deep', scenarioRoutes,
      scenario: { workload: 'general', depth: 'routine', image: false, focus: 'none', minContextTokens: 0 } });
    assert.deepEqual([result.selectionMode, result.cliModel, result.accountId], ['scenario-primary', id, accountId]);
    reopened.dispose();
  });

  it('rejects stale revisions and invalid V3 before changing disk or live routing', async t => {
    const h = await settingsFixture(t);
    const oldRevision = h.descriptor().revision;
    const routing = createDefaultRoutingConfig(); routing.historyLimit = 8;
    await h.save(routing, oldRevision);
    const { revision } = h.descriptor();
    const ref = h.live().routing;
    const bytes = await readFile(h.patchPath);
    await assert.rejects(h.save(createDefaultRoutingConfig(), oldRevision), (error: unknown) => error instanceof SettingsConflictError
      && error.code === 'SETTINGS_CONFLICT' && error.expected === oldRevision && error.actual === revision);
    for (const invalid of [null, { ...routing, version: 2 }, { ...routing, builtins: { 'deep-high': {} } },
      { ...routing, custom: [customCategory('custom-dupe'), customCategory('custom-dupe')] },
      { ...routing, custom: [customCategory('custom-invalid', { purpose: '\u202edanger' })] }]) {
      await assert.rejects(h.save(invalid, revision));
    }
    assert.deepEqual(await readFile(h.patchPath), bytes);
    assert.equal(h.descriptor().revision, revision);
    assert.equal(h.live().routing, ref);
    assert.deepEqual(readRoutingConfig(h.live()), resolveRoutingConfig(routing));
  });

  it('can override and then restore layered routing without a null or migration sentinel', async t => {
    const h = await settingsFixture(t, true);
    assert.deepEqual(readRoutingConfig(h.live()), resolveRoutingConfig(h.inherited));
    const routing = createDefaultRoutingConfig();
    routing.behavior.guidance = false;
    await h.save(routing);
    assert.deepEqual(readRoutingConfig(h.live()), resolveRoutingConfig(routing));
    await h.stop(); await h.start();
    assert.deepEqual(readRoutingConfig(h.live()), resolveRoutingConfig(routing));
    await h.ctx().settings.mutate(namespace, [{ op: 'unset', path: ['routing'] }], h.descriptor().revision);
    assert.deepEqual(readRoutingConfig(h.live()), resolveRoutingConfig(h.inherited));
  });

  it('preserves static fields during form replacement and refuses writes to stateDir', async t => {
    const h = await settingsFixture(t);
    const fiber = h.entry().fiber!;
    const routing = createDefaultRoutingConfig(); routing.defaultTarget = explicitTarget('review');
    await h.ctx().settings.replace(namespace, { routing }, h.descriptor().revision);
    assert.equal(h.entry().fiber, fiber);
    assert.deepEqual(readRoutingConfig(h.live()), resolveRoutingConfig(routing));
    assert.equal(h.live().stateDir, h.stateDir);
    assert.deepEqual(h.live().unknownStatic, h.staticValue);
    assert.equal(h.entry().options.config.stateDir, h.stateDir);
    assert.deepEqual(h.entry().options.config.unknownStatic, h.staticValue);
    const bytes = await readFile(h.patchPath);
    await assert.rejects(h.ctx().settings.mutate(namespace, [{ op: 'set', path: ['stateDir'], value: '/not-allowed' }], h.descriptor().revision), /not volatile/);
    assert.deepEqual(await readFile(h.patchPath), bytes);
  });
});
