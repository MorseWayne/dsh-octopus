/**
 * Pure, browser-safe unified diff parser and line-anchored review annotation
 * prompt builder (used by both the right-sidebar UI and unit tests).
 */
const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;
const DIFF_GIT_RE = /^diff --git a\/(.+?)\s+b\/(.+)$/;
function stripQuotedPath(raw) {
    const trimmed = raw.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
        return trimmed.slice(1, -1);
    }
    return trimmed;
}
export function parseUnifiedDiff(diffText, filePath) {
    if (!diffText.trim())
        return [];
    const rawLines = diffText.replace(/\r\n/g, '\n').split('\n');
    // Drop a single trailing empty line produced by a final newline.
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
        rawLines.pop();
    }
    const files = [];
    let current = null;
    let oldCursor = 0;
    let newCursor = 0;
    let inHunk = false;
    let lineIndex = 0;
    const ensureFile = (path) => {
        const file = { path: filePath ?? path, lines: [] };
        files.push(file);
        current = file;
        inHunk = false;
        oldCursor = 0;
        newCursor = 0;
        return file;
    };
    for (const line of rawLines) {
        const index = lineIndex++;
        const idx = filePath ? `${filePath}:${index}` : index;
        const diffMatch = DIFF_GIT_RE.exec(line);
        if (diffMatch) {
            const nextPath = stripQuotedPath(diffMatch[2] || diffMatch[1] || 'unknown');
            const file = ensureFile(nextPath);
            file.lines.push({
                id: `d-${idx}`,
                file: file.path,
                kind: 'meta',
                text: line,
                annotatable: false,
            });
            continue;
        }
        if (!current) {
            current = ensureFile('diff');
        }
        if (!inHunk && line.startsWith('+++ ')) {
            const target = stripQuotedPath(line.slice(4));
            if (!filePath && target && target !== '/dev/null') {
                current.path = target.startsWith('b/') ? target.slice(2) : target;
            }
            current.lines.push({
                id: `d-${idx}`,
                file: current.path,
                kind: 'meta',
                text: line,
                annotatable: false,
            });
            continue;
        }
        if ((!inHunk && line.startsWith('--- '))
            || line.startsWith('index ')
            || line.startsWith('new file mode ')
            || line.startsWith('deleted file mode ')
            || line.startsWith('old mode ')
            || line.startsWith('new mode ')
            || line.startsWith('similarity index ')
            || line.startsWith('rename from ')
            || line.startsWith('rename to ')
            || line.startsWith('Binary files ')
            || line.startsWith('Binary file ')) {
            current.lines.push({
                id: `d-${idx}`,
                file: current.path,
                kind: 'meta',
                text: line,
                annotatable: false,
            });
            continue;
        }
        const hunkMatch = HUNK_HEADER_RE.exec(line);
        if (hunkMatch) {
            oldCursor = Number.parseInt(hunkMatch[1], 10) || 1;
            newCursor = Number.parseInt(hunkMatch[2], 10) || 1;
            inHunk = true;
            current.lines.push({
                id: `d-${idx}`,
                file: current.path,
                kind: 'hunk',
                text: line,
                annotatable: false,
            });
            continue;
        }
        if (line.startsWith('\\ No newline at end of file')) {
            current.lines.push({
                id: `d-${idx}`,
                file: current.path,
                kind: 'meta',
                text: line,
                annotatable: false,
            });
            continue;
        }
        if (inHunk && line.startsWith('+')) {
            const assigned = newCursor++;
            current.lines.push({
                id: `d-${idx}`,
                file: current.path,
                kind: 'add',
                text: line,
                newLine: assigned,
                annotatable: true,
            });
            continue;
        }
        if (inHunk && line.startsWith('-')) {
            const assigned = oldCursor++;
            current.lines.push({
                id: `d-${idx}`,
                file: current.path,
                kind: 'del',
                text: line,
                oldLine: assigned,
                annotatable: true,
            });
            continue;
        }
        if (inHunk) {
            const assignedOld = oldCursor++;
            const assignedNew = newCursor++;
            current.lines.push({
                id: `d-${idx}`,
                file: current.path,
                kind: 'ctx',
                text: line,
                oldLine: assignedOld,
                newLine: assignedNew,
                annotatable: true,
            });
            continue;
        }
        current.lines.push({
            id: `d-${idx}`,
            file: current.path,
            kind: 'meta',
            text: line,
            annotatable: false,
        });
    }
    return files;
}
export function formatDiffAnnotationsPrompt(annotations, worktreeBranch) {
    const valid = annotations.filter(item => item.note.trim().length > 0);
    if (valid.length === 0)
        return '';
    const grouped = new Map();
    for (const item of valid) {
        const list = grouped.get(item.file) ?? [];
        list.push(item);
        grouped.set(item.file, list);
    }
    const lines = [
        `Please revise the current changes${worktreeBranch ? ` on worktree branch \`${worktreeBranch}\`` : ''} to address these line-anchored review notes in one pass:`,
        '',
    ];
    let idx = 1;
    for (const [file, items] of grouped) {
        lines.push(`### \`${file}\``);
        for (const item of items) {
            const loc = item.line !== undefined
                ? `${item.side === 'old' ? 'old line' : 'line'} ${item.line}`
                : 'diff line';
            const snippet = item.code.trim();
            lines.push(`${idx}. **${loc}**${snippet ? ` (\`${snippet.replace(/`/g, '\'').slice(0, 140)}\`)` : ''}: ${item.note.trim()}`);
            idx += 1;
        }
        lines.push('');
    }
    lines.push('After making the edits, run any relevant checks/tests for the touched areas and summarize what you changed for each note.');
    return lines.join('\n');
}
export function buildConflictResolutionPrompt(branch, baseBranch, errorDetail) {
    const target = baseBranch && baseBranch !== 'HEAD' ? baseBranch : 'the base branch';
    const parts = [
        `Merging this isolated worktree branch (\`${branch}\`) into \`${target}\` stopped due to merge conflicts.`,
        ...(errorDetail ? [`Conflict detail: ${errorDetail}`] : []),
        '',
        'Please resolve the conflicts cleanly inside this worktree:',
        `1. Inspect the latest \`${target}\` branch and merge \`${target}\` into the current worktree branch (\`${branch}\`).`,
        '2. Resolve every conflict carefully without dropping intended changes from either side.',
        '3. Run relevant checks/tests to verify the merged result builds and passes.',
        '4. Commit the resolved state on this worktree branch (do NOT push to remotes or modify files outside this worktree) and report a brief summary so I can merge it cleanly.',
    ];
    return parts.join('\n');
}
export function buildHandoffPrompt(input) {
    const MAX_SUMMARY_CHARS = 6_000;
    const rawSummary = (input.sourceResponse ?? '').trim();
    const clippedSummary = rawSummary.length > MAX_SUMMARY_CHARS
        ? `${rawSummary.slice(0, MAX_SUMMARY_CHARS).trimEnd()}\n… (truncated from previous session)`
        : rawSummary;
    const lines = [
        `You are taking over a task handed off from ${input.sourceAgentLabel}${input.sourceModel ? ` (${input.sourceModel})` : ''}.`,
        `- **Original task:** ${input.description}`,
        `- **Category:** \`${input.category}\``,
        ...(input.worktreeBranch ? [`- **Shared isolated worktree branch:** \`${input.worktreeBranch}\` (existing edits from the previous agent are already in this working directory).`] : []),
        '',
    ];
    if (clippedSummary) {
        lines.push('### Previous Agent Summary / Findings');
        lines.push(clippedSummary);
        lines.push('');
    }
    if (input.extraInstructions?.trim()) {
        lines.push('### Next Steps / User Instructions');
        lines.push(input.extraInstructions.trim());
        lines.push('');
    }
    else {
        lines.push('Continue from the previous agent’s state, verify any relevant files or changes, and complete the remaining work.');
    }
    return lines.join('\n');
}
//# sourceMappingURL=diff-annotations.js.map