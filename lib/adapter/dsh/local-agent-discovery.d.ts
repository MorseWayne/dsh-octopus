import type { Context } from '@deepseek-ai/cordis';
import { type HostToolCatalogItem, type LocalAgentId, type LocalAgentStatus, type LocalAgentsConfig } from '../../core/local-agents.ts';
export declare function candidateBinaryPaths(id: LocalAgentId, env?: NodeJS.ProcessEnv): string[];
export declare function resolveLocalAgentCommand(id: LocalAgentId, configuredCommand?: string, env?: NodeJS.ProcessEnv): {
    command?: string;
    error?: string;
};
export declare function envWithBinaryDir(command: string, baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export declare function envForLocalAgent(id: LocalAgentId, command: string, baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export declare function probeSingleLocalAgent(id: LocalAgentId, config: LocalAgentsConfig, signal?: AbortSignal): Promise<LocalAgentStatus>;
export type LocalAgentProbeFn = (id: LocalAgentId, config: LocalAgentsConfig, signal?: AbortSignal) => Promise<LocalAgentStatus>;
export declare class LocalAgentDiscovery {
    private readonly probeFn;
    private readonly ttlMs;
    private cacheKey;
    private cached;
    private cachedAt;
    private inflight;
    constructor(options?: {
        probeFn?: LocalAgentProbeFn;
        ttlMs?: number;
    });
    snapshot(config: LocalAgentsConfig): {
        agents: LocalAgentStatus[];
        checkedAt: number;
        expiresAt: number;
        fresh: boolean;
    } | undefined;
    private applyEnabledFlags;
    /** Synchronous view of currently cached ready enabled local agents (never blocks prompt rendering). */
    getCachedReadyAgents(config: LocalAgentsConfig): LocalAgentId[];
    /** Fast synchronous check of enabled local agents that are either cached-available or have an installed binary. */
    detectActiveAgents(config: LocalAgentsConfig): LocalAgentId[];
    invalidate(): void;
    probeAll(config: LocalAgentsConfig, options?: {
        forceRefresh?: boolean;
        dispatch?: LocalAgentId | 'auto';
        signal?: AbortSignal;
    }): Promise<LocalAgentStatus[]>;
}
export declare function localAgentStatusRoute(getConfig: () => LocalAgentsConfig, discovery: LocalAgentDiscovery): {
    path: string;
    methods: readonly ["GET"];
    requestBody: "buffered";
    fetch(request: Request): Promise<Response>;
};
export declare function localAgentHostToolsRoute(listTools: () => HostToolCatalogItem[] | Promise<HostToolCatalogItem[]>): {
    path: string;
    methods: readonly ["GET"];
    requestBody: "buffered";
    fetch(request: Request): Promise<Response>;
};
export declare function installLocalAgentStatusRoute(ctx: Context, getConfig: () => LocalAgentsConfig, discovery: LocalAgentDiscovery, listHostTools?: () => HostToolCatalogItem[] | Promise<HostToolCatalogItem[]>): void;
