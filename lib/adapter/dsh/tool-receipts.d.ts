import type { ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools';
import { DispatchReceiptError } from '../../core/dispatch-receipt.ts';
/** Evidence only from this exact tool body. A gate that skips it has no witness. */
export declare class ToolReceipts {
    private readonly witnessed;
    set(exec: Readonly<ToolExecution>, receipt: DispatchReceiptError | {
        name: string;
        executionId?: string;
    }): void;
    readonly finalizeContent: NonNullable<ToolDefinition['finalizeContent']>;
}
