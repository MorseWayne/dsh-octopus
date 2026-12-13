// Real browser scenario, bundled and invoked by scripts/test-ui-settings.mjs.
// Only synthetic account data and mocked transports are used.
import { BUILTIN_AGENT_MANIFESTS, createDefaultLocalAgentsConfig, projectProbeStatus } from '../src/core/local-agents.ts';
import type { OpenCodeAccountList, OpenCodeLocalProvider } from '../src/core/local-agent-accounts.ts';
import { createDefaultRoutingConfig, type ParsedRoutingConfig } from '../src/core/routing-policy.ts';
import type { ModelAuthorizationSnapshot } from '../src/ui/model-grants.ts';
import type { RoutingMutation } from '../src/ui/routing-editor.ts';
import type { Translate } from '../src/ui/settings-copy.ts';

const acp = 'antigravity-acp';
const neon = 'gemini-4-neon';
const defaultOnly = 'fixture-model-with-default-effort-only';
const retained = { mode: 'explicit', provider: 'openai', model: 'gpt-5-mini', reasoningEffort: 'low' } as const;
const grantsId = 'subagent-model-selection-settings';
const legacyPolicy = {
  mode: 'required', priority: 'quality', useAutomaticPool: true,
  reviewer: { provider: 'openai', model: 'gpt-5-mini', allowScenarioData: true },
} as const;
const legacyPool = [{ provider: 'openai', model: 'gpt-5-mini', effort: 'low' }];
const catalog = {
  default: { provider: acp, model: neon }, routableProviders: [acp, 'openai'], failures: [],
  groups: [
    { id: acp, name: 'Antigravity ACP', models: [
      { id: neon, name: 'Gemini 4 Neon', reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
      { id: defaultOnly, name: 'Model without named efforts' },
    ] },
    { id: 'openai', name: 'OpenAI API fixture', models: [
      { id: 'gpt-5-mini', name: 'GPT 5 Mini', reasoning: { efforts: [{ id: 'low', name: 'Low' }] } },
    ] },
  ],
};

type Disposer = () => void;
function deferred<T>() {
  return Promise.withResolvers<T>();
}
interface Runtime {
  react: { createElement(component: unknown, props: object): unknown; version: string };
  dom: { version: string; createRoot(node: Element): { render(element: unknown): void; unmount(): void } };
}
const globals = globalThis as typeof globalThis & {
  dtrTestRuntime: Runtime & Record<string, unknown>;
  dtrTestClient: { id: string; factory(require: (id: string) => unknown): { apply(context: unknown): void } };
};

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
function compare(value: unknown): string | undefined {
  return JSON.stringify(value, (_, row) => row && typeof row === 'object' && !Array.isArray(row)
    ? Object.fromEntries(Object.entries(row).sort(([a], [b]) => a.localeCompare(b))) : row);
}
function equal(actual: unknown, expected: unknown, message: string): void {
  check(compare(actual) === compare(expected),
    `${message}\nactual: ${JSON.stringify(actual)}\nexpected: ${JSON.stringify(expected)}`);
}
function get<E extends Element = HTMLElement>(selector: string, parent: ParentNode = document): E {
  const node = parent.querySelector<E>(selector);
  check(node, `Missing ${selector}`);
  return node;
}
function visible(node: Element): boolean { return node.getClientRects().length > 0; }
function renderedText(node: HTMLElement): string { return node.innerText.replace(/\s+/g, ' ').trim(); }
function button(label: string | RegExp, parent: ParentNode = document): HTMLButtonElement {
  const match = [...parent.querySelectorAll<HTMLButtonElement>('button')].find(node => {
    const name = node.getAttribute('aria-label') ?? renderedText(node);
    return visible(node) && (typeof label === 'string' ? name === label : label.test(name));
  });
  check(match, `Missing visible button ${label}`);
  return match;
}
async function until(predicate: () => unknown, description: string) {
  const start = Date.now();
  while (!predicate()) {
    check(Date.now() - start < 2000, `Timed out: ${description}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
function setup(legacy: boolean, locale: 'zh' | 'en', paired = false, availability = false, layout = false, accounts = false, first = false) {
  document.documentElement.lang = locale;
  const selections: Array<string | null> = [];
  const panels = { selectPanel(id: string | null) { selections.push(id); } };
  const initial: ParsedRoutingConfig = createDefaultRoutingConfig();
  if (!first) initial.builtins.quick = { binding: retained };
  if (layout && !first) {
    initial.effortProfile = { preset: 'custom', light: 'minimal', standard: 'medium', heavy: 'max' };
    initial.scenarioRoutes = { engineering: {
      primary: { channel: 'local', agent: 'codex', model: 'old-model', accountId: 'acct-before' },
      fallback: { channel: 'local', agent: 'agy', model: 'old-fallback' }, effort: 'max',
    } };
  }
  if (accounts && !first) {
    initial.localAgents = createDefaultLocalAgentsConfig();
    initial.localAgents.agents.opencode = { enabled: true };
    if (locale === 'en') initial.localAgents.agents.agy.command = '/fixture/unused-agy';
    initial.scenarioRoutes = { ...initial.scenarioRoutes, '*': { primary: { channel: 'local', agent: 'opencode', model: ocModel, accountId: ocId } } };
  }
  if (legacy) Object.assign(initial, { reviewed: legacyPolicy, candidatePool: legacyPool });
  if (availability) {
    initial.smart = { mode: 'best-effort', reviewer: legacyPolicy.reviewer };
    initial.candidatePool = [{ provider: acp, model: neon, effort: 'low' }, { provider: acp, model: neon, effort: 'high' }, { provider: acp, model: defaultOnly }];
    initial.builtins.quick = { enabled: true, binding: { ...retained, provider: acp, model: neon } };
  }
  const writes: { ops: readonly RoutingMutation[]; revision: number }[] = [];
  const events = new Map<string, Set<Disposer>>();
  const unsubs = new Set<Disposer>();
  const pendingReads: Array<ReturnType<typeof deferred<{ok:true;value:typeof catalog}>>> = [];
  function holdRead() {
    const gate=deferred<{ok:true;value:typeof catalog}>();
    pendingReads.push(gate);
    return gate;
  }
  const initialRead=paired ? holdRead() : undefined;
  const servedCatalog = structuredClone(catalog);
  if (availability) servedCatalog.groups = servedCatalog.groups.filter(group => group.id !== acp);
  let bundleEnabled = false;
  const pluginManager = {
    listBundles: async () => ({ ok: true, value: [{ name: '@morsewayne/dsh-agy-acp', installed: true, enabled: bundleEnabled }] }),
    listPlugins: async () => ({ ok: true, value: [] }),
  };
  if (paired) servedCatalog.groups[1]!.models.push(structuredClone(servedCatalog.groups[0]!.models[0]!));
  let refuseNextSave = false;
  const reconnectRevision = deferred<void>();
  const subscriptions = new Set<Disposer>();
  const stopEffects: Disposer[] = [];
  const catalogReads: string[] = [];
  const slots = new Map<string, { options: Record<string, unknown>; component: unknown }>();
  const grantListeners = new Set<Disposer>();
  let grantWrites = 0;
  let grantSnapshot: ModelAuthorizationSnapshot = {
    status: 'ready', writable: true, revision: 10,
    value: { enabled: true, allowedModels: [{ provider: retained.provider, model: retained.model }] },
  };
  const setGrants = (next: ModelAuthorizationSnapshot) => {
    grantSnapshot = next;
    for (const listener of grantListeners) listener();
  };
  const form = {
    snapshot: { status: 'ready', writable: true, revision: 7, value: { routing: structuredClone(initial) } },
    getSnapshot() { return form.snapshot; },
    subscribe(listener: Disposer) { subscriptions.add(listener); return () => subscriptions.delete(listener); },
    async mutate(ops: readonly RoutingMutation[], revision: number) {
      if (refuseNextSave) { refuseNextSave=false; return false; }
      writes.push({ ops: structuredClone(ops), revision });
      check(revision === form.snapshot.revision, 'Unexpected Host revision in Settings mutation');
      equal(ops.map(({ op, path }) => ({ op, path })), [{ op: 'set', path: ['routing'] }], 'Only fixture routing may be mutated');
      const operation = ops[0];
      check(operation, 'No routing mutation received');
      await Promise.resolve();
      form.snapshot = { ...form.snapshot, revision: revision + 1, value: { routing: structuredClone(operation.value) } };
      for (const listen of subscriptions) listen();
      return true;
    },
  };
  let dictionary: Record<string, string> | undefined;
  const t: Translate = (key, params) => {
    const text = dictionary?.[key];
    check(typeof text === 'string', `Missing fixture locale key ${key}`);
    return text.replace(/\{(\w+)\}/g, (match, name) => String((params as Record<string, unknown> | undefined)?.[name] ?? match));
  };
  const subscribeEvent = (name: string, listener: Disposer) => {
    const handlers=events.get(name) ?? new Set();
    handlers.add(listener); events.set(name,handlers);
    const stop=()=>{handlers.delete(listener);unsubs.delete(stop);};
    unsubs.add(stop);return stop;
  };
  const remoteSettings={describe:async()=>{
    await reconnectRevision.promise;
    return {ok:true,value:{writable:true,namespaces:[{ns:'octopus',revision:form.snapshot.revision,value:form.snapshot.value}]}};
  }};
  const context = {
    effect(start: () => Disposer) { stopEffects.push(start()); },
    inject(keys:string[], run:(child:unknown)=>void) {
      if ((paired || layout) && keys.includes('remote.settings')) run({remote:{settings:remoteSettings},effect:context.effect});
      if (availability && keys.includes('remote.pluginManager')) run({remote:{pluginManager},effect:context.effect});
    },
    get(key: string) { return layout && key === 'layout' ? panels : undefined; }, on: subscribeEvent,
    locale: {
      bind: () => t,
      register(_ns: string, copies: Record<'zh' | 'en', Record<string, string>>) {
        dictionary = copies[locale]; return () => { dictionary = undefined; };
      },
    },
    configForms: {
      get(id: string) {
        if (id === 'octopus') return form;
        check(id === grantsId, `Unexpected configForms.get(${id})`);
        return {
          getSnapshot: () => grantSnapshot,
          subscribe(listener: Disposer) { grantListeners.add(listener); return () => { grantListeners.delete(listener); }; },
          async mutate() {
            grantWrites++;
            throw new Error('Octopus must never change host model grants');
          },
        };
      },
      whileServed(ids: string[], register: () => Disposer) { equal(ids, ['octopus'], 'Expected routing namespace'); return register(); },
    },
    slots: {
      inject(_key: string, register: () => Disposer) { return register(); },
      register(options: Record<string, unknown>, component: unknown) {
        const key = String(options.name);
        slots.set(key, { options, component }); return () => slots.delete(key);
      },
    },
    remote: {
      $on: subscribeEvent,
      models: { async catalog() { catalogReads.push('models/catalog'); const gate=pendingReads.shift(); if(gate) return gate.promise; return { ok: true, value: structuredClone(servedCatalog) }; } },
    },
  };
  const { react, dom } = globals.dtrTestRuntime;
  check(globals.dtrTestClient.id === 'dsh-octopus', 'Unexpected browser module ID');
  globals.dtrTestClient.factory(id => {
    check(Object.hasOwn(globals.dtrTestRuntime, id), `Unexpected browser module import ${id}`);
    return globals.dtrTestRuntime[id];
  }).apply(context);
  const section = slots.get('settings.section');
  equal(section?.options.id, 'octopus', 'Client did not register the Octopus Settings section');
  equal(slots.get('plugins.bundle.config')?.options.key, 'dsh-octopus', 'Bundle details slot key changed');
  equal(slots.has('main'), layout, 'Workbench registration follows the layout service');
  const roots = new Map<string, ReturnType<typeof dom.createRoot>>();
  function mount(id: string, slot: string) {
    const el = document.getElementById(id) ?? document.body.appendChild(document.createElement('div'));
    el.id = id;
    const root = dom.createRoot(el);
    roots.set(id, root);
    root.render(react.createElement(slots.get(slot)!.component, slot === 'plugins.bundle.config' ? { t, view: 'page' } : { t }));
    return el;
  }
  function unmount(id: string) {
    roots.get(id)?.unmount();
    roots.delete(id);
  }
  mount('fixture', 'settings.section');
  if (paired) mount('bundle-detail', 'plugins.bundle.config');
  return {
    t, initial, writes, catalogReads, initialRead, holdRead, reconnectRevision, selections, mount, unmount,
    enableAgyBundle() { bundleEnabled = true; },
    restoreCatalog() { servedCatalog.groups = structuredClone(catalog.groups); },
    readGrants: () => grantSnapshot,
    grantWrites: () => grantWrites,
    setGrants,
    emit:(event:string)=>events.get(event)?.forEach(listener=>listener()),
    refuse:()=>{refuseNextSave=true;},

    saved: (): ParsedRoutingConfig => form.snapshot.value.routing,
    dispose() {
      for (const root of roots.values()) root.unmount();
      for (const stop of stopEffects.reverse()) stop();
      equal([subscriptions.size, grantListeners.size, unsubs.size, slots.size], [0, 0, 0, 0], 'Slot unmount leaked fixture subscriptions');
    },
  };
}

type Fixture = ReturnType<typeof setup>;

function press(element: HTMLElement, key: string) {
  element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

async function showPreview(page: HTMLElement, t: Translate) {
  const trigger = button(t('scenarioPreviewReplace'), page);
  await until(() => !trigger.disabled, 'preview available');
  const previous = page.querySelector('.dtr-replace-preview');
  trigger.focus();
  trigger.click();
  await until(() => {
    const region = page.querySelector('.dtr-replace-preview');
    return region && (region !== previous || !region.querySelector('[role=alert]')) && document.activeElement === region;
  }, 'preview receives keyboard focus');
  return get('.dtr-replace-preview', page);
}

async function sharedFlow(fixture: Fixture, inline: HTMLElement) {
  const { t, mount, unmount, writes } = fixture;
  const summary = get('.oct-launch > details > summary', inline);
  const profile = (page: HTMLElement) => get<HTMLButtonElement>('fieldset section[aria-label] [role=combobox]', page);
  const tiers = (page: HTMLElement) => Array.from(page.querySelectorAll<HTMLInputElement>('fieldset section[aria-label] .dtr-inline input'), el => el.value);
  const expected = ['minimal', 'medium', 'max'];
  equal(tiers(inline), expected, 'Custom effort tiers loaded');
  const select = profile(inline);
  select.focus();
  press(select, 'Enter');
  await until(() => document.querySelector('[role=option]'), 'keyboard opens effort menu');
  get('[role=option][data-option-index="1"]').click();
  await until(() => !tiers(inline).length && inline.querySelector('[data-status=dirty]'), 'fast preset staged');
  summary.click();
  await until(() => !inline.querySelector('.dtr-editor'), 'inline unmount');
  check(renderedText(get('.oct-launch > [role=status]', inline)).includes(t('octopusBasics')), 'Collapsed draft indicator');

  const details = mount('bundle-detail', 'plugins.bundle.config');
  await until(() => details.querySelector('[data-status=dirty]'), 'draft retained with no editor mounted');
  check(renderedText(profile(details)).includes(t('effortFast')), 'Detail sees fast preset');
  profile(details).focus();
  press(profile(details), 'End');
  await until(() => document.querySelector('[role=option][data-highlighted=true][data-option-index="2"]'), 'keyboard selects custom');
  press(profile(details), 'Enter');
  await until(() => tiers(details).length === 3, 'tiers restored');
  equal(tiers(details), expected, 'Preset switch preserves all tiers');
  check(button(t('save'), details).disabled, 'Returning to original preset left an empty edit');

  const first = await showPreview(details, t);
  for (const text of ['acct-before', 'old-fallback', t('scenarioPreviewEffortCleared', { before: 'max' })]) {
    check(renderedText(first).includes(text), 'Missing replacement detail ' + text);
  }
  button(t('scenarioPreviewCancel'), first).click();
  await until(() => !details.querySelector('.dtr-replace-preview'), 'explicit preview cancel');
  equal(writes.length, 0, 'Cancel never persists');
  check(button(t('save'), details).disabled, 'Cancel leaves a clean draft');

  summary.click();
  await until(() => inline.querySelector('.dtr-scenario-row'), 'reopened inline');
  const old = await showPreview(details, t);
  const competing = await showPreview(inline, t);
  await until(() => button(t('scenarioPreviewApply'), old).disabled, 'other entry superseded preview');
  const grants = fixture.readGrants();
  fixture.setGrants({ ...grants, revision: 11, value: { enabled: true, allowedModels: [{ provider: acp, model: neon }] } });
  await until(() => button(t('scenarioPreviewApply'), competing).disabled, 'grant revision invalidates preview');
  const newer = await showPreview(inline, t);
  check(renderedText(newer).includes(neon), 'Recalculation ignored the new grants');
  const gate = fixture.holdRead();
  fixture.emit('llm/models-updated');
  await until(() => button(t('scenarioPreviewApply'), newer).disabled, 'catalog refresh invalidates preview');
  fixture.setGrants({ ...grants, revision: 12 });
  gate.resolve({ ok: true, value: catalog });
  const ready = await showPreview(inline, t);
  button(t('scenarioPreviewApply'), ready).click();
  await until(() => !inline.querySelector('.dtr-replace-preview'), 'confirmed preview closes');
  check(document.activeElement === button(t('scenarioPreviewReplace'), inline), 'Apply lost keyboard focus');
  equal(writes.length, 0, 'Applying a preview only stages changes');
  await until(() => details.querySelector('[data-status=dirty]'), 'detail sees staged replacements');
  equal(renderedText(get('.dtr-status', details)), t('dirtySectionsPrefix', { sections: t('octopusRouting') }), 'Only routing changed');

  button(t('octopusLaunchRouting'), inline).click();
  const main = mount('workbench', 'main');
  await until(() => main.querySelector('.oct-sim-notice[data-dirty=true]'), 'saved-only simulator');
  check(get('.oct-sim-notice', main).textContent?.includes(t('simulatorSavedOnlyNotice')), 'Simulator scope missing');
  button(t('octopusBasics'), main).click();
  await until(() => main.querySelector('.dtr-mode-grid'), 'work style tab');
  const radio = get('.dtr-mode-grid [aria-checked=true]', main);
  radio.focus();
  press(radio, 'End');
  await until(() => main.querySelector('.dtr-mode-grid [aria-checked=true]') !== radio, 'keyboard changes delegation');
  button(t('octopusAgents'), main).click();
  await until(() => main.querySelector('[data-agent-tab=shared]'), 'shared tools tab');
  get('[data-agent-tab=shared]', main).click();
  await until(() => main.querySelector('.dtr-host-header [role=switch]'), 'shared tools tab panel');
  get('.dtr-host-header [role=switch]', main).click();
  const sections = [t('octopusBasics'), t('octopusAgents'), t('octopusRouting')].join(', ');
  await until(() => renderedText(get('.dtr-status', details)) === t('dirtySectionsPrefix', { sections }), 'all dirty sections');
  fixture.emit('connection/reset');
  await until(() => button(t('save'), details).disabled, 'reconnect suspends save');
  fixture.reconnectRevision.resolve();
  await until(() => !button(t('save'), details).disabled, 'verified host revision');
  const saveMain = button(t('save'), main);
  const saveDetails = button(t('save'), details);
  check(!saveMain.disabled && !saveDetails.disabled, 'Both editors should be ready to save');
  saveMain.click();
  saveDetails.click();
  await until(() => writes.length && main.querySelector('[data-status=saved]') && inline.querySelector('[data-status=saved]'), 'one shared save');
  equal(writes.length, 1, 'Two entries issued duplicate mutations');
  equal(fixture.saved().effortProfile, fixture.initial.effortProfile, 'Unrelated save preserves effort');
  equal(fixture.saved().scenarioRoutes?.engineering, { primary: { channel: 'dsh', provider: retained.provider, model: retained.model } }, 'Override and incompatible effort replaced');
  equal(fixture.saved().localAgents?.hostCapabilities?.enabled, false, 'Saved shared tools edit');
  equal(fixture.saved().behavior.delegationMode, 'orchestrator', 'Saved work style');
  equal(writes[0]!.revision, 7, 'Shared draft should save against the verified revision');
  unmount('workbench');
}

async function guardFlow(fixture: Fixture, inline: HTMLElement, agy: {
  writes: Record<string, unknown>[]; save: ReturnType<typeof deferred<Response>>;
  snapshot: { config: { mcpBridge: boolean } };
}) {
  const { t, mount, selections } = fixture;
  const guardSelector = '[data-agy-unsaved-guard]';
  const bridge = (page: HTMLElement) => get<HTMLInputElement>('[data-agy-section=main-chat-mcp-bridge] input[role=switch]', page);
  async function dirty(page: HTMLElement) {
    // A just-mounted workbench has no tabs until React commits. Only the session dialog bypasses them.
    if (!page.matches('[role=dialog]')) {
      await until(() => page.querySelector('[data-agent-tab=agy]'), 'AGY tab mounted');
      const agyTab = get('[data-agent-tab=agy]', page);
      if (agyTab.getAttribute('aria-selected') !== 'true') agyTab.click();
      await until(() => page.querySelector('[data-account-toggle=agy]'), 'AGY account management');
      page.querySelector<HTMLElement>('[data-account-toggle=agy][aria-expanded=false]')?.click();
    }
    await until(() => page.querySelector('[data-agy-section=config] > button'), 'AGY config disclosure');
    const trigger = get('[data-agy-section=config] > button', page);
    if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
    await until(() => page.querySelector('[data-agy-section=main-chat-mcp-bridge]'), 'bridge settings');
    bridge(page).click();
    await until(() => page.querySelector('[data-agy-section=config] .agy-acp-collapse-meta')?.textContent?.includes('未保存'), 'dirty AGY');
  }
  async function prompt(page: HTMLElement) {
    await until(() => page.querySelector(guardSelector) === document.activeElement, 'AGY guard focus');
    return get(guardSelector, page);
  }
  async function keep(page: HTMLElement) {
    button('继续编辑', await prompt(page)).click();
    await until(() => !page.querySelector(guardSelector), 'return to editing');
    check(!bridge(page).checked, 'AGY edit lost');
  }
  await dirty(inline);
  const summary = get('.oct-launch > details > summary', inline);
  summary.focus();
  summary.click();
  await keep(inline);
  check(document.activeElement === summary, 'Continue editing lost origin focus');
  summary.click();
  button('放弃修改并离开', await prompt(inline)).click();
  await until(() => !inline.querySelector('.dtr-editor'), 'explicit discard collapses inline');
  button(t('octopusLaunchAgents'), inline).click();
  const main = mount('workbench', 'main');
  await dirty(main);
  const before = selections.length;
  button(t('octopusRouting'), main).click();
  await keep(main);
  button(t('octopusLaunchRouting'), inline).click();
  await keep(main);
  get('.oct-back', main).click();
  await keep(main);
  equal(selections.length, before, 'Blocked navigation changed host panel');

  button('保存并应用', main).click();
  await until(() => agy.writes.length === 1, 'ordinary AGY save');
  get('.oct-back', main).click();
  await until(() => main.querySelector('.agy-acp-notice[role=alert]'), 'cannot leave while busy');
  equal(selections.length, before, 'Busy save allowed exit');
  agy.save.resolve(Response.json({ error: 'fixture rejected save' }, { status: 409 }));
  await until(() => main.querySelector('.agy-acp-sticky-bar [role=alert]')?.textContent === 'fixture rejected save', 'ordinary error visible with draft');
  check(!bridge(main).checked, 'Failed save dropped the draft');
  get('[data-agy-section=config] > button', main).click();
  const failed = await prompt(main);
  agy.save = deferred<Response>();
  button('先保存再离开', failed).click();
  await until(() => agy.writes.length === 2, 'guarded AGY save');
  agy.save.resolve(Response.json({ error: 'fixture refused exit' }, { status: 409 }));
  await until(() => failed.querySelector('[role=alert]')?.textContent === 'fixture refused exit', 'guard reports failure');
  check(!bridge(main).checked, 'Failed guarded save dropped the draft');
  button('放弃修改并离开', failed).click();
  await until(() => get('[data-agy-section=config] > button', main).getAttribute('aria-expanded') === 'false'
    && !main.querySelector('[data-agy-section=main-chat-mcp-bridge]') && !main.querySelector(guardSelector), 'discard collapses bridge config and shows accounts');
  check(!main.querySelector('.agy-acp-tabs'), 'AGY inner horizontal tabs removed');
  check(!main.querySelector('.dtr-agent-advanced input'), 'AGY must not render a duplicate path input in Octopus advanced paths');
  get('[data-agent-tab=codex]', main).click();
  await until(() => main.querySelector('[data-agent-id=codex]'), 'switch to Codex tab');
  check(Boolean(main.querySelector('.dtr-local-list')), 'unified executor status list rendered');
  check(renderedText(get('[data-agent-id=codex]', main)).includes('身份未知') && !renderedText(get('[data-agent-id=codex]', main)).includes('已登录'), 'Codex timeout identity-unknown stays unavailable');
  get('[data-agent-tab=opencode]', main).click();
  await until(() => main.querySelector('[data-agent-id=opencode]'), 'switch to OpenCode tab');
  check(renderedText(get('[data-agent-id=opencode]', main)).includes('OpenCode 默认关闭'), 'OpenCode default-off explanation stays clear');
  get('[data-agent-tab=agy]', main).click();
  await dirty(main);
  get('[data-account-toggle=agy]',main).click();
  await keep(main);
  get('[data-agent-tab=codex]', main).click();
  await keep(main);
  get('[data-agent-tab=codex]', main).click();
  button('放弃修改并离开', await prompt(main)).click();
  await until(() => get('[data-agent-tab=codex]', main).getAttribute('aria-selected') === 'true'
    && Boolean(main.querySelector('[data-agent-id=codex]')), 'discard allows switching from AGY tab to Codex tab');
  await dirty(main);
  button(/前往.*派单共享工具设置/, get('[data-agy-section=config]', main)).click();
  button('放弃修改并离开', await prompt(main)).click();
  await until(() => main.querySelector('[data-agent-tab=shared][aria-selected=true]')
    && document.activeElement === main.querySelector('.dtr-host-heading'), 'one confirmation opens shared tools from embedded bridge');
  const sharedTab = get('[data-agent-tab=shared]', main);
  sharedTab.focus();
  press(sharedTab, 'ArrowLeft');
  await until(() => document.activeElement === main.querySelector('[data-agent-tab=opencode]'), 'leave shared tools by keyboard');
  press(get('[data-agent-tab=opencode]', main), 'ArrowRight');
  await until(() => document.activeElement === sharedTab, 'a consumed shortcut must not steal tab focus');
  get('[data-agent-tab=agy]', main).click();
  await until(() => main.querySelector('[data-agent-id=agy] .dtr-agent-advanced'), 'AGY advanced controls');
  get('.dtr-agent-advanced > summary', main).click();
  await until(() => main.querySelector('.dtr-local-path-readonly button'), 'AGY path action visible');
  button(t('localAgentsActionAgyPath'), get('.dtr-local-path-readonly', main)).click();
  await until(() => main.querySelector('[data-agent-tab=agy][aria-selected=true]')
    && main.querySelector('[data-agy-section=config] > button[aria-expanded=true]')
    && document.activeElement?.getAttribute('aria-label') === 'agy 可执行文件路径', 'LocalAgentsPanel AGY path action opens AGY bridge config and focuses agyBin');
  const widget = mount('badge', 'conversation.session.header.actions');
  await until(() => widget.querySelector('.agy-acp-header-badge'), 'session badge');
  get('.agy-acp-header-badge', widget).click();
  await until(() => document.querySelector('[role=dialog]'), 'AGY console');
  const modal = get('[role=dialog]');
  check(modal.querySelector('[data-agy-section=sessions] > [aria-expanded=true]')
    && modal.querySelector('[data-agy-section=accounts] > [aria-expanded=false]'), 'Session shortcut stays focused on sessions');
  await dirty(modal);
  bridge(modal).focus();
  press(bridge(modal), 'Escape');
  await keep(modal);
  modal.parentElement!.click();
  await keep(modal);
  get('.agy-acp-modal-close', modal).focus();
  get('.agy-acp-modal-close', modal).click();
  await keep(modal);
  button(/前往.*派单共享工具设置/, modal).click();
  const jump = await prompt(modal);
  agy.save = deferred<Response>();
  button('先保存再离开', jump).click();
  await until(() => agy.writes.length === 3, 'save before jump');
  equal(agy.writes.map(write => write.mcpBridge), [false, false, false], 'Explicit AGY saves only');
  agy.save.resolve(Response.json({ status: { ...agy.snapshot, updatedAt: 2, config: { ...agy.snapshot.config, mcpBridge: false } } }));
  await until(() => !modal.isConnected && document.activeElement === main.querySelector('.dtr-host-heading'), 'one save exits modal and focuses delegation tools');
  equal(selections.slice(before), ['octopus'], 'A modal jump must navigate exactly once');
  const badge = get('.agy-acp-header-badge', widget);
  badge.click();
  await until(() => document.querySelector('.agy-acp-modal-close') === document.activeElement, 'focus enters reopened modal');
  press(get('.agy-acp-modal-close'), 'Escape');
  await until(() => !document.querySelector('[role=dialog]') && document.activeElement === badge, 'clean Escape returns focus');
  equal(agy.writes.length, 3, 'Clean exit did not save again');
  equal(fixture.writes.length, 0, 'AGY changes must not mutate Octopus');
}

export async function run(scenario: string) {
  const result = get('#result');
  const steps: string[] = [];
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args) => { errors.push(args.map(String).join(' ')); originalError(...args); };
  window.addEventListener('error', event => errors.push(event.error?.stack ?? event.message));
  window.addEventListener('unhandledrejection', event => errors.push(String(event.reason?.stack ?? event.reason)));
  window.addEventListener('securitypolicyviolation', event => errors.push(`CSP blocked ${event.violatedDirective}: ${event.blockedURI}`));
  const deny = (name: string) => function () { errors.push(`Unexpected network: ${name}`); throw new Error(`No ${name} in UI fixture`); };
  const agy = {
    writes: [] as Record<string, unknown>[],
    save: deferred<Response>(),
    snapshot: { enabled: true, updatedAt: 1, sessions: [], accounts: [], models: [], reviewProviders: [],
      config: { mcpBridge: true, sessionIdleTtlMs: 1800000, requestTimeoutMs: 600000, geoFenceMode: 'block' } },
  };
  const openCodeCapture = scenario.startsWith('accounts-opencode-picker-') ? 'picker'
    : scenario === 'accounts-opencode-access-mobile-preview' ? 'access' : undefined;
  const first = scenario === 'accounts-first' || !!openCodeCapture;
  const accounts = scenario.startsWith('accounts') ? accountService(!!openCodeCapture, scenario === 'accounts-verify') : undefined;
  const layout = scenario === 'shared' || scenario === 'guard' || !!accounts;
  let probes = 0;
  Object.assign(window, {
    fetch: async (url: URL | string, init?: RequestInit) => {
      const accountResponse = accounts?.handle(String(url), init);
      if (accountResponse) return accountResponse;
      if (String(url).endsWith('/api/octopus/benchmarks') && init?.method === 'GET')
        return Response.json({ terminal: { rows: [] }, frontier: { rows: [] } });
      if (String(url).endsWith('/plugins/agy-acp/status') && !init?.method) {
        return layout ? Response.json(agy.snapshot) : Response.json({}, { status: 503 });
      }
      if (scenario === 'guard' && String(url).endsWith('/plugins/agy-acp/config') && init?.method === 'POST') {
        agy.writes.push(JSON.parse(String(init.body)));
        return agy.save.promise;
      }
      if (layout && init?.method === 'GET' && String(url).endsWith('/octopus/runs/stream')) return new Response(null, { status: 503 });
      if (layout && init?.method === 'GET' && String(url).endsWith('/octopus/runs')) return Response.json({ runs: [] });
      if (String(url).includes('octopus/status')) {
        probes++;
        if (scenario === 'guard') {
          return Response.json({
            fresh: true,
            agents: [
              { id: 'codex', label: 'Codex', enabled: true, available: false, error: 'Codex account status timed out before identity could be confirmed', models: [{ id: 'gpt-5', label: 'GPT-5', efforts: ['medium'] }], probedAt: 1 },
              { id: 'agy', label: 'AGY', enabled: true, available: false, signedIn: false, accounts: [], models: [], probedAt: 1 },
              { id: 'opencode', label: 'OpenCode', enabled: false, available: false, models: [], probedAt: 1 },
            ],
          });
        }
        return Response.json({agents:[],fresh:true});
      }
      if (String(url).includes('octopus/host-tools')) return Response.json({tools:[]});
      return deny('fetch')();
    },
    XMLHttpRequest:deny('XHR'), WebSocket:deny('WebSocket'), EventSource:undefined,
  });
  const report = { ok: false, react: globals.dtrTestRuntime?.react?.version, renderer: globals.dtrTestRuntime?.dom?.version, viewport: `${innerWidth}×${innerHeight}`, steps, error: '',
    picker: undefined as undefined | {x:number; y:number; width:number; height:number} };
  const capture = scenario === 'routing-preview' ? 'routing' : scenario === 'picker-preview' ? 'picker' : accounts && scenario.endsWith('preview') ? 'accounts' : undefined;
  try {
    const locale = scenario === 'narrow' || scenario === 'medium' || scenario === 'guard' || scenario === 'accounts-narrow' || capture ? 'zh' : 'en';
    const fixture = setup(scenario === 'legacy', locale, scenario === 'paired', scenario === 'availability', layout, !!accounts, first);
    if (accounts && first) accounts.state.enabled = () => fixture.saved().localAgents?.agents.opencode?.enabled === true;
    try {
      if (layout) {
        await until(() => document.querySelector('.oct-launch > details > summary'), 'settings launcher');
        get('.oct-launch > details > summary').click();
      }
      await until(() => document.querySelector('.dtr-editor') && fixture.catalogReads.length === 1, 'Settings section render and catalog loading');
      const {t} = fixture;
      fixture.initialRead?.resolve({ok:true,value:catalog});
      await until(()=>!!document.querySelector('.dtr-scenario-row button'),'scenario table');
      const page = get('#fixture');
      const visibleRows = () => [...page.querySelectorAll('.dtr-scenario-row')].filter(row => visible(row) && !row.closest('details.dtr-advanced') && row.querySelector('button'));
      equal(visibleRows().length,7,'seven main scenarios');
      equal(visibleRows().map(row=>row.querySelectorAll('[role=combobox]').length),Array(7).fill(3),'three controls per scenario');
      const advanced = get<HTMLDetailsElement>('.dtr-section > details.dtr-advanced',page);
      check(!advanced.open,'category overrides initially collapsed');
      advanced.open = true;
      equal(advanced.querySelectorAll('input[type=checkbox]').length >= 13,true,'fine-grained controls available');
      equal(advanced.querySelectorAll('.dtr-scenario-row').length, 13, 'Global fallback and twelve distinct categories');
      equal(advanced.querySelectorAll('[data-category-toggle=code-review] input').length, 1, 'Review keeps a single enable control');
      check(!advanced.querySelector('[data-category-toggle=code-review] [role=combobox]'), 'Duplicate review settings');
      advanced.open = false;
      if (fixture.initialRead) {
        // The paired editors mount before the deferred directory has reached React.
        const target = get<HTMLButtonElement>('.dtr-scenario-row [role=combobox]', page);
        target.click();
        await until(() => [...document.querySelectorAll('[role=option]')].some(row => row.textContent?.includes(retained.model)), 'DSH catalog options');
        target.click();
      }
      if (layout) {
        if (accounts && first) {
          await firstOpenCodeFlow(fixture, page, accounts, openCodeCapture);
          if (openCodeCapture === 'picker') {
            const menu = get('.oct-sel-menu').getBoundingClientRect();
            report.picker = {x:menu.x,y:menu.y,width:menu.width,height:menu.height};
            steps.push('Visible model menu at ' + [menu.x,menu.y,menu.width,menu.height].map(Math.round).join(', '));
          }
          steps.push(openCodeCapture ? 'OpenCode ' + openCodeCapture + ' with synthetic text-only models.'
            : 'Enabled OpenCode from empty routes, refreshed, filtered, bound and saved a new account model. Verified reload and revocation.');
        } else if (accounts) {
          await until(() => page.querySelector('[data-agent-tab=opencode][data-tab-tone=ready]'), 'saved OpenCode probe');
          await accountFlow(fixture, page, scenario, accounts);
          if (scenario === 'accounts-verify') steps.push('Owner consent, local provider preview and revocation, and account-specific Zen authorization and revocation.');
          steps.push('Production account components with offline host transport, safe submission and account state checks.');
        } else if (scenario === 'shared') {
          await sharedFlow(fixture, page);
          steps.push('One draft across settings, details and Workbench. Efforts, preview invalidation, saved-only simulation and duplicate save checked.');
        } else {
          check(probes > 0, 'The guard must reach the mocked same-origin status endpoint');
          await guardFlow(fixture, page, agy);
          steps.push('AGY failed saves retain edits. Tabs, inline collapse, modal exit and a single tools jump verified.');
        }
        equal(fixture.grantWrites(), 0, 'No grants changed by any surface');
        if (scenario === 'shared') equal(agy.writes, [], 'No AGY updates from Octopus');
      } else {
        await until(() => !button(t('scenarioFill'),page).disabled, 'discovery ready');
        if (scenario === 'narrow' || scenario === 'desktop') {
          const preview = await showPreview(page, t);
          const expand = button(t('benchmarkToggleExpand'), page);
          expand.focus();
          expand.click();
          await until(() => page.querySelector('.dtr-benchmark-board'), 'benchmark expansion');
          equal(expand.getAttribute('aria-expanded'), 'true', 'Expansion exposed to assistive technology');
          check(document.activeElement === expand, 'Benchmark disclosure lost focus');
          expand.click();
          await until(() => !page.querySelector('.dtr-benchmark-board'), 'benchmark collapse');
          for (const control of Array.from(page.querySelectorAll('[aria-controls]'))) {
            check(document.getElementById(control.getAttribute('aria-controls')!), 'Disclosure references a missing element');
          }
          if (scenario === 'narrow') {
            equal(innerWidth, 360, 'Genuine narrow viewport');
            check(visible(get('.dtr-scenario-label', page)), 'Narrow layout needs per-field labels');
            check(page.scrollWidth <= page.clientWidth + 1, 'Settings overflow at 360px');
            check(preview.scrollWidth <= preview.clientWidth + 1, 'Preview overflows at 360px');
          }
          preview.focus();
          press(preview, 'Escape');
          await until(() => !page.querySelector('.dtr-replace-preview'), 'Escape cancels preview');
          check(document.activeElement === button(t('scenarioPreviewReplace'), page), 'Cancel lost keyboard focus');
          check(button(t('save'),page).disabled, 'Cancelling a replacement changed the draft');
        }
        button(t('scenarioFill'),page).click();
        await until(()=>!button(t('save'),page).disabled,'staged recommendations');
        equal(fixture.writes.length,0,'filling routes must leave the saved configuration intact');
        button(t('save'),page).click();
        await until(() => fixture.writes.length === 1 && page.querySelector('[data-status=saved]'), 'scenario rules saved once');
        check(button(t('save'), page).disabled, 'Clean draft must disable save');
        const saved=fixture.saved();
        equal(Object.keys(saved.scenarioRoutes ?? {}).length,7,'all groups persisted');
        check(saved.scenarioRoutes?.engineering?.primary?.channel === 'dsh','catalog model selected');
        equal(saved.smart, scenario === 'legacy' || scenario === 'availability' ? {mode:'best-effort'} : undefined, 'automatic defaults preserved');
        check(!saved.reviewed && !saved.candidatePool && !saved.preference,'retired settings migrated');
        equal(fixture.grantWrites(),0,'saving scenario routes must never write Host model grants');
        if (!capture) {
          const leftover = { enabled: false, allowedModels: [{ provider: 'other', model: 'leftover-b' }] };
          fixture.setGrants({ status: 'ready', writable: true, revision: 10, value: structuredClone(leftover) });
          await until(() => page.querySelector('.dtr-diagnostics')?.textContent?.includes('openai / gpt-5-mini'), 'diagnostics lists missing model');
          const diagText = renderedText(get('.dtr-diagnostics', page));
          check(!/Sync model authorization|补齐模型授权/.test(diagText), 'repair copy must be absent');
          const routingAdvanced = get<HTMLDetailsElement>('.dtr-editor > details.dtr-section:has(input[max="1000"])', page);
          routingAdvanced.open = true;
          get<HTMLInputElement>('input[type=checkbox]', routingAdvanced).click();
          await until(() => !button(t('save'), page).disabled, 'unrelated save stays enabled when grants disabled');
          button(t('save'), page).click();
          await until(() => fixture.writes.length === 2 && page.querySelector('[data-status=saved]'), 'unrelated setting saved with disabled grants');
          check(button(t('save'), page).disabled, 'Save must disable after unrelated changes');
          equal(fixture.grantWrites(), 0, 'saving with disabled grants and leftover B must write zero Host grants');
          equal(fixture.readGrants().value, leftover, 'leftover B and disabled toggle remain untouched');
        }
        if (capture === 'picker') get<HTMLButtonElement>('.dtr-scenario-row button',page).click();
        steps.push('Seven editable routes, category overrides, staged fill, non-blocking diagnostics, and zero Host grant writes verified.');
      }
    } finally { if (!capture) fixture.dispose(); }
    equal(errors, [], 'Unexpected browser console/transport errors');
    report.ok = true;
  } catch (error) {
    report.error = [error instanceof Error ? error.stack : String(error), ...errors].join('\n');
  }
  const data = Array.from(new TextEncoder().encode(JSON.stringify(report)), byte => byte.toString(16).padStart(2, '0')).join('');
  result.textContent = data;
  if (parent !== window) parent.postMessage(data, '*');
}

// This is an in-memory transport for the production components, never a real login or dispatch.
const cxId = 'cx-' + '1'.repeat(32);
const ocId = 'oc-' + '2'.repeat(32);
const ocModel = 'opencode/big-pickle';
const privateModel = 'opencode/review-pro';
const editModel = 'opencode/fixture-code-free';
const localId = 'oc-' + '8'.repeat(32);
const secondZen = 'oc-' + '9'.repeat(32);
const localToken = 'a'.repeat(48);
const localScope: OpenCodeLocalProvider = {
  provider:'studio', source:'config', baseURL:'https://models.example.test/v1', models:['studio/org/model:variant'],
};
const fakeKey = 'fixture-only-opaque-value';
export function accountService(writePreview = false, verify = false) {
  const state = {
    enabled: () => true, revoked: false,
    actions: [] as string[], authorized: true, reject: false, refreshes: 0, invalid: false,
    cli: 'managed' as 'managed' | 'local' | 'signed-out' | 'missing', loginBlock: '', ttl: 300_000, denyAdd: false,
    preview: undefined as undefined | { agent?: string; accountId?: string },
  };
  const rows = {
    codex: [{ accountId: cxId, label: 'Work', enabled: true, busy: false }],
    opencode: [{ accountId: ocId, label: 'Work', enabled: true, busy: false },
      ...(verify ? [{accountId:secondZen,label:'Research',enabled:true,busy:false}] : [])] as OpenCodeAccountList['accounts'],
  };
  const operationId = '3'.repeat(32);
  function inventory() {
    const now = Date.now();
    const available = state.cli === 'managed' || state.cli === 'local';
    return Response.json({ fresh: true, checkedAt: now, expiresAt: now + state.ttl, agents: [
      { id: 'codex', label: 'Codex', enabled: true, available, signedIn: available,
        manifest: { ...BUILTIN_AGENT_MANIFESTS.codex, multiAccount: true, implicitAccountId: 'cli' },
        ...(state.cli === 'missing' ? { unavailableReason: 'missing-executable' } : { command: '/fixture/codex' }),
        models: available ? [{ id: 'gpt-5', label: 'GPT-5', efforts: ['medium'] }] : [], probedAt: now,
        accounts: available ? [{ accountId: '', label: 'Blank fixture', signedIn: true },
          { accountId: 'cli', label: 'Implicit fixture', implicit: true, signedIn: state.cli === 'local' },
          ...rows.codex.filter(r => r.enabled).map(r => ({ ...r, signedIn: true, quotaState: 'ok' }))] : [] },
      { id: 'agy', label: 'AGY', enabled: true, available: false, accounts: [], models: [], probedAt: now,
        manifest: BUILTIN_AGENT_MANIFESTS.agy },
      !state.enabled() ? {id:'opencode', label:'OpenCode', enabled:false, available:false, models:[], probedAt:now}
      : projectProbeStatus({ ...BUILTIN_AGENT_MANIFESTS.opencode, multiAccount: true }, {
        id: 'opencode', label: 'OpenCode', command: '/fixture/opencode', version: '2.5.1', enabled: true, available: true, verifiedMcpBridge: 'http',
        declared: { loadSession: true, resume: true, httpMcp: true, image: !writePreview, fork: true },
        accounts: [...rows.opencode.filter(r => r.enabled && !state.revoked).map(r => {
          const paid = verify ? r.paidModels ?? [] : [{model:privateModel,expiresAt:now+60_000}];
          return {accountId:r.accountId,label:r.label,origin:r.local ? 'local' as const : 'zen' as const,
            explicitOnly:true as const,modelsComplete:true,
            models:r.local?.models ?? [ocModel,...paid.map(g=>g.model),...(writePreview ? [editModel] : [])],
            ...(!r.local && {zenPaidUntil:Object.fromEntries(paid.map(g=>[g.model,g.expiresAt]))})};
        }),
          ...(verify ? [] : [{accountId:localId,label:'Studio',origin:'local' as const,explicitOnly:true as const,
            modelsComplete:true,models:['studio/alpha','studio/second']}])],
        models: [
          { id: ocModel, label: 'Big Pickle', efforts: [], openCode:{anonymous:true,price:'free'} },
          ...(writePreview ? [
            { id:editModel, label:'代码助手', efforts:[], imageInput:false, openCode:{anonymous:true,price:'free',nativeChat:true} as const },
            { id:'opencode/fixture-read-free', label:'代码阅读', efforts:[], imageInput:false, openCode:{anonymous:true,price:'free'} as const },
            ...Array.from({length:8},(_,i)=>({id:'opencode/fixture-text-'+i, label:'文本 '+i, efforts:[],
              openCode:{anonymous:true,price:'free'} as const})),
          ] : []),
          { id: privateModel, label: 'Review Pro', efforts: [], openCode:{anonymous:false,price:'paid',origin:'zen'} },
          ...(verify ? rows.opencode.flatMap(r => r.local?.models.map(id=>({id,label:id,efforts:[],
            openCode:{anonymous:false,price:'unknown',origin:'local'} as const})) ?? []) : [
            { id: 'studio/alpha', label: 'Alpha', efforts: [], openCode:{anonymous:false,price:'unknown',origin:'local'} as const },
            { id: 'studio/second', label: 'Second', efforts: [], openCode:{anonymous:false,price:'unknown',origin:'local'} as const },
          ]),
        ], probedAt: now }),
    ] });
  }
  function handle(url: string, init?: RequestInit) {
    const target = new URL(url, 'https://settings.test/');
    if (target.pathname === '/api/octopus/status') {
      if (target.searchParams.has('refresh')) state.refreshes++;
      return inventory();
    }
    if (target.pathname === '/api/octopus/routing/preview') {
      state.preview = JSON.parse(String(init?.body));
      return Response.json({ ok: true, selection: { agent: 'codex', agentLabel: 'Codex', accountId: cxId,
        model: 'gpt-5', writeBoundary: 'read-only', approvalPolicy: 'auto', explanation: { summary: 'Selected ' + cxId, excluded: [] } } });
    }
    const agent = (['codex', 'opencode'] as const).find(id => target.pathname === '/api/octopus/accounts/' + id);
    if (!agent) return;
    const body = JSON.parse(String(init?.body));
    state.actions.push(agent + '/' + body.action);
    if (init?.method !== 'POST' || init.credentials !== 'same-origin' || init.cache !== 'no-store' || init.redirect !== 'error'
        || target.search || target.hash || body.action !== 'add' && Object.hasOwn(body, 'apiKey')) state.invalid = true;
    if (body.action === 'start' && state.loginBlock)
      return Response.json({ error: state.loginBlock, message: fakeKey }, { status: 409 });
    if (state.reject && body.action !== 'add') return Response.json({ error: fakeKey }, { status: 409 });
    if (body.action === 'start') return Response.json({ operationId, verificationUrl: 'https://auth.openai.com/codex/device',
      userCode: 'DEMO-123', expiresAt: Date.now() + 300_000 });
    if (body.action === 'status' || body.action === 'cancel') {
      if (operationId !== body.operationId) state.invalid = true;
      if (body.action === 'status') rows.codex.push({ accountId: 'cx-' + '4'.repeat(32), label: 'Extra', enabled: true, busy: false });
      return Response.json({ status: body.action === 'cancel' ? 'cancelled' : 'succeeded' });
    }
    if (verify && agent === 'opencode' && body.action === 'previewLocal') {
      equal(body,{action:'previewLocal',authorize:true},'Explicit read authorization');
      return Response.json({providers:[
        {...localScope,token:localToken},
        {provider:'other',baseURL:'https://other.example.test/v1',source:'login',models:['other/default'],token:'b'.repeat(48)},
      ],issues:['models']});
    }
    if (verify && agent === 'opencode' && body.action === 'bindLocal') {
      equal(body,{action:'bindLocal',token:localToken,label:'studio',acceptCharges:true},'Bind only the confirmed preview');
      rows.opencode.push({accountId:localId,label:'studio',enabled:true,busy:false,explicitOnly:true,local:localScope});
    } else if (verify && agent === 'opencode' && (body.action === 'grantPaid' || body.action === 'revokePaid')) {
      const grant = body.action === 'grantPaid';
      equal(body,{action:body.action,accountId:secondZen,model:privateModel,...(grant && {confirmCharges:true})},
        'Only the named Zen identity and exact model can change');
      const target = rows.opencode.find(row => row.accountId === secondZen)!;
      target.paidModels = grant ? [{model:privateModel,expiresAt:Date.now()+86_400_000}] : [];
    } else if (body.action === 'add') {
      if (target.protocol !== 'https:' || agent !== 'opencode' || !state.authorized || body.apiKey !== fakeKey ||
          Object.keys(body).sort().join(',') !== 'action,apiKey,label') state.invalid = true;
      if (state.reject || state.denyAdd) return Response.json({ error: fakeKey }, { status: state.denyAdd ? 403 : 409 });
      rows.opencode.push({ accountId: 'oc-' + '5'.repeat(32), label: body.label, enabled: true, busy: false });
    } else if (body.action !== 'list') {
      const item = rows[agent].find(r => r.accountId === body.accountId);
      if (!item) state.invalid = true;
      else if (body.action === 'rename') item.label = body.label;
      else if (body.action === 'setEnabled') item.enabled = body.enabled;
      else if (body.action === 'remove') {
        if (verify) equal(body,{action:'remove',accountId:localId},'Revoke only the new local binding');
        rows[agent].splice(rows[agent].findIndex(r => r.accountId === body.accountId), 1);
      }
      else state.invalid = true;
    }
    return Response.json({ accounts: rows[agent], limit: 8, canSubmitApiKey: state.authorized });
  }
  return { state, handle };
}

async function accountFlow(fixture: Fixture, page: HTMLElement, scenario: string, mock: ReturnType<typeof accountService>) {
  const { state } = mock;
  const { t } = fixture;
  const codex = () => get('[data-agent-id=codex]', page);
  const openCode = () => get('[data-agent-id=opencode]', page);
  const selectTab = async (id: string) => {
    const trigger = get(`[data-agent-tab=${id}]`, page);
    if (trigger.getAttribute('aria-selected') !== 'true') {
      trigger.click();
      await until(() => get(`[data-agent-tab=${id}]`, page).getAttribute('aria-selected') === 'true', `${id} tab selected`);
    }
  };
  const count = (action: string) => state.actions.filter(a => a === action).length;
  const click = (parent: HTMLElement, action: string | RegExp) => button(action, parent).click();
  const manage = async (parent: HTMLElement) => {
    click(parent, /^(管理账号|Manage accounts)$/);
    await until(() => parent.querySelector('.dtr-account-row'), 'read accounts on demand');
    return get('.dtr-accounts', parent);
  };
  const edit = async (parent: HTMLElement, action: string | RegExp) => {
    click(parent, action);
    await until(() => parent.querySelector('.dtr-account-edit'), 'account confirmation');
    return get('.dtr-account-edit', parent);
  };
  const settled = (parent: HTMLElement) => until(() => !parent.querySelector('.dtr-account-edit') &&
    !parent.querySelector('.dtr-accounts > div:first-child button:disabled'), 'account action settled');
  equal(state.actions, [], 'No management requests on initial render');
  check(!page.querySelector('.dtr-accounts, input[type=password]'), 'Management must be lazy');
  check(/Managed account available|受管账号可用/.test(renderedText(codex())), 'Ready through a managed account');
  check(!page.querySelector('.dtr-local-list [data-shared-state=unknown]'), 'Fixture manifests report actual bridge support');
  check(!page.querySelector('.dtr-local-list .dtr-local-shared-detail'), 'Protocol details live only in the shared tools area');
  await selectTab('shared');
  check(!!page.querySelector('.dtr-host-agents .dtr-host-agent-detail'), 'Protocol details live only in the shared tools area');
  await selectTab('codex');
  if (scenario === 'accounts-preview') {
    const list = get('.dtr-local-list', page);
    list.scrollIntoView({ block: 'start', behavior: 'instant' });
    check(list.getBoundingClientRect().height > 0, 'Executor list visible');
    return;
  }
  await selectTab('opencode');
  check(!openCode().querySelector('[data-auto-agent], [data-write-grant]') && openCode().querySelector('.dtr-agent-advanced'),
    'Agents and accounts has advanced controls without duplicate permissions');
  const oc = await manage(openCode());
  check(!/Signed in|已登录|Quota available|额度正常/.test(renderedText(oc)), 'Stored key is not login or quota evidence');
  if (scenario === 'accounts-verify') {
    const waitForRefresh = async (before: number) => {
      await settled(oc);
      await until(() => state.refreshes > before && !button(t('routeRefresh'), page).disabled, 'account catalog refreshed');
    };
    const local = await edit(oc, 'Bind local provider');
    equal(state.actions, ['opencode/list'], 'Opening the panel does not authorize file access');
    check(!local.querySelector('input'), 'No external key or provider supplied by the caller');
    click(local, 'Authorize read and preview');
    await until(() => local.querySelectorAll('input[type=radio]').length === 2, 'synthetic provider choices');
    const providers = Array.from(local.querySelectorAll<HTMLInputElement>('input[type=radio]'));
    check(!providers.some(input=>input.checked) && !local.querySelector('input[type=checkbox]'), 'No implicit provider or consent');
    check(renderedText(local).includes(localScope.models[0]!) && renderedText(local).includes(localScope.baseURL)
      && !renderedText(local).includes('nested paths') && !page.innerHTML.includes(localToken), 'Public scope without token');
    providers[0]!.click();
    await until(() => local.querySelector('input[type=checkbox]'), 'provider-specific consent');
    const accept = () => get<HTMLInputElement>('input[type=checkbox]', local);
    check(button('Confirm binding', local).disabled && !accept().checked, 'Binding needs cost and destination consent');
    accept().click();
    await until(() => !button('Confirm binding',local).disabled, 'binding consent recorded');
    providers[1]!.click();
    await until(() => !accept().checked && button('Confirm binding',local).disabled, 'new destination resets consent');
    providers[0]!.click();
    await until(() => providers[0]!.checked && !accept().checked, 'reselect original provider');
    accept().click();
    await until(() => !button('Confirm binding',local).disabled, 'consent renewed');
    let before = state.refreshes;
    click(local,'Confirm binding');
    await waitForRefresh(before);
    const group = (name:string) => get('[role=group][aria-label="' + name + '"]',oc);
    check(renderedText(group('studio').parentElement!).includes(localScope.models[0]!), 'Bound nested model is visible');
    click(group('studio'),'Revoke binding');
    await until(() => oc.querySelector('.dtr-account-edit'), 'local revoke confirmation');
    check(renderedText(oc).includes('Local configuration and login stay unchanged.'), 'Revocation explains local file retention');
    before = state.refreshes;
    click(oc,'Confirm removal');
    await waitForRefresh(before);
    check(!oc.querySelector('[aria-label=studio]') && !renderedText(oc).includes(localScope.models[0]!), 'Local binding removed');

    click(group('Research'),'Paid models');
    await until(() => oc.querySelector('.dtr-account-edit'), 'Zen consent editor');
    const billing = get('.dtr-account-edit',oc);
    const grant = () => button('Authorize for 24 hours',billing);
    check(grant().disabled && !billing.querySelector('input[type=checkbox]'), 'No default model or grant');
    const choice = get<HTMLElement>('[role=combobox]',billing);
    equal(renderedText(choice),'Select a model','No preselected paid model');
    choice.click();
    const paidOption = () => Array.from(document.querySelectorAll<HTMLElement>('[role=option]'))
      .find(option => visible(option) && renderedText(option) === privateModel);
    await until(paidOption, 'matching Zen catalog option');
    paidOption()!.click();
    await until(() => billing.querySelector('input[type=checkbox]'), 'explicit paid model selected');
    const consent = get<HTMLInputElement>('input[type=checkbox]',billing);
    check(grant().disabled && !consent.checked && renderedText(billing).includes(privateModel + ' with Research')
      && renderedText(billing).includes('without a spending cap'), 'Consent identifies account, model and scope');
    equal(count('opencode/grantPaid'),0,'Choosing a model does not grant permission');
    consent.click();
    await until(() => !grant().disabled, 'grant explicitly enabled');
    before = state.refreshes;
    grant().click();
    await waitForRefresh(before);
    equal(renderedText(button('Paid models',group('Work'))),'Paid models','Other Zen account unchanged');
    click(group('Research'),'Paid models (1)');
    await until(() => oc.querySelector('.dtr-account-edit'), 'active Zen grant');
    check(renderedText(oc).includes('Expires') && renderedText(oc).includes('Requests already sent may incur charges.'), 'Grant expiry and revoke warning visible');
    before = state.refreshes;
    click(oc,'Revoke ' + privateModel);
    await waitForRefresh(before);
    check(button('Paid models',group('Research')).isConnected,'Selected Zen grant revoked');
    equal(state.actions,['list','previewLocal','bindLocal','remove','grantPaid','revokePaid'].map(a=>'opencode/'+a),
      'Exactly one explicit action per change');
    check(!state.invalid && !page.innerHTML.includes(localToken) && !page.innerHTML.includes(fakeKey) && !fixture.writes.length,
      'No credentials, tokens or implicit routing changes');
    return;
  }
  const narrow = scenario.includes('narrow') || scenario.includes('mobile');
  if (scenario === 'accounts-http') {
    check(renderedText(oc).includes('HTTPS') && !oc.querySelector('input'), 'Remote HTTP refuses collection');
    equal(state.actions, ['opencode/list'], 'No key sent over HTTP');
    return;
  }
  if (narrow || scenario.includes('preview')) {
    const form = await edit(oc, '添加账号');
    await until(() => oc.querySelector('input[type=password]'), 'secure mobile key field');
    check(get<HTMLInputElement>('input[type=password]', oc).value === '', 'Never prefill a key');
    const clearOfFooter = (el: HTMLElement, action: string) => {
      const rect = el.getBoundingClientRect();
      const footer = get('.dtr-footer', page).getBoundingClientRect();
      check(rect.height > 0 && rect.top >= 0 && rect.bottom <= Math.min(innerHeight, footer.top), action + ' visible above save bar');
    };
    if (narrow) {
      equal(innerWidth, 360, 'Genuine account manager mobile viewport');
      check(page.scrollWidth <= page.clientWidth + 1 && oc.scrollWidth <= oc.clientWidth + 1, 'Mobile account layout overflow');
      clearOfFooter(get('input:not([type=password])', form), 'Name field');
      clearOfFooter(button('确认', form), 'Confirm');
    }
    if (scenario.includes('preview')) return;
    press(get('input[type=password]', oc), 'Escape');
    await settled(oc);
    await until(() => document.activeElement === button('添加账号', oc), 'Cancel returns focus to trigger');
    clearOfFooter(button('添加账号', oc), 'Restored focus');
    const mobileName = '手机测试账号';
    const fill = (editor: HTMLElement) => {
      const key = get<HTMLInputElement>('input[type=password]', editor);
      check(!key.name && !key.value && key.autocomplete === 'new-password', 'Dedicated empty mobile key field');
      key.value = fakeKey;
      const submit = button('确认', editor);
      submit.click(); submit.click();
      check(String(key.value) === '', 'Mobile key cleared synchronously');
    };
    const attempt = await edit(oc, '添加账号');
    get<HTMLInputElement>('input:not([type=password])', attempt).value = mobileName;
    state.reject = true;
    fill(attempt);
    await settled(oc);
    const failure = get('[role=alert]', oc);
    const retry = button('重试并重新输入密钥', oc);
    clearOfFooter(failure, 'Failure notice');
    clearOfFooter(retry, 'Retry button');
    check(document.activeElement === retry && renderedText(failure).includes(mobileName), 'Public name preserved with focused retry');
    check(!oc.querySelector('input[type=password]') && !page.innerHTML.includes(fakeKey), 'No secret left on failure');
    equal(count('opencode/add'), 1, 'Failed mobile attempt submitted once');
    state.reject = false;
    retry.click();
    await until(() => oc.querySelector('input[type=password]') === document.activeElement, 'Retry focuses a fresh key input');
    equal(count('opencode/add'), 1, 'A retry cannot replay the key');
    equal(count('opencode/list'), 2, 'Check for an uncertain prior addition before retry');
    const again = get('.dtr-account-edit', oc);
    equal(get<HTMLInputElement>('input:not([type=password])', again).value, mobileName, 'Legal name restored');
    clearOfFooter(get('input[type=password]', again), 'Fresh key field');
    clearOfFooter(button('确认', again), 'Retry confirmation');
    fill(again);
    await settled(oc);
    equal(count('opencode/add'), 2, 'Only explicit mobile submissions send a new key');
    check(!state.invalid && !page.innerHTML.includes(fakeKey) && !oc.querySelector('input[type=password]'), 'Mobile secret isolation');
    const next = button('前往场景路由', oc);
    clearOfFooter(next, 'Route entry');
    clearOfFooter(get('[role=status]', oc), 'Saved notice');
    check(document.activeElement === next && renderedText(oc).includes('选择 OpenCode 模型'), 'Saved account explains how to bind');
    next.click();
    await until(() => document.activeElement === page.querySelector('h3[id$="-scenario-routing"]'), 'Jump to inline routing without leaving');
    check(!page.querySelector('[data-status=dirty]') && !fixture.writes.length, 'Jump leaves the routing draft unchanged');
    return;
  }
  const refresh = async () => {
    const prev = count('opencode/list');
    click(oc, 'Refresh accounts');
    await until(() => count('opencode/list') > prev, 'account reload requested');
    await settled(oc);
  };
  state.authorized = false;
  await refresh();
  check(!oc.querySelector('input') && renderedText(oc).includes('host does not accept keys'), 'Host denied collection');
  state.authorized = true;
  await refresh();
  const add = async () => {
    const form = await edit(oc, 'Add account');
    get<HTMLInputElement>('input:not([type=password])', form).value = 'Extra';
    const key = get<HTMLInputElement>('input[type=password]', form);
    check(key.value === '' && !key.name && key.autocomplete === 'new-password', 'Key must never come from saved state');
    key.value = fakeKey;
    const submit = button('Confirm', form);
    submit.click(); submit.click();
    check(String(key.value) === '', 'Clear the password synchronously');
    await settled(oc);
    check(!page.innerHTML.includes(fakeKey) && !JSON.stringify(fixture.writes).includes(fakeKey), 'Secret reflected');
  };
  state.reject = true;
  await add();
  check(oc.querySelector('[role=alert]') && !oc.querySelector('input[type=password]'), 'Safe failure and cleared key');
  state.reject = false;
  await refresh();
  await add();
  equal(count('opencode/add'), 2, 'One submission per confirmation');
  check(renderedText(oc).includes('Extra'), 'New label visible');
  check(renderedText(oc).includes('Choose an OpenCode model in Scenario routing'), 'Explicit binding guidance');
  const first = () => get('.dtr-account-row', oc);
  const rename = await edit(oc, 'Rename');
  get<HTMLInputElement>('input', rename).value = 'Named';
  press(get('input', rename), 'Enter');
  await settled(oc);
  check(renderedText(first()).includes('Named'), 'Rename from keyboard');
  const disable = await edit(oc, 'Disable');
  check(renderedText(disable).includes('existing sessions') && renderedText(disable).includes(t('routeGlobal')), 'Show sessions and affected bindings');
  click(disable, 'Confirm');
  await settled(oc);
  click(await edit(oc, 'Enable'), 'Confirm');
  await settled(oc);
  const remove = await edit(oc, 'Remove');
  check(renderedText(remove).includes('cannot resume'), 'Removal warning');
  click(remove, 'Cancel');
  await settled(oc);
  equal(count('opencode/remove'), 0, 'Cancellation has no side effects');
  click(await edit(oc, 'Remove'), 'Confirm removal');
  await settled(oc);
  equal(count('opencode/remove'), 1, 'Remove is submitted once');
  equal(Array.from(oc.querySelectorAll('.dtr-account-row strong'), node => node.textContent), ['Extra'],
    'Only the other account remains after removing Named');
  state.reject = true;
  click(oc, 'Refresh accounts');
  await until(() => oc.querySelector('[role=alert]'), 'Account API unavailable');
  check(openCode().dataset.agentState === 'ready' && !page.innerHTML.includes(fakeKey), 'Default still usable after management failure');
  state.reject = false;
  await refresh();
  const denied = await edit(oc, 'Add account');
  get<HTMLInputElement>('input:not([type=password])', denied).value = 'Denied';
  get<HTMLInputElement>('input[type=password]', denied).value = fakeKey;
  state.denyAdd = true;
  click(denied, 'Confirm');
  await settled(oc);
  check(!oc.querySelector('input[type=password]') && renderedText(oc).includes('Reconnect') && !page.innerHTML.includes(fakeKey),
    'Losing host permission closes collection with an actionable message');
  state.denyAdd = false;
  state.ttl = 800;
  await refresh();
  const expiring = await edit(oc, 'Add account');
  const expiredKey = get<HTMLInputElement>('input[type=password]', expiring);
  expiredKey.value = fakeKey;
  await until(() => !expiredKey.isConnected && oc.querySelector('[role=alert]'), 'Expired detection closes collection');
  check(!expiredKey.value && renderedText(oc).includes('Refresh accounts'), 'Expiry clears the field and suggests refresh');
  equal(count('opencode/add'), 3, 'No automatic submission on permission or probe changes');
  state.ttl = 300_000;
  await refresh();
  await selectTab('codex');
  let cx = await manage(codex());
  const start = async () => {
    const form = await edit(cx, 'Add account');
    const trigger = button('Get device code', form);
    trigger.click(); trigger.click();
    await until(() => form.querySelector('.dtr-device-code'), 'Device challenge');
    equal(get<HTMLAnchorElement>('a', form).hostname, 'auth.openai.com', 'Official host');
    equal(document.body.innerText.split('DEMO-123').length, 2, 'Code appears only in the device prompt');
    return form;
  };
  click(await start(), 'Cancel sign-in');
  await settled(cx);
  await start();
  click(codex(), 'Close accounts');
  await until(() => count('codex/cancel') === 2 && !codex().querySelector('.dtr-accounts'), 'Closing cancels login');
  cx = await manage(codex());
  await start();
  await until(() => renderedText(cx).includes('Extra') && !cx.querySelector('.dtr-device-code'), 'Success reloads list and clears code');
  equal(count('codex/start'), 3, 'No duplicate logins');
  equal(count('codex/status'), 1, 'No polling after cancel');
  check(!state.invalid && state.refreshes >= 6, 'Validated transport and saved discovery refresh');
  equal(fixture.writes, [], 'Account management never saves settings');
  check(!page.querySelector('[data-status=dirty]'), 'Account changes are separate from routing drafts');
  click(codex(), 'Close accounts');
  const detect = async (mode: typeof state.cli, expected: string) => {
    state.cli = mode;
    const refreshButton = button(t('localAgentsRefresh'), page);
    refreshButton.click();
    await until(() => !refreshButton.disabled && renderedText(codex()).includes(expected), 'Refresh Codex ' + mode);
  };
  await detect('local', 'No additional account needed');
  await detect('signed-out', 'Add Codex account');
  const beforeLogin = count('codex/start');
  click(codex(), 'Add Codex account');
  await until(() => codex().querySelector('.dtr-account-edit'), 'Directly enter sign-in confirmation');
  equal(count('codex/start'), beforeLogin, 'Opening the add flow never requests a code');
  state.loginBlock = 'account_isolation_busy';
  click(codex(), 'Get device code');
  await until(() => codex().querySelector('[role=alert]')?.textContent?.includes('Close AGY sessions'), 'Safe recovery instructions');
  check(!page.innerHTML.includes(fakeKey), 'Raw login diagnostics never reach the page');
  state.loginBlock = '';
  click(codex(), 'Close accounts');
  await detect('missing', t('localAgentsActionFixPath'));
  const pathInput = get<HTMLInputElement>('.dtr-agent-advanced input', page);
  for (const step of ['closed', 'open']) {
    const fix = button(t('localAgentsActionFixPath'), codex());
    fix.scrollIntoView({ block: 'center' });
    fix.focus();
    fix.click();
    await until(() => document.activeElement === pathInput && pathInput.getBoundingClientRect().top > 0 &&
      pathInput.getBoundingClientRect().bottom < get('.dtr-footer', page).getBoundingClientRect().top, 'Focus path when advanced is ' + step);
  }
  await selectTab('agy');
  equal(Array.from(page.querySelectorAll('button')).filter(b => b.textContent === t('localAgentsAgyOverrideClear')).length, 1,
    'Only one action clears the ignored AGY override');
  await selectTab('codex');
  await detect('managed', 'Managed account available');
  await manage(codex());
  await accountPickers(fixture, page, mock);
}

async function accountPickers(fixture: Fixture, page: HTMLElement, { state }: ReturnType<typeof accountService>) {
  const { t } = fixture;
  async function choose(trigger: HTMLElement, label: string, inspect?: (labels: string[]) => void) {
    check(trigger.isConnected && !trigger.matches(':disabled'), 'Unavailable picker for ' + label + ': ' + trigger.outerHTML.slice(0,280));
    trigger.focus();
    press(trigger, 'Enter');
    await until(() => document.querySelector('[role=option]'), 'keyboard opens choices for ' + label + ': ' + trigger.outerHTML.slice(0,280));
    const rows = Array.from(document.querySelectorAll<HTMLElement>('[role=option]'));
    const names = rows.map(option => renderedText(get('.oct-sel-option-label', option)));
    inspect?.(names);
    equal(names.filter(name => name === label).length, 1, 'One matching choice for ' + label);
    rows[names.indexOf(label)]!.click();
    await until(() => !document.querySelector('[role=option]'), 'choice committed');
  }
  button(t('octopusLaunchRouting'), page).click();
  const main = fixture.mount('account-workbench', 'main');
  await until(() => main.querySelector('.oct-sim-notice'), 'real saved-only simulator mounted');
  const form = get<HTMLFormElement>('.oct-form', main);
  get<HTMLDetailsElement>('.dtr-editor > details.dtr-section:has(.oct-sim-notice)', main).open = true;
  const submit = button(t('octopusSimulate'), form);
  await choose(button(t('octopusAccount'), form), 'Codex · Work', labels => {
    check(labels.includes('Codex · Extra') && labels.includes('OpenCode · Extra'), 'Disambiguate matching executor labels');
    check(!labels.some(s => /Blank fixture|Implicit fixture|cx-|oc-|^$/.test(s)), 'Never offer an opaque or implicit account');
  });
  await until(() => !submit.disabled, 'pinned simulation available');
  submit.click();
  await until(() => state.preview && !submit.disabled && form.querySelector('section[aria-live=polite] strong')?.textContent?.includes('Work'),
    'simulation result rendered for the selected account');
  check(state.preview?.agent === 'codex' && state.preview?.accountId === cxId, 'Pin includes matching executor');
  check(!renderedText(form).includes(cxId), 'No opaque identifier in simulation');
  await choose(button(t('octopusExecutor'), form), 'OpenCode');
  check(submit.disabled && form.querySelector('[role=alert]'), 'Switching executor cannot replace a pin');
  await choose(button(t('octopusAccount'), form), 'Default without a key');
  check(!submit.disabled, 'Explicitly clearing restores default dispatch');
  await choose(button(t('octopusExecutor'), form), 'Codex');
  await choose(button(t('octopusAccount'), form), 'Codex · Work');
  const accounts = get('[data-accounts=codex]', page);
  button('Disable', accounts).click();
  await until(() => accounts.querySelector('.dtr-account-edit'), 'disable pinned account');
  button('Confirm', accounts).click();
  await until(() => submit.disabled && form.querySelector('[role=alert]') && renderedText(accounts).includes('Disabled'), 'refresh invalidates form pin');
  check(!renderedText(form).includes(cxId), 'Stale pin retains its readable label');
  const scenario = get('.dtr-scenario-row:not(.dtr-scenario-head)', main);
  const primary = get('.dtr-scenario-cell', scenario);
  await choose(get('[role=combobox]', primary), 'OpenCode / ' + ocModel);
  await until(() => primary.querySelectorAll('[role=combobox]').length === 2, 'separate account selector for chosen model');
  await choose(primary.querySelectorAll<HTMLElement>('[role=combobox]')[1]!, 'Extra');
  equal(fixture.writes.length, 0, 'Picker changes are drafts');
  await until(() => !button(t('save'), main).disabled, 'scenario pin can be saved');
  button(t('save'), main).click();
  await until(() => fixture.writes.length === 1, 'scenario pin persisted');
  const pinned = fixture.saved().scenarioRoutes?.['frontend-visual']?.primary;
  check(pinned?.channel === 'local' && pinned.agent === 'opencode' && pinned.accountId === 'oc-' + '5'.repeat(32), 'Persisted named account');
  check(!JSON.stringify(fixture.writes).includes(fakeKey), 'No key in settings writes');
}

async function firstOpenCodeFlow(fixture: Fixture, page: HTMLElement, { state }: ReturnType<typeof accountService>,
  capture?: 'picker' | 'access') {
  const { t, saved } = fixture;
  const save = async () => {
    const next = fixture.writes.length + 1;
    await until(() => !button(t('save'), page).disabled, 'valid draft');
    button(t('save'), page).click();
    await until(() => fixture.writes.length === next && page.querySelector('[data-status=saved]'), 'settings persisted');
  };
  const primary = () => get('.dtr-scenario-row:not(.dtr-scenario-head) .dtr-scenario-cell', page);
  const model = () => get<HTMLButtonElement>('[role=combobox]', primary());
  const options = () => Array.from(document.querySelectorAll<HTMLElement>('.oct-sel-option'));
  const auto = (id = 'opencode') => get<HTMLInputElement>(`.dtr-participants input[data-auto-agent="${id}"]`, page);
  equal([...page.querySelectorAll<HTMLInputElement>('[data-auto-agent]')].map(node => [node.dataset.autoAgent,node.checked,node.disabled]),
    [['codex',true,false],['agy',true,false],['opencode',false,true]], 'One automatic routing list, with compatible defaults');
  equal([...page.querySelectorAll<HTMLElement>('[data-write-agent]')].map(node=>node.dataset.writeAgent),
    ['codex','agy','opencode'], 'All executors show policy applicability');
  check(!saved().scenarioRoutes && !saved().localAgents, 'Start with no configured executors or routes');
  get('[data-agent-tab=opencode]', page).click();
  await until(() => page.querySelector('[data-agent-id=opencode] [role=switch][aria-checked=false]'), 'OpenCode off by default');
  get('[data-agent-id=opencode] [role=switch]', page).click();
  await save();
  check(state.enabled() && !saved().scenarioRoutes && !auto().checked, 'Enable alone does not create routes or opt in');
  await until(() => page.querySelector('[data-agent-tab=opencode][data-tab-tone=ready]'), 'OpenCode discovered after enable');
  const refresh = async () => {
    const count = state.refreshes;
    button(t('routeRefresh'), page).click();
    await until(() => state.refreshes > count && !button(t('routeRefresh'), page).disabled, 'fresh status');
  };
  await refresh();
  if (capture) {
    const mobile = capture === 'access';
    const policy = t(mobile ? 'localAgentsWritePolicyDirect' : 'localAgentsWritePolicyWorktree');
    const radio = Array.from(page.querySelectorAll<HTMLButtonElement>('.dtr-local-write-grid [role=radio]'))
      .find(node => get('.dtr-mode-title',node).textContent === policy);
    check(radio, 'Write policy control available');
    radio.click();
    const access = get('[data-write-agent=opencode]', page);
    await until(() => access.querySelector('[data-write-grant]'), 'Matching grant in Work style');
    const checkbox = (label:string) => get<HTMLInputElement>('input[aria-label="' + label + '"]', access);
    const grant = checkbox(t(mobile ? 'ocDirectGrant' : 'ocTreeGrant'));
    await until(() => !grant.disabled, 'matching OpenCode write switch enabled');
    grant.click();
    const hint = t(mobile ? 'ocDirectTurn' : 'ocTreeTurn');
    await until(() => renderedText(access).includes(hint), 'write eligibility without image support');
    auto().click();
    await until(() => auto().checked, 'shared automatic routing setting');
    await save();
    check(saved().localAgents?.agents.opencode?.[mobile ? 'directWrite' : 'nativeWrite'], 'Write opt-in persisted');
    if (mobile) {
      equal(innerWidth,360,'Mobile access viewport');
      get('.dtr-local-write-grid', page).scrollIntoView({block:'start',behavior:'instant'});
      if (grant.getBoundingClientRect().bottom > get('.dtr-footer',page).getBoundingClientRect().top)
        access.scrollIntoView({block:'center',behavior:'instant'});
      check(visible(grant) && grant.checked && page.scrollWidth <= page.clientWidth + 1,'Visible mobile write controls without overflow');
      return;
    }
    const positionPicker = async () => {
      const trigger = model();
      page.scrollTop += trigger.getBoundingClientRect().top - Math.round(innerHeight * 0.32);
      await until(() => hitVisible(trigger), 'model trigger positioned inside the settings viewport');
    };
    const hitVisible = (node:HTMLElement) => {
      const r = node.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth &&
        node.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2));
    };
    const editOption = () => options().find(row => renderedText(row).includes(editModel));
    await positionPicker();
    model().click();
    await until(() => editOption(), 'synthetic OpenCode edit option');
    editOption()!.click();
    await until(() => renderedText(primary()).includes(hint) && renderedText(primary()).includes(t('routeKeylessDefault')),
      'keyless worktree selection with separate account control');
    await positionPicker();
    model().click();
    await until(() => editOption(), 'reopen selected model');
    const filters = get('.oct-sel-filters');
    const zen = button('OpenCode · opencode', filters);
    if (innerWidth <= 360) {
      check(filters.scrollWidth > filters.clientWidth, 'Provider tabs can scroll on mobile');
      filters.scrollLeft = filters.scrollWidth;
      check(filters.scrollLeft > 0, 'Provider bar scrolls horizontally');
      button('OpenCode · studio',filters).click();
      await until(() => options().length === 2 && options().every(row=>renderedText(row).includes('studio/')), 'mobile provider switch');
    }
    zen.click();
    await until(() => zen.getAttribute('aria-pressed') === 'true' && hitVisible(zen) && !!editOption(), 'selected filter visible');
    const list = get('.oct-sel-list');
    check(list.scrollHeight > list.clientHeight, 'long model list is scrollable');
    list.scrollTop = list.scrollHeight;
    check(list.scrollTop > 0, 'model list scrolls independently');
    const search = get<HTMLInputElement>('.oct-sel-search-input');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(search,'代码');
    search.dispatchEvent(new Event('input',{bubbles:true}));
    await until(() => options().length === 2 && editOption()?.getAttribute('aria-selected') === 'true', 'filtered selected edit model');
    check(options().some(row=>renderedText(row).includes(t('ocWriteCapable'))) &&
      options().some(row=>renderedText(row).includes(t('localAgentsReadOnlyTag'))), 'Write and read-only model labels');
    // Wait for React effects and popover sizing before allowing a screenshot.
    const menu = get('.oct-sel-menu');
    const ready = () => {
      const r = menu.getBoundingClientRect();
      const anchor = model().getBoundingClientRect();
      const gap = Math.min(Math.abs(r.top-anchor.bottom),Math.abs(r.bottom-anchor.top));
      return r.width >= 280 && r.height >= 140 && gap <= 9 && getComputedStyle(menu).opacity === '1' &&
        [model(),menu,search,zen,...options()].every(hitVisible) && search.value === '代码' &&
        zen.getAttribute('aria-pressed') === 'true' && editOption()?.getAttribute('aria-selected') === 'true';
    };
    await until(ready,'visible, anchored picker with search, provider and selected model');
    const rect = menu.getBoundingClientRect();
    await new Promise(resolve => setTimeout(resolve,160));
    const final = menu.getBoundingClientRect();
    check(ready() && Math.abs(final.y-rect.y)<1 && Math.abs(final.x-rect.x)<1,'Stable screenshot geometry');
    return;
  }
  const policy = (key: Parameters<Translate>[0]) => Array.from(page.querySelectorAll<HTMLButtonElement>('.dtr-local-write-grid [role=radio]'))
    .find(node => get('.dtr-mode-title',node).textContent === t(key))!;
  const grant = () => get<HTMLInputElement>('[data-write-agent=opencode] [data-write-grant=nativeWrite]',page);
  policy('localAgentsWritePolicyWorktree').click();
  await until(() => page.querySelector('[data-write-grant=nativeWrite]'), 'Matching worktree authorization');
  check(!grant().checked && !page.querySelector('[data-write-grant=directWrite]'), 'Policy change never grants permission');
  grant().click();
  await until(() => grant().checked && renderedText(get('.dtr-status',page)).includes(t('octopusBasics')), 'Work style draft');
  await save();
  check(saved().localAgents?.agents.opencode?.nativeWrite, 'Worktree authorization persisted');
  policy('localAgentsWritePolicyDirect').click();
  await until(() => page.querySelector('[data-write-grant=directWrite]'), 'Direct policy selected');
  check(!get<HTMLInputElement>('[data-write-grant=directWrite]',page).checked && grant().checked && !grant().disabled,
    'Existing inactive permission is revocable');
  grant().click();
  await until(() => !grant().checked, 'Stored grant revoked in the draft');
  policy('localAgentsWritePolicyReadOnly').click();
  await until(() => policy('localAgentsWritePolicyReadOnly').getAttribute('aria-checked') === 'true', 'Read-only restored');
  await save();
  check(!saved().localAgents?.agents.opencode?.nativeWrite && !saved().localAgents?.agents.opencode?.directWrite, 'Revocation persisted');
  for (const id of ['codex','agy']) {
    const input = auto(id);
    input.focus();
    input.click();
    await until(() => !auto(id).checked && document.activeElement === input, id + ' opt-out and stable focus');
  }
  equal(renderedText(get('.dtr-status',page)), t('dirtySectionsPrefix', { sections: t('octopusRouting') }), 'Participation changes only routing');
  model().click();
  await until(() => options().some(row => renderedText(row).includes(privateModel)), 'discovery supplied the new model');
  button('OpenCode · studio', get('.oct-sel-filters')).click();
  await until(() => options().length === 2 && options().every(row => renderedText(row).includes('studio/')), 'filter by actual provider');
  check(options().some(row => renderedText(row).includes(t('routeUnknownPrice'))), 'Unknown price shown');
  button('OpenCode · opencode', get('.oct-sel-filters')).click();
  await until(() => options().some(row => renderedText(row).includes(privateModel)), 'switch to Zen models');
  const search = get<HTMLInputElement>('.oct-sel-search-input');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, 'REVIEW PRO');
  search.dispatchEvent(new Event('input', {bubbles:true}));
  await until(() => options().length === 1 && renderedText(options()[0]!).includes(privateModel), 'case-insensitive label search');
  check([t('routePaid'),t('routeAccountOnly')].every(text => renderedText(options()[0]!).includes(text)), 'Account and price shown');
  options()[0]!.click();
  await until(() => primary().querySelectorAll('[role=combobox]').length === 2, 'account picker appeared');
  check(button(t('save'), page).disabled && renderedText(primary()).includes(t('routeNeedsAccount')), 'No implicit pin for a paid model');
  primary().querySelectorAll<HTMLElement>('[role=combobox]')[1]!.click();
  await until(() => options().some(row => renderedText(row).includes('Work')), 'compatible accounts');
  options().find(row => renderedText(row).includes('Work'))!.click();
  await until(() => renderedText(primary()).includes('Work') && !button(t('save'), page).disabled, 'account binding staged');
  auto().click();
  await until(() => auto().checked, 'opt-in staged');
  await save();
  equal(saved().scenarioRoutes, {'frontend-visual':{primary:{channel:'local', agent:'opencode', model:privateModel, accountId:ocId}}}, 'Exact persisted route');
  check(saved().localAgents?.agents.opencode?.autoParticipate, 'Independent opt-in saved');
  fixture.unmount('fixture');
  fixture.mount('fixture', 'settings.section');
  await until(() => page.querySelector('.oct-launch > details > summary'), 'reopen settings');
  get('.oct-launch > details > summary', page).click();
  await until(() => page.querySelector('.dtr-scenario-cell') && renderedText(primary()).includes('Work'), 'binding restored');
  check(auto().checked && renderedText(model()).includes(privateModel), 'selection restored after remount');
  for (const id of ['codex','agy']) {
    check(!auto(id).checked && saved().localAgents?.agents[id]?.autoParticipate === false, id + ' opt-out survives remount');
  }
  state.revoked = true;
  await refresh();
  await until(() => renderedText(primary()).includes(t('routeStaleAccount')), 'Revoked binding stays visible');
  check(!renderedText(primary()).includes(ocId), 'No opaque account ID in stale binding');
  equal(fixture.writes.length, 4, 'Refresh never replaces a binding');
}
