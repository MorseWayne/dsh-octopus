import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import type { ModelCatalog } from '../src/core/recommendations.ts';
import { CODEX_SUBAGENT, isAgyBundleDisabled, readGrantEvidence, type InventoryReader } from '../src/ui/grant-diagnostics.ts';
import { activeModelGrants, inspectModelGrants, MODEL_AUTHORIZATION_ENTRY } from '../src/ui/model-grants.ts';
import type { RoutingFormSnapshot, RoutingMutation } from '../src/ui/routing-editor.ts';
import { en, zh, type Translate } from '../src/ui/settings-copy.ts';

const row = { entryId: `include:${MODEL_AUTHORIZATION_ENTRY}`, moduleName: '@deepseek-ai/dsh-tool-subagent/model-selection-settings', enabled: false, fiberPhase: null };
const mismatch = { name: CODEX_SUBAGENT, installed: true, version: '0.2.2-rc.3', installTarget: { version: '0.2.2-rc.5' }, error: { code: 'incompatible-version', incompatible: [{ name: CODEX_SUBAGENT, version: '0.2.2-rc.3', runtimeVersion: '0.2.2-rc.5' }] } };
function inventory(plugins = [row], bundles = [mismatch]): InventoryReader {
  return { listPlugins: async () => ({ ok: true, value: plugins }), listBundles: async () => ({ ok: true, value: bundles }) };
}

const repoRoot = new URL('../', import.meta.url);
async function bundleModule(relPath: string, customReact?: Record<string, unknown>) {
  const bundled = await build({
    entryPoints: [fileURLToPath(new URL(relPath, repoRoot))],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    external: ['react', 'react-dom', 'react/jsx-runtime'],
  });
  const req = createRequire(import.meta.url);
  const reactMod = customReact ?? React;
  const runtime = req('react/jsx-runtime');
  const jsxMod = customReact
    ? {
        ...runtime,
        jsx: (type: unknown, props: Record<string, unknown>, key?: unknown) => {
          (customReact.recordControl as ((t: unknown, p: Record<string, unknown> | null) => void) | undefined)?.(type, props);
          return runtime.jsx(type, props, key);
        },
        jsxs: (type: unknown, props: Record<string, unknown>, key?: unknown) => {
          (customReact.recordControl as ((t: unknown, p: Record<string, unknown> | null) => void) | undefined)?.(type, props);
          return runtime.jsxs(type, props, key);
        },
      }
    : runtime;
  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function('require', 'module', 'exports', bundled.outputFiles[0]!.text);
  fn((id: string) => (id === 'react' ? reactMod : id === 'react/jsx-runtime' ? jsxMod : req(id)), mod, mod.exports);
  return mod.exports;
}

function makeTranslator(dict: Record<string, string>): Translate {
  return (key, params) => {
    let text = dict[key] ?? key;
    if (params) for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v));
    return text;
  };
}

it('shows exact installed, Host and offered versions only for a reported related incompatibility', async () => {
  assert.deepEqual(await readGrantEvidence(inventory()), { component: 'disabled', conflict: { name: CODEX_SUBAGENT, installed: '0.2.2-rc.3', runtime: '0.2.2-rc.5', offered: '0.2.2-rc.5' } });
  for (const b of [{ ...mismatch, installed: false }, { ...mismatch, name: 'unrelated' }, { ...mismatch, error: { ...mismatch.error, code: 'network' } }, { ...mismatch, version: '0.2.2-rc.5' }]) {
    assert.deepEqual(await readGrantEvidence(inventory([row], [b])), { component: 'disabled' });
  }
});

it('distinguishes missing, failed, active and inaccessible components; preserves partial evidence', async () => {
  assert.deepEqual(await readGrantEvidence(inventory([])), { component: 'missing' });
  for (const phase of ['active', 'failed']) {
    const r: InventoryReader = { ...inventory(), listPlugins: async () => ({ ok: true, value: [{ ...row, enabled: true, fiberPhase: phase }] }), listBundles: async () => { throw Error('sensitive'); } };
    assert.deepEqual(await readGrantEvidence(r), { component: phase });
  }
  assert.deepEqual(await readGrantEvidence(), { component: 'unknown' });
  assert.deepEqual(await readGrantEvidence({ ...inventory(), listPlugins: async () => ({ ok: false }) }), { component: 'unknown' });
});

it('inspects loading, unserved, invalid, disabled, missing, and authorized states read-only without blocking empty routes', () => {
  const required = [{ provider: 'p', model: 'm' }, { provider: 'p2', model: 'm2' }];
  for (const [status, kind] of [['loading', 'loading'], ['unavailable', 'unserved'], ['ready', 'invalid']] as const) {
    const snapshot = { status, writable: true, revision: 1, value: { enabled: true, allowedModels: [null as never] } };
    assert.deepEqual(inspectModelGrants(required, snapshot), { kind, required, missing: required, readOnly: false });
    assert.deepEqual(inspectModelGrants([], snapshot), { kind: 'none', required: [], missing: [], readOnly: false });
  }
  assert.deepEqual(
    inspectModelGrants(required, { status: 'ready', writable: true, value: { enabled: false, allowedModels: [required[1]!] } }),
    { kind: 'disabled', required, missing: required, readOnly: false },
  );
  assert.deepEqual(
    inspectModelGrants(required, { status: 'ready', writable: false, value: { enabled: true, allowedModels: [required[0]!] } }),
    { kind: 'missing', required, missing: [required[1]!], readOnly: true },
  );
  assert.deepEqual(
    inspectModelGrants(required, { status: 'ready', writable: false, value: { enabled: true, allowedModels: required } }),
    { kind: 'authorized', required, missing: [], readOnly: false },
  );
});

it('never recommends a disabled, empty or duplicate Host list', () => {
  const route = { provider: 'example', model: 'A' };
  for (const allowedModels of [[], [route, { ...route }], [null as never]]) {
    const snapshot = { status: 'ready' as const, value: { enabled: true, allowedModels } };
    assert.equal(inspectModelGrants([route], snapshot).kind, 'invalid');
    assert.deepEqual(activeModelGrants(snapshot), []);
    snapshot.value.enabled = false;
    assert.equal(inspectModelGrants([route], snapshot).kind, 'disabled');
    assert.deepEqual(activeModelGrants(snapshot), []);
  }
});

it('reports a disabled AGY bundle only for an installed, deselected bundle without an enabled plugin entry', async () => {
  const name = '@morsewayne/dsh-agy-acp';
  const disabled: InventoryReader = {
    listBundles: async () => ({ ok: true, value: [{ name, installed: true, enabled: false }] }),
    listPlugins: async () => ({ ok: true, value: [] }),
  };
  assert.equal(await isAgyBundleDisabled(disabled), true);
  for (const change of [{ name: 'unrelated' }, { installed: false }, { enabled: true }]) {
    assert.equal(await isAgyBundleDisabled({ ...disabled, listBundles: async () => ({ ok: true, value: [{ name, installed: true, enabled: false, ...change }] }) }), false);
  }
  assert.equal(await isAgyBundleDisabled({ ...disabled, listPlugins: async () => ({ ok: false }) }), false);
  assert.equal(await isAgyBundleDisabled({ ...disabled, listBundles: async () => { throw Error('internal'); } }), false);
  assert.equal(await isAgyBundleDisabled({ ...disabled, listPlugins: async () => ({ ok: true, value: [{ ...row, moduleName: name, enabled: true }] }) }), false);
});

it('renders specific missing models, feasible DSH guidance, and real plugin entry consistently in zh and en without repair or save-blocking copy', async () => {
  const { GrantDiagnostics } = await bundleModule('src/ui/GrantDiagnostics.tsx') as {
    GrantDiagnostics: React.ComponentType<Record<string, unknown>>;
  };
  const catalog: ModelCatalog = {
    groups: [{ id: 'openai', name: 'OpenAI', models: [{ id: 'gpt-5-mini', name: 'GPT-5 Mini' }] }],
    failures: [],
  };
  const missing = [{ provider: 'openai', model: 'gpt-5-mini' }];
  const checked = [{ provider: 'anthropic', model: 'claude-4' }];
  const propsBase = {
    id: 'g-1',
    catalog,
    inventory: () => undefined,
    recheck: async () => 'unchanged',
    dirty: true,
    openPlugins: () => {},
  };

  for (const [locale, expected] of [
    ['zh', {
      path: /插件.*内置插件配置.*子智能体.*模型选择/,
      btn: /前往插件页授权/,
      separate: /保存路由不会修改授权/,
      readOnly: /只读/,
      forbidden: /暂时不能保存|补齐模型授权/,
    }],
    ['en', {
      path: /Plugins.*Built-in plugin settings.*Subagent.*Model selection/,
      btn: /Open Plugins/,
      separate: /Saving routes does not grant access/,
      readOnly: /read-only/i,
      forbidden: /Cannot save yet|Sync model authorization/,
    }],
  ] as const) {
    const disabledHtml = renderToStaticMarkup(React.createElement(GrantDiagnostics, {
      ...propsBase,
      locale,
      status: { kind: 'disabled', required: [...missing, ...checked], missing, readOnly: true },
    }));
    assert.match(disabledHtml, /openai \/ gpt-5-mini/);
    assert.match(disabledHtml, /GPT-5 Mini · OpenAI/);
    assert.match(disabledHtml, expected.path);
    assert.match(disabledHtml, expected.btn);
    assert.match(disabledHtml, expected.separate);
    assert.match(disabledHtml, /anthropic \/ claude-4/);
    assert.match(disabledHtml, expected.readOnly);
    assert.doesNotMatch(disabledHtml, expected.forbidden);

    const missingWithoutNav = renderToStaticMarkup(React.createElement(GrantDiagnostics, {
      ...propsBase,
      openPlugins: undefined,
      locale,
      status: { kind: 'missing', required: missing, missing, readOnly: false },
    }));
    assert.match(missingWithoutNav, /openai \/ gpt-5-mini/);
    assert.match(missingWithoutNav, expected.path);
    assert.doesNotMatch(missingWithoutNav, expected.btn);
    assert.doesNotMatch(missingWithoutNav, expected.forbidden);
  }
});

it('wires client Editor to read grants for display without blocking Save or writing host grants', async () => {
  const buttons: Array<{ label: string; disabled?: boolean; onClick?: () => void }> = [];
  const textOf = (children: unknown): string => Array.isArray(children)
    ? children.map(textOf).join('')
    : typeof children === 'string' || typeof children === 'number'
      ? String(children)
      : children && typeof children === 'object' && 'props' in children
        ? textOf((children as { props?: { children?: unknown } }).props?.children)
        : '';
  const recordControl = (type: unknown, props: Record<string, unknown> | null, children?: unknown) => {
    if (type === 'button') {
      const content = children !== undefined ? children : props?.children;
      buttons.push({
        label: textOf(content).trim(),
        disabled: Boolean(props?.disabled),
        ...(typeof props?.onClick === 'function' ? { onClick: props.onClick as () => void } : {}),
      });
    }
  };
  const states: unknown[] = [];
  let stateIdx = 0;
  let editorInstance: unknown;
  const fakeReact = {
    ...React,
    recordControl,
    createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {
      recordControl(type, props, children.length === 1 ? children[0] : children);
      return (React.createElement as (...args: unknown[]) => unknown)(type, props, ...children);
    },
    useState<T>(initial: T | (() => T)) {
      const idx = stateIdx++;
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const set = (next: T | ((prev: T) => T)) => {
        const val = typeof next === 'function' ? (next as (prev: T) => T)(states[idx] as T) : next;
        states[idx] = val;
        if (val && typeof val === 'object' && 'edit' in (val as object)) editorInstance = val;
      };
      return [states[idx] as T, set] as const;
    },
    useLayoutEffect(effect: () => void | (() => void)) {
      if (editorInstance === undefined) effect();
    },
    useEffect() {},
    useRef<T>(value: T) { return { current: value }; },
    useCallback<T>(fn: T) { return fn; },
    useMemo<T>(fn: () => T) { return fn(); },
    useDeferredValue<T>(value: T) { return value; },
    useReducer<S, I, A>(_reducer: (s: S, a: A) => S, initialArg: I, init?: (arg: I) => S) {
      return [init ? init(initialArg) : (initialArg as unknown as S), () => {}] as const;
    },
    useId: () => 'client-test',
    useSyncExternalStore<T>(_sub: (l: () => void) => () => void, snap: () => T) { return snap(); },
  };

  const clientMod = await bundleModule('src/ui/client.tsx', fakeReact) as { apply(ctx: unknown): void };
  const routing = createDefaultRoutingConfig();
  routing.builtins.deep = { binding: { mode: 'explicit', provider: 'openai', model: 'gpt-5-mini' } };
  let formSnap: RoutingFormSnapshot = { status: 'ready', revision: 1, writable: true, value: { routing } };
  const formWrites: RoutingMutation[][] = [];
  let grantWrites = 0;
  let openedPlugins = 0;
  let closedSettings = 0;
  const slots = new Map<string, (props: Record<string, unknown>) => React.ReactNode>();
  const form = {
    getSnapshot: () => formSnap,
    subscribe: () => () => {},
    async mutate(ops: readonly RoutingMutation[], revision?: number) {
      assert.equal(revision, formSnap.revision);
      formWrites.push(structuredClone([...ops]));
      formSnap = { ...formSnap, revision: (formSnap.revision ?? 0) + 1, value: { routing: ops[0]!.value } };
      return true;
    },
  };
  const grants = {
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 5, value: { enabled: false, allowedModels: [{ provider: 'other', model: 'leftover-b' }] } }),
    subscribe: () => () => {},
    mutate: async () => { grantWrites++; return true; },
  };
  const stops: Array<() => void> = [];
  const ctx = {
    effect(fn: () => (() => void) | void) { const stop = fn(); if (typeof stop === 'function') stops.push(stop); },
    inject() {},
    on: () => () => {},
    get: (key: string) => key === 'pluginNavigation'
      ? { openBundle: () => {}, openList: () => { openedPlugins++; } }
      : undefined,
    locale: { register: () => () => {}, bind: () => makeTranslator(zh) },
    configForms: {
      get: (id: string) => (id === 'octopus' ? form : grants),
      whileServed: (_ns: string[], register: () => () => void) => register(),
    },
    slots: {
      inject: (_k: string, register: () => () => void) => register(),
      register: (options: { name: string }, component: (props: Record<string, unknown>) => React.ReactNode) => {
        slots.set(options.name, component);
        return () => {};
      },
    },
    remote: { $on: () => () => {}, models: { catalog: async () => ({ ok: false, error: { message: 'offline' } }) } },
  };

  clientMod.apply(ctx);
  const EditorComponent = slots.get('settings.section')!;
  assert.ok(EditorComponent);

  const renderOnce = () => {
    buttons.length = 0;
    stateIdx = 0;
    return renderToStaticMarkup(React.createElement(EditorComponent, {
      t: makeTranslator(zh),
      close: () => { closedSettings++; },
    }));
  };

  // Mount RoutingEditor in first pass, then render EditorForm.
  renderOnce();
  const html = renderOnce();
  assert.match(html, /openai \/ gpt-5-mini/);
  assert.match(html, /插件.*内置插件配置.*子智能体.*模型选择/);
  assert.doesNotMatch(html, /补齐模型授权|暂时不能保存/);

  const saveBtn = buttons.find(b => b.label === zh.save)!;
  assert.equal(saveBtn.disabled, true, 'Save stays disabled when clean (no repair button)');
  const openPluginsBtn = buttons.find(b => b.label === '前往插件页授权')!;
  openPluginsBtn.onClick?.();
  assert.equal(openedPlugins, 1);
  assert.equal(closedSettings, 1);

  // Edit historyLimit while grants are disabled with leftover B and catalog is offline, then save.
  const editor = editorInstance as { edit(draft: unknown): void; getSnapshot(): { draft: { historyLimit: string } } };
  editor.edit({ ...editor.getSnapshot().draft, historyLimit: '42' });
  renderOnce();
  const dirtySaveBtn = buttons.find(b => b.label === zh.save)!;
  assert.equal(dirtySaveBtn.disabled, false);
  await (dirtySaveBtn.onClick as () => Promise<void> | void)();
  assert.equal(formWrites.length, 1);
  assert.equal(formSnap.value?.routing?.historyLimit, 42);
  assert.equal(grantWrites, 0);
});
