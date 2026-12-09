import { type MirrorFileDiff, type MirrorReadLine, type MirrorSearchFileGroup, type MirrorStepItem, type MirrorWebSource } from '../../core/agy-mirror-presentation.ts';
export type AgyToolRowState = 'preparing' | 'running' | 'ok' | 'error' | 'stopped';
export type AgyToolCategory = 'terminal' | 'diff' | 'read' | 'search' | 'web_search' | 'web_fetch' | 'steps' | 'agent' | 'schedule' | 'task' | 'file_op' | 'other';
export interface AgyToolArgsViewLike {
    text?(key: string): string | undefined;
    complete?(key: string): boolean;
}
export interface AgyToolBlockLike {
    readonly kind?: 'tool-result';
    readonly phase?: 'preparing' | 'start';
    readonly callId: string;
    readonly name?: string;
    readonly args?: AgyToolArgsViewLike;
    readonly argsRaw?: string;
    readonly call?: {
        name: string;
        argsRaw: string;
    } | null;
    readonly content?: ReadonlyArray<{
        type: string;
        text?: string;
    }>;
    readonly isError?: boolean;
    readonly error?: {
        name: string;
        code: string;
        reason?: string;
    } | undefined;
    readonly meta?: unknown;
}
export interface AgyTerminalCardData {
    command: string;
    cwd?: string | undefined;
    output?: string | undefined;
    exitCode?: number | null;
    signal?: string | undefined;
    running: boolean;
}
export interface AgyDiffCardData {
    diffs: MirrorFileDiff[];
}
export interface AgyReadCardData {
    label: string;
    lines: MirrorReadLine[];
    totalLines: number;
    lang?: string;
}
export type AgySearchCardData = {
    kind: 'matches';
    files: MirrorSearchFileGroup[];
    truncated: boolean;
    total: number;
} | {
    kind: 'paths';
    paths: string[];
    truncated: boolean;
    total: number;
};
export type AgyWebCardData = {
    kind: 'search';
    sources: MirrorWebSource[];
    truncated: boolean;
} | {
    kind: 'fetch';
    url: string;
    statusCode: number;
    truncated: boolean;
};
export interface AgyStepsCardData {
    items: MirrorStepItem[];
    done: number;
    total: number;
    activeTitle?: string;
}
export interface AgyMirrorRowViewModel {
    category: AgyToolCategory;
    state: AgyToolRowState;
    title: string;
    summary: string;
    summarySuffix?: string;
    exitLabel?: string;
    errorSummary?: string;
    filePath?: string;
    filePathLine?: number;
    href?: string;
    terminal?: AgyTerminalCardData;
    diff?: AgyDiffCardData;
    read?: AgyReadCardData;
    search?: AgySearchCardData;
    web?: AgyWebCardData;
    steps?: AgyStepsCardData;
    inputText?: string;
    outputText?: string;
    expandable: boolean;
}
export interface MirrorRowDeriveOptions {
    cwd?: string | undefined;
    home?: string | undefined;
    locale?: 'zh' | 'en';
}
export declare function relativizeDisplayPath(text: string, cwd?: string, home?: string): string;
export declare function deriveAgyMirrorRowModel(block: AgyToolBlockLike, options?: MirrorRowDeriveOptions): AgyMirrorRowViewModel;
