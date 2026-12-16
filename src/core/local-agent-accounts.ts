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

export type CodexAccountAction = AccountAction
  | { action: 'start'; target?: 'managed' | 'isolated' | undefined }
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
  verificationUrl: string;
  userCode: string;
  expiresAt: number;
}

export type CodexLoginStatus = 'pending' | 'succeeded' | 'cancelled' | 'expired' | 'failed';

export function isCodexVerificationUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https:\/\/auth\.openai\.com\/codex\/device\/?$/.test(value);
}
