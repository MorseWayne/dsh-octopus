import { execFile, spawn } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { PreparationRefused } from "../../core/dispatch-receipt.js";
import { safeSlice, } from "../../core/local-agent-runs.js";
import { normalizeWorktreeRelativePath } from "../../core/local-agents.js";
const execFileAsync = promisify(execFile);
const MAX_DIFF_CHARS = 180_000;
const MAX_UNTRACKED_FILE_BYTES = 128 * 1024;
const GIT_TIMEOUT_MS = 20_000;
const SETUP_COMMAND_TIMEOUT_MS = 120_000;
const MAX_WORKTREEINCLUDE_BYTES = 256 * 1024;
const MAX_WORKTREEINCLUDE_ENTRIES = 1_000;
const MAX_COPY_TOTAL_BYTES = 256 * 1024 * 1024; // 256 MiB per worktree
const MAX_COPY_TOTAL_ENTRIES = 10_000;
const MAX_COMMIT_MESSAGE_CHARS = 500;
async function runGit(cwd, args) {
    const result = await execFileAsync('git', args, {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
    });
    return {
        stdout: String(result.stdout ?? ''),
        stderr: String(result.stderr ?? ''),
    };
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
        if (!existsSync(src) || existsSync(dst))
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
        if (!existsSync(src) || existsSync(dst))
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
    const setup = await prepareWorktreeEnvironment(repoRoot, worktreePath, branch, options);
    return {
        path: worktreePath,
        branch,
        baseBranch: baseBranch || 'HEAD',
        baseCommit,
        repoRoot,
        status: 'active',
        ...(setup ? { setup } : {}),
    };
}
function buildUntrackedDiff(worktreePath, relPath) {
    const fullPath = join(worktreePath, relPath);
    try {
        const stat = statSync(fullPath);
        if (!stat.isFile())
            return { additions: 0, patch: '' };
        if (stat.size > MAX_UNTRACKED_FILE_BYTES) {
            return {
                additions: 0,
                patch: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1 @@\n+[file too large to preview: ${stat.size} bytes]\n`,
            };
        }
        const buf = readFileSync(fullPath);
        if (buf.includes(0)) {
            return {
                additions: 0,
                patch: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\nBinary file ${relPath} added (${buf.length} bytes)\n`,
            };
        }
        const text = buf.toString('utf8').replace(/\r\n/g, '\n');
        const lines = text.length === 0 ? [] : (text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n'));
        const header = `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n`;
        const body = lines.map(line => `+${line}`).join('\n');
        return {
            additions: lines.length,
            patch: `${header}${body}${lines.length > 0 ? '\n' : ''}`,
        };
    }
    catch {
        return { additions: 0, patch: '' };
    }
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
export async function getLocalAgentWorktreeDiff(runId, info) {
    if (info.status !== 'active' || !existsSync(info.path)) {
        return {
            runId,
            worktree: { ...info },
            files: [],
            diff: '',
            truncated: false,
            hasChanges: false,
        };
    }
    const linkedSymlinks = activeLinkedSymlinks(info);
    const fileMap = new Map();
    // 1) Tracked changes (committed on the worktree branch + staged/unstaged in worktree) vs baseCommit.
    const [nameStatusRes, numstatRes, trackedDiffRes, untrackedRes] = await Promise.all([
        runGit(info.path, ['diff', '--name-status', info.baseCommit]),
        runGit(info.path, ['diff', '--numstat', info.baseCommit]),
        runGit(info.path, ['diff', info.baseCommit]),
        runGit(info.path, ['ls-files', '--others', '--exclude-standard']),
    ]);
    const statusByPath = new Map();
    for (const line of nameStatusRes.stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed)
            continue;
        const parts = trimmed.split('\t');
        const code = parts[0] ?? 'M';
        const filePath = parts[parts.length - 1];
        if (filePath)
            statusByPath.set(filePath, parseNameStatusCode(code));
    }
    for (const line of numstatRes.stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed)
            continue;
        const parts = trimmed.split('\t');
        if (parts.length < 3)
            continue;
        const additions = parts[0] === '-' ? 0 : (Number.parseInt(parts[0] ?? '0', 10) || 0);
        const deletions = parts[1] === '-' ? 0 : (Number.parseInt(parts[1] ?? '0', 10) || 0);
        const filePath = parts.slice(2).join('\t');
        if (!filePath)
            continue;
        fileMap.set(filePath, {
            path: filePath,
            status: statusByPath.get(filePath) ?? 'modified',
            additions,
            deletions,
        });
    }
    const patchChunks = [];
    if (trackedDiffRes.stdout.trim()) {
        patchChunks.push(trackedDiffRes.stdout);
    }
    // 2) Untracked files created inside the worktree (skip linked shared directory symlinks).
    for (const line of untrackedRes.stdout.split('\n')) {
        const relPath = line.trim();
        if (!relPath || linkedSymlinks.has(relPath))
            continue;
        const { additions, patch } = buildUntrackedDiff(info.path, relPath);
        fileMap.set(relPath, {
            path: relPath,
            status: 'untracked',
            additions,
            deletions: 0,
        });
        if (patch)
            patchChunks.push(patch);
    }
    const combinedDiff = patchChunks.join(patchChunks.length > 1 ? '\n' : '');
    const truncated = combinedDiff.length > MAX_DIFF_CHARS;
    const diff = truncated
        ? `${safeSlice(combinedDiff, MAX_DIFF_CHARS)}\n… (diff truncated at ${MAX_DIFF_CHARS} chars)`
        : combinedDiff;
    const files = [...fileMap.values()].sort((a, b) => a.path.localeCompare(b.path));
    return {
        runId,
        worktree: { ...info },
        files,
        diff,
        truncated,
        hasChanges: files.length > 0,
    };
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
    const diffPreview = await getLocalAgentWorktreeDiff(runId, info);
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
export async function discardLocalAgentWorktree(info) {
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
}
//# sourceMappingURL=local-agent-worktree.js.map