import * as React from 'react';
import type { ReviewedPolicy } from '../core/reviewed-routing.ts';
import { type GrantSnapshot } from './preview-evidence.ts';
import type { CatalogIndex } from './catalog-index.ts';
import type { Translate } from './settings-copy.ts';
export declare function PreviewAndLibrary({ t, catalog, ready, grants, priority, policy, part }: {
    part: 'preview' | 'library';
    t: Translate;
    catalog: CatalogIndex;
    ready: boolean;
    grants: GrantSnapshot;
    priority: ReviewedPolicy['priority'];
    policy: ReviewedPolicy | undefined;
}): React.JSX.Element;
