import * as React from 'react';
import type { CatalogIndex } from './catalog-index.ts';
import { type InventoryReader } from './grant-diagnostics.ts';
import type { RoutingDraft } from './routing-editor.ts';
import type { Translate } from './settings-copy.ts';
export declare function ProviderAvailability({ draft, catalog, reader, t }: {
    draft: RoutingDraft;
    catalog: CatalogIndex;
    reader: InventoryReader | undefined;
    t: Translate;
}): React.JSX.Element | null;
