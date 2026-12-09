import type { AcpModelOption } from './agy-types.ts';
export declare function sortedEfforts(ids: readonly string[]): string[];
export declare function effortLabel(id: string): string;
/** Never inherit the last turn's override when the user goes back to Default. */
export declare function defaultEffort(model: AcpModelOption | undefined, configured: string): string | undefined;
