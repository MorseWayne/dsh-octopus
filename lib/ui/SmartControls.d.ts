import * as React from 'react';
import type { ActivationFormBlock } from './activation-feedback.ts';
import type { CatalogIndex } from './catalog-index.ts';
import type { RegisterField } from './RouteRow.tsx';
import type { RoutingDraft } from './routing-editor.ts';
import type { Translate } from './settings-copy.ts';
interface SmartControlsProps {
    t: Translate;
    draft: RoutingDraft;
    catalog: CatalogIndex;
    catalogReady: boolean;
    catalogBusy: boolean;
    formBlock: ActivationFormBlock | undefined;
    reviewerInvalid?: boolean | undefined;
    reviewerIssueId?: string | undefined;
    registerField?: RegisterField | undefined;
    onEdit(draft: RoutingDraft): void;
    onStaged?: ((before: RoutingDraft, after: RoutingDraft) => void) | undefined;
    onUndoStaging?: (() => void) | undefined;
    children?: React.ReactNode;
}
export declare function SmartControls({ t, draft, catalog, catalogReady, catalogBusy, formBlock, reviewerInvalid, reviewerIssueId, registerField, onEdit, onStaged, onUndoStaging, children, }: SmartControlsProps): React.JSX.Element;
export {};
