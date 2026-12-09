import { type AgyAcpEngine } from '../engines/agy/engine.ts';
import { type AdapterOptions } from '../agents/registry.ts';
import type { Context } from '@deepseek-ai/cordis';
import type { ContextFormed } from '@deepseek-ai/dsh-llm';
import { NativeTeams } from './native-team.ts';
import { type ReviewedCoverage } from './reviewed-coverage.ts';
import { type LocalAgentDiscovery } from './local-agent-discovery.ts';
import { LocalAgentTools, type LocalAgentRunner } from './local-agent-tools.ts';
import type { ModelEvidence } from '../../core/model-evidence.ts';
import { Config } from './config.ts';
import { REMINDER_SOURCE } from '../../core/native-subagent.ts';
import { ExecutionStore } from '../../core/execution-store.ts';
export { Config } from './config.ts';
export declare const name = "team-router";
export declare const inject: string[];
declare module '@deepseek-ai/dsh-llm' {
    interface MessageSourceMap {
        [REMINDER_SOURCE]: {
            kind: typeof REMINDER_SOURCE;
        } & ContextFormed;
    }
}
export declare class TeamRouter {
    readonly agyEngine: AgyAcpEngine;
    readonly teams: NativeTeams;
    readonly store: ExecutionStore;
    private readonly tasks;
    private readonly ownedTeamTools;
    private readonly registrations;
    private readonly active;
    private stopped;
    private readonly reviewed;
    readonly localAgents: LocalAgentTools;
    private readonly ctx;
    private readonly configuration;
    constructor(ctx: Context, configuration: Config, dependencies?: AdapterOptions & {
        coverage?: ReviewedCoverage;
        cards?: readonly ModelEvidence[];
        localAgentDiscovery?: LocalAgentDiscovery;
        localAgentRunner?: LocalAgentRunner;
    });
    private caller;
    private preflight;
    private delegate;
    private install;
    private release;
    private isLiveRoot;
    private sessionAuthorization;
    private guidanceState;
    private localPromptContext;
    private renderPromptGuidance;
    start(): Promise<void>;
    stop(): void;
}
export declare function apply(ctx: Context, config: Config): Promise<void>;
