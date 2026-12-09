import { LlmAdapter, type ToolSchema, type GenerateOptions, type LlmModelInfo, type LlmProviderInfo, type LlmResolvedModelInfo, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { type McpToolView } from '../../../../core/agy-mcp-step.ts';
import { type PluginConfig } from '../../../../core/agy-types.ts';
import { type AcpSessionPool } from '../runtime/session-pool.ts';
import { type ReadPromptImage, type ReadPromptFile } from './prompt-builder.ts';
import { type AcpRunStore } from './run-store.ts';
export interface AcpAdapterDeps {
    getConfig: () => PluginConfig;
    pool: AcpSessionPool;
    runs: AcpRunStore;
    scopeMcpTools?: (key: string, declared: readonly ToolSchema[], codeMode: boolean) => McpToolView;
    readImage?: ReadPromptImage | undefined;
    readFileStream?: ReadPromptFile | undefined;
    log?: ((msg: string) => void) | undefined;
}
export declare function resolveAutoReviewRedirectOptions(options: GenerateOptions<string>, cfg: Pick<PluginConfig, 'enabled' | 'autoReviewProvider' | 'autoReviewModel' | 'autoReviewEffort'>): GenerateOptions<string> | null;
export declare class AcpAdapter extends LlmAdapter {
    private readonly recordingSessions;
    private readonly deps;
    constructor(deps: AcpAdapterDeps);
    private inputModalities;
    providerInfo(_provider: string): LlmProviderInfo;
    listModels(_provider: string): Promise<LlmModelInfo[]>;
    resolveModel(_provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo>;
    private modelInfo;
    prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<{
        model: LlmResolvedModelInfo;
        stream(options: GenerateOptions<string>): AsyncIterable<StreamChunk>;
    }>;
    stream(options: GenerateOptions<string>, verifySelection?: boolean): AsyncIterable<StreamChunk>;
    private startRecording;
    private logContinuation;
    private deliverToolResults;
    private resolveMcpReceipt;
    private streamAuxiliary;
    private driveRecording;
}
