import { type ScenarioRouteRule, type EffortProfile } from './scenario-routing.ts';
import type { BuiltinId } from './categories.ts';
import { type LocalAgentsConfig } from './local-agents.ts';
import type { ReviewedPolicy } from './reviewed-routing.ts';
export * from './scenario-routing.ts';
export declare const DELEGATION_MODES: readonly ["passive", "specialist-first", "orchestrator"];
export type DelegationMode = typeof DELEGATION_MODES[number];
export declare function isDelegationMode(value: unknown): value is DelegationMode;
export type Target = {
    mode: 'inherit';
} | {
    mode: 'explicit';
    provider: string;
    model: string;
    reasoningEffort?: string;
};
export type FrozenTarget = Readonly<Target>;
export type Binding = {
    mode: 'default';
} | Target;
export interface BuiltinOverride {
    enabled?: boolean;
    binding?: Binding;
}
export interface CustomCategory {
    id: string;
    name: string;
    purpose: string;
    avoid?: string;
    enabled: boolean;
    proactive: boolean;
    binding: Binding;
}
export interface RoutingBehavior {
    guidance: boolean;
    delegationMode: DelegationMode;
    strict: boolean;
}
export declare const MAX_CANDIDATE_POOL_SIZE = 128;
export interface CandidatePoolEntry {
    provider: string;
    model: string;
    effort?: string;
}
/** A saved selection narrows the evidence pool; it never supplies a card or an authorization. */
export declare function candidateSelected(pool: readonly CandidatePoolEntry[] | undefined, candidate: CandidatePoolEntry): boolean;
export interface SmartPolicy {
    mode: 'best-effort';
    reviewer?: ReviewedPolicy['reviewer'];
}
export interface RoutingConfig {
    version: 3;
    scenarioRoutes?: Record<string, ScenarioRouteRule>;
    effortProfile?: EffortProfile;
    /** Absent for every legacy route; enable explicitly for new root delegations. */
    reviewed?: ReviewedPolicy;
    /** Only delegations explicitly routed by this plugin. No profile-wide coverage promise. */
    smart?: SmartPolicy;
    /** Dormant while reviewed selection is disabled; never opts the profile into routing. */
    preference?: ReviewedPolicy['priority'];
    /** Omitted: legacy research pool. []: no candidates. Dormant for fixed dispatch. */
    candidatePool?: CandidatePoolEntry[];
    /** Optional local CLI agent routing settings (Codex / AGY). Omitted keeps default auto-detect behavior. */
    localAgents?: LocalAgentsConfig;
    defaultTarget: Target;
    behavior: RoutingBehavior;
    builtins: Partial<Record<BuiltinId, BuiltinOverride>>;
    custom: CustomCategory[];
    historyLimit: number;
}
export declare function isCandidateEffort(value: unknown): value is string;
/** Unlike the strict legacy wrapper, managed routes may carry opaque catalog IDs (e.g. @/+). */
export declare function parseSmartRequestedTarget(value: unknown): {
    provider: string;
    model: string;
    reasoningEffort: string;
};
/** Canonical set order makes a display reorder a no-op for saves and in-flight dispatch. */
export declare function parseCandidatePool(value: unknown): CandidatePoolEntry[];
export declare function parseTarget(input: unknown): Target;
export declare function parseBinding(input: unknown): Binding;
export declare function createDefaultRoutingConfig(): RoutingConfig;
/** Defaults fill omitted top-level values only; present invalid data is never reset. */
export declare function parseRoutingConfig(input: unknown): RoutingConfig;
export declare function routingConfigFingerprint(input: unknown): string;
