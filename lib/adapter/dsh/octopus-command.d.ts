import type { Context } from '@deepseek-ai/cordis';
import type { RoutingConfig } from '../../core/routing-policy.ts';
import type { LocalAgentTools } from './local-agent-tools.ts';
export declare function installOctopusCommand(ctx: Context, tools: LocalAgentTools, config: () => RoutingConfig, agyStatus: () => string): void;
