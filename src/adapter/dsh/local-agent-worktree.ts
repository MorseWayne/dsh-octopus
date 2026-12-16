import { reviewTarget, targetHead, targetRef } from './smart-merge-target.ts';
import { assertNativeMount, assertNativePublicationSettled, assertNoDirectPublication, hasNativeGuard,
  copyNativeBaselineFile, nativeExcludedName, initializeNativeCheckout, nativeJournalPath, nativeSealPath, validateNativeCheckout } from './opencode-native-worktree.ts';
import { verifyPublishedPlan, CheckoutConflict, checkTargetAvailable, targetCheckout, assertResolverGitConfig, checkoutDelta, checkoutFields } from './checkout-sync.ts';
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import {
  chmodSync,
  closeSync,
  fstatSync,
  constants,
  openSync,
  readSync,
  mkdtempSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { basename, dirname, join, posix, resolve, sep, win32 } from 'node:path';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import {
  isLocalAgentRunLive, isMergeOid, pendingPublication, hasCheckoutBackups, currentStorageOwner, type CleanupSelection,
  safeSlice,
  type LocalAgentDiffFile,
  type LocalAgentDiffResponse,
  type LocalAgentFileDiffResponse,
  type LocalAgentRunSnapshot,
  type LocalAgentWorktreeInfo,
  type LocalAgentWorktreeSetupSummary,
  type WorktreeCleanupResult,
  type WorktreeReconcileState,
  type WorktreeStorageClassification,
  type WorktreeStorageItem,
  type WorktreeStorageSnapshot,
} from '../../core/local-agent-runs.ts';
import type { ManualProof } from '../../core/manual-merge.ts';
import { normalizeWorktreeRelativePath } from '../../core/local-agents.ts';

import { isGeneratedDiffPath } from '../../core/diff-view-model.ts';

const execFileAsync = promisify(execFile);

const MAX_DIFF_CHARS = 180_000;
const MAX_SINGLE_FILE_DIFF_CHARS = 1_000_000;
const MAX_SINGLE_FILE_DIFF_FORCE_CHARS = 4_000_000;
const MAX_UNTRACKED_FILE_BYTES = 512 * 1024;
const MAX_UNTRACKED_FORCE_BYTES = 2 * 1024 * 1024;
const GIT_TIMEOUT_MS = 20_000;
const RECONCILE_GIT_TIMEOUT_MS = 10_000;
const SETUP_COMMAND_TIMEOUT_MS = 120_000;
const MAX_WORKTREEINCLUDE_BYTES = 256 * 1024;
const MAX_WORKTREEINCLUDE_ENTRIES = 1_000;
const MAX_COPY_TOTAL_BYTES = 256 * 1024 * 1024; // 256 MiB per worktree
const MAX_COPY_TOTAL_ENTRIES = 10_000;
const MAX_ABSORPTION_CHECK_FILES = 400;
const MAX_ABSORPTION_FILE_BYTES = 8 * 1024 * 1024;
const MAX_DIR_SCAN_DEPTH = 64;
const MAX_DIR_SCAN_ENTRIES = 200_000;
const MAX_STORAGE_HASH_BYTES = 32 * 1024 * 1024;
const WORKTREE_BRANCH_PREFIX = 'octopus/';

/** Gitignored root dependency directory linked into isolated worktrees unless `sharedDirs` is configured explicitly (pass `[]` to disable). */
export const DEFAULT_WORKTREE_SHARED_DIRS = ['node_modules'] as const;

export interface WorktreeReconcileOutcome {
  state: WorktreeReconcileState;
  hasChanges: boolean;
  branchMerged?: boolean;
  sourceCommit?: string;
  targetCommit?: string;
  branchExists?: boolean;
  hasUnmergedCommits?: boolean;
  changedFilesCount?: number;
  additions?: number;
  deletions?: number;
  detail?: string;
}

export interface WorktreeStorageScanOptions {
  /** The owner can supply a locked, non-cleaning reconciliation for the preview. */
  inspectRun?: (run: LocalAgentRunSnapshot) => Promise<WorktreeReconcileOutcome | undefined>;
  baseDir: string;
  runs: readonly LocalAgentRunSnapshot[];
  autoCleanDays: number;
}

export interface WorktreeCleanupEntryInput {
  path: string;
  branch?: string | undefined;
  repoRoot?: string | undefined;
}

export interface WorktreeCleanupOptions {
  baseDir: string;
  runs: readonly LocalAgentRunSnapshot[] | (() => readonly LocalAgentRunSnapshot[]);
  autoCleanDays: number;
  mode: 'safe' | 'selected';
  selections?: readonly CleanupSelection[];
  onItemCleaned?: (item: WorktreeStorageItem) => void;
  cleanManual?: (run: LocalAgentRunSnapshot) => Promise<void>;
}

export interface WorktreeCreateOptions {
  /** The Git root can be broader than the requested working directory. */
  authorizeRepo?: (repoRoot: string) => void;
  requireNewDirectory?: boolean;
  openCodeNative?: boolean;
  worktreeSyncUncommitted?: boolean;
  worktreeBaseDir?: string;
  sharedDirs?: readonly string[];
  setupCommand?: string;
}

async function runGit(cwd: string, args: string[], timeout = GIT_TIMEOUT_MS, env?: NodeJS.ProcessEnv): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync('git', args, {
    cwd,
    env,
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  return {
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  };
}

async function runGitBuffer(cwd: string, args: string[], timeout = RECONCILE_GIT_TIMEOUT_MS, env?: NodeJS.ProcessEnv): Promise<Buffer> {
  const result = await execFileAsync('git', args, {
    cwd,
    env,
    timeout,
    encoding: 'buffer',
    maxBuffer: MAX_ABSORPTION_FILE_BYTES + 1024 * 1024,
    windowsHide: true,
  });
  return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? '');
}

async function runGitOk(cwd: string, args: string[], timeout = RECONCILE_GIT_TIMEOUT_MS): Promise<boolean> {
  try {
    await runGit(cwd, args, timeout);
    return true;
  } catch {
    return false;
  }
}

function runGitCheckIgnore(repoRoot: string, candidates: readonly string[]): Promise<Set<string>> {
  if (candidates.length === 0) return Promise.resolve(new Set());
  return new Promise<Set<string>>((resolveSet) => {
    const child = spawn('git', ['check-ignore', '--stdin', '-z'], {
      cwd: repoRoot,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      resolveSet(new Set());
    }, GIT_TIMEOUT_MS);
    child.on('error', () => {
      clearTimeout(timer);
      resolveSet(new Set());
    });
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('close', () => {
      clearTimeout(timer);
      const out = Buffer.concat(chunks).toString('utf8');
      const ignored = new Set<string>();
      for (const entry of out.split('\0')) {
        if (entry) ignored.add(entry);
      }
      resolveSet(ignored);
    });
    try {
      child.stdin.on('error', () => { /* ignore */ });
      child.stdin.end(`${candidates.join('\0')}\0`);
    } catch {
      clearTimeout(timer);
      resolveSet(new Set());
    }
  });
}

function sanitizeWorktreeId(runId: string): string {
  const cleaned = runId.replace(/[^a-zA-Z0-9._-]/g, '-');
  return cleaned || `run-${Date.now()}`;
}

export function parseWorktreeIncludeFile(repoRoot: string): string[] {
  const includeFile = join(repoRoot, '.worktreeinclude');
  if (!existsSync(includeFile)) return [];
  let stat;
  try {
    stat = statSync(includeFile);
  } catch {
    return [];
  }
  if (!stat.isFile() || stat.size > MAX_WORKTREEINCLUDE_BYTES) return [];

  let content: string;
  try {
    content = readFileSync(includeFile, 'utf8');
  } catch {
    return [];
  }

  const seen = new Set<string>();
  const entries: string[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const normalized = normalizeWorktreeRelativePath(trimmed);
    if (!normalized) continue;
    if (!seen.has(normalized)) {
      seen.add(normalized);
      entries.push(normalized);
      if (entries.length >= MAX_WORKTREEINCLUDE_ENTRIES) break;
    }
  }
  return entries;
}

function isWithinRoot(root: string, candidate: string): boolean {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}${sep}`);
}

interface CopyBudget {
  bytes: number;
  entries: number;
}

function measureCopySource(
  sourcePath: string,
  budget: CopyBudget,
  isTopLevel: boolean,
): { ok: true } | { ok: false; reason: string } {
  const lst = isTopLevel ? statSync(sourcePath) : lstatSync(sourcePath);
  budget.entries += 1;
  if (budget.entries > MAX_COPY_TOTAL_ENTRIES) {
    return { ok: false, reason: `exceeds entry budget (${MAX_COPY_TOTAL_ENTRIES})` };
  }
  if (!isTopLevel && lst.isSymbolicLink()) {
    return { ok: true };
  }
  if (lst.isFile()) {
    budget.bytes += lst.size;
    if (budget.bytes > MAX_COPY_TOTAL_BYTES) {
      return { ok: false, reason: `exceeds copy budget (${Math.round(MAX_COPY_TOTAL_BYTES / (1024 * 1024))} MiB)` };
    }
    return { ok: true };
  }
  if (lst.isDirectory()) {
    for (const name of readdirSync(sourcePath)) {
      const child = measureCopySource(join(sourcePath, name), budget, false);
      if (!child.ok) return child;
    }
  }
  return { ok: true };
}

function copyTree(sourcePath: string, destPath: string, isTopLevel: boolean): void {
  const lst = isTopLevel ? statSync(sourcePath) : lstatSync(sourcePath);
  if (!isTopLevel && lst.isSymbolicLink()) {
    const target = readlinkSync(sourcePath);
    mkdirSync(dirname(destPath), { recursive: true });
    symlinkSync(target, destPath);
    return;
  }
  if (lst.isFile()) {
    mkdirSync(dirname(destPath), { recursive: true });
    copyFileSync(sourcePath, destPath);
    return;
  }
  if (lst.isDirectory()) {
    mkdirSync(destPath, { recursive: true });
    for (const name of readdirSync(sourcePath)) {
      copyTree(join(sourcePath, name), join(destPath, name), false);
    }
  }
}

async function runSetupCommand(
  worktreePath: string,
  repoRoot: string,
  branch: string,
  command: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  return new Promise((resolveCmd) => {
    const isWin = process.platform === 'win32';
    const shell = isWin ? (process.env.COMSPEC || 'cmd.exe') : (process.env.SHELL || '/bin/bash');
    const args = isWin ? ['/d', '/s', '/c', command] : ['-lc', command];
    const child = spawn(shell, args, {
      cwd: worktreePath,
      env: {
        ...process.env,
        OCTOPUS_ROOT_PATH: repoRoot,
        OCTOPUS_WORKTREE_PATH: worktreePath,
        OCTOPUS_WORKTREE_BRANCH: branch,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !isWin,
      windowsHide: true,
    });
    let outputTail = '';
    let settled = false;
    const appendTail = (chunk: Buffer | string) => {
      outputTail = (outputTail + String(chunk)).slice(-1200);
    };
    const killGroup = (sig: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        if (isWin) child.kill(sig);
        else process.kill(-child.pid, sig);
      } catch { /* process group already exited */ }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killGroup('SIGTERM');
      const escalate = setTimeout(() => {
        killGroup('SIGKILL');
        child.unref?.();
      }, 1000);
      escalate.unref?.();
      child.once('close', () => clearTimeout(escalate));
      resolveCmd({ ok: false, error: `Worktree setup command timed out after ${Math.round(SETUP_COMMAND_TIMEOUT_MS / 1000)}s` });
    }, SETUP_COMMAND_TIMEOUT_MS);
    child.stdout?.on('data', appendTail);
    child.stderr?.on('data', appendTail);
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveCmd({ ok: false, error: `Failed to run worktree setup command: ${err.message}` });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolveCmd({ ok: true });
      } else {
        const tail = outputTail.trim().split(/\r?\n/).slice(-3).join(' | ');
        resolveCmd({
          ok: false,
          error: `Worktree setup command exited with code ${code ?? 'unknown'}${tail ? `: ${safeSlice(tail, 240)}` : ''}`,
        });
      }
    });
  });
}

async function prepareWorktreeEnvironment(
  repoRoot: string,
  worktreePath: string,
  branch: string,
  options?: Pick<WorktreeCreateOptions, 'sharedDirs' | 'setupCommand'>,
): Promise<LocalAgentWorktreeSetupSummary | undefined> {
  const includeCandidates = parseWorktreeIncludeFile(repoRoot);
  const includeSet = new Set(includeCandidates);
  const usingDefaultSharedDirs = options?.sharedDirs === undefined;
  const sharedCandidates: string[] = [];
  const sharedSeen = new Set<string>();
  for (const raw of options?.sharedDirs ?? DEFAULT_WORKTREE_SHARED_DIRS) {
    const norm = normalizeWorktreeRelativePath(raw);
    if (!norm || sharedSeen.has(norm)) continue;
    // Explicit .worktreeinclude copy directives take precedence over the implicit shared default.
    if (usingDefaultSharedDirs && includeSet.has(norm)) continue;
    sharedSeen.add(norm);
    sharedCandidates.push(norm);
  }
  const allCandidates = [...new Set([...sharedCandidates, ...includeCandidates])];
  const ignoredSet = allCandidates.length > 0 ? await runGitCheckIgnore(repoRoot, allCandidates) : new Set<string>();

  const linked: string[] = [];
  const copied: string[] = [];
  const warnings: string[] = [];
  const applied = new Set<string>();

  // 1) Shared ignored directories (symlinks/junctions) applied first.
  for (const relPath of sharedCandidates) {
    if (!ignoredSet.has(relPath)) continue;
    const src = join(repoRoot, relPath);
    const dst = join(worktreePath, relPath);
    if (!isWithinRoot(repoRoot, src) || !isWithinRoot(worktreePath, dst)) continue;
    if (hasNonDirectoryParent(worktreePath, dst) || !existsSync(src) || lstatSync(dst, { throwIfNoEntry: false })) continue;
    try {
      const st = statSync(src);
      if (!st.isDirectory()) continue;
      const realSrc = realpathSync(src);
      mkdirSync(dirname(dst), { recursive: true });
      symlinkSync(realSrc, dst, process.platform === 'win32' ? 'junction' : 'dir');
      linked.push(relPath);
      applied.add(relPath);
    } catch (err) {
      warnings.push(`Could not link shared directory "${relPath}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 2) Private copies from .worktreeinclude (only existing gitignored files/dirs).
  const budget: CopyBudget = { bytes: 0, entries: 0 };
  for (const relPath of includeCandidates) {
    if (applied.has(relPath)) continue;
    if (!ignoredSet.has(relPath)) continue;
    const src = join(repoRoot, relPath);
    const dst = join(worktreePath, relPath);
    if (!isWithinRoot(repoRoot, src) || !isWithinRoot(worktreePath, dst)) continue;
    if (hasNonDirectoryParent(worktreePath, dst) || !existsSync(src) || lstatSync(dst, { throwIfNoEntry: false })) continue;
    try {
      const checkBudget: CopyBudget = { ...budget };
      const measured = measureCopySource(src, checkBudget, true);
      if (!measured.ok) {
        warnings.push(`Skipped .worktreeinclude entry "${relPath}" (${measured.reason})`);
        continue;
      }
      copyTree(src, dst, true);
      budget.bytes = checkBudget.bytes;
      budget.entries = checkBudget.entries;
      copied.push(relPath);
      applied.add(relPath);
    } catch (err) {
      warnings.push(`Could not copy "${relPath}" from .worktreeinclude: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 3) Optional user-configured worktree setup command.
  let setupRan = false;
  const setupCmd = options?.setupCommand?.trim();
  if (setupCmd) {
    setupRan = true;
    const res = await runSetupCommand(worktreePath, repoRoot, branch, setupCmd);
    if (!res.ok) {
      warnings.push(res.error);
    }
  }

  if (linked.length === 0 && copied.length === 0 && !setupRan && warnings.length === 0) {
    return undefined;
  }
  return {
    copied,
    linked,
    ...(setupRan ? { setupRan: true } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function hasNonDirectoryParent(root: string, path: string): boolean {
  const parent = dirname(path);
  if (parent === root) return false;
  if (hasNonDirectoryParent(root, parent)) return true;
  const stat = lstatSync(parent, { throwIfNoEntry: false });
  return Boolean(stat && !stat.isDirectory());
}

async function syncWorkspace(repoRoot: string, path: string, base: string, runId: string, warnings: string[], sync: boolean, native = false) {
  const git = native ? runNativeGit : runGit;
  const [tracked, untracked] = await Promise.all([
    git(repoRoot, ['--no-optional-locks', 'diff', '--no-renames', '--name-only', '-z', base]),
    git(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const paths = [...new Set((tracked.stdout + untracked.stdout).split('\0').filter(Boolean))];
  if (!sync) {
    const staged = (await git(repoRoot, ['diff', '--cached', '--no-renames', '--name-only', '-z', base])).stdout;
    const count = new Set([...paths, ...staged.split('\0').filter(Boolean)]).size;
    return count ? { omittedDirtyFiles: count } : {};
  }
  if (!paths.length) return {};
  const gitlinks = new Set<string>();
  for (const cwd of [repoRoot, path]) {
    const index = await git(cwd, ['ls-files', '--stage', '-z']);
    for (const entry of index.stdout.split('\0')) {
      if (entry.startsWith('160000 ')) gitlinks.add(entry.slice(entry.indexOf('\t') + 1));
    }
  }
  const trackedPaths = new Set(tracked.stdout.split('\0'));
  let bytes = 0;
  let copiedEntries = 0;
  let syncedDirtyFiles = 0;
  // Process tracked removals before untracked replacements (including directory/file transitions).
  for (const rel of paths) {
    if (native && rel.split('/').some(part => nativeExcludedName(part))) {
      warnings.push('Skipped excluded OpenCode workspace path');
      continue;
    }
    const src = join(repoRoot, rel);
    const dst = join(path, rel);
    if (!isWithinRoot(repoRoot, src) || !isWithinRoot(path, dst) || rel.split('/').some(p => p.toLowerCase() === '.git')) continue;
    if (rel.endsWith('/')) {
      warnings.push(`Skipped workspace directory "${rel}" (possible embedded repository)`);
      continue;
    }
    if ([...gitlinks].some(p => rel === p || rel.startsWith(p + '/') || p.startsWith(rel + '/')) ||
        hasNonDirectoryParent(path, dst)) {
      warnings.push(`Skipped workspace path "${rel}" (submodule or inaccessible parent)`);
      continue;
    }
    let embedded = false;
    for (let parent = dirname(src); parent !== repoRoot; parent = dirname(parent)) {
      if (existsSync(join(parent, '.git'))) {
        embedded = true;
        break;
      }
    }
    if (embedded) {
      warnings.push(`Skipped workspace path "${rel}" inside an embedded repository`);
      continue;
    }
    const stat = hasNonDirectoryParent(repoRoot, src) ? undefined : lstatSync(src, { throwIfNoEntry: false });
    if (stat?.isDirectory() && (!lstatSync(dst, { throwIfNoEntry: false }) || existsSync(join(src, '.git')))) {
      warnings.push(`Skipped workspace directory "${rel}" (possible embedded repository)`);
      continue;
    }
    if (!stat || stat.isDirectory()) {
      rmSync(dst, { recursive: true, force: true });
    } else {
      if (!stat.isSymbolicLink() && !stat.isFile()) {
        warnings.push(`Skipped unsupported workspace file "${rel}"`);
        continue;
      }
      if (copiedEntries >= MAX_COPY_TOTAL_ENTRIES || bytes + stat.size > MAX_COPY_TOTAL_BYTES) {
        warnings.push(`Skipped workspace file "${rel}" (exceeds copy budget)`);
        continue;
      }
      rmSync(dst, { recursive: true, force: true });
      mkdirSync(dirname(dst), { recursive: true });
      if (native) copyNativeBaselineFile(repoRoot, path, rel);
      else if (stat.isSymbolicLink()) symlinkSync(readlinkSync(src), dst);
      else {
        copyFileSync(src, dst);
        chmodSync(dst, stat.mode);
      }
      copiedEntries++;
      bytes += stat.size;
    }
    syncedDirtyFiles++;
  }
  // A force-added file can be tracked in the source index but ignored in this checkout.
  const ignored = await git(path, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']);
  const forceAdd = ignored.stdout.split('\0').filter(rel => rel && trackedPaths.has(rel));
  for (let i = 0; i < forceAdd.length; i += 128) {
    await git(path, ['--literal-pathspecs', 'add', '-f', '--', ...forceAdd.slice(i, i + 128)]);
  }
  if (!(await git(path, ['status', '--porcelain', '-uall'])).stdout) return {};
  await git(path, ['add', '-A']);
  const flags = native ? ['-c','user.name=DSH Octopus','-c','user.email=octopus@local','-c','commit.gpgsign=false']
    : await ensureGitAuthorFlags(repoRoot);
  await git(path, [...flags, 'commit', '-m', `octopus: sync uncommitted workspace baseline (${runId})`]);
  return { baselineCommit: (await git(path, ['rev-parse', 'HEAD'])).stdout.trim(), syncedDirtyFiles };
}

const nativeGitEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', HOME: '/nonexistent',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
const nativeGitFlags = ['-c', 'core.hooksPath=' + devNull, '-c', 'core.fsmonitor=false',
  '-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];
export function runNativeGit(cwd: string, args: string[]) {
  return execFileAsync('/usr/bin/git', [...nativeGitFlags, ...args], {
    cwd, env: nativeGitEnv, timeout: GIT_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
  });
}

export async function checkNativeRepository(cwd: string) {
  if (realpathSync.native(cwd) !== cwd || !lstatSync(join(cwd, '.git'), { throwIfNoEntry: false })?.isDirectory() ||
      lstatSync(join(cwd, '.worktreeinclude'), { throwIfNoEntry: false }) ||
      lstatSync(join(cwd, '.git/objects/info/alternates'), { throwIfNoEntry: false }))
    throw new PreparationRefused('OpenCode native writes require a physical primary Git root without worktree setup or alternate objects.');
  assertNativeMount(cwd, true);
  assertNativeMount(join(cwd, '.git'), true);
  assertNativeMount(join(cwd, '.git/config'), false);
  const config = lstatSync(join(cwd, '.git/config'));
  if (!config.isFile() || config.nlink !== 1 || config.size > 128 * 1024)
    throw new PreparationRefused('OpenCode native writes require an ordinary local Git config.');
  const keys = (await runNativeGit(cwd, ['config', '--local', '--no-includes', '--name-only', '-z', '--list'])).stdout;
  const safe = /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|autocrlf|safecrlf|symlinks|hookspath)|user\.(?:name|email)|commit\.gpgsign|remote\..+\.(?:url|fetch|pushurl)|branch\..+\.(?:remote|merge))$/i;
  if (keys.split('\0').some(key => key && !safe.test(key)))
    throw new PreparationRefused('The Git repository config contains unsupported keys for OpenCode native writes.');
}

export async function createLocalAgentWorktree(
  cwd: string,
  runId: string,
  baseOrOptions?: string | WorktreeCreateOptions,
): Promise<LocalAgentWorktreeInfo> {
  const options: WorktreeCreateOptions = typeof baseOrOptions === 'string'
    ? { worktreeBaseDir: baseOrOptions }
    : (baseOrOptions ?? {});

  const native = options.openCodeNative === true;
  if (native) {
    if (!options.requireNewDirectory)
      throw new PreparationRefused('OpenCode native worktrees require a fresh managed checkout.');
    await checkNativeRepository(cwd);
  }
  const git = native ? runNativeGit : runGit;
  let repoRoot: string;
  let baseCommit: string;
  let baseBranch: string;
  try {
    repoRoot = (await git(cwd, ['rev-parse', '--show-toplevel'])).stdout.trim();
    const head = await git(repoRoot, ['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD']);
    const [commit, branch, extra] = head.stdout.trimEnd().split(/\r?\n/);
    if (!commit || !branch || extra !== undefined) throw new Error('Unexpected Git HEAD metadata.');
    baseCommit = commit;
    baseBranch = branch;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PreparationRefused(`Worktree isolation requires a Git repository with at least one commit (${detail}).`);
  }

  if (!repoRoot || !baseCommit) {
    throw new PreparationRefused('Worktree isolation could not resolve the Git repository root or HEAD commit.');
  }

  options.authorizeRepo?.(repoRoot);
  const safeId = sanitizeWorktreeId(runId);
  const rootDir = resolve(options.worktreeBaseDir ?? join(tmpdir(), 'dsh-octopus-worktrees'));
  if (native && (isWithinRoot(repoRoot, rootDir) || isWithinRoot(rootDir, repoRoot)))
    throw new PreparationRefused('OpenCode native worktree storage must be separate from the source repository.');
  mkdirSync(rootDir, { recursive: true, ...(native && { mode: 0o700 }) });
  if (native && realpathSync.native(rootDir) !== rootDir)
    throw new PreparationRefused('OpenCode native worktree storage must be physical.');
  const worktreePath = join(rootDir, safeId);
  const branch = `${WORKTREE_BRANCH_PREFIX}${safeId}`;

  if (options.requireNewDirectory) {
    if (lstatSync(worktreePath, { throwIfNoEntry: false })) {
      throw new PreparationRefused(`Worktree path already exists: ${worktreePath}`);
    }
  } else if (existsSync(worktreePath)) {
    rmSync(worktreePath, { recursive: true, force: true });
  }

  try {
    await git(repoRoot, ['worktree', 'add', '-b', branch, worktreePath, baseCommit]);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new PreparationRefused(`Failed to create isolated Git worktree "${branch}": ${detail}`);
  }

  const warnings: string[] = [];
  let baseline;
  let setup;
  try {
    if (native) {
      const info: LocalAgentWorktreeInfo = {
        path: worktreePath, directoryIdentity: directoryIdentity(worktreePath), branch, baseCommit,
        baseBranch: baseBranch || 'HEAD', repoRoot, status: 'active', openCodeNative: true,
      };
      await verifyManagedWorktree(info);
      options.authorizeRepo?.(repoRoot);
      Object.assign(info, await syncWorkspace(repoRoot, worktreePath, baseCommit, runId, warnings,
        options.worktreeSyncUncommitted === true, true));
      if (warnings.length) info.setup = { linked: [], copied: [], warnings };
      await verifyManagedWorktree(info);
      await initializeNativeCheckout(info);
      return info;
    }
    baseline = await syncWorkspace(repoRoot, worktreePath, baseCommit, runId, warnings, options.worktreeSyncUncommitted === true);
    setup = await prepareWorktreeEnvironment(repoRoot, worktreePath, branch, options);
    if (warnings.length) {
      setup ??= { copied: [], linked: [] };
      setup.warnings = [...warnings, ...(setup.warnings ?? [])];
    }
  } catch (err) {
    if (native) {
      let cleaned = false;
      try {
        await runNativeGit(repoRoot, ['worktree', 'remove', '--force', worktreePath]);
        await runNativeGit(repoRoot, ['branch', '-D', '--', branch]).catch(() => {});
        cleaned = !lstatSync(worktreePath, { throwIfNoEntry: false });
      } catch { /* fall through to safety guard */ }
      if (!cleaned) mkdirSync(nativeJournalPath(worktreePath), { mode: 0o700, recursive: true });
    } else await discardLocalAgentWorktree({ path: worktreePath, branch, repoRoot, baseCommit, baseBranch, status: 'active' });
    throw err;
  }

  return {
    path: worktreePath,
    directoryIdentity: directoryIdentity(worktreePath),
    branch,
    baseBranch: baseBranch || 'HEAD',
    baseCommit,
    repoRoot,
    status: 'active',
    ...baseline,
    ...(setup ? { setup } : {}),
  };
}

function directoryIdentity(path: string): string {
  const stat = lstatSync(path, { bigint: true });
  return stat.dev + '/' + stat.ino;
}

export async function verifyManagedWorktree(info: LocalAgentWorktreeInfo): Promise<void> {
  assertNativePublicationSettled(info);
  if (realpathSync.native(info.path) !== info.path) throw new PreparationRefused('Worktree directory is no longer physical.');
  const identity = directoryIdentity(info.path);
  if (info.directoryIdentity && info.directoryIdentity !== identity) throw new PreparationRefused('Worktree directory was replaced.');
  if (info.openCodeNative) {
    if (!info.directoryIdentity || info.branch !== WORKTREE_BRANCH_PREFIX + basename(info.path))
      throw new PreparationRefused('Expected the original native worktree identity and branch.');
    assertNativeMount(info.path, true);
    await checkNativeRepository(info.repoRoot);
    const pointer = join(info.path, '.git');
    const st = lstatSync(pointer);
    if (!st.isFile() || st.nlink !== 1 || st.size > 4096) throw new PreparationRefused('Managed Git pointer changed.');
    assertNativeMount(pointer, false);
    const dir = readFileSync(pointer, 'utf8').trimEnd();
    const destination = 'gitdir: ' + join(info.repoRoot, '.git/worktrees', basename(info.path));
    if (dir !== destination) throw new PreparationRefused('Managed Git pointer changed.');
    const backlink = join(destination.slice('gitdir: '.length), 'gitdir');
    assertNativeMount(backlink, false);
    const registered = lstatSync(backlink);
    if (!registered.isFile() || registered.nlink !== 1 || registered.size > 4096 ||
        readFileSync(backlink, 'utf8').trimEnd() !== pointer)
      throw new PreparationRefused('Managed Git registration points to another checkout.');
  }
  const list = await (info.openCodeNative ? runNativeGit : runGit)(info.repoRoot, ['worktree', 'list', '--porcelain', '-z']);
  const owners = list.stdout.split('\0\0').filter(record => record.split('\0').includes('branch refs/heads/' + info.branch));
  if (info.status !== 'active' || !owners.some(row => row.split('\0')[0] === 'worktree ' + info.path) ||
      directoryIdentity(info.path) !== identity) throw new PreparationRefused('Managed worktree registration changed.');
}

function parseNameStatusCode(code: string): LocalAgentDiffFile['status'] {
  const c = code.charAt(0).toUpperCase();
  if (c === 'A') return 'added';
  if (c === 'D') return 'deleted';
  if (c === 'R' || c === 'C') return 'renamed';
  return 'modified';
}

function activeLinkedSymlinks(info: LocalAgentWorktreeInfo): Set<string> {
  const result = new Set<string>();
  for (const relPath of info.setup?.linked ?? []) {
    const full = join(info.path, relPath);
    try {
      if (lstatSync(full).isSymbolicLink()) result.add(relPath);
    } catch { /* ignore */ }
  }
  return result;
}

function gitPathspecWithExcludes(excludes: Iterable<string>): string[] {
  const specs = [...excludes].map(p => `:(exclude,literal)${p}`);
  return specs.length > 0 ? ['--', '.', ...specs] : [];
}

async function snapshotPathspec(info: LocalAgentWorktreeInfo) {
  const links = [...activeLinkedSymlinks(info)];
  // Git add treats an explicitly named ignored pathspec as an error, even
  // when it is an exclusion. Git already omits ignored untracked setup links.
  const ignored = await runGitCheckIgnore(info.path, links);
  return gitPathspecWithExcludes(links.filter(path => !ignored.has(path)));
}

export class InvalidDiffPath extends Error {}

function normalizeDiffPath(root: string, input: string): string {
  if (!input.trim() || input.includes('\0') || win32.isAbsolute(input) || /^[A-Za-z]:/.test(input)
    || input.split(/[\\/]/).some(part => part === '..' || part.toLowerCase() === '.git')) {
    throw new InvalidDiffPath('Invalid worktree file path');
  }
  const path = posix.normalize(sep === '\\' ? input.replaceAll('\\', '/') : input).replace(/\/$/, '');
  if (path === '.' || !isWithinRoot(root, resolve(root, path))) throw new InvalidDiffPath('Invalid worktree file path');
  // Check existing ancestors even for deleted files. The final component can itself be a symlink.
  let parent = dirname(join(root, path));
  while (parent !== root && !existsSync(parent) && parent !== dirname(parent)) parent = dirname(parent);
  if (existsSync(root) && !isWithinRoot(realpathSync(root), realpathSync(parent))) {
    throw new InvalidDiffPath('File path leaves the worktree');
  }
  return path;
}

function trackedChanges(output: string): Map<string, LocalAgentDiffFile> {
  const files = new Map<string, LocalAgentDiffFile>();
  const names = output.split('\0');
  for (let i = 0; names[i];) {
    const code = names[i++]!;
    const oldPath = /^[RC]/.test(code) ? names[i++] : undefined;
    const path = names[i++]!;
    files.set(path, { path, status: parseNameStatusCode(code), ...(oldPath ? { oldPath } : {}),
      additions: 0, deletions: 0, generated: isGeneratedDiffPath(path) });
  }
  return files;
}

function applyNumstat(files: Map<string, LocalAgentDiffFile>, output: string): void {
  const stats = output.split('\0');
  for (let i = 0; stats[i];) {
    const [added, removed, ...parts] = stats[i++]!.split('\t');
    let path = parts.join('\t');
    if (!path) {
      i++; // old path in a NUL-delimited rename record
      path = stats[i++]!;
    }
    const file = files.get(path);
    if (file) {
      file.additions = Number(added) || 0;
      file.deletions = Number(removed) || 0;
      file.binary = added === '-' && removed === '-';
    }
  }
}

function inspectUntracked(root: string, path: string, byteLimit: number, patch: boolean, cachedRealRoot?: string) {
  const full = join(root, path);
  const file: LocalAgentDiffFile = { path, status: 'untracked', additions: 0, deletions: 0, generated: isGeneratedDiffPath(path) };
  let diff = '';
  let tooLarge = false;
  let missing = false;
  try {
    if (!isWithinRoot(cachedRealRoot ?? realpathSync(root), realpathSync(dirname(full)))) throw new InvalidDiffPath('File path leaves the worktree');
    const stat = lstatSync(full);
    file.sizeBytes = stat.size;
    const quote = (name: string) => /[\t\n\r"\\]/.test(name) ? JSON.stringify(name) : name;
    const target = quote('b/' + path);
    const header = `diff --git ${quote('a/' + path)} ${target}\n`;
    if (stat.isSymbolicLink()) {
      file.additions = 1;
      if (patch) diff = header + `new file mode 120000\n--- /dev/null\n+++ ${target}\n@@ -0,0 +1 @@\n+${readlinkSync(full)}\n`;
    } else if (stat.isFile()) {
      if (stat.nlink !== 1) throw new InvalidDiffPath('Unverified file link');
      const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
      let bytes: Buffer;
      try {
        const buffer = Buffer.allocUnsafe(stat.size > byteLimit ? 8192 : stat.size);
        bytes = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
      } finally {
        closeSync(fd);
      }
      file.binary = bytes.includes(0);
      tooLarge = !file.binary && stat.size > byteLimit;
      if (file.binary) {
        if (patch) diff = header + `Binary file ${path} added (${stat.size} bytes)\n`;
      } else if (!tooLarge) {
        for (let pos = bytes.indexOf(10); pos !== -1; pos = bytes.indexOf(10, pos + 1)) file.additions++;
        if (bytes.length && bytes.at(-1) !== 10) file.additions++;
        if (patch) {
          const content = bytes.toString('utf8').replace(/\r\n/g, '\n');
          const body = content ? '+' + content.replace(/\n$/, '').replaceAll('\n', '\n+') + '\n' : '';
          diff = header + `new file mode ${stat.mode & 0o111 ? '100755' : '100644'}\n--- /dev/null\n+++ ${target}\n`;
          if (body) {
            diff += `@@ -0,0 +1,${file.additions} @@\n` + body;
            if (!content.endsWith('\n')) diff += '\\ No newline at end of file\n';
          }
        }
      }
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') missing = true;
    else if (patch || code !== 'EACCES') throw err;
  }
  return { file, diff, tooLarge, missing };
}

async function trackedPatch(root: string, base: string, paths: string[], limit: number, native = false) {
  const args = ['-c', 'core.quotepath=false', '--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', base, '--', ...paths];
  let patch: string;
  try {
    patch = (await execFileAsync(native ? '/usr/bin/git' : 'git',
      native ? [...nativeGitFlags, ...args.slice(0, 4), '--no-textconv', ...args.slice(4)] : args,
      { cwd: root, ...(native && { env: nativeGitEnv }), timeout: GIT_TIMEOUT_MS,
      encoding: 'utf8', maxBuffer: 4 * (limit + 1) })).stdout;
  } catch (err) {
    const failure = err as NodeJS.ErrnoException & { stdout: string };
    if (failure.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw err;
    patch = failure.stdout;
  }
  return { diff: safeSlice(patch, limit), truncated: patch.length > limit };
}

async function collectChangeManifest(
  worktreePath: string,
  baseRef: string,
  git: (args: string[]) => Promise<{ stdout: string }>,
  getExcludedSymlinks: () => ReadonlySet<string>,
): Promise<LocalAgentDiffFile[]> {
  const [names, stats, others] = await Promise.all([
    git(['diff', '--name-status', '-z', baseRef]),
    git(['diff', '--numstat', '-z', baseRef]),
    git(['ls-files', '--others', '--exclude-standard', '-z']),
  ]);
  const files = trackedChanges(names.stdout);
  applyNumstat(files, stats.stdout);
  const excludedSymlinks = getExcludedSymlinks();
  const realRoot = realpathSync(worktreePath);
  for (const rel of others.stdout.split('\0')) {
    if (!rel || excludedSymlinks.has(rel)) continue;
    const { file, missing } = inspectUntracked(worktreePath, rel, MAX_UNTRACKED_FILE_BYTES, false, realRoot);
    if (!missing) files.set(rel, file);
  }
  for (const rel of excludedSymlinks) files.delete(rel);
  return [...files.values()];
}

export async function getLocalAgentWorktreeDiff(
  runId: string, info: LocalAgentWorktreeInfo, options: { mode?: 'summary' | 'full' } = {},
): Promise<LocalAgentDiffResponse> {
  const publication = assertNativePublicationSettled(info);
  const mode = options.mode ?? 'full';
  const result: LocalAgentDiffResponse = { runId, worktree: { ...info }, files: [], diff: '', truncated: false, hasChanges: false, mode };
  if (info.status !== 'active' || !existsSync(info.path)) return result;
  if (info.openCodeNative) {
    await verifyManagedWorktree(info);
    await validateNativeCheckout(info);
  }
  const base = info.baselineCommit || info.baseCommit;
  const files = await collectChangeManifest(info.path, base,
    args => info.openCodeNative ? runNativeGit(info.path, args) : runGit(info.path, args), () => activeLinkedSymlinks(info));
  result.files = files.sort((a, b) => a.path.localeCompare(b.path));
  result.hasChanges = result.files.length > 0;
  if (mode === 'summary') {
    assertNativePublicationSettled(info, publication);
    return result;
  }

  // Batch tracked paths, spending the shared legacy budget on source (including untracked source) first.
  for (const generated of [false, true]) {
    const group = result.files.filter(file => file.generated === generated);
    const tracked = group.filter(file => file.status !== 'untracked');
    for (let i = 0; i < tracked.length && !result.truncated; i += 64) {
      const paths = tracked.slice(i, i + 64).flatMap(file => file.oldPath ? [file.oldPath, file.path] : [file.path]);
      const part = await trackedPatch(info.path, base, paths, MAX_DIFF_CHARS - result.diff.length, info.openCodeNative);
      result.diff += part.diff;
      result.truncated = part.truncated;
    }
    for (const file of group) {
      if (result.truncated) break;
      if (file.status !== 'untracked') continue;
      const part = inspectUntracked(info.path, file.path, MAX_UNTRACKED_FILE_BYTES, true);
      const patch = part.tooLarge ? `diff --git a/${file.path} b/${file.path}\n[file too large to preview: ${file.sizeBytes} bytes]\n` : part.diff;
      const remaining = MAX_DIFF_CHARS - result.diff.length;
      result.diff += safeSlice(patch, remaining);
      result.truncated = patch.length > remaining;
    }
    if (result.truncated) break;
  }
  if (result.truncated) result.diff += `\n… (diff truncated at ${MAX_DIFF_CHARS} chars)`;
  assertNativePublicationSettled(info, publication);
  return result;
}

async function readFileDiff(info: LocalAgentWorktreeInfo, base: string, path: string, force: boolean): Promise<Omit<LocalAgentFileDiffResponse, 'runId'>> {
  assertNativePublicationSettled(info);
  const missing = { path, status: 'modified' as const, additions: 0, deletions: 0, diff: '', binary: false, truncated: false, missing: true };
  if (info.status !== 'active' || !existsSync(info.path) || activeLinkedSymlinks(info).has(path)) return missing;
  if (info.openCodeNative) {
    await verifyManagedWorktree(info);
    await validateNativeCheckout(info);
  }
  const git = (args: string[]) => (info.openCodeNative ? runNativeGit : runGit)(info.path, ['--literal-pathspecs', ...args]);
  const others = await git(['ls-files', '--others', '--exclude-standard', '-z', '--', path]);
  const limit = force ? MAX_SINGLE_FILE_DIFF_FORCE_CHARS : MAX_SINGLE_FILE_DIFF_CHARS;
  if (others.stdout.split('\0').includes(path)) {
    const part = inspectUntracked(info.path, path, force ? MAX_UNTRACKED_FORCE_BYTES : MAX_UNTRACKED_FILE_BYTES, true);
    const truncated = part.tooLarge || part.diff.length > limit;
    return { ...part.file, diff: safeSlice(part.diff, limit), binary: !!part.file.binary, truncated, tooLarge: truncated, missing: part.missing };
  }
  const names = await git(['diff', '--name-status', '-z', base, '--', path]);
  let files = trackedChanges(names.stdout);
  if (files.get(path)?.status === 'added') {
    // A destination-only pathspec makes a rename look like an addition.
    files = trackedChanges((await git(['diff', '--name-status', '-z', base])).stdout);
  }
  const file = files.get(path);
  if (!file) return missing;
  const paths = file.oldPath ? [file.oldPath, path] : [path];
  const [stats, patch] = await Promise.all([
    git(['diff', '--numstat', '-z', base, '--', ...paths]),
    trackedPatch(info.path, base, paths, limit, info.openCodeNative),
  ]);
  applyNumstat(files, stats.stdout);
  return { ...file, ...patch, binary: !!file.binary, tooLarge: patch.truncated };
}

const inFlightFileDiffs = new Map<string, ReturnType<typeof readFileDiff>>();

export async function getLocalAgentWorktreeFileDiff(
  runId: string, info: LocalAgentWorktreeInfo, filePath: string, options: { force?: boolean } = {},
): Promise<LocalAgentFileDiffResponse> {
  const publication = assertNativePublicationSettled(info);
  const path = normalizeDiffPath(info.path, filePath);
  const base = info.baselineCommit || info.baseCommit;
  const force = options.force === true;
  const key = JSON.stringify([info.path, base, path, force, publication]);
  let pending = inFlightFileDiffs.get(key);
  if (!pending) {
    pending = readFileDiff(info, base, path, force).finally(() => inFlightFileDiffs.delete(key));
    inFlightFileDiffs.set(key, pending);
  }
  const diff = await pending;
  assertNativePublicationSettled(info, publication);
  return { runId, ...diff };
}

async function ensureGitAuthorFlags(repoDir: string): Promise<string[]> {
  try {
    const config = await runGit(repoDir, ['config', '-z', '--get-regexp', '^user\\.(name|email)$']);
    // Like git config <key>, the last value in the effective config wins.
    const values = new Map<string, string>();
    for (const row of config.stdout.split('\0')) {
      const newline = row.indexOf('\n');
      if (newline > 0) values.set(row.slice(0, newline), row.slice(newline + 1).trim());
    }
    if (values.get('user.name') && values.get('user.email')) return [];
  } catch { /* missing author config */ }
  return ['-c', 'user.name=DSH Octopus', '-c', 'user.email=octopus@local'];
}

interface SnapshotOptions {
  dir: string;
  env: NodeJS.ProcessEnv;
}

function isolateObjects(opts: SnapshotOptions, common: string) {
  const objects = join(opts.dir, 'objects');
  mkdirSync(objects);
  Object.assign(opts.env, { GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: join(common, 'objects') });
}

async function withMergeWorkspace<T>(repo: string, isolatedObjects: boolean, task: (opts: SnapshotOptions) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-merge-'));
  try {
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1', LC_ALL: 'C' };
    if (isolatedObjects) isolateObjects({ dir, env }, await commonGitDirectory(repo));
    return await task({ dir, env });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const workspaceGitFlags = ['-c', 'core.hooksPath=' + devNull, '-c', 'core.splitIndex=false', '-c', 'core.fsmonitor=false'];
function workspaceGit(repo: string, args: string[], env: NodeJS.ProcessEnv) {
  return runGit(repo, [...workspaceGitFlags, ...args], GIT_TIMEOUT_MS, env);
}

const snapshotAuthor = ['-c', 'commit.gpgSign=false', '-c', 'user.name=DSH Octopus', '-c', 'user.email=octopus@local'];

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
async function integrationSource(info: LocalAgentWorktreeInfo, opts: SnapshotOptions, mode: 'inspect' | 'plan' | 'recheck' = 'plan', name?: string) {
  const publication = assertNativePublicationSettled(info);
  if (!info.directoryIdentity || !isMergeOid(info.baseCommit) ||
      (info.baselineCommit !== undefined && !isMergeOid(info.baselineCommit)) || info.openCodeEdit || (!info.openCodeNative && hasNativeGuard(info.path)))
    throw new Error('uncertain_baseline');
  assertNoDirectPublication(info.repoRoot);
  if (info.openCodeNative) {
    await verifyManagedWorktree(info);
    await validateNativeCheckout(info);
  }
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
    info.directoryIdentity, directoryIdentity(admin), publication, info.baseCommit, info.baselineCommit, info.baseBranch, base, target.ref, destination, main, targetTree, head, tree, index])).digest('hex');
  assertNativePublicationSettled(info, publication);
  return { common, adminId: directoryIdentity(admin), git, destination, targetBranch: target.name, targetRef: target.ref, main, base, head, headTree, tree, index, paths, changedPaths, targetTree, hooks, snapshot };
}

export function inspectRootMerge(info: LocalAgentWorktreeInfo) {
  return withMergeWorkspace(info.repoRoot, false, async opts => {
    const { snapshot, targetBranch, targetRef, main, base, head, changedPaths } = await integrationSource(info, opts, 'inspect');
    return { snapshot, ...(targetRef ? { targetBranch, targetRef, targetCommit: main } : { baselineOnly: true }),
      base, workerHead: head, changedPaths };
  });
}

/** Read both sides from the very trees used to compute the pin, including
 * unstaged and untracked files that only exist in the private object store. */
export function rootReviewDiff(info: LocalAgentWorktreeInfo, expected: string, path?: string) {
  return withMergeWorkspace(info.repoRoot, false, async opts => {
    const { snapshot, targetBranch, targetRef, main, base, head, tree, changedPaths, git } = await integrationSource(info, opts, 'inspect');
    if (snapshot !== expected) throw new Error('snapshot_changed');
    const pin = { snapshot, ...(targetRef ? { targetBranch, targetRef, targetCommit: main } : { baselineOnly: true }),
      base, workerHead: head };
    const diff = ['diff', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--submodule=short'];
    if (path === undefined) {
      const files = trackedChanges(await git(info.path, [...diff, '--name-status', '-z', base, tree]));
      applyNumstat(files, await git(info.path, [...diff, '--numstat', '-z', base, tree]));
      return { pin, files: [...files.values()] };
    }
    if (typeof path !== 'string' || !changedPaths.includes(path) || win32.isAbsolute(path) || /^[A-Za-z]:/.test(path) ||
        path.split(/[\\/]/).some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git'))
      throw new InvalidDiffPath('invalid_diff_path');

    // A literal file path also matches descendants when one side is a directory.
    const specs = [':(top,literal)' + path, ':(top,exclude,literal)' + path + '/'];
    async function patch(to: string) {
      try {
        const bytes = await runGitBuffer(info.path, [...workspaceGitFlags, ...diff, '--full-index', base, to, '--', ...specs],
          GIT_TIMEOUT_MS, opts.env);
        if (bytes.includes(0) || !isUtf8(bytes)) return { bytes: Buffer.alloc(0), binary: true, tooLarge: false };
        return { bytes, binary: bytes.includes('\nBinary files '), tooLarge: false };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw error;
        return { bytes: Buffer.alloc(0), binary: false, tooLarge: true };
      }
    }
    return { pin, path, target: await patch(main), worker: await patch(tree) };
  });
}

export function recheckRootMerge(info: LocalAgentWorktreeInfo, expected: string, name: string) {
  return withMergeWorkspace(info.repoRoot, false, async opts => {
    const { snapshot, hooks } = await integrationSource(info, opts, 'recheck', name);
    if (snapshot !== expected) throw new Error('snapshot_changed');
    assertNoRepositoryChecks(hooks);
  });
}

async function reviewPlan(info: LocalAgentWorktreeInfo, opts: SnapshotOptions, reviewed?: Awaited<ReturnType<typeof integrationSource>>) {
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
    const source = tree === headTree ? head : (await git(info.path, [
      ...snapshotAuthor, 'commit-tree', tree, '-p', head, '-m', 'Worktree merge snapshot',
    ])).trim();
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

async function assertOrdinaryIndex(cwd: string, env = process.env, includeOthers = false) {
  const files = await workspaceGit(cwd, ['ls-files', '-v', '--stage', '-z', ...(includeOthers ? ['--others'] : [])], env);
  const unmerged = files.stdout.split('\0').filter(row => /^. [0-7]{6} [a-f0-9]+ [123]\t/.test(row));
  if (unmerged.length) throw new CheckoutConflict([...new Set(unmerged.map(row => row.slice(row.indexOf('\t') + 1)))]);
  const others: string[] = [];
  for (const row of files.stdout.split('\0')) {
    if (includeOthers && row.startsWith('? ')) others.push(row.slice(2));
    else if (row && (!row.startsWith('H ') || row.startsWith('H 160000'))) throw new Error('unsupported_index');
  }
  return others;
}

export async function commonGitDirectory(repo: string) {
  return (await runGit(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim();
}

// Host-owned tombstone also applies to orphan scans after the run shard is evicted.
function coverageRetentionPath(baseDir: string, path: string, identity: string) {
  const key = createHash('sha256').update(JSON.stringify([resolve(path), identity])).digest('hex');
  return join(dirname(baseDir), 'ai-covered-worktrees', key);
}

// Keep an identity-bound marker outside the checkout even when the tracker
// archives or evicts its receipt. TTL must never treat that checkout as unused.
function retentionPath(baseDir: string, path: string, identity: string) {
  return join(dirname(baseDir), 'manual-merge-retained', basename(coverageRetentionPath(baseDir, path, identity)));
}

export function markManualRetention(baseDir: string, tree: LocalAgentWorktreeInfo) {
  if (directoryIdentity(tree.path) !== tree.directoryIdentity) throw new Error('checkout_changed');
  mkdirSync(retentionPath(baseDir, tree.path, tree.directoryIdentity), { recursive: true, mode: 0o700 });
}

function assertCleanupAllowed(baseDir: string, path: string, manual = false) {
  if (!manual && existsSync(retentionPath(baseDir, path, directoryIdentity(path)))) throw new Error('manual_receipt_required');
  if (lstatSync(coverageRetentionPath(baseDir, path, directoryIdentity(path)), { throwIfNoEntry: false }))
    throw new Error('ai_covered_retained');
}

// Transfer only the final commit and its reachable delta. Intermediate trees,
// rejected files and per-worker snapshot commits stay in the private store.
async function importCandidate(repo: string, env: NodeJS.ProcessEnv, main: string, commit: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const options = { cwd: repo, timeout: GIT_TIMEOUT_MS, windowsHide: true, signal };
  const pack = spawn('git', ['pack-objects', '--revs', '--stdout', '--quiet'],
    { ...options, env, stdio: ['pipe', 'pipe', 'ignore'] });
  const unpack = execFileAsync('git', ['unpack-objects', '-q'], options);
  pack.stdin.on('error', () => {}); // The exit status and pipe report an early exit.
  try {
    const done = once(pack, 'close');
    pack.stdin.end(commit + '\n^' + main + '\n');
    const [[code]] = await Promise.all([done, pipeline(pack.stdout, unpack.child.stdin!, { signal }), unpack]);
    if (code !== 0) throw new Error('candidate_import_failed');
  } finally {
    if (pack.exitCode === null) pack.kill();
    if (unpack.child.exitCode === null) unpack.child.kill();
  }
}

export async function withManualCandidate<T>(
  members: { worktree: LocalAgentWorktreeInfo; snapshot?: string }[], name: string, message: string | undefined,
  signal: AbortSignal, accept: (candidate: {
    main: string; commit: string; tree: string; paths: string[]; snapshots: string[];
    sources: Pick<ManualProof, 'head' | 'tree' | 'index' | 'adminId' | 'seal'>[];
    destination: Awaited<ReturnType<typeof targetCheckout>>; common: string;
    persist(): Promise<void>;
  }) => Promise<T>) {
  if (!members.length) throw new Error('empty_selection');
  const publications = members.map(member => assertNativePublicationSettled(member.worktree));
  const repo = members[0]!.worktree.repoRoot;
  return withMergeWorkspace(repo, true, async opts => {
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
      const plan = await reviewPlan(member.worktree, opts, sources[i]!);
      if (plan.external) throw new Error('already_merged');
      let tree = plan.mergedTree;
      if (candidate !== main) {
        const patch = await git([...snapshotAuthor, 'commit-tree', tree, '-p', main, '-m', 'Selected worktree']);
        const merged = await mergeTrees(repo, main, candidate, patch, opts);
        if (merged.conflicted) throw new MergeDecisionRequired('conflict',
          merged.conflicts, sources[i]!.snapshot, sources[i]!.common);
        tree = merged.tree;
      }
      candidate = await git([...snapshotAuthor, 'commit-tree', tree, '-p', main, '-m',
        message ?? ('Integrate ' + members.map(m => m.worktree.branch).join(', '))]);
    }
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
    members.forEach((member, index) => assertNativePublicationSettled(member.worktree, publications[index]));
    const first = sources[0]!;
    const paths = await first.paths(main, candidate);
    if (!paths.length) throw new Error('already_merged');
    const scope = new Set(sources.flatMap(s => s.changedPaths));
    if (paths.some(p => !scope.has(p))) throw new Error('integration_diff_changed');
    return accept({ main, commit: candidate, tree: await git(['rev-parse', candidate + '^{tree}']), paths, common: first.common, destination: first.destination,
      snapshots: sources.map(s => s.snapshot),
      sources: sources.map(({ head, tree, index, adminId }, i) => ({ head, tree, index, adminId, ...(publications[i] && { seal: publications[i] }) })),
      persist: () => importCandidate(repo, opts.env, main, candidate, signal) });
  });
}

const inFlightWorktreeRemovals = new Map<string, Promise<void>>();

function withWorktreePathLock(worktreePath: string, task: () => Promise<void>): Promise<void> {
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

async function assertSoleBranchCheckout(repo: string, branch: string, expected: string | null, native = false) {
  const args = ['worktree', 'list', '--porcelain', '-z'];
  const list = await (native ? runNativeGit(repo, args) : workspaceGit(repo, args, process.env));
  const records = list.stdout.split('\0\0').filter(row => row.split('\0').includes('branch refs/heads/' + branch));
  if (records.length > 1 || records.some(row => expected === null || row.split('\0')[0] !== 'worktree ' + expected))
    throw new Error('branch_checked_out_elsewhere');
}

type CleanupCheck = () => void | Promise<void>;
type CleanupTransaction = { guard(): void; finish(): Promise<void>; onRemoved(): void };

export class CleanupIncomplete extends Error {
  constructor(reason: 'cleanup_quarantined' | 'cleanup_branch_pending' | 'cleanup_unconfirmed' | 'cleanup_receipt_pending') { super(reason); }
}

// A failure before removal may return only the same registered directory to
// an empty original location. A replacement or ambiguous move keeps the log.
async function quarantineCheckout(info: LocalAgentWorktreeInfo, check: CleanupCheck,
  validate: (moved: string) => Promise<void>, transaction: CleanupTransaction) {
  await assertSoleBranchCheckout(info.repoRoot, info.branch, info.path, info.openCodeNative);
  const native = !!info.openCodeNative;
  const git = (args: string[]) => native ? runNativeGit(info.repoRoot, args) : workspaceGit(info.repoRoot, args, process.env);
  const dir = native ? nativeJournalPath(info.path) : mkdtempSync(join(dirname(info.path), '.manual-cleanup-'));
  if (native) mkdirSync(dir, { mode: 0o700 });
  const path = join(dir, basename(info.path));
  const log = join(dir, 'cleanup.json');
  const journal = { original: info.path, quarantined: path, branch: info.branch, identity: info.directoryIdentity,
    head: info.mergedSourceCommit ?? info.baselineCommit ?? info.baseCommit, commit: info.mergeCommit,
    batchId: info.agentMerge?.batchId };
  const clear = () => { unlinkSync(log); rmdirSync(dir); };
  let removing = false, committed = false;
  try {
    writeFileSync(log, JSON.stringify(journal), { flag: 'wx', mode: 0o600 });
    transaction.guard();
    await git(['worktree', 'move', info.path, path]);
    await validate(path);
    await check();
    await validate(path);
    await assertSoleBranchCheckout(info.repoRoot, info.branch, path, info.openCodeNative);
    if (directoryIdentity(path) !== info.directoryIdentity || realpathSync(path) !== path) throw new Error('checkout_changed');
    transaction.guard();
    removing = true;
    await git(['worktree', 'remove', '--force', path]);
    if (lstatSync(path, { throwIfNoEntry: false })) throw new Error('checkout_changed');
    await assertSoleBranchCheckout(info.repoRoot, info.branch, null, info.openCodeNative);
    transaction.guard();
    await transaction.finish();
    committed = true;
    if (native) unlinkSync(nativeSealPath(info.path));
    transaction.onRemoved();
    clear();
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
        await git(['worktree', 'move', path, info.path]);
      }
      if (directoryIdentity(info.path) !== info.directoryIdentity || realpathSync(info.path) !== info.path ||
          lstatSync(path, { throwIfNoEntry: false })) throw new Error('checkout_changed');
      // The native journal intentionally fences verifyManagedWorktree here.
      const listing = await git(['worktree', 'list', '--porcelain', '-z']);
      if (!listing.stdout.split('\0\0').some(row => row.split('\0')[0] === 'worktree ' + info.path &&
          row.split('\0').includes('branch refs/heads/' + info.branch))) throw new Error('checkout_changed');
      if (existsSync(log)) unlinkSync(log);
      rmdirSync(dir);
    } catch { throw new CleanupIncomplete(existsSync(path) ? 'cleanup_quarantined' : 'cleanup_unconfirmed'); }
    throw error;
  }
}

async function removeNativeCheckout(info: LocalAgentWorktreeInfo, baseDir: string, check: CleanupCheck,
  cleanOnly: boolean, transaction?: CleanupTransaction) {
  if (dirname(info.path) !== resolve(baseDir) || !isStrictPhysicalChild(baseDir, info.path))
    throw new PreparationRefused('Native cleanup requires the original managed path.');
  const active = { ...info, status: 'active' as const };
  const publication = assertNativePublicationSettled(active);
  await verifyManagedWorktree(active);
  await validateNativeCheckout(active);
  if (cleanOnly && (await runNativeGit(info.path, ['status', '--porcelain', '-z', '-uall', '--ignored=matching'])).stdout)
    throw new PreparationRefused('Native expiry will not remove a worktree with changes.');
  await check();
  assertNativePublicationSettled(active, publication);
  return quarantineCheckout(info, check, async path => {
    await verifyManagedWorktree({ ...active, path });
    await validateNativeCheckout(active, undefined, path);
  }, transaction ?? {
    guard() {}, onRemoved() {},
    async finish() {
      await runNativeGit(info.repoRoot, ['update-ref', '-d', 'refs/heads/' + info.branch, info.baselineCommit ?? info.baseCommit]);
    },
  });
}

export async function discardLocalAgentWorktree(info: LocalAgentWorktreeInfo, baseDir?: string): Promise<void> {
  return withWorktreePathLock(info.path, async () => {
    if (info.openCodeNative) {
      if (!baseDir) throw new PreparationRefused('Native discard requires the configured worktree storage root.');
      return removeNativeCheckout(info, baseDir, () => {}, false);
    }
    if (hasNativeGuard(info.path)) throw new PreparationRefused('Native worktree requires its original managed receipt.');
    await assertSoleBranchCheckout(info.repoRoot, info.branch, info.path, info.openCodeNative);
    // Unlink any shared directory symlinks first so cleanup never touches target contents.
    for (const relPath of activeLinkedSymlinks(info)) {
      try { rmSync(join(info.path, relPath), { force: true }); } catch { /* ignore */ }
    }
    try {
      if (existsSync(info.path)) {
        await runGit(info.repoRoot, ['worktree', 'remove', '--force', info.path]);
      } else if (existsSync(info.repoRoot)) {
        await runGit(info.repoRoot, ['worktree', 'prune']);
      }
    } catch {
      try { rmSync(info.path, { recursive: true, force: true }); } catch { /* ignore */ }
      try { await runGit(info.repoRoot, ['worktree', 'prune']); } catch { /* ignore */ }
    }
    try {
      await runGit(info.repoRoot, ['branch', '-D', '--', info.branch]);
    } catch { /* branch already deleted or never created */ }
    // A failed best-effort removal must not be reported as successful to callers
    // that may subsequently remove the only record pointing to this worktree.
    if (existsSync(info.path)) throw new Error(`Could not remove worktree directory: ${info.path}`);
    if (await runGitOk(info.repoRoot, ['show-ref', '--verify', '--quiet', '--', 'refs/heads/' + info.branch])) {
      throw new Error(`Could not remove worktree branch: ${info.branch}`);
    }
    const worktrees = await runGit(info.repoRoot, ['worktree', 'list', '--porcelain', '-z']);
    if (worktrees.stdout.split('\0\0').some(record => record.split('\0').includes('worktree ' + info.path)))
      throw new Error(`Could not unregister worktree: ${info.path}`);
  });
}

type TreeFileState =
  | { kind: 'file' | 'symlink'; content: Buffer }
  | 'missing'
  | 'unreadable';

function treeFileStatesEqual(a: TreeFileState, b: TreeFileState): boolean {
  if (a === 'unreadable' || b === 'unreadable') return false;
  if (a === 'missing' || b === 'missing') return a === b;
  return a.kind === b.kind && a.content.equals(b.content);
}

function inspectParentChain(root: string, candidate: string): 'ok' | 'missing' | 'unsafe' {
  const resolvedRoot = resolve(root);
  const parent = dirname(resolve(candidate));
  if (parent === resolvedRoot) return 'ok';
  if (!isWithinRoot(resolvedRoot, parent)) return 'unsafe';
  const ancestor = inspectParentChain(resolvedRoot, parent);
  if (ancestor !== 'ok') return ancestor;
  const st = lstatSync(parent, { throwIfNoEntry: false });
  if (!st) return 'missing';
  if (st.isSymbolicLink()) return 'unsafe';
  return st.isDirectory() ? 'ok' : 'missing';
}

function readWorkingTreeEntry(root: string, relPath: string): TreeFileState {
  if (!relPath || relPath.includes('\0') || relPath.split('/').some(seg => seg === '..' || seg.toLowerCase() === '.git')) {
    return 'unreadable';
  }
  const full = resolve(root, relPath);
  if (!isWithinRoot(root, full)) return 'unreadable';
  const parentState = inspectParentChain(root, full);
  if (parentState === 'unsafe') return 'unreadable';
  if (parentState === 'missing') return 'missing';
  const st = lstatSync(full, { throwIfNoEntry: false });
  if (!st) return 'missing';
  try {
    if (st.isSymbolicLink()) {
      return { kind: 'symlink', content: Buffer.from(readlinkSync(full), 'utf8') };
    }
    if (st.isFile()) {
      if (st.nlink !== 1 || st.size > MAX_ABSORPTION_FILE_BYTES) return 'unreadable';
      const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const buf = Buffer.allocUnsafe(st.size);
        let offset = 0;
        while (offset < st.size) {
          const read = readSync(fd, buf, offset, st.size - offset, offset);
          if (read <= 0) break;
          offset += read;
        }
        return { kind: 'file', content: offset === st.size ? buf : buf.subarray(0, offset) };
      } finally {
        closeSync(fd);
      }
    }
    return 'unreadable';
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

async function readGitTreeEntry(repoDir: string, ref: string, relPath: string, env?: NodeJS.ProcessEnv): Promise<TreeFileState> {
  try {
    const listed = await runGit(
      repoDir,
      ['--no-optional-locks', '--literal-pathspecs', 'ls-tree', '-l', '-z', ref, '--', relPath],
      RECONCILE_GIT_TIMEOUT_MS, env,
    );
    if (!listed.stdout) return 'missing';
    const first = listed.stdout.split('\0')[0];
    if (!first) return 'missing';
    const tab = first.indexOf('\t');
    if (tab < 0) return 'unreadable';
    const parts = first.slice(0, tab).trim().split(/\s+/);
    const [mode, type, oid, sizeRaw] = parts;
    if (type !== 'blob' || !oid) return 'unreadable';
    const size = Number(sizeRaw);
    if (!Number.isFinite(size) || size < 0 || size > MAX_ABSORPTION_FILE_BYTES) return 'unreadable';
    const content = await runGitBuffer(repoDir, ['--no-optional-locks', 'cat-file', 'blob', oid], RECONCILE_GIT_TIMEOUT_MS, env);
    return { kind: mode === '120000' ? 'symlink' : 'file', content };
  } catch {
    return 'unreadable';
  }
}

// Batch by path count and byte size. A listing that cannot be matched exactly
// (e.g. a file/directory replacement) falls back to literal single-path reads.
async function readTreeBatch(repo: string, ref: string, paths: string[]): Promise<Map<string, TreeFileState> | undefined> {
  if (paths.length < 2 || paths.some(path => path.includes('\uFFFD'))) return;
  try {
    const { stdout } = await runGit(repo, ['--no-optional-locks', '--literal-pathspecs',
      'ls-tree', '-l', '-z', ref, '--', ...paths], RECONCILE_GIT_TIMEOUT_MS);
    const entries = new Map<string, TreeFileState>(paths.map(path => [path, 'missing']));
    const blobs: Array<{ path: string; oid: string; size: number; kind: 'symlink' | 'file' }> = [];
    let bytes = 0;
    for (const record of stdout.split('\0')) {
      if (!record) continue;
      const tab = record.indexOf('\t');
      const path = record.slice(tab + 1);
      if (tab < 0 || entries.get(path) !== 'missing') return;
      const [mode, type, oid, sizeText] = record.slice(0, tab).split(/\s+/);
      if (type !== 'blob' || !oid || !/^[a-f0-9]{40,64}$/.test(oid)) return;
      const size = Number(sizeText);
      entries.set(path, 'unreadable');
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_ABSORPTION_FILE_BYTES) continue;
      bytes += size;
      if (bytes > MAX_ABSORPTION_FILE_BYTES) return;
      blobs.push({ path, oid, size, kind: mode === '120000' ? 'symlink' : 'file' });
    }
    if (!blobs.length) return entries;

    const batch = execFileAsync('git', ['--no-optional-locks', 'cat-file', '--batch'], {
      cwd: repo, encoding: 'buffer', windowsHide: true, timeout: RECONCILE_GIT_TIMEOUT_MS,
      maxBuffer: MAX_ABSORPTION_FILE_BYTES + 64 * 1024,
    });
    batch.child.stdin!.on('error', () => {}); // Exit status and framing detect early closure.
    batch.child.stdin!.end(blobs.map(blob => blob.oid + '\n').join(''));
    const data = (await batch).stdout;
    let offset = 0;
    for (const { path, oid, size, kind } of blobs) {
      const header = data.indexOf(10, offset);
      if (header < 0 || data.toString('utf8', offset, header) !== oid + ' blob ' + size) return;
      const end = header + 1 + size;
      if (data[end] !== 10) return;
      entries.set(path, { kind, content: data.subarray(header + 1, end) });
      offset = end + 1;
    }
    if (offset === data.length) return entries;
  } catch { /* Keep the existing per-file missing/unreadable handling. */ }
}

async function resolveBaseBranchRef(repoRoot: string, baseBranch: string): Promise<string | undefined> {
  if (baseBranch && baseBranch !== 'HEAD') {
    const candidate = `refs/heads/${baseBranch}`;
    if (await runGitOk(repoRoot, ['--no-optional-locks', 'show-ref', '--verify', '--quiet', candidate])) {
      return candidate;
    }
  }
  if (await runGitOk(repoRoot, ['--no-optional-locks', 'rev-parse', '--verify', '--quiet', 'HEAD'])) {
    return 'HEAD';
  }
  return undefined;
}

async function areCommitsPatchEquivalent(cwd: string, upstreamRef: string, headRef: string, limitRef?: string): Promise<boolean> {
  try {
    const args = limitRef
      ? ['--no-optional-locks', 'cherry', upstreamRef, headRef, limitRef]
      : ['--no-optional-locks', 'cherry', upstreamRef, headRef];
    const out = (await runGit(cwd, args, RECONCILE_GIT_TIMEOUT_MS)).stdout;
    const lines = out.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    return lines.length > 0 && !lines.some(line => line.startsWith('+ '));
  } catch {
    return false;
  }
}

function summarizeDiffFiles(files: readonly LocalAgentDiffFile[]): { changedFilesCount: number; additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { changedFilesCount: files.length, additions, deletions };
}

function collectChangedFilesAgainst(
  worktreePath: string,
  baseRef: string,
  excludedSymlinks: ReadonlySet<string>,
): Promise<LocalAgentDiffFile[]> {
  return collectChangeManifest(worktreePath, baseRef,
    args => runGit(worktreePath, ['--no-optional-locks', ...args], RECONCILE_GIT_TIMEOUT_MS),
    () => excludedSymlinks);
}

export async function reconcileLocalAgentWorktree(info: LocalAgentWorktreeInfo): Promise<WorktreeReconcileOutcome> {
  const publication = assertNativePublicationSettled(info);
  if (info.openCodeNative && info.status === 'active' && existsSync(info.path)) {
    await verifyManagedWorktree(info);
    await validateNativeCheckout(info);
  }
  let outcome: WorktreeReconcileOutcome;
  try { outcome = await inspectWorktreeChanges(info); }
  catch (error) {
    // A missing historical target must not block scans or authorize cleanup.
    if (!info.agentMerge || !(error instanceof Error) || !['target_changed', 'invalid_target'].includes(error.message)) throw error;
    outcome = { state: 'pending_changes', hasChanges: true, detail: error.message };
  }
  assertNativePublicationSettled(info, publication);
  if (outcome.state !== 'merged_external') return outcome;
  try {
    const plan = await withMergeWorkspace(info.repoRoot, true, opts => reviewPlan(info, opts));
    assertNativePublicationSettled(info, publication);
    if (plan.external) return { ...outcome, branchMerged: true, sourceCommit: plan.worker, targetCommit: plan.main };
  } catch { /* File-copy and patch-equivalence observations alone cannot close a run. */ }
  assertNativePublicationSettled(info, publication);
  return { ...outcome, state: 'pending_changes', hasChanges: true, branchMerged: false, detail: 'Committed integration could not be verified' };
}

async function inspectWorktreeChanges(info: LocalAgentWorktreeInfo): Promise<WorktreeReconcileOutcome> {
  const baseRef = info.baselineCommit ?? info.baseCommit;
  const repoExists = Boolean(info.repoRoot && existsSync(info.repoRoot));

  // Case 1: Directory missing on disk.
  if (!existsSync(info.path)) {
    if (!repoExists) {
      return {
        state: 'missing',
        hasChanges: false,
        branchMerged: false,
        branchExists: false,
        hasUnmergedCommits: false,
        detail: 'Worktree directory and source repository no longer exist',
      };
    }
    const branchRef = `refs/heads/${info.branch}`;
    const branchExists = Boolean(info.branch) && await runGitOk(info.repoRoot, ['--no-optional-locks', 'show-ref', '--verify', '--quiet', branchRef]);
    if (!branchExists) {
      return {
        state: 'missing',
        hasChanges: false,
        branchMerged: false,
        branchExists: false,
        hasUnmergedCommits: false,
        detail: 'Worktree directory and branch ref are no longer present',
      };
    }
    const baseBranchRef = info.agentMerge ? (await reviewTarget(info)).oid : await resolveBaseBranchRef(info.repoRoot, info.baseBranch);
    let aheadCount = 0;
    try {
      aheadCount = Number((await runGit(info.repoRoot, ['--no-optional-locks', 'rev-list', '--count', `${baseRef}..${branchRef}`], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim()) || 0;
    } catch {
      aheadCount = 1;
    }
    if (aheadCount === 0) {
      return {
        state: 'missing',
        hasChanges: false,
        branchMerged: false,
        branchExists: true,
        hasUnmergedCommits: false,
        detail: 'Worktree directory is missing; branch has no commits ahead of baseline',
      };
    }
    if (baseBranchRef) {
      if (await runGitOk(info.repoRoot, ['--no-optional-locks', 'merge-base', '--is-ancestor', branchRef, baseBranchRef])) {
        return {
          state: 'missing',
          hasChanges: false,
          branchMerged: true,
          branchExists: true,
          hasUnmergedCommits: false,
          detail: 'Worktree directory is missing; branch is already merged into base branch',
        };
      }
    }
    return {
      state: 'missing',
      hasChanges: true,
      branchMerged: false,
      branchExists: true,
      hasUnmergedCommits: true,
      detail: 'Worktree directory is missing; branch still contains unmerged commits',
    };
  }

  // Case 2: Directory exists on disk.
  const linked = activeLinkedSymlinks(info);
  let files: LocalAgentDiffFile[];
  try {
    files = await collectChangedFilesAgainst(info.path, baseRef, linked);
  } catch (err) {
    return {
      state: 'pending_changes',
      hasChanges: true,
      detail: `Could not inspect Git worktree state: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (files.length === 0) {
    return {
      state: 'empty',
      hasChanges: false,
      changedFilesCount: 0,
      additions: 0,
      deletions: 0,
    };
  }

  const summary = summarizeDiffFiles(files);
  if (!repoExists) {
    return {
      state: 'pending_changes',
      hasChanges: true,
      ...summary,
      detail: 'Source repository no longer exists on disk',
    };
  }

  const baseBranchRef = info.agentMerge ? (await reviewTarget(info)).oid : await resolveBaseBranchRef(info.repoRoot, info.baseBranch);

  // Ancestry & patch-equivalence checks when worktree has only clean commits ahead of baseRef.
  try {
    const linkedExcludes = gitPathspecWithExcludes(linked);
    const porcelain = (await runGit(info.path, ['--no-optional-locks', 'status', '--porcelain', ...linkedExcludes], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim();
    if (!porcelain && baseBranchRef) {
      const wtHead = (await runGit(info.path, ['--no-optional-locks', 'rev-parse', 'HEAD'], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim();
      const aheadCount = Number((await runGit(info.path, ['--no-optional-locks', 'rev-list', '--count', `${baseRef}..${wtHead}`], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim()) || 0;
      if (aheadCount > 0 && wtHead) {
        if (await runGitOk(info.repoRoot, ['--no-optional-locks', 'merge-base', '--is-ancestor', wtHead, baseBranchRef])) {
          return {
            state: 'merged_external',
            hasChanges: false,
            branchMerged: true,
            detail: 'Branch commits are merged into base branch',
          };
        }
        if (await areCommitsPatchEquivalent(info.repoRoot, baseBranchRef, wtHead, baseRef)) {
          return {
            state: 'merged_external',
            hasChanges: false,
            branchMerged: true,
            detail: 'All commits are patch-equivalent in base branch',
          };
        }
      }
    }
  } catch { /* fall through to content comparison */ }

  // External git apply / file-copy absorption & divergence check (handles committed and uncommitted edits).
  const targetPaths = new Set<string>();
  for (const file of files) {
    targetPaths.add(file.path);
    if (file.oldPath) targetPaths.add(file.oldPath);
  }
  if (targetPaths.size > MAX_ABSORPTION_CHECK_FILES) {
    return { state: 'pending_changes', hasChanges: true, ...summary };
  }

  let mainCurrentBranch = '';
  try {
    mainCurrentBranch = (await runGit(info.repoRoot, ['--no-optional-locks', 'rev-parse', '--abbrev-ref', 'HEAD'], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim();
  } catch { /* ignore */ }
  const branch = info.agentMerge ? info.agentMerge.targetBranch ?? 'main' : info.baseBranch;
  const checkMainWorkingTree = !baseBranchRef || branch === 'HEAD' || mainCurrentBranch === branch;

  const paths = [...targetPaths];
  let allAbsorbed = true;
  for (let offset = 0; offset < paths.length; offset += 64) {
    const chunk = paths.slice(offset, offset + 64);
    const main = baseBranchRef ? await readTreeBatch(info.repoRoot, baseBranchRef, chunk) : undefined;
    let base: Map<string, TreeFileState> | undefined;
    let loadedBase = false;
    for (const relPath of chunk) {
      const wtEntry = readWorkingTreeEntry(info.path, relPath);
      if (wtEntry === 'unreadable') return { state: 'pending_changes', hasChanges: true, ...summary };
      const mainWtEntry = checkMainWorkingTree ? readWorkingTreeEntry(info.repoRoot, relPath) : 'unreadable';
      if (treeFileStatesEqual(wtEntry, mainWtEntry)) continue;
      const mainHeadEntry = baseBranchRef
        ? main?.get(relPath) ?? await readGitTreeEntry(info.repoRoot, baseBranchRef, relPath) : 'unreadable';
      if (treeFileStatesEqual(wtEntry, mainHeadEntry)) continue;
      allAbsorbed = false;
      if (!loadedBase) {
        base = await readTreeBatch(info.path, baseRef, chunk);
        loadedBase = true;
      }
      const baseEntry = base?.get(relPath) ?? await readGitTreeEntry(info.path, baseRef, relPath);
      const comparisonMain = checkMainWorkingTree ? mainWtEntry : mainHeadEntry;
      // One unabsorbed path unchanged on main rules out both merge and divergence.
      if (baseEntry === 'unreadable' || comparisonMain === 'unreadable' || treeFileStatesEqual(comparisonMain, baseEntry)) {
        return { state: 'pending_changes', hasChanges: true, ...summary };
      }
    }
  }

  if (allAbsorbed) {
    return {
      state: 'merged_external',
      hasChanges: false,
      detail: 'All changed files are already present on the target',
    };
  }
  return {
    state: 'diverged',
    hasChanges: true,
    ...summary,
    detail: 'The target branch has newer changes in overlapping files',
  };
}

/** Computes total regular-file bytes inside a directory without ever traversing or counting symlinks. */
export function computeDirectorySizeBytes(dirPath: string): number {
  let total = 0;
  let entriesSeen = 0;
  const walk = (current: string, depth: number) => {
    if (depth > MAX_DIR_SCAN_DEPTH || entriesSeen >= MAX_DIR_SCAN_ENTRIES) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      entriesSeen++;
      if (entriesSeen > MAX_DIR_SCAN_ENTRIES) return;
      if (entry.isSymbolicLink()) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        try {
          total += lstatSync(full).size;
        } catch { /* ignore disappearing entry */ }
      }
    }
  };
  walk(dirPath, 0);
  return total;
}

// Use the Git index as the content digest for unchanged tracked paths. Git's
// C rows identify working changes, even when the staged version differs too.
// Keep the manifest and all file bytes local to this inspection.
async function storageIndex(item: WorktreeStorageItem) {
  const root = item.path;
  const hash = createHash('sha256');
  const clean = new Set<string>();
  if (realpathSync.native(root) !== root || directoryIdentity(root) !== item.directoryIdentity)
    throw new Error('checkout_changed');
  const pointer = lstatSync(join(root, '.git'), { throwIfNoEntry: false });
  if (!pointer && !item.runId && !item.repoRoot && item.classification === 'orphan_clean')
    return { hash, clean, emptyOnly: true };
  if (!pointer?.isFile() || pointer.nlink !== 1 || !item.repoRoot || !item.branch)
    throw new Error('unverified_directory');
  const [top, common, admin, index, head, ref] = await checkoutFields(root, [
    ['--show-toplevel'], ['--git-common-dir'], ['--absolute-git-dir'], ['--git-path', 'index'],
    ['HEAD'], ['--symbolic-full-name', 'HEAD'],
  ]);
  if (top !== root || !common || !admin || dirname(admin) !== join(common, 'worktrees') ||
      realpathSync.native(admin) !== admin || common !== await commonGitDirectory(item.repoRoot) ||
      index !== join(admin, 'index') || !lstatSync(index).isFile() || existsSync(index + '.lock') ||
      !isMergeOid(head) || ref !== 'refs/heads/' + item.branch) throw new Error('checkout_changed');
  await assertResolverGitConfig(root);
  const start = lstatSync(index, { bigint: true });
  if (start.nlink !== 1n) throw new Error('unsupported_index');
  const listing = await runGitBuffer(root, [...workspaceGitFlags, '--no-optional-locks',
    '-c', 'core.trustctime=true', '-c', 'core.checkStat=default', 'ls-files', '--cached', '--modified', '--stage', '-v', '-z']);
  if (!isUtf8(listing)) throw new Error('unsupported_index');
  hash.update(JSON.stringify([common, directoryIdentity(common), admin, directoryIdentity(admin), head, ref])).update(listing);
  for (const line of listing.toString().split('\0')) {
    if (!line) continue;
    const tab = line.indexOf('\t');
    if (tab < 0 || !/^[HC] (100644|100755|120000) (?:[a-f0-9]{40}|[a-f0-9]{64}) 0$/.test(line.slice(0, tab)))
      throw new Error('unsupported_index');
    const path = line.slice(tab + 1);
    if (line[0] === 'H') clean.add(path);
    else clean.delete(path);
  }
  const unchanged = () => {
    const end = lstatSync(index, { bigint: true });
    return start.dev === end.dev && start.ino === end.ino && start.ctimeNs === end.ctimeNs &&
      start.size === end.size && !existsSync(index + '.lock');
  };
  return { hash, clean, emptyOnly: false, unchanged };
}

// Piggyback on the existing size walk. Include ignored and untracked files,
// modes, links and empty directories. Never follow a link to collect bytes.
// A partial size estimate is useful for display but cannot authorize deletion.
async function storageInventory(root: string, index?: Awaited<ReturnType<typeof storageIndex>>) {
  let total = 0, entriesSeen = 0, bytes = 0, files = 0;
  let hash = index?.hash;
  let buffer: Buffer | undefined;
  const walk = async (current: string, depth: number): Promise<void> => {
    if (depth > MAX_DIR_SCAN_DEPTH || entriesSeen >= MAX_DIR_SCAN_ENTRIES) { hash = undefined; return; }
    const dir = await lstat(current, { bigint: true });
    if (!dir.isDirectory() || realpathSync.native(current) !== current) throw new Error('checkout_changed');
    const entries = await readdir(current, { withFileTypes: true, encoding: 'utf8' });
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    if (entries.length && index?.emptyOnly) hash = undefined;
    const subdirs: string[] = [];
    for (let offset = 0; offset < entries.length; offset += 32) {
      const batch = entries.slice(offset, offset + 32);
      const stats = await Promise.all(batch.map(entry => lstat(join(current, entry.name), { bigint: true }).catch(() => undefined)));
      for (const [i, entry] of batch.entries()) {
        if (++entriesSeen > MAX_DIR_SCAN_ENTRIES) { hash = undefined; return; }
        const st = stats[i];
        if (!st || entry.name.includes('\uFFFD')) { hash = undefined; continue; }
        const full = join(current, entry.name);
        const path = full.slice(root.length + 1).split(sep).join('/');
        if (st.isDirectory() && st.dev === dir.dev) subdirs.push(full);
        if (st.dev !== dir.dev) { hash = undefined; continue; }
        if (st.isFile()) total += Number(st.size);
        if (!hash) continue;
        hash.update(JSON.stringify([path, st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].map(String)));
        if (entry.name.toLowerCase() === '.git') {
          if (path !== '.git' || !st.isFile()) hash = undefined;
          continue;
        }
        if (st.isDirectory()) continue;
        if (st.isSymbolicLink()) {
          hash.update(readlinkSync(full, { encoding: 'buffer' })).update('\0');
          continue;
        }
        if (!st.isFile() || st.nlink !== 1n) { hash = undefined; continue; }
        if (index?.clean.has(path)) continue;
        bytes += Number(st.size);
        if (++files > MAX_COPY_TOTAL_ENTRIES || bytes > MAX_STORAGE_HASH_BYTES || st.size > MAX_ABSORPTION_FILE_BYTES ||
            realpathSync.native(current) !== current) { hash = undefined; continue; }
        const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const same = () => {
            const actual = fstatSync(fd, { bigint: true });
            return actual.isFile() && actual.dev === st.dev && actual.ino === st.ino && actual.nlink === 1n &&
              actual.size === st.size && actual.ctimeNs === st.ctimeNs && actual.mtimeNs === st.mtimeNs;
          };
          if (!same()) throw new Error('checkout_changed');
          buffer ??= Buffer.allocUnsafe(65536);
          for (let done = 0; done < Number(st.size);) {
            const n = readSync(fd, buffer, 0, Math.min(buffer.length, Number(st.size) - done), done);
            if (!n) throw new Error('checkout_changed');
            hash.update(buffer.subarray(0, n));
            done += n;
          }
          if (!same()) throw new Error('checkout_changed');
        } finally { closeSync(fd); }
      }
    }
    for (const subdir of subdirs) await walk(subdir, depth + 1);
    if (hash) {
      const end = await lstat(current, { bigint: true });
      if (end.dev !== dir.dev || end.ino !== dir.ino || end.ctimeNs !== dir.ctimeNs) hash = undefined;
    }
  };
  try {
    await walk(root, 0);
    if (index?.unchanged && !index.unchanged()) hash = undefined;
  } catch { hash = undefined; }
  return { sizeBytes: total, digest: hash?.digest('hex') };
}

export async function computeDirectorySizeBytesAsync(dirPath: string): Promise<number> {
  return (await storageInventory(dirPath)).sizeBytes;
}

interface OrphanInspectionResult {
  repoRoot?: string;
  baseBranch?: string;
  branch?: string;
  classification: 'orphan_clean' | 'orphan_dirty';
  hasChanges: boolean;
  changedFilesCount?: number;
  additions?: number;
  deletions?: number;
  detail?: string;
}

async function orphanRepository(root: string) {
  try {
    const top = await runGit(root, ['--no-optional-locks', 'rev-parse', '--show-toplevel'], RECONCILE_GIT_TIMEOUT_MS);
    const repoRoot = top.stdout.trim();
    if (!repoRoot) return;
    const branch = await runGit(repoRoot, ['--no-optional-locks', 'rev-parse', '--abbrev-ref', 'HEAD'], RECONCILE_GIT_TIMEOUT_MS)
      .catch(() => undefined);
    return { repoRoot, baseBranch: branch?.stdout.trim() || 'HEAD' };
  } catch { return; }
}

type OrphanRepositories = Map<string, ReturnType<typeof orphanRepository>>;

async function resolveWorktreeGitPointer(dirPath: string, repos: OrphanRepositories) {
  const dotGit = join(dirPath, '.git');
  const st = lstatSync(dotGit, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.size > 64 * 1024) return undefined;
  let content: string;
  try {
    content = readFileSync(dotGit, 'utf8');
  } catch {
    return undefined;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(content);
  if (!match?.[1]) return undefined;
  const gitDir = resolve(dirPath, match[1].trim());
  if (!existsSync(gitDir)) return undefined;

  let branch: string | undefined;
  try {
    const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
    if (head.startsWith('ref: refs/heads/')) {
      const candidate = head.slice('ref: refs/heads/'.length).trim();
      if (candidate.startsWith(WORKTREE_BRANCH_PREFIX)) {
        branch = candidate;
      }
    }
  } catch { /* detached or unreadable HEAD */ }

  let commonDir = gitDir;
  const commonDirFile = join(gitDir, 'commondir');
  try {
    if (lstatSync(commonDirFile).isFile()) {
      commonDir = resolve(gitDir, readFileSync(commonDirFile, 'utf8').trim());
    }
  } catch { /* use gitDir */ }

  const root = dirname(commonDir);
  if (basename(commonDir) !== '.git' || !existsSync(root)) return { branch };
  // Sibling checkouts share one source checkout. Never reuse across scans.
  if (!repos.has(root)) repos.set(root, orphanRepository(root));
  const repo = await repos.get(root);
  return { branch, repoRoot: repo?.repoRoot, baseBranch: repo?.baseBranch };
}

function findLinkedRepoSymlinks(dirPath: string, repoRoot: string): Set<string> {
  const result = new Set<string>();
  let realRepo: string;
  try {
    realRepo = realpathSync(repoRoot);
  } catch {
    return result;
  }
  const entries = (() => {
    try { return readdirSync(dirPath, { withFileTypes: true }); } catch { return []; }
  })();
  for (const entry of entries) {
    if (!entry.isSymbolicLink() || entry.name === '.git') continue;
    try {
      const target = resolve(dirPath, readlinkSync(join(dirPath, entry.name)));
      if (isWithinRoot(realRepo, target)) result.add(entry.name);
    } catch { /* ignore dangling symlink */ }
  }
  return result;
}

async function inspectOrphanWorktree(dirPath: string, repos: OrphanRepositories): Promise<OrphanInspectionResult> {
  const pointer = await resolveWorktreeGitPointer(dirPath, repos);
  if (!pointer) {
    try {
      if (readdirSync(dirPath).length === 0) {
        return { classification: 'orphan_clean', hasChanges: false, detail: 'Empty orphan directory' };
      }
    } catch { /* fall through */ }
    return {
      classification: 'orphan_dirty',
      hasChanges: true,
      detail: 'Unrecognized directory (not a linked Git worktree)',
    };
  }
  const { repoRoot, branch } = pointer;
  const meta = { ...(repoRoot ? { repoRoot } : {}), ...(branch ? { branch } : {}) };
  if (!repoRoot || !existsSync(repoRoot)) {
    return {
      ...meta,
      classification: 'orphan_dirty',
      hasChanges: true,
      detail: 'Source repository no longer exists',
    };
  }
  try {
    const baseBranch = pointer.baseBranch ?? 'HEAD';
    const excludedSymlinks = findLinkedRepoSymlinks(dirPath, repoRoot);
    const dirtyFiles = await collectChangedFilesAgainst(dirPath, 'HEAD', excludedSymlinks);
    if (dirtyFiles.length > 0) {
      return {
        ...meta,
        baseBranch,
        classification: 'orphan_dirty',
        hasChanges: true,
        ...summarizeDiffFiles(dirtyFiles),
        detail: 'Orphan worktree has uncommitted changes',
      };
    }
    const mainRef = await resolveBaseBranchRef(repoRoot, baseBranch);
    if (!mainRef) {
      return {
        ...meta,
        baseBranch,
        classification: 'orphan_dirty',
        hasChanges: true,
        detail: 'Could not resolve base branch in source repository',
      };
    }
    const wtHead = (await runGit(dirPath, ['--no-optional-locks', 'rev-parse', 'HEAD'], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim();
    if (!wtHead) {
      return { ...meta, baseBranch, classification: 'orphan_dirty', hasChanges: true, detail: 'Could not resolve orphan HEAD commit' };
    }
    if (await runGitOk(repoRoot, ['--no-optional-locks', 'merge-base', '--is-ancestor', wtHead, mainRef])) {
      return {
        ...meta,
        baseBranch,
        classification: 'orphan_clean',
        hasChanges: false,
        changedFilesCount: 0,
        additions: 0,
        deletions: 0,
        detail: 'No uncommitted or unmerged changes',
      };
    }
    if (await areCommitsPatchEquivalent(repoRoot, mainRef, wtHead)) {
      return {
        ...meta,
        baseBranch,
        classification: 'orphan_clean',
        hasChanges: false,
        changedFilesCount: 0,
        additions: 0,
        deletions: 0,
        detail: 'All orphan commits are patch-equivalent in main branch',
      };
    }
    let summary = { changedFilesCount: 0, additions: 0, deletions: 0 };
    try {
      const mergeBase = (await runGit(repoRoot, ['--no-optional-locks', 'merge-base', mainRef, wtHead], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim();
      if (mergeBase) {
        summary = summarizeDiffFiles(await collectChangedFilesAgainst(dirPath, mergeBase, excludedSymlinks));
      }
    } catch { /* keep default counts */ }
    return {
      ...meta,
      baseBranch,
      classification: 'orphan_dirty',
      hasChanges: true,
      ...summary,
      detail: 'Orphan branch has unmerged commits',
    };
  } catch (err) {
    return {
      ...meta,
      classification: 'orphan_dirty',
      hasChanges: true,
      detail: `Could not inspect orphan worktree: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function runMatchPriority(run: LocalAgentRunSnapshot): number {
  if (isLocalAgentRunLive(run.phase)) return 3;
  if (run.worktree?.status === 'active') return 2;
  if (run.worktree?.status === 'handed_off') return 1;
  return 0;
}

function preferRun(current: LocalAgentRunSnapshot | undefined, candidate: LocalAgentRunSnapshot): LocalAgentRunSnapshot {
  if (!current) return candidate;
  const pDiff = runMatchPriority(candidate) - runMatchPriority(current);
  if (pDiff !== 0) return pDiff > 0 ? candidate : current;
  return (candidate.finishedAt ?? candidate.updatedAt) > (current.finishedAt ?? current.updatedAt) ? candidate : current;
}

const CLASSIFICATION_ORDER: Readonly<Record<WorktreeStorageClassification, number>> = {
  live: 0,
  pending_changes: 1,
  diverged: 2,
  orphan_dirty: 3,
  missing: 4,
  merged_external: 5,
  empty: 6,
  orphan_clean: 7,
};

// Bound subprocess fan-out and keep directory order deterministic. Drain all
// workers before releasing any caller's storage locks, including on failure.
async function mapStorage<T, R>(values: T[], visit: (value: T) => Promise<R>): Promise<R[]> {
  const result = new Array<R>(values.length);
  let next = 0;
  async function worker() {
    while (next < values.length) {
      const index = next++;
      result[index] = await visit(values[index]!);
    }
  }
  const done = await Promise.allSettled(Array.from({ length: Math.min(4, values.length) }, worker));
  for (const task of done) if (task.status === 'rejected') throw task.reason;
  return result;
}

function cleanupToken(item: WorktreeStorageItem, runs: readonly LocalAgentRunSnapshot[], digest: string) {
  if (!currentStorageOwner(item, runs) || item.detail === 'unpublished_baseline') return;
  const stat = lstatSync(item.path, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory() || stat.dev + '/' + stat.ino !== item.directoryIdentity || realpathSync(item.path) !== item.path) return;
  const run = item.runId ? runs.find(r => r.runId === item.runId) : undefined;
  if (run?.worktree?.openCodeNative) assertNativePublicationSettled(run.worktree);
  return createHash('sha256').update(JSON.stringify([digest, item.id, item.path, item.directoryIdentity, String(stat.birthtimeNs),
    item.repoRoot, item.branch, item.runId, item.sessionId, item.runTurn, item.runPhase, item.worktreeStatus,
    item.classification, item.safeToAutoClean, item.hasChanges, item.changedFilesCount, run?.worktree?.baseCommit,
    run?.worktree?.baselineCommit, run?.worktree?.agentMerge?.batchId, run?.worktree?.mergeCommit])).digest('hex');
}

async function recheckStorageSelection(item: WorktreeStorageItem, readRuns: () => readonly LocalAgentRunSnapshot[]) {
  if (!item.cleanupToken || !currentStorageOwner(item, readRuns())) throw new Error('selection_stale');
  const index = await storageIndex(item);
  const { digest } = await storageInventory(item.path, index);
  if (!digest || cleanupToken(item, readRuns(), digest) !== item.cleanupToken) throw new Error('selection_stale');
}

export async function scanWorktreeStorage(options: WorktreeStorageScanOptions): Promise<WorktreeStorageSnapshot> {
  const baseDir = options.baseDir ? resolve(options.baseDir) : '';
  const scannedAt = Date.now();
  const byPath = new Map<string, LocalAgentRunSnapshot>();
  for (const run of options.runs) {
    if (!run.worktree?.path) continue;
    const resolvedPath = resolve(run.worktree.path);
    byPath.set(resolvedPath, preferRun(byPath.get(resolvedPath), run));
  }

  const items: WorktreeStorageItem[] = [];
  const unverified = new Set<string>();
  async function inspect(run: LocalAgentRunSnapshot, info: LocalAgentWorktreeInfo): Promise<WorktreeReconcileOutcome> {
    try {
      return await options.inspectRun?.(run) ?? await reconcileLocalAgentWorktree(info);
    } catch (error) {
      // A quarantine can leave either the original path or only its journal.
      // Keep the row visible, without granting cleanup on a failed inspection.
      unverified.add(run.runId);
      return { state: 'pending_changes', hasChanges: true,
        detail: error instanceof Error ? error.message : 'worktree_inspection_failed' };
    }
  }
  const seenPaths = new Set<string>();
  const usedIds = new Set<string>();

  if (baseDir && existsSync(baseDir)) {
    let entries: import('node:fs').Dirent<string>[] = [];
    try {
      entries = await readdir(baseDir, { withFileTypes: true, encoding: 'utf8' });
    } catch { /* unreadable baseDir */ }
    const repos: OrphanRepositories = new Map();
    const dirs = entries.filter(entry => !entry.isSymbolicLink() && entry.isDirectory() && !entry.name.startsWith('.opencode-publish-') && !entry.name.startsWith('.manual-cleanup-'));
    const rows = await mapStorage(dirs, async (entry): Promise<WorktreeStorageItem> => {
      const dirName = entry.name;
      const dirPath = join(baseDir, dirName);
      const resolvedPath = resolve(dirPath);
      seenPaths.add(resolvedPath);
      usedIds.add(dirName);

      const sizeBytes = 0; // Filled by the combined size and cleanup inspection below.
      const dirStat = await lstat(dirPath).catch(() => undefined);
      const dirMtime = dirStat ? Math.round(dirStat.mtimeMs) : scannedAt;

      const run = byPath.get(resolvedPath);
      if (run?.worktree) {
        const wt = run.worktree;
        const baseItem = {
          id: dirName,
          dirName,
          path: dirPath,
          ...(wt.branch ? { branch: wt.branch } : {}),
          ...(wt.baseBranch ? { baseBranch: wt.baseBranch } : {}),
          ...(wt.repoRoot ? { repoRoot: wt.repoRoot, repoName: basename(wt.repoRoot) } : {}),
          runId: run.runId,
          runDescription: run.description,
          runPhase: run.phase,
          ...(run.turns && { runTurn: run.turns }),
          ...(wt.directoryIdentity && { directoryIdentity: wt.directoryIdentity }),
          ...(run.sessionId ? { sessionId: run.sessionId } : {}),
          worktreeStatus: wt.status,
          sizeBytes,
          updatedAt: run.finishedAt ?? run.updatedAt ?? dirMtime,
        };
        if (isLocalAgentRunLive(run.phase)) {
          return { ...baseItem, classification: 'live', safeToAutoClean: false, hasChanges: false };
        } else if (wt.status === 'merged' || wt.status === 'discarded') {
          return {
            ...baseItem,
            classification: 'empty',
            safeToAutoClean: true,
            hasChanges: false,
            detail: `Lingering directory for ${wt.status} worktree`,
          };
        } else {
          const rec = await inspect(run, { ...wt, path: dirPath });
          const safeToAutoClean = rec.state === 'empty'
            || rec.state === 'merged_external'
            || (rec.state === 'missing' && (rec.branchMerged === true || rec.branchExists !== true || rec.hasUnmergedCommits !== true));
          return {
            ...baseItem,
            classification: rec.state,
            safeToAutoClean,
            hasChanges: rec.hasChanges,
            ...(rec.changedFilesCount !== undefined ? { changedFilesCount: rec.changedFilesCount } : {}),
            ...(rec.additions !== undefined ? { additions: rec.additions } : {}),
            ...(rec.deletions !== undefined ? { deletions: rec.deletions } : {}),
            ...(rec.detail ? { detail: rec.detail } : {}),
          };
        }
      } else {
        const orphan = await inspectOrphanWorktree(dirPath, repos);
        return {
          id: dirName,
          dirName,
          path: dirPath,
          directoryIdentity: directoryIdentity(dirPath),
          ...(orphan.branch ? { branch: orphan.branch } : {}),
          ...(orphan.baseBranch ? { baseBranch: orphan.baseBranch } : {}),
          ...(orphan.repoRoot ? { repoRoot: orphan.repoRoot, repoName: basename(orphan.repoRoot) } : {}),
          classification: orphan.classification,
          safeToAutoClean: orphan.classification === 'orphan_clean',
          hasChanges: orphan.hasChanges,
          ...(orphan.changedFilesCount !== undefined ? { changedFilesCount: orphan.changedFilesCount } : {}),
          ...(orphan.additions !== undefined ? { additions: orphan.additions } : {}),
          ...(orphan.deletions !== undefined ? { deletions: orphan.deletions } : {}),
          sizeBytes,
          updatedAt: dirMtime,
          ...(orphan.detail ? { detail: orphan.detail } : {}),
        };
      }
    });
    items.push(...rows);
  }

  // Surface settled active runs whose directory is already missing from disk so callers can reconcile/clean them.
  for (const run of options.runs) {
    const wt = run.worktree;
    if (!wt || wt.openCodeEdit || wt.status !== 'active' || isLocalAgentRunLive(run.phase)) continue;
    const resolvedPath = resolve(wt.path);
    if (seenPaths.has(resolvedPath) || existsSync(resolvedPath)) continue;
    seenPaths.add(resolvedPath);
    const rec = await inspect(run, wt);
    const dirName = basename(resolvedPath) || sanitizeWorktreeId(run.runId);
    const id = usedIds.has(dirName) ? run.runId : dirName;
    usedIds.add(id);
    items.push({
      id,
      dirName,
      path: wt.path,
      ...(wt.branch ? { branch: wt.branch } : {}),
      ...(wt.baseBranch ? { baseBranch: wt.baseBranch } : {}),
      ...(wt.repoRoot ? { repoRoot: wt.repoRoot, repoName: basename(wt.repoRoot) } : {}),
      runId: run.runId,
      runDescription: run.description,
      runPhase: run.phase,
      ...(run.sessionId ? { sessionId: run.sessionId } : {}),
      worktreeStatus: wt.status,
      classification: 'missing',
      safeToAutoClean: false,
      hasChanges: rec.hasChanges,
      sizeBytes: 0,
      updatedAt: run.finishedAt ?? run.updatedAt,
      ...(rec.detail ? { detail: rec.detail } : {}),
    });
  }

  // The storage preview and the mutation use identical safety criteria. Repeat
  // the inspection at removal because the filesystem can change after a scan.
  await mapStorage(items.filter(item => item.safeToAutoClean), async item => {
    try {
      const info = storageCleanupWorktree(item, byPath.get(resolve(item.path)));
      assertCleanupAllowed(baseDir, item.path, !!info?.agentMerge?.manual);
      if (info?.agentMerge?.manual) {
        const r = info.agentMerge;
        if (!r.verified || !r.checkoutSync || !r.commit || r.commit !== info.mergeCommit ||
            r.revertedBy || r.revertSync || r.plannedRevert || r.stage !== 'complete') throw new Error('invalid_receipt');
        await verifyPublishedPlan(info.repoRoot, r.checkoutSync);
        await checkManualSource(info, info.agentMerge.manual, r.commit, true);
      } else if (info) await inspectIntegratedWorktree(info, baseDir);
    } catch (error) {
      item.safeToAutoClean = false;
      item.detail = error instanceof Error ? error.message : 'unverified_directory';
      if (item.classification === 'empty' || item.classification === 'orphan_clean') {
        item.classification = item.runId ? 'pending_changes' : 'orphan_dirty';
        item.hasChanges = true;
      }
    }
  });
  await mapStorage(items, async item => {
    if (item.classification === 'missing') return;
    const eligible = (!item.runId || !unverified.has(item.runId)) && currentStorageOwner(item, options.runs);
    const index = eligible ? await storageIndex(item).catch(() => undefined) : undefined;
    const { sizeBytes, digest } = await storageInventory(item.path, index);
    item.sizeBytes = sizeBytes;
    try {
      const token = digest && cleanupToken(item, options.runs, digest);
      if (token) { item.cleanupToken = token; return; }
    } catch { /* Filesystem identity is no longer known. */ }
    item.safeToAutoClean = false;
    if (eligible && !digest) item.detail ??= 'cleanup_snapshot_unavailable';
  });
  items.sort((a, b) => {
    const orderDiff = CLASSIFICATION_ORDER[a.classification] - CLASSIFICATION_ORDER[b.classification];
    if (orderDiff !== 0) return orderDiff;
    return b.updatedAt - a.updatedAt;
  });

  let totalBytes = 0;
  let safeCleanCount = 0;
  let safeCleanBytes = 0;
  let pendingCount = 0;
  let orphanCount = 0;
  let liveCount = 0;
  for (const item of items) {
    totalBytes += item.sizeBytes;
    if (item.safeToAutoClean) {
      safeCleanCount++;
      safeCleanBytes += item.sizeBytes;
    }
    if (item.classification === 'pending_changes' || item.classification === 'diverged') {
      pendingCount++;
    } else if (item.classification === 'orphan_clean' || item.classification === 'orphan_dirty') {
      orphanCount++;
    } else if (item.classification === 'live') {
      liveCount++;
    }
  }

  return {
    baseDir,
    totalCount: items.length,
    totalBytes,
    safeCleanCount,
    safeCleanBytes,
    pendingCount,
    orphanCount,
    liveCount,
    autoCleanDays: options.autoCleanDays,
    items,
    scannedAt,
  };
}

export function isStrictPhysicalChild(baseDir: string, targetPath: string): boolean {
  if (!baseDir) return false;
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(targetPath);
  if (resolvedTarget === resolvedBase || !resolvedTarget.startsWith(`${resolvedBase}${sep}`)) {
    return false;
  }
  const st = lstatSync(resolvedTarget, { throwIfNoEntry: false });
  if (st?.isSymbolicLink()) return false;
  if (!existsSync(resolvedBase)) return false;
  try {
    return isWithinRoot(realpathSync(resolvedBase), realpathSync(dirname(resolvedTarget)));
  } catch {
    return false;
  }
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

async function inspectIntegratedWorktree(info: LocalAgentWorktreeInfo, baseDir: string) {
  assertNativePublicationSettled(info);
  assertCleanupAllowed(baseDir, info.path);
  if (info.agentMerge?.revertedBy || hasCheckoutBackups(info) || pendingPublication(info) || info.agentMerge?.outcome === 'ai_covered' || info.acknowledgedWithoutProof) throw new Error('external_merge_unverified');
  if (!info.directoryIdentity || dirname(info.path) !== resolve(baseDir) || !isStrictPhysicalChild(baseDir, info.path) ||
      info.branch !== WORKTREE_BRANCH_PREFIX + basename(info.path)) throw new Error('unverified_directory');
  const { head } = await verifyIntegrationCheckout(info);
  await assertSoleBranchCheckout(info.repoRoot, info.branch, info.path, info.openCodeNative);
  const targetRef = info.agentMerge && (info.mergedVia === 'agent' || info.agentMerge.manual || info.agentMerge.targetBranch) ? (await reviewTarget(info)).oid
    : info.baseBranch && info.baseBranch !== 'HEAD' ? 'refs/heads/' + info.baseBranch : 'HEAD';
  const extra = await assertOrdinaryIndex(info.path, process.env, true);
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
  // An ancestor alone cannot prove that a later commit did not undo the merge.
  if (verifiedSquashOrAgentMerge && integrated !== main) {
    const touched = (await workspaceGit(info.repoRoot, ['diff', '--no-renames', '--name-only', '-z', integrated + '^', integrated], process.env)).stdout;
    const later = new Set((await workspaceGit(info.repoRoot, ['diff', '--no-renames', '--name-only', '-z', integrated, main], process.env)).stdout.split('\0'));
    if (touched.split('\0').some(path => path && later.has(path))) throw new Error('target_changed');
  }
  if (extra.some(path => !isSetupLink(info, path)) ||
      (await runGit(info.path, ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.trustctime=true',
        '-c', 'core.checkStat=default', 'status', '--porcelain', '-uall'])).stdout)
    throw new Error('checkout_has_local_files');
  await verifyManagedWorktree({ ...info, status: 'active' });
  return { head, ref };
}

export function checkManualSource(info: LocalAgentWorktreeInfo, proof: ManualProof, commit: string, cleanup = false) {
  return withMergeWorkspace(info.repoRoot, false, async opts => {
    const active = { ...info, status: 'active' as const };
    const name = proof.targetRef.slice('refs/heads/'.length);
    const source = await integrationSource(active, opts, 'recheck', name);
    if (source.main !== commit || source.targetRef !== proof.targetRef) throw new Error('target_changed');
    if (source.adminId !== proof.adminId || source.head !== proof.head || source.tree !== proof.tree || source.index !== proof.index ||
        assertNativePublicationSettled(active) !== proof.seal) throw new Error('source_changed');
    if (!cleanup) return;
    await assertSoleBranchCheckout(info.repoRoot, info.branch, info.path, info.openCodeNative);
    await assertPublishedBaseline(info, source.head, commit);
    // Reconstruct the accepted file set without writing the source index. Any
    // unaccounted file (including ignored files) prevents deletion.
    const env = { ...opts.env, GIT_INDEX_FILE: join(opts.dir, 'accepted') };
    await workspaceGit(info.path, ['read-tree', proof.tree], env);
    const extra = await assertOrdinaryIndex(info.path, env, true);
    if (extra.some(path => !isSetupLink(info, path))) throw new Error('checkout_has_local_files');
  });
}

export function removeManualWorktree(info: LocalAgentWorktreeInfo, baseDir: string, proof: ManualProof,
  commit: string, check: CleanupCheck, authorize: () => void, onRemoved: () => void) {
  return withWorktreePathLock(info.path, async () => {
    await check();
    assertCleanupAllowed(baseDir, info.path, true);
    if (info.status !== 'merged' || info.mergeCommit !== commit || info.mergedSourceCommit !== proof.head ||
        !isStrictPhysicalChild(baseDir, info.path) || dirname(info.path) !== baseDir ||
        info.branch !== WORKTREE_BRANCH_PREFIX + basename(info.path)) throw new Error('checkout_changed');
    await checkManualSource(info, proof, commit, true);
    await reserveCleanup(info, proof, commit, async (finish, locked) => {
      const transaction = { finish, onRemoved, guard() { locked(); authorize(); } };
      await check();
      await checkManualSource(info, proof, commit, true);
      await check();
      if (info.openCodeNative) return removeNativeCheckout(info, baseDir, check, false, transaction);
      return quarantineCheckout(info, check, path => checkManualSource({ ...info, path }, proof, commit, true), transaction);
    });
  });
}

// Reserve the source and target refs together before moving the checkout.
async function reserveCleanup(info: LocalAgentWorktreeInfo, proof: ManualProof, commit: string, remove: (finish: () => Promise<void>, locked: () => void) => Promise<void>) {
  const transaction = execFileAsync('git', ['-c', 'core.hooksPath=' + devNull, 'update-ref', '--stdin'], {
    cwd: info.repoRoot, timeout: GIT_TIMEOUT_MS * 2, windowsHide: true,
  });
  const ended = transaction.then(() => undefined, (error: Error) => error);
  const input = transaction.child.stdin!;
  const replies = createInterface({ input: transaction.child.stdout! });
  // Git reports a refused transaction on process exit, possibly before our final write.
  input.on('error', () => {});
  try {
    input.write('start\noption no-deref\nverify ' + proof.targetRef + ' ' + commit +
      '\noption no-deref\ndelete refs/heads/' + info.branch + ' ' + proof.head + '\nprepare\n');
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
export async function removeIntegratedWorktree(info: LocalAgentWorktreeInfo, baseDir: string, check: CleanupCheck = () => {}) {
  return withWorktreePathLock(info.path, async () => {
    if (info.agentMerge?.manual) throw new Error('manual_receipt_required');
    if (hasCheckoutBackups(info)) throw new Error('backups_pending');
    if (info.agentMerge?.revertedBy || info.acknowledgedWithoutProof || info.agentMerge?.outcome === 'ai_covered' || pendingPublication(info))
      throw new Error('external_merge_unverified');
    assertCleanupAllowed(baseDir, info.path);
    if (info.openCodeNative) {
      if (info.baselineCommit) await inspectIntegratedWorktree(info, baseDir);
      return removeNativeCheckout(info, baseDir, check, true);
    }
    if (hasNativeGuard(info.path)) throw new PreparationRefused('Native worktree requires its original managed receipt.');
    const { head, ref } = await inspectIntegratedWorktree(info, baseDir);
    await check();
    await runGit(info.repoRoot, ['worktree', 'remove', info.path]);
    await assertSoleBranchCheckout(info.repoRoot, info.branch, null, info.openCodeNative);
    await runGit(info.repoRoot, ['update-ref', '-d', ref, head]);
  });
}

function storageCleanupWorktree(item: WorktreeStorageItem, run?: LocalAgentRunSnapshot): LocalAgentWorktreeInfo | undefined {
  if (run?.worktree) {
    if (item.path !== run.worktree.path || isLocalAgentRunLive(run.phase) || run.worktree.acknowledgedWithoutProof ||
        run.worktree.agentMerge?.outcome === 'ai_covered' || hasCheckoutBackups(run.worktree) ||
        (run.worktree.agentMerge && run.worktree.agentMerge.status !== 'merged'))
      throw new Error('run_changed');
    return run.worktree;
  }
  if (!item.repoRoot && item.classification === 'orphan_clean') return undefined;
  if (!item.repoRoot || !item.branch || !item.baseBranch || !item.directoryIdentity || item.classification !== 'orphan_clean')
    throw new Error('unverified_orphan');
  return { repoRoot: item.repoRoot, branch: item.branch, baseBranch: item.baseBranch, baseCommit: '',
    status: 'active', path: item.path, directoryIdentity: item.directoryIdentity };
}

export async function removeSafeStorageItem(item: WorktreeStorageItem, baseDir: string, run?: LocalAgentRunSnapshot,
  checkExpiry?: () => void, readRuns: () => readonly LocalAgentRunSnapshot[] = () => run ? [run] : []) {
  assertCleanupAllowed(baseDir, item.path);
  if (!run?.worktree?.openCodeNative && hasNativeGuard(item.path))
    throw new PreparationRefused('Native worktree requires its original managed receipt.');
  if (run?.worktree && pendingPublication(run.worktree)) throw new Error('publication_pending');
  const info = storageCleanupWorktree(item, run);
  if (info) {
    assertNativePublicationSettled(info);
    if (checkExpiry) {
      // A merged checkout can outlive its run record. The independent age
      // policy may reclaim an unused orphan, never backfill a merge cleanup.
      const ref = 'refs/heads/' + info.branch;
      const log = await runGit(info.repoRoot, ['reflog', 'show', '-2', '--format=%H%x00%gs', ref]);
      const [head, creation] = log.stdout.trimEnd().split('\0');
      if (!head || creation !== 'branch: Created from ' + head) throw new Error('orphan_has_branch_history');
      info.mergedSourceCommit = head;
    }
    // Native removal also checks its signed inventory after quarantine, when
    // the original path is no longer available for this comparison.
    if (info.openCodeNative) {
      await recheckStorageSelection(item, readRuns);
      return removeIntegratedWorktree(info, baseDir, checkExpiry);
    }
    return removeIntegratedWorktree(info, baseDir, async () => {
      await recheckStorageSelection(item, readRuns);
      checkExpiry?.();
    });
  }
  await recheckStorageSelection(item, readRuns);
  checkExpiry?.();
  if (!isStrictPhysicalChild(baseDir, item.path) || directoryIdentity(item.path) !== item.directoryIdentity)
    throw new Error('unverified_directory');
  rmdirSync(item.path); // Atomic empty-directory removal.
}

export async function cleanupWorktreeEntry(entry: WorktreeCleanupEntryInput, baseDir: string, check: CleanupCheck = () => {}): Promise<void> {
  return withWorktreePathLock(entry.path, async () => {
    const resolvedTarget = resolve(entry.path);
    if (hasNativeGuard(resolvedTarget)) throw new PreparationRefused('Native worktree requires its original managed receipt.');
    const insideBase = isStrictPhysicalChild(baseDir, resolvedTarget);
    if (!insideBase) throw new Error('Refusing cleanup outside managed storage');
    const repoExists = Boolean(entry.repoRoot && existsSync(entry.repoRoot));
    let branch = entry.branch;
    if (existsSync(join(resolvedTarget, '.git')) && repoExists) {
      try {
        const head = (await runGit(resolvedTarget, ['--no-optional-locks', 'symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
        if (branch && head && branch !== head) throw new Error('Worktree branch changed');
        if (head) branch = head;
      } catch (error) {
        // Detached HEAD has no branch to delete. Other failures cannot prove that.
        if (!(error instanceof Error) || !('code' in error) || error.code !== 1) throw error;
      }
    }

    if (entry.repoRoot && repoExists && branch) await assertSoleBranchCheckout(entry.repoRoot, branch, resolvedTarget);
    await check();
    assertCleanupAllowed(baseDir, resolvedTarget);
    // Git removes symlink entries without following them. Do not unlink user
    // files independently before Git has accepted the worktree removal.
    if (repoExists && entry.repoRoot) {
      if (existsSync(resolvedTarget)) {
        await runGit(entry.repoRoot, ['worktree', 'remove', '--force', resolvedTarget]);
      }
      if (branch) {
        let failure: unknown;
        try { await runGit(entry.repoRoot, ['branch', '-D', '--', branch]); } catch (error) { failure = error; }
        if (await runGitOk(entry.repoRoot, ['show-ref', '--verify', '--quiet', '--', 'refs/heads/' + branch])) {
          throw new Error(`Could not remove worktree branch ${branch}: ${failure instanceof Error ? failure.message : 'branch still exists'}`);
        }
      }
    } else if (existsSync(resolvedTarget)) {
      rmdirSync(resolvedTarget);
    }

    if (existsSync(resolvedTarget)) {
      throw new Error(`Could not remove worktree directory: ${entry.path}`);
    }
  });
}

export async function cleanupWorktrees(options: WorktreeCleanupOptions): Promise<WorktreeCleanupResult> {
  const readRuns = () => (typeof options.runs === 'function' ? options.runs() : options.runs);
  const initialRuns = readRuns();
  const initial = await scanWorktreeStorage({
    baseDir: options.baseDir,
    runs: initialRuns,
    autoCleanDays: options.autoCleanDays,
  });

  const cleaned: string[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  let freedBytes = 0;

  if (options.mode === 'safe') {
    for (const item of initial.items) {
      if (!item.safeToAutoClean) {
        skipped.push({
          id: item.id,
          reason: item.classification === 'live'
            ? 'Worktree belongs to a live run'
            : `Skipped ${item.classification} worktree with unverified or unmerged changes`,
        });
        continue;
      }
      try {
        if (!item.cleanupToken || !currentStorageOwner(item, readRuns())) throw new Error('selection_stale');
        const run = readRuns().find(run => run.runId === item.runId);
        if (run?.worktree?.agentMerge?.manual) {
          if (!options.cleanManual) throw new Error('manual_receipt_required');
          await options.cleanManual(run);
        } else await removeSafeStorageItem(item, options.baseDir, run, undefined, readRuns);
        cleaned.push(item.id);
        freedBytes += item.sizeBytes;
        options.onItemCleaned?.(item);
      } catch (err) {
        skipped.push({ id: item.id, reason: err instanceof Error ? err.message : String(err) });
      }
    }
  } else {
    const byId = new Map(initial.items.map(item => [item.id, item]));
    const seenIds = new Set<string>();
    for (const { id: rawId, token } of options.selections ?? []) {
      if (seenIds.has(rawId)) continue;
      seenIds.add(rawId);
      const item = byId.get(rawId);
      if (!item) {
        skipped.push({ id: rawId, reason: 'not_found' });
        continue;
      }
      if (item.classification === 'live') {
        skipped.push({ id: rawId, reason: 'Worktree belongs to a live run' });
        continue;
      }
      const checkOwner = () => {
        if (!token || item.cleanupToken !== token || !currentStorageOwner(item, readRuns())) throw new Error('selection_stale');
      };
      let native = false;
      try {
        checkOwner();
        let info: LocalAgentWorktreeInfo | undefined;
        if (item.runId) {
          const run = readRuns().find(run => run.runId === item.runId);
          if (!run?.worktree || pendingPublication(run.worktree) || hasCheckoutBackups(run.worktree) || isLocalAgentRunLive(run.phase) || run.worktree.path !== item.path) throw new Error('run_changed');
          info = run.worktree;
          if (info.agentMerge?.revertedBy) throw new Error('reverted_by_user');
          if (info.acknowledgedWithoutProof || info.agentMerge?.outcome === 'ai_covered') throw new Error('ai_covered_retained');
          if (info.agentMerge?.manual) {
            if (!options.cleanManual) throw new Error('manual_receipt_required');
            await options.cleanManual(run);
            cleaned.push(item.id);
            freedBytes += item.sizeBytes;
            continue;
          }
          native = info.openCodeNative === true;
          if (existsSync(item.path) && existsSync(run.worktree.repoRoot)) await verifyManagedWorktree({ ...run.worktree, status: 'active' });
        }
        checkOwner();
        assertCleanupAllowed(options.baseDir, item.path);
        if (native && info) {
          await withWorktreePathLock(info.path, async () => {
            await recheckStorageSelection(item, readRuns);
            await removeNativeCheckout(info!, options.baseDir, checkOwner, false);
          });
          if (await runGitOk(info.repoRoot, ['show-ref', '--verify', '--quiet', '--', 'refs/heads/' + info.branch]))
            throw new Error(`Could not remove worktree branch ${info.branch}`);
        } else await cleanupWorktreeEntry(
          {
            path: item.path,
            branch: item.branch,
            repoRoot: item.repoRoot,
          },
          options.baseDir, () => recheckStorageSelection(item, readRuns),
        );
        cleaned.push(item.id);
        freedBytes += item.sizeBytes;
        options.onItemCleaned?.(item);
      } catch (err) {
        skipped.push({ id: rawId, reason: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  const snapshot = await scanWorktreeStorage({
    baseDir: options.baseDir,
    runs: readRuns(),
    autoCleanDays: options.autoCleanDays,
  });

  return {
    ok: true,
    cleaned,
    skipped,
    freedBytes,
    snapshot,
  };
}
