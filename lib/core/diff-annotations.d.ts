/**
 * Pure, browser-safe unified diff parser and line-anchored review annotation
 * prompt builder (used by both the right-sidebar UI and unit tests).
 */
export type DiffLineKind = 'meta' | 'hunk' | 'add' | 'del' | 'ctx';
export interface ParsedDiffLine {
    id: string;
    file: string;
    kind: DiffLineKind;
    text: string;
    oldLine?: number;
    newLine?: number;
    annotatable: boolean;
}
export interface ParsedDiffFile {
    path: string;
    lines: ParsedDiffLine[];
}
export interface DiffAnnotation {
    id: string;
    file: string;
    line?: number;
    side: 'new' | 'old';
    code: string;
    note: string;
}
export declare function parseUnifiedDiff(diffText: string, filePath?: string): ParsedDiffFile[];
export declare function formatDiffAnnotationsPrompt(annotations: readonly DiffAnnotation[], worktreeBranch?: string): string;
export declare function buildConflictResolutionPrompt(branch: string, baseBranch: string, errorDetail?: string): string;
export interface HandoffPromptInput {
    sourceAgentLabel: string;
    sourceModel?: string;
    category: string;
    description: string;
    sourceResponse?: string;
    worktreeBranch?: string;
    extraInstructions?: string;
}
export declare function buildHandoffPrompt(input: HandoffPromptInput): string;
