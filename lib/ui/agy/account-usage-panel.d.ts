import React from 'react';
import type { AccountHealthSnapshot, AccountUsageSnapshot, AccountUsageWindowKey, StatusSnapshot } from '../../core/agy-types.ts';
export interface AccountUsagePanelProps {
    accounts: AccountHealthSnapshot[];
    accountUsage?: AccountUsageSnapshot | undefined;
    applyStatus: (next: StatusSnapshot) => void;
}
interface PanelState {
    range: AccountUsageWindowKey;
    reset: 'idle' | 'confirm' | 'pending' | 'done' | 'failed';
    error?: string | undefined;
}
export declare const initialUsagePanel: PanelState;
export declare function renderAccountUsagePanel({ accountUsage, accounts, applyStatus }: AccountUsagePanelProps, state: PanelState, setState: (next: PanelState) => void): React.ReactNode;
export declare const AccountUsagePanel: React.NamedExoticComponent<AccountUsagePanelProps>;
export {};
