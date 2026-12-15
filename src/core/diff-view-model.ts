/**
 * Pure, browser-safe view model builders for the VS Code-grade worktree diff reviewer:
 * - Generated / build-artifact file classification
 * - Raw git header suppression (no `diff --git`, `index`, `---`, `+++` lines in code panes)
 * - Word/token-level inline diff pairing (LCS with prefix/suffix trimming & guardrail)
 * - Split (side-by-side) and Unified row alignment
 * - Nested collapsible directory tree builder with single-child folder compaction
 */

import type { ParsedDiffFile, ParsedDiffLine } from './diff-annotations.ts';
import { detectDiffLanguage, type DiffLanguage, type SyntaxToken, type SyntaxTokenKind } from './diff-syntax.ts';
import type { LocalAgentDiffFile } from './local-agent-runs.ts';

export interface InlineDiffSpan {
  text: string;
  changed: boolean;
}

export interface StyledDiffSegment {
  text: string;
  syntax: SyntaxTokenKind;
  changed: boolean;
}

export interface DiffRenderLine {
  raw: ParsedDiffLine;
  kind: 'add' | 'del' | 'ctx';
  content: string;
  oldLine?: number | undefined;
  newLine?: number | undefined;
  side: 'old' | 'new';
  anchorLine?: number | undefined;
  whitespaceOnly?: boolean | undefined;
  inlineSpans?: readonly InlineDiffSpan[] | undefined;
}

export type UnifiedDiffRow =
  | {
      kind: 'hunk';
      id: string;
      header: string;
      rangeText: string;
      contextText: string;
      hunkIndex: number;
    }
  | {
      kind: 'line';
      id: string;
      line: DiffRenderLine;
    }
  | {
      kind: 'notice';
      id: string;
      text: string;
    };

export type SplitDiffRow =
  | {
      kind: 'hunk';
      id: string;
      header: string;
      rangeText: string;
      contextText: string;
      hunkIndex: number;
    }
  | {
      kind: 'pair';
      id: string;
      left: DiffRenderLine | null;
      right: DiffRenderLine | null;
      modified: boolean;
    }
  | {
      kind: 'notice';
      id: string;
      text: string;
    };

export interface DiffFileViewModel {
  meta: LocalAgentDiffFile;
  path: string;
  directory: string;
  filename: string;
  language: DiffLanguage;
  generated: boolean;
  isBinary: boolean;
  binaryText?: string | undefined;
  renamedFrom?: string | undefined;
  hunkCount: number;
  hasHunks: boolean;
  unifiedRows: UnifiedDiffRow[];
  splitRows: SplitDiffRow[];
}

export interface DiffTreeDirNode {
  kind: 'dir';
  path: string;
  name: string;
  children: DiffTreeNode[];
  fileCount: number;
  additions: number;
  deletions: number;
}

export interface DiffTreeFileNode {
  kind: 'file';
  path: string;
  name: string;
  file: LocalAgentDiffFile;
}

export type DiffTreeNode = DiffTreeDirNode | DiffTreeFileNode;

const GENERATED_DIRS = new Set([
  'lib',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  'node_modules',
  'vendor',
]);

const GENERATED_FILENAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'poetry.lock',
  'gemfile.lock',
  'composer.lock',
  'uv.lock',
  'podfile.lock',
]);

const GENERATED_SUFFIXES = [
  '.map',
  '.min.js',
  '.min.mjs',
  '.min.cjs',
  '.min.css',
  '.d.ts',
  '.d.mts',
  '.d.cts',
  '.tsbuildinfo',
];

const RAW_GIT_HEADER_PREFIXES = [
  'diff --git ',
  'index ',
  '--- ',
  '+++ ',
  'new file mode ',
  'deleted file mode ',
  'old mode ',
  'new mode ',
  'similarity index ',
  'dissimilarity index ',
  'rename from ',
  'rename to ',
  'copy from ',
  'copy to ',
];

const HUNK_SPLIT_RE = /^(@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@)\s*(.*)$/;
const INLINE_TOKEN_RE = /[\p{L}\p{N}_]+|\s+|[^\p{L}\p{N}_\s]/gu;
const MAX_INLINE_CHARS = 2000;
const MAX_LCS_CELLS = 60_000;

export function isGeneratedDiffPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '');
  const segments = normalized.split('/');
  const filename = (segments[segments.length - 1] ?? '').toLowerCase();
  if (GENERATED_FILENAMES.has(filename)) return true;
  for (const suffix of GENERATED_SUFFIXES) {
    if (filename.endsWith(suffix)) return true;
  }
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (GENERATED_DIRS.has(segments[i]!.toLowerCase())) return true;
  }
  return false;
}

export function partitionDiffFiles(
  files: readonly LocalAgentDiffFile[],
  hideGenerated: boolean,
): { visible: LocalAgentDiffFile[]; hiddenGeneratedCount: number; generatedCount: number } {
  let generatedCount = 0;
  const nonGenerated: LocalAgentDiffFile[] = [];
  for (const file of files) {
    if (file.generated ?? isGeneratedDiffPath(file.path)) {
      generatedCount += 1;
    } else {
      nonGenerated.push(file);
    }
  }
  if (!hideGenerated) {
    return { visible: [...files], hiddenGeneratedCount: 0, generatedCount };
  }
  return {
    visible: nonGenerated,
    hiddenGeneratedCount: generatedCount,
    generatedCount,
  };
}

export function filterDiffFiles(files: readonly LocalAgentDiffFile[], query: string, viewed?: ReadonlySet<string>): LocalAgentDiffFile[] {
  const term = query.trim().toLocaleLowerCase();
  return files.filter(file => !viewed?.has(file.path) && file.path.toLocaleLowerCase().includes(term));
}

export function isRawGitHeaderLine(line: ParsedDiffLine): boolean {
  if (line.kind !== 'meta') return false;
  return RAW_GIT_HEADER_PREFIXES.some((prefix) => line.text.startsWith(prefix));
}

export function parseHunkHeader(text: string): { rangeText: string; contextText: string } {
  const match = HUNK_SPLIT_RE.exec(text);
  if (!match) return { rangeText: text, contextText: '' };
  return { rangeText: match[1]!, contextText: match[2]?.trim() ?? '' };
}

export function splitDiffPath(filePath: string): { directory: string; filename: string } {
  const normalized = filePath.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  if (slash < 0) return { directory: '', filename: normalized };
  return { directory: normalized.slice(0, slash), filename: normalized.slice(slash + 1) };
}

function stripDiffSigil(line: ParsedDiffLine): string {
  if (line.kind === 'add' && line.text.startsWith('+')) return line.text.slice(1);
  if (line.kind === 'del' && line.text.startsWith('-')) return line.text.slice(1);
  if (line.kind === 'ctx' && line.text.startsWith(' ')) return line.text.slice(1);
  return line.text;
}

function pushSpan(out: InlineDiffSpan[], text: string, changed: boolean): void {
  if (!text) return;
  const prev = out[out.length - 1];
  if (prev && prev.changed === changed) {
    prev.text += text;
  } else {
    out.push({ text, changed });
  }
}

export function tokenizeForInlineDiff(text: string): string[] {
  if (!text) return [];
  return text.match(INLINE_TOKEN_RE) ?? [text];
}

export function computeInlineDiff(
  oldText: string,
  newText: string,
): { oldSpans: InlineDiffSpan[]; newSpans: InlineDiffSpan[] } {
  if (oldText === newText) {
    return {
      oldSpans: oldText ? [{ text: oldText, changed: false }] : [],
      newSpans: newText ? [{ text: newText, changed: false }] : [],
    };
  }
  if (!oldText || !newText || oldText.length > MAX_INLINE_CHARS || newText.length > MAX_INLINE_CHARS) {
    return {
      oldSpans: oldText ? [{ text: oldText, changed: false }] : [],
      newSpans: newText ? [{ text: newText, changed: false }] : [],
    };
  }

  const a = tokenizeForInlineDiff(oldText);
  const b = tokenizeForInlineDiff(newText);

  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  const oldSpans: InlineDiffSpan[] = [];
  const newSpans: InlineDiffSpan[] = [];
  let unchangedNonWs = 0;

  for (let i = 0; i < prefix; i += 1) {
    const tok = a[i]!;
    pushSpan(oldSpans, tok, false);
    pushSpan(newSpans, tok, false);
    unchangedNonWs += tok.replace(/\s+/g, '').length;
  }

  const m = midA.length;
  const n = midB.length;
  if (m === 0 || n === 0 || m * n > MAX_LCS_CELLS) {
    if (m > 0) pushSpan(oldSpans, midA.join(''), true);
    if (n > 0) pushSpan(newSpans, midB.join(''), true);
  } else {
    const stride = n + 1;
    const dp = new Uint16Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i -= 1) {
      const tokA = midA[i]!;
      const rowOffset = i * stride;
      const nextRow = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (tokA === midB[j]) {
          dp[rowOffset + j] = dp[nextRow + j + 1]! + 1;
        } else {
          const down = dp[nextRow + j]!;
          const right = dp[rowOffset + j + 1]!;
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        const tok = midA[i]!;
        pushSpan(oldSpans, tok, false);
        pushSpan(newSpans, tok, false);
        unchangedNonWs += tok.replace(/\s+/g, '').length;
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        pushSpan(oldSpans, midA[i]!, true);
        i += 1;
      } else {
        pushSpan(newSpans, midB[j]!, true);
        j += 1;
      }
    }
    while (i < m) {
      pushSpan(oldSpans, midA[i]!, true);
      i += 1;
    }
    while (j < n) {
      pushSpan(newSpans, midB[j]!, true);
      j += 1;
    }
  }

  for (let i = 0; i < suffix; i += 1) {
    const tok = a[a.length - suffix + i]!;
    pushSpan(oldSpans, tok, false);
    pushSpan(newSpans, tok, false);
    unchangedNonWs += tok.replace(/\s+/g, '').length;
  }

  // Skip noisy inline diff boxes when paired lines are essentially unrelated rewrites.
  const maxNonWs = Math.max(oldText.replace(/\s+/g, '').length, newText.replace(/\s+/g, '').length);
  if (maxNonWs >= 12 && unchangedNonWs / maxNonWs < 0.2) {
    return {
      oldSpans: [{ text: oldText, changed: false }],
      newSpans: [{ text: newText, changed: false }],
    };
  }

  return { oldSpans, newSpans };
}

export function mergeSyntaxAndInlineSpans(
  syntaxTokens: readonly SyntaxToken[],
  inlineSpans?: readonly InlineDiffSpan[],
): StyledDiffSegment[] {
  if (!inlineSpans || inlineSpans.length === 0 || !inlineSpans.some((s) => s.changed)) {
    return syntaxTokens.map((tok) => ({ text: tok.text, syntax: tok.kind, changed: false }));
  }
  const out: StyledDiffSegment[] = [];
  let sIdx = 0;
  let sOff = 0;
  let dIdx = 0;
  let dOff = 0;

  while (sIdx < syntaxTokens.length && dIdx < inlineSpans.length) {
    const sTok = syntaxTokens[sIdx]!;
    const dSpan = inlineSpans[dIdx]!;
    const sRem = sTok.text.length - sOff;
    const dRem = dSpan.text.length - dOff;
    const take = Math.min(sRem, dRem);
    if (take > 0) {
      const slice = sTok.text.slice(sOff, sOff + take);
      const prev = out[out.length - 1];
      if (prev && prev.syntax === sTok.kind && prev.changed === dSpan.changed) {
        prev.text += slice;
      } else {
        out.push({ text: slice, syntax: sTok.kind, changed: dSpan.changed });
      }
    }
    sOff += take;
    dOff += take;
    if (sOff >= sTok.text.length) {
      sIdx += 1;
      sOff = 0;
    }
    if (dOff >= dSpan.text.length) {
      dIdx += 1;
      dOff = 0;
    }
  }
  return out;
}

function toRenderLine(raw: ParsedDiffLine, kind: 'add' | 'del' | 'ctx'): DiffRenderLine {
  const side: 'old' | 'new' = kind === 'del' ? 'old' : 'new';
  const anchorLine = kind === 'del' ? raw.oldLine : (raw.newLine ?? raw.oldLine);
  return {
    raw,
    kind,
    content: stripDiffSigil(raw),
    oldLine: raw.oldLine,
    newLine: raw.newLine,
    side,
    anchorLine,
  };
}

export function buildDiffFileViewModel(
  meta: LocalAgentDiffFile,
  parsed: ParsedDiffFile | undefined,
  options?: { ignoreWhitespace?: boolean | undefined },
): DiffFileViewModel {
  const ignoreWhitespace = Boolean(options?.ignoreWhitespace);
  const { directory, filename } = splitDiffPath(meta.path);
  const language = detectDiffLanguage(meta.path);
  const generated = meta.generated ?? isGeneratedDiffPath(meta.path);
  const unifiedRows: UnifiedDiffRow[] = [];
  const splitRows: SplitDiffRow[] = [];

  let isBinary = !!meta.binary;
  let binaryText: string | undefined;
  let renamedFrom = meta.oldPath;
  let hunkCount = 0;

  const lines = parsed?.lines ?? [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.kind === 'meta') {
      if (line.text.startsWith('rename from ')) {
        if (!renamedFrom) renamedFrom = line.text.slice('rename from '.length).trim();
      } else if (line.text.startsWith('Binary files ') || line.text.startsWith('Binary file ')) {
        isBinary = true;
        binaryText = line.text;
      } else if (!isRawGitHeaderLine(line) && line.text.startsWith('\\ No newline at end of file')) {
        const notice = { kind: 'notice' as const, id: line.id, text: line.text.slice(2).trim() };
        unifiedRows.push(notice);
        splitRows.push(notice);
      }
      i += 1;
      continue;
    }

    if (line.kind === 'hunk') {
      const { rangeText, contextText } = parseHunkHeader(line.text);
      const row = {
        kind: 'hunk' as const,
        id: line.id,
        header: line.text,
        rangeText,
        contextText,
        hunkIndex: hunkCount,
      };
      hunkCount += 1;
      unifiedRows.push(row);
      splitRows.push(row);
      i += 1;
      continue;
    }

    if (line.kind === 'ctx') {
      const rendered = toRenderLine(line, 'ctx');
      unifiedRows.push({ kind: 'line', id: line.id, line: rendered });
      splitRows.push({ kind: 'pair', id: line.id, left: rendered, right: rendered, modified: false });
      i += 1;
      continue;
    }

    // Group adjacent deletion + addition blocks for aligned Split pairing and inline spans.
    const dels: DiffRenderLine[] = [];
    const adds: DiffRenderLine[] = [];
    while (i < lines.length && lines[i]!.kind === 'del') {
      dels.push(toRenderLine(lines[i]!, 'del'));
      i += 1;
    }
    while (i < lines.length && lines[i]!.kind === 'add') {
      adds.push(toRenderLine(lines[i]!, 'add'));
      i += 1;
    }

    const pairCount = Math.min(dels.length, adds.length);
    for (let p = 0; p < pairCount; p += 1) {
      const left = dels[p]!;
      const right = adds[p]!;
      if (ignoreWhitespace && left.content.replace(/\s+/g, '') === right.content.replace(/\s+/g, '')) {
        left.whitespaceOnly = true;
        right.whitespaceOnly = true;
      } else {
        const { oldSpans, newSpans } = computeInlineDiff(left.content, right.content);
        left.inlineSpans = oldSpans;
        right.inlineSpans = newSpans;
      }
    }

    for (const del of dels) {
      unifiedRows.push({ kind: 'line', id: del.raw.id, line: del });
    }
    for (const add of adds) {
      unifiedRows.push({ kind: 'line', id: add.raw.id, line: add });
    }

    const maxRows = Math.max(dels.length, adds.length);
    for (let r = 0; r < maxRows; r += 1) {
      const left = dels[r] ?? null;
      const right = adds[r] ?? null;
      const id = left && right ? `${left.raw.id}:${right.raw.id}` : (left?.raw.id ?? right!.raw.id);
      const modified = Boolean(left && right && !left.whitespaceOnly);
      splitRows.push({ kind: 'pair', id, left, right, modified });
    }
  }

  return {
    meta,
    path: meta.path,
    directory,
    filename,
    language,
    generated,
    isBinary,
    binaryText,
    renamedFrom,
    hunkCount,
    hasHunks: hunkCount > 0,
    unifiedRows,
    splitRows,
  };
}

interface MutableDir {
  path: string;
  name: string;
  dirs: Map<string, MutableDir>;
  files: DiffTreeFileNode[];
}

function finalizeDir(dir: MutableDir): DiffTreeDirNode {
  // Compact chains of single-child subdirectories (e.g. `src/adapter/dsh`).
  let current = dir;
  let combinedName = dir.name;
  while (current.dirs.size === 1 && current.files.length === 0) {
    const onlyChild = current.dirs.values().next().value!;
    combinedName = `${combinedName}/${onlyChild.name}`;
    current = onlyChild;
  }
  const childDirs = [...current.dirs.values()]
    .map(finalizeDir)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const childFiles = [...current.files].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
  );
  const children: DiffTreeNode[] = [...childDirs, ...childFiles];
  let fileCount = childFiles.length;
  let additions = 0;
  let deletions = 0;
  for (const file of childFiles) {
    additions += file.file.additions;
    deletions += file.file.deletions;
  }
  for (const sub of childDirs) {
    fileCount += sub.fileCount;
    additions += sub.additions;
    deletions += sub.deletions;
  }
  return {
    kind: 'dir',
    path: current.path,
    name: combinedName,
    children,
    fileCount,
    additions,
    deletions,
  };
}

export function buildDiffFileTree(files: readonly LocalAgentDiffFile[]): DiffTreeNode[] {
  const root: MutableDir = { path: '', name: '', dirs: new Map(), files: [] };
  for (const file of files) {
    const normalized = file.path.replace(/\\/g, '/');
    const parts = normalized.split('/').filter(Boolean);
    if (parts.length === 0) continue;
    let cursor = root;
    let prefix = '';
    for (let i = 0; i < parts.length - 1; i += 1) {
      const part = parts[i]!;
      prefix = prefix ? `${prefix}/${part}` : part;
      let next = cursor.dirs.get(part);
      if (!next) {
        next = { path: prefix, name: part, dirs: new Map(), files: [] };
        cursor.dirs.set(part, next);
      }
      cursor = next;
    }
    cursor.files.push({
      kind: 'file',
      path: file.path,
      name: parts[parts.length - 1]!,
      file,
    });
  }
  const childDirs = [...root.dirs.values()]
    .map(finalizeDir)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const childFiles = [...root.files].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
  );
  return [...childDirs, ...childFiles];
}

export function diffstatSegments(additions: number, deletions: number, slots = 5): ('add' | 'del' | 'neutral')[] {
  const total = additions + deletions;
  if (total <= 0) return Array.from({ length: slots }, () => 'neutral');
  let addSlots = Math.round((additions / total) * slots);
  let delSlots = Math.round((deletions / total) * slots);
  if (additions > 0 && addSlots === 0) addSlots = 1;
  if (deletions > 0 && delSlots === 0) delSlots = 1;
  while (addSlots + delSlots > slots) {
    if (addSlots >= delSlots) addSlots -= 1;
    else delSlots -= 1;
  }
  const result: ('add' | 'del' | 'neutral')[] = [];
  for (let i = 0; i < addSlots; i += 1) result.push('add');
  for (let i = 0; i < delSlots; i += 1) result.push('del');
  while (result.length < slots) result.push('neutral');
  return result;
}
