import type { McpToolResult, McpTextContent } from '../../../../core/agy-mcp-result.ts';
import { type ReadPromptImage } from './prompt-builder.ts';
type ReceiptImage = {
    type: 'image-ref';
    ref: unknown;
    offloaded: boolean;
};
export interface HostToolReceipt {
    content: Array<McpTextContent | ReceiptImage>;
    isError: boolean;
}
/** Inspect the final rendered receipt only. JSON in text or nested structured output
 * is never interpreted as an attachment, and an ordinary user upload isn't a receipt. */
export declare function projectToolReceipt(raw: unknown, isError: unknown): HostToolReceipt;
export declare function receiptImageBudget(): (bytes: number) => boolean;
/** No I/O for ordinary text, errors, offloads or non-read_image tools. The exact
 * recorded session's positive ACP prompt image capability is a conservative gate;
 * MCP does not separately negotiate whether a client forwards tool images to its model. */
export declare function prepareMcpReceipt(receipt: HostToolReceipt, tool: string, imageCapable: boolean, read: ReadPromptImage | undefined, reserve: (bytes: number) => boolean, beginRead: () => AbortSignal): McpToolResult | Promise<McpToolResult>;
export {};
