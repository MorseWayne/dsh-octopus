import { createHash } from 'node:crypto';
import { closeSync, linkSync, chmodSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  readSync, readlinkSync, symlinkSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import type { LocalAgentsConfig } from '../../core/local-agents.ts';
const sessionDirectory = (root: string, owner: string, run: string) =>
  join(root, createHash('sha256').update(JSON.stringify([owner, run])).digest('hex'));
import { readStoredRunSnapshot } from './local-agent-run-store.ts';
import { runNativeGit } from './local-agent-worktree.ts';
import type { BigIntStats } from 'node:fs';
import type { LocalAgentWorktreeInfo } from '../../core/local-agent-runs.ts';

export function checkNativeSetup(config: LocalAgentsConfig) {
  if (config.writePolicy !== 'worktree')
    throw new PreparationRefused('OpenCode worktree edits require the global worktree policy.');
}

function reject(detail: string): never {
  throw new PreparationRefused('OpenCode native worktree rejected: ' + detail);
}

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const maxFiles = 4096;
const maxFileBytes = 8 * 1024 * 1024;
const maxBytes = 64 * 1024 * 1024;
export type NativeFile = { mode: number; bytes: Buffer };
type Files = Map<string, NativeFile>;
type Inventory = Map<string, string>;
type NativeSeal = { git: string; entries: [string, string][] };

function stamp(stat: BigIntStats, ctime = true) {
  return [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, ...(stat.isDirectory() ? [] :
    [stat.size, stat.nlink, stat.mtimeNs, ...(ctime ? [stat.ctimeNs] : [])])].join('/');
}

const forbiddenText = /-----BEGIN [^-]*PRIVATE KEY|(?:password|api[_-]?key|secret|token)\s*[:=]\s*['"][^\s'"]{6}|\b(?:sk-|ghp_|AKIA)[a-z0-9_-]{12,}/i;


export function mountId(fd: number) {
  return /^mnt_id:\s+(\d+)$/m.exec(readFileSync('/proc/self/fdinfo/' + fd, 'utf8'))?.[1] ?? reject('missing mount identity');
}

export function nativeExcludedName(name: string) {
  return name.startsWith('.') ||
    /^(?:node_modules|vendor|opencode(?:\.jsonc?)?|agents\.md|claude\.md|credentials?(?:[._-].*)?|secrets?(?:[._-].*)?|id_(?:rsa|ed25519)|.*\.(?:pem|key|p12|pfx))$/i.test(name);
}

export function nativeInventory(path: string, signal: AbortSignal, result = false, exactMode = false, inventory?: Inventory): Files {
  return scanFiles(path, signal, result, exactMode, inventory);
}

// Collect links as inert strings. Resolve only against files we actually copied,
// after all writes, so no original link is followed and no destination can
// redirect a subsequent write. The snapshot is private until mounted read-only.
export function snapshotDependencies(path: string, destination: string, signal: AbortSignal) {
  const links = new Map<string, string>();
  scanFiles(path, signal, false, false, undefined, { destination, links });
  for (const [rel, target] of links) {
    signal.throwIfAborted();
    const file = join(destination, rel);
    const resolved = resolve(dirname(file), target);
    if (target.startsWith('/') || resolved === dirname(file) || !resolved.startsWith(destination + '/')) reject('external dependency link: ' + rel);
    const stat = lstatSync(resolved, { throwIfNoEntry: false });
    if (!stat || (!stat.isFile() && !stat.isDirectory()) || realpathSync.native(resolved) !== resolved)
      reject('unavailable dependency target: ' + rel);
  }
  for (const [rel, target] of links) {
    const file = join(destination, rel);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    symlinkSync(relative(dirname(file), resolve(dirname(file), target)), file);
  }
}

function scanFiles(path: string, signal: AbortSignal, result: boolean, exactMode: boolean, inventory?: Inventory,
  share?: { destination: string; links: Map<string, string> }, metadataOnly = false): Files {
  const root = openSync(path, directoryFlags);
  const files: Files = new Map();
  const createdShareDirs = share ? new Set<string>() : undefined;
  let entries = 0;
  let total = 0;
  try {
    if (realpathSync.native('/proc/self/fd/' + root) !== path ||
        mountId(root) !== parentMount(path)) reject('replaced path or root mount');
    const mount = mountId(root);
    const walk = (dir: number, parts: string[], hidden = false) => {
      for (const name of readdirSync('/proc/self/fd/' + dir)) {
        signal.throwIfAborted();
        if (share ? ++entries > 60000 || parts.length > 32 || !/^[\w.@+~()-][\w.@+~() -]{0,239}$/.test(name)
          : ++entries > maxFiles || parts.length > 12 || !/^[\w.][\w. -]{0,158}$/.test(name))
          reject('path or entry limit exceeded');
        const source = '/proc/self/fd/' + dir + '/' + name;
        const rel = [...parts, name].join('/');
        if (share && nativeExcludedName(name) && !['.bin', '.pnpm', 'node_modules', 'vendor'].includes(name)) continue;
        const stat = lstatSync(source);
        if (share && stat.isSymbolicLink()) {
          share.links.set(rel, readlinkSync(source));
          continue;
        }
        if ((!stat.isFile() && !stat.isDirectory()) || (stat.isFile() && stat.nlink !== 1))
          reject('link or special entry: ' + rel);
        const fd = openSync(source, stat.isDirectory() ? directoryFlags : fileFlags);
        try {
          const current = fstatSync(fd);
          if (current.ino !== stat.ino || current.dev !== stat.dev || current.ctimeMs !== stat.ctimeMs ||
              mountId(fd) !== mount || (stat.isFile() && current.nlink !== 1))
            reject('entry changed or crossed a mount: ' + rel);
          if (/^\.git$/i.test(name)) {
            if (result || parts.length || !stat.isFile()) reject('excluded entry: ' + rel);
            continue; // Git registration is verified separately.
          }
          const excluded = !share && (hidden || nativeExcludedName(name));
          if ((!share && !hidden && /^(?:\.worktreeinclude|\.gitmodules|node_modules|vendor)$/i.test(name)) || (excluded && result))
            reject('excluded entry: ' + rel);
          const identity = fstatSync(fd, { bigint: true });
          if (inventory) inventory.set(rel, stamp(identity));
          if (stat.isDirectory()) {
            if (!excluded || inventory) walk(fd, [...parts, name], excluded);
            continue;
          }
          if (excluded) continue;
          if (stat.size > (share ? 32 * 1024 * 1024 : maxFileBytes) || (total += stat.size) > (share ? 384 * 1024 * 1024 : maxBytes)) reject('snapshot size exceeded');
          if (metadataOnly && !share && !result) continue;
          const bytes = Buffer.alloc(stat.size);
          let length = 0;
          while (length < bytes.length) {
            const n = readSync(fd, bytes, length, bytes.length - length, length);
            if (!n) break;
            length += n;
          }
          const after = fstatSync(fd);
          if (length !== stat.size || after.size !== stat.size || after.ctimeMs !== stat.ctimeMs || after.nlink !== 1)
            reject('file changed during inspection: ' + rel);
          if (inventory && stamp(fstatSync(fd, { bigint: true })) !== stamp(identity))
            reject('file changed during inspection: ' + rel);
          // npm documents the literal placeholder below inside its executable
          // configuration definitions. Keep screening every other occurrence.
          const isBinary = share && bytes.includes(0);
          if (!isBinary) {
            const text = (inventory || share) ? bytes.toString('utf8') : '';
            const screened = share ? text.replaceAll(String.raw`-----BEGIN PRIVATE KEY-----\\nXXXX\\nXXXX\\n-----END PRIVATE KEY-----`, '') : text;
            if (forbiddenText.test(screened)) {
              if (result) reject('sensitive output: ' + rel);
              continue;
            }
          }
          const file = { mode: exactMode ? stat.mode & 0o7777 : stat.mode & 0o111 ? 0o755 : 0o644, bytes };
          if (share) {
            const target = join(share.destination, rel);
            const targetDir = dirname(target);
            if (!createdShareDirs!.has(targetDir)) {
              mkdirSync(targetDir, { recursive: true, mode: 0o700 });
              createdShareDirs!.add(targetDir);
            }
            writeFileSync(target, file.bytes, { flag: 'wx', mode: file.mode });
            chmodSync(target, file.mode);
          } else files.set(rel, file);
        } finally { closeSync(fd); }
      }
    };
    walk(root, []);
    return files;
  } finally { closeSync(root); }
}

function parentMount(path: string) {
  const fd = openSync(dirname(path), directoryFlags);
  try { return mountId(fd); }
  finally { closeSync(fd); }
}

export function assertNativeMount(path: string, directory: boolean) {
  const fd = openSync(path, directory ? directoryFlags : fileFlags);
  try {
    if (realpathSync.native('/proc/self/fd/' + fd) !== path || mountId(fd) !== parentMount(path))
      reject('unexpected mount or link at ' + basename(path));
  } finally { closeSync(fd); }
}

function same(a?: NativeFile, b?: NativeFile) {
  return a === b || (!!a && !!b && a.mode === b.mode && a.bytes.equals(b.bytes));
}

export function materializeNativeFiles(path: string, files: Files) {
  for (const [rel, file] of files) {
    const dest = join(path, rel);
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    writeFileSync(dest, file.bytes, { flag: 'wx', mode: file.mode });
  }
}

function installedIdentity(st: BigIntStats) {
  return [st.dev, st.ino, st.mode, st.uid, st.gid, st.size, st.mtimeNs].join('/');
}

export function nativeJournalPath(worktree: string) {
  return join(dirname(worktree), '.opencode-publish-' + basename(worktree));
}

function assertLegacySessionSettled(info: LocalAgentWorktreeInfo, directory?: string) {
  const worktrees = dirname(info.path);
  const runId = basename(info.path);
  const root = directory ? dirname(directory) : join(dirname(worktrees), 'opencode');
  if (!directory && (basename(worktrees) !== 'worktrees' || !/^lar-[0-9a-f]{12}$/.test(runId))) return;
  const privateDir = (path: string) => {
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st && (!st.isDirectory() || st.uid !== process.getuid?.() || (st.mode & 0o077) || realpathSync.native(path) !== path))
      reject('could not verify the native session storage');
    return st;
  };
  if (!privateDir(root)) return;
  if (!directory) {
    const run = readStoredRunSnapshot(join(dirname(root), 'local-agent-runs.json'), runId);
    const saved = run?.worktree;
    // A regular checkout adopted on handoff has no old OpenCode session DB.
    if (run && run.agent !== 'opencode' && saved?.path === info.path &&
        saved.directoryIdentity === info.directoryIdentity && saved.status === 'handed_off') return;
    if (run?.runId !== runId || run.agent !== 'opencode' || !run.sessionId || !saved?.openCodeNative ||
        saved.path !== info.path || saved.directoryIdentity !== info.directoryIdentity || saved.branch !== info.branch ||
        saved.repoRoot !== info.repoRoot || saved.baseCommit !== info.baseCommit)
      reject('could not verify the native session binding');
    directory = sessionDirectory(root, run.sessionId, runId);
  }
  if (privateDir(directory) && lstatSync(join(directory, 'native-unsettled'), { throwIfNoEntry: false }))
    reject('unsettled publication in the bound native session; inspect its recovery state');
}

export function assertNativePublicationSettled(info: LocalAgentWorktreeInfo, expected?: string, session?: string) {
  if (!info.openCodeNative) return;
  const journal = nativeJournalPath(info.path);
  const pending = lstatSync(journal, { throwIfNoEntry: false });
  if (pending?.isDirectory() && lstatSync(join(journal, 'cleanup.json'), { throwIfNoEntry: false }))
    reject('an interrupted cleanup requires inspection of ' + join(journal, 'cleanup.json'));
  if (pending) reject('an interrupted publication requires inspection of ' + journal + ' before this worktree can be used');
  const seal = lstatSync(nativeSealPath(info.path), { bigint: true, throwIfNoEntry: false });
  if (seal || session) assertLegacySessionSettled(info, session);
  const current = seal && stamp(seal);
  if (expected !== undefined && current !== expected) reject('the worktree publication changed during inspection');
  if (lstatSync(journal, { throwIfNoEntry: false })) reject('an interrupted publication requires inspection of ' + journal);
  return current;
}

function managedIdentity(info: LocalAgentWorktreeInfo, publication?: string) {
  assertNativePublicationSettled(info, publication);
  const st = lstatSync(info.path, { bigint: true });
  if (!info.openCodeNative || info.openCodeEdit || info.status !== 'active' || !st.isDirectory() ||
      info.directoryIdentity !== st.dev + '/' + st.ino || realpathSync.native(info.path) !== info.path)
    reject('managed identity changed');
}

export function nativeSealPath(path: string) {
  return join(dirname(path), '.opencode-owned-' + basename(path));
}

export function hasNativeGuard(path: string) {
  return /(?:^|\/)\.opencode-(?:publish|owned)-/.test(path) ||
    !!(lstatSync(nativeSealPath(path), { throwIfNoEntry: false }) ||
    lstatSync(nativeJournalPath(path), { throwIfNoEntry: false }));
}

function readSeal(info: LocalAgentWorktreeInfo): NativeSeal & { generation: string } {
  const path = nativeSealPath(info.path);
  let fd: number;
  try { fd = openSync(path, fileFlags); }
  catch { return reject('no trusted ownership inventory; start a new worktree'); }
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.uid !== BigInt(process.getuid!()) || st.nlink !== 1n || st.mode & 0o077n || st.size > 2n * 1024n * 1024n)
      reject('invalid ownership inventory');
    const seal = JSON.parse(readFileSync(fd, 'utf8')) as NativeSeal & { identity: string; branch: string };
    if (seal.identity !== info.directoryIdentity || seal.branch !== info.branch || !Array.isArray(seal.entries))
      reject('ownership inventory belongs to a different checkout');
    const generation = stamp(st);
    if (stamp(fstatSync(fd, { bigint: true })) !== generation) reject('ownership inventory changed while reading');
    return { ...seal, generation };
  } finally { closeSync(fd); }
}

async function gitIdentity(info: LocalAgentWorktreeInfo, path = info.path) {
  const admin = join(info.repoRoot, '.git/worktrees', basename(info.path));
  assertNativeMount(admin, true);
  const adminIdentity = stamp(lstatSync(admin, { bigint: true }));
  const head = (await runNativeGit(path, ['rev-parse', 'HEAD'])).stdout.trim();
  if (head !== (info.baselineCommit ?? info.baseCommit)) reject('the worktree branch changed');
  const index = (await runNativeGit(path, ['ls-files', '--stage', '-v', '-z'])).stdout;
  return createHash('sha256').update(adminIdentity + '\0' + head + '\0' + index).digest('hex');
}

function sameInventory(expected: Inventory, current: Inventory) {
  if (expected.size !== current.size || [...expected].some(([path, token]) => current.get(path) !== token))
    reject('files outside the recorded task changes or a replaced file were found');
}

function inventoryAt(path: string, signal: AbortSignal, metadataOnly = false) {
  const entries: Inventory = new Map();
  const files = scanFiles(path, signal, false, true, entries, undefined, metadataOnly);
  return { entries, files };
}

function sealData(info: LocalAgentWorktreeInfo, git: string, entries: Inventory) {
  return JSON.stringify({ identity: info.directoryIdentity, branch: info.branch, git, entries: [...entries] });
}

export async function adoptNativeCheckout(info: LocalAgentWorktreeInfo) {
  managedIdentity(info);
  const git = await gitIdentity(info);
  const {entries} = inventoryAt(info.path, new AbortController().signal, true);
  writeFileSync(nativeSealPath(info.path), sealData(info, git, entries), {flag:'wx',mode:0o600});
}

export async function initializeNativeCheckout(info: LocalAgentWorktreeInfo) {
  managedIdentity(info);
  const git = await gitIdentity(info);
  if ((await runNativeGit(info.path, ['status', '--porcelain', '-z', '-uall', '--ignored=matching'])).stdout)
    reject('new managed worktree is not a clean committed baseline');
  const { stdout } = await runNativeGit(info.path, ['ls-tree', '-r', '-z', info.baselineCommit ?? info.baseCommit]);
  const tracked = new Map<string, string>();
  const paths = new Set<string>();
  for (const row of stdout.split('\0').filter(Boolean)) {
    const match = /^100(?:644|755) blob ([0-9a-f]{40})\t([\s\S]+)$/.exec(row);
    if (!match) reject('the committed baseline contains a link or unsupported Git object');
    const [, oid, path] = match;
    tracked.set(path!, oid!);
    paths.add(path!);
    for (let parent = dirname(path!); parent !== '.'; parent = dirname(parent)) paths.add(parent);
  }
  const { entries, files } = inventoryAt(info.path, new AbortController().signal);
  if (paths.size !== entries.size || [...entries.keys()].some(path => !paths.has(path)) ||
      [...files].some(([path, file]) => !tracked.has(path) || tracked.get(path) !==
        createHash('sha1').update('blob ' + file.bytes.length + '\0').update(file.bytes).digest('hex')))
    reject('the initial checkout no longer matches its committed baseline');
  writeFileSync(nativeSealPath(info.path), sealData(info, git, entries), { flag: 'wx', mode: 0o600 });
}

export async function validateNativeCheckout(info: LocalAgentWorktreeInfo, signal = new AbortController().signal,
  movedPath?: string) {
  if (!movedPath) managedIdentity(info);
  else {
    const st = lstatSync(movedPath, { bigint: true });
    if (!st.isDirectory() || info.directoryIdentity !== st.dev + '/' + st.ino) reject('moved checkout identity changed');
  }
  const recorded = readSeal(info);
  if (recorded.git !== await gitIdentity(info, movedPath ?? info.path)) reject('Git index or branch changed');
  sameInventory(new Map(recorded.entries), inventoryAt(movedPath ?? info.path, signal, true).entries);
  if (!movedPath) managedIdentity(info, recorded.generation);
}

/** The CLI only sees the disposable copy of the sealed task generation. */
export async function withNativeWorkspace<T>(info: LocalAgentWorktreeInfo, stagingRoot: string,
  signal: AbortSignal, check: () => void, execute: (path: string) => Promise<T>, settlement?: NativeSettlement,
  beforePublish?: () => Promise<void>): Promise<T> {
  signal.throwIfAborted();
  managedIdentity(info);
  const seal = readSeal(info);
  const verifyGit = async () => {
    if (seal.git !== await gitIdentity(info)) reject('Git index or branch changed');
  };
  await verifyGit();
  const expected = new Map(seal.entries);
  const { entries, files: before } = inventoryAt(info.path, signal);
  sameInventory(expected, entries);
  const stage = mkdtempSync(join(stagingRoot, 'native-'));
  try {
    const checkout = join(stage, 'checkout');
    mkdirSync(checkout, { mode: 0o700 });
    materializeNativeFiles(checkout, before);
    for (const [path, file] of before) chmodSync(join(checkout, path), file.mode);
    const result = await execute(checkout);
    signal.throwIfAborted();
    check();
    managedIdentity(info, seal.generation);
    const after = nativeInventory(checkout, signal, true, true, new Map());
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter(p => !same(before.get(p), after.get(p)));
    const added = changed.filter(path => after.has(path) && !before.has(path));
    for (let i = 0; i < added.length; i += 64) {
      try {
        await runNativeGit(info.path, ['check-ignore', '--no-index', '--', ...added.slice(i, i + 64)]);
        reject('the agent generated an ignored file; no changes were published');
      } catch (error) { if ((error as { code?: number }).code !== 1) throw error; }
    }
    for (const path of changed) {
      const output = after.get(path);
      if (output && (output.mode & 0o7000 || (!before.has(path) && expected.has(path))))
        reject('output would change special permissions or replace an excluded entry: ' + path);
    }
    const gitGeneration = publicationGitGeneration(info);
    await verifyGit();
    if (beforePublish) await beforePublish();
    if (gitGeneration !== publicationGitGeneration(info)) reject('Git metadata changed before publication');
    sameInventory(expected, inventoryAt(info.path, signal).entries);
    managedIdentity(info, seal.generation);
    if (changed.length) publish(info, changed, before, after, expected, seal, gitGeneration, signal, check, settlement);
    else settlement?.commit();
    return result;
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

type NativeSettlement = { candidate: string; commit(): void };
type Applied = { path: string; original?: string; claimed?: string; installed?: string; inserted?: string; bytes?: Buffer };

function inspectFile(path: string, mount: string) {
  const fd = openSync(path, fileFlags);
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || st.size > BigInt(maxFileBytes) || mountId(fd) !== mount)
      reject('unexpected publication file');
    const bytes = Buffer.alloc(Number(st.size));
    if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length ||
        stamp(fstatSync(fd, { bigint: true })) !== stamp(st)) reject('publication file changed');
    return { st, bytes };
  } finally { closeSync(fd); }
}

// Use the same pinned traversal and sensitive-file checks for an opted-in
// workspace baseline as for a published native edit.
export function copyNativeBaselineFile(source: string, checkout: string, rel: string) {
  const file = withNativeParent(source, rel, false, [], inspectFile);
  if (forbiddenText.test(file.bytes.toString('utf8'))) reject('sensitive file in uncommitted changes');
  withNativeParent(checkout, rel, true, [], destination => {
    writeFileSync(destination, file.bytes, { flag: 'wx', mode: file.st.mode & 0o111n ? 0o755 : 0o644 });
  });
}

function publicationGitGeneration(info: LocalAgentWorktreeInfo) {
  const admin = join(info.repoRoot, '.git/worktrees', basename(info.path));
  const metadata = [admin, ...['HEAD', 'index', 'gitdir', 'commondir'].map(name => join(admin, name)), join(info.path, '.git'),
    join(info.repoRoot, '.git/config'), join(info.repoRoot, '.git/packed-refs'),
    join(info.repoRoot, '.git/refs/heads', info.branch)];
  return metadata.map(path => {
    const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    return st ? stamp(st) : '';
  }).join(':');
}

function publish(info: LocalAgentWorktreeInfo, changed: string[], before: Files, after: Files,
  initial: Inventory, seal: NativeSeal & { generation: string }, gitGeneration: string,
  signal: AbortSignal, check: () => void, settlement?: NativeSettlement) {
  const root = info.path;
  const journal = nativeJournalPath(root);
  mkdirSync(journal, { mode: 0o700 });
  const fd = openSync(journal, directoryFlags);
  const pinned = '/proc/self/fd/' + fd;
  const expected = new Map(initial);
  const created: string[] = [];
  const applied: Applied[] = [];
  const verifyGeneration = () => {
    verifyRoot();
    if (realpathSync.native(pinned) !== journal) reject('publication journal was replaced');
    if (gitGeneration !== publicationGitGeneration(info)) reject('Git metadata changed during publication');
    if (stamp(lstatSync(nativeSealPath(root), { bigint: true })) !== seal.generation)
      reject('ownership inventory changed during publication');
  };
  const verify = () => {
    signal.throwIfAborted();
    check();
    verifyGeneration();
  };
  const verifyRoot = () => {
    const rootStat = lstatSync(root, { bigint: true });
    if (!rootStat.isDirectory() || info.directoryIdentity !== rootStat.dev + '/' + rootStat.ino)
      reject('managed root changed');
  };
  const verifyParents = (path: string) => {
    verifyRoot();
    for (let parent = dirname(join(root, path)); parent !== root; parent = dirname(parent)) {
      const st = lstatSync(parent, { bigint: true, throwIfNoEntry: false });
      if (expected.get(parent.slice(root.length + 1)) !== (st ? stamp(st) : undefined))
        reject('publication parent changed: ' + path);
    }
  };
  let preserve = true;
  let filesPublished = false;
  try {
    if (realpathSync.native(pinned) !== journal) reject('publication journal was replaced');
    assertNativeMount(journal, true);
    verify();
    writeFileSync(join(pinned, 'plan.json'), JSON.stringify(changed), { flag: 'wx', mode: 0o600 });
    writeFileSync(join(pinned, 'previous-ownership.json'), sealData(info, seal.git, initial), { flag: 'wx', mode: 0o600 });
    if (settlement) writeFileSync(join(pinned, 'session.json'), JSON.stringify({ candidate: settlement.candidate }), { flag: 'wx', mode: 0o600 });
    for (const [i, path] of changed.entries()) {
      verify();
      verifyParents(path);
      const original = before.get(path);
      const output = after.get(path);
      const operation: Applied = { path };
      applied.push(operation);
      const pending = join(pinned, 'new-' + i);
      if (output) {
        writeFileSync(pending, output.bytes, { flag: 'wx', mode: output.mode });
        chmodSync(pending, output.mode);
      }
      withNativeParent(root, path, !!output, created, (dest, mount) => {
        for (const dir of created) {
          const key = dir.slice(root.length + 1);
          if (!expected.has(key)) expected.set(key, stamp(lstatSync(dir, { bigint: true })));
        }
        verifyParents(path);
        if (original) {
          const current = inspectFile(dest, mount);
          if (stamp(current.st) !== expected.get(path) || !current.bytes.equals(original.bytes))
            reject('publication target changed: ' + path);
          const backup = join(pinned, 'old-' + i);
          renameSync(dest, backup);
          operation.original = backup;
          const moved = inspectFile(backup, mount);
          if (stamp(moved.st, false) !== stamp(current.st, false) || !moved.bytes.equals(original.bytes))
            reject('publication target changed while being claimed: ' + path);
          operation.claimed = stamp(moved.st);
        }
        if (output) {
          linkSync(pending, dest); // Never overwrite a recreated or newly added path.
          operation.installed = installedIdentity(lstatSync(pending, { bigint: true }));
          operation.bytes = output.bytes;
          unlinkSync(pending);
          const inserted = inspectFile(dest, mount);
          if (installedIdentity(inserted.st) !== operation.installed || !inserted.bytes.equals(output.bytes))
            reject('publication output changed: ' + path);
          operation.inserted = stamp(inserted.st);
          expected.set(path, operation.inserted);
        } else expected.delete(path);
      });
    }
    verify();
    sameInventory(expected, inventoryAt(root, signal).entries);
    const next = join(pinned, 'owned');
    writeFileSync(next, sealData(info, seal.git, expected), { flag: 'wx', mode: 0o600 });
    verifyGeneration();
    renameSync(next, nativeSealPath(root));
    filesPublished = true;
    settlement?.commit();
    preserve = false;
  } catch (error) {
    if (filesPublished) throw new PreparationRefused('OpenCode native worktree has an unsettled publication after file writeback. Inspect ' +
      journal + ' and the native session state.', { cause: error });
    const conflicts: string[] = [];
    const restored = new Map(initial);
    for (const [i, operation] of [...applied.entries()].reverse()) {
      if (!operation.installed && !operation.original) continue;
      try {
        verifyParents(operation.path);
        withNativeParent(root, operation.path, false, [], (dest, mount) => {
          if (operation.installed) {
            if (!lstatSync(dest, { throwIfNoEntry: false })) reject('a competing removal was preserved');
            const owns = (path: string, moved = false) => {
              const current = inspectFile(path, mount);
              return operation.installed === installedIdentity(current.st) && operation.bytes?.equals(current.bytes) &&
                (moved || operation.inserted === stamp(current.st));
            };
            if (!owns(dest)) reject('a competing write was preserved');
            const displaced = join(pinned, 'rollback-' + i);
            renameSync(dest, displaced);
            try {
              if (!owns(displaced, true)) reject('a competing write was preserved');
            } catch (error) {
              linkSync(displaced, dest);
              throw error;
            }
          }
          if (operation.original) {
            const original = before.get(operation.path)!;
            const backup = inspectFile(operation.original, mount);
            if (operation.claimed !== stamp(backup.st) || !backup.bytes.equals(original.bytes))
              reject('original file changed in the publication journal');
            writeFileSync(join(pinned, 'restore-' + i), original.bytes, { flag: 'wx', mode: 0o600 });
            linkSync(operation.original, dest);
            unlinkSync(operation.original); // The restored inode must have exactly one name again.
            const current = inspectFile(dest, mount);
            if (stamp(current.st, false) !== stamp(backup.st, false) || !current.bytes.equals(original.bytes))
              reject('restored file changed');
            restored.set(operation.path, stamp(current.st));
          }
        });
      } catch { conflicts.push(operation.path); }
    }
    for (const dir of created.reverse()) {
      try {
        if (expected.get(dir.slice(root.length + 1)) !== stamp(lstatSync(dir, { bigint: true }))) reject('created directory changed');
        rmdirSync(dir);
      } catch { conflicts.push(dir.slice(root.length + 1)); }
    }
    if (conflicts.length)
      reject('incomplete rollback; inspect ' + journal + ' for ' + conflicts.join(', '));
    try {
      verifyGeneration();
      // Only files restored above can acquire new ctimes. Every other entry
      // must still match the original ownership inventory exactly.
      sameInventory(restored, inventoryAt(root, new AbortController().signal).entries);
      verifyGeneration();
      if ([...restored].some(([path, entry]) => initial.get(path) !== entry)) {
        const next = join(pinned, 'restored-ownership');
        writeFileSync(next, sealData(info, seal.git, restored), { flag: 'wx', mode: 0o600 });
        verifyGeneration();
        renameSync(next, nativeSealPath(root));
      }
    } catch (proofError) {
      reject('could not verify rollback; concurrent files were preserved. Inspect ' + journal + ': ' + (proofError as Error).message);
    }
    preserve = false;
    if (['EEXIST', 'ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? ''))
      reject('publication path changed or already exists; concurrent files were preserved');
    throw error;
  } finally {
    const original = fstatSync(fd, { bigint: true });
    const live = lstatSync(journal, { bigint: true, throwIfNoEntry: false });
    closeSync(fd);
    if (!preserve && live?.dev === original.dev && live.ino === original.ino)
      rmSync(journal, { recursive: true, force: true });
  }
}

export function withNativeParent<T>(root: string, rel: string, create: boolean, created: string[],
  update: (destination: string, mount: string) => T): T {
  const [name, ...parents] = rel.split('/').reverse();
  let fd = openSync(root, directoryFlags);
  let current = root;
  try {
    const mount = mountId(fd);
    for (const part of parents.reverse()) {
      current = join(current, part);
      const entry = '/proc/self/fd/' + fd + '/' + part;
      if (create && !lstatSync(entry, { throwIfNoEntry: false })) {
        mkdirSync(entry, { mode: 0o700 });
        created.push(current);
      }
      const child = openSync(entry, directoryFlags);
      closeSync(fd);
      fd = child;
      if (mountId(fd) !== mount) reject('publication destination crossed a mount');
    }
    if (realpathSync.native('/proc/self/fd/' + fd) !== current) reject('publication destination was replaced');
    return update('/proc/self/fd/' + fd + '/' + name, mount);
  } finally { closeSync(fd); }
}

/** Final checks get a disposable snapshot too, even when mixed with other runs. */
export async function withNativeCheckWorkspace<T>(source: string, signal: AbortSignal,
  run: (checkout: string) => Promise<T>): Promise<T> {
  const temp = mkdtempSync(join(realpathSync.native(tmpdir()), 'octopus-native-check-'));
  try {
    materializeNativeFiles(temp, nativeInventory(source, signal));
    return await run(temp);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

// Consult this before any host operation that publishes to the same checkout.
export const directPublicationJournal = '.octopus-direct-publish';
export function assertNoDirectPublication(repo: string) {
  if (lstatSync(join(repo, directPublicationJournal), { throwIfNoEntry: false }))
    throw new PreparationRefused('An interrupted OpenCode direct publication requires inspection of ' + directPublicationJournal);
}
