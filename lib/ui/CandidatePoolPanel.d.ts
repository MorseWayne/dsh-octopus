import * as React from 'react';
import { type CatalogIndex } from './catalog-index.ts';
import type { GrantSnapshot } from './preview-evidence.ts';
import { type Pool } from './pool-selection.ts';
import type { Translate } from './settings-copy.ts';
export interface CandidatePoolPanelProps {
    t: Translate;
    catalog: CatalogIndex;
    ready: boolean;
    busy: boolean;
    onRetry(): void;
    grants: GrantSnapshot;
    selection: Pool | undefined;
    disabled: boolean;
    onChange(value: Pool | undefined): void;
}
export declare function CandidatePoolPanel({ t, catalog, ready, busy, onRetry, grants, selection, disabled, onChange, }: CandidatePoolPanelProps): React.JSX.Element;
