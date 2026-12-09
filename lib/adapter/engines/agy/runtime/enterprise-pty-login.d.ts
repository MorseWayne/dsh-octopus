import { type ChildProcess } from 'node:child_process';
import type { AccountLoginSessionSnapshot as Snapshot } from '../../../../core/agy-types.ts';
export type SpawnEnterprisePty = (bin: string, opts: {
    cwd: string;
    env: NodeJS.ProcessEnv;
}) => ChildProcess;
export declare const spawnEnterprisePty: SpawnEnterprisePty;
export declare class WizardConflict extends Error {
    readonly status = 409;
}
interface WizardOptions {
    child: ChildProcess;
    snapshot: Snapshot;
    changed: () => void;
    ready: () => boolean;
    binding?: (() => {
        gcpProjectId?: string | undefined;
        gcpLocation?: string | undefined;
    } | undefined) | undefined;
    watchReady?: ((onChange: () => void) => () => void) | undefined;
    commit: () => Promise<void>;
    cleanup: () => void;
    now: () => number;
    startMs: number;
    idleMs: number;
    exchangeMs: number;
    codeSubmitDelayMs?: number | undefined;
}
export declare class EnterpriseWizard {
    private readonly screen;
    private readonly decoder;
    private stage;
    private offer?;
    private consumed?;
    private submittedCode?;
    private oauthParams;
    private closingVeto?;
    private settleTimer?;
    private settleFrame?;
    private exiting;
    private pendingReturn?;
    private timer?;
    private submitTimer?;
    private drain?;
    private unsubscribe?;
    private closing;
    private reaped;
    private finished;
    private waiters;
    private get s();
    private readonly opts;
    constructor(opts: WizardOptions);
    private deadline;
    private timeout;
    private progress;
    private notify;
    wait(): Promise<Snapshot>;
    private advance;
    private stop;
    private clear;
    private end;
    private fail;
    cancel(): void;
    private shutdownVeto;
    private matchesBinding;
    private closed;
    private get incomplete();
    private page;
    private legal;
    private finishTerminal;
    private unsettle;
    private settledBinding;
    private parse;
    private current;
    private consume;
    private write;
    code(code: string, version: unknown): Promise<Snapshot>;
    step(input: Record<string, unknown>): Promise<Snapshot>;
}
export {};
