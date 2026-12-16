import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, constants, fstatSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync, type BigIntStats } from 'node:fs';
import { dirname, join } from 'node:path';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import { sessionLease } from '../engines/opencode/session-state.ts';
import { assertNativeMount, assertNoDirectPublication, directPublicationJournal, materializeNativeFiles, mountId, nativeExcludedName, nativeInventory,
  withNativeParent, type NativeFile } from './opencode-native-worktree.ts';
import { checkNativeRepository, runNativeGit } from './local-agent-worktree.ts';

const maxEntries = 4096;
const maxBytes = 64 * 1024 * 1024;
const maxFile = 8 * 1024 * 1024;
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const operationMarkers = ['MERGE_HEAD', 'MERGE_MSG', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD',
  'AUTO_MERGE', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START', 'index.lock', 'HEAD.lock',
  'packed-refs.lock', 'config.lock', 'info/sparse-checkout'] as const;
const exec = promisify(execFile);
const utf8 = new TextDecoder('utf-8', { fatal: true });
type File = NativeFile & { stat: BigIntStats };
type Entry = { path: string; before?: File; after: NativeFile; moved?: string; placed?: BigIntStats };

function refuse(reason: string): never {
  throw new PreparationRefused('OpenCode direct write refused: ' + reason);
}

function stat(path: string) {
  return lstatSync(path, { bigint: true, throwIfNoEntry: false });
}

function stamp(st: BigIntStats, ctime = true) {
  return [st.dev, st.ino, st.mode, st.uid, st.gid, st.nlink, st.size, st.mtimeNs, ...(ctime ? [st.ctimeNs] : [])].join('/');
}

function directoryStamp(path: string) {
  const st = stat(path);
  if (!st?.isDirectory() || realpathSync.native(path) !== path || st.uid !== BigInt(process.getuid!()) || (st.mode & 0o022n))
    refuse('directory was replaced or has unsupported permissions');
  assertNativeMount(path, true);
  return [st.dev, st.ino, st.mode, st.uid, st.gid].join('/');
}

function metadata(path: string) {
  const st = stat(path);
  if (!st) return '';
  if (!st.isFile() || st.nlink !== 1n) refuse('linked or unsupported repository metadata');
  assertNativeMount(path, false);
  return stamp(st);
}

function safePath(path: string) {
  const parts = path.split('/');
  return parts.length <= 12 && parts.every(part => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/.test(part) &&
    !nativeExcludedName(part) &&
    !/(?:^|[_.-])(?:env|config|settings|credentials?|secrets?|tokens?|passwords?|keys?|private|auth)(?:$|[_.-])/i.test(part)) &&
    /\.(?:[cm]?[jt]sx?|py|rs|go|md|txt|java|c|h|cpp|hpp)$/i.test(path);
}

function safeNew(path: string) {
  return /^(?:src|test|tests|docs)\//.test(path) && !/\.(?:d\.ts|test\.snap)$/i.test(path);
}

function safeText(bytes: Buffer) {
  if (bytes.includes(0)) return false;
  try {
    return !/-----BEGIN [^-]*PRIVATE KEY|(?:password|api[_-]?key|secret|token)\s*[:=]\s*['"]?[^\s'"]{6}|\b(?:sk-|ghp_|AKIA)[a-z0-9_-]{12,}/i.test(utf8.decode(bytes));
  } catch { return false; }
}

function fileAt(path: string, mount?: string): File | undefined {
  const previous = stat(path);
  if (!previous) return undefined;
  if (!previous.isFile() || previous.nlink !== 1n ||
      previous.uid !== BigInt(process.getuid!()) || previous.gid !== BigInt(process.getgid!()) ||
      ![0o644n, 0o600n, 0o755n, 0o700n].includes(previous.mode & 0o7777n))
    refuse('linked, special or unsupported file permissions');
  if (previous.size > BigInt(maxFile)) refuse('file size limit exceeded');
  const fd = openSync(path, flags);
  try {
    const initial = fstatSync(fd, { bigint: true });
    if (stamp(initial) !== stamp(previous) || (mount && mountId(fd) !== mount)) refuse('file changed or crossed a mount');
    const bytes = Buffer.alloc(Number(initial.size));
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) refuse('file changed while reading');
      offset += n;
    }
    if (stamp(fstatSync(fd, { bigint: true })) !== stamp(initial)) refuse('file changed while reading');
    return { stat: initial, bytes, mode: Number(initial.mode & 0o777n) };
  } finally { closeSync(fd); }
}

function workingFile(repo: string, path: string) {
  try { return withNativeParent(repo, path, false, [], fileAt); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    if (code === 'ELOOP' || code === 'ENOTDIR') refuse('linked or replaced parent directory');
    throw error;
  }
}

function dotGit(repo: string) {
  const admin = join(repo, '.git');
  if (operationMarkers.some(path => stat(join(admin, path)))) refuse('a Git operation or lock is active');
  const headPath = join(admin, 'HEAD');
  if (!metadata(headPath) || stat(headPath)!.size > 4096n) refuse('unsupported HEAD');
  const bytes = fileAt(headPath)?.bytes ?? refuse('unsupported HEAD');
  const head = /^ref: (refs\/heads\/[A-Za-z0-9_.\/-]+)\n?$/.exec(bytes.toString('utf8'))?.[1];
  if (!head || head.split('/').some(part => !part || part === '.' || part === '..') || stat(join(admin, head + '.lock')))
    refuse('detached HEAD or active branch lock');
  const index = metadata(join(admin, 'index'));
  if (!index) refuse('missing Git index');
  return [directoryStamp(repo), directoryStamp(admin), head, index,
    ...['objects', 'refs'].map(path => directoryStamp(join(admin, path))),
    stat(join(admin, 'info')) ? directoryStamp(join(admin, 'info')) : '',
    ...['HEAD', 'config', head, 'packed-refs', 'info/exclude', 'info/attributes'].map(name => metadata(join(admin, name)))].join(':');
}

function pathGeneration(repo: string, rel: string, rules = true) {
  let path = repo;
  const chain = [];
  for (const part of [undefined, ...rel.split('/').slice(0, -1)]) {
    if (part) path = join(path, part);
    chain.push(directoryStamp(path));
    if (rules) chain.push(metadata(join(path, '.gitignore')), metadata(join(path, '.gitattributes')));
  }
  return chain.join(':');
}

async function ignored(repo: string, paths: string[]) {
  // -z requires --stdin in check-ignore. The accepted path grammar has no
  // whitespace or quoting characters, so line output is unambiguous.
  const skipped = new Set<string>();
  for (let offset = 0; offset < paths.length; offset += 64) {
    try {
      const { stdout } = await runNativeGit(repo, ['check-ignore', '--no-index', '--', ...paths.slice(offset, offset + 64)]);
      stdout.trimEnd().split('\n').forEach(path => skipped.add(path));
    } catch (error) {
      if ((error as { code?: number }).code !== 1) throw error;
    }
  }
  return skipped;
}

async function checkExtendedPermissions(paths: Iterable<string>, signal: AbortSignal) {
  const entries = [...new Set(paths)];
  if (!entries.length) return;
  signal.throwIfAborted();
  try {
    // Replacement cannot safely preserve unknown ACLs, labels or other xattrs.
    // Inspect all paths in a single Python invocation via stdin instead of spawning per 64 paths.
    const child = exec('/usr/bin/python3', ['-I', '-S', '-B', '-c',
      'import os, sys; paths = [p for p in sys.stdin.read().split("\\0") if p]; sys.exit(any(os.listxattr(p, follow_symlinks=False) for p in paths))'],
      { env: {}, cwd: '/', timeout: 10000, maxBuffer: 4096, signal });
    child.child.stdin?.on('error', () => {}).end(entries.join('\0'));
    await child;
  } catch {
    signal.throwIfAborted();
    refuse('extended permissions or attributes are present, or the system metadata check is unavailable');
  }
}

const outputHash = (file: NativeFile) => createHash('sha256').update(String(file.mode) + '\0').update(file.bytes).digest('hex');

async function candidates(repo: string, signal: AbortSignal, previous: readonly [string,string][]) {
  const [head, index] = await Promise.all([
    runNativeGit(repo, ['ls-tree', '-r', '-z', 'HEAD']),
    runNativeGit(repo, ['ls-files', '--stage', '-z']),
  ]);
  const selected = new Map<string, File>();
  const indexed = new Map<string, string>();
  const tracked = new Set<string>();
  for (const row of index.stdout.split('\0').filter(Boolean)) {
    const split = /^(\d{6}) ([0-9a-f]{40}) ([0-3])\t([\s\S]+)$/.exec(row);
    if (!split || split[3] !== '0') refuse('index entries are unmerged or unsupported');
    indexed.set(split[4]!, split[1] + ' ' + split[2]);
    tracked.add(split[4]!);
  }
  const rows = head.stdout.split('\0').filter(Boolean).map(row => {
    const split = /^(\d{6}) (?:blob|commit) ([a-f0-9]{40})\t([\s\S]+)$/.exec(row);
    if (!split) refuse('unsupported Git tree');
    const [, mode, sha, path] = split;
    tracked.add(path!);
    return { mode, sha: sha!, path: path! };
  });
  if (tracked.size > maxEntries) refuse('tracked path limit exceeded');
  const scoped = rows.filter(row => safePath(row.path));
  const hidden = await ignored(repo, scoped.map(row => row.path));
  const scopes = new Map<string, string>();
  let size = 0;
  for (const { mode, sha, path } of scoped) {
    signal.throwIfAborted();
    if (hidden.has(path) || indexed.get(path) !== mode + ' ' + sha) continue;
    if (mode !== '100644' && mode !== '100755') refuse('linked or unsupported tracked path');
    const file = workingFile(repo, path);
    if (!file || Boolean(file.mode & 0o111) !== (mode === '100755')) continue;
    const blob = createHash('sha1').update('blob ' + file.bytes.length + '\0').update(file.bytes).digest('hex');
    if (blob !== sha || !safeText(file.bytes)) continue;
    if ((size += file.bytes.length) > maxBytes) refuse('snapshot size limit exceeded');
    scopes.set(path, pathGeneration(repo, path));
    selected.set(path, file);
  }
  // Re-open only this run's own unchanged outputs. All other uncommitted
  // paths remain outside the copy, including staged files and ignored files.
  if (previous.length) {
    const names = previous.map(([path]) => path);
    if (!names.every(safePath) || (await ignored(repo, names)).size) refuse('previous output outside scope');
    const head = new Map(scoped.map(row => [row.path, row.mode + ' ' + row.sha]));
    for (const [path, expected] of previous) {
      const file = workingFile(repo, path);
      if (!file || indexed.get(path) !== head.get(path) || !safeText(file.bytes) || outputHash(file) !== expected ||
          (!tracked.has(path) && !safeNew(path))) refuse('previous output changed: ' + path);
      if (!selected.has(path)) {
        if ((size += file.bytes.length) > maxBytes || selected.size >= maxEntries) refuse('snapshot size limit exceeded');
        scopes.set(path, pathGeneration(repo, path));
        selected.set(path, file);
      }
    }
  }
  if (!selected.size) refuse('no eligible clean tracked text files');
  return { selected, scopes, tracked };
}

function assertFile(repo: string, path: string, expected?: File) {
  const file = workingFile(repo, path);
  if (!expected ? !!file : !file || stamp(file.stat) !== stamp(expected.stat) || !expected.bytes.equals(file.bytes))
    refuse('publication target changed: ' + path);
}

async function changes(repo: string, stage: string, baseline: Awaited<ReturnType<typeof candidates>>, signal: AbortSignal) {
  const output = nativeInventory(stage, signal, true, true);
  const tracked = new Set([...baseline.tracked].map(path => path.toLowerCase()));
  const entries: Entry[] = [];
  for (const path of baseline.selected.keys()) if (!output.has(path)) refuse('file deletion is outside the direct-write scope');
  for (const [path, file] of output) {
    const before = baseline.selected.get(path);
    if (before?.bytes.equals(file.bytes) && before.mode === file.mode) continue;
    if (!safePath(path) || !safeText(file.bytes) || (before ? before.mode !== file.mode :
        !safeNew(path) || ![0o600, 0o644].includes(file.mode) || tracked.has(path.toLowerCase())))
      refuse('new file, configuration, content or permission outside the direct-write scope: ' + path);
    entries.push({ path, ...(before && { before }), after: file });
  }
  const folded = new Set<string>();
  for (const { path, before } of entries) {
    if (before) continue;
    const key = path.toLowerCase();
    if (folded.has(key)) refuse('new files collide by case in this publication');
    folded.add(key);
  }
  if ((await ignored(repo, entries.map(entry => entry.path))).size) refuse('publication target is ignored');
  return entries;
}

export async function withDirectWorkspace<T>(repo: string, staging: string, storage: string, signal: AbortSignal,
  authorize: () => void, execute: (path: string) => Promise<T>, onPublished: (paths: string[]) => void,
  previous: readonly [string,string][] = [], beforePublish?: () => Promise<void>): Promise<{ result: T; changed: string[]; outputs: [string,string][] }> {
  signal.throwIfAborted();
  authorize();
  assertNoDirectPublication(repo);
  const generation = dotGit(repo);
  await checkNativeRepository(repo);
  const identity = directoryStamp(repo);
  const lockRoot = join(storage, 'opencode-direct-locks');
  mkdirSync(lockRoot, { mode: 0o700, recursive: true });
  // The lease survives an async turn, and the kernel releases it on process death.
  const lock = join(lockRoot, createHash('sha256').update(repo).digest('hex'));
  mkdirSync(lock, { mode: 0o700, recursive: true });
  for (const dir of [lockRoot, lock]) {
    const entry = stat(dir);
    if (!entry?.isDirectory() || entry.uid !== BigInt(process.getuid!()) || (entry.mode & 0o077n) ||
        realpathSync.native(dir) !== dir) refuse('repository lease directory changed');
  }
  const { DatabaseSync } = await import('node:sqlite');
  const lease = sessionLease(DatabaseSync, lock);
  try {
    function current() {
      signal.throwIfAborted();
      authorize();
      if (directoryStamp(repo) !== identity || dotGit(repo) !== generation) refuse('repository, configuration or index changed');
    }
    current();
    const baseline = await candidates(repo, signal, previous);
    await checkExtendedPermissions([repo, ...[...baseline.selected.keys()].flatMap(path => {
      const full = join(repo, path);
      return [full, dirname(full)];
    })], signal);
    current();
    for (const [path, file] of baseline.selected) assertFile(repo, path, file);
    const stage = mkdtempSync(join(staging, 'direct-'));
    try {
      const checkout = join(stage, 'checkout');
      mkdirSync(checkout, { mode: 0o700 });
      materializeNativeFiles(checkout, baseline.selected);
      for (const [path, file] of baseline.selected) chmodSync(join(checkout, path), file.mode);
      const stagedParents = new Set([checkout, ...[...baseline.selected.keys()].flatMap(path => {
        const segments = path.split('/').slice(0, -1);
        return segments.map((_, i) => join(checkout, ...segments.slice(0, i + 1)));
      })]);
      const stagedModes = new Map([...stagedParents].map(path => [path, directoryStamp(path)]));
      const result = await execute(checkout);
      current();
      if ([...stagedModes].some(([path, mode]) => directoryStamp(path) !== mode))
        refuse('staging directory or permissions changed');
      const paths = await changes(repo, checkout, baseline, signal);
      const directories = new Map([...baseline.scopes].map(([path, scope]) => [dirname(path), scope]));
      const scopes = new Map(paths.map(entry => {
        const scope = directories.get(dirname(entry.path));
        if (!scope) refuse('new file must be in an existing projected directory: ' + entry.path);
        return [entry.path, scope] as const;
      }));
      await checkExtendedPermissions([repo, ...paths.flatMap(entry => [
        dirname(join(repo, entry.path)), join(checkout, entry.path), ...(entry.before ? [join(repo, entry.path)] : []),
      ])], signal);
      if (beforePublish) await beforePublish();
      const checkPath = (path: string) => {
        if (pathGeneration(repo, path) !== scopes.get(path)) refuse('publication directory or ignore rules changed');
      };
      const check = (path: string) => { current(); checkPath(path); };
      const recoveryParents = new Map(paths.map(entry => [entry.path, pathGeneration(repo, entry.path, false)]));
      const checkRecoveryParent = (path: string) => {
        if (pathGeneration(repo, path, false) !== recoveryParents.get(path)) refuse('rollback directory changed');
      };
      if (paths.length) {
        for (const [path, before] of baseline.selected) assertFile(repo, path, before);
      }
      for (const entry of paths) {
        if (entry.before) continue;
        const parts = entry.path.split('/');
        const name = parts.pop()!.toLowerCase();
        if (readdirSync(join(repo, ...parts)).some(path => path.toLowerCase() === name))
          refuse('new file would collide with an existing checkout path: ' + entry.path);
      }
      if (paths.length) publish(repo, paths, check, checkRecoveryParent);
      const changed = paths.map(entry => entry.path).sort();
      onPublished(changed);
      const outputs = new Map(previous);
      for (const entry of paths) outputs.set(entry.path, outputHash(entry.after));
      return { result, changed, outputs: [...outputs] };
    } finally { rmSync(stage, { recursive: true, force: true }); }
  } finally { lease.close(); }
}

function publish(repo: string, entries: Entry[], check: (path: string) => void, checkRecoveryParent: (path: string) => void) {
  assertNoDirectPublication(repo);
  const journal = join(repo, directPublicationJournal);
  mkdirSync(journal, { mode: 0o700 });
  const fd = openSync(journal, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  const pinned = '/proc/self/fd/' + fd;
  const applied: Entry[] = [];
  let preserve = false;
  try {
    if (realpathSync.native(pinned) !== journal) refuse('publication journal was replaced');
    assertNativeMount(journal, true);
    writeFileSync(join(pinned, 'plan.json'), JSON.stringify(entries.map(e => ({ path: e.path, existing: !!e.before }))),
      { flag: 'wx', mode: 0o600, flush: true });
    for (const [i, entry] of entries.entries()) {
      check(entry.path);
      assertFile(repo, entry.path, entry.before);
      const replacement = join(pinned, 'new-' + i);
      writeFileSync(replacement, entry.after.bytes, { flag: 'wx', mode: entry.after.mode, flush: true });
      chmodSync(replacement, entry.after.mode);
      applied.push(entry);
      withNativeParent(repo, entry.path, false, [], (destination, mount) => {
        if (entry.before) {
          const original = join(pinned, 'old-' + i);
          // Claim the current inode. If a competing write won the race, its
          // bytes are recovered from this exact inode rather than overwritten.
          renameSync(destination, original);
          entry.moved = original;
          const moved = fileAt(original, mount);
          if (!moved || stamp(moved.stat, false) !== stamp(entry.before.stat, false) ||
              !moved.bytes.equals(entry.before.bytes)) refuse('file changed during publication: ' + entry.path);
        }
        linkSync(replacement, destination); // No overwrite if the destination reappeared.
        entry.placed = stat(replacement)!;
        unlinkSync(replacement);
      });
    }
    for (const entry of entries) {
      check(entry.path);
      const file = workingFile(repo, entry.path);
      if (!file || !entry.placed || file.stat.dev !== entry.placed.dev || file.stat.ino !== entry.placed.ino ||
          file.mode !== entry.after.mode || !file.bytes.equals(entry.after.bytes))
        refuse('publication target changed: ' + entry.path);
    }
  } catch (error) {
    const conflicts: string[] = [];
    for (const [i, entry] of [...applied.entries()].reverse()) {
      try {
        checkRecoveryParent(entry.path);
        withNativeParent(repo, entry.path, false, [], destination => {
          if (entry.placed) {
            const existing = stat(destination);
            if (!existing) refuse('a competing deletion is preserved');
            const displaced = join(pinned, 'rollback-' + i);
            renameSync(destination, displaced);
            const current = stat(displaced)!;
            if (current.dev !== entry.placed.dev || current.ino !== entry.placed.ino ||
                current.mtimeNs !== entry.placed.mtimeNs || current.size !== entry.placed.size ||
                current.mode !== entry.placed.mode || !readFileSync(displaced).equals(entry.after.bytes)) {
              linkSync(displaced, destination);
              unlinkSync(displaced);
              refuse('a competing edit is preserved');
            }
          }
          if (entry.moved) {
            linkSync(entry.moved, destination);
            unlinkSync(entry.moved);
          }
        });
      } catch { conflicts.push(entry.path); }
    }
    if (conflicts.length) {
      preserve = true;
      refuse('incomplete rollback; inspect ' + directPublicationJournal + ' for: ' + conflicts.join(', '));
    }
    if (error instanceof PreparationRefused) throw error;
    refuse('filesystem publication failed; verified changes were rolled back');
  } finally {
    const visible = stat(journal);
    const held = fstatSync(fd, { bigint: true });
    closeSync(fd);
    if (!preserve && visible?.dev === held.dev && visible.ino === held.ino)
      rmSync(journal, { recursive: true, force: true });
  }
}
