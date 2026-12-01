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
export declare function canRequestActivation(catalog: ProfileCatalog | undefined, ready: boolean): boolean;
