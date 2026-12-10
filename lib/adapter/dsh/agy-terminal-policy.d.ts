export { terminalAction, terminalFrame } from '../../core/agy-terminal-action.ts';
type Dict = Record<string, unknown>;
export declare function terminalFamily(call: Dict): "find" | "cat" | "grep" | "git" | "pwd" | "cp" | "mv" | "rm" | "rmdir" | "touch" | "mkdir" | "head" | "tail" | "stat" | "rg" | "ls" | "wc" | "generic" | "npm";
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
