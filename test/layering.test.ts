import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

// Source-only guard for the core / adapter / ui split. Host upgrades should only
// ever require edits under src/adapter; see docs/ARCHITECTURE.md.
const src = fileURLToPath(new URL('../src/', import.meta.url));
const sharedRoot = join(src, 'adapter/shared');

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(?:tsx?|mjs)$/.test(name) ? [path] : [];
  });
}
const sharedModules = new Set(files(sharedRoot));
const importsByFile = new Map<string, string[]>();
function imports(path: string): string[] {
  const cached = importsByFile.get(path);
  if (cached) return cached;
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest);
  const result: string[] = [];
  function visit(node: ts.Node) {
    const spec = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier
      : ts.isExternalModuleReference(node) ? node.expression
      : ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        ts.isIdentifier(node.expression) && node.expression.text === 'require') ? node.arguments[0]
      : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) ? node.argument.literal : undefined;
    if (spec) result.push(ts.isStringLiteralLike(spec) ? spec.text : '<non-literal import>');
    ts.forEachChild(node, visit);
  }
  visit(source);
  importsByFile.set(path, result);
  return result;
}
const layer = (path: string) => relative(src, path).split(/[\\/]/)[0]!;

test('core never imports host packages, the adapter or the UI', () => {
  for (const file of files(join(src, 'core'))) {
    assert.equal(dirname(file), join(src, 'core'));
    for (const specifier of imports(file)) {
      assert.ok(!specifier.startsWith('@deepseek-ai/'), `${relative(src, file)} imports host package ${specifier}`);
      assert.ok(specifier.startsWith('node:') || specifier === 'zod' || specifier.startsWith('./'),
        `${relative(src, file)} must stay within core: ${specifier}`);
    }
  }
});

test('adapter and UI only depend downward on core, never on each other', () => {
  for (const file of files(src)) {
    const own = layer(file);
    if (own !== 'adapter' && own !== 'ui') continue;
    for (const specifier of imports(file)) {
      const other = own === 'adapter' ? '/ui/' : '/adapter/';
      assert.ok(!specifier.includes(other), `${relative(src, file)} crosses into ${other}: ${specifier}`);
    }
  }
});

test('host runtime packages are only imported by the DSH adapter (UI may use client-side host types)', () => {
  const runtimeHost = /^@deepseek-ai\/dsh-(?!client)/;
  for (const file of files(src)) {
    if (layer(file) === 'adapter') continue;
    for (const specifier of imports(file)) {
      assert.ok(!runtimeHost.test(specifier), `${relative(src, file)} imports host runtime ${specifier}`);
    }
  }
});

test('adapter/shared only imports Node builtins, root package metadata and acyclic peers', () => {
  const metadata = resolve(src, '../package.json');
  const done = new Set<string>();
  function visit(file: string, stack: string[]) {
    assert.ok(!stack.includes(file), [...stack, file].map(p => relative(sharedRoot, p)).join(' -> '));
    if (done.has(file)) return;
    for (const spec of imports(file)) {
      if (isBuiltin(spec)) continue;
      const target = resolve(dirname(file), spec);
      assert.ok(spec.startsWith('.') && (target === metadata || sharedModules.has(target)),
        `${relative(src, file)} imports forbidden dependency ${spec}`);
      if (target !== metadata) visit(target, [...stack, file]);
    }
    done.add(file);
  }
  sharedModules.forEach(file => visit(file, []));
});

test('AGY engine imports follow the sub-layer graph without cycles', () => {
  const root = join(src, 'adapter/engines/agy');
  const allowed: Record<string, string[]> = {
    acp: [], mcp: ['acp'], runtime: ['acp'], provider: ['acp', 'runtime'], transport: ['runtime'],
    'engine.ts': ['acp', 'mcp', 'runtime', 'provider', 'transport'],
  };
  const done = new Set<string>();
  function visit(file: string, stack: string[]) {
    assert.ok(!stack.includes(file), [...stack, file].map(p => relative(root, p)).join(' -> '));
    if (done.has(file)) return;
    const from = relative(root, file).split('/')[0]!;
    for (const spec of imports(file).filter(spec => spec.startsWith('.'))) {
      const target = resolve(dirname(file), spec);
      if (dirname(target) === join(src, 'core')) continue;
      if (sharedModules.has(target)) continue;
      if (target.startsWith(join(src, 'adapter/sandbox') + '/') || target.startsWith(join(src, 'adapter/acp') + '/')) continue;
      const to = relative(root, target).split('/')[0]!;
      assert.ok(to === from || allowed[from]?.includes(to), `${relative(root, file)} -> ${spec}`);
      visit(target, [...stack, file]);
    }
    done.add(file);
  }
  files(root).forEach(file => visit(file, []));
});

test('shared adapter/sandbox and adapter/acp never depend on engines, agents, dsh or host packages', () => {
  const sandboxRoot = join(src, 'adapter/sandbox');
  const acpRoot = join(src, 'adapter/acp');
  const coreRoot = join(src, 'core');
  for (const [root, allowSandbox] of [[sandboxRoot, false], [acpRoot, true]] as const) {
    for (const file of files(root)) {
      for (const spec of imports(file)) {
        assert.ok(!spec.startsWith('@deepseek-ai/'), `${relative(src, file)} imports host package ${spec}`);
        if (!spec.startsWith('.')) {
          assert.ok(spec.startsWith('node:'), `${relative(src, file)} imports unexpected external ${spec}`);
          continue;
        }
        const target = resolve(dirname(file), spec);
        const ok =
          target.startsWith(root + '/') ||
          sharedModules.has(target) ||
          target.startsWith(coreRoot + '/') ||
          (allowSandbox && target.startsWith(sandboxRoot + '/'));
        assert.ok(ok, `${relative(src, file)} must stay within shared layers, got ${spec} (${relative(src, target)})`);
      }
    }
  }
});

test('DSH dispatch layer and agent SPI never import concrete engines directly (except composition root)', () => {
  const enginesRoot = join(src, 'adapter/engines');
  const allowedImporters = new Set([
    join(src, 'adapter/dsh/runtime.ts'),
  ]);
  const targets = [...files(join(src, 'adapter/dsh')), join(src, 'adapter/agents/types.ts')];
  for (const file of targets) {
    if (allowedImporters.has(file)) continue;
    for (const spec of imports(file)) {
      if (!spec.startsWith('.')) continue;
      const target = resolve(dirname(file), spec);
      assert.ok(!target.startsWith(enginesRoot + '/'),
        `${relative(src, file)} must depend on AgentAdapter SPI instead of engine ${relative(src, target)}`);
    }
  }
});

test('adapter/dsh/worktree submodules form an acyclic DAG', () => {
  const root = join(src, 'adapter/dsh/worktree');
  const done = new Set<string>();
  function visit(file: string, stack: string[]) {
    assert.ok(!stack.includes(file), [...stack, file].map(p => relative(root, p)).join(' -> '));
    if (done.has(file)) return;
    for (const spec of imports(file).filter(s => s.startsWith('.'))) {
      const target = resolve(dirname(file), spec);
      if (!target.startsWith(root + '/')) continue;
      visit(target, [...stack, file]);
    }
    done.add(file);
  }
  files(root).forEach(file => visit(file, []));
});

test('legacy src/ui/agy dual-track frontend stays removed and ui/store stays pure', () => {
  const legacyAgyDir = join(src, 'ui/agy');
  assert.equal(existsSync(legacyAgyDir), false, 'Deprecated src/ui/agy directory must not be reintroduced');

  for (const file of files(join(src, 'ui'))) {
    for (const spec of imports(file)) {
      if (!spec.startsWith('.')) continue;
      const target = resolve(dirname(file), spec);
      assert.ok(
        !target.startsWith(legacyAgyDir + '/') && target !== legacyAgyDir,
        `${relative(src, file)} must not import deprecated src/ui/agy (${spec})`,
      );
    }
  }

  const storeDir = join(src, 'ui/store');
  for (const file of files(storeDir)) {
    for (const spec of imports(file)) {
      assert.ok(spec !== 'react' && !spec.startsWith('react/'), `${relative(src, file)} in ui/store must stay React-free`);
      if (spec.startsWith('.')) {
        const target = resolve(dirname(file), spec);
        assert.ok(
          !target.startsWith(join(src, 'ui/features') + '/') && !target.startsWith(join(src, 'ui/design') + '/'),
          `${relative(src, file)} in ui/store must not depend on UI components (${spec})`,
        );
      }
    }
  }
});
