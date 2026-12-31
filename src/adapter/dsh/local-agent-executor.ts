import type { Agent } from '@deepseek-ai/dsh-agent';
import type {
  AgyTimingPhase,
  DelegatedApprovalPolicy,
  LocalAgentContinuationMode,
} from '../../core/agent-adapter.ts';
import type {
  LocalAgentImageAttachment,
  LocalAgentStreamEvent,
  LocalPendingQuestion,
} from '../../core/local-agent-runs.ts';
import type { LocalAgentId, NativeStorage } from '../../core/local-agents.ts';
import type { AgyAcpMcpServerSpec } from './agy-transcript.ts';

export type LiveTerminalPolicy = () => { allowWrite: boolean; reviewEnabled: boolean; active: boolean };

export type { LocalAgentStreamEvent } from '../../core/local-agent-runs.ts';

export interface LocalAgentBridgeBinding {
  hasToolRequest?(): boolean;
  /** Withdraw the previous attempt's credentials synchronously, only while unused. */
  rotateForRetry?(): boolean;
  readonly hostToolNames?: readonly string[];
  startUsage?(): void;
  readonly skillGrant?: AbortSignal;
  /** Aborted when the last read-only Mnemon tool is withdrawn. */
  readonly memoryGrant?: AbortSignal;
  checkGrants?(): void;
  /** Withdraw shared tools immediately when the turn is cancelled, before runner teardown. */
  revoke?(): void;
  /** Latest structured question recorded via `ask_coordinator` during this turn, if any. */
  pendingQuestion?(): LocalPendingQuestion | undefined;
  readonly toolNames?: readonly string[];
  readonly serverName: string;
  toAcpMcpServer(options?: { preferHttp?: boolean; name?: string }): AgyAcpMcpServerSpec;
  toCodexServerConfig(): Record<string, unknown>;
}

export type { LocalAgentContinuationMode } from '../../core/agent-adapter.ts';

/** Only not_sent proves that retrying cannot duplicate the input. */
export type LiveSteerResult = { status: 'accepted' | 'not_sent' | 'unknown' };

export interface LocalAgentLiveControl {
  /** Legacy boolean handles may still return false when delivery is unknown. */
  steer?(promptText: string, images?: LocalAgentImageAttachment[]): Promise<LiveSteerResult | boolean>;
  interrupt(): Promise<void>;
}

export interface LocalAgentExecutionRequest {
  nativeStorage?: NativeStorage;
  inheritHostConfig?: boolean;
  stateDir?: string;
  autoArchive?: boolean;
  hasQueuedPrompts?: boolean | (() => boolean);
  sessionTitle?: string;
  runId?: string;
  ownerSessionId?: string;
  onAgyPhase?: (phase: AgyTimingPhase) => void;
  /** Live project and eligibility check carried only on the replacement attempt. */
  agyRetryEligible?: (accountId: string) => boolean;
  requireTaskReport?: boolean;
  /** Host-selected, per-turn read-only analysis under the coordinator preset. */
  coordinatorAnalysis?: true;
  agent: LocalAgentId;
  parentAgent?: Agent;
  inWorktree?: boolean;
  approvalPolicy?: DelegatedApprovalPolicy;
  requiresStrictReadOnly?: boolean;
  requiresImage?: boolean;
  requiresMcpBridge?: boolean;
  accountId?: string;
  routeSummary?: string;
  /** Empty for in-process adapters without an executable. */
  command: string;
  cliModel: string;
  cliEffort?: string;
  prompt: string;
  images?: LocalAgentImageAttachment[];
  /** Separate system/developer instructions delivered via structured protocol channels. */
  systemInstructions?: string;
  /** Policy change notice prepended on thread resume when instructions changed mid-thread. */
  policyUpdateNotice?: string;
  /** Prior session summary prefix (WITHOUT the current prompt) used if a resumed thread expired on disk. */
  fallbackHistoryContext?: string;
  /** Read optional evidence only after the peer proves the original thread is gone. */
  resolveFallbackHistory?: () => Promise<string>;
  /** Complete fallback prompt (including prior turn summary and current prompt) if supplied directly. */
  fallbackHistoryPrompt?: string;
  cwd: string;
  allowWrite: boolean;
  /** Additional canonical read-only files/directories outside `cwd` permitted for this turn. */
  additionalReadRoots?: readonly string[];
  /** True when the owning DSH session explicitly grants `danger-full-access`. */
  hostFullAccess?: boolean;
  /** Set only from the live DSH Auto preset, never from tool arguments or saved run evidence. */
  codexAutoReview?: true;
  agyPermissionReview?: boolean;
  agyLiveTerminalPolicy?: LiveTerminalPolicy;
  timeoutMs: number;
  /** Time between SIGTERM and forced termination. */
  killGraceMs?: number;
  signal: AbortSignal;
  /** Optional existing CLI thread/conversation ID to continue in-place. */
  resumeThreadId?: string;
  /** A reviewed repair may only execute on the inspected task's native thread. */
  requireOriginalThread?: boolean;
  /** 1-based turn index so resumed turns generate distinct transcript item IDs. */
  turnIndex?: number;
  /** Codex Fast Mode preference (`true` = priority, `false` = default standard speed, `undefined` = inherit). */
  fastMode?: boolean;
  /** Whether the selected Codex model advertises the `priority` service tier. */
  modelSupportsFastTier?: boolean;
  /** Optional per-turn DSH loopback MCP capability bridge. */
  capabilityBridge?: LocalAgentBridgeBinding;
  /** Synchronous persistence gate immediately before the first prompt submission. Throw to prevent it. */
  onPromptSending?: () => void;
  onLiveControl?: (control: LocalAgentLiveControl | undefined) => void;
  onEvent?: (event: LocalAgentStreamEvent) => void;
}

export interface LocalAgentExecutionResult {
  /** Paths actually published by an isolated direct-write turn. */
  changedFiles?: string[];
  policyDenials?: number;
  pendingQuestion?: LocalPendingQuestion;
  response: string;
  durationMs: number;
  threadId?: string;
  usage?: Record<string, unknown>;
  continuationMode?: LocalAgentContinuationMode;
  resumedVia?: 'resume' | 'load';
  fastApplied?: boolean;
  systemDelivery?: 'meta_append' | 'prompt_prefix' | 'developer_instructions' | 'agents_md';
}
