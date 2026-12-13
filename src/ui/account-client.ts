import { publicPreview, publicProvider } from '../core/opencode-local.ts';
import { isOpenCodeModelId, liveZenGrant, openCodeReady, paidZenCandidates } from '../core/opencode.ts';
import {
  CODEX_ACCOUNTS_PATH, OPENCODE_ACCOUNTS_PATH, OPENCODE_PAID_MODEL_LIMIT,
  type AccountAction, type OpenCodeLocalPreview, type ZenPaidGrant,
  type CodexAccountAction, type OpenCodeAccountAction, type OpenCodeAccountList,
} from '../core/local-agent-accounts.ts';
import type { LocalAgentStatus } from '../core/local-agents.ts';

export type ManagedExecutor = 'codex' | 'opencode';
export type ManagementList = Omit<OpenCodeAccountList, 'canSubmitApiKey'> & { canSubmitApiKey?: boolean };

export function accountURL(agent: ManagedExecutor, base: string, origin: string): URL {
  const url = new URL(agent === 'codex' ? CODEX_ACCOUNTS_PATH : OPENCODE_ACCOUNTS_PATH, base);
  if (!/^https?:$/.test(url.protocol) || url.origin !== origin || url.username || url.password) throw new Error('Invalid origin');
  return url;
}

export function trustedKeyOrigin(origin: string) {
  if (!URL.canParse(origin)) return false;
  const url = new URL(origin);
  return !url.username && !url.password && (url.protocol === 'https:' || (url.protocol === 'http:' &&
    (url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname))));
}

export interface KeyAccess {
  list: ManagementList | undefined;
  status: LocalAgentStatus | undefined;
  savedEnabled: boolean;
  live: boolean;
  expiresAt: number | undefined;
}

export function canUseOpenCodeKeys({ list, savedEnabled, live, expiresAt, status }: KeyAccess, origin: string) {
  return savedEnabled && live && (expiresAt === undefined || expiresAt > Date.now()) &&
    openCodeReady(status) && !!status?.command &&
    list?.canSubmitApiKey === true && trustedKeyOrigin(origin);
}

const loginBlocks = ['unsafe_account_location', 'account_isolation_busy', 'account_isolation_unavailable'] as const;
export type CodexLoginBlock = typeof loginBlocks[number];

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
    if (json && agent === 'codex' && action.action === 'start' && response.status === 409) {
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

export function deviceRequest(action: Exclude<CodexAccountAction, AccountAction>, signal?: AbortSignal) {
  return post('codex', action, signal);
}

export async function previewLocalProviders(signal: AbortSignal, access: KeyAccess): Promise<OpenCodeLocalPreview> {
  if (!canUseOpenCodeKeys(access, location.origin)) throw new AccountRequestError(403);
  const result: OpenCodeLocalPreview = await post('opencode', { action: 'previewLocal', authorize: true }, signal);
  return publicPreview(result);
}

// Copy only public fields from a successful response. Never retain a request or a raw error.
export async function manageAccounts(agent: ManagedExecutor, action: Exclude<OpenCodeAccountAction, { action: 'previewLocal' }>, signal: AbortSignal, access?: KeyAccess): Promise<ManagementList> {
  if ((action.action === 'add' || action.action === 'bindLocal' || action.action === 'grantPaid') &&
      (agent !== 'opencode' || !access || !canUseOpenCodeKeys(access, location.origin)))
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
  return { accounts, limit: result.limit, canSubmitApiKey: result.canSubmitApiKey === true };
}
