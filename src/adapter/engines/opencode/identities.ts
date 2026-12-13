import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { LocalAgentStatus } from '../../../core/local-agents.ts';
import { OPENCODE_ACCOUNT_LIMIT as maxAccounts, OPENCODE_LABEL_LIMIT, OPENCODE_PAID_DURATION_MS,
  OPENCODE_PAID_MODEL_LIMIT, type ZenPaidGrant } from '../../../core/local-agent-accounts.ts';
import { allowedOpenCodeModel, hasOpenCodeExplicitTarget, isOpenCodeModelId, isPaidZenModel, liveZenGrant,
  openCodeModelAvailable, openCodeReady, openCodeSupportsMcp, OpenCodeFailure, openCodeAbort, paidZenCandidates,
  zenGrantExpiresAt } from '../../../core/opencode.ts';
import { checkSelection } from './catalog.ts';
import { bindOpenCodeCli, openCodeCliFingerprint } from './pinned-cli.ts';
import { sandboxSession, type SandboxSession } from './sandbox.ts';
import { validZenKey } from './zen.ts';
import { localBindingKey, localPreviews, localScope } from './local-source.ts';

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
const modelId = z.string().refine(isOpenCodeModelId);
const paidModels = z.array(z.strictObject({ model: modelId, expiresAt: z.number().int().positive() }))
  .max(OPENCODE_PAID_MODEL_LIMIT).refine(rows => new Set(rows.map(row => row.model)).size === rows.length);
export const openCodeAccountAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('add'), label, apiKey }),
  z.strictObject({ action: z.literal('bindLocal'), label, token: z.string().regex(/^[a-f0-9]{48}$/), acceptCharges: z.literal(true) }),
  z.strictObject({ action: z.literal('rename'), accountId: id, label }),
  z.strictObject({ action: z.literal('setEnabled'), accountId: id, enabled: z.boolean() }),
  z.strictObject({ action: z.literal('remove'), accountId: id }),
  z.strictObject({ action: z.literal('grantPaid'), accountId: id, model: modelId, confirmCharges: z.literal(true) }),
  z.strictObject({ action: z.literal('revokePaid'), accountId: id, model: modelId }),
]);
export const previewLocalAction = z.strictObject({ action: z.literal('previewLocal'), authorize: z.literal(true) });
const entry = z.strictObject({
  accountId: id, label, binding: hash, keyHash: hash, state: z.enum(['adding', 'enabled', 'disabled', 'removing']),
  origin: z.strictObject({ local: localScope, sourceHash: hash, acceptCharges: z.literal(true) }).optional(),
  paidModels: paidModels.optional(),
}).refine(row => !row.origin || row.paidModels === undefined);
const catalog = z.strictObject({ kind: z.literal('grant'), payload: z.strictObject({
  version: z.literal(1), accounts: z.array(entry).max(maxAccounts),
}) });
const keyRecord = z.strictObject({ kind: z.literal('api-key'), key: apiKey });
type Entry = z.infer<typeof entry>;
export type OpenCodeAccountAction = z.infer<typeof openCodeAccountAction>;
export type OpenCodeAccount = Pick<Entry, 'accountId' | 'label'> & {
  enabled: boolean; explicitOnly: true;
  local?: z.infer<typeof localScope>;
  /** Optional host restriction, intersected with the pinned CLI's static Zen inventory. */
  models?: readonly string[];
  paidModels?: ZenPaidGrant[];
};
export interface OpenCodeIdentityService {
  /** An identity collision is not an eligibility decision. Do not probe or read a key. */
  ownsAccount?(accountId: string): Promise<boolean>;
  localModel?(accountId: string, model: string): Promise<boolean>;
  run(accountId: string, input: SandboxSession): ReturnType<typeof sandboxSession>;
}
export interface OpenCodeIdentityHost<Caller> {
  /** Authenticate the host caller independently of the JSON request. Never pass a tool step. */
  isUser(caller: Caller): boolean;
  /** Current uncredentialed inventory for the enabled, configured executable. */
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
  return rows.map(({ accountId, label, state, origin, paidModels }) => {
    const active = paidModels?.filter(grant => liveZenGrant(grant));
    return { accountId, label, enabled: state === 'enabled', explicitOnly: true,
      ...(origin && { local: origin.local }), ...(!origin && active?.length && { paidModels: active }) };
  });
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
  const active = new Map<string, Map<AbortController, string>>();
  const previews = localPreviews();
  const read = async () => accounts(await records().readRecord(indexKey));
  const change = (store: Records, edit: (rows: Entry[]) => Entry[]) => store.modifyRecord(indexKey, async current => ({
    kind: 'grant', payload: { version: 1, accounts: edit(accounts(current)) },
  }));
  function command(model?: string, accountId?: string, expiresAt?: number, effort?: string, sharing = false) {
    const probe = host.currentProbe();
    if (!openCodeReady(probe) || !probe?.command) throw unavailable();
    if (model !== undefined) {
      const paid = probe.models.some(row => row.id === model && isPaidZenModel(row));
      if (paid !== (expiresAt !== undefined) ||
          (paid && (!accountId || zenGrantExpiresAt(probe, accountId, model) !== expiresAt))) throw unavailable();
      const legacy = !probe.accounts && allowedOpenCodeModel(model) &&
        probe.models.some(row => row.id === model && !('openCode' in row));
      const eligible = sharing ? openCodeSupportsMcp : openCodeModelAvailable;
      if (!eligible(probe, model, legacy ? undefined : accountId, effort)) throw unavailable();
    }
    return probe.command;
  }

  async function bindLocal(action: Extract<OpenCodeAccountAction, { action: 'bindLocal' }>) {
    const path = command();
    const binding = await bindOpenCodeCli(path, digest);
    const { key, ...origin } = await previews.take(action.token, binding);
    if (command() !== path || action.label.includes(key)) throw unavailable();
    const accountId = 'oc-' + randomBytes(16).toString('hex');
    // One atomic grant, no second copy of the user's API key.
    await change(records(), rows => {
      if (rows.length >= maxAccounts || rows.some(a => a.accountId === accountId || a.label.includes(key))) throw unavailable();
      checkLabel(rows, action.label);
      return [...rows, { accountId, label: action.label, state: 'enabled', binding, keyHash: keyHash(accountId, key),
        origin: { ...origin, acceptCharges: action.acceptCharges } }];
    });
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
    // Stop live work even if the credential service fails during revocation.
    // Repeat after the write to catch a launch racing that write.
    if (action.action === 'revokePaid') {
      for (const [controller, model] of active.get(action.accountId) ?? []) {
        if (model === action.model) controller.abort();
      }
    }
    const store = records();
    // A grant cannot be minted from a tool-supplied catalog, account list or price.
    const path = action.action === 'grantPaid' ? command() : undefined;
    const binding = path && await bindOpenCodeCli(path, digest);
    let target: Entry | undefined;
    await change(store, rows => {
      const row = rows.find(a => a.accountId === action.accountId);
      if (!row || (action.action !== 'remove' && (row.state === 'adding' || row.state === 'removing'))) throw unavailable();
      if (row.origin && (action.action === 'grantPaid' || action.action === 'revokePaid')) throw unavailable();
      if (action.action === 'grantPaid') {
        const probe = host.currentProbe();
        if (row.state !== 'enabled' || row.binding !== binding || !probe || probe.command !== path ||
            !paidZenCandidates(probe, row.accountId).includes(action.model)) throw unavailable();
        const grants = row.paidModels?.filter(g => liveZenGrant(g)) ?? [];
        if (grants.length >= OPENCODE_PAID_MODEL_LIMIT || grants.some(g => g.model === action.model)) throw unavailable();
        row.paidModels = [...grants, { model: action.model, expiresAt: Date.now() + OPENCODE_PAID_DURATION_MS }];
      } else if (action.action === 'revokePaid') {
        // Always allow revocation, even when the catalog, path or key is gone.
        row.paidModels = (row.paidModels ?? []).filter(g => g.model !== action.model && liveZenGrant(g));
      } else if (action.action === 'rename') {
        checkLabel(rows, action.label, row);
        row.label = action.label;
      } else {
        row.state = action.action === 'remove' ? 'removing' : action.enabled ? 'enabled' : 'disabled';
        if (row.state !== 'enabled') delete row.paidModels;
      }
      target = row;
      return rows;
    });
    if (!target) throw unavailable();
    for (const [controller, model] of active.get(target.accountId) ?? []) {
      if (target.state !== 'enabled' || (action.action === 'revokePaid' && action.model === model)) controller.abort();
    }
    if (target.state === 'removing') {
      // A failed deletion stays disabled and can only be retried, never reactivated.
      if (!target.origin) await store.deleteRecord(address(target));
      await change(store, rows => rows.filter(a => a.accountId !== action.accountId));
    }
  }

  const turns: OpenCodeIdentityService = {
    async localModel(accountId, model) {
      if (!id.safeParse(accountId).success) return false;
      try { return (await read()).some(row => row.accountId === accountId && row.origin?.local.models.includes(model)); }
      catch { throw unavailable(); }
    },
    async ownsAccount(accountId) {
      if (!id.safeParse(accountId).success) return false;
      try { return (await read()).some(row => row.accountId === accountId); }
      catch { throw unavailable(); }
    },
    async run(accountId, input) {
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, input.signal]);
      const { model, selection, effort } = input;
      if (!id.safeParse(accountId).success || input.prompt === undefined ||
          (selection && selection.accountId !== accountId)) throw new OpenCodeFailure('opencode_account');
      checkSelection(model, selection, true, effort);
      const sharing = !!(input.turnSkill || input.mcp);
      if (input.mcp?.context) throw new OpenCodeFailure('opencode_denied');
      const paid = !!selection && hasOpenCodeExplicitTarget(selection, accountId, model);
      if (paid && (input.turnSkill || input.mcp || input.image || input.proposal || input.forkStage))
        throw new OpenCodeFailure('opencode_denied');
      const running = active.get(accountId) ?? new Map<AbortController, string>();
      active.set(accountId, running);
      running.set(controller, model);
      let expiresAt: number | undefined;
      let timer: NodeJS.Timeout | undefined;
      try {
        const check = () => {
          signal.throwIfAborted();
          checkSelection(model, selection, true, effort);
          if (command(model, accountId, expiresAt, effort, sharing) !== input.command) throw unavailable();
        };
        const current = async () => {
          const row = (await read()).find(a => a.accountId === accountId);
          if (row?.state !== 'enabled') throw unavailable();
          if (row.origin) {
            if (paid || effort !== undefined || !row.origin.local.models.includes(model) || input.mcp || input.turnSkill || input.image || input.proposal || input.forkStage)
              throw unavailable();
          } else if (!isOpenCodeModelId(model)) throw unavailable();
          if (paid) {
            const grant = row.paidModels?.find(g => g.model === model);
            if (!grant || !liveZenGrant(grant) || (expiresAt !== undefined && grant.expiresAt !== expiresAt)) throw unavailable();
            expiresAt = grant.expiresAt;
          }
          check();
          return row;
        };
        const account = await current();
        if (expiresAt !== undefined) timer = setTimeout(() => controller.abort(), Math.max(0, expiresAt - Date.now()));
        const verify = async () => {
          const latest = await current();
          if (account.binding !== latest.binding || latest.keyHash !== account.keyHash ||
              latest.origin?.sourceHash !== account.origin?.sourceHash) throw unavailable();
        };
        const result = await sandboxSession({ ...input, signal,
          // ACP awaits onSession after the exact model echo. Paid turns have
          // no skill or tool step between this ledger read and the final check.
          ...(paid && { async onSession(thread: string) {
            await input.onSession?.(thread);
            try { await verify(); } catch { throw new OpenCodeFailure('opencode_account'); }
          } }),
          checkWorkspace() {
            input.checkWorkspace?.();
            try { check(); } catch { throw new OpenCodeFailure('opencode_account'); }
          },
          identity: {
            digest, binding: account.binding,
            ...(account.origin && { local: account.origin.local }),
            async readKey() {
              // Called only after verification of the private executable snapshot.
              await verify();
              const key = account.origin ? await localBindingKey(account.origin).catch(() => {
                throw new OpenCodeFailure('opencode_local_changed');
              }) : keyRecord.parse(await records().readRecord(address(account))).key;
              await verify();
              if (keyHash(accountId, key) !== account.keyHash) throw unavailable();
              return key;
            },
          },
        });
        signal.throwIfAborted();
        return result;
      } catch (error) {
        if (signal.aborted) throw openCodeAbort(signal);
        // Preserve only closed, host-authored codes across the credential boundary.
        throw new OpenCodeFailure(error instanceof OpenCodeFailure ? error.code : 'opencode_account');
      } finally {
        clearTimeout(timer);
        running.delete(controller);
        if (!running.size) active.delete(accountId);
      }
    },
  };
  return {
    turns,
    async previewLocal(caller: Caller, body: unknown) {
      if (host.isUser(caller) !== true || !previewLocalAction.safeParse(body).success) throw unavailable();
      const path = command();
      const binding = await openCodeCliFingerprint(path, digest);
      if (command() !== path) throw unavailable();
      return previews.preview(binding);
    },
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
        else if (action.action === 'bindLocal') await bindLocal(action);
        else if (action.action !== 'list') await update(action);
        return project(await read());
      } catch { throw new Error('OpenCode account operation failed'); }
    },
  };
}
