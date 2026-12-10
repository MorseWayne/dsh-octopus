import * as React from 'react';
import type { Translate } from './settings-copy.ts';
export interface ToolCallSlotProps {
    t: Translate;
    sessionId?: string;
    phase: 'preparing' | 'start' | 'result';
    block: {
        id?: string;
        callId?: string;
        argsRaw?: string;
        args?: {
            text?(key: string): string | undefined;
        };
        call?: {
            id?: string;
            callId?: string;
            argsRaw?: string;
            name?: string;
        } | null;
        content?: readonly {
            type: string;
            text?: string;
        }[];
        isError?: boolean;
        error?: {
            name?: string;
            code?: string;
            message?: string;
        };
    };
    useDisclosure: () => {
        expanded: boolean;
        toggle: () => void;
    };
    openFile?: (path: string, options?: {
        line?: number;
    }) => void;
}
export declare function LocalAgentDelegateToolView(props: ToolCallSlotProps): React.JSX.Element;
export declare function LocalAgentStatusToolView(props: ToolCallSlotProps): React.JSX.Element;
export declare function LocalAgentWorktreeToolView(props: ToolCallSlotProps): React.JSX.Element;
