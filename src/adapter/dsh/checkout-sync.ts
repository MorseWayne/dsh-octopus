import { targetHead, targetRef } from './smart-merge-target.ts';
import { assertNoDirectPublication } from './opencode-native-worktree.ts';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { promisify } from 'node:util';
import type { CheckoutEntry, CheckoutSync, CheckoutSyncFile } from '../../core/local-agent-runs.ts';

const exec = promisify(execFile);
const limit = 16 * 1024 * 1024;
const indexRecordLimit = 1024 * 1024; // Bytes per ls-files record, excluding its NUL.
export interface SyncHooks {
  candidateEnv?: NodeJS.ProcessEnv;
  authorizeCheckout(path: string): void;
  record(plan: CheckoutSync): void;
  beforePublish?(): Promise<void>;
  onPublishStart?(): void;
}

const gitFlags = ['--literal-pathspecs', '-c', 'core.hooksPath=' + devNull, '-c', 'core.fsmonitor=false',
  '-c', 'core.splitIndex=false'];
function gitOptions(repo: string, index?: string, env = process.env) {
  return { cwd: repo, timeout: 20_000,
    env: { ...env, LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', ...(index && { GIT_INDEX_FILE: index }) } };
}

async function git(repo: string, args: string[],
  { input, index, env = process.env }: { input?: string; index?: string | undefined; env?: NodeJS.ProcessEnv | undefined } = {}) {
  const command = exec('git', [...gitFlags, ...args], { ...gitOptions(repo, index, env), encoding: 'buffer', maxBuffer: limit });
  command.child.stdin?.on('error', () => {}).end(input);
  return (await command).stdout;
}

function conflict(paths: string[]) { return new Error('checkout_conflict: ' + paths.join(', ')); }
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

async function checkIdle(repo: string, ref?: string) {
  assertNoDirectPublication(repo);
  await assertResolverGitConfig(repo);
  const [dir, branch] = await checkoutFields(repo, [
    ['--absolute-git-dir'], ...(ref ? [['--git-path', ref]] : []),
  ]);
  if (!dir) throw new Error('checkout_changed');
  if (branch && existsSync(branch + '.lock')) throw new Error('git_lock_busy');
  if (['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'].some(p => existsSync(join(dir, p))))
    throw new Error('git_operation_in_progress');
  if (!lstatSync(join(dir, 'index'), { throwIfNoEntry: false })?.isFile()) throw new Error('unsupported_index');
  if (existsSync(join(dir, 'index.lock'))) throw new Error('git_lock_busy');
}

export async function checkTargetAvailable(repo: string, name: string) {
  const ref = targetRef(name);
  const checkout = await target(repo, ref);
  if (checkout === repo) return checkIdle(repo, ref);
  if (checkout) await checkIdle(checkout);
  const refPath = (await git(repo, ['rev-parse', '--path-format=absolute', '--git-path', ref])).toString().trimEnd();
  if (existsSync(refPath + '.lock')) throw new Error('git_lock_busy');
}

// Both merge modes protect the entire path, including the index and ignored
// or untracked files. Never turn local edits into an implicit merge input.
export async function checkoutDelta(repo: string, head: string, commit: string, root: string, env?: NodeJS.ProcessEnv) {
  const raw = (await git(repo, ['diff', '--raw', '-z', '--no-abbrev', '--no-renames', head, commit], { env })).toString().split('\0');
  const indexFor = await indexEntries(root, raw.filter((_, i) => i % 2 === 1));
  const files: CheckoutSyncFile[] = [];
  const conflicts: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const path = raw[i+1]!;
    try {
      const [hm, cm, hb, cb] = raw[i]!.slice(1).split(' ');
      const before = entry(hm!, hb!, path), after = entry(cm!, cb!, path);
      if (!equal(indexFor(path), before) || !equal(working(root, path, head.length).state, before)) {
        throw conflict([path]);
      }
      files.push({ path, before, after, index: before, target: after, result: 'updated' });
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith('checkout_conflict:'))) throw error;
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
  await finishCheckoutSync(repo, plan, authorize, hooks?.authorizeCheckout, false, hooks?.beforePublish, hooks?.onPublishStart);
}

export async function finishCheckoutSync(repo: string, plan: CheckoutSync, authorize: (publishing?: boolean) => void,
  authorizeCheckout?: (path: string) => void, resume: boolean | 'published' = true,
  beforePublish?: () => Promise<void>, onPublishStart?: () => void) {
  const { checkout, head, commit, files, targetBranch = 'main' } = plan;
  const ref = targetRef(targetBranch);
  const current = await targetHead(repo, targetBranch);
  if (resume === 'published' && current !== commit) throw new Error('target_changed');
  const published = resume && current === commit;
  if (!published && current !== head) throw new Error(resume ? 'checkout_changed' : 'target_changed');
  if (!published) await beforePublish?.();
  if (await target(repo, ref) !== checkout || (checkout && identity(checkout) !== plan.identity)) throw new Error('checkout_changed');
  if (checkout) {
    authorizeCheckout?.(checkout);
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
    onPublishStart?.();
    try { await git(repo, ['update-ref', '--no-deref', ref, commit, head]); }
    catch (error) {
      if (String(error).includes('File exists')) throw new Error('git_lock_busy');
      if (await targetHead(repo, targetBranch) !== head) throw new Error('target_changed');
      throw error;
    }
  }
  if (!checkout) return;
  const ensureTarget = async () => {
    authorizeCheckout?.(checkout);
    assertNoDirectPublication(checkout);
    const [current, branch, indexPath] = await checkoutFields(checkout, [
      ['HEAD'], ['--symbolic-full-name', 'HEAD'], ['--git-path', 'index'],
    ]);
    if (identity(checkout) !== plan.identity || branch !== ref || current !== commit || !indexPath)
      throw new Error('checkout_changed');
    authorize();
    return indexPath;
  };
  const index = await ensureTarget();
  // Prepare the new index privately. Hold Git's real lock only for the
  // compare-and-swap so unrelated staging during preparation is preserved.
  // Retry briefly if an IDE or background `git status` refreshed the index stat cache mid-flight.
  const scratch = mkdtempSync(join(tmpdir(), 'octopus-index-'));
  try {
    let installed = false;
    for (let attempt = 0; attempt < 3 && !installed; attempt++) {
      const original = readFileSync(index);
      const next = join(scratch, `index-${attempt}`);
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
      let fd;
      try { fd = openSync(lock, 'wx', lstatSync(index).mode); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          if (attempt < 2) { await new Promise(r => setTimeout(r, 40 * (attempt + 1))); continue; }
          throw new Error('git_lock_busy');
        }
        throw error;
      }
      try {
        if (!readFileSync(index).equals(original)) {
          if (attempt < 2) continue;
          throw conflict(files.map(f => f.path));
        }
        writeFileSync(fd, readFileSync(next));
        renameSync(lock, index);
        installed = true;
      } finally {
        closeSync(fd);
        if (!installed) rmSync(lock, { force: true });
      }
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }

  await writeFiles(repo, checkout, head.length, files, ensureTarget);
  await ensureTarget();
  // Refresh may report the user's intentionally dirty paths (exit 1).
  try { await git(checkout, ['update-index', '--refresh', '--ignore-missing']); }
  catch (error) { if ((error as { code?: number }).code !== 1) throw error; }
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
    blobs.set(oid, out.subarray(nl + 1, nl + 1 + size));
    offset = nl + 1 + size + 1; // skip trailing LF
  }
  return blobs;
}

async function writeFiles(repo: string, checkout: string, hashLength: number, files: CheckoutSyncFile[], check: () => Promise<unknown>) {
  const neededOids = files.filter(f => f.after && !equal(f.before, f.after)).map(f => f.after!.blob);
  const blobs = await batchCatBlobs(repo, neededOids);
  await check();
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

/** Compatibility for receipts from the former dirty-file merge path. */
export async function restoreCheckoutBackups(repo: string, plan: CheckoutSync, authorize: (path: string) => void) {
  const root = plan.checkout;
  const name = plan.targetBranch ?? 'main';
  const ref = targetRef(name);
  if (!root) throw new Error('checkout_changed');
  const check = async () => {
    authorize(root);
    if (await target(repo, ref) !== root || identity(root) !== plan.identity ||
        await targetHead(repo, name) !== plan.commit) throw new Error('checkout_changed');
    await checkIdle(root);
  };
  await check();
  const restore = plan.files.filter(f => f.result === 'merged' && f.before && !equal(f.before, f.after))
    .map(f => ({ ...f, before: f.after, after: f.before }));
  const indexFor = await indexEntries(root, restore.map(f => f.path));
  for (const f of restore) {
    const w = working(root, f.path, plan.head.length).state;
    if ((!equal(w, f.before) && !equal(w, f.after)) || !equal(indexFor(f.path), f.target)) throw conflict([f.path]);
  }
  await writeFiles(repo, root, plan.head.length, restore, check);
}
