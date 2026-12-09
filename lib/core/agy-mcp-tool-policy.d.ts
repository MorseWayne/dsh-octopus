export declare const DSH_DISCOVER_TOOLS_NAME = "dsh_discover_tools";
export declare const DSH_CALL_TOOL_NAME = "dsh_call_tool";
/**
 * Antigravity (`agy acp`) injects per-tool wrapper overhead onto every MCP tool declaration
 * (`mcp_<server>_<name>`, server attribution line, and the synthetic `toolSummary` parameter),
 * and silently evicts the largest eager MCP tools once total declaration size crosses ~64 KiB.
 */
export declare const AGY_PER_TOOL_OVERHEAD_BYTES = 280;
export declare const DEFAULT_MAX_EAGER_SCHEMA_BYTES = 52000;
/** Estimated bytes occupied by the two built-in meta-gateway tools (`dsh_discover_tools` + `dsh_call_tool`). */
export declare const META_GATEWAY_ESTIMATED_BYTES = 1850;
export declare const MAX_TOOL_OVERRIDES = 200;
export declare const TOOL_NAME_RE: RegExp;
export type SupplementGroupId = 'memory_core' | 'delivery_skills' | 'documents_office' | 'goals_teams_workflow' | 'memory_admin' | 'media_system' | 'other_plugins';
export type ReplaceGroupId = 'subagents' | 'web_search' | 'file_ops' | 'shell_jobs' | 'planning_schedule';
export type ToolGroupId = SupplementGroupId | ReplaceGroupId;
export type SupplementGroupMode = 'eager' | 'lazy' | 'off';
export type ReplaceGroupMode = 'native' | 'replace' | 'lazy';
export type ToolExposureMode = 'eager' | 'lazy' | 'off';
export interface McpToolPolicyConfig {
    groups?: Partial<Record<SupplementGroupId, SupplementGroupMode>>;
    replace?: Partial<Record<ReplaceGroupId, ReplaceGroupMode>>;
    overrides?: Record<string, ToolExposureMode>;
}
export interface SupplementGroupMeta {
    readonly id: SupplementGroupId;
    readonly kind: 'supplement';
    readonly label: string;
    readonly description: string;
    readonly defaultMode: SupplementGroupMode;
    readonly tools: readonly string[];
}
export interface ReplaceGroupMeta {
    readonly id: ReplaceGroupId;
    readonly kind: 'replace';
    readonly label: string;
    readonly description: string;
    readonly nativeLabel: string;
    readonly defaultMode: ReplaceGroupMode;
    readonly tools: readonly string[];
    readonly replacementGuidance: string;
}
export declare const SUPPLEMENT_GROUPS: readonly SupplementGroupMeta[];
export declare const SUBAGENT_REPLACEMENT_GUIDANCE = "When host instructions (such as task-category model routing, smart routing, local-first routing, or Agent Teams) direct you to delegate or coordinate via `local_agent_delegate`, `local_agent_status`, `local_agent_result`, `local_agent_cancel`, `smart_subagent`, `reviewed_subagent`, `subagent`, `subagent_fork`, `team_route_delegate`, `list_agents`, `wait_agent`, `send_message`, or `list_subagent_models`, call the bridged DSH `dsh-tools` MCP tool (for example `mcp_dsh-tools_local_agent_delegate`, `mcp_dsh-tools_smart_subagent`, or `mcp_dsh-tools_subagent`) instead of Antigravity's native `invoke_subagent`, so host routing policies, local CLI agents, and cross-provider models take effect.";
export declare const REPLACE_GROUPS: readonly ReplaceGroupMeta[];
export declare const SUPPLEMENT_GROUP_IDS: Set<string>;
export declare const REPLACE_GROUP_IDS: Set<string>;
export declare function isSupplementGroupId(v: string): v is SupplementGroupId;
export declare function isReplaceGroupId(v: string): v is ReplaceGroupId;
export declare function isToolExposureMode(v: unknown): v is ToolExposureMode;
export declare function isReplaceGroupMode(v: unknown): v is ReplaceGroupMode;
export declare function classifyDshTool(toolName: string): SupplementGroupMeta | ReplaceGroupMeta;
export interface EffectiveMcpToolPolicy {
    groups: Record<SupplementGroupId, SupplementGroupMode>;
    replace: Record<ReplaceGroupId, ReplaceGroupMode>;
    overrides: Record<string, ToolExposureMode>;
}
export declare function resolveEffectiveMcpToolPolicy(policy?: McpToolPolicyConfig | null, legacyExposeOverlappingTools?: boolean): EffectiveMcpToolPolicy;
export declare function resolveToolExposure(toolName: string, effective: EffectiveMcpToolPolicy): {
    mode: ToolExposureMode;
    group: SupplementGroupMeta | ReplaceGroupMeta;
    replacedNative: boolean;
    overridden: boolean;
};
export declare function compactMcpToolPolicy(policy?: McpToolPolicyConfig | null): McpToolPolicyConfig | undefined;
export declare function validateMcpToolPolicyInput(raw: unknown): {
    ok: true;
    value: McpToolPolicyConfig;
} | {
    ok: false;
    error: string;
};
/** Collects replacement prompt guidance lines for active `'replace'` groups that have available DSH tools. */
export declare function buildActiveReplacementGuidance(effective: EffectiveMcpToolPolicy, availableToolNames?: ReadonlySet<string> | null): string[];
export interface LazyCatalogBriefItem {
    name: string;
    description?: string | undefined;
}
/** Formats a compact prompt index of on-demand DSH tools exposed via `dsh_discover_tools` / `dsh_call_tool`. */
export declare function buildLazyToolCatalogGuidance(lazyTools: readonly LazyCatalogBriefItem[], maxChars?: number): string | null;
export declare function estimateToolSchemaBytes(tool: {
    name: string;
    description?: string | undefined;
    inputSchema?: Record<string, unknown> | undefined;
}, perToolOverhead?: number): number;
export declare function equalEffectiveMcpToolPolicy(a: EffectiveMcpToolPolicy, b: EffectiveMcpToolPolicy): boolean;
export type McpToolPolicyPresetId = 'balanced' | 'dsh_first' | 'minimal';
export interface McpToolPolicyPreset {
    readonly id: McpToolPolicyPresetId;
    readonly label: string;
    readonly description: string;
    readonly policy: McpToolPolicyConfig;
}
export declare const MCP_TOOL_POLICY_PRESETS: readonly McpToolPolicyPreset[];
export declare function matchMcpPolicyPreset(policy: EffectiveMcpToolPolicy): McpToolPolicyPresetId | null;
export declare function firstLineSummary(text: string | undefined, maxChars?: number): string;
