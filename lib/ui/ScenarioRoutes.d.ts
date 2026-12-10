import * as React from 'react';
import { type LocalAgentsConfig } from '../core/local-agents.ts';
import type { ModelCatalog } from '../core/recommendations.ts';
import type { RoutingDraft, RoutingEditor } from './routing-editor.ts';
import type { Translate } from './settings-copy.ts';
export declare function ScenarioRoutes({ t, draft, editor, catalog, disabled, savedAgents, children }: {
    t: Translate;
    draft: RoutingDraft;
    editor: RoutingEditor;
    catalog: ModelCatalog | undefined;
    disabled: boolean;
    savedAgents: LocalAgentsConfig | undefined;
    children: React.ReactNode;
}): React.JSX.Element;
