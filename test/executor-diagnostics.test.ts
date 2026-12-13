import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as React from 'react';
import type { AccountHealthSnapshot } from '../src/core/agy-types.ts';
import { BUILTIN_AGENT_MANIFESTS } from '../src/core/agent-adapter.ts';
import {
  collectAffectedBindings,
  deriveExecutorDiagnostics,
} from '../src/core/executor-diagnostics.ts';
import { createDefaultLocalAgentsConfig, type LocalAgentStatus } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import type { AgyEntryTarget, AgyUnsavedGuard } from '../src/ui/agy/index.ts';
import { routingConfigToDraft, type RoutingDraft } from '../src/ui/routing-editor.ts';
import { customCategory, explicitTarget } from './helpers.ts';
import { createNativeUiLoader, makeAgySnapshot, makeT } from './native-ui-helpers.ts';

const loadNativeUiModule = createNativeUiLoader();

function makeDraft(overrides: Partial<RoutingDraft> = {}): RoutingDraft {
  const base = routingConfigToDraft(createDefaultRoutingConfig());
  return {
    ...base,
    defaultTarget: explicitTarget('deepseek-chat'),
    custom: [
      {
        ...customCategory('custom-audit', {
          name: 'Audit Spec',
          purpose: 'Security audit',
          proactive: false,
          binding: { mode: 'inherit' },
        }),
        persisted: true,
        avoid: 'No edits',
      },
    ],
    ...overrides,
  };
}

function makeAgyAccount(overrides: Partial<AccountHealthSnapshot> = {}): AccountHealthSnapshot {
  return {
    id: 'a1',
    label: 'Work',
    enabled: true,
    hasSandboxHome: true,
    activeLeases: 0,
    families: {},
    lastError: null,
    lastUsedAt: null,
    authMethod: 'oauth-personal',
    authStatus: 'logged_in',
    ...overrides,
  };
}

test('deriveExecutorDiagnostics distinguishes all health states, freshness, paths, and affected bindings', () => {
  const saved = createDefaultLocalAgentsConfig();
  saved.agents.codex = { enabled: false };
  saved.agents.agy = { enabled: true, command: '/stale/legacy/agy' };

  const scenarioRoutes = {
    review: { primary: { channel: 'local' as const, agent: 'codex', model: 'gpt-5' } },
    quick: { fallback: { channel: 'local' as const, agent: 'agy', model: 'gemini' } },
  };
  saved.exceptions = [{ scope: 'custom-audit', agent: 'codex', model: 'gpt-5' }];

  const bindings = collectAffectedBindings('codex', saved, scenarioRoutes);
  assert.deepEqual(bindings, { scenarios: ['review'], exceptions: ['custom-audit'], total: 2 });

  const codexDisabled = deriveExecutorDiagnostics({ id: 'codex', savedConfig: saved, scenarioRoutes });
  assert.equal(codexDisabled.state, 'disabled');
  assert.equal(codexDisabled.detailKind, 'disabled-user');
  assert.equal(codexDisabled.nextAction, 'enable-agent');
  assert.equal(codexDisabled.affectedBindings.total, 2);

  const opencodeDefaultOff = deriveExecutorDiagnostics({ id: 'opencode', savedConfig: saved });
  assert.equal(opencodeDefaultOff.state, 'disabled');
  assert.equal(opencodeDefaultOff.detailKind, 'disabled-default');

  saved.agents.codex = { enabled: true };
  saved.agents.opencode = { enabled: true };

  const checking = deriveExecutorDiagnostics({ id: 'codex', savedConfig: saved, probeMeta: { busy: true } });
  assert.equal(checking.state, 'checking');
  assert.equal(checking.freshness, 'checking');

  const probeFailed = deriveExecutorDiagnostics({ id: 'codex', savedConfig: saved, probeMeta: { error: 'ECONNREFUSED' } });
  assert.equal(probeFailed.state, 'probe-failed');
  assert.equal(probeFailed.freshness, 'failed');

  const readyCodexLocal: LocalAgentStatus = {
    id: 'codex',
    label: 'Codex CLI',
    enabled: true,
    available: true,
    signedIn: true,
    command: '/usr/bin/codex',
    version: '0.98.0',
    models: [{ id: 'gpt-5', label: 'GPT-5', efforts: ['medium'] }],
    manifest: BUILTIN_AGENT_MANIFESTS.codex,
    probedAt: 1000,
  };
  const { signedIn: _codexSignedIn, ...codexWithoutSignedIn } = readyCodexLocal;

  const expiredLive = deriveExecutorDiagnostics({
    id: 'codex',
    savedConfig: saved,
    status: readyCodexLocal,
    probeMeta: { fresh: false, error: 'refresh timeout' },
  });
  assert.equal(expiredLive.state, 'ready');
  assert.equal(expiredLive.freshness, 'failed');
  assert.equal(expiredLive.accountMode, 'local-login');

  const customProvider = deriveExecutorDiagnostics({
    id: 'codex',
    savedConfig: saved,
    status: codexWithoutSignedIn,
  });
  assert.equal(customProvider.state, 'ready');
  assert.equal(customProvider.accountMode, 'custom-provider');
  assert.equal(customProvider.detailKind, 'ready-custom-provider');

  const identityUnknown = deriveExecutorDiagnostics({
    id: 'codex',
    savedConfig: saved,
    status: {
      ...codexWithoutSignedIn,
      available: false,
      error: 'Codex account status timed out before identity could be confirmed',
    },
  });
  assert.equal(identityUnknown.state, 'identity-unknown');
  assert.equal(identityUnknown.accountMode, 'unknown');
  assert.equal(identityUnknown.modelCount, 1);
  assert.equal(identityUnknown.nextAction, 'codex-login');

  const signedOut = deriveExecutorDiagnostics({
    id: 'codex',
    savedConfig: saved,
    status: { ...readyCodexLocal, available: false, signedIn: false, unavailableReason: 'signed-out' },
  });
  assert.equal(signedOut.state, 'signed-out');
  assert.equal(signedOut.detailKind, 'codex-signed-out');

  const missingCli = deriveExecutorDiagnostics({
    id: 'codex',
    savedConfig: saved,
    status: { ...readyCodexLocal, available: false, unavailableReason: 'missing-executable', models: [] },
  });
  assert.equal(missingCli.state, 'missing-executable');
  assert.equal(missingCli.nextAction, 'terminal-install');

  const invalidPathCfg = createDefaultLocalAgentsConfig();
  invalidPathCfg.agents.codex = { enabled: true, command: '/bad/codex' };
  const invalidPath = deriveExecutorDiagnostics({
    id: 'codex',
    savedConfig: invalidPathCfg,
    status: { ...readyCodexLocal, available: false, unavailableReason: 'missing-executable', models: [] },
  });
  assert.equal(invalidPath.state, 'invalid-path');
  assert.equal(invalidPath.nextAction, 'edit-command-path');

  const openCodeWin = deriveExecutorDiagnostics({
    id: 'opencode',
    savedConfig: saved,
    status: {
      id: 'opencode',
      label: 'OpenCode',
      enabled: true,
      available: false,
      models: [],
      manifest: BUILTIN_AGENT_MANIFESTS.opencode,
      probedAt: 1000,
      error: 'Built-in OpenCode requires Linux x86-64',
    },
  });
  assert.equal(openCodeWin.state, 'confinement-unavailable');
  assert.equal(openCodeWin.detailKind, 'opencode-platform-unsupported');
  assert.equal(openCodeWin.accountMode, 'passwordless');

  const openCodeReady = deriveExecutorDiagnostics({
    id: 'opencode',
    savedConfig: saved,
    status: {
      id: 'opencode',
      label: 'OpenCode',
      enabled: true,
      available: true,
      version: '2.5.1', models: [{ id: 'opencode/big-pickle', label: 'Big Pickle', efforts: [] }],
      manifest: BUILTIN_AGENT_MANIFESTS.opencode,
      probedAt: 1000,
    },
  });
  assert.equal(openCodeReady.state, 'ready');
  assert.equal(openCodeReady.accountMode, 'passwordless');

  const baseSnap = makeAgySnapshot();
  const agyMissingBin = deriveExecutorDiagnostics({
    id: 'agy',
    savedConfig: saved,
    agySnapshot: makeAgySnapshot({
      environment: {
        ...baseSnap.environment!,
        agyFound: false,
        agyBinPath: null,
      },
    }),
  });
  assert.equal(agyMissingBin.state, 'missing-executable');
  assert.equal(agyMissingBin.nextAction, 'agy-install');
  assert.equal(agyMissingBin.commandPath.effectiveOwner, 'agy-engine');
  assert.equal(agyMissingBin.commandPath.ineffectiveOverride, '/stale/legacy/agy');

  const agyConfiguredInvalid = deriveExecutorDiagnostics({
    id: 'agy',
    savedConfig: saved,
    agySnapshot: makeAgySnapshot({
      config: { ...baseSnap.config, agyBin: '/bad/agy-bin' },
      environment: { ...baseSnap.environment!, agyFound: false },
    }),
  });
  assert.equal(agyConfiguredInvalid.state, 'invalid-path');
  assert.equal(agyConfiguredInvalid.nextAction, 'agy-path');

  const agyNoAccount = deriveExecutorDiagnostics({
    id: 'agy',
    savedConfig: saved,
    agySnapshot: makeAgySnapshot({ accounts: [] }),
  });
  assert.equal(agyNoAccount.state, 'no-account');
  assert.equal(agyNoAccount.nextAction, 'agy-add-account');

  const agyMixedAccounts = deriveExecutorDiagnostics({
    id: 'agy',
    savedConfig: saved,
    status: {
      id: 'agy',
      label: 'AGY',
      enabled: true,
      available: true,
      signedIn: true,
      accounts: [
        { accountId: 'a1', label: 'Work', signedIn: true, quotaState: 'ok', preferred: true },
        { accountId: 'a2', label: 'Backup', signedIn: false },
      ],
      models: [{ id: 'gemini-3', label: 'Gemini 3', efforts: ['high'] }],
      manifest: BUILTIN_AGENT_MANIFESTS.agy,
      probedAt: 1000,
    },
    agySnapshot: makeAgySnapshot({
      accounts: [
        makeAgyAccount({
          id: 'a1',
          label: 'Work',
          isPreferred: true,
          isEffectiveActive: true,
          authStatus: 'logged_in',
        }),
        makeAgyAccount({
          id: 'a2',
          label: 'Backup',
          isPreferred: false,
          isEffectiveActive: false,
          authStatus: 'not_logged_in',
        }),
      ],
      models: [{ value: 'gemini-3', name: 'Gemini 3', efforts: ['high'] }],
    }),
  });
  assert.equal(agyMixedAccounts.state, 'ready');
  assert.equal(agyMixedAccounts.accountSummary.usable, 1);
  assert.equal(agyMixedAccounts.accountSummary.attention, 1);
});

test('LocalAgentsPanel renders honest states in EN/ZH without AGY path dual-write or fake logins', async () => {
  const mod = await loadNativeUiModule('src/ui/LocalAgentsPanel.tsx');
  const LocalAgentsPanel = mod.exports.LocalAgentsPanel as React.ComponentType<Record<string, unknown>>;

  const cfg = createDefaultLocalAgentsConfig();
  cfg.agents.agy = { enabled: true, command: '/stale/legacy/agy' };
  cfg.agents.codex = { enabled: true };
  cfg.agents.opencode = { enabled: true };
  cfg.exceptions = [{ scope: 'custom-audit', agent: 'codex', model: 'gpt-5' }];
  const draft = makeDraft({
    localAgents: cfg,
    scenarioRoutes: { engineering: { primary: { channel: 'local', agent: 'codex', model: 'gpt-5' } } },
  });

  const statuses: LocalAgentStatus[] = [
    {
      id: 'codex',
      label: 'Codex CLI',
      enabled: true,
      available: false,
      command: '/usr/bin/codex',
      version: '0.99.0',
      models: [{ id: 'gpt-5', label: 'GPT-5', efforts: ['medium'] }],
      manifest: BUILTIN_AGENT_MANIFESTS.codex,
      error: 'Codex account status timed out before identity could be confirmed',
      probedAt: 1000,
    },
    {
      id: 'agy',
      label: 'Antigravity',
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
      enabled: true,
      available: false,
      models: [],
      manifest: BUILTIN_AGENT_MANIFESTS.opencode,
      error: 'Built-in OpenCode requires Linux x86-64',
      probedAt: 1000,
    },
  ];

  const changes: unknown[] = [];
  const jumps: AgyEntryTarget[] = [];
  const agySnapshot = makeAgySnapshot({ accounts: [] });

  const enHtml = mod.render(React.createElement(LocalAgentsPanel, {
    t: makeT('en'),
    locale: 'en',
    draft,
    savedAgents: cfg,
    disabled: false,
    instance: 't1',
    view: 'agents',
    agyStatus: agySnapshot,
    statusSnapshot: { agents: statuses, checkedAt: Date.now(), expiresAt: Date.now() + 60_000, fresh: true, busy: false },
    onOpenAgyTarget: (target: AgyEntryTarget) => jumps.push(target),
    onChange: (next: unknown) => changes.push(next),
  }));

  assert.equal(changes.length, 0, 'Rendering LocalAgentsPanel must never auto-mutate config');
  assert.match(enHtml, /role="tablist"/);
  const tabHtml = (html: string, id: string) => {
    const match = html.match(new RegExp(`<button[^>]*data-agent-tab="${id}"[^>]*>`));
    assert.ok(match, `Tab button "${id}" must render`);
    return match[0];
  };
  assert.match(tabHtml(enHtml, 'codex'), /aria-selected="true"/);
  assert.match(tabHtml(enHtml, 'agy'), /aria-selected="false"/);
  assert.match(tabHtml(enHtml, 'opencode'), /aria-selected="false"/);
  assert.match(tabHtml(enHtml, 'shared'), /aria-selected="false"/);
  assert.match(enHtml, /Codex — Identity unknown/);
  assert.match(enHtml, /AGY — No account/);
  assert.match(enHtml, /OpenCode — Isolation blocked/);
  assert.match(enHtml, /Shared tools — 2 core groups/);
  assert.match(enHtml, /class="dtr-local-list"/);
  assert.match(enHtml, /data-agent-id="codex"[^>]*data-agent-state="identity-unknown"/);
  assert.doesNotMatch(enHtml, /data-agent-id="opencode"|data-agent-id="agy"/);
  assert.match(enHtml, /Identity unknown/);
  assert.match(enHtml, /Account: identity unconfirmed/);
  assert.doesNotMatch(enHtml, /Signed in/);
  assert.match(enHtml, /Impacts .*Exception: Audit Spec/);
  assert.doesNotMatch(enHtml, /class="dtr-local-path-readonly"/);
  assert.doesNotMatch(enHtml, /aria-label="AGY command path"|Antigravity command path/);

  const enAgyHtml = mod.render(React.createElement(LocalAgentsPanel, {
    t: makeT('en'),
    locale: 'en',
    draft,
    savedAgents: cfg,
    disabled: false,
    instance: 't1-agy',
    view: 'agents',
    initialToolTab: 'agy',
    agyStatus: agySnapshot,
    statusSnapshot: { agents: statuses, checkedAt: Date.now(), expiresAt: Date.now() + 60_000, fresh: true, busy: false },
    onOpenAgyTarget: (target: AgyEntryTarget) => jumps.push(target),
    onChange: (next: unknown) => changes.push(next),
  }));
  assert.match(enAgyHtml, /data-agent-id="agy"/);
  assert.match(enAgyHtml, /class="dtr-local-path-readonly"/);
  assert.doesNotMatch(enAgyHtml, /data-agent-id="codex"|data-agent-id="opencode"/);
  assert.match(enAgyHtml, /Unused legacy override `\/stale\/legacy\/agy`/);

  const addAgyBtn = mod.controls.find(c => c.tag === 'button' && c.props.children === 'Add AGY account');
  assert.ok(addAgyBtn, 'AGY add-account button must exist');
  (addAgyBtn.props.onClick as () => void)();
  assert.deepEqual(jumps, [{ section: 'accounts', focus: 'add-personal' }]);

  const clearOverrideBtn = mod.controls.find(c => c.tag === 'button' && c.props.children === 'Remove unused override');
  assert.ok(clearOverrideBtn, 'AGY unused override removal button must exist');
  (clearOverrideBtn.props.onClick as () => void)();
  assert.equal(changes.length, 1);
  const cleaned = changes[0] as { agents: Record<string, { command?: string }> };
  assert.equal(cleaned.agents.agy?.command, undefined, 'Clicking removal must clear legacy override');

  const enOpenCodeHtml = mod.render(React.createElement(LocalAgentsPanel, {
    t: makeT('en'),
    locale: 'en',
    draft,
    savedAgents: cfg,
    disabled: false,
    instance: 't1-oc',
    view: 'agents',
    initialToolTab: 'opencode',
    agyStatus: agySnapshot,
    statusSnapshot: { agents: statuses, checkedAt: Date.now(), expiresAt: Date.now() + 60_000, fresh: true, busy: false },
    onChange: () => {},
  }));
  assert.match(enOpenCodeHtml, /data-agent-id="opencode"/);
  assert.doesNotMatch(enOpenCodeHtml, /strict read-only sandbox/);
  assert.match(enOpenCodeHtml, /isolation cannot be relaxed/);

  const zhReadyStatuses: LocalAgentStatus[] = [
    { ...statuses[0]!, available: true },
    { ...statuses[1]!, available: true, signedIn: true, models: [{ id: 'gemini-3', label: 'Gemini 3', efforts: ['high'] }] },
    { ...statuses[2]!, available: true, version: '2.5.1', models: [{ id: 'opencode/big-pickle', label: 'Big Pickle', efforts: [] }] },
  ];
  const zhReadyAgy = makeAgySnapshot({
    accounts: [
      makeAgyAccount({
        id: 'p1',
        label: 'Main',
        isPreferred: true,
        isEffectiveActive: true,
      }),
    ],
    models: [{ value: 'gemini-3', name: 'Gemini 3', efforts: ['high'] }],
  });
  const zhCodexHtml = mod.render(React.createElement(LocalAgentsPanel, {
    t: makeT('zh'),
    locale: 'zh',
    draft,
    savedAgents: cfg,
    disabled: false,
    instance: 't2',
    view: 'agents',
    initialToolTab: 'codex',
    agyStatus: zhReadyAgy,
    statusSnapshot: { agents: zhReadyStatuses, checkedAt: Date.now(), expiresAt: Date.now() + 60_000, fresh: true, busy: false },
    onOpenAgyTarget: (target: AgyEntryTarget) => jumps.push(target),
    onChange: () => {},
  }));
  assert.match(zhCodexHtml, /账号：自定义提供方/);
  assert.match(zhCodexHtml, /AGY — 1\/1 可用/);
  assert.match(zhCodexHtml, /OpenCode — 已就绪/);

  const zhAgyHtml = mod.render(React.createElement(LocalAgentsPanel, {
    t: makeT('zh'),
    locale: 'zh',
    draft,
    savedAgents: cfg,
    disabled: false,
    instance: 't2-agy',
    view: 'agents',
    initialToolTab: 'agy',
    agyStatus: zhReadyAgy,
    statusSnapshot: { agents: zhReadyStatuses, checkedAt: Date.now(), expiresAt: Date.now() + 60_000, fresh: true, busy: false },
    onOpenAgyTarget: (target: AgyEntryTarget) => jumps.push(target),
    onChange: () => {},
  }));
  assert.match(zhAgyHtml, /账号：1\/1 个可用/);

  const zhOpencodeHtml = mod.render(React.createElement(LocalAgentsPanel, {
    t: makeT('zh'),
    locale: 'zh',
    draft,
    savedAgents: cfg,
    disabled: false,
    instance: 't2-oc',
    view: 'agents',
    initialToolTab: 'opencode',
    agyStatus: zhReadyAgy,
    statusSnapshot: { agents: zhReadyStatuses, checkedAt: Date.now(), expiresAt: Date.now() + 60_000, fresh: true, busy: false },
    onChange: () => {},
  }));
  assert.match(zhOpencodeHtml, /免密使用/);
  assert.doesNotMatch(zhOpencodeHtml, /仅严格只读沙箱/);
  assert.match(zhOpencodeHtml, /查看供应商.*Octopus 可派单模型.*OpenCode 高级参数/);
  assert.doesNotMatch(zhOpencodeHtml, /自动调度|写入策略|单文件编辑/);

  const enReadyOpencodeHtml = mod.render(React.createElement(LocalAgentsPanel, {
    t: makeT('en'),
    locale: 'en',
    draft,
    savedAgents: cfg,
    disabled: false,
    instance: 't2-oc-en',
    view: 'agents',
    initialToolTab: 'opencode',
    agyStatus: zhReadyAgy,
    statusSnapshot: { agents: zhReadyStatuses, checkedAt: Date.now(), expiresAt: Date.now() + 60_000, fresh: true, busy: false },
    onChange: () => {},
  }));
  assert.doesNotMatch(enReadyOpencodeHtml, /Read-only text/);
  assert.match(enReadyOpencodeHtml, /View providers.*Advanced settings for OpenCode/);
  assert.doesNotMatch(enReadyOpencodeHtml, /Automatic routing|File write policy|single-file edits/);
});

test('AGY SettingsView, EnvSetupBanner, AccountsPanel, ConfigPanel, and leaveAgy wire entry targets and guard contract natively', async () => {
  const agyMod = await loadNativeUiModule('src/ui/agy/index.ts');
  const SettingsView = agyMod.exports.SettingsView as React.ComponentType<Record<string, unknown>>;
  const leaveAgy = agyMod.exports.leaveAgy as (guard: AgyUnsavedGuard | null | undefined, proceed: () => void) => void;
  const envMod = await loadNativeUiModule('src/ui/agy/env-setup-banner.ts');
  const EnvSetupBanner = envMod.exports.EnvSetupBanner as React.ComponentType<Record<string, unknown>>;
  const accMod = await loadNativeUiModule('src/ui/agy/accounts-panel.ts');
  const AccountsPanel = accMod.exports.AccountsPanel as React.ComponentType<Record<string, unknown>>;
  const cfgMod = await loadNativeUiModule('src/ui/agy/config-panel.ts');
  const ConfigPanel = cfgMod.exports.ConfigPanel as React.ComponentType<Record<string, unknown>>;

  const snapshot = makeAgySnapshot({
    accounts: [],
    config: { ...makeAgySnapshot().config, agyBin: '/custom/bin/agy' },
  });

  // 1. SettingsView renders account-first without inner horizontal tabs and keeps secondary panels in disclosures
  const accountsHtml = agyMod.render(React.createElement(SettingsView, {
    status: snapshot,
    stream: 'live',
    failed: false,
    applyStatus: () => {},
    initialPanel: 'accounts',
    embedded: true,
    locale: 'zh',
  }));
  assert.doesNotMatch(accountsHtml, /agy-acp-tabs/);
  assert.doesNotMatch(accountsHtml, /前往添加账号/);
  assert.match(accountsHtml, /class="agy-acp-status-strip"/);
  assert.match(accountsHtml, /\+ 添加个人号/);
  assert.ok(
    accountsHtml.indexOf('+ 添加个人号') < accountsHtml.indexOf('class="agy-acp-sections"'),
    'Accounts controls must render above secondary disclosures',
  );
  assert.doesNotMatch(accountsHtml, /多账号用量看板/);
  assert.match(accountsHtml, /data-agy-section="sessions"[^>]*><button[^>]*aria-expanded="false"/);
  assert.match(accountsHtml, /data-agy-section="routing"[^>]*><button[^>]*aria-expanded="false"/);
  assert.match(accountsHtml, /data-agy-section="env"[^>]*><button[^>]*aria-expanded="false"/);
  assert.match(accountsHtml, /data-agy-section="config"[^>]*><button[^>]*aria-expanded="false"/);

  const sessionsHtml = agyMod.render(React.createElement(SettingsView, {
    status: snapshot,
    stream: 'live',
    failed: false,
    applyStatus: () => {},
    initialPanel: 'sessions',
    locale: 'zh',
  }));
  assert.match(sessionsHtml, /data-agy-section="sessions"[^>]*><button[^>]*aria-expanded="true"/);
  assert.match(sessionsHtml, /多账号用量看板/);

  const configHtml = agyMod.render(React.createElement(SettingsView, {
    status: snapshot,
    stream: 'live',
    failed: false,
    applyStatus: () => {},
    initialPanel: 'config',
    locale: 'zh',
  }));
  assert.match(configHtml, /data-agy-section="config"[^>]*><button[^>]*aria-expanded="true"/);
  assert.match(configHtml, /agy 可执行文件路径/);

  const alertEnvSettingsHtml = agyMod.render(React.createElement(SettingsView, {
    status: makeAgySnapshot({
      accounts: [],
      environment: { ...snapshot.environment!, agyFound: false, agyBinPath: null },
    }),
    stream: 'live',
    failed: false,
    applyStatus: () => {},
    embedded: true,
    locale: 'zh',
  }));
  assert.ok(
    alertEnvSettingsHtml.indexOf('一键安装 agy') < alertEnvSettingsHtml.indexOf('+ 添加个人号'),
    'Abnormal AGY environment must alert above accounts',
  );
  assert.doesNotMatch(alertEnvSettingsHtml, /data-agy-section="env"/);

  // 2. EnvSetupBanner expands on missing agy and routes manually configured binary to ConfigPanel
  let openedConfig = 0;
  const missingEnvHtml = envMod.render(React.createElement(EnvSetupBanner, {
    environment: { ...snapshot.environment!, agyFound: false, agyBinPath: null },
    agentVersion: null,
    applyStatus: () => {},
    onOpenConfig: () => { openedConfig += 1; },
  }));
  assert.match(missingEnvHtml, /一键安装 agy/);
  const manualPathBtn = envMod.controls.find(c => c.tag === 'button' && c.props.children === '手动指定路径');
  assert.ok(manualPathBtn);
  (manualPathBtn.props.onClick as () => void)();
  assert.equal(openedConfig, 1);

  const readyEnvHtml = envMod.render(React.createElement(EnvSetupBanner, {
    environment: snapshot.environment,
    agentVersion: '0.4.2',
    applyStatus: () => {},
  }));
  assert.match(readyEnvHtml, /本地环境已就绪/);
  assert.match(readyEnvHtml, /环境与升级/);

  const embeddedEnvHtml = envMod.render(React.createElement(EnvSetupBanner, {
    environment: snapshot.environment,
    agentVersion: '0.4.2',
    applyStatus: () => {},
    embeddedInDisclosure: true,
  }));
  assert.match(embeddedEnvHtml, /agy-acp-env-card--embedded/);
  assert.match(embeddedEnvHtml, /一键环境检查/);
  assert.match(embeddedEnvHtml, /一键升级 agy/);
  assert.doesNotMatch(embeddedEnvHtml, />收起<\/button>/);

  // 3. AccountsPanel disables adding personal account when agy executable is missing
  const disabledAccHtml = accMod.render(React.createElement(AccountsPanel, {
    accounts: [],
    models: [],
    agyFound: false,
    applyStatus: () => {},
  }));
  assert.match(disabledAccHtml, /<button[^>]*disabled=""[^>]*>\+ 添加个人号<\/button>/);

  // 4. ConfigPanel renders collapsed Advanced & Environment Settings with single effective agyBin path and shared-tools link
  let delegatedJumps = 0;
  const cfgHtml = cfgMod.render(React.createElement(ConfigPanel, {
    config: snapshot.config,
    hasPersistedConfig: true,
    models: [],
    reviewProviders: [],
    activeSessionCount: 0,
    operation: null,
    refreshingModels: false,
    setOperation: () => {},
    onResetSessions: () => {},
    applyStatus: () => {},
    locale: 'zh',
    guardUnsavedNavigation: true,
    onOpenDelegationSharedTools: () => { delegatedJumps += 1; },
  }));
  assert.match(cfgHtml, /<details class="agy-acp-collapsible">/);
  assert.doesNotMatch(cfgHtml, /<details class="agy-acp-collapsible" open=""/);
  assert.match(cfgHtml, /agy 可执行文件路径/);
  assert.match(cfgHtml, /value="\/custom\/bin\/agy"/);
  const delegationBtn = cfgMod.controls.find(
    c => c.tag === 'button' && typeof c.props.children === 'string' && c.props.children.includes('前往派单共享工具设置'),
  );
  assert.ok(delegationBtn);
  (delegationBtn.props.onClick as () => void)();
  assert.equal(delegatedJumps, 1);

  // 5. leaveAgy routes navigation through guard.requestLeave when present
  let proceedCount = 0;
  let guardedCount = 0;
  leaveAgy({ requestLeave: (proceed) => { guardedCount += 1; proceed(); } }, () => { proceedCount += 1; });
  assert.equal(guardedCount, 1);
  assert.equal(proceedCount, 1);
  leaveAgy(null, () => { proceedCount += 1; });
  assert.equal(proceedCount, 2);
});

test('LocalAgentsPanel keeps Advanced collapsed initially, omits AGY input, and wires path actions', async () => {
  const mod = await loadNativeUiModule('src/ui/LocalAgentsPanel.tsx');
  const LocalAgentsPanel = mod.exports.LocalAgentsPanel as React.ComponentType<Record<string, unknown>>;

  const cfg = createDefaultLocalAgentsConfig();
  cfg.agents.codex = { enabled: true, command: '/bad/codex' };
  const jumps: AgyEntryTarget[] = [];

  const html = mod.render(React.createElement(LocalAgentsPanel, {
    t: makeT('en'),
    locale: 'en',
    draft: makeDraft({ localAgents: cfg }),
    savedAgents: cfg,
    disabled: false,
    instance: 't-adv',
    view: 'agents',
    agyStatus: makeAgySnapshot({ accounts: [] }),
    statusSnapshot: {
      agents: [{
        id: 'codex',
        label: 'Codex',
        enabled: true,
        available: false,
        unavailableReason: 'missing-executable',
        error: 'Executable not found: /bad/codex',
        models: [],
        manifest: BUILTIN_AGENT_MANIFESTS.codex,
        probedAt: 1000,
      }],
      busy: false,
      fresh: true,
    },
    onOpenAgyTarget: (target: AgyEntryTarget) => jumps.push(target),
    onChange: () => {},
  }));
  assert.match(html, /<details class="dtr-section dtr-card dtr-advanced">/);
  assert.doesNotMatch(html, /<details class="dtr-section dtr-card dtr-advanced" open=""/);
  assert.match(html, /value="\/bad\/codex"/);
  assert.doesNotMatch(html, /aria-label="AGY command path"|Antigravity command path/);

  const fixPathBtn = mod.controls.find(c => c.tag === 'button' && c.props.children === 'Edit command path');
  assert.ok(fixPathBtn);
  (fixPathBtn.props.onClick as () => void)();

  mod.render(React.createElement(LocalAgentsPanel, {
    t: makeT('en'), locale: 'en', draft: makeDraft({localAgents:cfg}), savedAgents: cfg,
    disabled: false, instance: 't-adv', view: 'agents', initialToolTab: 'agy',
    agyStatus: makeAgySnapshot(), onOpenAgyTarget: (target: AgyEntryTarget) => jumps.push(target),
  }));
  const setAgyPathBtn = mod.controls.find(c => c.tag === 'button' && c.props.children === 'Set AGY path');
  assert.ok(setAgyPathBtn);
  (setAgyPathBtn.props.onClick as () => void)();
  assert.deepEqual(jumps, [{ section: 'config', focus: 'agy-bin' }]);
});

test('LocalAgentStatusToolView shows failure reason for unavailable enabled executors', async () => {
  const mod = await loadNativeUiModule('src/ui/LocalAgentToolViews.tsx');
  const LocalAgentStatusToolView = mod.exports.LocalAgentStatusToolView as React.ComponentType<Record<string, unknown>>;
  const payload = {
    agents: [
      {
        id: 'codex',
        label: 'Codex CLI',
        enabled: true,
        available: false,
        error: 'Codex account status timed out before identity could be confirmed',
        models: [{ id: 'gpt-5', label: 'GPT-5' }],
      },
      {
        id: 'agy',
        label: 'AGY',
        enabled: true,
        available: false,
        signedIn: false,
        error: 'AGY has no active account',
        models: [],
      },
      {
        id: 'opencode', label: 'OpenCode', enabled: true, available: false, models: [],
        code: 'opencode_handshake', error: 'sk-synthetic-diagnostic',
      },
    ],
  };
  const html = mod.render(React.createElement(LocalAgentStatusToolView, {
    t: makeT('en'),
    phase: 'result',
    block: {
      isError: false,
      content: [{ type: 'text', text: JSON.stringify(payload) }],
    },
    useDisclosure: () => ({ expanded: true, toggle: () => {} }),
  }));
  assert.match(html, /Unavailable/);
  assert.match(html, /Not signed in/);
  assert.match(html, /Codex account status timed out before identity could be confirmed/);
  assert.match(html, /AGY has no active account/);
  assert.match(html, /opencode_handshake.*2\.5\.1/);
  assert.doesNotMatch(html, /sk-synthetic/);
});

test('the delegate card recognizes the DSH error envelope and renders the host diagnostic without raw error text', async () => {
  const mod = await loadNativeUiModule('src/ui/LocalAgentToolViews.tsx');
  const view = mod.exports.LocalAgentDelegateToolView as React.ComponentType<Record<string, unknown>>;
  const failure = { runId: 'lar-123456789abc', turn: 2, status: 'failed', error: 'sk-synthetic-diagnostic',
    receipt: { code: 'opencode_rate_limit', source: 'upstream', delivery: 'missing' } };
  for (const locale of ['en', 'zh'] as const) {
    const html = mod.render(React.createElement(view, {
      phase: 'result', t: makeT(locale), useDisclosure: () => ({ expanded: true, toggle() {} }),
      block: { isError: true, call: { argsRaw: '{"agent":"opencode"}' },
        content: [{ type: 'text', text: 'Error: ' + JSON.stringify(failure) }] },
    }));
    assert.match(html, /opencode_rate_limit/);
    assert.match(html, locale === 'zh' ? /检查额度/ : /Check quota/);
    assert.doesNotMatch(html, /sk-synthetic/);
  }
});

test('OpenCode exposes independent opt-ins, preserves nativeChat without vision and clears dormant permissions', async () => {
  const ui = await loadNativeUiModule('src/ui/LocalAgentsPanel.tsx');
  const card = await loadNativeUiModule('src/ui/LocalAgentToolViews.tsx');
  const saved = createDefaultLocalAgentsConfig();
  saved.writePolicy = 'worktree';
  saved.agents.opencode = {enabled:true, command:'/fixture/opencode'};
  let draft = structuredClone(saved);
  const status:LocalAgentStatus = {
    id:'opencode', label:'OpenCode', enabled:true, available:true, version:'2.5.1', probedAt:Date.now(),
    manifest:BUILTIN_AGENT_MANIFESTS.opencode,
    declared:{image:false, fork:false, loadSession:false, resume:false, httpMcp:false},
    models:[{id:'opencode/fixture',label:'Fixture',efforts:[],imageInput:false,
      openCode:{anonymous:true,price:'free',nativeChat:true}},
      {id:'opencode/listed',label:'Catalog only',efforts:[],openCode:{anonymous:false,price:'paid',origin:'zen'}}],
  };
  const summary = deriveExecutorDiagnostics({id:'opencode',status,savedConfig:saved});
  assert.equal(summary.models[0]?.openCode?.nativeChat,true);
  const t = makeT('zh');
  const render = (view = 'basics', initialToolTab = 'opencode') =>
    ui.render(React.createElement(ui.exports.LocalAgentsPanel as React.ComponentType<Record<string,unknown>>, {
      t, locale:'zh', instance:'oc-access', draft:makeDraft({localAgents:draft}), savedAgents:saved,
      disabled:false, view, initialToolTab, agyStatus:makeAgySnapshot(), renderAgyConsole: () => null,
      statusSnapshot:{agents:[status], checkedAt:Date.now(), fresh:true, busy:false},
      onChange:(next:typeof saved) => { draft=next; },
    }));
  const control = (label:string) => ui.controls.find(c=>c.props['aria-label']===label)?.props;
  const enable = () => (ui.controls.find(c=>c.props.role==='switch')!.props.onClick as ()=>void)();
  const check = (label:string, checked=true) => {
    const input=control(label)!;
    assert.equal(input.disabled,false);
    (input.onChange as (event:unknown)=>void)({currentTarget:{checked}});
  };
  for (const id of ['codex','agy','opencode']) {
    const accounts = render('agents', id);
    assert.ok(accounts.includes('data-account-toggle="'+id+'"'));
    assert.match(accounts, /class="dtr-agent-advanced"/);
    assert.doesNotMatch(accounts, /data-write-agent|data-write-grant|data-auto-agent|参与自动调度/);
    if (id !== 'opencode') {
      draft.agents[id]!.autoParticipate = false;
      render('agents', id);
      enable();
      render('agents', id);
      enable();
      assert.deepEqual(draft.agents[id], {enabled:true, autoParticipate:false});
    }
  }
  const first = render();
  assert.equal(first.match(/data-write-agent=/g)?.length,3);
  assert.equal(first.match(/跟随全局策略/g)?.length,2);
  assert.equal(first.match(/派单状态：/g)?.length,3);
  assert.equal(first.match(/data-write-grant=/g)?.length,1);
  assert.match(first,/隔离分支 · 尚未授权/);
  assert.equal(control(t('ocDirectGrant')),undefined);
  check(t('ocTreeGrant'));
  assert.match(render(),/保存后生效 · 隔离分支 · 已授权.*隔离工作树写入需要主会话有写权限/);
  draft.writePolicy='workspace-write';
  assert.match(render(),/直接写入 · 尚未授权/);
  assert.equal(control(t('ocDirectGrant'))!.checked,false);
  assert.equal(control(t('ocTreeGrant'))!.checked,true);
  check(t('ocDirectGrant'));
  assert.match(render(),/直接写入需要主会话有写权限.*不能续聊/);
  render('agents');
  enable();
  assert.deepEqual({...draft.agents.opencode},{enabled:false,command:'/fixture/opencode'});
  // Old inactive grants are revocable even with a disabled agent and a read-only global policy.
  draft.agents.opencode = {...draft.agents.opencode!,nativeWrite:true,directWrite:true,autoParticipate:true};
  draft.writePolicy = 'read-only';
  for (const key of ['ocTreeGrant','ocDirectGrant'] as const) {
    assert.match(render(), /取消勾选可撤销授权/);
    check(t(key),false);
  }
  assert.doesNotMatch(render(),/data-write-grant/);
  draft.agents.opencode = {...draft.agents.opencode!,nativeWrite:true,directWrite:true};
  render('agents');
  enable();
  assert.deepEqual({...draft.agents.opencode},{enabled:true,command:'/fixture/opencode'});
  const html=card.render(React.createElement(card.exports.LocalAgentStatusToolView as React.ComponentType<Record<string,unknown>>, {
    t,phase:'result',block:{isError:false,content:[{type:'text',text:JSON.stringify({agents:[status]})}]},
    useDisclosure:()=>({expanded:true,toggle:()=>{}}),
  }));
  assert.match(html,/opencode\/fixture.*免密.*免费.*支持写入/);
});
