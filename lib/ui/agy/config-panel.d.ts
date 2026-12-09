import React from 'react';
import { type EffectiveMcpToolPolicy } from '../../core/agy-mcp-tool-policy.ts';
import { type AcpModelOption, type GeoFenceMode, type McpToolCatalogSnapshot, type ReviewProviderOption, type StatusSnapshot } from '../../core/agy-types.ts';
import { type SessionResetTarget } from './panel-actions.ts';
export type Operation = 'save' | 'resetConfig' | 'resetSessions' | null;
export interface FormBaseline {
    mcpBridge: boolean;
    mcpToolPolicy: EffectiveMcpToolPolicy;
    quotaAwareScheduling: boolean;
    geoFenceMode: GeoFenceMode;
    defaultModel: string;
    defaultEffort: string;
    autoReviewProvider: string;
    autoReviewModel: string;
    autoReviewEffort: string;
    agyBin: string;
    workspaceRoot: string;
    idleMinutes: string;
    timeoutSeconds: string;
}
export declare function baselineFromConfig(config: StatusSnapshot['config'] | undefined): FormBaseline;
/** Native fieldset semantics lock all descendant controls, including any future configuration fields. */
export declare function ConfigFieldset({ operation, hidden, onEdit, children, }: {
    operation: Operation;
    hidden?: boolean;
    onEdit: () => void;
    children?: React.ReactNode;
}): React.ReactNode;
export interface ConfigPanelProps {
    config: StatusSnapshot['config'];
    hasPersistedConfig: boolean;
    models: AcpModelOption[];
    reviewProviders: ReviewProviderOption[];
    mcpToolCatalog?: McpToolCatalogSnapshot | undefined;
    activeSessionCount: number;
    operation: Operation;
    refreshingModels: boolean;
    setOperation: (op: Operation) => void;
    onRefreshModels?: (() => void) | undefined;
    onResetSessions: (target: SessionResetTarget) => void;
    applyStatus: (next: StatusSnapshot) => void;
    onDirtyChange?: (dirty: boolean) => void;
}
export declare const ConfigPanel: React.NamedExoticComponent<ConfigPanelProps>;
