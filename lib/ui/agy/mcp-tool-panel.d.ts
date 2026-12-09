import React from 'react';
import { type EffectiveMcpToolPolicy, type ReplaceGroupId, type ReplaceGroupMode, type SupplementGroupId, type SupplementGroupMode, type ToolExposureMode } from '../../core/agy-mcp-tool-policy.ts';
import type { McpToolCatalogSnapshot } from '../../core/agy-types.ts';
export interface LivePolicyBudget {
    eagerCount: number;
    lazyCount: number;
    offCount: number;
    estimatedEagerBytes: number;
    budgetBytes: number;
    willCompact: boolean;
    countsByGroup: Record<string, number>;
}
export declare function computeLivePolicyBudget(catalog: McpToolCatalogSnapshot | undefined, policy: EffectiveMcpToolPolicy): LivePolicyBudget;
export interface McpToolPolicyPanelProps {
    enabled: boolean;
    policy: EffectiveMcpToolPolicy;
    catalog?: McpToolCatalogSnapshot | undefined;
    onChangeGroup: (groupId: SupplementGroupId, mode: SupplementGroupMode) => void;
    onChangeReplace: (groupId: ReplaceGroupId, mode: ReplaceGroupMode) => void;
    onChangeOverride: (toolName: string, mode: ToolExposureMode | '') => void;
    onApplyPreset?: (policy: EffectiveMcpToolPolicy) => void;
    onClearOverrides: () => void;
    onResetPolicyDefaults: () => void;
}
export declare const McpToolPolicyPanel: React.NamedExoticComponent<McpToolPolicyPanelProps>;
