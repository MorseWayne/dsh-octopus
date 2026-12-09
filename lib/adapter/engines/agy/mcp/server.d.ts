import type { AcpHttpMcpServerSpec, AcpMcpServerSpec, AcpStdioMcpServerSpec } from '../acp/protocol.ts';
import { type EffectiveMcpToolPolicy, type McpToolPolicyConfig } from '../../../../core/agy-mcp-tool-policy.ts';
import type { McpToolResult } from '../../../../core/agy-mcp-result.ts';
import { type BridgeToolSchema } from './schema-budget.ts';
export type { BridgeToolSchema } from './schema-budget.ts';
export declare const DEFAULT_MCP_CALL_TIMEOUT_MS = 60000;
export declare const DEFAULT_MCP_MAX_CONCURRENT_CALLS = 8;
export type BridgeToolResult = McpToolResult;
export interface McpBridgeStats {
    inFlightCalls: number;
    totalCalls: number;
    failedCalls: number;
    transport: 'http' | 'stdio';
    lastToolName: string | null;
    lastCallAt: number | null;
    lastError: string | null;
}
export interface ReverseMcpBridgeOptions {
    listTools: () => BridgeToolSchema[] | Promise<BridgeToolSchema[]>;
    callTool: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<BridgeToolResult>;
    blockedTools?: readonly string[];
    /** When true, hide DSH base tools that duplicate Antigravity's native tools to save prompt tokens. */
    excludeOverlappingNativeTools?: boolean;
    /**
     * Progressive-disclosure & supplement/replace tool routing policy.
     * When provided, tools are partitioned into lossless eager tools, on-demand gateway tools
     * (`dsh_discover_tools` / `dsh_call_tool`), and disabled (`off`) tools; `schema-budget`
     * becomes a last-resort safety net rather than normal-path truncation.
     */
    toolPolicy?: McpToolPolicyConfig | EffectiveMcpToolPolicy | (() => EffectiveMcpToolPolicy);
    /** Legacy compatibility flag paired with `toolPolicy` (maps unset overlapping groups to `'replace'`). */
    legacyExposeOverlappingTools?: boolean;
    serverName?: string;
    bridgeScriptPath?: string;
    /** Per-tool-call execution timeout in ms (default: 60_000). */
    callTimeoutMs?: number | (() => number);
    /** Maximum concurrent in-flight tool calls on this session bridge (default: 8). */
    maxConcurrentCalls?: number;
    /** Maximum estimated ACP eager MCP declaration bytes before compacting verbose descriptions (default: 52_000; 0/Infinity disables). */
    maxEstimatedSchemaBytes?: number;
    /** Optional callback fired when call metrics or errors change. */
    onActivity?: () => void;
    log?: ((msg: string) => void) | undefined;
}
/**
 * DSH host tools whose local capabilities already exist natively in Antigravity (`agy acp`).
 * Filtering them out by default saves ~6-10K prompt tokens per session, avoids tool-choice
 * splitting (e.g. `mcp_dsh-tools_glob` scanning `node_modules`), and preserves DSH-unique
 * extensions (`mnemon_*`, `team_task_*`, `goal`, `office_*`, `present`, `web_fetch`, etc.)
 * as well as DSH multi-agent orchestration tools (`subagent`, `subagent_fork`, `list_agents`,
 * `wait_agent`, `send_message`, `list_subagent_models`) required for cross-provider task
 * routing and host Agent Teams (which Antigravity's native `invoke_subagent` cannot perform).
 */
export declare const OVERLAPPING_NATIVE_DSH_TOOLS: ReadonlySet<string>;
export declare function resolveDefaultBridgeScriptPath(): string;
/**
 * Localhost-only HTTP MCP JSON-RPC 2.0 server paired with a zero-dependency stdio bridge.
 * Injected per ACP session via `session/new` / `session/load` `mcpServers` without mutating global config.
 */
export declare class ReverseMcpBridge {
    private server;
    private readonly token;
    private readonly blocked;
    private readonly readPolicy;
    private readonly serverName;
    private readonly bridgeScriptPath;
    private readonly maxConcurrentCalls;
    private readonly maxEstimatedSchemaBytes;
    private readonly activeCallControllers;
    private url;
    private activeTransport;
    private publishedHistoryMode?;
    private inFlightCalls;
    private totalCalls;
    private failedCalls;
    private lastToolName;
    private lastCallAt;
    private lastError;
    private readonly opts;
    constructor(opts: ReverseMcpBridgeOptions);
    get isRunning(): boolean;
    get endpointUrl(): string | null;
    /** A configured bridge alone is not evidence that this peer received a callable recovery entry. */
    get offersReadHistory(): boolean;
    getStats(): McpBridgeStats;
    private resolveCallTimeoutMs;
    start(): Promise<string>;
    getMcpServerSpec(): AcpStdioMcpServerSpec | null;
    /** Native ACP HTTP MCP server spec (skips spawning per-session stdio `bridge.mjs` child). */
    getHttpMcpServerSpec(): AcpHttpMcpServerSpec | null;
    /** Chooses direct HTTP when negotiated via `mcpCapabilities.http`, otherwise falls back to stdio bridge. */
    getPreferredMcpServerSpec(preferHttp: boolean): AcpMcpServerSpec | null;
    dispose(): Promise<void>;
    private verifyAuth;
    private handleHttp;
    private dispatchRpc;
    private partitionHostTools;
    private handleDiscoverTools;
    private invokeHostTool;
}
