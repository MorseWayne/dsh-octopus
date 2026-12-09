import * as React from 'react';
import { type LocalAgentRunSnapshot } from '../core/local-agent-runs.ts';
import type { Translate } from './settings-copy.ts';
export interface LocalAgentSidebarTabProps {
    t: Translate;
    useTabInfo: () => {
        tab: {
            contentId: string;
        };
    };
}
export declare function LocalAgentSessionTabTitle({ t, useTabInfo }: LocalAgentSidebarTabProps): React.JSX.Element;
export declare function LocalAgentSessionView({ t, useTabInfo }: LocalAgentSidebarTabProps): React.JSX.Element;
export declare function LocalAgentSessionInner({ runId, t, workbench, onRequestDelete, parentSessionTitle }: {
    runId: string;
    t: Translate;
    workbench?: boolean;
    onRequestDelete?: (run: LocalAgentRunSnapshot) => void;
    parentSessionTitle?: string | undefined;
}): React.JSX.Element;
