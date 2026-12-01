import { type ModelEvidence } from '../core/model-evidence.ts';
import { type ReviewedPolicy } from '../core/reviewed-routing.ts';
import { type CandidatePoolEntry } from '../core/routing-policy.ts';
import type { CatalogIndex } from './catalog-index.ts';
import { type ModelAuthorizationForm } from './model-grants.ts';
export type GrantSnapshot = ReturnType<ModelAuthorizationForm['getSnapshot']>;
export declare function catalogStatus(c: ModelEvidence, catalog: CatalogIndex, ready: boolean): "listed" | "personalUnavailable" | "notVerified" | "notListed" | "effortUnknown";
export declare function grantStatus(c: Pick<ModelEvidence, 'provider' | 'model'>, g: GrantSnapshot): "grantUnknown" | "profileListed" | "profileMissing";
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
export declare function previewSample(sample: keyof typeof samples, priority: ReviewedPolicy['priority'], catalog: CatalogIndex, ready: boolean, grants: GrantSnapshot, policy?: ReviewedPolicy, candidatePool?: readonly CandidatePoolEntry[], smart?: boolean): {
    top: ModelEvidence | undefined;
    rows: {
        readonly card: ModelEvidence;
        readonly status: "listed" | "personalUnavailable" | "notVerified" | "notListed" | "effortUnknown";
        readonly grant: "grantUnknown" | "profileListed" | "profileMissing";
        readonly reason: "notSelectedCandidate" | "personalUnavailable" | "notVerified" | "notListed" | "effortUnknown" | "grantUnknown" | "profileMissing" | "shortlisted" | "taskUnsuitable" | "outsidePeers";
    }[];
};
