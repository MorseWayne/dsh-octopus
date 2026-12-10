import * as React from 'react';
import type { Translate } from './settings-copy.ts';
import type { WorkbenchSessions } from './workbench-grouping.ts';
export declare function WorktreeStoragePanel({ t, sessionsById }: {
    t: Translate;
    sessionsById?: WorkbenchSessions | undefined;
}): React.JSX.Element;
