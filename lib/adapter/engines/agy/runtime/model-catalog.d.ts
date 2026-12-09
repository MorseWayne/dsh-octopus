import type { AcpConfigOption, SessionNewResult } from '../acp/protocol.ts';
import type { AcpModelOption } from '../../../../core/agy-types.ts';
export declare function selectOption(options: AcpConfigOption[] | undefined, key: string): AcpConfigOption | undefined;
export declare function values(option?: AcpConfigOption): import("../acp/protocol.ts").AcpConfigOptionValue[];
type Route = {
    kind: 'config';
    value: string;
    effort?: string | undefined;
} | {
    kind: 'legacy';
    value: string;
};
export interface ModelCatalog {
    models: AcpModelOption[];
    routes: ReadonlyMap<string, Route>;
}
interface CatalogSnapshot extends ModelCatalog {
    complete: boolean;
    currentModel: string | undefined;
    hasThoughtLevels: boolean;
}
export declare function modelCatalog(setup: Pick<SessionNewResult, 'configOptions' | 'models'>): CatalogSnapshot;
/** Only a full snapshot can remove models or replace known routes. */
export declare function mergeModelCatalog(previous: ModelCatalog, next: CatalogSnapshot): ModelCatalog;
export {};
