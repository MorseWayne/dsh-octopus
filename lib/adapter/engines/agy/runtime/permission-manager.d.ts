import type { AcpToolCallUpdate, PermissionOption, RequestPermissionParams, RequestPermissionResult } from '../acp/protocol.ts';
/** Native Antigravity user questions share `session/request_permission`, identified by `interaction_` id prefix. */
export declare function isInteractionQuestion(req: RequestPermissionParams): boolean;
/** Extracts `agy.security.warning` metadata attached by agy to high-impact approval options. */
export declare function extractSecurityWarning(option: PermissionOption): string | undefined;
/** Strictly identifies ACP tool frames targeting this plugin's own `dsh-tools` reverse MCP server. */
export declare function isDshReverseMcpToolCall(tc: Pick<AcpToolCallUpdate, 'name' | 'title' | 'kind' | 'rawInput' | 'args'>): boolean;
/** Extract a tool name only from an identified reverse-MCP wrapper, never from arbitrary prose. */
export declare function dshReverseMcpToolName(tc: Parameters<typeof isDshReverseMcpToolCall>[0]): string | undefined;
/** Strictly identifies requests targeting this plugin's own `dsh-tools` reverse MCP server. */
export declare function isDshReverseMcpRequest(req: RequestPermissionParams): boolean;
export interface FilePolicy {
    mode: 'read-only' | 'workspace-write' | 'danger-full-access';
    workspaceRoot: string;
    additionalWritableRoots?: readonly string[];
    sessionId: string;
}
export interface SessionPolicy extends FilePolicy {
    preset: string;
    approval: 'ask' | 'never';
}
/** Only exact, single-use grants are safe: a later request may see a different DSH policy. */
export declare const cancelled: () => RequestPermissionResult;
export declare function policyKey(policy: SessionPolicy): string;
export declare class SessionPolicyChangedError extends Error {
    constructor();
}
/** A confined native turn can finish when the host widens its filesystem boundary.
 * Native permission callbacks must still satisfy both policies. */
export declare function canFinishConfinedTurn(original: SessionPolicy, current: SessionPolicy): boolean;
/**
 * Fail-closed extraction of ALL file targets across `locations`, `rawInput`, and `args`.
 * Returns `null` if any source is malformed, contains unparsed patch/path keys, or yields no targets.
 */
export declare function extractEditTargets(req: RequestPermissionParams): string[] | null;
/**
 * Fail-closed extraction of file/directory targets for read/search requests.
 * Returns `null` if any source is malformed or contains unparsed path/patch keys; returns `[]` if no explicit path was supplied.
 */
export declare function extractReadTargets(req: RequestPermissionParams): string[] | null;
export declare function isWithinRoots(targets: readonly string[], workspaceRoot: string, additionalRoots?: readonly string[]): boolean;
/** Checks whether a single path segment names a sensitive config, repo-admin, or credential entry. */
export declare function isSensitivePathSegment(segment: string): boolean;
/**
 * Fail-closed check whether any resolved target path touches a sensitive segment (e.g. `.git/`, `.ssh/`,
 * shell RC files, or credential dotfiles) relative to the authorized workspace roots.
 */
export declare function hasSensitiveTargetInRoots(targets: readonly string[], workspaceRoot: string, additionalRoots?: readonly string[]): boolean;
export interface HighRiskCommandMatch {
    readonly category: string;
    readonly reason: string;
}
export interface ExtractedExecuteCommand {
    readonly fullCmd: string;
    readonly displayCmd: string;
    readonly cwd?: string | undefined;
    readonly bytes: number;
    readonly hasDangerousEnv: boolean;
}
export declare const DANGEROUS_ENV_KEYS: Set<string>;
/** Fail-closed extraction of command metadata across `rawInput` and `args`. */
export declare function extractExecuteCommand(req: RequestPermissionParams): ExtractedExecuteCommand | null;
/** Assess whether a shell command hits any high-risk guard requiring human confirmation. */
export declare function assessCommandRisk(command: string): HighRiskCommandMatch | null;
/** Human-readable approval reason with explicit truncation warnings and zero silent size denials. */
export declare function formatApprovalReason(req: RequestPermissionParams): string;
export type NativeAutoReviewResult = {
    readonly decision: 'allow';
    readonly risk: 'low' | 'medium';
} | {
    readonly decision: 'deny';
    readonly risk: 'medium' | 'high';
    readonly reason?: string;
} | {
    readonly decision: 'error';
    readonly reason: string;
};
export type NativeAutoReviewer = (req: RequestPermissionParams, policy: SessionPolicy, signal: AbortSignal) => Promise<NativeAutoReviewResult>;
export interface DecidePermissionOptions {
    /** True only when this plugin attached its own `dsh-tools` reverse MCP bridge to the ACP session. */
    hasReverseMcpBridge?: boolean;
    /** Optional LLM auto-reviewer used for native ACP permission requests under DSH `auto` preset. */
    autoReview?: NativeAutoReviewer;
}
export declare function hasSecurityWarning(req: RequestPermissionParams): boolean;
export declare function isSafeAutoWorkspaceRead(req: RequestPermissionParams, p: SessionPolicy): boolean;
export declare function decidePermission(req: RequestPermissionParams, readPolicy: () => SessionPolicy, ask: (reason: string) => Promise<string>, signal: AbortSignal, launchPolicy?: SessionPolicy, choose?: (req: RequestPermissionParams) => Promise<string | undefined>, opts?: DecidePermissionOptions): Promise<RequestPermissionResult>;
