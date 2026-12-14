import { PreparationRefused } from '../../core/dispatch-receipt.ts';

/** Some clients fill every optional string. Preserve the originally logged arguments. */
export function delegationInput<T extends Record<string, unknown>>(raw: T): T {
  const args = { ...raw };
  for (const key of ['agent', 'model', 'accountId', 'effort', 'account_id']) {
    const value = args[key];
    if (value === '') delete args[key];
    else if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
      throw new PreparationRefused(`Invalid ${key}: expected a non-empty identifier.`);
    }
  }
  return args;
}
