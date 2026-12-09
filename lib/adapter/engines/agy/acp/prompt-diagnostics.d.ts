import type { RequestPermissionParams, RequestPermissionResult, SessionUpdatePayload } from './protocol.ts';
export declare const PROMPT_ACTIVITY_UPDATES: ReadonlySet<string>;
export declare function normalizeStopReason(value: unknown): string;
export declare function diagnosticAuxiliaryPurpose(purpose?: string): string;
export declare function logDiagnostic(log: ((msg: string) => void) | undefined, msg: string): void;
type ToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';
/** One physical prompt. Detach its live permission listener before retaining these counters for late frames. */
export declare class PromptDiagnostics {
    textChunks: number;
    textChars: number;
    textCharsSinceTool: number;
    thoughtChunks: number;
    thoughtChars: number;
    permissionRequests: number;
    allowed: number;
    denied: number;
    cancelled: number;
    otherSelections: number;
    lateUpdates: number;
    lateActivityUpdates: number;
    lateTextChars: number;
    droppedToolFrames: number;
    completed: number;
    failed: number;
    unfinished: number;
    reverseMcpCalls: number;
    responded: boolean;
    readonly runId: string;
    onToolPermission: ((id: string, allowed: boolean) => void) | undefined;
    constructor(runId: string, onToolPermission?: (id: string, allowed: boolean) => void);
    tool(previous: ToolStatus | undefined, next: ToolStatus | undefined): void;
    observe(update: SessionUpdatePayload): void;
    late(update: SessionUpdatePayload): void;
    permission(req: RequestPermissionParams, { outcome }: RequestPermissionResult): void;
    summary(log: ((msg: string) => void) | undefined, context: {
        sessionKey: string;
        accountId: string;
        model: string;
        mode: string;
        preset: string;
        approval: string;
    }, stopReason: string, aborted: boolean): void;
}
export {};
