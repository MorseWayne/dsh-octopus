// Real browser scenario, bundled and invoked by scripts/test-ui-settings.mjs.
// Only synthetic account data and mocked transports are used.
import {
  buildAnalyticsSnapshot,
  type AnalyticsQuery,
  type AnalyticsRunRecord,
  type AnalyticsWorkspaceHealth,
} from '../src/core/analytics.ts';
import type { AccountUsageSnapshot } from '../src/core/agy-types.ts';
import { BUILTIN_AGENT_MANIFESTS, createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig, type ParsedRoutingConfig } from '../src/core/routing-policy.ts';
import { SCENARIO_GROUPS } from '../src/core/scenario-routing.ts';
import type { RoutingMutation } from '../src/ui/routing-editor.ts';
import type { Translate } from '../src/ui/settings-copy.ts';

const acp = 'antigravity-acp';
const neon = 'gemini-4-neon';
const retained = { mode: 'explicit', provider: 'openai', model: 'gpt-5-mini', reasoningEffort: 'low' } as const;
const legacyPolicy = {
  mode: 'required', priority: 'quality', useAutomaticPool: true,
  reviewer: { provider: 'openai', model: 'gpt-5-mini', allowScenarioData: true },
} as const;
const legacyPool = [{ provider: 'openai', model: 'gpt-5-mini', effort: 'low' }];
const presetNamespace = 'agent-preset-registry';
const presetRegion = 'section[data-octopus-presets]';
const presetRadio = `${presetRegion} input[type=radio]`;
const coordinatorPreset = 'octopus-coordinator';
const outsidePreset = 'fixture-custom-preset';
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
function setup(legacy: boolean, locale: 'zh' | 'en', paired = false, availability = false, layout = false, accounts = false, first = false, withPresets = false, oldPrefs = false) {
  document.documentElement.lang = locale;
  const selections: Array<string | null> = [];
  const panels = { selectPanel(id: string | null) { selections.push(id); } };
  const initial: ParsedRoutingConfig = createDefaultRoutingConfig();
  if (oldPrefs) initial.toolExposure = { mode: 'adaptive', overrides: { mcp__docs__inspect: 'direct' } };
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
    if (locale === 'en') initial.localAgents.agents.agy.command = '/fixture/unused-agy';
  }
  if (legacy) Object.assign(initial, { reviewed: legacyPolicy, candidatePool: legacyPool });
  if (availability) {
    initial.smart = { mode: 'best-effort', reviewer: legacyPolicy.reviewer };
    initial.candidatePool = [{ provider: acp, model: neon, effort: 'low' }, { provider: acp, model: neon, effort: 'high' }];
    initial.builtins.quick = { enabled: true, binding: { ...retained, provider: acp, model: neon } };
  }
  const writes: { ops: readonly RoutingMutation[]; revision: number }[] = [];
  type EventListener = (namespace?: string, revision?: number) => void;
  const events = new Map<string, Set<EventListener>>();
  const unsubs = new Set<Disposer>();
  let refuseNextSave = false;
  const reconnectRevision = deferred<void>();
  const subscriptions = new Set<Disposer>();
  const stopEffects: Disposer[] = [];
  const slots = new Map<string, { options: Record<string, unknown>; component: unknown }>();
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
  const subscribeEvent = (name: string, listener: EventListener) => {
    const handlers=events.get(name) ?? new Set();
    handlers.add(listener); events.set(name,handlers);
    const stop=()=>{handlers.delete(listener);unsubs.delete(stop);};
    unsubs.add(stop);return stop;
  };
  let reconnecting = false;
  function emit(event: string, namespace?: string, revision?: number) {
    if (event === 'connection/reset') reconnecting = true;
    events.get(event)?.forEach(listener => listener(namespace, revision));
  }
  const presetRows = [
    { id: 'standard' },
    { id: coordinatorPreset },
    { id: outsidePreset, name: 'Fixture custom preset' },
  ];
  const presetWrites: { ns: string; patch: { selectedDefault: string }; revision: number }[] = [];
  const sessionWrites: string[][] = [];
  const starts: unknown[] = [];
  const sessionListeners = new Set<Disposer>();
  const binding = {};
  const mainSession = { id: 'primary', blank: true, running: false, retainedBy: { mainView: 1 }, projectionValues: { agentPreset: 'standard' } };
  let listSnapshot = { phase: 'ready', ids: [mainSession.id], byId: { primary: mainSession } };
  const updateSession = (preset: string, blank: boolean) => {
    listSnapshot = { ...listSnapshot, byId: { primary: { ...mainSession, blank, projectionValues: { agentPreset: preset } } } };
    sessionListeners.forEach(listener => listener());
  };
  const presetSubscriptions = new Set<Disposer>();
  const unavailablePreset = { status: 'unavailable', writable: false };
  let presetSnapshot = { status: 'ready', writable: true, revision: 12, value: { selectedDefault: 'standard' } };
  const presetForm = {
    getSnapshot: () => withPresets ? presetSnapshot : unavailablePreset,
    subscribe(listener: Disposer) { presetSubscriptions.add(listener); return () => presetSubscriptions.delete(listener); },
  };
  function changeDefaultPreset(id: string) {
    check(presetRows.some(row => row.id === id), `Unknown fixture preset ${id}`);
    presetSnapshot = { ...presetSnapshot, revision: presetSnapshot.revision + 1, value: { selectedDefault: id } };
    for (const listener of presetSubscriptions) listener();
    emit('settings/document-updated', presetNamespace, presetSnapshot.revision);
  }
  const presetDescriptor = () => ({ ns: presetNamespace, revision: presetSnapshot.revision, value: presetSnapshot.value });
  const remoteSettings = {
    async describe() {
      if (reconnecting) await reconnectRevision.promise;
      const namespaces = [{ ns: 'octopus', revision: form.snapshot.revision, value: form.snapshot.value },
        ...(withPresets ? [presetDescriptor()] : [])];
      return { ok: true, value: { writable: true, namespaces } };
    },
    async update(ns: string, patch: { selectedDefault: string }, revision: number) {
      presetWrites.push({ ns, patch: structuredClone(patch), revision });
      check(withPresets && ns === presetNamespace, `Unexpected Settings update for ${ns}`);
      equal(patch, { selectedDefault: patch.selectedDefault }, 'Only the default preset field may be updated');
      equal(revision, presetSnapshot.revision, 'Default preset update must use its current revision');
      changeDefaultPreset(patch.selectedDefault);
      return { ok: true, value: presetDescriptor() };
    },
  };
  const remote = {
    $on: subscribeEvent,
    models: { async catalog() { throw new Error('Native catalogs are not part of local routing'); } },
    ...((paired || layout || withPresets) && { settings: remoteSettings }),
    ...(withPresets && { agentPresets: {
      async list() {
        return { ok: true, value: { presets: presetRows.map(row => ({ ...row, isDefault: row.id === presetSnapshot.value.selectedDefault })) } };
      },
      async select(sessionId: string, id: string) {
        sessionWrites.push([sessionId, id]);
        check(sessionId === 'primary' && listSnapshot.byId.primary.blank, 'Only the current blank session can change preset');
        updateSession(id, true);
        return { ok: true, value: id };
      },
    } }),
  };
  const context = {
    sessions: { binding: (id: string) => id === 'primary' ? binding : undefined, list: {
      getSnapshot: () => listSnapshot,
      subscribe(listener: Disposer) { sessionListeners.add(listener); return () => sessionListeners.delete(listener); },
    } },
    uiWorkspace: { startSession(workspace: unknown, options: unknown) { starts.push([workspace, options]); } },
    workspaces: { list: { getSnapshot: () => ({ phase: 'ready', items: [{ workspaceId: 'project', sessionIds: ['primary'] }] }) } },
    effect(start: () => Disposer) { stopEffects.push(start()); },
    inject(keys:string[], run:(child:unknown)=>void) {
      if (keys.every(key => key === 'remote:settings' ? remote.settings
        : withPresets && ['sessions','uiWorkspace','workspaces','remote:agentPresets'].includes(key))) run(context);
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
        if (id === presetNamespace) return presetForm;
        throw new Error(`Unexpected configuration form: ${id}`);
      },
      whileServed(ids: string[], register: () => Disposer) {
        check(ids.every(id => id === 'octopus' || id === presetNamespace), 'Unexpected settings namespace');
        return !withPresets && ids.includes(presetNamespace) ? () => {} : register();
      },
    },
    slots: {
      inject(_key: string, register: () => Disposer) { return register(); },
      register(options: Record<string, unknown>, component: unknown) {
        const key = String(options.name);
        slots.set(key, { options, component }); return () => slots.delete(key);
      },
    },
    remote,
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
    t, initial, writes, reconnectRevision, selections, mount, unmount, emit,
    presetWrites, changeDefaultPreset, defaultPreset: () => presetSnapshot.value.selectedDefault, sessionWrites, starts, updateSession,
    refuse:()=>{refuseNextSave=true;},

    saved: (): ParsedRoutingConfig => form.snapshot.value.routing,
    dispose() {
      for (const root of roots.values()) root.unmount();
      for (const stop of stopEffects.reverse()) stop();
      equal(sessionListeners.size, 0, 'Session listeners released');
      equal([subscriptions.size, presetSubscriptions.size, unsubs.size, slots.size], [0, 0, 0, 0], 'Slot unmount leaked fixture subscriptions');
    },
  };
}

type Fixture = ReturnType<typeof setup>;

function press(element: HTMLElement, key: string) {
  element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
}

function scenarioPrimary(page: HTMLElement, id: string) {
  const group = SCENARIO_GROUPS.find(g => g.id === id);
  check(group, 'Unknown scenario ' + id);
  const name = group[document.documentElement.lang === 'zh' ? 'zh' : 'en'];
  const row = [...page.querySelectorAll<HTMLElement>('.dtr-scenario-row')]
    .find(row => !row.closest('details.dtr-advanced') && row.querySelector('[role=combobox]')?.getAttribute('aria-label')?.startsWith(name + ' · '));
  check(row, 'Missing scenario ' + name);
  return get<HTMLButtonElement>('.dtr-scenario-cell [role=combobox]', row);
}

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

function showsDefaultPreset(page: HTMLElement, selected: string | undefined) {
  const radios = [...page.querySelectorAll<HTMLInputElement>(presetRadio)];
  return radios.length === 2 && radios.some(radio => radio.value === 'standard') && radios.some(radio => radio.value === coordinatorPreset)
    && radios.every(radio => !radio.matches(':disabled') && radio.checked === (radio.value === selected));
}

async function defaultPresetFlow(fixture: Fixture, inline: HTMLElement, main: HTMLElement) {
  const { t, presetWrites } = fixture;
  const views = [main, inline];
  const shows = (selected: string | undefined) => views.every(view => showsDefaultPreset(view, selected));
  await until(() => shows('standard'), 'both entries show Standard as the saved default');
  const region = get(presetRegion, main);
  check(region.textContent?.includes(t('standardModeNote')), 'Standard mode explanation missing');
  check(region.textContent?.includes(t('coordinatorModeNote')), 'Coordinator mode explanation missing');
  await until(() => region.textContent?.includes(t('presetAgyBridge')), 'AGY bridge warning while disabled');
  equal(presetWrites, [], 'Reading the default preset must not write settings');

  get<HTMLInputElement>(`${presetRadio}[value="${coordinatorPreset}"]`, main).click();
  await until(() => fixture.defaultPreset() === coordinatorPreset && shows(coordinatorPreset), 'Coordinator saves immediately and both entries agree');
  const coordinatorWrite = { ns: presetNamespace, patch: { selectedDefault: coordinatorPreset }, revision: 12 };
  equal(presetWrites, [coordinatorWrite], 'Coordinator makes one revision-checked preset update');
  equal(fixture.sessionWrites, [], 'Saving the default must not switch even a blank session');
  const change = get<HTMLButtonElement>('[data-preset-action=switch]', main);
  check(change.textContent?.includes(t('coordinatorMode')), 'Blank session switch names its target');
  change.click();
  await until(() => views.every(view => view.querySelector('[data-preset-action=switch]')?.textContent?.includes(t('standardMode'))), 'Blank session switch updates both entries');
  equal(fixture.sessionWrites, [['primary', coordinatorPreset]], 'One explicit blank-session selection');
  fixture.updateSession('standard', false);
  await until(() => !main.querySelector('[data-preset-action=switch]') && main.querySelector('[data-preset-action=start]'), 'Started session offers only New session');
  check(region.textContent?.includes(t('presetLocked')), 'Explain why the session cannot be switched');
  get<HTMLButtonElement>('[data-preset-action=start]', main).click();
  equal(fixture.starts, [['project', { agentPreset: coordinatorPreset, clearPreviousDraft: false }]], 'Native new session uses selected preset without replacing drafts');
  equal(fixture.sessionWrites.length, 1, 'No locked session mutation');

  fixture.changeDefaultPreset(outsidePreset);
  await until(() => shows(undefined), 'both entries clear their selection for an external preset');
  check(region.textContent?.includes('Fixture custom preset'), 'Show the actual external default');
  equal(fixture.defaultPreset(), outsidePreset, 'External preset remains the native default');
  fixture.updateSession(outsidePreset, true);
  await until(() => region.querySelectorAll('[data-preset-action=switch]').length === 2, 'A blank third-party session can choose either mode');
  get<HTMLButtonElement>('[data-preset-action=switch]', region).click();
  await until(() => fixture.sessionWrites.length === 2, 'Select a mode for only this blank session');
  equal(fixture.defaultPreset(), outsidePreset, 'Blank-session selection keeps the third-party default');
  equal(presetWrites, [coordinatorWrite], 'External preset change does not write back');

  get<HTMLInputElement>(`${presetRadio}[value="standard"]`, inline).click();
  await until(() => fixture.defaultPreset() === 'standard' && shows('standard'), 'inline Standard selection saves and updates the Workbench');
  equal(presetWrites, [coordinatorWrite, { ns: presetNamespace, patch: { selectedDefault: 'standard' }, revision: 14 }],
    'Inline save uses the revision from the external preset change');

  equal(fixture.writes, [], 'Default-mode saves leave routing uncommitted');
  equal(fixture.saved(), fixture.initial, 'Default-mode saves preserve saved routing');
  for (const view of views) {
    equal(renderedText(get('.dtr-status', view)), t('dirtySectionsPrefix', { sections: t('octopusRouting') }), 'Default-mode saves preserve the routing draft');
  }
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

  summary.click();
  await until(() => inline.querySelector('.dtr-scenario-row'), 'reopened inline');
  check(!inline.textContent?.includes(t('scenarioPreviewReplace')) && !inline.textContent?.includes(t('scenarioFill')),
    'Auto-recommendation buttons are removed');
  await choose(scenarioPrimary(inline, 'engineering'), 'Codex / gpt-6.2-sol');
  equal(writes.length, 0, 'Manual scenario selection only stages changes');
  await until(() => details.querySelector('[data-status=dirty]'), 'detail sees staged route');
  equal(renderedText(get('.dtr-status', details)), t('dirtySectionsPrefix', { sections: t('octopusRouting') }), 'Only routing changed');

  button(t('octopusLaunchRouting'), inline).click();
  const main = mount('workbench', 'main');
  await until(() => main.querySelector('.oct-sim-notice[data-dirty=true]'), 'saved-only simulator');
  check(get('.oct-sim-notice', main).textContent?.includes(t('simulatorSavedOnlyNotice')), 'Simulator scope missing');
  button(t('octopusBasics'), main).click();
  await defaultPresetFlow(fixture, inline, main);
  const worktrees = get('section[aria-labelledby$="-wt-automation"]', main);
  equal(worktrees.querySelectorAll('[role=switch]').length, 1, 'Only the new-worktree copy preference remains');
  check(worktrees.textContent?.includes(t('worktreeSyncUncommitted')), 'Copy preference is still available');
  const exposure = (view: HTMLElement, mode: string) => get<HTMLInputElement>(`.dtr-exposure input[value="${mode}"]`, view);
  check(exposure(main, 'adaptive').checked, 'Adaptive tool display is the default');
  get('.dtr-exposure summary', main).click();
  await until(() => main.querySelector('.dtr-exposure-tools')?.textContent?.includes('mcp__docs__inspect'), 'session tool details');
  await until(() => main.querySelector('.dtr-exposure-tools')?.textContent?.includes('50.0%'), 'turn coverage');
  const firstRow = get('.dtr-tool-item', main);
  get('.dtr-tool-name', firstRow).click();
  await until(() => firstRow.querySelector('.dtr-tool-record'), 'tool history loaded');
  const preview = () => get('.dtr-exposure-stats', main).textContent;
  const initial = preview();
  const policy = () => get<HTMLButtonElement>('[role=combobox]', firstRow);
  policy().click();
  await until(() => document.querySelector('[role=option]'), 'tool override menu');
  document.querySelectorAll<HTMLElement>('[role=option]')[1]!.click();
  await until(() => preview() !== initial, 'manual direct override updates the preview');
  exposure(main, 'native').click();
  await until(() => exposure(inline, 'native').checked, 'tool display shares the Work style draft');
  equal(writes.length, 0, 'Tool display requires saving');
  exposure(inline, 'adaptive').click();
  await until(() => exposure(main, 'adaptive').checked, 'adaptive mode restored');
  check(preview() !== initial, 'Native mode must preserve the saved override draft');
  policy().click();
  await until(() => document.querySelector('[role=option]'), 'reset menu');
  get('[role=option]').click();
  await until(() => preview() === initial, 'restore adaptive preview');
  button(t('octopusAgents'), main).click();
  await until(() => main.querySelector('[data-agent-tab=shared]'), 'shared tools tab');
  const retention = [...main.querySelectorAll('label')].filter(label => label.textContent?.includes(t('wtDays')));
  equal(retention.length, 1, 'One worktree retention setting');
  const days = get<HTMLInputElement>('input[type=number]', retention[0]!);
  equal([days.min, days.max, days.value], ['0', '365', '7'], 'Worktree retention range and default');
  check(retention[0]!.textContent?.includes(t('wtDaysHint')), 'Worktree retention hint');
  get('[data-agent-tab=shared]', main).click();
  await until(() => main.querySelector('.dtr-host-header [role=switch]'), 'shared tools tab panel');
  get('.dtr-host-header [role=switch]', main).click();
  const sections = [t('octopusAgents'), t('octopusRouting')].join(', ');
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
  equal(fixture.saved().scenarioRoutes?.engineering?.primary, { channel: 'local', agent: 'codex', model: 'gpt-6.2-sol', accountId: 'acct-before' }, 'Changing models on the same agent preserves the account pin');
  equal(fixture.saved().localAgents?.hostCapabilities?.enabled, false, 'Saved shared tools edit');
  equal(fixture.saved().behavior.delegationMode, fixture.initial.behavior.delegationMode, 'Unrelated save preserves legacy work style');
  equal(writes[0]!.revision, 7, 'Shared draft should save against the verified revision');
  equal(fixture.presetWrites.length, 2, 'Saving routing leaves the default preset independent');
  equal(fixture.defaultPreset(), 'standard', 'Routing save preserves the selected default preset');
  unmount('workbench');
}

async function checkToolSorting(region: HTMLElement, narrow: boolean) {
  const inspect = 'mcp__docs__inspect', selector = 'octopus_show_tools', history = 'archived_plugin';
  const head = get('.dtr-tool-head', region);
  const menu = get('.dtr-tool-sort [role=combobox]', region);
  const direction = get('.dtr-tool-sort > button:last-child', region);
  const expanded = get('.dtr-tool-history', region);
  const names = () => [...region.querySelectorAll('.dtr-tool-name code')].map(el => el.textContent);
  const checkOrder = async (label: string, ascending: boolean, expected: string[]) => {
    const order = ascending ? 'ascending' : 'descending';
    await until(() => head.querySelector('th[aria-sort=' + order + '] button')?.getAttribute('aria-label') === label,
      label + ' ' + order);
    equal(head.querySelectorAll('[aria-sort]').length, 1, 'Only the active column has a sort direction');
    equal(names(), expected, label + ' ' + order);
    equal(get('.oct-sel-label', menu).textContent, label, 'Sort menu follows header');
    equal(direction.textContent, ascending ? '↑' : '↓', 'Sort direction follows header');
    check(expanded.isConnected, 'Sorting must preserve expanded history');
  };
  equal(visible(head), !narrow, 'Use the sort menu on compact screens');
  await checkOrder('声明体积', false, [inspect, selector, 'read', history]);
  await choose(menu, '工具名称');
  await checkOrder('工具名称', true, [history, inspect, selector, 'read']);
  direction.click();
  await checkOrder('工具名称', false, ['read', selector, inspect, history]);
  if (!narrow) {
    equal(head.querySelectorAll('button').length, 5, 'Display policy is not sortable');
    button('调用次数', head).click();
    await checkOrder('调用次数', false, ['read', history, inspect, selector]);
    button('调用次数', head).click();
    await checkOrder('调用次数', true, [selector, inspect, history, 'read']);
    button('使用频率', head).click();
    await checkOrder('使用频率', false, [history, inspect, 'read', selector]);
    button('最近调用', head).click();
    await checkOrder('最近调用', false, [inspect, 'read', history, selector]);
    button('最近调用', head).click();
    await checkOrder('最近调用', true, [history, 'read', inspect, selector]);
    button('工具名称', head).click();
    await checkOrder('工具名称', true, [history, inspect, selector, 'read']);
    button('声明体积', head).click();
    await checkOrder('声明体积', false, [inspect, selector, 'read', history]);
    button('声明体积', head).click();
    await checkOrder('声明体积', true, ['read', selector, inspect, history]);
  }
  await choose(button('展示状态', region), '按需');
  const search = get<HTMLInputElement>('input[type=search]', region);
  const setSearch = (value: string) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, value);
    search.dispatchEvent(new Event('input', { bubbles: true }));
  };
  setSearch('DOCS');
  await until(() => names().length === 1, 'Filter before sorting');
  await choose(menu, '声明体积');
  if (!narrow) button('声明体积', head).click();
  await checkOrder('声明体积', false, [inspect]);
  equal(search.value, 'DOCS', 'Sorting retains the search term');
  equal(get('.oct-sel-label', button('展示状态', region)).textContent, '按需', 'Sorting retains the filter');
  setSearch('');
  await choose(button('展示状态', region), '全部状态');
  await checkOrder('声明体积', false, [inspect, selector, 'read', history]);
}

async function previewDefaultPreset(fixture: Fixture, page: HTMLElement, narrow: boolean) {
  fixture.updateSession(coordinatorPreset, false);
  await until(() => showsDefaultPreset(page, 'standard'), 'default mode ready for preview');
  if (narrow) equal(innerWidth, 360, 'Genuine narrow mode preview');
  else check(innerWidth >= 960, 'Desktop mode preview viewport');
  const region = get(presetRegion, page);
  region.scrollIntoView({ block: 'start' });
  const rect = region.getBoundingClientRect();
  check(visible(region) && rect.left >= -1 && rect.right <= innerWidth + 1 && rect.top >= -1 && rect.bottom <= innerHeight + 1,
    'Default mode region must fit in the screenshot');
  check(region.scrollWidth <= region.clientWidth + 1, 'Default mode content overflows its region');
  equal(fixture.presetWrites, [], 'Preview leaves fixture presets untouched');
  equal(fixture.writes, [], 'Preview leaves fixture routing untouched');
}

async function guardFlow(fixture: Fixture, inline: HTMLElement, agy: {
  writes: Record<string, unknown>[]; save: ReturnType<typeof deferred<Response>>;
  snapshot: { config: { mcpBridge: boolean } };
}) {
  const { t, mount, selections } = fixture;
  let accept = false;
  let confirmations = 0;
  window.confirm = message => {
    check(String(message).includes('尚未保存'), 'Confirmation describes the unsaved configuration');
    confirmations++;
    return accept;
  };
  const bridge = (page: HTMLElement) => get<HTMLInputElement>('form.oct-ds-root input[type=checkbox]', page);
  async function dirty(page: HTMLElement) {
    if (!page.matches('[role=dialog]')) {
      await until(() => page.querySelector('[data-agent-tab=agy]'), 'AGY tab mounted');
      get('[data-agent-tab=agy]', page).click();
      await until(() => page.querySelector('[data-account-toggle=agy]'), 'AGY accounts');
      page.querySelector<HTMLElement>('[data-account-toggle=agy][aria-expanded=false]')?.click();
    }
    await until(() => page.querySelector('.oct-ds-segmented'), 'AGY console sections');
    if (!page.matches('[role=dialog]')) {
      await until(() => renderedText(page).includes('有可用更新'), 'AGY version comparison');
      check(renderedText(page).includes('当前 1.9.0') && renderedText(page).includes('官方最新 1.10.0'), 'Show both CLI versions');
      button('检查版本', page).click();
      await until(() => renderedText(page).includes('已是最新版'), 'Manual CLI version check');
    }
    button('桥接与引擎', page).click();
    await until(() => page.querySelector('form.oct-ds-root input[type=checkbox]'), 'Bridge settings');
    check(bridge(page).checked && renderedText(page).includes('担任总控必需'), 'Bridge state and scope');
    bridge(page).click();
    await until(() => renderedText(page).includes('有未保存的更改') &&
      (page.matches('[role=dialog]') || page.querySelector('[data-agent-tab=agy] .dtr-agent-tab-dirty')), 'Dirty AGY config');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  function keep(page: HTMLElement, attempt: () => void) {
    const count = confirmations;
    attempt();
    equal(confirmations, count + 1, 'Unsaved navigation requires a single confirmation');
    check(!bridge(page).checked, 'Draft is retained');
  }
  await dirty(inline);
  const summary = get('.oct-launch > details > summary', inline);
  keep(inline, () => summary.click());
  accept = true;
  summary.click();
  accept = false;
  await until(() => !inline.querySelector('.dtr-editor'), 'Confirmed discard collapses inline settings');
  button(t('octopusLaunchAgents'), inline).click();
  const main = mount('workbench', 'main');
  await dirty(main);
  const before = selections.length;
  keep(main, () => button('账号与额度', main).click());
  keep(main, () => button(t('octopusRouting'), main).click());
  keep(main, () => get('[data-account-toggle=agy]', main).click());
  keep(main, () => get('[data-agent-tab=codex]', main).click());
  equal(selections.length, before, 'Blocked navigation changed the host panel');
  button('保存引擎配置', main).click();
  await until(() => agy.writes.length === 1, 'AGY save');
  agy.save.resolve(Response.json({ error: 'fixture rejected save' }, { status: 409 }));
  await until(() => renderedText(main).includes('fixture rejected save'), 'Failed save displays the server error');
  check(!bridge(main).checked, 'Failed save dropped the draft');
  button('前往派单共享工具设置', main).click();
  await until(() => renderedText(main).includes('以免丢失草稿'), 'Shared tools jump warns about unsaved changes');
  button('放弃修改', main).click();
  await until(() => bridge(main).checked, 'Discard restores saved config');
  button('前往派单共享工具设置', main).click();
  await until(() => main.querySelector('[data-agent-tab=shared][aria-selected=true]')
    && document.activeElement === main.querySelector('.dtr-host-heading'), 'Open shared tools from embedded bridge');
  const sharedTab = get('[data-agent-tab=shared]', main);
  sharedTab.focus();
  press(sharedTab, 'ArrowLeft');
  await until(() => document.activeElement === main.querySelector('[data-agent-tab=agy]'), 'leave shared tools by keyboard');
  press(get('[data-agent-tab=agy]', main), 'ArrowRight');
  await until(() => document.activeElement === sharedTab, 'a consumed shortcut must not steal tab focus');
  get('[data-agent-tab=agy]', main).click();
  await until(() => main.querySelector('[data-agent-id=agy] .dtr-agent-advanced'), 'AGY advanced controls');
  get('.dtr-agent-advanced > summary', main).click();
  await until(() => main.querySelector('.dtr-local-path-readonly button'), 'AGY path action visible');
  button(t('localAgentsActionAgyPath'), get('.dtr-local-path-readonly', main)).click();
  await until(() => main.querySelector('[data-agent-tab=agy][aria-selected=true]')
    && document.activeElement === main.querySelector('input[placeholder="/usr/local/bin/agy"]'), 'Focus the AGY binary path');
  const widget = mount('badge', 'conversation.session.header.actions');
  await until(() => widget.querySelector('.oct-ds-header-trigger'), 'Session badge');
  get('.oct-ds-header-trigger', widget).click();
  await until(() => document.querySelector('[role=dialog]'), 'AGY console');
  const modal = get('[role=dialog]');
  equal(button('活跃会话', modal).getAttribute('aria-selected'), 'true', 'Session shortcut opens sessions');
  await dirty(modal);
  keep(modal, () => press(bridge(modal), 'Escape'));
  keep(modal, () => modal.parentElement!.click());
  keep(modal, () => button('Close', modal).click());
  agy.save = deferred<Response>();
  button('保存引擎配置', modal).click();
  await until(() => agy.writes.length === 2, 'Save before jumping');
  equal(agy.writes.map(write => write.mcpBridge), [false, false], 'Explicit AGY saves only');
  agy.save.resolve(Response.json({ status: { ...agy.snapshot, updatedAt: 2, config: { ...agy.snapshot.config, mcpBridge: false } } }));
  await until(() => renderedText(modal).includes('引擎与桥接配置已保存') && !renderedText(modal).includes('有未保存的更改'), 'Saved AGY configuration');
  button('前往派单共享工具设置', modal).click();
  await until(() => !modal.isConnected && document.activeElement === main.querySelector('.dtr-host-heading'), 'Save and jump to delegation tools');
  equal(selections.slice(before), ['octopus'], 'A modal jump navigates once');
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
    snapshot: { enabled: true, updatedAt: 1, sessions: [], accounts: [], models: [],
      config: { mcpBridge: scenario !== 'shared', sessionIdleTtlMs: 1800000, requestTimeoutMs: 600000, geoFenceMode: 'block' } },
  };
  const first = scenario === 'accounts-first';
  const accounts = scenario.startsWith('accounts') ? accountService() : undefined;
  const analyticsPreview = scenario === 'analytics-preview' || scenario === 'analytics-dark-preview' || scenario === 'analytics-mobile-preview';
  const analyticsMock = analyticsPreview ? analyticsService() : undefined;
  const forceDeletePreview = scenario === 'force-delete-preview' || scenario === 'force-delete-result-preview';
  const forceDeleteMock = forceDeletePreview ? forceDeleteService() : undefined;
  const toolsPreview = scenario === 'tools-preview' || scenario === 'tools-mobile-preview';
  const unified = scenario.startsWith('unified-');
  const catalog = scenario === 'unified-catalog';
  const presetPreview = unified || toolsPreview || scenario === 'work-style-preview' || scenario === 'work-style-mobile-preview';
  const layout = scenario === 'shared' || presetPreview || scenario === 'guard' || !!accounts || analyticsPreview || forceDeletePreview;
  let probes = 0;
  Object.assign(window, {
    fetch: async (url: URL | string, init?: RequestInit) => {
      const accountResponse = accounts?.handle(String(url), init);
      if (accountResponse) return accountResponse;
      if (String(url).endsWith('/plugins/agy-acp/status') && !init?.method) {
        return layout ? Response.json(agy.snapshot) : Response.json({}, { status: 503 });
      }
      if (String(url).endsWith('/plugins/agy-acp/env/versions') && init?.method === 'POST') {
        const { force } = JSON.parse(String(init.body));
        return Response.json({ ok: true, versions: {
          current: force ? '1.10.0' : '1.9.0', latest: '1.10.0', state: force ? 'current' : 'update', checkedAt: Date.now(),
        } });
      }
      if (scenario === 'guard' && String(url).endsWith('/plugins/agy-acp/config') && init?.method === 'POST') {
        agy.writes.push(JSON.parse(String(init.body)));
        return agy.save.promise;
      }
      const origin = (window as unknown as { dtrOrigin: string }).dtrOrigin;
      const requestUrl = new URL(String(url), origin);
      if (requestUrl.origin === origin && init?.method === 'GET' && requestUrl.pathname === '/api/octopus/analytics' && analyticsMock) {
        return analyticsMock.handle(requestUrl);
      }
      if (requestUrl.origin === origin && init?.method === 'GET' && requestUrl.pathname === '/api/octopus/runs/stream') return new Response(null, { status: 503 });
      if (requestUrl.origin === origin && init?.method === 'GET' && requestUrl.pathname === '/api/octopus/runs') return Response.json({ runs: [] });
      if (requestUrl.origin === origin && init?.method === 'GET' && requestUrl.pathname === '/api/octopus/worktrees' && forceDeleteMock) {
        return forceDeleteMock.handleSizes();
      }
      if (requestUrl.origin === origin && init?.method === 'POST' && requestUrl.pathname === '/api/octopus/sessions') {
        if (forceDeleteMock) return forceDeleteMock.handle(JSON.parse(String(init.body)));
        equal(JSON.parse(String(init.body)), { action: 'list' }, 'Only session listing is allowed in this fixture');
        return Response.json({ sessions: [] });
      }
      if (String(url).includes('octopus/status')) {
        probes++;
        if (scenario === 'guard') {
          return Response.json({
            fresh: true,
            agents: [
              { id: 'codex', label: 'Codex', enabled: true, available: false, error: 'Codex account status timed out before identity could be confirmed', models: [{ id: 'gpt-5', label: 'GPT-5', efforts: ['medium'] }], probedAt: 1 },
              { id: 'agy', label: 'AGY', enabled: true, available: false, signedIn: false, accounts: [], models: [], probedAt: 1 },
            ],
          });
        }
        return Response.json({agents:[{
          id:'codex',label:'Codex',enabled:true,available:true,signedIn:true,probedAt:Date.now(),
          models:[{id:'gpt-6.2-sol',label:'Sol',efforts:['low','high']}],
        }],fresh:true});
      }
      if (String(url).includes('octopus/host-tools')) {
        if (!requestUrl.searchParams.has('exposure')) return Response.json({ tools: [] });
        equal(requestUrl.searchParams.get('exposure'), catalog ? '' : 'primary', 'Tool report must follow the active chat');
        if (requestUrl.searchParams.has('usage')) {
          const name = 'mcp__docs__inspect';
          const time = Date.now();
          const records = [{ time, source: 'main', sessionId: 'primary', outcome: 'success' }];
          return Response.json({ usage: { sessions: 1, partial: false, turns: 4, since: time, workerSince: null,
            tools: [
              { name, calls: 3, turns: 2, success: 2, failed: 1, last: time },
              { name: 'read', calls: 12, turns: 1, success: 12, failed: 0, last: time - 60000 },
              { name: 'archived_plugin', calls: 4, turns: 3, success: 4, failed: 0, last: time - 120000 },
            ],
            ...(requestUrl.searchParams.has('tool') && { details: { name, records, daily: [] } }) } });
        }
        if (unified) {
          const name = 'mcp__docs__inspect';
          const tools = [{ name, bytes: 8000, eligibility: 'auto', state: 'direct', shared: true },
            { name: 'read', bytes: 940, eligibility: 'required', state: 'direct' },
            { name: 'local_agent_cancel', bytes: 300, eligibility: 'auto', state: 'direct' }];
          const published = { direct: ['read', 'local_agent_cancel'], deferred: [name], gateways: ['dsh_call_tool', 'dsh_discover_tools'],
            compressed: [], conflicts: [], budget: 20000, originalBytes: 10000, estimatedBytes: 10000, catalogBytes: 200, time: Date.now() };
          const body = init?.body && JSON.parse(String(init.body));
          const pin = body?.scope === 'coordinators' && body?.overrides?.[name] === 'direct';
          const plan = pin ? { ...published, direct: [...published.direct, name], deferred: [], compressed: [name],
            originalBytes: 24000, estimatedBytes: 18000 } : published;
          return Response.json({ exposure: { reason: catalog ? 'catalog' : 'agy', ready: true, originalBytes: 9240,
            visibleBytes: 9240, tools: catalog ? [] : tools, catalog: catalog ? tools : [], selectorBytes: 1100,
            agyDefaultDirect: published.direct, agy: plan, ...(!catalog && { engine: 'agy', model: 'Gemini', published }) } });
        }
        return Response.json({ exposure: { reason: 'adaptive', originalBytes: 30131, visibleBytes: 1300, selectorBytes: 1169, tools: [
          { name: 'read', bytes: 128, state: 'direct', eligibility: 'required' },
          { name: 'mcp__docs__inspect', bytes: 30000, state: 'deferred', eligibility: 'auto', shared: true },
        ] } });
      }
      return deny(`fetch ${init?.method ?? 'GET'} ${String(url)}`)();
    },
    XMLHttpRequest:deny('XHR'), WebSocket:deny('WebSocket'), EventSource:undefined,
  });
  const report = { ok: false, react: globals.dtrTestRuntime?.react?.version, renderer: globals.dtrTestRuntime?.dom?.version, viewport: `${innerWidth}×${innerHeight}`, steps, error: '' };
  const capture = analyticsPreview ? 'analytics' : forceDeletePreview ? 'force-delete' : presetPreview ? 'presets' : scenario === 'routing-preview' ? 'routing' : scenario === 'picker-preview' ? 'picker'
    : accounts && scenario.endsWith('preview') ? 'accounts' : undefined;
  try {
    const locale = scenario === 'narrow' || scenario === 'medium' || scenario === 'guard' || scenario === 'accounts-narrow' ||
      capture ? 'zh' : 'en';
    const fixture = setup(scenario === 'legacy', locale, scenario === 'paired', scenario === 'availability', layout, !!accounts, first,
      scenario === 'shared' || (presetPreview && !catalog), catalog);
    try {
      if (analyticsPreview && analyticsMock) {
        await analyticsFlow(fixture, scenario, analyticsMock);
        steps.push('Analytics dashboard KPIs, SVG trend chart, breakdowns, filters, and responsive layout verified.');
      } else if (forceDeletePreview && forceDeleteMock) {
        await forceDeleteFlow(fixture, scenario, forceDeleteMock);
        steps.push(`Force-delete ${scenario === 'force-delete-preview' ? 'two-tier preflight' : '3-state mixed result'} dialog verified.`);
      } else {
      if (layout) {
        await until(() => document.querySelector('.oct-launch > details > summary'), 'settings launcher');
        get('.oct-launch > details > summary').click();
      }
      await until(() => document.querySelector('.dtr-editor'), 'Settings section render');
      const {t} = fixture;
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
      check(!page.querySelector('.dtr-diagnostics'), 'Native grants are absent');
      check(!renderedText(page).includes('DSH subagents first'), 'No channel priority settings');
      if (layout) {
        if (unified) {
          const region = get('.dtr-exposure', page);
          get('summary', region).click();
          await until(() => region.querySelector('.dtr-tool-item'), 'unified tool list');
          const first = get('.dtr-tool-item', region);
          const picker = get<HTMLButtonElement>('[role=combobox]', first);
          check(!picker.disabled, 'Editing global preferences does not depend on the selected engine');
          if (catalog) {
            const confirm = button('同时应用到 AGY 总控', region);
            await until(() => !confirm.disabled, 'old preferences require a successful preview');
            equal(fixture.writes, [], 'preview cannot migrate preferences');
            confirm.click();
          } else {
            check(first.textContent?.includes('按需'), 'Use the published AGY policy instead of the DSH host row');
            await choose(button('展示状态', region), '直接');
            await choose(button('使用情况', region), '未调用');
            equal([...region.querySelectorAll('.dtr-tool-name')].map(el => el.textContent), ['local_agent_cancel'], 'independent status and usage filters');
            await choose(button('使用情况', region), '全部使用情况');
            await choose(button('展示状态', region), '全部状态');
            await choose(get('[role=combobox]', get('.dtr-tool-item', region)), '始终直接');
            await until(() => region.textContent?.includes('已压缩描述'), 'AGY budget preview');
            button('DSH 原生预览', region).click();
            await until(() => region.textContent?.includes('预计直接'), 'native projection');
            button('AGY 预览', region).click();
            await until(() => region.textContent?.includes('已压缩描述'), 'AGY projection');
            button('当前会话', region).click();
          }
          await until(() => !button(t('save'), page).disabled, 'unified draft can save');
          equal(fixture.writes, [], 'No early writes');
          button(t('save'), page).click();
          await until(() => fixture.writes.length === 1, 'unified draft saved');
          equal(fixture.saved().toolExposure, { mode: 'adaptive', scope: 'coordinators', overrides: { mcp__docs__inspect: 'direct' } },
            'One config shared by both coordinator engines');
          equal(fixture.sessionWrites, [], 'No session preset change');
          equal(agy.writes, [], 'No regular AGY configuration change');
          region.scrollIntoView({ block: 'start' });
          steps.push('Global edit, opt-in, independent filters and engine preview verified.');
        } else if (toolsPreview) {
          fixture.updateSession(coordinatorPreset, false);
          const region = get('.dtr-exposure', page);
          get('summary', region).click();
          await until(() => region.textContent?.includes('50.0%'), 'tool usage summary');
          get('.dtr-tool-name', region).click();
          await until(() => region.querySelector('.dtr-tool-record'), 'recent call history');
          await checkToolSorting(region, scenario === 'tools-mobile-preview');
          equal(fixture.writes, [], 'Sorting does not write preferences');
          get('.dtr-exposure-report', region).scrollIntoView({ block: 'start' });
          for (const box of [region, get('.dtr-exposure-tools', region), get('.dtr-tool-item', region)])
            check(box.scrollWidth <= box.clientWidth + 1, 'Tool details overflow the available width');
          steps.push('Tool sorting, filter retention, history and responsive layout verified.');
        } else if (presetPreview) {
          await previewDefaultPreset(fixture, page, scenario === 'work-style-mobile-preview');
          steps.push('New-session default mode preview using the fixture preset registry.');
        } else if (accounts && first) {
          check(!page.querySelector('[data-agent-tab=opencode]'), 'No built-in OpenCode tab');
          button('+ OpenCode (ACP)', page).click();
          await until(() => renderedText(page).includes('$ opencode acp'), 'ACP template filled in');
          check(!!page.querySelector('[data-agent-tab=opencode]'), 'Added ACP agent has a tab');
          equal(fixture.writes.length, 0, 'Adding a template only modifies the draft');
          button(t('save'), page).click();
          await until(() => fixture.writes.length === 1 && page.querySelector('[data-status=saved]'), 'ACP configuration saved');
          const local = fixture.saved().localAgents!;
          const spec = local.customAcpAgents?.find(agent => agent.id === 'opencode');
          check(spec?.command === 'opencode' && spec.args.join(' ') === 'acp', 'Preset command persisted');
          check(local.agents.opencode?.enabled && local.agents.opencode.autoParticipate === false, 'Automatic routing requires opt-in');
          steps.push('OpenCode ACP preset saved with explicit routing.');
        } else if (accounts) {
          await until(() => page.querySelector('[data-agent-tab=codex][data-tab-tone=ready]'), 'saved Codex probe');
          await accountFlow(fixture, page, scenario, accounts);
          steps.push('Production account components with offline host transport, safe submission and account state checks.');
        } else if (scenario === 'shared') {
          await sharedFlow(fixture, page);
          steps.push('One draft across settings, details and Workbench. Efforts, manual selection, saved-only simulation and duplicate save checked.');
          steps.push('New-session default mode saves independently, follows external preset changes and stays synchronized across Settings and Workbench.');
        } else {
          check(probes > 0, 'The guard must reach the mocked same-origin status endpoint');
          await guardFlow(fixture, page, agy);
          steps.push('AGY failed saves retain edits. Tabs, inline collapse, modal exit and a single tools jump verified.');
        }
        if (scenario === 'shared') equal(agy.writes, [], 'No AGY updates from Octopus');
      } else {
        check(!page.textContent?.includes(t('scenarioFill')) && !page.textContent?.includes(t('scenarioPreviewReplace')),
          'Retired recommendation actions must stay hidden');
        const picker = scenarioPrimary(page, 'engineering');
        if (scenario === 'narrow' || scenario === 'desktop') {
          picker.focus();
          press(picker, 'Enter');
          await until(() => document.querySelector('[role=option]'), 'model picker opens');
          if (scenario === 'narrow') {
            equal(innerWidth, 360, 'Genuine narrow viewport');
            check(visible(get('.dtr-scenario-label', page)), 'Narrow layout needs per-field labels');
            check(page.scrollWidth <= page.clientWidth + 1, 'Settings overflow at 360px');
          }
          press(document.activeElement as HTMLElement, 'Escape');
          await until(() => !document.querySelector('[role=option]'), 'Escape cancels model selection');
          check(document.activeElement === picker, 'Cancel lost keyboard focus');
          check(button(t('save'),page).disabled, 'Cancelling a selection changed the draft');
        }
        for (const group of SCENARIO_GROUPS) {
          if (group.id !== 'scout-quick') await choose(scenarioPrimary(page, group.id), 'Codex / gpt-6.2-sol');
        }
        await until(()=>!button(t('save'),page).disabled,'staged manual selections');
        equal(fixture.writes.length,0,'staged routes must leave the saved configuration intact');
        button(t('save'),page).click();
        await until(() => fixture.writes.length === 1 && page.querySelector('[data-status=saved]'), 'scenario rules saved once');
        check(button(t('save'), page).disabled, 'Clean draft must disable save');
        const saved=fixture.saved();
        equal(Object.keys(saved.scenarioRoutes ?? {}).sort(),
          ['architecture', 'code-review', 'debugging-qa', 'engineering', 'frontend-visual', 'quick', 'writing-creative'],
          'Six manually selected groups and the paused legacy category are saved');
        check(!saved.scenarioRoutes?.['scout-quick'], 'Unedited group stays unset');
        for (const id of ['architecture', 'code-review', 'debugging-qa', 'engineering', 'frontend-visual', 'writing-creative']) {
          check(saved.scenarioRoutes?.[id]?.primary?.channel === 'local', `${id} has a local model`);
        }
        check(saved.scenarioRoutes?.quick?.needsLocalTarget === true, 'Legacy target remains paused');
        check(!saved.smart, 'Legacy smart setting retired');
        check(!saved.reviewed && !saved.candidatePool && !saved.preference,'retired settings migrated');
        if (!capture) {
          const routingAdvanced = get<HTMLDetailsElement>('.dtr-editor > details.dtr-section', page);
          routingAdvanced.open = true;
          check(routingAdvanced.textContent?.includes(t('guidanceHint')), 'Optional guidance scope missing');
          get<HTMLInputElement>('input[type=checkbox]', routingAdvanced).click();
          await until(() => !button(t('save'), page).disabled, 'guidance change can be saved');
          button(t('save'), page).click();
          await until(() => fixture.writes.length === 2 && page.querySelector('[data-status=saved]'), 'guidance change saved');
          check(button(t('save'), page).disabled, 'Save must disable after unrelated changes');
        }
        if (capture === 'picker') get<HTMLButtonElement>('.dtr-scenario-row button',page).click();
        steps.push('Seven editable routes, category overrides, manual model selection and the paused legacy group verified.');
      }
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
const fakeKey = 'fixture-only-opaque-value';
function accountService() {
  const state = {
    actions: [] as string[], refreshes: 0, invalid: false, pendingStatus: false,
    cli: 'managed' as 'managed' | 'local' | 'signed-out' | 'missing', loginBlock: '', ttl: 300_000,
    preview: undefined as undefined | { agent?: string; accountId?: string },
  };
  let activeCodex: null | {
    operationId: string;
    target: 'managed' | 'isolated';
    method: 'oauth' | 'deviceCode';
    phase: 'awaiting_auth' | 'verifying';
    expiresAt: number;
    authUrl?: string;
    redirectUri?: string;
  } = null;
  const rows = {
    codex: [{ accountId: cxId, label: 'Work', enabled: true, busy: false }],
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
    if (target.pathname !== '/api/octopus/accounts/codex') return;
    const agent = 'codex';
    const body = JSON.parse(String(init?.body));
    state.actions.push(agent + '/' + body.action);
    if (init?.method !== 'POST' || init.credentials !== 'same-origin' || init.cache !== 'no-store' || init.redirect !== 'error'
        || target.search || target.hash || Object.hasOwn(body, 'apiKey')) state.invalid = true;
    if (body.action === 'start' && state.loginBlock)
      return Response.json({ error: state.loginBlock, message: fakeKey }, { status: 409 });
    if (agent === 'codex' && body.action === 'isolatedStatus') {
      return Response.json({ home: '/fixture/isolated-homes/codex', signedIn: false });
    }
    if (body.action === 'active') return Response.json({ active: activeCodex });
    if (body.action === 'start') {
      const expiresAt = Date.now() + 300_000;
      const targetKind: 'managed' | 'isolated' = body.target === 'isolated' ? 'isolated' : 'managed';
      if (body.method === 'oauth') {
        const authUrl = 'https://auth.openai.com/oauth/authorize?response_type=code&client_id=app_demo&redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=demo-state';
        const redirectUri = 'http://127.0.0.1:1455/auth/callback';
        activeCodex = { operationId, target: targetKind, method: 'oauth', phase: 'awaiting_auth', expiresAt, authUrl, redirectUri };
        return Response.json({ operationId, method: 'oauth', authUrl, redirectUri, expiresAt });
      }
      activeCodex = { operationId, target: targetKind, method: 'deviceCode', phase: 'awaiting_auth', expiresAt };
      return Response.json({ operationId, verificationUrl: 'https://auth.openai.com/codex/device',
        userCode: 'DEMO-123', expiresAt });
    }
    if (body.action === 'status' || body.action === 'cancel') {
      if (operationId !== body.operationId) state.invalid = true;
      if (body.action === 'status' && state.pendingStatus) {
        return Response.json({ status: 'pending', phase: 'awaiting_auth' });
      }
      activeCodex = null;
      if (body.action === 'status') rows.codex.push({ accountId: 'cx-' + '4'.repeat(32), label: 'Extra', enabled: true, busy: false });
      return Response.json({ status: body.action === 'cancel' ? 'cancelled' : 'succeeded', phase: 'completed' });
    }
    if (body.action !== 'list') {
      const item = rows[agent].find(r => r.accountId === body.accountId);
      if (!item) state.invalid = true;
      else if (body.action === 'rename') item.label = body.label;
      else if (body.action === 'setEnabled') item.enabled = body.enabled;
      else if (body.action === 'remove') {
        rows[agent].splice(rows[agent].findIndex(r => r.accountId === body.accountId), 1);
      }
      else state.invalid = true;
    }
    return Response.json({ accounts: rows[agent], limit: 8 });
  }
  return { state, handle };
}

async function accountFlow(fixture: Fixture, page: HTMLElement, scenario: string, mock: ReturnType<typeof accountService>) {
  const { state } = mock;
  const { t } = fixture;
  const codex = () => get('[data-agent-id=codex]', page);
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
    await until(() => parent.querySelector('[data-accounts] .dtr-account-row'), 'read accounts on demand');
    return get('[data-accounts]', parent);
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
  if (scenario !== 'accounts') {
    const panel = await manage(codex());
    check(!state.invalid && count('codex/list') === 1, 'Same-origin account listing');
    check(page.scrollWidth <= page.clientWidth + 1 && panel.scrollWidth <= panel.clientWidth + 1, 'Account settings fit the viewport');
    return;
  }
  let cx = await manage(codex());
  const start = async () => {
    const form = await edit(cx, 'Add account');
    button('Device code', form).click();
    await until(() => form.textContent?.includes('Get device code'), 'Switch managed login to device code');
    const trigger = button('Get device code', form);
    trigger.click(); trigger.click();
    await until(() => form.querySelector('.dtr-device-code'), 'Device challenge');
    equal(get<HTMLAnchorElement>('a', form).hostname, 'auth.openai.com', 'Official host');
    equal(document.body.innerText.split('DEMO-123').length, 2, 'Code appears only in the device prompt');
    return form;
  };
  click(await start(), 'Cancel sign-in');
  await settled(cx);
  equal(count('codex/cancel'), 1, 'Explicit cancel terminates login');
  state.pendingStatus = true;
  await start();
  click(codex(), 'Close accounts');
  await until(() => !codex().querySelector('[data-accounts=codex]'), 'Accounts panel closed');
  equal(count('codex/cancel'), 1, 'Closing accounts panel does not cancel active server login');
  cx = await manage(codex());
  await until(() => cx.querySelector('.dtr-account-edit'), 'Reopening restores active server login');
  check(!renderedText(cx).includes('DEMO-123'), 'Resumed device-code login never replays userCode');
  click(get('.dtr-account-edit', cx), 'Cancel sign-in');
  await settled(cx);
  equal(count('codex/cancel'), 2, 'Explicit cancel on resumed login terminates it');
  state.pendingStatus = false;
  await start();
  await until(() => renderedText(cx).includes('Extra') && !cx.querySelector('.dtr-device-code'), 'Success reloads list and clears code');
  equal(count('codex/start'), 3, 'No duplicate logins');
  check(!state.invalid && state.refreshes > 0, 'Validated transport and saved discovery refresh');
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
  await until(() => codex().querySelector('[aria-label="Isolated Codex authentication"]') && codex().querySelector('[data-accounts=codex]'),
    'Isolated Codex auth opens without auto-expanding managed add form');
  check(!codex().querySelector('.dtr-account-edit'), 'Managed add form stays collapsed in isolated mode');
  equal(count('codex/start'), beforeLogin, 'Opening the auth panel never requests a code');
  const managedForm = await edit(get('[data-accounts=codex]', codex()), 'Add account');
  button('Device code', managedForm).click();
  await until(() => managedForm.textContent?.includes('Get device code'), 'Switch to device code for blocked start');
  state.loginBlock = 'account_isolation_busy';
  click(managedForm, 'Get device code');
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
  button(t('octopusLaunchRouting'), page).click();
  const main = fixture.mount('account-workbench', 'main');
  await until(() => main.querySelector('.oct-sim-notice'), 'real saved-only simulator mounted');
  const form = get<HTMLFormElement>('.oct-form', main);
  get<HTMLDetailsElement>('.dtr-editor > details.dtr-section:has(.oct-sim-notice)', main).open = true;
  const submit = button(t('octopusSimulate'), form);
  await choose(button(t('octopusAccount'), form), 'Codex · Work', labels => {
    check(labels.includes('Codex · Extra'), 'The newly added managed account is available');
    check(!labels.some(s => /Blank fixture|Implicit fixture|cx-|oc-|^$/.test(s)), 'Never offer an opaque or implicit account');
  });
  await until(() => !submit.disabled, 'pinned simulation available');
  submit.click();
  await until(() => state.preview && !submit.disabled && form.querySelector('section[aria-live=polite] strong')?.textContent?.includes('Work'),
    'simulation result rendered for the selected account');
  check(state.preview?.agent === 'codex' && state.preview?.accountId === cxId, 'Pin includes matching executor');
  check(!renderedText(form).includes(cxId), 'No opaque identifier in simulation');
  const accounts = get('[data-accounts=codex]', page);
  button('Disable', accounts).click();
  await until(() => accounts.querySelector('.dtr-account-edit'), 'disable pinned account');
  button('Confirm', accounts).click();
  await until(() => submit.disabled && form.querySelector('[role=alert]') && renderedText(accounts).includes('Disabled'), 'refresh invalidates form pin');
  check(!renderedText(form).includes(cxId), 'Stale pin retains its readable label');
  const scenario = get('.dtr-scenario-row:not(.dtr-scenario-head)', main);
  const primary = get('.dtr-scenario-cell', scenario);
  await choose(get('[role=combobox]', primary), 'Codex / gpt-5');
  await until(() => primary.querySelectorAll('[role=combobox]').length === 2, 'separate account selector for chosen model');
  await choose(primary.querySelectorAll<HTMLElement>('[role=combobox]')[1]!, 'Extra');
  equal(fixture.writes.length, 0, 'Picker changes are drafts');
  await until(() => !button(t('save'), main).disabled, 'scenario pin can be saved');
  button(t('save'), main).click();
  await until(() => fixture.writes.length === 1, 'scenario pin persisted');
  const pinned = fixture.saved().scenarioRoutes?.['frontend-visual']?.primary;
  check(pinned?.channel === 'local' && pinned.agent === 'codex' && pinned.accountId === 'cx-' + '4'.repeat(32), 'Persisted named account');
  check(!JSON.stringify(fixture.writes).includes(fakeKey), 'No key in settings writes');
}

function analyticsService() {
  const now = new Date('2026-12-21T18:30:00+08:00').getTime();
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const requests: AnalyticsQuery[] = [];

  const records: AnalyticsRunRecord[] = [];
  const projects = [
    { project: '/workspace/dsh-octopus', projectName: 'dsh-octopus' },
    { project: '/workspace/orca-core', projectName: 'orca-core' },
    { project: '/workspace/web-console', projectName: 'web-console' },
  ];
  const agents = [
    { agent: 'codex', agentLabel: 'Codex', model: 'gpt-5.4' },
    { agent: 'codex', agentLabel: 'Codex', model: 'gpt-6.3-astra' },
    { agent: 'agy', agentLabel: 'AGY', model: 'gemini-4-neon' },
    { agent: 'agy', agentLabel: 'AGY', model: 'claude-sonnet-4-6' },
    { agent: 'opencode', agentLabel: 'OpenCode', model: 'kimi-k2.5' },
  ];
  const categories = ['frontend-engineering', 'backend-data', 'code-review', 'scout', 'debugging', 'deep'] as const;

  let seq = 1;
  // Populate 14 days of realistic multi-agent activity (plus a couple older records for 30d window).
  const dayCounts = [2, 3, 2, 4, 3, 2, 4, 5, 7, 6, 9, 8, 11, 10];
  for (let d = 13; d >= 0; d--) {
    const count = dayCounts[13 - d]!;
    const dayBase = now - d * DAY - 6 * HOUR;
    for (let i = 0; i < count; i++) {
      const id = seq++;
      const a = agents[id % agents.length]!;
      const p = projects[id % projects.length]!;
      const cat = categories[id % categories.length]!;
      // Overlap pairs of runs on recent days so parallelSavedMs is realistically > 0.
      const offsetMs = i % 2 === 1 ? (i - 1) * 35 * 60_000 + 8 * 60_000 : i * 35 * 60_000;
      const startedAt = Math.min(now - 90_000, dayBase + offsetMs);
      const durationMs = 45_000 + ((id * 37_000) % 210_000);
      const isLive = d === 0 && i === count - 1;
      const phase = isLive
        ? 'running'
        : id % 13 === 0
          ? 'failed'
          : id % 17 === 0
            ? 'killed'
            : 'completed';
      const readOnly = cat === 'scout' || cat === 'code-review';
      const worktreeOutcome = readOnly
        ? 'none'
        : isLive || (d === 0 && i === count - 2)
          ? 'active'
          : phase === 'failed'
            ? 'failed'
            : id % 9 === 0
              ? 'cleaned_empty'
              : id % 11 === 0
                ? 'discarded'
                : id % 14 === 0
                  ? 'handed_off'
                  : 'merged';
      const input = 9_500 + (id * 3_100) % 24_000;
      const cachedRead = 26_000 + (id * 7_300) % 62_000;
      const cachedWrite = 2_400 + (id * 900) % 6_000;
      const output = 3_800 + (id * 1_450) % 11_000;
      const reasoning = a.agent === 'codex' ? 1_200 + (id * 600) % 4_500 : 0;
      records.push({
        runId: `run-fixture-${id}`,
        startedAt,
        ...(isLive ? {} : { finishedAt: startedAt + durationMs }),
        updatedAt: isLive ? now : startedAt + durationMs,
        durationMs,
        turns: 1 + (id % 4),
        phase,
        agent: a.agent,
        agentLabel: a.agentLabel,
        model: a.model,
        category: cat,
        project: p.project,
        projectName: p.projectName,
        readOnly,
        worktreeOutcome,
        tokens: {
          input,
          cachedRead,
          cachedWrite,
          output,
          reasoning,
          total: input + cachedRead + cachedWrite + output + reasoning,
          reported: true,
        },
      });
    }
  }
  // Extra older records for 30d window contrast.
  for (let extra = 0; extra < 8; extra++) {
    const startedAt = now - (18 + extra) * DAY;
    records.push({
      runId: `run-old-${extra}`,
      startedAt,
      finishedAt: startedAt + 95_000,
      updatedAt: startedAt + 95_000,
      durationMs: 95_000,
      turns: 2,
      phase: 'completed',
      agent: 'codex',
      agentLabel: 'Codex',
      model: 'gpt-5.4',
      category: 'deep',
      project: '/workspace/dsh-octopus',
      projectName: 'dsh-octopus',
      readOnly: false,
      worktreeOutcome: 'merged',
      tokens: {
        input: 14_000,
        cachedRead: 38_000,
        cachedWrite: 3_000,
        output: 6_200,
        reasoning: 2_100,
        total: 63_300,
        reported: true,
      },
    });
  }

  const agyAccounts = [
    {
      accountId: 'agy-work-main',
      accountLabel: 'Work Primary (Pro)',
      totals: {
        requests: 84,
        rateLimited: 1,
        failed: 1,
        inputTokens: 420_000,
        cachedReadTokens: 1_580_000,
        cachedWriteTokens: 110_000,
        outputTokens: 295_000,
        reasoningTokens: 0,
        totalTokens: 2_405_000,
      },
      families: {},
      lastUsedAt: now - 14 * 60_000,
    },
    {
      accountId: 'agy-studio-backup',
      accountLabel: 'Studio Pool #2',
      totals: {
        requests: 41,
        rateLimited: 3,
        failed: 2,
        inputTokens: 235_000,
        cachedReadTokens: 710_000,
        cachedWriteTokens: 54_000,
        outputTokens: 148_000,
        reasoningTokens: 0,
        totalTokens: 1_147_000,
      },
      families: {},
      lastUsedAt: now - 2 * HOUR,
    },
    {
      accountId: 'agy-personal',
      accountLabel: 'Personal Sandbox',
      totals: {
        requests: 19,
        rateLimited: 0,
        failed: 0,
        inputTokens: 98_000,
        cachedReadTokens: 320_000,
        cachedWriteTokens: 18_000,
        outputTokens: 66_000,
        reasoningTokens: 0,
        totalTokens: 502_000,
      },
      families: {},
      lastUsedAt: now - 19 * HOUR,
    },
  ];
  const sumCounter = {
    requests: 144,
    rateLimited: 4,
    failed: 3,
    inputTokens: 753_000,
    cachedReadTokens: 2_610_000,
    cachedWriteTokens: 182_000,
    outputTokens: 509_000,
    reasoningTokens: 0,
    totalTokens: 4_054_000,
  };
  const accountUsage: AccountUsageSnapshot = {
    retentionDays: 90,
    updatedAt: now,
    today: { totals: { ...sumCounter, requests: 28, rateLimited: 1, failed: 0, totalTokens: 820_000 }, accounts: agyAccounts.slice(0, 2) },
    last7Days: { totals: sumCounter, accounts: agyAccounts },
    allTime: { totals: { ...sumCounter, requests: 312, totalTokens: 8_940_000 }, accounts: agyAccounts },
  };
  const workspace: AnalyticsWorkspaceHealth = {
    worktreesAvailable: true,
    worktreeCount: 7,
    worktreeBytes: 42_800_000,
    pendingCount: 2,
    orphanCount: 1,
    safeCleanBytes: 12_400_000,
    sessionCount: 26,
    sessionBytes: 6_450_000,
  };

  return {
    requests,
    handle(url: URL) {
      const query = Object.fromEntries(url.searchParams) as AnalyticsQuery;
      requests.push(query);
      const snapshot = buildAnalyticsSnapshot({
        query,
        records,
        now,
        accountUsage,
        workspace,
      });
      return Response.json(snapshot);
    },
  };
}

async function analyticsFlow(fixture: Fixture, scenario: string, mock: ReturnType<typeof analyticsService>) {
  const { t } = fixture;
  await until(() => document.querySelector('.oct-launch nav button'), 'launcher ready');
  button(t('octopusLaunchAnalytics'), get('#fixture')).click();
  fixture.unmount('fixture');
  const host = fixture.mount('fixture', 'main');
  await until(() => host.querySelector('[data-analytics-dashboard=true] [data-analytics-kpis=true]'), 'analytics KPIs rendered');

  const root = get('[data-analytics-dashboard=true]', host);
  check(root.querySelectorAll('.oct-an-kpi').length === 5, 'Five KPI cards rendered');
  check(!!root.querySelector('[data-analytics-trend=true] svg'), 'SVG trend chart rendered');
  check(!!root.querySelector('[data-analytics-breakdown=agents-models]'), 'Agents & models breakdown rendered');
  check(!!root.querySelector('[data-analytics-breakdown=categories]'), 'Routing categories breakdown rendered');
  check(!!root.querySelector('[data-analytics-insights=projects-worktrees]'), 'Projects & worktree funnel rendered');
  check(!!root.querySelector('[data-analytics-insights=agy-health]'), 'AGY account health rendered');
  check(renderedText(root).includes('429 × 3'), 'AGY rate-limit highlight visible');

  if (scenario === 'analytics-preview') {
    const usage = get('[data-analytics-usage]', root);
    check(renderedText(usage).includes('$'), 'Estimated API cost shown');
    get<HTMLButtonElement>('[data-usage-mode="day"]', usage).click();
    await until(() => !!usage.querySelector('[data-usage-date]'), 'Daily totals');
    get<HTMLButtonElement>('[data-usage-date] button', usage).click();
    await until(() => !!usage.querySelector('[data-usage-model="gpt-6.3-astra"]'), 'Daily models expanded');
    get<HTMLButtonElement>('[data-usage-model="gpt-6.3-astra"] button', usage).click();
    await until(() => mock.requests.at(-1)?.model === 'gpt-6.3-astra' && !root.hasAttribute('data-refreshing'), 'Model selected');
    get<HTMLButtonElement>('[data-usage-mode="model"]', usage).click();
    await until(() => usage.querySelectorAll('[data-usage-model]').length === 1, 'Filtered model totals');
    get<HTMLButtonElement>('[data-filter-chip="model"]', root).click();
    await until(() => usage.querySelectorAll('[data-usage-model]').length === 5, 'Model filter cleared');

    get<HTMLButtonElement>('[data-range="custom"]', root).click();
    await until(() => !!root.querySelector('.oct-an-dates'), 'Calendar inputs');
    const dates = () => root.querySelectorAll<HTMLInputElement>('.oct-an-dates input[type=date]');
    const setDate = (index: number, date: string) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(dates()[index], date);
      dates()[index]!.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const apply = get<HTMLButtonElement>('.oct-an-dates button', root);
    const last = dates()[1]!.value;
    setDate(0, '2027-01-01');
    await until(() => apply.disabled, 'Reversed dates rejected');
    setDate(0, last);
    await until(() => !apply.disabled, 'Same-day range accepted');
    apply.click();
    await until(() => {
      const query = mock.requests.at(-1);
      return query?.range === 'custom' && query.from === last && query.to === last && !root.hasAttribute('data-refreshing');
    }, 'One calendar date requested');
    equal(root.querySelectorAll('.oct-an-chart-hit').length, 1, 'Single day trend');
    get<HTMLButtonElement>('[data-trend-metric="cost"]', root).click();
    await until(() => get('[data-trend-metric="cost"]', root).getAttribute('aria-selected') === 'true', 'Cost trend active');

    get<HTMLButtonElement>('[data-range="single"]', root).click();
    await until(() => dates().length === 1, 'Single day has one date picker');
    setDate(0, '2026-12-19');
    await until(() => dates()[0]?.value === '2026-12-19', 'Earlier date selected');
    get<HTMLButtonElement>('.oct-an-dates button', root).click();
    await until(() => {
      const query = mock.requests.at(-1);
      return query?.range === 'custom' && query.from === '2026-12-19' && query.to === query.from &&
        !root.hasAttribute('data-refreshing');
    }, 'Selected day applied to dashboard');
    equal(root.querySelectorAll('.oct-an-chart-hit').length, 1, 'Selected day has one bucket');
    equal(get('[data-range="single"]', root).getAttribute('aria-selected'), 'true', 'Single day remains selected');

    // 1. Switch date presets
    get<HTMLButtonElement>('[data-range="30d"]', root).click();
    await until(() => mock.requests.some(r => r.range === '30d') && !root.hasAttribute('data-refreshing'), '30d snapshot loaded');
    get<HTMLButtonElement>('[data-range="7d"]', root).click();
    await until(() => mock.requests.at(-1)?.range === '7d' && !root.hasAttribute('data-refreshing'), '7d snapshot restored');

    // 2. Switch trend metrics: Runs -> Tokens -> Duration -> Runs
    get<HTMLButtonElement>('[data-trend-metric="tokens"]', root).click();
    await until(() => get('[data-trend-metric="tokens"]', root).getAttribute('aria-selected') === 'true', 'tokens trend active');
    get<HTMLButtonElement>('[data-trend-metric="duration"]', root).click();
    await until(() => get('[data-trend-metric="duration"]', root).getAttribute('aria-selected') === 'true', 'duration trend active');
    get<HTMLButtonElement>('[data-trend-metric="runs"]', root).click();
    await until(() => get('[data-trend-metric="runs"]', root).getAttribute('aria-selected') === 'true', 'runs trend active');

    // 3. Keyboard focus on a chart bucket hit target shows live readout
    const hits = root.querySelectorAll<SVGRectElement>('.oct-an-chart-hit');
    check(hits.length >= 7, 'Chart bucket hit targets present');
    hits[hits.length - 1]!.focus();
    await until(() => !!root.querySelector('.oct-an-readout-active'), 'bucket focus readout visible');
    hits[hits.length - 1]!.blur();

    // 4. Toggle By Agent <-> By Model
    get<HTMLButtonElement>('[data-breakdown-mode="model"]', root).click();
    await until(() => !!root.querySelector('[data-model-row="gpt-5.4"]'), 'model breakdown rendered');
    get<HTMLButtonElement>('[data-breakdown-mode="agent"]', root).click();
    await until(() => !!root.querySelector('[data-agent-row="codex"]'), 'agent breakdown restored');

    // 5. Click an agent row to filter, then clear via filter chip
    get<HTMLButtonElement>('[data-agent-row="codex"]', root).click();
    await until(() => !!root.querySelector('[data-filter-chip="agent"]') && mock.requests.some(r => r.agent === 'codex') && !root.hasAttribute('data-refreshing'),
      'agent filter applied');
    get<HTMLButtonElement>('[data-filter-chip="agent"]', root).click();
    await until(() => !root.querySelector('[data-filter-chip="agent"]') && !root.hasAttribute('data-refreshing'), 'agent filter cleared');
  }

  if (scenario === 'analytics-dark-preview') {
    check(document.body.hasAttribute('data-ds-dark-theme'), 'Dark theme active');
    get<HTMLButtonElement>('[data-usage-mode="day"]', root).click();
    get<HTMLButtonElement>('[data-trend-metric="cost"]', root).click();
    get<HTMLButtonElement>('[data-range="single"]', root).click();
    await until(() => !!root.querySelector('[data-usage-date]') && !!root.querySelector('.oct-an-dates'), 'Date controls open');
    get<HTMLButtonElement>('[data-usage-date] button', root).click();
    await until(() => !!root.querySelector('[data-usage-model]'), 'Daily breakdown in dark mode');
    const day = get('[data-usage-date]', root);
    const counts = day.querySelectorAll<HTMLElement>('td > span[title]');
    equal(counts.length, 5, 'All token columns expose exact counts');
    const values = Array.from(counts, cell => Number(cell.title.replaceAll(',', '')));
    equal(values[0]! + values[2]!, values[4], 'Cache and reasoning are included exactly once');
    check(counts[0]!.textContent!.endsWith('K') && counts[2]!.textContent!.endsWith('K'), 'Input/output use compact units');
    check(renderedText(get('.oct-an-usage tfoot', root)).includes('M'), 'Total uses compact units');
    check(!!root.querySelector('.oct-an-chart-svg path'), 'Cost bars rendered');
  }

  if (scenario === 'analytics-mobile-preview') {
    equal(innerWidth, 360, 'Genuine 360px mobile viewport');
  }

  // Zero horizontal overflow check across workbench, scroll container, dashboard root, and all cards
  const boxes = [
    get('.oct-workbench', host),
    get('.oct-page', host),
    root,
    ...Array.from(root.querySelectorAll<HTMLElement>('.oct-an-card')),
  ];
  for (const box of boxes) {
    check(box.scrollWidth <= box.clientWidth + 1,
      `Horizontal overflow detected in ${box.className}: scrollWidth=${box.scrollWidth} > clientWidth=${box.clientWidth}`);
  }
}

function forceDeleteService() {
  const now = new Date('2026-12-31T12:00:00+08:00').getTime();
  let sessions = [
    {
      runId: 'lar-fd0000000001', owner: 'primary', title: '重构会话鉴权边界', agent: 'codex', model: 'gpt-5.4',
      project: '/tmp/fixture-demo-repo', branch: 'octopus/feat-auth-cleanup', updatedAt: now - 15 * 60_000,
      turns: 3, phase: 'completed', archived: false, live: false, pending: false,
      worktreeStatus: 'active', worktreePath: '/tmp/fixture-worktrees/feat-auth-cleanup', activeWorktree: true,
      durationMs: 142_000, totalTokens: 48_200, storageBytes: 420_000,
    },
    {
      runId: 'lar-fd0000000002', owner: 'primary', title: '修复缓存并发竞争', agent: 'agy', model: 'gemini-4-neon',
      project: '/tmp/fixture-demo-repo', branch: 'octopus/fix-cache-race', updatedAt: now - 40 * 60_000,
      turns: 2, phase: 'failed', archived: false, live: false, pending: false,
      worktreeStatus: 'active', worktreePath: '/tmp/fixture-worktrees/fix-cache-race', activeWorktree: true,
      durationMs: 88_000, totalTokens: 19_400, storageBytes: 185_000,
    },
    {
      runId: 'lar-fd0000000003', owner: 'primary', title: '补充文档与示例（已合入）', agent: 'codex', model: 'gpt-5.4',
      project: '/tmp/fixture-demo-repo', branch: 'octopus/merged-docs', updatedAt: now - 90 * 60_000,
      turns: 1, phase: 'completed', archived: false, live: false, pending: false,
      worktreeStatus: 'merged', activeWorktree: false, durationMs: 32_000, totalTokens: 8_100, storageBytes: 64_000,
    },
    {
      runId: 'lar-fd0000000004', owner: 'primary', title: '正在运行的回归扫描', agent: 'agy', model: 'gemini-4-neon',
      project: '/tmp/fixture-demo-repo', updatedAt: now - 10_000,
      turns: 1, phase: 'running', archived: false, live: true, pending: false,
      activeWorktree: false, durationMs: 12_000, storageBytes: 32_000,
    },
  ];
  const calls: Array<{ action: string; mode?: string }> = [];

  return {
    calls,
    handleSizes() {
      return Response.json({
        items: [
          { runId: 'lar-fd0000000001', sizeBytes: 18 * 1024 ** 2 },
          { runId: 'lar-fd0000000002', sizeBytes: 9 * 1024 ** 2 },
        ],
      });
    },
    handle(input: { action: string; mode?: 'keep' | 'discard'; targets?: Array<{ runId: string; turn: number; token?: string }> }) {
      calls.push({ action: input.action, ...(input.mode ? { mode: input.mode } : {}) });
      if (input.action === 'list') return Response.json({ sessions });
      if (input.action === 'previewForceDelete') {
        const forceItems = (input.targets ?? []).map(req => {
          if (req.runId === 'lar-fd0000000001') {
            return {
              runId: req.runId, turn: req.turn, token: `tok-${input.mode}-1`,
              path: '/tmp/fixture-worktrees/feat-auth-cleanup', branch: 'octopus/feat-auth-cleanup',
              ...(input.mode === 'discard' ? { changedFiles: 3, unmergedCommits: 2 } : {}),
            };
          }
          if (req.runId === 'lar-fd0000000002') {
            return {
              runId: req.runId, turn: req.turn, token: `tok-${input.mode}-2`,
              path: '/tmp/fixture-worktrees/fix-cache-race', branch: 'octopus/fix-cache-race',
              ...(input.mode === 'discard' ? { changedFiles: 1, unmergedCommits: 1 } : {}),
            };
          }
          if (req.runId === 'lar-fd0000000003') {
            return { runId: req.runId, turn: req.turn, reason: 'unsupported', branch: 'octopus/merged-docs' };
          }
          return { runId: req.runId, turn: req.turn, reason: 'live' };
        });
        return Response.json({ sessions, forceItems });
      }
      if (input.action === 'confirmForceDelete') {
        sessions = sessions.filter(s => s.runId !== 'lar-fd0000000001');
        return Response.json({
          sessions,
          forceItems: [
            {
              runId: 'lar-fd0000000001', turn: 3, branch: 'octopus/feat-auth-cleanup',
              recordDeleted: true, worktreeDeleted: true, branchDeleted: true,
            },
            {
              runId: 'lar-fd0000000002', turn: 2, branch: 'octopus/fix-cache-race',
              recordDeleted: false, worktreeDeleted: true, reason: 'partial',
            },
          ],
        });
      }
      return Response.json({ sessions });
    },
  };
}

async function forceDeleteFlow(fixture: Fixture, scenario: string, mock: ReturnType<typeof forceDeleteService>) {
  const { t } = fixture;
  await until(() => document.querySelector('.oct-launch nav button'), 'launcher ready');
  button(t('octopusLaunchTasks'), get('#fixture')).click();
  fixture.unmount('fixture');
  const host = fixture.mount('fixture', 'main');
  await until(() => host.querySelector('.oct-tabs button'), 'workbench mounted');
  button(t('sessionTab'), host).click();
  await until(() => host.querySelectorAll('.oct-sm-row').length === 4, 'synthetic sessions rendered');

  const selectAll = get<HTMLInputElement>(`input[aria-label="${t('sessionSelectAll')}"]`, host);
  selectAll.click();
  await until(() => !!host.querySelector('.oct-sm-bulk'), 'bulk selection bar visible');
  button(t('sessionBatchForget'), host).click();
  await until(() => !!host.querySelector('.oct-modal'), 'delete modal opened');

  const modal = () => get('.oct-modal', host);
  button(t('sessionForceEntry'), modal()).click();
  await until(() => renderedText(modal()).includes(t('sessionForceKeepTitle')) && !modal().querySelector('.oct-force-loading'),
    'keep-mode force preflight loaded');
  check(!button(t('sessionForceConfirmKeep'), modal()).classList.contains('oct-danger'), 'Tier 1 confirm is not red');

  const discardRadio = get<HTMLInputElement>(`input[aria-label="${t('sessionForceDiscardTitle')}"]`, modal());
  discardRadio.click();
  await until(() => renderedText(modal()).includes('/tmp/fixture-worktrees/feat-auth-cleanup') &&
    renderedText(modal()).includes('3 个改动文件') && !modal().querySelector('.oct-force-loading'),
    'discard-mode preflight details loaded');
  const discardConfirm = button(t('sessionForceConfirmDiscard'), modal());
  check(discardConfirm.classList.contains('oct-danger') && !discardConfirm.disabled, 'Tier 2 red confirm ready');
  check(renderedText(modal()).includes('非活跃工作树'), 'Residual branch skip reason visible');
  check(modal().scrollWidth <= modal().clientWidth + 1, 'Force-delete preview modal has no horizontal overflow');

  if (scenario === 'force-delete-preview') {
    equal(mock.calls.some(c => c.action === 'confirmForceDelete'), false, 'Preview scenario does not execute deletion');
    return;
  }

  discardConfirm.click();
  await until(() => renderedText(modal()).includes(t('sessionForceResultHeading')), 'force-delete result screen rendered');
  const resultText = renderedText(modal());
  check(resultText.includes('记录已删') && resultText.includes('记录未删') && resultText.includes('分支状态不确定'),
    '3-state partial facts rendered');
  check(resultText.includes('隔离区目录和 Git'), 'Uncertain quarantine/Git guidance visible');
  check(resultText.includes('预检已跳过'), 'Preflight-skipped items preserved in result view');
  check(modal().scrollWidth <= modal().clientWidth + 1, 'Force-delete result modal has no horizontal overflow');
}
