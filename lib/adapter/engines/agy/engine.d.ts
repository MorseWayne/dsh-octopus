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
        runReadOnly: ({ parent, accountId, model, cwd, prompt, signal }: import("./runtime/delegation.ts").ReadOnlyRequest, options?: import("./runtime/session-pool.ts").DelegatedTurnOptions) => Promise<{
            usage?: import("./acp/protocol.ts").AcpUsage;
            accountId: string;
            model: string;
            cwd: string;
            text: string;
            acpSessionId: string;
        }>;
        withParentAuthority: <T>(parent: import("@deepseek-ai/dsh-agent").Agent, signal: AbortSignal, run: (scoped: AbortSignal) => Promise<T>) => Promise<T>;
    } | undefined;
    getConfig: () => import("../../../core/agy-types.ts").PluginConfig;
    resolveBin: () => string | null;
    canConfine: () => boolean;
    active: true;
    getCoInstallConflict: () => undefined;
};
export type AgyAcpEngine = ReturnType<typeof createAgyAcpEngine>;
