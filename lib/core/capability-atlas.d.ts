export type AtlasFamily = 'GPT' | 'Gemini' | 'Claude' | 'Grok' | 'GLM' | 'Kimi' | 'MiniMax' | 'Qwen' | 'DeepSeek' | 'Doubao' | 'MAI';
export declare const ATLAS_FAMILIES: readonly AtlasFamily[];
export type SubscriptionPlanId = 'openai-codex' | 'google-antigravity' | 'claude-subscription' | 'github-copilot' | 'cn-coding-plan';
export declare const SUBSCRIPTION_PLANS: readonly SubscriptionPlanId[];
/** Bundled research snapshot, never a list of grants or a personal-plan inventory. */
export interface AtlasModel {
    id: string;
    label: string;
    family: AtlasFamily;
    stage: 'stable' | 'preview' | 'documented' | 'historical';
    tasks: readonly string[];
    image: boolean | null;
    context: number | null;
    /** Named product/API levels, not measured settings or levels exposed by a particular bridge. */
    efforts: readonly string[];
    effortStatus?: 'unverified';
    effortSource?: string;
    /** Non-API subscription ecosystems known to serve this active model (or historical reference). */
    subscriptions?: readonly SubscriptionPlanId[];
    /** Exact alternate model IDs used by subscription endpoints or snapshots (never substring/fuzzy). */
    aliases?: readonly string[];
    source: string;
    updated: string;
    routes: readonly {
        provider: string;
        model: string;
    }[];
    measurements: readonly {
        suite: string;
        effort: string;
        score: number;
        source?: string;
    }[];
    notes?: {
        zh: string;
        en: string;
    };
}
export declare const ATLAS_MODELS: readonly AtlasModel[];
/** Exact canonical ID or documented exact alias lookup (never substring or prefix). */
export declare const atlasForModel: (model: string) => AtlasModel | undefined;
/** Strict pre-mapped (provider, model) lookup only. */
export declare const atlasForMappedRoute: (provider: string, model: string) => AtlasModel | undefined;
/**
 * Resolves documented product specifications for a route:
 * checks explicit (provider, model) mapping first, then falls back to an exact canonical
 * model ID / documented alias match so custom subscription proxies (e.g. aisub2api, sub2api,
 * custom Coding Plan providers) share public model specs without granting authorization.
 */
export declare const atlasForRoute: (provider: string, model: string) => AtlasModel | undefined;
