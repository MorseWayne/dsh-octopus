import * as React from 'react';
import type { RoutingConfig } from '../core/routing-policy.ts';
import type { Translate } from './settings-copy.ts';
type Props = {
    t: Translate;
    config: RoutingConfig;
    editor: React.ReactNode;
};
export declare function OctopusIcon(): React.JSX.Element;
export declare function ActiveRunsBadge(): React.JSX.Element | null;
export declare function WorkbenchLauncher({ t, config, editor }: Props): React.JSX.Element;
export declare function OctopusWorkbench({ t, config, editor, agentsEditor }: Props & {
    agentsEditor: React.ReactNode;
}): React.JSX.Element;
export {};
