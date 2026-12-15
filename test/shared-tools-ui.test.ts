import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BUILTIN_AGENT_MANIFESTS, type AgentCapabilityManifest } from '../src/core/agent-adapter.ts';
import {
  classifyShareableHostTool,
  createDefaultHostCapabilitiesConfig,
  MNEMON_READ_ONLY_TOOLS,
  type HostToolCatalogItem,
  type LocalAgentHostCapabilitiesConfig,
} from '../src/core/host-tool-policy.ts';
import {
  createDefaultLocalAgentsConfig,
  type LocalAgentStatus,
  type LocalAgentsConfig,
} from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig, type RoutingConfig } from '../src/core/routing-policy.ts';
import * as octopusNav from '../src/ui/octopus-navigation.ts';
import {
  acknowledgeFocusRequest,
  backToChat,
  bindOctopusLayout,
  isPendingFocusRequest,
  openWorkbench,
  workbenchNavigation,
} from '../src/ui/octopus-navigation.ts';
import { RoutingEditor, type RoutingForm, type RoutingFormSnapshot, type RoutingMutation } from '../src/ui/routing-editor.ts';
import { en, zh, type Translate } from '../src/ui/settings-copy.ts';
import {
  deriveAgentSharedToolsStatus,
  formatAgentSharedToolsBadge,
  formatAgentSharedToolsDetail,
  listSharedToolsAgentStatuses,
} from '../src/ui/shared-tools-status.ts';
import type { StatusSnapshot } from '../src/core/agy-types.ts';

function makeTranslator(dict: Record<string, string>): Translate {
  return (key, params) => {
    let text = dict[key] ?? key;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v));
      }
    }
    return text;
  };
}

const repoRoot = new URL('../', import.meta.url);

interface CapturedControl {
  tag: string;
  label: string;
  ariaLabel?: string;
  props: Record<string, unknown>;
}

/**
 * Loads a UI module in-process with JSX control capture and optional persistent hook state
 * across re-renders (for testing multi-step interactive component flows without a browser).
 */
async function loadUiModule(relPath: string, options: { stateful?: boolean } = {}): Promise<{
  exports: Record<string, unknown>;
  controls: CapturedControl[];
  clearControls: () => void;
  resetState: () => void;
  render: (element: React.ReactElement) => string;
}> {
  const entry = fileURLToPath(new URL(relPath, repoRoot));
  const bundled = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    external: ['react', 'react-dom', 'react/jsx-runtime', './octopus-navigation.ts', '../octopus-navigation.ts'],
  });
  const code = bundled.outputFiles[0]!.text;
  const req = createRequire(import.meta.url);
  const jsx = req('react/jsx-runtime');
  const controls: CapturedControl[] = [];

  // Minimal per-render hook store for testing stateful transitions across consecutive renders.
  const hookStore = new Map<string, { states: unknown[]; refs: Array<{ current: unknown }>; memos: Array<{ deps?: readonly unknown[]; value: unknown }> }>();
  let currentComponentKey = 'root';
  let stateCursor = 0;
  let refCursor = 0;
  let memoCursor = 0;
  let pendingEffects: Array<() => void> = [];

  const bucket = () => {
    let entry = hookStore.get(currentComponentKey);
    if (!entry) {
      entry = { states: [], refs: [], memos: [] };
      hookStore.set(currentComponentKey, entry);
    }
    return entry;
  };

  const textOf = (children: unknown): string => {
    if (typeof children === 'string' || typeof children === 'number') return String(children);
    if (Array.isArray(children)) return children.map(textOf).join('');
    if (children && typeof children === 'object' && 'props' in children) {
      return textOf((children as { props?: { children?: unknown } }).props?.children);
    }
    return '';
  };

  const recordControl = (type: unknown, props: Record<string, unknown> | null, children?: unknown) => {
    if (type === 'button' || type === 'input') {
      controls.push({
        tag: type,
        label: textOf(children !== undefined ? children : props?.children).trim(),
        ...(typeof props?.['aria-label'] === 'string' ? { ariaLabel: props['aria-label'] } : {}),
        props: props ?? {},
      });
    }
  };

  const wrap = (fn: (type: unknown, props: Record<string, unknown>, key?: unknown) => unknown) =>
    (type: unknown, props: Record<string, unknown>, key?: unknown) => {
      recordControl(type, props);
      return fn(type, props, key);
    };

  const statefulReact = options.stateful
    ? {
        ...React,
        createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {
          recordControl(type, props, children.length === 1 ? children[0] : children);
          return (React.createElement as (...args: unknown[]) => unknown)(type, props, ...children);
        },
        useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
          const b = bucket();
          const idx = stateCursor++;
          if (!(idx in b.states)) {
            b.states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
          }
          const setter = (next: T | ((prev: T) => T)) => {
            b.states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(b.states[idx] as T) : next;
          };
          return [b.states[idx] as T, setter];
        },
        useRef<T>(initial: T) {
          const b = bucket();
          const idx = refCursor++;
          if (!(idx in b.refs)) b.refs[idx] = { current: initial };
          return b.refs[idx] as { current: T };
        },
        useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
          const b = bucket();
          const idx = memoCursor++;
          const prev = b.memos[idx];
          const same = prev && deps && prev.deps
            && deps.length === prev.deps.length
            && deps.every((d, i) => Object.is(d, prev.deps![i]));
          if (same) return prev.value as T;
          const value = factory();
          b.memos[idx] = { ...(deps ? { deps } : {}), value };
          return value;
        },
        useCallback<T extends Function>(fn: T): T {
          return fn;
        },
        useEffect(fn: () => void | (() => void)) {
          pendingEffects.push(() => { fn(); });
        },
        useId() {
          return 'test-id';
        },
        useSyncExternalStore<T>(_sub: unknown, getSnapshot: () => T): T {
          return getSnapshot();
        },
        memo<T>(component: T): T {
          return component;
        },
      }
    : {
        ...React,
        createElement(type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) {
          recordControl(type, props, children.length === 1 ? children[0] : children);
          return (React.createElement as (...args: unknown[]) => unknown)(type, props, ...children);
        },
      };

  const customReq = (id: string) => {
    if (id === 'react/jsx-runtime') return { ...jsx, jsx: wrap(jsx.jsx), jsxs: wrap(jsx.jsxs) };
    if (id === 'react') return statefulReact;
    if (id === './octopus-navigation.ts' || id === '../octopus-navigation.ts') return octopusNav;
    return req(id);
  };

  const mod = { exports: {} as Record<string, unknown> };
  const fn = new Function('require', 'module', 'exports', code);
  fn(customReq, mod, mod.exports);

  const render = (element: React.ReactElement): string => {
    controls.length = 0;
    if (!options.stateful) return renderToStaticMarkup(element);
    currentComponentKey = 'root';
    stateCursor = 0;
    refCursor = 0;
    memoCursor = 0;
    pendingEffects = [];
    const Component = element.type as (props: Record<string, unknown>) => React.ReactElement;
    const tree = Component(element.props as Record<string, unknown>);
    for (const effect of pendingEffects) effect();
    return renderToStaticMarkup(tree);
  };

  return {
    exports: mod.exports,
    controls,
    clearControls: () => { controls.length = 0; },
    resetState: () => { hookStore.clear(); },
    render,
  };
}

const GENERIC_READONLY_WORKSPACE_MANIFEST: AgentCapabilityManifest = {
  id: 'custom-ro',
  label: 'Custom RO Agent',
  atlasProvider: 'custom',
  multiAccount: false,
  quotaGranularity: 'none',
  workspaceOperations: { readOnly: ['read'], writable: [] },
  supportsStrictReadOnly: true,
  supportsWorktreeConfinement: false,
  supportsNativeResume: false,
  supportsLiveSteer: false,
  supportsMcpBridge: ['stdio'],
};

function makeStatus(overrides: Partial<LocalAgentStatus> & { id: string }): LocalAgentStatus {
  return {
    label: overrides.id === 'opencode' ? 'OpenCode' : overrides.id === 'agy' ? 'Antigravity (AGY)' : 'Codex CLI',
    enabled: true,
    available: true,
    models: [{ id: 'm1', label: 'Model 1', efforts: ['high'] }],
    probedAt: 1_700_000_000_000,
    ...overrides,
  };
}

test('status model: requires verified manifest, separates saved vs draft, marks stale probe errors, and keeps OpenCode/generic read-only claims honest', () => {
  const tZh = makeTranslator(zh);
  const tEn = makeTranslator(en);
  const savedCfg = createDefaultLocalAgentsConfig();

  // 1. Missing manifest / probe loading / probe error => unknown (never hardcoded supported).
  const checking = listSharedToolsAgentStatuses(savedCfg, undefined, { probeBusy: true });
  assert.deepEqual(checking.map(item => [item.id, item.state, item.transports]), [
    ['codex', 'unknown', []],
    ['agy', 'unknown', []],
    ['opencode', 'unknown', []],
  ]);
  assert.equal(
    deriveAgentSharedToolsStatus({ id: 'codex', enabled: true, status: makeStatus({ id: 'codex' }), statusesLoaded: true }).state,
    'unknown',
  );

  // 2. Stale snapshot after probe failure MUST be labeled as unconfirmed/last, never fresh.
  const staleViews = listSharedToolsAgentStatuses(
    savedCfg,
    [makeStatus({ id: 'codex', manifest: BUILTIN_AGENT_MANIFESTS.codex })],
    { probeBusy: false, probeError: 'HTTP 503', checkedAt: 1_700_000_000_000 },
  );
  const staleCodex = staleViews.find(v => v.id === 'codex')!;
  assert.equal(staleCodex.staleSnapshot, true);
  assert.match(formatAgentSharedToolsBadge(staleCodex, tZh), /未确认（上次：派单时继承）/);
  assert.match(formatAgentSharedToolsBadge(staleCodex, tEn), /Unconfirmed \(last: Inherits on dispatch\)/);
  assert.match(formatAgentSharedToolsDetail(staleCodex, tZh), /最新探测失败（HTTP 503），显示上次结果/);

  // 3. Unsaved draft edits MUST NOT replace saved dispatch state; must clearly mark "applies after save".
  const draftOffCfg: LocalAgentsConfig = {
    ...savedCfg,
    hostCapabilities: { ...createDefaultHostCapabilitiesConfig(), enabled: false },
    agents: { ...savedCfg.agents, agy: { enabled: false } },
  };
  const withDraft = listSharedToolsAgentStatuses(
    savedCfg,
    [
      makeStatus({ id: 'codex', manifest: BUILTIN_AGENT_MANIFESTS.codex }),
      makeStatus({ id: 'agy', manifest: BUILTIN_AGENT_MANIFESTS.agy }),
    ],
    { draftLocalCfg: draftOffCfg },
  );
  const codexDraft = withDraft.find(v => v.id === 'codex')!;
  assert.equal(codexDraft.state, 'inherits'); // Still reflects SAVED config!
  assert.equal(codexDraft.draftState, 'sharing-off');
  assert.equal(codexDraft.hasDraftChange, true);
  assert.match(formatAgentSharedToolsDetail(codexDraft, tZh), /草稿：全局共享已关闭（保存后生效）/);
  assert.match(formatAgentSharedToolsDetail(codexDraft, tEn), /Draft: Global sharing off \(applies after save\)/);

  // 4. Generic read-only workspace agent MUST NOT infer third-party MCP tools are read-only.
  const genericRo = deriveAgentSharedToolsStatus({
    id: 'custom-ro',
    enabled: true,
    status: makeStatus({ id: 'custom-ro', label: 'Custom RO Agent', manifest: GENERIC_READONLY_WORKSPACE_MANIFEST }),
    statusesLoaded: true,
  });
  assert.equal(genericRo.verifiableReadOnlySubset, false);
  assert.equal(formatAgentSharedToolsBadge(genericRo, tZh), '派单时继承');

  // 5. OpenCode: no HTTP probe is not a permanent unsupported verdict; a successful probe is not a grant.
  const openCodeOff = deriveAgentSharedToolsStatus({
    id: 'opencode',
    enabled: true,
    status: makeStatus({ id: 'opencode', manifest: BUILTIN_AGENT_MANIFESTS.opencode }),
    statusesLoaded: true,
  });
  assert.equal(openCodeOff.state, 'unknown');
  assert.match(formatAgentSharedToolsDetail(openCodeOff, tZh), /尚未确认 HTTP/);
  assert.match(formatAgentSharedToolsDetail(openCodeOff, tZh), /共享工具仅限只读任务.*不自动共享工具/);
  assert.doesNotMatch(formatAgentSharedToolsDetail(openCodeOff, tZh), /可按权限查阅/);
  assert.match(formatAgentSharedToolsDetail(openCodeOff, tEn), /Shared tools are limited to read-only tasks.*do not share tools automatically/);
  assert.doesNotMatch(formatAgentSharedToolsDetail(openCodeOff, tEn), /approve shared context/);

  const verified = {
    id: 'opencode',
    enabled: true,
    status: makeStatus({ id: 'opencode', manifest: BUILTIN_AGENT_MANIFESTS.opencode, verifiedMcpBridge: 'http', version: '2.5.1',
      declared: { loadSession: true, resume: false, httpMcp: true, image: false, fork: false },
      models: [{ id: 'opencode/big-pickle', label: 'Big Pickle', efforts: [] }] }),
    statusesLoaded: true,
  } as const;
  const signed = deriveAgentSharedToolsStatus({ ...verified, status: makeStatus({
    id: 'opencode', manifest: BUILTIN_AGENT_MANIFESTS.opencode, version: '2.5.0', declared: verified.status.declared!,
    models: [{ id: 'studio/alpha', label: 'Alpha', efforts: [],
      openCode: { origin: 'native', anonymous: false, price: 'unknown', workspaceTool: true } }],
  }) });
  assert.equal(signed.state, 'inherits');
  assert.deepEqual(signed.transports, []);
  assert.match(formatAgentSharedToolsDetail(signed, tZh), /逐轮核验 HTTP.*白名单 MCP/);
  const selected = { ...createDefaultHostCapabilitiesConfig(), allowedTools: ['team_task_get'] };
  assert.equal(deriveAgentSharedToolsStatus(verified).state, 'inherits');
  assert.match(formatAgentSharedToolsBadge(deriveAgentSharedToolsStatus(verified), tZh), /按需只读子集/);
  const sharedZh = /确认本轮共享后.*按权限查阅代码、仓库文档、纯文本技能、Mnemon 项目文档和长期记忆.*不自动共享工具/;
  const sharedEn = /approve shared context.*code, docs, text skills, Mnemon project documents and memories as permitted.*do not share tools automatically/;
  assert.match(formatAgentSharedToolsDetail(deriveAgentSharedToolsStatus(verified), tZh), sharedZh);
  assert.match(formatAgentSharedToolsDetail(deriveAgentSharedToolsStatus(verified), tEn), sharedEn);
  assert.match(formatAgentSharedToolsDetail(deriveAgentSharedToolsStatus(verified), tZh), /技能无需 MCP.*主会话.*逐次确认.*所选 OpenCode 模型.*历史/);
  assert.match(formatAgentSharedToolsDetail(openCodeOff, tEn), /do not require MCP.*main chat.*selected OpenCode model.*History/);
  const sharingOff = deriveAgentSharedToolsStatus({ ...verified, hostCapabilities: { ...createDefaultHostCapabilitiesConfig(), enabled: false } });
  assert.equal(sharingOff.state, 'sharing-off');
  assert.doesNotMatch(formatAgentSharedToolsDetail(sharingOff, tZh), /可按权限查阅/);
  assert.doesNotMatch(formatAgentSharedToolsDetail(sharingOff, tEn), /approve shared context/);
  const off = { ...createDefaultHostCapabilitiesConfig(), skills: false };
  const draft = deriveAgentSharedToolsStatus({ ...verified, draftHostCapabilities: off });
  assert.match(formatAgentSharedToolsDetail(draft, tZh), /逐次确认.*保存后将关闭技能共享/);
  const disabled = deriveAgentSharedToolsStatus({ ...verified, hostCapabilities: off, draftHostCapabilities: selected });
  assert.match(formatAgentSharedToolsDetail(disabled, tZh), /技能共享已关闭.*保存后可申请发送技能/);
  assert.doesNotMatch(formatAgentSharedToolsBadge(disabled, tEn), /Skills by approval/);
  const disabledAgent = deriveAgentSharedToolsStatus({ ...verified, enabled: false });
  assert.doesNotMatch(formatAgentSharedToolsDetail(disabledAgent, tZh), /逐次确认/);
  assert.doesNotMatch(formatAgentSharedToolsDetail(disabledAgent, tZh), /可按权限查阅/);
  assert.equal(deriveAgentSharedToolsStatus({ ...verified, hostCapabilities: { ...selected, allowWhitelistInReadOnly: false } }).state, 'inherits');
  const openCodeOptIn = deriveAgentSharedToolsStatus({ ...verified, hostCapabilities: selected });
  assert.equal(openCodeOptIn.state, 'inherits');
  assert.equal(openCodeOptIn.optInMcpBridgeOnly, true);
  assert.equal(formatAgentSharedToolsBadge(openCodeOptIn, tZh), '按需只读子集');
  assert.equal(formatAgentSharedToolsBadge(openCodeOptIn, tEn), 'Opt-in read-only subset');
  for (const t of [tEn, tZh]) assert.doesNotMatch(formatAgentSharedToolsDetail(openCodeOptIn,t), /team_task_|Team|requiresMcpBridge/);
  assert.match(formatAgentSharedToolsDetail(openCodeOptIn, tZh), sharedZh);
  assert.match(formatAgentSharedToolsDetail(openCodeOptIn, tEn), sharedEn);
});

test('shared-tools derives fourth-adapter defaults and HTTP probe state without assuming Team access', () => {
  const config = createDefaultLocalAgentsConfig();
  const id = 'custom-http';
  const manifest: AgentCapabilityManifest = { ...BUILTIN_AGENT_MANIFESTS.codex, id,
    routingParticipation: 'explicit', defaultEnabled: false, supportsMcpBridge: ['http'], mcpBridgeVerification: 'http-handshake' };
  const view = (fields: Partial<LocalAgentStatus> = {}) => listSharedToolsAgentStatuses(config,
    [makeStatus({ id, manifest, ...fields })]).find(v => v.id === id)!;
  assert.equal(view().state, 'agent-disabled');
  config.agents[id] = { enabled: true };
  assert.deepEqual(view().transports, []);
  assert.equal(view().unknownReason, 'http-unverified');
  const unknownKeys = formatAgentSharedToolsDetail(view(), key => key);
  assert.match(unknownKeys, /hostAgentDetailHttpUnverified/);
  assert.doesNotMatch(unknownKeys, /OpenCode|Team|ReadOnly/);
  assert.equal(view({ available: false, verifiedMcpBridge: 'http' }).unknownReason, 'http-unverified');
  const verified = view({ verifiedMcpBridge: 'http' });
  assert.deepEqual(verified.transports, ['http']);
  assert.equal(verified.state, 'transport-verified');
  assert.equal(verified.optInMcpBridgeOnly, false);
  assert.equal(verified.verifiableReadOnlySubset, false);
  assert.match(formatAgentSharedToolsDetail(verified, makeTranslator(zh)), /已确认 MCP http 握手.*未为此执行器接入/);
  const limited = view({ manifest: { ...BUILTIN_AGENT_MANIFESTS.codex, id, mcpBridgeScope: 'read-only', supportsMcpBridge: ['http'] } });
  assert.deepEqual(limited.transports, ['http']);
  assert.equal(limited.state, 'bridge-unavailable');
  assert.equal(limited.verifiableReadOnlySubset, false);
  assert.match(formatAgentSharedToolsDetail(limited, makeTranslator(en)), /no compatible tool bridge/);
  assert.equal(view({ manifest: { ...BUILTIN_AGENT_MANIFESTS.codex, id, supportsMcpBridge: [] } }).state, 'unsupported');
});

test('HostCapabilitiesSection: locks lossy single-Mnemon uncheck when allowWhitelistInReadOnly=false, preserves unloaded defaults when true, and keeps custom/off config invariant on save', async () => {
  const mod = await loadUiModule('src/ui/HostCapabilitiesSection.tsx', { stateful: true });
  const HostCapabilitiesSection = mod.exports.HostCapabilitiesSection as React.ComponentType<Record<string, unknown>>;

  const catalog: HostToolCatalogItem[] = [
    classifyShareableHostTool('skill', 'Read skills')!,
    classifyShareableHostTool('web_fetch', 'Fetch URL')!,
    // Only 2 of 5 MNEMON_READ_ONLY_TOOLS are currently loaded; 3 are unloaded.
    classifyShareableHostTool('mnemon_recall', 'Recall memory', { kind: 'plugin', packageName: 'dsh-mnemon' })!,
    classifyShareableHostTool('mnemon_status', 'Memory status', { kind: 'plugin', packageName: 'dsh-mnemon' })!,
    classifyShareableHostTool('mcp__github__get_issue', 'Read issue')!,
    classifyShareableHostTool('mcp__github__list_prs', 'List PRs')!,
  ];
  const tZh = makeTranslator(zh);
  const tEn = makeTranslator(en);

  // Case A: mnemonReadOnly=true & allowWhitelistInReadOnly=false -> lock lossy single-tool uncheck, show before-action notice, allow whole-group remove without enabling allowWhitelistInReadOnly.
  const lockedUpdates: LocalAgentHostCapabilitiesConfig[] = [];
  const lockedCfg: LocalAgentHostCapabilitiesConfig = {
    enabled: true,
    mnemonReadOnly: true,
    skills: false,
    readOnlyHelpers: false,
    allowedTools: ['custom.keep_me', 'legacy_unloaded_tool'],
    allowWhitelistInReadOnly: false,
  };
  mod.resetState();
  const collapsedHtml = mod.render(React.createElement(HostCapabilitiesSection, {
    config: lockedCfg,
    onChange: (next: LocalAgentHostCapabilitiesConfig) => lockedUpdates.push(next),
    disabled: false,
    t: tZh,
    locale: 'zh',
    initialCatalog: catalog,
    hasUnsavedChanges: true,
  }));
  // Before-action notice is visible even before expanding; draft badge shown in header.
  assert.match(collapsedHtml, /已锁定此处单项取消.*移除本组.*不会自动放开只读白名单权限/);
  assert.match(collapsedHtml, /草稿 · 保存后生效/);
  assert.match(collapsedHtml, /点名使用一项技能.*确认本轮共享后自行查找纯文本技能/);

  // Expand dsh-mnemon group -> individual Mnemon checkboxes are disabled AND invoking onChange directly refuses lossy partial uncheck.
  const expandBtn = mod.controls.find(c => c.tag === 'button' && c.label === '展开明细')!;
  (expandBtn.props.onClick as () => void)();
  const expandedHtml = mod.render(React.createElement(HostCapabilitiesSection, {
    config: lockedCfg,
    onChange: (next: LocalAgentHostCapabilitiesConfig) => lockedUpdates.push(next),
    disabled: false,
    t: tZh,
    locale: 'zh',
    initialCatalog: catalog,
  }));
  assert.match(expandedHtml, /mnemon_status/);
  const statusCheckbox = mod.controls.find(c => c.tag === 'input' && c.ariaLabel === 'mnemon_status')!;
  assert.equal(statusCheckbox.props.disabled, true);
  (statusCheckbox.props.onChange as (e: { currentTarget: { checked: boolean } }) => void)({ currentTarget: { checked: false } });
  assert.equal(lockedUpdates.length, 0, 'Lossy partial Mnemon uncheck must not mutate config or auto-enable allowWhitelistInReadOnly');

  // Whole-group "移除本组" cleanly disables mnemonReadOnly while preserving custom/unloaded selections and keeping allowWhitelistInReadOnly=false.
  const removeMnemonBtn = mod.controls.find(c => c.tag === 'button' && c.label === '移除本组')!;
  (removeMnemonBtn.props.onClick as () => void)();
  assert.deepEqual(lockedUpdates[0], {
    enabled: true,
    mnemonReadOnly: false,
    skills: false,
    readOnlyHelpers: false,
    allowWhitelistInReadOnly: false,
    allowedTools: ['custom.keep_me', 'legacy_unloaded_tool'],
  });

  // Case B: mnemonReadOnly=true & allowWhitelistInReadOnly=true -> unchecking 1 Mnemon tool preserves the other loaded AND all 3 unloaded default Mnemon tools!
  const partialUpdates: LocalAgentHostCapabilitiesConfig[] = [];
  const writableReadOnlyCfg: LocalAgentHostCapabilitiesConfig = {
    ...lockedCfg,
    allowWhitelistInReadOnly: true,
  };
  mod.resetState();
  mod.render(React.createElement(HostCapabilitiesSection, {
    config: writableReadOnlyCfg,
    onChange: (next: LocalAgentHostCapabilitiesConfig) => partialUpdates.push(next),
    disabled: false,
    t: tEn,
    locale: 'en',
    initialCatalog: catalog,
  }));
  const expandEnBtn = mod.controls.find(c => c.tag === 'button' && c.label === 'Details')!;
  (expandEnBtn.props.onClick as () => void)();
  mod.render(React.createElement(HostCapabilitiesSection, {
    config: writableReadOnlyCfg,
    onChange: (next: LocalAgentHostCapabilitiesConfig) => partialUpdates.push(next),
    disabled: false,
    t: tEn,
    locale: 'en',
    initialCatalog: catalog,
  }));
  const enStatusCheckbox = mod.controls.find(c => c.tag === 'input' && c.ariaLabel === 'mnemon_status')!;
  assert.equal(enStatusCheckbox.props.disabled, false);
  (enStatusCheckbox.props.onChange as (e: { currentTarget: { checked: boolean } }) => void)({ currentTarget: { checked: false } });
  assert.deepEqual(partialUpdates[0], {
    enabled: true,
    mnemonReadOnly: false,
    skills: false,
    readOnlyHelpers: false,
    allowWhitelistInReadOnly: true,
    allowedTools: [
      'custom.keep_me',
      'legacy_unloaded_tool',
      ...MNEMON_READ_ONLY_TOOLS.filter(name => name !== 'mnemon_status'),
    ].sort(),
  });

  // With just one default currently loaded, an individual edit is still not a whole-group action.
  const oneLoaded = catalog.filter(tool => tool.name === 'mnemon_status');
  for (const allow of [true, false]) {
    mod.resetState();
    const edits: LocalAgentHostCapabilitiesConfig[] = [];
    const node = React.createElement(HostCapabilitiesSection, {
      config: { ...lockedCfg, allowWhitelistInReadOnly: allow }, disabled: false,
      t: tEn, locale: 'en', initialCatalog: oneLoaded,
      onChange: (next: LocalAgentHostCapabilitiesConfig) => edits.push(next),
    });
    mod.render(node);
    (mod.controls.find(c => c.tag === 'button' && c.label === 'Details')!.props.onClick as () => void)();
    mod.render(node);
    const item = mod.controls.find(c => c.tag === 'input' && c.ariaLabel === 'mnemon_status')!;
    (item.props.onChange as (e: { currentTarget: { checked: boolean } }) => void)({ currentTarget: { checked: false } });
    assert.deepEqual(edits, allow ? [partialUpdates[0]] : []);

    // "Remove group" without a filter is an explicit whole-set removal in both policies.
    const whole = mod.controls.find(c => c.tag === 'button' && c.label === 'Remove group')!;
    (whole.props.onClick as () => void)();
    assert.deepEqual(edits.pop(), { ...lockedCfg, mnemonReadOnly: false, allowWhitelistInReadOnly: allow });
    // Even a filter matching ALL loaded defaults must not erase the unloaded defaults.
    const search = mod.controls.find(c => c.tag === 'input' && c.props.type === 'search')!;
    (search.props.onChange as (e: { currentTarget: { value: string } }) => void)({ currentTarget: { value: 'mnemon_status' } });
    mod.render(node);
    const clear = mod.controls.find(c => c.tag === 'button' && c.label === 'Clear matches')!;
    assert.equal(clear.props.disabled, !allow);
    (clear.props.onClick as () => void)();
    assert.deepEqual(edits, allow ? [partialUpdates[0], partialUpdates[0]] : []);
  }

  // Case C: Single save through RoutingEditor persists unmodified localAgents.hostCapabilities intact.
  const initialRouting: RoutingConfig = createDefaultRoutingConfig();
  initialRouting.localAgents = { ...createDefaultLocalAgentsConfig(), hostCapabilities: partialUpdates[0]! };
  let snapshot: RoutingFormSnapshot = { status: 'ready', revision: 2, writable: true, value: { routing: structuredClone(initialRouting) } };
  const listeners = new Set<() => void>();
  const saved: RoutingConfig[] = [];
  const form: RoutingForm = {
    getSnapshot: () => snapshot,
    subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    async mutate(ops: readonly RoutingMutation[]) {
      saved.push(structuredClone(ops[0]!.value));
      snapshot = { ...snapshot, revision: 3, value: { routing: structuredClone(ops[0]!.value) } };
      for (const fn of listeners) fn();
      return true;
    },
  };
  const editor = new RoutingEditor(form);
  try {
    const draft = editor.getSnapshot().draft!;
    editor.edit({
      ...draft,
      localAgents: {
        ...draft.localAgents!,
        hostCapabilities: {
          ...draft.localAgents!.hostCapabilities!,
          allowedTools: [...draft.localAgents!.hostCapabilities!.allowedTools, 'mcp__github__get_issue'],
        },
      },
    });
    assert.equal(await editor.save({ catalogReady: false }), true);
    assert.deepEqual(saved[0]!.localAgents?.hostCapabilities, {
      ...partialUpdates[0]!,
      allowedTools: [...partialUpdates[0]!.allowedTools, 'mcp__github__get_issue'].sort(),
    });
  } finally {
    editor.dispose();
  }
});

test('Settings Home, Work Style, and inline Editor entries navigate without target conflict and preserve repeated-click focus', async () => {
  const panels: Array<string | null> = [];
  const unbind = bindOctopusLayout({ selectPanel: panel => panels.push(panel) });
  try {
    // 1. Settings Home (WorkbenchLauncher) has a direct Shared tools entry that jumps to agents/shared-tools.
    const wbMod = await loadUiModule('src/ui/OctopusWorkbench.tsx');
    const WorkbenchLauncher = wbMod.exports.WorkbenchLauncher as React.ComponentType<Record<string, unknown>>;
    wbMod.clearControls();
    const launcherHtml = wbMod.render(React.createElement(WorkbenchLauncher, {
      t: makeTranslator(zh),
      config: createDefaultRoutingConfig(),
      editor: null,
    }));
    assert.match(launcherHtml, /aria-label="打开「代理与账号」并定位到派单共享工具设置"/);
    const launcherSharedBtn = wbMod.controls.find(c => c.tag === 'button' && c.label === '派单共享工具')!;
    openWorkbench('tasks', 'run-99');
    (launcherSharedBtn.props.onClick as () => void)();
    const req1 = workbenchNavigation.snapshot().focusRequest;
    assert.ok(req1 && isPendingFocusRequest(req1, 'shared-tools'));
    assert.equal(workbenchNavigation.snapshot().activeTab, 'agents');
    assert.equal(workbenchNavigation.snapshot().selectedRunId, 'run-99');
    assert.equal(panels.at(-1), 'octopus');
    acknowledgeFocusRequest(req1.seq);

    // 2. Repeated click on launcher button generates a strictly newer pending focus sequence.
    (launcherSharedBtn.props.onClick as () => void)();
    const req2 = workbenchNavigation.snapshot().focusRequest;
    assert.ok(req2 && req2.seq > req1.seq && isPendingFocusRequest(req2, 'shared-tools'));
    acknowledgeFocusRequest(req2.seq);

    // 3. Work Style (view="basics"):
    //    - In Workbench mode (no inline override): clicks navigate to agents tab via openSharedToolsSettings, even when disabled=true.
    //    - In Inline Settings mode (with onNavigateSharedTools): triggers local inline focus WITHOUT hijacking Workbench layout/panel!
    const laMod = await loadUiModule('src/ui/LocalAgentsPanel.tsx');
    const LocalAgentsPanel = laMod.exports.LocalAgentsPanel as React.ComponentType<Record<string, unknown>>;
    const savedAgents = createDefaultLocalAgentsConfig();
    const draftAgents: LocalAgentsConfig = {
      ...savedAgents,
      hostCapabilities: { ...createDefaultHostCapabilitiesConfig(), enabled: false },
    };

    // Workbench Work Style tab (cross-tab jump)
    openWorkbench('basics');
    const panelCountBeforeBasics = panels.length;
    laMod.clearControls();
    const basicsHtml = laMod.render(React.createElement(LocalAgentsPanel, {
      t: makeTranslator(en),
      locale: 'en',
      draft: { localAgents: draftAgents },
      savedAgents,
      disabled: true,
      instance: 'wb-basics',
      onChange: () => {},
      view: 'basics',
    }));
    // Shows saved summary ("2 core groups") + Draft badge ("Draft · applies after save"), not fake "Off" as active.
    assert.match(basicsHtml, /2 core groups/);
    assert.match(basicsHtml, /Draft · applies after save/);
    assert.match(basicsHtml, /aria-label="Go to Delegation shared tools in Agents &amp; accounts"/);
    const wbBasicsBtn = laMod.controls.find(c => c.tag === 'button' && c.label === 'Open shared tools')!;
    (wbBasicsBtn.props.onClick as () => void)();
    assert.equal(workbenchNavigation.snapshot().activeTab, 'agents');
    assert.equal(panels.length, panelCountBeforeBasics + 1);
    acknowledgeFocusRequest(workbenchNavigation.snapshot().focusRequest!.seq);

    // Inline Settings mode: MUST stay local (call onNavigateSharedTools), NOT call layout.selectPanel or change Workbench tab!
    backToChat();
    openWorkbench('tasks');
    const panelCountBeforeInline = panels.length;
    let inlineJumps = 0;
    laMod.clearControls();
    laMod.render(React.createElement(LocalAgentsPanel, {
      t: makeTranslator(zh),
      locale: 'zh',
      draft: { localAgents: draftAgents },
      savedAgents,
      disabled: false,
      instance: 'inline-basics',
      onChange: () => {},
      view: 'basics',
      onNavigateSharedTools: () => { inlineJumps += 1; },
      listenGlobalSharedFocus: false,
    }));
    const inlineBasicsBtn = laMod.controls.find(c => c.tag === 'button' && c.label === '前往共享工具设置')!;
    (inlineBasicsBtn.props.onClick as () => void)();
    assert.equal(inlineJumps, 1);
    assert.equal(workbenchNavigation.snapshot().activeTab, 'tasks', 'Inline editor jump must not hijack Workbench tab');
    assert.equal(panels.length, panelCountBeforeInline, 'Inline editor jump must not switch global layout panel');
  } finally {
    unbind();
  }
});

test('AGY standalone modal guards unsaved draft on shared-tools jump (ZH/EN), preserves reverse MCP config, and uses accurate wording', async () => {
  const configMod = await loadUiModule('src/ui/agy/config-panel.ts', { stateful: true });
  const ConfigPanel = configMod.exports.ConfigPanel as React.ComponentType<Record<string, unknown>>;

  const baseConfig: StatusSnapshot['config'] = {
    enabled: true,
    agyBin: '',
    workspaceRoot: '',
    defaultModel: '',
    defaultEffort: '',
    autoReviewProvider: '',
    autoReviewModel: '',
    autoReviewEffort: '',
    mcpBridge: true,
    mcpExposeOverlappingTools: false,
    mcpToolPolicy: {
      groups: { memory: 'eager', documents: 'lazy' },
      replace: { webSearch: 'replace' },
      overrides: { web_search: 'eager' },
    },
    quotaAwareScheduling: false,
    sessionIdleTtlMs: 30 * 60_000,
    requestTimeoutMs: 600_000,
    geoFenceMode: 'block',
  };

  for (const locale of ['zh', 'en'] as const) {
    let navCalls = 0;
    const props = {
      config: baseConfig,
      hasPersistedConfig: true,
      models: [],
      reviewProviders: [],
      activeSessionCount: 0,
      operation: null,
      refreshingModels: false,
      setOperation: () => {},
      onResetSessions: () => {},
      applyStatus: () => {},
      locale,
      guardUnsavedNavigation: true,
      onOpenDelegationSharedTools: () => { navCalls += 1; },
    };

    configMod.resetState();
    const cleanHtml = configMod.render(React.createElement(ConfigPanel, props));
    // Scope pill + accurate "supported local agents" wording (does NOT unconditionally list OpenCode).
    if (locale === 'zh') {
      assert.match(cleanHtml, /AGY 担任总控时必须开启/);
      assert.match(cleanHtml, /下方策略仅适用于标准模式/);
      assert.match(cleanHtml, /派单给支持的本机 Agent 时的共享工具/);
      assert.doesNotMatch(cleanHtml, /Codex \/ AGY \/ OpenCode/);
      assert.match(cleanHtml, /反向 MCP 工具策略/);
      assert.match(cleanHtml, /已覆写 1 项/);
    } else {
      assert.match(cleanHtml, /Required for AGY as coordinator/);
      assert.match(cleanHtml, /applies only to standard mode/);
      assert.match(cleanHtml, /Shared tools for supported local-agent delegations/);
      assert.doesNotMatch(cleanHtml, /Codex \/ AGY \/ OpenCode/);
    }

    // Clean form: clicking jump button navigates immediately.
    const jumpLabel = locale === 'zh' ? '前往派单共享工具设置' : 'Open delegation shared tools';
    const cleanJumpBtn = configMod.controls.find(c => c.tag === 'button' && c.label.includes(jumpLabel))!;
    (cleanJumpBtn.props.onClick as () => void)();
    assert.equal(navCalls, 1);

    // Make the form dirty (toggle mcpBridge off).
    const toggleInput = configMod.controls.find(c => c.tag === 'input' && c.props.type === 'checkbox')!;
    (toggleInput.props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: false } });
    configMod.render(React.createElement(ConfigPanel, props));

    // Dirty form in standalone modal: clicking jump STAYS in place, does NOT navigate, and shows bilingual save/discard warning!
    const dirtyJumpBtn = configMod.controls.find(c => c.tag === 'button' && c.label.includes(jumpLabel))!;
    (dirtyJumpBtn.props.onClick as () => void)();
    assert.equal(navCalls, 1, 'Dirty modal form must not navigate away and drop unsaved draft');

    const warnedHtml = configMod.render(React.createElement(ConfigPanel, props));
    if (locale === 'zh') {
      assert.match(warnedHtml, /有未保存修改.*保存并应用.*放弃修改.*以免丢失草稿/);
    } else {
      assert.match(warnedHtml, /unsaved AGY main-chat bridge changes.*Save or discard.*draft is not lost/);
    }

    // Discard edits -> dirty becomes false -> jump now succeeds again!
    const discardBtn = configMod.controls.find(c => c.tag === 'button' && c.label === '放弃修改')!;
    (discardBtn.props.onClick as () => void)();
    const afterDiscardHtml = configMod.render(React.createElement(ConfigPanel, props));
    assert.doesNotMatch(afterDiscardHtml, /agy-acp-scope-warn/);
    const jumpAgainBtn = configMod.controls.find(c => c.tag === 'button' && c.label.includes(jumpLabel))!;
    (jumpAgainBtn.props.onClick as () => void)();
    assert.equal(navCalls, 2);
  }

  // SessionsPanel keeps main-chat runtime scope and accessible jump aria-label.
  const sessionsMod = await loadUiModule('src/ui/agy/sessions-panel.ts');
  const SessionsPanel = sessionsMod.exports.SessionsPanel as React.ComponentType<Record<string, unknown>>;
  const sessionsHtml = sessionsMod.render(React.createElement(SessionsPanel, {
    notice: '',
    sessions: [],
    accounts: [],
    mcpBridge: { activeBridges: 1, inFlightCalls: 0, totalCalls: 3, failedCalls: 0, transport: 'http' },
    busy: false,
    resettingSessions: false,
    sessionMsg: '',
    onResetSessions: () => {},
    locale: 'zh',
    onOpenDelegationSharedTools: () => {},
  }));
  assert.match(sessionsHtml, /主对话反向 MCP 桥接运行态（仅用于 AGY 主对话，不影响派单）/);
  assert.match(sessionsHtml, /aria-label="前往「代理与账号」的派单共享工具设置"/);
});

test('CSS regression: narrow-screen pills and status badges wrap cleanly without overflow', () => {
  const settingsStyles = readFileSync(fileURLToPath(new URL('src/ui/settings-styles.tsx', repoRoot)), 'utf8');
  const agyTheme = readFileSync(fileURLToPath(new URL('src/ui/agy/theme.ts', repoRoot)), 'utf8');

  assert.match(settingsStyles, /\.dtr-host-agent-head\s+\.dtr-pill[\s\S]*white-space:\s*normal/);
  assert.match(settingsStyles, /\.dtr-host-agent-head\s+\.dtr-pill[\s\S]*overflow-wrap:\s*anywhere/);
  assert.match(agyTheme, /\.agy-acp-pill--wrap\s*\{[^}]*white-space:\s*normal[^}]*overflow-wrap:\s*anywhere/);
});
