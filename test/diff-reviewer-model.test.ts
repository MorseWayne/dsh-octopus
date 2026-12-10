import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseUnifiedDiff } from '../src/core/diff-annotations.ts';
import { detectDiffLanguage, tokenizeSyntaxLine, type DiffLanguage } from '../src/core/diff-syntax.ts';
import {
  buildDiffFileTree,
  buildDiffFileViewModel,
  computeInlineDiff,
  diffstatSegments,
  filterDiffFiles,
  isGeneratedDiffPath,
  mergeSyntaxAndInlineSpans,
  parseHunkHeader,
  partitionDiffFiles,
} from '../src/core/diff-view-model.ts';
import type { LocalAgentDiffFile } from '../src/core/local-agent-runs.ts';

test('isGeneratedDiffPath and partitionDiffFiles isolate build artifacts, maps, declarations, and lockfiles', () => {
  const generated = [
    'lib/client.js',
    'lib/core/diff-view-model.d.ts',
    'dist/bundle.mjs',
    'packages/web/dist/app.min.js',
    'assets/app.js.map',
    'package-lock.json',
    'pnpm-lock.yaml',
    'yarn.lock',
    'Cargo.lock',
    'tsconfig.tsbuildinfo',
  ];
  const source = [
    'src/ui/OctopusSelect.tsx',
    'src/core/diff-view-model.ts',
    'package.json',
    'README.md',
    'scripts/build-client.mjs',
  ];
  for (const file of generated) assert.equal(isGeneratedDiffPath(file), true, file);
  for (const file of source) assert.equal(isGeneratedDiffPath(file), false, file);

  const list: LocalAgentDiffFile[] = [...generated, ...source].map((path) => ({
    path,
    status: 'modified',
    additions: 2,
    deletions: 1,
  }));
  const hidden = partitionDiffFiles(list, true);
  assert.deepEqual(hidden.visible.map((f) => f.path), source);
  assert.equal(hidden.hiddenGeneratedCount, generated.length);
  assert.equal(hidden.generatedCount, generated.length);

  const shown = partitionDiffFiles(list, false);
  assert.equal(shown.visible.length, list.length);
  assert.equal(shown.hiddenGeneratedCount, 0);
  assert.equal(shown.generatedCount, generated.length);
});

test('buildDiffFileViewModel strips raw git headers, pairs split del/add rows, and handles asymmetry', () => {
  const rawDiff = [
    'diff --git a/src/ui/demo.ts b/src/ui/demo.ts',
    'index 1111111..2222222 100644',
    '--- a/src/ui/demo.ts',
    '+++ b/src/ui/demo.ts',
    '@@ -10,4 +10,5 @@ export function greet(name: string) {',
    ' const prefix = "hi";',
    '-return `${prefix}, ${name}!`;',
    '+return `${prefix}, dear ${name}!`;',
    '+console.log("greeted");',
    ' }',
    '\\ No newline at end of file',
  ].join('\n');
  const parsed = parseUnifiedDiff(rawDiff);
  assert.equal(parsed.length, 1);

  const meta: LocalAgentDiffFile = { path: 'src/ui/demo.ts', status: 'modified', additions: 2, deletions: 1 };
  const vm = buildDiffFileViewModel(meta, parsed[0]);
  assert.equal(vm.directory, 'src/ui');
  assert.equal(vm.filename, 'demo.ts');
  assert.equal(vm.language, 'ts');
  assert.equal(vm.hunkCount, 1);

  for (const row of vm.unifiedRows) {
    if (row.kind === 'line') {
      assert.doesNotMatch(row.line.content, /^(diff --git|index |--- |\+\+\+ )/);
    }
  }
  assert.equal(vm.splitRows[0]?.kind, 'hunk');
  if (vm.splitRows[0]?.kind === 'hunk') {
    assert.equal(vm.splitRows[0].rangeText, '@@ -10,4 +10,5 @@');
    assert.equal(vm.splitRows[0].contextText, 'export function greet(name: string) {');
  }
  assert.equal(vm.splitRows[1]?.kind, 'pair');
  if (vm.splitRows[1]?.kind === 'pair') {
    assert.equal(vm.splitRows[1].left?.kind, 'ctx');
    assert.equal(vm.splitRows[1].right?.kind, 'ctx');
    assert.equal(vm.splitRows[1].modified, false);
  }
  // Paired modified line carries word-level inline spans highlighting `dear`.
  const modifiedRow = vm.splitRows[2];
  assert.equal(modifiedRow?.kind, 'pair');
  if (modifiedRow?.kind === 'pair') {
    assert.equal(modifiedRow.modified, true);
    assert.equal(modifiedRow.left?.oldLine, 11);
    assert.equal(modifiedRow.right?.newLine, 11);
    const addedChanged = (modifiedRow.right?.inlineSpans ?? []).filter((s) => s.changed).map((s) => s.text).join('');
    assert.match(addedChanged, /dear/);
    assert.equal((modifiedRow.right?.inlineSpans ?? []).map((s) => s.text).join(''), modifiedRow.right?.content);
  }
  // Extra insertion pads left side with null in split view.
  const paddedRow = vm.splitRows[3];
  assert.equal(paddedRow?.kind, 'pair');
  if (paddedRow?.kind === 'pair') {
    assert.equal(paddedRow.left, null);
    assert.equal(paddedRow.right?.kind, 'add');
    assert.equal(paddedRow.right?.newLine, 12);
  }
  assert.equal(vm.splitRows[5]?.kind, 'notice');
});

test('buildDiffFileViewModel extracts renameFrom, binary flag, and visual ignoreWhitespace flag', () => {
  const renameDiff = [
    'diff --git a/src/old.ts b/src/new.ts',
    'similarity index 90%',
    'rename from src/old.ts',
    'rename to src/new.ts',
    '--- a/src/old.ts',
    '+++ b/src/new.ts',
    '@@ -1,1 +1,1 @@',
    '-const  x = 1;',
    '+const x = 1;',
  ].join('\n');
  const parsedRename = parseUnifiedDiff(renameDiff)[0];
  const vm = buildDiffFileViewModel(
    { path: 'src/new.ts', status: 'renamed', additions: 1, deletions: 1 },
    parsedRename,
    { ignoreWhitespace: true },
  );
  assert.equal(vm.renamedFrom, 'src/old.ts');
  const pair = vm.splitRows[1];
  assert.equal(pair?.kind, 'pair');
  if (pair?.kind === 'pair') {
    assert.equal(pair.left?.whitespaceOnly, true);
    assert.equal(pair.right?.whitespaceOnly, true);
    assert.equal(pair.modified, false);
  }

  const binaryDiff = 'diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n';
  const vmBin = buildDiffFileViewModel(
    { path: 'logo.png', status: 'modified', additions: 0, deletions: 0 },
    parseUnifiedDiff(binaryDiff)[0],
  );
  assert.equal(vmBin.isBinary, true);
  assert.equal(vmBin.hasHunks, false);
});

test('computeInlineDiff handles targeted token changes, unrelated lines, and oversized lines safely', () => {
  const { oldSpans, newSpans } = computeInlineDiff('const timeout = 3000;', 'const timeout = 5000;');
  assert.deepEqual(oldSpans.filter((s) => s.changed).map((s) => s.text), ['3000']);
  assert.deepEqual(newSpans.filter((s) => s.changed).map((s) => s.text), ['5000']);

  const unrelated = computeInlineDiff(
    'import { alpha, beta } from "./first";',
    'return computeResult(99, true, null);',
  );
  assert.equal(unrelated.oldSpans.some((s) => s.changed), false);
  assert.equal(unrelated.newSpans.some((s) => s.changed), false);

  const hugeOld = 'a'.repeat(2500);
  const hugeNew = 'b'.repeat(2500);
  const guarded = computeInlineDiff(hugeOld, hugeNew);
  assert.equal(guarded.oldSpans[0]?.text.length, 2500);
  assert.equal(guarded.newSpans[0]?.text.length, 2500);
});

test('buildDiffFileTree compacts single-child directories, sorts directories first, and aggregates stats', () => {
  const files: LocalAgentDiffFile[] = [
    { path: 'README.md', status: 'modified', additions: 3, deletions: 1 },
    { path: 'src/adapter/dsh/runtime.ts', status: 'modified', additions: 10, deletions: 4 },
    { path: 'src/adapter/dsh/config.ts', status: 'added', additions: 25, deletions: 0 },
  ];
  const tree = buildDiffFileTree(files);
  assert.equal(tree.length, 2);
  assert.equal(tree[0]?.kind, 'dir');
  if (tree[0]?.kind === 'dir') {
    assert.equal(tree[0].name, 'src/adapter/dsh');
    assert.equal(tree[0].path, 'src/adapter/dsh');
    assert.equal(tree[0].fileCount, 2);
    assert.equal(tree[0].additions, 35);
    assert.equal(tree[0].deletions, 4);
    assert.deepEqual(tree[0].children.map((c) => c.name), ['config.ts', 'runtime.ts']);
  }
  assert.equal(tree[1]?.kind, 'file');
  assert.equal(tree[1]?.name, 'README.md');
  assert.deepEqual(parseHunkHeader('@@ -1,2 +3,4 @@ class Foo'), { rangeText: '@@ -1,2 +3,4 @@', contextText: 'class Foo' });
  assert.equal(diffstatSegments(10, 0).filter((s) => s === 'add').length, 5);
  assert.equal(diffstatSegments(1, 99).filter((s) => s === 'add').length, 1);
});

test('detectDiffLanguage, tokenizeSyntaxLine, and mergeSyntaxAndInlineSpans preserve exact text', () => {
  const samples: Array<[string, DiffLanguage, string]> = [
    ['src/app.tsx', 'ts', 'export const count: number = computeTotal("ok", 42); // note'],
    ['src/style.css', 'css', '  background-color: #1f2937; /* comment */'],
    ['package.json', 'json', '  "version": "1.0.0", "private": true, "count": 3'],
    ['index.html', 'html', '<button class="primary" disabled>Save</button>'],
    ['README.md', 'markdown', '## Heading with title'],
    ['config.yml', 'yaml', '  timeout: 30 # seconds'],
    ['run.sh', 'shell', 'export PATH="$HOME/bin" # setup'],
    ['Dockerfile', 'shell', 'FROM node:24-alpine'],
    ['main.py', 'python', 'def render(items: list[str]) -> bool: return True'],
    ['main.go', 'go', 'func main() { fmt.Println("hi") }'],
    ['lib.rs', 'rust', "pub fn get<'a>(s: &'a str) -> usize { s.len() }"],
    ['query.sql', 'sql', "SELECT id, name FROM users WHERE active = TRUE; -- all"],
  ];

  for (const [file, expectedLang, line] of samples) {
    assert.equal(detectDiffLanguage(file), expectedLang, file);
    const tokens = tokenizeSyntaxLine(line, expectedLang);
    assert.equal(tokens.map((t) => t.text).join(''), line, `round-trip failed for ${file}`);
    assert.ok(tokens.some((t) => t.kind !== 'plain'), `expected syntax highlighting for ${file}`);
  }

  const tsTokens = tokenizeSyntaxLine('const value = 42;', 'ts');
  assert.equal(tsTokens[0]?.kind, 'keyword');
  const { newSpans } = computeInlineDiff('const value = 10;', 'const value = 42;');
  const merged = mergeSyntaxAndInlineSpans(tsTokens, newSpans);
  assert.equal(merged.map((m) => m.text).join(''), 'const value = 42;');
  assert.ok(merged.some((m) => m.text === '42' && m.syntax === 'number' && m.changed === true));
});

test('hide viewed composes with path search and the generated filter', () => {
  const files = ['lib/code.js', 'src/code.ts', 'src/new.ts'].map(path => ({ path, status: 'added' as const, additions: 1, deletions: 0 }));
  const { visible } = partitionDiffFiles(files, true);
  const viewed = new Set(['src/code.ts']);
  assert.deepEqual(filterDiffFiles(visible, '', viewed), [files[2]]);
  assert.deepEqual(filterDiffFiles(visible, 'CODE', viewed), []);
  assert.deepEqual(filterDiffFiles(visible, 'CODE'), [files[1]]);
});

test('per-file parsed lines retain their manifest path and unique annotation anchors', () => {
  const patch = 'diff --git "a/source" "b/source"\n--- a/source\n+++ b/source\n@@ -1 +1 @@\n--- old\n+++ new\n';
  const [file] = parseUnifiedDiff(patch, '源码');
  const [other] = parseUnifiedDiff(patch, 'other');
  assert.equal(file?.path, '源码');
  assert.equal(file?.lines.at(-1)?.kind, 'add');
  assert.equal(file?.lines.at(-1)?.file, '源码');
  assert.notEqual(file?.lines.at(-1)?.id, other?.lines.at(-1)?.id);
});
