import { type Stats } from 'node:fs';
import type { AcpRpcError } from './client.ts';
import type { AcpUsage, SessionPromptResult } from './protocol.ts';
export type TurnOutcomeFailureKind = 'quota' | 'thinking_signature_corrupt' | 'geo' | 'tos' | 'account_verification' | 'provider_error';
export interface TurnOutcomeFailure {
    readonly kind: TurnOutcomeFailureKind;
    readonly code: string;
    readonly message: string;
    readonly retryable: boolean;
    readonly sessionBroken: boolean;
    readonly resetAt?: number | undefined;
    readonly transientNotFound?: boolean;
}
interface ObservedLastStep {
    readonly type: number;
    readonly payload: Uint8Array | null;
    readonly reachedModel: boolean;
}
export interface ManagedPathResult {
    readonly path: string;
    readonly info: Stats;
}
/**
 * Verifies every segment below canonical `rootDir` exists with expected type and is NOT a symlink.
 * Prevents following a symlink into another session's SQLite DB or an arbitrary host file.
 */
export declare function resolveManagedProfilePath(rootDir: string, segments: readonly string[], kind: 'file' | 'directory'): ManagedPathResult | undefined;
/** Parses Go `time.Duration` strings such as `1h2m3.5s` or `450ms` into milliseconds. */
export declare function parseGoDurationMs(raw: string): number | undefined;
export declare function extractResetAtMs(text: string, nowMs?: number): number | undefined;
export declare function isInvalidThinkingSignatureError(error: unknown): boolean;
/** The agy prompt RPC can wrap Google's 400 in -32603/Internal error. Only accept a
 * standalone provider diagnostic, never assistant prose, tool output or arbitrary nested JSON. */
export declare function isCorruptedThoughtSignatureRpc(error: AcpRpcError): boolean;
/**
 * Evaluates a completed `session/prompt` result together with the latest SQLite trajectory step
 * (if any) added during that prompt.
 */
export declare function evaluateTurnOutcome(stopReason: string, step: ObservedLastStep | undefined, nowMs?: number): TurnOutcomeFailure | undefined;
/**
 * Fallback classifier for turns where `agy` cannot persist `ERROR_MESSAGE` steps into its SQLite
 * trajectory DB (e.g. under `bwrap --ro-bind / /`) and instead emits a single inline
 * `⚠ <STATUS> (code NNN): ...` warning chunk with zero model tokens and `stopReason: "end_turn"`.
 */
export declare function evaluateInlineWarningFallback(stopReason: string, inlineText: string | undefined, hasThoughtOrTool: boolean, usage: AcpUsage | undefined, nowMs?: number): TurnOutcomeFailure | undefined;
export interface TurnOutcomeWatcher {
    check(result: SessionPromptResult): TurnOutcomeFailure | undefined;
}
/**
 * Watches a session's native Antigravity SQLite log across one `session/prompt` turn so upstream
 * API errors disguised as chat text + `end_turn` (or `stopReason: "refusal"`) are surfaced cleanly.
 */
export declare function createTurnOutcomeWatcher(sessionId: string, env?: NodeJS.ProcessEnv, candidateAppDataDirs?: readonly string[]): TurnOutcomeWatcher;
export {};
