import { assertNativeMount, assertNativePublicationSettled, assertNoDirectPublication, hasNativeGuard,
  copyNativeBaselineFile, nativeExcludedName, initializeNativeCheckout, nativeJournalPath, nativeSealPath, validateNativeCheckout } from './opencode-native-worktree.ts';
import { advanceMain, assertResolverGitConfig, type SyncHooks } from './checkout-sync.ts';
import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import {
  chmodSync,
  closeSync,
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
  renameSync,
  realpathSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { basename, dirname, join, posix, resolve, sep, win32 } from 'node:path';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import {
  isLocalAgentRunLive,
  safeSlice,
  type LocalAgentDiffFile,
  type LocalAgentDiffResponse,
  type LocalAgentFileDiffResponse,
  type LocalAgentRunSnapshot,
  type LocalAgentWorktreeInfo,
  type LocalAgentWorktreeMergeStrategy,
  type LocalAgentWorktreeSetupSummary,
  type WorktreeCleanupResult,
  type WorktreeConflictPreparation,
  type WorktreeConflictSummary,
  type WorktreeMergePreflight,
  type WorktreeReconcileState,
  type WorktreeStorageClassification,
  type WorktreeStorageItem,
  type WorktreeStorageSnapshot,
} from '../../core/local-agent-runs.ts';
import { checkFinalDirectory, type FinalCheckOptions } from './final-code-checks.ts';
import { assertReviewableFile } from './resolve-conflict-text.ts';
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
const MAX_COMMIT_MESSAGE_CHARS = 500;
const MAX_ABSORPTION_CHECK_FILES = 400;
const MAX_ABSORPTION_FILE_BYTES = 8 * 1024 * 1024;
const MAX_DIR_SCAN_DEPTH = 64;
const MAX_DIR_SCAN_ENTRIES = 200_000;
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
  baseDir: string;
  runs: readonly LocalAgentRunSnapshot[];
  autoCleanDays: number;
}

export interface WorktreeCleanupEntryInput {
  path: string;
  branch?: string | undefined;
  repoRoot?: string | undefined;
  linkedPaths?: readonly string[] | undefined;
}

export interface WorktreeCleanupOptions {
  baseDir: string;
  runs: readonly LocalAgentRunSnapshot[] | (() => readonly LocalAgentRunSnapshot[]);
  autoCleanDays: number;
  mode: 'safe' | 'selected';
  ids?: readonly string[];
  onItemCleaned?: (item: WorktreeStorageItem) => void;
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

export interface WorktreeMergeOptions {
  strategy?: LocalAgentWorktreeMergeStrategy;
  commitMessage?: string;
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

async function runGitBuffer(cwd: string, args: string[], timeout = RECONCILE_GIT_TIMEOUT_MS): Promise<Buffer> {
  const result = await execFileAsync('git', args, {
    cwd,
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
      windowsHide: true,
    });
    let outputTail = '';
    let settled = false;
    const appendTail = (chunk: Buffer | string) => {
      outputTail = (outputTail + String(chunk)).slice(-1200);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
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
  for (const rel of ignored.stdout.split('\0')) {
    if (!rel || !trackedPaths.has(rel)) continue;
    await git(path, ['--literal-pathspecs', 'add', '-f', '--', rel]);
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
    baseCommit = (await git(repoRoot, ['rev-parse', 'HEAD'])).stdout.trim();
    baseBranch = (await git(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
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
      mkdirSync(nativeJournalPath(worktreePath), { mode: 0o700, recursive: true });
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
  if (info.status !== 'active' || !list.stdout.split('\0\0').some(record => {
    const fields = record.split('\0');
    return fields[0] === 'worktree ' + info.path && fields.includes('branch refs/heads/' + info.branch);
  }) || directoryIdentity(info.path) !== identity) throw new PreparationRefused('Managed worktree registration changed.');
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

function inspectUntracked(root: string, path: string, byteLimit: number, patch: boolean) {
  const full = join(root, path);
  const file: LocalAgentDiffFile = { path, status: 'untracked', additions: 0, deletions: 0, generated: isGeneratedDiffPath(path) };
  let diff = '';
  let tooLarge = false;
  let missing = false;
  try {
    if (!isWithinRoot(realpathSync(root), realpathSync(dirname(full)))) throw new InvalidDiffPath('File path leaves the worktree');
    const stat = lstatSync(full);
    file.sizeBytes = stat.size;
    const quote = (name: string) => /[\t\n\r"\\]/.test(name) ? JSON.stringify(name) : name;
    const target = quote('b/' + path);
    const header = `diff --git ${quote('a/' + path)} ${target}\n`;
    if (stat.isSymbolicLink()) {
      file.additions = 1;
      if (patch) diff = header + `new file mode 120000\n--- /dev/null\n+++ ${target}\n@@ -0,0 +1 @@\n+${readlinkSync(full)}\n`;
    } else if (stat.isFile()) {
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
        for (const byte of bytes) if (byte === 10) file.additions++;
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
  const args = ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', base, '--', ...paths];
  let patch: string;
  try {
    patch = (await execFileAsync(native ? '/usr/bin/git' : 'git',
      native ? [...nativeGitFlags, ...args.slice(0, 2), '--no-textconv', ...args.slice(2)] : args,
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
  for (const rel of others.stdout.split('\0')) {
    if (!rel || excludedSymlinks.has(rel)) continue;
    const { file, missing } = inspectUntracked(worktreePath, rel, MAX_UNTRACKED_FILE_BYTES, false);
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

export type { WorktreeConflictSummary, WorktreeMergePreflight } from '../../core/local-agent-runs.ts';

export interface WorktreeMergeResult {
  ok: boolean;
  conflict?: boolean;
  conflicts?: WorktreeConflictSummary;
  sourceCommit?: string;
  filesChanged: number;
  commit?: string;
  strategy?: LocalAgentWorktreeMergeStrategy;
  message: string;
}

async function ensureGitAuthorFlags(repoDir: string): Promise<string[]> {
  try {
    const name = (await runGit(repoDir, ['config', 'user.name'])).stdout.trim();
    const email = (await runGit(repoDir, ['config', 'user.email'])).stdout.trim();
    if (name && email) return [];
  } catch { /* missing author config */ }
  return ['-c', 'user.name=DSH Octopus', '-c', 'user.email=octopus@local'];
}

function normalizeCommitMessage(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) return fallback;
  return safeSlice(cleaned, MAX_COMMIT_MESSAGE_CHARS).trim() || fallback;
}

interface SnapshotOptions {
  dir: string;
  env: NodeJS.ProcessEnv;
  excludes?: string[];
}

async function withMergeWorkspace<T>(repo: string, isolatedObjects: boolean, task: (opts: SnapshotOptions) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'octopus-merge-'));
  try {
    const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };
    if (isolatedObjects) {
      const common = (await runGit(repo, ['rev-parse', '--git-common-dir'])).stdout.trim();
      const objects = join(dir, 'objects');
      mkdirSync(objects);
      Object.assign(env, { GIT_OBJECT_DIRECTORY: objects, GIT_ALTERNATE_OBJECT_DIRECTORIES: resolve(repo, common, 'objects') });
    }
    return await task({ dir, env });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function workspaceGit(repo: string, args: string[], env: NodeJS.ProcessEnv) {
  return runGit(repo, ['-c', 'core.hooksPath=' + devNull, '-c', 'core.splitIndex=false', '-c', 'core.fsmonitor=false', ...args], GIT_TIMEOUT_MS, env);
}

const snapshotAuthor = ['-c', 'commit.gpgSign=false', '-c', 'user.name=DSH Octopus', '-c', 'user.email=octopus@local'];

async function snapshotWorkingTree(repo: string, opts: SnapshotOptions) {
  const git = (args: string[]) => workspaceGit(repo, args, opts.env);
  const head = (await git(['rev-parse', 'HEAD'])).stdout.trim();
  const specs = opts.excludes ?? [];
  const status = (await git(['status', '--porcelain', '-uall', ...specs])).stdout;
  if (!status) return { head, tree: head, commit: head, dirty: false };
  if ((await git(['ls-files', '-u'])).stdout) throw new Error('Resolve the existing Git index conflicts first.');
  const index = join(mkdtempSync(join(opts.dir, 'snapshot-')), 'index');
  const indexGit = (args: string[]) => workspaceGit(repo, args, { ...opts.env, GIT_INDEX_FILE: index });
  await indexGit(['read-tree', head]);
  // Keep force-added ignored files that are tracked only in the real index.
  const added = (await git(['diff', '--cached', '--no-renames', '--name-only', '--diff-filter=A', '-z', head, ...specs])).stdout;
  for (const path of added.split('\0').filter(Boolean)) {
    if (lstatSync(join(repo, path), { throwIfNoEntry: false })) await indexGit(['--literal-pathspecs', 'add', '-f', '--', path]);
  }
  await indexGit(['add', '-A', ...specs]);
  const tree = (await indexGit(['write-tree'])).stdout.trim();
  const commit = (await git([...snapshotAuthor, 'commit-tree', tree, '-p', head, '-m', 'Worktree merge snapshot'])).stdout.trim();
  return { head, tree, commit, dirty: true };
}

function classifyConflicts(paths: string[]): WorktreeConflictSummary {
  const source: string[] = [], generated: string[] = [];
  for (const path of new Set(paths)) (isGeneratedDiffPath(path) ? generated : source).push(path);
  return { source, generated, onlyGenerated: !source.length && generated.length > 0 };
}

function conflictDescription(conflicts: WorktreeConflictSummary) {
  const generated = conflicts.generated.length;
  if (conflicts.onlyGenerated) return `Only generated outputs conflict (${generated}). Regenerate them in the worktree.`;
  return `Source conflicts: ${conflicts.source.join(', ')}.${generated ? ` Also ${generated} generated output(s).` : ''}`;
}

const patchDiff = ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color', '--output'];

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
  // -z preserves arbitrary Git filenames. After the empty path each message
  // is encoded as a path count, its paths, a conflict type and a description.
  const fields = output.split('\0');
  const tree = fields.shift()!;
  if (!/^[0-9a-f]{40,64}$/.test(tree)) throw new Error('Git returned an invalid merge tree.');
  const end = fields.indexOf('');
  const conflicts = classifyConflicts(fields.slice(0, end));
  const conflictMessages: string[] = [];
  for (let i = end + 1; fields[i];) {
    const count = Number(fields[i]);
    if (!Number.isSafeInteger(count) || count < 0) break;
    i += count + 2;
    if (fields[i]) conflictMessages.push(fields[i]!.trimEnd());
    i++;
  }
  return { tree, conflicts, conflictMessages, conflicted };
}

async function commitAgentChanges(info: LocalAgentWorktreeInfo, message: string, reviewed = false) {
  const specs = await snapshotPathspec(info);
  const hooks = reviewed ? ['-c', 'core.hooksPath=' + devNull, '-c', 'commit.gpgSign=false'] : [];
  await verifyManagedWorktree(info);
  if (realpathSync(info.path) === realpathSync(info.repoRoot)) throw new Error('Expected an isolated worktree.');
  if ((await runGit(info.path, ['ls-files', '-u'])).stdout) throw new Error('Worktree index has unresolved conflicts.');
  if ((await runGit(info.path, ['status', '--porcelain', '-uall', ...specs])).stdout) {
    await runGit(info.path, [...hooks, 'add', '-A', ...specs]);
    if ((await runGit(info.path, ['diff', '--cached', '--name-only', ...specs])).stdout)
      await runGit(info.path, [...await ensureGitAuthorFlags(info.path), ...hooks, 'commit', '-m', message, ...specs]);
  }
  return (await runGit(info.path, ['rev-parse', 'HEAD'])).stdout.trim();
}

async function remainingConflictMarkers(repo: string, tree: string, paths: string[], env: NodeJS.ProcessEnv) {
  try {
    const result = await workspaceGit(repo, ['--literal-pathspecs', 'grep', '--no-color', '-I', '-l', '-z', '-E',
      '-e', '^<{7,}( |$)', '-e', '^>{7,}( |$)', '-e', '^={7,}$', '-e', '^[|]{7,}( |$)', tree, '--', ...paths], env);
    return result.stdout.split('\0').filter(Boolean).map(path => path.slice(tree.length + 1));
  } catch (err) {
    if ((err as { code?: number }).code === 1) return [];
    throw err;
  }
}

async function planMerge(
  info: LocalAgentWorktreeInfo, opts: SnapshotOptions, agent: string, options?: WorktreeMergeOptions,
  snapshot?: Awaited<ReturnType<typeof snapshotWorkingTree>>, committedTargetOnly = false,
) {
  const repo = info.repoRoot;
  const main = snapshot ?? await snapshotWorkingTree(repo, opts);
  const base = info.baselineCommit || info.baseCommit;
  const git = (args: string[]) => workspaceGit(repo, args, opts.env);
  const filesChanged = (await git(['diff', '--name-only', '-z', base, agent])).stdout.split('\0').filter(Boolean).length;
  const merged = await mergeTrees(repo, base, main.commit, agent, opts);
  if (info.preparedConflictPaths?.length) {
    // A second click (or a failed follow-up turn) must not merge the Host's
    // own conflict markers as ordinary file content against the new baseline.
    const marked = await remainingConflictMarkers(repo, agent, info.preparedConflictPaths, opts.env);
    if (marked.length) {
      merged.conflicts = classifyConflicts([...marked, ...merged.conflicts.source, ...merged.conflicts.generated]);
      merged.conflicted = true;
      merged.conflictMessages.push('Resolve the remaining conflict markers in the worktree.');
    }
  }
  const native = !main.dirty && base === info.baseCommit;
  const mode = main.dirty ? 'working-tree-apply' : native && main.head === base ? 'direct' : 'three-way';
  const gitDir = (await git(['rev-parse', '--absolute-git-dir'])).stdout.trim();
  if (!committedTargetOnly && ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'].some(name => existsSync(join(gitDir, name))))
    throw new Error('Finish the current Git operation on main before merging.');
  const preview: WorktreeMergePreflight = { status: 'clean', filesChanged, mode, mainDirty: main.dirty, message: 'Ready to merge.' };
  if (!filesChanged) Object.assign(preview, { status: 'no_changes', message: 'No changes to merge.' });
  else if (merged.conflicted) Object.assign(preview, { status: 'conflict', conflicts: merged.conflicts, message: conflictDescription(merged.conflicts) });
  else if (options?.strategy === 'squash' && base === info.baseCommit && main.dirty &&
    (await git(['status', '--porcelain', '--untracked-files=no'])).stdout)
    Object.assign(preview, { status: 'error', message: 'Squash merge stopped because main has uncommitted tracked changes. Commit or stash them first.' });
  else if (merged.tree === (await git(['rev-parse', main.tree + '^{tree}'])).stdout.trim())
    Object.assign(preview, { status: 'already_merged', message: 'Changes are already merged to main.' });
  return { main, native, merged, preview };
}

async function verifyIntegrationCheckout(info: LocalAgentWorktreeInfo) {
  await verifyManagedWorktree({ ...info, status: 'active' });
  const git = (cwd: string, ...args: string[]) => runGit(cwd, args).then(result => result.stdout.trimEnd());
  const admin = await git(info.path, 'rev-parse', '--absolute-git-dir');
  const common = await git(info.repoRoot, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  if (realpathSync(info.repoRoot) !== info.repoRoot ||
      await git(info.repoRoot, 'rev-parse', '--show-toplevel') !== info.repoRoot ||
      await git(info.path, 'rev-parse', '--show-toplevel') !== info.path ||

      await git(info.path, 'symbolic-ref', 'HEAD') !== 'refs/heads/' + info.branch ||
      dirname(admin) !== join(common, 'worktrees') || realpathSync(admin) !== admin ||
      readFileSync(join(admin, 'gitdir'), 'utf8').trimEnd() !== join(info.path, '.git') ||
      await git(info.path, 'rev-parse', '--path-format=absolute', '--git-common-dir') !== common)
    throw new Error('checkout_changed');
  return common;
}

/** A decision is valid only for this source, destination and pair of checkouts. */
export class MergeDecisionRequired extends Error {
  readonly outcome: 'diverged' | 'conflict';
  readonly paths: string[];
  readonly snapshot: string;
  readonly common: string;
  readonly changedPaths: string[];
  readonly sourceIdentity: string;
  readonly source: string;
  readonly main: string;
  constructor(outcome: 'diverged' | 'conflict', paths: string[], snapshot: string, common: string, source: string, main: string, changedPaths: string[], sourceIdentity: string) {
    super(outcome);
    this.outcome = outcome;
    this.paths = paths;
    this.snapshot = snapshot;
    this.common = common;
    this.changedPaths = changedPaths;
    this.sourceIdentity = sourceIdentity;
    this.source = source;
    this.main = main;
  }
}

function assertReviewablePatch(patch: string) {
  if (Buffer.byteLength(patch) > 96_000 || patch.includes('GIT binary patch') || patch.includes('\uFFFD') ||
      /^(?:new|old|new file|deleted file) mode 160000$/m.test(patch)) throw new Error('diff_requires_manual_review');
}

async function assertNoRepositoryChecks(info: LocalAgentWorktreeInfo) {
  // An unattended tool-free review cannot run repository hook programs or
  // substitute its static verdict for a project's configured commit checks.
  for (const cwd of [info.repoRoot, info.path]) {
    const hooks = (await runGit(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'])).stdout.trim();
    if (['pre-commit', 'prepare-commit-msg', 'commit-msg', 'pre-merge-commit'].some(name => {
      const file = statSync(join(hooks, name), { throwIfNoEntry: false });
      return file?.isFile() && (process.platform === 'win32' || (file.mode & 0o111) !== 0);
    })) throw new Error('repository_checks_required');
  }
}

/** Build the review from Git objects. Rebuilding a dirty snapshot may give it a
 * different commit timestamp, so bind the decision to tree, index and parent IDs. */
async function integrationSource(info: LocalAgentWorktreeInfo, opts: SnapshotOptions) {
  const publication = assertNativePublicationSettled(info);
  if (!info.directoryIdentity) throw new Error('uncertain_baseline');
  if (info.openCodeNative) {
    await verifyManagedWorktree(info);
    await validateNativeCheckout(info);
  }
  await assertResolverGitConfig(info.repoRoot);
  await assertResolverGitConfig(info.path);
  const common = await verifyIntegrationCheckout(info);
  const git = (cwd: string, args: string[]) => workspaceGit(cwd, args, opts.env).then(r => r.stdout);
  await assertOrdinaryIndex(info.path);
  const admin = (await git(info.path, ['rev-parse', '--absolute-git-dir'])).trim();
  if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer'].some(p => existsSync(join(admin, p))))
    throw new Error('worker_git_operation_in_progress');
  if (!await runGitOk(info.path, ['merge-base', '--is-ancestor', info.baseCommit, 'HEAD'])) throw new Error('base_changed');
  const target = (await git(info.repoRoot, ['rev-parse', '--verify', 'refs/heads/main'])).trim();
  const main = { head: target, tree: target, commit: target, dirty: false };
  let base = info.baselineCommit || info.baseCommit;
  if (base !== info.baseCommit && ((await git(info.path, ['rev-parse', base + '^'])).trim() !== info.baseCommit ||
      !await runGitOk(info.path, ['merge-base', '--is-ancestor', base, 'HEAD']))) throw new Error('base_changed');
  const agent = await snapshotWorkingTree(info.path, { ...opts, excludes: await snapshotPathspec(info) });
  if (agent.head !== main.head && base !== main.head && await runGitOk(info.path, ['merge-base', '--is-ancestor', main.head, agent.head]) &&
      await runGitOk(info.path, ['merge-base', '--is-ancestor', base, main.head])) base = main.head;
  const indexFile = join(opts.dir, 'review-index');
  copyFileSync(resolve(info.path, (await git(info.path, ['rev-parse', '--git-path', 'index'])).trim()), indexFile);
  const index = (await workspaceGit(info.path, ['write-tree'], { ...opts.env, GIT_INDEX_FILE: indexFile })).stdout.trim();
  const tree = (await git(info.path, ['rev-parse', agent.commit + '^{tree}'])).trim();
  const headTree = (await git(info.path, ['rev-parse', agent.head + '^{tree}'])).trim();
  if (index !== tree && index !== headTree) throw new Error('partial_staging');
  const paths = async (a: string, b: string) =>
    (await git(info.path, ['diff', '--no-renames', '--name-only', '-z', a, b])).split('\0').filter(Boolean);
  const changedPaths = await paths(base, tree);
  const different = new Set(await paths(main.head, tree));
  const present = changedPaths.filter(p => !different.has(p));
  if (changedPaths.some(p => p.includes('\uFFFD'))) throw new Error('unsupported_path_encoding');
  const external = present.length === changedPaths.length;
  const targetTree = (await git(info.repoRoot, ['rev-parse', main.commit + '^{tree}'])).trim();

  const snapshot = createHash('sha256').update(JSON.stringify([common, directoryIdentity(common), info.repoRoot, directoryIdentity(info.repoRoot), info.path, info.branch,
    info.directoryIdentity, info.baseBranch, base, main.head, targetTree, agent.head, tree, index])).digest('hex');
  assertNativePublicationSettled(info, publication);
  return { common, git, main, base, agent, tree, index, paths, changedPaths, present, external, targetTree, snapshot };
}

export function inspectRootMerge(info: LocalAgentWorktreeInfo) {
  return withMergeWorkspace(info.repoRoot, true, async opts => {
    const { snapshot, main, base, agent, changedPaths } = await integrationSource(info, opts);
    return { snapshot, targetCommit: main.head, base, workerHead: agent.head, changedPaths };
  });
}

async function reviewPlan(info: LocalAgentWorktreeInfo, opts: SnapshotOptions, rootReviewed = false) {
  const { common, git, main, base, agent, tree, index, paths, changedPaths, present, external, targetTree, snapshot } =
    await integrationSource(info, opts);
  if (!changedPaths.length) throw new Error('no_changes');
  if (info.preparedConflictPaths?.length &&
      (await remainingConflictMarkers(info.path, agent.commit, info.preparedConflictPaths, opts.env)).length)
    throw new Error('unresolved_markers');
  let mergedTree = targetTree;
  if (!external) {
    const moved = new Set(await paths(base === info.baselineCommit ? info.baseCommit : base, main.head));
    // Paths already byte-for-byte present in main contribute no delta. Historical
    // adoption/revert checks apply to the paths the root is actually publishing.
    const adopted = new Set(present);
    const pending = rootReviewed ? changedPaths.filter(p => !adopted.has(p)) : changedPaths;
    const overlap = pending.filter(p => moved.has(p));
    // Dirty baselines, partial copies and integrated ancestry provide evidence
    // of a revised patch. Never offer to resolve these as fresh conflicts.
    const revised = base !== info.baseCommit || (!rootReviewed && present.length > 0) ||
      (agent.head !== base && await runGitOk(info.repoRoot, ['merge-base', '--is-ancestor', agent.head, main.head]));
    const decision = (outcome: 'diverged' | 'conflict', paths: string[]) =>
      new MergeDecisionRequired(outcome, paths, snapshot, common, agent.commit, main.head, changedPaths,
        JSON.stringify([agent.head, tree, index, base, directoryIdentity(common), directoryIdentity(info.repoRoot)]));
    if (overlap.length && revised) throw decision('diverged', overlap);
    // A copied patch can be revised or reverted without retaining worker ancestry.
    // Limit by commits touching the worker paths so unrelated history cannot hide a revert.
    if (base !== main.head) {
      // Too much history to scan mechanically: let the hunk-by-hunk coverage review
      // compare the actual target content instead of stopping.
      if (pending.length > 256) throw decision('diverged', pending);
      const history = (await git(info.repoRoot, ['--literal-pathspecs', 'rev-list', '--first-parent', '--max-count=17',
        base + '..' + main.head, '--', ...pending])).trim().split('\n').filter(Boolean);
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
    const { merged, preview } = await planMerge({ ...info, baselineCommit: base }, opts, agent.commit, undefined, main, true);
    if (merged.conflicted) throw decision('conflict', [...merged.conflicts.source, ...merged.conflicts.generated]);
    if (!rootReviewed && overlap.length) throw decision('diverged', overlap);
    if (preview.status !== 'clean') throw new Error(preview.status);
    mergedTree = merged.tree;
  }
  const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
  let patch = '';
  if (!external) {
    await assertNoRepositoryChecks(info);
    try { await git(info.repoRoot, [...args, '--check', main.head, mergedTree]); }
    catch { throw new Error('diff_check_failed'); }
    const dirtyBaseline = info.baselineCommit && base === info.baselineCommit;
    // A clean three-way merge may have a different preimage on main. Verify that its
    // changes are confined to the paths from the inspected worktree.
    if (dirtyBaseline || rootReviewed) {
      const scope = new Set(changedPaths);
      if ((await paths(main.head, mergedTree)).some(path => !scope.has(path))) throw new Error('integration_diff_changed');
    }
    if (!rootReviewed) {
      const patchArgs = [...args, '--binary', '--full-index', '--no-color'];
      patch = await git(info.repoRoot, [...patchArgs, main.head, mergedTree]);
      if (!dirtyBaseline && patch !== await git(info.path, [...patchArgs, base, tree])) throw new Error('integration_diff_changed');
      assertReviewablePatch(patch);
    }
  }
  return { common, main: main.head, worker: agent.head, tree, index, changedPaths, mergedTree, patch, snapshot, external };
}

async function assertOrdinaryIndex(cwd: string) {
  const files = await runGit(cwd, ['ls-files', '-v', '--stage', '-z']);
  if (files.stdout.split('\0').some(line => line && (!line.startsWith('H ') || line.startsWith('H 160000'))))
    throw new Error('unsupported_index');
}

export async function commonGitDirectory(repo: string) {
  return (await runGit(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim();
}

export async function syncedBaselinePaths(info: LocalAgentWorktreeInfo) {
  return (await runGit(info.path, ['diff', '--name-only', '--no-renames', '-z', info.baseCommit, info.baselineCommit!])).stdout.split('\0').filter(Boolean);
}

export function prepareSmartMerge(info: LocalAgentWorktreeInfo) {
  return withMergeWorkspace(info.repoRoot, true, opts => reviewPlan(info, opts));
}

async function inspectMergeDecision(info: LocalAgentWorktreeInfo, opts: SnapshotOptions) {
  try { await reviewPlan(info, opts); }
  catch (err) { if (err instanceof MergeDecisionRequired) return err; throw err; }
  throw new Error('decision_stale');
}

export function checkMergeDecision(info: LocalAgentWorktreeInfo, snapshot: string) {
  return withMergeWorkspace(info.repoRoot, true, async opts => {
    const decision = await inspectMergeDecision(info, opts);
    if (decision.snapshot !== snapshot) throw new Error('decision_stale');
    return decision;
  });
}

/** Only a disjoint commit produced by the same locked batch can move a decision pin. */
export function refreshSiblingDecision(info: LocalAgentWorktreeInfo, previous: MergeDecisionRequired, expectedHead: string) {
  return withMergeWorkspace(info.repoRoot, true, async opts => {
    const current = await inspectMergeDecision(info, opts);
    if (current.outcome !== previous.outcome || current.main !== expectedHead || current.sourceIdentity !== previous.sourceIdentity)
      throw new Error('decision_stale');
    return current;
  });
}

export type CoverageHunk = {
  /** Stable id within one assessment, e.g. "h12". */
  id: string; path: string; hunk: number; header: string; text: string;
  /** First meaningful changed line of the worker hunk (for citations). */
  workerLine: string;
  /** Set when Git comparison already finds the hunk's new lines in the target. */
  present?: { targetLine: number; targetText: string };
  excerpt: { firstLine: number; text: string };
};

const COVERAGE_MAX_HUNKS = 600;
const COVERAGE_MAX_HUNK_BYTES = 24_000;
const COVERAGE_EXCERPT_CONTEXT = 40;

function meaningful(line: string) { return /[\p{L}\p{N}]/u.test(line); }

/** Locate the hunk in the target and decide whether its new lines are already there verbatim. */
export function locateHunk(text: string, target: string[], newStart: number) {
  const lines = text.split('\n');
  const added = lines.filter(l => l.startsWith('+')).map(l => l.slice(1).trim()).filter(Boolean);
  const removed = lines.filter(l => l.startsWith('-')).map(l => l.slice(1).trim()).filter(l => l.length >= 12);
  const context = lines.filter(l => l.startsWith(' ')).map(l => l.slice(1).trim()).filter(l => l.length >= 6);
  const trimmed = target.map(l => l.trim());
  const near = (candidates: number[]) => candidates.sort((a, b) => Math.abs(a - newStart) - Math.abs(b - newStart))[0];
  const positions = (line: string) => trimmed.flatMap((l, i) => l === line ? [i] : []);
  let present: { start: number; end: number } | undefined;
  // Verbatim presence needs at least one distinctive line and an ordered, compact match.
  if (added.length && added.some(l => l.length >= 12)) {
    const span = added.length * 3 + 20;
    for (const start of positions(added[0]!).sort((a, b) => Math.abs(a - newStart) - Math.abs(b - newStart))) {
      let at = start, ok = true;
      for (const line of added.slice(1)) {
        let next = at + 1;
        while (next < trimmed.length && next - start <= span && trimmed[next] !== line) next++;
        if (next >= trimmed.length || next - start > span) { ok = false; break; }
        at = next;
      }
      if (ok && !trimmed.slice(start, at + 1).some(l => removed.includes(l))) { present = { start, end: at }; break; }
    }
  }
  let anchor = present?.start;
  for (const line of [...added.filter(l => l.length >= 8), ...context]) {
    if (anchor !== undefined) break;
    anchor = near(positions(line));
  }
  anchor ??= Math.min(Math.max(newStart, 0), Math.max(target.length - 1, 0));
  const from = Math.max(0, anchor - COVERAGE_EXCERPT_CONTEXT);
  const to = Math.min(target.length, Math.max(anchor, present?.end ?? 0) + lines.length + COVERAGE_EXCERPT_CONTEXT);
  return { present, excerpt: { firstLine: from + 1, text: target.slice(from, to).join('\n') } };
}

/** Read pinned target evidence hunk by hunk: Git-matched hunks need no model, the rest
 * travel with only the surrounding target region so large files and tasks stay reviewable. */
export function prepareCoverage(info: LocalAgentWorktreeInfo, snapshot: string) {
  return withMergeWorkspace(info.repoRoot, true, async opts => {
    const decision = await inspectMergeDecision(info, opts);
    if (decision.snapshot !== snapshot || decision.outcome !== 'diverged') throw new Error('decision_stale');
    const git = (args: string[]) => workspaceGit(info.repoRoot, ['--literal-pathspecs', ...args], opts.env).then(r => r.stdout);

    const files: Array<{ path: string; target: string }> = [];
    const hunks: CoverageHunk[] = [];
    const base = info.baselineCommit || info.baseCommit;
    for (const path of decision.changedPaths) {
      if (path.length > 512) throw new Error('coverage_scope_unsupported');
      const entry = await git(['ls-tree', '-z', decision.main, '--', path]);
      if (!/^100(?:644|755) blob /.test(entry)) throw new Error('coverage_target_missing_or_unsupported');
      const workerEntry = await git(['ls-tree', '-z', decision.source, '--', path]);
      if (workerEntry.slice(0, 6) !== entry.slice(0, 6)) throw new Error('coverage_mode_changed');
      const blob = entry.slice(0, entry.indexOf('\t')).split(' ')[2]!;
      // Identical content needs no reading at all.
      if (workerEntry.slice(0, workerEntry.indexOf('\t')).split(' ')[2] === blob) continue;
      const target = await git(['cat-file', 'blob', blob]);
      const patch = await git(['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--binary',
        base, decision.source, '--', path]);
      if (patch.includes('GIT binary patch') || /^(?:new|old|new file|deleted file) mode 160000$/m.test(patch) ||
          target.includes('\0') || target.includes('\uFFFD') || patch.includes('\uFFFD') ||
          /^(old mode|new mode|deleted file mode|new file mode (?!100644|100755))/m.test(patch))
        throw new Error('coverage_scope_unsupported');
      const targetLines = target.split('\n');
      const parts = patch.split(/^(@@ .*? @@.*)$/m);
      if (parts.length < 3) throw new Error('coverage_scope_unsupported');
      for (let i = 1; i < parts.length; i += 2) {
        const header = parts[i]!;
        const text = parts[i + 1]!.replace(/^\n/, '').replace(/\n$/, '');
        if (Buffer.byteLength(text) > COVERAGE_MAX_HUNK_BYTES) throw new Error('coverage_input_too_large');
        const newStart = Math.max(0, Number(/\+(\d+)/.exec(header)?.[1] ?? 1) - 1);
        const { present, excerpt } = locateHunk(text, targetLines, newStart);
        const workerLine = text.split('\n').find(l => /^[+-]/.test(l) && meaningful(l) && l.length <= 512) ?? '';
        const hunk: CoverageHunk = { id: 'h' + (hunks.length + 1), path, hunk: (i + 1) / 2, header, text, workerLine, excerpt };
        if (present && workerLine) {
          const line = targetLines.slice(present.start, present.end + 1).findIndex(l => meaningful(l) && l.length <= 512);
          if (line >= 0) hunk.present = { targetLine: present.start + line + 1, targetText: targetLines[present.start + line]! };
        }
        if (!hunk.present) assertReviewableFile(path, excerpt.text + '\n' + text);
        hunks.push(hunk);
        if (hunks.length > COVERAGE_MAX_HUNKS) throw new Error('coverage_input_too_large');
      }
      files.push({ path, target });
    }
    const testPaths = new Set<string>();
    for (const { path } of files) {
      const ext = posix.extname(path);
      if (!ext) continue;
      const stem = posix.basename(path, ext);
      for (const dir of [posix.dirname(path), 'test', 'tests']) {
        for (const name of [stem + '.test', stem + '.spec', stem + '_test', 'test_' + stem])
          testPaths.add(posix.join(dir, name + ext));
      }
    }
    for (const file of files) testPaths.delete(file.path);
    const entries = testPaths.size ? await git(['ls-tree', '-z', decision.main, '--', ...testPaths]) : '';
    const tests = [];
    let bytes = 0;
    // Target tests are optional static context: skip what does not fit instead of failing.
    for (const entry of entries.split('\0').filter(Boolean)) {
      const match = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/u.exec(entry);
      if (!match || tests.length >= 8) continue;
      const size = Number((await git(['cat-file', '-s', match[1]!])).trim());
      if (bytes + size > 40_000) continue;
      const text = await git(['cat-file', 'blob', match[1]!]);
      if (text.includes('\0') || text.includes('\uFFFD')) continue;
      try { assertReviewableFile(match[2]!, text); } catch { continue; }
      tests.push({ path: match[2]!, text });
      bytes += size;
    }
    return { targetCommit: decision.main, files, hunks, tests };
  });
}

// Host-owned tombstone also applies to orphan scans after the run shard is evicted.
function coverageRetentionPath(baseDir: string, path: string, identity: string) {
  const key = createHash('sha256').update(JSON.stringify([resolve(path), identity])).digest('hex');
  return join(dirname(baseDir), 'ai-covered-worktrees', key);
}

export function retainCoveredWorktree(info: LocalAgentWorktreeInfo, baseDir: string) {
  if (directoryIdentity(info.path) !== info.directoryIdentity) throw new Error('checkout_changed');
  mkdirSync(coverageRetentionPath(baseDir, info.path, info.directoryIdentity), { recursive: true, mode: 0o700 });
}

function assertCleanupAllowed(baseDir: string, path: string) {
  if (lstatSync(coverageRetentionPath(baseDir, path, directoryIdentity(path)), { throwIfNoEntry: false }))
    throw new Error('ai_covered_retained');
}

// Git filters and custom drivers can execute programs from the checkout.
/** Recreate the conflict on a fresh branch. The source checkout, index and ref
 * stay available even if preparation, resolution, or the subsequent review fails. */
export function preparePinnedResolution(info: LocalAgentWorktreeInfo, snapshot: string, authorize: () => void) {
  return withMergeWorkspace(info.repoRoot, false, async opts => {
    await assertResolverGitConfig(info.repoRoot);
    await assertResolverGitConfig(info.path);
    const conflict = await inspectMergeDecision(info, opts);
    if (conflict.snapshot !== snapshot || conflict.outcome !== 'conflict') throw new Error('decision_stale');
    if (!conflict.paths.length || conflict.paths.length > 32 || conflict.paths.some(p => p.length > 512))
      throw new Error('resolution_scope_unsupported');
    const git = (args: string[]) => workspaceGit(info.repoRoot, args, opts.env).then(r => r.stdout);
    const originalPatch = await git(['diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index',
      info.baseCommit, conflict.source]);
    assertReviewablePatch(originalPatch);
    await assertNoRepositoryChecks(info);
    const merged = await mergeTrees(info.repoRoot, info.baseCommit, conflict.main, conflict.source, opts);
    const marked = await remainingConflictMarkers(info.repoRoot, merged.tree, conflict.paths, opts.env);
    if (!merged.conflicted || marked.length !== conflict.paths.length) throw new Error('resolution_requires_text_markers');
    authorize();
    const path = mkdtempSync(join(dirname(info.path), 'resolve-'));
    const branch = WORKTREE_BRANCH_PREFIX + basename(path);
    const identity = directoryIdentity(path);
    await git(['worktree', 'add', '-b', branch, path, conflict.main]);
    const checkout: LocalAgentWorktreeInfo = { path, branch, repoRoot: info.repoRoot, baseBranch: info.baseBranch,
      baseCommit: conflict.main, baselineCommit: conflict.main, status: 'active', directoryIdentity: identity,
      preparedConflictPaths: conflict.paths };
    await assertResolverGitConfig(checkout.path);
    await verifyIntegrationCheckout(checkout);
    await writeConflictTree(checkout, conflict.main, merged.tree);
    return { checkout, originalPatch, markerTree: merged.tree, conflictPaths: conflict.paths, main: conflict.main };
  });
}

export type PinnedResolution = Awaited<ReturnType<typeof preparePinnedResolution>>;

export function verifyPreparedResolution(resolution: PinnedResolution) {
  const { checkout } = resolution;
  return withMergeWorkspace(checkout.repoRoot, true, async opts => {
    await verifyIntegrationCheckout(checkout);
    await assertOrdinaryIndex(checkout.path);
    const current = await snapshotWorkingTree(checkout.path, opts);
    if (current.head !== resolution.main || current.tree !== resolution.markerTree ||
        (await workspaceGit(checkout.path, ['diff', '--cached', '--name-only', '-z', current.head], opts.env)).stdout)
      throw new Error('prepared_checkout_changed');
  });
}

export async function verifyResolutionPlan(resolution: PinnedResolution, plan: Awaited<ReturnType<typeof prepareSmartMerge>>) {
  const { checkout, conflictPaths, markerTree } = resolution;
  // plan.tree can be a quarantined object. Rebuild in a private object store.
  await withMergeWorkspace(checkout.repoRoot, true, async opts => {
    const current = await snapshotWorkingTree(checkout.path, opts);
    const git = (args: string[]) => workspaceGit(checkout.path, args, opts.env).then(r => r.stdout);
    const tree = (await git(['rev-parse', current.commit + '^{tree}'])).trim();
    const edits = (await git(['diff', '--no-renames', '--name-only', '-z', markerTree, tree])).split('\0').filter(Boolean);
    const structuralChanges = await git(['diff', '--no-renames', '--summary', markerTree, tree]);
    if (structuralChanges || plan.external || tree !== plan.tree || plan.main !== resolution.main || current.head !== resolution.main ||
        edits.some(p => !conflictPaths.includes(p)) || conflictPaths.some(p => !plan.changedPaths.includes(p)))
      throw new Error('resolution_scope_changed');
  });
}

async function inDetachedCheckout<T>(repo: string, head: string, fn: (path: string) => Promise<T>) {
  return withMergeWorkspace(repo, false, async opts => {
    const path = join(opts.dir, 'candidate');
    await workspaceGit(repo, ['worktree', 'add', '--detach', path, head], opts.env);
    try { return await fn(path); }
    finally { await workspaceGit(repo, ['worktree', 'remove', '--force', path], opts.env); }
  });
}

export async function checkDirectoryAgainstCommit(path: string, repo: string, head: string, signal: AbortSignal, options: FinalCheckOptions = {}) {
  return checkFinalDirectory(path, repo, head, signal, async check => {
    await assertResolverGitConfig(repo);
    await inDetachedCheckout(repo, head, check);
  }, options);
}

export function verifyFinalCode(repo: string, commit: string, main: string, signal: AbortSignal, options: FinalCheckOptions) {
  return inDetachedCheckout(repo, commit, path => checkDirectoryAgainstCommit(path, repo, main, signal, options));
}

/** Build immutable objects from the selected snapshots. Never stage in a user's checkout. */
export async function verifyRootMerge(members: { worktree: LocalAgentWorktreeInfo; snapshot: string }[],
  signal: AbortSignal, options: FinalCheckOptions) {
  const publications = members.map(member => assertNativePublicationSettled(member.worktree));
  const repo = members[0]!.worktree.repoRoot;
  return withMergeWorkspace(repo, false, async opts => {
    const plans = [];
    let candidate = '', main = '';
    const git = (args: string[]) => workspaceGit(repo, args, opts.env).then(r => r.stdout.trim());
    for (const member of members) {
      const plan = await reviewPlan(member.worktree, opts, true);
      if (plans.length && plans[0]!.common !== plan.common) throw new Error('different_repositories');
      if (member.snapshot !== plan.snapshot || (main && main !== plan.main)) throw new Error('snapshot_changed');
      plans.push(plan);
      main = plan.main;
      candidate ||= main;
      if (plan.external) continue;
      let tree = plan.mergedTree;
      if (candidate !== main) {
        const patch = await git([...snapshotAuthor, 'commit-tree', tree, '-p', main, '-m', 'Selected worktree']);
        const merged = await mergeTrees(repo, main, candidate, patch, opts);
        if (merged.conflicted) throw new Error(conflictDescription(merged.conflicts));
        tree = merged.tree;
      }
      candidate = await git([...snapshotAuthor, 'commit-tree', tree, '-p', main, '-m',
        'Integrate ' + members.map(m => m.worktree.branch).join(', ')]);
    }
    if (candidate !== main) await git(['diff', '--check', main, candidate]);
    const checks = candidate === main ? [] : await verifyFinalCode(repo, candidate, main, signal, {
      ...options, isolatedNative: members.some(member => member.worktree.openCodeNative),
    });
    members.forEach((member, index) => assertNativePublicationSettled(member.worktree, publications[index]));
    return { plans, main, commit: candidate, checks };
  });
}

export async function applySmartMerge(info: LocalAgentWorktreeInfo, first: Awaited<ReturnType<typeof prepareSmartMerge>>,
  expectedHead: string, authorize: () => void, checkOriginal?: () => Promise<void>, commit?: string, sync?: SyncHooks) {
  requireOrdinaryWorktreeMerge(info);
  authorize();
  if ((await runGit(info.repoRoot, ['rev-parse', 'refs/heads/main'])).stdout.trim() !== expectedHead) throw new Error('target_changed');
  const current = await prepareSmartMerge(info);
  if (current.main !== expectedHead || first.main !== expectedHead) throw new Error('target_changed');
  if (current.snapshot !== first.snapshot) throw new Error('snapshot_changed');
  await checkOriginal?.();
  authorize();
  if (current.external) return { commit: current.main, sourceCommit: current.worker, external: true };
  if (!commit) throw new Error('candidate_missing');
  await advanceMain(info.repoRoot, expectedHead, commit, authorize, sync);
  return { commit, sourceCommit: current.worker, external: false };
}

export async function localMainHead(repo: string) {
  return (await runGit(repo, ['rev-parse', '--verify', 'refs/heads/main'])).stdout.trim();
}

export async function isPublishedOnMain(repo: string, commit: string) {
  return /^[a-f0-9]{40,64}$/.test(commit) && runGitOk(repo, ['merge-base', '--is-ancestor', commit, 'refs/heads/main']);
}

export async function revertSmartMerge(repo: string, commit: string, authorize: (common: string) => void, record: (revert: string) => void, sync?: SyncHooks) {
  const common = (await runGit(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim();
  if ((await runGit(repo, ['rev-parse', '--show-toplevel'])).stdout.trim() !== repo || realpathSync(common) !== common)
    throw new Error('checkout_changed');
  authorize(common);
  await assertResolverGitConfig(repo);
  const head = (await runGit(repo, ['rev-parse', 'refs/heads/main'])).stdout.trim();
  if (!await runGitOk(repo, ['merge-base', '--is-ancestor', commit, head])) throw new Error('commit_not_on_main');
  return inDetachedCheckout(repo, head, async path => {
    await workspaceGit(path, [...snapshotAuthor, 'revert', '--no-edit', commit], process.env);
    const revert = (await runGit(path, ['rev-parse', 'HEAD'])).stdout.trim();
    authorize(common);
    record(revert);
    await advanceMain(repo, head, revert, () => authorize(common), sync);
    return revert;
  });
}

export const nativeSmartMergeRequired = 'OpenCode native worktrees require Smart Merge review and final checks. Open Smart Merge to integrate this worktree.';

function requireOrdinaryWorktreeMerge(info: LocalAgentWorktreeInfo) {
  if (info.openCodeNative) throw new PreparationRefused(nativeSmartMergeRequired);
}

export async function preflightLocalAgentWorktreeMerge(_runId: string, info: LocalAgentWorktreeInfo, options?: WorktreeMergeOptions): Promise<WorktreeMergePreflight> {
  assertNoDirectPublication(info.repoRoot);
  requireOrdinaryWorktreeMerge(info);
  if (info.status === 'merged') return { status: 'already_merged', filesChanged: 0, mainDirty: false, message: 'Changes are already merged to main.' };
  let mainDirty = false;
  try {
    if (info.status !== 'active') throw new Error(`Worktree is ${info.status}.`);
    return await withMergeWorkspace(info.repoRoot, true, async opts => {
      await verifyManagedWorktree(info);
      const main = await snapshotWorkingTree(info.repoRoot, opts);
      mainDirty = main.dirty;
      const agent = await snapshotWorkingTree(info.path, { ...opts, excludes: await snapshotPathspec(info) });
      return (await planMerge(info, opts, agent.commit, options, main)).preview;
    });
  } catch (err) {
    return { status: 'error', filesChanged: 0, mainDirty, message: err instanceof Error ? err.message : String(err) };
  }
}

// HEAD is already at the pinned destination. Two-tree checkout preserves
// conflicting local edits, unlike forcing a reset to the marker tree.
async function writeConflictTree(checkout: LocalAgentWorktreeInfo, base: string, tree: string) {
  await workspaceGit(checkout.path, ['read-tree', '-u', '-m', base, tree], process.env);
  await workspaceGit(checkout.path, ['read-tree', base], process.env);
}

export async function prepareLocalAgentWorktreeConflictResolution(runId: string, info: LocalAgentWorktreeInfo):
Promise<WorktreeConflictPreparation & { updatedWorktree?: LocalAgentWorktreeInfo }> {
  requireOrdinaryWorktreeMerge(info);
  if (info.status !== 'active') throw new Error(`Worktree is ${info.status}.`);
  const agent = await commitAgentChanges(info, `octopus: preserve changes before conflict resolution (${runId})`);
  return withMergeWorkspace(info.repoRoot, false, async opts => {
    const { main, merged } = await planMerge(info, opts, agent);
    const { conflicts, conflictMessages } = merged;
    if (!merged.conflicted) return { ok: true, alreadyClean: true, conflicts, conflictMessages, message: 'Ready to merge.' };
    const linked = [...activeLinkedSymlinks(info)].map(path => ({ path, target: readlinkSync(join(info.path, path)) }));
    try {
      await runGit(info.path, ['reset', '--hard', main.commit]);
      await writeConflictTree(info, main.commit, merged.tree);
    } catch (err) {
      await runGit(info.path, ['reset', '--hard', agent]);
      throw err;
    } finally {
      for (const { path, target } of linked) {
        const dst = join(info.path, path);
        if (!hasNonDirectoryParent(info.path, dst) && !lstatSync(dst, { throwIfNoEntry: false })) {
          mkdirSync(dirname(dst), { recursive: true });
          symlinkSync(target, dst, process.platform === 'win32' ? 'junction' : 'dir');
        }
      }
    }
    return { ok: true, alreadyClean: false, conflicts, conflictMessages,
      updatedWorktree: { ...info, baseCommit: main.head, baselineCommit: main.commit, preparedConflictPaths: [...conflicts.source, ...conflicts.generated] },
      message: conflictDescription(conflicts) };
  });
}

// A check catches content mismatches, but a later filesystem or commit-hook
// failure can still occur after Git has written some files. Back up only the
// paths touched by the patch, preserving working bytes, permissions and links.
function backupPatchPaths(root: string, paths: string[], dir: string) {
  const repo = resolve(root);
  const files = new Map<string, { backup: string; mode: number } | { link: string }>();
  const directories = new Set<string>();
  const absent = new Set<string>();
  function remember(path: string) {
    if (path === repo || directories.has(path) || files.has(path) || absent.has(path)) return;
    remember(dirname(path));
    if (!directories.has(dirname(path)) && dirname(path) !== repo) {
      absent.add(path);
      return;
    }
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) absent.add(path);
    else if (stat.isDirectory()) directories.add(path);
    else if (stat.isSymbolicLink()) files.set(path, { link: readlinkSync(path) });
    else if (stat.isFile()) {
      const backup = join(dir, 'original-' + files.size);
      copyFileSync(path, backup);
      files.set(path, { backup, mode: stat.mode });
    } else throw new Error(`Cannot back up special file ${path}.`);
  }
  for (const path of paths) remember(join(repo, path));
  return () => {
    for (const path of [...absent, ...files.keys()].sort((a, b) => b.length - a.length)) {
      if (inspectParentChain(repo, path) !== 'ok') continue;
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isDirectory()) rmdirSync(path);
      else if (stat) rmSync(path);
    }
    for (const path of directories) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) rmSync(path);
      mkdirSync(path, { recursive: true });
    }
    for (const [path, original] of files) {
      if ('link' in original) symlinkSync(original.link, path);
      else {
        copyFileSync(original.backup, path);
        chmodSync(path, original.mode);
      }
    }
  };
}

export async function mergeLocalAgentWorktree(runId: string, info: LocalAgentWorktreeInfo, options?: WorktreeMergeOptions): Promise<WorktreeMergeResult> {
  assertNoDirectPublication(info.repoRoot);
  requireOrdinaryWorktreeMerge(info);
  const strategy = options?.strategy ?? 'merge';
  const message = normalizeCommitMessage(options?.commitMessage, `octopus: local agent changes (${runId})`);
  let filesChanged = 0;
  try {
    if (info.status !== 'active') throw new Error(`Worktree is already ${info.status}.`);
    const agent = await commitAgentChanges(info, message);
    return await withMergeWorkspace(info.repoRoot, false, async opts => {
      const repo = info.repoRoot;
      const { main, native, merged, preview } = await planMerge(info, opts, agent, options);
      filesChanged = preview.filesChanged;
      if (preview.status === 'conflict' || preview.status === 'error')
        return { ok: false, conflict: true, ...(preview.conflicts ? { conflicts: preview.conflicts } : {}), strategy, filesChanged, message: preview.message };
      let commit: string | undefined;
      if (preview.status === 'clean' || (native && strategy === 'merge' && preview.status === 'already_merged')) {
        const author = await ensureGitAuthorFlags(repo);
        const currentHead = (await runGit(repo, ['rev-parse', 'HEAD'])).stdout.trim();
        if (currentHead !== main.head || (!main.dirty && (await workspaceGit(repo, ['status', '--porcelain', '-uall'], opts.env)).stdout))
          throw new Error('Main changed during merge preparation. Review the latest preflight and retry.');
        if (native) {
          if (strategy === 'squash') {
            try {
              await runGit(repo, ['merge', '--no-autostash', '--no-overwrite-ignore', '--squash', info.branch]);
              await runGit(repo, [...author, 'commit', '-m', message]);
            }
            catch (err) { await runGit(repo, ['reset', '--merge', main.head]); throw err; }
          } else {
            const flags = options?.commitMessage?.trim() ? ['--no-ff', '-m', message] : ['--no-edit'];
            try { await runGit(repo, [...author, 'merge', '--no-autostash', '--no-overwrite-ignore', ...flags, info.branch]); }
            catch (err) {
              if (await runGitOk(repo, ['rev-parse', '--verify', 'MERGE_HEAD'])) await runGit(repo, ['merge', '--abort']);
              throw err;
            }
          }
        } else {
          const patch = join(opts.dir, 'merged.patch');
          await runGit(repo, [...patchDiff, patch, main.tree, merged.tree]);
          const args = [...(main.dirty ? [] : ['--index']), '--binary', '--whitespace=nowarn', patch];
          await runGit(repo, ['apply', '--check', ...args]);
          const changed = await runGit(repo, ['diff', '--no-renames', '--name-only', '-z', main.tree, merged.tree]);
          const restoreFiles = backupPatchPaths(repo, changed.stdout.split('\0').filter(Boolean), opts.dir);
          const index = resolve(repo, (await runGit(repo, ['rev-parse', '--git-path', 'index'])).stdout.trim());
          const savedIndex = join(opts.dir, 'original-index');
          if (!main.dirty) copyFileSync(index, savedIndex);
          try {
            await runGit(repo, ['apply', ...args]);
            if (!main.dirty) await runGit(repo, [...author, 'commit', '-m', message]);
          } catch (err) {
            try { restoreFiles(); }
            finally { if (!main.dirty) copyFileSync(savedIndex, index); }
            throw err;
          }
        }
        if (!main.dirty) commit = (await runGit(repo, ['rev-parse', 'HEAD'])).stdout.trim();
      }
      const resultMessage = preview.status === 'clean' ? `Merged ${filesChanged} changed file(s) from ${info.branch}.` : preview.message;
      return { ok: true, filesChanged, strategy, sourceCommit: agent, ...(commit ? { commit } : {}), message: resultMessage };
    });
  } catch (err) {
    return { ok: false, filesChanged, strategy, message: err instanceof Error ? err.message : String(err) };
  }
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

function unlinkSymlinksInside(dirPath: string, linkedPaths?: readonly string[]): void {
  if (!existsSync(dirPath)) return;
  for (const relPath of linkedPaths ?? []) {
    const full = join(dirPath, relPath);
    if (!isWithinRoot(dirPath, full)) continue;
    try {
      if (lstatSync(full).isSymbolicLink()) rmSync(full, { force: true });
    } catch { /* ignore */ }
  }
  const budget = { entries: 0 };
  const walk = (current: string, depth: number) => {
    if (depth > MAX_DIR_SCAN_DEPTH || budget.entries >= MAX_DIR_SCAN_ENTRIES) return;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      budget.entries++;
      if (budget.entries > MAX_DIR_SCAN_ENTRIES) return;
      if (entry.name === '.git') continue;
      const full = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        try { rmSync(full, { force: true }); } catch { /* ignore */ }
      } else if (entry.isDirectory()) {
        walk(full, depth + 1);
      }
    }
  };
  walk(dirPath, 0);
}

async function removeNativeCheckout(info: LocalAgentWorktreeInfo, baseDir: string, check: () => void, cleanOnly: boolean) {
  if (dirname(info.path) !== resolve(baseDir) || !isStrictPhysicalChild(baseDir, info.path))
    throw new PreparationRefused('Native cleanup requires the original managed path.');
  const active = { ...info, status: 'active' as const };
  const publication = assertNativePublicationSettled(active);
  await verifyManagedWorktree(active);
  await validateNativeCheckout(active);
  if (cleanOnly && (await runNativeGit(info.path, ['status', '--porcelain', '-z', '-uall', '--ignored=matching'])).stdout)
    throw new PreparationRefused('Native expiry will not remove a worktree with changes.');
  check();
  assertNativePublicationSettled(active, publication);
  // Git moves the registration into a private quarantine. Removal never targets
  // the original public path again, even if it is concurrently replaced.
  const journal = nativeJournalPath(info.path);
  mkdirSync(journal, { mode: 0o700 });
  const quarantined = join(journal, basename(info.path));
  const recovery = join(journal, 'cleanup.json');
  writeFileSync(recovery, JSON.stringify({ original: info.path, quarantined, branch: info.branch,
    identity: info.directoryIdentity }), { flag: 'wx', mode: 0o600 });
  await runNativeGit(info.repoRoot, ['worktree', 'move', info.path, quarantined]);
  await verifyManagedWorktree({ ...active, path: quarantined });
  await validateNativeCheckout(active, undefined, quarantined);
  check();
  await runNativeGit(info.repoRoot, ['worktree', 'remove', '--force', quarantined]);
  if (lstatSync(quarantined, { throwIfNoEntry: false })) throw new Error('Native Git removal did not remove the quarantined worktree.');
  await runNativeGit(info.repoRoot, ['update-ref', '-d', 'refs/heads/' + info.branch, info.baseCommit]);
  unlinkSync(nativeSealPath(info.path));
  unlinkSync(recovery);
  rmdirSync(journal);
}

export async function discardLocalAgentWorktree(info: LocalAgentWorktreeInfo, baseDir?: string): Promise<void> {
  return withWorktreePathLock(info.path, async () => {
    if (info.openCodeNative) {
      if (!baseDir) throw new PreparationRefused('Native discard requires the configured worktree storage root.');
      return removeNativeCheckout(info, baseDir, () => {}, false);
    }
    if (hasNativeGuard(info.path)) throw new PreparationRefused('Native worktree requires its original managed receipt.');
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
      await runGit(info.repoRoot, ['branch', '-D', info.branch]);
    } catch { /* branch already deleted or never created */ }
    // A failed best-effort removal must not be reported as successful to callers
    // that may subsequently remove the only record pointing to this worktree.
    if (existsSync(info.path)) throw new Error(`Could not remove worktree directory: ${info.path}`);
    const branches = await runGit(info.repoRoot, ['branch', '--list', info.branch]);
    if (branches.stdout.trim()) throw new Error(`Could not remove worktree branch: ${info.branch}`);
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
      if (st.size > MAX_ABSORPTION_FILE_BYTES) return 'unreadable';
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

async function readGitTreeEntry(repoDir: string, ref: string, relPath: string): Promise<TreeFileState> {
  try {
    const listed = await runGit(
      repoDir,
      ['--no-optional-locks', '--literal-pathspecs', 'ls-tree', '-l', '-z', ref, '--', relPath],
      RECONCILE_GIT_TIMEOUT_MS,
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
    const content = await runGitBuffer(repoDir, ['--no-optional-locks', 'cat-file', 'blob', oid], RECONCILE_GIT_TIMEOUT_MS);
    return { kind: mode === '120000' ? 'symlink' : 'file', content };
  } catch {
    return 'unreadable';
  }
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
  const outcome = await inspectWorktreeChanges(info);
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

async function inspectStoredWorktree(info: LocalAgentWorktreeInfo): Promise<WorktreeReconcileOutcome> {
  try { return await reconcileLocalAgentWorktree(info); }
  catch (error) {
    if (!info.openCodeNative) throw error;
    return { state: 'pending_changes', hasChanges: true, detail: error instanceof Error ? error.message : String(error) };
  }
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
    const baseBranchRef = await resolveBaseBranchRef(info.repoRoot, info.baseBranch);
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

  const baseBranchRef = await resolveBaseBranchRef(info.repoRoot, info.baseBranch);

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
  const checkMainWorkingTree = !baseBranchRef || info.baseBranch === 'HEAD' || mainCurrentBranch === info.baseBranch;

  let allAbsorbed = true;
  let allUnabsorbedMoved = true;
  for (const relPath of targetPaths) {
    const wtEntry = readWorkingTreeEntry(info.path, relPath);
    if (wtEntry === 'unreadable') {
      allAbsorbed = false;
      allUnabsorbedMoved = false;
      break;
    }
    const mainWtEntry = checkMainWorkingTree ? readWorkingTreeEntry(info.repoRoot, relPath) : 'unreadable';
    const mainHeadEntry = baseBranchRef ? await readGitTreeEntry(info.repoRoot, baseBranchRef, relPath) : 'unreadable';
    const absorbed = (checkMainWorkingTree && treeFileStatesEqual(wtEntry, mainWtEntry))
      || (baseBranchRef !== undefined && treeFileStatesEqual(wtEntry, mainHeadEntry));
    if (absorbed) continue;
    allAbsorbed = false;
    if (allUnabsorbedMoved) {
      const baseEntry = await readGitTreeEntry(info.path, baseRef, relPath);
      const comparisonMain = checkMainWorkingTree ? mainWtEntry : mainHeadEntry;
      if (baseEntry === 'unreadable' || comparisonMain === 'unreadable' || treeFileStatesEqual(comparisonMain, baseEntry)) {
        allUnabsorbedMoved = false;
      }
    }
  }

  if (allAbsorbed) {
    return {
      state: 'merged_external',
      hasChanges: false,
      detail: 'All changed files are already present on main',
    };
  }
  if (allUnabsorbedMoved) {
    return {
      state: 'diverged',
      hasChanges: true,
      ...summary,
      detail: 'Main branch has newer changes in overlapping files',
    };
  }
  return {
    state: 'pending_changes',
    hasChanges: true,
    ...summary,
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

async function resolveWorktreeGitPointer(dirPath: string): Promise<{ repoRoot?: string; branch?: string } | undefined> {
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

  let repoRoot: string | undefined;
  const candidateRoot = basename(commonDir) === '.git' ? dirname(commonDir) : undefined;
  if (candidateRoot && existsSync(candidateRoot)) {
    try {
      const top = (await runGit(candidateRoot, ['--no-optional-locks', 'rev-parse', '--show-toplevel'], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim();
      if (top) repoRoot = top;
    } catch { /* invalid repo root */ }
  }
  return { ...(repoRoot ? { repoRoot } : {}), ...(branch ? { branch } : {}) };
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
      const target = realpathSync(join(dirPath, entry.name));
      if (isWithinRoot(realRepo, target)) result.add(entry.name);
    } catch { /* ignore dangling symlink */ }
  }
  return result;
}

async function inspectOrphanWorktree(dirPath: string): Promise<OrphanInspectionResult> {
  const pointer = await resolveWorktreeGitPointer(dirPath);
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
    let baseBranch: string | undefined;
    try {
      baseBranch = (await runGit(repoRoot, ['--no-optional-locks', 'rev-parse', '--abbrev-ref', 'HEAD'], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim() || 'HEAD';
    } catch {
      baseBranch = 'HEAD';
    }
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
  const seenPaths = new Set<string>();
  const usedIds = new Set<string>();

  if (baseDir && existsSync(baseDir)) {
    let entries: import('node:fs').Dirent<string>[] = [];
    try {
      entries = readdirSync(baseDir, { withFileTypes: true, encoding: 'utf8' });
    } catch { /* unreadable baseDir */ }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || entry.name.startsWith('.opencode-publish-')) continue;
      const dirName = entry.name;
      const dirPath = join(baseDir, dirName);
      const resolvedPath = resolve(dirPath);
      seenPaths.add(resolvedPath);
      usedIds.add(dirName);

      const sizeBytes = computeDirectorySizeBytes(dirPath);
      let dirMtime = scannedAt;
      try {
        dirMtime = Math.round(lstatSync(dirPath).mtimeMs);
      } catch { /* ignore */ }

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
          ...(run.sessionId ? { sessionId: run.sessionId } : {}),
          worktreeStatus: wt.status,
          sizeBytes,
          updatedAt: run.finishedAt ?? run.updatedAt ?? dirMtime,
        };
        if (isLocalAgentRunLive(run.phase)) {
          items.push({ ...baseItem, classification: 'live', safeToAutoClean: false, hasChanges: false });
        } else if (wt.status === 'merged' || wt.status === 'discarded') {
          items.push({
            ...baseItem,
            classification: 'empty',
            safeToAutoClean: true,
            hasChanges: false,
            detail: `Lingering directory for ${wt.status} worktree`,
          });
        } else {
          const rec = await inspectStoredWorktree({ ...wt, path: dirPath });
          const safeToAutoClean = rec.state === 'empty'
            || rec.state === 'merged_external'
            || (rec.state === 'missing' && (rec.branchMerged === true || rec.branchExists !== true || rec.hasUnmergedCommits !== true));
          items.push({
            ...baseItem,
            classification: rec.state,
            safeToAutoClean,
            hasChanges: rec.hasChanges,
            ...(rec.changedFilesCount !== undefined ? { changedFilesCount: rec.changedFilesCount } : {}),
            ...(rec.additions !== undefined ? { additions: rec.additions } : {}),
            ...(rec.deletions !== undefined ? { deletions: rec.deletions } : {}),
            ...(rec.detail ? { detail: rec.detail } : {}),
          });
        }
      } else {
        const orphan = await inspectOrphanWorktree(dirPath);
        items.push({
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
        });
      }
    }
  }

  // Surface settled active runs whose directory is already missing from disk so callers can reconcile/clean them.
  for (const run of options.runs) {
    const wt = run.worktree;
    if (!wt || wt.openCodeEdit || wt.status !== 'active' || isLocalAgentRunLive(run.phase)) continue;
    const resolvedPath = resolve(wt.path);
    if (seenPaths.has(resolvedPath) || existsSync(resolvedPath)) continue;
    seenPaths.add(resolvedPath);
    const rec = await inspectStoredWorktree(wt);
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
  for (const item of items) {
    if (!item.safeToAutoClean) continue;
    try {
      assertCleanupAllowed(baseDir, item.path);
      const info = storageCleanupWorktree(item, byPath.get(resolve(item.path)));
      if (info) await inspectIntegratedWorktree(info, baseDir);
    } catch (error) {
      item.safeToAutoClean = false;
      item.detail = error instanceof Error ? error.message : 'unverified_directory';
      if (item.classification === 'empty' || item.classification === 'orphan_clean') {
        item.classification = item.runId ? 'pending_changes' : 'orphan_dirty';
        item.hasChanges = true;
      }
    }
  }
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

function isStrictPhysicalChild(baseDir: string, targetPath: string): boolean {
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

async function inspectIntegratedWorktree(info: LocalAgentWorktreeInfo, baseDir: string) {
  assertNativePublicationSettled(info);
  assertCleanupAllowed(baseDir, info.path);
  if (info.agentMerge?.outcome === 'ai_covered' || info.acknowledgedWithoutProof) throw new Error('external_merge_unverified');
  if (!info.directoryIdentity || dirname(info.path) !== resolve(baseDir) || !isStrictPhysicalChild(baseDir, info.path) ||
      info.branch !== WORKTREE_BRANCH_PREFIX + basename(info.path)) throw new Error('unverified_directory');
  if ((await runGit(info.repoRoot, ['symbolic-ref', 'HEAD'])).stdout.trim() !== 'refs/heads/' + info.baseBranch)
    throw new Error('checkout_changed');
  await verifyIntegrationCheckout(info);
  await assertOrdinaryIndex(info.path);
  const head = (await runGit(info.path, ['rev-parse', 'HEAD'])).stdout.trim();
  const ref = 'refs/heads/' + info.branch;
  const destination = 'refs/heads/' + info.baseBranch;
  if (head !== (await runGit(info.repoRoot, ['rev-parse', ref])).stdout.trim() ||
      !await runGitOk(info.repoRoot, ['merge-base', '--is-ancestor', head, info.mergeCommit || destination]) ||
      (info.mergeCommit && !await runGitOk(info.repoRoot, ['merge-base', '--is-ancestor', info.mergeCommit, destination])))
    throw new Error('unmerged_commits');
  const extra = (await runGit(info.path, ['ls-files', '--others', '-z'])).stdout.split('\0').filter(Boolean);
  if (info.mergedSourceCommit && info.mergedSourceCommit !== head) throw new Error('source_changed');
  if (extra.some(path => !isSetupLink(info, path)) ||
      (await runGit(info.path, ['-c', 'core.fsmonitor=false', 'status', '--porcelain', '-uall'])).stdout)
    throw new Error('checkout_has_local_files');
  await verifyManagedWorktree({ ...info, status: 'active' });
  return { head, ref };
}

/** A reviewed snapshot can include unstaged files. Prepare a fast-forward using a
 * private index under Git's real index lock. Git checks working bytes again and
 * refuses overwrites. A refused fast-forward leaves the original index intact. */
async function fastForwardIntegratedSnapshot(info: LocalAgentWorktreeInfo, check: () => void,
  expected?: Pick<Awaited<ReturnType<typeof prepareSmartMerge>>, 'worker' | 'tree' | 'index'>) {
  const admin = (await runGit(info.path, ['rev-parse', '--absolute-git-dir'])).stdout.trim();
  if (existsSync(join(admin, 'locked'))) throw new Error('worktree_locked');
  const index = join(admin, 'index');
  const lock = index + '.lock';
  closeSync(openSync(lock, 'wx', 0o600));
  let ownsLock = true;
  try {
    await withMergeWorkspace(info.repoRoot, false, async opts => {
      const plan = await reviewPlan(info, opts);
      if (!plan.external || plan.main !== info.mergeCommit ||
          (expected && (plan.worker !== expected.worker || plan.tree !== expected.tree || plan.index !== expected.index)))
        throw new Error('checkout_has_local_files');
      copyFileSync(index, lock);
      const env = { ...opts.env, GIT_INDEX_FILE: lock };
      await workspaceGit(info.path, ['read-tree', '-m', plan.index, plan.tree], env);
      // Includes ignored files and paths deliberately excluded from the merge snapshot.
      const extra = await workspaceGit(info.path, ['ls-files', '--others', '-z'], env);
      if (extra.stdout.split('\0').some(path => path && !isSetupLink(info, path))) throw new Error('checkout_has_local_files');
      await workspaceGit(info.path, ['update-index', '--refresh'], env);
      check();
      await workspaceGit(info.path, ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', plan.main], env);
      renameSync(lock, index);
      ownsLock = false;
    });
  } finally {
    if (ownsLock) rmSync(lock, { force: true });
  }
}

// Reserve the exact ref before removing its checkout. A busy/moved ref or a
// refused worktree removal aborts the Git transaction with both still present.
async function removeCheckoutAndBranch(info: LocalAgentWorktreeInfo, ref: string, head: string, check: () => void) {
  const transaction = execFileAsync('git', ['-c', 'core.hooksPath=' + devNull, 'update-ref', '--stdin'], {
    cwd: info.repoRoot, timeout: GIT_TIMEOUT_MS * 2, windowsHide: true,
  });
  const ended = transaction.then(() => undefined, (error: Error) => error);
  const input = transaction.child.stdin!;
  const replies = createInterface({ input: transaction.child.stdout! });
  // Git reports a refused transaction on process exit, possibly before our final write.
  input.on('error', () => {});
  try {
    input.write('start\ndelete ' + ref + ' ' + head + '\nprepare\n');
    for await (const reply of replies) {
      if (reply !== 'prepare: ok') continue;
      check();
      await runGit(info.repoRoot, ['worktree', 'remove', info.path]);
      input.end('commit\n');
      await transaction;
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
export async function removeIntegratedWorktree(info: LocalAgentWorktreeInfo, baseDir: string, check = () => {},
  reviewed?: { pinnedResolution: true } | { plan?: Pick<Awaited<ReturnType<typeof prepareSmartMerge>>, 'worker' | 'tree' | 'index'> }) {
  return withWorktreePathLock(info.path, async () => {
    if (info.openCodeNative) return removeNativeCheckout(info, baseDir, check, !reviewed);
    if (hasNativeGuard(info.path)) throw new PreparationRefused('Native worktree requires its original managed receipt.');
    let inspected;
    try {
      inspected = await inspectIntegratedWorktree(info, baseDir);
    } catch (error) {
      if (!reviewed || 'pinnedResolution' in reviewed || !(error instanceof Error) || error.message !== 'checkout_has_local_files') throw error;
      check();
      await fastForwardIntegratedSnapshot(info, check, reviewed.plan);
      inspected = await inspectIntegratedWorktree({ ...info, mergedSourceCommit: info.mergeCommit! }, baseDir);
    }
    const { head, ref } = inspected;
    check();
    if (reviewed) return removeCheckoutAndBranch(info, ref, head, check);
    await runGit(info.repoRoot, ['worktree', 'remove', info.path]);
    await runGit(info.repoRoot, ['update-ref', '-d', ref, head]);
  });
}

function storageCleanupWorktree(item: WorktreeStorageItem, run?: LocalAgentRunSnapshot): LocalAgentWorktreeInfo | undefined {
  if (run?.worktree) {
    if (item.path !== run.worktree.path || isLocalAgentRunLive(run.phase) ||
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
  checkExpiry?: () => void) {
  assertCleanupAllowed(baseDir, item.path);
  if (!run?.worktree?.openCodeNative && hasNativeGuard(item.path))
    throw new PreparationRefused('Native worktree requires its original managed receipt.');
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
    return removeIntegratedWorktree(info, baseDir, checkExpiry);
  }
  checkExpiry?.();
  if (!isStrictPhysicalChild(baseDir, item.path) || directoryIdentity(item.path) !== item.directoryIdentity)
    throw new Error('unverified_directory');
  rmdirSync(item.path); // Atomic empty-directory removal.
}

export async function cleanupWorktreeEntry(entry: WorktreeCleanupEntryInput, baseDir: string): Promise<void> {
  return withWorktreePathLock(entry.path, async () => {
    const resolvedTarget = resolve(entry.path);
    if (hasNativeGuard(resolvedTarget)) throw new PreparationRefused('Native worktree requires its original managed receipt.');
    const insideBase = isStrictPhysicalChild(baseDir, resolvedTarget);
    if (!insideBase) throw new Error('Refusing cleanup outside managed storage');
    const repoExists = Boolean(entry.repoRoot && existsSync(entry.repoRoot));

    if (existsSync(resolvedTarget)) {
      const targetStat = lstatSync(resolvedTarget, { throwIfNoEntry: false });
      if (targetStat && !targetStat.isSymbolicLink() && targetStat.isDirectory()) {
        unlinkSymlinksInside(resolvedTarget, entry.linkedPaths);
      }
    }

    if (repoExists && entry.repoRoot) {
      if (existsSync(resolvedTarget)) {
        try {
          await runGit(entry.repoRoot, ['worktree', 'remove', '--force', resolvedTarget]);
        } catch {
          if (insideBase) {
            try { rmSync(resolvedTarget, { recursive: true, force: true }); } catch { /* verified below */ }
          }
        }
      }
      try {
        await runGit(entry.repoRoot, ['worktree', 'prune']);
      } catch { /* ignore prune failure */ }
      if (entry.branch && entry.branch.startsWith(WORKTREE_BRANCH_PREFIX)) {
        try {
          await runGit(entry.repoRoot, ['branch', '-D', entry.branch]);
        } catch { /* branch already deleted */ }
      }
    } else if (existsSync(resolvedTarget)) {
      if (!insideBase) {
        throw new Error(`Refusing to remove worktree outside baseDir without repository root: ${entry.path}`);
      }
      rmSync(resolvedTarget, { recursive: true, force: true });
    }

    if (existsSync(resolvedTarget)) {
      throw new Error(`Could not remove worktree directory: ${entry.path}`);
    }
  });
}

export async function cleanupWorktrees(options: WorktreeCleanupOptions): Promise<WorktreeCleanupResult> {
  const readRuns = () => (typeof options.runs === 'function' ? options.runs() : options.runs);
  const initialRuns = readRuns();
  const linkedByRunId = new Map<string, readonly string[]>();
  for (const run of initialRuns) {
    if (run.worktree?.setup?.linked?.length) {
      linkedByRunId.set(run.runId, run.worktree.setup.linked);
    }
  }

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
        await removeSafeStorageItem(item, options.baseDir, readRuns().find(run => run.runId === item.runId));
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
    for (const rawId of options.ids ?? []) {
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
      try {
        if (item.runId) {
          const run = readRuns().find(run => run.runId === item.runId);
          if (!run?.worktree || isLocalAgentRunLive(run.phase) || run.worktree.path !== item.path) throw new Error('run_changed');
          if (existsSync(item.path)) await verifyManagedWorktree({ ...run.worktree, status: 'active' });
        }
        await cleanupWorktreeEntry(
          {
            path: item.path,
            branch: item.branch,
            repoRoot: item.repoRoot,
            linkedPaths: item.runId ? linkedByRunId.get(item.runId) : undefined,
          },
          options.baseDir,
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
