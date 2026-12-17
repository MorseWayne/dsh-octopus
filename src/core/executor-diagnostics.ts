import { openCodeReady, type OpenCodeCode } from './opencode.ts';
import {
  BUILTIN_AGENT_MANIFESTS,
  builtinManifest,
  formatLocalAgentLabel,
  localAgentEnabled,
  type AgentAccountStatus,
  type AgentCapabilityManifest,
  type AgentQuotaHealth,
  type LocalAgentId,
  type LocalAgentModelEntry,
  type LocalAgentQuotaInfo,
  type LocalAgentStatus,
  type LocalAgentsConfig,
} from './local-agents.ts';
import type { AccountHealthSnapshot, GeoFenceMode, StatusSnapshot } from './agy-types.ts';
import type { ScenarioRouteRule } from './scenario-routing.ts';

export type ExecutorHealthState =
  | 'disabled'
  | 'checking'
  | 'probe-failed'
  | 'conflict'
  | 'invalid-path'
  | 'missing-executable'
  | 'confinement-unavailable'
  | 'no-account'
  | 'signed-out'
  | 'identity-unknown'
  | 'empty-catalog'
  | 'quota-exhausted'
  | 'quota-warning'
  | 'ready';

export type ExecutorFreshness =
  | 'live'
  | 'checking'
  | 'refreshing'
  | 'failed'
  | 'expired'
  | 'unloaded';

export type ExecutorAccountMode =
  | 'local-login'
  | 'custom-provider'
  | 'multi-account'
  | 'passwordless'
  | 'signed-out'
  | 'no-account'
  | 'unknown';

export type ExecutorNextActionKind =
  | 'enable-agent'
  | 'agy-install'
  | 'agy-env-check'
  | 'agy-path'
  | 'agy-add-account'
  | 'agy-manage-accounts'
  | 'edit-command-path'
  | 'terminal-install'
  | 'codex-login'
  | 'opencode-confinement'
  | 'refresh-detection'
  | 'resolve-conflict'
  | 'none';

export type ExecutorDetailKind =
  | 'disabled-default'
  | 'disabled-user'
  | 'disabled-agy-plugin'
  | 'checking-initial'
  | 'probe-endpoint-error'
  | 'unregistered'
  | 'conflict'
  | 'invalid-configured-path'
  | 'missing-cli'
  | 'agy-confinement-missing'
  | 'opencode-platform-unsupported'
  | 'opencode-confinement-error'
  | 'agy-no-account'
  | 'agy-all-accounts-disabled'
  | 'agy-accounts-blocked'
  | 'agy-signed-out'
  | 'agy-identity-unknown'
  | 'codex-signed-out'
  | 'codex-identity-unknown'
  | 'generic-signed-out'
  | 'generic-identity-unknown'
  | 'empty-catalog'
  | 'quota-exhausted'
  | 'quota-warning'
  | 'ready-local-login'
  | 'ready-custom-provider'
  | 'ready-multi-account'
  | 'ready-passwordless'
  | 'ready-generic';

export interface ExecutorAccountSummary {
  total: number;
  usable: number;
  disabled: number;
  signedOut: number;
  blocked: number;
  unknown: number;
  attention: number;
  preferredLabel?: string;
  quotaStatus: AgentQuotaHealth;
}

export interface ExecutorCommandPathInfo {
  effectiveOwner: 'agy-engine' | 'octopus-agent-config';
  configuredPath?: string;
  draftPath?: string;
  detectedPath?: string;
  ineffectiveOverride?: string;
  hasDraftPathChange: boolean;
}

export interface ExecutorAffectedBindings {
  scenarios: string[];
  exceptions: string[];
  total: number;
}

export interface ExecutorDiagnosticSummary {
  code?: OpenCodeCode;
  id: LocalAgentId;
  label: string;
  manifest: AgentCapabilityManifest | undefined;
  savedEnabled: boolean;
  draftEnabled: boolean;
  hasDraftEnableChange: boolean;
  state: ExecutorHealthState;
  freshness: ExecutorFreshness;
  accountMode: ExecutorAccountMode;
  accountSummary: ExecutorAccountSummary;
  modelCount: number;
  models: readonly LocalAgentModelEntry[];
  quota?: LocalAgentQuotaInfo;
  version?: string;
  commandPath: ExecutorCommandPathInfo;
  affectedBindings: ExecutorAffectedBindings;
  nextAction: ExecutorNextActionKind;
  detailKind: ExecutorDetailKind;
}

export interface ExecutorProbeMeta {
  busy?: boolean;
  error?: string;
  checkedAt?: number;
  expiresAt?: number;
  fresh?: boolean;
  statusesLoaded?: boolean;
  now?: number;
}

export interface DeriveExecutorDiagnosticInput {
  id: LocalAgentId;
  savedConfig: LocalAgentsConfig;
  draftConfig?: LocalAgentsConfig;
  scenarioRoutes?: Readonly<Record<string, ScenarioRouteRule>>;
  status?: LocalAgentStatus;
  agySnapshot?: StatusSnapshot | null;
  probeMeta?: ExecutorProbeMeta;
}

const OPENCODE_CONFINEMENT_RE = /requires Linux x86-64|bwrap|socat|untrusted OpenCode|ordinary executable|owner-only|userns|sandbox/i;
const OPENCODE_PLATFORM_RE = /requires Linux x86-64/i;
const AUTH_UNKNOWN_ERROR_RE = /account|identity|timed out|could not be confirmed/i;

function trimmedOrUndefined(value: string | undefined | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function isAgyAccountUsable(
  account: AccountHealthSnapshot,
  geoFenceMode: GeoFenceMode = 'block',
): boolean {
  if (!account.enabled) return false;
  if (account.tosBlocked || account.verificationRequired) return false;
  if (geoFenceMode !== 'off' && account.egress?.status === 'unsupported') return false;
  return account.authStatus === 'logged_in' || (account.authStatus === 'unknown' && Boolean(account.quota));
}

function summarizeAgyAccountsFromSnapshot(
  snapshot: StatusSnapshot,
  statusAccounts: readonly AgentAccountStatus[] | undefined,
  now: number,
): ExecutorAccountSummary {
  const geoMode = snapshot.config?.geoFenceMode ?? 'block';
  const accounts = snapshot.accounts;
  let usable = 0;
  let disabled = 0;
  let signedOut = 0;
  let blocked = 0;
  let unknown = 0;
  let attention = 0;
  let preferredLabel: string | undefined;

  for (const acc of accounts) {
    if (acc.isPreferred || acc.isEffectiveActive) preferredLabel = acc.label || acc.id;
    if (!acc.enabled) {
      disabled++;
      continue;
    }
    const egressBlocked = geoMode !== 'off' && acc.egress?.status === 'unsupported';
    if (acc.tosBlocked || acc.verificationRequired || egressBlocked) {
      blocked++;
      attention++;
      continue;
    }
    if (acc.authStatus === 'not_logged_in') {
      signedOut++;
      attention++;
      continue;
    }
    if (acc.authStatus === 'unknown' && !acc.quota) {
      unknown++;
      attention++;
      continue;
    }
    if (isAgyAccountUsable(acc, geoMode)) {
      usable++;
      const hasCooldown = Object.values(acc.families).some(st => st?.cooldownUntil != null && st.cooldownUntil > now);
      if (hasCooldown || acc.lastError || (geoMode !== 'off' && (acc.egress?.status === 'error' || acc.egress?.status === 'unknown'))) {
        attention++;
      }
    }
  }

  const quotaStatus = summarizeProbeAccounts(statusAccounts ?? []).quotaStatus;

  return {
    total: accounts.length,
    usable,
    disabled,
    signedOut,
    blocked,
    unknown,
    attention,
    ...(preferredLabel ? { preferredLabel } : {}),
    quotaStatus,
  };
}

function summarizeProbeAccounts(accounts: readonly AgentAccountStatus[]): ExecutorAccountSummary {
  const confirmed = accounts.filter(a => a.signedIn === true);
  const signedOut = accounts.filter(a => a.signedIn === false).length;
  const unknown = accounts.length - confirmed.length - signedOut;
  const preferredLabel = accounts.find(a => a.preferred && !a.implicit)?.label;
  const quotas = confirmed.map(a => a.quotaState ?? a.quota?.status ?? 'unknown');
  const blocked = quotas.filter(q => q === 'exhausted').length;
  const usable = confirmed.length - blocked;
  const quotaStatus = !quotas.length || quotas.includes('unknown') ? 'unknown'
    : !usable ? 'exhausted' : blocked || quotas.includes('warning') ? 'warning' : 'ok';
  return {
    total: accounts.length, usable, disabled: 0, signedOut, blocked, unknown,
    attention: signedOut + unknown + blocked + quotas.filter(q => q === 'warning').length,
    ...(preferredLabel ? { preferredLabel } : {}), quotaStatus,
  };
}

export function collectAffectedBindings(
  id: LocalAgentId,
  config: LocalAgentsConfig,
  scenarioRoutes?: Readonly<Record<string, ScenarioRouteRule>>,
): ExecutorAffectedBindings {
  const scenarios: string[] = [];
  if (scenarioRoutes) {
    for (const [groupId, rule] of Object.entries(scenarioRoutes)) {
      const hitsPrimary = rule.primary?.channel === 'local' && rule.primary.agent === id;
      const hitsFallback = rule.fallback?.channel === 'local' && rule.fallback.agent === id;
      if (hitsPrimary || hitsFallback) scenarios.push(groupId);
    }
  }
  const exceptions = config.exceptions
    .filter(row => row.agent === id)
    .map(row => row.scope);
  return {
    scenarios,
    exceptions,
    total: scenarios.length + exceptions.length,
  };
}

function computeFreshness(status: LocalAgentStatus | undefined, meta: ExecutorProbeMeta | undefined): ExecutorFreshness {
  const busy = meta?.busy === true;
  const hasError = Boolean(meta?.error);
  if (busy) return status ? 'refreshing' : 'checking';
  if (hasError) return 'failed';
  if (!status) return 'unloaded';
  const now = meta?.now ?? Date.now();
  if (meta?.fresh === false || (meta?.expiresAt !== undefined && now >= meta.expiresAt)) {
    return 'expired';
  }
  return 'live';
}

export function deriveExecutorDiagnostics(input: DeriveExecutorDiagnosticInput): ExecutorDiagnosticSummary {
  const { id, savedConfig, draftConfig, scenarioRoutes, status, agySnapshot, probeMeta } = input;
  const manifest = status?.manifest?.id === id ? status.manifest : builtinManifest(id);
  const label = formatLocalAgentLabel(id, status?.label ?? manifest?.label);
  const savedEnabled = localAgentEnabled(savedConfig, id, manifest);
  const effectiveDraft = draftConfig ?? savedConfig;
  const draftEnabled = localAgentEnabled(effectiveDraft, id, manifest);
  const hasDraftEnableChange = draftEnabled !== savedEnabled;
  const affectedBindings = collectAffectedBindings(id, effectiveDraft, scenarioRoutes);

  const savedEntryCmd = trimmedOrUndefined(savedConfig.agents[id]?.command);
  const draftEntryCmd = trimmedOrUndefined(effectiveDraft.agents[id]?.command);

  const isAgy = id === 'agy';
  const isOpenCode = id === 'opencode';
  const isCodex = id === 'codex';

  const agyEngineConfiguredBin = isAgy ? trimmedOrUndefined(agySnapshot?.config?.agyBin) : undefined;
  const agyDetectedBin = isAgy
    ? trimmedOrUndefined(agySnapshot?.environment?.agyBinPath) ?? trimmedOrUndefined(status?.command)
    : undefined;
  const overrideCmd = draftEntryCmd ?? savedEntryCmd;
  const detectedPath = trimmedOrUndefined(status?.command);
  const commandPath: ExecutorCommandPathInfo = isAgy
    ? {
        effectiveOwner: 'agy-engine',
        ...(agyEngineConfiguredBin ? { configuredPath: agyEngineConfiguredBin } : {}),
        ...(agyDetectedBin ? { detectedPath: agyDetectedBin } : {}),
        ...(overrideCmd ? { ineffectiveOverride: overrideCmd } : {}),
        hasDraftPathChange: (draftEntryCmd ?? '') !== (savedEntryCmd ?? ''),
      }
    : {
        effectiveOwner: 'octopus-agent-config',
        ...(savedEntryCmd ? { configuredPath: savedEntryCmd } : {}),
        ...(draftEntryCmd ? { draftPath: draftEntryCmd } : {}),
        ...(detectedPath ? { detectedPath } : {}),
        hasDraftPathChange: (draftEntryCmd ?? '') !== (savedEntryCmd ?? ''),
      };

  const models: readonly LocalAgentModelEntry[] = status?.models?.length
    ? status.models
    : (isAgy && agySnapshot?.models?.length
      ? agySnapshot.models.map(m => ({ id: m.value, label: m.name, efforts: m.efforts, ...(m.nativeEffort ? { defaultEffort: m.nativeEffort } : {}) }))
      : []);
  const modelCount = models.length;
  const version = trimmedOrUndefined(status?.version) ?? (isAgy ? trimmedOrUndefined(agySnapshot?.environment?.agyVersion ?? agySnapshot?.agentVersion) : undefined);
  const freshness = computeFreshness(status, probeMeta);
  const now = probeMeta?.now ?? Date.now();

  const defaultAccountMode: ExecutorAccountMode = isOpenCode
    ? 'passwordless'
    : isAgy
      ? 'multi-account'
      : isCodex
        ? (status?.signedIn === true ? 'local-login' : status?.signedIn === false ? 'signed-out' : status?.available ? 'custom-provider' : 'unknown')
        : (status?.signedIn === true ? 'local-login' : status?.signedIn === false ? 'signed-out' : 'unknown');

  const baseEmptyAccountSummary: ExecutorAccountSummary = {
    total: 0,
    usable: isOpenCode ? 0 : (status?.signedIn === true ? 1 : 0),
    disabled: 0,
    signedOut: status?.signedIn === false ? 1 : 0,
    blocked: 0,
    unknown: !isOpenCode && status?.signedIn === undefined && !status?.available ? 1 : 0,
    attention: 0,
    quotaStatus: status?.quota?.status ?? 'unknown',
  };

  let accountSummary: ExecutorAccountSummary = baseEmptyAccountSummary;
  if (isAgy && agySnapshot) {
    accountSummary = summarizeAgyAccountsFromSnapshot(agySnapshot, status?.accounts, now);
  } else if (status?.accounts) {
    accountSummary = summarizeProbeAccounts(status.accounts);
  }

  // Classify CLI errors below without returning raw diagnostic text to the UI.
  const make = (
    state: ExecutorHealthState,
    detailKind: ExecutorDetailKind,
    nextAction: ExecutorNextActionKind,
    overrides?: { accountMode?: ExecutorAccountMode | undefined },
  ): ExecutorDiagnosticSummary => ({
    id,
    label,
    manifest,
    ...(isOpenCode && savedEnabled && status?.code && { code: status.code }),
    savedEnabled,
    draftEnabled,
    hasDraftEnableChange,
    state,
    freshness,
    accountMode: overrides?.accountMode ?? defaultAccountMode,
    accountSummary,
    modelCount,
    models,
    ...(status?.quota ? { quota: status.quota } : {}),
    ...(version ? { version } : {}),
    commandPath,
    affectedBindings,
    nextAction,
    detailKind,
  });

  // 1. Disabled in saved configuration
  if (!savedEnabled) {
    return make(
      'disabled',
      isOpenCode ? 'disabled-default' : 'disabled-user',
      'enable-agent',
    );
  }

  // 2. AGY ACP plugin disabled in its own config
  if (isAgy && agySnapshot && !agySnapshot.enabled) {
    return make('disabled', 'disabled-agy-plugin', 'none');
  }

  // 3. Co-install conflict
  if (status?.coInstallConflict?.detected) {
    return make('conflict', 'conflict', 'resolve-conflict');
  }

  // 4. Checking / Probe failed before any status snapshot exists (unless AGY live snapshot already reports a clear state)
  if (!status && !(isAgy && agySnapshot)) {
    if (probeMeta?.busy) {
      return make('checking', 'checking-initial', 'none');
    }
    if (probeMeta?.error) {
      return make('probe-failed', 'probe-endpoint-error', 'refresh-detection');
    }
    if (probeMeta?.statusesLoaded) {
      return make('probe-failed', 'unregistered', 'refresh-detection');
    }
    return make('checking', 'checking-initial', 'none');
  }

  // 5. Missing executable or invalid custom command path
  const agyMissingBin = isAgy && agySnapshot?.environment ? !agySnapshot.environment.agyFound : false;
  if (status?.unavailableReason === 'missing-executable' || agyMissingBin) {
    const hasConfiguredPath = Boolean(commandPath.configuredPath);
    if (isAgy) {
      return make(
        hasConfiguredPath ? 'invalid-path' : 'missing-executable',
        hasConfiguredPath ? 'invalid-configured-path' : 'missing-cli',
        hasConfiguredPath ? 'agy-path' : 'agy-install',
      );
    }
    return make(
      hasConfiguredPath ? 'invalid-path' : 'missing-executable',
      hasConfiguredPath ? 'invalid-configured-path' : 'missing-cli',
      hasConfiguredPath ? 'edit-command-path' : 'terminal-install',
    );
  }

  // 6. AGY-specific diagnostics (combining live agySnapshot + probe status)
  if (isAgy) {
    const agyError = status?.error;
    if (agySnapshot) {
      if (agySnapshot.accounts.length === 0) {
        return make('no-account', 'agy-no-account', 'agy-add-account', {
          accountMode: 'no-account',
        });
      }
      if (accountSummary.usable === 0) {
        if (accountSummary.disabled === accountSummary.total) {
          return make('signed-out', 'agy-all-accounts-disabled', 'agy-manage-accounts', { accountMode: 'signed-out' });
        }
        if (accountSummary.unknown > 0 && accountSummary.signedOut === 0 && accountSummary.blocked === 0) {
          return make('identity-unknown', 'agy-identity-unknown', 'agy-manage-accounts', { accountMode: 'unknown' });
        }
        if (accountSummary.blocked > 0 && accountSummary.signedOut === 0) {
          return make('signed-out', 'agy-accounts-blocked', 'agy-manage-accounts', { accountMode: 'signed-out' });
        }
        return make('signed-out', 'agy-signed-out', 'agy-manage-accounts', { accountMode: 'signed-out' });
      }
    } else if (status) {
      if (status.accounts && status.accounts.length === 0) {
        return make('no-account', 'agy-no-account', 'agy-add-account', {
          accountMode: 'no-account',
        });
      }
      if (status.signedIn === false) {
        return make(
          status.unavailableReason === 'signed-out' ? 'signed-out' : 'identity-unknown',
          status.unavailableReason === 'signed-out' ? 'agy-signed-out' : 'agy-identity-unknown',
          'agy-manage-accounts',
          { accountMode: status.unavailableReason === 'signed-out' ? 'signed-out' : 'unknown' },
        );
      }
    }

    const sandboxFailedInDoctor = agySnapshot?.environment?.lastCheck?.items.some(i => i.id === 'sandbox' && i.level === 'fail') ?? false;
    const manifestMissingConfinement = Boolean(manifest && !manifest.supportsStrictReadOnly && !manifest.supportsWorktreeConfinement);
    if (sandboxFailedInDoctor || (status && manifestMissingConfinement)) {
      return make('confinement-unavailable', 'agy-confinement-missing', 'agy-env-check');
    }

    if (modelCount === 0) {
      if (!status && agySnapshot) {
        if (probeMeta?.busy) return make('checking', 'checking-initial', 'none');
        if (probeMeta?.error) return make('probe-failed', 'probe-endpoint-error', 'refresh-detection');
      }
      if (agySnapshot?.lastError || agyError) {
        return make('empty-catalog', 'empty-catalog', 'agy-env-check');
      }
      return make('empty-catalog', 'empty-catalog', 'refresh-detection');
    }

    if (accountSummary.quotaStatus === 'exhausted') {
      return make('quota-exhausted', 'quota-exhausted', 'agy-manage-accounts');
    }
    if (accountSummary.quotaStatus === 'warning') {
      return make('quota-warning', 'quota-warning', 'agy-manage-accounts');
    }
    return make('ready', 'ready-multi-account', 'agy-manage-accounts');
  }

  // 7. OpenCode diagnostics after owner-only model discovery
  if (isOpenCode && status) {
    if (!openCodeReady(status)) {
      if (status.code === 'opencode_model') return make('empty-catalog', 'empty-catalog', 'refresh-detection');
      if (status.code === 'opencode_sandbox') return make('confinement-unavailable', 'opencode-confinement-error', 'opencode-confinement');
      // CLI handshake succeeded cleanly, but no signed-in provider/model is connected yet (e.g. fresh isolated DB).
      if (status.available && !status.code && modelCount === 0) {
        return make('empty-catalog', 'empty-catalog', 'refresh-detection');
      }
      if (status.code || status.available) return make('probe-failed', 'probe-endpoint-error', 'refresh-detection');
      const err = status.error ?? '';
      if (OPENCODE_PLATFORM_RE.test(err)) {
        return make('confinement-unavailable', 'opencode-platform-unsupported', 'opencode-confinement');
      }
      if (OPENCODE_CONFINEMENT_RE.test(err) || (manifest && !manifest.supportsStrictReadOnly)) {
        return make('confinement-unavailable', 'opencode-confinement-error', 'opencode-confinement');
      }
      if (modelCount === 0 && /no supported anonymous opencode model/i.test(err)) {
        return make('empty-catalog', 'empty-catalog', 'refresh-detection');
      }
      return make('probe-failed', 'probe-endpoint-error', 'refresh-detection');
    }
    if (status.quota?.status === 'exhausted') {
      return make('quota-exhausted', 'quota-exhausted', 'refresh-detection');
    }
    return make('ready', 'ready-passwordless', 'none');
  }

  // The aggregate flag can describe a managed identity even if the local CLI signed out.
  if (isCodex && status?.accounts?.length) {
    if (status.available && modelCount) {
      if (accountSummary.quotaStatus === 'exhausted')
        return make('quota-exhausted', 'quota-exhausted', 'refresh-detection', { accountMode: 'multi-account' });
      return make('ready', 'ready-multi-account', 'none', { accountMode: 'multi-account' });
    }
    if (accountSummary.unknown && !accountSummary.usable)
      return make('identity-unknown', 'codex-identity-unknown', 'codex-login', { accountMode: 'unknown' });
  }

  // 8. Codex & generic CLI-backed or custom adapters
  if (status) {
    if (status.unavailableReason === 'signed-out' || status.signedIn === false) {
      return make(
        'signed-out',
        isCodex ? 'codex-signed-out' : 'generic-signed-out',
        isCodex ? 'codex-login' : 'refresh-detection',
        { accountMode: 'signed-out' },
      );
    }

    if (!status.available) {
      const err = status.error ?? '';
      if (manifest && !manifest.supportsStrictReadOnly && !manifest.supportsWorktreeConfinement) {
        return make('confinement-unavailable', 'agy-confinement-missing', 'refresh-detection');
      }
      if (status.signedIn === undefined && (modelCount > 0 || AUTH_UNKNOWN_ERROR_RE.test(err))) {
        return make(
          'identity-unknown',
          isCodex ? 'codex-identity-unknown' : 'generic-identity-unknown',
          isCodex ? 'codex-login' : 'refresh-detection',
          { accountMode: 'unknown' },
        );
      }
      if (modelCount === 0 && (status.signedIn === true || /reported no available models/i.test(err))) {
        return make('empty-catalog', 'empty-catalog', 'refresh-detection');
      }
      return make('probe-failed', 'probe-endpoint-error', 'refresh-detection');
    }

    if (modelCount === 0) {
      return make('empty-catalog', 'empty-catalog', 'refresh-detection');
    }

    if (status.quota?.status === 'exhausted') {
      return make('quota-exhausted', 'quota-exhausted', isCodex ? 'codex-login' : 'refresh-detection');
    }

    const mode: ExecutorAccountMode = status.signedIn === true
      ? 'local-login'
      : isCodex
        ? 'custom-provider'
        : 'unknown';

    if (status.quota?.status === 'warning') {
      return make('quota-warning', 'quota-warning', 'none', { accountMode: mode });
    }

    return make(
      'ready',
      mode === 'local-login'
        ? 'ready-local-login'
        : mode === 'custom-provider'
          ? 'ready-custom-provider'
          : 'ready-generic',
      'none',
      { accountMode: mode },
    );
  }

  return make('checking', 'checking-initial', 'none');
}
