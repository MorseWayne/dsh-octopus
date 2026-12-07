import * as React from 'react';
import type { Translate } from './settings-copy.ts';
export interface LocalAgentActivitySectionProps {
    t: Translate;
    sessionId?: string;
    dismissOverlay?: () => void;
}
export declare function LocalAgentActivitySection({ t, sessionId, dismissOverlay }: LocalAgentActivitySectionProps): React.JSX.Element | null;
export declare function LocalAgentActivityBadge({ t, sessionId }: {
    t: Translate;
    sessionId?: string;
}): React.JSX.Element | null;
export declare function LocalAgentRunsCard({ t }: {
    t: Translate;
}): React.JSX.Element;
