import type { Context } from '@deepseek-ai/cordis';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import type { AcpSessionPool, DelegatedTurnOptions } from './session-pool.ts';
type Agent = NonNullable<ToolExecution['agent']>;
export interface ReadOnlyRequest {
    parent: Agent;
    accountId: string;
    model: string;
    cwd: string;
    prompt: string;
    signal: AbortSignal;
}
export interface ReadOnlyReceipt {
    accountId: string;
    model: string;
    cwd: string;
    text: string;
    acpSessionId: string;
}
/** Native DSH read-only denies filesystem writes. Host-readable files remain visible to the OS process. */
export interface AgyAcpDelegation {
    readonly version: 1;
    runReadOnly(request: ReadOnlyRequest): Promise<ReadOnlyReceipt>;
}
declare module '@deepseek-ai/cordis' {
    interface Context {
        agyAcpDelegation: AgyAcpDelegation;
    }
}
export declare function registerDelegation(ctx: Context, pool: AcpSessionPool): {
    runReadOnly: (request: ReadOnlyRequest, options?: DelegatedTurnOptions) => Promise<{
        usage?: import("../acp/protocol.ts").AcpUsage;
        resumedVia?: "resume" | "load";
        accountId: string;
        model: string;
        cwd: string;
        text: string;
        acpSessionId: string;
    }>;
    runWorktree: (request: ReadOnlyRequest & {
        inWorktree?: boolean;
    }, options?: DelegatedTurnOptions) => Promise<{
        usage?: import("../acp/protocol.ts").AcpUsage;
        resumedVia?: "resume" | "load";
        accountId: string;
        model: string;
        cwd: string;
        text: string;
        acpSessionId: string;
    }>;
};
export {};
