import * as React from 'react';
import type { CatalogIndex } from './catalog-index.ts';
import type { Translate } from './settings-copy.ts';
export interface CapabilityAtlasProps {
    t: Translate;
    catalog: CatalogIndex;
    ready: boolean;
}
/**
 * Static bundled capability atlas.
 * Pure read-only visualization: browsing never alters candidate lists, routing
 * rules, or authorizations, and never issues model or network requests.
 */
export declare function CapabilityAtlas({ t, catalog, ready }: CapabilityAtlasProps): React.JSX.Element;
