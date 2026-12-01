import type { Context } from '@deepseek-ai/cordis';
type ReviewerCheck = (provider: string) => void;
/** The Connection router is responsible for authentication and owner authorization.
 * Never mount this directly on webServer; that would bypass the Connection guard. */
export declare function activationPreflightRoute(check: ReviewerCheck): {
    path: string;
    methods: readonly ["GET"];
    requestBody: "buffered";
    fetch(request: Request): Promise<Response>;
};
export declare function installActivationPreflight(ctx: Context): void;
export {};
