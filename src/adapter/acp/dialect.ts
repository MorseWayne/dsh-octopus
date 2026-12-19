import type { LocalAgentImageAttachment, LocalAgentStreamEvent, LocalPendingQuestion } from '../../core/local-agent-runs.ts';
import type { AcpClient } from './client.ts';
import type {
  AcpMcpServerSpec,
  InitializeResult,
  SessionLoadResult,
  SessionNewResult,
  SessionResumeResult,
} from './protocol.ts';
import type { ConfinementMode, ConfinementSpec } from '../sandbox/types.ts';
import type { DelegatedApprovalMode } from './delegated-policy.ts';

export interface AcpDelegatedTurnInput {
  readonly cwd: string;
  readonly prompt: string;
  readonly images?: readonly LocalAgentImageAttachment[] | undefined;
  readonly model: string;
  readonly effort?: string | undefined;
  readonly mode: ConfinementMode;
  readonly approvalMode?: DelegatedApprovalMode | undefined;
  readonly resumeThreadId?: string | undefined;
  readonly turnIndex?: number | undefined;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly additionalReadRoots?: readonly string[] | undefined;
  readonly hostFullAccess?: boolean | undefined;
  readonly bridgeServerName?: string | undefined;
  readonly bridgeTools?: readonly string[] | undefined;
  readonly mcpServers?: ((supportsHttp: boolean) => AcpMcpServerSpec[]) | undefined;
  readonly onSessionReady?: ((threadId: string, cliVersion?: string) => void) | undefined;
  readonly onPromptSending?: (() => void) | undefined;
  readonly onEvent?: ((event: LocalAgentStreamEvent) => void) | undefined;
  readonly onPolicyDenial?: ((detail: { sequence: number; tool: string; reason: string }) => void) | undefined;
  readonly onLiveControl?: ((control: { interrupt(): Promise<void> } | undefined) => void) | undefined;
}

export interface AcpDialectLaunch {
  readonly command: string[];
  readonly env: NodeJS.ProcessEnv;
  readonly confinement: ConfinementSpec;
  readonly cleanup?: (() => Promise<void>) | undefined;
}

export interface AcpDialect {
  readonly id: string;
  readonly minimumVersion?: string | undefined;
  readonly clientInfo?: { readonly name: string; readonly version: string } | undefined;
  buildLaunch(input: AcpDelegatedTurnInput): Promise<AcpDialectLaunch>;
  verifyHandshake?(init: InitializeResult, input: AcpDelegatedTurnInput): void;
  configureSession?(
    client: AcpClient,
    sessionId: string,
    session: SessionNewResult | SessionLoadResult | SessionResumeResult,
    input: AcpDelegatedTurnInput,
  ): Promise<void>;
  mapError?(error: unknown, signal?: AbortSignal): Error;
}

export interface AcpDelegatedTurnResult {
  readonly response: string;
  readonly threadId: string;
  readonly cliVersion?: string | undefined;
  readonly resumedVia?: 'load' | 'resume' | undefined;
  readonly usage?: Record<string, number> | undefined;
  readonly policyDenials: number;
  readonly durationMs: number;
  readonly pendingQuestion?: LocalPendingQuestion | undefined;
}
