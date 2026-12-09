import type { AcpToolCallUpdate } from '../acp/protocol.ts';
import { type ToolCallView, type ToolDefinition, type ToolResult, type ToolResultView } from '@deepseek-ai/dsh-tools';
import { type AcpRunStore, type MergedToolCall, type NormalizedLocation } from './run-store.ts';
export interface MirrorToolInput {
    run: string;
    step: number;
    toolCallId?: string;
    tool?: string | undefined;
    title?: string | undefined;
    kind?: string;
    input?: unknown;
    locations?: NormalizedLocation[] | undefined;
}
export type LosslessJson = string | number | boolean | null | LosslessJson[] | {
    [key: string]: LosslessJson;
};
/** Preserve small JSON; for oversized input retain only useful display fields. */
export declare function compactDisplayInput(raw: unknown, maxBytes?: number): LosslessJson | undefined;
export declare function largeEditPresentation(tc: MergedToolCall): {
    locations?: NormalizedLocation[];
    input: {
        editCount?: number;
        EndLine?: number;
        StartLine?: number;
        Path: string;
        bodyOmitted: boolean;
    } | {
        editCount?: number;
        EndLine?: number;
        StartLine?: number;
        pathLabel: string;
        bodyOmitted: boolean;
    } | {
        editCount?: number;
        EndLine?: number;
        StartLine?: number;
        bodyOmitted: boolean;
    };
} | undefined;
export declare function locateUniqueSnippetLine(filePath: string, snippet: string, from?: number, to?: number, workspaceRoot?: string): number | undefined;
/** Run once on sanitized start-frame input, before storing mirror locations. */
export declare function createPreEditLocator(workspaceRoot?: string, includeEditsArray?: boolean): (tc: AcpToolCallUpdate) => NormalizedLocation[] | undefined;
export declare function capturePreEditLocations(tc: AcpToolCallUpdate, workspaceRoot?: string): NormalizedLocation[] | undefined;
export declare function presentMirrorCall(args: MirrorToolInput): ToolCallView;
export declare function presentMirrorResult(args: MirrorToolInput, result: ToolResult): ToolResultView;
/**
 * Defines the synthetic DSH mirror tool (`agy_acp_tool`).
 * Awaits live completion of the underlying ACP tool call and projects native DSH cards
 * (`terminal`, `diff`, `read`, `search`, `web`, `generic`).
 */
export declare function defineAgyAcpMirrorTool(runs: AcpRunStore): ToolDefinition;
