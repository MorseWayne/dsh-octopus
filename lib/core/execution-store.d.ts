import { z } from 'zod';
declare const recordSchema: z.ZodObject<{
    id: z.ZodString;
    categoryId: z.ZodString;
    categoryNameAtStart: z.ZodString;
    categoryOrigin: z.ZodEnum<{
        custom: "custom";
        builtin: "builtin";
    }>;
    source: z.ZodEnum<{
        default: "default";
        category: "category";
        "automatic-pool": "automatic-pool";
        "smart-pool": "smart-pool";
        scenario: "scenario";
    }>;
    policyDigest: z.ZodString;
    target: z.ZodPipe<z.ZodUnknown, z.ZodTransform<{
        mode: "inherit";
    } | {
        mode: "explicit";
        provider: string;
        model: string;
        reasoningEffort?: string;
    }, unknown>>;
    ownerProcess: z.ZodOptional<z.ZodString>;
    state: z.ZodEnum<{
        unknown: "unknown";
        running: "running";
        completed: "completed";
        failed: "failed";
        cancelled: "cancelled";
        cancelling: "cancelling";
        preparing: "preparing";
    }>;
    createdAt: z.ZodString;
    updatedAt: z.ZodString;
    childId: z.ZodOptional<z.ZodString>;
    name: z.ZodOptional<z.ZodString>;
    stopReason: z.ZodOptional<z.ZodString>;
    diagnostic: z.ZodOptional<z.ZodString>;
    task: z.ZodOptional<z.ZodObject<{
        id: z.ZodString & z.ZodType<string, string, z.core.$ZodTypeInternals<string, string>>;
        revision: z.ZodNumber;
        writeScopes: z.ZodArray<z.ZodString>;
    }, z.core.$strict>>;
}, z.core.$strict>;
export type ExecutionRecord = z.infer<typeof recordSchema>;
export type ExecutionState = ExecutionRecord['state'];
export declare const policyDigest: (policy: unknown) => string;
/** Separate execution files; older state formats are not reinterpreted. */
export declare class ExecutionStore {
    readonly directory: string;
    private readonly owned;
    constructor(directory: string);
    private path;
    private atomic;
    private records;
    private visible;
    listLinked(teamId: string): {
        id: string;
        categoryId: string;
        categoryNameAtStart: string;
        categoryOrigin: "custom" | "builtin";
        source: "default" | "category" | "automatic-pool" | "smart-pool" | "scenario";
        policyDigest: string;
        target: {
            mode: "inherit";
        } | {
            mode: "explicit";
            provider: string;
            model: string;
            reasoningEffort?: string;
        };
        state: "unknown" | "running" | "completed" | "failed" | "cancelled" | "cancelling" | "preparing";
        createdAt: string;
        updatedAt: string;
        ownerProcess?: string | undefined;
        childId?: string | undefined;
        name?: string | undefined;
        stopReason?: string | undefined;
        diagnostic?: string | undefined;
        task?: {
            id: string;
            revision: number;
            writeScopes: string[];
        } | undefined;
    }[];
    list(teamId: string): ExecutionRecord[];
    private commit;
    begin(teamId: string, input: Pick<ExecutionRecord, 'categoryId' | 'categoryNameAtStart' | 'categoryOrigin' | 'source' | 'target' | 'policyDigest' | 'task'>, limit: number): ExecutionRecord;
    update(teamId: string, id: string, patch: Partial<Pick<ExecutionRecord, 'state' | 'childId' | 'name' | 'stopReason' | 'diagnostic'>>, limit: number): void;
}
export {};
