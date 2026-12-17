import { openCodeMessage, openCodeReady, openCodeResumeMethod, supportedOpenCodeVersion } from './opencode.ts';
import { shellWorkspaceOperations, unsupportedTurnInputs, type TurnInputCapabilities, type TurnInputRequirements,
  type WorkspaceOperations, type WorkspaceRequirement, type WorkspaceRequirements } from './local-task-capabilities.ts';
import type { LocalAgentStatus, LocalAgentQuotaInfo, LocalAgentSelectionMode, LocalAgentWritePolicy } from './local-agents.ts';
import type { BenchmarkCoverage } from './combination-benchmarks.ts';

export const DELEGATED_APPROVAL_POLICIES = ['auto', 'review', 'file-only'] as const;
export type DelegatedApprovalPolicy = typeof DELEGATED_APPROVAL_POLICIES[number];

export function isDelegatedApprovalPolicy(value: unknown): value is DelegatedApprovalPolicy {
  return DELEGATED_APPROVAL_POLICIES.some(policy => policy === value);
}
export type LocalAgentContinuationMode = 'new_thread' | 'forked_thread' | 'resumed_thread' | 'restarted_with_history';

/** Adapters may certify a model/effort rejection only before sending the first prompt. */
export class AccountModelUnsupportedError extends Error {
  readonly accountId: string;
  readonly model: string;
  readonly beforePrompt: boolean;

  constructor(accountId: string, model: string, message: string, beforePrompt: boolean) {
    super(message);
    this.name = 'AccountModelUnsupportedError';
    this.accountId = accountId;
    this.model = model;
    this.beforePrompt = beforePrompt;
  }
}

// Named-account execution only. All fields are elapsed milliseconds on one monotonic clock.
export type AgyAttemptTiming = {
  totalMs: number; // Runner entry through settlement, after route, worktree and bridge setup.
  startToReadyMs?: number; // ACP created or restored the session.
  readyToFirstActivityMs?: number; // First prompt-scoped message, thought, tool update or permission request.
  executionMs?: number; // Initial prompt through outcome handling, excluding recovery and teardown.
  recoveryMs?: number; // Bounded post-denial prompt and its outcome handling.
  teardownMs?: number; // ACP/lease and child cleanup through runner settlement.
};

export type AgyTimingPhase = 'ready' | 'execution' | 'activity' | 'recovery' | 'teardown';

export function createAgyAttemptTimer(now = () => performance.now()) {
  const start = now();
  const marks: Partial<Record<AgyTimingPhase, number>> = {};
  const elapsed = (from: number, to: number) => Math.round(to - from);
  return {
    mark(phase: AgyTimingPhase) {
      if (phase === 'activity' && (marks.execution === undefined || marks.teardown !== undefined)) return;
      marks[phase] ??= now();
    },
    finish(): AgyAttemptTiming {
      const end = now();
      const { ready, activity, execution, recovery, teardown } = marks;
      return {
        totalMs: elapsed(start, end),
        ...(ready !== undefined && { startToReadyMs: elapsed(start, ready) }),
        ...(ready !== undefined && activity !== undefined && { readyToFirstActivityMs: elapsed(ready, activity) }),
        ...(execution !== undefined && { executionMs: elapsed(execution, recovery ?? teardown ?? end) }),
        ...(recovery !== undefined && { recoveryMs: elapsed(recovery, teardown ?? end) }),
        ...(teardown !== undefined && { teardownMs: elapsed(teardown, end) }),
      };
    },
  };
}

/** JSON-serializable value for adapter-specific run evidence extensions. */
export type AdapterEvidenceValue =
  | string
  | number
  | boolean
  | null
  | AdapterEvidenceValue[]
  | { [key: string]: AdapterEvidenceValue };

/**
 * Generic namespaced extension slot for adapter-specific run evidence so new
 * executors (e.g. Generic ACP adapters) never need top-level fields on core types.
 */
export type AdapterEvidenceMap = { [adapterId: string]: { [key: string]: AdapterEvidenceValue } };

/**
 * Legacy built-in executor evidence fields retained for backward-compatible
 * deserialization of persisted `.runs/` and `.turns/` receipts.
 */
export type LegacyBuiltinRunEvidence = {
  /** One entry per named AGY runner attempt in this turn, in account failover order. */
  agyAttemptTimings?: AgyAttemptTiming[];
  /** Approved source for this attempt. Successful forks also report forked_thread. */
  openCodeFork?: { runId: string; turn: number };
  /** Authorization observed at prompt submission, never an assertion of tool use or a reusable grant. */
  openCodeGrant?: {
    nativeLogin?: true;
    liveSteer?: true;
    /** Kept for already persisted receipts. */
    teamQueries?: string[];
    skillSent: boolean;
    imageSent?: true;
    contextTools?: string[];
  };
  /** New AGY read-only turns only. From this turn's ACP handshake and tool frames, never prompt text. */
  agyReadOnlyProbe?: { cliVersion?: string; observedTerminalRequest: boolean };
};

export type LocalAgentRunEvidence = LegacyBuiltinRunEvidence & {
  writeBoundary: 'read-only' | 'worktree' | 'workspace-write';
  approvalPolicy: DelegatedApprovalPolicy;
  accountId?: string;
  threadId?: string;
  continuationMode?: LocalAgentContinuationMode;
  resumedVia?: 'resume' | 'load';
  changedFiles?: string[];
  changedFilesTruncated?: boolean;
  /** Open extension bag keyed by executor ID for non-core adapter evidence. */
  adapterEvidence?: AdapterEvidenceMap;
};

export type AgentId = string;
export const AGENT_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;

export function isValidAgentId(value: unknown): value is AgentId {
  return typeof value === 'string' && AGENT_ID_PATTERN.test(value)
    && value !== 'constructor' && value !== 'prototype' && value !== '__proto__';
}

export interface AgentCapabilityManifest extends TurnInputCapabilities {
  readonly id: AgentId;
  readonly label: string;
  readonly atlasProvider: string;
  readonly multiAccount: boolean;
  /** Stable selector for an unbound CLI turn, even with no managed inventory. */
  readonly implicitAccountId?: string;
  /** Keep an anonymous default; use stored credentials only on an explicit pin.
   * An advertised key is not proof of authentication or remaining quota. */
  readonly anonymousWithExplicitKeys?: true;
  readonly quotaGranularity: 'model-group' | 'account' | 'none';
  /** Defaults for adapters registered without a saved settings entry. */
  readonly defaultEnabled?: boolean;
  /** Default participation. OpenCode also supports a saved switch for eligible keyless and signed-in models. */
  readonly routingParticipation?: 'automatic' | 'explicit';
  /** HTTP support needs a successful adapter handshake and tools/list probe. */
  readonly mcpBridgeVerification?: 'http-handshake';
  readonly mcpBridgeScope?: 'read-only' | 'full';
  readonly workspaceOperations?: WorkspaceOperations;
  /** A prerequisite of this executor, even when the caller specified no constraints. */
  readonly executionBoundary?: 'confined' | 'read-only';
  readonly supportsStrictReadOnly: boolean;
  readonly supportsWorktreeConfinement: boolean;
  readonly supportsNativeResume: boolean;
  readonly supportsLiveSteer: boolean;
  readonly supportsMcpBridge: readonly ('http' | 'stdio')[];
}

export const BUILTIN_AGENT_MANIFESTS = {
  codex: {
    id: 'codex', label: 'Codex CLI', atlasProvider: 'openai-codex', multiAccount: false,
    // The app-server binding sends localImage blocks, but has no scoped extra read grant.
    supportsImageAttachments: true, supportsAdditionalReadRoots: false,
    workspaceOperations: { readOnly: shellWorkspaceOperations, writable: shellWorkspaceOperations },
    quotaGranularity: 'account', supportsStrictReadOnly: true, supportsWorktreeConfinement: true,
    supportsNativeResume: true, supportsLiveSteer: true, supportsMcpBridge: ['stdio'],
  },
  agy: {
    id: 'agy', label: 'Antigravity (AGY)', atlasProvider: 'antigravity-acp', multiAccount: true,
    supportsImageAttachments: true, supportsAdditionalReadRoots: true,
    workspaceOperations: { readOnly: shellWorkspaceOperations, writable: shellWorkspaceOperations },
    quotaGranularity: 'model-group', supportsStrictReadOnly: true, supportsWorktreeConfinement: true,
    supportsNativeResume: true, supportsLiveSteer: false, supportsMcpBridge: ['http', 'stdio'],
  },
  opencode: {
    id: 'opencode', label: 'OpenCode', atlasProvider: 'opencode', multiAccount: false, quotaGranularity: 'none',
    executionBoundary: 'confined', supportsImageAttachments: true, supportsAdditionalReadRoots: true,
    workspaceOperations: { readOnly: shellWorkspaceOperations, writable: shellWorkspaceOperations },
    defaultEnabled: false, routingParticipation: 'explicit', mcpBridgeVerification: 'http-handshake', mcpBridgeScope: 'full',
    supportsStrictReadOnly: true, supportsWorktreeConfinement: true, supportsNativeResume: true,
    supportsLiveSteer: false, supportsMcpBridge: ['http'],
  },
} as const satisfies Record<string, AgentCapabilityManifest>;

export function builtinManifest(id: string): AgentCapabilityManifest | undefined {
  if (Object.hasOwn(BUILTIN_AGENT_MANIFESTS, id)) return BUILTIN_AGENT_MANIFESTS[id as keyof typeof BUILTIN_AGENT_MANIFESTS];
}

export type AgentQuotaHealth = 'ok' | 'warning' | 'exhausted' | 'unknown';

/** Legacy OpenCode-specific account fields retained for persisted compatibility. */
export interface LegacyOpenCodeAccountFields {
  /** OpenCode projections contain no local source paths or credential material. */
  origin?: 'zen' | 'local';
  zenPaidUntil?: Readonly<Record<string, number>>;
}

export interface AgentAccountStatus extends LegacyOpenCodeAccountFields {
  /** Peer handshake for this account. No observation is distinct from a negative one. */
  supportsImageAttachments?: boolean;
  /** Positively observed on this account. Absence is conclusive only for a complete inventory. */
  models?: readonly string[];
  modelsComplete?: boolean;
  unsupportedModels?: readonly string[];
  /** Only definitive observations. An empty array means the model accepts no effort. */
  modelEfforts?: Readonly<Record<string, readonly string[]>>;
  /** Per-account observations take precedence over the combined model catalog. */
  modelCapabilities?: Readonly<Record<string, { imageInput?: boolean; fastTier?: boolean }>>;
  accountId: string;
  label?: string;
  /** Omitted when login has not been established (e.g. a stored key). */
  signedIn?: boolean;
  /** Never enter automatic account selection. */
  explicitOnly?: true;
  /** A selector for the original CLI channel. Never persist it as a managed identity. */
  implicit?: true;
  preferred?: boolean;
  /** Models explicitly routed to this account (e.g. AGY per-model/family routing rules with fallback: 'auto'). */
  preferredModels?: readonly string[];
  quota?: LocalAgentQuotaInfo;
  quotaState?: AgentQuotaHealth;
  modelGroupQuotas?: Readonly<Record<string, AgentQuotaHealth>>;
  /** Open extension bag for adapter-specific account metadata. */
  adapterMeta?: Readonly<Record<string, unknown>>;
}

export function inferModelQuotaGroup(modelId: string): string | undefined {
  return /^(gemini|claude)(?:[-\s]|$)/i.exec(modelId)?.[1]?.toLowerCase();
}

/** Legacy OpenCode-specific constraint flags retained for V3/tool schema compatibility. */
export interface LegacyOpenCodeConstraints {
  /** Preserve the automatic dispatch restrictions when smart routing submits an exact tuple. */
  requireFreeOpenCode?: boolean;
  /** Keep the signed-in model and recheck autoParticipate after Smart narrows the route. */
  requireAutomaticNativeOpenCode?: boolean;
}

export interface TaskConstraints extends WorkspaceRequirements, TurnInputRequirements, LegacyOpenCodeConstraints {
  writeMode?: LocalAgentWritePolicy;
  requiresWorktree?: boolean;
  requiresResume?: boolean;
  requiresStrictReadOnly?: boolean;
  requiresImage?: boolean;
  requiresMcpBridge?: boolean;
}

export function requiresMcpHandshake(manifest: AgentCapabilityManifest | undefined): boolean {
  return !!manifest && (manifest.mcpBridgeVerification ?? builtinManifest(manifest.id)?.mcpBridgeVerification) === 'http-handshake';
}

export function effectiveMcpTransports(manifest: AgentCapabilityManifest | undefined, status?: LocalAgentStatus): AgentCapabilityManifest['supportsMcpBridge'] {
  if (manifest?.id === 'opencode' && (!openCodeReady(status) || !status?.declared?.httpMcp)) return [];
  if (requiresMcpHandshake(manifest)) {
    return status?.available && status.verifiedMcpBridge === 'http' ? ['http'] : [];
  }
  return manifest?.supportsMcpBridge ?? [];
}

/** Host implementations available for the registered executor. A probe cannot add a binding. */
export function hostMcpBridgeKind(executor: string | undefined, manifest: AgentCapabilityManifest | undefined) {
  if (!manifest) return 'none';
  if (executor !== manifest.id) return 'unwired';
  if (executor === 'opencode') {
    return manifest.executionBoundary === 'confined' && manifest.supportsMcpBridge.length ? 'shared' : 'opencode-context';
  }
  if (manifest.mcpBridgeScope === 'read-only') return 'unwired';
  // Any confined executor (including custom Generic ACP adapters) declaring HTTP MCP support
  // is wired through the shared loopback MCP bridge; transport verification is enforced separately
  // by `effectiveMcpTransports`.
  if (manifest.executionBoundary === 'confined' && manifest.supportsMcpBridge.length) return 'shared';
  if (requiresMcpHandshake(manifest)) return 'unwired';
  return manifest.supportsMcpBridge.length ? 'shared' : 'none';
}

export function openCodeNativeManifest(manifest: AgentCapabilityManifest | undefined): AgentCapabilityManifest | undefined {
  return manifest && { ...manifest, supportsWorktreeConfinement: true,
    workspaceOperations: { readOnly: manifest.workspaceOperations?.readOnly ?? [], writable: shellWorkspaceOperations } };
}

/** Shared by ranking and admission. A live executor can lose confinement after discovery. */
export function executorRefusal(id: string, manifest: AgentCapabilityManifest | undefined,
  boundary: LocalAgentWritePolicy, needs?: TurnInputRequirements, nativeOpenCode = false) {
  const label = manifest?.label ?? id;
  const policy = manifest?.executionBoundary ?? builtinManifest(id)?.executionBoundary;
  if (policy === 'read-only' && boundary !== 'read-only' && !(id === 'opencode' && nativeOpenCode)) return `${label} requires read-only execution.`;
  if (policy === 'confined' && !(boundary === 'read-only' ? manifest?.supportsStrictReadOnly : manifest?.supportsWorktreeConfinement))
    return `${label} requires a live confined child session for ${boundary} execution. Restore confinement before retrying.`;
  return executorInputRefusal(id, manifest, needs);
}

export function executorInputRefusal(id: string, manifest: AgentCapabilityManifest | undefined, needs?: TurnInputRequirements) {
  if (!needs?.requiresAdditionalReadRoots && !needs?.requiresImageAttachment) return;
  const bridge = hostMcpBridgeKind(id, manifest);
  // Inline attachments need no host bridge. Extra filesystem access still requires a compatible binding.
  const legacyOpenCode = id === 'opencode' && manifest?.executionBoundary !== 'confined';
  const inputs = legacyOpenCode || manifest?.id !== id ? undefined
    : bridge === 'unwired' ? { supportsImageAttachments: manifest.supportsImageAttachments === true } : manifest;
  return unsupportedTurnInputs(manifest?.label ?? id, inputs, needs);
}

/** The login adapter supplies the query bridge. Only a successful isolated
 * execution probe on this CLI can add the optional command tool. */
export function openCodeReadOperations(manifest: AgentCapabilityManifest | undefined, status: LocalAgentStatus): WorkspaceOperations {
  const ops = manifest?.workspaceOperations?.readOnly ?? [];
  const readOnly = ops.filter(op => op !== 'requiresShell');
  if (manifest?.id === 'opencode' && status.id === manifest.id && status.signedIn !== false &&
      status.declared?.httpMcp && status.verifiedReadOnlyShell === true &&
      readOnly.includes('requiresDirectoryListing') && readOnly.includes('requiresWorkspaceSearch'))
    return { readOnly: shellWorkspaceOperations, writable: [] };
  return { readOnly, writable: [] };
}

/** Expose verified transports on status.manifest for callers that read the legacy probe result. */
export function projectProbeStatus(manifest: AgentCapabilityManifest, status: LocalAgentStatus): LocalAgentStatus {
  if (manifest.id === 'opencode') {
    const available = openCodeReady(status);
    const confinedWritable = available && manifest.executionBoundary === 'confined' && manifest.supportsWorktreeConfinement;
    const projection = available && status.declared?.httpMcp && status.models.some(m =>
      m.openCode?.origin === 'native' && m.openCode.workspaceTool);
    const transports = effectiveMcpTransports(manifest, status);
    const { verifiedMcpBridge, ...base } = status;
    const missingModelsOnly = status.available && !available && status.enabled && !status.code &&
      supportedOpenCodeVersion(status.version) && !!status.declared && status.models.length === 0;
    return { ...base, available,
      ...(status.available && !available && status.enabled && !status.code && {
        code: missingModelsOnly ? 'opencode_model' : 'opencode_handshake',
        error: openCodeMessage(missingModelsOnly ? 'opencode_model' : 'opencode_handshake'),
      }),
      ...(verifiedMcpBridge && transports.length && { verifiedMcpBridge }),
      manifest: { ...manifest, supportsMcpBridge: transports,
        ...(manifest.workspaceOperations && { workspaceOperations: confinedWritable
          ? manifest.workspaceOperations
          : projection ? openCodeReadOperations(manifest, status) : { readOnly: [], writable: [] } }),
        supportsLiveSteer: available && manifest.supportsLiveSteer,
        supportsNativeResume: available && manifest.supportsNativeResume && !!openCodeResumeMethod(status.declared) } };
  }
  return { ...status, manifest: requiresMcpHandshake(manifest)
    ? { ...manifest, supportsMcpBridge: effectiveMcpTransports(manifest, status) } : manifest };
}

/** Requirements decidable without a live model or account catalog. */
export function missingManifestCapability(manifest: AgentCapabilityManifest | undefined, constraints?: TaskConstraints, status?: LocalAgentStatus) {
  if (constraints?.requiresStrictReadOnly && !manifest?.supportsStrictReadOnly) return 'strict read-only';
  if (constraints?.requiresResume && (!manifest?.supportsNativeResume ||
      (manifest.id === 'opencode' && (!openCodeReady(status) || !openCodeResumeMethod(status?.declared))))) return 'native resume';
  if (constraints?.requiresMcpBridge) {
    if (!effectiveMcpTransports(manifest, status).length) return 'an MCP bridge';
    const kind = hostMcpBridgeKind(status?.id ?? manifest?.id, manifest);
    if (kind !== 'shared' && kind !== 'opencode-context') return 'a compatible host tool bridge';
  }
  if ((constraints?.requiresWorktree || constraints?.writeMode === 'worktree') && !manifest?.supportsWorktreeConfinement)
    return 'worktree confinement';
}

export function manifestRefusal(manifest: AgentCapabilityManifest | undefined, constraints: TaskConstraints | undefined, status: LocalAgentStatus) {
  const missing = missingManifestCapability(manifest, constraints, status);
  if (!missing) return;
  if (manifest?.id === 'opencode' && missing === 'native resume') return openCodeMessage('opencode_resume');
  if (manifest?.id === 'opencode' && missing === 'an MCP bridge') return openCodeMessage('opencode_mcp_handshake');
  if (missing === 'a compatible host tool bridge') return `${status.label} has no compatible host tool bridge.`;
  if (missing === 'an MCP bridge' && requiresMcpHandshake(manifest))
    return `Required ${status.label} HTTP MCP handshake failed or tools/list was not confirmed.`;
  return `${status.label} cannot satisfy task constraints. This turn requires ${missing}.`;
}

export interface RouteDecisionExplanation {
  summary: string;
  benchmarkCoverage?: BenchmarkCoverage;
  selectionMode: LocalAgentSelectionMode;
  chosen: { agent: AgentId; label: string; model: string; effort?: string; unavailableEffort?: string; accountId?: string; quotaState: AgentQuotaHealth };
  excluded: Array<{
    agent: AgentId;
    model?: string;
    accountId?: string;
    missingOperations?: WorkspaceRequirement[];
    reason: 'disabled' | 'unavailable' | 'missing-capability' | 'account-mismatch' | 'account-exhausted' | 'quota-avoided' | 'model-mismatch' | 'account-unsupported';
    detail: string;
  }>;
}
