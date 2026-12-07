import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { PreparationRefused } from "../../core/dispatch-receipt.js";
import { safeSlice, } from "../../core/local-agent-runs.js";
const execFileAsync = promisify(execFile);
const MAX_DIFF_CHARS = 180_000;
const MAX_UNTRACKED_FILE_BYTES = 128 * 1024;
const GIT_TIMEOUT_MS = 20_000;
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
function sanitizeWorktreeId(runId) {
    const cleaned = runId.replace(/[^a-zA-Z0-9._-]/g, '-');
    return cleaned || `run-${Date.now()}`;
}
export async function createLocalAgentWorktree(cwd, runId, worktreeBaseDir) {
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
    const rootDir = resolve(worktreeBaseDir ?? join(tmpdir(), 'dsh-team-router-worktrees'));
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
    return {
        path: worktreePath,
        branch,
        baseBranch: baseBranch || 'HEAD',
        baseCommit,
        repoRoot,
        status: 'active',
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
    // 2) Untracked files created inside the worktree.
    for (const line of untrackedRes.stdout.split('\n')) {
        const relPath = line.trim();
        if (!relPath)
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
export async function mergeLocalAgentWorktree(runId, info) {
    if (info.status !== 'active') {
        return { ok: false, filesChanged: 0, message: `Worktree is already ${info.status}.` };
    }
    if (!existsSync(info.path)) {
        return { ok: false, filesChanged: 0, message: 'Worktree directory no longer exists on disk.' };
    }
    const diffPreview = await getLocalAgentWorktreeDiff(runId, info);
    if (!diffPreview.hasChanges) {
        await discardLocalAgentWorktree(info);
        return { ok: true, filesChanged: 0, message: 'No changes to merge; cleaned up empty worktree.' };
    }
    const authorFlags = await ensureGitAuthorFlags(info.repoRoot);
    // Stage and commit any dirty working tree changes inside the isolated worktree branch.
    const dirtyStatus = (await runGit(info.path, ['status', '--porcelain'])).stdout.trim();
    if (dirtyStatus) {
        await runGit(info.path, ['add', '-A']);
        await runGit(info.path, [
            ...authorFlags,
            'commit',
            '-m', `team-router: local agent changes (${runId})`,
        ]);
    }
    // Merge the temporary branch into the main repository's current HEAD.
    try {
        await runGit(info.repoRoot, [
            ...authorFlags,
            'merge',
            '--no-edit',
            info.branch,
        ]);
    }
    catch (err) {
        // Abort conflicted merge immediately so main working tree stays clean.
        try {
            await runGit(info.repoRoot, ['merge', '--abort']);
        }
        catch { /* not in merge state */ }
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
    return {
        ok: true,
        filesChanged: diffPreview.files.length,
        ...(mergeCommit ? { commit: mergeCommit } : {}),
        message: `Merged ${diffPreview.files.length} changed file${diffPreview.files.length === 1 ? '' : 's'} from ${info.branch}.`,
    };
}
export async function discardLocalAgentWorktree(info) {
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