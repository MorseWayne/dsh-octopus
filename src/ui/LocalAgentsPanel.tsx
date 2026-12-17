import { CodexIsolatedAuth } from './CodexIsolatedAuth.tsx';
import type { CodexActiveLogin } from '../core/local-agent-accounts.ts';
import { codexActiveLogin } from './account-client.ts';
import { NativeCleanupSelect } from './NativeCleanupSelect.tsx';
import { OctopusSelect } from './OctopusSelect.tsx';
import { DEFAULT_TITLE_PREFIX } from '../core/agent-sessions.ts';
import { isOpenCodeCode, openCodeMessage } from '../core/opencode.ts';
import { nativeLoginModel } from '../core/opencode-login.ts';
import * as React from 'react';
import type { StatusSnapshot } from '../core/agy-types.ts';
import { BUILTINS, isBuiltinId } from '../core/categories.ts';
import {
  deriveExecutorDiagnostics,
  type ExecutorDetailKind,
  type ExecutorDiagnosticSummary,
  type ExecutorHealthState,
} from '../core/executor-diagnostics.ts';
import {
  formatLocalAgentLabel,
  LOCAL_AGENT_IDS,
  LOCAL_AGENT_MAX_TIMEOUT_SECONDS,
  LOCAL_AGENT_MIN_TIMEOUT_SECONDS,
  MAX_WORKTREE_AUTO_CLEAN_DAYS, MIN_WORKTREE_AUTO_CLEAN_DAYS,
  MAX_WORKTREE_SETUP_COMMAND_CHARS,
  MAX_WORKTREE_SHARED_DIRS,
  effectiveHostCapabilitiesConfig,
  effectiveLocalAgentsConfig,
  localAgentEnabled,
  localDiscoveryKey,
  normalizeWorktreeRelativePath, type LocalAgentEntryConfig, type LocalAgentId, type LocalAgentStatus,
  type LocalAgentWritePolicy,
  type LocalAgentsConfig
} from '../core/local-agents.ts';
import { SCENARIO_GROUPS } from '../core/scenario-routing.ts';
import type { AgyEntryTarget, AgyUnsavedGuard } from './features/agy/AgyConsoleSection.tsx';
import { getSharedStatusStore } from './store/agy/status-store.ts';
import { GenericAcpPanel } from './features/agents/GenericAcpPanel.tsx';
import { affectedRules, codexReadyChannel, isNamed } from './account-options.ts';
import { ControlledModels, OpenCodeProviders } from './OpenCodeProviders.tsx';
import { useMergedLocalStatuses } from './opencode-login-client.ts';
import { ManagedAccounts } from './ManagedAccounts.tsx';
import { Icon } from './Icon.tsx';
import { HostCapabilitiesSection, sharedToolsSummary } from './HostCapabilitiesSection.tsx';
import { LocalAgentRunsCard } from './LocalAgentActivitySection.tsx';
import {
  deriveAgentTabTitle,
  deriveExecutorTabSummary,
  deriveSharedToolsTabSummary,
  orderedAgentTabIds,
  resolveNextTabKey,
  type AgentToolTabId,
  type AgentToolTabItem,
} from './local-agent-tabs.ts';
import { executionLabel } from './octopus-labels.ts';
import { localStatusView, type LocalAgentStatusView } from './local-agent-status.ts';
import {
  acknowledgeFocusRequest,
  hasWorkbench,
  isPendingFocusRequest,
  openSharedToolsSettings,
  workbenchNavigation,
} from './octopus-navigation.ts';
import type { RoutingDraft } from './routing-editor.ts';
import type { Translate } from './settings-copy.ts';
import {
  deriveAgentSharedToolsStatus,
  formatAgentSharedToolsBadge,
  formatSharedToolsAgentLabel,
  listSharedToolsAgentStatuses,
  sameHostCapabilitiesConfig,
  sharedToolsBadgeClass,
} from './shared-tools-status.ts';
import { readStoredAgentsToolTab, writeStoredAgentsToolTab } from './workbench-layout.ts';
import { ManualCleanupSetting } from './ManualMerge.tsx';

type CopyKey = Parameters<Translate>[0];

const STATE_PILLS: Record<ExecutorHealthState, { key: CopyKey; cls: string }> = {
  disabled: { key: 'localAgentsStatusDisabled', cls: 'dtr-pill-muted' },
  checking: { key: 'localAgentsStateChecking', cls: 'dtr-pill-muted' },
  'probe-failed': { key: 'localAgentsStateProbeFailed', cls: 'dtr-pill-warn' },
  conflict: { key: 'localAgentsStateConflict', cls: 'dtr-pill-err' },
  'invalid-path': { key: 'localAgentsStateInvalidPath', cls: 'dtr-pill-err' },
  'missing-executable': { key: 'localAgentsStateMissingCli', cls: 'dtr-pill-muted' },
  'confinement-unavailable': { key: 'localAgentsStateConfinement', cls: 'dtr-pill-err' },
  'no-account': { key: 'localAgentsStateNoAccount', cls: 'dtr-pill-warn' },
  'signed-out': { key: 'localAgentsStateSignedOut', cls: 'dtr-pill-warn' },
  'identity-unknown': { key: 'localAgentsStateIdentityUnknown', cls: 'dtr-pill-warn' },
  'empty-catalog': { key: 'localAgentsStateEmptyCatalog', cls: 'dtr-pill-warn' },
  'quota-exhausted': { key: 'localAgentsQuotaExhausted', cls: 'dtr-pill-err' },
  'quota-warning': { key: 'localAgentsStateQuotaTight', cls: 'dtr-pill-warn' },
  ready: { key: 'localAgentsStatusReady', cls: 'dtr-pill-success' },
};

const AGY_ACTIONS: Partial<Record<ExecutorDiagnosticSummary['nextAction'], { key: CopyKey; target: AgyEntryTarget; primary?: true }>> = {
  'agy-install': { key: 'localAgentsActionAgyInstall', target: { section: 'env', focus: 'install' }, primary: true },
  'agy-env-check': { key: 'localAgentsActionAgyEnv', target: { section: 'env', focus: 'check' } },
  'agy-path': { key: 'localAgentsActionAgyPath', target: { section: 'config', focus: 'agy-bin' } },
  'agy-add-account': { key: 'localAgentsActionAgyAddAccount', target: { section: 'accounts', focus: 'add-personal' }, primary: true },
  'agy-manage-accounts': { key: 'localAgentsActionAgyManageAccounts', target: { section: 'accounts', focus: 'accounts' } },
};

const DETAIL_KEYS: Partial<Record<ExecutorDetailKind, CopyKey>> = {
  'disabled-default': 'localAgentsDetailDisabledDefault',
  'disabled-user': 'localAgentsDetailDisabledUser',
  'disabled-agy-plugin': 'localAgentsDetailDisabledAgyPlugin',
  'checking-initial': 'localAgentsDetailChecking',
  'probe-endpoint-error': 'localAgentsDetailProbeError',
  unregistered: 'localAgentsDetailUnregistered',
  conflict: 'localAgentsDetailConflict',
  'agy-confinement-missing': 'localAgentsDetailAgyConfinement',
  'opencode-platform-unsupported': 'localAgentsDetailOpenCodePlatform',
  'opencode-confinement-error': 'localAgentsDetailOpenCodeConfinement',
  'agy-no-account': 'localAgentsDetailAgyNoAccount',
  'agy-accounts-blocked': 'localAgentsDetailAgyBlocked',
  'agy-signed-out': 'localAgentsDetailAgySignedOut',
  'agy-identity-unknown': 'localAgentsDetailAgyUnknown',
  'codex-signed-out': 'localAgentsDetailCodexSignedOut',
  'codex-identity-unknown': 'localAgentsDetailCodexUnknown',
  'generic-signed-out': 'localAgentsDetailGenericSignedOut',
  'generic-identity-unknown': 'localAgentsDetailGenericUnknown',
  'empty-catalog': 'localAgentsDetailEmptyCatalog',
  'quota-exhausted': 'localAgentsDetailQuotaExhausted',
  'quota-warning': 'localAgentsDetailQuotaWarning',
};

function rowStatusClass(summary: ExecutorDiagnosticSummary): string {
  if (summary.state === 'disabled') return 'dtr-local-row dtr-local-row-off';
  if (summary.state === 'ready' && summary.freshness !== 'failed' && summary.freshness !== 'expired') {
    return 'dtr-local-row dtr-local-row-ready';
  }
  if (summary.state === 'conflict' || summary.state === 'invalid-path' || summary.state === 'confinement-unavailable' || summary.state === 'quota-exhausted') {
    return 'dtr-local-row dtr-local-row-err';
  }
  if (summary.state !== 'checking' || summary.freshness === 'failed') {
    return 'dtr-local-row dtr-local-row-warn';
  }
  return 'dtr-local-row';
}

function freshnessPill(summary: ExecutorDiagnosticSummary, t: Translate): { label: string; cls: string } | null {
  if (!summary.savedEnabled || summary.state === 'disabled') return null;
  if (summary.freshness === 'refreshing') return { label: t('localAgentsFreshRefreshing'), cls: 'dtr-pill-muted' };
  if (summary.freshness === 'failed' && summary.state !== 'probe-failed') return { label: t('localAgentsFreshFailed'), cls: 'dtr-pill-warn' };
  if (summary.freshness === 'expired') return { label: t('localAgentsFreshExpired'), cls: 'dtr-pill-warn' };
  return null;
}

function formatAccountSummary(summary: ExecutorDiagnosticSummary, t: Translate): string | null {
  if (summary.id === 'agy') {
    const { total, usable, attention, preferredLabel } = summary.accountSummary;
    if (total > 0) {
      let line = t('localAgentsModeMultiAccount', { usable, total });
      if (attention > 0) line += t('localAgentsModeMultiAccountAttn', { count: attention });
      if (preferredLabel) line += t('localAgentsModePreferred', { label: preferredLabel });
      return line;
    }
    if (summary.state === 'disabled' || summary.state === 'checking' || summary.state === 'missing-executable' || summary.state === 'invalid-path') {
      return null;
    }
    return t('localAgentsModeNoAccount');
  }
  if (summary.state === 'disabled' || summary.state === 'checking') return null;
  if (summary.accountMode === 'passwordless') return t('localAgentsModePasswordless');
  if (summary.state === 'missing-executable' || summary.state === 'invalid-path' || summary.state === 'probe-failed' || summary.state === 'conflict') {
    return null;
  }
  switch (summary.accountMode) {
    case 'local-login': return t('localAgentsModeLocalLogin');
    case 'custom-provider': return t('localAgentsModeCustomProvider');
    case 'signed-out': return t('localAgentsModeSignedOut');
    case 'unknown': return t('localAgentsModeUnknown');
    default: return null;
  }
}

function formatDetailMessage(summary: ExecutorDiagnosticSummary, t: Translate): string | null {
  if (summary.detailKind === 'invalid-configured-path') {
    return t('localAgentsDetailInvalidPath', { path: summary.commandPath.configuredPath ?? '' });
  }
  if (summary.detailKind === 'missing-cli') {
    return t(summary.id === 'agy' ? 'localAgentsDetailAgyMissingCli' : 'localAgentsDetailMissingCli');
  }
  if (summary.detailKind === 'agy-all-accounts-disabled') {
    return t('localAgentsDetailAgyAllDisabled', { total: summary.accountSummary.total });
  }
  const key = DETAIL_KEYS[summary.detailKind];
  return key ? t(key) : null;
}

function formatAffectedBindingsText(
  summary: ExecutorDiagnosticSummary,
  draft: RoutingDraft,
  locale: 'en' | 'zh',
  t: Translate,
): string | null {
  const impactsUnavailable = !summary.draftEnabled
    || !summary.savedEnabled
    || (summary.state !== 'ready' && summary.state !== 'checking' && summary.state !== 'quota-warning');
  if (!impactsUnavailable || summary.affectedBindings.total === 0) return null;
  const labels: string[] = [];
  for (const groupId of summary.affectedBindings.scenarios) {
    labels.push(SCENARIO_GROUPS.find(g => g.id === groupId)?.[locale] ?? groupId);
  }
  for (const scope of summary.affectedBindings.exceptions) {
    const scopeLabel = draft.custom.find(c => c.id === scope)?.name
      || (isBuiltinId(scope) ? BUILTINS[scope][locale].name : undefined)
      || (scope === 'all' ? t('localAgentsScopeAll') : scope);
    labels.push(t('localAgentsBindingException', { scope: scopeLabel }));
  }
  return t('localAgentsBindingWarn', { bindings: labels.join(locale === 'zh' ? '、' : ', ') });
}

export interface AgyConsoleSlotOptions {
  onOpenDelegationSharedTools: () => void;
  pendingTarget: { seq: number; target: AgyEntryTarget } | undefined;
  onTargetHandled: (seq: number) => void;
  onDirtyChange: (dirty: boolean) => void;
  onAccountsChanged: () => void;
}

interface LocalAgentsPanelProps {
  t: Translate;
  locale: 'en' | 'zh';
  draft: RoutingDraft;
  savedAgents?: LocalAgentsConfig | undefined;
  savedRoutes?: RoutingDraft['scenarioRoutes'];
  disabled: boolean;
  instance: string;
  onChange: (next: LocalAgentsConfig) => void;
  view?: 'basics' | 'agents' | 'routing' | 'all';
  effortSlot?: React.ReactNode;
  onOpenRouting?: (() => void) | undefined;
  onNavigateSharedTools?: (() => void) | undefined;
  externalSharedFocusToken?: number | undefined;
  listenGlobalSharedFocus?: boolean | undefined;
  agyStatus?: StatusSnapshot | null | undefined;
  statusSnapshot?: LocalAgentStatusView | undefined;
  onOpenAgyTarget?: ((target: AgyEntryTarget) => void) | undefined;
  initialToolTab?: AgentToolTabId | undefined;
  onToolTabChange?: ((tab: AgentToolTabId) => void) | undefined;
  agyGuardRef?: React.MutableRefObject<AgyUnsavedGuard | null> | undefined;
  renderAgyConsole?: ((options: AgyConsoleSlotOptions) => React.ReactNode) | undefined;
}

export function LocalAgentsPanel({
  t,
  locale,
  draft,
  savedAgents,
  savedRoutes,
  disabled,
  instance,
  onChange,
  view = 'all',
  effortSlot,
  onOpenRouting,
  onNavigateSharedTools,
  externalSharedFocusToken = 0,
  listenGlobalSharedFocus = true,
  agyStatus,
  statusSnapshot,
  onOpenAgyTarget,
  initialToolTab,
  onToolTabChange,
  agyGuardRef,
  renderAgyConsole,
}: LocalAgentsPanelProps): React.ReactNode {
  const localCfg = React.useMemo(() => effectiveLocalAgentsConfig(draft.localAgents), [draft.localAgents]);
  const savedLocalCfg = React.useMemo(() => effectiveLocalAgentsConfig(savedAgents), [savedAgents]);
  const store = localStatusView(localDiscoveryKey(savedLocalCfg));
  const storeView = React.useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const { agents: rawStatuses, checkedAt, expiresAt, fresh, busy, error: probeError } = statusSnapshot ?? storeView;
  const { agents: statuses, store: loginStore, sameOrigin } = useMergedLocalStatuses(rawStatuses, savedLocalCfg.agents.opencode?.enabled === true);
  const sharedAgyStore = getSharedStatusStore();
  const subscribeAgyPassive = React.useCallback(
    (listener: () => void) => (agyStatus !== undefined ? () => {} : sharedAgyStore.subscribePassive(listener)),
    [agyStatus, sharedAgyStore],
  );
  const readAgyPassive = React.useCallback(() => sharedAgyStore.getSnapshot(), [sharedAgyStore]);
  const agySnapshotState = React.useSyncExternalStore(subscribeAgyPassive, readAgyPassive, readAgyPassive);
  const agySnapshot = agyStatus !== undefined ? agyStatus : agySnapshotState.status;
  const [timeoutText, setTimeoutText] = React.useState(String(localCfg.timeoutSeconds));
  const [sharedDirsText, setSharedDirsText] = React.useState(() => (localCfg.worktreeSharedDirs ?? []).join(', '));
  const [setupCommandText, setSetupCommandText] = React.useState(() => localCfg.worktreeSetupCommand ?? '');
  const [sharedFocusToken, setSharedFocusToken] = React.useState(0);
  const [expandedModels, setExpandedModels] = React.useState<Record<string, boolean>>({});
  const [managing, setManaging] = React.useState<string>();
  const [activeCodexLogin, setActiveCodexLogin] = React.useState<CodexActiveLogin | null>(null);
  const zh = locale === 'zh';
  const [advancedOpen, setAdvancedOpen] = React.useState(false);
  const pathInputRefs = React.useRef<Record<string, HTMLInputElement | null>>({});
  const [pendingPathFocusId, setPendingPathFocusId] = React.useState<string>();

  React.useEffect(() => {
    setTimeoutText(String(localCfg.timeoutSeconds));
  }, [localCfg.timeoutSeconds]);

  React.useEffect(() => {
    setSharedDirsText((localCfg.worktreeSharedDirs ?? []).join(', '));
  }, [localCfg.worktreeSharedDirs]);

  React.useEffect(() => {
    setSetupCommandText(localCfg.worktreeSetupCommand ?? '');
  }, [localCfg.worktreeSetupCommand]);

  React.useEffect(() => { void store.load(false); }, [store]);

  React.useEffect(() => {
    if (managing !== 'codex') {
      setActiveCodexLogin(null);
      return;
    }
    const controller = new AbortController();
    void codexActiveLogin(controller.signal)
      .then(active => { if (!controller.signal.aborted) setActiveCodexLogin(active); })
      .catch(() => { /* active status unavailable */ });
    return () => controller.abort();
  }, [managing]);

  const statusById = React.useMemo(
    () => new Map<LocalAgentId, LocalAgentStatus>((statuses ?? []).map(s => [s.id, s])),
    [statuses],
  );
  const agentIds = React.useMemo(
    () => orderedAgentTabIds([...new Set([...LOCAL_AGENT_IDS, ...Object.keys(localCfg.agents), ...statusById.keys()])]),
    [localCfg.agents, statusById],
  );
  const validTabIds = React.useMemo<AgentToolTabId[]>(
    () => [...agentIds, 'shared'],
    [agentIds],
  );
  const navState = React.useSyncExternalStore(
    workbenchNavigation.subscribe,
    workbenchNavigation.snapshot,
    workbenchNavigation.snapshot,
  );
  const hasAgentsView = view === 'agents' || view === 'all';
  const handlesGlobalSharedNav = hasAgentsView && (listenGlobalSharedFocus || !hasWorkbench());

  const [selectedTab, setSelectedTab] = React.useState<AgentToolTabId>(() => {
    if (handlesGlobalSharedNav && isPendingFocusRequest(navState.focusRequest, 'shared-tools')) {
      return 'shared';
    }
    if (externalSharedFocusToken > 0) return 'shared';
    if (initialToolTab && validTabIds.includes(initialToolTab)) return initialToolTab;
    return readStoredAgentsToolTab(validTabIds, validTabIds[0] ?? 'codex');
  });
  const activeToolTab: AgentToolTabId = validTabIds.includes(selectedTab) ? selectedTab : (validTabIds[0] ?? 'codex');
  const [agyDirty, setAgyDirty] = React.useState(false);
  const [pendingAgyTarget, setPendingAgyTarget] = React.useState<{ seq: number; target: AgyEntryTarget } | undefined>();
  const agyTargetSeqRef = React.useRef(0);
  const tabButtonRefs = React.useRef<Record<string, HTMLButtonElement | null>>({});
  const pendingTabFocusRef = React.useRef<AgentToolTabId | undefined>(undefined);
  const lastExternalSharedTokenRef = React.useRef(0);

  const commitToolTab = React.useCallback((nextId: AgentToolTabId, focusTab = false) => {
    writeStoredAgentsToolTab(nextId);
    setSelectedTab(nextId);
    setManaging(current => current === nextId ? current : undefined);
    setAdvancedOpen(false);
    onToolTabChange?.(nextId);
    if (nextId !== 'agy') setAgyDirty(false);
    if (nextId !== 'shared') setSharedFocusToken(0);
    if (focusTab) pendingTabFocusRef.current = nextId;
  }, [onToolTabChange]);

  const requestSelectToolTab = React.useCallback((nextId: AgentToolTabId, options: { focusTab?: boolean; onCommitted?: () => void } = {}) => {
    const run = () => {
      commitToolTab(nextId, nextId !== activeToolTab && options.focusTab);
      options.onCommitted?.();
    };
    if (nextId !== activeToolTab && activeToolTab === 'agy' && agyGuardRef?.current) {
      agyGuardRef.current.requestLeave(run);
      return;
    }
    run();
  }, [activeToolTab, agyGuardRef, commitToolTab]);

  React.useLayoutEffect(() => {
    if (!pendingTabFocusRef.current) return;
    const id = pendingTabFocusRef.current;
    pendingTabFocusRef.current = undefined;
    tabButtonRefs.current[id]?.focus();
  }, [activeToolTab]);

  React.useLayoutEffect(() => {
    if (!advancedOpen || !pendingPathFocusId) return;
    if (activeToolTab !== pendingPathFocusId && validTabIds.includes(pendingPathFocusId)) return;
    const el = pathInputRefs.current[pendingPathFocusId];
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: 'center' });
    setPendingPathFocusId(undefined);
  }, [activeToolTab, advancedOpen, pendingPathFocusId, validTabIds]);

  const handleOpenAgyTarget = React.useCallback((target: AgyEntryTarget) => {
    const seq = ++agyTargetSeqRef.current;
    setManaging('agy');
    setPendingAgyTarget({ seq, target });
    if (activeToolTab !== 'agy') {
      commitToolTab('agy');
    }
    onOpenAgyTarget?.(target);
  }, [activeToolTab, commitToolTab, onOpenAgyTarget]);

  const handleAgyTargetHandled = React.useCallback((seq: number) => {
    setPendingAgyTarget(prev => (prev && prev.seq <= seq ? undefined : prev));
  }, []);

  function focusAgentCommandInput(id: string) {
    if (id === 'agy') {
      handleOpenAgyTarget({ section: 'config', focus: 'agy-bin' });
      return;
    }
    requestSelectToolTab(id, {
      onCommitted: () => {
        setPendingPathFocusId(id);
        setAdvancedOpen(true);
      },
    });
  }

  const hasUnsavedHostChanges = React.useMemo(
    () => !sameHostCapabilitiesConfig(savedLocalCfg.hostCapabilities, localCfg.hostCapabilities),
    [savedLocalCfg.hostCapabilities, localCfg.hostCapabilities],
  );
  const sharedToolsAgents = React.useMemo(
    () => listSharedToolsAgentStatuses(savedLocalCfg, statuses, {
      draftLocalCfg: localCfg,
      probeBusy: busy,
      ...(probeError ? { probeError } : {}),
      ...(checkedAt !== undefined ? { checkedAt } : {}),
    }),
    [savedLocalCfg, localCfg, statuses, busy, probeError, checkedAt],
  );
  const sharedToolsById = React.useMemo(
    () => new Map(sharedToolsAgents.map(view => [view.id, view])),
    [sharedToolsAgents],
  );
  const savedSummary = sharedToolsSummary(effectiveHostCapabilitiesConfig(savedLocalCfg.hostCapabilities), t);
  const jumpToSharedTools = React.useCallback(() => {
    if (onNavigateSharedTools) {
      onNavigateSharedTools();
    } else if (view === 'basics') {
      openSharedToolsSettings();
    } else {
      requestSelectToolTab('shared', {
        onCommitted: () => setSharedFocusToken(value => value + 1),
      });
    }
  }, [onNavigateSharedTools, requestSelectToolTab, view]);

  const jumpDirectlyToSharedToolsTab = React.useCallback(() => {
    requestSelectToolTab('shared', {
      onCommitted: () => setSharedFocusToken(value => value + 1),
    });
  }, [requestSelectToolTab]);

  React.useEffect(() => {
    if (!hasAgentsView) return;
    if (externalSharedFocusToken <= lastExternalSharedTokenRef.current) return;
    lastExternalSharedTokenRef.current = externalSharedFocusToken;
    jumpDirectlyToSharedToolsTab();
  }, [hasAgentsView, externalSharedFocusToken, jumpDirectlyToSharedToolsTab]);

  // Consume the shortcut before the child focus effect, even on initial mount.
  React.useLayoutEffect(() => {
    if (!handlesGlobalSharedNav) return;
    const req = navState.focusRequest;
    if (!isPendingFocusRequest(req, 'shared-tools')) return;
    acknowledgeFocusRequest(req.seq);
    jumpDirectlyToSharedToolsTab();
  }, [handlesGlobalSharedNav, navState.activeTab, navState.focusRequest, jumpDirectlyToSharedToolsTab]);

  const entryFor = (id: string): LocalAgentEntryConfig => localCfg.agents[id] ?? { enabled: localAgentEnabled(localCfg, id, statusById.get(id)?.manifest) };

  const update = (patch: Partial<LocalAgentsConfig>) => {
    onChange({ ...localCfg, ...patch });
  };

  const writePolicy = localCfg.writePolicy;

  const setWritePolicy = (next: LocalAgentWritePolicy) => {
    if (next !== writePolicy) update({ writePolicy: next });
  };

  const radioKeys = <T extends string,>(event: React.KeyboardEvent<HTMLDivElement>, options: readonly T[], current: T, choose: (value: T) => void) => {
    const direction = getComputedStyle(event.currentTarget).direction;
    const step = event.key === 'ArrowDown' || event.key === (direction === 'rtl' ? 'ArrowLeft' : 'ArrowRight') ? 1
      : event.key === 'ArrowUp' || event.key === (direction === 'rtl' ? 'ArrowRight' : 'ArrowLeft') ? -1 : 0;
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1
      : step ? (options.indexOf(current) + step + options.length) % options.length : -1;
    if (index < 0) return;
    event.preventDefault();
    choose(options[index]!);
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]')[index]?.focus();
  };

  const updateAgent = (id: LocalAgentId, entry: LocalAgentsConfig['agents'][string]) => {
    const agents = { ...localCfg.agents, [id]: entry };
    // Restore inheritance for adapters supplied only by discovery.
    if (!savedLocalCfg.agents[id] && !entry.command && entry.fastMode === undefined && entry.autoParticipate === undefined &&
        entry.enabled === localAgentEnabled(savedLocalCfg, id, statusById.get(id)?.manifest)) delete agents[id];
    update({ agents });
  };

  const toggleAgent = (id: LocalAgentId) => {
    const entry = entryFor(id);
    const next = { ...entry, enabled: !entry.enabled };
    if (id === 'opencode') delete next.autoParticipate;
    updateAgent(id, next);
  };

  const setAgentCommand = (id: LocalAgentId, value: string) => {
    const { command: _previous, ...entry } = entryFor(id);
    updateAgent(id, value.trim() ? { ...entry, command: value.trim() } : entry);
  };

  function bindingLabels(id: string, accountId: string) {
    return affectedRules(id, accountId, savedRoutes, draft.scenarioRoutes).map(key =>
      SCENARIO_GROUPS.find(g => g.id === key)?.[locale] ?? draft.custom.find(c => c.id === key)?.name ??
      (isBuiltinId(key) ? BUILTINS[key][locale].name : key === '*' ? t('routeGlobal') : key));
  }

  const summariesById = new Map<LocalAgentId, ReturnType<typeof deriveExecutorDiagnostics>>();
  for (const id of agentIds) {
    const status = statusById.get(id);
    summariesById.set(id, deriveExecutorDiagnostics({
      id,
      savedConfig: savedLocalCfg,
      draftConfig: localCfg,
      ...(draft.scenarioRoutes ? { scenarioRoutes: draft.scenarioRoutes } : {}),
      ...(status ? { status } : {}),
      agySnapshot,
      probeMeta: {
        busy,
        ...(probeError ? { error: probeError } : {}),
        ...(checkedAt !== undefined ? { checkedAt } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(fresh !== undefined ? { fresh } : {}),
        statusesLoaded: statuses !== undefined,
      },
    }));
  }

  function writePermissions() {
    const mode = executionLabel(writePolicy, t);
    return <div className="dtr-write-permissions" role="group" aria-label={t('writeAgents')}>
      {LOCAL_AGENT_IDS.map(id => {
        const entry = entryFor(id);
        const summary = summariesById.get(id)!;
        const status = summary.freshness === 'live' && !summary.hasDraftEnableChange && !summary.commandPath.hasDraftPathChange
          ? statusById.get(id) : undefined;
        const pending = writePolicy !== savedLocalCfg.writePolicy || summary.hasDraftEnableChange || summary.commandPath.hasDraftPathChange;
        const readiness = !status ? t('localAgentsUnconfirmed') : t(STATE_PILLS[summary.state].key);
        const hint = entry.enabled ? t('writeFollows', {mode}) : t('localAgentsStatusDisabled');
        return <div key={id} className="dtr-write-row" data-write-agent={id}>
          <strong>{deriveAgentTabTitle(id, status, t)}</strong>
          <div className="dtr-write-options">
            <span role="status" className={pending ? 'dtr-text-warn' : 'dtr-muted'}>
              {!entry.enabled && !pending ? hint : t(pending ? 'writeAfterSave' : 'writeCurrent', {hint})}
            </span>
            {entry.enabled && <span className="dtr-muted">{t('writeReadiness', {readiness})}</span>}
          </div>
        </div>;
      })}
      <div className="dtr-muted">{t('writeSessionLimit')}</div>
    </div>;
  }

  return <div className="dtr-local-pane">
    {probeError && <p className="dtr-muted dtr-warning" role="status">{t('localAgentsProbeUnavailable', { error: /^HTTP [0-9]{3}$/.test(probeError) ? probeError : t('localAgentsUnconfirmed') })}</p>}

    {(view === 'basics' || view === 'all') && <>
      <fieldset disabled={disabled}>
      {/* 1b. File write policy: read-only / isolated worktree / direct workspace write */}
      <section className="dtr-section" aria-labelledby={`${instance}-local-write-policy`}>
        <h3 id={`${instance}-local-write-policy`}>{t('localAgentsWritePolicyLabel')}</h3>
        <div role="radiogroup" aria-labelledby={`${instance}-local-write-policy`} className="dtr-local-write-grid" onKeyDown={e => radioKeys(e, ['worktree', 'read-only', 'workspace-write'] as const, writePolicy, setWritePolicy)}>
          {([
            { id: 'worktree', title: t('localAgentsWritePolicyWorktree'), note: t('localAgentsWritePolicyWorktreeHint') },
            { id: 'read-only', title: t('localAgentsWritePolicyReadOnly'), note: t('localAgentsWritePolicyReadOnlyHint') },
            { id: 'workspace-write', title: t('localAgentsWritePolicyDirect'), note: t('localAgentsWritePolicyDirectHint') },
          ] as const).map(opt => {
            const active = writePolicy === opt.id;
            return <button key={opt.id} type="button" role="radio" aria-checked={active} tabIndex={active ? 0 : -1} className="dtr-mode"
              onClick={() => setWritePolicy(opt.id)}>
              <span className="dtr-mode-title">{opt.title}</span>
              {active && <span className="dtr-mode-check"><Icon name="check" /></span>}
              <span className="dtr-mode-copy">{opt.note}</span>
            </button>;
          })}
        </div>
        {writePermissions()}
      </section>

      {effortSlot}

      <section className="dtr-section" aria-labelledby={`${instance}-wt-automation`}>
        <div className="dtr-section-head">
          <h3 id={`${instance}-wt-automation`}>{t('wtAutomationTitle')}</h3>
          <p className="dtr-muted">{t('wtAutomationHint')}</p>
        </div>
        <div className="dtr-card dtr-wt-automation-card">
          <ManualCleanupSetting t={t} disabled={disabled}/>
          <label className="dtr-toggle-row">
            {t('worktreeSyncUncommitted')}
            <input type="checkbox" role="switch" checked={localCfg.worktreeSyncUncommitted === true} disabled={disabled}
              onChange={event => onChange({ ...localCfg, worktreeSyncUncommitted: event.currentTarget.checked })}/>
          </label>
        </div>
      </section>
      </fieldset>
      <section className="dtr-section dtr-local-shared-entry" aria-labelledby={`${instance}-basics-shared-tools`}>
        <div className="dtr-local-shared-entry-copy">
          <div className="dtr-inline">
            <h3 id={`${instance}-basics-shared-tools`}>{t('hostQuickEntryTitle')}</h3>
            <span className={savedSummary.className}>
              {savedSummary.text}
            </span>
            {hasUnsavedHostChanges && (
              <span className="dtr-pill dtr-pill-warn">{t('hostCapabilitiesDraftBadge')}</span>
            )}
          </div>
          <p className="dtr-muted">{t('hostQuickEntryDesc')}</p>
        </div>
        <button
          type="button"
          className="dtr-local-shared-entry-btn"
          aria-label={t('hostQuickEntryActionAria')}
          onClick={jumpToSharedTools}
        >
          {t('hostQuickEntryAction')}
        </button>
      </section>
    </>}

    {/* Local agents & shared tools tabs */}
    {hasAgentsView && (() => {
      const tabItems: AgentToolTabItem[] = [
        ...agentIds.map(id => {
          const status = statusById.get(id);
          const summary = summariesById.get(id)!;
          const tabMeta = deriveExecutorTabSummary(summary, t, { agyBridgeDirty: id === 'agy' && agyDirty });
          return {
            id,
            kind: 'agent' as const,
            title: deriveAgentTabTitle(id, status, t),
            statusText: tabMeta.statusText,
            tone: tabMeta.tone,
            dirty: tabMeta.dirty || entryFor(id).fastMode !== savedLocalCfg.agents[id]?.fastMode,
            summary,
          };
        }),
        (() => {
          const sharedMeta = deriveSharedToolsTabSummary(
            effectiveHostCapabilitiesConfig(savedLocalCfg.hostCapabilities),
            hasUnsavedHostChanges,
            t,
          );
          return {
            id: 'shared' as const,
            kind: 'shared' as const,
            title: t('hostTabSharedTools'),
            statusText: sharedMeta.statusText,
            tone: sharedMeta.tone,
            dirty: sharedMeta.dirty,
          };
        })(),
      ];

      const renderSelectedAgent = (id: LocalAgentId) => {
        const entry = entryFor(id);
        const status = statusById.get(id);
        const effectiveFast = entry.fastMode ?? (status?.defaultServiceTier === 'priority');
        const summary = summariesById.get(id);
        if (!summary) return null;
        const diagnosticAction = AGY_ACTIONS[summary.nextAction];
        const agyAction = renderAgyConsole && diagnosticAction?.target.section === 'accounts' ? undefined : diagnosticAction;
        const badgeDef = STATE_PILLS[summary.state];
        const freshBadge = freshnessPill(summary, t);
        const hasDraftChange = summary.hasDraftEnableChange || summary.commandPath.hasDraftPathChange ||
          entry.fastMode !== savedLocalCfg.agents[id]?.fastMode;
        const agentLabel = formatSharedToolsAgentLabel(id, status);
        const managed = id === 'codex' || id === 'opencode';
        const namedCount = id === 'codex' && status?.accounts?.filter(isNamed).length;
        const readyChannel = summary.state === 'ready' || summary.state === 'quota-warning'
          ? codexReadyChannel(status) : undefined;
        const hasAccounts = managed || (id === 'agy' && !!renderAgyConsole);
        const nativeProviders = [...new Set(summary.models.filter(nativeLoginModel).map(m => m.id.split('/', 1)[0]!).filter(Boolean))];
        const accountText = id === 'opencode' && nativeProviders.length
          ? t('localAgentsModeNative', { providers: nativeProviders.join(zh ? '、' : ', ') })
          : readyChannel === 'local'
            ? (zh ? '沿用本机 CLI 登录，无需再添加' : 'Using your CLI sign-in. No additional account needed.')
            : readyChannel === 'managed'
              ? (zh ? '受管账号可用' : 'Managed account available')
              : formatAccountSummary(summary, t);
        const offerLogin = id === 'codex' && !!status?.command &&
          (summary.state === 'signed-out' || summary.state === 'identity-unknown');
        const offerAgyLogin = id === 'agy' && summary.nextAction === 'agy-add-account';
        const accountsOpen = managing === id;
        const accountsId = instance + '-' + id + '-accounts';
        const closeAccounts = () => {
          const close = () => {
            setManaging(undefined);
            if (id === 'agy') setAgyDirty(false);
            document.getElementById(accountsId + '-toggle')?.focus();
          };
          if (id === 'agy' && agyGuardRef?.current) agyGuardRef.current.requestLeave(close);
          else close();
        };
        const detailText = isOpenCodeCode(summary.code) ? openCodeMessage(summary.code, zh)
          : formatDetailMessage(summary, t);
        const bindingText = formatAffectedBindingsText(summary, draft, locale, t);
        const sharedView = sharedToolsById.get(id) ?? deriveAgentSharedToolsStatus({
          id,
          enabled: summary.savedEnabled,
          draftEnabled: summary.draftEnabled,
          ...(status ? { status } : {}),
          ...(savedLocalCfg.hostCapabilities ? { hostCapabilities: savedLocalCfg.hostCapabilities } : {}),
          ...(localCfg.hostCapabilities ? { draftHostCapabilities: localCfg.hostCapabilities } : {}),
          probeBusy: busy,
          ...(probeError ? { probeError } : {}),
          ...(checkedAt !== undefined ? { checkedAt } : {}),
          statusesLoaded: statuses !== undefined,
        });
        const capText = id === 'opencode' ? '' : summary.manifest
          ? [
              summary.manifest.supportsStrictReadOnly && t('octopusStrictCapability'),
              summary.manifest.supportsWorktreeConfinement && executionLabel('worktree', t),
              summary.manifest.supportsNativeResume && t('octopusResumeCapability'),
              summary.manifest.supportsLiveSteer && t('octopusLiveSteer'),
            ].filter(Boolean).join(' · ')
          : '';

        const sharedRow = (
          <div className="dtr-local-shared-row" data-shared-state={sharedView.state}>
            <div className="dtr-local-shared-summary">
              <span className="dtr-muted">{t('hostCardSharedLabel')}</span>
              <span className={sharedToolsBadgeClass(sharedView)}>{formatAgentSharedToolsBadge(sharedView, t)}</span>
              {sharedView.hasDraftChange && <span className="dtr-pill dtr-pill-warn">{t('hostCapabilitiesDraftBadge')}</span>}
            </div>
            <button type="button" className="dtr-link dtr-local-shared-link"
              aria-label={t('hostCardManageSharedAria', { agent: agentLabel })}
              onClick={jumpDirectlyToSharedToolsTab}>
              {t('hostCardManageShared')}
            </button>
          </div>
        );

        const headRow = (
          <div className="dtr-local-card-head">
            <div className="dtr-local-card-title">
              <h4>{agentLabel}</h4>
              <span className={`dtr-pill ${badgeDef.cls}`}>{t(badgeDef.key)}</span>
              {summary.version && <span className="dtr-muted">v{summary.version}</span>}
              {freshBadge && <span className={`dtr-pill ${freshBadge.cls}`}>{freshBadge.label}</span>}
              {hasDraftChange && <span className="dtr-pill dtr-pill-warn">{t('localAgentsDraftPending')}</span>}
              {summary.quota && summary.quota.status !== 'exhausted' && summary.manifest?.quotaGranularity !== 'none' && (() => {
                const q = summary.quota;
                const cls = q.status === 'warning' ? 'dtr-pill-warn' : 'dtr-pill-success';
                if (q.tightestUsedPercent === undefined) return null;
                const label = (q.creditsBalance && /^[0-9.]+$/.test(q.creditsBalance) && (q.ordinaryUsageAllowed === false || (q.tightestUsedPercent) >= 100))
                    ? t('localAgentsQuotaCredits', { credits: q.creditsBalance })
                    : q.status === 'warning'
                      ? t('localAgentsQuotaWarn', { used: q.tightestUsedPercent })
                      : t('localAgentsQuotaOk', { used: q.tightestUsedPercent });
                const titleLines = q.windows.map(w => `${w.group ? `${w.group} · ` : ''}${w.label}: ${w.usedPercent}% used (${w.remainingPercent}% left)${w.resetsAt ? ` · resets ${new Date(w.resetsAt).toLocaleString()}` : ''}`);
                return <span className={`dtr-pill ${cls}`} title={titleLines.join('\n') || label}>{label}</span>;
              })()}
            </div>
            <button type="button" role="switch" aria-checked={entry.enabled}
              aria-label={t('localAgentsEnableToggle', { agent: agentLabel })}
              className="dtr-switch dtr-switch-sm" disabled={disabled}
              onClick={() => toggleAgent(id)} />
          </div>
        );

        const modelsDisclosure = id !== 'opencode' && expandedModels[id] && summary.modelCount > 0 && (
          <div id={`${instance}-${id}-models`} className="dtr-local-models-list">
            {capText && <div className="dtr-muted">{capText}</div>}
            {summary.models.map(m => m.label).join(' · ')}
          </div>
        );

        const overrideAlert = id === 'agy' && entry.command && summary.commandPath.ineffectiveOverride && (
          <div className="dtr-local-row-alert" role="status">
            <span>{t('localAgentsAgyOverrideWarn', { path: summary.commandPath.ineffectiveOverride })}</span>
            <div className="dtr-local-row-actions">
              <button type="button" disabled={disabled} onClick={() => setAgentCommand('agy', '')}>
                {t('localAgentsAgyOverrideClear')}
              </button>
            </div>
          </div>
        );

        const agyBin = summary.commandPath.configuredPath ?? summary.commandPath.detectedPath;
        return <div className="dtr-local-list">
          <article key={id} className={rowStatusClass(summary)} data-agent-id={id} data-agent-state={summary.state}>
            {headRow}

            {(hasAccounts || accountText || summary.modelCount > 0 || capText) && (
              <div className="dtr-local-row-summary">
                {accountText && <span>{accountText}</span>}
                {!!namedCount && readyChannel !== 'managed' && <span>{zh ? '受管账号' : 'Managed accounts'} · {namedCount}</span>}
                {hasAccounts && <button type="button" data-account-toggle={id} className={(offerLogin || offerAgyLogin) && !accountsOpen ? 'dtr-primary' : 'dtr-link'} aria-expanded={accountsOpen}
                  id={accountsId + '-toggle'} aria-controls={accountsOpen ? accountsId : undefined}
                  onClick={accountsOpen ? closeAccounts : () => {
                    if (offerAgyLogin && diagnosticAction) handleOpenAgyTarget(diagnosticAction.target);
                    else setManaging(id);
                  }}>
                  {id === 'opencode' ? t(accountsOpen ? 'agentCloseProviders' : 'agentViewProviders')
                    : accountsOpen ? t('agentClose')
                    : offerAgyLogin ? t('localAgentsActionAgyAddAccount')
                    : offerLogin ? (zh ? '添加 Codex 账号' : 'Add Codex account') : t('agentManage')}
                </button>}
                {id !== 'opencode' && summary.modelCount > 0 && (
                  <>
                    <span>{status?.available === false
                      ? (zh ? '目录模型' : 'Catalog only') + ' · ' + summary.modelCount
                      : t('localAgentsModelsCount', { count: summary.modelCount })}</span>
                    <button
                      type="button"
                      className="dtr-link"
                      aria-expanded={Boolean(expandedModels[id])}
                      aria-controls={expandedModels[id] ? `${instance}-${id}-models` : undefined}
                      onClick={() => setExpandedModels(prev => ({ ...prev, [id]: !prev[id] }))}
                    >
                      {t(expandedModels[id] ? 'localAgentsHideModels' : 'localAgentsShowModels')}
                    </button>
                  </>
                )}
                {summary.modelCount === 0 && capText && <span>{capText}</span>}
              </div>
            )}

            {id === 'opencode' && entry.enabled && !accountsOpen && <span className="dtr-muted">
              {zh ? '保存后可直接使用 OpenCode 已登录的模型。任务可能消耗订阅额度或产生费用。'
                : 'After saving, tasks can use your signed-in OpenCode models and may consume subscription quota or incur charges.'}
            </span>}
            {modelsDisclosure}
            {id === 'opencode' && (accountsOpen || summary.state === 'ready') &&
              summary.freshness !== 'checking' && summary.freshness !== 'refreshing' &&
              <ControlledModels t={t} onOpenRouting={onOpenRouting}
                status={summary.savedEnabled && summary.freshness === 'live' && !hasDraftChange &&
                  (expiresAt === undefined || expiresAt > Date.now()) ? status : undefined}/>}

            {hasAccounts && accountsOpen && <div id={accountsId} className="dtr-agent-accounts" onKeyDown={event => {
              if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing && id !== 'agy') {
                event.stopPropagation();
                closeAccounts();
              }
            }}>
              {id === 'opencode' && <OpenCodeProviders key={localDiscoveryKey(savedLocalCfg)} zh={zh} disabled={disabled}
                savedEnabled={summary.savedEnabled && !summary.hasDraftEnableChange && !summary.commandPath.hasDraftPathChange}
                statusModels={status?.models}
                refresh={() => void store.refreshAfterChange()}/>}
              {id === 'codex' ? (() => {
                const codexIsolated = (savedLocalCfg.codexSessionStorage ?? 'isolated') === 'isolated';
                const refreshCodex = () => store.refreshAfterChange('codex');
                return <>
                  {codexIsolated && (
                    <CodexIsolatedAuth
                      key={'iso-' + localDiscoveryKey(savedLocalCfg)}
                      zh={zh}
                      disabled={disabled}
                      savedEnabled={summary.savedEnabled}
                      hasCommand={!!status?.command}
                      activeLogin={activeCodexLogin}
                      onActiveChange={setActiveCodexLogin}
                      refreshing={busy}
                      refresh={refreshCodex}
                    />
                  )}
                  <ManagedAccounts
                    key={localDiscoveryKey(savedLocalCfg)}
                    agent={id}
                    zh={zh}
                    disabled={disabled}
                    initialAdd={!codexIsolated && offerLogin}
                    activeCodexLogin={activeCodexLogin}
                    onCodexActiveChange={setActiveCodexLogin}
                    status={status}
                    live={summary.freshness === 'live'}
                    expiresAt={expiresAt}
                    savedEnabled={summary.savedEnabled}
                    bindings={accountId => bindingLabels(id, accountId)}
                    refresh={() => void refreshCodex()}
                  />
                </>;
              })()
                : id === 'agy' && renderAgyConsole?.({
                  // The embedded console already checked its draft before handing off navigation.
                  onOpenDelegationSharedTools: () => {
                    commitToolTab('shared');
                    setSharedFocusToken(value => value + 1);
                  },
                  pendingTarget: pendingAgyTarget,
                  onTargetHandled: handleAgyTargetHandled,
                  onDirtyChange: setAgyDirty,
                  onAccountsChanged: () => {
                    void store.refreshAfterChange('agy');
                  },
                })}
            </div>}

            {(detailText || bindingText || agyAction || (summary.nextAction === 'enable-agent' && summary.draftEnabled)) && (
              <div className="dtr-local-row-detail">
                <div className="dtr-local-row-copy">
                  {detailText && <span>{detailText}</span>}
                  {summary.nextAction === 'terminal-install' && id === 'codex' && (
                    <span className="dtr-muted">{t('localAgentsHintCodexInstall')}</span>
                  )}
                  {summary.nextAction === 'codex-login' && summary.state === 'identity-unknown' && (
                    <span className="dtr-muted">{t('localAgentsHintCodexAuth')}</span>
                  )}
                  {bindingText && <span className="dtr-text-warn">{bindingText}</span>}
                </div>
                <div className="dtr-local-row-actions">
                  {summary.nextAction === 'enable-agent' && summary.draftEnabled &&
                    <span>{t('localAgentsActionSaveDraft')}</span>}
                  {agyAction && (renderAgyConsole || onOpenAgyTarget) && (
                    <button type="button" className={agyAction.primary ? 'dtr-primary' : summary.state === 'ready' ? 'dtr-link' : undefined}
                      onClick={() => handleOpenAgyTarget(agyAction.target)}>
                      {t(agyAction.key)}
                    </button>
                  )}
                  {(summary.nextAction === 'edit-command-path' || summary.nextAction === 'terminal-install') && (
                    <button type="button" disabled={disabled} onClick={() => focusAgentCommandInput(id)}>
                      {t('localAgentsActionFixPath')}
                    </button>
                  )}
                </div>
              </div>
            )}

            {overrideAlert}
            {sharedRow}
            <details className="dtr-agent-advanced" open={advancedOpen}
              onToggle={event => setAdvancedOpen(event.currentTarget.open)}>
              <summary>{t('agentAdvanced', {agent: deriveAgentTabTitle(id, status, t)})}</summary>
              <div className="dtr-stack">
                {id === 'agy' ? <div className="dtr-local-path-readonly">
                  <div className="dtr-local-row-copy">
                    <strong>{t('localAgentsPathOwnerAgy', { path: agyBin || t('localAgentsPathAuto') })}</strong>
                    <span className="dtr-muted">{t('localAgentsAgyPathHint')}</span>
                  </div>
                  {(renderAgyConsole || onOpenAgyTarget) && <button type="button"
                    onClick={() => handleOpenAgyTarget({ section: 'config', focus: 'agy-bin' })}>
                    {t('localAgentsActionAgyPath')}
                  </button>}
                </div> : <label className="dtr-field">
                  {t('localAgentsCommandPath', { agent: agentLabel })}
                  <input ref={el => { pathInputRefs.current[id] = el; }} type="text" disabled={disabled}
                    value={entry.command ?? ''}
                    placeholder={status?.command ? t('localAgentsCommandAuto', { detected:status.command }) : t('localAgentsCommandAutoNone')}
                    onChange={event => setAgentCommand(id, event.currentTarget.value)} />
                </label>}
                {id === 'codex' && (
                  <div className="dtr-local-card-head">
                    <div className="dtr-stack">
                      <strong id={instance + '-fast-mode'}>{t('localAgentsFastMode')}</strong>
                      <span className="dtr-muted">{t('localAgentsFastModeSpeed')}</span>
                      {status && <span className="dtr-muted">{t('localAgentsPriorityModels', {
                        count: status.models.filter(model => model.serviceTiers?.includes('priority')).length,
                      })}</span>}
                    </div>
                    <button type="button" role="switch" aria-labelledby={`${instance}-fast-mode`}
                      aria-checked={effectiveFast} disabled={disabled} className="dtr-switch dtr-switch-sm"
                      onClick={() => {
                        const { fastMode: _, ...inherited } = entry;
                        const fastMode = !effectiveFast;
                        const reset = savedLocalCfg.agents.codex.fastMode === undefined && fastMode === (status?.defaultServiceTier === 'priority');
                        updateAgent(id, reset ? inherited : { ...entry, fastMode });
                      }} />
                  </div>
                )}
              </div>
            </details>
          </article>
        </div>;
      };

      return <section className="dtr-section dtr-agents-shell" data-octopus-agents-panel="true" aria-label={t('localAgentsTabsAria')}>
        <div className="dtr-local-cards-head">
          <div className="dtr-inline">
            {checkedAt !== undefined && (
              <small className="dtr-muted">{t('localAgentsCheckedAt', { time: new Date(checkedAt).toLocaleString(locale) })}</small>
            )}
          </div>
          <button type="button" disabled={busy} onClick={() => {
            void store.load(true);
            if (sameOrigin && savedLocalCfg.agents.opencode?.enabled) void loginStore.refresh();
          }}>
            {busy ? t(statuses ? 'localAgentsUpdating' : 'localAgentsRefreshing') : t('localAgentsRefresh')}
          </button>
        </div>

        <div
          role="tablist"
          aria-label={t('localAgentsTabsAria')}
          className="dtr-agent-tabs"
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            const rtl = typeof getComputedStyle === 'function'
              && getComputedStyle(event.currentTarget).direction === 'rtl';
            const nextId = resolveNextTabKey(event.key, validTabIds, activeToolTab, rtl);
            if (!nextId) return;
            event.preventDefault();
            requestSelectToolTab(nextId, { focusTab: true });
          }}
        >
          {tabItems.map(tab => {
            const selected = activeToolTab === tab.id;
            return <button
              key={tab.id}
              ref={el => { tabButtonRefs.current[tab.id] = el; }}
              id={`${instance}-agent-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={`${instance}-agent-tabpanel`}
              aria-label={`${tab.title} — ${tab.statusText}${tab.dirty ? ` (${t('localAgentsTabDraftShort')})` : ''}`}
              tabIndex={selected ? 0 : -1}
              data-agent-tab={tab.id}
              data-tab-tone={tab.tone}
              className={`dtr-agent-tab${selected ? ' dtr-agent-tab-active' : ''}`}
              onClick={() => requestSelectToolTab(tab.id)}
            >
              <span className="dtr-agent-tab-head">
                <span className="dtr-agent-tab-dot" data-tone={tab.tone} aria-hidden="true" />
                <span className="dtr-agent-tab-name">{tab.title}</span>
                {tab.dirty && <span className="dtr-agent-tab-dirty" title={t('localAgentsTabDraftShort')} aria-hidden="true" />}
              </span>
              <span className="dtr-agent-tab-status" title={tab.statusText}>{tab.statusText}</span>
            </button>;
          })}
        </div>

        <div
          role="tabpanel"
          id={`${instance}-agent-tabpanel`}
          aria-labelledby={`${instance}-agent-tab-${activeToolTab}`}
          className="dtr-agent-tabpanel"
        >
          {activeToolTab === 'shared' ? (
            <HostCapabilitiesSection config={localCfg.hostCapabilities} disabled={disabled} t={t} locale={locale}
              agents={sharedToolsAgents} focusToken={sharedFocusToken}
              hasUnsavedChanges={hasUnsavedHostChanges}
              listenGlobalFocus={listenGlobalSharedFocus}
              onChange={hostCapabilities => update({ hostCapabilities })} />
          ) : renderSelectedAgent(activeToolTab)}
        </div>
      </section>;
    })()}

    {hasAgentsView && <>
    <section className="dtr-section dtr-session-storage" aria-labelledby={instance + '-storage'}>
      <div className="dtr-section-head">
        <h3 id={instance + '-storage'}>{t('sessionStorageHeading')}</h3>
        <p>{t('sessionStorageHint')}</p>
      </div>
      <div className="dtr-card">
        {(['codexSessionStorage', 'opencodeSessionStorage'] as const).map(key => {
          const codex = key === 'codexSessionStorage';
          const label = t(codex ? 'sessionCodexStorage' : 'sessionOpenCodeStorage');
          const id = instance + '-' + key;
          const isolated = (localCfg[key] ?? 'isolated') === 'isolated';
          return <div className="dtr-storage-row" key={key}>
            <label htmlFor={id}>{label}</label>
            <OctopusSelect id={id} aria-label={label} aria-describedby={id + '-hint'} searchable={false}
              disabled={disabled} value={localCfg[key] ?? 'isolated'} onChange={mode => {
                if (mode === 'shared' || mode === 'isolated') update({ [key]: mode });
              }}
              options={[
                { value: 'isolated', label: t('sessionStorageIsolated') },
                { value: 'shared', label: t('sessionStorageShared') },
              ]}/>
            <p id={id + '-hint'} aria-live="polite">{codex
              ? t(isolated ? 'sessionCodexIsolatedHint' : 'sessionCodexSharedHint')
              : t(isolated ? 'sessionOpenCodeIsolatedHint' : 'sessionOpenCodeSharedHint')}
              {codex && <span>{t('sessionCodexManagedHint')}</span>}</p>
          </div>;
        })}
        {([
          { key: 'codexInheritHostConfig', label: 'sessionInheritCodex', hint: 'sessionInheritCodexHint' },
          { key: 'agyInheritHostConfig', label: 'sessionInheritAgy', hint: 'sessionInheritAgyHint' },
          { key: 'opencodeInheritHostConfig', label: 'sessionInheritOpenCode', hint: 'sessionInheritOpenCodeHint' },
        ] as const).map(item => {
          const switchId = instance + '-' + item.key;
          return <div className="dtr-storage-row" key={item.key}>
            <label htmlFor={switchId}>{t(item.label)}</label>
            <input id={switchId} type="checkbox" role="switch" className="dtr-switch" disabled={disabled}
              aria-label={t(item.label)} aria-describedby={switchId + '-hint'}
              checked={localCfg[item.key] !== false}
              onChange={event => update({ [item.key]: event.currentTarget.checked })}/>
            <p id={switchId + '-hint'}>{t(item.hint)}</p>
          </div>;
        })}
        <div className="dtr-storage-row">
          <label htmlFor={instance + '-auto-archive'}>{t('sessionAutoArchive')}</label>
          <input id={instance + '-auto-archive'} type="checkbox" role="switch" className="dtr-switch" disabled={disabled}
            aria-label={t('sessionAutoArchive')} aria-describedby={instance + '-auto-archive-hint'}
            checked={localCfg.codexAutoArchive !== false}
            onChange={event => update({ codexAutoArchive: event.currentTarget.checked })}/>
          <p id={instance + '-auto-archive-hint'}>{t('sessionAutoArchiveHint')}</p>
        </div>
        <div className="dtr-storage-row">
          <label htmlFor={instance + '-codex-prefix'}>{t('sessionPrefix')}</label>
          <input id={instance + '-codex-prefix'} type="text" maxLength={32} disabled={disabled}
            value={localCfg.codexTitlePrefix ?? DEFAULT_TITLE_PREFIX}
            onChange={event => update({ codexTitlePrefix: event.currentTarget.value })}/>
        </div>
        <NativeCleanupSelect setting t={t} disabled={disabled} value={localCfg.nativeCleanupOnForget ?? 'archive'}
          onChange={nativeCleanupOnForget => update({ nativeCleanupOnForget })}/>
      </div>
    </section>

    {/* 3b. Open-protocol Generic ACP Agents */}
    <section className="dtr-section dtr-card">
      <GenericAcpPanel
        locale={locale}
        disabled={disabled}
        agents={localCfg.customAcpAgents ?? []}
        entries={localCfg.agents}
        statuses={statuses ?? []}
        onChange={(nextCustom, nextEntries) => {
          const { customAcpAgents: _prev, ...rest } = localCfg;
          onChange({
            ...rest,
            agents: nextEntries as LocalAgentsConfig['agents'],
            ...(nextCustom.length > 0 ? { customAcpAgents: nextCustom } : {}),
          });
        }}
      />
    </section>

    {/* 4. Collapsible advanced settings */}
    <details className="dtr-section dtr-card dtr-advanced">
      <summary>
        {t('quickEnvironment')}
      </summary>
      <div className="dtr-advanced-body">
        <label className="dtr-field dtr-history">
          {t('localAgentsTimeout')}
          <input type="number" min={LOCAL_AGENT_MIN_TIMEOUT_SECONDS} max={LOCAL_AGENT_MAX_TIMEOUT_SECONDS} step={10}
            disabled={disabled} value={timeoutText}
            onChange={e => {
              const raw = e.currentTarget.value;
              setTimeoutText(raw);
              const parsed = Number(raw);
              if (raw.trim() !== '' && Number.isSafeInteger(parsed)) {
                update({ timeoutSeconds: parsed });
              }
            }} />
        </label>

        <label className="dtr-field">
          {t('wtDays')}
          <input type="number" min={MIN_WORKTREE_AUTO_CLEAN_DAYS} max={MAX_WORKTREE_AUTO_CLEAN_DAYS} step={1}
            disabled={disabled} value={Number.isNaN(localCfg.worktreeAutoCleanDays) ? '' : localCfg.worktreeAutoCleanDays}
            onChange={event => update({ worktreeAutoCleanDays: event.currentTarget.valueAsNumber })}/>
          <span className="dtr-muted">{t('wtDaysHint')}</span>
        </label>
        <label className="dtr-field">
          {t('localAgentsWorktreeSharedDirs')}
          <input type="text" disabled={disabled}
            value={sharedDirsText}
            placeholder={t('localAgentsWorktreeSharedDirsPlaceholder')}
            onChange={e => {
              const raw = e.currentTarget.value;
              setSharedDirsText(raw);
              const parsed = raw
                .split(/[,\n]/)
                .map(s => normalizeWorktreeRelativePath(s))
                .filter((s): s is string => Boolean(s));
              const deduped = [...new Set(parsed)].slice(0, MAX_WORKTREE_SHARED_DIRS);
              const { worktreeSharedDirs: _prev, ...rest } = localCfg;
              onChange(deduped.length > 0 ? { ...rest, worktreeSharedDirs: deduped } : rest);
            }} />
          <span className="dtr-muted">{t('localAgentsWorktreeSharedDirsHint')}</span>
        </label>

        <label className="dtr-field">
          {t('localAgentsWorktreeSetupCommand')}
          <input type="text" disabled={disabled}
            maxLength={MAX_WORKTREE_SETUP_COMMAND_CHARS}
            value={setupCommandText}
            placeholder={t('localAgentsWorktreeSetupCommandPlaceholder')}
            onChange={e => {
              const raw = e.currentTarget.value;
              setSetupCommandText(raw);
              const trimmed = raw.trim();
              const { worktreeSetupCommand: _prev, ...rest } = localCfg;
              onChange(trimmed ? { ...rest, worktreeSetupCommand: trimmed } : rest);
            }} />
          <span className="dtr-muted">{t('localAgentsWorktreeSetupCommandHint')}</span>
        </label>
      </div>
    </details>

    {/* 5. Live and recent runs */}
    {view === 'all' && <LocalAgentRunsCard t={t} />}
    </>}
  </div>;
}
