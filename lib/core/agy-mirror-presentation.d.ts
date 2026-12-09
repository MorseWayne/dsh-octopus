export type MirrorToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'fetch' | 'other';
export interface MirrorLocation {
    path: string;
    line?: number;
}
export interface MirrorFileDiff {
    path: string;
    oldText: string | null;
    newText: string;
}
export interface MirrorReadLine {
    number: number;
    text: string;
}
export interface MirrorReadCardData {
    path: string;
    offset: number;
    lines: MirrorReadLine[];
    totalLines: number;
    lang?: string;
}
export interface MirrorSearchMatch {
    lineNumber: number;
    line: string;
}
export interface MirrorSearchFileGroup {
    path: string;
    matches: MirrorSearchMatch[];
}
export type MirrorSearchCardData = {
    shape: 'matches';
    files: MirrorSearchFileGroup[];
    truncated: boolean;
    total: number;
} | {
    shape: 'paths';
    paths: string[];
    truncated: boolean;
    total: number;
};
export interface MirrorWebSource {
    url: string;
    title?: string;
    snippet?: string;
    publishedAt?: string;
}
export interface MirrorStepItem {
    title: string;
    status: 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';
}
export interface MirrorAcpContentEntryLike {
    type?: string;
    content?: {
        type?: string;
        text?: string;
    };
    path?: string;
    oldText?: string | null;
    newText?: string;
}
export declare const TERMINAL_TOOL_NAMES: Set<string>;
export declare const EDIT_TOOL_NAMES: Set<string>;
export declare const WRITE_TOOL_NAMES: Set<string>;
export declare const READ_TOOL_NAMES: Set<string>;
export declare const SEARCH_TOOL_NAMES: Set<string>;
export declare const CONTENT_SEARCH_TOOL_NAMES: Set<string>;
export declare const PATH_SEARCH_TOOL_NAMES: Set<string>;
export declare const FETCH_TOOL_NAMES: Set<string>;
export declare const WEB_SEARCH_TOOL_NAMES: Set<string>;
export declare const WEB_FETCH_TOOL_NAMES: Set<string>;
export declare const DELETE_TOOL_NAMES: Set<string>;
export declare const MOVE_TOOL_NAMES: Set<string>;
export declare const STEPS_TOOL_NAMES: Set<string>;
export declare const SUBAGENT_TOOL_NAMES: Set<string>;
export declare const SCHEDULE_TOOL_NAMES: Set<string>;
export declare const TASK_TOOL_NAMES: Set<string>;
export declare const MAX_READ_CARD_LINES = 500;
export declare const MAX_SEARCH_ITEMS = 200;
export declare const MAX_WEB_SOURCES = 20;
export declare const MAX_DIFF_FILES = 16;
export declare function asRecord(v: unknown): Record<string, unknown> | null;
export declare function firstString(obj: Record<string, unknown> | null, keys: readonly string[]): string | undefined;
export declare function firstNumber(obj: Record<string, unknown> | null, keys: readonly string[]): number | undefined;
export declare function normalizeMirrorToolName(tool?: string): string;
export declare function inferLangFromPath(filePath: string): string | undefined;
export declare function classifyMirrorToolKind(tool?: string, rawKind?: string): MirrorToolKind;
export declare function extractMirrorFilePath(input: Record<string, unknown> | null, locations?: readonly MirrorLocation[]): string | undefined;
export declare function extractCommandFromInput(input: Record<string, unknown> | null): string | undefined;
export declare function extractCwdFromInput(input: Record<string, unknown> | null): string | undefined;
export declare function extractCommandDescription(input: Record<string, unknown> | null, title?: string, command?: string): string | undefined;
/** Extracts ACP standard `content: [{ type: 'diff', path, oldText, newText }]` entries. */
export declare function extractAcpContentDiffs(content?: readonly MirrorAcpContentEntryLike[]): MirrorFileDiff[];
export declare function isMirrorEdit(tool?: string, kind?: string): boolean;
export declare function editChunks(input: Record<string, unknown> | null): unknown[] | undefined;
export declare function editLineRange(input: Record<string, unknown> | null): {
    start?: number;
    end?: number;
};
/** Keep the source index with each valid pair so malformed siblings cannot shift line hints. */
export declare function editSegments(input: Record<string, unknown> | null, tool?: string): {
    start?: number;
    end?: number;
    index: number;
    oldText: string | null;
    newText: string;
}[];
/** Count only validated pairs. Never scan an unbounded raw ACP list to produce a label. */
export declare function editSegmentCount(input: Record<string, unknown> | null, tool?: string): number | undefined;
export declare function extractInputFileDiffs(tool: string | undefined, input: Record<string, unknown> | null, locations?: readonly MirrorLocation[], kind?: string): MirrorFileDiff[];
export declare function proposedEditLabel(path: string | undefined, line: number | undefined, count: unknown, zh: boolean): string;
export declare function formatDiffExcerpt({ path, oldText, newText }: MirrorFileDiff, head?: number, tail?: number, line?: number): string;
/** Excerpts from inputs and legacy metadata have no independent completion/offset evidence. */
export declare function recordedDiffPreview(diffs: readonly MirrorFileDiff[], more?: boolean): string | undefined;
export declare function inputEditPreview(tool: string | undefined, input: Record<string, unknown> | null, locations: readonly MirrorLocation[] | undefined, kind?: string): string | undefined;
export declare function unknownEditReceipt(output: string): boolean;
export declare function skipLeadingRuntimeTimestamps(lines: readonly string[]): number;
/** Only a terminal tool's structured status is execution evidence; another tool's `code` need not be an exit code. */
export declare function structuredTerminalExitCode(call: {
    name?: string;
    kind?: string;
    rawOutput?: unknown;
}): number | undefined;
/** Extracts exit code from agy command output header like `Command exited with code 0.` */
export declare function extractExitCodeFromText(text: string): number | undefined;
/** Strips agy runtime command preamble (`Created At:` / `Completed At:` / `Command exited with code N.` / `Command output:`) for clean terminal cards. */
export declare function cleanTerminalOutputText(text: string): string;
export declare function parseReadOutputData(filePath: string, outputText: string, offsetHintRaw?: number): MirrorReadCardData | null;
export declare function parseSearchOutputData(tool: string | undefined, kind: MirrorToolKind, input: Record<string, unknown> | null, outputText: string): MirrorSearchCardData | null;
export declare function parseWebSourcesFromText(text: string): MirrorWebSource[];
export declare function parseWebSourcesArray(raw: unknown): MirrorWebSource[] | undefined;
export declare function extractHttpStatusFromText(text: string): number | undefined;
export declare function extractStepsFromInput(input: Record<string, unknown> | null): MirrorStepItem[] | null;
