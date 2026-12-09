type Dict = Record<string, unknown>;
export declare function terminalFrame(call: Dict): boolean;
export declare function terminalAction(call: Dict): {
    command: string;
    directory: string;
} | undefined;
export declare function terminalFamily(call: Dict): "find" | "cat" | "grep" | "git" | "head" | "pwd" | "ls" | "stat" | "tail" | "rg" | "wc" | "mkdir" | "touch" | "cp" | "mv" | "rm" | "rmdir" | "npm" | "generic";
export type TerminalPolicyReason = 'path outside permitted workspace boundary' | 'workspace path could not be verified' | 'write operation in read-only turn' | 'unsupported command, pipeline or arguments';
export type TerminalVerdict = {
    kind: 'allow';
} | {
    kind: 'deny';
    reason?: TerminalPolicyReason;
} | {
    kind: 'review';
    command: string;
    directory: string;
    binding: string;
};
export declare function classifyAgyTerminal(call: Dict, workspace: string, allowWrite: boolean): TerminalVerdict;
export {};
