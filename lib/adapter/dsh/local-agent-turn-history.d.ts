import type { LocalAgentRunEvidence } from '../../core/agent-adapter.ts';
export interface LocalAgentTurnResult {
    evidence?: LocalAgentRunEvidence;
    runId: string;
    turn: number;
    status: 'completed' | 'failed' | 'killed';
    response?: string;
    routeSummary?: string;
    accountId?: string;
    error?: string;
    persistenceWarning?: string;
}
export type TurnReference = Pick<LocalAgentTurnResult, 'turn' | 'status' | 'persistenceWarning'>;
export declare function writePrivateJson(path: string, data: unknown): void;
export declare function persistenceWarning(message: string, error: unknown): string;
/** Full answers are written once and read on demand, independently of UI snapshots. */
export declare class LocalAgentTurnHistory {
    private readonly runId;
    private readonly dir;
    private readonly refs;
    private readonly volatile;
    private cached;
    constructor(runId: string, storagePath?: string, refs?: TurnReference[]);
    index(): TurnReference[];
    recoverCommitted(turn: number): LocalAgentTurnResult | undefined;
    private readFile;
    save(result: LocalAgentTurnResult): LocalAgentTurnResult;
    private remember;
    get(turn: number): LocalAgentTurnResult | undefined;
    discard(): void;
    private remove;
}
