/** About this dispatch attempt, not child completion or the safety of a retry. */
declare const nextAction: {
    readonly accepted: "Continue independent work; if only waiting, end the turn for automatic delivery.";
    readonly not_started: "Report or correct the blocker; do not substitute a delegation or retry unchanged.";
    readonly unconfirmed: "Check the existing child and partial effects before deciding what to do. Do not resubmit.";
    readonly accepted_with_error: "Stop dependent work and inspect the existing child and partial effects. Do not resubmit.";
};
export declare const acceptedReceipt: (name: string) => {
    status: "accepted";
    name: string;
    nextAction: "Continue independent work; if only waiting, end the turn for automatic delivery.";
};
/** A locally authored preparation diagnostic, never arbitrary provider/approval text. */
export declare class PreparationRefused extends Error {
}
type FailureStatus = Exclude<keyof typeof nextAction, 'accepted'>;
type Detail = {
    name?: string;
    executionId?: string;
    taskId?: string;
    cause?: unknown;
};
/** Retain a cause for local diagnostics. Only pass a disclosure-safe reason and witnessed identifiers. */
export declare class DispatchReceiptError extends Error {
    readonly status: FailureStatus;
    readonly reason: string;
    readonly childName: string | undefined;
    readonly executionId: string | undefined;
    constructor(status: FailureStatus, reason: string, detail?: Detail);
}
export declare const receiptError: (status: FailureStatus, reason: string, detail?: Detail) => DispatchReceiptError;
export {};
