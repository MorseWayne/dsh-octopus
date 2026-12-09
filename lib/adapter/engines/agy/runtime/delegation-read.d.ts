import type { RequestPermissionParams } from '../acp/protocol.ts';
/** Only concrete, existing single-link files. Never infer a native action from its display title. */
export declare function isDelegatedFileRead(req: RequestPermissionParams, cwd: string): boolean;
