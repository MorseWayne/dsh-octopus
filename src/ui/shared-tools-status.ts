import {
  BUILTIN_AGENT_MANIFESTS, builtinManifest, effectiveHostCapabilitiesConfig, effectiveMcpTransports, hostMcpBridgeKind, requiresMcpHandshake,
  formatLocalAgentLabel,
  localAgentEnabled,
  type AgentCapabilityManifest,
  type LocalAgentHostCapabilitiesConfig,
  type LocalAgentId,
  type LocalAgentStatus,
  type LocalAgentsConfig,
} from '../core/local-agents.ts';
import type { Translate } from './settings-copy.ts';

export const TRACKED_SHARED_TOOL_AGENT_IDS = Object.keys(BUILTIN_AGENT_MANIFESTS);

export type AgentSharedToolsState =
  | 'inherits'
  | 'transport-verified'
  | 'bridge-unavailable'
  | 'inherits-not-ready'
  | 'sharing-off'
  | 'agent-disabled'
  | 'team-not-selected'
  | 'unsupported'
  | 'conflict'
  | 'unknown';

export type AgentSharedToolsUnknownReason = 'checking' | 'probe-error' | 'unregistered' | 'unverified' | 'http-unverified';

export interface AgentSharedToolsView {
  id: LocalAgentId;
  label: string;
  state: AgentSharedToolsState;
  enabled: boolean;
  bridgeKind: ReturnType<typeof hostMcpBridgeKind>;
  /** The host implements a scoped read-only bridge for this executor. */
  verifiableReadOnlySubset: boolean;
  /** OpenCode's bridge requires either a Team request or approved shared context. */
  optInMcpBridgeOnly: boolean;
  /** Saved permission to ask, not a grant or an MCP probe result. */
  textSkillEnabled?: boolean;
  draftTextSkillEnabled?: boolean;
  confinementUnavailable: boolean;
  transports: readonly ('http' | 'stdio')[];
  unavailableReason?: 'missing-executable' | 'signed-out';
  unknownReason?: AgentSharedToolsUnknownReason;
  /** True when probe failed and an earlier cached status snapshot is being shown. */
  staleSnapshot: boolean;
  probeError?: string;
  checkedAt?: number;
  /** Set when unsaved draft changes this agent's shared-tools state compared to saved config. */
  draftState?: AgentSharedToolsState;
  hasDraftChange: boolean;
}

export function formatSharedToolsAgentLabel(id: LocalAgentId, status?: LocalAgentStatus): string {
  if (status?.label) return status.label;
  return formatLocalAgentLabel(id, builtinManifest(id)?.label);
}

export function sameHostCapabilitiesConfig(
  a: LocalAgentHostCapabilitiesConfig | undefined,
  b: LocalAgentHostCapabilitiesConfig | undefined,
): boolean {
  const left = effectiveHostCapabilitiesConfig(a);
  const right = effectiveHostCapabilitiesConfig(b);
  if (
    left.enabled !== right.enabled
    || left.mnemonReadOnly !== right.mnemonReadOnly
    || left.skills !== right.skills
    || left.readOnlyHelpers !== right.readOnlyHelpers
    || left.allowWhitelistInReadOnly !== right.allowWhitelistInReadOnly
    || left.allowedTools.length !== right.allowedTools.length
  ) {
    return false;
  }
  const sortedLeft = [...left.allowedTools].sort();
  const sortedRight = [...right.allowedTools].sort();
  return sortedLeft.every((name, idx) => name === sortedRight[idx]);
}

function deriveBaseState(input: {
  id: LocalAgentId;
  enabled: boolean;
  status?: LocalAgentStatus;
  hostCapabilities?: LocalAgentHostCapabilitiesConfig;
  probeBusy?: boolean;
  probeError?: string;
  statusesLoaded?: boolean;
}, bridgeKind: AgentSharedToolsView['bridgeKind']): {
  state: AgentSharedToolsState;
  transports: readonly ('http' | 'stdio')[];
  unavailableReason?: 'missing-executable' | 'signed-out';
  unknownReason?: AgentSharedToolsUnknownReason;
} {
  const hostCaps = effectiveHostCapabilitiesConfig(input.hostCapabilities);
  const status = input.status;
  const manifest = status?.manifest;

  const transports = effectiveMcpTransports(manifest, status);
  if (status?.coInstallConflict?.detected) {
    return {
      state: 'conflict',
      transports,
    };
  }

  // Never infer or hardcode MCP bridge support without a verified registered manifest.
  if (!status || !manifest || manifest.id !== input.id) {
    const unknownReason: AgentSharedToolsUnknownReason = input.probeBusy
      ? 'checking'
      : input.probeError
        ? 'probe-error'
        : input.statusesLoaded && !status
          ? 'unregistered'
          : 'unverified';
    return {
      state: 'unknown',
      transports: [],
      unknownReason,
    };
  }

  if (requiresMcpHandshake(manifest)) {
    if (!input.enabled) return { state: 'agent-disabled', transports };
    if (!transports.includes('http')) return { state: 'unknown', transports: [], unknownReason: 'http-unverified' };
  }
  if (transports.length === 0) {
    return { state: 'unsupported', transports };
  }

  if (!input.enabled) {
    return { state: 'agent-disabled', transports };
  }

  if (bridgeKind === 'unwired') {
    return { state: requiresMcpHandshake(manifest) ? 'transport-verified' : 'bridge-unavailable', transports };
  }
  if (!hostCaps.enabled) {
    return { state: 'sharing-off', transports };
  }

  if (bridgeKind === 'opencode-team' && (!hostCaps.allowWhitelistInReadOnly ||
    !hostCaps.allowedTools.some(name => name === 'team_task_get' || name === 'team_task_list'))) {
    return { state: 'team-not-selected', transports };
  }

  if (!status.available) {
    return {
      state: 'inherits-not-ready',
      transports,
      ...(status.unavailableReason ? { unavailableReason: status.unavailableReason } : {}),
    };
  }

  return { state: 'inherits', transports };
}

export function deriveAgentSharedToolsStatus(input: {
  id: LocalAgentId;
  enabled: boolean;
  draftEnabled?: boolean;
  status?: LocalAgentStatus;
  hostCapabilities?: LocalAgentHostCapabilitiesConfig;
  draftHostCapabilities?: LocalAgentHostCapabilitiesConfig;
  probeBusy?: boolean;
  probeError?: string;
  checkedAt?: number;
  statusesLoaded?: boolean;
}): AgentSharedToolsView {
  const status = input.status;
  const manifest = status?.manifest;
  const label = formatSharedToolsAgentLabel(input.id, status);
  const bridgeKind = hostMcpBridgeKind(input.id, manifest);
  const verifiableReadOnlySubset = bridgeKind === 'opencode-team';
  const optInMcpBridgeOnly = verifiableReadOnlySubset;
  const confinementUnavailable = Boolean(
    manifest && !verifiableReadOnlySubset && !manifest.supportsStrictReadOnly && !manifest.supportsWorktreeConfinement,
  );
  const staleSnapshot = Boolean(input.probeError && status);

  const savedResult = deriveBaseState(input, bridgeKind);
  const savedCaps = effectiveHostCapabilitiesConfig(input.hostCapabilities);
  const draftCaps = input.draftHostCapabilities ?? savedCaps;
  const showSkill = optInMcpBridgeOnly && manifest?.id === input.id && input.enabled && savedCaps.enabled && !status?.coInstallConflict?.detected;
  let draftState: AgentSharedToolsState | undefined;
  let hasDraftChange = false;

  const hasDraftInputs = input.draftEnabled !== undefined || input.draftHostCapabilities !== undefined;
  if (hasDraftInputs) {
    const nextEnabled = input.draftEnabled ?? input.enabled;
    const nextHostCaps = input.draftHostCapabilities ?? input.hostCapabilities;
    const draftResult = deriveBaseState({
      ...input,
      enabled: nextEnabled,
      ...(nextHostCaps ? { hostCapabilities: nextHostCaps } : {}),
    }, bridgeKind);
    const hostChanged = input.draftHostCapabilities !== undefined
      && !sameHostCapabilitiesConfig(input.hostCapabilities, input.draftHostCapabilities);
    const enabledChanged = nextEnabled !== input.enabled;
    if (draftResult.state !== savedResult.state) {
      draftState = draftResult.state;
      hasDraftChange = true;
    } else if ((hostChanged || enabledChanged) && savedResult.state !== 'unsupported' && savedResult.state !== 'conflict') {
      hasDraftChange = true;
    }
  }

  return {
    id: input.id,
    label,
    enabled: input.enabled,
    bridgeKind,
    verifiableReadOnlySubset,
    optInMcpBridgeOnly,
    ...(showSkill && { textSkillEnabled: savedCaps.skills }),
    ...(showSkill && draftCaps.enabled && input.draftEnabled !== false && draftCaps.skills !== savedCaps.skills &&
      { draftTextSkillEnabled: draftCaps.skills }),
    confinementUnavailable,
    staleSnapshot,
    ...(input.probeError ? { probeError: input.probeError } : {}),
    ...(input.checkedAt !== undefined ? { checkedAt: input.checkedAt } : {}),
    ...(draftState ? { draftState } : {}),
    hasDraftChange,
    ...savedResult,
  };
}

export function listSharedToolsAgentStatuses(
  savedLocalCfg: LocalAgentsConfig,
  statuses: readonly LocalAgentStatus[] | undefined,
  options: {
    draftLocalCfg?: LocalAgentsConfig;
    probeBusy?: boolean;
    probeError?: string;
    checkedAt?: number;
  } = {},
): AgentSharedToolsView[] {
  const statusById = new Map<LocalAgentId, LocalAgentStatus>((statuses ?? []).map(item => [item.id, item]));
  const draftLocalCfg = options.draftLocalCfg;
  const ids = [
    ...new Set<LocalAgentId>([
      ...TRACKED_SHARED_TOOL_AGENT_IDS,
      ...Object.keys(savedLocalCfg.agents),
      ...(draftLocalCfg ? Object.keys(draftLocalCfg.agents) : []),
      ...statusById.keys(),
    ]),
  ];
  const statusesLoaded = statuses !== undefined;
  return ids.map(id =>
    deriveAgentSharedToolsStatus({
      id,
      enabled: localAgentEnabled(savedLocalCfg, id, statusById.get(id)?.manifest),
      ...(draftLocalCfg ? { draftEnabled: localAgentEnabled(draftLocalCfg, id, statusById.get(id)?.manifest) } : {}),
      ...(statusById.has(id) ? { status: statusById.get(id)! } : {}),
      ...(savedLocalCfg.hostCapabilities ? { hostCapabilities: savedLocalCfg.hostCapabilities } : {}),
      ...(draftLocalCfg?.hostCapabilities ? { draftHostCapabilities: draftLocalCfg.hostCapabilities } : {}),
      ...(options.probeBusy !== undefined ? { probeBusy: options.probeBusy } : {}),
      ...(options.probeError !== undefined ? { probeError: options.probeError } : {}),
      ...(options.checkedAt !== undefined ? { checkedAt: options.checkedAt } : {}),
      statusesLoaded,
    }),
  );
}

export function sharedToolsBadgeClass(view: AgentSharedToolsView): string {
  if (view.staleSnapshot) return 'dtr-pill dtr-pill-warn';
  switch (view.state) {
    case 'inherits':
      return view.verifiableReadOnlySubset ? 'dtr-pill dtr-pill-accent' : 'dtr-pill dtr-pill-brand';
    case 'inherits-not-ready':
    case 'conflict':
      return 'dtr-pill dtr-pill-warn';
    case 'transport-verified':
    case 'bridge-unavailable':
    case 'sharing-off':
    case 'agent-disabled':
    case 'team-not-selected':
    case 'unsupported':
    case 'unknown':
      return 'dtr-pill dtr-pill-muted';
  }
}

export function formatSharedToolsStateLabel(
  state: AgentSharedToolsState,
  options: {
    verifiableReadOnlySubset: boolean;
    optInMcpBridgeOnly: boolean;
    unknownReason?: AgentSharedToolsUnknownReason;
  },
  t: Translate,
): string {
  switch (state) {
    case 'transport-verified':
      return t('hostAgentStateTransportVerified');
    case 'bridge-unavailable':
      return t('hostAgentStateBridgeUnavailable');
    case 'inherits':
      return t(
        options.optInMcpBridgeOnly
          ? 'hostAgentStateOptInReadOnly'
          : options.verifiableReadOnlySubset
            ? 'hostAgentStateInheritsReadOnly'
            : 'hostAgentStateInherits',
      );
    case 'inherits-not-ready':
      return t(
        options.optInMcpBridgeOnly
          ? 'hostAgentStateOptInReadOnlyNotReady'
          : options.verifiableReadOnlySubset
            ? 'hostAgentStateInheritsReadOnlyNotReady'
            : 'hostAgentStateInheritsNotReady',
      );
    case 'sharing-off':
      return t('hostAgentStateSharingOff');
    case 'agent-disabled':
      return t('hostAgentStateDisabled');
    case 'team-not-selected':
      return t('hostAgentStateTeamNotSelected');
    case 'unsupported':
      return t('hostAgentStateUnsupported');
    case 'conflict':
      return t('hostAgentStateConflict');
    case 'unknown':
      return t(options.unknownReason === 'checking' ? 'hostAgentStateChecking' : 'hostAgentStateUnknown');
  }
}

export function formatAgentSharedToolsBadge(view: AgentSharedToolsView, t: Translate): string {
  const base = view.textSkillEnabled && view.state === 'team-not-selected' ? t('hostAgentSkillOnly') : formatSharedToolsStateLabel(view.state, {
    verifiableReadOnlySubset: view.verifiableReadOnlySubset,
    optInMcpBridgeOnly: view.optInMcpBridgeOnly,
    ...(view.unknownReason ? { unknownReason: view.unknownReason } : {}),
  }, t);
  if (view.staleSnapshot) {
    return t('hostAgentStateStaleLast', { status: base });
  }
  return base;
}

export function formatAgentSharedToolsDetail(view: AgentSharedToolsView, t: Translate): string {
  const transport = view.transports.length > 0 ? `MCP ${view.transports.join('/')}` : '';
  const parts: string[] = [];

  if (view.staleSnapshot) {
    parts.push(t('hostAgentDetailStaleProbe', { error: view.probeError && /^HTTP [0-9]{3}$/.test(view.probeError) ? view.probeError : t('localAgentsUnconfirmed') }));
  }

  switch (view.state) {
    case 'transport-verified':
      parts.push(t('hostAgentDetailTransportVerified', { transport }), t('hostAgentDetailBridgeUnavailable'));
      break;
    case 'bridge-unavailable':
      parts.push(t('hostAgentDetailProtocol', { transport }), t('hostAgentDetailBridgeUnavailable'));
      break;
    case 'inherits':
      if (transport) parts.push(t('hostAgentDetailProtocol', { transport }));
      if (view.optInMcpBridgeOnly) {
        parts.push(t('hostAgentDetailOpenCodeOptIn'), t('hostAgentDetailOpenCodeSharedContext'));
      } else if (view.verifiableReadOnlySubset) {
        parts.push(t('hostAgentDetailReadOnlySubset'));
      } else {
        parts.push(t('hostAgentDetailOnDispatch'));
      }
      if (view.confinementUnavailable) parts.push(t('hostAgentDetailNoConfinement'));
      break;
    case 'inherits-not-ready': {
      if (transport) parts.push(t('hostAgentDetailProtocol', { transport }));
      const reason = view.unavailableReason === 'missing-executable'
        ? t('localAgentsStatusMissing')
        : view.unavailableReason === 'signed-out'
          ? t('localAgentsSignedOut')
          : t('localAgentsUnconfirmed');
      parts.push(t('hostAgentDetailNotReady', { reason }));
      if (view.optInMcpBridgeOnly) parts.push(t('hostAgentDetailOpenCodeOptIn'), t('hostAgentDetailOpenCodeSharedContext'));
      else if (view.verifiableReadOnlySubset) parts.push(t('hostAgentDetailReadOnlyNoWrite'));
      break;
    }
    case 'sharing-off':
      if (transport) parts.push(t('hostAgentDetailProtocol', { transport }));
      if (view.optInMcpBridgeOnly) parts.push(t('hostAgentDetailOpenCodeSharingOff'), t('hostAgentDetailOpenCodeOptIn'));
      else {
        parts.push(t('hostAgentDetailSharingOff'));
        if (view.verifiableReadOnlySubset) parts.push(t('hostAgentDetailReadOnlyNoWrite'));
      }
      break;
    case 'agent-disabled':
      if (transport) parts.push(t('hostAgentDetailProtocol', { transport }));
      if (view.bridgeKind === 'unwired') parts.push(t('hostAgentDetailBridgeUnavailable'));
      else if (view.optInMcpBridgeOnly) parts.push(t('hostAgentDetailOpenCodeDisabled'));
      else {
        parts.push(t('hostAgentDetailAgentDisabled'));
        if (view.verifiableReadOnlySubset) parts.push(t('hostAgentDetailReadOnlyNoWrite'));
      }
      break;
    case 'team-not-selected':
      if (transport) parts.push(t('hostAgentDetailProtocol', { transport }));
      parts.push(t('hostAgentDetailTeamNotSelected'));
      if (view.optInMcpBridgeOnly) parts.push(t('hostAgentDetailOpenCodeSharedContext'));
      break;
    case 'unsupported':
      parts.push(t('hostAgentDetailUnsupported'));
      break;
    case 'conflict':
      parts.push(t('hostAgentDetailConflict'));
      break;
    case 'unknown':
      if (view.unknownReason === 'checking') parts.push(t('hostAgentDetailUnknownChecking'));
      else if (view.unknownReason === 'probe-error') parts.push(t('hostAgentDetailUnknownProbeError'));
      else if (view.unknownReason === 'unregistered') parts.push(t('hostAgentDetailUnknownUnregistered'));
      else if (view.unknownReason === 'http-unverified') parts.push(t('hostAgentDetailHttpUnverified'));
      else parts.push(t('hostAgentDetailUnknownUnverified'));
      if (view.bridgeKind === 'unwired') parts.push(t('hostAgentDetailBridgeUnavailable'));
      else if (view.optInMcpBridgeOnly) parts.push(t('hostAgentDetailOpenCodeNoWrite'));
      else if (view.verifiableReadOnlySubset) parts.push(t('hostAgentDetailReadOnlyNoWrite'));
      break;
  }

  if (view.textSkillEnabled !== undefined) {
    parts.push(t(view.textSkillEnabled ? 'hostAgentDetailOpenCodeSkill' : 'hostAgentDetailSkillOff'));
  }
  if (view.draftTextSkillEnabled !== undefined) {
    parts.push(t(view.draftTextSkillEnabled ? 'hostAgentDraftSkillOn' : 'hostAgentDraftSkillOff'));
  }
  if (view.draftState) {
    const nextLabel = formatSharedToolsStateLabel(view.draftState, {
      verifiableReadOnlySubset: view.verifiableReadOnlySubset,
      optInMcpBridgeOnly: view.optInMcpBridgeOnly,
    }, t);
    parts.push(t('hostAgentDetailDraftTransition', { next: nextLabel }));
  } else if (view.hasDraftChange && view.draftTextSkillEnabled === undefined) {
    parts.push(t('hostAgentDetailDraftPending'));
  }

  return parts.filter(Boolean).join(' · ');
}
