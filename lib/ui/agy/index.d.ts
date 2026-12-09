import type { Context } from '@deepseek-ai/cordis';
import React from 'react';
import { type StatusSnapshot } from '../../core/agy-types.ts';
import { ConfigFieldset } from './config-panel.ts';
import { type SnapshotState } from './snapshot-state.ts';
export { ConfigFieldset };
export declare const name = "dsh-agy-acp-client";
export declare const inject: string[];
interface SlotOwnerProps {
    sessionId?: string | undefined;
    view?: string;
}
interface ClientContext extends Context {
    slots: {
        entries?(name: string): ReadonlyArray<{
            options: {
                id?: string;
                key?: string;
            };
        }>;
        inject(name: string, register: () => () => void): () => void;
        register(opts: {
            name: string;
            id?: string;
            key?: string;
            order?: number;
            label?: string | undefined;
            inject?: (sessionId: string) => SlotOwnerProps;
        }, Component: React.ComponentType<never>): () => void;
    };
}
export interface StatusView extends SnapshotState {
    applyStatus: (next: StatusSnapshot) => void;
}
/** Embedded accounts and runtime settings console. */
export declare function AgyAcpSettingsSection(): React.ReactNode;
type Panel = 'sessions' | 'accounts' | 'config';
export declare function SettingsView({ status, stream, failed, applyStatus, initialPanel, inModal, }: StatusView & {
    initialPanel?: Panel;
    inModal?: boolean;
}): React.ReactNode;
export declare function apply(ctx: ClientContext): void;
