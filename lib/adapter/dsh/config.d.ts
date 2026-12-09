import type { Context } from '@deepseek-ai/cordis';
import Schema from '@deepseek-ai/schemastery';
import type { RoutingConfig } from '../../core/routing-policy.ts';
export declare const Config: Schema<Schemastery.ObjectS<NoInfer<{
    routing: Schema<any, any, "volatile">;
    stateDir: Schema<string, string, "plain">;
    agyAcp: Schema<import("@deepseek-ai/cosmokit").Dict<any, string>, import("@deepseek-ai/cosmokit").Dict<any, string>, "plain">;
    localAgentExecution: Schema<Schemastery.ObjectS<NoInfer<{
        maxConcurrentPerSession: Schema<number, number, "defined">;
        wakeOnResult: Schema<boolean, boolean, "defined">;
    }>>, Schemastery.ObjectT<NoInfer<{
        maxConcurrentPerSession: Schema<number, number, "defined">;
        wakeOnResult: Schema<boolean, boolean, "defined">;
    }>>, "plain">;
}>>, Schemastery.ObjectT<NoInfer<{
    routing: Schema<any, any, "volatile">;
    stateDir: Schema<string, string, "plain">;
    agyAcp: Schema<import("@deepseek-ai/cosmokit").Dict<any, string>, import("@deepseek-ai/cosmokit").Dict<any, string>, "plain">;
    localAgentExecution: Schema<Schemastery.ObjectS<NoInfer<{
        maxConcurrentPerSession: Schema<number, number, "defined">;
        wakeOnResult: Schema<boolean, boolean, "defined">;
    }>>, Schemastery.ObjectT<NoInfer<{
        maxConcurrentPerSession: Schema<number, number, "defined">;
        wakeOnResult: Schema<boolean, boolean, "defined">;
    }>>, "plain">;
}>>, "plain">;
export type Config = ReturnType<typeof Config>;
export declare function readRoutingConfig(config: Config): RoutingConfig;
export declare function installConfigValidation(ctx: Context): void;
