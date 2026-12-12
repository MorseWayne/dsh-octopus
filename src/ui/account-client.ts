import {
  CODEX_ACCOUNTS_PATH, OPENCODE_ACCOUNTS_PATH, type AccountAction, type AccountList,
  type CodexAccountAction, type OpenCodeAccountAction, type OpenCodeAccountList,
} from '../core/local-agent-accounts.ts';
import type { LocalAgentStatus } from '../core/local-agents.ts';

export type ManagedExecutor = 'codex' | 'opencode';
export type ManagementList = AccountList & Partial<Pick<OpenCodeAccountList, 'canSubmitApiKey'>>;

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

interface KeyAccess {
  list: ManagementList | undefined;
  status: LocalAgentStatus | undefined;
  savedEnabled: boolean;
  live: boolean;
  expiresAt: number | undefined;
}

export function canUseOpenCodeKeys({ list, savedEnabled, live, expiresAt, status }: KeyAccess, origin: string) {
  return savedEnabled && live && (expiresAt === undefined || expiresAt > Date.now()) &&
    status?.enabled === true && status.id === 'opencode' && status.available === true &&
    status.version === '2.5.1' && !!status.command && !status.coInstallConflict?.detected &&
    status.models.some(m => m.id === 'opencode/big-pickle' || m.id === 'opencode/deepseek-v4.1-flash-free') &&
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

async function post(agent: ManagedExecutor, action: CodexAccountAction | OpenCodeAccountAction, signal?: AbortSignal) {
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

export function deviceRequest(action: Exclude<CodexAccountAction, AccountAction>, signal?: AbortSignal) {
  return post('codex', action, signal);
}

// Copy only public fields from a successful response. Never retain a request or a raw error.
export async function manageAccounts(agent: ManagedExecutor, action: OpenCodeAccountAction, signal: AbortSignal, access?: KeyAccess): Promise<ManagementList> {
  if (action.action === 'add' && (agent !== 'opencode' || !access || !canUseOpenCodeKeys(access, location.origin)))
    throw new AccountRequestError(403);
  const result: ManagementList = await post(agent, action, signal);
  if (!Array.isArray(result?.accounts) || !Number.isSafeInteger(result.limit) || result.limit < 1 ||
      result.accounts.length > result.limit) throw new AccountRequestError(502);
  const seen = new Set<string>();
  const accounts = result.accounts.map(({ accountId, label, enabled, busy, explicitOnly }) => {
    if (typeof accountId !== 'string' || !accountId.trim() || seen.has(accountId) || typeof label !== 'string'
        || !label.trim() || typeof enabled !== 'boolean' || typeof busy !== 'boolean') throw new AccountRequestError(502);
    seen.add(accountId);
    return { accountId, label, enabled, busy, ...(explicitOnly === true && { explicitOnly: true as const }) };
  });
  return { accounts, limit: result.limit, canSubmitApiKey: result.canSubmitApiKey === true };
}
