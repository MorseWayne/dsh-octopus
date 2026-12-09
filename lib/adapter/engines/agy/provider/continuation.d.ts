import { type AcpRunRecording, type MidTurnMessage } from './run-store.ts';
import { type HostToolReceipt } from './tool-receipt.ts';
interface ContinuationBlock {
    readonly type: string;
    readonly toolCallId?: unknown;
    readonly text?: string;
    readonly content?: unknown;
    readonly isError?: unknown;
}
export interface ContinuationMessage {
    readonly role: string;
    readonly id?: string;
    readonly source?: {
        readonly kind?: string;
        readonly form?: string;
    };
    readonly toolCallId?: unknown;
    readonly isError?: unknown;
    readonly content: readonly ContinuationBlock[];
}
export declare function continuationSource(message: ContinuationMessage | undefined): string;
/** A delayed ACP receipt alone cannot start another prompt after its recording was retired. */
export declare function endsWithAcpReceipt(messages: readonly ContinuationMessage[]): boolean;
interface ToolReceipt {
    readonly itemIndex: number;
    readonly result: HostToolReceipt;
}
interface Continuation {
    readonly toolResults: ToolReceipt[];
    readonly midTurnMessages: MidTurnMessage[];
}
/** Both routing and result delivery use this one scan, bound to the outstanding host step. */
export declare function detectContinuation(messages: readonly ContinuationMessage[], rec: AcpRunRecording | undefined, hasHostTurn?: boolean): Continuation | null;
export {};
