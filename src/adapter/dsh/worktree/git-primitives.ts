import { assertNativeMount, assertNativePublicationSettled } from "../opencode-native-worktree.ts";
import { execFile, spawn } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { devNull } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { PreparationRefused } from "../../../core/dispatch-receipt.ts";
import type { CleanupSelection, LocalAgentRunSnapshot, LocalAgentWorktreeInfo, WorktreeReconcileState, WorktreeStorageItem } from "../../../core/local-agent-runs.ts";
import type { ProtectedRootOptions } from "../../sandbox/paths.ts";

export const execFileAsync = promisify(execFile);

export const MAX_DIFF_CHARS = 180_000;
export const MAX_SINGLE_FILE_DIFF_CHARS = 1_000_000;
export const MAX_SINGLE_FILE_DIFF_FORCE_CHARS = 4_000_000;
export const MAX_UNTRACKED_FILE_BYTES = 512 * 1024;
export const MAX_UNTRACKED_FORCE_BYTES = 2 * 1024 * 1024;
export const GIT_TIMEOUT_MS = 20_000;
export const RECONCILE_GIT_TIMEOUT_MS = 10_000;
export const SETUP_COMMAND_TIMEOUT_MS = 120_000;
export const MAX_WORKTREEINCLUDE_BYTES = 256 * 1024;
export const MAX_WORKTREEINCLUDE_ENTRIES = 1_000;
export const MAX_COPY_TOTAL_BYTES = 256 * 1024 * 1024; // 256 MiB per worktree
export const MAX_COPY_TOTAL_ENTRIES = 10_000;
export const MAX_ABSORPTION_CHECK_FILES = 400;
export const MAX_ABSORPTION_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_DIR_SCAN_DEPTH = 64;
export const MAX_DIR_SCAN_ENTRIES = 200_000;
export const MAX_STORAGE_HASH_BYTES = 32 * 1024 * 1024;
export const WORKTREE_BRANCH_PREFIX = 'octopus/';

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
  protectedRoots?: ProtectedRootOptions | undefined;
  requireNewDirectory?: boolean;
  openCodeNative?: boolean;
  worktreeSyncUncommitted?: boolean;
  worktreeBaseDir?: string;
  sharedDirs?: readonly string[];
  setupCommand?: string;
}

export async function runGit(cwd: string, args: string[], timeout = GIT_TIMEOUT_MS, env?: NodeJS.ProcessEnv): Promise<{ stdout: string; stderr: string }> {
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

export async function runGitBuffer(cwd: string, args: string[], timeout = RECONCILE_GIT_TIMEOUT_MS, env?: NodeJS.ProcessEnv): Promise<Buffer> {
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

export async function runGitOk(cwd: string, args: string[], timeout = RECONCILE_GIT_TIMEOUT_MS): Promise<boolean> {
  try {
    await runGit(cwd, args, timeout);
    return true;
  } catch {
    return false;
  }
}

export function runGitCheckIgnore(repoRoot: string, candidates: readonly string[]): Promise<Set<string>> {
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

export function sanitizeWorktreeId(runId: string): string {
  const cleaned = runId.replace(/[^a-zA-Z0-9._-]/g, '-');
  return cleaned || `run-${Date.now()}`;
}


export function isWithinRoot(root: string, candidate: string): boolean {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}${sep}`);
}


export const nativeGitEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', HOME: '/nonexistent',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
export const nativeGitFlags = ['-c', 'core.hooksPath=' + devNull, '-c', 'core.fsmonitor=false',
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


export function directoryIdentity(path: string): string {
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


export async function commonGitDirectory(repo: string) {
  return (await runGit(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).stdout.trim();
}

// Host-owned tombstone also applies to orphan scans after the run shard is evicted.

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
