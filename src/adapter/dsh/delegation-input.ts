import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import { parseSmartRequestedTarget } from '../../core/routing-policy.ts';

const optionalIds = {
  smart: ['agent', 'model', 'accountId', 'effort', 'taskId', 'name'],
  local: ['agent', 'model', 'accountId', 'effort', 'account_id'],
} as const;

/** Keep the original call intact for the Host journal, approval and ticket checks. */
export function delegationInput<T extends Record<string, unknown>>(raw: T, entry: keyof typeof optionalIds): T {
  const args = { ...raw };
  for (const key of optionalIds[entry]) {
    const value = args[key];
    if (value === '') delete args[key];
    else if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
      throw new PreparationRefused(`Invalid ${key}: omit it or supply a non-empty identifier.`);
    }
  }
  return args;
}

const targetKeys = ['provider', 'model', 'reasoningEffort'] as const;

/** Only the exact all-empty tuple is a placeholder. Never downgrade a malformed pin. */
export function smartTargetInput(value: unknown) {
  if (value === undefined) return undefined;
  if (typeof value === 'object' && value !== null && !Array.isArray(value) &&
      (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) &&
      Reflect.ownKeys(value).length === targetKeys.length &&
      targetKeys.every(key => Object.getOwnPropertyDescriptor(value, key)?.value === '')) return undefined;

  try {
    return parseSmartRequestedTarget(value);
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause;
    // Only expose known field names, never raw values or arbitrary parser diagnostics.
    const field = targetKeys.find(key => cause.message.startsWith(`requestedTarget.${key}:`));
    throw new PreparationRefused(`Invalid requestedTarget${field ? `.${field}` : ''}. Omit requestedTarget for automatic routing or provide exact provider, model and reasoningEffort IDs.`, { cause });
  }
}
