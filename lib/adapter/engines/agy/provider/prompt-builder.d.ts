import type { ContentBlock } from '@deepseek-ai/dsh-llm';
import type { PromptContentBlock } from '../acp/protocol.ts';
/** Structural message contract supporting both older DSH and newer `role: 'tool'` messages. */
export interface PromptMessage {
    readonly role: string;
    readonly source?: {
        readonly kind?: string;
        readonly provider?: string;
        readonly form?: string;
        readonly compactionId?: string;
    };
    readonly toolCallId?: unknown;
    readonly isError?: boolean;
    readonly content: readonly HostBlock[];
}
interface HostFileBlock {
    type: 'file';
    attachment: {
        attachmentId: string;
        name: string;
        bytes: number;
    };
}
type HostImageBlock = Extract<ContentBlock, {
    type: 'image';
}>;
type HostBlock = ContentBlock | HostFileBlock | {
    type: 'tool-result';
    content: readonly HostBlock[];
    toolCallId?: unknown;
    isError?: boolean;
};
type FileRef = HostFileBlock['attachment'];
export type ReadPromptFile = (ref: FileRef, signal?: AbortSignal) => AsyncIterable<Uint8Array>;
type ImageRef = HostImageBlock['attachment'];
export type ReadPromptImage = (ref: ImageRef, signal?: AbortSignal) => Promise<{
    data: Uint8Array;
    ref: ImageRef;
}>;
export interface PreparedSystemPrompt {
    append: string;
    hash: string;
}
/** Return the newest durable DSH compaction checkpoint identity present in the surface, if any. */
export declare function latestCompactionId(messages: readonly PromptMessage[]): string | null;
export declare const MAX_IMAGE_ATTACHMENT_BYTES: number;
export declare const MAX_TEXT_ATTACHMENT_BYTES: number;
export declare const MAX_AUDIO_ATTACHMENT_BYTES: number;
export declare const MAX_PDF_ATTACHMENT_BYTES: number;
export declare const MAX_TOTAL_ATTACHMENTS_BYTES: number;
export interface PromptBuildCapabilities {
    image?: boolean;
    audio?: boolean;
    embeddedContext?: boolean;
}
export interface PrepareSystemPromptOptions {
    /** Legacy flag: when true and `replacementGuidance` is omitted, injects DSH subagent routing guidance. */
    hasBridgedSubagentTools?: boolean;
    /** Dynamic replacement guidance lines generated from active `'replace'` groups in `mcpToolPolicy`. */
    replacementGuidance?: readonly string[];
    /** Compact catalog of on-demand DSH tools exposed via `dsh_discover_tools` / `dsh_call_tool`. */
    lazyToolCatalog?: string | null;
}
export declare function extractSystemPrompt(system: string | undefined, messages?: readonly PromptMessage[]): string;
export declare function prepareSystemPrompt(system?: string, messages?: readonly PromptMessage[], opts?: PrepareSystemPromptOptions): PreparedSystemPrompt | null;
export declare function buildSystemPromptBlock(append: string, updated: boolean): PromptContentBlock;
export declare function buildMidTurnPromptBlock(messages: readonly {
    source: string;
    text: string;
}[]): {
    type: 'text';
    text: string;
};
export declare function prepareAuxiliarySystemPrompt(purpose: string, system?: string, messages?: readonly PromptMessage[]): {
    append: string;
    fallbackBlock: PromptContentBlock;
};
export declare function buildPromptBlocks(messages: readonly PromptMessage[], isFirstTurn: boolean, digestBudgetChars?: number, _capabilities?: PromptBuildCapabilities): PromptContentBlock[];
/** Resolve only current, admitted attachment occurrences via DSH's attachment service.
 * Size checks precede both reads and base64 expansion. Capabilities must be explicit. */
export declare function buildPromptBlocksWithAttachments(messages: readonly PromptMessage[], isFirstTurn: boolean, digestBudgetChars?: number, capabilities?: PromptBuildCapabilities, readImage?: ReadPromptImage, signal?: AbortSignal, readFileStream?: ReadPromptFile): Promise<PromptContentBlock[]>;
/**
 * Format all messages into one-shot ACP PromptContentBlock[] for stateless auxiliary calls
 * such as `session-title` or `compaction`.
 */
export declare function buildAuxiliaryPromptBlocks(messages: readonly PromptMessage[]): PromptContentBlock[];
export {};
