import { assertNativePublicationSettled, validateNativeCheckout } from "../opencode-native-worktree.ts";
import { closeSync, constants, openSync, readSync, existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, posix, resolve, sep, win32 } from "node:path";
import { safeSlice, type LocalAgentDiffFile, type LocalAgentDiffResponse, type LocalAgentFileDiffResponse, type LocalAgentWorktreeInfo } from "../../../core/local-agent-runs.ts";
import { isGeneratedDiffPath } from "../../../core/diff-view-model.ts";
import { execFileAsync, MAX_DIFF_CHARS, MAX_SINGLE_FILE_DIFF_CHARS, MAX_SINGLE_FILE_DIFF_FORCE_CHARS, MAX_UNTRACKED_FILE_BYTES, MAX_UNTRACKED_FORCE_BYTES, GIT_TIMEOUT_MS, runGit, runGitCheckIgnore, isWithinRoot, nativeGitEnv, nativeGitFlags, runNativeGit, verifyManagedWorktree } from "./git-primitives.ts";

function parseNameStatusCode(code: string): LocalAgentDiffFile['status'] {
  const c = code.charAt(0).toUpperCase();
  if (c === 'A') return 'added';
  if (c === 'D') return 'deleted';
  if (c === 'R' || c === 'C') return 'renamed';
  return 'modified';
}

export function activeLinkedSymlinks(info: LocalAgentWorktreeInfo): Set<string> {
  const result = new Set<string>();
  for (const relPath of info.setup?.linked ?? []) {
    const full = join(info.path, relPath);
    try {
      if (lstatSync(full).isSymbolicLink()) result.add(relPath);
    } catch { /* ignore */ }
  }
  return result;
}

export function gitPathspecWithExcludes(excludes: Iterable<string>): string[] {
  const specs = [...excludes].map(p => `:(exclude,literal)${p}`);
  return specs.length > 0 ? ['--', '.', ...specs] : [];
}

export async function snapshotPathspec(info: LocalAgentWorktreeInfo) {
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

export function trackedChanges(output: string): Map<string, LocalAgentDiffFile> {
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

export function applyNumstat(files: Map<string, LocalAgentDiffFile>, output: string): void {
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

export async function collectChangeManifest(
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
