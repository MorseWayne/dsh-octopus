import type { Agent } from '@deepseek-ai/dsh-agent';
import type {
  AgyTimingPhase,
  DelegatedApprovalPolicy,
  LocalAgentContinuationMode,
  LocalAgentRunEvidence,
} from '../../core/agent-adapter.ts';
import type {
  LocalAgentImageAttachment,
  LocalAgentRunEventKind,
  LocalAgentTranscriptItem,
  LocalAgentWorktreeInfo,
} from '../../core/local-agent-runs.ts';
import type { LocalAgentId } from '../../core/local-agents.ts';
import type { OpenCodeExecutionTarget } from '../../core/opencode.ts';
import type { LoginIntent } from '../engines/opencode/native-login.ts';
import type { AgyAcpMcpServerSpec } from './agy-transcript.ts';
import type { CodexLiveTurnHandle } from './local-agent-codex-rpc.ts';

export type LiveTerminalPolicy = () => { allowWrite: boolean; reviewEnabled: boolean; active: boolean };

export interface LocalAgentStreamEvent {
  openCodeGrant?: LocalAgentRunEvidence['openCodeGrant'];
  promptAccepted?: true;
  changedFiles?: string[];
  kind: LocalAgentRunEventKind;
  /** Set only for an observed AGY native execute tool call. No arguments are recorded here. */
  agyTerminalRequested?: true;
  /** Agent version from this ACP connection's initialize response, not a cached probe. */
  agyCliVersion?: string;
  summary: string;
  detail?: string;
  threadId?: string;
  usage?: Record<string, unknown>;
  /** When true, updates token usage metadata only without appending to events or clearing activeTool. */
  usageOnly?: true;
  /** Optional rich transcript block (created or updated in place by `id`). */
  transcript?: LocalAgentTranscriptItem;
}

export interface LocalAgentBridgeBinding {
  /** Withdraw shared tools immediately when the turn is cancelled, before runner teardown. */
  revoke?(): void;
  readonly toolNames?: readonly string[];
  readonly serverName: string;
  toAcpMcpServer(options?: { preferHttp?: boolean; name?: string }): AgyAcpMcpServerSpec;
  toCodexServerConfig(): Record<string, unknown>;
}

export type { LocalAgentContinuationMode } from '../../core/agent-adapter.ts';

/** Single-use delivery at the user-message write boundary. Never serialize a body into a run. */
export type TurnSkill = <T>(model: string, signal: AbortSignal, submit: (body: string) => Promise<T>) => Promise<T>;

export interface LocalAgentExecutionRequest extends OpenCodeExecutionTarget, LoginIntent {
  sessionTitle?: string;
  runId?: string;
  ownerSessionId?: string;
  /** Last synchronous ownership check before writing an OpenCode prompt. */
  checkOpenCodeTurn?: () => void;
  /** Further narrow the anonymous read-only projection for a host edit proposal. */
  openCodeDirect?: true;
  openCodeNative?: LocalAgentWorktreeInfo;
  openCodeProposal?: { path: string; sha256: string };
  onAgyPhase?: (phase: AgyTimingPhase) => void;
  requireTaskReport?: boolean;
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
  turnSkill?: TurnSkill;
  images?: LocalAgentImageAttachment[];
  /** Separate system/developer instructions delivered via structured protocol channels. */
  systemInstructions?: string;
  /** Policy change notice prepended on thread resume when instructions changed mid-thread. */
  policyUpdateNotice?: string;
  /** Prior session summary prefix (WITHOUT the current prompt) used if a resumed thread expired on disk. */
  fallbackHistoryContext?: string;
  /** Complete fallback prompt (including prior turn summary and current prompt) if supplied directly. */
  fallbackHistoryPrompt?: string;
  cwd: string;
  allowWrite: boolean;
  /** Additional canonical read-only files/directories outside `cwd` permitted for this turn. */
  additionalReadRoots?: readonly string[];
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
  /** Optional live turn control handle (Codex `turn/steer` / `turn/interrupt`). */
  onLiveControl?: (control: CodexLiveTurnHandle | undefined) => void;
  onEvent?: (event: LocalAgentStreamEvent) => void;
}

export interface LocalAgentExecutionResult {
  /** Paths actually published by an isolated direct-write turn. */
  changedFiles?: string[];
  policyDenials?: number;
  response: string;
  durationMs: number;
  threadId?: string;
  usage?: Record<string, unknown>;
  continuationMode?: LocalAgentContinuationMode;
  resumedVia?: 'resume' | 'load';
  fastApplied?: boolean;
  systemDelivery?: 'meta_append' | 'prompt_prefix' | 'developer_instructions' | 'agents_md';
}
