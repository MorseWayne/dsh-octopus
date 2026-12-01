import { type ModelEvidence } from '../core/model-evidence.ts';
import { type ReviewedPolicy } from '../core/reviewed-routing.ts';
import type { CatalogIndex } from './catalog-index.ts';
import { type ModelAuthorizationForm } from './model-grants.ts';
export type GrantSnapshot = ReturnType<ModelAuthorizationForm['getSnapshot']>;
export declare function catalogStatus(c: ModelEvidence, catalog: CatalogIndex, ready: boolean): "personalUnavailable" | "notVerified" | "notListed" | "listed" | "effortUnknown";
export declare function grantStatus(c: ModelEvidence, g: GrantSnapshot): "grantUnknown" | "profileListed" | "profileMissing";
export declare const samples: {
    readonly fix: {
        readonly category: "quick";
        readonly workload: "repository-code";
        readonly depth: "routine";
        readonly focus: "debugging";
    };
    readonly complex: {
        readonly category: "deep";
        readonly workload: "repository-code";
        readonly depth: "complex";
        readonly focus: "cross-module";
    };
    readonly terminal: {
        readonly category: "verification-automation";
        readonly workload: "terminal";
        readonly depth: "routine";
        readonly focus: "verification";
    };
    readonly prose: {
        readonly category: "writing";
        readonly workload: "prose";
        readonly depth: "routine";
        readonly focus: "explanation";
    };
};
export declare function previewSample(sample: keyof typeof samples, priority: ReviewedPolicy['priority'], catalog: CatalogIndex, ready: boolean, grants: GrantSnapshot, policy?: ReviewedPolicy): {
    top: ModelEvidence | undefined;
    rows: {
        reason: "personalUnavailable" | "notVerified" | "notListed" | "effortUnknown" | "grantUnknown" | "profileMissing" | "shortlisted" | "outsidePeers" | "taskUnsuitable";
        card: ModelEvidence;
        status: "personalUnavailable" | "notVerified" | "notListed" | "listed" | "effortUnknown";
        grant: "grantUnknown" | "profileListed" | "profileMissing";
    }[];
};
