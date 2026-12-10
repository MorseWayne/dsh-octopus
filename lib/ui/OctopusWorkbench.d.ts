import * as React from 'react';
import type { RoutingConfig } from '../core/routing-policy.ts';
import type { Translate } from './settings-copy.ts';
import type { OctopusTab } from './octopus-navigation.ts';
import { type WorkbenchSessions } from './workbench-grouping.ts';
type Props = {
    t: Translate;
    config: RoutingConfig;
    editor: React.ReactNode;
};
export declare function OctopusIcon(): React.JSX.Element;
export declare function ActiveRunsBadge({ t }: {
    t: Translate;
}): React.JSX.Element | null;
export declare function WorkbenchLauncher({ t, config, editor }: Props): React.JSX.Element;
export declare function OctopusWorkbench({ t, config, renderEditor, sessionsById }: Omit<Props, 'editor'> & {
    renderEditor: (view: OctopusTab, simulator: React.ReactNode) => React.ReactNode;
    sessionsById?: WorkbenchSessions | undefined;
}): React.JSX.Element;
export {};
