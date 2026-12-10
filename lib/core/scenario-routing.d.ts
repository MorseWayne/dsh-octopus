import { PreparationRefused } from './dispatch-receipt.ts';
export type RouteEndpoint = {
    channel: 'local';
    agent: string;
    model: string;
    accountId?: string;
} | {
    channel: 'dsh';
    provider: string;
    model: string;
};
export interface ScenarioRouteRule {
    primary?: RouteEndpoint;
    fallback?: RouteEndpoint;
    effort?: string;
}
export type Difficulty = 'light' | 'standard' | 'heavy';
export interface EffortProfile {
    preset: 'balanced' | 'fast' | 'custom';
    light?: string;
    standard?: string;
    heavy?: string;
}
export declare const SCENARIO_GROUPS: {
    id: string;
    zh: string;
    en: string;
    categories: ("visual-engineering" | "frontend-engineering" | "backend-data" | "deep" | "debugging" | "code-review" | "verification-automation" | "ultrabrain" | "artistry" | "writing" | "scout" | "quick" | "unspecified")[];
    models: string[];
}[];
export declare function scenarioGroup(category: string): {
    id: string;
    zh: string;
    en: string;
    categories: ("visual-engineering" | "frontend-engineering" | "backend-data" | "deep" | "debugging" | "code-review" | "verification-automation" | "ultrabrain" | "artistry" | "writing" | "scout" | "quick" | "unspecified")[];
    models: string[];
} | undefined;
export declare function scenarioRule(routes: Record<string, ScenarioRouteRule> | undefined, category: string): {
    effort?: string;
    primary?: RouteEndpoint;
    fallback?: RouteEndpoint;
} | undefined;
export declare function endpointRank(category: string, endpoint: RouteEndpoint): number;
export declare const EFFORT_PRESETS: {
    balanced: {
        light: string;
        standard: string;
        heavy: string;
    };
    fast: {
        light: string;
        standard: string;
        heavy: string;
    };
};
export declare function resolveScenarioEffort(efforts: readonly string[], category: string, depth: string, difficulty?: Difficulty, profile?: EffortProfile, lock?: string, explicit?: string): string | undefined;
export declare class IncompatibleEffortProfile extends PreparationRefused {
}
/** A profile can constrain effort on a ready model, but cannot nominate its replacement. */
export declare function selectedModelEffort(model: string, efforts: readonly string[], category: string, depth: string, difficulty: Difficulty | undefined, profile: EffortProfile | undefined, lock: string | undefined, explicit: string | undefined): string | undefined;
