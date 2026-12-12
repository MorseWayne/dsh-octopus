import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { LocalAgentStatus } from '../../../core/local-agents.ts';
import { OPENCODE_ACCOUNT_LIMIT as maxAccounts, OPENCODE_LABEL_LIMIT } from '../../../core/local-agent-accounts.ts';
import { allowedOpenCodeModel, openCodeReady, OpenCodeFailure, openCodeAbort } from '../../../core/opencode.ts';
import { bindOpenCodeCli, openCodeCliFingerprint } from './pinned-cli.ts';
import { sandboxSession, type SandboxSession } from './sandbox.ts';
import { validZenKey } from './zen.ts';

type Grant = { kind: 'grant'; payload: unknown };
type ApiKey = { kind: 'api-key'; key: string };
interface Records {
  readRecord(key: string): Promise<unknown>;
  modifyRecord(key: string, mutate: (current: unknown) => Promise<Grant | ApiKey>): Promise<unknown>;
  deleteRecord(key: string): Promise<void>;
}

const indexKey = 'octopus/opencode-zen';
const id = z.string().regex(/^oc-[a-f0-9]{32}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const label = z.string().max(OPENCODE_LABEL_LIMIT).regex(/^[\p{L}\p{N} ._()-]+$/u).trim().min(1).refine(s => !/^sk-/i.test(s));
const apiKey = z.string().refine(validZenKey);
export const openCodeAccountAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('add'), label, apiKey }),
  z.strictObject({ action: z.literal('rename'), accountId: id, label }),
  z.strictObject({ action: z.literal('setEnabled'), accountId: id, enabled: z.boolean() }),
  z.strictObject({ action: z.literal('remove'), accountId: id }),
]);
const entry = z.strictObject({
  accountId: id, label, binding: hash, keyHash: hash, state: z.enum(['adding', 'enabled', 'disabled', 'removing']),
});
const catalog = z.strictObject({ kind: z.literal('grant'), payload: z.strictObject({
  version: z.literal(1), accounts: z.array(entry).max(maxAccounts),
}) });
const keyRecord = z.strictObject({ kind: z.literal('api-key'), key: apiKey });
type Entry = z.infer<typeof entry>;
export type OpenCodeAccountAction = z.infer<typeof openCodeAccountAction>;
export type OpenCodeAccount = Pick<Entry, 'accountId' | 'label'> & { enabled: boolean; explicitOnly: true };
export interface OpenCodeIdentityService {
  /** An identity collision is not an eligibility decision. Do not probe or read a key. */
  ownsAccount?(accountId: string): Promise<boolean>;
  run(accountId: string, input: SandboxSession): ReturnType<typeof sandboxSession>;
}
export interface OpenCodeIdentityHost<Caller> {
  /** Authenticate the host caller independently of the JSON request. Never pass a tool step. */
  isUser(caller: Caller): boolean;
  /** Current anonymous adapter probe for the enabled, configured executable. */
  currentProbe(): LocalAgentStatus | undefined;
  /** Build pin from trusted host code only. Never accept it from a route, settings or a probe. */
  trustedCliSha256: string;
}

// Only an internally minted ID or an entry read from this strict index can address a key.
const address = (account: Pick<Entry, 'accountId'>) => 'octopus/opencode-zen-' + account.accountId;
const keyHash = (accountId: string, key: string) => createHash('sha256').update(accountId + '\0' + key).digest('hex');
const unavailable = () => new Error('OpenCode account unavailable or executable changed');
function accounts(record: unknown): Entry[] {
  if (record === undefined) return [];
  const rows = catalog.parse(record).payload.accounts;
  if (new Set(rows.map(a => a.accountId)).size !== rows.length) throw unavailable();
  return rows;
}
// Labels are also shown to tools. Detect a pasted key using only the index,
// without reading a secret to rename a row. Both label and row count are bounded.
function checkLabel(rows: Entry[], name: string, self?: Entry) {
  const minimum = 16;
  for (const row of rows) {
    if (row !== self && row.label === name) throw unavailable();
    for (let start = 0; start + minimum <= name.length; start++) {
      for (let end = start + minimum; end <= name.length; end++) {
        if (keyHash(row.accountId, name.slice(start, end)) === row.keyHash) throw unavailable();
      }
    }
  }
}
function project(rows: Entry[]): OpenCodeAccount[] {
  return rows.map(({ accountId, label, state }) => ({ accountId, label, enabled: state === 'enabled', explicitOnly: true }));
}

/**
 * Construct once in the host. Mount manage(caller, body) only behind the authenticated
 * user settings route. Pass only turns to createOpenCodeAdapter(dir, undefined, turns).
 * routingAccounts() is a non-secret inventory, with no sign-in or quota assertion.
 */
export function createOpenCodeIdentities<Caller>(ctx: { get(name: 'credentials'): unknown }, host: OpenCodeIdentityHost<Caller>) {
  function records(): Records {
    const service = ctx.get('credentials') as Partial<Records> | undefined;
    if (!service || typeof service.readRecord !== 'function' ||
        typeof service.modifyRecord !== 'function' || typeof service.deleteRecord !== 'function') throw unavailable();
    return service as Records;
  }
  const digest = host.trustedCliSha256;
  if (!hash.safeParse(digest).success) return undefined;
  try { records(); } catch { return undefined; }
  const active = new Map<string, Set<AbortController>>();
  const read = async () => accounts(await records().readRecord(indexKey));
  const change = (store: Records, edit: (rows: Entry[]) => Entry[]) => store.modifyRecord(indexKey, async current => ({
    kind: 'grant', payload: { version: 1, accounts: edit(accounts(current)) },
  }));
  function command(model?: string) {
    const probe = host.currentProbe();
    if (!openCodeReady(probe) || !probe?.command ||
        !probe.models.some(m => allowedOpenCodeModel(m.id) && (model === undefined || m.id === model))) throw unavailable();
    return probe.command;
  }

  async function add(action: Extract<OpenCodeAccountAction, { action: 'add' }>) {
    if (action.label.includes(action.apiKey)) throw unavailable();
    const path = command();
    const binding = await bindOpenCodeCli(path, digest);
    if (path !== command()) throw unavailable();
    const accountId = 'oc-' + randomBytes(16).toString('hex');
    const row: Entry = { accountId, label: action.label, state: 'adding', binding, keyHash: keyHash(accountId, action.apiKey) };
    const store = records();
    // Reserve before storing the key. A crash between records leaves an
    // identifiable, removable entry which cannot be used or re-enabled.
    await change(store, rows => {
      if (rows.length >= maxAccounts || rows.some(a => a.accountId === accountId)) throw unavailable();
      checkLabel(rows, row.label);
      return [...rows, row];
    });
    let writing = false;
    try {
      await store.modifyRecord(address(row), async current => {
        if (current !== undefined) throw unavailable();
        writing = true;
        return { kind: 'api-key', key: action.apiKey };
      });
      await change(store, rows => {
        const reserved = rows.find(a => a.accountId === accountId);
        if (reserved?.state !== 'adding') throw unavailable();
        reserved.state = 'enabled';
        return rows;
      });
    } catch (error) {
      if (writing) await store.deleteRecord(address(row));
      await change(store, rows => rows.filter(a => a.accountId !== accountId));
      throw error;
    }
  }

  async function update(action: Extract<OpenCodeAccountAction, { accountId: string }>) {
    const store = records();
    let target: Entry | undefined;
    await change(store, rows => {
      const row = rows.find(a => a.accountId === action.accountId);
      if (!row || (action.action !== 'remove' && (row.state === 'adding' || row.state === 'removing'))) throw unavailable();
      if (action.action === 'rename') {
        checkLabel(rows, action.label, row);
        row.label = action.label;
      } else {
        row.state = action.action === 'remove' ? 'removing' : action.enabled ? 'enabled' : 'disabled';
      }
      target = row;
      return rows;
    });
    if (!target) throw unavailable();
    if (target.state !== 'enabled') for (const controller of active.get(target.accountId) ?? []) controller.abort();
    if (target.state === 'removing') {
      // A failed deletion stays disabled and can only be retried, never reactivated.
      await store.deleteRecord(address(target));
      await change(store, rows => rows.filter(a => a.accountId !== action.accountId));
    }
  }

  const turns: OpenCodeIdentityService = {
    async ownsAccount(accountId) {
      if (!id.safeParse(accountId).success) return false;
      try { return (await read()).some(row => row.accountId === accountId); }
      catch { throw unavailable(); }
    },
    async run(accountId, input) {
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, input.signal]);
      if (!id.safeParse(accountId).success || input.prompt === undefined || !allowedOpenCodeModel(input.model)) throw unavailable();
      const running = active.get(accountId) ?? new Set();
      active.set(accountId, running);
      running.add(controller);
      try {
        const current = async () => {
          const row = (await read()).find(a => a.accountId === accountId);
          signal.throwIfAborted();
          if (row?.state !== 'enabled' || command(input.model) !== input.command) throw unavailable();
          return row;
        };
        const account = await current();
        const result = await sandboxSession({ ...input, signal, identity: {
          digest, binding: account.binding,
          async readKey() {
            // Called only after verification of the private executable snapshot.
            signal.throwIfAborted();
            const { key } = keyRecord.parse(await records().readRecord(address(account)));
            const latest = await current();
            if (account.binding !== latest.binding || latest.keyHash !== account.keyHash ||
                keyHash(accountId, key) !== account.keyHash) throw unavailable();
            return key;
          },
        } });
        signal.throwIfAborted();
        return result;
      } catch (error) {
        if (signal.aborted) throw openCodeAbort(signal);
        // Preserve only closed, host-authored codes across the credential boundary.
        throw new OpenCodeFailure(error instanceof OpenCodeFailure ? error.code : 'opencode_account');
      } finally {
        running.delete(controller);
        if (!running.size) active.delete(accountId);
      }
    },
  };
  return {
    turns,
    busy(accountId: string) { return active.has(accountId); },
    async routingAccounts(probedCommand?: string) {
      try {
        const rows = (await read()).filter(a => a.state === 'enabled');
        if (!rows.length) return [];
        // The adapter has just probed this CLI. Its new status is not cached until
        // the probe finishes. Enrollment and execution still check the live binding.
        const binding = await openCodeCliFingerprint(probedCommand ?? command(), digest);
        return project(rows.filter(a => a.binding === binding));
      } catch { return []; }
    },
    async manage(caller: Caller, body: unknown): Promise<OpenCodeAccount[]> {
      if (host.isUser(caller) !== true) throw new Error('OpenCode accounts require an authenticated user');
      const parsed = openCodeAccountAction.safeParse(body);
      if (!parsed.success) throw new Error('Invalid OpenCode account request');
      try {
        const action = parsed.data;
        if (action.action === 'add') await add(action);
        else if (action.action !== 'list') await update(action);
        return project(await read());
      } catch { throw new Error('OpenCode account operation failed'); }
    },
  };
}
