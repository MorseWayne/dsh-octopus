import { type EnvironmentCheckReport, type StatusSnapshot } from '../../../../core/agy-types.ts';
import type { FilePolicy } from './permission-manager.ts';
import type { AcpSessionPool } from './session-pool.ts';
export interface DoctorDeps {
    pool: AcpSessionPool;
    resolveBin: () => string | null;
    prepareArgv: (argv: string[], policy: FilePolicy, signal?: AbortSignal) => Promise<string[]>;
    configFilePath?: string;
    sessionsFilePath?: string;
}
/**
 * Formats a structured, credential-sanitized status overview for `/agy-acp` / `/agy-acp status`.
 */
export declare function formatAgyStatusReport(status: StatusSnapshot, now?: number): string;
/**
 * Executes a 5-step strictly read-only, sandbox-confined environment self-check for `/agy-acp doctor`
 * and the console "Environment Setup" wizard.
 */
export declare function runAgyDoctor(deps: DoctorDeps, signal?: AbortSignal): Promise<{
    ok: boolean;
    text: string;
    report: EnvironmentCheckReport;
}>;
