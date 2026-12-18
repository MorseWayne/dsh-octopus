import { execFile } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolExecution } from '@deepseek-ai/dsh-tools';
import { formatDelegatedContextForRecovery } from '../../core/delegation-context.ts';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import {
  DELEGATED_APPROVAL_POLICIES,
  effectiveHostCapabilitiesConfig,
  hostMcpBridgeKind,
  isDelegatedApprovalPolicy,
  routeSummary,
  type AgentCapabilityManifest,
  type DelegatedApprovalPolicy,
  type LocalAgentId,
  type LocalAgentSelectionResult,
  type LocalAgentStatus,
  type LocalAgentWritePolicy,
  type LocalAgentsConfig,
  type TaskConstraints,
} from '../../core/local-agents.ts';
import {
  canResumeLocalAgentRun,
  isWorktreeClosedForResume,
  MAX_LOCAL_AGENT_IMAGE_BYTES,
  MAX_LOCAL_AGENT_IMAGES,
  truncateRunText,
  validateLocalAgentImages,
  type LocalAgentImageAttachment,
  type LocalAgentRunSnapshot,
} from '../../core/local-agent-runs.ts';
import {
  isPaidZenModel,
  openCodeExplicitTarget,
  openCodeMessage,
  openCodeModelAvailable,
  openCodePairMatches,
  type OpenCodeExecutionTarget,
} from '../../core/opencode.ts';
import type { scenarioRule } from '../../core/scenario-routing.ts';
import type { ProtectedRootOptions } from '../sandbox/paths.ts';
import {
  isAncestorOfProtectedRoot,
  isPluginInternalProtectedPath,
  isProtectedExternalReadPath,
  isSessionContextPath,
  validateExplicitReadPaths,
} from '../sandbox/path-policy.ts';

type Agent = NonNullable<ToolExecution['agent']>;

export const READ_ONLY_BOUNDARY =
  'Execution policy: READ-ONLY. Do not modify, create, or delete workspace files or run mutating commands; inspect and report findings only.';
export const WORKTREE_BOUNDARY =
  'Execution policy: ISOLATED GIT WORKTREE. You are working inside a dedicated Git worktree branch; you may safely edit files and run checks here. Do not push to remotes or modify files outside this worktree directory.';

export const EDIT_ONLY_WORKTREE_ERROR = {
  ok: false,
  status: 409,
  error: 'OpenCode edit worktrees are only available for user review and discard.',
} as const;

// Reconstruct intent only from the original inputs and the current saved rule.
// A ranked result, prior run or serialized preview cannot request billing.
export function billingTarget(
  status: LocalAgentStatus,
  target: { accountId?: string; model: string; cliModel: string },
  request: { accountId?: string; model?: string },
  rule: ReturnType<typeof scenarioRule>,
  current: () => boolean,
  original?: LocalAgentRunSnapshot,
): OpenCodeExecutionTarget {
  const { accountId, model } = target;
  if (status.id !== 'opencode' || !status.models.some(row => row.id === model && isPaidZenModel(row))) return {};
  if (!accountId || target.cliModel !== model || !openCodeModelAvailable(status, model, accountId) ||
      !openCodePairMatches(accountId, model, request.accountId, request.model?.trim(), rule))
    throw new PreparationRefused(openCodeMessage('opencode_denied'));
  if (original && (!original.threadId || original.accountId !== accountId || original.model !== model ||
      original.cliModel !== model || original.evidence?.accountId !== accountId || original.evidence.threadId !== original.threadId))
    throw new PreparationRefused(openCodeMessage('opencode_session_mismatch'));
  return openCodeExplicitTarget(accountId, model, current);
}

export function retainWorktree(run: LocalAgentRunSnapshot): boolean {
  return run.worktree?.openCodeNative === true || !!run.receipt && (run.requireTaskReport === true || run.phase === 'killed' || run.receipt.source === 'host_policy' || (!!run.agent && run.phase === 'failed'));
}

export function resumeBlocker(run: LocalAgentRunSnapshot): string | undefined {
  if (run.worktree?.status === 'active' && isWorktreeClosedForResume(run.worktree))
    return 'Worktree checkout sync is incomplete. Recover it before resuming this task.';
  if (run.agent === 'opencode') {
    if (run.evidence?.writeBoundary === 'workspace-write' && !run.evidence.openCodeGrant?.nativeLogin) return 'OpenCode direct writes require a new task for each turn.';
    if (!run.threadId) return openCodeMessage('opencode_session_missing');
    if (!run.cwd) return openCodeMessage('opencode_workspace');
    if (!run.sessionId || (run.evidence?.threadId && run.threadId !== run.evidence.threadId))
      return openCodeMessage('opencode_session_mismatch');
  }
  if (run.worktree && isWorktreeClosedForResume(run.worktree)) return 'The worktree is closed.';
  if (!canResumeLocalAgentRun(run)) return 'No agent was selected before interruption.';
  if (run.worktree?.status === 'active' && !statSync(run.worktree.path, { throwIfNoEntry: false })?.isDirectory())
    return `Worktree directory is missing. Restore it at ${run.worktree.path} before resuming.`;
}

export async function coldRecoveryPrompt(
  run: LocalAgentRunSnapshot,
  turn: number,
  previous: string | undefined,
  followUp: string,
) {
  const progress = (run.transcript ?? []).filter(item => item.id !== `user-turn-${turn}`).slice(-8).map(item =>
    truncateRunText('text' in item ? item.text : item.title, 400));
  let status = '';
  if (run.worktree) {
    try {
      const { stdout } = await promisify(execFile)('git', ['--no-optional-locks', 'status', '--short'], {
        cwd: run.worktree.path, timeout: 3000, maxBuffer: 256 * 1024,
      });
      status = truncateRunText(stdout, 3000) || '(clean)';
    } catch { status = '(status unavailable)'; }
  }
  const preservedContext = formatDelegatedContextForRecovery(run.delegatedContext);
  return [
    'The previous attempt was interrupted before its thread could be resumed. Continue the same task in place on this fresh thread.',
    `Original task: ${truncateRunText(run.description, 1000)}\n${truncateRunText(run.prompt ?? '', 4000)}`,
    preservedContext,
    `Recent progress:\n${progress.join('\n')}\n${truncateRunText(previous ?? '', 2000)}`,
    status && `Inspect existing worktree edits before continuing:\n${status}`,
    `Follow-up:\n${followUp}`,
  ].filter(Boolean).join('\n\n');
}

function sniffLocalImageMimeType(data: Buffer): string | undefined {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47 &&
      data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 6) {
    const header6 = data.subarray(0, 6).toString('ascii');
    if (header6 === 'GIF87a' || header6 === 'GIF89a') return 'image/gif';
  }
  if (data.length >= 12 && data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

export function loadImagePathsAsAttachments(
  value: unknown,
  baseDir: string,
  existingCount = 0,
  stateDirOrOptions?: string | ProtectedRootOptions,
): LocalAgentImageAttachment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new PreparationRefused('image_paths must be an array of local image file paths.');
  if (existingCount + value.length > MAX_LOCAL_AGENT_IMAGES) {
    throw new PreparationRefused(`At most ${MAX_LOCAL_AGENT_IMAGES} images may be attached per turn.`);
  }
  const protectedOpts = typeof stateDirOrOptions === 'string' ? { stateDir: stateDirOrOptions } : stateDirOrOptions;
  const attachments: LocalAgentImageAttachment[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !entry.trim() || entry.length > 4096 || entry.includes('\0')) {
      throw new PreparationRefused('Each entry in image_paths must be a non-empty file path string.');
    }
    const trimmed = entry.trim();
    const resolvedInput = isAbsolute(trimmed) ? trimmed : resolve(baseDir, trimmed);
    let real: string;
    let st: ReturnType<typeof statSync>;
    try {
      real = realpathSync.native(resolvedInput);
      st = statSync(real);
    } catch {
      throw new PreparationRefused('image_paths entry does not exist or is unreadable.');
    }
    if (!st.isFile()) {
      throw new PreparationRefused('image_paths entry must be a regular image file.');
    }
    const blocked = protectedOpts?.hostFullAccess
      ? isPluginInternalProtectedPath(real, protectedOpts, true)
      : isProtectedExternalReadPath(real, protectedOpts) ||
        isSessionContextPath(real, protectedOpts?.stateDir) ||
        isAncestorOfProtectedRoot(real, protectedOpts, true);
    if (blocked) {
      throw new PreparationRefused('image_paths entry points to a protected or sensitive location and is not permitted.');
    }
    if (st.size <= 0 || st.size > MAX_LOCAL_AGENT_IMAGE_BYTES) {
      throw new PreparationRefused(`Image must be between 1 byte and ${Math.floor(MAX_LOCAL_AGENT_IMAGE_BYTES / (1024 * 1024))} MiB.`);
    }
    let bytes: Buffer;
    try { bytes = readFileSync(real); }
    catch { throw new PreparationRefused('image_paths entry is unreadable.'); }
    const mimeType = sniffLocalImageMimeType(bytes);
    if (!mimeType) {
      throw new PreparationRefused('Image is not a supported PNG, JPEG, WebP, or GIF file.');
    }
    attachments.push({
      mimeType,
      dataBase64: bytes.toString('base64'),
      name: basename(real).slice(0, 255),
    });
  }
  return validateLocalAgentImages(attachments);
}

export function parseExplicitReadPaths(
  raw: unknown,
  baseDir: string,
  stateDirOrOptions?: string | ProtectedRootOptions,
): string[] {
  try {
    return validateExplicitReadPaths(raw, baseDir, stateDirOrOptions);
  } catch (err) {
    throw new PreparationRefused(err instanceof Error ? err.message : 'Invalid read_paths.');
  }
}

export function checkRequiredBridgePolicy(
  executor: LocalAgentId | undefined,
  cfg: LocalAgentsConfig,
  manifest?: AgentCapabilityManifest,
) {
  const policy = effectiveHostCapabilitiesConfig(cfg.hostCapabilities);
  if (!policy.enabled) throw new PreparationRefused(executor === 'opencode'
    ? '[opencode_denied] Required MCP bridge is disabled in settings. Check shared tools in the owning session.'
    : 'Required MCP bridge is disabled in settings.');
  if (executor === 'opencode' && hostMcpBridgeKind(executor, manifest) !== 'shared') {
    throw new PreparationRefused('[opencode_denied] OpenCode requires explicit sharedContext consent. A generic MCP request cannot grant access.');
  }
}

export function checkWriteBoundary(constraints: TaskConstraints | undefined, mode: LocalAgentWritePolicy): void {
  if (constraints?.writeMode && constraints.writeMode !== mode) {
    throw new PreparationRefused(`Task requires ${constraints.writeMode}, but the turn's write policy is ${mode}.`);
  }
  if (constraints?.requiresStrictReadOnly && mode !== 'read-only') {
    throw new PreparationRefused('Strict read-only requires a read-only turn.');
  }
  if (constraints?.requiresWorktree && mode !== 'worktree')
    throw new PreparationRefused('Task requires an isolated worktree.');
}

// Ranking inside an explicitly chosen executor/account is still a one-time override.
export function markRequested(selection: LocalAgentSelectionResult) {
  if (selection.selectionMode === 'requested-once') return;
  selection.selectionMode = selection.explanation.selectionMode = 'requested-once';
  selection.explanation.summary = routeSummary(selection.explanation.chosen, 'requested-once');
}

export function turnApproval(
  agent: LocalAgentId | undefined,
  cfg: LocalAgentsConfig,
  requested?: DelegatedApprovalPolicy,
  inherited?: DelegatedApprovalPolicy,
): DelegatedApprovalPolicy {
  if (requested !== undefined && (!isDelegatedApprovalPolicy(requested) || agent !== 'agy'))
    throw new PreparationRefused('approval_policy requires an explicit AGY executor or an existing AGY run.');
  if (agent && agent !== 'agy') return 'auto';
  const minimum = inherited === 'file-only' ? 'file-only'
    : cfg.agyPermissionReview || inherited === 'review' ? 'review' : 'auto';
  if (requested && DELEGATED_APPROVAL_POLICIES.indexOf(requested) < DELEGATED_APPROVAL_POLICIES.indexOf(minimum))
    throw new PreparationRefused('Cannot relax the current AGY approval policy.');
  return requested ?? minimum;
}

export function resumeBoundary(run: LocalAgentRunSnapshot): LocalAgentWritePolicy {
  const prior = run.evidence?.writeBoundary;
  if (run.worktree) {
    if (run.readOnly || (prior && prior !== 'worktree') || (run.cwd && run.cwd !== run.worktree.path))
      throw new PreparationRefused('Cannot change the original worktree binding.');
    return 'worktree';
  }
  if (prior === 'worktree') throw new PreparationRefused('The original worktree is unavailable.');
  return run.readOnly === false && prior !== 'read-only' ? 'workspace-write' : 'read-only';
}

export function sameRunBinding(a: LocalAgentRunSnapshot, b: LocalAgentRunSnapshot) {
  return a.sessionId === b.sessionId && a.agent === b.agent && a.turns === b.turns && a.phase === b.phase &&
    (a.nativeStorage ?? 'shared') === (b.nativeStorage ?? 'shared') && a.accountId === b.accountId && a.threadId === b.threadId && a.model === b.model && a.cliModel === b.cliModel &&
    a.effort === b.effort && a.cliEffort === b.cliEffort && a.cwd === b.cwd && a.cwdIdentity === b.cwdIdentity && a.readOnly === b.readOnly &&
    a.evidence?.writeBoundary === b.evidence?.writeBoundary && a.evidence?.approvalPolicy === b.evidence?.approvalPolicy &&
    a.worktree?.status === b.worktree?.status && a.worktree?.path === b.worktree?.path &&
    a.worktree?.repoRoot === b.worktree?.repoRoot && a.worktree?.branch === b.worktree?.branch &&
    a.worktree?.openCodeNative === b.worktree?.openCodeNative &&
    a.worktree?.directoryIdentity === b.worktree?.directoryIdentity;
}

export function directWorkspaceIdentity(cwd: string) {
  const stat = statSync(cwd, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory()) throw new PreparationRefused('The local workspace directory is unavailable.');
  return stat.dev + '/' + stat.ino;
}

export function checkDirectWorkspace(run: LocalAgentRunSnapshot) {
  if (run.worktree || !run.cwdIdentity) return;
  try {
    if (!run.cwd || directWorkspaceIdentity(run.cwd) !== run.cwdIdentity)
      throw new PreparationRefused('The original workspace directory was replaced.');
  } catch (error) {
    if (run.agent === 'opencode') throw new PreparationRefused(openCodeMessage('opencode_workspace'));
    throw error;
  }
}

export function resolveWorkingDirectory(ctx: Context, agent: Agent | undefined, requestedCwd?: unknown): string {
  if (typeof requestedCwd === 'string' && requestedCwd.trim()) return requestedCwd.trim();
  if (!agent) return process.cwd();
  const wd = ctx.get('workingDirectory') as { get?(session: Agent['session']): string } | undefined;
  try {
    const dir = wd?.get?.(agent.session);
    if (dir) return dir;
  } catch { /* fallback below */ }
  const headerCwd = agent.session?.header?.cwd;
  if (typeof headerCwd === 'string' && headerCwd.trim()) return headerCwd;
  return process.cwd();
}
