import { publicProvider } from '../core/opencode-local.ts';
import { isOpenCodeModelId, liveZenGrant, openCodeReady, paidZenCandidates } from '../core/opencode.ts';
import {
  CODEX_ACCOUNTS_PATH, CODEX_LOGIN_BLOCKS, OPENCODE_ACCOUNTS_PATH, OPENCODE_PAID_MODEL_LIMIT,
  isCodexLoginBlock, isCodexOAuthUrl,
  type AccountAction, type CodexActiveLogin, type CodexIsolatedAuthStatus, type CodexLoginBlock,
  type CodexLoginPhase, type CodexLoginStatus, type CodexLoginStatusResponse, type ZenPaidGrant,
  type CodexAccountAction, type OpenCodeAccountAction, type OpenCodeAccountList,
} from '../core/local-agent-accounts.ts';
import type { LocalAgentStatus } from '../core/local-agents.ts';

export type ManagedExecutor = 'codex' | 'opencode';
export type ManagementList = Omit<OpenCodeAccountList, 'canGrantPaid'> & { canGrantPaid?: boolean };

export function accountURL(agent: ManagedExecutor, base: string, origin: string): URL {
  const url = new URL(agent === 'codex' ? CODEX_ACCOUNTS_PATH : OPENCODE_ACCOUNTS_PATH, base);
  if (!/^https?:$/.test(url.protocol) || url.origin !== origin || url.username || url.password) throw new Error('Invalid origin');
  return url;
}

export function trustedSettingsOrigin(origin: string) {
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  return !url.username && !url.password && (url.protocol === 'https:' || (url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname))));
}

export interface BillingAccess {
  list: ManagementList | undefined;
  status: LocalAgentStatus | undefined;
  savedEnabled: boolean;
  live: boolean;
  expiresAt: number | undefined;
}

export function canGrantZenBilling({ list, savedEnabled, live, expiresAt, status }: BillingAccess, origin: string) {
  return savedEnabled && live && (expiresAt === undefined || expiresAt > Date.now()) &&
    openCodeReady(status) && !!status?.command &&
    list?.canGrantPaid === true && trustedSettingsOrigin(origin);
}

export type { CodexLoginBlock };
const loginBlocks = CODEX_LOGIN_BLOCKS;

export function codexLoginHint(reason: CodexLoginBlock, zh: boolean) {
  switch (reason) {
    case 'unsafe_account_location': return zh
      ? '请将 Octopus 的 stateDir 移到项目和授权读取目录之外，再添加账号。'
      : 'Move the Octopus stateDir outside the project and allowed read directories, then add the account again.';
    case 'account_isolation_busy': return zh
      ? '请先关闭 AGY 会话，等待正在进行的检测结束后重试。'
      : 'Close AGY sessions and wait for active checks to finish before retrying.';
    case 'account_isolation_unavailable': return zh
      ? '请检查 AGY 的隔离环境，确认 Linux 用户命名空间、bubblewrap 和 DSH 沙箱可用后重试。'
      : 'Check AGY isolation. Verify Linux user namespaces, bubblewrap and the DSH sandbox, then retry.';
    case 'network_forbidden': return zh
      ? 'OpenAI 拒绝了登录请求（HTTP 403）。请检查 DSH 所在主机的代理设置，或改用 OAuth / API Key 登录。'
      : 'OpenAI rejected the sign-in request (HTTP 403). Check proxy settings on the DSH host, or try OAuth / API key.';
    case 'network_error': return zh
      ? 'DSH 主机无法连接 OpenAI 认证服务。请检查主机网络或代理配置后重试。'
      : 'The DSH host could not reach OpenAI authentication servers. Check host network or proxy settings and retry.';
    case 'config_rejected': return zh
      ? 'Codex 托管账号配置校验未通过，请检查 ~/.codex/config.toml 中是否重定向了 OpenAI 端点。'
      : 'Managed Codex configuration check failed. Verify ~/.codex/config.toml does not redirect official OpenAI endpoints.';
    case 'invalid_callback': return zh
      ? '回调链接无效或与当前登录会话不匹配，请从浏览器地址栏复制完整的 127.0.0.1 回调 URL 后重试。'
      : 'Invalid OAuth callback URL or state mismatch. Copy the full 127.0.0.1 callback URL from your browser address bar and retry.';
  }
}

export class AccountRequestError extends Error {
  readonly status: number;
  readonly loginBlock: CodexLoginBlock | undefined;
  constructor(status: number, loginBlock?: CodexLoginBlock) {
    super('Account request failed');
    this.status = status;
    this.loginBlock = loginBlock;
  }
}

async function post(agent: ManagedExecutor, action: CodexAccountAction | OpenCodeAccountAction | { action: 'hasBindings' }, signal?: AbortSignal) {
  const url = accountURL(agent, document.baseURI, location.origin);
  signal?.throwIfAborted();
  const response = await fetch(url, {
    method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    referrerPolicy: 'strict-origin', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(action), signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]),
  });
  const json = response.headers.get('content-type')?.split(';')[0]?.trim() === 'application/json';
  if (!response.ok || !json) {
    if (json && agent === 'codex' && (action.action === 'start' || action.action === 'completeCallback' || action.action === 'isolatedApiKey') && response.status === 409) {
      const body = await response.json().catch(() => undefined);
      throw new AccountRequestError(409, loginBlocks.find(code => code === body?.error));
    }
    throw new AccountRequestError(response.status);
  }
  return response.json();
}

export async function hasOpenCodeBindings(signal: AbortSignal) {
  const result = await post('opencode', { action: 'hasBindings' }, signal);
  if (typeof result?.hasBindings !== 'boolean') throw new AccountRequestError(502);
  return result.hasBindings as boolean;
}

const codexLoginStatuses = new Set<CodexLoginStatus>(['pending', 'succeeded', 'cancelled', 'expired', 'failed']);
const codexLoginPhases = new Set<CodexLoginPhase>(['awaiting_auth', 'verifying', 'completed']);

export function parseCodexLoginStatus(raw: unknown): CodexLoginStatusResponse {
  if (!raw || typeof raw !== 'object') throw new AccountRequestError(502);
  const obj = raw as Record<string, unknown>;
  if (typeof obj.status !== 'string' || !codexLoginStatuses.has(obj.status as CodexLoginStatus)) {
    throw new AccountRequestError(502);
  }
  const status = obj.status as CodexLoginStatus;
  let phase: CodexLoginPhase;
  if (obj.phase === undefined) {
    phase = status === 'pending' ? 'awaiting_auth' : 'completed';
  } else if (typeof obj.phase === 'string' && codexLoginPhases.has(obj.phase as CodexLoginPhase)) {
    phase = obj.phase as CodexLoginPhase;
  } else {
    throw new AccountRequestError(502);
  }
  const callbackReceived = obj.callbackReceived === true ? true : undefined;
  const errorCode = isCodexLoginBlock(obj.errorCode) ? obj.errorCode : undefined;
  return {
    status,
    phase,
    ...(callbackReceived ? { callbackReceived: true } : {}),
    ...(errorCode ? { errorCode } : {}),
  };
}

export function parseCodexActiveLogin(raw: unknown): CodexActiveLogin | null {
  if (!raw || typeof raw !== 'object') throw new AccountRequestError(502);
  const obj = raw as Record<string, unknown>;
  if (obj.active === null) return null;
  if (!obj.active || typeof obj.active !== 'object') throw new AccountRequestError(502);
  const active = obj.active as Record<string, unknown>;
  if (
    typeof active.operationId !== 'string' || !/^[0-9a-f]{32}$/.test(active.operationId) ||
    (active.target !== 'managed' && active.target !== 'isolated') ||
    (active.method !== 'oauth' && active.method !== 'deviceCode') ||
    (active.phase !== 'awaiting_auth' && active.phase !== 'verifying') ||
    typeof active.expiresAt !== 'number' || !Number.isFinite(active.expiresAt)
  ) {
    throw new AccountRequestError(502);
  }
  const base = {
    operationId: active.operationId,
    target: active.target,
    phase: active.phase,
    expiresAt: active.expiresAt,
    ...(active.callbackReceived === true ? { callbackReceived: true } : {}),
  } as const;
  if (active.method === 'oauth') {
    if (!isCodexOAuthUrl(active.authUrl) || typeof active.redirectUri !== 'string' || !active.redirectUri) {
      throw new AccountRequestError(502);
    }
    return { ...base, method: 'oauth', authUrl: active.authUrl, redirectUri: active.redirectUri };
  }
  return { ...base, method: 'deviceCode' };
}

export function deviceRequest(action: Extract<CodexAccountAction, { action: 'active' | 'start' | 'completeCallback' | 'status' | 'cancel' }>, signal?: AbortSignal) {
  return post('codex', action, signal);
}

export async function codexActiveLogin(signal?: AbortSignal): Promise<CodexActiveLogin | null> {
  return parseCodexActiveLogin(await post('codex', { action: 'active' }, signal));
}

export async function codexLoginStatus(operationId: string, signal?: AbortSignal): Promise<CodexLoginStatusResponse> {
  return parseCodexLoginStatus(await post('codex', { action: 'status', operationId }, signal));
}

export async function codexCancelLogin(operationId: string, signal?: AbortSignal): Promise<CodexLoginStatusResponse> {
  return parseCodexLoginStatus(await post('codex', { action: 'cancel', operationId }, signal));
}

export async function codexCompleteCallback(operationId: string, callbackUrl: string, signal?: AbortSignal): Promise<CodexLoginStatusResponse> {
  return parseCodexLoginStatus(await post('codex', { action: 'completeCallback', operationId, callbackUrl }, signal));
}

export async function codexIsolatedStatus(signal?: AbortSignal): Promise<CodexIsolatedAuthStatus> {
  const result = await post('codex', { action: 'isolatedStatus' }, signal);
  if (typeof result?.home !== 'string' || typeof result?.signedIn !== 'boolean') throw new AccountRequestError(502);
  return {
    home: result.home,
    signedIn: result.signedIn,
    ...(result.authMode === 'chatgpt' || result.authMode === 'apiKey' || result.authMode === 'unknown'
      ? { authMode: result.authMode } : {}),
  };
}

export async function codexIsolatedApiKey(apiKey: string, signal?: AbortSignal): Promise<CodexIsolatedAuthStatus> {
  const result = await post('codex', { action: 'isolatedApiKey', apiKey }, signal);
  if (typeof result?.home !== 'string' || typeof result?.signedIn !== 'boolean') throw new AccountRequestError(502);
  return {
    home: result.home,
    signedIn: result.signedIn,
    ...(result.authMode === 'chatgpt' || result.authMode === 'apiKey' || result.authMode === 'unknown'
      ? { authMode: result.authMode } : {}),
  };
}

export async function codexIsolatedLogout(signal?: AbortSignal): Promise<CodexIsolatedAuthStatus> {
  const result = await post('codex', { action: 'isolatedLogout' }, signal);
  if (typeof result?.home !== 'string' || typeof result?.signedIn !== 'boolean') throw new AccountRequestError(502);
  return {
    home: result.home,
    signedIn: result.signedIn,
    ...(result.authMode === 'chatgpt' || result.authMode === 'apiKey' || result.authMode === 'unknown'
      ? { authMode: result.authMode } : {}),
  };
}

// Older callers can pass untyped requests. Reject unknown actions and extra
// fields locally, before any credential-bearing payload can reach fetch.
const maintenanceFields: Record<OpenCodeAccountAction['action'], string[]> = {
  list: [], rename: ['accountId', 'label'], setEnabled: ['accountId', 'enabled'], remove: ['accountId'],
  grantPaid: ['accountId', 'model', 'confirmCharges'], revokePaid: ['accountId', 'model'],
};

// Copy only public fields from a successful response. Never retain a request or a raw error.
export async function manageAccounts(agent: ManagedExecutor, action: OpenCodeAccountAction, signal: AbortSignal, access?: BillingAccess): Promise<ManagementList> {
  if (!action || typeof action.action !== 'string' || !Object.hasOwn(maintenanceFields, action.action) ||
      Object.keys(action).length !== maintenanceFields[action.action].length + 1 ||
      !maintenanceFields[action.action].every(key => Object.hasOwn(action, key)) ||
      !Object.hasOwn(action, 'action') || 'toJSON' in action ||
      Object.values(action).some(value => typeof value !== 'string' && typeof value !== 'boolean'))
    throw new AccountRequestError(400);
  if (action.action === 'grantPaid' && (!access || !canGrantZenBilling(access, location.origin)))
    throw new AccountRequestError(403);
  if (action.action === 'revokePaid' || action.action === 'grantPaid') {
    if (agent !== 'opencode' || !isOpenCodeModelId(action.model)) throw new AccountRequestError(403);
    if (action.action === 'grantPaid' && (action.confirmCharges !== true || !access?.status ||
        !access.list?.accounts.some(row => row.accountId === action.accountId && row.enabled && !row.local) ||
        !paidZenCandidates(access.status, action.accountId).includes(action.model))) throw new AccountRequestError(403);
  }
  const result: ManagementList = await post(agent, action, signal);
  if (!Array.isArray(result?.accounts) || !Number.isSafeInteger(result.limit) || result.limit < 1 ||
      result.accounts.length > result.limit) throw new AccountRequestError(502);
  const seen = new Set<string>();
  const accounts = result.accounts.map(({ accountId, label, enabled, busy, explicitOnly, local, paidModels }) => {
    if (typeof accountId !== 'string' || !accountId.trim() || seen.has(accountId) || typeof label !== 'string'
        || !label.trim() || typeof enabled !== 'boolean' || typeof busy !== 'boolean') throw new AccountRequestError(502);
    seen.add(accountId);
    const grants: ZenPaidGrant[] = [];
    if (agent === 'opencode' && paidModels !== undefined) {
      if (local || !Array.isArray(paidModels) || paidModels.length > OPENCODE_PAID_MODEL_LIMIT) throw new AccountRequestError(502);
      for (const grant of paidModels) {
        if (!grant || !isOpenCodeModelId(grant.model) || !Number.isSafeInteger(grant.expiresAt) ||
            grants.some(g => g.model === grant.model)) throw new AccountRequestError(502);
        if (liveZenGrant(grant)) grants.push({ model: grant.model, expiresAt: grant.expiresAt });
      }
    }
    return { accountId, label, enabled, busy, ...(explicitOnly === true && { explicitOnly: true as const }),
      ...(agent === 'opencode' && local && { local: publicProvider(local) }),
      ...(grants.length && { paidModels: grants }) };
  });
  if (action.action === 'grantPaid' || action.action === 'revokePaid') {
    const row = accounts.find(a => a.accountId === action.accountId);
    if (!row || !!row.paidModels?.some(g => g.model === action.model) !== (action.action === 'grantPaid'))
      throw new AccountRequestError(502);
  }
  return { accounts, limit: result.limit, canGrantPaid: result.canGrantPaid === true };
}
