import { execFile, spawn } from 'node:child_process';
import { chmodSync, closeSync, constants, openSync, readSync, mkdtempSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix, resolve, sep, win32 } from 'node:path';
import { promisify } from 'node:util';
import { PreparationRefused } from "../../core/dispatch-receipt.js";
import { isLocalAgentRunLive, safeSlice, } from "../../core/local-agent-runs.js";
import { normalizeWorktreeRelativePath } from "../../core/local-agents.js";
import { isGeneratedDiffPath } from "../../core/diff-view-model.js";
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
const WORKTREE_BRANCH_PREFIX = 'team-router/';
async function runGit(cwd, args, timeout = GIT_TIMEOUT_MS) {
    const result = await execFileAsync('git', args, {
        cwd,
        timeout,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
    });
    return {
        stdout: String(result.stdout ?? ''),
        stderr: String(result.stderr ?? ''),
    };
}
async function runGitBuffer(cwd, args, timeout = RECONCILE_GIT_TIMEOUT_MS) {
    const result = await execFileAsync('git', args, {
        cwd,
        timeout,
        encoding: 'buffer',
        maxBuffer: MAX_ABSORPTION_FILE_BYTES + 1024 * 1024,
        windowsHide: true,
    });
    return Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout ?? '');
}
async function runGitOk(cwd, args, timeout = RECONCILE_GIT_TIMEOUT_MS) {
    try {
        await runGit(cwd, args, timeout);
        return true;
    }
    catch {
        return false;
    }
}
function runGitCheckIgnore(repoRoot, candidates) {
    if (candidates.length === 0)
        return Promise.resolve(new Set());
    return new Promise((resolveSet) => {
        const child = spawn('git', ['check-ignore', '--stdin', '-z'], {
            cwd: repoRoot,
            stdio: ['pipe', 'pipe', 'ignore'],
            windowsHide: true,
        });
        const chunks = [];
        const timer = setTimeout(() => {
            try {
                child.kill('SIGTERM');
            }
            catch { /* ignore */ }
            resolveSet(new Set());
        }, GIT_TIMEOUT_MS);
        child.on('error', () => {
            clearTimeout(timer);
            resolveSet(new Set());
        });
        child.stdout.on('data', (chunk) => chunks.push(chunk));
        child.on('close', () => {
            clearTimeout(timer);
            const out = Buffer.concat(chunks).toString('utf8');
            const ignored = new Set();
            for (const entry of out.split('\0')) {
                if (entry)
                    ignored.add(entry);
            }
            resolveSet(ignored);
        });
        try {
            child.stdin.on('error', () => { });
            child.stdin.end(`${candidates.join('\0')}\0`);
        }
        catch {
            clearTimeout(timer);
            resolveSet(new Set());
        }
    });
}
function sanitizeWorktreeId(runId) {
    const cleaned = runId.replace(/[^a-zA-Z0-9._-]/g, '-');
    return cleaned || `run-${Date.now()}`;
}
export function parseWorktreeIncludeFile(repoRoot) {
    const includeFile = join(repoRoot, '.worktreeinclude');
    if (!existsSync(includeFile))
        return [];
    let stat;
    try {
        stat = statSync(includeFile);
    }
    catch {
        return [];
    }
    if (!stat.isFile() || stat.size > MAX_WORKTREEINCLUDE_BYTES)
        return [];
    let content;
    try {
        content = readFileSync(includeFile, 'utf8');
    }
    catch {
        return [];
    }
    const seen = new Set();
    const entries = [];
    for (const rawLine of content.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#'))
            continue;
        const normalized = normalizeWorktreeRelativePath(trimmed);
        if (!normalized)
            continue;
        if (!seen.has(normalized)) {
            seen.add(normalized);
            entries.push(normalized);
            if (entries.length >= MAX_WORKTREEINCLUDE_ENTRIES)
                break;
        }
    }
    return entries;
}
function isWithinRoot(root, candidate) {
    const resolvedRoot = resolve(root);
    const resolvedCandidate = resolve(candidate);
    return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}${sep}`);
}
function measureCopySource(sourcePath, budget, isTopLevel) {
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
            if (!child.ok)
                return child;
        }
    }
    return { ok: true };
}
function copyTree(sourcePath, destPath, isTopLevel) {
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
async function runSetupCommand(worktreePath, repoRoot, branch, command) {
    return new Promise((resolveCmd) => {
        const isWin = process.platform === 'win32';
        const shell = isWin ? (process.env.COMSPEC || 'cmd.exe') : (process.env.SHELL || '/bin/bash');
        const args = isWin ? ['/d', '/s', '/c', command] : ['-lc', command];
        const child = spawn(shell, args, {
            cwd: worktreePath,
            env: {
                ...process.env,
                TEAM_ROUTER_ROOT_PATH: repoRoot,
                TEAM_ROUTER_WORKTREE_PATH: worktreePath,
                TEAM_ROUTER_WORKTREE_BRANCH: branch,
            },
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
        let outputTail = '';
        let settled = false;
        const appendTail = (chunk) => {
            outputTail = (outputTail + String(chunk)).slice(-1200);
        };
        const timer = setTimeout(() => {
            if (settled)
                return;
            settled = true;
            try {
                child.kill('SIGTERM');
            }
            catch { /* ignore */ }
            resolveCmd({ ok: false, error: `Worktree setup command timed out after ${Math.round(SETUP_COMMAND_TIMEOUT_MS / 1000)}s` });
        }, SETUP_COMMAND_TIMEOUT_MS);
        child.stdout?.on('data', appendTail);
        child.stderr?.on('data', appendTail);
        child.on('error', (err) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            resolveCmd({ ok: false, error: `Failed to run worktree setup command: ${err.message}` });
        });
        child.on('close', (code) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            if (code === 0) {
                resolveCmd({ ok: true });
            }
            else {
                const tail = outputTail.trim().split(/\r?\n/).slice(-3).join(' | ');
                resolveCmd({
                    ok: false,
                    error: `Worktree setup command exited with code ${code ?? 'unknown'}${tail ? `: ${safeSlice(tail, 240)}` : ''}`,
                });
            }
        });
    });
}
async function prepareWorktreeEnvironment(repoRoot, worktreePath, branch, options) {
    const sharedCandidates = [];
    const sharedSeen = new Set();
    for (const raw of options?.sharedDirs ?? []) {
        const norm = normalizeWorktreeRelativePath(raw);
        if (norm && !sharedSeen.has(norm)) {
            sharedSeen.add(norm);
            sharedCandidates.push(norm);
        }
    }
    const includeCandidates = parseWorktreeIncludeFile(repoRoot);
    const allCandidates = [...new Set([...sharedCandidates, ...includeCandidates])];
    const ignoredSet = allCandidates.length > 0 ? await runGitCheckIgnore(repoRoot, allCandidates) : new Set();
    const linked = [];
    const copied = [];
    const warnings = [];
    const applied = new Set();
    // 1) Shared ignored directories (symlinks/junctions) applied first.
    for (const relPath of sharedCandidates) {
        if (!ignoredSet.has(relPath))
            continue;
        const src = join(repoRoot, relPath);
        const dst = join(worktreePath, relPath);
        if (!isWithinRoot(repoRoot, src) || !isWithinRoot(worktreePath, dst))
            continue;
        if (hasNonDirectoryParent(worktreePath, dst) || !existsSync(src) || lstatSync(dst, { throwIfNoEntry: false }))
            continue;
        try {
            const st = statSync(src);
            if (!st.isDirectory())
                continue;
            const realSrc = realpathSync(src);
            mkdirSync(dirname(dst), { recursive: true });
            symlinkSync(realSrc, dst, process.platform === 'win32' ? 'junction' : 'dir');
            linked.push(relPath);
            applied.add(relPath);
        }
        catch (err) {
            warnings.push(`Could not link shared directory "${relPath}": ${err instanceof Error ? err.message : String(err)}`);
        }
    }
    // 2) Private copies from .worktreeinclude (only existing gitignored files/dirs).
    const budget = { bytes: 0, entries: 0 };
    for (const relPath of includeCandidates) {
        if (applied.has(relPath))
            continue;
        if (!ignoredSet.has(relPath))
            continue;
        const src = join(repoRoot, relPath);
        const dst = join(worktreePath, relPath);
        if (!isWithinRoot(repoRoot, src) || !isWithinRoot(worktreePath, dst))
            continue;
        if (hasNonDirectoryParent(worktreePath, dst) || !existsSync(src) || lstatSync(dst, { throwIfNoEntry: false }))
            continue;
        try {
            const checkBudget = { ...budget };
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
        }
        catch (err) {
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
function hasNonDirectoryParent(root, path) {
    const parent = dirname(path);
    if (parent === root)
        return false;
    if (hasNonDirectoryParent(root, parent))
        return true;
    const stat = lstatSync(parent, { throwIfNoEntry: false });
    return Boolean(stat && !stat.isDirectory());
}
async function syncWorkspace(repoRoot, path, base, runId, warnings) {
    const [tracked, untracked] = await Promise.all([
        runGit(repoRoot, ['--no-optional-locks', 'diff', '--no-renames', '--name-only', '-z', base]),
        runGit(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z']),
    ]);
    const paths = [...new Set((tracked.stdout + untracked.stdout).split('\0').filter(Boolean))];
    if (!paths.length)
        return {};
    const gitlinks = new Set();
    for (const cwd of [repoRoot, path]) {
        const index = await runGit(cwd, ['ls-files', '--stage', '-z']);
        for (const entry of index.stdout.split('\0')) {
            if (entry.startsWith('160000 '))
                gitlinks.add(entry.slice(entry.indexOf('\t') + 1));
        }
    }
    const trackedPaths = new Set(tracked.stdout.split('\0'));
    let bytes = 0;
    let copiedEntries = 0;
    let syncedDirtyFiles = 0;
    // Process tracked removals before untracked replacements (including directory/file transitions).
    for (const rel of paths) {
        const src = join(repoRoot, rel);
        const dst = join(path, rel);
        if (!isWithinRoot(repoRoot, src) || !isWithinRoot(path, dst) || rel.split('/').some(p => p.toLowerCase() === '.git'))
            continue;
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
        }
        else {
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
            if (stat.isSymbolicLink())
                symlinkSync(readlinkSync(src), dst);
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
    const ignored = await runGit(path, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']);
    for (const rel of ignored.stdout.split('\0')) {
        if (!rel || !trackedPaths.has(rel))
            continue;
        await runGit(path, ['--literal-pathspecs', 'add', '-f', '--', rel]);
    }
    if (!(await runGit(path, ['status', '--porcelain', '-uall'])).stdout)
        return {};
    await runGit(path, ['add', '-A']);
    await runGit(path, [...await ensureGitAuthorFlags(repoRoot), 'commit', '-m', `team-router: sync uncommitted workspace baseline (${runId})`]);
    return { baselineCommit: (await runGit(path, ['rev-parse', 'HEAD'])).stdout.trim(), syncedDirtyFiles };
}
export async function createLocalAgentWorktree(cwd, runId, baseOrOptions) {
    const options = typeof baseOrOptions === 'string'
        ? { worktreeBaseDir: baseOrOptions }
        : (baseOrOptions ?? {});
    let repoRoot;
    let baseCommit;
    let baseBranch;
    try {
        repoRoot = (await runGit(cwd, ['rev-parse', '--show-toplevel'])).stdout.trim();
        baseCommit = (await runGit(repoRoot, ['rev-parse', 'HEAD'])).stdout.trim();
        baseBranch = (await runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
    }
    catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new PreparationRefused(`Worktree isolation requires a Git repository with at least one commit (${detail}).`);
    }
    if (!repoRoot || !baseCommit) {
        throw new PreparationRefused('Worktree isolation could not resolve the Git repository root or HEAD commit.');
    }
    const safeId = sanitizeWorktreeId(runId);
    const rootDir = resolve(options.worktreeBaseDir ?? join(tmpdir(), 'dsh-team-router-worktrees'));
    mkdirSync(rootDir, { recursive: true });
    const worktreePath = join(rootDir, safeId);
    const branch = `team-router/${safeId}`;
    if (existsSync(worktreePath)) {
        rmSync(worktreePath, { recursive: true, force: true });
    }
    try {
        await runGit(repoRoot, ['worktree', 'add', '-b', branch, worktreePath, baseCommit]);
    }
    catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        throw new PreparationRefused(`Failed to create isolated Git worktree "${branch}": ${detail}`);
    }
    const warnings = [];
    let baseline;
    let setup;
    try {
        baseline = await syncWorkspace(repoRoot, worktreePath, baseCommit, runId, warnings);
        setup = await prepareWorktreeEnvironment(repoRoot, worktreePath, branch, options);
        if (warnings.length) {
            setup ??= { copied: [], linked: [] };
            setup.warnings = [...warnings, ...(setup.warnings ?? [])];
        }
    }
    catch (err) {
        await discardLocalAgentWorktree({ path: worktreePath, branch, repoRoot, baseCommit, baseBranch, status: 'active' });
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
function directoryIdentity(path) {
    const stat = lstatSync(path, { bigint: true });
    return stat.dev + '/' + stat.ino;
}
export async function verifyManagedWorktree(info) {
    if (realpathSync.native(info.path) !== info.path)
        throw new PreparationRefused('Worktree directory is no longer physical.');
    const identity = directoryIdentity(info.path);
    if (info.directoryIdentity && info.directoryIdentity !== identity)
        throw new PreparationRefused('Worktree directory was replaced.');
    const list = await runGit(info.repoRoot, ['worktree', 'list', '--porcelain', '-z']);
    if (info.status !== 'active' || !list.stdout.split('\0\0').some(record => {
        const fields = record.split('\0');
        return fields[0] === 'worktree ' + info.path && fields.includes('branch refs/heads/' + info.branch);
    }) || directoryIdentity(info.path) !== identity)
        throw new PreparationRefused('Managed worktree registration changed.');
}
function parseNameStatusCode(code) {
    const c = code.charAt(0).toUpperCase();
    if (c === 'A')
        return 'added';
    if (c === 'D')
        return 'deleted';
    if (c === 'R' || c === 'C')
        return 'renamed';
    return 'modified';
}
function activeLinkedSymlinks(info) {
    const result = new Set();
    for (const relPath of info.setup?.linked ?? []) {
        const full = join(info.path, relPath);
        try {
            if (lstatSync(full).isSymbolicLink())
                result.add(relPath);
        }
        catch { /* ignore */ }
    }
    return result;
}
function gitPathspecWithExcludes(excludes) {
    const specs = [...excludes].map(p => `:(exclude)${p}`);
    return specs.length > 0 ? ['--', '.', ...specs] : [];
}
export class InvalidDiffPath extends Error {
}
function normalizeDiffPath(root, input) {
    if (!input.trim() || input.includes('\0') || win32.isAbsolute(input) || /^[A-Za-z]:/.test(input)
        || input.split(/[\\/]/).some(part => part === '..' || part.toLowerCase() === '.git')) {
        throw new InvalidDiffPath('Invalid worktree file path');
    }
    const path = posix.normalize(sep === '\\' ? input.replaceAll('\\', '/') : input).replace(/\/$/, '');
    if (path === '.' || !isWithinRoot(root, resolve(root, path)))
        throw new InvalidDiffPath('Invalid worktree file path');
    // Check existing ancestors even for deleted files. The final component can itself be a symlink.
    let parent = dirname(join(root, path));
    while (parent !== root && !existsSync(parent) && parent !== dirname(parent))
        parent = dirname(parent);
    if (existsSync(root) && !isWithinRoot(realpathSync(root), realpathSync(parent))) {
        throw new InvalidDiffPath('File path leaves the worktree');
    }
    return path;
}
function trackedChanges(output) {
    const files = new Map();
    const names = output.split('\0');
    for (let i = 0; names[i];) {
        const code = names[i++];
        const oldPath = /^[RC]/.test(code) ? names[i++] : undefined;
        const path = names[i++];
        files.set(path, { path, status: parseNameStatusCode(code), ...(oldPath ? { oldPath } : {}),
            additions: 0, deletions: 0, generated: isGeneratedDiffPath(path) });
    }
    return files;
}
function applyNumstat(files, output) {
    const stats = output.split('\0');
    for (let i = 0; stats[i];) {
        const [added, removed, ...parts] = stats[i++].split('\t');
        let path = parts.join('\t');
        if (!path) {
            i++; // old path in a NUL-delimited rename record
            path = stats[i++];
        }
        const file = files.get(path);
        if (file) {
            file.additions = Number(added) || 0;
            file.deletions = Number(removed) || 0;
            file.binary = added === '-' && removed === '-';
        }
    }
}
function inspectUntracked(root, path, byteLimit, patch) {
    const full = join(root, path);
    const file = { path, status: 'untracked', additions: 0, deletions: 0, generated: isGeneratedDiffPath(path) };
    let diff = '';
    let tooLarge = false;
    let missing = false;
    try {
        if (!isWithinRoot(realpathSync(root), realpathSync(dirname(full))))
            throw new InvalidDiffPath('File path leaves the worktree');
        const stat = lstatSync(full);
        file.sizeBytes = stat.size;
        const quote = (name) => /[\t\n\r"\\]/.test(name) ? JSON.stringify(name) : name;
        const target = quote('b/' + path);
        const header = `diff --git ${quote('a/' + path)} ${target}\n`;
        if (stat.isSymbolicLink()) {
            file.additions = 1;
            if (patch)
                diff = header + `new file mode 120000\n--- /dev/null\n+++ ${target}\n@@ -0,0 +1 @@\n+${readlinkSync(full)}\n`;
        }
        else if (stat.isFile()) {
            const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | constants.O_NONBLOCK);
            let bytes;
            try {
                const buffer = Buffer.allocUnsafe(stat.size > byteLimit ? 8192 : stat.size);
                bytes = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
            }
            finally {
                closeSync(fd);
            }
            file.binary = bytes.includes(0);
            tooLarge = !file.binary && stat.size > byteLimit;
            if (file.binary) {
                if (patch)
                    diff = header + `Binary file ${path} added (${stat.size} bytes)\n`;
            }
            else if (!tooLarge) {
                for (const byte of bytes)
                    if (byte === 10)
                        file.additions++;
                if (bytes.length && bytes.at(-1) !== 10)
                    file.additions++;
                if (patch) {
                    const content = bytes.toString('utf8').replace(/\r\n/g, '\n');
                    const body = content ? '+' + content.replace(/\n$/, '').replaceAll('\n', '\n+') + '\n' : '';
                    diff = header + `new file mode ${stat.mode & 0o111 ? '100755' : '100644'}\n--- /dev/null\n+++ ${target}\n`;
                    if (body) {
                        diff += `@@ -0,0 +1,${file.additions} @@\n` + body;
                        if (!content.endsWith('\n'))
                            diff += '\\ No newline at end of file\n';
                    }
                }
            }
        }
    }
    catch (err) {
        const code = err.code;
        if (code === 'ENOENT')
            missing = true;
        else if (patch || code !== 'EACCES')
            throw err;
    }
    return { file, diff, tooLarge, missing };
}
async function trackedPatch(root, base, paths, limit) {
    const args = ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', base, '--', ...paths];
    let patch;
    try {
        patch = (await execFileAsync('git', args, { cwd: root, timeout: GIT_TIMEOUT_MS,
            encoding: 'utf8', maxBuffer: 4 * (limit + 1) })).stdout;
    }
    catch (err) {
        const failure = err;
        if (failure.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
            throw err;
        patch = failure.stdout;
    }
    return { diff: safeSlice(patch, limit), truncated: patch.length > limit };
}
export async function getLocalAgentWorktreeDiff(runId, info, options = {}) {
    const mode = options.mode ?? 'full';
    const result = { runId, worktree: { ...info }, files: [], diff: '', truncated: false, hasChanges: false, mode };
    if (info.status !== 'active' || !existsSync(info.path))
        return result;
    const base = info.baselineCommit || info.baseCommit;
    const [names, stats, others] = await Promise.all([
        runGit(info.path, ['diff', '--name-status', '-z', base]),
        runGit(info.path, ['diff', '--numstat', '-z', base]),
        runGit(info.path, ['ls-files', '--others', '--exclude-standard', '-z']),
    ]);
    const files = trackedChanges(names.stdout);
    applyNumstat(files, stats.stdout);
    const linked = activeLinkedSymlinks(info);
    for (const path of others.stdout.split('\0')) {
        if (!path || linked.has(path))
            continue;
        const { file, missing } = inspectUntracked(info.path, path, MAX_UNTRACKED_FILE_BYTES, false);
        if (!missing)
            files.set(path, file);
    }
    for (const path of linked)
        files.delete(path);
    result.files = [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
    result.hasChanges = result.files.length > 0;
    if (mode === 'summary')
        return result;
    // Batch tracked paths, spending the shared legacy budget on source (including untracked source) first.
    for (const generated of [false, true]) {
        const group = result.files.filter(file => file.generated === generated);
        const tracked = group.filter(file => file.status !== 'untracked');
        for (let i = 0; i < tracked.length && !result.truncated; i += 64) {
            const paths = tracked.slice(i, i + 64).flatMap(file => file.oldPath ? [file.oldPath, file.path] : [file.path]);
            const part = await trackedPatch(info.path, base, paths, MAX_DIFF_CHARS - result.diff.length);
            result.diff += part.diff;
            result.truncated = part.truncated;
        }
        for (const file of group) {
            if (result.truncated)
                break;
            if (file.status !== 'untracked')
                continue;
            const part = inspectUntracked(info.path, file.path, MAX_UNTRACKED_FILE_BYTES, true);
            const patch = part.tooLarge ? `diff --git a/${file.path} b/${file.path}\n[file too large to preview: ${file.sizeBytes} bytes]\n` : part.diff;
            const remaining = MAX_DIFF_CHARS - result.diff.length;
            result.diff += safeSlice(patch, remaining);
            result.truncated = patch.length > remaining;
        }
        if (result.truncated)
            break;
    }
    if (result.truncated)
        result.diff += `\n… (diff truncated at ${MAX_DIFF_CHARS} chars)`;
    return result;
}
async function readFileDiff(info, base, path, force) {
    const missing = { path, status: 'modified', additions: 0, deletions: 0, diff: '', binary: false, truncated: false, missing: true };
    if (info.status !== 'active' || !existsSync(info.path) || activeLinkedSymlinks(info).has(path))
        return missing;
    const git = (args) => runGit(info.path, ['--literal-pathspecs', ...args]);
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
    if (!file)
        return missing;
    const paths = file.oldPath ? [file.oldPath, path] : [path];
    const [stats, patch] = await Promise.all([
        git(['diff', '--numstat', '-z', base, '--', ...paths]),
        trackedPatch(info.path, base, paths, limit),
    ]);
    applyNumstat(files, stats.stdout);
    return { ...file, ...patch, binary: !!file.binary, tooLarge: patch.truncated };
}
const inFlightFileDiffs = new Map();
export async function getLocalAgentWorktreeFileDiff(runId, info, filePath, options = {}) {
    const path = normalizeDiffPath(info.path, filePath);
    const base = info.baselineCommit || info.baseCommit;
    const force = options.force === true;
    const key = JSON.stringify([info.path, base, path, force]);
    let pending = inFlightFileDiffs.get(key);
    if (!pending) {
        pending = readFileDiff(info, base, path, force).finally(() => inFlightFileDiffs.delete(key));
        inFlightFileDiffs.set(key, pending);
    }
    return { runId, ...await pending };
}
async function ensureGitAuthorFlags(repoDir) {
    try {
        const name = (await runGit(repoDir, ['config', 'user.name'])).stdout.trim();
        const email = (await runGit(repoDir, ['config', 'user.email'])).stdout.trim();
        if (name && email)
            return [];
    }
    catch { /* missing author config */ }
    return ['-c', 'user.name=DSH Team Router', '-c', 'user.email=team-router@local'];
}
function normalizeCommitMessage(raw, fallback) {
    const cleaned = (raw ?? '').replace(/\r\n/g, '\n').trim();
    if (!cleaned)
        return fallback;
    return safeSlice(cleaned, MAX_COMMIT_MESSAGE_CHARS).trim() || fallback;
}
export async function mergeLocalAgentWorktree(runId, info, options) {
    if (info.status !== 'active') {
        return { ok: false, filesChanged: 0, message: `Worktree is already ${info.status}.` };
    }
    if (!existsSync(info.path)) {
        return { ok: false, filesChanged: 0, message: 'Worktree directory no longer exists on disk.' };
    }
    const strategy = options?.strategy === 'squash' ? 'squash' : 'merge';
    const defaultMsg = `team-router: local agent changes (${runId})`;
    const commitMessage = normalizeCommitMessage(options?.commitMessage, defaultMsg);
    const hasCustomMessage = Boolean(options?.commitMessage?.trim());
    const diffPreview = await getLocalAgentWorktreeDiff(runId, info, { mode: 'summary' });
    if (!diffPreview.hasChanges) {
        await discardLocalAgentWorktree(info);
        return { ok: true, filesChanged: 0, strategy, message: 'No changes to merge; cleaned up empty worktree.' };
    }
    const authorFlags = await ensureGitAuthorFlags(info.repoRoot);
    // Stage and commit any dirty working tree changes inside the isolated worktree branch,
    // excluding linked shared-directory symlinks so they never leak into Git history.
    const linkedExcludes = gitPathspecWithExcludes(activeLinkedSymlinks(info));
    const dirtyStatus = (await runGit(info.path, ['status', '--porcelain', ...linkedExcludes])).stdout.trim();
    if (dirtyStatus) {
        await runGit(info.path, ['add', '-A', ...linkedExcludes]);
        await runGit(info.path, [
            ...authorFlags,
            'commit',
            '-m', commitMessage,
        ]);
    }
    if (info.baselineCommit && info.baselineCommit !== info.baseCommit) {
        const agentHead = (await runGit(info.path, ['rev-parse', 'HEAD'])).stdout.trim();
        const dir = mkdtempSync(join(tmpdir(), 'team-router-patch-'));
        const filesChanged = diffPreview.files.length;
        try {
            const patch = join(dir, 'agent.patch');
            // Git writes the raw binary-capable patch directly to disk without a text conversion.
            await runGit(info.path, ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--output', patch, info.baselineCommit, agentHead]);
            const dirty = (await runGit(info.repoRoot, ['--no-optional-locks', 'status', '--porcelain', '-uall'])).stdout;
            const args = ['--binary', '--whitespace=nowarn', patch];
            try {
                await runGit(info.repoRoot, ['apply', '--check', ...args]);
                await runGit(info.repoRoot, ['apply', ...args]);
            }
            catch (err) {
                const detail = String(err.stderr ?? '').trim();
                return { ok: false, conflict: true, filesChanged, strategy,
                    message: `Merge stopped because concurrent changes in the main working tree conflict with the agent changes. Worktree "${info.branch}" was preserved.${detail ? ` (${detail})` : ''}` };
            }
            let commit;
            if (!dirty) {
                await runGit(info.repoRoot, ['add', '-A']);
                if ((await runGit(info.repoRoot, ['diff', '--cached', '--name-only'])).stdout) {
                    await runGit(info.repoRoot, [...authorFlags, 'commit', '-m', commitMessage]);
                }
                commit = (await runGit(info.repoRoot, ['rev-parse', 'HEAD'])).stdout.trim();
            }
            await discardLocalAgentWorktree(info);
            return { ok: true, strategy, filesChanged, ...(commit ? { commit } : {}),
                message: `Applied ${filesChanged} changed file(s) from ${info.branch} to the ${dirty ? 'uncommitted working tree' : 'main branch'}.` };
        }
        finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }
    // Merge the temporary branch into the main repository's current HEAD.
    try {
        if (strategy === 'squash') {
            // Guard: refuse squash merge if main checkout already has staged or unstaged edits to tracked files
            // so rollback never clobbers the user's own work.
            const mainDirty = (await runGit(info.repoRoot, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim();
            if (mainDirty) {
                return {
                    ok: false,
                    conflict: true,
                    filesChanged: diffPreview.files.length,
                    strategy,
                    message: `Squash merge stopped because the main working tree has uncommitted tracked changes. Commit or stash them first; worktree "${info.branch}" was preserved.`,
                };
            }
            await runGit(info.repoRoot, ['merge', '--squash', info.branch]);
            const stagedAfterSquash = (await runGit(info.repoRoot, ['diff', '--cached', '--name-only'])).stdout.trim();
            if (stagedAfterSquash) {
                await runGit(info.repoRoot, [
                    ...authorFlags,
                    'commit',
                    '-m', commitMessage,
                ]);
            }
        }
        else if (hasCustomMessage) {
            await runGit(info.repoRoot, [
                ...authorFlags,
                'merge',
                '--no-ff',
                '-m', commitMessage,
                info.branch,
            ]);
        }
        else {
            await runGit(info.repoRoot, [
                ...authorFlags,
                'merge',
                '--no-edit',
                info.branch,
            ]);
        }
    }
    catch (err) {
        // Abort conflicted merge immediately so main working tree stays clean.
        if (strategy === 'squash') {
            try {
                await runGit(info.repoRoot, ['reset', '--merge']);
            }
            catch { /* ignore */ }
        }
        else {
            try {
                await runGit(info.repoRoot, ['merge', '--abort']);
            }
            catch { /* not in merge state */ }
        }
        const errObj = err;
        const combinedOutput = [
            errObj?.message ?? String(err),
            errObj?.stdout ? String(errObj.stdout) : '',
            errObj?.stderr ? String(errObj.stderr) : '',
        ].filter(Boolean).join('\n');
        const conflict = /conflict|CONFLICT|would be overwritten|local changes/i.test(combinedOutput);
        const conflictLine = combinedOutput.split('\n').find(l => /CONFLICT|would be overwritten|local changes/i.test(l))?.trim();
        return {
            ok: false,
            conflict,
            filesChanged: diffPreview.files.length,
            strategy,
            message: conflict
                ? `Merge stopped due to conflicts or dirty files in the main working tree. Worktree "${info.branch}" was preserved.${conflictLine ? ` (${conflictLine})` : ''}`
                : `Merge failed: ${combinedOutput.split('\n')[0]}`,
        };
    }
    let mergeCommit;
    try {
        mergeCommit = (await runGit(info.repoRoot, ['rev-parse', 'HEAD'])).stdout.trim() || undefined;
    }
    catch { /* ignore */ }
    await discardLocalAgentWorktree(info);
    const verb = strategy === 'squash' ? 'Squash-merged' : 'Merged';
    return {
        ok: true,
        filesChanged: diffPreview.files.length,
        strategy,
        ...(mergeCommit ? { commit: mergeCommit } : {}),
        message: `${verb} ${diffPreview.files.length} changed file${diffPreview.files.length === 1 ? '' : 's'} from ${info.branch}.`,
    };
}
const inFlightWorktreeRemovals = new Map();
function withWorktreePathLock(worktreePath, task) {
    const key = resolve(worktreePath);
    const previous = inFlightWorktreeRemovals.get(key);
    const current = (previous ? previous.catch(() => { }) : Promise.resolve()).then(task);
    const tracked = current.finally(() => {
        if (inFlightWorktreeRemovals.get(key) === tracked) {
            inFlightWorktreeRemovals.delete(key);
        }
    });
    inFlightWorktreeRemovals.set(key, tracked);
    return tracked;
}
function unlinkSymlinksInside(dirPath, linkedPaths) {
    if (!existsSync(dirPath))
        return;
    for (const relPath of linkedPaths ?? []) {
        const full = join(dirPath, relPath);
        if (!isWithinRoot(dirPath, full))
            continue;
        try {
            if (lstatSync(full).isSymbolicLink())
                rmSync(full, { force: true });
        }
        catch { /* ignore */ }
    }
    const budget = { entries: 0 };
    const walk = (current, depth) => {
        if (depth > MAX_DIR_SCAN_DEPTH || budget.entries >= MAX_DIR_SCAN_ENTRIES)
            return;
        let entries;
        try {
            entries = readdirSync(current, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            budget.entries++;
            if (budget.entries > MAX_DIR_SCAN_ENTRIES)
                return;
            if (entry.name === '.git')
                continue;
            const full = join(current, entry.name);
            if (entry.isSymbolicLink()) {
                try {
                    rmSync(full, { force: true });
                }
                catch { /* ignore */ }
            }
            else if (entry.isDirectory()) {
                walk(full, depth + 1);
            }
        }
    };
    walk(dirPath, 0);
}
export async function discardLocalAgentWorktree(info) {
    return withWorktreePathLock(info.path, async () => {
        // Unlink any shared directory symlinks first so cleanup never touches target contents.
        for (const relPath of activeLinkedSymlinks(info)) {
            try {
                rmSync(join(info.path, relPath), { force: true });
            }
            catch { /* ignore */ }
        }
        try {
            if (existsSync(info.path)) {
                await runGit(info.repoRoot, ['worktree', 'remove', '--force', info.path]);
            }
            else if (existsSync(info.repoRoot)) {
                await runGit(info.repoRoot, ['worktree', 'prune']);
            }
        }
        catch {
            try {
                rmSync(info.path, { recursive: true, force: true });
            }
            catch { /* ignore */ }
            try {
                await runGit(info.repoRoot, ['worktree', 'prune']);
            }
            catch { /* ignore */ }
        }
        try {
            await runGit(info.repoRoot, ['branch', '-D', info.branch]);
        }
        catch { /* branch already deleted or never created */ }
        // A failed best-effort removal must not be reported as successful to callers
        // that may subsequently remove the only record pointing to this worktree.
        if (existsSync(info.path))
            throw new Error(`Could not remove worktree directory: ${info.path}`);
        const branches = await runGit(info.repoRoot, ['branch', '--list', info.branch]);
        if (branches.stdout.trim())
            throw new Error(`Could not remove worktree branch: ${info.branch}`);
        const worktrees = await runGit(info.repoRoot, ['worktree', 'list', '--porcelain', '-z']);
        if (worktrees.stdout.split('\0\0').some(record => record.split('\0').includes('worktree ' + info.path)))
            throw new Error(`Could not unregister worktree: ${info.path}`);
    });
}
function treeFileStatesEqual(a, b) {
    if (a === 'unreadable' || b === 'unreadable')
        return false;
    if (a === 'missing' || b === 'missing')
        return a === b;
    return a.kind === b.kind && a.content.equals(b.content);
}
function inspectParentChain(root, candidate) {
    const resolvedRoot = resolve(root);
    const parent = dirname(resolve(candidate));
    if (parent === resolvedRoot)
        return 'ok';
    if (!isWithinRoot(resolvedRoot, parent))
        return 'unsafe';
    const ancestor = inspectParentChain(resolvedRoot, parent);
    if (ancestor !== 'ok')
        return ancestor;
    const st = lstatSync(parent, { throwIfNoEntry: false });
    if (!st)
        return 'missing';
    if (st.isSymbolicLink())
        return 'unsafe';
    return st.isDirectory() ? 'ok' : 'missing';
}
function readWorkingTreeEntry(root, relPath) {
    if (!relPath || relPath.includes('\0') || relPath.split('/').some(seg => seg === '..' || seg.toLowerCase() === '.git')) {
        return 'unreadable';
    }
    const full = resolve(root, relPath);
    if (!isWithinRoot(root, full))
        return 'unreadable';
    const parentState = inspectParentChain(root, full);
    if (parentState === 'unsafe')
        return 'unreadable';
    if (parentState === 'missing')
        return 'missing';
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (!st)
        return 'missing';
    try {
        if (st.isSymbolicLink()) {
            return { kind: 'symlink', content: Buffer.from(readlinkSync(full), 'utf8') };
        }
        if (st.isFile()) {
            if (st.size > MAX_ABSORPTION_FILE_BYTES)
                return 'unreadable';
            const fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
            try {
                const buf = Buffer.allocUnsafe(st.size);
                let offset = 0;
                while (offset < st.size) {
                    const read = readSync(fd, buf, offset, st.size - offset, offset);
                    if (read <= 0)
                        break;
                    offset += read;
                }
                return { kind: 'file', content: offset === st.size ? buf : buf.subarray(0, offset) };
            }
            finally {
                closeSync(fd);
            }
        }
        return 'unreadable';
    }
    catch (err) {
        return err.code === 'ENOENT' ? 'missing' : 'unreadable';
    }
}
async function readGitTreeEntry(repoDir, ref, relPath) {
    try {
        const listed = await runGit(repoDir, ['--no-optional-locks', '--literal-pathspecs', 'ls-tree', '-l', '-z', ref, '--', relPath], RECONCILE_GIT_TIMEOUT_MS);
        if (!listed.stdout)
            return 'missing';
        const first = listed.stdout.split('\0')[0];
        if (!first)
            return 'missing';
        const tab = first.indexOf('\t');
        if (tab < 0)
            return 'unreadable';
        const parts = first.slice(0, tab).trim().split(/\s+/);
        const [mode, type, oid, sizeRaw] = parts;
        if (type !== 'blob' || !oid)
            return 'unreadable';
        const size = Number(sizeRaw);
        if (!Number.isFinite(size) || size < 0 || size > MAX_ABSORPTION_FILE_BYTES)
            return 'unreadable';
        const content = await runGitBuffer(repoDir, ['--no-optional-locks', 'cat-file', 'blob', oid], RECONCILE_GIT_TIMEOUT_MS);
        return { kind: mode === '120000' ? 'symlink' : 'file', content };
    }
    catch {
        return 'unreadable';
    }
}
async function resolveBaseBranchRef(repoRoot, baseBranch) {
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
async function areCommitsPatchEquivalent(cwd, upstreamRef, headRef, limitRef) {
    try {
        const args = limitRef
            ? ['--no-optional-locks', 'cherry', upstreamRef, headRef, limitRef]
            : ['--no-optional-locks', 'cherry', upstreamRef, headRef];
        const out = (await runGit(cwd, args, RECONCILE_GIT_TIMEOUT_MS)).stdout;
        const lines = out.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        return lines.length > 0 && !lines.some(line => line.startsWith('+ '));
    }
    catch {
        return false;
    }
}
function summarizeDiffFiles(files) {
    let additions = 0;
    let deletions = 0;
    for (const file of files) {
        additions += file.additions;
        deletions += file.deletions;
    }
    return { changedFilesCount: files.length, additions, deletions };
}
async function collectChangedFilesAgainst(worktreePath, baseRef, excludedSymlinks) {
    const [names, stats, others] = await Promise.all([
        runGit(worktreePath, ['--no-optional-locks', 'diff', '--name-status', '-z', baseRef], RECONCILE_GIT_TIMEOUT_MS),
        runGit(worktreePath, ['--no-optional-locks', 'diff', '--numstat', '-z', baseRef], RECONCILE_GIT_TIMEOUT_MS),
        runGit(worktreePath, ['--no-optional-locks', 'ls-files', '--others', '--exclude-standard', '-z'], RECONCILE_GIT_TIMEOUT_MS),
    ]);
    const files = trackedChanges(names.stdout);
    applyNumstat(files, stats.stdout);
    for (const rel of others.stdout.split('\0')) {
        if (!rel || excludedSymlinks.has(rel))
            continue;
        const { file, missing } = inspectUntracked(worktreePath, rel, MAX_UNTRACKED_FILE_BYTES, false);
        if (!missing)
            files.set(rel, file);
    }
    for (const rel of excludedSymlinks)
        files.delete(rel);
    return [...files.values()];
}
export async function reconcileLocalAgentWorktree(info) {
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
        }
        catch {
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
            if (await areCommitsPatchEquivalent(info.repoRoot, baseBranchRef, branchRef, baseRef)) {
                return {
                    state: 'missing',
                    hasChanges: false,
                    branchMerged: true,
                    branchExists: true,
                    hasUnmergedCommits: false,
                    detail: 'Worktree directory is missing; branch commits are patch-equivalent in base branch',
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
    let files;
    try {
        files = await collectChangedFilesAgainst(info.path, baseRef, linked);
    }
    catch (err) {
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
    }
    catch { /* fall through to content comparison */ }
    // External git apply / file-copy absorption & divergence check (handles committed and uncommitted edits).
    const targetPaths = new Set();
    for (const file of files) {
        targetPaths.add(file.path);
        if (file.oldPath)
            targetPaths.add(file.oldPath);
    }
    if (targetPaths.size > MAX_ABSORPTION_CHECK_FILES) {
        return { state: 'pending_changes', hasChanges: true, ...summary };
    }
    let mainCurrentBranch = '';
    try {
        mainCurrentBranch = (await runGit(info.repoRoot, ['--no-optional-locks', 'rev-parse', '--abbrev-ref', 'HEAD'], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim();
    }
    catch { /* ignore */ }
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
        if (absorbed)
            continue;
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
export function computeDirectorySizeBytes(dirPath) {
    let total = 0;
    let entriesSeen = 0;
    const walk = (current, depth) => {
        if (depth > MAX_DIR_SCAN_DEPTH || entriesSeen >= MAX_DIR_SCAN_ENTRIES)
            return;
        let entries;
        try {
            entries = readdirSync(current, { withFileTypes: true });
        }
        catch {
            return;
        }
        for (const entry of entries) {
            entriesSeen++;
            if (entriesSeen > MAX_DIR_SCAN_ENTRIES)
                return;
            if (entry.isSymbolicLink())
                continue;
            const full = join(current, entry.name);
            if (entry.isDirectory()) {
                walk(full, depth + 1);
            }
            else if (entry.isFile()) {
                try {
                    total += lstatSync(full).size;
                }
                catch { /* ignore disappearing entry */ }
            }
        }
    };
    walk(dirPath, 0);
    return total;
}
async function resolveWorktreeGitPointer(dirPath) {
    const dotGit = join(dirPath, '.git');
    const st = lstatSync(dotGit, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > 64 * 1024)
        return undefined;
    let content;
    try {
        content = readFileSync(dotGit, 'utf8');
    }
    catch {
        return undefined;
    }
    const match = /^gitdir:\s*(.+)$/m.exec(content);
    if (!match?.[1])
        return undefined;
    const gitDir = resolve(dirPath, match[1].trim());
    if (!existsSync(gitDir))
        return undefined;
    let branch;
    try {
        const head = readFileSync(join(gitDir, 'HEAD'), 'utf8').trim();
        if (head.startsWith('ref: refs/heads/')) {
            const candidate = head.slice('ref: refs/heads/'.length).trim();
            if (candidate.startsWith(WORKTREE_BRANCH_PREFIX)) {
                branch = candidate;
            }
        }
    }
    catch { /* detached or unreadable HEAD */ }
    let commonDir = gitDir;
    const commonDirFile = join(gitDir, 'commondir');
    try {
        if (lstatSync(commonDirFile).isFile()) {
            commonDir = resolve(gitDir, readFileSync(commonDirFile, 'utf8').trim());
        }
    }
    catch { /* use gitDir */ }
    let repoRoot;
    const candidateRoot = basename(commonDir) === '.git' ? dirname(commonDir) : undefined;
    if (candidateRoot && existsSync(candidateRoot)) {
        try {
            const top = (await runGit(candidateRoot, ['--no-optional-locks', 'rev-parse', '--show-toplevel'], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim();
            if (top)
                repoRoot = top;
        }
        catch { /* invalid repo root */ }
    }
    return { ...(repoRoot ? { repoRoot } : {}), ...(branch ? { branch } : {}) };
}
function findLinkedRepoSymlinks(dirPath, repoRoot) {
    const result = new Set();
    let realRepo;
    try {
        realRepo = realpathSync(repoRoot);
    }
    catch {
        return result;
    }
    const entries = (() => {
        try {
            return readdirSync(dirPath, { withFileTypes: true });
        }
        catch {
            return [];
        }
    })();
    for (const entry of entries) {
        if (!entry.isSymbolicLink() || entry.name === '.git')
            continue;
        try {
            const target = realpathSync(join(dirPath, entry.name));
            if (isWithinRoot(realRepo, target))
                result.add(entry.name);
        }
        catch { /* ignore dangling symlink */ }
    }
    return result;
}
async function inspectOrphanWorktree(dirPath) {
    const pointer = await resolveWorktreeGitPointer(dirPath);
    if (!pointer) {
        try {
            if (readdirSync(dirPath).length === 0) {
                return { classification: 'orphan_clean', hasChanges: false, detail: 'Empty orphan directory' };
            }
        }
        catch { /* fall through */ }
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
        let baseBranch;
        try {
            baseBranch = (await runGit(repoRoot, ['--no-optional-locks', 'rev-parse', '--abbrev-ref', 'HEAD'], RECONCILE_GIT_TIMEOUT_MS)).stdout.trim() || 'HEAD';
        }
        catch {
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
        }
        catch { /* keep default counts */ }
        return {
            ...meta,
            baseBranch,
            classification: 'orphan_dirty',
            hasChanges: true,
            ...summary,
            detail: 'Orphan branch has unmerged commits',
        };
    }
    catch (err) {
        return {
            ...meta,
            classification: 'orphan_dirty',
            hasChanges: true,
            detail: `Could not inspect orphan worktree: ${err instanceof Error ? err.message : String(err)}`,
        };
    }
}
function runMatchPriority(run) {
    if (isLocalAgentRunLive(run.phase))
        return 3;
    if (run.worktree?.status === 'active')
        return 2;
    if (run.worktree?.status === 'handed_off')
        return 1;
    return 0;
}
function preferRun(current, candidate) {
    if (!current)
        return candidate;
    const pDiff = runMatchPriority(candidate) - runMatchPriority(current);
    if (pDiff !== 0)
        return pDiff > 0 ? candidate : current;
    return (candidate.finishedAt ?? candidate.updatedAt) > (current.finishedAt ?? current.updatedAt) ? candidate : current;
}
const CLASSIFICATION_ORDER = {
    live: 0,
    pending_changes: 1,
    diverged: 2,
    orphan_dirty: 3,
    missing: 4,
    merged_external: 5,
    empty: 6,
    orphan_clean: 7,
};
export async function scanWorktreeStorage(options) {
    const baseDir = options.baseDir ? resolve(options.baseDir) : '';
    const scannedAt = Date.now();
    const byPath = new Map();
    const byDirName = new Map();
    for (const run of options.runs) {
        if (!run.worktree?.path)
            continue;
        const resolvedPath = resolve(run.worktree.path);
        const dirName = basename(resolvedPath);
        byPath.set(resolvedPath, preferRun(byPath.get(resolvedPath), run));
        if (dirName) {
            byDirName.set(dirName, preferRun(byDirName.get(dirName), run));
        }
    }
    const items = [];
    const seenPaths = new Set();
    const usedIds = new Set();
    if (baseDir && existsSync(baseDir)) {
        let entries = [];
        try {
            entries = readdirSync(baseDir, { withFileTypes: true, encoding: 'utf8' });
        }
        catch { /* unreadable baseDir */ }
        for (const entry of entries) {
            if (entry.isSymbolicLink() || !entry.isDirectory())
                continue;
            const dirName = entry.name;
            const dirPath = join(baseDir, dirName);
            const resolvedPath = resolve(dirPath);
            seenPaths.add(resolvedPath);
            usedIds.add(dirName);
            const sizeBytes = computeDirectorySizeBytes(dirPath);
            let dirMtime = scannedAt;
            try {
                dirMtime = Math.round(lstatSync(dirPath).mtimeMs);
            }
            catch { /* ignore */ }
            const run = byPath.get(resolvedPath) ?? byDirName.get(dirName);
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
                }
                else if (wt.status === 'merged' || wt.status === 'discarded') {
                    items.push({
                        ...baseItem,
                        classification: 'empty',
                        safeToAutoClean: true,
                        hasChanges: false,
                        detail: `Lingering directory for ${wt.status} worktree`,
                    });
                }
                else {
                    const rec = await reconcileLocalAgentWorktree({ ...wt, path: dirPath });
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
            }
            else {
                const orphan = await inspectOrphanWorktree(dirPath);
                items.push({
                    id: dirName,
                    dirName,
                    path: dirPath,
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
        if (!wt || wt.status !== 'active' || isLocalAgentRunLive(run.phase))
            continue;
        const resolvedPath = resolve(wt.path);
        if (seenPaths.has(resolvedPath) || existsSync(resolvedPath))
            continue;
        seenPaths.add(resolvedPath);
        const rec = await reconcileLocalAgentWorktree(wt);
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
            safeToAutoClean: rec.branchMerged === true || rec.branchExists !== true || rec.hasUnmergedCommits !== true,
            hasChanges: rec.hasChanges,
            sizeBytes: 0,
            updatedAt: run.finishedAt ?? run.updatedAt,
            ...(rec.detail ? { detail: rec.detail } : {}),
        });
    }
    items.sort((a, b) => {
        const orderDiff = CLASSIFICATION_ORDER[a.classification] - CLASSIFICATION_ORDER[b.classification];
        if (orderDiff !== 0)
            return orderDiff;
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
        }
        else if (item.classification === 'orphan_clean' || item.classification === 'orphan_dirty') {
            orphanCount++;
        }
        else if (item.classification === 'live') {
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
function isStrictPhysicalChild(baseDir, targetPath) {
    if (!baseDir)
        return false;
    const resolvedBase = resolve(baseDir);
    const resolvedTarget = resolve(targetPath);
    if (resolvedTarget === resolvedBase || !resolvedTarget.startsWith(`${resolvedBase}${sep}`)) {
        return false;
    }
    const st = lstatSync(resolvedTarget, { throwIfNoEntry: false });
    if (st?.isSymbolicLink())
        return false;
    if (!existsSync(resolvedBase))
        return false;
    try {
        return isWithinRoot(realpathSync(resolvedBase), realpathSync(dirname(resolvedTarget)));
    }
    catch {
        return false;
    }
}
export async function cleanupWorktreeEntry(entry, baseDir) {
    return withWorktreePathLock(entry.path, async () => {
        const resolvedTarget = resolve(entry.path);
        const insideBase = isStrictPhysicalChild(baseDir, resolvedTarget);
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
                }
                catch {
                    if (insideBase) {
                        try {
                            rmSync(resolvedTarget, { recursive: true, force: true });
                        }
                        catch { /* verified below */ }
                    }
                }
            }
            try {
                await runGit(entry.repoRoot, ['worktree', 'prune']);
            }
            catch { /* ignore prune failure */ }
            if (entry.branch && entry.branch.startsWith(WORKTREE_BRANCH_PREFIX)) {
                try {
                    await runGit(entry.repoRoot, ['branch', '-D', entry.branch]);
                }
                catch { /* branch already deleted */ }
            }
        }
        else if (existsSync(resolvedTarget)) {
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
export async function cleanupWorktrees(options) {
    const readRuns = () => (typeof options.runs === 'function' ? options.runs() : options.runs);
    const initialRuns = readRuns();
    const linkedByRunId = new Map();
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
    const cleaned = [];
    const skipped = [];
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
                await cleanupWorktreeEntry({
                    path: item.path,
                    branch: item.branch,
                    repoRoot: item.repoRoot,
                    linkedPaths: item.runId ? linkedByRunId.get(item.runId) : undefined,
                }, options.baseDir);
                cleaned.push(item.id);
                freedBytes += item.sizeBytes;
                options.onItemCleaned?.(item);
            }
            catch (err) {
                skipped.push({ id: item.id, reason: err instanceof Error ? err.message : String(err) });
            }
        }
    }
    else {
        const byId = new Map(initial.items.map(item => [item.id, item]));
        const seenIds = new Set();
        for (const rawId of options.ids ?? []) {
            if (seenIds.has(rawId))
                continue;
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
                await cleanupWorktreeEntry({
                    path: item.path,
                    branch: item.branch,
                    repoRoot: item.repoRoot,
                    linkedPaths: item.runId ? linkedByRunId.get(item.runId) : undefined,
                }, options.baseDir);
                cleaned.push(item.id);
                freedBytes += item.sizeBytes;
                options.onItemCleaned?.(item);
            }
            catch (err) {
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
//# sourceMappingURL=local-agent-worktree.js.map