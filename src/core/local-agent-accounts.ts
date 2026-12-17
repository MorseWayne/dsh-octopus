/** User-facing controls. Discovery and selection continue to use AgentAccountStatus. */
export interface ManagedAccount {
  accountId: string;
  label: string;
  enabled: boolean;
  busy: boolean;
  explicitOnly?: true;
  local?: OpenCodeLocalProvider;
}

export type AccountAction =
  | { action: 'list' }
  | { action: 'rename'; accountId: string; label: string }
  | { action: 'setEnabled'; accountId: string; enabled: boolean }
  | { action: 'remove'; accountId: string };

export interface AccountList {
  accounts: ManagedAccount[];
  limit: number;
}

export const OPENCODE_ACCOUNTS_PATH = 'api/octopus/accounts/opencode';
export const OPENCODE_ACCOUNT_LIMIT = 16;
export const OPENCODE_LABEL_LIMIT = 48;
/** The public, immutable scope of one local binding. No paths or credentials. */
export interface OpenCodeLocalProvider {
  provider: string;
  baseURL: string;
  models: string[];
  source: 'config' | 'login';
}
export const OPENCODE_PAID_MODEL_LIMIT = 16;
export const OPENCODE_PAID_DURATION_MS = 24 * 60 * 60 * 1000;
export interface ZenPaidGrant {
  model: string;
  expiresAt: number;
}
export type OpenCodeAccountAction = AccountAction
  | { action: 'grantPaid'; accountId: string; model: string; confirmCharges: true }
  | { action: 'revokePaid'; accountId: string; model: string };
export interface OpenCodeAccountList extends AccountList {
  accounts: (ManagedAccount & { paidModels?: ZenPaidGrant[] })[];
  /** Whether the listener permits billing consent for an existing Zen binding. */
  canGrantPaid: boolean;
}

export const CODEX_ACCOUNTS_PATH = 'api/octopus/accounts/codex';
export const CODEX_ACCOUNT_LIMIT = 8;
export const ACCOUNT_LABEL_LIMIT = 32;

export type CodexLoginTarget = 'managed' | 'isolated';
export type CodexLoginMethod = 'oauth' | 'deviceCode';
export type CodexLoginPhase = 'awaiting_auth' | 'verifying' | 'completed';

export const CODEX_LOGIN_BLOCKS = [
  'unsafe_account_location',
  'account_isolation_busy',
  'account_isolation_unavailable',
  'network_forbidden',
  'network_error',
  'config_rejected',
  'invalid_callback',
] as const;
export type CodexLoginBlock = typeof CODEX_LOGIN_BLOCKS[number];

export function isCodexLoginBlock(value: unknown): value is CodexLoginBlock {
  return typeof value === 'string' && (CODEX_LOGIN_BLOCKS as readonly string[]).includes(value);
}

export type CodexAccountAction = AccountAction
  | { action: 'active' }
  | { action: 'start'; target?: CodexLoginTarget | undefined; method?: CodexLoginMethod | undefined }
  | { action: 'completeCallback'; operationId: string; callbackUrl: string }
  | { action: 'status' | 'cancel'; operationId: string }
  | { action: 'isolatedStatus' }
  | { action: 'isolatedApiKey'; apiKey: string }
  | { action: 'isolatedLogout' };

export interface CodexIsolatedAuthStatus {
  home: string;
  signedIn: boolean;
  authMode?: 'chatgpt' | 'apiKey' | 'unknown';
}

export interface CodexDeviceLogin {
  operationId: string;
  method?: 'deviceCode';
  verificationUrl: string;
  userCode: string;
  expiresAt: number;
}

export interface CodexOAuthLogin {
  operationId: string;
  method: 'oauth';
  authUrl: string;
  redirectUri: string;
  expiresAt: number;
}

export type CodexLoginStart = CodexDeviceLogin | CodexOAuthLogin;

export type CodexLoginStatus = 'pending' | 'succeeded' | 'cancelled' | 'expired' | 'failed';

export interface CodexLoginStatusResponse {
  status: CodexLoginStatus;
  phase: CodexLoginPhase;
  callbackReceived?: boolean;
  errorCode?: CodexLoginBlock;
}

export interface CodexActiveDeviceLogin {
  operationId: string;
  target: CodexLoginTarget;
  method: 'deviceCode';
  phase: Exclude<CodexLoginPhase, 'completed'>;
  expiresAt: number;
  callbackReceived?: boolean;
}

export interface CodexActiveOAuthLogin {
  operationId: string;
  target: CodexLoginTarget;
  method: 'oauth';
  phase: Exclude<CodexLoginPhase, 'completed'>;
  expiresAt: number;
  callbackReceived?: boolean;
  authUrl: string;
  redirectUri: string;
}

export type CodexActiveLogin = CodexActiveDeviceLogin | CodexActiveOAuthLogin;

export interface CodexActiveLoginResponse {
  active: CodexActiveLogin | null;
}

export function isCodexVerificationUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https:\/\/auth\.openai\.com\/codex\/device\/?$/.test(value);
}

/** Validates an official OpenAI OAuth authorize URL and extracts its loopback callback target and state. */
export function parseCodexOAuthUrl(value: unknown): { authUrl: string; redirectUri: string; state: string } | undefined {
  if (typeof value !== 'string' || value.length > 4096 || /[\r\n\0]/.test(value)) return undefined;
  let parsed: URL;
  try { parsed = new URL(value); } catch { return undefined; }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'auth.openai.com' || parsed.pathname !== '/oauth/authorize') {
    return undefined;
  }
  const rawRedirect = parsed.searchParams.get('redirect_uri');
  const state = parsed.searchParams.get('state')?.trim() ?? '';
  if (!rawRedirect || !state || state.length > 512) return undefined;
  let redirect: URL;
  try { redirect = new URL(rawRedirect); } catch { return undefined; }
  const port = Number(redirect.port);
  const isLoopbackHost = redirect.hostname === '127.0.0.1' || redirect.hostname === 'localhost' || redirect.hostname === '[::1]';
  if (redirect.protocol !== 'http:' || !isLoopbackHost || redirect.username || redirect.password
    || !Number.isInteger(port) || port < 1024 || port > 65535 || redirect.pathname !== '/auth/callback') {
    return undefined;
  }
  return {
    authUrl: parsed.href,
    redirectUri: `${redirect.origin}${redirect.pathname}`,
    state,
  };
}

export function isCodexOAuthUrl(value: unknown): value is string {
  return parseCodexOAuthUrl(value) !== undefined;
}
