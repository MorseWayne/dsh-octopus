import type { DelegatedApprovalPolicy } from '../../../../core/agent-adapter.ts';
import { decideDelegatedPermission } from '../../../acp/delegated-policy.ts';
import type { RequestPermissionParams, RequestPermissionResult } from '../acp/protocol.ts';
import { cancelled, type SessionPolicy } from './permission-manager.ts';

export interface DelegatedPermissions {
  approvalPolicy?: DelegatedApprovalPolicy;
  bridgeServerName?: string;
  bridgeTools?: readonly string[] | undefined;
  /** Additional canonical read-only files/directories permitted outside `cwd` (never grants write/execute). */
  additionalReadRoots?: readonly string[] | undefined;
}

/**
 * Delegates AGY confined-subtask permission decisions to the shared `src/adapter/acp/delegated-policy.ts`.
 * Filesystem write boundaries, private `/tmp`, safe worktree `.git` binds, and credential masking
 * are enforced by Layer 1 (`AgentConfinement` / Linux `bwrap`).
 */
export function delegatedPermission(
  req: RequestPermissionParams,
  policy: SessionPolicy,
  permissions: DelegatedPermissions,
): RequestPermissionResult {
  if (policy.mode !== 'read-only' && policy.mode !== 'workspace-write') {
    return cancelled();
  }
  return decideDelegatedPermission(req, {
    mode: policy.mode,
    approvalPolicy: permissions.approvalPolicy,
    workspaceRoot: policy.workspaceRoot,
    additionalReadRoots: permissions.additionalReadRoots,
    bridgeServerName: permissions.bridgeServerName,
    bridgeTools: permissions.bridgeTools,
  }).result;
}

/** Safe, non-leaking summary of why a delegated AGY permission request was denied. */
export function describeDelegatedDenial(
  req: RequestPermissionParams,
  policy: SessionPolicy,
  permissions: DelegatedPermissions = {},
): { tool: string; reason: string } {
  if (policy.mode !== 'read-only' && policy.mode !== 'workspace-write') {
    return { tool: req.toolCall?.name ?? req.toolCall?.kind ?? 'tool', reason: 'permission policy' };
  }
  const decision = decideDelegatedPermission(req, {
    mode: policy.mode,
    approvalPolicy: permissions.approvalPolicy,
    workspaceRoot: policy.workspaceRoot,
    additionalReadRoots: permissions.additionalReadRoots,
    bridgeServerName: permissions.bridgeServerName,
    bridgeTools: permissions.bridgeTools,
  });
  return decision.denied ?? { tool: req.toolCall?.name ?? req.toolCall?.kind ?? 'tool', reason: 'permission policy' };
}
