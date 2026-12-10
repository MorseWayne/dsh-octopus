type Dict = Record<string, unknown>;
export interface TerminalActionOptions {
    allowArgv?: boolean;
    strictMetadata?: boolean;
}
export declare function hasTerminalOverrides(call: Dict): boolean;
export declare function terminalFrame(call: Dict): boolean;
export declare function terminalAction(call: Dict, options?: boolean | TerminalActionOptions): {
    command: string;
    directory: string;
} | undefined;
export {};
