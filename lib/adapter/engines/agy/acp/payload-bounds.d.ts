export declare function copyBoundedText(text: string): string;
export declare function boundHeadText(text: string, limit?: number): string;
export declare function boundTailText(text: string, limit?: number): string;
export interface PayloadBudget {
    nodes: number;
    text: number;
    perStringLimit?: number;
}
export declare function sanitizeToolPayload(payload: unknown, opts?: {
    maxNodes?: number;
    maxTotalText?: number;
    perStringLimit?: number;
}): unknown;
