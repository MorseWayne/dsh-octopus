import { type PromptDiagnostics } from './prompt-diagnostics.ts';
import type { AuthenticateParams, AuthenticateResult, InitializeParams, InitializeResult, RequestPermissionParams, RequestPermissionResult, SessionLoadParams, SessionLoadResult, SessionNewParams, SessionNewResult, SessionPromptParams, SessionPromptResult, SessionResumeParams, SessionResumeResult, SessionSetConfigOptionParams, SessionSetConfigOptionResult, SessionUpdateNotification, SessionUpdatePayload } from './protocol.ts';
export type PermissionHandler = (params: RequestPermissionParams) => Promise<RequestPermissionResult> | RequestPermissionResult;
export type UpdateListener = (update: SessionUpdatePayload) => void;
export interface AcpClientOptions {
    bin: string;
    /** Exact arguments, including the acp subcommand (possibly wrapped by the DSH sandbox). */
    args?: string[];
    cwd?: string | undefined;
    env?: NodeJS.ProcessEnv | undefined;
    defaultTimeoutMs?: number;
    clientInfo?: {
        name: string;
        version: string;
    };
    onPermission?: PermissionHandler | undefined;
    /** Native wrappers may print OAuth state to either pipe, even after the RPC resolves. */
    privateAuthDiagnostics?: boolean;
    onLog?: ((msg: string) => void) | undefined;
    onExit?: ((code: number | null, signal: NodeJS.Signals | null, client: AcpClient) => void) | undefined;
    /** Called on real stdio close, including spawn errors and caller-initiated disposal. */
    onClose?: () => void;
}
export declare class AcpRpcError extends Error {
    readonly code: number;
    readonly data?: unknown;
    constructor(code: number, message: string, data?: unknown);
}
export declare class AcpTimeoutError extends Error {
    readonly method: string;
    readonly timeoutMs: number;
    readonly stderrTail: string;
    constructor(method: string, timeoutMs: number, stderrTail?: string);
}
export declare class AcpProcessExitError extends Error {
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly stderrTail: string;
    readonly causeError?: string;
    constructor(code: number | null, signal: NodeJS.Signals | null, stderrTail?: string, causeError?: string);
}
/**
 * Bidirectional JSON-RPC 2.0 client over stdio for `agy acp`.
 * Supports concurrent pending requests, server-initiated permission callbacks,
 * per-session `session/update` streaming subscriptions, and sanitized exit/timeout diagnostics.
 */
export declare class AcpClient {
    private child;
    private stopChild?;
    private rl;
    private spawnedPid?;
    get pid(): number | undefined;
    private lastResponse?;
    private warnedUnmatched;
    private nextId;
    private readonly pending;
    private readonly sessionListeners;
    private readonly globalListeners;
    private hideRawDiagnostics;
    private stderrRing;
    private stderrBytes;
    private stderrTotalChars;
    private stderrBaseOffset;
    private closed;
    private disposedByCaller;
    private exitSettled;
    private exitFallbackTimer;
    private lastExitError;
    private readonly opts;
    constructor(opts: AcpClientOptions);
    get isRunning(): boolean;
    get recentStderr(): string;
    /** Monotonic character offset into this client's stderr stream for per-turn slicing. */
    stderrOffset(): number;
    /** Returns retained stderr written since `offset` (clamped if older chunks rolled off the ring). */
    readStderrSince(offset: number): string;
    start(): void;
    onSessionUpdate(sessionId: string, listener: UpdateListener): () => void;
    onAnyUpdate(listener: (notif: SessionUpdateNotification) => void): () => void;
    request<T>(method: string, params?: unknown, timeoutMs?: number, options?: {
        sessionId?: string | undefined;
        inactivity?: boolean;
        diagnostics?: PromptDiagnostics | undefined;
    }): Promise<T>;
    private armPendingTimer;
    /** Pause the inactivity watchdog on an active prompt (e.g. while a delegated DSH tool/approval runs). */
    pauseSessionTimer(sessionId: string): () => void;
    private touchSessionTimers;
    notify(method: string, params?: unknown): void;
    initialize(params?: Partial<InitializeParams>): Promise<InitializeResult>;
    authenticate(params: AuthenticateParams | AuthenticateParams['methodId']): Promise<AuthenticateResult>;
    sessionNew(params: SessionNewParams): Promise<SessionNewResult>;
    sessionLoad(params: SessionLoadParams): Promise<SessionLoadResult>;
    sessionResume(params: SessionResumeParams): Promise<SessionResumeResult>;
    sessionSetConfigOption(params: SessionSetConfigOptionParams): Promise<SessionSetConfigOptionResult>;
    sessionPrompt(params: SessionPromptParams, timeoutMs?: number, diagnostics?: PromptDiagnostics): Promise<SessionPromptResult>;
    sessionCancel(sessionId: string): void;
    sessionClose(sessionId: string): Promise<Record<string, never>>;
    dispose(reason?: Error): void;
    private settleProcessTermination;
    private handleLine;
    private handleServerRequest;
    private writeResponse;
    private writeError;
    private failAllPending;
}
