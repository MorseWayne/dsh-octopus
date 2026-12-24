import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { build } from 'esbuild';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const primitivesBundles = new Map<string, Promise<string>>();

function loadPrimitivesBundle(): Promise<string> {
  const uiDir = fileURLToPath(process.env.DTR_TEST_UI_SOURCE_URL ?? new URL('../src/ui/', import.meta.url));
  const entry = join(uiDir, 'dsh-primitives.tsx');
  let bundle = primitivesBundles.get(entry);
  if (!bundle) {
    bundle = build({
      entryPoints: [entry],
      bundle: true,
      write: false,
      format: 'cjs',
      platform: 'browser',
      external: ['react', 'react/jsx-runtime', '@deepseek-ai/dsh-client-ui-primitives/client'],
    }).then(result => result.outputFiles[0]!.text);
    primitivesBundles.set(entry, bundle);
  }
  return bundle;
}

test('primitives render their fallbacks when the host module is unavailable', async () => {
  const code = await loadPrimitivesBundle();
  const mod = { exports: {} as Record<string, any> };
  const require = createRequire(import.meta.url);
  runInNewContext(`(function(require,module,exports){${code}\n})`, { console, setTimeout, clearTimeout })(require, mod, mod.exports);
  const markup = renderToStaticMarkup(React.createElement(mod.exports.DisclosureRow, { icon: null, title: 'Details', open: true, expandable: true, onToggle() {}, children: 'body' }));
  assert.match(markup, /Details/);
  assert.match(markup, /body/);
  assert.match(renderToStaticMarkup(React.createElement(mod.exports.UserMessageBubble, null, 'Hello')), /Hello/);
  assert.equal(await mod.exports.writeClipboard('text'), false);
});

test('fallback lightbox focuses, traps Tab, dismisses Escape, and restores focus', async () => {
  const code = await loadPrimitivesBundle();
  let focus = '';
  class Element { focus() { focus = 'previous'; } }
  const previous = new Element();
  const close = { focus() { focus = 'close'; } };
  let effect: (() => () => void) | undefined;
  let listener: ((event: any) => void) | undefined;
  const doc = { activeElement: previous, addEventListener: (_type: string, fn: typeof listener) => { listener = fn; }, removeEventListener: () => { listener = undefined; } };
  const react = { useRef: () => ({ current: close }), useEffect: (fn: typeof effect) => { effect = fn; } };
  const jsx = { jsx: (type: unknown, props: unknown) => ({ type, props }), jsxs: (type: unknown, props: unknown) => ({ type, props }) };
  const mod = { exports: {} as Record<string, any> };
  const loader = (name: string) => { if (name === 'react') return react; if (name === 'react/jsx-runtime') return jsx; throw new Error('missing'); };
  runInNewContext(`(function(require,module,exports){${code}\n})`, { document: doc, HTMLElement: Element, console })(loader, mod, mod.exports);
  let closed = 0;
  mod.exports.ImageLightbox({ src: 'x', alt: 'x', labels: { dialog: 'Preview', close: 'Close' }, onClose: () => { closed++; } });
  const cleanup = effect!();
  assert.equal(focus, 'close');
  let prevented = 0, stopped = 0;
  listener!({ key: 'Tab', preventDefault: () => prevented++, stopImmediatePropagation: () => stopped++ });
  listener!({ key: 'Escape', preventDefault: () => prevented++, stopImmediatePropagation: () => stopped++ });
  assert.equal(closed, 1);
  assert.equal(prevented, 2);
  assert.equal(stopped, 2);
  cleanup();
  assert.equal(focus, 'previous');
});

test('fallback FailureNotice and useRetryNotice render message, details, retry button, and transition safely', async () => {
  const code = await loadPrimitivesBundle();
  const mod = { exports: {} as Record<string, any> };
  const require = createRequire(import.meta.url);
  // Provide a window stub without setTimeout (like manual-merge-ui.test.ts) to ensure globalThis.setTimeout is used.
  runInNewContext(`(function(require,module,exports){${code}\n})`, { console, window: {}, setTimeout, clearTimeout })(require, mod, mod.exports);
  let retries = 0;
  function Probe() {
    const notice = mod.exports.useRetryNotice('Network timeout', false, () => { retries++; });
    return React.createElement(mod.exports.FailureNotice, {
      message: notice.message ?? '',
      retryLabel: 'Retry',
      retryBusy: notice.retryBusy,
      retryFailed: notice.retryFailed,
      onRetry: notice.onRetry,
    }, React.createElement('span', null, 'Diagnostic detail'));
  }
  const html = renderToStaticMarkup(React.createElement(Probe));
  assert.match(html, /Network timeout/);
  assert.match(html, /Diagnostic detail/);
  assert.match(html, /Retry/);
  assert.equal(retries, 0);
});
