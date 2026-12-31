import { createHmac, randomBytes } from 'node:crypto';
import { accessSync, constants, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { ForceDeleteAction, ForceDeleteItem } from '../../../core/agent-sessions.ts';
import { isMergeOid, type LocalAgentRunSnapshot } from '../../../core/local-agent-runs.ts';
import type { ManualHost } from '../manual-merge.ts';
import { targetRef } from '../smart-merge-target.ts';
import { gitWorktreesIdle } from './branches.ts';
import { directoryIdentity, isWithinRoot, runNativeGit } from './git-primitives.ts';
import { CleanupIncomplete, coverageRetentionPath, retentionPath } from './manual-ops.ts';
import { discardSelection, retainedDirectoryVersion } from './storage.ts';

// Stateless, short-lived and distinct from the tokens issued by storage/discard.
const signingKey = randomBytes(32);
const lifetime = 10 * 60_000;
const git = async (cwd: string, ...args: string[]) => (await runNativeGit(cwd, args)).stdout;

async function inspectRefs(repo: string, path: string, branch: string, target: string, missing: boolean) {
  const source = 'refs/heads/' + branch;
  const [listing, refs] = await Promise.all([
    git(repo, 'worktree', 'list', '--porcelain', '-z'),
    git(repo, 'for-each-ref', '--format=%(refname)%00%(objectname)%00%(objecttype)%00%(symref)', source, target),
  ]);
  const rows = listing.split('\0\0').filter(Boolean).map(row => row.split('\0'));
  const owners = rows.filter(row => row.includes('branch ' + source));
  if (owners.length > 1 || owners.some(row => row[0] !== 'worktree ' + path ||
      row.some(v => v.startsWith('locked') || v.startsWith('prunable')))) throw new Error('branch_in_use');
  const registrations = rows.filter(row => row[0] === 'worktree ' + path);
  if (missing ? owners.length || registrations.length : !owners.length || owners[0] === rows[0] || registrations.length !== 1)
    throw new Error('changed');
  const direct = new Map<string, string>();
  for (const line of refs.split('\n')) {
    const [name, oid, type, sym] = line.split('\0');
    if (name !== source && name !== target) continue;
    if (!isMergeOid(oid) || type !== 'commit' || sym !== '') throw new Error('changed');
    direct.set(name, oid);
  }
  const head = direct.get(source), targetHead = direct.get(target);
  if (!missing && !owners[0]!.some(v => head ? v === 'HEAD ' + head : /^HEAD 0+$/.test(v))) throw new Error('changed');
  return { head, targetHead, targetRef: target };
}

// The tracker owns the session lock and the final manifest edit. No client
// paths, native descriptors, cancellation callbacks or generic force options.
export async function inspectOrDiscardSession(host: ManualHost, keys: ReadonlySet<string>, run: LocalAgentRunSnapshot,
  version: string, current: () => LocalAgentRunSnapshot, mode: ForceDeleteAction['mode'],
  item: ForceDeleteItem, confirmation?: string) {
  if (mode !== 'keep' && mode !== 'discard') throw new Error('unsupported');
  const { baseDir, signal } = host;
  const tree = run.worktree!;
  const { path, branch, repoRoot } = tree;
  const member = { runId: item.runId, turn: item.turn, sessionId: run.sessionId! };
  if (!keys.has(repoRoot) || dirname(path) !== baseDir || path !== join(baseDir, basename(path)) ||
      !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*$/.test(basename(path)) || branch !== 'octopus/' + basename(path) ||
      isWithinRoot(baseDir, repoRoot) || !tree.directoryIdentity) throw new Error('unsafe');
  const expires = confirmation === undefined ? Date.now() + lifetime : Number(confirmation.split('.')[0]);
  const roots = [repoRoot];
  const authorize = async () => {
    const grant = await host.authorize(member, tree);
    if (grant.createdAt === undefined || grant.createdAt > run.startedAt) throw new Error('target_write_denied');
    grant.check(roots);
    return grant;
  };
  const initial = await authorize();
  let grant = initial;
  function guard() {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(expires) || expires <= Date.now()) throw new Error('stale');
    initial.check(roots);
    if (grant !== initial) grant.check(roots);
    if (mode === 'discard') for (const root of roots) accessSync(root, constants.W_OK);
  }
  if (realpathSync.native(repoRoot) !== repoRoot || realpathSync.native(baseDir) !== baseDir ||
      (await git(repoRoot, 'rev-parse', '--show-toplevel')).trimEnd() !== repoRoot) throw new Error('unsafe');
  const [common, admin, extra] = (await git(repoRoot, 'rev-parse', '--path-format=absolute',
    '--git-common-dir', '--absolute-git-dir')).trimEnd().split('\n');
  if (!common || !admin || extra !== undefined || realpathSync.native(admin) !== admin ||
      (admin !== common && dirname(admin) !== join(common, 'worktrees'))) throw new Error('unsafe');
  if (!keys.has('git:' + common) || realpathSync.native(common) !== common) throw new Error('busy');
  roots.push(common);
  guard();
  const missing = !lstatSync(path, { throwIfNoEntry: false });
  if (missing && mode === 'discard') throw new Error('changed');
  const target = targetRef(tree.baseBranch);
  const refLocks = ['refs/heads/' + branch, target, 'packed-refs'].map(ref => join(common, ref + '.lock'));
  const directories = [repoRoot, common, baseDir, admin];
  const pointers = [join(repoRoot, '.git'), join(admin, 'commondir')];
  const pointerVersion = () => pointers.map(file => {
    const stat = lstatSync(file, { throwIfNoEntry: false, bigint: true });
    if (!stat) return '';
    if (stat.isDirectory() && file === common) return directoryIdentity(file);
    if (!stat.isFile()) throw new Error('unsafe');
    return [stat.dev, stat.ino, stat.ctimeNs].join('/');
  });
  const versions = pointerVersion();
  const identity = directories.map(directoryIdentity);
  const checkGit = (prepared: boolean, location: string | undefined) => {
    guard();
    current();
    if (pointerVersion().some((value, i) => value !== versions[i]) ||
        directories.some((dir, i) => realpathSync.native(dir) !== dir || directoryIdentity(dir) !== identity[i]))
      throw new Error('changed');
    if (!gitWorktreesIdle(common, prepared, admin) || (!prepared && refLocks.some(lock => lstatSync(lock, { throwIfNoEntry: false }))))
      throw new Error('busy');
    if (location !== path && lstatSync(path, { throwIfNoEntry: false })) throw new Error('changed');
    if (location && (realpathSync.native(location) !== location || directoryIdentity(location) !== tree.directoryIdentity))
      throw new Error('changed');
    if ([coverageRetentionPath, retentionPath].some(marker =>
      lstatSync(marker(baseDir, path, tree.directoryIdentity!), { throwIfNoEntry: false }))) throw new Error('recovery');
  };
  const original = missing ? undefined : path;
  const checkOriginal = () => {
    checkGit(false, original);
    if (host.tracker.hasCheckoutRecovery(tree)) throw new Error('recovery');
  };
  checkOriginal();
  const proof = await inspectRefs(repoRoot, path, branch, target, missing);
  const sign = (...selection: unknown[]) => expires + '.' + createHmac('sha256', signingKey).update(JSON.stringify([
    expires, mode, member, version, identity, versions, common, proof, ...selection,
  ])).digest('base64url');
  const recheckRefs = async () => {
    const now = await inspectRefs(repoRoot, path, branch, target, missing);
    if (now.head !== proof.head || now.targetHead !== proof.targetHead) throw new Error('changed');
  };
  if (mode === 'keep') {
    // A completed external removal can leave no registration or branch.
    // A moved, shared or quarantined checkout must never look like that case.
    const metadata = async () => {
      if (missing) return null;
      const admin = (await git(path, 'rev-parse', '--absolute-git-dir')).trimEnd();
      if (dirname(admin) !== join(common, 'worktrees') || realpathSync.native(admin) !== admin ||
          !lstatSync(join(path, '.git')).isFile() || lstatSync(join(admin, 'index.lock'), { throwIfNoEntry: false }))
        throw new Error('unsafe');
      const index = lstatSync(join(admin, 'index'), { bigint: true, throwIfNoEntry: false });
      return [admin, directoryIdentity(admin), String(index?.ino), String(index?.ctimeNs), await retainedDirectoryVersion(path)];
    };
    const token = sign(await metadata());
    if (confirmation !== undefined && confirmation !== token) throw new Error('changed');
    grant = await authorize();
    await recheckRefs();
    if (confirmation !== undefined && sign(await metadata()) !== confirmation) throw new Error('changed');
    checkOriginal();
    Object.assign(item, { path, branch });
    if (confirmation === undefined) { item.token = token; return; }
    return { guard: checkOriginal };
  }

  const { head, targetHead } = proof;
  if (!head || !targetHead) throw new Error('changed');
  const readRuns = () => [current()];
  const pin = await discardSelection(run, baseDir, readRuns, undefined, guard);
  const [status, count] = await Promise.all([
    git(path, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all', '--ignored'),
    git(repoRoot, 'rev-list', '--count', targetHead + '..' + head),
  ]);
  const changedFiles = status.split('\0').filter(Boolean).length;
  const unmergedCommits = Number(count.trim());
  if (!/^\d+$/.test(count.trim()) || !Number.isSafeInteger(unmergedCommits)) throw new Error('unsafe');
  const token = sign(pin, changedFiles, unmergedCommits);
  if (confirmation !== undefined && token !== confirmation) throw new Error('changed');
  Object.assign(item, { path, branch, changedFiles, unmergedCommits });
  if (confirmation === undefined) {
    await recheckRefs();
    checkOriginal();
    item.token = token;
    return;
  }
  let clearJournal: (() => void) | undefined;
  try {
    await discardSelection(run, baseDir, readRuns, pin, guard, {
      head, targetHead, targetRef: target,
      beforePrepare: checkOriginal,
      guard: location => checkGit(true, location),
      async renew() { grant = await authorize(); },
      directoryRemoved() { item.worktreeDeleted = true; },
      branchRemoving() { delete item.branchDeleted; },
      branchRemoved() { item.branchDeleted = true; },
      retainJournal(clear) { clearJournal = clear; },
    });
  } catch (error) {
    if (error instanceof CleanupIncomplete) {
      if (!item.worktreeDeleted) delete item.worktreeDeleted;
      throw new Error('partial');
    }
    throw error;
  }
  grant = await authorize();
  if (await git(repoRoot, 'for-each-ref', '--format=%(refname)', 'refs/heads/' + branch)) throw new Error('changed');
  return { guard: () => checkGit(false, undefined), clearJournal };
}
