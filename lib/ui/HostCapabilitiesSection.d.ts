import * as React from 'react';
import { type HostToolCatalogItem, type LocalAgentHostCapabilitiesConfig } from '../core/host-tool-policy.ts';
import type { Translate } from './settings-copy.ts';
interface Props {
    config: LocalAgentHostCapabilitiesConfig | undefined;
    onChange: (next: LocalAgentHostCapabilitiesConfig) => void;
    disabled: boolean;
    t: Translate;
    locale?: 'en' | 'zh';
    initialCatalog?: readonly HostToolCatalogItem[];
}
export declare function HostCapabilitiesSection({ config, onChange, disabled, t, locale, initialCatalog }: Props): React.ReactNode;
export {};
