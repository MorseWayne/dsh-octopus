import { createHash } from 'node:crypto';
import type { OpenCodeLocalProvider } from '../../src/core/local-agent-accounts.ts';
import { bindOpenCodeCli } from '../../src/adapter/engines/opencode/pinned-cli.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const index = 'octopus/opencode-zen';

// The v1 reader hashed its entire size + 1 buffer, including the trailing NUL.
// Use the fixture bytes, never discover or read a user source.
export function legacyOrigin(local: OpenCodeLocalProvider, config: string, auth?: string) {
  const sourceHash = hash(hash(config + '\0') + (auth === undefined ? '' : hash(auth + '\0')));
  return { local, sourceHash, acceptCharges: true };
}

// Populate only the test's in-memory store with pre-upgrade records. No owner
// request, production provisioning code or credentials service is involved.
export async function seedLegacyBinding(records: Map<string, unknown>, command: string, digest: string,
  { label, key, origin, state = 'enabled' }: {
    label: string; key: string; origin?: ReturnType<typeof legacyOrigin>; state?: 'enabled' | 'disabled' | 'adding';
  }) {
  const binding = await bindOpenCodeCli(command, digest);
  const existing = records.get(index) as { payload: { accounts: unknown[] } } | undefined;
  const accounts = existing?.payload.accounts ?? [];
  const accountId = 'oc-' + (accounts.length + 1).toString(16).padStart(32, '0');
  const row = { accountId, label, state, binding, keyHash: hash(accountId + '\0' + key), ...(origin && { origin }) };
  records.set(index, { kind: 'grant', payload: { version: 1, accounts: [...accounts, row] } });
  if (!origin) records.set(index + '-' + accountId, { kind: 'api-key', key });
  return accountId;
}
