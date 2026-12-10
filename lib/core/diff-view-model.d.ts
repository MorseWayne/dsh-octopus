/**
 * Pure, browser-safe view model builders for the VS Code-grade worktree diff reviewer:
 * - Generated / build-artifact file classification
 * - Raw git header suppression (no `diff --git`, `index`, `---`, `+++` lines in code panes)
 * - Word/token-level inline diff pairing (LCS with prefix/suffix trimming & guardrail)
 * - Split (side-by-side) and Unified row alignment
 * - Nested collapsible directory tree builder with single-child folder compaction
 */
import type { ParsedDiffFile, ParsedDiffLine } from './diff-annotations.ts';
import { type DiffLanguage, type SyntaxToken, type SyntaxTokenKind } from './diff-syntax.ts';
import type { LocalAgentDiffFile } from './local-agent-runs.ts';
export interface InlineDiffSpan {
    text: string;
    changed: boolean;
}
export interface StyledDiffSegment {
    text: string;
    syntax: SyntaxTokenKind;
    changed: boolean;
}
export interface DiffRenderLine {
    raw: ParsedDiffLine;
    kind: 'add' | 'del' | 'ctx';
    content: string;
    oldLine?: number | undefined;
    newLine?: number | undefined;
    side: 'old' | 'new';
    anchorLine?: number | undefined;
    whitespaceOnly?: boolean | undefined;
    inlineSpans?: readonly InlineDiffSpan[] | undefined;
}
export type UnifiedDiffRow = {
    kind: 'hunk';
    id: string;
    header: string;
    rangeText: string;
    contextText: string;
    hunkIndex: number;
} | {
    kind: 'line';
    id: string;
    line: DiffRenderLine;
} | {
    kind: 'notice';
    id: string;
    text: string;
};
export type SplitDiffRow = {
    kind: 'hunk';
    id: string;
    header: string;
    rangeText: string;
    contextText: string;
    hunkIndex: number;
} | {
    kind: 'pair';
    id: string;
    left: DiffRenderLine | null;
    right: DiffRenderLine | null;
    modified: boolean;
} | {
    kind: 'notice';
    id: string;
    text: string;
};
export interface DiffFileViewModel {
    meta: LocalAgentDiffFile;
    path: string;
    directory: string;
    filename: string;
    language: DiffLanguage;
    generated: boolean;
    isBinary: boolean;
    binaryText?: string | undefined;
    renamedFrom?: string | undefined;
    hunkCount: number;
    hasHunks: boolean;
    unifiedRows: UnifiedDiffRow[];
    splitRows: SplitDiffRow[];
}
export interface DiffTreeDirNode {
    kind: 'dir';
    path: string;
    name: string;
    children: DiffTreeNode[];
    fileCount: number;
    additions: number;
    deletions: number;
}
export interface DiffTreeFileNode {
    kind: 'file';
    path: string;
    name: string;
    file: LocalAgentDiffFile;
}
export type DiffTreeNode = DiffTreeDirNode | DiffTreeFileNode;
export declare function isGeneratedDiffPath(filePath: string): boolean;
export declare function partitionDiffFiles(files: readonly LocalAgentDiffFile[], hideGenerated: boolean): {
    visible: LocalAgentDiffFile[];
    hiddenGeneratedCount: number;
    generatedCount: number;
};
export declare function filterDiffFiles(files: readonly LocalAgentDiffFile[], query: string, viewed?: ReadonlySet<string>): LocalAgentDiffFile[];
export declare function isRawGitHeaderLine(line: ParsedDiffLine): boolean;
export declare function parseHunkHeader(text: string): {
    rangeText: string;
    contextText: string;
};
export declare function splitDiffPath(filePath: string): {
    directory: string;
    filename: string;
};
export declare function tokenizeForInlineDiff(text: string): string[];
export declare function computeInlineDiff(oldText: string, newText: string): {
    oldSpans: InlineDiffSpan[];
    newSpans: InlineDiffSpan[];
};
export declare function mergeSyntaxAndInlineSpans(syntaxTokens: readonly SyntaxToken[], inlineSpans?: readonly InlineDiffSpan[]): StyledDiffSegment[];
export declare function buildDiffFileViewModel(meta: LocalAgentDiffFile, parsed: ParsedDiffFile | undefined, options?: {
    ignoreWhitespace?: boolean | undefined;
}): DiffFileViewModel;
export declare function buildDiffFileTree(files: readonly LocalAgentDiffFile[]): DiffTreeNode[];
export declare function diffstatSegments(additions: number, deletions: number, slots?: number): ('add' | 'del' | 'neutral')[];
