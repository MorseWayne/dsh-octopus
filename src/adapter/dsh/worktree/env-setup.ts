import { copyNativeBaselineFile, nativeExcludedName, initializeNativeCheckout, nativeJournalPath } from "../opencode-native-worktree.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { PreparationRefused } from "../../../core/dispatch-receipt.ts";
import { safeSlice, type LocalAgentWorktreeInfo, type LocalAgentWorktreeSetupSummary } from "../../../core/local-agent-runs.ts";
import { normalizeWorktreeRelativePath } from "../../../core/local-agents.ts";
import { classifyWorkspaceRoot, resolveRealPath } from "../../sandbox/path-policy.ts";
import { SETUP_COMMAND_TIMEOUT_MS, MAX_WORKTREEINCLUDE_BYTES, MAX_WORKTREEINCLUDE_ENTRIES, MAX_COPY_TOTAL_BYTES, MAX_COPY_TOTAL_ENTRIES, WORKTREE_BRANCH_PREFIX, DEFAULT_WORKTREE_SHARED_DIRS, type WorktreeCreateOptions, runGit, runGitCheckIgnore, sanitizeWorktreeId, isWithinRoot, runNativeGit, checkNativeRepository, directoryIdentity, verifyManagedWorktree } from "./git-primitives.ts";
import { ensureGitAuthorFlags, discardLocalAgentWorktree } from "./manual-ops.ts";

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

  const repoClass = classifyWorkspaceRoot(repoRoot, { ...options.protectedRoots, requirePhysical: false });
  if (repoClass !== 'project') {
    throw new PreparationRefused(
      repoClass === 'coordination-root'
        ? '源 Git 仓库根目录包含受保护存储或范围过宽（如主目录 dotfiles 仓），禁止在此创建 worktree。请指定独立的子项目 Git 仓库目录。'
        : '源 Git 仓库根目录不可校验或位于受保护/系统目录，无法创建隔离 worktree。',
    );
  }
  options.authorizeRepo?.(repoRoot);
  const safeId = sanitizeWorktreeId(runId);
  const rootDir = resolve(options.worktreeBaseDir ?? join(tmpdir(), 'dsh-octopus-worktrees'));
  const realRepo = resolveRealPath(repoRoot) ?? resolve(repoRoot);
  const realRootDir = resolveRealPath(rootDir) ?? rootDir;
  if (isWithinRoot(realRepo, realRootDir) || isWithinRoot(realRootDir, realRepo)) {
    throw new PreparationRefused(
      native
        ? 'OpenCode native worktree storage must be separate from the source repository.'
        : 'Worktree 存储目录与源 Git 仓库重叠，已拒绝创建嵌套 worktree。请确保目标目录是独立的项目 Git 仓库。',
    );
  }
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
