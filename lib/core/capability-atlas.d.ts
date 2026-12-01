/** Bundled research snapshot, never a list of grants or a personal-plan inventory. */
export interface AtlasModel {
    id: string;
    label: string;
    family: 'Gemini' | 'GPT';
    stage: 'stable' | 'preview' | 'documented' | 'historical';
    tasks: readonly string[];
    image: boolean | null;
    context: number | null;
    /** Named product/API levels, not measured settings or levels exposed by a particular bridge. */
    efforts: readonly string[];
    effortStatus?: 'unverified';
    effortSource?: string;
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
export declare const atlasForRoute: (provider: string, model: string) => AtlasModel | undefined;
