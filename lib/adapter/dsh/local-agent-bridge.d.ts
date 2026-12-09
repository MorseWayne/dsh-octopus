import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { type HostToolCatalogItem } from '../../core/host-tool-policy.ts';
import type { AuditedRoot } from './reviewed-coverage.ts';
import { resolveStdioBridgeInvocation } from './local-agent-stdio-bridge.ts';
export { resolveStdioBridgeInvocation };
export interface BridgeHostCapabilitiesPolicy {
    enabled: boolean;
    mnemonReadOnly: boolean;
    skills: boolean;
    readOnlyHelpers: boolean;
    allowedTools: readonly string[];
    allowWhitelistInReadOnly: boolean;
}
export interface BridgeAcpStdioServerSpec {
    name: string;
    command: string;
    args: string[];
    env: Array<{
        name: string;
        value: string;
    }>;
}
export interface BridgeAcpHttpServerSpec {
    type: 'http';
    name: string;
    url: string;
    headers: Array<{
        name: string;
        value: string;
    }>;
}
export type BridgeAcpMcpServerSpec = BridgeAcpStdioServerSpec | BridgeAcpHttpServerSpec;
export interface BridgeSkillSummary {
    name: string;
    description: string;
    whenToUse?: string;
    source?: string;
}
type Fields = Record<string, unknown>;
export interface BridgeToolAnnotations {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
}
export interface BridgeToolSchema {
    name: string;
    description: string;
    inputSchema: Fields;
    annotations?: BridgeToolAnnotations;
}
interface TextResult {
    content: Array<{
        type: 'text';
        text: string;
    }>;
    isError: boolean;
}
type MaybePromise<T> = T | Promise<T>;
export interface LocalAgentCapabilityBridgeOptions {
    ctx?: Context;
    agent?: Agent;
    cwd?: string;
    auditedRoot?: AuditedRoot;
    policy: BridgeHostCapabilitiesPolicy;
    readOnlyRun: boolean;
    serverName?: string;
    listTools?: () => MaybePromise<readonly BridgeToolSchema[]>;
    callTool?: (name: string, args: Fields, signal: AbortSignal) => MaybePromise<TextResult>;
    maxConcurrentCalls?: number;
}
export declare function discoverHostToolsForAgent(ctx: Context, agent?: Agent, auditedRoot?: AuditedRoot): BridgeToolSchema[];
export declare function scanShareableHostToolsCatalog(ctx: Context, agent?: Agent, auditedRoot?: AuditedRoot): BridgeToolSchema[];
export declare function listShareableHostToolsCatalog(ctx: Context, agent?: Agent, auditedRoot?: AuditedRoot): HostToolCatalogItem[];
export declare function startLocalAgentCapabilityBridge(options: LocalAgentCapabilityBridgeOptions): Promise<{
    serverName: string;
    url: string;
    toolNames: string[];
    listedToolsCount: number;
    eagerToolsCount: number;
    lazyToolsCount: number;
    toAcpMcpServer({ preferHttp, name }?: {
        preferHttp?: boolean;
        name?: string;
    }): BridgeAcpMcpServerSpec;
    toCodexServerConfig(): Record<string, unknown>;
    toCodexThreadConfig(takenServerNames?: ReadonlySet<string>): {
        serverName: string;
        config: Record<string, unknown>;
    };
    buildCapabilityPromptSupplement(): string;
    dispose(): Promise<void>;
}>;
