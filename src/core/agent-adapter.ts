import { shellWorkspaceOperations, unsupportedTurnInputs, type TurnInputCapabilities, type TurnInputRequirements,
  type WorkspaceOperations, type WorkspaceRequirement, type WorkspaceRequirements } from './local-task-capabilities.ts';
import type { LocalAgentStatus, LocalAgentQuotaInfo, LocalAgentSelectionMode, LocalAgentWritePolicy } from './local-agents.ts';
import { LocalTurnFailure } from './local-turn-failure.ts';

export const DELEGATED_APPROVAL_POLICIES = ['auto', 'review', 'file-only'] as const;
export type DelegatedApprovalPolicy = typeof DELEGATED_APPROVAL_POLICIES[number];
export type DelegatedApprovalMode = Exclude<DelegatedApprovalPolicy, 'review'>;

/** Legacy review disables terminal execution. Use the same mode in routing and ACP. */
export function normalizeDelegatedApproval(policy?: DelegatedApprovalPolicy): DelegatedApprovalMode {
  return policy === 'file-only' || policy === 'review' ? 'file-only' : 'auto';
}

export function isDelegatedApprovalPolicy(value: unknown): value is DelegatedApprovalPolicy {
  return DELEGATED_APPROVAL_POLICIES.some(policy => policy === value);
}
export type LocalAgentContinuationMode = 'new_thread' | 'forked_thread' | 'resumed_thread' | 'restarted_with_history';

/** Account selection failed before submitting the prompt. */
export class AccountModelUnsupportedError extends Error {
  readonly accountId: string;
  readonly model: string;
  readonly beforePrompt: boolean;
  readonly code?: 'SIGNED_OUT' | 'QUOTA_EXHAUSTED';

  constructor(accountId: string, model: string, message: string, beforePrompt: boolean, code?: AccountModelUnsupportedError['code']) {
    super(message);
    this.name = 'AccountModelUnsupportedError';
    this.accountId = accountId;
    this.model = model;
    this.beforePrompt = beforePrompt;
    if (code) this.code = code;
  }
}

/** A verified project block during credential acquisition or a native rejection before execution. */
export class AgyProjectLimitError extends LocalTurnFailure {
  override readonly code = 'QUOTA_EXHAUSTED';
  readonly accountId: string;
  readonly model: string;
  /** Only a named lease can certify that the same profile is still blocked solely by project cooldown. */
  readonly leaseStillBlocked?: () => boolean;
  get phase(): 'lease' | 'native' { return this.leaseStillBlocked ? 'lease' : 'native'; }
  /** Bound by the embedded adapter. Project identities stay inside the adapter. */
  retryAccounts?: () => ReadonlySet<string>;

  constructor(accountId: string, model: string, message: string, leaseStillBlocked?: () => boolean) {
    super('upstream', message);
    this.name = 'AgyProjectLimitError';
    if (leaseStillBlocked) this.leaseStillBlocked = leaseStillBlocked;
    this.accountId = accountId;
    this.model = model;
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
  /** Host tools granted at turn startup, excluding bridge control endpoints. */
  sharedHostTools?: string[];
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
} as const satisfies Record<string, AgentCapabilityManifest>;

export function builtinManifest(id: string): AgentCapabilityManifest | undefined {
  if (Object.hasOwn(BUILTIN_AGENT_MANIFESTS, id)) return BUILTIN_AGENT_MANIFESTS[id as keyof typeof BUILTIN_AGENT_MANIFESTS];
}

export type AgentQuotaHealth = 'ok' | 'warning' | 'exhausted' | 'unknown';

export interface AgentAccountStatus {
  /** Peer handshake for this account. No observation is distinct from a negative one. */
  supportsImageAttachments?: boolean;
  /** Positively observed on this account. Absence is conclusive only for a complete inventory. */
  models?: readonly string[];
  modelsComplete?: boolean;
  unsupportedModels?: readonly string[];
  /** Only definitive observations. An empty array means the model accepts no effort. */
  modelEfforts?: Readonly<Record<string, readonly string[]>>;
  /** Positive evidence only. Unlisted efforts still require confirmation on the peer. */
  advertisedEfforts?: Readonly<Record<string, readonly string[]>>;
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

export interface TaskConstraints extends WorkspaceRequirements, TurnInputRequirements {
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
  if (requiresMcpHandshake(manifest)) {
    return status?.available && status.verifiedMcpBridge === 'http' ? ['http'] : [];
  }
  return manifest?.supportsMcpBridge ?? [];
}

/** Host implementations available for the registered executor. A probe cannot add a binding. */
export function hostMcpBridgeKind(executor: string | undefined, manifest: AgentCapabilityManifest | undefined) {
  if (!manifest) return 'none';
  if (executor !== manifest.id) return 'unwired';
  if (manifest.mcpBridgeScope === 'read-only') return 'unwired';
  // Any confined executor (including custom Generic ACP adapters) declaring HTTP MCP support
  // is wired through the shared loopback MCP bridge; transport verification is enforced separately
  // by `effectiveMcpTransports`.
  if (manifest.executionBoundary === 'confined' && manifest.supportsMcpBridge.length) return 'shared';
  if (requiresMcpHandshake(manifest)) return 'unwired';
  return manifest.supportsMcpBridge.length ? 'shared' : 'none';
}

/** Shared by ranking and admission. A live executor can lose confinement after discovery. */
export function executorRefusal(id: string, manifest: AgentCapabilityManifest | undefined,
  boundary: LocalAgentWritePolicy, needs?: TurnInputRequirements) {
  const label = manifest?.label ?? id;
  const policy = manifest?.executionBoundary ?? builtinManifest(id)?.executionBoundary;
  if (policy === 'read-only' && boundary !== 'read-only') return `${label} requires read-only execution.`;
  if (policy === 'confined' && !(boundary === 'read-only' ? manifest?.supportsStrictReadOnly : manifest?.supportsWorktreeConfinement))
    return `${label} requires a live confined child session for ${boundary} execution. Restore confinement before retrying.`;
  return executorInputRefusal(id, manifest, needs);
}

export function executorInputRefusal(id: string, manifest: AgentCapabilityManifest | undefined, needs?: TurnInputRequirements) {
  if (!needs?.requiresAdditionalReadRoots && !needs?.requiresImageAttachment) return;
  const bridge = hostMcpBridgeKind(id, manifest);
  // Inline attachments need no host bridge. Extra filesystem access still requires a compatible binding.
  const inputs = manifest?.id !== id ? undefined
    : bridge === 'unwired' ? { supportsImageAttachments: manifest.supportsImageAttachments === true } : manifest;
  return unsupportedTurnInputs(manifest?.label ?? id, inputs, needs);
}

/** Expose verified transports on status.manifest for callers that read the legacy probe result. */
export function projectProbeStatus(manifest: AgentCapabilityManifest, status: LocalAgentStatus): LocalAgentStatus {
  return { ...status, manifest: requiresMcpHandshake(manifest)
    ? { ...manifest, supportsMcpBridge: effectiveMcpTransports(manifest, status) } : manifest };
}

/** Requirements decidable without a live model or account catalog. */
export function missingManifestCapability(manifest: AgentCapabilityManifest | undefined, constraints?: TaskConstraints, status?: LocalAgentStatus) {
  if (constraints?.requiresStrictReadOnly && !manifest?.supportsStrictReadOnly) return 'strict read-only';
  if (constraints?.requiresResume && !manifest?.supportsNativeResume) return 'native resume';
  if (constraints?.requiresMcpBridge) {
    if (!effectiveMcpTransports(manifest, status).length) return 'an MCP bridge';
    const kind = hostMcpBridgeKind(status?.id ?? manifest?.id, manifest);
    if (kind !== 'shared') return 'a compatible host tool bridge';
  }
  if ((constraints?.requiresWorktree || constraints?.writeMode === 'worktree') && !manifest?.supportsWorktreeConfinement)
    return 'worktree confinement';
}

export function manifestRefusal(manifest: AgentCapabilityManifest | undefined, constraints: TaskConstraints | undefined, status: LocalAgentStatus) {
  const missing = missingManifestCapability(manifest, constraints, status);
  if (!missing) return;
  if (missing === 'a compatible host tool bridge') return `${status.label} has no compatible host tool bridge.`;
  if (missing === 'an MCP bridge' && requiresMcpHandshake(manifest))
    return `Required ${status.label} HTTP MCP handshake failed or tools/list was not confirmed.`;
  return `${status.label} cannot satisfy task constraints. This turn requires ${missing}.`;
}

export interface RouteDecisionExplanation {
  summary: string;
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
