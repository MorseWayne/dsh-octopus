import type { ActiveCategory, ActiveRegistry } from './active-registry.ts';
import { type LocalAgentId, type LocalAgentWritePolicy } from './local-agents.ts';
import type { RoutingConfig } from './routing-policy.ts';
export interface RoutePair {
    readonly provider: string;
    readonly model: string;
}
export interface ExplicitNativeRoute extends RoutePair {
    readonly reasoningEffort?: string;
}
export interface LocalAgentsPromptContext {
    readonly readyAgents: readonly LocalAgentId[];
    readonly writePolicy: LocalAgentWritePolicy;
}
export interface SessionRouteContext {
    /** undefined: no filter; null: parent pair only; list: exact Session grants. */
    readonly authorizedRoutes?: readonly RoutePair[] | null;
    /** The live host authorization service failed to read; neither grants nor fallback are verified. */
    readonly authorizationUnavailable?: boolean;
    readonly parentRoute?: {
        readonly provider?: string;
        readonly model?: string;
        readonly reasoningEffort?: string | undefined;
    };
    readonly isRoot?: boolean;
    readonly localAgents?: LocalAgentsPromptContext;
}
interface CategoryIdentity {
    readonly category: string;
    readonly entry: ActiveCategory;
}
export type ResolvedCategoryRoute = CategoryIdentity & ({
    readonly mode: 'inherit';
    readonly route?: never;
} | {
    readonly mode: 'explicit' | 'unauthorized';
    readonly route: ExplicitNativeRoute;
});
type AuthorizedCategoryRoute = CategoryIdentity & {
    readonly mode: 'explicit';
    readonly route: ExplicitNativeRoute;
};
export interface SessionRouteGroup {
    readonly route: ExplicitNativeRoute;
    readonly entries: readonly AuthorizedCategoryRoute[];
}
export interface SessionRoutingPlan {
    readonly entries: readonly ResolvedCategoryRoute[];
    readonly explicitRoutes: readonly ExplicitNativeRoute[];
    readonly explicitGroups: readonly SessionRouteGroup[];
    readonly inheritAllowed: boolean;
}
export type SubagentValidationResult = {
    readonly ok: true;
} | {
    readonly ok: false;
    readonly reason: string;
};
export declare function projectSessionPlan(registry: ActiveRegistry, session?: SessionRouteContext): SessionRoutingPlan;
export declare function buildNativeRoutingPlan(config: RoutingConfig, session?: SessionRouteContext): SessionRoutingPlan;
export declare function buildNativeSubagentGuidance(config: RoutingConfig, session?: SessionRouteContext): string;
export declare const REMINDER_SOURCE = "team-router:reminder";
export declare const REMINDER_REFRESH_TURNS = 4;
export declare const SMART_REMINDER_REFRESH_TURNS = 4;
export interface VisibleReminderMessage {
    readonly role: string;
    readonly sourceKind: string;
    readonly text?: string;
}
/** Called for a pending human turn. Its input is not yet part of visibleMessages. */
export declare function shouldEmitNativeSubagentReminder(nextReminderText: string, visibleMessages: readonly VisibleReminderMessage[], refreshTurns?: number): boolean;
export declare function buildNativeSubagentReminder(config: RoutingConfig, session: SessionRouteContext): string;
export declare function buildSmartSubagentGuidance(config: RoutingConfig, local?: LocalAgentsPromptContext): string;
export declare function buildSmartSubagentReminder(config: RoutingConfig, local?: LocalAgentsPromptContext): string;
export declare function buildTeamFallbackGuidance(config: RoutingConfig, session?: SessionRouteContext): string;
export declare function validateNativeSubagentCall(config: RoutingConfig, args: unknown, session?: SessionRouteContext): SubagentValidationResult;
export {};
