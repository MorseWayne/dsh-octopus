import { pruneAgyReadHistory } from './read-history-prune.ts';
interface Owner {
    session: {
        id: string;
        requestHeader?(): {
            config?: Route;
        } | undefined;
    };
    ctx?: {
        get(name: string): unknown;
    };
}
interface Route {
    provider: string;
    model: string;
}
interface Step {
    agent: Owner;
    signal: AbortSignal;
    modelSelection: Route;
}
interface Assembly extends Partial<Step> {
    scope?: object;
    session?: object;
    toolStep?: {
        agent: object;
        declares(definition: object): boolean;
    };
}
interface Options {
    mirror: object;
    reader: object;
    /** The actual attached, published bridge, or undefined when recovery isn't available. */
    bridge(owner: Owner, model: string): object | undefined;
    toolsStillVisible(owner: Owner): boolean;
    warn(): void;
}
export declare function createReadHistoryGate(options: Options, prune?: typeof pruneAgyReadHistory): {
    observe(c: Assembly): void;
    before({ agent, signal, modelSelection }: Step): Promise<void>;
};
export {};
