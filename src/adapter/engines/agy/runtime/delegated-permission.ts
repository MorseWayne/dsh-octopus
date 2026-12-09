import { resolve } from 'node:path';
import { isUnshareableHostTool } from '../../../../core/host-tool-policy.ts';
import { hasTerminalOverrides, terminalAction, terminalFrame } from '../../../../core/agy-terminal-action.ts';
import type { RequestPermissionParams, RequestPermissionResult } from '../acp/protocol.ts';
import { isDelegatedFileRead } from './delegation-read.ts';
import {
  assessCommandRisk, cancelled, extractEditTargets, extractExecuteCommand, hasSecurityWarning,
  hasSensitiveTargetInRoots, isInteractionQuestion, isSafeAutoWorkspaceRead, isWithinRoots, type SessionPolicy,
} from './permission-manager.ts';
import type { DelegatedApprovalPolicy } from '../../../../core/agent-adapter.ts';

function attachedBridgeCall(req: RequestPermissionParams, { bridgeServerName: server, bridgeTools }: DelegatedPermissions): boolean {
  if (!server) return false;
  const { name, rawInput, args } = req.toolCall;
  const prefix = 'mcp_' + server + '_';
  const direct = name?.startsWith(prefix) ? name.slice(prefix.length) : undefined;
  if (!direct && name !== 'call_mcp_tool') return false;
  let tool = direct;
  for (const input of [rawInput, args]) {
    if (input === undefined) continue;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
    const { ServerName, ToolName } = input as Record<string, unknown>;
    if (ServerName !== undefined && ServerName !== server) return false;
    if (!direct && (ServerName !== server || typeof ToolName !== 'string')) return false;
    if (ToolName !== undefined) {
      if (typeof ToolName !== 'string' || (tool && tool !== ToolName)) return false;
      tool = ToolName;
    }
  }
  return !!tool && !isUnshareableHostTool(tool) && (!bridgeTools || bridgeTools.includes(tool));
}

// Check literal operands, including redirect destinations, relative to the command cwd.
// Expansion and compound shell syntax cannot establish a single verified operand.
function localCommandOperands(command: string, directory: string, root: string): boolean {
  if (/[\r\n\0]/.test(command)) return false;
  const words = /[ \t]+|>>?|<|'([^']*)'|"([^"]*)"|([\w./:=@,+%-]+)/gy;
  let end = 0;
  let previousWord = false;
  const literals: string[] = [];
  while (end < command.length) {
    const token = words.exec(command);
    if (!token) return false;
    end = words.lastIndex;
    const word = token[1] ?? token[2] ?? token[3];
    if (word === undefined) {
      previousWord = false;
      if (token[0].trim()) literals.push(token[0]);
      continue;
    }
    if (previousWord) return false;
    previousWord = true;
    if (/[$`~\\;|&<>]/.test(word) || /^-[^=]*[/.]/.test(word)) return false;
    literals.push(word);
    const path = word.replace(/^[-\w]+=/, '');
    // Keep '..' components for the physical-path checker (symlink/.. is not lexical).
    const target = path.startsWith('/') ? path : directory + '/' + path;
    if (!isWithinRoots([target], root) || hasSensitiveTargetInRoots([target], root)) return false;
  }
  return !assessCommandRisk(literals.join(' '));
}

export interface DelegatedPermissions {
  approvalPolicy?: DelegatedApprovalPolicy;
  bridgeServerName?: string;
  bridgeTools?: readonly string[] | undefined;
  commandReviewer?: (req: RequestPermissionParams, cwd: string) => boolean;
}

function allowCommand(req: RequestPermissionParams, root: string, options: DelegatedPermissions): boolean {
  const approval = options.approvalPolicy ?? 'auto';
  if (req.toolCall.kind !== 'execute' || approval === 'file-only' || hasTerminalOverrides({ ...req.toolCall })) return false;
  const command = extractExecuteCommand(req);
  const action = terminalAction({ ...req.toolCall }, true);
  if (!command || !action || command.bytes > 16_384 || command.hasDangerousEnv || assessCommandRisk(command.fullCmd)) return false;
  const locations = req.toolCall.locations?.map(l => l.path) ?? [];
  const targets = [action.directory, ...locations];
  if (!isWithinRoots(targets, root) || hasSensitiveTargetInRoots(targets, root) || action.directory.split(/[\\/]/).includes('..')) return false;
  if (!localCommandOperands(command.fullCmd, resolve(root, action.directory), root)) return false;
  if (approval === 'auto') return true;
  return approval === 'review' && options.commandReviewer?.(req, root) === true;
}

export function delegatedPermission(req: RequestPermissionParams, policy: SessionPolicy,
  permissions: DelegatedPermissions): RequestPermissionResult {
  const { toolCall: call, options } = req;
  if (!call || !Array.isArray(options) || !options.every(o => typeof o?.optionId === 'string' && o.optionId) ||
      new Set(options.map(o => o.optionId)).size !== options.length || isInteractionQuestion(req) || hasSecurityWarning(req)) return cancelled();
  const cwd = policy.workspaceRoot;
  const terminal = terminalFrame({ ...call });
  let allowed = false;
  if (call.name === 'call_mcp_tool' || call.name?.startsWith('mcp_') || call.title?.startsWith('MCP Tool ')) {
    allowed = !terminal && attachedBridgeCall(req, permissions);
  } else if (policy.mode === 'read-only') {
    allowed = isDelegatedFileRead(req, cwd) || isSafeAutoWorkspaceRead(req, policy);
  } else if (policy.mode === 'workspace-write') {
    if (call.kind === 'execute' || terminal) {
      allowed = allowCommand(req, cwd, permissions);
    } else if (['edit', 'delete', 'move'].includes(call.kind ?? '')) {
      const targets = extractEditTargets(req);
      allowed = !!targets?.length && isWithinRoots(targets, cwd) && !hasSensitiveTargetInRoots(targets, cwd);
    } else {
      allowed = isSafeAutoWorkspaceRead(req, policy);
    }
  }
  const choice = options.filter(o => o.kind === (allowed ? 'allow_once' : 'reject_once'));
  return choice.length === 1 ? { outcome: { outcome: 'selected', optionId: choice[0]!.optionId } } : cancelled();
}
