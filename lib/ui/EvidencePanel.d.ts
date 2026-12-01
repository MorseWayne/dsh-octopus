import * as React from 'react';
import type { ReviewedPolicy } from '../core/reviewed-routing.ts';
import { type GrantSnapshot } from './preview-evidence.ts';
import type { CatalogIndex } from './catalog-index.ts';
import type { Pool } from './pool-selection.ts';
import type { Translate } from './settings-copy.ts';
export declare function TaskPreview({ t, catalog, ready, grants, priority, policy, candidatePool, smart, enabledCategories }: {
    candidatePool: Pool | undefined;
    t: Translate;
    catalog: CatalogIndex;
    ready: boolean;
    grants: GrantSnapshot;
    priority: ReviewedPolicy['priority'];
    policy: ReviewedPolicy | undefined;
    smart: boolean;
    enabledCategories: readonly string[];
}): React.JSX.Element;
