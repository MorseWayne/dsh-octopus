import type { AgentAdapter } from './types.ts';
export declare class AgentAdapterRegistry {
    private readonly listeners;
    private readonly entries;
    constructor(adapters?: readonly AgentAdapter[]);
    register(adapter: AgentAdapter): void;
    onRegister(listener: () => void): () => void;
    ids(): string[];
    get(id: string): AgentAdapter;
}
export interface AdapterOptions {
    adapterRegistry?: AgentAdapterRegistry;
    adapters?: readonly AgentAdapter[];
}
export declare function resolveAdapterRegistry(options?: AdapterOptions): AgentAdapterRegistry;
