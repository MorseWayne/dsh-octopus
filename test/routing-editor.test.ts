import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BUILTIN_IDS, CLASSIC7_IDS, CUSTOM_CATEGORY_TEMPLATES, MAX_CUSTOM_CATEGORIES } from '../src/core/categories.ts';
import { Config, readRoutingConfig, readRoutingSettings } from '../src/adapter/dsh/config.ts';
import { legacyScenarioTarget, resolveActiveRegistry, usesSmartPool } from '../src/core/active-registry.ts';
import { scenarioRule } from '../src/core/scenario-routing.ts';
import { previewRecommendations } from '../src/core/recommendations.ts';
import type { ModelCatalog } from '../src/core/recommendations.ts';
import { createDefaultRoutingConfig, type ParsedRoutingConfig } from '../src/core/routing-policy.ts';
import {
  inspectModelGrants, isAllowedModelArray, requiredModelRoutes,
} from '../src/ui/model-grants.ts';
import {
  RoutingEditor, routingConfigMutations, routingConfigToDraft, routingDraftIssue, routingDraftToConfig, routingFormConfig, routingRequiredGrantRoutes,
} from '../src/ui/routing-editor.ts';
import type { RoutingForm, RoutingFormSnapshot, RoutingFormValue, RoutingMutation } from '../src/ui/routing-editor.ts';
import { createDefaultHostCapabilitiesConfig } from '../src/core/host-tool-policy.ts';
import { createDefaultLocalAgentsConfig, WORKTREE_CHECK_DEFAULTS } from '../src/core/local-agents.ts';

const available: ModelCatalog = {
  groups: [{ id: 'openai', name: 'OpenAI', models: [
    { id: 'gpt-5-mini', name: 'Mini', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } },
    { id: 'gpt-5-codex', name: 'Codex' },
  ] }], failures: [],
};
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
  assert.equal(await editor.save({ catalogReady: false }), true);
  assert.equal(form.writes.length, 1);
  assert.deepEqual(form.writes[0]!.ops.map(op => ({ op: op.op, path: op.path })), [{ op: 'set', path: ['routing'] }]);
  const saved = form.state.value!.routing!;
  assert.deepEqual(saved.smart, { mode: 'best-effort' });
  assert.equal(saved.candidatePool, undefined);
  assert.equal(saved.preference, undefined);
  assert.deepEqual(saved.builtins.deep, initial.builtins.deep);
  assert.deepEqual(saved.scenarioRoutes?.engineering?.fallback, { channel: 'dsh', provider: 'api', model: 'ready' });
  editor.dispose();
});

describe('V3 routing form and draft helpers', () => {
  it('renders all 13 built-ins enabled by default and produces normalized V3 config', () => {
    const draft = routingConfigToDraft(createDefaultRoutingConfig());
    assert.deepEqual(Object.keys(draft.builtins), BUILTIN_IDS);
    assert.ok(BUILTIN_IDS.every(id => draft.builtins[id].enabled && draft.builtins[id].binding.mode === 'default'));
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

  it('validates history limits and active explicit catalog entries only', () => {
    const draft = routingConfigToDraft(createDefaultRoutingConfig());
    for (const value of ['', ' ', '0', '1001', '1.5', 'nan']) {
      draft.historyLimit = value;
      assert.equal(routingDraftIssue(draft)?.reason, 'history');
    }
    draft.historyLimit = '100';
    draft.builtins.quick.binding = { mode: 'explicit', provider: 'openai', model: 'gpt-5-mini', reasoningEffort: 'low' };
    assert.equal(routingDraftIssue(draft, undefined, false)?.reason, 'catalogRequired');
    assert.equal(routingDraftIssue(draft, available), undefined);

    // Stale effort on enabled category fails; disabling the category allows saving with dormant binding.
    draft.builtins.quick.binding = { mode: 'explicit', provider: 'openai', model: 'gpt-5-mini', reasoningEffort: 'high' };
    assert.equal(routingDraftIssue(draft, available)?.field, 'effort');
    draft.builtins.quick.enabled = false;
    assert.equal(routingDraftIssue(draft, available), undefined);
    assert.equal(routingDraftIssue(draft, undefined, false), undefined);
  });

  it('allows disabling all categories even if defaultTarget points to an unavailable catalog model', () => {
    const draft = routingConfigToDraft(createDefaultRoutingConfig());
    draft.defaultTarget = { mode: 'explicit', provider: 'openai', model: 'removed-model' };
    assert.equal(routingDraftIssue(draft, available)?.field, 'model');
    for (const id of BUILTIN_IDS) draft.builtins[id].enabled = false;
    assert.equal(routingDraftIssue(draft, available), undefined);
    assert.equal(routingDraftIssue(draft, undefined, false), undefined);
  });

  it('rejects failed provider groups for active bindings', () => {
    const draft = routingConfigToDraft(createDefaultRoutingConfig());
    draft.defaultTarget = { mode: 'explicit', provider: 'openai', model: 'gpt-5-mini' };
    const failed = { ...available, failures: [{ id: 'openai', name: 'OpenAI', message: 'timeout' }] };
    assert.equal(routingDraftIssue(draft, failed)?.field, 'provider');
  });
});

describe('Read-only model grant inspection and zero-grant-write saves', () => {
  const mini = { provider: 'openai', model: 'gpt-5-mini' };
  const codex = { provider: 'openai', model: 'gpt-5-codex' };
  const leftoverB = { provider: 'other', model: 'leftover-b' };

  it('opts a saved V3 draft into scout recommendations and saves only octopus without touching host grants', async () => {
    const form = new FakeForm({ routing: { ...createDefaultRoutingConfig(), builtins: {} } });
    const editor = new RoutingEditor(form);
    const pair = { provider: 'openai-codex', model: 'gpt-6.2-sol' };
    const catalog: ModelCatalog = { failures: [], groups: [{ id: pair.provider, name: 'Adapter', models: [
      { id: pair.model, name: 'Sol', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } },
    ] }] };
    const preview = () => previewRecommendations(routingDraftToConfig(editor.getSnapshot().draft!), catalog, { group: 'analysis' });
    assert.deepEqual(preview().skippedDisabled, ['scout']);
    editor.setBuiltinEnabled('scout', true);
    assert.equal(editor.getSnapshot().dirty, true);
    assert.equal(editor.applyRecommendations(preview()), true);
    assert.equal(form.writes.length, 0);
    assert.equal(await editor.save({ catalog }), true);
    assert.equal(form.writes.length, 1);
    assert.deepEqual(form.state.value!.routing!.builtins.scout, { enabled: true, binding: { mode: 'explicit', ...pair, reasoningEffort: 'low' } });
    assert.equal(editor.getSnapshot().dirty, false);
    editor.dispose();
  });

  it('computes required routes strictly from active effective targets', () => {
    const config = createDefaultRoutingConfig();
    config.defaultTarget = { mode: 'explicit', provider: 'openai', model: 'gpt-5-mini' };
    assert.deepEqual(requiredModelRoutes(config), [mini]);

    // Override all enabled built-ins to codex => defaultTarget (mini) is no longer needed!
    for (const id of BUILTIN_IDS) {
      config.builtins[id] = { ...config.builtins[id], binding: { mode: 'explicit', provider: 'openai', model: 'gpt-5-codex' } };
    }
    assert.deepEqual(requiredModelRoutes(config), [codex]);

    // Disable all built-ins => zero grants required!
    for (const id of BUILTIN_IDS) config.builtins[id] = { enabled: false, binding: { mode: 'explicit', provider: 'openai', model: 'gpt-5-codex' } };
    assert.deepEqual(requiredModelRoutes(config), []);
  });

  it('inspects malformed, disabled, missing, and authorized allowlists read-only', () => {
    assert.equal(isAllowedModelArray([]), true);
    assert.equal(isAllowedModelArray([mini]), true);
    for (const allowedModels of [null, {}, [null], [{ provider: 'openai' }], [{ provider: '', model: 'gpt-5-mini' }], [{ provider: 'openai', model: 0 }], new Array(1)]) {
      assert.equal(isAllowedModelArray(allowedModels), false);
      assert.deepEqual(inspectModelGrants([mini], {
        status: 'ready', writable: true, revision: 1,
        value: { enabled: true, allowedModels: allowedModels as never },
      }), { kind: 'invalid', required: [mini], missing: [mini], readOnly: false });
    }
    assert.deepEqual(inspectModelGrants([mini, leftoverB], {
      status: 'ready', writable: true, value: { enabled: false, allowedModels: [leftoverB] },
    }), { kind: 'disabled', required: [mini, leftoverB], missing: [mini, leftoverB], readOnly: false });
    assert.deepEqual(inspectModelGrants([mini], {
      status: 'ready', writable: false, value: { enabled: false, allowedModels: [mini] },
    }), { kind: 'disabled', required: [mini], missing: [mini], readOnly: true });
    assert.deepEqual(inspectModelGrants([mini, codex], {
      status: 'ready', writable: false, value: { enabled: true, allowedModels: [codex] },
    }), { kind: 'missing', required: [mini, codex], missing: [mini], readOnly: true });
    assert.deepEqual(inspectModelGrants([mini], {
      status: 'ready', writable: false, value: { enabled: true, allowedModels: [mini, leftoverB] },
    }), { kind: 'authorized', required: [mini], missing: [], readOnly: false });
  });

  it('performs zero writes on unchanged config even with unauthorized bindings and disabled grants', async () => {
    const config = createDefaultRoutingConfig();
    config.defaultTarget = { mode: 'explicit', provider: 'openai', model: 'gpt-5-mini' };
    const form = new FakeForm({ routing: config });
    const editor = new RoutingEditor(form);
    assert.equal(await editor.save({ catalog: available }), false);
    assert.equal(form.writes.length, 0);
    editor.dispose();
  });

  it('saves history with an unchanged binding, but still checks new bindings and invalid fields', async () => {
    for (const catalog of [undefined, { groups: [], failures: [] }]) {
      const config = createDefaultRoutingConfig();
      config.defaultTarget = { mode: 'explicit', provider: 'openai', model: 'gpt-5-codex' };
      config.builtins.deep = { binding: { mode: 'explicit', provider: 'openai', model: 'gpt-5-mini' } };
      const form = new FakeForm({ routing: config });
      const editor = new RoutingEditor(form);

      // Structural validation still blocks invalid historyLimit even when catalog is unavailable.
      editHistory(editor, '0');
      assert.equal(await editor.save({ catalogReady: false }), false);
      assert.equal(editor.getSnapshot().issue?.reason, 'history');
      assert.equal(form.writes.length, 0);

      // Valid unrelated historyLimit saves cleanly without catalog and without touching grants.
      const nextHistory = 42;
      editHistory(editor, String(nextHistory));
      assert.equal(await editor.save(catalog ? { catalog } : { catalogReady: false }), true);
      assert.equal(form.writes.length, 1);
      assert.equal(form.state.value!.routing!.historyLimit, nextHistory);
      assert.deepEqual(form.state.value!.routing!.builtins.deep, config.builtins.deep);
      assert.deepEqual(form.state.value!.routing!.defaultTarget, config.defaultTarget);

      // Newly binding a category to an unverified model still fails catalog check when catalog is unavailable.
      editor.setSectionBinding('quick', { mode: 'explicit', provider: 'openai', model: 'gpt-5-mini' });
      assert.equal(await editor.save({ catalogReady: false }), false);
      assert.equal(editor.getSnapshot().issue?.reason, 'catalogRequired');
      assert.equal(form.writes.length, 1);
      editor.dispose();
    }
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
    assert.equal(await editor.save({ catalog: available }), false);
    assert.equal(editor.getSnapshot().error?.kind, 'refused');
    assert.equal(editor.getSnapshot().draft?.historyLimit, '42');
    assert.equal(form.writes.length, 1);

    form.reject = false;
    form.transportError = true;
    assert.equal(await editor.save({ catalog: available }), false);
    assert.equal(editor.getSnapshot().error?.kind, 'transport');
    assert.equal(editor.getSnapshot().draft?.historyLimit, '42');
    assert.equal(form.writes.length, 2);

    // Retry writes only octopus and zero grants.
    form.transportError = false;
    assert.equal(await editor.save({ catalog: available }), true);
    assert.equal(form.state.value!.routing!.historyLimit, 42);
    assert.equal(form.writes.length, 3);
    editor.dispose();
  });
});

describe('RoutingEditor V3 behaviors, presets, custom categories & recommendations', () => {
  it('switches classic7 / all presets without clearing bindings or custom categories', async () => {
    const config = createDefaultRoutingConfig();
    config.builtins['backend-data'] = { binding: { mode: 'explicit', provider: 'openai', model: 'gpt-5-codex' } };
    config.custom.push({
      id: 'custom-evidence-check', name: '证据核验', purpose: 'Verify API facts with citations',
      enabled: true, proactive: false, binding: { mode: 'default' },
    });
    const form = new FakeForm({ routing: config });
    const editor = new RoutingEditor(form);

    editor.applyBuiltinPreset('classic7');
    const draft = editor.getSnapshot().draft!;
    for (const id of BUILTIN_IDS) {
      assert.equal(draft.builtins[id].enabled, CLASSIC7_IDS.includes(id));
    }
    assert.deepEqual(draft.builtins['backend-data'].binding, { mode: 'explicit', provider: 'openai', model: 'gpt-5-codex' });
    assert.equal(draft.custom.length, 1);
    assert.equal(draft.custom[0]!.enabled, true);
    assert.equal(form.writes.length, 0); // Not auto-saved

    assert.equal(draft.builtins.scout.enabled, false);
    editor.setBuiltinEnabled('scout', true);
    assert.equal(Object.values(editor.getSnapshot().draft!.builtins).filter(c => c.enabled).length, 8);
    editor.applyBuiltinPreset('all');
    assert.ok(BUILTIN_IDS.every(id => editor.getSnapshot().draft!.builtins[id].enabled));
    assert.equal(editor.getSnapshot().dirty, false); // Back to saved state
    editor.dispose();
  });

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

  it('applies scoped recommendations, skips disabled built-ins, preserves custom categories, and rejects stale previews', async () => {
    const config = createDefaultRoutingConfig();
    config.builtins['backend-data'] = { enabled: false };
    config.custom.push({
      id: 'custom-evidence-check', name: 'Evidence', purpose: 'Verify APIs',
      enabled: true, proactive: false, binding: { mode: 'default' },
    });
    const form = new FakeForm({ routing: config });
    const editor = new RoutingEditor(form);

    const preview = previewRecommendations(routingDraftToConfig(editor.getSnapshot().draft!), available, { group: 'implementation' });
    assert.ok(preview.skippedDisabled.includes('backend-data'));
    assert.ok(preview.changes.every(change => change.category !== 'backend-data'));
    assert.equal(editor.applyRecommendations(preview, 1), true);
    assert.equal(editor.getSnapshot().draft!.custom[0]!.persisted, true);
    assert.equal(editor.getSnapshot().draft!.custom[0]!.binding.mode, 'default');

    // Stale preview after local edit is refused
    const preview2 = previewRecommendations(routingDraftToConfig(editor.getSnapshot().draft!), available);
    editHistory(editor, '55');
    assert.equal(editor.applyRecommendations(preview2, 1), false);
    assert.equal(editor.getSnapshot().error?.kind, 'previewChanged');
    assert.equal(form.writes.length, 0);
    editor.dispose();
  });

  it('edits behavior atomically in routing and allows behavior-only save without catalog loaded', async () => {
    const config = createDefaultRoutingConfig();
    config.builtins.writing = { binding: { mode: 'explicit', provider: 'openai', model: 'gpt-5-mini' } };
    const form = new FakeForm({ routing: config });
    const editor = new RoutingEditor(form);

    editor.editBehavior({ delegationMode: 'orchestrator', strict: true, guidance: false });
    assert.equal(editor.getSnapshot().dirty, true);
    assert.equal(await editor.save({ catalogReady: false }), true);
    assert.equal(form.writes.length, 1);
    assert.deepEqual(form.state.value?.routing?.behavior, { guidance: false, delegationMode: 'orchestrator', strict: true });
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

it('computes required grant routes only for enabled custom and builtin categories while saves write zero grants', async () => {
  const route = (model: string) => ({ channel: 'dsh' as const, provider: 'api', model });
  const config = createDefaultRoutingConfig();
  for (const id of BUILTIN_IDS) config.builtins[id] = { enabled: id === 'deep' || id === 'quick' };
  config.custom = ['on', 'off'].map(s => ({
    id: 'custom-' + s, name: s, purpose: s, enabled: s === 'on', proactive: false, binding: { mode: 'default' as const },
  }));
  config.scenarioRoutes = {
    deep: { primary: route('exact'), fallback: route('backup') },
    engineering: { primary: route('shadowed') },
    architecture: { primary: route('disabled-group') },
    '*': { primary: route('global'), fallback: route('backup') },
    'custom-on': { primary: { channel: 'local', agent: 'agy', model: 'local' }, fallback: route('custom') },
    'custom-off': { primary: route('disabled-custom') },
  };
  const form = new FakeForm({ routing: config });
  const editor = new RoutingEditor(form);
  const expected = ['backup', 'custom', 'exact', 'global'];
  assert.deepEqual(requiredModelRoutes(config).map(r => r.model).sort(), expected);
  assert.equal(await editor.save(), false);
  assert.equal(form.writes.length, 0);
  editHistory(editor, '88');
  assert.equal(await editor.save(), true);
  assert.equal(form.writes.length, 1);
  assert.equal(form.state.value!.routing!.historyLimit, 88);
  editor.dispose();
});

it('keeps no-op legacy config untouched and migrates only on explicit edit with zero grant writes', async () => {
  const config: ParsedRoutingConfig = createDefaultRoutingConfig();
  config.smart = { mode: 'best-effort', reviewer: { provider: 'old', model: 'reviewer', allowScenarioData: true } };
  config.preference = 'cost';
  config.candidatePool = [];
  config.builtins.deep = { binding: { mode: 'explicit', provider: 'openai', model: 'gpt-5-mini' } };
  const form = new FakeForm({ routing: config });
  const editor = new RoutingEditor(form);
  editor.setScenarioRule('engineering', { effort: 'low' });
  editor.setScenarioRule('engineering', {});
  assert.equal(Object.hasOwn(editor.getSnapshot().draft!, 'scenarioRoutes'), false);
  assert.equal(editor.getSnapshot().dirty, false);
  assert.equal(await editor.save({ catalog: available }), false);
  assert.deepEqual(form.writes, []);
  assert.deepEqual(form.state.value!.routing, config);

  // An explicit edit migrates legacy fields without touching host grants even when catalog is unavailable.
  editHistory(editor, '64');
  assert.equal(await editor.save({ catalogReady: false }), true);
  assert.equal(form.writes.length, 1);
  assert.equal(form.state.value!.routing!.historyLimit, 64);
  assert.deepEqual(form.state.value!.routing!.smart, { mode: 'best-effort' });
  assert.equal(form.state.value!.routing!.preference, undefined);
  assert.equal(form.state.value!.routing!.candidatePool, undefined);
  assert.deepEqual(form.state.value!.routing!.builtins.deep, config.builtins.deep);
  editor.dispose();
});

it('fills only blank scenario groups, preserves compatible effort-only rows, skips incompatible effort without changing it, and ignores rows edited during discovery', async () => {
  const form = new FakeForm();
  const editor = new RoutingEditor(form);
  const primary = { channel: 'dsh' as const, provider: 'native', model: 'ready' };
  const compatOnly = { channel: 'dsh' as const, provider: 'native', model: 'supports-low' };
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
      writePolicy: 'worktree',
      hostCapabilities: { ...createDefaultHostCapabilitiesConfig(), enabled: false },
    },
    effortProfile: { preset: 'fast' },
    scenarioRoutes: { engineering: { primary: { channel: 'dsh', provider: 'openai', model: 'gpt-5-mini' } } },
  });
  assert.deepEqual(editor.getSnapshot().dirtySections, ['basics', 'agents', 'routing']);

  // Revert basics back to saved defaults -> 'basics' disappears while 'agents' and 'routing' stay!
  const mid = editor.getSnapshot().draft!;
  editor.editBehavior({ delegationMode: 'passive' });
  editor.edit({
    ...editor.getSnapshot().draft!,
    effortProfile: { preset: 'balanced' },
    localAgents: { ...mid.localAgents!, writePolicy: 'read-only' },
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
  const p1 = editor.save({ catalogReady: false });
  const p2 = editor.save({ catalogReady: false });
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
  const fallback = { channel: 'dsh' as const, provider: 'openai', model: 'gpt-5-mini' };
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
  const primary = { channel: 'dsh', provider: 'openai', model: 'gpt-5-mini' } as const;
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
    editor.edit({ ...draft(), localAgents: { ...local, worktreeCheckTimeoutSeconds: 42 } });
    assert.deepEqual(editor.getSnapshot().dirtySections, ['basics']);
    editor.edit({ ...draft(), localAgents: {
      ...local, ...WORKTREE_CHECK_DEFAULTS, hostCapabilities: createDefaultHostCapabilitiesConfig(),
      worktreeSharedDirs: [], agyPermissionReview: false,
    } });
    assert.equal(draft().localAgents, undefined);
    editor.edit({ ...draft(), effortProfile: { preset: 'custom', light: 'low' } });
    editor.edit({ ...draft(), effortProfile: { ...draft().effortProfile, preset: 'balanced' } });
    assert.deepEqual(editor.getSnapshot().dirtySections, []);
    assert.equal(await editor.save(), false);
    editor.edit({ ...draft(), localAgents: { ...local, worktreeAutoCleanDays: NaN } });
    assert.deepEqual(editor.getSnapshot().dirtySections, ['agents']);
    editor.edit({ ...draft(), localAgents: { ...local, priority: 'local-first' } });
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
    for (const change of ['*', 'backend-data', 'profile', 'priority', 'source', 'readOnly', 'external', 'discard']) {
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
          case 'priority': editor.edit({ ...draft, localAgents: { ...createDefaultLocalAgentsConfig(), priority: 'local-first' } }); break;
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
  const primary = { channel: 'dsh' as const, provider: 'native', model: 'private' };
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
  const fixed = { mode: 'explicit', provider: 'old', model: 'fixed', reasoningEffort: 'high' } as const;
  const inherit = { mode: 'inherit' } as const;
  const unrelated = { writing: { primary: { channel: 'local', agent: 'codex', model: 'writer' } } } as const;

  function decisions(value: RoutingFormValue) {
    const config = readRoutingConfig(Config(value));
    assert.deepEqual(routingFormConfig(value), config);
    const registry = resolveActiveRegistry(config);
    return registry.entries.map(category => ({
      id: category.id, source: category.bindingSource,
      managed: !!scenarioRule(config.scenarioRoutes, category.id) || usesSmartPool(category, config),
      target: legacyScenarioTarget(category, config),
    }));
  }

  it('keeps Team dispatch, dormant defaults and per-category locks across history-only edits', async () => {
    for (const scenarioRoutes of [undefined, unrelated]) {
      for (const [policy, automatic] of [
        [{ smart: { ...smart, reviewer } }, true],
        [{ reviewed }, true],
        [{ reviewed: { ...reviewed, useAutomaticPool: true }, defaultTarget: fixed }, true],
        [{ smart, defaultTarget: fixed }, true],
        [{ reviewed, defaultTarget: fixed }, false],
        [{ defaultTarget: fixed }, false],
        [{}, false],
      ] as const) {
        const initial = {
          ...createDefaultRoutingConfig(), ...policy, preference: 'cost' as const, candidatePool: [],
          ...(scenarioRoutes && { scenarioRoutes }),
          builtins: { scout: { enabled: false }, quick: { binding: fixed }, debugging: { binding: inherit } },
          custom: [fixed, inherit, { mode: 'default' } as const].map(binding => ({
            id: 'custom-' + binding.mode, name: 'Task', purpose: 'Example', binding, enabled: true, proactive: false,
          })),
        };
        const source = structuredClone(initial);
        const form = new FakeForm({ routing: initial });
        const editor = new RoutingEditor(form);
        const before = decisions(form.state.value!);
        const draft = editor.getSnapshot().draft!;
        assert.deepEqual(draft.smart, automatic ? smart : undefined);
        for (const key of ['reviewed', 'preference', 'candidatePool']) assert.ok(!Object.hasOwn(draft, key));
        assert.equal(before.find(entry => entry.id === 'deep')?.managed, automatic);
        assert.equal(before.find(entry => entry.id === 'custom-default')?.managed, automatic);
        for (const id of ['quick', 'debugging', 'custom-explicit', 'custom-inherit']) {
          assert.equal(before.find(entry => entry.id === id)?.managed, false);
        }
        assert.equal(await editor.save(), false);
        assert.equal(form.writes.length, 0);
        editHistory(editor);
        assert.equal(await editor.save({ catalogReady: false }), true);
        const saved = form.state.value!.routing!;
        assert.deepEqual(decisions(form.state.value!), before);
        assert.deepEqual(saved.defaultTarget, initial.defaultTarget);
        assert.deepEqual(saved.smart, automatic ? smart : undefined);
        assert.deepEqual(saved.scenarioRoutes, scenarioRoutes);
        assert.deepEqual(saved.custom, initial.custom);
        assert.deepEqual(saved.builtins.quick, initial.builtins.quick);
        for (const key of ['reviewed', 'preference', 'candidatePool']) assert.ok(!Object.hasOwn(saved, key));
        assert.deepEqual(initial, source);
        assert.equal(editor.getSnapshot().dirty, false);
        assert.equal(await editor.save(), false);
        assert.equal(form.writes.length, 1);
        assert.deepEqual(form.writes[0]!.ops.map(op => op.path), [['routing']]);
        editor.dispose();
      }
    }
  });

  it('distinguishes absent settings, saved V3 defaults and scenario-only guidance on first edit', async () => {
    for (const [initial, guidance, scout] of [
      [{}, true, true],
      [{ routing: { version: 3 } }, false, false],
      [{ routing: createDefaultRoutingConfig() }, false, true],
      [{ routing: { version: 3, scenarioRoutes: unrelated } }, true, false],
    ] as const) {
      const form = new FakeForm(initial as RoutingFormValue);
      const editor = new RoutingEditor(form);
      const before = decisions(form.state.value!);
      assert.equal(readRoutingSettings(Config(initial)).smartGuidance, guidance);
      assert.equal(editor.getSnapshot().draft!.builtins.scout.enabled, scout);
      editHistory(editor);
      editHistory(editor, '100');
      assert.equal(editor.getSnapshot().dirty, false);
      assert.equal(await editor.save(), false);
      assert.equal(form.writes.length, 0);
      editHistory(editor);
      assert.equal(await editor.save(), true);
      const after = readRoutingSettings(Config(form.state.value));
      assert.equal(after.smartGuidance, guidance);
      assert.equal(after.config.smart, undefined);
      assert.equal(after.config.behavior.smartGuidance, 'routing' in initial ? undefined : true);
      assert.deepEqual(decisions(form.state.value!), before);
      assert.equal(editor.getSnapshot().draft!.builtins.scout.enabled, scout);
      assert.equal(await editor.save(), false);
      assert.equal(form.writes.length, 1);
      editor.dispose();
    }
    const form = new FakeForm({});
    const editor = new RoutingEditor(form);
    editor.setScenarioRule('writing', unrelated.writing);
    assert.equal(await editor.save(), true);
    assert.equal(form.state.value!.routing!.smart, undefined);
    assert.equal(form.state.value!.routing!.behavior.smartGuidance, undefined);
    assert.equal(decisions(form.state.value!).find(entry => entry.id === 'deep')?.managed, false);
    editor.dispose();
  });

  it('round-trips the prompt preference independently of fixed models, grants, undo and conflicts', async () => {
    const form = new FakeForm({});
    const editor = new RoutingEditor(form);
    editHistory(editor);
    assert.equal(await editor.save(), true);
    const saved = structuredClone(form.state.value!.routing!);
    assert.equal(saved.behavior.smartGuidance, true);
    editor.editBehavior({ smartGuidance: false });
    assert.equal(editor.getSnapshot().dirty, true);
    editor.discard();
    assert.equal(editor.getSnapshot().draft!.behavior.smartGuidance, true);
    editor.setSectionBinding('default', fixed);
    const draft = editor.getSnapshot().draft!;
    assert.equal(readRoutingSettings(Config({ routing: routingDraftToConfig(draft) })).smartGuidance, false);
    assert.deepEqual(routingRequiredGrantRoutes(draft), [{ provider: fixed.provider, model: fixed.model }]);
    editor.setSectionBinding('default', inherit);
    assert.equal(editor.getSnapshot().dirty, false);
    assert.equal(await editor.save(), false);
    editHistory(editor, '75');
    form.push({ routing: { ...saved, behavior: { ...saved.behavior, smartGuidance: false } } }, form.state.revision);
    assert.equal(editor.getSnapshot().stale, true);
    assert.equal(await editor.save(), false);
    assert.equal(form.writes.length, 1);
    editor.dispose();
  });

  it('validates a newly chosen fixed default and never wakes a dormant one on an unrelated edit', async () => {
    const pair = { provider: 'openai', model: 'gpt-5-mini' };
    for (const initial of [{}, { routing: { ...createDefaultRoutingConfig(), reviewed } },
      { routing: { ...createDefaultRoutingConfig(), smart, defaultTarget: { mode: 'explicit' as const, ...pair } } },
      { routing: { ...createDefaultRoutingConfig(), smart, defaultTarget: fixed } }]) {
      const form = new FakeForm(initial);
      const editor = new RoutingEditor(form);
      assert.deepEqual(routingRequiredGrantRoutes(editor.getSnapshot().draft!), []);
      editor.setNativeModelMode('default', 'explicit', undefined, pair);
      assert.deepEqual(routingRequiredGrantRoutes(editor.getSnapshot().draft!), [pair]);
      assert.equal(await editor.save({ catalogReady: false }), false);
      assert.equal(editor.getSnapshot().issue?.reason, 'catalogRequired');
      assert.equal(await editor.save({ catalog: available }), true);
      assert.equal(readRoutingSettings(Config(form.state.value)).smartGuidance, false);
      assert.deepEqual(form.state.value!.routing!.defaultTarget, { mode: 'explicit', ...pair });
      assert.equal(form.writes.length, 1);
      editor.dispose();
    }
  });

  it('keeps a reverted edit clean and checks new category models under a legacy automatic policy', async () => {
    const form = new FakeForm({ routing: { ...createDefaultRoutingConfig(), reviewed: { ...reviewed, useAutomaticPool: true } } });
    const editor = new RoutingEditor(form);
    editor.setSectionBinding('default', fixed);
    editor.setSectionBinding('default', inherit);
    assert.equal(editor.getSnapshot().dirty, false);
    assert.equal(await editor.save(), false);
    editor.setSectionBinding('deep', fixed);
    assert.equal(await editor.save(), false);
    assert.equal(editor.getSnapshot().issue?.reason, 'catalogRequired');
    assert.equal(form.writes.length, 0);
    editor.dispose();
  });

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
