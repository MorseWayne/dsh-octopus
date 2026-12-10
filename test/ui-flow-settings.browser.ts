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
  check(globals.dtrTestClient.id === 'dsh-octopus', 'Unexpected browser module ID');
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
  Object.assign(window, {
    fetch: async (url: URL | string) => {
      if (String(url).includes('/plugins/agy-acp/')) return Response.json({}, {status:503});
      if (String(url).includes('local-agents/status')) return Response.json({agents:[],fresh:true});
      if (String(url).includes('octopus/host-tools')) return Response.json({tools:[]});
      return deny('fetch')();
    },
    XMLHttpRequest:deny('XHR'), WebSocket:deny('WebSocket'), EventSource:undefined,
  });
  const report = { ok: false, react: globals.dtrTestRuntime?.react?.version, renderer: globals.dtrTestRuntime?.dom?.version, viewport: `${innerWidth}×${innerHeight}`, steps, error: '' };
  const capture = scenario === 'routing-preview' ? 'routing' : scenario === 'picker-preview' ? 'picker' : undefined;
  try {
    const fixture = setup(scenario === 'legacy', scenario === 'narrow' || scenario === 'medium' || capture ? 'zh' : 'en', scenario==='paired', scenario==='availability');
    try {
      await until(() => document.querySelector('.dtr-editor') && fixture.catalogReads.length === 1, 'Settings section render and catalog loading');
      const {t} = fixture;
      fixture.initialRead?.resolve({ok:true,value:catalog});
      await until(()=>!!document.querySelector('.dtr-scenario-row button'),'scenario table');
      const page = get('#fixture');
      const visibleRows = () => [...page.querySelectorAll('.dtr-scenario-row')].filter(row => !row.closest('details') && row.querySelector('button'));
      equal(visibleRows().length,7,'seven main scenarios');
      equal(visibleRows().map(row=>row.querySelectorAll('[role=combobox]').length),Array(7).fill(3),'three controls per scenario');
      const advanced = get<HTMLDetailsElement>('.dtr-section > details.dtr-advanced',page);
      check(!advanced.open,'category overrides initially collapsed');
      advanced.open = true;
      equal(advanced.querySelectorAll('input[type=checkbox]').length >= 13,true,'fine-grained controls available');
      advanced.open = false;
      button(t('scenarioFill'),page).click();
      await until(()=>!button(t('save'),page).disabled,'staged recommendations');
      equal(fixture.writes.length,0,'filling routes must leave the saved configuration intact');
      button(t('save'),page).click();
      await until(()=>fixture.writes.length === 1 && button(t('save'),page).disabled,'scenario rules saved once');
      const saved=fixture.saved();
      equal(Object.keys(saved.scenarioRoutes ?? {}).length,7,'all groups persisted');
      check(saved.scenarioRoutes?.engineering?.primary?.channel === 'dsh','catalog model selected');
      check(!saved.smart && !saved.reviewed && !saved.candidatePool,'retired settings migrated');
      for (const rule of Object.values(saved.scenarioRoutes ?? {})) for (const e of [rule.primary,rule.fallback]) {
        if (e?.channel === 'dsh') check(fixture.readGrants().value.allowedModels.some(r=>r.provider===e.provider && r.model===e.model),'missing scenario grant');
      }
      if (capture === 'picker') get<HTMLButtonElement>('.dtr-scenario-row button',page).click();
      steps.push('Seven editable routes, category overrides, staged fill and Host grants verified.');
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
