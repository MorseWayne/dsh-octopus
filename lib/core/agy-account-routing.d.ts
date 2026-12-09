import type { AccountRouteRule, ModelAccountRoutingConfig, ModelFamily } from './agy-types.ts';
export type { AccountRouteFallback, AccountRouteRule, ModelAccountRoutingConfig, ModelFamily } from './agy-types.ts';
export declare const AUTO_ACCOUNT_ID = "auto";
export declare const MODEL_FAMILY_ORDER: readonly ModelFamily[];
export declare const MODEL_FAMILY_META: Readonly<Record<ModelFamily, {
    label: string;
    description: string;
}>>;
export declare function classifyModelFamily(model: string): ModelFamily;
export declare const MAX_MODEL_ROUTE_OVERRIDES = 64;
export declare const MAX_MODEL_ROUTE_KEY_LENGTH = 128;
type Validation<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    error: string;
};
/** Validate and canonicalize a complete replacement; {} is a persistable, explicit clear. */
export declare function validateModelAccountRoutingInput(raw: unknown): Validation<ModelAccountRoutingConfig>;
export declare function compactModelAccountRouting(cfg?: ModelAccountRoutingConfig | null): ModelAccountRoutingConfig | undefined;
export declare function equalModelAccountRouting(a?: ModelAccountRoutingConfig | null, b?: ModelAccountRoutingConfig | null): boolean;
export declare function resolveModelAccountRoute(routing: ModelAccountRoutingConfig | undefined, model: string): {
    source: 'model' | 'family';
    key: string;
    rule: Required<AccountRouteRule>;
} | null;
