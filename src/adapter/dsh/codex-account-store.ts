import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { ACCOUNT_LABEL_LIMIT, CODEX_ACCOUNT_LIMIT, type AccountAction, type AccountList } from '../../core/local-agent-accounts.ts';
import { resolveRealPath } from '../sandbox/path-policy.ts';
import { writePrivateJson } from './local-agent-turn-history.ts';

export const accountIdSchema = z.string().regex(/^cx-[0-9a-f]{32}$/);
export const labelSchema = z.string().trim().min(1).max(ACCOUNT_LABEL_LIMIT)
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const recordSchema = z.strictObject({
  accountId: accountIdSchema, label: labelSchema, enabled: z.boolean(), identity: digest, executable: digest,
});
type AccountRecord = z.infer<typeof recordSchema>;

export function fingerprint(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Codex account storage unavailable');
}

function privateDirectory(path: string) {
  const stat = lstatSync(path);
  check(stat.isDirectory() && !stat.isSymbolicLink() && (process.getuid === undefined || stat.uid === process.getuid()));
  if ((stat.mode & 0o777) !== 0o700) {
    try { chmodSync(path, 0o700); } catch { check(false); }
  }
  check(realpathSync(path) === path);
}

// Synchronous, small metadata transactions. Never open CLI-owned credential files.
export class CodexAccountStore {
  private readonly root: string;
  private readonly active = new Map<string, number>();
  constructor(stateDir: string) {
    const resolvedState = resolve(stateDir);
    const canonicalState = resolveRealPath(resolvedState) ?? resolvedState;
    this.root = join(canonicalState, 'codex-accounts');
  }

  private exists() {
    if (!lstatSync(this.root, { throwIfNoEntry: false })) return false;
    privateDirectory(this.root);
    return true;
  }

  private path(id: string) {
    return join(this.root, accountIdSchema.parse(id));
  }

  home(id: string) {
    check(this.exists());
    const dir = this.path(id);
    privateDirectory(dir);
    const home = join(dir, 'home');
    privateDirectory(home);
    const authStat = lstatSync(join(home, 'auth.json'), { throwIfNoEntry: false });
    check(!authStat || (authStat.isFile() && authStat.nlink === 1));
    return home;
  }

  private purgeRemoved() {
    if (!this.exists()) return;
    for (const entry of readdirSync(this.root)) {
      if (!entry.startsWith('.removed-')) continue;
      try { rmSync(join(this.root, entry), { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  reserve() {
    if (!this.exists()) {
      const state = dirname(this.root);
      let ancestor = state;
      while (!lstatSync(ancestor, { throwIfNoEntry: false })) ancestor = dirname(ancestor);
      check(realpathSync(ancestor) === ancestor);
      mkdirSync(this.root, { mode: 0o700, recursive: true });
      privateDirectory(this.root);
    }
    this.purgeRemoved();
    check(readdirSync(this.root).length < CODEX_ACCOUNT_LIMIT);
    const id = 'cx-' + randomBytes(16).toString('hex');
    const dir = this.path(id);
    mkdirSync(dir, { mode: 0o700 });
    try {
      mkdirSync(join(dir, 'home'), { mode: 0o700 });
      return { accountId: id, home: this.home(id) };
    } catch (error) {
      this.discard(id);
      throw error;
    }
  }

  discard(id: string) {
    check(this.exists() && !this.active.has(id));
    const dir = this.path(id);
    privateDirectory(dir);
    // Withdraw the binding before removing any CLI-owned state.
    const removed = join(this.root, '.removed-' + randomBytes(16).toString('hex'));
    renameSync(dir, removed);
    rmSync(removed, { recursive: true });
  }

  private read(id: string) {
    const dir = this.path(id);
    privateDirectory(dir);
    const file = join(dir, 'account.json');
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return;
    check(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 && (stat.mode & 0o077) === 0);
    const record = recordSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
    check(record.accountId === id);
    return record;
  }

  private records() {
    if (!this.exists()) return [];
    this.purgeRemoved();
    const entries = readdirSync(this.root);
    check(entries.length <= CODEX_ACCOUNT_LIMIT);
    return entries.filter(id => accountIdSchema.safeParse(id).success)
      .map(id => this.read(id)).filter(record => !!record);
  }

  private save(record: AccountRecord) {
    writePrivateJson(join(this.path(record.accountId), 'account.json'), recordSchema.parse(record));
  }

  activate(accountId: string, identity: string, command: string) {
    this.home(accountId);
    check(!this.read(accountId) && !this.records().some(r => r.identity === identity));
    this.save({ accountId, label: 'Codex ' + accountId.slice(-6), identity, executable: fingerprint(command), enabled: true });
  }

  list(): AccountList {
    return {
      limit: CODEX_ACCOUNT_LIMIT,
      accounts: this.records().map(({ accountId, label, enabled }) => ({
        accountId, label, enabled, busy: this.active.has(accountId),
      })),
    };
  }

  change(action: Exclude<AccountAction, { action: 'list' }>) {
    check(this.exists() && !this.active.has(action.accountId));
    const record = this.read(action.accountId);
    check(record);
    if (action.action === 'remove') this.discard(record.accountId);
    else if (action.action === 'rename') this.save({ ...record, label: action.label });
    else this.save({ ...record, enabled: action.enabled });
  }

  async use<T>(id: string, command: string, run: (home: string, identity: string) => Promise<T>) {
    const home = this.home(id);
    const record = this.read(id);
    check(record?.enabled && record.executable === fingerprint(command));
    this.active.set(id, (this.active.get(id) ?? 0) + 1);
    try { return await run(home, record.identity); }
    finally {
      const left = this.active.get(id)! - 1;
      if (left) this.active.set(id, left);
      else this.active.delete(id);
    }
  }
}
