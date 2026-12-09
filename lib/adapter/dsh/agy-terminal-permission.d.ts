import { type TerminalPolicyReason } from './agy-terminal-policy.ts';
type Dict = Record<string, unknown>;
export type PermissionDecision = {
    outcome: {
        outcome: 'selected';
        optionId: string;
    } | {
        outcome: 'cancelled';
    };
};
type Reason = TerminalPolicyReason | 'validation script not permitted in read-only turn' | 'no unambiguous single-use option' | 'previously denied' | 'request already handled' | 'permission request limit reached' | 'permission review disabled' | 'executor confinement unverified' | 'review refused or stale';
export interface TerminalReply {
    decision: PermissionDecision;
    denied?: Reason;
}
export type TerminalState = {
    cwd: string;
    allowWrite: boolean;
    reviewEnabled: boolean;
    active: boolean;
};
export type LiveTerminalPolicy = () => Omit<TerminalState, 'cwd'>;
/** Only an executor which OWNS the actual terminal action may implement this.
 * Its lease must cover the exact action, workspace-only I/O, no egress, and
 * no access to host credentials. Neither an ACP frame nor a policy flag is a lease. */
export interface ConfinedActionReviewer {
    lease(binding: string): object | undefined;
    review(data: {
        goal: 'validate delegated workspace';
        command: string;
        directory: '.';
    }, signal: AbortSignal): Promise<unknown>;
}
export declare function staticTerminalReply(frame: Dict, state: TerminalState): TerminalReply;
/** Per turn, never global or shared between ACP sessions. No permit cache. */
export declare function agyTerminalGate(read: () => TerminalState, signal: AbortSignal, reviewer?: ConfinedActionReviewer, timeoutMs?: number): (frame: Dict) => Promise<TerminalReply>;
export {};
