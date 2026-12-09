import type { AccountHealthSnapshot, AcpCapabilitiesSnapshot, GeoFenceMode, McpBridgeSnapshot, SessionSummary } from '../../core/agy-types.ts';
/** These values describe observations, never capability or configuration guesses. */
export declare function sessionRecovery(s: Pick<SessionSummary, 'resumed' | 'resumedVia'>): string;
export declare function actualTransport(value: SessionSummary['mcpTransport'] | McpBridgeSnapshot['transport']): string;
export declare function capabilityLabel(v?: boolean): string;
export declare function recoveryCapability(caps?: AcpCapabilitiesSnapshot): string;
export declare function accountAttention(account: AccountHealthSnapshot, at: number, mode?: GeoFenceMode): string;
