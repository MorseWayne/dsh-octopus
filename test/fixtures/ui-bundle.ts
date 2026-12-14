import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const root = new URL('../../', import.meta.url);
const bundles = new Map<string, Promise<string>>();
type Entry = string | { source: string };

// Cache compiled code only. Each test gets fresh globals, module state and handlers.
export async function loadUiModule(entry: Entry, globals: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) {
  const key = JSON.stringify(entry);
  let bundle = bundles.get(key);
  if (!bundle) {
    bundle = build({
      ...(typeof entry === 'string'
        ? { entryPoints: [fileURLToPath(new URL(entry, root))] }
        : { stdin: { contents: entry.source, resolveDir: fileURLToPath(root), loader: 'tsx' as const } }),
      bundle: true, write: false, format: 'cjs', platform: 'browser', target: 'es2022',
      external: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom'],
    }).then(result => result.outputFiles[0]!.text);
    bundles.set(key, bundle);
  }

  const code = await bundle;
  const mod = { exports: {} as Record<string, any> };
  const sandbox = {
    URL, Request, Response, Headers, AbortController, ReadableStream, TextDecoder, TextEncoder,
    console, queueMicrotask, setTimeout, clearTimeout, setInterval, clearInterval, ...globals,
  };
  runInNewContext(`(function(require, module, exports){${code}\n})`, sandbox)(
    (id: string) => overrides[id] ?? require(id), mod, mod.exports,
  );
  return mod.exports;
}

export function flattenText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(flattenText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return flattenText((node as { props?: { children?: unknown } }).props?.children);
  }
  return '';
}

export function captureJsx(record: (type: unknown, props: any) => void) {
  const runtime = require('react/jsx-runtime');
  const wrap = (render: (...args: any[]) => any) => (type: unknown, props: any, key?: unknown) => {
    record(type, props);
    return render(type, props, key);
  };
  return { ...runtime, jsx: wrap(runtime.jsx), jsxs: wrap(runtime.jsxs) };
}

export async function loadInteractiveUiModule(entry: Entry, globals: Record<string, unknown> = {}) {
  const buttons: Array<{ text: string; props: Record<string, any> }> = [];
  const exports = await loadUiModule(entry, globals, {
    'react/jsx-runtime': captureJsx((type, props) => {
      if (type === 'button' && props) buttons.push({ text: flattenText(props.children).trim(), props });
    }),
  });
  return { exports, buttons, clearButtons: () => { buttons.length = 0; } };
}
