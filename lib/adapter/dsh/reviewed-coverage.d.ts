import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
/** alpha.3 has no transport/executor attestation API. Isolate two read-only implementation probes;
 * exact class identity (never an adapter label) and released package versions are mandatory.
 * Unrecognized implementations stay closed, not implicitly treated as OpenAI-compatible/trusted. */
export interface ReviewedCoverage {
    assertParentTransport(provider: string): void;
    assertNativeRegistry(agent: Agent): void;
    assertCaller(agent: Agent, provider: string): void;
    assertReviewer(provider: string): void;
    assertBackend(agent: Agent, native: ToolDefinition | undefined, team: boolean): void;
}
export declare function hostPackageSources(ctx: Context): NodeJS.Require[];
export declare function alpha3Coverage(ctx: Context): ReviewedCoverage;
