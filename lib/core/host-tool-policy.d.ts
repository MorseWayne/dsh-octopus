export declare const LOCAL_AGENT_HOST_TOOLS_PATH = "api/team-router/local-agents/host-tools";
export declare const MNEMON_READ_ONLY_TOOLS: readonly ["mnemon_recall", "mnemon_related", "mnemon_document_search", "mnemon_memory_bodies", "mnemon_status"];
export declare const MNEMON_BLOCKED_WRITE_TOOLS: readonly ["mnemon_runtime_memory", "mnemon_remember", "mnemon_document_create", "mnemon_document_manage", "mnemon_memory_body_create", "mnemon_memory_body_update", "mnemon_memory_body_merge", "mnemon_link", "mnemon_forget", "mnemon_view_action", "mnemon_subagent_result"];
export declare const SKILL_BRIDGE_TOOLS: readonly ["skill"];
export declare const READ_ONLY_HELPER_TOOLS: readonly ["web_fetch", "read_image"];
export declare const MAX_ALLOWED_HOST_TOOLS = 128;
export declare const HOST_TOOL_NAME_RE: RegExp;
export type HostToolPresetGroup = 'skills' | 'readOnlyHelpers';
export type HostToolSourceKind = 'dsh-builtin' | 'mcp' | 'plugin';
export type HostToolGroupId = 'preset:skills' | 'preset:readOnlyHelpers' | 'dsh:builtin' | `plugin:${string}` | `mcp:${string}` | 'other_plugins';
export interface HostToolLocalizedText {
    en?: string;
    zh?: string;
}
export interface HostToolOriginHint {
    kind: 'dsh-builtin' | 'plugin';
    packageName?: string;
    groupTitles?: HostToolLocalizedText;
    groupDescriptions?: HostToolLocalizedText;
}
export interface HostToolCatalogItem {
    name: string;
    description: string;
    sourceKind: HostToolSourceKind;
    groupId: HostToolGroupId;
    groupLabel: string;
    serverName?: string;
    packageName?: string;
    groupTitles?: HostToolLocalizedText;
    groupDescriptions?: HostToolLocalizedText;
    preset?: HostToolPresetGroup;
    readOnlySafe?: boolean;
    defaultRecommended?: boolean;
}
export interface HostToolCatalogResponse {
    tools: HostToolCatalogItem[];
}
export interface LocalAgentHostCapabilitiesConfig {
    enabled: boolean;
    mnemonReadOnly: boolean;
    skills: boolean;
    readOnlyHelpers: boolean;
    allowedTools: string[];
    allowWhitelistInReadOnly: boolean;
}
export declare function createDefaultHostCapabilitiesConfig(): LocalAgentHostCapabilitiesConfig;
export declare function effectiveHostCapabilitiesConfig(cfg?: LocalAgentHostCapabilitiesConfig): LocalAgentHostCapabilitiesConfig;
export declare function isHostToolGroupId(value: unknown): value is HostToolGroupId;
export declare function getHostToolPreset(name: string): HostToolPresetGroup | undefined;
export declare function isPresetHostTool(name: string): boolean;
export declare function isMnemonReadOnlyTool(name: string): boolean;
export declare function isUnshareableHostTool(name: string): boolean;
export declare function parseMcpToolServerName(name: string): string | undefined;
export declare function classifyShareableHostTool(name: string, description?: string, origin?: HostToolOriginHint): HostToolCatalogItem | undefined;
export declare function resolvePermittedBridgeToolNames(availableNames: Iterable<string>, config: LocalAgentHostCapabilitiesConfig | undefined, readOnlyRun: boolean): Set<string>;
