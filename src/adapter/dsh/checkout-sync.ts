import { targetHead, targetRef } from './smart-merge-target.ts';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { isMergeOid, type CheckoutEntry, type CheckoutSync, type CheckoutSyncFile } from '../../core/local-agent-runs.ts';

const exec = promisify(execFile);
const limit = 16 * 1024 * 1024;
const indexRecordLimit = 1024 * 1024; // Bytes per ls-files record, excluding its NUL.
export interface SyncHooks {
  candidateEnv?: NodeJS.ProcessEnv;
  authorizeCheckout(path: string): void;
  record(plan: CheckoutSync): void;
  beforePublish?(): Promise<void>;
  reauthorize?(): Promise<void>;
  onPublishStart?(): void;
}

const gitFlags = ['--literal-pathspecs', '-c', 'core.hooksPath=' + devNull, '-c', 'core.fsmonitor=false',
  '-c', 'core.splitIndex=false'];
function gitOptions(repo: string, index?: string, env = process.env) {
  return { cwd: repo, timeout: 20_000,
    env: { ...env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1', ...(index && { GIT_INDEX_FILE: index }) } };
}

async function git(repo: string, args: string[],
  { input, index, env = process.env }: { input?: string; index?: string | undefined; env?: NodeJS.ProcessEnv | undefined } = {}) {
  const command = exec('git', [...gitFlags, ...args], { ...gitOptions(repo, index, env), encoding: 'buffer', maxBuffer: limit });
  command.child.stdin?.on('error', () => {}).end(input);
  return (await command).stdout;
}

export class CheckoutConflict extends Error {
  readonly paths: string[];
  constructor(paths: string[]) {
    super('checkout_conflict: ' + paths.join(', '));
    this.paths = paths;
  }
}
function conflict(paths: string[]) { return new CheckoutConflict(paths); }
function equal(a: CheckoutEntry, b: CheckoutEntry) { return a?.blob === b?.blob && a?.mode === b?.mode; }
function entry(mode: string, blob: string, path: string): CheckoutEntry {
  if (mode === '000000') return null;
  if (mode === '160000') throw new Error('checkout_unsupported_submodule: ' + path);
  if (mode !== '100644' && mode !== '100755' && mode !== '120000') throw conflict([path]);
  return { mode, blob };
}

// Read each checkout's related paths and refs together. rev-parse has no
// NUL separator, so fall back to individual fields for paths with newlines.
export async function checkoutFields(cwd: string, fields: string[][]) {
  const read = async (args: string[]) =>
    (await exec('git', ['rev-parse', '--path-format=absolute', ...args], { cwd, timeout: 20_000 })).stdout.replace(/\r?\n$/, '');
  const lines = (await read(fields.flat())).split(/\r?\n/);
  const values = lines.length === fields.length ? lines : await Promise.all(fields.map(read));
  if (values.some(value => !value)) throw new Error('checkout_changed');
  return values;
}

async function target(repo: string, ref: string) {
  const listing = (await git(repo, ['worktree', 'list', '--porcelain', '-z'])).toString();
  const rows = listing.split('\0\0').filter(row => row.split('\0').includes('branch ' + ref));
  if (rows.length > 1) throw new Error('checkout_changed');
  return rows[0]?.split('\0')[0]!.slice('worktree '.length) ?? null;
}

export async function targetCheckout(repo: string, ref: string) {
  const checkout = await target(repo, ref);
  return { checkout, identity: checkout ? identity(checkout) : '' };
}

function identity(root: string) {
  if (realpathSync(root) !== root) throw new Error('checkout_changed');
  const stat = lstatSync(root, { bigint: true });
  return stat.dev + '/' + stat.ino;
}

function blobId(bytes: Buffer, hashLength: number) {
  return createHash(hashLength === 40 ? 'sha1' : 'sha256').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
}

function validatePath(path: string) {
  if (path.includes('\uFFFD') || /[\\]/.test(path) || path.split('/').some(p => !p || ['.', '..', '.git'].includes(p.toLowerCase())))
    throw conflict([path]);
}

function working(root: string, path: string, hashLength: number) {
  validatePath(path);
  const full = join(root, path);
  for (let dir = dirname(full); dir !== root; dir = dirname(dir)) {
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (st && (!st.isDirectory() || existsSync(join(dir, '.git')))) throw conflict([path]);
  }
  const st = lstatSync(full, { throwIfNoEntry: false });
  if (!st) return { state: null, permissions: 0o644 };
  if (st.isSymbolicLink()) {
    const linkBytes = Buffer.from(readlinkSync(full), 'utf8');
    return { state: entry('120000', blobId(linkBytes, hashLength), path), permissions: 0o777 };
  }
  if (!st.isFile() || st.size > limit) throw conflict([path]);
  const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > limit) throw conflict([path]);
    const bytes = readFileSync(fd);
    const blob = blobId(bytes, hashLength);
    return { state: entry(stat.mode & 0o100 ? '100755' : '100644', blob, path), permissions: stat.mode & 0o777 };
  } finally { closeSync(fd); }
}

// Even literal directory pathspecs recurse. Scan one index snapshot per
// validation so overlapping paths cannot produce duplicates across batches.
async function readIndex(repo: string, index: string | undefined, visit: (row: string) => void) {
  const child = spawn('git', [...gitFlags, 'ls-files', '-v', '--stage', '-z'], {
    ...gitOptions(repo, index), stdio: ['ignore', 'pipe', 'ignore'], killSignal: 'SIGKILL',
  });
  const closed = once(child, 'close');
  async function readRows() {
    const partial: Buffer[] = [];
    let partialBytes = 0;
    for await (const chunk of child.stdout) {
      // Decode only complete records. A chunk may split a UTF-8 character.
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(0, start);
        const bytes = partialBytes + (end < 0 ? chunk.length : end) - start;
        if (bytes > indexRecordLimit) throw new Error('unsupported_index: record too long');
        if (end < 0) {
          partial.push(chunk.subarray(start));
          partialBytes = bytes;
          break;
        }
        if (partial.length) {
          partial.push(chunk.subarray(start, end));
          visit(Buffer.concat(partial, bytes).toString());
          partial.length = 0;
          partialBytes = 0;
        } else visit(chunk.toString('utf8', start, end));
        start = end + 1;
      }
    }
    if (partial.length) throw new Error('unsupported_index');
  }
  try {
    const [[code, signal]] = await Promise.all([closed, readRows()]);
    if (code !== 0) throw new Error('git ls-files failed: ' + (signal ?? code));
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await closed.catch(() => {});
    }
  }
}

async function indexEntries(repo: string, paths: string[], index?: string) {
  const wanted = new Set(paths);
  const parents = new Set<string>();
  for (const path of paths) {
    validatePath(path);
    for (let dir = posix.dirname(path); dir !== '.'; dir = posix.dirname(dir)) parents.add(dir);
  }
  const entries = new Map<string, CheckoutEntry>();
  if (wanted.size) await readIndex(repo, index, row => {
    const tab = row.indexOf('\t');
    if (tab <= 0 || tab === row.length - 1 || row[tab + 1] === '/') throw new Error('unsupported_index');
    const path = row.slice(tab + 1);
    // Check framing without applying the target's flag and stage policy to siblings.
    if (!/^[A-Za-z?] [0-7]{6} [a-f0-9]{40}(?:[a-f0-9]{24})? [0-3]\t/.test(row)) {
      if (wanted.has(path)) throw conflict([path]);
      throw new Error('unsupported_index');
    }
    // Neither a staged parent nor a staged descendant can be overwritten.
    if (parents.has(path)) throw conflict([path]);
    for (let slash = path.indexOf('/'); slash >= 0; slash = path.indexOf('/', slash + 1)) {
      const dir = path.slice(0, slash);
      if (wanted.has(dir)) throw conflict([dir]);
      if (!parents.has(dir)) return;
    }
    if (!wanted.has(path)) return;
    const m = /^H (100644|100755|120000|160000) ([a-f0-9]{40}|[a-f0-9]{64}) 0$/.exec(row.slice(0, tab));
    if (!m || entries.has(path)) throw conflict([path]);
    entries.set(path, entry(m[1]!, m[2]!, path));
  });
  return (path: string) => entries.get(path) ?? null;
}

export async function assertResolverGitConfig(cwd: string) {
  const executable = '^(diff\\.external|diff\\..*\\.(command|textconv)|merge\\..*\\.driver|filter\\..*\\.(clean|smudge|process)|core\\.fsmonitor)$';
  try { await exec('git', ['config', '--name-only', '--get-regexp', executable], { cwd, timeout: 20_000 }); }
  catch (err) { if ((err as { code?: number }).code === 1) return; throw err; }
  throw new Error('resolution_requires_builtin_git');
}

async function checkIdle(repo: string, ref?: string, preparedHead = false) {
  await assertResolverGitConfig(repo);
  const [dir, branch] = await checkoutFields(repo, [
    ['--absolute-git-dir'], ...(ref ? [['--git-path', ref]] : []),
  ]);
  if (!dir) throw new Error('checkout_changed');
  if (branch && existsSync(branch + '.lock')) throw new Error('git_lock_busy');
  if (['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'].some(p => existsSync(join(dir, p))))
    throw new Error('git_operation_in_progress');
  if (!lstatSync(join(dir, 'index'), { throwIfNoEntry: false })?.isFile()) throw new Error('unsupported_index');
  // Preparing a transaction for this checkout's current branch also locks
  // HEAD. Before prepare the ordinary check still rejects an existing lock.
  if (['index.lock', 'locked', ...(preparedHead ? [] : ['HEAD.lock'])].some(file => existsSync(join(dir, file)))) throw new Error('git_lock_busy');
}

export async function checkTargetAvailable(repo: string, name: string) {
  const ref = targetRef(name);
  const checkout = await target(repo, ref);
  if (checkout) await checkCheckout(repo, checkout, ref, await targetHead(repo, name));
  if (checkout === repo) return checkIdle(repo, ref);
  if (checkout) await checkIdle(checkout);
  const refPath = (await git(repo, ['rev-parse', '--path-format=absolute', '--git-path', ref])).toString().trimEnd();
  if (existsSync(refPath + '.lock')) throw new Error('git_lock_busy');
}

async function expectedFiles(repo: string, head: string, commit: string, env?: NodeJS.ProcessEnv) {
  if (!isMergeOid(head) || !isMergeOid(commit)) throw new Error('invalid_journal');
  const raw = (await git(repo, ['diff', '--raw', '-z', '--no-abbrev', '--no-renames', '--no-ext-diff', '--no-textconv', head, commit], { env })).toString().split('\0');
  const files: CheckoutSyncFile[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const path = raw[i+1]!;
    validatePath(path);
    const [hm, cm, hb, cb] = raw[i]!.slice(1).split(' ');
    const before = entry(hm!, hb!, path), after = entry(cm!, cb!, path);
    files.push({ path, before, after, index: before, target: after, result: 'updated' });
  }
  return files;
}

// A backup is content addressed, never a ref name supplied by the receipt.
export function checkoutBackup(plan: CheckoutSync) {
  const retained = new Set<string>();
  for (const { before, after } of plan.files) {
    if (before && !equal(before, after)) {
      retained.add(before.blob);
      if (after) retained.add(after.blob);
    }
  }
  if (!retained.size) return;
  if (!isMergeOid(plan.head) || [...retained].some(oid => !isMergeOid(oid) || oid.length !== plan.head.length))
    throw new Error('invalid_journal');
  const bytes = Buffer.concat([...retained].sort().flatMap(oid =>
    [Buffer.from('100644 ' + oid + '\0'), Buffer.from(oid, 'hex')]));
  const tree = createHash(plan.head.length === 40 ? 'sha1' : 'sha256')
    .update('tree ' + bytes.length + '\0').update(bytes).digest('hex');
  return { bytes, tree, ref: 'refs/octopus/checkout-backups/' + tree };
}

// 382739a kept the dirty preimage and synthesized output in a content-
// addressed tree. Reconstruct the exact tree without writing Git objects.
// The tree proves retention, while replaying each merge binds it to its path.
async function verifyLegacyDelta(repo: string, plan: CheckoutSync, expected: CheckoutSyncFile[]) {
  const merges: { base: string; local: string; target: string; result: string }[] = [];
  const reject = () => { throw new Error('legacy_backup_unverified'); };
  if (!plan.checkout || plan.files.length !== expected.length) return reject();
  const regular = (e: CheckoutEntry) => e && ['100644', '100755'].includes(e.mode) &&
    isMergeOid(e.blob) && e.blob.length === plan.head.length;
  for (const [i, file] of plan.files.entries()) {
    const delta = expected[i]!;
    const { before, after, target, index } = file;
    if (file.path !== delta.path || !isDeepStrictEqual(target, delta.target)) return reject();
    if (!isDeepStrictEqual(file, delta)) {
      if (file.result === 'contained' && target === null && before === null && after === null &&
          (index === null || isDeepStrictEqual(index, delta.index))) continue;
      if (!before || !after || !target || !regular(before) || !regular(after) || !regular(target) ||
          (!isDeepStrictEqual(index, delta.index) && !isDeepStrictEqual(index, before)) ||
          file.result !== (equal(before, after) ? 'contained' : 'merged')) return reject();
      if (equal(before, target)) {
        if (!equal(before, after)) return reject();
      } else {
        const base = delta.before;
        if (!base || equal(before, base) || !regular(base) || after.mode !== (before.mode === base.mode ? target.mode : before.mode))
          return reject();
        // A mode change can erase evidence of the original working mode.
        if (base.mode !== target.mode && !equal(index, before)) return reject();
        if (base.blob === target.blob || before.blob === target.blob) {
          if (before.blob !== after.blob) return reject();
        } else {
          merges.push({ base: base.blob, local: before.blob, target: target.blob, result: after.blob });
        }
      }
    }
  }
  try {
    const backup = checkoutBackup(plan);
    if (backup) {
      const { bytes, tree, ref } = backup;
      const evidence = await git(repo, ['for-each-ref', '--format=%(refname) %(objectname) %(objecttype) %(symref)', ref]);
      if (evidence.toString().trim() !== ref + ' ' + tree + ' tree' ||
          !(await git(repo, ['cat-file', 'tree', tree])).equals(bytes)) return reject();
    }
    if (!merges.length) return;
    const scratch = mkdtempSync(join(tmpdir(), 'octopus-legacy-sync-'));
    try {
      const names = ['work', 'base', 'candidate'].map(n => join(scratch, n));
      for (const m of merges) {
        const ids = [m.local, m.base, m.target, m.result];
        const blobs = await batchCatBlobs(repo, ids);
        names.forEach((path, i) => writeFileSync(path, blobs.get(ids[i]!)!));
        const merged = await git(scratch, ['merge-file', '--stdout', ...names]);
        if (!merged.equals(blobs.get(m.result)!)) return reject();
      }
    } finally { rmSync(scratch, { recursive: true, force: true }); }
  } catch { return reject(); }
}

// A later tip must retain both the publication and every tree entry it changed.
// Compare literal NUL-separated bytes, including deletions, renames and mode changes.
export async function assertPublishedTarget(repo: string, commit: string, tip: string) {
  if (!isMergeOid(commit) || !isMergeOid(tip)) throw new Error('target_changed');
  if (tip === commit) return;
  try {
    await git(repo, ['merge-base', '--is-ancestor', commit, tip]);
    const paths = async (from: string, to: string) =>
      (await git(repo, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=none',
        '--name-only', '-z', from, to])).toString('latin1').split('\0');
    const touched = await paths(commit + '^', commit);
    const changed = new Set(await paths(commit, tip));
    if (touched.some(path => path && changed.has(path))) throw new Error();
  } catch { throw new Error('target_changed'); }
}

// Recovery must never trust journal paths or blob IDs in isolation. Only
// retention cleanup can opt into a descendant of the original publication.
export async function verifyPublishedPlan(repo: string, plan: CheckoutSync, legacy = false, allowDescendant = false) {
  const { head, commit, checkout, files, targetBranch = 'main' } = plan;
  const tip = await targetHead(repo, targetBranch);
  if (!isMergeOid(head) || !isMergeOid(commit) || (!allowDescendant && tip !== commit) ||
      (await git(repo, ['rev-parse', commit + '^'])).toString().trim() !== head)
    throw new Error('target_changed');
  if (allowDescendant) await assertPublishedTarget(repo, commit, tip);
  const expected = await expectedFiles(repo, head, commit);
  if (!expected.length || !Array.isArray(files)) throw new Error('invalid_journal');
  if (!isDeepStrictEqual(files, checkout ? expected : [])) {
    if (!legacy || !files.some(f => f?.result === 'merged' || f?.result === 'contained')) throw new Error('invalid_journal');
    await verifyLegacyDelta(repo, plan, expected);
  }
  return tip;
}

async function checkCheckout(repo: string, checkout: string, ref: string, head: string) {
  const [common] = await checkoutFields(repo, [['--git-common-dir']]);
  const [root, gitDir, oid, branch] = await checkoutFields(checkout, [
    ['--show-toplevel'], ['--git-common-dir'], ['HEAD'], ['--symbolic-full-name', 'HEAD'],
  ]);
  if (root !== checkout || common !== gitDir || branch !== ref || oid !== head) throw new Error('checkout_changed');
}

// Never turn user edits into an implicit merge input.
export async function checkoutDelta(repo: string, head: string, commit: string, root: string, env?: NodeJS.ProcessEnv) {
  const files = await expectedFiles(repo, head, commit, env);
  const indexFor = await indexEntries(root, files.map(f => f.path));
  const conflicts: string[] = [];
  for (const { path, before } of files) {
    try {
      if (!equal(indexFor(path), before) || !equal(working(root, path, head.length).state, before)) conflicts.push(path);
    } catch (error) {
      if (!(error instanceof CheckoutConflict)) throw error;
      conflicts.push(path);
    }
  }
  if (conflicts.length) throw conflict(conflicts);
  return files;
}

export async function advanceTarget(repo: string, name: string, head: string, commit: string, authorize: (publishing?: boolean) => void, hooks?: SyncHooks) {
  authorize();
  const ref = targetRef(name);
  const plan: CheckoutSync = { targetBranch: name, head, commit, ...await targetCheckout(repo, ref), files: [] };
  const { checkout } = plan;
  if (checkout) {
    hooks?.authorizeCheckout(checkout);
    await checkIdle(checkout);
    plan.files = await checkoutDelta(repo, head, commit, checkout, hooks?.candidateEnv);
  }
  if (await targetHead(repo, name) !== head) throw new Error('target_changed');
  authorize();
  hooks?.record(plan);
  await finishCheckoutSync(repo, plan, authorize, hooks?.authorizeCheckout, false, hooks?.beforePublish, hooks?.onPublishStart, hooks?.reauthorize);
}

// Git cannot update a prepared transaction until it receives the commit command.
// Only crossing this boundary makes publication uncertain on a lost response.
async function publishRef(repo: string, ref: string, head: string, commit: string,
  beforeCommit: () => Promise<void>, onStart?: () => void) {
  if (!isMergeOid(head) || !isMergeOid(commit)) throw new Error('invalid_journal');
  const transaction = exec('git', [...gitFlags, 'update-ref', '--stdin'], gitOptions(repo));
  const ended = transaction.then(() => undefined, (error: Error) => error);
  const input = transaction.child.stdin!;
  input.on('error', () => {});
  const replies = createInterface({ input: transaction.child.stdout! });
  try {
    input.write('start\noption no-deref\nupdate ' + ref + ' ' + commit + ' ' + head + '\nprepare\n');
    for await (const line of replies) {
      if (line !== 'prepare: ok') continue;
      await beforeCommit();
      if (transaction.child.exitCode !== null || transaction.child.signalCode !== null || !input.writable)
        throw new Error('ref_prepare_failed');
      onStart?.();
      input.end('commit\n');
      await transaction;
      return;
    }
    const failure = await ended;
    if (/File exists|Unable to create .*\.lock/.test(String(failure))) throw new Error('git_lock_busy');
    if (await targetHead(repo, ref.slice('refs/heads/'.length)) !== head) throw new Error('target_changed');
    throw new Error('ref_prepare_failed');
  } finally {
    if (!input.writableEnded) input.end('abort\n');
    replies.close();
    await ended;
  }
}

export async function finishCheckoutSync(repo: string, plan: CheckoutSync, authorize: (publishing?: boolean) => void,
  authorizeCheckout?: (path: string) => void, resume: false | 'published' | 'legacy' = 'published',
  beforePublish?: () => Promise<void>, onPublishStart?: () => void, reauthorize?: () => Promise<void>) {
  const { checkout, head, commit, files, targetBranch = 'main' } = plan;
  const ref = targetRef(targetBranch);
  const current = await targetHead(repo, targetBranch);
  const published = resume !== false;
  if (published) await verifyPublishedPlan(repo, plan, resume === 'legacy');
  if (current !== (published ? commit : head)) throw new Error('target_changed');
  if (!published) {
    // Establish that every blob can be read within the sync limits before CAS.
    if (checkout) await batchCatBlobs(repo, files.flatMap(f => f.after ? [f.after.blob] : []));
    await beforePublish?.();
  }
  if (await target(repo, ref) !== checkout || (checkout && identity(checkout) !== plan.identity)) throw new Error('checkout_changed');
  if (checkout) {
    authorizeCheckout?.(checkout);
    await checkCheckout(repo, checkout, ref, current);
    await checkIdle(checkout);
    const indexFor = await indexEntries(checkout, files.map(f => f.path));
    for (const f of files) {
      const w = working(checkout, f.path, head.length).state;
      const i = indexFor(f.path);
      if ((!equal(w, f.before) && !(published && equal(w, f.after))) ||
          (!equal(i, f.index) && !(published && equal(i, f.target)))) throw conflict([f.path]);
    }
  }
  if (await targetHead(repo, targetBranch) !== (published ? commit : head)) throw new Error('target_changed');
  authorize(!published);
  if (!published) {
    await publishRef(repo, ref, head, commit, async () => {
      if (await target(repo, ref) !== checkout || (checkout && identity(checkout) !== plan.identity))
        throw new Error('checkout_changed');
      if (checkout) {
        authorizeCheckout?.(checkout);
        await checkIdle(checkout, undefined, checkout === repo);
        await checkoutDelta(repo, head, commit, checkout);
      }
      await reauthorize?.();
      if (checkout) authorizeCheckout?.(checkout);
      authorize();
    }, onPublishStart);
  }
  await reauthorize?.();
  if (await targetHead(repo, targetBranch) !== commit) throw new Error('target_changed');
  authorize();
  if (await target(repo, ref) !== checkout) throw new Error('checkout_changed');
  if (!checkout) return;
  await checkCheckout(repo, checkout, ref, commit);
  const guard = () => {
    authorize();
    authorizeCheckout?.(checkout);
    if (identity(checkout) !== plan.identity) throw new Error('checkout_changed');
  };
  const ensureTarget = async () => {
    const [current, branch, indexPath] = await checkoutFields(checkout, [
      ['HEAD'], ['--symbolic-full-name', 'HEAD'], ['--git-path', 'index'],
    ]);
    // Reopen every offline member after Git's asynchronous probes. A grant
    // for the repository does not cover a separate linked checkout.
    await reauthorize?.();
    if (branch !== ref || current !== commit || !indexPath) throw new Error('checkout_changed');
    guard();
    return indexPath;
  };
  const index = await ensureTarget();
  // Prepare the new index privately. Hold Git's real lock only for the
  // compare-and-swap so unrelated staging during preparation is preserved.
  const scratch = mkdtempSync(join(tmpdir(), 'octopus-index-'));
  try {
    let installed = false;
    const original = readFileSync(index);
    const next = join(scratch, 'index');
    writeFileSync(next, original);
    const indexFor = await indexEntries(checkout, files.map(f => f.path), next);
    for (const f of files) {
      const i = indexFor(f.path);
      if (!equal(i, f.index) && !equal(i, f.target)) throw conflict([f.path]);
    }
    const records = files.map(f => (f.target ? f.target.mode + ' ' + f.target.blob : '0 ' + '0'.repeat(head.length)) + '\t' + f.path + '\0');
    await git(checkout, ['update-index', '-z', '--index-info'], { input: records.join(''), index: next });
    if (await ensureTarget() !== index) throw new Error('checkout_changed');
    const lock = index + '.lock';
    guard();
    let fd;
    try { fd = openSync(lock, 'wx', lstatSync(index).mode); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error('git_lock_busy');
      }
      throw error;
    }
    try {
      if (!readFileSync(index).equals(original)) {
        throw conflict(files.map(f => f.path));
      }
      writeFileSync(fd, readFileSync(next));
      guard();
      renameSync(lock, index);
      installed = true;
    } finally {
      closeSync(fd);
      if (!installed) rmSync(lock, { force: true });
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }

  const checkIndex = async () => {
    if (await ensureTarget() !== index) throw new Error('checkout_changed');
  };
  await writeFiles(repo, checkout, head.length, files, checkIndex, guard);
  await checkIndex();
  guard();
  // Refresh may report the user's intentionally dirty paths (exit 1).
  try { await git(checkout, ['update-index', '--refresh', '--ignore-missing']); }
  catch (error) { if ((error as { code?: number }).code !== 1) throw error; }
  await checkIndex();
  const synced = await indexEntries(checkout, files.map(f => f.path));
  for (const f of files) {
    if (!equal(synced(f.path), f.target) || !equal(working(checkout, f.path, head.length).state, f.after))
      throw conflict([f.path]);
  }
}

async function batchCatBlobs(repo: string, oids: string[]): Promise<Map<string, Buffer>> {
  const unique = [...new Set(oids)];
  const blobs = new Map<string, Buffer>();
  if (!unique.length) return blobs;
  const out = await git(repo, ['cat-file', '--batch'], { input: unique.join('\n') + '\n' });
  let offset = 0;
  for (const oid of unique) {
    const nl = out.indexOf(10, offset);
    if (nl < 0) throw new Error('checkout_changed');
    const header = out.subarray(offset, nl).toString('utf8');
    const parts = header.split(' ');
    if (parts[1] !== 'blob' || !parts[2]) throw new Error('checkout_changed');
    const size = Number(parts[2]);
    if (!Number.isSafeInteger(size) || size < 0 || nl + 1 + size > out.length) throw new Error('checkout_changed');
    const bytes = out.subarray(nl + 1, nl + 1 + size);
    if (parts[0] !== oid || blobId(bytes, oid.length) !== oid) throw new Error('checkout_changed');
    blobs.set(oid, bytes);
    offset = nl + 1 + size + 1; // skip trailing LF
  }
  return blobs;
}

async function writeFiles(repo: string, checkout: string, hashLength: number, files: CheckoutSyncFile[],
  check: () => Promise<void>, guard: () => void) {
  const neededOids = files.filter(f => f.after && !equal(f.before, f.after)).map(f => f.after!.blob);
  const blobs = await batchCatBlobs(repo, neededOids);
  await check();
  // No asynchronous gap from this guard through the synchronous file writes.
  guard();
  for (const f of files) {
    const bytes = f.after && !equal(f.before, f.after) ? blobs.get(f.after.blob) ?? null : null;
    const w = working(checkout, f.path, hashLength);
    if (equal(w.state, f.after)) continue;
    if (!equal(w.state, f.before)) throw conflict([f.path]);
    const path = join(checkout, f.path);
    if (!f.after) { unlinkSync(path); continue; }
    if (!bytes) throw conflict([f.path]);
    mkdirSync(dirname(path), { recursive: true });
    const temp = join(dirname(path), '.octopus-sync-' + randomUUID());
    try {
      if (f.after.mode === '120000') {
        symlinkSync(bytes.toString('utf8'), temp);
      } else {
        const mode = f.after.mode === w.state?.mode ? w.permissions :
          (w.permissions & ~0o111) | (f.after.mode === '100755' ? 0o111 : 0);
        writeFileSync(temp, bytes, { flag: 'wx', mode: w.state ? 0o600 : (f.after.mode === '100755' ? 0o755 : 0o644) });
        if (w.state) chmodSync(temp, mode);
      }
      if (!equal(working(checkout, f.path, hashLength).state, f.before)) throw conflict([f.path]);
      renameSync(temp, path);
    } finally { rmSync(temp, { force: true }); }
  }
}

export async function verifyRevertParent(repo: string, original: string, revert: string) {
  if (!isMergeOid(original) || !isMergeOid(revert) || original === revert) throw new Error('invalid_journal');
  try { await git(repo, ['merge-base', '--is-ancestor', original, revert + '^']); }
  catch { throw new Error('invalid_journal'); }
}

// Old commit-only journals have no checkout identity or preimages. They can
// attest a completed sync, but can never authorize us to write any files.
export async function verifyCommitOnly(repo: string, name: string, commit: string, authorize: (path: string) => void) {
  if (!isMergeOid(commit) || await targetHead(repo, name) !== commit) throw new Error('publication_unconfirmed');
  const ref = targetRef(name);
  const { checkout, identity: initial } = await targetCheckout(repo, ref);
  if (!checkout) return;
  authorize(checkout);
  await checkIdle(checkout);
  await checkCheckout(repo, checkout, ref, commit);
  const head = (await git(repo, ['rev-parse', commit + '^'])).toString().trim();
  const files = await expectedFiles(repo, head, commit);
  const index = await indexEntries(checkout, files.map(f => f.path));
  for (const f of files) {
    if (!equal(index(f.path), f.target) || !equal(working(checkout, f.path, head.length).state, f.after))
      throw conflict([f.path]);
  }
  authorize(checkout);
  if (await target(repo, ref) !== checkout || identity(checkout) !== initial) throw new Error('checkout_changed');
}

/** Compatibility for receipts from the former dirty-file merge path. */
export async function restoreCheckoutBackups(repo: string, plan: CheckoutSync,
  authorize: (path: string) => Promise<void>, guard: (path: string) => void) {
  const root = plan.checkout;
  const name = plan.targetBranch ?? 'main';
  const ref = targetRef(name);
  if (!root || !isMergeOid(plan.head) || !isMergeOid(plan.commit)) throw new Error('invalid_journal');
  await verifyPublishedPlan(repo, plan, true);
  const check = async () => {
    if (await target(repo, ref) !== root || identity(root) !== plan.identity ||
        await targetHead(repo, name) !== plan.commit) throw new Error('checkout_changed');
    await checkIdle(root);
    await checkCheckout(repo, root, ref, plan.commit);
    await authorize(root);
    if (identity(root) !== plan.identity) throw new Error('checkout_changed');
  };
  await check();
  const restore = plan.files.filter(f => f.result === 'merged' && f.before && !equal(f.before, f.after))
    .map(f => ({ ...f, before: f.after, after: f.before }));
  if (!restore.length) throw new Error('invalid_journal');
  const indexFor = await indexEntries(root, restore.map(f => f.path));
  for (const f of restore) {
    const w = working(root, f.path, plan.head.length).state;
    if ((!equal(w, f.before) && !equal(w, f.after)) || !equal(indexFor(f.path), f.target)) throw conflict([f.path]);
  }
  await writeFiles(repo, root, plan.head.length, restore, check, () => guard(root));
  await check();
  for (const f of restore) if (!equal(working(root, f.path, plan.head.length).state, f.after)) throw conflict([f.path]);
}
