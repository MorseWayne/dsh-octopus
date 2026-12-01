import type { ModelCatalog } from '../core/recommendations.ts';
export interface ProfileCatalog extends ModelCatalog {
    default?: {
        provider: string;
        model: string;
    };
    routableProviders?: readonly string[];
}
export declare function possibleParent(id: string): boolean;
export declare function possibleReviewer(id: string): boolean;
export type ReviewerRoute = {
    provider: string;
    model: string;
};
export declare function sameReviewerRoute(a: ReviewerRoute | undefined, b: ReviewerRoute | undefined): boolean;
/** Best-effort reviewer consent checks the exact selected route, not the other
 * providers, default parent, or sessions in this profile. Host attestation is
 * still authoritative for whether this reviewer can be used. */
export declare function isSmartReviewerInCatalog(catalog: ModelCatalog | undefined, ready: boolean, reviewer: ReviewerRoute): boolean;
export type ActivationCatalogCheck = {
    kind: 'ready';
} | {
    kind: 'loading';
} | {
    kind: 'unavailable';
} | {
    kind: 'providerFailures';
    providers: string[];
} | {
    kind: 'defaultMissing';
} | {
    kind: 'defaultUnsupported';
    provider: string;
} | {
    kind: 'defaultNotListed';
    provider: string;
    model: string;
} | {
    kind: 'bridgePresent';
    providers: string[];
};
export declare function checkActivationCatalog(catalog: ProfileCatalog | undefined, ready: boolean, busy?: boolean): ActivationCatalogCheck;
export declare function canRequestActivation(catalog: ProfileCatalog | undefined, ready: boolean): boolean;
