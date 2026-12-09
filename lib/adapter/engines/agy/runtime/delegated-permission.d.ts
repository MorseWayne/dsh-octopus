import type { RequestPermissionParams, RequestPermissionResult } from '../acp/protocol.ts';
import { type SessionPolicy } from './permission-manager.ts';
import type { DelegatedApprovalPolicy } from '../../../../core/agent-adapter.ts';
export interface DelegatedPermissions {
    approvalPolicy?: DelegatedApprovalPolicy;
    bridgeServerName?: string;
    bridgeTools?: readonly string[] | undefined;
    commandReviewer?: (req: RequestPermissionParams, cwd: string) => boolean;
}
export declare function delegatedPermission(req: RequestPermissionParams, policy: SessionPolicy, permissions: DelegatedPermissions): RequestPermissionResult;
