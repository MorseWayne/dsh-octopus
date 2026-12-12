import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BUILTIN_AGENT_MANIFESTS } from '../src/core/agent-adapter.ts';
import type { StatusSnapshot } from '../src/core/agy-types.ts';
import { deriveExecutorDiagnostics, type ExecutorDiagnosticSummary } from '../src/core/executor-diagnostics.ts';
import { createDefaultHostCapabilitiesConfig, type LocalAgentHostCapabilitiesConfig } from '../src/core/host-tool-policy.ts';
import { createDefaultLocalAgentsConfig, type LocalAgentId, type LocalAgentStatus } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import type { AgyUnsavedGuard } from '../src/ui/agy/index.ts';
import type { AgentTabTone, AgentToolTabId } from '../src/ui/local-agent-tabs.ts';
import * as octopusNav from '../src/ui/octopus-navigation.ts';
import { canNavigateToSharedTools, workbenchNavigation } from '../src/ui/octopus-navigation.ts';
import { routingConfigToDraft, type RoutingDraft } from '../src/ui/routing-editor.ts';
import { en, zh, type Translate } from '../src/ui/settings-copy.ts';
import {
  readStoredAgentsToolTab,
  STORAGE_AGENTS_TOOL_TAB,
  writeStoredAgentsToolTab,
} from '../src/ui/workbench-layout.ts';

const req = createRequire(import.meta.url);
const jsx = req('react/jsx-runtime') as {
  jsx: (type: unknown, props: Record<string, unknown>, key?: unknown) => React.ReactElement;
  jsxs: (type: unknown, props: Record<string, unknown>, key?: unknown) => React.ReactElement;
};
const repoRoot = new URL('..', import.meta.url);

function makeT(locale: 'en' | 'zh'): Translate {
  const dict = locale === 'zh' ? zh : en;
  return (key, params) => {
    let text: string = dict[key];
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v));
      }
    }
    return text;
  };
}

function makeDraft(overrides: Partial<RoutingDraft> = {}): RoutingDraft {
  const base = routingConfigToDraft(createDefaultRoutingConfig());
  return {
    ...base,
    localAgents: createDefaultLocalAgentsConfig(),
    ...overrides,
  };
}

function makeAgySnapshot(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    providerId: 'antigravity-acp',
    enabled: true,
    connected: false,
    agentName: null,
    agentVersion: null,
    tierName: null,
    activeSessions: 0,
    sessions: [],
    mcpBridgeActive: false,
    usageTotals: {
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      cachedWriteTokens: 0,
      reasoningTokens: 0,
    },
    accounts: [],
    models: [],
    reviewProviders: [],
    config: {
      agyBin: '',
      workspaceRoot: '',
      defaultModel: '',
      defaultEffort: '',
      mcpBridge: true,
      sessionIdleTtlMs: 1_800_000,
      requestTimeoutMs: 600_000,
      geoFenceMode: 'block',
    },
    environment: {
      platform: 'linux',
      agyFound: true,
      agyBinPath: '/usr/local/bin/agy',
      agyVersion: '0.4.2',
      manualInstallCommand: 'npm i -g agy',
      installTask: {
        state: 'idle',
        action: 'install',
        message: '',
        logs: [],
        startedAt: 0,
        finishedAt: 0,
        manualCommand: 'npm i -g agy',
      },
    },
    lastError: null,
    updatedAt: 1000,
    ...overrides,
  };
}

interface CapturedControl {
  tag: unknown;
  props: Record<string, unknown>;
}

async function loadNativeUiModule(relPath: string): Promise<{
  exports: Record<string, unknown>;
  controls: CapturedControl[];
  render: (element: React.ReactElement) => string;
}> {
  const entry = fileURLToPath(new URL(relPath, repoRoot));
  const bundled = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    external: ['react', 'react-dom', 'react-dom/server', 'react/jsx-runtime', 'react/jsx-dev-runtime', './octopus-navigation.ts', '../octopus-navigation.ts'],
    define: { 'import.meta.url': JSON.stringify(entry) },
  });
  const code = bundled.outputFiles[0]!.text;
  const controls: CapturedControl[] = [];

  const wrappedReact = {
    ...React,
    createElement(tag: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {
      const nextProps: Record<string, unknown> = props ? { ...props } : {};
      if (nextProps.children === undefined && children.length > 0) {
        nextProps.children = children.length === 1 ? children[0] : children;
      }
      controls.push({ tag, props: nextProps });
      return (React.createElement as (...args: unknown[]) => React.ReactElement)(tag, props, ...children);
    },
  };

  const wrapJsx = (orig: typeof jsx.jsx) => (type: unknown, props: Record<string, unknown>, key?: unknown) => {
    controls.push({ tag: type, props });
    return orig(type, props, key);
  };

  const customReq = (id: string) => {
    if (id === 'react') return wrappedReact;
    if (id === 'react/jsx-runtime') return { ...jsx, jsx: wrapJsx(jsx.jsx), jsxs: wrapJsx(jsx.jsxs) };
    if (id === './octopus-navigation.ts' || id === '../octopus-navigation.ts') return octopusNav;
    return req(id);
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function('require', 'module', 'exports', code);
  fn(customReq, mod, mod.exports);

  return {
    exports: mod.exports,
    controls,
    render(element: React.ReactElement): string {
      controls.length = 0;
      return renderToStaticMarkup(element);
    },
  };
}

function getTabButtonTag(html: string, id: string): string {
  const match = html.match(new RegExp(`<button[^>]*data-agent-tab="${id}"[^>]*>`));
  assert.ok(match, `Expected tab button for "${id}" in HTML`);
  return match[0];
}

function withMockLocalStorage(initial: Record<string, string>, run: (store: Map<string, string>) => void): void {
  const store = new Map(Object.entries(initial));
  const mockStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, String(value));
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
  const lsDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const winDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: mockStorage });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { localStorage: mockStorage },
  });
  try {
    run(store);
  } finally {
    if (lsDesc) Object.defineProperty(globalThis, 'localStorage', lsDesc);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
    if (winDesc) Object.defineProperty(globalThis, 'window', winDesc);
    else delete (globalThis as { window?: unknown }).window;
  }
}

test('orderedAgentTabIds and resolveNextTabKey support LTR, RTL, wrapping, Home, and End', async () => {
  const tabsMod = await loadNativeUiModule('src/ui/local-agent-tabs.ts');
  const orderedAgentTabIds = tabsMod.exports.orderedAgentTabIds as (ids: readonly LocalAgentId[]) => LocalAgentId[];
  const resolveNextTabKey = tabsMod.exports.resolveNextTabKey as (
    key: string,
    tabIds: readonly AgentToolTabId[],
    currentId: AgentToolTabId,
    rtl?: boolean,
  ) => AgentToolTabId | undefined;

  assert.deepEqual(
    orderedAgentTabIds(['custom-x', 'opencode', 'agy', 'codex']),
    ['codex', 'agy', 'opencode', 'custom-x'],
  );

  const ids: readonly AgentToolTabId[] = ['codex', 'agy', 'opencode', 'shared'];
  assert.equal(resolveNextTabKey('ArrowRight', ids, 'codex'), 'agy');
  assert.equal(resolveNextTabKey('ArrowRight', ids, 'shared'), 'codex');
  assert.equal(resolveNextTabKey('ArrowLeft', ids, 'codex'), 'shared');
  assert.equal(resolveNextTabKey('ArrowLeft', ids, 'shared'), 'opencode');
  assert.equal(resolveNextTabKey('ArrowLeft', ids, 'codex', true), 'agy');
  assert.equal(resolveNextTabKey('ArrowRight', ids, 'codex', true), 'shared');
  assert.equal(resolveNextTabKey('Home', ids, 'opencode'), 'codex');
  assert.equal(resolveNextTabKey('End', ids, 'codex'), 'shared');
  assert.equal(resolveNextTabKey('Enter', ids, 'codex'), undefined);
});

test('deriveExecutorTabSummary and deriveSharedToolsTabSummary produce real concise statuses and tones', async () => {
  const tabsMod = await loadNativeUiModule('src/ui/local-agent-tabs.ts');
  const deriveExecutorTabSummary = tabsMod.exports.deriveExecutorTabSummary as (
    summary: ExecutorDiagnosticSummary,
    t: Translate,
    options?: { agyBridgeDirty?: boolean },
  ) => { statusText: string; tone: AgentTabTone; dirty: boolean };
  const deriveSharedToolsTabSummary = tabsMod.exports.deriveSharedToolsTabSummary as (
    savedHost: LocalAgentHostCapabilitiesConfig,
    hasUnsavedHostChanges: boolean,
    t: Translate,
  ) => { statusText: string; tone: AgentTabTone; dirty: boolean };

  const tZh = makeT('zh');
  const tEn = makeT('en');
  const cfg = createDefaultLocalAgentsConfig();
  cfg.agents.codex = { enabled: true };
  cfg.agents.agy = { enabled: true };
  cfg.agents.opencode = { enabled: false };

  const agyTightStatus: LocalAgentStatus = {
    id: 'agy',
    label: 'AGY',
    enabled: true,
    available: true,
    signedIn: true,
    models: [{ id: 'gemini-3', label: 'Gemini 3', efforts: ['high'] }],
    manifest: BUILTIN_AGENT_MANIFESTS.agy,
    probedAt: 1000,
    accounts: [
      { id: 'a1', label: 'A1', signedIn: true, quotaState: 'warning' },
      { id: 'a2', label: 'A2', signedIn: true, quotaState: 'ok' },
      { id: 'a3', label: 'A3', signedIn: false },
    ],
    quota: {
      status: 'warning',
      tightestUsedPercent: 85,
      exhausted: false,
      windows: [{ id: 'pro', label: 'Pro', usedPercent: 85, remainingPercent: 15 }],
    },
  };
  const agyTightSnap = makeAgySnapshot({
    enabled: true,
    models: [{ value: 'gemini-3', name: 'Gemini 3', efforts: ['high'] }],
    accounts: [
      { id: 'a1', label: 'A1', enabled: true, hasSandboxHome: true, activeLeases: 0, families: {}, lastError: null, lastUsedAt: null, authMethod: 'oauth-personal', authStatus: 'logged_in' },
      { id: 'a2', label: 'A2', enabled: true, hasSandboxHome: true, activeLeases: 0, families: {}, lastError: null, lastUsedAt: null, authMethod: 'oauth-personal', authStatus: 'logged_in' },
      { id: 'a3', label: 'A3', enabled: true, hasSandboxHome: true, activeLeases: 0, families: {}, lastError: null, lastUsedAt: null, authMethod: 'oauth-personal', authStatus: 'logged_out' },
    ],
  });
  const tightSummary = deriveExecutorDiagnostics({
    id: 'agy',
    savedConfig: cfg,
    status: agyTightStatus,
    agySnapshot: agyTightSnap,
    probeMeta: { checkedAt: 1000, fresh: true, busy: false },
  });
  assert.deepEqual(deriveExecutorTabSummary(tightSummary, tZh), {
    statusText: '2/3 可用·额度紧张',
    tone: 'warn',
    dirty: false,
  });
  assert.deepEqual(deriveExecutorTabSummary(tightSummary, tEn), {
    statusText: '2/3 · quota tight',
    tone: 'warn',
    dirty: false,
  });
  assert.equal(deriveExecutorTabSummary(tightSummary, tZh, { agyBridgeDirty: true }).dirty, true);

  const agyPluginOff = deriveExecutorDiagnostics({
    id: 'agy',
    savedConfig: cfg,
    status: { ...agyTightStatus, available: false, unavailableReason: 'disabled-agy-plugin' },
    agySnapshot: { ...agyTightSnap, enabled: false },
    probeMeta: { checkedAt: 1000, fresh: true, busy: false },
  });
  assert.deepEqual(deriveExecutorTabSummary(agyPluginOff, tZh), {
    statusText: '插件已停用',
    tone: 'muted',
    dirty: false,
  });

  const ocDisabled = deriveExecutorDiagnostics({
    id: 'opencode',
    savedConfig: cfg,
  });
  assert.deepEqual(deriveExecutorTabSummary(ocDisabled, tZh), {
    statusText: '已停用',
    tone: 'muted',
    dirty: false,
  });

  const agyReadyStale = deriveExecutorDiagnostics({
    id: 'agy',
    savedConfig: cfg,
    status: {
      ...agyTightStatus,
      quota: undefined,
      accounts: [
        { id: 'a1', label: 'A1', signedIn: true, quotaState: 'ok' },
        { id: 'a2', label: 'A2', signedIn: true, quotaState: 'ok' },
        { id: 'a3', label: 'A3', signedIn: false },
      ],
    },
    agySnapshot: agyTightSnap,
    probeMeta: { checkedAt: 1000, fresh: false, busy: false, error: 'timeout' },
  });
  assert.deepEqual(deriveExecutorTabSummary(agyReadyStale, tZh), {
    statusText: '2/3 可用·待确认',
    tone: 'warn',
    dirty: false,
  });
  assert.deepEqual(deriveExecutorTabSummary(agyReadyStale, tEn), {
    statusText: '2/3 usable · stale',
    tone: 'warn',
    dirty: false,
  });

  const hostDefault = createDefaultHostCapabilitiesConfig();
  assert.deepEqual(deriveSharedToolsTabSummary(hostDefault, false, tZh), {
    statusText: '默认 2 组',
    tone: 'ready',
    dirty: false,
  });
  assert.deepEqual(deriveSharedToolsTabSummary({ ...hostDefault, enabled: false }, true, tZh), {
    statusText: '已关闭',
    tone: 'muted',
    dirty: true,
  });
});

test('readStoredAgentsToolTab and writeStoredAgentsToolTab validate persisted tab IDs safely', () => {
  const valid: readonly AgentToolTabId[] = ['codex', 'agy', 'opencode', 'shared'];
  withMockLocalStorage({ [STORAGE_AGENTS_TOOL_TAB]: 'shared' }, (store) => {
    assert.equal(readStoredAgentsToolTab(valid, 'codex'), 'shared');
    store.set(STORAGE_AGENTS_TOOL_TAB, 'bogus');
    assert.equal(readStoredAgentsToolTab(valid, 'codex'), 'codex');
    writeStoredAgentsToolTab('agy');
    assert.equal(store.get(STORAGE_AGENTS_TOOL_TAB), 'agy');
  });
});

test('LocalAgentsPanel honors deep-link priority over stored tab, avoids off-tab AGY mount, and enforces roving tabindex & leaveAgy', async () => {
  const mod = await loadNativeUiModule('src/ui/LocalAgentsPanel.tsx');
  const LocalAgentsPanel = mod.exports.LocalAgentsPanel as React.ComponentType<Record<string, unknown>>;
  const cfg = createDefaultLocalAgentsConfig();
  cfg.agents.codex = { enabled: true };
  cfg.agents.agy = { enabled: true };
  const draft = makeDraft({ localAgents: cfg });
  const statuses: LocalAgentStatus[] = [
    {
      id: 'codex',
      label: 'Codex CLI',
      enabled: true,
      available: true,
      command: '/usr/bin/codex',
      models: [{ id: 'gpt-5', label: 'GPT-5', efforts: ['medium'] }],
      manifest: BUILTIN_AGENT_MANIFESTS.codex,
      probedAt: 1000,
    },
    {
      id: 'agy',
      label: 'AGY',
      enabled: true,
      available: false,
      signedIn: false,
      accounts: [],
      models: [],
      manifest: BUILTIN_AGENT_MANIFESTS.agy,
      probedAt: 1000,
    },
    {
      id: 'opencode',
      label: 'OpenCode',
      enabled: false,
      available: false,
      models: [],
      manifest: BUILTIN_AGENT_MANIFESTS.opencode,
      probedAt: 1000,
    },
  ];
  const snapshot = { agents: statuses, checkedAt: 1000, expiresAt: 61_000, fresh: true, busy: false };
  const agySnapshot = makeAgySnapshot();

  // 1. Stored tab 'agy' must NOT mount renderAgyConsole when deep-link externalSharedFocusToken > 0 wins.
  withMockLocalStorage({ [STORAGE_AGENTS_TOOL_TAB]: 'agy' }, () => {
    let agyConsoleMounts = 0;
    const html = mod.render(React.createElement(LocalAgentsPanel, {
      t: makeT('zh'),
      locale: 'zh',
      draft,
      savedAgents: cfg,
      disabled: false,
      instance: 'deep-ext',
      view: 'agents',
      externalSharedFocusToken: 1,
      agyStatus: agySnapshot,
      statusSnapshot: snapshot,
      renderAgyConsole: () => {
        agyConsoleMounts += 1;
        return React.createElement('div', { 'data-mock-agy': 'true' });
      },
      onChange: () => {},
    }));
    assert.equal(agyConsoleMounts, 0, 'AGY console must not mount when deep-linked to Shared tools');
    assert.match(getTabButtonTag(html, 'shared'), /aria-selected="true"/);
    assert.match(getTabButtonTag(html, 'shared'), /tabindex="0"/);
    assert.match(getTabButtonTag(html, 'agy'), /aria-selected="false"/);
    assert.match(getTabButtonTag(html, 'agy'), /tabindex="-1"/);
    assert.match(html, /data-octopus-section="shared-tools"/);
    assert.doesNotMatch(html, /id="deep-ext-agent-tabpanel-codex"|data-agent-state="|data-mock-agy/);
  });

  // 2. Global workbenchNavigation pending focus request to 'shared-tools' overrides stored tab cleanly.
  octopusNav.openSharedToolsSettings();
  try {
    withMockLocalStorage({ [STORAGE_AGENTS_TOOL_TAB]: 'codex' }, () => {
      const html = mod.render(React.createElement(LocalAgentsPanel, {
        t: makeT('en'),
        locale: 'en',
        draft,
        savedAgents: cfg,
        disabled: false,
        instance: 'deep-global',
        view: 'agents',
        listenGlobalSharedFocus: true,
        agyStatus: agySnapshot,
        statusSnapshot: snapshot,
        onChange: () => {},
      }));
      assert.match(getTabButtonTag(html, 'shared'), /aria-selected="true"/);
    });
  } finally {
    const pending = workbenchNavigation.snapshot().focusRequest;
    if (pending) octopusNav.acknowledgeFocusRequest(pending.seq);
  }

  // 3. Initial AGY tab mounts renderAgyConsole and gates tab switching + ArrowLeft navigation through agyGuardRef.
  withMockLocalStorage({}, (store) => {
    let agyConsoleMounts = 0;
    let guardCalls = 0;
    let allowProceed = false;
    const selectedChanges: AgentToolTabId[] = [];
    const guardRef: { current: AgyUnsavedGuard | null } = {
      current: {
        requestLeave(proceed: () => void) {
          guardCalls += 1;
          if (allowProceed) proceed();
        },
      },
    };

    const html = mod.render(React.createElement(LocalAgentsPanel, {
      t: makeT('zh'),
      locale: 'zh',
      draft,
      savedAgents: cfg,
      disabled: false,
      instance: 'guard-agy',
      view: 'agents',
      initialToolTab: 'agy',
      agyGuardRef: guardRef,
      onToolTabChange: (next: AgentToolTabId) => selectedChanges.push(next),
      agyStatus: agySnapshot,
      statusSnapshot: snapshot,
      renderAgyConsole: () => {
        agyConsoleMounts += 1;
        return React.createElement('div', { 'data-mock-agy': 'true' });
      },
      onChange: () => {},
    }));
    assert.equal(agyConsoleMounts, 1, 'AGY console mounts once AGY tab is active');
    assert.match(html, /data-mock-agy="true"/);
    assert.match(getTabButtonTag(html, 'agy'), /aria-selected="true"/);
    assert.match(getTabButtonTag(html, 'agy'), /tabindex="0"/);

    const codexTabBtn = mod.controls.find(c => c.tag === 'button' && c.props['data-agent-tab'] === 'codex');
    assert.ok(codexTabBtn);
    (codexTabBtn.props.onClick as () => void)();
    assert.equal(guardCalls, 1, 'Leaving AGY tab must consult agyGuardRef.requestLeave');
    assert.deepEqual(selectedChanges, [], 'Blocked leave must not commit tab change');

    allowProceed = true;
    const tablist = mod.controls.find(c => c.props.role === 'tablist');
    assert.ok(tablist);
    let prevented = false;
    (tablist.props.onKeyDown as (ev: {
      key: string;
      nativeEvent: { isComposing: boolean };
      currentTarget: HTMLElement;
      preventDefault: () => void;
    }) => void)({
      key: 'ArrowLeft',
      nativeEvent: { isComposing: false },
      currentTarget: {} as HTMLElement,
      preventDefault: () => { prevented = true; },
    });
    assert.equal(prevented, true);
    assert.equal(guardCalls, 2);
    assert.deepEqual(selectedChanges, ['codex']);
    assert.equal(store.get(STORAGE_AGENTS_TOOL_TAB), 'codex');
  });

  // 4. canNavigateToSharedTools detects Agents panel shell even when Shared tab is currently unmounted.
  const prevDocument = (globalThis as { document?: unknown }).document;
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      querySelector: (selector: string) => selector.includes('data-octopus-agents-panel') ? {} : null,
    },
  });
  try {
    assert.equal(canNavigateToSharedTools(), true);
  } finally {
    if (prevDocument === undefined) delete (globalThis as { document?: unknown }).document;
    else Object.defineProperty(globalThis, 'document', { configurable: true, value: prevDocument });
  }
});

test('SettingsView hides Windows compatibility note on Linux and displays it on win32', async () => {
  const agyMod = await loadNativeUiModule('src/ui/agy/index.ts');
  const SettingsView = agyMod.exports.SettingsView as React.ComponentType<Record<string, unknown>>;
  const linuxHtml = agyMod.render(React.createElement(SettingsView, {
    status: makeAgySnapshot({ serverPlatform: 'linux' }),
    stream: 'live',
    failed: false,
    applyStatus: () => {},
    embedded: true,
    locale: 'zh',
  }));
  assert.doesNotMatch(linuxHtml, /原生 Windows 支持尚不完整/);

  const winHtml = agyMod.render(React.createElement(SettingsView, {
    status: makeAgySnapshot({ serverPlatform: 'win32' }),
    stream: 'live',
    failed: false,
    applyStatus: () => {},
    embedded: true,
    locale: 'zh',
  }));
  assert.match(winHtml, /原生 Windows 支持尚不完整/);
});
