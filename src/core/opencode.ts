import type { LocalAgentModelEntry, LocalAgentStatus } from './local-agents.ts';
import type { ScenarioRouteRule } from './scenario-routing.ts';
import { redactCredentials } from './agy-sanitize.ts';
import { OPENCODE_PAID_DURATION_MS, type ZenPaidGrant } from './local-agent-accounts.ts';
import { LocalTurnFailure } from './local-turn-failure.ts';
import { localModelRef } from './opencode-local.ts';
import { nativeLoginModel } from './opencode-login.ts';

export const OPEN_CODE_VERSION = '2.5.1';
export const OPEN_CODE_MINIMUM_VERSION = '2.0.0';
export type OpenCodeVersion = string;
/**
 * Semantic version floor check for OpenCode CLI (>= 2.0.0).
 * Replaces hardcoded ELF SHA-256 build locks so minor/patch upgrades work without breaking.
 */
export function supportedOpenCodeVersion(version: unknown): version is OpenCodeVersion {
  if (typeof version !== 'string') return false;
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  return Number.isSafeInteger(major) && major >= 2;
}
export const openCodeVersions = `>= ${OPEN_CODE_MINIMUM_VERSION}`;

export type OpenCodePrice = 'free' | 'paid' | 'unknown';
export type OpenCodeDeclaredCapabilities = {
  imageInput: boolean;
  tools?: boolean;
};
export type OpenCodeModel = LocalAgentModelEntry & { openCode: NonNullable<LocalAgentModelEntry['openCode']> };
type CatalogEntry = LocalAgentModelEntry;

/** Syntax only. A provider, path, variant or credential cannot be supplied in place of a Zen model. */
export function isOpenCodeModelId(model: unknown): model is string {
  return typeof model === 'string' && model.length <= 137 &&
    /^opencode\/(?!sk-)[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(model);
}

/** A saved OpenCode route can name either a Zen model or a configured local model. */
export function isOpenCodeModelRef(model: unknown): model is string {
  return isOpenCodeModelId(model) || localModelRef(model);
}

/** Syntax only for OpenCode reasoning effort IDs. Generic `default` and `auto` are never real tiers. */
export function isOpenCodeEffortId(effort: unknown): effort is string {
  return typeof effort === 'string' && effort.length >= 1 && effort.length <= 48 &&
    !['default', 'auto', 'constructor', 'prototype'].includes(effort) &&
    /^(?!(?:sk|ghp|bearer|github_pat)[_-])[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(effort);
}

/** Legacy text rows and the independently reviewed edit and fork models. */
export function allowedOpenCodeModel(model: unknown): model is string {
  return model === 'opencode/big-pickle' || model === 'opencode/deepseek-v4.1-flash-free';
}

export function liveZenGrant(grant: ZenPaidGrant, now = Date.now()) {
  return isOpenCodeModelId(grant.model) && Number.isSafeInteger(grant.expiresAt) &&
    grant.expiresAt > now && grant.expiresAt <= now + OPENCODE_PAID_DURATION_MS;
}

export function isPaidZenModel(row: CatalogEntry) {
  return isOpenCodeModelId(row.id) && (!('origin' in row) || row.origin === 'zen') && row.openCode?.origin === 'zen' &&
    row.openCode.price === 'paid' && row.openCode.anonymous === false &&
    (row.cliModel === undefined || row.cliModel === row.id) && !row.cliModelByEffort;
}

function boundAccount(status: LocalAgentStatus, accountId: string, local = false, legacy = false) {
  if (status.id !== 'opencode' || !/^oc-[a-f0-9]{32}$/.test(accountId)) return;
  const matches = status.accounts?.filter(a => a.accountId === accountId);
  const account = matches?.length === 1 ? matches[0] : undefined;
  if (!account || account.explicitOnly !== true || account.implicit || account.signedIn === false ||
      account.quotaState === 'exhausted' || account.quota?.status === 'exhausted') return;
  if (local ? account.origin !== 'local' : account.origin !== undefined && account.origin !== 'zen') return;
  if (account.modelsComplete === true || (legacy && account.modelsComplete === undefined && !account.models)) return account;
}

export function zenGrantExpiresAt(status: LocalAgentStatus, accountId: string, model: string) {
  const account = boundAccount(status, accountId);
  if (!account?.models?.includes(model) || account.unsupportedModels?.includes(model)) return;
  const expiresAt = account.zenPaidUntil?.[model];
  if (expiresAt !== undefined && liveZenGrant({ model, expiresAt })) return expiresAt;
}

/** Grant candidates are independent of the already-authorized models on the account. */
export function paidZenCandidates(status: LocalAgentStatus, accountId: string) {
  const account = boundAccount(status, accountId);
  if (!account || !openCodeReady(status)) return [];
  const ids = new Set<string>();
  const duplicates = new Set<string>();
  for (const row of status.models) {
    if (ids.has(row.id)) duplicates.add(row.id);
    ids.add(row.id);
  }
  return status.models.filter(row => isPaidZenModel(row) && !account.unsupportedModels?.includes(row.id) &&
    !duplicates.has(row.id)).map(row => row.id);
}

/** Never combine one override with a different saved endpoint to authorize a charge. */
export function openCodePairMatches(account: string | undefined, model: string, requestedAccount: string | undefined,
  requestedModel: string | undefined, rule?: ScenarioRouteRule) {
  if (!account) return false;
  if (requestedAccount !== undefined) return requestedAccount === account && requestedModel === model;
  return (!requestedModel || requestedModel === model) && [rule?.primary, rule?.fallback].some(endpoint =>
    endpoint?.channel === 'local' && endpoint.agent === 'opencode' && endpoint.model === model && endpoint.accountId === account);
}

// Only the Host can carry this symbol through an execution request. Spread the
// result for an exact request or saved scenario pair, never for a ranked choice.
const explicitTarget = Symbol('OpenCode explicit account and model');
export function openCodeExplicitTarget(accountId: string, model: string, current?: () => boolean) {
  return { [explicitTarget]: Object.freeze({ accountId, model, current }) };
}

export type OpenCodeExecutionTarget = Partial<ReturnType<typeof openCodeExplicitTarget>>;

export function hasOpenCodeExplicitTarget(request: object, accountId: string, model: string) {
  const target = (request as OpenCodeExecutionTarget)[explicitTarget];
  return target?.accountId === accountId && target.model === model && (!target.current || target.current());
}

/** Check one exact identity. Neither a syntactically valid ID nor a catalog match grants billing. */
function selectable(status: LocalAgentStatus, row: CatalogEntry, accountId?: string) {
  const { id: model, openCode } = row;
  if (openCode?.origin === 'native') return status.id === 'opencode' && accountId === undefined && nativeLoginModel(row) &&
    !status.accounts?.some(a => a.models?.includes(model));
  const local = localModelRef(model);
  if ((!local && !isOpenCodeModelId(model)) || row.cliModelByEffort ||
      (row.cliModel !== undefined && row.cliModel !== model)) return false;
  if (isPaidZenModel(row)) return accountId !== undefined && zenGrantExpiresAt(status, accountId, model) !== undefined;
  const legacy = openCode === undefined && allowedOpenCodeModel(model);
  if (local) {
    // Only the named account's confirmed local binding authorizes unknown pricing.
    if (!accountId || openCode?.origin !== 'local' || openCode.anonymous !== false || openCode.price !== 'unknown') return false;
  } else if (!legacy && (openCode?.price !== 'free' || typeof openCode.anonymous !== 'boolean' ||
      (openCode.origin !== undefined && openCode.origin !== 'zen'))) return false;
  if (accountId === undefined) return legacy || openCode?.anonymous === true;
  const account = boundAccount(status, accountId, local, legacy && !status.models.some(m => m.openCode));
  return !!account && (account.models?.includes(model) ?? (legacy && account.modelsComplete === undefined)) &&
    !account.unsupportedModels?.includes(model);
}

export function openCodeModelAvailable(
  status: LocalAgentStatus,
  model: string,
  accountId?: string,
  effort?: string,
) {
  const matches = status.models.filter(m => m.id === model);
  if (matches.length !== 1) return false;
  const entry = matches[0]!;
  if (!selectable(status, entry, accountId)) return false;
  if (effort === undefined) return true;
  if (nativeLoginModel(entry)) return isOpenCodeEffortId(effort) && entry.efforts.includes(effort);
  if (entry.openCode?.price !== 'free' || !isOpenCodeEffortId(effort) || !entry.efforts.includes(effort)) return false;
  if (accountId === undefined) return true;
  const account = status.accounts?.find(a => a.accountId === accountId);
  const accountEfforts = account?.modelEfforts?.[model];
  return accountEfforts ? accountEfforts.includes(effort) : true;
}

/** Model eligibility for DSH sharing. The native grant and MCP handshake are separate checks. */
export function openCodeSupportsMcp(status: LocalAgentStatus, model: string, accountId?: string, effort?: string): boolean {
  if (!openCodeReady(status) || !openCodeModelAvailable(status, model, accountId, effort)) return false;
  const { openCode } = status.models.find(m => m.id === model)!;
  if (!openCode) return allowedOpenCodeModel(model);
  if (openCode.origin === 'native') return openCode.workspaceTool === true && status.declared?.httpMcp === true;
  if (openCode.price !== 'free') return false;
  if (accountId === undefined) return openCode.anonymous && openCode.declared?.tools === true;
  // Preserve the historical named skill scope. A public declaration
  // cannot confer capabilities on a credentialed turn.
  const named = openCode.anonymous ? openCode.zenDeclared : openCode.declared;
  return allowedOpenCodeModel(model) && named?.tools === true;
}

export function canProjectLogin(status: LocalAgentStatus) {
  return status.id === 'opencode' && status.enabled && supportedOpenCodeVersion(status.version) &&
    status.signedIn !== false && !status.coInstallConflict?.detected &&
    ((status.available && !status.code) || status.code === 'opencode_model');
}

/** Observations from initialize. None grants access to a tool or an account. */
export interface OpenCodeDeclarations {
  loadSession: boolean;
  resume: boolean;
  httpMcp: boolean;
  image: boolean;
  fork: boolean;
}

export function openCodeReady(status?: LocalAgentStatus) {
  return status?.id === 'opencode' && status.enabled === true && status.available === true && supportedOpenCodeVersion(status.version) &&
    !status.code && !status.coInstallConflict?.detected && status.models.some(m =>
      selectable(status, m) || status.accounts?.some(a => selectable(status, m, a.accountId)));
}

export function openCodeResumeMethod(caps?: OpenCodeDeclarations): 'load' | 'resume' | undefined {
  return caps?.loadSession === true ? 'load' : caps?.resume === true ? 'resume' : undefined;
}

// Only these host-authored messages may cross the ACP / credential boundary.
// Keep the code in text too for DSH surfaces that expose only an error message.
const failures = {
  opencode_retired: ['host_policy', 'OpenCode requires a signed-in model. Free models and old bindings are unavailable. Select a new model.',
    'OpenCode 仅支持已登录模型。免费模型和旧绑定已停用，请重新选模。'],
  opencode_missing: ['host', 'OpenCode executable unavailable. Check the saved command path and refresh detection.',
    '找不到 OpenCode。请检查已保存的命令路径，再刷新检测。'],
  opencode_sandbox: ['host', 'OpenCode sandbox unavailable. Check Linux x86-64, bwrap, socat, user namespaces and file permissions.',
    'OpenCode 沙箱不可用。请检查 Linux x86-64、bwrap、socat、用户命名空间和文件权限。'],
  opencode_service: ['host', `DSH could not verify the private OpenCode service. Check the official Linux x64 CLI (${openCodeVersions}) and retry.`,
    `DSH 无法验证 OpenCode 私有服务。请检查官方 Linux x64 命令行程序（${openCodeVersions}）后重试。`],
  opencode_data_directory: ['host', 'Cannot verify the OpenCode data directory. A group-writable directory needs a private 0700 ancestor on the same mount. Check ownership, symlinks and write permissions, then retry.',
    '无法验证 OpenCode 数据目录。请检查目录归属、符号链接和写入权限。如果同组用户可写，需要同一挂载点内有本人私有的上级目录（700）。核对后请重试。'],
  opencode_handshake: ['host', `OpenCode requires matching CLI and service versions (${openCodeVersions}) and ACP protocol 1. Refresh detection.`,
    `请确认 OpenCode 服务与命令行版本一致（${openCodeVersions}），支持 ACP 协议 1，再刷新检测。`],
  opencode_model: ['host', 'OpenCode model unavailable or CLI did not confirm selection. Refresh detection and check the requested model.',
    '模型不可用或 OpenCode 未确认选模。请刷新检测并核对所选模型。'],
  opencode_image_model: ['host_policy', 'Select a signed-in OpenCode model that advertises image input.',
    '请选择支持图片输入的 OpenCode 已登录模型。'],
  opencode_image_approval: ['host_policy', 'OpenCode image export requires one-time approval in the original native tool step. Approval missing, disabled or withdrawn.',
    'OpenCode 传图需原生工具步骤的单次确认。审批缺失、已关闭或授权已撤回。'],
  opencode_image_file: ['host_policy', 'Select up to five unchanged, non-linked project PNGs via image_paths. Use a relative path, RGB/RGBA without metadata, up to 1 MiB and 1024 × 1024.',
    '请用 image_paths 选择项目内未变化、无链接的 PNG，最多 5 张。需相对路径、无元数据的 RGB/RGBA，每张最多 1 MiB 和 1024 × 1024。'],
  opencode_image_scope: ['host_policy', 'OpenCode image attachments require a new read-only turn without tools, skills, additional paths or continuation.',
    'OpenCode 图片仅限全新只读轮次，不能组合工具、技能、额外路径或续聊。'],
  opencode_account: ['host', 'Legacy OpenCode binding unavailable or executable changed. Check the original binding and saved CLI.',
    'OpenCode 旧绑定不可用或程序已更换。请检查原绑定和已保存的程序。'],
  opencode_local_changed: ['host', 'The bound OpenCode configuration or login changed or became unreadable. Check the existing binding and update affected routes.',
    '已绑定的 OpenCode 配置或登录已变化或无法读取。请检查原绑定并更新受影响的路由。'],
  opencode_auth: ['upstream', 'OpenCode authentication failed. Check the selected provider login without sharing a key in chat.',
    'OpenCode 认证失败。请检查所选供应商的登录状态，勿在聊天中粘贴密钥。'],
  opencode_forbidden: ['upstream', 'OpenCode provider denied access. Check model permissions for this identity.',
    '服务商拒绝访问。请检查当前身份能否使用此模型。'],
  opencode_quota: ['upstream', 'OpenCode provider quota exhausted (HTTP 402). Switch provider/API key or wait for quota reset.',
    'OpenCode 服务商配额已耗尽（HTTP 402）。请切换服务商/API Key 或等待额度重置。'],
  opencode_rate_limit: ['upstream', 'OpenCode rate limited (HTTP 429). Check quota and wait for the limit to reset before deciding whether to retry.',
    'OpenCode 限流（HTTP 429）。请检查额度，等限制解除后再决定是否重试。'],
  opencode_mcp_handshake: ['host', 'OpenCode HTTP MCP handshake failed or tools/list was not confirmed. Refresh detection and check shared tools.',
    'OpenCode HTTP MCP 握手或工具枚举未通过。请刷新检测并检查共享工具。'],
  opencode_workspace_request: ['host', 'Invalid workspace MCP request or tool arguments. Check the requested tool and input format.',
    '工作区工具请求或参数格式不正确。请核对工具名称和输入格式。'],
  opencode_workspace_guard: ['host_policy', 'Workspace authorization changed during the tool call. Check the owning session and its workspace policy.',
    '工作区工具调用期间授权复核失败。请检查所属会话及其工作区策略。'],
  opencode_workspace_execution: ['host', 'Workspace tool execution failed. Check the isolated runner and local resources. No automatic retry.',
    '工作区工具执行异常。请检查隔离执行环境及本机资源，任务未自动重试。'],
  opencode_workspace_tool: ['host', 'OpenCode reported a failed workspace tool call. Check the workspace bridge and tool events.',
    'OpenCode 报告工作区工具调用失败。请检查工作区桥接和工具事件。'],
  opencode_denied: ['host_policy', 'OpenCode permission denied. Check the read-only boundary and this turn’s authorization in the owning session.',
    'OpenCode 权限被拒。请在原主会话核对只读边界和本轮授权。'],
  opencode_tool: ['host_policy', 'OpenCode read-only tool denied or failed. Check the selected queries and this turn’s grant in the owning session.',
    '只读查询被拒或失败。请在原主会话检查勾选项和本轮授权。'],
  opencode_skill: ['host_policy', 'OpenCode skill authorization changed. Check visibility and request one-time host approval again.',
    '技能授权已变化。请在原主会话核对技能可见性并重新申请单次确认。'],
  opencode_cancelled: ['host_cancel', 'OpenCode turn cancelled by the host. Check this turn before starting any follow-up.',
    '宿主已取消本轮。继续前请先检查本轮记录。'],
  opencode_peer_cancelled: ['peer_cancel', 'OpenCode cancelled the prompt. Check this turn before continuing.',
    'OpenCode 已取消提示请求。继续前请先检查本轮记录。'],
  opencode_timeout: ['host', 'OpenCode timeout. Check the turn and timeout setting. Do not resubmit automatically.',
    'OpenCode 超时。请检查本轮记录和超时设置，勿自动重发。'],
  opencode_disconnected: ['upstream', 'OpenCode connection lost. Check this turn and the CLI process. Do not resubmit automatically.',
    'OpenCode 连接中断。请检查本轮记录和 CLI 进程，勿自动重发。'],
  opencode_workspace: ['host', 'OpenCode workspace missing, protected or mismatched. Restore the original project directory before continuing.',
    '工作目录缺失、受保护或不匹配。请恢复原项目目录后再续聊。'],
  opencode_resume: ['host', 'OpenCode did not advertise load or resume. Check the executable and refresh detection.',
    'OpenCode 未声明原生续聊能力。请核对程序并刷新检测。'],
  opencode_session_missing: ['host', 'Original OpenCode session unavailable. Restore the original run state or start a separate task explicitly.',
    '原生会话不可用。请恢复原任务的会话数据，或明确新建任务。'],
  opencode_session_mismatch: ['host', 'OpenCode session, owner or account mismatch. Check the original run, session and account.',
    '原生会话、归属或账号不匹配。请核对原任务、主会话和账号。'],
  opencode_busy: ['host', 'OpenCode session locked. Check the active turn and wait for it to finish.',
    '会话已锁定。请检查正在运行的轮次，等待结束。'],
  opencode_protocol: ['upstream', 'OpenCode ACP response rejected. Check the CLI version and this turn before continuing.',
    'OpenCode ACP 响应无效。请核对程序版本并检查本轮记录。'],
  opencode_probe_error: ['host', 'OpenCode probe failed unexpectedly. Check the CLI environment and DSH logs, then refresh detection.',
    'OpenCode 探测出现异常。请检查命令行环境与 DSH 日志，再刷新检测。'],
  opencode_incomplete: ['upstream', 'OpenCode returned no final answer. Inspect the turn before continuing.',
    'OpenCode 未返回完整答复。请检查本轮记录再决定是否继续。'],
  opencode_upstream: ['upstream', 'OpenCode request failed. Check provider status and this turn before continuing.',
    'OpenCode 请求失败。请检查服务商状态和本轮记录。'],
} as const;

export type OpenCodeCode = keyof typeof failures;
export function isOpenCodeCode(code: unknown): code is OpenCodeCode {
  return typeof code === 'string' && Object.hasOwn(failures, code);
}

const serviceReasons = ['binary_unverified', 'spawn_failed', 'startup_timeout', 'process_exited',
  'catalog_not_ready', 'timeout', 'http', 'protocol'] as const;
export type ServiceDiagnosticReason = typeof serviceReasons[number];
export function isServiceDiagnosticReason(reason: unknown): reason is ServiceDiagnosticReason {
  return serviceReasons.some(value => value === reason);
}

export function openCodeDescription(code: OpenCodeCode, zh = false) {
  return failures[code][zh ? 2 : 1];
}

export function openCodeMessage(code: OpenCodeCode, zh = false) {
  return `[${code}] ${openCodeDescription(code, zh)}`;
}

const UPSTREAM_DETAIL_CODES: ReadonlySet<OpenCodeCode> = new Set([
  'opencode_quota',
  'opencode_rate_limit',
  'opencode_upstream',
  'opencode_forbidden',
  'opencode_auth',
  'opencode_model',
]);

const GENERIC_UPSTREAM_DETAIL_RE = /^(?:internal error|unknown error|request failed|server error|\[REDACTED\])$/i;
const EXTRA_SECRET_RE = /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16})\b/g;

/** Redact credentials and collapse whitespace while keeping the leading human-readable error message. */
export function sanitizeOpenCodeUpstreamDetail(raw: unknown, maxChars = 240): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = redactCredentials(raw)
    .replace(EXTRA_SECRET_RE, '[REDACTED]')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  if (!cleaned || GENERIC_UPSTREAM_DETAIL_RE.test(cleaned)) return undefined;
  if (maxChars > 3 && cleaned.length > maxChars) {
    return `${cleaned.slice(0, maxChars - 3).trimEnd()}...`;
  }
  return cleaned;
}

/** Extract a host-formatted, redacted upstream detail suffix (`[code] ... — <detail>`). */
export function extractOpenCodeDetail(code: OpenCodeCode, rawMessage: unknown): string | undefined {
  if (!UPSTREAM_DETAIL_CODES.has(code) || typeof rawMessage !== 'string') return undefined;
  if (!rawMessage.startsWith(`[${code}] `)) return undefined;
  const sep = rawMessage.indexOf(' — ');
  if (sep < 0) return undefined;
  return sanitizeOpenCodeUpstreamDetail(rawMessage.slice(sep + 3));
}

/** Format a localized OpenCode diagnostic while safely retaining host-sanitized upstream details. */
export function formatOpenCodeDiagnostic(code: OpenCodeCode, rawMessage: unknown, zh = false): string {
  const base = openCodeMessage(code, zh);
  const detail = extractOpenCodeDetail(code, rawMessage);
  return detail ? `${base} — ${detail}` : base;
}

type GuardStage = 'arm' | 'before_tool' | 'after_tool' | 'submit' | 'finish' | 'commit';
type GuardReason = 'policy' | 'workspace' | 'login' | 'turn' | 'model';

export class OpenCodeFailure extends LocalTurnFailure {
  declare readonly guardStage?: GuardStage;
  declare readonly guardReason?: GuardReason;
  readonly code: OpenCodeCode;
  declare readonly serviceReason?: ServiceDiagnosticReason;
  declare readonly detail?: string;
  constructor(
    code: OpenCodeCode,
    reason?: ServiceDiagnosticReason,
    guard?: { stage: GuardStage; reason: GuardReason },
    detail?: string,
  ) {
    const safeDetail = UPSTREAM_DETAIL_CODES.has(code) ? sanitizeOpenCodeUpstreamDetail(detail) : undefined;
    const suffix = `${guard ? ' [' + guard.stage + '/' + guard.reason + ']' : ''}${safeDetail ? ' — ' + safeDetail : ''}`;
    super(failures[code][0], openCodeMessage(code) + suffix, code === 'opencode_denied' ? 1 : 0);
    this.code = code;
    if (guard) {
      this.guardStage = guard.stage;
      this.guardReason = guard.reason;
    }
    if (code === 'opencode_service' && isServiceDiagnosticReason(reason)) this.serviceReason = reason;
    if (safeDetail) this.detail = safeDetail;
  }
}

// Never forward a caught exception's message, path, arguments or cause.
export function workspaceGuardFailure(stage: GuardStage, error: unknown) {
  const code = error instanceof OpenCodeFailure ? error.code : 'opencode_workspace_guard';
  const reason = code === 'opencode_auth' || code === 'opencode_service' || code === 'opencode_data_directory' ? 'login'
    : code === 'opencode_workspace' ? 'workspace' : code === 'opencode_session_mismatch' ? 'turn'
    : code === 'opencode_model' ? 'model' : 'policy';
  return new OpenCodeFailure(code, error instanceof OpenCodeFailure ? error.serviceReason : undefined, { stage, reason });
}

export function workspaceGuard(stage: GuardStage, check: () => void) {
  try { check(); }
  catch (error) { throw workspaceGuardFailure(stage, error); }
}

// Only these fixed diagnostics may cross the native catalog HTTP boundary.
export function nativeCatalogDiagnostic(error: unknown) {
  if (error instanceof OpenCodeFailure && (error.code === 'opencode_service' || error.code === 'opencode_data_directory' ||
      error.code === 'opencode_auth')) return error.code;
}

export function openCodeAbort(signal: AbortSignal) {
  return new OpenCodeFailure(signal.reason?.name === 'TimeoutError' ? 'opencode_timeout' : 'opencode_cancelled');
}
