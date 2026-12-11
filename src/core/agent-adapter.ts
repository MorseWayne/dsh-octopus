import { shellWorkspaceOperations, type WorkspaceOperations, type WorkspaceRequirements } from './local-task-capabilities.ts';
import type { LocalAgentQuotaInfo, LocalAgentSelectionMode, LocalAgentWritePolicy } from './local-agents.ts';
import type { BenchmarkCoverage } from './combination-benchmarks.ts';

export const DELEGATED_APPROVAL_POLICIES = ['auto', 'review', 'file-only'] as const;
export type DelegatedApprovalPolicy = typeof DELEGATED_APPROVAL_POLICIES[number];

export function isDelegatedApprovalPolicy(value: unknown): value is DelegatedApprovalPolicy {
  return DELEGATED_APPROVAL_POLICIES.some(policy => policy === value);
}
export type LocalAgentContinuationMode = 'new_thread' | 'resumed_thread' | 'restarted_with_history';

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

export type LocalAgentRunEvidence = {
  /** One entry per named AGY runner attempt in this turn, in account failover order. */
  agyAttemptTimings?: AgyAttemptTiming[];
  writeBoundary: 'read-only' | 'worktree' | 'workspace-write';
  approvalPolicy: DelegatedApprovalPolicy;
  /** New AGY read-only turns only. From this turn's ACP handshake and tool frames, never prompt text. */
  agyReadOnlyProbe?: { cliVersion?: string; observedTerminalRequest: boolean };
  accountId?: string;
  threadId?: string;
  continuationMode?: LocalAgentContinuationMode;
  resumedVia?: 'resume' | 'load';
  changedFiles?: string[];
  changedFilesTruncated?: boolean;
};

export type AgentId = string;
export const AGENT_ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;

export function isValidAgentId(value: unknown): value is AgentId {
  return typeof value === 'string' && AGENT_ID_PATTERN.test(value)
    && value !== 'constructor' && value !== 'prototype' && value !== '__proto__';
}

export interface AgentCapabilityManifest {
  readonly id: AgentId;
  readonly label: string;
  readonly atlasProvider: string;
  readonly multiAccount: boolean;
  readonly quotaGranularity: 'model-group' | 'account' | 'none';
  readonly workspaceOperations?: WorkspaceOperations;
  readonly supportsStrictReadOnly: boolean;
  readonly supportsWorktreeConfinement: boolean;
  readonly supportsNativeResume: boolean;
  readonly supportsLiveSteer: boolean;
  readonly supportsMcpBridge: readonly ('http' | 'stdio')[];
}

export const BUILTIN_AGENT_MANIFESTS = {
  codex: {
    id: 'codex', label: 'Codex CLI', atlasProvider: 'openai-codex', multiAccount: false,
    workspaceOperations: { readOnly: shellWorkspaceOperations, writable: shellWorkspaceOperations },
    quotaGranularity: 'account', supportsStrictReadOnly: true, supportsWorktreeConfinement: true,
    supportsNativeResume: true, supportsLiveSteer: true, supportsMcpBridge: ['stdio'],
  },
  agy: {
    id: 'agy', label: 'Antigravity (AGY)', atlasProvider: 'antigravity-acp', multiAccount: true,
    workspaceOperations: { readOnly: shellWorkspaceOperations, writable: shellWorkspaceOperations },
    quotaGranularity: 'model-group', supportsStrictReadOnly: true, supportsWorktreeConfinement: true,
    supportsNativeResume: true, supportsLiveSteer: false, supportsMcpBridge: ['http', 'stdio'],
  },
} as const satisfies Record<string, AgentCapabilityManifest>;

export type AgentQuotaHealth = 'ok' | 'warning' | 'exhausted' | 'unknown';

export interface AgentAccountStatus {
  /** Positively observed on this account. Absence is conclusive only for a complete inventory. */
  models?: readonly string[];
  modelsComplete?: boolean;
  unsupportedModels?: readonly string[];
  /** Only definitive observations. An empty array means the model accepts no effort. */
  modelEfforts?: Readonly<Record<string, readonly string[]>>;
  accountId: string;
  label?: string;
  signedIn: boolean;
  preferred?: boolean;
  quota?: LocalAgentQuotaInfo;
  quotaState?: AgentQuotaHealth;
  modelGroupQuotas?: Readonly<Record<string, AgentQuotaHealth>>;
}

export function inferModelQuotaGroup(modelId: string): string | undefined {
  return /^(gemini|claude)(?:[-\s]|$)/i.exec(modelId)?.[1]?.toLowerCase();
}

export interface TaskConstraints extends WorkspaceRequirements {
  writeMode?: LocalAgentWritePolicy;
  requiresWorktree?: boolean;
  requiresResume?: boolean;
  requiresStrictReadOnly?: boolean;
  requiresImage?: boolean;
  requiresMcpBridge?: boolean;
}

/** Requirements decidable without a live model or account catalog. */
export function missingManifestCapability(manifest: AgentCapabilityManifest | undefined, constraints?: TaskConstraints) {
  if (constraints?.requiresStrictReadOnly && !manifest?.supportsStrictReadOnly) return 'strict read-only';
  if (constraints?.requiresResume && !manifest?.supportsNativeResume) return 'native resume';
  if (constraints?.requiresMcpBridge && !manifest?.supportsMcpBridge.length) return 'an MCP bridge';
  if ((constraints?.requiresWorktree || constraints?.writeMode === 'worktree') && !manifest?.supportsWorktreeConfinement)
    return 'worktree confinement';
}

export interface RouteDecisionExplanation {
  summary: string;
  benchmarkCoverage?: BenchmarkCoverage;
  selectionMode: LocalAgentSelectionMode;
  chosen: { agent: AgentId; label: string; model: string; effort?: string; accountId?: string; quotaState: AgentQuotaHealth };
  excluded: Array<{
    agent: AgentId;
    accountId?: string;
    reason: 'disabled' | 'unavailable' | 'missing-capability' | 'account-mismatch' | 'account-exhausted' | 'quota-avoided' | 'model-mismatch';
    detail: string;
  }>;
}
