import pkg from '../package.json' with { type: 'json' };
import { copyFile, readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import { build, transformSync } from 'esbuild';

const minify = process.env.OCTOPUS_CLIENT_UNMINIFIED !== '1';
const sourcemap = process.env.OCTOPUS_CLIENT_SOURCEMAP === '1';

// `capability-atlas.ts` + `model-evidence.ts` (~75.5 KiB) are server-only static tables
// reachable solely through `src/core/local-agents.ts` (never used in browser previews).
const browserServerOnlyStub = {
  name: 'browser-server-only-stub',
  setup(b) {
    b.onResolve({ filter: /capability-atlas\.ts$/ }, () => ({
      path: 'capability-atlas-browser-stub',
      namespace: 'octopus-stub',
    }));
    b.onLoad({ filter: /.*/, namespace: 'octopus-stub' }, () => ({
      contents: 'export const atlasForRoute = () => undefined;',
      loader: 'js',
    }));
  },
};

// Minify static inline CSS template literals (e.g. `const *_STYLES = \`...\``) using
// esbuild's native CSS minifier so ~215 KiB of embedded stylesheets ship compact.
const INLINE_CSS_DECL_RE = /\b(export\s+const|const)\s+(\w*(?:STYLES|Styles|CSS|Css))\s*=\s*`([^`\\]*(?:\\.[^`\\]*)*)`/g;
const inlineCssMinifyPlugin = {
  name: 'inline-css-minify',
  setup(b) {
    if (!minify) return;
    b.onLoad({ filter: /\/src\/ui\/.*\.(?:ts|tsx)$/ }, async (args) => {
      const source = await readFile(args.path, 'utf8');
      if (!source.includes('`') || !/(?:STYLES|Styles|CSS|Css)\s*=\s*`/.test(source)) return null;
      let changed = false;
      const contents = source.replace(INLINE_CSS_DECL_RE, (full, decl, name, body) => {
        if (body.includes('${') || body.length < 128) return full;
        try {
          // Decode standard JS template escape sequences (`\\`, `\``, `\n`, etc.) before CSS minification.
          const unescaped = body.replace(/\\(`|\\|\$)/g, '$1');
          const { code } = transformSync(unescaped, { loader: 'css', minify: true });
          const trimmed = code.trim();
          if (trimmed.length >= body.length) return full;
          changed = true;
          return `${decl} ${name} = ${JSON.stringify(trimmed)}`;
        } catch {
          return full;
        }
      });
      if (!changed) return null;
      return { contents, loader: extname(args.path) === '.tsx' ? 'tsx' : 'ts' };
    });
  },
};

await build({
  entryPoints: ['src/ui/stream-worker.ts'],
  outfile: 'lib/client.streams.js',
  bundle: true, minify, sourcemap, platform: 'browser', format: 'iife', target: 'es2022',
});

await build({
  entryPoints: ['src/ui/client.tsx'],
  outfile: 'lib/client.js',
  bundle: true,
  minify,
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  external: ['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/dsh-client-ui-primitives/client'],
  plugins: [browserServerOnlyStub, inlineCssMinifyPlugin],
  banner: { js: `window.__ModuleLoader__.load({id:${JSON.stringify(pkg.name)},factory(require){var module={exports:{}};var exports=module.exports;` },
  footer: { js: ';return module.exports;}});' },
  sourcemap,
  metafile: true,
}).then((result) => {
  if (Object.keys(result.metafile.inputs).some(path => /node_modules\/(react|react-dom|scheduler)\//.test(path))) {
    throw new Error('React runtime was bundled into the client');
  }
  const runtimeImports = Object.values(result.metafile.outputs).flatMap((output) => output.imports);
  if (runtimeImports.some((entry) => !['react', 'react/jsx-runtime', 'react/jsx-dev-runtime', 'react-dom', 'react-dom/client', '@deepseek-ai/dsh-client-ui-primitives/client'].includes(entry.path))) {
    throw new Error('Client bundle contains a non-baseline external import');
  }
});

await copyFile('src/adapter/engines/agy/mcp/bridge.mjs', 'lib/adapter/engines/agy/mcp/bridge.mjs');
