/** User-facing controls. Discovery and selection continue to use AgentAccountStatus. */
export interface ManagedAccount {
  accountId: string;
  label: string;
  enabled: boolean;
  busy: boolean;
  explicitOnly?: true;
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
export type OpenCodeAccountAction = AccountAction | { action: 'add'; label: string; apiKey: string };
export interface OpenCodeAccountList extends AccountList {
  /** Check before collecting a key. Never send a test key to discover transport support. */
  canSubmitApiKey: boolean;
}

export const CODEX_ACCOUNTS_PATH = 'api/octopus/accounts/codex';
export const CODEX_ACCOUNT_LIMIT = 8;
export const ACCOUNT_LABEL_LIMIT = 32;

export type CodexAccountAction = AccountAction
  | { action: 'start' }
  | { action: 'status' | 'cancel'; operationId: string };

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
