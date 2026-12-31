import { reviewTarget, targetHead, targetRef } from "../smart-merge-target.ts";
import { assertPublishedTarget, CheckoutConflict, checkTargetAvailable, targetCheckout, assertResolverGitConfig, checkoutDelta, checkoutFields } from "../checkout-sync.ts";
import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { spawn, type ChildProcess } from "node:child_process";
import { finished } from "node:stream/promises";
import { watch as watchDirectory, type FSWatcher, mkdtempSync, copyFileSync, existsSync, lstatSync, mkdirSync, opendirSync, readFileSync, readlinkSync, realpathSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { basename, dirname, join, resolve, win32 } from "node:path";
import { createInterface } from "node:readline";
import {
  MAX_WORKTREE_FILE_DIFF_BATCH,
  WORKTREE_INLINE_DIFF_BYTES,
  WORKTREE_INLINE_MAX_FILES,
} from "../../../core/local-agent-delivery.ts";
import { isMergeOid, pendingPublication, hasCheckoutBackups, type LocalAgentWorktreeInfo } from "../../../core/local-agent-runs.ts";
import type { ManualProof } from "../../../core/manual-merge.ts";
import { normalizeWorktreeRelativePath } from "../../../core/local-agents.ts";
import { execFileAsync, runNativeGit, nativeGitEnv, GIT_TIMEOUT_MS, WORKTREE_BRANCH_PREFIX, runGit, runGitBuffer, runGitOk, directoryIdentity, verifyManagedWorktree, commonGitDirectory, isStrictPhysicalChild } from "./git-primitives.ts";
import { snapshotPathspec, InvalidDiffPath, trackedChanges, applyNumstat } from "./diff.ts";

export interface GitAuthorIdentity {
  name: string;
  email: string;
}

async function readGitAuthorIdentity(repoDir: string): Promise<GitAuthorIdentity | undefined> {
  try {
    const config = await runGit(repoDir, ['config', '-z', '--get-regexp', '^user\\.(name|email)$']);
    // Like git config <key>, the last value in the effective config wins.
    const values = new Map<string, string>();
    for (const row of config.stdout.split('\0')) {
      const newline = row.indexOf('\n');
      if (newline > 0) values.set(row.slice(0, newline), row.slice(newline + 1).trim());
    }
    const name = values.get('user.name');
    const email = values.get('user.email');
    if (name && email) return { name, email };
  } catch { /* missing author config */ }
  return undefined;
}

function authorConfigFlags(identity: GitAuthorIdentity): string[] {
  return ['-c', `user.name=${identity.name}`, '-c', `user.email=${identity.email}`];
}

export async function ensureGitAuthorFlags(repoDir: string): Promise<string[]> {
  const identity = await readGitAuthorIdentity(repoDir);
  return identity ? authorConfigFlags(identity) : ['-c', 'user.name=DSH Octopus', '-c', 'user.email=octopus@local'];
}

async function requireGitAuthorIdentity(repoDir: string): Promise<GitAuthorIdentity> {
  const identity = await readGitAuthorIdentity(repoDir);
  if (!identity) throw new Error('git_identity_missing');
  return identity;
}

interface SnapshotOptions {
  dir: string;
  env: NodeJS.ProcessEnv;
  snapshotAuthorFlags: string[];
}

function isolateObjects(opts: Pick<SnapshotOptions, 'dir' | 'env'>, common: string) {
  const objects = join(opts.dir, 'objects');
  mkdirSync(objects);
  Object.assign(opts.env, { GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: join(common, 'objects') });
}

export async function withMergeWorkspace<T>(repo: string, isolatedObjects: boolean, task: (opts: SnapshotOptions) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-merge-'));
  try {
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', LC_ALL: 'C' };
    if (isolatedObjects) isolateObjects({ dir, env }, await commonGitDirectory(repo));
    return await task({ dir, env, snapshotAuthorFlags: await ensureGitAuthorFlags(repo) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const workspaceGitFlags = ['-c', 'core.hooksPath=' + devNull, '-c', 'core.splitIndex=false', '-c', 'core.fsmonitor=false'];
function workspaceGit(repo: string, args: string[], env: NodeJS.ProcessEnv) {
  return runGit(repo, [...workspaceGitFlags, ...args], GIT_TIMEOUT_MS, env);
}

const IDENTITY_ENV_KEYS = ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL'] as const;

function commitTreeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const key of IDENTITY_ENV_KEYS) delete clean[key];
  return clean;
}

function commitTreeFlags(authorFlags: string[]): string[] {
  return ['-c', 'commit.gpgSign=false', ...authorFlags];
}

async function commitTree(repo: string, env: NodeJS.ProcessEnv, authorFlags: string[], args: string[]): Promise<string> {
  return (await workspaceGit(repo, [...commitTreeFlags(authorFlags), 'commit-tree', ...args], commitTreeEnv(env))).stdout.trim();
}

async function verifyCommitIdentity(repo: string, env: NodeJS.ProcessEnv, commit: string, expected: GitAuthorIdentity): Promise<void> {
  const output = (await workspaceGit(repo, ['show', '-s', '--format=%an%x00%ae%x00%cn%x00%ce', commit], env)).stdout.replace(/\r?\n$/, '');
  const [authorName, authorEmail, committerName, committerEmail] = output.split('\0');
  if (authorName !== expected.name || authorEmail !== expected.email ||
      committerName !== expected.name || committerEmail !== expected.email) {
    throw new Error('git_identity_mismatch');
  }
}

async function snapshotTree(repo: string, head: string, specs: string[], opts: SnapshotOptions, staged = true) {
  const index = join(mkdtempSync(join(opts.dir, 'snapshot-')), 'index');
  const indexGit = (args: string[]) => workspaceGit(repo, args, { ...opts.env, GIT_INDEX_FILE: index });
  await indexGit(['read-tree', head]);
  // Keep force-added ignored files that are tracked only in the real index.
  if (staged) {
    const added = await workspaceGit(repo, ['diff', '--cached', '--no-renames', '--name-only', '--diff-filter=A', '-z', head, ...specs], opts.env);
    const present = added.stdout.split('\0').filter(p => p && lstatSync(join(repo, p), { throwIfNoEntry: false }));
    for (let i = 0; i < present.length; i += 128) {
      await indexGit(['--literal-pathspecs', 'add', '-f', '--', ...present.slice(i, i + 128)]);
    }
  }
  await indexGit(['add', '-A', ...specs]);
  return (await indexGit(['write-tree'])).stdout.trim();
}

async function mergeTrees(repo: string, base: string, ours: string, theirs: string, opts: SnapshotOptions) {
  let output: string;
  let conflicted = false;
  try {
    output = (await workspaceGit(repo, ['merge-tree', '--write-tree', '--name-only', '-z', `--merge-base=${base}`, ours, theirs], opts.env)).stdout;
  } catch (err) {
    const { code, stdout } = err as { code?: number; stdout?: string };
    if (code !== 1 || !/^[0-9a-f]{40,64}\0/.test(stdout ?? '')) throw err;
    conflicted = true;
    output = stdout!;
  }
  // The first empty path separates literal conflict names from Git messages.
  const fields = output.split('\0');
  const tree = fields.shift()!;
  if (!isMergeOid(tree)) throw new Error('invalid_merge_tree');
  return { tree, conflicts: [...new Set(fields.slice(0, fields.indexOf('')))], conflicted };
}

async function remainingConflictMarkers(repo: string, tree: string, paths: string[], env: NodeJS.ProcessEnv) {
  try {
    // Only match actual Git conflict boundaries (<<<<<<< / >>>>>>> / |||||||) so
    // standalone Markdown Setext headings ("=======") are never misclassified as conflicts.
    const result = await workspaceGit(repo, ['--literal-pathspecs', 'grep', '--no-color', '-I', '-l', '-z', '-E',
      '-e', '^<{7,}( |$)', '-e', '^>{7,}( |$)', '-e', '^[|]{7,}( |$)', tree, '--', ...paths], env);
    return result.stdout.split('\0').filter(Boolean).map(path => path.slice(tree.length + 1));
  } catch (err) {
    if ((err as { code?: number }).code === 1) return [];
    throw err;
  }
}

async function verifyIntegrationCheckout(info: LocalAgentWorktreeInfo, target = 'HEAD') {
  await verifyManagedWorktree({ ...info, status: 'active' });
  const shared = [['--show-toplevel'], ['--git-common-dir'], ['--git-path', 'hooks']];
  const [root, common, rootHooks, main, targetTree] = await checkoutFields(info.repoRoot, [
    ...shared, [target], [target + '^{tree}'],
  ]);
  const [path, workerCommon, workerHooks, admin, indexPath, head, headTree, ref] = await checkoutFields(info.path, [
    ...shared, ['--absolute-git-dir'], ['--git-path', 'index'], ['HEAD'], ['HEAD^{tree}'], ['--symbolic-full-name', 'HEAD'],
  ]);
  if (!common || !admin || !indexPath || !rootHooks || !workerHooks || !head || !headTree || !main || !targetTree ||
      root !== info.repoRoot || path !== info.path || realpathSync(info.repoRoot) !== info.repoRoot ||
      workerCommon !== common || ref !== 'refs/heads/' + info.branch ||
      dirname(admin) !== join(common, 'worktrees') || realpathSync(admin) !== admin ||
      indexPath !== join(admin, 'index') || !lstatSync(join(info.path, '.git')).isFile() ||
      !lstatSync(join(admin, 'gitdir')).isFile() ||
      readFileSync(join(admin, 'gitdir'), 'utf8').trimEnd() !== join(info.path, '.git'))
    throw new Error('checkout_changed');
  return { common, admin, indexPath, head, headTree, main, targetTree, hooks: [rootHooks, workerHooks] };
}

/** A decision is valid only for this source, destination and pair of checkouts. */
export class MergeDecisionRequired extends Error {
  sourceIndices?: number[];
  readonly outcome: 'diverged' | 'conflict';
  readonly paths: string[];
  readonly snapshot: string;
  readonly common: string;
  constructor(outcome: 'diverged' | 'conflict', paths: string[], snapshot: string, common: string) {
    super(outcome);
    this.outcome = outcome;
    this.paths = paths;
    this.snapshot = snapshot;
    this.common = common;
  }
}

function assertNoRepositoryChecks(directories: string[]) {
  // Publishing a reviewed commit must not silently bypass project hooks.
  for (const hooks of directories) {
    if (['pre-commit', 'prepare-commit-msg', 'commit-msg', 'pre-merge-commit'].some(name => {
      const file = statSync(join(hooks, name), { throwIfNoEntry: false });
      return file?.isFile() && (process.platform === 'win32' || (file.mode & 0o111) !== 0);
    })) throw new Error('repository_checks_required');
  }
}

/** Build the review from Git objects. Rebuilding a dirty snapshot may give it a
 * different commit timestamp, so bind the decision to tree, index and parent IDs. */
async function integrationSource(info: LocalAgentWorktreeInfo, opts: SnapshotOptions, mode: 'inspect' | 'plan' | 'recheck' = 'plan',
  name?: string, observe?: ObserveDirectory) {
  if (!info.directoryIdentity || !isMergeOid(info.baseCommit) ||
      (info.baselineCommit !== undefined && !isMergeOid(info.baselineCommit)))
    throw new Error('uncertain_baseline');
  await assertResolverGitConfig(info.repoRoot);
  await assertResolverGitConfig(info.path);
  // Review always compares the working snapshot to the recorded baseline.
  // A default branch is optional context, never authority to publish.
  const target = name ? { name, ref: targetRef(name), oid: await targetHead(info.repoRoot, name) }
    : await reviewTarget(info).catch(error => {
      if (mode !== 'inspect' || !(error instanceof Error) ||
          !['target_required', 'target_changed', 'invalid_target'].includes(error.message)) throw error;
      return { name: '', ref: '', oid: info.baselineCommit ?? info.baseCommit };
    });
  const { common, admin, indexPath, head, headTree, main, targetTree, hooks } =
    await verifyIntegrationCheckout(info, target.oid);
  // The linked worktree's index lives outside the moved directory. Watch
  // its parent before checking locks and reading the index for removal.
  if (observe) {
    const st = lstatSync(admin, { bigint: true });
    observe(admin, st.dev, st.ino);
  }
  if (existsSync(indexPath + '.lock') || existsSync(join(admin, 'locked')) || existsSync(join(admin, 'HEAD.lock')) ||
      !lstatSync(indexPath).isFile() || realpathSync(indexPath) !== indexPath) throw new Error('git_lock_busy');
  if (mode !== 'plan') isolateObjects(opts, common);
  const git = (cwd: string, args: string[]) => workspaceGit(cwd, args, opts.env).then(r => r.stdout);
  if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'].some(p => existsSync(join(admin, p))))
    throw new Error('worker_git_operation_in_progress');
  const ancestor = (a: string, b: string) => a === b || runGitOk(info.path, ['merge-base', '--is-ancestor', a, b]);
  if (!await ancestor(info.baseCommit, head)) throw new Error('base_changed');
  if (name && main !== info.baseCommit && !await runGitOk(info.path, ['merge-base', info.baseCommit, main]))
    throw new Error('unrelated_target');
  let base = info.baselineCommit || info.baseCommit;
  if (base !== info.baseCommit && ((await git(info.path, ['rev-parse', base + '^'])).trim() !== info.baseCommit ||
      !await ancestor(base, head))) throw new Error('base_changed');
  if (mode !== 'inspect' && head !== main && base !== main && await ancestor(main, head) && await ancestor(base, main)) base = main;

  // Check the exact index bytes used for the snapshot. A fresh private index
  // makes Git reread working files even when their stat cache looks unchanged.
  const indexFile = join(opts.dir, 'review-index');
  copyFileSync(indexPath, indexFile);
  const indexEnv = { ...opts.env, GIT_INDEX_FILE: indexFile };
  await assertOrdinaryIndex(info.path, indexEnv);
  const index = (await workspaceGit(info.path, ['write-tree'], indexEnv)).stdout.trim();
  const tree = await snapshotTree(info.path, head, await snapshotPathspec(info), { ...opts, env: indexEnv }, index !== headTree);
  if (mode !== 'inspect' && index !== tree && index !== headTree) throw new Error('partial_staging');
  const paths = async (a: string, b: string) =>
    (await git(info.path, ['diff', '--no-renames', '--name-only', '-z', a, b])).split('\0').filter(Boolean);
  // A pin compares object IDs. Listing their changed paths a second time adds no evidence.
  const changedPaths = mode === 'recheck' ? [] : await paths(base, tree);
  if (changedPaths.some(p => p.includes('\uFFFD'))) throw new Error('unsupported_path_encoding');

  const destination = target.ref ? await targetCheckout(info.repoRoot, target.ref) : { checkout: null, identity: '' };
  const snapshot = createHash('sha256').update(JSON.stringify([common, directoryIdentity(common), info.repoRoot, directoryIdentity(info.repoRoot), info.path, info.branch,
    info.directoryIdentity, directoryIdentity(admin), undefined, info.baseCommit, info.baselineCommit, info.baseBranch, base, target.ref, destination, main, targetTree, head, tree, index])).digest('hex');
  return { common, adminId: directoryIdentity(admin), git, destination, targetBranch: target.name, targetRef: target.ref, main, base, head, headTree, tree, index, paths, changedPaths, targetTree, hooks, snapshot };
}

const REVIEW_DIFF_FLAGS = ['diff', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short'];

export interface RootReviewPatch {
  bytes: Buffer;
  binary: boolean;
  tooLarge: boolean;
}

export interface RootInlineFileDiff {
  path: string;
  targetBinary: boolean;
  workerBinary: boolean;
  targetDiff: string;
  workerDiff: string;
}

function validateDiffPath(path: string, changedPaths: readonly string[]): void {
  if (typeof path !== 'string' || !changedPaths.includes(path) || win32.isAbsolute(path) || /^[A-Za-z]:/.test(path) ||
      path.split(/[\\/]/).some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
    throw new InvalidDiffPath('invalid_diff_path');
  }
}

async function readReviewPatch(
  repoPath: string,
  env: NodeJS.ProcessEnv,
  base: string,
  to: string,
  filePath: string,
): Promise<RootReviewPatch> {
  if (base === to) return { bytes: Buffer.alloc(0), binary: false, tooLarge: false };
  // A literal file path also matches descendants when one side is a directory.
  const specs = [':(top,literal)' + filePath, ':(top,exclude,literal)' + filePath + '/'];
  try {
    const bytes = await runGitBuffer(repoPath, [...workspaceGitFlags, ...REVIEW_DIFF_FLAGS, '--full-index', base, to, '--', ...specs],
      GIT_TIMEOUT_MS, env);
    if (bytes.includes(0) || !isUtf8(bytes)) return { bytes: Buffer.alloc(0), binary: true, tooLarge: false };
    return { bytes, binary: bytes.includes('\nBinary files '), tooLarge: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
    return { bytes: Buffer.alloc(0), binary: false, tooLarge: true };
  }
}

export function inspectRootMerge(info: LocalAgentWorktreeInfo, options?: { includeDiff?: boolean }) {
  return withMergeWorkspace(info.repoRoot, false, async opts => {
    const { snapshot, targetBranch, targetRef, main, base, head, tree, changedPaths, git } = await integrationSource(info, opts, 'inspect');
    const fileMap = trackedChanges(await git(info.path, [...REVIEW_DIFF_FLAGS, '--name-status', '-z', base, tree]));
    applyNumstat(fileMap, await git(info.path, [...REVIEW_DIFF_FLAGS, '--numstat', '-z', base, tree]));
    const files = [...fileMap.values()];

    let inlineDiffs: RootInlineFileDiff[] | undefined;
    if (options?.includeDiff !== false && changedPaths.length > 0 && changedPaths.length <= WORKTREE_INLINE_MAX_FILES) {
      const collected: RootInlineFileDiff[] = [];
      let combinedBytes = 0;
      let fitsInline = true;
      for (const filePath of changedPaths) {
        try {
          validateDiffPath(filePath, changedPaths);
        } catch {
          fitsInline = false;
          break;
        }
        const target = await readReviewPatch(info.path, opts.env, base, main, filePath);
        const worker = await readReviewPatch(info.path, opts.env, base, tree, filePath);
        if (target.tooLarge || worker.tooLarge) {
          fitsInline = false;
          break;
        }
        combinedBytes += target.bytes.length + worker.bytes.length;
        if (combinedBytes > WORKTREE_INLINE_DIFF_BYTES) {
          fitsInline = false;
          break;
        }
        collected.push({
          path: filePath,
          targetBinary: target.binary,
          workerBinary: worker.binary,
          targetDiff: target.bytes.toString('utf8'),
          workerDiff: worker.bytes.toString('utf8'),
        });
      }
      if (fitsInline && collected.length > 0) inlineDiffs = collected;
    }

    return {
      snapshot,
      ...(targetRef ? { targetBranch, targetRef, targetCommit: main } : { baselineOnly: true }),
      base,
      workerHead: head,
      changedPaths,
      files,
      ...(inlineDiffs ? { inlineDiffs } : {}),
    };
  });
}

function reviewPin(source: Awaited<ReturnType<typeof integrationSource>>, expected: string) {
  const { snapshot, targetBranch, targetRef, main, base, head } = source;
  if (snapshot !== expected) throw new Error('snapshot_changed');
  return { snapshot, ...(targetRef ? { targetBranch, targetRef, targetCommit: main } : { baselineOnly: true }),
    base, workerHead: head };
}

export interface RootReviewBatch {
  pin: ReturnType<typeof reviewPin>;
  paths: readonly string[];
  readFile(path: string): Promise<{ path: string; target: RootReviewPatch; worker: RootReviewPatch }>;
}

/** Keep the private Git objects alive for the visitor, validating even paths it skips. */
export function withRootReviewBatch<T>(
  info: LocalAgentWorktreeInfo,
  expected: string,
  paths: readonly string[],
  visit: (batch: RootReviewBatch) => Promise<T>,
) {
  return withMergeWorkspace(info.repoRoot, false, async opts => {
    const source = await integrationSource(info, opts, 'inspect');
    const pin = reviewPin(source, expected);
    const { changedPaths, base, main, tree } = source;
    if (!paths.length || paths.length > MAX_WORKTREE_FILE_DIFF_BATCH) throw new InvalidDiffPath('invalid_diff_path');
    const allowed = new Set(paths);
    if (allowed.size !== paths.length) throw new InvalidDiffPath('invalid_diff_path');
    for (const filePath of paths) validateDiffPath(filePath, changedPaths);
    return visit({
      pin, paths,
      async readFile(filePath) {
        if (!allowed.has(filePath)) throw new InvalidDiffPath('invalid_diff_path');
        const target = await readReviewPatch(info.path, opts.env, base, main, filePath);
        const worker = await readReviewPatch(info.path, opts.env, base, tree, filePath);
        return { path: filePath, target, worker };
      },
    });
  });
}

export async function rootReviewDiff(
  info: LocalAgentWorktreeInfo,
  expected: string,
  pathOrPaths?: string | readonly string[],
) {
  if (pathOrPaths !== undefined) {
    const paths = typeof pathOrPaths === 'string' ? [pathOrPaths] : pathOrPaths;
    return withRootReviewBatch(info, expected, paths, async ({ pin, readFile }) => {
      if (typeof pathOrPaths === 'string') return { pin, ...await readFile(pathOrPaths) };
      const fileDiffs = [];
      for (const path of paths) fileDiffs.push(await readFile(path));
      return { pin, fileDiffs };
    });
  }
  return withMergeWorkspace(info.repoRoot, false, async opts => {
    const source = await integrationSource(info, opts, 'inspect');
    const pin = reviewPin(source, expected);
    const { git, base, tree } = source;
    const files = trackedChanges(await git(info.path, [...REVIEW_DIFF_FLAGS, '--name-status', '-z', base, tree]));
    applyNumstat(files, await git(info.path, [...REVIEW_DIFF_FLAGS, '--numstat', '-z', base, tree]));
    return { pin, files: [...files.values()] };
  });
}

export function recheckRootMerge(info: LocalAgentWorktreeInfo, expected: string, name: string) {
  return withMergeWorkspace(info.repoRoot, false, async opts => {
    const { snapshot, hooks } = await integrationSource(info, opts, 'recheck', name);
    if (snapshot !== expected) throw new Error('snapshot_changed');
    assertNoRepositoryChecks(hooks);
  });
}

export async function reviewPlan(info: LocalAgentWorktreeInfo, opts: SnapshotOptions, reviewed?: Awaited<ReturnType<typeof integrationSource>>) {
  const manual = !!reviewed;
  const { common, git, main, base, head, headTree, tree, index, paths, changedPaths, targetTree, hooks, snapshot } =
    reviewed ?? await integrationSource(info, opts);
  if (!changedPaths.length) throw new Error('no_changes');
  // Only planning needs adoption evidence. Reuse a diff only within this pinned pair of objects.
  const different = new Set(base === main ? changedPaths : await paths(main, tree));
  const present = changedPaths.filter(p => !different.has(p));
  const external = present.length === changedPaths.length;
  if (info.preparedConflictPaths?.length) {
    const marked = await remainingConflictMarkers(info.path, tree, info.preparedConflictPaths, opts.env);
    if (marked.length) throw new MergeDecisionRequired('conflict', marked, snapshot, common);
  }
  let mergedTree = targetTree;
  if (!external && base === main && !info.baselineCommit) {
    // No target edits or synced baseline to reconcile. The inspected tree
    // already describes the complete candidate, including new files.
    mergedTree = tree;
  } else if (!external) {
    const source = tree === headTree ? head : await commitTree(info.path, opts.env, opts.snapshotAuthorFlags,
      [tree, '-p', head, '-m', 'Worktree merge snapshot']);
    const origin = base === info.baselineCommit ? info.baseCommit : base;
    const moved = new Set(origin === main ? [] : await paths(origin, main));
    // A partially adopted patch needs history checks only on its remaining paths.
    const adopted = new Set(present);
    const pending = manual ? changedPaths.filter(p => !adopted.has(p)) : changedPaths;
    const overlap = pending.filter(p => moved.has(p));
    // Explicit manual selection can compose disjoint edits on a synchronized
    // baseline. merge-tree still uses that exact baseline as the three-way base.
    const revised = (!manual && (base !== info.baseCommit || present.length > 0)) ||
      (head !== base && await runGitOk(info.repoRoot, ['merge-base', '--is-ancestor', head, main]));
    const decision = (outcome: 'diverged' | 'conflict', paths: string[]) =>
      new MergeDecisionRequired(outcome, paths, snapshot, common);
    if (overlap.length && revised) throw decision('diverged', overlap);
    // A copied patch can be revised or reverted without retaining worker ancestry.
    // Limit by commits touching the worker paths so unrelated history cannot hide a revert.
    if (base !== main) {
      // Refuse when the bounded history scan cannot establish coverage.
      if (pending.length > 256) throw decision('diverged', pending);
      const history = (await git(info.repoRoot, ['--literal-pathspecs', 'rev-list', '--first-parent', '--max-count=17',
        base + '..' + main, '--', ...pending])).trim().split('\n').filter(Boolean);
      if (history.length > 16) throw decision('diverged', pending);
      for (const commit of history.slice(1)) {
        const diff = async (other: string) => new Set((await git(info.repoRoot, ['--literal-pathspecs', 'diff',
          '--no-renames', '--name-only', '-z', commit, other, '--', ...pending])).split('\0'));
        const differentFromWorker = await diff(tree);
        const differentFromBase = await diff(base);
        const revisedPaths = pending.filter(p => !differentFromWorker.has(p) || (!moved.has(p) && differentFromBase.has(p)));
        if (revisedPaths.length) throw decision('diverged', revisedPaths);
      }
    }
    const merged = await mergeTrees(info.repoRoot, base, main, source, opts);
    if (merged.conflicted) throw decision('conflict', merged.conflicts);
    if (!manual && overlap.length) throw decision('diverged', overlap);
    mergedTree = merged.tree;
  }
  const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
  if (!external) {
    if (mergedTree === targetTree) throw new Error('already_merged');
    assertNoRepositoryChecks(hooks);
    try { await git(info.repoRoot, [...args, '--check', main, mergedTree]); }
    catch { throw new Error('diff_check_failed'); }
    const dirtyBaseline = info.baselineCommit && base === info.baselineCommit;
    // A clean three-way merge may have a different preimage on main. Verify that its
    // changes are confined to the paths from the inspected worktree.
    if (dirtyBaseline || manual) {
      const scope = new Set(changedPaths);
      const published = mergedTree === tree ? different : await paths(main, mergedTree);
      for (const path of published) if (!scope.has(path)) throw new Error('integration_diff_changed');
    }
  }
  return { main, worker: head, tree, index, mergedTree, external };
}

async function assertOrdinaryIndex(cwd: string, env = process.env, untracked: 'none' | 'all' | 'non-ignored' = 'none') {
  const args = ['ls-files', '-v', '--stage', '-z'];
  if (untracked !== 'none') args.push('--others');
  if (untracked === 'non-ignored') args.push('--exclude-standard');
  const files = await workspaceGit(cwd, args, env);
  const unmerged = files.stdout.split('\0').filter(row => /^. [0-7]{6} [a-f0-9]+ [123]\t/.test(row));
  if (unmerged.length) throw new CheckoutConflict([...new Set(unmerged.map(row => row.slice(row.indexOf('\t') + 1)))]);
  const others: string[] = [];
  for (const row of files.stdout.split('\0')) {
    if (untracked !== 'none' && row.startsWith('? ')) others.push(row.slice(2));
    else if (row && (!row.startsWith('H ') || row.startsWith('H 160000'))) throw new Error('unsupported_index');
  }
  return others;
}


export function coverageRetentionPath(baseDir: string, path: string, identity: string) {
  const key = createHash('sha256').update(JSON.stringify([resolve(path), identity])).digest('hex');
  return join(dirname(baseDir), 'ai-covered-worktrees', key);
}

// Keep an identity-bound marker outside the checkout even when the tracker
// archives or evicts its receipt. TTL must never treat that checkout as unused.
export function retentionPath(baseDir: string, path: string, identity: string) {
  return join(dirname(baseDir), 'manual-merge-retained', basename(coverageRetentionPath(baseDir, path, identity)));
}

export function markManualRetention(baseDir: string, tree: LocalAgentWorktreeInfo) {
  if (directoryIdentity(tree.path) !== tree.directoryIdentity) throw new Error('checkout_changed');
  mkdirSync(retentionPath(baseDir, tree.path, tree.directoryIdentity), { recursive: true, mode: 0o700 });
}

export function assertCleanupAllowed(baseDir: string, path: string, manual = false) {
  if (!manual && existsSync(retentionPath(baseDir, path, directoryIdentity(path)))) throw new Error('manual_receipt_required');
  if (lstatSync(coverageRetentionPath(baseDir, path, directoryIdentity(path)), { throwIfNoEntry: false }))
    throw new Error('ai_covered_retained');
}

// Transfer only the final commit and its reachable delta. Intermediate trees,
// rejected files and per-worker snapshot commits stay in the private store.
async function importCandidate(repo: string, env: NodeJS.ProcessEnv, main: string, commit: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const options = { cwd: repo, timeout: GIT_TIMEOUT_MS, windowsHide: true, signal, killSignal: 'SIGKILL' as const };
  const children: ChildProcess[] = [];
  const pending: Promise<void>[] = [];
  let failed = false;
  function fail() {
    if (failed) return;
    failed = true;
    for (const child of children) {
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }
  function watch(child: ChildProcess) {
    children.push(child);
    child.on('error', fail);
    pending.push(new Promise<void>(resolve => child.once('close', (code, exitSignal) => {
      if (code !== 0 || exitSignal) fail();
      resolve();
    })));
    if (!child.pid) throw new Error('candidate_import_failed');
  }

  try {
    const pack = spawn('git', ['pack-objects', '--revs', '--stdout', '--quiet'],
      { ...options, env, stdio: ['pipe', 'pipe', 'ignore'] });
    watch(pack);
    try {
      watch(spawn('git', ['unpack-objects', '-q'], { ...options, stdio: [pack.stdout, 'ignore', 'ignore'] }));
    } finally {
      // Unpack owns the read end. Keeping a copy would hide an early reader exit from pack.
      pack.stdout.destroy();
    }
    pending.push(finished(pack.stdin, { readable: false }).catch(fail));
    pack.stdin.end(commit + '\n^' + main + '\n');
  } catch {
    fail();
  }
  await Promise.all(pending);
  signal.throwIfAborted();
  if (failed) throw new Error('candidate_import_failed');
}

export async function withManualCandidate<T>(
  members: { worktree: LocalAgentWorktreeInfo; snapshot?: string }[], name: string, message: string | undefined,
  signal: AbortSignal, accept: (candidate: {
    main: string; commit: string; tree: string; paths: string[]; snapshots: string[];
    sources: Pick<ManualProof, 'head' | 'tree' | 'index' | 'adminId' | 'seal'>[];
    destination: Awaited<ReturnType<typeof targetCheckout>>; common: string;
    review(): Promise<{ diff: string } | { diffOmitted: true }>;
    stats(): Promise<{ additions: number; deletions: number } | undefined>;
    persist(): Promise<void>;
  }) => Promise<T>) {
  if (!members.length) throw new Error('empty_selection');
  const repo = members[0]!.worktree.repoRoot;
  return withMergeWorkspace(repo, true, async opts => {
    const publicationIdentity = await requireGitAuthorIdentity(repo);
    const publicationAuthorFlags = authorConfigFlags(publicationIdentity);
    // Inspect every member before combining the selected snapshots.
    const sources: Awaited<ReturnType<typeof integrationSource>>[] = [];
    for (const member of members) {
      const source = await integrationSource(member.worktree, opts, 'plan', name);
      const first = sources[0];
      if (first && first.common !== source.common) throw new Error('different_repositories');
      if ((member.snapshot && source.snapshot !== member.snapshot) || (first && (first.main !== source.main || first.targetRef !== source.targetRef))) throw new Error('snapshot_changed');
      sources.push(source);
    }
    await checkTargetAvailable(repo, name);
    const main = sources[0]!.main;
    let candidate = main;

    const git = (args: string[]) => workspaceGit(repo, args, opts.env).then(r => r.stdout.trim());
    for (const [i, member] of members.entries()) {
      const plan = await reviewPlan(member.worktree, opts, sources[i]!).catch(error => {
        if (error instanceof MergeDecisionRequired) error.sourceIndices = [i];
        throw error;
      });
      if (plan.external) throw new Error('already_merged');
      let tree = plan.mergedTree;
      if (candidate !== main) {
        const patch = await commitTree(repo, opts.env, opts.snapshotAuthorFlags,
          [tree, '-p', main, '-m', 'Selected worktree']);
        const merged = await mergeTrees(repo, main, candidate, patch, opts);
        if (merged.conflicted) {
          const error = new MergeDecisionRequired('conflict', merged.conflicts, sources[i]!.snapshot, sources[i]!.common);
          const paths = new Set(merged.conflicts);
          error.sourceIndices = sources.slice(0, i + 1).flatMap((s, j) =>
            j === i || s.changedPaths.some(p => paths.has(p)) ? [j] : []);
          throw error;
        }
        tree = merged.tree;
      }
      candidate = await commitTree(repo, opts.env, publicationAuthorFlags,
        [tree, '-p', main, '-m', message ?? ('Integrate ' + members.map(m => m.worktree.branch).join(', '))]);
    }
    if (candidate !== main) await verifyCommitIdentity(repo, opts.env, candidate, publicationIdentity);
    if (candidate !== main && members.length > 1) await git(['diff', '--check', main, candidate]);
    if (candidate !== main && sources[0]!.destination.checkout) {
      // Only the final combined delta matters. The real publisher repeats this
      // check under the publication lock.
      const { targetRef, targetBranch, destination } = sources[0]!;
      const { checkout, identity } = await targetCheckout(repo, targetRef);
      if (!checkout || checkout !== destination.checkout || identity !== destination.identity) throw new Error('checkout_changed');
      if (await targetHead(repo, targetBranch) !== main) throw new Error('target_changed');
      await checkoutDelta(repo, main, candidate, checkout, opts.env);
    }
    const first = sources[0]!;
    const paths = await first.paths(main, candidate);
    if (!paths.length) throw new Error('already_merged');
    const scope = new Set(sources.flatMap(s => s.changedPaths));
    if (paths.some(p => !scope.has(p))) throw new Error('integration_diff_changed');
    return accept({ main, commit: candidate, tree: await git(['rev-parse', candidate + '^{tree}']), paths, common: first.common, destination: first.destination,
      snapshots: sources.map(s => s.snapshot),
      sources: sources.map(({ head, tree, index, adminId }) => ({ head, tree, index, adminId })),
      review: () => readCombinedPatch(repo, main, candidate, opts.env),
      async stats() {
        const raw = await git([...REVIEW_DIFF_FLAGS, '--numstat', '-z', main, candidate]);
        let additions = 0, deletions = 0;
        for (const row of raw.split('\0').filter(Boolean)) {
          const match = /^(\d+)\t(\d+)\t/.exec(row);
          if (!match) return; // Binary changes have no line counts.
          additions += Number(match[1]);
          deletions += Number(match[2]);
        }
        return { additions, deletions };
      },
      persist: () => importCandidate(repo, opts.env, main, candidate, signal) });
  });
}

const inFlightWorktreeRemovals = new Map<string, Promise<void>>();

export function withWorktreePathLock(worktreePath: string, task: () => Promise<void>): Promise<void> {
  const key = resolve(worktreePath);
  const previous = inFlightWorktreeRemovals.get(key);
  const current = (previous ? previous.catch(() => {}) : Promise.resolve()).then(task);
  const tracked = current.finally(() => {
    if (inFlightWorktreeRemovals.get(key) === tracked) {
      inFlightWorktreeRemovals.delete(key);
    }
  });
  inFlightWorktreeRemovals.set(key, tracked);
  return tracked;
}

export async function assertSoleBranchCheckout(repo: string, branch: string, expected: string | null) {
  const args = ['worktree', 'list', '--porcelain', '-z'];
  const list = await workspaceGit(repo, args, process.env);
  const records = list.stdout.split('\0\0').filter(row => row.split('\0').includes('branch refs/heads/' + branch));
  if (records.length > 1 || records.some(row => expected === null || row.split('\0')[0] !== 'worktree ' + expected))
    throw new Error('branch_checked_out_elsewhere');
}

export type CleanupCheck = () => void | Promise<void>;
export type ManualCleanupMode = 'cleanup' | 'release' | 'expiry';
type CleanupTransaction = {
  expiry?: boolean;
  guard(location?: string): void;
  finish(): Promise<void>;
  onRemoved(): void;
  session?: {
    head: string;
    directoryRemoved(): void;
    beforeRestore(location: string): Promise<void>;
    retainJournal(clear: () => void): void;
  };
};

export class CleanupIncomplete extends Error {
  constructor(reason: 'cleanup_quarantined' | 'cleanup_branch_pending' | 'cleanup_unconfirmed' | 'cleanup_receipt_pending') { super(reason); }
}

export type ObserveDirectory = (path: string, dev: bigint, ino: bigint) => void;

// A move doesn't revoke a writer's fd, dirfd or cwd. This supplements the
// watched snapshot check with references visible to our user. Linux can hide
// individual processes even for the same uid (e.g. non-dumpable services).
// Treat even read-only references as busy. Never open the referenced files.
async function assertQuarantineIdle(root: string, admin: string) {
  const uid = process.geteuid?.();
  const deadline = performance.now() + 500;
  let entries = 0, self = false;
  async function* numbers(path: string) {
    const dir = opendirSync(path);
    try {
      for (let entry; (entry = dir.readSync());) {
        if (++entries > 65_536 || performance.now() >= deadline) throw new Error();
        if (entries % 256 === 0) await new Promise<void>(resolve => setImmediate(resolve));
        if (/^\d+$/.test(entry.name)) yield entry.name;
      }
    } finally { dir.closeSync(); }
  }
  function checkLink(link: string) {
    const target = readlinkSync(link);
    if (target === root || target.startsWith(root + '/') || target === admin || target.startsWith(admin + '/'))
      throw new Error();
  }
  try {
    if (process.platform !== 'linux' || uid === undefined) throw new Error();
    for await (const pid of numbers('/proc')) {
      const proc = '/proc/' + pid;
      if (lstatSync(proc + '/fd', { throwIfNoEntry: false })?.uid !== uid) continue;
      const own = pid === String(process.pid);
      try {
        try { checkLink(proc + '/cwd'); }
        catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          // Tasks can lose cwd before their last descriptor closes. Still
          // inspect any remaining descriptors. Never skip our own process.
          if (own || code !== 'ENOENT') throw error;
        }
        for await (const fd of numbers(proc + '/fd')) {
          const link = proc + '/fd/' + fd;
          try { checkLink(link); }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || lstatSync(link, { throwIfNoEntry: false })) throw error;
          }
        }
        if (own) self = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (!own && (code === 'EACCES' || code === 'EPERM')) continue;
        if (own || (code !== 'ENOENT' && code !== 'ESRCH') || lstatSync(proc, { throwIfNoEntry: false })) throw error;
      }
    }
    if (!self || performance.now() >= deadline) throw new Error();
  } catch {
    // Neither procfs errors nor link targets may reach logs or receipts.
    throw new Error('checkout_changed');
  }
}

// Linux directory watches also report writes through descriptors opened
// before the move. Subscribe before reading each directory, never recursively.
// Bound both libuv handles and their lifetime inside the prepared transaction.
const MAX_QUARANTINE_WATCHES = 4096;
function watchQuarantine(root: string) {
  const watchers: FSWatcher[] = [];
  let admin: string | undefined;
  const deadline = performance.now() + GIT_TIMEOUT_MS;
  let invalid = false;
  const invalidate = () => { invalid = true; };
  const close = () => {
    clearTimeout(timer);
    for (const watcher of watchers.splice(0)) watcher.close();
  };
  const timer = setTimeout(() => { invalidate(); close(); }, GIT_TIMEOUT_MS);
  timer.unref();
  const check = () => {
    if (invalid || performance.now() >= deadline) throw new Error('checkout_changed');
  };
  const observe: ObserveDirectory = (path, dev, ino) => {
    check();
    if (watchers.length >= MAX_QUARANTINE_WATCHES) throw new Error('watch_limit');
    const physical = () => {
      const st = lstatSync(path, { bigint: true });
      if (!st.isDirectory() || st.dev !== dev || st.ino !== ino || realpathSync.native(path) !== path)
        throw new Error('checkout_changed');
    };
    physical();
    const watcher = watchDirectory(path, { persistent: false, recursive: false }, invalidate);
    watchers.push(watcher);
    watcher.on('error', invalidate).on('close', invalidate);
    physical();
    // Only the private Git directory is watched outside the checkout.
    if (path !== root && !path.startsWith(root + '/')) admin = path;
  };
  return {
    observe, check, close,
    async checkHandles() {
      if (!admin) throw new Error('checkout_changed');
      await assertQuarantineIdle(root, admin);
    },
    async drain() {
      // Allow an I/O poll even when the last stat completed in a poll callback.
      await new Promise<void>(resolve => setImmediate(() => setImmediate(resolve)));
      if (!watchers.length) throw new Error('watch_unavailable');
      check();
    },
  };
}

// A failure before removal may return only the same registered directory to
// an empty original location. A replacement or ambiguous move keeps the log.
async function quarantineCheckout(info: LocalAgentWorktreeInfo, check: CleanupCheck,
  validate: (moved: string, observe?: ObserveDirectory) => Promise<void>, transaction: CleanupTransaction) {
  await assertSoleBranchCheckout(info.repoRoot, info.branch, info.path);
  const git = (args: string[]) => transaction.session ? runNativeGit(info.repoRoot, args) :
    workspaceGit(info.repoRoot, args, process.env);
  const dir = mkdtempSync(join(dirname(info.path), '.manual-cleanup-'));
  const path = join(dir, basename(info.path));
  const log = join(dir, 'cleanup.json');
  const journal = { original: info.path, quarantined: path, branch: info.branch, identity: info.directoryIdentity,
    head: transaction.session?.head ?? info.mergedSourceCommit ?? info.baselineCommit ?? info.baseCommit, commit: info.mergeCommit,
    batchId: info.agentMerge?.batchId };
  const clear = () => { unlinkSync(log); rmdirSync(dir); };
  let removing = false, committed = false;
  try {
    writeFileSync(log, JSON.stringify(journal), { flag: 'wx', mode: 0o600 });
    transaction.guard(info.path);
    await git(['worktree', 'move', info.path, path]);
    await validate(path);
    await check();
    const monitor = watchQuarantine(path);
    try {
      // Git checks the worker HEAD, even for a snapshot published by squash.
      // Status only selects the flag. The watched validation below must still
      // prove the entire snapshot, and a refused removal is never retried.
      const force = !!transaction.session || (await workspaceGit(path,
        ['--no-optional-locks', 'status', '--porcelain', '-z', '-unormal'], process.env)).stdout !== '';
      await validate(path, monitor.observe);
      await assertSoleBranchCheckout(info.repoRoot, info.branch, path);
      await monitor.drain();
      if (transaction.expiry) {
        await monitor.checkHandles();
        await monitor.drain();
      }
      if (directoryIdentity(path) !== info.directoryIdentity || realpathSync(path) !== path) throw new Error('checkout_changed');
      transaction.guard(path);
      monitor.check();
      removing = true;
      await git(['worktree', 'remove', ...(force ? ['--force'] : []), path]);
    } finally { monitor.close(); }
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('checkout_changed');
    transaction.session?.directoryRemoved();
    await assertSoleBranchCheckout(info.repoRoot, info.branch, null);
    transaction.guard();
    await transaction.finish();
    committed = true;
    transaction.onRemoved();
    if (transaction.session) transaction.session.retainJournal(clear);
    else clear();
    if (info.agentMerge?.manual && info.directoryIdentity) {
      try { rmdirSync(retentionPath(dirname(info.path), info.path, info.directoryIdentity)); }
      catch { /* Leftover retention markers confer no permission. */ }
    }
  } catch (error) {
    if (committed) throw new CleanupIncomplete('cleanup_receipt_pending');
    if (removing) throw new CleanupIncomplete(existsSync(path) ? 'cleanup_quarantined' : 'cleanup_branch_pending');
    try {
      if (lstatSync(path, { throwIfNoEntry: false })) {
        if (lstatSync(info.path, { throwIfNoEntry: false }) || realpathSync(path) !== path ||
            directoryIdentity(path) !== info.directoryIdentity) throw new Error('checkout_changed');
        await verifyManagedWorktree({ ...info, status: 'active', path });
        await transaction.session?.beforeRestore(path);
        await git(['worktree', 'move', path, info.path]);
      }
      if (directoryIdentity(info.path) !== info.directoryIdentity || realpathSync(info.path) !== info.path ||
          lstatSync(path, { throwIfNoEntry: false })) throw new Error('checkout_changed');
      const listing = await git(['worktree', 'list', '--porcelain', '-z']);
      if (!listing.stdout.split('\0\0').some(row => row.split('\0')[0] === 'worktree ' + info.path &&
          row.split('\0').includes('branch refs/heads/' + info.branch))) throw new Error('checkout_changed');
      if (existsSync(log)) unlinkSync(log);
      rmdirSync(dir);
    } catch { throw new CleanupIncomplete(existsSync(path) ? 'cleanup_quarantined' : 'cleanup_unconfirmed'); }
    throw error;
  }
}

// Session deletion must hold both refs through the directory removal. It also
// renews the original owner's grant before committing the branch transaction.
export type DiscardReservation = {
  head: string; targetRef: string; targetHead: string;
  beforePrepare(): void;
  guard(location?: string): void;
  renew(): Promise<void>;
  retainJournal(clear: () => void): void;
  directoryRemoved(): void;
  branchRemoving(): void;
  branchRemoved(): void;
};

export async function removeSessionWorktree(w: LocalAgentWorktreeInfo, baseDir: string, reservation: DiscardReservation,
  recheck: (path?: string, observe?: ObserveDirectory) => Promise<void>) {
  if (w.status !== 'active' || w.agentMerge || pendingPublication(w) || !w.directoryIdentity ||
      dirname(w.path) !== baseDir || !isStrictPhysicalChild(baseDir, w.path) ||
      w.branch !== WORKTREE_BRANCH_PREFIX + basename(w.path)) throw new Error('unverified_directory');
  await withWorktreePathLock(w.path, async () => {
    await reservation.renew();
    reservation.beforePrepare();
    await reserveCleanup(w, reservation, reservation.targetHead, async (finish, locked) => {
      const guard = (location?: string) => { reservation.guard(location); locked(); };
      await reservation.renew();
      await recheck();
      assertCleanupAllowed(baseDir, w.path);
      guard(w.path);
      await quarantineCheckout(w, reservation.renew, recheck, {
        guard,
        session: {
          ...reservation,
          async beforeRestore(location) { await reservation.renew(); guard(location); },
        },
        async finish() {
          await reservation.renew();
          await assertSoleBranchCheckout(w.repoRoot, w.branch, null);
          guard();
          reservation.branchRemoving();
          await finish();
        },
        onRemoved: reservation.branchRemoved,
      });
    });
  });
}

// Every destructive path compares the exact ref seen during inspection. Do
// not use branch -D, which would accept a newly advanced or recreated ref.
export async function deleteBranchAt(repo: string, branch: string, head: string, check: CleanupCheck = () => {}) {
  if (!isMergeOid(head) || !branch.startsWith(WORKTREE_BRANCH_PREFIX)) throw new Error('unverified_branch');
  await assertSoleBranchCheckout(repo, branch, null);
  await check();
  await runNativeGit(repo, ['update-ref', '--no-deref', '-d', 'refs/heads/' + branch, head]);
}

export async function discardLocalAgentWorktree(info: LocalAgentWorktreeInfo, baseDir?: string): Promise<void> {
  return withWorktreePathLock(info.path, async () => {
    if (info.branch !== WORKTREE_BRANCH_PREFIX + basename(info.path) ||
        (baseDir && !isStrictPhysicalChild(baseDir, info.path))) throw new Error('unverified_directory');
    const head = (await runNativeGit(info.repoRoot, ['rev-parse', '--verify', 'refs/heads/' + info.branch])).stdout.trim();
    if (lstatSync(info.path, { throwIfNoEntry: false })) {
      await verifyManagedWorktree({ ...info, status: 'active' });
      await assertSoleBranchCheckout(info.repoRoot, info.branch, info.path);
      await runNativeGit(info.repoRoot, ['worktree', 'remove', '--force', info.path]);
    }
    if (lstatSync(info.path, { throwIfNoEntry: false })) throw new Error('checkout_removal_failed');
    await deleteBranchAt(info.repoRoot, info.branch, head);
  });
}

function isSetupLink(info: LocalAgentWorktreeInfo, path: string) {
  if (!info.setup?.linked?.includes(path) || normalizeWorktreeRelativePath(path) !== path) return false;
  const link = join(info.path, path);
  return lstatSync(link).isSymbolicLink() && realpathSync(dirname(link)) === dirname(link) &&
    readlinkSync(link) === realpathSync(join(info.repoRoot, path));
}

// Compare literal tree entries, including mode changes and deletions. A worker
// editing the same file is not evidence that the user's other hunks survived.
async function assertPublishedBaseline(info: LocalAgentWorktreeInfo, head: string, integrated: string) {
  const baseline = info.baselineCommit;
  if (!baseline || baseline === info.baseCommit) return;
  try {
    if (![baseline, info.baseCommit, integrated, head].every(isMergeOid)) throw new Error();
    const git = (args: string[]) => workspaceGit(info.repoRoot, args,
      { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' }).then(r => r.stdout);
    if ((await git(['rev-parse', baseline + '^'])).trim() !== info.baseCommit) throw new Error();
    await git(['merge-base', '--is-ancestor', baseline, head]);
    const paths = async (other: string) => (await git(['diff', '--no-ext-diff', '--no-textconv',
      '--no-renames', '--ignore-submodules=none', '--name-only', '-z', baseline, other])).split('\0').filter(Boolean);
    const synced = new Set(await paths(info.baseCommit));
    const changed = (await paths(integrated)).filter(p => synced.has(p));
    if (changed.length) {
      const parent = new Set(await paths(integrated + '^'));
      if (changed.some(p => parent.has(p))) throw new Error();
    }
  } catch { throw new Error('unpublished_baseline'); }
}

export async function inspectIntegratedWorktree(info: LocalAgentWorktreeInfo, baseDir: string) {
  assertCleanupAllowed(baseDir, info.path);
  if (info.agentMerge?.revertedBy || hasCheckoutBackups(info) || pendingPublication(info) || info.agentMerge?.outcome === 'ai_covered' || info.acknowledgedWithoutProof) throw new Error('external_merge_unverified');
  if (!info.directoryIdentity || dirname(info.path) !== resolve(baseDir) || !isStrictPhysicalChild(baseDir, info.path) ||
      info.branch !== WORKTREE_BRANCH_PREFIX + basename(info.path)) throw new Error('unverified_directory');
  const { head } = await verifyIntegrationCheckout(info);
  await assertSoleBranchCheckout(info.repoRoot, info.branch, info.path);
  const targetRef = info.agentMerge && (info.mergedVia === 'agent' || info.agentMerge.manual || info.agentMerge.targetBranch) ? (await reviewTarget(info)).ref
    : info.baseBranch && info.baseBranch !== 'HEAD' ? 'refs/heads/' + info.baseBranch : 'HEAD';
  const extra = await assertOrdinaryIndex(info.path, process.env, 'all');
  const ref = 'refs/heads/' + info.branch;
  const [worker, main] = await checkoutFields(info.repoRoot, [[ref], [targetRef]]);
  if (!main) throw new Error('checkout_changed');
  const integrated = info.mergeCommit || main;
  const verifiedSquashOrAgentMerge = info.status === 'merged' && Boolean(info.mergeCommit) &&
    info.mergedSourceCommit === head &&
    (info.mergedVia === 'agent' || info.mergedVia === 'ui');
  if (head !== worker ||
      (!verifiedSquashOrAgentMerge && head !== integrated && !await runGitOk(info.repoRoot, ['merge-base', '--is-ancestor', head, integrated])) ||
      (integrated !== main && !await runGitOk(info.repoRoot, ['merge-base', '--is-ancestor', integrated, main])))
    throw new Error('unmerged_commits');
  if (info.mergedSourceCommit && info.mergedSourceCommit !== head) throw new Error('source_changed');
  await assertPublishedBaseline(info, head, integrated);
  if (verifiedSquashOrAgentMerge) await assertPublishedTarget(info.repoRoot, integrated, main);
  if (extra.some(path => !isSetupLink(info, path)) ||
      (await runGit(info.path, ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.trustctime=true',
        '-c', 'core.checkStat=default', 'status', '--porcelain', '-uall'])).stdout)
    throw new Error('checkout_has_local_files');
  await verifyManagedWorktree({ ...info, status: 'active' });
  return { head, ref, targetRef, main };
}

export function checkManualSource(info: LocalAgentWorktreeInfo, proof: ManualProof, commit: string,
    cleanup = false, keepBranch = false, pinnedTarget?: string, observe?: ObserveDirectory) {
  return withMergeWorkspace(info.repoRoot, false, async opts => {
    const active = { ...info, status: 'active' as const };
    const name = proof.targetRef.slice('refs/heads/'.length);
    const source = await integrationSource(active, opts, 'recheck', name, observe);
    if (source.targetRef !== proof.targetRef) throw new Error('target_changed');
    if (cleanup && keepBranch && !pinnedTarget) await assertPublishedTarget(info.repoRoot, commit, source.main);
    else if (source.main !== (pinnedTarget ?? commit)) throw new Error('target_changed');
    if (source.adminId !== proof.adminId || source.head !== proof.head || source.tree !== proof.tree || source.index !== proof.index ||
        proof.seal !== undefined) throw new Error('source_changed');
    if (!cleanup) return source.main;
    await assertSoleBranchCheckout(info.repoRoot, info.branch, info.path);
    await assertPublishedBaseline(info, source.head, commit);
    // Compare non-ignored extras against the accepted tree without writing the source index.
    // Directory-only ignore rules can still expose setup symlinks such as node_modules.
    const env = { ...opts.env, GIT_INDEX_FILE: join(opts.dir, 'accepted') };
    await workspaceGit(info.path, ['read-tree', proof.tree], env);
    const extra = await assertOrdinaryIndex(info.path, env, keepBranch ? 'all' : 'non-ignored');
    if (extra.some(path => !isSetupLink(info, path))) throw new Error('checkout_has_local_files');
    return source.main;
  });
}

export function removeManualWorktree(info: LocalAgentWorktreeInfo, baseDir: string, proof: ManualProof,
  commit: string, check: CleanupCheck, authorize: () => void,
  inventory: (path: string, observe: ObserveDirectory) => Promise<string>, onRemoved: () => void, mode: ManualCleanupMode = 'cleanup') {
  const keepBranch = mode !== 'cleanup';
  return withWorktreePathLock(info.path, async () => {
    await check();
    assertCleanupAllowed(baseDir, info.path, true);
    if (info.status !== 'merged' || info.mergeCommit !== commit || info.mergedSourceCommit !== proof.head ||
        !isStrictPhysicalChild(baseDir, info.path) || dirname(info.path) !== baseDir ||
        info.branch !== WORKTREE_BRANCH_PREFIX + basename(info.path)) throw new Error('checkout_changed');
    const tip = await checkManualSource(info, proof, commit, true, keepBranch);
    const validate = async (path: string, observe?: ObserveDirectory) => {
      // Subscribe to every physical directory before Git rereads the files.
      // An incomplete inventory must abort even if the Git proof still matches.
      if (observe) await inventory(path, observe);
      await checkManualSource({ ...info, path }, proof, commit, true, keepBranch, tip, observe);
    };
    await reserveCleanup(info, proof, tip, async (finish, locked) => {
      const transaction = { finish, onRemoved, expiry: mode === 'expiry', guard() { locked(); authorize(); } };
      await check();
      await validate(info.path);
      await check();
      return quarantineCheckout(info, check, validate, transaction);
    }, keepBranch);
  });
}

// Reserve the source and target refs together before moving the checkout.
export async function reserveCleanup(info: Pick<LocalAgentWorktreeInfo, 'repoRoot' | 'branch'>, proof: Pick<ManualProof, 'targetRef' | 'head'>, commit: string, remove: (finish: () => Promise<void>, locked: () => void) => Promise<void>, keepBranch = false) {
  const transaction = execFileAsync('git', ['-c', 'core.hooksPath=' + devNull, 'update-ref', '--stdin'], {
    cwd: info.repoRoot, env: { ...nativeGitEnv, PATH: process.env.PATH }, timeout: GIT_TIMEOUT_MS * 2, windowsHide: true,
  });
  const ended = transaction.then(() => undefined, (error: Error) => error);
  const input = transaction.child.stdin!;
  const replies = createInterface({ input: transaction.child.stdout! });
  // Git reports a refused transaction on process exit, possibly before our final write.
  input.on('error', () => {});
  try {
    if (!isMergeOid(commit) || !isMergeOid(proof.head) || !proof.targetRef.startsWith('refs/heads/') ||
        /[\s\0]/.test(info.branch + proof.targetRef) || proof.targetRef === 'refs/heads/' + info.branch)
      throw new Error('invalid_ref');
    input.write('start\noption no-deref\nverify ' + proof.targetRef + ' ' + commit +
      '\noption no-deref\n' + (keepBranch ? 'verify' : 'delete') + ' refs/heads/' + info.branch + ' ' + proof.head + '\nprepare\n');
    for await (const reply of replies) {
      if (reply !== 'prepare: ok') continue;
      await remove(async () => {
        input.end('commit\n');
        await transaction;
      }, () => {
        if (!input.writable || transaction.child.exitCode !== null || transaction.child.signalCode !== null)
          throw new Error('cleanup_transaction_lost');
      });
      return;
    }
    throw await ended ?? new Error('branch_cleanup_unprepared');
  } finally {
    if (!input.writableEnded) input.end('abort\n');
    replies.close();
    await ended;
  }
}

/** Safe cleanup never forces Git or prunes other registrations. Branch removal
 * compares the inspected commit, so moving the branch preserves the new ref. */
export async function removeIntegratedWorktree(info: LocalAgentWorktreeInfo, baseDir: string, check: CleanupCheck = () => {}, keepBranch = false, expectedTarget?: string) {
  return withWorktreePathLock(info.path, async () => {
    if (info.agentMerge?.manual) throw new Error('manual_receipt_required');
    if (hasCheckoutBackups(info)) throw new Error('backups_pending');
    if (info.agentMerge?.revertedBy || info.acknowledgedWithoutProof || info.agentMerge?.outcome === 'ai_covered' || pendingPublication(info))
      throw new Error('external_merge_unverified');
    assertCleanupAllowed(baseDir, info.path);
    const { head, main, targetRef } = await inspectIntegratedWorktree(info, baseDir);
    if (expectedTarget && main !== expectedTarget) throw new Error('target_changed');
    const remove = async () => {
      await check();
      await runNativeGit(info.repoRoot, ['worktree', 'remove', info.path]);
      await assertSoleBranchCheckout(info.repoRoot, info.branch, null);
    };
    if (targetRef.startsWith('refs/heads/') && targetRef !== 'refs/heads/' + info.branch) {
      await reserveCleanup(info, { head, targetRef }, main, async (finish, locked) => {
        locked();
        await remove();
        locked();
        await finish();
      }, keepBranch);
    } else {
      if (keepBranch) throw new Error('target_changed');
      await remove();
      await deleteBranchAt(info.repoRoot, info.branch, head);
    }
  });
}

// The private preflight and the published history share the same size and renderer limits.
export async function readCombinedPatch(repo: string, parent: string, commit: string, env = process.env) {
  try {
    if (!isMergeOid(parent) || !isMergeOid(commit)) throw new Error('invalid_commit');
    const bytes = await runGitBuffer(repo, [...workspaceGitFlags, ...REVIEW_DIFF_FLAGS, parent, commit],
      GIT_TIMEOUT_MS, { ...env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' });
    if (bytes.length > 512 * 1024 || !isUtf8(bytes) || bytes.includes(0)) return { diffOmitted: true as const };
    const diff = bytes.toString();
    if (diff.split('\n', 10_001).length > 10_000) return { diffOmitted: true as const };
    return { diff };
  } catch { return { diffOmitted: true as const }; }
}

// Only a host-created verification commit can use this proof. The final squash
// and the candidate must both be direct children of the reviewed parent.
export function removeVerificationCheckout(info: LocalAgentWorktreeInfo, baseDir: string,
    expected: { targetRef: string; head: string; tree: string; commit: string; candidate: string; tip: string },
    check: CleanupCheck, authorize: () => void, onRemoved: () => void) {
  return withWorktreePathLock(info.path, async () => {
    const { head, tree, candidate, commit, tip, targetRef: target } = expected;
    if (!info.directoryIdentity || dirname(info.path) !== resolve(baseDir) ||
        !isStrictPhysicalChild(baseDir, info.path) || info.branch !== WORKTREE_BRANCH_PREFIX + basename(info.path) ||
        info.status !== 'active' || info.agentMerge || info.baselineCommit || info.baseCommit !== candidate ||
        targetRef(info.baseBranch) !== target || ![head, tree, candidate, commit].every(isMergeOid))
      throw new Error('checkout_changed');
    const env = { ...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' };
    const validate = async () => {
      assertCleanupAllowed(baseDir, info.path);
      const actual = await verifyIntegrationCheckout(info, target);
      if (actual.head !== candidate || actual.main !== tip || actual.headTree !== tree ||
          directoryIdentity(info.path) !== info.directoryIdentity) throw new Error('source_changed');
      for (const id of new Set([candidate, commit])) {
        const line = (await workspaceGit(info.repoRoot, ['show', '--no-patch', '--format=%T %P', id], env)).stdout.trim();
        if (line !== tree + ' ' + head) throw new Error('source_changed');
      }
      await assertResolverGitConfig(info.path);
      const extra = await assertOrdinaryIndex(info.path, env, 'all');
      if (extra.some(p => !isSetupLink(info, p)) || (await workspaceGit(info.path, ['--no-optional-locks',
        '-c', 'core.trustctime=true', '-c', 'core.checkStat=default', 'status', '--porcelain', '-uall'], env)).stdout)
        throw new Error('checkout_has_local_files');
      await assertSoleBranchCheckout(info.repoRoot, info.branch, info.path);
    };
    await check();
    await validate();
    await assertPublishedTarget(info.repoRoot, commit, tip);
    await reserveCleanup(info, { targetRef: target, head: candidate }, tip, async (finish, locked) => {
      await validate();
      await check();
      locked();
      authorize();
      await workspaceGit(info.repoRoot, ['worktree', 'remove', info.path], env);
      try {
        await assertSoleBranchCheckout(info.repoRoot, info.branch, null);
        locked();
        authorize();
        await finish();
      } catch { throw new CleanupIncomplete('cleanup_branch_pending'); }
      try { onRemoved(); } catch { throw new CleanupIncomplete('cleanup_receipt_pending'); }
    });
  });
}
