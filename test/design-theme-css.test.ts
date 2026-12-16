import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { UNIFIED_DESIGN_CSS } from '../src/ui/design/styles.ts';

const repoRoot = new URL('../', import.meta.url);

test('UNIFIED_DESIGN_CSS scopes --oct-* tokens inside body containers instead of :root', () => {
  // DSH theme & skin plugins declare `--dsw-alias-*` on `body` (e.g. `body[data-ds-dark-theme]`),
  // so `:root` cannot read them and would freeze `--oct-*` to hardcoded fallbacks.
  assert.doesNotMatch(UNIFIED_DESIGN_CSS, /(?:^|[\s,}])\:root\b/);

  const tokenRuleMatch = UNIFIED_DESIGN_CSS.match(/([^{]+)\{([^}]*--oct-bg:[^}]*)\}/);
  assert.ok(tokenRuleMatch, 'expected a CSS rule declaring --oct-bg');
  const selectorList = tokenRuleMatch[1]!.split(',').map(s => s.trim());
  for (const required of [
    '.oct-ds-root',
    '.oct-ds-modal-backdrop',
    '.oct-ds-modal-dialog',
    '.oct-ds-header-trigger',
  ]) {
    assert.ok(
      selectorList.includes(required),
      `expected --oct-* token block to include selector ${required}, got: ${selectorList.join(', ')}`,
    );
  }
});

test('UNIFIED_DESIGN_CSS uses valid DSH semantic tokens for modal, primary button, and monospace font', () => {
  for (const invalidToken of [
    '--dsw-alias-bg-layer-0',
    '--dsw-font-mono',
    '--dsw-alias-bg-surface',
    '--dsw-alias-bg-subtle',
  ]) {
    assert.ok(
      !UNIFIED_DESIGN_CSS.includes(invalidToken),
      `UNIFIED_DESIGN_CSS must not reference nonexistent DSH token ${invalidToken}`,
    );
  }

  assert.match(
    UNIFIED_DESIGN_CSS,
    /\.oct-ds-modal-backdrop\s*\{[^}]*background:\s*var\(--dsw-alias-bg-mask-1\b/,
  );
  assert.match(
    UNIFIED_DESIGN_CSS,
    /\.oct-ds-modal-dialog\s*\{[^}]*background:\s*var\(--dsw-alias-bg-base,\s*#fff\)/,
  );
  assert.match(
    UNIFIED_DESIGN_CSS,
    /\.oct-ds-mono\s*\{[^}]*font-family:\s*var\(--ds-font-family-code\b/,
  );
  assert.match(
    UNIFIED_DESIGN_CSS,
    /--oct-btn-primary-bg:\s*var\(--dsw-alias-button-primary-fill\b/,
  );
  assert.match(
    UNIFIED_DESIGN_CSS,
    /--oct-btn-primary-fg:\s*var\(--dsw-alias-label-primary-foreground\b/,
  );
  assert.match(
    UNIFIED_DESIGN_CSS,
    /\.oct-ds-btn\[data-tone="primary"\]\s*\{[^}]*color:\s*var\(--oct-btn-primary-fg\)/,
  );
});

test('session-view-styles.ts and SimpleMarkdown.tsx do not reference nonexistent --dsw-alias-bg-* tokens', () => {
  const sessionViewStyles = readFileSync(
    fileURLToPath(new URL('src/ui/features/runs/session-view-styles.ts', repoRoot)),
    'utf8',
  );
  const simpleMarkdown = readFileSync(
    fileURLToPath(new URL('src/ui/SimpleMarkdown.tsx', repoRoot)),
    'utf8',
  );

  for (const [name, content] of [
    ['src/ui/features/runs/session-view-styles.ts', sessionViewStyles],
    ['src/ui/SimpleMarkdown.tsx', simpleMarkdown],
  ] as const) {
    for (const invalidToken of [
      '--dsw-alias-bg-surface',
      '--dsw-alias-bg-subtle',
      '--dsw-alias-bg-layer-0',
    ]) {
      assert.ok(
        !content.includes(invalidToken),
        `${name} must not reference nonexistent DSH token ${invalidToken}`,
      );
    }
  }

  assert.match(sessionViewStyles, /\.dtr-sv-header\s*\{[^}]*var\(--dsw-alias-bg-layer-1\b/);
  assert.match(sessionViewStyles, /\.dtr-sv\s+\.oct-routing-tray\s*\{[^}]*var\(--dsw-alias-bg-layer-2\b/);
  assert.match(sessionViewStyles, /\.dtr-sv-pill\s*\{[^}]*var\(--dsw-alias-bg-layer-2\b/);
  assert.match(sessionViewStyles, /\.dtr-sv-footer\s*\{[^}]*var\(--dsw-alias-bg-layer-1\b/);
  assert.match(sessionViewStyles, /\.dtr-sv-queue-strip\s*\{[^}]*var\(--dsw-alias-bg-layer-2\b/);
  assert.match(sessionViewStyles, /\.dtr-sv-composer\s*\{[^}]*var\(--dsw-alias-bg-base\b/);
  assert.match(sessionViewStyles, /\.dtr-sv-composer-row\s*\{[^}]*var\(--dsw-alias-bg-layer-1\b/);
  assert.match(simpleMarkdown, /\.dtr-md\s+th\s*\{[^}]*var\(--dsw-alias-bg-layer-1\b/);
});
