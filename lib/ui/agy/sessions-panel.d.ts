import React from 'react';
import type { AccountHealthSnapshot, AcpCapabilitiesSnapshot, McpBridgeSnapshot, SessionSummary, UsageTotals } from '../../core/agy-types.ts';
import type { SessionResetTarget } from './panel-actions.ts';
export interface SessionsPanelProps {
    notice: string;
    sessions: SessionSummary[];
    persistedSessions?: number | undefined;
    accounts: AccountHealthSnapshot[];
    capabilities?: AcpCapabilitiesSnapshot | undefined;
    mcpBridge?: McpBridgeSnapshot | undefined;
    usageTotals?: UsageTotals;
    busy: boolean;
    resettingSessions: boolean;
    sessionMsg: string;
    onResetSessions: (target: SessionResetTarget) => void;
}
export declare const SessionsPanel: React.NamedExoticComponent<SessionsPanelProps>;
