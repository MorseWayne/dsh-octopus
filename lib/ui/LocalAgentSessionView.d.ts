import * as React from 'react';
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
export declare function LocalAgentSessionInner({ runId, t, workbench }: {
    runId: string;
    t: Translate;
    workbench?: boolean;
}): React.JSX.Element;
