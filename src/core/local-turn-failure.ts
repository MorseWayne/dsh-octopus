import type { LocalTurnReceipt } from './local-turn-receipt.ts';

// Shared diagnostics must not pull the host's task-report validator into the browser.
export class LocalTurnFailure extends Error {
  /** Stable adapter classification for the receipt. Never copy a peer's raw error code. */
  readonly code?: string;
  readonly source: LocalTurnReceipt['source'];
  readonly policyDenials: number;
  constructor(source: LocalTurnReceipt['source'], message: string, policyDenials = 0) {
    super(message);
    this.source = source;
    this.policyDenials = policyDenials;
  }
}
