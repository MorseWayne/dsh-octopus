import type { Context } from '@deepseek-ai/cordis';
import { MultiAccountPool } from './runtime/account-pool.ts';
import { AccountStore } from './runtime/account-store.ts';
import { AcpSessionPool } from './runtime/session-pool.ts';
import { UsageStore } from './runtime/usage-store.ts';
export type { AgyAcpDelegation, ReadOnlyRequest, ReadOnlyReceipt } from './runtime/delegation.ts';
export interface AgyOwnershipConflict {
    detected: true;
    owner: string;
    reason: string;
}
export declare function createAgyAcpEngine(ctx: Context, entryConfig?: Record<string, unknown>, stateDir?: string): {
    active: false;
    getCoInstallConflict: () => AgyOwnershipConflict;
} | {
    pool: AcpSessionPool;
    accounts: MultiAccountPool;
    usageStore: UsageStore;
    accountStore: AccountStore;
    delegation: {
        runReadOnly: (request: import("./runtime/delegation.ts").ReadOnlyRequest, options?: import("./runtime/session-pool.ts").DelegatedTurnOptions) => Promise<{
            usage?: import("./acp/protocol.ts").AcpUsage;
            resumedVia?: "resume" | "load";
            accountId: string;
            model: string;
            cwd: string;
            text: string;
            acpSessionId: string;
        }>;
        runWorktree: (request: import("./runtime/delegation.ts").ReadOnlyRequest & {
            inWorktree?: boolean;
        }, options?: import("./runtime/session-pool.ts").DelegatedTurnOptions) => Promise<{
            usage?: import("./acp/protocol.ts").AcpUsage;
            resumedVia?: "resume" | "load";
            accountId: string;
            model: string;
            cwd: string;
            text: string;
            acpSessionId: string;
        }>;
    } | undefined;
    getConfig: () => import("../../../core/agy-types.ts").PluginConfig;
    resolveBin: () => string | null;
    canConfine: () => boolean;
    active: true;
    getCoInstallConflict: () => undefined;
};
export type AgyAcpEngine = ReturnType<typeof createAgyAcpEngine>;
