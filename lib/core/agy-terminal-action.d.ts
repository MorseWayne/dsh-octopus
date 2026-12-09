type Dict = Record<string, unknown>;
export declare function hasTerminalOverrides(call: Dict): boolean;
export declare function terminalFrame(call: Dict): boolean;
export declare function terminalAction(call: Dict, allowArgv?: boolean): {
    command: string;
    directory: string;
} | undefined;
export {};
