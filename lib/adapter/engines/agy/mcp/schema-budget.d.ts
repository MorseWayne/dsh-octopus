import { AGY_PER_TOOL_OVERHEAD_BYTES, DEFAULT_MAX_EAGER_SCHEMA_BYTES } from '../../../../core/agy-mcp-tool-policy.ts';
export { AGY_PER_TOOL_OVERHEAD_BYTES, DEFAULT_MAX_EAGER_SCHEMA_BYTES };
export interface BridgeToolSchema {
    name: string;
    description?: string | undefined;
    inputSchema?: Record<string, unknown> | undefined;
}
export interface NormalizedBridgeTool {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
}
export interface SchemaBudgetResult {
    tools: NormalizedBridgeTool[];
    compacted: boolean;
    originalEstimatedBytes: number;
    finalEstimatedBytes: number;
}
export declare function normalizeBridgeTool(tool: BridgeToolSchema): NormalizedBridgeTool;
export declare function estimateAgyMcpBytes(tools: readonly NormalizedBridgeTool[], perToolOverhead?: number): number;
export declare function truncateDescriptionText(text: string, maxChars: number): string;
export declare function compactToolsForAgyBudget(tools: readonly NormalizedBridgeTool[], maxEstimatedBytes?: number, perToolOverhead?: number): SchemaBudgetResult;
