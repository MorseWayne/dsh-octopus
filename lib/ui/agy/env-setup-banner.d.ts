import React from 'react';
import type { EnvironmentSnapshot, StatusSnapshot } from '../../core/agy-types.ts';
export interface EnvSetupBannerProps {
    environment?: EnvironmentSnapshot | undefined;
    agentVersion?: string | null;
    applyStatus: (next: StatusSnapshot) => void;
    onOpenConfig?: () => void;
    onOpenAccounts?: () => void;
}
export declare const EnvSetupBanner: React.NamedExoticComponent<EnvSetupBannerProps>;
