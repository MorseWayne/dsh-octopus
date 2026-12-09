import React from 'react';
import type { AccountHealthSnapshot, AccountRouteRule, AcpModelOption, ModelAccountRoutingConfig, StatusSnapshot } from '../../core/agy-types.ts';
export interface ModelRoutingPanelProps {
    accounts: AccountHealthSnapshot[];
    models: AcpModelOption[];
    preferredAccountId?: string | null | undefined;
    routing?: ModelAccountRoutingConfig | undefined;
    refreshingModels?: boolean | undefined;
    onRefreshModels?: (() => void) | undefined;
    applyStatus: (next: StatusSnapshot) => void;
}
interface AddForm {
    manual: boolean;
    model: string;
    rule?: AccountRouteRule | undefined;
    error: string;
}
interface EditorState {
    latestServer: ModelAccountRoutingConfig;
    baseline: ModelAccountRoutingConfig;
    draft: ModelAccountRoutingConfig;
    form: AddForm;
    saving: boolean;
    feedback: string;
}
export declare function initialRoutingEditor(routing?: ModelAccountRoutingConfig): EditorState;
type Action = {
    type: 'sync' | 'saved';
    routing?: ModelAccountRoutingConfig | undefined;
} | {
    type: 'discard';
} | {
    type: 'draft';
    draft: ModelAccountRoutingConfig;
} | {
    type: 'form';
    patch: Partial<AddForm>;
} | {
    type: 'saving';
} | {
    type: 'failed';
    message: string;
};
export declare function reduceRoutingEditor(state: EditorState, action: Action): EditorState;
export declare function renderRoutingEditor(props: ModelRoutingPanelProps, state: EditorState, dispatch: (action: Action) => void): React.ReactNode;
export declare const ModelRoutingPanel: React.NamedExoticComponent<ModelRoutingPanelProps>;
export {};
