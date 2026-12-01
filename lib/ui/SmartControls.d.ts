import * as React from 'react';
import type { CatalogIndex } from './catalog-index.ts';
import type { RoutingDraft } from './routing-editor.ts';
import type { Translate } from './settings-copy.ts';
export declare function SmartControls({ t, draft, catalog, blocked, disabled, onEdit, onStaged }: {
    onStaged(): void;
    t: Translate;
    draft: RoutingDraft;
    catalog: CatalogIndex;
    blocked: boolean;
    disabled: boolean;
    onEdit(d: RoutingDraft): void;
}): React.JSX.Element;
