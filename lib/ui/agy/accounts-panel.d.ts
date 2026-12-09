import React from 'react';
import type { AccountHealthSnapshot, AcpModelOption, GeoFenceMode, ModelAccountRoutingConfig, StatusSnapshot } from '../../core/agy-types.ts';
import { type LoginSessionSnapshot, type ManualEnterpriseLoginState } from './enterprise-login-state.ts';
export declare const WINDOWS_ENTERPRISE_NOTICE = "\u539F\u751F Windows \u5BBF\u4E3B\u6682\u4E0D\u652F\u6301\u4F01\u4E1A\u53F7\u7EC8\u7AEF\u767B\u5F55\uFF0C\u65E0\u6CD5\u751F\u6210\u767B\u5F55\u547D\u4EE4\u3002\u5EFA\u8BAE\u5728 Linux \u4E0A\u8FD0\u884C DSH\uFF1B\u4E2A\u4EBA\u7F51\u9875\u767B\u5F55\u5C1A\u672A\u5728\u539F\u751F Windows \u5B8C\u6574\u9A8C\u8BC1\u3002";
export interface AccountsPanelProps {
    accounts: AccountHealthSnapshot[];
    accountUsage?: StatusSnapshot['accountUsage'] | undefined;
    models?: AcpModelOption[];
    modelAccountRouting?: ModelAccountRoutingConfig | undefined;
    refreshingModels?: boolean | undefined;
    onRefreshModels?: (() => void) | undefined;
    preferredAccountId?: string | null | undefined;
    geoFenceMode?: GeoFenceMode | undefined;
    agyFound?: boolean;
    serverPlatform?: string | undefined;
    activeLogin?: LoginSessionSnapshot | null | undefined;
    applyStatus: (next: StatusSnapshot) => void;
}
export interface ManualEnterpriseLoginPanelProps {
    manualLogin: ManualEnterpriseLoginState;
    copiedCommand: boolean;
    refreshing: boolean;
    feedback: string;
    onCopyCommand: () => void;
    onRefreshAuth: () => void;
    onClose: () => void;
}
export declare function ManualEnterpriseLoginPanel({ manualLogin, copiedCommand, refreshing, feedback, onCopyCommand, onRefreshAuth, onClose, }: ManualEnterpriseLoginPanelProps): React.ReactNode;
export declare const AccountsPanel: React.NamedExoticComponent<AccountsPanelProps>;
