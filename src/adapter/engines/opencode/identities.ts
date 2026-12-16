import { z } from 'zod';
import { OPENCODE_LABEL_LIMIT, type OpenCodeLocalProvider, type ZenPaidGrant } from '../../../core/local-agent-accounts.ts';
import { isOpenCodeModelId } from '../../../core/opencode.ts';

const id = z.string().regex(/^oc-[a-f0-9]{32}$/);
const label = z
  .string()
  .max(OPENCODE_LABEL_LIMIT)
  .regex(/^[\p{L}\p{N} ._()-]+$/u)
  .trim()
  .min(1)
  .refine(s => !/^sk-/i.test(s));
const modelId = z.string().refine(isOpenCodeModelId);

export const openCodeAccountAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('rename'), accountId: id, label }),
  z.strictObject({ action: z.literal('setEnabled'), accountId: id, enabled: z.boolean() }),
  z.strictObject({ action: z.literal('remove'), accountId: id }),
  z.strictObject({ action: z.literal('grantPaid'), accountId: id, model: modelId, confirmCharges: z.literal(true) }),
  z.strictObject({ action: z.literal('revokePaid'), accountId: id, model: modelId }),
]);
export type OpenCodeAccountAction = z.infer<typeof openCodeAccountAction>;

export interface OpenCodeAccount {
  accountId: string;
  label: string;
  enabled: boolean;
  origin?: 'zen' | 'local';
  models?: string[];
  modelsComplete?: boolean;
  unsupportedModels?: string[];
  modelEfforts?: Record<string, string[]>;
  zenPaidUntil?: Record<string, number>;
  paidModels?: ZenPaidGrant[];
  local?: OpenCodeLocalProvider;
}
