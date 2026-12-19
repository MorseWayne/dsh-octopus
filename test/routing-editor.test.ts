import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUILTIN_IDS, CLASSIC7_IDS, CUSTOM_CATEGORY_TEMPLATES, MAX_CUSTOM_CATEGORIES } from '../src/core/categories.ts';
import { Config, readRoutingConfig, readRoutingSettings } from '../src/adapter/dsh/config.ts';
import { scenarioRule } from '../src/core/scenario-routing.ts';
import { createDefaultRoutingConfig, routingConfigFingerprint, type ParsedRoutingConfig } from '../src/core/routing-policy.ts';
import {
  RoutingEditor, routingConfigMutations, routingConfigToDraft, routingDraftIssue, routingDraftToConfig, routingFormConfig,
} from '../src/ui/routing-editor.ts';
import type { RoutingForm, RoutingFormSnapshot, RoutingFormValue, RoutingMutation } from '../src/ui/routing-editor.ts';
import { createDefaultHostCapabilitiesConfig } from '../src/core/host-tool-policy.ts';
import { createDefaultLocalAgentsConfig, RETIRED_MERGE_KEYS } from '../src/core/local-agents.ts';

function v3(): RoutingFormValue { return { routing: createDefaultRoutingConfig() }; }

class FakeForm implements RoutingForm {
  state: RoutingFormSnapshot;
  listeners = new Set<() => void>();
  writes: Array<{ ops: readonly RoutingMutation[]; revision: number | undefined }> = [];
  reject = false;
  transportError = false;
  pending: (() => void) | undefined;
  delay = false;
  constructor(value: RoutingFormValue = v3()) {
    this.state = { status: 'ready', value, revision: 1, writable: true };
  }
  getSnapshot(): RoutingFormSnapshot { return this.state; }
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  push(value: RoutingFormValue, revision = (this.state.revision ?? 0) + 1): void {
    this.state = { ...this.state, value, revision };
    for (const listener of this.listeners) listener();
  }
  async mutate(ops: readonly RoutingMutation[], revision?: number): Promise<boolean> {
    this.writes.push({ ops: structuredClone(ops), revision });
    if (this.delay) await new Promise<void>(resolve => { this.pending = resolve; });
    if (this.transportError) throw new Error('network failed');
    if (this.reject || revision !== this.state.revision) return false;
    const next: RoutingFormValue = { ...this.state.value };
    for (const op of ops) {
      assert.equal(op.op, 'set');
      assert.deepEqual(op.path, ['routing']);
      next.routing = op.value;
    }
    this.push(next);
    return true;
  }
}

function editHistory(editor: RoutingEditor, value = '42'): void {
  editor.edit({ ...editor.getSnapshot().draft!, historyLimit: value });
}

it('migrates legacy smart settings with only the Octopus routing form', async () => {
  const initial: ParsedRoutingConfig = createDefaultRoutingConfig();
  initial.smart = { mode: 'best-effort' };
  initial.preference = 'cost';
  initial.candidatePool = [{ provider: 'retired', model: 'old' }];
  initial.builtins.deep = { binding: { mode: 'explicit', provider: 'openai', model: 'gpt-5-mini' } };
  const form = new FakeForm({ routing: initial });
  const editor = new RoutingEditor(form);
  editor.edit({ ...editor.getSnapshot().draft!, scenarioRoutes: { engineering: {
    primary: { channel: 'local', agent: 'codex', model: 'gpt-6.2-astra' },
    fallback: { channel: 'dsh', provider: 'api', model: 'ready' },
  } } });
  assert.equal(await editor.save(), true);
  assert.equal(form.writes.length, 1);
  assert.deepEqual(form.writes[0]!.ops.map(op => ({ op: op.op, path: op.path })), [{ op: 'set', path: ['routing'] }]);
  const saved = form.state.value!.routing!;
  assert.equal(saved.smart, undefined);
  assert.equal(saved.candidatePool, undefined);
  assert.equal(saved.preference, undefined);
  assert.equal(saved.builtins.deep, undefined);
  assert.equal(saved.scenarioRoutes?.engineering?.fallback, undefined);
  editor.dispose();
});

describe('V3 routing form and draft helpers', () => {
  it('renders all 13 built-ins enabled by default and produces normalized V3 config', () => {
    const draft = routingConfigToDraft(createDefaultRoutingConfig());
    assert.deepEqual(Object.keys(draft.builtins), BUILTIN_IDS);
    assert.ok(BUILTIN_IDS.every(id => draft.builtins[id].enabled));
    assert.deepEqual(draft.custom, []);
    assert.equal(draft.historyLimit, '100');
    assert.equal(routingDraftIssue(draft), undefined);
    const config = routingDraftToConfig(draft);
    assert.equal(config.version, 3);
    assert.deepEqual(config, createDefaultRoutingConfig());
    const old = { ...config, builtins: {} };
    assert.equal(routingConfigToDraft(old).builtins.scout.enabled, false);
    assert.deepEqual(routingDraftToConfig(routingConfigToDraft(old)), old);
  });

  it('uses factory default when routing is omitted, and rejects null or non-V3 configs', () => {
    const def = routingFormConfig({});
    assert.equal(def.version, 3);
    assert.equal(def.defaultTarget.mode, 'inherit');
    assert.throws(() => routingFormConfig({ routing: null }), TypeError);
    assert.throws(() => routingFormConfig({ routing: { version: 2 } as never }), TypeError);
  });

  it('emits only one routing set mutation', () => {
    const source = createDefaultRoutingConfig();
    const writes = routingConfigMutations(source);
    assert.deepEqual(writes.map(write => ({ op: write.op, path: write.path })), [{ op: 'set', path: ['routing'] }]);
    assert.notEqual(writes[0]!.value, source);
  });

  it('does zero host grant writes on discard, refused conflict, transport error, and retry, while preserving conflict handling', async () => {
    const config = createDefaultRoutingConfig();
    config.defaultTarget = { mode: 'explicit', provider: 'openai', model: 'gpt-5-mini' };
    const form = new FakeForm({ routing: config });
    const editor = new RoutingEditor(form);

    // Discard never writes form or grants.
    editHistory(editor, '77');
    editor.discard();
    assert.equal(editor.getSnapshot().dirty, false);
    assert.equal(form.writes.length, 0);

    // Refused save and transport failure preserve draft and perform zero grant writes.
    editHistory(editor, '42');
    form.reject = true;
    assert.equal(await editor.save(), false);
    assert.equal(editor.getSnapshot().error?.kind, 'refused');
    assert.equal(editor.getSnapshot().draft?.historyLimit, '42');
    assert.equal(form.writes.length, 1);

    form.reject = false;
    form.transportError = true;
    assert.equal(await editor.save(), false);
    assert.equal(editor.getSnapshot().error?.kind, 'transport');
    assert.equal(editor.getSnapshot().draft?.historyLimit, '42');
    assert.equal(form.writes.length, 2);

    // Retry writes only octopus and zero grants.
    form.transportError = false;
    assert.equal(await editor.save(), true);
    assert.equal(form.state.value!.routing!.historyLimit, 42);
    assert.equal(form.writes.length, 3);
    editor.dispose();
  });
});

describe('RoutingEditor V3 behaviors, presets, custom categories & recommendations', () => {
  it('supports custom category CRUD, template seeding, Chinese slug fallback, ID lock after save, and max 8 limit', async () => {
    const form = new FakeForm();
    const editor = new RoutingEditor(form);

    // Seed from template
    const tpl = CUSTOM_CATEGORY_TEMPLATES[0]!;
    const tplId = editor.addCustomCategory({ id: tpl.suggestedId, name: tpl.zh.name, purpose: tpl.zh.purpose, avoid: tpl.zh.avoid });
    assert.equal(tplId, 'custom-evidence-check');
    let entry = editor.getSnapshot().draft!.custom[0]!;
    assert.equal(entry.persisted, false);
    assert.equal(entry.enabled, true);
    assert.equal(entry.proactive, false);

    // Unpersisted ID can be edited
    editor.updateCustomCategory(tplId!, { id: 'custom-api-check', proactive: true });
    assert.equal(editor.getSnapshot().draft!.custom[0]!.id, 'custom-api-check');

    // Pure Chinese blank name generates valid ASCII slug
    const zhId = editor.addCustomCategory({ name: '安全审计', purpose: '检查权限边界并给出证据' });
    assert.ok(zhId && /^custom-[a-z][a-z0-9-]*$/.test(zhId));

    // Save persists and locks IDs
    assert.equal(await editor.save(), true);
    entry = editor.getSnapshot().draft!.custom[0]!;
    assert.equal(entry.persisted, true);
    editor.updateCustomCategory('custom-api-check', { id: 'custom-renamed', name: '接口核验' });
    assert.equal(editor.getSnapshot().draft!.custom[0]!.id, 'custom-api-check'); // ID locked!
    assert.equal(editor.getSnapshot().draft!.custom[0]!.name, '接口核验'); // Display name updated!

    // Fill up to MAX_CUSTOM_CATEGORIES (8), then verify 9th is refused
    for (let i = editor.getSnapshot().draft!.custom.length; i < MAX_CUSTOM_CATEGORIES; i++) {
      const added = editor.addCustomCategory({ name: `Extra ${i}`, purpose: `Purpose ${i}` });
      assert.ok(added);
    }
    assert.equal(editor.getSnapshot().draft!.custom.length, MAX_CUSTOM_CATEGORIES);
    assert.equal(editor.addCustomCategory({ name: 'Overflow', purpose: 'Too many' }), undefined);

    // Remove works cleanly
    editor.removeCustomCategory('custom-api-check');
    assert.equal(editor.getSnapshot().draft!.custom.length, MAX_CUSTOM_CATEGORIES - 1);
    assert.equal(form.writes.length, 1);
    editor.dispose();
  });

  it('validates custom category IDs, duplicates, and control characters cleanly', async () => {
    const form = new FakeForm();
    const editor = new RoutingEditor(form);
    const id1 = editor.addCustomCategory({ name: 'One', purpose: 'Do one' })!;
    editor.updateCustomCategory(id1, { id: 'bad-prefix' });
    assert.equal(await editor.save(), false);
    assert.deepEqual(editor.getSnapshot().issue, { section: 'bad-prefix', field: 'id', reason: 'customId' });

    editor.updateCustomCategory('bad-prefix', { id: 'custom-dup' });
    const id2 = editor.addCustomCategory({ name: 'Two', purpose: 'Do two' })!;
    editor.updateCustomCategory(id2, { id: 'custom-dup' });
    assert.equal(await editor.save(), false);
    assert.equal(editor.getSnapshot().issue?.reason, 'customDuplicate');

    editor.removeCustomCategory(id2);
    editor.updateCustomCategory('custom-dup', { purpose: 'line1\nline2' });
    assert.equal(await editor.save(), false);
    assert.deepEqual(editor.getSnapshot().issue, { section: 'custom-dup', field: 'purpose', reason: 'text' });
    assert.equal(form.writes.length, 0);
    editor.dispose();
  });

  it('preserves hidden legacy delegation and proactive fields across unrelated saves', async () => {
    const form = new FakeForm();
    const editor = new RoutingEditor(form);
    editor.editBehavior({ delegationMode: 'specialist-first' });
    const id = editor.addCustomCategory({ name: 'Legacy', purpose: 'Check results', proactive: true });
    assert.ok(id);
    assert.equal(await editor.save(), true);
    editor.editBehavior({ guidance: false });
    editor.updateCustomCategory(id, { name: 'Updated' });
    assert.equal(await editor.save(), true);
    assert.equal(form.state.value?.routing?.behavior.delegationMode, 'specialist-first');
    assert.equal(form.state.value?.routing?.behavior.guidance, false);
    assert.equal(form.state.value?.routing?.custom[0]?.proactive, true);
    editor.dispose();
  });

  it('edits behavior atomically in routing and allows behavior-only save without catalog loaded', async () => {
    const config = createDefaultRoutingConfig();
    config.builtins.writing = { binding: { mode: 'explicit', provider: 'openai', model: 'gpt-5-mini' } };
    const form = new FakeForm({ routing: config });
    const editor = new RoutingEditor(form);

    editor.editBehavior({ delegationMode: 'orchestrator', guidance: false });
    assert.equal(editor.getSnapshot().dirty, true);
    assert.equal(await editor.save(), true);
    assert.equal(form.writes.length, 1);
    assert.deepEqual(form.state.value?.routing?.behavior, { guidance: false, delegationMode: 'orchestrator', strict: false });
    assert.equal(editor.getSnapshot().dirty, false);
    assert.equal(editor.getSnapshot().notice, 'saved');
    editor.dispose();
  });

  it('preserves dirty drafts on Host push, rejected saves, and cleans up on dispose', async () => {
    const form = new FakeForm();
    const editor = new RoutingEditor(form);
    editHistory(editor, '77');
    form.push(v3());
    assert.equal(editor.getSnapshot().stale, true);
    assert.equal(await editor.save(), false);
    assert.equal(editor.getSnapshot().error?.kind, 'refused');
    assert.equal(form.writes.length, 0);
    editor.discard();
    assert.equal(editor.getSnapshot().revision, 2);
    assert.equal(editor.getSnapshot().draft?.historyLimit, '100');

    editHistory(editor, '33');
    form.reject = true;
    assert.equal(await editor.save(), false);
    assert.equal(editor.getSnapshot().error?.kind, 'refused');
    assert.equal(editor.getSnapshot().draft?.historyLimit, '33');
    assert.equal(form.writes.length, 1);

    editor.dispose();
    assert.equal(form.listeners.size, 0);
    assert.equal(await editor.save(), false);
  });
});

it('fills only blank scenario groups, preserves compatible effort-only rows, skips incompatible effort without changing it, and ignores rows edited during discovery', async () => {
  const form = new FakeForm();
  const editor = new RoutingEditor(form);
  const primary = { channel: 'local' as const, agent: 'codex', model: 'ready' };
  const compatOnly = { channel: 'local' as const, agent: 'codex', model: 'supports-low' };
  // engineering already has fallback -> whole group must remain untouched; debugging-qa has only compatible effort -> keeps effort and fills primary;
  // writing-creative has only incompatible effort -> skipped without silently dropping effort.
  editor.setScenarioRule('engineering', { effort: 'low', fallback: primary });
  editor.setScenarioRule('debugging-qa', { effort: 'low' });
  editor.setScenarioRule('writing-creative', { effort: 'xhigh' });
  editor.setScenarioRule('architecture', { effort: 'high' });
  const gate = Promise.withResolvers<void>();
  const pending = editor.fillScenarioRoutesDetailed(
    async () => {
      await gate.promise;
      return {
        engineering: { primary },
        'debugging-qa': { primary: compatOnly },
        'writing-creative': { primary: compatOnly },
        architecture: { primary },
        'code-review': { primary },
        'frontend-visual': { primary },
      };
    },
    endpoint => (endpoint?.model === 'supports-low' ? ['low'] : ['low', 'high']),
  );
  editor.setScenarioRule('architecture', { effort: 'medium' });
  editor.setScenarioRule('code-review', { effort: 'low' });
  editor.setScenarioRule('code-review', {});
  gate.resolve();
  const report = await pending;
  assert.equal(report.status, 'filled');
  assert.deepEqual(report.filledIds, ['frontend-visual', 'debugging-qa']);
  assert.deepEqual(report.skippedExistingIds, ['engineering']);
  assert.deepEqual(report.skippedIncompatibleIds, ['writing-creative']);
  const routes = editor.getSnapshot().draft!.scenarioRoutes!;
  assert.deepEqual(routes.engineering, { effort: 'low', fallback: primary });
  assert.deepEqual(routes['debugging-qa'], { primary: compatOnly, effort: 'low' });
  assert.deepEqual(routes['writing-creative'], { effort: 'xhigh' });
  assert.deepEqual(routes.architecture, { effort: 'medium' });
  assert.equal(routes['code-review'], undefined);
  assert.deepEqual(routes['frontend-visual'], { primary });
  assert.equal(form.writes.length, 0);

  // Calling again when remaining blank groups either have no candidate or incompatible effort reports 'incompatible' / 'noEmpty' cleanly.
  const second = await editor.fillScenarioRoutesDetailed(
    async () => ({ engineering: { primary }, 'writing-creative': { primary: compatOnly } }),
    endpoint => (endpoint?.model === 'supports-low' ? ['low'] : []),
  );
  assert.equal(second.status, 'incompatible');
  assert.deepEqual(editor.getSnapshot().draft!.scenarioRoutes!['writing-creative'], { effort: 'xhigh' });
  const noEmpty = await editor.fillScenarioRoutesDetailed(
    async () => ({ engineering: { primary }, 'frontend-visual': { primary } }),
  );
  assert.equal(noEmpty.status, 'noEmpty');
  editor.dispose();
});

it('tracks dirtySections accurately across basics, agents, routing, reverts back to clean, deduplicates concurrent saves, and retains shared draft across unmounts', async () => {
  const form = new FakeForm();
  const editor = new RoutingEditor(form, { suspendWhenUnmounted: true });
  assert.equal(form.listeners.size, 0, 'suspended editor does not leak subscriptions before first mount');

  const releaseA = editor.retain();
  const releaseB = editor.retain();
  assert.equal(form.listeners.size, 1);
  assert.deepEqual(editor.getSnapshot().dirtySections, []);

  // Edit Work style (basics) + Agents & shared tools (agents) + Scenario routing (routing).
  editor.editBehavior({ delegationMode: 'orchestrator' });
  assert.deepEqual(editor.getSnapshot().dirtySections, ['basics']);

  const draftWithHost = editor.getSnapshot().draft!;
  editor.edit({
    ...draftWithHost,
    localAgents: {
      ...createDefaultLocalAgentsConfig(),
      writePolicy: 'read-only',
      hostCapabilities: { ...createDefaultHostCapabilitiesConfig(), enabled: false },
    },
    effortProfile: { preset: 'fast' },
    scenarioRoutes: { engineering: { primary: { channel: 'local', agent: 'codex', model: 'gpt-5-mini' } } },
  });
  assert.deepEqual(editor.getSnapshot().dirtySections, ['basics', 'agents', 'routing']);

  // Revert basics back to saved defaults -> 'basics' disappears while 'agents' and 'routing' stay!
  const mid = editor.getSnapshot().draft!;
  editor.editBehavior({ delegationMode: 'passive' });
  editor.edit({
    ...editor.getSnapshot().draft!,
    effortProfile: { preset: 'balanced' },
    localAgents: { ...mid.localAgents!, writePolicy: 'worktree' },
  });
  assert.deepEqual(editor.getSnapshot().dirtySections, ['agents', 'routing']);

  // Revert agents & routing -> dirty becomes false and sections empty!
  editor.edit({
    ...editor.getSnapshot().draft!,
    localAgents: {
      ...editor.getSnapshot().draft!.localAgents!,
      hostCapabilities: { ...createDefaultHostCapabilitiesConfig(), enabled: true },
    },
  });
  editor.setScenarioRule('engineering', {});
  assert.equal(editor.getSnapshot().dirty, false);
  assert.deepEqual(editor.getSnapshot().dirtySections, []);
  assert.equal(editor.getSnapshot().draft?.localAgents, undefined);
  assert.equal(editor.getSnapshot().draft?.effortProfile, undefined);

  // Re-edit and unmount all views: form subscription detaches cleanly while dirty draft remains in memory!
  editor.editBehavior({ delegationMode: 'orchestrator' });
  releaseA();
  assert.equal(form.listeners.size, 1);
  releaseB();
  assert.equal(form.listeners.size, 0);
  assert.equal(editor.getSnapshot().dirty, true);

  // External revision while unmounted -> re-retaining detects stale while preserving draft!
  form.push({ routing: { ...form.state.value!.routing!, historyLimit: 88 } });
  const releaseC = editor.retain();
  assert.equal(editor.getSnapshot().stale, true);
  assert.equal(editor.getSnapshot().draft?.behavior.delegationMode, 'orchestrator');

  // Explicit reload clears stale and picks up latest baseline; new edit deduplicates concurrent saves.
  editor.discard();
  assert.equal(editor.getSnapshot().stale, false);
  assert.equal(editor.getSnapshot().draft?.historyLimit, '88');
  editor.editBehavior({ delegationMode: 'specialist-first' });
  form.delay = true;
  const p1 = editor.save();
  const p2 = editor.save();
  assert.equal(form.writes.length, 1, 'concurrent saves must deduplicate into a single mutate call');
  form.pending!();
  assert.deepEqual(await Promise.all([p1, p2]), [true, true]);
  assert.equal(editor.getSnapshot().dirty, false);
  assert.equal(form.state.value?.routing?.behavior.delegationMode, 'specialist-first');

  releaseC();
  editor.dispose();
  assert.equal(form.listeners.size, 0);
});

it('handles Preview Replace diffs, effort clearing, cancel/no-auto-save, and guards against async races, discard, save, and external revisions', async () => {
  const form = new FakeForm();
  const editor = new RoutingEditor(form);
  const oldPrimary = { channel: 'local' as const, agent: 'codex', model: 'gpt-6.2-astra', accountId: 'acct-a' };
  const newPrimary = { channel: 'local' as const, agent: 'agy', model: 'gemini-4-neon' };
  const fallback = { channel: 'local' as const, agent: 'codex', model: 'gpt-5-mini' };
  editor.setScenarioRule('engineering', { primary: oldPrimary, fallback, effort: 'max' });
  editor.setScenarioRule('*', { primary: oldPrimary });
  editor.setScenarioRule('deep', { primary: oldPrimary });

  const prepared = await editor.prepareScenarioReplace(
    async () => ({ engineering: { primary: newPrimary }, 'code-review': { primary: newPrimary } }),
    endpoint => (endpoint?.model === 'gemini-4-neon' ? ['low', 'high'] : ['low', 'max']),
  );
  assert.equal(prepared.status, 'ready');
  if (prepared.status !== 'ready') throw new Error('expected ready preview');
  assert.equal(prepared.preview.items.length, 2);
  const engItem = prepared.preview.items.find(i => i.groupId === 'engineering')!;
  assert.equal(engItem.effortCleared, 'max');
  assert.deepEqual(engItem.after, { primary: newPrimary });
  assert.equal(form.writes.length, 0, 'preparing preview must not write');

  // If draft changes while preview is open, applyScenarioReplace refuses cleanly.
  editor.setScenarioRule('writing-creative', { effort: 'low' });
  assert.equal(editor.isScenarioReplacePreviewValid(prepared.preview), false);
  assert.equal(editor.applyScenarioReplace(prepared.preview), false);
  assert.equal(editor.getSnapshot().error?.kind, 'previewChanged');

  // Fresh preview applies cleanly to draft only (zero writes) and leaves '*', builtin 'deep', and custom untouched.
  const fresh = await editor.prepareScenarioReplace(
    async () => ({ engineering: { primary: newPrimary } }),
    () => ['low', 'high'],
  );
  assert.equal(fresh.status, 'ready');
  if (fresh.status !== 'ready') throw new Error('expected ready preview');
  assert.equal(editor.applyScenarioReplace(fresh.preview), true);
  assert.equal(form.writes.length, 0, 'applying preview must not auto-save');
  const routes = editor.getSnapshot().draft!.scenarioRoutes!;
  assert.deepEqual(routes.engineering, { primary: newPrimary });
  assert.deepEqual(routes['*'], { primary: oldPrimary });
  assert.deepEqual(routes.deep, { primary: oldPrimary });

  // Stale async fill / preview rejected after discard or superseded call!
  const gate1 = Promise.withResolvers<Record<string, { primary: typeof newPrimary }>>();
  const gate2 = Promise.withResolvers<Record<string, { primary: typeof fallback }>>();
  const fill1 = editor.fillScenarioRoutesDetailed(() => gate1.promise);
  const fill2 = editor.fillScenarioRoutesDetailed(() => gate2.promise);
  gate2.resolve({ 'frontend-visual': { primary: fallback } });
  gate1.resolve({ 'frontend-visual': { primary: newPrimary } });
  assert.equal((await fill2).status, 'filled');
  assert.equal((await fill1).status, 'stale');
  assert.deepEqual(editor.getSnapshot().draft!.scenarioRoutes!['frontend-visual'], { primary: fallback });

  // Discard during pending load rejects async result as stale.
  const gate3 = Promise.withResolvers<Record<string, { primary: typeof newPrimary }>>();
  const pendingPreview = editor.prepareScenarioReplace(() => gate3.promise);
  editor.discard();
  gate3.resolve({ 'scout-quick': { primary: newPrimary } });
  assert.equal((await pendingPreview).status, 'stale');
  editor.dispose();
});

describe('shared routing draft boundaries', () => {
  const primary = { channel: 'local', agent: 'codex', model: 'gpt-5-mini' } as const;
  const load = async () => ({ engineering: { primary } });
  const preview = async (editor: RoutingEditor, current?: () => boolean) => {
    const result = await editor.prepareScenarioReplace(load, undefined, current);
    assert.equal(result.status, 'ready');
    return result.preview;
  };

  it('keeps unset defaults absent and labels partial and invalid edits in their actual section', async () => {
    const form = new FakeForm({});
    const editor = new RoutingEditor(form);
    const draft = () => editor.getSnapshot().draft!;
    const local = createDefaultLocalAgentsConfig();
    for (const key of RETIRED_MERGE_KEYS) {
      editor.edit({ ...draft(), localAgents: { ...local, [key]: key.includes('Check') ? 42 : key.includes('Repair') ? 1 : true } });
      assert.deepEqual(editor.getSnapshot().dirtySections, []);
      assert.equal(editor.getSnapshot().dirty, false);
      assert.equal(await editor.save(), false);
    }
    editor.edit({ ...draft(), localAgents: {
      ...local, hostCapabilities: createDefaultHostCapabilitiesConfig(),
      worktreeSharedDirs: [], agyPermissionReview: false,
    } });
    assert.equal(draft().localAgents, undefined);
    editor.edit({ ...draft(), effortProfile: { preset: 'custom', light: 'low' } });
    editor.edit({ ...draft(), effortProfile: { ...draft().effortProfile, preset: 'balanced' } });
    assert.deepEqual(editor.getSnapshot().dirtySections, []);
    assert.equal(await editor.save(), false);
    editor.edit({ ...draft(), localAgents: { ...local, worktreeAutoCleanDays: NaN } });
    assert.deepEqual(editor.getSnapshot().dirtySections, ['agents']);
    editor.edit({ ...draft(), localAgents: { ...local, agents: { codex: { enabled: true, autoParticipate: false }, agy: { enabled: true } } } });
    assert.deepEqual(editor.getSnapshot().dirtySections, ['routing']);
    editor.edit({ ...draft(), localAgents: { ...local, timeoutSeconds: 32 }, effortProfile: { preset: 'custom', heavy: '' } });
    assert.deepEqual(editor.getSnapshot().dirtySections, ['basics', 'agents']);
    assert.equal(await editor.save(), false);
    assert.deepEqual(form.writes, []);
    editor.dispose();
  });

  it('retains saved custom tiers when inactive, including across saves and remounts', async () => {
    const tiers = { light: 'minimal', standard: 'medium', heavy: 'max' };
    const form = new FakeForm({ routing: { ...createDefaultRoutingConfig(), effortProfile: { preset: 'custom', ...tiers } } });
    const editor = new RoutingEditor(form);
    const draft = editor.getSnapshot().draft!;
    editor.edit({ ...draft, effortProfile: { ...draft.effortProfile, preset: 'fast' } });
    assert.deepEqual(editor.getSnapshot().dirtySections, ['basics']);
    assert.equal(await editor.save(), true);
    editor.dispose();
    const reopened = new RoutingEditor(form);
    assert.deepEqual(reopened.getSnapshot().draft!.effortProfile, { preset: 'fast', ...tiers });
    reopened.dispose();
  });

  it('invalidates both discovery modes on changed settings, including undo, read-only or changed data sources', async () => {
    for (const change of ['*', 'backend-data', 'profile', 'participation', 'source', 'readOnly', 'external', 'discard']) {
      for (const mode of ['fill', 'replace']) {
        const form = new FakeForm();
        const editor = new RoutingEditor(form);
        let valid = true;
        const pending = mode === 'fill'
          ? editor.fillScenarioRoutesDetailed(load, undefined, () => valid)
          : editor.prepareScenarioReplace(load, undefined, () => valid);
        const draft = editor.getSnapshot().draft!;
        switch (change) {
          case 'readOnly': form.state = { ...form.state, writable: false }; break;
          case 'source': valid = false; break;
          case 'external': form.push(v3()); break;
          case 'discard': editor.discard(); break;
          case 'profile': editor.edit({ ...draft, effortProfile: { preset: 'fast' } }); break;
          case 'participation': editor.edit({ ...draft, localAgents: { ...createDefaultLocalAgentsConfig(), agents: { codex: { enabled: true, autoParticipate: false }, agy: { enabled: true } } } }); break;
          default:
            editor.setScenarioRule(change, { effort: 'high' });
            editor.setScenarioRule(change, {});
        }
        assert.equal((await pending).status, 'stale', mode + ' / ' + change);
        assert.equal(editor.getSnapshot().draft!.scenarioRoutes, undefined);
        assert.deepEqual(form.writes, []);
        editor.dispose();
      }
    }
  });

  it('only applies the latest preview to the same client and consumes it exactly once', async () => {
    const form = new FakeForm();
    const editor = new RoutingEditor(form);
    const other = new RoutingEditor(new FakeForm());
    const older = await preview(editor);
    const latest = await preview(editor);
    assert.equal(other.applyScenarioReplace(latest), false);
    assert.equal(editor.applyScenarioReplace(older), false);
    editor.cancelScenarioReplace(older);
    assert.equal(editor.isScenarioReplacePreviewValid(latest), true);
    editor.cancelScenarioReplace(latest);
    assert.equal(editor.applyScenarioReplace(latest), false);
    let valid = true;
    const revoked = await preview(editor, () => valid);
    valid = false;
    assert.equal(editor.applyScenarioReplace(revoked), false);
    for (const id of ['*', 'backend-data', 'engineering']) {
      const open = await preview(editor);
      editor.setScenarioRule(id, { effort: 'low' });
      editor.setScenarioRule(id, {});
      assert.equal(editor.applyScenarioReplace(open), false, id);
    }
    const beforeExternal = await preview(editor);
    form.push({ routing: { ...createDefaultRoutingConfig(), historyLimit: 91 } }, 1);
    assert.equal(editor.applyScenarioReplace(beforeExternal), false);
    editHistory(editor);
    const beforeSave = await preview(editor);
    assert.equal(await editor.save(), true);
    assert.equal(editor.applyScenarioReplace(beforeSave), false);
    const fresh = await preview(editor);
    assert.equal(editor.applyScenarioReplace(fresh), true);
    assert.equal(editor.applyScenarioReplace(fresh), false);
    assert.deepEqual(editor.getSnapshot().draft?.scenarioRoutes, { engineering: { primary } });
    assert.equal(form.writes.length, 1);
    assert.equal(other.getSnapshot().draft?.scenarioRoutes, undefined);
    editor.dispose();
    other.dispose();
  });

  it('cancels a pending fill when the last surface unmounts without losing its draft or leaking a subscriber', async () => {
    const form = new FakeForm();
    const editor = new RoutingEditor(form, { suspendWhenUnmounted: true });
    const release = editor.retain();
    editHistory(editor);
    const pending = editor.fillScenarioRoutesDetailed(load);
    release();
    const remount = editor.retain();
    assert.equal((await pending).status, 'stale');
    assert.equal(editor.getSnapshot().draft!.historyLimit, '42');
    assert.equal(editor.getSnapshot().draft!.scenarioRoutes, undefined);
    form.delay = true;
    const saving = editor.save();
    remount();
    assert.equal(form.listeners.size, 0);
    editor.dispose();
    form.pending!();
    assert.equal(await saving, false);
    assert.equal(form.writes.length, 1);
  });
});

it('rejects save when concurrent host revision arrives before mutate completes, with zero grant writes', async () => {
  const form = new FakeForm();
  const editor = new RoutingEditor(form);
  const primary = { channel: 'local' as const, agent: 'codex', model: 'private' };
  editor.setScenarioRule('quick', { primary });
  form.delay = true;
  const saving = editor.save();
  form.push({
    ...form.state.value,
    routing: { ...form.state.value!.routing!, builtins: { quick: { enabled: false } } },
  });
  form.pending!();
  assert.equal(await saving, false);
  assert.equal(editor.getSnapshot().stale, true);
  assert.equal(editor.getSnapshot().error?.kind, 'refused');
  assert.equal(form.state.value?.routing?.builtins.quick?.enabled, false);
  editor.dispose();
});

describe('V3 compatibility at the settings boundary', () => {
  const reviewer = { provider: 'old', model: 'judge', allowScenarioData: true } as const;
  const reviewed = { mode: 'required', priority: 'quality', reviewer } as const;
  const smart = { mode: 'best-effort' } as const;
  it('accepts legacy write flags only on input and never writes them back on a history edit', async () => {
    for (const [localAgents, policy] of [
      [{ allowWrite: true }, 'workspace-write'], [{ allowWrite: false }, 'read-only'],
      [{ allowWrite: true, writePolicy: 'read-only' }, 'read-only'],
      [{ allowWrite: false, writePolicy: 'workspace-write' }, 'workspace-write'],
    ] as const) {
      const raw: unknown = { version: 3, localAgents };
      const form = new FakeForm({ routing: raw } as RoutingFormValue);
      const editor = new RoutingEditor(form);
      const draft = editor.getSnapshot().draft!;
      assert.equal(draft.localAgents?.writePolicy, policy);
      assert.ok(!Object.hasOwn(draft.localAgents!, 'allowWrite'));
      assert.equal(await editor.save(), false);
      assert.equal(form.writes.length, 0);
      editHistory(editor);
      assert.equal(await editor.save(), true);
      const saved = form.state.value!.routing!.localAgents!;
      assert.equal(saved.writePolicy, policy);
      assert.ok(!Object.hasOwn(saved, 'allowWrite'));
      assert.equal(await editor.save(), false);
      assert.equal(form.writes.length, 1);
      editor.dispose();
    }
  });

  it('rejects malformed legacy fields before projecting the draft and detects source-only conflicts', async () => {
    for (const invalid of [
      { smart: { ...smart, reviewer: { ...reviewer, allowScenarioData: false } } },
      { reviewed: { ...reviewed, useAutomaticPool: false } }, { preference: 'wrong' },
      { candidatePool: [{ provider: 'p', model: '*' }] },
      { localAgents: { writePolicy: 'invalid', allowWrite: true } },
    ]) {
      const value = { routing: { version: 3, ...invalid } } as unknown as RoutingFormValue;
      assert.throws(() => readRoutingConfig(Config(value)), TypeError);
      const form = new FakeForm(value);
      const editor = new RoutingEditor(form);
      assert.equal(editor.getSnapshot().error?.kind, 'validation');
      assert.equal(editor.getSnapshot().draft, undefined);
      assert.equal(await editor.save(), false);
      assert.equal(form.writes.length, 0);
      editor.dispose();
    }
    const current = { ...createDefaultRoutingConfig(), smart };
    for (const [initial, changed] of [
      [{}, { routing: createDefaultRoutingConfig() }],
      [{ routing: { ...current, reviewed } }, { routing: current }],
      [{ routing: current }, { routing: { ...current, smart: { ...smart, reviewer } } }],
      [{ routing: current }, { routing: { ...current, candidatePool: [] } }],
    ] as const) {
      const form = new FakeForm(initial);
      const editor = new RoutingEditor(form);
      editHistory(editor);
      form.push(changed as RoutingFormValue, 1);
      assert.equal(editor.getSnapshot().stale, true);
      assert.equal(await editor.save(), false);
      assert.equal(form.writes.length, 0);
      editor.dispose();
    }
  });
});

describe('local-only profile migration', () => {
  const dsh = {channel: 'dsh', provider: 'legacy', model: 'native'} as const;
  const local = {channel: 'local', agent: 'codex', model: 'local-model', accountId:'pinned'} as const;
  it('keeps local endpoints and suspends native-only rules instead of inheriting a wildcard', async () => {
    const original = {
      ...createDefaultRoutingConfig(),
      scenarioRoutes: {
        '*': {primary: local},
        engineering: {primary: dsh, fallback: local, effort: 'high'},
        deep: {primary: dsh, effort:'low'},
        writing: {primary: local, fallback: dsh},
        'code-review': {fallback:dsh},
      },
      localAgents: {...createDefaultLocalAgentsConfig(), priority:'dsh-first'},
    };
    const form = new FakeForm({routing: original});
    const editor = new RoutingEditor(form);
    assert.equal(await editor.save(), false);
    assert.equal(form.writes.length, 0);
    assert.deepEqual(original.scenarioRoutes.deep.primary, dsh);
    const draft = editor.getSnapshot().draft!;
    assert.deepEqual(draft.scenarioRoutes!.engineering, {primary:local, effort:'high'});
    assert.deepEqual(draft.scenarioRoutes!.writing, {primary:local});
    assert.deepEqual(scenarioRule(draft.scenarioRoutes,'deep'), {needsLocalTarget:true, effort:'low'});
    assert.deepEqual(scenarioRule(draft.scenarioRoutes,'code-review'), {needsLocalTarget:true});
    assert.equal(Object.hasOwn(draft.localAgents!, 'priority'), false);
    assert.equal(await editor.fillScenarioRoutes(async()=>({'code-review': {primary:local}})), 'empty');
    editor.editBehavior({guidance:false});
    assert.ok(await editor.save());
    assert.deepEqual(form.state.value!.routing!.scenarioRoutes, draft.scenarioRoutes);
    assert.equal(JSON.stringify(form.state.value).includes('dsh-first'), false);
    editor.setScenarioRule('deep',{primary:local});
    assert.ok(await editor.save());
    assert.deepEqual(scenarioRule(form.state.value!.routing!.scenarioRoutes,'deep'), {primary:local,effort:'high'});
    editor.dispose();
  });

  it('only carries forward active fixed bindings and respects more specific local rules', () => {
    const cfg = createDefaultRoutingConfig();
    cfg.defaultTarget = {mode:'explicit',provider:'old',model:'old'};
    cfg.builtins.deep = {binding:{mode:'inherit'}};
    cfg.builtins.quick = {binding:{mode:'explicit',provider:'old',model:'pinned'}};
    cfg.scenarioRoutes = {engineering:{primary:local}};
    const draft = routingConfigToDraft(cfg);
    assert.deepEqual(scenarioRule(draft.scenarioRoutes,'deep'), {primary:local});
    assert.ok(scenarioRule(draft.scenarioRoutes,'writing')?.needsLocalTarget);
    assert.ok(scenarioRule(draft.scenarioRoutes,'quick')?.needsLocalTarget);
    cfg.smart = {mode:'best-effort'};
    const auto = routingConfigToDraft(cfg);
    assert.equal(scenarioRule(auto.scenarioRoutes,'writing'), undefined);
    assert.ok(scenarioRule(auto.scenarioRoutes,'quick')?.needsLocalTarget);
  });
});

describe('session storage and native cleanup routing settings', () => {
  const defaults = {
    codexSessionStorage: 'isolated',
    codexInheritHostConfig: true, agyInheritHostConfig: true,
    codexAutoArchive: true, nativeCleanupOnForget: 'archive',
  } as const;
  const changed = {
    codexSessionStorage: 'shared',
    codexInheritHostConfig: false, agyInheritHostConfig: false,
    codexAutoArchive: false, nativeCleanupOnForget: 'delete',
  } as const;
  for (const key of Object.keys(defaults) as (keyof typeof defaults)[]) {
    it(key + ' belongs to agents, reverts to omitted, persists on save and rejects invalid input', async () => {
      const form = new FakeForm();
      const editor = new RoutingEditor(form);
      const draft = () => editor.getSnapshot().draft!;
      const edit = (value: unknown) => editor.edit({ ...draft(), localAgents: {
        ...createDefaultLocalAgentsConfig(), [key]: value,
      } });
      edit(changed[key]);
      assert.deepEqual(editor.getSnapshot().dirtySections, ['agents']);
      edit(defaults[key]);
      assert.equal(editor.getSnapshot().dirty, false);
      assert.equal(draft().localAgents, undefined);
      const isBool = typeof defaults[key] === 'boolean';
      for (const invalid of [null, 'invalid', 1, isBool ? 'false' : true]) {
        edit(invalid);
        assert.equal(routingDraftIssue(draft())?.field, 'localAgents');
        assert.equal(await editor.save(), false);
        assert.deepEqual(form.writes, []);
      }
      edit(changed[key]);
      assert.equal(await editor.save(), true);
      assert.equal(editor.getSnapshot().dirty, false);
      assert.equal(form.state.value!.routing!.localAgents?.[key], changed[key]);
      assert.equal(routingConfigToDraft(form.state.value!.routing).localAgents?.[key], changed[key]);
      editor.dispose();
    });
  }

  it('unrelated saves preserve implicit and explicit defaults and intentional empty prefixes', async () => {
    for (const saved of [{}, defaults, { ...changed, nativeCleanupOnForget: 'none' as const }]) {
      const localAgents = { ...createDefaultLocalAgentsConfig(), codexTitlePrefix: '', ...saved };
      const form = new FakeForm({ routing: { ...createDefaultRoutingConfig(), localAgents } });
      const editor = new RoutingEditor(form);
      const draft = editor.getSnapshot().draft!;
      editor.edit({ ...draft, localAgents: { ...draft.localAgents!, ...defaults, ...saved } });
      assert.deepEqual(editor.getSnapshot().dirtySections, []);
      editHistory(editor);
      assert.ok(await editor.save());
      assert.deepEqual(form.state.value!.routing!.localAgents, localAgents);
      editor.dispose();
    }
  });
});

it('tool display defaults to adaptive, saves through Work style and never changes a dispatch digest', async () => {
  const form = new FakeForm();
  const editor = new RoutingEditor(form);
  const initial = editor.getSnapshot().draft!;
  const digest = routingConfigFingerprint(form.state.value!.routing);
  editor.edit({ ...initial, toolExposure: { mode: 'adaptive' } });
  assert.equal(editor.getSnapshot().dirty, false);
  for (const mode of ['native', 'adaptive'] as const) {
    editor.edit({ ...editor.getSnapshot().draft!, toolExposure: { mode } });
    assert.deepEqual(editor.getSnapshot().dirtySections, ['basics']);
    assert.ok(await editor.save());
    assert.equal(form.state.value!.routing?.toolExposure?.mode, mode);
    assert.equal(routingConfigFingerprint(form.state.value!.routing), digest);
  }
  assert.throws(() => routingConfigToDraft({ version: 3, toolExposure: { mode: 'automatic' } }), /toolExposure.mode/);
  assert.throws(() => routingConfigToDraft({ version: 3, toolExposure: { mode: 'native', allow: [] } }), /toolExposure/);
  editor.dispose();
});

it('round-trips individual display preferences without changing grants or invalidating dispatch', async () => {
  const form = new FakeForm();
  const editor = new RoutingEditor(form);
  const before = routingConfigFingerprint(form.state.value!.routing);
  const overrides = { z: 'deferred', 'mcp__docs__a': 'direct' } as const;
  editor.edit({ ...editor.getSnapshot().draft!, toolExposure: { mode: 'adaptive', overrides } });
  assert.deepEqual(editor.getSnapshot().dirtySections, ['basics']);
  assert.equal(await editor.save(), true);
  assert.deepEqual(form.state.value!.routing?.toolExposure?.overrides, overrides);
  assert.equal(routingConfigFingerprint(form.state.value!.routing), before);
  const draft = editor.getSnapshot().draft!;
  editor.edit({ ...draft, toolExposure: { ...draft.toolExposure!, mode: 'native' } });
  assert.ok(await editor.save());
  assert.deepEqual(form.state.value!.routing?.toolExposure?.overrides, overrides);
  editor.edit({ ...editor.getSnapshot().draft!, toolExposure: { mode: 'adaptive' } });
  assert.ok(await editor.save());
  assert.equal(form.state.value!.routing?.toolExposure?.overrides, undefined);
  for (const invalid of [{ '*': 'direct' }, { a: 'off' }, { constructor: 'direct' }, null, []]) {
    assert.throws(() => routingConfigToDraft({ version: 3, toolExposure: { mode: 'adaptive', overrides: invalid } }), /overrides/);
  }
  editor.dispose();
});

it('validates shared display pins before a save, preserves rejected drafts and rechecks concurrent updates', async () => {
  const form = new FakeForm();
  let pending = Promise.withResolvers<string | undefined>();
  const editor = new RoutingEditor(form, { validateDisplay: () => pending.promise });
  const toolExposure = { mode: 'adaptive', scope: 'coordinators', overrides: { query: 'direct' } } as const;
  editor.edit({ ...editor.getSnapshot().draft!, toolExposure });
  const refused = editor.save();
  pending.resolve('budget conflict');
  assert.equal(await refused, false);
  assert.equal(editor.getSnapshot().error?.detail, 'budget conflict');
  assert.deepEqual(editor.getSnapshot().draft?.toolExposure, toolExposure);
  assert.equal(form.writes.length, 0);
  pending = Promise.withResolvers();
  const stale = editor.save();
  form.push(v3());
  pending.resolve(undefined);
  assert.equal(await stale, false);
  assert.equal(form.writes.length, 0);
  assert.ok(editor.getSnapshot().stale);
  editor.dispose();
});
