import { assertNoDirectPublication } from './opencode-native-worktree.ts';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { CheckoutEntry, CheckoutSync, CheckoutSyncFile } from '../../core/local-agent-runs.ts';

const exec = promisify(execFile);
const ref = 'refs/heads/main';
const limit = 16 * 1024 * 1024;
export interface SyncHooks {
  authorizeCheckout(path: string): void;
  record(plan: CheckoutSync): void;
  beforePublish?(): Promise<void>;
}

async function git(repo: string, args: string[], input?: Buffer | string, index?: string) {
  const command = exec('git', ['--literal-pathspecs', '-c', 'core.hooksPath=' + devNull, '-c', 'core.fsmonitor=false',
    '-c', 'core.splitIndex=false', ...args], { cwd: repo, encoding: 'buffer', timeout: 20_000, maxBuffer: limit,
    env: { ...process.env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', ...(index && { GIT_INDEX_FILE: index }) } });
  command.child.stdin?.on('error', () => {}).end(input);
  return (await command).stdout;
}

function conflict(paths: string[]) { return new Error('checkout_conflict: ' + paths.join(', ')); }
function equal(a: CheckoutEntry, b: CheckoutEntry) { return a?.blob === b?.blob && a?.mode === b?.mode; }
function entry(mode: string, blob: string, path: string): CheckoutEntry {
  if (mode === '000000') return null;
  if (mode !== '100644' && mode !== '100755') throw conflict([path]);
  return { mode, blob };
}

async function target(repo: string) {
  const listing = (await git(repo, ['worktree', 'list', '--porcelain', '-z'])).toString();
  const rows = listing.split('\0\0').filter(row => row.split('\0').includes('branch ' + ref));
  if (rows.length > 1) throw new Error('checkout_changed');
  return rows[0]?.split('\0')[0]!.slice('worktree '.length) ?? null;
}

function identity(root: string) {
  if (realpathSync(root) !== root) throw new Error('checkout_changed');
  const stat = lstatSync(root, { bigint: true });
  return stat.dev + '/' + stat.ino;
}

function blobId(bytes: Buffer, hashLength: number) {
  return createHash(hashLength === 40 ? 'sha1' : 'sha256').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
}

function working(root: string, path: string, hashLength: number) {
  if (path.includes('\uFFFD') || /[\\]/.test(path) || path.split('/').some(p => !p || ['.', '..', '.git'].includes(p.toLowerCase())))
    throw conflict([path]);
  const full = join(root, path);
  for (let dir = dirname(full); dir !== root; dir = dirname(dir)) {
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (st && (!st.isDirectory() || existsSync(join(dir, '.git')))) throw conflict([path]);
  }
  const st = lstatSync(full, { throwIfNoEntry: false });
  if (!st) return { state: null, bytes: Buffer.alloc(0), permissions: 0o644 };
  if (!st.isFile() || st.size > limit) throw conflict([path]);
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw conflict([path]);
    const bytes = readFileSync(fd);
    const blob = blobId(bytes, hashLength);
    return { state: entry(stat.mode & 0o100 ? '100755' : '100644', blob, path), bytes, permissions: stat.mode & 0o777 };
  } finally { closeSync(fd); }
}

async function indexEntry(repo: string, path: string, index?: string) {
  const line = (await git(repo, ['ls-files', '-v', '--stage', '-z', '--', path], undefined, index)).toString();
  if (!line) return null;
  const m = /^H (\d{6}) ([a-f0-9]+) 0\t/.exec(line);
  if (!m || line.slice(m[0].length) !== path + '\0') throw conflict([path]);
  return entry(m[1]!, m[2]!, path);
}

async function checkIndexParents(root: string, path: string, index?: string) {
  // Adding a child must never evict an independently staged ancestor.
  for (let parent = dirname(path); parent !== '.'; parent = dirname(parent)) {
    const staged = (await git(root, ['ls-files', '--stage', '-z', '--', parent], undefined, index)).toString();
    if (staged.split('\0').some(row => row.slice(row.indexOf('\t') + 1) === parent)) throw conflict([path]);
  }
}

export async function assertResolverGitConfig(cwd: string) {
  const executable = '^(diff\\.external|diff\\..*\\.(command|textconv)|merge\\..*\\.driver|filter\\..*\\.(clean|smudge|process)|core\\.fsmonitor)$';
  try { await exec('git', ['config', '--name-only', '--get-regexp', executable], { cwd, timeout: 20_000 }); }
  catch (err) { if ((err as { code?: number }).code === 1) return; throw err; }
  throw new Error('resolution_requires_builtin_git');
}

async function checkIdle(repo: string) {
  assertNoDirectPublication(repo);
  await assertResolverGitConfig(repo);
  const dir = (await git(repo, ['rev-parse', '--absolute-git-dir'])).toString().trimEnd();
  if (['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'].some(p => existsSync(join(dir, p))))
    throw new Error('git_operation_in_progress');
  if (!lstatSync(join(dir, 'index'), { throwIfNoEntry: false })?.isFile()) throw new Error('unsupported_index');
  if (existsSync(join(dir, 'index.lock'))) throw new Error('git_lock_busy');
}

export async function checkMainAvailable(repo: string) {
  const checkout = await target(repo);
  if (checkout) await checkIdle(checkout);
  const refPath = (await git(repo, ['rev-parse', '--path-format=absolute', '--git-path', ref])).toString().trimEnd();
  if (existsSync(refPath + '.lock')) throw new Error('git_lock_busy');
}

async function build(repo: string, head: string, commit: string, root: string, scratch: string) {
  const raw = (await git(repo, ['diff', '--raw', '-z', '--no-abbrev', '--no-renames', head, commit])).toString().split('\0');
  const files: CheckoutSyncFile[] = [];
  const conflicts: string[] = [];
  const blobs = new Map<string, Buffer>();
  let totalBytes = 0;
  function retain(id: string, bytes: Buffer) {
    if (blobs.has(id)) return;
    totalBytes += bytes.length;
    if (totalBytes > 256 * 1024 * 1024) throw new Error('checkout_sync_too_large');
    blobs.set(id, bytes);
  }
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const path = raw[i+1]!;
    try {
      const [hm, cm, hb, cb] = raw[i]!.slice(1).split(' ');
      const h = entry(hm!, hb!, path), c = entry(cm!, cb!, path);
      const w = working(root, path, head.length);
      const index = await indexEntry(root, path);
      await checkIndexParents(root, path);
      if (!equal(index, h) && !equal(index, w.state)) throw conflict([path]);
      let after = c;
      let result: CheckoutSyncFile['result'] = 'updated';
      if (equal(w.state, c)) result = 'contained';
      else if (!equal(w.state, h)) {
        if (!w.state || !c) throw conflict([path]);
        const mode = w.state.mode === h?.mode ? c.mode : w.state.mode;
        let contained = w.state.blob === c.blob;
        if (!contained && h?.blob !== c.blob) {
          const patch = await git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', head, commit, '--', path]);
          try { await git(root, ['apply', '--reverse', '--check', '--whitespace=nowarn'], patch); contained = true; }
          catch { /* A clean three-way merge can still preserve both edits. */ }
        }
        let blob = w.state.blob;
        if (!contained && h?.blob !== c.blob) {
          if (!h) throw conflict([path]);
          const names = ['work', 'base', 'candidate'].map(n => join(scratch, n));
          writeFileSync(names[0]!, w.bytes);
          writeFileSync(names[1]!, await git(repo, ['cat-file', 'blob', h.blob]));
          writeFileSync(names[2]!, await git(repo, ['cat-file', 'blob', c.blob]));
          let merged: Buffer;
          try { merged = await git(scratch, ['merge-file', '--stdout', ...names]); }
          catch { throw conflict([path]); }
          blob = blobId(merged, head.length);
          retain(blob, merged);
        }
        after = { mode, blob };
        result = equal(after, w.state) ? 'contained' : 'merged';
      }
      if (w.state && !equal(w.state, after)) retain(w.state.blob, w.bytes);
      files.push({ path, before: w.state, after, index, target: c, result });
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith('checkout_conflict:'))) throw error;
      conflicts.push(path);
    }
  }
  if (conflicts.length) throw conflict(conflicts);
  for (const [id, bytes] of blobs) {
    if ((await git(repo, ['hash-object', '-w', '--stdin'], bytes)).toString().trim() !== id) throw new Error('checkout_changed');
  }
  return files;
}

export async function advanceMain(repo: string, head: string, commit: string, authorize: (publishing?: boolean) => void, hooks?: SyncHooks) {
  authorize();
  const checkout = await target(repo);
  const plan: CheckoutSync = { head, commit, checkout, identity: checkout ? identity(checkout) : '', files: [] };
  if (checkout) {
    hooks?.authorizeCheckout(checkout);
    await checkIdle(checkout);
    const scratch = mkdtempSync(join(tmpdir(), 'octopus-sync-'));
    try { plan.files = await build(repo, head, commit, checkout, scratch); }
    finally { rmSync(scratch, { recursive: true, force: true }); }
  }
  // Receipts can outlive Git's dangling-object grace period. Keep backup and
  // synthesized result blobs reachable, including while a sync is interrupted.
  const retained = new Set(plan.files.filter(f => f.before && !equal(f.before, f.after)).flatMap(f =>
    [f.before?.blob, f.after?.blob].filter((b): b is string => !!b)));
  if (retained.size) {
    const tree = (await git(repo, ['mktree'], [...retained].map(b => '100644 blob ' + b + '\t' + b + '\n').join(''))).toString().trim();
    await git(repo, ['update-ref', 'refs/octopus/checkout-backups/' + tree, tree]);
  }
  authorize();
  hooks?.record(plan);
  await finishCheckoutSync(repo, plan, authorize, hooks?.authorizeCheckout, false, hooks?.beforePublish);
}

export async function finishCheckoutSync(repo: string, plan: CheckoutSync, authorize: (publishing?: boolean) => void,
  authorizeCheckout?: (path: string) => void, resume: boolean | 'published' = true, beforePublish?: () => Promise<void>) {
  const { checkout, head, commit, files } = plan;
  const current = (await git(repo, ['rev-parse', ref])).toString().trim();
  if (resume === 'published' && current !== commit) throw new Error('target_changed');
  const published = resume && current === commit;
  if (!published && current !== head) throw new Error(resume ? 'checkout_changed' : 'target_changed');
  if (!published) await beforePublish?.();
  if (await target(repo) !== checkout || (checkout && identity(checkout) !== plan.identity)) throw new Error('checkout_changed');
  if (checkout) {
    authorizeCheckout?.(checkout);
    await checkIdle(checkout);
    for (const f of files) {
      const w = working(checkout, f.path, head.length).state;
      const i = await indexEntry(checkout, f.path);
      if ((!equal(w, f.before) && !(published && equal(w, f.after))) ||
          (!equal(i, f.index) && !(published && equal(i, f.target)))) throw conflict([f.path]);
    }
  }
  authorize(!published);
  if (!published) {
    try { await git(repo, ['update-ref', ref, commit, head]); }
    catch (error) {
      if (String(error).includes('File exists')) throw new Error('git_lock_busy');
      if ((await git(repo, ['rev-parse', ref])).toString().trim() !== head) throw new Error('target_changed');
      throw error;
    }
  }
  if (!checkout) return;
  const ensureTarget = async () => {
    authorizeCheckout?.(checkout);
    assertNoDirectPublication(checkout);
    if (identity(checkout) !== plan.identity || (await git(checkout, ['symbolic-ref', '-q', 'HEAD'])).toString().trim() !== ref ||
        (await git(checkout, ['rev-parse', ref])).toString().trim() !== commit) throw new Error('checkout_changed');
    authorize();
  };
  await ensureTarget();
  // Prepare the new index privately. Hold Git's real lock only for the
  // compare-and-swap so unrelated staging during preparation is preserved.
  const index = (await git(checkout, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).toString().trimEnd();
  const scratch = mkdtempSync(join(tmpdir(), 'octopus-index-'));
  try {
    const original = readFileSync(index);
    const next = join(scratch, 'index');
    writeFileSync(next, original);
    for (const f of files) {
      const i = await indexEntry(checkout, f.path, next);
      if (!equal(i, f.index) && !equal(i, f.target)) throw conflict([f.path]);
      await checkIndexParents(checkout, f.path, next);
    }
    const records = files.map(f => (f.target ? f.target.mode + ' ' + f.target.blob : '0 ' + '0'.repeat(head.length)) + '\t' + f.path + '\0');
    await git(checkout, ['update-index', '-z', '--index-info'], records.join(''), next);
    await ensureTarget();
    const lock = index + '.lock';
    let fd;
    try { fd = openSync(lock, 'wx', lstatSync(index).mode); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('git_lock_busy'); throw error; }
    let installed = false;
    try {
      if (!readFileSync(index).equals(original)) throw conflict(files.map(f => f.path));
      writeFileSync(fd, readFileSync(next));
      renameSync(lock, index);
      installed = true;
    } finally {
      closeSync(fd);
      if (!installed) rmSync(lock, { force: true });
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }

  await writeFiles(repo, checkout, head.length, files, ensureTarget);
  await ensureTarget();
  // Refresh may report the user's intentionally dirty paths (exit 1).
  try { await git(checkout, ['update-index', '--refresh', '--ignore-missing']); }
  catch (error) { if ((error as { code?: number }).code !== 1) throw error; }
}

async function writeFiles(repo: string, checkout: string, hashLength: number, files: CheckoutSyncFile[], check: () => Promise<void>) {
  for (const f of files) {
    const bytes = f.after && !equal(f.before, f.after) ? await git(repo, ['cat-file', 'blob', f.after.blob]) : null;
    await check();
    const w = working(checkout, f.path, hashLength);
    if (equal(w.state, f.after)) continue;
    if (!equal(w.state, f.before)) throw conflict([f.path]);
    const path = join(checkout, f.path);
    if (!f.after) { unlinkSync(path); continue; }
    if (!bytes) throw conflict([f.path]);
    mkdirSync(dirname(path), { recursive: true });
    const temp = join(dirname(path), '.octopus-sync-' + randomUUID());
    try {
      writeFileSync(temp, bytes, { flag: 'wx', mode: 0o600 });
      const mode = f.after.mode === w.state?.mode ? w.permissions :
        (w.permissions & ~0o111) | (f.after.mode === '100755' ? 0o111 : 0);
      chmodSync(temp, w.state ? mode : mode & ~process.umask());
      if (!equal(working(checkout, f.path, hashLength).state, f.before)) throw conflict([f.path]);
      renameSync(temp, path);
    } finally { rmSync(temp, { force: true }); }
  }
}

export async function restoreCheckoutBackups(repo: string, plan: CheckoutSync, authorize: (path: string) => void) {
  const root = plan.checkout;
  if (!root) throw new Error('checkout_changed');
  const check = async () => {
    authorize(root);
    if (await target(repo) !== root || identity(root) !== plan.identity ||
        (await git(repo, ['rev-parse', ref])).toString().trim() !== plan.commit) throw new Error('checkout_changed');
    await checkIdle(root);
  };
  await check();
  const restore = plan.files.filter(f => f.before && !equal(f.before, f.after))
    .map(f => ({ ...f, before: f.after, after: f.before }));
  for (const f of restore) {
    const w = working(root, f.path, plan.head.length).state;
    if ((!equal(w, f.before) && !equal(w, f.after)) || !equal(await indexEntry(root, f.path), f.target)) throw conflict([f.path]);
  }
  await writeFiles(repo, root, plan.head.length, restore, check);
}
