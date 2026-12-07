import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolDefinition, ToolStep } from '@deepseek-ai/dsh-tools';
export interface VerifiedPtcRoot {
    declaredBy(toolStep: ToolStep | undefined): boolean;
    bindings(scope?: Agent, toolStep?: ToolStep): readonly ToolDefinition[];
    /** @internal alpha.4 PtcToolRegistry single-name lookup, matching its own pipeline. */
    binding?(name: string, scope?: Agent, toolStep?: ToolStep): ToolDefinition | undefined;
}
export type AuditedRoot = {
    kind: 'native';
    root: object;
} | {
    kind: 'ptc';
    root: VerifiedPtcRoot;
};
/** Single-name PTC binding lookup matching PtcToolRegistry's own pipeline, with a list fallback for test doubles. */
export declare function lookupPtcBinding(root: VerifiedPtcRoot, name: string, agent: Agent, toolStep?: ToolStep): ToolDefinition | undefined;
/** alpha.4 has no transport/executor attestation API. Isolate two read-only implementation probes;
 * exact class identity (never an adapter label) and released package versions are mandatory.
 * Unrecognized implementations stay closed, not implicitly treated as OpenAI-compatible/trusted. */
export interface ReviewedCoverage {
    assertParentTransport(provider: string): void;
    assertNativeRegistry(agent: Agent): void;
    assertManagedRegistry?(agent: Agent): void;
    assertCaller(agent: Agent, provider: string): void;
    assertReviewer(provider: string): void;
    assertBackend(agent: Agent, native: ToolDefinition | undefined, team: boolean): void;
    auditedRoot?(agent: Agent): AuditedRoot | undefined;
}
export declare function hostPackageSources(ctx: Context): NodeJS.Require[];
export declare function alpha4Coverage(ctx: Context): ReviewedCoverage;
