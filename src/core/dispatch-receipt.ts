/** About this dispatch attempt, not child completion or the safety of a retry. */
const nextAction = {
  accepted: 'Continue independent work; if only waiting, end the turn for automatic delivery.',
  not_started: 'Report or correct the blocker; do not substitute a delegation or retry unchanged.',
  unconfirmed: 'Check the existing child and partial effects before deciding what to do. Do not resubmit.',
  accepted_with_error: 'Stop dependent work and inspect the existing child and partial effects. Do not resubmit.',
} as const;

export const acceptedReceipt = (name: string) => ({ status: 'accepted' as const, name, nextAction: nextAction.accepted });

/** A locally authored preparation diagnostic, never arbitrary provider/approval text. */
export class PreparationRefused extends Error {}

type FailureStatus = Exclude<keyof typeof nextAction, 'accepted'>;
type Detail = { name?: string; executionId?: string; taskId?: string; cause?: unknown };

/** Retain a cause for local diagnostics. Only pass a disclosure-safe reason and witnessed identifiers. */
export class DispatchReceiptError extends Error {
  readonly status: FailureStatus;
  readonly reason: string;
  readonly childName: string | undefined;
  readonly executionId: string | undefined;

  constructor(status: FailureStatus, reason: string, detail: Detail = {}) {
    const ids = [detail.name && `child=${detail.name}`, detail.executionId && `executionId=${detail.executionId}`, detail.taskId && `taskId=${detail.taskId}`].filter(Boolean);
    super(`${status}${ids.length ? ` (${ids.join(', ')})` : ''}: ${reason} ${nextAction[status]}`, { cause: detail.cause });
    this.status = status;
    this.reason = reason;
    this.childName = detail.name;
    this.executionId = detail.executionId;
  }
}

export const receiptError = (status: FailureStatus, reason: string, detail?: Detail) => new DispatchReceiptError(status, reason, detail);
