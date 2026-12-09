import * as React from 'react';
import { type LocalAgentsConfig } from '../core/local-agents.ts';
import type { RoutingDraft } from './routing-editor.ts';
import type { Translate } from './settings-copy.ts';
interface LocalAgentsPanelProps {
    t: Translate;
    locale: 'en' | 'zh';
    draft: RoutingDraft;
    savedAgents?: LocalAgentsConfig | undefined;
    disabled: boolean;
    instance: string;
    onChange: (next: LocalAgentsConfig) => void;
}
export declare function LocalAgentsPanel({ t, locale, draft, savedAgents, disabled, instance, onChange }: LocalAgentsPanelProps): React.ReactNode;
export {};
