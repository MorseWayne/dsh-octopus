import { EventEmitter } from 'node:events';
import type { AgyInstallTaskSnapshot } from '../../../../core/agy-types.ts';
export declare const OFFICIAL_AGY_INSTALL_SH_URL = "https://antigravity.google/cli/install.sh";
export declare const OFFICIAL_AGY_INSTALL_PS1_URL = "https://antigravity.google/cli/install.ps1";
export declare class EnvSetupError extends Error {
    readonly status: number;
    constructor(message: string, status?: number);
}
export interface InstallRunContext {
    action: 'install' | 'update';
    env: NodeJS.ProcessEnv;
    binPath: string | null;
    signal: AbortSignal;
    appendLog: (line: string) => void;
}
export interface AgyInstallerOptions {
    resolveBin: () => string | null;
    platform?: NodeJS.Platform;
    onInstalled?: (binPath: string) => void | Promise<void>;
    /** Test seam to replace real subprocess execution. */
    runner?: (ctx: InstallRunContext) => Promise<void>;
    log?: ((msg: string) => void) | undefined;
}
/**
 * Safely manages one-click official Antigravity CLI (`agy`) installation and upgrades.
 * Only executes fixed official Google installer URLs — never arbitrary user commands.
 */
export declare class AgyInstaller extends EventEmitter {
    private readonly platform;
    private task;
    private activeController;
    private activePromise;
    private readonly opts;
    constructor(opts: AgyInstallerOptions);
    get manualInstallCommand(): string;
    getSnapshot(): AgyInstallTaskSnapshot;
    isRunning(): boolean;
    start(input?: {
        action?: 'install' | 'update';
        proxyUrl?: string | undefined;
    }): AgyInstallTaskSnapshot;
    /** Wait for the active task to finish (primarily useful for tests). */
    waitForCompletion(): Promise<AgyInstallTaskSnapshot>;
    dispose(): void;
}
