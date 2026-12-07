// Real browser scenario, bundled and invoked by scripts/test-ui-settings.mjs.
// Credentials, Host APIs, and dispatch are intentionally absent from this fixture.
import { createDefaultRoutingConfig, type RoutingConfig } from '../src/core/routing-policy.ts';
import { formatAtlasCopy, type AtlasCopyKey } from '../src/ui/capability-atlas-copy.ts';
import type { ModelAuthorizationForm, Route } from '../src/ui/model-grants.ts';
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
function labeledArea(parent: ParentNode, label: string): HTMLElement {
  const area = [...parent.querySelectorAll<HTMLElement>('[aria-label], [aria-labelledby]')].find(node => {
    const name = node.getAttribute('aria-label') ?? node.getAttribute('aria-labelledby')?.split(/\s+/)
      .map(id => document.getElementById(id)?.textContent?.trim()).join(' ');
    return visible(node) && name === label;
  });
  check(area, `Missing visible area ${label}`);
  return area;
}
function definition(parent: ParentNode, label: string): HTMLElement {
  const term = [...parent.querySelectorAll<HTMLElement>('dt')].find(node => visible(node) && renderedText(node) === label);
  const value = term?.nextElementSibling;
  check(value instanceof HTMLElement && value.tagName === 'DD' && visible(value), `Missing visible definition for ${label}`);
  return value;
}
function button(label: string | RegExp, parent: ParentNode = document): HTMLButtonElement {
  const match = [...parent.querySelectorAll<HTMLButtonElement>('button')].find(node => {
    const name = node.getAttribute('aria-label') ?? renderedText(node);
    return visible(node) && (typeof label === 'string' ? name === label : label.test(name));
  });
  check(match, `Missing visible button ${label}`);
  return match;
}
function press(node: HTMLElement, key: string) {
  node.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}
function value(node: HTMLInputElement, next: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(node, next);
  node.dispatchEvent(new InputEvent('input', { data: next, bubbles: true, inputType: 'insertText' }));
}
async function until(predicate: () => unknown, description: string) {
  const start = Date.now();
  while (!predicate()) {
    check(Date.now() - start < 2000, `Timed out: ${description}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
function inViewport(node: Element, label: string) {
  const { left, right, top, bottom, width, height } = node.getBoundingClientRect();
  check(width > 0 && height > 0 && left >= -1 && right <= innerWidth + 1 && top >= -1 && bottom <= innerHeight + 1,
    `${label} clipped: [${left}, ${top}, ${right}, ${bottom}] in ${innerWidth}×${innerHeight}`);
  const hit = document.elementFromPoint(left + width / 2, top + Math.min(height / 2, 12));
  check(hit && node.contains(hit), `${label} is covered by ${hit?.tagName ?? 'nothing'}`);
}

function setup(legacy: boolean, locale: 'zh' | 'en', paired = false, availability = false) {
  const initial = createDefaultRoutingConfig();
  initial.builtins.quick = { binding: retained };
  if (legacy) Object.assign(initial, { reviewed: legacyPolicy, candidatePool: legacyPool });
  if (availability) {
    initial.smart = { mode: 'best-effort', reviewer: legacyPolicy.reviewer };
    initial.candidatePool = [{ provider: acp, model: neon, effort: 'low' }, { provider: acp, model: neon, effort: 'high' }, { provider: acp, model: defaultOnly }];
    initial.builtins.quick = { enabled: true, binding: { ...retained, provider: acp, model: neon } };
  }
  const writes: { ops: readonly RoutingMutation[]; revision: number }[] = [];
  const events = new Map<string, Set<Disposer>>();
  const unsubs = new Set<Disposer>();
  const pendingReads: Array<ReturnType<typeof Promise.withResolvers<{ok:true;value:typeof catalog}>>> = [];
  function holdRead() {
    const gate=Promise.withResolvers<{ok:true;value:typeof catalog}>();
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
  const reconnectRevision = Promise.withResolvers<void>();
  const subscriptions = new Set<Disposer>();
  const stopEffects: Disposer[] = [];
  const catalogReads: string[] = [];
  const slots = new Map<string, { options: Record<string, unknown>; component: unknown }>();
  const grantListeners = new Set<Disposer>();
  let grantSnapshot = { status: 'ready', writable: true, revision: 10, value: { enabled: true, allowedModels: [{ provider: retained.provider, model: retained.model }] as Route[] } };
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
    return {ok:true,value:{writable:true,namespaces:[{ns:'team-router',revision:form.snapshot.revision,value:form.snapshot.value}]}};
  }};
  const context = {
    effect(start: () => Disposer) { stopEffects.push(start()); },
    inject(keys:string[], run:(child:unknown)=>void) {
      if (paired && keys.includes('remote.settings')) run({remote:{settings:remoteSettings},effect:context.effect});
      if (availability && keys.includes('remote.pluginManager')) run({remote:{pluginManager},effect:context.effect});
    },
    get() { return undefined; }, on: subscribeEvent,
    locale: {
      bind: () => t,
      register(_ns: string, copies: Record<'zh' | 'en', Record<string, string>>) {
        dictionary = copies[locale]; return () => { dictionary = undefined; };
      },
    },
    configForms: {
      get(id: string) {
        if (id === 'team-router') return form;
        check(id === grantsId, `Unexpected configForms.get(${id})`);
        return {
          getSnapshot: () => grantSnapshot,
          subscribe(listener: Disposer) { grantListeners.add(listener); return () => { grantListeners.delete(listener); }; },
          async mutate(ops: Parameters<ModelAuthorizationForm['mutate']>[0], revision: number) {
            equal(revision, grantSnapshot.revision, 'Grant revision must be current');
            const next = { ...grantSnapshot.value };
            for (const op of ops) {
              if (op.value === true) next.enabled = true;
              else next.allowedModels = structuredClone(op.value);
            }
            grantSnapshot = { ...grantSnapshot, revision: revision + 1, value: next };
            for (const listener of grantListeners) listener();
            return true;
          },
        };
      },
      whileServed(ids: string[], register: () => Disposer) { equal(ids, ['team-router'], 'Expected routing namespace'); return register(); },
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
  check(globals.dtrTestClient.id === 'dsh-team-router', 'Unexpected browser module ID');
  globals.dtrTestClient.factory(id => {
    check(Object.hasOwn(globals.dtrTestRuntime, id), `Unexpected browser module import ${id}`);
    return globals.dtrTestRuntime[id];
  }).apply(context);
  const section = slots.get('settings.section');
  equal(section?.options.id, 'team-router', 'Client did not register the Team Router Settings section');
  equal(slots.get('plugins.bundle.config')?.options.key, 'dsh-team-router', 'Bundle details slot key changed');
  const root = dom.createRoot(get('#fixture'));
  root.render(react.createElement(section!.component, { t }));
  let second: ReturnType<typeof dom.createRoot> | undefined;
  if(paired){
    const el=document.createElement('div');el.id='bundle-detail';document.body.append(el);
    second=dom.createRoot(el);
    second.render(react.createElement(slots.get('plugins.bundle.config')!.component,{t}));
  }
  return {
    t, initial, writes, catalogReads, initialRead, holdRead, reconnectRevision,
    enableAgyBundle() { bundleEnabled = true; },
    restoreCatalog() { servedCatalog.groups = structuredClone(catalog.groups); },
    readGrants: () => grantSnapshot,
    emit:(event:string)=>events.get(event)?.forEach(listener=>listener()),
    refuse:()=>{refuseNextSave=true;},

    saved: (): RoutingConfig => form.snapshot.value.routing,
    dispose() {
      root.unmount(); second?.unmount();
      for (const stop of stopEffects.reverse()) stop();
      equal([subscriptions.size, unsubs.size, slots.size], [0, 0, 0], 'Slot unmount leaked fixture subscriptions');
    },
  };
}

type Fixture = ReturnType<typeof setup>;
const trigger = () => get<HTMLButtonElement>('button.dtr-pool-trigger');
const smartToggle = (parent: ParentNode = document) => get<HTMLButtonElement>('.dtr-smart-toggle-wrap button[role=switch]', parent);
const reviewerSelect = (parent: ParentNode = document) => get<HTMLSelectElement>('select.dtr-reviewer-select', parent);
const smartRadio = () => get<HTMLInputElement>('input[type=radio][value=smart]');
const fixedRadio = () => get<HTMLInputElement>('input[type=radio][value=fixed]');
const routePane = () => get<HTMLElement>('[role=tabpanel][id$="-routing-pane"]');
const poolChips = () => [...document.querySelectorAll('.dtr-pool-chip')].map(node => node.textContent?.trim());
const status = () => get('.dtr-policy-status strong').textContent;

function selectReviewer(parent: ParentNode = document, provider = 'openai', model = 'gpt-5-mini') {
  const select = reviewerSelect(parent);
  const key = JSON.stringify([provider, model]);
  select.value = key;
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

async function gptAtlasFlow(capability: HTMLElement, imageOnly: HTMLInputElement, steps: string[]) {
  const copy = (key: AtlasCopyKey, params?: Readonly<Record<string, string | number>>) => formatAtlasCopy('zh', key, params);
  const family = labeledArea(capability, copy('familyLabel'));
  const gpt = button(/^GPT\s*\(\d+\)$/, family);
  gpt.click();
  await until(() => gpt.getAttribute('aria-pressed') === 'true', 'GPT family becomes active');
  check(imageOnly.checked, 'GPT filtering must retain the image-input constraint');

  const ledger = labeledArea(capability, copy('ledgerTitle'));
  const terra = button(/^GPT[ -]6\.1 Terra/, ledger);
  const summary = renderedText(terra);
  check(summary.includes('1.05M') && summary.includes(copy('imageSupportedShort')),
    'Terra ledger must show the documented 1.05M product context and image input');
  check(summary.includes(copy('ledgerProductEfforts', { value: copy('effortsCount', { count: 6 }) }))
    && summary.includes(copy('ledgerBenchEfforts', { value: 'max, xhigh, high, medium, low, none' })),
    'Terra ledger must distinguish 6 documented product efforts from its benchmarked efforts');
  terra.click();
  await until(() => terra.getAttribute('aria-pressed') === 'true', 'select Terra in GPT model ledger');
  const dossier = () => labeledArea(capability, copy('dossierTitle'));
  const field = (key: AtlasCopyKey) => renderedText(definition(dossier(), copy(key)));
  const benchmarks = () => {
    const title = copy('specMeasurements');
    const heading = [...dossier().querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6, [role=heading]')]
      .find(node => visible(node) && renderedText(node) === title);
    const area = heading?.parentElement;
    check(area, `Missing benchmark section ${title}`);
    return area;
  };
  const productEfforts = field('specProductEfforts');
  check(renderedText(dossier()).includes('gpt-6.1-terra'), 'Terra ledger selection opened the wrong dossier');
  check(field('specContext').includes('1,050,000') && field('specInput').includes(copy('imageSupportedDetail')),
    'Terra dossier must give the exact official context and documented image input');
  const efforts = (text: string) => [...new Set(text.match(/\b(?:none|minimal|low|medium|high|xhigh|max|ultra)\b/g) ?? [])].sort();
  equal(productEfforts.match(/[a-z]+/g)?.sort(), ['high', 'low', 'max', 'medium', 'none', 'xhigh'], 'Terra product reasoning efforts');
  equal(efforts(field('specBenchmarkedEfforts')), ['high', 'low', 'max', 'medium', 'none', 'xhigh'], 'Terra evaluated efforts must be separately labeled');
  const terraBenchmarks = renderedText(benchmarks());
  equal(efforts(terraBenchmarks), ['high', 'low', 'max', 'medium', 'none', 'xhigh'], 'Terra benchmark results must show all measured efforts');

  const comparison = labeledArea(capability, copy('comparisonTitle'));
  const suites = labeledArea(comparison, copy('suiteSelectorLabel'));
  for (const [suite, score, otherScore] of [
    ['FrontierCode-AA 2.0', '42.1', '56.6'], ['Terminal-Bench 4.1', '56.6', '42.1'],
  ] as const) {
    check(terraBenchmarks.includes(suite) && terraBenchmarks.includes(score), `Terra dossier must show its ${suite} result`);
    const selector = button(suite, suites);
    selector.click();
    await until(() => selector.getAttribute('aria-pressed') === 'true', `activate ${suite}`);
    const measured = button(/^GPT[ -]6\.1 Terra.*max/, comparison);
    const entry = renderedText(measured);
    equal(efforts(entry), ['max'], `${suite} row must keep each effort distinct`);
    check(entry.includes(score) && !entry.includes(otherScore), `Terra comparison must show only its score for ${suite}`);
    check(measured.getAttribute('aria-pressed') === 'true', 'Changing the suite must preserve the selected model');
    equal(field('specProductEfforts'), productEfforts, 'Changing the suite must not alter documented product efforts');
  }

  const sol = button(/^GPT[ -]6\.1 Sol/, ledger);
  sol.click();
  await until(() => sol.getAttribute('aria-pressed') === 'true', 'select Sol in GPT model ledger');
  check(renderedText(dossier()).includes('gpt-6.1-sol') && field('specContext').includes('1,050,000'),
    'Sol must keep its documented product specs even without a comparable score');
  equal(field('specBenchmarkedEfforts'), copy('benchmarkedEffortsNone'), 'Sol must not treat product or research efforts as measured efforts');
  check(renderedText(benchmarks()).includes(copy('noMeasurementsForModel')), 'Sol must explicitly show no comparable benchmark data');
  steps.push('GPT Atlas at 619px: documented image/context/efforts separate from suite-specific scores; no-score Sol keeps product specs');
}

async function mainFlow(f: Fixture, scenario: string, steps: string[], capture?: 'atlas' | 'picker') {
  const { t } = f;
  const narrow = scenario === 'narrow';
  check(smartToggle().getAttribute('aria-checked') === 'false', 'Expected initially saved fixed rules with smart toggle off');
  check(!document.querySelector('.dtr-pool-picker'), 'Candidate selector should not be rendered when smart toggle is off');
  check(!!document.querySelector('.dtr-fixed-panel'), 'Fixed preferences panel must stay visible when smart routing is off');
  check(button(t('save'), routePane()).disabled, 'Pristine draft must not be saveable');
  equal(status(), t('selectionFixed'), 'Saved status should report fixed rules');
  smartToggle().click();
  await until(() => document.querySelector('button.dtr-pool-trigger:not(:disabled)'), 'smart mode and loaded ACP catalog');
  check(smartToggle().getAttribute('aria-checked') === 'true', 'Smart toggle should be on in draft');
  check(!!document.querySelector('.dtr-fixed-panel'), 'Mode A: fixed preferences must stay visible and editable when smart routing is on');
  equal(status(), t('selectionFixed'), 'Saved status must not switch during drafting');
  check(get('.dtr-policy-status').textContent?.includes(t('selectionSmart')), 'The new mode must be labeled as a draft');
  check(routePane().textContent?.includes(t('poolEmpty')), 'New smart draft must start explicitly empty');
  const balancedBtn = get<HTMLButtonElement>('.dtr-segmented button[role=radio][aria-checked=true]', routePane());
  check(balancedBtn.textContent?.trim() === t('smartPrefBalancedShort'), 'The default preference should remain Balanced');
  // Attempting to save without selecting a reviewer must fail client validation and focus the reviewer select.
  button(t('save'), routePane()).click();
  await until(() => reviewerSelect().getAttribute('aria-invalid') === 'true', 'missing reviewer blocks save and highlights field');
  equal(f.writes.length, 0, 'Saving smart mode without a reviewer must not write settings');
  selectReviewer(routePane(), 'openai', 'gpt-5-mini');
  await until(() => reviewerSelect().value === JSON.stringify(['openai', 'gpt-5-mini']), 'reviewer selected directly into draft');
  equal(f.writes.length, 0, 'Staging smart mode and reviewer must not write settings');
  steps.push('fixed → smart toggle + Mode A fixed panel stays visible + required reviewer gate verified');
  if (capture === 'atlas') {
    get<HTMLButtonElement>('[role=tab][id$="-atlas-tab"]').click();
    await until(() => document.querySelector('.dtr-atlas-dossier'), 'read-only Atlas preview');
    return;
  }

  if (narrow) {
    check(innerWidth <= 380, `Expected narrow viewport, got ${innerWidth}px`);
    trigger().scrollIntoView({ block: 'center' });
    inViewport(trigger(), 'Narrow dropdown trigger');
  }
  trigger().click();
  await until(() => document.querySelector('[role=combobox]'), 'candidate dropdown opens');
  const search = get<HTMLInputElement>('[role=combobox]');
  check(document.activeElement === search, 'Opening the dropdown must focus search');
  equal(trigger().getAttribute('aria-expanded'), 'true', 'Dropdown expanded state');
  const menu = get('.dtr-pool-menu');
  equal(trigger().getAttribute('aria-controls'), menu.id, 'Dropdown trigger must point to the open popup');
  equal(get('[role=listbox]', menu).getAttribute('aria-multiselectable'), 'true', 'Candidate listbox must announce multiselect');
  const menuColor = getComputedStyle(menu).backgroundColor;
  check(menuColor !== 'rgba(0, 0, 0, 0)' && menuColor !== 'transparent', 'Candidate dropdown must not be transparent over the underlying panel');
  if (capture === 'picker') {
    check(document.querySelectorAll('[role=option]').length === 3, 'Wrong preview option count');
    return;
  }
  value(search, neon);
  await until(() => document.querySelectorAll('[role=option]').length === 1, 'deferred filtering to the precise ACP route');
  const option = get('[role=option]');
  check(option.textContent?.includes('Gemini 4 Neon'), 'Wrong candidate after searching the ACP model ID');
  if (narrow) {
    inViewport(menu, 'Narrow popup');
    inViewport(search, 'Narrow search field');
    inViewport(option, 'Narrow candidate result');
    inViewport(button(t('poolPickerDone'), menu), 'Narrow Done action');
    check(document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1, 'Narrow routing panel overflows horizontally');
  }
  equal(search.getAttribute('aria-activedescendant'), option.id, 'Filtered keyboard active option');
  press(search, 'Enter');
  await until(() => option.getAttribute('aria-selected') === 'true', 'keyboard selection of ACP Neon');
  press(search, 'Escape');
  await until(() => !document.querySelector('.dtr-pool-menu'), 'Escape closes the dropdown');
  check(document.activeElement === trigger(), 'Escape must return focus to the trigger');
  trigger().click();
  await until(() => document.querySelector('[role=combobox]'), 'candidate dropdown reopens');
  const searchAgain = get<HTMLInputElement>('[role=combobox]');
  value(searchAgain, defaultOnly);
  await until(() => document.querySelectorAll('[role=option]').length === 1, 'deferred filtering to default-only model');
  const otherOption = get<HTMLElement>('[role=option]');
  check(otherOption.textContent?.includes('Model without named efforts'), 'Wrong default-only route');
  otherOption.click();
  await until(() => poolChips().length === 2, 'both candidate model chips are visible');
  button(t('poolPickerDone')).click();
  await until(() => !document.querySelector('.dtr-pool-menu'), 'Done closes the dropdown');
  equal(f.writes.length, 0, 'Selecting candidates must not write settings');
  steps.push('dropdown search, keyboard/click selection, Escape focus restoration, named and default-only effort models');

  const beforeAtlas = poolChips();
  const beforeAtlasReads = f.catalogReads.length;
  const atlas = get<HTMLButtonElement>('[role=tab][id$="-atlas-tab"]');
  const routing = get<HTMLButtonElement>('[role=tab][id$="-routing-tab"]');
  atlas.click();
  await until(() => document.querySelector('.dtr-atlas-dossier'), 'read-only capability Atlas dossier');
  equal(atlas.getAttribute('aria-selected'), 'true', 'Atlas tab activation');
  check(routePane().hidden, 'Routing controls must not be visible in the Atlas');
  const capability = get('.dtr-atlas');
  const ledger = get('.dtr-atlas-ledger', capability).getBoundingClientRect();
  const ledgerBody = get('.dtr-atlas-ledger-body', capability);
  const statuses = [...capability.querySelectorAll('.dtr-atlas-cell-host')].map(node => node.getBoundingClientRect());
  const lastStatusRight = Math.max(...statuses.map(rect => rect.right));
  const atlasWidth = Math.round(capability.getBoundingClientRect().width);
  if (scenario === 'medium') equal(atlasWidth, 619, 'GPT Atlas scenario must run at the reported panel width');
  check(statuses.length > 0 && statuses.every(rect => rect.width > 0) && lastStatusRight <= ledger.right + 1,
    `Atlas ledger clips connection status at ${atlasWidth}px (status ends ${Math.round(lastStatusRight - ledger.right)}px outside ledger)`);
  check(ledgerBody.scrollWidth <= ledgerBody.clientWidth + 1,
    `Atlas ledger scrolls horizontally at ${atlasWidth}px: ${ledgerBody.scrollWidth}/${ledgerBody.clientWidth}`);
  const dossierRect = get('.dtr-atlas-dossier', capability).getBoundingClientRect();
  check(dossierRect.width > 0 && dossierRect.right <= capability.getBoundingClientRect().right + 1, 'Dossier clips beyond the Atlas panel');
  const wide = atlasWidth >= 1024;
  check(wide ? dossierRect.left >= ledger.right : dossierRect.top >= ledger.bottom,
    `Wrong ledger/dossier stacking at ${atlasWidth}px`);
  steps.push(`Atlas ${atlasWidth}px: ${wide ? 'side-by-side' : 'stacked'}; status fully inside ledger (${ledgerBody.scrollWidth}/${ledgerBody.clientWidth}px scroll/client width)`);

  const bars = [...capability.querySelectorAll<HTMLElement>('.dtr-atlas-fill')]
    .filter(fill => parseFloat(fill.style.inlineSize) > 0);
  check(bars.length > 0, 'Atlas must render measured comparison bars');
  for (const fill of bars) {
    const { width, height } = fill.getBoundingClientRect();
    const trackWidth = fill.parentElement!.getBoundingClientRect().width;
    const expected = trackWidth * parseFloat(fill.style.inlineSize) / 100;
    const paint = getComputedStyle(fill);
    check(width > 0 && height > 0 && Math.abs(width - expected) <= 1
      && (paint.backgroundColor !== 'rgba(0, 0, 0, 0)' || paint.backgroundImage !== 'none'),
    `Atlas comparison fill did not render at ${fill.style.inlineSize}: ${width}×${height} (track ${trackWidth})`);
  }
  check(![...document.querySelectorAll('button')].some(node => visible(node) && node.textContent?.trim() === t('save')), 'Save button leaked onto the Atlas tab');
  const imageOnly = get<HTMLInputElement>('.dtr-atlas-image-toggle input');
  const beforeRows = capability.querySelectorAll('.dtr-atlas-row').length;
  imageOnly.click();
  await until(() => imageOnly.checked, 'Atlas image filter is enabled');
  button(/^Gemini\s*\(\d+\)$/, capability).click();
  await until(() => capability.querySelectorAll('.dtr-atlas-row').length < beforeRows, 'Atlas family filter narrows the comparison');
  const dossier = () => get('.dtr-atlas-dossier .dtr-atlas-model-id').textContent;
  const previousModel = dossier();
  get<HTMLButtonElement>('.dtr-atlas-row[aria-pressed=false]', capability).click();
  await until(() => dossier() !== previousModel, 'Atlas model row changes the visible dossier');
  if (scenario === 'medium') await gptAtlasFlow(capability, imageOnly, steps);
  if (narrow) check(document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1, 'Narrow Atlas panel overflows horizontally');
  equal(f.catalogReads.length, beforeAtlasReads, 'Atlas interactions should not call Host catalog');
  equal(f.writes.length, 0, 'Capability tab must not mutate fixture settings');
  atlas.focus();
  press(atlas, 'Home');
  await until(() => !routePane().hidden, 'routing tab becomes visible again');
  check(document.activeElement === routing, 'Home must return keyboard focus to Routing settings');
  equal(poolChips(), beforeAtlas, 'Navigating Atlas must not mutate the candidate draft');
  steps.push(`Atlas at panel width ${atlasWidth}px: statuses and dossier render, filters preserve the exact unsaved candidate roster`);

  const save=button(t('save'),routePane());save.click();save.click();
  await until(() => status() === t('selectionSmartReviewed'), 'fixture confirms saved smart mode with required reviewer');
  equal(f.writes.map(write => write.revision), [7], 'Expected a single optimistic-revision Settings mutation');
  equal(f.saved().smart, { mode: 'best-effort', reviewer: { provider: 'openai', model: 'gpt-5-mini', allowScenarioData: true } }, 'Smart mode saves with required reviewer');
  equal(f.saved().builtins.quick?.binding, f.initial.builtins.quick?.binding, 'Fixed preference must survive smart mode');
  equal(f.saved().candidatePool, [{ provider: acp, model: defaultOnly }, { provider: acp, model: neon }], 'Selection must persist both canonical provider/model pairs without pinning a named effort');
  check(button(t('save'), routePane()).disabled, 'Saved draft must no longer be dirty');
  if (scenario === 'medium') {
    for (const remaining of [1,0]) {
      await until(()=>routePane().querySelector('button.dtr-pool-chip-remove:not(:disabled)'), 'editable saved roster');
      get<HTMLButtonElement>('.dtr-pool-chip-remove',routePane()).click();
      await until(()=>poolChips().length===remaining,'candidate removed');
    }
    const bar=get<HTMLElement>('.dtr-footer',routePane());
    await until(()=>bar.textContent?.includes(t('poolEmpty')), 'clear warning next to save');
    button(t('discardChanges'),bar).click();
    await until(()=>poolChips().length===2,'undo restores both candidates');
    equal(f.writes.length,1,'undo writes nothing');
    const saveButton=button(t('save'),bar);
    saveButton.scrollIntoView({block:'center'});inViewport(saveButton,'619px save action');
  }
  steps.push('save acknowledges one in-memory write, fixed preferences and required reviewer persisted');
}

async function legacyFlow(f: Fixture, steps: string[]) {
  const { t } = f;
  check(routePane().textContent?.includes(t('legacyStrictPolicy')), 'Legacy policy warning missing');
  button(t('changeLegacyMode'),routePane()).click();
  await until(()=>visible(smartRadio())&&!smartRadio().matches(':disabled'),'legacy mode choices');
  check(!smartRadio().checked && !fixedRadio().checked, 'Legacy strict review must not look preconverted');
  smartRadio().click();
  const notice = get<HTMLElement>('.dtr-dialog');
  check(document.activeElement === notice, 'Legacy switch disclosure should receive focus');
  equal(f.writes.length, 0, 'Opening legacy mode confirmation must not write');
  press(notice, 'Escape');
  await until(() => !document.querySelector('.dtr-dialog') && !smartRadio().checked, 'Escape preserves legacy mode');
  check(document.activeElement === smartRadio(), 'Canceling legacy confirmation must restore focus');
  check(button(t('save'), routePane()).disabled, 'Canceled mode switch must not leave a dirty draft');
  const advanced = get<HTMLElement>('details.dtr-advanced > summary');
  advanced.click();
  const history = get<HTMLInputElement>('details.dtr-advanced input[type=number]');
  check(visible(history), 'Advanced history control did not open');
  value(history, '42');
  button(t('save'), routePane()).click();
  await until(() => f.saved().historyLimit === 42 && button(t('save'), routePane()).disabled, 'legacy unrelated edit saved');
  equal(f.saved().reviewed, legacyPolicy, 'Unrelated edit lost legacy strict review or its reviewer consent');
  equal(f.saved().candidatePool, legacyPool, 'Unrelated edit changed the legacy effort pin');
  steps.push('legacy required review survives Escape/cancel and an unrelated settings save');

  button(t('changeLegacyMode'),routePane()).click();
  await until(()=>visible(smartRadio())&&!smartRadio().matches(':disabled'),'legacy mode choices');
  smartRadio().click();
  await until(() => document.querySelector('.dtr-dialog'), 'legacy confirmation reopens');
  button(t('legacySwitchConfirm'), get('.dtr-dialog')).click();
  await until(() => !document.querySelector('.dtr-dialog') && smartToggle().getAttribute('aria-checked') === 'true', 'legacy mode conversion staged');
  equal(f.writes.length, 1, 'Legacy conversion must remain draft-only until the Save action');
  equal(f.saved().reviewed, legacyPolicy, 'Legacy policy should still be saved before draft commit');
  // Legacy consent is never copied automatically, so saving before picking a reviewer must be blocked.
  button(t('save'), routePane()).click();
  await until(() => reviewerSelect().getAttribute('aria-invalid') === 'true', 'legacy switch requires explicit new reviewer');
  equal(f.writes.length, 1, 'Missing reviewer must block migration save');
  selectReviewer(routePane(), 'openai', 'gpt-5-mini');
  f.refuse();
  button(t('save'), routePane()).click();
  await until(()=>!!document.querySelector('.dtr-feedback [role=alert]'),'refused save feedback');
  equal(f.saved().reviewed,legacyPolicy,'refused save keeps old review');
  button(t('save'), routePane()).click();
  await until(() => status() === t('selectionSmartReviewed'), 'acknowledged legacy migration');
  equal(f.saved().reviewed, undefined, 'Confirmed migration should remove legacy strict policy');
  equal(f.saved().smart, { mode: 'best-effort', reviewer: { provider: 'openai', model: 'gpt-5-mini', allowScenarioData: true } }, 'Migrated smart mode persists explicitly selected reviewer');
  equal(f.saved().candidatePool, legacyPool, 'Existing exact-effort list should survive migration');
  equal(f.saved().builtins.quick?.binding, retained, 'Migration must retain existing fixed lock');
  equal(f.writes.map(write => write.revision), [7, 8], 'Both saves must use current fixture revision');
  steps.push('confirmed legacy conversion preserves candidates/bindings and requires explicit new reviewer selection');
}

async function pairedFlow(f: Fixture, steps: string[]) {
  const first=get<HTMLElement>('#fixture'), second=get<HTMLElement>('#bundle-detail');
  await until(()=>second.querySelector('.dtr-editor'),'second editor');
  for(let i=0;i<10;i++) f.emit('llm/models-updated');
  equal(f.catalogReads.length,1,'ten notifications share the in-flight read');
  const old=f.holdRead();
  f.initialRead!.resolve({ok:true,value:catalog});
  await until(()=>f.catalogReads.length===2,'one follow-up read');
  smartToggle(first).click();smartToggle(second).click();
  await until(()=>first.querySelector('.dtr-footer .dtr-footer-warn') && second.querySelector('.dtr-footer .dtr-footer-warn'),'empty-list consequences next to save');
  f.emit('connection/reset');
  await until(()=>button(f.t('save'),first).disabled && button(f.t('save'),second).disabled,'saving blocked while new revision is unresolved');
  equal(f.writes.length,0,'no submit before revision verification');
  f.reconnectRevision.resolve();
  await until(()=>f.catalogReads.length===3 && !button(f.t('save'),first).disabled,'new connection verified');
  old.resolve({ok:true,value:{...catalog,groups:[]}});
  await until(()=>first.querySelector('button.dtr-pool-trigger:not(:disabled)'),'late old catalog isolated');
  selectReviewer(first, 'openai', 'gpt-5-mini');
  selectReviewer(second, 'openai', 'gpt-5-mini');
  const chooseTwin = async () => {
    const opener=get<HTMLButtonElement>('.dtr-pool-trigger',second);
    opener.scrollIntoView({block:'center'});
    inViewport(opener,'second editor candidate picker');
    opener.click();
    await until(()=>second.querySelector('[role=combobox]'),'open candidate menu');
    value(get<HTMLInputElement>('[role=combobox]',second),neon);
    await until(()=>second.querySelectorAll('[role=option]').length===2,'both channels expose the same model ID');
    const group=[...second.querySelectorAll('.dtr-pool-group')].find(g=>g.textContent?.includes('OpenAI API fixture'));
    check(group,'second channel identity visible');
    get<HTMLElement>('[role=option]',group).click();
    button(f.t('poolPickerDone'),second).click();
    await until(()=>second.querySelector('.dtr-pool-chip'),'channel selection staged');
  };
  await chooseTwin();
  const save=button(f.t('save'),first);save.click();save.click();
  await until(()=>button(f.t('save'),second).disabled && !!second.querySelector('.dtr-feedback .dtr-warning'),'second draft marked stale');
  equal(f.writes.length,1,'conflict and double click do not overwrite');
  equal(f.saved().candidatePool,[],'explicit empty list survives');
  check(smartToggle(second).getAttribute('aria-checked') === 'true' && second.querySelector('.dtr-pool-chip')?.textContent?.includes('OpenAI API fixture'),'conflict retains distinct draft');
  button(f.t('reload'),second).click();
  await until(()=>!second.querySelector('.dtr-feedback .dtr-warning'),'explicit reload');
  check(!second.querySelector('.dtr-pool-chip'),'reload reads the saved empty list');
  await chooseTwin();
  button(f.t('save'),second).click();
  await until(()=>f.writes.length===2 && button(f.t('save'),second).disabled,'channel-specific save');
  equal(f.saved().candidatePool,[{provider:'openai',model:neon}],'saved only the chosen channel of the two');
  steps.push('two real DOM roots share one read plus one replay; reconnect isolates late results; conflict requires reload');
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
  Object.assign(window, { fetch: deny('fetch'), XMLHttpRequest: deny('XHR'), WebSocket: deny('WebSocket'), EventSource: deny('EventSource') });
  const report = { ok: false, react: globals.dtrTestRuntime?.react?.version, renderer: globals.dtrTestRuntime?.dom?.version, viewport: `${innerWidth}×${innerHeight}`, steps, error: '' };
  const capture = scenario === 'atlas-preview' ? 'atlas' : scenario === 'picker-preview' ? 'picker' : undefined;
  try {
    const fixture = setup(scenario === 'legacy', scenario === 'narrow' || scenario === 'medium' || capture ? 'zh' : 'en', scenario==='paired', scenario==='availability');
    try {
      await until(() => document.querySelector('.dtr-editor') && fixture.catalogReads.length === 1, 'Settings section render and catalog loading');
      if (scenario === 'availability') {
        const { t } = fixture;
        const notices = () => document.querySelector(`ul[aria-label="${t('affectedRoutes')}"]`)?.textContent;
        await until(() => notices()?.includes(t('agyDisabled')), 'confirmed disabled AGY ACP bundle');
        check(notices()?.includes(t('affectedCandidates', { count: 2 })), 'count distinct models across effort rows');
        check(notices()?.includes(t('affectedFixed', { count: 1 })), 'include the fixed preference');
        const originalGrants = structuredClone(fixture.readGrants());
        fixture.enableAgyBundle();
        fixture.emit('plugin-manager/changed');
        await until(() => notices()?.includes(t('modelsNotListed')), 'enabled plugin with a still-missing route');
        fixture.restoreCatalog();
        fixture.emit('llm/models-updated');
        await until(() => !notices() && !!document.querySelector('.dtr-pool-trigger:not(:disabled)'), 'recovered catalog');
        equal(fixture.saved(), fixture.initial, 'catalog recovery preserves saved preferences');
        equal(fixture.writes.length, 0, 'diagnostics never save routing');
        equal(fixture.readGrants(), originalGrants, 'diagnostics never grant models');
        steps.push('disabled bundle, unavailable catalog entries and recovery preserve saved routes and grants');
      }
      else if (scenario === 'paired') await pairedFlow(fixture,steps);
      else if (scenario === 'legacy') await legacyFlow(fixture, steps);
      else await mainFlow(fixture, scenario, steps, capture);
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
