export interface ReadHistoryTokenMeter {
    estimateMessage(message: unknown): number;
}
/** Call only for the admitted active agent at pre-step, outside session publication.
 * canCommit rechecks the caller's live tool/bridge policy immediately before append. */
export declare function pruneAgyReadHistory(session: unknown, meter: ReadHistoryTokenMeter | undefined, signal?: AbortSignal, canCommit?: () => boolean): Promise<number>;
/** Exact body at issuance, never meta.output, an arbitrary event, or current disk.
 * A fork uses only records already in its own inherited prefix + local suffix. */
export declare function readAgyReadHistory(session: unknown, original: number, signal?: AbortSignal): Promise<string | undefined>;
