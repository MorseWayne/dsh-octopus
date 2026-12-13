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
export const OPEN_CODE_LOCAL_ISSUES = [
  'config', 'unsafe', 'format', 'package', 'target', 'models', 'credential', 'disabled', 'ignored',
] as const;
export type OpenCodeLocalIssue = typeof OPEN_CODE_LOCAL_ISSUES[number];
export interface OpenCodeLocalPreview {
  providers: (OpenCodeLocalProvider & { token: string })[];
  issues: OpenCodeLocalIssue[];
}
export const OPENCODE_PAID_MODEL_LIMIT = 16;
export const OPENCODE_PAID_DURATION_MS = 24 * 60 * 60 * 1000;
export interface ZenPaidGrant {
  model: string;
  expiresAt: number;
}
export type OpenCodeAccountAction = AccountAction
  | { action: 'add'; label: string; apiKey: string }
  | { action: 'previewLocal'; authorize: true }
  | { action: 'bindLocal'; token: string; label: string; acceptCharges: true }
  | { action: 'grantPaid'; accountId: string; model: string; confirmCharges: true }
  | { action: 'revokePaid'; accountId: string; model: string };
export interface OpenCodeAccountList extends AccountList {
  accounts: (ManagedAccount & { paidModels?: ZenPaidGrant[] })[];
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
